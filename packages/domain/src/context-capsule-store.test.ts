import { describe, expect, it } from 'vitest';
import {
  deriveChildCapsule,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';
import { ContextCapsuleStore, MAX_CONTEXT_CAPSULES } from './context-capsule-store.js';

const ref = (refId: string, over: Partial<EvidenceRef> = {}): EvidenceRef => ({
  refId,
  kind: 'structural',
  workspaceId: 'ws-1',
  sourceFingerprint: `sha256:${refId}`,
  ...over,
});

const parent: ContextCapsule = {
  capsuleId: 'cap-parent',
  schemaVersion: 1,
  audience: 'primary',
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
  delegationDepth: 0,
  objective: 'ship the feature',
  constraints: ['no force push'],
  authorityActions: ['read', 'edit'],
  evidenceRefs: [ref('e1'), ref('e2')],
  tokenBudget: 32000,
};

function childOf(capsuleId: string): ContextCapsule {
  return deriveChildCapsule(parent, {
    capsuleId,
    delegationId: `del-${capsuleId}`,
    objective: 'review the diff',
    authorityActions: ['read'],
    evidenceRefIds: ['e1'],
    tokenBudget: 6000,
  });
}

describe('ContextCapsuleStore (#143 broker lifecycle)', () => {
  it('puts, gets and lists capsules defensively', () => {
    const store = new ContextCapsuleStore();
    const stored = store.put(parent);
    expect(stored).toEqual(parent);
    expect(stored).not.toBe(parent);
    expect(store.get('cap-parent')).toEqual(parent);
    expect(store.get('missing')).toBeUndefined();
    expect(store.has('cap-parent')).toBe(true);
    expect(store.size).toBe(1);
    expect(store.list().map((c) => c.capsuleId)).toEqual(['cap-parent']);
    // Mutating caller input or returned copies must not corrupt the store.
    (parent.evidenceRefs as EvidenceRef[]).push(ref('e3'));
    (stored.constraints as string[]).push('mutated');
    expect(store.get('cap-parent')?.evidenceRefs.map((r) => r.refId)).toEqual(['e1', 'e2']);
    expect(store.get('cap-parent')?.constraints).toEqual(['no force push']);
    (parent.evidenceRefs as EvidenceRef[]).pop();
  });

  it('treats capsules as immutable: identical re-put is idempotent, conflicting re-put refuses', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    expect(() => store.put({ ...parent })).not.toThrow();
    expect(store.size).toBe(1);
    expect(() => store.put({ ...parent, tokenBudget: 1 })).toThrow(/already exists/);
    expect(() => store.put({ ...parent, constraints: ['other'] })).toThrow(/already exists/);
    expect(store.get('cap-parent')?.tokenBudget).toBe(32000);
  });

  it('validates on put and enforces the capacity ceiling', () => {
    const store = new ContextCapsuleStore({ maxCapsules: 1 });
    expect(() => store.put({ ...parent, tokenBudget: 0 })).toThrow();
    expect(store.size).toBe(0);
    store.put(parent);
    expect(() => store.put(childOf('cap-child'))).toThrow(/capacity/);
    expect(() => new ContextCapsuleStore({ maxCapsules: 0 })).toThrow();
    expect(() => new ContextCapsuleStore({ maxCapsules: MAX_CONTEXT_CAPSULES + 1 })).toThrow();
    expect(() => new ContextCapsuleStore({ maxCapsules: 1.5 })).toThrow();
  });

  it('removes capsules explicitly', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    expect(store.remove('cap-parent')).toBe(true);
    expect(store.remove('cap-parent')).toBe(false);
    expect(store.size).toBe(0);
    store.put(parent);
    expect(store.size).toBe(1);
  });

  it('finds direct children by parent id, sorted deterministically', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    store.put(childOf('cap-child-b'));
    store.put(childOf('cap-child-a'));
    expect(store.childrenOf('cap-parent').map((c) => c.capsuleId)).toEqual(['cap-child-a', 'cap-child-b']);
    expect(store.childrenOf('cap-child-a')).toEqual([]);
    expect(store.childrenOf('missing')).toEqual([]);
  });

  it('walks lineage root-first through registered parents only', () => {
    const store = new ContextCapsuleStore();
    const child = childOf('cap-child');
    const grandchild = deriveChildCapsule(child, {
      capsuleId: 'cap-grandchild',
      delegationId: 'del-grandchild',
      objective: 'check one file',
      authorityActions: ['read'],
      evidenceRefIds: ['e1'],
      tokenBudget: 1000,
    });
    store.put(child);
    store.lineage('cap-child');
    expect(store.lineage('cap-child').map((c) => c.capsuleId)).toEqual(['cap-child']);
    store.put(parent);
    store.put(grandchild);
    expect(store.lineage('cap-grandchild').map((c) => c.capsuleId))
      .toEqual(['cap-parent', 'cap-child', 'cap-grandchild']);
    expect(store.lineage('missing')).toBeUndefined();
  });

  it('refuses cyclic lineage instead of looping', () => {
    const store = new ContextCapsuleStore();
    const a: ContextCapsule = { ...parent, capsuleId: 'cap-a', parentCapsuleId: 'cap-b' };
    const b: ContextCapsule = { ...parent, capsuleId: 'cap-b', parentCapsuleId: 'cap-a' };
    store.put(a);
    store.put(b);
    expect(() => store.lineage('cap-a')).toThrow(/cycle/);
  });
});
