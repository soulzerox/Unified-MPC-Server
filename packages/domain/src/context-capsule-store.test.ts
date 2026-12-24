import { describe, expect, it } from 'vitest';
import {
  ContextBrokerValidationError,
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  deriveChildCapsule,
  type ContextCapsule,
  type DeriveChildCapsuleInput,
  type EvidenceRef,
} from './context-capsule.js';
import {
  ContextBroker,
  ContextCapsuleStore,
  ContextLeaseRegistry,
  MAX_CONTEXT_CAPSULES,
  MAX_CONTEXT_LEASES,
  completeDelegatedContext,
  isContextLeaseActive,
  planContextReclaim,
  reclaimContextCapsules,
  validateContextLease,
  type ContextLease,
} from './context-capsule-store.js';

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
    expect(() => store.put(null as never)).toThrow(/capsule must be an object/);
    expect(() => store.put({ ...parent, tokenBudget: 0 })).toThrow();
    expect(store.size).toBe(0);
    store.put(parent);
    expect(() => store.put(childOf('cap-child'))).toThrow(/capacity/);
    expect(() => new ContextCapsuleStore({ maxCapsules: 0 })).toThrow();
    expect(() => new ContextCapsuleStore({ maxCapsules: MAX_CONTEXT_CAPSULES + 1 })).toThrow();
    expect(() => new ContextCapsuleStore({ maxCapsules: 1.5 })).toThrow();
    expect(() => new ContextCapsuleStore(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => new ContextCapsuleStore(3 as never)).toThrow(/capsule store options must be an object/);
  });

  it('removes capsules explicitly', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    expect(store.remove('cap-parent')).toBe(true);
    expect(store.remove('cap-parent')).toBe(false);
    expect(() => store.get(' ')).toThrow(ContextBrokerValidationError);
    expect(() => store.has(42 as never)).toThrow(/capsuleId must be a string/);
    expect(() => store.remove(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => store.lineage('')).toThrow(/capsuleId must be non-empty/);
    const tooLongId = 'c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1);
    expect(() => store.get(tooLongId)).toThrow(/capsuleId must be at most 512 characters/);
    expect(() => store.has(tooLongId)).toThrow(/capsuleId must be at most 512 characters/);
    expect(() => store.remove(tooLongId)).toThrow(/capsuleId must be at most 512 characters/);
    expect(store.get('c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH))).toBeUndefined();
    expect(store.size).toBe(0);
    store.put(parent);
    expect(store.size).toBe(1);
  });

  it('normalizes capsule ids after trimming for store lookups and lineage', () => {
    const store = new ContextCapsuleStore();
    const paddedParent: ContextCapsule = { ...parent, capsuleId: ' cap-parent ' };
    const paddedChild = deriveChildCapsule(paddedParent, {
      capsuleId: 'cap-child',
      delegationId: 'del-cap-child',
      objective: 'review the diff',
      authorityActions: ['read'],
      evidenceRefIds: ['e1'],
      tokenBudget: 6000,
    });
    store.put(paddedParent);
    store.put(paddedChild);
    expect(store.get('cap-parent')).toEqual(paddedParent);
    expect(store.has(' cap-parent ')).toBe(true);
    expect(store.childrenOf('cap-parent').map((capsule) => capsule.capsuleId)).toEqual(['cap-child']);
    expect(store.lineage('cap-child').map((capsule) => capsule.capsuleId)).toEqual([' cap-parent ', 'cap-child']);
    expect(() => store.put(parent)).toThrow(/already exists/);
    expect(store.remove('cap-child')).toBe(true);
    expect(store.remove('cap-parent')).toBe(true);
    expect(store.size).toBe(0);
  });

  it('finds direct children by parent id, sorted deterministically', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    store.put(childOf('cap-child-b'));
    store.put(childOf('cap-child-a'));
    expect(store.childrenOf('cap-parent').map((c) => c.capsuleId)).toEqual(['cap-child-a', 'cap-child-b']);
    expect(store.childrenOf('cap-child-a')).toEqual([]);
    expect(store.childrenOf('missing')).toEqual([]);
    expect(() => store.childrenOf(' ')).toThrow(/parentCapsuleId/);
  });

  it('refuses forged lineage when listing direct children', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    store.put({ ...childOf('cap-forged'), authorityActions: ['read', 'publish'] });
    expect(() => store.childrenOf('cap-parent')).toThrow(/broadens parent/);

    const orphanStore = new ContextCapsuleStore();
    orphanStore.put(childOf('cap-orphan'));
    expect(orphanStore.childrenOf('cap-parent').map((c) => c.capsuleId)).toEqual(['cap-orphan']);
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

  it('refuses lineage containing forged parent-child narrowing', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    store.put({ ...childOf('cap-forged'), authorityActions: ['read', 'publish'] });
    expect(() => store.lineage('cap-forged')).toThrow(/broadens parent/);
  });

  it('refuses cyclic lineage instead of looping', () => {
    const store = new ContextCapsuleStore();
    const a: ContextCapsule = {
      ...parent, capsuleId: 'cap-a', audience: 'delegated', delegationId: 'del-a', parentCapsuleId: 'cap-b', delegationDepth: 1,
    };
    const b: ContextCapsule = {
      ...parent, capsuleId: 'cap-b', audience: 'delegated', delegationId: 'del-b', parentCapsuleId: 'cap-a', delegationDepth: 1,
    };
    store.put(a);
    store.put(b);
    expect(() => store.lineage('cap-a')).toThrow(/cycle/);
  });
});

const lease = (leaseId: string, over: Partial<ContextLease> = {}): ContextLease => ({
  leaseId,
  ownerId: `owner-${leaseId}`,
  workspaceId: 'ws-1',
  acquiredAtMs: 1_000,
  capsuleIds: ['cap-parent'],
  evidenceRefIds: ['e1'],
  ...over,
});

