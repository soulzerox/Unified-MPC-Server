import {
  isActionFingerprint,
  isValidApprovalRequestRecord,
  type ApprovalRequestStorePort,
} from '@unified-mpc/domain';
import {
  isWithinApprovedScope,
  type ApprovalScopeFailureReason,
} from './approval-scope.js';
import type { PolicyRequest } from './policy-engine.js';

/**
 * Execution gate over the #19 approval store.
 *
 * Spending an approval is the only path from `approved` to execution,
 * and it is exact on every dimension at once: the stored record must
 * revalidate, be `approved`, unconsumed, and unexpired at the gate
 * clock; the presented fingerprint must equal the frozen action's;
 * and the attempt must be exactly the approved policy scope
 * (`isWithinApprovedScope` — any drift reports its dimension and
 * consumes nothing). Only then does the gate call the store's atomic
 * single-use spend; a lost race (another spender won) reports
 * `not-approved`, never a second execution.
 *
 * Fail-closed throughout: malformed gate inputs refuse before the
 * store is touched, malformed stored scope JSON is `malformed-request`,
 * store throws are `store-failed` with no error text, and this gate
 * never throws. A passed containment check alone is never treated as
 * authority — consumption is the authority, and it happens once.
 */

export type ApprovalExecutionFailureReason =
  | ApprovalScopeFailureReason
  | 'not-found'
  | 'not-approved'
  | 'fingerprint-mismatch'
  | 'store-failed';

export type ApprovalExecutionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ApprovalExecutionFailureReason };

export interface ApprovalExecutionInput {
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly attempt: PolicyRequest;
  readonly now: number;
}

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export async function consumeApprovalForExecution(
  store: ApprovalRequestStorePort,
  input: ApprovalExecutionInput,
): Promise<ApprovalExecutionResult> {
  if (store === null || typeof store !== 'object'
    || typeof store.getById !== 'function' || typeof store.consume !== 'function') {
    return { ok: false, reason: 'malformed-request' };
  }
  if (input === null || typeof input !== 'object'
    || !isBoundedId(input.approvalId)
    || !isActionFingerprint(input.actionFingerprint)
    || !Number.isSafeInteger(input.now) || input.now < 0
    || input.attempt === null || typeof input.attempt !== 'object') {
    return { ok: false, reason: 'malformed-request' };
  }

  let stored: Awaited<ReturnType<ApprovalRequestStorePort['getById']>>;
  try {
    stored = await store.getById(input.approvalId);
  } catch {
    return { ok: false, reason: 'store-failed' };
  }
  if (stored === null || stored === undefined) return { ok: false, reason: 'not-found' };
  if (!isValidApprovalRequestRecord(stored) || stored.id !== input.approvalId) {
    return { ok: false, reason: 'malformed-request' };
  }
  if (stored.state !== 'approved' || stored.consumedAt !== null || stored.expiresAt <= input.now) {
    return { ok: false, reason: 'not-approved' };
  }
  if (stored.actionFingerprint !== input.actionFingerprint) {
    return { ok: false, reason: 'fingerprint-mismatch' };
  }

  let approvedScope: PolicyRequest;
  try {
    approvedScope = JSON.parse(stored.scopeJson) as PolicyRequest;
  } catch {
    return { ok: false, reason: 'malformed-request' };
  }
  // A record whose stored workspace/goal identity disagrees with its approved
  // scope context would let a caller-side liveness pre-check name a different
  // goal than the record; refuse before any spend.
  const approvedContext = approvedScope !== null && typeof approvedScope === 'object'
    ? approvedScope.context
    : undefined;
  if (approvedContext === null || typeof approvedContext !== 'object' || Array.isArray(approvedContext)) {
    return { ok: false, reason: 'malformed-request' };
  }
  if (approvedContext.workspaceId !== stored.workspaceId || approvedContext.goalId !== stored.goalId) {
    return { ok: false, reason: 'malformed-request' };
  }
  const containment = isWithinApprovedScope(approvedScope, input.attempt);
  if (!containment.ok) return containment;

  let consumed = false;
  try {
    consumed = await store.consume(input.approvalId, input.actionFingerprint, input.now);
  } catch {
    return { ok: false, reason: 'store-failed' };
  }
  return consumed === true ? { ok: true } : { ok: false, reason: 'not-approved' };
}
