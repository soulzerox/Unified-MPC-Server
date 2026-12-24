import {
  isTraceId,
  parseTraceparent,
  sanitizeTraceAttributes,
  type TraceAttributeValue,
  type TraceContext,
  type TraceProjection,
} from '@unified-mpc/domain';

/**
 * Bounded RAG/context/code-evidence contribution trace observation (#136).
 *
 * Records only allowlisted scalar metrics (counts/booleans) and the tool name.
 * Raw snippets, queries, paths and error text never enter trace attributes;
 * `sanitizeTraceAttributes` is the final guard. Observability failures are
 * swallowed so trace projection can never block core tool work.
 */

export type ContributionKind = 'rag' | 'context' | 'code_evidence';

const CONTEXT_CONTRIBUTION_TOOLS = new Set([
  'workspace_context',
  'workspace_context_continue',
  'workspace_full_scan',
  'workspace_full_scan_continue',
  'workspace_snapshot',
  'search_all',
  'read_many_files',
  'context_broker_snapshot',
  'context_broker_select_evidence',
  'context_broker_fresh_evidence',
  'context_broker_lineage',
]);

const CODE_EVIDENCE_TOOLS = new Set([
  'code_query',
  'code_impact',
  'code_review_evidence',
]);

const ARRAY_COUNT_KEYS = [
  'files',
  'matches',
  'symbols',
  'jobs',
  'items',
  'results',
  'paths',
  'targets',
  'leads',
  'evidenceRefs',
  'capsules',
  'leases',
] as const;

const SCALAR_METRIC_KEYS = [
  'scannedFiles',
  'matchedFiles',
  'totalMatches',
  'totalFiles',
  'failedFiles',
  'scannedWorkspaces',
  'totalRowCount',
  'matchingRowCount',
  'returned',
  'hasMore',
  'truncated',
  'truncatedByTailWindow',
  'available',
  'ready',
] as const;

const MAX_CONTRIBUTION_METRICS = 16;

export function contributionKindForTool(toolName: string): ContributionKind | undefined {
  if (toolName.startsWith('rag_')) return 'rag';
  if (CONTEXT_CONTRIBUTION_TOOLS.has(toolName)) return 'context';
  if (CODE_EVIDENCE_TOOLS.has(toolName)) return 'code_evidence';
  return undefined;
}

function contributionMetrics(value: unknown): Record<string, TraceAttributeValue> {
  const metrics: Record<string, TraceAttributeValue> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return metrics;
  const record = value as Record<string, unknown>;
  let count = 0;
  for (const key of ARRAY_COUNT_KEYS) {
    if (count >= MAX_CONTRIBUTION_METRICS) break;
    const entry = record[key];
    if (Array.isArray(entry)) {
      metrics[`contribution.${key}`] = entry.length;
      count += 1;
    }
  }
  for (const key of SCALAR_METRIC_KEYS) {
    if (count >= MAX_CONTRIBUTION_METRICS) break;
    const entry = record[key];
    if (typeof entry === 'boolean') {
      metrics[`contribution.${key}`] = entry;
      count += 1;
    } else if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) {
      metrics[`contribution.${key}`] = entry;
      count += 1;
    }
  }
  return metrics;
}

export interface RecordContributionTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly result: unknown;
}

export function recordContributionTrace(options: RecordContributionTraceOptions): void {
  const kind = contributionKindForTool(options.toolName);
  if (kind === undefined) return;
  const traceId = options.traceContext?.traceId;
  if (!isTraceId(traceId)) return;
  const parsedParent = options.traceContext?.traceParent === undefined
    ? undefined
    : parseTraceparent(options.traceContext.traceParent);
  const context: TraceContext = {
    traceId,
    ...(parsedParent === undefined ? {} : { parentSpanId: parsedParent.parentId }),
    ...(options.workspaceId === undefined || options.workspaceId.trim().length === 0
      ? {}
      : { workspaceId: options.workspaceId }),
    toolCallId: options.callId,
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'contribution.kind': kind,
    'contribution.tool': options.toolName,
    'contribution.status': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'contribution.resultCode': options.resultCode } : {}),
    ...contributionMetrics(options.result),
  };
  try {
    options.projection.record({
      context,
      timestampMs: Date.now(),
      attributes: sanitizeTraceAttributes(attributes),
    });
  } catch {
    // Trace observation is best-effort and never blocks core work.
  }
}