describe('ContextLeaseRegistry (#143 lease pinning)', () => {
  it('acquires leases defensively', () => {
    const registry = new ContextLeaseRegistry();
    const input = lease('lease-1');
    const stored = registry.acquire(input);
    expect(stored).toEqual(input);
    expect(stored).not.toBe(input);
    (input.capsuleIds as string[]).push('cap-other');
    (stored.evidenceRefIds as string[]).push('e2');
    expect(registry.activeLeases(1_000)).toEqual([lease('lease-1')]);
    expect(registry.size).toBe(1);
  });

  it('treats leases as immutable: identical re-acquire is idempotent, conflicting re-acquire refuses', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-1'));
    expect(() => registry.acquire(lease('lease-1'))).not.toThrow();
    expect(registry.size).toBe(1);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: ['cap-parent', 'cap-other'] })))
      .toThrow(/already exists/);
    expect(() => registry.acquire(lease('lease-1', { expiresAtMs: 2_000 }))).toThrow(/already exists/);
    expect(() => registry.acquire(lease('lease-1', { ownerId: 'other-owner' }))).toThrow(/already exists/);
  });

  it('validates lease shape and enforces the capacity ceiling', () => {
    const registry = new ContextLeaseRegistry({ maxLeases: 1 });
    expect(() => registry.acquire(null as never)).toThrow(/lease must be an object/);
    expect(() => registry.acquire(lease('lease-1', { leaseId: 1 as never }))).toThrow(/leaseId must be a string/);
    expect(() => registry.acquire(lease('lease-1', { leaseId: ' ' }))).toThrow(/leaseId/);
    expect(() => registry.acquire(lease('lease-1', { ownerId: '' }))).toThrow(/ownerId/);
    expect(() => registry.acquire(lease('lease-1', { workspaceId: '' }))).toThrow(/workspaceId/);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: [], evidenceRefIds: [] })))
      .toThrow(/at least one/);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: ['cap-a', 'cap-a'] }))).toThrow(/duplicate/);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: ['cap-a', ' cap-a '] }))).toThrow(/duplicate/);
    expect(() => registry.acquire(lease('lease-1', { evidenceRefIds: ['e1', 'e1'] }))).toThrow(/duplicate/);
    expect(() => registry.acquire(lease('lease-1', { evidenceRefIds: ['e1', ' e1 '] }))).toThrow(/duplicate/);
    const tooManyPins = Array.from({ length: 257 }, (_, index) => `pin-${index}`);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: tooManyPins }))).toThrow(/at most 256/);
    expect(() => registry.acquire(lease('lease-1', { evidenceRefIds: tooManyPins }))).toThrow(/at most 256/);
    expect(() => registry.acquire(lease('lease-1', { acquiredAtMs: -1 }))).toThrow(/acquiredAtMs/);
    expect(() => registry.acquire(lease('lease-1', { acquiredAtMs: 1.5 }))).toThrow(/acquiredAtMs/);
    expect(() => registry.acquire(lease('lease-1', { expiresAtMs: 1_000 }))).toThrow(/after acquiredAtMs/);
    expect(registry.size).toBe(0);
    registry.acquire(lease('lease-1'));
    expect(() => registry.acquire(lease('lease-2'))).toThrow(/capacity/);
    expect(() => new ContextLeaseRegistry({ maxLeases: 0 })).toThrow();
    expect(() => new ContextLeaseRegistry({ maxLeases: MAX_CONTEXT_LEASES + 1 })).toThrow();
    expect(() => new ContextLeaseRegistry(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => new ContextLeaseRegistry([] as never)).toThrow(/lease registry options must be an object/);
  });

  it('normalizes lease and owner ids after trimming across registry operations', () => {
    const registry = new ContextLeaseRegistry();
    const padded = lease(' lease-1 ', {
      ownerId: ' owner-1 ',
      expiresAtMs: 5_000,
      capsuleIds: [' cap-a '],
      evidenceRefIds: [' e1 '],
    });
    expect(registry.acquire(padded)).toEqual(padded);
    expect(registry.size).toBe(1);
    expect(() => registry.acquire(lease('lease-1', {
      ownerId: 'owner-1',
      expiresAtMs: 5_000,
      capsuleIds: [' cap-a '],
      evidenceRefIds: [' e1 '],
    }))).toThrow(/already exists/);
    expect(registry.renew('lease-1', 'owner-1', 6_000, 1_500)).toEqual({
      ...padded,
      expiresAtMs: 6_000,
    });
    expect(registry.pinnedCapsuleIds(1_000, 'ws-1')).toEqual(['cap-a']);
    expect(registry.release('lease-1', 'owner-1')).toBe(true);
    expect(registry.size).toBe(0);
    registry.acquire(lease(' lease-2 ', { ownerId: ' owner-2 ' }));
    expect(registry.releaseByOwner('owner-2')).toBe(1);
    expect(registry.size).toBe(0);
  });

  it('releases leases only for the recorded owner and allows re-acquire afterwards', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-1'));
    expect(() => registry.release('lease-1', 'other-owner')).toThrow(/not owned/);
    expect(registry.size).toBe(1);
    expect(registry.release('lease-1', 'owner-lease-1')).toBe(true);
    expect(registry.release('lease-1', 'owner-lease-1')).toBe(false);
    expect(registry.release('missing-lease', 'owner-missing')).toBe(false);
    expect(() => registry.release('lease-1', ' ')).toThrow(/ownerId/);
    expect(registry.size).toBe(0);
    expect(() => registry.acquire(lease('lease-1', { capsuleIds: ['cap-other'], evidenceRefIds: [] })))
      .not.toThrow();
  });

  it('releases every lease of one owner, including expired ones, without touching other owners', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-1'));
    registry.acquire(lease('lease-2', { capsuleIds: ['cap-2'], evidenceRefIds: ['e2'] }));
    registry.acquire(lease('lease-expired', {
      acquiredAtMs: 500,
      expiresAtMs: 900,
      capsuleIds: ['cap-expired'],
      evidenceRefIds: ['e-expired'],
    }));
    registry.acquire(lease('lease-other', { capsuleIds: ['cap-other'], evidenceRefIds: ['e-other'] }));
    expect(registry.releaseByOwner('owner-lease-1')).toBe(1);
    expect(registry.size).toBe(3);
    expect(registry.releaseByOwner('owner-missing')).toBe(0);
    expect(() => registry.releaseByOwner(' ')).toThrow(/ownerId/);
    expect(registry.size).toBe(3);
    expect(registry.releaseByOwner('owner-lease-expired')).toBe(1);
    expect(registry.list().map((l) => l.leaseId)).toEqual(['lease-2', 'lease-other']);
    expect(registry.pinnedCapsuleIds(1_000)).toEqual(['cap-2', 'cap-other']);
    expect(registry.releaseByOwner('owner-lease-1')).toBe(0);
    expect(() => registry.acquire(lease('lease-1'))).not.toThrow();
    expect(registry.size).toBe(3);
  });

  it('renews an owned active expiry forward without touching pins or acquisition time', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-1', { expiresAtMs: 2_000 }));
    const renewed = registry.renew('lease-1', 'owner-lease-1', 5_000, 1_500);
    expect(renewed).toEqual(lease('lease-1', { expiresAtMs: 5_000 }));
    expect(renewed).not.toBe(registry.list()[0]);
    expect(registry.activeLeases(4_000)).toEqual([lease('lease-1', { expiresAtMs: 5_000 })]);
    expect(() => registry.renew('lease-1', 'other-owner', 6_000, 1_600)).toThrow(/not owned/);
    expect(() => registry.renew('lease-1', 'owner-lease-1', 5_000, 1_600)).toThrow(/after current expiry/);
    expect(() => registry.renew('lease-1', 'owner-lease-1', 4_000, 1_600)).toThrow(/after current expiry/);
    expect(() => registry.renew('lease-1', 'owner-lease-1', 6_000, 5_000)).toThrow(/not active/);
    expect(() => registry.renew('missing-lease', 'owner-missing', 6_000, 1_600)).toThrow(/does not exist/);
    expect(() => registry.renew('lease-1', 'owner-lease-1', -1, 1_600)).toThrow(/expiresAtMs/);
    expect(registry.activeLeases(4_000)).toEqual([lease('lease-1', { expiresAtMs: 5_000 })]);
  });

  it('refuses to renew an open-ended lease', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-open'));
    expect(() => registry.renew('lease-open', 'owner-lease-open', 3_000, 1_500)).toThrow(/no expiry/);
    expect(registry.activeLeases(9_000)).toEqual([lease('lease-open')]);
  });

  it('treats expiry as inactive and prunes expired leases', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-open'));
    registry.acquire(lease('lease-expiring', { expiresAtMs: 2_000 }));
    expect(isContextLeaseActive(lease('lease-expiring', { expiresAtMs: 2_000 }), 2_000)).toBe(false);
    expect(isContextLeaseActive(lease('lease-expiring', { expiresAtMs: 2_000 }), 1_999)).toBe(true);
    expect(() => isContextLeaseActive(null as never, 1_000)).toThrow(ContextBrokerValidationError);
    expect(() => isContextLeaseActive({} as never, 1_000)).toThrow(ContextBrokerValidationError);
    expect(() => isContextLeaseActive([] as never, 1_000)).toThrow(ContextBrokerValidationError);
    expect(() => isContextLeaseActive(lease('lease-expiring', { expiresAtMs: Number.NaN }), 1_000))
      .toThrow(/expiresAtMs/);
    expect(() => isContextLeaseActive(lease('lease-expiring'), -1)).toThrow(/nowMs/);
    expect(registry.activeLeases(1_999).map((l) => l.leaseId)).toEqual(['lease-expiring', 'lease-open']);
    expect(registry.activeLeases(2_000).map((l) => l.leaseId)).toEqual(['lease-open']);
    expect(registry.size).toBe(2);
    expect(registry.pruneExpired(2_000)).toBe(1);
    expect(registry.pruneExpired(2_000)).toBe(0);
    expect(registry.size).toBe(1);
  });

  it('unions pinned ids deterministically, with an optional workspace filter', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-b', { capsuleIds: ['cap-b', 'cap-a'], evidenceRefIds: ['e2'] }));
    registry.acquire(lease('lease-a', { capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    registry.acquire(lease('lease-other-ws', {
      workspaceId: 'ws-2',
      capsuleIds: ['cap-ws2'],
      evidenceRefIds: ['e-ws2'],
    }));
    registry.acquire(lease('lease-expired', {
      acquiredAtMs: 500,
      expiresAtMs: 900,
      capsuleIds: ['cap-expired'],
      evidenceRefIds: ['e-expired'],
    }));
    expect(registry.pinnedCapsuleIds(1_000)).toEqual(['cap-a', 'cap-b', 'cap-ws2']);
    expect(registry.pinnedEvidenceRefIds(1_000)).toEqual(['e-ws2', 'e1', 'e2']);
    expect(registry.pinnedCapsuleIds(1_000, 'ws-1')).toEqual(['cap-a', 'cap-b']);
    expect(registry.pinnedEvidenceRefIds(1_000, 'ws-1')).toEqual(['e1', 'e2']);
    expect(registry.pinnedCapsuleIds(1_000, 'ws-missing')).toEqual([]);
    expect(registry.pinnedCapsuleIds(2_000)).toEqual(['cap-a', 'cap-b', 'cap-ws2']);
    expect(registry.pinnedEvidenceRefIds(2_000, 'ws-2')).toEqual(['e-ws2']);
    expect(() => registry.pinnedCapsuleIds(-1)).toThrow(/nowMs/);
    expect(() => registry.pinnedCapsuleIds(1_000, ' ')).toThrow(ContextBrokerValidationError);
    expect(() => registry.pinnedEvidenceRefIds(1_000, 42 as never)).toThrow(/workspaceId must be a string/);
    expect(() => registry.pinnedCapsuleIds(1_000, 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1)))
      .toThrow(/workspaceId must be at most 128 characters/);
  });

  it('validates leases through the exported helper', () => {
    expect(() => validateContextLease(null as never)).toThrow(/lease must be an object/);
    expect(() => validateContextLease(lease('lease-1', { ownerId: 1 as never }))).toThrow(/ownerId must be a string/);
    expect(() => validateContextLease(lease('lease-1'))).not.toThrow();
    expect(() => validateContextLease(lease('lease-1', { expiresAtMs: 999 }))).toThrow(/after acquiredAtMs/);
    expect(() => validateContextLease(lease('lease-1', { capsuleIds: [], evidenceRefIds: ['e1'] }))).not.toThrow();
    const tooLongId = 'x'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1);
    expect(() => validateContextLease(lease(tooLongId))).toThrow(/leaseId must be at most 512 characters/);
    expect(() => validateContextLease(lease('lease-1', { ownerId: tooLongId })))
      .toThrow(/ownerId must be at most 512 characters/);
    expect(() => validateContextLease(lease('lease-1', { capsuleIds: [tooLongId] })))
      .toThrow(/capsuleIds entry must be at most 512 characters/);
    const tooLongWorkspace = 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1);
    expect(() => validateContextLease(lease('lease-1', { workspaceId: tooLongWorkspace })))
      .toThrow(/workspaceId must be at most 128 characters/);
    expect(() => validateContextLease(lease('lease-1', {
      workspaceId: 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH),
    }))).not.toThrow();
    expect(() => new ContextLeaseRegistry().acquire(lease('lease-1', { ownerId: tooLongId })))
      .toThrow(/ownerId must be at most 512 characters/);
  });
});

