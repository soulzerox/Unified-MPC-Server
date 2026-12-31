import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok } from '@unified-mpc/domain';

import { extractStructuralRecords } from './structural-extractor.js';
import {
  MAX_STRUCTURAL_FILE_BYTES,
  applyStructuralSecretGate,
  applyStructuralSizeGate,
  buildStructuralGeneration,
  discoverStructuralFiles,
  gitListFilesZ,
  indexStructuralWorkspace,
  MAX_GIT_LIST_BYTES,
} from './structural-index.js';
import type {
  ReadStructuralEvidenceInput,
  StructuralGeneration,
  StructuralRecordStore,
  WriteStructuralGenerationInput,
} from './structural-record-store.js';
const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function repo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'structural-index-'));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), contents, 'utf8');
  }
  return root;
}

async function committedRepo(
  files: Readonly<Record<string, string>>,
): Promise<{ root: string; identity: CanonicalSourceIdentity }> {
  const root = await repo(files);
  await run('git', ['init', '-q'], { cwd: root });
  await run('git', ['add', '.'], { cwd: root });
  await run('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', '-c', 'commit.gpgsign=false', 'commit', '-qnm', 'init'], { cwd: root });
  const { stdout: head } = await run('git', ['rev-parse', 'HEAD'], { cwd: root });
  // This layer never verifies `tree_oid` (it is the resolver's content-tree hash), so the
  // fixture only needs a plausible value; the commit is what the gate checks.
  return { root, identity: { ...identity, commit_sha: head.trim(), tree_oid: 'c'.repeat(64) } };
}

function fakeStore(): { store: StructuralRecordStore; writes: WriteStructuralGenerationInput[] } {
  const writes: WriteStructuralGenerationInput[] = [];
  const store: StructuralRecordStore = {
    async writeGeneration(input: WriteStructuralGenerationInput): Promise<ReturnType<typeof ok<StructuralGeneration>>> {
      writes.push(input);
      return ok({
        identity: input.identity,
        generationId: `sha256:${'0'.repeat(64)}`,
        schemaVersion: 1,
        writtenAt: new Date(0).toISOString(),
        fileCount: input.records.length,
      });
    },
    async readEvidence(_input: ReadStructuralEvidenceInput): Promise<ReturnType<typeof err<never>>> {
      return err(appError('INVALID_INPUT', 'no stored structural generation for this identity: index the workspace before querying it'));
    },
    async listGenerations(): Promise<ReturnType<typeof ok<readonly StructuralGeneration[]>>> {
      return ok([]);
    },
    async hasGeneration(): Promise<ReturnType<typeof ok<boolean>>> {
      return ok(false);
    },
  };
  return { store, writes };
}

