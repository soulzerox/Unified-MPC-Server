import { describe, expect, it } from 'vitest';
import type { TraceBufferEntry } from './trace-buffer.js';
import type { OtlpBatchPayload } from './trace-otlp-batch.js';
import { createOtlpExporter } from './trace-otlp-exporter-seam.js';

const TRACE_ID = 'a'.repeat(32);
const SPAN_ID = 'b'.repeat(16);

function entry(overrides: Partial<TraceBufferEntry> = {}): TraceBufferEntry {
  return {
    context: { traceId: TRACE_ID, spanId: SPAN_ID },
    timestampMs: 1_700_000_000_000,
    attributes: { label: 'x' },
    ...overrides,
  };
}

function recorder(result: unknown): {
  transport: (payload: OtlpBatchPayload) => unknown;
  calls: OtlpBatchPayload[];
} {
  const calls: OtlpBatchPayload[] = [];
  return {
    calls,
    transport: (payload: OtlpBatchPayload): unknown => {
      calls.push(payload);
      return result;
    },
  };
}

describe('OTLP exporter seam (#136 phase 4)', () => {
  it('delivers the formatted batch through an exact-true transport and reports counts', () => {
    const { transport, calls } = recorder(true);
    const exportBatch = createOtlpExporter(transport);
    const result = exportBatch([entry()]);
    expect(result).toEqual({ status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resourceSpans[0]!.scopeSpans[0]!.spans[0]).toMatchObject({
      traceId: TRACE_ID, spanId: SPAN_ID, name: 'unified.event',
    });
  });

  it('never blocks on transport failure: throws and non-true answers are failed, with no error text', () => {
    const throwing = createOtlpExporter((): unknown => {
      throw new Error('collector down at http://internal:4318 with token=secret');
    });
    const failed = throwing([entry()]);
    expect(failed).toEqual({ status: 'failed', spanCount: 1, skippedCount: 0, truncatedCount: 0 });
    expect(Object.keys(failed).sort()).toEqual(['skippedCount', 'spanCount', 'status', 'truncatedCount']);
    for (const answer of [false, undefined, null, 'ok', 1, { ok: true }]) {
      const { transport, calls } = recorder(answer);
      expect(createOtlpExporter(transport)([entry()]).status).toBe('failed');
      expect(calls).toHaveLength(1);
    }
  });

  it('skips the transport entirely for an empty batch and still reports skips', () => {
    const { transport, calls } = recorder(true);
    const exportBatch = createOtlpExporter(transport);
    const spanless: TraceBufferEntry = { context: { traceId: TRACE_ID }, timestampMs: 1000 };
    expect(exportBatch([spanless])).toEqual({
      status: 'empty', spanCount: 0, skippedCount: 1, truncatedCount: 0,
    });
    expect(exportBatch([])).toEqual({
      status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toHaveLength(0);
  });

  it('passes formatting bounds through and reports truncation honestly', () => {
    const { transport } = recorder(true);
    const exportBatch = createOtlpExporter(transport);
    const second: TraceBufferEntry = {
      context: { traceId: TRACE_ID, spanId: 'd'.repeat(16) },
      timestampMs: 2000,
    };
    expect(exportBatch([entry(), second], { maxSpans: 1 })).toEqual({
      status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 1,
    });
  });

  it('reports failed (never throws) on malformed entries or options, without calling transport', () => {
    const { transport, calls } = recorder(true);
    const exportBatch = createOtlpExporter(transport);
    const asEntries = (value: unknown): readonly TraceBufferEntry[] =>
      value as readonly TraceBufferEntry[];
    expect(exportBatch(asEntries(null)).status).toBe('failed');
    expect(exportBatch(asEntries([null])).status).toBe('failed');
    expect(exportBatch([entry({ timestampMs: -5 })]).status).toBe('failed');
    expect(exportBatch([entry()], { maxSpans: 0 }).status).toBe('failed');
    expect(exportBatch([entry()], { maxSpans: 1e21 }).status).toBe('failed');
    expect(calls).toHaveLength(0);
  });

  it('refuses non-function transports at composition time', () => {
    for (const bad of [null, undefined, 'send', 42, {}]) {
      expect(() => createOtlpExporter(bad as never)).toThrow(TypeError);
    }
  });
});
