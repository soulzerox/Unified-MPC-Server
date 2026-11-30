import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveThaiRagWorkspaceNamespace } from './canonical-workspace.js';
import {
  classifyGenerationDrift,
  isGenerationCompatible,
  ThaiRagWorkspaceManifestStore,
  type ThaiRagIndexGeneration,
} from './workspace-manifest.js';

const WORKSPACE = '0f2e1500-b802-4a1f-8c11-00000000000a';
const roots: string[] = [];
const generation: ThaiRagIndexGeneration = {
  providerSchemaVersion: 1,
  embeddingModel: 'nomic-embed-text',
  embeddingDimension: 768,
  chunkingVersion: 2,
  indexGeneration: 3,
  migrationGeneration: 1,
};

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), 'unified-thai-rag-manifest-'));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

describe('ThaiRagWorkspaceManifestStore', () => {
  it('persists canonical workspace identity and index-generation metadata', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const ensured = await store.ensure(WORKSPACE, generation);
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.value.workspaceId).toBe(WORKSPACE);
    expect(ensured.value.lifecycle).toBe('active');
    expect(ensured.value.generation).toEqual(generation);
    await expect(access(ensured.value.namespace.manifest)).resolves.toBeUndefined();
    expect((await store.get(WORKSPACE))).toEqual(ensured);
  });

  it('archives without deleting provider data and restore reuses the same namespace', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const initial = await store.ensure(WORKSPACE, generation);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const archived = await store.archive(WORKSPACE);
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;
    expect(archived.value.lifecycle).toBe('archived-retained');
    expect(archived.value.namespace.root).toBe(initial.value.namespace.root);
    await expect(access(initial.value.namespace.root)).resolves.toBeUndefined();

    const restored = await store.restore(WORKSPACE, generation);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.lifecycle).toBe('active');
    expect(restored.value.namespace.root).toBe(initial.value.namespace.root);
    expect(restored.value.reindexRequired).toBe(false);
  });

  it('marks incompatible generations for reindex instead of mixing them', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const restored = await store.restore(WORKSPACE, { ...generation, embeddingModel: 'different-model', indexGeneration: 4 });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.reindexRequired).toBe(true);
    expect(restored.value.generation.embeddingModel).toBe('different-model');
    expect(restored.value.generation.indexGeneration).toBe(4);
  });

  it('classifies expired temporary workspaces without granting purge eligibility', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot, { now: (): Date => new Date('2026-09-17T03:00:00.000Z') });
    const ensured = await store.ensure(WORKSPACE, generation, {
      temporary: true,
      expiresAt: '2026-09-17T02:00:00.000Z',
    });
    expect(ensured.ok).toBe(true);

    const reconciled = await store.reconcile(WORKSPACE, { filesystemPresent: false });
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) return;
    expect(reconciled.value.lifecycle).toBe('temporary-expired');
    expect(reconciled.value.purgeEligible).toBe(false);
  });

  it('treats a missing filesystem path as an orphan candidate, never implicit permission to purge', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const reconciled = await store.reconcile(WORKSPACE, { filesystemPresent: false });
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) return;
    expect(reconciled.value.lifecycle).toBe('orphan-candidate');
    expect(reconciled.value.purgeEligible).toBe(false);

    const eligible = await store.authorizePurge(WORKSPACE, { explicit: true });
    expect(eligible.ok).toBe(true);
    if (eligible.ok) {
      expect(eligible.value.lifecycle).toBe('purge-eligible');
      expect(eligible.value.purgeEligible).toBe(true);
    }
  });

  it('keeps lexical freshness independent of the optional vector channel', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const reembedded = await store.restore(WORKSPACE, { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0' });
    expect(reembedded.ok).toBe(true);
    if (!reembedded.ok) return;
    // A vector change is a rebuild, never a reindex: sources did not change.
    expect(reembedded.value.reindexRequired).toBe(false);
    expect(reembedded.value.vectorsNeedRebuild).toBe(true);
    expect(reembedded.value.lifecycle).toBe('active');
  });

  it('applies a lexical-only change to reindexRequired alone', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    // Both verdicts are applied to their own field: a lexical change must not claim a vector rebuild.
    const restored = await store.restore(WORKSPACE, { ...generation, indexGeneration: 4 });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.reindexRequired).toBe(true);
    expect(restored.value.vectorsNeedRebuild).toBe(false);
  });

  it('refuses a null generation before the transform dereferences it', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);
    const refused = await store.restore(WORKSPACE, null as unknown as ThaiRagIndexGeneration);
    // The restore pre-check shares the classification with the write path, so it names the same cause.
    expect(refused.ok ? '' : refused.error.message).toBe('Thai-RAG index generation must be a plain object');
  });

  it('keeps isGenerationCompatible as the conjunction of both channels', () => {
    expect(isGenerationCompatible(generation, generation)).toBe(true);
    expect(isGenerationCompatible(generation, { ...generation, chunkingVersion: 3 })).toBe(false);
    expect(isGenerationCompatible(generation, { ...generation, embeddingModel: 'other' })).toBe(false);
  });

  it('persists a pending vector rebuild across store instances', async () => {
    const dataRoot = await root();
    expect((await new ThaiRagWorkspaceManifestStore(dataRoot).ensure(WORKSPACE, generation)).ok).toBe(true);
    const restored = await new ThaiRagWorkspaceManifestStore(dataRoot)
      .restore(WORKSPACE, { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0' });
    expect(restored.ok && restored.value.vectorsNeedRebuild).toBe(true);

    // A fresh store must read the flag back: a dropped write would lose the pending rebuild on
    // restart, which is the state this slice exists to record.
    const reread = await new ThaiRagWorkspaceManifestStore(dataRoot).get(WORKSPACE);
    expect(reread.ok).toBe(true);
    if (!reread.ok || reread.value === null) return;
    expect(reread.value.vectorsNeedRebuild).toBe(true);
    expect(reread.value.generation.embeddingModel).toBe('embeddinggemma-2-Q8_0');
  });

  it('keeps a pending lexical reindex through a vector-only restore', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const pending = await store.restore(WORKSPACE, { ...generation, indexGeneration: 4 });
    expect(pending.ok && pending.value.reindexRequired).toBe(true);

    // The vector channel changed, but nothing proved the FTS5 index was rebuilt: the pending
    // reindex must survive instead of being silently cleared.
    const reembedded = await store.restore(WORKSPACE, { ...generation, indexGeneration: 4, embeddingModel: 'embeddinggemma-2-Q8_0' });
    expect(reembedded.ok).toBe(true);
    if (!reembedded.ok) return;
    expect(reembedded.value.reindexRequired).toBe(true);
    expect(reembedded.value.vectorsNeedRebuild).toBe(true);

    // Reverse direction, with no lexical drift in play: the same generation is restored, so
    // `reindexRequired` can only come from the stored pending flag.
    const vectorOnly = await store.restore(
      WORKSPACE,
      { ...generation, indexGeneration: 4, embeddingModel: 'embeddinggemma-2-Q8_0' },
      { vectorsRebuilt: true },
    );
    expect(vectorOnly.ok).toBe(true);
    if (!vectorOnly.ok) return;
    expect(vectorOnly.value.reindexRequired).toBe(true);
    expect(vectorOnly.value.vectorsNeedRebuild).toBe(false);

    // Owe a vector rebuild again, then assert a completed reindex leaves it owed.
    const reowed = await store.restore(WORKSPACE, { ...generation, indexGeneration: 4, embeddingModel: 'other-model' });
    expect(reowed.ok && reowed.value.vectorsNeedRebuild).toBe(true);

    const completed = await store.restore(
      WORKSPACE,
      { ...generation, indexGeneration: 4, embeddingModel: 'other-model' },
      { reindexCompleted: true },
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(completed.value.reindexRequired).toBe(false);
    // Completing the reindex must not clear the vector rebuild that is still owed.
    expect(completed.value.vectorsNeedRebuild).toBe(true);
  });

  it('treats surrounding whitespace in the embedding model as insignificant', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const base = { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0' };
    expect((await store.ensure(WORKSPACE, base)).ok).toBe(true);

    const padded = await store.restore(WORKSPACE, { ...base, embeddingModel: '  embeddinggemma-2-Q8_0  ' });
    expect(padded.ok).toBe(true);
    if (!padded.ok) return;
    expect(padded.value.vectorsNeedRebuild).toBe(false);
    expect(padded.value.reindexRequired).toBe(false);
    // The premise of the stored-side check below: restore persists the caller's generation
    // verbatim, whitespace included. If a later change normalises on write, this fails and the
    // second restore no longer proves anything.
    // Read back through the store, not the returned object: only the bytes on disk prove the
    // stored side of the comparison is exercised.
    const onDisk = await store.get(WORKSPACE);
    expect(onDisk.ok && onDisk.value?.generation.embeddingModel).toBe('  embeddinggemma-2-Q8_0  ');

    // The padded name is now on disk: the stored side must be trimmed too, or every later
    // unpadded restore would claim a rebuild for the same embedding.
    const unpadded = await store.restore(WORKSPACE, base);
    expect(unpadded.ok).toBe(true);
    if (!unpadded.ok) return;
    expect(unpadded.value.vectorsNeedRebuild).toBe(false);
  });

  it('keeps a pending vector rebuild until the caller asserts it was rebuilt', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const rebuilt = await store.restore(WORKSPACE, { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0' });
    expect(rebuilt.ok && rebuilt.value.vectorsNeedRebuild).toBe(true);

    // Neither an identical restore nor a lexical-only one proves the vectors were rebuilt.
    const again = await store.restore(WORKSPACE, { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0' });
    expect(again.ok && again.value.vectorsNeedRebuild).toBe(true);
    const lexical = await store.restore(WORKSPACE, { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0', indexGeneration: 4 });
    expect(lexical.ok && lexical.value.vectorsNeedRebuild).toBe(true);

    const settled = await store.restore(
      WORKSPACE,
      { ...generation, embeddingModel: 'embeddinggemma-2-Q8_0', indexGeneration: 4 },
      { vectorsRebuilt: true, reindexCompleted: true },
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.reindexRequired).toBe(false);
    expect(settled.value.vectorsNeedRebuild).toBe(false);
  });

  it('persists and restores a lexical-only generation with no embedding backend', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const lexicalOnly: ThaiRagIndexGeneration = {
      providerSchemaVersion: 1,
      chunkingVersion: 2,
      indexGeneration: 3,
      migrationGeneration: 1,
    };
    const ensured = await store.ensure(WORKSPACE, lexicalOnly);
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.value.generation).toEqual(lexicalOnly);
    expect(ensured.value.vectorsNeedRebuild).toBe(false);
    expect((await store.get(WORKSPACE))).toEqual(ensured);

    const restored = await store.restore(WORKSPACE, lexicalOnly);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.reindexRequired).toBe(false);
    expect(restored.value.vectorsNeedRebuild).toBe(false);
  });

  it('drops the vector channel without claiming the source went stale', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const dropped = await store.restore(WORKSPACE, {
      providerSchemaVersion: generation.providerSchemaVersion,
      chunkingVersion: generation.chunkingVersion,
      indexGeneration: generation.indexGeneration,
      migrationGeneration: generation.migrationGeneration,
    });
    expect(dropped.ok).toBe(true);
    if (!dropped.ok) return;
    expect(dropped.value.reindexRequired).toBe(false);
    expect(dropped.value.vectorsNeedRebuild).toBe(true);
    expect(dropped.value.generation.embeddingModel).toBeUndefined();
  });

  it('still reindexes when the lexical identity changes', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);

    const restored = await store.restore(WORKSPACE, {
      ...generation,
      indexGeneration: 4,
      embeddingModel: 'embeddinggemma-2-Q8_0',
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.reindexRequired).toBe(true);
    expect(restored.value.vectorsNeedRebuild).toBe(true);
  });

  it('refuses a half-specified vector channel instead of guessing one', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const ensured = await store.ensure(WORKSPACE, generation);
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    for (const broken of [
      { providerSchemaVersion: 1, embeddingModel: 'x', chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingDimension: 768, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: '', embeddingDimension: 768, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: '   ', embeddingDimension: 768, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: 'x', embeddingDimension: 0, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: 'x', embeddingDimension: 768.5, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: 'x', embeddingDimension: -768, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, embeddingModel: 7, embeddingDimension: 768, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1.5, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, chunkingVersion: 2.5, indexGeneration: 3, migrationGeneration: 1 },
      { providerSchemaVersion: 1, chunkingVersion: 2, indexGeneration: 3.5, migrationGeneration: 1 },
      { providerSchemaVersion: 1, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1.5 },
    ]) {
      const manifest = {
        workspaceId: WORKSPACE,
        lifecycle: 'active',
        generation: broken,
        reindexRequired: false,
        purgeEligible: false,
        temporary: false,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      };
      await mkdir(path.dirname(ensured.value.namespace.manifest), { recursive: true });
      await writeFile(ensured.value.namespace.manifest, JSON.stringify(manifest), 'utf8');
      const refused = await store.get(WORKSPACE);
      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
      // The read path stays deliberately generic: it cannot tell a malformed manifest from a
      // foreign one without leaking the stored contents, so only the write path names the cause.
      expect(refused.ok ? '' : refused.error.message).toBe('Thai-RAG workspace manifest is invalid or belongs to another workspace');
    }
  });

  it('names which part of a write-path generation is malformed', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const lexical = { providerSchemaVersion: 1, chunkingVersion: 2, indexGeneration: 3, migrationGeneration: 1 };

    // A non-record has no fields to describe, so it must not be told about field rules.
    // An array is an object in JS but not a record, so the message says *plain* object.
    for (const notARecord of [null, [], 'generation', 7]) {
      const refused = await store.ensure(WORKSPACE, notARecord as unknown as ThaiRagIndexGeneration);
      expect(refused.ok ? '' : refused.error.message).toBe('Thai-RAG index generation must be a plain object');
    }

    // A zero dimension and a non-string model are the same cause: a malformed pair.
    const zeroDimension = await store.ensure(WORKSPACE, { ...lexical, embeddingModel: 'x', embeddingDimension: 0 });
    expect(zeroDimension.ok ? '' : zeroDimension.error.message)
      .toBe('Thai-RAG index generation embedding fields must be absent, or a non-blank string model with a positive integer dimension');
    const numericModel = await store.ensure(WORKSPACE, { ...lexical, embeddingModel: 7, embeddingDimension: 768 } as unknown as ThaiRagIndexGeneration);
    expect(numericModel.ok ? '' : numericModel.error.message)
      .toBe('Thai-RAG index generation embedding fields must be absent, or a non-blank string model with a positive integer dimension');

    const fractional = await store.ensure(WORKSPACE, { ...lexical, indexGeneration: 3.5 });
    expect(fractional.ok ? '' : fractional.error.message).toBe('Thai-RAG index generation lexical fields must be integers');
  });

  it('refuses a half-specified generation before writing it', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const halfPair = {
      providerSchemaVersion: 1,
      embeddingDimension: 768,
      chunkingVersion: 2,
      indexGeneration: 3,
      migrationGeneration: 1,
    } as unknown as ThaiRagIndexGeneration;

    // A write-path refusal: without it the manifest is written and every later get() returns
    // CONFLICT, which ensure() cannot repair because it reads first.
    expect(await store.ensure(WORKSPACE, halfPair))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const namespace = resolveThaiRagWorkspaceNamespace(dataRoot, WORKSPACE);
    if (!namespace.ok) throw new Error(namespace.error.message);
    await expect(access(namespace.value.manifest)).rejects.toThrow();
    expect((await store.get(WORKSPACE)).ok).toBe(true);

    // restore() must not overwrite a valid manifest with an unreadable one either.
    expect((await store.ensure(WORKSPACE, generation)).ok).toBe(true);
    expect(await store.restore(WORKSPACE, halfPair))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const after = await store.get(WORKSPACE);
    expect(after.ok).toBe(true);
    if (!after.ok || after.value === null) return;
    expect(after.value.generation).toEqual(generation);
  });

  it('refuses a non-boolean vectorsNeedRebuild on disk', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const ensured = await store.ensure(WORKSPACE, generation);
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    for (const broken of ['true', null]) {
      await writeFile(ensured.value.namespace.manifest, JSON.stringify({
        workspaceId: WORKSPACE,
        lifecycle: 'active',
        generation,
        reindexRequired: false,
        vectorsNeedRebuild: broken,
        purgeEligible: false,
        temporary: false,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      }), 'utf8');
      expect(await store.get(WORKSPACE)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    }
  });

  it('reads a pre-slice-24 manifest without vectorsNeedRebuild as not recorded', async () => {
    const dataRoot = await root();
    const store = new ThaiRagWorkspaceManifestStore(dataRoot);
    const ensured = await store.ensure(WORKSPACE, generation);
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    const legacy = {
      workspaceId: WORKSPACE,
      lifecycle: 'active',
      generation,
      reindexRequired: false,
      purgeEligible: false,
      temporary: false,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    await writeFile(ensured.value.namespace.manifest, JSON.stringify(legacy), 'utf8');
    const read = await store.get(WORKSPACE);
    expect(read.ok).toBe(true);
    if (!read.ok || read.value === null) return;
    expect(read.value.vectorsNeedRebuild).toBe(false);
  });

  it('splits a generation change into its two channels', () => {
    expect(classifyGenerationDrift(generation, generation))
      .toEqual({ lexicalReindexRequired: false, vectorRebuildRequired: false });
    expect(classifyGenerationDrift(generation, { ...generation, embeddingDimension: 1024 }))
      .toEqual({ lexicalReindexRequired: false, vectorRebuildRequired: true });
    expect(classifyGenerationDrift(generation, { ...generation, chunkingVersion: 3 }))
      .toEqual({ lexicalReindexRequired: true, vectorRebuildRequired: false });
    // Every lexical field owns freshness: dropping any comparison would serve an old FTS5 index.
    expect(classifyGenerationDrift(generation, { ...generation, indexGeneration: 4 }))
      .toEqual({ lexicalReindexRequired: true, vectorRebuildRequired: false });
    expect(classifyGenerationDrift(generation, { ...generation, providerSchemaVersion: 2 }))
      .toEqual({ lexicalReindexRequired: true, vectorRebuildRequired: false });
    expect(classifyGenerationDrift(generation, { ...generation, migrationGeneration: 2 }))
      .toEqual({ lexicalReindexRequired: true, vectorRebuildRequired: false });
    expect(classifyGenerationDrift(generation, {
      providerSchemaVersion: 1,
      chunkingVersion: 2,
      indexGeneration: 3,
      migrationGeneration: 1,
    })).toEqual({ lexicalReindexRequired: false, vectorRebuildRequired: true });
  });
});
