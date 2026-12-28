import {
  containsControlCharacters,
  containsUnpairedSurrogate,
  createTraceSpanId,
  isTraceId,
  MAX_TRACE_CONTEXT_FIELD_LENGTH,
  parseTraceparent,
  sanitizeTraceAttributes,
  truncateTraceString,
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

import type { ResourceAdmissionDecision } from '@unified-mpc/workspace';

export type ContributionKind = 'rag' | 'context' | 'code_evidence' | 'memory';

const MEMORY_CONTRIBUTION_TOOLS = new Set([
  'working_memory_search',
  'working_memory_record',
  'workspace_memory_record',
]);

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
  'selected',
  'omitted',
  'freshEvidenceRefs',
  'staleEvidenceRefIds',
  'targets',
  'changes',
  'missingPaths',
  'unparsedPaths',
  'unrecordedPaths',
  'callsUnrecordedPaths',
  'unresolvedPaths',
  'leads',
  'dependents',
  'symbols',
  'matches',
  'files',
  'jobs',
  'items',
  'results',
  'paths',
  'evidenceRefs',
  'capsules',
  'leases',
  'calls',
  'references',
  'imports',
  'callees',
  'heritage',
  'warnings',
] as const;

const SCALAR_METRIC_KEYS = [
  'totalTokens',
  'budget',
  'overBudget',
  'scannedFiles',
  'matchedFiles',
  'totalMatches',
  'totalFiles',
  'failedFiles',
  'scannedWorkspaces',
  'totalRowCount',
  'matchingRowCount',
  'fileCount',
  'symbolCount',
  'unparsedCount',
  'returned',
  'hasMore',
  'truncated',
  'missingTruncated',
  'unparsedTruncated',
  'unrecordedTruncated',
  'callsUnrecordedTruncated',
  'unresolvedTruncated',
  'truncatedByTailWindow',
  'callsRecorded',
  'importsPresent',
  'skeletonPresent',
  'calleesPresent',
  'available',
  'ready',
] as const;

/** Known result envelopes whose counts live one level below the response root. */
const NESTED_METRIC_CONTAINERS = ['changeSet', 'impact', 'evidence'] as const;
const MAX_CONTRIBUTION_METRICS = 16;

export function contributionKindForTool(toolName: string): ContributionKind | undefined {
  if (toolName.startsWith('rag_')) return 'rag';
  if (MEMORY_CONTRIBUTION_TOOLS.has(toolName)) return 'memory';
  if (CONTEXT_CONTRIBUTION_TOOLS.has(toolName)) return 'context';
  if (CODE_EVIDENCE_TOOLS.has(toolName)) return 'code_evidence';
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectContributionMetrics(
  record: Record<string, unknown>,
  prefix: string,
  metrics: Record<string, TraceAttributeValue>,
  state: { count: number },
): void {
  for (const key of ARRAY_COUNT_KEYS) {
    if (state.count >= MAX_CONTRIBUTION_METRICS) return;
    const entry = record[key];
    if (Array.isArray(entry)) {
      metrics[`contribution.${prefix}${key}`] = entry.length;
      state.count += 1;
    }
  }
  for (const key of SCALAR_METRIC_KEYS) {
    if (state.count >= MAX_CONTRIBUTION_METRICS) return;
    const entry = record[key];
    // `token` substrings are dropped by sanitizeTraceAttributes as secret-shaped,
    // so the context selection token total is recorded under a neutral safe name.
    const metricKey = key === 'totalTokens' ? 'contextUnitsUsed' : key;
    if (typeof entry === 'boolean') {
      metrics[`contribution.${prefix}${metricKey}`] = entry;
      state.count += 1;
    } else if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) {
      metrics[`contribution.${prefix}${metricKey}`] = entry;
      state.count += 1;
    }
  }
}

function contributionMetrics(value: unknown): Record<string, TraceAttributeValue> {
  const metrics: Record<string, TraceAttributeValue> = {};
  if (!isRecord(value)) return metrics;
  const state = { count: 0 };
  collectContributionMetrics(value, '', metrics, state);
  for (const containerKey of NESTED_METRIC_CONTAINERS) {
    if (state.count >= MAX_CONTRIBUTION_METRICS) break;
    const nested = value[containerKey];
    if (isRecord(nested)) {
      collectContributionMetrics(nested, `${containerKey}.`, metrics, state);
    }
  }
  // `mapResult` wraps bare array results (for example context_broker_lineage)
  // as `{ value: [...] }`; count the wrapped entries without copying contents.
  if (state.count < MAX_CONTRIBUTION_METRICS && Array.isArray(value.value)) {
    metrics['contribution.valueEntries'] = value.value.length;
  }
  return metrics;
}

export interface RecordContributionTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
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
  const parentSpanId = parsedParent !== undefined && parsedParent.traceId === traceId
    ? parsedParent.parentId
    : undefined;
  const workspaceId = boundedTraceContextRef(options.workspaceId);
  const toolCallId = boundedTraceContextRef(options.callId);
  const context: TraceContext = {
    traceId,
    spanId: createTraceSpanId(),
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'contribution.kind': kind,
    'contribution.tool': safeToolName(options.toolName),
    'contribution.status': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'contribution.resultCode': boundedTraceCode(options.resultCode) } : {}),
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

/**
 * Bounded heavy-job queue wait/RSS trace observation (#136).
 *
 * Queue status already carries the stored trace id of each queued/running job
 * and a bounded admission snapshot. Record only allowlisted scalars/enums; job
 * ids, owners, workspace request text and result payloads never enter trace
 * attributes. Each observation is best-effort so projection failures never
 * block diagnostics.
 */

const RUNTIME_OBSERVATION_TOOL = 'heavy_job_queue_status';
const MAX_RUNTIME_ENTRY_OBSERVATIONS = 20;
const RUNTIME_PRESSURE_STATES = new Set(['normal', 'elevated', 'critical']);

export interface RecordRuntimeObservationOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly result: unknown;
}

function parentSpanIdFor(traceContext: RecordRuntimeObservationOptions['traceContext'], traceId: string): string | undefined {
  const parsed = traceContext?.traceParent === undefined ? undefined : parseTraceparent(traceContext.traceParent);
  return parsed !== undefined && parsed.traceId === traceId ? parsed.parentId : undefined;
}

function putNonNegativeInteger(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
): void {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    attributes[key] = value;
  }
}

function putFiniteNumber(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
): void {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    attributes[key] = value;
  }
}

function putBoolean(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
): void {
  if (typeof value === 'boolean') attributes[key] = value;
}

function recordSafely(
  projection: TraceProjection,
  context: TraceContext,
  attributes: Record<string, TraceAttributeValue>,
): void {
  try {
    projection.record({
      context,
      timestampMs: Date.now(),
      attributes: sanitizeTraceAttributes(attributes),
    });
  } catch {
    // Trace observation is best-effort and never blocks core work.
  }
}

/**
 * Bounds a context ref before it enters a validated trace context. Invalid
 * control/surrogate values are dropped so one bad ref cannot make the
 * projection reject and silently lose the whole observation.
 */
function boundedTraceContextRef(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0
    || containsControlCharacters(trimmed)
    || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, MAX_TRACE_CONTEXT_FIELD_LENGTH).trim();
}

/** Bounds fence-admitted goal identity before it enters a validated trace context. */
function boundedGoalTraceContext(
  goalId: string | undefined,
  executionGeneration: number | undefined,
): Pick<TraceContext, 'goalId' | 'executionGeneration'> {
  const boundedGoalId = boundedTraceContextRef(goalId);
  const boundedGeneration = Number.isSafeInteger(executionGeneration) && (executionGeneration ?? -1) >= 0
    ? executionGeneration
    : undefined;
  return {
    ...(boundedGoalId === undefined ? {} : { goalId: boundedGoalId }),
    ...(boundedGeneration === undefined ? {} : { executionGeneration: boundedGeneration }),
  };
}

function queueObservationAttributes(
  options: RecordRuntimeObservationOptions,
  result: Record<string, unknown> | undefined,
  entries: readonly unknown[] | undefined,
): Record<string, TraceAttributeValue> {
  const attributes: Record<string, TraceAttributeValue> = {
    'runtime.observation': 'heavy_job_queue_status',
    'runtime.tool': options.toolName,
    'runtime.status': options.isError ? 'error' : 'ok',
  };
  if (options.isError) attributes['runtime.resultCode'] = boundedTraceCode(options.resultCode);
  if (result !== undefined) {
    putNonNegativeInteger(attributes, 'runtime.queueDepth', result.queueDepth);
    putNonNegativeInteger(attributes, 'runtime.live', result.live);
    putNonNegativeInteger(attributes, 'runtime.queued', result.queued);
    putNonNegativeInteger(attributes, 'runtime.running', result.running);
    putBoolean(attributes, 'runtime.truncated', result.truncated);
    if (entries !== undefined) {
      attributes['runtime.entries'] = entries.length;
      attributes['runtime.observedEntries'] = Math.min(entries.length, MAX_RUNTIME_ENTRY_OBSERVATIONS);
    }
    const admission = isRecord(result.admission) ? result.admission : undefined;
    if (admission !== undefined) {
      for (const key of [
        'activeCost',
        'activeOperations',
        'activeHeavyOperations',
        'maxHeavyOperations',
        'effectiveMaxHeavyOperations',
        'effectiveGlobalCost',
        'rejected',
      ] as const) {
        putNonNegativeInteger(attributes, `runtime.${key}`, admission[key]);
      }
      const pressureState = admission.pressureState;
      if (typeof pressureState === 'string' && RUNTIME_PRESSURE_STATES.has(pressureState)) {
        attributes['runtime.pressureState'] = pressureState;
      }
      const pressure = isRecord(admission.pressure) ? admission.pressure : undefined;
      if (pressure !== undefined) {
        putNonNegativeInteger(attributes, 'runtime.totalMemoryBytes', pressure.totalMemoryBytes);
        putNonNegativeInteger(attributes, 'runtime.availableMemoryBytes', pressure.availableMemoryBytes);
        putNonNegativeInteger(attributes, 'runtime.processRssBytes', pressure.processRssBytes);
        putFiniteNumber(attributes, 'runtime.availableRatio', pressure.availableRatio);
      }
      const cpu = isRecord(admission.cpu) ? admission.cpu : undefined;
      if (cpu !== undefined) {
        putFiniteNumber(attributes, 'runtime.loadAverage1m', cpu.loadAverage1m);
        putNonNegativeInteger(attributes, 'runtime.cpuCount', cpu.cpuCount);
        putFiniteNumber(attributes, 'runtime.loadPerCore', cpu.loadPerCore);
      }
    }
  }
  return attributes;
}

function entryObservationAttributes(entry: Record<string, unknown>): Record<string, TraceAttributeValue> {
  const attributes: Record<string, TraceAttributeValue> = {
    'runtime.observation': 'heavy_job_queue_entry',
    'runtime.jobState': entry.state === 'queued' || entry.state === 'running' ? entry.state : 'unknown',
  };
  putNonNegativeInteger(attributes, 'runtime.position', entry.position);
  putNonNegativeInteger(attributes, 'runtime.attempt', entry.attempt);
  putNonNegativeInteger(attributes, 'runtime.cost', entry.cost);
  putBoolean(attributes, 'runtime.blocking', entry.blocking);
  putNonNegativeInteger(attributes, 'runtime.waitedMs', entry.waitedMs);
  putNonNegativeInteger(attributes, 'runtime.runningMs', entry.runningMs);
  putNonNegativeInteger(attributes, 'runtime.effectiveRank', entry.effectiveRank);
  putBoolean(attributes, 'runtime.aged', entry.aged);
  return attributes;
}

export function recordRuntimeObservation(options: RecordRuntimeObservationOptions): void {
  if (options.toolName !== RUNTIME_OBSERVATION_TOOL) return;
  const result = isRecord(options.result) ? options.result : undefined;
  const entries = result !== undefined && Array.isArray(result.entries) ? result.entries : undefined;

  const traceId = options.traceContext?.traceId;
  const workspaceId = boundedTraceContextRef(options.workspaceId);
  if (isTraceId(traceId)) {
    const parentSpanId = parentSpanIdFor(options.traceContext, traceId);
    const toolCallId = boundedTraceContextRef(options.callId);
    const context: TraceContext = {
      traceId,
      spanId: createTraceSpanId(),
      ...(parentSpanId === undefined ? {} : { parentSpanId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
    };
    recordSafely(options.projection, context, queueObservationAttributes(options, result, entries));
  }

  if (entries === undefined) return;
  for (const rawEntry of entries.slice(0, MAX_RUNTIME_ENTRY_OBSERVATIONS)) {
    if (!isRecord(rawEntry)) continue;
    const entryTraceId = rawEntry.traceId;
    if (!isTraceId(entryTraceId)) continue;
    const entryWorkspace = boundedTraceContextRef(
      typeof rawEntry.workspaceId === 'string' ? rawEntry.workspaceId : undefined,
    ) ?? workspaceId;
    const context: TraceContext = {
      traceId: entryTraceId,
      spanId: createTraceSpanId(),
      ...(entryWorkspace === undefined ? {} : { workspaceId: entryWorkspace }),
    };
    recordSafely(options.projection, context, entryObservationAttributes(rawEntry));
  }
}

/**
 * Bounded generic tool invocation trace observation (#136).
 *
 * Every completed invocation inside a valid trace records only its tool name,
 * outcome, error code (on error), duration and any fence-admitted goal
 * generation. Inputs, results, target paths and messages never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks tool
 * work.
 */
export interface RecordInvocationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly outcome: 'success' | 'error' | 'cancelled';
  readonly resultCode: string;
  readonly durationMs: number;
}

const SAFE_TOOL_NAME_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const SAFE_TRACE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;

function safeToolName(toolName: string): string {
  return SAFE_TOOL_NAME_PATTERN.test(toolName) ? toolName : 'unknown';
}

function boundedTraceCode(resultCode: string): string {
  const trimmed = resultCode.trim();
  return SAFE_TRACE_CODE_PATTERN.test(trimmed) ? trimmed : 'unknown';
}

function observationTraceContext(
  traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined,
  callId: string,
  workspaceId: string | undefined,
): TraceContext | undefined {
  const traceId = traceContext?.traceId;
  if (!isTraceId(traceId)) return undefined;
  const parentSpanId = parentSpanIdFor(traceContext, traceId);
  const boundedWorkspaceId = boundedTraceContextRef(workspaceId);
  const toolCallId = boundedTraceContextRef(callId);
  return {
    traceId,
    spanId: createTraceSpanId(),
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    ...(boundedWorkspaceId === undefined ? {} : { workspaceId: boundedWorkspaceId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
}

function allowedTraceValue(value: string, allowed: ReadonlySet<string>): string {
  return allowed.has(value) ? value : 'unknown';
}

export function recordInvocationTrace(options: RecordInvocationTraceOptions): void {
  const traceId = options.traceContext?.traceId;
  if (!isTraceId(traceId)) return;
  const parentSpanId = parentSpanIdFor(options.traceContext, traceId);
  const workspaceId = boundedTraceContextRef(options.workspaceId);
  const toolCallId = boundedTraceContextRef(options.callId);
  const context: TraceContext = {
    traceId,
    spanId: createTraceSpanId(),
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'invocation.observation': 'tool_call',
    'invocation.tool': safeToolName(options.toolName),
    'invocation.status': options.outcome,
    ...(options.outcome === 'error' ? { 'invocation.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'invocation.durationMs', options.durationMs);
  recordSafely(options.projection, context, attributes);
}

const GIT_OBSERVATION_TOOLS = new Set([
  'git_status',
  'git_diff',
  'git_log',
  'git',
  'git_publish_preflight',
  'publish_approve',
  'git_publish',
]);
const PUBLISH_APPROVAL_STATES = new Set(['missing', 'pending', 'expired', 'consumed']);

/**
 * Bounded Git tool trace observation (#136).
 *
 * Records only the allowlisted tool name, outcome, duration and bounded result
 * metrics. Repository paths, remotes, branches, commit ids, stdout/stderr,
 * patches, approval ids and error messages never enter trace attributes.
 * Projection failures are swallowed so tracing never blocks Git work.
 */
export interface RecordGitOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addGitResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  toolName: string,
  result: Record<string, unknown>,
): void {
  if (toolName === 'git_status') {
    if (Array.isArray(result.entries)) attributes['git.entries'] = result.entries.length;
    return;
  }
  if (toolName === 'git_diff') {
    putBoolean(attributes, 'git.truncated', result.truncated);
    return;
  }
  if (toolName === 'git_log') {
    if (Array.isArray(result.entries)) attributes['git.entries'] = result.entries.length;
    putBoolean(attributes, 'git.truncated', result.truncated);
    return;
  }
  if (toolName === 'git') {
    putNonNegativeInteger(attributes, 'git.exitCode', result.exitCode);
    return;
  }
  if (toolName === 'git_publish_preflight') {
    putBoolean(attributes, 'git.protectedBranch', result.protectedBranch);
    const runtime = isRecord(result.runtime) ? result.runtime : undefined;
    if (runtime !== undefined) putBoolean(attributes, 'git.runtimeReady', runtime.ready);
    if (typeof result.approval === 'string' && PUBLISH_APPROVAL_STATES.has(result.approval)) {
      attributes['git.approvalState'] = result.approval;
    }
    if (Array.isArray(result.defaultBranches)) attributes['git.defaultBranches'] = result.defaultBranches.length;
    if (Array.isArray(result.targets)) attributes['git.targets'] = result.targets.length;
    if (typeof result.remoteBranchSha === 'string') attributes['git.remoteBranchPresent'] = true;
    else if (result.remoteBranchSha === null) attributes['git.remoteBranchPresent'] = false;
    return;
  }
  if (toolName === 'git_publish' && Array.isArray(result.targets)) {
    attributes['git.targets'] = result.targets.length;
  }
}

export function recordGitOperationTrace(options: RecordGitOperationTraceOptions): void {
  if (!GIT_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'git.observation': 'tool_operation',
    'git.tool': options.toolName,
    'git.status': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'git.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'git.durationMs', options.durationMs);
  if (isRecord(options.result)) addGitResultAttributes(attributes, options.toolName, options.result);
  recordSafely(options.projection, context, attributes);
}

const CODEX_OBSERVATION_TOOLS = new Set([
  'codex_status',
  'codex_run',
  'codex_task_list',
  'codex_task_status',
  'codex_task_logs',
  'codex_stop',
]);
const PROCESS_STATES = new Set([
  'starting',
  'running',
  'exited',
  'failed',
  'stopped',
  'timed_out',
  'termination_unverified',
]);
const ACTIVE_PROCESS_STATES = new Set(['starting', 'running']);
const TERMINAL_PROCESS_STATES = new Set([
  'exited',
  'failed',
  'stopped',
  'timed_out',
  'termination_unverified',
]);

/**
 * Bounded Codex sandbox-worker tool trace observation (#136).
 *
 * Records only allowlisted tool names, outcomes, durations and scalar worker
 * lifecycle metrics. Instructions, executable paths, task/process ids, logs,
 * errors and raw result fields never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks Codex work.
 */
export interface RecordCodexOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addCodexResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  toolName: string,
  result: unknown,
): void {
  const resultRecord = isRecord(result) ? result : undefined;
  if (toolName === 'codex_status' && resultRecord !== undefined) {
    putBoolean(attributes, 'codex.installed', resultRecord.installed);
    putArrayCount(attributes, 'codex.capabilities', resultRecord.capabilities);
    return;
  }
  if (toolName === 'codex_run' && resultRecord !== undefined) {
    putBoolean(
      attributes,
      'codex.taskHandle',
      typeof resultRecord.codexTaskId === 'string' && resultRecord.codexTaskId.length > 0,
    );
    return;
  }
  if (toolName === 'codex_task_status' && resultRecord !== undefined) {
    putAllowedEnum(attributes, 'codex.processState', resultRecord.state, PROCESS_STATES);
    putNonNegativeInteger(attributes, 'codex.exitCode', resultRecord.exitCode);
    putBoolean(attributes, 'codex.hasError', typeof resultRecord.error === 'string' && resultRecord.error.length > 0);
    return;
  }
  if (toolName === 'codex_task_logs' && resultRecord !== undefined) {
    putArrayCount(attributes, 'codex.entries', resultRecord.entries);
    putBoolean(attributes, 'codex.truncated', resultRecord.truncated);
    putNonNegativeInteger(attributes, 'codex.nextSequence', resultRecord.nextSequence);
    return;
  }
  if (toolName === 'codex_task_list') {
    const items = Array.isArray(result)
      ? result
      : resultRecord !== undefined && Array.isArray(resultRecord.value)
        ? resultRecord.value
        : resultRecord !== undefined && Array.isArray(resultRecord.items)
          ? resultRecord.items
          : resultRecord !== undefined && Array.isArray(resultRecord.tasks)
            ? resultRecord.tasks
            : undefined;
    if (items === undefined) return;
    let running = 0;
    let terminal = 0;
    for (const item of items) {
      const process = isRecord(item) && isRecord(item.process) ? item.process : undefined;
      const state = process?.state;
      if (typeof state !== 'string') continue;
      if (ACTIVE_PROCESS_STATES.has(state)) running += 1;
      else if (TERMINAL_PROCESS_STATES.has(state)) terminal += 1;
    }
    attributes['codex.tasks'] = items.length;
    attributes['codex.running'] = running;
    attributes['codex.terminal'] = terminal;
  }
}

export function recordCodexOperationTrace(options: RecordCodexOperationTraceOptions): void {
  if (!CODEX_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'codex.observation': 'tool_operation',
    'codex.tool': options.toolName,
    'codex.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'codex.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'codex.durationMs', options.durationMs);
  addCodexResultAttributes(attributes, options.toolName, options.result);
  recordSafely(options.projection, context, attributes);
}

const PROJECT_COMMAND_OBSERVATION_TOOLS = new Set([
  'project_dev',
  'project_test',
  'project_lint',
  'project_typecheck',
  'project_build',
]);

const PROCESS_OBSERVATION_TOOLS = new Set([
  'process_start',
  'process_list',
  'process_status',
  'process_logs',
  'process_stop',
  ...PROJECT_COMMAND_OBSERVATION_TOOLS,
]);

/**
 * Bounded managed-process tool trace observation (#136).
 *
 * Records only allowlisted tool names, outcomes, durations and scalar process
 * lifecycle metrics. Executables, arguments, working directories, process ids,
 * logs, errors and raw result fields never enter trace attributes. Project
 * command launchers contribute only handle presence and an allowlisted state.
 * Projection failures are swallowed so tracing never blocks process work.
 */
export interface RecordProcessOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addProcessResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  toolName: string,
  result: unknown,
): void {
  const resultRecord = isRecord(result) ? result : undefined;
  if (toolName === 'process_start' && resultRecord !== undefined) {
    putBoolean(
      attributes,
      'process.processHandle',
      typeof resultRecord.processId === 'string' && resultRecord.processId.length > 0,
    );
    return;
  }
  if (PROJECT_COMMAND_OBSERVATION_TOOLS.has(toolName) && resultRecord !== undefined) {
    putBoolean(
      attributes,
      'process.processHandle',
      typeof resultRecord.processId === 'string' && resultRecord.processId.length > 0,
    );
    putAllowedEnum(attributes, 'process.processState', resultRecord.state, PROCESS_STATES);
    return;
  }
  if (toolName === 'process_status' && resultRecord !== undefined) {
    putAllowedEnum(attributes, 'process.processState', resultRecord.state, PROCESS_STATES);
    putNonNegativeInteger(attributes, 'process.exitCode', resultRecord.exitCode);
    putBoolean(attributes, 'process.hasError', typeof resultRecord.error === 'string' && resultRecord.error.length > 0);
    return;
  }
  if (toolName === 'process_logs' && resultRecord !== undefined) {
    putArrayCount(attributes, 'process.entries', resultRecord.entries);
    putBoolean(attributes, 'process.truncated', resultRecord.truncated);
    putNonNegativeInteger(attributes, 'process.nextSequence', resultRecord.nextSequence);
    return;
  }
  if (toolName === 'process_list') {
    const items = Array.isArray(result)
      ? result
      : resultRecord !== undefined && Array.isArray(resultRecord.value)
        ? resultRecord.value
        : resultRecord !== undefined && Array.isArray(resultRecord.items)
          ? resultRecord.items
          : undefined;
    if (items === undefined) return;
    let running = 0;
    let terminal = 0;
    for (const item of items) {
      if (!isRecord(item)) continue;
      const state = item.state;
      if (typeof state !== 'string') continue;
      if (ACTIVE_PROCESS_STATES.has(state)) running += 1;
      else if (TERMINAL_PROCESS_STATES.has(state)) terminal += 1;
    }
    attributes['process.processes'] = items.length;
    attributes['process.running'] = running;
    attributes['process.terminal'] = terminal;
  }
}

export function recordProcessOperationTrace(options: RecordProcessOperationTraceOptions): void {
  if (!PROCESS_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'process.observation': 'tool_operation',
    'process.tool': options.toolName,
    'process.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'process.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'process.durationMs', options.durationMs);
  addProcessResultAttributes(attributes, options.toolName, options.result);
  recordSafely(options.projection, context, attributes);
}

const LSP_OBSERVATION_TOOLS = new Set(['lsp_diagnostics', 'lsp_rename']);
const LSP_RESULT_STATUSES = new Set(['ready', 'needs_setup']);

/**
 * Bounded LSP tool trace observation (#136).
 *
 * Records only allowlisted tool names, outcomes, durations and scalar LSP
 * result metrics. Language-server commands, paths, file names, diagnostics
 * messages, rename edits, errors and raw result fields never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks LSP
 * work.
 */
export interface RecordLspOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addLspResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: unknown,
): void {
  const wrapped = isRecord(result) ? result : undefined;
  const resultRecord = wrapped !== undefined && isRecord(wrapped.value) ? wrapped.value : wrapped;
  if (resultRecord === undefined) return;
  putAllowedEnum(attributes, 'lsp.status', resultRecord.status, LSP_RESULT_STATUSES);
  putBoolean(attributes, 'lsp.available', resultRecord.available);
  putBoolean(attributes, 'lsp.ready', resultRecord.ready);
  putBoolean(attributes, 'lsp.executed', resultRecord.executed);
  putBoolean(attributes, 'lsp.applied', resultRecord.applied);
  putBoolean(attributes, 'lsp.requiresApproval', resultRecord.requiresApproval);
  putNonNegativeInteger(attributes, 'lsp.filesChecked', resultRecord.filesChecked);
  if (Array.isArray(resultRecord.diagnostics)) {
    attributes['lsp.diagnosticsFiles'] = resultRecord.diagnostics.length;
    let diagnosticsCount = 0;
    for (const entry of resultRecord.diagnostics) {
      if (!isRecord(entry)) continue;
      const count = entry.count;
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
        diagnosticsCount += count;
      }
    }
    attributes['lsp.diagnosticsCount'] = diagnosticsCount;
  }
  if (resultRecord.edit !== undefined && resultRecord.edit !== null) {
    attributes['lsp.editPresent'] = true;
  }
}

export function recordLspOperationTrace(options: RecordLspOperationTraceOptions): void {
  if (!LSP_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'lsp.observation': 'tool_operation',
    'lsp.tool': options.toolName,
    'lsp.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'lsp.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'lsp.durationMs', options.durationMs);
  addLspResultAttributes(attributes, options.result);
  recordSafely(options.projection, context, attributes);
}

const GOAL_OBSERVATION_TOOLS = new Set([
  'run_goal',
  'retry_goal_workspace_admission',
  'rebase_goal_workspace',
  'get_goal',
  'checkpoint_goal',
  'finish_goal',
  'cancel_goal',
  'reconcile_goals',
  'reconcile_goal_worktrees',
  'list_goals',
]);
const GOAL_STATES = new Set(['active', 'completed', 'failed', 'blocked', 'cancelled']);
const GOAL_COMPLETION_STATES = new Set(['completed', 'pending_native_cleanup']);
const GOAL_RECONCILE_REASONS = new Set(['abandoned', 'superseded']);
const GOAL_ADMISSION_OUTCOMES = new Set(['admitted', 'admission_required']);
const GOAL_REBASE_OUTCOMES = new Set(['rebased', 'recovery_required']);

/**
 * Bounded goal tool trace observation (#136, #82).
 *
 * Records only the allowlisted tool name, outcome, duration and bounded goal
 * lifecycle metrics. Objectives, plans, summaries, blockers, evidence, lease
 * tokens, task ids, approval ids and error messages never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks goal
 * work.
 */
export interface RecordGoalOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function putAllowedEnum(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
  allowed: ReadonlySet<string>,
): void {
  if (typeof value === 'string' && allowed.has(value)) attributes[key] = value;
}

function putArrayCount(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
): void {
  if (Array.isArray(value)) attributes[key] = value.length;
}

function putTagCount(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    attributes[key] = value.length;
  } else if (typeof value === 'string') {
    attributes[key] = value.split(',').filter((tag) => tag.trim().length > 0).length;
  }
}

function preferredCount(value: unknown, fallback: unknown): unknown {
  if (typeof value === 'number') return value;
  return Array.isArray(fallback) ? fallback.length : undefined;
}

function addGoalSnapshotAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'goal.state', result.status, GOAL_STATES);
  const plan = isRecord(result.plan) ? result.plan : undefined;
  putNonNegativeInteger(attributes, 'goal.planSteps', preferredCount(result.planStepCount, plan?.steps));
  putNonNegativeInteger(attributes, 'goal.completedSteps', preferredCount(result.completedStepCount, result.completedSteps));
  putNonNegativeInteger(attributes, 'goal.pendingSteps', preferredCount(result.pendingStepCount, result.pendingSteps));
  putNonNegativeInteger(attributes, 'goal.blockers', preferredCount(result.blockerCount, result.blockers));
  putNonNegativeInteger(attributes, 'goal.activeTasks', preferredCount(result.activeTaskIdCount, result.activeTaskIds));
  putNonNegativeInteger(attributes, 'goal.trackedTasks', preferredCount(result.trackedTaskCount, result.trackedTasks));
}

function addGoalResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  toolName: string,
  result: Record<string, unknown>,
): void {
  if (toolName === 'run_goal') {
    putBoolean(attributes, 'goal.acquired', result.acquired);
    putBoolean(attributes, 'goal.admissionRequired', result.admissionRequired);
    addGoalSnapshotAttributes(attributes, result);
    return;
  }
  if (toolName === 'retry_goal_workspace_admission') {
    putAllowedEnum(attributes, 'goal.admissionOutcome', result.outcome, GOAL_ADMISSION_OUTCOMES);
    putBoolean(attributes, 'goal.admissionRequired', result.admissionRequired);
    return;
  }
  if (toolName === 'rebase_goal_workspace') {
    putAllowedEnum(attributes, 'goal.rebaseOutcome', result.outcome, GOAL_REBASE_OUTCOMES);
    return;
  }
  if (toolName === 'get_goal' || toolName === 'checkpoint_goal') {
    addGoalSnapshotAttributes(attributes, result);
    return;
  }
  if (toolName === 'finish_goal') {
    addGoalSnapshotAttributes(attributes, result);
    putAllowedEnum(attributes, 'goal.completionState', result.completionState, GOAL_COMPLETION_STATES);
    putArrayCount(attributes, 'goal.cancelledApprovals', result.cancelledApprovalIds);
    return;
  }
  if (toolName === 'cancel_goal') {
    addGoalSnapshotAttributes(attributes, result);
    putBoolean(attributes, 'goal.allTasksStopped', result.allTasksStopped);
    putBoolean(attributes, 'goal.allRequestsStopped', result.allRequestsStopped);
    putArrayCount(attributes, 'goal.taskCancellations', result.taskCancellations);
    putArrayCount(attributes, 'goal.cancelledApprovals', result.cancelledApprovalIds);
    const requestCancellation = isRecord(result.requestCancellation) ? result.requestCancellation : undefined;
    if (requestCancellation !== undefined) {
      putNonNegativeInteger(attributes, 'goal.requestsRemaining', requestCancellation.remaining);
    }
    return;
  }
  if (toolName === 'reconcile_goals') {
    putBoolean(attributes, 'goal.apply', result.apply);
    putAllowedEnum(attributes, 'goal.reconcileReason', result.reason, GOAL_RECONCILE_REASONS);
    putArrayCount(attributes, 'goal.results', result.results);
    return;
  }
  if (toolName === 'reconcile_goal_worktrees') {
    putArrayCount(attributes, 'goal.worktrees', result.entries);
    putNonNegativeInteger(attributes, 'goal.removalBlocked', result.removalBlockedCount);
    return;
  }
  if (toolName === 'list_goals') {
    putNonNegativeInteger(attributes, 'goal.count', preferredCount(result.goalCount, result.goals));
  }
}

function boundedResultReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return boundedTraceContextRef(value);
}

function boundedResultGeneration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function recordGoalOperationTrace(options: RecordGoalOperationTraceOptions): void {
  if (!GOAL_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const resultRecord = isRecord(options.result) ? options.result : undefined;
  const goalContext = boundedGoalTraceContext(options.goalId, options.executionGeneration);
  const goalId = goalContext.goalId ?? boundedResultReference(resultRecord?.goalId);
  const executionGeneration = goalContext.executionGeneration ?? boundedResultGeneration(resultRecord?.executionGeneration);
  const context: TraceContext = {
    ...baseContext,
    ...(goalId === undefined ? {} : { goalId }),
    ...(executionGeneration === undefined ? {} : { executionGeneration }),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'goal.observation': 'tool_operation',
    'goal.tool': options.toolName,
    'goal.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'goal.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'goal.durationMs', options.durationMs);
  if (resultRecord !== undefined) addGoalResultAttributes(attributes, options.toolName, resultRecord);
  recordSafely(options.projection, context, attributes);
}

const RUNTIME_TASK_OPERATION_TOOLS = new Map<string, string>([
  ['task_create', 'create'],
  ['task_status', 'status'],
  ['task_cancel', 'cancel'],
  ['task_result', 'result'],
  ['task_list', 'list'],
]);
const RUNTIME_TASK_STATES = new Set([
  'running',
  'waiting_resource',
  'completed',
  'failed',
  'timed_out',
  'cancelled',
  'termination_unverified',
]);
const RUNTIME_TASK_ADMISSION_STATES = new Set([...RUNTIME_TASK_STATES, 'queued']);
const RUNTIME_TASK_STATUSES = new Set(['ready', 'needs_setup', 'disabled', 'unsupported']);
const RUNTIME_TASK_ADMISSION_CLASSES = new Set(['rag_indexing', 'verification_heavy']);

/**
 * Bounded runtime task tool trace observation (#136).
 *
 * Records only allowlisted operations, outcomes, durations, task states,
 * bounded booleans and counts. Executables, arguments, commands, working
 * directories, task/workspace ids, stdout/stderr, result text, errors and raw
 * result payloads never enter trace attributes. Projection failures are
 * swallowed so tracing never blocks runtime task management.
 */
export interface RecordRuntimeTaskOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addRuntimeTaskSnapshotAttributes(
  attributes: Record<string, TraceAttributeValue>,
  snapshot: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'task.state', snapshot.state, RUNTIME_TASK_STATES);
  putBoolean(attributes, 'task.truncated', snapshot.truncated);
  putBoolean(attributes, 'task.exitCodePresent', typeof snapshot.exit_code === 'number');
  putBoolean(attributes, 'task.startedAtPresent', typeof snapshot.started_at === 'string');
  putBoolean(attributes, 'task.finishedAtPresent', typeof snapshot.finished_at === 'string');
  putBoolean(attributes, 'task.errorPresent', hasNonEmptyText(snapshot.error));
  const admission = isRecord(snapshot.admission) ? snapshot.admission : undefined;
  if (admission !== undefined) {
    putAllowedEnum(attributes, 'task.admissionClass', admission.class, RUNTIME_TASK_ADMISSION_CLASSES);
    putAllowedEnum(attributes, 'task.admissionState', admission.state, RUNTIME_TASK_ADMISSION_STATES);
    putNonNegativeInteger(attributes, 'task.admissionPosition', admission.position);
    putNonNegativeInteger(attributes, 'task.admissionWaitedMs', admission.waitedMs);
  }
}

function addRuntimeTaskResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'task.status', result.status, RUNTIME_TASK_STATUSES);
  putBoolean(attributes, 'task.available', result.available);
  putBoolean(attributes, 'task.ready', result.ready);
  putBoolean(attributes, 'task.executed', result.executed);
  if (Array.isArray(result.tasks)) {
    const stateCounts: Record<string, number> = {
      running: 0,
      waiting_resource: 0,
      completed: 0,
      failed: 0,
      timed_out: 0,
      cancelled: 0,
      termination_unverified: 0,
    };
    let truncated = 0;
    for (const item of result.tasks) {
      if (!isRecord(item)) continue;
      if (typeof item.state === 'string' && RUNTIME_TASK_STATES.has(item.state)) {
        stateCounts[item.state] = (stateCounts[item.state] ?? 0) + 1;
      }
      if (item.truncated === true) truncated += 1;
    }
    attributes['task.count'] = result.tasks.length;
    attributes['task.runningTasks'] = stateCounts.running ?? 0;
    attributes['task.waitingResourceTasks'] = stateCounts.waiting_resource ?? 0;
    attributes['task.completedTasks'] = stateCounts.completed ?? 0;
    attributes['task.failedTasks'] = stateCounts.failed ?? 0;
    attributes['task.timedOutTasks'] = stateCounts.timed_out ?? 0;
    attributes['task.cancelledTasks'] = stateCounts.cancelled ?? 0;
    attributes['task.unverifiedTasks'] = stateCounts.termination_unverified ?? 0;
    attributes['task.truncatedTasks'] = truncated;
    return;
  }
  addRuntimeTaskSnapshotAttributes(attributes, result);
}

export function recordRuntimeTaskOperationTrace(options: RecordRuntimeTaskOperationTraceOptions): void {
  const operation = RUNTIME_TASK_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'task.observation': 'tool_operation',
    'task.tool': options.toolName,
    'task.operation': operation,
    'task.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'task.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'task.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addRuntimeTaskResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const AGENT_SWARM_OBSERVATION_TOOLS = new Set([
  'agent_swarm_run',
  'delegate',
  'delegate_status',
  'delegate_cancel',
  'delegate_result',
  'parallel_delegate',
]);
const DELEGATION_TOOL_OPERATIONS = new Map<string, string>([
  ['delegate', 'start'],
  ['parallel_delegate', 'start'],
  ['delegate_status', 'status'],
  ['delegate_cancel', 'cancel'],
  ['delegate_result', 'result'],
]);
const AGENT_SWARM_STATUSES = new Set(['ready', 'needs_setup', 'disabled', 'unsupported']);
const AGENT_SWARM_OPERATIONS = new Set(['start', 'status', 'result', 'cancel', 'list']);
const AGENT_SWARM_STATES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'termination_unverified']);
const AGENT_SWARM_TASK_STATES = new Set(['blocked', 'queued', 'running', 'completed', 'failed', 'cancelled', 'termination_unverified']);
const AGENT_SWARM_TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'termination_unverified']);

/**
 * Bounded delegated-agent swarm and delegation tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations and scalar
 * swarm/task state counts. Prompts, task text, results, swarm/delegate/task
 * ids, error messages, cursors and raw result fields never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks swarm
 * or delegation work.
 */
export interface RecordAgentSwarmOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly operation?: string;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addAgentSwarmResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: unknown,
): void {
  const resultRecord = isRecord(result) ? result : undefined;
  if (resultRecord === undefined) return;
  putAllowedEnum(attributes, 'swarm.status', resultRecord.status, AGENT_SWARM_STATUSES);
  putBoolean(attributes, 'swarm.available', resultRecord.available);
  putBoolean(attributes, 'swarm.ready', resultRecord.ready);
  putBoolean(attributes, 'swarm.executed', resultRecord.executed);
  if (isRecord(resultRecord.swarm)) {
    addAgentSwarmResultAttributes(attributes, resultRecord.swarm);
    return;
  }
  if (isRecord(resultRecord.result)) {
    addAgentSwarmResultAttributes(attributes, resultRecord.result);
    return;
  }
  if (Array.isArray(resultRecord.tasks)) {
    putAllowedEnum(attributes, 'swarm.state', resultRecord.state, AGENT_SWARM_STATES);
    putNonNegativeInteger(attributes, 'swarm.tasks', resultRecord.tasks.length);
    putNonNegativeInteger(attributes, 'swarm.maxConcurrency', resultRecord.maxConcurrency);
    const stateCounts: Record<string, number> = {
      blocked: 0,
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      termination_unverified: 0,
    };
    let resultAvailable = 0;
    let outputTruncated = 0;
    for (const item of resultRecord.tasks) {
      if (!isRecord(item)) continue;
      if (typeof item.state === 'string' && AGENT_SWARM_TASK_STATES.has(item.state)) {
        stateCounts[item.state] = (stateCounts[item.state] ?? 0) + 1;
      }
      if (item.resultAvailable === true) resultAvailable += 1;
      if (item.outputTruncated === true) outputTruncated += 1;
    }
    attributes['swarm.blockedTasks'] = stateCounts.blocked ?? 0;
    attributes['swarm.queuedTasks'] = stateCounts.queued ?? 0;
    attributes['swarm.runningTasks'] = stateCounts.running ?? 0;
    attributes['swarm.completedTasks'] = stateCounts.completed ?? 0;
    attributes['swarm.failedTasks'] = stateCounts.failed ?? 0;
    attributes['swarm.cancelledTasks'] = stateCounts.cancelled ?? 0;
    attributes['swarm.unverifiedTasks'] = stateCounts.termination_unverified ?? 0;
    attributes['swarm.resultAvailable'] = resultAvailable;
    attributes['swarm.outputTruncatedTasks'] = outputTruncated;
    return;
  }
  if (Array.isArray(resultRecord.items)) {
    let running = 0;
    let terminal = 0;
    let tasks = 0;
    for (const item of resultRecord.items) {
      if (!isRecord(item)) continue;
      if (typeof item.state === 'string') {
        if (item.state === 'running') running += 1;
        else if (AGENT_SWARM_TERMINAL_STATES.has(item.state)) terminal += 1;
      }
      if (Array.isArray(item.tasks)) tasks += item.tasks.length;
    }
    attributes['swarm.swarms'] = resultRecord.items.length;
    attributes['swarm.runningSwarms'] = running;
    attributes['swarm.terminalSwarms'] = terminal;
    attributes['swarm.tasks'] = tasks;
    return;
  }
  if (typeof resultRecord.eof === 'boolean') {
    putAllowedEnum(attributes, 'swarm.taskState', resultRecord.state, AGENT_SWARM_TASK_STATES);
    putBoolean(attributes, 'swarm.eof', resultRecord.eof);
    putBoolean(attributes, 'swarm.outputTruncated', resultRecord.outputTruncated);
    putBoolean(attributes, 'swarm.hasNextCursor', typeof resultRecord.nextCursor === 'string');
  }
}

export function recordAgentSwarmOperationTrace(options: RecordAgentSwarmOperationTraceOptions): void {
  if (!AGENT_SWARM_OBSERVATION_TOOLS.has(options.toolName)) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const operation = options.operation ?? DELEGATION_TOOL_OPERATIONS.get(options.toolName);
  const attributes: Record<string, TraceAttributeValue> = {
    'swarm.observation': 'tool_operation',
    'swarm.tool': options.toolName,
    'swarm.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'swarm.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putAllowedEnum(attributes, 'swarm.operation', operation, AGENT_SWARM_OPERATIONS);
  putNonNegativeInteger(attributes, 'swarm.durationMs', options.durationMs);
  if (!options.isError) addAgentSwarmResultAttributes(attributes, options.result);
  recordSafely(options.projection, context, attributes);
}

const CONTEXT_BROKER_OPERATION_TOOLS = new Map<string, string>([
  ['context_broker_put_capsule', 'put_capsule'],
  ['context_broker_delegate', 'delegate'],
  ['context_broker_complete_delegation', 'complete_delegation'],
  ['context_broker_acquire_lease', 'acquire_lease'],
  ['context_broker_renew_lease', 'renew_lease'],
  ['context_broker_release_lease', 'release_lease'],
  ['context_broker_release_leases_by_owner', 'release_leases_by_owner'],
  ['context_broker_reclaim', 'reclaim'],
  ['context_broker_snapshot', 'snapshot'],
  ['context_broker_select_evidence', 'select_evidence'],
  ['context_broker_fresh_evidence', 'fresh_evidence'],
  ['context_broker_lineage', 'lineage'],
]);
const CONTEXT_BROKER_AUDIENCES = new Set(['primary', 'delegated']);

/**
 * Bounded context broker lifecycle tool trace observation (#136, #143).
 *
 * Records only allowlisted operation names, outcomes, durations and scalar
 * capsule/lease/reclaim counts. Capsule/evidence/lease/owner ids, objectives,
 * constraints, authority actions, fingerprints, blockers, error messages and
 * raw result payloads never enter trace attributes. Projection failures are
 * swallowed so tracing never blocks context broker work.
 */
export interface RecordContextBrokerOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addContextBrokerCapsuleCollectionAttributes(
  attributes: Record<string, TraceAttributeValue>,
  prefix: string,
  capsules: readonly unknown[],
): void {
  let evidenceRefs = 0;
  let restrictedRefs = 0;
  let delegatedCapsules = 0;
  for (const capsule of capsules) {
    if (!isRecord(capsule)) continue;
    if (capsule.audience === 'delegated') delegatedCapsules += 1;
    if (Array.isArray(capsule.evidenceRefs)) {
      evidenceRefs += capsule.evidenceRefs.length;
      for (const ref of capsule.evidenceRefs) {
        if (isRecord(ref) && ref.restricted === true) restrictedRefs += 1;
      }
    }
  }
  attributes[`contextBroker.${prefix}Capsules`] = capsules.length;
  attributes[`contextBroker.${prefix}EvidenceRefs`] = evidenceRefs;
  attributes[`contextBroker.${prefix}RestrictedEvidenceRefs`] = restrictedRefs;
  attributes[`contextBroker.${prefix}DelegatedCapsules`] = delegatedCapsules;
}

function addContextBrokerResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: unknown,
): void {
  if (operation === 'lineage') {
    const lineage = Array.isArray(result)
      ? result
      : isRecord(result) && Array.isArray(result.value)
        ? result.value
        : undefined;
    if (lineage !== undefined) {
      addContextBrokerCapsuleCollectionAttributes(attributes, 'lineage', lineage);
    }
    return;
  }
  const resultRecord = isRecord(result) ? result : undefined;
  if (resultRecord === undefined) return;
  if (operation === 'snapshot') {
    const capsules = Array.isArray(resultRecord.capsules) ? resultRecord.capsules : [];
    const leases = Array.isArray(resultRecord.leases) ? resultRecord.leases : [];
    addContextBrokerCapsuleCollectionAttributes(attributes, 'snapshot', capsules);
    attributes['contextBroker.snapshotLeases'] = leases.length;
    let capsulePins = 0;
    let evidencePins = 0;
    for (const lease of leases) {
      if (!isRecord(lease)) continue;
      if (Array.isArray(lease.capsuleIds)) capsulePins += lease.capsuleIds.length;
      if (Array.isArray(lease.evidenceRefIds)) evidencePins += lease.evidenceRefIds.length;
    }
    attributes['contextBroker.snapshotLeaseCapsulePins'] = capsulePins;
    attributes['contextBroker.snapshotLeaseEvidencePins'] = evidencePins;
    return;
  }
  if (operation === 'select_evidence') {
    putArrayCount(attributes, 'contextBroker.selectedEvidence', resultRecord.selected);
    putArrayCount(attributes, 'contextBroker.omittedEvidence', resultRecord.omitted);
    const omitted = Array.isArray(resultRecord.omitted) ? resultRecord.omitted : [];
    let duplicate = 0;
    let overBudget = 0;
    let restricted = 0;
    for (const item of omitted) {
      if (!isRecord(item)) continue;
      if (item.reason === 'duplicate') duplicate += 1;
      else if (item.reason === 'over-budget') overBudget += 1;
      else if (item.reason === 'restricted') restricted += 1;
    }
    attributes['contextBroker.omittedDuplicate'] = duplicate;
    attributes['contextBroker.omittedOverBudget'] = overBudget;
    attributes['contextBroker.omittedRestricted'] = restricted;
    putNonNegativeInteger(attributes, 'contextBroker.contextUnitsUsed', resultRecord.totalTokens);
    putNonNegativeInteger(attributes, 'contextBroker.budget', resultRecord.budget);
    putBoolean(attributes, 'contextBroker.overBudget', resultRecord.overBudget);
    return;
  }
  if (operation === 'fresh_evidence') {
    putArrayCount(attributes, 'contextBroker.freshEvidenceRefs', resultRecord.freshEvidenceRefs);
    putArrayCount(attributes, 'contextBroker.staleEvidenceRefs', resultRecord.staleEvidenceRefIds);
    return;
  }
  if (operation === 'put_capsule' || operation === 'delegate') {
    putAllowedEnum(attributes, 'contextBroker.audience', resultRecord.audience, CONTEXT_BROKER_AUDIENCES);
    putNonNegativeInteger(attributes, 'contextBroker.delegationDepth', resultRecord.delegationDepth);
    putArrayCount(attributes, 'contextBroker.constraints', resultRecord.constraints);
    putArrayCount(attributes, 'contextBroker.authorityActions', resultRecord.authorityActions);
    putNonNegativeInteger(attributes, 'contextBroker.contextUnitsBudget', resultRecord.tokenBudget);
    if (Array.isArray(resultRecord.evidenceRefs)) {
      attributes['contextBroker.evidenceRefs'] = resultRecord.evidenceRefs.length;
      let restricted = 0;
      for (const ref of resultRecord.evidenceRefs) {
        if (isRecord(ref) && ref.restricted === true) restricted += 1;
      }
      attributes['contextBroker.restrictedEvidenceRefs'] = restricted;
    }
    return;
  }
  if (operation === 'acquire_lease' || operation === 'renew_lease') {
    putArrayCount(attributes, 'contextBroker.capsulePins', resultRecord.capsuleIds);
    putArrayCount(attributes, 'contextBroker.evidencePins', resultRecord.evidenceRefIds);
    putBoolean(attributes, 'contextBroker.hasExpiry', typeof resultRecord.expiresAtMs === 'number');
    return;
  }
  if (operation === 'complete_delegation') {
    putArrayCount(attributes, 'contextBroker.mergedEvidenceRefs', resultRecord.mergedEvidenceRefs);
    putNonNegativeInteger(attributes, 'contextBroker.releasedLeases', resultRecord.releasedLeaseCount);
    return;
  }
  if (operation === 'release_lease') {
    putBoolean(attributes, 'contextBroker.released', resultRecord.released);
    return;
  }
  if (operation === 'release_leases_by_owner') {
    putNonNegativeInteger(attributes, 'contextBroker.removedLeases', resultRecord.removed);
    return;
  }
  if (operation === 'reclaim') {
    const plan = isRecord(resultRecord.plan) ? resultRecord.plan : undefined;
    if (plan !== undefined) {
      putArrayCount(attributes, 'contextBroker.reclaimableCapsules', plan.reclaimableCapsuleIds);
      putArrayCount(attributes, 'contextBroker.reclaimableEvidenceRefs', plan.reclaimableEvidenceRefIds);
      putArrayCount(attributes, 'contextBroker.blockedCapsules', plan.blockedCapsules);
      putArrayCount(attributes, 'contextBroker.blockedEvidenceRefs', plan.blockedEvidenceRefs);
    }
    putArrayCount(attributes, 'contextBroker.removedCapsules', resultRecord.removedCapsuleIds);
    putNonNegativeInteger(attributes, 'contextBroker.removedLeases', resultRecord.removedLeaseCount);
  }
}

export function recordContextBrokerOperationTrace(options: RecordContextBrokerOperationTraceOptions): void {
  const operation = CONTEXT_BROKER_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'contextBroker.observation': 'tool_operation',
    'contextBroker.tool': options.toolName,
    'contextBroker.operation': operation,
    'contextBroker.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'contextBroker.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'contextBroker.durationMs', options.durationMs);
  if (!options.isError) addContextBrokerResultAttributes(attributes, operation, options.result);
  recordSafely(options.projection, context, attributes);
}

const MERGE_OPERATION_TOOLS = new Map<string, string>([
  ['merge_policy_get', 'policy_get'],
  ['merge_verification_run', 'verification_run'],
  ['merge_verification_status', 'verification_status'],
  ['guarded_pr_merge', 'guarded_merge'],
  ['merge_reconcile', 'reconcile'],
]);
const MERGE_VERIFICATION_MODES = new Set(['github_ci', 'local_exact_head', 'hybrid']);
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);
const MERGE_REVIEW_OUTCOMES = new Set(['github_approved', 'clean_llm_review', 'user_override', 'rejected', 'missing']);
const MERGE_RUN_STATUSES = new Set(['completed', 'queued']);
const MERGE_EVIDENCE_DECISION_STATUSES = new Set(['MERGE_ALLOWED', 'MERGE_BLOCKED']);
const MERGE_ATTEMPT_STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'interrupted']);
const MERGE_GUARDED_STATUSES = new Set(['dispatched', 'blocked', 'inspect_required']);
const MERGE_GUARDED_REASONS = new Set([
  'invalid_receipt_ref',
  'subject_unavailable',
  'subject_mismatch',
  'receipt_store_error',
  'receipt_identity_mismatch',
  'merge_dispatch_error',
]);
const MERGE_RECONCILIATION_STATUSES = new Set(['reconciled', 'policy_breach', 'inspect_required']);
const MERGE_RECONCILIATION_DECISION_STATUSES = new Set(['RECONCILED', 'POLICY_BREACH', 'INSPECT_REQUIRED']);
const MERGE_RECONCILIATION_ACTIONS = new Set(['none', 'surface_policy_breach', 'inspect_required']);
const MERGE_RECONCILIATION_REASONS = new Set([
  'merge_reconciled',
  'merge_not_observed',
  'verification_receipt_missing',
  'verification_policy_breach',
  'merge_method_missing',
  'merge_method_mismatch',
  'merge_sha_missing',
  'merge_sha_invalid',
  'observation_timestamp_invalid',
  'receipt_store_error',
  'receipt_identity_mismatch',
  'reconciliation_store_error',
  'reconciliation_ref_conflict',
  'merge_observation_error',
]);

/**
 * Bounded merge/review flow tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations and scalar
 * policy/verification/merge/reconciliation metrics. Repository names, pull
 * request numbers, SHAs, receipt/attempt ids, gate names/evidence, review
 * evidence, error details and raw result payloads never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks merge
 * workflow tools.
 */
export interface RecordMergeOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addMergePolicyAttributes(
  attributes: Record<string, TraceAttributeValue>,
  policy: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'merge.verificationMode', policy.verificationMode, MERGE_VERIFICATION_MODES);
  putAllowedEnum(attributes, 'merge.mergeMethod', policy.mergeMethod ?? 'merge', MERGE_METHODS);
  putArrayCount(attributes, 'merge.requiredGates', policy.requiredGates);
  const reviewPolicy = isRecord(policy.reviewPolicy) ? policy.reviewPolicy : undefined;
  if (reviewPolicy !== undefined) putBoolean(attributes, 'merge.reviewRequired', reviewPolicy.required);
}

function addMergeDecisionAttributes(
  attributes: Record<string, TraceAttributeValue>,
  decision: unknown,
): void {
  if (!isRecord(decision)) return;
  putAllowedEnum(attributes, 'merge.decisionStatus', decision.status, MERGE_EVIDENCE_DECISION_STATUSES);
  putArrayCount(attributes, 'merge.blockers', decision.blockers);
}

function addMergeVerificationRunAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'merge.runStatus', result.status, MERGE_RUN_STATUSES);
  if (result.status === 'queued') {
    putBoolean(attributes, 'merge.retryable', result.retryable);
    putFiniteNumber(attributes, 'merge.requestedCost', result.requestedCost);
    return;
  }
  if (result.status !== 'completed') return;
  putNonNegativeInteger(attributes, 'merge.sequence', result.sequence);
  const receipt = isRecord(result.receipt) ? result.receipt : undefined;
  putBoolean(attributes, 'merge.hasReceipt', receipt !== undefined);
  if (receipt !== undefined) {
    putAllowedEnum(attributes, 'merge.verificationMode', receipt.verificationMode, MERGE_VERIFICATION_MODES);
    const gates = Array.isArray(receipt.gates) ? receipt.gates : undefined;
    if (gates !== undefined) {
      let passed = 0;
      let failed = 0;
      let unavailable = 0;
      for (const gate of gates) {
        if (!isRecord(gate)) continue;
        if (gate.outcome === 'passed') passed += 1;
        else if (gate.outcome === 'failed') failed += 1;
        else if (gate.outcome === 'unavailable') unavailable += 1;
      }
      attributes['merge.gates'] = gates.length;
      attributes['merge.passedGates'] = passed;
      attributes['merge.failedGates'] = failed;
      attributes['merge.unavailableGates'] = unavailable;
    }
    const review = isRecord(receipt.review) ? receipt.review : undefined;
    if (review !== undefined) {
      putAllowedEnum(attributes, 'merge.reviewOutcome', review.outcome, MERGE_REVIEW_OUTCOMES);
    }
  }
  addMergeDecisionAttributes(attributes, result.decision);
}

function addMergeVerificationStatusAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  const attempts = Array.isArray(result.attempts) ? result.attempts : undefined;
  if (attempts !== undefined) {
    const counts: Record<string, number> = {
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      interrupted: 0,
    };
    for (const attempt of attempts) {
      if (!isRecord(attempt) || typeof attempt.status !== 'string' || !MERGE_ATTEMPT_STATUSES.has(attempt.status)) continue;
      counts[attempt.status] = (counts[attempt.status] ?? 0) + 1;
    }
    attributes['merge.attempts'] = attempts.length;
    attributes['merge.queuedAttempts'] = counts.queued ?? 0;
    attributes['merge.runningAttempts'] = counts.running ?? 0;
    attributes['merge.completedAttempts'] = counts.completed ?? 0;
    attributes['merge.failedAttempts'] = counts.failed ?? 0;
    attributes['merge.interruptedAttempts'] = counts.interrupted ?? 0;
  }
  const receipts = Array.isArray(result.receipts) ? result.receipts : undefined;
  if (receipts !== undefined) {
    attributes['merge.receipts'] = receipts.length;
    attributes['merge.latestReceiptPresent'] = typeof result.latestReceiptRef === 'string' && result.latestReceiptRef.length > 0;
  }
  addMergeDecisionAttributes(attributes, result.decision);
}

function addMergeReconcileAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'merge.reconcileStatus', result.status, MERGE_RECONCILIATION_STATUSES);
  const resultReason = typeof result.reason === 'string' && MERGE_RECONCILIATION_REASONS.has(result.reason)
    ? result.reason
    : undefined;
  if (resultReason !== undefined) attributes['merge.reconcileReason'] = resultReason;
  const record = isRecord(result.record) ? result.record : undefined;
  if (record === undefined) return;
  putBoolean(attributes, 'merge.hasReceipt', typeof record.receiptRef === 'string' || isRecord(record.receipt));
  const observation = isRecord(record.observation) ? record.observation : undefined;
  if (observation !== undefined) putBoolean(attributes, 'merge.observedMerged', observation.merged);
  const decision = isRecord(record.decision) ? record.decision : undefined;
  if (decision === undefined) return;
  putAllowedEnum(attributes, 'merge.decisionStatus', decision.status, MERGE_RECONCILIATION_DECISION_STATUSES);
  if (resultReason === undefined) putAllowedEnum(attributes, 'merge.reconcileReason', decision.reason, MERGE_RECONCILIATION_REASONS);
  putAllowedEnum(attributes, 'merge.reconcileAction', decision.action, MERGE_RECONCILIATION_ACTIONS);
  putArrayCount(attributes, 'merge.blockers', decision.blockers);
  putAllowedEnum(attributes, 'merge.expectedMergeMethod', decision.expectedMergeMethod, MERGE_METHODS);
  putAllowedEnum(attributes, 'merge.observedMergeMethod', decision.observedMergeMethod, MERGE_METHODS);
}

function addMergeResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'policy_get') {
    putBoolean(attributes, 'merge.configured', result.configured);
    const policy = isRecord(result.policy) ? result.policy : undefined;
    if (policy !== undefined) addMergePolicyAttributes(attributes, policy);
    return;
  }
  if (operation === 'verification_run') {
    addMergeVerificationRunAttributes(attributes, result);
    return;
  }
  if (operation === 'verification_status') {
    addMergeVerificationStatusAttributes(attributes, result);
    return;
  }
  if (operation === 'guarded_merge') {
    putAllowedEnum(attributes, 'merge.guardedStatus', result.status, MERGE_GUARDED_STATUSES);
    putAllowedEnum(attributes, 'merge.inspectReason', result.reason, MERGE_GUARDED_REASONS);
    addMergeDecisionAttributes(attributes, result.decision);
    return;
  }
  if (operation === 'reconcile') {
    addMergeReconcileAttributes(attributes, result);
  }
}

export function recordMergeOperationTrace(options: RecordMergeOperationTraceOptions): void {
  const operation = MERGE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'merge.observation': 'tool_operation',
    'merge.tool': options.toolName,
    'merge.operation': operation,
    'merge.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'merge.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'merge.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addMergeResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const CANONICAL_OPERATION_TOOLS = new Map<string, string>([
  ['canonical_index_status', 'index_status'],
  ['canonical_gc_status', 'gc_status'],
  ['canonical_revision_list', 'revision_list'],
]);
const CANONICAL_STORE_STATUSES = new Set(['healthy', 'degraded']);
const CANONICAL_GC_LEASE_STATUSES = new Set(['free', 'held', 'released', 'corrupt']);

/**
 * Bounded canonical index store observability tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations and bounded
 * status/count scalars. Ref names, commit/tree/manifest/revision ids, overlay
 * goal ids, job operation ids, quarantine targets, lease owners, timestamps and
 * raw payloads never enter trace attributes. Projection failures are swallowed
 * so tracing never blocks canonical store reads.
 */
export interface RecordCanonicalOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addCanonicalIndexStatusAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'canonical.status', result.status, CANONICAL_STORE_STATUSES);
  putNonNegativeInteger(attributes, 'canonical.manifests', result.manifestCount);
  putNonNegativeInteger(attributes, 'canonical.pins', result.pinCount);
  putNonNegativeInteger(attributes, 'canonical.refs', result.refCount);
  putNonNegativeInteger(attributes, 'canonical.overlays', result.overlayCount);
  putNonNegativeInteger(attributes, 'canonical.quarantined', result.quarantinedCount);
  putNonNegativeInteger(attributes, 'canonical.activeJobs', result.activeJobCount);
  putNonNegativeInteger(attributes, 'canonical.danglingRefs', result.danglingRefCount);
  putNonNegativeInteger(attributes, 'canonical.missingOverlayBases', result.missingOverlayBaseCount);
  putNonNegativeInteger(attributes, 'canonical.orphanedPins', result.orphanedPinCount);
  const refs = Array.isArray(result.refs) ? result.refs : undefined;
  if (refs !== undefined) {
    attributes['canonical.returnedRefs'] = refs.length;
    let missingManifest = 0;
    let pinned = 0;
    for (const ref of refs) {
      if (!isRecord(ref)) continue;
      if (ref.manifestExists === false) missingManifest += 1;
      if (ref.pinned === true) pinned += 1;
    }
    attributes['canonical.missingManifestRefs'] = missingManifest;
    attributes['canonical.pinnedRefs'] = pinned;
  }
  const overlays = Array.isArray(result.overlays) ? result.overlays : undefined;
  if (overlays !== undefined) {
    attributes['canonical.returnedOverlays'] = overlays.length;
    let drifted = 0;
    let missingBase = 0;
    for (const overlay of overlays) {
      if (!isRecord(overlay)) continue;
      if (overlay.baseMatchesLiveRef === false) drifted += 1;
      if (overlay.baseManifestExists === false) missingBase += 1;
    }
    attributes['canonical.driftedOverlays'] = drifted;
    attributes['canonical.missingBaseOverlays'] = missingBase;
  }
  const jobs = Array.isArray(result.jobs) ? result.jobs : undefined;
  if (jobs !== undefined) {
    attributes['canonical.returnedJobs'] = jobs.length;
    let missingManifest = 0;
    for (const job of jobs) {
      if (isRecord(job) && job.manifestExists === false) missingManifest += 1;
    }
    attributes['canonical.missingManifestJobs'] = missingManifest;
  }
  putArrayCount(attributes, 'canonical.returnedDanglingRefs', result.danglingRefs);
  putArrayCount(attributes, 'canonical.returnedMissingOverlayBases', result.missingOverlayBases);
  putArrayCount(attributes, 'canonical.returnedOrphanedPins', result.orphanedPins);
}

function addCanonicalGcStatusAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'canonical.status', result.status, CANONICAL_STORE_STATUSES);
  const lease = isRecord(result.lease) ? result.lease : undefined;
  if (lease !== undefined) {
    putAllowedEnum(attributes, 'canonical.leaseStatus', lease.status, CANONICAL_GC_LEASE_STATUSES);
    putBoolean(attributes, 'canonical.leaseExpired', lease.expired);
    putNonNegativeInteger(attributes, 'canonical.leaseGeneration', lease.generation);
  }
  const quarantine = isRecord(result.quarantine) ? result.quarantine : undefined;
  if (quarantine !== undefined) {
    putNonNegativeInteger(attributes, 'canonical.quarantineTotal', quarantine.total);
    putNonNegativeInteger(attributes, 'canonical.quarantineDue', quarantine.due);
    putNonNegativeInteger(attributes, 'canonical.quarantineInGrace', quarantine.inGrace);
    if (Array.isArray(quarantine.rows)) attributes['canonical.returnedQuarantineRows'] = quarantine.rows.length;
  }
  putNonNegativeInteger(attributes, 'canonical.returned', result.returned);
}

function addCanonicalRevisionListAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  const revisions = Array.isArray(result.revisions) ? result.revisions : undefined;
  if (revisions !== undefined) {
    attributes['canonical.revisions'] = revisions.length;
    let pinned = 0;
    let refRetained = 0;
    let overlayRetained = 0;
    let jobRetained = 0;
    let providerRetained = 0;
    for (const revision of revisions) {
      if (!isRecord(revision)) continue;
      if (Array.isArray(revision.pins) && revision.pins.length > 0) pinned += 1;
      if (Array.isArray(revision.refs) && revision.refs.length > 0) refRetained += 1;
      if (Array.isArray(revision.overlayGoalIds) && revision.overlayGoalIds.length > 0) overlayRetained += 1;
      if (Array.isArray(revision.indexJobOperationIds) && revision.indexJobOperationIds.length > 0) jobRetained += 1;
      if (Array.isArray(revision.providerGenerationWorkspaceIds) && revision.providerGenerationWorkspaceIds.length > 0) providerRetained += 1;
    }
    attributes['canonical.pinnedRevisions'] = pinned;
    attributes['canonical.refRetainedRevisions'] = refRetained;
    attributes['canonical.overlayRetainedRevisions'] = overlayRetained;
    attributes['canonical.jobRetainedRevisions'] = jobRetained;
    attributes['canonical.providerRetainedRevisions'] = providerRetained;
  }
  putNonNegativeInteger(attributes, 'canonical.total', result.total);
  putNonNegativeInteger(attributes, 'canonical.returned', result.returned);
}

function addCanonicalResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'index_status') {
    addCanonicalIndexStatusAttributes(attributes, result);
    return;
  }
  if (operation === 'gc_status') {
    addCanonicalGcStatusAttributes(attributes, result);
    return;
  }
  if (operation === 'revision_list') {
    addCanonicalRevisionListAttributes(attributes, result);
  }
}

export function recordCanonicalOperationTrace(options: RecordCanonicalOperationTraceOptions): void {
  const operation = CANONICAL_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'canonical.observation': 'tool_operation',
    'canonical.tool': options.toolName,
    'canonical.operation': operation,
    'canonical.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'canonical.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'canonical.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCanonicalResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const WORKSPACE_INDEX_OPERATION_TOOLS = new Map<string, string>([
  ['workspace_index', 'index'],
  ['workspace_index_status', 'status'],
  ['workspace_index_watch', 'watch'],
  ['workspace_index_stop', 'stop'],
]);
const WORKSPACE_INDEX_FRESHNESS = new Set([
  'missing',
  'unverified',
  'watching_clean',
  'watching_pending',
  'watching_degraded',
  'watching_overdue',
]);

/**
 * Bounded workspace file-index tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations and bounded
 * status/count scalars. Workspace ids, root paths, relative paths, entry
 * contents/hashes/symbols, generation strings, watcher paths and raw payloads
 * never enter trace attributes. Projection failures are swallowed so tracing
 * never blocks workspace index work.
 */
export interface RecordWorkspaceIndexOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addWorkspaceIndexWatcherAttributes(
  attributes: Record<string, TraceAttributeValue>,
  watcher: Record<string, unknown>,
): void {
  attributes['workspaceIndex.watcherPresent'] = true;
  putNonNegativeInteger(attributes, 'workspaceIndex.pendingEvents', watcher.pendingEvents);
  putNonNegativeInteger(attributes, 'workspaceIndex.activeWorkers', watcher.activeWorkers);
  putNonNegativeInteger(attributes, 'workspaceIndex.concurrency', watcher.concurrency);
  putNonNegativeInteger(attributes, 'workspaceIndex.debounceMs', watcher.debounceMs);
  putNonNegativeInteger(attributes, 'workspaceIndex.enqueuedEvents', watcher.enqueuedEvents);
  putNonNegativeInteger(attributes, 'workspaceIndex.coalescedEvents', watcher.coalescedEvents);
  putNonNegativeInteger(attributes, 'workspaceIndex.completedEvents', watcher.completedEvents);
  putNonNegativeInteger(attributes, 'workspaceIndex.failedEvents', watcher.failedEvents);
  putNonNegativeInteger(attributes, 'workspaceIndex.droppedEvents', watcher.droppedEvents);
}

function addWorkspaceIndexSnapshotAttributes(
  attributes: Record<string, TraceAttributeValue>,
  snapshot: Record<string, unknown>,
): void {
  attributes['workspaceIndex.snapshotPresent'] = true;
  if (Array.isArray(snapshot.entries)) {
    let files = 0;
    let directories = 0;
    let symlinks = 0;
    for (const entry of snapshot.entries) {
      if (!isRecord(entry)) continue;
      if (entry.kind === 'file') files += 1;
      else if (entry.kind === 'directory') directories += 1;
      else if (entry.kind === 'symlink') symlinks += 1;
    }
    attributes['workspaceIndex.entries'] = snapshot.entries.length;
    attributes['workspaceIndex.files'] = files;
    attributes['workspaceIndex.directories'] = directories;
    attributes['workspaceIndex.symlinks'] = symlinks;
  }
  putBoolean(attributes, 'workspaceIndex.hasFullScanAt', typeof snapshot.lastFullScanAt === 'string');
}

function addWorkspaceIndexResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putBoolean(attributes, 'workspaceIndex.indexed', result.indexed);
  putAllowedEnum(attributes, 'workspaceIndex.freshness', result.freshness, WORKSPACE_INDEX_FRESHNESS);
  putBoolean(attributes, 'workspaceIndex.stale', result.stale);
  putBoolean(attributes, 'workspaceIndex.generationPresent', typeof result.generation === 'string');
  putNonNegativeInteger(attributes, 'workspaceIndex.entryCount', result.entryCount);
  putNonNegativeInteger(attributes, 'workspaceIndex.entryLimit', result.entryLimit);
  putBoolean(attributes, 'workspaceIndex.entriesTruncated', result.entriesTruncated);
  putBoolean(attributes, 'workspaceIndex.stopped', result.stopped);
  if (result.snapshot === null) attributes['workspaceIndex.snapshotPresent'] = false;
  else if (isRecord(result.snapshot)) addWorkspaceIndexSnapshotAttributes(attributes, result.snapshot);
  if (isRecord(result.watcher)) addWorkspaceIndexWatcherAttributes(attributes, result.watcher);
  else if (result.watcher === null) attributes['workspaceIndex.watcherPresent'] = false;
  // `workspace_index` returns the snapshot itself rather than a status wrapper.
  if (Array.isArray(result.entries)) addWorkspaceIndexSnapshotAttributes(attributes, result);
}

export function recordWorkspaceIndexOperationTrace(options: RecordWorkspaceIndexOperationTraceOptions): void {
  const operation = WORKSPACE_INDEX_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'workspaceIndex.observation': 'tool_operation',
    'workspaceIndex.tool': options.toolName,
    'workspaceIndex.operation': operation,
    'workspaceIndex.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'workspaceIndex.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'workspaceIndex.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addWorkspaceIndexResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const WORKSPACE_MANAGEMENT_OPERATION_TOOLS = new Map<string, string>([
  ['workspace_list', 'list'],
  ['workspace_active_list', 'active_list'],
  ['workspace_activate', 'activate'],
  ['workspace_deactivate', 'deactivate'],
  ['workspace_set_primary', 'set_primary'],
  ['workspace_register', 'register'],
  ['workspace_info', 'info'],
]);
const WORKSPACE_KINDS = new Set(['machine_root', 'project', 'goal', 'temporary', 'inspection']);
const GOAL_WORKSPACE_KINDS = new Set(['git_worktree', 'snapshot']);

/**
 * Bounded workspace registry and selection tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations and bounded
 * counts/presence flags. Workspace ids, paths, names, branch names, parent or
 * checkpoint ids and raw payloads never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks workspace management.
 */
export interface RecordWorkspaceManagementOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addWorkspaceInfoAttributes(
  attributes: Record<string, TraceAttributeValue>,
  info: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'workspace.kind', info.kind, WORKSPACE_KINDS);
  putAllowedEnum(attributes, 'workspace.goalWorkspaceKind', info.goalWorkspaceKind, GOAL_WORKSPACE_KINDS);
  putBoolean(attributes, 'workspace.branchPresent', typeof info.branchName === 'string' && info.branchName.length > 0);
  putBoolean(attributes, 'workspace.parentPresent', typeof info.parentWorkspaceId === 'string' && info.parentWorkspaceId.length > 0);
  putBoolean(attributes, 'workspace.checkpointPresent', typeof info.checkpointId === 'string' && info.checkpointId.length > 0);
}

function addWorkspaceInfoListAttributes(
  attributes: Record<string, TraceAttributeValue>,
  items: readonly unknown[],
): void {
  attributes['workspace.count'] = items.length;
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (typeof item.kind === 'string' && WORKSPACE_KINDS.has(item.kind)) {
      counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    }
  }
  for (const kind of WORKSPACE_KINDS) {
    const key = kind === 'machine_root' ? 'machineRoot' : kind;
    attributes[`workspace.${key}Count`] = counts.get(kind) ?? 0;
  }
}

function addWorkspaceManagementResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'list') {
    const items = Array.isArray(result.value) ? result.value : Array.isArray(result.items) ? result.items : undefined;
    if (items !== undefined) addWorkspaceInfoListAttributes(attributes, items);
    return;
  }
  if (Array.isArray(result.activeWorkspaceIds)) {
    attributes['workspace.active'] = result.activeWorkspaceIds.length;
    putBoolean(attributes, 'workspace.primaryPresent', typeof result.primaryWorkspaceId === 'string' && result.primaryWorkspaceId.length > 0);
  }
  if (operation === 'info' || operation === 'register') addWorkspaceInfoAttributes(attributes, result);
}

export function recordWorkspaceManagementOperationTrace(options: RecordWorkspaceManagementOperationTraceOptions): void {
  const operation = WORKSPACE_MANAGEMENT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'workspace.observation': 'tool_operation',
    'workspace.tool': options.toolName,
    'workspace.operation': operation,
    'workspace.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'workspace.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'workspace.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addWorkspaceManagementResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const WORKSPACE_QUERY_OPERATION_TOOLS = new Map<string, string>([
  ['workspace_tree', 'tree'],
  ['project_snapshot', 'snapshot'],
]);
const WORKSPACE_PROJECT_KINDS = new Set(['node', 'unknown']);
const WORKSPACE_PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn', 'bun', 'unknown']);

/**
 * Bounded workspace tree and project snapshot tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations, bounded entry
 * and item counts, enums, and booleans. Paths, project scripts, config file
 * names, framework lists, process ids, executables, error messages and raw
 * payloads never enter trace attributes. Projection failures are swallowed so
 * tracing never blocks workspace inspection.
 */
export interface RecordWorkspaceQueryOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addWorkspaceTreeSummaryAttributes(
  attributes: Record<string, TraceAttributeValue>,
  tree: Record<string, unknown>,
): void {
  if (!Array.isArray(tree.entries)) return;
  attributes['workspaceQuery.entries'] = tree.entries.length;
  let files = 0;
  let directories = 0;
  for (const entry of tree.entries) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'file') files += 1;
    else if (entry.type === 'directory') directories += 1;
  }
  attributes['workspaceQuery.files'] = files;
  attributes['workspaceQuery.directories'] = directories;
}

function addProjectSnapshotSummaryAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  if (isRecord(result.project)) {
    const project = result.project;
    putAllowedEnum(attributes, 'workspaceQuery.projectKind', project.kind, WORKSPACE_PROJECT_KINDS);
    putAllowedEnum(attributes, 'workspaceQuery.packageManager', project.packageManager, WORKSPACE_PACKAGE_MANAGERS);
    if (Array.isArray(project.frameworks)) {
      putNonNegativeInteger(attributes, 'workspaceQuery.frameworks', project.frameworks.length);
    }
    if (isRecord(project.scripts)) {
      putNonNegativeInteger(attributes, 'workspaceQuery.scripts', Object.keys(project.scripts).length);
    }
    if (Array.isArray(project.configFiles)) {
      putNonNegativeInteger(attributes, 'workspaceQuery.configFiles', project.configFiles.length);
    }
  }
  if (isRecord(result.git)) {
    const git = result.git;
    putBoolean(attributes, 'workspaceQuery.gitRepository', git.repository);
    putNonNegativeInteger(attributes, 'workspaceQuery.gitChangedFiles', git.changedFiles);
    putNonNegativeInteger(attributes, 'workspaceQuery.gitStagedFiles', git.stagedFiles);
    putBoolean(attributes, 'workspaceQuery.gitClean', git.clean);
  }
  if (isRecord(result.tree)) {
    attributes['workspaceQuery.treePresent'] = true;
    addWorkspaceTreeSummaryAttributes(attributes, result.tree);
    putBoolean(attributes, 'workspaceQuery.truncated', result.tree.truncated);
  } else if (result.tree === null) {
    attributes['workspaceQuery.treePresent'] = false;
  }
  if (Array.isArray(result.runningProcesses)) {
    putNonNegativeInteger(attributes, 'workspaceQuery.runningProcesses', result.runningProcesses.length);
  }
  if (Array.isArray(result.recentProcessErrors)) {
    putNonNegativeInteger(attributes, 'workspaceQuery.recentProcessErrors', result.recentProcessErrors.length);
  }
}

function addWorkspaceQueryResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'tree') {
    addWorkspaceTreeSummaryAttributes(attributes, result);
    putBoolean(attributes, 'workspaceQuery.truncated', result.truncated);
    return;
  }
  addProjectSnapshotSummaryAttributes(attributes, result);
}

export function recordWorkspaceQueryOperationTrace(options: RecordWorkspaceQueryOperationTraceOptions): void {
  const operation = WORKSPACE_QUERY_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'workspaceQuery.observation': 'tool_operation',
    'workspaceQuery.tool': options.toolName,
    'workspaceQuery.operation': operation,
    'workspaceQuery.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'workspaceQuery.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'workspaceQuery.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addWorkspaceQueryResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const SESSION_RECOVERY_OPERATION_TOOLS = new Map<string, string>([
  ['session_handoff', 'handoff'],
  ['verify_incremental', 'verify'],
  ['workspace_resume', 'resume'],
  ['session_context', 'session_context'],
  ['session_resume', 'session_resume'],
  ['session_checkpoint', 'session_checkpoint'],
  ['session_history', 'session_history'],
]);
const VERIFY_CACHE_STATES = new Set(['hit', 'miss']);
const VERIFY_REUSE_STATES = new Set(['fresh', 'stale', 'not_reusable', 'unknown']);

/**
 * Bounded session recovery, lifecycle and incremental verification tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, durations, scalar counts
 * and booleans. Prompts, tracker excerpts, paths, diffs, changed-file names,
 * cache keys, process ids/commands/errors, journal summaries, cursors, session
 * values, checkpoint summaries/id/summary content and raw payloads never enter
 * trace attributes. Projection failures are swallowed so tracing never blocks
 * recovery or verification work.
 */
export interface RecordSessionOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addSessionJournalAttributes(
  attributes: Record<string, TraceAttributeValue>,
  journal: unknown,
): void {
  if (journal === null) {
    attributes['session.journalState'] = 'unreadable';
    return;
  }
  if (!isRecord(journal)) return;
  attributes['session.journalState'] = 'available';
  if (Array.isArray(journal.events)) {
    attributes['session.journalEvents'] = journal.events.length;
    let openEvents = 0;
    let supersededEvents = 0;
    for (const event of journal.events) {
      if (!isRecord(event)) continue;
      if (event.open === true) openEvents += 1;
      if (event.superseded === true) supersededEvents += 1;
    }
    attributes['session.journalOpenEvents'] = openEvents;
    attributes['session.journalSupersededEvents'] = supersededEvents;
  }
  putBoolean(attributes, 'session.journalTruncated', journal.truncated);
  if (journal.olderCursor === null) attributes['session.journalOlderCursorPresent'] = false;
  else if (typeof journal.olderCursor === 'number' && Number.isSafeInteger(journal.olderCursor) && journal.olderCursor >= 0) {
    attributes['session.journalOlderCursorPresent'] = true;
  }
  if (isRecord(journal.openReferences)) {
    putNonNegativeInteger(attributes, 'session.journalOpenReferences', journal.openReferences.count);
  }
}

function addSessionResumeAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  if (Array.isArray(result.events)) {
    attributes['session.resumeEvents'] = result.events.length;
    let openEvents = 0;
    let supersededEvents = 0;
    for (const event of result.events) {
      if (!isRecord(event)) continue;
      if (event.open === true) openEvents += 1;
      if (event.superseded === true) supersededEvents += 1;
    }
    attributes['session.resumeOpenEvents'] = openEvents;
    attributes['session.resumeSupersededEvents'] = supersededEvents;
  }
  putBoolean(attributes, 'session.resumeTruncated', result.truncated);
  if (result.olderCursor === null) attributes['session.resumeOlderCursorPresent'] = false;
  else if (typeof result.olderCursor === 'number' && Number.isSafeInteger(result.olderCursor) && result.olderCursor >= 0) {
    attributes['session.resumeOlderCursorPresent'] = true;
  }
  if (isRecord(result.openReferences)) {
    putNonNegativeInteger(attributes, 'session.resumeOpenReferences', result.openReferences.count);
  }
}

function addSessionResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'session_context' || operation === 'session_resume') {
    if (isRecord(result.session)) attributes['session.sessionKeyCount'] = Object.keys(result.session).length;
    if (Array.isArray(result.checkpoints)) attributes['session.checkpointCount'] = result.checkpoints.length;
    return;
  }
  if (operation === 'session_checkpoint') {
    putBoolean(attributes, 'session.checkpointIdPresent', hasNonEmptyText(result.id));
    putBoolean(attributes, 'session.checkpointSummaryPresent', hasNonEmptyText(result.summary));
    putBoolean(attributes, 'session.checkpointInputDigestPresent', hasNonEmptyText(result.inputDigest));
    putBoolean(attributes, 'session.checkpointCreatedAtPresent', hasNonEmptyText(result.createdAt));
    return;
  }
  if (operation === 'session_history') {
    if (Array.isArray(result.checkpoints)) attributes['session.checkpointCount'] = result.checkpoints.length;
    return;
  }
  if (operation === 'handoff') {
    if (Array.isArray(result.changed_files)) attributes['session.changedFiles'] = result.changed_files.length;
    if (Array.isArray(result.git_status)) attributes['session.gitStatusEntries'] = result.git_status.length;
    if (isRecord(result.git_diff)) {
      if (typeof result.git_diff.unstaged === 'string' && typeof result.git_diff.staged === 'string') {
        attributes['session.gitUnstagedPresent'] = result.git_diff.unstaged.length > 0;
        attributes['session.gitStagedPresent'] = result.git_diff.staged.length > 0;
      }
      putBoolean(attributes, 'session.gitDiffTruncated', result.git_diff.truncated);
    }
    if (Array.isArray(result.background_tasks)) {
      attributes['session.backgroundTasks'] = result.background_tasks.length;
    }
    if ('workspace_journal' in result) addSessionJournalAttributes(attributes, result.workspace_journal);
    else attributes['session.journalState'] = 'absent';
    return;
  }
  if (operation === 'verify') {
    putAllowedEnum(attributes, 'session.verifyCache', result.cache, VERIFY_CACHE_STATES);
    putAllowedEnum(attributes, 'session.verifyReuse', result.reuse, VERIFY_REUSE_STATES);
    putBoolean(attributes, 'session.verifyPassed', result.passed);
    putAllowedEnum(attributes, 'session.verifyProcessState', result.state, PROCESS_STATES);
    putNonNegativeInteger(attributes, 'session.verifyExitCode', result.exit_code);
    if (Array.isArray(result.logs)) attributes['session.verifyLogEntries'] = result.logs.length;
    putBoolean(attributes, 'session.verifyLogsTruncated', result.logs_truncated);
    if (Array.isArray(result.changed_files)) attributes['session.changedFiles'] = result.changed_files.length;
    return;
  }
  addSessionResumeAttributes(attributes, result);
}

export function recordSessionOperationTrace(options: RecordSessionOperationTraceOptions): void {
  const operation = SESSION_RECOVERY_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'session.observation': 'tool_operation',
    'session.tool': options.toolName,
    'session.operation': operation,
    'session.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'session.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'session.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addSessionResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const SCHEDULED_CONTINUATION_OPERATION_TOOLS = new Map<string, string>([
  ['prepare_scheduled_continuation', 'prepare'],
  ['record_scheduled_continuation_receipt', 'record_receipt'],
  ['claim_scheduled_continuation', 'claim'],
  ['get_scheduled_continuation', 'get'],
  ['expedite_scheduled_continuation', 'expedite'],
  ['cancel_scheduled_continuation', 'cancel'],
]);
const SCHEDULED_CONTINUATION_RESULT_OUTCOMES = new Set([
  'prepared',
  'already_prepared',
  'acquired',
  'recurring_acquired',
  'worker_busy_noop',
  'orphan_probe_noop',
  'terminal_cleanup_required',
  'successor_required',
  'reschedule_required',
  'receipt_required',
  'already_claimed',
  'terminal_noop',
  'not_due',
  'admission_required',
  'cleanup_required',
  'cancelled',
  'already_cancelled',
  'already_fired',
  'native_task_unverified',
  'update_required',
  'unchanged',
]);
const SCHEDULED_CONTINUATION_STATUSES = new Set([
  'prepared',
  'scheduled',
  'create_failed',
  'create_uncertain',
  'reschedule_required',
  'reschedule_failed',
  'reschedule_uncertain',
  'claimed',
  'terminal_noop',
  'superseded',
  'cancel_required',
  'cancelled',
  'cancel_failed',
  'cancel_uncertain',
]);
const SCHEDULED_CONTINUATION_OCCURRENCES = new Set(['once', 'interval']);
const SCHEDULED_CONTINUATION_EXECUTION_PREFERENCES = new Set(['auto', 'cloud', 'local']);
const SCHEDULED_CONTINUATION_RUNS_ON = new Set(['cloud', 'local', 'unverified']);
const SCHEDULED_CONTINUATION_RESCHEDULE_REASONS = new Set([
  'collision',
  'expedite:host_deadline_warning',
  'expedite:host_budget_warning',
  'expedite:tool_access_degradation',
  'expedite:turn_yield_signal',
]);
const SCHEDULED_CONTINUATION_WATCHDOG_ACTIONS = new Set(['create', 'retime', 'reuse', 'reconcile']);
const SCHEDULED_CONTINUATION_ACQUISITIONS = new Set(['normal', 'expired_lease', 'orphan_recovered']);
const SCHEDULED_CONTINUATION_REASONS = new Set([
  'native_task_creation_uncertain',
  'native_task_id_already_recorded',
  'native_task_receipt_missing',
  'native_task_unconfirmed',
  'already_due_within_two_minutes',
]);
const SCHEDULED_CONTINUATION_NEXT_ACTIONS = new Set([
  'create_native_task_and_record_receipt_before_yield',
  'create_native_recurring_task_and_record_receipt_before_yield',
  'update_same_pending_native_task_and_record_receipt_before_yield',
  'continue_with_existing_pending_watchdog',
  'continue_with_existing_recurring_watchdog',
  'reconcile_existing_native_watchdog_before_create_update_or_yield',
  'create_native_task_and_record_receipt_before_current_wake_returns',
  'continue_work_with_existing_recurring_watchdog',
  'retry_claim_after_stale_grace_window',
  'return_without_mutation_and_wait_for_next_interval',
  'make_same_recurring_native_task_non_runnable_and_record_receipt',
  'reconcile_reserved_successor_native_receipt_before_create_or_return',
  'update_same_native_task_and_record_receipt_before_current_wake_returns',
  'reconcile_native_task_receipt_before_mutation_or_return',
  'reschedule_same_native_task_to_safe_due_time',
  'retry_goal_workspace_admission_with_current_lease',
]);
const SCHEDULED_CONTINUATION_CANCELLATION_ACTIONS = new Set(['make_native_task_non_runnable', 'none']);
const SCHEDULED_CONTINUATION_CANCELLATION_REASONS = new Set([
  'live_task_confirmed',
  'no_live_task',
  'already_fired',
  'already_cancelled',
  'native_task_unverified',
]);
const SCHEDULED_CONTINUATION_REQUIRED_EFFECTS = new Set(['non_runnable']);

