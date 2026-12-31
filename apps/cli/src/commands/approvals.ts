import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { ApprovalReplyRefusalReason } from '@unified-mpc/application';
import {
  MIN_APPROVAL_OPERATOR_SECRET_LENGTH,
  appError,
  createTraceSpanId,
  err,
  formatTraceparent,
  isTraceId,
  ok,
  renderApprovalSummaryFromRequest,
  type Result,
} from '@unified-mpc/domain';
import { requestNativeApprovalDialog, type NativeApprovalDialogResult } from '@unified-mpc/mcp-server';
import { readSecretFromTerminal } from './publish-credential.js';
import type {
  ApprovalBrokerDecisionDialogInput,
  ApprovalBrokerDecisionDialogResult,
  ApprovalBrokerOperatorSecretPromptInput,
} from './approvals-broker.js';

/**
 * The `approvals` command: the human surface of the #19 approval protocol.
 *
 * Listing renders what the store actually recorded for one workspace, and
 * deciding interprets one whole `Approve|Deny <id>` reply. Both live here, on
 * a transport a human drives, and deliberately not on an MCP tool: an agent
 * must never gain authority by asserting that a user approved something (§2).
 *
 * `decide` additionally requires its standard input to be a terminal, the
 * operator secret enrolled once by `approvals enroll` to be typed there, and a
 * native operating-system approval dialog whose Confirm/Cancel must be chosen.
 * The terminal and secret are barriers to the ordinary command path and to a
 * caller that allocates only a pseudo-terminal. The OS dialog has no
 * controlling-TTY fallback, so allocating a terminal does not satisfy it, but
 * the desktop session it connects to is supplied by the caller environment
 * (`DISPLAY`, `WAYLAND_DISPLAY`, authority/session-bus variables), so a caller
 * that controls its own virtual display or compositor can still satisfy it. It
 * shows the stored request presentation and the exact reply being recorded
 * before any store write.
 *
 * What this still does not prove, stated rather than implied:
 *
 * - The *first* enrollment is only terminal-gated, so a caller that can allocate
 *   a pseudo-terminal could enroll its own secret. Enrollment alone grants
 *   nothing, but a caller that can also start or point at its own display,
 *   authority or session bus and confirm its own dialog can decide without the
 *   operator's desktop session.
 * - The credential is one ordinary settings row, so a caller that can already
 *   write workspace state can overwrite or delete it; a deleted row reads as
 *   "nothing enrolled" and enrolls again unauthenticated. Rotation through this
 *   command is gated on the current secret; the row itself is not.
 * - The OS dialog is a user gesture in whatever desktop session the caller
 *   connects it to, not proof of the operator's desktop or physical presence: a
 *   caller with control of that display session (GUI automation, accessibility
 *   tools, a virtual X/Wayland display) or one that reads the operator's
 *   keystrokes and shares the secret can still decide. The helper is resolved
 *   only from fixed system executable paths with a minimal sanitized
 *   environment, not from the caller's PATH or loader variables, and asks for
 *   Confirm/Cancel for the displayed decision rather than reusing the request's
 *   Approve/Deny labels.
 *
 * This is a barrier to the ordinary command path and to an agent that can only
 * run commands, not a boundary against a caller with write access to workspace
 * state or control of a display session.
 *
 * A decision is still not execution: the exact-action gate spends the record
 * once, against the frozen fingerprint, before anything runs. Both approval
 * ports are opt-in through UNIFIED_MPC_APPROVAL_BROKER_SOCKET: a runtime that
 * sets it to the absolute broker socket installs the broker-backed create port
 * (records pending requests only) and the broker-backed execution port (sends
 * the broker's single-use consume before the frozen action executes). Without
 * that variable no execution port is installed and a decision executes nothing.
 *
 * This module holds no policy and no runtime. It parses argv, formats rows and
 * maps the service's refusal reasons to operator text; the composition root
 * supplies the service.
 */

export interface ApprovalsListCommand {
  readonly kind: 'approvals-list';
  readonly workspaceId: string;
  readonly json: boolean;
}

export interface ApprovalsDecideCommand {
  readonly kind: 'approvals-decide';
  readonly workspaceId: string;
  /** The human's reply, exactly as typed: a whole `Approve|Deny <id>` command. */
  readonly reply: string;
}

