import { describe, expect, it } from 'vitest';
import {
  PolicyEngine,
  toPermissionDecision,
  type PolicyRequest,
  type PolicyRule,
} from './policy-engine.js';

function request(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'edit',
    resource: { kind: 'file', id: 'src/a.ts' },
    context: { workspaceId: 'ws-1' },
    ...overrides,
  };
}

const allowEdit: PolicyRule = { id: 'allow-edit', effect: 'allow', actions: ['edit'], workspaceIds: ['ws-1'] };

describe('PolicyEngine (#134)', () => {
  it('denies by default when no rule matches', () => {
    expect(new PolicyEngine([]).evaluate(request()).decision).toBe('deny');
    expect(new PolicyEngine([allowEdit]).evaluate(request({ action: 'read' })))
      .toMatchObject({ decision: 'deny', reason: 'default-deny' });
  });

  it('allows only on an explicit matching rule, scoped to its workspace', () => {
    const engine = new PolicyEngine([allowEdit]);
    expect(engine.evaluate(request())).toMatchObject({ decision: 'allow', reason: 'matched-rule', ruleId: 'allow-edit' });
    expect(engine.evaluate(request({ context: { workspaceId: 'ws-2' } })).decision).toBe('deny');
  });

  it('explicit deny wins over allow regardless of declaration order', () => {
    const deny: PolicyRule = { id: 'deny-secret', effect: 'deny', resourceKinds: ['secret'] };
    const req = request({ action: 'use_secret', resource: { kind: 'secret', id: 's1' } });
    const allowSecret: PolicyRule = { id: 'allow-secret', effect: 'allow', actions: ['use_secret'] };
    expect(new PolicyEngine([allowSecret, deny]).evaluate(req))
      .toMatchObject({ decision: 'deny', reason: 'explicit-deny', ruleId: 'deny-secret' });
    expect(new PolicyEngine([deny, allowSecret]).evaluate(req).decision).toBe('deny');
  });

  it('requires_approval beats allow when both match and no deny matches', () => {
    const ask: PolicyRule = { id: 'ask-publish', effect: 'requires_approval', actions: ['publish'] };
    const allow: PolicyRule = { id: 'allow-publish', effect: 'allow', actions: ['publish'] };
    expect(new PolicyEngine([allow, ask]).evaluate(request({ action: 'publish' })))
      .toMatchObject({ decision: 'requires_approval', ruleId: 'ask-publish' });
  });

  it('is indeterminate, never allow, on a malformed request', () => {
    const engine = new PolicyEngine([allowEdit]);
    expect(engine.evaluate(request({ principal: { kind: 'agent', id: ' ' } })))
      .toMatchObject({ decision: 'indeterminate', reason: 'malformed-request' });
    expect(engine.evaluate(request({ context: { workspaceId: '' } })).decision).toBe('indeterminate');
    expect(engine.evaluate(request({ context: { workspaceId: 'ws-1', executionGeneration: -1 } })).decision).toBe('indeterminate');
    expect(engine.evaluate(request({ context: { workspaceId: 'ws-1', executionGeneration: 1.5 } })).decision).toBe('indeterminate');
  });

  it('scopes rules to goal and execution generation', () => {
    const rule: PolicyRule = {
      id: 'gen-scoped', effect: 'allow', actions: ['execute'],
      goalIds: ['goal-1'], executionGenerations: [3],
    };
    const engine = new PolicyEngine([rule]);
    const base = request({ action: 'execute' });
    expect(engine.evaluate({ ...base, context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 3 } }).decision).toBe('allow');
    expect(engine.evaluate({ ...base, context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 4 } }).decision).toBe('deny');
    expect(engine.evaluate({ ...base, context: { workspaceId: 'ws-1', executionGeneration: 3 } }).decision).toBe('deny');
  });

  it('never widens a delegated agent from an agent-scoped rule', () => {
    const agentOnly: PolicyRule = { id: 'agent-edit', effect: 'allow', principalKinds: ['agent'], actions: ['edit'] };
    const engine = new PolicyEngine([agentOnly]);
    expect(engine.evaluate(request()).decision).toBe('allow');
    expect(engine.evaluate(request({ principal: { kind: 'delegated_agent', id: 'child-1' } })).decision).toBe('deny');

    const delegated: PolicyRule = { id: 'delegated-edit', effect: 'allow', principalKinds: ['delegated_agent'], actions: ['edit'] };
    expect(new PolicyEngine([agentOnly, delegated])
      .evaluate(request({ principal: { kind: 'delegated_agent', id: 'child-1' } })))
      .toMatchObject({ decision: 'allow', ruleId: 'delegated-edit' });
  });

  it('echoes the normalized request so an approval grant cannot exceed its scope', () => {
    const req = request();
    const decision = new PolicyEngine([allowEdit]).evaluate(req);
    expect(decision.request).toEqual(req);
  });

  it('maps decisions onto the existing permission vocabulary', () => {
    const engine = new PolicyEngine([allowEdit]);
    expect(toPermissionDecision(engine.evaluate(request()))).toBe('ALLOW');
    expect(toPermissionDecision(engine.evaluate(request({ action: 'delete' })))).toBe('DENY');
    const ask = new PolicyEngine([{ id: 'ask', effect: 'requires_approval', actions: ['edit'] }]);
    expect(toPermissionDecision(ask.evaluate(request()))).toBe('ASK');
    expect(toPermissionDecision(engine.evaluate(request({ principal: { kind: 'agent', id: '' } })))).toBe('ASK');
  });
});
