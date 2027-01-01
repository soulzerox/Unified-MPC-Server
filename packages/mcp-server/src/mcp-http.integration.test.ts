import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { boundTraceContextFields, createTraceProjection, ok } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import type { ApprovalExecutionResult } from '@unified-mpc/permissions';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResourceAdmissionController } from '@unified-mpc/workspace';
import { ActivityTracker, readTraceContext, type ActivitySinkEvent } from './activity-tracker.js';
import { formatActivityLogLine } from './activity-log-file.js';
import { hashHarnessText } from './harness-runtime.js';
import { createHttpRequestScope, createStdioRequestScope, redactSensitiveText } from './request-scope.js';
import { inspectTraceProjectionEntry, UpgradeRuntimeService } from './upgrade-runtime.js';
import { recordContributionTrace, recordInvocationTrace, recordRuntimeObservation } from './trace-contribution.js';
import { ToolRegistry, type ApprovalExecutionPort, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';
import { createMcpServer } from './server.js';
import { BUNDLED_PONYTAIL_SKILL_ID } from './ponytail-runtime.js';
import { DEFAULT_LEGACY_SESSION_TTL_MS, LEGACY_SESSION_EVICTION_REASONS, UNIFIED_MPC_MCP_IDENTITY_PATH, isRevivableEviction, startMcpHttp, type McpHttpServerHandle } from './http.js';

const expectedAdvertisedToolCount = new ToolRegistry({}, { clientId: 'count-test', clientName: 'count-test' }).list().length;
const TEST_BUILD_PROVENANCE = {
  version: '4.61.0',
  buildVersion: '4.61.0+0123456789ab',
  buildCommit: '0123456789abcdef0123456789abcdef01234567',
  buildShortCommit: '0123456789ab',
  buildTime: '2026-10-02T00:00:00.000Z',
  buildDirty: false,
} as const;

// These tests drive a real loopback server with the MCP SDK client. Each case is
// ~0.5s in isolation but can exceed vitest's 5s default when the whole package
// runs in parallel on a loaded host (observed 5.2-5.4s), which aborts the case
// mid-connect with a stack-stripped timeout error. The budget is deliberately
// generous so the signal stays "protocol regression", not "host was busy".
describe('MCP localhost HTTP transport', { timeout: 30_000 }, () => {
  let handle: McpHttpServerHandle;
  let workspaceListCalls: number;
  let workspaceListImpl: () => Promise<ReturnType<typeof ok<readonly { id: string; kind: string }[]>>>;
  let activityTracker: ActivityTracker;

  beforeEach(async () => {
    workspaceListCalls = 0;
    activityTracker = new ActivityTracker();
    workspaceListImpl = async (): Promise<ReturnType<typeof ok<readonly { id: string; kind: string }[]>>> => ok([{ id: 'workspace-1', kind: 'project' }]);
    handle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() {
            workspaceListCalls += 1;
            return workspaceListImpl();
          },
        },
        file: {
          async readFile() { return ok({ path: 'AGENTS.md', content: '# Rules\n', startLine: 1, endLine: 1 }); },
          async writeFile(_actor: unknown, _workspaceId: string, request: { path: string }) { return ok({ path: request.path, replacedExisting: false }); },
        },
        thaiRag: {
          async health() {
            return ok({ providerId: 'thai-rag' as const, state: 'ready', embeddingIndexGeneration: 1, components: { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] } });
          },
          async call(tool: string) {
            if (tool !== 'pre_edit_context') return ok({ called: true, tool });
            return ok({
              status: 'ok',
              can_proceed: true,
              evidence_state: 'evidence_available',
              evidence_fresh: true,
              target_sha256: hashHarnessText('# Rules\n'),
            });
          },
        },
        extensions: {
          async runtimePolicySnapshot() { return ok({ ready: true, policies: [{ priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resolvedResourceId: 'agents-skills/ask-matt', resourceType: 'skill', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true }] }); },
          async readSkill(input: { skillId: string }) { return ok({ id: input.skillId, name: 'ask-matt', description: 'Router', source: 'agents-skills', path: '/skills/ask-matt/SKILL.md', content: '# Ask Matt' }); },
          async bootstrapMandatoryMcpServers() { return ok({ ready: true, servers: [] }); },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'http-test', clientName: 'http-test' },
      buildProvenance: TEST_BUILD_PROVENANCE,
      activeWorkspaceScopeProvider: async () => ({ workspaceId: 'workspace-1', rootPath: '/tmp/workspace-1' }),
      activityTracker,
    });
  });

  afterEach(async () => {
    await handle.close();
  });

  it('binds the server to the loopback address and serves v2026-07-28 tools', async () => {
    expect(handle.address.host).toBe('127.0.0.1');
    expect(handle.address.port).toBeGreaterThan(0);
    expect(handle.endpoint.pathname).toBe('/mcp');

    const client = new Client(
      { name: 'unified-mpc-http-test-client', version: '0.1.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(handle.endpoint);

    try {
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({ name: 'Unified-MPC-Server', version: TEST_BUILD_PROVENANCE.buildVersion });
      const first = await client.listTools();
      const second = await client.listTools();

      expect(first.tools.map((tool) => tool.name)).toHaveLength(expectedAdvertisedToolCount);
      expect(first.tools.some((tool) => tool.name.startsWith('codex_'))).toBe(false);
      expect(first.tools.some((tool) => tool.name === 'workspace_bootstrap')).toBe(true);
      const prepare = first.tools.find((tool) => tool.name === 'prepare_code_change');
      expect(prepare).toBeDefined();
      const canonical = new ToolRegistry({}, { clientId: 'canonical-test', clientName: 'canonical-test' });
      expect(prepare?.inputSchema).toEqual(canonical.describeInputJsonSchema('prepare_code_change'));
      expect(first.tools.find((tool) => tool.name === 'workspace_bootstrap')?.inputSchema).toEqual(canonical.describeInputJsonSchema('workspace_bootstrap'));
       expect(second.tools.map((tool) => tool.name)).toEqual(first.tools.map((tool) => tool.name));

       const bootstrap = await client.callTool({ name: 'workspace_bootstrap', arguments: { workspaceId: 'workspace-1' } });
       expect(bootstrap.isError).not.toBe(true);
       const prepared = await client.callTool({ name: 'prepare_code_change', arguments: { workspaceId: 'workspace-1', filePath: 'src/http.ts' } });
       expect(prepared.isError).not.toBe(true);
       const mutation = await client.callTool({ name: 'write_file', arguments: { workspaceId: 'workspace-1', path: 'src/http.ts', content: 'export const http = true;\\n' } });
       expect(mutation.isError).not.toBe(true);
     } finally {
      await client.close();
    }
  });

  it('releases modern per-request tool availability subscriptions after each exchange', async () => {
    let activeSubscriptions = 0;
    let peakSubscriptions = 0;
    const listenerHandle = await startMcpHttp({
      port: 0,
      services: {} as McpApplicationServices,
      actor: { clientId: 'listener-cleanup-test', clientName: 'listener-cleanup-test' },
      toolAvailabilitySubscribe: () => {
        activeSubscriptions += 1;
        peakSubscriptions = Math.max(peakSubscriptions, activeSubscriptions);
        let closed = false;
        return (): void => {
          if (closed) return;
          closed = true;
          activeSubscriptions -= 1;
        };
      },
    });
    const client = new Client(
      { name: 'listener-cleanup-client', version: '0.1.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(listenerHandle.endpoint);

    try {
      await client.connect(transport);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(activeSubscriptions).toBe(0);

      for (let index = 0; index < 8; index += 1) {
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(expectedAdvertisedToolCount);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(activeSubscriptions).toBe(0);
      }
      expect(peakSubscriptions).toBeGreaterThan(0);
    } finally {
      await client.close().catch(() => undefined);
      await listenerHandle.close();
    }
  });

  it('keeps HTTP/Web fail-closed when unified approval creation is unavailable', async () => {
    const client = new Client(
      { name: 'http-web-fail-closed-client', version: '0.1.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(handle.endpoint);

    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: 'web_fetch',
        arguments: {
          url: 'https://example.com/',
          method: 'POST',
          body: 'no network call should occur',
          userConfirmed: true,
        },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: 'PERMISSION_REQUIRED',
          message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET'),
        },
      });
    } finally {
      await client.close();
    }
  });

  it('advertises outcome-driven continuation without an elapsed-time cutoff', async () => {
    const client = new Client({ name: 'continuity-policy-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(handle.endpoint);

    try {
      await client.connect(transport);
      const instructions = client.getInstructions();

      expect(instructions).toContain('until the requested outcome is complete');
      expect(instructions).toContain('because elapsed time has passed');
      expect(instructions).toContain('Before the first mutation of any multi-step change');
      expect(instructions).toContain('call run_goal with scheduledContinuation=auto');
      expect(instructions).toContain('enroll it before the next mutation');
      expect(instructions).not.toMatch(/\b(?:22|25|60)\s*minutes?\b/i);
    } finally {
      await client.close();
    }
  });

  it('preserves exact Ponytail activation across modern HTTP server recreation', async () => {
    const writes: string[] = [];
    const ponytailHandle = await startMcpHttp({
      port: 0,
      services: {
        file: {
          async readFile(_actor: unknown, _workspaceId: string, request: { readonly path: string }) {
            return ok({ path: request.path, content: '{}', startLine: 1, endLine: 1 });
          },
          async writeFile(_actor: unknown, _workspaceId: string, request: { readonly path: string }) {
            writes.push(request.path);
            return ok({ path: request.path, replacedExisting: false });
          },
        },
        extensions: {
          async readSkill(input: { readonly skillId: string }) {
            return ok({
              id: input.skillId,
              name: 'ponytail',
              description: 'bundled primary',
              source: 'bundled:agent-skills',
              trustTier: 'bundled',
              path: 'resources/agent-skills/ponytail/SKILL.md',
              content: '# Ponytail',
            });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'ponytail-http-test', clientName: 'ponytail-http-test' },
      ponytailModeProvider: () => 'full',
    });
    const client = new Client(
      { name: 'ponytail-http-client', version: '0.1.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(ponytailHandle.endpoint);
    try {
      await client.connect(transport);
      const blocked = await client.callTool({
        name: 'write_file', arguments: { workspaceId: 'workspace-1', path: 'src/http.ts', content: 'export const x = 1;\n' },
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.structuredContent)).toContain(BUNDLED_PONYTAIL_SKILL_ID);
      expect(writes).toEqual([]);

      const loaded = await client.callTool({
        name: 'skill_load', arguments: { skillId: BUNDLED_PONYTAIL_SKILL_ID, workspaceId: 'workspace-1' },
      });
      expect(loaded.isError).not.toBe(true);

      const allowed = await client.callTool({
        name: 'write_file', arguments: { workspaceId: 'workspace-1', path: 'src/http.ts', content: 'export const x = 2;\n' },
      });
      expect(allowed.isError).not.toBe(true);
      expect(writes).toEqual(['src/http.ts']);
    } finally {
      await client.close().catch(() => undefined);
      await ponytailHandle.close();
    }
  });

  it('keeps one legacy 2025 session alive across sequential production tool calls', async () => {
    const client = new Client({ name: 'codex-compatible-http-test-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(handle.endpoint);

    try {
      await client.connect(transport);

      expect(transport.sessionId).toEqual(expect.any(String));
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toHaveLength(expectedAdvertisedToolCount);
      expect(tools.tools.some((tool) => tool.name.startsWith('codex_'))).toBe(false);

      const first = await client.callTool({ name: 'workspace_list', arguments: {} });
      const second = await client.callTool({ name: 'workspace_list', arguments: {} });
      const third = await client.callTool({ name: 'workspace_list', arguments: {} });

      expect(first.isError).not.toBe(true);
      expect(second.isError).not.toBe(true);
      expect(third.isError).not.toBe(true);
      expect(workspaceListCalls).toBe(3);
    } finally {
      await client.close();
    }
  });

  it('keeps a legacy session usable after the client transport disconnects and reconnects', async () => {
    const firstClient = new Client({ name: 'disconnecting-client', version: '0.1.0' });
    const firstTransport = new StreamableHTTPClientTransport(handle.endpoint);
    await firstClient.connect(firstTransport);

    const sessionId = firstTransport.sessionId;
    const protocolVersion = firstTransport.protocolVersion;
    expect(sessionId).toEqual(expect.any(String));
    expect((await firstClient.callTool({ name: 'workspace_list', arguments: {} })).isError).not.toBe(true);

    await firstClient.close();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const reconnectTransport = new StreamableHTTPClientTransport(handle.endpoint, {
      sessionId,
      protocolVersion,
    });
    await reconnectTransport.start();
    try {
      const response = new Promise<unknown>((resolve, reject): void => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for reconnect tool response')), 2_000);
        reconnectTransport.onerror = reject;
        reconnectTransport.onmessage = (message): void => {
          if ('id' in message && message.id === 71) {
            clearTimeout(timeout);
            resolve(message);
          }
        };
      });
      await reconnectTransport.send({
        jsonrpc: '2.0',
        id: 71,
        method: 'tools/call',
        params: { name: 'workspace_list', arguments: {} },
      });
      const message = await response;
      expect(message).toMatchObject({ jsonrpc: '2.0', id: 71 });
      expect(workspaceListCalls).toBe(2);
    } finally {
      await reconnectTransport.close();
    }
  });

  it('defaults legacy Web session retention to one hour and exposes stable eviction reasons', () => {
    expect(DEFAULT_LEGACY_SESSION_TTL_MS).toBe(60 * 60_000);
    expect(LEGACY_SESSION_EVICTION_REASONS).toEqual([
      'idle_ttl',
      'lru_capacity',
      'client_delete',
      'transport_close',
      'backend_shutdown',
      'protocol_error',
    ]);
  });

  it('refreshes legacy session idle retention on valid activity', async () => {
    let now = 0;
    const evictionReasons: string[] = [];
    const retentionHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'retention-refresh-test', clientName: 'retention-refresh-test' },
      legacySessionTtlMs: 100,
      // Revival disabled: this case is about retention, not the revive window (#174 phase 3).
      legacySessionReviveWindowMs: 0,
      legacySessionNow: () => now,
      legacySessionEvictionObserver: (event) => { evictionReasons.push(event.reason); },
    });
    const client = new Client({ name: 'retention-refresh-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(retentionHandle.endpoint);

    try {
      await client.connect(transport);
      const sessionId = transport.sessionId;
      expect(sessionId).toEqual(expect.any(String));

      now = 80;
      expect((await client.callTool({ name: 'workspace_list', arguments: {} })).isError).not.toBe(true);
      now = 150;
      expect((await client.callTool({ name: 'workspace_list', arguments: {} })).isError).not.toBe(true);

      now = 251;
      const expired = await fetch(retentionHandle.endpoint, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': sessionId!,
          ...(transport.protocolVersion === undefined ? {} : { 'mcp-protocol-version': transport.protocolVersion }),
        },
      });
      expect(expired.status).toBe(404);
      expect(await expired.json()).toMatchObject({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Session not found',
          data: { reason: 'session_not_found', reinitialize: true },
        },
      });
      expect(evictionReasons).toContain('idle_ttl');
    } finally {
      await client.close().catch(() => undefined);
      await retentionHandle.close();
    }
  });

  it('evicts oldest legacy sessions and expires idle sessions', async () => {
    let now = 0;
    const evictionReasons: string[] = [];
    const retentionHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'retention-http-test', clientName: 'retention-http-test' },
      maxLegacySessions: 1,
      legacySessionTtlMs: 100,
      // Eviction accounting only: revival has its own case below.
      legacySessionReviveWindowMs: 0,
      legacySessionNow: () => now,
      legacySessionEvictionObserver: (event) => { evictionReasons.push(event.reason); },
    });
    const firstClient = new Client({ name: 'retention-first-client', version: '0.1.0' });
    const firstTransport = new StreamableHTTPClientTransport(retentionHandle.endpoint);
    const secondClient = new Client({ name: 'retention-second-client', version: '0.1.0' });
    const secondTransport = new StreamableHTTPClientTransport(retentionHandle.endpoint);

    try {
      await firstClient.connect(firstTransport);
      const firstSessionId = firstTransport.sessionId;
      expect(firstSessionId).toEqual(expect.any(String));

      await secondClient.connect(secondTransport);
      const secondSessionId = secondTransport.sessionId;
      expect(secondSessionId).toEqual(expect.any(String));

      const evicted = await fetch(retentionHandle.endpoint, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': firstSessionId!,
          ...(firstTransport.protocolVersion === undefined ? {} : { 'mcp-protocol-version': firstTransport.protocolVersion }),
        },
      });
      expect(evicted.status).toBe(404);
      expect(evictionReasons).toContain('lru_capacity');

      const recovery = await secondClient.callTool({ name: 'recovery_status', arguments: {} });
      expect(recovery.isError).not.toBe(true);
      expect(recovery.structuredContent).toMatchObject({
        liveSessions: 1,
        lastEviction: { sessionId: firstSessionId, reason: 'lru_capacity', at: new Date(0).toISOString() },
      });

      now = 101;
      const expired = await fetch(retentionHandle.endpoint, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': secondSessionId!,
          ...(secondTransport.protocolVersion === undefined ? {} : { 'mcp-protocol-version': secondTransport.protocolVersion }),
        },
      });
      expect(expired.status).toBe(404);
    } finally {
      await firstClient.close().catch(() => undefined);
      await secondClient.close().catch(() => undefined);
      await retentionHandle.close();
    }
  });

  it('revives an evicted session id once inside the revive window, never for DELETE', async () => {
    let now = 0;
    const reviveHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'revive-window-test', clientName: 'revive-window-test' },
      legacySessionTtlMs: 100,
      legacySessionReviveWindowMs: 10_000,
      legacySessionNow: () => now,
    });
    const client = new Client({ name: 'revive-window-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(reviveHandle.endpoint);
    const deleteClient = new Client({ name: 'revive-delete-client', version: '0.1.0' });
    const deleteTransport = new StreamableHTTPClientTransport(reviveHandle.endpoint);

    try {
      await client.connect(transport);
      await deleteClient.connect(deleteTransport);
      const deadSessionId = transport.sessionId!;
      const protocolVersion = transport.protocolVersion;
      const headers = (sessionId: string): Record<string, string> => ({
        ...(protocolVersion === undefined ? {} : { 'mcp-protocol-version': protocolVersion }),
        'mcp-session-id': sessionId,
      });
      const toolsList = async (sessionId: string): Promise<Response> => fetch(reviveHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers(sessionId) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/list', params: {} }),
      });
      // The legacy transport answers over SSE; read it to completion so the
      // response is a served `tools/list`, not a header echo on a dead stream.
      const servedToolsList = async (response: Response): Promise<Record<string, unknown>> => {
        const text = await response.text();
        const payloads = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
        return payloads.at(-1) ?? {};
      };

      now = 251; // past the session TTL, inside the revive window
      const revived = await toolsList(deadSessionId);
      expect(revived.status).toBe(200);
      const revivedSessionId = revived.headers.get('mcp-session-id');
      expect(revivedSessionId).toEqual(expect.any(String));
      expect(revivedSessionId).not.toBe(deadSessionId);
      expect(await servedToolsList(revived)).toMatchObject({ id: 91, result: { tools: expect.any(Array) } });

      // The revived id is a real session, not a header echo.
      const onRevived = await toolsList(revivedSessionId!);
      expect(onRevived.status).toBe(200);
      expect(await servedToolsList(onRevived)).toMatchObject({ id: 91, result: { tools: expect.any(Array) } });

      // One revive per id: the spent id now gets the explicit re-init hint.
      const spent = await toolsList(deadSessionId);
      expect(spent.status).toBe(404);
      expect(await spent.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found', data: { reason: 'session_not_found', reinitialize: true } },
      });

      // DELETE is never revived: a deliberate close must stay closed.
      const deleteSessionId = deleteTransport.sessionId!;
      now = 400;
      const deleted = await fetch(reviveHandle.endpoint, { method: 'DELETE', headers: headers(deleteSessionId) });
      expect(deleted.status).toBe(404);
      expect(await deleted.json()).toMatchObject({ error: { data: { reason: 'session_not_found', reinitialize: true } } });
    } finally {
      await client.close().catch(() => undefined);
      await deleteClient.close().catch(() => undefined);
      await reviveHandle.close();
    }
  });

  it('answers a DELETE for a stale id without reviving or spending it', async () => {
    let now = 0;
    const staleDeleteHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'stale-delete-test', clientName: 'stale-delete-test' },
      legacySessionTtlMs: 100,
      legacySessionReviveWindowMs: 10_000,
      legacySessionNow: () => now,
    });
    // No SDK client here: a connected transport keeps its own SSE stream open,
    // and that stream would revive (and spend) the stale id behind the test's
    // back. A raw `initialize` gives a legacy session with no background traffic.
    try {
      const initResponse = await fetch(staleDeleteHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 90,
          method: 'initialize',
          params: { protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'stale-delete-client', version: '0.1.0' } },
        }),
      });
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers.get('mcp-session-id');
      expect(sessionId).toEqual(expect.any(String));
      await initResponse.text();
      const headers = (): Record<string, string> => ({
        'mcp-protocol-version': DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
        'mcp-session-id': sessionId!,
      });
      await fetch(staleDeleteHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers() },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      now = 251; // past the session TTL, inside the revive window
      const staleDelete = await fetch(staleDeleteHandle.endpoint, { method: 'DELETE', headers: headers() });
      expect(staleDelete.status).toBe(404);
      expect(await staleDelete.json()).toMatchObject({ error: { data: { reason: 'session_not_found' } } });

      // The refused DELETE must not have spent the id: the host's next request
      // still revives it.
      const revived = await fetch(staleDeleteHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers() },
        body: JSON.stringify({ jsonrpc: '2.0', id: 93, method: 'tools/list', params: {} }),
      });
      expect(revived.status).toBe(200);
      expect(revived.headers.get('mcp-session-id')).not.toBe(sessionId);
    } finally {
      await staleDeleteHandle.close();
    }
  });

  it('only an eviction the client did not ask for is revivable', () => {
    expect(LEGACY_SESSION_EVICTION_REASONS.filter(isRevivableEviction))
      .toEqual(['idle_ttl', 'lru_capacity', 'transport_close', 'backend_shutdown']);
  });

  it('never revives a session the client deleted, even inside the revive window', async () => {
    let now = 0;
    const evictionReasons: string[] = [];
    const deleteHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'delete-not-revivable-test', clientName: 'delete-not-revivable-test' },
      legacySessionTtlMs: 100,
      legacySessionReviveWindowMs: 10_000,
      legacySessionNow: () => now,
      legacySessionEvictionObserver: (event) => { evictionReasons.push(event.reason); },
    });
    const client = new Client({ name: 'delete-not-revivable-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(deleteHandle.endpoint);

    try {
      await client.connect(transport);
      const sessionId = transport.sessionId!;
      const headers = (): Record<string, string> => ({
        ...(transport.protocolVersion === undefined ? {} : { 'mcp-protocol-version': transport.protocolVersion }),
        'mcp-session-id': sessionId,
      });

      const deleted = await fetch(deleteHandle.endpoint, { method: 'DELETE', headers: headers() });
      expect(deleted.status).toBe(200);
      expect(evictionReasons).toContain('client_delete');

      // Well inside both the session TTL and the revive window: only the
      // deliberate close can explain the 404.
      now = 50;
      const revived = await fetch(deleteHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers() },
        body: JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tools/list', params: {} }),
      });
      expect(revived.status).toBe(404);
      expect(await revived.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found', data: { reason: 'session_not_found', reinitialize: true } },
      });
    } finally {
      await client.close().catch(() => undefined);
      await deleteHandle.close();
    }
  });

  it('releases an aborted standalone SSE stream so the same session can reconnect', async () => {
    const client = new Client({ name: 'sse-disconnect-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(handle.endpoint);
    await client.connect(transport);

    const sessionId = transport.sessionId;
    const protocolVersion = transport.protocolVersion;
    expect(sessionId).toEqual(expect.any(String));

    await new Promise((resolve) => setTimeout(resolve, 25));
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const controller = new AbortController();
    try {
      const reopened = fetch(handle.endpoint, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': sessionId!,
          ...(protocolVersion === undefined ? {} : { 'mcp-protocol-version': protocolVersion }),
        },
        signal: controller.signal,
      });
      const response = await Promise.race([
        reopened,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE reconnect did not receive headers')), 1_000)),
      ]);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
    } finally {
      controller.abort();
    }
  });

  it('keeps concurrent calls isolated and activity accounting balanced', async () => {
    let concurrentStarts = 0;
    let releaseCalls!: () => void;
    let observeBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => { observeBoth = resolve; });
    const release = new Promise<void>((resolve) => { releaseCalls = resolve; });
    workspaceListImpl = async (): Promise<ReturnType<typeof ok<readonly { id: string; kind: string }[]>>> => {
      concurrentStarts += 1;
      if (concurrentStarts === 2) observeBoth();
      await release;
      return ok([{ id: 'workspace-1', kind: 'project' }]);
    };

    const client = new Client({ name: 'concurrent-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(handle.endpoint);
    try {
      await client.connect(transport);
      const first = client.callTool({ name: 'workspace_list', arguments: {} });
      const second = client.callTool({ name: 'workspace_list', arguments: {} });
      await bothStarted;

      expect(activityTracker.listInFlight()).toHaveLength(2);
      expect(activityTracker.revision()).toBe(2);

      releaseCalls();
      const results = await Promise.all([first, second]);
      expect(results.every((result) => result.isError !== true)).toBe(true);
      expect(activityTracker.listInFlight()).toHaveLength(0);
      expect(activityTracker.revision()).toBe(4);
      expect(workspaceListCalls).toBe(2);
    } finally {
      releaseCalls?.();
      await client.close();
    }
  });

  it('keeps a Set-of-Marks observation alive across modern HTTP request-scoped server instances', async () => {
    await handle.close();
    const png = { format: 'png', mime_type: 'image/png', data_base64: 'cG5n', width: 640, height: 480, origin_x: 0, origin_y: 0 };
    handle = await startMcpHttp({
      port: 0,
      services: {
        capabilities: {
          async execute(tool, input) {
            const request = input as Record<string, unknown>;
            if (tool === 'accessibility' && request.action === 'observe') {
              return ok({ elements: [{ element: { name: 'Save', automation_id: 'save', enabled: true, offscreen: false, bounds: { x: 20, y: 30, width: 100, height: 40 } } }] });
            }
            if (tool === 'accessibility' && request.action === 'find_element') return ok({ element: { name: 'Save', automation_id: 'save', bounds: { x: 20, y: 30, width: 100, height: 40 } } });
            if (tool === 'accessibility' && request.action === 'click') return ok({ clicked: true });
            if (tool === 'vision') return ok(png);
            return ok({});
          },
        },
      },
      actor: { clientId: 'som-http-test', clientName: 'som-http-test' },
      authorizationModeProvider: () => 'full_bypass',
    });

    const client = new Client(
      { name: 'som-modern-client', version: '0.1.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(handle.endpoint);
    try {
      await client.connect(transport);
      const captured = await client.callTool({ name: 'vision_annotated_capture', arguments: { workspaceId: 'workspace-1' } });
      expect(captured.isError).not.toBe(true);
      const observationId = captured.structuredContent?.observationId;
      const observationHash = captured.structuredContent?.observationHash;
      expect(observationId).toEqual(expect.any(String));
      expect(observationHash).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));

      const clicked = await client.callTool({
        name: 'ui_target_action',
        arguments: { workspaceId: 'workspace-1', observationId, observationHash, markId: 'm1', action: 'click', userConfirmed: true },
      });
      expect(clicked.isError, JSON.stringify(clicked)).not.toBe(true);
      expect(clicked.structuredContent).toMatchObject({ clicked: true });
    } finally {
      await client.close();
    }
  });

  it('serves a loopback identity document that Doctor can distinguish from an unrelated listener', async () => {
    const identityUrl = new URL(UNIFIED_MPC_MCP_IDENTITY_PATH, handle.endpoint);
    const response = await fetch(identityUrl);

    expect(response.status).toBe(200);
    expect(response.headers.get('x-unified-mpc-service')).toBe('desktop-mcp');
    await expect(response.json()).resolves.toMatchObject({ product: 'Unified-MPC-Server', service: 'desktop-mcp', protocol: 1 });
  });

  it('records a host projection proof only for a served POST on /mcp (#174)', async () => {
    const proofs: { generation: string; seenAt: string }[] = [];
    const projectionHandle = await startMcpHttp({
      port: 0,
      services: {
        workspaceInfo: {
          async info() { return ok({ id: 'workspace-1' }); },
          async list() { return ok([{ id: 'workspace-1', kind: 'project' }]); },
        },
      },
      actor: { clientId: 'projection-proof-test', clientName: 'projection-proof-test' },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'test-deployment',
        runtimeGeneration: 'generation-serving-now',
        runtimeBuildVersion: TEST_BUILD_PROVENANCE.buildVersion,
        runtimeBuildCommit: TEST_BUILD_PROVENANCE.buildCommit,
        runtimeBuildDirty: false,
        runtimeProtocolGeneration: 1,
        runtimeStartedAt: TEST_BUILD_PROVENANCE.buildTime,
      },
      hostProjectionRecorder: (proof) => { proofs.push(proof); },
    });
    try {
      const rejected = await fetch(projectionHandle.endpoint, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', host: 'not-allowed.example' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect(proofs).toHaveLength(0);

      const client = new Client({ name: 'projection-proof-client', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(projectionHandle.endpoint);
      try {
        await client.connect(transport);
      } finally {
        await client.close();
      }
      expect(proofs).toHaveLength(1);
      expect(proofs[0]).toMatchObject({ generation: 'generation-serving-now' });
      expect(Number.isNaN(Date.parse(proofs[0]!.seenAt))).toBe(false);
    } finally {
      await projectionHandle.close();
    }
  });

  it('does not poison a legacy session after one protocol-level tool error', async () => {
    const client = new Client({ name: 'error-recovery-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(handle.endpoint);
    try {
      await client.connect(transport);
      await expect(client.callTool({ name: 'definitely_not_a_real_tool', arguments: {} })).rejects.toThrow();

      const recovered = await client.callTool({ name: 'workspace_list', arguments: {} });
      expect(recovered.isError).not.toBe(true);
      expect(workspaceListCalls).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('redacts authz and oauth baggage keys and inline credential forms', async () => {
    const baggage = [
      'authz=alpha-secret',
      'authz.header=beta-secret',
      'oauth.client=gamma-secret',
      'oauthClientId=delta-secret',
      'note=authz=eps-secret',
      'note=oauth.client=zeta-secret',
      'note=oauthClientId=eta-secret',
      'tenant=acme',
    ].join(',');
    const request = new Request('http://127.0.0.1/mcp', { headers: { baggage } });
    const scope = createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' });
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const callId = await tracker.begin('tool_batch', { metadata: { baggage } });
    await tracker.end(callId, 'SUCCESS', 1);
    const trace = readTraceContext({ metadata: { baggage } });
    for (const output of [scope.baggage ?? '', events[0]?.baggage ?? '', trace.baggage ?? '']) {
      expect(output).toContain('tenant=acme');
      for (const secret of ['alpha-secret', 'beta-secret', 'gamma-secret', 'delta-secret', 'eps-secret', 'zeta-secret', 'eta-secret']) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it('redacts percent-encoded sensitive baggage keys without throwing on malformed escapes', async () => {
    const baggage = [
      'api%5Fkey=alpha-secret',
      'api%2Dkey=beta-secret',
      '%61pi_key=gamma-secret',
      'pass%77ord=delta-secret',
      'oauth%2Eclient=epsilon-secret',
      '％６１ｐｉ＿ｋｅｙ=zeta-secret',
      '%EF%BD%90%EF%BD%81%EF%BD%93%EF%BD%93%EF%BD%97%EF%BD%8F%EF%BD%92%EF%BD%84=eta-secret',
      'api%255Fkey=nested-alpha-secret',
      'passwor%6%34=mixed-alpha-secret',
      '%EF%BC%85%EF%BC%96%EF%BC%91pi_key=theta-secret',
      'note=api%255Fkey=inline-nested-alpha-secret',
      'note=passwor%6%34=inline-mixed-alpha-secret',
      'note=api%5Fkey=inline-alpha-secret',
      'note=oauth%2Eclient=inline-beta-secret',
      'note=pass%77ord=inline-gamma-secret',
      'note=%61pi_key=inline-delta-secret',
      'note=api%20key=inline-eta-secret',
      'note=%EF%BC%85%EF%BC%96%EF%BC%91pi_key=inline-theta-secret',
      'note=％６１ｐｉ＿ｋｅｙ=inline-epsilon-secret',
      'note=%EF%BD%90%EF%BD%81%EF%BD%93%EF%BD%93%EF%BD%97%EF%BD%8F%EF%BD%92%EF%BD%84=inline-zeta-secret',
      'note=%61uthor=alice',
      'malformed%ZZ=keep-raw',
      'malformed%E0%A4%A=keep-other',
      '%61uthor=alice',
      'tenant=acme',
    ].join(',');
    const request = {
      headers: { get: (name: string): string | null => (name.toLowerCase() === 'baggage' ? baggage : null) },
    } as unknown as Request;
    const scope = createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' });
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const callId = await tracker.begin('tool_batch', { metadata: { baggage } });
    await tracker.end(callId, 'SUCCESS', 1);
    const trace = readTraceContext({ metadata: { baggage } });
    for (const output of [scope.baggage ?? '', events[0]?.baggage ?? '', trace.baggage ?? '']) {
      expect(output).toContain('tenant=acme');
      expect(output).toContain('malformed%ZZ=keep-raw');
      expect(output).toContain('malformed%E0%A4%A=keep-other');
      expect(output).toContain('%61uthor=alice');
      expect(output).toContain('note=%61uthor=alice');
      expect(output).toContain('note=api%5Fkey=[redacted]');
      for (const secret of [
        'alpha-secret',
        'beta-secret',
        'gamma-secret',
        'delta-secret',
        'epsilon-secret',
        'zeta-secret',
        'eta-secret',
        'nested-alpha-secret',
        'mixed-alpha-secret',
        'theta-secret',
        'inline-alpha-secret',
        'inline-nested-alpha-secret',
        'inline-mixed-alpha-secret',
        'inline-beta-secret',
        'inline-gamma-secret',
        'inline-delta-secret',
        'inline-eta-secret',
        'inline-theta-secret',
        'inline-epsilon-secret',
        'inline-zeta-secret',
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it('redacts percent-encoded inline credentials across URL, colon, and JSON delimiters in linear time', () => {
    for (const [input, secret] of [
      ['url=https://h/?api%5Fkey=url-secret', 'url-secret'],
      ['url=https://h/?api%255Fkey=nested-url-secret', 'nested-url-secret'],
      ['url=https://h/?x=1&api%5Fkey=query-secret', 'query-secret'],
      ['note:api%5Fkey=colon-secret', 'colon-secret'],
      ['{"api%5Fkey":"json-secret"}', 'json-secret'],
      ['(api%5Fkey=paren-secret)', 'paren-secret'],
      ['pipe|api%5Fkey=pipe-secret', 'pipe-secret'],
      ['note="api%5Fkey=double-quoted-secret"', 'double-quoted-secret'],
      ["note='api%5Fkey=single-quoted-secret'", 'single-quoted-secret'],
      ['{"note":"api%5Fkey=json-value-secret"}', 'json-value-secret'],
      ['%70assword="unclosed-double-secret', 'unclosed-double-secret'],
      ["%70assword='unclosed-single-secret", 'unclosed-single-secret'],
      ['%EF%BC%85%EF%BC%96%EF%BC%91pi_key=encoded-percent-secret', 'encoded-percent-secret'],
      ['api_key%3Dencoded-equals-secret', 'encoded-equals-secret'],
      ['url=https://h/?api%5Fkey%3Dquery-equals-secret&x=1', 'query-equals-secret'],
      ['note:auth%3Aencoded-colon-secret', 'encoded-colon-secret'],
      ['api_key%253Dnested-equals-secret', 'nested-equals-secret'],
      ['auth%3Dbare-auth-secret', 'bare-auth-secret'],
      ['api_key%3dlowercase-equals-secret', 'lowercase-equals-secret'],
      ['foo%3Dapi_key%3Dsegment-secret', 'segment-secret'],
      ['{"api_key%3D":"quoted-key-secret"}', 'quoted-key-secret'],
      ['{"api_key%253D":"nested-quoted-key-secret"}', 'nested-quoted-key-secret'],
      ['api/key=slash-separator-secret', 'slash-separator-secret'],
      ['note=api key%3Dencoded-space-separator-secret', 'encoded-space-separator-secret'],
    ] as const) {
      const output = redactSensitiveText(input);
      expect(output).not.toContain(secret);
      expect(output).toContain('[redacted]');
      expect(redactSensitiveText(output)).toBe(output);
    }
    expect(redactSensitiveText('author%3Dalice')).toBe('author%3Dalice');
    expect(redactSensitiveText('{"api key%3D":"quoted-space-secret"}')).toBe('{"api key%3D":"[redacted]"}');
    expect(redactSensitiveText('{"api/key%3D":"quoted-slash-secret"}')).toBe('{"api/key%3D":"[redacted]"}');
    expect(redactSensitiveText('{"api key%253D":"nested-quoted-space-secret"}')).toBe('{"api key%253D":"[redacted]"}');
    const baggageRequest = new Request('http://127.0.0.1/mcp', {
      headers: { baggage: 'tenant=acme,note=api/key=baggage-slash-secret' },
    });
    expect(createHttpRequestScope({ request: baggageRequest, fallbackSessionId: 'endpoint-a' }).baggage)
      .toBe('tenant=acme,note=api/key=[redacted]');
    const hostile = ` ${'a%a'.repeat(40_000)}`;
    const startedAt = performance.now();
    expect(redactSensitiveText(hostile)).toBe(hostile);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    const nestedHostile = `note=${'%25' + '25'.repeat(40_000)}`;
    const nestedStartedAt = performance.now();
    expect(redactSensitiveText(nestedHostile)).toBe(nestedHostile);
    expect(performance.now() - nestedStartedAt).toBeLessThan(1_000);
    const encodedSeparatorHostile = 'x%3D'.repeat(10_000);
    const encodedSeparatorStartedAt = performance.now();
    expect(redactSensitiveText(encodedSeparatorHostile)).toBe(encodedSeparatorHostile);
    expect(performance.now() - encodedSeparatorStartedAt).toBeLessThan(1_000);
  });

  it('bounds trace metadata without splitting UTF-16 surrogate pairs', () => {
    const hasLoneSurrogate = (value: string): boolean => {
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(index + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          index += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const requestWithHeader = (name: string, value: string): Request => ({
      headers: { get: (key: string): string | null => (key.toLowerCase() === name ? value : null) },
    }) as unknown as Request;

    const traceStatePrefix = 'a'.repeat(511);
    const traceStateRequest = requestWithHeader('tracestate', `${traceStatePrefix}😀tail`);
    const traceStateScope = createHttpRequestScope({ request: traceStateRequest, fallbackSessionId: 'endpoint-a' });
    expect(traceStateScope.traceState).toBe(traceStatePrefix);
    expect(traceStateScope.traceState?.length).toBeLessThanOrEqual(512);
    expect(hasLoneSurrogate(traceStateScope.traceState ?? '')).toBe(false);

    const baggagePrefix = `tenant=${'a'.repeat(1016)}`;
    const baggageRequest = requestWithHeader('baggage', `${baggagePrefix}😀tail`);
    const baggageScope = createHttpRequestScope({ request: baggageRequest, fallbackSessionId: 'endpoint-a' });
    expect(baggageScope.baggage).toBe(baggagePrefix);
    expect(baggageScope.baggage?.length).toBeLessThanOrEqual(1024);
    expect(hasLoneSurrogate(baggageScope.baggage ?? '')).toBe(false);

    const longTraceState = 'a'.repeat(400);
    expect(readTraceContext({ metadata: { tracestate: longTraceState } }).traceState).toBe(longTraceState);

    const activityPrefix = 'a'.repeat(510);
    const trace = readTraceContext({ metadata: { tracestate: `${activityPrefix}😀tail` } });
    expect(trace.traceState).toBe(`${activityPrefix}…`);
    expect(trace.traceState?.length).toBeLessThanOrEqual(512);
    expect(hasLoneSurrogate(trace.traceState ?? '')).toBe(false);

    const activityTrace = readTraceContext({ metadata: { baggage: `${baggagePrefix}😀tail` } });
    expect(activityTrace.baggage).toBe(baggagePrefix);
    expect(activityTrace.baggage?.length).toBeLessThanOrEqual(1024);
    expect(hasLoneSurrogate(activityTrace.baggage ?? '')).toBe(false);
  });

  it('trims HTTP trace headers and protocol session ids after truncation', () => {
    const prefix = 'a'.repeat(511);
    const traceStateScope = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { tracestate: `${prefix} ${'b'.repeat(10)}` } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(traceStateScope.traceState).toBe(prefix);
    expect(traceStateScope.traceState).toBe(traceStateScope.traceState?.trim());

    const sessionPrefix = 's'.repeat(255);
    const withBoundarySpace = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { 'mcp-session-id': `${sessionPrefix} tail` } }),
      fallbackSessionId: 'endpoint-a',
    });
    const withoutTail = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { 'mcp-session-id': sessionPrefix } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(withBoundarySpace.protocolSessionId).toBe(sessionPrefix);
    expect(withBoundarySpace.sessionId).toBe(withoutTail.sessionId);
  });

  it('trims truncated baggage and drops incomplete trailing members', () => {
    const prefix = `tenant=${'a'.repeat(1016)}`;
    const spaced = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { baggage: `${prefix} tail` } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(spaced.baggage).toBe(prefix);

    const partial = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { baggage: `a=1,${'k'.repeat(1020)}=v` } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(partial.baggage).toBe('a=1');

    const partialValue = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { baggage: `a=1,b=${'v'.repeat(2000)}` } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(partialValue.baggage).toBe('a=1');
  });

  it('uses a valid traceparent trace id when an explicit trace id is malformed', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceParent = `00-${traceId}-00f067aa0ba902b7-01`;
    for (const trace_id of ['not-a-trace-id', '0'.repeat(32)]) {
      expect(readTraceContext({ metadata: { trace_id, traceparent: traceParent } })).toEqual({ traceId, traceParent });
    }
    expect(readTraceContext({ metadata: { trace_id: 'trace-123', traceparent: '00-trace-123-span-456-01' } }))
      .toEqual({ traceId: 'trace-123', traceParent: '00-trace-123-span-456-01' });
  });

  it('drops a mismatched parsed traceparent when an explicit trace id is valid', () => {
    const traceId = 'a'.repeat(32);
    const mismatchedTraceParent = `00-${'b'.repeat(32)}-${'c'.repeat(16)}-01`;
    expect(readTraceContext({ metadata: { trace_id: traceId, traceparent: mismatchedTraceParent } }))
      .toEqual({ traceId });
  });

  it('drops trace state and baggage from sources whose trace identifiers mismatch the selected trace id', () => {
    const traceId = 'a'.repeat(32);
    const mismatchedTraceId = 'b'.repeat(32);
    const mismatchedTraceParent = `00-${mismatchedTraceId}-${'c'.repeat(16)}-01`;
    const coherentTraceParent = `00-${traceId}-${'d'.repeat(16)}-01`;
    expect(readTraceContext({
      trace_id: traceId,
      metadata: {
        traceparent: mismatchedTraceParent,
        tracestate: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      },
    })).toEqual({ traceId });
    expect(readTraceContext({
      trace_id: traceId,
      metadata: {
        trace_id: mismatchedTraceId,
        tracestate: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      },
    })).toEqual({ traceId });
    expect(readTraceContext({
      trace_id: traceId,
      metadata: {
        traceparent: mismatchedTraceParent,
        tracestate: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      },
      _meta: {
        traceparent: coherentTraceParent,
        tracestate: 'vendor=ok',
        baggage: 'tenant=ok',
      },
    })).toEqual({
      traceId,
      traceParent: coherentTraceParent,
      traceState: 'vendor=ok',
      baggage: 'tenant=ok',
    });
  });

  it('drops trace state and baggage from identifier-less sources when another source selects the trace id', () => {
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    expect(readTraceContext({
      metadata: { tracestate: 'vendor=identifierless', baggage: 'tenant=identifierless' },
      _meta: { traceparent: traceParent, tracestate: 'vendor=ok', baggage: 'tenant=ok' },
    })).toEqual({ traceId, traceParent, traceState: 'vendor=ok', baggage: 'tenant=ok' });
    expect(readTraceContext({
      trace_id: traceId,
      metadata: { tracestate: 'vendor=identifierless', baggage: 'tenant=identifierless' },
    })).toEqual({ traceId });
  });

  it('drops trace state and baggage from sources whose traceparent is malformed', () => {
    const traceId = 'a'.repeat(32);
    const coherentTraceParent = `00-${traceId}-${'d'.repeat(16)}-01`;
    expect(readTraceContext({
      trace_id: traceId,
      metadata: {
        traceparent: 'not-a-traceparent',
        tracestate: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      },
    })).toEqual({ traceId, traceParent: 'not-a-traceparent' });
    expect(readTraceContext({
      traceparent: 'not-a-traceparent',
      tracestate: 'vendor=mismatch',
      baggage: 'tenant=mismatch',
      _meta: {
        traceparent: coherentTraceParent,
        tracestate: 'vendor=ok',
        baggage: 'tenant=ok',
      },
    })).toEqual({
      traceId,
      traceParent: coherentTraceParent,
      traceState: 'vendor=ok',
      baggage: 'tenant=ok',
    });
    expect(readTraceContext({
      metadata: {
        traceparent: 'not-a-traceparent',
        tracestate: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      },
    })).toEqual({ traceParent: 'not-a-traceparent' });
  });

  it('prefers a coherent parsed traceparent over malformed or mismatched earlier candidates', () => {
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    expect(readTraceContext({
      traceparent: 'not-a-traceparent',
      metadata: { traceparent: traceParent },
    })).toEqual({ traceId, traceParent });
    expect(readTraceContext({
      trace_id: traceId,
      traceparent: `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`,
      metadata: { traceparent: traceParent },
    })).toEqual({ traceId, traceParent });
    expect(readTraceContext({
      trace_id: traceId,
      traceparent: 'not-a-traceparent',
      metadata: { traceparent: `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01` },
    })).toEqual({ traceId });
  });

  it('prefers a later valid explicit trace id over an earlier malformed candidate', () => {
    const traceId = 'a'.repeat(32);
    expect(readTraceContext({
      trace_id: 'not-a-trace-id',
      metadata: { traceId },
    })).toEqual({ traceId });
    expect(readTraceContext({
      trace_id: 'trace-123',
      metadata: { traceId: 'still-malformed' },
    })).toEqual({ traceId: 'trace-123' });
  });

  it('falls back to later trace metadata when an earlier candidate is dropped', () => {
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    expect(readTraceContext({
      traceparent: 'bad\u0001',
      trace_id: '   ',
      tracestate: 123,
      baggage: { tenant: 'ignored' },
      metadata: {
        traceparent: traceParent,
        trace_id: traceId,
        tracestate: 'vendor=ok',
        baggage: 'tenant=acme',
      },
    })).toEqual({ traceId, traceParent, traceState: 'vendor=ok', baggage: 'tenant=acme' });
    expect(readTraceContext({
      trace_id: '   ',
      metadata: { trace_id: 'trace-123' },
    })).toEqual({ traceId: 'trace-123' });
    expect(readTraceContext({
      metadata: { tracestate: '  ' },
      _meta: { tracestate: 'request=ok', baggage: 7 },
      mcpReq: { _meta: { baggage: 'tenant=acme' } },
    })).toEqual({ traceState: 'request=ok', baggage: 'tenant=acme' });
  });

  it('persists traceState and redacted baggage in durable activity log lines', async () => {
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const callId = await tracker.begin('tool_batch', {
      metadata: {
        tracestate: 'vendor=ok',
        baggage: 'tenant=acme,note=Authorization: Bearer log-secret',
      },
    });
    await tracker.end(callId, 'SUCCESS', 1);

    const started = JSON.parse(formatActivityLogLine(events[0]!)) as Record<string, unknown>;
    const completed = JSON.parse(formatActivityLogLine(events[1]!)) as Record<string, unknown>;
    for (const line of [started, completed]) {
      expect(line.traceState).toBe('vendor=ok');
      expect(line.baggage).toBe('tenant=acme,note=Authorization=[redacted]');
      expect(JSON.stringify(line)).not.toContain('log-secret');
    }
  });

  it('redacts direct traceState and baggage passed to the activity log formatter', () => {
    const line = JSON.parse(formatActivityLogLine({
      callId: 'direct-secret',
      toolName: 'read_file',
      phase: 'started',
      resultCode: 'STARTED',
      durationMs: 0,
      timestamp: '2026-01-01T00:00:00.000Z',
      traceState: 'vendor=ok,token=direct-trace-secret',
      baggage: 'tenant=acme,Authorization: Bearer direct-baggage-secret',
    })) as Record<string, unknown>;
    expect(line.traceState).toContain('vendor=ok');
    expect(line.baggage).toContain('tenant=acme');
    expect(JSON.stringify(line)).not.toContain('direct-trace-secret');
    expect(JSON.stringify(line)).not.toContain('direct-baggage-secret');
  });

  it('redacts secret-like traceId and traceParent in durable activity log lines', async () => {
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const callId = await tracker.begin('tool_batch', {
      metadata: {
        trace_id: 'api_key=trace-id-secret',
        traceparent: 'note=api_key=trace-parent-secret',
      },
    });
    await tracker.end(callId, 'SUCCESS', 1);

    const line = JSON.parse(formatActivityLogLine(events[0]!)) as Record<string, unknown>;
    expect(line.traceId).toBe('api_key=[REDACTED]');
    expect(line.traceParent).toBe('note=api_key=[REDACTED]');
    expect(JSON.stringify(line)).not.toContain('trace-id-secret');
    expect(JSON.stringify(line)).not.toContain('trace-parent-secret');

    const validTraceId = 'a'.repeat(32);
    const validTraceParent = `00-${validTraceId}-${'b'.repeat(16)}-01`;
    const validLine = JSON.parse(formatActivityLogLine({
      callId: 'valid-trace',
      toolName: 'read_file',
      phase: 'started',
      resultCode: 'STARTED',
      durationMs: 0,
      timestamp: '2026-01-01T00:00:00.000Z',
      traceId: validTraceId,
      traceParent: validTraceParent,
    })) as Record<string, unknown>;
    expect(validLine.traceId).toBe(validTraceId);
    expect(validLine.traceParent).toBe(validTraceParent);
  });

  it('drops trace metadata containing unpaired UTF-16 surrogates', () => {
    const requestWithHeader = (name: string, value: string): Request => ({
      headers: { get: (key: string): string | null => (key.toLowerCase() === name ? value : null) },
    }) as unknown as Request;

    const httpScope = createHttpRequestScope({
      request: requestWithHeader('tracestate', 'bad\ud800'),
      fallbackSessionId: 'endpoint-a',
    });
    expect(httpScope.traceState).toBeUndefined();
    const protocolScope = createHttpRequestScope({
      request: requestWithHeader('mcp-session-id', 'session\udc00'),
      fallbackSessionId: 'endpoint-a',
    });
    expect(protocolScope.protocolSessionId).toBeUndefined();

    const traceParent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const trace = readTraceContext({
      metadata: {
        traceparent: traceParent,
        tracestate: 'bad\ud800',
        baggage: 'tenant=bad\udc00',
      },
    });
    expect(trace.traceId).toBe('a'.repeat(32));
    expect(trace.traceParent).toBe(traceParent);
    expect(trace.traceState).toBeUndefined();
    expect(trace.baggage).toBeUndefined();

    const valid = readTraceContext({ metadata: { tracestate: 'ok😀', baggage: 'tenant=ok😀' } });
    expect(valid.traceState).toBe('ok😀');
    expect(valid.baggage).toBe('tenant=ok😀');
  });

  it('drops trace metadata containing control characters', () => {
    const requestWithHeader = (name: string, value: string): Request => ({
      headers: { get: (key: string): string | null => (key.toLowerCase() === name ? value : null) },
    }) as unknown as Request;

    const traceParent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const httpScope = createHttpRequestScope({
      request: requestWithHeader('traceparent', `${traceParent}\u0001`),
      fallbackSessionId: 'endpoint-a',
    });
    expect(httpScope.traceParent).toBeUndefined();
    expect(httpScope.traceId).toBeUndefined();
    for (const [name, value] of [
      ['tracestate', 'bad\u0007state'],
      ['baggage', 'tenant=bad\u007fvalue'],
      ['mcp-session-id', 'session\u0000id'],
    ] as const) {
      const scope = createHttpRequestScope({
        request: requestWithHeader(name, value),
        fallbackSessionId: 'endpoint-a',
      });
      expect(scope.traceState).toBeUndefined();
      expect(scope.baggage).toBeUndefined();
      expect(scope.protocolSessionId).toBeUndefined();
    }
    expect(createStdioRequestScope('session\u0001id').sessionId).toMatch(/^session-[0-9a-f]{32}$/);

    const trace = readTraceContext({
      metadata: {
        traceparent: traceParent,
        trace_id: 'a'.repeat(32),
        tracestate: 'bad\u0001state',
        baggage: 'tenant=bad\u0085value',
      },
    });
    expect(trace.traceId).toBe('a'.repeat(32));
    expect(trace.traceParent).toBe(traceParent);
    expect(trace.traceState).toBeUndefined();
    expect(trace.baggage).toBeUndefined();

    const valid = readTraceContext({ metadata: { tracestate: 'ok', baggage: 'tenant=ok' } });
    expect(valid.traceState).toBe('ok');
    expect(valid.baggage).toBe('tenant=ok');
  });

  it('drops trace state and baggage when a supplied traceparent fails bounding', async () => {
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const rejectedTraceParents = [
      `${traceParent}\u0001`,
      `${traceParent}\ud800`,
      `${traceParent}-${'c'.repeat(300)}`,
    ] as const;

    for (const rejectedTraceParent of rejectedTraceParents) {
      const request = {
        headers: {
          get: (name: string): string | null => {
            if (name === 'traceparent') return rejectedTraceParent;
            if (name === 'tracestate') return 'vendor=state';
            if (name === 'baggage') return 'tenant=bag';
            return null;
          },
        },
      } as unknown as Request;
      const scope = createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' });
      expect(scope.traceParent).toBeUndefined();
      expect(scope.traceId).toBeUndefined();
      expect(scope.traceState).toBeUndefined();
      expect(scope.baggage).toBeUndefined();

      expect(readTraceContext({
        metadata: {
          traceparent: rejectedTraceParent,
          tracestate: 'vendor=state',
          baggage: 'tenant=bag',
        },
      })).toEqual({});
    }

    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    for (const rejectedTraceParent of rejectedTraceParents) {
      const callId = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
        traceId,
        traceParent: rejectedTraceParent,
        traceState: 'vendor=state',
        baggage: 'tenant=bag',
      });
      const inFlight = tracker.listInFlight().find((entry) => entry.callId === callId);
      expect(inFlight?.traceId).toBe(traceId);
      expect(inFlight?.traceParent).toBeUndefined();
      expect(inFlight?.traceState).toBeUndefined();
      expect(inFlight?.baggage).toBeUndefined();
      await tracker.end(callId, 'SUCCESS', 1);
      const recorded = events.filter((event) => event.callId === callId);
      expect(recorded.length).toBeGreaterThan(0);
      expect(recorded.every((event) => event.traceId === traceId
        && event.traceParent === undefined
        && event.traceState === undefined
        && event.baggage === undefined)).toBe(true);
    }
  });

  it('drops trace state and baggage from sources with rejected or malformed explicit trace ids', async () => {
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const rejectedTraceIds = [
      'bad\u0001id',
      'bad\ud800id',
      'not-a-trace-id',
      `${traceId}${'c'.repeat(300)}`,
    ] as const;
    for (const rejectedTraceId of rejectedTraceIds) {
      expect(readTraceContext({
        metadata: {
          trace_id: rejectedTraceId,
          tracestate: 'vendor=stale',
          baggage: 'tenant=stale',
        },
      })).not.toHaveProperty('traceState');
      expect(readTraceContext({
        metadata: {
          trace_id: rejectedTraceId,
          tracestate: 'vendor=stale',
          baggage: 'tenant=stale',
        },
      })).not.toHaveProperty('baggage');
      expect(readTraceContext({
        metadata: {
          traceId: rejectedTraceId,
          tracestate: 'vendor=stale',
          baggage: 'tenant=stale',
        },
        _meta: {
          traceId,
          tracestate: 'vendor=ok',
          baggage: 'tenant=ok',
        },
      })).toEqual({ traceId, traceState: 'vendor=ok', baggage: 'tenant=ok' });
      expect(readTraceContext({
        metadata: {
          traceId: rejectedTraceId,
          traceparent: traceParent,
          tracestate: 'vendor=ok',
          baggage: 'tenant=ok',
        },
      })).toEqual({ traceId, traceParent, traceState: 'vendor=ok', baggage: 'tenant=ok' });
    }

    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    for (const rejectedTraceId of rejectedTraceIds) {
      const metadataCall = await tracker.begin('read_file', {
        workspaceId: 'ws-1',
        metadata: {
          traceId: rejectedTraceId,
          tracestate: 'vendor=stale',
          baggage: 'tenant=stale',
        },
      });
      const explicitCall = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
        traceId: rejectedTraceId,
        traceState: 'vendor=stale',
        baggage: 'tenant=stale',
      });
      for (const callId of [metadataCall, explicitCall]) {
        const inFlight = tracker.listInFlight().find((entry) => entry.callId === callId);
        expect(inFlight?.traceState).toBeUndefined();
        expect(inFlight?.baggage).toBeUndefined();
        await tracker.end(callId, 'SUCCESS', 1);
        const recorded = events.filter((event) => event.callId === callId);
        expect(recorded.every((event) => event.traceState === undefined && event.baggage === undefined)).toBe(true);
      }
    }

    const coherentCall = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
      traceId: 'not-a-trace-id',
      traceParent,
      traceState: 'vendor=ok',
      baggage: 'tenant=ok',
    });
    expect(tracker.listInFlight().find((entry) => entry.callId === coherentCall)).toMatchObject({
      traceId,
      traceParent,
      traceState: 'vendor=ok',
      baggage: 'tenant=ok',
    });
  });

  it('replaces malformed invocation trace ids before admission and activity recording', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const events: ActivitySinkEvent[] = [];
    let providerCalls = 0;
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            providerCalls += 1;
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: { sessionId: 'session-a', transport: 'stdio' },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'trace-id-test-client', version: '1.0.0' });
    const malformed = 'not-a-trace-id';
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: { traceId: malformed },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(providerCalls).toBe(1);
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
    const traceIds = events.map((event) => event.traceId);
    expect(traceIds).toHaveLength(2);
    for (const traceId of traceIds) {
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(traceId).not.toBe('0'.repeat(32));
      expect(traceId).not.toBe(malformed);
    }
    expect(JSON.stringify(events)).not.toContain(malformed);
  });

  it('prefers coherent request-scope trace fields over a malformed client traceparent', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const traceId = 'a'.repeat(32);
    const requestTraceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const malformedClientTraceParent = 'not-a-traceparent';
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'stdio',
        traceId,
        traceParent: requestTraceParent,
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'trace-parent-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: {
          traceparent: malformedClientTraceParent,
          tracestate: 'client=state',
          baggage: 'client=bag',
        },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(traceId);
      expect(event.traceParent).toBe(requestTraceParent);
      expect(event.traceState).toBe('request=state');
      expect(event.baggage).toBe('request=bag');
    }
    expect(JSON.stringify(events)).not.toContain(malformedClientTraceParent);
  });

  it('drops a mismatched parsed client traceparent when no request-scope traceparent exists', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const explicitTraceId = 'a'.repeat(32);
    const mismatchedClientTraceParent = `00-${'c'.repeat(32)}-${'b'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: { sessionId: 'session-a', transport: 'stdio' },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'mismatched-trace-parent-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: { traceId: explicitTraceId, traceparent: mismatchedClientTraceParent },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(explicitTraceId);
      expect(event.traceParent).toBeUndefined();
    }
    expect(JSON.stringify(events)).not.toContain(mismatchedClientTraceParent);
  });

  it('drops request-scope trace state and baggage that belong to a different trace id', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const requestTraceId = 'a'.repeat(32);
    const clientTraceId = 'c'.repeat(32);
    const requestTraceParent = `00-${requestTraceId}-${'b'.repeat(16)}-01`;
    const clientTraceParent = `00-${clientTraceId}-${'d'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceId: requestTraceId,
        traceParent: requestTraceParent,
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'trace-coherence-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: { traceparent: clientTraceParent },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(clientTraceId);
      expect(event.traceParent).toBe(clientTraceParent);
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
  });

  it('drops identifier-less request-scope trace state and baggage when client supplies trace identity', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const clientTraceId = 'c'.repeat(32);
    const clientTraceParent = `00-${clientTraceId}-${'d'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'identifier-less-request-state-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: { traceparent: clientTraceParent },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(clientTraceId);
      expect(event.traceParent).toBe(clientTraceParent);
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
  });

  it('drops client trace state and baggage when a malformed client trace id falls back to request scope', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const requestTraceId = 'a'.repeat(32);
    const requestTraceParent = `00-${requestTraceId}-${'b'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceId: requestTraceId,
        traceParent: requestTraceParent,
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'malformed-trace-id-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: {
          traceId: 'not-a-trace-id',
          tracestate: 'client=state',
          baggage: 'client=bag',
        },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(requestTraceId);
      expect(event.traceParent).toBe(requestTraceParent);
      expect(event.traceState).toBe('request=state');
      expect(event.baggage).toBe('request=bag');
    }
  });

  it('uses request-scope trace state and baggage when client supplies only state and baggage', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const requestTraceId = 'a'.repeat(32);
    const requestTraceParent = `00-${requestTraceId}-${'b'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceId: requestTraceId,
        traceParent: requestTraceParent,
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'identifier-less-trace-state-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: {
          tracestate: 'client=state',
          baggage: 'client=bag',
        },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(requestTraceId);
      expect(event.traceParent).toBe(requestTraceParent);
      expect(event.traceState).toBe('request=state');
      expect(event.baggage).toBe('request=bag');
    }
  });

  it('drops request-scope trace state and baggage when the request traceparent is malformed', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const clientTraceId = 'c'.repeat(32);
    const clientTraceParent = `00-${clientTraceId}-${'d'.repeat(16)}-01`;
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceParent: 'not-a-traceparent',
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'malformed-request-traceparent-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: { traceparent: clientTraceParent },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toBe(clientTraceId);
      expect(event.traceParent).toBe(clientTraceParent);
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
  });

  it('bounds and sanitizes activity workspace ids', async () => {
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const longId = `  ${'w'.repeat(300)}  `;
    const longCall = await tracker.begin('list_goals', { workspaceId: longId });
    expect(tracker.listInFlight().find((entry) => entry.callId === longCall)?.workspaceId).toBe('w'.repeat(256));
    await tracker.end(longCall, 'SUCCESS', 1);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'started', workspaceId: 'w'.repeat(256) }),
    ]));

    for (const malformed of ['ws\u0001x', 'ws\ud800']) {
      const callId = await tracker.begin('list_goals', { workspaceId: malformed });
      expect(tracker.listInFlight().find((entry) => entry.callId === callId)?.workspaceId).toBeUndefined();
      await tracker.end(callId, 'SUCCESS', 1);
      expect(events.filter((event) => event.callId === callId).every((event) => event.workspaceId === undefined)).toBe(true);
    }
  });

  it('bounds and sanitizes explicit activity trace context fields', async () => {
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const longTraceId = 'a'.repeat(300);
    const traceParent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const callId = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
      sessionId: 'session-a\ud800',
      traceId: `  ${longTraceId}  `,
      traceParent,
      traceState: 'vendor=state\u0001',
      baggage: `api_key=super-secret,tenant=${'r'.repeat(2000)}`,
    });
    const inFlight = tracker.listInFlight().find((entry) => entry.callId === callId);
    expect(inFlight?.sessionId).toBeUndefined();
    expect(inFlight?.traceId).toBe('a'.repeat(32));
    expect(inFlight?.traceParent).toBe(traceParent);
    expect(inFlight?.traceState).toBeUndefined();
    expect(inFlight?.baggage).toContain('api_key=[redacted]');
    expect(inFlight?.baggage?.length).toBeLessThanOrEqual(1024);
    await tracker.end(callId, 'SUCCESS', 1);

    const unboundedIdCall = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
      traceId: `  ${longTraceId}  `,
    });
    expect(tracker.listInFlight().find((entry) => entry.callId === unboundedIdCall)?.traceId).toBe(`${'a'.repeat(255)}…`);
    await tracker.end(unboundedIdCall, 'SUCCESS', 1);

    const oversizedParent = `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01-${'c'.repeat(300)}`;
    const droppedCall = await tracker.begin('read_file', {}, { traceParent: oversizedParent });
    expect(tracker.listInFlight().find((entry) => entry.callId === droppedCall)?.traceParent).toBeUndefined();
    await tracker.end(droppedCall, 'SUCCESS', 1);
    expect(JSON.stringify(events)).not.toContain('super-secret');
    expect(JSON.stringify(events)).not.toContain(oversizedParent);
  });

  it('derives the tool invocation trace id from a valid traceparent when explicit trace id is absent', async () => {
    const events: ActivitySinkEvent[] = [];
    const traceId = 'a'.repeat(32);
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const registry = new ToolRegistry({
      file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: 'ok', truncated: false }); } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
    });
    const response = await registry.invoke('read_file', { workspaceId: 'ws-1', path: 'a.txt' }, { traceParent });
    expect(response.isError).not.toBe(true);
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ traceId, traceParent });
  });

  it('replaces malformed explicit invocation trace ids before activity and capability trace metadata', async () => {
    const events: ActivitySinkEvent[] = [];
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const registry = new ToolRegistry({
      file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: 'ok', truncated: false }); } },
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        calls.push({ tool, input });
        return ok({ accepted: true });
      } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
      approvalExecutionPort: { async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; } } satisfies ApprovalExecutionPort,
    });
    const malformed = 'not-a-trace-id';
    const read = await registry.invoke('read_file', { workspaceId: 'ws-1', path: 'a.txt' }, {
      traceId: malformed,
      traceState: 'vendor=caller',
      baggage: 'tenant=caller',
    });
    expect(read.isError).not.toBe(true);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(event.traceId).not.toBe(malformed);
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
    expect(JSON.stringify(events)).not.toContain(malformed);
    expect(JSON.stringify(events)).not.toContain('caller');

    events.length = 0;
    const shell = await registry.invoke('shell', {
      workspaceId: 'workspace-a',
      operation: 'run',
      executable: 'node',
      arguments: ['--version'],
      cwd: '/tmp/Project',
    }, { traceId: malformed });
    expect(shell.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    const metadata = (calls[0]?.input as { metadata?: Record<string, unknown> })?.metadata;
    expect(metadata?.['unified-mpc.traceId.v1']).toMatch(/^[0-9a-f]{32}$/);
    expect(metadata?.['unified-mpc.traceId.v1']).not.toBe(malformed);
    expect(events.every((event) => event.traceId === metadata?.['unified-mpc.traceId.v1'])).toBe(true);
  });

  it('uses the valid traceparent trace id for capability metadata when an explicit trace id is malformed', async () => {
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        calls.push({ tool, input });
        return ok({ accepted: true });
      } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
      approvalExecutionPort: { async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; } } satisfies ApprovalExecutionPort,
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const response = await registry.invoke('shell', {
      workspaceId: 'workspace-a',
      operation: 'run',
      executable: 'node',
      arguments: ['--version'],
      cwd: '/tmp/Project',
    }, { traceId: 'not-a-trace-id', traceParent });
    expect(response.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: 'shell', input: {
      metadata: expect.objectContaining({ 'unified-mpc.traceId.v1': traceId }),
    } });
  });

  it('forwards the bounded invocation trace id into scheduler capability metadata', async () => {
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        calls.push({ tool, input });
        return ok({ tasks: [] });
      } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
      approvalExecutionPort: { async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; } } satisfies ApprovalExecutionPort,
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const response = await registry.invoke('scheduler', {
      action: 'list',
      metadata: { 'unified-mpc.traceId.v1': 'a'.repeat(32) },
    }, { traceId });

    expect(response.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tool: 'scheduler',
      input: { action: 'list', metadata: { 'unified-mpc.traceId.v1': traceId } },
    });
  });

  it('forwards bounded invocation trace ids into remaining capability tool metadata', async () => {
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        calls.push({ tool, input });
        return ok({ ok: true });
      } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const forged = { 'unified-mpc.traceId.v1': 'a'.repeat(32) };
    const invocations: readonly (readonly [string, Record<string, unknown>])[] = [
      ['system_info', { operation: 'all', metadata: forged }],
      ['notification', { title: 'Done', message: 'Finished', metadata: forged }],
      ['file_dialog', { action: 'open', metadata: forged }],
      ['clipboard', { action: 'get_text', metadata: forged }],
      ['web_fetch', { url: 'https://example.com', method: 'GET', metadata: forged }],
      ['wsl_fs', { operation: 'status', metadata: forged }],
    ];

    for (const [tool, input] of invocations) {
      const response = await registry.invoke(tool, input, { traceId });
      expect(response.isError, tool).not.toBe(true);
    }
    expect(calls.map((call) => call.tool)).toEqual(invocations.map(([tool]) => tool));
    for (const call of calls) {
      expect(call).toMatchObject({ input: { metadata: { 'unified-mpc.traceId.v1': traceId } } });
    }
  });

  it('drops identifier-less explicit invocation trace state and baggage before generating a local trace id', async () => {
    const events: ActivitySinkEvent[] = [];
    const registry = new ToolRegistry({
      file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: 'ok', truncated: false }); } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
    });
    const response = await registry.invoke('read_file', { workspaceId: 'ws-1', path: 'a.txt' }, {
      traceState: 'vendor=caller',
      baggage: 'tenant=caller',
    });
    expect(response.isError).not.toBe(true);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
    expect(JSON.stringify(events)).not.toContain('caller');
  });

  it('drops a mismatched parsed traceparent and its trace state and baggage from explicit activity trace context', async () => {
    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const traceId = 'a'.repeat(32);
    const mismatchedTraceParent = `00-${'b'.repeat(32)}-${'c'.repeat(16)}-01`;
    const callId = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
      traceId,
      traceParent: mismatchedTraceParent,
      traceState: 'vendor=mismatch',
      baggage: 'tenant=mismatch',
    });
    const inFlight = tracker.listInFlight().find((entry) => entry.callId === callId);
    expect(inFlight?.traceParent).toBeUndefined();
    expect(inFlight?.traceState).toBeUndefined();
    expect(inFlight?.baggage).toBeUndefined();
    await tracker.end(callId, 'SUCCESS', 1);
    expect(events.every((event) => event.traceId === traceId
      && event.traceParent === undefined
      && event.traceState === undefined
      && event.baggage === undefined)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(mismatchedTraceParent);
  });

  it('drops trace state and baggage from explicit activity trace context with a malformed traceparent', async () => {
    const traceId = 'a'.repeat(32);
    const malformedTraceParent = 'not-a-traceparent';
    for (const explicitTraceId of [traceId, undefined] as const) {
      const events: ActivitySinkEvent[] = [];
      const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
      const callId = await tracker.begin('read_file', { workspaceId: 'ws-1' }, {
        ...(explicitTraceId === undefined ? {} : { traceId: explicitTraceId }),
        traceParent: malformedTraceParent,
        traceState: 'vendor=mismatch',
        baggage: 'tenant=mismatch',
      });
      const inFlight = tracker.listInFlight().find((entry) => entry.callId === callId);
      expect(inFlight?.traceId).toBe(explicitTraceId);
      expect(inFlight?.traceParent).toBe(malformedTraceParent);
      expect(inFlight?.traceState).toBeUndefined();
      expect(inFlight?.baggage).toBeUndefined();
      await tracker.end(callId, 'SUCCESS', 1);
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.traceId === explicitTraceId
        && event.traceParent === malformedTraceParent
        && event.traceState === undefined
        && event.baggage === undefined)).toBe(true);
    }
  });

  it('keeps only valid non-zero lowercase span ids in raw trace projection entries', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const validSpanId = '00f067aa0ba902b7';
    const inspected = inspectTraceProjectionEntry({
      context: {
        traceId,
        spanId: validSpanId,
        parentSpanId: '0'.repeat(16),
      },
      timestampMs: 1,
    });
    expect(inspected?.context).toEqual({ traceId, spanId: validSpanId });

    for (const malformed of ['00F067AA0BA902B7', 123, '00f067aa0ba902b7x']) {
      const rejected = inspectTraceProjectionEntry({
        context: { traceId, spanId: malformed, parentSpanId: malformed },
        timestampMs: 1,
      });
      expect(rejected?.context).toEqual({ traceId });
    }
  });

  it('drops unpaired UTF-16 surrogates from raw trace projection entries', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const inspected = inspectTraceProjectionEntry({
      context: {
        traceId,
        workspaceId: 'bad\ud800',
        goalId: 'goal😀',
        taskId: 'task\udc00',
      },
      timestampMs: 1,
      attributes: {
        'key\ud800': 'drop',
        badValue: 'value\udc00',
        keep: 'ok😀',
      },
    });
    expect(inspected).toEqual({
      context: { traceId, goalId: 'goal😀' },
      timestampMs: 1,
      attributes: { keep: 'ok😀' },
    });
  });

  it('drops reserved unified.* attribute keys from raw trace projection entries', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const inspected = inspectTraceProjectionEntry({
      context: { traceId },
      timestampMs: 1,
      attributes: {
        'unified.workspace_id': 'spoofed',
        '%75nified.goal_id': 'spoofed-goal',
        '%EF%BD%95%EF%BD%8E%EF%BD%89%EF%BD%86%EF%BD%89%EF%BD%85%EF%BD%84%EF%BC%8Eproject_id': 'fullwidth',
        unifiedness: 'ok',
        'my.unified.note': 'ok',
      },
    });
    expect(inspected?.attributes).toEqual({ unifiedness: 'ok', 'my.unified.note': 'ok' });
  });

  it('keeps truncated trace context refs trimmed at the length boundary', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const prefix = 'w'.repeat(255);
    const workspaceId = `${prefix} tail`;
    const bounded = boundTraceContextFields({ traceId, workspaceId });
    expect(bounded.workspaceId).toBe(prefix);
    expect(bounded.workspaceId).toBe(bounded.workspaceId?.trim());

    const inspected = inspectTraceProjectionEntry({
      context: { traceId, workspaceId },
      timestampMs: 1,
    });
    expect(inspected?.context.workspaceId).toBe(prefix);
    expect(inspected?.context.workspaceId).toBe(inspected?.context.workspaceId?.trim());
  });

  it('bounds and sanitizes trace contribution context refs before projection', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const entryTraceId = '5cf92f3577b34da6a3ce929d0e0e4737';
    const projection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    recordContributionTrace({
      projection,
      toolName: 'rag_code_search',
      traceContext: { traceId },
      callId: 'bad\ud800call',
      workspaceId: 'ws\n1',
      goalId: 'goal\u0007',
      executionGeneration: 3,
      isError: false,
      resultCode: 'SUCCESS',
      result: { matches: [], totalMatches: 0, truncated: false },
    });
    recordInvocationTrace({
      projection,
      toolName: 'read_file',
      traceContext: { traceId },
      callId: '  call-1  ',
      workspaceId: `  ${'w'.repeat(300)}  `,
      goalId: `  ${'g'.repeat(300)}  `,
      outcome: 'success',
      resultCode: 'SUCCESS',
      durationMs: 1,
    });
    recordRuntimeObservation({
      projection,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId },
      callId: 'queue\udc00call',
      workspaceId: 'queue\u009bws',
      isError: false,
      resultCode: 'SUCCESS',
      result: { entries: [{ traceId: entryTraceId, workspaceId: '  entry-ws  ' }] },
    });
    const entries = projection.byTraceId(traceId);
    expect(entries).toHaveLength(3);
    expect(entries[0]?.context).toMatchObject({ traceId, executionGeneration: 3 });
    expect(entries[0]?.context).not.toHaveProperty('workspaceId');
    expect(entries[0]?.context).not.toHaveProperty('toolCallId');
    expect(entries[0]?.context).not.toHaveProperty('goalId');
    expect(entries[1]?.context).toMatchObject({
      traceId,
      workspaceId: 'w'.repeat(256),
      goalId: 'g'.repeat(256),
      toolCallId: 'call-1',
    });
    expect(entries[2]?.context).toMatchObject({ traceId });
    expect(entries[2]?.context).not.toHaveProperty('workspaceId');
    expect(entries[2]?.context).not.toHaveProperty('toolCallId');
    expect(projection.byTraceId(entryTraceId)[0]?.context).toMatchObject({
      traceId: entryTraceId,
      workspaceId: 'entry-ws',
    });
  });

  it('drops identifier-less client and request trace state and baggage when no trace identity exists', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const events: ActivitySinkEvent[] = [];
    const server = createMcpServer({
      services: {
        thaiRag: {
          async call(): Promise<ReturnType<typeof ok>> {
            return ok({ indexed: true });
          },
        },
      } as unknown as McpApplicationServices,
      actor: { clientId: 'client-1', clientName: 'test' },
      requestScope: {
        sessionId: 'session-a',
        transport: 'http',
        traceState: 'request=state',
        baggage: 'request=bag',
      },
      activity: { async record(event): Promise<void> { events.push(event); } },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: {
        async executeApproved(): Promise<{ readonly ok: true }> { return { ok: true }; },
      } satisfies ApprovalExecutionPort,
      resourceAdmissionController: new ResourceAdmissionController({
        globalCost: 8,
        workspaceCost: 8,
        sessionCost: 8,
        maxOperations: 1,
        resourceClassCost: { rag_indexing: 8 },
      }),
      ragIndexAdmissionCost: 8,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'identifier-less-no-identity-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_index',
        arguments: { workspaceId, background: false, userConfirmed: true },
        _meta: {
          tracestate: 'client=state',
          baggage: 'client=bag',
        },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(event.traceParent).toBeUndefined();
      expect(event.traceState).toBeUndefined();
      expect(event.baggage).toBeUndefined();
    }
  });

  it('trims whitespace-padded traceparent fields for activity and observation parent span', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parentSpanId = '00f067aa0ba902b7';
    const traceParent = `00-${traceId}-${parentSpanId}-01`;
    const paddedTraceParent = `  ${traceParent}\n`;
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const projection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const events: ActivitySinkEvent[] = [];
    const registry = new ToolRegistry({
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          return ok({ matches: [], totalMatches: 0, truncated: false });
        },
      },
    } as unknown as McpApplicationServices, { clientId: 'trace-padding-test', clientName: 'trace-padding-test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project' }),
      traceProjection: projection,
      activity: { async record(event): Promise<void> { events.push(event); } },
    });

    const response = await registry.invoke('rag_code_search', { workspaceId, query: 'needle' }, {
      traceId,
      traceParent: paddedTraceParent,
    });
    expect(response.isError).not.toBe(true);
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ traceId, traceParent });
    const entries = projection.byTraceId(traceId);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.context.parentSpanId).toBe(parentSpanId);
  });

  it('forwards bounded invocation trace ids into event log and diagnostics child runs', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-runtime-diagnostics-trace-'));
    const traceOut = path.join(directory, 'traceparent.txt');
    const ps = path.join(directory, 'ps');
    const previousPath = process.env.PATH;
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      await writeFile(ps, `#!/bin/sh\nenv | grep -i '^traceparent=' > ${JSON.stringify(traceOut)} || true\nprintf '1 0 init\\n'\n`, 'utf8');
      await chmod(ps, 0o755);
      process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ''}`;
      process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

      const observedEventTraceIds: Array<string | undefined> = [];
      const runtime = new UpgradeRuntimeService({
        platform: 'linux',
        eventLogRuntimeOptions: {
          portableRunner: async (_executable: string, _args: readonly string[], _signal?: AbortSignal, traceId?: string) => {
            observedEventTraceIds.push(traceId);
            return ok('[]');
          },
        },
      } as unknown as McpApplicationServices, { clientId: 'test', clientName: 'test' } satisfies FileActor);

      const traceId = '4'.repeat(32);
      await expect(runtime.execute('event_watch', { provider: 'my-app' }, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true, value: { tool: 'event_watch', status: 'ready' } });
      await expect(runtime.execute('crash_trace', {}, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true, value: { tool: 'crash_trace', status: 'ready' } });
      await expect(runtime.execute('event_log_context', { provider: 'my-app' }, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true, value: { tool: 'event_log_context' } });
      expect(observedEventTraceIds).toEqual([traceId, traceId, traceId]);

      await expect(runtime.execute('process_context', {}, undefined, undefined, { traceContext: { traceId } }))
        .resolves.toMatchObject({ ok: true, value: { tool: 'process_context', status: 'ready' } });
      expect(await readFile(traceOut, 'utf8')).toMatch(new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01\\n?$`));

      await expect(runtime.execute('process_context', {}, undefined, undefined, { traceContext: { traceParent: 'not-a-traceparent' } }))
        .resolves.toMatchObject({ ok: true, value: { tool: 'process_context', status: 'ready' } });
      expect(await readFile(traceOut, 'utf8')).toBe('');
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('forwards bounded invocation trace ids into Windows system_info capability calls', async () => {
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const runtime = new UpgradeRuntimeService({
      platform: 'win32',
      capabilities: {
        async execute(tool: string, input: unknown) {
          calls.push({ tool, input });
          return ok({ accepted: true });
        },
      },
    } as unknown as McpApplicationServices, { clientId: 'test', clientName: 'test' } satisfies FileActor);

    const traceId = '5'.repeat(32);
    await expect(runtime.execute('windows_environment', {}, undefined, undefined, { traceContext: { traceId } }))
      .resolves.toMatchObject({ ok: true, value: { tool: 'windows_environment', status: 'ready' } });
    await expect(runtime.execute('process_context', {}, undefined, undefined, { traceContext: { traceId } }))
      .resolves.toMatchObject({ ok: true, value: { tool: 'process_context', status: 'ready' } });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      tool: 'system_info',
      input: { operation: 'all', metadata: { 'unified-mpc.traceId.v1': traceId } },
    });
    expect(calls[1]).toMatchObject({
      tool: 'system_info',
      input: { operation: 'processes', metadata: { 'unified-mpc.traceId.v1': traceId } },
    });
  });
});
