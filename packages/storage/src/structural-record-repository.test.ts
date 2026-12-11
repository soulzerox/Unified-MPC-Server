import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { ok, type Result } from '@unified-mpc/domain';
import {
  MAX_STORED_SKIPPED_PATHS,
  STRUCTURAL_RETENTION_SWEEP_LIMIT,
  deleteStructuralGeneration,
  planStructuralGenerationRetention,
  runPinnedStructuralQuery,
  structuralGenerationId,
  STRUCTURAL_RECORD_SCHEMA_VERSION,
  buildStructuralGeneration,
  type SourceStructuralRecord,
  type StructuralGeneration,
} from '@unified-mpc/code-intelligence';
import { SqliteDatabase } from './database.js';
import {
  MAX_READ_LIMIT,
  SqliteStructuralRecordStore,
  STRUCTURAL_REFERENCE_LOOKUP_SQL,
  STRUCTURAL_REFERENCE_RELEASE_DECREMENT_SQL,
  STRUCTURAL_REFERENCE_RELEASE_DELETE_SQL,
} from './structural-record-repository.js';
import { STRUCTURAL_RECORD_MIGRATION_SQL } from './migrations/structural-record-migration.js';
import { STRUCTURAL_GENERATION_RETENTION_INDEX_NAME } from './migrations/structural-generation-retention-index-migration.js';

const NOW = new Date('2026-11-28T10:00:00.000Z');

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

function record(overrides: Partial<SourceStructuralRecord> = {}): SourceStructuralRecord {
  return {
    path: 'src/a.ts',
    identity,
    fingerprint: `sha256:${'1'.repeat(64)}`,
    language: 'typescript',
    symbols: [{ name: 'a', kind: 'function', startLine: 1, endLine: 1, container: '', exported: true }],
    imports: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
    ...overrides,
  };
}

function store(): { database: SqliteDatabase; store: SqliteStructuralRecordStore } {
  const database = new SqliteDatabase(':memory:');
  return { database, store: new SqliteStructuralRecordStore(database, { now: (): Date => NOW }) };
}

/**
 * The generation row on its own: `paths: []` reads the row and no records.
 *
 * Most of this suite is about what the row says, and the row is also what refuses an identity
 * nobody indexed. The page has its own tests; this helper only keeps them from having to say so.
 */
async function readGeneration(
  records: SqliteStructuralRecordStore,
  who: CanonicalSourceIdentity,
): Promise<Result<StructuralGeneration>> {
  const slice = await records.readEvidence({ identity: who, paths: [] });
  if (!slice.ok) return slice;
  return ok(slice.value.generation);
}

