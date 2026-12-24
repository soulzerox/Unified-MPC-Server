import { describe, expect, it } from 'vitest';
import { createTraceProjection, ok, type TraceProjection } from '@unified-mpc/domain';
import { ToolRegistry, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';
import { contributionKindForTool } from './trace-contribution.js';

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
});
