import type { PolicyRequest } from './policy-engine.js';

/**
 * Approval scope containment (#134, #19 boundary).
 *
 * `PolicyDecision.request` is the normalized scope a decision covers,
 * and issue #134 requires that an approval cannot grant authority
 * outside that policy-defined scope. This pure checker enforces the
 * containment at execution time: an attempt may proceed under an
 * approved request only when it is exactly the approved request —
 * same principal kind and id (a delegated agent is a different
 * principal from its parent even with the same id), same action, same
 * resource kind and id, same workspace, and the same goal and
 * execution generation, where absent must match absent (an attempt
 * that drops or adds goal/generation has drifted scope, not a
 * wildcard). Field-by-field exactness is deliberate: #19 approvals
 * bind one frozen exact action, so widening questions never arise —
 * any drift is a different action needing its own decision/approval.
 *
 * Reasons are reported in stable precedence (principal → action →
 * resource → workspace → goal → generation) so audits name the first
 * drifted dimension. Malformed inputs on either side fail closed as
 * `malformed-request` and never throw: enum values are validated
 * against the #134 vocabularies rather than trusted from the caller.
 * This checker grants nothing and persists nothing; #19 owns the
 * approval lifecycle, single-use consumption and TOCTOU re-checks at
 * the store/execution boundary.
 *
 * ponytail: store-side single-use/replay consumption is a #19 phase —
 * wire it behind this containment predicate, never treat a passed
 * containment check as a consumed approval.
 */

export type ApprovalScopeFailureReason =
  | 'malformed-request' | 'principal-mismatch' | 'action-mismatch'
  | 'resource-mismatch' | 'workspace-mismatch' | 'goal-mismatch'
  | 'generation-mismatch';

export type ApprovalScopeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ApprovalScopeFailureReason };

const PRINCIPAL_KINDS: ReadonlySet<string> = new Set([
  'user', 'client', 'agent', 'delegated_agent', 'service',
]);
const ACTIONS: ReadonlySet<string> = new Set([
  'read', 'edit', 'execute', 'network', 'install', 'uninstall',
  'publish', 'merge', 'delete', 'use_secret',
]);
const RESOURCE_KINDS: ReadonlySet<string> = new Set([
  'project', 'workspace', 'file', 'tool', 'capability', 'skill',
  'mcp_provider', 'secret', 'network_destination',
]);

export function isWithinApprovedScope(
  approved: PolicyRequest,
  attempt: PolicyRequest,
): ApprovalScopeResult {
  if (!isWellFormedRequest(approved) || !isWellFormedRequest(attempt)) {
    return { ok: false, reason: 'malformed-request' };
  }
  if (approved.principal.kind !== attempt.principal.kind
    || approved.principal.id !== attempt.principal.id) {
    return { ok: false, reason: 'principal-mismatch' };
  }
  if (approved.action !== attempt.action) {
    return { ok: false, reason: 'action-mismatch' };
  }
  if (approved.resource.kind !== attempt.resource.kind
    || approved.resource.id !== attempt.resource.id) {
    return { ok: false, reason: 'resource-mismatch' };
  }
  if (approved.context.workspaceId !== attempt.context.workspaceId) {
    return { ok: false, reason: 'workspace-mismatch' };
  }
  if (approved.context.goalId !== attempt.context.goalId) {
    return { ok: false, reason: 'goal-mismatch' };
  }
  if (approved.context.executionGeneration !== attempt.context.executionGeneration) {
    return { ok: false, reason: 'generation-mismatch' };
  }
  return { ok: true };
}

function isWellFormedRequest(request: unknown): request is PolicyRequest {
  if (request === null || typeof request !== 'object') return false;
  const candidate = request as PolicyRequest;
  const { principal, resource, context } = candidate;
  if (principal === null || typeof principal !== 'object'
    || typeof principal.kind !== 'string' || !PRINCIPAL_KINDS.has(principal.kind)
    || !isNonBlankString(principal.id)) {
    return false;
  }
  if (typeof candidate.action !== 'string' || !ACTIONS.has(candidate.action)) return false;
  if (resource === null || typeof resource !== 'object'
    || typeof resource.kind !== 'string' || !RESOURCE_KINDS.has(resource.kind)
    || !isNonBlankString(resource.id)) {
    return false;
  }
  if (context === null || typeof context !== 'object'
    || !isNonBlankString(context.workspaceId)) {
    return false;
  }
  if (context.goalId !== undefined && !isNonBlankString(context.goalId)) return false;
  const generation: unknown = context.executionGeneration;
  if (generation !== undefined
    && (!Number.isSafeInteger(generation) || (generation as number) < 0)) {
    return false;
  }
  return true;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
