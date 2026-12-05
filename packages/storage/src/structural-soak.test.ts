import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import {
  deleteStructuralGeneration,
  planStructuralGenerationRetention,
  type SourceStructuralRecord,
} from '@unified-mpc/code-intelligence';
import { SqliteDatabase } from './database.js';
import { SqliteStructuralRecordStore } from './structural-record-repository.js';

/**
 * Issue #131 acceptance criterion 17: multi-project, multi-goal soak.
 *
 * The suite is deterministic on purpose. It proves bounded state with row counts, not with a
 * heap-delta assertion a parallel merge run would turn into a coin flip.
 */
const NOW = new Date('2026-12-05T00:00:00.000Z');
const REPOSITORIES = 6;
const GENERATIONS = 4;
const RECORDS = 32;
const LOAD_TIMEOUT_MS = 30_000;

function hexDigest(seed: number, length: number): string {
  return seed.toString(16).padStart(2, '0').repeat(length / 2).slice(0, length);
}

function identityFor(repositoryIndex: number, generationIndex: number): CanonicalSourceIdentity {
  const digest = hexDigest(repositoryIndex * GENERATIONS + generationIndex, 40);
  return {
    repository_id: 'repo-' + String(repositoryIndex),
    manifest_id: 'manifest',
    revision_id: 'revision',
    commit_sha: digest,
    tree_oid: digest,
    ref: 'refs/heads/gen-' + String(generationIndex),
  };
}

function recordsFor(identity: CanonicalSourceIdentity): readonly SourceStructuralRecord[] {
  return Array.from({ length: RECORDS }, (_, index) => ({
    path: 'src/f' + String(index) + '.ts',
    identity,
    fingerprint: 'sha256:' + hexDigest(index + 1, 64),
    language: 'typescript',
    symbols: [],
    imports: [],
  }));
}

function countRows(database: SqliteDatabase, table: string): number {
  const row = database.connection.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as {
    readonly count: number | bigint;
  };
  return Number(row.count);
}

