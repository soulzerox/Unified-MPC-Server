import { describe, expect, it } from 'vitest';
import { MAX_CONTEXT_BROKER_LIST_ITEMS, type ContextCapsule, type EvidenceRef } from './context-capsule.js';
import {
  modelAwareTokenBudget,
  selectContextCandidates,
  selectContextCapsuleEvidence,
  validateContextCandidates,
  type ContextCandidate,
} from './context-selection.js';

const cand = (refId: string, tokenCost: number, score: number, over: Partial<ContextCandidate> = {}): ContextCandidate => ({
  ref: { refId, kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: `sha256:${refId}` } satisfies EvidenceRef,
  tokenCost,
  score,
  ...over,
});

describe('Context selection (#132 phase 1)', () => {
  it('selects within budget by score density and keeps fitting cheaper candidates', () => {
    // Densities: a=10/10=1, b=9/10=0.9, c=8/10=0.8, cheap=4/5=0.8 (c ties cheap on density, wins on score).
    const receipt = selectContextCandidates([
      cand('c', 10, 8), cand('cheap', 5, 4), cand('a', 10, 10), cand('b', 10, 9),
    ], 25);
    expect(receipt.selected.map((s) => s.ref.refId)).toEqual(['a', 'b', 'cheap']);
    expect(receipt.totalTokens).toBe(25);
    expect(receipt.overBudget).toBe(false);
    expect(receipt.omitted).toEqual([
      expect.objectContaining({ refId: 'c', reason: 'over-budget' }),
    ]);
  });

  it('is deterministic regardless of input order', () => {
    const input = [cand('x', 10, 5), cand('y', 10, 5), cand('z', 10, 9)];
    const forward = selectContextCandidates(input, 20);
    const reversed = selectContextCandidates([...input].reverse(), 20);
    expect(reversed.selected.map((s) => s.ref.refId)).toEqual(forward.selected.map((s) => s.ref.refId));
    // Equal density+score ties break by refId ascending.
    expect(forward.selected.map((s) => s.ref.refId)).toEqual(['z', 'x']);
  });

  it('dedupes candidates pointing at the same evidence, keeping the best', () => {
    const receipt = selectContextCandidates([
      cand('e1', 10, 3), cand('e1', 10, 7), cand('e2', 10, 1),
    ], 100);
    expect(receipt.selected.map((s) => [s.ref.refId, s.score])).toEqual([['e1', 7], ['e2', 1]]);
    expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'e1', reason: 'duplicate' })]);
  });

  it('keeps the best-ranked duplicate by score density, not raw score', () => {
    // Densities: dense=2/2=1, costly=9/10=0.9. Both point at e1.
    const input = [cand('e1', 10, 9), cand('e1', 2, 2)];
    for (const candidates of [input, [...input].reverse()]) {
      const receipt = selectContextCandidates(candidates, 5);
      expect(receipt.selected.map((s) => [s.ref.refId, s.tokenCost, s.score])).toEqual([['e1', 2, 2]]);
      expect(receipt.totalTokens).toBe(2);
      expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'e1', reason: 'duplicate' })]);
    }
  });

  it('treats ref ids that differ only by surrounding whitespace as the same evidence', () => {
    const receipt = selectContextCandidates([
      cand('e1', 10, 3),
      cand('e1', 10, 7, {
        ref: { refId: ' e1 ', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:e1' },
      }),
    ], 100);
    expect(receipt.selected.map((s) => [s.ref.refId, s.score])).toEqual([[' e1 ', 7]]);
    expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'e1', reason: 'duplicate' })]);
    const capsuleReceipt = selectContextCapsuleEvidence(capsule(), [
      cand('e1', 10, 5, {
        ref: { refId: ' e1 ', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:e1' },
      }),
    ]);
    expect(capsuleReceipt.selected.map((s) => s.ref.refId)).toEqual([' e1 ']);
  });

  it('always selects pinned candidates and reports over-budget honestly', () => {
    const receipt = selectContextCandidates([
      cand('pin', 50, 1, { pinned: true }), cand('other', 10, 100),
    ], 20);
    expect(receipt.selected.map((s) => s.ref.refId)).toEqual(['pin']);
    expect(receipt.overBudget).toBe(true);
    expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'other', reason: 'over-budget' })]);
  });

  it('never selects restricted evidence without a policy grant', () => {
    const restricted = cand('secret', 5, 999, {
      ref: { refId: 'secret', kind: 'doc', workspaceId: 'ws-1', sourceFingerprint: 'sha256:s', restricted: true },
    });
    const receipt = selectContextCandidates([restricted, cand('ok', 5, 1)], 100);
    expect(receipt.selected.map((s) => s.ref.refId)).toEqual(['ok']);
    expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'secret', reason: 'restricted' })]);
  });

  it('rejects malformed budgets and candidates', () => {
    expect(() => validateContextCandidates(null as never)).toThrow(/candidates must be an array/);
    expect(() => selectContextCandidates(null as never, 10)).toThrow(/candidates must be an array/);
    expect(() => selectContextCandidates([null as never], 10)).toThrow(/candidate must be an object/);
    expect(() => selectContextCandidates([cand('a', 5, 1, { ref: null as never })], 10))
      .toThrow(/candidate ref must be an object/);
    expect(() => selectContextCandidates([cand('a', 5, 1, {
      ref: { refId: 1 as never, kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:a' },
    })], 10)).toThrow(/evidence refId must be a string/);
    expect(() => selectContextCandidates([cand('a', 5, 1, {
      ref: { refId: 'a', kind: 'rumor' as never, workspaceId: 'ws-1', sourceFingerprint: 'sha256:a' },
    })], 10)).toThrow(/unsupported evidence kind/);
    expect(() => selectContextCandidates([cand('a', 5, 1, {
      ref: { refId: 'a', kind: 'structural', workspaceId: ' ', sourceFingerprint: 'sha256:a' },
    })], 10)).toThrow(/workspaceId/);
    expect(() => selectContextCandidates([cand('a', 5, 1, {
      ref: { refId: 'a', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: '' },
    })], 10)).toThrow(/sourceFingerprint/);
    expect(() => selectContextCandidates([cand('a', 5, 1, {
      ref: {
        refId: 'a', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:a', restricted: 'yes' as never,
      },
    })], 10)).toThrow(/restricted must be a boolean/);
    expect(() => selectContextCandidates([cand('a', 5, 1, { pinned: 'yes' as never })], 10))
      .toThrow(/pinned must be a boolean/);
    expect(() => selectContextCandidates([], 0)).toThrow();
    expect(() => selectContextCandidates([], Number.MAX_SAFE_INTEGER + 1)).toThrow(/budget/);
    expect(() => selectContextCandidates([cand('a', 0, 1)], 10)).toThrow();
    expect(() => selectContextCandidates([cand('a', Number.MAX_SAFE_INTEGER + 1, 1)], 10)).toThrow(/tokenCost/);
    expect(() => selectContextCandidates([
      cand('a', Number.MAX_SAFE_INTEGER, 1, { pinned: true }),
      cand('b', Number.MAX_SAFE_INTEGER, 1, { pinned: true }),
    ], 10)).toThrow(/safe integer range/);
    expect(() => selectContextCandidates([cand('a', 5, -1)], 10)).toThrow();
    expect(() => selectContextCandidates([cand('a', 5, Number.NaN)], 10)).toThrow();
    expect(() => selectContextCandidates([cand(' ', 5, 1)], 10)).toThrow();
  });

  it('caps candidate lists at the shared context broker list bound', () => {
    const candidates = Array.from(
      { length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 },
      (_, index) => cand(`e-${index}`, 1, 1),
    );
    expect(() => validateContextCandidates(candidates)).toThrow(/at most 256/);
    expect(() => selectContextCandidates(candidates, 1)).toThrow(/at most 256/);
  });

  it('returns an empty receipt for no candidates and allows an exact-fit budget', () => {
    expect(selectContextCandidates([], 10)).toMatchObject({ selected: [], omitted: [], totalTokens: 0, overBudget: false });
    expect(selectContextCandidates([cand('a', 10, 1)], 10).selected).toHaveLength(1);
  });
});