/** Enrolls or rotates the operator secret. Takes no argument: the secret is read from a hidden prompt. */
export interface ApprovalsEnrollCommand {
  readonly kind: 'approvals-enroll';
}

export interface ApprovalsHistoryCommand {
  readonly kind: 'approvals-history';
  readonly workspaceId: string;
  readonly json: boolean;
  /** Requested row cap; the service refuses more than `MAX_APPROVAL_HISTORY_ENTRIES`. */
  readonly limit?: number;
}

/** Long-running local broker transport; the absolute socket path and optional group access flag. */
export interface ApprovalsBrokerCommand {
  readonly kind: 'approvals-broker';
  readonly socketPath: string;
  /** Share the socket with the broker process's effective group (`--allow-caller-group`). */
  readonly groupAccess: boolean;
}

export type ApprovalsCommand =
  | ApprovalsBrokerCommand
  | ApprovalsListCommand
  | ApprovalsDecideCommand
  | ApprovalsEnrollCommand
  | ApprovalsHistoryCommand;

export interface PendingApprovalRow {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly presentation: string;
  /** Bounded creation trace id for operator-dialog correlation (#136). */
  readonly traceId?: string;
}

export interface DecidedApprovalRow {
  readonly requestId: string;
  readonly state: 'approved' | 'denied';
}

/** One decided row as this surface prints it: no frozen action, no fingerprint, no secret. */
export interface HistoryApprovalRow {
  readonly requestId: string;
  readonly state: string;
  readonly category: string;
  readonly effectSummary: string;
  readonly createdAt: number;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
}

export const APPROVALS_USAGE = 'Usage: unified-mpc approvals list|history|decide --workspace <id> [--json] [--limit <n>] [--reply "<Approve|Deny> <id>"] | unified-mpc approvals enroll | unified-mpc approvals broker --socket <path> [--allow-caller-group]';

export const APPROVAL_DECISION_ENROLMENT_REQUIRED =
  'No approval operator secret is enrolled, so this decision has no operator identity behind it. Run `unified-mpc approvals enroll` at a terminal first. Nothing was decided.';

export const APPROVAL_DECISION_SECRET_REFUSED =
  'The operator secret did not match the enrolled one. Nothing was decided.';

export const APPROVAL_DECISION_CREDENTIAL_UNUSABLE =
  'The enrolled operator credential cannot be verified, because the stored parameters are unusable. Run `unified-mpc approvals enroll` to replace it. Nothing was decided.';

export const APPROVAL_OPERATOR_SECRET_PROMPT = 'Operator secret: ';
export const APPROVAL_OPERATOR_ENROLL_PROMPT =
  `Choose an operator secret (at least ${MIN_APPROVAL_OPERATOR_SECRET_LENGTH} characters, not shown): `;
export const APPROVAL_OPERATOR_REPEAT_PROMPT = 'Repeat the operator secret: ';
export const APPROVAL_OPERATOR_CURRENT_PROMPT = 'Current operator secret: ';

/** One settings row holds the salted hash; the secret itself is never stored. */
export const APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY = 'approvals.operator_credential.v1';

export interface ApprovalDecisionConfirmationInput {
  readonly workspaceId: string;
  readonly reply: string;
  readonly requestId: string;
  readonly decision: 'approve' | 'deny';
  /** The stored request's plain-language explanation, as the list surface prints it. */
  readonly presentation: string;
  /** Bounded creation trace id for native dialog correlation (#136). */
  readonly traceId?: string;
}

export type ApprovalDecisionConfirmationDialog = (message: string) => Promise<NativeApprovalDialogResult>;

export function formatApprovalDecisionDialogMessage(input: ApprovalDecisionConfirmationInput): string {
  const decision = input.decision === 'approve' ? 'Approve' : 'Deny';
  return [
    'Unified MPC approval decision',
    '',
    `Workspace: ${input.workspaceId}`,
    `Decision: ${decision} ${input.requestId}`,
    `Typed reply: ${input.reply}`,
    '',
    'Confirm only if you intend to record this exact decision for this workspace.',
    '',
    'Pending request:',
    input.presentation,
  ].join('\n');
}

