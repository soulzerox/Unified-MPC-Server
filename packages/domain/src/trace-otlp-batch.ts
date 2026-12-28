import type { TraceBufferEntry } from './trace-buffer.js';
import {
  MAX_TRACE_ATTRIBUTES,
  MAX_TRACE_ATTRIBUTE_VALUE_LENGTH,
  boundTraceContextFields,
  decodePercentEncodedKey,
  sanitizeTraceAttributes,
  truncateTraceString,
  type TraceAttributeValue,
  type TraceContext,
} from './trace-context.js';

/**
 * OTLP batch formatting (#136 phase 3): `BoundedTraceBuffer` snapshot
 * entries compiled to one OTLP/JSON-shaped export payload — pure data,
 * no transport, no collector. The optional exporter (later phase) sends
 * `payload` on demand; formatting here never blocks core work because
 * it only ever consumes snapshot copies.
 *
 * Honest boundaries:
 * - entries without a `spanId` are skipped and counted (`skippedCount`)
 *   instead of being assigned an invented or all-zero id, which OTLP
 *   would reject as invalid.
 * - `name` is the constant `unified.event`: buffer entries are point
 *   events with no operation name or duration, so start and end times
 *   are the entry timestamp. Real span naming/duration arrives with
 *   SDK instrumentation, not by inventing names here.
 * - batches are bounded by `maxSpans` (default 100, max 10000 to match
 *   the buffer ceiling); entries beyond the cap are counted
 *   (`truncatedCount`), never silently dropped. Entry order preserved.
 * - attributes re-pass `sanitizeTraceAttributes`, so secret-shaped and
 *   raw-content keys are dropped even for hand-built entries; context
 *   identity refs ride as `unified.*` span attributes and own that
 *   namespace (user `unified.*` attributes are dropped outright, so
 *   they cannot shadow, duplicate, or forge identity refs),
 *   trimmed and bounded to the same 256-char cap before export. Identity
 *   attributes are reserved first so a span never exceeds
 *   `MAX_TRACE_ATTRIBUTES` total attributes. Safe integers
 *   render as OTLP `intValue` strings; other finite numbers as
 *   `doubleValue`. Timestamps convert ms→ns exactly (fractional ms
 *   preserved) and refuse values beyond the OTLP fixed64 range.
 *
 * ponytail: OTLP transport (HTTP/gRPC), retry and exporter lifecycle
 * are later phases behind the optional exporter seam; failure there
 * must never block core work.
 */

export const MAX_OTLP_BATCH_SPANS = 10_000;
export const DEFAULT_OTLP_BATCH_SPANS = 100;

export type OtlpAttributeValue =
  | { readonly stringValue: string }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly boolValue: boolean };

export interface OtlpAttribute {
  readonly key: string;
  readonly value: OtlpAttributeValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: 'unified.event';
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpAttribute[];
}

export interface OtlpBatchPayload {
  readonly resourceSpans: readonly [{
    readonly resource: { readonly attributes: readonly [] };
    readonly scopeSpans: readonly [{
      readonly scope: { readonly name: 'unified-mpc' };
      readonly spans: readonly OtlpSpan[];
    }];
  }];
}

export interface OtlpBatchResult {
  readonly payload: OtlpBatchPayload;
  readonly skippedCount: number;
  readonly truncatedCount: number;
}

export interface OtlpBatchOptions {
  readonly maxSpans?: number;
}

function isReservedUnifiedAttributeKey(key: string): boolean {
  let current = key.normalize('NFKC');
  for (let pass = 0; pass <= key.length; pass += 1) {
    const next = decodePercentEncodedKey(current).normalize('NFKC');
    if (next === current) break;
    current = next;
  }
  return current.toLowerCase().startsWith('unified.');
}