const capsule = (over: Partial<ContextCapsule> = {}): ContextCapsule => ({
  capsuleId: 'cap-1',
  schemaVersion: 1,
  audience: 'primary',
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  executionGeneration: 1,
  delegationDepth: 0,
  objective: 'select context',
  constraints: [],
  authorityActions: ['read'],
  evidenceRefs: [
    { refId: 'e1', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:e1' },
    { refId: 'e2', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:e2' },
  ],
  tokenBudget: 20,
  ...over,
});

describe('modelAwareTokenBudget (#143 independent agent budgets)', () => {
  it('derives each agent budget from its model window and reserved overhead', () => {
    expect(modelAwareTokenBudget({ modelContextWindowTokens: 64_000, reservedTokens: 16_000 })).toBe(48_000);
    expect(modelAwareTokenBudget({ modelContextWindowTokens: 32_000, reservedTokens: 8_000, maxShare: 0.25 })).toBe(6_000);
    expect(modelAwareTokenBudget({ modelContextWindowTokens: 64_000, reservedTokens: 16_000, maxShare: 0.25 })).toBe(12_000);
  });

  it('never returns a non-positive or fractional budget', () => {
    expect(modelAwareTokenBudget({ modelContextWindowTokens: 10, reservedTokens: 5, maxShare: 0.25 })).toBe(1);
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 10, reservedTokens: 5, maxShare: 0.01 }))
      .toThrow(/at least 1 token/);
  });

  it('rejects malformed model profiles and exhausted windows', () => {
    expect(() => modelAwareTokenBudget(null as never)).toThrow(/budget profile must be an object/);
    expect(() => modelAwareTokenBudget([] as never)).toThrow(/budget profile must be an object/);
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 0, reservedTokens: 0 })).toThrow();
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 1.5, reservedTokens: 0 })).toThrow();
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 100, reservedTokens: 100 })).toThrow(/no context window/);
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 100, reservedTokens: -1 })).toThrow();
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 100, reservedTokens: 0, maxShare: 0 })).toThrow();
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 100, reservedTokens: 0, maxShare: 1.1 })).toThrow();
    expect(() => modelAwareTokenBudget({ modelContextWindowTokens: 100, reservedTokens: 0, maxShare: Number.NaN })).toThrow();
  });
});

