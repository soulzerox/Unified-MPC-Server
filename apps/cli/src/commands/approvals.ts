import type { ApprovalReplyRefusalReason } from '@unified-mpc/application';
import { MIN_APPROVAL_OPERATOR_SECRET_LENGTH, appError, err, ok, type Result } from '@unified-mpc/domain';
import { readSecretFromTerminal } from './publish-credential.js';

/**
 * The `approvals` command: the human surface of the #19 approval protocol.
 *
 * Listing renders what the store actually recorded for one workspace, and
 * deciding interprets one whole `Approve|Deny <id>` reply. Both live here, on
 * a transport a human drives, and deliberately not on an MCP tool: an agent
 * must never gain authority by asserting that a user approved something (§2).
 *
 * `decide` additionally requires its standard input to be a terminal and the
 * operator secret enrolled once by `approvals enroll` to be typed there. Those
 * are two different strengths: a caller that allocates a pseudo-terminal gets
 * past the terminal check, while the secret is a value a plain command does not
 * have and is only ever read from a hidden prompt, never from an argument.
 *
 * What this still does not prove, stated rather than implied:
 *
 * - The *first* enrollment is only terminal-gated. Before an operator enrolls,
 *   a caller that can allocate a pseudo-terminal could enroll its own secret and
 *   then decide.
 * - The credential is one ordinary settings row, so a caller that can already
 *   write workspace state can overwrite or delete it; a deleted row reads as
 *   "nothing enrolled" and enrolls again unauthenticated. Rotation through this
 *   command is gated on the current secret; the row itself is not.
 * - An operator who shares the secret, or a caller that can read the operator's
 *   keystrokes, can decide.
 *
 * This is a barrier to the ordinary command path and to an agent that can only
 * run commands, not a boundary against a caller with write access to the
 * workspace. Closing that needs an identity source outside this process (a
 * different OS user, or a host gesture), which no local argument can supply.
 *
 * A decision is still not execution: the exact-action gate spends the record
 * once, against the frozen fingerprint, before anything runs, and no production
 * runtime installs either approval port yet.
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

export type ApprovalsCommand =
  | ApprovalsListCommand
  | ApprovalsDecideCommand
  | ApprovalsEnrollCommand
  | ApprovalsHistoryCommand;

export interface PendingApprovalRow {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly presentation: string;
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

export const APPROVALS_USAGE = 'Usage: unified-mpc approvals list|history|decide --workspace <id> [--json] [--limit <n>] [--reply "<Approve|Deny> <id>"] | unified-mpc approvals enroll';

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