describe('structural store multi-project multi-goal soak', () => {
  it('shares immutable base evidence across goals, keeps reads bounded and deletes only unpinned generations', async () => {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW;
    const store = new SqliteStructuralRecordStore(database, { now: (): Date => clock });
    try {
      // Every project indexes four commits; the oldest is the base other consumers pin.
      const generationIds: string[][] = [];
      for (let repositoryIndex = 0; repositoryIndex < REPOSITORIES; repositoryIndex += 1) {
        const ids: string[] = [];
        for (let generationIndex = 0; generationIndex < GENERATIONS; generationIndex += 1) {
          const identity = identityFor(repositoryIndex, generationIndex);
          const written = await store.writeGeneration({ identity, records: recordsFor(identity) });
          if (!written.ok) throw new Error(written.error.message);
          ids.push(written.value.generationId);
          clock = new Date(clock.getTime() + 1_000);
        }
        generationIds.push(ids);
      }
      expect(countRows(database, 'structural_record_generations')).toBe(REPOSITORIES * GENERATIONS);

      // Immutability: the same identity is one shared generation, never a rewrite.
      const duplicate = await store.writeGeneration({
        identity: identityFor(0, 0),
        records: recordsFor(identityFor(0, 0)),
      });
      expect(duplicate).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(countRows(database, 'structural_record_generations')).toBe(REPOSITORIES * GENERATIONS);

      // Three goals share repository 0's base; one goal acquires twice.
      const base = generationIds[0]![0]!;
      const goals = [
        { kind: 'goal' as const, id: 'goal-a' },
        { kind: 'goal' as const, id: 'goal-b' },
        { kind: 'goal' as const, id: 'goal-c' },
      ];
      expect(await store.acquire({ repositoryId: 'repo-0', generationId: base, holder: goals[0]! }))
        .toEqual({ ok: true, value: { pins: 1 } });
      expect(await store.acquire({ repositoryId: 'repo-0', generationId: base, holder: goals[0]! }))
        .toEqual({ ok: true, value: { pins: 2 } });
      expect(await store.acquire({ repositoryId: 'repo-0', generationId: base, holder: goals[1]! }))
        .toEqual({ ok: true, value: { pins: 1 } });
      expect(await store.acquire({ repositoryId: 'repo-0', generationId: base, holder: goals[2]! }))
        .toEqual({ ok: true, value: { pins: 1 } });
      // Reuse is a shared row and one reference row per holder, not a copy per goal.
      expect(countRows(database, 'structural_generation_references')).toBe(3);
      expect(await store.isReferenced(base)).toEqual({ ok: true, value: true });
      expect(await store.deleteGeneration({ repositoryId: 'repo-0', generationId: base }))
        .toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

      // Bounded reads hold against a store far larger than the page. A record read whose
      // generation exceeds the ceiling is refused, not truncated to a page that looks whole.
      const bounded = await store.readEvidence({ identity: identityFor(0, GENERATIONS - 1), limit: 10 });
      expect(bounded).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const whole = await store.readEvidence({ identity: identityFor(0, GENERATIONS - 1), limit: RECORDS });
      if (!whole.ok) throw new Error(whole.error.message);
      expect(whole.value.records).toHaveLength(RECORDS);
      expect(whole.value.generation.fileCount).toBe(RECORDS);

      const generationPage = await store.listGenerations({ repositoryId: 'repo-0', limit: 2 });
      if (!generationPage.ok) throw new Error(generationPage.error.message);
      expect(generationPage.value).toHaveLength(2);

      const repositoryPage = await store.listRepositories({ limit: 3 });
      if (!repositoryPage.ok) throw new Error(repositoryPage.error.message);
      expect(repositoryPage.value).toHaveLength(3);

      const everything = await store.listRepositories({ limit: 100 });
      if (!everything.ok) throw new Error(everything.error.message);
      expect(everything.value).toHaveLength(REPOSITORIES);
      expect(everything.value.reduce((total, entry) => total + entry.fileCount, 0))
        .toBe(REPOSITORIES * GENERATIONS * RECORDS);

      // Reference-aware retention on another project: the pinned base survives the plan.
      const retentionBase = generationIds[1]![0]!;
      const retentionGoal = { kind: 'goal' as const, id: 'goal-retention' };
      expect(await store.acquire({ repositoryId: 'repo-1', generationId: retentionBase, holder: retentionGoal }))
        .toEqual({ ok: true, value: { pins: 1 } });

      const plan = await planStructuralGenerationRetention({
        store,
        references: store,
        repositoryId: 'repo-1',
        keep: 2,
        limit: 4,
      });
      if (!plan.ok) throw new Error(plan.error.message);
      expect(plan.value.keep.map((entry) => entry.generationId)).toEqual([
        generationIds[1]![3]!,
        generationIds[1]![2]!,
      ]);
      expect(plan.value.blocked.map((entry) => entry.generationId)).toEqual([retentionBase]);
      expect(plan.value.droppable.map((entry) => entry.generationId)).toEqual([generationIds[1]![1]!]);

      expect(await deleteStructuralGeneration({
        deletion: store,
        references: store,
        repositoryId: 'repo-1',
        generationId: retentionBase,
      })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

      expect(await deleteStructuralGeneration({
        deletion: store,
        references: store,
        repositoryId: 'repo-1',
        generationId: generationIds[1]![1]!,
      })).toEqual({ ok: true, value: { generationId: generationIds[1]![1]! } });

      // Releasing the last pin lets the same guarded delete remove the base.
      expect(await store.release({ repositoryId: 'repo-1', generationId: retentionBase, holder: retentionGoal }))
        .toEqual({ ok: true, value: { pins: 0 } });
      expect(await deleteStructuralGeneration({
        deletion: store,
        references: store,
        repositoryId: 'repo-1',
        generationId: retentionBase,
      })).toEqual({ ok: true, value: { generationId: retentionBase } });

      // Readers leave no pin behind, so state stays proportional to live holders.
      expect(await store.release({ repositoryId: 'repo-0', generationId: base, holder: goals[0]! }))
        .toEqual({ ok: true, value: { pins: 1 } });
      expect(await store.release({ repositoryId: 'repo-0', generationId: base, holder: goals[0]! }))
        .toEqual({ ok: true, value: { pins: 0 } });
      expect(await store.release({ repositoryId: 'repo-0', generationId: base, holder: goals[1]! }))
        .toEqual({ ok: true, value: { pins: 0 } });
      expect(await store.release({ repositoryId: 'repo-0', generationId: base, holder: goals[2]! }))
        .toEqual({ ok: true, value: { pins: 0 } });

      expect(await store.isReferenced(base)).toEqual({ ok: true, value: false });
      expect(countRows(database, 'structural_generation_references')).toBe(0);
      expect(countRows(database, 'structural_record_generations')).toBe(REPOSITORIES * GENERATIONS - 2);
    } finally {
      database.close();
    }
  }, LOAD_TIMEOUT_MS);
});