describe('structural size gate', () => {
  it('admits a file exactly at the ceiling and skips the one byte above it', async () => {
    // `at.ts` is exactly 32 bytes, so flipping the comparison to `>=` fails this test;
    // a 20-byte file against a 32-byte ceiling would leave that mutation green.
    const root = await repo({ 'src/at.ts': 'x'.repeat(32), 'src/above.ts': 'x'.repeat(33) });
    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['src/above.ts', 'src/at.ts'], maxBytes: 32 });
    expect(gated.files).toEqual(['src/at.ts']);
    expect(gated.skippedPaths).toEqual(['src/above.ts']);
  });

  it('admits a symlink that leaves the tree, so extraction keeps its containment refusal', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'structural-gate-outside-'));
    roots.push(outside);
    await writeFile(join(outside, 'huge.ts'), 'x'.repeat(64));
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    await symlink(join(outside, 'huge.ts'), join(root, 'src/link.ts'));

    // `stat` follows the link and sees a 64-byte file, but the gate has no right to judge a
    // target outside the tree: it must stay admitted so extraction refuses the escape.
    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['src/link.ts'], maxBytes: 32 });
    expect(gated.files).toEqual(['src/link.ts']);
    expect(gated.skippedPaths).toEqual([]);
  });

  it('does not treat a sibling directory that shares the root prefix as inside', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    // `${root}-outside` starts with `root` as a string, so a bare `startsWith(realRoot)`
    // would call it inside; only the separator in the guard keeps it out.
    const sibling = `${root}-outside`;
    await mkdir(sibling, { recursive: true });
    roots.push(sibling);
    await writeFile(join(sibling, 'huge.ts'), 'x'.repeat(64));
    await symlink(join(sibling, 'huge.ts'), join(root, 'src/link.ts'));

    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['src/link.ts'], maxBytes: 32 });
    expect(gated.files).toEqual(['src/link.ts']);
    expect(gated.skippedPaths).toEqual([]);
  });

  it('keeps a reason for a path literally named __proto__', async () => {
    // Written directly: an object literal with a `__proto__` key sets the prototype, so the
    // `repo()` helper would never create this file.
    const root = await repo({});
    await writeFile(join(root, '__proto__'), 'x'.repeat(64));
    // Assigning `reasons['__proto__'] = ...` on a plain object hits the inherited setter and
    // drops the entry; the gate builds entries instead.
    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['__proto__'], maxBytes: 32 });
    expect(gated.skippedPaths).toEqual(['__proto__']);
    expect(Object.keys(gated.skippedReasons)).toEqual(['__proto__']);
    expect(gated.skippedReasons['__proto__']).toBe('oversize');
  });

  it('reports a skipped file under its repo-relative name, not the caller spelling', async () => {
    const root = await repo({ 'src/big.ts': 'x'.repeat(64) });
    // `./big.ts` is an accepted spelling (the extractor normalizes it), and the skip report is
    // stored, so reporting the raw spelling would make the store refuse the generation.
    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['./src/big.ts', 'src/big.ts'], maxBytes: 32 });
    expect(gated.files).toEqual([]);
    expect(gated.skippedPaths).toEqual(['src/big.ts']);
  });

  it('admits a path it cannot stat, so the extractor keeps the refusal', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    // Discovery only reads names, so a listed file may be gone by the time this runs; a
    // silent skip here would turn a broken tree into a coverage number.
    const gated = await applyStructuralSizeGate({ repositoryRoot: root, files: ['src/missing.ts'], maxBytes: 1 });
    expect(gated.files).toEqual(['src/missing.ts']);
    expect(gated.skippedPaths).toEqual([]);
  });

  it('reports an oversized file in the generation instead of reading it', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n', 'src/generated.ts': 'x'.repeat(MAX_STRUCTURAL_FILE_BYTES + 1) });
    // Unreadable but stat-able: if anything opened it, extraction would refuse the whole
    // generation, so success here is the proof the bytes were never read.
    await chmod(join(root, 'src/generated.ts'), 0o000);
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/a.ts', 'src/generated.ts'],
    });
    if (!built.ok) throw new Error(built.error.message);

    expect(writes[0]?.records.map((entry) => entry.path)).toEqual(['src/a.ts']);
    // Both halves of the coverage report, merged and sorted: discovery said nothing, the
    // size gate named the file it refused to read. The gate's reason survives even though the
    // caller recorded no map at all — dropping it would lose the "why" this report exists for.
    expect(writes[0]?.skippedPaths).toEqual(['src/generated.ts']);
    expect(writes[0]?.skippedReasons).toEqual({ 'src/generated.ts': 'oversize' });
  });

  it('merges the size skip with what discovery already reported', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n', 'src/generated.ts': 'x'.repeat(MAX_STRUCTURAL_FILE_BYTES + 1) });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/a.ts', 'src/generated.ts'],
      skippedPaths: ['README.md'],
      skippedReasons: { 'README.md': 'unsupported-extension' },
    });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.skippedPaths).toEqual(['README.md', 'src/generated.ts']);
    // Each skip keeps its own reason: the caller's and the gate's do not overwrite each other.
    expect(writes[0]?.skippedReasons).toEqual({
      'README.md': 'unsupported-extension',
      'src/generated.ts': 'oversize',
    });
  });

  it('pairs a recorded empty reason map with an empty skip list', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/a.ts'],
      skippedReasons: {},
    });
    if (!built.ok) throw new Error(built.error.message);
    // The store refuses reasons without a list, so recording `{}` must record `[]` beside it.
    expect(writes[0]?.skippedPaths).toEqual([]);
    expect(writes[0]?.skippedReasons).toEqual({});
  });

  it('drops a caller reason for a path that was not skipped', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/a.ts'],
      skippedPaths: [],
      skippedReasons: { 'src/a.ts': 'oversize' },
    });
    if (!built.ok) throw new Error(built.error.message);
    // The store refuses a reason that explains nothing, so the generation carries none — but
    // the caller did record a map, so the answer is an empty one, not "not recorded".
    expect(writes[0]?.skippedPaths).toEqual([]);
    expect(writes[0]?.skippedReasons).toEqual({});
  });

  it('keeps coverage omitted when nothing was skipped and nothing was reported', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['src/a.ts'] });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.skippedPaths).toBeUndefined();
  });

  it('stores a recorded empty skip list as empty, not as not reported', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['src/a.ts'], skippedPaths: [] });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.skippedPaths).toEqual([]);
  });

  it('refuses a generation whose every file is over the ceiling, naming them', async () => {
    const root = await repo({ 'src/generated.ts': 'x'.repeat(MAX_STRUCTURAL_FILE_BYTES + 1) });
    const { store, writes } = fakeStore();
    const refused = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['src/generated.ts'] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.error.message).toContain(String(MAX_STRUCTURAL_FILE_BYTES));
    expect(refused.error.details).toEqual({
      files: [],
      skippedPaths: ['src/generated.ts'],
      skippedReasons: { 'src/generated.ts': 'oversize' },
    });
    expect(writes).toEqual([]);
  });

  it('drops a stale reason from the all-oversized refusal as well', async () => {
    const root = await repo({ 'src/generated.ts': 'x'.repeat(MAX_STRUCTURAL_FILE_BYTES + 1) });
    const { store } = fakeStore();
    const refused = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/generated.ts'],
      skippedPaths: ['README.md'],
      skippedReasons: { 'README.md': 'unsupported-extension', 'src/generated.ts': 'oversize' },
    });
    if (refused.ok) throw new Error('unreachable');
    // The refusal answers the same question as the success path, so a reason for a path it
    // does not name as skipped must not appear here either.
    expect(refused.error.details).toEqual({
      files: [],
      skippedPaths: ['README.md', 'src/generated.ts'],
      skippedReasons: { 'README.md': 'unsupported-extension', 'src/generated.ts': 'oversize' },
    });

    const stale = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/generated.ts'],
      skippedPaths: ['README.md'],
      skippedReasons: { 'src/indexed.ts': 'oversize' },
    });
    if (stale.ok) throw new Error('unreachable');
    expect(stale.error.details).toEqual({
      files: [],
      skippedPaths: ['README.md', 'src/generated.ts'],
      skippedReasons: { 'src/generated.ts': 'oversize' },
    });
  });

  it('keeps discovery skips in the all-oversized refusal too', async () => {
    const root = await repo({ 'src/generated.ts': 'x'.repeat(MAX_STRUCTURAL_FILE_BYTES + 1) });
    const { store } = fakeStore();
    const refused = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/generated.ts'],
      skippedPaths: ['README.md'],
    });
    if (refused.ok) throw new Error('unreachable');
    // An error that named only the oversized file would hide the extension skip, which the
    // success path reports — the refusal has to answer the same question.
    expect(refused.error.details).toEqual({
      files: [],
      skippedPaths: ['README.md', 'src/generated.ts'],
      skippedReasons: { 'src/generated.ts': 'oversize' },
    });
  });
});

