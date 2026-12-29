import { describe, expect, it } from 'vitest';
import type { TraceBufferEntry } from './trace-buffer.js';
import { formatOtlpBatch, type OtlpBatchPayload } from './trace-otlp-batch.js';
import {
  createAsyncOtlpExporter,
} from './trace-otlp-exporter-seam.js';
import {
  createOtlpHttpExporter,
  createOtlpHttpTransport,
  MAX_OTLP_HTTP_ENDPOINT_LENGTH,
  MAX_OTLP_HTTP_HEADER_NAME_LENGTH,
  MAX_OTLP_HTTP_HEADER_VALUE_LENGTH,
  type OtlpFetchFn,
  type OtlpFetchInit,
  type OtlpHttpResponseLike,
} from './trace-otlp-http-transport.js';

const TRACE_ID = 'a'.repeat(32);
const SPAN_ID = 'b'.repeat(16);
const ENDPOINT = 'http://collector.test:4318/v1/traces';

function entry(overrides: Partial<TraceBufferEntry> = {}): TraceBufferEntry {
  return {
    context: { traceId: TRACE_ID, spanId: SPAN_ID },
    timestampMs: 1_700_000_000_000,
    attributes: { label: 'x' },
    ...overrides,
  };
}

function payload(): OtlpBatchPayload {
  return formatOtlpBatch([entry()]).payload;
}

interface CapturedCall {
  readonly url: string;
  readonly init: OtlpFetchInit;
}

function stubFetch(
  respond: (init: OtlpFetchInit) => Promise<OtlpHttpResponseLike>,
): { readonly fetchFn: OtlpFetchFn; readonly calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn: OtlpFetchFn = async (url: string, init: OtlpFetchInit): Promise<OtlpHttpResponseLike> => {
    calls.push({ url, init });
    return respond(init);
  };
  return { fetchFn, calls };
}