/**
 * Bounded scheduled-continuation watchdog tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, enums, presence
 * booleans, bounded counters and remaining-time integers. Prompts, schedules,
 * continuation/goal/native task IDs, lease tokens, request fingerprints,
 * run keys, summaries, blockers, evidence, details, timestamps and raw
 * payloads never enter trace attributes. Projection failures are swallowed so
 * tracing never blocks scheduled-continuation work.
 */
export interface RecordScheduledContinuationOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function addScheduledContinuationSnapshotAttributes(
  attributes: Record<string, TraceAttributeValue>,
  snapshot: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'scheduledContinuation.status', snapshot.status, SCHEDULED_CONTINUATION_STATUSES);
  putAllowedEnum(attributes, 'scheduledContinuation.occurrence', snapshot.occurrence, SCHEDULED_CONTINUATION_OCCURRENCES);
  putAllowedEnum(attributes, 'scheduledContinuation.executionPreference', snapshot.executionPreference, SCHEDULED_CONTINUATION_EXECUTION_PREFERENCES);
  putAllowedEnum(attributes, 'scheduledContinuation.confirmedRunsOn', snapshot.confirmedRunsOn, SCHEDULED_CONTINUATION_RUNS_ON);
  putAllowedEnum(attributes, 'scheduledContinuation.rescheduleReason', snapshot.rescheduleReason, SCHEDULED_CONTINUATION_RESCHEDULE_REASONS);
  putNonNegativeInteger(attributes, 'scheduledContinuation.rescheduleCount', snapshot.rescheduleCount);
  putNonNegativeInteger(attributes, 'scheduledContinuation.orphanRecoveryCount', snapshot.orphanRecoveryCount);
  putNonNegativeInteger(attributes, 'scheduledContinuation.version', snapshot.version);
  attributes['scheduledContinuation.nativeTaskIdPresent'] = hasNonEmptyText(snapshot.nativeTaskId);
  attributes['scheduledContinuation.pendingDueAtPresent'] = hasNonEmptyText(snapshot.pendingDueAt);
}

function addScheduledContinuationResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'prepare') {
    putAllowedEnum(attributes, 'scheduledContinuation.resultOutcome', result.outcome, SCHEDULED_CONTINUATION_RESULT_OUTCOMES);
    putAllowedEnum(attributes, 'scheduledContinuation.watchdogAction', result.watchdogAction, SCHEDULED_CONTINUATION_WATCHDOG_ACTIONS);
    putAllowedEnum(attributes, 'scheduledContinuation.nextRequiredAction', result.nextRequiredAction, SCHEDULED_CONTINUATION_NEXT_ACTIONS);
    putBoolean(attributes, 'scheduledContinuation.handoffReady', result.handoffReady);
    putBoolean(attributes, 'scheduledContinuation.nativeTaskConfirmationRequired', result.nativeTaskConfirmationRequired);
    putBoolean(attributes, 'scheduledContinuation.currentRunMayContinue', result.currentRunMayContinue);
    attributes['scheduledContinuation.handoffDeadlinePresent'] = hasNonEmptyText(result.handoffDeadlineAt);
    attributes['scheduledContinuation.scheduleRequestPresent'] = isRecord(result.scheduleRequest);
    attributes['scheduledContinuation.taskUpdateRequestPresent'] = isRecord(result.taskUpdateRequest);
    if (isRecord(result.continuation)) {
      attributes['scheduledContinuation.continuationPresent'] = true;
      addScheduledContinuationSnapshotAttributes(attributes, result.continuation);
    } else {
      attributes['scheduledContinuation.continuationPresent'] = false;
    }
    if (isRecord(result.goal)) putAllowedEnum(attributes, 'goal.state', result.goal.status, GOAL_STATES);
    return;
  }
  if (operation === 'record_receipt' || operation === 'get') {
    attributes['scheduledContinuation.continuationPresent'] = true;
    addScheduledContinuationSnapshotAttributes(attributes, result);
    return;
  }
  if (operation === 'claim') {
    putAllowedEnum(attributes, 'scheduledContinuation.resultOutcome', result.outcome, SCHEDULED_CONTINUATION_RESULT_OUTCOMES);
    putAllowedEnum(attributes, 'scheduledContinuation.acquisition', result.acquisition, SCHEDULED_CONTINUATION_ACQUISITIONS);
    putAllowedEnum(attributes, 'scheduledContinuation.reason', result.reason, SCHEDULED_CONTINUATION_REASONS);
    putAllowedEnum(attributes, 'scheduledContinuation.nextRequiredAction', result.nextRequiredAction, SCHEDULED_CONTINUATION_NEXT_ACTIONS);
    putBoolean(attributes, 'scheduledContinuation.currentWakeMayReturn', result.currentWakeMayReturn);
    putBoolean(attributes, 'scheduledContinuation.handoffReady', result.handoffReady);
    putBoolean(attributes, 'scheduledContinuation.admissionRequired', result.admissionRequired);
    putNonNegativeInteger(attributes, 'scheduledContinuation.retryAfterSeconds', result.retryAfterSeconds);
    putNonNegativeInteger(attributes, 'scheduledContinuation.leaseGeneration', result.leaseGeneration);
    putNonNegativeInteger(attributes, 'scheduledContinuation.admissionGeneration', result.admissionGeneration);
    attributes['scheduledContinuation.scheduleRequestPresent'] = isRecord(result.scheduleRequest);
    attributes['scheduledContinuation.taskUpdateRequestPresent'] = isRecord(result.taskUpdateRequest);
    attributes['scheduledContinuation.successorPresent'] = isRecord(result.successor);
    if (isRecord(result.continuation)) {
      attributes['scheduledContinuation.continuationPresent'] = true;
      addScheduledContinuationSnapshotAttributes(attributes, result.continuation);
    } else {
      attributes['scheduledContinuation.continuationPresent'] = false;
    }
    if (isRecord(result.successor)) {
      putAllowedEnum(attributes, 'scheduledContinuation.successorStatus', result.successor.status, SCHEDULED_CONTINUATION_STATUSES);
    }
    if (isRecord(result.goal)) putAllowedEnum(attributes, 'goal.state', result.goal.status, GOAL_STATES);
    return;
  }
  if (operation === 'expedite') {
    putAllowedEnum(attributes, 'scheduledContinuation.resultOutcome', result.outcome, SCHEDULED_CONTINUATION_RESULT_OUTCOMES);
    putAllowedEnum(attributes, 'scheduledContinuation.reason', result.reason, SCHEDULED_CONTINUATION_REASONS);
    attributes['scheduledContinuation.handoffDeadlinePresent'] = hasNonEmptyText(result.handoffDeadlineAt);
    attributes['scheduledContinuation.taskUpdateRequestPresent'] = isRecord(result.taskUpdateRequest);
    if (isRecord(result.continuation)) {
      attributes['scheduledContinuation.continuationPresent'] = true;
      addScheduledContinuationSnapshotAttributes(attributes, result.continuation);
    } else {
      attributes['scheduledContinuation.continuationPresent'] = false;
    }
    return;
  }
  putAllowedEnum(attributes, 'scheduledContinuation.resultOutcome', result.outcome, SCHEDULED_CONTINUATION_RESULT_OUTCOMES);
  if (isRecord(result.continuation)) {
    attributes['scheduledContinuation.continuationPresent'] = true;
    addScheduledContinuationSnapshotAttributes(attributes, result.continuation);
  } else {
    attributes['scheduledContinuation.continuationPresent'] = false;
  }
  const cancellation = isRecord(result.cancellation) ? result.cancellation : undefined;
  attributes['scheduledContinuation.cancellationPresent'] = cancellation !== undefined;
  if (cancellation !== undefined) {
    putAllowedEnum(attributes, 'scheduledContinuation.cancellationAction', cancellation.action, SCHEDULED_CONTINUATION_CANCELLATION_ACTIONS);
    putAllowedEnum(attributes, 'scheduledContinuation.cancellationReason', cancellation.reason, SCHEDULED_CONTINUATION_CANCELLATION_REASONS);
    putBoolean(attributes, 'scheduledContinuation.cancellationReceiptRequired', cancellation.receiptRequired);
    putAllowedEnum(attributes, 'scheduledContinuation.cancellationRequiredEffect', cancellation.requiredEffect, SCHEDULED_CONTINUATION_REQUIRED_EFFECTS);
    attributes['scheduledContinuation.cancellationNativeTaskIdPresent'] = hasNonEmptyText(cancellation.nativeTaskId);
  }
}

export function recordScheduledContinuationOperationTrace(options: RecordScheduledContinuationOperationTraceOptions): void {
  const operation = SCHEDULED_CONTINUATION_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'scheduledContinuation.observation': 'tool_operation',
    'scheduledContinuation.tool': options.toolName,
    'scheduledContinuation.operation': operation,
    'scheduledContinuation.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'scheduledContinuation.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'scheduledContinuation.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addScheduledContinuationResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const RAG_INDEX_OPERATION_TOOLS = new Map<string, string>([
  ['rag_code_index', 'code_index'],
  ['rag_index_status', 'index_status'],
  ['rag_index_job_list', 'index_job_list'],
  ['rag_cancel_index', 'cancel_index'],
  ['rag_adopt_legacy_index', 'adopt_legacy_index'],
  ['rag_memory_reconcile', 'memory_reconcile'],
  ['rag_code_reconcile', 'code_reconcile'],
]);
const RAG_INDEX_STATUSES = new Set([
  'queued',
  'running',
  'cancelling',
  'cancelled',
  'complete',
  'completed',
  'done',
  'failed',
  'error',
  'interrupted',
  'dry_run',
  'indexed',
  'degraded',
  'partial',
  'skipped',
  'ok',
]);
const RAG_JOB_STATUSES = new Set(['running', 'cancelling', 'cancelled', 'completed', 'failed', 'interrupted']);
const RAG_VECTOR_COVERAGE = new Set(['none', 'partial', 'full']);

/**
 * Bounded Thai-RAG index lifecycle tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, provider job states,
 * booleans and scalar counters. Queries, content, paths, job/workspace ids,
 * warnings, error text, provider payloads and raw result fields never enter
 * trace attributes. Projection failures are swallowed so tracing never blocks
 * RAG work.
 */
export interface RecordRagIndexOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function normalizeRagTracePayload(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (isRecord(value.structuredContent)) return value.structuredContent;
  if (!Array.isArray(value.content)) return value;
  const first = value.content[0];
  if (!isRecord(first) || typeof first.text !== 'string') return value;
  try {
    const parsed: unknown = JSON.parse(first.text);
    return isRecord(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

function ragNestedField(value: unknown, keys: readonly string[], depth: number): unknown {
  if (!isRecord(value) || depth > 5) return undefined;
  if (isRecord(value.data)) {
    const nested = ragNestedField(value.data, keys, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (isRecord(value.structuredContent)) {
    const nested = ragNestedField(value.structuredContent, keys, depth + 1);
    if (nested !== undefined) return nested;
  }
  for (const key of keys) {
    if (Object.hasOwn(value, key)) return value[key];
  }
  if (isRecord(value.result)) return ragNestedField(value.result, keys, depth + 1);
  return undefined;
}

function ragResultField(result: unknown, ...keys: readonly string[]): unknown {
  return ragNestedField(normalizeRagTracePayload(result), keys, 0);
}

function addRagIndexResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: unknown,
  operation: string,
): void {
  if (!isRecord(normalizeRagTracePayload(result))) return;
  putAllowedEnum(attributes, 'rag.status', ragResultField(result, 'status'), RAG_INDEX_STATUSES);
  if (operation === 'index_job_list') {
    const listedJobs = ragResultField(result, 'jobs');
    const jobs = Array.isArray(listedJobs) ? listedJobs : [];
    const counts: Record<string, number> = {
      running: 0,
      cancelling: 0,
      cancelled: 0,
      completed: 0,
      failed: 0,
      interrupted: 0,
    };
    for (const job of jobs) {
      if (!isRecord(job) || typeof job.status !== 'string' || !RAG_JOB_STATUSES.has(job.status)) continue;
      counts[job.status] = (counts[job.status] ?? 0) + 1;
    }
    attributes['rag.jobs'] = jobs.length;
    attributes['rag.runningJobs'] = counts.running ?? 0;
    attributes['rag.cancellingJobs'] = counts.cancelling ?? 0;
    attributes['rag.cancelledJobs'] = counts.cancelled ?? 0;
    attributes['rag.completedJobs'] = counts.completed ?? 0;
    attributes['rag.failedJobs'] = counts.failed ?? 0;
    attributes['rag.interruptedJobs'] = counts.interrupted ?? 0;
    putNonNegativeInteger(attributes, 'rag.returned', ragResultField(result, 'returned') ?? jobs.length);
    putNonNegativeInteger(attributes, 'rag.totalRowCount', ragResultField(result, 'totalRowCount', 'total_row_count'));
    putNonNegativeInteger(attributes, 'rag.matchingRowCount', ragResultField(result, 'matchingRowCount', 'matching_row_count'));
    putNonNegativeInteger(attributes, 'rag.legacyRowCount', ragResultField(result, 'legacyRowCount', 'legacy_row_count'));
    return;
  }
  putAllowedEnum(attributes, 'rag.vectorCoverage', ragResultField(result, 'vector_coverage', 'vectorCoverage'), RAG_VECTOR_COVERAGE);
  putNonNegativeInteger(attributes, 'rag.indexed', ragResultField(result, 'indexed'));
  putNonNegativeInteger(attributes, 'rag.skipped', ragResultField(result, 'skipped'));
  putNonNegativeInteger(attributes, 'rag.unchanged', ragResultField(result, 'unchanged'));
  putNonNegativeInteger(attributes, 'rag.policySkipped', ragResultField(result, 'policy_skipped', 'policySkipped'));
  putNonNegativeInteger(attributes, 'rag.embedFallbacks', ragResultField(result, 'embed_fallbacks', 'embedFallbacks'));
  putNonNegativeInteger(attributes, 'rag.indexedFiles', ragResultField(result, 'indexed_files', 'indexedFiles'));
  putNonNegativeInteger(attributes, 'rag.totalFiles', ragResultField(result, 'total_files', 'totalFiles'));
  putNonNegativeInteger(attributes, 'rag.removed', ragResultField(result, 'removed'));
  putArrayCount(attributes, 'rag.wouldIndex', ragResultField(result, 'would_index', 'wouldIndex'));
  putArrayCount(attributes, 'rag.wouldDelete', ragResultField(result, 'would_delete', 'wouldDelete'));
  putArrayCount(attributes, 'rag.stalePaths', ragResultField(result, 'stale_paths', 'stalePaths'));
  putArrayCount(attributes, 'rag.warnings', ragResultField(result, 'warnings'));
  const errors = ragResultField(result, 'errors');
  if (isRecord(errors)) attributes['rag.errorPaths'] = Object.keys(errors).length;
  putBoolean(attributes, 'rag.cancelled', ragResultField(result, 'cancelled'));
  putBoolean(attributes, 'rag.cancellationRequested', ragResultField(result, 'cancellation_requested', 'cancellationRequested'));
  putBoolean(attributes, 'rag.cancellationCompleted', ragResultField(result, 'cancellation_completed', 'cancellationCompleted'));
  putBoolean(attributes, 'rag.dryRun', ragResultField(result, 'dry_run', 'dryRun'));
  putBoolean(attributes, 'rag.force', ragResultField(result, 'force'));
  putBoolean(attributes, 'rag.trialTruncated', ragResultField(result, 'trial_truncated', 'trialTruncated'));
  putBoolean(attributes, 'rag.scoped', ragResultField(result, 'scoped'));
  putBoolean(attributes, 'rag.lexicalOnly', ragResultField(result, 'lexical_only', 'lexicalOnly'));
  const reconciliation = ragResultField(result, 'reconciliation');
  putBoolean(
    attributes,
    'rag.reusedActiveGeneration',
    isRecord(reconciliation)
      ? ragResultField(reconciliation, 'reused_active_generation', 'reusedActiveGeneration')
      : undefined,
  );
  putFiniteNumber(attributes, 'rag.providerDurationSeconds', ragResultField(result, 'duration_s', 'durationS'));
}

export function recordRagIndexOperationTrace(options: RecordRagIndexOperationTraceOptions): void {
  const operation = RAG_INDEX_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'rag.observation': 'tool_operation',
    'rag.tool': options.toolName,
    'rag.operation': operation,
    'rag.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'rag.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'rag.durationMs', options.durationMs);
  if (!options.isError) addRagIndexResultAttributes(attributes, options.result, operation);
  recordSafely(options.projection, context, attributes);
}

const RAG_RETRIEVAL_OPERATION_TOOLS = new Map<string, string>([
  ['rag_recall', 'recall'],
  ['rag_remember', 'remember'],
  ['workspace_memory_record', 'record_event'],
  ['rag_forget', 'forget'],
  ['rag_pre_edit_context', 'pre_edit_context'],
  ['rag_code_search', 'code_search'],
  ['rag_code_context', 'code_context'],
  ['rag_code_blast_radius', 'code_blast_radius'],
  ['rag_resolve_constraint', 'resolve_event'],
  ['rag_get_event', 'get_event'],
]);
const RAG_RETRIEVAL_STATUSES = new Set([
  'ok',
  'review_required',
  'degraded',
  'unavailable',
  'resolved',
  'already_resolved',
  'not_found',
  'not_a_constraint',
]);
const RAG_VECTOR_STATES = new Set([
  'ready',
  'pending',
  'degraded',
  'legacy_unverified',
  'failed_retryable',
]);
const RAG_EVENT_TYPES = new Set([
  'decision',
  'requirement',
  'constraint',
  'preference',
  'milestone',
  'handoff',
  'root_cause_fix',
  'explicit_remember',
]);
const RAG_EVIDENCE_STATES = new Set([
  'evidence_available',
  'constraints_found',
  'evidence_unavailable',
  'evidence_stale',
  'evidence_partial',
  'target_identity_missing',
  'target_identity_malformed',
  'storage_unknown',
  'storage_stale',
  'storage_missing',
  'storage_unavailable',
  'code_index_unknown',
  'code_index_stale',
  'code_index_missing',
  'code_index_unavailable',
  'code_index_not_applicable',
  'cpg_unknown',
  'cpg_stale',
  'cpg_missing',
  'cpg_unavailable',
  'cpg_not_applicable',
  'semantic_unknown',
  'semantic_stale',
  'semantic_missing',
  'semantic_unavailable',
  'semantic_degraded',
]);
const RAG_VECTOR_RESCUE_MODES = new Set(['auto', 'off', 'always']);

function addRagRetrievalResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: unknown,
  operation: string,
): void {
  if (!isRecord(normalizeRagTracePayload(result))) return;
  putAllowedEnum(attributes, 'rag.status', ragResultField(result, 'status'), RAG_RETRIEVAL_STATUSES);
  putArrayCount(attributes, 'rag.warnings', ragResultField(result, 'warnings'));
  if (operation === 'record_event') {
    putAllowedEnum(attributes, 'rag.vectorState', ragResultField(result, 'vector_state', 'vectorState'), RAG_VECTOR_STATES);
    putAllowedEnum(attributes, 'rag.eventType', ragResultField(result, 'event_type', 'eventType'), RAG_EVENT_TYPES);
    putTagCount(attributes, 'rag.tags', ragResultField(result, 'tags'));
  } else if (operation === 'pre_edit_context') {
    putAllowedEnum(
      attributes,
      'rag.evidenceState',
      ragResultField(result, 'evidence_state', 'evidenceState'),
      RAG_EVIDENCE_STATES,
    );
    putBoolean(attributes, 'rag.canProceed', ragResultField(result, 'can_proceed', 'canProceed'));
    putBoolean(attributes, 'rag.evidenceFresh', ragResultField(result, 'evidence_fresh', 'evidenceFresh'));
    putArrayCount(attributes, 'rag.constraints', ragResultField(result, 'constraints'));
    putBoolean(attributes, 'rag.codeContextPresent', isRecord(ragResultField(result, 'code_context', 'codeContext')));
    putBoolean(attributes, 'rag.blastRadiusPresent', isRecord(ragResultField(result, 'blast_radius', 'blastRadius')));
  } else if (operation === 'code_search') {
    putArrayCount(attributes, 'rag.items', ragResultField(result, 'items'));
    const rescue = ragResultField(result, 'vector_rescue', 'vectorRescue');
    if (isRecord(rescue)) {
      putAllowedEnum(attributes, 'rag.vectorRescueMode', rescue.mode, RAG_VECTOR_RESCUE_MODES);
      putBoolean(attributes, 'rag.vectorRescueRequested', rescue.consult_requested ?? rescue.consultRequested);
      putBoolean(attributes, 'rag.vectorRescueConsulted', rescue.consulted);
      putBoolean(attributes, 'rag.vectorRescueIncompatible', rescue.incompatible);
      putBoolean(
        attributes,
        'rag.vectorRescueSkipped',
        rescue.skipped === undefined || rescue.skipped === null
          ? undefined
          : typeof rescue.skipped === 'string' && rescue.skipped.length > 0,
      );
      putNonNegativeInteger(attributes, 'rag.lexicalMatches', rescue.lexical_matches ?? rescue.lexicalMatches);
      putNonNegativeInteger(attributes, 'rag.vectorMatches', rescue.vector_matches ?? rescue.vectorMatches);
    }
    const semanticError = ragResultField(result, 'semantic_error', 'semanticError');
    putBoolean(attributes, 'rag.semanticDegraded', typeof semanticError === 'string' && semanticError.length > 0);
  } else if (operation === 'code_context') {
    const context = ragResultField(result, 'context');
    putBoolean(attributes, 'rag.contextPresent', isRecord(context));
    if (isRecord(context)) {
      putBoolean(attributes, 'rag.contextTruncated', context.truncated);
      putNonNegativeInteger(
        attributes,
        'rag.contextLines',
        typeof context.start_line === 'number' && typeof context.end_line === 'number'
          ? context.end_line - context.start_line + 1
          : undefined,
      );
    }
  } else if (operation === 'code_blast_radius') {
    putArrayCount(attributes, 'rag.callers', ragResultField(result, 'callers'));
    putArrayCount(attributes, 'rag.callees', ragResultField(result, 'callees'));
    putArrayCount(attributes, 'rag.impactedFiles', ragResultField(result, 'impacted_files', 'impactedFiles'));
    const identity = ragResultField(result, 'identity');
    if (isRecord(identity)) {
      putBoolean(attributes, 'rag.ambiguous', identity.ambiguous);
      putArrayCount(attributes, 'rag.seeds', identity.seeds);
      putNonNegativeInteger(attributes, 'rag.heuristicExcluded', identity.heuristic_excluded ?? identity.heuristicExcluded);
    }
  } else if (operation === 'resolve_event') {
    putBoolean(attributes, 'rag.applied', ragResultField(result, 'applied'));
  } else if (operation === 'get_event') {
    putAllowedEnum(attributes, 'rag.eventType', ragResultField(result, 'event_type', 'eventType'), RAG_EVENT_TYPES);
    putTagCount(attributes, 'rag.tags', ragResultField(result, 'tags'));
    const resolvedAt = ragResultField(result, 'resolved_at', 'resolvedAt');
    const resolution = ragResultField(result, 'resolution');
    if (typeof resolvedAt === 'string' || resolvedAt === null || typeof resolution === 'string' || resolution === null) {
      putBoolean(
        attributes,
        'rag.resolved',
        (typeof resolvedAt === 'string' && resolvedAt.trim().length > 0)
          || (typeof resolution === 'string' && resolution.trim().length > 0),
      );
    }
  }
}

/**
 * Bounded Thai-RAG retrieval and memory tool trace observation (#136).
 *
 * Records only allowlisted operation names, outcomes, provider statuses,
 * booleans, scalar counts and allowlisted enum states. Prompts, memory
 * content, queries, paths, ids, evidence, resolution text, warnings, semantic
 * errors, provider payloads and raw result fields never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks RAG
 * work.
 */
export interface RecordRagRetrievalOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordRagRetrievalOperationTrace(options: RecordRagRetrievalOperationTraceOptions): void {
  const operation = RAG_RETRIEVAL_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'rag.observation': 'tool_operation',
    'rag.tool': options.toolName,
    'rag.operation': operation,
    'rag.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'rag.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'rag.durationMs', options.durationMs);
  if (!options.isError) addRagRetrievalResultAttributes(attributes, options.result, operation);
  recordSafely(options.projection, context, attributes);
}

const SHELL_ADMISSION_CLASSES = new Set(['rag_indexing', 'verification_heavy']);
const SHELL_ADMISSION_STATES = new Set([
  'queued',
  'running',
  'completed',
  'failed',
  'timed_out',
  'cancelled',
  'termination_unverified',
]);

/**
 * Bounded heavy-shell admission trace observation (#136, #145).
 *
 * Records only the allowlisted admission class/state and scalar queue metrics
 * from a `shell` result that carries an `admission` block. Commands, arguments,
 * task ids, paths, output and raw result fields never enter trace attributes.
 * Projection failures are swallowed so tracing never blocks shell work.
 */
export interface RecordShellAdmissionTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordShellAdmissionTrace(options: RecordShellAdmissionTraceOptions): void {
  if (options.toolName !== 'shell' || !isRecord(options.result)) return;
  const admission = isRecord(options.result.admission) ? options.result.admission : undefined;
  if (admission === undefined) return;
  const context = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (context === undefined) return;
  const attributes: Record<string, TraceAttributeValue> = {
    'shell.observation': 'heavy_admission',
    'shell.tool': options.toolName,
    'shell.status': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'shell.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'shell.durationMs', options.durationMs);
  putAllowedEnum(attributes, 'shell.admissionClass', admission.class, SHELL_ADMISSION_CLASSES);
  putAllowedEnum(attributes, 'shell.admissionState', admission.state, SHELL_ADMISSION_STATES);
  putNonNegativeInteger(attributes, 'shell.admissionCost', admission.cost);
  putNonNegativeInteger(attributes, 'shell.admissionPosition', admission.position);
  putNonNegativeInteger(attributes, 'shell.admissionWaitedMs', admission.waitedMs);
  recordSafely(options.projection, context, attributes);
}

const POLICY_PROFILES = new Set(['safe', 'balanced', 'full', 'custom']);
const POLICY_MUTATION_KINDS = new Set(['read', 'execute', 'bounded_write', 'replace', 'delete', 'opaque_mutation']);
const POLICY_PERMISSION_LEVELS = new Set(['READ', 'WRITE', 'EXECUTE', 'DANGEROUS']);
const POLICY_DECISIONS = new Set(['ALLOW', 'ASK', 'DENY']);
const APPROVAL_CATEGORIES = new Set([
  'SAFE_READ', 'SAFE_BOUNDED_WRITE', 'BOUNDED_MUTATION', 'DESTRUCTIVE_FILE',
  'DESTRUCTIVE_GIT', 'PERMISSION_CHANGE', 'PACKAGE_INSTALL', 'SYSTEM_CONFIGURATION',
  'NETWORK_MUTATION', 'EXTERNAL_SIDE_EFFECT', 'CREDENTIAL_OR_SECRET_ACCESS',
  'PRIVILEGED_SYSTEM', 'UNKNOWN_HIGH_RISK',
]);
const APPROVAL_REFUSAL_REASONS = new Set([
  'malformed-request', 'principal-mismatch', 'action-mismatch', 'resource-mismatch',
  'workspace-mismatch', 'goal-mismatch', 'generation-mismatch', 'not-found',
  'not-approved', 'fingerprint-mismatch', 'target-drift', 'store-failed',
]);

/**
 * Bounded policy and approval trace observations (#136, #19/#134).
 *
 * Only allowlisted enums, booleans and sanitized tool names enter attributes;
 * request inputs, target paths, approval ids, frozen actions, rationale and
 * error text never do. Projection failures are swallowed so tracing never
 * blocks authorization or execution.
 */
export interface RecordPolicyDecisionTraceOptions {
  readonly projection: TraceProjection;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly toolName: string;
  readonly profile: string;
  readonly mutationKind: string;
  readonly permissionLevel: string;
  readonly permissionDecision: string;
  readonly destructive: boolean;
  readonly governedApprovalRequired: boolean;
  readonly fullBypass: boolean;
  readonly scopedAutoApproval: boolean;
}

export function recordPolicyDecisionTrace(options: RecordPolicyDecisionTraceOptions): void {
  const context = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (context === undefined) return;
  recordSafely(options.projection, context, {
    'policy.observation': 'permission_decision',
    'policy.tool': safeToolName(options.toolName),
    'policy.profile': allowedTraceValue(options.profile, POLICY_PROFILES),
    'policy.mutationKind': allowedTraceValue(options.mutationKind, POLICY_MUTATION_KINDS),
    'policy.permissionLevel': allowedTraceValue(options.permissionLevel, POLICY_PERMISSION_LEVELS),
    'policy.decision': allowedTraceValue(options.permissionDecision, POLICY_DECISIONS),
    'policy.destructive': options.destructive,
    'policy.approvalRequired': options.governedApprovalRequired,
    'policy.fullBypass': options.fullBypass,
    'policy.scopedAutoApproval': options.scopedAutoApproval,
  });
}

export type ApprovalTraceOutcome = 'created' | 'refused' | 'unavailable' | 'consumed' | 'not_required';

export interface RecordApprovalTraceOptions {
  readonly projection: TraceProjection;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly observation: 'request' | 'spend';
  readonly outcome: ApprovalTraceOutcome;
  readonly toolName: string;
  readonly batch?: boolean;
  readonly category?: string;
  readonly targetStateRequired?: boolean;
  readonly refusalReason?: string;
}

export function recordApprovalTrace(options: RecordApprovalTraceOptions): void {
  const context = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (context === undefined) return;
  const attributes: Record<string, TraceAttributeValue> = {
    'approval.observation': options.observation,
    'approval.outcome': options.outcome,
    'approval.tool': safeToolName(options.toolName),
    'approval.batch': options.batch === true,
  };
  if (options.category !== undefined && APPROVAL_CATEGORIES.has(options.category)) {
    attributes['approval.category'] = options.category;
  }
  if (typeof options.targetStateRequired === 'boolean') {
    attributes['approval.targetStateRequired'] = options.targetStateRequired;
  }
  if (options.refusalReason !== undefined && APPROVAL_REFUSAL_REASONS.has(options.refusalReason)) {
    attributes['approval.refusalReason'] = options.refusalReason;
  }
  recordSafely(options.projection, context, attributes);
}

const RESOURCE_ADMISSION_CLASSES = new Set([
  'dependency_bootstrap',
  'context_scan',
  'child_mcp_call',
  'lsp_process',
  'rag_indexing',
  'goal_process',
  'delegated_agent',
  'verification_heavy',
]);
const RESOURCE_ADMISSION_CODES = new Set(['RESOURCE_PRESSURE', 'INVALID_INPUT']);
const RESOURCE_ADMISSION_REJECTION_REASONS = new Set([
  'invalid_request',
  'duplicate_operation',
  'memory_pressure',
  'global_cost_exhausted',
  'workspace_cost_exhausted',
  'session_cost_exhausted',
  'resource_class_cost_exhausted',
  'heavy_capacity_exhausted',
  'operation_limit_exhausted',
]);
const RESOURCE_PRESSURE_STATES = new Set(['normal', 'elevated', 'critical']);

/**
 * Bounded resource admission decision trace observation (#136, #145).
 *
 * Records only the allowlisted resource class, outcome/rejection reason and
 * bounded snapshot scalars. Operation ids, session/workspace ownership,
 * request inputs and error messages never enter trace attributes. Projection
 * failures are swallowed so admission tracing never blocks tool work.
 */
export interface RecordResourceAdmissionTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly queuedWaitMs?: number;
  readonly durationMs: number;
  readonly decision: ResourceAdmissionDecision;
}

export function recordResourceAdmissionTrace(options: RecordResourceAdmissionTraceOptions): void {
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const decision = options.decision;
  const attributes: Record<string, TraceAttributeValue> = {
    'resource.observation': 'admission_decision',
    'resource.tool': safeToolName(options.toolName),
    'resource.outcome': decision.admitted ? 'admitted' : 'rejected',
  };
  putNonNegativeInteger(attributes, 'resource.queuedWaitMs', options.queuedWaitMs);
  putNonNegativeInteger(attributes, 'resource.durationMs', options.durationMs);
  if (decision.admitted) {
    putAllowedEnum(attributes, 'resource.class', decision.lease.resourceClass, RESOURCE_ADMISSION_CLASSES);
    putNonNegativeInteger(attributes, 'resource.cost', decision.lease.cost);
  } else {
    putAllowedEnum(attributes, 'resource.code', decision.code, RESOURCE_ADMISSION_CODES);
    putAllowedEnum(attributes, 'resource.reason', decision.reason, RESOURCE_ADMISSION_REJECTION_REASONS);
    putNonNegativeInteger(attributes, 'resource.cost', decision.requestedCost);
    putBoolean(attributes, 'resource.retryable', decision.retryable);
  }
  const snapshot = isRecord(decision.snapshot) ? decision.snapshot : undefined;
  if (snapshot !== undefined) {
    for (const key of [
      'activeCost',
      'activeOperations',
      'activeHeavyOperations',
      'maxHeavyOperations',
      'effectiveMaxHeavyOperations',
      'effectiveGlobalCost',
      'rejected',
    ] as const) {
      putNonNegativeInteger(attributes, `resource.${key}`, snapshot[key]);
    }
    putAllowedEnum(attributes, 'resource.pressureState', snapshot.pressureState, RESOURCE_PRESSURE_STATES);
  }
  recordSafely(options.projection, context, attributes);
}

const FILE_OPERATION_TOOLS = new Map<string, string>([
  ['read_file', 'read'],
  ['read_files', 'read_many'],
  ['read_file_page', 'read_page'],
  ['read_file_page_continue', 'read_page_continue'],
  ['write_file', 'write'],
  ['apply_patch', 'apply_patch'],
  ['edit_file', 'edit'],
  ['move_file', 'move'],
  ['copy_file', 'copy'],
  ['delete_file', 'delete'],
  ['list_recovery_items', 'recovery_list'],
  ['restore_deleted_file', 'recovery_restore'],
  ['list_checkpoints', 'checkpoint_list'],
  ['restore_checkpoint', 'checkpoint_restore'],
]);
const FILE_ENCODINGS = new Set(['utf8', 'base64']);

/**
 * Bounded file read, mutation, recovery and checkpoint tool trace observation (#136).
 *
 * Records only allowlisted operation names, encodings, booleans and scalar
 * counts/sizes. Paths, file contents, patches, queries, checkpoint/recovery ids,
 * recovery trash roots and error text never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks file work.
 */
export interface RecordFileOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function putPositiveLineCount(
  attributes: Record<string, TraceAttributeValue>,
  key: string,
  startLine: unknown,
  endLine: unknown,
): void {
  if (
    typeof startLine !== 'number'
    || typeof endLine !== 'number'
    || !Number.isSafeInteger(startLine)
    || !Number.isSafeInteger(endLine)
    || startLine < 1
    || endLine < startLine
  ) {
    return;
  }
  attributes[key] = endLine - startLine + 1;
}

function addFilePageAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'file.encoding', result.encoding, FILE_ENCODINGS);
  putNonNegativeInteger(attributes, 'file.byteLength', result.byteLength);
  putPositiveLineCount(attributes, 'file.lines', result.startLine, result.endLine);
  putBoolean(attributes, 'file.hasMore', result.hasMore);
  attributes['file.continuationPresent'] = hasNonEmptyText(result.continuationToken);
}

function addFileResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'read') {
    putAllowedEnum(attributes, 'file.encoding', result.encoding, FILE_ENCODINGS);
    putNonNegativeInteger(attributes, 'file.byteLength', result.byteLength);
    putPositiveLineCount(attributes, 'file.lines', result.startLine, result.endLine);
    return;
  }
  if (operation === 'read_many') {
    if (Array.isArray(result.files)) attributes['file.count'] = result.files.length;
    return;
  }
  if (operation === 'read_page' || operation === 'read_page_continue') {
    addFilePageAttributes(attributes, result);
    return;
  }
  if (operation === 'write') {
    putNonNegativeInteger(attributes, 'file.bytesWritten', result.bytesWritten);
    attributes['file.checkpointPresent'] = hasNonEmptyText(result.checkpointId);
    return;
  }
  if (operation === 'apply_patch') {
    if (Array.isArray(result.paths)) attributes['file.count'] = result.paths.length;
    attributes['file.checkpointPresent'] = hasNonEmptyText(result.checkpointId);
    return;
  }
  if (operation === 'edit') {
    putNonNegativeInteger(attributes, 'file.replacements', result.replacements);
    putNonNegativeInteger(attributes, 'file.bytesWritten', result.bytesWritten);
    attributes['file.checkpointPresent'] = hasNonEmptyText(result.checkpointId);
    return;
  }
  if (operation === 'delete') {
    putBoolean(attributes, 'file.recoverable', result.recoverable);
    attributes['file.checkpointPresent'] = hasNonEmptyText(result.checkpointId);
    attributes['file.recoveryPresent'] = hasNonEmptyText(result.recoveryId) || hasNonEmptyText(result.recoveryPath);
    return;
  }
  if (operation === 'recovery_list') {
    const items = Array.isArray(result.items)
      ? result.items
      : Array.isArray(result.value) ? result.value : undefined;
    if (items === undefined) return;
    let deletedCount = 0;
    let replacementBackupCount = 0;
    let payloadAvailableCount = 0;
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item.kind === 'deleted') deletedCount += 1;
      else if (item.kind === 'replacement_backup') replacementBackupCount += 1;
      if (item.payloadAvailable === true) payloadAvailableCount += 1;
    }
    attributes['file.count'] = items.length;
    attributes['file.deletedCount'] = deletedCount;
    attributes['file.replacementBackupCount'] = replacementBackupCount;
    attributes['file.payloadAvailableCount'] = payloadAvailableCount;
    attributes['file.trashRootPresent'] = hasNonEmptyText(result.recoveryTrashRoot);
    return;
  }
  if (operation === 'recovery_restore') {
    attributes['file.rollbackRecoveryPresent'] = hasNonEmptyText(result.rollbackRecoveryId);
    return;
  }
  if (operation === 'checkpoint_list') {
    const checkpoints = Array.isArray(result.value)
      ? result.value
      : Array.isArray(result.checkpoints) ? result.checkpoints : undefined;
    if (checkpoints !== undefined) attributes['file.count'] = checkpoints.length;
    return;
  }
  if (operation === 'checkpoint_restore') {
    if (Array.isArray(result.restoredPaths)) attributes['file.count'] = result.restoredPaths.length;
    attributes['file.rollbackCheckpointPresent'] = hasNonEmptyText(result.rollbackCheckpointId);
  }
}

export function recordFileOperationTrace(options: RecordFileOperationTraceOptions): void {
  const operation = FILE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'file.observation': 'tool_operation',
    'file.tool': options.toolName,
    'file.operation': operation,
    'file.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'file.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'file.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addFileResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const SEARCH_OPERATION_TOOLS = new Map<string, string>([
  ['search_files', 'files'],
  ['search_text', 'text'],
]);

/**
 * Bounded workspace search tool trace observation (#136).
 *
 * Records only allowlisted operation names, result counts, unique file counts
 * and truncation. Queries, globs, paths, matched text and error messages never
 * enter trace attributes. Projection failures are swallowed so tracing never
 * blocks search work.
 */
export interface RecordSearchOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addSearchResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putBoolean(attributes, 'search.truncated', result.truncated);
  if (operation === 'files') {
    if (Array.isArray(result.paths)) attributes['search.count'] = result.paths.length;
    return;
  }
  if (Array.isArray(result.matches)) {
    attributes['search.count'] = result.matches.length;
    const paths = new Set<string>();
    for (const match of result.matches) {
      if (isRecord(match) && typeof match.path === 'string') paths.add(match.path);
    }
    attributes['search.fileCount'] = paths.size;
  }
}

export function recordSearchOperationTrace(options: RecordSearchOperationTraceOptions): void {
  const operation = SEARCH_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'search.observation': 'tool_operation',
    'search.tool': options.toolName,
    'search.operation': operation,
    'search.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'search.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'search.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addSearchResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const CODE_INTELLIGENCE_OPERATION_TOOLS = new Map<string, string>([
  ['code_query', 'query'],
  ['code_impact', 'impact'],
  ['code_index', 'index'],
  ['code_review_evidence', 'review_evidence'],
]);
const CODE_INTELLIGENCE_QUERY_KINDS = new Set([
  'symbols',
  'summary',
  'callers',
  'references',
  'heritage',
  'dependents',
  'imports',
  'callees',
  'skeleton',
]);
const CODE_INTELLIGENCE_IMPACT_BASES = new Set(['imports-only']);

/**
 * Bounded code-intelligence structural store tool trace observation (#136).
 *
 * Records only allowlisted operation/query/basis enums, booleans and scalar
 * counts. Refs, commit/ref/generation ids, paths, symbol names, language names,
 * specifiers, call sites, error text and raw result fields never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks code
 * intelligence work.
 */
export interface RecordCodeIntelligenceOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

function addCodeIntelligenceChangeSetAttributes(
  attributes: Record<string, TraceAttributeValue>,
  changeSet: unknown,
): void {
  if (!isRecord(changeSet)) return;
  putArrayCount(attributes, 'codeIntelligence.changedPaths', changeSet.changes);
  putBoolean(attributes, 'codeIntelligence.changeSetTruncated', changeSet.truncated);
}

function addCodeIntelligenceQueryAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'codeIntelligence.queryKind', result.query, CODE_INTELLIGENCE_QUERY_KINDS);
  putBoolean(attributes, 'codeIntelligence.truncated', result.truncated);
  putNonNegativeInteger(attributes, 'codeIntelligence.fileCount', result.fileCount);
  putNonNegativeInteger(attributes, 'codeIntelligence.symbolCount', result.symbolCount);
  putNonNegativeInteger(attributes, 'codeIntelligence.unparsedCount', preferredCount(result.unparsedCount, result.unparsedPaths));
  putBoolean(attributes, 'codeIntelligence.unparsedTruncated', result.unparsedTruncated);
  putArrayCount(attributes, 'codeIntelligence.languageCount', result.languages);
  putNonNegativeInteger(attributes, 'codeIntelligence.unrecordedCount', preferredCount(undefined, result.unrecordedPaths));
  putBoolean(attributes, 'codeIntelligence.unrecordedTruncated', result.unrecordedTruncated);
  putNonNegativeInteger(attributes, 'codeIntelligence.unresolvedCount', preferredCount(undefined, result.unresolvedPaths));
  putBoolean(attributes, 'codeIntelligence.unresolvedTruncated', result.unresolvedTruncated);
  const items = result.query === 'symbols'
    ? result.symbols
    : result.query === 'callers'
      ? result.calls
      : result.query === 'references'
        ? result.references
        : result.query === 'heritage'
          ? result.heritage
          : result.query === 'dependents'
            ? result.dependents
            : result.query === 'imports'
              ? result.imports
              : result.query === 'callees'
                ? result.callees
                : result.query === 'skeleton'
                  ? result.symbols
                  : undefined;
  putArrayCount(attributes, 'codeIntelligence.itemCount', items);
  if (result.query === 'imports') {
    putBoolean(attributes, 'codeIntelligence.importsPresent', result.importsPresent);
  }
  if (result.query === 'skeleton') {
    putBoolean(attributes, 'codeIntelligence.skeletonPresent', result.skeletonPresent);
  }
  if (result.query === 'callees') {
    putBoolean(attributes, 'codeIntelligence.callsRecorded', result.callsRecorded);
    putBoolean(attributes, 'codeIntelligence.calleesPresent', result.calleesPresent);
  }
}

function addCodeIntelligenceResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'query') {
    addCodeIntelligenceQueryAttributes(attributes, result);
    return;
  }
  if (operation === 'index') {
    attributes['codeIntelligence.generationPresent'] = hasNonEmptyText(result.generationId);
    putNonNegativeInteger(attributes, 'codeIntelligence.fileCount', result.fileCount);
    putArrayCount(attributes, 'codeIntelligence.skippedCount', result.skippedPaths);
    putBoolean(attributes, 'codeIntelligence.skippedTruncated', result.skippedTruncated);
    return;
  }
  if (operation === 'impact') {
    addCodeIntelligenceChangeSetAttributes(attributes, result.changeSet);
    const impact = isRecord(result.impact) ? result.impact : undefined;
    if (impact === undefined) return;
    putAllowedEnum(attributes, 'codeIntelligence.impactBasis', impact.basis, CODE_INTELLIGENCE_IMPACT_BASES);
    putArrayCount(attributes, 'codeIntelligence.targetCount', impact.targets);
    putNonNegativeInteger(attributes, 'codeIntelligence.missingCount', preferredCount(undefined, impact.missingPaths));
    putBoolean(attributes, 'codeIntelligence.impactTruncated', impact.truncated);
    putNonNegativeInteger(attributes, 'codeIntelligence.unparsedCount', preferredCount(undefined, impact.unparsedPaths));
    putBoolean(attributes, 'codeIntelligence.unparsedTruncated', impact.unparsedTruncated);
    return;
  }
  if (operation === 'review_evidence') {
    addCodeIntelligenceChangeSetAttributes(attributes, result.changeSet);
    const evidence = isRecord(result.evidence) ? result.evidence : undefined;
    if (evidence === undefined) return;
    putArrayCount(attributes, 'codeIntelligence.targetCount', evidence.targets);
    putBoolean(attributes, 'codeIntelligence.evidenceTruncated', evidence.truncated);
    putNonNegativeInteger(attributes, 'codeIntelligence.missingCount', preferredCount(undefined, evidence.missingPaths));
    putBoolean(attributes, 'codeIntelligence.missingTruncated', evidence.missingTruncated);
    putNonNegativeInteger(attributes, 'codeIntelligence.unparsedCount', preferredCount(undefined, evidence.unparsedPaths));
    putBoolean(attributes, 'codeIntelligence.unparsedTruncated', evidence.unparsedTruncated);
    putNonNegativeInteger(
      attributes,
      'codeIntelligence.callsUnrecordedCount',
      preferredCount(undefined, evidence.callsUnrecordedPaths),
    );
    putBoolean(attributes, 'codeIntelligence.callsUnrecordedTruncated', evidence.callsUnrecordedTruncated);
  }
}

export function recordCodeIntelligenceOperationTrace(options: RecordCodeIntelligenceOperationTraceOptions): void {
  const operation = CODE_INTELLIGENCE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'codeIntelligence.observation': 'tool_operation',
    'codeIntelligence.tool': options.toolName,
    'codeIntelligence.operation': operation,
    'codeIntelligence.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'codeIntelligence.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'codeIntelligence.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCodeIntelligenceResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

/**
 * Bounded extension catalog discovery tool trace observation (#136).
 *
 * Covers skills, MCP, plugin and hook catalogs. Recipe tools are owned by the
 * planning recorder so one invocation produces one tool-operation span.
 * Records only allowlisted operation enums, booleans and scalar counts.
 * Skill names, paths, contents, server names/commands/URLs, provenance
 * fingerprints, plugin names, hook names, queries and error text never enter
 * trace attributes. Projection failures are swallowed so tracing never blocks
 * extension work.
 */
export interface RecordExtensionCatalogOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

const EXTENSION_CATALOG_OPERATION_TOOLS = new Map<string, string>([
  ['skills_list', 'skills_list'],
  ['skills_read', 'skills_read'],
  ['skill_match', 'skill_match'],
  ['skill_load', 'skill_load'],
  ['mcp_list', 'mcp_list'],
  ['mcp_describe', 'mcp_describe'],
  ['mcp_resources', 'mcp_resources'],
  ['mcp_discover', 'mcp_discover'],
  ['mcp_health', 'mcp_health'],
  ['mcp_hub', 'mcp_hub'],
  ['plugin_list', 'plugin_list'],
  ['hook_list', 'hook_list'],
]);

const EXTENSION_STATUSES = new Set(['ready', 'needs_setup', 'disabled', 'unsupported']);
const EXTENSION_TRUST_TIERS = new Set(['bundled', 'workspace', 'user', 'external']);
const EXTENSION_PERSISTENCE_MODES = new Set(['memory_only', 'shared_locked_state', 'session_only']);
const EXTENSION_DETAIL_MODES = new Set(['summary', 'full']);

function addMcpServerInventoryAttributes(
  attributes: Record<string, TraceAttributeValue>,
  servers: unknown,
  options: { readonly pinnedRequired: boolean; readonly state: boolean },
): void {
  if (!Array.isArray(servers)) return;
  let connectedCount = 0;
  let enabledCount = 0;
  let excludedCount = 0;
  let pinnedCount = 0;
  let requiredCount = 0;
  let degradedCount = 0;
  let offlineCount = 0;
  for (const item of servers) {
    if (!isRecord(item)) continue;
    if (item.connected === true) connectedCount += 1;
    if (item.enabled === true) enabledCount += 1;
    if (item.excluded === true) excludedCount += 1;
    if (options.pinnedRequired) {
      if (item.pinned === true) pinnedCount += 1;
      if (item.required === true) requiredCount += 1;
    }
    if (options.state) {
      if (item.state === 'degraded') degradedCount += 1;
      if (item.state === 'offline') offlineCount += 1;
    }
  }
  attributes['extensions.serverCount'] = servers.length;
  attributes['extensions.connectedCount'] = connectedCount;
  attributes['extensions.enabledCount'] = enabledCount;
  attributes['extensions.excludedCount'] = excludedCount;
  if (options.pinnedRequired) {
    attributes['extensions.pinnedCount'] = pinnedCount;
    attributes['extensions.requiredCount'] = requiredCount;
  }
  if (options.state) {
    attributes['extensions.degradedCount'] = degradedCount;
    attributes['extensions.offlineCount'] = offlineCount;
  }
}

function addSkillContentAttributes(
  attributes: Record<string, TraceAttributeValue>,
  skill: unknown,
): void {
  if (!isRecord(skill)) return;
  putAllowedEnum(attributes, 'extensions.trustTier', skill.trustTier, EXTENSION_TRUST_TIERS);
  putBoolean(attributes, 'extensions.contentPresent', typeof skill.content === 'string' && skill.content.length > 0);
  putBoolean(attributes, 'extensions.canonicalPathPresent', hasNonEmptyText(skill.canonicalPath));
  putBoolean(attributes, 'extensions.canonicalSkillPresent', hasNonEmptyText(skill.id));
}

function countArrayTrue(items: unknown, key: string): number | undefined {
  if (!Array.isArray(items)) return undefined;
  let count = 0;
  for (const item of items) {
    if (isRecord(item) && item[key] === true) count += 1;
  }
  return count;
}

function addExtensionCatalogResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'extensions.status', result.status, EXTENSION_STATUSES);
  putBoolean(attributes, 'extensions.available', result.available);
  putBoolean(attributes, 'extensions.ready', result.ready);
  putBoolean(attributes, 'extensions.executed', result.executed);
  putArrayCount(attributes, 'extensions.requirementCount', result.requirements);
  putAllowedEnum(attributes, 'extensions.persistence', result.persistence, EXTENSION_PERSISTENCE_MODES);

  if (operation === 'skills_list' || operation === 'skill_match') {
    putArrayCount(attributes, 'extensions.skillCount', result.skills);
    putNonNegativeInteger(attributes, 'extensions.totalCount', result.total);
    putNonNegativeInteger(attributes, 'extensions.returnedCount', result.returned);
    putBoolean(attributes, 'extensions.truncated', result.truncated);
    putAllowedEnum(attributes, 'extensions.detail', result.detail, EXTENSION_DETAIL_MODES);
    putArrayCount(attributes, 'extensions.duplicateNameCount', result.duplicateNames);
    return;
  }
  if (operation === 'skills_read') {
    addSkillContentAttributes(attributes, result);
    return;
  }
  if (operation === 'skill_load') {
    addSkillContentAttributes(attributes, result.skill);
    return;
  }
  if (operation === 'mcp_list' || operation === 'mcp_discover') {
    addMcpServerInventoryAttributes(attributes, result.servers, { pinnedRequired: true, state: true });
    putBoolean(attributes, 'extensions.nativeToolsRemainVisible', result.nativeToolsRemainVisible);
    putBoolean(attributes, 'extensions.flattenChildTools', result.flattenChildTools);
    return;
  }
  if (operation === 'mcp_health') {
    addMcpServerInventoryAttributes(attributes, result.servers, { pinnedRequired: true, state: true });
    if (!Array.isArray(result.servers)) {
      putNonNegativeInteger(attributes, 'extensions.connectedCount', result.connected);
      putNonNegativeInteger(attributes, 'extensions.enabledCount', result.enabled);
    }
    return;
  }
  if (operation === 'mcp_hub') {
    addMcpServerInventoryAttributes(attributes, result.servers, { pinnedRequired: false, state: false });
    putBoolean(attributes, 'extensions.flattenChildTools', result.flattenChildTools);
    putBoolean(attributes, 'extensions.repoDataStored', result.credentialsStoredInRepository);
    putBoolean(attributes, 'extensions.policyUnchanged', result.authorizationUnchanged);
    return;
  }
  if (operation === 'mcp_describe') {
    putBoolean(attributes, 'extensions.enabled', result.enabled);
    putBoolean(attributes, 'extensions.connected', result.connected);
    putArrayCount(attributes, 'extensions.toolCount', result.tools);
    const provenance = isRecord(result.provenance) ? result.provenance : undefined;
    if (provenance !== undefined) {
      putAllowedEnum(attributes, 'extensions.trustTier', provenance.trustTier, EXTENSION_TRUST_TIERS);
      putBoolean(attributes, 'extensions.provenancePresent', hasNonEmptyText(provenance.source));
      const drift = isRecord(provenance.drift) ? provenance.drift : undefined;
      if (drift !== undefined) {
        putBoolean(attributes, 'extensions.driftDetected', drift.detected);
        putArrayCount(attributes, 'extensions.driftReasonCount', drift.reasons);
      }
    }
    return;
  }
  if (operation === 'mcp_resources') {
    if (Array.isArray(result.servers)) {
      let resourceCount = 0;
      let connectedCount = 0;
      let unknownStatusCount = 0;
      for (const item of result.servers) {
        if (!isRecord(item)) continue;
        if (Array.isArray(item.resources)) resourceCount += item.resources.length;
        if (item.connected === true) connectedCount += 1;
        if (item.status === 'unknown') unknownStatusCount += 1;
      }
      attributes['extensions.serverCount'] = result.servers.length;
      attributes['extensions.resourceCount'] = resourceCount;
      attributes['extensions.connectedCount'] = connectedCount;
      attributes['extensions.unknownStatusCount'] = unknownStatusCount;
      return;
    }
    putBoolean(attributes, 'extensions.enabled', result.enabled);
    putBoolean(attributes, 'extensions.connected', result.connected);
    putArrayCount(attributes, 'extensions.resourceCount', result.resources);
    return;
  }
  if (operation === 'plugin_list') {
    putArrayCount(attributes, 'extensions.pluginCount', result.plugins);
    putNonNegativeInteger(attributes, 'extensions.enabledPluginCount', countArrayTrue(result.plugins, 'enabled'));
    return;
  }
  if (operation === 'hook_list') {
    putArrayCount(attributes, 'extensions.hookCount', result.hooks);
    putArrayCount(attributes, 'extensions.lifecycleEventCount', result.lifecycleEvents);
  }
}

export function recordExtensionCatalogOperationTrace(options: RecordExtensionCatalogOperationTraceOptions): void {
  const operation = EXTENSION_CATALOG_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'extensions.observation': 'tool_operation',
    'extensions.tool': options.toolName,
    'extensions.operation': operation,
    'extensions.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'extensions.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'extensions.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addExtensionCatalogResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

/**
 * Bounded extension lifecycle tool trace observation (#136).
 *
 * Records only allowlisted operation enums, booleans and scalar counts for
 * skill/MCP install and removal. Names, sources, paths, commands, URLs,
 * target names, config paths, source revisions/digests, duplicate details and
 * errors never enter trace attributes. Projection failures are swallowed.
 */
export interface RecordExtensionLifecycleOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

const EXTENSION_LIFECYCLE_OPERATION_TOOLS = new Map<string, string>([
  ['skills_install', 'skills_install'],
  ['skills_remove', 'skills_remove'],
  ['mcp_install', 'mcp_install'],
  ['mcp_remove', 'mcp_remove'],
  ['plugin_install', 'plugin_install'],
  ['plugin_enable', 'plugin_enable'],
  ['plugin_disable', 'plugin_disable'],
  ['plugin_remove', 'plugin_remove'],
  ['hook_register', 'hook_register'],
  ['hook_remove', 'hook_remove'],
]);

const EXTENSION_RECOVERY_STATUSES = new Set(['completed']);

function addExtensionLifecycleResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'extensions.status', result.status, EXTENSION_STATUSES);
  putBoolean(attributes, 'extensions.available', result.available);
  putBoolean(attributes, 'extensions.ready', result.ready);
  putBoolean(attributes, 'extensions.executed', result.executed);
  putAllowedEnum(attributes, 'extensions.persistence', result.persistence, EXTENSION_PERSISTENCE_MODES);
  if (operation === 'plugin_install' || operation === 'plugin_enable' || operation === 'plugin_disable') {
    putBoolean(attributes, 'extensions.changed', result.changed);
    putBoolean(attributes, 'extensions.enabled', result.enabled);
    putBoolean(attributes, 'extensions.previousEnabledPresent', typeof result.previousEnabled === 'boolean');
    putAllowedEnum(attributes, 'extensions.trustTier', result.trustTier, EXTENSION_TRUST_TIERS);
    return;
  }
  if (operation === 'plugin_remove') {
    putBoolean(attributes, 'extensions.changed', result.changed);
    putBoolean(attributes, 'extensions.removed', result.removed);
    return;
  }
  if (operation === 'hook_register') {
    putBoolean(attributes, 'extensions.registered', result.registered);
    return;
  }
  if (operation === 'hook_remove') {
    putBoolean(attributes, 'extensions.removed', result.removed);
    return;
  }
  if (Array.isArray(result.targets)) {
    attributes['extensions.targetCount'] = result.targets.length;
    attributes['extensions.unifiedTargetPresent'] = result.targets.includes('unified-mpc');
  }
  if (operation === 'skills_install') {
    putArrayCount(attributes, 'extensions.installedPathCount', result.installedPaths);
    return;
  }
  if (operation === 'skills_remove') {
    putArrayCount(attributes, 'extensions.removedPathCount', result.removedPaths);
    putArrayCount(attributes, 'extensions.legacyDuplicateCount', result.legacyDuplicates);
    return;
  }
  if (operation === 'mcp_install') {
    putArrayCount(attributes, 'extensions.updatedConfigFileCount', result.updatedConfigFiles);
    putBoolean(attributes, 'extensions.managedSourcePresent', hasNonEmptyText(result.managedSourcePath));
    putBoolean(attributes, 'extensions.sourceRevisionPresent', hasNonEmptyText(result.sourceRevision));
    putBoolean(attributes, 'extensions.sourceDigestPresent', hasNonEmptyText(result.sourceContentSha256));
    return;
  }
  putArrayCount(attributes, 'extensions.updatedConfigFileCount', result.updatedConfigFiles);
  putBoolean(attributes, 'extensions.processTerminated', result.processTerminated);
  putArrayCount(attributes, 'extensions.removedPathCount', result.removedPaths);
  putAllowedEnum(attributes, 'extensions.recoveryStatus', result.recoveryStatus, EXTENSION_RECOVERY_STATUSES);
  putArrayCount(attributes, 'extensions.recoveryIdCount', result.recoveryIds);
  putArrayCount(attributes, 'extensions.legacyDuplicateCount', result.legacyDuplicates);
}

