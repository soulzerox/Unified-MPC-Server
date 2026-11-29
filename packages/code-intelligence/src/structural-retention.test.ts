import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok } from '@unified-mpc/domain';

import type {
  ListStructuralGenerationsInput,
  StructuralGeneration,
  StructuralRecordStore,
} from './structural-record-store.js';
import { MAX_RETENTION_KEEP, planStructuralGenerationRetention } from './structural-retention.js';

function identity(commit: string): CanonicalSourceIdentity {
  return {
    repository_id: 'repo',
    manifest_id: 'manifest',
    revision_id: `revision-${commit}`,
    commit_sha: commit,
    tree_oid: 'b'.repeat(40),
    ref: 'refs/heads/main',
  };
}

/** Newest first, the order the port promises. */
function generation(index: number): StructuralGeneration {
  return {
    identity: identity(String(index).padStart(40, '0')),
    generationId: `sha256:${String(index).padStart(64, '0')}`,
    schemaVersion: 1,
    writtenAt: new Date(Date.UTC(2026, 10, 28, 0, index)).toISOString(),
    fileCount: 1,
  };
}

function fakeStore(generations: readonly StructuralGeneration[]): {
  store: StructuralRecordStore;
  calls: ListStructuralGenerationsInput[];
} {
  const calls: ListStructuralGenerationsInput[] = [];
  const store: StructuralRecordStore = {
    async writeGeneration() {
      return err(appError('INVALID_INPUT', 'unused'));
    },
    async readGeneration() {
      return ok(undefined);
    },
    async readRecords() {
      return ok([]);
    },
    async readFingerprints() {
      return ok([]);
    },
    async listGenerations(input) {
      calls.push(input);
      return ok(generations.slice(0, input.limit));
    },
  };
  return { store, calls };
}

describe('planStructuralGenerationRetention', () => {
  it('keeps the newest generations and names the rest as candidates', async () => {
    const { store, calls } = fakeStore([generation(3), generation(2), generation(1)]);
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, limit: 10 });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.keep.map((entry) => entry.generationId)).toEqual([generation(3).generationId, generation(2).generationId]);
    expect(plan.value.candidates.map((entry) => entry.generationId)).toEqual([generation(1).generationId]);
    expect(plan.value.truncated).toBe(false);
    expect(calls).toEqual([{ repositoryId: 'repo', limit: 10 }]);
  });

  it('says the candidate list is short when the page was full', async () => {
    const { store } = fakeStore([generation(4), generation(3), generation(2)]);
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 1, limit: 3 });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.keep).toHaveLength(1);
    expect(plan.value.candidates).toHaveLength(2);
    // Three rows read with a limit of three means there may be a fourth it never saw.
    expect(plan.value.truncated).toBe(true);
  });

  it('answers an empty repository without inventing candidates', async () => {
    const { store } = fakeStore([]);
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 5 });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value).toMatchObject({ repositoryId: 'repo', keep: [], candidates: [], truncated: false });
  });

  it('reads only as far as keep by default, so it never claims a full picture', async () => {
    const { store, calls } = fakeStore([generation(3), generation(2), generation(1)]);
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2 });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(calls).toEqual([{ repositoryId: 'repo', limit: 2 }]);
    expect(plan.value.keep).toHaveLength(2);
    expect(plan.value.candidates).toEqual([]);
    expect(plan.value.truncated).toBe(true);
  });

  it('refuses a keep outside the bound, a non-integer, and a page smaller than keep', async () => {
    const { store } = fakeStore([generation(1)]);
    for (const keep of [0, -1, 1.5, MAX_RETENTION_KEEP + 1]) {
      expect(await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
    }
    expect(await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 3, limit: 2 })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('refuses an empty repository id and passes a store failure through', async () => {
    const { store } = fakeStore([]);
    expect(await planStructuralGenerationRetention({ store, repositoryId: '', keep: 1 })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });

    const failing: StructuralRecordStore = {
      ...store,
      async listGenerations() {
        return err(appError('INTERNAL_ERROR', 'disk gone'));
      },
    };
    expect(await planStructuralGenerationRetention({ store: failing, repositoryId: 'repo', keep: 1 })).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });
});
