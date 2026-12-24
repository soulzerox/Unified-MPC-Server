import { BoundedTraceBuffer, type TraceBufferEntry, type TraceBufferOptions } from './trace-buffer.js';
import {
  formatOtlpBatch,
  type OtlpBatchOptions,
  type OtlpBatchPayload,
} from './trace-otlp-batch.js';

/**
 * OTLP exporter seam (#136, phase 4): failure never blocks core work.
 *
 * The injected transport is the only place a real OTLP endpoint
 * (HTTP/gRPC, on-demand) would be touched; this adapter hardens its
 * boundary the same way the other provider seams do. Export calls
 * never throw: formatting failures and transport throws/non-`true`
 * answers report `failed` with the formatting counts that were
 * attempted, an all-skipped/empty batch reports `empty` without
 * calling the transport at all, and only an exact `true` counts as
 * delivered. No exception text enters the result (it may embed
 * endpoints or credentials). Exporters consume snapshot copies from
 * `formatOtlpBatch`, never live buffer state.
 *
 * Phase 5 adds the async variant below so a real HTTP transport (whose
 * fetch is inherently async) composes through the same fail-closed
 * formatting/counting rules instead of duplicating them. The exporter
 * lifecycle below is opt-in and on-demand: callers choose bounded retry
 * attempts, no background exporter or queue is started, and `close()`
 * aborts a pending backoff wait and refuses later exports.
 */

/** Injected on-demand transport. Only an exact `true` return counts as delivered. */
export type OtlpTransportFn = (payload: OtlpBatchPayload) => unknown;

export type OtlpExportStatus = 'delivered' | 'failed' | 'empty';

export interface OtlpExportResult {
  readonly status: OtlpExportStatus;
  /** Spans in the formatted batch handed to the transport (0 when formatting failed). */
  readonly spanCount: number;
  readonly skippedCount: number;
  readonly truncatedCount: number;
}

export type OtlpExportFn = (
  entries: readonly TraceBufferEntry[],
  options?: OtlpBatchOptions,
) => OtlpExportResult;

/** Async-capable transport (#136 phase 5). Only an awaited exact `true` counts as delivered. */
export type OtlpAsyncTransportFn = (payload: OtlpBatchPayload) => unknown | Promise<unknown>;

export type OtlpAsyncExportFn = (
  entries: readonly TraceBufferEntry[],
  options?: OtlpBatchOptions,
) => Promise<OtlpExportResult>;

const FAILED_WITHOUT_COUNTS: OtlpExportResult = {
  status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0,
};

function tryFormat(
  entries: readonly TraceBufferEntry[],
  options: OtlpBatchOptions,
): { readonly formatted: ReturnType<typeof formatOtlpBatch>; readonly spanCount: number } | null {
  try {
    const formatted = formatOtlpBatch(entries, options);
    return { formatted, spanCount: formatted.payload.resourceSpans[0]!.scopeSpans[0]!.spans.length };
  } catch {
    return null;
  }
}

export function createOtlpExporter(transport: OtlpTransportFn): OtlpExportFn {
  if (typeof transport !== 'function') {
    throw new TypeError('OTLP transport must be a function');
  }
  return (entries: readonly TraceBufferEntry[], options: OtlpBatchOptions = {}): OtlpExportResult => {
    const prepared = tryFormat(entries, options);
    if (prepared === null) return { ...FAILED_WITHOUT_COUNTS };
    const { formatted, spanCount } = prepared;
    if (spanCount === 0) {
      return {
        status: 'empty',
        spanCount: 0,
        skippedCount: formatted.skippedCount,
        truncatedCount: formatted.truncatedCount,
      };
    }
    let delivered = false;
    try {
      delivered = transport(formatted.payload) === true;
    } catch {
      delivered = false;
    }
    return {
      status: delivered ? 'delivered' : 'failed',
      spanCount,
      skippedCount: formatted.skippedCount,
      truncatedCount: formatted.truncatedCount,
    };
  };
}

