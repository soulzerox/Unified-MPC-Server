import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTargetStateDigest,
  extractApprovalTargetPaths,
  MAX_TARGET_STATE_FILE_BYTES,
  type ComputeTargetStateDigestResult,
} from './approval-target-state.js';
import type { MutationKind } from './mutation-policy.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix = 'unified-target-state-'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function git(root: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  }).trim();
}

async function gitRepo(): Promise<string> {
  const root = await tempRoot('unified-target-state-git-');
  git(root, ['init', '-q']);
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  git(root, ['add', '--', 'a.txt']);
  git(root, ['commit', '-q', '-m', 'first']);
  return root;
}

async function fsDigest(
  root: string,
  input: Record<string, unknown>,
  toolName = 'write_file',
): Promise<ComputeTargetStateDigestResult> {
  return computeTargetStateDigest({
    toolName,
    input,
    mutationKind: 'bounded_write',
    workspaceRoot: root,
  });
}

async function gitDigest(
  root: string,
  args: readonly string[],
  mutationKind: MutationKind = 'bounded_write',
): Promise<ComputeTargetStateDigestResult> {
  return computeTargetStateDigest({
    toolName: 'git',
    input: { args },
    mutationKind,
    workspaceRoot: root,
  });
}

function digestOf(result: Awaited<ReturnType<typeof computeTargetStateDigest>>): string {
  if (!result.ok || !result.required) throw new Error('expected required target state');
  return result.state.digest;
}

