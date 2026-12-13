import type { PolicyDecision, PolicyDecisionKind, PolicyRequest } from './policy-engine.js';
import { PolicyEngine } from './policy-engine.js';

/**
 * Turbo execution profile contract (#162, phase 1) on top of the #134
 * `PolicyEngine`. Turbo only reduces interruption: it may turn a
 * `requires_approval` into `allow` for semantically bounded, eligible work
 * when a user-enabled profile exactly matches the request scope. It never
 * turns deny/default-deny/indeterminate into allow, never self-enables from
 * an agent/model/delegated principal, and never widens scope.
 *
 * `riskClass` must come from the deterministic semantic classifier (#134/#135
 * evidence), never from model-generated rationale.
 *
 * ponytail: profile persistence, expiry/revocation lifecycle, waiting_approval
 * integration and UI are later #162 phases — add them when durable Goal/Workspace
 * state is wired, behind this same evaluation contract.
 */

export type TurboScope = 'off' | 'goal' | 'workspace';

export type TurboRiskClass =
  | 'safe_read' | 'safe_bounded_write' | 'bounded_mutation'
  | 'destructive_file' | 'destructive_git' | 'permission_change' | 'system_configuration'
  | 'network_mutation' | 'external_side_effect' | 'credential_or_secret_access'
  | 'privileged_system' | 'unknown_high_risk' | 'unknown';

export interface TurboProfile {
  readonly scope: TurboScope;
  /** Only an explicit human/user control may enable Turbo; anything else is inert. */
  readonly enabledBy: 'user';
  readonly userId: string;
  readonly workspaceId: string;
  /** Required iff `scope === 'goal'`. */
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

export type TurboReason =
  | 'turbo-off' | 'turbo-not-user-enabled' | 'turbo-malformed-profile' | 'turbo-scope-mismatch'
  | 'turbo-eligible' | 'turbo-not-eligible-risk' | 'turbo-normal-decision';

export interface TurboDecision {
  readonly decision: PolicyDecisionKind;
  readonly reason: TurboReason;
  readonly profile: 'normal' | 'turbo';
  /** True only when Turbo downgraded `requires_approval` to `allow` (audit trail). */
  readonly turboApplied: boolean;
  readonly riskClass: TurboRiskClass;
  /** Untouched underlying #134 decision; `decision` differs only on a Turbo auto-allow. */
  readonly policyDecision: PolicyDecision;
}

const ELIGIBLE: ReadonlySet<TurboRiskClass> = new Set(['safe_read', 'safe_bounded_write', 'bounded_mutation']);

export function evaluateTurboPolicy(
  engine: PolicyEngine,
  request: PolicyRequest,
  riskClass: TurboRiskClass,
  profile?: TurboProfile,
): TurboDecision {
  const policyDecision = engine.evaluate(request);
  const base = { riskClass, policyDecision };

  if (profile === undefined || profile.scope === 'off') {
    return { ...base, decision: policyDecision.decision, reason: 'turbo-off', profile: 'normal', turboApplied: false };
  }
  if ((profile as { enabledBy?: unknown }).enabledBy !== 'user') {
    return { ...base, decision: policyDecision.decision, reason: 'turbo-not-user-enabled', profile: 'normal', turboApplied: false };
  }
  if (!isWellFormedProfile(profile)) {
    return { ...base, decision: policyDecision.decision, reason: 'turbo-malformed-profile', profile: 'normal', turboApplied: false };
  }
  if (!scopeMatches(profile, request)) {
    return { ...base, decision: policyDecision.decision, reason: 'turbo-scope-mismatch', profile: 'normal', turboApplied: false };
  }
  if (policyDecision.decision !== 'requires_approval') {
    // allow stays a normal allow; deny/indeterminate are preserved, never upgraded.
    return { ...base, decision: policyDecision.decision, reason: 'turbo-normal-decision', profile: 'turbo', turboApplied: false };
  }
  if (!ELIGIBLE.has(riskClass)) {
    return { ...base, decision: 'requires_approval', reason: 'turbo-not-eligible-risk', profile: 'turbo', turboApplied: false };
  }
  return { ...base, decision: 'allow', reason: 'turbo-eligible', profile: 'turbo', turboApplied: true };
}

function isWellFormedProfile(profile: TurboProfile): boolean {
  if (profile.userId.trim().length === 0) return false;
  if (profile.workspaceId.trim().length === 0) return false;
  if (profile.scope === 'goal' && (profile.goalId === undefined || profile.goalId.trim().length === 0)) return false;
  if (profile.goalId !== undefined && profile.goalId.trim().length === 0) return false;
  const generation = profile.executionGeneration;
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 0)) return false;
  return true;
}

function scopeMatches(profile: TurboProfile, request: PolicyRequest): boolean {
  if (profile.workspaceId !== request.context.workspaceId) return false;
  if (profile.scope === 'goal' && profile.goalId !== request.context.goalId) return false;
  if (profile.executionGeneration !== undefined
    && profile.executionGeneration !== request.context.executionGeneration) return false;
  return true;
}
