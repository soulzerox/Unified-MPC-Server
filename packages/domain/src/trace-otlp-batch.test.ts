import { describe, expect, it } from 'vitest';
import { BoundedTraceBuffer, type TraceBufferEntry } from './trace-buffer.js';
import { formatOtlpBatch } from './trace-otlp-batch.js';
import { MAX_TRACE_ATTRIBUTES, type TraceContext } from './trace-context.js';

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

  it('converts fractional timestamps to nanoseconds exactly and refuses fixed64 overflow', () => {
    const result = formatOtlpBatch([{ context: { traceId: TRACE_ID, spanId: SPAN_ID }, timestampMs: 1000.5 }]);
    expect(result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.startTimeUnixNano).toBe('1000500000');
    expect(() => formatOtlpBatch([{ context: { traceId: TRACE_ID, spanId: SPAN_ID }, timestampMs: 1e16 }])).toThrow();
  });

  it('lets identity attributes own the unified.* namespace without duplicates', () => {
    const result = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: SPAN_ID, workspaceId: 'real-ws' },
      timestampMs: 0,
      attributes: { 'unified.workspace_id': 'spoofed' },
    }]);
    const attrs = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(attrs.filter((a) => a.key === 'unified.workspace_id')).toEqual([
      { key: 'unified.workspace_id', value: { stringValue: 'real-ws' } },
    ]);
    // Forged unified.* keys drop even when the context field is undefined.
    const forged = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: SPAN_ID },
      timestampMs: 0,
      attributes: { 'unified.workspace_id': 'spoofed', 'unified.goal_id': 'spoofed-goal', keep: 'yes' },
    }]);
    expect(forged.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes).toEqual([
      { key: 'keep', value: { stringValue: 'yes' } },
    ]);
  });

  it('truncates identity attribute values without splitting surrogate pairs', () => {
    const prefix = 'w'.repeat(255);
    const result = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: SPAN_ID, workspaceId: `${prefix}😀tail` },
      timestampMs: 0,
      attributes: {},
    }]);
    const attrs = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(attrs).toEqual([
      { key: 'unified.workspace_id', value: { stringValue: prefix } },
    ]);
  });

  it('caps total span attributes while always keeping identity attributes', () => {
    const attributes: Record<string, string> = {};
    for (let i = 0; i < MAX_TRACE_ATTRIBUTES + 10; i += 1) {
      attributes[`k${String(i).padStart(3, '0')}`] = 'v';
    }
    const result = formatOtlpBatch([{
      context: {
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        workspaceId: 'ws-1',
        goalId: 'goal-1',
        capabilityId: 'cap-1',
      },
      timestampMs: 0,
      attributes,
    }]);
    const attrs = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(attrs).toHaveLength(MAX_TRACE_ATTRIBUTES);
    expect(attrs.filter((a) => a.key.startsWith('unified.')).map((a) => a.key)).toEqual([
      'unified.capability_id',
      'unified.goal_id',
      'unified.workspace_id',
    ]);
    const userKeys = attrs.filter((a) => !a.key.startsWith('unified.')).map((a) => a.key);
    expect(userKeys).toHaveLength(MAX_TRACE_ATTRIBUTES - 3);
    expect(userKeys[0]).toBe('k000');
    expect(userKeys.at(-1)).toBe(`k${String(MAX_TRACE_ATTRIBUTES - 4).padStart(3, '0')}`);
  });

  it('bounds long identity refs to the attribute value cap', () => {
    const result = formatOtlpBatch([entry({ workspaceId: 'w'.repeat(500) })]);
    const attr = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes
      .find((a) => a.key === 'unified.workspace_id');
    expect(attr).toEqual({ key: 'unified.workspace_id', value: { stringValue: 'w'.repeat(256) } });
  });

  it('trims padded identity refs before bounding so export keeps the real value', () => {
    const result = formatOtlpBatch([entry({
      workspaceId: `${' '.repeat(300)}ws-1${' '.repeat(300)}`,
      goalId: `${'g'.repeat(300)}  `,
    })]);
    const attrs = result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(attrs.find((a) => a.key === 'unified.workspace_id'))
      .toEqual({ key: 'unified.workspace_id', value: { stringValue: 'ws-1' } });
    expect(attrs.find((a) => a.key === 'unified.goal_id'))
      .toEqual({ key: 'unified.goal_id', value: { stringValue: 'g'.repeat(256) } });
  });

  it('refuses malformed batches at the runtime boundary', () => {
    expect(() => formatOtlpBatch('nope' as never)).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 0 })).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 1.5 })).toThrow();
    expect(() => formatOtlpBatch([entry()], { maxSpans: 10_001 })).toThrow();
    expect(() => formatOtlpBatch([{ ...entry(), timestampMs: -1 }])).toThrow();
    expect(() => formatOtlpBatch([{ ...entry(), timestampMs: Number.NaN }])).toThrow();
    expect(() => formatOtlpBatch([entry({ traceId: 'short' })])).toThrow();
    expect(() => formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: 1234567890123456 as never },
      timestampMs: 0,
    }])).toThrow();
    expect(() => formatOtlpBatch([null as never])).toThrow();
  });
});