describe('planContextReclaim (#132 §13 / #143 pin-aware retention)', () => {
  it('splits candidates into reclaimable and lease-pinned blockers with sorted lease ids', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-b', { capsuleIds: ['cap-b'], evidenceRefIds: ['e2'] }));
    registry.acquire(lease('lease-a', { capsuleIds: ['cap-a', 'cap-pinned'], evidenceRefIds: ['e-pinned'] }));
    registry.acquire(lease('lease-c', { capsuleIds: ['cap-pinned'], evidenceRefIds: ['e-pinned'] }));
    const plan = planContextReclaim(
      {
        capsuleIds: ['cap-pinned', 'cap-a', 'cap-free', 'cap-b'],
        evidenceRefIds: ['e2', 'e-free', 'e-pinned'],
      },
      registry,
      1_000,
    );
    expect(plan.reclaimableCapsuleIds).toEqual(['cap-free']);
    expect(plan.blockedCapsules).toEqual([
      { id: 'cap-a', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-a'] },
      { id: 'cap-b', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-b'] },
      { id: 'cap-pinned', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-a', 'lease-c'] },
    ]);
    expect(plan.reclaimableEvidenceRefIds).toEqual(['e-free']);
    expect(plan.blockedEvidenceRefs).toEqual([
      { id: 'e-pinned', kind: 'evidence-ref', reason: 'pinned-by-lease', leaseIds: ['lease-a', 'lease-c'] },
      { id: 'e2', kind: 'evidence-ref', reason: 'pinned-by-lease', leaseIds: ['lease-b'] },
    ]);
  });

  it('normalizes lease pin ids after trimming for reclaim decisions and pinned-id unions', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-padded', { capsuleIds: [' cap-a '], evidenceRefIds: [' e1 '] }));
    expect(registry.pinnedCapsuleIds(1_000)).toEqual(['cap-a']);
    expect(registry.pinnedEvidenceRefIds(1_000)).toEqual(['e1']);
    const plan = planContextReclaim(
      { capsuleIds: ['cap-a', 'cap-b'], evidenceRefIds: ['e1', 'e2'] },
      registry,
      1_000,
    );
    expect(plan.reclaimableCapsuleIds).toEqual(['cap-b']);
    expect(plan.blockedCapsules).toEqual([
      { id: 'cap-a', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-padded'] },
    ]);
    expect(plan.reclaimableEvidenceRefIds).toEqual(['e2']);
    expect(plan.blockedEvidenceRefs).toEqual([
      { id: 'e1', kind: 'evidence-ref', reason: 'pinned-by-lease', leaseIds: ['lease-padded'] },
    ]);
  });

  it('keeps workspace matching exact for lease pins and reclaim blockers', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-padded-ws', {
      workspaceId: ' ws-1 ',
      capsuleIds: [' cap-a '],
      evidenceRefIds: [' e1 '],
    }));
    expect(registry.pinnedCapsuleIds(1_000, 'ws-1')).toEqual([]);
    expect(registry.pinnedEvidenceRefIds(1_000, 'ws-1')).toEqual([]);
    expect(registry.pinnedCapsuleIds(1_000, ' ws-1 ')).toEqual(['cap-a']);
    const plan = planContextReclaim(
      { capsuleIds: ['cap-a'], evidenceRefIds: ['e1'], workspaceId: 'ws-1' },
      registry,
      1_000,
    );
    expect(plan.reclaimableCapsuleIds).toEqual(['cap-a']);
    expect(plan.reclaimableEvidenceRefIds).toEqual(['e1']);
    expect(plan.blockedCapsules).toEqual([]);
    expect(plan.blockedEvidenceRefs).toEqual([]);
  });

  it('ignores expired and released leases when deciding blockers', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-expired', {
      acquiredAtMs: 500,
      expiresAtMs: 900,
      capsuleIds: ['cap-old'],
      evidenceRefIds: ['e-old'],
    }));
    registry.acquire(lease('lease-released'));
    registry.release('lease-released', 'owner-lease-released');
    const plan = planContextReclaim(
      { capsuleIds: ['cap-old', 'cap-parent'], evidenceRefIds: ['e-old', 'e1'] },
      registry,
      1_000,
    );
    expect(plan.reclaimableCapsuleIds).toEqual(['cap-old', 'cap-parent']);
    expect(plan.reclaimableEvidenceRefIds).toEqual(['e-old', 'e1']);
    expect(plan.blockedCapsules).toEqual([]);
    expect(plan.blockedEvidenceRefs).toEqual([]);
  });

  it('applies the optional workspace filter to blocking leases', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-ws1', { workspaceId: 'ws-1', capsuleIds: ['cap-shared'], evidenceRefIds: ['e-shared'] }));
    registry.acquire(lease('lease-ws2', { workspaceId: 'ws-2', capsuleIds: ['cap-shared', 'cap-only-2'], evidenceRefIds: ['e-shared'] }));
    const ws1 = planContextReclaim(
      { capsuleIds: ['cap-shared', 'cap-only-2'], evidenceRefIds: ['e-shared'], workspaceId: 'ws-1' },
      registry,
      1_000,
    );
    expect(ws1.reclaimableCapsuleIds).toEqual(['cap-only-2']);
    expect(ws1.blockedCapsules).toEqual([
      { id: 'cap-shared', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-ws1'] },
    ]);
    expect(ws1.blockedEvidenceRefs).toEqual([
      { id: 'e-shared', kind: 'evidence-ref', reason: 'pinned-by-lease', leaseIds: ['lease-ws1'] },
    ]);
    const all = planContextReclaim(
      { capsuleIds: ['cap-shared', 'cap-only-2'], evidenceRefIds: ['e-shared'] },
      registry,
      1_000,
    );
    expect(all.blockedCapsules.map((b) => [b.id, b.leaseIds])).toEqual([
      ['cap-only-2', ['lease-ws2']],
      ['cap-shared', ['lease-ws1', 'lease-ws2']],
    ]);
    expect(planContextReclaim({ capsuleIds: [], evidenceRefIds: [] }, registry, 1_000)).toEqual({
      reclaimableCapsuleIds: [],
      reclaimableEvidenceRefIds: [],
      blockedCapsules: [],
      blockedEvidenceRefs: [],
    });
  });

  it('refuses malformed candidates and timestamps', () => {
    const registry = new ContextLeaseRegistry();
    expect(() => planContextReclaim(null as never, registry, 1_000)).toThrow(/candidates must be an object/);
    expect(() => planContextReclaim({ capsuleIds: [1 as never], evidenceRefIds: [] }, registry, 1_000))
      .toThrow(/capsuleIds entries must be strings/);
    expect(() => planContextReclaim({ capsuleIds: [' '], evidenceRefIds: [] }, registry, 1_000)).toThrow(/capsuleIds/);
    expect(() => planContextReclaim({ capsuleIds: ['cap-a', 'cap-a'], evidenceRefIds: [] }, registry, 1_000))
      .toThrow(/duplicate/);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: 'e1' as never }, registry, 1_000))
      .toThrow(/evidenceRefIds/);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: [], workspaceId: ' ' }, registry, 1_000))
      .toThrow(/workspaceId/);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: [] }, null as never, 1_000))
      .toThrow(ContextBrokerValidationError);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: [] }, {} as never, 1_000))
      .toThrow(ContextBrokerValidationError);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: [] }, [] as never, 1_000))
      .toThrow(ContextBrokerValidationError);
    expect(() => planContextReclaim(null as never, registry, 1_000)).toThrow(/candidates must be an object/);
    expect(() => planContextReclaim([] as never, registry, 1_000)).toThrow(/candidates must be an object/);
    expect(() => planContextReclaim({ capsuleIds: [], evidenceRefIds: [] }, registry, -1)).toThrow(/nowMs/);
  });
});

