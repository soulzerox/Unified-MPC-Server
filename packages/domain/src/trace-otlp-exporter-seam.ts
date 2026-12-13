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
 * ponytail: real HTTP/gRPC transport, retry/backoff and exporter
 * lifecycle are later #136 phases behind this seam — do not fake a
 * collector or an always-on exporter here.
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

export function createOtlpExporter(transport: OtlpTransportFn): OtlpExportFn {
  if (typeof transport !== 'function') {
    throw new TypeError('OTLP transport must be a function');
  }
  return (entries: readonly TraceBufferEntry[], options: OtlpBatchOptions = {}): OtlpExportResult => {
    let formatted: ReturnType<typeof formatOtlpBatch>;
    try {
      formatted = formatOtlpBatch(entries, options);
    } catch {
      return { status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0 };
    }
    const spanCount = formatted.payload.resourceSpans[0]!.scopeSpans[0]!.spans.length;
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
