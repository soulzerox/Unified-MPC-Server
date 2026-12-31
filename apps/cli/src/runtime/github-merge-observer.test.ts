import { describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createGitHubApiReader,
  createGitHubMergeObservationPort,
  type GitHubApiReader,
} from './github-merge-observer.js';

const REPOSITORY = 'soulzerox/Unified-MPC-Server';
const HEAD = '1111111111111111111111111111111111111111';
const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MERGE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function pull(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 281,
    merged: true,
    merged_at: '2026-10-06T21:00:38Z',
    updated_at: '2026-10-06T21:00:39Z',
    merge_commit_sha: MERGE,
    head: { sha: HEAD },
    base: {
      ref: 'main',
      sha: BASE,
      repo: { full_name: REPOSITORY },
    },
    ...overrides,
  };
}

describe('createGitHubMergeObservationPort', () => {
  it('observes a normal merge from GitHub canonical PR and commit state', async () => {
    const get = vi.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/pulls/281')) return pull();
      if (path.endsWith(`/commits/${MERGE}`)) {
        return { sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }] };
      }
      throw new Error(`unexpected path ${path}`);
    });
    const observer = createGitHubMergeObservationPort({ get });

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toEqual({
      repository: REPOSITORY,
      pullRequest: 281,
      headSha: HEAD,
      baseBranch: 'main',
      baseSha: BASE,
      merged: true,
      mergeMethod: 'merge',
      mergeSha: MERGE,
      observedAt: '2026-10-06T21:00:38Z',
    });
    expect(get).toHaveBeenNthCalledWith(1, 'repos/soulzerox/Unified-MPC-Server/pulls/281');
    expect(get).toHaveBeenNthCalledWith(2, `repos/soulzerox/Unified-MPC-Server/commits/${MERGE}`);
  });

  it('does not invent a merge method when the commit graph cannot prove a normal merge', async () => {
    const github: GitHubApiReader = {
      async get(path): Promise<unknown> {
        if (path.endsWith('/pulls/281')) return pull();
        return { sha: MERGE, parents: [{ sha: BASE }] };
      },
    };
    const observer = createGitHubMergeObservationPort(github);

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toMatchObject({
      merged: true,
      mergeSha: MERGE,
    });
    const observed = await observer.observe({ repository: REPOSITORY, pullRequest: 281 });
    expect(observed.mergeMethod).toBeUndefined();
  });

  it('proves a squash merge from the single-parent commit GitHub labels with the PR number', async () => {
    const github: GitHubApiReader = {
      async get(path): Promise<unknown> {
        if (path.endsWith('/pulls/281')) return pull();
        return {
          sha: MERGE,
          parents: [{ sha: BASE }],
          commit: { message: 'Add the merge guard (#281)\n\nBody text.\n' },
        };
      },
    };
    const observer = createGitHubMergeObservationPort(github);

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toMatchObject({
      mergeMethod: 'squash',
      mergeSha: MERGE,
    });
  });

  it('proves squash when the base branch moved after the PR branched', async () => {
    const github: GitHubApiReader = {
      async get(path): Promise<unknown> {
        if (path.endsWith('/pulls/281')) return pull();
        return {
          sha: MERGE,
          parents: [{ sha: 'cccccccccccccccccccccccccccccccccccccccc' }],
          commit: { message: 'Add the merge guard (#281)\n' },
        };
      },
    };
    const observer = createGitHubMergeObservationPort(github);

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toMatchObject({
      mergeMethod: 'squash',
    });
  });

  it('does not prove squash from a single parent without the PR trailer', async () => {
    const github: GitHubApiReader = {
      async get(path): Promise<unknown> {
        if (path.endsWith('/pulls/281')) return pull();
        return {
          sha: MERGE,
          parents: [{ sha: BASE }],
          commit: { message: 'Add the merge guard\n' },
        };
      },
    };
    const observer = createGitHubMergeObservationPort(github);

    const observed = await observer.observe({ repository: REPOSITORY, pullRequest: 281 });
    expect(observed.mergeMethod).toBeUndefined();
  });

  it('proves a merge commit when the base branch moved after the PR branched', async () => {
    const github: GitHubApiReader = {
      async get(path): Promise<unknown> {
        if (path.endsWith('/pulls/281')) return pull();
        return {
          sha: MERGE,
          parents: [{ sha: 'cccccccccccccccccccccccccccccccccccccccc' }, { sha: HEAD }],
        };
      },
    };
    const observer = createGitHubMergeObservationPort(github);

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toMatchObject({
      mergeMethod: 'merge',
    });
  });

  it('returns stable provider time for an unmerged PR and does not inspect a commit', async () => {
    const get = vi.fn(async (): Promise<unknown> => pull({
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
      updated_at: '2026-10-06T20:58:00Z',
    }));
    const observer = createGitHubMergeObservationPort({ get });

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 })).resolves.toMatchObject({
      merged: false,
      observedAt: '2026-10-06T20:58:00Z',
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('fails closed on provider repository identity mismatch', async () => {
    const observer = createGitHubMergeObservationPort({
      async get(): Promise<unknown> {
        return pull({ base: { ref: 'main', sha: BASE, repo: { full_name: 'other/repository' } } });
      },
    });

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281 }))
      .rejects.toThrow('repository identity mismatch');
  });

  it('forwards the caller trace id to GitHub API reads (#136)', async () => {
    const traceId = '4'.repeat(32);
    const get = vi.fn(async (path: string, _options?: { readonly traceId?: string }): Promise<unknown> => {
      if (path.endsWith('/pulls/281')) {
        return pull({ merged: false, merged_at: null, merge_commit_sha: null });
      }
      throw new Error(`unexpected path ${path}`);
    });
    const observer = createGitHubMergeObservationPort({ get });

    await expect(observer.observe({ repository: REPOSITORY, pullRequest: 281, traceId }))
      .resolves.toMatchObject({ merged: false });
    expect(get).toHaveBeenCalledWith('repos/soulzerox/Unified-MPC-Server/pulls/281', { traceId });
  });
});

describe('createGitHubApiReader', () => {
  it('strips ambient traceparent variants from the gh api child environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'github-merge-gh-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'gh');
    await writeFile(
      wrapper,
      `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf '{"ok":true}\\n'\n`,
      'utf8',
    );
    await chmod(wrapper, 0o755);
    const previousPath = process.env.PATH;
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    const previousMixed = process.env.TraceParent;
    process.env.PATH = `${root}${previousPath === undefined ? '' : `${path.delimiter}${previousPath}`}`;
    process.env.TRACEPARENT = 'ambient-upper';
    process.env.traceparent = 'ambient-lower';
    process.env.TraceParent = 'ambient-mixed';
    try {
      await expect(createGitHubApiReader().get('repos/example/repo/pulls/1')).resolves.toEqual({ ok: true });
      const captured = await readFile(capture, 'utf8');
      expect(captured).not.toMatch(/traceparent=/i);

      const traceId = '4'.repeat(32);
      await expect(createGitHubApiReader().get('repos/example/repo/pulls/1', { traceId })).resolves.toEqual({ ok: true });
      expect(await readFile(capture, 'utf8'))
        .toMatch(new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01$`, 'm'));

      await expect(createGitHubApiReader().get('repos/example/repo/pulls/1', { traceId: 'not-a-trace-id' }))
        .resolves.toEqual({ ok: true });
      expect(await readFile(capture, 'utf8')).not.toMatch(/traceparent=/i);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      await rm(root, { recursive: true, force: true });
    }
  });
});
