import { describe, expect, it } from 'vitest';
import {
  BoundedTraceBuffer,
  MAX_TRACE_BUFFER_CAPACITY,
  type TraceBufferEntry,
} from './trace-buffer.js';
import {
  boundedTraceContextRef,
  deriveChildTraceContext,
  formatTraceparent,
  isAllowedTraceAttributeKey,
  MAX_TRACE_ATTRIBUTE_KEY_LENGTH,
  MAX_TRACE_CONTEXT_FIELD_LENGTH,
  parseTraceparent,
  sanitizeTraceAttributes,
  type TraceContext,
} from './trace-context.js';
import { formatOtlpBatch } from './trace-otlp-batch.js';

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

  it('bounds long context identity refs before storing', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 2 });
    const longWorkspace = 'w'.repeat(500);
    buffer.append({
      context: { traceId: TRACE_ID, workspaceId: longWorkspace, capabilityId: 'c'.repeat(300) },
      timestampMs: 1,
    });
    const stored = buffer.snapshot()[0] as TraceBufferEntry;
    expect(stored.context.workspaceId).toHaveLength(256);
    expect(stored.context.workspaceId).toBe('w'.repeat(256));
    expect(stored.context.capabilityId).toBe('c'.repeat(256));
    expect(buffer.byTraceId(TRACE_ID)[0]?.context.workspaceId).toBe('w'.repeat(256));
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
    expect(() => buffer.append({
      context: { traceId: TRACE_ID, spanId: 1234567890123456 as never },
      timestampMs: 1,
    })).toThrow(TypeError);
    expect(buffer.size).toBe(0);
  });

  it('rejects unpaired UTF-16 surrogates in trace refs and drops them from attributes', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 2 });
    for (const bad of ['bad\ud800', '\udc00bad']) {
      expect(() => buffer.append({
        context: { traceId: TRACE_ID, workspaceId: bad },
        timestampMs: 1,
      })).toThrow(TypeError);
      expect(sanitizeTraceAttributes({ [bad]: 'drop', value: bad })).toEqual({});
    }
    buffer.append({
      context: { traceId: TRACE_ID, workspaceId: 'workspace😀' },
      timestampMs: 1,
      attributes: {
        ['key\ud800']: 'drop',
        badValue: 'value\udc00',
        validEmoji: '😀',
        ['valid😀']: 'ok',
      },
    });
    const stored = buffer.snapshot()[0] as TraceBufferEntry;
    expect(stored.context.workspaceId).toBe('workspace😀');
    expect(stored.attributes).toEqual({ validEmoji: '😀', 'valid😀': 'ok' });
  });

  it('rejects non-record attributes instead of coercing index keys', () => {
    const buffer = new BoundedTraceBuffer({ capacity: 2 });
    for (const bad of [[], ['x'], 'raw', 42, null]) {
      expect(() => sanitizeTraceAttributes(bad as never)).toThrow(TypeError);
      expect(() => buffer.append({
        context: { traceId: TRACE_ID },
        timestampMs: 1,
        attributes: bad as never,
      })).toThrow(TypeError);
    }
    expect(buffer.size).toBe(0);
  });

  it('drops percent-encoded secret and raw-content attribute keys', () => {
    const clean = sanitizeTraceAttributes({
      'api%5Fkey': 'secret-1',
      '%61pi_key': 'secret-2',
      'pass%77ord': 'secret-3',
      'api%2Dkey': 'secret-4',
      'api%20key': 'secret-5',
      'oauth%2Eclient': 'secret-6',
      '%EF%BD%90%EF%BD%81%EF%BD%93%EF%BD%93%EF%BD%97%EF%BD%8F%EF%BD%92%EF%BD%84': 'secret-7',
      '%E0%A4%2Dapi%5Fkey': 'secret-8',
      'api%255Fkey': 'secret-9',
      '%2561pi_key': 'secret-10',
      'pass%2577ord': 'secret-11',
      'raw%255Fcontent': 'raw file body-2',
      'passwor%6%34': 'secret-12',
      '%EF%BC%85%EF%BC%96%EF%BC%91pi_key': 'secret-13',
      'promp%7%34': 'raw hidden chain text',
      '%EF%BC%85%EF%BC%97%EF%BC%90rompt': 'raw hidden chain text 2',
      'prototyp%6%35': 'polluted-2',
      '%70rompt': 'hidden chain text',
      'raw%5Fcontent': 'raw file body',
      '%5F%5Fproto%5F%5F': 'polluted',
      'malformed%ZZ': 'keep-1',
      '%74enant': 'keep-2',
      '%6Eote%5Fvalue': 'keep-3',
      '%256Eote%255Fvalue': 'keep-4',
    });
    expect(clean).toEqual({
      'malformed%ZZ': 'keep-1',
      '%74enant': 'keep-2',
      '%6Eote%5Fvalue': 'keep-3',
      '%256Eote%255Fvalue': 'keep-4',
    });
  });

  it('drops attribute keys whose NFKC-normalized form exceeds the key length bound', () => {
    const expandingKey = '\uFDFA'.repeat(8);
    expect(expandingKey.length).toBeLessThanOrEqual(MAX_TRACE_ATTRIBUTE_KEY_LENGTH);
    expect(expandingKey.normalize('NFKC').length).toBeGreaterThan(MAX_TRACE_ATTRIBUTE_KEY_LENGTH);
    expect(isAllowedTraceAttributeKey(expandingKey)).toBe(false);
    expect(sanitizeTraceAttributes({ [expandingKey]: 'dropped', kept: 'yes' })).toEqual({ kept: 'yes' });
  });

  it('drops percent-encoded reserved unified.* identity attribute keys', () => {
    const result = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: 'c'.repeat(16), workspaceId: 'real-ws' },
      timestampMs: 0,
      attributes: {
        '%75nified.workspace_id': 'spoofed',
        'unified%2Egoal_id': 'spoofed-goal',
        '%EF%BD%95%EF%BD%8E%EF%BD%89%EF%BD%86%EF%BD%89%EF%BD%85%EF%BD%84%EF%BC%8Eworkspace_id': 'encoded-fullwidth',
        '%EF%BC%85%EF%BC%97%EF%BC%95nified.workspace_id': 'encoded-fullwidth-percent',
        keep: 'yes',
      },
    }]);
    expect(result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes).toEqual([
      { key: 'keep', value: { stringValue: 'yes' } },
      { key: 'unified.workspace_id', value: { stringValue: 'real-ws' } },
    ]);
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