/**
 * Require one native OS dialog gesture before a decision is recorded. No TTY
 * fallback exists here: a denied dialog refuses, and an unavailable desktop
 * refuses rather than treating a terminal as a human gesture.
 */
export async function confirmApprovalDecisionWithOperatingSystemDialog(
  input: ApprovalDecisionConfirmationInput,
  options: { readonly requestDialog?: ApprovalDecisionConfirmationDialog } = {},
): Promise<Result<void>> {
  const requestDialog = options.requestDialog
    ?? ((message: string): Promise<NativeApprovalDialogResult> =>
      requestNativeApprovalDialog(message, {
        confirmLabel: 'Confirm',
        cancelLabel: 'Cancel',
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
      }));
  let result: NativeApprovalDialogResult;
  try {
    result = await requestDialog(formatApprovalDecisionDialogMessage(input));
  } catch {
    result = 'unavailable';
  }
  if (result === 'approved') return ok(undefined);
  if (result === 'denied') {
    return err(appError(
      'PERMISSION_DENIED',
      'The operating-system approval dialog was declined. Nothing was decided.',
    ));
  }
  return err(appError(
    'PERMISSION_DENIED',
    'No operating-system approval dialog is available, so this decision has no desktop user gesture behind it. Nothing was decided.',
  ));
}

/**
 * Broker-owned decision dialog message (#1308). It prints the exact request id
 * and structured presentation the broker resolved, with no caller-supplied
 * text; the dialog has no TTY fallback. The adapter contract receives only
 * these presentation fields and the broker-allowed choice, never the frozen
 * action, fingerprint, credential or store path.
 */
export function formatApprovalBrokerDecisionDialogMessage(input: ApprovalBrokerDecisionDialogInput): string {
  const choice = input.choices.length === 1
    ? (input.choices[0] === 'approve' ? 'Approve' : 'Deny')
    : input.choices.join(' / ');
  return [
    'Unified MPC approval decision (broker)',
    '',
    `Decision: ${choice} ${input.request.requestId}`,
    `Expires: ${new Date(input.request.expiresAt).toISOString()}`,
    '',
    'Confirm only if you intend to record this exact decision for this exact request.',
    '',
    'Pending request:',
    renderApprovalSummaryFromRequest(input.request),
  ].join('\n');
}

/**
 * Ask for one broker-owned native OS dialog gesture. The broker process's own
 * environment selects the desktop session; the caller cannot pass DISPLAY,
 * WAYLAND_DISPLAY, session-bus or authority variables through the protocol.
 */
export async function requestBrokerDecisionWithOperatingSystemDialog(
  input: ApprovalBrokerDecisionDialogInput,
  options: {
    readonly requestDialog?: (message: string) => Promise<NativeApprovalDialogResult>;
    readonly traceId?: string;
  } = {},
): Promise<ApprovalBrokerDecisionDialogResult> {
  const requestDialog = options.requestDialog
    ?? ((message: string): Promise<NativeApprovalDialogResult> =>
      requestNativeApprovalDialog(message, {
        confirmLabel: 'Confirm',
        cancelLabel: 'Cancel',
        ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
      }));
  const requested = input.choices.length === 1 ? input.choices[0] : undefined;
  try {
    const result = await requestDialog(formatApprovalBrokerDecisionDialogMessage(input));
    if (result === 'approved' && requested !== undefined) {
      return { requestId: input.request.requestId, intent: requested };
    }
    if (result === 'denied' && requested === 'approve') {
      return { requestId: input.request.requestId, intent: 'deny' };
    }
    return { requestId: input.request.requestId, intent: 'unavailable' };
  } catch {
    return { requestId: input.request.requestId, intent: 'unavailable' };
  }
}

const OPERATOR_SECRET_DIALOG_TITLE = 'Unified MPC approval operator secret';
const OPERATOR_SECRET_DIALOG_TIMEOUT_MS = 5 * 60_000;
const MAX_OPERATOR_SECRET_DIALOG_BYTES = 4_096;
const OPERATOR_SECRET_DIALOG_ENVIRONMENT_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
] as const;

