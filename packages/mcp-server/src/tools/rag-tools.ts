import { appError, err, ok } from '@unified-mpc/domain';
import { defineTool, missingService, traceMetadataForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';
import {
  ragAdoptLegacyIndexSchema,
  ragCancelIndexSchema,
  ragCodeBlastRadiusSchema,
  ragCodeContextSchema,
  ragCodeIndexSchema,
  ragCodeReconcileSchema,
  ragCodeSearchSchema,
  ragForgetSchema,
  ragGetEventSchema,
  ragIndexJobListSchema,
  ragIndexStatusSchema,
  ragMemoryReconcileSchema,
  ragPreEditContextSchema,
  ragRecallSchema,
  ragRememberSchema,
  ragResolveConstraintSchema,
  workspaceMemoryRecordSchema,
} from './schemas.js';

const readOnly = {
  permission: 'READ' as const,
  annotations: { readOnlyHint: true, destructiveHint: false },
};

const safeWrite = {
  permission: 'WRITE' as const,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

const DEFAULT_INDEX_JOB_LIST_LIMIT = 20;

export function ragTools(context: McpToolContext): McpToolDefinition[] {
  return [
    defineTool({
      name: 'rag_recall',
      description: 'Recall persistent context from the parent-owned native Thai-RAG provider, isolated to one canonical workspace.',
      ...readOnly,
      inputSchema: ragRecallSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.ragRecall === undefined
        ? missingService()
        : context.ragRecall(input.workspaceId, input.query, input.category, input.limit, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_remember',
      description: 'Persist one selective durable memory in the parent-owned native Thai-RAG provider, tagged to one canonical workspace. Do not use this for automatic conversation capture.',
      ...safeWrite,
      inputSchema: ragRememberSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.ragRemember === undefined
        ? missingService()
        : context.ragRemember(input.workspaceId, input.content, input.category, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'workspace_memory_record',
      description: 'Record a concise workspace-scoped decision, constraint, preference, or work note in native Thai-RAG. Writes are explicit and selective.',
      ...safeWrite,
      inputSchema: workspaceMemoryRecordSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'workspace_memory_record', {
            name: input.name,
            observations: input.observations,
            ...(input.category === undefined ? {} : { category: input.category }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_forget',
      description: 'Delete one obsolete native Thai-RAG memory by ID for the selected canonical workspace. This is destructive and remains approval-guarded.',
      permission: 'DANGEROUS',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: ragForgetSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'forget', { memory_id: input.memoryId }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_pre_edit_context',
      description: 'Retrieve native Thai-RAG architectural constraints and code context for a development artifact before editing it.',
      ...readOnly,
      inputSchema: ragPreEditContextSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'pre_edit_context', {
            file_path: input.filePath,
            ...(input.proposedSymbol === undefined ? {} : { proposed_symbol: input.proposedSymbol }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_code_search',
      description: 'Search indexed code through native Thai-RAG within one canonical workspace.',
      ...readOnly,
      inputSchema: ragCodeSearchSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'code_search', {
            query: input.query,
            ...(input.topK === undefined ? {} : { top_k: input.topK }),
            ...(input.pathFilter === undefined ? {} : { path_filter: input.pathFilter }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_code_context',
      description: 'Retrieve enclosing code context from native Thai-RAG for one file and line in the selected workspace.',
      ...readOnly,
      inputSchema: ragCodeContextSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'code_context', {
            file_path: input.filePath,
            line_number: input.lineNumber,
            ...(input.window === undefined ? {} : { window: input.window }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_code_blast_radius',
      description: 'Analyze native Thai-RAG code graph callers and impacted files for one symbol within the selected workspace.',
      ...readOnly,
      inputSchema: ragCodeBlastRadiusSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'code_blast_radius', {
            symbol_name: input.symbolName,
            ...(input.maxDepth === undefined ? {} : { max_depth: input.maxDepth }),
            ...(input.includeHeuristic === undefined
              ? {}
              : { include_heuristic: input.includeHeuristic }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_adopt_legacy_index',
      description: 'Validate and optionally adopt a complete legacy Thai-RAG index as the first active generation for one canonical workspace. Defaults to dry-run and never re-embeds code.',
      ...safeWrite,
      inputSchema: ragAdoptLegacyIndexSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'adopt_legacy_index', {
            dry_run: input.dryRun !== false,
            ...(input.legacyEmbeddingProfileFingerprint === undefined ? {} : {
              legacy_embedding_profile_fingerprint: input.legacyEmbeddingProfileFingerprint,
            }),
            ...(input.legacyChunkingFingerprint === undefined ? {} : {
              legacy_chunking_fingerprint: input.legacyChunkingFingerprint,
            }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_code_index',
      description: 'Refresh the parent-owned native Thai-RAG code index for one canonical workspace. Background indexing returns a durable provider job ID.',
      ...safeWrite,
      inputSchema: ragCodeIndexSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'code_index', {
            force: input.force === true,
            background: input.background === true,
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_index_status',
      description: 'Read one native Thai-RAG background indexing job status for the selected canonical workspace.',
      ...readOnly,
      inputSchema: ragIndexStatusSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'index_status', { job_id: input.jobId }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_index_job_list',
      description: 'Read the durable Thai-RAG index-job ledger without mutating it. Lists every active job plus the newest terminal jobs with the reuse/embedding counters the row actually recorded, miss reasons, reindex reason, timestamps and sanitized terminal failure text. Active rows are always listed; `limit` bounds terminal rows (default 20, max 200) and `matchingRowCount`/`returned` keep truncation visible. Pre-contract rows are counted as legacy-unavailable, never attributed. Optional `workspaceId` must be a canonical registration UUID. Distinct from rag_index_status (one live provider job) and canonical_index_status (canonical store health). Never exposes provider job ids, provider result payloads, owner ids, owner process identity or raw ledger paths.',
      ...readOnly,
      inputSchema: ragIndexJobListSchema,
      handler: async (input) => {
        const list = context.services?.ragIndexJobList;
        if (list === undefined) return missingService();
        try {
          const listing = await list({
            ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
            limit: input.limit ?? DEFAULT_INDEX_JOB_LIST_LIMIT,
          });
          return ok({
            scope: 'index-jobs',
            totalRowCount: listing.totalRowCount,
            matchingRowCount: listing.matchingRowCount,
            legacyRowCount: listing.legacyRowCount,
            returned: listing.jobs.length,
            jobs: listing.jobs,
          });
        } catch {
          // A ledger error can name a local path; keep the response fixed.
          return err(appError('INTERNAL_ERROR', 'Index job ledger could not be read', true));
        }
      },
    }),
    defineTool({
      name: 'rag_cancel_index',
      description: 'Request cancellation of one parent-owned native Thai-RAG background indexing job in the selected canonical workspace.',
      ...safeWrite,
      inputSchema: ragCancelIndexSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'cancel_index', { job_id: input.jobId }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_resolve_constraint',
      description: 'Close one recorded native Thai-RAG constraint whose condition no longer holds, with who/when/why/evidence. The turn stays recallable with its closure trail; other still-open constraints on the same file keep blocking.',
      ...safeWrite,
      inputSchema: ragResolveConstraintSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'resolve_event', {
            turn_id: input.turnId,
            resolution: input.resolution,
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
            ...(input.resolvedBy === undefined ? {} : { resolved_by: input.resolvedBy }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_get_event',
      description: 'Read one recorded native Thai-RAG event and its constraint-closure trail by id, including who closed it, when, why and with what evidence.',
      ...readOnly,
      inputSchema: ragGetEventSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'get_event', { turn_id: input.turnId }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_memory_reconcile',
      description: 'Report or replay the durable vector outbox for one canonical workspace, so a memory or recorded event whose vector write never completed becomes vector-searchable again. Defaults to dry-run.',
      ...safeWrite,
      inputSchema: ragMemoryReconcileSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'memory_reconcile', {
            dry_run: input.dryRun !== false,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'rag_code_reconcile',
      description: 'Report or repair safe drift in the active native Thai-RAG code-index generation for one canonical workspace. Defaults to dry-run.',
      ...safeWrite,
      inputSchema: ragCodeReconcileSchema,
      handler: async (input, signal, _authorization, budget, executionContext) => context.nativeRagCall === undefined
        ? missingService()
        : context.nativeRagCall(input.workspaceId, 'code_reconcile', { dry_run: input.dryRun !== false }, signal, budget, traceMetadataForContext(executionContext?.traceContext)),
    }),
  ];
}