describe('structural secret gate', () => {
  const seeded = 'export const key = "AKIAIOSFODNN7EXAMPLE";\n';

  it('leaves a secret-bearing file out of the generation instead of extracting it', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n', 'src/seeded.ts': seeded });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['src/a.ts', 'src/seeded.ts'],
    });
    if (!built.ok) throw new Error(built.error.message);

    expect(writes[0]?.records.map((entry) => entry.path)).toEqual(['src/a.ts']);
    expect(writes[0]?.skippedPaths).toEqual(['src/seeded.ts']);
    expect(writes[0]?.skippedReasons).toEqual({ 'src/seeded.ts': 'secret-bearing' });
  });

  it('admits a suppressed false positive for its path while the same kind elsewhere still skips (#137)', async () => {
    const root = await repo({ 'docs/example.ts': seeded, 'src/seeded.ts': seeded });
    const gated = await applyStructuralSecretGate({
      repositoryRoot: root,
      files: ['docs/example.ts', 'src/seeded.ts'],
      secretSuppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
    });
    expect(gated.files).toEqual(['docs/example.ts']);
    expect(gated.skippedPaths).toEqual(['src/seeded.ts']);
    expect(gated.skippedReasons).toEqual({ 'src/seeded.ts': 'secret-bearing' });
  });

  it('builds a generation admitting a suppressed secret-shaped file (#137 settings source wired through build)', async () => {
    const root = await repo({ 'docs/example.ts': seeded });
    const { store, writes } = fakeStore();
    const built = await buildStructuralGeneration({
      store,
      identity,
      repositoryRoot: root,
      files: ['docs/example.ts'],
      secretSuppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
    });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.records.map((entry) => entry.path)).toEqual(['docs/example.ts']);
    expect(writes[0]?.skippedPaths ?? []).not.toContain('docs/example.ts');
  });

  it('admits a file it cannot decode, so extraction keeps its refusal', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    await writeFile(join(root, 'src/binary.ts'), Buffer.from([0xff, 0xfe, 0x41]));
    const gated = await applyStructuralSecretGate({ repositoryRoot: root, files: ['src/a.ts', 'src/binary.ts'] });
    expect(gated.files).toEqual(['src/a.ts', 'src/binary.ts']);
    expect(gated.skippedPaths).toEqual([]);
  });

  it('admits a file over the size ceiling without reading it, so the read stays bounded', async () => {
    const root = await repo({ 'src/huge.ts': `${seeded}${'x'.repeat(MAX_STRUCTURAL_FILE_BYTES)}` });
    const gated = await applyStructuralSecretGate({ repositoryRoot: root, files: ['src/huge.ts'] });
    expect(gated.files).toEqual(['src/huge.ts']);
    expect(gated.skippedPaths).toEqual([]);
  });

  it('refuses a generation whose every admitted file is secret-bearing', async () => {
    const root = await repo({ 'src/seeded.ts': seeded });
    const { store, writes } = fakeStore();
    const refused = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['src/seeded.ts'] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.error.message).toContain('secret-bearing');
    expect(refused.error.details).toEqual({
      files: [],
      skippedPaths: ['src/seeded.ts'],
      skippedReasons: { 'src/seeded.ts': 'secret-bearing' },
    });
    expect(writes).toEqual([]);
  });
});

