import { describe, expect, it } from 'vitest';
import {
  deriveChildCapsule,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';
import { ContextCapsuleStore } from './context-capsule-store.js';
import {
  parseContextCapsule,
  parseContextCapsuleStore,
  serializeContextCapsule,
  serializeContextCapsuleStore,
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
  });

  it('refuses duplicate capsules and over-capacity rebuilds', () => {
    const store = new ContextCapsuleStore();
    store.put(parent);
    const one = JSON.parse(serializeContextCapsuleStore(store)) as { capsules: unknown[] };
    const dup = JSON.stringify({ schemaVersion: 1, capsules: [...one.capsules, ...one.capsules] });
    expect(() => parseContextCapsuleStore(dup)).toThrow(/duplicate/);
    expect(() => parseContextCapsuleStore(serializeContextCapsuleStore(store), { maxCapsules: 0 })).toThrow();
    const two = new ContextCapsuleStore();
    two.put(parent);
    two.put(child);
    expect(() => parseContextCapsuleStore(serializeContextCapsuleStore(two), { maxCapsules: 1 })).toThrow();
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
