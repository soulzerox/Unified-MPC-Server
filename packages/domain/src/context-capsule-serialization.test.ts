import { describe, expect, it } from 'vitest';
import {
  ContextBrokerValidationError,
  MAX_CONTEXT_BROKER_TEXT_LENGTH,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  deriveChildCapsule,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';
import {
  ContextBroker,
  ContextCapsuleStore,
  ContextLeaseRegistry,
  type ContextLease,
} from './context-capsule-store.js';
import {
  parseContextBrokerSnapshot,
  parseContextCapsule,
  parseContextCapsuleStore,
  parseContextLeaseRegistry,
  restoreContextBroker,
  restoreContextBrokerWorkspaceSnapshot,
  serializeContextBrokerSnapshot,
  serializeContextBrokerWorkspaceSnapshot,
  parseContextBrokerWorkspaceSnapshot,
  serializeContextCapsule,
  serializeContextCapsuleStore,
  serializeContextLeaseRegistry,
} from './context-capsule-serialization.js';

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
  evidenceRefs: [ref('e1'), ref('e2', { restricted: true })],
  tokenBudget: 32000,
};

const child = deriveChildCapsule(parent, {
  capsuleId: 'cap-child',
  delegationId: 'del-cap-child',
  objective: 'review the diff',
  authorityActions: ['read'],
  evidenceRefIds: ['e1'],
  tokenBudget: 6000,
});