export function formatOtlpBatch(
  entries: readonly TraceBufferEntry[],
  options: OtlpBatchOptions = {},
): OtlpBatchResult {
  if (!Array.isArray(entries)) throw new TypeError('trace entries must be an array');
  const maxSpans = options.maxSpans ?? DEFAULT_OTLP_BATCH_SPANS;
  if (!Number.isSafeInteger(maxSpans) || maxSpans < 1 || maxSpans > MAX_OTLP_BATCH_SPANS) {
    throw new RangeError(`maxSpans must be a safe integer in [1, ${MAX_OTLP_BATCH_SPANS}]`);
  }
  const spans: OtlpSpan[] = [];
  let skippedCount = 0;
  let truncatedCount = 0;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') throw new TypeError('trace entry must be an object');
    if (entry.context === null || typeof entry.context !== 'object') throw new TypeError('trace entry context must be an object');
    // RegExp.test coerces, so numeric ids need explicit typeof checks here.
    if (typeof entry.context.traceId !== 'string'
      || (entry.context.spanId !== undefined && typeof entry.context.spanId !== 'string')
      || (entry.context.parentSpanId !== undefined && typeof entry.context.parentSpanId !== 'string')) {
      throw new TypeError('traceId/spanId/parentSpanId must be strings');
    }
    const context = boundTraceContextFields(entry.context);
    if (typeof entry.timestampMs !== 'number' || !Number.isFinite(entry.timestampMs) || entry.timestampMs < 0) {
      throw new RangeError('timestampMs must be a finite non-negative number');
    }
    if (context.spanId === undefined) {
      skippedCount += 1;
      continue;
    }
    if (spans.length >= maxSpans) {
      truncatedCount += 1;
      continue;
    }
    const nano = toUnixNano(entry.timestampMs);
    const identity = identityAttributes(context);
    const userBudget = MAX_TRACE_ATTRIBUTES - identity.length;
    const byKey = new Map<string, OtlpAttribute>();
    let userCount = 0;
    for (const [key, value] of Object.entries(sanitizeTraceAttributes(entry.attributes === undefined ? {} : entry.attributes))) {
      // unified.* is reserved for context identity: forged user keys drop
      // even when the matching context field is undefined. NFKC plus
      // percent-decoding closes compatibility and encoded-key disguises.
      if (isReservedUnifiedAttributeKey(key)) continue;
      if (userCount >= userBudget) break;
      byKey.set(key, { key, value: toOtlpValue(value) });
      userCount += 1;
    }
    for (const [key, value] of identity) byKey.set(key, { key, value });
    const attributes = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    spans.push({
      traceId: context.traceId,
      spanId: context.spanId,
      ...(context.parentSpanId !== undefined ? { parentSpanId: context.parentSpanId } : {}),
      name: 'unified.event',
      startTimeUnixNano: nano,
      endTimeUnixNano: nano,
      attributes,
    });
  }
  return {
    payload: {
      resourceSpans: [{
        resource: { attributes: [] },
        scopeSpans: [{ scope: { name: 'unified-mpc' }, spans }],
      }],
    },
    skippedCount,
    truncatedCount,
  };
}

function toUnixNano(timestampMs: number): string {
  const wholeMs = Math.trunc(timestampMs);
  const fracNs = Math.round((timestampMs - wholeMs) * 1_000_000);
  const nano = BigInt(wholeMs) * 1_000_000n + BigInt(fracNs);
  if (nano > 18_446_744_073_709_551_615n) {
    throw new RangeError('timestampMs exceeds the OTLP fixed64 nanosecond range');
  }
  return nano.toString();
}

function toOtlpValue(value: TraceAttributeValue): OtlpAttributeValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

function identityAttributes(context: TraceContext): Array<readonly [string, OtlpAttributeValue]> {
  const out: Array<readonly [string, OtlpAttributeValue]> = [];
  const add = (key: string, value: string | undefined): void => {
    if (value !== undefined) out.push([key, { stringValue: truncateTraceString(value, MAX_TRACE_ATTRIBUTE_VALUE_LENGTH) }]);
  };
  add('unified.project_id', context.projectId);
  add('unified.workspace_id', context.workspaceId);
  add('unified.goal_id', context.goalId);
  add('unified.execution_id', context.executionId);
  if (context.executionGeneration !== undefined) {
    out.push(['unified.execution_generation', toOtlpValue(context.executionGeneration)]);
  }
  add('unified.task_id', context.taskId);
  add('unified.tool_call_id', context.toolCallId);
  add('unified.capability_id', context.capabilityId);
  add('unified.worker_id', context.workerId);
  add('unified.source_snapshot_id', context.sourceSnapshotId);
  add('unified.evidence_id', context.evidenceId);
  return out;
}
