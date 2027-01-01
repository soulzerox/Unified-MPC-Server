import { describe, expect, it } from 'vitest';
import { ok, type ResultBudget } from '@unified-mpc/domain';
import type { McpApplicationServices, McpToolContext } from './tools/tool-types.js';
import { contextTools } from './tools/context-tools.js';
import { ContextEngine, type WorkspaceContextRequest } from './context-engine.js';

const actor = { clientId: 'context-test', clientName: 'context-test' };

function services(): McpApplicationServices {
  return {
    workspaceInfo: {
      async list(): Promise<ReturnType<typeof ok>> {
        return ok([{ id: 'workspace-1' }, { id: 'workspace-2' }]);
      },
    },
    search: {
      async searchText(_actor, workspaceId, request): Promise<ReturnType<typeof ok>> {
        void request;
        return ok({
          matches: workspaceId === 'workspace-1'
            ? [
              { path: 'src/auth/login.ts', line: 4, text: 'export function login() {}' },
              { path: '.env', line: 1, text: 'LOGIN_SECRET=present' },
              { path: 'node_modules/pkg/index.js', line: 1, text: 'login dependency' },
            ]
            : [{ path: 'dist/login.js', line: 1, text: 'login build' }],
          truncated: false,
        });
      },
      async searchFiles(_actor, workspaceId): Promise<ReturnType<typeof ok>> {
        return ok({
          paths: workspaceId === 'workspace-1'
            ? ['src/auth/login.ts', '.env', '.git/config', 'node_modules/pkg/index.js']
            : ['dist/login.js'],
          truncated: false,
        });
      },
    },
    file: {
      async readFile(_actor, workspaceId, request): Promise<ReturnType<typeof ok>> {
        return ok({
          path: request.path,
          content: `export function ${request.path.replace(/[^a-z]/gi, '')}() {}\nLOGIN_SECRET=present`,
          startLine: 1,
          endLine: 2,
          encoding: 'utf8' as const,
          ...(workspaceId === undefined ? {} : { byteLength: 64 }),
        });
      },
    },
    git: {
      async status(): Promise<ReturnType<typeof ok>> {
        return ok({ entries: [{ path: 'src/auth/login.ts', index: 'M', worktree: ' ' }] });
      },
    },
  };
}