export function formatApprovalBrokerOperatorSecretPromptMessage(input: ApprovalBrokerOperatorSecretPromptInput): string {
  const decision = input.decision === 'approve' ? 'Approve' : 'Deny';
  return [
    `Decision: ${decision} ${input.approvalId}`,
    `Workspace: ${input.workspaceId}`,
    `Action fingerprint: ${input.actionFingerprint}`,
    '',
    'Enter the enrolled operator secret to continue.',
  ].join('\n');
}

interface OperatorSecretDialogCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface ApprovalBrokerOperatorSecretCommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

export type ApprovalBrokerOperatorSecretCommandResult =
  | { readonly status: 'value'; readonly value: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'unavailable' };

function operatorSecretDialogEnvironment(
  environment: NodeJS.ProcessEnv,
  traceId?: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of OPERATOR_SECRET_DIALOG_ENVIRONMENT_KEYS) {
    const value = environment[key];
    if (value !== undefined) sanitized[key] = value;
  }
  sanitized.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  if (traceId !== undefined && isTraceId(traceId)) {
    sanitized.TRACEPARENT = formatTraceparent(traceId, createTraceSpanId());
  }
  return sanitized;
}

function linuxOperatorSecretDialogCommands(message: string): readonly OperatorSecretDialogCommand[] {
  const zenityArgs = [
    '--password',
    `--title=${OPERATOR_SECRET_DIALOG_TITLE}`,
    `--text=${message}`,
    '--width=480',
  ];
  const kdialogArgs = [
    '--title', OPERATOR_SECRET_DIALOG_TITLE,
    '--password', message,
  ];
  return [
    { command: '/usr/bin/zenity', args: zenityArgs },
    { command: '/bin/zenity', args: zenityArgs },
    { command: '/usr/bin/kdialog', args: kdialogArgs },
    { command: '/bin/kdialog', args: kdialogArgs },
  ];
}

function runOperatorSecretDialogCommand(
  request: ApprovalBrokerOperatorSecretCommandRequest,
): Promise<ApprovalBrokerOperatorSecretCommandResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let oversized = false;
    const timerRef: { current?: NodeJS.Timeout } = {};
    const settle = (result: ApprovalBrokerOperatorSecretCommandResult): void => {
      if (settled) return;
      settled = true;
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      resolve(result);
    };
    let child;
    try {
      child = spawn(request.command, [...request.args], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: request.environment,
      });
    } catch (error) {
      settle({ status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'cancelled' });
      return;
    }
    timerRef.current = setTimeout(() => {
      child.kill();
      settle({ status: 'cancelled' });
    }, request.timeoutMs);
    timerRef.current.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (oversized) return;
      const text = chunk.toString();
      if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(text, 'utf8') > MAX_OPERATOR_SECRET_DIALOG_BYTES) {
        oversized = true;
        child.kill();
        settle({ status: 'unavailable' });
        return;
      }
      stdout += text;
    });
    child.once('error', (error) => {
      settle({ status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'cancelled' });
    });
    child.once('close', (code) => {
      if (oversized) return;
      if (code !== 0) {
        settle({ status: 'cancelled' });
        return;
      }
      const value = stdout.endsWith('\r\n')
        ? stdout.slice(0, -2)
        : stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
      settle({ status: 'value', value });
    });
  });
}

/**
 * Read the operator secret at the broker-owned native prompt, or `null` when
 * no prompt is available. The broker process's own environment selects the
 * desktop session; the caller cannot pass display, session or secret fields.
 * Linux-first: other platforms have no broker prompt wired yet.
 */
export async function requestBrokerOperatorSecretWithOperatingSystemDialog(
  input: ApprovalBrokerOperatorSecretPromptInput,
  options: {
    readonly requestSecret?: (message: string) => Promise<string | null>;
    readonly runCommand?: (
      request: ApprovalBrokerOperatorSecretCommandRequest,
    ) => Promise<ApprovalBrokerOperatorSecretCommandResult>;
    readonly platform?: NodeJS.Platform;
    readonly environment?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly traceId?: string;
  } = {},
): Promise<string | null> {
  const requestSecret = options.requestSecret ?? (async (message: string): Promise<string | null> => {
    if ((options.platform ?? process.platform) !== 'linux') return null;
    const environment = options.environment ?? process.env;
    if (!environment.DISPLAY?.trim() && !environment.WAYLAND_DISPLAY?.trim()) return null;
    const childEnvironment = operatorSecretDialogEnvironment(environment, options.traceId);
    const runCommand = options.runCommand ?? runOperatorSecretDialogCommand;
    const timeoutMs = options.timeoutMs ?? OPERATOR_SECRET_DIALOG_TIMEOUT_MS;
    for (const request of linuxOperatorSecretDialogCommands(message)) {
      const result = await runCommand({
        command: request.command,
        args: request.args,
        environment: childEnvironment,
        timeoutMs,
      });
      if (result.status === 'value') return result.value;
      if (result.status === 'cancelled') return null;
    }
    return null;
  });
  try {
    const secret = await requestSecret(formatApprovalBrokerOperatorSecretPromptMessage(input));
    return typeof secret === 'string' ? secret : null;
  } catch {
    return null;
  }
}