describe('context capsule serialization (#143 restart rebuild)', () => {
  it('round-trips a single capsule byte-identically (optional fields present)', () => {
    const text = serializeContextCapsule(child);
    expect(parseContextCapsule(text)).toEqual(child);
    expect(serializeContextCapsule(parseContextCapsule(text))).toBe(text);
  });

  it('round-trips a capsule with restricted refs and absent optional fields', () => {
    const bare: ContextCapsule = { ...parent, capsuleId: 'cap-bare' };
    delete (bare as Partial<ContextCapsule>).goalId;
    const text = serializeContextCapsule(bare);
    expect(text).not.toContain('goalId');
    expect(parseContextCapsule(text)).toEqual(bare);
  });

  it('round-trips a whole store sorted by capsuleId and rebuilds lineage', () => {
    const store = new ContextCapsuleStore();
    store.put(child);
    store.put(parent);
    const text = serializeContextCapsuleStore(store);
    expect(JSON.parse(text).capsules.map((c: { capsuleId: string }) => c.capsuleId))
      .toEqual(['cap-child', 'cap-parent']);
    const rebuilt = parseContextCapsuleStore(text);
    expect(rebuilt.list()).toEqual(store.list());
    expect(rebuilt.lineage('cap-child')?.map((c) => c.capsuleId)).toEqual(['cap-parent', 'cap-child']);
  });

  it('refuses malformed JSON and non-object roots', () => {
    expect(() => parseContextCapsule('{nope')).toThrow();
    expect(() => parseContextCapsule('123')).toThrow();
    expect(() => parseContextCapsule('null')).toThrow();
    expect(() => parseContextCapsuleStore('[]')).toThrow();
    expect(() => parseContextCapsule(serializeContextCapsule(parent).replace('"cap-parent"', '42'))).toThrow();
  });

  it('refuses unknown keys, wrong schema versions, and envelope drift', () => {
    const withExtra = JSON.parse(serializeContextCapsule(parent)) as Record<string, unknown>;
    withExtra['injected'] = 'x';
    expect(() => parseContextCapsule(JSON.stringify(withExtra))).toThrow(/unknown/);
    const badVersion = { ...JSON.parse(serializeContextCapsule(parent)), schemaVersion: 2 };
    expect(() => parseContextCapsule(JSON.stringify(badVersion))).toThrow();
    const envelope = JSON.parse(serializeContextCapsuleStore(new ContextCapsuleStore())) as Record<string, unknown>;
    expect(() => parseContextCapsuleStore(JSON.stringify({ ...envelope, schemaVersion: 9 }))).toThrow();
    expect(() => parseContextCapsuleStore(JSON.stringify({ ...envelope, extra: 1 }))).toThrow(/unknown/);
    expect(() => parseContextCapsuleStore(JSON.stringify({ schemaVersion: 1, capsules: 'no' }))).toThrow();
  });

  it('refuses runtime type drift the TS types would hide', () => {
    const base = (): Record<string, unknown> => JSON.parse(serializeContextCapsule(parent)) as Record<string, unknown>;
    const bad = (patch: Record<string, unknown>): string => JSON.stringify({ ...base(), ...patch });
    expect(() => parseContextCapsule(bad({ audience: 'root' }))).toThrow();
    expect(() => parseContextCapsule(bad({ tokenBudget: 1e21 }))).toThrow();
    expect(() => parseContextCapsule(bad({ executionGeneration: 1.5 }))).toThrow();
    expect(() => parseContextCapsule(bad({ constraints: 'nope' }))).toThrow();
    expect(() => parseContextCapsule(bad({ constraints: [42] }))).toThrow();
    expect(() => parseContextCapsule(bad({ authorityActions: ['fly'] }))).toThrow();
    expect(() => parseContextCapsule(bad({ objective: '   ' }))).toThrow();
    const badRef = base();
    badRef['evidenceRefs'] = [{ ...ref('e1'), kind: 'rumor' }];
    expect(() => parseContextCapsule(JSON.stringify(badRef))).toThrow();
    const extraRefKey = base();
    extraRefKey['evidenceRefs'] = [{ ...ref('e1'), text: 'raw content' }];
    expect(() => parseContextCapsule(JSON.stringify(extraRefKey))).toThrow(/unknown/);
    const badRestricted = base();
    badRestricted['evidenceRefs'] = [{ ...ref('e1'), restricted: 'yes' }];
    expect(() => parseContextCapsule(JSON.stringify(badRestricted))).toThrow();
  });

  it('refuses semantically invalid capsules through the shared validator', () => {
    const wrongWorkspace = serializeContextCapsule(parent).replaceAll('ws-1', 'ws-2');
    // project/workspace ids change together in refs too; break only the capsule workspace:
    const obj = JSON.parse(serializeContextCapsule(parent)) as Record<string, unknown>;
    obj['workspaceId'] = 'ws-other';
    expect(() => parseContextCapsule(JSON.stringify(obj))).toThrow();
    expect(wrongWorkspace.length).toBeGreaterThan(0);
    const delegatedRestricted = JSON.parse(serializeContextCapsule(child)) as Record<string, unknown>;
    delegatedRestricted['evidenceRefs'] = [{ ...ref('e2', { restricted: true }) }];
    expect(() => parseContextCapsule(JSON.stringify(delegatedRestricted))).toThrow();
    const primaryWithParent = JSON.parse(serializeContextCapsule(parent)) as Record<string, unknown>;
    primaryWithParent['parentCapsuleId'] = 'cap-parent';
    expect(() => parseContextCapsule(JSON.stringify(primaryWithParent))).toThrow(/parentCapsuleId/);
    const delegatedWithoutParent = JSON.parse(serializeContextCapsule(child)) as Record<string, unknown>;
    delete delegatedWithoutParent['parentCapsuleId'];
    expect(() => parseContextCapsule(JSON.stringify(delegatedWithoutParent))).toThrow(/parentCapsuleId/);
    const oversizedObjective = JSON.parse(serializeContextCapsule(parent)) as Record<string, unknown>;
    oversizedObjective['objective'] = 'x'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1);
    expect(() => parseContextCapsule(JSON.stringify(oversizedObjective))).toThrow(/objective/);
  });

  it('refuses duplicate capsules and over-capacity rebuilds', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    const one = JSON.parse(serializeContextCapsuleStore(store)) as { capsules: unknown[] };
    const dup = JSON.stringify({ schemaVersion: 1, capsules: [...one.capsules, ...one.capsules] });
    expect(() => parseContextCapsuleStore(dup)).toThrow(/duplicate/);
    const paddedCapsule = { ...(one.capsules[0] as Record<string, unknown>), capsuleId: ' cap-parent ' };
    expect(() => parseContextCapsuleStore(JSON.stringify({
      schemaVersion: 1,
      capsules: [one.capsules[0], paddedCapsule],
    }))).toThrow(/duplicate/);
    expect(() => parseContextCapsuleStore(serializeContextCapsuleStore(store), { maxCapsules: 0 })).toThrow();
    const two = new ContextCapsuleStore();
    two.put(parent);
    two.put(child);
    expect(() => parseContextCapsuleStore(serializeContextCapsuleStore(two), { maxCapsules: 1 })).toThrow();
  });

  it('refuses tampered delegated lineage in stores and snapshots', () => {
    const validStore = new ContextCapsuleStore();
    validStore.put(parent);
    validStore.put(child);
    const tamperedStore = new ContextCapsuleStore();
    tamperedStore.put(parent);
    tamperedStore.put({ ...child, authorityActions: ['read', 'publish'] });
    expect(() => serializeContextCapsuleStore(tamperedStore)).toThrow(/broadens parent/);
    const doc = JSON.parse(serializeContextCapsuleStore(validStore)) as { capsules: Record<string, unknown>[] };
    const childDoc = doc.capsules.find((entry) => entry['capsuleId'] === 'cap-child');
    expect(childDoc).toBeDefined();
    childDoc!['delegationDepth'] = 2;
    expect(() => parseContextCapsuleStore(JSON.stringify(doc))).toThrow(/delegationDepth/);
    const snapshot = JSON.parse(serializeContextBrokerSnapshot({
      capsules: validStore, leases: new ContextLeaseRegistry(),
    })) as { capsules: Record<string, unknown>[]; leases: unknown[] };
    const snapshotChild = snapshot.capsules.find((entry) => entry['capsuleId'] === 'cap-child');
    expect(snapshotChild).toBeDefined();
    snapshotChild!['authorityActions'] = ['read', 'publish'];
    expect(() => parseContextBrokerSnapshot(JSON.stringify(snapshot))).toThrow(/broadens parent/);
    const orphanStore = new ContextCapsuleStore();
    orphanStore.put(child);
    expect(() => parseContextCapsuleStore(serializeContextCapsuleStore(orphanStore))).not.toThrow();
  });

  it('serialize refuses invalid capsules instead of emitting drift', () => {
    expect(() => serializeContextCapsule({ ...parent, tokenBudget: 0 })).toThrow();
    expect(() => serializeContextCapsule({ ...parent, audience: 'root' as never })).toThrow();
    expect(() => serializeContextCapsule({ ...parent, constraints: 'no push' as never })).toThrow();
    expect(() => serializeContextCapsule({ ...parent, authorityActions: new Set(['read']) as never })).toThrow();
    expect(() => serializeContextCapsule({ ...parent, evidenceRefs: 'e1' as never })).toThrow();
    expect(() => serializeContextCapsule({ ...child, delegationId: '  ' })).toThrow();
  });

  it('parse refuses blank optional id fields', () => {
    const obj = JSON.parse(serializeContextCapsule(child)) as Record<string, unknown>;
    expect(() => parseContextCapsule(JSON.stringify({ ...obj, parentCapsuleId: ' ' }))).toThrow();
    expect(() => parseContextCapsule(JSON.stringify({ ...obj, delegationId: '' }))).toThrow();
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

describe('context lease registry serialization (#143 restart rebuild)', () => {
  it('round-trips a whole registry sorted by leaseId, keeping expired stored leases', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-b', { expiresAtMs: 2_000, capsuleIds: ['cap-b', 'cap-a'], evidenceRefIds: [] }));
    registry.acquire(lease('lease-a'));
    registry.acquire(lease('lease-expired', { acquiredAtMs: 500, expiresAtMs: 900, capsuleIds: [], evidenceRefIds: ['e-old'] }));
    const text = serializeContextLeaseRegistry(registry);
    expect(JSON.parse(text).leases.map((l: { leaseId: string }) => l.leaseId))
      .toEqual(['lease-a', 'lease-b', 'lease-expired']);
    const rebuilt = parseContextLeaseRegistry(text);
    expect(rebuilt.list()).toEqual(registry.list());
    expect(serializeContextLeaseRegistry(rebuilt)).toBe(text);
    expect(rebuilt.activeLeases(1_000)).toEqual(registry.activeLeases(1_000));
    expect(rebuilt.pinnedCapsuleIds(1_000, 'ws-1')).toEqual(['cap-a', 'cap-b', 'cap-parent']);
    expect(rebuilt.pruneExpired(1_500)).toBe(1);
    expect(rebuilt.list().map((l) => l.leaseId)).toEqual(['lease-a', 'lease-b']);
  });

  it('omits absent expiry and round-trips its presence', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-open'));
    registry.acquire(lease('lease-expiring', { expiresAtMs: 2_000 }));
    const text = serializeContextLeaseRegistry(registry);
    const leases = JSON.parse(text).leases as Record<string, unknown>[];
    expect(leases.map((l) => l['leaseId'])).toEqual(['lease-expiring', 'lease-open']);
    expect('expiresAtMs' in leases[0]!).toBe(true);
    expect(leases[0]!['expiresAtMs']).toBe(2_000);
    expect('expiresAtMs' in leases[1]!).toBe(false);
    expect(serializeContextLeaseRegistry(parseContextLeaseRegistry(text))).toBe(text);
  });

  it('refuses malformed JSON, non-object roots and envelope drift', () => {
    expect(() => parseContextLeaseRegistry('{nope')).toThrow();
    expect(() => parseContextLeaseRegistry('[]')).toThrow();
    expect(() => parseContextLeaseRegistry('null')).toThrow();
    const envelope = JSON.parse(serializeContextLeaseRegistry(new ContextLeaseRegistry())) as Record<string, unknown>;
    expect(() => parseContextLeaseRegistry(JSON.stringify({ ...envelope, schemaVersion: 9 }))).toThrow();
    expect(() => parseContextLeaseRegistry(JSON.stringify({ ...envelope, extra: 1 }))).toThrow(/unknown/);
    expect(() => parseContextLeaseRegistry(JSON.stringify({ schemaVersion: 1, leases: 'no' }))).toThrow();
    expect(() => parseContextLeaseRegistry('{"schemaVersion":1,"leases":[1]}')).toThrow();
  });

  it('refuses unknown keys, type drift and lease validation failures', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-a', { expiresAtMs: 2_000 }));
    const base = (): { schemaVersion: number; leases: Record<string, unknown>[] } =>
      JSON.parse(serializeContextLeaseRegistry(registry)) as { schemaVersion: number; leases: Record<string, unknown>[] };
    const bad = (patch: Record<string, unknown>): string => {
      const doc = base();
      doc.leases[0] = { ...doc.leases[0]!, ...patch };
      return JSON.stringify(doc);
    };
    expect(() => parseContextLeaseRegistry(bad({ injected: 'x' }))).toThrow(/unknown/);
    expect(() => parseContextLeaseRegistry(bad({ leaseId: ' ' }))).toThrow(/leaseId/);
    expect(() => parseContextLeaseRegistry(bad({ ownerId: '' }))).toThrow(/ownerId/);
    expect(() => parseContextLeaseRegistry(bad({ workspaceId: '   ' }))).toThrow(/workspaceId/);
    expect(() => parseContextLeaseRegistry(bad({ acquiredAtMs: 1.5 }))).toThrow(/acquiredAtMs/);
    expect(() => parseContextLeaseRegistry(bad({ acquiredAtMs: -1 }))).toThrow(/acquiredAtMs/);
    expect(() => parseContextLeaseRegistry(bad({ expiresAtMs: 500 }))).toThrow(/after acquiredAtMs/);
    expect(() => parseContextLeaseRegistry(bad({ expiresAtMs: '2000' }))).toThrow(/expiresAtMs/);
    expect(() => parseContextLeaseRegistry(bad({ capsuleIds: 'cap-a' }))).toThrow(/capsuleIds/);
    expect(() => parseContextLeaseRegistry(bad({ capsuleIds: [42] }))).toThrow(/capsuleIds/);
    expect(() => parseContextLeaseRegistry(bad({ capsuleIds: ['cap-a', 'cap-a'] }))).toThrow(/duplicate/);
    expect(() => parseContextLeaseRegistry(bad({ capsuleIds: [], evidenceRefIds: [] }))).toThrow(/at least one/);
    expect(() => parseContextLeaseRegistry(bad({ capsuleIds: ['cap-a'], evidenceRefIds: ['e1', 'e1'] }))).toThrow(/duplicate/);
  });

  it('refuses duplicate leases and over-capacity rebuilds', () => {
    const registry = new ContextLeaseRegistry();
    registry.acquire(lease('lease-a'));
    const doc = JSON.parse(serializeContextLeaseRegistry(registry)) as { leases: unknown[] };
    expect(() => parseContextLeaseRegistry(JSON.stringify({ schemaVersion: 1, leases: [...doc.leases, ...doc.leases] })))
      .toThrow(/duplicate/);
    const paddedLease = { ...(doc.leases[0] as Record<string, unknown>), leaseId: ' lease-a ' };
    expect(() => parseContextLeaseRegistry(JSON.stringify({
      schemaVersion: 1,
      leases: [doc.leases[0], paddedLease],
    }))).toThrow(/duplicate/);
    expect(() => parseContextLeaseRegistry(serializeContextLeaseRegistry(registry), { maxLeases: 0 })).toThrow();
    expect(() => parseContextLeaseRegistry(serializeContextLeaseRegistry(registry), { maxLeases: 1 })).not.toThrow();
    registry.acquire(lease('lease-b'));
    expect(() => parseContextLeaseRegistry(serializeContextLeaseRegistry(registry), { maxLeases: 1 })).toThrow(/exceeds/);
  });

  it('lease validation refuses non-array and non-string pin ids', () => {
    expect(() => new ContextLeaseRegistry().acquire(lease('lease-a', { capsuleIds: 'cap-a' as never })))
      .toThrow(/capsuleIds/);
    expect(() => new ContextLeaseRegistry().acquire(lease('lease-a', { evidenceRefIds: [42 as never] })))
      .toThrow(/evidenceRefIds/);
  });
});

