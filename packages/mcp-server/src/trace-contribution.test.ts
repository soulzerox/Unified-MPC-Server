import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appError, createTraceProjection, err, formatOtlpBatch, ok, type TraceProjection } from '@unified-mpc/domain';
import type { CreateApprovalRequestInput, CreatedApprovalRequest, FileActor } from '@unified-mpc/application';
import { permissionProfiles, type ApprovalExecutionResult, type PermissionProfile } from '@unified-mpc/permissions';
import { ResourceAdmissionController, type ResourceAdmissionDecision } from '@unified-mpc/workspace';
import { createMcpServer } from './server.js';
import { ToolRegistry, type ApprovalExecutionPort, type ApprovalRequestCreationPort, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';
import { UpgradeRuntimeService } from './upgrade-runtime.js';
import { contributionKindForTool, recordAgentSwarmOperationTrace, recordApprovalTrace, recordCacheOperationTrace, recordCanonicalOperationTrace, recordCapabilityOperationTrace, recordCodeIntelligenceOperationTrace, recordCodeNavigationOperationTrace, recordRepositoryContextOperationTrace, recordGitTestInsightOperationTrace, recordBrowserContextOperationTrace, recordVisualInsightOperationTrace, recordDocumentInsightOperationTrace, recordDatabaseOperationTrace, recordProjectOperationTrace, recordOpsOperationTrace, recordSupportOperationTrace, recordCodexOperationTrace, recordCompoundContextOperationTrace, recordContextBrokerOperationTrace, recordContributionTrace, recordDiagnosticsOperationTrace, recordDispatchOperationTrace, recordExtensionCatalogOperationTrace, recordExtensionLifecycleOperationTrace, recordFileOperationTrace, recordHarnessBootstrapOperationTrace, recordHostDiagnosticsOperationTrace, recordGitOperationTrace, recordGoalOperationTrace, recordInvocationTrace, recordLspOperationTrace, recordMergeOperationTrace, recordPermissionOperationTrace, recordPlanningOperationTrace, recordPolicyDecisionTrace, recordProcessOperationTrace, recordRagIndexOperationTrace, recordRagRetrievalOperationTrace, recordResourceAdmissionTrace, recordRuntimeObservation, recordRuntimeTaskOperationTrace, recordScheduledContinuationOperationTrace, recordSearchOperationTrace, recordSessionOperationTrace, recordShellAdmissionTrace, recordToolDiscoveryOperationTrace, recordWorkspaceIndexOperationTrace, recordWorkspaceManagementOperationTrace, recordWorkspaceQueryOperationTrace, recordWorktreeOperationTrace } from './trace-contribution.js';
import { createRuntimeSuccessServices } from './tool-runtime-test-harness.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const ENTRY_TRACE_ID = '5cf92f3577b34da6a3ce929d0e0e4737';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const TRACE_PARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

function projection(capacity = 10): TraceProjection {
  return createTraceProjection({
    buffer: { capacity },
    exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
  });
}

function ragRegistry(projectionValue: TraceProjection | undefined): ToolRegistry {
  return new ToolRegistry({
    thaiRag: {
      async call(): Promise<ReturnType<typeof ok>> {
        return ok({
          matches: [{ path: 'src/secret-file.ts', content: 'RAW_SOURCE_SHOULD_NOT_LEAK' }],
          totalMatches: 1,
          truncated: false,
        });
      },
    },
  } as unknown as McpApplicationServices, { clientId: 'client-1', clientName: 'test' }, {
    activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
    ...(projectionValue === undefined ? {} : { traceProjection: projectionValue }),
  });
}

describe('RAG/context/code-evidence contribution trace correlation (#136)', () => {
  it('classifies contribution families', () => {
    expect(contributionKindForTool('rag_recall')).toBe('rag');
    expect(contributionKindForTool('working_memory_search')).toBe('memory');
    expect(contributionKindForTool('working_memory_record')).toBe('memory');
    expect(contributionKindForTool('workspace_memory_record')).toBe('memory');
    expect(contributionKindForTool('workspace_context')).toBe('context');
    expect(contributionKindForTool('context_broker_select_evidence')).toBe('context');
    expect(contributionKindForTool('code_review_evidence')).toBe('code_evidence');
    expect(contributionKindForTool('read_file')).toBeUndefined();
  });

  it('records bounded contribution metrics without raw result content', async () => {
    const traceProjection = projection();
    const response = await ragRegistry(traceProjection).invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'needle',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(response.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    expect(entries[1]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'contribution.kind': 'rag',
        'contribution.tool': 'rag_code_search',
        'contribution.status': 'ok',
        'contribution.matches': 1,
        'contribution.totalMatches': 1,
        'contribution.truncated': false,
      },
    });
    expect(entries[2]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'rag.observation': 'tool_operation',
        'rag.tool': 'rag_code_search',
        'rag.operation': 'code_search',
        'rag.outcome': 'ok',
      },
    });
    expect(entries[3]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'invocation.observation': 'tool_call',
        'invocation.tool': 'rag_code_search',
        'invocation.status': 'success',
      },
    });
    expect(entries[1]?.context.toolCallId).toEqual(entries[3]?.context.toolCallId);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('RAW_SOURCE_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('secret-file.ts');
    expect(serialized).not.toContain('needle');
  });

  it('records bounded memory contribution traces without raw memory content or warnings', async () => {
    const traceProjection = projection(32);
    const calls: string[] = [];
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string): Promise<ReturnType<typeof ok>> {
          calls.push(tool);
          if (tool === 'recall') {
            return ok({
              results: [{ id: 'memory-id-should-not-leak', content: 'RAW_MEMORY_CONTENT_SHOULD_NOT_LEAK' }],
              truncated: false,
            });
          }
          return ok({
            status: 'degraded',
            vector_state: 'failed_retryable',
            warnings: ['RAW_EMBEDDING_WARNING_SHOULD_NOT_LEAK'],
            content: 'RAW_RECORDED_CONTENT_SHOULD_NOT_LEAK',
          });
        },
      },
    } as unknown as McpApplicationServices, {
      clientId: 'memory-trace-test',
      clientName: 'memory-trace-test',
    }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });

    const search = await registry.invoke('working_memory_search', {
      workspaceId: WORKSPACE_ID,
      query: 'RAW_QUERY_SHOULD_NOT_LEAK',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(search.isError).not.toBe(true);

    const record = await registry.invoke('workspace_memory_record', {
      workspaceId: WORKSPACE_ID,
      name: 'RAW_MEMORY_NAME_SHOULD_NOT_LEAK',
      observations: ['RAW_OBSERVATION_SHOULD_NOT_LEAK'],
      userConfirmed: true,
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(record.isError).not.toBe(true);
    expect(calls).toEqual(['recall', 'record_event']);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['contribution.tool'] === 'working_memory_search')).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'contribution.kind': 'memory',
        'contribution.tool': 'working_memory_search',
        'contribution.status': 'ok',
        'contribution.results': 1,
        'contribution.truncated': false,
      },
    });
    expect(entries.find((entry) => entry.attributes?.['contribution.tool'] === 'workspace_memory_record')).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'contribution.kind': 'memory',
        'contribution.tool': 'workspace_memory_record',
        'contribution.status': 'ok',
        'contribution.warnings': 1,
      },
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_MEMORY_CONTENT_SHOULD_NOT_LEAK',
      'RAW_EMBEDDING_WARNING_SHOULD_NOT_LEAK',
      'RAW_RECORDED_CONTENT_SHOULD_NOT_LEAK',
      'RAW_QUERY_SHOULD_NOT_LEAK',
      'RAW_MEMORY_NAME_SHOULD_NOT_LEAK',
      'RAW_OBSERVATION_SHOULD_NOT_LEAK',
      'memory-id-should-not-leak',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed trace ids and never lets projection failures block the tool', async () => {
    const invalidTrace = projection();
    await expect(ragRegistry(invalidTrace).invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'needle',
    }, { traceId: 'not-a-trace-id' })).resolves.not.toMatchObject({ isError: true });
    expect(invalidTrace.byTraceId('not-a-trace-id')).toHaveLength(0);
    expect(invalidTrace.size).toBe(4);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    await expect(ragRegistry(broken).invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'needle',
    }, { traceId: TRACE_ID })).resolves.not.toMatchObject({ isError: true });
  });

  it('bounds contribution tool names to safe tokens', () => {
    const traceProjection = projection();
    recordContributionTrace({
      projection: traceProjection,
      toolName: 'rag_secret/path\nwith text',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-contribution-tool',
      isError: false,
      resultCode: 'SUCCESS',
      result: {},
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attributes).toMatchObject({
      'contribution.kind': 'rag',
      'contribution.tool': 'unknown',
    });
    expect(JSON.stringify(entries)).not.toContain('rag_secret/path');
  });

  it('extracts nested code-evidence and context-broker contribution metrics', () => {
    const traceProjection = projection();
    const record = (toolName: string, result: unknown): void => {
      recordContributionTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID },
        callId: `${toolName}-call`,
        workspaceId: WORKSPACE_ID,
        isError: false,
        resultCode: 'SUCCESS',
        result,
      });
    };
    const changeSet = {
      changes: [{ path: 'src/a.ts', change: 'modified' }],
      truncated: true,
    };
    record('code_impact', {
      baseRef: 'base',
      headRef: 'head',
      changeSet,
      impact: {
        basis: 'imports-only',
        targets: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
        missingPaths: ['src/gone.ts'],
        truncated: true,
        unparsedPaths: ['src/bad.ts'],
        unparsedCount: 1,
        unparsedTruncated: false,
      },
    });
    record('code_review_evidence', {
      baseRef: 'base',
      headRef: 'head',
      changeSet,
      evidence: {
        targets: [{ path: 'src/a.ts' }],
        truncated: false,
        missingPaths: ['src/gone.ts'],
        missingTruncated: true,
        unparsedPaths: [],
        unparsedTruncated: false,
        callsUnrecordedPaths: ['src/old.ts', 'src/older.ts'],
        callsUnrecordedTruncated: true,
      },
    });
    record('context_broker_select_evidence', {
      selected: [{ refId: 'ev-1' }],
      omitted: [{ refId: 'ev-2' }, { refId: 'ev-3' }],
      totalTokens: 15,
      budget: 20,
      overBudget: false,
    });
    record('context_broker_fresh_evidence', {
      capsuleId: 'cap-1',
      freshEvidenceRefs: [{ refId: 'ev-1' }],
      staleEvidenceRefIds: ['ev-2'],
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    expect(entries[0]?.attributes).toMatchObject({
      'contribution.tool': 'code_impact',
      'contribution.changeSet.changes': 1,
      'contribution.changeSet.truncated': true,
      'contribution.impact.targets': 2,
      'contribution.impact.missingPaths': 1,
      'contribution.impact.truncated': true,
      'contribution.impact.unparsedPaths': 1,
      'contribution.impact.unparsedCount': 1,
      'contribution.impact.unparsedTruncated': false,
    });
    expect(entries[1]?.attributes).toMatchObject({
      'contribution.tool': 'code_review_evidence',
      'contribution.changeSet.changes': 1,
      'contribution.evidence.targets': 1,
      'contribution.evidence.truncated': false,
      'contribution.evidence.missingPaths': 1,
      'contribution.evidence.missingTruncated': true,
      'contribution.evidence.callsUnrecordedPaths': 2,
      'contribution.evidence.callsUnrecordedTruncated': true,
    });
    expect(entries[2]?.attributes).toMatchObject({
      'contribution.tool': 'context_broker_select_evidence',
      'contribution.selected': 1,
      'contribution.omitted': 2,
      'contribution.contextUnitsUsed': 15,
      'contribution.budget': 20,
      'contribution.overBudget': false,
    });
    expect(entries[3]?.attributes).toMatchObject({
      'contribution.tool': 'context_broker_fresh_evidence',
      'contribution.freshEvidenceRefs': 1,
      'contribution.staleEvidenceRefIds': 1,
    });
  });

  it('counts code_query heritage and wrapped context_broker_lineage arrays', () => {
    const traceProjection = projection();
    const record = (toolName: string, result: unknown): void => {
      recordContributionTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID },
        callId: `${toolName}-call`,
        isError: false,
        resultCode: 'SUCCESS',
        result,
      });
    };
    record('code_query', { heritage: [{ id: 'a' }, { id: 'b' }] });
    record('context_broker_lineage', { value: [{ refId: 'ev-1' }, { refId: 'ev-2' }, { refId: 'ev-3' }] });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'contribution.tool': 'code_query',
      'contribution.heritage': 2,
    });
    expect(entries[1]?.attributes).toMatchObject({
      'contribution.tool': 'context_broker_lineage',
      'contribution.valueEntries': 3,
    });
  });

  it('records unique span ids that OTLP export does not skip', () => {
    const traceProjection = projection();
    recordContributionTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'span-id-contribution',
      isError: false,
      resultCode: 'SUCCESS',
      result: { matches: [] },
    });
    recordRuntimeObservation({
      projection: traceProjection,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'span-id-runtime',
      isError: false,
      resultCode: 'SUCCESS',
      result: { entries: [] },
    });
    const entries = traceProjection.snapshot();
    expect(entries).toHaveLength(2);
    const spanIds = entries.map((entry) => entry.context.spanId);
    for (const spanId of spanIds) {
      expect(spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(spanId).not.toBe('0'.repeat(16));
    }
    expect(new Set(spanIds).size).toBe(2);
    const batch = formatOtlpBatch(entries);
    expect(batch.skippedCount).toBe(0);
    expect(batch.payload.resourceSpans[0]?.scopeSpans[0]?.spans.map((span) => span.spanId)).toEqual(spanIds);
  });

  it('ignores a traceparent parent span from a different trace id', () => {
    const traceProjection = projection();
    const mismatchedTraceParent = `00-${'1'.repeat(32)}-${PARENT_SPAN_ID}-01`;
    recordContributionTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID, traceParent: mismatchedTraceParent },
      callId: 'mismatch-call',
      isError: false,
      resultCode: 'SUCCESS',
      result: { matches: [] },
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.context).not.toHaveProperty('parentSpanId');
  });

  it('forwards traceProjection from createMcpServer to production tool invocations', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'server-trace-test', clientName: 'server-trace-test' };
    const services = {
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          return ok({ matches: [{ path: 'src/a.ts' }], totalMatches: 1, truncated: false });
        },
      },
    } as unknown as McpApplicationServices;
    const server = createMcpServer({
      services,
      actor,
      traceProjection,
      requestScope: { sessionId: 'server-trace-session', transport: 'stdio' },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'trace-contribution-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_search',
        arguments: { workspaceId: WORKSPACE_ID, query: 'needle' },
        _meta: { traceparent: TRACE_PARENT },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    expect(entries[1]).toMatchObject({
      context: { traceId: TRACE_ID, parentSpanId: PARENT_SPAN_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'contribution.kind': 'rag',
        'contribution.tool': 'rag_code_search',
        'contribution.matches': 1,
        'contribution.totalMatches': 1,
        'contribution.truncated': false,
      },
    });
    expect(entries[2]).toMatchObject({
      context: { traceId: TRACE_ID, parentSpanId: PARENT_SPAN_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'rag.observation': 'tool_operation',
        'rag.tool': 'rag_code_search',
        'rag.operation': 'code_search',
      },
    });
    expect(entries[3]).toMatchObject({
      context: { traceId: TRACE_ID, parentSpanId: PARENT_SPAN_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'invocation.observation': 'tool_call',
        'invocation.tool': 'rag_code_search',
        'invocation.status': 'success',
      },
    });
  });

  it('forwards a bounded traceparent from mcp_call into the child MCP request metadata', async () => {
    const childCall = vi.fn(async () => ok({ content: [] }));
    const registry = new ToolRegistry({
      extensions: { callMcpTool: childCall } as unknown as McpApplicationServices['extensions'],
    }, { clientId: 'mcp-call-trace-test', clientName: 'mcp-call-trace-test' }, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
    });

    await expect(registry.invoke('mcp_call', {
      server: 'child',
      tool: 'echo',
      arguments: { value: 'ok' },
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).resolves.not.toMatchObject({ isError: true });
    expect(childCall.mock.calls[0]?.[3]).toEqual({ traceparent: TRACE_PARENT });

    await expect(registry.invoke('mcp_call', {
      server: 'child',
      tool: 'echo',
      arguments: {},
    }, { traceId: TRACE_ID, traceParent: 'malformed-secret' })).resolves.not.toMatchObject({ isError: true });
    const derived = childCall.mock.calls[1]?.[3] as { readonly traceparent?: string } | undefined;
    expect(derived?.traceparent).toMatch(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
    expect(JSON.stringify(childCall.mock.calls)).not.toContain('malformed-secret');
  });

  it('generates one valid local trace root for a server invocation without trace headers', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'server-local-trace-test', clientName: 'server-local-trace-test' };
    const services = {
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          return ok({ matches: [{ path: 'src/local.ts', content: 'RAW_LOCAL_SOURCE_SHOULD_NOT_LEAK' }], totalMatches: 1, truncated: false });
        },
      },
    } as unknown as McpApplicationServices;
    const server = createMcpServer({
      services,
      actor,
      traceProjection,
      requestScope: { sessionId: 'server-local-trace-session', transport: 'stdio' },
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'local-trace-root-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: 'rag_code_search',
        arguments: { workspaceId: WORKSPACE_ID, query: 'needle' },
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
    const entries = traceProjection.snapshot();
    expect(entries).toHaveLength(4);
    const generatedTraceId = entries[0]?.context.traceId;
    expect(generatedTraceId).toMatch(/^[0-9a-f]{32}$/);
    expect(generatedTraceId).not.toBe('0'.repeat(32));
    expect(entries).toEqual([
      expect.objectContaining({
        context: expect.objectContaining({ traceId: generatedTraceId, workspaceId: WORKSPACE_ID }),
        attributes: expect.objectContaining({
          'policy.observation': 'permission_decision',
          'policy.tool': 'rag_code_search',
        }),
      }),
      expect.objectContaining({
        context: expect.objectContaining({ traceId: generatedTraceId, workspaceId: WORKSPACE_ID }),
        attributes: expect.objectContaining({
          'contribution.kind': 'rag',
          'contribution.tool': 'rag_code_search',
          'contribution.matches': 1,
        }),
      }),
      expect.objectContaining({
        context: expect.objectContaining({ traceId: generatedTraceId, workspaceId: WORKSPACE_ID }),
        attributes: expect.objectContaining({
          'rag.observation': 'tool_operation',
          'rag.tool': 'rag_code_search',
          'rag.operation': 'code_search',
        }),
      }),
      expect.objectContaining({
        context: expect.objectContaining({ traceId: generatedTraceId, workspaceId: WORKSPACE_ID }),
        attributes: expect.objectContaining({
          'invocation.observation': 'tool_call',
          'invocation.tool': 'rag_code_search',
          'invocation.status': 'success',
        }),
      }),
    ]);
    expect(JSON.stringify(entries)).not.toContain('RAW_LOCAL_SOURCE_SHOULD_NOT_LEAK');
    expect(JSON.stringify(entries)).not.toContain('needle');
  });

  it('propagates a generated local trace root into tool_batch child invocations', async () => {
    const traceProjection = projection();
    const registry = new ToolRegistry({
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          return ok({ matches: [{ path: 'src/child.ts' }], totalMatches: 1, truncated: false });
        },
      },
    } as unknown as McpApplicationServices, { clientId: 'batch-local-trace-test', clientName: 'batch-local-trace-test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      traceProjection,
    });
    const response = await registry.invoke('tool_batch', {
      calls: [{
        id: 'child-rag',
        tool: 'rag_code_search',
        arguments: { workspaceId: WORKSPACE_ID, query: 'needle' },
      }],
    });
    expect(response.isError).not.toBe(true);
    const entries = traceProjection.snapshot();
    expect(entries).toHaveLength(7);
    const generatedTraceId = entries[0]?.context.traceId;
    expect(generatedTraceId).toMatch(/^[0-9a-f]{32}$/);
    expect(generatedTraceId).not.toBe('0'.repeat(32));
    for (const entry of entries) {
      expect(entry.context.traceId).toBe(generatedTraceId);
    }
    expect(entries.map((entry) => entry.attributes?.['invocation.tool'] ?? entry.attributes?.['contribution.tool'] ?? entry.attributes?.['policy.tool'] ?? entry.attributes?.['dispatch.tool'])).toEqual([
      'tool_batch',
      'rag_code_search',
      'rag_code_search',
      undefined,
      'rag_code_search',
      'tool_batch',
      'tool_batch',
    ]);
  });
});

describe('heavy-job queue runtime observation trace correlation (#136)', () => {
  function queueRegistry(projectionValue: TraceProjection): ToolRegistry {
    return new ToolRegistry({
      heavyJobQueue: {
        depth: () => 2,
        listLive: () => [
          {
            operationId: 'pre-edit:secret-operation-id',
            workspaceId: WORKSPACE_ID,
            jobKind: 'pre_edit_demand',
            resourceClass: 'context_scan',
            cost: 3,
            blocking: true,
            requestedAt: '2026-12-24T23:00:00.000Z',
            state: 'queued',
            position: 2,
            attempt: 1,
            heartbeatAt: '2026-12-24T23:00:00.000Z',
            traceId: ENTRY_TRACE_ID,
          },
          {
            operationId: 'rag:running-operation-id',
            workspaceId: WORKSPACE_ID,
            jobKind: 'rag_index',
            resourceClass: 'rag_indexing',
            cost: 8,
            blocking: false,
            requestedAt: '2026-12-24T22:59:00.000Z',
            state: 'running',
            position: 0,
            attempt: 1,
            startedAt: '2026-12-24T23:00:05.000Z',
            heartbeatAt: '2026-12-24T23:00:10.000Z',
            ownerId: 'secret-owner-id',
          },
        ],
      },
    } as unknown as McpApplicationServices, { clientId: 'client-1', clientName: 'test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      traceProjection: projectionValue,
    });
  }

  it('records bounded queue and entry metrics without raw identifiers', async () => {
    const traceProjection = projection();
    const response = await queueRegistry(traceProjection).invoke('heavy_job_queue_status', {
      workspaceId: WORKSPACE_ID,
    }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    });
    expect(response.isError).not.toBe(true);

    const summary = traceProjection.byTraceId(TRACE_ID);
    expect(summary).toHaveLength(3);
    expect(summary[1]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'runtime.observation': 'heavy_job_queue_status',
        'runtime.tool': 'heavy_job_queue_status',
        'runtime.status': 'ok',
        'runtime.queueDepth': 2,
        'runtime.live': 2,
        'runtime.queued': 1,
        'runtime.running': 1,
        'runtime.truncated': false,
        'runtime.entries': 2,
        'runtime.observedEntries': 2,
      },
    });
    expect(summary[2]).toMatchObject({
      context: { traceId: TRACE_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'invocation.observation': 'tool_call',
        'invocation.tool': 'heavy_job_queue_status',
        'invocation.status': 'success',
      },
    });
    const entry = traceProjection.byTraceId(ENTRY_TRACE_ID);
    expect(entry).toHaveLength(1);
    expect(entry[0]).toMatchObject({
      context: { traceId: ENTRY_TRACE_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'runtime.observation': 'heavy_job_queue_entry',
        'runtime.jobState': 'queued',
        'runtime.position': 2,
        'runtime.attempt': 1,
        'runtime.cost': 3,
        'runtime.blocking': true,
      },
    });
    const serialized = JSON.stringify([...summary, ...entry]);
    expect(serialized).not.toContain('secret-operation-id');
    expect(serialized).not.toContain('secret-owner-id');
    expect(serialized).not.toContain('running-operation-id');
  });

  it('records bounded generic tool invocation observations including early failures', async () => {
    const actor: FileActor = { clientId: 'generic-trace-test', clientName: 'generic-trace-test' };
    const traceProjection = projection();
    const registry = new ToolRegistry({} as McpApplicationServices, actor, { traceProjection });
    const response = await registry.invoke('unknown_trace_tool', { path: 'secret/input/path' }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    });
    expect(response.isError).toBe(true);
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        toolCallId: expect.any(String),
      },
      attributes: {
        'invocation.observation': 'tool_call',
        'invocation.tool': 'unknown_trace_tool',
        'invocation.status': 'error',
        'invocation.resultCode': 'INVALID_INPUT',
      },
    });
    expect(entries[0]?.attributes?.['invocation.durationMs']).toEqual(expect.any(Number));
    expect(JSON.stringify(entries)).not.toContain('secret/input/path');
    expect(JSON.stringify(entries)).not.toContain('Unknown MCP tool');
  });

  it('bounds result codes to safe enum-like tokens in trace attributes', () => {
    const traceProjection = projection();
    const rawCode = '/home/person/secret token=abc\n';
    recordInvocationTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'raw-code-invocation',
      outcome: 'error',
      resultCode: rawCode,
      durationMs: 1,
    });
    recordContributionTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'raw-code-contribution',
      isError: true,
      resultCode: rawCode,
      result: {},
    });
    recordRuntimeObservation({
      projection: traceProjection,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'raw-code-runtime',
      isError: true,
      resultCode: rawCode,
      result: { queueDepth: 1 },
    });
    recordInvocationTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'trimmed-code-invocation',
      outcome: 'error',
      resultCode: '  CONFLICT  ',
      durationMs: 1,
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    expect(entries[0]?.attributes?.['invocation.resultCode']).toBe('unknown');
    expect(entries[1]?.attributes?.['contribution.resultCode']).toBe('unknown');
    expect(entries[2]?.attributes?.['runtime.resultCode']).toBe('unknown');
    expect(entries[3]?.attributes?.['invocation.resultCode']).toBe('CONFLICT');
    expect(JSON.stringify(entries)).not.toContain('home/person');
    expect(JSON.stringify(entries)).not.toContain('token=abc');
  });

  it('records unsafe tool names as unknown in invocation traces', () => {
    const traceProjection = projection();
    recordInvocationTrace({
      projection: traceProjection,
      toolName: 'unsafe tool name\nwith text',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-call',
      outcome: 'success',
      resultCode: 'SUCCESS',
      durationMs: 1,
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attributes).toMatchObject({
      'invocation.observation': 'tool_call',
      'invocation.tool': 'unknown',
    });
    expect(JSON.stringify(entries)).not.toContain('unsafe tool name');
  });

  it('carries the fence-admitted goal generation on contribution and invocation trace observations', async () => {
    const actor: FileActor = { clientId: 'goal-trace-test', clientName: 'goal-trace-test' };
    const traceProjection = projection();
    const inspectWorkspaceFence = vi.fn().mockResolvedValue(ok({ goalId: 'goal-1', leaseGeneration: 2 }));
    const begin = vi.fn().mockResolvedValue(ok({ goalId: 'goal-1', leaseGeneration: 2 }));
    const registry = new ToolRegistry({
      goalMutationFence: {
        inspectWorkspaceFence,
        begin,
        heartbeat: vi.fn().mockResolvedValue(undefined),
        end: vi.fn().mockResolvedValue(undefined),
      },
      thaiRag: { call: vi.fn().mockResolvedValue(ok({ job_id: 'idx-provider-1', status: 'running' })) },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });

    const response = await registry.invoke('rag_code_index', {
      workspaceId: WORKSPACE_ID,
      background: true,
      userConfirmed: true,
      // The caller's claim is not the record: the fence admitted generation 2.
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7 },
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });

    expect(response.isError).not.toBe(true);
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    const ragOperationEntry = entries.find((entry) => entry.attributes?.['rag.observation'] === 'tool_operation');
    expect(ragOperationEntry?.attributes).toMatchObject({
      'rag.operation': 'code_index',
      'rag.outcome': 'ok',
      'rag.status': 'running',
    });
    expect(JSON.stringify(ragOperationEntry)).not.toContain('idx-provider-1');
    expect(entries.find((entry) => entry.attributes?.['contribution.kind'] === 'rag')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 2,
    });
    expect(entries.find((entry) => entry.attributes?.['invocation.observation'] === 'tool_call')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 2,
    });
    expect(JSON.stringify(entries)).not.toContain('current-token');
    expect(JSON.stringify(entries)).not.toContain('"executionGeneration":7');
  });

  it('omits malformed goal fields and bounds goal ids in contribution and invocation traces', () => {
    const traceProjection = projection();
    recordContributionTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'goal-bounds-contribution',
      workspaceId: WORKSPACE_ID,
      goalId: `  ${'g'.repeat(300)}  `,
      executionGeneration: 5,
      isError: false,
      resultCode: 'SUCCESS',
      result: { matches: [], totalMatches: 0, truncated: false },
    });
    recordInvocationTrace({
      projection: traceProjection,
      toolName: 'read_file',
      traceContext: { traceId: TRACE_ID },
      callId: 'goal-bounds-invocation',
      goalId: 'goal-1',
      executionGeneration: 1.5,
      outcome: 'success',
      resultCode: 'SUCCESS',
      durationMs: 1,
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'g'.repeat(256),
      executionGeneration: 5,
      toolCallId: 'goal-bounds-contribution',
    });
    expect(entries[1]?.context).toMatchObject({ goalId: 'goal-1', toolCallId: 'goal-bounds-invocation' });
    expect(entries[1]?.context).not.toHaveProperty('executionGeneration');
  });

  it('ignores malformed trace ids, swallows projection failures and bounds entry observations', () => {
    const malformed = projection();
    recordRuntimeObservation({
      projection: malformed,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      result: { entries: [{ traceId: 'not-a-trace-id', state: 'queued' }] },
    });
    expect(malformed.size).toBe(0);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordRuntimeObservation({
      projection: broken,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-projection',
      isError: false,
      resultCode: 'SUCCESS',
      result: { entries: [] },
    })).not.toThrow();

    const bounded = createTraceProjection({
      buffer: { capacity: 30 },
      exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const manyEntries = Array.from({ length: 25 }, (_, index) => ({
      operationId: `op-${index}`,
      traceId: (index + 1).toString(16).padStart(32, '0'),
      state: 'queued',
      position: index + 1,
    }));
    recordRuntimeObservation({
      projection: bounded,
      toolName: 'heavy_job_queue_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'many-entries',
      isError: false,
      resultCode: 'SUCCESS',
      result: { entries: manyEntries },
    });
    expect(bounded.byTraceId(TRACE_ID)[0]?.attributes).toMatchObject({
      'runtime.entries': 25,
      'runtime.observedEntries': 20,
    });
    expect(bounded.size).toBe(21);
  });
});

describe('Git operation trace observations (#136)', () => {
  it('records bounded Git result metrics without raw patch, output, or publish bindings', () => {
    const traceProjection = projection();
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordGitOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `${toolName}-call`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-1',
        executionGeneration: 3,
        isError,
        resultCode,
        durationMs: 12,
        result,
      });
    };
    record('git', {
      exitCode: 2,
      stdout: 'RAW_STDOUT_SHOULD_NOT_LEAK',
      stderr: 'RAW_STDERR_SHOULD_NOT_LEAK',
    });
    record('git_diff', { patch: 'RAW_PATCH_SHOULD_NOT_LEAK', truncated: true });
    record('git_publish_preflight', {
      remote: 'secret-remote',
      branch: 'secret-branch',
      head: 'a'.repeat(40),
      defaultBranches: ['main', 'master'],
      protectedBranch: false,
      targets: ['https://secret.example/repo'],
      remoteBranchSha: 'b'.repeat(40),
      runtime: { ready: true },
      approval: 'pending',
    });
    record('git_publish', {
      remote: 'secret-remote',
      branch: 'secret-branch',
      sha: 'a'.repeat(40),
      targets: ['file'],
      approvalId: 'secret-approval-id',
    });
    record('git_status', { entries: [] }, true, 'CONFLICT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 3,
      toolCallId: 'git-call',
    });
    expect(entries[0]?.attributes).toMatchObject({
      'git.observation': 'tool_operation',
      'git.tool': 'git',
      'git.status': 'ok',
      'git.exitCode': 2,
      'git.durationMs': 12,
    });
    expect(entries[1]?.attributes).toMatchObject({
      'git.tool': 'git_diff',
      'git.truncated': true,
    });
    expect(entries[2]?.attributes).toMatchObject({
      'git.tool': 'git_publish_preflight',
      'git.protectedBranch': false,
      'git.runtimeReady': true,
      'git.approvalState': 'pending',
      'git.defaultBranches': 2,
      'git.targets': 1,
      'git.remoteBranchPresent': true,
    });
    expect(entries[3]?.attributes).toMatchObject({
      'git.tool': 'git_publish',
      'git.targets': 1,
    });
    expect(entries[4]?.attributes).toMatchObject({
      'git.tool': 'git_status',
      'git.status': 'error',
      'git.resultCode': 'CONFLICT',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_STDOUT_SHOULD_NOT_LEAK',
      'RAW_STDERR_SHOULD_NOT_LEAK',
      'RAW_PATCH_SHOULD_NOT_LEAK',
      'secret-remote',
      'secret-branch',
      'secret-approval-id',
      'https://secret.example',
      'a'.repeat(40),
      'b'.repeat(40),
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed trace ids, non-Git tools and projection failures', () => {
    const malformed = projection();
    recordGitOperationTrace({
      projection: malformed,
      toolName: 'git_diff',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { truncated: false },
    });
    recordGitOperationTrace({
      projection: malformed,
      toolName: 'read_file',
      traceContext: { traceId: TRACE_ID },
      callId: 'other',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(malformed.size).toBe(0);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordGitOperationTrace({
      projection: broken,
      toolName: 'git_publish_preflight',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { targets: ['secret'], approval: 'pending' },
    })).not.toThrow();
  });

  it('records Git operations through the tool registry without raw outputs', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'git-trace-test', clientName: 'git-trace-test' };
    const registry = new ToolRegistry({
      git: {
        async diff() {
          return ok({ patch: 'RAW_DIFF_PATCH_SHOULD_NOT_LEAK', truncated: true });
        },
        async publishPreflight() {
          return ok({
            remote: 'secret-remote',
            branch: 'secret-branch',
            head: 'c'.repeat(40),
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['https://secret.example'],
            runtime: { ready: true },
            approval: 'missing',
          });
        },
        async status() {
          return err(appError('CONFLICT', 'secret path /home/alpha/secret', true));
        },
      },
    } as unknown as McpApplicationServices, actor, { traceProjection });

    const diff = await registry.invoke('git_diff', { workspaceId: WORKSPACE_ID }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    });
    expect(diff.isError).not.toBe(true);
    const preflight = await registry.invoke('git_publish_preflight', {
      workspaceId: WORKSPACE_ID,
      remote: 'origin',
      branch: 'goal/publish',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(preflight.isError).not.toBe(true);
    const failedTraceId = '6cf92f3577b34da6a3ce929d0e0e4737';
    const failed = await registry.invoke('git_status', { workspaceId: WORKSPACE_ID }, {
      traceId: failedTraceId,
      traceParent: `00-${failedTraceId}-${PARENT_SPAN_ID}-01`,
    });
    expect(failed.isError).toBe(true);

    const diffEntries = traceProjection.byTraceId(TRACE_ID);
    expect(diffEntries.find((entry) => entry.attributes?.['git.tool'] === 'git_diff')?.attributes).toMatchObject({
      'git.observation': 'tool_operation',
      'git.status': 'ok',
      'git.truncated': true,
    });
    expect(diffEntries.find((entry) => entry.attributes?.['git.tool'] === 'git_publish_preflight')?.attributes).toMatchObject({
      'git.observation': 'tool_operation',
      'git.protectedBranch': false,
      'git.runtimeReady': true,
      'git.approvalState': 'missing',
      'git.defaultBranches': 1,
      'git.targets': 1,
    });
    const failedEntries = traceProjection.byTraceId(failedTraceId);
    expect(failedEntries.find((entry) => entry.attributes?.['git.tool'] === 'git_status')?.attributes).toMatchObject({
      'git.observation': 'tool_operation',
      'git.status': 'error',
    });
    const serialized = JSON.stringify([...diffEntries, ...failedEntries]);
    for (const raw of [
      'RAW_DIFF_PATCH_SHOULD_NOT_LEAK',
      'RAW_PATCH_SHOULD_NOT_LEAK',
      'secret-remote',
      'secret-branch',
      'secret path',
      'https://secret.example',
      'c'.repeat(40),
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('goal operation trace observations (#136)', () => {
  it('records bounded goal lifecycle metrics without raw goal text or secrets', () => {
    const traceProjection = projection();
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordGoalOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `${toolName}-call`,
        workspaceId: WORKSPACE_ID,
        goalId: toolName === 'run_goal' ? undefined : 'admitted-goal',
        executionGeneration: toolName === 'run_goal' ? undefined : 2,
        isError,
        resultCode,
        durationMs: 9,
        result,
      });
    };
    record('run_goal', {
      goalId: 'goal-1',
      executionId: 'exec-1',
      executionGeneration: 4,
      status: 'active',
      acquired: true,
      admissionRequired: false,
      leaseToken: 'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
      objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      plan: { steps: [{}, {}] },
      completedSteps: [{}],
      pendingSteps: [{}, {}],
      blockers: ['RAW_BLOCKER_SHOULD_NOT_LEAK'],
      activeTaskIds: ['secret-task-id'],
      trackedTasks: [{ taskId: 'secret-tracked-id' }],
      nextAction: 'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
    });
    record('finish_goal', {
      goalId: 'goal-1',
      status: 'active',
      completionState: 'pending_native_cleanup',
      cancelledApprovalIds: ['secret-approval-id'],
      planStepCount: 2,
      completedStepCount: 2,
      pendingStepCount: 0,
      blockerCount: 1,
      activeTaskIdCount: 1,
      trackedTaskCount: 2,
      summary: 'RAW_SUMMARY_SHOULD_NOT_LEAK',
    });
    record('cancel_goal', {
      goalId: 'goal-1',
      status: 'cancelled',
      allTasksStopped: false,
      allRequestsStopped: true,
      taskCancellations: [{}, {}],
      cancelledApprovalIds: ['secret-approval-id'],
      requestCancellation: { remaining: 3 },
    });
    record('reconcile_goals', { apply: true, reason: 'superseded', results: [{}, {}] });
    record('reconcile_goal_worktrees', {
      entries: [{ worktreePath: '/secret/worktree' }],
      removalBlockedCount: 1,
    });
    record('list_goals', { goalCount: 2, goals: [{ objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK' }] });
    record('retry_goal_workspace_admission', {
      outcome: 'admitted',
      admissionRequired: false,
      leaseToken: 'RAW_RETRY_LEASE_SHOULD_NOT_LEAK',
    });
    record('rebase_goal_workspace', {
      outcome: 'recovery_required',
      objective: 'RAW_REBASE_OBJECTIVE_SHOULD_NOT_LEAK',
    });
    record('checkpoint_goal', { goalId: 'goal-1', status: 'active' }, true, 'CONFLICT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(9);
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 4,
      toolCallId: 'run_goal-call',
    });
    expect(entries[0]?.attributes).toMatchObject({
      'goal.observation': 'tool_operation',
      'goal.tool': 'run_goal',
      'goal.outcome': 'ok',
      'goal.durationMs': 9,
      'goal.acquired': true,
      'goal.admissionRequired': false,
      'goal.state': 'active',
      'goal.planSteps': 2,
      'goal.completedSteps': 1,
      'goal.pendingSteps': 2,
      'goal.blockers': 1,
      'goal.activeTasks': 1,
      'goal.trackedTasks': 1,
    });
    expect(entries[1]?.attributes).toMatchObject({
      'goal.tool': 'finish_goal',
      'goal.state': 'active',
      'goal.completionState': 'pending_native_cleanup',
      'goal.cancelledApprovals': 1,
      'goal.planSteps': 2,
      'goal.completedSteps': 2,
      'goal.pendingSteps': 0,
      'goal.blockers': 1,
      'goal.activeTasks': 1,
      'goal.trackedTasks': 2,
    });
    expect(entries[2]?.attributes).toMatchObject({
      'goal.tool': 'cancel_goal',
      'goal.state': 'cancelled',
      'goal.allTasksStopped': false,
      'goal.allRequestsStopped': true,
      'goal.taskCancellations': 2,
      'goal.cancelledApprovals': 1,
      'goal.requestsRemaining': 3,
    });
    expect(entries[3]?.attributes).toMatchObject({
      'goal.tool': 'reconcile_goals',
      'goal.apply': true,
      'goal.reconcileReason': 'superseded',
      'goal.results': 2,
    });
    expect(entries[4]?.attributes).toMatchObject({
      'goal.tool': 'reconcile_goal_worktrees',
      'goal.worktrees': 1,
      'goal.removalBlocked': 1,
    });
    expect(entries[5]?.attributes).toMatchObject({
      'goal.tool': 'list_goals',
      'goal.count': 2,
    });
    expect(entries[6]?.attributes).toMatchObject({
      'goal.tool': 'retry_goal_workspace_admission',
      'goal.admissionOutcome': 'admitted',
      'goal.admissionRequired': false,
    });
    expect(entries[7]?.attributes).toMatchObject({
      'goal.tool': 'rebase_goal_workspace',
      'goal.rebaseOutcome': 'recovery_required',
    });
    expect(entries[8]?.attributes).toMatchObject({
      'goal.tool': 'checkpoint_goal',
      'goal.outcome': 'error',
      'goal.resultCode': 'CONFLICT',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
      'RAW_RETRY_LEASE_SHOULD_NOT_LEAK',
      'RAW_REBASE_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_BLOCKER_SHOULD_NOT_LEAK',
      'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
      'RAW_SUMMARY_SHOULD_NOT_LEAK',
      'secret-task-id',
      'secret-tracked-id',
      'secret-approval-id',
      '/secret/worktree',
      'exec-1',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed trace ids, non-goal tools and projection failures', () => {
    const malformed = projection();
    recordGoalOperationTrace({
      projection: malformed,
      toolName: 'run_goal',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { goalId: 'goal-1' },
    });
    recordGoalOperationTrace({
      projection: malformed,
      toolName: 'git_diff',
      traceContext: { traceId: TRACE_ID },
      callId: 'other',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { goalId: 'goal-1' },
    });
    expect(malformed.size).toBe(0);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordGoalOperationTrace({
      projection: broken,
      toolName: 'checkpoint_goal',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { goalId: 'goal-1', status: 'active' },
    })).not.toThrow();
  });

  it('records goal tool operations through the tool registry without raw goal content', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'goal-trace-test', clientName: 'goal-trace-test' };
    const registry = new ToolRegistry({
      goals: {
        async runGoal() {
          return ok({
            goalId: 'goal-1',
            goalKey: 'stable-key',
            status: 'active',
            acquired: true,
            admissionRequired: false,
            leaseToken: 'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
            leaseExpiresAt: '2026-08-26T00:10:00.000Z',
            currentPhase: 'RAW_PHASE_SHOULD_NOT_LEAK',
            plan: { steps: [{}] },
            completedSteps: [],
            pendingSteps: [{}],
            nextAction: 'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
            blockers: [],
            activeTaskIds: [],
            trackedTasks: [],
            objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
          });
        },
        async listGoals() {
          return err(appError('CONFLICT', 'secret goal path /home/alpha/secret', true));
        },
      },
    } as unknown as McpApplicationServices, actor, { traceProjection });

    const run = await registry.invoke('run_goal', {
      workspaceId: WORKSPACE_ID,
      goalKey: 'stable-key',
      objective: 'RAW_INPUT_OBJECTIVE_SHOULD_NOT_LEAK',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(run.isError).not.toBe(true);
    const failedTraceId = '7cf92f3577b34da6a3ce929d0e0e4737';
    const failed = await registry.invoke('list_goals', {}, {
      traceId: failedTraceId,
      traceParent: `00-${failedTraceId}-${PARENT_SPAN_ID}-01`,
    });
    expect(failed.isError).toBe(true);

    const runEntries = traceProjection.byTraceId(TRACE_ID);
    expect(runEntries.find((entry) => entry.attributes?.['goal.tool'] === 'run_goal')?.attributes).toMatchObject({
      'goal.observation': 'tool_operation',
      'goal.outcome': 'ok',
      'goal.acquired': true,
      'goal.state': 'active',
      'goal.planSteps': 1,
      'goal.pendingSteps': 1,
    });
    const failedEntries = traceProjection.byTraceId(failedTraceId);
    expect(failedEntries.find((entry) => entry.attributes?.['goal.tool'] === 'list_goals')?.attributes).toMatchObject({
      'goal.observation': 'tool_operation',
      'goal.outcome': 'error',
      'goal.resultCode': 'CONFLICT',
    });
    const serialized = JSON.stringify([...runEntries, ...failedEntries]);
    for (const raw of [
      'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
      'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_INPUT_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_PHASE_SHOULD_NOT_LEAK',
      'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
      'secret goal path',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('policy and approval trace correlation (#136)', () => {
  it('records allowlisted policy decisions and bounds unknown enum values and unsafe tool names', () => {
    const traceProjection = projection();
    recordPolicyDecisionTrace({
      projection: traceProjection,
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'policy-direct-call',
      workspaceId: WORKSPACE_ID,
      toolName: 'unsafe tool name\nwith secret',
      profile: 'custom-secret-profile',
      mutationKind: 'delete',
      permissionLevel: 'EXECUTE',
      permissionDecision: 'ASK',
      destructive: true,
      governedApprovalRequired: true,
      fullBypass: false,
      scopedAutoApproval: false,
    });
    recordApprovalTrace({
      projection: traceProjection,
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'policy-direct-call',
      workspaceId: WORKSPACE_ID,
      observation: 'spend',
      outcome: 'refused',
      toolName: 'unsafe tool name\nwith secret',
      batch: true,
      category: 'RAW_UNKNOWN_CATEGORY',
      targetStateRequired: true,
      refusalReason: 'UNKNOWN_REFUSAL_TEXT',
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'policy.observation': 'permission_decision',
      'policy.tool': 'unknown',
      'policy.profile': 'unknown',
      'policy.mutationKind': 'delete',
      'policy.permissionLevel': 'EXECUTE',
      'policy.decision': 'ASK',
      'policy.destructive': true,
      'policy.approvalRequired': true,
      'policy.fullBypass': false,
      'policy.scopedAutoApproval': false,
    });
    expect(entries[1]?.attributes).toEqual({
      'approval.observation': 'spend',
      'approval.outcome': 'refused',
      'approval.tool': 'unknown',
      'approval.batch': true,
      'approval.targetStateRequired': true,
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('unsafe tool name');
    expect(serialized).not.toContain('custom-secret-profile');
    expect(serialized).not.toContain('RAW_UNKNOWN_CATEGORY');
    expect(serialized).not.toContain('UNKNOWN_REFUSAL_TEXT');

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordPolicyDecisionTrace({
      projection: broken,
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-policy-call',
      toolName: 'read_file',
      profile: 'safe',
      mutationKind: 'read',
      permissionLevel: 'READ',
      permissionDecision: 'ALLOW',
      destructive: false,
      governedApprovalRequired: false,
      fullBypass: false,
      scopedAutoApproval: false,
    })).not.toThrow();
    expect(() => recordApprovalTrace({
      projection: broken,
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-approval-call',
      observation: 'request',
      outcome: 'created',
      toolName: 'write_file',
    })).not.toThrow();
  });

  it('records governed approval creation without leaking approval id, target path, or content', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-trace-approval-'));
    try {
      const traceProjection = projection();
      const createdInputs: CreateApprovalRequestInput[] = [];
      const creationPort: ApprovalRequestCreationPort = {
        async requestApproval(input): Promise<CreatedApprovalRequest> {
          createdInputs.push(input);
          return { approvalId: 'ap-secret-approval-id', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      };
      const actor: FileActor = { clientId: 'policy-trace-test', clientName: 'policy-trace-test' };
      const registry = new ToolRegistry({
        file: {
          async writeFile(): Promise<ReturnType<typeof ok>> { return ok({ path: 'secret-target.ts' }); },
        } as unknown as McpApplicationServices['file'],
      }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.safe,
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath }),
        approvalRequestCreationPort: creationPort,
        traceProjection,
      });

      const targetPath = path.join(rootPath, 'approval-target.ts');
      const pending = await registry.invoke('write_file', {
        workspaceId: WORKSPACE_ID,
        path: targetPath,
        content: 'RAW_APPROVAL_CONTENT_SHOULD_NOT_LEAK',
      }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });

      expect(pending.isError).toBe(true);
      expect(pending.structuredContent).toMatchObject({ error: { code: 'PERMISSION_REQUIRED' } });
      expect(createdInputs).toHaveLength(1);
      const entries = traceProjection.byTraceId(TRACE_ID);
      expect(entries).toHaveLength(3);
      expect(entries[0]).toMatchObject({
        context: { traceId: TRACE_ID, parentSpanId: PARENT_SPAN_ID, workspaceId: WORKSPACE_ID },
        attributes: {
          'policy.observation': 'permission_decision',
          'policy.tool': 'write_file',
          'policy.profile': 'safe',
          'policy.mutationKind': 'bounded_write',
          'policy.permissionLevel': 'WRITE',
          'policy.decision': 'ASK',
          'policy.destructive': false,
          'policy.approvalRequired': true,
          'policy.fullBypass': false,
          'policy.scopedAutoApproval': false,
        },
      });
      expect(entries[1]).toMatchObject({
        context: { traceId: TRACE_ID, parentSpanId: PARENT_SPAN_ID, workspaceId: WORKSPACE_ID },
        attributes: {
          'approval.observation': 'request',
          'approval.outcome': 'created',
          'approval.tool': 'write_file',
          'approval.batch': false,
          'approval.category': 'BOUNDED_MUTATION',
          'approval.targetStateRequired': true,
        },
      });
      expect(entries[2]).toMatchObject({
        attributes: {
          'invocation.observation': 'tool_call',
          'invocation.tool': 'write_file',
          'invocation.status': 'error',
          'invocation.resultCode': 'PERMISSION_REQUIRED',
        },
      });
      const serialized = JSON.stringify(entries);
      expect(serialized).not.toContain('ap-secret-approval-id');
      expect(serialized).not.toContain('approval-target.ts');
      expect(serialized).not.toContain('RAW_APPROVAL_CONTENT_SHOULD_NOT_LEAK');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('records governed batch approval creation without leaking manifest inputs', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-trace-batch-'));
    try {
      const traceProjection = projection();
      const creationPort: ApprovalRequestCreationPort = {
        async requestApproval(): Promise<CreatedApprovalRequest> {
          return { approvalId: 'ap-batch-secret-id', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      };
      const actor: FileActor = { clientId: 'batch-policy-trace-test', clientName: 'batch-policy-trace-test' };
      const registry = new ToolRegistry({
        file: {
          async writeFile(): Promise<ReturnType<typeof ok>> { return ok({ path: 'batch-target.ts' }); },
        } as unknown as McpApplicationServices['file'],
      }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.safe,
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath }),
        approvalRequestCreationPort: creationPort,
        traceProjection,
      });

      const response = await registry.invoke('tool_batch', {
        calls: [{
          id: 'write-child',
          tool: 'write_file',
          arguments: {
            workspaceId: WORKSPACE_ID,
            path: path.join(rootPath, 'batch-target.ts'),
            content: 'RAW_BATCH_CONTENT_SHOULD_NOT_LEAK',
          },
        }],
      }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });

      expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
      const entries = traceProjection.byTraceId(TRACE_ID);
      expect(entries).toHaveLength(3);
      expect(entries[0]).toMatchObject({
        attributes: {
          'policy.observation': 'permission_decision',
          'policy.tool': 'tool_batch',
        },
      });
      expect(entries[1]).toMatchObject({
        attributes: {
          'approval.observation': 'request',
          'approval.outcome': 'created',
          'approval.tool': 'tool_batch',
          'approval.batch': true,
          'approval.targetStateRequired': true,
        },
      });
      expect(entries[2]).toMatchObject({
        attributes: {
          'invocation.observation': 'tool_call',
          'invocation.tool': 'tool_batch',
          'invocation.resultCode': 'PERMISSION_REQUIRED',
        },
      });
      const serialized = JSON.stringify(entries);
      expect(serialized).not.toContain('ap-batch-secret-id');
      expect(serialized).not.toContain('batch-target.ts');
      expect(serialized).not.toContain('RAW_BATCH_CONTENT_SHOULD_NOT_LEAK');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('records approval spend outcomes and refusal reasons for invokeApproved', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-trace-spend-'));
    try {
      const traceProjection = projection();
      let spendResult: ApprovalExecutionResult = { ok: true };
      const executionPort: ApprovalExecutionPort = {
        async executeApproved(): Promise<ApprovalExecutionResult> { return spendResult; },
      };
      let executions = 0;
      const actor: FileActor = { clientId: 'spend-trace-test', clientName: 'spend-trace-test' };
      const registry = new ToolRegistry({
        file: {
          async writeFile(): Promise<ReturnType<typeof ok>> {
            executions += 1;
            return ok({ path: 'secret-target.ts' });
          },
        } as unknown as McpApplicationServices['file'],
      }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.safe,
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath }),
        approvalExecutionPort: executionPort,
        traceProjection,
      });

      const input = {
        workspaceId: WORKSPACE_ID,
        path: path.join(rootPath, 'secret-target.ts'),
        content: 'RAW_SPEND_CONTENT_SHOULD_NOT_LEAK',
      };
      const approved = await registry.invokeApproved('write_file', input, 'ap-consumed-secret-id', {
        traceId: TRACE_ID,
        traceParent: TRACE_PARENT,
      });
      expect(approved.isError).not.toBe(true);
      expect(executions).toBe(1);
      const consumedEntries = traceProjection.byTraceId(TRACE_ID);
      expect(consumedEntries).toHaveLength(4);
      expect(consumedEntries[1]).toMatchObject({
        attributes: {
          'approval.observation': 'spend',
          'approval.outcome': 'consumed',
          'approval.tool': 'write_file',
          'approval.batch': false,
        },
      });

      spendResult = { ok: false, reason: 'fingerprint-mismatch' };
      const refused = await registry.invokeApproved('write_file', input, 'ap-refused-secret-id', {
        traceId: ENTRY_TRACE_ID,
      });
      expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
      expect(executions).toBe(1);
      const refusedEntries = traceProjection.byTraceId(ENTRY_TRACE_ID);
      expect(refusedEntries).toHaveLength(3);
      expect(refusedEntries[1]).toMatchObject({
        attributes: {
          'approval.observation': 'spend',
          'approval.outcome': 'refused',
          'approval.tool': 'write_file',
          'approval.batch': false,
          'approval.refusalReason': 'fingerprint-mismatch',
        },
      });

      const serialized = JSON.stringify([...consumedEntries, ...refusedEntries]);
      expect(serialized).not.toContain('ap-consumed-secret-id');
      expect(serialized).not.toContain('ap-refused-secret-id');
      expect(serialized).not.toContain('secret-target.ts');
      expect(serialized).not.toContain('RAW_SPEND_CONTENT_SHOULD_NOT_LEAK');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

describe('shell heavy admission trace observations (#136, #145)', () => {
  it('records bounded shell admission metrics without raw command or task fields', () => {
    const traceProjection = projection();
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'shell-admission-call',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 25,
      result: {
        state: 'waiting_resource',
        task_id: 'RAW_TASK_ID_SHOULD_NOT_LEAK',
        executable: 'RAW_EXECUTABLE_SHOULD_NOT_LEAK',
        admission: {
          class: 'verification_heavy',
          cost: 8,
          state: 'queued',
          position: 2,
          waitedMs: 1250,
          raw: 'RAW_ADMISSION_EXTRA_SHOULD_NOT_LEAK',
        },
      },
    });
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'shell-admission-invalid-enums',
      isError: true,
      resultCode: 'RESOURCE_PRESSURE',
      durationMs: 5,
      result: {
        admission: {
          class: 'not_a_real_class',
          cost: -1,
          state: 'not_a_real_state',
          position: 1.5,
          waitedMs: 'soon',
        },
      },
    });
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'shell-without-admission',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { state: 'running', task_id: 'ordinary-shell-task' },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
        toolCallId: 'shell-admission-call',
      },
      attributes: {
        'shell.observation': 'heavy_admission',
        'shell.tool': 'shell',
        'shell.status': 'ok',
        'shell.durationMs': 25,
        'shell.admissionClass': 'verification_heavy',
        'shell.admissionState': 'queued',
        'shell.admissionCost': 8,
        'shell.admissionPosition': 2,
        'shell.admissionWaitedMs': 1250,
      },
    });
    expect(entries[1]?.attributes).toMatchObject({
      'shell.observation': 'heavy_admission',
      'shell.status': 'error',
      'shell.resultCode': 'RESOURCE_PRESSURE',
      'shell.durationMs': 5,
    });
    expect(entries[1]?.attributes).not.toHaveProperty('shell.admissionClass');
    expect(entries[1]?.attributes).not.toHaveProperty('shell.admissionState');
    expect(entries[1]?.attributes).not.toHaveProperty('shell.admissionCost');
    expect(entries[1]?.attributes).not.toHaveProperty('shell.admissionPosition');
    expect(entries[1]?.attributes).not.toHaveProperty('shell.admissionWaitedMs');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_EXECUTABLE_SHOULD_NOT_LEAK',
      'RAW_ADMISSION_EXTRA_SHOULD_NOT_LEAK',
      'ordinary-shell-task',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed trace ids and never lets projection failures block shell admission tracing', () => {
    const malformed = projection();
    recordShellAdmissionTrace({
      projection: malformed,
      toolName: 'shell',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { admission: { class: 'rag_indexing', state: 'queued', cost: 8 } },
    });
    expect(malformed.size).toBe(0);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordShellAdmissionTrace({
      projection: broken,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-projection',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { admission: { class: 'rag_indexing', state: 'queued', cost: 8 } },
    })).not.toThrow();
  });

  it('records shell admission through the tool registry and forwards the trace id metadata', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'shell-trace-test', clientName: 'shell-trace-test' };
    const capabilityInputs: unknown[] = [];
    const registry = new ToolRegistry({
      capabilities: {
        async execute(_tool, input): Promise<ReturnType<typeof ok>> {
          capabilityInputs.push(input);
          return ok({
            state: 'waiting_resource',
            task_id: 'RAW_SHELL_TASK_SHOULD_NOT_LEAK',
            trace_id: TRACE_ID,
            admission: {
              class: 'verification_heavy',
              cost: 8,
              state: 'queued',
              position: 1,
              waitedMs: 40,
            },
          });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      approvalExecutionPort: { async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; } },
      traceProjection,
    });

    const response = await registry.invoke('shell', {
      workspaceId: WORKSPACE_ID,
      operation: 'run',
      executable: 'node',
      arguments: ['--version'],
      admission_class: 'verification_heavy',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(response.isError).not.toBe(true);
    expect(capabilityInputs).toHaveLength(1);
    expect(capabilityInputs[0]).toMatchObject({
      metadata: { 'unified-mpc.traceId.v1': TRACE_ID },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['shell.observation'] === 'heavy_admission')?.attributes).toMatchObject({
      'shell.observation': 'heavy_admission',
      'shell.tool': 'shell',
      'shell.status': 'ok',
      'shell.admissionClass': 'verification_heavy',
      'shell.admissionState': 'queued',
      'shell.admissionCost': 8,
      'shell.admissionPosition': 1,
      'shell.admissionWaitedMs': 40,
    });
    expect(JSON.stringify(entries)).not.toContain('RAW_SHELL_TASK_SHOULD_NOT_LEAK');
  });
});

describe('resource admission decision trace observations (#136)', () => {
  it('records bounded admitted and rejected decisions with snapshot scalars and goal correlation', () => {
    const traceProjection = projection();
    const admittedController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      maxOperations: 4,
      maxHeavyOperations: 1,
    });
    const admittedDecision = admittedController.tryAcquire({
      operationId: 'RAW_OPERATION_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      sessionId: 'RAW_SESSION_ID_SHOULD_NOT_LEAK',
      resourceClass: 'rag_indexing',
      cost: 8,
      traceId: TRACE_ID,
    });
    recordResourceAdmissionTrace({
      projection: traceProjection,
      toolName: 'rag_code_index',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-admitted',
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-admitted',
      executionGeneration: 2,
      queuedWaitMs: 25,
      durationMs: 12,
      decision: admittedDecision,
    });

    const rejectedController = new ResourceAdmissionController({ globalCost: 8, workspaceCost: 8, maxOperations: 4 });
    const held = rejectedController.tryAcquire({
      operationId: 'RAW_OPERATION_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      resourceClass: 'child_mcp_call',
      cost: 8,
    });
    if (!held.admitted) throw new Error('expected held admission');
    const rejectedDecision = rejectedController.tryAcquire({
      operationId: 'RAW_SECOND_OPERATION_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      sessionId: 'RAW_SESSION_ID_SHOULD_NOT_LEAK',
      resourceClass: 'child_mcp_call',
      cost: 8,
      traceId: TRACE_ID,
    });
    recordResourceAdmissionTrace({
      projection: traceProjection,
      toolName: 'mcp_call',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-rejected',
      workspaceId: WORKSPACE_ID,
      durationMs: 4,
      decision: rejectedDecision,
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-admitted',
        executionGeneration: 2,
        toolCallId: 'call-admitted',
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'rag_code_index',
        'resource.outcome': 'admitted',
        'resource.class': 'rag_indexing',
        'resource.cost': 8,
        'resource.queuedWaitMs': 25,
        'resource.durationMs': 12,
        'resource.activeCost': 8,
        'resource.activeOperations': 1,
        'resource.activeHeavyOperations': 1,
        'resource.maxHeavyOperations': 1,
        'resource.effectiveGlobalCost': 16,
        'resource.rejected': 0,
        'resource.pressureState': 'normal',
      },
    });
    expect(typeof entries[0]?.attributes?.['resource.effectiveMaxHeavyOperations']).toBe('number');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.code');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.reason');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.retryable');

    expect(entries[1]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
        toolCallId: 'call-rejected',
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'mcp_call',
        'resource.outcome': 'rejected',
        'resource.code': 'RESOURCE_PRESSURE',
        'resource.reason': 'global_cost_exhausted',
        'resource.cost': 8,
        'resource.retryable': true,
        'resource.durationMs': 4,
        'resource.activeCost': 8,
        'resource.activeOperations': 1,
        'resource.activeHeavyOperations': 0,
        'resource.maxHeavyOperations': 1,
        'resource.effectiveGlobalCost': 8,
        'resource.rejected': 1,
        'resource.pressureState': 'normal',
      },
    });
    expect(entries[1]?.attributes).not.toHaveProperty('resource.class');
    expect(entries[1]?.context).not.toHaveProperty('goalId');

    const attributesOnly = JSON.stringify(entries.map((entry) => entry.attributes));
    for (const raw of [
      'RAW_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_SECOND_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_SESSION_ID_SHOULD_NOT_LEAK',
      'goal-admitted',
      WORKSPACE_ID,
    ]) expect(attributesOnly).not.toContain(raw);
  });

  it('ignores malformed trace ids, disallowed enums and projection failures', () => {
    const malformed = projection();
    const admitted = new ResourceAdmissionController({ globalCost: 16, workspaceCost: 8, maxOperations: 4 }).tryAcquire({
      operationId: 'op',
      workspaceId: WORKSPACE_ID,
      resourceClass: 'verification_heavy',
      cost: 8,
    });
    recordResourceAdmissionTrace({
      projection: malformed,
      toolName: 'mcp_call',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      durationMs: 1,
      decision: admitted,
    });
    expect(malformed.size).toBe(0);

    const filtered = projection();
    const unsafeDecision = {
      admitted: false,
      code: 'RAW_CODE_SHOULD_NOT_LEAK',
      reason: 'RAW_REASON_SHOULD_NOT_LEAK',
      requestedCost: 3,
      retryable: false,
      snapshot: {
        ...admitted.snapshot,
        pressureState: 'RAW_PRESSURE_SHOULD_NOT_LEAK',
        activeCost: 'RAW_COST_SHOULD_NOT_LEAK',
      },
    } as unknown as ResourceAdmissionDecision;
    recordResourceAdmissionTrace({
      projection: filtered,
      toolName: 'RAW TOOL NAME SHOULD NOT LEAK',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-enums',
      durationMs: 1,
      decision: unsafeDecision,
    });
    const unsafeAdmitted = {
      admitted: true,
      lease: { ...admitted.lease, resourceClass: 'RAW_CLASS_SHOULD_NOT_LEAK' },
      snapshot: admitted.snapshot,
    } as unknown as ResourceAdmissionDecision;
    recordResourceAdmissionTrace({
      projection: filtered,
      toolName: 'mcp_call',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-class',
      durationMs: 1,
      decision: unsafeAdmitted,
    });
    const entries = filtered.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'resource.tool': 'unknown',
      'resource.outcome': 'rejected',
      'resource.cost': 3,
      'resource.retryable': false,
    });
    expect(entries[0]?.attributes).not.toHaveProperty('resource.code');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.reason');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.pressureState');
    expect(entries[0]?.attributes).not.toHaveProperty('resource.activeCost');
    expect(entries[1]?.attributes).toMatchObject({ 'resource.outcome': 'admitted', 'resource.cost': 8 });
    expect(entries[1]?.attributes).not.toHaveProperty('resource.class');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CODE_SHOULD_NOT_LEAK',
      'RAW_REASON_SHOULD_NOT_LEAK',
      'RAW_PRESSURE_SHOULD_NOT_LEAK',
      'RAW_COST_SHOULD_NOT_LEAK',
      'RAW_CLASS_SHOULD_NOT_LEAK',
      'RAW TOOL NAME SHOULD NOT LEAK',
    ]) expect(serialized).not.toContain(raw);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    expect(() => recordResourceAdmissionTrace({
      projection: broken,
      toolName: 'mcp_call',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-projection',
      durationMs: 1,
      decision: admitted,
    })).not.toThrow();
  });

  it('records admitted and rejected resource admission through the tool registry', async () => {
    const controller = new ResourceAdmissionController({ globalCost: 3, workspaceCost: 3, maxOperations: 2 });
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'admission-trace-test', clientName: 'admission-trace-test' };
    const registry = new ToolRegistry({
      extensions: {
        async callMcpTool(): Promise<ReturnType<typeof ok>> {
          return ok({ ok: true, raw: 'RAW_CHILD_RESULT_SHOULD_NOT_LEAK' });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
      traceProjection,
    });

    const admitted = await registry.invoke('mcp_call', {
      server: 'child',
      tool: 'read',
      arguments: { RAW_CHILD_ARGUMENT_SHOULD_NOT_LEAK: true },
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(admitted.isError).not.toBe(true);

    const admittedEntries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['resource.observation'] === 'admission_decision');
    expect(admittedEntries).toHaveLength(1);
    expect(admittedEntries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'mcp_call',
        'resource.outcome': 'admitted',
        'resource.class': 'child_mcp_call',
        'resource.cost': 3,
        'resource.activeCost': 3,
        'resource.activeOperations': 1,
        'resource.rejected': 0,
      },
    });

    const held = controller.tryAcquire({
      operationId: 'RAW_HELD_OPERATION_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      resourceClass: 'child_mcp_call',
      cost: 3,
    });
    if (!held.admitted) throw new Error('expected held admission');
    const rejected = await registry.invoke('mcp_call', {
      server: 'child',
      tool: 'read',
      arguments: { RAW_CHILD_ARGUMENT_SHOULD_NOT_LEAK: true },
    }, { traceId: ENTRY_TRACE_ID });
    expect(rejected).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'RESOURCE_PRESSURE', details: { reason: 'global_cost_exhausted' } } },
    });

    const rejectedEntries = traceProjection.byTraceId(ENTRY_TRACE_ID)
      .filter((entry) => entry.attributes?.['resource.observation'] === 'admission_decision');
    expect(rejectedEntries).toHaveLength(1);
    expect(rejectedEntries[0]).toMatchObject({
      context: {
        traceId: ENTRY_TRACE_ID,
        workspaceId: WORKSPACE_ID,
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'mcp_call',
        'resource.outcome': 'rejected',
        'resource.code': 'RESOURCE_PRESSURE',
        'resource.reason': 'global_cost_exhausted',
        'resource.cost': 3,
        'resource.retryable': true,
        'resource.activeCost': 3,
        'resource.activeOperations': 1,
        'resource.rejected': 1,
      },
    });
    expect(rejectedEntries[0]?.attributes).not.toHaveProperty('resource.class');
    const serializedAttributes = JSON.stringify(traceProjection.byTraceId(TRACE_ID).concat(traceProjection.byTraceId(ENTRY_TRACE_ID))
      .map((entry) => entry.attributes));
    for (const raw of [
      'RAW_HELD_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_CHILD_ARGUMENT_SHOULD_NOT_LEAK',
      'RAW_CHILD_RESULT_SHOULD_NOT_LEAK',
      'admission-trace-test',
    ]) expect(serializedAttributes).not.toContain(raw);
    expect(controller.release(held.lease)).toBe(true);
  });

  it('records code_index admission observations when invoked through the registry', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 16,
      sessionCost: 16,
      maxOperations: 2,
    });
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'code-index-trace-test', clientName: 'code-index-trace-test' };
    const registry = new ToolRegistry({
      codeIntelligence: {
        async index(): Promise<ReturnType<typeof ok>> {
          return ok({ generationId: 'gen-1', fileCount: 1 });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      resourceAdmissionController: controller,
      traceProjection,
    });

    const response = await registry.invoke('code_index', { workspaceId: WORKSPACE_ID }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    });
    expect(response.isError).not.toBe(true);
    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['resource.observation'] === 'admission_decision');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
        toolCallId: expect.any(String),
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'code_index',
        'resource.outcome': 'admitted',
        'resource.class': 'rag_indexing',
        'resource.cost': 8,
      },
    });
  });
});

describe('telemetry_dashboard on-demand OTLP trace export (#136)', () => {
  const actor: FileActor = { clientId: 'client-1', clientName: 'test' };

  it('gates exportTrace behind approval and flushes the bounded trace projection only on explicit exportTrace', async () => {
    const batches: unknown[] = [];
    const traceProjection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => {
        batches.push(batches.length + 1);
        return { status: 'delivered' as const, spanCount: 1, skippedCount: 0, truncatedCount: 0 };
      },
    });
    traceProjection.record({ context: { traceId: TRACE_ID, spanId: PARENT_SPAN_ID }, timestampMs: 1_700_000_000_000 });
    const registry = new ToolRegistry({ traceProjection } as unknown as McpApplicationServices, actor);

    const blocked = await registry.invoke('telemetry_dashboard', { exportTrace: true });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({ error: { code: 'PERMISSION_REQUIRED' } });
    expect(batches).toHaveLength(0);

    const runtime = new UpgradeRuntimeService({ traceProjection }, actor);
    const exported = await runtime.execute('telemetry_dashboard', { exportTrace: true });
    expect(exported).toMatchObject({
      ok: true,
      value: {
        traceExport: { available: true, status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 0 },
      },
    });
    expect(batches).toHaveLength(1);

    const skippedProjection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => {
        batches.push(batches.length + 1);
        return { status: 'delivered' as const, spanCount: 1, skippedCount: 0, truncatedCount: 0 };
      },
    });
    skippedProjection.record({ context: { traceId: TRACE_ID, spanId: PARENT_SPAN_ID }, timestampMs: 1_700_000_000_000 });
    const skippedRegistry = new ToolRegistry({ traceProjection: skippedProjection } as unknown as McpApplicationServices, actor);
    const skipped = await skippedRegistry.invoke('telemetry_dashboard', { exportTrace: false });
    expect(skipped.isError).not.toBe(true);
    expect(skipped.structuredContent).not.toHaveProperty('traceExport');
    expect(batches).toHaveLength(1);

    const invalid = await skippedRegistry.invoke('telemetry_dashboard', { exportTrace: 'yes' });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT' } });

    const directInvalid = await new UpgradeRuntimeService({ traceProjection: skippedProjection }, actor)
      .execute('telemetry_dashboard', { exportTrace: 'yes' });
    expect(directInvalid).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'telemetry_dashboard exportTrace must be a boolean' },
    });
    expect(batches).toHaveLength(1);
  });

  it('reports exporter failure and projection absence without blocking the dashboard', async () => {
    const base = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'empty' as const, spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const throwing: TraceProjection = {
      ...base,
      async flush() { throw new Error('collector unreachable'); },
    };
    const failed = await new UpgradeRuntimeService({ traceProjection: throwing }, actor)
      .execute('telemetry_dashboard', { exportTrace: true });
    expect(failed).toMatchObject({
      ok: true,
      value: {
        traceExport: { available: true, status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0 },
      },
    });

    const absent = await new UpgradeRuntimeService({}, actor).execute('telemetry_dashboard', { exportTrace: true });
    expect(absent).toMatchObject({
      ok: true,
      value: {
        traceExport: { available: false, status: 'unavailable', spanCount: 0, skippedCount: 0, truncatedCount: 0 },
      },
    });
  });
});

describe('Codex sandbox worker trace observations (#136)', () => {
  it('records bounded Codex tool metrics through the registry without raw handles, paths, instructions, logs, or errors', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'codex-trace-test', clientName: 'codex-trace-test' };
    const process: Record<string, unknown> = {
      processId: 'proc-secret',
      executable: 'codex-secret',
      args: ['RAW_INSTRUCTION_SHOULD_NOT_LEAK'],
      cwd: '/secret/path',
      state: 'exited',
      startedAt: '2026-08-31T00:00:00.000Z',
      finishedAt: '2026-08-31T00:00:01.000Z',
      exitCode: 0,
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
    };
    const registry = new ToolRegistry({
      codex: {
        async status() {
          return ok({
            installed: true,
            executablePath: '/secret/path/codex-secret',
            version: '9.9.9-secret',
            capabilities: ['exec', 'sandbox'],
          });
        },
        async list() {
          return ok([
            { codexTaskId: 'secret-task', process },
            { codexTaskId: 'secret-task-2', process: { ...process, state: 'running' } },
          ]);
        },
        async taskStatus(_actor: FileActor, _workspaceId: string, codexTaskId: string) {
          if (codexTaskId === 'missing') return err(appError('PROCESS_NOT_FOUND', 'RAW_ERROR_SHOULD_NOT_LEAK'));
          return ok(process);
        },
        async taskLogs() {
          return ok({ entries: [{ sequence: 1, stream: 'stdout', text: 'RAW_LOG_SHOULD_NOT_LEAK' }], truncated: true, nextSequence: 2 });
        },
      },
    } as unknown as McpApplicationServices, actor, { traceProjection, codexToolsEnabled: true });

    expect((await registry.invoke('codex_status', {}, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('codex_task_list', { workspaceId: WORKSPACE_ID }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('codex_task_status', { workspaceId: WORKSPACE_ID, codexTaskId: 'secret-task' }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('codex_task_logs', { workspaceId: WORKSPACE_ID, codexTaskId: 'secret-task', tailLines: 5 }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);

    const failedTraceId = '8cf92f3577b34da6a3ce929d0e0e4737';
    const failed = await registry.invoke('codex_task_status', { workspaceId: WORKSPACE_ID, codexTaskId: 'missing' }, {
      traceId: failedTraceId,
      traceParent: `00-${failedTraceId}-${PARENT_SPAN_ID}-01`,
    });
    expect(failed.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['codex.tool'] === 'codex_status')?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.outcome': 'ok',
      'codex.installed': true,
      'codex.capabilities': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['codex.tool'] === 'codex_task_list')?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.outcome': 'ok',
      'codex.tasks': 2,
      'codex.running': 1,
      'codex.terminal': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['codex.tool'] === 'codex_task_status')?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.outcome': 'ok',
      'codex.processState': 'exited',
      'codex.exitCode': 0,
      'codex.hasError': true,
    });
    expect(entries.find((entry) => entry.attributes?.['codex.tool'] === 'codex_task_logs')?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.outcome': 'ok',
      'codex.entries': 1,
      'codex.truncated': true,
      'codex.nextSequence': 2,
    });
    const failedEntries = traceProjection.byTraceId(failedTraceId);
    expect(failedEntries.find((entry) => entry.attributes?.['codex.tool'] === 'codex_task_status')?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.outcome': 'error',
      'codex.resultCode': 'PROCESS_NOT_FOUND',
    });
    const serialized = JSON.stringify([...entries, ...failedEntries]);
    for (const raw of [
      '/secret/path/codex-secret',
      '9.9.9-secret',
      'secret-task',
      'proc-secret',
      'RAW_INSTRUCTION_SHOULD_NOT_LEAK',
      'RAW_LOG_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      '/secret/path',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records codex_run handle presence and omits malformed traces or projection failures', () => {
    const traceProjection = projection();
    recordCodexOperationTrace({
      projection: traceProjection,
      toolName: 'codex_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-codex-run',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: { codexTaskId: 'secret-task', processId: 'proc-secret' },
    });
    recordCodexOperationTrace({
      projection: traceProjection,
      toolName: 'codex_run',
      traceContext: { traceId: 'not-a-valid-trace' },
      callId: 'call-invalid',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    });
    expect(() => recordCodexOperationTrace({
      projection: {
        ...traceProjection,
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'codex_stop',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-codex-stop',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attributes).toMatchObject({
      'codex.observation': 'tool_operation',
      'codex.tool': 'codex_run',
      'codex.outcome': 'ok',
      'codex.taskHandle': true,
    });
    expect(JSON.stringify(entries)).not.toContain('secret-task');
    expect(JSON.stringify(entries)).not.toContain('proc-secret');
  });
});

describe('managed process tool trace observations (#136)', () => {
  it('records bounded process tool metrics through the registry without raw handles, commands, paths, logs, or errors', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'process-trace-test', clientName: 'process-trace-test' };
    const process: Record<string, unknown> = {
      processId: 'proc-secret',
      executable: '/secret/path/secret-binary',
      args: ['RAW_ARG_SHOULD_NOT_LEAK'],
      cwd: '/secret/path',
      state: 'exited',
      startedAt: '2026-08-31T00:00:00.000Z',
      finishedAt: '2026-08-31T00:00:01.000Z',
      exitCode: 0,
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
    };
    const registry = new ToolRegistry({
      process: {
        async list() {
          return ok([
            { ...process, processId: 'proc-secret-1' },
            { ...process, processId: 'proc-secret-2', state: 'running' },
          ]);
        },
        async status(_actor: FileActor, _workspaceId: string, processId: string) {
          if (processId === 'missing') return err(appError('PROCESS_NOT_FOUND', 'RAW_ERROR_SHOULD_NOT_LEAK'));
          return ok(process);
        },
        async logs() {
          return ok({ entries: [{ sequence: 1, stream: 'stdout', text: 'RAW_LOG_SHOULD_NOT_LEAK' }], truncated: true, nextSequence: 2 });
        },
      },
    } as unknown as McpApplicationServices, actor, { traceProjection });

    expect((await registry.invoke('process_list', { workspaceId: WORKSPACE_ID }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('process_status', { workspaceId: WORKSPACE_ID, processId: 'proc-secret' }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('process_logs', { workspaceId: WORKSPACE_ID, processId: 'proc-secret', tailLines: 5 }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);

    const failedTraceId = '8cf92f3577b34da6a3ce929d0e0e4737';
    const failed = await registry.invoke('process_status', { workspaceId: WORKSPACE_ID, processId: 'missing' }, {
      traceId: failedTraceId,
      traceParent: `00-${failedTraceId}-${PARENT_SPAN_ID}-01`,
    });
    expect(failed.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'process_list')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'ok',
      'process.processes': 2,
      'process.running': 1,
      'process.terminal': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'process_status')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'ok',
      'process.processState': 'exited',
      'process.exitCode': 0,
      'process.hasError': true,
    });
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'process_logs')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'ok',
      'process.entries': 1,
      'process.truncated': true,
      'process.nextSequence': 2,
    });
    const failedEntries = traceProjection.byTraceId(failedTraceId);
    expect(failedEntries.find((entry) => entry.attributes?.['process.tool'] === 'process_status')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'error',
      'process.resultCode': 'PROCESS_NOT_FOUND',
    });
    const serialized = JSON.stringify([...entries, ...failedEntries]);
    for (const raw of [
      '/secret/path/secret-binary',
      'secret-binary',
      'proc-secret',
      'RAW_ARG_SHOULD_NOT_LEAK',
      'RAW_LOG_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      '/secret/path',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records process_start handle presence and omits malformed traces or projection failures', () => {
    const traceProjection = projection();
    recordProcessOperationTrace({
      projection: traceProjection,
      toolName: 'process_start',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-process-start',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: { processId: 'proc-secret', executable: '/secret/path/secret-binary' },
    });
    recordProcessOperationTrace({
      projection: traceProjection,
      toolName: 'process_start',
      traceContext: { traceId: 'not-a-valid-trace' },
      callId: 'call-invalid',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    });
    expect(() => recordProcessOperationTrace({
      projection: {
        ...traceProjection,
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'process_stop',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-process-stop',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.tool': 'process_start',
      'process.outcome': 'ok',
      'process.processHandle': true,
    });
    expect(JSON.stringify(entries)).not.toContain('proc-secret');
    expect(JSON.stringify(entries)).not.toContain('secret-binary');
  });
  it('records bounded project command launcher traces through the registry without raw process details', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'project-trace-test', clientName: 'project-trace-test' };
    const calls: string[] = [];
    const registry = new ToolRegistry({
      process: {
        async previewProjectCommand() {
          return ok({ executable: '/secret/path/secret-project-binary', args: ['RAW_PREVIEW_SHOULD_NOT_LEAK'] });
        },
        async startProjectCommand(_actor: FileActor, _workspaceId: string, kind: string) {
          calls.push(kind);
          if (kind === 'build') return err(appError('PERMISSION_DENIED', 'RAW_ERROR_SHOULD_NOT_LEAK'));
          return ok({
            processId: `proc-secret-${kind}`,
            executable: '/secret/path/secret-project-binary',
            args: ['RAW_PROJECT_ARG_SHOULD_NOT_LEAK'],
            cwd: '/secret/project/path',
            state: 'running',
            startedAt: '2026-12-26T00:00:00.000Z',
          });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      traceProjection,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
    });

    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    for (const tool of ['project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build'] as const) {
      await registry.invoke(tool, { workspaceId: WORKSPACE_ID }, traceContext);
    }
    expect(calls).toEqual(['dev', 'test', 'lint', 'typecheck', 'build']);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['process.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    for (const tool of ['project_dev', 'project_test', 'project_lint', 'project_typecheck']) {
      expect(entries.find((entry) => entry.attributes?.['process.tool'] === tool)?.attributes).toMatchObject({
        'process.observation': 'tool_operation',
        'process.outcome': 'ok',
        'process.processHandle': true,
        'process.processState': 'running',
      });
    }
    const failed = entries.find((entry) => entry.attributes?.['process.tool'] === 'project_build')?.attributes;
    expect(failed).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'error',
      'process.resultCode': 'PERMISSION_DENIED',
    });
    expect(failed?.['process.processHandle']).toBe(false);
    expect(failed?.['process.processState']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'proc-secret',
      '/secret/path/secret-project-binary',
      '/secret/project/path',
      'RAW_PROJECT_ARG_SHOULD_NOT_LEAK',
      'RAW_PREVIEW_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('bounds project command launcher attributes to allowlisted states and swallows projection failures', () => {
    const traceProjection = projection();
    recordProcessOperationTrace({
      projection: traceProjection,
      toolName: 'project_test',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-project-test',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 7,
      result: {
        processId: 'proc-secret',
        state: 'running',
        executable: '/secret/path/secret-project-binary',
        args: ['RAW_PROJECT_ARG_SHOULD_NOT_LEAK'],
        error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      },
    });
    recordProcessOperationTrace({
      projection: traceProjection,
      toolName: 'project_build',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-project-build',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 3,
      result: { processId: '', state: 'RAW_STATE_SHOULD_NOT_LEAK' },
    });
    recordProcessOperationTrace({
      projection: traceProjection,
      toolName: 'project_lint',
      traceContext: { traceId: 'not-a-valid-trace' },
      callId: 'call-invalid-project-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { processId: 'proc-secret' },
    });
    expect(() => recordProcessOperationTrace({
      projection: {
        ...traceProjection,
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'project_dev',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-project-projection-failure',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'project_test')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'ok',
      'process.processHandle': true,
      'process.processState': 'running',
      'process.durationMs': 7,
    });
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'project_build')?.attributes).toMatchObject({
      'process.observation': 'tool_operation',
      'process.outcome': 'ok',
      'process.processHandle': false,
    });
    expect(entries.find((entry) => entry.attributes?.['process.tool'] === 'project_build')?.attributes?.['process.processState']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'proc-secret',
      '/secret/path/secret-project-binary',
      'RAW_PROJECT_ARG_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_STATE_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('LSP tool trace observations (#136)', () => {
  it('records bounded LSP tool metrics through the registry without raw paths, diagnostics, edits, or messages', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'lsp-trace-test', clientName: 'lsp-trace-test' };
    const registry = new ToolRegistry({} as unknown as McpApplicationServices, actor, { traceProjection });

    const diagnostics = await registry.invoke('lsp_diagnostics', {
      workspaceId: WORKSPACE_ID,
      files: ['/secret/path/secret-file.ts'],
      language: 'unconfiguredfixture',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });
    expect(diagnostics.isError).not.toBe(true);

    const failedTraceId = '9cf92f3577b34da6a3ce929d0e0e4737';
    const failed = await registry.invoke('lsp_rename', { workspaceId: WORKSPACE_ID }, {
      traceId: failedTraceId,
      traceParent: `00-${failedTraceId}-${PARENT_SPAN_ID}-01`,
    });
    expect(failed.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['lsp.tool'] === 'lsp_diagnostics')?.attributes).toMatchObject({
      'lsp.observation': 'tool_operation',
      'lsp.outcome': 'ok',
      'lsp.status': 'needs_setup',
      'lsp.available': false,
      'lsp.ready': false,
    });
    const failedEntries = traceProjection.byTraceId(failedTraceId);
    expect(failedEntries.find((entry) => entry.attributes?.['lsp.tool'] === 'lsp_rename')?.attributes).toMatchObject({
      'lsp.observation': 'tool_operation',
      'lsp.outcome': 'error',
      'lsp.resultCode': 'INVALID_INPUT',
    });
    const serialized = JSON.stringify([...entries, ...failedEntries]);
    for (const raw of ['/secret/path/secret-file.ts', 'secret-file.ts', 'unconfiguredfixture', 'UNIFIED_MPC_LSP']) {
      expect(serialized).not.toContain(raw);
    }
  });

  it('records ready diagnostics and rename metrics, ignoring malformed traces or projection failures', () => {
    const traceProjection = projection();
    recordLspOperationTrace({
      projection: traceProjection,
      toolName: 'lsp_diagnostics',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-lsp-diagnostics',
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-lsp',
      executionGeneration: 2,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 12,
      result: {
        tool: 'lsp_diagnostics',
        status: 'ready',
        available: true,
        ready: true,
        filesChecked: 2,
        diagnostics: [
          { file: '/secret/path/secret-file.ts', count: 2, entries: [{ message: 'RAW_DIAGNOSTIC_SHOULD_NOT_LEAK' }] },
          { file: '/secret/path/secret-other.ts', count: 1, entries: [{ message: 'RAW_OTHER_DIAGNOSTIC' }] },
        ],
      },
    });
    recordLspOperationTrace({
      projection: traceProjection,
      toolName: 'lsp_rename',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-lsp-rename',
      workspaceId: WORKSPACE_ID,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 9,
      result: {
        tool: 'lsp_rename',
        status: 'ready',
        available: true,
        ready: true,
        applied: false,
        requiresApproval: true,
        file: '/secret/path/secret-file.ts',
        newName: 'RAW_RENAME_SHOULD_NOT_LEAK',
        edit: { documentChanges: [{ textDocument: { uri: 'file:///secret/path/secret-file.ts' } }] },
      },
    });
    recordLspOperationTrace({
      projection: traceProjection,
      toolName: 'lsp_diagnostics',
      traceContext: { traceId: 'not-a-valid-trace' },
      callId: 'call-invalid-lsp',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    });
    expect(() => recordLspOperationTrace({
      projection: {
        ...traceProjection,
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'lsp_rename',
      traceContext: { traceId: TRACE_ID },
      callId: 'call-lsp-throws',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.context.toolCallId === 'call-lsp-diagnostics')?.attributes).toMatchObject({
      'lsp.observation': 'tool_operation',
      'lsp.tool': 'lsp_diagnostics',
      'lsp.outcome': 'ok',
      'lsp.status': 'ready',
      'lsp.available': true,
      'lsp.ready': true,
      'lsp.filesChecked': 2,
      'lsp.diagnosticsFiles': 2,
      'lsp.diagnosticsCount': 3,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-lsp-rename')?.attributes).toMatchObject({
      'lsp.observation': 'tool_operation',
      'lsp.tool': 'lsp_rename',
      'lsp.outcome': 'ok',
      'lsp.status': 'ready',
      'lsp.applied': false,
      'lsp.requiresApproval': true,
      'lsp.editPresent': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-lsp-diagnostics')?.context).toMatchObject({
      traceId: TRACE_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-lsp',
      executionGeneration: 2,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      '/secret/path/secret-file.ts',
      '/secret/path/secret-other.ts',
      'secret-file.ts',
      'RAW_DIAGNOSTIC_SHOULD_NOT_LEAK',
      'RAW_OTHER_DIAGNOSTIC',
      'RAW_RENAME_SHOULD_NOT_LEAK',
      'documentChanges',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('agent swarm tool trace observations (#136)', () => {
  const snapshot = {
    swarmId: 'RAW_SWARM_ID_SHOULD_NOT_LEAK',
    workspaceId: WORKSPACE_ID,
    state: 'running',
    maxConcurrency: 2,
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:01.000Z',
    tasks: [
      {
        id: 'RAW_TASK_ID_SHOULD_NOT_LEAK',
        dependsOn: ['RAW_DEPENDENCY_ID_SHOULD_NOT_LEAK'],
        state: 'running',
        createdAt: '2026-08-31T00:00:00.000Z',
        resultAvailable: false,
        outputTruncated: false,
        error: 'RAW_TASK_ERROR_SHOULD_NOT_LEAK',
      },
      {
        id: 'secret-task-2',
        dependsOn: [],
        state: 'queued',
        createdAt: '2026-08-31T00:00:00.000Z',
        resultAvailable: false,
        outputTruncated: true,
      },
    ],
  };

  it('records bounded swarm snapshots, list pages, result pages and errors', () => {
    const traceProjection = projection();
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
      operation?: string,
    ): void => {
      recordAgentSwarmOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${operation ?? toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-swarm',
        executionGeneration: 3,
        ...(operation === undefined ? {} : { operation }),
        isError,
        resultCode,
        durationMs: 14,
        result,
      });
    };

    record('agent_swarm_run', snapshot, false, 'SUCCESS', 'status');
    record('agent_swarm_run', {
      items: [snapshot, {
        ...snapshot,
        state: 'completed',
        tasks: [{ ...snapshot.tasks[0], state: 'completed', resultAvailable: true }],
      }],
      nextCursor: 'RAW_CURSOR_SHOULD_NOT_LEAK',
    }, false, 'SUCCESS', 'list');
    record('agent_swarm_run', {
      swarmId: 'RAW_SWARM_ID_SHOULD_NOT_LEAK',
      taskId: 'RAW_TASK_ID_SHOULD_NOT_LEAK',
      state: 'completed',
      text: 'RAW_RESULT_TEXT_SHOULD_NOT_LEAK',
      nextCursor: 'RAW_CURSOR_SHOULD_NOT_LEAK',
      eof: false,
      outputTruncated: true,
    }, false, 'SUCCESS', 'result');
    record('agent_swarm_run', { error: 'RAW_ERROR_SHOULD_NOT_LEAK' }, true, 'PROCESS_NOT_FOUND', 'cancel');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    expect(entries.find((entry) => entry.context.toolCallId === 'call-status')?.attributes).toMatchObject({
      'swarm.observation': 'tool_operation',
      'swarm.tool': 'agent_swarm_run',
      'swarm.operation': 'status',
      'swarm.outcome': 'ok',
      'swarm.durationMs': 14,
      'swarm.state': 'running',
      'swarm.tasks': 2,
      'swarm.maxConcurrency': 2,
      'swarm.queuedTasks': 1,
      'swarm.runningTasks': 1,
      'swarm.completedTasks': 0,
      'swarm.failedTasks': 0,
      'swarm.cancelledTasks': 0,
      'swarm.unverifiedTasks': 0,
      'swarm.resultAvailable': 0,
      'swarm.outputTruncatedTasks': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-list')?.attributes).toMatchObject({
      'swarm.operation': 'list',
      'swarm.swarms': 2,
      'swarm.runningSwarms': 1,
      'swarm.terminalSwarms': 1,
      'swarm.tasks': 3,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-result')?.attributes).toMatchObject({
      'swarm.operation': 'result',
      'swarm.taskState': 'completed',
      'swarm.eof': false,
      'swarm.outputTruncated': true,
      'swarm.hasNextCursor': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-cancel')?.attributes).toMatchObject({
      'swarm.operation': 'cancel',
      'swarm.outcome': 'error',
      'swarm.resultCode': 'PROCESS_NOT_FOUND',
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-status')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-swarm',
      executionGeneration: 3,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_SWARM_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_DEPENDENCY_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ERROR_SHOULD_NOT_LEAK',
      'RAW_CURSOR_SHOULD_NOT_LEAK',
      'RAW_RESULT_TEXT_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'secret-task-2',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, non-swarm tools and operation/result enums outside the allowlist', () => {
    const traceProjection = projection();
    recordAgentSwarmOperationTrace({
      projection: traceProjection,
      toolName: 'agent_swarm_run',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      operation: 'status',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: snapshot,
    });
    expect(traceProjection.size).toBe(0);

    recordAgentSwarmOperationTrace({
      projection: traceProjection,
      toolName: 'codex_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      operation: 'status',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: snapshot,
    });
    expect(traceProjection.size).toBe(0);

    recordAgentSwarmOperationTrace({
      projection: traceProjection,
      toolName: 'agent_swarm_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-enums',
      operation: 'RAW_OPERATION_SHOULD_NOT_LEAK',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { ...snapshot, state: 'RAW_STATE_SHOULD_NOT_LEAK' },
    });
    const [entry] = traceProjection.byTraceId(TRACE_ID);
    expect(entry?.attributes).not.toHaveProperty('swarm.operation');
    expect(entry?.attributes).not.toHaveProperty('swarm.state');
    expect(JSON.stringify(entry)).not.toContain('RAW_OPERATION_SHOULD_NOT_LEAK');
    expect(JSON.stringify(entry)).not.toContain('RAW_STATE_SHOULD_NOT_LEAK');

    expect(() => recordAgentSwarmOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'agent_swarm_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      operation: 'status',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: snapshot,
    })).not.toThrow();
  });

  it('records bounded swarm metrics through the registry with the invoked operation', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'swarm-trace-test', clientName: 'swarm-trace-test' };
    const registry = new ToolRegistry({
      agentSwarm: {
        async status() { return ok(snapshot); },
        async list() {
          return ok({
            items: [snapshot],
            nextCursor: 'RAW_CURSOR_SHOULD_NOT_LEAK',
          });
        },
        async result() {
          return ok({
            swarmId: 'RAW_SWARM_ID_SHOULD_NOT_LEAK',
            taskId: 'RAW_TASK_ID_SHOULD_NOT_LEAK',
            state: 'running',
            text: 'RAW_RESULT_TEXT_SHOULD_NOT_LEAK',
            eof: true,
            outputTruncated: false,
          });
        },
      },
    } as unknown as McpApplicationServices, actor, { traceProjection, codexToolsEnabled: true });

    const swarmId = '22222222-2222-4222-8222-222222222222';
    expect((await registry.invoke('agent_swarm_run', { operation: 'status', workspaceId: WORKSPACE_ID, swarmId }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    })).isError).not.toBe(true);
    expect((await registry.invoke('agent_swarm_run', { operation: 'list', workspaceId: WORKSPACE_ID }, {
      traceId: TRACE_ID,
      traceParent: TRACE_PARENT,
    })).isError).not.toBe(true);
    expect((await registry.invoke('agent_swarm_run', {
      operation: 'result',
      workspaceId: WORKSPACE_ID,
      swarmId,
      taskId: 'inspect',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['swarm.operation'] === 'status')?.attributes).toMatchObject({
      'swarm.observation': 'tool_operation',
      'swarm.outcome': 'ok',
      'swarm.state': 'running',
      'swarm.tasks': 2,
      'swarm.runningTasks': 1,
      'swarm.queuedTasks': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['swarm.operation'] === 'list')?.attributes).toMatchObject({
      'swarm.swarms': 1,
      'swarm.runningSwarms': 1,
      'swarm.tasks': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['swarm.operation'] === 'result')?.attributes).toMatchObject({
      'swarm.taskState': 'running',
      'swarm.eof': true,
      'swarm.outputTruncated': false,
      'swarm.hasNextCursor': false,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_SWARM_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_DEPENDENCY_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ERROR_SHOULD_NOT_LEAK',
      'RAW_CURSOR_SHOULD_NOT_LEAK',
      'RAW_RESULT_TEXT_SHOULD_NOT_LEAK',
      'secret-task-2',
      swarmId,
    ]) expect(serialized).not.toContain(raw);
  });

  it('records bounded delegation wrapper traces and derives operations from tool names', () => {
    const traceProjection = projection();
    const raw = 'RAW_DELEGATION_SENTINEL_SHOULD_NOT_LEAK';
    const record = (toolName: string, callId: string, result: unknown): void => {
      recordAgentSwarmOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-delegation',
        executionGeneration: 4,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 14,
        result,
      });
    };
    const wrapper = (tool: string, payload: Record<string, unknown>): Record<string, unknown> => ({
      tool,
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      delegateId: raw,
      ...payload,
    });

    record('delegate', 'delegate-start', wrapper('delegate', {
      swarm: { ...snapshot, swarmId: raw, workspaceId: raw },
    }));
    record('parallel_delegate', 'parallel-start', wrapper('parallel_delegate', {
      swarm: {
        ...snapshot,
        state: 'completed',
        maxConcurrency: 4,
        tasks: [{ ...snapshot.tasks[0], state: 'completed', resultAvailable: true, outputTruncated: false }],
      },
    }));
    record('delegate_status', 'delegate-status', wrapper('delegate_status', { swarm: snapshot }));
    record('delegate_cancel', 'delegate-cancel', wrapper('delegate_cancel', {
      swarm: { ...snapshot, state: 'cancelled' },
    }));
    record('delegate_result', 'delegate-result', wrapper('delegate_result', {
      result: {
        swarmId: raw,
        taskId: raw,
        state: 'completed',
        text: raw,
        nextCursor: raw,
        eof: false,
        outputTruncated: true,
      },
    }));
    record('delegate_status', 'delegate-unavailable', {
      tool: 'delegate_status',
      status: 'needs_setup',
      available: false,
      ready: false,
      executed: false,
      requirements: [raw],
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;

    expect(attributesFor('delegate-start')).toMatchObject({
      'swarm.observation': 'tool_operation',
      'swarm.tool': 'delegate',
      'swarm.operation': 'start',
      'swarm.outcome': 'ok',
      'swarm.durationMs': 14,
      'swarm.status': 'ready',
      'swarm.available': true,
      'swarm.ready': true,
      'swarm.executed': true,
      'swarm.state': 'running',
      'swarm.tasks': 2,
      'swarm.maxConcurrency': 2,
      'swarm.queuedTasks': 1,
      'swarm.runningTasks': 1,
      'swarm.completedTasks': 0,
      'swarm.failedTasks': 0,
      'swarm.cancelledTasks': 0,
      'swarm.unverifiedTasks': 0,
      'swarm.resultAvailable': 0,
      'swarm.outputTruncatedTasks': 1,
    });
    expect(attributesFor('parallel-start')).toMatchObject({
      'swarm.tool': 'parallel_delegate',
      'swarm.operation': 'start',
      'swarm.available': true,
      'swarm.state': 'completed',
      'swarm.tasks': 1,
      'swarm.maxConcurrency': 4,
      'swarm.completedTasks': 1,
      'swarm.resultAvailable': 1,
      'swarm.outputTruncatedTasks': 0,
    });
    expect(attributesFor('delegate-status')).toMatchObject({
      'swarm.tool': 'delegate_status',
      'swarm.operation': 'status',
      'swarm.state': 'running',
      'swarm.tasks': 2,
    });
    expect(attributesFor('delegate-cancel')).toMatchObject({
      'swarm.tool': 'delegate_cancel',
      'swarm.operation': 'cancel',
      'swarm.state': 'cancelled',
    });
    expect(attributesFor('delegate-result')).toMatchObject({
      'swarm.tool': 'delegate_result',
      'swarm.operation': 'result',
      'swarm.taskState': 'completed',
      'swarm.eof': false,
      'swarm.outputTruncated': true,
      'swarm.hasNextCursor': true,
    });
    expect(attributesFor('delegate-result')?.['swarm.state']).toBeUndefined();
    expect(attributesFor('delegate-unavailable')).toMatchObject({
      'swarm.tool': 'delegate_status',
      'swarm.operation': 'status',
      'swarm.outcome': 'ok',
      'swarm.status': 'needs_setup',
      'swarm.available': false,
      'swarm.ready': false,
      'swarm.executed': false,
    });
    expect(attributesFor('delegate-unavailable')?.['swarm.state']).toBeUndefined();
    expect(attributesFor('delegate-unavailable')?.['swarm.tasks']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const secret of [
      raw,
      'RAW_SWARM_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_DEPENDENCY_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_ERROR_SHOULD_NOT_LEAK',
      'RAW_CURSOR_SHOULD_NOT_LEAK',
      'RAW_RESULT_TEXT_SHOULD_NOT_LEAK',
      'secret-task-2',
    ]) expect(serialized).not.toContain(secret);
  });
});

describe('bounded runtime task tool traces (#136)', () => {
  it('records bounded runtime task snapshots, lists, unavailable wrappers and errors without raw fields', () => {
    const traceProjection = projection(256);
    const raw = 'RAW_RUNTIME_TASK_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown, isError = false, resultCode = 'SUCCESS'): string => {
      callCount += 1;
      const callId = `runtime-task-call-${callCount}`;
      recordRuntimeTaskOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-runtime-task',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 12,
        result,
      });
      return callId;
    };

    const createCall = record('task_create', {
      task_id: raw,
      state: 'running',
      workspace_id: raw,
      cwd: raw,
      exit_code: 0,
      stdout: raw,
      stderr: raw,
      error: raw,
      started_at: raw,
      finished_at: raw,
      truncated: true,
      admission: { class: 'verification_heavy', state: 'queued', position: 2, waitedMs: 40, cost: 3 },
    });
    const statusCall = record('task_status', {
      task_id: raw,
      state: 'waiting_resource',
      workspace_id: raw,
      cwd: raw,
      started_at: raw,
      truncated: false,
      admission: { class: 'rag_indexing', state: 'queued', position: 1 },
    });
    const resultCall = record('task_result', {
      task_id: raw,
      state: 'completed',
      workspace_id: raw,
      cwd: raw,
      exit_code: 0,
      stdout: raw,
      stderr: raw,
      started_at: raw,
      finished_at: raw,
      truncated: false,
    });
    const cancelCall = record('task_cancel', {
      task_id: raw,
      state: 'cancelled',
      workspace_id: raw,
      cwd: raw,
      error: raw,
      started_at: raw,
      finished_at: raw,
      truncated: false,
    });
    const listCall = record('task_list', {
      tasks: [
        { task_id: raw, state: 'running', truncated: true },
        { task_id: raw, state: 'waiting_resource' },
        { task_id: raw, state: 'completed' },
        { task_id: raw, state: 'failed' },
        { task_id: raw, state: 'timed_out' },
        { task_id: raw, state: 'cancelled' },
        { task_id: raw, state: 'termination_unverified' },
        { task_id: raw, state: 'RAW_RUNTIME_TASK_STATE_SENTINEL' },
        { task_id: raw, state: 'running', truncated: true },
        'RAW_RUNTIME_TASK_ITEM_SENTINEL',
      ],
    });
    const unavailableCall = record('task_status', {
      tool: 'task_status',
      status: 'needs_setup',
      available: false,
      ready: false,
      executed: false,
      requirements: [raw],
    });
    const errorCall = record('task_cancel', {
      error: raw,
      state: 'RAW_RUNTIME_TASK_ERROR_STATE',
    }, true, 'INVALID_INPUT');

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['task.observation'] === 'tool_operation');
    expect(entries).toHaveLength(7);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;

    expect(attributesFor(createCall)).toMatchObject({
      'task.observation': 'tool_operation',
      'task.tool': 'task_create',
      'task.operation': 'create',
      'task.outcome': 'ok',
      'task.durationMs': 12,
      'task.state': 'running',
      'task.truncated': true,
      'task.exitCodePresent': true,
      'task.startedAtPresent': true,
      'task.finishedAtPresent': true,
      'task.errorPresent': true,
      'task.admissionClass': 'verification_heavy',
      'task.admissionState': 'queued',
      'task.admissionPosition': 2,
      'task.admissionWaitedMs': 40,
    });
    expect(attributesFor(statusCall)).toMatchObject({
      'task.tool': 'task_status',
      'task.operation': 'status',
      'task.state': 'waiting_resource',
      'task.truncated': false,
      'task.exitCodePresent': false,
      'task.startedAtPresent': true,
      'task.finishedAtPresent': false,
      'task.errorPresent': false,
      'task.admissionClass': 'rag_indexing',
      'task.admissionState': 'queued',
      'task.admissionPosition': 1,
    });
    expect(attributesFor(statusCall)?.['task.admissionWaitedMs']).toBeUndefined();
    expect(attributesFor(resultCall)).toMatchObject({
      'task.tool': 'task_result',
      'task.operation': 'result',
      'task.state': 'completed',
      'task.exitCodePresent': true,
      'task.finishedAtPresent': true,
      'task.truncated': false,
      'task.errorPresent': false,
    });
    expect(attributesFor(cancelCall)).toMatchObject({
      'task.tool': 'task_cancel',
      'task.operation': 'cancel',
      'task.state': 'cancelled',
      'task.errorPresent': true,
    });
    expect(attributesFor(listCall)).toMatchObject({
      'task.tool': 'task_list',
      'task.operation': 'list',
      'task.count': 10,
      'task.runningTasks': 2,
      'task.waitingResourceTasks': 1,
      'task.completedTasks': 1,
      'task.failedTasks': 1,
      'task.timedOutTasks': 1,
      'task.cancelledTasks': 1,
      'task.unverifiedTasks': 1,
      'task.truncatedTasks': 2,
    });
    expect(attributesFor(unavailableCall)).toMatchObject({
      'task.tool': 'task_status',
      'task.operation': 'status',
      'task.outcome': 'ok',
      'task.status': 'needs_setup',
      'task.available': false,
      'task.ready': false,
      'task.executed': false,
    });
    expect(attributesFor(unavailableCall)?.['task.state']).toBeUndefined();
    expect(attributesFor(errorCall)).toMatchObject({
      'task.tool': 'task_cancel',
      'task.operation': 'cancel',
      'task.outcome': 'error',
      'task.resultCode': 'INVALID_INPUT',
    });
    expect(attributesFor(errorCall)?.['task.state']).toBeUndefined();
    expect(entries.find((entry) => entry.context.toolCallId === createCall)?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-runtime-task',
      executionGeneration: 2,
      toolCallId: createCall,
    });
    const serialized = JSON.stringify(entries);
    for (const secret of [
      raw,
      'RAW_RUNTIME_TASK_STATE_SENTINEL',
      'RAW_RUNTIME_TASK_ITEM_SENTINEL',
      'RAW_RUNTIME_TASK_ERROR_STATE',
    ]) expect(serialized).not.toContain(secret);
  });

  it('ignores malformed traces, unknown tools and unsafe enums, and swallows projection failures', () => {
    const traceProjection = projection();
    const base = {
      projection: traceProjection,
      toolName: 'task_create',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'base',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: undefined as unknown,
    };

    recordRuntimeTaskOperationTrace({
      ...base,
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      result: { state: 'running' },
    });
    recordRuntimeTaskOperationTrace({
      ...base,
      toolName: 'agent_swarm_run',
      callId: 'wrong-tool',
      result: { state: 'running' },
    });
    expect(traceProjection.size).toBe(0);

    recordRuntimeTaskOperationTrace({
      ...base,
      callId: 'unsafe-enums',
      result: {
        state: 'RAW_TASK_STATE_SHOULD_NOT_LEAK',
        status: 'RAW_TASK_STATUS_SHOULD_NOT_LEAK',
        available: 'yes',
        ready: 1,
        executed: 'yes',
        exit_code: 'zero',
        truncated: 'yes',
        started_at: 1,
        finished_at: 1,
        error: '',
        admission: {
          class: 'RAW_TASK_ADMISSION_CLASS_SHOULD_NOT_LEAK',
          state: 'RAW_TASK_ADMISSION_STATE_SHOULD_NOT_LEAK',
          position: 'RAW_TASK_POSITION_SHOULD_NOT_LEAK',
          waitedMs: -5,
        },
      },
    });
    recordRuntimeTaskOperationTrace({
      ...base,
      toolName: 'task_list',
      callId: 'malformed-result',
      result: 'RAW_TASK_MALFORMED_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    const unsafe = entries.find((entry) => entry.context.toolCallId === 'unsafe-enums')?.attributes;
    expect(unsafe).toMatchObject({ 'task.tool': 'task_create', 'task.outcome': 'ok' });
    expect(unsafe).toMatchObject({
      'task.tool': 'task_create',
      'task.outcome': 'ok',
      'task.exitCodePresent': false,
      'task.startedAtPresent': false,
      'task.finishedAtPresent': false,
      'task.errorPresent': false,
    });
    for (const key of [
      'task.state',
      'task.status',
      'task.available',
      'task.ready',
      'task.executed',
      'task.truncated',
      'task.admissionClass',
      'task.admissionState',
      'task.admissionPosition',
      'task.admissionWaitedMs',
    ]) expect(unsafe?.[key], key).toBeUndefined();
    const malformed = entries.find((entry) => entry.context.toolCallId === 'malformed-result')?.attributes;
    expect(malformed).toMatchObject({ 'task.tool': 'task_list', 'task.outcome': 'ok' });
    expect(malformed?.['task.count']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const secret of [
      'RAW_TASK_STATE_SHOULD_NOT_LEAK',
      'RAW_TASK_STATUS_SHOULD_NOT_LEAK',
      'RAW_TASK_ADMISSION_CLASS_SHOULD_NOT_LEAK',
      'RAW_TASK_ADMISSION_STATE_SHOULD_NOT_LEAK',
      'RAW_TASK_POSITION_SHOULD_NOT_LEAK',
      'RAW_TASK_MALFORMED_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(secret);

    expect(() => recordRuntimeTaskOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'task_create',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { state: 'running' },
    })).not.toThrow();
  });

  it('records bounded runtime task and delegation traces through the registry', async () => {
    const traceProjection = projection(256);
    const actor: FileActor = { clientId: 'runtime-task-delegation-trace-test', clientName: 'runtime-task-delegation-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_RUNTIME_REGISTRY_SENTINEL_SHOULD_NOT_LEAK';

    for (const [tool, input] of [
      ['task_create', { workspaceId: WORKSPACE_ID, executable: 'node', arguments: ['--version'], cwd: raw }],
      ['task_status', { workspaceId: WORKSPACE_ID, taskId: raw }],
      ['task_cancel', { workspaceId: WORKSPACE_ID, taskId: raw }],
      ['task_result', { workspaceId: WORKSPACE_ID, taskId: raw }],
      ['task_list', { workspaceId: WORKSPACE_ID }],
      ['delegate', { workspaceId: WORKSPACE_ID, instruction: raw }],
      ['delegate_status', { workspaceId: WORKSPACE_ID, delegateId: raw }],
      ['delegate_cancel', { workspaceId: WORKSPACE_ID, delegateId: raw }],
      ['delegate_result', { workspaceId: WORKSPACE_ID, delegateId: raw, taskId: 'inspect' }],
      ['parallel_delegate', { workspaceId: WORKSPACE_ID, tasks: [{ id: 'inspect', instruction: raw }] }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const taskEntries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['task.observation'] === 'tool_operation');
    expect(taskEntries).toHaveLength(5);
    for (const tool of ['task_create', 'task_status', 'task_cancel', 'task_result']) {
      const attributes = taskEntries.find((entry) => entry.attributes?.['task.tool'] === tool)?.attributes;
      expect(attributes, tool).toMatchObject({
        'task.operation': tool.replace('task_', ''),
        'task.outcome': 'ok',
        'task.executed': true,
      });
      expect(attributes?.['task.durationMs'], tool).toBeTypeOf('number');
    }
    expect(taskEntries.find((entry) => entry.attributes?.['task.tool'] === 'task_list')?.attributes).toMatchObject({
      'task.operation': 'list',
      'task.outcome': 'ok',
      'task.count': 0,
      'task.runningTasks': 0,
      'task.completedTasks': 0,
    });

    const swarmEntries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['swarm.observation'] === 'tool_operation');
    expect(swarmEntries).toHaveLength(5);
    for (const [tool, operation] of [
      ['delegate', 'start'],
      ['delegate_status', 'status'],
      ['delegate_cancel', 'cancel'],
      ['delegate_result', 'result'],
      ['parallel_delegate', 'start'],
    ] as const) {
      const attributes = swarmEntries.find((entry) => entry.attributes?.['swarm.tool'] === tool)?.attributes;
      expect(attributes, tool).toMatchObject({
        'swarm.operation': operation,
        'swarm.outcome': 'ok',
        'swarm.status': 'ready',
        'swarm.available': true,
        'swarm.ready': true,
        'swarm.executed': true,
      });
      expect(attributes?.['swarm.durationMs'], tool).toBeTypeOf('number');
    }
    expect(swarmEntries.find((entry) => entry.attributes?.['swarm.tool'] === 'delegate')?.attributes).toMatchObject({
      'swarm.state': 'running',
      'swarm.tasks': 0,
    });
    expect(swarmEntries.find((entry) => entry.attributes?.['swarm.tool'] === 'delegate_cancel')?.attributes).toMatchObject({
      'swarm.state': 'cancelled',
      'swarm.tasks': 0,
    });
    expect(swarmEntries.find((entry) => entry.attributes?.['swarm.tool'] === 'delegate_result')?.attributes).toMatchObject({
      'swarm.taskState': 'completed',
      'swarm.eof': true,
      'swarm.outputTruncated': false,
      'swarm.hasNextCursor': false,
    });
    const serialized = JSON.stringify([...taskEntries, ...swarmEntries]);
    for (const secret of [raw, '00000000-0000-4000-8000-000000000001', process.cwd(), '--version']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('Thai-RAG index lifecycle tool trace observations (#136)', () => {
  it('records bounded index, job-list and cancel metrics without raw provider fields or errors', () => {
    const traceProjection = projection();
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
      callId = `call-${toolName}`,
    ): void => {
      recordRagIndexOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-rag',
        executionGeneration: 4,
        isError,
        resultCode,
        durationMs: 21,
        result,
      });
    };

    record('rag_code_index', {
      content: [{ type: 'text', text: 'RAW_PROVIDER_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        result: 'code_index',
        canonical_binding: 'bound',
        data: {
          status: 'ok',
          data: {
            status: 'complete',
            cancelled: false,
            indexed: 2,
            skipped: 1,
            unchanged: 3,
            policy_skipped: 1,
            embed_fallbacks: 0,
            duration_s: 1.5,
            workspace: 'RAW_WORKSPACE_PATH_SHOULD_NOT_LEAK',
            generation_id: 'RAW_GENERATION_ID_SHOULD_NOT_LEAK',
            errors: { 'RAW_ERROR_PATH_SHOULD_NOT_LEAK': 'RAW_ERROR_TEXT_SHOULD_NOT_LEAK' },
            warnings: ['RAW_WARNING_SHOULD_NOT_LEAK'],
            lexical_only: false,
            vector_coverage: 'full',
            reconciliation: {
              reused_active_generation: true,
              stale_paths: ['RAW_STALE_PATH_SHOULD_NOT_LEAK'],
            },
          },
        },
      },
    });
    record('rag_index_job_list', {
      scope: 'index-jobs',
      totalRowCount: 5,
      matchingRowCount: 4,
      legacyRowCount: 1,
      returned: 4,
      jobs: [
        { jobId: 'RAW_JOB_ID_SHOULD_NOT_LEAK', workspaceId: WORKSPACE_ID, status: 'running', error: 'RAW_JOB_ERROR_SHOULD_NOT_LEAK' },
        { jobId: 'raw-job-2', workspaceId: WORKSPACE_ID, status: 'running' },
        { jobId: 'raw-job-3', workspaceId: WORKSPACE_ID, status: 'completed' },
        { jobId: 'raw-job-4', workspaceId: WORKSPACE_ID, status: 'failed' },
      ],
    });
    record('rag_cancel_index', {
      jobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      providerJobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      status: 'cancelling',
      indexedFiles: 7,
      totalFiles: 12,
      force: false,
      startedAt: '2026-08-31T00:00:00.000Z',
    });
    record('rag_index_status', {
      jobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      providerJobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      source: 'provider',
      status: 'done',
      indexedFiles: 4,
      skippedFiles: 2,
      totalFiles: 10,
      error: 'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
    });
    record('rag_index_status', {
      jobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      providerJobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      source: 'provider',
      status: 'error',
      indexedFiles: 1,
      totalFiles: 2,
      error: 'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
    }, false, 'SUCCESS', 'call-rag_index_status_error');
    record('rag_code_reconcile', {
      content: [{ type: 'text', text: 'RAW_RECONCILE_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        result: 'code_reconcile',
        data: {
          status: 'ok',
          data: {
            status: 'dry_run',
            dry_run: true,
            would_index: ['RAW_WOULD_INDEX_SHOULD_NOT_LEAK'],
            would_delete: ['RAW_WOULD_DELETE_SHOULD_NOT_LEAK'],
            stale_paths: ['RAW_STALE_PATH_SHOULD_NOT_LEAK'],
            reconciliation: {
              reused_active_generation: false,
              stale_paths: ['RAW_STALE_PATH_SHOULD_NOT_LEAK'],
            },
          },
        },
      },
    });
    record('rag_memory_reconcile', {
      content: [{
        type: 'text',
        text: JSON.stringify({
          status: 'ok',
          data: {
            status: 'dry_run',
            dry_run: true,
            would_index: ['RAW_MEMORY_PATH_SHOULD_NOT_LEAK'],
          },
        }),
      }],
    });
    record('rag_adopt_legacy_index', {
      content: [{ type: 'text', text: 'RAW_ADOPT_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        result: 'adoptable',
        data: {
          status: 'ok',
          adoption_status: 'adoptable',
          workspace_id: 'RAW_ADOPT_WORKSPACE_SHOULD_NOT_LEAK',
        },
      },
    });
    record('rag_code_reconcile', {
      status: 'failed',
      indexed_files: 3,
      error: 'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
    }, true, 'PROVIDER_UNAVAILABLE', 'call-rag_code_reconcile_error');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(9);
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_index')?.attributes).toMatchObject({
      'rag.observation': 'tool_operation',
      'rag.tool': 'rag_code_index',
      'rag.operation': 'code_index',
      'rag.outcome': 'ok',
      'rag.status': 'complete',
      'rag.durationMs': 21,
      'rag.indexed': 2,
      'rag.skipped': 1,
      'rag.unchanged': 3,
      'rag.policySkipped': 1,
      'rag.embedFallbacks': 0,
      'rag.providerDurationSeconds': 1.5,
      'rag.errorPaths': 1,
      'rag.warnings': 1,
      'rag.lexicalOnly': false,
      'rag.vectorCoverage': 'full',
      'rag.reusedActiveGeneration': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_index_job_list')?.attributes).toMatchObject({
      'rag.operation': 'index_job_list',
      'rag.jobs': 4,
      'rag.runningJobs': 2,
      'rag.cancellingJobs': 0,
      'rag.cancelledJobs': 0,
      'rag.completedJobs': 1,
      'rag.failedJobs': 1,
      'rag.interruptedJobs': 0,
      'rag.returned': 4,
      'rag.totalRowCount': 5,
      'rag.matchingRowCount': 4,
      'rag.legacyRowCount': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_cancel_index')?.attributes).toMatchObject({
      'rag.operation': 'cancel_index',
      'rag.status': 'cancelling',
      'rag.indexedFiles': 7,
      'rag.totalFiles': 12,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_index_status')?.attributes).toMatchObject({
      'rag.operation': 'index_status',
      'rag.status': 'done',
      'rag.indexedFiles': 4,
      'rag.totalFiles': 10,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_index_status_error')?.attributes).toMatchObject({
      'rag.operation': 'index_status',
      'rag.status': 'error',
      'rag.indexedFiles': 1,
      'rag.totalFiles': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_reconcile')?.attributes).toMatchObject({
      'rag.operation': 'code_reconcile',
      'rag.outcome': 'ok',
      'rag.status': 'dry_run',
      'rag.dryRun': true,
      'rag.wouldIndex': 1,
      'rag.wouldDelete': 1,
      'rag.stalePaths': 1,
      'rag.reusedActiveGeneration': false,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_memory_reconcile')?.attributes).toMatchObject({
      'rag.operation': 'memory_reconcile',
      'rag.outcome': 'ok',
      'rag.status': 'dry_run',
      'rag.dryRun': true,
      'rag.wouldIndex': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_adopt_legacy_index')?.attributes).toMatchObject({
      'rag.operation': 'adopt_legacy_index',
      'rag.outcome': 'ok',
      'rag.status': 'ok',
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-rag_code_reconcile_error');
    expect(errorEntry?.attributes).toMatchObject({
      'rag.operation': 'code_reconcile',
      'rag.outcome': 'error',
      'rag.resultCode': 'PROVIDER_UNAVAILABLE',
    });
    expect(errorEntry?.attributes).not.toHaveProperty('rag.status');
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_index')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-rag',
      executionGeneration: 4,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_WORKSPACE_PATH_SHOULD_NOT_LEAK',
      'RAW_GENERATION_ID_SHOULD_NOT_LEAK',
      'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
      'RAW_ERROR_TEXT_SHOULD_NOT_LEAK',
      'RAW_WARNING_SHOULD_NOT_LEAK',
      'RAW_STALE_PATH_SHOULD_NOT_LEAK',
      'RAW_JOB_ID_SHOULD_NOT_LEAK',
      'RAW_JOB_ERROR_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
      'RAW_WOULD_INDEX_SHOULD_NOT_LEAK',
      'RAW_WOULD_DELETE_SHOULD_NOT_LEAK',
      'RAW_MEMORY_PATH_SHOULD_NOT_LEAK',
      'RAW_ADOPT_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_CONTENT_SHOULD_NOT_LEAK',
      'RAW_RECONCILE_CONTENT_SHOULD_NOT_LEAK',
      'RAW_ADOPT_CONTENT_SHOULD_NOT_LEAK',
      'raw-job-2',
      'raw-job-3',
      'raw-job-4',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, non-index tools and statuses outside the allowlist', () => {
    const traceProjection = projection();
    recordRagIndexOperationTrace({
      projection: traceProjection,
      toolName: 'rag_code_index',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'indexed' },
    });
    expect(traceProjection.size).toBe(0);

    recordRagIndexOperationTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'indexed' },
    });
    expect(traceProjection.size).toBe(0);

    recordRagIndexOperationTrace({
      projection: traceProjection,
      toolName: 'rag_code_index',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-status',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'RAW_STATUS_SHOULD_NOT_LEAK',
        vector_coverage: 'RAW_COVERAGE_SHOULD_NOT_LEAK',
        indexed: -1,
        duration_s: Number.NaN,
      },
    });
    const [entry] = traceProjection.byTraceId(TRACE_ID);
    expect(entry?.attributes).not.toHaveProperty('rag.status');
    expect(entry?.attributes).not.toHaveProperty('rag.vectorCoverage');
    expect(entry?.attributes).not.toHaveProperty('rag.indexed');
    expect(entry?.attributes).not.toHaveProperty('rag.providerDurationSeconds');
    expect(JSON.stringify(entry)).not.toContain('RAW_STATUS_SHOULD_NOT_LEAK');
    expect(JSON.stringify(entry)).not.toContain('RAW_COVERAGE_SHOULD_NOT_LEAK');

    expect(() => recordRagIndexOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'rag_code_index',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'indexed' },
    })).not.toThrow();
  });

  it('records bounded RAG index traces through the registry', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'rag-index-trace-test', clientName: 'rag-index-trace-test' };
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string): Promise<ReturnType<typeof ok>> {
          if (tool === 'index_status') {
            return ok({
              jobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
              workspaceId: WORKSPACE_ID,
              providerJobId: 'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
              status: 'running',
              indexedFiles: 4,
              totalFiles: 9,
              force: true,
              startedAt: '2026-08-31T00:00:00.000Z',
              error: 'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
            });
          }
          if (tool === 'code_index') {
            return ok({
              content: [{ type: 'text', text: 'RAW_PROVIDER_CONTENT_SHOULD_NOT_LEAK' }],
              structuredContent: {
                result: 'code_index',
                data: {
                  status: 'ok',
                  data: {
                    status: 'complete',
                    indexed: 2,
                    skipped: 1,
                    unchanged: 3,
                    duration_s: 0.5,
                    workspace: 'RAW_PROVIDER_PATH_SHOULD_NOT_LEAK',
                    generation_id: 'RAW_PROVIDER_GENERATION_SHOULD_NOT_LEAK',
                  },
                },
              },
            });
          }
          return ok({});
        },
      },
      ragIndexJobList: async () => ({
        jobs: [{
          jobId: 'RAW_JOB_ID_SHOULD_NOT_LEAK',
          workspaceId: WORKSPACE_ID,
          status: 'completed',
          force: false,
          startedAt: '2026-08-31T00:00:00.000Z',
          error: 'RAW_JOB_ERROR_SHOULD_NOT_LEAK',
        }],
        totalRowCount: 1,
        matchingRowCount: 1,
        legacyRowCount: 0,
      }),
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });

    expect((await registry.invoke('rag_index_status', {
      workspaceId: WORKSPACE_ID,
      jobId: 'RAW_REQUEST_JOB_ID_SHOULD_NOT_LEAK',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('rag_index_job_list', {
      workspaceId: WORKSPACE_ID,
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('rag_code_index', {
      workspaceId: WORKSPACE_ID,
      background: false,
      userConfirmed: true,
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['rag.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.attributes?.['rag.operation'] === 'index_status')?.attributes).toMatchObject({
      'rag.tool': 'rag_index_status',
      'rag.outcome': 'ok',
      'rag.status': 'running',
      'rag.indexedFiles': 4,
      'rag.totalFiles': 9,
    });
    expect(entries.find((entry) => entry.attributes?.['rag.operation'] === 'code_index')?.attributes).toMatchObject({
      'rag.tool': 'rag_code_index',
      'rag.outcome': 'ok',
      'rag.status': 'complete',
      'rag.indexed': 2,
      'rag.skipped': 1,
      'rag.unchanged': 3,
      'rag.providerDurationSeconds': 0.5,
    });
    expect(entries.find((entry) => entry.attributes?.['rag.operation'] === 'index_job_list')?.attributes).toMatchObject({
      'rag.tool': 'rag_index_job_list',
      'rag.jobs': 1,
      'rag.completedJobs': 1,
      'rag.returned': 1,
      'rag.totalRowCount': 1,
      'rag.matchingRowCount': 1,
      'rag.legacyRowCount': 0,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_PROVIDER_JOB_ID_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_ERROR_SHOULD_NOT_LEAK',
      'RAW_JOB_ID_SHOULD_NOT_LEAK',
      'RAW_JOB_ERROR_SHOULD_NOT_LEAK',
      'RAW_REQUEST_JOB_ID_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('Thai-RAG retrieval and memory tool trace observations (#136)', () => {
  it('records bounded retrieval and memory metrics without raw provider fields or errors', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
      callId = `call-${toolName}`,
    ): void => {
      recordRagRetrievalOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-rag-retrieval',
        executionGeneration: 3,
        isError,
        resultCode,
        durationMs: 17,
        result,
      });
    };

    record('rag_recall', {
      status: 'ok',
      data: 'RAW_RECALL_TEXT_SHOULD_NOT_LEAK',
      warnings: ['RAW_WARNING_SHOULD_NOT_LEAK'],
    });
    record('rag_remember', {
      status: 'degraded',
      data: 'RAW_REMEMBER_TEXT_SHOULD_NOT_LEAK',
      warnings: ['RAW_REMEMBER_WARNING_SHOULD_NOT_LEAK'],
    });
    record('workspace_memory_record', {
      content: [{ type: 'text', text: 'RAW_MEMORY_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'degraded',
        data: {
          status: 'degraded',
          event_type: 'decision',
          workspace_id: 'RAW_MEMORY_WORKSPACE_SHOULD_NOT_LEAK',
          content: 'RAW_MEMORY_BODY_SHOULD_NOT_LEAK',
          summary: 'RAW_MEMORY_SUMMARY_SHOULD_NOT_LEAK',
          tags: ['RAW_TAG_SHOULD_NOT_LEAK', 'decision'],
          vector_state: 'failed_retryable',
          warnings: ['RAW_MEMORY_WARNING_SHOULD_NOT_LEAK'],
        },
      },
    });
    record('rag_forget', {
      status: 'ok',
      data: 'RAW_FORGET_TEXT_SHOULD_NOT_LEAK',
      warnings: [],
    });
    record('rag_pre_edit_context', {
      content: [{ type: 'text', text: 'RAW_PRE_EDIT_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'review_required',
        data: {
          status: 'review_required',
          file_path: 'RAW_PRE_EDIT_PATH_SHOULD_NOT_LEAK',
          workspace: 'RAW_PRE_EDIT_WORKSPACE_SHOULD_NOT_LEAK',
          evidence: {
            storage: 'ready',
            code_index: 'available',
            cpg: 'available',
            semantic: 'available',
            channels: { raw: 'RAW_EVIDENCE_SHOULD_NOT_LEAK' },
          },
          can_proceed: false,
          evidence_state: 'constraints_found',
          evidence_fresh: false,
          constraints: [
            { content: 'RAW_CONSTRAINT_1_SHOULD_NOT_LEAK', turn_id: 'RAW_ID_1_SHOULD_NOT_LEAK' },
            { content: 'RAW_CONSTRAINT_2_SHOULD_NOT_LEAK', turn_id: 'RAW_ID_2_SHOULD_NOT_LEAK' },
          ],
          code_context: { file_path: 'RAW_CONTEXT_PATH_SHOULD_NOT_LEAK', content: 'RAW_CONTEXT_SHOULD_NOT_LEAK' },
          blast_radius: { callers: ['RAW_CALLER_SHOULD_NOT_LEAK'] },
          target_sha256: 'RAW_TARGET_SHA_SHOULD_NOT_LEAK',
        },
      },
    });
    record('rag_code_search', {
      content: [{ type: 'text', text: 'RAW_SEARCH_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'degraded',
        data: {
          query: 'RAW_QUERY_SHOULD_NOT_LEAK',
          workspace_id: 'RAW_SEARCH_WORKSPACE_SHOULD_NOT_LEAK',
          items: [
            { parent_id: 'RAW_DOC_1_SHOULD_NOT_LEAK', file_path: 'RAW_PATH_1_SHOULD_NOT_LEAK', content: 'RAW_ITEM_1_SHOULD_NOT_LEAK' },
            { parent_id: 'RAW_DOC_2_SHOULD_NOT_LEAK', file_path: 'RAW_PATH_2_SHOULD_NOT_LEAK', content: 'RAW_ITEM_2_SHOULD_NOT_LEAK' },
          ],
          vector_rescue: {
            mode: 'always',
            reason: 'RAW_REASON_SHOULD_NOT_LEAK',
            consult_requested: true,
            incompatible: true,
            consulted: false,
            skipped: 'RAW_SKIPPED_SHOULD_NOT_LEAK',
            lexical_matches: 3,
            vector_matches: 0,
            semantic_error: 'RAW_RESCUE_SEMANTIC_ERROR_SHOULD_NOT_LEAK',
          },
          warnings: ['RAW_SEARCH_WARNING_SHOULD_NOT_LEAK'],
          semantic_error: 'RAW_SEMANTIC_ERROR_SHOULD_NOT_LEAK',
        },
      },
    });
    record('rag_code_context', {
      content: [{ type: 'text', text: 'RAW_CODE_CONTEXT_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'ok',
        data: {
          file_path: 'RAW_CODE_CONTEXT_PATH_SHOULD_NOT_LEAK',
          line_number: 10,
          workspace_id: 'RAW_CODE_CONTEXT_WORKSPACE_SHOULD_NOT_LEAK',
          context: {
            file_path: 'RAW_CODE_CONTEXT_PATH_SHOULD_NOT_LEAK',
            start_line: 10,
            end_line: 14,
            symbol_name: 'RAW_SYMBOL_SHOULD_NOT_LEAK',
            content: 'RAW_CODE_CONTEXT_BODY_SHOULD_NOT_LEAK',
            truncated: true,
          },
        },
      },
    });
    record('rag_code_blast_radius', {
      content: [{ type: 'text', text: 'RAW_BLAST_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'ok',
        data: {
          symbol_name: 'RAW_BLAST_SYMBOL_SHOULD_NOT_LEAK',
          workspace_id: 'RAW_BLAST_WORKSPACE_SHOULD_NOT_LEAK',
          callers: [
            { source_symbol: 'RAW_CALLER_1_SHOULD_NOT_LEAK', source_file: 'RAW_CALLER_PATH_SHOULD_NOT_LEAK' },
            { source_symbol: 'RAW_CALLER_2_SHOULD_NOT_LEAK', source_file: 'RAW_CALLER_PATH_SHOULD_NOT_LEAK' },
          ],
          callees: [{ target_symbol: 'RAW_CALLEE_SHOULD_NOT_LEAK' }],
          impacted_files: ['RAW_IMPACTED_PATH_SHOULD_NOT_LEAK'],
          identity: {
            ambiguous: true,
            seeds: ['RAW_SEED_1_SHOULD_NOT_LEAK', 'RAW_SEED_2_SHOULD_NOT_LEAK'],
            heuristic_excluded: 4,
            raw: 'RAW_IDENTITY_SHOULD_NOT_LEAK',
          },
        },
      },
    });
    record('rag_resolve_constraint', {
      content: [{ type: 'text', text: 'RAW_RESOLVE_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'ok',
        data: {
          status: 'already_resolved',
          turn_id: 'RAW_TURN_ID_SHOULD_NOT_LEAK',
          workspace_id: 'RAW_RESOLVE_WORKSPACE_SHOULD_NOT_LEAK',
          event_type: 'constraint',
          resolved_at: 'RAW_RESOLVED_AT_SHOULD_NOT_LEAK',
          resolved_by: 'RAW_RESOLVER_SHOULD_NOT_LEAK',
          resolution: 'RAW_RESOLUTION_SHOULD_NOT_LEAK',
          evidence: 'RAW_EVIDENCE_SHOULD_NOT_LEAK',
          applied: false,
        },
      },
    });
    record('rag_get_event', {
      content: [{ type: 'text', text: 'RAW_EVENT_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: {
        status: 'ok',
        turn_id: 'RAW_TURN_ID_SHOULD_NOT_LEAK',
        workspace_id: 'RAW_EVENT_WORKSPACE_SHOULD_NOT_LEAK',
        role: 'event',
        event_type: 'constraint',
        content: 'RAW_EVENT_BODY_SHOULD_NOT_LEAK',
        summary: 'RAW_EVENT_SUMMARY_SHOULD_NOT_LEAK',
        tags: 'RAW_EVENT_TAG_SHOULD_NOT_LEAK,constraint',
        created_at: 'RAW_CREATED_AT_SHOULD_NOT_LEAK',
        resolved_at: '2026-08-31T00:00:00.000Z',
        resolved_by: 'RAW_RESOLVER_SHOULD_NOT_LEAK',
        resolution: 'RAW_RESOLUTION_SHOULD_NOT_LEAK',
        evidence: 'RAW_EVIDENCE_SHOULD_NOT_LEAK',
      },
    });
    record('rag_get_event', {
      status: 'not_found',
      code: 'event_not_found',
      turn_id: 'RAW_TURN_ID_SHOULD_NOT_LEAK',
      workspace_id: 'RAW_EVENT_WORKSPACE_SHOULD_NOT_LEAK',
    }, false, 'SUCCESS', 'call-rag_get_event_not_found');
    record('rag_code_search', {
      status: 'degraded',
      data: {
        query: 'RAW_ERROR_QUERY_SHOULD_NOT_LEAK',
        items: [{ file_path: 'RAW_ERROR_PATH_SHOULD_NOT_LEAK', content: 'RAW_ERROR_ITEM_SHOULD_NOT_LEAK' }],
      },
    }, true, 'PROVIDER_UNAVAILABLE', 'call-rag_code_search_error');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(12);
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_recall')?.attributes).toMatchObject({
      'rag.observation': 'tool_operation',
      'rag.tool': 'rag_recall',
      'rag.operation': 'recall',
      'rag.outcome': 'ok',
      'rag.status': 'ok',
      'rag.durationMs': 17,
      'rag.warnings': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_remember')?.attributes).toMatchObject({
      'rag.operation': 'remember',
      'rag.status': 'degraded',
      'rag.warnings': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-workspace_memory_record')?.attributes).toMatchObject({
      'rag.tool': 'workspace_memory_record',
      'rag.operation': 'record_event',
      'rag.status': 'degraded',
      'rag.vectorState': 'failed_retryable',
      'rag.eventType': 'decision',
      'rag.tags': 2,
      'rag.warnings': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_forget')?.attributes).toMatchObject({
      'rag.operation': 'forget',
      'rag.status': 'ok',
      'rag.warnings': 0,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_pre_edit_context')?.attributes).toMatchObject({
      'rag.operation': 'pre_edit_context',
      'rag.status': 'review_required',
      'rag.evidenceState': 'constraints_found',
      'rag.canProceed': false,
      'rag.evidenceFresh': false,
      'rag.constraints': 2,
      'rag.codeContextPresent': true,
      'rag.blastRadiusPresent': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_search')?.attributes).toMatchObject({
      'rag.operation': 'code_search',
      'rag.status': 'degraded',
      'rag.items': 2,
      'rag.vectorRescueMode': 'always',
      'rag.vectorRescueRequested': true,
      'rag.vectorRescueConsulted': false,
      'rag.vectorRescueIncompatible': true,
      'rag.vectorRescueSkipped': true,
      'rag.lexicalMatches': 3,
      'rag.vectorMatches': 0,
      'rag.semanticDegraded': true,
      'rag.warnings': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_context')?.attributes).toMatchObject({
      'rag.operation': 'code_context',
      'rag.status': 'ok',
      'rag.contextPresent': true,
      'rag.contextTruncated': true,
      'rag.contextLines': 5,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_blast_radius')?.attributes).toMatchObject({
      'rag.operation': 'code_blast_radius',
      'rag.status': 'ok',
      'rag.callers': 2,
      'rag.callees': 1,
      'rag.impactedFiles': 1,
      'rag.ambiguous': true,
      'rag.seeds': 2,
      'rag.heuristicExcluded': 4,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_resolve_constraint')?.attributes).toMatchObject({
      'rag.operation': 'resolve_event',
      'rag.status': 'already_resolved',
      'rag.applied': false,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_get_event')?.attributes).toMatchObject({
      'rag.operation': 'get_event',
      'rag.status': 'ok',
      'rag.eventType': 'constraint',
      'rag.tags': 2,
      'rag.resolved': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_get_event_not_found')?.attributes).toMatchObject({
      'rag.operation': 'get_event',
      'rag.status': 'not_found',
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_get_event_not_found')?.attributes).not.toHaveProperty('rag.resolved');
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-rag_code_search_error');
    expect(errorEntry?.attributes).toMatchObject({
      'rag.operation': 'code_search',
      'rag.outcome': 'error',
      'rag.resultCode': 'PROVIDER_UNAVAILABLE',
    });
    expect(errorEntry?.attributes).not.toHaveProperty('rag.status');
    expect(errorEntry?.attributes).not.toHaveProperty('rag.items');
    expect(entries.find((entry) => entry.context.toolCallId === 'call-rag_code_search')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-rag-retrieval',
      executionGeneration: 3,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_RECALL_TEXT_SHOULD_NOT_LEAK',
      'RAW_WARNING_SHOULD_NOT_LEAK',
      'RAW_REMEMBER_TEXT_SHOULD_NOT_LEAK',
      'RAW_REMEMBER_WARNING_SHOULD_NOT_LEAK',
      'RAW_MEMORY_CONTENT_SHOULD_NOT_LEAK',
      'RAW_MEMORY_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_MEMORY_BODY_SHOULD_NOT_LEAK',
      'RAW_MEMORY_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_TAG_SHOULD_NOT_LEAK',
      'RAW_MEMORY_WARNING_SHOULD_NOT_LEAK',
      'RAW_FORGET_TEXT_SHOULD_NOT_LEAK',
      'RAW_PRE_EDIT_CONTENT_SHOULD_NOT_LEAK',
      'RAW_PRE_EDIT_PATH_SHOULD_NOT_LEAK',
      'RAW_PRE_EDIT_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_EVIDENCE_SHOULD_NOT_LEAK',
      'RAW_CONSTRAINT_1_SHOULD_NOT_LEAK',
      'RAW_CONSTRAINT_2_SHOULD_NOT_LEAK',
      'RAW_ID_1_SHOULD_NOT_LEAK',
      'RAW_ID_2_SHOULD_NOT_LEAK',
      'RAW_CONTEXT_PATH_SHOULD_NOT_LEAK',
      'RAW_CONTEXT_SHOULD_NOT_LEAK',
      'RAW_CALLER_SHOULD_NOT_LEAK',
      'RAW_TARGET_SHA_SHOULD_NOT_LEAK',
      'RAW_SEARCH_CONTENT_SHOULD_NOT_LEAK',
      'RAW_QUERY_SHOULD_NOT_LEAK',
      'RAW_SEARCH_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_DOC_1_SHOULD_NOT_LEAK',
      'RAW_DOC_2_SHOULD_NOT_LEAK',
      'RAW_PATH_1_SHOULD_NOT_LEAK',
      'RAW_PATH_2_SHOULD_NOT_LEAK',
      'RAW_ITEM_1_SHOULD_NOT_LEAK',
      'RAW_ITEM_2_SHOULD_NOT_LEAK',
      'RAW_REASON_SHOULD_NOT_LEAK',
      'RAW_SKIPPED_SHOULD_NOT_LEAK',
      'RAW_RESCUE_SEMANTIC_ERROR_SHOULD_NOT_LEAK',
      'RAW_SEARCH_WARNING_SHOULD_NOT_LEAK',
      'RAW_SEMANTIC_ERROR_SHOULD_NOT_LEAK',
      'RAW_CODE_CONTEXT_CONTENT_SHOULD_NOT_LEAK',
      'RAW_CODE_CONTEXT_PATH_SHOULD_NOT_LEAK',
      'RAW_CODE_CONTEXT_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_SYMBOL_SHOULD_NOT_LEAK',
      'RAW_CODE_CONTEXT_BODY_SHOULD_NOT_LEAK',
      'RAW_BLAST_CONTENT_SHOULD_NOT_LEAK',
      'RAW_BLAST_SYMBOL_SHOULD_NOT_LEAK',
      'RAW_BLAST_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_CALLER_1_SHOULD_NOT_LEAK',
      'RAW_CALLER_2_SHOULD_NOT_LEAK',
      'RAW_CALLER_PATH_SHOULD_NOT_LEAK',
      'RAW_CALLEE_SHOULD_NOT_LEAK',
      'RAW_IMPACTED_PATH_SHOULD_NOT_LEAK',
      'RAW_SEED_1_SHOULD_NOT_LEAK',
      'RAW_SEED_2_SHOULD_NOT_LEAK',
      'RAW_IDENTITY_SHOULD_NOT_LEAK',
      'RAW_RESOLVE_CONTENT_SHOULD_NOT_LEAK',
      'RAW_TURN_ID_SHOULD_NOT_LEAK',
      'RAW_RESOLVE_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_RESOLVED_AT_SHOULD_NOT_LEAK',
      'RAW_RESOLVER_SHOULD_NOT_LEAK',
      'RAW_RESOLUTION_SHOULD_NOT_LEAK',
      'RAW_EVENT_CONTENT_SHOULD_NOT_LEAK',
      'RAW_EVENT_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_EVENT_BODY_SHOULD_NOT_LEAK',
      'RAW_EVENT_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_EVENT_TAG_SHOULD_NOT_LEAK',
      'RAW_CREATED_AT_SHOULD_NOT_LEAK',
      'RAW_ERROR_QUERY_SHOULD_NOT_LEAK',
      'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
      'RAW_ERROR_ITEM_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, non-retrieval tools and values outside allowlists', () => {
    const traceProjection = projection();
    recordRagRetrievalOperationTrace({
      projection: traceProjection,
      toolName: 'rag_recall',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ok' },
    });
    expect(traceProjection.size).toBe(0);

    recordRagRetrievalOperationTrace({
      projection: traceProjection,
      toolName: 'rag_code_index',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ok' },
    });
    expect(traceProjection.size).toBe(0);

    recordRagRetrievalOperationTrace({
      projection: traceProjection,
      toolName: 'rag_pre_edit_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-pre-edit',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'RAW_STATUS_SHOULD_NOT_LEAK',
        evidence_state: 'RAW_STATE_SHOULD_NOT_LEAK',
        can_proceed: 'yes',
        evidence_fresh: 1,
        constraints: 'RAW_CONSTRAINTS_SHOULD_NOT_LEAK',
        code_context: 'RAW_CONTEXT_SHOULD_NOT_LEAK',
        blast_radius: [],
      },
    });
    recordRagRetrievalOperationTrace({
      projection: traceProjection,
      toolName: 'rag_code_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-search',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        items: 'RAW_ITEMS_SHOULD_NOT_LEAK',
        vector_rescue: {
          mode: 'RAW_MODE_SHOULD_NOT_LEAK',
          consult_requested: 'yes',
          consulted: 'no',
          incompatible: 1,
          skipped: 5,
          lexical_matches: -1,
          vector_matches: Number.NaN,
        },
      },
    });
    recordRagRetrievalOperationTrace({
      projection: traceProjection,
      toolName: 'rag_recall',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-result',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    const preEdit = entries.find((entry) => entry.context.toolCallId === 'unsafe-pre-edit');
    expect(preEdit?.attributes).not.toHaveProperty('rag.status');
    expect(preEdit?.attributes).not.toHaveProperty('rag.evidenceState');
    expect(preEdit?.attributes).not.toHaveProperty('rag.canProceed');
    expect(preEdit?.attributes).not.toHaveProperty('rag.evidenceFresh');
    expect(preEdit?.attributes).not.toHaveProperty('rag.constraints');
    expect(preEdit?.attributes).toMatchObject({
      'rag.codeContextPresent': false,
      'rag.blastRadiusPresent': false,
    });
    const search = entries.find((entry) => entry.context.toolCallId === 'unsafe-search');
    expect(search?.attributes).not.toHaveProperty('rag.items');
    expect(search?.attributes).not.toHaveProperty('rag.vectorRescueMode');
    expect(search?.attributes).not.toHaveProperty('rag.vectorRescueRequested');
    expect(search?.attributes).not.toHaveProperty('rag.vectorRescueConsulted');
    expect(search?.attributes).not.toHaveProperty('rag.vectorRescueIncompatible');
    expect(search?.attributes).not.toHaveProperty('rag.lexicalMatches');
    expect(search?.attributes).not.toHaveProperty('rag.vectorMatches');
    expect(entries.find((entry) => entry.context.toolCallId === 'malformed-result')?.attributes).not.toHaveProperty('rag.status');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_STATUS_SHOULD_NOT_LEAK',
      'RAW_STATE_SHOULD_NOT_LEAK',
      'RAW_CONSTRAINTS_SHOULD_NOT_LEAK',
      'RAW_CONTEXT_SHOULD_NOT_LEAK',
      'RAW_ITEMS_SHOULD_NOT_LEAK',
      'RAW_MODE_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordRagRetrievalOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'rag_recall',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ok' },
    })).not.toThrow();
  });

  it('records bounded RAG retrieval traces through the registry', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'rag-retrieval-trace-test', clientName: 'rag-retrieval-trace-test' };
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string): Promise<ReturnType<typeof ok>> {
          if (tool === 'code_search') {
            return ok({
              content: [{ type: 'text', text: 'RAW_PROVIDER_CONTENT_SHOULD_NOT_LEAK' }],
              structuredContent: {
                status: 'ok',
                data: {
                  query: 'RAW_QUERY_SHOULD_NOT_LEAK',
                  workspace_id: 'RAW_PROVIDER_WORKSPACE_SHOULD_NOT_LEAK',
                  items: [{
                    parent_id: 'RAW_DOC_ID_SHOULD_NOT_LEAK',
                    file_path: 'RAW_FILE_PATH_SHOULD_NOT_LEAK',
                    content: 'RAW_ITEM_CONTENT_SHOULD_NOT_LEAK',
                  }],
                  vector_rescue: {
                    mode: 'auto',
                    reason: 'RAW_REASON_SHOULD_NOT_LEAK',
                    consult_requested: false,
                    incompatible: false,
                    consulted: false,
                    skipped: null,
                    lexical_matches: 1,
                    vector_matches: 0,
                    semantic_error: null,
                  },
                  warnings: [],
                  semantic_error: null,
                },
              },
            });
          }
          if (tool === 'record_event') {
            return ok({
              content: [{ type: 'text', text: 'RAW_RECORDED_CONTENT_SHOULD_NOT_LEAK' }],
              structuredContent: {
                status: 'ok',
                data: {
                  event_type: 'decision',
                  workspace_id: 'RAW_PROVIDER_WORKSPACE_SHOULD_NOT_LEAK',
                  content: 'RAW_RECORDED_BODY_SHOULD_NOT_LEAK',
                  summary: 'RAW_RECORDED_SUMMARY_SHOULD_NOT_LEAK',
                  tags: ['decision'],
                  vector_state: 'ready',
                },
              },
            });
          }
          if (tool === 'get_event') {
            return ok({
              status: 'ok',
              turn_id: 'RAW_TURN_ID_SHOULD_NOT_LEAK',
              workspace_id: 'RAW_PROVIDER_WORKSPACE_SHOULD_NOT_LEAK',
              role: 'event',
              event_type: 'constraint',
              content: 'RAW_EVENT_BODY_SHOULD_NOT_LEAK',
              tags: 'constraint',
              resolved_at: null,
              resolved_by: null,
              resolution: null,
              evidence: null,
            });
          }
          return ok({});
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });

    expect((await registry.invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'RAW_REQUEST_QUERY_SHOULD_NOT_LEAK',
      topK: 3,
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('workspace_memory_record', {
      workspaceId: WORKSPACE_ID,
      name: 'RAW_MEMORY_NAME_SHOULD_NOT_LEAK',
      observations: ['RAW_OBSERVATION_SHOULD_NOT_LEAK'],
      userConfirmed: true,
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);
    expect((await registry.invoke('rag_get_event', {
      workspaceId: WORKSPACE_ID,
      turnId: 'RAW_REQUEST_TURN_ID_SHOULD_NOT_LEAK',
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT })).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['rag.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.attributes?.['rag.tool'] === 'rag_code_search')?.attributes).toMatchObject({
      'rag.operation': 'code_search',
      'rag.outcome': 'ok',
      'rag.status': 'ok',
      'rag.items': 1,
      'rag.vectorRescueMode': 'auto',
      'rag.vectorRescueRequested': false,
      'rag.vectorRescueConsulted': false,
      'rag.vectorRescueIncompatible': false,
      'rag.lexicalMatches': 1,
      'rag.vectorMatches': 0,
      'rag.semanticDegraded': false,
      'rag.warnings': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['rag.tool'] === 'workspace_memory_record')?.attributes).toMatchObject({
      'rag.operation': 'record_event',
      'rag.status': 'ok',
      'rag.vectorState': 'ready',
      'rag.eventType': 'decision',
      'rag.tags': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['rag.tool'] === 'rag_get_event')?.attributes).toMatchObject({
      'rag.operation': 'get_event',
      'rag.status': 'ok',
      'rag.eventType': 'constraint',
      'rag.tags': 1,
      'rag.resolved': false,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_PROVIDER_CONTENT_SHOULD_NOT_LEAK',
      'RAW_QUERY_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_DOC_ID_SHOULD_NOT_LEAK',
      'RAW_FILE_PATH_SHOULD_NOT_LEAK',
      'RAW_ITEM_CONTENT_SHOULD_NOT_LEAK',
      'RAW_REASON_SHOULD_NOT_LEAK',
      'RAW_RECORDED_CONTENT_SHOULD_NOT_LEAK',
      'RAW_RECORDED_BODY_SHOULD_NOT_LEAK',
      'RAW_RECORDED_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_TURN_ID_SHOULD_NOT_LEAK',
      'RAW_EVENT_BODY_SHOULD_NOT_LEAK',
      'RAW_REQUEST_QUERY_SHOULD_NOT_LEAK',
      'RAW_MEMORY_NAME_SHOULD_NOT_LEAK',
      'RAW_OBSERVATION_SHOULD_NOT_LEAK',
      'RAW_REQUEST_TURN_ID_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('bounded context broker lifecycle tool traces (#136)', () => {
  it('records bounded capsule, lease and reclaim metrics without raw fields or ids', () => {
    const traceProjection = projection();
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordContextBrokerOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-context',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 9,
        result,
      });
    };
    const evidenceRef = {
      refId: 'RAW_EVIDENCE_ID_SHOULD_NOT_LEAK',
      kind: 'doc',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: 'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
    };

    record('context_broker_put_capsule', {
      capsuleId: 'RAW_CAPSULE_ID_SHOULD_NOT_LEAK',
      schemaVersion: 1,
      audience: 'primary',
      projectId: 'RAW_PROJECT_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      executionGeneration: 2,
      delegationDepth: 0,
      objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      constraints: ['RAW_CONSTRAINT_SHOULD_NOT_LEAK', 'second'],
      authorityActions: ['read', 'edit'],
      evidenceRefs: [evidenceRef, { ...evidenceRef, refId: 'RAW_RESTRICTED_ID_SHOULD_NOT_LEAK', restricted: true }],
      tokenBudget: 1200,
    });
    record('context_broker_delegate', {
      capsuleId: 'RAW_CHILD_CAPSULE_SHOULD_NOT_LEAK',
      schemaVersion: 1,
      audience: 'delegated',
      projectId: 'RAW_PROJECT_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      executionGeneration: 2,
      delegationId: 'RAW_DELEGATION_ID_SHOULD_NOT_LEAK',
      parentCapsuleId: 'RAW_PARENT_CAPSULE_SHOULD_NOT_LEAK',
      delegationDepth: 1,
      objective: 'RAW_CHILD_OBJECTIVE_SHOULD_NOT_LEAK',
      constraints: [],
      authorityActions: ['read'],
      evidenceRefs: [evidenceRef],
      tokenBudget: 400,
    });
    record('context_broker_complete_delegation', {
      mergedEvidenceRefs: [evidenceRef, { ...evidenceRef, refId: 'RAW_MERGED_ID_SHOULD_NOT_LEAK' }],
      releasedLeaseCount: 2,
    });
    record('context_broker_acquire_lease', {
      leaseId: 'RAW_LEASE_ID_SHOULD_NOT_LEAK',
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      acquiredAtMs: 1,
      expiresAtMs: 2,
      capsuleIds: ['RAW_CAPSULE_ID_SHOULD_NOT_LEAK'],
      evidenceRefIds: [],
    });
    record('context_broker_renew_lease', {
      leaseId: 'RAW_LEASE_ID_SHOULD_NOT_LEAK',
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      workspaceId: WORKSPACE_ID,
      acquiredAtMs: 1,
      capsuleIds: ['RAW_CAPSULE_ID_SHOULD_NOT_LEAK'],
      evidenceRefIds: ['RAW_EVIDENCE_ID_SHOULD_NOT_LEAK'],
    });
    record('context_broker_release_lease', { released: true });
    record('context_broker_release_leases_by_owner', { removed: 3 });
    record('context_broker_reclaim', {
      plan: {
        reclaimableCapsuleIds: ['RAW_CAPSULE_ID_SHOULD_NOT_LEAK'],
        reclaimableEvidenceRefIds: ['RAW_EVIDENCE_ID_SHOULD_NOT_LEAK'],
        blockedCapsules: [{ id: 'RAW_BLOCKED_CAPSULE_SHOULD_NOT_LEAK', leaseIds: ['RAW_LEASE_ID_SHOULD_NOT_LEAK'] }],
        blockedEvidenceRefs: [],
      },
      removedCapsuleIds: ['RAW_REMOVED_CAPSULE_SHOULD_NOT_LEAK'],
      removedLeaseCount: 1,
    });
    record('context_broker_delegate', { error: 'RAW_ERROR_SHOULD_NOT_LEAK' }, true, 'INVALID_INPUT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(9);
    expect(entries.find((entry) => entry.attributes?.['contextBroker.tool'] === 'context_broker_put_capsule')?.attributes).toMatchObject({
      'contextBroker.observation': 'tool_operation',
      'contextBroker.operation': 'put_capsule',
      'contextBroker.outcome': 'ok',
      'contextBroker.durationMs': 9,
      'contextBroker.audience': 'primary',
      'contextBroker.delegationDepth': 0,
      'contextBroker.constraints': 2,
      'contextBroker.authorityActions': 2,
      'contextBroker.evidenceRefs': 2,
      'contextBroker.restrictedEvidenceRefs': 1,
      'contextBroker.contextUnitsBudget': 1200,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'delegate' && entry.attributes?.['contextBroker.outcome'] === 'ok')?.attributes).toMatchObject({
      'contextBroker.audience': 'delegated',
      'contextBroker.delegationDepth': 1,
      'contextBroker.evidenceRefs': 1,
      'contextBroker.restrictedEvidenceRefs': 0,
      'contextBroker.contextUnitsBudget': 400,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'complete_delegation')?.attributes).toMatchObject({
      'contextBroker.mergedEvidenceRefs': 2,
      'contextBroker.releasedLeases': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'acquire_lease')?.attributes).toMatchObject({
      'contextBroker.capsulePins': 1,
      'contextBroker.evidencePins': 0,
      'contextBroker.hasExpiry': true,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'renew_lease')?.attributes).toMatchObject({
      'contextBroker.capsulePins': 1,
      'contextBroker.evidencePins': 1,
      'contextBroker.hasExpiry': false,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'release_lease')?.attributes).toMatchObject({
      'contextBroker.released': true,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'release_leases_by_owner')?.attributes).toMatchObject({
      'contextBroker.removedLeases': 3,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'reclaim')?.attributes).toMatchObject({
      'contextBroker.reclaimableCapsules': 1,
      'contextBroker.reclaimableEvidenceRefs': 1,
      'contextBroker.blockedCapsules': 1,
      'contextBroker.blockedEvidenceRefs': 0,
      'contextBroker.removedCapsules': 1,
      'contextBroker.removedLeases': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.outcome'] === 'error')?.attributes).toMatchObject({
      'contextBroker.operation': 'delegate',
      'contextBroker.outcome': 'error',
      'contextBroker.resultCode': 'INVALID_INPUT',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_EVIDENCE_ID_SHOULD_NOT_LEAK',
      'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
      'RAW_CAPSULE_ID_SHOULD_NOT_LEAK',
      'RAW_PROJECT_SHOULD_NOT_LEAK',
      'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_CONSTRAINT_SHOULD_NOT_LEAK',
      'RAW_RESTRICTED_ID_SHOULD_NOT_LEAK',
      'RAW_CHILD_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_DELEGATION_ID_SHOULD_NOT_LEAK',
      'RAW_PARENT_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_CHILD_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_MERGED_ID_SHOULD_NOT_LEAK',
      'RAW_LEASE_ID_SHOULD_NOT_LEAK',
      'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      'RAW_BLOCKED_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_REMOVED_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, non-broker tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_put_capsule',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);

    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);

    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_put_capsule',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-enums',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        audience: 'RAW_AUDIENCE_SHOULD_NOT_LEAK',
        delegationDepth: -1,
        constraints: 'RAW_CONSTRAINTS_SHOULD_NOT_LEAK',
        tokenBudget: Number.POSITIVE_INFINITY,
      },
    });
    const [entry] = traceProjection.byTraceId(TRACE_ID);
    expect(entry?.attributes).not.toHaveProperty('contextBroker.audience');
    expect(entry?.attributes).not.toHaveProperty('contextBroker.delegationDepth');
    expect(entry?.attributes).not.toHaveProperty('contextBroker.constraints');
    expect(entry?.attributes).not.toHaveProperty('contextBroker.contextUnitsBudget');
    expect(JSON.stringify(entry)).not.toContain('RAW_AUDIENCE_SHOULD_NOT_LEAK');
    expect(JSON.stringify(entry)).not.toContain('RAW_CONSTRAINTS_SHOULD_NOT_LEAK');

    expect(() => recordContextBrokerOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'context_broker_put_capsule',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records context broker lifecycle traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'context-broker-trace-test', clientName: 'context-broker-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const now = Date.now();
    const evidenceRef = {
      refId: 'RAW_EVIDENCE_ID_SHOULD_NOT_LEAK',
      kind: 'doc',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: 'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
    };
    const capsuleInput = {
      capsuleId: 'RAW_PRIMARY_CAPSULE_SHOULD_NOT_LEAK',
      schemaVersion: 1,
      audience: 'primary',
      projectId: 'RAW_PROJECT_SHOULD_NOT_LEAK',
      executionGeneration: 1,
      delegationDepth: 0,
      objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      constraints: ['RAW_CONSTRAINT_SHOULD_NOT_LEAK'],
      authorityActions: ['read'],
      evidenceRefs: [evidenceRef],
      tokenBudget: 1000,
    };

    expect((await registry.invoke('context_broker_put_capsule', {
      workspaceId: WORKSPACE_ID,
      capsule: capsuleInput,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_delegate', {
      workspaceId: WORKSPACE_ID,
      parentCapsuleId: capsuleInput.capsuleId,
      child: {
        capsuleId: 'RAW_CHILD_CAPSULE_SHOULD_NOT_LEAK',
        delegationId: 'RAW_DELEGATION_ID_SHOULD_NOT_LEAK',
        objective: 'RAW_CHILD_OBJECTIVE_SHOULD_NOT_LEAK',
        authorityActions: ['read'],
        evidenceRefIds: [evidenceRef.refId],
        tokenBudget: 400,
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_acquire_lease', {
      workspaceId: WORKSPACE_ID,
      lease: {
        leaseId: 'RAW_LEASE_ID_SHOULD_NOT_LEAK',
        ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
        acquiredAtMs: now,
        expiresAtMs: now + 60_000,
        capsuleIds: [capsuleInput.capsuleId],
        evidenceRefIds: [evidenceRef.refId],
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_renew_lease', {
      workspaceId: WORKSPACE_ID,
      leaseId: 'RAW_LEASE_ID_SHOULD_NOT_LEAK',
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      expiresAtMs: now + 120_000,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_complete_delegation', {
      workspaceId: WORKSPACE_ID,
      parentCapsuleId: capsuleInput.capsuleId,
      childCapsuleId: 'RAW_CHILD_CAPSULE_SHOULD_NOT_LEAK',
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      result: {
        delegationId: 'RAW_DELEGATION_ID_SHOULD_NOT_LEAK',
        status: 'completed',
        summary: 'RAW_SUMMARY_SHOULD_NOT_LEAK',
        evidenceRefs: [evidenceRef],
        blockers: [],
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_release_lease', {
      workspaceId: WORKSPACE_ID,
      leaseId: 'RAW_MISSING_LEASE_ID_SHOULD_NOT_LEAK',
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_release_leases_by_owner', {
      workspaceId: WORKSPACE_ID,
      ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_reclaim', {
      workspaceId: WORKSPACE_ID,
      capsuleIds: [capsuleInput.capsuleId],
      evidenceRefIds: [evidenceRef.refId],
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['contextBroker.observation'] === 'tool_operation');
    expect(entries).toHaveLength(8);
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'put_capsule')?.attributes).toMatchObject({
      'contextBroker.outcome': 'ok',
      'contextBroker.audience': 'primary',
      'contextBroker.evidenceRefs': 1,
      'contextBroker.restrictedEvidenceRefs': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'delegate')?.attributes).toMatchObject({
      'contextBroker.audience': 'delegated',
      'contextBroker.delegationDepth': 1,
      'contextBroker.evidenceRefs': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'acquire_lease')?.attributes).toMatchObject({
      'contextBroker.capsulePins': 1,
      'contextBroker.evidencePins': 1,
      'contextBroker.hasExpiry': true,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'renew_lease')?.attributes).toMatchObject({
      'contextBroker.capsulePins': 1,
      'contextBroker.evidencePins': 1,
      'contextBroker.hasExpiry': true,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'complete_delegation')?.attributes).toMatchObject({
      'contextBroker.mergedEvidenceRefs': 1,
      'contextBroker.releasedLeases': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'release_lease')?.attributes).toMatchObject({
      'contextBroker.released': false,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'release_leases_by_owner')?.attributes).toMatchObject({
      'contextBroker.removedLeases': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'reclaim')?.attributes).toMatchObject({
      'contextBroker.reclaimableCapsules': 1,
      'contextBroker.blockedCapsules': 0,
      'contextBroker.removedCapsules': 1,
      'contextBroker.removedLeases': 0,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_PRIMARY_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_CHILD_CAPSULE_SHOULD_NOT_LEAK',
      'RAW_DELEGATION_ID_SHOULD_NOT_LEAK',
      'RAW_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_CHILD_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_CONSTRAINT_SHOULD_NOT_LEAK',
      'RAW_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_EVIDENCE_ID_SHOULD_NOT_LEAK',
      'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
      'RAW_LEASE_ID_SHOULD_NOT_LEAK',
      'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      'RAW_PROJECT_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('bounded context broker inspection tool traces (#136)', () => {
  it('records bounded snapshot, selection, freshness and lineage metrics without raw fields or ids', () => {
    const traceProjection = projection();
    const raw = 'RAW_CONTEXT_INSPECTION_SENTINEL_SHOULD_NOT_LEAK';
    const record = (toolName: string, result: unknown, isError = false, resultCode = 'SUCCESS'): void => {
      recordContextBrokerOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `inspect-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-context-inspection',
        executionGeneration: 3,
        isError,
        resultCode,
        durationMs: 11,
        result,
      });
    };
    const evidenceRef = (restricted: boolean): Record<string, unknown> => ({
      refId: raw,
      kind: 'doc',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: raw,
      ...(restricted ? { restricted: true } : {}),
    });

    record('context_broker_snapshot', {
      schemaVersion: 1,
      capsules: [
        {
          capsuleId: raw,
          audience: 'primary',
          objective: raw,
          evidenceRefs: [evidenceRef(false), evidenceRef(true)],
        },
        {
          capsuleId: raw,
          audience: 'delegated',
          objective: raw,
          evidenceRefs: [evidenceRef(true)],
        },
        raw,
      ],
      leases: [
        {
          leaseId: raw,
          ownerId: raw,
          capsuleIds: [raw],
          evidenceRefIds: [raw, raw],
        },
        raw,
      ],
    });
    record('context_broker_select_evidence', {
      capsuleId: raw,
      selected: [{ ref: evidenceRef(false), tokenCost: 300, score: 2 }, { ref: evidenceRef(false), tokenCost: 900, score: 1 }],
      omitted: [
        { refId: raw, reason: 'duplicate' },
        { refId: raw, reason: 'over-budget' },
        { refId: raw, reason: 'restricted' },
        { refId: raw, reason: 'RAW_REASON_SHOULD_NOT_LEAK' },
        raw,
      ],
      totalTokens: 1200,
      budget: 1000,
      overBudget: true,
    });
    record('context_broker_fresh_evidence', {
      capsuleId: raw,
      freshEvidenceRefs: [evidenceRef(false), evidenceRef(true)],
      staleEvidenceRefIds: [raw],
    });
    record('context_broker_lineage', [
      { capsuleId: raw, audience: 'primary', evidenceRefs: [evidenceRef(false)], objective: raw },
      { capsuleId: raw, audience: 'delegated', evidenceRefs: [evidenceRef(true)], objective: raw },
    ]);
    record('context_broker_lineage', {
      value: [{ capsuleId: raw, audience: 'primary', evidenceRefs: [evidenceRef(false)], objective: raw }],
    });
    record('context_broker_select_evidence', { error: raw, selected: [evidenceRef(false)] }, true, 'INVALID_INPUT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'snapshot')?.attributes).toMatchObject({
      'contextBroker.observation': 'tool_operation',
      'contextBroker.tool': 'context_broker_snapshot',
      'contextBroker.outcome': 'ok',
      'contextBroker.durationMs': 11,
      'contextBroker.snapshotCapsules': 3,
      'contextBroker.snapshotEvidenceRefs': 3,
      'contextBroker.snapshotRestrictedEvidenceRefs': 2,
      'contextBroker.snapshotDelegatedCapsules': 1,
      'contextBroker.snapshotLeases': 2,
      'contextBroker.snapshotLeaseCapsulePins': 1,
      'contextBroker.snapshotLeaseEvidencePins': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'select_evidence' && entry.attributes?.['contextBroker.outcome'] === 'ok')?.attributes).toMatchObject({
      'contextBroker.tool': 'context_broker_select_evidence',
      'contextBroker.selectedEvidence': 2,
      'contextBroker.omittedEvidence': 5,
      'contextBroker.omittedDuplicate': 1,
      'contextBroker.omittedOverBudget': 1,
      'contextBroker.omittedRestricted': 1,
      'contextBroker.contextUnitsUsed': 1200,
      'contextBroker.budget': 1000,
      'contextBroker.overBudget': true,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'fresh_evidence')?.attributes).toMatchObject({
      'contextBroker.tool': 'context_broker_fresh_evidence',
      'contextBroker.freshEvidenceRefs': 2,
      'contextBroker.staleEvidenceRefs': 1,
    });
    const lineageEntries = entries.filter((entry) => entry.attributes?.['contextBroker.operation'] === 'lineage');
    expect(lineageEntries).toHaveLength(2);
    for (const entry of lineageEntries) {
      expect(entry.attributes).toMatchObject({
        'contextBroker.tool': 'context_broker_lineage',
        'contextBroker.outcome': 'ok',
        'contextBroker.lineageCapsules': entry.attributes?.['contextBroker.lineageCapsules'] === 1 ? 1 : 2,
        'contextBroker.lineageDelegatedCapsules': entry.attributes?.['contextBroker.lineageCapsules'] === 1 ? 0 : 1,
      });
    }
    expect(lineageEntries.find((entry) => entry.attributes?.['contextBroker.lineageCapsules'] === 2)?.attributes).toMatchObject({
      'contextBroker.lineageEvidenceRefs': 2,
      'contextBroker.lineageRestrictedEvidenceRefs': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['contextBroker.outcome'] === 'error')?.attributes).toMatchObject({
      'contextBroker.tool': 'context_broker_select_evidence',
      'contextBroker.operation': 'select_evidence',
      'contextBroker.resultCode': 'INVALID_INPUT',
    });
    const serialized = JSON.stringify(entries);
    for (const secret of [raw, 'RAW_REASON_SHOULD_NOT_LEAK']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('ignores malformed traces and unsafe values, and swallows projection failures', () => {
    const traceProjection = projection();
    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_snapshot',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_snapshot',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        capsules: 'RAW_CAPSULE_ARRAY_SHOULD_NOT_LEAK',
        leases: 'RAW_LEASE_ARRAY_SHOULD_NOT_LEAK',
      },
    });
    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_select_evidence',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-select',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        selected: 'RAW_SELECTED_SHOULD_NOT_LEAK',
        omitted: 'RAW_OMITTED_SHOULD_NOT_LEAK',
        totalTokens: -1,
        budget: Number.POSITIVE_INFINITY,
        overBudget: 'yes',
      },
    });
    recordContextBrokerOperationTrace({
      projection: traceProjection,
      toolName: 'context_broker_lineage',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-lineage',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_LINEAGE_SHOULD_NOT_LEAK',
    });
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    const snapshot = entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'snapshot')?.attributes;
    expect(snapshot).toMatchObject({
      'contextBroker.snapshotCapsules': 0,
      'contextBroker.snapshotLeases': 0,
    });
    const select = entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'select_evidence')?.attributes;
    expect(select).toMatchObject({ 'contextBroker.outcome': 'ok' });
    for (const key of ['contextBroker.selectedEvidence', 'contextBroker.omittedEvidence', 'contextBroker.contextUnitsUsed', 'contextBroker.budget', 'contextBroker.overBudget']) {
      expect(select?.[key], key).toBeUndefined();
    }
    expect(entries.find((entry) => entry.attributes?.['contextBroker.operation'] === 'lineage')?.attributes).toMatchObject({
      'contextBroker.outcome': 'ok',
    });
    const serialized = JSON.stringify(entries);
    for (const secret of [
      'RAW_CAPSULE_ARRAY_SHOULD_NOT_LEAK',
      'RAW_LEASE_ARRAY_SHOULD_NOT_LEAK',
      'RAW_SELECTED_SHOULD_NOT_LEAK',
      'RAW_OMITTED_SHOULD_NOT_LEAK',
      'RAW_LINEAGE_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(secret);

    expect(() => recordContextBrokerOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'context_broker_snapshot',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records context broker inspection traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'context-broker-inspect-trace-test', clientName: 'context-broker-inspect-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_CONTEXT_INSPECTION_REGISTRY_SENTINEL_SHOULD_NOT_LEAK';
    const now = Date.now();
    const evidenceRef = {
      refId: raw,
      kind: 'doc',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: raw,
    };
    const restrictedRef = {
      refId: `${raw}-restricted`,
      kind: 'doc',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: raw,
      restricted: true,
    };
    const capsule = {
      capsuleId: raw,
      schemaVersion: 1,
      audience: 'primary',
      projectId: raw,
      executionGeneration: 1,
      delegationDepth: 0,
      objective: raw,
      constraints: [raw],
      authorityActions: ['read'],
      evidenceRefs: [evidenceRef, restrictedRef],
      tokenBudget: 1000,
    };

    expect((await registry.invoke('context_broker_put_capsule', {
      workspaceId: WORKSPACE_ID,
      capsule,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_delegate', {
      workspaceId: WORKSPACE_ID,
      parentCapsuleId: capsule.capsuleId,
      child: {
        capsuleId: `${raw}-child`,
        delegationId: raw,
        objective: raw,
        authorityActions: ['read'],
        evidenceRefIds: [evidenceRef.refId],
        tokenBudget: 400,
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_acquire_lease', {
      workspaceId: WORKSPACE_ID,
      lease: {
        leaseId: raw,
        ownerId: raw,
        acquiredAtMs: now,
        expiresAtMs: now + 60_000,
        capsuleIds: [capsule.capsuleId],
        evidenceRefIds: [evidenceRef.refId],
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_snapshot', {
      workspaceId: WORKSPACE_ID,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_select_evidence', {
      workspaceId: WORKSPACE_ID,
      capsuleId: capsule.capsuleId,
      candidates: [
        { ref: evidenceRef, tokenCost: 10, score: 2 },
        { ref: evidenceRef, tokenCost: 5, score: 1 },
        { ref: restrictedRef, tokenCost: 1, score: 1 },
      ],
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_fresh_evidence', {
      workspaceId: WORKSPACE_ID,
      capsuleId: capsule.capsuleId,
      fingerprints: {
        [evidenceRef.refId]: evidenceRef.sourceFingerprint,
        [restrictedRef.refId]: `${raw}-changed`,
      },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('context_broker_lineage', {
      workspaceId: WORKSPACE_ID,
      capsuleId: `${raw}-child`,
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['contextBroker.observation'] === 'tool_operation');
    const inspection = entries.filter((entry) => ['snapshot', 'select_evidence', 'fresh_evidence', 'lineage'].includes(String(entry.attributes?.['contextBroker.operation'])));
    expect(inspection).toHaveLength(4);
    expect(inspection.find((entry) => entry.attributes?.['contextBroker.operation'] === 'snapshot')?.attributes).toMatchObject({
      'contextBroker.snapshotCapsules': 2,
      'contextBroker.snapshotDelegatedCapsules': 1,
      'contextBroker.snapshotRestrictedEvidenceRefs': 1,
      'contextBroker.snapshotLeases': 1,
      'contextBroker.snapshotLeaseCapsulePins': 1,
      'contextBroker.snapshotLeaseEvidencePins': 1,
    });
    expect(inspection.find((entry) => entry.attributes?.['contextBroker.operation'] === 'select_evidence')?.attributes).toMatchObject({
      'contextBroker.selectedEvidence': 1,
      'contextBroker.omittedDuplicate': 1,
      'contextBroker.omittedRestricted': 1,
      'contextBroker.contextUnitsUsed': 10,
      'contextBroker.budget': 1000,
      'contextBroker.overBudget': false,
    });
    expect(inspection.find((entry) => entry.attributes?.['contextBroker.operation'] === 'fresh_evidence')?.attributes).toMatchObject({
      'contextBroker.freshEvidenceRefs': 1,
      'contextBroker.staleEvidenceRefs': 1,
    });
    expect(inspection.find((entry) => entry.attributes?.['contextBroker.operation'] === 'lineage')?.attributes).toMatchObject({
      'contextBroker.lineageCapsules': 2,
      'contextBroker.lineageDelegatedCapsules': 1,
      'contextBroker.lineageEvidenceRefs': 3,
      'contextBroker.lineageRestrictedEvidenceRefs': 1,
    });
    const serialized = JSON.stringify(inspection);
    for (const secret of [raw, `${raw}-restricted`, `${raw}-child`, `${raw}-changed`, process.cwd()]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('bounded merge and review flow tool traces (#136)', () => {
  it('records bounded policy, verification, merge and reconciliation metrics without raw fields or ids', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordMergeOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-merge',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 12,
        result,
      });
    };

    record('merge_policy_get', {
      configured: true,
      policy: {
        repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
        defaultBranch: 'RAW_BRANCH_SHOULD_NOT_LEAK',
        verificationMode: 'local_exact_head',
        mergeMethod: 'squash',
        requiredGates: [{ name: 'RAW_GATE_NAME_SHOULD_NOT_LEAK', source: 'local_command', command: { executable: 'RAW_COMMAND_SHOULD_NOT_LEAK' } }],
        reviewPolicy: { required: true, acceptedOutcomes: ['clean_llm_review'] },
      },
    });
    record('merge_verification_run', {
      status: 'completed',
      receiptRef: 'RAW_RECEIPT_REF_SHOULD_NOT_LEAK',
      receipt: {
        repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
        pullRequest: 987654,
        headSha: 'RAW_RECEIPT_HEAD_SHOULD_NOT_LEAK',
        verificationMode: 'hybrid',
        gates: [
          { name: 'RAW_GATE_NAME_SHOULD_NOT_LEAK', source: 'local_command', outcome: 'passed', evidence: 'RAW_GATE_EVIDENCE_SHOULD_NOT_LEAK' },
          { name: 'RAW_SECOND_GATE_SHOULD_NOT_LEAK', source: 'github_check', outcome: 'failed', evidence: 'RAW_FAILED_EVIDENCE_SHOULD_NOT_LEAK' },
          { name: 'RAW_THIRD_GATE_SHOULD_NOT_LEAK', source: 'github_check', outcome: 'unavailable' },
        ],
        review: { outcome: 'clean_llm_review', headSha: 'RAW_REVIEW_HEAD_SHOULD_NOT_LEAK', evidence: 'RAW_REVIEW_EVIDENCE_SHOULD_NOT_LEAK' },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      decision: {
        status: 'MERGE_BLOCKED',
        blockers: [{ code: 'RAW_BLOCKER_CODE_SHOULD_NOT_LEAK', gate: 'RAW_BLOCKER_GATE_SHOULD_NOT_LEAK', expected: 'RAW_EXPECTED_SHOULD_NOT_LEAK' }],
      },
      sequence: 7,
    });
    record('merge_verification_run', {
      status: 'queued',
      attemptId: 'RAW_ATTEMPT_ID_SHOULD_NOT_LEAK',
      repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
      pullRequest: 987654,
      headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK',
      reason: 'RAW_REASON_SHOULD_NOT_LEAK',
      retryable: true,
      requestedCost: 12.5,
      detail: 'RAW_DETAIL_SHOULD_NOT_LEAK',
    });
    record('merge_verification_status', {
      repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
      pullRequest: 987654,
      headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK',
      attempts: [
        { attemptId: 'RAW_ATTEMPT_1_SHOULD_NOT_LEAK', headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK', status: 'queued', startedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: '2026-01-01T00:00:00.000Z', detail: 'RAW_ATTEMPT_DETAIL_SHOULD_NOT_LEAK' },
        { attemptId: 'RAW_ATTEMPT_2_SHOULD_NOT_LEAK', status: 'running' },
        { attemptId: 'RAW_ATTEMPT_3_SHOULD_NOT_LEAK', status: 'completed' },
        { attemptId: 'RAW_ATTEMPT_4_SHOULD_NOT_LEAK', status: 'failed' },
        { attemptId: 'RAW_ATTEMPT_5_SHOULD_NOT_LEAK', status: 'interrupted' },
        { attemptId: 'RAW_ATTEMPT_6_SHOULD_NOT_LEAK', status: 'RAW_STATUS_SHOULD_NOT_LEAK' },
      ],
      receipts: [{ receiptRef: 'RAW_STATUS_RECEIPT_SHOULD_NOT_LEAK', sequence: 1, headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK' }],
      latestReceiptRef: 'RAW_LATEST_RECEIPT_SHOULD_NOT_LEAK',
      decision: { status: 'MERGE_ALLOWED', blockers: [] },
    });
    record('guarded_pr_merge', {
      status: 'blocked',
      receiptRef: 'RAW_GUARDED_RECEIPT_SHOULD_NOT_LEAK',
      decision: {
        status: 'MERGE_BLOCKED',
        blockers: [{ code: 'RAW_GUARDED_BLOCKER_SHOULD_NOT_LEAK', gate: 'RAW_GUARDED_GATE_SHOULD_NOT_LEAK' }],
      },
    });
    record('guarded_pr_merge', {
      status: 'inspect_required',
      reason: 'subject_mismatch',
      receiptRef: 'RAW_INSPECT_RECEIPT_SHOULD_NOT_LEAK',
      detail: 'RAW_INSPECT_DETAIL_SHOULD_NOT_LEAK',
    });
    record('merge_reconcile', {
      status: 'policy_breach',
      reason: 'RAW_TOP_REASON_SHOULD_NOT_LEAK',
      record: {
        reconciliationRef: 'RAW_RECONCILIATION_REF_SHOULD_NOT_LEAK',
        receiptRef: 'RAW_RECONCILE_RECEIPT_REF_SHOULD_NOT_LEAK',
        receipt: { repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK', headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK' },
        policy: { repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK' },
        observation: {
          repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
          pullRequest: 987654,
          headSha: 'RAW_HEAD_SHA_SHOULD_NOT_LEAK',
          merged: true,
          mergeSha: 'RAW_MERGE_SHA_SHOULD_NOT_LEAK',
          observedAt: '2026-01-01T00:00:00.000Z',
        },
        decision: {
          status: 'POLICY_BREACH',
          reason: 'verification_policy_breach',
          action: 'surface_policy_breach',
          expectedMergeMethod: 'merge',
          observedMergeMethod: 'squash',
          mergeSha: 'RAW_MERGE_SHA_SHOULD_NOT_LEAK',
          blockers: [{ code: 'RAW_RECONCILE_BLOCKER_SHOULD_NOT_LEAK', expected: 'RAW_EXPECTED_SHOULD_NOT_LEAK' }],
        },
      },
    });
    record('merge_reconcile', {
      status: 'inspect_required',
      reason: 'receipt_store_error',
      receiptRef: 'RAW_TOP_INSPECT_RECEIPT_SHOULD_NOT_LEAK',
    });
    record('merge_reconcile', {
      status: 'inspect_required',
      reason: 'reconciliation_ref_conflict',
      record: {
        decision: {
          status: 'INSPECT_REQUIRED',
          reason: 'receipt_identity_mismatch',
          action: 'inspect_required',
        },
      },
    });
    record('guarded_pr_merge', {
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      detail: 'RAW_ERROR_DETAIL_SHOULD_NOT_LEAK',
    }, true, 'PERMISSION_DENIED');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(10);
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'policy_get')?.attributes).toMatchObject({
      'merge.observation': 'tool_operation',
      'merge.tool': 'merge_policy_get',
      'merge.outcome': 'ok',
      'merge.durationMs': 12,
      'merge.configured': true,
      'merge.verificationMode': 'local_exact_head',
      'merge.mergeMethod': 'squash',
      'merge.requiredGates': 1,
      'merge.reviewRequired': true,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'verification_run' && entry.attributes?.['merge.runStatus'] === 'completed')?.attributes).toMatchObject({
      'merge.runStatus': 'completed',
      'merge.sequence': 7,
      'merge.hasReceipt': true,
      'merge.verificationMode': 'hybrid',
      'merge.gates': 3,
      'merge.passedGates': 1,
      'merge.failedGates': 1,
      'merge.unavailableGates': 1,
      'merge.reviewOutcome': 'clean_llm_review',
      'merge.decisionStatus': 'MERGE_BLOCKED',
      'merge.blockers': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'verification_run' && entry.attributes?.['merge.runStatus'] === 'queued')?.attributes).toMatchObject({
      'merge.runStatus': 'queued',
      'merge.retryable': true,
      'merge.requestedCost': 12.5,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'verification_status')?.attributes).toMatchObject({
      'merge.attempts': 6,
      'merge.queuedAttempts': 1,
      'merge.runningAttempts': 1,
      'merge.completedAttempts': 1,
      'merge.failedAttempts': 1,
      'merge.interruptedAttempts': 1,
      'merge.receipts': 1,
      'merge.latestReceiptPresent': true,
      'merge.decisionStatus': 'MERGE_ALLOWED',
      'merge.blockers': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'guarded_merge' && entry.attributes?.['merge.guardedStatus'] === 'blocked')?.attributes).toMatchObject({
      'merge.guardedStatus': 'blocked',
      'merge.decisionStatus': 'MERGE_BLOCKED',
      'merge.blockers': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'guarded_merge' && entry.attributes?.['merge.guardedStatus'] === 'inspect_required')?.attributes).toMatchObject({
      'merge.guardedStatus': 'inspect_required',
      'merge.inspectReason': 'subject_mismatch',
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'reconcile' && entry.attributes?.['merge.reconcileStatus'] === 'policy_breach')?.attributes).toMatchObject({
      'merge.reconcileStatus': 'policy_breach',
      'merge.hasReceipt': true,
      'merge.observedMerged': true,
      'merge.decisionStatus': 'POLICY_BREACH',
      'merge.reconcileReason': 'verification_policy_breach',
      'merge.reconcileAction': 'surface_policy_breach',
      'merge.blockers': 1,
      'merge.expectedMergeMethod': 'merge',
      'merge.observedMergeMethod': 'squash',
    });
    expect(entries.find((entry) => entry.attributes?.['merge.operation'] === 'reconcile' && entry.attributes?.['merge.reconcileStatus'] === 'inspect_required')?.attributes).toMatchObject({
      'merge.reconcileStatus': 'inspect_required',
      'merge.reconcileReason': 'receipt_store_error',
    });
    expect(entries.find((entry) => entry.attributes?.['merge.reconcileReason'] === 'reconciliation_ref_conflict')?.attributes).toMatchObject({
      'merge.reconcileStatus': 'inspect_required',
      'merge.reconcileReason': 'reconciliation_ref_conflict',
      'merge.decisionStatus': 'INSPECT_REQUIRED',
      'merge.reconcileAction': 'inspect_required',
    });
    expect(entries.find((entry) => entry.attributes?.['merge.outcome'] === 'error')?.attributes).toMatchObject({
      'merge.tool': 'guarded_pr_merge',
      'merge.operation': 'guarded_merge',
      'merge.outcome': 'error',
      'merge.resultCode': 'PERMISSION_DENIED',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_REPOSITORY_SHOULD_NOT_LEAK',
      'RAW_BRANCH_SHOULD_NOT_LEAK',
      'RAW_GATE_NAME_SHOULD_NOT_LEAK',
      'RAW_COMMAND_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_REF_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_HEAD_SHOULD_NOT_LEAK',
      'RAW_GATE_EVIDENCE_SHOULD_NOT_LEAK',
      'RAW_SECOND_GATE_SHOULD_NOT_LEAK',
      'RAW_FAILED_EVIDENCE_SHOULD_NOT_LEAK',
      'RAW_THIRD_GATE_SHOULD_NOT_LEAK',
      'RAW_REVIEW_HEAD_SHOULD_NOT_LEAK',
      'RAW_REVIEW_EVIDENCE_SHOULD_NOT_LEAK',
      'RAW_BLOCKER_CODE_SHOULD_NOT_LEAK',
      'RAW_BLOCKER_GATE_SHOULD_NOT_LEAK',
      'RAW_EXPECTED_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_ID_SHOULD_NOT_LEAK',
      'RAW_HEAD_SHA_SHOULD_NOT_LEAK',
      'RAW_REASON_SHOULD_NOT_LEAK',
      'RAW_DETAIL_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_1_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_DETAIL_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_2_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_3_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_4_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_5_SHOULD_NOT_LEAK',
      'RAW_ATTEMPT_6_SHOULD_NOT_LEAK',
      'RAW_STATUS_SHOULD_NOT_LEAK',
      'RAW_STATUS_RECEIPT_SHOULD_NOT_LEAK',
      'RAW_LATEST_RECEIPT_SHOULD_NOT_LEAK',
      'RAW_GUARDED_RECEIPT_SHOULD_NOT_LEAK',
      'RAW_GUARDED_BLOCKER_SHOULD_NOT_LEAK',
      'RAW_GUARDED_GATE_SHOULD_NOT_LEAK',
      'RAW_INSPECT_RECEIPT_SHOULD_NOT_LEAK',
      'RAW_INSPECT_DETAIL_SHOULD_NOT_LEAK',
      'RAW_TOP_REASON_SHOULD_NOT_LEAK',
      'RAW_RECONCILIATION_REF_SHOULD_NOT_LEAK',
      'RAW_RECONCILE_RECEIPT_REF_SHOULD_NOT_LEAK',
      'RAW_MERGE_SHA_SHOULD_NOT_LEAK',
      'RAW_RECONCILE_BLOCKER_SHOULD_NOT_LEAK',
      'RAW_TOP_INSPECT_RECEIPT_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_DETAIL_SHOULD_NOT_LEAK',
      '987654',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown merge tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordMergeOperationTrace({
      projection: traceProjection,
      toolName: 'merge_policy_get',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);

    recordMergeOperationTrace({
      projection: traceProjection,
      toolName: 'merge_policy_set',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);

    recordMergeOperationTrace({
      projection: traceProjection,
      toolName: 'merge_policy_get',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsafe-enums',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        configured: true,
        policy: {
          verificationMode: 'RAW_MODE_SHOULD_NOT_LEAK',
          mergeMethod: 'RAW_METHOD_SHOULD_NOT_LEAK',
          requiredGates: 'RAW_GATES_SHOULD_NOT_LEAK',
          reviewPolicy: { required: 'RAW_REQUIRED_SHOULD_NOT_LEAK' },
        },
      },
    });
    const [entry] = traceProjection.byTraceId(TRACE_ID);
    expect(entry?.attributes).not.toHaveProperty('merge.verificationMode');
    expect(entry?.attributes).not.toHaveProperty('merge.mergeMethod');
    expect(entry?.attributes).not.toHaveProperty('merge.requiredGates');
    expect(entry?.attributes).not.toHaveProperty('merge.reviewRequired');
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('RAW_MODE_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('RAW_METHOD_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('RAW_GATES_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('RAW_REQUIRED_SHOULD_NOT_LEAK');

    expect(() => recordMergeOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'merge_policy_get',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records merge and review flow traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'merge-trace-test', clientName: 'merge-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const repository = 'RAW_REPOSITORY_SHOULD_NOT_LEAK/repo';
    const headSha = 'a'.repeat(40);
    const pullRequest = 987654;

    expect((await registry.invoke('merge_policy_get', { repository }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('merge_verification_run', {
      repository,
      pullRequest,
      review: { outcome: 'missing' },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('merge_verification_status', {
      repository,
      pullRequest,
      headSha,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('guarded_pr_merge', {
      repository,
      pullRequest,
      headSha,
      baseBranch: 'main',
      receiptRef: 'RAW_RECEIPT_REF_SHOULD_NOT_LEAK',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('merge_reconcile', {
      repository,
      pullRequest,
      expectedMergeMethod: 'merge',
      receiptRef: 'RAW_RECEIPT_REF_SHOULD_NOT_LEAK',
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['merge.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    expect(entries.find((entry) => entry.attributes?.['merge.tool'] === 'merge_policy_get')?.attributes).toMatchObject({
      'merge.operation': 'policy_get',
      'merge.configured': true,
      'merge.verificationMode': 'local_exact_head',
      'merge.mergeMethod': 'merge',
      'merge.requiredGates': 1,
      'merge.reviewRequired': true,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.tool'] === 'merge_verification_run')?.attributes).toMatchObject({
      'merge.operation': 'verification_run',
      'merge.runStatus': 'completed',
      'merge.sequence': 1,
      'merge.hasReceipt': true,
      'merge.verificationMode': 'local_exact_head',
      'merge.gates': 0,
      'merge.passedGates': 0,
      'merge.failedGates': 0,
      'merge.unavailableGates': 0,
      'merge.reviewOutcome': 'missing',
      'merge.decisionStatus': 'MERGE_BLOCKED',
      'merge.blockers': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.tool'] === 'merge_verification_status')?.attributes).toMatchObject({
      'merge.operation': 'verification_status',
      'merge.attempts': 0,
      'merge.receipts': 0,
      'merge.latestReceiptPresent': false,
    });
    expect(entries.find((entry) => entry.attributes?.['merge.tool'] === 'guarded_pr_merge')?.attributes).toMatchObject({
      'merge.operation': 'guarded_merge',
      'merge.guardedStatus': 'dispatched',
    });
    expect(entries.find((entry) => entry.attributes?.['merge.tool'] === 'merge_reconcile')?.attributes).toMatchObject({
      'merge.operation': 'reconcile',
      'merge.reconcileStatus': 'policy_breach',
      'merge.observedMerged': true,
      'merge.decisionStatus': 'POLICY_BREACH',
      'merge.reconcileReason': 'verification_receipt_missing',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_REPOSITORY_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_REF_SHOULD_NOT_LEAK',
      headSha,
      String(pullRequest),
      '1'.repeat(40),
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('bounded canonical store tool traces (#136)', () => {
  it('records bounded index, GC and revision metrics without raw fields or ids', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordCanonicalOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-canonical',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 12,
        result,
      });
    };

    record('canonical_index_status', {
      scope: 'canonical-store',
      status: 'degraded',
      refs: [
        { ref: 'RAW_REF_SHOULD_NOT_LEAK', manifestId: 'RAW_MANIFEST_ID_SHOULD_NOT_LEAK', manifestExists: false, pinned: true },
        { ref: 'RAW_SECOND_REF_SHOULD_NOT_LEAK', manifestId: 'RAW_MANIFEST_ID_SHOULD_NOT_LEAK', manifestExists: true, pinned: false },
      ],
      overlays: [
        { goalWorkspaceId: 'RAW_GOAL_WORKSPACE_ID_SHOULD_NOT_LEAK', baseMatchesLiveRef: false, baseManifestExists: false },
        { goalWorkspaceId: 'RAW_SECOND_GOAL_WORKSPACE_ID_SHOULD_NOT_LEAK', baseMatchesLiveRef: true, baseManifestExists: true },
      ],
      jobs: [
        { operationId: 'RAW_OPERATION_ID_SHOULD_NOT_LEAK', manifestId: 'RAW_JOB_MANIFEST_SHOULD_NOT_LEAK', manifestExists: false },
        { operationId: 'RAW_SECOND_OPERATION_ID_SHOULD_NOT_LEAK', manifestId: 'RAW_SECOND_JOB_MANIFEST_SHOULD_NOT_LEAK', manifestExists: true },
      ],
      manifestCount: 2,
      pinCount: 1,
      refCount: 2,
      overlayCount: 2,
      quarantinedCount: 3,
      activeJobCount: 2,
      danglingRefs: [{ ref: 'RAW_DANGLING_REF_SHOULD_NOT_LEAK', manifestId: 'RAW_DANGLING_MANIFEST_SHOULD_NOT_LEAK' }],
      missingOverlayBases: ['RAW_MISSING_OVERLAY_BASE_SHOULD_NOT_LEAK'],
      orphanedPins: ['RAW_ORPHANED_PIN_SHOULD_NOT_LEAK'],
      danglingRefCount: 1,
      missingOverlayBaseCount: 1,
      orphanedPinCount: 1,
    });
    record('canonical_gc_status', {
      scope: 'canonical-store',
      status: 'healthy',
      lease: {
        status: 'held',
        ownerId: 'RAW_OWNER_ID_SHOULD_NOT_LEAK',
        generation: 4,
        acquiredAt: 'RAW_ACQUIRED_AT_SHOULD_NOT_LEAK',
        expiresAt: 'RAW_EXPIRES_AT_SHOULD_NOT_LEAK',
        expired: true,
      },
      quarantine: {
        total: 3,
        due: 2,
        inGrace: 1,
        rows: [
          { target: { kind: 'artifact-key', repositoryId: 'RAW_QUARANTINE_TARGET_SHOULD_NOT_LEAK' }, quarantinedAt: 'RAW_QUARANTINED_AT_SHOULD_NOT_LEAK', due: true },
          { target: { kind: 'artifact-key', repositoryId: 'RAW_SECOND_QUARANTINE_TARGET_SHOULD_NOT_LEAK' }, quarantinedAt: 'RAW_SECOND_QUARANTINED_AT_SHOULD_NOT_LEAK', due: false },
        ],
      },
      returned: 2,
    });
    record('canonical_revision_list', {
      scope: 'canonical-store',
      total: 4,
      returned: 2,
      revisions: [
        {
          manifestId: 'RAW_REVISION_MANIFEST_SHOULD_NOT_LEAK',
          repositoryId: 'RAW_REPOSITORY_ID_SHOULD_NOT_LEAK',
          revisionId: 'RAW_REVISION_ID_SHOULD_NOT_LEAK',
          commitSha: 'RAW_COMMIT_SHA_SHOULD_NOT_LEAK',
          treeOid: 'RAW_TREE_OID_SHOULD_NOT_LEAK',
          targetRef: 'RAW_TARGET_REF_SHOULD_NOT_LEAK',
          refs: ['RAW_RETAINING_REF_SHOULD_NOT_LEAK'],
          pins: ['RAW_PIN_REASON_SHOULD_NOT_LEAK'],
          overlayGoalIds: ['RAW_OVERLAY_GOAL_ID_SHOULD_NOT_LEAK'],
          indexJobOperationIds: ['RAW_JOB_OPERATION_ID_SHOULD_NOT_LEAK'],
          providerGenerationWorkspaceIds: ['RAW_PROVIDER_GENERATION_WORKSPACE_ID_SHOULD_NOT_LEAK'],
        },
        {
          manifestId: 'RAW_SECOND_REVISION_MANIFEST_SHOULD_NOT_LEAK',
          refs: [],
          pins: [],
          overlayGoalIds: [],
          indexJobOperationIds: [],
        },
      ],
    });
    record('canonical_gc_status', {
      scope: 'canonical-store',
      status: 'RAW_STATUS_SHOULD_NOT_LEAK',
      lease: { status: 'RAW_LEASE_STATUS_SHOULD_NOT_LEAK', expired: 'RAW_EXPIRED_SHOULD_NOT_LEAK', generation: -1 },
      quarantine: { total: -1, due: 'RAW_DUE_SHOULD_NOT_LEAK', inGrace: 1 },
      returned: 0,
    });
    record('canonical_gc_status', {
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      detail: 'RAW_ERROR_DETAIL_SHOULD_NOT_LEAK',
    }, true, 'INTERNAL_ERROR');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    expect(entries.find((entry) => entry.attributes?.['canonical.operation'] === 'index_status')?.attributes).toMatchObject({
      'canonical.observation': 'tool_operation',
      'canonical.tool': 'canonical_index_status',
      'canonical.outcome': 'ok',
      'canonical.durationMs': 12,
      'canonical.status': 'degraded',
      'canonical.manifests': 2,
      'canonical.pins': 1,
      'canonical.refs': 2,
      'canonical.overlays': 2,
      'canonical.quarantined': 3,
      'canonical.activeJobs': 2,
      'canonical.danglingRefs': 1,
      'canonical.missingOverlayBases': 1,
      'canonical.orphanedPins': 1,
      'canonical.returnedRefs': 2,
      'canonical.missingManifestRefs': 1,
      'canonical.pinnedRefs': 1,
      'canonical.returnedOverlays': 2,
      'canonical.driftedOverlays': 1,
      'canonical.missingBaseOverlays': 1,
      'canonical.returnedJobs': 2,
      'canonical.missingManifestJobs': 1,
      'canonical.returnedDanglingRefs': 1,
      'canonical.returnedMissingOverlayBases': 1,
      'canonical.returnedOrphanedPins': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['canonical.operation'] === 'gc_status' && entry.attributes?.['canonical.status'] === 'healthy')?.attributes).toMatchObject({
      'canonical.leaseStatus': 'held',
      'canonical.leaseExpired': true,
      'canonical.leaseGeneration': 4,
      'canonical.quarantineTotal': 3,
      'canonical.quarantineDue': 2,
      'canonical.quarantineInGrace': 1,
      'canonical.returnedQuarantineRows': 2,
      'canonical.returned': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['canonical.operation'] === 'revision_list')?.attributes).toMatchObject({
      'canonical.total': 4,
      'canonical.returned': 2,
      'canonical.revisions': 2,
      'canonical.pinnedRevisions': 1,
      'canonical.refRetainedRevisions': 1,
      'canonical.overlayRetainedRevisions': 1,
      'canonical.jobRetainedRevisions': 1,
      'canonical.providerRetainedRevisions': 1,
    });
    const unsafe = entries.filter((entry) => entry.attributes?.['canonical.operation'] === 'gc_status' && entry.attributes?.['canonical.outcome'] === 'ok' && entry.attributes?.['canonical.returned'] === 0)[0];
    expect(unsafe?.attributes).not.toHaveProperty('canonical.status');
    expect(unsafe?.attributes).not.toHaveProperty('canonical.leaseStatus');
    expect(unsafe?.attributes).not.toHaveProperty('canonical.leaseExpired');
    expect(unsafe?.attributes).not.toHaveProperty('canonical.leaseGeneration');
    expect(unsafe?.attributes).not.toHaveProperty('canonical.quarantineTotal');
    expect(unsafe?.attributes).not.toHaveProperty('canonical.quarantineDue');
    expect(entries.find((entry) => entry.attributes?.['canonical.outcome'] === 'error')?.attributes).toMatchObject({
      'canonical.tool': 'canonical_gc_status',
      'canonical.operation': 'gc_status',
      'canonical.outcome': 'error',
      'canonical.resultCode': 'INTERNAL_ERROR',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_REF_SHOULD_NOT_LEAK',
      'RAW_SECOND_REF_SHOULD_NOT_LEAK',
      'RAW_MANIFEST_ID_SHOULD_NOT_LEAK',
      'RAW_GOAL_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_SECOND_GOAL_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_SECOND_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_JOB_MANIFEST_SHOULD_NOT_LEAK',
      'RAW_SECOND_JOB_MANIFEST_SHOULD_NOT_LEAK',
      'RAW_DANGLING_REF_SHOULD_NOT_LEAK',
      'RAW_DANGLING_MANIFEST_SHOULD_NOT_LEAK',
      'RAW_MISSING_OVERLAY_BASE_SHOULD_NOT_LEAK',
      'RAW_ORPHANED_PIN_SHOULD_NOT_LEAK',
      'RAW_OWNER_ID_SHOULD_NOT_LEAK',
      'RAW_ACQUIRED_AT_SHOULD_NOT_LEAK',
      'RAW_EXPIRES_AT_SHOULD_NOT_LEAK',
      'RAW_QUARANTINE_TARGET_SHOULD_NOT_LEAK',
      'RAW_QUARANTINED_AT_SHOULD_NOT_LEAK',
      'RAW_SECOND_QUARANTINE_TARGET_SHOULD_NOT_LEAK',
      'RAW_SECOND_QUARANTINED_AT_SHOULD_NOT_LEAK',
      'RAW_REVISION_MANIFEST_SHOULD_NOT_LEAK',
      'RAW_SECOND_REVISION_MANIFEST_SHOULD_NOT_LEAK',
      'RAW_REPOSITORY_ID_SHOULD_NOT_LEAK',
      'RAW_REVISION_ID_SHOULD_NOT_LEAK',
      'RAW_COMMIT_SHA_SHOULD_NOT_LEAK',
      'RAW_TREE_OID_SHOULD_NOT_LEAK',
      'RAW_TARGET_REF_SHOULD_NOT_LEAK',
      'RAW_RETAINING_REF_SHOULD_NOT_LEAK',
      'RAW_PIN_REASON_SHOULD_NOT_LEAK',
      'RAW_OVERLAY_GOAL_ID_SHOULD_NOT_LEAK',
      'RAW_JOB_OPERATION_ID_SHOULD_NOT_LEAK',
      'RAW_PROVIDER_GENERATION_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_STATUS_SHOULD_NOT_LEAK',
      'RAW_LEASE_STATUS_SHOULD_NOT_LEAK',
      'RAW_EXPIRED_SHOULD_NOT_LEAK',
      'RAW_DUE_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_DETAIL_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown canonical tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordCanonicalOperationTrace({
      projection: traceProjection,
      toolName: 'canonical_gc_status',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordCanonicalOperationTrace({
      projection: traceProjection,
      toolName: 'canonical_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordCanonicalOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'canonical_gc_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records canonical store traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'canonical-trace-test', clientName: 'canonical-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('canonical_index_status', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('canonical_gc_status', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('canonical_revision_list', {}, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['canonical.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.attributes?.['canonical.tool'] === 'canonical_index_status')?.attributes).toMatchObject({
      'canonical.operation': 'index_status',
      'canonical.status': 'healthy',
      'canonical.refs': 0,
      'canonical.returnedRefs': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['canonical.tool'] === 'canonical_gc_status')?.attributes).toMatchObject({
      'canonical.operation': 'gc_status',
      'canonical.status': 'healthy',
      'canonical.leaseStatus': 'free',
      'canonical.quarantineTotal': 0,
      'canonical.returnedQuarantineRows': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['canonical.tool'] === 'canonical_revision_list')?.attributes).toMatchObject({
      'canonical.operation': 'revision_list',
      'canonical.total': 0,
      'canonical.returned': 0,
      'canonical.revisions': 0,
    });
  });
});

describe('bounded workspace index tool traces (#136)', () => {
  it('records bounded index, status, watch and stop metrics without raw fields or paths', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordWorkspaceIndexOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-workspace-index',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 9,
        result,
      });
    };
    const snapshot = {
      version: 1,
      workspaceId: 'RAW_WORKSPACE_ID_SHOULD_NOT_LEAK',
      rootPath: 'RAW_ROOT_PATH_SHOULD_NOT_LEAK',
      indexedAt: 'RAW_INDEXED_AT_SHOULD_NOT_LEAK',
      lastFullScanAt: 'RAW_FULL_SCAN_AT_SHOULD_NOT_LEAK',
      entries: [
        { relativePath: 'RAW_RELATIVE_PATH_SHOULD_NOT_LEAK', kind: 'file', contentHash: 'RAW_CONTENT_HASH_SHOULD_NOT_LEAK', gitBlobSha: 'RAW_GIT_BLOB_SHA_SHOULD_NOT_LEAK', symbols: ['RAW_SYMBOL_SHOULD_NOT_LEAK'] },
        { relativePath: 'RAW_SECOND_PATH_SHOULD_NOT_LEAK', kind: 'directory' },
        { relativePath: 'RAW_THIRD_PATH_SHOULD_NOT_LEAK', kind: 'symlink' },
      ],
    };
    const watcher = {
      pendingEvents: 3,
      activeWorkers: 2,
      concurrency: 4,
      debounceMs: 25,
      enqueuedEvents: 10,
      coalescedEvents: 2,
      completedEvents: 8,
      failedEvents: 1,
      droppedEvents: 0,
    };

    record('workspace_index', snapshot);
    record('workspace_index_status', {
      indexed: true,
      snapshot,
      watcher,
      generation: 'RAW_GENERATION_SHOULD_NOT_LEAK',
      freshness: 'watching_clean',
      stale: false,
      entryCount: 3,
      entryLimit: 200,
      entriesTruncated: false,
    });
    record('workspace_index_watch', {
      indexed: true,
      snapshot: null,
      watcher,
      generation: 'RAW_GENERATION_SHOULD_NOT_LEAK',
      freshness: 'watching_pending',
      stale: true,
      entryCount: 0,
      entryLimit: 0,
      entriesTruncated: false,
    });
    record('workspace_index_stop', { stopped: true });
    record('workspace_index_status', {
      indexed: 'RAW_INDEXED_SHOULD_NOT_LEAK',
      freshness: 'RAW_FRESHNESS_SHOULD_NOT_LEAK',
      stale: 'RAW_STALE_SHOULD_NOT_LEAK',
      generation: 42,
      entryCount: -1,
      entryLimit: 'RAW_LIMIT_SHOULD_NOT_LEAK',
      entriesTruncated: 'RAW_TRUNCATED_SHOULD_NOT_LEAK',
      snapshot: { entries: 'RAW_ENTRIES_SHOULD_NOT_LEAK' },
      watcher: { pendingEvents: -1, failedEvents: 'RAW_FAILED_SHOULD_NOT_LEAK' },
    });
    record('workspace_index', {
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      rootPath: 'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
    }, true, 'WORKSPACE_NOT_FOUND');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.operation'] === 'index')?.attributes).toMatchObject({
      'workspaceIndex.observation': 'tool_operation',
      'workspaceIndex.tool': 'workspace_index',
      'workspaceIndex.outcome': 'ok',
      'workspaceIndex.durationMs': 9,
      'workspaceIndex.snapshotPresent': true,
      'workspaceIndex.entries': 3,
      'workspaceIndex.files': 1,
      'workspaceIndex.directories': 1,
      'workspaceIndex.symlinks': 1,
      'workspaceIndex.hasFullScanAt': true,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_status' && entry.attributes?.['workspaceIndex.freshness'] === 'watching_clean')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'status',
      'workspaceIndex.indexed': true,
      'workspaceIndex.freshness': 'watching_clean',
      'workspaceIndex.stale': false,
      'workspaceIndex.generationPresent': true,
      'workspaceIndex.entryCount': 3,
      'workspaceIndex.entryLimit': 200,
      'workspaceIndex.entriesTruncated': false,
      'workspaceIndex.snapshotPresent': true,
      'workspaceIndex.entries': 3,
      'workspaceIndex.watcherPresent': true,
      'workspaceIndex.pendingEvents': 3,
      'workspaceIndex.activeWorkers': 2,
      'workspaceIndex.concurrency': 4,
      'workspaceIndex.debounceMs': 25,
      'workspaceIndex.enqueuedEvents': 10,
      'workspaceIndex.coalescedEvents': 2,
      'workspaceIndex.completedEvents': 8,
      'workspaceIndex.failedEvents': 1,
      'workspaceIndex.droppedEvents': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_watch')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'watch',
      'workspaceIndex.freshness': 'watching_pending',
      'workspaceIndex.stale': true,
      'workspaceIndex.snapshotPresent': false,
      'workspaceIndex.watcherPresent': true,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_stop')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'stop',
      'workspaceIndex.stopped': true,
    });
    const unsafe = entries.filter((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_status' && entry.attributes?.['workspaceIndex.outcome'] === 'ok' && entry.attributes?.['workspaceIndex.freshness'] === undefined)[0];
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.indexed');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.freshness');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.stale');
    expect(unsafe?.attributes?.['workspaceIndex.generationPresent']).toBe(false);
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.entryCount');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.entryLimit');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.entriesTruncated');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.pendingEvents');
    expect(unsafe?.attributes).not.toHaveProperty('workspaceIndex.failedEvents');
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.outcome'] === 'error')?.attributes).toMatchObject({
      'workspaceIndex.tool': 'workspace_index',
      'workspaceIndex.operation': 'index',
      'workspaceIndex.outcome': 'error',
      'workspaceIndex.resultCode': 'WORKSPACE_NOT_FOUND',
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_ROOT_PATH_SHOULD_NOT_LEAK',
      'RAW_INDEXED_AT_SHOULD_NOT_LEAK',
      'RAW_FULL_SCAN_AT_SHOULD_NOT_LEAK',
      'RAW_RELATIVE_PATH_SHOULD_NOT_LEAK',
      'RAW_CONTENT_HASH_SHOULD_NOT_LEAK',
      'RAW_GIT_BLOB_SHA_SHOULD_NOT_LEAK',
      'RAW_SYMBOL_SHOULD_NOT_LEAK',
      'RAW_SECOND_PATH_SHOULD_NOT_LEAK',
      'RAW_THIRD_PATH_SHOULD_NOT_LEAK',
      'RAW_GENERATION_SHOULD_NOT_LEAK',
      'RAW_INDEXED_SHOULD_NOT_LEAK',
      'RAW_FRESHNESS_SHOULD_NOT_LEAK',
      'RAW_STALE_SHOULD_NOT_LEAK',
      'RAW_LIMIT_SHOULD_NOT_LEAK',
      'RAW_TRUNCATED_SHOULD_NOT_LEAK',
      'RAW_ENTRIES_SHOULD_NOT_LEAK',
      'RAW_FAILED_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown workspace index tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordWorkspaceIndexOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_index_status',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordWorkspaceIndexOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_index_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordWorkspaceIndexOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'workspace_index_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records workspace index traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'workspace-index-trace-test', clientName: 'workspace-index-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('workspace_index', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_index_status', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_index_watch', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_index_stop', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['workspaceIndex.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'index',
      'workspaceIndex.outcome': 'ok',
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_status')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'status',
      'workspaceIndex.indexed': true,
      'workspaceIndex.freshness': 'watching_clean',
      'workspaceIndex.stale': false,
      'workspaceIndex.entryCount': 2,
      'workspaceIndex.watcherPresent': false,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_watch')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'watch',
      'workspaceIndex.freshness': 'watching_clean',
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceIndex.tool'] === 'workspace_index_stop')?.attributes).toMatchObject({
      'workspaceIndex.operation': 'stop',
      'workspaceIndex.outcome': 'ok',
    });
  });
});

describe('bounded workspace management tool traces (#136)', () => {
  it('records bounded list, selection and info metrics without raw fields or ids', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordWorkspaceManagementOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-workspace-management',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 9,
        result,
      });
    };

    record('workspace_list', {
      value: [
        {
          id: 'RAW_WORKSPACE_ID_SHOULD_NOT_LEAK',
          displayName: 'RAW_DISPLAY_NAME_SHOULD_NOT_LEAK',
          rootPath: 'RAW_ROOT_PATH_SHOULD_NOT_LEAK',
          kind: 'project',
          branchName: 'RAW_BRANCH_NAME_SHOULD_NOT_LEAK',
          parentWorkspaceId: 'RAW_PARENT_WORKSPACE_ID_SHOULD_NOT_LEAK',
          checkpointId: 'RAW_CHECKPOINT_ID_SHOULD_NOT_LEAK',
        },
        { kind: 'machine_root' },
        { kind: 'goal', goalWorkspaceKind: 'git_worktree' },
        { kind: 'bogus' },
      ],
    });
    const selection = {
      primaryWorkspaceId: 'RAW_PRIMARY_ID_SHOULD_NOT_LEAK',
      activeWorkspaceIds: ['RAW_ACTIVE_ID_ONE_SHOULD_NOT_LEAK', 'RAW_ACTIVE_ID_TWO_SHOULD_NOT_LEAK'],
    };
    record('workspace_active_list', selection);
    record('workspace_activate', selection);
    record('workspace_deactivate', selection);
    record('workspace_set_primary', selection);
    const info = {
      id: 'RAW_INFO_ID_SHOULD_NOT_LEAK',
      kind: 'goal',
      goalWorkspaceKind: 'git_worktree',
      branchName: 'RAW_INFO_BRANCH_SHOULD_NOT_LEAK',
      parentWorkspaceId: 'RAW_INFO_PARENT_SHOULD_NOT_LEAK',
      checkpointId: 'RAW_INFO_CHECKPOINT_SHOULD_NOT_LEAK',
    };
    record('workspace_info', info);
    record('workspace_register', info);

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(7);
    expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_list')?.attributes).toMatchObject({
      'workspace.observation': 'tool_operation',
      'workspace.operation': 'list',
      'workspace.outcome': 'ok',
      'workspace.durationMs': 9,
      'workspace.count': 4,
      'workspace.projectCount': 1,
      'workspace.machineRootCount': 1,
      'workspace.goalCount': 1,
      'workspace.temporaryCount': 0,
      'workspace.inspectionCount': 0,
    });
    for (const [tool, operation] of [
      ['workspace_active_list', 'active_list'],
      ['workspace_activate', 'activate'],
      ['workspace_deactivate', 'deactivate'],
      ['workspace_set_primary', 'set_primary'],
    ] as const) {
      const attributes = entries.find((entry) => entry.attributes?.['workspace.tool'] === tool)?.attributes;
      expect(attributes).toMatchObject({
        'workspace.observation': 'tool_operation',
        'workspace.operation': operation,
        'workspace.outcome': 'ok',
        'workspace.active': 2,
        'workspace.primaryPresent': true,
      });
      expect(attributes).not.toHaveProperty('workspace.kind');
      expect(attributes).not.toHaveProperty('workspace.goalWorkspaceKind');
      expect(attributes).not.toHaveProperty('workspace.branchPresent');
      expect(attributes).not.toHaveProperty('workspace.parentPresent');
      expect(attributes).not.toHaveProperty('workspace.checkpointPresent');
    }
    for (const [tool, operation] of [
      ['workspace_info', 'info'],
      ['workspace_register', 'register'],
    ] as const) {
      expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === tool)?.attributes).toMatchObject({
        'workspace.observation': 'tool_operation',
        'workspace.operation': operation,
        'workspace.outcome': 'ok',
        'workspace.kind': 'goal',
        'workspace.goalWorkspaceKind': 'git_worktree',
        'workspace.branchPresent': true,
        'workspace.parentPresent': true,
        'workspace.checkpointPresent': true,
      });
    }
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_DISPLAY_NAME_SHOULD_NOT_LEAK',
      'RAW_ROOT_PATH_SHOULD_NOT_LEAK',
      'RAW_BRANCH_NAME_SHOULD_NOT_LEAK',
      'RAW_PARENT_WORKSPACE_ID_SHOULD_NOT_LEAK',
      'RAW_CHECKPOINT_ID_SHOULD_NOT_LEAK',
      'RAW_PRIMARY_ID_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_ID_ONE_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_ID_TWO_SHOULD_NOT_LEAK',
      'RAW_INFO_ID_SHOULD_NOT_LEAK',
      'RAW_INFO_BRANCH_SHOULD_NOT_LEAK',
      'RAW_INFO_PARENT_SHOULD_NOT_LEAK',
      'RAW_INFO_CHECKPOINT_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('drops unsafe workspace enums, wrong result shapes and error payloads', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordWorkspaceManagementOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        isError,
        resultCode,
        durationMs: 4,
        result,
      });
    };

    record('workspace_list', {
      value: [{ kind: 'bogus' }, { kind: 7 }, 'RAW_LIST_ITEM_SHOULD_NOT_LEAK', null],
    });
    record('workspace_info', {
      kind: 'RAW_KIND_SHOULD_NOT_LEAK',
      goalWorkspaceKind: 'RAW_GOAL_KIND_SHOULD_NOT_LEAK',
      branchName: '',
      parentWorkspaceId: 42,
      checkpointId: null,
    });
    record('workspace_active_list', {
      primaryWorkspaceId: '',
      activeWorkspaceIds: 'RAW_ACTIVE_IDS_SHOULD_NOT_LEAK',
    });
    record('workspace_activate', {
      primaryWorkspaceId: 17,
      activeWorkspaceIds: ['RAW_ACTIVE_ITEM_ONE_SHOULD_NOT_LEAK', 'RAW_ACTIVE_ITEM_TWO_SHOULD_NOT_LEAK', 'RAW_ACTIVE_ITEM_THREE_SHOULD_NOT_LEAK'],
    });
    record('workspace_register', {
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      path: 'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
    }, true, 'WORKSPACE_NOT_FOUND');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_list')?.attributes).toMatchObject({
      'workspace.count': 4,
      'workspace.projectCount': 0,
      'workspace.machineRootCount': 0,
      'workspace.goalCount': 0,
      'workspace.temporaryCount': 0,
      'workspace.inspectionCount': 0,
    });
    const unsafeInfo = entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_info')?.attributes;
    expect(unsafeInfo).not.toHaveProperty('workspace.kind');
    expect(unsafeInfo).not.toHaveProperty('workspace.goalWorkspaceKind');
    expect(unsafeInfo).toMatchObject({
      'workspace.branchPresent': false,
      'workspace.parentPresent': false,
      'workspace.checkpointPresent': false,
    });
    const unsafeActiveList = entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_active_list')?.attributes;
    expect(unsafeActiveList).not.toHaveProperty('workspace.active');
    expect(unsafeActiveList).not.toHaveProperty('workspace.primaryPresent');
    expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_activate')?.attributes).toMatchObject({
      'workspace.active': 3,
      'workspace.primaryPresent': false,
    });
    const error = entries.find((entry) => entry.attributes?.['workspace.outcome'] === 'error')?.attributes;
    expect(error).toMatchObject({
      'workspace.tool': 'workspace_register',
      'workspace.operation': 'register',
      'workspace.resultCode': 'WORKSPACE_NOT_FOUND',
    });
    expect(error).not.toHaveProperty('workspace.kind');
    expect(error).not.toHaveProperty('workspace.branchPresent');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_LIST_ITEM_SHOULD_NOT_LEAK',
      'RAW_KIND_SHOULD_NOT_LEAK',
      'RAW_GOAL_KIND_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_IDS_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_ITEM_ONE_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_ITEM_TWO_SHOULD_NOT_LEAK',
      'RAW_ACTIVE_ITEM_THREE_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown workspace management tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordWorkspaceManagementOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_list',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordWorkspaceManagementOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordWorkspaceManagementOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'workspace_list',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records workspace management traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'workspace-management-trace-test', clientName: 'workspace-management-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('workspace_list', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_active_list', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_activate', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_deactivate', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_set_primary', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_register', { path: '/tmp/unified-mpc-workspace-trace' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('workspace_info', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['workspace.observation'] === 'tool_operation');
    expect(entries).toHaveLength(7);
    expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === 'workspace_list')?.attributes).toMatchObject({
      'workspace.operation': 'list',
      'workspace.outcome': 'ok',
      'workspace.count': 1,
    });
    for (const [tool, operation] of [
      ['workspace_active_list', 'active_list'],
      ['workspace_activate', 'activate'],
      ['workspace_deactivate', 'deactivate'],
      ['workspace_set_primary', 'set_primary'],
    ] as const) {
      expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === tool)?.attributes).toMatchObject({
        'workspace.operation': operation,
        'workspace.outcome': 'ok',
        'workspace.active': 1,
        'workspace.primaryPresent': true,
      });
    }
    for (const [tool, operation] of [
      ['workspace_register', 'register'],
      ['workspace_info', 'info'],
    ] as const) {
      expect(entries.find((entry) => entry.attributes?.['workspace.tool'] === tool)?.attributes).toMatchObject({
        'workspace.operation': operation,
        'workspace.outcome': 'ok',
      });
    }
  });
});

describe('bounded workspace query tool traces (#136)', () => {
  it('records bounded tree and project snapshot metrics without raw fields or paths', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordWorkspaceQueryOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-workspace-query',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 11,
        result,
      });
    };

    record('workspace_tree', {
      entries: [
        { path: 'RAW_TREE_FILE_PATH_SHOULD_NOT_LEAK', type: 'file' },
        { path: 'RAW_TREE_DIRECTORY_PATH_SHOULD_NOT_LEAK', type: 'directory' },
        { path: 'RAW_TREE_SECOND_FILE_PATH_SHOULD_NOT_LEAK', type: 'file' },
        { path: 'RAW_TREE_BAD_TYPE_PATH_SHOULD_NOT_LEAK', type: 'RAW_TREE_ENTRY_TYPE_SHOULD_NOT_LEAK' },
      ],
      truncated: true,
    });
    record('project_snapshot', {
      project: {
        rootPath: 'RAW_PROJECT_ROOT_SHOULD_NOT_LEAK',
        kind: 'node',
        packageManager: 'pnpm',
        frameworks: ['react', 'typescript', 'RAW_FRAMEWORK_SHOULD_NOT_LEAK'],
        scripts: {
          RAW_SCRIPT_NAME_SHOULD_NOT_LEAK: 'RAW_SCRIPT_COMMAND_SHOULD_NOT_LEAK',
          test: 'RAW_TEST_COMMAND_SHOULD_NOT_LEAK',
        },
        configFiles: ['RAW_CONFIG_FILE_SHOULD_NOT_LEAK', 'package.json'],
      },
      git: { repository: true, changedFiles: 3, stagedFiles: 1, clean: false },
      tree: {
        entries: [
          { path: 'RAW_SNAPSHOT_FILE_PATH_SHOULD_NOT_LEAK', type: 'file' },
          { path: 'RAW_SNAPSHOT_DIRECTORY_PATH_SHOULD_NOT_LEAK', type: 'directory' },
        ],
        truncated: false,
      },
      runningProcesses: [
        { processId: 'RAW_PROCESS_ID_SHOULD_NOT_LEAK', executable: 'RAW_EXECUTABLE_SHOULD_NOT_LEAK', state: 'running' },
      ],
      recentProcessErrors: [
        { processId: 'RAW_ERROR_PROCESS_ID_SHOULD_NOT_LEAK', message: 'RAW_PROCESS_ERROR_SHOULD_NOT_LEAK' },
      ],
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.attributes?.['workspaceQuery.tool'] === 'workspace_tree')?.attributes).toMatchObject({
      'workspaceQuery.observation': 'tool_operation',
      'workspaceQuery.operation': 'tree',
      'workspaceQuery.outcome': 'ok',
      'workspaceQuery.durationMs': 11,
      'workspaceQuery.entries': 4,
      'workspaceQuery.files': 2,
      'workspaceQuery.directories': 1,
      'workspaceQuery.truncated': true,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceQuery.tool'] === 'project_snapshot')?.attributes).toMatchObject({
      'workspaceQuery.observation': 'tool_operation',
      'workspaceQuery.operation': 'snapshot',
      'workspaceQuery.outcome': 'ok',
      'workspaceQuery.durationMs': 11,
      'workspaceQuery.projectKind': 'node',
      'workspaceQuery.packageManager': 'pnpm',
      'workspaceQuery.frameworks': 3,
      'workspaceQuery.scripts': 2,
      'workspaceQuery.configFiles': 2,
      'workspaceQuery.gitRepository': true,
      'workspaceQuery.gitChangedFiles': 3,
      'workspaceQuery.gitStagedFiles': 1,
      'workspaceQuery.gitClean': false,
      'workspaceQuery.treePresent': true,
      'workspaceQuery.entries': 2,
      'workspaceQuery.files': 1,
      'workspaceQuery.directories': 1,
      'workspaceQuery.truncated': false,
      'workspaceQuery.runningProcesses': 1,
      'workspaceQuery.recentProcessErrors': 1,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_TREE_FILE_PATH_SHOULD_NOT_LEAK',
      'RAW_TREE_DIRECTORY_PATH_SHOULD_NOT_LEAK',
      'RAW_TREE_SECOND_FILE_PATH_SHOULD_NOT_LEAK',
      'RAW_TREE_BAD_TYPE_PATH_SHOULD_NOT_LEAK',
      'RAW_TREE_ENTRY_TYPE_SHOULD_NOT_LEAK',
      'RAW_PROJECT_ROOT_SHOULD_NOT_LEAK',
      'RAW_FRAMEWORK_SHOULD_NOT_LEAK',
      'RAW_SCRIPT_NAME_SHOULD_NOT_LEAK',
      'RAW_SCRIPT_COMMAND_SHOULD_NOT_LEAK',
      'RAW_TEST_COMMAND_SHOULD_NOT_LEAK',
      'RAW_CONFIG_FILE_SHOULD_NOT_LEAK',
      'RAW_SNAPSHOT_FILE_PATH_SHOULD_NOT_LEAK',
      'RAW_SNAPSHOT_DIRECTORY_PATH_SHOULD_NOT_LEAK',
      'RAW_PROCESS_ID_SHOULD_NOT_LEAK',
      'RAW_EXECUTABLE_SHOULD_NOT_LEAK',
      'RAW_ERROR_PROCESS_ID_SHOULD_NOT_LEAK',
      'RAW_PROCESS_ERROR_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('drops unsafe query enums, wrong result shapes and error payloads', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordWorkspaceQueryOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        isError,
        resultCode,
        durationMs: 5,
        result,
      });
    };

    record('workspace_tree', {
      entries: 'RAW_TREE_ENTRIES_SHOULD_NOT_LEAK',
      truncated: 'RAW_TREE_TRUNCATED_SHOULD_NOT_LEAK',
    });
    record('workspace_tree', {
      entries: [
        null,
        'RAW_TREE_ENTRY_SHOULD_NOT_LEAK',
        { path: 'RAW_VALID_PATH_SHOULD_NOT_LEAK', type: 'file' },
        { type: 'RAW_ENTRY_TYPE_SHOULD_NOT_LEAK' },
        { type: 'directory' },
      ],
      truncated: 1,
    });
    record('project_snapshot', {
      project: {
        kind: 'RAW_PROJECT_KIND_SHOULD_NOT_LEAK',
        packageManager: 'RAW_PACKAGE_MANAGER_SHOULD_NOT_LEAK',
        frameworks: 'RAW_FRAMEWORKS_SHOULD_NOT_LEAK',
        scripts: [],
        configFiles: 'RAW_CONFIG_FILES_SHOULD_NOT_LEAK',
      },
      git: {
        repository: 'RAW_REPOSITORY_SHOULD_NOT_LEAK',
        changedFiles: -1,
        stagedFiles: 'RAW_STAGED_FILES_SHOULD_NOT_LEAK',
        clean: 0,
      },
      tree: null,
      runningProcesses: 'RAW_RUNNING_PROCESSES_SHOULD_NOT_LEAK',
      recentProcessErrors: 'RAW_RECENT_ERRORS_SHOULD_NOT_LEAK',
    });
    record('project_snapshot', {
      error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      project: { kind: 'node', rootPath: 'RAW_ERROR_PATH_SHOULD_NOT_LEAK' },
    }, true, 'WORKSPACE_NOT_FOUND');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    const wrongTree = entries.filter((entry) => entry.attributes?.['workspaceQuery.tool'] === 'workspace_tree')[0]?.attributes;
    expect(wrongTree).not.toHaveProperty('workspaceQuery.entries');
    expect(wrongTree).not.toHaveProperty('workspaceQuery.files');
    expect(wrongTree).not.toHaveProperty('workspaceQuery.directories');
    expect(wrongTree).not.toHaveProperty('workspaceQuery.truncated');
    const mixedTree = entries.filter((entry) => entry.attributes?.['workspaceQuery.tool'] === 'workspace_tree')[1]?.attributes;
    expect(mixedTree).toMatchObject({
      'workspaceQuery.entries': 5,
      'workspaceQuery.files': 1,
      'workspaceQuery.directories': 1,
    });
    expect(mixedTree).not.toHaveProperty('workspaceQuery.truncated');
    const unsafeSnapshot = entries.find((entry) => entry.attributes?.['workspaceQuery.operation'] === 'snapshot' && entry.attributes?.['workspaceQuery.outcome'] === 'ok')?.attributes;
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.projectKind');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.packageManager');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.frameworks');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.scripts');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.configFiles');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.gitRepository');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.gitChangedFiles');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.gitStagedFiles');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.gitClean');
    expect(unsafeSnapshot).toMatchObject({ 'workspaceQuery.treePresent': false });
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.runningProcesses');
    expect(unsafeSnapshot).not.toHaveProperty('workspaceQuery.recentProcessErrors');
    const error = entries.find((entry) => entry.attributes?.['workspaceQuery.outcome'] === 'error')?.attributes;
    expect(error).toMatchObject({
      'workspaceQuery.tool': 'project_snapshot',
      'workspaceQuery.operation': 'snapshot',
      'workspaceQuery.resultCode': 'WORKSPACE_NOT_FOUND',
    });
    expect(error).not.toHaveProperty('workspaceQuery.projectKind');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_TREE_ENTRIES_SHOULD_NOT_LEAK',
      'RAW_TREE_TRUNCATED_SHOULD_NOT_LEAK',
      'RAW_TREE_ENTRY_SHOULD_NOT_LEAK',
      'RAW_VALID_PATH_SHOULD_NOT_LEAK',
      'RAW_ENTRY_TYPE_SHOULD_NOT_LEAK',
      'RAW_PROJECT_KIND_SHOULD_NOT_LEAK',
      'RAW_PACKAGE_MANAGER_SHOULD_NOT_LEAK',
      'RAW_FRAMEWORKS_SHOULD_NOT_LEAK',
      'RAW_CONFIG_FILES_SHOULD_NOT_LEAK',
      'RAW_REPOSITORY_SHOULD_NOT_LEAK',
      'RAW_STAGED_FILES_SHOULD_NOT_LEAK',
      'RAW_RUNNING_PROCESSES_SHOULD_NOT_LEAK',
      'RAW_RECENT_ERRORS_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_PATH_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown workspace query tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordWorkspaceQueryOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_tree',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordWorkspaceQueryOperationTrace({
      projection: traceProjection,
      toolName: 'workspace_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordWorkspaceQueryOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'workspace_tree',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records workspace query traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'workspace-query-trace-test', clientName: 'workspace-query-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('workspace_tree', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('project_snapshot', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['workspaceQuery.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.attributes?.['workspaceQuery.tool'] === 'workspace_tree')?.attributes).toMatchObject({
      'workspaceQuery.operation': 'tree',
      'workspaceQuery.outcome': 'ok',
      'workspaceQuery.entries': 0,
      'workspaceQuery.files': 0,
      'workspaceQuery.directories': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['workspaceQuery.tool'] === 'project_snapshot')?.attributes).toMatchObject({
      'workspaceQuery.operation': 'snapshot',
      'workspaceQuery.outcome': 'ok',
    });
  });
});

describe('bounded session recovery and verification tool traces (#136)', () => {
  it('records allowlisted handoff, verification and resume metrics without raw content', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordSessionOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-id-should-not-leak',
        executionGeneration: 4,
        isError,
        resultCode,
        durationMs: 7,
        result,
      });
    };

    record('session_handoff', {
      prompt: 'RAW_HANDOFF_PROMPT_SHOULD_NOT_LEAK',
      tracker_path: 'RAW_TRACKER_PATH_SHOULD_NOT_LEAK',
      tracker_excerpt: 'RAW_TRACKER_EXCERPT_SHOULD_NOT_LEAK',
      changed_files: ['RAW_CHANGED_FILE_SHOULD_NOT_LEAK', 'RAW_CHANGED_FILE_TWO_SHOULD_NOT_LEAK'],
      git_status: [{ path: 'RAW_STATUS_PATH_SHOULD_NOT_LEAK' }],
      git_diff: {
        unstaged: 'RAW_UNSTAGED_DIFF_SHOULD_NOT_LEAK',
        staged: '',
        truncated: true,
      },
      background_tasks: [{ task_id: 'RAW_TASK_ID_SHOULD_NOT_LEAK', state: 'running' }],
      workspace_journal: {
        workspaceId: 'RAW_JOURNAL_WORKSPACE_SHOULD_NOT_LEAK',
        generatedAt: 'RAW_GENERATED_AT_SHOULD_NOT_LEAK',
        cursor: 42,
        truncated: true,
        olderCursor: 7,
        events: [
          { sequence: 1, operationKind: 'tool', toolName: 'RAW_JOURNAL_TOOL_SHOULD_NOT_LEAK', summary: 'RAW_JOURNAL_SUMMARY_SHOULD_NOT_LEAK', open: true },
          { sequence: 2, operationKind: 'tool', summary: 'RAW_SUPERSEDED_SUMMARY_SHOULD_NOT_LEAK', superseded: true },
        ],
        openReferences: { count: 3, latestSequence: 8 },
      },
    });
    record('session_handoff', { workspace_journal: null });
    record('session_handoff', {});
    record('verify_incremental', {
      cache: 'miss',
      reuse: 'stale',
      cache_key: 'RAW_CACHE_KEY_SHOULD_NOT_LEAK',
      changed_files: ['RAW_VERIFY_CHANGED_FILE_SHOULD_NOT_LEAK'],
      passed: true,
      process_id: 'RAW_PROCESS_ID_SHOULD_NOT_LEAK',
      state: 'exited',
      command: {
        executable: 'RAW_EXECUTABLE_SHOULD_NOT_LEAK',
        args: ['RAW_ARGUMENT_SHOULD_NOT_LEAK'],
        cwd: 'RAW_CWD_SHOULD_NOT_LEAK',
      },
      exit_code: 0,
      logs: ['RAW_LOG_LINE_SHOULD_NOT_LEAK'],
      logs_truncated: false,
      verified_at: 'RAW_VERIFIED_AT_SHOULD_NOT_LEAK',
    });
    record('workspace_resume', {
      workspaceId: 'RAW_RESUME_WORKSPACE_SHOULD_NOT_LEAK',
      generatedAt: 'RAW_RESUME_GENERATED_AT_SHOULD_NOT_LEAK',
      cursor: 9,
      truncated: false,
      olderCursor: null,
      events: [
        { sequence: 1, summary: 'RAW_RESUME_SUMMARY_SHOULD_NOT_LEAK', open: true },
        { sequence: 2, summary: 'RAW_RESUME_SUPERSEDED_SHOULD_NOT_LEAK', superseded: true },
      ],
      openReferences: { count: 1, latestSequence: 2 },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    expect(entries[0]).toMatchObject({
      context: {
        traceId: TRACE_ID,
        parentSpanId: PARENT_SPAN_ID,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-id-should-not-leak',
        executionGeneration: 4,
      },
      attributes: {
        'session.observation': 'tool_operation',
        'session.tool': 'session_handoff',
        'session.operation': 'handoff',
        'session.outcome': 'ok',
        'session.durationMs': 7,
        'session.changedFiles': 2,
        'session.gitStatusEntries': 1,
        'session.gitUnstagedPresent': true,
        'session.gitStagedPresent': false,
        'session.gitDiffTruncated': true,
        'session.backgroundTasks': 1,
        'session.journalState': 'available',
        'session.journalEvents': 2,
        'session.journalOpenEvents': 1,
        'session.journalSupersededEvents': 1,
        'session.journalTruncated': true,
        'session.journalOlderCursorPresent': true,
        'session.journalOpenReferences': 3,
      },
    });
    expect(entries[1]?.attributes).toMatchObject({
      'session.tool': 'session_handoff',
      'session.operation': 'handoff',
      'session.journalState': 'unreadable',
    });
    expect(entries[2]?.attributes).toMatchObject({
      'session.tool': 'session_handoff',
      'session.operation': 'handoff',
      'session.journalState': 'absent',
    });
    expect(entries[3]?.attributes).toMatchObject({
      'session.tool': 'verify_incremental',
      'session.operation': 'verify',
      'session.outcome': 'ok',
      'session.verifyCache': 'miss',
      'session.verifyReuse': 'stale',
      'session.verifyPassed': true,
      'session.verifyProcessState': 'exited',
      'session.verifyExitCode': 0,
      'session.verifyLogEntries': 1,
      'session.verifyLogsTruncated': false,
      'session.changedFiles': 1,
    });
    expect(entries[4]?.attributes).toMatchObject({
      'session.tool': 'workspace_resume',
      'session.operation': 'resume',
      'session.outcome': 'ok',
      'session.resumeEvents': 2,
      'session.resumeOpenEvents': 1,
      'session.resumeSupersededEvents': 1,
      'session.resumeTruncated': false,
      'session.resumeOlderCursorPresent': false,
      'session.resumeOpenReferences': 1,
    });

    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_HANDOFF_PROMPT_SHOULD_NOT_LEAK',
      'RAW_TRACKER_PATH_SHOULD_NOT_LEAK',
      'RAW_TRACKER_EXCERPT_SHOULD_NOT_LEAK',
      'RAW_CHANGED_FILE_SHOULD_NOT_LEAK',
      'RAW_CHANGED_FILE_TWO_SHOULD_NOT_LEAK',
      'RAW_STATUS_PATH_SHOULD_NOT_LEAK',
      'RAW_UNSTAGED_DIFF_SHOULD_NOT_LEAK',
      'RAW_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_JOURNAL_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_GENERATED_AT_SHOULD_NOT_LEAK',
      'RAW_JOURNAL_TOOL_SHOULD_NOT_LEAK',
      'RAW_JOURNAL_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_SUPERSEDED_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_CACHE_KEY_SHOULD_NOT_LEAK',
      'RAW_VERIFY_CHANGED_FILE_SHOULD_NOT_LEAK',
      'RAW_PROCESS_ID_SHOULD_NOT_LEAK',
      'RAW_EXECUTABLE_SHOULD_NOT_LEAK',
      'RAW_ARGUMENT_SHOULD_NOT_LEAK',
      'RAW_CWD_SHOULD_NOT_LEAK',
      'RAW_LOG_LINE_SHOULD_NOT_LEAK',
      'RAW_VERIFIED_AT_SHOULD_NOT_LEAK',
      'RAW_RESUME_WORKSPACE_SHOULD_NOT_LEAK',
      'RAW_RESUME_GENERATED_AT_SHOULD_NOT_LEAK',
      'RAW_RESUME_SUMMARY_SHOULD_NOT_LEAK',
      'RAW_RESUME_SUPERSEDED_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('drops unsafe session enums, wrong result shapes and error payloads', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordSessionOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        isError,
        resultCode,
        durationMs: 5,
        result,
      });
    };

    record('session_handoff', {
      prompt: 'RAW_ERROR_HANDOFF_SHOULD_NOT_LEAK',
      changed_files: 'RAW_CHANGED_FILES_SHOULD_NOT_LEAK',
      git_status: 'RAW_GIT_STATUS_SHOULD_NOT_LEAK',
      git_diff: { unstaged: 1, staged: 'RAW_STAGED_DIFF_SHOULD_NOT_LEAK', truncated: 'yes' },
      background_tasks: 'RAW_BACKGROUND_TASKS_SHOULD_NOT_LEAK',
      workspace_journal: 'RAW_JOURNAL_SHOULD_NOT_LEAK',
    });
    record('verify_incremental', {
      cache: 'RAW_CACHE_ENUM_SHOULD_NOT_LEAK',
      reuse: 'RAW_REUSE_ENUM_SHOULD_NOT_LEAK',
      passed: 'RAW_PASSED_SHOULD_NOT_LEAK',
      state: 'RAW_STATE_ENUM_SHOULD_NOT_LEAK',
      exit_code: -1,
      logs: 'RAW_LOGS_SHOULD_NOT_LEAK',
      logs_truncated: 0,
      changed_files: 'RAW_VERIFY_CHANGED_FILES_SHOULD_NOT_LEAK',
      error: 'RAW_VERIFY_ERROR_SHOULD_NOT_LEAK',
    });
    record('workspace_resume', {
      events: 'RAW_RESUME_EVENTS_SHOULD_NOT_LEAK',
      truncated: 1,
      olderCursor: 'RAW_OLDER_CURSOR_SHOULD_NOT_LEAK',
      openReferences: 'RAW_OPEN_REFERENCES_SHOULD_NOT_LEAK',
      error: 'RAW_RESUME_ERROR_SHOULD_NOT_LEAK',
    });
    record('verify_incremental', {
      cache: 'hit',
      passed: true,
      error: 'RAW_ERROR_PAYLOAD_SHOULD_NOT_LEAK',
    }, true, 'PROCESS_TIMEOUT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    const unsafeHandoff = entries.find((entry) => entry.attributes?.['session.tool'] === 'session_handoff')?.attributes;
    for (const key of [
      'session.changedFiles',
      'session.gitStatusEntries',
      'session.gitUnstagedPresent',
      'session.gitStagedPresent',
      'session.gitDiffTruncated',
      'session.backgroundTasks',
      'session.journalState',
    ]) expect(unsafeHandoff).not.toHaveProperty(key);
    const unsafeVerify = entries.find((entry) => entry.attributes?.['session.tool'] === 'verify_incremental' && entry.attributes?.['session.outcome'] === 'ok')?.attributes;
    for (const key of [
      'session.verifyCache',
      'session.verifyReuse',
      'session.verifyPassed',
      'session.verifyProcessState',
      'session.verifyExitCode',
      'session.verifyLogEntries',
      'session.verifyLogsTruncated',
      'session.changedFiles',
    ]) expect(unsafeVerify).not.toHaveProperty(key);
    const unsafeResume = entries.find((entry) => entry.attributes?.['session.tool'] === 'workspace_resume')?.attributes;
    for (const key of [
      'session.resumeEvents',
      'session.resumeTruncated',
      'session.resumeOlderCursorPresent',
      'session.resumeOpenReferences',
    ]) expect(unsafeResume).not.toHaveProperty(key);
    const failed = entries.find((entry) => entry.attributes?.['session.outcome'] === 'error')?.attributes;
    expect(failed).toMatchObject({
      'session.tool': 'verify_incremental',
      'session.resultCode': 'PROCESS_TIMEOUT',
    });
    expect(failed).not.toHaveProperty('session.verifyCache');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_ERROR_HANDOFF_SHOULD_NOT_LEAK',
      'RAW_CHANGED_FILES_SHOULD_NOT_LEAK',
      'RAW_GIT_STATUS_SHOULD_NOT_LEAK',
      'RAW_STAGED_DIFF_SHOULD_NOT_LEAK',
      'RAW_BACKGROUND_TASKS_SHOULD_NOT_LEAK',
      'RAW_JOURNAL_SHOULD_NOT_LEAK',
      'RAW_CACHE_ENUM_SHOULD_NOT_LEAK',
      'RAW_REUSE_ENUM_SHOULD_NOT_LEAK',
      'RAW_PASSED_SHOULD_NOT_LEAK',
      'RAW_STATE_ENUM_SHOULD_NOT_LEAK',
      'RAW_LOGS_SHOULD_NOT_LEAK',
      'RAW_VERIFY_CHANGED_FILES_SHOULD_NOT_LEAK',
      'RAW_VERIFY_ERROR_SHOULD_NOT_LEAK',
      'RAW_RESUME_EVENTS_SHOULD_NOT_LEAK',
      'RAW_OLDER_CURSOR_SHOULD_NOT_LEAK',
      'RAW_OPEN_REFERENCES_SHOULD_NOT_LEAK',
      'RAW_RESUME_ERROR_SHOULD_NOT_LEAK',
      'RAW_ERROR_PAYLOAD_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown session tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_handoff',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordSessionOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'session_handoff',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records session recovery traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'session-trace-test', clientName: 'session-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('workspace_resume', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('verify_incremental', { workspaceId: WORKSPACE_ID, userConfirmed: true }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('session_handoff', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['session.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.attributes?.['session.tool'] === 'workspace_resume')?.attributes).toMatchObject({
      'session.operation': 'resume',
      'session.outcome': 'ok',
      'session.resumeEvents': 0,
      'session.resumeTruncated': false,
      'session.resumeOpenReferences': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['session.tool'] === 'verify_incremental')?.attributes).toMatchObject({
      'session.operation': 'verify',
      'session.outcome': 'ok',
      'session.verifyCache': 'miss',
      'session.verifyReuse': 'unknown',
      'session.verifyPassed': true,
      'session.verifyProcessState': 'exited',
      'session.verifyExitCode': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['session.tool'] === 'session_handoff')?.attributes).toMatchObject({
      'session.operation': 'handoff',
      'session.outcome': 'ok',
      'session.changedFiles': 0,
      'session.gitStatusEntries': 0,
      'session.backgroundTasks': 0,
      'session.journalState': 'available',
      'session.journalEvents': 0,
    });
  });
});

describe('bounded scheduled continuation tool traces (#136)', () => {
  it('records allowlisted prepare, receipt, claim, get, expedite and cancel metrics without raw content', () => {
    const traceProjection = projection(64);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordScheduledContinuationOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        workspaceId: WORKSPACE_ID,
        executionGeneration: 3,
        isError,
        resultCode,
        durationMs: 9,
        result,
      });
    };

    const baseSnapshot = {
      continuationId: 'RAW_CONTINUATION_ID_SHOULD_NOT_LEAK',
      goalId: 'RAW_SNAPSHOT_GOAL_ID_SHOULD_NOT_LEAK',
      generation: 4,
      sourceGoalRevision: 12,
      status: 'scheduled',
      occurrence: 'interval',
      intervalMinutes: 60,
      destination: 'current_chat',
      executionPreference: 'cloud',
      confirmedRunsOn: 'cloud',
      dueAt: 'RAW_DUE_AT_SHOULD_NOT_LEAK',
      pendingDueAt: 'RAW_PENDING_DUE_AT_SHOULD_NOT_LEAK',
      nativeTaskId: 'RAW_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      rescheduleReason: 'expedite:host_deadline_warning',
      rescheduleCount: 2,
      lastCollisionAt: 'RAW_LAST_COLLISION_SHOULD_NOT_LEAK',
      lastRescheduledAt: 'RAW_LAST_RESCHEDULED_SHOULD_NOT_LEAK',
      orphanProbeStartedAt: 'RAW_ORPHAN_PROBE_STARTED_SHOULD_NOT_LEAK',
      orphanProbeLeaseGeneration: 3,
      orphanProbeActivitySeq: 9,
      orphanRecoveryCount: 1,
      version: 5,
      createdAt: 'RAW_CREATED_AT_SHOULD_NOT_LEAK',
      updatedAt: 'RAW_UPDATED_AT_SHOULD_NOT_LEAK',
      sourceSessionId: 'RAW_SOURCE_SESSION_ID_SHOULD_NOT_LEAK',
      requestFingerprint: 'RAW_REQUEST_FINGERPRINT_SHOULD_NOT_LEAK',
      lastDetail: 'RAW_LAST_DETAIL_SHOULD_NOT_LEAK',
    };

    record('prepare_scheduled_continuation', {
      outcome: 'prepared',
      watchdogAction: 'create',
      nextRequiredAction: 'create_native_recurring_task_and_record_receipt_before_yield',
      handoffReady: false,
      nativeTaskConfirmationRequired: true,
      currentRunMayContinue: true,
      handoffDeadlineAt: null,
      scheduleRequest: {
        prompt: 'RAW_SCHEDULE_PROMPT_SHOULD_NOT_LEAK',
        schedule: 'RAW_SCHEDULE_VEVENT_SHOULD_NOT_LEAK',
        name: 'RAW_SCHEDULE_NAME_SHOULD_NOT_LEAK',
      },
      taskUpdateRequest: {
        prompt: 'RAW_UPDATE_PROMPT_SHOULD_NOT_LEAK',
      },
      continuation: baseSnapshot,
      goal: { status: 'active', objective: 'RAW_GOAL_OBJECTIVE_SHOULD_NOT_LEAK' },
    });
    record('record_scheduled_continuation_receipt', {
      continuationId: 'RAW_RECEIPT_CONTINUATION_ID_SHOULD_NOT_LEAK',
      status: 'cancelled',
      occurrence: 'once',
      executionPreference: 'auto',
      confirmedRunsOn: 'unverified',
      rescheduleCount: 0,
      orphanRecoveryCount: 0,
      version: 9,
      generation: 1,
      detail: 'RAW_RECEIPT_DETAIL_SHOULD_NOT_LEAK',
    });
    record('claim_scheduled_continuation', {
      outcome: 'admission_required',
      acquisition: 'orphan_recovered',
      reason: 'native_task_unconfirmed',
      nextRequiredAction: 'retry_goal_workspace_admission_with_current_lease',
      currentWakeMayReturn: false,
      handoffReady: false,
      admissionRequired: true,
      admissionError: {
        code: 'RAW_ADMISSION_CODE_SHOULD_NOT_LEAK',
        message: 'RAW_ADMISSION_MESSAGE_SHOULD_NOT_LEAK',
      },
      retryAfterSeconds: 30,
      leaseGeneration: 7,
      admissionGeneration: 2,
      runKey: 'RAW_RUN_KEY_SHOULD_NOT_LEAK',
      leaseToken: 'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
      scheduleRequest: { prompt: 'RAW_CLAIM_SCHEDULE_PROMPT_SHOULD_NOT_LEAK' },
      taskUpdateRequest: { prompt: 'RAW_CLAIM_UPDATE_PROMPT_SHOULD_NOT_LEAK' },
      successor: {
        continuationId: 'RAW_SUCCESSOR_ID_SHOULD_NOT_LEAK',
        status: 'prepared',
        nativeTaskId: 'RAW_SUCCESSOR_NATIVE_ID_SHOULD_NOT_LEAK',
      },
      continuation: baseSnapshot,
      goal: { status: 'blocked', objective: 'RAW_CLAIM_GOAL_OBJECTIVE_SHOULD_NOT_LEAK' },
    });
    record('get_scheduled_continuation', {
      continuationId: 'RAW_GET_CONTINUATION_ID_SHOULD_NOT_LEAK',
      status: 'cancel_required',
      occurrence: 'once',
      executionPreference: 'local',
      confirmedRunsOn: 'local',
      rescheduleReason: 'collision',
      intervalMinutes: 60,
      rescheduleCount: 1,
      orphanRecoveryCount: 0,
      generation: 2,
      version: 3,
      nativeTaskId: 'RAW_GET_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      pendingDueAt: undefined,
      lastCollisionAt: '',
      lastRescheduledAt: undefined,
      orphanProbeStartedAt: undefined,
    });
    record('expedite_scheduled_continuation', {
      outcome: 'update_required',
      continuation: {
        continuationId: 'RAW_EXPEDITE_CONTINUATION_ID_SHOULD_NOT_LEAK',
        status: 'reschedule_required',
        occurrence: 'once',
        executionPreference: 'cloud',
        confirmedRunsOn: 'cloud',
        rescheduleCount: 0,
        orphanRecoveryCount: 0,
        generation: 5,
        version: 6,
      },
      handoffDeadlineAt: 'RAW_EXPEDITE_DEADLINE_SHOULD_NOT_LEAK',
      taskUpdateRequest: { schedule: 'RAW_EXPEDITE_SCHEDULE_SHOULD_NOT_LEAK' },
    });
    record('cancel_scheduled_continuation', {
      outcome: 'cleanup_required',
      continuation: baseSnapshot,
      cancellation: {
        action: 'make_native_task_non_runnable',
        continuationId: 'RAW_CANCEL_CONTINUATION_ID_SHOULD_NOT_LEAK',
        nativeTaskId: 'RAW_CANCEL_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
        provider: 'chatgpt_scheduled_task',
        expectedContinuationVersion: 5,
        receiptRequired: true,
        requiredEffect: 'non_runnable',
        reason: 'live_task_confirmed',
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      executionGeneration: 3,
    });
    expect(entries[0]?.attributes).toMatchObject({
      'scheduledContinuation.observation': 'tool_operation',
      'scheduledContinuation.tool': 'prepare_scheduled_continuation',
      'scheduledContinuation.operation': 'prepare',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.durationMs': 9,
      'scheduledContinuation.resultOutcome': 'prepared',
      'scheduledContinuation.watchdogAction': 'create',
      'scheduledContinuation.nextRequiredAction': 'create_native_recurring_task_and_record_receipt_before_yield',
      'scheduledContinuation.handoffReady': false,
      'scheduledContinuation.nativeTaskConfirmationRequired': true,
      'scheduledContinuation.currentRunMayContinue': true,
      'scheduledContinuation.handoffDeadlinePresent': false,
      'scheduledContinuation.scheduleRequestPresent': true,
      'scheduledContinuation.taskUpdateRequestPresent': true,
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'scheduled',
      'scheduledContinuation.occurrence': 'interval',
      'scheduledContinuation.executionPreference': 'cloud',
      'scheduledContinuation.confirmedRunsOn': 'cloud',
      'scheduledContinuation.rescheduleReason': 'expedite:host_deadline_warning',
      'scheduledContinuation.rescheduleCount': 2,
      'scheduledContinuation.orphanRecoveryCount': 1,
      'scheduledContinuation.version': 5,
      'scheduledContinuation.nativeTaskIdPresent': true,
      'scheduledContinuation.pendingDueAtPresent': true,
      'goal.state': 'active',
    });
    expect(entries[1]?.attributes).toMatchObject({
      'scheduledContinuation.tool': 'record_scheduled_continuation_receipt',
      'scheduledContinuation.operation': 'record_receipt',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'cancelled',
      'scheduledContinuation.occurrence': 'once',
      'scheduledContinuation.executionPreference': 'auto',
      'scheduledContinuation.confirmedRunsOn': 'unverified',
      'scheduledContinuation.rescheduleCount': 0,
      'scheduledContinuation.orphanRecoveryCount': 0,
      'scheduledContinuation.version': 9,
      'scheduledContinuation.nativeTaskIdPresent': false,
      'scheduledContinuation.pendingDueAtPresent': false,
    });
    expect(entries[2]?.attributes).toMatchObject({
      'scheduledContinuation.tool': 'claim_scheduled_continuation',
      'scheduledContinuation.operation': 'claim',
      'scheduledContinuation.resultOutcome': 'admission_required',
      'scheduledContinuation.acquisition': 'orphan_recovered',
      'scheduledContinuation.reason': 'native_task_unconfirmed',
      'scheduledContinuation.nextRequiredAction': 'retry_goal_workspace_admission_with_current_lease',
      'scheduledContinuation.currentWakeMayReturn': false,
      'scheduledContinuation.handoffReady': false,
      'scheduledContinuation.admissionRequired': true,
      'scheduledContinuation.retryAfterSeconds': 30,
      'scheduledContinuation.leaseGeneration': 7,
      'scheduledContinuation.admissionGeneration': 2,
      'scheduledContinuation.scheduleRequestPresent': true,
      'scheduledContinuation.taskUpdateRequestPresent': true,
      'scheduledContinuation.successorPresent': true,
      'scheduledContinuation.successorStatus': 'prepared',
      'scheduledContinuation.status': 'scheduled',
      'goal.state': 'blocked',
    });
    expect(entries[3]?.attributes).toMatchObject({
      'scheduledContinuation.tool': 'get_scheduled_continuation',
      'scheduledContinuation.operation': 'get',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'cancel_required',
      'scheduledContinuation.occurrence': 'once',
      'scheduledContinuation.executionPreference': 'local',
      'scheduledContinuation.confirmedRunsOn': 'local',
      'scheduledContinuation.rescheduleReason': 'collision',
      'scheduledContinuation.rescheduleCount': 1,
      'scheduledContinuation.orphanRecoveryCount': 0,
      'scheduledContinuation.version': 3,
      'scheduledContinuation.nativeTaskIdPresent': true,
      'scheduledContinuation.pendingDueAtPresent': false,
    });
    expect(entries[4]?.attributes).toMatchObject({
      'scheduledContinuation.tool': 'expedite_scheduled_continuation',
      'scheduledContinuation.operation': 'expedite',
      'scheduledContinuation.resultOutcome': 'update_required',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'reschedule_required',
      'scheduledContinuation.handoffDeadlinePresent': true,
      'scheduledContinuation.taskUpdateRequestPresent': true,
    });
    expect(entries[5]?.attributes).toMatchObject({
      'scheduledContinuation.tool': 'cancel_scheduled_continuation',
      'scheduledContinuation.operation': 'cancel',
      'scheduledContinuation.resultOutcome': 'cleanup_required',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.cancellationPresent': true,
      'scheduledContinuation.cancellationAction': 'make_native_task_non_runnable',
      'scheduledContinuation.cancellationReason': 'live_task_confirmed',
      'scheduledContinuation.cancellationReceiptRequired': true,
      'scheduledContinuation.cancellationRequiredEffect': 'non_runnable',
      'scheduledContinuation.cancellationNativeTaskIdPresent': true,
    });

    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CONTINUATION_ID_SHOULD_NOT_LEAK',
      'RAW_SNAPSHOT_GOAL_ID_SHOULD_NOT_LEAK',
      'RAW_DUE_AT_SHOULD_NOT_LEAK',
      'RAW_PENDING_DUE_AT_SHOULD_NOT_LEAK',
      'RAW_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_LAST_COLLISION_SHOULD_NOT_LEAK',
      'RAW_LAST_RESCHEDULED_SHOULD_NOT_LEAK',
      'RAW_ORPHAN_PROBE_STARTED_SHOULD_NOT_LEAK',
      'RAW_CREATED_AT_SHOULD_NOT_LEAK',
      'RAW_UPDATED_AT_SHOULD_NOT_LEAK',
      'RAW_SOURCE_SESSION_ID_SHOULD_NOT_LEAK',
      'RAW_REQUEST_FINGERPRINT_SHOULD_NOT_LEAK',
      'RAW_LAST_DETAIL_SHOULD_NOT_LEAK',
      'RAW_SCHEDULE_PROMPT_SHOULD_NOT_LEAK',
      'RAW_SCHEDULE_VEVENT_SHOULD_NOT_LEAK',
      'RAW_SCHEDULE_NAME_SHOULD_NOT_LEAK',
      'RAW_UPDATE_PROMPT_SHOULD_NOT_LEAK',
      'RAW_GOAL_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_CONTINUATION_ID_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_DETAIL_SHOULD_NOT_LEAK',
      'RAW_ADMISSION_CODE_SHOULD_NOT_LEAK',
      'RAW_ADMISSION_MESSAGE_SHOULD_NOT_LEAK',
      'RAW_RUN_KEY_SHOULD_NOT_LEAK',
      'RAW_LEASE_TOKEN_SHOULD_NOT_LEAK',
      'RAW_CLAIM_SCHEDULE_PROMPT_SHOULD_NOT_LEAK',
      'RAW_CLAIM_UPDATE_PROMPT_SHOULD_NOT_LEAK',
      'RAW_SUCCESSOR_ID_SHOULD_NOT_LEAK',
      'RAW_SUCCESSOR_NATIVE_ID_SHOULD_NOT_LEAK',
      'RAW_CLAIM_GOAL_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_GET_CONTINUATION_ID_SHOULD_NOT_LEAK',
      'RAW_GET_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_CONTINUATION_ID_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_DEADLINE_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_SCHEDULE_SHOULD_NOT_LEAK',
      'RAW_CANCEL_CONTINUATION_ID_SHOULD_NOT_LEAK',
      'RAW_CANCEL_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('drops unsafe enums, wrong result shapes and error payloads', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
    ): void => {
      recordScheduledContinuationOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}-${traceProjection.size}`,
        isError,
        resultCode,
        durationMs: 5,
        result,
      });
    };

    record('prepare_scheduled_continuation', {
      outcome: 'RAW_PREPARE_OUTCOME_ENUM_SHOULD_NOT_LEAK',
      watchdogAction: 'RAW_WATCHDOG_ACTION_SHOULD_NOT_LEAK',
      nextRequiredAction: 'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
      handoffReady: 'RAW_HANDOFF_READY_SHOULD_NOT_LEAK',
      nativeTaskConfirmationRequired: 'RAW_NATIVE_CONFIRMATION_SHOULD_NOT_LEAK',
      currentRunMayContinue: 'RAW_CURRENT_MAY_CONTINUE_SHOULD_NOT_LEAK',
      handoffDeadlineAt: 123,
      scheduleRequest: 'RAW_SCHEDULE_REQUEST_SHAPE_SHOULD_NOT_LEAK',
      taskUpdateRequest: 42,
      continuation: 'RAW_CONTINUATION_SHAPE_SHOULD_NOT_LEAK',
      goal: 'RAW_GOAL_SHAPE_SHOULD_NOT_LEAK',
    });
    record('record_scheduled_continuation_receipt', {
      status: 'RAW_RECEIPT_STATUS_SHOULD_NOT_LEAK',
      occurrence: 'RAW_RECEIPT_OCCURRENCE_SHOULD_NOT_LEAK',
      executionPreference: 'RAW_RECEIPT_PREFERENCE_SHOULD_NOT_LEAK',
      confirmedRunsOn: 'RAW_RECEIPT_RUNS_ON_SHOULD_NOT_LEAK',
      rescheduleReason: 'RAW_RECEIPT_REASON_SHOULD_NOT_LEAK',
      intervalMinutes: -1,
      rescheduleCount: -2,
      orphanRecoveryCount: 'RAW_RECEIPT_RECOVERY_SHOULD_NOT_LEAK',
      generation: -1,
      version: 'RAW_RECEIPT_VERSION_SHOULD_NOT_LEAK',
      nativeTaskId: 123,
      pendingDueAt: {},
      lastCollisionAt: [],
      lastRescheduledAt: false,
      orphanProbeStartedAt: 9,
    });
    record('claim_scheduled_continuation', {
      outcome: 'RAW_CLAIM_OUTCOME_SHOULD_NOT_LEAK',
      acquisition: 'RAW_ACQUISITION_SHOULD_NOT_LEAK',
      reason: 'RAW_CLAIM_REASON_SHOULD_NOT_LEAK',
      nextRequiredAction: 'RAW_CLAIM_NEXT_ACTION_SHOULD_NOT_LEAK',
      currentWakeMayReturn: 'RAW_MAY_RETURN_SHOULD_NOT_LEAK',
      handoffReady: 1,
      admissionRequired: 'RAW_ADMISSION_REQUIRED_SHOULD_NOT_LEAK',
      admissionError: 'RAW_ADMISSION_ERROR_SHOULD_NOT_LEAK',
      retryAfterSeconds: -1,
      leaseGeneration: 'RAW_LEASE_GENERATION_SHOULD_NOT_LEAK',
      admissionGeneration: -1,
      runKey: 42,
      scheduleRequest: 'RAW_CLAIM_SCHEDULE_SHOULD_NOT_LEAK',
      taskUpdateRequest: [],
      successor: 'RAW_CLAIM_SUCCESSOR_SHOULD_NOT_LEAK',
      continuation: 'RAW_CLAIM_CONTINUATION_SHOULD_NOT_LEAK',
      goal: { status: 'RAW_GOAL_STATUS_SHOULD_NOT_LEAK', objective: 'RAW_GOAL_OBJECTIVE_SHOULD_NOT_LEAK' },
    });
    record('expedite_scheduled_continuation', {
      outcome: 'RAW_EXPEDITE_OUTCOME_SHOULD_NOT_LEAK',
      reason: 'RAW_EXPEDITE_REASON_SHOULD_NOT_LEAK',
      handoffDeadlineAt: 12,
      taskUpdateRequest: 'RAW_EXPEDITE_UPDATE_SHAPE_SHOULD_NOT_LEAK',
      continuation: null,
    });
    record('cancel_scheduled_continuation', {
      outcome: 'RAW_CANCEL_OUTCOME_SHOULD_NOT_LEAK',
      continuation: 'RAW_CANCEL_CONTINUATION_SHAPE_SHOULD_NOT_LEAK',
      cancellation: 'RAW_CANCEL_INSTRUCTION_SHAPE_SHOULD_NOT_LEAK',
    });
    record('cancel_scheduled_continuation', {
      outcome: 'RAW_ERROR_RESULT_OUTCOME_SHOULD_NOT_LEAK',
      continuation: {
        status: 'RAW_ERROR_CONTINUATION_STATUS_SHOULD_NOT_LEAK',
        nativeTaskId: 'RAW_ERROR_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      },
      cancellation: {
        action: 'RAW_ERROR_ACTION_SHOULD_NOT_LEAK',
        reason: 'RAW_ERROR_REASON_SHOULD_NOT_LEAK',
        nativeTaskId: 'RAW_ERROR_CANCEL_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      },
    }, true, 'PROCESS_TIMEOUT');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    const prepare = entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'prepare_scheduled_continuation')?.attributes;
    for (const key of [
      'scheduledContinuation.resultOutcome',
      'scheduledContinuation.watchdogAction',
      'scheduledContinuation.nextRequiredAction',
      'scheduledContinuation.handoffReady',
      'scheduledContinuation.nativeTaskConfirmationRequired',
      'scheduledContinuation.currentRunMayContinue',
      'goal.state',
    ]) expect(prepare).not.toHaveProperty(key);
    expect(prepare).toMatchObject({
      'scheduledContinuation.handoffDeadlinePresent': false,
      'scheduledContinuation.scheduleRequestPresent': false,
      'scheduledContinuation.taskUpdateRequestPresent': false,
      'scheduledContinuation.continuationPresent': false,
    });
    const receipt = entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'record_scheduled_continuation_receipt')?.attributes;
    for (const key of [
      'scheduledContinuation.status',
      'scheduledContinuation.occurrence',
      'scheduledContinuation.executionPreference',
      'scheduledContinuation.confirmedRunsOn',
      'scheduledContinuation.rescheduleReason',
      'scheduledContinuation.intervalMinutes',
      'scheduledContinuation.rescheduleCount',
      'scheduledContinuation.orphanRecoveryCount',
      'scheduledContinuation.generation',
      'scheduledContinuation.version',
    ]) expect(receipt).not.toHaveProperty(key);
    expect(receipt).toMatchObject({
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.nativeTaskIdPresent': false,
      'scheduledContinuation.pendingDueAtPresent': false,
    });
    const claim = entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'claim_scheduled_continuation')?.attributes;
    for (const key of [
      'scheduledContinuation.resultOutcome',
      'scheduledContinuation.acquisition',
      'scheduledContinuation.reason',
      'scheduledContinuation.nextRequiredAction',
      'scheduledContinuation.currentWakeMayReturn',
      'scheduledContinuation.handoffReady',
      'scheduledContinuation.admissionRequired',
      'scheduledContinuation.retryAfterSeconds',
      'scheduledContinuation.leaseGeneration',
      'scheduledContinuation.admissionGeneration',
      'goal.state',
    ]) expect(claim).not.toHaveProperty(key);
    expect(claim).toMatchObject({
      'scheduledContinuation.scheduleRequestPresent': false,
      'scheduledContinuation.taskUpdateRequestPresent': false,
      'scheduledContinuation.successorPresent': false,
      'scheduledContinuation.continuationPresent': false,
    });
    const expedite = entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'expedite_scheduled_continuation')?.attributes;
    for (const key of [
      'scheduledContinuation.resultOutcome',
      'scheduledContinuation.reason',
    ]) expect(expedite).not.toHaveProperty(key);
    expect(expedite).toMatchObject({
      'scheduledContinuation.handoffDeadlinePresent': false,
      'scheduledContinuation.taskUpdateRequestPresent': false,
      'scheduledContinuation.continuationPresent': false,
    });
    const cancellations = entries.filter((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'cancel_scheduled_continuation');
    const unsafeCancel = cancellations.find((entry) => entry.attributes?.['scheduledContinuation.outcome'] === 'ok')?.attributes;
    expect(unsafeCancel).not.toHaveProperty('scheduledContinuation.resultOutcome');
    expect(unsafeCancel).toMatchObject({
      'scheduledContinuation.continuationPresent': false,
      'scheduledContinuation.cancellationPresent': false,
    });
    const failed = cancellations.find((entry) => entry.attributes?.['scheduledContinuation.outcome'] === 'error')?.attributes;
    expect(failed).toMatchObject({
      'scheduledContinuation.resultCode': 'PROCESS_TIMEOUT',
    });
    for (const key of [
      'scheduledContinuation.resultOutcome',
      'scheduledContinuation.continuationPresent',
      'scheduledContinuation.cancellationPresent',
      'scheduledContinuation.status',
      'scheduledContinuation.cancellationAction',
    ]) expect(failed).not.toHaveProperty(key);

    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_PREPARE_OUTCOME_ENUM_SHOULD_NOT_LEAK',
      'RAW_WATCHDOG_ACTION_SHOULD_NOT_LEAK',
      'RAW_NEXT_ACTION_SHOULD_NOT_LEAK',
      'RAW_HANDOFF_READY_SHOULD_NOT_LEAK',
      'RAW_NATIVE_CONFIRMATION_SHOULD_NOT_LEAK',
      'RAW_CURRENT_MAY_CONTINUE_SHOULD_NOT_LEAK',
      'RAW_SCHEDULE_REQUEST_SHAPE_SHOULD_NOT_LEAK',
      'RAW_CONTINUATION_SHAPE_SHOULD_NOT_LEAK',
      'RAW_GOAL_SHAPE_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_STATUS_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_OCCURRENCE_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_PREFERENCE_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_RUNS_ON_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_REASON_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_RECOVERY_SHOULD_NOT_LEAK',
      'RAW_RECEIPT_VERSION_SHOULD_NOT_LEAK',
      'RAW_CLAIM_OUTCOME_SHOULD_NOT_LEAK',
      'RAW_ACQUISITION_SHOULD_NOT_LEAK',
      'RAW_CLAIM_REASON_SHOULD_NOT_LEAK',
      'RAW_CLAIM_NEXT_ACTION_SHOULD_NOT_LEAK',
      'RAW_MAY_RETURN_SHOULD_NOT_LEAK',
      'RAW_ADMISSION_REQUIRED_SHOULD_NOT_LEAK',
      'RAW_ADMISSION_ERROR_SHOULD_NOT_LEAK',
      'RAW_LEASE_GENERATION_SHOULD_NOT_LEAK',
      'RAW_CLAIM_SCHEDULE_SHOULD_NOT_LEAK',
      'RAW_CLAIM_SUCCESSOR_SHOULD_NOT_LEAK',
      'RAW_CLAIM_CONTINUATION_SHOULD_NOT_LEAK',
      'RAW_GOAL_STATUS_SHOULD_NOT_LEAK',
      'RAW_GOAL_OBJECTIVE_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_OUTCOME_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_REASON_SHOULD_NOT_LEAK',
      'RAW_EXPEDITE_UPDATE_SHAPE_SHOULD_NOT_LEAK',
      'RAW_CANCEL_OUTCOME_SHOULD_NOT_LEAK',
      'RAW_CANCEL_CONTINUATION_SHAPE_SHOULD_NOT_LEAK',
      'RAW_CANCEL_INSTRUCTION_SHAPE_SHOULD_NOT_LEAK',
      'RAW_ERROR_RESULT_OUTCOME_SHOULD_NOT_LEAK',
      'RAW_ERROR_CONTINUATION_STATUS_SHOULD_NOT_LEAK',
      'RAW_ERROR_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
      'RAW_ERROR_ACTION_SHOULD_NOT_LEAK',
      'RAW_ERROR_REASON_SHOULD_NOT_LEAK',
      'RAW_ERROR_CANCEL_NATIVE_TASK_ID_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unknown scheduled tools and swallows projection failures', () => {
    const traceProjection = projection();
    recordScheduledContinuationOperationTrace({
      projection: traceProjection,
      toolName: 'prepare_scheduled_continuation',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    recordScheduledContinuationOperationTrace({
      projection: traceProjection,
      toolName: 'scheduled_unknown',
      traceContext: { traceId: TRACE_ID },
      callId: 'unknown-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(traceProjection.size).toBe(0);
    expect(() => recordScheduledContinuationOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'prepare_scheduled_continuation',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();
  });

  it('records scheduled continuation traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'scheduled-trace-test', clientName: 'scheduled-trace-test' };
    const snapshot = {
      continuationId: 'continuation-1',
      goalId: 'goal-1',
      generation: 1,
      sourceGoalRevision: 1,
      status: 'scheduled' as const,
      occurrence: 'interval' as const,
      intervalMinutes: 60 as const,
      destination: 'current_chat' as const,
      executionPreference: 'cloud' as const,
      confirmedRunsOn: 'cloud' as const,
      dueAt: '2026-01-01T00:00:00.000Z',
      rescheduleCount: 0,
      orphanRecoveryCount: 0,
      version: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const baseServices = createRuntimeSuccessServices([]);
    const services: McpApplicationServices = {
      ...baseServices,
      scheduledContinuations: {
        prepareScheduledContinuation: async () => ok({
          outcome: 'prepared' as const,
          watchdogAction: 'create' as const,
          goal: { status: 'active' },
          continuation: snapshot,
          scheduleRequest: {},
          currentRunMayContinue: true as const,
          handoffReady: false,
          nativeTaskConfirmationRequired: true,
          nextRequiredAction: 'create_native_recurring_task_and_record_receipt_before_yield' as const,
          handoffDeadlineAt: null,
        }),
        recordScheduledContinuationReceipt: async () => ok(snapshot),
        claimScheduledContinuation: async () => ok({
          outcome: 'recurring_acquired' as const,
          continuation: snapshot,
          goal: {
            status: 'active',
            workspaceId: WORKSPACE_ID,
            leaseExpiresAt: '2026-01-01T01:00:00.000Z',
          },
          leaseToken: 'lease-token',
          leaseGeneration: 2,
          acquisition: 'normal' as const,
          runKey: 'run-key',
          currentWakeMayReturn: true,
          nextRequiredAction: 'continue_work_with_existing_recurring_watchdog' as const,
        }),
        getScheduledContinuation: async () => ok(snapshot),
        expediteScheduledContinuation: async () => ok({
          outcome: 'update_required' as const,
          continuation: snapshot,
          handoffDeadlineAt: '2026-01-01T00:01:00.000Z',
          taskUpdateRequest: {},
        }),
        cancelScheduledContinuation: async () => ok({
          outcome: 'already_cancelled' as const,
          continuation: snapshot,
          cancellation: { action: 'none' as const, reason: 'already_cancelled' as const },
        }),
      } as unknown as NonNullable<McpApplicationServices['scheduledContinuations']>,
    };
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('prepare_scheduled_continuation', {
      goalId: 'goal-1',
      leaseToken: 'lease-token',
      expectedRevision: 0,
      currentPhase: 'phase',
      summary: 'summary',
      stepUpdates: [],
      nextAction: 'next',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('record_scheduled_continuation_receipt', {
      continuationId: 'continuation-1',
      expectedVersion: 1,
      outcome: 'create_failed',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('claim_scheduled_continuation', { continuationId: 'continuation-1' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('get_scheduled_continuation', { continuationId: 'continuation-1' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('expedite_scheduled_continuation', {
      goalId: 'goal-1',
      continuationId: 'continuation-1',
      leaseToken: 'lease-token',
      expectedLeaseGeneration: 1,
      expectedGoalRevision: 1,
      expectedContinuationVersion: 1,
      reason: 'host_deadline_warning',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('cancel_scheduled_continuation', {
      continuationId: 'continuation-1',
      expectedVersion: 1,
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['scheduledContinuation.observation'] === 'tool_operation');
    expect(entries).toHaveLength(6);
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'prepare_scheduled_continuation')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'prepare',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.resultOutcome': 'prepared',
      'scheduledContinuation.watchdogAction': 'create',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'scheduled',
      'goal.state': 'active',
    });
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'record_scheduled_continuation_receipt')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'record_receipt',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'scheduled',
      'scheduledContinuation.version': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'claim_scheduled_continuation')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'claim',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.resultOutcome': 'recurring_acquired',
      'scheduledContinuation.acquisition': 'normal',
      'scheduledContinuation.leaseGeneration': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'get_scheduled_continuation')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'get',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.continuationPresent': true,
      'scheduledContinuation.status': 'scheduled',
    });
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'expedite_scheduled_continuation')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'expedite',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.resultOutcome': 'update_required',
      'scheduledContinuation.handoffDeadlinePresent': true,
      'scheduledContinuation.taskUpdateRequestPresent': true,
    });
    expect(entries.find((entry) => entry.attributes?.['scheduledContinuation.tool'] === 'cancel_scheduled_continuation')?.attributes).toMatchObject({
      'scheduledContinuation.operation': 'cancel',
      'scheduledContinuation.outcome': 'ok',
      'scheduledContinuation.resultOutcome': 'already_cancelled',
      'scheduledContinuation.cancellationPresent': true,
      'scheduledContinuation.cancellationAction': 'none',
      'scheduledContinuation.cancellationReason': 'already_cancelled',
    });
  });
});

describe('bounded file operation tool traces (#136)', () => {
  it('records bounded read, mutation, recovery and checkpoint metrics without raw fields', () => {
    const traceProjection = projection(32);
    const raw = 'RAW_FILE_SENTINEL_SHOULD_NOT_LEAK';
    const rawPath = 'C:/secret/RAW_FILE_PATH_SENTINEL.ts';
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordFileOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `file-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-file',
        executionGeneration: 2,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 7,
        result,
      });
    };

    record('read_file', {
      path: rawPath,
      content: raw,
      startLine: 2,
      endLine: 4,
      encoding: 'utf8',
      byteLength: 12,
      mimeType: raw,
    });
    record('read_files', { files: [{ path: rawPath, content: raw }, { path: rawPath }] });
    record('read_file_page', {
      path: rawPath,
      startLine: 1,
      endLine: 200,
      content: raw,
      encoding: 'utf8',
      byteLength: 4096,
      hasMore: true,
      continuationToken: raw,
    });
    record('read_file_page_continue', {
      path: rawPath,
      startLine: 201,
      endLine: 250,
      content: raw,
      encoding: 'utf8',
      byteLength: 32,
      hasMore: false,
    });
    record('write_file', { path: rawPath, bytesWritten: 123, checkpointId: raw });
    record('apply_patch', { paths: [rawPath, rawPath], checkpointId: raw });
    record('edit_file', { path: rawPath, replacements: 3, bytesWritten: 55, checkpointId: raw });
    record('move_file', { value: raw });
    record('copy_file', { sourcePath: rawPath, destinationPath: rawPath });
    record('delete_file', {
      path: rawPath,
      recoverable: true,
      checkpointId: raw,
      recoveryId: raw,
      recoveryPath: rawPath,
    });
    record('list_recovery_items', {
      recoveryTrashRoot: rawPath,
      items: [
        { recoveryId: raw, relativePath: rawPath, kind: 'deleted', payloadAvailable: true, isDirectory: false },
        { recoveryId: raw, relativePath: rawPath, kind: 'replacement_backup', payloadAvailable: false },
        { recoveryId: raw, relativePath: rawPath, kind: 'other' },
      ],
    });
    record('restore_deleted_file', { recoveryId: raw, path: rawPath, rollbackRecoveryId: raw });
    record('list_checkpoints', { value: [{ id: raw, files: [rawPath] }, { id: raw, files: [] }] });
    record('restore_checkpoint', { restoredPaths: [rawPath, rawPath, rawPath], rollbackCheckpointId: raw });

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['file.observation'] === 'tool_operation');
    expect(entries).toHaveLength(14);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['file.tool'] === tool)?.attributes;

    expect(attributesFor('read_file')).toMatchObject({
      'file.operation': 'read',
      'file.outcome': 'ok',
      'file.encoding': 'utf8',
      'file.byteLength': 12,
      'file.lines': 3,
      'file.durationMs': 7,
    });
    expect(attributesFor('read_files')).toMatchObject({ 'file.operation': 'read_many', 'file.count': 2 });
    expect(attributesFor('read_file_page')).toMatchObject({
      'file.operation': 'read_page',
      'file.encoding': 'utf8',
      'file.byteLength': 4096,
      'file.lines': 200,
      'file.hasMore': true,
      'file.continuationPresent': true,
    });
    expect(attributesFor('read_file_page_continue')).toMatchObject({
      'file.operation': 'read_page_continue',
      'file.lines': 50,
      'file.hasMore': false,
      'file.continuationPresent': false,
    });
    expect(attributesFor('write_file')).toMatchObject({
      'file.operation': 'write',
      'file.bytesWritten': 123,
      'file.checkpointPresent': true,
    });
    expect(attributesFor('apply_patch')).toMatchObject({
      'file.operation': 'apply_patch',
      'file.count': 2,
      'file.checkpointPresent': true,
    });
    expect(attributesFor('edit_file')).toMatchObject({
      'file.operation': 'edit',
      'file.replacements': 3,
      'file.bytesWritten': 55,
      'file.checkpointPresent': true,
    });
    expect(attributesFor('move_file')).toMatchObject({ 'file.operation': 'move', 'file.outcome': 'ok' });
    expect(attributesFor('copy_file')).toMatchObject({ 'file.operation': 'copy', 'file.outcome': 'ok' });
    expect(attributesFor('delete_file')).toMatchObject({
      'file.operation': 'delete',
      'file.recoverable': true,
      'file.checkpointPresent': true,
      'file.recoveryPresent': true,
    });
    expect(attributesFor('list_recovery_items')).toMatchObject({
      'file.operation': 'recovery_list',
      'file.count': 3,
      'file.deletedCount': 1,
      'file.replacementBackupCount': 1,
      'file.payloadAvailableCount': 1,
      'file.trashRootPresent': true,
    });
    expect(attributesFor('restore_deleted_file')).toMatchObject({
      'file.operation': 'recovery_restore',
      'file.rollbackRecoveryPresent': true,
    });
    expect(attributesFor('list_checkpoints')).toMatchObject({ 'file.operation': 'checkpoint_list', 'file.count': 2 });
    expect(attributesFor('restore_checkpoint')).toMatchObject({
      'file.operation': 'checkpoint_restore',
      'file.count': 3,
      'file.rollbackCheckpointPresent': true,
    });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('RAW_FILE_SENTINEL_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('RAW_FILE_PATH_SENTINEL');
    expect(serialized).not.toContain('content');
    expect(serialized).not.toContain('checkpointId');
    expect(serialized).not.toContain('recoveryId');
  });

  it('drops unsafe enums/shapes and records bounded error outcomes', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown, isError = false, resultCode = 'SUCCESS'): void => {
      callCount += 1;
      recordFileOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `file-error-call-${callCount}`,
        isError,
        resultCode,
        durationMs: 3,
        result,
      });
    };

    record('read_file', {
      encoding: 'RAW_ENCODING_SENTINEL',
      byteLength: -1,
      startLine: 'bad',
      endLine: 4,
      path: 'RAW_PATH_SENTINEL',
    });
    record('delete_file', {
      path: 'RAW_PATH_SENTINEL',
      recoverable: true,
      recoveryId: 'RAW_RECOVERY_SENTINEL',
    }, true, 'PERMISSION_REQUIRED');
    record('unknown_file_tool', { path: 'RAW_PATH_SENTINEL' });
    recordFileOperationTrace({
      projection: traceProjection,
      toolName: 'write_file',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(() => recordFileOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'write_file',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['file.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'file.tool': 'read_file',
      'file.outcome': 'ok',
    });
    expect(entries[0]?.attributes?.['file.encoding']).toBeUndefined();
    expect(entries[0]?.attributes?.['file.byteLength']).toBeUndefined();
    expect(entries[0]?.attributes?.['file.lines']).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'file.tool': 'delete_file',
      'file.outcome': 'error',
      'file.resultCode': 'PERMISSION_REQUIRED',
    });
    expect(entries[1]?.attributes?.['file.recoverable']).toBeUndefined();
    expect(entries[1]?.attributes?.['file.recoveryPresent']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('RAW_ENCODING_SENTINEL');
    expect(serialized).not.toContain('RAW_PATH_SENTINEL');
    expect(serialized).not.toContain('RAW_RECOVERY_SENTINEL');
  });

  it('records file traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'file-trace-test', clientName: 'file-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const recoveryId = '22222222-2222-4222-8222-222222222222';

    expect((await registry.invoke('read_file', { workspaceId: WORKSPACE_ID, path: 'paged.txt' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('read_files', { workspaceId: WORKSPACE_ID, files: [{ path: 'paged.txt' }] }, traceContext)).isError).not.toBe(true);
    const page = await registry.invoke('read_file_page', {
      workspaceId: WORKSPACE_ID,
      path: 'paged.txt',
      pageSize: 1,
    }, traceContext);
    expect(page.isError).not.toBe(true);
    const continuationToken = page.structuredContent?.continuationToken;
    expect(typeof continuationToken).toBe('string');
    expect((await registry.invoke('read_file_page_continue', {
      continuationToken: continuationToken as string,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('write_file', {
      workspaceId: WORKSPACE_ID,
      path: 'src/new.ts',
      content: 'export const x = 1;\n',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('apply_patch', {
      workspaceId: WORKSPACE_ID,
      files: [{ path: 'src/new.ts', content: 'export const x = 2;\n' }],
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('edit_file', {
      workspaceId: WORKSPACE_ID,
      path: 'src/new.ts',
      oldText: 'x = 2',
      newText: 'x = 3',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('move_file', {
      workspaceId: WORKSPACE_ID,
      sourcePath: 'src/new.ts',
      destinationPath: 'src/moved.ts',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('copy_file', {
      workspaceId: WORKSPACE_ID,
      sourcePath: 'src/moved.ts',
      destinationPath: 'src/copied.ts',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('delete_file', {
      workspaceId: WORKSPACE_ID,
      path: 'src/copied.ts',
      userConfirmed: true,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('list_recovery_items', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('restore_deleted_file', {
      workspaceId: WORKSPACE_ID,
      recoveryId,
      userConfirmed: true,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('list_checkpoints', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('restore_checkpoint', {
      workspaceId: WORKSPACE_ID,
      checkpointId: recoveryId,
      userConfirmed: true,
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['file.observation'] === 'tool_operation');
    expect(entries).toHaveLength(14);
    for (const tool of [
      'read_file',
      'read_files',
      'read_file_page',
      'read_file_page_continue',
      'write_file',
      'apply_patch',
      'edit_file',
      'move_file',
      'copy_file',
      'delete_file',
      'list_recovery_items',
      'restore_deleted_file',
      'list_checkpoints',
      'restore_checkpoint',
    ]) {
      expect(entries.some((entry) => entry.attributes?.['file.tool'] === tool)).toBe(true);
    }
    expect(entries.find((entry) => entry.attributes?.['file.tool'] === 'read_file_page_continue')?.attributes).toMatchObject({
      'file.operation': 'read_page_continue',
      'file.hasMore': false,
    });
  });
});

describe('bounded search tool traces (#136)', () => {
  it('records bounded search counts without raw queries, paths or matches', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordSearchOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `search-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-search',
        executionGeneration: 2,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 4,
        result,
      });
    };

    record('search_files', {
      paths: ['RAW_SEARCH_PATH_SENTINEL_1.ts', 'RAW_SEARCH_PATH_SENTINEL_2.ts'],
      truncated: true,
    });
    record('search_text', {
      matches: [
        { path: 'RAW_SEARCH_PATH_SENTINEL_1.ts', line: 1, text: 'RAW_SEARCH_TEXT_SENTINEL' },
        { path: 'RAW_SEARCH_PATH_SENTINEL_1.ts', line: 8, text: 'RAW_SEARCH_TEXT_SENTINEL' },
        { path: 'RAW_SEARCH_PATH_SENTINEL_2.ts', line: 3, text: 'RAW_SEARCH_TEXT_SENTINEL' },
      ],
      truncated: false,
    });

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['search.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'search.tool': 'search_files',
      'search.operation': 'files',
      'search.outcome': 'ok',
      'search.count': 2,
      'search.truncated': true,
      'search.durationMs': 4,
    });
    expect(entries[1]?.attributes).toMatchObject({
      'search.tool': 'search_text',
      'search.operation': 'text',
      'search.outcome': 'ok',
      'search.count': 3,
      'search.fileCount': 2,
      'search.truncated': false,
    });
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-search',
      executionGeneration: 2,
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('RAW_SEARCH_PATH_SENTINEL');
    expect(serialized).not.toContain('RAW_SEARCH_TEXT_SENTINEL');
  });

  it('drops wrong result shapes, error payloads, malformed traces and projection failures', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown, isError = false, resultCode = 'SUCCESS'): void => {
      callCount += 1;
      recordSearchOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `search-error-call-${callCount}`,
        isError,
        resultCode,
        durationMs: 2,
        result,
      });
    };

    record('search_files', { paths: 'RAW_SEARCH_PATH_SENTINEL', truncated: 'yes' });
    record('search_text', {
      matches: [{ path: 'RAW_SEARCH_PATH_SENTINEL', text: 'RAW_SEARCH_TEXT_SENTINEL' }],
      truncated: false,
    }, true, 'PERMISSION_DENIED');
    record('file_search', { paths: ['RAW_SEARCH_PATH_SENTINEL'] });
    recordSearchOperationTrace({
      projection: traceProjection,
      toolName: 'search_text',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(() => recordSearchOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'search_text',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['search.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.attributes).toMatchObject({
      'search.tool': 'search_files',
      'search.operation': 'files',
      'search.outcome': 'ok',
    });
    expect(entries[0]?.attributes?.['search.count']).toBeUndefined();
    expect(entries[0]?.attributes?.['search.truncated']).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'search.tool': 'search_text',
      'search.outcome': 'error',
      'search.resultCode': 'PERMISSION_DENIED',
    });
    expect(entries[1]?.attributes?.['search.count']).toBeUndefined();
    expect(entries[1]?.attributes?.['search.fileCount']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('RAW_SEARCH_PATH_SENTINEL');
    expect(serialized).not.toContain('RAW_SEARCH_TEXT_SENTINEL');
  });

  it('records search traces through the registry', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'search-trace-test', clientName: 'search-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('search_files', {
      workspaceId: WORKSPACE_ID,
      glob: '*.ts',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('search_text', {
      workspaceId: WORKSPACE_ID,
      query: 'RAW_QUERY_SENTINEL',
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID).filter((entry) => entry.attributes?.['search.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.attributes?.['search.tool'] === 'search_files')?.attributes).toMatchObject({
      'search.operation': 'files',
      'search.count': 2,
      'search.truncated': false,
    });
    expect(entries.find((entry) => entry.attributes?.['search.tool'] === 'search_text')?.attributes).toMatchObject({
      'search.operation': 'text',
      'search.count': 2,
      'search.fileCount': 2,
      'search.truncated': false,
    });
    expect(JSON.stringify(entries)).not.toContain('RAW_QUERY_SENTINEL');
    expect(JSON.stringify(entries)).not.toContain('src/smoke.ts');
  });
});

describe('bounded code intelligence tool traces (#136)', () => {
  it('records bounded structural query, impact, index and review metrics without raw fields', () => {
    const traceProjection = projection(128);
    const raw = 'RAW_CODE_INTELLIGENCE_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordCodeIntelligenceOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `code-intelligence-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-code-intelligence',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 9,
        result,
      });
    };

    const queryFixtures: Array<{ query: string; items?: unknown[] }> = [
      { query: 'symbols', items: [{ path: raw, name: raw }] },
      { query: 'summary' },
      { query: 'callers', items: [{ path: raw, startLine: 1 }] },
      { query: 'references', items: [{ path: raw }] },
      { query: 'heritage', items: [{ path: raw, relation: raw }] },
      { query: 'dependents', items: [{ path: raw, specifier: raw }] },
      { query: 'imports', items: [{ specifier: raw }] },
      { query: 'callees', items: [{ callee: raw }] },
      { query: 'skeleton', items: [{ name: raw, kind: raw }] },
    ];
    for (const { query, items = [] } of queryFixtures) {
      record('code_query', {
        query,
        generationId: raw,
        symbols: query === 'symbols' || query === 'skeleton' ? items : [],
        ...(query === 'callers' ? { calls: items } : {}),
        ...(query === 'references' ? { references: items } : {}),
        ...(query === 'heritage' ? { heritage: items } : {}),
        ...(query === 'dependents' ? { dependents: items } : {}),
        ...(query === 'imports' ? { imports: items, importsPresent: true } : {}),
        ...(query === 'callees' ? { callees: items, callsRecorded: false, calleesPresent: true } : {}),
        ...(query === 'skeleton' ? { skeletonPresent: false, language: raw } : {}),
        truncated: query === 'symbols',
        unparsedPaths: [raw],
        unparsedTruncated: query === 'symbols',
        unparsedCount: 1,
        fileCount: query === 'summary' ? 3 : 0,
        symbolCount: query === 'summary' ? 5 : 0,
        languages: query === 'summary' ? [{ language: raw, fileCount: 3 }, { language: raw, fileCount: 1 }] : [],
        ...(query === 'callers' ? { unrecordedPaths: [raw], unrecordedTruncated: true } : {}),
        ...(query === 'heritage' ? { unresolvedPaths: [raw], unresolvedTruncated: true } : {}),
      });
    }
    record('code_index', {
      generationId: raw,
      ref: raw,
      commitSha: raw,
      repositoryId: raw,
      fileCount: 7,
      skippedPaths: [raw, raw, raw],
      skippedTruncated: true,
    });
    record('code_impact', {
      baseRef: raw,
      headRef: raw,
      changeSet: { changes: [{ path: raw }, { path: raw }], truncated: true },
      impact: {
        basis: 'imports-only',
        targets: [{ path: raw }, { path: raw }, { path: raw }],
        missingPaths: [raw],
        truncated: true,
        unparsedPaths: [raw, raw],
        unparsedTruncated: true,
      },
    });
    record('code_review_evidence', {
      baseRef: raw,
      headRef: raw,
      changeSet: { changes: [{ path: raw }], truncated: false },
      evidence: {
        targets: [{ path: raw }, { path: raw }],
        truncated: true,
        missingPaths: [raw],
        missingTruncated: true,
        unparsedPaths: [raw, raw, raw],
        unparsedTruncated: false,
        callsUnrecordedPaths: [raw],
        callsUnrecordedTruncated: true,
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['codeIntelligence.observation'] === 'tool_operation');
    expect(entries).toHaveLength(12);
    const queryEntry = (query: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['codeIntelligence.operation'] === 'query'
        && entry.attributes?.['codeIntelligence.queryKind'] === query)?.attributes;
    expect(queryEntry('symbols')).toMatchObject({
      'codeIntelligence.tool': 'code_query',
      'codeIntelligence.operation': 'query',
      'codeIntelligence.queryKind': 'symbols',
      'codeIntelligence.outcome': 'ok',
      'codeIntelligence.durationMs': 9,
      'codeIntelligence.truncated': true,
      'codeIntelligence.unparsedCount': 1,
      'codeIntelligence.unparsedTruncated': true,
      'codeIntelligence.itemCount': 1,
    });
    expect(queryEntry('summary')).toMatchObject({
      'codeIntelligence.queryKind': 'summary',
      'codeIntelligence.fileCount': 3,
      'codeIntelligence.symbolCount': 5,
      'codeIntelligence.languageCount': 2,
    });
    expect(queryEntry('callers')).toMatchObject({
      'codeIntelligence.itemCount': 1,
      'codeIntelligence.unrecordedCount': 1,
      'codeIntelligence.unrecordedTruncated': true,
    });
    expect(queryEntry('imports')).toMatchObject({
      'codeIntelligence.itemCount': 1,
      'codeIntelligence.importsPresent': true,
    });
    expect(queryEntry('skeleton')).toMatchObject({
      'codeIntelligence.itemCount': 1,
      'codeIntelligence.skeletonPresent': false,
    });
    expect(queryEntry('callees')).toMatchObject({
      'codeIntelligence.itemCount': 1,
      'codeIntelligence.callsRecorded': false,
      'codeIntelligence.calleesPresent': true,
    });
    expect(queryEntry('heritage')).toMatchObject({
      'codeIntelligence.itemCount': 1,
      'codeIntelligence.unresolvedCount': 1,
      'codeIntelligence.unresolvedTruncated': true,
    });

    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['codeIntelligence.tool'] === tool)?.attributes;
    expect(attributesFor('code_index')).toMatchObject({
      'codeIntelligence.operation': 'index',
      'codeIntelligence.generationPresent': true,
      'codeIntelligence.fileCount': 7,
      'codeIntelligence.skippedCount': 3,
      'codeIntelligence.skippedTruncated': true,
    });
    expect(attributesFor('code_impact')).toMatchObject({
      'codeIntelligence.operation': 'impact',
      'codeIntelligence.changedPaths': 2,
      'codeIntelligence.changeSetTruncated': true,
      'codeIntelligence.impactBasis': 'imports-only',
      'codeIntelligence.targetCount': 3,
      'codeIntelligence.missingCount': 1,
      'codeIntelligence.impactTruncated': true,
      'codeIntelligence.unparsedCount': 2,
      'codeIntelligence.unparsedTruncated': true,
    });
    expect(attributesFor('code_review_evidence')).toMatchObject({
      'codeIntelligence.operation': 'review_evidence',
      'codeIntelligence.changedPaths': 1,
      'codeIntelligence.changeSetTruncated': false,
      'codeIntelligence.targetCount': 2,
      'codeIntelligence.evidenceTruncated': true,
      'codeIntelligence.missingCount': 1,
      'codeIntelligence.missingTruncated': true,
      'codeIntelligence.unparsedCount': 3,
      'codeIntelligence.unparsedTruncated': false,
      'codeIntelligence.callsUnrecordedCount': 1,
      'codeIntelligence.callsUnrecordedTruncated': true,
    });
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-code-intelligence',
      executionGeneration: 3,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });

  it('drops unsafe enums, wrong shapes, error payloads, malformed traces and projection failures', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown, isError = false, resultCode = 'SUCCESS'): void => {
      callCount += 1;
      recordCodeIntelligenceOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `code-intelligence-error-call-${callCount}`,
        isError,
        resultCode,
        durationMs: 2,
        result,
      });
    };

    record('code_query', {
      query: 'RAW_QUERY_KIND_SENTINEL',
      truncated: 'yes',
      fileCount: -1,
      unparsedPaths: 'RAW_PATH_SENTINEL',
      languages: 'RAW_LANGUAGE_SENTINEL',
      calls: [{ name: 'RAW_NAME_SENTINEL' }],
    });
    record('code_query', {
      query: 'symbols',
      symbols: [{ path: 'RAW_PATH_SENTINEL' }],
      unparsedPaths: ['RAW_PATH_SENTINEL'],
      unparsedTruncated: true,
    }, true, 'INVALID_INPUT');
    record('code_impact', {
      changeSet: { changes: 'RAW_CHANGES_SENTINEL', truncated: 'yes' },
      impact: {
        basis: 'RAW_BASIS_SENTINEL',
        targets: 'RAW_TARGETS_SENTINEL',
        missingPaths: 'RAW_MISSING_SENTINEL',
        truncated: 'yes',
      },
    });
    record('code_index', {
      generationId: '',
      fileCount: 1.5,
      skippedPaths: 'RAW_SKIPPED_SENTINEL',
      skippedTruncated: 'yes',
    });
    record('code_review_evidence', {
      evidence: {
        targets: [{ path: 'RAW_PATH_SENTINEL' }],
        missingPaths: ['RAW_PATH_SENTINEL'],
        unparsedPaths: ['RAW_PATH_SENTINEL'],
        callsUnrecordedPaths: 'RAW_CALLS_SENTINEL',
      },
    });
    record('other_code_tool', { query: 'summary' });
    recordCodeIntelligenceOperationTrace({
      projection: traceProjection,
      toolName: 'code_query',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(() => recordCodeIntelligenceOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'code_query',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['codeIntelligence.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    expect(entries[0]?.attributes).toMatchObject({
      'codeIntelligence.tool': 'code_query',
      'codeIntelligence.operation': 'query',
      'codeIntelligence.outcome': 'ok',
    });
    expect(entries[0]?.attributes?.['codeIntelligence.queryKind']).toBeUndefined();
    expect(entries[0]?.attributes?.['codeIntelligence.truncated']).toBeUndefined();
    expect(entries[0]?.attributes?.['codeIntelligence.fileCount']).toBeUndefined();
    expect(entries[0]?.attributes?.['codeIntelligence.itemCount']).toBeUndefined();
    expect(entries[0]?.attributes?.['codeIntelligence.languageCount']).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'codeIntelligence.tool': 'code_query',
      'codeIntelligence.outcome': 'error',
      'codeIntelligence.resultCode': 'INVALID_INPUT',
    });
    expect(entries[1]?.attributes?.['codeIntelligence.itemCount']).toBeUndefined();
    expect(entries[2]?.attributes?.['codeIntelligence.changedPaths']).toBeUndefined();
    expect(entries[2]?.attributes?.['codeIntelligence.changeSetTruncated']).toBeUndefined();
    expect(entries[2]?.attributes?.['codeIntelligence.impactBasis']).toBeUndefined();
    expect(entries[2]?.attributes?.['codeIntelligence.targetCount']).toBeUndefined();
    expect(entries[3]?.attributes?.['codeIntelligence.generationPresent']).toBe(false);
    expect(entries[3]?.attributes?.['codeIntelligence.fileCount']).toBeUndefined();
    expect(entries[3]?.attributes?.['codeIntelligence.skippedCount']).toBeUndefined();
    expect(entries[4]?.attributes).toMatchObject({
      'codeIntelligence.tool': 'code_review_evidence',
      'codeIntelligence.targetCount': 1,
      'codeIntelligence.missingCount': 1,
      'codeIntelligence.unparsedCount': 1,
    });
    expect(entries[4]?.attributes?.['codeIntelligence.callsUnrecordedCount']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_QUERY_KIND_SENTINEL',
      'RAW_PATH_SENTINEL',
      'RAW_LANGUAGE_SENTINEL',
      'RAW_NAME_SENTINEL',
      'RAW_CHANGES_SENTINEL',
      'RAW_BASIS_SENTINEL',
      'RAW_TARGETS_SENTINEL',
      'RAW_MISSING_SENTINEL',
      'RAW_SKIPPED_SENTINEL',
      'RAW_CALLS_SENTINEL',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records code intelligence traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'code-intelligence-trace-test', clientName: 'code-intelligence-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('code_query', {
      workspaceId: WORKSPACE_ID,
      query: 'summary',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('code_impact', {
      workspaceId: WORKSPACE_ID,
      baseRef: 'refs/heads/main',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('code_index', {
      workspaceId: WORKSPACE_ID,
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('code_review_evidence', {
      workspaceId: WORKSPACE_ID,
      baseRef: 'refs/heads/main',
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['codeIntelligence.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    for (const tool of ['code_query', 'code_impact', 'code_index', 'code_review_evidence']) {
      expect(entries.some((entry) => entry.attributes?.['codeIntelligence.tool'] === tool)).toBe(true);
    }
    expect(entries.find((entry) => entry.attributes?.['codeIntelligence.tool'] === 'code_query')?.attributes).toMatchObject({
      'codeIntelligence.operation': 'query',
      'codeIntelligence.queryKind': 'summary',
      'codeIntelligence.outcome': 'ok',
      'codeIntelligence.truncated': false,
      'codeIntelligence.fileCount': 0,
      'codeIntelligence.symbolCount': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['codeIntelligence.tool'] === 'code_impact')?.attributes).toMatchObject({
      'codeIntelligence.operation': 'impact',
      'codeIntelligence.changedPaths': 0,
      'codeIntelligence.impactBasis': 'imports-only',
      'codeIntelligence.targetCount': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['codeIntelligence.tool'] === 'code_index')?.attributes).toMatchObject({
      'codeIntelligence.operation': 'index',
      'codeIntelligence.generationPresent': true,
      'codeIntelligence.fileCount': 0,
    });
    expect(entries.find((entry) => entry.attributes?.['codeIntelligence.tool'] === 'code_review_evidence')?.attributes).toMatchObject({
      'codeIntelligence.operation': 'review_evidence',
      'codeIntelligence.changedPaths': 0,
      'codeIntelligence.targetCount': 0,
    });
  });
});

describe('bounded extension catalog tool traces (#136)', () => {
  it('records bounded skill, MCP, plugin and hook catalog metrics without raw fields', () => {
    const traceProjection = projection(256);
    const raw = 'RAW_EXTENSION_CATALOG_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown, extra: { isError?: boolean; resultCode?: string } = {}): void => {
      callCount += 1;
      recordExtensionCatalogOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `extension-catalog-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-extension-catalog',
        executionGeneration: 4,
        isError: extra.isError === true,
        resultCode: extra.resultCode ?? 'SUCCESS',
        durationMs: 7,
        result,
      });
    };

    record('skills_list', {
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      total: 5,
      returned: 2,
      truncated: true,
      detail: 'summary',
      duplicateNames: [{ name: raw, ids: [raw] }],
      skills: [
        { id: raw, name: raw, description: raw, source: raw, trustTier: 'external' },
        { id: raw, name: raw, description: raw, source: raw },
      ],
    });
    record('skills_read', {
      id: raw,
      name: raw,
      description: raw,
      source: raw,
      trustTier: 'workspace',
      path: raw,
      canonicalPath: raw,
      content: raw,
    });
    record('skill_match', {
      tool: 'skill_match',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      query: raw,
      total: 4,
      returned: 1,
      truncated: true,
      duplicateNames: [{ name: raw, ids: [raw, raw] }],
      skills: [{ id: raw, name: raw, description: raw, source: raw }],
    });
    record('skill_load', {
      tool: 'skill_load',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      skill: { id: raw, name: raw, description: raw, source: raw, path: raw, content: raw },
    });
    record('mcp_list', {
      servers: [
        { name: raw, source: raw, enabled: true, connected: true, pinned: true, required: true, excluded: false, state: 'connected', command: raw },
        { name: raw, source: raw, enabled: false, connected: false, excluded: true, state: 'offline' },
        { name: raw, state: 'degraded' },
      ],
    });
    record('mcp_describe', {
      server: raw,
      enabled: true,
      connected: true,
      provenance: {
        source: raw,
        trustTier: 'external',
        namespace: raw,
        descriptorFingerprint: raw,
        catalogFingerprint: raw,
        drift: { detected: true, reasons: ['launch_config', raw] },
      },
      tools: [{ name: raw, qualifiedName: raw, description: raw }, { name: raw }],
    });
    record('mcp_resources', {
      server: raw,
      enabled: true,
      connected: false,
      resources: [{ uri: raw, name: raw }, { uri: raw }],
    });
    record('mcp_resources', {
      servers: [
        { server: raw, connected: true, resources: [{ uri: raw }, { uri: raw }] },
        { server: raw, connected: false, status: 'unknown', error: raw },
      ],
    });
    record('mcp_discover', {
      tool: 'mcp_discover',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      servers: [{ name: raw, enabled: true, connected: true }],
      nativeToolsRemainVisible: true,
      flattenChildTools: false,
    });
    record('mcp_health', {
      tool: 'mcp_health',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      servers: [{ name: raw, enabled: true, connected: true }, { name: raw, enabled: false, connected: false }],
      connected: 1,
      enabled: 1,
    });
    record('mcp_hub', {
      tool: 'mcp_hub',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      servers: [{ name: raw, enabled: true, connected: false, excluded: true }],
      connected: 0,
      flattenChildTools: false,
      credentialsStoredInRepository: false,
      authorizationUnchanged: true,
    });
    record('plugin_list', {
      tool: 'plugin_list',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      persistence: 'shared_locked_state',
      plugins: [
        { name: raw, source: raw, version: raw, namespace: raw, enabled: true },
        { name: raw, enabled: false },
      ],
    });
    record('hook_list', {
      hooks: [{ name: raw, event: raw }, { name: raw, event: raw }],
      lifecycleEvents: [raw, raw, raw],
    });
    record('mcp_health', {
      tool: 'mcp_health',
      status: 'needs_setup',
      available: false,
      ready: false,
      executed: false,
      requirements: [raw, raw],
    });

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(14);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;

    expect(attributesFor('skills_list')).toMatchObject({
      'extensions.operation': 'skills_list',
      'extensions.outcome': 'ok',
      'extensions.durationMs': 7,
      'extensions.status': 'ready',
      'extensions.available': true,
      'extensions.ready': true,
      'extensions.executed': true,
      'extensions.skillCount': 2,
      'extensions.totalCount': 5,
      'extensions.returnedCount': 2,
      'extensions.truncated': true,
      'extensions.detail': 'summary',
      'extensions.duplicateNameCount': 1,
    });
    expect(attributesFor('skills_read')).toMatchObject({
      'extensions.operation': 'skills_read',
      'extensions.trustTier': 'workspace',
      'extensions.contentPresent': true,
      'extensions.canonicalPathPresent': true,
    });
    expect(attributesFor('skill_match')).toMatchObject({
      'extensions.operation': 'skill_match',
      'extensions.skillCount': 1,
      'extensions.totalCount': 4,
      'extensions.returnedCount': 1,
      'extensions.truncated': true,
      'extensions.duplicateNameCount': 1,
    });
    expect(attributesFor('skill_load')).toMatchObject({
      'extensions.operation': 'skill_load',
      'extensions.contentPresent': true,
      'extensions.canonicalPathPresent': false,
    });
    expect(attributesFor('mcp_list')).toMatchObject({
      'extensions.operation': 'mcp_list',
      'extensions.serverCount': 3,
      'extensions.connectedCount': 1,
      'extensions.enabledCount': 1,
      'extensions.excludedCount': 1,
      'extensions.pinnedCount': 1,
      'extensions.requiredCount': 1,
      'extensions.degradedCount': 1,
      'extensions.offlineCount': 1,
    });
    expect(attributesFor('mcp_describe')).toMatchObject({
      'extensions.operation': 'mcp_describe',
      'extensions.enabled': true,
      'extensions.connected': true,
      'extensions.toolCount': 2,
      'extensions.trustTier': 'external',
      'extensions.provenancePresent': true,
      'extensions.driftDetected': true,
      'extensions.driftReasonCount': 2,
    });
    expect(entries.filter((entry) => entry.attributes?.['extensions.tool'] === 'mcp_resources')[0]?.attributes).toMatchObject({
      'extensions.operation': 'mcp_resources',
      'extensions.enabled': true,
      'extensions.connected': false,
      'extensions.resourceCount': 2,
    });
    expect(entries.filter((entry) => entry.attributes?.['extensions.tool'] === 'mcp_resources')[1]?.attributes).toMatchObject({
      'extensions.operation': 'mcp_resources',
      'extensions.serverCount': 2,
      'extensions.resourceCount': 2,
      'extensions.connectedCount': 1,
      'extensions.unknownStatusCount': 1,
    });
    expect(entries.filter((entry) => entry.attributes?.['extensions.tool'] === 'mcp_resources')[1]?.attributes?.['extensions.enabled']).toBeUndefined();
    expect(attributesFor('mcp_discover')).toMatchObject({
      'extensions.operation': 'mcp_discover',
      'extensions.serverCount': 1,
      'extensions.nativeToolsRemainVisible': true,
      'extensions.flattenChildTools': false,
    });
    const mcpHealthEntries = entries.filter((entry) => entry.attributes?.['extensions.tool'] === 'mcp_health');
    expect(mcpHealthEntries[0]?.attributes).toMatchObject({
      'extensions.operation': 'mcp_health',
      'extensions.status': 'ready',
      'extensions.serverCount': 2,
      'extensions.connectedCount': 1,
      'extensions.enabledCount': 1,
    });
    expect(mcpHealthEntries[1]?.attributes).toMatchObject({
      'extensions.status': 'needs_setup',
      'extensions.available': false,
      'extensions.ready': false,
      'extensions.executed': false,
      'extensions.requirementCount': 2,
    });
    expect(mcpHealthEntries[1]?.attributes?.['extensions.serverCount']).toBeUndefined();
    expect(attributesFor('mcp_hub')).toMatchObject({
      'extensions.operation': 'mcp_hub',
      'extensions.serverCount': 1,
      'extensions.connectedCount': 0,
      'extensions.excludedCount': 1,
      'extensions.flattenChildTools': false,
      'extensions.repoDataStored': false,
      'extensions.policyUnchanged': true,
    });
    for (const key of [
      'extensions.pinnedCount',
      'extensions.requiredCount',
      'extensions.degradedCount',
      'extensions.offlineCount',
    ]) expect(attributesFor('mcp_hub')?.[key]).toBeUndefined();
    expect(attributesFor('plugin_list')).toMatchObject({
      'extensions.operation': 'plugin_list',
      'extensions.pluginCount': 2,
      'extensions.enabledPluginCount': 1,
      'extensions.persistence': 'shared_locked_state',
    });
    expect(attributesFor('hook_list')).toMatchObject({
      'extensions.operation': 'hook_list',
      'extensions.hookCount': 2,
      'extensions.lifecycleEventCount': 3,
    });
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-extension-catalog',
      executionGeneration: 4,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });

  it('drops unsafe enums, wrong shapes, error payloads, malformed traces and projection failures', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown, extra: { isError?: boolean; resultCode?: string } = {}): void => {
      callCount += 1;
      recordExtensionCatalogOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `extension-catalog-error-call-${callCount}`,
        isError: extra.isError === true,
        resultCode: extra.resultCode ?? 'SUCCESS',
        durationMs: 2,
        result,
      });
    };

    record('skills_list', {
      status: 'RAW_STATUS_SENTINEL',
      detail: 'RAW_DETAIL_SENTINEL',
      total: -1,
      returned: 1.5,
      truncated: 'yes',
      skills: 'RAW_SKILLS_SENTINEL',
      duplicateNames: 'RAW_DUPLICATES_SENTINEL',
    });
    record('skills_read', {
      trustTier: 'RAW_TRUST_SENTINEL',
      content: '',
      canonicalPath: 'RAW_CANONICAL_PATH_SENTINEL',
    });
    record('mcp_list', { servers: 'RAW_SERVERS_SENTINEL' });
    record('hook_list', { hooks: 'RAW_HOOKS_SENTINEL', lifecycleEvents: 'RAW_EVENTS_SENTINEL' });
    record('recipe_describe', { steps: 'RAW_STEPS_SENTINEL', optional: 'yes' });
    record('other_extension_tool', { status: 'ready' });
    record('skills_list', {
      skills: [{ id: 'RAW_ERROR_SKILL_SENTINEL' }],
      total: 9,
    }, { isError: true, resultCode: 'INVALID_INPUT' });
    recordExtensionCatalogOperationTrace({
      projection: traceProjection,
      toolName: 'mcp_list',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    });
    expect(() => recordExtensionCatalogOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'mcp_list',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {},
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    expect(entries[0]?.attributes).toMatchObject({
      'extensions.tool': 'skills_list',
      'extensions.operation': 'skills_list',
      'extensions.outcome': 'ok',
    });
    for (const key of [
      'extensions.status',
      'extensions.detail',
      'extensions.totalCount',
      'extensions.returnedCount',
      'extensions.truncated',
      'extensions.skillCount',
      'extensions.duplicateNameCount',
    ]) expect(entries[0]?.attributes?.[key]).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'extensions.tool': 'skills_read',
      'extensions.contentPresent': false,
      'extensions.canonicalPathPresent': true,
    });
    expect(entries[1]?.attributes?.['extensions.trustTier']).toBeUndefined();
    expect(entries[2]?.attributes?.['extensions.serverCount']).toBeUndefined();
    expect(entries[3]?.attributes?.['extensions.hookCount']).toBeUndefined();
    expect(entries[3]?.attributes?.['extensions.lifecycleEventCount']).toBeUndefined();
    expect(entries[4]?.attributes).toMatchObject({
      'extensions.tool': 'skills_list',
      'extensions.outcome': 'error',
      'extensions.resultCode': 'INVALID_INPUT',
    });
    expect(entries[4]?.attributes?.['extensions.skillCount']).toBeUndefined();
    expect(entries[4]?.attributes?.['extensions.totalCount']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_STATUS_SENTINEL',
      'RAW_DETAIL_SENTINEL',
      'RAW_SKILLS_SENTINEL',
      'RAW_DUPLICATES_SENTINEL',
      'RAW_TRUST_SENTINEL',
      'RAW_CANONICAL_PATH_SENTINEL',
      'RAW_SERVERS_SENTINEL',
      'RAW_STEPS_SENTINEL',
      'RAW_ERROR_SKILL_SENTINEL',
      'other_extension_tool',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records extension catalog traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'extension-catalog-trace-test', clientName: 'extension-catalog-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    for (const [tool, input] of [
      ['skills_list', {}],
      ['mcp_list', {}],
      ['mcp_describe', { server: 'server-1' }],
      ['mcp_resources', { server: 'server-1' }],
      ['plugin_list', {}],
      ['hook_list', {}],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(6);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;
    expect(attributesFor('skills_list')).toMatchObject({
      'extensions.operation': 'skills_list',
      'extensions.skillCount': 0,
      'extensions.outcome': 'ok',
    });
    expect(attributesFor('mcp_list')).toMatchObject({
      'extensions.operation': 'mcp_list',
      'extensions.serverCount': 1,
      'extensions.connectedCount': 0,
    });
    expect(attributesFor('mcp_describe')).toMatchObject({
      'extensions.operation': 'mcp_describe',
      'extensions.enabled': true,
      'extensions.connected': true,
      'extensions.toolCount': 0,
      'extensions.trustTier': 'external',
      'extensions.driftDetected': false,
      'extensions.driftReasonCount': 0,
    });
    expect(attributesFor('mcp_resources')).toMatchObject({
      'extensions.operation': 'mcp_resources',
      'extensions.enabled': true,
      'extensions.connected': true,
      'extensions.resourceCount': 1,
    });
    expect(attributesFor('plugin_list')).toMatchObject({
      'extensions.operation': 'plugin_list',
      'extensions.pluginCount': 0,
      'extensions.enabledPluginCount': 0,
    });
    expect(attributesFor('hook_list')?.['extensions.hookCount']).toBeTypeOf('number');
  });
});

describe('bounded extension lifecycle tool traces (#136)', () => {
  it('records bounded skill and MCP install/remove metrics without raw fields', () => {
    const traceProjection = projection(256);
    const raw = 'RAW_EXTENSION_LIFECYCLE_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordExtensionLifecycleOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `extension-lifecycle-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-extension-lifecycle',
        executionGeneration: 5,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 9,
        result,
      });
    };

    record('skills_install', {
      name: raw,
      source: `https://example.invalid/${raw}.git`,
      targets: ['unified-mpc', raw],
      installedPaths: [raw, raw, raw],
    });
    record('skills_remove', {
      name: raw,
      removedPaths: [raw, raw],
      legacyDuplicates: [{ name: raw, path: raw }, { name: raw }, { path: raw }, { name: raw, path: raw }],
    });
    record('mcp_install', {
      name: raw,
      transport: 'stdio',
      command: raw,
      args: [raw],
      env: { [raw]: raw },
      url: `https://example.invalid/${raw}`,
      source: raw,
      cwd: raw,
      targets: ['unified-mpc'],
      updatedConfigFiles: [raw, raw],
      managedSourcePath: `/managed/${raw}`,
      sourceRevision: raw,
      sourceContentSha256: raw,
    });
    record('mcp_remove', {
      name: raw,
      targets: [raw],
      updatedConfigFiles: [raw],
      processTerminated: true,
      removedPaths: [raw, raw],
      recoveryStatus: 'completed',
      recoveryIds: [raw],
      legacyDuplicates: [{ source: raw, path: raw }, { source: raw, path: raw }, { path: raw }],
      error: raw,
    });

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;

    expect(attributesFor('skills_install')).toMatchObject({
      'extensions.operation': 'skills_install',
      'extensions.outcome': 'ok',
      'extensions.durationMs': 9,
      'extensions.targetCount': 2,
      'extensions.unifiedTargetPresent': true,
      'extensions.installedPathCount': 3,
    });
    expect(attributesFor('skills_remove')).toMatchObject({
      'extensions.operation': 'skills_remove',
      'extensions.outcome': 'ok',
      'extensions.removedPathCount': 2,
      'extensions.legacyDuplicateCount': 4,
    });
    expect(attributesFor('skills_remove')?.['extensions.targetCount']).toBeUndefined();
    expect(attributesFor('skills_remove')?.['extensions.unifiedTargetPresent']).toBeUndefined();
    expect(attributesFor('mcp_install')).toMatchObject({
      'extensions.operation': 'mcp_install',
      'extensions.outcome': 'ok',
      'extensions.targetCount': 1,
      'extensions.unifiedTargetPresent': true,
      'extensions.updatedConfigFileCount': 2,
      'extensions.managedSourcePresent': true,
      'extensions.sourceRevisionPresent': true,
      'extensions.sourceDigestPresent': true,
    });
    expect(attributesFor('mcp_remove')).toMatchObject({
      'extensions.operation': 'mcp_remove',
      'extensions.outcome': 'ok',
      'extensions.targetCount': 1,
      'extensions.unifiedTargetPresent': false,
      'extensions.updatedConfigFileCount': 1,
      'extensions.processTerminated': true,
      'extensions.removedPathCount': 2,
      'extensions.recoveryStatus': 'completed',
      'extensions.recoveryIdCount': 1,
      'extensions.legacyDuplicateCount': 3,
    });
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-extension-lifecycle',
      executionGeneration: 5,
      toolCallId: 'extension-lifecycle-call-1',
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });

  it('records bounded plugin and hook lifecycle metrics without raw fields', () => {
    const traceProjection = projection(256);
    const raw = 'RAW_PLUGIN_HOOK_LIFECYCLE_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordExtensionLifecycleOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `plugin-hook-lifecycle-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 6,
        result,
      });
    };

    record('plugin_install', {
      tool: 'plugin_install',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      changed: true,
      name: raw,
      enabled: true,
      source: `https://example.invalid/${raw}`,
      version: '1.2.3',
      trustTier: 'external',
      namespace: `plugin:${raw}`,
      persistence: 'shared_locked_state',
    });
    record('plugin_disable', {
      tool: 'plugin_disable',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      changed: true,
      name: raw,
      enabled: false,
      previousEnabled: true,
      persistence: 'shared_locked_state',
    });
    record('plugin_remove', {
      tool: 'plugin_remove',
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      changed: true,
      name: raw,
      removed: true,
      persistence: 'shared_locked_state',
    });
    record('hook_register', {
      registered: true,
      hook: { name: raw, event: raw },
    });
    record('hook_remove', {
      removed: true,
      name: raw,
    });

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;

    expect(attributesFor('plugin_install')).toMatchObject({
      'extensions.operation': 'plugin_install',
      'extensions.outcome': 'ok',
      'extensions.status': 'ready',
      'extensions.available': true,
      'extensions.ready': true,
      'extensions.executed': true,
      'extensions.persistence': 'shared_locked_state',
      'extensions.changed': true,
      'extensions.enabled': true,
      'extensions.previousEnabledPresent': false,
      'extensions.trustTier': 'external',
    });
    expect(attributesFor('plugin_disable')).toMatchObject({
      'extensions.operation': 'plugin_disable',
      'extensions.status': 'ready',
      'extensions.changed': true,
      'extensions.enabled': false,
      'extensions.previousEnabledPresent': true,
    });
    expect(attributesFor('plugin_remove')).toMatchObject({
      'extensions.operation': 'plugin_remove',
      'extensions.status': 'ready',
      'extensions.changed': true,
      'extensions.removed': true,
    });
    expect(attributesFor('hook_register')).toMatchObject({
      'extensions.operation': 'hook_register',
      'extensions.outcome': 'ok',
      'extensions.registered': true,
    });
    expect(attributesFor('hook_remove')).toMatchObject({
      'extensions.operation': 'hook_remove',
      'extensions.outcome': 'ok',
      'extensions.removed': true,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });

  it('drops malformed shapes, unsafe enums, error payloads, bad traces and projection failures', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (toolName: string, result: unknown, extra: { isError?: boolean; resultCode?: string } = {}): void => {
      callCount += 1;
      recordExtensionLifecycleOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `extension-lifecycle-error-call-${callCount}`,
        isError: extra.isError === true,
        resultCode: extra.resultCode ?? 'SUCCESS',
        durationMs: 3,
        result,
      });
    };

    record('skills_install', {
      name: 'RAW_NAME_SENTINEL',
      source: 'RAW_SOURCE_SENTINEL',
      targets: 'RAW_TARGETS_SENTINEL',
      installedPaths: 'RAW_INSTALLED_PATHS_SENTINEL',
    });
    record('mcp_install', {
      name: 'RAW_MCP_NAME_SENTINEL',
      targets: ['custom'],
      updatedConfigFiles: 'RAW_CONFIG_FILES_SENTINEL',
      managedSourcePath: '   ',
      sourceRevision: 42,
      sourceContentSha256: '',
    });
    record('mcp_remove', {
      name: 'RAW_REMOVE_NAME_SENTINEL',
      updatedConfigFiles: 'RAW_REMOVE_CONFIGS_SENTINEL',
      processTerminated: 'yes',
      removedPaths: 'RAW_REMOVED_PATHS_SENTINEL',
      recoveryStatus: 'RAW_RECOVERY_STATUS_SENTINEL',
      recoveryIds: 'RAW_RECOVERY_IDS_SENTINEL',
      legacyDuplicates: 'RAW_DUPLICATES_SENTINEL',
    });
    record('skills_remove', {
      name: 'RAW_ERROR_NAME_SENTINEL',
      removedPaths: ['RAW_ERROR_PATH_SENTINEL', 'RAW_ERROR_PATH_SENTINEL'],
      legacyDuplicates: [{ name: 'RAW_ERROR_DUPLICATE_SENTINEL' }],
    }, { isError: true, resultCode: 'INVALID_INPUT' });
    record('plugin_install', {
      tool: 'plugin_install',
      status: 'RAW_PLUGIN_STATUS_SENTINEL',
      available: 'yes',
      ready: 'yes',
      executed: 'yes',
      persistence: 'RAW_PLUGIN_PERSISTENCE_SENTINEL',
      changed: 'yes',
      enabled: 1,
      previousEnabled: 'yes',
      trustTier: 'RAW_PLUGIN_TRUST_SENTINEL',
      name: 'RAW_PLUGIN_NAME_SENTINEL',
      source: 'RAW_PLUGIN_SOURCE_SENTINEL',
    });
    record('plugin_remove', {
      tool: 'plugin_remove',
      changed: 'RAW_PLUGIN_REMOVE_CHANGED_SENTINEL',
      removed: 'yes',
      name: 'RAW_PLUGIN_REMOVE_NAME_SENTINEL',
    });
    record('hook_register', {
      registered: 'yes',
      hook: { name: 'RAW_HOOK_REGISTER_NAME_SENTINEL', event: 'RAW_HOOK_EVENT_SENTINEL' },
    });
    record('hook_remove', {
      removed: 'yes',
      name: 'RAW_HOOK_REMOVE_NAME_SENTINEL',
    });
    record('other_extension_lifecycle_tool', { targets: ['unified-mpc'] });
    recordExtensionLifecycleOperationTrace({
      projection: traceProjection,
      toolName: 'mcp_remove',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { targets: ['unified-mpc'] },
    });
    expect(() => recordExtensionLifecycleOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'skills_install',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { targets: ['unified-mpc'] },
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(8);
    expect(entries[0]?.attributes).toMatchObject({
      'extensions.tool': 'skills_install',
      'extensions.outcome': 'ok',
    });
    for (const key of [
      'extensions.targetCount',
      'extensions.unifiedTargetPresent',
      'extensions.installedPathCount',
    ]) expect(entries[0]?.attributes?.[key]).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'extensions.tool': 'mcp_install',
      'extensions.targetCount': 1,
      'extensions.unifiedTargetPresent': false,
      'extensions.managedSourcePresent': false,
      'extensions.sourceRevisionPresent': false,
      'extensions.sourceDigestPresent': false,
    });
    expect(entries[1]?.attributes?.['extensions.updatedConfigFileCount']).toBeUndefined();
    expect(entries[2]?.attributes).toMatchObject({
      'extensions.tool': 'mcp_remove',
      'extensions.outcome': 'ok',
    });
    for (const key of [
      'extensions.updatedConfigFileCount',
      'extensions.processTerminated',
      'extensions.removedPathCount',
      'extensions.recoveryStatus',
      'extensions.recoveryIdCount',
      'extensions.legacyDuplicateCount',
    ]) expect(entries[2]?.attributes?.[key]).toBeUndefined();
    expect(entries[3]?.attributes).toMatchObject({
      'extensions.tool': 'skills_remove',
      'extensions.outcome': 'error',
      'extensions.resultCode': 'INVALID_INPUT',
    });
    expect(entries[3]?.attributes?.['extensions.removedPathCount']).toBeUndefined();
    expect(entries[3]?.attributes?.['extensions.legacyDuplicateCount']).toBeUndefined();
    expect(entries[4]?.attributes).toMatchObject({
      'extensions.tool': 'plugin_install',
      'extensions.outcome': 'ok',
      'extensions.previousEnabledPresent': false,
    });
    for (const key of [
      'extensions.status',
      'extensions.available',
      'extensions.ready',
      'extensions.executed',
      'extensions.persistence',
      'extensions.changed',
      'extensions.enabled',
      'extensions.trustTier',
    ]) expect(entries[4]?.attributes?.[key], key).toBeUndefined();
    expect(entries[5]?.attributes).toMatchObject({
      'extensions.tool': 'plugin_remove',
      'extensions.outcome': 'ok',
    });
    expect(entries[5]?.attributes?.['extensions.changed']).toBeUndefined();
    expect(entries[5]?.attributes?.['extensions.removed']).toBeUndefined();
    expect(entries[6]?.attributes).toMatchObject({
      'extensions.tool': 'hook_register',
      'extensions.outcome': 'ok',
    });
    expect(entries[6]?.attributes?.['extensions.registered']).toBeUndefined();
    expect(entries[7]?.attributes).toMatchObject({
      'extensions.tool': 'hook_remove',
      'extensions.outcome': 'ok',
    });
    expect(entries[7]?.attributes?.['extensions.removed']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_NAME_SENTINEL',
      'RAW_SOURCE_SENTINEL',
      'RAW_TARGETS_SENTINEL',
      'RAW_INSTALLED_PATHS_SENTINEL',
      'RAW_MCP_NAME_SENTINEL',
      'RAW_CONFIG_FILES_SENTINEL',
      'RAW_REMOVE_NAME_SENTINEL',
      'RAW_REMOVE_CONFIGS_SENTINEL',
      'RAW_REMOVED_PATHS_SENTINEL',
      'RAW_RECOVERY_STATUS_SENTINEL',
      'RAW_RECOVERY_IDS_SENTINEL',
      'RAW_DUPLICATES_SENTINEL',
      'RAW_ERROR_NAME_SENTINEL',
      'RAW_ERROR_PATH_SENTINEL',
      'RAW_ERROR_DUPLICATE_SENTINEL',
      'RAW_PLUGIN_STATUS_SENTINEL',
      'RAW_PLUGIN_PERSISTENCE_SENTINEL',
      'RAW_PLUGIN_TRUST_SENTINEL',
      'RAW_PLUGIN_NAME_SENTINEL',
      'RAW_PLUGIN_SOURCE_SENTINEL',
      'RAW_PLUGIN_REMOVE_CHANGED_SENTINEL',
      'RAW_PLUGIN_REMOVE_NAME_SENTINEL',
      'RAW_HOOK_REGISTER_NAME_SENTINEL',
      'RAW_HOOK_EVENT_SENTINEL',
      'RAW_HOOK_REMOVE_NAME_SENTINEL',
      'other_extension_lifecycle_tool',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records extension lifecycle traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'extension-lifecycle-trace-test', clientName: 'extension-lifecycle-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_REGISTRY_LIFECYCLE_SENTINEL_SHOULD_NOT_LEAK';

    const rawPlugin = 'RAW-PLUGIN-REGISTRY-SENTINEL-SHOULD-NOT-LEAK';
    for (const [tool, input] of [
      ['skills_install', { name: raw, source: `https://example.invalid/${raw}.git` }],
      ['skills_remove', { name: raw }],
      ['mcp_install', { name: raw, transport: 'stdio', command: raw, args: [raw], url: `https://example.invalid/${raw}` }],
      ['mcp_remove', { name: raw }],
      ['plugin_install', { name: rawPlugin, source: `https://example.invalid/${rawPlugin}` }],
      ['plugin_enable', { name: rawPlugin }],
      ['plugin_disable', { name: rawPlugin }],
      ['plugin_remove', { name: rawPlugin, userConfirmed: true }],
      ['hook_register', { name: rawPlugin, event: 'beforeTool' }],
      ['hook_remove', { name: rawPlugin, userConfirmed: true }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation');
    expect(entries).toHaveLength(10);
    for (const tool of ['skills_install', 'skills_remove', 'mcp_install', 'mcp_remove']) {
      const attributes = entries.find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;
      expect(attributes, tool).toMatchObject({
        'extensions.operation': tool,
        'extensions.outcome': 'ok',
      });
      expect(attributes?.['extensions.durationMs'], tool).toBeTypeOf('number');
    }
    for (const tool of ['plugin_install', 'plugin_enable', 'plugin_disable', 'plugin_remove']) {
      const attributes = entries.find((entry) => entry.attributes?.['extensions.tool'] === tool)?.attributes;
      expect(attributes, tool).toMatchObject({
        'extensions.operation': tool,
        'extensions.outcome': 'ok',
        'extensions.status': 'needs_setup',
        'extensions.available': false,
        'extensions.ready': false,
        'extensions.executed': false,
      });
    }
    expect(entries.find((entry) => entry.attributes?.['extensions.tool'] === 'hook_register')?.attributes)
      .toMatchObject({
        'extensions.operation': 'hook_register',
        'extensions.outcome': 'ok',
        'extensions.registered': true,
      });
    expect(entries.find((entry) => entry.attributes?.['extensions.tool'] === 'hook_remove')?.attributes)
      .toMatchObject({
        'extensions.operation': 'hook_remove',
        'extensions.outcome': 'ok',
        'extensions.removed': true,
      });
    expect(JSON.stringify(entries)).not.toContain(raw);
    expect(JSON.stringify(entries)).not.toContain(rawPlugin);
  });
});

describe('bounded core harness/bootstrap tool traces (#136)', () => {
  it('records bounded bootstrap, policy, pre-edit and ponytail metrics without raw fields', () => {
    const traceProjection = projection(256);
    const raw = 'RAW_HARNESS_BOOTSTRAP_SENTINEL_SHOULD_NOT_LEAK';
    let callCount = 0;
    const record = (toolName: string, result: unknown): void => {
      callCount += 1;
      recordHarnessBootstrapOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `harness-bootstrap-call-${callCount}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-harness-bootstrap',
        executionGeneration: 7,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 11,
        result,
      });
    };

    record('workspace_bootstrap', {
      ready: true,
      agentsMdLoaded: true,
      agentsMdHash: raw,
      harnessFingerprint: raw,
      sessionStartSkill: { id: raw, name: raw, content: raw, trustTier: 'bundled' },
      mandatoryMcp: {
        ready: true,
        servers: [
          { name: raw, connected: true, pinned: true, requiredTools: [raw], tools: [raw] },
          { name: raw, connected: false, pinned: false, requiredTools: [], tools: [] },
        ],
      },
      thaiRag: {
        providerId: raw,
        state: 'ready',
        embeddingIndexGeneration: 7,
        components: {
          workerReachable: true,
          sqliteAvailable: true,
          ftsAvailable: true,
          lexicalRetrievalAvailable: true,
          activeJobs: [raw],
        },
      },
      thaiRagBypassed: false,
      preferredGoal: { goalId: raw },
      resume: {
        workspaceId: raw,
        generatedAt: raw,
        cursor: 3,
        truncated: true,
        olderCursor: 1,
        events: [{ raw }],
        openReferences: { count: 2, latestSequence: 5 },
      },
    });
    record('task_bootstrap', {
      ready: true,
      policy: {
        ready: true,
        policies: [
          { resourceType: 'server', mandatory: true, available: true, source: 'configured', resourceId: raw, directive: raw },
          { resourceType: 'skill', mandatory: true, available: true, source: 'configured', resourceId: raw, directive: raw },
          { resourceType: 'capability', mandatory: true, available: false, source: 'configured', resourceId: raw, directive: raw },
          { resourceType: 'skill', mandatory: false, available: true, source: 'discovered', resourceId: raw, directive: raw },
        ],
      },
      sessionStartSkill: { id: raw, name: raw, content: raw, trustTier: 'external' },
    });
    record('policy_snapshot', {
      ready: false,
      policies: [
        { resourceType: 'server', mandatory: false, available: false, source: 'discovered', resourceId: raw, directive: raw },
      ],
    });
    record('prepare_code_change', {
      ready: true,
      authorized: true,
      bypassed: true,
      bypassReason: 'trusted-full-bypass',
      authorizationMode: 'full_bypass',
      permissionProfile: 'full',
      thaiRagState: 'unknown',
      workspaceId: raw,
      filePath: raw,
      checks: ['thai-rag/pre_edit_context:bypassed', 'godkiller/gk_task', raw],
      preparationReceipt: { path: raw },
      structuralEvidence: {
        available: true,
        generationId: raw,
        imports: { importsPresent: true, imports: [{ specifier: raw }] },
        callees: { calleesPresent: false, callees: [] },
        skeleton: { skeletonPresent: true, symbols: [{}, {}] },
      },
    });
    record('ponytail_session', {
      applied: true,
      workspaceId: raw,
      goalId: raw,
      suppressed: true,
      persistence: 'session_only',
    });

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['harness.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['harness.tool'] === tool)?.attributes;

    expect(attributesFor('workspace_bootstrap')).toMatchObject({
      'harness.operation': 'workspace_bootstrap',
      'harness.outcome': 'ok',
      'harness.durationMs': 11,
      'harness.ready': true,
      'harness.agentsMdLoaded': true,
      'harness.agentsMdHashPresent': true,
      'harness.harnessFingerprintPresent': true,
      'harness.sessionStartSkillTrustTier': 'bundled',
      'harness.sessionStartSkillContentPresent': true,
      'harness.mandatoryMcpReady': true,
      'harness.mandatoryMcpServerCount': 2,
      'harness.mandatoryMcpConnectedCount': 1,
      'harness.mandatoryMcpPinnedCount': 1,
      'harness.thaiRagHealthState': 'ready',
      'harness.thaiRagWorkerReachable': true,
      'harness.thaiRagSqliteAvailable': true,
      'harness.thaiRagFtsAvailable': true,
      'harness.thaiRagLexicalRetrievalAvailable': true,
      'harness.thaiRagActiveJobCount': 1,
      'harness.thaiRagBypassed': false,
      'harness.preferredGoalPresent': true,
      'harness.resumeState': 'available',
      'harness.resumeEventCount': 1,
      'harness.resumeTruncated': true,
      'harness.resumeOpenReferenceCount': 2,
    });
    expect(attributesFor('task_bootstrap')).toMatchObject({
      'harness.operation': 'task_bootstrap',
      'harness.outcome': 'ok',
      'harness.ready': true,
      'harness.policyReady': true,
      'harness.policyCount': 4,
      'harness.policyServerCount': 1,
      'harness.policySkillCount': 2,
      'harness.policyCapabilityCount': 1,
      'harness.policyMandatoryCount': 3,
      'harness.policyAvailableCount': 3,
      'harness.policyUnavailableCount': 1,
      'harness.policyConfiguredCount': 3,
      'harness.policyDiscoveredCount': 1,
      'harness.sessionStartSkillTrustTier': 'external',
      'harness.sessionStartSkillContentPresent': true,
    });
    expect(attributesFor('policy_snapshot')).toMatchObject({
      'harness.operation': 'policy_snapshot',
      'harness.outcome': 'ok',
      'harness.ready': false,
      'harness.policyReady': false,
      'harness.policyCount': 1,
      'harness.policyServerCount': 1,
      'harness.policySkillCount': 0,
      'harness.policyCapabilityCount': 0,
      'harness.policyMandatoryCount': 0,
      'harness.policyAvailableCount': 0,
      'harness.policyUnavailableCount': 1,
      'harness.policyConfiguredCount': 0,
      'harness.policyDiscoveredCount': 1,
    });
    expect(attributesFor('prepare_code_change')).toMatchObject({
      'harness.operation': 'prepare_code_change',
      'harness.outcome': 'ok',
      'harness.ready': true,
      'harness.authorized': true,
      'harness.bypassed': true,
      'harness.bypassReason': 'trusted-full-bypass',
      'harness.authzMode': 'full_bypass',
      'harness.permissionProfile': 'full',
      'harness.thaiRagState': 'unknown',
      'harness.checkCount': 3,
      'harness.thaiRagPreEditCheck': true,
      'harness.godkillerCheck': true,
      'harness.preparationReceiptPresent': true,
      'harness.structuralEvidenceAvailable': true,
      'harness.structuralImportsPresent': true,
      'harness.structuralCalleesPresent': false,
      'harness.structuralSkeletonPresent': true,
      'harness.structuralImportCount': 1,
      'harness.structuralCalleeCount': 0,
      'harness.structuralSymbolCount': 2,
    });
    expect(attributesFor('ponytail_session')).toMatchObject({
      'harness.operation': 'ponytail_session',
      'harness.outcome': 'ok',
      'harness.ponytailApplied': true,
      'harness.ponytailSuppressed': true,
      'harness.ponytailPersistence': 'session_only',
      'harness.ponytailGoalScoped': true,
    });
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-harness-bootstrap',
      executionGeneration: 7,
      toolCallId: 'harness-bootstrap-call-1',
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });

  it('drops malformed shapes, unsafe enums, error payloads, bad traces and projection failures', () => {
    const traceProjection = projection();
    let callCount = 0;
    const record = (
      toolName: string,
      result: unknown,
      extra: { isError?: boolean; resultCode?: string } = {},
    ): void => {
      callCount += 1;
      recordHarnessBootstrapOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `harness-bootstrap-error-call-${callCount}`,
        isError: extra.isError === true,
        resultCode: extra.resultCode ?? 'SUCCESS',
        durationMs: 4,
        result,
      });
    };

    record('workspace_bootstrap', {
      ready: 'yes',
      agentsMdHash: 42,
      harnessFingerprint: '   ',
      sessionStartSkill: { trustTier: 'RAW_TRUST_TIER_SENTINEL', content: 42 },
      mandatoryMcp: { ready: 'yes', servers: 'RAW_MCP_SERVERS_SENTINEL' },
      thaiRag: { state: 'RAW_HEALTH_STATE_SENTINEL', components: { workerReachable: 'yes', activeJobs: 'RAW_JOBS_SENTINEL' } },
      thaiRagBypassed: 'yes',
      bypassReason: 'RAW_BYPASS_REASON_SENTINEL',
      thaiRagState: 'RAW_THAI_STATE_SENTINEL',
      authorizationMode: 'RAW_AUTH_MODE_SENTINEL',
      permissionProfile: 'RAW_PROFILE_SENTINEL',
      preferredGoal: undefined,
      resume: 'RAW_RESUME_SENTINEL',
    });
    record('prepare_code_change', {
      ready: 'yes',
      authorized: 1,
      checks: 'RAW_CHECKS_SENTINEL',
      preparationReceipt: 'RAW_RECEIPT_SENTINEL',
      structuralEvidence: {
        available: false,
        reason: 'RAW_STRUCTURAL_REASON_SENTINEL',
        message: 'RAW_STRUCTURAL_MESSAGE_SENTINEL',
      },
    });
    record('policy_snapshot', {
      ready: 'yes',
      policies: 'RAW_POLICIES_SENTINEL',
    });
    record('ponytail_session', {
      applied: 'yes',
      suppressed: 1,
      persistence: 'RAW_PERSISTENCE_SENTINEL',
      goalId: 123,
    });
    record('workspace_bootstrap', {
      ready: true,
      agentsMdHash: 'RAW_ERROR_HASH_SENTINEL',
      resume: null,
    }, { isError: true, resultCode: 'INVALID_INPUT' });
    record('other_harness_tool', { ready: true });
    recordHarnessBootstrapOperationTrace({
      projection: traceProjection,
      toolName: 'task_bootstrap',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { ready: true },
    });
    expect(() => recordHarnessBootstrapOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'policy_snapshot',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { ready: true, policies: [] },
    })).not.toThrow();

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['harness.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    expect(entries[0]?.attributes).toMatchObject({
      'harness.tool': 'workspace_bootstrap',
      'harness.outcome': 'ok',
    });
    expect(entries[0]?.attributes).toMatchObject({
      'harness.agentsMdHashPresent': false,
      'harness.harnessFingerprintPresent': false,
      'harness.sessionStartSkillContentPresent': false,
    });
    for (const key of [
      'harness.ready',
      'harness.sessionStartSkillTrustTier',
      'harness.mandatoryMcpReady',
      'harness.mandatoryMcpServerCount',
      'harness.thaiRagHealthState',
      'harness.thaiRagWorkerReachable',
      'harness.thaiRagActiveJobCount',
      'harness.thaiRagBypassed',
      'harness.bypassReason',
      'harness.thaiRagState',
      'harness.authzMode',
      'harness.permissionProfile',
      'harness.preferredGoalPresent',
      'harness.resumeState',
    ]) expect(entries[0]?.attributes?.[key], key).toBeUndefined();
    expect(entries[1]?.attributes).toMatchObject({
      'harness.tool': 'prepare_code_change',
      'harness.structuralEvidenceAvailable': false,
      'harness.preparationReceiptPresent': false,
    });
    for (const key of [
      'harness.ready',
      'harness.authorized',
      'harness.checkCount',
      'harness.thaiRagPreEditCheck',
      'harness.godkillerCheck',
      'harness.structuralEvidenceReason',
    ]) expect(entries[1]?.attributes?.[key], key).toBeUndefined();
    expect(entries[2]?.attributes).toMatchObject({
      'harness.tool': 'policy_snapshot',
      'harness.outcome': 'ok',
    });
    expect(entries[2]?.attributes?.['harness.ready']).toBeUndefined();
    expect(entries[2]?.attributes?.['harness.policyReady']).toBeUndefined();
    expect(entries[2]?.attributes?.['harness.policyCount']).toBeUndefined();
    expect(entries[3]?.attributes).toMatchObject({
      'harness.tool': 'ponytail_session',
      'harness.outcome': 'ok',
      'harness.ponytailGoalScoped': false,
    });
    for (const key of [
      'harness.ponytailApplied',
      'harness.ponytailSuppressed',
      'harness.ponytailPersistence',
    ]) expect(entries[3]?.attributes?.[key], key).toBeUndefined();
    expect(entries[4]?.attributes).toMatchObject({
      'harness.tool': 'workspace_bootstrap',
      'harness.outcome': 'error',
      'harness.resultCode': 'INVALID_INPUT',
    });
    expect(entries[4]?.attributes?.['harness.ready']).toBeUndefined();
    expect(entries[4]?.attributes?.['harness.resumeState']).toBeUndefined();
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_TRUST_TIER_SENTINEL',
      'RAW_MCP_SERVERS_SENTINEL',
      'RAW_HEALTH_STATE_SENTINEL',
      'RAW_JOBS_SENTINEL',
      'RAW_BYPASS_REASON_SENTINEL',
      'RAW_THAI_STATE_SENTINEL',
      'RAW_AUTH_MODE_SENTINEL',
      'RAW_PROFILE_SENTINEL',
      'RAW_RESUME_SENTINEL',
      'RAW_CHECKS_SENTINEL',
      'RAW_RECEIPT_SENTINEL',
      'RAW_STRUCTURAL_REASON_SENTINEL',
      'RAW_STRUCTURAL_MESSAGE_SENTINEL',
      'RAW_POLICIES_SENTINEL',
      'RAW_PERSISTENCE_SENTINEL',
      'RAW_ERROR_HASH_SENTINEL',
      'other_harness_tool',
    ]) expect(serialized).not.toContain(raw);
  });

  it('records core harness/bootstrap traces through the registry', async () => {
    const traceProjection = projection(256);
    const actor: FileActor = { clientId: 'harness-trace-test', clientName: 'harness-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: WORKSPACE_ID }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('prepare_code_change', {
      workspaceId: WORKSPACE_ID,
      filePath: 'src/smoke.ts',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('task_bootstrap', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('policy_snapshot', {}, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('ponytail_session', {
      workspaceId: WORKSPACE_ID,
      suppressed: true,
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['harness.observation'] === 'tool_operation');
    expect(entries).toHaveLength(5);
    for (const tool of ['workspace_bootstrap', 'prepare_code_change', 'task_bootstrap', 'policy_snapshot', 'ponytail_session']) {
      const attributes = entries.find((entry) => entry.attributes?.['harness.tool'] === tool)?.attributes;
      expect(attributes, tool).toMatchObject({
        'harness.operation': tool,
        'harness.outcome': 'ok',
      });
      expect(attributes?.['harness.durationMs'], tool).toBeTypeOf('number');
    }
    expect(entries.find((entry) => entry.attributes?.['harness.tool'] === 'workspace_bootstrap')?.attributes)
      .toMatchObject({
        'harness.ready': true,
        'harness.agentsMdLoaded': true,
        'harness.mandatoryMcpReady': true,
        'harness.thaiRagHealthState': 'ready',
        'harness.resumeState': 'available',
      });
    expect(entries.find((entry) => entry.attributes?.['harness.tool'] === 'prepare_code_change')?.attributes)
      .toMatchObject({
        'harness.ready': true,
        'harness.authorized': true,
        'harness.bypassed': true,
        'harness.thaiRagPreEditCheck': true,
        'harness.structuralEvidenceAvailable': false,
        'harness.structuralEvidenceReason': 'unavailable',
      });
    expect(entries.find((entry) => entry.attributes?.['harness.tool'] === 'ponytail_session')?.attributes)
      .toMatchObject({
        'harness.ponytailSuppressed': true,
        'harness.ponytailPersistence': 'session_only',
      });
    expect(JSON.stringify(entries)).not.toContain('src/smoke.ts');
  });
});

describe('core dispatch and bridge tool trace observations (#136)', () => {
  it('records bounded batch, MCP call and web fetch metrics without raw fields', () => {
    const traceProjection = projection(32);
    const record = (
      toolName: string,
      result: unknown,
      isError = false,
      resultCode = 'SUCCESS',
      callId = `call-${toolName}`,
    ): void => {
      recordDispatchOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-dispatch',
        executionGeneration: 2,
        isError,
        resultCode,
        durationMs: 19,
        result,
      });
    };

    record('tool_batch', {
      results: [{
        id: 'RAW_BATCH_ID_SHOULD_NOT_LEAK',
        tool: 'RAW_BATCH_TOOL_SHOULD_NOT_LEAK',
        status: 'succeeded',
        durationMs: 3,
        value: 'RAW_BATCH_VALUE_SHOULD_NOT_LEAK',
      }],
      summary: { total: 1, succeeded: 1, failed: 0, skipped: 0, timedOut: 0, cancelled: 0 },
    });
    record('mcp_call', {
      content: [{ type: 'text', text: 'RAW_CHILD_CONTENT_SHOULD_NOT_LEAK' }],
      structuredContent: { secret: 'RAW_CHILD_STRUCTURED_SHOULD_NOT_LEAK' },
      isError: true,
    });
    record('web_fetch', {
      status: 200,
      status_text: 'RAW_STATUS_TEXT_SHOULD_NOT_LEAK',
      url: 'RAW_WEB_URL_SHOULD_NOT_LEAK',
      content_type: 'RAW_CONTENT_TYPE_SHOULD_NOT_LEAK',
      byte_length: 12,
      truncated: true,
      text: 'RAW_WEB_TEXT_SHOULD_NOT_LEAK',
    });
    record('web_fetch', {
      dry_run: true,
      url: 'RAW_WEB_DRY_URL_SHOULD_NOT_LEAK',
      method: 'RAW_METHOD_SHOULD_NOT_LEAK',
    }, false, 'SUCCESS', 'call-web_fetch_dry');
    record('web_fetch', {
      status: 200,
      byte_length: 4,
      truncated: false,
      data_base64: 'RAW_WEB_BASE64_SHOULD_NOT_LEAK',
    }, false, 'SUCCESS', 'call-web_fetch_binary');
    record('tool_batch', {
      error: { code: 'RAW_ERROR_CODE_SHOULD_NOT_LEAK', message: 'RAW_ERROR_MESSAGE_SHOULD_NOT_LEAK' },
    }, true, 'PROVIDER_UNAVAILABLE', 'call-tool_batch_error');

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_batch')?.attributes).toMatchObject({
      'dispatch.observation': 'tool_operation',
      'dispatch.tool': 'tool_batch',
      'dispatch.operation': 'batch',
      'dispatch.outcome': 'ok',
      'dispatch.batchTotal': 1,
      'dispatch.batchSucceeded': 1,
      'dispatch.batchFailed': 0,
      'dispatch.batchSkipped': 0,
      'dispatch.batchTimedOut': 0,
      'dispatch.batchCancelled': 0,
      'dispatch.batchResultCount': 1,
      'dispatch.durationMs': 19,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-mcp_call')?.attributes).toMatchObject({
      'dispatch.tool': 'mcp_call',
      'dispatch.operation': 'call',
      'dispatch.outcome': 'ok',
      'dispatch.mcpContentCount': 1,
      'dispatch.mcpStructuredContentPresent': true,
      'dispatch.mcpChildError': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-web_fetch')?.attributes).toMatchObject({
      'dispatch.tool': 'web_fetch',
      'dispatch.operation': 'web_fetch',
      'dispatch.outcome': 'ok',
      'dispatch.webHttpStatus': 200,
      'dispatch.webTruncated': true,
      'dispatch.webByteLength': 12,
      'dispatch.webBodyKind': 'text',
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-web_fetch_dry')?.attributes).toMatchObject({
      'dispatch.webDryRun': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-web_fetch_dry')?.attributes)
      .not.toHaveProperty('dispatch.webHttpStatus');
    expect(entries.find((entry) => entry.context.toolCallId === 'call-web_fetch_binary')?.attributes).toMatchObject({
      'dispatch.webBodyKind': 'binary',
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-tool_batch_error');
    expect(errorEntry?.attributes).toMatchObject({
      'dispatch.outcome': 'error',
      'dispatch.resultCode': 'PROVIDER_UNAVAILABLE',
    });
    expect(errorEntry?.attributes).not.toHaveProperty('dispatch.batchTotal');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_BATCH_ID_SHOULD_NOT_LEAK',
      'RAW_BATCH_TOOL_SHOULD_NOT_LEAK',
      'RAW_BATCH_VALUE_SHOULD_NOT_LEAK',
      'RAW_CHILD_CONTENT_SHOULD_NOT_LEAK',
      'RAW_CHILD_STRUCTURED_SHOULD_NOT_LEAK',
      'RAW_STATUS_TEXT_SHOULD_NOT_LEAK',
      'RAW_WEB_URL_SHOULD_NOT_LEAK',
      'RAW_CONTENT_TYPE_SHOULD_NOT_LEAK',
      'RAW_WEB_TEXT_SHOULD_NOT_LEAK',
      'RAW_WEB_DRY_URL_SHOULD_NOT_LEAK',
      'RAW_METHOD_SHOULD_NOT_LEAK',
      'RAW_WEB_BASE64_SHOULD_NOT_LEAK',
      'RAW_ERROR_CODE_SHOULD_NOT_LEAK',
      'RAW_ERROR_MESSAGE_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unrelated tools, invalid shapes and projection failures', () => {
    const traceProjection = projection();
    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'tool_batch',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { summary: { total: 1 } },
    });
    expect(traceProjection.size).toBe(0);

    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 200 },
    });
    expect(traceProjection.size).toBe(0);

    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'tool_batch',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-batch',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        results: 'RAW_RESULTS_SHOULD_NOT_LEAK',
        summary: {
          total: -1,
          succeeded: Number.NaN,
          failed: 'RAW_FAILED_SHOULD_NOT_LEAK',
          skipped: 2.5,
          timedOut: Number.POSITIVE_INFINITY,
          cancelled: null,
        },
      },
    });
    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'mcp_call',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-call',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        content: 'RAW_CONTENT_SHOULD_NOT_LEAK',
        structuredContent: undefined,
        isError: 'RAW_CHILD_ERROR_SHOULD_NOT_LEAK',
      },
    });
    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'web_fetch',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-web',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        dry_run: 'yes',
        status: -200,
        truncated: 'no',
        byte_length: 1.5,
        text: 'RAW_TEXT_SHOULD_NOT_LEAK',
      },
    });
    recordDispatchOperationTrace({
      projection: traceProjection,
      toolName: 'web_fetch',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    const malformedBatch = entries.find((entry) => entry.context.toolCallId === 'malformed-batch')?.attributes;
    expect(malformedBatch).not.toHaveProperty('dispatch.batchTotal');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchSucceeded');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchFailed');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchSkipped');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchTimedOut');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchCancelled');
    expect(malformedBatch).not.toHaveProperty('dispatch.batchResultCount');
    const malformedCall = entries.find((entry) => entry.context.toolCallId === 'malformed-call')?.attributes;
    expect(malformedCall).not.toHaveProperty('dispatch.mcpContentCount');
    expect(malformedCall).toMatchObject({ 'dispatch.mcpStructuredContentPresent': false });
    expect(malformedCall).not.toHaveProperty('dispatch.mcpChildError');
    const malformedWeb = entries.find((entry) => entry.context.toolCallId === 'malformed-web')?.attributes;
    expect(malformedWeb).not.toHaveProperty('dispatch.webDryRun');
    expect(malformedWeb).not.toHaveProperty('dispatch.webHttpStatus');
    expect(malformedWeb).not.toHaveProperty('dispatch.webTruncated');
    expect(malformedWeb).not.toHaveProperty('dispatch.webByteLength');
    expect(malformedWeb).toMatchObject({ 'dispatch.webBodyKind': 'text' });
    expect(entries.find((entry) => entry.context.toolCallId === 'non-record')?.attributes).not.toHaveProperty('dispatch.webBodyKind');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_RESULTS_SHOULD_NOT_LEAK',
      'RAW_FAILED_SHOULD_NOT_LEAK',
      'RAW_CONTENT_SHOULD_NOT_LEAK',
      'RAW_CHILD_ERROR_SHOULD_NOT_LEAK',
      'RAW_TEXT_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordDispatchOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'web_fetch',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 200 },
    })).not.toThrow();
  });

  it('records bounded dispatch traces through the registry', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'dispatch-trace-test', clientName: 'dispatch-trace-test' };
    const registry = new ToolRegistry({
      extensions: {
        async callMcpTool(): Promise<ReturnType<typeof ok>> {
          return ok({
            content: [{ type: 'text', text: 'RAW_CHILD_CONTENT_SHOULD_NOT_LEAK' }],
            structuredContent: { secret: 'RAW_CHILD_STRUCTURED_SHOULD_NOT_LEAK' },
            isError: false,
          });
        },
      } as unknown as McpApplicationServices['extensions'],
      capabilities: {
        async execute(tool: string): Promise<ReturnType<typeof ok>> {
          if (tool === 'web_fetch') {
            return ok({
              status: 201,
              status_text: 'RAW_STATUS_TEXT_SHOULD_NOT_LEAK',
              url: 'RAW_WEB_URL_SHOULD_NOT_LEAK',
              content_type: 'text/plain',
              byte_length: 9,
              truncated: false,
              text: 'RAW_WEB_TEXT_SHOULD_NOT_LEAK',
            });
          }
          return ok({ executed: true });
        },
      } as unknown as McpApplicationServices['capabilities'],
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('web_fetch', {
      url: 'https://example.test/RAW_REQUEST_URL_SHOULD_NOT_LEAK',
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('mcp_call', {
      server: 'child',
      tool: 'RAW_CHILD_TOOL_SHOULD_NOT_LEAK',
      arguments: { secret: 'RAW_CHILD_ARGUMENT_SHOULD_NOT_LEAK' },
    }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('tool_batch', {
      calls: [{
        id: 'RAW_BATCH_CALL_ID_SHOULD_NOT_LEAK',
        tool: 'web_fetch',
        arguments: { url: 'https://example.test/RAW_BATCH_URL_SHOULD_NOT_LEAK' },
      }],
    }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['dispatch.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    expect(entries.find((entry) => entry.attributes?.['dispatch.tool'] === 'web_fetch')?.attributes).toMatchObject({
      'dispatch.operation': 'web_fetch',
      'dispatch.outcome': 'ok',
      'dispatch.webHttpStatus': 201,
      'dispatch.webByteLength': 9,
      'dispatch.webTruncated': false,
      'dispatch.webBodyKind': 'text',
    });
    expect(entries.find((entry) => entry.attributes?.['dispatch.tool'] === 'mcp_call')?.attributes).toMatchObject({
      'dispatch.operation': 'call',
      'dispatch.outcome': 'ok',
      'dispatch.mcpContentCount': 1,
      'dispatch.mcpStructuredContentPresent': true,
      'dispatch.mcpChildError': false,
    });
    expect(entries.find((entry) => entry.attributes?.['dispatch.tool'] === 'tool_batch')?.attributes).toMatchObject({
      'dispatch.operation': 'batch',
      'dispatch.outcome': 'ok',
      'dispatch.batchTotal': 1,
      'dispatch.batchSucceeded': 1,
      'dispatch.batchFailed': 0,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CHILD_CONTENT_SHOULD_NOT_LEAK',
      'RAW_CHILD_STRUCTURED_SHOULD_NOT_LEAK',
      'RAW_STATUS_TEXT_SHOULD_NOT_LEAK',
      'RAW_WEB_URL_SHOULD_NOT_LEAK',
      'RAW_WEB_TEXT_SHOULD_NOT_LEAK',
      'RAW_REQUEST_URL_SHOULD_NOT_LEAK',
      'RAW_CHILD_TOOL_SHOULD_NOT_LEAK',
      'RAW_CHILD_ARGUMENT_SHOULD_NOT_LEAK',
      'RAW_BATCH_CALL_ID_SHOULD_NOT_LEAK',
      'RAW_BATCH_URL_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('capability tool operation trace observations (#136)', () => {
  const capabilityTools = [
    'accessibility',
    'audio',
    'clipboard',
    'computer_use',
    'dom_cdp',
    'file_dialog',
    'health',
    'input_event',
    'notification',
    'office',
    'scheduler',
    'screen_record',
    'system_info',
    'ui_target_action',
    'vision',
    'vision_annotated_capture',
    'window',
    'wsl_exec',
    'wsl_fs',
  ] as const;

  it('records bounded capability tool metrics without raw fields', () => {
    const traceProjection = projection(32);
    const results: Record<string, unknown> = {
      'clipboard': {
        text: 'RAW_CLIPBOARD_TEXT_SHOULD_NOT_LEAK',
        matched: true,
      },
      'dom_cdp': {
        tabs: [{ id: 'RAW_TAB_ID_SHOULD_NOT_LEAK', title: 'RAW_TAB_TITLE_SHOULD_NOT_LEAK' }],
        url: 'RAW_URL_SHOULD_NOT_LEAK',
        ready: true,
      },
      'health': {
        available: true,
        readinessReason: 'RAW_READINESS_SHOULD_NOT_LEAK',
        capabilities: {
          shell: { status: 'RAW_CAPABILITY_STATUS_SHOULD_NOT_LEAK' },
          filesystem: { status: 'raw' },
        },
      },
      'scheduler': {
        tasks: [{ name: 'RAW_TASK_NAME_SHOULD_NOT_LEAK' }],
        timed_out: false,
      },
      'vision': {
        dry_run: true,
        local: true,
        timedOut: false,
        marks: [1, 2],
        elements: [1, 2, 3],
        displays: [1],
        devices: [1],
        items: [1],
        results: [1],
        events: [1],
        processes: [1],
        steps: [1, 2],
        tabs: [1],
        windows: [1, 2],
        paths: ['RAW_PATH_1_SHOULD_NOT_LEAK', 'RAW_PATH_2_SHOULD_NOT_LEAK'],
        content: 'RAW_CONTENT_SHOULD_NOT_LEAK',
        error: 'RAW_ERROR_SHOULD_NOT_LEAK',
      },
      'wsl_exec': {
        is_directory: true,
        isDirectory: false,
        exists: true,
        stdout: 'RAW_STDOUT_SHOULD_NOT_LEAK',
      },
      'wsl_fs': {
        exists: false,
        isDirectory: true,
        path: 'RAW_WSL_PATH_SHOULD_NOT_LEAK',
      },
    };
    for (const toolName of capabilityTools) {
      recordCapabilityOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-capability',
        executionGeneration: 2,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 11,
        result: results[toolName] ?? { available: true },
      });
    }
    recordCapabilityOperationTrace({
      projection: traceProjection,
      toolName: 'scheduler',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-scheduler-error',
      workspaceId: WORKSPACE_ID,
      isError: true,
      resultCode: 'CAPABILITY_FAILED',
      durationMs: 13,
      result: {
        tasks: [{ name: 'RAW_ERROR_TASK_SHOULD_NOT_LEAK' }],
        warnings: ['RAW_WARNING_SHOULD_NOT_LEAK'],
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(capabilityTools.length + 1);
    for (const toolName of capabilityTools) {
      expect(entries.find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes).toMatchObject({
        'capability.observation': 'tool_operation',
        'capability.tool': toolName,
        'capability.operation': toolName,
        'capability.outcome': 'ok',
        'capability.durationMs': 11,
      });
    }
    expect(entries.find((entry) => entry.context.toolCallId === 'call-clipboard')?.attributes).toMatchObject({
      'capability.matched': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-dom_cdp')?.attributes).toMatchObject({
      'capability.tabCount': 1,
      'capability.ready': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-health')?.attributes).toMatchObject({
      'capability.available': true,
      'capability.capabilityCount': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-scheduler')?.attributes).toMatchObject({
      'capability.taskCount': 1,
      'capability.timedOut': false,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-vision')?.attributes).toMatchObject({
      'capability.dryRun': true,
      'capability.local': true,
      'capability.timedOut': false,
      'capability.markCount': 2,
      'capability.elementCount': 3,
      'capability.displayCount': 1,
      'capability.deviceCount': 1,
      'capability.itemCount': 1,
      'capability.resultCount': 1,
      'capability.eventCount': 1,
      'capability.processCount': 1,
      'capability.stepCount': 2,
      'capability.tabCount': 1,
      'capability.windowCount': 2,
      'capability.pathCount': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-wsl_exec')?.attributes).toMatchObject({
      'capability.isDirectory': true,
      'capability.exists': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-wsl_fs')?.attributes).toMatchObject({
      'capability.exists': false,
      'capability.isDirectory': true,
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-scheduler-error');
    expect(errorEntry?.attributes).toMatchObject({
      'capability.outcome': 'error',
      'capability.resultCode': 'CAPABILITY_FAILED',
      'capability.durationMs': 13,
    });
    expect(errorEntry?.attributes).not.toHaveProperty('capability.taskCount');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CLIPBOARD_TEXT_SHOULD_NOT_LEAK',
      'RAW_TAB_ID_SHOULD_NOT_LEAK',
      'RAW_TAB_TITLE_SHOULD_NOT_LEAK',
      'RAW_URL_SHOULD_NOT_LEAK',
      'RAW_READINESS_SHOULD_NOT_LEAK',
      'RAW_CAPABILITY_STATUS_SHOULD_NOT_LEAK',
      'RAW_TASK_NAME_SHOULD_NOT_LEAK',
      'RAW_PATH_1_SHOULD_NOT_LEAK',
      'RAW_PATH_2_SHOULD_NOT_LEAK',
      'RAW_CONTENT_SHOULD_NOT_LEAK',
      'RAW_ERROR_SHOULD_NOT_LEAK',
      'RAW_STDOUT_SHOULD_NOT_LEAK',
      'RAW_WSL_PATH_SHOULD_NOT_LEAK',
      'RAW_ERROR_TASK_SHOULD_NOT_LEAK',
      'RAW_WARNING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unrelated tools, invalid shapes and projection failures', () => {
    const traceProjection = projection();
    recordCapabilityOperationTrace({
      projection: traceProjection,
      toolName: 'window',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { available: true },
    });
    expect(traceProjection.size).toBe(0);

    recordCapabilityOperationTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { available: true },
    });
    expect(traceProjection.size).toBe(0);

    recordCapabilityOperationTrace({
      projection: traceProjection,
      toolName: 'window',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        dry_run: 'yes',
        available: 1,
        ready: null,
        local: 'true',
        timed_out: 0,
        matched: 'RAW_MATCHED_SHOULD_NOT_LEAK',
        exists: {},
        is_directory: 1,
        tasks: 'RAW_TASKS_SHOULD_NOT_LEAK',
        tabs: -1,
        steps: { length: 2 },
        windows: null,
        marks: 1.5,
        paths: true,
        items: 1,
        results: 'RAW_RESULTS_SHOULD_NOT_LEAK',
        events: 2,
        processes: {},
        displays: null,
        devices: false,
        elements: 'RAW_ELEMENTS_SHOULD_NOT_LEAK',
        capabilities: ['RAW_CAPABILITY_SHOULD_NOT_LEAK'],
      },
    });
    recordCapabilityOperationTrace({
      projection: traceProjection,
      toolName: 'wsl_fs',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(2);
    const malformed = entries.find((entry) => entry.context.toolCallId === 'malformed')?.attributes;
    expect(malformed).toMatchObject({
      'capability.observation': 'tool_operation',
      'capability.tool': 'window',
      'capability.operation': 'window',
      'capability.outcome': 'ok',
      'capability.durationMs': 1,
    });
    for (const key of [
      'capability.dryRun',
      'capability.available',
      'capability.ready',
      'capability.local',
      'capability.timedOut',
      'capability.matched',
      'capability.exists',
      'capability.isDirectory',
      'capability.taskCount',
      'capability.tabCount',
      'capability.stepCount',
      'capability.windowCount',
      'capability.markCount',
      'capability.pathCount',
      'capability.itemCount',
      'capability.resultCount',
      'capability.eventCount',
      'capability.processCount',
      'capability.displayCount',
      'capability.deviceCount',
      'capability.elementCount',
      'capability.capabilityCount',
    ]) expect(malformed).not.toHaveProperty(key);
    expect(entries.find((entry) => entry.context.toolCallId === 'non-record')?.attributes)
      .not.toHaveProperty('capability.available');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_MATCHED_SHOULD_NOT_LEAK',
      'RAW_TASKS_SHOULD_NOT_LEAK',
      'RAW_RESULTS_SHOULD_NOT_LEAK',
      'RAW_ELEMENTS_SHOULD_NOT_LEAK',
      'RAW_CAPABILITY_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordCapabilityOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'window',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { available: true },
    })).not.toThrow();
  });

  it('records bounded capability traces through the registry', async () => {
    const traceProjection = projection(32);
    const actor: FileActor = { clientId: 'capability-trace-test', clientName: 'capability-trace-test' };
    const registry = new ToolRegistry({
      capabilities: {
        async execute(tool: string): Promise<ReturnType<typeof ok>> {
          if (tool === 'clipboard') {
            return ok({
              text: 'RAW_CLIPBOARD_TEXT_SHOULD_NOT_LEAK',
              matched: true,
              available: true,
            });
          }
          if (tool === 'window') {
            return ok({
              dry_run: false,
              ready: true,
              windows: [{ id: 'RAW_WINDOW_ID_SHOULD_NOT_LEAK' }],
            });
          }
          if (tool === 'health') {
            return ok({
              available: true,
              capabilities: { shell: {}, filesystem: {} },
            });
          }
          return ok({
            tasks: [{ name: 'RAW_TASK_NAME_SHOULD_NOT_LEAK' }],
            timed_out: false,
          });
        },
      } as unknown as McpApplicationServices['capabilities'],
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    expect((await registry.invoke('clipboard', { action: 'get_text' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('window', { operation: 'list' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('health', { operation: 'check_all' }, traceContext)).isError).not.toBe(true);
    expect((await registry.invoke('scheduler', { action: 'list' }, traceContext)).isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['capability.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    expect(entries.find((entry) => entry.attributes?.['capability.tool'] === 'clipboard')?.attributes).toMatchObject({
      'capability.operation': 'clipboard',
      'capability.outcome': 'ok',
      'capability.matched': true,
      'capability.available': true,
    });
    expect(entries.find((entry) => entry.attributes?.['capability.tool'] === 'window')?.attributes).toMatchObject({
      'capability.operation': 'window',
      'capability.outcome': 'ok',
      'capability.dryRun': false,
      'capability.ready': true,
      'capability.windowCount': 1,
    });
    expect(entries.find((entry) => entry.attributes?.['capability.tool'] === 'health')?.attributes).toMatchObject({
      'capability.operation': 'health',
      'capability.available': true,
      'capability.capabilityCount': 2,
    });
    expect(entries.find((entry) => entry.attributes?.['capability.tool'] === 'scheduler')?.attributes).toMatchObject({
      'capability.operation': 'scheduler',
      'capability.outcome': 'ok',
      'capability.taskCount': 1,
      'capability.timedOut': false,
    });
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CLIPBOARD_TEXT_SHOULD_NOT_LEAK',
      'RAW_WINDOW_ID_SHOULD_NOT_LEAK',
      'RAW_TASK_NAME_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });
});

describe('tool discovery and schema introspection traces (#136)', () => {
  const discoveryTools = [
    'capabilities',
    'tool_search',
    'tool_dynamic_filter',
    'tool_function_find',
    'tool_describe',
    'tool_categories',
    'tool_aliases',
    'tool_schema_list',
    'tool_schema_register',
  ] as const;

  it('records bounded tool discovery metrics without raw fields', () => {
    const traceProjection = projection(32);
    const results: Record<string, unknown> = {
      'capabilities': {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        primitiveToolsRemainAvailable: true,
        harnessSurface: { workspaceBootstrap: true, prepareCodeChange: false },
        categories: [{ category: 'RAW_CATEGORY_SHOULD_NOT_LEAK', tools: 2 }],
        totalUpgradeTools: 138,
        authorizationUnchanged: true,
        requirements: ['RAW_REQUIREMENT_SHOULD_NOT_LEAK'],
      },
      'tool_search': {
        query: 'RAW_QUERY_SHOULD_NOT_LEAK',
        matches: [{ name: 'RAW_MATCH_NAME_SHOULD_NOT_LEAK', description: 'RAW_DESCRIPTION_SHOULD_NOT_LEAK' }],
        rankedCandidates: [{ name: 'RAW_CANDIDATE_SHOULD_NOT_LEAK' }],
        totalMatches: 3,
        limit: 20,
        selectedModel: 'deterministic',
        reranker: {
          requested: 'deterministic',
          disposition: 'deterministic',
          localExecutionPerformed: false,
          deterministicFallbackApplied: false,
        },
        route: 'workspace',
        primitiveToolsRemainAvailable: true,
        authorizationUnchanged: true,
      },
      'tool_dynamic_filter': {
        matches: [{ name: 'RAW_DYNAMIC_MATCH_SHOULD_NOT_LEAK' }],
        rankedCandidates: [],
        totalMatches: 1,
        limit: 5,
        reranker: {
          requested: 'local',
          disposition: 'unavailable',
          localExecutionPerformed: false,
          deterministicFallbackApplied: true,
          fallbackReason: 'RAW_FALLBACK_REASON_SHOULD_NOT_LEAK',
        },
        route: 'debug',
        authorizationUnchanged: true,
      },
      'tool_function_find': {
        matches: [],
        rankedCandidates: [],
        totalMatches: 0,
        limit: 10,
        reranker: {
          requested: 'RAW_RERANKER_MODEL_SHOULD_NOT_LEAK',
          disposition: 'unsupported',
          localExecutionPerformed: false,
          deterministicFallbackApplied: true,
        },
        route: 'test',
      },
      'tool_describe': {
        found: true,
        name: 'RAW_TARGET_TOOL_SHOULD_NOT_LEAK',
        description: 'RAW_TARGET_DESCRIPTION_SHOULD_NOT_LEAK',
        schema: { type: 'object', required: ['RAW_REQUIRED_SHOULD_NOT_LEAK'] },
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
        execution: { taskSupport: 'optional' },
        contractSource: 'upgrade-tool-contracts',
        authorizationUnchanged: true,
      },
      'tool_categories': {
        categories: [{ category: 'RAW_CATEGORY_SHOULD_NOT_LEAK', tools: 4 }],
        totalUpgradeTools: 138,
        primitiveToolsRemainAvailable: true,
        harnessSurface: { workspaceBootstrap: false, prepareCodeChange: true },
      },
      'tool_aliases': {
        aliases: { read: 'RAW_ALIAS_TARGET_SHOULD_NOT_LEAK', edit: 'RAW_ALIAS_TARGET_2' },
        primitiveToolsRemainAvailable: true,
        harnessSurface: { workspaceBootstrap: true, prepareCodeChange: true },
      },
      'tool_schema_list': {
        schemas: [{ id: 'RAW_SCHEMA_ID_SHOULD_NOT_LEAK', inputSignature: 'RAW_SIGNATURE_SHOULD_NOT_LEAK' }],
        total: 1,
        detail: 'summary',
        omittedFields: ['RAW_OMITTED_SHOULD_NOT_LEAK'],
        hint: 'RAW_HINT_SHOULD_NOT_LEAK',
        catalogFingerprint: 'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
        persistence: 'memory_only',
      },
      'tool_schema_register': {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        registered: true,
        backwardCompatible: true,
        schema: { id: 'RAW_REGISTERED_ID_SHOULD_NOT_LEAK', schema: { description: 'RAW_SCHEMA_SHOULD_NOT_LEAK' } },
        persistence: 'session_locked_state',
      },
    };
    for (const toolName of discoveryTools) {
      recordToolDiscoveryOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-discovery',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 7,
        result: results[toolName],
      });
    }
    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'tool_describe',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-tool_describe-error',
      workspaceId: WORKSPACE_ID,
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 9,
      result: {
        found: true,
        name: 'RAW_ERROR_NAME_SHOULD_NOT_LEAK',
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(discoveryTools.length + 1);
    for (const toolName of discoveryTools) {
      expect(entries.find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes).toMatchObject({
        'discovery.observation': 'tool_operation',
        'discovery.tool': toolName,
        'discovery.operation': toolName,
        'discovery.outcome': 'ok',
        'discovery.durationMs': 7,
      });
    }
    expect(entries.find((entry) => entry.context.toolCallId === 'call-capabilities')?.attributes).toMatchObject({
      'discovery.status': 'ready',
      'discovery.available': true,
      'discovery.ready': true,
      'discovery.executed': true,
      'discovery.categoryCount': 1,
      'discovery.totalUpgradeTools': 138,
      'discovery.primitiveToolsRemainAvailable': true,
      'discovery.harnessWorkspaceBootstrap': true,
      'discovery.harnessPrepareCodeChange': false,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_search')?.attributes).toMatchObject({
      'discovery.matchCount': 1,
      'discovery.rankedCandidateCount': 1,
      'discovery.totalMatches': 3,
      'discovery.limit': 20,
      'discovery.route': 'workspace',
      'discovery.rerankerDisposition': 'deterministic',
      'discovery.rerankerLocalExecutionPerformed': false,
      'discovery.rerankerDeterministicFallbackApplied': false,
      'discovery.policyUnchanged': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_dynamic_filter')?.attributes).toMatchObject({
      'discovery.matchCount': 1,
      'discovery.rankedCandidateCount': 0,
      'discovery.totalMatches': 1,
      'discovery.limit': 5,
      'discovery.route': 'debug',
      'discovery.rerankerDisposition': 'unavailable',
      'discovery.rerankerDeterministicFallbackApplied': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_function_find')?.attributes).toMatchObject({
      'discovery.matchCount': 0,
      'discovery.totalMatches': 0,
      'discovery.limit': 10,
      'discovery.route': 'test',
      'discovery.rerankerDisposition': 'unsupported',
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_describe')?.attributes).toMatchObject({
      'discovery.found': true,
      'discovery.contractSource': 'upgrade-tool-contracts',
      'discovery.schemaPresent': true,
      'discovery.inputSchemaPresent': true,
      'discovery.outputSchemaPresent': true,
      'discovery.annotationsPresent': true,
      'discovery.executionPresent': true,
      'discovery.policyUnchanged': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_categories')?.attributes).toMatchObject({
      'discovery.categoryCount': 1,
      'discovery.totalUpgradeTools': 138,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_aliases')?.attributes).toMatchObject({
      'discovery.aliasCount': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_schema_list')?.attributes).toMatchObject({
      'discovery.schemaCount': 1,
      'discovery.total': 1,
      'discovery.detail': 'summary',
      'discovery.catalogFingerprintPresent': true,
      'discovery.persistence': 'memory_only',
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-tool_schema_register')?.attributes).toMatchObject({
      'discovery.registered': true,
      'discovery.backwardCompatible': true,
      'discovery.persistence': 'session_locked_state',
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-tool_describe-error');
    expect(errorEntry?.attributes).toMatchObject({
      'discovery.outcome': 'error',
      'discovery.resultCode': 'INVALID_INPUT',
      'discovery.durationMs': 9,
    });
    expect(errorEntry?.attributes).not.toHaveProperty('discovery.found');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CATEGORY_SHOULD_NOT_LEAK',
      'RAW_REQUIREMENT_SHOULD_NOT_LEAK',
      'RAW_QUERY_SHOULD_NOT_LEAK',
      'RAW_MATCH_NAME_SHOULD_NOT_LEAK',
      'RAW_DESCRIPTION_SHOULD_NOT_LEAK',
      'RAW_CANDIDATE_SHOULD_NOT_LEAK',
      'RAW_DYNAMIC_MATCH_SHOULD_NOT_LEAK',
      'RAW_FALLBACK_REASON_SHOULD_NOT_LEAK',
      'RAW_RERANKER_MODEL_SHOULD_NOT_LEAK',
      'RAW_TARGET_TOOL_SHOULD_NOT_LEAK',
      'RAW_TARGET_DESCRIPTION_SHOULD_NOT_LEAK',
      'RAW_REQUIRED_SHOULD_NOT_LEAK',
      'RAW_ALIAS_TARGET_SHOULD_NOT_LEAK',
      'RAW_ALIAS_TARGET_2',
      'RAW_SCHEMA_ID_SHOULD_NOT_LEAK',
      'RAW_SIGNATURE_SHOULD_NOT_LEAK',
      'RAW_OMITTED_SHOULD_NOT_LEAK',
      'RAW_HINT_SHOULD_NOT_LEAK',
      'RAW_FINGERPRINT_SHOULD_NOT_LEAK',
      'RAW_REGISTERED_ID_SHOULD_NOT_LEAK',
      'RAW_SCHEMA_SHOULD_NOT_LEAK',
      'RAW_ERROR_NAME_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unrelated tools, invalid shapes and projection failures', () => {
    const traceProjection = projection();
    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'tool_search',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { totalMatches: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { totalMatches: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'tool_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'RAW_STATUS_SHOULD_NOT_LEAK',
        available: 'yes',
        ready: 1,
        executed: null,
        primitiveToolsRemainAvailable: 'true',
        harnessSurface: ['RAW_SURFACE_SHOULD_NOT_LEAK'],
        matches: 'RAW_MATCHES_SHOULD_NOT_LEAK',
        rankedCandidates: { length: 2 },
        totalMatches: -1,
        limit: 1.5,
        route: 'RAW_ROUTE_SHOULD_NOT_LEAK',
        reranker: {
          requested: 'RAW_REQUESTED_SHOULD_NOT_LEAK',
          disposition: 'RAW_DISPOSITION_SHOULD_NOT_LEAK',
          localExecutionPerformed: 'false',
          deterministicFallbackApplied: 0,
        },
      },
    });
    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'tool_describe',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-describe',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        found: 'yes',
        contractSource: 'RAW_CONTRACT_SOURCE_SHOULD_NOT_LEAK',
        schema: undefined,
        inputSchema: 'RAW_SCHEMA_SHOULD_NOT_LEAK',
      },
    });
    recordToolDiscoveryOperationTrace({
      projection: traceProjection,
      toolName: 'tool_schema_list',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    const malformed = entries.find((entry) => entry.context.toolCallId === 'malformed')?.attributes;
    expect(malformed).toMatchObject({
      'discovery.observation': 'tool_operation',
      'discovery.tool': 'tool_search',
      'discovery.operation': 'tool_search',
      'discovery.outcome': 'ok',
      'discovery.durationMs': 1,
    });
    for (const key of [
      'discovery.status',
      'discovery.available',
      'discovery.ready',
      'discovery.executed',
      'discovery.primitiveToolsRemainAvailable',
      'discovery.harnessWorkspaceBootstrap',
      'discovery.harnessPrepareCodeChange',
      'discovery.matchCount',
      'discovery.rankedCandidateCount',
      'discovery.totalMatches',
      'discovery.limit',
      'discovery.route',
      'discovery.rerankerDisposition',
      'discovery.rerankerLocalExecutionPerformed',
      'discovery.rerankerDeterministicFallbackApplied',
    ]) expect(malformed).not.toHaveProperty(key);
    const malformedDescribe = entries.find((entry) => entry.context.toolCallId === 'malformed-describe')?.attributes;
    expect(malformedDescribe).not.toHaveProperty('discovery.found');
    expect(malformedDescribe).not.toHaveProperty('discovery.contractSource');
    expect(malformedDescribe).toMatchObject({ 'discovery.schemaPresent': false });
    expect(malformedDescribe).toMatchObject({ 'discovery.inputSchemaPresent': true });
    expect(entries.find((entry) => entry.context.toolCallId === 'non-record')?.attributes)
      .not.toHaveProperty('discovery.schemaCount');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_STATUS_SHOULD_NOT_LEAK',
      'RAW_SURFACE_SHOULD_NOT_LEAK',
      'RAW_MATCHES_SHOULD_NOT_LEAK',
      'RAW_ROUTE_SHOULD_NOT_LEAK',
      'RAW_REQUESTED_SHOULD_NOT_LEAK',
      'RAW_DISPOSITION_SHOULD_NOT_LEAK',
      'RAW_CONTRACT_SOURCE_SHOULD_NOT_LEAK',
      'RAW_SCHEMA_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordToolDiscoveryOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'tool_search',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { totalMatches: 1 },
    })).not.toThrow();
  });

  it('records bounded tool discovery traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'discovery-trace-test', clientName: 'discovery-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_REGISTRY_DISCOVERY_SENTINEL_SHOULD_NOT_LEAK';

    for (const [tool, input] of [
      ['capabilities', {}],
      ['tool_search', { query: raw, limit: 5 }],
      ['tool_dynamic_filter', { prompt: raw, limit: 5 }],
      ['tool_function_find', { query: raw, limit: 5 }],
      ['tool_describe', { name: 'tool_search' }],
      ['tool_categories', {}],
      ['tool_aliases', {}],
      ['tool_schema_list', { detail: 'summary' }],
      ['tool_schema_register', { id: 'trace_custom_tool', version: '1.0.0', schema: { type: 'object' } }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['discovery.observation'] === 'tool_operation');
    expect(entries).toHaveLength(9);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['discovery.tool'] === tool)?.attributes;
    expect(attributesFor('capabilities')).toMatchObject({
      'discovery.operation': 'capabilities',
      'discovery.outcome': 'ok',
    });
    expect(attributesFor('tool_search')).toMatchObject({
      'discovery.operation': 'tool_search',
      'discovery.outcome': 'ok',
      'discovery.limit': 5,
    });
    expect(attributesFor('tool_dynamic_filter')).toMatchObject({
      'discovery.operation': 'tool_dynamic_filter',
      'discovery.outcome': 'ok',
      'discovery.limit': 5,
    });
    expect(attributesFor('tool_function_find')).toMatchObject({
      'discovery.operation': 'tool_function_find',
      'discovery.outcome': 'ok',
      'discovery.limit': 5,
    });
    expect(attributesFor('tool_describe')).toMatchObject({
      'discovery.operation': 'tool_describe',
      'discovery.outcome': 'ok',
      'discovery.found': true,
    });
    expect(attributesFor('tool_categories')).toMatchObject({
      'discovery.operation': 'tool_categories',
      'discovery.outcome': 'ok',
    });
    expect(attributesFor('tool_aliases')).toMatchObject({
      'discovery.operation': 'tool_aliases',
      'discovery.outcome': 'ok',
      'discovery.aliasCount': 8,
    });
    expect(attributesFor('tool_schema_list')).toMatchObject({
      'discovery.operation': 'tool_schema_list',
      'discovery.outcome': 'ok',
      'discovery.detail': 'summary',
    });
    expect(attributesFor('tool_schema_register')).toMatchObject({
      'discovery.operation': 'tool_schema_register',
      'discovery.outcome': 'ok',
      'discovery.registered': true,
      'discovery.backwardCompatible': true,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
    expect(JSON.stringify(entries)).not.toContain('trace_custom_tool');
  });
});

describe('diagnostics and telemetry tool traces (#136)', () => {
  const diagnosticsTools = [
    'live_logs_status',
    'live_logs_query',
    'telemetry_dashboard',
    'context_economy_stats',
    'execution_plan',
    'recovery_status',
  ] as const;

  it('records bounded diagnostics and telemetry metrics without raw fields', () => {
    const traceProjection = projection(32);
    const results: Record<string, unknown> = {
      'live_logs_status': {
        tool: 'live_logs_status',
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        source: 'RAW_SOURCE_SHOULD_NOT_LEAK',
        sourceState: 'active',
        bytes: 1024,
        updatedAt: 'RAW_UPDATED_AT_SHOULD_NOT_LEAK',
        boundedReadBytes: 4194304,
      },
      'live_logs_query': {
        tool: 'live_logs_query',
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        events: [{ message: 'RAW_LOG_EVENT_SHOULD_NOT_LEAK' }],
        returned: 1,
        limit: 50,
        boundedReadBytes: 4194304,
        filters: {
          toolName: 'RAW_TOOL_FILTER_SHOULD_NOT_LEAK',
          correlationId: 'RAW_CORRELATION_FILTER_SHOULD_NOT_LEAK',
          phase: 'RAW_PHASE_FILTER_SHOULD_NOT_LEAK',
          resultCode: 'RAW_RESULT_FILTER_SHOULD_NOT_LEAK',
          workspaceId: 'RAW_WORKSPACE_FILTER_SHOULD_NOT_LEAK',
        },
      },
      'telemetry_dashboard': {
        tool: 'telemetry_dashboard',
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        source: 'activity-tracker',
        mcpCalls: 10,
        completedCalls: 9,
        successes: 8,
        errors: 1,
        active: 0,
        averageLatencyMs: 12.5,
        p95LatencyMs: 25,
        cacheHitRate: 0.75,
        contextBytes: 1234,
        filesDelivered: 4,
        perTool: { RAW_PER_TOOL_SHOULD_NOT_LEAK: { calls: 1 } },
        recentErrorClasses: [{ code: 'RAW_ERROR_CLASS_SHOULD_NOT_LEAK', count: 1 }],
        processMemory: {
          rssBytes: 100000,
          heapUsedBytes: 50000,
          heapTotalBytes: 'RAW_HEAP_TOTAL_SHOULD_NOT_LEAK',
        },
        runtimeRetention: {
          activityCompletedEntries: 2,
          traceEntries: 5,
          traceDroppedEntries: 1,
          traceExpiredEntries: 2,
          tasks: 7,
        },
        traceInspection: {
          available: true,
          totalMatched: 4,
          returned: 2,
          truncated: true,
          entries: [{ attributes: { raw: 'RAW_TRACE_ENTRY_SHOULD_NOT_LEAK' } }],
        },
        traceExport: {
          available: true,
          status: 'delivered',
          spanCount: 3,
          skippedCount: 1,
          truncatedCount: 2,
        },
      },
      'context_economy_stats': {
        requests: 5,
        filesDiscovered: 20,
        filesDelivered: 8,
        rawContextBytes: 50000,
        contextSentBytes: 20000,
        duplicateContextBytes: 1000,
        previouslySeenBytesAvoided: 4000,
        generatedFilesSkipped: 2,
        generatedBytesSkipped: 300,
        binaryFilesSkipped: 1,
        defaultIgnoredPaths: 7,
        ledgerHits: 3,
        ledgerEntries: 4,
        estimatedContextSavedRatio: 0.6,
        policy: { automaticDiscovery: 'RAW_POLICY_SHOULD_NOT_LEAK' },
      },
      'execution_plan': {
        route: 'debug',
        operations: ['RAW_OPERATION_SHOULD_NOT_LEAK', 'RAW_OPERATION_TWO_SHOULD_NOT_LEAK'],
        permissions: ['RAW_PERMISSION_SHOULD_NOT_LEAK', 'RAW_PERMISSION_TWO_SHOULD_NOT_LEAK'],
        reason: 'RAW_REASON_SHOULD_NOT_LEAK',
      },
      'recovery_status': {
        reconnect: 'enabled-at-transport-boundary',
        safeReadRetry: true,
        destructiveRetry: false,
        staleContinuation: 'unverified',
        indexRecovery: 'rebuildable',
        workerIsolation: true,
        liveSessions: 2,
        lastEviction: {
          sessionId: 'RAW_LAST_EVICTION_SHOULD_NOT_LEAK',
          reason: 'RAW_EVICTION_REASON_SHOULD_NOT_LEAK',
          at: 'RAW_EVICTION_AT_SHOULD_NOT_LEAK',
        },
        reviveWindowMs: 60000,
      },
    };
    for (const toolName of diagnosticsTools) {
      recordDiagnosticsOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-diagnostics',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 7,
        result: results[toolName],
      });
    }
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'telemetry_dashboard',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-telemetry_dashboard-error',
      workspaceId: WORKSPACE_ID,
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 9,
      result: {
        status: 'ready',
        mcpCalls: 99,
        raw: 'RAW_ERROR_RESULT_SHOULD_NOT_LEAK',
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(diagnosticsTools.length + 1);
    for (const toolName of diagnosticsTools) {
      expect(entries.find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes).toMatchObject({
        'diagnostics.observation': 'tool_operation',
        'diagnostics.tool': toolName,
        'diagnostics.operation': toolName,
        'diagnostics.outcome': 'ok',
        'diagnostics.durationMs': 7,
      });
    }
    expect(entries.find((entry) => entry.context.toolCallId === 'call-live_logs_status')?.attributes).toMatchObject({
      'diagnostics.status': 'ready',
      'diagnostics.available': true,
      'diagnostics.ready': true,
      'diagnostics.executed': true,
      'diagnostics.sourceState': 'active',
      'diagnostics.bytes': 1024,
      'diagnostics.boundedReadBytes': 4194304,
      'diagnostics.updatedAtPresent': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-live_logs_query')?.attributes).toMatchObject({
      'diagnostics.status': 'ready',
      'diagnostics.eventCount': 1,
      'diagnostics.returned': 1,
      'diagnostics.limit': 50,
      'diagnostics.boundedReadBytes': 4194304,
      'diagnostics.hasToolFilter': true,
      'diagnostics.hasCorrelationFilter': true,
      'diagnostics.hasPhaseFilter': true,
      'diagnostics.hasResultCodeFilter': true,
      'diagnostics.hasWorkspaceFilter': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-telemetry_dashboard')?.attributes).toMatchObject({
      'diagnostics.status': 'ready',
      'diagnostics.source': 'activity-tracker',
      'diagnostics.mcpCalls': 10,
      'diagnostics.completedCalls': 9,
      'diagnostics.errors': 1,
      'diagnostics.active': 0,
      'diagnostics.averageLatencyMs': 12.5,
      'diagnostics.p95LatencyMs': 25,
      'diagnostics.cacheHitRate': 0.75,
      'diagnostics.contextBytes': 1234,
      'diagnostics.filesDelivered': 4,
      'diagnostics.processRssBytes': 100000,
      'diagnostics.processHeapUsedBytes': 50000,
      'diagnostics.activityCompletedEntries': 2,
      'diagnostics.traceEntries': 5,
      'diagnostics.traceDroppedEntries': 1,
      'diagnostics.traceExpiredEntries': 2,
      'diagnostics.traceInspectionAvailable': true,
      'diagnostics.traceInspectionTotalMatched': 4,
      'diagnostics.traceInspectionReturned': 2,
      'diagnostics.traceInspectionTruncated': true,
      'diagnostics.traceExportStatus': 'delivered',
      'diagnostics.traceExportSpanCount': 3,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-context_economy_stats')?.attributes).toMatchObject({
      'diagnostics.requests': 5,
      'diagnostics.filesDiscovered': 20,
      'diagnostics.filesDeliveredCount': 8,
      'diagnostics.rawContextBytes': 50000,
      'diagnostics.contextSentBytes': 20000,
      'diagnostics.duplicateContextBytes': 1000,
      'diagnostics.previouslySeenBytesAvoided': 4000,
      'diagnostics.generatedFilesSkipped': 2,
      'diagnostics.generatedBytesSkipped': 300,
      'diagnostics.binaryFilesSkipped': 1,
      'diagnostics.defaultIgnoredPaths': 7,
      'diagnostics.ledgerHits': 3,
      'diagnostics.ledgerEntries': 4,
      'diagnostics.estimatedContextSavedRatio': 0.6,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-execution_plan')?.attributes).toMatchObject({
      'diagnostics.route': 'debug',
      'diagnostics.operationCount': 2,
      'diagnostics.permissionCount': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-recovery_status')?.attributes).toMatchObject({
      'diagnostics.reconnect': 'enabled-at-transport-boundary',
      'diagnostics.safeReadRetry': true,
      'diagnostics.destructiveRetry': false,
      'diagnostics.staleContinuation': 'unverified',
      'diagnostics.indexRecovery': 'rebuildable',
      'diagnostics.workerIsolation': true,
      'diagnostics.liveSessions': 2,
      'diagnostics.reviveWindowMs': 60000,
      'diagnostics.lastEvictionPresent': true,
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-telemetry_dashboard-error');
    expect(errorEntry?.attributes).toMatchObject({
      'diagnostics.outcome': 'error',
      'diagnostics.resultCode': 'INVALID_INPUT',
      'diagnostics.durationMs': 9,
    });
    expect(errorEntry?.attributes).not.toHaveProperty('diagnostics.status');
    expect(errorEntry?.attributes).not.toHaveProperty('diagnostics.mcpCalls');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_SOURCE_SHOULD_NOT_LEAK',
      'RAW_UPDATED_AT_SHOULD_NOT_LEAK',
      'RAW_LOG_EVENT_SHOULD_NOT_LEAK',
      'RAW_TOOL_FILTER_SHOULD_NOT_LEAK',
      'RAW_CORRELATION_FILTER_SHOULD_NOT_LEAK',
      'RAW_PHASE_FILTER_SHOULD_NOT_LEAK',
      'RAW_RESULT_FILTER_SHOULD_NOT_LEAK',
      'RAW_WORKSPACE_FILTER_SHOULD_NOT_LEAK',
      'RAW_PER_TOOL_SHOULD_NOT_LEAK',
      'RAW_ERROR_CLASS_SHOULD_NOT_LEAK',
      'RAW_HEAP_TOTAL_SHOULD_NOT_LEAK',
      'RAW_TRACE_ENTRY_SHOULD_NOT_LEAK',
      'RAW_POLICY_SHOULD_NOT_LEAK',
      'RAW_OPERATION_SHOULD_NOT_LEAK',
      'RAW_OPERATION_TWO_SHOULD_NOT_LEAK',
      'RAW_PERMISSION_SHOULD_NOT_LEAK',
      'RAW_PERMISSION_TWO_SHOULD_NOT_LEAK',
      'RAW_REASON_SHOULD_NOT_LEAK',
      'RAW_LAST_EVICTION_SHOULD_NOT_LEAK',
      'RAW_EVICTION_REASON_SHOULD_NOT_LEAK',
      'RAW_EVICTION_AT_SHOULD_NOT_LEAK',
      'RAW_ERROR_RESULT_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed traces, unrelated tools, invalid shapes and projection failures', () => {
    const traceProjection = projection();
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'telemetry_dashboard',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready' },
    });
    expect(traceProjection.size).toBe(0);

    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready' },
    });
    expect(traceProjection.size).toBe(0);

    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'live_logs_query',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-query',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'RAW_STATUS_SHOULD_NOT_LEAK',
        available: 'yes',
        ready: 1,
        executed: null,
        eventCount: 'RAW_EVENT_COUNT_SHOULD_NOT_LEAK',
        events: 'RAW_EVENTS_SHOULD_NOT_LEAK',
        returned: -1,
        limit: 1.5,
        boundedReadBytes: 'RAW_BOUNDED_BYTES_SHOULD_NOT_LEAK',
        truncatedByTailWindow: 'false',
        filters: {
          toolName: 5,
          correlationId: 5,
          phase: 5,
          resultCode: 5,
          workspaceId: 5,
        },
      },
    });
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'telemetry_dashboard',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-dashboard',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'RAW_STATUS_TWO_SHOULD_NOT_LEAK',
        available: 'yes',
        ready: 1,
        executed: null,
        source: 'RAW_SOURCE_TWO_SHOULD_NOT_LEAK',
        mcpCalls: -1,
        completedCalls: 1.5,
        errors: '1',
        active: null,
        averageLatencyMs: -1,
        p95LatencyMs: 'RAW_P95_SHOULD_NOT_LEAK',
        cacheHitRate: Number.NaN,
        contextBytes: -1,
        filesDelivered: 1.5,
        processMemory: 'RAW_MEMORY_SHOULD_NOT_LEAK',
        runtimeRetention: ['RAW_RETENTION_SHOULD_NOT_LEAK'],
        traceInspection: {
          available: 'yes',
          totalMatched: -1,
          returned: 1.5,
          truncated: 'true',
        },
        traceExport: {
          status: 'RAW_EXPORT_STATUS_SHOULD_NOT_LEAK',
          spanCount: -1,
        },
      },
    });
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'recovery_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-recovery',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        reconnect: 'RAW_RECONNECT_SHOULD_NOT_LEAK',
        safeReadRetry: 'yes',
        destructiveRetry: 0,
        staleContinuation: 'RAW_STALE_SHOULD_NOT_LEAK',
        indexRecovery: 'RAW_INDEX_RECOVERY_SHOULD_NOT_LEAK',
        workerIsolation: null,
        liveSessions: -1,
        reviveWindowMs: 1.5,
        lastEviction: 123,
      },
    });
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'recovery_status',
      traceContext: { traceId: TRACE_ID },
      callId: 'null-eviction',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { lastEviction: null },
    });
    recordDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'execution_plan',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    expect(entries.find((entry) => entry.context.toolCallId === 'null-eviction')?.attributes)
      .toMatchObject({ 'diagnostics.lastEvictionPresent': false });
    const malformedQuery = entries.find((entry) => entry.context.toolCallId === 'malformed-query')?.attributes;
    expect(malformedQuery).toMatchObject({
      'diagnostics.observation': 'tool_operation',
      'diagnostics.tool': 'live_logs_query',
      'diagnostics.operation': 'live_logs_query',
      'diagnostics.outcome': 'ok',
      'diagnostics.durationMs': 1,
    });
    expect(Object.keys(malformedQuery ?? {})).toHaveLength(5);
    const malformedDashboard = entries.find((entry) => entry.context.toolCallId === 'malformed-dashboard')?.attributes;
    expect(Object.keys(malformedDashboard ?? {})).toHaveLength(5);
    expect(malformedDashboard).not.toHaveProperty('diagnostics.traceInspectionAvailable');
    expect(malformedDashboard).not.toHaveProperty('diagnostics.traceExportStatus');
    const malformedRecovery = entries.find((entry) => entry.context.toolCallId === 'malformed-recovery')?.attributes;
    expect(Object.keys(malformedRecovery ?? {})).toHaveLength(5);
    expect(entries.find((entry) => entry.context.toolCallId === 'non-record')?.attributes)
      .not.toHaveProperty('diagnostics.route');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_STATUS_SHOULD_NOT_LEAK',
      'RAW_EVENT_COUNT_SHOULD_NOT_LEAK',
      'RAW_EVENTS_SHOULD_NOT_LEAK',
      'RAW_BOUNDED_BYTES_SHOULD_NOT_LEAK',
      'RAW_STATUS_TWO_SHOULD_NOT_LEAK',
      'RAW_SOURCE_TWO_SHOULD_NOT_LEAK',
      'RAW_P95_SHOULD_NOT_LEAK',
      'RAW_MEMORY_SHOULD_NOT_LEAK',
      'RAW_RETENTION_SHOULD_NOT_LEAK',
      'RAW_EXPORT_STATUS_SHOULD_NOT_LEAK',
      'RAW_RECONNECT_SHOULD_NOT_LEAK',
      'RAW_STALE_SHOULD_NOT_LEAK',
      'RAW_INDEX_RECOVERY_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordDiagnosticsOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'telemetry_dashboard',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready' },
    })).not.toThrow();
  });

  it('records bounded diagnostics traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'diagnostics-trace-test', clientName: 'diagnostics-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_REGISTRY_DIAGNOSTICS_SENTINEL_SHOULD_NOT_LEAK';

    for (const [tool, input] of [
      ['live_logs_status', {}],
      ['live_logs_query', { toolName: raw, correlationId: raw, phase: raw, resultCode: raw, workspaceId: WORKSPACE_ID, limit: 5 }],
      ['telemetry_dashboard', {}],
      ['context_economy_stats', {}],
      ['execution_plan', { prompt: raw }],
      ['recovery_status', {}],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['diagnostics.observation'] === 'tool_operation');
    expect(entries).toHaveLength(6);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['diagnostics.tool'] === tool)?.attributes;
    expect(attributesFor('live_logs_status')).toMatchObject({
      'diagnostics.operation': 'live_logs_status',
      'diagnostics.outcome': 'ok',
      'diagnostics.status': 'needs_setup',
      'diagnostics.available': false,
    });
    expect(attributesFor('live_logs_query')).toMatchObject({
      'diagnostics.operation': 'live_logs_query',
      'diagnostics.outcome': 'ok',
      'diagnostics.status': 'needs_setup',
      'diagnostics.available': false,
    });
    expect(attributesFor('telemetry_dashboard')).toMatchObject({
      'diagnostics.operation': 'telemetry_dashboard',
      'diagnostics.outcome': 'ok',
      'diagnostics.status': 'ready',
    });
    expect(attributesFor('context_economy_stats')).toMatchObject({
      'diagnostics.operation': 'context_economy_stats',
      'diagnostics.outcome': 'ok',
      'diagnostics.requests': 0,
    });
    expect(attributesFor('execution_plan')).toMatchObject({
      'diagnostics.operation': 'execution_plan',
      'diagnostics.outcome': 'ok',
      'diagnostics.route': 'workspace',
      'diagnostics.operationCount': 2,
      'diagnostics.permissionCount': 2,
    });
    expect(attributesFor('recovery_status')).toMatchObject({
      'diagnostics.operation': 'recovery_status',
      'diagnostics.outcome': 'ok',
      'diagnostics.reconnect': 'enabled-at-transport-boundary',
      'diagnostics.safeReadRetry': true,
      'diagnostics.destructiveRetry': false,
      'diagnostics.workerIsolation': true,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });
});

describe('cache tool traces (#136)', () => {
  it('records bounded cache metrics and invalidation scopes without raw fields', () => {
    const traceProjection = projection(32);
    const results: Record<string, unknown> = {
      cache_stats: {
        hits: 4,
        misses: 1,
        bytesSaved: 2048,
        generation: 2,
        hitRate: 0.8,
        entries: 5,
        invalidation: 'mtime/content-hash/filesystem-event',
        identity: {
          toolCatalogKey: 'RAW_CACHE_KEY_SHOULD_NOT_LEAK',
          workspaceIndexKey: 'RAW_WORKSPACE_KEY_SHOULD_NOT_LEAK',
        },
        sources: {
          incrementalVerifier: { entries: 3, raw: 'RAW_VERIFIER_SHOULD_NOT_LEAK' },
          contextEconomyLedgerEntries: 2,
          workspaceIndexFreshness: { workspaceId: 'RAW_FRESHNESS_SHOULD_NOT_LEAK', entries: 7 },
        },
        contextEconomy: { raw: 'RAW_CONTEXT_ECONOMY_SHOULD_NOT_LEAK' },
      },
      cache_clear: {
        cleared: true,
        scope: 'all',
        previousGeneration: 2,
        generation: 3,
        entriesRemoved: 5,
        raw: 'RAW_CLEAR_SHOULD_NOT_LEAK',
      },
      cache_invalidate: {
        cleared: true,
        scope: 'RAW_SCOPE_PATH_SHOULD_NOT_LEAK',
        previousGeneration: 3,
        generation: 4,
        entriesRemoved: 1,
      },
    };
    for (const toolName of ['cache_stats', 'cache_clear', 'cache_invalidate']) {
      recordCacheOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-cache',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 7,
        result: results[toolName],
      });
    }
    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'cache_clear',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-cache-error',
      workspaceId: WORKSPACE_ID,
      isError: true,
      resultCode: 'INTERNAL_ERROR',
      durationMs: 9,
      result: { cleared: true, raw: 'RAW_ERROR_RESULT_SHOULD_NOT_LEAK' },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(4);
    for (const toolName of ['cache_stats', 'cache_clear', 'cache_invalidate']) {
      expect(entries.find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes).toMatchObject({
        'cache.observation': 'tool_operation',
        'cache.tool': toolName,
        'cache.operation': toolName,
        'cache.outcome': 'ok',
        'cache.durationMs': 7,
      });
    }
    expect(entries.find((entry) => entry.context.toolCallId === 'call-cache_stats')?.attributes).toMatchObject({
      'cache.hits': 4,
      'cache.misses': 1,
      'cache.bytesSaved': 2048,
      'cache.generation': 2,
      'cache.hitRate': 0.8,
      'cache.entries': 5,
      'cache.invalidation': 'mtime/content-hash/filesystem-event',
      'cache.toolCatalogKeyPresent': true,
      'cache.workspaceIndexKeyPresent': true,
      'cache.incrementalVerifierPresent': true,
      'cache.workspaceIndexFreshnessPresent': true,
      'cache.contextEconomyLedgerEntries': 2,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-cache_clear')?.attributes).toMatchObject({
      'cache.cleared': true,
      'cache.scope': 'all',
      'cache.previousGeneration': 2,
      'cache.generation': 3,
      'cache.entriesRemoved': 5,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-cache_invalidate')?.attributes).toMatchObject({
      'cache.cleared': true,
      'cache.scope': 'path',
      'cache.previousGeneration': 3,
      'cache.generation': 4,
      'cache.entriesRemoved': 1,
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-cache-error');
    expect(errorEntry?.attributes).toMatchObject({
      'cache.outcome': 'error',
      'cache.resultCode': 'INTERNAL_ERROR',
      'cache.durationMs': 9,
    });
    expect(errorEntry?.attributes).not.toHaveProperty('cache.cleared');
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_CACHE_KEY_SHOULD_NOT_LEAK',
      'RAW_WORKSPACE_KEY_SHOULD_NOT_LEAK',
      'RAW_VERIFIER_SHOULD_NOT_LEAK',
      'RAW_FRESHNESS_SHOULD_NOT_LEAK',
      'RAW_CONTEXT_ECONOMY_SHOULD_NOT_LEAK',
      'RAW_CLEAR_SHOULD_NOT_LEAK',
      'RAW_SCOPE_PATH_SHOULD_NOT_LEAK',
      'RAW_ERROR_RESULT_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);
  });

  it('ignores malformed cache results, unrelated tools and projection failures', () => {
    const traceProjection = projection();
    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'cache_stats',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { hits: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'telemetry_dashboard',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { hits: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'cache_stats',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-stats',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        hits: -1,
        misses: 1.5,
        bytesSaved: Number.NaN,
        generation: '2',
        hitRate: -1,
        entries: null,
        invalidation: 'RAW_INVALIDATION_SHOULD_NOT_LEAK',
        identity: 'RAW_IDENTITY_SHOULD_NOT_LEAK',
        sources: 'RAW_SOURCES_SHOULD_NOT_LEAK',
      },
    });
    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'cache_clear',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-clear',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        cleared: 'yes',
        scope: 123,
        previousGeneration: -1,
        generation: 1.5,
        entriesRemoved: 'RAW_REMOVED_SHOULD_NOT_LEAK',
      },
    });
    recordCacheOperationTrace({
      projection: traceProjection,
      toolName: 'cache_invalidate',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    for (const [callId, toolName] of [
      ['malformed-stats', 'cache_stats'],
      ['malformed-clear', 'cache_clear'],
      ['non-record', 'cache_invalidate'],
    ] as const) {
      const attributes = entries.find((entry) => entry.context.toolCallId === callId)?.attributes;
      expect(attributes).toMatchObject({
        'cache.observation': 'tool_operation',
        'cache.tool': toolName,
        'cache.operation': toolName,
        'cache.outcome': 'ok',
        'cache.durationMs': 1,
      });
      expect(Object.keys(attributes ?? {})).toHaveLength(5);
    }
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_INVALIDATION_SHOULD_NOT_LEAK',
      'RAW_IDENTITY_SHOULD_NOT_LEAK',
      'RAW_SOURCES_SHOULD_NOT_LEAK',
      'RAW_REMOVED_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordCacheOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'cache_stats',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { hits: 1 },
    })).not.toThrow();
  });

  it('records bounded cache traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'cache-trace-test', clientName: 'cache-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_REGISTRY_CACHE_SENTINEL_SHOULD_NOT_LEAK';

    for (const [tool, input] of [
      ['cache_stats', {}],
      ['cache_clear', {}],
      ['cache_invalidate', { path: raw }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['cache.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['cache.tool'] === tool)?.attributes;
    expect(attributesFor('cache_stats')).toMatchObject({
      'cache.operation': 'cache_stats',
      'cache.outcome': 'ok',
      'cache.hits': 0,
      'cache.misses': 0,
      'cache.bytesSaved': 0,
      'cache.generation': 0,
      'cache.entries': 0,
      'cache.hitRate': 0,
      'cache.invalidation': 'mtime/content-hash/filesystem-event',
    });
    expect(attributesFor('cache_clear')).toMatchObject({
      'cache.operation': 'cache_clear',
      'cache.outcome': 'ok',
      'cache.cleared': true,
      'cache.scope': 'all',
      'cache.previousGeneration': 0,
      'cache.generation': 1,
    });
    expect(attributesFor('cache_invalidate')).toMatchObject({
      'cache.operation': 'cache_invalidate',
      'cache.outcome': 'ok',
      'cache.cleared': true,
      'cache.scope': 'path',
      'cache.previousGeneration': 1,
      'cache.generation': 2,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });
});

describe('session lifecycle tool traces (#136)', () => {
  it('records bounded session lifecycle counts and presence without raw fields', () => {
    const traceProjection = projection(32);
    const raw = {
      sessionValue: 'RAW_SESSION_VALUE_SHOULD_NOT_LEAK',
      checkpointId: 'RAW_CHECKPOINT_ID_SHOULD_NOT_LEAK',
      summary: 'RAW_CHECKPOINT_SUMMARY_SHOULD_NOT_LEAK',
      inputDigest: 'RAW_INPUT_DIGEST_SHOULD_NOT_LEAK',
      createdAt: 'RAW_CREATED_AT_SHOULD_NOT_LEAK',
    };
    const results: Record<string, unknown> = {
      session_context: {
        session: { workspace: raw.sessionValue, nested: { raw: raw.sessionValue } },
        checkpoints: [{ id: raw.checkpointId, summary: raw.summary }],
      },
      session_resume: {
        session: { workspace: raw.sessionValue },
        checkpoints: [],
      },
      session_checkpoint: {
        id: raw.checkpointId,
        summary: raw.summary,
        inputDigest: raw.inputDigest,
        createdAt: raw.createdAt,
        raw: raw.sessionValue,
      },
      session_history: {
        checkpoints: [
          { id: raw.checkpointId, summary: raw.summary },
          { id: raw.checkpointId, summary: raw.summary },
        ],
      },
    };
    for (const toolName of ['session_context', 'session_resume', 'session_checkpoint', 'session_history']) {
      recordSessionOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-session',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 5,
        result: results[toolName],
      });
    }
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_checkpoint',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'call-session-error',
      workspaceId: WORKSPACE_ID,
      isError: true,
      resultCode: 'INTERNAL_ERROR',
      durationMs: 8,
      result: { id: raw.checkpointId, summary: raw.summary },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    for (const toolName of ['session_context', 'session_resume', 'session_checkpoint', 'session_history']) {
      expect(entries.find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes).toMatchObject({
        'session.observation': 'tool_operation',
        'session.tool': toolName,
        'session.operation': toolName,
        'session.outcome': 'ok',
        'session.durationMs': 5,
      });
    }
    expect(entries.find((entry) => entry.context.toolCallId === 'call-session_context')?.attributes).toMatchObject({
      'session.sessionKeyCount': 2,
      'session.checkpointCount': 1,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-session_resume')?.attributes).toMatchObject({
      'session.sessionKeyCount': 1,
      'session.checkpointCount': 0,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-session_checkpoint')?.attributes).toMatchObject({
      'session.checkpointIdPresent': true,
      'session.checkpointSummaryPresent': true,
      'session.checkpointInputDigestPresent': true,
      'session.checkpointCreatedAtPresent': true,
    });
    expect(entries.find((entry) => entry.context.toolCallId === 'call-session_history')?.attributes).toMatchObject({
      'session.checkpointCount': 2,
    });
    const errorEntry = entries.find((entry) => entry.context.toolCallId === 'call-session-error');
    expect(errorEntry?.attributes).toMatchObject({
      'session.outcome': 'error',
      'session.resultCode': 'INTERNAL_ERROR',
      'session.durationMs': 8,
    });
    expect(errorEntry?.attributes).not.toHaveProperty('session.checkpointIdPresent');
    const serialized = JSON.stringify(entries);
    for (const value of Object.values(raw)) expect(serialized).not.toContain(value);
  });

  it('ignores malformed session results, unrelated tools and projection failures', () => {
    const traceProjection = projection();
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_context',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'bad-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { session: {}, checkpoints: [] },
    });
    expect(traceProjection.size).toBe(0);

    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'cache_stats',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { hits: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-context',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { session: 'RAW_SESSION_SHOULD_NOT_LEAK', checkpoints: 'RAW_CHECKPOINTS_SHOULD_NOT_LEAK' },
    });
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_checkpoint',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-checkpoint',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        id: 123,
        summary: null,
        inputDigest: ['RAW_DIGEST_SHOULD_NOT_LEAK'],
        createdAt: 'RAW_CREATED_SHOULD_NOT_LEAK',
      },
    });
    recordSessionOperationTrace({
      projection: traceProjection,
      toolName: 'session_resume',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: 'RAW_STRING_SHOULD_NOT_LEAK',
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    const malformedContext = entries.find((entry) => entry.context.toolCallId === 'malformed-context')?.attributes;
    expect(malformedContext).toMatchObject({
      'session.observation': 'tool_operation',
      'session.tool': 'session_context',
      'session.operation': 'session_context',
      'session.outcome': 'ok',
      'session.durationMs': 1,
    });
    expect(Object.keys(malformedContext ?? {})).toHaveLength(5);
    const malformedCheckpoint = entries.find((entry) => entry.context.toolCallId === 'malformed-checkpoint')?.attributes;
    expect(malformedCheckpoint).toMatchObject({
      'session.checkpointIdPresent': false,
      'session.checkpointSummaryPresent': false,
      'session.checkpointInputDigestPresent': false,
      'session.checkpointCreatedAtPresent': true,
    });
    const nonRecord = entries.find((entry) => entry.context.toolCallId === 'non-record')?.attributes;
    expect(Object.keys(nonRecord ?? {})).toHaveLength(5);
    const serialized = JSON.stringify(entries);
    for (const raw of [
      'RAW_SESSION_SHOULD_NOT_LEAK',
      'RAW_CHECKPOINTS_SHOULD_NOT_LEAK',
      'RAW_DIGEST_SHOULD_NOT_LEAK',
      'RAW_CREATED_SHOULD_NOT_LEAK',
      'RAW_STRING_SHOULD_NOT_LEAK',
    ]) expect(serialized).not.toContain(raw);

    expect(() => recordSessionOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'session_history',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { checkpoints: [] },
    })).not.toThrow();
  });

  it('records bounded session lifecycle traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'session-trace-test', clientName: 'session-trace-test' };
    const services = createRuntimeSuccessServices([]);
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const raw = 'RAW_REGISTRY_SESSION_SENTINEL_SHOULD_NOT_LEAK';

    for (const [tool, input] of [
      ['session_context', {}],
      ['session_checkpoint', { summary: raw }],
      ['session_history', {}],
      ['session_resume', {}],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['session.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['session.tool'] === tool)?.attributes;
    expect(attributesFor('session_context')).toMatchObject({
      'session.operation': 'session_context',
      'session.outcome': 'ok',
      'session.checkpointCount': 0,
    });
    expect(attributesFor('session_checkpoint')).toMatchObject({
      'session.operation': 'session_checkpoint',
      'session.outcome': 'ok',
      'session.checkpointIdPresent': true,
      'session.checkpointSummaryPresent': true,
      'session.checkpointInputDigestPresent': true,
      'session.checkpointCreatedAtPresent': true,
    });
    expect(attributesFor('session_history')).toMatchObject({
      'session.operation': 'session_history',
      'session.outcome': 'ok',
      'session.checkpointCount': 1,
    });
    expect(attributesFor('session_resume')).toMatchObject({
      'session.operation': 'session_resume',
      'session.outcome': 'ok',
      'session.checkpointCount': 1,
    });
    expect(JSON.stringify(entries)).not.toContain(raw);
  });
});

describe('host diagnostics context tool traces (#136)', () => {
  it('records bounded host diagnostics context traces without raw fields', () => {
    const traceProjection = projection(32);
    const raw = {
      hostname: 'RAW_HOST_HOSTNAME_SHOULD_NOT_LEAK',
      cwd: 'RAW_HOST_CWD_SHOULD_NOT_LEAK',
      release: 'RAW_HOST_RELEASE_SHOULD_NOT_LEAK',
      node: 'RAW_HOST_NODE_SHOULD_NOT_LEAK',
      systemInfo: 'RAW_HOST_SYSTEM_INFO_SHOULD_NOT_LEAK',
      service: 'RAW_HOST_SERVICE_SHOULD_NOT_LEAK',
      output: 'RAW_HOST_OUTPUT_SHOULD_NOT_LEAK',
      listening: 'RAW_HOST_LISTENER_SHOULD_NOT_LEAK',
      key: 'RAW_HOST_REGISTRY_KEY_SHOULD_NOT_LEAK',
      eventMessage: 'RAW_HOST_EVENT_MESSAGE_SHOULD_NOT_LEAK',
      provider: 'RAW_HOST_EVENT_PROVIDER_SHOULD_NOT_LEAK',
      logName: 'RAW_HOST_LOG_NAME_SHOULD_NOT_LEAK',
      runtimeName: 'RAW_HOST_RUNTIME_NAME_SHOULD_NOT_LEAK',
      runtimeName2: 'RAW_HOST_RUNTIME_TWO_SHOULD_NOT_LEAK',
      runtimeName3: 'RAW_HOST_RUNTIME_THREE_SHOULD_NOT_LEAK',
      runtimeName4: 'RAW_HOST_RUNTIME_FOUR_SHOULD_NOT_LEAK',
      version: 'RAW_HOST_RUNTIME_VERSION_SHOULD_NOT_LEAK',
      reason: 'RAW_HOST_REASON_SHOULD_NOT_LEAK',
      pathEntry: 'RAW_HOST_PATH_ENTRY_SHOULD_NOT_LEAK',
      pathEntry2: 'RAW_HOST_PATH_ENTRY_TWO_SHOULD_NOT_LEAK',
      executable: 'RAW_HOST_EXECUTABLE_SHOULD_NOT_LEAK',
      matchPath: 'RAW_HOST_MATCH_PATH_SHOULD_NOT_LEAK',
    };
    const results: Record<string, Record<string, unknown>> = {
      windows_environment: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        platform: 'win32',
        arch: 'x64',
        hostname: raw.hostname,
        cwd: raw.cwd,
        release: raw.release,
        node: raw.node,
        systemInfo: { raw: raw.systemInfo },
      },
      service_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        service: raw.service,
        backend: 'systemd-user',
        services: `${raw.output}\nsecond line\n`,
      },
      process_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        backend: 'posix-ps',
        processes: `${raw.output}\nsecond line\n`,
      },
      port_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        backend: 'linux-ss',
        listening: [raw.listening, 'second listener'],
      },
      registry_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        key: raw.key,
        output: `${raw.output}\n`,
      },
      event_log_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        eventLog: {
          available: true,
          ready: true,
          local: true,
          backend: 'linux-native-log',
          mode: 'query',
          count: 2,
          events: [{ message: raw.eventMessage }, { message: 'second event' }],
          provider: raw.provider,
          logName: raw.logName,
        },
      },
      installed_runtime_context: {
        status: 'optional',
        available: true,
        ready: false,
        executed: true,
        platform: 'linux',
        readinessReason: 'dependency_missing',
        runtimes: [
          { runtime: raw.runtimeName, available: true, version: raw.version },
          { runtime: raw.runtimeName2, available: false, reason: 'not_installed' },
          { runtime: raw.runtimeName3, available: false, reason: 'query_failed' },
          { runtime: raw.runtimeName4, available: false, reason: raw.reason },
        ],
      },
      path_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        entries: [raw.pathEntry, raw.pathEntry2],
        executable: raw.executable,
        matches: [raw.matchPath],
      },
      startup_context: {
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        platform: 'linux',
        backend: 'systemd-user',
        startup: `${raw.output}\nsecond line\n`,
      },
    };

    for (const [toolName, result] of Object.entries(results)) {
      recordHostDiagnosticsOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-host-diagnostics',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 7,
        result,
      });
    }

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(9);
    const attributesFor = (toolName: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes;
    for (const toolName of Object.keys(results)) {
      expect(attributesFor(toolName), toolName).toMatchObject({
        'host.observation': 'tool_operation',
        'host.tool': toolName,
        'host.operation': toolName,
        'host.outcome': 'ok',
        'host.durationMs': 7,
      });
    }
    expect(attributesFor('windows_environment')).toMatchObject({
      'host.status': 'ready',
      'host.available': true,
      'host.ready': true,
      'host.executed': true,
      'host.platform': 'win32',
      'host.arch': 'x64',
      'host.systemInfoPresent': true,
    });
    expect(attributesFor('service_context')).toMatchObject({
      'host.backend': 'systemd-user',
      'host.serviceSpecified': true,
      'host.outputLineCount': 2,
    });
    expect(attributesFor('process_context')).toMatchObject({
      'host.backend': 'posix-ps',
      'host.processCount': 2,
    });
    expect(attributesFor('port_context')).toMatchObject({
      'host.backend': 'linux-ss',
      'host.listeningCount': 2,
    });
    expect(attributesFor('registry_context')).toMatchObject({
      'host.outputLineCount': 1,
    });
    expect(attributesFor('event_log_context')).toMatchObject({
      'host.eventLogAvailable': true,
      'host.eventLogReady': true,
      'host.eventLogLocal': true,
      'host.eventLogBackend': 'linux-native-log',
      'host.eventLogMode': 'query',
      'host.eventCount': 2,
    });
    expect(attributesFor('installed_runtime_context')).toMatchObject({
      'host.status': 'optional',
      'host.ready': false,
      'host.readinessReason': 'dependency_missing',
      'host.runtimeCount': 4,
      'host.runtimeAvailableCount': 1,
      'host.runtimeNotInstalledCount': 1,
      'host.runtimeQueryFailedCount': 1,
    });
    expect(attributesFor('path_context')).toMatchObject({
      'host.pathEntryCount': 2,
      'host.executableSpecified': true,
      'host.matchCount': 1,
    });
    expect(attributesFor('startup_context')).toMatchObject({
      'host.platform': 'linux',
      'host.backend': 'systemd-user',
      'host.outputLineCount': 2,
    });

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);
  });

  it('ignores malformed host diagnostics results, unrelated tools and projection failures', () => {
    const traceProjection = projection(32);
    const rawError = 'RAW_HOST_ERROR_RESULT_SHOULD_NOT_LEAK';
    const rawStatus = 'RAW_HOST_MALFORMED_STATUS_SHOULD_NOT_LEAK';
    const rawPlatform = 'RAW_HOST_MALFORMED_PLATFORM_SHOULD_NOT_LEAK';
    const rawBackend = 'RAW_HOST_MALFORMED_BACKEND_SHOULD_NOT_LEAK';
    const rawReason = 'RAW_HOST_MALFORMED_REASON_SHOULD_NOT_LEAK';
    const rawRequirements = 'RAW_HOST_REQUIREMENTS_SHOULD_NOT_LEAK';
    const rawRequirement = 'RAW_HOST_REQUIREMENT_SHOULD_NOT_LEAK';
    const rawNonRecord = 'RAW_HOST_NON_RECORD_SHOULD_NOT_LEAK';
    const rawEventLog = 'RAW_HOST_EVENT_LOG_SHOULD_NOT_LEAK';
    const rawEvents = 'RAW_HOST_EVENTS_SHOULD_NOT_LEAK';
    const rawPathEntries = 'RAW_HOST_PATH_ENTRIES_SHOULD_NOT_LEAK';
    const rawMatches = 'RAW_HOST_MATCHES_SHOULD_NOT_LEAK';

    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'windows_environment',
      traceContext: { traceId: 'not-a-trace-id' },
      callId: 'invalid-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready' },
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'cache_stats',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready' },
    });
    expect(traceProjection.size).toBe(0);

    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'event_log_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'error-event-log',
      isError: true,
      resultCode: 'PROCESS_TIMEOUT',
      durationMs: 9,
      result: { status: 'ready', eventLog: { message: rawError } },
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'service_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'non-record',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: rawNonRecord,
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'event_log_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-event-log',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: rawStatus,
        available: 'yes',
        ready: 1,
        executed: 'true',
        platform: rawPlatform,
        backend: rawBackend,
        readinessReason: rawReason,
        requirements: rawRequirements,
        eventLog: {
          available: 'yes',
          ready: 1,
          local: 'true',
          backend: rawBackend,
          mode: rawReason,
          reason: rawReason,
          count: -1,
          events: rawEvents,
          message: rawEventLog,
        },
      },
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'windows_environment',
      traceContext: { traceId: TRACE_ID },
      callId: 'unsupported-windows',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        tool: 'windows_environment',
        status: 'unsupported',
        available: false,
        ready: false,
        executed: false,
        requirements: [rawRequirement, 'second requirement'],
      },
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'event_log_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'unavailable-event-log',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'optional',
        available: false,
        ready: false,
        executed: false,
        eventLog: {
          available: false,
          ready: false,
          local: true,
          backend: 'linux-native-log',
          mode: 'query',
          reason: 'portable_log_provider_missing',
        },
      },
    });
    recordHostDiagnosticsOperationTrace({
      projection: traceProjection,
      toolName: 'path_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-path',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        status: 'ready',
        available: true,
        entries: rawPathEntries,
        matches: rawMatches,
        executable: 42,
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    const errorAttributes = attributesFor('error-event-log');
    expect(errorAttributes).toMatchObject({
      'host.observation': 'tool_operation',
      'host.tool': 'event_log_context',
      'host.operation': 'event_log_context',
      'host.outcome': 'error',
      'host.resultCode': 'PROCESS_TIMEOUT',
      'host.durationMs': 9,
    });
    expect(Object.keys(errorAttributes ?? {})).toHaveLength(6);
    const nonRecordAttributes = attributesFor('non-record');
    expect(nonRecordAttributes).toMatchObject({
      'host.observation': 'tool_operation',
      'host.tool': 'service_context',
      'host.outcome': 'ok',
      'host.durationMs': 1,
    });
    expect(Object.keys(nonRecordAttributes ?? {})).toHaveLength(5);
    const malformedEventLogAttributes = attributesFor('malformed-event-log');
    expect(malformedEventLogAttributes).toMatchObject({
      'host.observation': 'tool_operation',
      'host.tool': 'event_log_context',
      'host.operation': 'event_log_context',
      'host.outcome': 'ok',
      'host.durationMs': 1,
    });
    expect(Object.keys(malformedEventLogAttributes ?? {})).toHaveLength(5);
    expect(attributesFor('unsupported-windows')).toMatchObject({
      'host.status': 'unsupported',
      'host.available': false,
      'host.ready': false,
      'host.executed': false,
      'host.requirementCount': 2,
    });
    expect(attributesFor('unavailable-event-log')).toMatchObject({
      'host.status': 'optional',
      'host.eventLogAvailable': false,
      'host.eventLogReady': false,
      'host.eventLogLocal': true,
      'host.eventLogBackend': 'linux-native-log',
      'host.eventLogMode': 'query',
      'host.eventLogReason': 'portable_log_provider_missing',
    });
    expect(attributesFor('unavailable-event-log')).not.toHaveProperty('host.eventCount');
    const malformedPathAttributes = attributesFor('malformed-path');
    expect(malformedPathAttributes).toMatchObject({
      'host.status': 'ready',
      'host.available': true,
    });
    expect(malformedPathAttributes).not.toHaveProperty('host.pathEntryCount');
    expect(malformedPathAttributes).not.toHaveProperty('host.matchCount');
    expect(malformedPathAttributes).not.toHaveProperty('host.executableSpecified');

    const serialized = JSON.stringify(entries);
    for (const sentinel of [
      rawError,
      rawStatus,
      rawPlatform,
      rawBackend,
      rawReason,
      rawRequirements,
      rawRequirement,
      rawNonRecord,
      rawEventLog,
      rawEvents,
      rawPathEntries,
      rawMatches,
    ]) expect(serialized).not.toContain(sentinel);

    expect(() => recordHostDiagnosticsOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'service_context',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-projection',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { status: 'ready', available: true },
    })).not.toThrow();
  });

  it('records bounded host diagnostics traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'host-diagnostics-trace-test', clientName: 'host-diagnostics-trace-test' };
    const rawProvider = 'RAW_REGISTRY_HOST_PROVIDER_SHOULD_NOT_LEAK';
    const rawEvent = 'RAW_REGISTRY_HOST_EVENT_SHOULD_NOT_LEAK';
    const services = {
      ...createRuntimeSuccessServices([]),
      platform: 'linux',
      eventLogRuntimeOptions: {
        portableRunner: async () => ok(JSON.stringify({ MESSAGE: rawEvent, SYSLOG_IDENTIFIER: rawProvider })),
      },
    } as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };

    for (const [tool, input] of [
      ['windows_environment', {}],
      ['registry_context', { key: 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' }],
      ['event_log_context', { log_name: 'Application', provider: rawProvider, max_events: 1 }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['host.observation'] === 'tool_operation');
    expect(entries).toHaveLength(3);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['host.tool'] === tool)?.attributes;
    expect(attributesFor('windows_environment')).toMatchObject({
      'host.operation': 'windows_environment',
      'host.outcome': 'ok',
      'host.status': 'unsupported',
      'host.available': false,
      'host.ready': false,
      'host.executed': false,
      'host.requirementCount': 1,
    });
    expect(attributesFor('registry_context')).toMatchObject({
      'host.operation': 'registry_context',
      'host.outcome': 'ok',
      'host.status': 'unsupported',
      'host.available': false,
      'host.ready': false,
      'host.executed': false,
      'host.requirementCount': 1,
    });
    expect(attributesFor('event_log_context')).toMatchObject({
      'host.operation': 'event_log_context',
      'host.outcome': 'ok',
      'host.status': 'ready',
      'host.available': true,
      'host.ready': true,
      'host.executed': true,
      'host.eventLogAvailable': true,
      'host.eventLogReady': true,
      'host.eventLogLocal': true,
      'host.eventLogBackend': 'linux-native-log',
      'host.eventLogMode': 'query',
      'host.eventCount': 1,
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(rawProvider);
    expect(serialized).not.toContain(rawEvent);
  });
});

describe('deterministic planning tool traces (#136)', () => {
  it('records bounded routing recipe and dry-run traces without raw fields', () => {
    const traceProjection = projection(32);
    const raw = {
      prompt: 'RAW_PLANNING_PROMPT_SHOULD_NOT_LEAK',
      routeReason: 'RAW_PLANNING_ROUTE_REASON_SHOULD_NOT_LEAK',
      recipeName: 'RAW_PLANNING_RECIPE_NAME_SHOULD_NOT_LEAK',
      optionalRecipeName: 'RAW_PLANNING_OPTIONAL_RECIPE_SHOULD_NOT_LEAK',
      describeRecipeName: 'RAW_PLANNING_DESCRIBE_RECIPE_SHOULD_NOT_LEAK',
      recipeStep: 'RAW_PLANNING_RECIPE_STEP_SHOULD_NOT_LEAK',
      operation: 'RAW_PLANNING_OPERATION_SHOULD_NOT_LEAK',
      permission: 'RAW_PLANNING_PERMISSION_SHOULD_NOT_LEAK',
      sideEffect: 'RAW_PLANNING_SIDE_EFFECT_SHOULD_NOT_LEAK',
    };
    const results: Record<string, Record<string, unknown>> = {
      route_intent: {
        route: 'debug',
        domain: 'desktop/mcp/logging',
        confidence: 'high',
        selectedModel: 'deterministic',
        reasonCodes: [raw.routeReason, 'keyword:debug'],
        authorizationUnchanged: true,
        prompt: raw.prompt,
      },
      recipe_list: {
        recipes: [
          { name: raw.recipeName, steps: [raw.recipeStep, 'git_context'], optional: false },
          { name: raw.optionalRecipeName, steps: ['debug_ui'], optional: true },
        ],
      },
      recipe_catalog: {
        recipes: [
          { name: raw.recipeName, steps: [raw.recipeStep, 'git_context'], optional: false },
        ],
      },
      recipe_describe: {
        name: raw.describeRecipeName,
        steps: [raw.recipeStep, 'git_context'],
        optional: false,
      },
      recipe_run: {
        route: 'review',
        operations: [raw.operation, 'git_context'],
        permissions: [raw.permission, 'git.read'],
        dryRun: true,
        sideEffectsStarted: false,
      },
      dry_run: {
        route: 'workspace',
        operations: [raw.operation],
        permissions: [raw.permission],
        sideEffects: {
          writes: [raw.sideEffect],
          shell: ['shell'],
          gitMutations: [],
          network: ['network'],
        },
        sideEffectsStarted: false,
      },
    };

    for (const [toolName, result] of Object.entries(results)) {
      recordPlanningOperationTrace({
        projection: traceProjection,
        toolName,
        traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
        callId: `call-${toolName}`,
        workspaceId: WORKSPACE_ID,
        goalId: 'goal-planning',
        executionGeneration: 3,
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 4,
        result,
      });
    }

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    const attributesFor = (toolName: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === `call-${toolName}`)?.attributes;
    for (const toolName of Object.keys(results)) {
      expect(attributesFor(toolName), toolName).toMatchObject({
        'planning.observation': 'tool_operation',
        'planning.tool': toolName,
        'planning.operation': toolName,
        'planning.outcome': 'ok',
        'planning.durationMs': 4,
      });
    }
    expect(attributesFor('route_intent')).toMatchObject({
      'planning.route': 'debug',
      'planning.domain': 'desktop/mcp/logging',
      'planning.confidence': 'high',
      'planning.selectedModel': 'deterministic',
      'planning.reasonCount': 2,
      'planning.policyUnchanged': true,
    });
    expect(attributesFor('recipe_list')).toMatchObject({
      'planning.recipeCount': 2,
      'planning.optionalRecipeCount': 1,
      'planning.recipeStepCount': 3,
    });
    expect(attributesFor('recipe_catalog')).toMatchObject({
      'planning.recipeCount': 1,
      'planning.optionalRecipeCount': 0,
      'planning.recipeStepCount': 2,
    });
    expect(attributesFor('recipe_describe')).toMatchObject({
      'planning.recipeStepCount': 2,
      'planning.recipeOptional': false,
    });
    expect(attributesFor('recipe_run')).toMatchObject({
      'planning.route': 'review',
      'planning.operationCount': 2,
      'planning.permissionCount': 2,
      'planning.dryRun': true,
      'planning.sideEffectsStarted': false,
    });
    expect(attributesFor('dry_run')).toMatchObject({
      'planning.route': 'workspace',
      'planning.operationCount': 1,
      'planning.permissionCount': 1,
      'planning.sideEffectsStarted': false,
      'planning.writeSideEffectCount': 1,
      'planning.shellSideEffectCount': 1,
      'planning.gitMutationSideEffectCount': 0,
      'planning.networkSideEffectCount': 1,
    });

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);
  });

  it('ignores malformed planning results, unrelated tools and projection failures', () => {
    const traceProjection = projection(32);
    const raw = {
      errorResult: 'RAW_PLANNING_ERROR_RESULT_SHOULD_NOT_LEAK',
      route: 'RAW_PLANNING_BAD_ROUTE_SHOULD_NOT_LEAK',
      domain: 'RAW_PLANNING_BAD_DOMAIN_SHOULD_NOT_LEAK',
      confidence: 'RAW_PLANNING_BAD_CONFIDENCE_SHOULD_NOT_LEAK',
      model: 'RAW_PLANNING_BAD_MODEL_SHOULD_NOT_LEAK',
      reasonCodes: 'RAW_PLANNING_BAD_REASONS_SHOULD_NOT_LEAK',
      recipes: 'RAW_PLANNING_BAD_RECIPES_SHOULD_NOT_LEAK',
      recipeStep: 'RAW_PLANNING_BAD_STEP_SHOULD_NOT_LEAK',
      operations: 'RAW_PLANNING_BAD_OPERATIONS_SHOULD_NOT_LEAK',
      permissions: 'RAW_PLANNING_BAD_PERMISSIONS_SHOULD_NOT_LEAK',
      sideEffects: 'RAW_PLANNING_BAD_SIDE_EFFECTS_SHOULD_NOT_LEAK',
    };

    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'route_intent',
      traceContext: { traceId: 'invalid' },
      callId: 'invalid-trace',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { route: 'debug' },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'cache_stats',
      traceContext: { traceId: TRACE_ID },
      callId: 'wrong-tool',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { hits: 1 },
    });
    expect(traceProjection.size).toBe(0);

    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'route_intent',
      traceContext: { traceId: TRACE_ID },
      callId: 'error-route',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: { prompt: raw.errorResult, route: 'debug' },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'route_intent',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-route',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        route: raw.route,
        domain: raw.domain,
        confidence: raw.confidence,
        selectedModel: raw.model,
        reasonCodes: raw.reasonCodes,
        authorizationUnchanged: 'yes',
      },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'recipe_list',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-recipes',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { recipes: raw.recipes },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'recipe_describe',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-describe',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { name: raw.recipeStep, steps: raw.recipeStep, optional: 'yes' },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'recipe_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-run',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        route: raw.route,
        operations: raw.operations,
        permissions: raw.permissions,
        dryRun: 'yes',
        sideEffectsStarted: 'no',
      },
    });
    recordPlanningOperationTrace({
      projection: traceProjection,
      toolName: 'dry_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'malformed-dry-run',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: {
        route: raw.route,
        operations: raw.operations,
        permissions: raw.permissions,
        sideEffects: raw.sideEffects,
        sideEffectsStarted: 'no',
      },
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(6);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('error-route')).toMatchObject({
      'planning.observation': 'tool_operation',
      'planning.tool': 'route_intent',
      'planning.outcome': 'error',
      'planning.resultCode': 'INVALID_INPUT',
      'planning.durationMs': 6,
    });
    const malformedRoute = attributesFor('malformed-route');
    expect(malformedRoute).toMatchObject({
      'planning.observation': 'tool_operation',
      'planning.tool': 'route_intent',
      'planning.operation': 'route_intent',
      'planning.outcome': 'ok',
      'planning.durationMs': 1,
    });
    expect(Object.keys(malformedRoute ?? {})).toHaveLength(5);
    const malformedRecipes = attributesFor('malformed-recipes');
    expect(Object.keys(malformedRecipes ?? {})).toHaveLength(5);
    expect(malformedRecipes).not.toHaveProperty('planning.recipeCount');
    const malformedDescribe = attributesFor('malformed-describe');
    expect(Object.keys(malformedDescribe ?? {})).toHaveLength(5);
    expect(malformedDescribe).not.toHaveProperty('planning.recipeStepCount');
    expect(malformedDescribe).not.toHaveProperty('planning.recipeOptional');
    const malformedRun = attributesFor('malformed-run');
    expect(Object.keys(malformedRun ?? {})).toHaveLength(5);
    expect(malformedRun).not.toHaveProperty('planning.route');
    const malformedDryRun = attributesFor('malformed-dry-run');
    expect(Object.keys(malformedDryRun ?? {})).toHaveLength(5);

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => recordPlanningOperationTrace({
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
      toolName: 'dry_run',
      traceContext: { traceId: TRACE_ID },
      callId: 'broken-projection',
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 1,
      result: { route: 'workspace', operations: [], permissions: [] },
    })).not.toThrow();
  });

  it('records bounded deterministic planning traces through the registry', async () => {
    const traceProjection = projection(128);
    const actor: FileActor = { clientId: 'planning-trace-test', clientName: 'planning-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const rawPrompt = 'debug the WSL task timeout and inspect live logs';

    for (const [tool, input] of [
      ['route_intent', { prompt: rawPrompt }],
      ['recipe_list', {}],
      ['recipe_catalog', {}],
      ['recipe_describe', { name: 'bugfix' }],
      ['recipe_run', { prompt: rawPrompt }],
      ['dry_run', { prompt: rawPrompt }],
    ] as const) {
      expect((await registry.invoke(tool, input, traceContext)).isError, tool).not.toBe(true);
    }

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['planning.observation'] === 'tool_operation');
    expect(entries).toHaveLength(6);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['planning.tool'] === tool)?.attributes;
    expect(attributesFor('route_intent')).toMatchObject({
      'planning.operation': 'route_intent',
      'planning.outcome': 'ok',
      'planning.route': 'debug',
      'planning.domain': 'desktop/mcp/logging',
      'planning.confidence': 'high',
      'planning.selectedModel': 'deterministic',
      'planning.policyUnchanged': true,
    });
    expect(attributesFor('recipe_list')).toMatchObject({
      'planning.recipeCount': 4,
      'planning.optionalRecipeCount': 1,
      'planning.recipeStepCount': 14,
    });
    expect(attributesFor('recipe_catalog')).toMatchObject({
      'planning.recipeCount': 4,
      'planning.optionalRecipeCount': 1,
      'planning.recipeStepCount': 14,
    });
    expect(attributesFor('recipe_describe')).toMatchObject({
      'planning.recipeStepCount': 4,
      'planning.recipeOptional': false,
    });
    expect(attributesFor('recipe_run')).toMatchObject({
      'planning.route': 'debug',
      'planning.operationCount': 4,
      'planning.permissionCount': 2,
      'planning.dryRun': true,
      'planning.sideEffectsStarted': false,
    });
    expect(attributesFor('dry_run')).toMatchObject({
      'planning.route': 'debug',
      'planning.operationCount': 4,
      'planning.permissionCount': 2,
      'planning.sideEffectsStarted': false,
      'planning.writeSideEffectCount': 0,
      'planning.shellSideEffectCount': 0,
      'planning.gitMutationSideEffectCount': 0,
      'planning.networkSideEffectCount': 0,
    });
    expect(JSON.stringify(entries)).not.toContain(rawPrompt);
    const extensionRecipeSpans = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['extensions.observation'] === 'tool_operation'
        && ['recipe_list', 'recipe_catalog', 'recipe_describe'].includes(String(entry.attributes?.['extensions.tool'])));
    expect(extensionRecipeSpans).toHaveLength(0);
  });
});

describe('permission policy tool traces (#136)', () => {
  it('records bounded permission traces and swallows leaks or malformed shapes', () => {
    const traceProjection = projection();
    const raw = {
      action: 'RAW_ACTION_SENTINEL',
      decision: 'RAW_DECISION_SENTINEL',
      class: 'RAW_CLASS_SENTINEL',
      profile: 'RAW_PROFILE_SENTINEL',
      authorizationMode: 'RAW_AUTH_MODE_SENTINEL',
      contextReads: 'RAW_CONTEXT_READS_SENTINEL',
      dangerousActions: 'RAW_DANGEROUS_ACTIONS_SENTINEL',
      approval: 'RAW_APPROVAL_SENTINEL',
      reason: 'RAW_REASON_SENTINEL',
    };
    const record = (overrides: Partial<Parameters<typeof recordPermissionOperationTrace>[0]>): void => {
      recordPermissionOperationTrace({
        projection: traceProjection,
        toolName: 'permission_check',
        traceContext: { traceId: TRACE_ID },
        callId: 'permission-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'check-standard',
      result: {
        action: raw.action,
        decision: 'allow',
        class: 'read-or-safe',
        contextAccess: 'unrestricted',
        authorizationMode: 'standard',
        bypassApplicationAuthorization: false,
        approval: 'single-use-receipt',
      },
    });
    record({
      callId: 'check-full-bypass',
      durationMs: 3,
      result: {
        action: raw.action,
        decision: 'allow',
        standardDecision: 'ask',
        class: 'dangerous',
        contextAccess: 'unrestricted',
        authorizationMode: 'full_bypass',
        bypassApplicationAuthorization: true,
      },
    });
    record({
      callId: 'profile-standard',
      toolName: 'permission_profile',
      result: {
        profile: 'full',
        authorizationMode: 'standard',
        contextReads: 'unrestricted-for-allowed-workspaces',
        dangerousActions: 'policy-gated',
        hardBlocksRemain: true,
      },
    });
    record({
      callId: 'profile-full-bypass',
      toolName: 'permission_profile',
      durationMs: 2,
      result: {
        profile: 'full',
        authorizationMode: 'full_bypass',
        contextReads: 'application-scope-bypassed',
        dangerousActions: 'application-approval-bypassed',
        hardBlocksRemain: false,
        operatingSystemAndRemotePolicyRemain: true,
      },
    });
    record({
      callId: 'check-malformed',
      result: {
        action: raw.action,
        decision: raw.decision,
        standardDecision: raw.decision,
        class: raw.class,
        profile: raw.profile,
        authorizationMode: raw.authorizationMode,
        contextAccess: raw.contextReads,
        contextReads: raw.contextReads,
        dangerousActions: raw.dangerousActions,
        approval: raw.approval,
        bypassApplicationAuthorization: 'yes',
        hardBlocksRemain: 'no',
        operatingSystemAndRemotePolicyRemain: 'yes',
        reason: raw.reason,
      },
    });
    record({
      callId: 'profile-malformed',
      toolName: 'permission_profile',
      result: {
        profile: raw.profile,
        authorizationMode: raw.authorizationMode,
        contextReads: raw.contextReads,
        dangerousActions: raw.dangerousActions,
        hardBlocksRemain: 'yes',
        operatingSystemAndRemotePolicyRemain: 'yes',
      },
    });
    record({
      callId: 'check-error',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 4,
      result: { decision: 'allow', action: raw.action, reason: raw.reason },
    });
    record({ callId: 'unrelated-tool', toolName: 'route_intent', result: { decision: 'allow' } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(7);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('check-standard')).toMatchObject({
      'permission.observation': 'tool_operation',
      'permission.tool': 'permission_check',
      'permission.operation': 'permission_check',
      'permission.outcome': 'ok',
      'permission.decision': 'allow',
      'permission.actionClass': 'read-or-safe',
      'permission.contextAccess': 'unrestricted',
      'permission.mode': 'standard',
      'permission.applicationBypass': false,
      'permission.approval': 'single-use-receipt',
    });
    expect(attributesFor('check-standard')).not.toHaveProperty('permission.standardDecision');
    expect(attributesFor('check-full-bypass')).toMatchObject({
      'permission.durationMs': 3,
      'permission.decision': 'allow',
      'permission.standardDecision': 'ask',
      'permission.actionClass': 'dangerous',
      'permission.mode': 'full_bypass',
      'permission.applicationBypass': true,
    });
    expect(attributesFor('profile-standard')).toMatchObject({
      'permission.tool': 'permission_profile',
      'permission.operation': 'permission_profile',
      'permission.profile': 'full',
      'permission.mode': 'standard',
      'permission.contextReads': 'unrestricted-for-allowed-workspaces',
      'permission.dangerousActions': 'policy-gated',
      'permission.hardBlocksRemain': true,
    });
    expect(attributesFor('profile-standard')).not.toHaveProperty('permission.operatingSystemAndRemotePolicyRemain');
    expect(attributesFor('profile-full-bypass')).toMatchObject({
      'permission.profile': 'full',
      'permission.mode': 'full_bypass',
      'permission.contextReads': 'application-scope-bypassed',
      'permission.dangerousActions': 'application-approval-bypassed',
      'permission.hardBlocksRemain': false,
      'permission.operatingSystemAndRemotePolicyRemain': true,
    });
    const malformedCheck = attributesFor('check-malformed');
    expect(malformedCheck).toMatchObject({
      'permission.observation': 'tool_operation',
      'permission.tool': 'permission_check',
      'permission.operation': 'permission_check',
      'permission.outcome': 'ok',
    });
    expect(Object.keys(malformedCheck ?? {})).toHaveLength(5);
    const malformedProfile = attributesFor('profile-malformed');
    expect(Object.keys(malformedProfile ?? {})).toHaveLength(5);
    expect(attributesFor('check-error')).toMatchObject({
      'permission.outcome': 'error',
      'permission.resultCode': 'INVALID_INPUT',
      'permission.durationMs': 4,
    });
    expect(attributesFor('check-error')).not.toHaveProperty('permission.decision');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded permission tool traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'permission-trace-test', clientName: 'permission-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const rawAction = 'filesystem.read';
    const check = await registry.invoke('permission_check', { action: rawAction }, traceContext);
    const profile = await registry.invoke('permission_profile', {}, traceContext);
    expect(check.isError).not.toBe(true);
    expect(profile.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['permission.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['permission.tool'] === tool)?.attributes;
    expect(attributesFor('permission_check')).toMatchObject({
      'permission.operation': 'permission_check',
      'permission.outcome': 'ok',
      'permission.decision': 'allow',
      'permission.standardDecision': 'allow',
      'permission.actionClass': 'read-or-safe',
      'permission.contextAccess': 'unrestricted',
      'permission.mode': 'full_bypass',
      'permission.applicationBypass': true,
    });
    expect(attributesFor('permission_profile')).toMatchObject({
      'permission.operation': 'permission_profile',
      'permission.outcome': 'ok',
      'permission.profile': 'full',
      'permission.mode': 'full_bypass',
      'permission.contextReads': 'application-scope-bypassed',
      'permission.dangerousActions': 'application-approval-bypassed',
      'permission.hardBlocksRemain': false,
      'permission.operatingSystemAndRemotePolicyRemain': true,
    });
    expect(JSON.stringify(entries)).not.toContain(rawAction);
  });
});

describe('Git worktree tool trace observations (#136)', () => {
  it('records bounded worktree traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_WORKTREE_WORKSPACE_SHOULD_NOT_LEAK',
      worktreePath: 'RAW_WORKTREE_PATH_SHOULD_NOT_LEAK',
      ref: 'RAW_WORKTREE_REF_SHOULD_NOT_LEAK',
      owner: 'RAW_WORKTREE_OWNER_SHOULD_NOT_LEAK',
      ownerSessionId: 'RAW_WORKTREE_SESSION_SHOULD_NOT_LEAK',
      reason: 'RAW_WORKTREE_REASON_SHOULD_NOT_LEAK',
      output: 'RAW_WORKTREE_OUTPUT_SHOULD_NOT_LEAK',
      error: 'RAW_WORKTREE_ERROR_SHOULD_NOT_LEAK',
      policyField: 'RAW_WORKTREE_POLICY_SHOULD_NOT_LEAK',
      blocker: 'RAW_WORKTREE_BLOCKER_SHOULD_NOT_LEAK',
      blockerDetail: 'RAW_WORKTREE_BLOCKER_DETAIL_SHOULD_NOT_LEAK',
      uncertainty: 'RAW_WORKTREE_UNCERTAINTY_SHOULD_NOT_LEAK',
      reference: 'RAW_WORKTREE_REFERENCE_SHOULD_NOT_LEAK',
    };
    const pendingPolicy = {
      policyVersion: 1,
      disposition: 'adopt',
      status: 'pending_bootstrap',
      installMode: 'frozen',
      lastBootstrapResult: 'pending',
      migrationPhase: 'migration_pending',
      blockingReasons: [],
      integration: 'dependency_resource_manager_v1',
    };
    const readyPolicy = {
      disposition: 'adopt',
      status: 'ready',
      installMode: 'mutable',
      lastBootstrapResult: 'installed',
      strategyId: raw.policyField,
      ecosystem: raw.policyField,
      packageManager: raw.policyField,
      migrationPhase: 'migrated',
      runtimeView: 'global_virtual_store',
      linkMode: 'symlink',
      integration: 'dependency_resource_manager_v1',
      blockingReasons: [raw.reason],
    };
    const record = (overrides: Partial<Parameters<typeof recordWorktreeOperationTrace>[0]>): void => {
      recordWorktreeOperationTrace({
        projection: traceProjection,
        toolName: 'git_worktree_spawn',
        traceContext: { traceId: TRACE_ID },
        callId: 'worktree-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'spawn-dry-run',
      result: {
        tool: 'git_worktree_spawn',
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        ref: raw.ref,
        owner: raw.owner,
        ownerSessionId: raw.ownerSessionId,
        collisionPolicy: 'one-owner-per-worktree-path',
        mutationPolicy: 'explicit-confirmation-and-dry-run',
        dependencyPolicy: pendingPolicy,
        bootstrapDependencies: true,
        dependencyEmergencyOverride: false,
        sideEffectsStarted: false,
        dryRun: true,
      },
    });
    record({
      callId: 'spawn-completed',
      durationMs: 7,
      result: {
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        ref: raw.ref,
        dependencyPolicy: readyPolicy,
        bootstrapDependencies: true,
        dependencyEmergencyOverride: true,
        sideEffectsStarted: true,
        dryRun: false,
        status: 'completed',
        ownershipLedger: true,
        result: { exitCode: 0, stdout: raw.output, stderr: raw.error },
      },
    });
    record({
      callId: 'spawn-optional',
      result: {
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        dependencyPolicy: pendingPolicy,
        dryRun: false,
        status: 'optional',
        available: false,
        reason: raw.reason,
      },
    });
    record({
      callId: 'remove-dry-run',
      toolName: 'git_worktree_remove',
      result: {
        tool: 'git_worktree_remove',
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        owner: raw.owner,
        dependencyPolicy: readyPolicy,
        cleanupBlocker: { blocked: false, reason: null, references: [], uncertainties: [] },
        worktreeSafety: { status: 'clean', blockers: [], blockerDetails: [], pathMissing: false },
        dryRun: true,
      },
    });
    record({
      callId: 'remove-completed',
      toolName: 'git_worktree_remove',
      durationMs: 9,
      result: {
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        dependencyPolicy: readyPolicy,
        worktreeSafety: { status: 'clean', blockers: [], blockerDetails: [], pathMissing: false },
        cleanupBlocker: {
          blocked: false,
          reason: null,
          references: [raw.reference],
          uncertainties: [raw.uncertainty],
        },
        dryRun: false,
        sideEffectsStarted: true,
        status: 'completed',
        result: { exitCode: 0, stdout: raw.output, stderr: raw.error },
      },
    });
    record({
      callId: 'remove-already-absent',
      toolName: 'git_worktree_remove',
      result: {
        dependencyPolicy: readyPolicy,
        worktreeSafety: { status: 'clean', blockers: [], blockerDetails: [], pathMissing: true },
        cleanupBlocker: { blocked: false, reason: null, references: [], uncertainties: [] },
        dryRun: false,
        sideEffectsStarted: true,
        status: 'already_absent',
      },
    });
    record({
      callId: 'spawn-malformed',
      result: {
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        dryRun: 'yes',
        sideEffectsStarted: 'yes',
        ownershipLedger: 'yes',
        bootstrapDependencies: 'yes',
        dependencyEmergencyOverride: 'yes',
        available: 'yes',
        status: raw.reason,
        reason: raw.reason,
        dependencyPolicy: {
          status: raw.reason,
          installMode: raw.reason,
          lastBootstrapResult: raw.reason,
          disposition: raw.reason,
          migrationPhase: raw.reason,
          runtimeView: raw.reason,
          linkMode: raw.reason,
          integration: raw.reason,
          emergencyOverride: 'yes',
          blockingReasons: raw.reason,
        },
        worktreeSafety: {
          status: raw.reason,
          pathMissing: 'yes',
          blockers: raw.blocker,
          blockerDetails: raw.blockerDetail,
        },
        cleanupBlocker: {
          blocked: 'yes',
          reason: raw.reason,
          references: raw.reference,
          uncertainties: raw.uncertainty,
        },
        result: { exitCode: raw.output, stdout: raw.output },
      },
    });
    record({
      callId: 'remove-malformed',
      toolName: 'git_worktree_remove',
      result: {
        status: raw.reason,
        dryRun: 'yes',
        dependencyPolicy: {
          status: raw.reason,
          installMode: raw.reason,
          blockingReasons: raw.reason,
        },
        worktreeSafety: { status: raw.reason, blockers: raw.blocker, pathMissing: 'yes' },
        cleanupBlocker: { blocked: 'yes', reason: raw.reason, references: raw.reference },
        result: { exitCode: raw.output },
      },
    });
    record({
      callId: 'remove-error',
      toolName: 'git_worktree_remove',
      isError: true,
      resultCode: 'PROCESS_NOT_FOUND',
      durationMs: 5,
      result: {
        workspaceId: raw.workspaceId,
        worktreePath: raw.worktreePath,
        status: 'completed',
        dryRun: false,
        reason: raw.reason,
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'git_status', result: { status: 'completed' } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(9);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('spawn-dry-run')).toMatchObject({
      'worktree.observation': 'tool_operation',
      'worktree.tool': 'git_worktree_spawn',
      'worktree.operation': 'git_worktree_spawn',
      'worktree.outcome': 'ok',
      'worktree.dryRun': true,
      'worktree.bootstrapDependencies': true,
      'worktree.dependencyEmergencyOverride': false,
      'worktree.sideEffectsStarted': false,
      'worktree.dependencyPolicyStatus': 'pending_bootstrap',
      'worktree.installMode': 'frozen',
      'worktree.lastBootstrapResult': 'pending',
      'worktree.dependencyDisposition': 'adopt',
      'worktree.migrationPhase': 'migration_pending',
      'worktree.dependencyIntegration': 'dependency_resource_manager_v1',
      'worktree.blockingReasonCount': 0,
    });
    expect(attributesFor('spawn-dry-run')).not.toHaveProperty('worktree.status');
    expect(attributesFor('spawn-completed')).toMatchObject({
      'worktree.durationMs': 7,
      'worktree.dryRun': false,
      'worktree.sideEffectsStarted': true,
      'worktree.ownershipLedger': true,
      'worktree.dependencyEmergencyOverride': true,
      'worktree.status': 'completed',
      'worktree.commandExitCode': 0,
      'worktree.dependencyPolicyStatus': 'ready',
      'worktree.installMode': 'mutable',
      'worktree.lastBootstrapResult': 'installed',
      'worktree.migrationPhase': 'migrated',
      'worktree.runtimeView': 'global_virtual_store',
      'worktree.linkMode': 'symlink',
      'worktree.blockingReasonCount': 1,
    });
    expect(attributesFor('spawn-optional')).toMatchObject({
      'worktree.status': 'optional',
      'worktree.available': false,
      'worktree.dryRun': false,
    });
    expect(attributesFor('remove-dry-run')).toMatchObject({
      'worktree.tool': 'git_worktree_remove',
      'worktree.operation': 'git_worktree_remove',
      'worktree.outcome': 'ok',
      'worktree.dryRun': true,
      'worktree.cleanupBlocked': false,
      'worktree.cleanupReferenceCount': 0,
      'worktree.cleanupUncertaintyCount': 0,
      'worktree.safetyStatus': 'clean',
      'worktree.pathMissing': false,
      'worktree.blockerCount': 0,
      'worktree.blockerDetailCount': 0,
    });
    expect(attributesFor('remove-dry-run')).not.toHaveProperty('worktree.cleanupReason');
    expect(attributesFor('remove-completed')).toMatchObject({
      'worktree.durationMs': 9,
      'worktree.dryRun': false,
      'worktree.sideEffectsStarted': true,
      'worktree.status': 'completed',
      'worktree.commandExitCode': 0,
      'worktree.cleanupBlocked': false,
      'worktree.cleanupReferenceCount': 1,
      'worktree.cleanupUncertaintyCount': 1,
    });
    expect(attributesFor('remove-already-absent')).toMatchObject({
      'worktree.status': 'already_absent',
      'worktree.pathMissing': true,
      'worktree.safetyStatus': 'clean',
    });
    const malformedSpawn = attributesFor('spawn-malformed');
    expect(malformedSpawn).toMatchObject({
      'worktree.observation': 'tool_operation',
      'worktree.tool': 'git_worktree_spawn',
      'worktree.operation': 'git_worktree_spawn',
      'worktree.outcome': 'ok',
    });
    expect(Object.keys(malformedSpawn ?? {})).toHaveLength(5);
    const malformedRemove = attributesFor('remove-malformed');
    expect(Object.keys(malformedRemove ?? {})).toHaveLength(5);
    expect(attributesFor('remove-error')).toMatchObject({
      'worktree.tool': 'git_worktree_remove',
      'worktree.outcome': 'error',
      'worktree.resultCode': 'PROCESS_NOT_FOUND',
      'worktree.durationMs': 5,
    });
    expect(attributesFor('remove-error')).not.toHaveProperty('worktree.status');
    expect(attributesFor('remove-error')).not.toHaveProperty('worktree.dryRun');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded worktree tool traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'worktree-trace-test', clientName: 'worktree-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const rawPath = '.worktrees/RAW_WORKTREE_PATH_SHOULD_NOT_LEAK';
    const rawRef = 'RAW_WORKTREE_REF_SHOULD_NOT_LEAK';
    const spawn = await registry.invoke('git_worktree_spawn', {
      workspaceId: WORKSPACE_ID,
      worktreePath: rawPath,
      ref: rawRef,
      dryRun: true,
    }, traceContext);
    const remove = await registry.invoke('git_worktree_remove', {
      workspaceId: WORKSPACE_ID,
      worktreePath: rawPath,
      dryRun: true,
    }, traceContext);
    expect(spawn.isError).not.toBe(true);
    expect(remove.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['worktree.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['worktree.tool'] === tool)?.attributes;
    expect(attributesFor('git_worktree_spawn')).toMatchObject({
      'worktree.operation': 'git_worktree_spawn',
      'worktree.outcome': 'ok',
      'worktree.dryRun': true,
      'worktree.bootstrapDependencies': true,
      'worktree.sideEffectsStarted': false,
      'worktree.dependencyPolicyStatus': 'pending_bootstrap',
      'worktree.installMode': 'frozen',
      'worktree.lastBootstrapResult': 'pending',
      'worktree.dependencyDisposition': 'adopt',
      'worktree.migrationPhase': 'migration_pending',
      'worktree.dependencyIntegration': 'dependency_resource_manager_v1',
      'worktree.blockingReasonCount': 0,
    });
    expect(attributesFor('git_worktree_remove')).toMatchObject({
      'worktree.operation': 'git_worktree_remove',
      'worktree.outcome': 'error',
      'worktree.resultCode': 'PROCESS_NOT_FOUND',
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(rawPath);
    expect(serialized).not.toContain(rawRef);
  });
});

describe('compound context tool trace observations (#136)', () => {
  it('records bounded compound context traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      query: 'RAW_COMPOUND_QUERY_SHOULD_NOT_LEAK',
      prompt: 'RAW_COMPOUND_PROMPT_SHOULD_NOT_LEAK',
      filePath: 'RAW_COMPOUND_FILE_PATH_SHOULD_NOT_LEAK',
      symbol: 'RAW_COMPOUND_SYMBOL_SHOULD_NOT_LEAK',
      snippet: 'RAW_COMPOUND_SNIPPET_SHOULD_NOT_LEAK',
      gitPath: 'RAW_COMPOUND_GIT_PATH_SHOULD_NOT_LEAK',
      requirement: 'RAW_COMPOUND_REQUIREMENT_SHOULD_NOT_LEAK',
      internalOperation: 'RAW_COMPOUND_INTERNAL_OPERATION_SHOULD_NOT_LEAK',
      status: 'RAW_COMPOUND_STATUS_SHOULD_NOT_LEAK',
      number: 'RAW_COMPOUND_NUMBER_SHOULD_NOT_LEAK',
      economy: 'RAW_COMPOUND_ECONOMY_FIELD_SHOULD_NOT_LEAK',
    };
    const tools = [
      'dev_context',
      'debug_context',
      'review_context',
      'change_context',
      'symbol_context',
      'test_context',
      'git_context',
      'frontend_context',
      'backend_context',
      'handoff_context',
    ] as const;
    const record = (overrides: Partial<Parameters<typeof recordCompoundContextOperationTrace>[0]>): void => {
      recordCompoundContextOperationTrace({
        projection: traceProjection,
        toolName: 'dev_context',
        traceContext: { traceId: TRACE_ID },
        callId: 'compound-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    for (const toolName of tools) {
      record({
        callId: `success-${toolName}`,
        toolName,
        durationMs: 2,
        result: {
          tool: toolName,
          query: raw.query,
          prompt: raw.prompt,
          context: {
            files: [{ path: raw.filePath, snippets: [{ text: raw.snippet }] }],
            symbols: [raw.symbol],
            matches: [{ path: raw.filePath, text: raw.snippet }],
            scannedFiles: 5,
            matchedFiles: 3,
            totalMatches: 4,
            hasMore: true,
            economy: {
              requests: 2,
              filesDiscovered: 9,
              filesDelivered: 2,
              generatedFilesSkipped: 1,
              binaryFilesSkipped: 0,
              rawField: raw.economy,
            },
          },
          git: {
            entries: [
              { path: raw.gitPath, kind: 'modified' },
              { path: raw.gitPath, kind: 'untracked' },
            ],
          },
          internalOperations: [raw.internalOperation, 'git status'],
          rawToolsRemainAvailable: true,
        },
      });
    }
    record({
      callId: 'unavailable-dev-context',
      result: {
        tool: 'dev_context',
        status: 'needs_setup',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement, raw.requirement],
        query: raw.query,
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: 'yes',
        ready: 'yes',
        executed: 'yes',
        requirements: raw.requirement,
        internalOperations: raw.internalOperation,
        rawToolsRemainAvailable: 'yes',
        context: {
          files: raw.filePath,
          symbols: raw.symbol,
          matches: raw.snippet,
          scannedFiles: raw.number,
          matchedFiles: -1,
          totalMatches: 1.5,
          hasMore: 'yes',
          economy: {
            requests: raw.number,
            filesDiscovered: raw.number,
            filesDelivered: raw.status,
            generatedFilesSkipped: -1,
            binaryFilesSkipped: raw.number,
          },
        },
        git: { entries: raw.gitPath },
      },
    });
    record({
      callId: 'error',
      toolName: 'review_context',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: {
        tool: 'review_context',
        query: raw.query,
        context: { files: [{ path: raw.filePath }], scannedFiles: 9 },
        git: { entries: [{ path: raw.gitPath }] },
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { context: {} } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(13);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const toolName of tools) {
      expect(attributesFor(`success-${toolName}`)).toMatchObject({
        'compound.observation': 'tool_operation',
        'compound.tool': toolName,
        'compound.operation': toolName,
        'compound.outcome': 'ok',
        'compound.durationMs': 2,
        'compound.contextFileCount': 1,
        'compound.contextSymbolCount': 1,
        'compound.contextMatchCount': 1,
        'compound.contextScannedFiles': 5,
        'compound.contextMatchedFiles': 3,
        'compound.contextTotalMatches': 4,
        'compound.contextHasMore': true,
        'compound.contextEconomyPresent': true,
        'compound.contextEconomyRequests': 2,
        'compound.contextEconomyFilesDiscovered': 9,
        'compound.contextEconomyFilesDelivered': 2,
        'compound.contextEconomyGeneratedFilesSkipped': 1,
        'compound.contextEconomyBinaryFilesSkipped': 0,
        'compound.gitEntryCount': 2,
        'compound.gitDirty': true,
        'compound.internalOperationCount': 2,
        'compound.rawToolsRemainAvailable': true,
      });
    }
    expect(attributesFor('unavailable-dev-context')).toMatchObject({
      'compound.operation': 'dev_context',
      'compound.status': 'needs_setup',
      'compound.available': false,
      'compound.ready': false,
      'compound.executed': false,
      'compound.requirementCount': 2,
    });
    expect(attributesFor('unavailable-dev-context')).not.toHaveProperty('compound.contextFileCount');
    expect(attributesFor('unavailable-dev-context')).not.toHaveProperty('compound.gitEntryCount');
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'compound.observation': 'tool_operation',
      'compound.tool': 'dev_context',
      'compound.operation': 'dev_context',
      'compound.outcome': 'ok',
      'compound.contextEconomyPresent': true,
    });
    expect(Object.keys(malformed ?? {})).toHaveLength(6);
    expect(attributesFor('error')).toMatchObject({
      'compound.tool': 'review_context',
      'compound.outcome': 'error',
      'compound.resultCode': 'INVALID_INPUT',
      'compound.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('compound.contextFileCount');
    expect(attributesFor('error')).not.toHaveProperty('compound.gitEntryCount');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded compound context traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'compound-trace-test', clientName: 'compound-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const rawQuery = 'RAW_COMPOUND_REGISTRY_QUERY_SHOULD_NOT_LEAK';
    const unavailable = await registry.invoke('dev_context', { query: rawQuery }, traceContext);
    const success = await registry.invoke('git_context', {
      workspaceId: WORKSPACE_ID,
      query: rawQuery,
      limit: 2,
    }, traceContext);
    expect(unavailable.isError).not.toBe(true);
    expect(success.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['compound.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['compound.tool'] === tool)?.attributes;
    expect(attributesFor('dev_context')).toMatchObject({
      'compound.operation': 'dev_context',
      'compound.outcome': 'ok',
      'compound.status': 'needs_setup',
      'compound.available': false,
      'compound.ready': false,
      'compound.executed': false,
      'compound.requirementCount': 1,
    });
    expect(attributesFor('git_context')).toMatchObject({
      'compound.operation': 'git_context',
      'compound.outcome': 'ok',
      'compound.contextEconomyPresent': true,
      'compound.gitEntryCount': 0,
      'compound.gitDirty': false,
      'compound.internalOperationCount': 4,
      'compound.rawToolsRemainAvailable': true,
    });
    expect(JSON.stringify(entries)).not.toContain(rawQuery);
  });
});

describe('code navigation tool trace observations (#136)', () => {
  it('records bounded code navigation traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      query: 'RAW_NAVIGATION_QUERY_SHOULD_NOT_LEAK',
      path: 'RAW_NAVIGATION_PATH_SHOULD_NOT_LEAK',
      symbol: 'RAW_NAVIGATION_SYMBOL_SHOULD_NOT_LEAK',
      functionName: 'RAW_NAVIGATION_FUNCTION_SHOULD_NOT_LEAK',
      className: 'RAW_NAVIGATION_CLASS_SHOULD_NOT_LEAK',
      interfaceName: 'RAW_NAVIGATION_INTERFACE_SHOULD_NOT_LEAK',
      importName: 'RAW_NAVIGATION_IMPORT_SHOULD_NOT_LEAK',
      exportName: 'RAW_NAVIGATION_EXPORT_SHOULD_NOT_LEAK',
      requirement: 'RAW_NAVIGATION_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_NAVIGATION_STATUS_SHOULD_NOT_LEAK',
      number: 'RAW_NAVIGATION_NUMBER_SHOULD_NOT_LEAK',
      bool: 'RAW_NAVIGATION_BOOL_SHOULD_NOT_LEAK',
      match: 'RAW_NAVIGATION_MATCH_SHOULD_NOT_LEAK',
    };
    const tools = [
      'symbol_search',
      'find_definition',
      'find_references',
      'find_implementations',
      'call_hierarchy',
      'import_graph',
      'dependency_graph',
      'module_graph',
      'type_search',
      'trace_symbol',
      'changed_symbols',
    ] as const;
    const record = (overrides: Partial<Parameters<typeof recordCodeNavigationOperationTrace>[0]>): void => {
      recordCodeNavigationOperationTrace({
        projection: traceProjection,
        toolName: 'symbol_search',
        traceContext: { traceId: TRACE_ID },
        callId: 'navigation-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    for (const toolName of tools) {
      record({
        callId: `success-${toolName}`,
        toolName,
        durationMs: 2,
        result: {
          tool: toolName,
          query: raw.query,
          indexed: true,
          lowerRankedResultsRemainAvailable: true,
          matches: [
            {
              path: raw.path,
              symbols: [raw.symbol],
              functions: [raw.functionName],
              classes: [raw.className],
              interfaces: [raw.interfaceName],
              imports: [raw.importName],
              exports: [raw.exportName],
              isTest: false,
            },
            {
              path: raw.match,
              symbols: [raw.symbol],
              functions: [],
              classes: [],
              interfaces: [],
              imports: [],
              exports: [],
              isTest: true,
            },
          ],
        },
      });
    }
    record({
      callId: 'unavailable-call-hierarchy',
      toolName: 'call_hierarchy',
      result: {
        tool: 'call_hierarchy',
        status: 'needs_setup',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement, raw.requirement],
        query: raw.query,
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: raw.bool,
        ready: raw.bool,
        executed: raw.bool,
        requirements: raw.requirement,
        indexed: raw.bool,
        matches: raw.match,
        lowerRankedResultsRemainAvailable: raw.bool,
      },
    });
    record({
      callId: 'error',
      toolName: 'find_definition',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: {
        tool: 'find_definition',
        query: raw.query,
        indexed: true,
        matches: [{ path: raw.path, symbols: [raw.symbol] }],
        lowerRankedResultsRemainAvailable: true,
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { matches: [] } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(14);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const toolName of tools) {
      expect(attributesFor(`success-${toolName}`)).toMatchObject({
        'codeNavigation.observation': 'tool_operation',
        'codeNavigation.tool': toolName,
        'codeNavigation.operation': toolName,
        'codeNavigation.outcome': 'ok',
        'codeNavigation.durationMs': 2,
        'codeNavigation.indexed': true,
        'codeNavigation.matchCount': 2,
        'codeNavigation.lowerRankedResultsRemainAvailable': true,
      });
    }
    expect(attributesFor('unavailable-call-hierarchy')).toMatchObject({
      'codeNavigation.operation': 'call_hierarchy',
      'codeNavigation.status': 'needs_setup',
      'codeNavigation.available': false,
      'codeNavigation.ready': false,
      'codeNavigation.executed': false,
      'codeNavigation.requirementCount': 2,
    });
    expect(attributesFor('unavailable-call-hierarchy')).not.toHaveProperty('codeNavigation.matchCount');
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'codeNavigation.observation': 'tool_operation',
      'codeNavigation.tool': 'symbol_search',
      'codeNavigation.operation': 'symbol_search',
      'codeNavigation.outcome': 'ok',
    });
    expect(Object.keys(malformed ?? {})).toHaveLength(5);
    expect(attributesFor('error')).toMatchObject({
      'codeNavigation.tool': 'find_definition',
      'codeNavigation.outcome': 'error',
      'codeNavigation.resultCode': 'INVALID_INPUT',
      'codeNavigation.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('codeNavigation.matchCount');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded code navigation traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'navigation-trace-test', clientName: 'navigation-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const unavailable = await registry.invoke('call_hierarchy', {}, traceContext);
    const success = await registry.invoke('symbol_search', {
      workspaceId: WORKSPACE_ID,
      query: 'smoke',
    }, traceContext);
    expect(unavailable.isError).not.toBe(true);
    expect(success.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['codeNavigation.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['codeNavigation.tool'] === tool)?.attributes;
    expect(attributesFor('call_hierarchy')).toMatchObject({
      'codeNavigation.operation': 'call_hierarchy',
      'codeNavigation.outcome': 'ok',
      'codeNavigation.status': 'needs_setup',
      'codeNavigation.available': false,
      'codeNavigation.ready': false,
      'codeNavigation.executed': false,
      'codeNavigation.requirementCount': 1,
    });
    expect(attributesFor('symbol_search')).toMatchObject({
      'codeNavigation.operation': 'symbol_search',
      'codeNavigation.outcome': 'ok',
      'codeNavigation.indexed': true,
      'codeNavigation.matchCount': 1,
      'codeNavigation.lowerRankedResultsRemainAvailable': true,
    });
  });
});

describe('repository context tool trace observations (#136)', () => {
  it('records bounded repository context traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      query: 'RAW_REPOSITORY_QUERY_SHOULD_NOT_LEAK',
      workspaceId: 'RAW_REPOSITORY_WORKSPACE_SHOULD_NOT_LEAK',
      path: 'RAW_REPOSITORY_PATH_SHOULD_NOT_LEAK',
      symbol: 'RAW_REPOSITORY_SYMBOL_SHOULD_NOT_LEAK',
      requirement: 'RAW_REPOSITORY_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_REPOSITORY_STATUS_SHOULD_NOT_LEAK',
      boolean: 'RAW_REPOSITORY_BOOLEAN_SHOULD_NOT_LEAK',
      number: 'RAW_REPOSITORY_NUMBER_SHOULD_NOT_LEAK',
      signalName: 'RAW_REPOSITORY_SIGNAL_SHOULD_NOT_LEAK',
    };
    const tools = ['repo_map', 'context_expand', 'dependency_context', 'context_ranking'] as const;
    const record = (overrides: Partial<Parameters<typeof recordRepositoryContextOperationTrace>[0]>): void => {
      recordRepositoryContextOperationTrace({
        projection: traceProjection,
        toolName: 'repo_map',
        traceContext: { traceId: TRACE_ID },
        callId: 'repository-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    for (const toolName of tools) {
      record({
        callId: `success-${toolName}`,
        toolName,
        durationMs: 2,
        result: {
          tool: toolName,
          workspaceId: raw.workspaceId,
          query: raw.query,
          indexed: true,
          traversable: true,
          optional: true,
          continuationAvailable: false,
          entries: [
            { path: raw.path, kind: 'file', symbols: [raw.symbol], isTest: false },
            { path: raw.path, kind: 'file', symbols: [raw.symbol], isTest: true },
          ],
          references: [{ path: raw.path, matches: [raw.symbol] }],
          signals: {
            [raw.signalName]: 100,
            exactFilename: 80,
            recentChange: 60,
          },
          lowerRankedResultsRemainAvailable: true,
        },
      });
    }
    record({
      callId: 'unavailable-dependency-context',
      toolName: 'dependency_context',
      result: {
        tool: 'dependency_context',
        status: 'needs_setup',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement],
        query: raw.query,
        workspaceId: raw.workspaceId,
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: raw.boolean,
        ready: raw.boolean,
        executed: raw.boolean,
        requirements: raw.requirement,
        indexed: raw.boolean,
        traversable: raw.boolean,
        entries: raw.path,
        references: raw.symbol,
        optional: raw.boolean,
        continuationAvailable: raw.boolean,
        signals: raw.number,
        lowerRankedResultsRemainAvailable: raw.boolean,
      },
    });
    record({
      callId: 'error',
      toolName: 'repo_map',
      isError: true,
      resultCode: 'WORKSPACE_ERROR',
      durationMs: 6,
      result: {
        tool: 'repo_map',
        workspaceId: raw.workspaceId,
        indexed: true,
        entries: [{ path: raw.path }],
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { entries: [] } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(7);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const toolName of tools) {
      expect(attributesFor(`success-${toolName}`)).toMatchObject({
        'repositoryContext.observation': 'tool_operation',
        'repositoryContext.tool': toolName,
        'repositoryContext.operation': toolName,
        'repositoryContext.outcome': 'ok',
        'repositoryContext.durationMs': 2,
        'repositoryContext.indexed': true,
        'repositoryContext.traversable': true,
        'repositoryContext.entryCount': 2,
        'repositoryContext.referenceCount': 1,
        'repositoryContext.optional': true,
        'repositoryContext.continuationAvailable': false,
        'repositoryContext.signalCount': 3,
        'repositoryContext.lowerRankedResultsRemainAvailable': true,
      });
    }
    expect(attributesFor('unavailable-dependency-context')).toMatchObject({
      'repositoryContext.operation': 'dependency_context',
      'repositoryContext.status': 'needs_setup',
      'repositoryContext.available': false,
      'repositoryContext.ready': false,
      'repositoryContext.executed': false,
      'repositoryContext.requirementCount': 1,
    });
    expect(attributesFor('unavailable-dependency-context')).not.toHaveProperty('repositoryContext.entryCount');
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'repositoryContext.observation': 'tool_operation',
      'repositoryContext.tool': 'repo_map',
      'repositoryContext.operation': 'repo_map',
      'repositoryContext.outcome': 'ok',
    });
    expect(Object.keys(malformed ?? {})).toHaveLength(5);
    expect(attributesFor('error')).toMatchObject({
      'repositoryContext.tool': 'repo_map',
      'repositoryContext.outcome': 'error',
      'repositoryContext.resultCode': 'WORKSPACE_ERROR',
      'repositoryContext.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('repositoryContext.entryCount');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded repository context traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'repository-trace-test', clientName: 'repository-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const unavailable = await registry.invoke('dependency_context', {}, traceContext);
    const mapped = await registry.invoke('repo_map', { workspaceId: WORKSPACE_ID }, traceContext);
    const expanded = await registry.invoke('context_expand', { workspaceId: WORKSPACE_ID, path: 'smoke' }, traceContext);
    const ranked = await registry.invoke('context_ranking', {}, traceContext);
    expect(unavailable.isError).not.toBe(true);
    expect(mapped.isError).not.toBe(true);
    expect(expanded.isError).not.toBe(true);
    expect(ranked.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['repositoryContext.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['repositoryContext.tool'] === tool)?.attributes;
    expect(attributesFor('dependency_context')).toMatchObject({
      'repositoryContext.operation': 'dependency_context',
      'repositoryContext.outcome': 'ok',
      'repositoryContext.status': 'needs_setup',
      'repositoryContext.requirementCount': 1,
    });
    expect(attributesFor('repo_map')).toMatchObject({
      'repositoryContext.operation': 'repo_map',
      'repositoryContext.outcome': 'ok',
      'repositoryContext.indexed': true,
      'repositoryContext.traversable': true,
      'repositoryContext.entryCount': 2,
    });
    expect(attributesFor('context_expand')).toMatchObject({
      'repositoryContext.operation': 'context_expand',
      'repositoryContext.outcome': 'ok',
      'repositoryContext.referenceCount': 1,
      'repositoryContext.optional': true,
      'repositoryContext.continuationAvailable': false,
    });
    expect(attributesFor('context_ranking')).toMatchObject({
      'repositoryContext.operation': 'context_ranking',
      'repositoryContext.outcome': 'ok',
      'repositoryContext.signalCount': 8,
      'repositoryContext.lowerRankedResultsRemainAvailable': true,
    });
  });
});

describe('git and test insight tool trace observations (#136)', () => {
  it('records bounded git and test insight traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_INSIGHT_WORKSPACE_SHOULD_NOT_LEAK',
      path: 'RAW_INSIGHT_PATH_SHOULD_NOT_LEAK',
      module: 'RAW_INSIGHT_MODULE_SHOULD_NOT_LEAK',
      commit: 'RAW_INSIGHT_COMMIT_SHOULD_NOT_LEAK',
      diff: 'RAW_INSIGHT_DIFF_SHOULD_NOT_LEAK',
      blame: 'RAW_INSIGHT_BLAME_SHOULD_NOT_LEAK',
      test: 'RAW_INSIGHT_TEST_SHOULD_NOT_LEAK',
      artifact: 'RAW_INSIGHT_ARTIFACT_SHOULD_NOT_LEAK',
      process: 'RAW_INSIGHT_PROCESS_SHOULD_NOT_LEAK',
      requirement: 'RAW_INSIGHT_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_INSIGHT_STATUS_SHOULD_NOT_LEAK',
      boolean: 'RAW_INSIGHT_BOOLEAN_SHOULD_NOT_LEAK',
      source: 'RAW_INSIGHT_SOURCE_SHOULD_NOT_LEAK',
      command: 'RAW_INSIGHT_COMMAND_SHOULD_NOT_LEAK',
      selection: 'RAW_INSIGHT_SELECTION_SHOULD_NOT_LEAK',
    };
    const tools = [
      'review_changes',
      'affected_modules',
      'git_history_context',
      'git_blame_context',
      'discover_tests',
      'run_affected_tests',
      'test_failures',
      'coverage_context',
      'test_history',
    ] as const;
    const record = (overrides: Partial<Parameters<typeof recordGitTestInsightOperationTrace>[0]>): void => {
      recordGitTestInsightOperationTrace({
        projection: traceProjection,
        toolName: 'review_changes',
        traceContext: { traceId: TRACE_ID },
        callId: 'insight-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    for (const toolName of tools) {
      record({
        callId: `success-${toolName}`,
        toolName,
        durationMs: 2,
        result: {
          tool: toolName,
          workspaceId: raw.workspaceId,
          status: 'ready',
          available: true,
          ready: true,
          executed: true,
          requirements: [],
          history: [{ commit: raw.commit }],
          blame: raw.blame,
          changedPaths: [raw.path],
          modules: [raw.module],
          index: { workspaceId: raw.workspaceId },
          diff: { patch: raw.diff },
          gitStatus: { entries: [raw.path] },
          source: 'workspace-index',
          tests: [{ path: raw.test }],
          artifacts: [{ path: raw.artifact }],
          processHistory: [raw.process, raw.process],
          process: { processId: raw.process },
          started: true,
          dryRun: false,
          command: raw.command,
          selection: raw.selection,
        },
      });
    }
    record({
      callId: 'unavailable-test-failures',
      toolName: 'test_failures',
      result: {
        tool: 'test_failures',
        status: 'needs_setup',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement, raw.process],
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: raw.boolean,
        ready: raw.boolean,
        executed: raw.boolean,
        requirements: raw.requirement,
        history: raw.commit,
        blame: raw.blame,
        changedPaths: raw.path,
        modules: raw.module,
        index: raw.workspaceId,
        diff: raw.diff,
        gitStatus: raw.status,
        source: raw.source,
        tests: raw.test,
        artifacts: raw.artifact,
        processHistory: raw.process,
        process: raw.process,
        started: raw.boolean,
        dryRun: raw.boolean,
        command: raw.command,
        selection: raw.selection,
      },
    });
    record({
      callId: 'error',
      toolName: 'git_blame_context',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: {
        tool: 'git_blame_context',
        path: raw.path,
        blame: raw.blame,
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { tests: [] } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(12);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const toolName of tools) {
      expect(attributesFor(`success-${toolName}`)).toMatchObject({
        'gitTestInsight.observation': 'tool_operation',
        'gitTestInsight.tool': toolName,
        'gitTestInsight.operation': toolName,
        'gitTestInsight.outcome': 'ok',
        'gitTestInsight.durationMs': 2,
        'gitTestInsight.status': 'ready',
        'gitTestInsight.available': true,
        'gitTestInsight.ready': true,
        'gitTestInsight.executed': true,
        'gitTestInsight.historyCount': 1,
        'gitTestInsight.historyPresent': true,
        'gitTestInsight.blamePresent': true,
        'gitTestInsight.changedPathCount': 1,
        'gitTestInsight.moduleCount': 1,
        'gitTestInsight.indexPresent': true,
        'gitTestInsight.diffPresent': true,
        'gitTestInsight.gitStatusPresent': true,
        'gitTestInsight.testSource': 'workspace-index',
        'gitTestInsight.testCount': 1,
        'gitTestInsight.artifactCount': 1,
        'gitTestInsight.processHistoryCount': 2,
        'gitTestInsight.processPresent': true,
        'gitTestInsight.started': true,
        'gitTestInsight.dryRun': false,
        'gitTestInsight.commandPresent': true,
        'gitTestInsight.selectionPresent': true,
      });
    }
    expect(attributesFor('unavailable-test-failures')).toMatchObject({
      'gitTestInsight.operation': 'test_failures',
      'gitTestInsight.status': 'needs_setup',
      'gitTestInsight.available': false,
      'gitTestInsight.ready': false,
      'gitTestInsight.executed': false,
      'gitTestInsight.requirementCount': 2,
    });
    expect(attributesFor('unavailable-test-failures')).not.toHaveProperty('gitTestInsight.testCount');
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'gitTestInsight.observation': 'tool_operation',
      'gitTestInsight.tool': 'review_changes',
      'gitTestInsight.operation': 'review_changes',
      'gitTestInsight.outcome': 'ok',
    });
    expect(malformed).not.toHaveProperty('gitTestInsight.status');
    expect(malformed).not.toHaveProperty('gitTestInsight.testSource');
    expect(malformed).not.toHaveProperty('gitTestInsight.changedPathCount');
    expect(attributesFor('error')).toMatchObject({
      'gitTestInsight.tool': 'git_blame_context',
      'gitTestInsight.outcome': 'error',
      'gitTestInsight.resultCode': 'INVALID_INPUT',
      'gitTestInsight.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('gitTestInsight.blamePresent');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded git and test insight traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'insight-trace-test', clientName: 'insight-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const affected = await registry.invoke('affected_modules', { workspaceId: WORKSPACE_ID }, traceContext);
    const discovered = await registry.invoke('discover_tests', { workspaceId: WORKSPACE_ID }, traceContext);
    const runTests = await registry.invoke('run_affected_tests', { workspaceId: WORKSPACE_ID, dryRun: true }, traceContext);
    const failures = await registry.invoke('test_failures', { workspaceId: WORKSPACE_ID }, traceContext);
    expect(affected.isError).not.toBe(true);
    expect(discovered.isError).not.toBe(true);
    expect(runTests.isError).not.toBe(true);
    expect(failures.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['gitTestInsight.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['gitTestInsight.tool'] === tool)?.attributes;
    expect(attributesFor('affected_modules')).toMatchObject({
      'gitTestInsight.operation': 'affected_modules',
      'gitTestInsight.outcome': 'ok',
      'gitTestInsight.status': 'ready',
      'gitTestInsight.changedPathCount': 0,
      'gitTestInsight.moduleCount': 0,
      'gitTestInsight.indexPresent': true,
    });
    expect(attributesFor('discover_tests')).toMatchObject({
      'gitTestInsight.operation': 'discover_tests',
      'gitTestInsight.outcome': 'ok',
      'gitTestInsight.status': 'ready',
      'gitTestInsight.testSource': 'workspace-index',
      'gitTestInsight.testCount': 1,
    });
    expect(attributesFor('run_affected_tests')).toMatchObject({
      'gitTestInsight.operation': 'run_affected_tests',
      'gitTestInsight.outcome': 'ok',
      'gitTestInsight.status': 'ready',
      'gitTestInsight.started': false,
      'gitTestInsight.dryRun': true,
      'gitTestInsight.commandPresent': true,
      'gitTestInsight.selectionPresent': true,
    });
    expect(attributesFor('test_failures')).toMatchObject({
      'gitTestInsight.operation': 'test_failures',
      'gitTestInsight.outcome': 'ok',
      'gitTestInsight.status': 'ready',
      'gitTestInsight.processHistoryCount': 0,
    });
  });
});

describe('browser context tool trace observations (#136)', () => {
  it('records bounded browser context traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      selector: 'RAW_BROWSER_SELECTOR_SHOULD_NOT_LEAK',
      tabId: 'RAW_BROWSER_TAB_SHOULD_NOT_LEAK',
      body: 'RAW_BROWSER_BODY_SHOULD_NOT_LEAK',
      form: 'RAW_BROWSER_FORM_SHOULD_NOT_LEAK',
      screenshot: 'RAW_BROWSER_SCREENSHOT_SHOULD_NOT_LEAK',
      diagnostic: 'RAW_BROWSER_DIAGNOSTIC_SHOULD_NOT_LEAK',
      stream: 'RAW_BROWSER_STREAM_SHOULD_NOT_LEAK',
      requirement: 'RAW_BROWSER_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_BROWSER_STATUS_SHOULD_NOT_LEAK',
      boolean: 'RAW_BROWSER_BOOLEAN_SHOULD_NOT_LEAK',
      readiness: 'RAW_BROWSER_READINESS_SHOULD_NOT_LEAK',
    };
    const tools = [
      'inspect_web_app',
      'debug_ui',
      'capture_ui_state',
      'form_context',
      'network_context',
      'console_context',
      'browser_debug_context',
    ] as const;
    const record = (overrides: Partial<Parameters<typeof recordBrowserContextOperationTrace>[0]>): void => {
      recordBrowserContextOperationTrace({
        projection: traceProjection,
        toolName: 'inspect_web_app',
        traceContext: { traceId: TRACE_ID },
        callId: 'browser-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    for (const toolName of tools) {
      record({
        callId: `success-${toolName}`,
        toolName,
        durationMs: 2,
        result: {
          tool: toolName,
          selector: raw.selector,
          status: 'ready',
          available: true,
          ready: true,
          executed: true,
          requirements: [],
          backendStatus: { ready: true },
          tabs: [{ tabId: raw.tabId, url: raw.selector }],
          body: raw.body,
          form: { selector: raw.form },
          diagnostics: [raw.diagnostic],
          screenshot: { path: raw.screenshot },
          unavailableStreams: [raw.stream, raw.stream],
        },
      });
    }
    record({
      callId: 'unavailable-network-context',
      toolName: 'network_context',
      result: {
        tool: 'network_context',
        status: 'needs_setup',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement],
      },
    });
    record({
      callId: 'runtime-not-ready',
      toolName: 'form_context',
      result: {
        tool: 'form_context',
        status: 'needs_setup',
        readinessReason: 'runtime_not_ready',
        available: true,
        ready: false,
        executed: false,
        requirements: [raw.requirement],
        runtimeStatus: { ready: false, tabId: raw.tabId },
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: raw.boolean,
        ready: raw.boolean,
        executed: raw.boolean,
        requirements: raw.requirement,
        readinessReason: raw.readiness,
        backendStatus: raw.body,
        tabs: raw.tabId,
        body: raw.body,
        form: raw.form,
        diagnostics: raw.diagnostic,
        screenshot: raw.screenshot,
        unavailableStreams: raw.stream,
      },
    });
    record({
      callId: 'error',
      toolName: 'capture_ui_state',
      isError: true,
      resultCode: 'CDP_ERROR',
      durationMs: 6,
      result: {
        tool: 'capture_ui_state',
        screenshot: raw.screenshot,
        body: raw.body,
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { body: raw.body } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(11);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const toolName of tools) {
      expect(attributesFor(`success-${toolName}`)).toMatchObject({
        'browserContext.observation': 'tool_operation',
        'browserContext.tool': toolName,
        'browserContext.operation': toolName,
        'browserContext.outcome': 'ok',
        'browserContext.durationMs': 2,
        'browserContext.status': 'ready',
        'browserContext.available': true,
        'browserContext.ready': true,
        'browserContext.executed': true,
        'browserContext.backendStatusPresent': true,
        'browserContext.tabsPresent': true,
        'browserContext.tabCount': 1,
        'browserContext.bodyPresent': true,
        'browserContext.formPresent': true,
        'browserContext.diagnosticCount': 1,
        'browserContext.screenshotPresent': true,
        'browserContext.unavailableStreamCount': 2,
      });
    }
    expect(attributesFor('unavailable-network-context')).toMatchObject({
      'browserContext.operation': 'network_context',
      'browserContext.status': 'needs_setup',
      'browserContext.available': false,
      'browserContext.ready': false,
      'browserContext.executed': false,
      'browserContext.requirementCount': 1,
    });
    expect(attributesFor('runtime-not-ready')).toMatchObject({
      'browserContext.operation': 'form_context',
      'browserContext.status': 'needs_setup',
      'browserContext.readinessReason': 'runtime_not_ready',
      'browserContext.available': true,
      'browserContext.ready': false,
      'browserContext.executed': false,
      'browserContext.requirementCount': 1,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'browserContext.observation': 'tool_operation',
      'browserContext.tool': 'inspect_web_app',
      'browserContext.operation': 'inspect_web_app',
      'browserContext.outcome': 'ok',
    });
    expect(malformed).not.toHaveProperty('browserContext.status');
    expect(malformed).not.toHaveProperty('browserContext.readinessReason');
    expect(malformed).not.toHaveProperty('browserContext.tabCount');
    expect(attributesFor('error')).toMatchObject({
      'browserContext.tool': 'capture_ui_state',
      'browserContext.outcome': 'error',
      'browserContext.resultCode': 'CDP_ERROR',
      'browserContext.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('browserContext.screenshotPresent');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded browser context traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'browser-trace-test', clientName: 'browser-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const network = await registry.invoke('network_context', {}, traceContext);
    const consoleContext = await registry.invoke('console_context', {}, traceContext);
    expect(network.isError).not.toBe(true);
    expect(consoleContext.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['browserContext.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['browserContext.tool'] === tool)?.attributes;
    for (const tool of ['network_context', 'console_context']) {
      expect(attributesFor(tool)).toMatchObject({
        'browserContext.operation': tool,
        'browserContext.outcome': 'ok',
        'browserContext.status': 'needs_setup',
        'browserContext.available': false,
        'browserContext.ready': false,
        'browserContext.executed': false,
        'browserContext.requirementCount': 1,
      });
    }
  });
});

describe('visual insight tool trace observations (#136)', () => {
  it('records bounded visual insight traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(40);
    const raw = {
      selector: 'RAW_VISUAL_SELECTOR_SHOULD_NOT_LEAK',
      tabId: 'RAW_VISUAL_TAB_SHOULD_NOT_LEAK',
      screenshot: 'RAW_VISUAL_SCREENSHOT_SHOULD_NOT_LEAK',
      snapshot: 'RAW_VISUAL_SNAPSHOT_SHOULD_NOT_LEAK',
      layout: 'RAW_VISUAL_LAYOUT_SHOULD_NOT_LEAK',
      dom: 'RAW_VISUAL_DOM_SHOULD_NOT_LEAK',
      baseline: 'RAW_VISUAL_BASELINE_SHOULD_NOT_LEAK',
      actual: 'RAW_VISUAL_ACTUAL_SHOULD_NOT_LEAK',
      comparison: 'RAW_VISUAL_COMPARISON_SHOULD_NOT_LEAK',
      requirement: 'RAW_VISUAL_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_VISUAL_STATUS_SHOULD_NOT_LEAK',
      boolean: 'RAW_VISUAL_BOOLEAN_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordVisualInsightOperationTrace>[0]>): void => {
      recordVisualInsightOperationTrace({
        projection: traceProjection,
        toolName: 'visual_context',
        traceContext: { traceId: TRACE_ID },
        callId: 'visual-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'capture_screenshot',
      toolName: 'capture_screenshot',
      durationMs: 2,
      result: { tool: 'capture_screenshot', status: 'ready', available: true, ready: true, executed: true, screenshot: { data: raw.screenshot } },
    });
    record({
      callId: 'compare_screenshot',
      toolName: 'compare_screenshot',
      durationMs: 2,
      result: {
        tool: 'compare_screenshot',
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        equal: true,
        baseline: { sha256: raw.baseline, bytes: 12 },
        actual: { sha256: raw.actual, bytes: 34 },
        comparison: raw.comparison,
      },
    });
    record({
      callId: 'dom_snapshot',
      toolName: 'dom_snapshot',
      durationMs: 2,
      result: { tool: 'dom_snapshot', status: 'ready', available: true, ready: true, executed: true, snapshot: raw.snapshot, bounded: true },
    });
    record({
      callId: 'layout_metadata',
      toolName: 'layout_metadata',
      durationMs: 2,
      result: { tool: 'layout_metadata', status: 'ready', available: true, ready: true, executed: true, layout: raw.layout },
    });
    record({
      callId: 'visual_context',
      toolName: 'visual_context',
      durationMs: 2,
      result: { tool: 'visual_context', status: 'ready', available: true, ready: true, executed: true, dom: raw.dom, screenshot: raw.screenshot },
    });
    record({
      callId: 'unavailable',
      toolName: 'visual_context',
      result: {
        tool: 'visual_context',
        status: 'optional',
        available: false,
        ready: false,
        executed: false,
        requirements: [raw.requirement],
      },
    });
    record({
      callId: 'malformed',
      result: {
        status: raw.status,
        available: raw.boolean,
        ready: raw.boolean,
        executed: raw.boolean,
        requirements: raw.requirement,
        equal: raw.boolean,
        bounded: raw.boolean,
        baseline: raw.baseline,
        actual: raw.actual,
        screenshot: raw.screenshot,
        dom: raw.dom,
        snapshot: raw.snapshot,
        layout: raw.layout,
      },
    });
    record({
      callId: 'error',
      toolName: 'compare_screenshot',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: {
        tool: 'compare_screenshot',
        baseline: { sha256: raw.baseline, bytes: 12 },
        actual: { sha256: raw.actual, bytes: 34 },
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { dom: raw.dom } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(8);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const callId of ['capture_screenshot', 'compare_screenshot', 'dom_snapshot', 'layout_metadata', 'visual_context']) {
      expect(attributesFor(callId)).toMatchObject({
        'visualInsight.observation': 'tool_operation',
        'visualInsight.tool': callId,
        'visualInsight.operation': callId,
        'visualInsight.outcome': 'ok',
        'visualInsight.durationMs': 2,
        'visualInsight.status': 'ready',
        'visualInsight.available': true,
        'visualInsight.ready': true,
        'visualInsight.executed': true,
      });
    }
    expect(attributesFor('capture_screenshot')).toMatchObject({ 'visualInsight.screenshotPresent': true });
    expect(attributesFor('compare_screenshot')).toMatchObject({
      'visualInsight.equal': true,
      'visualInsight.baselinePresent': true,
      'visualInsight.actualPresent': true,
      'visualInsight.baselineByteCount': 12,
      'visualInsight.actualByteCount': 34,
    });
    expect(attributesFor('dom_snapshot')).toMatchObject({
      'visualInsight.snapshotPresent': true,
      'visualInsight.bounded': true,
    });
    expect(attributesFor('layout_metadata')).toMatchObject({ 'visualInsight.layoutPresent': true });
    expect(attributesFor('visual_context')).toMatchObject({
      'visualInsight.domPresent': true,
      'visualInsight.screenshotPresent': true,
    });
    expect(attributesFor('unavailable')).toMatchObject({
      'visualInsight.operation': 'visual_context',
      'visualInsight.status': 'optional',
      'visualInsight.available': false,
      'visualInsight.ready': false,
      'visualInsight.executed': false,
      'visualInsight.requirementCount': 1,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'visualInsight.observation': 'tool_operation',
      'visualInsight.tool': 'visual_context',
      'visualInsight.operation': 'visual_context',
      'visualInsight.outcome': 'ok',
    });
    expect(malformed).not.toHaveProperty('visualInsight.status');
    expect(malformed).not.toHaveProperty('visualInsight.available');
    expect(malformed).not.toHaveProperty('visualInsight.equal');
    expect(malformed).not.toHaveProperty('visualInsight.bounded');
    expect(malformed).not.toHaveProperty('visualInsight.baselineByteCount');
    expect(malformed).not.toHaveProperty('visualInsight.actualByteCount');
    expect(attributesFor('error')).toMatchObject({
      'visualInsight.tool': 'compare_screenshot',
      'visualInsight.outcome': 'error',
      'visualInsight.resultCode': 'INVALID_INPUT',
      'visualInsight.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('visualInsight.baselinePresent');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded visual insight traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'visual-trace-test', clientName: 'visual-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const dom = await registry.invoke('dom_snapshot', { tab_id: 'tab-test' }, traceContext);
    const visual = await registry.invoke('visual_context', { tab_id: 'tab-test' }, traceContext);
    expect(dom.isError).not.toBe(true);
    expect(visual.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['visualInsight.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['visualInsight.tool'] === tool)?.attributes;
    for (const tool of ['dom_snapshot', 'visual_context']) {
      expect(attributesFor(tool)).toMatchObject({
        'visualInsight.operation': tool,
        'visualInsight.outcome': 'ok',
        'visualInsight.status': 'ready',
        'visualInsight.available': true,
        'visualInsight.ready': true,
        'visualInsight.executed': true,
      });
    }
    expect(attributesFor('dom_snapshot')).toMatchObject({ 'visualInsight.snapshotPresent': true });
    expect(attributesFor('visual_context')).toMatchObject({
      'visualInsight.domPresent': true,
      'visualInsight.screenshotPresent': true,
    });
  });
});

describe('document and office tool trace observations (#136)', () => {
  it('records bounded document insight traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(48);
    const raw = {
      workspaceId: 'RAW_DOCUMENT_WORKSPACE_SHOULD_NOT_LEAK',
      filePath: 'RAW_DOCUMENT_PATH_SHOULD_NOT_LEAK',
      sheet: 'RAW_DOCUMENT_SHEET_SHOULD_NOT_LEAK',
      sample: 'RAW_DOCUMENT_SAMPLE_SHOULD_NOT_LEAK',
      text: 'RAW_DOCUMENT_TEXT_SHOULD_NOT_LEAK',
      preview: 'RAW_DOCUMENT_PREVIEW_SHOULD_NOT_LEAK',
      baseline: 'RAW_DOCUMENT_BASELINE_SHOULD_NOT_LEAK',
      actual: 'RAW_DOCUMENT_ACTUAL_SHOULD_NOT_LEAK',
      primary: 'RAW_DOCUMENT_PRIMARY_SHOULD_NOT_LEAK',
      mergePath: 'RAW_DOCUMENT_MERGE_SHOULD_NOT_LEAK',
      target: 'RAW_DOCUMENT_TARGET_SHOULD_NOT_LEAK',
      reason: 'RAW_DOCUMENT_REASON_SHOULD_NOT_LEAK',
      requirement: 'RAW_DOCUMENT_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_DOCUMENT_STATUS_SHOULD_NOT_LEAK',
      boolean: 'RAW_DOCUMENT_BOOLEAN_SHOULD_NOT_LEAK',
      provider: 'RAW_DOCUMENT_PROVIDER_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordDocumentInsightOperationTrace>[0]>): void => {
      recordDocumentInsightOperationTrace({
        projection: traceProjection,
        toolName: 'inspect_pdf',
        traceContext: { traceId: TRACE_ID },
        callId: 'document-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'inspect_workbook',
      toolName: 'inspect_workbook',
      durationMs: 2,
      result: { tool: 'inspect_workbook', status: 'ready', available: true, workspaceId: raw.workspaceId, file: raw.filePath, sheets: [raw.sheet, raw.sheet], sampleRange: 'A1:C8', sample: raw.sample },
    });
    record({
      callId: 'compare_workbook_layout',
      toolName: 'compare_workbook_layout',
      durationMs: 2,
      result: {
        tool: 'compare_workbook_layout', status: 'ready', available: true, ready: true, executed: true,
        workspaceId: raw.workspaceId, baseline: raw.baseline, actual: raw.actual, equal: true, sheetNamesEqual: true,
        baselineSheets: [raw.sheet], actualSheets: [raw.sheet], sampledRange: 'A1:C8', sampledValuesEqual: true, bounded: true,
      },
    });
    record({
      callId: 'render_excel_preview',
      toolName: 'render_excel_preview',
      durationMs: 2,
      result: {
        tool: 'render_excel_preview', status: 'ready', available: true, ready: true, executed: true,
        workspaceId: raw.workspaceId, file: raw.filePath, sheets: [raw.sheet], preview: { range: 'A1:C8', values: raw.sample }, format: 'structured_cell_preview', bounded: true,
      },
    });
    record({
      callId: 'inspect_pdf',
      toolName: 'inspect_pdf',
      durationMs: 2,
      result: { tool: 'inspect_pdf', status: 'ready', available: true, workspaceId: raw.workspaceId, file: raw.filePath, pages: 3, characters: 456, preview: raw.preview },
    });
    record({
      callId: 'compare_pdf_pages',
      toolName: 'compare_pdf_pages',
      durationMs: 2,
      result: {
        tool: 'compare_pdf_pages', status: 'ready', available: true, ready: true, executed: true, workspaceId: raw.workspaceId,
        baseline: raw.baseline, actual: raw.actual, baselinePages: 3, actualPages: 4, pageCountEqual: false, previewTextEqual: false, equal: false, boundedPreviewCharacters: 4000,
      },
    });
    record({
      callId: 'office_ppt',
      toolName: 'office_ppt',
      durationMs: 2,
      result: { tool: 'office_ppt', status: 'ready', available: true, app: 'powerpoint', action: 'read', file_path: raw.filePath, dryRun: false, executed: true, result: { provider: raw.provider } },
    });
    record({
      callId: 'office_outlook',
      toolName: 'office_outlook',
      durationMs: 2,
      result: { tool: 'office_outlook', status: 'ready', available: true, action: 'list_messages', result: { provider: raw.provider } },
    });
    record({
      callId: 'pdf_extract_tables',
      toolName: 'pdf_extract_tables',
      durationMs: 2,
      result: { tool: 'pdf_extract_tables', status: 'ready', available: true, workspaceId: raw.workspaceId, file: raw.filePath, mode: 'layout-text', note: raw.reason, text: raw.text, truncated: true },
    });
    record({
      callId: 'docx_merge',
      toolName: 'docx_merge',
      durationMs: 2,
      result: {
        tool: 'docx_merge', status: 'ready', available: true, workspaceId: raw.workspaceId, primary: raw.primary,
        mergePaths: [raw.mergePath, raw.mergePath], target: raw.target, mutationPolicy: raw.reason, provider: raw.provider,
        dryRun: true, applied: false, replacementBackup: { recoveryId: raw.reason, recoveryPath: raw.target },
      },
    });
    record({
      callId: 'unavailable-pdf',
      toolName: 'inspect_pdf',
      result: {
        tool: 'inspect_pdf', status: 'needs_setup', available: false, ready: false, executed: false,
        reason: raw.reason, requirements: [raw.requirement, raw.requirement], primitiveFallbacks: ['read_file', 'search_text'],
      },
    });
    record({
      callId: 'malformed',
      toolName: 'inspect_pdf',
      result: {
        status: raw.status, available: raw.boolean, ready: raw.boolean, executed: raw.boolean,
        dryRun: raw.boolean, applied: raw.boolean, bounded: raw.boolean, truncated: raw.boolean,
        equal: raw.boolean, requirements: raw.requirement, primitiveFallbacks: raw.requirement,
        sheets: raw.sheet, pages: raw.status, characters: raw.status, baselinePages: raw.status, actualPages: raw.status,
        baseline: raw.baseline, actual: raw.actual, primary: raw.primary, target: raw.target, result: raw.provider,
      },
    });
    record({
      callId: 'error',
      toolName: 'office_ppt',
      isError: true,
      resultCode: 'PERMISSION_REQUIRED',
      durationMs: 6,
      result: { tool: 'office_ppt', file_path: raw.filePath, primary: raw.primary, mergePaths: [raw.mergePath] },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { file: raw.filePath } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(12);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    for (const callId of [
      'inspect_workbook', 'compare_workbook_layout', 'render_excel_preview', 'inspect_pdf',
      'compare_pdf_pages', 'office_ppt', 'office_outlook', 'pdf_extract_tables', 'docx_merge',
    ]) {
      expect(attributesFor(callId)).toMatchObject({
        'documentInsight.observation': 'tool_operation',
        'documentInsight.tool': callId,
        'documentInsight.operation': callId,
        'documentInsight.outcome': 'ok',
        'documentInsight.durationMs': 2,
        'documentInsight.status': 'ready',
        'documentInsight.available': true,
      });
    }
    expect(attributesFor('inspect_workbook')).toMatchObject({ 'documentInsight.sheetCount': 2 });
    expect(attributesFor('compare_workbook_layout')).toMatchObject({
      'documentInsight.ready': true,
      'documentInsight.executed': true,
      'documentInsight.equal': true,
      'documentInsight.sheetNamesEqual': true,
      'documentInsight.bounded': true,
      'documentInsight.baselinePresent': true,
      'documentInsight.actualPresent': true,
    });
    expect(attributesFor('render_excel_preview')).toMatchObject({
      'documentInsight.ready': true,
      'documentInsight.executed': true,
      'documentInsight.bounded': true,
      'documentInsight.sheetCount': 1,
    });
    expect(attributesFor('inspect_pdf')).toMatchObject({
      'documentInsight.pageCount': 3,
      'documentInsight.characterCount': 456,
    });
    expect(attributesFor('compare_pdf_pages')).toMatchObject({
      'documentInsight.baselinePageCount': 3,
      'documentInsight.actualPageCount': 4,
      'documentInsight.pageCountEqual': false,
      'documentInsight.previewTextEqual': false,
      'documentInsight.equal': false,
    });
    expect(attributesFor('office_ppt')).toMatchObject({
      'documentInsight.executed': true,
      'documentInsight.dryRun': false,
      'documentInsight.resultPresent': true,
    });
    expect(attributesFor('office_outlook')).toMatchObject({ 'documentInsight.resultPresent': true });
    expect(attributesFor('pdf_extract_tables')).toMatchObject({ 'documentInsight.truncated': true });
    expect(attributesFor('docx_merge')).toMatchObject({
      'documentInsight.dryRun': true,
      'documentInsight.applied': false,
      'documentInsight.mergePathCount': 2,
      'documentInsight.primaryPresent': true,
      'documentInsight.targetPresent': true,
      'documentInsight.replacementBackupPresent': true,
    });
    expect(attributesFor('unavailable-pdf')).toMatchObject({
      'documentInsight.operation': 'inspect_pdf',
      'documentInsight.status': 'needs_setup',
      'documentInsight.available': false,
      'documentInsight.ready': false,
      'documentInsight.executed': false,
      'documentInsight.requirementCount': 2,
      'documentInsight.primitiveFallbackCount': 2,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'documentInsight.observation': 'tool_operation',
      'documentInsight.tool': 'inspect_pdf',
      'documentInsight.operation': 'inspect_pdf',
      'documentInsight.outcome': 'ok',
    });
    expect(malformed).not.toHaveProperty('documentInsight.status');
    expect(malformed).not.toHaveProperty('documentInsight.available');
    expect(malformed).not.toHaveProperty('documentInsight.equal');
    expect(malformed).not.toHaveProperty('documentInsight.sheetCount');
    expect(malformed).not.toHaveProperty('documentInsight.pageCount');
    expect(malformed).not.toHaveProperty('documentInsight.requirementCount');
    expect(attributesFor('error')).toMatchObject({
      'documentInsight.tool': 'office_ppt',
      'documentInsight.outcome': 'error',
      'documentInsight.resultCode': 'PERMISSION_REQUIRED',
      'documentInsight.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('documentInsight.primaryPresent');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded document insight traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'document-trace-test', clientName: 'document-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const outlook = await registry.invoke('office_outlook', {}, traceContext);
    const pdf = await registry.invoke('inspect_pdf', { workspaceId: WORKSPACE_ID, file_path: 'README.md' }, traceContext);
    expect(outlook.isError).not.toBe(true);
    expect(pdf.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['documentInsight.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['documentInsight.tool'] === tool)?.attributes;
    expect(attributesFor('office_outlook')).toMatchObject({
      'documentInsight.operation': 'office_outlook',
      'documentInsight.outcome': 'ok',
      'documentInsight.status': 'unsupported',
      'documentInsight.available': false,
      'documentInsight.ready': false,
      'documentInsight.executed': false,
      'documentInsight.requirementCount': 2,
    });
    expect(attributesFor('inspect_pdf')).toMatchObject({
      'documentInsight.operation': 'inspect_pdf',
      'documentInsight.outcome': 'ok',
      'documentInsight.status': 'needs_setup',
      'documentInsight.available': false,
      'documentInsight.ready': false,
      'documentInsight.executed': false,
      'documentInsight.requirementCount': 2,
      'documentInsight.primitiveFallbackCount': 2,
    });
  });
});

describe('local database tool trace observations (#136)', () => {
  it('records bounded database traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_DATABASE_WORKSPACE_SHOULD_NOT_LEAK',
      target: 'RAW_DATABASE_TARGET_SHOULD_NOT_LEAK',
      sql: 'RAW_DATABASE_SQL_SHOULD_NOT_LEAK',
      table: 'RAW_DATABASE_TABLE_SHOULD_NOT_LEAK',
      column: 'RAW_DATABASE_COLUMN_SHOULD_NOT_LEAK',
      view: 'RAW_DATABASE_VIEW_SHOULD_NOT_LEAK',
      index: 'RAW_DATABASE_INDEX_SHOULD_NOT_LEAK',
      rowValue: 'RAW_DATABASE_ROW_SHOULD_NOT_LEAK',
      version: 'RAW_DATABASE_VERSION_SHOULD_NOT_LEAK',
      requirement: 'RAW_DATABASE_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_DATABASE_STATUS_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordDatabaseOperationTrace>[0]>): void => {
      recordDatabaseOperationTrace({
        projection: traceProjection,
        toolName: 'db_inspect',
        traceContext: { traceId: TRACE_ID },
        callId: 'database-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'inspect-success',
      toolName: 'db_inspect',
      durationMs: 2,
      result: {
        tool: 'db_inspect', status: 'ready', available: true,
        workspaceId: raw.workspaceId, target: raw.target, sqliteVersion: raw.version,
        tables: [{ name: raw.table, rowCount: 2, columns: [{ name: raw.column }] }],
        views: [raw.view],
        indexes: [{ name: raw.index, table: raw.table }],
      },
    });
    record({
      callId: 'query-success',
      toolName: 'db_query',
      durationMs: 4,
      result: {
        tool: 'db_query', status: 'ready', available: true, target: raw.target,
        columns: [raw.column, raw.column],
        rows: 2,
        truncated: true,
        result: [{ id: raw.rowValue }],
      },
    });
    record({
      callId: 'unavailable-query',
      toolName: 'db_query',
      result: {
        tool: 'db_query', status: 'needs_setup', available: false, ready: false, executed: false,
        requirements: [raw.requirement, raw.requirement],
      },
    });
    record({
      callId: 'malformed',
      toolName: 'db_inspect',
      result: {
        status: raw.status, available: raw.status, ready: raw.status, executed: raw.status,
        truncated: raw.status, tables: raw.table, views: raw.view, indexes: raw.index,
        columns: raw.column, requirements: raw.requirement, rows: raw.status,
      },
    });
    record({
      callId: 'error',
      toolName: 'db_query',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: { tool: 'db_query', target: raw.target, columns: [raw.column], rows: 1 },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { target: raw.target } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(5);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('inspect-success')).toMatchObject({
      'database.observation': 'tool_operation',
      'database.tool': 'db_inspect',
      'database.operation': 'db_inspect',
      'database.outcome': 'ok',
      'database.durationMs': 2,
      'database.status': 'ready',
      'database.available': true,
      'database.tableCount': 1,
      'database.viewCount': 1,
      'database.indexCount': 1,
    });
    expect(attributesFor('query-success')).toMatchObject({
      'database.tool': 'db_query',
      'database.operation': 'db_query',
      'database.durationMs': 4,
      'database.status': 'ready',
      'database.available': true,
      'database.truncated': true,
      'database.rowCount': 2,
      'database.columnCount': 2,
    });
    expect(attributesFor('unavailable-query')).toMatchObject({
      'database.tool': 'db_query',
      'database.status': 'needs_setup',
      'database.available': false,
      'database.ready': false,
      'database.executed': false,
      'database.requirementCount': 2,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'database.observation': 'tool_operation',
      'database.outcome': 'ok',
    });
    for (const key of [
      'database.status', 'database.available', 'database.ready', 'database.executed',
      'database.truncated', 'database.tableCount', 'database.viewCount', 'database.indexCount',
      'database.columnCount', 'database.requirementCount', 'database.rowCount',
    ]) {
      expect(malformed).not.toHaveProperty(key);
    }
    expect(attributesFor('error')).toMatchObject({
      'database.tool': 'db_query',
      'database.outcome': 'error',
      'database.resultCode': 'INVALID_INPUT',
      'database.durationMs': 6,
    });
    expect(attributesFor('error')).not.toHaveProperty('database.rowCount');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded database traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'database-trace-test', clientName: 'database-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const inspect = await registry.invoke('db_inspect', {}, traceContext);
    const query = await registry.invoke('db_query', {}, traceContext);
    expect(inspect.isError).not.toBe(true);
    expect(query.isError).not.toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['database.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['database.tool'] === tool)?.attributes;
    for (const tool of ['db_inspect', 'db_query']) {
      expect(attributesFor(tool)).toMatchObject({
        'database.operation': tool,
        'database.outcome': 'ok',
        'database.status': 'needs_setup',
        'database.available': false,
        'database.ready': false,
        'database.executed': false,
        'database.requirementCount': 2,
      });
    }
  });
});

describe('project profile, benchmark and regression tool trace observations (#136)', () => {
  it('records bounded project traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_PROJECT_WORKSPACE_SHOULD_NOT_LEAK',
      sourcePath: 'RAW_PROJECT_SOURCE_PATH_SHOULD_NOT_LEAK',
      profileName: 'RAW_PROJECT_PROFILE_SHOULD_NOT_LEAK',
      profile: 'RAW_PROJECT_PROFILE_STRING_SHOULD_NOT_LEAK',
      scenario: 'RAW_PROJECT_SCENARIO_SHOULD_NOT_LEAK',
      command: 'RAW_PROJECT_COMMAND_SHOULD_NOT_LEAK',
      script: 'RAW_PROJECT_SCRIPT_SHOULD_NOT_LEAK',
      policy: 'RAW_PROJECT_POLICY_SHOULD_NOT_LEAK',
      runId: 'RAW_PROJECT_RUN_ID_SHOULD_NOT_LEAK',
      processId: 'RAW_PROJECT_PROCESS_ID_SHOULD_NOT_LEAK',
      process: 'RAW_PROJECT_PROCESS_SHOULD_NOT_LEAK',
      log: 'RAW_PROJECT_LOG_SHOULD_NOT_LEAK',
      requirement: 'RAW_PROJECT_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_PROJECT_STATUS_SHOULD_NOT_LEAK',
      persistence: 'RAW_PROJECT_PERSISTENCE_SHOULD_NOT_LEAK',
      write: 'RAW_PROJECT_WRITE_SHOULD_NOT_LEAK',
      run: 'RAW_PROJECT_RUN_SHOULD_NOT_LEAK',
      regression: 'RAW_PROJECT_REGRESSION_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordProjectOperationTrace>[0]>): void => {
      recordProjectOperationTrace({
        projection: traceProjection,
        toolName: 'project_profile_get',
        traceContext: { traceId: TRACE_ID },
        callId: 'project-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'profile-get-success',
      toolName: 'project_profile_get',
      durationMs: 2,
      result: {
        tool: 'project_profile_get', status: 'ready', available: true, ready: true, executed: true,
        workspaceId: raw.workspaceId, source: raw.sourcePath, profile: { name: raw.profileName },
      },
    });
    record({
      callId: 'profile-set-success',
      toolName: 'project_profile_set',
      durationMs: 3,
      result: {
        tool: 'project_profile_set', status: 'ready', available: true, ready: true, executed: true, dryRun: false,
        workspaceId: raw.workspaceId, source: raw.sourcePath, profile: { name: raw.profileName },
        write: { path: raw.sourcePath },
      },
    });
    record({
      callId: 'benchmark-dry',
      toolName: 'benchmark_run',
      durationMs: 4,
      result: {
        tool: 'benchmark_run', status: 'ready', available: true, ready: true, workspaceId: raw.workspaceId,
        scenario: raw.scenario, command: { executable: raw.command, args: [raw.command], script: raw.script },
        mutationPolicy: raw.policy, dryRun: true, executed: false, started: false,
      },
    });
    record({
      callId: 'benchmark-started',
      toolName: 'benchmark_run',
      durationMs: 5,
      result: {
        tool: 'benchmark_run', status: 'ready', available: true, ready: true, workspaceId: raw.workspaceId,
        scenario: raw.scenario, command: { executable: raw.command, args: [raw.command], script: raw.script },
        dryRun: false, executed: true, started: true, benchmarkRunId: raw.runId,
        process: { processId: raw.processId, executable: raw.command },
      },
    });
    record({
      callId: 'regression-report',
      toolName: 'regression_report',
      durationMs: 6,
      result: {
        tool: 'regression_report', status: 'ready', available: true, ready: true, executed: true,
        workspaceId: raw.workspaceId, runs: [{ id: raw.runId, output: raw.log }], retainedRuns: 3, terminalRuns: 2,
        regressions: [{ benchmarkRunId: raw.runId, exitCode: 1 }], persistence: 'session_locked_state',
      },
    });
    record({
      callId: 'unavailable-profile',
      toolName: 'project_profile_get',
      result: {
        tool: 'project_profile_get', status: 'needs_setup', available: false, ready: false, executed: false,
        requirements: [raw.requirement, raw.requirement],
      },
    });
    record({
      callId: 'malformed',
      toolName: 'project_profile_get',
      result: {
        status: raw.status, persistence: raw.persistence, available: raw.status, ready: raw.status,
        executed: raw.status, dryRun: raw.status, started: raw.status, profile: raw.profile,
        process: raw.process, write: raw.write, runs: raw.run, regressions: raw.regression,
        requirements: raw.requirement, retainedRuns: raw.status, terminalRuns: raw.status,
      },
    });
    record({
      callId: 'error',
      toolName: 'benchmark_run',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 7,
      result: { tool: 'benchmark_run', workspaceId: raw.workspaceId, scenario: raw.scenario, process: { processId: raw.processId } },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { source: raw.sourcePath } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(8);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('profile-get-success')).toMatchObject({
      'project.observation': 'tool_operation',
      'project.tool': 'project_profile_get',
      'project.operation': 'project_profile_get',
      'project.outcome': 'ok',
      'project.durationMs': 2,
      'project.status': 'ready',
      'project.available': true,
      'project.ready': true,
      'project.executed': true,
      'project.profilePresent': true,
    });
    expect(attributesFor('profile-set-success')).toMatchObject({
      'project.operation': 'project_profile_set',
      'project.dryRun': false,
      'project.profilePresent': true,
      'project.writePresent': true,
    });
    expect(attributesFor('benchmark-dry')).toMatchObject({
      'project.operation': 'benchmark_run',
      'project.dryRun': true,
      'project.executed': false,
      'project.started': false,
    });
    expect(attributesFor('benchmark-dry')).not.toHaveProperty('project.processPresent');
    expect(attributesFor('benchmark-started')).toMatchObject({
      'project.dryRun': false,
      'project.executed': true,
      'project.started': true,
      'project.processPresent': true,
    });
    expect(attributesFor('regression-report')).toMatchObject({
      'project.operation': 'regression_report',
      'project.status': 'ready',
      'project.persistence': 'session_locked_state',
      'project.runCount': 1,
      'project.regressionCount': 1,
      'project.retainedRunCount': 3,
      'project.terminalRunCount': 2,
    });
    expect(attributesFor('unavailable-profile')).toMatchObject({
      'project.operation': 'project_profile_get',
      'project.status': 'needs_setup',
      'project.available': false,
      'project.ready': false,
      'project.executed': false,
      'project.requirementCount': 2,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'project.observation': 'tool_operation',
      'project.outcome': 'ok',
    });
    for (const key of [
      'project.status', 'project.persistence', 'project.available', 'project.ready',
      'project.executed', 'project.dryRun', 'project.started', 'project.runCount',
      'project.regressionCount', 'project.requirementCount', 'project.retainedRunCount',
      'project.terminalRunCount',
    ]) {
      expect(malformed).not.toHaveProperty(key);
    }
    expect(attributesFor('error')).toMatchObject({
      'project.tool': 'benchmark_run',
      'project.outcome': 'error',
      'project.resultCode': 'INVALID_INPUT',
      'project.durationMs': 7,
    });
    expect(attributesFor('error')).not.toHaveProperty('project.processPresent');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded project traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'project-trace-test', clientName: 'project-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const report = await registry.invoke('regression_report', {}, traceContext);
    const missingWorkspace = await registry.invoke('project_profile_get', {}, traceContext);
    expect(report.isError).not.toBe(true);
    expect(missingWorkspace.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['project.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['project.tool'] === tool)?.attributes;
    expect(attributesFor('regression_report')).toMatchObject({
      'project.operation': 'regression_report',
      'project.outcome': 'ok',
      'project.status': 'ready',
      'project.available': true,
      'project.ready': true,
      'project.executed': true,
      'project.runCount': 0,
      'project.regressionCount': 0,
      'project.retainedRunCount': 0,
      'project.terminalRunCount': 0,
      'project.persistence': 'memory_only',
    });
    expect(attributesFor('project_profile_get')).toMatchObject({
      'project.operation': 'project_profile_get',
      'project.outcome': 'error',
    });
  });
});

describe('recovery and host-event operation tool traces (#136)', () => {
  it('records bounded ops traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_OPS_WORKSPACE_SHOULD_NOT_LEAK',
      planId: 'RAW_OPS_PLAN_ID_SHOULD_NOT_LEAK',
      fixId: 'RAW_OPS_FIX_ID_SHOULD_NOT_LEAK',
      fixDescription: 'RAW_OPS_FIX_DESCRIPTION_SHOULD_NOT_LEAK',
      argValue: 'RAW_OPS_ARG_SHOULD_NOT_LEAK',
      logName: 'RAW_OPS_LOG_NAME_SHOULD_NOT_LEAK',
      provider: 'RAW_OPS_PROVIDER_SHOULD_NOT_LEAK',
      eventMessage: 'RAW_OPS_EVENT_MESSAGE_SHOULD_NOT_LEAK',
      backend: 'RAW_OPS_BACKEND_SHOULD_NOT_LEAK',
      reason: 'RAW_OPS_REASON_SHOULD_NOT_LEAK',
      requirement: 'RAW_OPS_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_OPS_STATUS_SHOULD_NOT_LEAK',
      mode: 'RAW_OPS_MODE_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordOpsOperationTrace>[0]>): void => {
      recordOpsOperationTrace({
        projection: traceProjection,
        toolName: 'self_heal_plan',
        traceContext: { traceId: TRACE_ID },
        callId: 'ops-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'plan-success',
      toolName: 'self_heal_plan',
      durationMs: 2,
      result: {
        tool: 'self_heal_plan', status: 'ready', available: true, applied: false,
        planId: raw.planId, mutationRequired: true, automaticDestructiveRetry: false,
        safeReversibleFixes: [{
          id: raw.fixId, kind: 'reindex_workspace', tool: 'workspace_index',
          args: { workspaceId: raw.workspaceId }, description: raw.fixDescription,
          reversible: true, requiresConfirmation: false,
        }],
        auditTarget: 'recovery-plan', evidence: { index: { indexed: false } },
      },
    });
    record({
      callId: 'apply-preview',
      toolName: 'self_heal_apply',
      durationMs: 3,
      result: {
        tool: 'self_heal_apply', planId: raw.planId,
        selected: [{ id: raw.fixId, kind: 'reindex_workspace', description: raw.fixDescription, requiresConfirmation: false }],
        automaticDestructiveRetry: false, auditTarget: 'recovery-mutation', dryRun: true, applied: [],
      },
    });
    record({
      callId: 'apply-applied',
      toolName: 'self_heal_apply',
      durationMs: 4,
      result: {
        tool: 'self_heal_apply', planId: raw.planId,
        selected: [{ id: raw.fixId, kind: 'reindex_workspace', description: raw.fixDescription, requiresConfirmation: false }],
        automaticDestructiveRetry: false, auditTarget: 'recovery-mutation', dryRun: false,
        applied: [{ id: raw.fixId, kind: 'reindex_workspace', ok: true }],
      },
    });
    record({
      callId: 'crash-success',
      toolName: 'crash_trace',
      durationMs: 5,
      result: {
        tool: 'crash_trace', status: 'ready', available: true, ready: true, local: true,
        backend: raw.backend, mode: 'crashes', count: 1,
        events: [{ time: '2026-01-01T00:00:00.000Z', provider: raw.provider, id: raw.argValue, level: 'Error', message: raw.eventMessage }],
      },
    });
    record({
      callId: 'event-success',
      toolName: 'event_watch',
      durationMs: 6,
      result: {
        tool: 'event_watch', status: 'ready', available: true, ready: true, local: true,
        backend: raw.backend, mode: 'query', count: 2,
        events: [{ message: raw.eventMessage }, { message: raw.eventMessage }],
        provider: raw.provider, logName: raw.logName,
      },
    });
    record({
      callId: 'sandbox-unavailable',
      toolName: 'sandbox_exec',
      result: {
        tool: 'sandbox_exec', status: 'unsupported', available: false, ready: false, executed: false,
        requirements: [raw.requirement],
      },
    });
    record({
      callId: 'malformed',
      toolName: 'event_watch',
      result: {
        status: raw.status, mode: raw.mode, available: raw.status, ready: raw.status,
        executed: raw.status, applied: raw.status, dryRun: raw.status, local: raw.status,
        mutationRequired: raw.status, automaticDestructiveRetry: raw.status,
        safeReversibleFixes: raw.fixId, selected: raw.fixId, events: raw.eventMessage,
        requirements: raw.requirement,
      },
    });
    record({
      callId: 'error',
      toolName: 'event_watch',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 8,
      result: { tool: 'event_watch', logName: raw.logName, provider: raw.provider, reason: raw.reason },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { planId: raw.planId } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(8);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('plan-success')).toMatchObject({
      'ops.observation': 'tool_operation',
      'ops.tool': 'self_heal_plan',
      'ops.operation': 'self_heal_plan',
      'ops.outcome': 'ok',
      'ops.durationMs': 2,
      'ops.status': 'ready',
      'ops.available': true,
      'ops.applied': false,
      'ops.mutationRequired': true,
      'ops.automaticDestructiveRetry': false,
      'ops.fixCount': 1,
    });
    expect(attributesFor('apply-preview')).toMatchObject({
      'ops.operation': 'self_heal_apply',
      'ops.dryRun': true,
      'ops.selectedFixCount': 1,
      'ops.appliedCount': 0,
      'ops.automaticDestructiveRetry': false,
    });
    expect(attributesFor('apply-preview')).not.toHaveProperty('ops.applied');
    expect(attributesFor('apply-applied')).toMatchObject({
      'ops.dryRun': false,
      'ops.selectedFixCount': 1,
      'ops.appliedCount': 1,
    });
    expect(attributesFor('crash-success')).toMatchObject({
      'ops.operation': 'crash_trace',
      'ops.status': 'ready',
      'ops.available': true,
      'ops.ready': true,
      'ops.local': true,
      'ops.mode': 'crashes',
      'ops.eventCount': 1,
    });
    expect(attributesFor('event-success')).toMatchObject({
      'ops.operation': 'event_watch',
      'ops.mode': 'query',
      'ops.eventCount': 2,
    });
    expect(attributesFor('sandbox-unavailable')).toMatchObject({
      'ops.operation': 'sandbox_exec',
      'ops.status': 'unsupported',
      'ops.available': false,
      'ops.ready': false,
      'ops.executed': false,
      'ops.requirementCount': 1,
    });
    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'ops.observation': 'tool_operation',
      'ops.outcome': 'ok',
    });
    for (const key of [
      'ops.status', 'ops.mode', 'ops.available', 'ops.ready', 'ops.executed',
      'ops.applied', 'ops.dryRun', 'ops.local', 'ops.mutationRequired',
      'ops.automaticDestructiveRetry', 'ops.fixCount', 'ops.selectedFixCount',
      'ops.appliedCount', 'ops.eventCount', 'ops.requirementCount',
    ]) {
      expect(malformed).not.toHaveProperty(key);
    }
    expect(attributesFor('error')).toMatchObject({
      'ops.tool': 'event_watch',
      'ops.outcome': 'error',
      'ops.resultCode': 'INVALID_INPUT',
      'ops.durationMs': 8,
    });
    expect(attributesFor('error')).not.toHaveProperty('ops.eventCount');

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded ops traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'ops-trace-test', clientName: 'ops-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const crash = await registry.invoke('crash_trace', {}, traceContext);
    const missingFilter = await registry.invoke('event_watch', {}, traceContext);
    expect(crash.isError).not.toBe(true);
    expect(missingFilter.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['ops.observation'] === 'tool_operation');
    expect(entries).toHaveLength(2);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['ops.tool'] === tool)?.attributes;
    expect(attributesFor('crash_trace')).toMatchObject({
      'ops.operation': 'crash_trace',
      'ops.outcome': 'ok',
      'ops.status': 'ready',
      'ops.available': true,
      'ops.ready': true,
      'ops.local': true,
      'ops.mode': 'crashes',
    });
    expect(attributesFor('crash_trace')?.['ops.eventCount']).toBeGreaterThan(0);
    expect(attributesFor('event_watch')).toMatchObject({
      'ops.operation': 'event_watch',
      'ops.outcome': 'error',
      'ops.resultCode': 'INVALID_INPUT',
    });
  });
});

describe('response, skill-import and debug-session operation tool traces (#136)', () => {
  it('records bounded support traces and swallows malformed shapes and leaks', () => {
    const traceProjection = projection(32);
    const raw = {
      workspaceId: 'RAW_SUPPORT_WORKSPACE_SHOULD_NOT_LEAK',
      sourcePath: 'RAW_SUPPORT_SOURCE_PATH_SHOULD_NOT_LEAK',
      skillName: 'RAW_SUPPORT_SKILL_NAME_SHOULD_NOT_LEAK',
      skillContent: 'RAW_SUPPORT_SKILL_CONTENT_SHOULD_NOT_LEAK',
      canonicalSkillId: 'RAW_SUPPORT_CANONICAL_ID_SHOULD_NOT_LEAK',
      installTarget: 'RAW_SUPPORT_INSTALL_TARGET_SHOULD_NOT_LEAK',
      endpoint: 'RAW_SUPPORT_ENDPOINT_SHOULD_NOT_LEAK',
      reason: 'RAW_SUPPORT_REASON_SHOULD_NOT_LEAK',
      requirement: 'RAW_SUPPORT_REQUIREMENT_SHOULD_NOT_LEAK',
      status: 'RAW_SUPPORT_STATUS_SHOULD_NOT_LEAK',
      mode: 'RAW_SUPPORT_MODE_SHOULD_NOT_LEAK',
    };
    const record = (overrides: Partial<Parameters<typeof recordSupportOperationTrace>[0]>): void => {
      recordSupportOperationTrace({
        projection: traceProjection,
        toolName: 'response_mode',
        traceContext: { traceId: TRACE_ID },
        callId: 'support-default',
        isError: false,
        resultCode: 'SUCCESS',
        durationMs: 1,
        result: {},
        ...overrides,
      });
    };

    record({
      callId: 'response-verbose',
      toolName: 'response_mode',
      durationMs: 2,
      result: {
        mode: 'verbose', omittedDetailsRemainFetchable: true, continuationSupported: true,
        rawMode: raw.mode,
      },
    });
    record({
      callId: 'response-malformed',
      toolName: 'response_mode',
      result: {
        mode: raw.mode, omittedDetailsRemainFetchable: raw.mode, continuationSupported: raw.mode,
      },
    });
    record({
      callId: 'import-preview',
      toolName: 'skills_import',
      durationMs: 3,
      result: {
        tool: 'skills_import', status: 'ready', available: true, ready: true,
        workspaceId: raw.workspaceId, sourcePath: raw.sourcePath,
        target: 'unified-mpc', canonicalSkillId: raw.canonicalSkillId,
        replacedExisting: false, skill: { name: raw.skillName, content: raw.skillContent },
        dryRun: true, executed: false, imported: false,
      },
    });
    record({
      callId: 'import-applied',
      toolName: 'skills_import',
      durationMs: 4,
      result: {
        tool: 'skills_import', status: 'ready', available: true, ready: true,
        workspaceId: raw.workspaceId, sourcePath: raw.sourcePath,
        target: 'unified-mpc', canonicalSkillId: raw.canonicalSkillId,
        replacedExisting: true, dryRun: false, executed: true, imported: true,
        install: { target: raw.installTarget, path: raw.sourcePath },
      },
    });
    record({
      callId: 'debug-attach-unavailable',
      toolName: 'debug_attach',
      durationMs: 5,
      result: {
        tool: 'debug_attach', status: 'needs_setup', available: false, ready: false, executed: false,
        requirements: [raw.requirement, 'raw requirement two'], endpoint: raw.endpoint,
      },
    });
    record({
      callId: 'debug-step-error',
      toolName: 'debug_step',
      isError: true,
      resultCode: 'INVALID_INPUT',
      durationMs: 6,
      result: { tool: 'debug_step', endpoint: raw.endpoint, reason: raw.reason },
    });
    record({
      callId: 'malformed',
      toolName: 'debug_step',
      result: {
        status: raw.status, mode: raw.mode, available: raw.status, ready: raw.status,
        executed: raw.status, imported: raw.status, dryRun: raw.status,
        replacedExisting: raw.status, omittedDetailsRemainFetchable: raw.status,
        continuationSupported: raw.status, requirements: raw.requirement,
      },
    });
    record({ callId: 'unrelated-tool', toolName: 'workspace_context', result: { mode: 'verbose' } });
    record({ callId: 'invalid-context', traceContext: undefined });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(7);
    const attributesFor = (callId: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.context.toolCallId === callId)?.attributes;
    expect(attributesFor('response-verbose')).toMatchObject({
      'support.observation': 'tool_operation',
      'support.tool': 'response_mode',
      'support.operation': 'response_mode',
      'support.outcome': 'ok',
      'support.durationMs': 2,
      'support.mode': 'verbose',
      'support.omittedDetailsRemainFetchable': true,
      'support.continuationSupported': true,
    });
    expect(attributesFor('response-malformed')).toMatchObject({
      'support.observation': 'tool_operation',
      'support.outcome': 'ok',
    });
    for (const key of ['support.mode', 'support.omittedDetailsRemainFetchable', 'support.continuationSupported']) {
      expect(attributesFor('response-malformed')).not.toHaveProperty(key);
    }
    expect(attributesFor('import-preview')).toMatchObject({
      'support.operation': 'skills_import',
      'support.status': 'ready',
      'support.available': true,
      'support.ready': true,
      'support.dryRun': true,
      'support.executed': false,
      'support.imported': false,
      'support.replacedExisting': false,
    });
    expect(attributesFor('import-applied')).toMatchObject({
      'support.dryRun': false,
      'support.executed': true,
      'support.imported': true,
      'support.replacedExisting': true,
    });
    expect(attributesFor('debug-attach-unavailable')).toMatchObject({
      'support.operation': 'debug_attach',
      'support.status': 'needs_setup',
      'support.available': false,
      'support.ready': false,
      'support.executed': false,
      'support.requirementCount': 2,
    });
    expect(attributesFor('debug-step-error')).toMatchObject({
      'support.operation': 'debug_step',
      'support.outcome': 'error',
      'support.resultCode': 'INVALID_INPUT',
      'support.durationMs': 6,
    });
    expect(attributesFor('debug-step-error')).not.toHaveProperty('support.requirementCount');

    const malformed = attributesFor('malformed');
    expect(malformed).toMatchObject({
      'support.observation': 'tool_operation',
      'support.outcome': 'ok',
    });
    for (const key of [
      'support.status', 'support.mode', 'support.available', 'support.ready',
      'support.executed', 'support.imported', 'support.dryRun', 'support.replacedExisting',
      'support.omittedDetailsRemainFetchable', 'support.continuationSupported',
      'support.requirementCount',
    ]) {
      expect(malformed).not.toHaveProperty(key);
    }

    const serialized = JSON.stringify(entries);
    for (const sentinel of Object.values(raw)) expect(serialized).not.toContain(sentinel);

    expect(() => record({
      callId: 'broken-projection',
      projection: {
        ...projection(),
        record: () => { throw new Error('projection failed'); },
      },
    })).not.toThrow();
  });

  it('records bounded support traces through the registry', async () => {
    const traceProjection = projection(64);
    const actor: FileActor = { clientId: 'support-trace-test', clientName: 'support-trace-test' };
    const services = createRuntimeSuccessServices([]) as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: process.cwd() }),
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      traceProjection,
    });
    const traceContext = { traceId: TRACE_ID, traceParent: TRACE_PARENT };
    const mode = await registry.invoke('response_mode', {}, traceContext);
    const attach = await registry.invoke('debug_attach', {}, traceContext);
    const step = await registry.invoke('debug_step', {}, traceContext);
    const importError = await registry.invoke('skills_import', {}, traceContext);
    expect(mode.isError).not.toBe(true);
    expect(attach.isError).not.toBe(true);
    expect(step.isError).not.toBe(true);
    expect(importError.isError).toBe(true);

    const entries = traceProjection.byTraceId(TRACE_ID)
      .filter((entry) => entry.attributes?.['support.observation'] === 'tool_operation');
    expect(entries).toHaveLength(4);
    const attributesFor = (tool: string): Record<string, unknown> | undefined => entries
      .find((entry) => entry.attributes?.['support.tool'] === tool)?.attributes;
    expect(attributesFor('response_mode')).toMatchObject({
      'support.operation': 'response_mode',
      'support.outcome': 'ok',
      'support.mode': 'normal',
      'support.omittedDetailsRemainFetchable': true,
      'support.continuationSupported': true,
    });
    expect(attributesFor('debug_attach')).toMatchObject({
      'support.operation': 'debug_attach',
      'support.outcome': 'ok',
      'support.status': 'needs_setup',
      'support.available': false,
      'support.ready': false,
      'support.executed': false,
    });
    expect(attributesFor('debug_step')).toMatchObject({
      'support.operation': 'debug_step',
      'support.outcome': 'ok',
      'support.status': 'needs_setup',
    });
    expect(attributesFor('skills_import')).toMatchObject({
      'support.operation': 'skills_import',
      'support.outcome': 'error',
      'support.resultCode': 'INVALID_INPUT',
    });
  });
});
