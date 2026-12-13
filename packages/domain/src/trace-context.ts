/**
 * End-to-end trace context contract (#136, phase 1).
 *
 * One trace follows work across core + workers by propagating bounded
 * reference ids (project/workspace/goal/execution/task/tool/capability/
 * worker, generation, optional snapshot/evidence refs) — never sensitive
 * or high-cardinality payloads. Child spans inherit trace and
 * project/workspace/goal/execution identity unchanged (the override type
 * has no fields for them); only span/task/tool/capability/worker ids and a
 * non-regressing execution generation may be set per hop. Attributes pass
 * through `sanitizeTraceAttributes`: secret-shaped keys and raw-content
 * keys are dropped, values are scalar-bounded and truncated, counts capped.
 *
 * ponytail: OTel SDK instrumentation, bounded local trace projection,
 * optional OTLP export and worker correlation wiring are later #136
 * phases — add them behind this propagation contract; no resident
 * collector is required for local operation.
 */

export interface TraceContext {
  /** 32 lowercase hex chars, non-zero (OTel trace id shape). */
  readonly traceId: string;
  /** 16 lowercase hex chars, non-zero (OTel span id shape). */
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly projectId?: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionId?: string;
  readonly executionGeneration?: number;
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly capabilityId?: string;
  readonly workerId?: string;
  readonly sourceSnapshotId?: string;
  readonly evidenceId?: string;
}

/** Per-hop fields only — identity fields are inherited and cannot be redirected. */
export interface ChildTraceOverrides {
  readonly spanId?: string;
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly capabilityId?: string;
  readonly workerId?: string;
  readonly executionGeneration?: number;
}

export const MAX_TRACE_ATTRIBUTES = 32;
export const MAX_TRACE_ATTRIBUTE_VALUE_LENGTH = 256;

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const SECRET_KEY_PATTERN = /secret|token|password|passwd|authorization|api[-_]?key|credential|private[-_]?key/i;
const RAW_CONTENT_KEYS: ReadonlySet<string> = new Set([
  'content', 'text', 'prompt', 'transcript', 'body', 'raw', 'source', 'message', 'output',
]);

export function validateTraceContext(context: TraceContext): TraceContext {
  if (!TRACE_ID_PATTERN.test(context.traceId) || context.traceId === '0'.repeat(32)) {
    throw new TypeError('traceId must be 32 lowercase hex chars and non-zero');
  }
  for (const [name, value] of [
    ['spanId', context.spanId],
    ['parentSpanId', context.parentSpanId],
  ] as const) {
    if (value !== undefined && (!SPAN_ID_PATTERN.test(value) || value === '0'.repeat(16))) {
      throw new TypeError(`${name} must be 16 lowercase hex chars and non-zero`);
    }
  }
  for (const [name, value] of [
    ['projectId', context.projectId],
    ['workspaceId', context.workspaceId],
    ['goalId', context.goalId],
    ['executionId', context.executionId],
    ['taskId', context.taskId],
    ['toolCallId', context.toolCallId],
    ['capabilityId', context.capabilityId],
    ['workerId', context.workerId],
    ['sourceSnapshotId', context.sourceSnapshotId],
    ['evidenceId', context.evidenceId],
  ] as const) {
    if (value !== undefined && value.trim().length === 0) {
      throw new TypeError(`${name} must be non-empty when present`);
    }
  }
  if (context.executionGeneration !== undefined
    && (!Number.isInteger(context.executionGeneration) || context.executionGeneration < 0)) {
    throw new RangeError('executionGeneration must be a non-negative integer');
  }
  return context;
}

export function deriveChildTraceContext(parent: TraceContext, overrides: ChildTraceOverrides): TraceContext {
  validateTraceContext(parent);
  if (overrides.executionGeneration !== undefined
    && parent.executionGeneration !== undefined
    && overrides.executionGeneration < parent.executionGeneration) {
    throw new RangeError('child executionGeneration must not regress below the parent generation');
  }
  const generation = overrides.executionGeneration ?? parent.executionGeneration;
  return validateTraceContext({
    traceId: parent.traceId,
    ...(parent.projectId !== undefined ? { projectId: parent.projectId } : {}),
    ...(parent.workspaceId !== undefined ? { workspaceId: parent.workspaceId } : {}),
    ...(parent.goalId !== undefined ? { goalId: parent.goalId } : {}),
    ...(parent.executionId !== undefined ? { executionId: parent.executionId } : {}),
    ...(parent.sourceSnapshotId !== undefined ? { sourceSnapshotId: parent.sourceSnapshotId } : {}),
    ...(parent.evidenceId !== undefined ? { evidenceId: parent.evidenceId } : {}),
    ...(generation !== undefined ? { executionGeneration: generation } : {}),
    ...(parent.spanId !== undefined ? { parentSpanId: parent.spanId } : {}),
    ...(overrides.spanId !== undefined ? { spanId: overrides.spanId } : {}),
    ...(overrides.taskId !== undefined ? { taskId: overrides.taskId } : {}),
    ...(overrides.toolCallId !== undefined ? { toolCallId: overrides.toolCallId } : {}),
    ...(overrides.capabilityId !== undefined ? { capabilityId: overrides.capabilityId } : {}),
    ...(overrides.workerId !== undefined ? { workerId: overrides.workerId } : {}),
  });
}

export type TraceAttributeValue = string | number | boolean;

/**
 * Bounds attributes for baggage/logs/traces: secret-shaped and raw-content
 * keys are dropped outright, only finite scalars survive, strings are
 * truncated, and at most `MAX_TRACE_ATTRIBUTES` entries (in sorted-key
 * order, so the result is deterministic) are kept.
 */
export function sanitizeTraceAttributes(
  attributes: Readonly<Record<string, unknown>>,
): Readonly<Record<string, TraceAttributeValue>> {
  const clean: Record<string, TraceAttributeValue> = {};
  for (const key of Object.keys(attributes).sort()) {
    if (Object.keys(clean).length >= MAX_TRACE_ATTRIBUTES) break;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    if (RAW_CONTENT_KEYS.has(key.toLowerCase())) continue;
    const value = attributes[key];
    if (typeof value === 'string') {
      clean[key] = value.slice(0, MAX_TRACE_ATTRIBUTE_VALUE_LENGTH);
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) clean[key] = value;
    } else if (typeof value === 'boolean') {
      clean[key] = value;
    }
  }
  return clean;
}