describe('context engine', () => {
  it('projects bounded workspace admission truth into the agent-visible snapshot', async () => {
    const source = {
      ...services(),
      workspaceInfo: {
        ...services().workspaceInfo!,
        async info() { return ok({ id: 'workspace-1', displayName: 'Workspace 1', rootPath: '/tmp/workspace-1', realRootPath: '/tmp/workspace-1' }); },
      },
      workspaceAdmissionProjection: {
        async readWorkspaceAdmissionProjection() {
          return {
            runtime: {
              source: 'current', deploymentId: 'deploy-1', generation: 'runtime-1', buildVersion: '4.61.0',
              buildCommit: 'a'.repeat(40), buildDirty: false, protocolGeneration: 1, startedAt: '2026-09-26T00:00:00.000Z',
            },
            workspace: {
              id: 'workspace-1', kind: 'git', branch: 'goal/one', expectedHead: 'b'.repeat(40), observedHead: 'b'.repeat(40), dirtyState: 'clean',
            },
            base: { ref: 'main', recordedSha: 'c'.repeat(40), currentResolvedSha: 'c'.repeat(40), freshness: 'current' },
            ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
            admission: { status: 'ADMITTED', generation: 2, remediation: 'none' },
          };
        },
      },
    } as unknown as McpApplicationServices;

    const result = await new ContextEngine(source, actor).snapshot('workspace-1');
    expect(result).toMatchObject({
      ok: true,
      value: {
        admission: {
          workspace: { id: 'workspace-1', kind: 'git', branch: 'goal/one', dirtyState: 'clean' },
          admission: { status: 'ADMITTED', generation: 2, remediation: 'none' },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('dirtyFingerprint');
    expect(JSON.stringify(result)).not.toContain('repositoryIdentity');
  });

  it('aggregates matches across workspaces, ranks candidates, and filters vendor/build paths by default', async () => {
    const request: WorkspaceContextRequest = {
      query: 'login',
      mode: 'exhaustive',
      pageSize: 20,
    };
    const result = await new ContextEngine(services(), actor).collect(request);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const paths = result.value.files.map((file) => file.path);
    expect(paths).toContain('.env');
    expect(paths).not.toContain('.git/config');
    expect(paths).not.toContain('node_modules/pkg/index.js');
    expect(paths).not.toContain('dist/login.js');
    expect(paths[0]).toBe('src/auth/login.ts');
    expect(result.value.files[0]?.reason).toContain('text match');
    expect(result.value.symbols.length).toBeGreaterThan(0);
    expect(result.value.matchedFiles).toBeGreaterThanOrEqual(2);

    const explicit = await new ContextEngine(services(), actor).collect({ ...request, includeIgnored: true });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    const explicitPaths = explicit.value.files.map((file) => file.path);
    expect(explicitPaths).toContain('.git/config');
    expect(explicitPaths).toContain('node_modules/pkg/index.js');
    expect(explicitPaths).toContain('dist/login.js');
  });

  it('forwards bounded trace metadata into context search producers', async () => {
    const trace = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` };
    const originalSearch = services().search!;
    const observed: Array<{ readonly method: string; readonly trace: unknown }> = [];
    const source = {
      ...services(),
      search: {
        ...originalSearch,
        async searchText(...args: Parameters<typeof originalSearch.searchText>): Promise<ReturnType<typeof ok>> {
          observed.push({ method: 'text', trace: args[4] });
          return originalSearch.searchText(...args);
        },
        async searchFiles(...args: Parameters<typeof originalSearch.searchFiles>): Promise<ReturnType<typeof ok>> {
          observed.push({ method: 'files', trace: args[4] });
          return originalSearch.searchFiles(...args);
        },
      },
    } as McpApplicationServices;
    const engine = new ContextEngine(source, actor);

    await expect(engine.collect({ query: 'login', workspaceId: 'workspace-1' }, undefined, undefined, trace)).resolves.toMatchObject({ ok: true });
    await expect(engine.searchAll({ query: 'login', workspaceId: 'workspace-1' }, undefined, undefined, trace)).resolves.toMatchObject({ ok: true });
    await expect(engine.fullScan({ workspaceId: 'workspace-1' }, undefined, undefined, trace)).resolves.toMatchObject({ ok: true });
    expect(observed).toEqual([
      { method: 'text', trace },
      { method: 'files', trace },
      { method: 'text', trace },
      { method: 'files', trace },
      { method: 'files', trace },
    ]);
  });

  it('forwards the bounded context trace id into Git status reads', async () => {
    const traceId = '4'.repeat(32);
    const trace = { traceparent: `00-${traceId}-${'b'.repeat(16)}-01` };
    const observed: Array<string | undefined> = [];
    const source = {
      ...services(),
      git: {
        async status(_actor: unknown, _workspaceId: string, _signal?: AbortSignal, statusTraceId?: string): Promise<ReturnType<typeof ok>> {
          observed.push(statusTraceId);
          return ok({ entries: [] });
        },
      },
    } as unknown as McpApplicationServices;
    const engine = new ContextEngine(source, actor);

    await expect(engine.collect({ query: 'login', workspaceId: 'workspace-1' }, undefined, undefined, trace)).resolves.toMatchObject({ ok: true });
    await expect(engine.collect({ query: 'login', workspaceId: 'workspace-1' }, undefined, undefined, { traceparent: 'not-a-traceparent' })).resolves.toMatchObject({ ok: true });
    await expect(engine.collect({ query: 'login', workspaceId: 'workspace-1' })).resolves.toMatchObject({ ok: true });
    expect(observed).toEqual([traceId, undefined, undefined]);
  });

  it('forwards bounded execution trace metadata from context tools into context searches', async () => {
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const observed: Array<{ readonly method: string; readonly trace: unknown }> = [];
    const engine = {
      async collect(_request: unknown, _budget: unknown, _signal: unknown, trace: unknown): Promise<ReturnType<typeof ok>> {
        observed.push({ method: 'collect', trace });
        return ok({});
      },
      async fullScan(_request: unknown, _budget: unknown, _signal: unknown, trace: unknown): Promise<ReturnType<typeof ok>> {
        observed.push({ method: 'fullScan', trace });
        return ok({});
      },
      async searchAll(_request: unknown, _budget: unknown, _signal: unknown, trace: unknown): Promise<ReturnType<typeof ok>> {
        observed.push({ method: 'searchAll', trace });
        return ok({});
      },
    };
    const tools = contextTools({} as McpToolContext, engine as unknown as ContextEngine);
    const signal = new AbortController().signal;
    const executionContext = { traceContext: { traceId, traceParent: traceparent } };

    await tools.find((tool) => tool.name === 'workspace_context')!.execute({ query: 'login', intent: 'auto', mode: 'optimized', includeIgnored: false }, signal, undefined, undefined, executionContext);
    await tools.find((tool) => tool.name === 'workspace_full_scan')!.execute({ includeIgnored: true }, signal, undefined, undefined, executionContext);
    await tools.find((tool) => tool.name === 'search_all')!.execute({ query: 'login', includeIgnored: false }, signal, undefined, undefined, executionContext);
    expect(observed).toEqual([
      { method: 'collect', trace: { traceparent } },
      { method: 'fullScan', trace: { traceparent } },
      { method: 'searchAll', trace: { traceparent } },
    ]);
  });

  it('forwards the bounded snapshot trace id into workspace admission projection', async () => {
    const traceId = '4'.repeat(32);
    const observed: Array<string | undefined> = [];
    const source = {
      ...services(),
      workspaceInfo: {
        ...services().workspaceInfo!,
        async info() { return ok({ id: 'workspace-1' }); },
      },
      workspaceAdmissionProjection: {
        async readWorkspaceAdmissionProjection(_workspaceId: string, projectionTraceId?: string) {
          observed.push(projectionTraceId);
          return undefined;
        },
      },
    } as unknown as McpApplicationServices;
    const engine = new ContextEngine(source, actor);

    await expect(engine.snapshot('workspace-1', traceId)).resolves.toMatchObject({ ok: true });
    await expect(engine.snapshot('workspace-1')).resolves.toMatchObject({ ok: true });
    expect(observed).toEqual([traceId, undefined]);
  });

  it('forwards the bounded workspace_snapshot trace id and omits malformed trace metadata', async () => {
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const observed: Array<string | undefined> = [];
    const engine = {
      async snapshot(_workspaceId: string, snapshotTraceId?: string): Promise<ReturnType<typeof ok>> {
        observed.push(snapshotTraceId);
        return ok({});
      },
    };
    const tools = contextTools({} as McpToolContext, engine as unknown as ContextEngine);
    const snapshot = tools.find((tool) => tool.name === 'workspace_snapshot');
    if (snapshot === undefined) throw new Error('workspace_snapshot tool missing');
    const signal = new AbortController().signal;

    await snapshot.execute({ workspaceId: 'workspace-1' }, signal, undefined, undefined, {
      traceContext: { traceId, traceParent: traceparent },
    });
    await snapshot.execute({ workspaceId: 'workspace-1' }, signal, undefined, undefined, {
      traceContext: { traceId: 'not-a-trace-id', traceParent: 'not-a-traceparent' },
    });
    await snapshot.execute({ workspaceId: 'workspace-1' }, signal);
    expect(observed).toEqual([traceId, undefined, undefined]);
  });

  it('bounds context search and materialization before reading candidates', async () => {
    const result = await new ContextEngine(services(), actor).collect({ query: 'login', workspaceId: 'workspace-1', mode: 'exhaustive', pageSize: 20 }, {
      maxItems: 1,
      maxTextBytes: 1024,
      maxStructuredBytes: 1024,
      maxBinaryBytes: 1024,
      maxBase64Bytes: 1024,
    } satisfies ResultBudget);

    expect(result).toMatchObject({ ok: true, value: { files: expect.any(Array) } });
    if (result.ok) expect(result.value.files).toHaveLength(1);
  });

  it('stops before producer materialization when the caller is cancelled', async () => {
    let reads = 0;
    const source = {
      ...services(),
      file: {
        readFile: async (...args: Parameters<NonNullable<McpApplicationServices['file']>['readFile']>) => {
          reads += 1;
          return services().file!.readFile(...args);
        },
      },
    } as McpApplicationServices;
    const controller = new AbortController();
    controller.abort();

    const result = await new ContextEngine(source, actor).collect({ query: 'login', workspaceId: 'workspace-1' }, undefined, controller.signal);

    expect(result).toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(reads).toBe(0);
  });

  it('returns a continuation token without discarding candidates outside the response page', async () => {
    const engine = new ContextEngine(services(), actor);
    const first = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });

    expect(first.ok).toBe(true);
    if (!first.ok || first.value.continuationToken === undefined) return;
    expect(first.value.files).toHaveLength(1);
    expect(first.value.hasMore).toBe(true);

    const next = await engine.continue(first.value.continuationToken, 1);
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.value.files).toHaveLength(1);
    expect(next.value.files[0]?.path).not.toBe(first.value.files[0]?.path);
  });

  it('preserves caller search limits and stops before producers when cancelled', async () => {
    const originalSearch = services().search!;
    const textLimits: number[] = [];
    const fileLimits: number[] = [];
    const source = {
      ...services(),
      search: {
        ...originalSearch,
        searchText: async (...args: Parameters<typeof originalSearch.searchText>) => {
          textLimits.push(args[2].maxResults ?? 0);
          return originalSearch.searchText(...args);
        },
        searchFiles: async (...args: Parameters<typeof originalSearch.searchFiles>) => {
          fileLimits.push(args[2].maxResults ?? 0);
          return originalSearch.searchFiles(...args);
        },
      },
    } as McpApplicationServices;
    const engine = new ContextEngine(source, actor);

    const limited = await engine.searchAll({ query: 'login', workspaceId: 'workspace-1', maxResults: 2 });
    expect(limited).toMatchObject({ ok: true, value: { totalMatches: expect.any(Number) } });
    if (limited.ok) {
      expect(limited.value.matches.length).toBeLessThanOrEqual(2);
      expect(limited.value.paths.length).toBeLessThanOrEqual(2);
    }
    expect(textLimits).toEqual([2]);
    expect(fileLimits).toEqual([2]);

    const controller = new AbortController();
    controller.abort();
    await expect(engine.searchAll({ query: 'login', workspaceId: 'workspace-1' }, undefined, controller.signal)).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
  });


  it('bounds oversized text results before context candidates are retained', async () => {
    const paths = Array.from({ length: 1_000 }, (_, index) => `src/file-${index}.ts`);
    const source = {
      ...services(),
      search: {
        searchText: async () => ok({
          matches: paths.map((path, line) => ({ path, line: line + 1, text: 'needle' })),
          truncated: false,
        }),
        searchFiles: async () => ok({ paths: [], truncated: false }),
      },
      git: { status: async () => ok({ entries: [] }) },
    } as McpApplicationServices;

    const result = await new ContextEngine(source, actor).collect({ query: 'needle', workspaceId: 'workspace-1', pageSize: 1 });

    expect(result).toMatchObject({ ok: true, value: { matchedFiles: 100, totalMatches: 100, hasMore: true } });
  });

  it('bounds oversized filename results before context candidates are retained', async () => {
    const paths = Array.from({ length: 1_000 }, (_, index) => `src/file-${index}.ts`);
    const source = {
      ...services(),
      search: {
        searchText: async () => ok({ matches: [], truncated: false }),
        searchFiles: async () => ok({ paths, truncated: false }),
      },
      git: { status: async () => ok({ entries: [] }) },
    } as McpApplicationServices;

    const result = await new ContextEngine(source, actor).collect({ query: 'needle', workspaceId: 'workspace-1', pageSize: 1 });

    expect(result).toMatchObject({ ok: true, value: { matchedFiles: 100, totalMatches: 0, hasMore: true } });
  });

  it('stops cross-workspace search at one global result budget', async () => {
    const searched: string[] = [];
    const source = {
      ...services(),
      search: {
        ...services().search!,
        searchText: async (_actor: unknown, workspaceId: string) => {
          searched.push(workspaceId);
          return ok({ matches: [{ path: `${workspaceId}/match.ts`, line: 1, text: 'match' }], truncated: false });
        },
        searchFiles: async (_actor: unknown, workspaceId: string) => {
          searched.push(workspaceId);
          return ok({ paths: [`${workspaceId}/file.ts`], truncated: false });
        },
      },
    } as McpApplicationServices;
    const result = await new ContextEngine(source, actor).searchAll({ query: 'login' }, {
      maxItems: 2,
      maxTextBytes: 1024,
      maxStructuredBytes: 1024,
      maxBinaryBytes: 1024,
      maxBase64Bytes: 1024,
    });

    expect(result).toMatchObject({ ok: true, value: { matches: [{ workspaceId: 'workspace-1' }], paths: [{ workspaceId: 'workspace-1' }] } });
    expect(searched).toEqual(['workspace-1', 'workspace-1']);
  });

  it('supports cross-workspace search, paged full scans, and parallel many-file reads', async () => {
    const engine = new ContextEngine(services(), actor);
    const search = await engine.searchAll({ query: 'login' });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    expect(search.value.scannedWorkspaces).toBe(2);
    expect(search.value.paths).toEqual(expect.arrayContaining([
      { workspaceId: 'workspace-1', path: 'src/auth/login.ts' },
    ]));
    expect(search.value.paths).not.toContainEqual({ workspaceId: 'workspace-1', path: '.git/config' });
    expect(search.value.paths).not.toContainEqual({ workspaceId: 'workspace-2', path: 'dist/login.js' });

    const explicitSearch = await engine.searchAll({ query: 'login', includeIgnored: true });
    expect(explicitSearch.ok).toBe(true);
    if (!explicitSearch.ok) return;
    expect(explicitSearch.value.paths).toEqual(expect.arrayContaining([
      { workspaceId: 'workspace-1', path: '.git/config' },
      { workspaceId: 'workspace-2', path: 'dist/login.js' },
    ]));

    const scan = await engine.fullScan({ workspaceId: 'workspace-1', pageSize: 1 });
    expect(scan.ok).toBe(true);
    if (!scan.ok || scan.value.continuationToken === undefined) return;
    expect(scan.value.files).toHaveLength(1);
    const scanNext = await engine.continueFullScan(scan.value.continuationToken, 10);
    expect(scanNext.ok).toBe(true);
    if (!scanNext.ok) return;
    expect(scanNext.value.files.length).toBeGreaterThan(0);

    const many = await engine.readMany({ workspaceId: 'workspace-1', files: [{ path: '.env' }, { path: 'dist/login.js' }] });
    expect(many.ok).toBe(true);
    if (!many.ok) return;
    expect(many.value.totalFiles).toBe(2);
    expect(many.value.failedFiles).toBe(0);
  });

  it('pages indexed scans from a bounded cursor without retaining the full matching path list', async () => {
    const entries = Array.from({ length: 10_000 }, (_, index) => ({
      relativePath: `src/file-${String(index).padStart(5, '0')}.ts`,
      kind: 'file' as const,
    }));
    const source = {
      ...services(),
      workspaceIndex: {
        readSnapshot: async () => ok({
          version: 1 as const,
          workspaceId: 'workspace-1',
          rootPath: '/tmp/workspace-1',
          indexedAt: new Date(0).toISOString(),
          entries,
        }),
      },
    } as McpApplicationServices;
    const engine = new ContextEngine(source, actor);

    const first = await engine.fullScan({ workspaceId: 'workspace-1', pageSize: 2, includeIgnored: false });
    expect(first).toMatchObject({ ok: true, value: {
      files: [
        { path: 'src/file-00000.ts' },
        { path: 'src/file-00001.ts' },
      ],
      scannedFiles: 10_000,
      hasMore: true,
    } });
    if (!first.ok || first.value.continuationToken === undefined) return;

    const second = await engine.continueFullScan(first.value.continuationToken, 2);
    expect(second).toMatchObject({ ok: true, value: {
      files: [
        { path: 'src/file-00002.ts' },
        { path: 'src/file-00003.ts' },
      ],
      scannedFiles: 10_000,
      hasMore: true,
    } });
  });

  it('expires and caps abandoned context and full-scan continuation tokens', async () => {
    let now = 0;
    const engine = new ContextEngine(services(), actor, undefined, {
      continuationTtlMs: 100,
      maxContinuations: 1,
      now: (): number => now,
    });

    const first = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });
    const second = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });
    expect(first.ok && first.value.continuationToken).toEqual(expect.any(String));
    expect(second.ok && second.value.continuationToken).toEqual(expect.any(String));
    if (!first.ok || !second.ok || first.value.continuationToken === undefined || second.value.continuationToken === undefined) return;

    await expect(engine.continue(first.value.continuationToken)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    now = 101;
    await expect(engine.continue(second.value.continuationToken)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    now = 200;
    const scan = await engine.fullScan({ workspaceId: 'workspace-1', pageSize: 1 });
    expect(scan.ok && scan.value.continuationToken).toEqual(expect.any(String));
    if (!scan.ok || scan.value.continuationToken === undefined) return;
    now = 301;
    await expect(engine.continueFullScan(scan.value.continuationToken)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('evicts the oldest context continuations once their retained weight exceeds the byte budget', async () => {
    const engine = new ContextEngine(services(), actor, undefined, {
      maxContinuations: 64,
      continuationMaxBytes: 2_048,
    });
    const tokens: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const result = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });
      if (!result.ok || result.value.continuationToken === undefined) throw new Error('expected a continuation token');
      tokens.push(result.value.continuationToken);
    }

    const stats = engine.retentionStats();
    expect(stats.continuations.retainedBytes).toBeLessThanOrEqual(2_048);
    expect(stats.continuations.entries).toBeGreaterThan(0);
    expect(stats.continuations.entries).toBeLessThan(tokens.length);

    const newest = tokens[tokens.length - 1]!;
    await expect(engine.continue(newest, 1)).resolves.toMatchObject({ ok: true });
    const oldest = tokens[0]!;
    await expect(engine.continue(oldest, 1)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(engine.retentionStats().continuations.retainedBytes).toBeLessThanOrEqual(2_048);
  });

  it('uses the context ledger to avoid resending unchanged files', async () => {
    const engine = new ContextEngine(services(), actor);
    const first = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });
    const second = await engine.collect({ query: 'login', workspaceId: 'workspace-1', pageSize: 1 });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.files[0]?.delivery).toBe('content');
    expect(second.value.files[0]?.delivery).toBe('unchanged');
    expect(second.value.files[0]?.unchangedSince).toBeDefined();
    expect(second.value.economy?.ledgerHits).toBeGreaterThan(0);
    expect(second.value.economy?.previouslySeenBytesAvoided).toBeGreaterThan(0);
  });
});
