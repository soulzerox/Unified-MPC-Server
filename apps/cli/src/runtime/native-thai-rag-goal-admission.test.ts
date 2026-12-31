import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { SqliteDatabase, SqliteWorkspaceRepository } from '@unified-mpc/storage';
import type { WorkspaceAdmissionReceipt } from '@unified-mpc/domain';
import { createStrictThaiRagGoalAdmissionProvider, type TrustedSourceGitRunner } from './native-thai-rag-goal-admission.js';

const execFileAsync = promisify(execFile);
const GOAL = '14fc20d1-5836-4faf-aed6-0df6a9633a38';
const PROJECT = 'ee83c457-0b79-49d7-937e-5c35aa91975d';
const NOW = Date.parse('2026-10-09T09:00:00.000Z');

function receipt(generation: number): WorkspaceAdmissionReceipt {
  return {
    admissionId: 'admission-1', projectId: PROJECT, workspaceId: GOAL, goalId: 'goal-1',
    workspaceKind: 'non_git', worktreeIdentity: 'opaque-worktree', branchName: 'goal/1',
    expectedWorkspaceHead: '1'.repeat(40), observedWorkspaceHead: '1'.repeat(40),
    baseRef: 'origin/main', expectedBaseSha: '2'.repeat(40), resolvedBaseSha: '2'.repeat(40),
    mergeBaseSha: '2'.repeat(40), dirtyState: 'clean', dirtyFingerprint: 'clean',
    checkpointId: 'checkpoint-1', checkpointRevision: 1, writeLeaseGeneration: generation,
    runtimeDeploymentId: 'deploy-1', runtimeGeneration: 'gen-1', runtimeBuildVersion: '4.61.0',
    runtimeBuildDirty: false, runtimeProtocolGeneration: 1,
    runtimeStartedAt: '2026-10-09T08:00:00.000Z', workflowVersion: 1,
    admissionGeneration: 1, createdAt: '2026-10-09T08:00:00.000Z',
  };
}

