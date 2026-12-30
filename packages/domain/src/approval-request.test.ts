import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  canonicalJsonStringify,
  computeApprovalActionFingerprint,
  isApprovalTargetState,
  MAX_CANONICAL_JSON_DEPTH,
  isActionFingerprint,
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  isValidApprovalRequestRecord,
  type ApprovalRequestRecord,
  type ApprovalTargetState,
} from './approval-request.js';

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const NOW = 1_780_000_000_000;

function record(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-1',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'BOUNDED_MUTATION',
    frozenActionJson: '{"tool":"edit","path":"src/a.ts"}',
    actionFingerprint: FINGERPRINT,
    scopeJson: '{"principal":{"kind":"agent","id":"agent-1"}}',
    agentRationale: 'Fix the failing test.',
    effectSummary: 'Edits src/a.ts in the workspace.',
    consequenceSummary: 'The file content changes.',
    declineEffect: 'The edit is skipped.',
    uncertainty: ['Effect confidence: limited'],
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

describe('approval request record (#19)', () => {
  it('accepts a well-formed record and the canonical fingerprint form', () => {
    expect(isValidApprovalRequestRecord(record())).toBe(true);
    expect(isValidApprovalRequestRecord(record({ goalId: undefined, agentRationale: undefined, uncertainty: undefined }))).toBe(true);
    expect(isValidApprovalRequestRecord(record({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736' }))).toBe(true);
    expect(isActionFingerprint(FINGERPRINT)).toBe(true);
    for (const bad of ['a'.repeat(64), `sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(63)}`, '', 42, null]) {
      expect(isActionFingerprint(bad)).toBe(false);
    }
  });

  it('refuses malformed identity, category, and fingerprint fields', () => {
    for (const bad of [
      record({ id: '' }),
      record({ id: 'has space' }),
      record({ id: 'x'.repeat(129) }),
      record({ workspaceId: '  ' }),
      record({ goalId: '' }),
      record({ traceId: 'not-a-trace-id' }),
      record({ category: 'EVERYTHING' as never }),
      record({ actionFingerprint: 'a'.repeat(64) }),
      record({ actionFingerprint: `sha256:${'g'.repeat(64)}` }),
    ]) {
      expect(isValidApprovalRequestRecord(bad)).toBe(false);
    }
    expect(isValidApprovalRequestRecord(null)).toBe(false);
    expect(isValidApprovalRequestRecord('ap-1')).toBe(false);
  });

  it('refuses unbounded payloads and broken clocks', () => {
    for (const bad of [
      record({ frozenActionJson: '' }),
      record({ frozenActionJson: 'x'.repeat(65_537) }),
      record({ scopeJson: '' }),
      record({ scopeJson: 'x'.repeat(8_193) }),
      record({ effectSummary: '' }),
      record({ consequenceSummary: 'x'.repeat(2_049) }),
      record({ declineEffect: '' }),
      record({ agentRationale: 'x'.repeat(2_049) }),
      record({ agentRationale: 7 as never }),
      record({ uncertainty: 'lots' as never }),
      record({ uncertainty: ['x'.repeat(513)] }),
      record({ uncertainty: Array.from({ length: 17 }, () => 'u') }),
      record({ createdAt: -1 }),
      record({ createdAt: 1.5 }),
      record({ expiresAt: NOW }),
      record({ expiresAt: NOW - 1 }),
      record({ expiresAt: 1e21 }),
    ]) {
      expect(isValidApprovalRequestRecord(bad)).toBe(false);
    }
  });

  it('accepts and bounds optional blast-radius, reversibility and safeguard analysis', () => {
    const full = record({
      blastRadius: ['src/a.ts', 'Dist build output'],
      reversibility: {
        canUndo: true,
        summary: 'The edit can be undone from the goal checkpoint.',
        recovery: 'Restore the workspace checkpoint.',
      },
      safeguards: ['Goal Workspace checkpoint', 'Git worktree isolation'],
    });
    expect(isValidApprovalRequestRecord(full)).toBe(true);
    expect(isValidApprovalRequestRecord(record({
      reversibility: { canUndo: false, summary: 'Untracked file has no backup.' },
    }))).toBe(true);
    const protoBacked = Object.create({ canUndo: true, summary: 'Inherited claim.' }) as Record<string, unknown>;
    const accessorBacked: Record<string, unknown> = {};
    Object.defineProperty(accessorBacked, 'canUndo', { enumerable: true, get: () => true });
    Object.defineProperty(accessorBacked, 'summary', { enumerable: true, get: () => 'Accessor claim.' });
    for (const bad of [
      record({ blastRadius: 'many' as never }),
      record({ blastRadius: Array.from({ length: MAX_APPROVAL_BLAST_RADIUS_ENTRIES + 1 }, () => 'x') }),
      record({ blastRadius: ['x'.repeat(513)] }),
      record({ blastRadius: [7 as never] }),
      record({ safeguards: 'none' as never }),
      record({ safeguards: Array.from({ length: 9 }, () => 'x') }),
      record({ safeguards: ['x'.repeat(513)] }),
      record({ safeguards: [null as never] }),
      record({ reversibility: 'reversible' as never }),
      record({ reversibility: { canUndo: 'yes', summary: 'Maybe.' } as never }),
      record({ reversibility: { canUndo: true, summary: '' } }),
      record({ reversibility: { canUndo: true, summary: 'x'.repeat(2049) } }),
      record({ reversibility: { canUndo: true, summary: 'Ok.', recovery: '' } }),
      record({ reversibility: { canUndo: true, summary: 'Ok.', recovery: 'x'.repeat(2049) } }),
      record({ reversibility: null as never }),
      record({ reversibility: protoBacked as never }),
      record({ reversibility: accessorBacked as never }),
    ]) {
      expect(isValidApprovalRequestRecord(bad)).toBe(false);
    }
  });
});

describe('approval target-state binding (#19 §14)', () => {
  const targetState: ApprovalTargetState = {
    version: 1,
    algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
    digest: `sha256:${'c'.repeat(64)}`,
    kind: 'filesystem',
  };

  it('round-trips required/not-required records and accepts legacy absence', () => {
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: true, targetState }))).toBe(true);
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: false }))).toBe(true);
    expect(isValidApprovalRequestRecord(record())).toBe(true);
    for (const kind of ['filesystem', 'git', 'composite'] as const) {
      expect(isApprovalTargetState({ ...targetState, kind })).toBe(true);
    }
  });

  it('refuses malformed target state and inconsistent required/state combinations', () => {
    for (const badState of [
      null,
      [],
      'state',
      { ...targetState, extra: true },
      { ...targetState, version: 2 },
      { ...targetState, algorithm: 'other' },
      { ...targetState, digest: 'sha256:short' },
      { ...targetState, digest: `sha256:${'C'.repeat(64)}` },
      { ...targetState, kind: 'unknown' },
      Object.assign(Object.create({ kind: 'git' }), { ...targetState }),
    ]) {
      expect(isApprovalTargetState(badState)).toBe(false);
      expect(isValidApprovalRequestRecord(record({
        targetStateRequired: true,
        targetState: badState as never,
      }))).toBe(false);
    }
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: true }))).toBe(false);
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: false, targetState }))).toBe(false);
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: 'yes' as never, targetState }))).toBe(false);
    expect(isValidApprovalRequestRecord(record({ targetStateRequired: 'yes' as never }))).toBe(false);
    expect(isValidApprovalRequestRecord(record({ targetState }))).toBe(false);
  });
});