export function createAsyncOtlpExporter(transport: OtlpAsyncTransportFn): OtlpAsyncExportFn {
  if (typeof transport !== 'function') {
    throw new TypeError('OTLP transport must be a function');
  }
  return async (entries: readonly TraceBufferEntry[], options: OtlpBatchOptions = {}): Promise<OtlpExportResult> => {
    const prepared = tryFormat(entries, options);
    if (prepared === null) return { ...FAILED_WITHOUT_COUNTS };
    const { formatted, spanCount } = prepared;
    if (spanCount === 0) {
      return {
        status: 'empty',
        spanCount: 0,
        skippedCount: formatted.skippedCount,
        truncatedCount: formatted.truncatedCount,
      };
    }
    let delivered = false;
    try {
      delivered = (await transport(formatted.payload)) === true;
    } catch {
      delivered = false;
    }
    return {
      status: delivered ? 'delivered' : 'failed',
      spanCount,
      skippedCount: formatted.skippedCount,
      truncatedCount: formatted.truncatedCount,
    };
  };
}

export const DEFAULT_OTLP_RETRY_ATTEMPTS = 3;
export const MAX_OTLP_RETRY_ATTEMPTS = 6;
export const DEFAULT_OTLP_RETRY_BASE_DELAY_MS = 100;
export const DEFAULT_OTLP_RETRY_MAX_DELAY_MS = 5_000;
export const MAX_OTLP_RETRY_DELAY_MS = 60_000;

export type OtlpRetrySleepFn = (delayMs: number, signal: AbortSignal) => Promise<void>;

export interface OtlpExporterLifecycleOptions {
  /** Total attempts including the first; defaults to 3. */
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: OtlpRetrySleepFn;
}

export interface OtlpExporterLifecycle {
  readonly exportBatch: OtlpAsyncExportFn;
  /** Abort a pending backoff wait and refuse later exports. Idempotent. */
  close(): void;
  readonly closed: boolean;
}

function isOtlpExportResult(value: unknown): value is OtlpExportResult {
  if (value === null || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return (result.status === 'delivered' || result.status === 'failed' || result.status === 'empty')
    && Number.isSafeInteger(result.spanCount) && (result.spanCount as number) >= 0
    && Number.isSafeInteger(result.skippedCount) && (result.skippedCount as number) >= 0
    && Number.isSafeInteger(result.truncatedCount) && (result.truncatedCount as number) >= 0;
}

function defaultRetrySleep(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function waitForRetry(
  sleep: OtlpRetrySleepFn,
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(sleep(delayMs, signal));
    } catch {
      finish();
      return;
    }
    pending.then(finish, finish);
  });
}