export function recordExtensionLifecycleOperationTrace(options: RecordExtensionLifecycleOperationTraceOptions): void {
  const operation = EXTENSION_LIFECYCLE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'extensions.observation': 'tool_operation',
    'extensions.tool': options.toolName,
    'extensions.operation': operation,
    'extensions.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'extensions.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'extensions.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addExtensionLifecycleResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

/**
 * Bounded core harness/bootstrap tool trace observation (#136).
 *
 * Records only allowlisted operation enums, booleans and scalar counts for
 * workspace/task bootstrap, policy snapshot, pre-edit preparation and Ponytail
 * session control. Hashes, paths, workspace/goal ids, policy directives,
 * skill content, check names, resume event payloads and errors never enter
 * trace attributes. Projection failures are swallowed.
 */
export interface RecordHarnessBootstrapOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

const HARNESS_BOOTSTRAP_OPERATION_TOOLS = new Map<string, string>([
  ['workspace_bootstrap', 'workspace_bootstrap'],
  ['task_bootstrap', 'task_bootstrap'],
  ['policy_snapshot', 'policy_snapshot'],
  ['prepare_code_change', 'prepare_code_change'],
  ['ponytail_session', 'ponytail_session'],
]);

const HARNESS_TRUST_TIERS = new Set(['bundled', 'workspace', 'user', 'external']);
const HARNESS_THAI_RAG_HEALTH_STATES = new Set(['stopped', 'starting', 'ready', 'degraded', 'stopping']);
const HARNESS_THAI_RAG_STATES = new Set(['running', 'unavailable', 'stale', 'unknown']);
const HARNESS_AUTHORIZATION_MODES = new Set(['full_bypass']);
const HARNESS_PERMISSION_PROFILES = new Set(['full']);
const HARNESS_BYPASS_REASONS = new Set(['trusted-full-bypass']);
const HARNESS_PONYTAIL_PERSISTENCE = new Set(['session_only']);
const HARNESS_STRUCTURAL_EVIDENCE_REASONS = new Set(['no-generation', 'outside-workspace', 'unavailable', 'error']);

function addHarnessSkillSummaryAttributes(
  attributes: Record<string, TraceAttributeValue>,
  skill: unknown,
): void {
  if (!isRecord(skill)) return;
  putAllowedEnum(attributes, 'harness.sessionStartSkillTrustTier', skill.trustTier, HARNESS_TRUST_TIERS);
  putBoolean(attributes, 'harness.sessionStartSkillContentPresent', hasNonEmptyText(skill.content));
}

function addHarnessPolicySnapshotAttributes(
  attributes: Record<string, TraceAttributeValue>,
  policy: unknown,
): void {
  if (!isRecord(policy)) return;
  putBoolean(attributes, 'harness.policyReady', policy.ready);
  const policies = policy.policies;
  if (!Array.isArray(policies)) return;
  attributes['harness.policyCount'] = policies.length;
  let serverCount = 0;
  let skillCount = 0;
  let capabilityCount = 0;
  let mandatoryCount = 0;
  let availableCount = 0;
  let unavailableCount = 0;
  let configuredCount = 0;
  let discoveredCount = 0;
  for (const entry of policies) {
    if (!isRecord(entry)) continue;
    if (entry.resourceType === 'server') serverCount += 1;
    else if (entry.resourceType === 'skill') skillCount += 1;
    else if (entry.resourceType === 'capability') capabilityCount += 1;
    if (entry.mandatory === true) mandatoryCount += 1;
    if (entry.available === true) availableCount += 1;
    else if (entry.available === false) unavailableCount += 1;
    if (entry.source === 'configured') configuredCount += 1;
    else if (entry.source === 'discovered') discoveredCount += 1;
  }
  attributes['harness.policyServerCount'] = serverCount;
  attributes['harness.policySkillCount'] = skillCount;
  attributes['harness.policyCapabilityCount'] = capabilityCount;
  attributes['harness.policyMandatoryCount'] = mandatoryCount;
  attributes['harness.policyAvailableCount'] = availableCount;
  attributes['harness.policyUnavailableCount'] = unavailableCount;
  attributes['harness.policyConfiguredCount'] = configuredCount;
  attributes['harness.policyDiscoveredCount'] = discoveredCount;
}

function addHarnessBootstrapResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'workspace_bootstrap') {
    putBoolean(attributes, 'harness.ready', result.ready);
    putBoolean(attributes, 'harness.agentsMdLoaded', result.agentsMdLoaded);
    putBoolean(attributes, 'harness.agentsMdHashPresent', hasNonEmptyText(result.agentsMdHash));
    putBoolean(attributes, 'harness.harnessFingerprintPresent', hasNonEmptyText(result.harnessFingerprint));
    addHarnessSkillSummaryAttributes(attributes, result.sessionStartSkill);
    const mandatoryMcp = isRecord(result.mandatoryMcp) ? result.mandatoryMcp : undefined;
    if (mandatoryMcp !== undefined) {
      putBoolean(attributes, 'harness.mandatoryMcpReady', mandatoryMcp.ready);
      putArrayCount(attributes, 'harness.mandatoryMcpServerCount', mandatoryMcp.servers);
      putNonNegativeInteger(attributes, 'harness.mandatoryMcpConnectedCount', countArrayTrue(mandatoryMcp.servers, 'connected'));
      putNonNegativeInteger(attributes, 'harness.mandatoryMcpPinnedCount', countArrayTrue(mandatoryMcp.servers, 'pinned'));
    }
    const thaiRag = isRecord(result.thaiRag) ? result.thaiRag : undefined;
    if (thaiRag !== undefined) {
      putAllowedEnum(attributes, 'harness.thaiRagHealthState', thaiRag.state, HARNESS_THAI_RAG_HEALTH_STATES);
      const components = isRecord(thaiRag.components) ? thaiRag.components : undefined;
      if (components !== undefined) {
        putBoolean(attributes, 'harness.thaiRagWorkerReachable', components.workerReachable);
        putBoolean(attributes, 'harness.thaiRagSqliteAvailable', components.sqliteAvailable);
        putBoolean(attributes, 'harness.thaiRagFtsAvailable', components.ftsAvailable);
        putBoolean(attributes, 'harness.thaiRagLexicalRetrievalAvailable', components.lexicalRetrievalAvailable);
        putArrayCount(attributes, 'harness.thaiRagActiveJobCount', components.activeJobs);
      }
    }
    putBoolean(attributes, 'harness.thaiRagBypassed', result.thaiRagBypassed);
    putAllowedEnum(attributes, 'harness.bypassReason', result.bypassReason, HARNESS_BYPASS_REASONS);
    putAllowedEnum(attributes, 'harness.thaiRagState', result.thaiRagState, HARNESS_THAI_RAG_STATES);
    putAllowedEnum(attributes, 'harness.authzMode', result.authorizationMode, HARNESS_AUTHORIZATION_MODES);
    putAllowedEnum(attributes, 'harness.permissionProfile', result.permissionProfile, HARNESS_PERMISSION_PROFILES);
    if (result.preferredGoal !== undefined) {
      attributes['harness.preferredGoalPresent'] = result.preferredGoal !== null;
    }
    if (Object.prototype.hasOwnProperty.call(result, 'resume')) {
      const resume = result.resume;
      if (resume === null) {
        attributes['harness.resumeState'] = 'unavailable';
      } else if (isRecord(resume)) {
        attributes['harness.resumeState'] = 'available';
        putArrayCount(attributes, 'harness.resumeEventCount', resume.events);
        putBoolean(attributes, 'harness.resumeTruncated', resume.truncated);
        const openReferences = isRecord(resume.openReferences) ? resume.openReferences : undefined;
        if (openReferences !== undefined) {
          putNonNegativeInteger(attributes, 'harness.resumeOpenReferenceCount', openReferences.count);
        }
      }
    }
    return;
  }
  if (operation === 'task_bootstrap') {
    putBoolean(attributes, 'harness.ready', result.ready);
    addHarnessPolicySnapshotAttributes(attributes, result.policy);
    addHarnessSkillSummaryAttributes(attributes, result.sessionStartSkill);
    return;
  }
  if (operation === 'policy_snapshot') {
    putBoolean(attributes, 'harness.ready', result.ready);
    addHarnessPolicySnapshotAttributes(attributes, result);
    return;
  }
  if (operation === 'prepare_code_change') {
    putBoolean(attributes, 'harness.ready', result.ready);
    putBoolean(attributes, 'harness.authorized', result.authorized);
    putBoolean(attributes, 'harness.bypassed', result.bypassed);
    putAllowedEnum(attributes, 'harness.bypassReason', result.bypassReason, HARNESS_BYPASS_REASONS);
    putAllowedEnum(attributes, 'harness.authzMode', result.authorizationMode, HARNESS_AUTHORIZATION_MODES);
    putAllowedEnum(attributes, 'harness.permissionProfile', result.permissionProfile, HARNESS_PERMISSION_PROFILES);
    putAllowedEnum(attributes, 'harness.thaiRagState', result.thaiRagState, HARNESS_THAI_RAG_STATES);
    const checks = Array.isArray(result.checks) ? result.checks : undefined;
    if (checks !== undefined) {
      attributes['harness.checkCount'] = checks.length;
      attributes['harness.thaiRagPreEditCheck'] = checks.includes('thai-rag/pre_edit_context')
        || checks.includes('thai-rag/pre_edit_context:bypassed');
      attributes['harness.godkillerCheck'] = checks.includes('godkiller/gk_task');
    }
    if (Object.prototype.hasOwnProperty.call(result, 'preparationReceipt')) {
      attributes['harness.preparationReceiptPresent'] = isRecord(result.preparationReceipt);
    }
    const structural = isRecord(result.structuralEvidence) ? result.structuralEvidence : undefined;
    if (structural !== undefined) {
      putBoolean(attributes, 'harness.structuralEvidenceAvailable', structural.available);
      if (structural.available === true) {
        const imports = isRecord(structural.imports) ? structural.imports : undefined;
        const callees = isRecord(structural.callees) ? structural.callees : undefined;
        const skeleton = isRecord(structural.skeleton) ? structural.skeleton : undefined;
        putBoolean(attributes, 'harness.structuralImportsPresent', imports?.importsPresent);
        putBoolean(attributes, 'harness.structuralCalleesPresent', callees?.calleesPresent);
        putBoolean(attributes, 'harness.structuralSkeletonPresent', skeleton?.skeletonPresent);
        putArrayCount(attributes, 'harness.structuralImportCount', imports?.imports);
        putArrayCount(attributes, 'harness.structuralCalleeCount', callees?.callees);
        putArrayCount(attributes, 'harness.structuralSymbolCount', skeleton?.symbols);
      } else if (structural.available === false) {
        putAllowedEnum(attributes, 'harness.structuralEvidenceReason', structural.reason, HARNESS_STRUCTURAL_EVIDENCE_REASONS);
      }
    }
    return;
  }
  putBoolean(attributes, 'harness.ponytailApplied', result.applied);
  putBoolean(attributes, 'harness.ponytailSuppressed', result.suppressed);
  putAllowedEnum(attributes, 'harness.ponytailPersistence', result.persistence, HARNESS_PONYTAIL_PERSISTENCE);
  if (Object.prototype.hasOwnProperty.call(result, 'goalId')) {
    attributes['harness.ponytailGoalScoped'] = hasNonEmptyText(result.goalId);
  }
}

export function recordHarnessBootstrapOperationTrace(options: RecordHarnessBootstrapOperationTraceOptions): void {
  const operation = HARNESS_BOOTSTRAP_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'harness.observation': 'tool_operation',
    'harness.tool': options.toolName,
    'harness.operation': operation,
    'harness.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'harness.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'harness.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addHarnessBootstrapResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const DISPATCH_OPERATION_TOOLS = new Map<string, string>([
  ['tool_batch', 'batch'],
  ['mcp_call', 'call'],
  ['web_fetch', 'web_fetch'],
]);

function addDispatchResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'batch') {
    const summary = isRecord(result.summary) ? result.summary : undefined;
    if (summary !== undefined) {
      putNonNegativeInteger(attributes, 'dispatch.batchTotal', summary.total);
      putNonNegativeInteger(attributes, 'dispatch.batchSucceeded', summary.succeeded);
      putNonNegativeInteger(attributes, 'dispatch.batchFailed', summary.failed);
      putNonNegativeInteger(attributes, 'dispatch.batchSkipped', summary.skipped);
      putNonNegativeInteger(attributes, 'dispatch.batchTimedOut', summary.timedOut);
      putNonNegativeInteger(attributes, 'dispatch.batchCancelled', summary.cancelled);
    }
    putArrayCount(attributes, 'dispatch.batchResultCount', result.results);
    return;
  }
  if (operation === 'call') {
    putArrayCount(attributes, 'dispatch.mcpContentCount', result.content);
    putBoolean(attributes, 'dispatch.mcpStructuredContentPresent', result.structuredContent !== undefined);
    putBoolean(attributes, 'dispatch.mcpChildError', result.isError);
    return;
  }
  putBoolean(attributes, 'dispatch.webDryRun', result.dry_run ?? result.dryRun);
  putNonNegativeInteger(attributes, 'dispatch.webHttpStatus', result.status);
  putBoolean(attributes, 'dispatch.webTruncated', result.truncated);
  putNonNegativeInteger(attributes, 'dispatch.webByteLength', result.byte_length ?? result.byteLength);
  const hasText = typeof result.text === 'string';
  const hasBinary = typeof result.data_base64 === 'string' || typeof result.dataBase64 === 'string';
  if (hasText || hasBinary) attributes['dispatch.webBodyKind'] = hasText ? 'text' : 'binary';
}

/**
 * Bounded core dispatch/bridge tool trace observation (#136).
 *
 * Covers `tool_batch`, `mcp_call` and `web_fetch`. Records only allowlisted
 * operation names, outcomes, counts, booleans and derived body kinds. URLs,
 * headers, request bodies, child tool names/arguments, child content, batch
 * inputs/values/errors, response text/base64 and error messages never enter
 * trace attributes. Projection failures are swallowed.
 */
export interface RecordDispatchOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordDispatchOperationTrace(options: RecordDispatchOperationTraceOptions): void {
  const operation = DISPATCH_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'dispatch.observation': 'tool_operation',
    'dispatch.tool': options.toolName,
    'dispatch.operation': operation,
    'dispatch.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'dispatch.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'dispatch.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addDispatchResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const CAPABILITY_OPERATION_TOOLS = new Map<string, string>([
  ['accessibility', 'accessibility'],
  ['audio', 'audio'],
  ['clipboard', 'clipboard'],
  ['computer_use', 'computer_use'],
  ['dom_cdp', 'dom_cdp'],
  ['file_dialog', 'file_dialog'],
  ['health', 'health'],
  ['input_event', 'input_event'],
  ['notification', 'notification'],
  ['office', 'office'],
  ['scheduler', 'scheduler'],
  ['screen_record', 'screen_record'],
  ['system_info', 'system_info'],
  ['ui_target_action', 'ui_target_action'],
  ['vision', 'vision'],
  ['vision_annotated_capture', 'vision_annotated_capture'],
  ['window', 'window'],
  ['wsl_exec', 'wsl_exec'],
  ['wsl_fs', 'wsl_fs'],
]);

const CAPABILITY_RESULT_BOOLEANS: readonly (readonly [string, readonly string[]])[] = [
  ['capability.dryRun', ['dry_run', 'dryRun']],
  ['capability.available', ['available']],
  ['capability.ready', ['ready']],
  ['capability.local', ['local']],
  ['capability.timedOut', ['timed_out', 'timedOut']],
  ['capability.matched', ['matched']],
  ['capability.exists', ['exists']],
  ['capability.isDirectory', ['is_directory', 'isDirectory']],
];

const CAPABILITY_RESULT_ARRAYS: readonly (readonly [string, string])[] = [
  ['capability.taskCount', 'tasks'],
  ['capability.tabCount', 'tabs'],
  ['capability.stepCount', 'steps'],
  ['capability.windowCount', 'windows'],
  ['capability.markCount', 'marks'],
  ['capability.pathCount', 'paths'],
  ['capability.itemCount', 'items'],
  ['capability.resultCount', 'results'],
  ['capability.eventCount', 'events'],
  ['capability.processCount', 'processes'],
  ['capability.displayCount', 'displays'],
  ['capability.deviceCount', 'devices'],
  ['capability.elementCount', 'elements'],
];

function capabilityResultBoolean(result: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (result[key] !== undefined) return result[key];
  }
  return undefined;
}

function addCapabilityResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  for (const [attribute, keys] of CAPABILITY_RESULT_BOOLEANS) {
    putBoolean(attributes, attribute, capabilityResultBoolean(result, keys));
  }
  for (const [attribute, key] of CAPABILITY_RESULT_ARRAYS) {
    putArrayCount(attributes, attribute, result[key]);
  }
  if (isRecord(result.capabilities)) {
    attributes['capability.capabilityCount'] = Object.keys(result.capabilities).length;
  }
}

/**
 * Bounded capability tool trace observation (#136).
 *
 * Covers the host capability tools that do not already have a dedicated
 * observation path. Records only allowlisted operation names, outcomes,
 * counts and booleans. Tool arguments, file paths, clipboard/text content,
 * URLs, window/element identifiers, process output, warnings, errors and raw
 * provider payloads never enter trace attributes. Projection failures are
 * swallowed.
 */
export interface RecordCapabilityOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordCapabilityOperationTrace(options: RecordCapabilityOperationTraceOptions): void {
  const operation = CAPABILITY_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'capability.observation': 'tool_operation',
    'capability.tool': options.toolName,
    'capability.operation': operation,
    'capability.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'capability.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'capability.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCapabilityResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const TOOL_DISCOVERY_OPERATION_TOOLS = new Map<string, string>([
  ['capabilities', 'capabilities'],
  ['tool_search', 'tool_search'],
  ['tool_dynamic_filter', 'tool_dynamic_filter'],
  ['tool_function_find', 'tool_function_find'],
  ['tool_describe', 'tool_describe'],
  ['tool_categories', 'tool_categories'],
  ['tool_aliases', 'tool_aliases'],
  ['tool_schema_list', 'tool_schema_list'],
  ['tool_schema_register', 'tool_schema_register'],
]);

const DISCOVERY_STATUSES = new Set(['ready', 'needs_setup', 'disabled', 'unsupported']);
const DISCOVERY_ROUTES = new Set(['workspace', 'debug', 'test', 'review', 'frontend', 'release']);
const DISCOVERY_RERANKER_DISPOSITIONS = new Set(['deterministic', 'unavailable', 'unsupported']);
const DISCOVERY_CONTRACT_SOURCES = new Set(['upgrade-tool-contracts', 'primitive-registry', 'primitive-registry-canonical']);
const DISCOVERY_SCHEMA_DETAILS = new Set(['summary', 'full']);
const DISCOVERY_PERSISTENCE = new Set(['memory_only', 'session_locked_state']);

function addToolDiscoveryResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'discovery.status', result.status, DISCOVERY_STATUSES);
  putBoolean(attributes, 'discovery.available', result.available);
  putBoolean(attributes, 'discovery.ready', result.ready);
  putBoolean(attributes, 'discovery.executed', result.executed);
  putBoolean(attributes, 'discovery.policyUnchanged', result.authorizationUnchanged);
  putBoolean(attributes, 'discovery.primitiveToolsRemainAvailable', result.primitiveToolsRemainAvailable);
  const harnessSurface = isRecord(result.harnessSurface) ? result.harnessSurface : undefined;
  if (harnessSurface !== undefined) {
    putBoolean(attributes, 'discovery.harnessWorkspaceBootstrap', harnessSurface.workspaceBootstrap);
    putBoolean(attributes, 'discovery.harnessPrepareCodeChange', harnessSurface.prepareCodeChange);
  }
  if (operation === 'tool_search' || operation === 'tool_dynamic_filter' || operation === 'tool_function_find') {
    putArrayCount(attributes, 'discovery.matchCount', result.matches);
    putArrayCount(attributes, 'discovery.rankedCandidateCount', result.rankedCandidates);
    putNonNegativeInteger(attributes, 'discovery.totalMatches', result.totalMatches);
    putNonNegativeInteger(attributes, 'discovery.limit', result.limit);
    putAllowedEnum(attributes, 'discovery.route', result.route, DISCOVERY_ROUTES);
    const reranker = isRecord(result.reranker) ? result.reranker : undefined;
    if (reranker !== undefined) {
      putAllowedEnum(attributes, 'discovery.rerankerDisposition', reranker.disposition, DISCOVERY_RERANKER_DISPOSITIONS);
      putBoolean(attributes, 'discovery.rerankerLocalExecutionPerformed', reranker.localExecutionPerformed);
      putBoolean(attributes, 'discovery.rerankerDeterministicFallbackApplied', reranker.deterministicFallbackApplied);
    }
    return;
  }
  if (operation === 'tool_describe') {
    putBoolean(attributes, 'discovery.found', result.found);
    putAllowedEnum(attributes, 'discovery.contractSource', result.contractSource, DISCOVERY_CONTRACT_SOURCES);
    putBoolean(attributes, 'discovery.schemaPresent', result.schema !== undefined);
    putBoolean(attributes, 'discovery.inputSchemaPresent', result.inputSchema !== undefined);
    putBoolean(attributes, 'discovery.outputSchemaPresent', result.outputSchema !== undefined);
    putBoolean(attributes, 'discovery.annotationsPresent', result.annotations !== undefined);
    putBoolean(attributes, 'discovery.executionPresent', result.execution !== undefined);
    return;
  }
  if (operation === 'capabilities' || operation === 'tool_categories') {
    putArrayCount(attributes, 'discovery.categoryCount', result.categories);
    putNonNegativeInteger(attributes, 'discovery.totalUpgradeTools', result.totalUpgradeTools);
    return;
  }
  if (operation === 'tool_aliases') {
    if (isRecord(result.aliases)) attributes['discovery.aliasCount'] = Object.keys(result.aliases).length;
    return;
  }
  if (operation === 'tool_schema_list') {
    putArrayCount(attributes, 'discovery.schemaCount', result.schemas);
    putNonNegativeInteger(attributes, 'discovery.total', result.total);
    putAllowedEnum(attributes, 'discovery.detail', result.detail, DISCOVERY_SCHEMA_DETAILS);
    putBoolean(attributes, 'discovery.catalogFingerprintPresent', hasNonEmptyText(result.catalogFingerprint));
    putAllowedEnum(attributes, 'discovery.persistence', result.persistence, DISCOVERY_PERSISTENCE);
    return;
  }
  putBoolean(attributes, 'discovery.registered', result.registered);
  putBoolean(attributes, 'discovery.backwardCompatible', result.backwardCompatible);
  putAllowedEnum(attributes, 'discovery.persistence', result.persistence, DISCOVERY_PERSISTENCE);
}

/**
 * Bounded tool discovery/schema introspection trace observation (#136).
 *
 * Covers `capabilities`, `tool_search`, `tool_dynamic_filter`,
 * `tool_function_find`, `tool_describe`, `tool_categories`, `tool_aliases`,
 * `tool_schema_list` and `tool_schema_register`. Records only allowlisted
 * operation names, outcomes, counts, booleans and bounded enums. Queries,
 * prompts, tool names, descriptions, schemas, aliases, categories, schema
 * fingerprints, persistence paths and errors never enter trace attributes.
 * Projection failures are swallowed.
 */
export interface RecordToolDiscoveryOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordToolDiscoveryOperationTrace(options: RecordToolDiscoveryOperationTraceOptions): void {
  const operation = TOOL_DISCOVERY_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'discovery.observation': 'tool_operation',
    'discovery.tool': options.toolName,
    'discovery.operation': operation,
    'discovery.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'discovery.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'discovery.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addToolDiscoveryResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const DIAGNOSTICS_OPERATION_TOOLS = new Map<string, string>([
  ['live_logs_status', 'live_logs_status'],
  ['live_logs_query', 'live_logs_query'],
  ['telemetry_dashboard', 'telemetry_dashboard'],
  ['context_economy_stats', 'context_economy_stats'],
  ['execution_plan', 'execution_plan'],
  ['recovery_status', 'recovery_status'],
]);

const DIAGNOSTICS_STATUSES = new Set(['ready', 'needs_setup', 'disabled', 'unsupported']);
const DIAGNOSTICS_SOURCES = new Set(['activity-tracker', 'runtime-counters', 'mcp-activity.log']);
const DIAGNOSTICS_SOURCE_STATES = new Set(['active', 'idle']);
const DIAGNOSTICS_ROUTES = new Set(['workspace', 'debug', 'test', 'review', 'frontend', 'release']);
const DIAGNOSTICS_TRACE_EXPORT_STATUSES = new Set(['delivered', 'empty', 'failed', 'unavailable']);
const DIAGNOSTICS_RECONNECT_STATES = new Set(['enabled-at-transport-boundary']);
const DIAGNOSTICS_STALE_CONTINUATION_STATES = new Set(['unverified']);
const DIAGNOSTICS_INDEX_RECOVERY_STATES = new Set(['rebuildable']);

function addDiagnosticsResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'diagnostics.status', result.status, DIAGNOSTICS_STATUSES);
  putBoolean(attributes, 'diagnostics.available', result.available);
  putBoolean(attributes, 'diagnostics.ready', result.ready);
  putBoolean(attributes, 'diagnostics.executed', result.executed);
  if (operation === 'live_logs_status') {
    putAllowedEnum(attributes, 'diagnostics.sourceState', result.sourceState, DIAGNOSTICS_SOURCE_STATES);
    putNonNegativeInteger(attributes, 'diagnostics.bytes', result.bytes);
    putNonNegativeInteger(attributes, 'diagnostics.boundedReadBytes', result.boundedReadBytes);
    putBoolean(attributes, 'diagnostics.updatedAtPresent',
      result.updatedAt === null || typeof result.updatedAt === 'string' ? hasNonEmptyText(result.updatedAt) : undefined);
    return;
  }
  if (operation === 'live_logs_query') {
    putArrayCount(attributes, 'diagnostics.eventCount', result.events);
    putNonNegativeInteger(attributes, 'diagnostics.returned', result.returned);
    putNonNegativeInteger(attributes, 'diagnostics.limit', result.limit);
    putNonNegativeInteger(attributes, 'diagnostics.boundedReadBytes', result.boundedReadBytes);
    const filters = isRecord(result.filters) ? result.filters : undefined;
    if (filters !== undefined) {
      const filterPresent = (value: unknown): boolean | undefined =>
        value === null || typeof value === 'string' ? hasNonEmptyText(value) : undefined;
      putBoolean(attributes, 'diagnostics.hasToolFilter', filterPresent(filters.toolName));
      putBoolean(attributes, 'diagnostics.hasCorrelationFilter', filterPresent(filters.correlationId));
      putBoolean(attributes, 'diagnostics.hasPhaseFilter', filterPresent(filters.phase));
      putBoolean(attributes, 'diagnostics.hasResultCodeFilter', filterPresent(filters.resultCode));
      putBoolean(attributes, 'diagnostics.hasWorkspaceFilter', filterPresent(filters.workspaceId));
    }
    return;
  }
  if (operation === 'telemetry_dashboard') {
    putAllowedEnum(attributes, 'diagnostics.source', result.source, DIAGNOSTICS_SOURCES);
    putNonNegativeInteger(attributes, 'diagnostics.mcpCalls', result.mcpCalls);
    putNonNegativeInteger(attributes, 'diagnostics.completedCalls', result.completedCalls);
    putNonNegativeInteger(attributes, 'diagnostics.errors', result.errors);
    putNonNegativeInteger(attributes, 'diagnostics.active', result.active);
    putFiniteNumber(attributes, 'diagnostics.averageLatencyMs', result.averageLatencyMs);
    putFiniteNumber(attributes, 'diagnostics.p95LatencyMs', result.p95LatencyMs);
    putFiniteNumber(attributes, 'diagnostics.cacheHitRate', result.cacheHitRate);
    putNonNegativeInteger(attributes, 'diagnostics.contextBytes', result.contextBytes);
    putNonNegativeInteger(attributes, 'diagnostics.filesDelivered', result.filesDelivered);
    const memory = isRecord(result.processMemory) ? result.processMemory : undefined;
    if (memory !== undefined) {
      putNonNegativeInteger(attributes, 'diagnostics.processRssBytes', memory.rssBytes);
      putNonNegativeInteger(attributes, 'diagnostics.processHeapUsedBytes', memory.heapUsedBytes);
    }
    const retention = isRecord(result.runtimeRetention) ? result.runtimeRetention : undefined;
    if (retention !== undefined) {
      putNonNegativeInteger(attributes, 'diagnostics.activityCompletedEntries', retention.activityCompletedEntries);
      putNonNegativeInteger(attributes, 'diagnostics.traceEntries', retention.traceEntries);
      putNonNegativeInteger(attributes, 'diagnostics.traceDroppedEntries', retention.traceDroppedEntries);
      putNonNegativeInteger(attributes, 'diagnostics.traceExpiredEntries', retention.traceExpiredEntries);
    }
    const inspection = isRecord(result.traceInspection) ? result.traceInspection : undefined;
    if (inspection !== undefined) {
      putBoolean(attributes, 'diagnostics.traceInspectionAvailable', inspection.available);
      putNonNegativeInteger(attributes, 'diagnostics.traceInspectionTotalMatched', inspection.totalMatched);
      putNonNegativeInteger(attributes, 'diagnostics.traceInspectionReturned', inspection.returned);
      putBoolean(attributes, 'diagnostics.traceInspectionTruncated', inspection.truncated);
    }
    const traceExport = isRecord(result.traceExport) ? result.traceExport : undefined;
    if (traceExport !== undefined) {
      putAllowedEnum(attributes, 'diagnostics.traceExportStatus', traceExport.status, DIAGNOSTICS_TRACE_EXPORT_STATUSES);
      putNonNegativeInteger(attributes, 'diagnostics.traceExportSpanCount', traceExport.spanCount);
    }
    return;
  }
  if (operation === 'context_economy_stats') {
    putNonNegativeInteger(attributes, 'diagnostics.requests', result.requests);
    putNonNegativeInteger(attributes, 'diagnostics.filesDiscovered', result.filesDiscovered);
    putNonNegativeInteger(attributes, 'diagnostics.filesDeliveredCount', result.filesDelivered);
    putNonNegativeInteger(attributes, 'diagnostics.rawContextBytes', result.rawContextBytes);
    putNonNegativeInteger(attributes, 'diagnostics.contextSentBytes', result.contextSentBytes);
    putNonNegativeInteger(attributes, 'diagnostics.duplicateContextBytes', result.duplicateContextBytes);
    putNonNegativeInteger(attributes, 'diagnostics.previouslySeenBytesAvoided', result.previouslySeenBytesAvoided);
    putNonNegativeInteger(attributes, 'diagnostics.generatedFilesSkipped', result.generatedFilesSkipped);
    putNonNegativeInteger(attributes, 'diagnostics.generatedBytesSkipped', result.generatedBytesSkipped);
    putNonNegativeInteger(attributes, 'diagnostics.binaryFilesSkipped', result.binaryFilesSkipped);
    putNonNegativeInteger(attributes, 'diagnostics.defaultIgnoredPaths', result.defaultIgnoredPaths);
    putNonNegativeInteger(attributes, 'diagnostics.ledgerHits', result.ledgerHits);
    putNonNegativeInteger(attributes, 'diagnostics.ledgerEntries', result.ledgerEntries);
    putFiniteNumber(attributes, 'diagnostics.estimatedContextSavedRatio', result.estimatedContextSavedRatio);
    return;
  }
  if (operation === 'execution_plan') {
    putAllowedEnum(attributes, 'diagnostics.route', result.route, DIAGNOSTICS_ROUTES);
    putArrayCount(attributes, 'diagnostics.operationCount', result.operations);
    putArrayCount(attributes, 'diagnostics.permissionCount', result.permissions);
    return;
  }
  putAllowedEnum(attributes, 'diagnostics.reconnect', result.reconnect, DIAGNOSTICS_RECONNECT_STATES);
  putBoolean(attributes, 'diagnostics.safeReadRetry', result.safeReadRetry);
  putBoolean(attributes, 'diagnostics.destructiveRetry', result.destructiveRetry);
  putAllowedEnum(attributes, 'diagnostics.staleContinuation', result.staleContinuation, DIAGNOSTICS_STALE_CONTINUATION_STATES);
  putAllowedEnum(attributes, 'diagnostics.indexRecovery', result.indexRecovery, DIAGNOSTICS_INDEX_RECOVERY_STATES);
  putBoolean(attributes, 'diagnostics.workerIsolation', result.workerIsolation);
  putNonNegativeInteger(attributes, 'diagnostics.liveSessions', result.liveSessions);
  putNonNegativeInteger(attributes, 'diagnostics.reviveWindowMs', result.reviveWindowMs);
  putBoolean(attributes, 'diagnostics.lastEvictionPresent',
    result.lastEviction === null
      ? false
      : isRecord(result.lastEviction)
        ? true
        : typeof result.lastEviction === 'string' ? hasNonEmptyText(result.lastEviction) : undefined);
}