describe('canonical frozen-action fingerprint (#19 phase 2)', () => {
  it('is key-order independent, array-order sensitive, and skips undefined object props', () => {
    expect(canonicalJsonStringify({ b: 1, a: { d: [1, 2], c: null } }))
      .toBe('{"a":{"c":null,"d":[1,2]},"b":1}');
    expect(canonicalJsonStringify({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(computeApprovalActionFingerprint({ b: 1, a: 2 }))
      .toBe(computeApprovalActionFingerprint({ a: 2, b: 1 }));
    expect(computeApprovalActionFingerprint([1, 2])).not.toBe(computeApprovalActionFingerprint([2, 1]));
    expect(isActionFingerprint(computeApprovalActionFingerprint({ tool: 'delete' }))).toBe(true);
  });

  it('refuses non-JSON values loudly instead of fingerprinting a lossy rendering', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const sparseWithDecoration: unknown[] = [1, 2];
    delete sparseWithDecoration[0];
    (sparseWithDecoration as unknown as Record<string, unknown>).extra = 3;
    const symbolKeyed: Record<string | symbol, unknown> = { a: 1 };
    symbolKeyed[Symbol('hidden')] = 2;
    let getterReads = 0;
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, 'v', {
      enumerable: true,
      get: (): number => {
        getterReads += 1;
        return getterReads;
      },
    });
    const nonEnumerable: Record<string, unknown> = {};
    Object.defineProperty(nonEnumerable, 'hidden', { enumerable: false, value: 1 });
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 10n, Symbol('x'), (): number => 1, circular, { a: [undefined] }, { a: 1n }, new Date(0), { when: new Date(0) }, sparseWithDecoration, symbolKeyed, accessor, nonEnumerable]) {
      expect(() => canonicalJsonStringify(bad)).toThrow(TypeError);
    }
    expect(getterReads).toBe(0);
  });

  it('caps nesting depth with a TypeError instead of overflowing the stack', () => {
    const nestedObjectAt = (depth: number): unknown => {
      let current: unknown = 0;
      for (let index = 0; index < depth; index += 1) current = { v: current };
      return current;
    };
    const nestedArrayAt = (depth: number): unknown => {
      let current: unknown = 0;
      for (let index = 0; index < depth; index += 1) current = [current];
      return current;
    };
    expect(() => canonicalJsonStringify(nestedObjectAt(MAX_CANONICAL_JSON_DEPTH))).not.toThrow();
    expect(() => canonicalJsonStringify(nestedObjectAt(MAX_CANONICAL_JSON_DEPTH + 1))).toThrow(TypeError);
    expect(() => canonicalJsonStringify(nestedArrayAt(MAX_CANONICAL_JSON_DEPTH + 1))).toThrow(TypeError);
    expect(() => canonicalJsonStringify(nestedObjectAt(10_000))).toThrow(TypeError);
  });
});