/**
 * Presence gate for one decision. A terminal on standard input is the only
 * signal this command has that a human is the one typing, so a non-terminal
 * caller is refused before the store is read. It raises the cost of the
 * automated path; it does not prove a human typed the reply.
 */
export function processHasInteractiveTerminal(source: { readonly isTTY?: boolean } = process.stdin): boolean {
  return source.isTTY === true;
}

/**
 * Read one operator secret at the terminal with the echo off, reusing the same
 * reader the publish credential uses. The prompt goes to stderr: with stdout
 * redirected the operator still sees it, and the machine-readable result on
 * stdout stays clean. A non-terminal stream, a cancelled read or an oversized
 * one is a typed refusal, never a partial value.
 */
export function readOperatorSecretFromTerminal(
  prompt: string,
  stream: NodeJS.ReadStream = process.stdin,
): Promise<Result<string>> {
  if (stream.isTTY !== true) {
    return Promise.resolve(err(appError(
      'PERMISSION_DENIED',
      'Reading the operator secret requires an interactive terminal. Nothing was read.',
    )));
  }
  return readSecretFromTerminal(stream, prompt, 'approval-operator-secret-invalid');
}

export function approvalDecisionTerminalRefusal(stdinIsTTY: boolean): Result<void> {
  return stdinIsTTY
    ? ok(undefined)
    : err(appError(
      'PERMISSION_DENIED',
      'This approval command requires an interactive terminal: standard input is not a TTY, so this caller is refused as automated, and nothing was read or written.',
    ));
}

