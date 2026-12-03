import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok } from '@unified-mpc/domain';

import { MAX_EVIDENCE_FILES, loadStructuralEvidence } from './structural-evidence.js';
import type {
  ReadStructuralEvidenceInput,
  SourceStructuralRecord,
  StructuralGeneration,
  StructuralRecordStore,
} from './structural-record-store.js';

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(64),
  ref: 'refs/heads/main',
};

const generation: StructuralGeneration = {
  identity,
  generationId: 'sha256:' + '1'.repeat(64),
  schemaVersion: 1,
  writtenAt: '2026-11-28T00:00:00.000Z',
  fileCount: 1,
};

function record(path: string): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: 'sha256:' + '2'.repeat(64),
    language: 'typescript',
    symbols: [],
    imports: [],
    calls: [],
  };
}

function fakeStore(
  records: readonly SourceStructuralRecord[],
  options: { readonly missing?: boolean; readonly generation?: StructuralGeneration } = {},
): {
  store: StructuralRecordStore;
  reads: ReadStructuralEvidenceInput[];
} {
  const reads: ReadStructuralEvidenceInput[] = [];
  const ordered = [...records].sort((left, right) => (left.path < right.path ? -1 : 1));
  // The fake stands in for the adapter's snapshot, so it has to refuse an over-ceiling page
  // itself: the ceiling moved into the store with the probe that enforces it.
  const store: StructuralRecordStore = {
    async writeGeneration() {
      return err(appError('INVALID_INPUT', 'unused'));
    },
    async readEvidence(input) {
      reads.push(input);
      if (options.missing === true) {
        return err(appError('INVALID_INPUT', 'no stored structural generation for this identity: index the workspace before querying it'));
      }
      const resolved = options.generation ?? generation;
      if (input.paths !== undefined) {
        const wanted = new Set(input.paths);
        return ok({ generation: resolved, records: ordered.filter((entry) => wanted.has(entry.path)) });
      }
      const limit = input.limit ?? 0;
      const page = ordered.slice(0, limit);
      const cursor = page.length < limit ? undefined : page.at(-1)?.path;
      if (cursor !== undefined && ordered.some((entry) => entry.path > cursor)) {
        return err(appError('INVALID_INPUT', `structural generation ${resolved.generationId} holds more than ${limit} files: pass the paths you need`));
      }
      return ok({ generation: resolved, records: page });
    },
    async listGenerations() {
      return ok([]);
    },
    async hasGeneration() {
      return ok(false);
    },
  };
  return { store, reads };
}

describe('loadStructuralEvidence', () => {
  it('refuses an identity that has no stored generation instead of answering empty', async () => {
    const { store } = fakeStore([], { missing: true });

    const evidence = await loadStructuralEvidence({ store, identity });

    expect(evidence).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('reports the stored skipped half, and stays silent when the generation predates it', async () => {
    const covered = fakeStore([record('a.ts')], {
      generation: { ...generation, skippedPaths: ['LICENSE'], skippedTruncated: false },
    });
    const loaded = await loadStructuralEvidence({ store: covered.store, identity });
    if (!loaded.ok) throw new Error(loaded.error.message);
    expect(loaded.value).toMatchObject({ skippedPaths: ['LICENSE'], skippedTruncated: false });

    // A scoped read answers about files, not about coverage, but it must not lose it either.
    const scoped = await loadStructuralEvidence({ store: covered.store, identity, paths: ['a.ts'] });
    if (!scoped.ok) throw new Error(scoped.error.message);
    expect(scoped.value.skippedPaths).toEqual(['LICENSE']);

    const silent = await loadStructuralEvidence({ store: fakeStore([record('a.ts')]).store, identity });
    if (!silent.ok) throw new Error(silent.error.message);
    expect(silent.value.skippedPaths).toBeUndefined();
    expect(silent.value.skippedTruncated).toBeUndefined();
  });

  it('reads only the paths a scoped query names', async () => {
    const { store, reads } = fakeStore([record('a.ts'), record('b.ts'), record('c.ts')]);

    const evidence = await loadStructuralEvidence({ store, identity, paths: ['b.ts'] });

    if (!evidence.ok) throw new Error(evidence.error.message);
    expect(evidence.value.records.map((entry) => entry.path)).toEqual(['b.ts']);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ identity, paths: ['b.ts'] });
    expect(reads[0]?.limit).toBeUndefined();
  });

  it('answers an empty path list from the generation row alone', async () => {
    const { store, reads } = fakeStore([record('a.ts')]);

    const evidence = await loadStructuralEvidence({ store, identity, paths: [] });

    if (!evidence.ok) throw new Error(evidence.error.message);
    expect(evidence.value.records).toEqual([]);
    // The row is still read: it is what refuses an identity nobody indexed and what carries
    // the coverage, so `paths: []` is a short answer, not a skipped call.
    expect(reads).toHaveLength(1);
    expect(reads[0]?.paths).toEqual([]);
  });

  it('reads a whole generation when it fits the ceiling', async () => {
    const { store } = fakeStore([record('b.ts'), record('a.ts')]);

    const evidence = await loadStructuralEvidence({ store, identity });

    if (!evidence.ok) throw new Error(evidence.error.message);
    expect(evidence.value.generationId).toBe(generation.generationId);
    expect(evidence.value.records.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('accepts a generation that is exactly the ceiling', async () => {
    const records = Array.from({ length: MAX_EVIDENCE_FILES }, (_, index) =>
      record(`f${String(index).padStart(5, '0')}.ts`));
    const { store } = fakeStore(records);

    const evidence = await loadStructuralEvidence({ store, identity });

    expect(evidence.ok).toBe(true);
  });

  it('refuses a generation above the ceiling and does not read the rest of it', async () => {
    const records = Array.from({ length: MAX_EVIDENCE_FILES + 5 }, (_, index) =>
      record(`f${String(index).padStart(5, '0')}.ts`));
    const { store, reads } = fakeStore(records);

    const evidence = await loadStructuralEvidence({ store, identity });

    expect(evidence).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    // One call: the page and the probe share the store's snapshot, so the consumer cannot
    // see the probe or sit between the two.
    expect(reads.map((read) => read.limit)).toEqual([MAX_EVIDENCE_FILES]);
  });

  it('refuses more paths than the ceiling allows without reading them', async () => {
    const { store, reads } = fakeStore([record('a.ts')]);
    const paths = Array.from({ length: MAX_EVIDENCE_FILES + 1 }, (_, index) => `f${String(index)}.ts`);

    const evidence = await loadStructuralEvidence({ store, identity, paths });

    expect(evidence).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(reads).toHaveLength(0);
  });
});
