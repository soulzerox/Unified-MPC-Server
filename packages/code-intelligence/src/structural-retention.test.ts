import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import type { Result } from '@unified-mpc/domain';
import { appError, err, ok } from '@unified-mpc/domain';

import type {
  StructuralGenerationInventory,
  StructuralRepositoryGenerationSummary,
} from './structural-inventory.js';
import type {
  ListStructuralGenerationsInput,
  StructuralGeneration,
  StructuralRecordStore,
} from './structural-record-store.js';
import { secretClassificationPolicyFingerprint } from './secret-classification.js';
import type { StructuralGenerationDeletion, StructuralReferenceSource } from './structural-retention.js';
import {
  MAX_RETENTION_KEEP,
  STRUCTURAL_RETENTION_SWEEP_LIMIT,
  deleteStructuralGeneration,
  planStructuralGenerationRetention,
  sweepStructuralGenerationRetention,
} from './structural-retention.js';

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
    async readEvidence() {
      return err(appError('INVALID_INPUT', 'unused'));
    },
    async listGenerations(input) {
      calls.push(input);
      return ok(generations.slice(0, input.limit));
    },
    async hasGeneration() {
      return ok(false);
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

  it('names generations whose secret-policy stamp is not current as policyStale, without changing keep/droppable (#137)', async () => {
    const current = { ...generation(3), secretPolicyFingerprint: secretClassificationPolicyFingerprint() };
    const olderPolicy = { ...generation(2), secretPolicyFingerprint: `sha256:${'a'.repeat(64)}` };
    const unstamped = generation(1);
    const { store } = fakeStore([current, olderPolicy, unstamped]);
    const { references } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 2, limit: 10, references });
    if (!plan.ok) throw new Error(plan.error.message);

    // Absent stamp = policy unknown (stale); older stamp = SOURCE_POLICY_CHANGED (stale).
    expect(plan.value.policyStale.map((entry) => entry.generationId)).toEqual([olderPolicy.generationId, unstamped.generationId]);
    // Informational only: the stale generation inside the keep window stays kept.
    expect(plan.value.keep.map((entry) => entry.generationId)).toEqual([current.generationId, olderPolicy.generationId]);
    expect(plan.value.droppable.map((entry) => entry.generationId)).toEqual([unstamped.generationId]);
  });

  it('reports no policyStale when every generation carries the current stamp (#137)', async () => {
    const stamped = secretClassificationPolicyFingerprint();
    const { store } = fakeStore([
      { ...generation(2), secretPolicyFingerprint: stamped },
      { ...generation(1), secretPolicyFingerprint: stamped },
    ]);
    const { references } = fakeReferences();
    const plan = await planStructuralGenerationRetention({ store, repositoryId: 'repo', keep: 1, limit: 10, references });
    if (!plan.ok) throw new Error(plan.error.message);

    expect(plan.value.policyStale).toEqual([]);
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

describe('deleteStructuralGeneration', () => {
  function fakeDeletion(answer?: Result<{ deleted: true }>): {
    deletion: StructuralGenerationDeletion;
    calls: { repositoryId: string; generationId: string }[];
  } {
    const calls: { repositoryId: string; generationId: string }[] = [];
    return {
      calls,
      deletion: {
        async deleteGeneration(input): Promise<Result<{ deleted: true }>> {
          calls.push({ repositoryId: input.repositoryId, generationId: input.generationId });
          return answer ?? ok({ deleted: true as const });
        },
      },
    };
  }

  it('deletes an unreferenced generation and reports which one', async () => {
    const generationId = generation(1).generationId;
    const { references } = fakeReferences();
    const { deletion, calls } = fakeDeletion();

    const result = await deleteStructuralGeneration({ deletion, references, repositoryId: 'repo', generationId });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toEqual({ generationId });
    expect(calls).toEqual([{ repositoryId: 'repo', generationId }]);
  });

  it('refuses a referenced generation with CONFLICT and deletes nothing', async () => {
    const generationId = generation(1).generationId;
    const { references } = fakeReferences([generationId]);
    const { deletion, calls } = fakeDeletion();

    const result = await deleteStructuralGeneration({ deletion, references, repositoryId: 'repo', generationId });
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    if (!result.ok) expect(result.error.message).toContain(generationId);
    expect(calls).toEqual([]);
  });

  it('refuses a missing id or repository id before either port is called', async () => {
    const { references, asked } = fakeReferences();
    const { deletion, calls } = fakeDeletion();
    for (const input of [
      { repositoryId: 'repo', generationId: '' },
      { repositoryId: '', generationId: generation(1).generationId },
      { repositoryId: 'repo', generationId: undefined as unknown as string },
      { repositoryId: undefined as unknown as string, generationId: generation(1).generationId },
    ]) {
      const refused = await deleteStructuralGeneration({ deletion, references, ...input });
      expect(refused, JSON.stringify(input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    // Both ids are validated before the reference question is asked, so a scope bug refuses
    // instead of reaching `WHERE ... repository_id = ?` and reporting "not stored".
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses a missing or malformed source or deletion port', async () => {
    const { references } = fakeReferences();
    const { deletion } = fakeDeletion();
    const generationId = generation(1).generationId;

    for (const broken of [undefined, null, {}, { isReferenced: 'yes' }]) {
      const refused = await deleteStructuralGeneration({
        deletion,
        references: broken as unknown as StructuralReferenceSource,
        repositoryId: 'repo',
        generationId,
      });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }

    for (const broken of [undefined, null, {}, { deleteGeneration: 'yes' }]) {
      const refused = await deleteStructuralGeneration({
        deletion: broken as unknown as StructuralGenerationDeletion,
        references,
        repositoryId: 'repo',
        generationId,
      });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('fails closed when the source cannot answer, and deletes nothing', async () => {
    const generationId = generation(1).generationId;
    const { deletion, calls } = fakeDeletion();

    const throwing = await deleteStructuralGeneration({
      deletion,
      references: { async isReferenced() { throw new Error('index handle closed'); } },
      repositoryId: 'repo',
      generationId,
    });
    expect(throwing).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });

    const nonBoolean = await deleteStructuralGeneration({
      deletion,
      references: { async isReferenced() { return ok('yes' as unknown as boolean); } },
      repositoryId: 'repo',
      generationId,
    });
    expect(nonBoolean).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    for (const notAResult of [false, undefined, { value: false }, { ok: false }, { ok: false, error: null }]) {
      const refused = await deleteStructuralGeneration({
        deletion,
        references: { async isReferenced() { return notAResult as unknown as Result<boolean>; } },
        repositoryId: 'repo',
        generationId,
      });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    // No answer is not "unreferenced": every one of those paths must leave the generation alone.
    expect(calls).toEqual([]);
  });

  it('returns the reference source error unchanged rather than reading it as unreferenced', async () => {
    const generationId = generation(1).generationId;
    const { deletion, calls } = fakeDeletion();
    const failure = appError('INTERNAL_ERROR', 'reference index gone');

    const result = await deleteStructuralGeneration({
      deletion,
      references: { async isReferenced() { return err(failure); } },
      repositoryId: 'repo',
      generationId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(failure);
    expect(calls).toEqual([]);

    // The source error beats the unknown-id refusal. This deletion fake refuses every id, so an
    // implementation that probed existence before asking the source would answer the store's
    // `INVALID_INPUT` instead of the error the caller needs to see.
    const refusing = await deleteStructuralGeneration({
      deletion: fakeDeletion(err(appError('INVALID_INPUT', 'structural generation is not stored in this repository'))).deletion,
      references: { async isReferenced() { return err(failure); } },
      repositoryId: 'repo',
      generationId,
    });
    expect(refusing.ok).toBe(false);
    if (!refusing.ok) expect(refusing.error).toBe(failure);
  });

  it('answers an unknown outcome when the deletion port throws, instead of rejecting', async () => {
    const generationId = generation(1).generationId;
    const { references } = fakeReferences();

    for (const thrower of [
      async (): Promise<Result<{ deleted: true }>> => { throw new Error('connection reset after commit'); },
      async (): Promise<Result<{ deleted: true }>> => Promise.reject(new Error('statement timeout')),
    ]) {
      const result = await deleteStructuralGeneration({
        deletion: { deleteGeneration: thrower },
        references,
        repositoryId: 'repo',
        generationId,
      });
      // The port may have removed the row before throwing, so this must not read as "nothing
      // happened" — and it must be a `Result`, not a rejection the caller has to guess about.
      expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
      if (!result.ok) {
        expect(result.error.message).toContain('outcome is unknown');
        expect(result.error.message).toContain(generationId);
      }
    }
  });

  it('passes a deletion failure through and refuses a malformed answer', async () => {
    const generationId = generation(1).generationId;
    const { references } = fakeReferences();

    const unknown = await deleteStructuralGeneration({
      deletion: fakeDeletion(err(appError('INVALID_INPUT', 'structural generation is not stored in this repository'))).deletion,
      references,
      repositoryId: 'repo',
      generationId,
    });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    for (const notAResult of [false, undefined, { deleted: true }, { ok: false }, { ok: false, error: 'boom' }]) {
      const refused = await deleteStructuralGeneration({
        deletion: {
          async deleteGeneration(): Promise<Result<{ deleted: true }>> {
            return notAResult as unknown as Result<{ deleted: true }>;
          },
        },
        references,
        repositoryId: 'repo',
        generationId,
      });
      expect(refused, JSON.stringify(notAResult)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

describe('sweepStructuralGenerationRetention', () => {
  function inventory(repositoryIds: readonly string[]): {
    inventory: StructuralGenerationInventory;
    calls: number[];
  } {
    const calls: number[] = [];
    return {
      calls,
      inventory: {
        async listRepositories(input): Promise<Result<readonly StructuralRepositoryGenerationSummary[]>> {
          calls.push(input.limit);
          return ok(repositoryIds.map((repositoryId) => ({
            repositoryId,
            generationCount: 1,
            fileCount: 1,
            latest: {
              generationId: generation(0).generationId,
              ref: 'refs/heads/main',
              commitSha: '0'.repeat(40),
              writtenAt: generation(0).writtenAt,
              fileCount: 1,
              schemaVersion: 1,
            },
          })));
        },
      },
    };
  }

  function fakeDeletionPort(answer?: (repositoryId: string, generationId: string) => Result<{ deleted: true }>): {
    deletion: StructuralGenerationDeletion;
    calls: { repositoryId: string; generationId: string }[];
  } {
    const calls: { repositoryId: string; generationId: string }[] = [];
    return {
      calls,
      deletion: {
        async deleteGeneration(input): Promise<Result<{ deleted: true }>> {
          calls.push({ repositoryId: input.repositoryId, generationId: input.generationId });
          return answer === undefined ? ok({ deleted: true as const }) : answer(input.repositoryId, input.generationId);
        },
      },
    };
  }

  const four = [generation(0), generation(1), generation(2), generation(3)];

  it('plans every repository without deleting anything on a dry run', async () => {
    const { store } = fakeStore(four);
    const { references, asked } = fakeReferences([generation(3).generationId]);
    const { inventory: repositories } = inventory(['repo-a', 'repo-b']);
    const { deletion, calls } = fakeDeletionPort();

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: false,
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value).toMatchObject({
      keep: 2,
      applied: false,
      repositoryPageTruncated: false,
    });
    expect(result.value.repositories.map((entry) => entry.repositoryId)).toEqual(['repo-a', 'repo-b']);
    for (const entry of result.value.repositories) {
      expect(entry).toMatchObject({ kept: 2, droppable: 1, blocked: 1, deleted: 0, truncated: false });
      expect(entry.failures).toEqual([]);
    }
    // The reference source is asked about candidates only, never about the kept window.
    expect(asked.filter((generationId) => generationId === generation(3).generationId)).toHaveLength(2);
    expect(calls).toEqual([]);
  });

  it('deletes droppable generations on an apply pass and keeps blocked ones', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences([generation(3).generationId]);
    const { inventory: repositories } = inventory(['repo-a', 'repo-b']);
    const { deletion, calls } = fakeDeletionPort();

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: true,
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.applied).toBe(true);
    expect(calls).toEqual([
      { repositoryId: 'repo-a', generationId: generation(2).generationId },
      { repositoryId: 'repo-b', generationId: generation(2).generationId },
    ]);
    for (const entry of result.value.repositories) {
      expect(entry).toMatchObject({ droppable: 1, blocked: 1, deleted: 1 });
    }
  });

  it('deletes policy-stale generations inside the keep window only when opted in and applied (#137)', async () => {
    // `four` is unstamped, hence entirely policy-stale: kept g0/g1, droppable g2, blocked g3.
    const run = async (input: { apply: boolean; deletePolicyStale?: boolean }): Promise<{
      entry: (Awaited<ReturnType<typeof sweepStructuralGenerationRetention>> & { ok: true })['value']['repositories'][number];
      calls: { repositoryId: string; generationId: string }[];
    }> => {
      const { store } = fakeStore(four);
      const { references } = fakeReferences([generation(3).generationId]);
      const { inventory: repositories } = inventory(['repo-a']);
      const { deletion, calls } = fakeDeletionPort();
      const result = await sweepStructuralGenerationRetention({
        inventory: repositories, store, references, deletion, keep: 2, ...input,
      });
      if (!result.ok) throw new Error(result.error.message);
      return { entry: result.value.repositories[0]!, calls };
    };

    const optedIn = await run({ apply: true, deletePolicyStale: true });
    // g2 deletes as droppable; stale g0/g1 delete under the opt-in; pinned stale g3 is
    // refused by the reference re-check before the deletion port is ever called, and recorded.
    expect(optedIn.entry).toMatchObject({ kept: 2, droppable: 1, deleted: 1, deletedPolicyStale: 2 });
    expect(optedIn.entry.failures).toHaveLength(1);
    expect(optedIn.entry.failures[0]).toContain(generation(3).generationId);
    expect(optedIn.calls.map((call) => call.generationId)).toEqual([
      generation(2).generationId, generation(0).generationId, generation(1).generationId,
    ]);

    const defaulted = await run({ apply: true });
    expect(defaulted.entry).toMatchObject({ deleted: 1, deletedPolicyStale: 0 });
    expect(defaulted.calls.map((call) => call.generationId)).toEqual([generation(2).generationId]);

    const dryRun = await run({ apply: false, deletePolicyStale: true });
    expect(dryRun.entry).toMatchObject({ deleted: 0, deletedPolicyStale: 0 });
    expect(dryRun.calls).toEqual([]);
  });

  it('releases terminal-goal pins before planning so their generations delete in the same pass (#131)', async () => {
    const { store } = fakeStore(four);
    // Mutable reference set: the fake registry's release actually unpins, like the SQL store.
    const referenced = new Set([generation(3).generationId, generation(2).generationId]);
    const references: StructuralReferenceSource = {
      async isReferenced(generationId): Promise<Result<boolean>> {
        return ok(referenced.has(generationId));
      },
    };
    const { inventory: repositories } = inventory(['repo-a']);
    const { deletion, calls } = fakeDeletionPort();
    const releases: string[] = [];
    const goalPins = {
      inventory: {
        async listGoalPinHolders(): Promise<Result<readonly { repositoryId: string; generationId: string; goalId: string }[]>> {
          return ok([
            { repositoryId: 'repo-a', generationId: generation(3).generationId, goalId: 'goal-terminal' },
            { repositoryId: 'repo-a', generationId: generation(2).generationId, goalId: 'goal-active' },
            { repositoryId: 'repo-a', generationId: generation(1).generationId, goalId: 'goal-unknown' },
          ]);
        },
      },
      dispositions: {
        async goalPinDisposition(holder: { goalId: string }): Promise<Result<'keep' | 'release'>> {
          if (holder.goalId === 'goal-terminal') return ok('release');
          if (holder.goalId === 'goal-active') return ok('keep');
          return err(appError('INTERNAL_ERROR', 'goal lookup down'));
        },
      },
      registry: {
        async release(input: { generationId: string; holder: { id: string } }): Promise<Result<{ pins: number }>> {
          releases.push(`${input.generationId}:${input.holder.id}`);
          referenced.delete(input.generationId);
          return ok({ pins: 0 });
        },
        async acquire(): Promise<Result<{ pins: number }>> {
          return ok({ pins: 1 });
        },
      },
    };

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: true,
      goalPins,
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.goalPinsReleased).toBe(1);
    expect(result.value.goalPinsReleasable).toBe(1);
    // A failed disposition lookup keeps its pin and is recorded, never silently released.
    expect(result.value.goalPinFailures).toEqual([`${generation(1).generationId}: goal lookup down`]);
    expect(releases).toEqual([`${generation(3).generationId}:goal-terminal`]);
    // gen3 became droppable in this same pass; gen2 stays blocked by the active goal.
    expect(calls).toEqual([{ repositoryId: 'repo-a', generationId: generation(3).generationId }]);
    expect(result.value.repositories[0]).toMatchObject({ blocked: 1, deleted: 1 });
  });

  it('counts releasable goal pins on a dry run without releasing them (#131)', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences([generation(3).generationId]);
    const { inventory: repositories } = inventory(['repo-a']);
    const { deletion, calls } = fakeDeletionPort();
    const releases: string[] = [];
    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: false,
      goalPins: {
        inventory: {
          async listGoalPinHolders(): Promise<Result<readonly { repositoryId: string; generationId: string; goalId: string }[]>> {
            return ok([{ repositoryId: 'repo-a', generationId: generation(3).generationId, goalId: 'goal-terminal' }]);
          },
        },
        dispositions: {
          async goalPinDisposition(): Promise<Result<'keep' | 'release'>> {
            return ok('release');
          },
        },
        registry: {
          async release(input: { generationId: string }): Promise<Result<{ pins: number }>> {
            releases.push(input.generationId);
            return ok({ pins: 0 });
          },
          async acquire(): Promise<Result<{ pins: number }>> {
            return ok({ pins: 1 });
          },
        },
      },
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.goalPinsReleased).toBe(0);
    expect(result.value.goalPinsReleasable).toBe(1);
    expect(releases).toEqual([]);
    expect(calls).toEqual([]);
    expect(result.value.repositories[0]).toMatchObject({ blocked: 1, deleted: 0 });
  });

  it('records a throwing goal-pin disposition as keep instead of aborting the sweep (#131)', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences([generation(3).generationId]);
    const { inventory: repositories } = inventory(['repo-a']);
    const { deletion, calls } = fakeDeletionPort();
    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: true,
      goalPins: {
        inventory: {
          async listGoalPinHolders(): Promise<Result<readonly { repositoryId: string; generationId: string; goalId: string }[]>> {
            return ok([{ repositoryId: 'repo-a', generationId: generation(3).generationId, goalId: 'goal-corrupt' }]);
          },
        },
        dispositions: {
          async goalPinDisposition(): Promise<Result<'keep' | 'release'>> {
            throw new Error('goal row corrupt');
          },
        },
        registry: {
          async release(): Promise<Result<{ pins: number }>> {
            throw new Error('release must not be reached');
          },
          async acquire(): Promise<Result<{ pins: number }>> {
            return ok({ pins: 1 });
          },
        },
      },
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.goalPinsReleased).toBe(0);
    expect(result.value.goalPinFailures).toEqual([
      `${generation(3).generationId}: goal pin disposition threw: goal row corrupt`,
    ]);
    // The pin stayed held: gen3 remained blocked, gen2 (droppable) still deleted.
    expect(calls).toEqual([{ repositoryId: 'repo-a', generationId: generation(2).generationId }]);
  });

  it('records a refused deletion and carries on with the remaining candidates', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences();
    const { inventory: repositories } = inventory(['repo-a']);
    const { deletion } = fakeDeletionPort((repositoryId, generationId) => (
      generationId === generation(2).generationId
        ? err(appError('CONFLICT', `${repositoryId} is still referenced`))
        : ok({ deleted: true as const })
    ));

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 1,
      apply: true,
    });
    if (!result.ok) throw new Error(result.error.message);

    const entry = result.value.repositories[0]!;
    expect(entry).toMatchObject({ droppable: 3, deleted: 2 });
    // The sweep continues, but never hides which candidate it failed to remove.
    expect(entry.failures).toEqual([`${generation(2).generationId}: repo-a is still referenced`]);
  });

  it('reports a filled repository page as truncated instead of complete', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences();
    const { inventory: repositories, calls } = inventory(
      Array.from({ length: STRUCTURAL_RETENTION_SWEEP_LIMIT }, () => 'repo'),
    );
    const { deletion } = fakeDeletionPort();

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store,
      references,
      deletion,
      keep: 2,
      apply: false,
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(calls).toEqual([STRUCTURAL_RETENTION_SWEEP_LIMIT]);
    expect(result.value.repositoryPageTruncated).toBe(true);
  });

  it('names the stage when the repository inventory fails', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences();
    const { deletion } = fakeDeletionPort();

    const result = await sweepStructuralGenerationRetention({
      inventory: {
        async listRepositories() {
          return err(appError('INTERNAL_ERROR', 'inventory exploded'));
        },
      },
      store,
      references,
      deletion,
      keep: 2,
      apply: false,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    if (!result.ok) {
      expect(result.error.message).toContain('could not list repositories');
      expect(result.error.message).toContain('inventory exploded');
    }
  });

  it('stops at the failing repository and reports what was already deleted', async () => {
    const inner = fakeStore(four).store;
    const failing: StructuralRecordStore = {
      ...inner,
      async listGenerations(input) {
        if (input.repositoryId === 'repo-b') return err(appError('INTERNAL_ERROR', 'plan exploded'));
        return inner.listGenerations(input);
      },
    };
    const { references } = fakeReferences();
    const { inventory: repositories } = inventory(['repo-a', 'repo-b']);
    const { deletion } = fakeDeletionPort();

    const result = await sweepStructuralGenerationRetention({
      inventory: repositories,
      store: failing,
      references,
      deletion,
      keep: 1,
      apply: true,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    if (!result.ok) {
      // Three candidates in repo-a were removed before repo-b's plan failed.
      expect(result.error.message).toContain('stopped at repo-b after 3 deletions');
      expect(result.error.message).toContain('plan exploded');
    }
  });

  it('refuses a missing apply mode, an invalid keep and a malformed inventory', async () => {
    const { store } = fakeStore(four);
    const { references } = fakeReferences();
    const { inventory: repositories } = inventory(['repo-a']);
    const { deletion } = fakeDeletionPort();
    const base = { inventory: repositories, store, references, deletion, keep: 2 };

    expect(await sweepStructuralGenerationRetention({ ...base, apply: 'yes' as unknown as boolean }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await sweepStructuralGenerationRetention({ ...base, apply: false, keep: 0 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await sweepStructuralGenerationRetention({
      ...base,
      apply: false,
      inventory: {} as unknown as StructuralGenerationInventory,
    })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});
