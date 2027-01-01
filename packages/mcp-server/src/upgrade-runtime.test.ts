import { describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appError, createTraceProjection, err, ok } from '@unified-mpc/domain';
import type { TraceProjection } from '@unified-mpc/domain';
import { CAPABILITY_TASK_OWNER_METADATA_KEY, CAPABILITY_TRACE_ID_METADATA_KEY, sanitizedChildEnvironment } from '@unified-mpc/capabilities';
import type { FileActor } from '@unified-mpc/application';
import { UpgradeRuntimeService, sanitizedDiagnosticEnvironment } from './upgrade-runtime.js';
import { UpgradeRuntimeStateStore } from './upgrade-runtime-state-store.js';
import { UPGRADE_TOOL_CATALOG } from './upgrade-catalog.js';
import { ToolRegistry } from './tool-registry.js';
import type { McpApplicationServices, McpSessionRecoverySnapshot } from './tools/tool-types.js';

const actor: FileActor = { clientId: 'test', clientName: 'test' };
const fullBypassAuthorization = {
  mode: 'full_bypass',
  applicationApproved: true,
  bypassApplicationAuthorization: true,
  source: 'full_bypass',
} as const;

describe('upgrade runtime', () => {
  it('has deterministic coverage for the roadmap tool catalog', () => {
    expect(UPGRADE_TOOL_CATALOG.length).toBeGreaterThan(100);
    expect(new Set(UPGRADE_TOOL_CATALOG.map((entry) => entry.name)).size).toBe(UPGRADE_TOOL_CATALOG.length);
    expect(UPGRADE_TOOL_CATALOG.some((entry) => entry.name === 'dev_context')).toBe(true);
    expect(UPGRADE_TOOL_CATALOG.some((entry) => entry.name === 'handoff_context')).toBe(true);
    expect(UPGRADE_TOOL_CATALOG.some((entry) => entry.name === 'context_economy_stats')).toBe(true);
  });

  it('forwards bounded execution trace context into delegated swarm start', async () => {
    const observed: { readonly trace: unknown; readonly request: unknown }[] = [];
    const traceId = 'c'.repeat(32);
    const runtime = new UpgradeRuntimeService({
      agentSwarm: {
        async start(_actor: unknown, request: unknown, _signal?: AbortSignal, _authorization?: unknown, trace?: unknown): Promise<ReturnType<typeof ok>> {
          observed.push({ request, trace });
          return ok({ swarmId: '11111111-1111-4111-8111-111111111111', state: 'running', tasks: [] });
        },
      },
    } as unknown as McpApplicationServices, actor);
    const result = await runtime.execute('delegate', {
      workspaceId: 'workspace-a',
      instruction: 'Inspect only.',
    }, undefined, undefined, {
      traceContext: { traceId },
      callId: 'call-delegate',
      goalId: 'goal-delegate',
      executionGeneration: 5,
    });
    expect(result).toMatchObject({ ok: true });
    expect(observed).toEqual([{
      request: expect.objectContaining({ workspaceId: 'workspace-a', accessMode: 'read_only' }),
      trace: {
        toolName: 'delegate',
        traceContext: { traceId },
        callId: 'call-delegate',
        goalId: 'goal-delegate',
        executionGeneration: 5,
      },
    }]);
  });

  it('forwards bounded execution trace metadata into mcp_resources child connection', async () => {
    const observed: Array<{ readonly traceparent?: string } | undefined> = [];
    const traceId = 'c'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const runtime = new UpgradeRuntimeService({
      extensions: {
        async listMcpResources(_input: unknown, _signal?: AbortSignal, trace?: { readonly traceparent?: string }): Promise<ReturnType<typeof ok>> {
          observed.push(trace);
          return ok({ server: 'mock', enabled: true, connected: true, resources: [] });
        },
      },
    } as unknown as McpApplicationServices, actor);
    const result = await runtime.execute('mcp_resources', { server: 'mock' }, undefined, undefined, {
      traceContext: { traceId, traceParent: traceparent },
    });
    expect(result).toMatchObject({ ok: true });
    expect(observed).toEqual([{ traceparent }]);
  });

  it('forwards bounded execution trace ids into dom_cdp capability metadata for browser and visual insight tools (#136)', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = new UpgradeRuntimeService({
      capabilities: {
        async execute(tool: string, input: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
          expect(tool).toBe('dom_cdp');
          calls.push(input);
          if (input.action === 'status') return ok({ ready: true, port: 9222 });
          if (input.action === 'list_tabs') return ok({ tabs: [{ id: 'tab-1', title: 'App', url: 'http://localhost' }] });
          if (input.action === 'query') return ok({ text: 'hello' });
          if (input.action === 'screenshot') return ok({ format: 'png', data_base64: 'aGVsbG8=' });
          return ok({});
        },
      },
    } as unknown as McpApplicationServices, actor);
    const tools = [
      'inspect_web_app',
      'debug_ui',
      'capture_ui_state',
      'form_context',
      'browser_debug_context',
      'capture_screenshot',
      'dom_snapshot',
      'layout_metadata',
      'visual_context',
    ];
    const traceId = 'a'.repeat(32);

    for (const tool of tools) {
      calls.length = 0;
      await expect(runtime.execute(tool, { tab_id: 'tab-1' }, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true });
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.metadata).toEqual({ [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId });
      }
    }

    for (const context of [
      { traceContext: { traceId: 'not-a-trace-id' } },
      { traceContext: { traceParent: 'not-a-traceparent' } },
      undefined,
    ]) {
      for (const tool of tools) {
        calls.length = 0;
        await expect(runtime.execute(tool, { tab_id: 'tab-1' }, undefined, undefined, context))
          .resolves.toMatchObject({ ok: true });
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
          const metadata = call.metadata as Record<string, unknown> | undefined;
          expect(metadata?.[CAPABILITY_TRACE_ID_METADATA_KEY]).toBeUndefined();
        }
      }
    }
  });

  it('propagates bounded trace metadata into PDF provider spawns (#136)', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-pdf-trace-'));
    const traceOut = path.join(directory, 'traceparent.txt');
    const provider = path.join(directory, 'pdftotext-stub');
    const pdf = path.join(directory, 'sample.pdf');
    await writeFile(provider, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(traceOut)}, process.env.TRACEPARENT ?? '');\nprocess.stdout.write('layout text');\n`, 'utf8');
    await chmod(provider, 0o755);
    await writeFile(pdf, '%PDF-1.4\n%%EOF\n', 'utf8');
    const previousProvider = process.env.UNIFIED_MPC_PDF_PROVIDER;
    const previousTraceparent = process.env.TRACEPARENT;
    process.env.UNIFIED_MPC_PDF_PROVIDER = provider;
    delete process.env.TRACEPARENT;
    try {
      const runtime = new UpgradeRuntimeService({
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({ id: 'ws-pdf-trace', displayName: 'fixture', rootPath: directory, realRootPath: directory, createdAt: new Date(0).toISOString(), kind: 'project' });
          },
        },
      } as unknown as McpApplicationServices, actor);
      const traceId = '4'.repeat(32);
      const traceparent = `00-${traceId}-${'5'.repeat(16)}-01`;
      await expect(runtime.execute('pdf_extract_tables', { workspaceId: 'ws-pdf-trace', file_path: 'sample.pdf' }, undefined, undefined, {
        traceContext: { traceId, traceParent: traceparent },
      })).resolves.toMatchObject({ ok: true, value: { tool: 'pdf_extract_tables', text: 'layout text' } });
      expect(await readFile(traceOut, 'utf8')).toBe(traceparent);

      await expect(runtime.execute('inspect_pdf', { workspaceId: 'ws-pdf-trace', file_path: 'sample.pdf' }, undefined, undefined, {
        traceContext: { traceParent: 'not-a-traceparent' },
      })).resolves.toMatchObject({ ok: true, value: { tool: 'inspect_pdf', status: 'ready' } });
      expect(await readFile(traceOut, 'utf8')).toBe('');
    } finally {
      if (previousProvider === undefined) delete process.env.UNIFIED_MPC_PDF_PROVIDER;
      else process.env.UNIFIED_MPC_PDF_PROVIDER = previousProvider;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('serves an index query through the reconciling read path (#139)', async () => {
    // `status()` reports freshness but never repairs it, so answering a symbol query from it would
    // serve an aged snapshot for the life of the process. The query must go through `readSnapshot`.
    const entry = {
      relativePath: 'src.ts', symbols: ['answer'], functions: ['answer'], classes: [], interfaces: [],
      imports: [], exports: ['answer'], isTest: false,
    };
    const runtime = new UpgradeRuntimeService({
      workspaceIndex: {
        async readSnapshot(): Promise<ReturnType<typeof ok>> { return ok({ entries: [entry] }); },
        async status(): Promise<ReturnType<typeof ok>> { throw new Error('status must not serve a query'); },
        async indexWorkspace(): Promise<ReturnType<typeof ok>> { return ok({ entries: [entry] }); },
      },
    }, actor);

    const result = await runtime.execute('symbol_search', { workspaceId: 'ws-1', query: 'answer' });
    expect(result).toMatchObject({ ok: true, value: { tool: 'symbol_search', indexed: true, matches: [{ path: 'src.ts' }] } });
  });

  it('does not claim a stale continuation without durable rollover evidence', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const result = await runtime.execute('recovery_status', {});

    // #174: the `reconnect` string is a static description of the transport
    // boundary, not evidence that a resumed turn can reach the tool surface.
    // Pinning it as a constant is what made the issue invisible, so it is not
    // asserted here. `staleContinuation` is deliberately pinned: the claim this
    // test guards is that no rollover evidence exists yet, and the counts below
    // are what a host reads instead of either string.
    expect(result).toMatchObject({
      ok: true,
      value: {
        staleContinuation: 'unverified',
        liveSessions: null,
        lastEviction: null,
        reviveWindowMs: null,
      },
    });
  });

  it('reports live transport sessions and the last eviction from injected runtime state', async () => {
    const runtime = new UpgradeRuntimeService({
      sessionRecovery: (): McpSessionRecoverySnapshot => ({
        liveSessions: 2,
        lastEviction: { sessionId: 'session-1', reason: 'idle_ttl', at: '2026-11-22T00:00:00.000Z' },
        reviveWindowMs: 600_000,
      }),
    }, actor);
    const result = await runtime.execute('recovery_status', {});

    expect(result).toMatchObject({
      ok: true,
      value: {
        liveSessions: 2,
        lastEviction: { sessionId: 'session-1', reason: 'idle_ttl', at: '2026-11-22T00:00:00.000Z' },
        reviveWindowMs: 600_000,
      },
    });
  });

  it('reports process memory and bounded runtime retention diagnostics', async () => {
    const runtime = new UpgradeRuntimeService({
      runtimeDiagnostics: (): {
        readonly toolAvailabilitySubscriptions: number;
        readonly traceEntries: number;
        readonly traceDroppedEntries: number;
        readonly traceExpiredEntries: number;
      } => ({
        toolAvailabilitySubscriptions: 3,
        traceEntries: 5,
        traceDroppedEntries: 2,
        traceExpiredEntries: 1,
      }),
    }, actor);
    const result = await runtime.execute('telemetry_dashboard', {});

    expect(result).toMatchObject({
      ok: true,
      value: {
        processMemory: {
          rssBytes: expect.any(Number),
          heapTotalBytes: expect.any(Number),
          heapUsedBytes: expect.any(Number),
          externalBytes: expect.any(Number),
          arrayBuffersBytes: expect.any(Number),
        },
        runtimeRetention: {
          tasks: 0,
          checkpoints: 0,
          hooks: 0,
          plugins: 0,
          sessionEntries: 0,
          worktrees: 0,
          activityInflight: 0,
          activityCompletedEntries: 0,
          activityCompletedEntryLimit: 0,
          incrementalVerificationEntries: 0,
          contextLedgerEntries: 0,
          toolAvailabilitySubscriptions: 3,
          traceEntries: 5,
          traceDroppedEntries: 2,
          traceExpiredEntries: 1,
        },
      },
    });
    if (result.ok) {
      expect(result.value.processMemory.rssBytes).toBeGreaterThan(0);
      expect(result.value).not.toHaveProperty('traceInspection');
    }
  });

  it('inspects bounded sanitized local trace projection entries on request', async () => {
    const traceId = 'a'.repeat(32);
    const projection = createTraceProjection({
      buffer: { capacity: 8, maxAgeMs: 60_000 },
      exporter: async () => true,
    });
    const firstTimestamp = 1_700_000_000_000;
    projection.record({
      context: { traceId, spanId: '1'.repeat(16), workspaceId: 'ws-1', toolCallId: 'call-1' },
      timestampMs: firstTimestamp,
      attributes: { 'contribution.kind': 'context', 'contribution.safe': true },
    });
    projection.record({
      context: { traceId, spanId: '2'.repeat(16), workspaceId: 'ws-1', executionGeneration: 2 },
      timestampMs: firstTimestamp + 1,
      attributes: {
        'contribution.kind': 'rag',
        secretToken: 'must-not-leak',
        content: 'raw content must not leak',
        longValue: 'x'.repeat(300),
        nested: { hidden: true },
      },
    });
    projection.record({ context: { traceId: 'b'.repeat(32) }, timestampMs: firstTimestamp + 2 });
    const runtime = new UpgradeRuntimeService({ traceProjection: projection }, actor);

    const latest = await runtime.execute('telemetry_dashboard', { traceId, limit: 1 });
    expect(latest).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: true,
          traceId,
          limit: 1,
          totalMatched: 2,
          returned: 1,
          truncated: true,
          entries: [{
            context: { traceId, spanId: '2'.repeat(16), workspaceId: 'ws-1', executionGeneration: 2 },
            timestampMs: firstTimestamp + 1,
            attributes: {
              'contribution.kind': 'rag',
              longValue: 'x'.repeat(256),
            },
          }],
        },
      },
    });
    if (latest.ok) {
      const entries = (latest.value as {
        traceInspection: { entries: { attributes?: Record<string, unknown> }[] };
      }).traceInspection.entries;
      expect(entries[0]?.attributes).not.toHaveProperty('secretToken');
      expect(entries[0]?.attributes).not.toHaveProperty('content');
      expect(entries[0]?.attributes).not.toHaveProperty('nested');
    }

    const capped = await runtime.execute('telemetry_dashboard', { limit: 9999 });
    expect(capped).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: true,
          traceId: null,
          limit: 200,
          totalMatched: 3,
          returned: 3,
          truncated: false,
        },
      },
    });

    const invalid = await runtime.execute('telemetry_dashboard', { traceId: 'not-a-trace-id' });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const absent = await new UpgradeRuntimeService({}, actor).execute('telemetry_dashboard', { limit: 5 });
    expect(absent).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: false,
          traceId: null,
          limit: 5,
          totalMatched: 0,
          returned: 0,
          truncated: false,
          entries: [],
        },
      },
    });
  });

  it('reports trace inspection unavailable when projection lookups throw', async () => {
    const traceId = 'c'.repeat(32);
    const base = createTraceProjection({
      buffer: { capacity: 8, maxAgeMs: 60_000 },
      exporter: async () => true,
    });
    const throwing = {
      ...base,
      snapshot: (): readonly never[] => { throw new Error('snapshot failed'); },
      byTraceId: (): readonly never[] => { throw new Error('byTraceId failed'); },
    } as unknown as TraceProjection;
    const runtime = new UpgradeRuntimeService({ traceProjection: throwing }, actor);

    const snapshotResult = await runtime.execute('telemetry_dashboard', { limit: 3 });
    expect(snapshotResult).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: false,
          traceId: null,
          limit: 3,
          totalMatched: 0,
          returned: 0,
          truncated: false,
          entries: [],
        },
      },
    });

    const traceResult = await runtime.execute('telemetry_dashboard', { traceId, limit: 2 });
    expect(traceResult).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: false,
          traceId,
          limit: 2,
          totalMatched: 0,
          returned: 0,
          truncated: false,
          entries: [],
        },
      },
    });
  });

  it('reports trace inspection unavailable when projection returns a non-array', async () => {
    const traceId = 'd'.repeat(32);
    const base = createTraceProjection({
      buffer: { capacity: 8, maxAgeMs: 60_000 },
      exporter: async () => true,
    });
    const malformed = {
      ...base,
      snapshot: () => ({ not: 'an array' }),
      byTraceId: () => null,
    } as unknown as TraceProjection;
    const runtime = new UpgradeRuntimeService({ traceProjection: malformed }, actor);

    const snapshotResult = await runtime.execute('telemetry_dashboard', { limit: 4 });
    expect(snapshotResult).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: false,
          traceId: null,
          limit: 4,
          totalMatched: 0,
          returned: 0,
          truncated: false,
          entries: [],
        },
      },
    });

    const traceResult = await runtime.execute('telemetry_dashboard', { traceId, limit: 6 });
    expect(traceResult).toMatchObject({
      ok: true,
      value: {
        traceInspection: {
          available: false,
          traceId,
          limit: 6,
          totalMatched: 0,
          returned: 0,
          truncated: false,
          entries: [],
        },
      },
    });
  });

  it('reports legacy noncanonical worktree ledger entries without mutating them', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-topology-'));
    const workspaceRoot = path.join(directory, 'repo');
    const runtimeStatePath = path.join(directory, 'upgrade-runtime.json');
    const gitCalls: unknown[] = [];
    try {
      await mkdir(workspaceRoot, { recursive: true });
      const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
      await store.updateShared(() => ({
        plugins: [],
        worktrees: [
          {
            workspaceId: 'ws-1',
            worktreePath: '.worktrees/canonical',
            ref: 'main',
            owner: 'fixture',
            createdAt: '2026-10-05T00:00:00.000Z',
          },
          {
            workspaceId: 'ws-1',
            worktreePath: '/mnt/workspace_data/legacy-sibling',
            ref: 'main',
            owner: 'fixture',
            createdAt: '2026-10-05T00:00:01.000Z',
          },
          {
            workspaceId: 'missing-workspace',
            worktreePath: '.worktrees/unresolved',
            ref: 'main',
            owner: 'fixture',
            createdAt: '2026-10-05T00:00:02.000Z',
          },
        ],
      }));

      const runtime = new UpgradeRuntimeService({
        runtimeStatePath,
        platform: 'linux',
        workspaceInfo: {
          async info(_actor, workspaceId): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
            if (workspaceId !== 'ws-1') return err(appError('WORKSPACE_NOT_FOUND', 'fixture workspace missing'));
            return ok({
              id: 'ws-1',
              displayName: 'fixture workspace',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            gitCalls.push(request);
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
        },
      }, actor);

      const result = await runtime.execute('telemetry_dashboard', {});
      expect(result).toMatchObject({
        ok: true,
        value: {
          worktreeTopology: {
            totalEntries: 3,
            scannedEntries: 3,
            canonicalEntries: 1,
            noncanonicalEntries: 1,
            unresolvedEntries: 1,
            truncated: false,
            mutationPolicy: 'diagnostic-only-preserve-existing-work',
            remediationOwner: 'lifecycle-janitor',
            anomalies: expect.arrayContaining([
              expect.objectContaining({
                workspaceId: 'ws-1',
                worktreePath: '/mnt/workspace_data/legacy-sibling',
                classification: 'noncanonical',
              }),
              expect.objectContaining({
                workspaceId: 'missing-workspace',
                worktreePath: '.worktrees/unresolved',
                classification: 'unresolved',
              }),
            ]),
          },
        },
      });
      expect(gitCalls).toEqual([]);

      const persisted = await store.readShared();
      expect(persisted.worktrees).toHaveLength(3);
      expect(persisted.worktrees).toEqual(expect.arrayContaining([
        expect.objectContaining({ worktreePath: '/mnt/workspace_data/legacy-sibling' }),
      ]));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // #80 slice 3: the lifecycle reconciler needs the owned-worktree ledger as
  // read-only data; the snapshot must never be a writable handle into state.
  it('exposes the owned-worktree ledger as a read-only snapshot', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-ledger-'));
    const runtimeStatePath = path.join(directory, 'upgrade-runtime.json');
    try {
      const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
      await store.updateShared(() => ({
        plugins: [],
        worktrees: [{
          workspaceId: 'ws-1',
          worktreePath: '.worktrees/agent-1',
          ref: 'main',
          owner: 'client-a',
          ownerSessionId: 'session-a',
          createdAt: '2026-10-05T00:00:00.000Z',
        }],
      }));

      const runtime = new UpgradeRuntimeService({ runtimeStatePath, platform: 'linux' }, actor);
      const entries = await runtime.worktreeLedgerEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        workspaceId: 'ws-1',
        worktreePath: '.worktrees/agent-1',
        ref: 'main',
        owner: 'client-a',
        ownerSessionId: 'session-a',
      });

      (entries[0] as { worktreePath: string }).worktreePath = 'tampered';
      expect((await runtime.worktreeLedgerEntries())[0]?.worktreePath).toBe('.worktrees/agent-1');
      expect((await store.readShared()).worktrees[0]?.worktreePath).toBe('.worktrees/agent-1');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports no owned worktrees when the runtime has no shared state store', async () => {
    expect(await new UpgradeRuntimeService({}, actor).worktreeLedgerEntries()).toEqual([]);
  });

  // The registry smoke invokes the complete phase catalog through every normal
  // boundary. Keep enough headroom for slower Windows/CI runners while still
  // failing a genuinely stuck registry invocation.
  it('smoke-invokes every phase tool through the normal registry boundary', async () => {
    const registry = new ToolRegistry({}, actor);
    for (const entry of UPGRADE_TOOL_CATALOG) {
      const response = await registry.invoke(entry.name, {});
      expect(response).toBeDefined();
      expect(response.structuredContent).toBeDefined();
    }
  }, 60_000);

  it('publishes strict upgrade schemas and rejects silently ignored arguments', async () => {
    const registry = new ToolRegistry({}, actor);
    const invalid = await registry.invoke('live_logs_query', { level: 'error' });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT' } });

    const valid = await registry.invoke('live_logs_query', { toolName: 'shell', phase: 'completed', limit: 10 });
    expect(valid.structuredContent).toBeDefined();

    const invalidTelemetry = await registry.invoke('telemetry_dashboard', { unexpected: true });
    expect(invalidTelemetry.isError).toBe(true);
    const validTelemetry = await registry.invoke('telemetry_dashboard', { traceId: 'a'.repeat(32), limit: 5 });
    expect(validTelemetry.isError).not.toBe(true);
    expect(validTelemetry.structuredContent).toMatchObject({
      traceInspection: { available: false, traceId: 'a'.repeat(32), limit: 5, returned: 0 },
    });
    const telemetryTool = registry.list().find((tool) => tool.name === 'telemetry_dashboard');
    expect(telemetryTool?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });

    const runtime = new UpgradeRuntimeService({}, actor);
    const described = await runtime.execute('tool_describe', { name: 'live_logs_query' });
    expect(described).toMatchObject({ ok: true, value: {
      found: true,
      contractSource: 'upgrade-tool-contracts',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object' },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      execution: { taskSupport: 'forbidden' },
    } });
    await expect(runtime.execute('tool_describe', { name: 'telemetry_dashboard' })).resolves.toMatchObject({ ok: true, value: {
      found: true,
      contractSource: 'upgrade-tool-contracts',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    } });
  });

  it('discovers core URL install tools through the ChatGPT-facing tool catalog without re-registering them as upgrade tools', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);

    await expect(runtime.execute('tool_describe', { name: 'skills_install' })).resolves.toMatchObject({
      ok: true,
      value: { found: true, contractSource: 'primitive-registry', permission: 'WRITE' },
    });
    await expect(runtime.execute('tool_describe', { name: 'mcp_install' })).resolves.toMatchObject({
      ok: true,
      value: { found: true, contractSource: 'primitive-registry', permission: 'WRITE' },
    });

    const skillSearch = await runtime.execute('tool_search', { query: 'install agent skill from github url' });
    const mcpSearch = await runtime.execute('tool_search', { query: 'install mcp server from github url' });
    expect(skillSearch.ok && skillSearch.value.matches.some((entry) => entry.name === 'skills_install')).toBe(true);
    expect(mcpSearch.ok && mcpSearch.value.matches.some((entry) => entry.name === 'mcp_install')).toBe(true);
  });

  it('routes prompts and searches capabilities without an LLM', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const route = await runtime.execute('route_intent', { prompt: 'Live Logs MCP activity ไม่ขึ้น' });
    expect(route).toMatchObject({ ok: true, value: { route: 'debug', domain: 'desktop/mcp/logging' } });
    const substringRoute = await runtime.execute('route_intent', { prompt: 'build the project package' });
    expect(substringRoute).toMatchObject({ ok: true, value: { route: 'workspace', reasonCodes: ['fallback:workspace'] } });
    const search = await runtime.execute('tool_search', { query: 'postgres schema inspection' });
    expect(search.ok).toBe(true);
    if (search.ok) expect(search.value).toHaveProperty('matches');
  });

  it('ranks primitive and upgrade tools with deterministic reasons without granting authorization', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const search = await runtime.execute('tool_dynamic_filter', { query: 'run a Linux WSL developer command', limit: 20, reranker: 'local' });

    expect(search).toMatchObject({ ok: true, value: {
      selectedModel: 'deterministic',
      reranker: {
        requested: 'local',
        disposition: 'unavailable',
        localExecutionPerformed: false,
        deterministicFallbackApplied: true,
      },
      fallbackReason: 'local_model_not_configured',
      primitiveToolsRemainAvailable: true,
      authorizationUnchanged: true,
      rankedCandidates: expect.arrayContaining([
        expect.objectContaining({
          name: 'wsl_exec',
          permission: 'EXECUTE',
          reasonCodes: expect.any(Array),
          rankingSignals: expect.objectContaining({
            readiness: 'operational',
            telemetrySamples: 0,
            successRate: null,
            p95LatencyMs: null,
          }),
        }),
      ]),
    } });
    if (search.ok) expect(search.value.rankedCandidates[0]?.name).toBe('wsl_exec');
  });

  it('exposes bounded readiness, risk, and schema-fit ranking signals without changing authorization', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const search = await runtime.execute('tool_dynamic_filter', {
      query: 'database sql params query',
      limit: 30,
    });

    expect(search).toMatchObject({ ok: true, value: { authorizationUnchanged: true, rankedCandidates: expect.any(Array) } });
    if (search.ok) {
      const dbQuery = search.value.rankedCandidates.find((candidate) => candidate.name === 'db_query');
      expect(dbQuery).toMatchObject({
        permission: 'READ',
        rankingSignals: {
          readiness: 'dependency_gated',
          schemaMatchedFields: expect.arrayContaining(['database', 'sql', 'params']),
          telemetrySamples: 0,
          successRate: null,
          p95LatencyMs: null,
        },
      });
      expect(dbQuery?.reasonCodes).toEqual(expect.arrayContaining([
        'readiness:dependency-gated',
        'schema-field:database',
        'schema-field:sql',
        'schema-field:params',
      ]));
    }
  });

  it('keeps shared-core lifecycle and workspace harness tools discoverable through the public registry boundary', async () => {
    const registry = new ToolRegistry({}, actor);

    for (const name of ['task_bootstrap', 'policy_snapshot', 'mcp_list', 'mcp_describe', 'skills_list', 'skills_read', 'workspace_bootstrap', 'prepare_code_change'] as const) {
      const search = await registry.invoke('tool_search', { query: name, limit: 20 });
      const described = await registry.invoke('tool_describe', { name });

      expect(search.structuredContent).toMatchObject({ matches: expect.any(Array) });
      const matches = (search.structuredContent as { matches: Array<{ name: string }> }).matches;
      expect(matches.map((entry) => entry.name)).toContain(name);
      expect(described.structuredContent).toMatchObject({ found: true, name });
      if (name === 'prepare_code_change') {
        expect(described.structuredContent).toMatchObject({
          contractSource: 'primitive-registry-canonical',
          inputSchema: {
            type: 'object',
            properties: {
              workspaceId: { type: 'string' },
              filePath: { type: 'string' },
              proposedSymbol: { type: 'string' },
              runGodkillerSafetyCheck: { type: 'boolean' },
            },
            required: ['workspaceId', 'filePath'],
            additionalProperties: false,
          },
        });
      }
    }
  });

  it('exports the effective canonical host schema catalog with drift fingerprints and standalone fallback', async () => {
    const registry = new ToolRegistry({}, actor);
    const summary = await registry.invoke('tool_schema_list', {});
    expect(summary.isError).not.toBe(true);
    const summaryValue = summary.structuredContent as {
      schemas: Array<Record<string, unknown>>;
      catalogFingerprint: string;
      total: number;
      detail: string;
      omittedFields: string[];
      hint: string;
    };
    expect(summaryValue).toMatchObject({ detail: 'summary', total: summaryValue.schemas.length });
    expect(summaryValue.omittedFields).toEqual(['schema', 'inputSchema', 'outputSchema', 'annotations', 'execution', 'schemaFingerprint']);
    expect(summaryValue.hint).toContain('tool_describe');
    expect(summaryValue.schemas.every((row) => row.schema === undefined && row.inputSchema === undefined && row.outputSchema === undefined && typeof row.inputSignature === 'string')).toBe(true);
    expect(summaryValue.schemas.find((row) => row.id === 'prepare_code_change')).toMatchObject({
      version: '1.0.0',
      permissions: ['READ'],
      source: 'canonical-tool-registry',
      readOnly: true,
      destructive: false,
    });
    // Required inputs are marked in the compact signature.
    const prepareSignature = String(summaryValue.schemas.find((row) => row.id === 'prepare_code_change')?.inputSignature);
    expect(prepareSignature).toContain('workspaceId*');
    expect(prepareSignature).toContain('filePath*');

    const listed = await registry.invoke('tool_schema_list', { detail: 'full' });

    expect(listed.isError).not.toBe(true);
    const listedValue = listed.structuredContent as {
      schemas: Array<Record<string, unknown>>;
      catalogFingerprint: string;
    };
    expect(listedValue.catalogFingerprint).toBe(summaryValue.catalogFingerprint);
    const expectedNames = registry.listExposedDefinitions().map((tool) => tool.name).sort();
    const canonicalSchemas = listedValue.schemas.filter((schema) => schema.source === 'canonical-tool-registry');
    expect(canonicalSchemas.map((schema) => String(schema.id)).sort()).toEqual(expectedNames);
    expect(listedValue.catalogFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(canonicalSchemas.every((schema) => /^[a-f0-9]{64}$/.test(String(schema.schemaFingerprint)))).toBe(true);

    const byId = new Map(canonicalSchemas.map((schema) => [String(schema.id), schema]));
    for (const name of ['workspace_bootstrap', 'prepare_code_change'] as const) {
      const described = await registry.invoke('tool_describe', { name });
      expect(described.isError, name).not.toBe(true);
      const describedValue = described.structuredContent as {
        inputSchema: unknown;
        outputSchema: unknown;
        annotations: unknown;
        execution: unknown;
      };
      expect(byId.get(name), name).toMatchObject({
        id: name,
        version: '1.0.0',
        permissions: ['READ'],
        source: 'canonical-tool-registry',
        inputSchema: describedValue.inputSchema,
        outputSchema: describedValue.outputSchema,
        annotations: describedValue.annotations,
        execution: describedValue.execution,
        schemaFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
    expect(byId.get('workspace_bootstrap')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['workspaceId'],
      additionalProperties: false,
    });
    expect(byId.get('prepare_code_change')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['workspaceId', 'filePath'],
      additionalProperties: false,
    });
    // `detail=full` keeps the historical duplicate alias next to inputSchema.
    expect(byId.get('prepare_code_change')?.schema).toEqual(byId.get('prepare_code_change')?.inputSchema);

    const standalone = new UpgradeRuntimeService({}, actor);
    const fallback = await standalone.execute('tool_schema_list', {});
    expect(fallback).toMatchObject({ ok: true, value: { catalogFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    if (fallback.ok) {
      const schemas = (fallback.value as { schemas: Array<Record<string, unknown>> }).schemas;
      expect(schemas).toHaveLength(UPGRADE_TOOL_CATALOG.length);
      expect(schemas.every((schema) => schema.source === 'upgrade-catalog-fallback')).toBe(true);
    }
  });

  it('keeps registered schema safety flags truthful and distinguishes unknown from empty inputs', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const registered = await runtime.execute('tool_schema_register', {
      id: 'custom-danger',
      version: '1.0.0',
      permission: 'DANGEROUS',
      schema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
    });
    expect(registered).toMatchObject({ ok: true });
    const open = await runtime.execute('tool_schema_register', {
      id: 'custom-open',
      version: '1.0.0',
      permission: 'READ',
      schema: { type: 'object' },
    });
    expect(open).toMatchObject({ ok: true });

    const listed = await runtime.execute('tool_schema_list', {});
    if (!listed.ok) throw new Error('expected a schema listing');
    const rows = (listed.value as { schemas: Array<Record<string, unknown>> }).schemas;
    // Registered schemas persist no annotations, so the permission has to decide:
    // reporting `destructive: false` for a DANGEROUS registration would be a lie.
    expect(rows.find((row) => row.id === 'custom-danger')).toMatchObject({
      permissions: ['DANGEROUS'],
      source: 'registered',
      readOnly: false,
      destructive: true,
      inputSignature: 'target*',
    });
    // An object schema without `additionalProperties: false` still accepts fields
    // the listing cannot name, which is not the same as "takes no input".
    expect(rows.find((row) => row.id === 'custom-open')).toMatchObject({
      readOnly: true,
      destructive: false,
      inputSignature: '…',
    });
    // A closed schema with no properties really does take nothing.
    const bare = await runtime.execute('tool_schema_register', {
      id: 'custom-bare',
      version: '1.0.0',
      permission: 'READ',
      schema: { type: 'object', properties: {}, additionalProperties: false },
    });
    expect(bare).toMatchObject({ ok: true });
    const afterBare = await runtime.execute('tool_schema_list', {});
    if (!afterBare.ok) throw new Error('expected a schema listing');
    const bareRows = (afterBare.value as { schemas: Array<Record<string, unknown>> }).schemas;
    expect(bareRows.find((row) => row.id === 'custom-bare')?.inputSignature).toBe('');

    // `execute` bypasses the zod boundary, so the enum is enforced here too
    // instead of silently falling back to a summary.
    await expect(runtime.execute('tool_schema_list', { detail: 'FULL' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('excludes user-disabled tools from dynamic discovery, ranking, describe, and category counts', async () => {
    const baseline = new UpgradeRuntimeService({}, actor);
    const beforeCategories = await baseline.execute('tool_categories', {});
    const runtime = new UpgradeRuntimeService({}, actor, undefined, (name) => name !== 'read_file');
    const search = await runtime.execute('tool_search', { query: 'read file', limit: 100 });
    const dynamic = await runtime.execute('tool_dynamic_filter', { query: 'read file', limit: 100 });
    const described = await runtime.execute('tool_describe', { name: 'read_file' });
    const afterCategories = await runtime.execute('tool_categories', {});

    expect(search).toMatchObject({ ok: true, value: { matches: expect.any(Array), rankedCandidates: expect.any(Array) } });
    expect(dynamic).toMatchObject({ ok: true, value: { matches: expect.any(Array), rankedCandidates: expect.any(Array) } });
    if (search.ok) {
      expect(search.value.matches.map((entry) => entry.name)).not.toContain('read_file');
      expect(search.value.rankedCandidates.map((entry) => entry.name)).not.toContain('read_file');
    }
    if (dynamic.ok) {
      expect(dynamic.value.matches.map((entry) => entry.name)).not.toContain('read_file');
      expect(dynamic.value.rankedCandidates.map((entry) => entry.name)).not.toContain('read_file');
    }
    expect(described).toEqual({ ok: true, value: { found: false, name: 'read_file' } });
    if (beforeCategories.ok && afterCategories.ok) {
      expect(afterCategories.value.categories).toEqual(beforeCategories.value.categories);
    }
  });

  it('ranks guarded exact file editing ahead of shell for source repairs', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const search = await runtime.execute('tool_function_find', {
      prompt: 'replace exact text in a TypeScript source file without a shell script',
      limit: 10,
    });

    expect(search).toMatchObject({ ok: true, value: { rankedCandidates: expect.any(Array) } });
    if (search.ok) {
      const names = search.value.rankedCandidates.map((candidate) => candidate.name);
      expect(names[0]).toBe('edit_file');
      const shellIndex = names.indexOf('shell');
      if (shellIndex >= 0) expect(names.indexOf('edit_file')).toBeLessThan(shellIndex);
    }
  });

  it('advertises guarded file editing as the preferred alternative to shell rewriting', () => {
    const registry = new ToolRegistry({}, actor);
    const byName = new Map(registry.list().map((tool) => [tool.name, tool.description]));
    expect(byName.get('edit_file')).toContain('First choice');
    expect(byName.get('edit_file')).toContain('instead of shell');
    expect(byName.get('shell')).toContain('Never use shell as a source/config/text editor');
    expect(byName.get('shell')).toContain('call edit_file first');
    expect(byName.get('shell')).toContain('rejected before native approval');
  });

  it('returns route reason codes and a measurable deterministic model selection', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const route = await runtime.execute('route_intent', { prompt: 'debug the WSL task timeout and inspect live logs' });

    expect(route).toMatchObject({ ok: true, value: {
      route: 'debug',
      selectedModel: 'deterministic',
      reasonCodes: expect.arrayContaining(['keyword:debug', 'keyword:wsl']),
      authorizationUnchanged: true,
    } });
  });

  it('keeps context reads unrestricted while asking for dangerous actions', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const read = await runtime.execute('permission_check', { action: 'filesystem.read' });
    const remove = await runtime.execute('permission_check', { action: 'filesystem.delete' });
    expect(read).toMatchObject({ ok: true, value: { decision: 'allow', class: 'read-or-safe', contextAccess: 'unrestricted' } });
    expect(remove).toMatchObject({ ok: true, value: { decision: 'ask', class: 'dangerous', contextAccess: 'unrestricted' } });
  });

  it('names the receipt a publish needs instead of calling it a safe read', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    // Every publish shape is classified as a publish, never as a safe read.
    for (const action of ['git push origin HEAD:refs/heads/goal/publish', 'git_publish', 'publish_approve', 'git.publish', 'git_publish_preflight']) {
      await expect(runtime.execute('permission_check', { action })).resolves.toMatchObject({
        ok: true,
        value: { action, decision: 'allow', class: 'publish', contextAccess: 'unrestricted' },
      });
    }
    // Only the actions that mint or spend a receipt name one. A shell push is
    // denied outright and the preflight only reports, so neither may claim it.
    for (const action of ['git_publish', 'git.publish', 'publish_approve', 'publish.approve', ' git_publish ']) {
      await expect(runtime.execute('permission_check', { action }))
        .resolves.toMatchObject({ ok: true, value: { approval: 'single-use-receipt' } });
    }
    for (const action of ['git push origin HEAD:refs/heads/goal/publish', 'git_publish_preflight']) {
      const probe = await runtime.execute('permission_check', { action });
      if (!probe.ok) throw new Error('permission_check must answer');
      expect(Object.prototype.hasOwnProperty.call(probe.value, 'approval')).toBe(false);
    }
    // A near-miss must not be promoted to a publish: only the publish verbs do.
    for (const action of ['git_pull', 'filesystem.publish']) {
      await expect(runtime.execute('permission_check', { action }))
        .resolves.toMatchObject({ ok: true, value: { decision: 'allow', class: 'read-or-safe' } });
    }
    // A destructive publish is a delete first, and keeps the base answer.
    const forceDelete = await runtime.execute('permission_check', { action: 'git push --delete origin goal/publish' });
    if (!forceDelete.ok) throw new Error('permission_check must answer');
    expect(forceDelete.value).toMatchObject({ decision: 'ask', class: 'dangerous' });
    expect(Object.prototype.hasOwnProperty.call(forceDelete.value, 'approval')).toBe(false);
  });

  it('keeps hooks create-only and makes plugin mutations persistent when runtime state is configured', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);

    await expect(runtime.execute('hook_register', { name: 'audit', event: 'beforeTool' }))
      .resolves.toMatchObject({ ok: true, value: { registered: true } });
    await expect(runtime.execute('hook_register', { name: 'audit', event: 'afterTool' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    await expect(runtime.execute('plugin_list', {})).resolves.toMatchObject({
      ok: true,
      value: { tool: 'plugin_list', status: 'ready', available: true, ready: true, executed: true, plugins: [], persistence: 'memory_only' },
    });
    for (const [name, input] of [
      ['plugin_install', { name: 'safe-plugin' }],
      ['plugin_enable', { name: 'safe-plugin' }],
      ['plugin_disable', { name: 'safe-plugin' }],
      ['plugin_remove', { name: 'safe-plugin', userConfirmed: true }],
    ] as const) {
      await expect(runtime.execute(name, input)).resolves.toMatchObject({
        ok: true,
        value: { tool: name, status: 'needs_setup', available: false, ready: false, executed: false, requirements: ['persistent runtime state path'] },
      });
    }

    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-plugin-registry-'));
    try {
      const persistent = new UpgradeRuntimeService({ runtimeStatePath: path.join(directory, 'runtime.json') }, actor);
      await expect(persistent.execute('plugin_install', { name: 'safe-plugin', source: 'local-test-registry', version: '1.2.3' })).resolves.toMatchObject({
        ok: true, value: {
          tool: 'plugin_install', status: 'ready', executed: true, name: 'safe-plugin', enabled: true,
          source: 'local-test-registry', version: '1.2.3', trustTier: 'external', namespace: 'plugin:safe-plugin',
          persistence: 'shared_locked_state',
        },
      });
      await expect(persistent.execute('plugin_list', {})).resolves.toMatchObject({
        ok: true, value: {
          status: 'ready',
          plugins: [{ name: 'safe-plugin', enabled: true, source: 'local-test-registry', version: '1.2.3', trustTier: 'external', namespace: 'plugin:safe-plugin' }],
          persistence: 'shared_locked_state',
        },
      });
      await expect(persistent.execute('plugin_disable', { name: 'safe-plugin' })).resolves.toMatchObject({
        ok: true, value: { status: 'ready', executed: true, enabled: false, previousEnabled: true },
      });
      await expect(persistent.execute('plugin_enable', { name: 'safe-plugin' })).resolves.toMatchObject({
        ok: true, value: { status: 'ready', executed: true, enabled: true, previousEnabled: false },
      });
      await expect(persistent.execute('plugin_remove', { name: 'safe-plugin', userConfirmed: true })).resolves.toMatchObject({
        ok: true, value: { status: 'ready', executed: true, removed: true },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('forwards bounded execution trace metadata into compound and test insight searches', async () => {
    const traceId = '6'.repeat(32);
    const traceparent = `00-${traceId}-${'7'.repeat(16)}-01`;
    const observed: Array<{ readonly method: string; readonly trace: unknown }> = [];
    const runtime = new UpgradeRuntimeService({
      search: {
        async searchText(...args: Parameters<NonNullable<McpApplicationServices['search']>['searchText']>): Promise<ReturnType<typeof ok>> {
          observed.push({ method: 'text', trace: args[4] });
          return ok({ matches: [], truncated: false });
        },
        async searchFiles(...args: Parameters<NonNullable<McpApplicationServices['search']>['searchFiles']>): Promise<ReturnType<typeof ok>> {
          observed.push({ method: 'files', trace: args[4] });
          return ok({ paths: [], truncated: false });
        },
      },
      file: { async readFile(): Promise<ReturnType<typeof ok>> { return ok({ path: 'src/app.ts', content: '', startLine: 1, endLine: 1, encoding: 'utf8' as const, byteLength: 0 }); } },
      git: { async status(): Promise<ReturnType<typeof ok>> { return ok({ entries: [] }); } },
    } as unknown as McpApplicationServices, actor);
    const executionContext = { traceContext: { traceId, traceParent: traceparent } };

    await expect(runtime.execute('debug_context', { workspaceId: 'workspace-1', query: 'login' }, undefined, undefined, executionContext)).resolves.toMatchObject({ ok: true });
    await expect(runtime.execute('discover_tests', { workspaceId: 'workspace-1' }, undefined, undefined, executionContext)).resolves.toMatchObject({ ok: true });
    await expect(runtime.execute('coverage_context', { workspaceId: 'workspace-1' }, undefined, undefined, executionContext)).resolves.toMatchObject({ ok: true });
    expect(observed).toEqual([
      { method: 'text', trace: { traceparent } },
      { method: 'files', trace: { traceparent } },
      { method: 'files', trace: { traceparent } },
      { method: 'files', trace: { traceparent } },
    ]);
  });

  it('shares context economy telemetry between workspace context and the stats tool', async () => {
    const registry = new ToolRegistry({
      workspaceInfo: { async list(): Promise<ReturnType<typeof ok>> { return ok([{ id: 'workspace-1' }]); } },
      search: {
        async searchText(): Promise<ReturnType<typeof ok>> { return ok({ matches: [{ path: 'src/app.ts', line: 1, text: 'login' }], truncated: false }); },
        async searchFiles(): Promise<ReturnType<typeof ok>> { return ok({ paths: ['src/app.ts'], truncated: false }); },
      },
      file: { async readFile(): Promise<ReturnType<typeof ok>> { return ok({ path: 'src/app.ts', content: 'export function login() {}\n', startLine: 1, endLine: 1, encoding: 'utf8' as const, byteLength: 28 }); } },
      git: { async status(): Promise<ReturnType<typeof ok>> { return ok({ entries: [] }); } },
    }, actor);

    const context = await registry.invoke('workspace_context', { query: 'login', workspaceId: 'workspace-1' });
    expect(context.isError).not.toBe(true);
    const stats = await registry.invoke('context_economy_stats', {});
    expect(stats.isError).not.toBe(true);
    expect(stats).toMatchObject({ structuredContent: { filesDiscovered: 1, filesDelivered: 1 } });
  });

  it('persists redacted session state and reports task execution unavailable truthfully', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-runtime-'));
    const statePath = path.join(directory, 'runtime.json');
    const first = new UpgradeRuntimeService({ runtimeStatePath: statePath }, actor);
    await first.execute('session_checkpoint', { summary: 'inspect logs', token: 'must-not-be-retained' });
    const second = new UpgradeRuntimeService({ runtimeStatePath: statePath }, actor);
    const resumed = await second.execute('session_context', {});
    expect(resumed).toMatchObject({ ok: true, value: { checkpoints: [{ summary: 'inspect logs' }] } });
    const task = await second.execute('task_create', { instruction: 'run tests' });
    expect(task).toMatchObject({
      ok: true,
      value: {
        tool: 'task_create', status: 'needs_setup', available: false, ready: false, executed: false,
        requirements: ['local shell task runtime'],
      },
    });
  });

  it('keeps Git worktree spawning path-scoped and dry-run first', async () => {
    const calls: unknown[] = [];
    const runtime = new UpgradeRuntimeService({
      platform: 'win32',
      git: {
        async run(_actor, request): Promise<ReturnType<typeof ok>> {
          calls.push(request);
          return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
        },
      },
    }, actor);

    await expect(runtime.execute('git_worktree_spawn', { workspaceId: 'ws-1', worktreePath: '.worktrees/agent-1', ref: 'main' })).resolves.toMatchObject({ ok: true, value: { dryRun: true, sideEffectsStarted: false } });
    await expect(runtime.execute('git_worktree_spawn', { workspaceId: 'ws-1', worktreePath: '..\\outside', ref: 'main', dryRun: false, userConfirmed: true })).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    await expect(runtime.execute('git_worktree_spawn', { workspaceId: 'ws-1', worktreePath: '.worktrees/agent-1', ref: 'main', dryRun: false })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    await expect(runtime.execute('git_worktree_spawn', { workspaceId: 'ws-1', worktreePath: '.worktrees/agent-1', ref: 'main', dryRun: false, userConfirmed: true })).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(calls).toEqual([]);

    await expect(runtime.execute('git_worktree_spawn', {
      workspaceId: 'ws-1', worktreePath: 'E:\\outside\\agent-1', ref: 'main', dryRun: false,
    }, undefined, fullBypassAuthorization)).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    await expect(runtime.execute('git_worktree_spawn', {
      workspaceId: 'ws-1', worktreePath: '.worktrees/full-bypass-agent', ref: 'main', dryRun: false,
    }, undefined, fullBypassAuthorization)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(calls).toEqual([]);
  });

  it('requires an explicit recovery override before dependency bootstrap can be skipped', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-recovery-'));
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-1',
              displayName: 'recovery fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(): Promise<ReturnType<typeof ok>> {
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
        },
      }, actor);

      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-1',
        worktreePath: '.worktrees/no-deps',
        ref: 'main',
        bootstrapDependencies: false,
        dryRun: false,
        userConfirmed: true,
      })).resolves.toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });

      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-1',
        worktreePath: '.worktrees/emergency-no-deps',
        ref: 'main',
        bootstrapDependencies: false,
        dependencyEmergencyOverride: true,
        dryRun: false,
        userConfirmed: true,
      })).resolves.toMatchObject({
        ok: true,
        value: {
          status: 'completed',
          dependencyEmergencyOverride: true,
          dependencyPolicy: {
            status: 'skipped',
            emergencyOverride: true,
            migrationPhase: 'migration_pending',
            integration: 'dependency_resource_manager_v1',
          },
        },
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('uses POSIX worktree syntax without rewriting foreign Windows paths', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-posix-'));
    const calls: unknown[] = [];
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-linux',
              displayName: 'posix fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request);
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
        },
      }, actor);

      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-linux', worktreePath: '..\\outside', ref: 'main', dryRun: false, userConfirmed: true,
      })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-linux', worktreePath: '../outside', ref: 'main', dryRun: false, userConfirmed: true,
      })).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-linux', worktreePath: '/mnt/workspace_data/thai-rag-issue6-foo', ref: 'main', dryRun: false,
      }, undefined, fullBypassAuthorization)).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-linux', worktreePath: '.worktrees/agent-1', ref: 'main', dryRun: false, userConfirmed: true,
      })).resolves.toMatchObject({ ok: true, value: { status: 'completed', worktreePath: '.worktrees/agent-1' } });
      expect(calls).toEqual([
        { workspaceId: 'ws-linux', args: ['worktree', 'list', '--porcelain', '-z'], userConfirmed: true },
        { workspaceId: 'ws-linux', args: ['worktree', 'add', '--detach', '.worktrees/agent-1', 'main'] },
      ]);
      await expect(runtime.execute('git_worktree_remove', {
        workspaceId: 'ws-linux', worktreePath: '.worktrees\\agent-1', dryRun: false, userConfirmed: true,
      })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('does not register ownership when Git refuses to create the worktree', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-refusal-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-1',
              displayName: 'refusal fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(): Promise<ReturnType<typeof ok>> {
            return ok({ exitCode: 128, stdout: '', stderr: 'fatal: invalid reference: missing-ref\n' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-1',
        worktreePath: '.worktrees/refused-agent',
        ref: 'missing-ref',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('invalid reference: missing-ref');
        // Every Git call in this fixture fails, including the listing, so the
        // refusal must not claim a leftover it never observed.
        expect(refused.error.message).not.toContain('Git still registers that path');
      }
      expect((await store.readShared()).worktrees).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('clears the registration a failed worktree creation left behind', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-leftover-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const calls: unknown[] = [];
    const removals: unknown[] = [];
    const leftoverPath = path.join(workspaceRoot, '.worktrees', 'leftover agent');
    let listCalls = 0;
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-leftover',
              displayName: 'leftover fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request.args);
            if (request.args[1] === 'list') {
              listCalls += 1;
              const leftover = listCalls === 1
                ? ''
                : `\0\0worktree ${leftoverPath}\0HEAD 2222222222222222222222222222222222222222\0detached\0`;
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0${leftover}\0`,
                stderr: '',
              });
            }
            return ok({ exitCode: 1, stdout: '', stderr: 'fatal: post-checkout hook failed\n' });
          },
          async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
            removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-leftover',
        worktreePath: '.worktrees/leftover agent',
        ref: 'main',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('post-checkout hook failed');
        expect(refused.error.message).toContain('was cleared, so a retry can reuse the path');
        expect(refused.error.message).not.toContain('Git still registers that path');
      }
      expect(removals).toEqual([{ workspaceId: 'ws-leftover', worktreePath: '.worktrees/leftover agent' }]);
      expect(calls).toEqual([
        ['worktree', 'list', '--porcelain', '-z'],
        ['worktree', 'add', '--detach', '.worktrees/leftover agent', 'main'],
        ['worktree', 'list', '--porcelain', '-z'],
      ]);
      expect((await store.readShared()).worktrees).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('reports why a leftover registration could not be cleared', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-leftover-dirty-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const removals: unknown[] = [];
    const leftoverPath = path.join(workspaceRoot, '.worktrees', 'dirty agent');
    let listCalls = 0;
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-leftover-dirty',
              displayName: 'dirty leftover fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            if (request.args[1] === 'list') {
              listCalls += 1;
              const leftover = listCalls === 1
                ? ''
                : `\0\0worktree ${leftoverPath}\0HEAD 2222222222222222222222222222222222222222\0detached\0`;
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0${leftover}\0`,
                stderr: '',
              });
            }
            return ok({ exitCode: 128, stdout: '', stderr: 'fatal: post-checkout hook failed\n' });
          },
          async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
            removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
            return ok({
              exitCode: 128,
              stdout: '',
              stderr: 'fatal: contains modified or untracked files, use --force to delete it\n',
            });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-leftover-dirty',
        worktreePath: '.worktrees/dirty agent',
        ref: 'main',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('could not be cleared');
        expect(refused.error.message).toContain('contains modified or untracked files');
        expect(refused.error.message).toContain("git worktree remove --force '.worktrees/dirty agent'");
        expect(refused.error.message).not.toContain('was cleared, so a retry can reuse the path');
      }
      expect(removals).toEqual([{ workspaceId: 'ws-leftover-dirty', worktreePath: '.worktrees/dirty agent' }]);
      expect((await store.readShared()).worktrees).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('cleans up a cancelled spawn instead of leaving the registration for the next attempt', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-cancelled-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const removals: unknown[] = [];
    const leftoverPath = path.join(workspaceRoot, '.worktrees', 'cancelled agent');
    const controller = new AbortController();
    let listCalls = 0;
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-cancelled',
              displayName: 'cancelled fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request, runSignal): Promise<ReturnType<typeof ok>> {
            if (request.args[1] === 'list') {
              // The real runner refuses to start once the caller's signal is
              // aborted, so a post-list bound to that signal cannot observe the
              // registration the cancelled add left behind.
              if (runSignal?.aborted === true) {
                return ok({ exitCode: -1, stdout: '', stderr: 'Git command cancelled\n' });
              }
              listCalls += 1;
              const leftover = listCalls === 1
                ? ''
                : `\0\0worktree ${leftoverPath}\0HEAD 2222222222222222222222222222222222222222\0detached\0`;
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0${leftover}\0`,
                stderr: '',
              });
            }
            controller.abort();
            return ok({ exitCode: -1, stdout: '', stderr: 'Git command cancelled\n' });
          },
          async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
            removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-cancelled',
        worktreePath: '.worktrees/cancelled agent',
        ref: 'main',
        dryRun: false,
        userConfirmed: true,
      }, controller.signal);

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('Git command cancelled');
        expect(refused.error.message).toContain('was cleared, so a retry can reuse the path');
      }
      expect(removals).toEqual([{ workspaceId: 'ws-cancelled', worktreePath: '.worktrees/cancelled agent' }]);
      expect((await store.readShared()).worktrees).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('serializes two spawns of the same managed path so the loser cannot delete the winner', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-same-path-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const removals: unknown[] = [];
    let registered = false;
    let addCalls = 0;
    let listingsSeen = 0;
    let addInFlight = false;
    let interleaved = false;
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
    let addStarted!: () => void;
    const addReached = new Promise<void>((resolve) => { addStarted = resolve; });
    let secondPreList!: () => void;
    const secondPreListDone = new Promise<void>((resolve) => { secondPreList = resolve; });
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-same-path',
              displayName: 'same path fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            if (request.args[1] === 'list') {
              listingsSeen += 1;
              // A listing that runs while the only add is still in flight is the
              // interleaving that lets the loser treat the winner's registration
              // as its own leftover.
              if (addInFlight) interleaved = true;
              if (listingsSeen === 2) secondPreList();
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0${
                  registered
                    ? `\0\0worktree ${path.join(workspaceRoot, '.worktrees', 'shared')}\0HEAD 2222222222222222222222222222222222222222\0detached\0`
                    : ''
                }\0`,
                stderr: '',
              });
            }
            addCalls += 1;
            if (registered) return ok({ exitCode: 128, stdout: '', stderr: 'fatal: already exists\n' });
            addInFlight = true;
            // Without the per-path lock the second spawn completes its pre-list
            // here, and the wait below is what lets it do so.
            await Promise.race([secondPreListDone, new Promise((resolve) => setTimeout(resolve, 250))]);
            // Real Git registers the worktree before the hook that fails, so the
            // registration is visible while the add is still running.
            registered = true;
            addStarted();
            await addGate;
            addInFlight = false;
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
          async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
            removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
        },
      }, actor);

      const spawn = (): Promise<{ readonly ok: boolean }> => runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-same-path',
        worktreePath: '.worktrees/shared',
        ref: 'main',
        bootstrapDependencies: false,
        dependencyEmergencyOverride: true,
        dryRun: false,
        userConfirmed: true,
      }) as Promise<{ readonly ok: boolean }>;

      const first = spawn();
      const second = spawn();
      await addReached;
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseAdd();
      const results = await Promise.all([first, second]);

      expect(results.filter((candidate) => candidate.ok)).toHaveLength(1);
      expect(interleaved).toBe(false);
      expect(addCalls).toBe(2);
      expect(removals).toEqual([]);
      expect((await store.readShared()).worktrees).toHaveLength(1);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('serializes same-path spawns across runtime instances that share one state path', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-cross-instance-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const removals: unknown[] = [];
    let registered = false;
    let addCalls = 0;
    let listingsSeen = 0;
    let addInFlight = false;
    let interleaved = false;
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
    let addStarted!: () => void;
    const addReached = new Promise<void>((resolve) => { addStarted = resolve; });
    let secondPreList!: () => void;
    const secondPreListDone = new Promise<void>((resolve) => { secondPreList = resolve; });
    try {
      const git = {
        async run(_actor: FileActor, request: { readonly args: readonly string[] }): Promise<ReturnType<typeof ok>> {
          if (request.args[1] === 'list') {
            listingsSeen += 1;
            if (addInFlight) interleaved = true;
            if (listingsSeen === 2) secondPreList();
            return ok({
              exitCode: 0,
              stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0${
                registered
                  ? `\0\0worktree ${path.join(workspaceRoot, '.worktrees', 'shared')}\0HEAD 2222222222222222222222222222222222222222\0detached\0`
                  : ''
              }\0`,
              stderr: '',
            });
          }
          addCalls += 1;
          if (registered) return ok({ exitCode: 128, stdout: '', stderr: 'fatal: already exists\n' });
          addInFlight = true;
          await Promise.race([secondPreListDone, new Promise((resolve) => setTimeout(resolve, 250))]);
          registered = true;
          addStarted();
          await addGate;
          addInFlight = false;
          return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
        },
        async removeManagedWorktree(_actor: FileActor, targetWorkspaceId: string, request: { readonly worktreePath: string }): Promise<ReturnType<typeof ok>> {
          removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
          return ok({ exitCode: 0, stdout: '', stderr: '' });
        },
      };
      const makeRuntime = (): UpgradeRuntimeService => new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-cross-instance',
              displayName: 'cross instance fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git,
      }, actor);
      const spawn = (runtime: UpgradeRuntimeService): Promise<{ readonly ok: boolean }> => runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-cross-instance',
        worktreePath: '.worktrees/shared',
        ref: 'main',
        bootstrapDependencies: false,
        dependencyEmergencyOverride: true,
        dryRun: false,
        userConfirmed: true,
      }) as Promise<{ readonly ok: boolean }>;

      // The server builds one runtime per request, session and connection, so the
      // serialization has to live in the shared state directory, not in this
      // object.
      const first = spawn(makeRuntime());
      const second = spawn(makeRuntime());
      await addReached;
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseAdd();
      const results = await Promise.all([first, second]);

      expect(results.filter((candidate) => candidate.ok)).toHaveLength(1);
      expect(interleaved).toBe(false);
      expect(addCalls).toBe(2);
      expect(removals).toEqual([]);
      expect((await store.readShared()).worktrees).toHaveLength(1);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('never clears a registration that existed before the failed attempt', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-pre-registered-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
    const calls: unknown[] = [];
    const removals: unknown[] = [];
    const leftoverPath = path.join(workspaceRoot, '.worktrees', 'other-owner');
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-pre-registered',
              displayName: 'pre-registered fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request.args);
            if (request.args[1] === 'list') {
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0worktree ${leftoverPath}\0HEAD 2222222222222222222222222222222222222222\0detached\0\0`,
                stderr: '',
              });
            }
            return ok({ exitCode: 128, stdout: '', stderr: 'fatal: already exists\n' });
          },
          async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
            removals.push({ workspaceId: targetWorkspaceId, worktreePath: request.worktreePath });
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-pre-registered',
        worktreePath: '.worktrees/other-owner',
        ref: 'main',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('already registered before this attempt');
        expect(refused.error.message).toContain('`git worktree remove .worktrees/other-owner`');
      }
      expect(removals).toEqual([]);
      expect((await store.readShared()).worktrees).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('does not claim a leftover registration when Git lists none', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-clean-refusal-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    const calls: unknown[] = [];
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-clean-refusal',
              displayName: 'clean refusal fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request.args);
            if (request.args[1] === 'list') {
              return ok({
                exitCode: 0,
                stdout: `worktree ${workspaceRoot}\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0`,
                stderr: '',
              });
            }
            return ok({ exitCode: 128, stdout: '', stderr: 'fatal: invalid reference: missing-ref\n' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-clean-refusal',
        worktreePath: '.worktrees/refused-agent',
        ref: 'missing-ref',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('invalid reference: missing-ref');
        expect(refused.error.message).not.toContain('Git still registers that path');
      }
      expect(calls).toEqual([
        ['worktree', 'list', '--porcelain', '-z'],
        ['worktree', 'add', '--detach', '.worktrees/refused-agent', 'missing-ref'],
        ['worktree', 'list', '--porcelain', '-z'],
      ]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('stays silent about leftovers when the worktree listing itself fails', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-listing-failure-'));
    const runtimeStatePath = path.join(workspaceRoot, 'upgrade-runtime.json');
    try {
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        runtimeStatePath,
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-listing-failure',
              displayName: 'listing failure fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
            if (request.args[1] === 'list') return err(appError('INTERNAL_ERROR', 'git service unavailable'));
            return ok({ exitCode: 1, stdout: '', stderr: 'fatal: post-checkout hook failed\n' });
          },
        },
      }, actor);

      const refused = await runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-listing-failure',
        worktreePath: '.worktrees/unlistable-agent',
        ref: 'main',
        dryRun: false,
        userConfirmed: true,
      });

      expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
      if (!refused.ok) {
        expect(refused.error.message).toContain('post-checkout hook failed');
        expect(refused.error.message).not.toContain('Git still registers that path');
      }
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('fails closed when actual managed worktree creation cannot resolve its owning workspace', async () => {
    const calls: unknown[] = [];
    const runtime = new UpgradeRuntimeService({
      platform: 'linux',
      git: {
        async run(_actor, request): Promise<ReturnType<typeof ok>> {
          calls.push(request);
          return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
        },
      },
    }, actor);

    await expect(runtime.execute('git_worktree_spawn', {
      workspaceId: 'ws-missing-owner',
      worktreePath: '.worktrees/agent-1',
      ref: 'main',
      bootstrapDependencies: false,
      dependencyEmergencyOverride: true,
      dryRun: false,
      userConfirmed: true,
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(calls).toEqual([]);
  });

  it('keeps Full Bypass usable after canonical managed-worktree containment validation', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-canonical-'));
    const calls: unknown[] = [];
    try {
      await mkdir(path.join(workspaceRoot, '.worktrees'), { recursive: true });
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-canonical',
              displayName: 'canonical containment fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request);
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
        },
      }, actor);

      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-canonical',
        worktreePath: '.worktrees/full-bypass-agent',
        ref: 'main',
        bootstrapDependencies: false,
        dependencyEmergencyOverride: true,
        dryRun: false,
      }, undefined, fullBypassAuthorization)).resolves.toMatchObject({
        ok: true,
        value: { status: 'completed', worktreePath: '.worktrees/full-bypass-agent' },
      });
      expect(calls).toEqual([
        { workspaceId: 'ws-canonical', args: ['worktree', 'list', '--porcelain', '-z'], userConfirmed: false },
        { workspaceId: 'ws-canonical', args: ['worktree', 'add', '--detach', '.worktrees/full-bypass-agent', 'main'] },
      ]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('rejects managed prefixes that canonicalize elsewhere inside the owning workspace', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-internal-root-'));
    const nonManagedRoot = path.join(workspaceRoot, 'non-managed');
    const calls: unknown[] = [];
    try {
      await mkdir(nonManagedRoot, { recursive: true });
      await symlink(nonManagedRoot, path.join(workspaceRoot, '.worktrees'), 'dir');

      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-internal-escape',
              displayName: 'internal managed-root escape fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request);
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
        },
      }, actor);

      await expect(runtime.execute('git_worktree_spawn', {
        workspaceId: 'ws-internal-escape',
        worktreePath: '.worktrees/escape',
        ref: 'main',
        bootstrapDependencies: false,
        dependencyEmergencyOverride: true,
        dryRun: false,
        userConfirmed: true,
      })).resolves.toMatchObject({
        ok: false,
        error: { code: 'PATH_OUTSIDE_WORKSPACE' },
      });
      expect(calls).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('rejects managed worktree paths whose canonical ancestor escapes through a symlink', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-root-'));
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-outside-'));
    const calls: unknown[] = [];
    try {
      await symlink(outsideRoot, path.join(workspaceRoot, '.worktrees'), 'dir');
      await mkdir(path.join(workspaceRoot, '.unified-mpc'), { recursive: true });
      await symlink(outsideRoot, path.join(workspaceRoot, '.unified-mpc', 'worktrees'), 'dir');

      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({
              id: 'ws-symlink',
              displayName: 'symlink containment fixture',
              rootPath: workspaceRoot,
              realRootPath: workspaceRoot,
              createdAt: '2026-10-05T00:00:00.000Z',
            });
          },
        },
        git: {
          async run(_actor, request): Promise<ReturnType<typeof ok>> {
            calls.push(request);
            return ok({ exitCode: 0, stdout: 'worktree ready', stderr: '' });
          },
        },
      }, actor);

      for (const worktreePath of ['.worktrees/escape', '.unified-mpc/worktrees/escape']) {
        await expect(runtime.execute('git_worktree_spawn', {
          workspaceId: 'ws-symlink',
          worktreePath,
          ref: 'main',
          bootstrapDependencies: false,
          dependencyEmergencyOverride: true,
          dryRun: false,
        }, undefined, fullBypassAuthorization)).resolves.toMatchObject({
          ok: false,
          error: { code: 'PATH_OUTSIDE_WORKSPACE' },
        });
      }
      expect(calls).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
      await rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('validates Ponytail workspace overrides before project profile persistence', async () => {
    const runtime = new UpgradeRuntimeService({
      file: {
        async writeFile(): Promise<ReturnType<typeof ok>> { return ok({ path: '.unified-mpc/project-profile.json' }); },
      } as McpApplicationServices['file'],
    }, actor);

    await expect(runtime.execute('project_profile_set', {
      workspaceId: 'workspace-1', profile: { language: 'typescript', ponytail: { mode: 'full' } },
    })).resolves.toMatchObject({
      ok: true, value: { dryRun: true, executed: false, profile: { ponytail: { mode: 'full' } } },
    });
    await expect(runtime.execute('project_profile_set', {
      workspaceId: 'workspace-1', profile: { ponytail: { mode: 'inherit' } },
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    await expect(runtime.execute('project_profile_set', {
      workspaceId: 'workspace-1', profile: { ponytail: 'full' },
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('uses trusted Full Bypass for inner always-confirm upgrade mutations', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    await runtime.execute('hook_register', { name: 'audit', event: 'beforeTool' });

    await expect(runtime.execute('hook_remove', { name: 'audit' }, undefined, fullBypassAuthorization))
      .resolves.toMatchObject({ ok: true, value: { removed: true } });
    await expect(runtime.execute('permission_check', { action: 'filesystem.delete' }, undefined, fullBypassAuthorization))
      .resolves.toMatchObject({ ok: true, value: { decision: 'allow', standardDecision: 'ask', authorizationMode: 'full_bypass' } });
    await expect(runtime.execute('permission_profile', {}, undefined, fullBypassAuthorization))
      .resolves.toMatchObject({ ok: true, value: { dangerousActions: 'application-approval-bypassed', hardBlocksRemain: false, operatingSystemAndRemotePolicyRemain: true } });
  });

  it('routes PowerPoint and Outlook upgrade tools into the Office capability', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = new UpgradeRuntimeService({
      platform: 'win32',
      capabilities: {
        async execute(tool: string, request: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
          expect(tool).toBe('office');
          calls.push(request);
          return ok({ app: request.app, action: request.action, ok: true });
        },
      },
      file: {
        async prepareExternalFileMutation(_actor, _workspaceId, request): Promise<ReturnType<typeof ok>> {
          return ok({
            sourcePaths: [...(request.sourcePaths ?? [])],
            targetPath: request.targetPath,
            targetRelativePath: 'copy.pptx',
            replacementBackup: { recoveryId: 'backup-1', recoveryPath: 'C:\\recovery\\backup-1\\payload' },
          });
        },
      } as McpApplicationServices['file'],
    }, actor);

    await expect(runtime.execute('office_ppt', { action: 'read', file_path: 'C:\\work\\deck.pptx' })).resolves.toMatchObject({
      ok: true, value: { executed: true, action: 'read' },
    });
    await expect(runtime.execute('office_ppt', { action: 'save_as', file_path: 'C:\\work\\deck.pptx', target_path: 'C:\\work\\copy.pptx' })).resolves.toMatchObject({
      ok: true, value: { dryRun: true, executed: false },
    });
    await expect(runtime.execute('office_ppt', {
      workspaceId: 'ws-1', action: 'save_as', file_path: 'C:\\work\\deck.pptx', target_path: 'C:\\work\\copy.pptx', dryRun: false, userConfirmed: true,
    })).resolves.toMatchObject({
      ok: true,
      value: { dryRun: false, executed: true, replacementBackup: { recoveryId: 'backup-1' } },
    });
    await expect(runtime.execute('office_outlook', { action: 'list_messages', folder: '\\Mailbox\\Inbox', max_messages: 250 })).resolves.toMatchObject({
      ok: true, value: { available: true, action: 'list_messages' },
    });
    expect(calls).toEqual([
      { app: 'powerpoint', action: 'read', file_path: 'C:\\work\\deck.pptx' },
      { app: 'powerpoint', action: 'save_as', file_path: 'C:\\work\\deck.pptx', target_path: 'C:\\work\\copy.pptx', userConfirmed: true },
      { app: 'outlook', action: 'list_messages', folder: '\\Mailbox\\Inbox', max_messages: 100 },
    ]);
  });

  it('forwards bounded execution trace ids into office capability calls (#136)', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = new UpgradeRuntimeService({
      platform: 'win32',
      capabilities: {
        async execute(tool: string, request: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
          expect(tool).toBe('office');
          calls.push(request);
          return ok({ app: request.app, action: request.action, ok: true });
        },
      },
    }, actor);
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['office_ppt', { action: 'read', file_path: 'C:\\work\\deck.pptx' }],
      ['office_outlook', { action: 'list_messages', folder: '\\Mailbox\\Inbox' }],
    ];
    const traceId = 'f'.repeat(32);
    const context = { traceContext: { traceId } };

    for (const [tool, input] of cases) {
      calls.length = 0;
      await expect(runtime.execute(tool, input, undefined, undefined, context)).resolves.toMatchObject({ ok: true });
      expect(calls[0]?.metadata).toEqual({ [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId });
    }

    for (const missingContext of [
      { traceContext: { traceId: 'not-a-trace-id' } },
      { traceContext: { traceParent: 'not-a-traceparent' } },
      undefined,
    ]) {
      for (const [tool, input] of cases) {
        calls.length = 0;
        await expect(runtime.execute(tool, input, undefined, undefined, missingContext)).resolves.toMatchObject({ ok: true });
        expect((calls[0]?.metadata as Record<string, unknown> | undefined)?.[CAPABILITY_TRACE_ID_METADATA_KEY]).toBeUndefined();
      }
    }
  });

  it('routes skills_import into the canonical Unified store without writing a workspace skill copy', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-canonical-skill-import-'));
    const fileReads: string[] = [];
    const workspaceWrites: string[] = [];
    const installs: unknown[] = [];
    try {
      const runtime = new UpgradeRuntimeService({
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({ id: 'ws-1', rootPath: root, realRootPath: root });
          },
        },
        file: {
          async readFile(_actor, _workspaceId, request) {
            fileReads.push(request.path);
            return ok({
              path: request.path,
              content: '---\nname: imported-skill\ndescription: Imported skill\n---\n# Imported\n',
              startLine: 1,
              endLine: 5,
              encoding: 'utf8' as const,
            });
          },
          async writeFile(_actor, _workspaceId, request) {
            workspaceWrites.push(request.path);
            return ok({ path: request.path, bytesWritten: 1 });
          },
        } as never,
        extensions: {
          async listSkills() {
            return ok({ skills: [] });
          },
        } as never,
        installer: {
          async installSkill(input) {
            installs.push(input);
            return ok({
              name: input.name,
              installedPaths: ['/canonical/extensions/skills/imported-skill/SKILL.md'],
              targets: input.targets,
            });
          },
        } as never,
      }, actor);

      const dryRun = await runtime.execute('skills_import', {
        workspaceId: 'ws-1',
        source_path: 'imports/imported-skill/SKILL.md',
      });
      expect(dryRun).toMatchObject({
        ok: true,
        value: {
          dryRun: true,
          executed: false,
          imported: false,
          target: 'unified-mpc',
          canonicalSkillId: 'skill:imported-skill',
        },
      });
      expect(installs).toEqual([]);
      expect(workspaceWrites).toEqual([]);

      const imported = await runtime.execute('skills_import', {
        workspaceId: 'ws-1',
        source_path: 'imports/imported-skill/SKILL.md',
        dryRun: false,
      });
      expect(imported).toMatchObject({
        ok: true,
        value: {
          dryRun: false,
          executed: true,
          imported: true,
          target: 'unified-mpc',
          canonicalSkillId: 'skill:imported-skill',
        },
      });
      expect(fileReads).toEqual([
        'imports/imported-skill/SKILL.md',
        'imports/imported-skill/SKILL.md',
      ]);
      expect(workspaceWrites).toEqual([]);
      expect(installs).toEqual([{
        name: 'imported-skill',
        source: path.join(root, 'imports', 'imported-skill', 'SKILL.md'),
        targets: ['unified-mpc'],
        scope: 'global',
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('requires explicit overwriteExisting before skills_import replaces a canonical same-name skill', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-canonical-skill-import-conflict-'));
    const installs: unknown[] = [];
    try {
      const runtime = new UpgradeRuntimeService({
        workspaceInfo: {
          async info(): Promise<ReturnType<typeof ok>> {
            return ok({ id: 'ws-1', rootPath: root, realRootPath: root });
          },
        },
        file: {
          async readFile(_actor, _workspaceId, request) {
            return ok({
              path: request.path,
              content: '---\nname: imported-skill\ndescription: Imported skill\n---\n# Replacement\n',
              startLine: 1,
              endLine: 5,
              encoding: 'utf8' as const,
            });
          },
        } as never,
        extensions: {
          async listSkills() {
            return ok({
              skills: [{
                id: 'unified-mpc-skills/imported-skill',
                name: 'imported-skill',
                description: 'Existing canonical skill',
                source: 'unified-mpc-skills',
                trustTier: 'user' as const,
                rootPath: '/canonical/extensions/skills',
                skillPath: '/canonical/extensions/skills/imported-skill/SKILL.md',
              }],
            });
          },
        } as never,
        installer: {
          async installSkill(input) {
            installs.push(input);
            return ok({
              name: input.name,
              installedPaths: ['/canonical/extensions/skills/imported-skill/SKILL.md'],
              targets: input.targets,
            });
          },
        } as never,
      }, actor);

      const blocked = await runtime.execute('skills_import', {
        workspaceId: 'ws-1',
        source_path: 'imports/imported-skill/SKILL.md',
        dryRun: false,
      });
      expect(blocked).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      });
      expect(installs).toEqual([]);

      const replaced = await runtime.execute('skills_import', {
        workspaceId: 'ws-1',
        source_path: 'imports/imported-skill/SKILL.md',
        dryRun: false,
        overwriteExisting: true,
      });
      expect(replaced).toMatchObject({
        ok: true,
        value: {
          imported: true,
          replacedExisting: true,
          target: 'unified-mpc',
        },
      });
      expect(installs).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the 50-prompt routing golden set in the top-20 with a local p95 budget', async () => {
    const templates = [
      ['run a Linux WSL developer command', 'wsl_exec'],
      ['capture a numbered native UI observation', 'vision_annotated_capture'],
      ['control a native desktop app with mouse and keyboard', 'computer_use'],
      ['read Thai and English text with offline OCR', 'vision'],
      ['detonate an artifact offline in Windows Sandbox', 'sandbox_exec'],
      ['watch an allowlisted ETW event provider', 'event_watch'],
      ['show TypeScript compiler diagnostics from LSP', 'lsp_diagnostics'],
      ['rename a symbol with a cross-file LSP edit plan', 'lsp_rename'],
      ['attach to an owned DAP debug adapter', 'debug_attach'],
      ['step the debugger and inspect locals', 'debug_step'],
      ['spawn an isolated Git worktree', 'git_worktree_spawn'],
      ['inspect the local database schema', 'db_inspect'],
      ['run a bounded local SQL database query', 'db_query'],
      ['create a PowerPoint slide through Office', 'office_ppt'],
      ['draft an Outlook message through Office', 'office_outlook'],
      ['extract tables from a PDF', 'pdf_extract_tables'],
      ['merge DOCX documents after approval', 'docx_merge'],
      ['plan a safe reversible self-healing fix', 'self_heal_plan'],
      ['import a compatible local agent skill', 'skills_import'],
      ['plan an owned parallel agent swarm', 'agent_swarm_run'],
      ['discover connected MCP servers in the hub', 'mcp_hub'],
      ['run a bounded shell process', 'shell'],
      ['act on a revalidated marked UI control', 'ui_target_action'],
      ['translate a registered Windows path to WSL', 'wsl_fs'],
      ['inspect context economy telemetry', 'context_economy_stats'],
      ['discover project tests', 'discover_tests'],
    ] as const;
    const golden = Array.from({ length: 50 }, (_, index) => ({ query: `${templates[index % templates.length]![0]} ${index}`, target: templates[index % templates.length]![1] }));
    const runtime = new UpgradeRuntimeService({}, actor);
    const latencies: number[] = [];
    for (const prompt of golden) {
      const started = performance.now();
      const result = await runtime.execute('tool_dynamic_filter', { query: prompt.query, limit: 20 });
      latencies.push(performance.now() - started);
      expect(result).toMatchObject({ ok: true, value: { rankedCandidates: expect.any(Array), primitiveToolsRemainAvailable: true } });
      if (result.ok) expect(result.value.rankedCandidates.map((candidate) => candidate.name)).toContain(prompt.target);
    }
    const sorted = [...latencies].sort((left, right) => left - right);
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.POSITIVE_INFINITY;
    expect(p95).toBeLessThan(50);
  });

describe('self-healing (Wave 8)', () => {
  it('plans safe reversible fixes from live evidence', async () => {
    const staleStart = new Date(Date.now() - 48 * 60 * 60 * 1_000).toISOString();
    const runtime = new UpgradeRuntimeService({
      workspaceIndex: {
        async status(): Promise<ReturnType<typeof ok>> { return ok({ indexed: false, snapshot: null }); },
        async indexWorkspace(): Promise<ReturnType<typeof ok>> { return ok({ entries: [] }); },
      },
      capabilities: {
        async execute(_tool: string, request: { operation?: string }): Promise<ReturnType<typeof ok>> {
          if (request.operation === 'list') {
            return ok({ tasks: [
              { task_id: 'stale-1', state: 'running', durable: true, started_at: staleStart },
              { task_id: 'fresh-1', state: 'running', durable: true, started_at: new Date().toISOString() },
              { task_id: 'done-1', state: 'completed', durable: true, started_at: staleStart },
            ] });
          }
          expect(request.operation).toBe('cancel');
          return ok({ task_id: request.task_id, state: 'cancelled' });
        },
      },
    }, actor);

    const plan = await runtime.execute('self_heal_plan', { workspaceId: 'ws-1' });
    expect(plan).toMatchObject({ ok: true, value: {
      tool: 'self_heal_plan', applied: false, planId: expect.any(String), mutationRequired: true, automaticDestructiveRetry: false,
      evidence: { index: { indexed: false }, durableTasks: { staleOlderThan24h: 1 } },
      safeReversibleFixes: [
        expect.objectContaining({ id: 'reindex-workspace', kind: 'reindex_workspace', requiresConfirmation: false }),
        expect.objectContaining({ id: 'cancel-stale-task-stale-1', kind: 'cancel_stale_task', requiresConfirmation: true }),
      ],
    } });

    await expect(runtime.execute('self_heal_apply', { workspaceId: 'ws-1' })).resolves.toMatchObject({ ok: true, value: { dryRun: true, applied: [] } });
    await expect(runtime.execute('self_heal_apply', { workspaceId: 'ws-1', dryRun: false })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    await expect(runtime.execute('self_heal_apply', { workspaceId: 'ws-1', dryRun: false, userConfirmed: true })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    if (!plan.ok) throw new Error('plan should be available');
    const planId = String((plan.value as { planId: string }).planId);
    const applied = await runtime.execute('self_heal_apply', { workspaceId: 'ws-1', planId, dryRun: false, userConfirmed: true, fixIds: ['cancel-stale-task-stale-1'] });
    expect(applied).toMatchObject({ ok: true, value: {
      dryRun: false, automaticDestructiveRetry: false,
      applied: [expect.objectContaining({ id: 'cancel-stale-task-stale-1', ok: true })],
    } });
  });

  it('reports an empty plan when everything is healthy', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    const plan = await runtime.execute('self_heal_plan', {});
    expect(plan).toMatchObject({ ok: true, value: { safeReversibleFixes: [], mutationRequired: false } });
  });
});
});

describe('durable task recovery routing (#170)', () => {
  it('forwards the workspace id as task owner metadata, and only then', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = new UpgradeRuntimeService({
      capabilities: {
        async execute(tool: string, request: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
          expect(tool).toBe('shell');
          calls.push(request);
          return ok({ tasks: [] });
        },
      },
    }, actor);

    await expect(runtime.execute('task_list', { workspaceId: 'workspace-a' })).resolves.toMatchObject({ ok: true });
    const scoped = (calls[0]?.metadata ?? {}) as Record<string, unknown>;
    expect(scoped[CAPABILITY_TASK_OWNER_METADATA_KEY]).toMatchObject({
      clientId: actor.clientId,
      workspaceId: 'workspace-a',
    });

    // The by-id operations shape their request in a separate branch, so a lost
    // workspace there would make a task findable but unreadable.
    for (const tool of ['task_status', 'task_result', 'task_cancel'] as const) {
      calls.length = 0;
      await expect(runtime.execute(tool, { taskId: 'task-1', workspaceId: 'workspace-a' })).resolves.toMatchObject({ ok: true });
      const metadata = (calls[0]?.metadata ?? {}) as Record<string, unknown>;
      expect(metadata[CAPABILITY_TASK_OWNER_METADATA_KEY]).toMatchObject({ workspaceId: 'workspace-a' });
    }

    // The workspace is what the store matches on. Without it the request stays
    // client/session-scoped, which is also why the MCP `tasks/list` protocol —
    // which has no workspace parameter — cannot see a workspace-owned task.
    calls.length = 0;
    await expect(runtime.execute('task_list', {})).resolves.toMatchObject({ ok: true });
    const unscoped = (calls[0]?.metadata ?? {}) as Record<string, unknown>;
    expect(unscoped[CAPABILITY_TASK_OWNER_METADATA_KEY]).not.toHaveProperty('workspaceId');
  });
});

describe('managed shell task trace forwarding (#136)', () => {
  it('forwards bounded execution trace ids alongside owner metadata for all managed task tools', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = new UpgradeRuntimeService({
      capabilities: {
        async execute(tool: string, request: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
          expect(tool).toBe('shell');
          calls.push(request);
          return ok({ tasks: [] });
        },
      },
    }, actor);
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['task_create', { executable: 'echo hi', workspaceId: 'workspace-a' }],
      ['task_list', { workspaceId: 'workspace-a' }],
      ['task_status', { taskId: 'task-1', workspaceId: 'workspace-a' }],
      ['task_result', { taskId: 'task-1', workspaceId: 'workspace-a' }],
      ['task_cancel', { taskId: 'task-1', workspaceId: 'workspace-a', userConfirmed: true }],
    ];
    const traceId = 'd'.repeat(32);

    for (const [tool, input] of cases) {
      calls.length = 0;
      await expect(runtime.execute(tool, input, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true });
      expect(calls[0]?.metadata).toEqual(expect.objectContaining({
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: expect.objectContaining({ clientId: actor.clientId, workspaceId: 'workspace-a' }),
        [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId,
      }));
    }

    for (const context of [
      { traceContext: { traceId: 'not-a-trace-id' } },
      { traceContext: { traceParent: 'not-a-traceparent' } },
      undefined,
    ]) {
      for (const [tool, input] of cases) {
        calls.length = 0;
        await expect(runtime.execute(tool, input, undefined, undefined, context))
          .resolves.toMatchObject({ ok: true });
        const metadata = (calls[0]?.metadata ?? {}) as Record<string, unknown>;
        expect(metadata[CAPABILITY_TASK_OWNER_METADATA_KEY]).toMatchObject({ clientId: actor.clientId, workspaceId: 'workspace-a' });
        expect(metadata[CAPABILITY_TRACE_ID_METADATA_KEY]).toBeUndefined();
      }
    }
  });
});

describe('self-heal trace forwarding (#136)', () => {
  const staleStart = new Date(Date.now() - 48 * 60 * 60 * 1_000).toISOString();

  const runtimeWithCalls = (calls: Record<string, unknown>[]): UpgradeRuntimeService => new UpgradeRuntimeService({
    capabilities: {
      async execute(tool: string, request: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
        expect(tool).toBe('shell');
        calls.push(request);
        if (request.operation === 'list') {
          return ok({ tasks: [{ task_id: 'stale-1', state: 'running', durable: true, started_at: staleStart }] });
        }
        return ok({ task_id: request.task_id, state: 'cancelled' });
      },
    },
  }, actor);

  it('forwards bounded execution trace ids into self-heal plan list and apply list/cancel shell calls', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = runtimeWithCalls(calls);
    const traceId = 'e'.repeat(32);
    const context = { traceContext: { traceId } };

    const plan = await runtime.execute('self_heal_plan', { workspaceId: 'ws-1' }, undefined, undefined, context);
    expect(plan).toMatchObject({ ok: true, value: { mutationRequired: true, safeReversibleFixes: [
      expect.objectContaining({ id: 'cancel-stale-task-stale-1', kind: 'cancel_stale_task' }),
    ] } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.operation).toBe('list');
    expect(calls[0]?.metadata).toEqual({ [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId });

    if (!plan.ok) throw new Error('plan should be available');
    const planId = String((plan.value as { planId: string }).planId);
    calls.length = 0;
    const applied = await runtime.execute('self_heal_apply', { workspaceId: 'ws-1', planId, dryRun: false, userConfirmed: true, fixIds: ['cancel-stale-task-stale-1'] }, undefined, undefined, context);
    expect(applied).toMatchObject({ ok: true, value: { dryRun: false, applied: [
      expect.objectContaining({ id: 'cancel-stale-task-stale-1', ok: true }),
    ] } });
    expect(calls.map((call) => call.operation)).toEqual(['list', 'cancel']);
    for (const call of calls) {
      expect(call.metadata).toEqual({ [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId });
    }
  });

  it('ignores malformed or absent trace contexts while preserving plan and apply behavior', async () => {
    const calls: Record<string, unknown>[] = [];
    const runtime = runtimeWithCalls(calls);

    for (const context of [
      { traceContext: { traceId: 'not-a-trace-id' } },
      { traceContext: { traceParent: 'not-a-traceparent' } },
      undefined,
    ]) {
      calls.length = 0;
      const plan = await runtime.execute('self_heal_plan', { workspaceId: 'ws-1' }, undefined, undefined, context);
      expect(plan).toMatchObject({ ok: true, value: { mutationRequired: true, safeReversibleFixes: [
        expect.objectContaining({ id: 'cancel-stale-task-stale-1', kind: 'cancel_stale_task' }),
      ] } });
      expect(calls).toHaveLength(1);
      expect((calls[0]?.metadata as Record<string, unknown> | undefined)?.[CAPABILITY_TRACE_ID_METADATA_KEY]).toBeUndefined();

      if (!plan.ok) throw new Error('plan should be available');
      const planId = String((plan.value as { planId: string }).planId);
      calls.length = 0;
      const applied = await runtime.execute('self_heal_apply', { workspaceId: 'ws-1', planId, dryRun: false, userConfirmed: true, fixIds: ['cancel-stale-task-stale-1'] }, undefined, undefined, context);
      expect(applied).toMatchObject({ ok: true, value: { dryRun: false, applied: [
        expect.objectContaining({ id: 'cancel-stale-task-stale-1', ok: true }),
      ] } });
      expect(calls.map((call) => call.operation)).toEqual(['list', 'cancel']);
      for (const call of calls) {
        expect((call.metadata as Record<string, unknown> | undefined)?.[CAPABILITY_TRACE_ID_METADATA_KEY]).toBeUndefined();
      }
    }
  });
});

describe('sanitizedDiagnosticEnvironment', () => {
  it('uses the shared credential predicate and strips ambient TRACEPARENT', () => {
    const credentials = {
      GITHUB_TOKEN: 'secret',
      AWS_ACCESS_KEY_ID: 'secret',
      SSH_PRIVATE_KEY: 'secret',
      PGPASSWORD: 'secret',
    };
    const base = {
      PATH: '/usr/bin',
      DISPLAY: ':0',
      TOKENIZER_PATH: '/opt/tokenizer',
      ACCESS_KEYBOARD_LAYOUT: 'us',
      TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
      traceparent: 'lowercase-ambient',
      ...credentials,
    };

    expect(sanitizedDiagnosticEnvironment(base)).toEqual(sanitizedChildEnvironment({
      PATH: '/usr/bin',
      DISPLAY: ':0',
      TOKENIZER_PATH: '/opt/tokenizer',
      ACCESS_KEYBOARD_LAYOUT: 'us',
      ...credentials,
    }));
    expect(Object.keys(sanitizedDiagnosticEnvironment(base))).toEqual([
      'PATH',
      'DISPLAY',
      'TOKENIZER_PATH',
      'ACCESS_KEYBOARD_LAYOUT',
    ]);
  });
});
