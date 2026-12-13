import { describe, expect, it } from 'vitest';
import { PolicyEngine, type PolicyRequest, type PolicyRule } from './policy-engine.js';
import {
  evaluateTurboPolicy,
  type TurboProfile,
} from './turbo-policy.js';

function request(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'edit',
    resource: { kind: 'file', id: 'src/a.ts' },
    context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 3 },
    ...overrides,
  };
}

const askEdit: PolicyRule = { id: 'ask-edit', effect: 'requires_approval', actions: ['edit'] };
const goalProfile: TurboProfile = {
  scope: 'goal',
  enabledBy: 'user',
  userId: 'user-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
};

describe('Turbo policy (#162 phase 1)', () => {
  it('auto-allows an eligible bounded action that policy would ask about, only when scope matches', () => {
    const engine = new PolicyEngine([askEdit]);
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', goalProfile))
      .toMatchObject({ decision: 'allow', turboApplied: true, reason: 'turbo-eligible', profile: 'turbo' });
    expect(evaluateTurboPolicy(engine, request(), 'safe_read', goalProfile).decision).toBe('allow');
    expect(evaluateTurboPolicy(engine, request(), 'safe_bounded_write', goalProfile).decision).toBe('allow');
  });

  it('supports workspace scope without requiring a goal match', () => {
    const profile: TurboProfile = { scope: 'workspace', enabledBy: 'user', userId: 'user-1', workspaceId: 'ws-1' };
    const engine = new PolicyEngine([askEdit]);
    const noGoal = request({ context: { workspaceId: 'ws-1' } });
    expect(evaluateTurboPolicy(engine, noGoal, 'bounded_mutation', profile).decision).toBe('allow');
  });

  it('never turns deny or default-deny into allow', () => {
    const denied = evaluateTurboPolicy(new PolicyEngine([]), request({ action: 'delete' }), 'safe_read', goalProfile);
    expect(denied).toMatchObject({ decision: 'deny', turboApplied: false });
    const explicit = new PolicyEngine([{ id: 'deny-edit', effect: 'deny', actions: ['edit'] }]);
    expect(evaluateTurboPolicy(explicit, request(), 'bounded_mutation', goalProfile).decision).toBe('deny');
  });

  it('keeps destructive, privileged, secret, unknown and indeterminate actions at approval', () => {
    const engine = new PolicyEngine([askEdit]);
    for (const risk of ['destructive_file', 'destructive_git', 'permission_change', 'system_configuration',
      'network_mutation', 'external_side_effect', 'credential_or_secret_access', 'privileged_system',
      'unknown_high_risk', 'unknown'] as const) {
      expect(evaluateTurboPolicy(engine, request(), risk, goalProfile))
        .toMatchObject({ decision: 'requires_approval', turboApplied: false, reason: 'turbo-not-eligible-risk' });
    }
    const malformed = evaluateTurboPolicy(engine, request({ principal: { kind: 'agent', id: '' } }), 'safe_read', goalProfile);
    expect(malformed.decision).toBe('indeterminate');
    expect(malformed.turboApplied).toBe(false);
  });

  it('is inert when absent, off, or not enabled by the user', () => {
    const engine = new PolicyEngine([askEdit]);
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation'))
      .toMatchObject({ decision: 'requires_approval', turboApplied: false, reason: 'turbo-off', profile: 'normal' });
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', { ...goalProfile, scope: 'off' }))
      .toMatchObject({ decision: 'requires_approval', turboApplied: false, reason: 'turbo-off' });
    const agentEnabled = { ...goalProfile, enabledBy: 'agent' } as unknown as TurboProfile;
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', agentEnabled))
      .toMatchObject({ decision: 'requires_approval', turboApplied: false, reason: 'turbo-not-user-enabled' });
    const delegatedEnabled = { ...goalProfile, enabledBy: 'delegated_agent' } as unknown as TurboProfile;
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', delegatedEnabled).decision)
      .toBe('requires_approval');
  });

  it('does not leak across workspace, goal, or generation', () => {
    const engine = new PolicyEngine([askEdit]);
    const cases: TurboProfile[] = [
      { ...goalProfile, workspaceId: 'ws-2' },
      { ...goalProfile, workspaceId: 'ws-1', goalId: 'goal-2' },
      { ...goalProfile, executionGeneration: 4 },
      { scope: 'goal', enabledBy: 'user', userId: 'user-1', workspaceId: 'ws-1' },
      { ...goalProfile, userId: ' ' },
    ];
    for (const profile of cases) {
      expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', profile))
        .toMatchObject({ decision: 'requires_approval', turboApplied: false });
    }
    // Request-side mismatch: goal-scoped profile, request carries another goal / generation.
    expect(evaluateTurboPolicy(engine, request({ context: { workspaceId: 'ws-1', goalId: 'goal-9', executionGeneration: 3 } }), 'bounded_mutation', goalProfile).decision)
      .toBe('requires_approval');
    expect(evaluateTurboPolicy(engine, request({ context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 9 } }), 'bounded_mutation', goalProfile).turboApplied)
      .toBe(false);
    expect(evaluateTurboPolicy(engine, request({ context: { workspaceId: 'ws-1' } }), 'bounded_mutation', goalProfile).decision)
      .toBe('requires_approval');
  });

  it('distinguishes a normal allow from a Turbo auto-allow for audit', () => {
    const engine = new PolicyEngine([{ id: 'allow-edit', effect: 'allow', actions: ['edit'] }]);
    expect(evaluateTurboPolicy(engine, request(), 'bounded_mutation', goalProfile))
      .toMatchObject({ decision: 'allow', turboApplied: false, profile: 'turbo' });
  });

  it('lets a delegated agent inherit an equal user profile but never self-enable', () => {
    const engine = new PolicyEngine([askEdit]);
    const delegated = request({ principal: { kind: 'delegated_agent', id: 'child-1' } });
    expect(evaluateTurboPolicy(engine, delegated, 'safe_bounded_write', goalProfile).decision).toBe('allow');
  });
});