describe('context broker snapshot serialization (#143 atomic restart rebuild)', () => {
  it('round-trips capsules and leases together in one sorted envelope', () => {
    const capsules = new ContextCapsuleStore();
    capsules.put(child);
    capsules.put(parent);
    const leases = new ContextLeaseRegistry();
    leases.acquire(lease('lease-b', { expiresAtMs: 2_000, capsuleIds: ['cap-b', 'cap-a'], evidenceRefIds: [] }));
    leases.acquire(lease('lease-renewed', { expiresAtMs: 2_000 }));
    leases.renew('lease-renewed', 'owner-lease-renewed', 5_000, 1_500);
    leases.acquire(lease('lease-open'));
    const text = serializeContextBrokerSnapshot({ capsules, leases });
    const doc = JSON.parse(text) as {
      capsules: { capsuleId: string }[];
      leases: { leaseId: string }[];
    };
    expect(doc.capsules.map((c) => c.capsuleId)).toEqual(['cap-child', 'cap-parent']);
    expect(doc.leases.map((l) => l.leaseId)).toEqual(['lease-b', 'lease-open', 'lease-renewed']);
    const rebuilt = parseContextBrokerSnapshot(text);
    expect(rebuilt.capsules.list()).toEqual(capsules.list());
    expect(rebuilt.leases.list()).toEqual(leases.list());
    expect(rebuilt.capsules.lineage('cap-child')?.map((c) => c.capsuleId)).toEqual(['cap-parent', 'cap-child']);
    expect(rebuilt.leases.activeLeases(4_000)).toEqual(leases.activeLeases(4_000));
    expect(serializeContextBrokerSnapshot(rebuilt)).toBe(text);
  });

  it('refuses malformed snapshot envelopes and drift', () => {
    const snapshot = {
      capsules: new ContextCapsuleStore(),
      leases: new ContextLeaseRegistry(),
    };
    const empty = JSON.parse(serializeContextBrokerSnapshot(snapshot)) as Record<string, unknown>;
    expect(() => parseContextBrokerSnapshot('{nope')).toThrow();
    expect(() => parseContextBrokerSnapshot('[]')).toThrow();
    expect(() => parseContextBrokerSnapshot('null')).toThrow();
    expect(() => parseContextBrokerSnapshot(JSON.stringify({ ...empty, schemaVersion: 2 }))).toThrow(/schemaVersion/);
    expect(() => parseContextBrokerSnapshot(JSON.stringify({ ...empty, extra: 1 }))).toThrow(/unknown/);
    expect(() => parseContextBrokerSnapshot(JSON.stringify({ schemaVersion: 1, capsules: {}, leases: [] }))).toThrow();
    expect(() => parseContextBrokerSnapshot(JSON.stringify({ schemaVersion: 1, capsules: [], leases: 'no' }))).toThrow();
    expect(() => parseContextBrokerSnapshot('{"schemaVersion":1,"capsules":[1],"leases":[]}')).toThrow();
  });

  it('validates serialization inputs and snapshot options with ContextBrokerValidationError', () => {
    const snapshot = {
      capsules: new ContextCapsuleStore(),
      leases: new ContextLeaseRegistry(),
    };
    const text = serializeContextBrokerSnapshot(snapshot);
    expect(() => parseContextBrokerSnapshot(text, null as never)).toThrow(ContextBrokerValidationError);
    expect(() => parseContextBrokerSnapshot(text, [] as never)).toThrow(ContextBrokerValidationError);
    expect(() => parseContextBrokerSnapshot(text, { capsules: null as never })).toThrow(ContextBrokerValidationError);
    expect(() => parseContextBrokerSnapshot(text, { leases: [] as never })).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextCapsuleStore(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextCapsuleStore({} as never)).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextLeaseRegistry(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextLeaseRegistry({} as never)).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextBrokerSnapshot(null as never)).toThrow(ContextBrokerValidationError);
    expect(() => serializeContextBrokerSnapshot({ capsules: {} as never, leases: snapshot.leases }))
      .toThrow(ContextBrokerValidationError);
    expect(() => serializeContextBrokerSnapshot({ capsules: snapshot.capsules, leases: {} as never }))
      .toThrow(ContextBrokerValidationError);
    expect(() => serializeContextBrokerWorkspaceSnapshot(null as never, 'ws-1'))
      .toThrow(ContextBrokerValidationError);
  });

  it('refuses duplicates and over-capacity rebuilds in either section', () => {
    const capsules = new ContextCapsuleStore();
    capsules.put(parent);
    const leases = new ContextLeaseRegistry();
    leases.acquire(lease('lease-a'));
    const text = serializeContextBrokerSnapshot({ capsules, leases });
    const doc = JSON.parse(text) as { capsules: unknown[]; leases: unknown[] };
    expect(() => parseContextBrokerSnapshot(JSON.stringify({
      schemaVersion: 1, capsules: [...doc.capsules, ...doc.capsules], leases: doc.leases,
    }))).toThrow(/duplicate capsule/);
    expect(() => parseContextBrokerSnapshot(JSON.stringify({
      schemaVersion: 1, capsules: doc.capsules, leases: [...doc.leases, ...doc.leases],
    }))).toThrow(/duplicate lease/);
    expect(() => parseContextBrokerSnapshot(text, { capsules: { maxCapsules: 0 } })).toThrow();
    expect(() => parseContextBrokerSnapshot(text, { leases: { maxLeases: 0 } })).toThrow();
    expect(() => parseContextBrokerSnapshot(text, { capsules: { maxCapsules: 1 }, leases: { maxLeases: 1 } })).not.toThrow();
    capsules.put(child);
    leases.acquire(lease('lease-b'));
    const bigger = serializeContextBrokerSnapshot({ capsules, leases });
    expect(() => parseContextBrokerSnapshot(bigger, { capsules: { maxCapsules: 1 } })).toThrow(/exceeds/);
    expect(() => parseContextBrokerSnapshot(bigger, { leases: { maxLeases: 1 } })).toThrow(/exceeds/);
  });

  it('restores a live broker that can continue delegation and selection', () => {
    const broker = new ContextBroker();
    broker.capsules.put(parent);
    broker.delegate('cap-parent', {
      capsuleId: 'cap-child',
      delegationId: 'del-cap-child',
      objective: 'review the diff',
      authorityActions: ['read'],
      evidenceRefIds: ['e1'],
      tokenBudget: 6000,
    });
    broker.leases.acquire(lease('lease-active', { capsuleIds: ['cap-child'], evidenceRefIds: ['e1'] }));
    broker.leases.acquire(lease('lease-expired', {
      acquiredAtMs: 500,
      expiresAtMs: 900,
      capsuleIds: ['cap-parent'],
      evidenceRefIds: ['e2'],
    }));
    const text = serializeContextBrokerSnapshot(broker);
    const restored = restoreContextBroker(text);
    expect(restored).toBeInstanceOf(ContextBroker);
    expect(restored).not.toBe(broker);
    expect(serializeContextBrokerSnapshot(restored)).toBe(text);
    expect(restored.capsules.lineage('cap-child')?.map((c) => c.capsuleId)).toEqual(['cap-parent', 'cap-child']);
    expect(restored.selectEvidence('cap-child', [{ ref: ref('e1'), tokenCost: 100, score: 1 }]).selected)
      .toHaveLength(1);
    expect(restored.reclaim({ capsuleIds: ['cap-parent'], evidenceRefIds: [] }, 1_000))
      .toMatchObject({ removedCapsuleIds: ['cap-parent'], removedLeaseCount: 1 });
    expect(() => restoreContextBroker('{nope')).toThrow();
    expect(() => restoreContextBroker(text, { capsules: { maxCapsules: 1 } })).toThrow(/exceeds/);
    const injected = new ContextBroker({ capsules: broker.capsules, leases: broker.leases });
    expect(injected.capsules).toBe(broker.capsules);
    expect(injected.leases).toBe(broker.leases);
  });
});