/**
 * Bounded diagnostics and telemetry tool trace observation (#136).
 *
 * Covers `live_logs_status`, `live_logs_query`, `telemetry_dashboard`,
 * `context_economy_stats`, `execution_plan` and `recovery_status`. Records only
 * allowlisted operation names, outcomes, counts, bounded numeric metrics,
 * booleans and closed enums. Log events, filters, paths, tool names, errors,
 * prompts, plans, timestamps and free-form diagnostics never enter trace
 * attributes. Projection failures are swallowed.
 */
export interface RecordDiagnosticsOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordDiagnosticsOperationTrace(options: RecordDiagnosticsOperationTraceOptions): void {
  const operation = DIAGNOSTICS_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'diagnostics.observation': 'tool_operation',
    'diagnostics.tool': options.toolName,
    'diagnostics.operation': operation,
    'diagnostics.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'diagnostics.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'diagnostics.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addDiagnosticsResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const CACHE_OPERATION_TOOLS = new Map<string, string>([
  ['cache_stats', 'cache_stats'],
  ['cache_clear', 'cache_clear'],
  ['cache_invalidate', 'cache_invalidate'],
]);

const CACHE_INVALIDATION_MODES = new Set(['mtime/content-hash/filesystem-event']);

function addCacheResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'cache_stats') {
    putNonNegativeInteger(attributes, 'cache.hits', result.hits);
    putNonNegativeInteger(attributes, 'cache.misses', result.misses);
    putNonNegativeInteger(attributes, 'cache.bytesSaved', result.bytesSaved);
    putNonNegativeInteger(attributes, 'cache.generation', result.generation);
    putNonNegativeInteger(attributes, 'cache.entries', result.entries);
    putFiniteNumber(attributes, 'cache.hitRate', result.hitRate);
    putAllowedEnum(attributes, 'cache.invalidation', result.invalidation, CACHE_INVALIDATION_MODES);
    const identity = isRecord(result.identity) ? result.identity : undefined;
    if (identity !== undefined) {
      putBoolean(attributes, 'cache.toolCatalogKeyPresent', hasNonEmptyText(identity.toolCatalogKey));
      putBoolean(attributes, 'cache.workspaceIndexKeyPresent', hasNonEmptyText(identity.workspaceIndexKey));
    }
    const sources = isRecord(result.sources) ? result.sources : undefined;
    if (sources !== undefined) {
      putBoolean(attributes, 'cache.incrementalVerifierPresent', isRecord(sources.incrementalVerifier));
      putBoolean(attributes, 'cache.workspaceIndexFreshnessPresent', isRecord(sources.workspaceIndexFreshness));
      putNonNegativeInteger(attributes, 'cache.contextEconomyLedgerEntries', sources.contextEconomyLedgerEntries);
    }
    return;
  }
  putBoolean(attributes, 'cache.cleared', result.cleared);
  if (typeof result.scope === 'string' && result.scope.length > 0) {
    attributes['cache.scope'] = result.scope === 'all' || result.scope === 'workspace' ? result.scope : 'path';
  }
  putNonNegativeInteger(attributes, 'cache.previousGeneration', result.previousGeneration);
  putNonNegativeInteger(attributes, 'cache.generation', result.generation);
  putNonNegativeInteger(attributes, 'cache.entriesRemoved', result.entriesRemoved);
}

/**
 * Bounded cache tool operation trace observation (#136).
 *
 * Covers `cache_stats`, `cache_clear` and `cache_invalidate`. Records only
 * allowlisted operation names, outcomes, counts, bounded numeric metrics,
 * booleans and closed enums. Cache keys, path scopes, workspace identities,
 * freshness records and errors never enter trace attributes. Projection
 * failures are swallowed.
 */
export interface RecordCacheOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordCacheOperationTrace(options: RecordCacheOperationTraceOptions): void {
  const operation = CACHE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'cache.observation': 'tool_operation',
    'cache.tool': options.toolName,
    'cache.operation': operation,
    'cache.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'cache.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'cache.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCacheResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const HOST_DIAGNOSTICS_OPERATION_TOOLS = new Map<string, string>([
  ['windows_environment', 'windows_environment'],
  ['service_context', 'service_context'],
  ['process_context', 'process_context'],
  ['port_context', 'port_context'],
  ['registry_context', 'registry_context'],
  ['event_log_context', 'event_log_context'],
  ['installed_runtime_context', 'installed_runtime_context'],
  ['path_context', 'path_context'],
  ['startup_context', 'startup_context'],
]);

const HOST_DIAGNOSTICS_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const HOST_DIAGNOSTICS_PLATFORMS = new Set(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd']);
const HOST_DIAGNOSTICS_ARCHES = new Set(['arm', 'arm64', 'ia32', 'loong64', 'mips', 'mipsel', 'ppc', 'ppc64', 'riscv64', 's390', 's390x', 'x64']);
const HOST_DIAGNOSTICS_BACKENDS = new Set([
  'windows-tasklist',
  'posix-ps',
  'windows-service',
  'launchd-user',
  'systemd-user',
  'windows-netstat',
  'macos-lsof',
  'linux-ss',
  'windows-registry',
  'launchd',
]);
const HOST_DIAGNOSTICS_READINESS_REASONS = new Set(['dependency_missing', 'runtime_not_ready', 'provider_not_implemented']);
const HOST_EVENT_LOG_BACKENDS = new Set([
  'linux-native-log',
  'darwin-native-log',
  'win32-native-log',
  'freebsd-native-log',
  'openbsd-native-log',
  'sunos-native-log',
  'aix-native-log',
  'android-native-log',
]);
const HOST_EVENT_LOG_REASONS = new Set(['portable_log_provider_missing']);
const HOST_EVENT_LOG_MODES = new Set(['query', 'crashes']);
const HOST_RUNTIME_UNAVAILABLE_REASONS = new Set(['not_installed', 'query_failed']);

function nonEmptyLineCount(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  let count = 0;
  for (const line of value.split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

function addHostDiagnosticsResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'host.status', result.status, HOST_DIAGNOSTICS_STATUSES);
  putBoolean(attributes, 'host.available', result.available);
  putBoolean(attributes, 'host.ready', result.ready);
  putBoolean(attributes, 'host.executed', result.executed);
  putAllowedEnum(attributes, 'host.platform', result.platform, HOST_DIAGNOSTICS_PLATFORMS);
  putAllowedEnum(attributes, 'host.backend', result.backend, HOST_DIAGNOSTICS_BACKENDS);
  putAllowedEnum(attributes, 'host.readinessReason', result.readinessReason, HOST_DIAGNOSTICS_READINESS_REASONS);
  putArrayCount(attributes, 'host.requirementCount', result.requirements);
  if (operation === 'windows_environment') {
    putAllowedEnum(attributes, 'host.arch', result.arch, HOST_DIAGNOSTICS_ARCHES);
    putBoolean(attributes, 'host.systemInfoPresent', result.systemInfo !== undefined && result.systemInfo !== null);
    return;
  }
  if (operation === 'service_context') {
    putBoolean(attributes, 'host.serviceSpecified',
      result.service === null || typeof result.service === 'string' ? hasNonEmptyText(result.service) : undefined);
    putNonNegativeInteger(attributes, 'host.outputLineCount', nonEmptyLineCount(result.services));
    return;
  }
  if (operation === 'process_context') {
    const processCount = typeof result.processes === 'string'
      ? nonEmptyLineCount(result.processes)
      : Array.isArray(result.processes) ? result.processes.length : undefined;
    putNonNegativeInteger(attributes, 'host.processCount', processCount);
    return;
  }
  if (operation === 'port_context') {
    putArrayCount(attributes, 'host.listeningCount', result.listening);
    return;
  }
  if (operation === 'registry_context') {
    putNonNegativeInteger(attributes, 'host.outputLineCount', nonEmptyLineCount(result.output));
    return;
  }
  if (operation === 'event_log_context') {
    const eventLog = isRecord(result.eventLog) ? result.eventLog : undefined;
    if (eventLog === undefined) return;
    putBoolean(attributes, 'host.eventLogAvailable', eventLog.available);
    putBoolean(attributes, 'host.eventLogReady', eventLog.ready);
    putBoolean(attributes, 'host.eventLogLocal', eventLog.local);
    putAllowedEnum(attributes, 'host.eventLogBackend', eventLog.backend, HOST_EVENT_LOG_BACKENDS);
    putAllowedEnum(attributes, 'host.eventLogMode', eventLog.mode, HOST_EVENT_LOG_MODES);
    putAllowedEnum(attributes, 'host.eventLogReason', eventLog.reason, HOST_EVENT_LOG_REASONS);
    putNonNegativeInteger(attributes, 'host.eventCount',
      typeof eventLog.count === 'number' ? eventLog.count : Array.isArray(eventLog.events) ? eventLog.events.length : undefined);
    return;
  }
  if (operation === 'installed_runtime_context') {
    const runtimes = Array.isArray(result.runtimes) ? result.runtimes : undefined;
    if (runtimes === undefined) return;
    let availableCount = 0;
    let notInstalledCount = 0;
    let queryFailedCount = 0;
    for (const runtime of runtimes) {
      if (!isRecord(runtime)) continue;
      if (runtime.available === true) {
        availableCount += 1;
        continue;
      }
      if (typeof runtime.reason === 'string' && HOST_RUNTIME_UNAVAILABLE_REASONS.has(runtime.reason)) {
        if (runtime.reason === 'not_installed') notInstalledCount += 1;
        else queryFailedCount += 1;
      }
    }
    attributes['host.runtimeCount'] = runtimes.length;
    attributes['host.runtimeAvailableCount'] = availableCount;
    attributes['host.runtimeNotInstalledCount'] = notInstalledCount;
    attributes['host.runtimeQueryFailedCount'] = queryFailedCount;
    return;
  }
  if (operation === 'path_context') {
    putArrayCount(attributes, 'host.pathEntryCount', result.entries);
    putBoolean(attributes, 'host.executableSpecified',
      result.executable === undefined || result.executable === null || typeof result.executable === 'string'
        ? hasNonEmptyText(result.executable)
        : undefined);
    putArrayCount(attributes, 'host.matchCount', result.matches);
    return;
  }
  putNonNegativeInteger(attributes, 'host.outputLineCount', nonEmptyLineCount(result.startup));
  if ('user' in result) {
    putBoolean(attributes, 'host.userStartupPresent',
      result.user === null || typeof result.user === 'string' ? hasNonEmptyText(result.user) : undefined);
  }
  if ('machine' in result) {
    putBoolean(attributes, 'host.machineStartupPresent',
      result.machine === null || typeof result.machine === 'string' ? hasNonEmptyText(result.machine) : undefined);
  }
  putArrayCount(attributes, 'host.errorCount', result.errors);
}

/**
 * Bounded host diagnostics context tool trace observation (#136).
 *
 * Covers `windows_environment`, `service_context`, `process_context`,
 * `port_context`, `registry_context`, `event_log_context`,
 * `installed_runtime_context`, `path_context` and `startup_context`. Records
 * only allowlisted operation names, outcomes, results statuses, closed enums,
 * scalar counts and presence booleans. Hostnames, paths, executable/service/
 * registry names, process/service/event/startup output, provider payloads,
 * environment values, error text and free-form fields never enter trace
 * attributes. Projection failures are swallowed.
 */
export interface RecordHostDiagnosticsOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordHostDiagnosticsOperationTrace(options: RecordHostDiagnosticsOperationTraceOptions): void {
  const operation = HOST_DIAGNOSTICS_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'host.observation': 'tool_operation',
    'host.tool': options.toolName,
    'host.operation': operation,
    'host.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'host.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'host.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addHostDiagnosticsResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const PLANNING_OPERATION_TOOLS = new Map<string, string>([
  ['route_intent', 'route_intent'],
  ['recipe_list', 'recipe_list'],
  ['recipe_catalog', 'recipe_catalog'],
  ['recipe_describe', 'recipe_describe'],
  ['recipe_run', 'recipe_run'],
  ['dry_run', 'dry_run'],
]);

const PLANNING_ROUTES = new Set(['debug', 'test', 'review', 'frontend', 'release', 'workspace']);
const PLANNING_DOMAINS = new Set(['desktop/mcp/logging', 'project/tests', 'git/code', 'browser/ui', 'git/release', 'workspace/code']);
const PLANNING_CONFIDENCES = new Set(['high', 'medium']);
const PLANNING_SELECTED_MODELS = new Set(['deterministic']);

function addRecipeCatalogAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  const recipes = Array.isArray(result.recipes) ? result.recipes : undefined;
  if (recipes === undefined) return;
  attributes['planning.recipeCount'] = recipes.length;
  let optionalCount = 0;
  let stepCount = 0;
  for (const recipe of recipes) {
    if (!isRecord(recipe)) continue;
    if (recipe.optional === true) optionalCount += 1;
    if (Array.isArray(recipe.steps)) stepCount += recipe.steps.length;
  }
  attributes['planning.optionalRecipeCount'] = optionalCount;
  attributes['planning.recipeStepCount'] = stepCount;
}

function addPlanningResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  operation: string,
  result: Record<string, unknown>,
): void {
  if (operation === 'route_intent') {
    putAllowedEnum(attributes, 'planning.route', result.route, PLANNING_ROUTES);
    putAllowedEnum(attributes, 'planning.domain', result.domain, PLANNING_DOMAINS);
    putAllowedEnum(attributes, 'planning.confidence', result.confidence, PLANNING_CONFIDENCES);
    putAllowedEnum(attributes, 'planning.selectedModel', result.selectedModel, PLANNING_SELECTED_MODELS);
    putArrayCount(attributes, 'planning.reasonCount', result.reasonCodes);
    putBoolean(attributes, 'planning.policyUnchanged', result.authorizationUnchanged);
    return;
  }
  if (operation === 'recipe_list' || operation === 'recipe_catalog') {
    addRecipeCatalogAttributes(attributes, result);
    return;
  }
  if (operation === 'recipe_describe') {
    putArrayCount(attributes, 'planning.recipeStepCount', result.steps);
    putBoolean(attributes, 'planning.recipeOptional', result.optional);
    return;
  }
  putAllowedEnum(attributes, 'planning.route', result.route, PLANNING_ROUTES);
  putArrayCount(attributes, 'planning.operationCount', result.operations);
  putArrayCount(attributes, 'planning.permissionCount', result.permissions);
  putBoolean(attributes, 'planning.sideEffectsStarted', result.sideEffectsStarted);
  if (operation === 'recipe_run') {
    putBoolean(attributes, 'planning.dryRun', result.dryRun);
    return;
  }
  const sideEffects = isRecord(result.sideEffects) ? result.sideEffects : undefined;
  if (sideEffects === undefined) return;
  putArrayCount(attributes, 'planning.writeSideEffectCount', sideEffects.writes);
  putArrayCount(attributes, 'planning.shellSideEffectCount', sideEffects.shell);
  putArrayCount(attributes, 'planning.gitMutationSideEffectCount', sideEffects.gitMutations);
  putArrayCount(attributes, 'planning.networkSideEffectCount', sideEffects.network);
}

/**
 * Bounded deterministic routing, recipe and dry-run planning tool trace
 * observation (#136).
 *
 * Covers `route_intent`, `recipe_list`, `recipe_catalog`, `recipe_describe`,
 * `recipe_run` and `dry_run`. Records only allowlisted operation names,
 * outcomes, closed route/domain/confidence/model enums, scalar counts and
 * booleans. Prompts, recipe names/steps, operation names, permission strings,
 * route reason codes, side-effect entries and errors never enter trace
 * attributes. Projection failures are swallowed.
 */
export interface RecordPlanningOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordPlanningOperationTrace(options: RecordPlanningOperationTraceOptions): void {
  const operation = PLANNING_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'planning.observation': 'tool_operation',
    'planning.tool': options.toolName,
    'planning.operation': operation,
    'planning.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'planning.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'planning.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addPlanningResultAttributes(attributes, operation, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const PERMISSION_OPERATION_TOOLS = new Map<string, string>([
  ['permission_check', 'permission_check'],
  ['permission_profile', 'permission_profile'],
]);

const PERMISSION_DECISIONS = new Set(['allow', 'ask']);
const PERMISSION_ACTION_CLASSES = new Set(['publish', 'dangerous', 'read-or-safe']);
const PERMISSION_AUTHORIZATION_MODES = new Set(['standard', 'full_bypass']);
const PERMISSION_PROFILES = new Set(['full']);
const PERMISSION_CONTEXT_ACCESS_MODES = new Set(['unrestricted']);
const PERMISSION_CONTEXT_READ_MODES = new Set(['application-scope-bypassed', 'unrestricted-for-allowed-workspaces']);
const PERMISSION_DANGEROUS_ACTION_MODES = new Set(['application-approval-bypassed', 'policy-gated']);
const PERMISSION_APPROVAL_MODES = new Set(['single-use-receipt']);

function addPermissionResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'permission.decision', result.decision, PERMISSION_DECISIONS);
  putAllowedEnum(attributes, 'permission.standardDecision', result.standardDecision, PERMISSION_DECISIONS);
  putAllowedEnum(attributes, 'permission.actionClass', result.class, PERMISSION_ACTION_CLASSES);
  putAllowedEnum(attributes, 'permission.mode', result.authorizationMode, PERMISSION_AUTHORIZATION_MODES);
  putAllowedEnum(attributes, 'permission.profile', result.profile, PERMISSION_PROFILES);
  putAllowedEnum(attributes, 'permission.contextAccess', result.contextAccess, PERMISSION_CONTEXT_ACCESS_MODES);
  putAllowedEnum(attributes, 'permission.contextReads', result.contextReads, PERMISSION_CONTEXT_READ_MODES);
  putAllowedEnum(attributes, 'permission.dangerousActions', result.dangerousActions, PERMISSION_DANGEROUS_ACTION_MODES);
  putAllowedEnum(attributes, 'permission.approval', result.approval, PERMISSION_APPROVAL_MODES);
  putBoolean(attributes, 'permission.applicationBypass', result.bypassApplicationAuthorization);
  putBoolean(attributes, 'permission.hardBlocksRemain', result.hardBlocksRemain);
  putBoolean(attributes, 'permission.operatingSystemAndRemotePolicyRemain', result.operatingSystemAndRemotePolicyRemain);
}

/**
 * Bounded permission policy tool trace observation (#136).
 *
 * Covers `permission_check` and `permission_profile`. Records only allowlisted
 * operation names, outcomes, decision/action-class/authorization/profile/context
 * enums and booleans. Requested actions, free-form classes or reasons, raw
 * payloads and error text never enter trace attributes. Projection failures are
 * swallowed.
 */
export interface RecordPermissionOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordPermissionOperationTrace(options: RecordPermissionOperationTraceOptions): void {
  const operation = PERMISSION_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'permission.observation': 'tool_operation',
    'permission.tool': options.toolName,
    'permission.operation': operation,
    'permission.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'permission.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'permission.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addPermissionResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const WORKTREE_OPERATION_TOOLS = new Map<string, string>([
  ['git_worktree_spawn', 'git_worktree_spawn'],
  ['git_worktree_remove', 'git_worktree_remove'],
]);

const WORKTREE_STATUSES = new Set(['completed', 'optional', 'already_absent']);
const WORKTREE_DEPENDENCY_STATUSES = new Set([
  'pending_bootstrap',
  'ready',
  'blocked',
  'unsupported',
  'skipped',
  'bootstrap_failed',
  'grandfathered',
]);
const WORKTREE_INSTALL_MODES = new Set(['frozen', 'mutable']);
const WORKTREE_BOOTSTRAP_RESULTS = new Set(['pending', 'installed', 'skipped', 'failed']);
const WORKTREE_DISPOSITIONS = new Set(['adopt', 'grandfather']);
const WORKTREE_MIGRATION_PHASES = new Set([
  'legacy_detected',
  'migration_pending',
  'waiting_for_idle',
  'preparing_shared_runtime',
  'validating',
  'activating',
  'reclaiming_legacy_bytes',
  'migrated',
  'migration_blocked',
]);
const WORKTREE_RUNTIME_VIEWS = new Set(['global_virtual_store', 'centralized_env', 'local']);
const WORKTREE_LINK_MODES = new Set(['symlink', 'hardlink', 'reflink', 'copy', 'local']);
const WORKTREE_INTEGRATIONS = new Set(['bounded_runtime_v1', 'dependency_resource_manager_v1']);
const WORKTREE_SAFETY_STATUSES = new Set(['clean', 'blocked', 'unavailable']);
const WORKTREE_CLEANUP_REASONS = new Set(['active_runtime_reference', 'runtime_reference_unknown']);

function addWorktreeResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putBoolean(attributes, 'worktree.dryRun', result.dryRun);
  putBoolean(attributes, 'worktree.sideEffectsStarted', result.sideEffectsStarted);
  putBoolean(attributes, 'worktree.ownershipLedger', result.ownershipLedger);
  putBoolean(attributes, 'worktree.bootstrapDependencies', result.bootstrapDependencies);
  putBoolean(attributes, 'worktree.dependencyEmergencyOverride', result.dependencyEmergencyOverride);
  putBoolean(attributes, 'worktree.available', result.available);
  putAllowedEnum(attributes, 'worktree.status', result.status, WORKTREE_STATUSES);
  const commandResult = isRecord(result.result) ? result.result : undefined;
  if (commandResult !== undefined) {
    putNonNegativeInteger(attributes, 'worktree.commandExitCode', commandResult.exitCode);
  }
  const dependencyPolicy = isRecord(result.dependencyPolicy) ? result.dependencyPolicy : undefined;
  if (dependencyPolicy !== undefined) {
    putAllowedEnum(attributes, 'worktree.dependencyPolicyStatus', dependencyPolicy.status, WORKTREE_DEPENDENCY_STATUSES);
    putAllowedEnum(attributes, 'worktree.installMode', dependencyPolicy.installMode, WORKTREE_INSTALL_MODES);
    putAllowedEnum(attributes, 'worktree.lastBootstrapResult', dependencyPolicy.lastBootstrapResult, WORKTREE_BOOTSTRAP_RESULTS);
    putAllowedEnum(attributes, 'worktree.dependencyDisposition', dependencyPolicy.disposition, WORKTREE_DISPOSITIONS);
    putAllowedEnum(attributes, 'worktree.migrationPhase', dependencyPolicy.migrationPhase, WORKTREE_MIGRATION_PHASES);
    putAllowedEnum(attributes, 'worktree.runtimeView', dependencyPolicy.runtimeView, WORKTREE_RUNTIME_VIEWS);
    putAllowedEnum(attributes, 'worktree.linkMode', dependencyPolicy.linkMode, WORKTREE_LINK_MODES);
    putAllowedEnum(attributes, 'worktree.dependencyIntegration', dependencyPolicy.integration, WORKTREE_INTEGRATIONS);
    putBoolean(attributes, 'worktree.policyEmergencyOverride', dependencyPolicy.emergencyOverride);
    putArrayCount(attributes, 'worktree.blockingReasonCount', dependencyPolicy.blockingReasons);
  }
  const worktreeSafety = isRecord(result.worktreeSafety) ? result.worktreeSafety : undefined;
  if (worktreeSafety !== undefined) {
    putAllowedEnum(attributes, 'worktree.safetyStatus', worktreeSafety.status, WORKTREE_SAFETY_STATUSES);
    putBoolean(attributes, 'worktree.pathMissing', worktreeSafety.pathMissing);
    putArrayCount(attributes, 'worktree.blockerCount', worktreeSafety.blockers);
    putArrayCount(attributes, 'worktree.blockerDetailCount', worktreeSafety.blockerDetails);
  }
  const cleanupBlocker = isRecord(result.cleanupBlocker) ? result.cleanupBlocker : undefined;
  if (cleanupBlocker !== undefined) {
    putBoolean(attributes, 'worktree.cleanupBlocked', cleanupBlocker.blocked);
    putAllowedEnum(attributes, 'worktree.cleanupReason', cleanupBlocker.reason, WORKTREE_CLEANUP_REASONS);
    putArrayCount(attributes, 'worktree.cleanupReferenceCount', cleanupBlocker.references);
    putArrayCount(attributes, 'worktree.cleanupUncertaintyCount', cleanupBlocker.uncertainties);
  }
}

/**
 * Bounded Git worktree tool trace observation (#136).
 *
 * Covers `git_worktree_spawn` and `git_worktree_remove`. Records only
 * allowlisted operation names, outcomes, closed status/mode/policy enums,
 * booleans and scalar counts. Paths, refs, owners, workspace identifiers,
 * reasons, blocker details, command output and error text never enter trace
 * attributes. Projection failures are swallowed.
 */
export interface RecordWorktreeOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordWorktreeOperationTrace(options: RecordWorktreeOperationTraceOptions): void {
  const operation = WORKTREE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'worktree.observation': 'tool_operation',
    'worktree.tool': options.toolName,
    'worktree.operation': operation,
    'worktree.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'worktree.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'worktree.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addWorktreeResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const COMPOUND_CONTEXT_OPERATION_TOOLS = new Map<string, string>([
  ['dev_context', 'dev_context'],
  ['debug_context', 'debug_context'],
  ['review_context', 'review_context'],
  ['change_context', 'change_context'],
  ['symbol_context', 'symbol_context'],
  ['test_context', 'test_context'],
  ['git_context', 'git_context'],
  ['frontend_context', 'frontend_context'],
  ['backend_context', 'backend_context'],
  ['handoff_context', 'handoff_context'],
]);