describe('structural generation builder', () => {
  it('extracts every admitted file and writes them as one generation', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'import { a } from "./a.js";\nexport const b = a;\n' });
    const { store, writes } = fakeStore();

    const built = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['src/a.ts', 'src/b.ts'] });
    if (!built.ok) throw new Error(built.error.message);

    expect(built.value.fileCount).toBe(2);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.records.map((record) => record.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(writes[0]?.records[1]?.imports[0]?.specifier).toBe('./a.js');
    expect(writes[0]?.identity).toEqual(identity);
  });

  it('refuses an empty generation and a non-path entry without touching the store', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const empty = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: [] });
    expect(empty).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    for (const files of [[''], [3 as never], 'a.ts' as never]) {
      const refused = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: files as never });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(writes).toHaveLength(0);
  });

  it('lets the extractor collapse two spellings of one path into one record', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const built = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['a.ts', './a.ts'] });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.records.map((record) => record.path)).toEqual(['a.ts']);
  });

  it('surfaces an extraction refusal and writes nothing', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const escaped = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['../outside.ts'] });
    expect(escaped).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(writes).toHaveLength(0);
  });

  it('refuses before reading anything when the request was already cancelled', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const cancelled = await buildStructuralGeneration({
      store, identity, repositoryRoot: root, files: ['a.ts'], signal: AbortSignal.abort(),
    });
    expect(cancelled).toMatchObject({
      ok: false,
      error: { code: 'PROCESS_TIMEOUT', recoverable: true, details: { indexedFiles: 0, totalFiles: 1 } },
    });
    expect(writes).toHaveLength(0);
  });

  it('stops between files and never stores the partial generation', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
    const { store, writes } = fakeStore();
    const controller = new AbortController();
    let checks = 0;
    // Aborts on the second observation, so the first file is read and the second is not.
    const signal = {
      get aborted(): boolean {
        checks += 1;
        if (checks === 2) controller.abort();
        return controller.signal.aborted;
      },
    } as unknown as AbortSignal;

    const cancelled = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['a.ts', 'b.ts'], signal });
    expect(cancelled).toMatchObject({
      ok: false,
      error: { code: 'PROCESS_TIMEOUT', recoverable: true, details: { indexedFiles: 1, totalFiles: 2 } },
    });
    expect(writes).toHaveLength(0);
  });

  it('observes a cancel that lands during the last file instead of writing after it', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
    const { store, writes } = fakeStore();
    const controller = new AbortController();
    let checks = 0;
    // The third observation is the pre-write check, after both files were extracted.
    const signal = {
      get aborted(): boolean {
        checks += 1;
        if (checks === 3) controller.abort();
        return controller.signal.aborted;
      },
    } as unknown as AbortSignal;

    const cancelled = await buildStructuralGeneration({ store, identity, repositoryRoot: root, files: ['a.ts', 'b.ts'], signal });
    expect(cancelled).toMatchObject({
      ok: false,
      error: { code: 'PROCESS_TIMEOUT', recoverable: true, details: { indexedFiles: 2, totalFiles: 2 } },
    });
    expect(writes).toHaveLength(0);
  });
});