describe('selectContextCapsuleEvidence (#143 / #132 wiring)', () => {
  it('selects only capsule evidence within the capsule budget', () => {
    const receipt = selectContextCapsuleEvidence(capsule(), [cand('e1', 10, 5), cand('e2', 10, 1)]);
    expect(receipt.selected.map((s) => s.ref.refId)).toEqual(['e1', 'e2']);
    expect(receipt.budget).toBe(20);
    expect(receipt.totalTokens).toBe(20);
    expect(receipt.overBudget).toBe(false);
  });

  it('refuses candidates outside the capsule or carrying mutated evidence', () => {
    expect(() => selectContextCapsuleEvidence(capsule(), [cand('foreign', 5, 1)]))
      .toThrow(/not in capsule/);
    expect(() => selectContextCapsuleEvidence(capsule(), [cand('e1', 5, 1, {
      ref: { refId: 'e1', kind: 'doc', workspaceId: 'ws-1', sourceFingerprint: 'sha256:e1' },
    })])).toThrow(/does not match capsule evidence/);
    expect(() => selectContextCapsuleEvidence(capsule(), [cand('e1', 5, 1, {
      ref: { refId: 'e1', kind: 'structural', workspaceId: 'ws-1', sourceFingerprint: 'sha256:tampered' },
    })])).toThrow(/does not match capsule evidence/);
  });

  it('honours pinned candidates and reports over-budget honestly', () => {
    const receipt = selectContextCapsuleEvidence(capsule({ tokenBudget: 10 }), [
      cand('e1', 20, 1, { pinned: true }), cand('e2', 5, 10),
    ]);
    expect(receipt.selected.map((s) => s.ref.refId)).toEqual(['e1']);
    expect(receipt.overBudget).toBe(true);
    expect(receipt.omitted).toEqual([expect.objectContaining({ refId: 'e2', reason: 'over-budget' })]);
  });

  it('validates the capsule before selecting', () => {
    expect(() => selectContextCapsuleEvidence(capsule({ tokenBudget: 0 }), [cand('e1', 5, 1)]))
      .toThrow(/tokenBudget/);
    expect(() => selectContextCapsuleEvidence(capsule(), null as never))
      .toThrow(/candidates must be an array/);
    expect(() => selectContextCapsuleEvidence(capsule(), [null as never]))
      .toThrow(/candidate must be an object/);
    expect(() => selectContextCapsuleEvidence(capsule(), [[] as never]))
      .toThrow(/candidate must be an object/);
    expect(() => selectContextCapsuleEvidence(capsule(), [{
      ref: [] as never,
      tokenCost: 5,
      score: 1,
    }])).toThrow(/candidate ref must be an object/);
  });
});
