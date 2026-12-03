import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { MAX_EVIDENCE_FILES } from './structural-evidence.js';
import { runPinnedStructuralQuery } from './structural-pin.js';
import {
  structuralGenerationId,
  type ReadStructuralEvidenceInput,
  type SourceStructuralRecord,
  type StructuralGeneration,
  type StructuralRecordStore,
} from './structural-record-store.js';
import type { StructuralReferenceHolder, StructuralReferenceRegistry } from './structural-retention.js';

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

const generationId = structuralGenerationId(identity);

const holder: StructuralReferenceHolder = { kind: 'capability', id: 'code-intelligence' };

const generation: StructuralGeneration = {
  identity,
  generationId,
  schemaVersion: 1,
  writtenAt: '2026-11-28T00:00:00.000Z',
  fileCount: 1,
};

function record(path: string): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: `sha256:${'2'.repeat(64)}`,
    language: 'typescript',
    symbols: [],
    imports: [],
    calls: [],
  };
}

function fakeStore(
  records: readonly SourceStructuralRecord[],
  options: { readonly missing?: boolean } = {},
): { store: StructuralRecordStore; reads: ReadStructuralEvidenceInput[] } {
  const reads: ReadStructuralEvidenceInput[] = [];
  const ordered = [...records].sort((left, right) => (left.path < right.path ? -1 : 1));
  const store: StructuralRecordStore = {
    async writeGeneration() {
      return err(appError('INVALID_INPUT', 'unused'));
    },
    async readEvidence(input) {
      reads.push(input);
      if (options.missing === true) {
        return err(appError('INVALID_INPUT', 'no stored structural generation for this identity'));
      }
      if (input.paths !== undefined) {
        const wanted = new Set(input.paths);
        return ok({ generation, records: ordered.filter((entry) => wanted.has(entry.path)) });
      }
      return ok({ generation, records: ordered.slice(0, input.limit ?? 0) });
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

interface AcquireInput {
  readonly repositoryId: string;
  readonly generationId: string;
  readonly holder: StructuralReferenceHolder;
}

type ReleaseInput = AcquireInput;

/**
 * Counts pins per `(generation, holder)`, like the table's primary key, so two readers of one
 * holder share a count instead of a row.
 */
function fakeRegistry(options: {
  readonly acquire?: (input: AcquireInput) => Result<{ readonly pins: number }>;
  readonly release?: (input: ReleaseInput) => Result<{ readonly pins: number }>;
} = {}): {
  registry: StructuralReferenceRegistry;
  isReferenced(generationId: string): boolean;
  acquireCalls: AcquireInput[];
  releaseCalls: ReleaseInput[];
  log: string[];
} {
  const counts = new Map<string, number>();
  const acquireCalls: AcquireInput[] = [];
  const releaseCalls: ReleaseInput[] = [];
  const log: string[] = [];
  const key = (input: AcquireInput): string =>
    `${input.generationId}\u0000${input.holder.kind}\u0000${input.holder.id}`;

  const registry: StructuralReferenceRegistry = {
    async acquire(input) {
      acquireCalls.push(input);
      log.push('acquire');
      if (options.acquire !== undefined) return options.acquire(input);
      const next = (counts.get(key(input)) ?? 0) + 1;
      counts.set(key(input), next);
      return ok({ pins: next });
    },
    async release(input) {
      releaseCalls.push(input);
      log.push('release');
      if (options.release !== undefined) return options.release(input);
      const current = counts.get(key(input)) ?? 0;
      if (current <= 1) {
        counts.delete(key(input));
        return ok({ pins: 0 });
      }
      counts.set(key(input), current - 1);
      return ok({ pins: current - 1 });
    },
  };

  return {
    registry,
    isReferenced: (id): boolean => [...counts.keys()].some((entry) => entry.startsWith(`${id}\u0000`)),
    acquireCalls,
    releaseCalls,
    log,
  };
}

describe('runPinnedStructuralQuery', () => {
  it('pins before reading, runs the projection inside the pin, and releases after', async () => {
    const { store, reads } = fakeStore([record('src/a.ts')]);
    const { registry, acquireCalls, releaseCalls, log } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async (evidence) => {
        log.push('run');
        return ok(evidence.generationId);
      },
    });

    expect(result).toEqual(ok(generationId));
    expect(log).toEqual(['acquire', 'run', 'release']);
    expect(reads).toHaveLength(1);
    // The pin is repository-scoped and id-derived, and it names the holder the capability composes.
    expect(acquireCalls).toEqual([{ repositoryId: identity.repository_id, generationId, holder }]);
    expect(releaseCalls).toEqual([{ repositoryId: identity.repository_id, generationId, holder }]);
  });

  it('answers isReferenced true during the projection and false after it', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, isReferenced } = fakeRegistry();

    let during: boolean | undefined;
    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => {
        during = isReferenced(generationId);
        return ok(true);
      },
    });

    expect(result).toEqual(ok(true));
    expect(during).toBe(true);
    expect(isReferenced(generationId)).toBe(false);
  });

  it('refuses an acquire from another repository without reading or releasing', async () => {
    const { store, reads } = fakeStore([record('src/a.ts')]);
    const { registry, releaseCalls } = fakeRegistry({
      acquire: async () => err(appError('INVALID_INPUT', `structural generation ${generationId} belongs to another repository`)),
    });

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(reads).toHaveLength(0);
    expect(releaseCalls).toHaveLength(0);
  });

  it('releases the pin when the projection answers a failure', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, releaseCalls, isReferenced } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => err(appError('INVALID_INPUT', 'bad query')),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(releaseCalls).toHaveLength(1);
    expect(isReferenced(generationId)).toBe(false);
  });

  it('releases the pin and reports an error when the projection throws', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, releaseCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => {
        throw new Error('boom');
      },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(releaseCalls).toHaveLength(1);
  });

  it('releases the pin and returns the store refusal when the read fails', async () => {
    const { store } = fakeStore([], { missing: true });
    const { registry, releaseCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(releaseCalls).toHaveLength(1);
  });

  it('reports a failed release instead of the successful answer, naming the leaked pin', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry } = fakeRegistry({
      release: async () => err(appError('INTERNAL_ERROR', 'disk gone')),
    });

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok('the answer'),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.error.message).toContain('may still be pinned');
    expect(result.error.message).toContain(generationId);
    expect(result.error.message).toContain(holder.id);
  });

  it('keeps both failures when the release and the query fail', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry } = fakeRegistry({
      release: async () => err(appError('INTERNAL_ERROR', 'disk gone')),
    });

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => err(appError('INVALID_INPUT', 'bad query')),
    });

    if (result.ok) throw new Error('expected a refusal');
    expect(result.error.message).toContain('may still be pinned');
    expect(result.error.message).toContain('bad query');
  });

  it('lets two overlapping reads share one holder without unpinning each other', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, isReferenced } = fakeRegistry();

    let started = (): void => {};
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish = (): void => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });

    const first = runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => {
        started();
        await gate;
        return ok(1);
      },
    });
    await startedPromise;

    // The second read runs and releases entirely while the first still holds its pin.
    const second = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok(2),
    });
    expect(second).toEqual(ok(2));
    expect(isReferenced(generationId)).toBe(true);

    finish();
    expect(await first).toEqual(ok(1));
    expect(isReferenced(generationId)).toBe(false);
  });

  it('refuses an acquire that throws, without reading', async () => {
    const { store, reads } = fakeStore([record('src/a.ts')]);
    const { registry } = fakeRegistry({
      acquire: async () => {
        throw new Error('registry gone');
      },
    });

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(reads).toHaveLength(0);
  });

  it('refuses an acquire answer that is not a Result, without reading', async () => {
    const { store, reads } = fakeStore([record('src/a.ts')]);
    const { registry } = fakeRegistry({
      acquire: async () => true as unknown as Result<{ readonly pins: number }>,
    });

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(reads).toHaveLength(0);
  });

  it('refuses a projection that answers something other than a Result, after releasing', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, releaseCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      run: async () => true as unknown as Result<boolean>,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(releaseCalls).toHaveLength(1);
  });

  it('refuses too many paths before taking a pin', async () => {
    const { store, reads } = fakeStore([record('src/a.ts')]);
    const { registry, acquireCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      paths: Array.from({ length: MAX_EVIDENCE_FILES + 1 }, (_, index) => `src/${index}.ts`),
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(acquireCalls).toHaveLength(0);
    expect(reads).toHaveLength(0);
  });

  it('forwards a bounded path filter to the read', async () => {
    const { store, reads } = fakeStore([record('src/a.ts'), record('src/b.ts')]);
    const { registry } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder,
      paths: ['src/b.ts'],
      run: async (evidence) => ok(evidence.records.map((entry) => entry.path)),
    });

    expect(result).toEqual(ok(['src/b.ts']));
    expect(reads).toEqual([{ identity, paths: ['src/b.ts'] }]);
  });

  it('refuses a malformed holder before any statement', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, acquireCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: registry,
      identity,
      holder: { kind: 'elsewhere' as StructuralReferenceHolder['kind'], id: 'x' },
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(acquireCalls).toHaveLength(0);
  });

  it('refuses a port that cannot release, before acquiring', async () => {
    const { store } = fakeStore([record('src/a.ts')]);
    const { registry, acquireCalls } = fakeRegistry();

    const result = await runPinnedStructuralQuery({
      store,
      references: { acquire: registry.acquire } as unknown as StructuralReferenceRegistry,
      identity,
      holder,
      run: async () => ok(true),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(acquireCalls).toHaveLength(0);
  });
});
