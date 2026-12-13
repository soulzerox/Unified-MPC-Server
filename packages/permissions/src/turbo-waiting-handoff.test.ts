import { describe, expect, it } from 'vitest';
import type { PolicyDecisionKind } from './policy-engine.js';
import {
  evaluateTurboBranchStates,
  type TurboBranchStep,
} from './turbo-waiting-approval.js';
import {
  buildTurboWaitingHandoff,
  verifyTurboWaitingHandoff,
  type FrozenActionRef,
  type TurboWaitingScope,
} from './turbo-waiting-handoff.js';

const FP_A = `sha256:${'a'.repeat(64)}`;
const FP_B = `sha256:${'b'.repeat(64)}`;
const FP_C = `sha256:${'c'.repeat(64)}`;

const step = (stepId: string, decision: PolicyDecisionKind, dependsOn?: readonly string[]): TurboBranchStep =>
  dependsOn === undefined ? { stepId, decision } : { stepId, decision, dependsOn };

const steps: readonly TurboBranchStep[] = [
  step('a', 'allow'),
  step('ask', 'requires_approval', ['a']),
  step('after-ask', 'allow', ['ask']),
  step('maybe', 'indeterminate'),
  step('independent', 'allow'),
];

const frozen: readonly FrozenActionRef[] = [
  { stepId: 'ask', actionFingerprint: FP_A },
  { stepId: 'maybe', actionFingerprint: FP_B },
];

const scope: TurboWaitingScope = {
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
};

const evaluate = (): ReturnType<typeof evaluateTurboBranchStates> =>
  evaluateTurboBranchStates(steps);