describe('OTLP HTTP transport (#136 phase 5)', () => {
  it('posts the batch as JSON to the endpoint and returns true only on 2xx', async (): Promise<void> => {
    const { fetchFn, calls } = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: true, status: 202 }));
    const transport = createOtlpHttpTransport(ENDPOINT, { fetchFn });
    await expect(transport(payload())).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ENDPOINT);
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(calls[0]!.init.body) as OtlpBatchPayload;
    expect(body.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses non-record attributes instead of exporting coerced index keys', () => {
    for (const bad of [[], ['x'], 'raw', 42, null]) {
      expect(() => formatOtlpBatch([entry({ attributes: bad as never })])).toThrow(TypeError);
    }
  });

  it('validates timestamp range and attributes for skipped and truncated entries', () => {
    expect(() => formatOtlpBatch([entry(), entry({ timestampMs: 1e16 })], { maxSpans: 1 }))
      .toThrow(RangeError);
    expect(() => formatOtlpBatch([entry(), entry({ attributes: [] as never })], { maxSpans: 1 }))
      .toThrow(TypeError);
    expect(() => formatOtlpBatch([
      { context: { traceId: TRACE_ID }, timestampMs: 1e16, attributes: {} },
    ])).toThrow(RangeError);
    expect(() => formatOtlpBatch([
      { context: { traceId: TRACE_ID }, timestampMs: 0, attributes: [] as never },
    ])).toThrow(TypeError);
  });

  it('drops Unicode compatibility forms of the reserved unified.* identity namespace', () => {
    const result = formatOtlpBatch([{
      context: { traceId: TRACE_ID, spanId: SPAN_ID, workspaceId: 'real-ws' },
      timestampMs: 0,
      attributes: {
        'ｕｎｉｆｉｅｄ.workspace_id': 'spoofed',
        'unified．goal_id': 'spoofed-goal',
        keep: 'yes',
      },
    }]);
    expect(result.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes).toEqual([
      { key: 'keep', value: { stringValue: 'yes' } },
      { key: 'unified.workspace_id', value: { stringValue: 'real-ws' } },
    ]);
  });

  it('reports false without calling fetch when the payload has no JSON representation', async (): Promise<void> => {
    const { fetchFn, calls } = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: true, status: 200 }));
    const transport = createOtlpHttpTransport(ENDPOINT, { fetchFn });
    await expect(transport(undefined as never)).resolves.toBe(false);
    await expect(transport((() => {}) as never)).resolves.toBe(false);
    await expect(transport({ toJSON: () => undefined } as never)).resolves.toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('returns false on non-2xx, fetch throw, and timeout-abort — never throws', async (): Promise<void> => {
    const serverError = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: false, status: 500 }));
    await expect(createOtlpHttpTransport(ENDPOINT, { fetchFn: serverError.fetchFn })(payload())).resolves.toBe(false);

    const throwing = stubFetch(async (): Promise<OtlpHttpResponseLike> => {
      throw new Error('connect ECONNREFUSED http://user:pass@collector.test token=secret');
    });
    await expect(createOtlpHttpTransport(ENDPOINT, { fetchFn: throwing.fetchFn })(payload())).resolves.toBe(false);

    for (const badResponse of [null, 'ok', 42]) {
      const malformed = stubFetch(async (): Promise<OtlpHttpResponseLike> => badResponse as never);
      await expect(createOtlpHttpTransport(ENDPOINT, { fetchFn: malformed.fetchFn })(payload())).resolves.toBe(false);
    }

    const hanging = stubFetch((init: OtlpFetchInit): Promise<OtlpHttpResponseLike> => new Promise<OtlpHttpResponseLike>(
      (_resolve: (value: OtlpHttpResponseLike) => void, reject: (reason: unknown) => void): void => {
        init.signal.addEventListener('abort', (): void => reject(new Error('aborted')));
      },
    ));
    const started = Date.now();
    await expect(
      createOtlpHttpTransport(ENDPOINT, { fetchFn: hanging.fetchFn, timeoutMs: 10 })(payload()),
    ).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);

    const ignoresSignal = stubFetch((): Promise<OtlpHttpResponseLike> => new Promise<OtlpHttpResponseLike>(() => {}));
    await expect(
      createOtlpHttpTransport(ENDPOINT, { fetchFn: ignoresSignal.fetchFn, timeoutMs: 10 })(payload()),
    ).resolves.toBe(false);
    expect(ignoresSignal.calls[0]!.init.signal.aborted).toBe(true);
  });

  it('requires a consistent 2xx status from response-like objects', async (): Promise<void> => {
    for (const badResponse of [
      { ok: true, status: 199 },
      { ok: true, status: 300 },
      { ok: true, status: 500 },
      { ok: true, status: Number.NaN },
      { ok: true, status: 200.5 },
      { ok: true, status: '200' },
      { ok: false, status: 200 },
    ]) {
      const { fetchFn } = stubFetch(async (): Promise<OtlpHttpResponseLike> => badResponse as never);
      await expect(createOtlpHttpTransport(ENDPOINT, { fetchFn })(payload())).resolves.toBe(false);
    }
  });

  it('sends caller headers but refuses a caller Content-Type override', async (): Promise<void> => {
    const { fetchFn, calls } = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: true, status: 200 }));
    const transport = createOtlpHttpTransport(ENDPOINT, {
      fetchFn,
      headers: { 'X-Unified-Exporter': 'test' },
    });
    await expect(transport(payload())).resolves.toBe(true);
    expect(calls[0]!.init.headers['X-Unified-Exporter']).toBe('test');
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'content-type': 'text/plain' } }))
      .toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { ' Content-Type ': 'text/plain' } }))
      .toThrow(TypeError);
  });

  it('preserves prototype-named headers as own fields without prototype pollution', async (): Promise<void> => {
    const { fetchFn, calls } = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: true, status: 200 }));
    const transport = createOtlpHttpTransport(ENDPOINT, {
      fetchFn,
      headers: { ['__proto__']: 'preserved', 'X-Unified-Exporter': 'test' },
    });
    await expect(transport(payload())).resolves.toBe(true);
    const sent = calls[0]!.init.headers;
    expect(Object.hasOwn(sent, '__proto__')).toBe(true);
    expect(sent['__proto__']).toBe('preserved');
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).preserved).toBeUndefined();
  });

  it('refuses malformed endpoint, timeout, headers, and fetchFn at composition time', () => {
    for (const bad of [
      '',
      'not a url',
      'ftp://collector.test/v1/traces',
      'http://user:pass@collector.test/v1/traces',
      'http://collector.test/v1/\ttraces',
      'http://collector.test/v1/traces\n',
      'http://collector.test/v1/\u0000traces',
      'http://collector.test/v1/\u0085traces',
      'http://collector.test/v1/\ud800traces',
      'http://collector.test/v1/\udc00traces',
    ]) {
      expect(() => createOtlpHttpTransport(bad)).toThrow(TypeError);
    }
    expect(() => createOtlpHttpTransport(42 as never)).toThrow(TypeError);
    for (const timeoutMs of [0, -1, 1.5, 1e21, Number.NaN]) {
      expect(() => createOtlpHttpTransport(ENDPOINT, { timeoutMs })).toThrow(RangeError);
    }
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\r\nInjected: 1' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\u0000b' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\tb' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\u0085b' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\ud800b' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad': 'a\udc00b' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Pair': 'a\u{1f600}b' } })).not.toThrow();
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad\nName': 'v' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Bad\u009bName': 'v' } })).toThrow(TypeError);
    for (const badName of ['Bad Header', 'Bad:Header', 'Bad(Header)', 'Bad/Header', 'Bad@Header', 'Bad,Header']) {
      expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { [badName]: 'v' } })).toThrow(TypeError);
    }
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { '': 'v' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X_Unified-Exporter.1': 'ok' } })).not.toThrow();
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: [] as never })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Num': 7 as never } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { fetchFn: 'fetch' as never })).toThrow(TypeError);
  });

  it('bounds endpoint and header lengths at composition time', () => {
    const endpointPrefix = 'http://collector.test/';
    const maxEndpoint = `${endpointPrefix}${'a'.repeat(MAX_OTLP_HTTP_ENDPOINT_LENGTH - endpointPrefix.length)}`;
    const maxHeaderName = `X-${'a'.repeat(MAX_OTLP_HTTP_HEADER_NAME_LENGTH - 2)}`;
    const maxHeaderValue = 'v'.repeat(MAX_OTLP_HTTP_HEADER_VALUE_LENGTH);
    expect(maxEndpoint).toHaveLength(MAX_OTLP_HTTP_ENDPOINT_LENGTH);
    expect(maxHeaderName).toHaveLength(MAX_OTLP_HTTP_HEADER_NAME_LENGTH);
    expect(() => createOtlpHttpTransport(maxEndpoint)).not.toThrow();
    expect(() => createOtlpHttpTransport(`${maxEndpoint}a`)).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { [maxHeaderName]: maxHeaderValue } })).not.toThrow();
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { [`${maxHeaderName}a`]: 'v' } })).toThrow(TypeError);
    expect(() => createOtlpHttpTransport(ENDPOINT, { headers: { 'X-Long': `${maxHeaderValue}v` } })).toThrow(TypeError);
  });

  it('composes with the async exporter: delivered, empty-without-call, failed-without-error-text', async (): Promise<void> => {
    const { fetchFn, calls } = stubFetch(async (): Promise<OtlpHttpResponseLike> => ({ ok: true, status: 200 }));
    const exportBatch = createOtlpHttpExporter(ENDPOINT, { fetchFn });
    await expect(exportBatch([entry()])).resolves.toEqual({
      status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 0,
    });

    const spanless: TraceBufferEntry = { context: { traceId: TRACE_ID }, timestampMs: 1000 };
    await expect(exportBatch([spanless])).resolves.toEqual({
      status: 'empty', spanCount: 0, skippedCount: 1, truncatedCount: 0,
    });
    expect(calls).toHaveLength(1);

    const failing = stubFetch(async (): Promise<OtlpHttpResponseLike> => {
      throw new Error('collector down token=secret');
    });
    const failed = await createOtlpHttpExporter(ENDPOINT, { fetchFn: failing.fetchFn })([entry()]);
    expect(failed).toEqual({ status: 'failed', spanCount: 1, skippedCount: 0, truncatedCount: 0 });
    expect(Object.keys(failed).sort()).toEqual(['skippedCount', 'spanCount', 'status', 'truncatedCount']);
  });
});