describe('SqliteStructuralRecordStore', () => {
  it('round-trips a generation and reads it back by exact identity', async () => {
    const { database, store: records } = store();
    try {
      const records2 = [record({ path: 'src/b.ts', fingerprint: `sha256:${'2'.repeat(64)}` }), record()];
      const written = await records.writeGeneration({ identity, records: records2 });
      if (!written.ok) throw new Error(written.error.message);

      expect(written.value).toMatchObject({
        schemaVersion: STRUCTURAL_RECORD_SCHEMA_VERSION,
        fileCount: 2,
        writtenAt: NOW.toISOString(),
      });

      const slice = await records.readEvidence({ identity, limit: 10 });
      if (!slice.ok) throw new Error(slice.error.message);
      // One call answers both halves, and they belong to the same row: that is the slice.
      expect(slice.value.generation).toMatchObject({
        generationId: written.value.generationId,
        fileCount: 2,
        writtenAt: NOW.toISOString(),
      });
      expect(slice.value.records).toEqual([record(), records2[0]]);
    } finally {
      database.close();
    }
  });

  it('answers generation presence by identity without reading a page', async () => {
    const { database, store: records } = store();
    try {
      expect(await records.hasGeneration({ identity })).toEqual(ok(false));

      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      expect(await records.hasGeneration({ identity })).toEqual(ok(true));
      // A different identity is a miss even when the repository matches: presence is per generation.
      expect(await records.hasGeneration({ identity: { ...identity, commit_sha: 'c'.repeat(40) } })).toEqual(ok(false));
      expect(await records.hasGeneration({ identity: { ...identity, repository_id: '' } })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
    } finally {
      database.close();
    }

    const closed = store();
    closed.database.close();
    expect(await closed.store.hasGeneration({ identity })).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('answers presence for a generation older than any page the list would return', async () => {
    // Design guarantee 2: presence must be identity-addressed, not an inference from a bounded list.
    const database = new SqliteDatabase(':memory:');
    let tick = 0;
    const records = new SqliteStructuralRecordStore(database, {
      now: (): Date => new Date(NOW.getTime() + tick++ * 1_000),
    });
    try {
      const commits = ['1', '2', '3', '4', '5'].map((digit) => digit.repeat(40));
      for (const commit_sha of commits) {
        const target = { ...identity, commit_sha };
        const written = await records.writeGeneration({ identity: target, records: [record({ identity: target })] });
        if (!written.ok) throw new Error(written.error.message);
      }

      const page = await records.listGenerations({ repositoryId: identity.repository_id, limit: 1 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value).toHaveLength(1);
      // The page holds only the newest write, so the excluded generations are genuinely older.
      expect(page.value[0]!.generationId).toBe(structuralGenerationId({ ...identity, commit_sha: commits.at(-1)! }));
      const listed = new Set(page.value.map((generation) => generation.generationId));
      const hidden = commits
        .map((commit_sha) => ({ commit_sha, id: structuralGenerationId({ ...identity, commit_sha }) }))
        .filter((entry) => !listed.has(entry.id));
      expect(hidden.length).toBeGreaterThan(0);
      for (const entry of hidden) {
        expect(await records.hasGeneration({ identity: { ...identity, commit_sha: entry.commit_sha } })).toEqual(ok(true));
      }
    } finally {
      database.close();
    }
  });

  it('stores the skipped half so a reader can tell full coverage from a language it cannot read', async () => {
    const { database, store: records } = store();
    try {
      // Deliberately not in code-unit order: the store sorts, so the stored list does not
      // inherit whatever order discovery happened to emit.
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['docs/guide.md', 'LICENSE'],
      });
      if (!written.ok) throw new Error(written.error.message);
      expect(written.value).toMatchObject({ skippedPaths: ['LICENSE', 'docs/guide.md'], skippedTruncated: false });

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value).toMatchObject({ skippedPaths: ['LICENSE', 'docs/guide.md'], skippedTruncated: false });
    } finally {
      database.close();
    }
  });

  it('keeps "not reported" distinct from "nothing was skipped"', async () => {
    const { database, store: records } = store();
    try {
      const silent = await records.writeGeneration({ identity, records: [record()] });
      if (!silent.ok) throw new Error(silent.error.message);
      expect(silent.value.skippedPaths).toBeUndefined();

      const silentRead = await readGeneration(records, identity);
      if (!silentRead.ok) throw new Error(silentRead.error.message);
      expect(silentRead.value?.skippedPaths).toBeUndefined();

      const emptyIdentity = { ...identity, ref: 'refs/heads/empty' };
      const covered = await records.writeGeneration({ identity: emptyIdentity, records: [record({ identity: emptyIdentity })], skippedPaths: [] });
      if (!covered.ok) throw new Error(covered.error.message);
      const coveredRead = await readGeneration(records, emptyIdentity);
      if (!coveredRead.ok) throw new Error(coveredRead.error.message);
      expect(coveredRead.value).toMatchObject({ skippedPaths: [], skippedTruncated: false });
    } finally {
      database.close();
    }
  });

  it('stores why each skipped path was skipped and reads it back', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['LICENSE', 'src/generated.ts'],
        skippedReasons: { 'src/generated.ts': 'oversize', LICENSE: 'unsupported-extension' },
      });
      if (!written.ok) throw new Error(written.error.message);
      expect(written.value.skippedReasons).toEqual({
        LICENSE: 'unsupported-extension',
        'src/generated.ts': 'oversize',
      });

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedReasons).toEqual({
        LICENSE: 'unsupported-extension',
        'src/generated.ts': 'oversize',
      });
    } finally {
      database.close();
    }
  });

  it('stores a secret-bearing skip reason and reads it back', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['src/seeded.ts'],
        skippedReasons: { 'src/seeded.ts': 'secret-bearing' },
      });
      if (!written.ok) throw new Error(written.error.message);

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedReasons).toEqual({ 'src/seeded.ts': 'secret-bearing' });
    } finally {
      database.close();
    }
  });

  it('stamps the secret policy fingerprint on write and reads it back (#137)', async () => {
    const { database, store: records } = store();
    try {
      const fingerprint = `sha256:${'d'.repeat(64)}`;
      const written = await records.writeGeneration({ identity, records: [record()], secretPolicyFingerprint: fingerprint });
      if (!written.ok) throw new Error(written.error.message);
      expect(written.value.secretPolicyFingerprint).toBe(fingerprint);

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.secretPolicyFingerprint).toBe(fingerprint);

      const refused = await records.writeGeneration({
        identity: { ...identity, commit_sha: 'e'.repeat(40) },
        records: [record({ identity: { ...identity, commit_sha: 'e'.repeat(40) } })],
        secretPolicyFingerprint: 'not-a-fingerprint',
      });
      expect(refused.ok).toBe(false);
    } finally {
      database.close();
    }
  });

  it('keeps a recorded empty reason map distinct from not recorded', async () => {
    const { database, store: records } = store();
    try {
      const recorded = await records.writeGeneration({ identity, records: [record()], skippedPaths: ['LICENSE'], skippedReasons: {} });
      if (!recorded.ok) throw new Error(recorded.error.message);
      expect(recorded.value.skippedReasons).toEqual({});

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedReasons).toEqual({});

      const silentIdentity = { ...identity, ref: 'refs/heads/silent' };
      const silent = await records.writeGeneration({ identity: silentIdentity, records: [record({ identity: silentIdentity })] });
      if (!silent.ok) throw new Error(silent.error.message);
      const silentRead = await readGeneration(records, silentIdentity);
      if (!silentRead.ok) throw new Error(silentRead.error.message);
      expect(silentRead.value?.skippedReasons).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it('truncates a skip list that carries a reason on every path instead of refusing the write', async () => {
    const { database, store: records } = store();
    try {
      // One reason per path, past the cap: the stored list truncates, so the reasons must
      // truncate with it rather than failing the whole generation.
      const skippedPaths = Array.from({ length: MAX_STORED_SKIPPED_PATHS + 1 }, (_, index) => `docs/${index}.md`);
      const skippedReasons = Object.fromEntries(skippedPaths.map((path) => [path, 'unsupported-extension' as const]));
      const written = await records.writeGeneration({ identity, records: [record()], skippedPaths, skippedReasons });
      if (!written.ok) throw new Error(written.error.message);
      expect(written.value.skippedTruncated).toBe(true);
      expect(Object.keys(written.value.skippedReasons ?? {})).toHaveLength(MAX_STORED_SKIPPED_PATHS);
    } finally {
      database.close();
    }
  });

  it('refuses reasons with no skip list to explain', async () => {
    const { database, store: records } = store();
    try {
      // The reader refuses a row that stores reasons without a skipped-path list, so accepting
      // this write would create an immutable generation nobody could ever read.
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedReasons: {},
      });
      expect(written).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      if (written.ok) throw new Error('unreachable');
      expect(written.error.message).toContain('skipped-path list');
    } finally {
      database.close();
    }
  });

  it('refuses a reason for a path the same write does not skip', async () => {
    const { database, store: records } = store();
    try {
      // The generation is immutable, so a reason that explains nothing is a contradiction,
      // not a detail to drop silently.
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['LICENSE'],
        skippedReasons: { 'src/indexed.ts': 'oversize' },
      });
      expect(written).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      if (written.ok) throw new Error('unreachable');
      expect(written.error.message).toContain('src/indexed.ts');
    } finally {
      database.close();
    }
  });

  it('refuses a skip reason this build does not understand', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['LICENSE'],
        // Cast: the point is a caller outside the type system handing over free text.
        skippedReasons: { LICENSE: 'because I said so' } as unknown as Record<string, 'oversize'>,
      });
      expect(written).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      if (written.ok) throw new Error('unreachable');
      expect(written.error.message).toContain('unsupported-extension, oversize');
    } finally {
      database.close();
    }
  });

  it('drops the reason of a path the stored list truncated away', async () => {
    const { database, store: records } = store();
    try {
      // `docs/…` sorts before `zzz.md`, so the cap drops the last path; the reason for the
      // dropped path must not outlive the path it explains.
      const skippedPaths = [...Array.from({ length: MAX_STORED_SKIPPED_PATHS }, (_, index) => `docs/${index}.md`), 'zzz.md'];
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths,
        skippedReasons: { 'zzz.md': 'unsupported-extension' },
      });
      if (!written.ok) throw new Error(written.error.message);
      expect(written.value.skippedTruncated).toBe(true);
      expect(written.value.skippedPaths).not.toContain('zzz.md');
      // The map was recorded, so it stays recorded: only the entry whose path was dropped is
      // gone, and `{}` still means "recorded, no reason this build can name".
      expect(written.value.skippedReasons).toEqual({});
    } finally {
      database.close();
    }
  });

  it('bounds the stored skipped list and says it is truncated', async () => {
    const { database, store: records } = store();
    try {
      const skippedPaths = Array.from({ length: MAX_STORED_SKIPPED_PATHS + 1 }, (_, index) => `docs/${index}.md`);
      const written = await records.writeGeneration({ identity, records: [record()], skippedPaths });
      if (!written.ok) throw new Error(written.error.message);
      // The kept prefix is the code-unit-first slice, so truncation does not depend on
      // discovery order. Code-unit order is not numeric: `docs/999.md` sorts last, so it
      // is the one dropped.
      const ordered = [...skippedPaths].sort();
      const kept = ordered.slice(0, MAX_STORED_SKIPPED_PATHS);
      const dropped = ordered[ordered.length - 1];
      expect(written.value.skippedPaths).toEqual(kept);
      expect(written.value.skippedPaths).not.toContain(dropped);
      expect(written.value.skippedTruncated).toBe(true);

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedPaths).toEqual(kept);
      expect(read.value?.skippedTruncated).toBe(true);
    } finally {
      database.close();
    }
  });

  it('refuses a skipped path that is absolute, duplicated or also indexed', async () => {
    const { database, store: records } = store();
    try {
      const absolute = await records.writeGeneration({ identity, records: [record()], skippedPaths: ['/etc/passwd'] });
      expect(absolute).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const duplicate = await records.writeGeneration({ identity, records: [record()], skippedPaths: ['a.md', 'a.md'] });
      expect(duplicate).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const both = await records.writeGeneration({ identity, records: [record()], skippedPaths: ['src/a.ts'] });
      expect(both).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('refuses a skipped report that is not a list of strings', async () => {
    const { database, store: records } = store();
    try {
      // A bare string is iterable, so an unguarded store would write one path per character
      // into a generation that can never be rewritten. `ABCDEFG` is the case that proves it:
      // no `.` or `/`, and no repeated character, so every character passes
      // `validateRecordPath` *and* the duplicate check, and the write would succeed as seven
      // one-character entries. `notes.md` would not prove it (`.` is refused) and `LICENSE`
      // would not either (the second `E` is refused as a duplicate).
      const bare = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: 'ABCDEFG' as unknown as readonly string[],
      });
      expect(bare).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const nonString = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: [42 as unknown as string],
      });
      expect(nonString).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const read = await records.readEvidence({ identity, paths: [] });
      // Nothing was written, so the row is missing and the read refuses rather than answering
      // an empty generation: "not indexed" and "indexed to nothing" must not look alike.
      expect(read).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('refuses a stored skipped report it cannot read instead of repairing it', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()], skippedPaths: ['LICENSE'] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const setStored = (value: string): void => {
        database.connection
          .prepare('UPDATE structural_record_generations SET skipped_paths = ? WHERE generation_id = ?')
          .run(value, generationId);
      };

      setStored('not json');
      expect(await readGeneration(records, identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      setStored('"LICENSE"');
      expect(await readGeneration(records, identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      setStored('[1,2]');
      expect(await readGeneration(records, identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const aboveCap = JSON.stringify(Array.from({ length: MAX_STORED_SKIPPED_PATHS + 1 }, (_, index) => `docs/${index}.md`));
      setStored(aboveCap);
      expect(await readGeneration(records, identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      // A row written before the write path sorted still reads back in the documented order.
      setStored('["b.md","a.md"]');
      const legacy = await readGeneration(records, identity);
      if (!legacy.ok) throw new Error(legacy.error.message);
      expect(legacy.value?.skippedPaths).toEqual(['a.md', 'b.md']);
    } finally {
      database.close();
    }
  });

  it('refuses a stored skip-reason report it cannot read instead of repairing it', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['LICENSE'],
        skippedReasons: { LICENSE: 'unsupported-extension' },
      });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const setReasons = (value: string | null): void => {
        database.connection
          .prepare('UPDATE structural_record_generations SET skipped_reasons = ? WHERE generation_id = ?')
          .run(value, generationId);
      };
      const expectRefused = async (): Promise<string> => {
        const read = await readGeneration(records, identity);
        expect(read).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
        if (read.ok) throw new Error('unreachable');
        return read.error.message;
      };

      setReasons('not json');
      expect(await expectRefused()).toContain('not JSON');

      setReasons('["LICENSE"]');
      expect(await expectRefused()).toContain('not an object keyed by path');

      // Not an array, so only the "is an object" half refuses these: without it
      // `Object.entries(42)` is empty and the reader would answer `{}` for a malformed row.
      for (const scalar of ['42', 'true', 'null']) {
        setReasons(scalar);
        expect(await expectRefused()).toContain('not an object keyed by path');
      }

      // A reason for a path the same row does not list as skipped is a contradiction: the row
      // is immutable, so a reader that trimmed it would answer from evidence nobody wrote.
      setReasons('{"src/a.ts":"oversize"}');
      expect(await expectRefused()).toContain('which it does not list as skipped');

      setReasons('{"LICENSE":"because I said so"}');
      expect(await expectRefused()).toContain('this build does not understand');

      // A row written before the write path refused this pairing: reasons with no list.
      database.connection
        .prepare('UPDATE structural_record_generations SET skipped_paths = NULL WHERE generation_id = ?')
        .run(generationId);
      expect(await expectRefused()).toContain('without a skipped-path list');

      // A row written before the read path sorted still reads back in the documented order.
      database.connection
        .prepare('UPDATE structural_record_generations SET skipped_paths = ? WHERE generation_id = ?')
        .run(JSON.stringify(['b.md', 'a.md']), generationId);
      setReasons('{"b.md":"oversize","a.md":"unsupported-extension"}');
      const legacy = await readGeneration(records, identity);
      if (!legacy.ok) throw new Error(legacy.error.message);
      expect(Object.keys(legacy.value?.skippedReasons ?? {})).toEqual(['a.md', 'b.md']);
    } finally {
      database.close();
    }
  });

  it('keeps a stored reason for a path literally named __proto__', async () => {
    const { database, store: records } = store();
    try {
      // `JSON.parse` gives `__proto__` an own data property, and rebuilding with
      // `Object.fromEntries` keeps it one; assignment on a plain object would drop it.
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['__proto__'],
        skippedReasons: { ['__proto__']: 'unsupported-extension' },
      });
      if (!written.ok) throw new Error(written.error.message);
      expect(Object.keys(written.value.skippedReasons ?? {})).toEqual(['__proto__']);

      const read = await readGeneration(records, identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(Object.keys(read.value?.skippedReasons ?? {})).toEqual(['__proto__']);
    } finally {
      database.close();
    }
  });

  it('lists a repository newest first and never another repository\'s generations', async () => {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW;
    const records = new SqliteStructuralRecordStore(database, { now: (): Date => clock });
    try {
      const older = { ...identity, ref: 'refs/heads/older' };
      const newer = { ...identity, ref: 'refs/heads/newer' };
      const foreign = { ...identity, repository_id: 'other-repo' };
      for (const entry of [older, newer, foreign]) {
        const written = await records.writeGeneration({ identity: entry, records: [record({ identity: entry })] });
        if (!written.ok) throw new Error(written.error.message);
        clock = new Date(clock.getTime() + 1_000);
      }

      const listed = await records.listGenerations({ repositoryId: 'repo', limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.map((entry) => entry.identity.ref)).toEqual(['refs/heads/newer', 'refs/heads/older']);
      expect(listed.value.every((entry) => entry.identity.repository_id === 'repo')).toBe(true);

      const bounded = await records.listGenerations({ repositoryId: 'repo', limit: 1 });
      if (!bounded.ok) throw new Error(bounded.error.message);
      expect(bounded.value.map((entry) => entry.identity.ref)).toEqual(['refs/heads/newer']);
    } finally {
      database.close();
    }
  });

  it('breaks a same-instant tie by generation id so the order is deterministic', async () => {
    const { database, store: records } = store();
    try {
      // Migration 053 indexes `(repository_id, written_at DESC, generation_id DESC)`, and a
      // scan over that index returns the right order on its own. Drop it so the ORDER BY
      // clause is what the assertion actually tests.
      const indexRows = database.connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .all(STRUCTURAL_GENERATION_RETENTION_INDEX_NAME);
      // If migration 053 stopped creating this index, the drop below would silently no-op and
      // the index would not be supplying the order either — but the assertion would pass for
      // the wrong reason the moment someone adds an index that does.
      expect(indexRows).toHaveLength(1);
      database.connection.exec(`DROP INDEX ${STRUCTURAL_GENERATION_RETENTION_INDEX_NAME}`);
      const first = { ...identity, ref: 'refs/heads/a' };
      const second = { ...identity, ref: 'refs/heads/b' };
      const byId = new Map([
        [structuralGenerationId(first), first],
        [structuralGenerationId(second), second],
      ]);
      // Insert in *ascending* id order, so rowid order and the expected descending order
      // disagree: a missing `generation_id DESC` would return the reverse of what is asserted.
      const ascending = [...byId.keys()].sort();
      for (const generationId of ascending) {
        const entry = byId.get(generationId);
        if (entry === undefined) throw new Error('missing identity');
        const written = await records.writeGeneration({ identity: entry, records: [record({ identity: entry })] });
        if (!written.ok) throw new Error(written.error.message);
      }

      const listed = await records.listGenerations({ repositoryId: 'repo', limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.map((entry) => entry.generationId)).toEqual([...ascending].reverse());
    } finally {
      database.close();
    }
  });

  it('refuses to list with a bad limit or no repository, and refuses an unreadable row instead of skipping it', async () => {
    const { database, store: records } = store();
    try {
      expect(await records.listGenerations({ repositoryId: 'repo', limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await records.listGenerations({ repositoryId: '', limit: 10 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      database.connection
        .prepare('UPDATE structural_record_generations SET schema_version = ? WHERE generation_id = ?')
        .run(STRUCTURAL_RECORD_SCHEMA_VERSION + 1, written.value.generationId);

      // Skipping it would leave the row in storage forever, invisible to any retention plan.
      expect(await records.listGenerations({ repositoryId: 'repo', limit: 10 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('does not resolve a neighbouring identity as the stored generation', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      const other = await records.readEvidence({ identity: { ...identity, commit_sha: 'c'.repeat(40) }, paths: [] });
      expect(other).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('refuses a second write of the same identity and leaves the first intact', async () => {
    const { database, store: records } = store();
    try {
      const first = await records.writeGeneration({ identity, records: [record()] });
      if (!first.ok) throw new Error(first.error.message);

      const second = await records.writeGeneration({
        identity,
        records: [record({ fingerprint: `sha256:${'9'.repeat(64)}` })],
      });
      expect(second).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const page = await records.readEvidence({ identity, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value.records).toEqual([record()]);
    } finally {
      database.close();
    }
  });

  it('refuses a record carrying a different identity than the write', async () => {
    const { database, store: records } = store();
    try {
      const result = await records.writeGeneration({
        identity,
        records: [record({ identity: { ...identity, ref: 'refs/heads/other' } })],
      });
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('refuses duplicate paths, a malformed fingerprint and an absolute path', async () => {
    const { database, store: records } = store();
    try {
      const duplicate = await records.writeGeneration({ identity, records: [record(), record()] });
      expect(duplicate).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const badFingerprint = await records.writeGeneration({ identity, records: [record({ fingerprint: 'sha256:abc' })] });
      expect(badFingerprint).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const absolute = await records.writeGeneration({ identity, records: [record({ path: '/etc/passwd' })] });
      expect(absolute).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      // A path that is relative but still escapes, or that is not canonical, is
      // refused here rather than stored in an immutable generation.
      for (const escaping of ['../x.ts', 'src/../../x.ts', 'a/./b.ts', 'a//b.ts', '..foo.ts/../x.ts']) {
        const refused = await records.writeGeneration({ identity, records: [record({ path: escaping })] });
        expect(refused, escaping).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }

      // `..foo.ts` is a legal name, not an escape.
      const dotted = await records.writeGeneration({ identity, records: [record({ path: '..foo.ts' })] });
      if (!dotted.ok) throw new Error(dotted.error.message);
    } finally {
      database.close();
    }
  });

  it('filters by path, and a limited page never passes off a prefix as the whole generation', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [
          record({ path: 'a.ts', fingerprint: `sha256:${'1'.repeat(64)}` }),
          record({ path: 'b.ts', fingerprint: `sha256:${'2'.repeat(64)}` }),
          record({ path: 'c.ts', fingerprint: `sha256:${'3'.repeat(64)}` }),
        ],
      });
      if (!written.ok) throw new Error(written.error.message);

      const filtered = await records.readEvidence({ identity, paths: ['a.ts', 'c.ts'] });
      if (!filtered.ok) throw new Error(filtered.error.message);
      expect(filtered.value.records.map((entry) => entry.path)).toEqual(['a.ts', 'c.ts']);
      // The fingerprint travels with the record: there is no payload-less route to ask for it
      // separately, and a caller fencing paths must see the same hashes the evidence carries.
      expect(filtered.value.records.map((entry) => entry.fingerprint)).toEqual([
        `sha256:${'1'.repeat(64)}`,
        `sha256:${'3'.repeat(64)}`,
      ]);
      // `limit` is not consulted for a path read: the caller already bounded the question.
      const ignoredLimit = await records.readEvidence({ identity, paths: ['a.ts', 'c.ts'], limit: 1 });
      if (!ignoredLimit.ok) throw new Error(ignoredLimit.error.message);
      expect(ignoredLimit.value.records.map((entry) => entry.path)).toEqual(['a.ts', 'c.ts']);

      const unbounded = await records.readEvidence({ identity, limit: 0 });
      expect(unbounded).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('answers a page that ends the generation and refuses one with a row past it', async () => {
    const { database, store: records } = store();
    try {
      const empty = await records.writeGeneration({ identity, records: [] });
      expect(empty).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      // Nothing was written, so the identity is still free for the real extraction.
      const real = await records.writeGeneration({ identity, records: [record()] });
      if (!real.ok) throw new Error(real.error.message);

      const next = { ...identity, commit_sha: 'd'.repeat(40) };
      const one = await records.writeGeneration({
        identity: next,
        records: [
          record({ path: 'c.ts', identity: next }),
          record({ path: 'a.ts', identity: next }),
          record({ path: 'b.ts', identity: next }),
        ],
      });
      if (!one.ok) throw new Error(one.error.message);

      // A full page with a row past it is a refusal, not a truncation: the caller cannot tell
      // a prefix from the whole answer, and a short answer must not be able to claim it is whole.
      const prefix = await records.readEvidence({ identity: next, limit: 2 });
      expect(prefix).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      if (!prefix.ok) expect(prefix.error.message).toContain('holds more than 2 files');

      // Exactly the ceiling with nothing past it answers, in path order.
      const whole = await records.readEvidence({ identity: next, limit: 3 });
      if (!whole.ok) throw new Error(whole.error.message);
      expect(whole.value.records.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);

      const tooManyPaths = await records.readEvidence({
        identity: next,
        paths: Array.from({ length: 2_001 }, (_, index) => `p${index}.ts`),
      });
      expect(tooManyPaths).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('ends the read snapshot even when the read returns an error', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      // The existence check passes and the payload parse fails, so the read returns from
      // inside the snapshot; a close that only ran on the success path would strand the
      // connection in BEGIN DEFERRED and every later write would fail as a nested one.
      //
      // What this does not pin: that the check and the row read share one snapshot. Nothing
      // here writes between the two statements, so this exercises the close, not the
      // isolation; pinning that needs a second process on the same file plus a hook between
      // them.
      database.connection
        .prepare('UPDATE structural_records SET payload = ? WHERE generation_id = ?')
        .run('not json', written.value.generationId);

      const broken = await records.readEvidence({ identity, limit: 10 });
      expect(broken).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
      // A second read on the same connection: a snapshot left open would fail as a nested one.
      expect((await records.readEvidence({ identity, limit: 10 })).ok).toBe(false);

      const nextIdentity = { ...identity, commit_sha: 'c'.repeat(40) };
      const second = await records.writeGeneration({ identity: nextIdentity, records: [record({ identity: nextIdentity })] });
      if (!second.ok) throw new Error(second.error.message);
      expect(second.value.fileCount).toBe(1);
    } finally {
      database.close();
    }
  });

  it('fails closed on an unknown identity, an empty filter, a bad filter path and an out-of-range limit', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const unknown = await records.readEvidence({ identity: { ...identity, ref: 'refs/heads/nope' }, limit: 10 });
      expect(unknown).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      // `paths: []` must not reach SQL as `IN ()`, and it still has to read the row: that row
      // is what the coverage comes from and what refuses an identity nobody indexed.
      const empty = await records.readEvidence({ identity, paths: [] });
      if (!empty.ok) throw new Error(empty.error.message);
      expect(empty.value.records).toEqual([]);
      expect(empty.value.generation.generationId).toBe(generationId);

      for (const bad of [
        { limit: 2_001 },
        { limit: 1.5 },
        { limit: Number.NaN },
        { paths: ['../x.ts'] },
        { paths: ['a/./b.ts'] },
      ]) {
        const refused = await records.readEvidence({ identity, ...bad });
        expect(refused, JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
    } finally {
      database.close();
    }
  });

  it('refuses to read records written under a schema version this build does not know', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      database.connection
        .prepare('UPDATE structural_record_generations SET schema_version = ? WHERE generation_id = ?')
        .run(STRUCTURAL_RECORD_SCHEMA_VERSION + 1, written.value.generationId);

      const read = await records.readEvidence({ identity, limit: 10 });
      expect(read).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      const generation = await readGeneration(records, identity);
      expect(generation).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('accepts a POSIX filename containing a literal backslash, which the extractor can produce', async () => {
    const { database, store: records } = store();
    try {
      // On Linux `path.sep` is `/`, so `toPosix` leaves `a\b.ts` untouched: it is
      // one repo-relative segment, not a Windows separator.
      const written = await records.writeGeneration({ identity, records: [record({ path: 'a\\b.ts' })] });
      if (!written.ok) throw new Error(written.error.message);

      const page = await records.readEvidence({ identity, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value.records.map((entry) => entry.path)).toEqual(['a\\b.ts']);
    } finally {
      database.close();
    }
  });

  it('keeps a parse error on the record instead of dropping it', async () => {
    const { database, store: records } = store();
    try {
      const broken = record({ path: 'broken.ts', parseError: 'line 1: } expected.' });
      const written = await records.writeGeneration({ identity, records: [broken] });
      if (!written.ok) throw new Error(written.error.message);

      const page = await records.readEvidence({ identity, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value.records).toEqual([broken]);
    } finally {
      database.close();
    }
  });

  it('applies the migration twice without error', () => {
    const database = new SqliteDatabase(':memory:');
    try {
      expect(() => database.connection.exec(STRUCTURAL_RECORD_MIGRATION_SQL)).not.toThrow();
    } finally {
      database.close();
    }
  });
});

  it('deletes a generation and its records, and lets the identity be written again', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const deleted = await records.deleteGeneration({ repositoryId: identity.repository_id, generationId });
      expect(deleted).toEqual({ ok: true, value: { deleted: true } });

      // `ON DELETE CASCADE` is the mechanism: the records go with the row, so the single
      // identity-addressed read refuses as "nothing indexed" rather than answering an empty
      // generation, and it cannot answer rows without a row to belong to.
      expect(await readGeneration(records, identity)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });

      // A deleted identity is writable again: the duplicate-write refusal is about a stored row,
      // and the id is derived from the identity, so the same generation id comes back.
      const again = await records.writeGeneration({ identity, records: [record()] });
      if (!again.ok) throw new Error(again.error.message);
      expect(again.value.generationId).toBe(generationId);
    } finally {
      database.close();
    }
  });

  it('answers each read from one extraction, and the id cannot say the extraction changed', async () => {
    const { database, store: records } = store();
    try {
      const firstWrite = await records.writeGeneration({ identity, records: [record()] });
      if (!firstWrite.ok) throw new Error(firstWrite.error.message);
      const first = await records.readEvidence({ identity, limit: 10 });
      if (!first.ok) throw new Error(first.error.message);

      // Two calls, so nothing joins them: the snapshot is per call, and these reads really are
      // two extractions. What this pins is that the replacement answers under the same id.
      expect(await records.deleteGeneration({ repositoryId: identity.repository_id, generationId: firstWrite.value.generationId }))
        .toEqual({ ok: true, value: { deleted: true } });
      const replacement = record({ fingerprint: `sha256:${'7'.repeat(64)}` });
      const secondWrite = await records.writeGeneration({ identity, records: [replacement] });
      if (!secondWrite.ok) throw new Error(secondWrite.error.message);

      const second = await records.readEvidence({ identity, limit: 10 });
      if (!second.ok) throw new Error(second.error.message);

      expect(first.value.records).toEqual([record()]);
      expect(second.value.records).toEqual([replacement]);
      // Identity-derived, so the replacement answers under the same id: a caller that needs to
      // know its two answers came from one extraction has to compare their contents.
      expect(second.value.generation.generationId).toBe(first.value.generation.generationId);
    } finally {
      database.close();
    }
  });

  it('reads the row and the payloads from one snapshot, not one per statement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'structural-snapshot-'));
    const filename = join(root, 'records.sqlite');
    // Two connections on one file: WAL lets the writer commit while the reader holds its
    // snapshot, which is exactly the window a read without a transaction cannot survive.
    const reader = new SqliteDatabase(filename);
    const writer = new SqliteDatabase(filename);
    try {
      const readerStore = new SqliteStructuralRecordStore(reader, { now: (): Date => NOW });
      const writerStore = new SqliteStructuralRecordStore(writer, { now: (): Date => NOW });

      const original = record();
      const written = await readerStore.writeGeneration({ identity, records: [original] });
      if (!written.ok) throw new Error(written.error.message);

      const replacement = [
        record({ path: 'src/b.ts', fingerprint: `sha256:${'8'.repeat(64)}` }),
        record({ path: 'src/c.ts', fingerprint: `sha256:${'9'.repeat(64)}` }),
        record({ path: 'src/d.ts', fingerprint: `sha256:${'a'.repeat(64)}` }),
      ];
      let swapped = false;
      // Both calls run their SQL synchronously, so the replacement is committed the moment
      // this returns; only the promises settle later.
      const swap = (): void => {
        swapped = true;
        void writerStore.deleteGeneration({ repositoryId: identity.repository_id, generationId: written.value.generationId });
        void writerStore.writeGeneration({ identity, records: replacement });
      };

      const connection = new Proxy(reader.connection, {
        get(target, property): unknown {
          if (property !== 'prepare') {
            const member = Reflect.get(target, property) as unknown;
            return typeof member === 'function' ? member.bind(target) : member;
          }
          return (sql: string): unknown => {
            const statement = target.prepare(sql);
            if (!sql.includes('FROM structural_record_generations')) return statement;
            // The identity row is the first read, so it is what anchors the snapshot. Swap the
            // extraction after that row is answered and before the payloads are read: without
            // the transaction the page would belong to the replacement while the row belongs
            // to the original, which is the mixed answer a caller cannot detect.
            return new Proxy(statement, {
              get(statementTarget, statementProperty): unknown {
                const member = Reflect.get(statementTarget, statementProperty) as unknown;
                if (typeof member !== 'function') return member;
                const bound = member.bind(statementTarget);
                if (statementProperty !== 'get') return bound;
                return (...args: unknown[]): unknown => {
                  const row = bound(...args);
                  if (!swapped) swap();
                  return row;
                };
              },
            });
          };
        },
      });
      const hooked = { get connection() { return connection; } } as unknown as SqliteDatabase;
      const snapshotted = new SqliteStructuralRecordStore(hooked, { now: (): Date => NOW });

      const slice = await snapshotted.readEvidence({ identity, limit: 10 });
      if (!slice.ok) throw new Error(slice.error.message);

      expect(swapped).toBe(true);
      // The row says one file and the records are that one file's: the answer is one extraction.
      expect(slice.value.generation.fileCount).toBe(1);
      expect(slice.value.records).toEqual([original]);

      // A later call sees the replacement, so the snapshot belonged to the call, not the handle.
      const after = await readerStore.readEvidence({ identity, limit: 10 });
      if (!after.ok) throw new Error(after.error.message);
      expect(after.value.records.map((entry) => entry.path)).toEqual(['src/b.ts', 'src/c.ts', 'src/d.ts']);
    } finally {
      reader.close();
      writer.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a delete scoped to another repository and keeps the generation', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      const wrongRepository = await records.deleteGeneration({
        repositoryId: 'another-repository',
        generationId: written.value.generationId,
      });
      expect(wrongRepository).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const still = await readGeneration(records, identity);
      if (!still.ok) throw new Error(still.error.message);
      expect(still.value?.fileCount).toBe(1);
    } finally {
      database.close();
    }
  });

  it('refuses a delete of an unknown generation instead of reporting success', async () => {
    const { database, store: records } = store();
    try {
      const unknown = await records.deleteGeneration({
        repositoryId: identity.repository_id,
        generationId: 'sha256:' + '0'.repeat(64),
      });
      // A retry after a successful delete lands here too, so the refusal is not evidence that
      // this id was already deleted — that distinction is not something the port offers.
      expect(unknown).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('keeps the duplicate-write refusal for a generation that is still stored', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      expect(await records.writeGeneration({ identity, records: [record()] })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });

      // Only the delete makes the identity writable again, and only for this repository.
      expect(await records.deleteGeneration({ repositoryId: identity.repository_id, generationId: written.value.generationId }))
        .toEqual({ ok: true, value: { deleted: true } });
      expect(await records.writeGeneration({ identity, records: [record()] }).then((result) => result.ok)).toBe(true);
    } finally {
      database.close();
    }
  });

describe('structural generation composition', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('extracts a real tree and stores it under the identity that was read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'structural-compose-'));
    roots.push(root);
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(root, 'b.ts'), 'import { a } from "./a.js";\nexport const b = a;\n', 'utf8');

    const { database, store: records } = store();
    try {
      const built = await buildStructuralGeneration({
        store: records,
        identity,
        repositoryRoot: root,
        files: ['a.ts', 'b.ts'],
      });
      if (!built.ok) throw new Error(built.error.message);

      const stored = await records.readEvidence({ identity, limit: 10 });
      if (!stored.ok) throw new Error(stored.error.message);
      expect(stored.value.generation).toMatchObject({ generationId: built.value.generationId, fileCount: 2 });
      expect(stored.value.records.map((record) => record.path)).toEqual(['a.ts', 'b.ts']);
      expect(stored.value.records[1]?.imports[0]?.specifier).toBe('./a.js');
    } finally {
      database.close();
    }
  });
});

/**
 * Slice 28: the registry the two guards read.
 *
 * The plan and the guarded delete were already reference-aware; these tests pin the half that
 * makes the question answerable — and that the database, not only the application, stands between
 * a pinned generation and its deletion.
 */
describe('SqliteStructuralRecordStore reference registry', () => {
  const holder = { kind: 'project' as const, id: 'project-1' };

  function registryStore(): { database: SqliteDatabase; records: SqliteStructuralRecordStore; tick: () => Date } {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW.getTime();
    const tick = (): Date => new Date(clock++);
    return { database, records: new SqliteStructuralRecordStore(database, { now: tick }), tick };
  }

  function otherIdentity(commitSha: string): CanonicalSourceIdentity {
    return { ...identity, commit_sha: commitSha };
  }

  it('counts overlapping pins, so one release cannot unpin a generation another holder still reads', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      expect(await records.isReferenced(generationId)).toEqual(ok(false));

      expect(await records.acquire({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 1 }));
      expect(await records.acquire({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 2 }));
      expect(await records.isReferenced(generationId)).toEqual(ok(true));

      // The first release is a decrement: the generation must stay blocked while a second
      // reader still holds it.
      expect(await records.release({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 1 }));
      expect(await records.isReferenced(generationId)).toEqual(ok(true));

      expect(await records.release({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 0 }));
      expect(await records.isReferenced(generationId)).toEqual(ok(false));

      // Releasing again is the retry of a caller that already released it: an answer, not an error.
      expect(await records.release({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 0 }));
    } finally {
      database.close();
    }
  });

  it('lists only goal holders for sweep reconciliation (#131)', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;
      const goalHolder = { kind: 'goal' as const, id: 'goal-1' };

      expect(await records.listGoalPinHolders()).toEqual(ok([]));
      expect(await records.acquire({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 1 }));
      expect(await records.acquire({ repositoryId: 'repo', generationId, holder: goalHolder })).toEqual(ok({ pins: 1 }));

      // Capability/project pins never appear: the sweep reconciles goal holders only.
      expect(await records.listGoalPinHolders()).toEqual(ok([
        { repositoryId: 'repo', generationId, goalId: 'goal-1' },
      ]));

      expect(await records.release({ repositoryId: 'repo', generationId, holder: goalHolder })).toEqual(ok({ pins: 0 }));
      expect(await records.listGoalPinHolders()).toEqual(ok([]));
    } finally {
      database.close();
    }
  });

  it('refuses a pin on a generation that is not stored, and writes no row', async () => {
    const { database, records } = registryStore();
    try {
      const acquired = await records.acquire({ repositoryId: 'repo', generationId: 'missing', holder });
      expect(acquired.ok).toBe(false);
      if (acquired.ok) throw new Error('unreachable');
      expect(acquired.error.code).toBe('INVALID_INPUT');
      expect(await records.isReferenced('missing')).toEqual(ok(false));
    } finally {
      database.close();
    }
  });

  it('refuses a pin on another repository\'s generation, and writes no row', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      const acquired = await records.acquire({
        repositoryId: 'other-repo',
        generationId: written.value.generationId,
        holder,
      });
      expect(acquired.ok).toBe(false);
      if (acquired.ok) throw new Error('unreachable');
      expect(acquired.error.code).toBe('INVALID_INPUT');
      expect(await records.isReferenced(written.value.generationId)).toEqual(ok(false));
    } finally {
      database.close();
    }
  });

  it('refuses a malformed request before any statement', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      // The shape guard's own claim: no statement runs. Without this the empty-id cases would
      // still pass, because the ownership lookup refuses them a statement later.
      const connectionReads = vi.spyOn(database, 'connection', 'get');
      for (const bad of [
        { repositoryId: '', generationId, holder },
        { repositoryId: 'repo', generationId: '', holder },
        { repositoryId: 'repo', generationId, holder: { kind: holder.kind, id: '' } },
        { repositoryId: 'repo', generationId, holder: { kind: 'workspace' as never, id: holder.id } },
      ]) {
        const acquired = await records.acquire(bad);
        expect(acquired.ok).toBe(false);
        if (acquired.ok) throw new Error('unreachable');
        expect(acquired.error.code).toBe('INVALID_INPUT');
      }
      expect(await records.isReferenced('')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(connectionReads).not.toHaveBeenCalled();
      connectionReads.mockRestore();
      expect(await records.isReferenced(generationId)).toEqual(ok(false));
    } finally {
      database.close();
    }
  });

  it('leaves the pin in place when the release names another repository', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      expect(await records.acquire({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 1 }));
      expect(await records.release({ repositoryId: 'other-repo', generationId, holder })).toEqual(ok({ pins: 0 }));
      // `pins: 0` is the retry answer and the transposed-id answer; what must not happen is the
      // pin disappearing for the repository that really holds it.
      expect(await records.isReferenced(generationId)).toEqual(ok(true));
      expect(await records.deleteGeneration({ repositoryId: 'repo', generationId })).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      });
    } finally {
      database.close();
    }
  });

  it('refuses the delete in SQL, and answers CONFLICT rather than a storage failure', async () => {
    const { database, records } = registryStore();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;
      expect(await records.acquire({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 1 }));

      // The bypass a caller holding the adapter has: a raw delete, no reference check.
      expect(() =>
        database.connection
          .prepare('DELETE FROM structural_record_generations WHERE generation_id = ?')
          .run(generationId),
      ).toThrow(/FOREIGN KEY constraint failed/);

      expect(await records.deleteGeneration({ repositoryId: 'repo', generationId })).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      });

      expect(await records.release({ repositoryId: 'repo', generationId, holder })).toEqual(ok({ pins: 0 }));
      expect(await records.deleteGeneration({ repositoryId: 'repo', generationId })).toEqual(ok({ deleted: true }));
      expect(await records.isReferenced(generationId)).toEqual(ok(false));
    } finally {
      database.close();
    }
  });

  it('blocks the retention plan and the guarded delete until the last pin is released', async () => {
    const { database, records } = registryStore();
    try {
      const olderIdentity = otherIdentity('c'.repeat(40));
      const older = await records.writeGeneration({ identity: olderIdentity, records: [record({ identity: olderIdentity })] });
      const newer = await records.writeGeneration({ identity, records: [record()] });
      if (!older.ok) throw new Error(older.error.message);
      if (!newer.ok) throw new Error(newer.error.message);

      expect(await records.acquire({ repositoryId: 'repo', generationId: older.value.generationId, holder })).toEqual(
        ok({ pins: 1 }),
      );

      const plan = await planStructuralGenerationRetention({
        store: records,
        repositoryId: 'repo',
        keep: 1,
        limit: 10,
        references: records,
      });
      if (!plan.ok) throw new Error(plan.error.message);
      expect(plan.value.blocked.map((generation) => generation.generationId)).toEqual([older.value.generationId]);
      expect(plan.value.droppable).toEqual([]);

      const blockedDelete = await deleteStructuralGeneration({
        repositoryId: 'repo',
        generationId: older.value.generationId,
        references: records,
        deletion: records,
      });
      expect(blockedDelete).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

      expect(await records.release({ repositoryId: 'repo', generationId: older.value.generationId, holder })).toEqual(
        ok({ pins: 0 }),
      );

      const after = await planStructuralGenerationRetention({
        store: records,
        repositoryId: 'repo',
        keep: 1,
        limit: 10,
        references: records,
      });
      if (!after.ok) throw new Error(after.error.message);
      expect(after.value.blocked).toEqual([]);
      expect(after.value.droppable.map((generation) => generation.generationId)).toEqual([older.value.generationId]);

      expect(
        await deleteStructuralGeneration({
          repositoryId: 'repo',
          generationId: older.value.generationId,
          references: records,
          deletion: records,
        }),
      ).toEqual(ok({ generationId: older.value.generationId }));
    } finally {
      database.close();
    }
  });

  it('serves every registry statement from the primary key, so the table needs no secondary index', async () => {
    const { database } = registryStore();
    try {
      // The SQL the adapter prepares, not a copy: a plan over a literal proves the planner.
      const statements = [
        STRUCTURAL_REFERENCE_LOOKUP_SQL,
        STRUCTURAL_REFERENCE_RELEASE_DELETE_SQL,
        STRUCTURAL_REFERENCE_RELEASE_DECREMENT_SQL,
      ];
      for (const statement of statements) {
        const rows = database.connection.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as unknown as {
          readonly detail: string;
        }[];
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.map((row) => row.detail).join(' ')).toContain(
          'sqlite_autoindex_structural_generation_references_1',
        );
      }
    } finally {
      database.close();
    }
  });

  it('refuses a reference row for a generation that does not exist, at the foreign key', async () => {
    // `acquire` cannot reach this: its write lock holds the generation row for the lookup and the
    // upsert, so the ownership lookup is the whole check on that path. What is pinned here is the
    // constraint the delete path depends on.
    const { database } = registryStore();
    try {
      expect(() =>
        database.connection
          .prepare(
            `INSERT INTO structural_generation_references
               (generation_id, repository_id, holder_kind, holder_id, pin_count, acquired_at)
             VALUES ('missing', 'repo', 'project', 'project-1', 1, '2026-11-28T10:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/FOREIGN KEY constraint failed/);
    } finally {
      database.close();
    }
  });
});

/**
 * Slice 29: the first production writer.
 *
 * The registry the guards read now sees a live read, so the guarded delete is no longer guarded by
 * a source that answers `false` for everything. This is the end-to-end shape the capability
 * execution path has: pin, read, answer, release.
 */
describe('runPinnedStructuralQuery against the reference registry', () => {
  it('makes isReferenced true for a live read and blocks the guarded delete until it ends', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const records = new SqliteStructuralRecordStore(database, { now: (): Date => NOW });
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      let referencedDuring: boolean | undefined;
      let deleteDuring: unknown;

      const query = await runPinnedStructuralQuery({
        store: records,
        references: records,
        identity,
        holder: { kind: 'capability', id: 'code-intelligence' },
        run: async (evidence) => {
          const referenced = await records.isReferenced(evidence.generationId);
          referencedDuring = referenced.ok ? referenced.value : undefined;
          deleteDuring = await deleteStructuralGeneration({
            repositoryId: identity.repository_id,
            generationId: evidence.generationId,
            references: records,
            deletion: records,
          });
          return ok(evidence.records.length);
        },
      });

      expect(query).toEqual(ok(1));
      expect(referencedDuring).toBe(true);
      // The guard is non-vacuous: it sees the live read and refuses to remove the evidence.
      expect(deleteDuring).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

      // The release ran in `finally`, so the same generation is now unreferenced and deletable.
      expect(await records.isReferenced(generationId)).toEqual(ok(false));
      expect(
        await deleteStructuralGeneration({
          repositoryId: identity.repository_id,
          generationId,
          references: records,
          deletion: records,
        }),
      ).toEqual(ok({ generationId }));
    } finally {
      database.close();
    }
  });
});

describe('SqliteStructuralRecordStore repository inventory', () => {
  function writeAt(
    records: SqliteStructuralRecordStore,
    entry: CanonicalSourceIdentity,
  ): Promise<void> {
    return records.writeGeneration({ identity: entry, records: [record({ identity: entry })] }).then((written) => {
      if (!written.ok) throw new Error(written.error.message);
    });
  }

  it('summarises every repository with its newest generation and full totals', async () => {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW;
    const records = new SqliteStructuralRecordStore(database, { now: (): Date => clock });
    try {
      const older = { ...identity, ref: 'refs/heads/older' };
      const newer = { ...identity, ref: 'refs/heads/newer' };
      const foreign = { ...identity, repository_id: 'other-repo', ref: 'refs/heads/main' };
      for (const entry of [older, newer, foreign]) {
        await writeAt(records, entry);
        clock = new Date(clock.getTime() + 1_000);
      }

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.map((entry) => entry.repositoryId)).toEqual(['other-repo', 'repo']);

      const repo = listed.value[1]!;
      expect(repo).toMatchObject({
        repositoryId: 'repo',
        generationCount: 2,
        fileCount: 2,
        latest: {
          ref: 'refs/heads/newer',
          commitSha: identity.commit_sha,
          writtenAt: new Date(NOW.getTime() + 1_000).toISOString(),
          fileCount: 1,
          schemaVersion: STRUCTURAL_RECORD_SCHEMA_VERSION,
        },
      });

      // A filled page cannot name every repository, so the caller can only infer truncation.
      const bounded = await records.listRepositories({ limit: 1 });
      if (!bounded.ok) throw new Error(bounded.error.message);
      expect(bounded.value.map((entry) => entry.repositoryId)).toEqual(['other-repo']);
    } finally {
      database.close();
    }
  });

  it('returns an empty inventory when nothing is stored and refuses an invalid limit', async () => {
    const { database, store: records } = store();
    try {
      expect(await records.listRepositories({ limit: 10 })).toEqual(ok([]));
      expect(await records.listRepositories({ limit: 0 })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
      expect(await records.listRepositories({ limit: 2_001 })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
    } finally {
      database.close();
    }
  });

  it('reports what the newest generation skipped, with its reason breakdown', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [record()],
        skippedPaths: ['src/huge.log', 'src/image.bin', 'src/unknown.dat'],
        skippedReasons: { 'src/huge.log': 'oversize', 'src/image.bin': 'unsupported-extension' },
      });
      if (!written.ok) throw new Error(written.error.message);

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      // A reason-less skipped path adds to the count but no kind: the breakdown is sparse.
      expect(listed.value[0]!.latest).toMatchObject({
        skippedCount: 3,
        skippedTruncated: false,
        skippedReasons: { 'unsupported-extension': 1, oversize: 1 },
      });
    } finally {
      database.close();
    }
  });

  it('reports a recorded empty skip list as zero and stays silent when coverage was never recorded', async () => {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW;
    const records = new SqliteStructuralRecordStore(database, { now: (): Date => clock });
    try {
      const recorded = { ...identity, ref: 'refs/heads/recorded' };
      const legacy = { ...identity, ref: 'refs/heads/legacy' };
      const old = await records.writeGeneration({ identity: legacy, records: [record({ identity: legacy })] });
      if (!old.ok) throw new Error(old.error.message);
      clock = new Date(clock.getTime() + 1_000);
      const empty = await records.writeGeneration({ identity: recorded, records: [record({ identity: recorded })], skippedPaths: [] });
      if (!empty.ok) throw new Error(empty.error.message);

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      const latest = listed.value[0]!.latest;
      expect(latest).toMatchObject({ skippedCount: 0, skippedTruncated: false });
      // Absent reasons are absent, not an empty map: the generation never recorded them.
      expect('skippedReasons' in latest).toBe(false);
    } finally {
      database.close();
    }
  });

  it('leaves the skipped summary absent for a generation written before coverage existed', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      const latest = listed.value[0]!.latest;
      expect('skippedCount' in latest).toBe(false);
      expect('skippedTruncated' in latest).toBe(false);
      expect('skippedReasons' in latest).toBe(false);
    } finally {
      database.close();
    }
  });

  it('does not let an older generation contribute its skips to the newest summary', async () => {
    const database = new SqliteDatabase(':memory:');
    let clock = NOW;
    const records = new SqliteStructuralRecordStore(database, { now: (): Date => clock });
    try {
      const older = { ...identity, ref: 'refs/heads/older' };
      const newer = { ...identity, ref: 'refs/heads/newer' };
      const old = await records.writeGeneration({
        identity: older,
        records: [record({ identity: older })],
        skippedPaths: ['src/old.bin'],
        skippedReasons: { 'src/old.bin': 'unsupported-extension' },
      });
      if (!old.ok) throw new Error(old.error.message);
      clock = new Date(clock.getTime() + 1_000);
      const recent = await records.writeGeneration({ identity: newer, records: [record({ identity: newer })] });
      if (!recent.ok) throw new Error(recent.error.message);

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      const latest = listed.value[0]!.latest;
      expect(latest.ref).toBe('refs/heads/newer');
      expect('skippedCount' in latest).toBe(false);
    } finally {
      database.close();
    }
  });

  it('caps a truncated skip list and fails the inventory instead of cleaning a malformed row', async () => {
    const { database, store: records } = store();
    try {
      const skippedPaths = Array.from({ length: MAX_STORED_SKIPPED_PATHS + 1 }, (_, index) => `src/skip-${index}.bin`);
      const written = await records.writeGeneration({ identity, records: [record()], skippedPaths });
      if (!written.ok) throw new Error(written.error.message);

      const listed = await records.listRepositories({ limit: 10 });
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value[0]!.latest).toMatchObject({
        skippedCount: MAX_STORED_SKIPPED_PATHS,
        skippedTruncated: true,
      });

      // A row this build never wrote is refused: the card must not claim a clean repository.
      database.connection
        .prepare('UPDATE structural_record_generations SET skipped_paths = ?')
        .run('not json');
      expect(await records.listRepositories({ limit: 10 })).toMatchObject({
        ok: false,
        error: { code: 'INTERNAL_ERROR' },
      });
    } finally {
      database.close();
    }
  });
});

describe('structural retention sweep ceiling', () => {
  it('never asks for a page the store would refuse', () => {
    // code-intelligence cannot import storage, so the sweep carries its own constant. This is
    // the assertion that keeps the comment "the store's own read ceiling" true.
    expect(STRUCTURAL_RETENTION_SWEEP_LIMIT).toBe(MAX_READ_LIMIT);
  });
});