describe('structural file discovery', () => {
  it('keeps only source files, dedupes them and orders them by code unit', async () => {
    const listed = ['b.ts', 'a.ts', 'README.md', 'c.mts', 'b.ts', 'dist/d.js', 'UP.TS', '', 'z.txt', 'A.MD', 'README.md', 'z.txt'];
    const discovered = await discoverStructuralFiles({
      repositoryRoot: '/nowhere',
      listFiles: async () => ok(listed),
    });
    if (!discovered.ok) throw new Error(discovered.error.message);
    expect(discovered.value.files).toEqual(['UP.TS', 'a.ts', 'b.ts', 'c.mts', 'dist/d.js']);
    // Empty entries are not paths; the rest of the skipped half dedupes and sorts like
    // the admitted half, so the same file reached twice is named once.
    expect(discovered.value.skippedPaths).toEqual(['A.MD', 'README.md', 'z.txt']);
  });

  it('streams a real ls-files listing and refuses past the byte cap instead of truncating (#137)', async () => {
    const { root } = await committedRepo({ 'a.ts': 'export const a = 1;\n', 'sub/b.ts': 'export const b = 2;\n' });
    const listed = await gitListFilesZ(root, ['ls-files', '-z', '--cached']);
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.value).toEqual(['a.ts', 'sub/b.ts']);

    // A cap below the listing size refuses discovery explicitly — never a partial list
    // presented as the full set the secret net depends on.
    const capped = await gitListFilesZ(root, ['ls-files', '-z', '--cached'], 1);
    expect(capped.ok).toBe(false);
    if (!capped.ok) expect(capped.error.message).toContain('exceeded');

    const refused = await gitListFilesZ('/definitely/not/a/repo', ['ls-files', '-z', '--cached']);
    expect(refused.ok).toBe(false);

    // An existing non-repo directory takes the exit-128 close path, and the refusal
    // must carry git's own stderr so the cause survives into diagnostics.
    const nonRepo = await repo({ 'a.ts': 'export const a = 1;\n' });
    const notARepo = await gitListFilesZ(nonRepo, ['ls-files', '-z', '--cached']);
    expect(notARepo.ok).toBe(false);
    if (!notARepo.ok) expect(notARepo.error.message).toContain('not a git repository');
  });

  it('answers an empty tree with two empty lists instead of an error', async () => {
    const discovered = await discoverStructuralFiles({
      repositoryRoot: '/nowhere',
      listFiles: async () => ok([]),
    });
    if (!discovered.ok) throw new Error(discovered.error.message);
    expect(discovered.value).toEqual({ files: [], skippedPaths: [], skippedReasons: {} });
  });

  it('asks git which committed files exist, so ignored and uncommitted files stay out', async () => {
    const root = await repo({
      '.gitignore': 'ignored.ts\n',
      'a.ts': 'export const a = 1;\n',
      'ignored.ts': 'export const ignored = 1;\n',
      'untracked.ts': 'export const u = 1;\n',
      'notes.md': '# notes\n',
    });
    await run('git', ['init', '-q'], { cwd: root });
    await run('git', ['add', 'a.ts', '.gitignore'], { cwd: root });

    const discovered = await discoverStructuralFiles({ repositoryRoot: root });
    if (!discovered.ok) throw new Error(discovered.error.message);
    // `notes.md` was never `git add`ed, so discovery never saw it; the tracked
    // `.gitignore` is the one file the extension gate left out.
    expect(discovered.value).toEqual({
      files: ['a.ts'],
      skippedPaths: ['.gitignore'],
      skippedReasons: { '.gitignore': 'unsupported-extension' },
    });
  });

  it('refuses a directory git cannot read', async () => {
    // A path that does not exist makes Git fail before it can look at any parent, so
    // the refusal does not depend on whether the temp directory sits inside a repo.
    const missing = await mkdtemp(join(tmpdir(), 'structural-discovery-missing-'));
    await rm(missing, { recursive: true, force: true });
    const discovered = await discoverStructuralFiles({ repositoryRoot: missing });
    expect(discovered).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a checkout with no source files and passes a lister failure through', async () => {
    const { root, identity: head } = await committedRepo({ 'notes.md': '# notes\n' });
    const { store, writes } = fakeStore();

    const empty = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root });
    // The refusal carries the whole report in `details`, so even the storing path loses nothing.
    expect(empty).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: expect.stringContaining('(1 file skipped for having no source extension)'),
        details: { files: [], skippedPaths: ['notes.md'] },
      },
    });

    // A tree Git lists nothing for has no cause to name, so the message stays bare.
    const bare = await indexStructuralWorkspace({
      store,
      identity: head,
      repositoryRoot: root,
      listFiles: async () => ok([]),
    });
    expect(bare).toMatchObject({
      ok: false,
      error: { message: 'structural discovery found no source files under the repository root' },
    });

    const failed = await indexStructuralWorkspace({
      store,
      identity: head,
      repositoryRoot: root,
      listFiles: async () => ({ ok: false, error: appError('INVALID_INPUT', 'git is not installed') }),
    });
    expect(failed).toMatchObject({ ok: false, error: { message: 'git is not installed' } });
    expect(writes).toHaveLength(0);
  });

  it('indexes a clean checkout on the identity commit in one call', async () => {
    const { root, identity: head } = await committedRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'notes.md': '# notes\n',
    });
    const { store, writes } = fakeStore();

    const built = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root });
    if (!built.ok) throw new Error(built.error.message);
    expect(writes[0]?.records.map((record) => record.path)).toEqual(['src/a.ts', 'src/b.ts']);
    // The composite keeps the half discovery dropped, so a caller can see the coverage gap.
    expect(built.value.discovery.skippedPaths).toEqual(['notes.md']);
    expect(built.value.generation.fileCount).toBe(2);
    // The builder hands the report to the store, which is where a later reader finds it.
    expect(writes[0]?.skippedPaths).toEqual(['notes.md']);
  });

  it('refuses through the injected reader, so the gate is testable without Git', async () => {
    const root = await repo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const dirty = await indexStructuralWorkspace({
      store,
      identity,
      repositoryRoot: root,
      readWorktree: async () => ok({ head: identity.commit_sha, toplevel: root, dirty: true }),
    });
    expect(dirty).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(writes).toHaveLength(0);
  });

  it('refuses a dirty worktree, because its bytes are not in any commit yet', async () => {
    const { root, identity: head } = await committedRepo({ 'a.ts': 'export const a = 1;\n' });
    await writeFile(join(root, 'b.ts'), 'export const b = 2;\n', 'utf8');
    await run('git', ['add', 'b.ts'], { cwd: root });
    const { store, writes } = fakeStore();

    const dirty = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root });
    expect(dirty).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(writes).toHaveLength(0);
  });

  it('refuses a clean checkout of a different commit than the identity names', async () => {
    const { root, identity: head } = await committedRepo({ 'a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const wrong = await indexStructuralWorkspace({
      store,
      identity: { ...head, commit_sha: 'f'.repeat(40) },
      repositoryRoot: root,
    });
    expect(wrong).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(writes).toHaveLength(0);
  });

  it('refuses a subdirectory, whose relative paths would read as repository paths', async () => {
    const { root, identity: head } = await committedRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const { store, writes } = fakeStore();

    const subdir = await indexStructuralWorkspace({
      store,
      identity: head,
      repositoryRoot: join(root, 'src'),
    });
    expect(subdir).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(writes).toHaveLength(0);
  });

  it('exports only a bounded TRACEPARENT into structural Git listings and strips ambient variants (#136)', async () => {
    const { root } = await committedRepo({ 'a.ts': 'export const a = 1;\n' });
    const capture = await fakeGitCapture();
    const traceId = '4'.repeat(32);
    try {
      capture.setAmbient('00-' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-01');
      const listed = await gitListFilesZ(root, ['ls-files', '-z', '--cached'], MAX_GIT_LIST_BYTES, traceId);
      expect(listed.ok).toBe(true);
      expect(await capture.lines()).toEqual([expect.stringMatching(new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`))]);

      await capture.clear();
      const malformed = await gitListFilesZ(root, ['ls-files', '-z', '--cached'], MAX_GIT_LIST_BYTES, 'not-a-trace-id');
      expect(malformed.ok).toBe(true);
      expect(await capture.lines()).toEqual(['UPPER=']);

      await capture.clear();
      const untraced = await gitListFilesZ(root, ['ls-files', '-z', '--cached'], MAX_GIT_LIST_BYTES);
      expect(untraced.ok).toBe(true);
      expect(await capture.lines()).toEqual(['UPPER=']);
    } finally {
      await capture.restore();
    }
  });

  it('forwards the trace id through worktree probes and discovery, and injected callbacks receive it (#136)', async () => {
    const { root, identity: head } = await committedRepo({ 'a.ts': 'export const a = 1;\n' });
    const capture = await fakeGitCapture();
    const traceId = '5'.repeat(32);
    try {
      capture.setAmbient('00-' + 'c'.repeat(32) + '-' + 'd'.repeat(16) + '-01');
      const { store } = fakeStore();
      const traced = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root, traceId });
      if (!traced.ok) throw new Error(traced.error.message);
      const tracedLines = await capture.lines();
      expect(tracedLines).toHaveLength(4);
      for (const line of tracedLines) {
        expect(line).toMatch(new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`));
      }

      await capture.clear();
      const malformed = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root, traceId: 'not-a-trace-id' });
      if (!malformed.ok) throw new Error(malformed.error.message);
      expect(await capture.lines()).toEqual(['UPPER=', 'UPPER=', 'UPPER=', 'UPPER=']);

      await capture.clear();
      const untraced = await indexStructuralWorkspace({ store, identity: head, repositoryRoot: root });
      if (!untraced.ok) throw new Error(untraced.error.message);
      expect(await capture.lines()).toEqual(['UPPER=', 'UPPER=', 'UPPER=', 'UPPER=']);
    } finally {
      await capture.restore();
    }

    const listSeen: Array<string | undefined> = [];
    const discovered = await discoverStructuralFiles({
      repositoryRoot: root,
      traceId,
      listFiles: async (_repositoryRoot, forwardedTraceId) => {
        listSeen.push(forwardedTraceId);
        return ok(['a.ts']);
      },
    });
    if (!discovered.ok) throw new Error(discovered.error.message);
    expect(listSeen).toEqual([traceId]);

    const readSeen: Array<string | undefined> = [];
    const indexListSeen: Array<string | undefined> = [];
    const { store } = fakeStore();
    const indexed = await indexStructuralWorkspace({
      store,
      identity: head,
      repositoryRoot: root,
      traceId,
      readWorktree: async (_repositoryRoot, forwardedTraceId) => {
        readSeen.push(forwardedTraceId);
        return ok({ head: head.commit_sha, toplevel: root, dirty: false });
      },
      listFiles: async (_repositoryRoot, forwardedTraceId) => {
        indexListSeen.push(forwardedTraceId);
        return ok(['a.ts']);
      },
    });
    if (!indexed.ok) throw new Error(indexed.error.message);
    expect(readSeen).toEqual([traceId]);
    expect(indexListSeen).toEqual([traceId]);
  });
});

