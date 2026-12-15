import type { ApprovalReplyRefusalReason } from '@unified-mpc/application';
import { MIN_APPROVAL_OPERATOR_SECRET_LENGTH, appError, err, ok, type Result } from '@unified-mpc/domain';

/**
 * The `approvals` command: the human surface of the #19 approval protocol.
 *
 * Listing renders what the store actually recorded for one workspace, and
 * deciding interprets one whole `Approve|Deny <id>` reply. Both live here, on
 * a transport a human drives, and deliberately not on an MCP tool: an agent
 * must never gain authority by asserting that a user approved something (§2).
 *
 * `decide` additionally requires two things a plain command cannot fake on its
 * own: its standard input must be a terminal, and the operator secret enrolled
 * once by `approvals enroll` must be typed at that terminal. A terminal alone is
 * not presence — a caller that allocates a pseudo-terminal satisfies it — but the
 * secret is a value an automated caller does not have, and it is only ever read
 * from a hidden prompt, never from an argument. What the pair still does not
 * prove: an operator who shares the secret, or a caller that can read the
 * operator's keystrokes, can decide. Re-enrolling is gated on the current secret
 * for the same reason — otherwise an agent could replace the operator's
 * credential with its own and keep the path it just lost.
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

export type ApprovalsCommand = ApprovalsListCommand | ApprovalsDecideCommand | ApprovalsEnrollCommand;

export interface PendingApprovalRow {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly presentation: string;
}

export interface DecidedApprovalRow {
  readonly requestId: string;
  readonly state: 'approved' | 'denied';
}

export const APPROVALS_USAGE = 'Usage: unified-mpc approvals list|decide --workspace <id> [--json] [--reply "<Approve|Deny> <id>"] | unified-mpc approvals enroll';

export const APPROVAL_DECISION_ENROLMENT_REQUIRED =
  'No approval operator secret is enrolled, so this decision has no operator identity behind it. Run `unified-mpc approvals enroll` at a terminal first. Nothing was decided.';

export const APPROVAL_DECISION_SECRET_REFUSED =
  'The operator secret did not match the enrolled one. Nothing was decided.';

export const APPROVAL_OPERATOR_SECRET_PROMPT = 'Operator secret: ';

/** One settings row holds the salted hash; the secret itself is never stored. */
export const APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY = 'approvals.operator_credential.v1';

/** A secret that never reaches a shell history, a process argument list or a log. */
export function approvalOperatorSecretLengthRefusal(length: number): Result<void> {
  return length >= MIN_APPROVAL_OPERATOR_SECRET_LENGTH
    ? ok(undefined)
    : err(appError(
      'INVALID_INPUT',
      `The operator secret must be at least ${MIN_APPROVAL_OPERATOR_SECRET_LENGTH} characters. Nothing was enrolled.`,
    ));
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

/** The slice of a terminal stream this reader needs, so a test can drive it without a pty. */
export interface SecretInputStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  off?(event: 'data', listener: (chunk: Buffer) => void): unknown;
}

/**
 * Read one line with the echo off. Nothing is returned for a stream that is not a
 * terminal or for an interrupted read, and no partial value is ever logged. This
 * is why the secret is not a flag: an argument would be visible in the process
 * list and in shell history.
 */
export async function readHiddenSecret(
  prompt: string,
  write: (text: string) => void = (text): void => { process.stdout.write(text); },
  input: SecretInputStream = process.stdin,
): Promise<string | null> {
  if (input.isTTY !== true) return null;
  write(prompt);
  return await new Promise<string | null>((resolve) => {
    let value = '';
    const finish = (result: string | null): void => {
      input.off?.('data', onData);
      input.setRawMode?.(false);
      input.pause?.();
      write('\n');
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        // Ctrl-C and Ctrl-D abandon the read without echoing what was typed.
        if (byte === 3 || byte === 4) {
          finish(null);
          return;
        }
        if (byte === 13 || byte === 10) {
          finish(value);
          return;
        }
        if (byte === 127 || byte === 8) {
          value = value.slice(0, -1);
          continue;
        }
        if (byte >= 32) value += String.fromCharCode(byte);
      }
    };
    input.setRawMode?.(true);
    input.resume?.();
    input.on('data', onData);
  });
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
  if (verb !== 'list' && verb !== 'decide') return err(appError('INVALID_INPUT', APPROVALS_USAGE));

  let workspaceId: string | undefined;
  let reply: string | undefined;
  let json = false;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--workspace' || argument === '--reply') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', APPROVALS_USAGE));
      }
      if (argument === '--workspace') {
        if (workspaceId !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        workspaceId = value;
      } else {
        if (reply !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
        reply = value;
      }
      index += 1;
      continue;
    }
    if (argument === '--json' && verb === 'list') {
      if (json) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
      json = true;
      continue;
    }
    return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  }

  if (workspaceId === undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
  if (verb === 'decide') {
    if (reply === undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
    return ok({ kind: 'approvals-decide', workspaceId, reply });
  }
  if (reply !== undefined) return err(appError('INVALID_INPUT', APPROVALS_USAGE));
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