describe('strict-only Thai-RAG trusted Goal workspace admission scopes', () => {
  it('allows projects but denies unadmitted goals; accepts valid lease+receipt, then fences invalidated or expired admissions', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'fd3-snapshot-identity-'));
    const snapshotRoot = path.join(base, 'snapshot');
    const replacementRoot = path.join(base, 'replacement');
    await mkdir(snapshotRoot);
    await mkdir(replacementRoot);
    const rootIdentity = createHash('sha256').update(await realpath(snapshotRoot)).digest('hex');
    const db = new SqliteDatabase(':memory:');
    const registry = new SqliteWorkspaceRepository(db);
    let now = NOW;
    try {
      await registry.insert({ id: PROJECT, displayName: 'Project', rootPath: '/tmp/project',
        realRootPath: '/tmp/project', createdAt: new Date(0).toISOString() });
      await registry.insert({ id: GOAL, displayName: 'Goal', rootPath: snapshotRoot,
        realRootPath: snapshotRoot, createdAt: new Date(0).toISOString(),
        lifecycleKind: 'goal', goalId: 'goal-1', goalWorkspaceKind: 'snapshot' });
      const authorized = createStrictThaiRagGoalAdmissionProvider(registry, () => now);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      const writer = await registry.acquireGoalWriterLease(
        GOAL, 'lease-1', 'owner-1', '2026-10-09T08:00:00.000Z', '2026-10-09T10:00:00.000Z',
      );
      expect(writer).not.toBeNull();
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      const validReceipt = { ...receipt(writer!.generation), worktreeIdentity: rootIdentity };
      expect(await registry.compareAndSwapAdmissionReceipt(GOAL, 0, writer!.generation, validReceipt)).toBe(true);
      expect((await authorized()).map(x => x.id).sort()).toEqual([GOAL, PROJECT].sort());
      // #210 §13: the strict FD3 mapping must carry the Goal identity, or the
      // adapter sends every strict Goal down the plain-checkout branch.
      const admitted = await authorized();
      expect(admitted.find(x => x.id === GOAL))
        .toMatchObject({ lifecycleKind: 'goal', goalId: 'goal-1' });
      expect(admitted.find(x => x.id === PROJECT) ?? {}).not.toHaveProperty('lifecycleKind');
      // An attacker replaces a registered snapshot root with a symlink to an
      // unrelated directory without changing receipt, lease, or SQLite epoch.
      await rename(snapshotRoot, path.join(base, 'parked'));
      await symlink(replacementRoot, snapshotRoot);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      await rm(snapshotRoot);
      await rename(path.join(base, 'parked'), snapshotRoot);
      expect((await authorized()).map(x => x.id).sort()).toEqual([GOAL, PROJECT].sort());
      expect(await registry.invalidateAdmissionReceipt(GOAL, 1, 'unsafe', '2026-10-09T08:30:00.000Z')).toBe(true);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      db.connection.prepare('UPDATE workspace_admission_receipts SET receipt_json = ? WHERE workspace_id = ?')
        .run(JSON.stringify({ ...validReceipt, expiresAt: '2026-10-09T08:59:00.000Z' }), GOAL);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      db.connection.prepare('UPDATE workspace_admission_receipts SET receipt_json = ? WHERE workspace_id = ?')
        .run(JSON.stringify({ ...validReceipt, goalId: 'another-goal' }), GOAL);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      db.connection.prepare('UPDATE workspace_admission_receipts SET receipt_json = ? WHERE workspace_id = ?')
        .run(JSON.stringify(validReceipt), GOAL);
      now = Date.parse('2026-10-09T10:01:00.000Z');
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      now = NOW;
      expect(await registry.releaseGoalWriterLease(GOAL, 'lease-1', writer!.generation)).toBe(true);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
    } finally { db.close(); await rm(base, { recursive: true, force: true }); }
  });

  it('rejects Git worktree Goal HEAD and branch drift with intact SQLite receipt/lease, preserving unrelated projects', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fd3-source-head-test-'));
    const db = new SqliteDatabase(':memory:');
    const registry = new SqliteWorkspaceRepository(db);
    let head = '1'.repeat(40);
    let branch = 'goal/1';
    let fail = false;
    let status = '';
    let indexFlags = 'H tracked.ts\0';
    let commonDir = path.join(root, 'git-common-a');
    const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
    const runner: TrustedSourceGitRunner = {
      async run(args): Promise<{ exitCode: number; stdout: string; stderr: string }> {
        if (fail) return { exitCode: 1, stdout: '', stderr: 'Git unavailable' };
        const op = args.join(' ');
        return {
          exitCode: 0,
          stdout: op.includes('--git-common-dir') ? commonDir + '\n'
            : op.includes('--show-toplevel') ? root + '\n'
            : op.includes('HEAD^{commit}') ? head + '\n'
              : op.includes('--porcelain=v1') ? status
                : op.includes('ls-files -v -z') ? indexFlags
                  : branch + '\n',
          stderr: '',
        };
      },
    };
    try {
      await mkdir(commonDir);
      const initialCommon = await stat(commonDir, { bigint: true });
      const commonFilesystemIdentity = digest(`${initialCommon.dev}:${initialCommon.ino}`);
      await registry.insert({ id: PROJECT, displayName: 'Project',
        rootPath: path.join(root, 'project'), realRootPath: path.join(root, 'project'),
        createdAt: new Date(0).toISOString() });
      await registry.insert({ id: GOAL, displayName: 'Goal',
        rootPath: root, realRootPath: root, createdAt: new Date(0).toISOString(),
        lifecycleKind: 'goal', goalId: 'goal-1',
        goalWorkspaceKind: 'git_worktree', branchName: 'goal/1' });
      const lease = await registry.acquireGoalWriterLease(
        GOAL, 'lease-1', 'owner-1', '2026-10-09T08:00:00.000Z', '2026-10-09T10:00:00.000Z',
      );
      expect(lease).not.toBeNull();
      expect(await registry.compareAndSwapAdmissionReceipt(
        GOAL, 0, lease!.generation, { ...receipt(lease!.generation), workspaceKind: 'git',
          repositoryIdentity: digest(commonDir), gitCommonDirIdentity: digest(commonDir),
          gitCommonDirFilesystemIdentity: commonFilesystemIdentity,
          worktreeIdentity: digest(root) },
      )).toBe(true);
      const authorized = createStrictThaiRagGoalAdmissionProvider(registry, () => NOW, runner);
      expect((await authorized()).map(x => x.id).sort()).toEqual([GOAL, PROJECT].sort());
      commonDir = path.join(root, 'git-common-b');
      await mkdir(commonDir);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      commonDir = path.join(root, 'git-common-a');
      status = '?? unknown.ts\0';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      status = 'M  staged.ts\0';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      status = ' M modified.ts\0';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      status = '';
      indexFlags = 'h tracked.ts\0';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      indexFlags = 'S tracked.ts\0';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      indexFlags = 'H tracked.ts\0';
      head = '3'.repeat(40);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      head = '1'.repeat(40);
      branch = 'another/branch';
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      branch = 'goal/1';
      fail = true;
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      fail = false;
      // Even replacing the directory at exactly the same canonical path
      // must not let stale admissions authorize a different repository.
      await rename(commonDir, path.join(root, 'old-common-directory'));
      await mkdir(commonDir);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      // Invalid registered branch identity cannot be restored by the Git reader.
      db.connection.prepare('UPDATE workspaces SET branch_name = ? WHERE id = ?').run('goal/other', GOAL);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
      db.connection.prepare('UPDATE workspaces SET branch_name = ? WHERE id = ?').run('goal/1', GOAL);
      db.connection.prepare('UPDATE workspace_admission_receipts SET receipt_json = ? WHERE workspace_id = ?')
        .run(JSON.stringify({ ...receipt(lease!.generation), dirtyState: 'dirty' }), GOAL);
      expect((await authorized()).map(x => x.id)).toEqual([PROJECT]);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });

  it('strips ambient traceparent variants from trusted source Git attestation spawns (#136)', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'fd3-trace-git-'));
    const repo = path.join(base, 'repo');
    await mkdir(repo);
    const realGit = (await execFileAsync('sh', ['-c', 'command -v git'])).stdout.trim();
    const git = async (...args: string[]): Promise<string> =>
      (await execFileAsync('git', args, { cwd: repo })).stdout.trim();
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.invalid');
    await git('config', 'commit.gpgsign', 'false');
    await writeFile(path.join(repo, 'README.md'), 'base\n');
    await git('add', 'README.md');
    await git('commit', '-qm', 'base');
    const head = await git('rev-parse', 'HEAD');
    const canonicalRoot = await realpath(repo);
    const commonDir = await realpath(path.resolve(repo, await git('rev-parse', '--git-common-dir')));
    const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
    const inode = await stat(commonDir, { bigint: true });

    const binDir = await mkdtemp(path.join(base, 'bin-'));
    const capture = path.join(base, 'capture');
    const wrapper = path.join(binDir, 'git');
    const quotedRealGit = `'${realGit.replaceAll("'", "'\\''")}'`;
    await writeFile(
      wrapper,
      `#!/bin/sh\n{\n  env | grep -i '^traceparent=' || true\n  printf 'PROMPT=%s LOCKS=%s\\n' "$GIT_TERMINAL_PROMPT" "$GIT_OPTIONAL_LOCKS"\n} >> '${capture}'\nexec ${quotedRealGit} "$@"\n`,
      'utf8',
    );
    await chmod(wrapper, 0o755);
    const previousPath = process.env.PATH;
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    const previousMixed = process.env.TraceParent;
    process.env.PATH = `${binDir}${previousPath === undefined ? '' : `${path.delimiter}${previousPath}`}`;
    process.env.TRACEPARENT = 'ambient-upper';
    process.env.traceparent = 'ambient-lower';
    process.env.TraceParent = 'ambient-mixed';

    const db = new SqliteDatabase(':memory:');
    const registry = new SqliteWorkspaceRepository(db);
    try {
      await registry.insert({ id: PROJECT, displayName: 'Project',
        rootPath: path.join(base, 'project'), realRootPath: path.join(base, 'project'),
        createdAt: new Date(0).toISOString() });
      await registry.insert({ id: GOAL, displayName: 'Goal',
        rootPath: canonicalRoot, realRootPath: canonicalRoot,
        createdAt: new Date(0).toISOString(),
        lifecycleKind: 'goal', goalId: 'goal-1',
        goalWorkspaceKind: 'git_worktree', branchName: 'main' });
      const lease = await registry.acquireGoalWriterLease(
        GOAL, 'lease-trace', 'owner-trace', '2026-10-09T08:00:00.000Z', '2026-10-09T10:00:00.000Z',
      );
      expect(lease).not.toBeNull();
      expect(await registry.compareAndSwapAdmissionReceipt(
        GOAL, 0, lease!.generation, {
          ...receipt(lease!.generation),
          workspaceKind: 'git',
          branchName: 'main',
          expectedWorkspaceHead: head,
          observedWorkspaceHead: head,
          repositoryIdentity: digest(commonDir),
          gitCommonDirIdentity: digest(commonDir),
          gitCommonDirFilesystemIdentity: digest(`${inode.dev}:${inode.ino}`),
          worktreeIdentity: digest(canonicalRoot),
        },
      )).toBe(true);
      const authorized = createStrictThaiRagGoalAdmissionProvider(registry, () => NOW);
      expect((await authorized()).map((x) => x.id).sort()).toEqual([GOAL, PROJECT].sort());
      const captured = await readFile(capture, 'utf8');
      expect(captured).not.toMatch(/traceparent=/i);
      expect(captured).toContain('PROMPT=0 LOCKS=0');
    } finally {
      db.close();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rejects clock uncertainty, malformed admission and fails closed on SQLite read exceptions', async () => {
    const db = new SqliteDatabase(':memory:');
    const registry = new SqliteWorkspaceRepository(db);
    try {
      await registry.insert({ id: GOAL, displayName: 'Goal', rootPath: '/tmp/goal',
        realRootPath: '/tmp/goal', createdAt: new Date(0).toISOString(),
        lifecycleKind: 'goal', goalId: 'goal-1' });
      await expect(createStrictThaiRagGoalAdmissionProvider(registry, () => NaN)()).rejects.toThrow('thai_rag_admission_clock_unavailable');
      const authorized = createStrictThaiRagGoalAdmissionProvider(registry, () => NOW);
      expect(await authorized()).toEqual([]);
      const erroring = createStrictThaiRagGoalAdmissionProvider({
        list: () => registry.list(),
        getAdmissionReceipt: async () => { throw new Error('sqlite_locked'); },
      }, () => NOW);
      await expect(erroring()).resolves.toEqual([]); // no lease, no read required
      await registry.acquireGoalWriterLease(
        GOAL, 'lease-1', 'owner-1', '2026-10-09T08:00:00.000Z', '2026-10-09T10:00:00.000Z',
      );
      await expect(erroring()).rejects.toThrow('sqlite_locked');
    } finally { db.close(); }
  });
});