async function fakeGitCapture(): Promise<{
  setAmbient: (traceparent: string) => void;
  lines: () => Promise<string[]>;
  clear: () => Promise<void>;
  restore: () => Promise<void>;
}> {
  const { stdout: realGitOutput } = await run('sh', ['-c', 'command -v git']);
  const realGit = realGitOutput.trim();
  const binDir = await mkdtemp(join(tmpdir(), 'structural-index-bin-'));
  roots.push(binDir);
  const wrapper = join(binDir, 'git');
  const traceLog = join(binDir, 'trace.log');
  const quotedRealGit = `'${realGit.replaceAll("'", "'\\''")}'`;
  await writeFile(
    wrapper,
    `#!/bin/sh\n{\n  printf 'UPPER=%s\\n' "\${TRACEPARENT-}"\n  env | grep -i '^traceparent=' | grep -v '^TRACEPARENT=' || true\n} >> "$TRACE_LOG"\nexec ${quotedRealGit} "$@"\n`,
    'utf8',
  );
  await chmod(wrapper, 0o755);
  const previousPath = process.env.PATH;
  const previousUpper = process.env.TRACEPARENT;
  const previousLower = process.env.traceparent;
  const previousMixed = process.env.TraceParent;
  const previousLog = process.env.TRACE_LOG;
  process.env.PATH = `${binDir}${process.env.PATH === undefined ? '' : `${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`}`;
  process.env.TRACE_LOG = traceLog;
  await writeFile(traceLog, '', 'utf8');
  return {
    setAmbient: (traceparent: string): void => {
      process.env.TRACEPARENT = traceparent;
      process.env.traceparent = traceparent;
      process.env.TraceParent = traceparent;
    },
    lines: async (): Promise<string[]> => (await readFile(traceLog, 'utf8')).split('\n').slice(0, -1),
    clear: async (): Promise<void> => { await writeFile(traceLog, '', 'utf8'); },
    restore: async (): Promise<void> => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      if (previousLog === undefined) delete process.env.TRACE_LOG;
      else process.env.TRACE_LOG = previousLog;
    },
  };
}

describe('source extension coupling', () => {
  it('admits exactly the extensions the extractor table can extract', async () => {
    const extensions = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'];
    const root = await repo(Object.fromEntries(
      extensions.map((extension) => [`src/file.${extension}`, 'export const value = 1;\n']),
    ));
    await run('git', ['init', '-q'], { cwd: root });
    await run('git', ['add', 'src'], { cwd: root });

    const discovered = await discoverStructuralFiles({ repositoryRoot: root });
    if (!discovered.ok) throw new Error(discovered.error.message);
    expect(discovered.value.files).toEqual(extensions.map((extension) => `src/file.${extension}`).sort());
    expect(discovered.value.skippedPaths).toEqual([]);

    const extracted = await extractStructuralRecords({
      repositoryRoot: root,
      identity,
      files: discovered.value.files,
    });
    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value).toHaveLength(extensions.length);
  });
});
