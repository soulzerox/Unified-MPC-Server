import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import type { Result } from '@unified-mpc/domain';
import { appError, err, ok } from '@unified-mpc/domain';

import type {
  ListStructuralGenerationsInput,
  StructuralGeneration,
  StructuralRecordStore,
} from './structural-record-store.js';
import type { StructuralReferenceSource } from './structural-retention.js';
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

/** Nothing is referenced unless the test says so; records every question asked. */
function fakeReferences(referenced: readonly string[] = []): {
  references: StructuralReferenceSource;
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    references: {
      async isReferenced(generationId): Promise<Result<boolean>> {
        asked.push(generationId);
        return ok(referenced.includes(generationId));
      },
    },
  };
}

describe('planStructuralGenerationRetention', () => {
  it('keeps the newest generations and names the rest as droppable', async () => {
    const { store, calls } = fakeStore([generation(3), generation(2), generation(1)]);
    const { references } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, limit: 10, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.keep.map((entry) => entry.generationId)).toEqual([generation(3).generationId, generation(2).generationId]);
    expect(plan.value.droppable.map((entry) => entry.generationId)).toEqual([generation(1).generationId]);
    expect(plan.value.blocked).toEqual([]);
    expect(plan.value.truncated).toBe(false);
    expect(calls).toEqual([{ repositoryId: 'repo', limit: 10 }]);
  });

  it('blocks a candidate that something still references', async () => {
    const { store } = fakeStore([generation(3), generation(2), generation(1)]);
    const { references } = fakeReferences([generation(1).generationId]);
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, limit: 10, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.droppable).toEqual([]);
    expect(plan.value.blocked.map((entry) => entry.generationId)).toEqual([generation(1).generationId]);
  });

  it('asks the reference source only about candidates, exactly once each', async () => {
    const { store } = fakeStore([generation(4), generation(3), generation(2), generation(1)]);
    const { references, asked } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, limit: 4, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(asked).toEqual([generation(2).generationId, generation(1).generationId]);
  });

  it('refuses a plan that cannot ask the reference question', async () => {
    const { store, calls } = fakeStore([generation(1)]);
    const missing = await planStructuralGenerationRetention(
      { store, repositoryId: 'repo', keep: 1 } as unknown as Parameters<typeof planStructuralGenerationRetention>[0],
    );
    expect(missing).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    // Refused before the store is read: a plan is not reference-aware if it guessed.
    expect(calls).toEqual([]);

    for (const broken of [null, {}, { isReferenced: 'yes' }]) {
      const refused = await planStructuralGenerationRetention({
        store,
        repositoryId: 'repo',
        keep: 1,
        references: broken as unknown as StructuralReferenceSource,
      });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('fails closed when the reference source errors or answers a non-boolean', async () => {
    const { store } = fakeStore([generation(2), generation(1)]);
    const failing = await planStructuralGenerationRetention({
      store,
      repositoryId: 'repo',
      keep: 1,
      limit: 2,
      references: { async isReferenced() { return err(appError('INTERNAL_ERROR', 'reference index gone')); } },
    });
    expect(failing).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'reference index gone' } });

    const truthy = await planStructuralGenerationRetention({
      store,
      repositoryId: 'repo',
      keep: 1,
      limit: 2,
      references: { async isReferenced() { return ok('yes' as unknown as boolean); } },
    });
    expect(truthy).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    // A throwing port is the same untyped-caller class, and must not reject out of a Result.
    const throwing = await planStructuralGenerationRetention({
      store,
      repositoryId: 'repo',
      keep: 1,
      limit: 2,
      references: { async isReferenced() { throw new Error('index handle closed'); } },
    });
    expect(throwing).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });

    // A port that is only TypeScript-typed can answer a bare boolean, or an `ok:false` with no
    // real AppError; returning either would break this function's own Result contract.
    for (const notAResult of [
      false,
      undefined,
      { value: false },
      { ok: false },
      { ok: false, error: null },
      { ok: false, error: 'boom' },
    ]) {
      const refused = await planStructuralGenerationRetention({
        store,
        repositoryId: 'repo',
        keep: 1,
        limit: 2,
        references: { async isReferenced() { return notAResult as unknown as Result<boolean>; } },
      });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('says the candidate list is short when the page was full', async () => {
    const { store } = fakeStore([generation(4), generation(3), generation(2)]);
    const { references } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 1, limit: 3, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.keep).toHaveLength(1);
    expect(plan.value.droppable).toHaveLength(2);
    // Three rows read with a limit of three means there may be a fourth it never saw.
    expect(plan.value.truncated).toBe(true);
  });

  it('answers an empty repository without inventing candidates', async () => {
    const { store } = fakeStore([]);
    const { references } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 5, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value).toMatchObject({ repositoryId: 'repo', keep: [], droppable: [], blocked: [], truncated: false });
  });

  it('reads only as far as keep by default, so it never claims a full picture', async () => {
    const { store, calls } = fakeStore([generation(3), generation(2), generation(1)]);
    const { references, asked } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(calls).toEqual([{ repositoryId: 'repo', limit: 2 }]);
    expect(plan.value.keep).toHaveLength(2);
    expect(plan.value.droppable).toEqual([]);
    // Nothing was past the window, so nothing was asked about.
    expect(asked).toEqual([]);
    expect(plan.value.truncated).toBe(true);
  });

  it('refuses a keep outside the bound, a non-integer, and a page smaller than keep', async () => {
    const { store } = fakeStore([generation(1)]);
    const { references } = fakeReferences();
    for (const keep of [0, -1, 1.5, MAX_RETENTION_KEEP + 1]) {
      expect(await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep, references })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
    }
    expect(await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 3, limit: 2, references })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('refuses an empty repository id and passes a store failure through', async () => {
    const { store } = fakeStore([]);
    const { references } = fakeReferences();
    expect(await planStructuralGenerationRetention({ store, repositoryId: '', keep: 1, references })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });

    const failing: StructuralRecordStore = {
      ...store,
      async listGenerations() {
        return err(appError('INTERNAL_ERROR', 'disk gone'));
      },
    };
    expect(await planStructuralGenerationRetention({ store: failing, repositoryId: 'repo', keep: 1, references })).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });
});
