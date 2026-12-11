import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import type { SourceStructuralRecord } from './structural-extractor.js';
import {
  structuralGenerationId,
  type ReadStructuralEvidenceInput,
  type StructuralGeneration,
  type StructuralRecordStore,
} from './structural-record-store.js';
import type { StructuralReferenceHolder, StructuralReferenceRegistry } from './structural-retention.js';
import { runStructuralQuery } from './structural-query-service.js';

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/remotes/origin/main',
};

const holder: StructuralReferenceHolder = { kind: 'capability', id: 'code-intelligence' };

const generation: StructuralGeneration = {
  identity,
  generationId: structuralGenerationId(identity),
  schemaVersion: 1,
  writtenAt: '2026-12-03T00:00:00.000Z',
  fileCount: 2,
};

function record(path: string, names: readonly string[]): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: `sha256:${'2'.repeat(64)}`,
    language: 'typescript',
    symbols: names.map((name, index) => ({
      name,
      kind: 'function' as const,
      container: '',
      exported: true,
      startLine: index + 1,
      endLine: index + 2,
    })),
    imports: [],
    calls: [],
  };
}

function fakeStore(
  records: readonly SourceStructuralRecord[],
  log: string[] = [],
): { store: StructuralRecordStore; reads: ReadStructuralEvidenceInput[] } {
  const reads: ReadStructuralEvidenceInput[] = [];
  return {
    reads,
    store: {
      async writeGeneration(): Promise<Result<never>> {
        return err(appError('INVALID_INPUT', 'unused'));
      },
      async readEvidence(input: ReadStructuralEvidenceInput): Promise<Result<{ generation: StructuralGeneration; records: readonly SourceStructuralRecord[] }>> {
        log.push('read');
        reads.push(input);
        const selected = input.paths === undefined
          ? records
          : records.filter((entry) => input.paths?.includes(entry.path) === true);
        return ok({ generation, records: selected });
      },
      async listGenerations(): Promise<Result<readonly StructuralGeneration[]>> {
        return ok([]);
      },
      async hasGeneration(): Promise<Result<boolean>> {
        return ok(false);
      },
    },
  };
}

/** Counts pins per generation like the table's primary key, and exposes what a delete would see. */
function fakeRegistry(): {
  registry: StructuralReferenceRegistry;
  isReferenced(generationId: string): boolean;
  log: string[];
} {
  const counts = new Map<string, number>();
  const log: string[] = [];
  const key = (input: { generationId: string; holder: StructuralReferenceHolder }): string =>
    `${input.generationId}\u0000${input.holder.kind}\u0000${input.holder.id}`;
  return {
    log,
    registry: {
      async acquire(input: { generationId: string; holder: StructuralReferenceHolder }): Promise<Result<{ readonly pins: number }>> {
        log.push('acquire');
        const next = (counts.get(key(input)) ?? 0) + 1;
        counts.set(key(input), next);
        return ok({ pins: next });
      },
      async release(input: { generationId: string; holder: StructuralReferenceHolder }): Promise<Result<{ readonly pins: number }>> {
        log.push('release');
        const current = counts.get(key(input)) ?? 0;
        if (current <= 1) {
          counts.delete(key(input));
          return ok({ pins: 0 });
        }
        counts.set(key(input), current - 1);
        return ok({ pins: current - 1 });
      },
    },
    isReferenced: (id): boolean => [...counts.keys()].some((entry) => entry.startsWith(`${id}\u0000`)),
  };
}

