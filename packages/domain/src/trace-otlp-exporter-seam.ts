import type { TraceBufferEntry } from './trace-buffer.js';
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
 * ponytail: retry/backoff and exporter lifecycle are later #136
 * phases behind this seam — do not fake a collector or an always-on
 * exporter here. Phase 5 adds the async variant below so a real
 * HTTP transport (whose fetch is inherently async) composes through
 * the same fail-closed formatting/counting rules instead of
 * duplicating them.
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
