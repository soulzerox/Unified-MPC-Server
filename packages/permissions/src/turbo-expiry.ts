import type { TurboProfile } from './turbo-policy.js';

/**
 * Turbo profile expiry/revocation predicate (#162, phase 2).
 *
 * Goal-scoped Turbo naturally expires with its Goal: completion or
 * cancellation ends it, an unknown goal status fails conservative
 * (inactive), and a pinned execution generation re-evaluates on change.
 * Workspace-scoped Turbo ignores goal status but stays immediately
 * revocable and generation-fenced when pinned. Callers pass the profile
 * to `evaluateTurboPolicy` only while this predicate reports active.
 *
 * ponytail: durable profile persistence, restart restore from canonical
 * user-selected state and immediate-revoke propagation to running work
 * are the remaining phase-2 wiring — add them behind this predicate.
 */

export type TurboGoalStatus = 'active' | 'completed' | 'cancelled';

export interface TurboExpirySituation {
  readonly goalStatus?: TurboGoalStatus;
  readonly currentExecutionGeneration?: number;
  readonly revoked?: boolean;
}

export type TurboExpiryReason =
  | 'active' | 'turbo-off' | 'revoked'
  | 'goal-completed' | 'goal-cancelled' | 'goal-status-unknown' | 'generation-changed';

export interface TurboExpiryDecision {
  readonly active: boolean;
  readonly reason: TurboExpiryReason;
}

export function evaluateTurboExpiry(profile: TurboProfile, situation: TurboExpirySituation): TurboExpiryDecision {
  validateProfile(profile);
  if (profile.scope === 'off') return { active: false, reason: 'turbo-off' };
  if (situation.revoked === true) return { active: false, reason: 'revoked' };

  if (profile.scope === 'goal') {
    if (situation.goalStatus === 'completed') return { active: false, reason: 'goal-completed' };
    if (situation.goalStatus === 'cancelled') return { active: false, reason: 'goal-cancelled' };
    if (situation.goalStatus !== 'active') return { active: false, reason: 'goal-status-unknown' };
  }

  if (profile.executionGeneration !== undefined
    && profile.executionGeneration !== situation.currentExecutionGeneration) {
    return { active: false, reason: 'generation-changed' };
  }
  return { active: true, reason: 'active' };
}

function validateProfile(profile: TurboProfile): void {
  if (profile.userId.trim().length === 0) throw new TypeError('Turbo profile userId must be non-empty');
  if (profile.workspaceId.trim().length === 0) throw new TypeError('Turbo profile workspaceId must be non-empty');
  if (profile.scope === 'goal' && (profile.goalId === undefined || profile.goalId.trim().length === 0)) {
    throw new TypeError('goal-scoped Turbo profile requires a goalId');
  }
  const generation = profile.executionGeneration;
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 0)) {
    throw new RangeError('Turbo profile executionGeneration must be a non-negative integer');
  }
}