export function parseApprovalsArgs(args: readonly string[]): Result<ApprovalsCommand> {
  const verb = args[0];
  if (verb === 'enroll') {
    // No flags at all: the secret is prompted, so the only valid form is the verb.
    return args.length === 1
      ? ok({ kind: 'approvals-enroll' })
      : err(appError('INVALID_INPUT', APPROVALS_USAGE));
  }
  if (verb === 'broker') {
    // Absolute path only: a relative socket would resolve against whoever
    // started the broker, and the transport's safety is the directory it lands in.
    let socketPath: string | undefined;
    let groupAccess = false;
    for (let index = 1; index < args.length; index += 1) {
      const argument = args[index]!;
      if (argument === '--socket') {
        const value = args[index + 1];
        if (socketPath !== undefined || value === undefined || !isAbsolute(value) || value.length > 1024) {
          return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        }
        socketPath = value;
        index += 1;
        continue;
      }
      if (argument === '--allow-caller-group') {
        if (groupAccess) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        groupAccess = true;
        continue;
      }
      return err(appError('INVALID_INPUT', APPROVALS_USAGE));
    }
    if (socketPath === undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
    return ok({ kind: 'approvals-broker', socketPath, groupAccess });
  }
  if (verb !== 'list' && verb !== 'decide' && verb !== 'history') {
    return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  }

  let workspaceId: string | undefined;
  let reply: string | undefined;
  let limit: number | undefined;
  let json = false;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--workspace' || argument === '--reply' || argument === '--limit') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', APPROVALS_USAGE));
      }
      if (argument === '--workspace') {
        if (workspaceId !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        workspaceId = value;
      } else if (argument === '--limit') {
        // History only, and a bare positive integer: the service caps the row count.
        if (verb !== 'history' || limit !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        if (!/^[1-9][0-9]{0,3}$/u.test(value)) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        limit = Number(value);
      } else {
        if (reply !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        reply = value;
      }
      index += 1;
      continue;
    }
    if (argument === '--json' && verb !== 'decide') {
      if (json) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
      json = true;
      continue;
    }
    return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  }

  if (workspaceId === undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  if (verb === 'decide') {
    if (reply === undefined || json || limit !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
    return ok({ kind: 'approvals-decide', workspaceId, reply });
  }
  if (reply !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  if (verb === 'history') {
    return ok({ kind: 'approvals-history', workspaceId, json, ...(limit === undefined ? {} : { limit }) });
  }
  if (limit !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  return ok({ kind: 'approvals-list', workspaceId, json });
}

/** Operator text for one listing. An empty inbox says so instead of printing nothing. */
export function formatPendingApprovals(workspaceId: string, rows: readonly PendingApprovalRow[], now: number): string {
  if (rows.length === 0) {
    return `No pending approval requests in workspace ${workspaceId}`;
  }
  const header = `${rows.length} pending approval request${rows.length === 1 ? '' : 's'} in workspace ${workspaceId}`;
  const blocks = rows.map((row) => {
    const remaining = row.expiresAt - now;
    const expiry = remaining > 0
      ? `expires in ${Math.ceil(remaining / 60_000)} minute(s)`
      : `expired ${Math.ceil(-remaining / 60_000)} minute(s) ago; deciding it will refuse`;
    return `${row.presentation}\n\n(${expiry})`;
  });
  return [header, ...blocks].join('\n\n---\n\n');
}

/**
 * Operator text for one decided-history listing (#19 observability). Timestamps
 * are printed as UTC ISO so a row reads the same in any locale, and only the
 * record's identity, state, category and plain-language effect summary are shown:
 * the frozen action, its fingerprint and any credential stay out of terminal
 * history. An empty history says so instead of printing nothing.
 */
export function formatApprovalHistory(workspaceId: string, rows: readonly HistoryApprovalRow[]): string {
  if (rows.length === 0) {
    return `No decided approval requests in workspace ${workspaceId}`;
  }
  const header = `${rows.length} decided approval request${rows.length === 1 ? '' : 's'} in workspace ${workspaceId} (newest first)`;
  const blocks = rows.map((row) => {
    const lines = [
      `${row.requestId}  ${row.state}  (${row.category})`,
      `  ${row.effectSummary}`,
      `  requested ${new Date(row.createdAt).toISOString()}`,
    ];
    if (row.decidedAt !== null) lines.push(`  decided ${new Date(row.decidedAt).toISOString()}`);
    if (row.consumedAt !== null) lines.push(`  consumed ${new Date(row.consumedAt).toISOString()}`);
    return lines.join('\n');
  });
  return [header, ...blocks].join('\n\n---\n\n');
}

/**
 * Operator text for one decision refusal. Each reason names what the human has
 * to do next, because a refused reply decides nothing and the row keeps its
 * state.
 */
export function approvalDecisionRefusalMessage(reason: ApprovalReplyRefusalReason): string {
  switch (reason) {
    case 'malformed-request':
      return 'The decision could not be attempted: the workspace id or the reply is not acceptable input. Nothing was decided.';
    case 'not-a-command':
      return 'Reply is not a decision command. Copy one whole line exactly as printed, for example: Approve ap_1234';
    case 'missing-id':
      return 'Reply names no approval id. Copy the whole printed line, including the id.';
    case 'ambiguous-pending':
      return 'Reply names no id and more than one request is pending. Name the exact id.';
    case 'unknown-request':
      return 'Reply names an id that is not pending in this workspace.';
    case 'not-found':
      return 'No approval request has that id.';
    case 'not-pending':
      return 'That request is no longer pending (already decided, cancelled, or consumed).';
    case 'expired':
      return 'That request has expired. Ask the agent to request the action again.';
    case 'workspace-mismatch':
      return 'That request belongs to another workspace.';
    case 'store-failed':
      return 'The approval store could not be read or written. Nothing was decided.';
    default: {
      // Exhaustiveness fence: a new refusal reason must add its own operator text.
      // The fallback never interpolates the value, so an untyped runtime caller
      // cannot put a raw token in front of the operator.
      const unexpected: never = reason;
      void unexpected;
      return 'The decision was refused for an unrecognised reason. Nothing was decided.';
    }
  }
}