describe('async OTLP exporter seam (#136 phase 5)', () => {
  it('awaits the transport and counts only an exact true as delivered', async (): Promise<void> => {
    const ok = createAsyncOtlpExporter(async (): Promise<unknown> => true);
    await expect(ok([entry()])).resolves.toEqual({
      status: 'delivered', spanCount: 1, skippedCount: 0, truncatedCount: 0,
    });
    for (const answer of [false, undefined, 'ok', 1, { ok: true }]) {
      const exporter = createAsyncOtlpExporter(async (): Promise<unknown> => answer);
      await expect(exporter([entry()])).resolves.toMatchObject({ status: 'failed' });
    }
    const rejecting = createAsyncOtlpExporter(async (): Promise<unknown> => {
      throw new Error('down token=secret');
    });
    await expect(rejecting([entry()])).resolves.toMatchObject({ status: 'failed', spanCount: 1 });
  });

  it('never calls the transport for empty or malformed batches and refuses non-function transports', async (): Promise<void> => {
    let calls = 0;
    const exporter = createAsyncOtlpExporter(async (): Promise<unknown> => {
      calls += 1;
      return true;
    });
    await expect(exporter([])).resolves.toMatchObject({ status: 'empty' });
    await expect(exporter(null as never)).resolves.toMatchObject({ status: 'failed', spanCount: 0 });
    await expect(exporter([entry()], { maxSpans: 0 })).resolves.toMatchObject({ status: 'failed', spanCount: 0 });
    expect(calls).toBe(0);
    for (const bad of [null, undefined, 'send', 42]) {
      expect(() => createAsyncOtlpExporter(bad as never)).toThrow(TypeError);
    }
  });
});
