import { describe, expect, it } from 'vitest';
import type { GitRunOptions, GitRunResult, GitRunner } from './git-runner.js';
import { GitAdapter } from './git-adapter.js';

class FakeGitRunner implements GitRunner {
  public readonly calls: { args: readonly string[]; cwd: string; options?: GitRunOptions }[] = [];
  public constructor(private readonly result: GitRunResult) {}

  public async run(args: readonly string[], cwd: string, options?: GitRunOptions): Promise<GitRunResult> {
    this.calls.push({ args, cwd, ...(options === undefined ? {} : { options }) });
    return this.result;
  }
}

describe('GitAdapter', () => {
  it('uses direct read-only status arguments and parses porcelain output', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: ' M file.txt\0', stderr: '' });
    const result = await new GitAdapter(runner).status('C:\\workspace');

    expect(result).toMatchObject({ ok: true, value: { entries: [{ path: 'file.txt', kind: 'modified' }] } });
    expect(runner.calls).toEqual([{ args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd: 'C:\\workspace' }]);
  });

  it('queries the current branch name', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: 'main\n', stderr: '' });
    const result = await new GitAdapter(runner).branch('C:\\workspace');

    expect(result).toEqual({ ok: true, value: 'main' });
    expect(runner.calls).toEqual([{ args: ['branch', '--show-current'], cwd: 'C:\\workspace' }]);
  });

  it('resolves the authoritative remote default branch instead of the cached symbolic ref', async () => {
    const calls: { args: readonly string[]; cwd: string }[] = [];
    const runner: GitRunner = {
      async run(args: readonly string[], cwd: string): Promise<GitRunResult> {
        calls.push({ args, cwd });
        return args[0] === 'remote'
          ? { exitCode: 0, stdout: 'https://example.test/repository.git\n', stderr: '' }
          : { exitCode: 0, stdout: 'ref: refs/heads/production\tHEAD\n012345\tHEAD\n', stderr: '' };
      },
    };

    await expect(new GitAdapter(runner).defaultBranch('C:\\workspace')).resolves.toEqual({ ok: true, value: 'production' });
    expect(calls).toEqual([{
      args: ['remote', 'get-url', '--push', '--all', 'origin'],
      cwd: 'C:\\workspace',
    }, {
      args: ['ls-remote', '--symref', 'https://example.test/repository.git', 'HEAD'],
      cwd: 'C:\\workspace',
    }]);
  });

  it('resolves every configured push URL before checking default branches', async () => {
    const calls: { args: readonly string[]; cwd: string }[] = [];
    const runner: GitRunner = {
      async run(args: readonly string[], cwd: string): Promise<GitRunResult> {
        calls.push({ args, cwd });
        if (args[0] === 'remote') return { exitCode: 0, stdout: 'repo-a\nrepo-b\n', stderr: '' };
        const branch = args[2] === 'repo-a' ? 'trunk' : 'main';
        return { exitCode: 0, stdout: `ref: refs/heads/${branch}\tHEAD\n012345\tHEAD\n`, stderr: '' };
      },
    };

    await expect(new GitAdapter(runner).defaultBranches('C:\\workspace', 'origin')).resolves.toEqual({
      ok: true,
      value: ['trunk', 'main'],
    });
    expect(calls).toHaveLength(3);
  });

  it('reads an exact published goal branch from every configured push target without using FETCH_HEAD', async () => {
    const sha = 'a'.repeat(40);
    const calls: readonly string[][] = [];
    const mutableCalls = calls as string[][];
    const runner: GitRunner = {
      async run(args: readonly string[]): Promise<GitRunResult> {
        mutableCalls.push([...args]);
        if (args[0] === 'check-ref-format') return { exitCode: 0, stdout: '', stderr: '' };
        if (args[0] === 'config') return { exitCode: 1, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--git-path') return { exitCode: 0, stdout: '.git/hooks\n', stderr: '' };
        if (args[0] === 'remote') return { exitCode: 0, stdout: 'https://example.test/repository.git\n', stderr: '' };
        if (args[0] === 'ls-remote') return { exitCode: 0, stdout: `${sha}\trefs/heads/codex/goal-1\n`, stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    };

    await expect(new GitAdapter(runner).remoteBranchSha('C:\\workspace', 'origin', 'codex/goal-1')).resolves.toEqual({
      ok: true,
      value: sha,
    });
    expect(calls[0]).toEqual(['check-ref-format', 'refs/heads/codex/goal-1']);
    expect(calls.some((args) => args[0] === 'config' && args.includes('core.sshCommand'))).toBe(true);
    expect(calls.slice(-3)).toEqual([
      ['rev-parse', '--git-path', 'hooks'],
      ['remote', 'get-url', '--push', '--all', 'origin'],
      ['ls-remote', '--heads', 'https://example.test/repository.git', 'refs/heads/codex/goal-1'],
    ]);
    expect(calls.flat()).not.toContain('FETCH_HEAD');
  });

  it('runs a guarded rebase only from the exact clean branch/head and an existing recovery ref', async () => {
    const oldHead = '1'.repeat(40);
    const oldBase = '2'.repeat(40);
    const newBase = '3'.repeat(40);
    const newHead = '4'.repeat(40);
    let headReads = 0;
    const calls: string[][] = [];
    const runner: GitRunner = {
      async run(args: readonly string[]): Promise<GitRunResult> {
        calls.push([...args]);
        if (args[0] === 'config') return { exitCode: 1, stdout: '', stderr: '' };
        if (args[0] === 'branch') return { exitCode: 0, stdout: 'codex/goal-1\n', stderr: '' };
        if (args[0] === 'rev-parse') {
          if ((args[2] ?? '').startsWith('refs/unified-mpc/recovery/')) {
            return { exitCode: 0, stdout: `${oldHead}\n`, stderr: '' };
          }
          headReads += 1;
          return { exitCode: 0, stdout: `${headReads === 1 ? oldHead : newHead}\n`, stderr: '' };
        }
        if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
        if (args.includes('rebase')) return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    };

    await expect(new GitAdapter(runner).guardedRebase('C:\\workspace', {
      expectedBranch: 'codex/goal-1',
      oldHead,
      oldBaseSha: oldBase,
      newBaseSha: newBase,
      recoveryRef: 'refs/unified-mpc/recovery/rebase/operation-1',
    })).resolves.toEqual({ ok: true, value: { status: 'completed', newHead } });
    expect(calls.find((args) => args.includes('rebase'))).toEqual([
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgSign=false',
      '-c', 'submodule.recurse=false',
      'rebase', '--no-autostash', '--onto', newBase, oldBase,
    ]);
  });

  it('bounds diff output and keeps the path as a separate argument', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: '0123456789', stderr: '' });
    const result = await new GitAdapter(runner).diff('C:\\workspace', { path: 'src\\space file.txt', maxBytes: 5 });

    expect(result).toEqual({ ok: true, value: { patch: '01234', truncated: true } });
    expect(runner.calls[0]).toEqual({
      args: ['diff', '--no-ext-diff', '--no-color', '--', 'src\\space file.txt'],
      cwd: 'C:\\workspace',
    });
  });

  it('parses bounded structured log records', async () => {
    const runner = new FakeGitRunner({
      exitCode: 0,
      stdout: 'abc\u001fname\u001f2026-08-10T10:00:00Z\u001fsubject\u001e',
      stderr: '',
    });
    const result = await new GitAdapter(runner).log('C:\\workspace', { maxCommits: 3 });

    expect(result).toEqual({
      ok: true,
      value: { entries: [{ hash: 'abc', author: 'name', date: '2026-08-10T10:00:00Z', subject: 'subject' }], truncated: false },
    });
    expect(runner.calls[0]?.args).toEqual(['log', '--no-color', '--format=%H%x1f%an%x1f%aI%x1f%s%x1e', '-n', '3', '--']);
  });

  it('returns stdout, stderr, and a non-zero exit code for a failing git command', async () => {
    const runner = new FakeGitRunner({ exitCode: 1, stdout: '', stderr: 'nothing to commit' });
    const result = await new GitAdapter(runner).run('C:\\workspace', ['commit', '-m', 'empty']);

    expect(result).toEqual({ ok: true, value: { exitCode: 1, stdout: '', stderr: 'nothing to commit' } });
    expect(runner.calls).toEqual([{
      args: ['commit', '-m', 'empty'],
      cwd: 'C:\\workspace',
      options: { timeoutMs: 60_000 },
    }]);
  });

  it('forwards cancellation to every MCP-exposed Git command', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new GitAdapter(runner);
    const signal = new AbortController().signal;

    await adapter.status('C:\\workspace', signal);
    await adapter.diff('C:\\workspace', {}, signal);
    await adapter.log('C:\\workspace', {}, signal);
    await adapter.run('C:\\workspace', ['status'], undefined, signal);

    expect(runner.calls.map((call) => call.options?.signal)).toEqual([signal, signal, signal, signal]);
  });

  it('forwards invocation trace ids to every MCP-exposed Git command', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new GitAdapter(runner);
    const traceId = '4'.repeat(32);

    await adapter.status('C:\\workspace', undefined, traceId);
    await adapter.diff('C:\\workspace', {}, undefined, traceId);
    await adapter.log('C:\\workspace', {}, undefined, traceId);
    await adapter.run('C:\\workspace', ['status'], undefined, undefined, traceId);

    expect(runner.calls.map((call) => call.options?.traceId)).toEqual([traceId, traceId, traceId, traceId]);
  });

  it('forwards invocation trace ids through push safety, default branch, preflight, and publish spawns', async () => {
    const traceId = '4'.repeat(32);
    const sha = 'a'.repeat(40);
    const calls: { args: readonly string[]; options?: GitRunOptions }[] = [];
    const runner: GitRunner = {
      async run(args: readonly string[], _cwd: string, options?: GitRunOptions): Promise<GitRunResult> {
        calls.push({ args, ...(options === undefined ? {} : { options }) });
        if (args[0] === 'config') return { exitCode: 1, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--git-path') return { exitCode: 0, stdout: '.git/hooks\n', stderr: '' };
        if (args[0] === 'remote') return { exitCode: 0, stdout: 'git@example.test:repository.git\n', stderr: '' };
        if (args[0] === 'ls-remote') {
          return args.includes('HEAD')
            ? { exitCode: 0, stdout: `ref: refs/heads/main\tHEAD\n${sha}\tHEAD\n`, stderr: '' }
            : { exitCode: 0, stdout: `${sha}\t${args[args.length - 1]}\n`, stderr: '' };
        }
        if (args[0] === 'check-ref-format') return { exitCode: 0, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${sha}\n`, stderr: '' };
        if (args[0] === 'push') return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    };
    const adapter = new GitAdapter(runner);

    await expect(adapter.validatePushSafety('C:\\workspace', 'origin', { traceId })).resolves.toMatchObject({ ok: true });
    await expect(adapter.defaultBranches('C:\\workspace', 'origin', traceId)).resolves.toMatchObject({ ok: true });
    await expect(adapter.publishPreflight('C:\\workspace', 'origin', 'feature', { traceId })).resolves.toMatchObject({ ok: true });
    await expect(adapter.publish('C:\\workspace', {
      remote: 'origin',
      branch: 'feature',
      expectedSha: sha,
    }, { traceId })).resolves.toMatchObject({ ok: true });

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map((call) => call.options?.traceId)).toEqual(calls.map(() => traceId));
  });

  it('rejects an empty git argv', async () => {
    const runner = new FakeGitRunner({ exitCode: 0, stdout: '', stderr: '' });
    await expect(new GitAdapter(runner).run('C:\\workspace', [])).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(runner.calls).toEqual([]);
  });

  it('maps a non-repository exit to a structured error', async () => {
    const runner = new FakeGitRunner({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' });

    await expect(new GitAdapter(runner).status('C:\\workspace')).resolves.toMatchObject({
      ok: false,
      error: { code: 'GIT_NOT_REPOSITORY' },
    });
  });
});
