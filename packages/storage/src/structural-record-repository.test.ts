import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import {
  MAX_STORED_SKIPPED_PATHS,
  structuralGenerationId,
  STRUCTURAL_RECORD_SCHEMA_VERSION,
  buildStructuralGeneration,
  type SourceStructuralRecord,
} from '@unified-mpc/code-intelligence';
import { SqliteDatabase } from './database.js';
import { SqliteStructuralRecordStore } from './structural-record-repository.js';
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

      const read = await records.readGeneration(identity);
      expect(read).toMatchObject({ ok: true, value: { fileCount: 2, writtenAt: NOW.toISOString() } });

      const page = await records.readRecords({ generationId: written.value.generationId, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value).toEqual([record(), records2[0]]);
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

      const read = await records.readGeneration(identity);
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

      const silentRead = await records.readGeneration(identity);
      if (!silentRead.ok) throw new Error(silentRead.error.message);
      expect(silentRead.value?.skippedPaths).toBeUndefined();

      const emptyIdentity = { ...identity, ref: 'refs/heads/empty' };
      const covered = await records.writeGeneration({ identity: emptyIdentity, records: [record({ identity: emptyIdentity })], skippedPaths: [] });
      if (!covered.ok) throw new Error(covered.error.message);
      const coveredRead = await records.readGeneration(emptyIdentity);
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

      const read = await records.readGeneration(identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedReasons).toEqual({
        LICENSE: 'unsupported-extension',
        'src/generated.ts': 'oversize',
      });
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

      const read = await records.readGeneration(identity);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value?.skippedReasons).toEqual({});

      const silentIdentity = { ...identity, ref: 'refs/heads/silent' };
      const silent = await records.writeGeneration({ identity: silentIdentity, records: [record({ identity: silentIdentity })] });
      if (!silent.ok) throw new Error(silent.error.message);
      const silentRead = await records.readGeneration(silentIdentity);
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

      const read = await records.readGeneration(identity);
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

      const read = await records.readGeneration(identity);
      expect(read).toMatchObject({ ok: true, value: undefined });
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
      expect(await records.readGeneration(identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      setStored('"LICENSE"');
      expect(await records.readGeneration(identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      setStored('[1,2]');
      expect(await records.readGeneration(identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      const aboveCap = JSON.stringify(Array.from({ length: MAX_STORED_SKIPPED_PATHS + 1 }, (_, index) => `docs/${index}.md`));
      setStored(aboveCap);
      expect(await records.readGeneration(identity)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      // A row written before the write path sorted still reads back in the documented order.
      setStored('["b.md","a.md"]');
      const legacy = await records.readGeneration(identity);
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
        const read = await records.readGeneration(identity);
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
      const legacy = await records.readGeneration(identity);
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

      const read = await records.readGeneration(identity);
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

      const other = await records.readGeneration({ ...identity, commit_sha: 'c'.repeat(40) });
      expect(other).toEqual({ ok: true, value: undefined });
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

      const page = await records.readRecords({ generationId: first.value.generationId, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value).toEqual([record()]);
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

  it('pages records and fingerprints identically, and filters by path', async () => {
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

      const page = await records.readRecords({ generationId: written.value.generationId, limit: 2, paths: ['a.ts', 'c.ts'] });
      const fingerprints = await records.readFingerprints({ generationId: written.value.generationId, limit: 2, paths: ['a.ts', 'c.ts'] });
      if (!page.ok || !fingerprints.ok) throw new Error('expected both reads to succeed');

      expect(page.value.map((entry) => entry.path)).toEqual(['a.ts', 'c.ts']);
      expect(fingerprints.value).toEqual(page.value.map((entry) => ({ path: entry.path, fingerprint: entry.fingerprint })));

      const unbounded = await records.readRecords({ generationId: written.value.generationId, limit: 0 });
      expect(unbounded).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      database.close();
    }
  });

  it('truncates to the limit and refuses an empty generation', async () => {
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

      const page = await records.readRecords({ generationId: one.value.generationId, limit: 1 });
      const fingerprints = await records.readFingerprints({ generationId: one.value.generationId, limit: 1 });
      if (!page.ok || !fingerprints.ok) throw new Error('expected both reads to succeed');
      // Limit 1 of 3, in path order: a regression that ignored LIMIT returns 3.
      expect(page.value.map((entry) => entry.path)).toEqual(['a.ts']);
      expect(fingerprints.value.map((entry) => entry.path)).toEqual(['a.ts']);

      const tooManyPaths = await records.readRecords({
        generationId: one.value.generationId,
        limit: 1,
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

      const broken = await records.readRecords({ generationId: written.value.generationId, limit: 10 });
      expect(broken).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
      expect((await records.readFingerprints({ generationId: written.value.generationId, limit: 10 })).ok).toBe(true);

      const nextIdentity = { ...identity, commit_sha: 'c'.repeat(40) };
      const second = await records.writeGeneration({ identity: nextIdentity, records: [record({ identity: nextIdentity })] });
      if (!second.ok) throw new Error(second.error.message);
      expect(second.value.fileCount).toBe(1);
    } finally {
      database.close();
    }
  });

  it('fails closed on an unknown generation, an empty filter, a bad filter path and an out-of-range limit', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({ identity, records: [record()] });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const unknown = await records.readRecords({ generationId: 'sha256:' + '0'.repeat(64), limit: 10 });
      expect(unknown).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

      // `paths: []` must not reach SQL as `IN ()`.
      const empty = await records.readRecords({ generationId, limit: 10, paths: [] });
      if (!empty.ok) throw new Error(empty.error.message);
      expect(empty.value).toEqual([]);

      for (const bad of [
        { limit: 2_001 },
        { limit: 1.5 },
        { limit: Number.NaN },
        { limit: 10, paths: ['../x.ts'] },
        { limit: 10, paths: ['a/./b.ts'] },
      ]) {
        const refused = await records.readRecords({ generationId, limit: bad.limit, ...(bad.paths === undefined ? {} : { paths: bad.paths }) });
        expect(refused, JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
    } finally {
      database.close();
    }
  });

  it('pages past a cursor so a generation larger than one limit is still fully readable', async () => {
    const { database, store: records } = store();
    try {
      const written = await records.writeGeneration({
        identity,
        records: [
          record({ path: 'a.ts' }),
          record({ path: 'b.ts' }),
          record({ path: 'c.ts' }),
        ],
      });
      if (!written.ok) throw new Error(written.error.message);
      const generationId = written.value.generationId;

      const first = await records.readRecords({ generationId, limit: 2 });
      if (!first.ok) throw new Error(first.error.message);
      expect(first.value.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts']);

      const second = await records.readFingerprints({ generationId, limit: 2, afterPath: 'b.ts' });
      if (!second.ok) throw new Error(second.error.message);
      expect(second.value.map((entry) => entry.path)).toEqual(['c.ts']);

      const beyond = await records.readRecords({ generationId, limit: 2, afterPath: 'c.ts' });
      if (!beyond.ok) throw new Error(beyond.error.message);
      expect(beyond.value).toEqual([]);

      const badCursor = await records.readRecords({ generationId, limit: 2, afterPath: '../x.ts' });
      expect(badCursor).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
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

      const read = await records.readRecords({ generationId: written.value.generationId, limit: 10 });
      expect(read).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      const generation = await records.readGeneration(identity);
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

      const page = await records.readRecords({ generationId: written.value.generationId, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value.map((entry) => entry.path)).toEqual(['a\\b.ts']);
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

      const page = await records.readRecords({ generationId: written.value.generationId, limit: 10 });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.value).toEqual([broken]);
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

      expect(await records.readGeneration(identity)).toEqual({ ok: true, value: undefined });
      // `ON DELETE CASCADE` is the mechanism: the records go with the row, so a read of the id
      // reports "not stored" rather than an empty generation.
      expect(await records.readRecords({ generationId, limit: 10 })).toMatchObject({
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

      const still = await records.readGeneration(identity);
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

      const reread = await records.readGeneration(identity);
      if (!reread.ok) throw new Error(reread.error.message);
      expect(reread.value).toMatchObject({ generationId: built.value.generationId, fileCount: 2 });

      const stored = await records.readRecords({ generationId: built.value.generationId, limit: 10 });
      if (!stored.ok) throw new Error(stored.error.message);
      expect(stored.value.map((record) => record.path)).toEqual(['a.ts', 'b.ts']);
      expect(stored.value[1]?.imports[0]?.specifier).toBe('./a.js');
    } finally {
      database.close();
    }
  });
});
