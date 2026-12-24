import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { createTraceProjection, ok, type TraceProjection } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import { createMcpServer } from './server.js';
import { ToolRegistry, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';
import { contributionKindForTool, recordContributionTrace } from './trace-contribution.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const TRACE_PARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

function projection(): TraceProjection {
  return createTraceProjection({
    buffer: { capacity: 10 },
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
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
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
    expect(entries[0]?.context.toolCallId).toEqual(expect.any(String));
    const serialized = JSON.stringify(entries[0]);
    expect(serialized).not.toContain('RAW_SOURCE_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('secret-file.ts');
    expect(serialized).not.toContain('needle');
  });

  it('ignores malformed trace ids and never lets projection failures block the tool', async () => {
    const invalidTrace = projection();
    await expect(ragRegistry(invalidTrace).invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'needle',
    }, { traceId: 'not-a-trace-id' })).resolves.not.toMatchObject({ isError: true });
    expect(invalidTrace.size).toBe(0);

    const broken: TraceProjection = {
      ...projection(),
      record(): void { throw new Error('projection failed'); },
    };
    await expect(ragRegistry(broken).invoke('rag_code_search', {
      workspaceId: WORKSPACE_ID,
      query: 'needle',
    }, { traceId: TRACE_ID })).resolves.not.toMatchObject({ isError: true });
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
      requestScope: { sessionId: 'server-trace-session', transport: 'stdio', traceId: TRACE_ID },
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
      });
      expect(response.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      context: { traceId: TRACE_ID, workspaceId: WORKSPACE_ID },
      attributes: {
        'contribution.kind': 'rag',
        'contribution.tool': 'rag_code_search',
        'contribution.matches': 1,
        'contribution.totalMatches': 1,
        'contribution.truncated': false,
      },
    });
  });
});