describe('Turbo waiting handoff (#162/#19)', () => {
  it('binds only waiting steps to their frozen-action fingerprints, sorted, with scope fingerprint', () => {
    const evaluation = evaluate();
    const handoff = buildTurboWaitingHandoff(steps, evaluation, frozen, scope);
    expect(handoff).toMatchObject({
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      executionGeneration: 3,
      entries: [
        { stepId: 'ask', decision: 'requires_approval', actionFingerprint: FP_A },
        { stepId: 'maybe', decision: 'indeterminate', actionFingerprint: FP_B },
      ],
    });
    expect(handoff.handoffFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyTurboWaitingHandoff(handoff, steps, evaluation, frozen, scope)).toEqual({ ok: true });
    // Input order of frozen actions does not change the record.
    const reversed = buildTurboWaitingHandoff(steps, evaluation, [...frozen].reverse(), scope);
    expect(reversed).toEqual(handoff);
  });

  it('produces an empty handoff when nothing waits, and refuses frozen actions for non-waiting steps', () => {
    const runnableSteps = [step('a', 'allow'), step('b', 'allow', ['a'])] as const;
    const evaluation = evaluateTurboBranchStates(runnableSteps);
    const handoff = buildTurboWaitingHandoff(runnableSteps, evaluation, [], scope);
    expect(handoff.entries).toEqual([]);
    expect(verifyTurboWaitingHandoff(handoff, runnableSteps, evaluation, [], scope)).toEqual({ ok: true });
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluate(), [...frozen, { stepId: 'after-ask', actionFingerprint: FP_C }], scope),
    ).toThrow(TypeError);
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluate(), [...frozen, { stepId: 'independent', actionFingerprint: FP_C }], scope),
    ).toThrow(TypeError);
  });

  it('refuses missing, duplicate or malformed frozen actions at build time', () => {
    const evaluation = evaluate();
    expect(() => buildTurboWaitingHandoff(steps, evaluation, [frozen[0]!], scope)).toThrow(TypeError);
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluation, [...frozen, { stepId: 'ask', actionFingerprint: FP_C }], scope),
    ).toThrow(TypeError);
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluation, [{ stepId: 'ask', actionFingerprint: 'nope' }, frozen[1]!], scope),
    ).toThrow(TypeError);
    const asFrozen = (value: unknown): readonly FrozenActionRef[] => value as readonly FrozenActionRef[];
    expect(() => buildTurboWaitingHandoff(steps, evaluation, asFrozen('ask'), scope)).toThrow(TypeError);
    expect(() => buildTurboWaitingHandoff(steps, evaluation, asFrozen([null, frozen[1]!]), scope)).toThrow(TypeError);
  });

  it('refuses malformed scope and stale evaluations at build time', () => {
    const evaluation = evaluate();
    expect(() => buildTurboWaitingHandoff(steps, evaluation, frozen, { ...scope, workspaceId: ' ' })).toThrow(TypeError);
    expect(() => buildTurboWaitingHandoff(steps, evaluation, frozen, { ...scope, goalId: '' })).toThrow(TypeError);
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluation, frozen, { ...scope, executionGeneration: 1e21 }),
    ).toThrow(TypeError);
    expect(() =>
      buildTurboWaitingHandoff(steps, evaluation, frozen, { ...scope, executionGeneration: -1 }),
    ).toThrow(TypeError);
    // Evaluation that disagrees with a fresh recomputation from steps is stale.
    const tampered = { ...evaluation, waitingApprovalStepIds: ['ask'] };
    expect(() => buildTurboWaitingHandoff(steps, tampered, frozen, scope)).toThrow(TypeError);
  });

  it('verify fails closed per drifted field in stable reason order', () => {
    const evaluation = evaluate();
    const handoff = buildTurboWaitingHandoff(steps, evaluation, frozen, scope);
    expect(verifyTurboWaitingHandoff(handoff, steps, evaluation, frozen, { ...scope, goalId: 'goal-2' }))
      .toEqual({ ok: false, reason: 'scope-mismatch' });
    expect(verifyTurboWaitingHandoff(handoff, steps, { ...evaluation, waitingApprovalStepIds: ['ask'] }, frozen, scope))
      .toEqual({ ok: false, reason: 'waiting-set-mismatch' });
    expect(verifyTurboWaitingHandoff(
      { ...handoff, entries: handoff.entries.filter((e) => e.stepId === 'ask') },
      steps, evaluation, frozen, scope,
    )).toEqual({ ok: false, reason: 'waiting-set-mismatch' });
    expect(verifyTurboWaitingHandoff(
      handoff, steps, evaluation,
      [{ stepId: 'ask', actionFingerprint: FP_C }, frozen[1]!], scope,
    )).toEqual({ ok: false, reason: 'frozen-action-mismatch' });
    expect(verifyTurboWaitingHandoff(
      { ...handoff, handoffFingerprint: FP_C }, steps, evaluation, frozen, scope,
    )).toEqual({ ok: false, reason: 'handoff-fingerprint-mismatch' });
    // Forgery: duplicate one entry, omit another, copy the legitimate fingerprint.
    const askEntry = handoff.entries.find((e) => e.stepId === 'ask')!;
    expect(verifyTurboWaitingHandoff(
      { ...handoff, entries: [askEntry, askEntry] }, steps, evaluation, frozen, scope,
    )).toEqual({ ok: false, reason: 'waiting-set-mismatch' });
  });

  it('verify never throws on garbage handoffs, steps, evaluations, frozen actions or scope', () => {
    const evaluation = evaluate();
    const handoff = buildTurboWaitingHandoff(steps, evaluation, frozen, scope);
    const asHandoff = (value: unknown): typeof handoff => value as typeof handoff;
    const asSteps = (value: unknown): readonly TurboBranchStep[] => value as readonly TurboBranchStep[];
    const asFrozen = (value: unknown): readonly FrozenActionRef[] => value as readonly FrozenActionRef[];
    const asScope = (value: unknown): TurboWaitingScope => value as TurboWaitingScope;
    expect(verifyTurboWaitingHandoff(asHandoff(null), steps, evaluation, frozen, scope))
      .toEqual({ ok: false, reason: 'malformed-handoff' });
    expect(verifyTurboWaitingHandoff({ ...handoff, executionGeneration: 1e21 }, steps, evaluation, frozen, scope))
      .toEqual({ ok: false, reason: 'malformed-handoff' });
    expect(verifyTurboWaitingHandoff({ ...handoff, entries: 'ask' as never }, steps, evaluation, frozen, scope))
      .toEqual({ ok: false, reason: 'malformed-handoff' });
    expect(verifyTurboWaitingHandoff(handoff, asSteps(null), evaluation, frozen, scope))
      .toEqual({ ok: false, reason: 'waiting-set-mismatch' });
    expect(verifyTurboWaitingHandoff(handoff, steps, null as never, frozen, scope))
      .toEqual({ ok: false, reason: 'waiting-set-mismatch' });
    expect(verifyTurboWaitingHandoff(handoff, steps, evaluation, asFrozen(null), scope))
      .toEqual({ ok: false, reason: 'frozen-action-mismatch' });
    expect(verifyTurboWaitingHandoff(handoff, steps, evaluation, frozen, asScope(null)))
      .toEqual({ ok: false, reason: 'scope-mismatch' });
  });
});