describe('approval target state (#19 §14)', () => {
  it('produces a stable hash-only filesystem digest and encodes missing targets explicitly', async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
    const first = await fsDigest(root, { path: 'src/a.ts' });
    const second = await fsDigest(root, { path: 'src/a.ts' });
    expect(first.ok && first.required).toBe(true);
    expect(second).toEqual(first);
    if (!first.ok || !first.required) return;
    expect(Object.keys(first.state).sort()).toEqual(['algorithm', 'digest', 'kind', 'version']);
    expect(first.state.kind).toBe('filesystem');
    expect(first.state.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(first.state)).not.toContain('export const a');
    expect(JSON.stringify(first.state)).not.toContain(root);

    const missing = await fsDigest(root, { path: 'src/missing.ts' });
    expect(missing.ok && missing.required).toBe(true);
    expect(digestOf(missing)).not.toBe(first.state.digest);
  });

  it('returns only a hash for file and symlink targets, never content or destinations', async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, 'secret.txt'), 'super-secret-content');
    await symlink('secret.txt', path.join(root, 'link.txt'));
    const file = await fsDigest(root, { path: 'secret.txt' });
    const link = await fsDigest(root, { path: 'link.txt' });
    for (const result of [file, link]) {
      if (!result.ok || !result.required) throw new Error('expected required target state');
      const serialized = JSON.stringify(result.state);
      expect(serialized).not.toContain('super-secret-content');
      expect(serialized).not.toContain(root);
      expect(serialized).not.toContain('secret.txt');
      expect(Object.keys(result.state).sort()).toEqual(['algorithm', 'digest', 'kind', 'version']);
    }
    expect(digestOf(link)).not.toBe(digestOf(file));
  });

  it('returns unreadable for a path that cannot be resolved', async () => {
    const root = await tempRoot();
    await symlink('loop', path.join(root, 'loop'));
    expect(await fsDigest(root, { path: 'loop/child.ts' })).toEqual({ ok: false, reason: 'unreadable' });
    const fileAsParent = path.join(root, 'file');
    await writeFile(fileAsParent, 'not a directory');
    // A path whose parent is not a directory is treated as a missing target
    // rather than guessed, but an unreadable workspace root fails closed.
    expect(await fsDigest(root, { path: 'file/child.ts' })).toMatchObject({ ok: true, required: true });
  });

  it('changes the digest for every single-fact drift case', async () => {
    const cases: Array<{ name: string; target?: string; setup: (root: string) => Promise<void>; mutate: (root: string) => Promise<void> }> = [
      {
        name: 'file content modified',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one'),
        mutate: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'two'),
      },
      {
        name: 'file size changed',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one'),
        mutate: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one-and-more'),
      },
      {
        name: 'file mtime changed',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one'),
        mutate: async (root): Promise<void> => {
          const future = new Date(Date.now() + 60_000);
          await utimes(path.join(root, 'src/a.ts'), future, future);
        },
      },
      {
        name: 'file mode changed',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one'),
        mutate: (root): Promise<void> => chmod(path.join(root, 'src/a.ts'), 0o755),
      },
      {
        name: 'file replaced by directory',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'one'),
        mutate: async (root): Promise<void> => {
          await rm(path.join(root, 'src/a.ts'));
          await mkdir(path.join(root, 'src/a.ts'));
        },
      },
      {
        name: 'directory replaced by file',
        target: 'src/a.ts',
        setup: async (root): Promise<void> => {
          await rm(path.join(root, 'src/a.ts'), { recursive: true, force: true });
          await mkdir(path.join(root, 'src/a.ts'));
        },
        mutate: async (root): Promise<void> => {
          await rm(path.join(root, 'src/a.ts'), { recursive: true });
          await writeFile(path.join(root, 'src/a.ts'), 'now a file');
        },
      },
      {
        name: 'directory child added',
        target: 'src',
        setup: async (root): Promise<void> => { await writeFile(path.join(root, 'src/a.ts'), 'one'); },
        mutate: (root): Promise<void> => writeFile(path.join(root, 'src/b.ts'), 'two'),
      },
      {
        name: 'directory child removed',
        target: 'src',
        setup: async (root): Promise<void> => {
          await writeFile(path.join(root, 'src/a.ts'), 'one');
          await writeFile(path.join(root, 'src/b.ts'), 'two');
        },
        mutate: (root): Promise<void> => rm(path.join(root, 'src/b.ts')),
      },
      {
        name: 'symlink retargeted',
        target: 'link',
        setup: async (root): Promise<void> => {
          await writeFile(path.join(root, 'one'), '1');
          await writeFile(path.join(root, 'two'), '2');
          await symlink('one', path.join(root, 'link'));
        },
        mutate: async (root): Promise<void> => {
          await rm(path.join(root, 'link'));
          await symlink('two', path.join(root, 'link'));
        },
      },
      {
        name: 'parent directory symlink swapped',
        target: 'via/a.ts',
        setup: async (root): Promise<void> => {
          await mkdir(path.join(root, 'real-1'));
          await mkdir(path.join(root, 'real-2'));
          await writeFile(path.join(root, 'real-1/a.ts'), 'same');
          await writeFile(path.join(root, 'real-2/a.ts'), 'same');
          await symlink('real-1', path.join(root, 'via'));
        },
        mutate: async (root): Promise<void> => {
          await rm(path.join(root, 'via'));
          await symlink('real-2', path.join(root, 'via'));
        },
      },
      {
        name: 'containing directory replaced while target missing',
        target: 'dir/missing.ts',
        setup: async (root): Promise<void> => { await mkdir(path.join(root, 'dir')); },
        mutate: async (root): Promise<void> => {
          await mkdir(path.join(root, 'dir-replacement'));
          await rename(path.join(root, 'dir'), path.join(root, 'dir-old'));
          await rename(path.join(root, 'dir-replacement'), path.join(root, 'dir'));
        },
      },
      {
        name: 'missing target appears',
        setup: async (): Promise<void> => undefined,
        mutate: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'new'),
      },
      {
        name: 'existing target disappears',
        setup: (root): Promise<void> => writeFile(path.join(root, 'src/a.ts'), 'old'),
        mutate: (root): Promise<void> => rm(path.join(root, 'src/a.ts')),
      },
    ];
    for (const testCase of cases) {
      const root = await tempRoot('unified-target-state-drift-');
      await mkdir(path.join(root, 'src'), { recursive: true });
      await testCase.setup(root);
      const target = testCase.target ?? 'src/a.ts';
      const before = await fsDigest(root, { path: target });
      await testCase.mutate(root);
      const after = await fsDigest(root, { path: target });
      expect(before.ok && before.required, testCase.name).toBe(true);
      expect(after.ok && after.required, testCase.name).toBe(true);
      expect(digestOf(after), testCase.name).not.toBe(digestOf(before));
    }
  });

  it('binds the workspace root identity and fails closed when it is missing', async () => {
    const rootA = await tempRoot();
    const rootB = await tempRoot();
    for (const root of [rootA, rootB]) {
      await mkdir(path.join(root, 'src'));
      await writeFile(path.join(root, 'src/a.ts'), 'same');
    }
    expect(digestOf(await fsDigest(rootA, { path: 'src/a.ts' })))
      .not.toBe(digestOf(await fsDigest(rootB, { path: 'src/a.ts' })));
    const missing = await computeTargetStateDigest({
      toolName: 'write_file',
      input: { path: 'src/a.ts' },
      mutationKind: 'bounded_write',
      workspaceRoot: path.join(rootA, 'does-not-exist'),
    });
    expect(missing).toEqual({ ok: false, reason: 'unreadable' });
    const noRoot = await computeTargetStateDigest({
      toolName: 'write_file',
      input: { path: 'src/a.ts' },
      mutationKind: 'bounded_write',
    });
    expect(noRoot).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('caps directory entries, file bytes and target counts', async () => {
    const root = await tempRoot();
    const bigDir = path.join(root, 'big');
    await mkdir(bigDir);
    for (let index = 0; index < 201; index += 1) {
      await writeFile(path.join(bigDir, `f${index}`), '');
    }
    expect(await fsDigest(root, { path: 'big' }, 'delete_file')).toEqual({ ok: false, reason: 'unbounded' });

    const bigFile = path.join(root, 'large.bin');
    await writeFile(bigFile, Buffer.alloc(MAX_TARGET_STATE_FILE_BYTES + 1));
    expect(await fsDigest(root, { path: 'large.bin' })).toEqual({ ok: false, reason: 'unbounded' });

    const many = Array.from({ length: 65 }, (_, index) => ({ path: `src/${index}.ts` }));
    expect(await fsDigest(root, { files: many }, 'apply_patch')).toEqual({ ok: false, reason: 'unbounded' });

    const deep = Array.from({ length: 130 }, () => 'd').join('/');
    await mkdir(path.join(root, deep), { recursive: true });
    expect(await fsDigest(root, { path: `${deep}/file.ts` })).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('shares shell extraction for single-command path mutators and fails closed on ambiguity', async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/generated.ts'), 'one');
    expect(extractApprovalTargetPaths('shell', { executable: 'rm', arguments: ['src/generated.ts'] }))
      .toEqual(['src/generated.ts']);
    expect(extractApprovalTargetPaths('shell', { executable: '/bin/mv', arguments: ['a', 'b'] }))
      .toEqual(['a', 'b']);
    expect(extractApprovalTargetPaths('shell', { executable: 'cp', arguments: ['-r', 'a', 'b'] }))
      .toEqual(['a', 'b']);

    const rm = await computeTargetStateDigest({
      toolName: 'shell',
      input: { executable: 'rm', arguments: ['src/generated.ts'] },
      mutationKind: 'delete',
      workspaceRoot: root,
    });
    expect(rm.ok && rm.required && rm.state.kind).toBe('filesystem');
    await writeFile(path.join(root, 'src/generated.ts'), 'two');
    const rmAfter = await computeTargetStateDigest({
      toolName: 'shell',
      input: { executable: 'rm', arguments: ['src/generated.ts'] },
      mutationKind: 'delete',
      workspaceRoot: root,
    });
    expect(digestOf(rmAfter)).not.toBe(digestOf(rm));

    for (const input of [
      { executable: 'rm', arguments: ['*.ts'] },
      { executable: 'rm', arguments: ['--no-such-flag', 'src/a.ts'] },
      { executable: 'rm', arguments: ['$(find .)'] },
    ]) {
      expect(await computeTargetStateDigest({
        toolName: 'shell', input, mutationKind: 'delete', workspaceRoot: root,
      })).toEqual({ ok: false, reason: 'unbounded' });
    }
    for (const executable of ['python', 'pnpm']) {
      expect(await computeTargetStateDigest({
        toolName: 'shell',
        input: { executable, arguments: ['script.py'] },
        mutationKind: 'opaque_mutation',
        workspaceRoot: root,
      })).toEqual({ ok: true, required: false, state: undefined });
    }
  });

  it('returns no target state for reads and unsupported platforms', async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, 'a.ts'), 'one');
    expect(await computeTargetStateDigest({
      toolName: 'write_file',
      input: { path: 'a.ts' },
      mutationKind: 'read',
      workspaceRoot: root,
    })).toEqual({ ok: true, required: false, state: undefined });
    expect(await computeTargetStateDigest({
      toolName: 'write_file',
      input: { path: 'a.ts' },
      mutationKind: 'bounded_write',
      workspaceRoot: root,
      platform: 'win32',
    })).toEqual({ ok: false, reason: 'unsupported-platform' });
  });

  it('tracks Git identity, HEAD, index and worktree state', async () => {
    const root = await gitRepo();
    const initial = await gitDigest(root, ['status']);
    expect(initial.ok && initial.required && initial.state.kind).toBe('git');
    if (!initial.ok || !initial.required) return;
    expect(initial.state.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await gitDigest(root, ['status'])).toEqual(initial);

    await writeFile(path.join(root, 'a.txt'), 'two\n');
    const unstaged = await gitDigest(root, ['status']);
    expect(digestOf(unstaged)).not.toBe(initial.state.digest);

    await writeFile(path.join(root, 'a.txt'), 'three\n');
    const dirtyChanged = await gitDigest(root, ['status']);
    expect(digestOf(dirtyChanged)).not.toBe(digestOf(unstaged));

    await writeFile(path.join(root, 'untracked.txt'), 'one\n');
    const untracked = await gitDigest(root, ['status']);
    expect(digestOf(untracked)).not.toBe(digestOf(dirtyChanged));
    await writeFile(path.join(root, 'untracked.txt'), 'two\n');
    const untrackedChanged = await gitDigest(root, ['status']);
    expect(digestOf(untrackedChanged)).not.toBe(digestOf(untracked));
    await rm(path.join(root, 'untracked.txt'));

    git(root, ['add', '--', 'a.txt']);
    const staged = await gitDigest(root, ['status']);
    expect(digestOf(staged)).not.toBe(digestOf(unstaged));

    git(root, ['commit', '-q', '-m', 'second']);
    const committed = await gitDigest(root, ['status']);
    expect(digestOf(committed)).not.toBe(digestOf(staged));

    git(root, ['checkout', '-q', '-b', 'other']);
    const branch = await gitDigest(root, ['status']);
    expect(digestOf(branch)).not.toBe(digestOf(committed));

    git(root, ['checkout', '-q', '--detach', 'HEAD']);
    const detached = await gitDigest(root, ['status']);
    expect(digestOf(detached)).not.toBe(digestOf(branch));

    const moved = `${root}-moved`;
    roots.push(moved);
    await rename(root, moved);
    const relocated = await gitDigest(moved, ['status']);
    expect(digestOf(relocated)).not.toBe(digestOf(detached));

    const worktree = `${moved}-wt`;
    roots.push(worktree);
    git(moved, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    const linked = await gitDigest(worktree, ['status']);
    expect(linked.ok && linked.required && linked.state.kind).toBe('git');
    expect(digestOf(linked)).not.toBe(digestOf(detached));
    await writeFile(path.join(worktree, 'a.txt'), 'linked worktree change\n');
    const linkedUnstaged = await gitDigest(worktree, ['status']);
    expect(digestOf(linkedUnstaged)).not.toBe(digestOf(linked));
    git(worktree, ['add', '--', 'a.txt']);
    const linkedStaged = await gitDigest(worktree, ['status']);
    expect(digestOf(linkedStaged)).not.toBe(digestOf(linkedUnstaged));
    git(worktree, ['commit', '-q', '-m', 'linked commit']);
    const linkedCommitted = await gitDigest(worktree, ['status']);
    expect(digestOf(linkedCommitted)).not.toBe(digestOf(linkedStaged));
  });

  it('binds worktree bytes only under explicit Git path operands', async () => {
    const root = await gitRepo();
    await writeFile(path.join(root, 'a.txt'), 'dirty\n');
    await writeFile(path.join(root, 'untracked.txt'), 'one\n');
    const initial = await gitDigest(root, ['add', '--', 'a.txt']);
    expect(initial.ok && initial.required && initial.state.kind).toBe('composite');

    await writeFile(path.join(root, 'untracked.txt'), 'two\n');
    expect(digestOf(await gitDigest(root, ['add', '--', 'a.txt']))).toBe(digestOf(initial));

    await writeFile(path.join(root, 'a.txt'), 'changed\n');
    expect(digestOf(await gitDigest(root, ['add', '--', 'a.txt']))).not.toBe(digestOf(initial));
  });

  it('handles git -C directories and composite Git-plus-path documents', async () => {
    const root = await tempRoot();
    const nested = path.join(root, 'sub');
    await mkdir(nested);
    git(nested, ['init', '-q']);
    await writeFile(path.join(nested, 'file.ts'), 'one');
    git(nested, ['add', '--', 'file.ts']);

    const viaC = await computeTargetStateDigest({
      toolName: 'git',
      input: { args: ['-C', 'sub', 'status'] },
      mutationKind: 'bounded_write',
      workspaceRoot: root,
    });
    expect(viaC.ok && viaC.required && viaC.state.kind).toBe('git');

    const composite = await computeTargetStateDigest({
      toolName: 'git',
      input: { args: ['-C', 'sub', 'checkout', '--', 'file.ts'] },
      mutationKind: 'replace',
      workspaceRoot: root,
    });
    expect(composite.ok && composite.required && composite.state.kind).toBe('composite');
    await writeFile(path.join(nested, 'file.ts'), 'two');
    const compositeAfter = await computeTargetStateDigest({
      toolName: 'git',
      input: { args: ['-C', 'sub', 'checkout', '--', 'file.ts'] },
      mutationKind: 'replace',
      workspaceRoot: root,
    });
    expect(digestOf(compositeAfter)).not.toBe(digestOf(composite));

    for (const args of [
      ['--git-dir', '.git', 'status'],
      ['--work-tree=elsewhere', 'status'],
    ]) {
      expect(await computeTargetStateDigest({
        toolName: 'git',
        input: { args },
        mutationKind: 'bounded_write',
        workspaceRoot: root,
      })).toEqual({ ok: false, reason: 'unbounded' });
    }
    expect(await computeTargetStateDigest({
      toolName: 'git',
      input: { args: ['-C', 'absent-directory', 'status'] },
      mutationKind: 'bounded_write',
      workspaceRoot: root,
    })).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('forwards bounded trace ids to target-state Git probes and strips ambient traceparent when untraced', async () => {
    const root = await gitRepo();
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const binDir = await tempRoot('unified-target-state-bin-');
    const wrapper = path.join(binDir, 'git');
    const traceLog = path.join(binDir, 'trace.log');
    const quotedRealGit = `'${realGit.replaceAll("'", "'\\''")}'`;
    await writeFile(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "\${TRACEPARENT-}" >> "$TRACE_LOG"\nexec ${quotedRealGit} "$@"\n`,
      'utf8',
    );
    await chmod(wrapper, 0o755);

    const previousPath = process.env.PATH;
    const previousTraceparent = process.env.TRACEPARENT;
    const previousTraceLog = process.env.TRACE_LOG;
    const ambient = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const traceId = '4'.repeat(32);
    const readLines = async (): Promise<string[]> => (await readFile(traceLog, 'utf8')).split('\n').slice(0, -1);
    try {
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ''}`;
      process.env.TRACE_LOG = traceLog;
      process.env.TRACEPARENT = ambient;

      const traced = await computeTargetStateDigest({
        toolName: 'git',
        input: { args: ['status'] },
        mutationKind: 'bounded_write',
        workspaceRoot: root,
        traceId,
      });
      expect(traced.ok && traced.required && traced.state.kind).toBe('git');
      const tracedLines = await readLines();
      expect(tracedLines).toHaveLength(7);
      for (const line of tracedLines) {
        expect(line).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
      }

      for (const untracedId of [undefined, 'not-a-trace-id']) {
        await writeFile(traceLog, '', 'utf8');
        const untraced = await computeTargetStateDigest({
          toolName: 'git',
          input: { args: ['status'] },
          mutationKind: 'bounded_write',
          workspaceRoot: root,
          ...(untracedId === undefined ? {} : { traceId: untracedId }),
        });
        expect(untraced.ok && untraced.required && untraced.state.kind).toBe('git');
        const untracedLines = await readLines();
        expect(untracedLines).toHaveLength(7);
        expect(untracedLines.every((line) => line === '')).toBe(true);
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      if (previousTraceLog === undefined) delete process.env.TRACE_LOG;
      else process.env.TRACE_LOG = previousTraceLog;
    }
  });

  it('extracts Git path operands through the shared extractor', () => {
    expect(extractApprovalTargetPaths('git', { args: ['add', '--', 'src/a.ts'] })).toEqual(['src/a.ts']);
    expect(extractApprovalTargetPaths('shell', { executable: 'git', arguments: ['checkout', 'main'] })).toEqual([]);
    expect(extractApprovalTargetPaths('git', { args: ['--git-dir', '.git', 'status'] })).toEqual([]);
  });
});