describe('runStructuralQuery', () => {
  it('answers symbols from the stored generation, pinned for the whole call', async () => {
    const { registry, isReferenced, log } = fakeRegistry();
    const { store, reads } = fakeStore([record('src/a.ts', ['alpha', 'beta'])], log);

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'symbols', name: 'beta', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({ items: [{ name: 'beta', path: 'src/a.ts' }], truncated: false });
    expect(reads).toHaveLength(1);
    // One pin around the read: acquired before the read, released after it, before the answer.
    expect(log).toEqual(['acquire', 'read', 'release']);
    expect(isReferenced(generation.generationId)).toBe(false);
  });

  it('answers from only the requested paths when a path filter is given', async () => {
    const { registry } = fakeRegistry();
    const { store, reads } = fakeStore([record('src/a.ts', ['alpha']), record('src/b.ts', ['beta'])]);

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      paths: ['src/b.ts'],
      request: { query: 'symbols', name: 'beta', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({ items: [{ name: 'beta', path: 'src/b.ts' }] });
    // The filter reaches the store: this is the file-scoped read the pre-edit
    // prepare depends on to stay under the store's file cap.
    expect(reads).toHaveLength(1);
    expect(reads[0]?.paths).toEqual(['src/b.ts']);
  });

  it('answers a repo summary from the same records', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha']), record('src/b.ts', ['beta'])]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'summary', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({ fileCount: 2 });
  });

  it('answers callers for a symbol name and says when calls were never recorded', async () => {
    const calling: SourceStructuralRecord = {
      ...record('src/a.ts', ['alpha']),
      calls: [{ callee: 'beta', startLine: 5 }],
    };
    const old: SourceStructuralRecord = record('src/b.ts', ['beta']);
    delete (old as { calls?: unknown }).calls;
    const { store } = fakeStore([calling, old]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'callers', name: 'beta', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      items: [{ path: 'src/a.ts', startLine: 5, resolution: 'heuristic' }],
      unrecordedPaths: ['src/b.ts'],
      unrecordedTruncated: false,
    });
  });

  it('answers references for an identifier and says when references were never recorded', async () => {
    const mentioning: SourceStructuralRecord = {
      ...record('src/a.ts', ['alpha']),
      references: [{ name: 'Base', startLine: 4 }],
    };
    const old: SourceStructuralRecord = record('src/b.ts', ['beta']);
    delete (old as { references?: unknown }).references;
    const { store } = fakeStore([mentioning, old]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'references', name: 'Base', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      items: [{ path: 'src/a.ts', startLine: 4, resolution: 'heuristic' }],
      truncated: false,
      unrecordedPaths: ['src/b.ts'],
      unrecordedTruncated: false,
    });
  });

  it('answers heritage for one type and separates unrecorded from unresolved files', async () => {
    const subclass: SourceStructuralRecord = {
      ...record('src/a.ts', ['Derived']),
      heritage: [{ relation: 'extends', name: 'Base', startLine: 3 }],
    };
    const unresolved: SourceStructuralRecord = {
      ...record('src/b.ts', ['Mixed']),
      heritage: [],
      heritageUnresolved: true,
    };
    const old: SourceStructuralRecord = record('src/c.ts', ['Old']);
    delete (old as { heritage?: unknown }).heritage;
    const { store } = fakeStore([subclass, unresolved, old]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'heritage', name: 'Base', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      items: [{ path: 'src/a.ts', relation: 'extends', startLine: 3, resolution: 'heuristic' }],
      truncated: false,
      unrecordedPaths: ['src/c.ts'],
      unresolvedPaths: ['src/b.ts'],
      unresolvedTruncated: false,
    });
  });

  it('answers dependents for a repo-relative path', async () => {
    const importing: SourceStructuralRecord = {
      ...record('src/a.ts', ['alpha']),
      imports: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
    };
    const { store } = fakeStore([importing, record('src/b.ts', ['beta'])]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'dependents', targetPath: 'src/b.ts', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      items: [{ path: 'src/a.ts', specifier: './b.js', resolution: 'heuristic' }],
      truncated: false,
    });
  });

  it('answers imports for one file and says when the generation holds no record', async () => {
    const importing: SourceStructuralRecord = {
      ...record('src/a.ts', ['alpha']),
      imports: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
    };
    const { store } = fakeStore([importing]);
    const { registry } = fakeRegistry();

    const present = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'imports', filePath: 'src/a.ts', limit: 10 },
    });
    if (!present.ok) throw new Error(present.error.message);
    expect(present.value).toMatchObject({
      items: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
      truncated: false,
    });

    const absent = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'imports', filePath: 'src/missing.ts', limit: 10 },
    });
    if (!absent.ok) throw new Error(absent.error.message);
    // No record is not the same answer as a record with no imports.
    expect(absent.value).toEqual({ present: false });
  });

  it('answers one file skeleton bounded, and says when the generation holds no record', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha', 'beta', 'gamma'])]);
    const { registry } = fakeRegistry();

    const present = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'skeleton', filePath: 'src/a.ts', limit: 2 },
    });
    if (!present.ok) throw new Error(present.error.message);
    expect(present.value).toMatchObject({
      path: 'src/a.ts',
      language: 'typescript',
      items: [{ name: 'alpha' }, { name: 'beta' }],
      truncated: true,
    });

    const absent = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'skeleton', filePath: 'src/missing.ts', limit: 10 },
    });
    if (!absent.ok) throw new Error(absent.error.message);
    // No record is not the same answer as a record with no symbols.
    expect(absent.value).toEqual({ present: false });
  });

  it('refuses a skeleton request with an empty file path', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'skeleton', filePath: '', limit: 10 },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('answers one file callees, and keeps absent and unrecorded apart', async () => {
    const calling: SourceStructuralRecord = {
      ...record('src/a.ts', ['alpha']),
      calls: [{ callee: 'run', startLine: 4 }],
    };
    const { store } = fakeStore([calling]);
    const { registry } = fakeRegistry();

    const present = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'callees', filePath: 'src/a.ts', limit: 10 },
    });
    if (!present.ok) throw new Error(present.error.message);
    expect(present.value).toMatchObject({
      path: 'src/a.ts',
      items: [{ callee: 'run', startLine: 4 }],
      truncated: false,
      callsRecorded: true,
    });

    const absent = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'callees', filePath: 'src/missing.ts', limit: 10 },
    });
    if (!absent.ok) throw new Error(absent.error.message);
    expect(absent.value).toEqual({ present: false });

    const older: SourceStructuralRecord = { ...record('src/old.ts', ['alpha']) };
    delete (older as { calls?: unknown }).calls;
    const unrecorded = await runStructuralQuery({
      store: fakeStore([older]).store,
      references: registry,
      identity,
      holder,
      request: { query: 'callees', filePath: 'src/old.ts', limit: 10 },
    });
    if (!unrecorded.ok) throw new Error(unrecorded.error.message);
    // Not looked at is a different statement from not called.
    expect(unrecorded.value).toMatchObject({ items: [], callsRecorded: false });
  });

  it('refuses a callees request with an empty file path', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'callees', filePath: '', limit: 10 },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('releases the pin even when the read refuses', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const failing: StructuralRecordStore = {
      ...store,
      async readEvidence() {
        return err(appError('INVALID_INPUT', 'no stored structural generation for this identity'));
      },
    };
    const { registry, isReferenced } = fakeRegistry();

    const result = await runStructuralQuery({
      store: failing,
      references: registry,
      identity,
      holder,
      request: { query: 'symbols', name: 'alpha', limit: 10 },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(isReferenced(generation.generationId)).toBe(false);
  });

  it('refuses a request with no positive limit before taking a pin', async () => {
    const { store, reads } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry, log } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'summary', limit: 0 },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(log).toEqual([]);
    expect(reads).toHaveLength(0);
  });

  it('refuses an unknown query kind from an untyped caller', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry } = fakeRegistry();

    const result: Result<unknown> = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      request: { query: 'everything', limit: 1 } as never,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('answers from the overlay-merged view: delta wins, tombstones vanish (#131 §4)', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha']), record('src/b.ts', ['beta'])]);
    const { registry } = fakeRegistry();

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      overlay: {
        delta: [record('src/a.ts', ['alpha', 'gamma']), record('src/c.ts', ['delta'])],
        deletedPaths: ['src/b.ts'],
      },
      request: { query: 'symbols', limit: 10 },
    });

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      items: [
        { name: 'alpha', path: 'src/a.ts' },
        { name: 'gamma', path: 'src/a.ts' },
        { name: 'delta', path: 'src/c.ts' },
      ],
      truncated: false,
    });
  });

  it('refuses the query when the overlay delta carries a different identity (#131 §4)', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry } = fakeRegistry();
    const stale = { ...record('src/a.ts', ['alpha']), identity: { ...identity, commit_sha: 'e'.repeat(40) } };

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      overlay: { delta: [stale], deletedPaths: [] },
      request: { query: 'symbols', limit: 10 },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('different identity');
  });

  it('refuses a foreign-identity delta even when the path-scoped base load is empty (#131 §4)', async () => {
    const { store } = fakeStore([record('src/a.ts', ['alpha'])]);
    const { registry } = fakeRegistry();
    const stale = { ...record('src/new.ts', ['fresh']), identity: { ...identity, commit_sha: 'e'.repeat(40) } };

    const result = await runStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      paths: ['src/new.ts'],
      overlay: { delta: [stale], deletedPaths: [] },
      request: { query: 'symbols', limit: 10 },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('different identity');
  });
});
