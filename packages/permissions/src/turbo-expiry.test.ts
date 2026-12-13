import { describe, expect, it } from 'vitest';
import type { TurboProfile } from './turbo-policy.js';
import { evaluateTurboExpiry } from './turbo-expiry.js';

const goalProfile: TurboProfile = {
  scope: 'goal',
  enabledBy: 'user',
  userId: 'user-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
};

const workspaceProfile: TurboProfile = {
  scope: 'workspace',
  enabledBy: 'user',
  userId: 'user-1',
  workspaceId: 'ws-1',
};

describe('Turbo expiry (#162 phase 2)', () => {
  it('keeps an active goal profile active while goal and generation match', () => {
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'active', currentExecutionGeneration: 3 }))
      .toEqual({ active: true, reason: 'active' });
  });

  it('expires goal Turbo on completion or cancellation', () => {
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'completed', currentExecutionGeneration: 3 }))
      .toEqual({ active: false, reason: 'goal-completed' });
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'cancelled', currentExecutionGeneration: 3 }))
      .toEqual({ active: false, reason: 'goal-cancelled' });
  });

  it('fails conservative when the goal status is unknown', () => {
    expect(evaluateTurboExpiry(goalProfile, { currentExecutionGeneration: 3 }))
      .toEqual({ active: false, reason: 'goal-status-unknown' });
  });

  it('re-evaluates on generation change', () => {
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'active', currentExecutionGeneration: 4 }))
      .toEqual({ active: false, reason: 'generation-changed' });
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'active' }))
      .toEqual({ active: false, reason: 'generation-changed' });
    // A profile without a pinned generation is not generation-fenced.
    const { executionGeneration: _gen, ...unpinned } = goalProfile;
    expect(evaluateTurboExpiry(unpinned, { goalStatus: 'active', currentExecutionGeneration: 99 }).active)
      .toBe(true);
  });

  it('revocation wins in every scope, and off is never active', () => {
    expect(evaluateTurboExpiry(goalProfile, { goalStatus: 'active', currentExecutionGeneration: 3, revoked: true }))
      .toEqual({ active: false, reason: 'revoked' });
    expect(evaluateTurboExpiry(workspaceProfile, { revoked: true }))
      .toEqual({ active: false, reason: 'revoked' });
    expect(evaluateTurboExpiry({ ...goalProfile, scope: 'off' }, { goalStatus: 'active' }))
      .toEqual({ active: false, reason: 'turbo-off' });
  });

  it('workspace Turbo ignores goal status but stays revocable and generation-fenced when pinned', () => {
    expect(evaluateTurboExpiry(workspaceProfile, { goalStatus: 'completed' }))
      .toEqual({ active: true, reason: 'active' });
    expect(evaluateTurboExpiry(workspaceProfile, {})).toEqual({ active: true, reason: 'active' });
    const pinned: TurboProfile = { ...workspaceProfile, executionGeneration: 2 };
    expect(evaluateTurboExpiry(pinned, { currentExecutionGeneration: 3 }))
      .toEqual({ active: false, reason: 'generation-changed' });
  });

  it('throws on malformed profiles', () => {
    expect(() => evaluateTurboExpiry({ ...goalProfile, userId: ' ' }, { goalStatus: 'active' })).toThrow();
    expect(() => evaluateTurboExpiry(
      { scope: 'goal', enabledBy: 'user', userId: 'user-1', workspaceId: 'ws-1' },
      { goalStatus: 'active' },
    )).toThrow();
    expect(() => evaluateTurboExpiry({ ...goalProfile, executionGeneration: -1 }, { goalStatus: 'active' })).toThrow();
  });
});