const COMPOUND_CONTEXT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addCompoundContextResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'compound.status', result.status, COMPOUND_CONTEXT_STATUSES);
  putBoolean(attributes, 'compound.available', result.available);
  putBoolean(attributes, 'compound.ready', result.ready);
  putBoolean(attributes, 'compound.executed', result.executed);
  putArrayCount(attributes, 'compound.requirementCount', result.requirements);
  putArrayCount(attributes, 'compound.internalOperationCount', result.internalOperations);
  putBoolean(attributes, 'compound.rawToolsRemainAvailable', result.rawToolsRemainAvailable);
  const context = isRecord(result.context) ? result.context : undefined;
  if (context !== undefined) {
    putArrayCount(attributes, 'compound.contextFileCount', context.files);
    putArrayCount(attributes, 'compound.contextSymbolCount', context.symbols);
    putArrayCount(attributes, 'compound.contextMatchCount', context.matches);
    putNonNegativeInteger(attributes, 'compound.contextScannedFiles', context.scannedFiles);
    putNonNegativeInteger(attributes, 'compound.contextMatchedFiles', context.matchedFiles);
    putNonNegativeInteger(attributes, 'compound.contextTotalMatches', context.totalMatches);
    putBoolean(attributes, 'compound.contextHasMore', context.hasMore);
    const economy = isRecord(context.economy) ? context.economy : undefined;
    if (economy !== undefined) {
      attributes['compound.contextEconomyPresent'] = true;
      putNonNegativeInteger(attributes, 'compound.contextEconomyRequests', economy.requests);
      putNonNegativeInteger(attributes, 'compound.contextEconomyFilesDiscovered', economy.filesDiscovered);
      putNonNegativeInteger(attributes, 'compound.contextEconomyFilesDelivered', economy.filesDelivered);
      putNonNegativeInteger(attributes, 'compound.contextEconomyGeneratedFilesSkipped', economy.generatedFilesSkipped);
      putNonNegativeInteger(attributes, 'compound.contextEconomyBinaryFilesSkipped', economy.binaryFilesSkipped);
    }
  }
  const git = isRecord(result.git) ? result.git : undefined;
  if (git !== undefined) {
    const entries = Array.isArray(git.entries) ? git.entries : undefined;
    if (entries !== undefined) {
      attributes['compound.gitEntryCount'] = entries.length;
      attributes['compound.gitDirty'] = entries.length > 0;
    }
  }
}

/**
 * Bounded compound context tool trace observation (#136).
 *
 * Covers `dev_context`, `debug_context`, `review_context`, `change_context`,
 * `symbol_context`, `test_context`, `git_context`, `frontend_context`,
 * `backend_context` and `handoff_context`. Records only allowlisted operation
 * names, outcomes, closed status enums, booleans and scalar counts. Queries,
 * prompts, paths, symbols, snippets, git entry paths, requirement text and
 * error text never enter trace attributes. Projection failures are swallowed.
 */
export interface RecordCompoundContextOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordCompoundContextOperationTrace(options: RecordCompoundContextOperationTraceOptions): void {
  const operation = COMPOUND_CONTEXT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'compound.observation': 'tool_operation',
    'compound.tool': options.toolName,
    'compound.operation': operation,
    'compound.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'compound.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'compound.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCompoundContextResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const CODE_NAVIGATION_OPERATION_TOOLS = new Map<string, string>([
  ['symbol_search', 'symbol_search'],
  ['find_definition', 'find_definition'],
  ['find_references', 'find_references'],
  ['find_implementations', 'find_implementations'],
  ['call_hierarchy', 'call_hierarchy'],
  ['import_graph', 'import_graph'],
  ['dependency_graph', 'dependency_graph'],
  ['module_graph', 'module_graph'],
  ['type_search', 'type_search'],
  ['trace_symbol', 'trace_symbol'],
  ['changed_symbols', 'changed_symbols'],
]);

const CODE_NAVIGATION_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addCodeNavigationResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'codeNavigation.status', result.status, CODE_NAVIGATION_STATUSES);
  putBoolean(attributes, 'codeNavigation.available', result.available);
  putBoolean(attributes, 'codeNavigation.ready', result.ready);
  putBoolean(attributes, 'codeNavigation.executed', result.executed);
  putArrayCount(attributes, 'codeNavigation.requirementCount', result.requirements);
  putBoolean(attributes, 'codeNavigation.indexed', result.indexed);
  putArrayCount(attributes, 'codeNavigation.matchCount', result.matches);
  putBoolean(attributes, 'codeNavigation.lowerRankedResultsRemainAvailable', result.lowerRankedResultsRemainAvailable);
}

/**
 * Bounded indexed code navigation and graph query tool trace observation
 * (#136).
 *
 * Covers `symbol_search`, `find_definition`, `find_references`,
 * `find_implementations`, `call_hierarchy`, `import_graph`,
 * `dependency_graph`, `module_graph`, `type_search`, `trace_symbol` and
 * `changed_symbols`. Records only allowlisted operation names, outcomes,
 * closed status enums, booleans and scalar counts. Queries, symbols, paths,
 * match details, requirement text and error text never enter trace attributes.
 * Projection failures are swallowed so tracing never blocks navigation work.
 */
export interface RecordCodeNavigationOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordCodeNavigationOperationTrace(options: RecordCodeNavigationOperationTraceOptions): void {
  const operation = CODE_NAVIGATION_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'codeNavigation.observation': 'tool_operation',
    'codeNavigation.tool': options.toolName,
    'codeNavigation.operation': operation,
    'codeNavigation.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'codeNavigation.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'codeNavigation.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addCodeNavigationResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const REPOSITORY_CONTEXT_OPERATION_TOOLS = new Map<string, string>([
  ['repo_map', 'repo_map'],
  ['context_expand', 'context_expand'],
  ['dependency_context', 'dependency_context'],
  ['context_ranking', 'context_ranking'],
]);

const REPOSITORY_CONTEXT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addRepositoryContextResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'repositoryContext.status', result.status, REPOSITORY_CONTEXT_STATUSES);
  putBoolean(attributes, 'repositoryContext.available', result.available);
  putBoolean(attributes, 'repositoryContext.ready', result.ready);
  putBoolean(attributes, 'repositoryContext.executed', result.executed);
  putArrayCount(attributes, 'repositoryContext.requirementCount', result.requirements);
  putBoolean(attributes, 'repositoryContext.indexed', result.indexed);
  putBoolean(attributes, 'repositoryContext.traversable', result.traversable);
  putArrayCount(attributes, 'repositoryContext.entryCount', result.entries);
  putArrayCount(attributes, 'repositoryContext.referenceCount', result.references);
  putBoolean(attributes, 'repositoryContext.optional', result.optional);
  putBoolean(attributes, 'repositoryContext.continuationAvailable', result.continuationAvailable);
  if (isRecord(result.signals)) {
    putNonNegativeInteger(attributes, 'repositoryContext.signalCount', Object.keys(result.signals).length);
  }
  putBoolean(attributes, 'repositoryContext.lowerRankedResultsRemainAvailable', result.lowerRankedResultsRemainAvailable);
}

/**
 * Bounded repository context and ranking tool trace observation (#136).
 *
 * Covers `repo_map`, `context_expand`, `dependency_context` and
 * `context_ranking`. Records only allowlisted operation names, outcomes,
 * closed status enums, booleans and scalar counts. Queries, symbols, paths,
 * entries, counts maps, signal names and error text never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks
 * repository context work.
 */
export interface RecordRepositoryContextOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordRepositoryContextOperationTrace(options: RecordRepositoryContextOperationTraceOptions): void {
  const operation = REPOSITORY_CONTEXT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'repositoryContext.observation': 'tool_operation',
    'repositoryContext.tool': options.toolName,
    'repositoryContext.operation': operation,
    'repositoryContext.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'repositoryContext.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'repositoryContext.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addRepositoryContextResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const GIT_TEST_INSIGHT_OPERATION_TOOLS = new Map<string, string>([
  ['review_changes', 'review_changes'],
  ['affected_modules', 'affected_modules'],
  ['git_history_context', 'git_history_context'],
  ['git_blame_context', 'git_blame_context'],
  ['discover_tests', 'discover_tests'],
  ['run_affected_tests', 'run_affected_tests'],
  ['test_failures', 'test_failures'],
  ['coverage_context', 'coverage_context'],
  ['test_history', 'test_history'],
]);

const GIT_TEST_INSIGHT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const GIT_TEST_INSIGHT_TEST_SOURCES = new Set(['workspace-index', 'search-files']);

function addGitTestInsightResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'gitTestInsight.status', result.status, GIT_TEST_INSIGHT_STATUSES);
  putBoolean(attributes, 'gitTestInsight.available', result.available);
  putBoolean(attributes, 'gitTestInsight.ready', result.ready);
  putBoolean(attributes, 'gitTestInsight.executed', result.executed);
  putArrayCount(attributes, 'gitTestInsight.requirementCount', result.requirements);
  putArrayCount(attributes, 'gitTestInsight.historyCount', result.history);
  if (result.history !== undefined) attributes['gitTestInsight.historyPresent'] = result.history !== null;
  if (result.blame !== undefined) attributes['gitTestInsight.blamePresent'] = result.blame !== null;
  putArrayCount(attributes, 'gitTestInsight.changedPathCount', result.changedPaths);
  putArrayCount(attributes, 'gitTestInsight.moduleCount', result.modules);
  if (result.index !== undefined) attributes['gitTestInsight.indexPresent'] = result.index !== null;
  if (result.diff !== undefined) attributes['gitTestInsight.diffPresent'] = result.diff !== null;
  if (result.gitStatus !== undefined) attributes['gitTestInsight.gitStatusPresent'] = result.gitStatus !== null;
  putAllowedEnum(attributes, 'gitTestInsight.testSource', result.source, GIT_TEST_INSIGHT_TEST_SOURCES);
  putArrayCount(attributes, 'gitTestInsight.testCount', result.tests);
  putArrayCount(attributes, 'gitTestInsight.artifactCount', result.artifacts);
  putArrayCount(attributes, 'gitTestInsight.processHistoryCount', result.processHistory);
  if (result.process !== undefined) attributes['gitTestInsight.processPresent'] = result.process !== null;
  putBoolean(attributes, 'gitTestInsight.started', result.started);
  putBoolean(attributes, 'gitTestInsight.dryRun', result.dryRun);
  if (result.command !== undefined) attributes['gitTestInsight.commandPresent'] = result.command !== null;
  if (result.selection !== undefined) attributes['gitTestInsight.selectionPresent'] = result.selection !== null;
}

/**
 * Bounded Git and test insight tool trace observation (#136).
 *
 * Covers `review_changes`, `affected_modules`, `git_history_context`,
 * `git_blame_context`, `discover_tests`, `run_affected_tests`,
 * `test_failures`, `coverage_context` and `test_history`. Records only
 * allowlisted operation names, outcomes, closed status enums, booleans and
 * scalar counts. Paths, modules, commits, blame content, test paths, commands,
 * interpretation text, workspace identifiers and error text never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks
 * insight work.
 */
export interface RecordGitTestInsightOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordGitTestInsightOperationTrace(options: RecordGitTestInsightOperationTraceOptions): void {
  const operation = GIT_TEST_INSIGHT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'gitTestInsight.observation': 'tool_operation',
    'gitTestInsight.tool': options.toolName,
    'gitTestInsight.operation': operation,
    'gitTestInsight.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'gitTestInsight.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'gitTestInsight.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addGitTestInsightResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const BROWSER_CONTEXT_OPERATION_TOOLS = new Map<string, string>([
  ['inspect_web_app', 'inspect_web_app'],
  ['debug_ui', 'debug_ui'],
  ['capture_ui_state', 'capture_ui_state'],
  ['form_context', 'form_context'],
  ['network_context', 'network_context'],
  ['console_context', 'console_context'],
  ['browser_debug_context', 'browser_debug_context'],
]);

const BROWSER_CONTEXT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const BROWSER_CONTEXT_READINESS_REASONS = new Set(['runtime_not_ready', 'dependency_missing']);

function addBrowserContextResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'browserContext.status', result.status, BROWSER_CONTEXT_STATUSES);
  putBoolean(attributes, 'browserContext.available', result.available);
  putBoolean(attributes, 'browserContext.ready', result.ready);
  putBoolean(attributes, 'browserContext.executed', result.executed);
  putArrayCount(attributes, 'browserContext.requirementCount', result.requirements);
  putAllowedEnum(attributes, 'browserContext.readinessReason', result.readinessReason, BROWSER_CONTEXT_READINESS_REASONS);
  if (result.backendStatus !== undefined) attributes['browserContext.backendStatusPresent'] = result.backendStatus !== null;
  if (result.tabs !== undefined) attributes['browserContext.tabsPresent'] = result.tabs !== null;
  putArrayCount(attributes, 'browserContext.tabCount', result.tabs);
  if (result.body !== undefined) attributes['browserContext.bodyPresent'] = result.body !== null;
  if (result.form !== undefined) attributes['browserContext.formPresent'] = result.form !== null;
  putArrayCount(attributes, 'browserContext.diagnosticCount', result.diagnostics);
  if (result.screenshot !== undefined) attributes['browserContext.screenshotPresent'] = result.screenshot !== null;
  putArrayCount(attributes, 'browserContext.unavailableStreamCount', result.unavailableStreams);
}

/**
 * Bounded browser context tool trace observation (#136).
 *
 * Covers `inspect_web_app`, `debug_ui`, `capture_ui_state`, `form_context`,
 * `network_context`, `console_context` and `browser_debug_context`. Records
 * only allowlisted operation names, outcomes, closed status/readiness enums,
 * booleans and scalar counts. Selectors, tab ids, DOM payloads, forms,
 * screenshots, diagnostics, stream names, requirement text, workspace
 * identifiers and error text never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks browser context work.
 */
export interface RecordBrowserContextOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordBrowserContextOperationTrace(options: RecordBrowserContextOperationTraceOptions): void {
  const operation = BROWSER_CONTEXT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'browserContext.observation': 'tool_operation',
    'browserContext.tool': options.toolName,
    'browserContext.operation': operation,
    'browserContext.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'browserContext.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'browserContext.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addBrowserContextResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const VISUAL_INSIGHT_OPERATION_TOOLS = new Map<string, string>([
  ['capture_screenshot', 'capture_screenshot'],
  ['compare_screenshot', 'compare_screenshot'],
  ['dom_snapshot', 'dom_snapshot'],
  ['layout_metadata', 'layout_metadata'],
  ['visual_context', 'visual_context'],
]);

const VISUAL_INSIGHT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addVisualInsightResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'visualInsight.status', result.status, VISUAL_INSIGHT_STATUSES);
  putBoolean(attributes, 'visualInsight.available', result.available);
  putBoolean(attributes, 'visualInsight.ready', result.ready);
  putBoolean(attributes, 'visualInsight.executed', result.executed);
  putArrayCount(attributes, 'visualInsight.requirementCount', result.requirements);
  putBoolean(attributes, 'visualInsight.equal', result.equal);
  putBoolean(attributes, 'visualInsight.bounded', result.bounded);
  if (result.baseline !== undefined) attributes['visualInsight.baselinePresent'] = result.baseline !== null;
  if (result.actual !== undefined) attributes['visualInsight.actualPresent'] = result.actual !== null;
  const baseline = isRecord(result.baseline) ? result.baseline : undefined;
  if (baseline !== undefined) putNonNegativeInteger(attributes, 'visualInsight.baselineByteCount', baseline.bytes);
  const actual = isRecord(result.actual) ? result.actual : undefined;
  if (actual !== undefined) putNonNegativeInteger(attributes, 'visualInsight.actualByteCount', actual.bytes);
  if (result.screenshot !== undefined) attributes['visualInsight.screenshotPresent'] = result.screenshot !== null;
  if (result.dom !== undefined) attributes['visualInsight.domPresent'] = result.dom !== null;
  if (result.snapshot !== undefined) attributes['visualInsight.snapshotPresent'] = result.snapshot !== null;
  if (result.layout !== undefined) attributes['visualInsight.layoutPresent'] = result.layout !== null;
}

/**
 * Bounded visual insight tool trace observation (#136).
 *
 * Covers `capture_screenshot`, `compare_screenshot`, `dom_snapshot`,
 * `layout_metadata` and `visual_context`. Records only allowlisted operation
 * names, outcomes, closed status enums, booleans and scalar counts.
 * Screenshots, DOM/snapshot payloads, layouts, artifact hashes, selectors, tab
 * ids, comparison text, requirement text, workspace identifiers and error text
 * never enter trace attributes. Projection failures are swallowed so tracing
 * never blocks visual insight work.
 */
export interface RecordVisualInsightOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordVisualInsightOperationTrace(options: RecordVisualInsightOperationTraceOptions): void {
  const operation = VISUAL_INSIGHT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'visualInsight.observation': 'tool_operation',
    'visualInsight.tool': options.toolName,
    'visualInsight.operation': operation,
    'visualInsight.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'visualInsight.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'visualInsight.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addVisualInsightResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const DOCUMENT_INSIGHT_OPERATION_TOOLS = new Map<string, string>([
  ['inspect_workbook', 'inspect_workbook'],
  ['compare_workbook_layout', 'compare_workbook_layout'],
  ['render_excel_preview', 'render_excel_preview'],
  ['inspect_pdf', 'inspect_pdf'],
  ['compare_pdf_pages', 'compare_pdf_pages'],
  ['office_ppt', 'office_ppt'],
  ['office_outlook', 'office_outlook'],
  ['pdf_extract_tables', 'pdf_extract_tables'],
  ['docx_merge', 'docx_merge'],
]);

const DOCUMENT_INSIGHT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addDocumentInsightResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'documentInsight.status', result.status, DOCUMENT_INSIGHT_STATUSES);
  putBoolean(attributes, 'documentInsight.available', result.available);
  putBoolean(attributes, 'documentInsight.ready', result.ready);
  putBoolean(attributes, 'documentInsight.executed', result.executed);
  putBoolean(attributes, 'documentInsight.dryRun', result.dryRun);
  putBoolean(attributes, 'documentInsight.applied', result.applied);
  putBoolean(attributes, 'documentInsight.bounded', result.bounded);
  putBoolean(attributes, 'documentInsight.truncated', result.truncated);
  putBoolean(attributes, 'documentInsight.equal', result.equal);
  putBoolean(attributes, 'documentInsight.sheetNamesEqual', result.sheetNamesEqual);
  putBoolean(attributes, 'documentInsight.pageCountEqual', result.pageCountEqual);
  putBoolean(attributes, 'documentInsight.previewTextEqual', result.previewTextEqual);
  putArrayCount(attributes, 'documentInsight.requirementCount', result.requirements);
  putArrayCount(attributes, 'documentInsight.primitiveFallbackCount', result.primitiveFallbacks);
  putArrayCount(attributes, 'documentInsight.sheetCount', result.sheets);
  putArrayCount(attributes, 'documentInsight.mergePathCount', result.mergePaths);
  putNonNegativeInteger(attributes, 'documentInsight.pageCount', result.pages);
  putNonNegativeInteger(attributes, 'documentInsight.characterCount', result.characters);
  putNonNegativeInteger(attributes, 'documentInsight.baselinePageCount', result.baselinePages);
  putNonNegativeInteger(attributes, 'documentInsight.actualPageCount', result.actualPages);
  if (result.baseline !== undefined) attributes['documentInsight.baselinePresent'] = result.baseline !== null;
  if (result.actual !== undefined) attributes['documentInsight.actualPresent'] = result.actual !== null;
  if (result.primary !== undefined) attributes['documentInsight.primaryPresent'] = result.primary !== null;
  if (result.target !== undefined) attributes['documentInsight.targetPresent'] = result.target !== null;
  if (result.result !== undefined) attributes['documentInsight.resultPresent'] = result.result !== null;
  if (result.replacementBackup !== undefined) attributes['documentInsight.replacementBackupPresent'] = result.replacementBackup !== null;
}

/**
 * Bounded document and office tool trace observation (#136).
 *
 * Covers `inspect_workbook`, `compare_workbook_layout`,
 * `render_excel_preview`, `inspect_pdf`, `compare_pdf_pages`, `office_ppt`,
 * `office_outlook`, `pdf_extract_tables` and `docx_merge`. Records only
 * allowlisted operation names, outcomes, closed status enums, booleans and
 * scalar counts. Workbook sheets/samples, PDF text/previews, document/job
 * paths, provider plans, reasons, workspace identifiers and error text never
 * enter trace attributes. Projection failures are swallowed so tracing never
 * blocks document work.
 */
export interface RecordDocumentInsightOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordDocumentInsightOperationTrace(options: RecordDocumentInsightOperationTraceOptions): void {
  const operation = DOCUMENT_INSIGHT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'documentInsight.observation': 'tool_operation',
    'documentInsight.tool': options.toolName,
    'documentInsight.operation': operation,
    'documentInsight.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'documentInsight.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'documentInsight.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addDocumentInsightResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const DATABASE_OPERATION_TOOLS = new Map<string, string>([
  ['db_inspect', 'db_inspect'],
  ['db_query', 'db_query'],
]);

const DATABASE_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);

function addDatabaseResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'database.status', result.status, DATABASE_STATUSES);
  putBoolean(attributes, 'database.available', result.available);
  putBoolean(attributes, 'database.ready', result.ready);
  putBoolean(attributes, 'database.executed', result.executed);
  putBoolean(attributes, 'database.truncated', result.truncated);
  putArrayCount(attributes, 'database.tableCount', result.tables);
  putArrayCount(attributes, 'database.viewCount', result.views);
  putArrayCount(attributes, 'database.indexCount', result.indexes);
  putArrayCount(attributes, 'database.columnCount', result.columns);
  putArrayCount(attributes, 'database.requirementCount', result.requirements);
  putNonNegativeInteger(attributes, 'database.rowCount', result.rows);
}

/**
 * Bounded local database tool trace observation (#136).
 *
 * Covers `db_inspect` and `db_query`. Records only allowlisted operation
 * names, outcomes, closed status enums, booleans and scalar counts. SQL
 * statements, bound parameters, target paths, object/column names, row data,
 * SQLite versions, workspace identifiers and error text never enter trace
 * attributes. Projection failures are swallowed so tracing never blocks
 * database work.
 */
export interface RecordDatabaseOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordDatabaseOperationTrace(options: RecordDatabaseOperationTraceOptions): void {
  const operation = DATABASE_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'database.observation': 'tool_operation',
    'database.tool': options.toolName,
    'database.operation': operation,
    'database.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'database.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'database.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addDatabaseResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const PROJECT_OPERATION_TOOLS = new Map<string, string>([
  ['project_profile_get', 'project_profile_get'],
  ['project_profile_set', 'project_profile_set'],
  ['benchmark_run', 'benchmark_run'],
  ['regression_report', 'regression_report'],
]);

const PROJECT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const PROJECT_PERSISTENCE = new Set(['memory_only', 'session_locked_state']);

function addProjectResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'project.status', result.status, PROJECT_STATUSES);
  putAllowedEnum(attributes, 'project.persistence', result.persistence, PROJECT_PERSISTENCE);
  putBoolean(attributes, 'project.available', result.available);
  putBoolean(attributes, 'project.ready', result.ready);
  putBoolean(attributes, 'project.executed', result.executed);
  putBoolean(attributes, 'project.dryRun', result.dryRun);
  putBoolean(attributes, 'project.started', result.started);
  if (result.profile !== undefined) attributes['project.profilePresent'] = isRecord(result.profile);
  if (result.process !== undefined) attributes['project.processPresent'] = isRecord(result.process);
  if (result.write !== undefined) attributes['project.writePresent'] = isRecord(result.write);
  putArrayCount(attributes, 'project.runCount', result.runs);
  putArrayCount(attributes, 'project.regressionCount', result.regressions);
  putArrayCount(attributes, 'project.requirementCount', result.requirements);
  putNonNegativeInteger(attributes, 'project.retainedRunCount', result.retainedRuns);
  putNonNegativeInteger(attributes, 'project.terminalRunCount', result.terminalRuns);
}

/**
 * Bounded project profile, benchmark and regression tool trace observation (#136).
 *
 * Covers `project_profile_get`, `project_profile_set`, `benchmark_run` and
 * `regression_report`. Records only allowlisted operation names, outcomes,
 * closed status/persistence enums, booleans and scalar counts. Profile payloads,
 * source paths, benchmark commands/scenarios, process details, run logs,
 * workspace identifiers and error text never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks project work.
 */
export interface RecordProjectOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordProjectOperationTrace(options: RecordProjectOperationTraceOptions): void {
  const operation = PROJECT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'project.observation': 'tool_operation',
    'project.tool': options.toolName,
    'project.operation': operation,
    'project.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'project.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'project.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addProjectResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const OPS_OPERATION_TOOLS = new Map<string, string>([
  ['self_heal_plan', 'self_heal_plan'],
  ['self_heal_apply', 'self_heal_apply'],
  ['event_watch', 'event_watch'],
  ['crash_trace', 'crash_trace'],
  ['sandbox_exec', 'sandbox_exec'],
]);

const OPS_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const OPS_EVENT_MODES = new Set(['query', 'crashes']);

function addOpsResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'ops.status', result.status, OPS_STATUSES);
  putAllowedEnum(attributes, 'ops.mode', result.mode, OPS_EVENT_MODES);
  putBoolean(attributes, 'ops.available', result.available);
  putBoolean(attributes, 'ops.ready', result.ready);
  putBoolean(attributes, 'ops.executed', result.executed);
  putBoolean(attributes, 'ops.applied', result.applied);
  putBoolean(attributes, 'ops.dryRun', result.dryRun);
  putBoolean(attributes, 'ops.local', result.local);
  putBoolean(attributes, 'ops.mutationRequired', result.mutationRequired);
  putBoolean(attributes, 'ops.automaticDestructiveRetry', result.automaticDestructiveRetry);
  putArrayCount(attributes, 'ops.fixCount', result.safeReversibleFixes);
  putArrayCount(attributes, 'ops.selectedFixCount', result.selected);
  putArrayCount(attributes, 'ops.appliedCount', result.applied);
  putArrayCount(attributes, 'ops.eventCount', result.events);
  putArrayCount(attributes, 'ops.requirementCount', result.requirements);
}

/**
 * Bounded recovery and host-event operation trace observation (#136).
 *
 * Covers `self_heal_plan`, `self_heal_apply`, `event_watch`, `crash_trace`
 * and `sandbox_exec`. Records only allowlisted operation names, outcomes,
 * closed status/mode enums, booleans and scalar counts. Plan ids, fix args and
 * descriptions, log/provider names, event messages, backend commands, reasons,
 * workspace identifiers and error text never enter trace attributes. Projection
 * failures are swallowed so tracing never blocks recovery or diagnostics.
 */
export interface RecordOpsOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordOpsOperationTrace(options: RecordOpsOperationTraceOptions): void {
  const operation = OPS_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'ops.observation': 'tool_operation',
    'ops.tool': options.toolName,
    'ops.operation': operation,
    'ops.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'ops.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'ops.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addOpsResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}

const SUPPORT_OPERATION_TOOLS = new Map<string, string>([
  ['response_mode', 'response_mode'],
  ['skills_import', 'skills_import'],
  ['debug_attach', 'debug_attach'],
  ['debug_step', 'debug_step'],
]);

const SUPPORT_STATUSES = new Set(['ready', 'optional', 'needs_setup', 'disabled', 'unsupported']);
const SUPPORT_RESPONSE_MODES = new Set(['compact', 'normal', 'verbose', 'stream']);

function addSupportResultAttributes(
  attributes: Record<string, TraceAttributeValue>,
  result: Record<string, unknown>,
): void {
  putAllowedEnum(attributes, 'support.status', result.status, SUPPORT_STATUSES);
  putAllowedEnum(attributes, 'support.mode', result.mode, SUPPORT_RESPONSE_MODES);
  putBoolean(attributes, 'support.available', result.available);
  putBoolean(attributes, 'support.ready', result.ready);
  putBoolean(attributes, 'support.executed', result.executed);
  putBoolean(attributes, 'support.imported', result.imported);
  putBoolean(attributes, 'support.dryRun', result.dryRun);
  putBoolean(attributes, 'support.replacedExisting', result.replacedExisting);
  putBoolean(attributes, 'support.omittedDetailsRemainFetchable', result.omittedDetailsRemainFetchable);
  putBoolean(attributes, 'support.continuationSupported', result.continuationSupported);
  putArrayCount(attributes, 'support.requirementCount', result.requirements);
}

/**
 * Bounded response, skill-import and debug-session operation trace observation
 * (#136).
 *
 * Covers `response_mode`, `skills_import`, `debug_attach` and `debug_step`.
 * Records only allowlisted operation names, outcomes, closed status/mode enums,
 * booleans and requirement counts. Workspace identifiers, source paths, skill
 * names/content, canonical skill ids, install target details, workspace
 * metadata, debug adapter endpoints/connection details, reasons and error text
 * never enter trace attributes. Projection failures are swallowed so tracing
 * never blocks response formatting, skill imports or debug-session setup.
 */
export interface RecordSupportOperationTraceOptions {
  readonly projection: TraceProjection;
  readonly toolName: string;
  readonly traceContext: { readonly traceId?: string; readonly traceParent?: string } | undefined;
  readonly callId: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly isError: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly result: unknown;
}

export function recordSupportOperationTrace(options: RecordSupportOperationTraceOptions): void {
  const operation = SUPPORT_OPERATION_TOOLS.get(options.toolName);
  if (operation === undefined) return;
  const baseContext = observationTraceContext(options.traceContext, options.callId, options.workspaceId);
  if (baseContext === undefined) return;
  const context: TraceContext = {
    ...baseContext,
    ...boundedGoalTraceContext(options.goalId, options.executionGeneration),
  };
  const attributes: Record<string, TraceAttributeValue> = {
    'support.observation': 'tool_operation',
    'support.tool': options.toolName,
    'support.operation': operation,
    'support.outcome': options.isError ? 'error' : 'ok',
    ...(options.isError ? { 'support.resultCode': boundedTraceCode(options.resultCode) } : {}),
  };
  putNonNegativeInteger(attributes, 'support.durationMs', options.durationMs);
  if (!options.isError && isRecord(options.result)) {
    addSupportResultAttributes(attributes, options.result);
  }
  recordSafely(options.projection, context, attributes);
}
