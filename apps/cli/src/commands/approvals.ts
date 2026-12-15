import type { ApprovalReplyRefusalReason } from '@unified-mpc/application';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

/**
 * The `approvals` command: the human surface of the #19 approval protocol.
 *
 * Listing renders what the store actually recorded for one workspace, and
 * deciding interprets one whole `Approve|Deny <id>` reply. Both live here, on
 * a transport a human drives, and deliberately not on an MCP tool: an agent
 * must never gain authority by asserting that a user approved something (§2).
 * That is a boundary on the shape of a tool call, not an enforced human-presence
 * control — a shell-capable agent can still run this command — so it stays
 * harmless only while nothing is wired to execution. A decision is still not
 * execution: the exact-action gate spends the record once, against the frozen
 * fingerprint, before anything runs.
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

export type ApprovalsCommand = ApprovalsListCommand | ApprovalsDecideCommand;

export interface PendingApprovalRow {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly presentation: string;
}

export interface DecidedApprovalRow {
  readonly requestId: string;
  readonly state: 'approved' | 'denied';
}

export const APPROVALS_USAGE = 'Usage: unified-mpc approvals list|decide --workspace <id> [--json] [--reply "<Approve|Deny> <id>"]';

export function parseApprovalsArgs(args: readonly string[]): Result<ApprovalsCommand> {
  const verb = args[0];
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
