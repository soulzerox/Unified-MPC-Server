import { describe, expect, it } from 'vitest';
import type { PolicyDecisionKind } from './policy-engine.js';
import {
  evaluateTurboBranchStates,
  type TurboBranchStep,
} from './turbo-waiting-approval.js';

const step = (stepId: string, decision: PolicyDecisionKind, dependsOn?: readonly string[]): TurboBranchStep =>
  dependsOn === undefined ? { stepId, decision } : { stepId, decision, dependsOn };

const statesOf = (states: readonly { stepId: string; state: string }[]): Record<string, string> =>
  Object.fromEntries(states.map((s) => [s.stepId, s.state]));

describe('evaluateTurboBranchStates (#162 waiting_approval)', () => {
  it('marks an all-allow chain runnable in input order', () => {
    const result = evaluateTurboBranchStates([
      step('a', 'allow'),
      step('b', 'allow', ['a']),
      step('c', 'allow', ['b']),
    ]);
    expect(result.states).toEqual([
      { stepId: 'a', state: 'runnable' },
      { stepId: 'b', state: 'runnable' },
      { stepId: 'c', state: 'runnable' },
    ]);
    expect(result.runnableStepIds).toEqual(['a', 'b', 'c']);
    expect(result.waitingApprovalStepIds).toEqual([]);
    expect(result.partiallyBlocked).toBe(false);
  });

  it('marks only the asking step waiting_approval; dependents wait, independents run', () => {
    const result = evaluateTurboBranchStates([
      step('a', 'allow'),
      step('ask', 'requires_approval', ['a']),
      step('after-ask', 'allow', ['ask']),
      step('independent', 'allow'),
    ]);
    expect(statesOf(result.states)).toEqual({
      a: 'runnable',
      ask: 'waiting_approval',
      'after-ask': 'waiting_dependency',
      independent: 'runnable',
    });
    expect(result.waitingApprovalStepIds).toEqual(['ask']);
    expect(result.runnableStepIds).toEqual(['a', 'independent']);
    expect(result.partiallyBlocked).toBe(true);
  });

  it('treats indeterminate like requires_approval (conservative, never runnable)', () => {
    const result = evaluateTurboBranchStates([
      step('maybe', 'indeterminate'),
      step('next', 'allow', ['maybe']),
    ]);
    expect(result.states).toEqual([
      { stepId: 'maybe', state: 'waiting_approval' },
      { stepId: 'next', state: 'waiting_dependency' },
    ]);
    expect(result.partiallyBlocked).toBe(true);
  });

  it('propagates deny as blocked to dependents without touching independents', () => {
    const result = evaluateTurboBranchStates([
      step('denied', 'deny'),
      step('child', 'allow', ['denied']),
      step('grandchild', 'requires_approval', ['child']),
      step('free', 'allow'),
    ]);
    expect(statesOf(result.states)).toEqual({
      denied: 'blocked',
      child: 'blocked',
      grandchild: 'blocked',
      free: 'runnable',
    });
    expect(result.blockedStepIds).toEqual(['denied', 'child', 'grandchild']);
    expect(result.waitingApprovalStepIds).toEqual([]);
    expect(result.partiallyBlocked).toBe(false);
  });

  it('resolves forward references and diamond dependencies', () => {
    const result = evaluateTurboBranchStates([
      step('join', 'allow', ['left', 'right']),
      step('right', 'allow', ['root']),
      step('left', 'requires_approval', ['root']),
      step('root', 'allow'),
    ]);
    expect(statesOf(result.states)).toEqual({
      join: 'waiting_dependency',
      right: 'runnable',
      left: 'waiting_approval',
      root: 'runnable',
    });
  });

  it('refuses malformed graphs at the runtime boundary', () => {
    expect(() => evaluateTurboBranchStates('nope' as never)).toThrow();
    expect(() => evaluateTurboBranchStates([step('a', 'allow'), step('a', 'allow')])).toThrow(/duplicate/);
    expect(() => evaluateTurboBranchStates([step(' ', 'allow')])).toThrow();
    expect(() => evaluateTurboBranchStates([step('a', 'maybe' as never)])).toThrow();
    expect(() => evaluateTurboBranchStates([step('a', 'allow', 'b' as never)])).toThrow();
    expect(() => evaluateTurboBranchStates([step('a', 'allow', ['missing'])])).toThrow(/unknown/);
    expect(() => evaluateTurboBranchStates([
      step('a', 'allow', ['b']),
      step('b', 'allow', ['a']),
    ])).toThrow(/cycle/);
    expect(() => evaluateTurboBranchStates([step('a', 'allow', ['a'])])).toThrow(/cycle/);
    expect(() => evaluateTurboBranchStates([null as never])).toThrow();
  });

  it('handles the empty step list', () => {
    expect(evaluateTurboBranchStates([])).toEqual({
      states: [],
      runnableStepIds: [],
      waitingApprovalStepIds: [],
      blockedStepIds: [],
      partiallyBlocked: false,
    });
  });
});