export function createOtlpExporterLifecycle(
  exporter: OtlpAsyncExportFn,
  options: OtlpExporterLifecycleOptions = {},
): OtlpExporterLifecycle {
  if (typeof exporter !== 'function') {
    throw new TypeError('OTLP exporter must be a function');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('OTLP lifecycle options must be an object');
  }
  const maxAttempts = options.maxAttempts ?? DEFAULT_OTLP_RETRY_ATTEMPTS;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_OTLP_RETRY_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be a safe integer in [1, ${MAX_OTLP_RETRY_ATTEMPTS}]`);
  }
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_OTLP_RETRY_BASE_DELAY_MS;
  if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1 || baseDelayMs > MAX_OTLP_RETRY_DELAY_MS) {
    throw new RangeError(`baseDelayMs must be a safe integer in [1, ${MAX_OTLP_RETRY_DELAY_MS}]`);
  }
  const maxDelayMs = options.maxDelayMs ?? Math.max(DEFAULT_OTLP_RETRY_MAX_DELAY_MS, baseDelayMs);
  if (!Number.isSafeInteger(maxDelayMs)
    || maxDelayMs < baseDelayMs
    || maxDelayMs > MAX_OTLP_RETRY_DELAY_MS) {
    throw new RangeError(`maxDelayMs must be a safe integer in [${baseDelayMs}, ${MAX_OTLP_RETRY_DELAY_MS}]`);
  }
  const sleep = options.sleep ?? defaultRetrySleep;
  if (typeof sleep !== 'function') {
    throw new TypeError('OTLP retry sleep must be a function');
  }

  const controller = new AbortController();
  let closed = false;

  const exportBatch: OtlpAsyncExportFn = async (
    entries: readonly TraceBufferEntry[],
    batchOptions: OtlpBatchOptions = {},
  ): Promise<OtlpExportResult> => {
    if (closed) return { ...FAILED_WITHOUT_COUNTS };
    let last: OtlpExportResult = { ...FAILED_WITHOUT_COUNTS };
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let result: OtlpExportResult;
      try {
        const candidate: unknown = await exporter(entries, batchOptions);
        result = isOtlpExportResult(candidate) ? candidate : { ...FAILED_WITHOUT_COUNTS };
      } catch {
        result = { ...FAILED_WITHOUT_COUNTS };
      }
      last = result;
      if (closed || result.status !== 'failed' || result.spanCount === 0 || attempt === maxAttempts) {
        return result;
      }
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      await waitForRetry(sleep, delayMs, controller.signal);
      if (closed) return last;
    }
    return last;
  };

  return {
    exportBatch,
    close(): void {
      if (closed) return;
      closed = true;
      controller.abort();
    },
    get closed(): boolean {
      return closed;
    },
  };
}

export interface TraceProjectionOptions {
  readonly buffer: TraceBufferOptions;
  readonly exporter: OtlpAsyncExportFn;
  readonly retry?: OtlpExporterLifecycleOptions;
}

/**
 * Bounded local trace projection composed over `BoundedTraceBuffer` and the
 * optional OTLP exporter lifecycle. Recording stays in-memory/bounded; export
 * only happens on an explicit `flush()`, never in the background. `close()`
 * closes the exporter lifecycle and refuses later flushes while keeping the
 * local buffer readable for diagnostics.
 */
export interface TraceProjection {
  record(entry: TraceBufferEntry): void;
  prune(nowMs: number): number;
  snapshot(): readonly TraceBufferEntry[];
  byTraceId(traceId: string): readonly TraceBufferEntry[];
  flush(options?: OtlpBatchOptions): Promise<OtlpExportResult>;
  close(): void;
  readonly closed: boolean;
  readonly size: number;
  readonly droppedCount: number;
  readonly expiredCount: number;
}

export function createTraceProjection(options: TraceProjectionOptions): TraceProjection {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('trace projection options must be an object');
  }
  if (options.buffer === null || typeof options.buffer !== 'object' || Array.isArray(options.buffer)) {
    throw new TypeError('trace projection buffer options must be an object');
  }
  const buffer = new BoundedTraceBuffer(options.buffer);
  const lifecycle = createOtlpExporterLifecycle(options.exporter, options.retry === undefined ? {} : options.retry);
  return {
    record(entry: TraceBufferEntry): void {
      buffer.append(entry);
    },
    prune(nowMs: number): number {
      return buffer.prune(nowMs);
    },
    snapshot(): readonly TraceBufferEntry[] {
      return buffer.snapshot();
    },
    byTraceId(traceId: string): readonly TraceBufferEntry[] {
      return buffer.byTraceId(traceId);
    },
    flush(batchOptions: OtlpBatchOptions = {}): Promise<OtlpExportResult> {
      return lifecycle.exportBatch(buffer.snapshot(), batchOptions);
    },
    close(): void {
      lifecycle.close();
    },
    get closed(): boolean {
      return lifecycle.closed;
    },
    get size(): number {
      return buffer.size;
    },
    get droppedCount(): number {
      return buffer.droppedCount;
    },
    get expiredCount(): number {
      return buffer.expiredCount;
    },
  };
}
