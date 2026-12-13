import { describe, expect, it } from 'vitest';
import { BoundedTraceBuffer, type TraceBufferEntry } from './trace-buffer.js';
import { formatOtlpBatch } from './trace-otlp-batch.js';
import type { TraceContext } from './trace-context.js';

const TRACE_ID = 'a'.repeat(32);
const SPAN_ID = 'b'.repeat(16);
const PARENT_SPAN_ID = 'c'.repeat(16);

function entry(overrides: Partial<TraceContext> = {}, timestampMs = 1_700_000_000_000): TraceBufferEntry {
  return {
    context: { traceId: TRACE_ID, spanId: SPAN_ID, ...overrides },
    timestampMs,
    attributes: { ratio: 1.5, count: 3, ok: true, label: 'x', apiKey: 'sk-hidden', message: 'raw' },
  };
}

describe('formatOtlpBatch (#136 OTLP batch)', () => {
  it('formats one span-bearing entry into the exact OTLP JSON shape', () => {
    const result = formatOtlpBatch([
      entry({ parentSpanId: PARENT_SPAN_ID, workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 2 }),
    ]);
    expect(result.skippedCount).toBe(0);
    expect(result.truncatedCount).toBe(0);
    expect(result.payload).toEqual({
      resourceSpans: [{
        resource: { attributes: [] },
        scopeSpans: [{
          scope: { name: 'unified-mpc' },
          spans: [{
            traceId: TRACE_ID,
            spanId: SPAN_ID,
            parentSpanId: PARENT_SPAN_ID,
            name: 'unified.event',
            startTimeUnixNano: '1700000000000000000',
            endTimeUnixNano: '1700000000000000000',
            attributes: [
              { key: 'count', value: { intValue: '3' } },
              { key: 'label', value: { stringValue: 'x' } },
              { key: 'ok', value: { boolValue: true } },
              { key: 'ratio', value: { doubleValue: 1.5 } },
              { key: 'unified.execution_generation', value: { intValue: '2' } },
              { key: 'unified.goal_id', value: { stringValue: 'goal-1' } },
              { key: 'unified.workspace_id', value: { stringValue: 'ws-1' } },
            ],
          }],
        }],
      }],
    });
  });

  it('formats a BoundedTraceBuffer snapshot and is order-preserving', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10 });
    buffer.append(entry({}, 1000));
    buffer.append(entry({ spanId: 'd'.repeat(16) }, 2000));
    const result = formatOtlpBatch(buffer.snapshot());
    const spans = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans.map((s) => s.spanId)).toEqual([SPAN_ID, 'd'.repeat(16)]);
    expect(spans[0]!.startTimeUnixNano).toBe('1000000000');
  });

  it('skips spanId-less entries and counts them instead of inventing ids', () => {
    const result = formatOtlpBatch([entry({ spanId: undefined }), entry()]);
    expect(result.skippedCount).toBe(1);
    expect(result.payload.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);
  });

  it('bounds the batch by maxSpans and counts truncation', () => {
    const result = formatOtlpBatch([entry(), entry(), entry({ spanId: 'e'.repeat(16) })], { maxSpans: 2 });
    expect(result.truncatedCount).toBe(1);
    expect(result.payload.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(2);
    expect(formatOtlpBatch([], { maxSpans: 1 }).payload.resourceSpans[0]!.scopeSpans[0]!.spans).toEqual([]);
  });

  it('renders non-safe-integer numbers as doubleValue, never invalid int64 text', () => {
    const result = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: SPAN_ID },
      timestampMs: 0,
      attributes: { big: 1e21 },
    }]);
    const attrs = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(attrs).toEqual([{ key: 'big', value: { doubleValue: 1e21 } }]);
  });

  it('refuses malformed batches at the runtime boundary', () => {
    expect(() => formatOtlpBatch('nope' as never)).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 0 })).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 1.5 })).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 10_001 })).toThrow();
    expect(() => formatOtlpBatch([{ ...entry(), timestampMs: -1 }])).toThrow();
    expect(() => formatOtlpBatch([{ ...entry(), timestampMs: Number.NaN }])).toThrow();
    expect(() => formatOtlpBatch([entry({ traceId: 'short' })])).toThrow();
    expect(() => formatOtlpBatch([null as never])).toThrow();
  });
});
