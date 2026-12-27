import { describe, expect, it } from 'vitest';
import type { TraceBufferEntry } from './trace-buffer.js';
import type { OtlpBatchPayload } from './trace-otlp-batch.js';
import {
  MAX_OTLP_RETRY_ATTEMPTS,
  MAX_OTLP_RETRY_DELAY_MS,
  createAsyncOtlpExporter,
  createOtlpExporter,
  createOtlpExporterLifecycle,
  createTraceProjection,
  type OtlpExportResult,
} from './trace-otlp-exporter-seam.js';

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
    expect(exportBatch([entry({ attributes: ['x'] as never })]).status).toBe('failed');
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

describe('OTLP exporter lifecycle (#136 phase 6)', () => {
  it('retries transport failures with bounded exponential backoff until delivered', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const exporter = createAsyncOtlpExporter(async (): Promise<unknown> => {
      calls += 1;
      return calls === 3;
    });
    const lifecycle = createOtlpExporterLifecycle(exporter, {
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 150,
      sleep: async (delayMs: number, signal: AbortSignal): Promise<void> => {
        expect(signal.aborted).toBe(false);
        sleeps.push(delayMs);
      },
    });
    await expect(lifecycle.exportBatch([entry()])).resolves.toEqual({
      status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 150]);
    expect(lifecycle.closed).toBe(false);
  });

  it('stops after maxAttempts and returns the last failed result with counts', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const lifecycle = createOtlpExporterLifecycle(
      createAsyncOtlpExporter(async (): Promise<unknown> => {
        calls += 1;
        return false;
      }),
      {
        maxAttempts: 3,
        baseDelayMs: 10,
        sleep: async (delayMs: number): Promise<void> => { sleeps.push(delayMs); },
      },
    );
    const second: TraceBufferEntry = {
      context: { traceId: TRACE_ID, spanId: 'c'.repeat(16) },
      timestampMs: 2000,
    };
    await expect(lifecycle.exportBatch([entry(), second])).resolves.toEqual({
      status: 'failed', spanCount: 2, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it('does not retry delivered, empty, or formatting-failure results', async () => {
    let sleeps = 0;
    const noSleep = async (): Promise<void> => { sleeps += 1; };
    const delivered = createOtlpExporterLifecycle(
      createAsyncOtlpExporter(async (): Promise<unknown> => true),
      { maxAttempts: 4, sleep: noSleep },
    );
    await expect(delivered.exportBatch([entry()])).resolves.toMatchObject({ status: 'delivered' });
    const empty = createOtlpExporterLifecycle(
      createAsyncOtlpExporter(async (): Promise<unknown> => true),
      { maxAttempts: 4, sleep: noSleep },
    );
    await expect(empty.exportBatch([])).resolves.toMatchObject({ status: 'empty' });
    await expect(empty.exportBatch([entry()], { maxSpans: 0 }))
      .resolves.toMatchObject({ status: 'failed', spanCount: 0 });

    let calls = 0;
    const formattingFailed = createOtlpExporterLifecycle(
      async (): Promise<OtlpExportResult> => {
        calls += 1;
        return { status: 'failed', spanCount: 0, skippedCount: 2, truncatedCount: 0 };
      },
      { maxAttempts: 4, sleep: noSleep },
    );
    await expect(formattingFailed.exportBatch([entry()])).resolves.toEqual({
      status: 'failed', spanCount: 0, skippedCount: 2, truncatedCount: 0,
    });
    expect(calls).toBe(1);
    expect(sleeps).toBe(0);
  });

  it('fails closed without retrying when a wrapped exporter throws or returns a malformed result', async () => {
    let sleeps = 0;
    const options = {
      maxAttempts: 3,
      sleep: async (): Promise<void> => { sleeps += 1; },
    };
    const throwing = createOtlpExporterLifecycle(async (): Promise<OtlpExportResult> => {
      throw new Error('collector down token=secret');
    }, options);
    const thrown = await throwing.exportBatch([entry()]);
    expect(thrown).toEqual({ status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0 });
    expect(Object.keys(thrown).sort()).toEqual(['skippedCount', 'spanCount', 'status', 'truncatedCount']);
    const malformed = createOtlpExporterLifecycle(
      (async (): Promise<OtlpExportResult> => null as never),
      options,
    );
    await expect(malformed.exportBatch([entry()])).resolves.toEqual({
      status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0,
    });
    expect(sleeps).toBe(0);
  });

  it('close aborts a pending backoff wait, refuses later exports, and is idempotent', async () => {
    let calls = 0;
    let sleeps = 0;
    let markSleeping: (() => void) | undefined;
    const sleeping = new Promise<void>((resolve) => { markSleeping = resolve; });
    const lifecycle = createOtlpExporterLifecycle(
      createAsyncOtlpExporter(async (): Promise<unknown> => {
        calls += 1;
        return false;
      }),
      {
        maxAttempts: 5,
        baseDelayMs: 100,
        sleep: (_delayMs: number, signal: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
          sleeps += 1;
          signal.addEventListener('abort', (): void => resolve(), { once: true });
          markSleeping?.();
        }),
      },
    );
    const pending = lifecycle.exportBatch([entry()]);
    await sleeping;
    lifecycle.close();
    lifecycle.close();
    expect(lifecycle.closed).toBe(true);
    await expect(pending).resolves.toEqual({
      status: 'failed', spanCount: 1, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(1);
    expect(sleeps).toBe(1);
    await expect(lifecycle.exportBatch([entry()])).resolves.toEqual({
      status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(1);
  });

  it('close clears the default backoff timer instead of leaving it pending', async () => {
    const lifecycle = createOtlpExporterLifecycle(
      createAsyncOtlpExporter(async (): Promise<unknown> => false),
      { maxAttempts: 2, baseDelayMs: MAX_OTLP_RETRY_DELAY_MS, maxDelayMs: MAX_OTLP_RETRY_DELAY_MS },
    );
    const started = Date.now();
    const pending = lifecycle.exportBatch([entry()]);
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    lifecycle.close();
    await expect(pending).resolves.toMatchObject({ status: 'failed', spanCount: 1 });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('validates exporter, options, bounds, and sleep at composition time', () => {
    const exporter = createAsyncOtlpExporter(async (): Promise<unknown> => true);
    for (const bad of [null, undefined, 'export', 42]) {
      expect(() => createOtlpExporterLifecycle(bad as never)).toThrow(TypeError);
    }
    expect(() => createOtlpExporterLifecycle(exporter, null as never)).toThrow(TypeError);
    expect(() => createOtlpExporterLifecycle(exporter, [] as never)).toThrow(TypeError);
    for (const maxAttempts of [0, -1, 1.5, 1e21, MAX_OTLP_RETRY_ATTEMPTS + 1]) {
      expect(() => createOtlpExporterLifecycle(exporter, { maxAttempts })).toThrow(RangeError);
    }
    for (const baseDelayMs of [0, -1, 1.5, 1e21, MAX_OTLP_RETRY_DELAY_MS + 1]) {
      expect(() => createOtlpExporterLifecycle(exporter, { baseDelayMs })).toThrow(RangeError);
    }
    expect(() => createOtlpExporterLifecycle(exporter, { baseDelayMs: 100, maxDelayMs: 99 })).toThrow(RangeError);
    expect(() => createOtlpExporterLifecycle(exporter, {
      baseDelayMs: 100,
      maxDelayMs: MAX_OTLP_RETRY_DELAY_MS + 1,
    })).toThrow(RangeError);
    expect(() => createOtlpExporterLifecycle(exporter, { sleep: 'sleep' as never })).toThrow(TypeError);
  });
});

describe('bounded local trace projection (#136 phase 7)', () => {
  it('records sanitized bounded entries and serves defensive snapshots', () => {
    const projection = createTraceProjection({
      buffer: { capacity: 2 },
      exporter: createAsyncOtlpExporter(async (): Promise<unknown> => true),
    });
    projection.record(entry({ attributes: { label: 'one', token: 'secret', prompt: 'raw' } }));
    projection.record(entry({
      context: { traceId: TRACE_ID, spanId: 'c'.repeat(16) },
      timestampMs: 2000,
      attributes: { label: 'two' },
    }));
    projection.record(entry({
      context: { traceId: TRACE_ID, spanId: 'd'.repeat(16) },
      timestampMs: 3000,
      attributes: { label: 'three' },
    }));
    expect(projection.size).toBe(2);
    expect(projection.droppedCount).toBe(1);
    const snapshot = projection.snapshot();
    expect(snapshot.map((item) => item.attributes?.label)).toEqual(['two', 'three']);
    expect(snapshot[0]!.attributes).toEqual({ label: 'two' });
    expect(projection.byTraceId(TRACE_ID)).toHaveLength(2);
    expect(projection.byTraceId('f'.repeat(32))).toEqual([]);
  });

  it('prunes retained entries by maxAge and reports expired count', () => {
    const projection = createTraceProjection({
      buffer: { capacity: 3, maxAgeMs: 1000 },
      exporter: createAsyncOtlpExporter(async (): Promise<unknown> => true),
    });
    projection.record(entry({ timestampMs: 1000, attributes: { label: 'old' } }));
    projection.record(entry({ timestampMs: 2000, attributes: { label: 'fresh' } }));
    expect(projection.prune(2500)).toBe(1);
    expect(projection.expiredCount).toBe(1);
    expect(projection.snapshot().map((item) => item.attributes?.label)).toEqual(['fresh']);
  });

  it('flushes buffer snapshots on demand and preserves local entries', async () => {
    const { transport, calls } = recorder(true);
    const projection = createTraceProjection({
      buffer: { capacity: 5 },
      exporter: createAsyncOtlpExporter(transport),
    });
    projection.record(entry());
    projection.record(entry({
      context: { traceId: TRACE_ID, spanId: 'c'.repeat(16) },
      timestampMs: 2000,
    }));
    await expect(projection.flush({ maxSpans: 1 })).resolves.toEqual({
      status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 1,
    });
    expect(projection.size).toBe(2);
    await expect(projection.flush()).resolves.toEqual({
      status: 'delivered', spanCount: 2, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(2);
  });

  it('applies bounded retry and close aborts pending backoff and later flushes', async () => {
    let calls = 0;
    let markSleeping: (() => void) | undefined;
    const sleeping = new Promise<void>((resolve) => { markSleeping = resolve; });
    const projection = createTraceProjection({
      buffer: { capacity: 2 },
      exporter: createAsyncOtlpExporter(async (): Promise<unknown> => {
        calls += 1;
        return false;
      }),
      retry: {
        maxAttempts: 5,
        baseDelayMs: 100,
        sleep: (_delayMs: number, signal: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
          signal.addEventListener('abort', (): void => resolve(), { once: true });
          markSleeping?.();
        }),
      },
    });
    projection.record(entry());
    const pending = projection.flush();
    await sleeping;
    projection.close();
    projection.close();
    expect(projection.closed).toBe(true);
    await expect(pending).resolves.toEqual({
      status: 'failed', spanCount: 1, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(1);
    await expect(projection.flush()).resolves.toEqual({
      status: 'failed', spanCount: 0, skippedCount: 0, truncatedCount: 0,
    });
    expect(calls).toBe(1);
    expect(projection.snapshot()).toHaveLength(1);
  });

  it('validates projection options, buffer bounds, exporter, and retry options', () => {
    const exporter = createAsyncOtlpExporter(async (): Promise<unknown> => true);
    for (const bad of [null, undefined, [], 'projection']) {
      expect(() => createTraceProjection(bad as never)).toThrow(TypeError);
    }
    expect(() => createTraceProjection({ buffer: null as never, exporter })).toThrow(TypeError);
    expect(() => createTraceProjection({ buffer: [] as never, exporter })).toThrow(TypeError);
    expect(() => createTraceProjection({ buffer: { capacity: 0 }, exporter })).toThrow(RangeError);
    expect(() => createTraceProjection({ buffer: { capacity: 1 }, exporter: null as never })).toThrow(TypeError);
    expect(() => createTraceProjection({
      buffer: { capacity: 1 },
      exporter,
      retry: null as never,
    })).toThrow(TypeError);
  });
});
