import { describe, expect, it } from 'vitest';
import { PolicyEngine, type PolicyRequest } from './policy-engine.js';
import {
  createPolicyDecisionRecord,
  policyDecisionFingerprint,
  policyDecisionSummary,
} from './policy-decision-record.js';

const request: PolicyRequest = {
  principal: { kind: 'agent', id: 'agent-1' },
  action: 'edit',
  resource: { kind: 'file', id: 'src/secret-file.ts' },
  context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 3 },
};
const trace = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };

describe('Policy decision record (#134 traced decisions)', () => {
  it('records a decision with its normalized scope and trace refs', () => {
    const engine = new PolicyEngine([{ id: 'allow-edit', effect: 'allow', actions: ['edit'] }]);
    const record = createPolicyDecisionRecord(engine.evaluate(request), trace, 1000);
    expect(record).toMatchObject({
      decision: 'allow',
      reason: 'matched-rule',
      ruleId: 'allow-edit',
      principalKind: 'agent',
      principalId: 'agent-1',
      action: 'edit',
      resourceKind: 'file',
      resourceRefId: 'src/secret-file.ts',
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      executionGeneration: 3,
      traceId: trace.traceId,
      spanId: trace.spanId,
      recordedAtEpochMs: 1000,
    });
  });

  it('summarizes for logs without resource or principal ids', () => {
    const engine = new PolicyEngine([{ id: 'allow-edit', effect: 'allow', actions: ['edit'] }]);
    const record = createPolicyDecisionRecord(engine.evaluate(request), trace, 1000);
    const summary = policyDecisionSummary(record);
    expect(summary).toContain('decision=allow');
    expect(summary).toContain(`trace=${trace.traceId}`);
    expect(summary).toContain('workspace=ws-1');
    expect(summary).not.toContain('src/secret-file.ts');
    expect(summary).not.toContain('agent-1');
  });

  it('fingerprints deterministically and changes with the decision', () => {
    const engine = new PolicyEngine([{ id: 'allow-edit', effect: 'allow', actions: ['edit'] }]);
    const a = createPolicyDecisionRecord(engine.evaluate(request), trace, 1000);
    const b = createPolicyDecisionRecord(engine.evaluate(request), trace, 1000);
    expect(policyDecisionFingerprint(a)).toBe(policyDecisionFingerprint(b));
    expect(policyDecisionFingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
    const denied = createPolicyDecisionRecord(
      new PolicyEngine([]).evaluate(request), trace, 1000,
    );
    expect(policyDecisionFingerprint(denied)).not.toBe(policyDecisionFingerprint(a));
  });

  it('records indeterminate decisions without upgrading them', () => {
    const engine = new PolicyEngine([{ id: 'allow-edit', effect: 'allow', actions: ['edit'] }]);
    const malformed = engine.evaluate({ ...request, principal: { kind: 'agent', id: '' } });
    expect(createPolicyDecisionRecord(malformed, trace, 5).decision).toBe('indeterminate');
  });

  it('rejects malformed trace refs and timestamps', () => {
    const engine = new PolicyEngine([]);
    const decision = engine.evaluate(request);
    expect(() => createPolicyDecisionRecord(decision, { traceId: 'xyz' }, 1)).toThrow();
    expect(() => createPolicyDecisionRecord(decision, { traceId: '0'.repeat(32) }, 1)).toThrow();
    expect(() => createPolicyDecisionRecord(decision, { traceId: ['a'.repeat(32)] as never }, 1)).toThrow();
    expect(() => createPolicyDecisionRecord(decision, { traceId: trace.traceId, spanId: 'no' }, 1)).toThrow();
    expect(() => createPolicyDecisionRecord(
      decision,
      { traceId: trace.traceId, spanId: { toString: (): string => 'b'.repeat(16) } as never },
      1,
    )).toThrow();
    expect(() => createPolicyDecisionRecord(decision, trace, -1)).toThrow();
    expect(() => createPolicyDecisionRecord(decision, trace, Number.NaN)).toThrow();
  });
});