describe('reclaimContextCapsules (#143 pin-aware capsule reclaim)', () => {
  it('removes only reclaimable capsules and leaves pinned or unknown ids untouched', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    store.put(childOf('cap-a'));
    store.put(childOf('cap-b'));
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-pin', { capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    const result = reclaimContextCapsules(
      store,
      { capsuleIds: ['cap-a', 'cap-b', 'cap-parent', 'cap-missing'], evidenceRefIds: ['e1'] },
      registry,
      1_000,
    );
    expect(result.plan.reclaimableCapsuleIds).toEqual(['cap-b', 'cap-missing', 'cap-parent']);
    expect(result.plan.reclaimableEvidenceRefIds).toEqual([]);
    expect(result.removedCapsuleIds).toEqual(['cap-b', 'cap-parent']);
    expect(store.list().map((c) => c.capsuleId)).toEqual(['cap-a']);
    expect(result.plan.blockedCapsules).toEqual([
      { id: 'cap-a', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-pin'] },
    ]);
  });

  it('reclaims a capsule once its owner releases the pin', () => {
    const store = new ContextCapsuleStore();
    store.put(childOf('cap-a'));
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-pin', { ownerId: 'exec-1', capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    expect(reclaimContextCapsules(store, { capsuleIds: ['cap-a'], evidenceRefIds: [] }, registry, 1_000)
      .removedCapsuleIds).toEqual([]);
    expect(registry.releaseByOwner('exec-1')).toBe(1);
    expect(reclaimContextCapsules(store, { capsuleIds: ['cap-a'], evidenceRefIds: [] }, registry, 1_000)
      .removedCapsuleIds).toEqual(['cap-a']);
    expect(store.size).toBe(0);
  });

  it('refuses malformed candidates before deleting anything', () => {
    const store = new ContextCapsuleStore();
    store.put(childOf('cap-a'));
    const registry = new ContextLeaseRegistry();
    expect(() => reclaimContextCapsules(store, { capsuleIds: ['cap-a', 'cap-a'], evidenceRefIds: [] }, registry, 1_000))
      .toThrow(/duplicate/);
    const tooManyCandidates = Array.from({ length: 257 }, (_, index) => `cap-${index}`);
    expect(() => reclaimContextCapsules(store, { capsuleIds: tooManyCandidates, evidenceRefIds: [] }, registry, 1_000))
      .toThrow(/at most 256/);
    expect(() => reclaimContextCapsules(store, { capsuleIds: ['cap-a'], evidenceRefIds: [] }, registry, -1))
      .toThrow(/nowMs/);
    expect(() => reclaimContextCapsules(null as never, { capsuleIds: ['cap-a'], evidenceRefIds: [] }, registry, 1_000))
      .toThrow(ContextBrokerValidationError);
    expect(() => reclaimContextCapsules(store, { capsuleIds: ['cap-a'], evidenceRefIds: [] }, null as never, 1_000))
      .toThrow(ContextBrokerValidationError);
    expect(() => reclaimContextCapsules(store, [] as never, registry, 1_000))
      .toThrow(/candidates must be an object/);
    const tooLongId = 'c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1);
    expect(() => reclaimContextCapsules(store, { capsuleIds: [tooLongId], evidenceRefIds: [] }, registry, 1_000))
      .toThrow(/capsuleIds entry must be at most 512 characters/);
    const tooLongWorkspace = 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1);
    expect(() => reclaimContextCapsules(
      store,
      { capsuleIds: ['cap-a'], evidenceRefIds: [], workspaceId: tooLongWorkspace },
      registry,
      1_000,
    )).toThrow(/workspaceId must be at most 128 characters/);
    expect(reclaimContextCapsules(
      store,
      {
        capsuleIds: ['c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH)],
        evidenceRefIds: [],
        workspaceId: 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH),
      },
      registry,
      1_000,
    ).plan.reclaimableCapsuleIds).toEqual(['c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH)]);
    expect(store.size).toBe(1);
  });
});

