import { describe, expect, it } from 'vitest';
import {
  BoundedTraceBuffer,
  MAX_TRACE_BUFFER_CAPACITY,
  type TraceBufferEntry,
} from './trace-buffer.js';
import type { TraceContext } from './trace-context.js';

const TRACE_ID = 'a'.repeat(32);
const TRACE_ID_2 = 'b'.repeat(32);

function entry(traceId: string, timestampMs: number, attributes?: Record<string, unknown>): TraceBufferEntry {
  const context: TraceContext = { traceId };
  return attributes === undefined ? { context, timestampMs } : { context, timestampMs, attributes };
}

describe('BoundedTraceBuffer (#136 trace buffer)', () => {
  it('keeps insertion order and evicts oldest past capacity', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 3 });
    for (let i = 0; i < 5; i += 1) buffer.append(entry(TRACE_ID, i));
    expect(buffer.size).toBe(3);
    expect(buffer.droppedCount).toBe(2);
    expect(buffer.snapshot().map((e) => e.timestampMs)).toEqual([2, 3, 4]);
  });

  it('prunes entries older than maxAgeMs (strictly), counting expirations', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10, maxAgeMs: 100 });
    buffer.append(entry(TRACE_ID, 0));
    buffer.append(entry(TRACE_ID, 50));
    buffer.append(entry(TRACE_ID, 100));
    expect(buffer.prune(100)).toBe(0);
    expect(buffer.prune(101)).toBe(1);
    expect(buffer.snapshot().map((e) => e.timestampMs)).toEqual([50, 100]);
    expect(buffer.expiredCount).toBe(1);
    expect(buffer.prune(1000)).toBe(2);
    expect(buffer.size).toBe(0);
  });

  it('auto-prunes on append using the incoming timestamp as now', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10, maxAgeMs: 10 });
    buffer.append(entry(TRACE_ID, 0));
    buffer.append(entry(TRACE_ID, 5));
    buffer.append(entry(TRACE_ID, 100));
    expect(buffer.snapshot().map((e) => e.timestampMs)).toEqual([100]);
    expect(buffer.expiredCount).toBe(2);
  });

  it('never expires when no maxAgeMs and tolerates clock skew', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10 });
    buffer.append(entry(TRACE_ID, 1000));
    expect(buffer.prune(0)).toBe(0);
    expect(buffer.prune(Number.MAX_SAFE_INTEGER)).toBe(0);
    expect(buffer.size).toBe(1);
  });

  it('looks up entries by trace id in insertion order', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10 });
    buffer.append(entry(TRACE_ID, 1));
    buffer.append(entry(TRACE_ID_2, 2));
    buffer.append(entry(TRACE_ID, 3));
    expect(buffer.byTraceId(TRACE_ID).map((e) => e.timestampMs)).toEqual([1, 3]);
    expect(buffer.byTraceId('c'.repeat(32))).toEqual([]);
  });

  it('sanitizes attributes and stores defensive copies', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 10 });
    const attributes: Record<string, unknown> = { durationMs: 5, apiKey: 'nope', prompt: 'raw', note: 'ok' };
    const input = entry(TRACE_ID, 1, attributes);
    buffer.append(input);
    attributes.durationMs = 999;
    (input.context as { traceId: string }).traceId = TRACE_ID_2;
    const stored = buffer.snapshot()[0] as TraceBufferEntry;
    expect(stored.attributes).toEqual({ durationMs: 5, note: 'ok' });
    expect(stored.context.traceId).toBe(TRACE_ID);
    (stored.attributes as Record<string, unknown>).durationMs = 42;
    expect(buffer.snapshot()[0]?.attributes).toEqual({ durationMs: 5, note: 'ok' });
  });

  it('rejects malformed options, contexts and timestamps', () => {
    expect(() => new BoundedTraceBuffer({ capacity: 0 })).toThrow();
    expect(() => new BoundedTraceBuffer({ capacity: 1.5 })).toThrow();
    expect(() => new BoundedTraceBuffer({ capacity: MAX_TRACE_BUFFER_CAPACITY + 1 })).toThrow();
    expect(() => new BoundedTraceBuffer({ capacity: 1, maxAgeMs: 0 })).toThrow();
    const buffer = new BoundedTraceBuffer({ capacity: 2 });
    expect(() => buffer.append(entry('bad-id', 0))).toThrow();
    expect(() => buffer.append(entry(TRACE_ID, -1))).toThrow();
    expect(() => buffer.append(entry(TRACE_ID, Number.NaN))).toThrow();
    expect(() => buffer.prune(-1)).toThrow();
    expect(buffer.size).toBe(0);
  });

  it('clears entries but keeps lifetime counters', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 2 });
    buffer.append(entry(TRACE_ID, 1));
    buffer.append(entry(TRACE_ID, 2));
    buffer.append(entry(TRACE_ID, 3));
    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(buffer.droppedCount).toBe(1);
    buffer.append(entry(TRACE_ID, 4));
    expect(buffer.snapshot().map((e) => e.timestampMs)).toEqual([4]);
  });
});
