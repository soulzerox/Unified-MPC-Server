import { describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appError, err, ok } from '@unified-mpc/domain';
import type { McpTraceMetadata } from '@unified-mpc/extensions';
import {
  BUILTIN_GUARDED_MERGE_PROVIDER,
  createBuiltinGuardedMergeDispatchPort,
  createGitHubMergeApi,
  createGuardedMergeDispatchPort,
  resolveGuardedMergeProviderServer,
} from './guarded-merge-provider.js';

const subject = {
  repository: 'soulzerox/Unified-MPC-Server',
  pullRequest: 278,
  headSha: '1'.repeat(40),
  baseBranch: 'main',
};

function description(tools: readonly string[] = ['merge_pull_request']): ReturnType<typeof ok> {
  return ok({
    server: 'github',
    enabled: true,
    connected: true,
    provenance: {
      source: 'test',
      trustTier: 'external' as const,
      namespace: 'mcp:github',
      descriptorFingerprint: 'a'.repeat(64),
      catalogFingerprint: 'b'.repeat(64),
      drift: { status: 'none' as const },
    },
    tools: tools.map((name) => ({
      name,
      qualifiedName: `mcp:github/${name}`,
      description: name,
      inputSchema: name === 'merge_pull_request'
        ? {
            type: 'object',
            properties: {
              owner: { type: 'string' },
              repo: { type: 'string' },
              pullNumber: { type: 'number' },
              merge_method: { type: 'string' },
              expectedHeadSha: { type: 'string' },
            },
            required: ['owner', 'repo', 'pullNumber'],
          }
        : undefined,
    })),
  });
}

describe('createGuardedMergeDispatchPort', () => {
  it('binds the external merge call to the exact verified head and live MCP contract fingerprints', async () => {
    const callMcpTool = vi.fn(async () => ok({ merged: true }));
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(); },
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' })).resolves.toBeUndefined();

    expect(callMcpTool).toHaveBeenCalledWith({
      server: 'github',
      tool: 'merge_pull_request',
      arguments: {
        owner: 'soulzerox',
        repo: 'Unified-MPC-Server',
        pullNumber: subject.pullRequest,
        merge_method: 'merge',
        expectedHeadSha: subject.headSha,
      },
      descriptorFingerprint: 'a'.repeat(64),
      catalogFingerprint: 'b'.repeat(64),
    });
  });

  it('fails closed when the configured child server does not expose the merge tool', async () => {
    const callMcpTool = vi.fn();
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(['get_pr_info']); },
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' }))
      .rejects.toThrow('does not expose merge_pull_request');
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('passes the policy merge method to the child provider', async () => {
    const callMcpTool = vi.fn(async () => ok({ merged: true }));
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(); },
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'squash' })).resolves.toBeUndefined();

    expect(callMcpTool).toHaveBeenCalledWith(expect.objectContaining({
      arguments: expect.objectContaining({ merge_method: 'squash' }),
    }));
  });

  it('fails closed before child dispatch when the repository is not in owner/repo form', async () => {
    const callMcpTool = vi.fn();
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(); },
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({
      receiptRef: 'receipt-278',
      subject: { ...subject, repository: 'invalid-repository' },
      mergeMethod: 'merge',
    })).rejects.toThrow('must use owner/repo form');
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('fails closed when the child merge provider rejects the exact-head call', async () => {
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(); },
      async callMcpTool() {
        return err(appError('CONFLICT', 'head changed'));
      },
    }, () => 'github');

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' })).rejects.toThrow('head changed');
  });
});