describe('completeDelegatedContext (#143 delegated finish lifecycle)', () => {
  it('merges the result then releases only the execution owner leases', () => {
    const child = childOf('cap-a');
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-own', { ownerId: 'del-cap-a', capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    registry.acquire(lease('lease-other', { ownerId: 'other-exec', capsuleIds: ['cap-b'], evidenceRefIds: ['e2'] }));
    const completion = completeDelegatedContext(parent, child, {
      delegationId: 'del-cap-a',
      status: 'completed',
      summary: 'done',
      evidenceRefs: [ref('e1'), ref('e-new', { kind: 'test', sourceFingerprint: 'sha256:new' })],
      blockers: [],
    }, registry, 'del-cap-a');
    expect(completion.mergedEvidenceRefs.map((r) => r.refId)).toEqual(['e1', 'e2', 'e-new']);
    expect(completion.releasedLeaseCount).toBe(1);
    expect(registry.list().map((l) => l.leaseId)).toEqual(['lease-other']);
  });

  it('keeps leases pinned when the result merge is rejected', () => {
    const child = childOf('cap-a');
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-own', { ownerId: 'del-cap-a', capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    expect(() => completeDelegatedContext(parent, child, {
      delegationId: 'del-other',
      status: 'completed',
      summary: 'done',
      evidenceRefs: [],
      blockers: [],
    }, registry, 'del-cap-a')).toThrow(/delegationId/);
    expect(registry.size).toBe(1);
    expect(() => completeDelegatedContext(parent, child, {
      delegationId: 'del-cap-a', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, registry, ' ')).toThrow(/ownerId/);
    expect(() => completeDelegatedContext(parent, child, null as never, null as never, 'del-cap-a'))
      .toThrow(/delegated result must be an object/);
    expect(() => completeDelegatedContext(parent, child, {
      delegationId: 'del-cap-a', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, null as never, 'del-cap-a')).toThrow(ContextBrokerValidationError);
    expect(() => completeDelegatedContext(parent, child, {
      delegationId: 'del-cap-a', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, {} as never, 'del-cap-a')).toThrow(ContextBrokerValidationError);
    expect(registry.size).toBe(1);
  });
});

