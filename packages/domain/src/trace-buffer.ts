import {
  boundTraceContextFields,
  sanitizeTraceAttributes,
  type TraceAttributeValue,
  type TraceContext,
} from './trace-context.js';

/**
 * Bounded local trace buffer (#136 phase 2).
 *
 * The local-first projection sink behind the trace-context contract: a
 * ring buffer capped at `capacity` entries (oldest evicted first) with
 * optional age retention — entries strictly older than `maxAgeMs` expire
 * on `prune(nowMs)` and automatically on `append` (using the incoming
 * entry's timestamp as now), so retention needs no timer and no resident
 * collector. Entries carry validated trace contexts and sanitized
 * attributes only (secret-shaped/raw-content keys dropped at append);
 * contexts and attributes are copied in and out so callers cannot mutate
 * buffered state. `droppedCount` counts capacity evictions,
 * `expiredCount` counts retention expirations; both are lifetime
 * counters that survive `clear()`.
 *
 * ponytail: OTLP export and GC-driven reclamation are later #136 phases —
 * add them behind this buffer contract; export failure must never block
 * core work, so exporters consume `snapshot()` copies, never the ring.
 */

export const MAX_TRACE_BUFFER_CAPACITY = 10_000;

export interface TraceBufferOptions {
  readonly capacity: number;
  readonly maxAgeMs?: number;
}

export interface TraceBufferEntry {
  readonly context: TraceContext;
  readonly timestampMs: number;
  readonly attributes?: Readonly<Record<string, TraceAttributeValue>>;
}

export class BoundedTraceBuffer {
  private readonly capacity: number;
  private readonly maxAgeMs: number | undefined;
  private entries: TraceBufferEntry[] = [];
  private dropped = 0;
  private expired = 0;

  public constructor(options: TraceBufferOptions) {
    if (!Number.isSafeInteger(options.capacity)
      || options.capacity < 1
      || options.capacity > MAX_TRACE_BUFFER_CAPACITY) {
      throw new RangeError(`capacity must be a safe integer in [1, ${MAX_TRACE_BUFFER_CAPACITY}]`);
    }
    if (options.maxAgeMs !== undefined
      && (!Number.isSafeInteger(options.maxAgeMs) || options.maxAgeMs <= 0)) {
      throw new RangeError('maxAgeMs must be a positive safe integer when present');
    }
    this.capacity = options.capacity;
    this.maxAgeMs = options.maxAgeMs;
  }

  public append(entry: TraceBufferEntry): void {
    requireValidTimestamp(entry.timestampMs, 'timestampMs');
    const stored: TraceBufferEntry = {
      context: { ...boundTraceContextFields(entry.context) },
      timestampMs: entry.timestampMs,
      ...(entry.attributes !== undefined
        ? { attributes: sanitizeTraceAttributes(entry.attributes) }
        : {}),
    };
    if (this.maxAgeMs !== undefined) this.pruneInternal(entry.timestampMs);
    this.entries.push(stored);
    while (this.entries.length > this.capacity) {
      this.entries.shift();
      this.dropped += 1;
    }
  }

  /** Remove entries strictly older than maxAgeMs relative to nowMs. Returns removed count. */
  public prune(nowMs: number): number {
    requireValidTimestamp(nowMs, 'nowMs');
    return this.pruneInternal(nowMs);
  }

  public snapshot(): readonly TraceBufferEntry[] {
    return this.entries.map(copyEntry);
  }

  public byTraceId(traceId: string): readonly TraceBufferEntry[] {
    return this.entries.filter((entry) => entry.context.traceId === traceId).map(copyEntry);
  }

  public clear(): void {
    this.entries = [];
  }

  public get size(): number {
    return this.entries.length;
  }

  public get droppedCount(): number {
    return this.dropped;
  }

  public get expiredCount(): number {
    return this.expired;
  }

  private pruneInternal(nowMs: number): number {
    if (this.maxAgeMs === undefined) return 0;
    const maxAgeMs = this.maxAgeMs;
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => nowMs - entry.timestampMs <= maxAgeMs);
    const removed = before - this.entries.length;
    this.expired += removed;
    return removed;
  }
}

function copyEntry(entry: TraceBufferEntry): TraceBufferEntry {
  return {
    context: { ...entry.context },
    timestampMs: entry.timestampMs,
    ...(entry.attributes !== undefined ? { attributes: { ...entry.attributes } } : {}),
  };
}

function requireValidTimestamp(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
}