describe('built-in GitHub merge provider', () => {
  const invocation = {
    repository: subject.repository,
    pullRequest: subject.pullRequest,
    headSha: subject.headSha,
    method: 'merge' as const,
  };

  it('merges through the authenticated GitHub CLI with the exact expected head', async () => {
    const run = vi.fn(async () => JSON.stringify({ merged: true, sha: '2'.repeat(40) }));
    const api = createGitHubMergeApi(run);

    await expect(api.merge(invocation)).resolves.toBeUndefined();

    expect(run).toHaveBeenCalledWith([
      'api',
      '--method',
      'PUT',
      '-H',
      'Accept: application/vnd.github+json',
      'repos/soulzerox/Unified-MPC-Server/pulls/278/merge',
      '-f',
      'merge_method=merge',
      '-f',
      `sha=${subject.headSha}`,
    ]);
  });

  it('forwards the caller trace id to the GitHub CLI runner (#136)', async () => {
    const traceId = '4'.repeat(32);
    const run = vi.fn(async () => JSON.stringify({ merged: true }));
    const api = createGitHubMergeApi(run);

    await expect(api.merge({ ...invocation, traceId })).resolves.toBeUndefined();

    expect(run).toHaveBeenCalledWith(expect.any(Array), traceId);
  });

  it('fails closed when GitHub answers with merged:false', async () => {
    const api = createGitHubMergeApi(async () => JSON.stringify({
      merged: false,
      message: 'Pull Request is not mergeable',
    }));

    await expect(api.merge(invocation))
      .rejects.toThrow('GitHub did not merge the pull request: Pull Request is not mergeable');
  });

  it('fails closed when the CLI emits invalid JSON', async () => {
    const api = createGitHubMergeApi(async () => 'not-json');

    await expect(api.merge(invocation))
      .rejects.toThrow('GitHub merge API returned invalid JSON');
  });

  it('fails closed when the CLI emits a non-object payload', async () => {
    const api = createGitHubMergeApi(async () => 'null');

    await expect(api.merge(invocation))
      .rejects.toThrow('GitHub merge API returned an invalid response');
  });

  it('surfaces a CLI failure without multiline noise', async () => {
    const api = createGitHubMergeApi(async () => {
      throw new Error('Command failed: gh api --method PUT\nhead changed');
    });

    await expect(api.merge(invocation))
      .rejects.toThrow('GitHub merge API call failed: Command failed: gh api --method PUT head changed');
  });

  it('rejects an invalid head SHA before running the CLI', async () => {
    const run = vi.fn();
    const api = createGitHubMergeApi(run);

    await expect(api.merge({ ...invocation, headSha: 'abc' }))
      .rejects.toThrow('must be a full commit SHA');
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects a non-positive pull request number before running the CLI', async () => {
    const run = vi.fn();
    const api = createGitHubMergeApi(run);

    await expect(api.merge({ ...invocation, pullRequest: 0 }))
      .rejects.toThrow('must be a positive integer');
    expect(run).not.toHaveBeenCalled();
  });

  it('strips ambient traceparent variants from the gh child environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'guarded-merge-gh-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'gh');
    await writeFile(
      wrapper,
      `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf 'GH_PROMPT_DISABLED=%s\\n' "$GH_PROMPT_DISABLED" >> '${capture}'\nprintf '{"merged":true}\\n'\n`,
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
      await expect(createGitHubMergeApi().merge(invocation)).resolves.toBeUndefined();
      const captured = await readFile(capture, 'utf8');
      expect(captured).not.toMatch(/traceparent=/i);
      expect(captured).toContain('GH_PROMPT_DISABLED=1');

      const traceId = '4'.repeat(32);
      await expect(createGitHubMergeApi().merge({ ...invocation, traceId })).resolves.toBeUndefined();
      expect(await readFile(capture, 'utf8'))
        .toMatch(new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01$`, 'm'));

      await expect(createGitHubMergeApi().merge({ ...invocation, traceId: 'not-a-trace-id' })).resolves.toBeUndefined();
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

describe('built-in guarded merge dispatch port', () => {
  it('maps the verified subject to one exact-head merge', async () => {
    const merge = vi.fn(async () => undefined);
    const port = createBuiltinGuardedMergeDispatchPort({ merge });

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' })).resolves.toBeUndefined();

    expect(merge).toHaveBeenCalledWith({
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      headSha: subject.headSha,
      method: 'merge',
    });
  });

  it('sends the dispatch method the policy chose', async () => {
    const merge = vi.fn(async () => undefined);
    const port = createBuiltinGuardedMergeDispatchPort({ merge });

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'squash' })).resolves.toBeUndefined();

    expect(merge).toHaveBeenCalledWith({
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      headSha: subject.headSha,
      method: 'squash',
    });
  });

  it('forwards the caller trace id into the merge invocation (#136)', async () => {
    const traceId = '4'.repeat(32);
    const merge = vi.fn(async () => undefined);
    const port = createBuiltinGuardedMergeDispatchPort({ merge });

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge', traceId }))
      .resolves.toBeUndefined();

    expect(merge).toHaveBeenCalledWith({
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      headSha: subject.headSha,
      method: 'merge',
      traceId,
    });
  });
});

describe('guarded merge provider selection', () => {
  it('resolves an unset or blank provider setting to the built-in provider', () => {
    expect(resolveGuardedMergeProviderServer(null)).toBe(BUILTIN_GUARDED_MERGE_PROVIDER);
    expect(resolveGuardedMergeProviderServer(undefined)).toBe(BUILTIN_GUARDED_MERGE_PROVIDER);
    expect(resolveGuardedMergeProviderServer('   ')).toBe(BUILTIN_GUARDED_MERGE_PROVIDER);
    expect(resolveGuardedMergeProviderServer(' github ')).toBe('github');
  });

  it('dispatches through the built-in path by default without contacting a child server', async () => {
    const builtin = { dispatchMerge: vi.fn(async () => undefined) };
    const describeMcpServer = vi.fn();
    const callMcpTool = vi.fn();
    const port = createGuardedMergeDispatchPort(
      { describeMcpServer, callMcpTool },
      () => resolveGuardedMergeProviderServer(null),
      builtin,
    );

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' })).resolves.toBeUndefined();

    expect(builtin.dispatchMerge).toHaveBeenCalledWith({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' });
    expect(describeMcpServer).not.toHaveBeenCalled();
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it('keeps an explicit child provider name on the fingerprinted MCP contract', async () => {
    const builtin = { dispatchMerge: vi.fn(async () => undefined) };
    const callMcpTool = vi.fn(async () => ok({ merged: true }));
    const port = createGuardedMergeDispatchPort({
      async describeMcpServer() { return description(); },
      callMcpTool,
    }, () => resolveGuardedMergeProviderServer('github'), builtin);

    await expect(port.dispatchMerge({ receiptRef: 'receipt-278', subject, mergeMethod: 'merge' })).resolves.toBeUndefined();

    expect(builtin.dispatchMerge).not.toHaveBeenCalled();
    expect(callMcpTool).toHaveBeenCalledWith(expect.objectContaining({
      server: 'github',
      tool: 'merge_pull_request',
      descriptorFingerprint: 'a'.repeat(64),
      catalogFingerprint: 'b'.repeat(64),
    }));
  });

  it('forwards bounded trace metadata to child provider describe and merge calls (#136)', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const describeMcpServer = vi.fn(async (
      _input: { readonly server: string },
      _signal?: AbortSignal,
      _trace?: McpTraceMetadata,
    ) => description());
    const callMcpTool = vi.fn(async (
      _input: unknown,
      _signal?: AbortSignal,
      _budget?: unknown,
      _trace?: McpTraceMetadata,
    ) => ok({ merged: true }));
    const port = createGuardedMergeDispatchPort({
      describeMcpServer,
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({
      receiptRef: 'receipt-278',
      subject,
      mergeMethod: 'merge',
      traceId,
    })).resolves.toBeUndefined();

    const describeTrace = describeMcpServer.mock.calls[0]?.[2];
    const callTrace = callMcpTool.mock.calls[0]?.[3];
    expect(describeTrace).toEqual({
      traceparent: expect.stringMatching(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`)),
    });
    expect(callTrace).toEqual(describeTrace);
  });

  it('omits child provider trace metadata when the caller trace id is invalid (#136)', async () => {
    const describeMcpServer = vi.fn(async () => description());
    const callMcpTool = vi.fn(async () => ok({ merged: true }));
    const port = createGuardedMergeDispatchPort({
      describeMcpServer,
      callMcpTool,
    }, () => 'github');

    await expect(port.dispatchMerge({
      receiptRef: 'receipt-278',
      subject,
      mergeMethod: 'merge',
      traceId: 'not-a-trace-id',
    })).resolves.toBeUndefined();

    expect(describeMcpServer).toHaveBeenCalledWith({ server: 'github' });
    expect(callMcpTool).toHaveBeenCalledWith(expect.objectContaining({ server: 'github' }));
  });
});
