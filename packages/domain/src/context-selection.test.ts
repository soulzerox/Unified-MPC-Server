import { describe, expect, it } from 'vitest';
import type { EvidenceRef } from './context-capsule.js';
import {
  selectContextCandidates,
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
    expect(() => selectContextCandidates([], 0)).toThrow();
    expect(() => selectContextCandidates([cand('a', 0, 1)], 10)).toThrow();
    expect(() => selectContextCandidates([cand('a', 5, -1)], 10)).toThrow();
    expect(() => selectContextCandidates([cand('a', 5, Number.NaN)], 10)).toThrow();
    expect(() => selectContextCandidates([cand(' ', 5, 1)], 10)).toThrow();
  });

  it('returns an empty receipt for no candidates and allows an exact-fit budget', () => {
    expect(selectContextCandidates([], 10)).toMatchObject({ selected: [], omitted: [], totalTokens: 0, overBudget: false });
    expect(selectContextCandidates([cand('a', 10, 1)], 10).selected).toHaveLength(1);
  });
});