describe('W3C traceparent (#136 trace context)', () => {
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const PARENT_ID = '00f067aa0ba902b7';
  const HEADER = `00-${TRACE_ID}-${PARENT_ID}-01`;

  it('parses strict version 00 traceparent values and future versions', () => {
    expect(parseTraceparent(HEADER)).toEqual({
      version: '00',
      traceId: TRACE_ID,
      parentId: PARENT_ID,
      traceFlags: '01',
    });
    expect(parseTraceparent(`00-${TRACE_ID}-${PARENT_ID}-00`)?.traceFlags).toBe('00');
    expect(parseTraceparent(`01-${TRACE_ID}-${PARENT_ID}-01-extra`)?.version).toBe('01');
  });

  it('rejects malformed traceparent values', () => {
    const invalid = [
      'not-a-traceparent',
      `00-${TRACE_ID}-${PARENT_ID}`,
      `00-${TRACE_ID.toUpperCase()}-${PARENT_ID}-01`,
      `00-${'0'.repeat(32)}-${PARENT_ID}-01`,
      `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
      `ff-${TRACE_ID}-${PARENT_ID}-01`,
      `00-${TRACE_ID}-${PARENT_ID}-01-extra`,
      `00-${TRACE_ID}-${PARENT_ID}-010`,
      ` 00-${TRACE_ID}-${PARENT_ID}-01`,
      `01-${TRACE_ID}-${PARENT_ID}-01-`,
    ];
    for (const value of invalid) expect(parseTraceparent(value)).toBeUndefined();
    for (const bad of [123, null, undefined, {}, ['00', TRACE_ID, PARENT_ID, '01']]) {
      expect(parseTraceparent(bad as never)).toBeUndefined();
    }
  });

  it('formats valid traceparent values and rejects malformed ids/flags', () => {
    expect(formatTraceparent(TRACE_ID, PARENT_ID)).toBe(HEADER);
    expect(formatTraceparent(TRACE_ID, PARENT_ID, '00')).toBe(`00-${TRACE_ID}-${PARENT_ID}-00`);
    expect(() => formatTraceparent('short', PARENT_ID)).toThrow(TypeError);
    expect(() => formatTraceparent('0'.repeat(32), PARENT_ID)).toThrow(TypeError);
    expect(() => formatTraceparent(TRACE_ID, 'short')).toThrow(TypeError);
    expect(() => formatTraceparent(TRACE_ID, 1234567890123456 as never)).toThrow(TypeError);
    expect(() => formatTraceparent(TRACE_ID, PARENT_ID, 1 as never)).toThrow(TypeError);
    expect(() => formatTraceparent(TRACE_ID, PARENT_ID, 'zz')).toThrow(TypeError);
  });

  it('bounds derived child trace context refs and validates overrides', () => {
    const parent: TraceContext = {
      traceId: TRACE_ID,
      spanId: PARENT_ID,
      workspaceId: `  ${'w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 10)}  `,
      goalId: 'goal-1',
    };
    const child = deriveChildTraceContext(parent, {
      spanId: PARENT_ID,
      taskId: `  ${'t'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 5)}  `,
      toolCallId: `${'c'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH - 1)}😀`,
      capabilityId: '  cap-1  ',
      workerId: 'w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 1),
    });
    expect(child.workspaceId).toBe('w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(child.taskId).toBe('t'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(child.toolCallId).toBe('c'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH - 1));
    expect(child.capabilityId).toBe('cap-1');
    expect(child.workerId).toBe('w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(child.goalId).toBe('goal-1');
    expect(() => deriveChildTraceContext(parent, { taskId: 'bad\u0001' })).toThrow(TypeError);
    expect(() => deriveChildTraceContext(parent, { taskId: ' ' })).toThrow(TypeError);
  });

  it('sanitizes and bounds optional trace context refs', () => {
    expect(boundedTraceContextRef(undefined)).toBeUndefined();
    expect(boundedTraceContextRef(null)).toBeUndefined();
    expect(boundedTraceContextRef(42)).toBeUndefined();
    expect(boundedTraceContextRef('   ')).toBeUndefined();
    expect(boundedTraceContextRef('bad\nref')).toBeUndefined();
    expect(boundedTraceContextRef('bad\ud800ref')).toBeUndefined();
    expect(boundedTraceContextRef('  ref-1  ')).toBe('ref-1');
    expect(boundedTraceContextRef('  ' + 'x'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 5) + '  '))
      .toBe('x'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
  });
});