describe('workspace-scoped broker snapshot persistence (#143)', () => {
  const otherCapsule: ContextCapsule = {
    ...parent,
    capsuleId: 'cap-other',
    projectId: 'proj-2',
    workspaceId: 'ws-2',
    evidenceRefs: [ref('e-other', { workspaceId: 'ws-2' })],
  };

  it('serializes only one workspace and refuses foreign rows on parse', () => {
    const capsules = new ContextCapsuleStore();
    capsules.put(parent);
    capsules.put(child);
    capsules.put(otherCapsule);
    const leases = new ContextLeaseRegistry();
    leases.acquire(lease('lease-ws1'));
    leases.acquire(lease('lease-ws2', { workspaceId: 'ws-2', capsuleIds: ['cap-other'], evidenceRefIds: [] }));
    const snapshot = { capsules, leases };

    const scoped = serializeContextBrokerWorkspaceSnapshot(snapshot, 'ws-1');
    const doc = JSON.parse(scoped) as {
      capsules: { capsuleId: string }[];
      leases: { leaseId: string }[];
    };
    expect(doc.capsules.map((capsule) => capsule.capsuleId)).toEqual(['cap-child', 'cap-parent']);
    expect(doc.leases.map((entry) => entry.leaseId)).toEqual(['lease-ws1']);

    const parsed = parseContextBrokerWorkspaceSnapshot(scoped, 'ws-1');
    expect(parsed.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-child', 'cap-parent']);
    expect(parsed.leases.list().map((entry) => entry.leaseId)).toEqual(['lease-ws1']);
    const restored = restoreContextBrokerWorkspaceSnapshot(scoped, 'ws-1');
    expect(restored.capsules.get('cap-parent')).toEqual(parent);
    expect(restored.leases.list().map((entry) => entry.leaseId)).toEqual(['lease-ws1']);
    expect(() => parseContextBrokerWorkspaceSnapshot(scoped, 'ws-2')).toThrow(/another workspace/);
    expect(() => serializeContextBrokerWorkspaceSnapshot(snapshot, ' ')).toThrow();
    expect(() => parseContextBrokerWorkspaceSnapshot(scoped, '')).toThrow();
  });

  it('refuses forged cross-workspace lineage before workspace filtering', () => {
    const capsules = new ContextCapsuleStore();
    capsules.put(parent);
    capsules.put({
      ...child,
      workspaceId: 'ws-2',
      evidenceRefs: [ref('e-other', { workspaceId: 'ws-2' })],
    });
    const snapshot = { capsules, leases: new ContextLeaseRegistry() };
    expect(() => serializeContextBrokerSnapshot(snapshot)).toThrow(/inherit parent project and workspace/);
    expect(() => serializeContextBrokerWorkspaceSnapshot(snapshot, 'ws-2')).toThrow(/inherit parent project and workspace/);
  });

  it('enforces the shared workspace ID bound on workspace snapshots', () => {
    const exact = 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
    const oversized = `${exact}w`;
    const exactCapsule: ContextCapsule = {
      ...parent,
      capsuleId: 'cap-exact',
      workspaceId: exact,
      evidenceRefs: [ref('e-exact', { workspaceId: exact })],
    };
    const capsules = new ContextCapsuleStore();
    capsules.put(exactCapsule);
    const snapshot = { capsules, leases: new ContextLeaseRegistry() };
    const scoped = serializeContextBrokerWorkspaceSnapshot(snapshot, exact);
    expect(parseContextBrokerWorkspaceSnapshot(scoped, exact).capsules.get('cap-exact')).toEqual(exactCapsule);
    expect(() => serializeContextBrokerWorkspaceSnapshot(snapshot, oversized)).toThrow(/workspaceId/);
    expect(() => parseContextBrokerWorkspaceSnapshot(scoped, oversized)).toThrow(/workspaceId/);
    expect(() => restoreContextBrokerWorkspaceSnapshot(scoped, oversized)).toThrow(/workspaceId/);
  });

  it('reports blank or non-string workspace snapshot IDs as ContextBrokerValidationError', () => {
    const snapshot = { capsules: new ContextCapsuleStore(), leases: new ContextLeaseRegistry() };
    for (const invalid of [' ', 123 as never]) {
      expect(() => serializeContextBrokerWorkspaceSnapshot(snapshot, invalid)).toThrow(ContextBrokerValidationError);
      expect(() => parseContextBrokerWorkspaceSnapshot('{}', invalid)).toThrow(ContextBrokerValidationError);
    }
  });

  it('serializes configured stores above the default 1,000-item capacity', () => {
    const count = 1_001;
    const capsules = new ContextCapsuleStore({ maxCapsules: count });
    const leases = new ContextLeaseRegistry({ maxLeases: count });
    for (let index = 0; index < count; index += 1) {
      const capsuleId = `cap-${String(index).padStart(4, '0')}`;
      capsules.put({
        ...parent,
        capsuleId,
        evidenceRefs: [ref(`e-${index}`)],
      });
      leases.acquire({
        leaseId: `lease-${String(index).padStart(4, '0')}`,
        ownerId: 'owner-large',
        workspaceId: 'ws-1',
        acquiredAtMs: 1_000,
        capsuleIds: [capsuleId],
        evidenceRefIds: [],
      });
    }

    const scoped = serializeContextBrokerWorkspaceSnapshot({ capsules, leases }, 'ws-1');
    const document = JSON.parse(scoped) as { capsules: unknown[]; leases: unknown[] };
    expect(document.capsules).toHaveLength(count);
    expect(document.leases).toHaveLength(count);
    const parsed = parseContextBrokerWorkspaceSnapshot(scoped, 'ws-1', {
      capsules: { maxCapsules: count },
      leases: { maxLeases: count },
    });
    expect(parsed.capsules.list()).toHaveLength(count);
    expect(parsed.leases.list()).toHaveLength(count);
  });
});