const childInput = (capsuleId: string): DeriveChildCapsuleInput => ({
  capsuleId,
  delegationId: `del-${capsuleId}`,
  objective: 'review the diff',
  authorityActions: ['read'] as const,
  evidenceRefIds: ['e1'],
  tokenBudget: 6000,
});

describe('ContextBroker (#143 broker service wiring)', () => {
  it('rejects non-object constructor options and store/lease option shapes', () => {
    expect(() => new ContextBroker(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => new ContextBroker([] as never)).toThrow(/context broker options must be an object/);
    expect(() => new ContextBroker({ capsules: 3 as never })).toThrow(/capsule store options must be an object/);
    expect(() => new ContextBroker({ leases: null as never })).toThrow(/lease registry options must be an object/);
  });

  it('derives and stores a child capsule from a stored parent', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    const child = broker.delegate('cap-parent', childInput('cap-a'));
    expect(child.parentCapsuleId).toBe('cap-parent');
    expect(broker.capsules.get('cap-a')).toEqual(child);
    expect(broker.capsules.lineage('cap-a').map((c) => c.capsuleId)).toEqual(['cap-parent', 'cap-a']);
    expect(() => broker.delegate('cap-missing', childInput('cap-b'))).toThrow(/not stored/);
    expect(broker.capsules.has('cap-b')).toBe(false);
  });

  it('completes a delegation from stored capsules and releases only that owner', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    broker.delegate('cap-parent', childInput('cap-a'));
    broker.leases.acquire(lease('lease-own', { ownerId: 'del-cap-a', capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    broker.leases.acquire(lease('lease-other', { ownerId: 'other-exec', capsuleIds: ['cap-parent'], evidenceRefIds: ['e2'] }));
    const result = {
      delegationId: 'del-cap-a',
      status: 'completed' as const,
      summary: 'done',
      evidenceRefs: [ref('e1'), ref('e-new', { kind: 'test' as const, sourceFingerprint: 'sha256:new' })],
      blockers: [],
    };
    const completion = broker.completeDelegation('cap-parent', 'cap-a', result, 'del-cap-a');
    expect(completion.mergedEvidenceRefs.map((r) => r.refId)).toEqual(['e1', 'e2', 'e-new']);
    expect(completion.releasedLeaseCount).toBe(1);
    expect(broker.leases.list().map((l) => l.leaseId)).toEqual(['lease-other']);
    expect(() => broker.completeDelegation('cap-missing', 'cap-a', result, 'del-cap-a')).toThrow(/not stored/);
    expect(() => broker.completeDelegation('cap-parent', 'cap-missing', result, 'del-cap-a')).toThrow(/not stored/);
  });

  it('reclaims unpinned capsules, keeps active pins and prunes expired leases', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    broker.delegate('cap-parent', childInput('cap-a'));
    broker.delegate('cap-parent', childInput('cap-b'));
    broker.leases.acquire(lease('lease-active', { capsuleIds: ['cap-a'], evidenceRefIds: ['e1'] }));
    broker.leases.acquire(lease('lease-expired', {
      acquiredAtMs: 500,
      expiresAtMs: 900,
      capsuleIds: ['cap-b'],
      evidenceRefIds: ['e2'],
    }));
    const reclaimed = broker.reclaim({ capsuleIds: ['cap-a', 'cap-b', 'cap-parent'], evidenceRefIds: ['e1'] }, 1_000);
    expect(reclaimed.removedLeaseCount).toBe(1);
    expect(reclaimed.removedCapsuleIds).toEqual(['cap-b', 'cap-parent']);
    expect(reclaimed.plan.blockedCapsules).toEqual([
      { id: 'cap-a', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-active'] },
    ]);
    expect(broker.capsules.list().map((c) => c.capsuleId)).toEqual(['cap-a']);
    expect(broker.leases.list().map((l) => l.leaseId)).toEqual(['lease-active']);

    broker.leases.acquire(lease('lease-expired-2', { acquiredAtMs: 500, expiresAtMs: 900 }));
    expect(() => broker.reclaim({ capsuleIds: ['cap-a', 'cap-a'], evidenceRefIds: [] }, 1_000)).toThrow(/duplicate/);
    expect(() => broker.reclaim({ capsuleIds: ['cap-a', ' cap-a '], evidenceRefIds: [] }, 1_000)).toThrow(/duplicate/);
    expect(broker.leases.list().map((l) => l.leaseId)).toEqual(['lease-active', 'lease-expired-2']);
    expect(broker.capsules.has('cap-a')).toBe(true);
  });

  it('selects evidence for a stored capsule within its budget', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    const receipt = broker.selectEvidence('cap-parent', [
      { ref: ref('e1'), tokenCost: 20_000, score: 2 },
      { ref: ref('e2'), tokenCost: 20_000, score: 1 },
    ]);
    expect(receipt.budget).toBe(32_000);
    expect(receipt.selected.map((c) => c.ref.refId)).toEqual(['e1']);
    expect(receipt.omitted).toEqual([{ refId: 'e2', reason: 'over-budget' }]);
    expect(receipt.overBudget).toBe(false);
    expect(() => broker.selectEvidence('cap-missing', [])).toThrow(/not stored/);
    expect(() => broker.selectEvidence('cap-parent', [
      { ref: ref('foreign'), tokenCost: 10, score: 1 },
    ])).toThrow(/not in capsule/);
    expect(() => broker.selectEvidence('cap-parent', [
      { ref: ref('e1', { sourceFingerprint: 'sha256:mutated' }), tokenCost: 10, score: 1 },
    ])).toThrow(/does not match capsule evidence/);
  });

  it('reports fresh and stale evidence refs for a stored capsule', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    const current = new Map([
      ['e1', 'sha256:e1'],
      ['e2', 'sha256:changed'],
    ]);
    expect(broker.freshEvidence('cap-parent', current)).toEqual({
      capsuleId: 'cap-parent',
      freshEvidenceRefs: [ref('e1')],
      staleEvidenceRefIds: ['e2'],
    });
    expect(broker.freshEvidence('cap-parent', current, 3).freshEvidenceRefs.map((r) => r.refId)).toEqual(['e1']);
    expect(broker.freshEvidence(
      'cap-parent',
      new Map([[' e1 ', 'sha256:e1'], ['e2', 'sha256:changed']]),
    )).toEqual({
      capsuleId: 'cap-parent',
      freshEvidenceRefs: [ref('e1')],
      staleEvidenceRefIds: ['e2'],
    });
    expect(() => broker.freshEvidence('cap-parent', new Map([
      ['e1', 'sha256:e1'],
      [' e1 ', 'sha256:e1'],
    ]))).toThrow(/duplicate current fingerprint refId/);
    expect(broker.freshEvidence('cap-parent', current, 4)).toEqual({
      capsuleId: 'cap-parent',
      freshEvidenceRefs: [],
      staleEvidenceRefIds: ['e1', 'e2'],
    });
    expect(() => broker.freshEvidence('cap-missing', current)).toThrow(/not stored/);
    expect(() => broker.freshEvidence('cap-parent', current, -1)).toThrow(/non-negative safe integer/);
    expect(() => broker.freshEvidence('cap-parent', current, Number.MAX_SAFE_INTEGER + 1))
      .toThrow(/non-negative safe integer/);
    expect(() => broker.freshEvidence('cap-parent', new Map([
      ['e1', 'sha256:e1'],
      ['foreign', 'sha256:foreign'],
    ]))).toThrow(/not in capsule/);
    expect(() => broker.freshEvidence('cap-parent', new Map([['e1', '   ']]))).toThrow(/non-empty/);
    expect(() => broker.freshEvidence('cap-parent', new Map(
      Array.from(
        { length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 },
        (_, index) => [`e-${index}`, `sha256:${index}`],
      ),
    ))).toThrow(/at most 256/);
    expect(() => broker.freshEvidence('cap-parent', null as never)).toThrow(ContextBrokerValidationError);
    expect(() => broker.freshEvidence('cap-parent', [] as never)).toThrow(ContextBrokerValidationError);
    expect(() => broker.freshEvidence('cap-parent', {} as never)).toThrow(/currentFingerprintByRefId must be a map/);
    const mapLikeWithoutKeys = {
      get: (refId: string) => (refId.trim() === 'e1' ? 'sha256:e1' : undefined),
      *[Symbol.iterator](): IterableIterator<[string, string]> {
        yield ['e1', 'sha256:e1'];
      },
    } as unknown as ReadonlyMap<string, string>;
    expect(() => broker.freshEvidence('cap-parent', mapLikeWithoutKeys))
      .toThrow(ContextBrokerValidationError);
  });

  it('validates stored lineage on every broker capsule lookup', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    broker.delegate('cap-parent', childInput('cap-a'));
    expect(broker.selectEvidence('cap-a', [{ ref: ref('e1'), tokenCost: 10, score: 1 }]).selected)
      .toHaveLength(1);
    expect(broker.freshEvidence('cap-a', new Map([['e1', 'sha256:e1']])).freshEvidenceRefs)
      .toEqual([ref('e1')]);

    broker.capsules.put({ ...childOf('cap-forged'), authorityActions: ['read', 'publish'] });
    expect(() => broker.delegate('cap-forged', childInput('cap-child'))).toThrow(/broadens parent/);
    expect(() => broker.selectEvidence('cap-forged', [])).toThrow(/broadens parent/);
    expect(() => broker.freshEvidence('cap-forged', new Map())).toThrow(/broadens parent/);
    expect(() => broker.completeDelegation('cap-parent', 'cap-forged', {
      delegationId: 'del-cap-forged',
      status: 'completed',
      summary: 'done',
      evidenceRefs: [],
      blockers: [],
    }, 'del-cap-forged')).toThrow(/broadens parent/);
  });

  it('pre-validates broker delegate, completion and selection arguments before domain lookups', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    broker.leases.acquire(lease('lease-active', { capsuleIds: ['cap-parent'], evidenceRefIds: ['e1'] }));

    expect(() => broker.delegate('cap-missing', null as never)).toThrow(/delegation input/);
    expect(() => broker.delegate('cap-missing', [] as never)).toThrow(/delegation input/);
    expect(() => broker.delegate('cap-missing', {
      ...childInput('cap-a'),
      evidenceRefIds: ['e1', 'e1'],
    })).toThrow(/duplicate evidence ref/);
    expect(() => broker.delegate('cap-missing', {
      ...childInput('cap-a'),
      tokenBudget: 0,
    })).toThrow(/tokenBudget/);
    expect(() => broker.delegate('cap-missing', childInput('cap-a'))).toThrow(/not stored/);
    expect(() => broker.delegate(' ', childInput('cap-a'))).toThrow(/parentCapsuleId/);

    const validResult = {
      delegationId: 'del-cap-a',
      status: 'completed' as const,
      summary: 'done',
      evidenceRefs: [],
      blockers: [],
    };
    expect(() => broker.completeDelegation('cap-missing', 'cap-a', null as never, 'owner'))
      .toThrow(/delegated result/);
    expect(() => broker.completeDelegation('cap-missing', 'cap-a', {
      ...validResult,
      status: 'mystery' as never,
    }, 'owner')).toThrow(/delegated result status/);
    expect(() => broker.completeDelegation('cap-missing', 'cap-a', validResult, ' '))
      .toThrow(/ownerId/);
    expect(() => broker.completeDelegation('cap-missing', 'cap-a', validResult, 'owner'))
      .toThrow(/not stored/);
    expect(() => broker.completeDelegation('cap-parent', 'cap-missing', validResult, 'owner'))
      .toThrow(/not stored/);

    expect(() => broker.selectEvidence('cap-missing', null as never))
      .toThrow(/candidates must be an array/);
    expect(() => broker.selectEvidence('cap-missing', [{
      ref: ref('e1'),
      tokenCost: 0,
      score: 1,
    }])).toThrow(/tokenCost/);

    expect(broker.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-parent']);
    expect(broker.leases.list().map((l) => l.leaseId)).toEqual(['lease-active']);
  });
});
