import type { OtlpBatchPayload } from './trace-otlp-batch.js';
import { containsControlCharacters, containsUnpairedSurrogate } from './trace-context.js';
import {
  createAsyncOtlpExporter,
  type OtlpAsyncExportFn,
} from './trace-otlp-exporter-seam.js';

/**
 * Real OTLP/HTTP transport (#136 phase 5): POSTs one formatted batch
 * as OTLP/JSON to a caller-configured collector endpoint, on demand.
 *
 * Honest boundaries, mirroring the seam discipline:
 * - native `fetch` only (stdlib, no new dependency); the fetch fn is
 *   injectable for tests/hosts with their own HTTP stack;
 * - only an `ok` (2xx) response counts as delivered; non-2xx,
 *   transport throws, timeout aborts, unserializable payloads, and a
 *   missing global fetch all report `false` — this fn never throws
 *   and never leaks error text (which may embed endpoint/credentials);
 * - the endpoint must be http(s) with no embedded credentials and no
 *   control characters or unpaired UTF-16 surrogates, and is bounded at
 *   `MAX_OTLP_HTTP_ENDPOINT_LENGTH` (credentials belong in caller headers,
 *   never in a URL we log or echo; URL parsing would otherwise silently
 *   strip tabs/newlines or replace lone surrogates); timeout is a safe
 *   integer in [1, 60000] ms, default 5000;
 * - caller headers must be a plain string map with bounded HTTP token names
 *   (RFC 9110 field-name) and bounded values with no control characters or
 *   unpaired UTF-16 surrogates, and a caller `Content-Type` (any case) is
 *   refused so the JSON content type cannot be silently overridden;
 * - composition-time misconfiguration throws immediately (fail fast
 *   at wiring time, fail closed at export time).
 *
 * ponytail: no retry/backoff/queue and no gRPC — a lost batch is
 * reported `failed` and dropped. Add retry only when a collector
 * SLO actually requires at-least-once delivery.
 */

export const DEFAULT_OTLP_HTTP_TIMEOUT_MS = 5_000;
export const MAX_OTLP_HTTP_TIMEOUT_MS = 60_000;
export const MAX_OTLP_HTTP_ENDPOINT_LENGTH = 2_048;
export const MAX_OTLP_HTTP_HEADER_NAME_LENGTH = 256;
export const MAX_OTLP_HTTP_HEADER_VALUE_LENGTH = 4_096;

export interface OtlpFetchInit {
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

export interface OtlpHttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
}

export type OtlpFetchFn = (url: string, init: OtlpFetchInit) => Promise<OtlpHttpResponseLike>;

export interface OtlpHttpTransportOptions {
  readonly fetchFn?: OtlpFetchFn;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export type OtlpHttpTransportFn = (payload: OtlpBatchPayload) => Promise<boolean>;

function validatedEndpoint(endpoint: string): string {
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw new TypeError('OTLP endpoint must be a non-empty string');
  }
  if (endpoint.length > MAX_OTLP_HTTP_ENDPOINT_LENGTH) {
    throw new TypeError(`OTLP endpoint must be at most ${MAX_OTLP_HTTP_ENDPOINT_LENGTH} characters`);
  }
  if (containsControlCharacters(endpoint)) {
    throw new TypeError('OTLP endpoint must not contain control characters');
  }
  if (containsUnpairedSurrogate(endpoint)) {
    throw new TypeError('OTLP endpoint must not contain unpaired UTF-16 surrogates');
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError('OTLP endpoint must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('OTLP endpoint must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new TypeError('OTLP endpoint must not embed credentials; use headers instead');
  }
  const normalized = url.toString();
  if (normalized.length > MAX_OTLP_HTTP_ENDPOINT_LENGTH) {
    throw new TypeError(`OTLP endpoint must be at most ${MAX_OTLP_HTTP_ENDPOINT_LENGTH} characters`);
  }
  return normalized;
}

const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function validatedHeaders(
  headers: OtlpHttpTransportOptions['headers'],
): Readonly<Record<string, string>> {
  if (headers === undefined) return {};
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new TypeError('OTLP headers must be a string record');
  }
  // Null prototype so a caller header literally named `__proto__` becomes an
  // own data property instead of invoking the inherited setter and vanishing.
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(headers)) {
    if (!HTTP_HEADER_NAME_PATTERN.test(key)) {
      throw new TypeError('OTLP header names must be HTTP tokens');
    }
    if (key.length > MAX_OTLP_HTTP_HEADER_NAME_LENGTH) {
      throw new TypeError(`OTLP header names must be at most ${MAX_OTLP_HTTP_HEADER_NAME_LENGTH} characters`);
    }
    if (key.toLowerCase() === 'content-type') {
      throw new TypeError('OTLP Content-Type is fixed to application/json');
    }
    if (typeof value !== 'string' || containsControlCharacters(value)) {
      throw new TypeError('OTLP header values must be strings without control characters');
    }
    if (value.length > MAX_OTLP_HTTP_HEADER_VALUE_LENGTH) {
      throw new TypeError(`OTLP header values must be at most ${MAX_OTLP_HTTP_HEADER_VALUE_LENGTH} characters`);
    }
    if (containsUnpairedSurrogate(value)) {
      throw new TypeError('OTLP header values must not contain unpaired UTF-16 surrogates');
    }
    out[key] = value;
  }
  return out;
}

export function createOtlpHttpTransport(
  endpoint: string,
  options: OtlpHttpTransportOptions = {},
): OtlpHttpTransportFn {
  const url = validatedEndpoint(endpoint);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OTLP_HTTP_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_OTLP_HTTP_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be a safe integer in [1, ${MAX_OTLP_HTTP_TIMEOUT_MS}]`);
  }
  if (options.fetchFn !== undefined && typeof options.fetchFn !== 'function') {
    throw new TypeError('OTLP fetchFn must be a function');
  }
  const headers = validatedHeaders(options.headers);
  const injectedFetch = options.fetchFn;
  return async (payload: OtlpBatchPayload): Promise<boolean> => {
    const fetchFn: OtlpFetchFn | undefined = injectedFetch
      ?? (typeof globalThis.fetch === 'function'
        ? async (u: string, init: OtlpFetchInit): Promise<OtlpHttpResponseLike> => globalThis.fetch(u, init)
        : undefined);
    if (fetchFn === undefined) return false;
    let body: string | undefined;
    try {
      body = JSON.stringify(payload);
    } catch {
      return false;
    }
    if (typeof body !== 'string') return false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout((): void => {
        controller.abort();
        reject(new Error('OTLP HTTP timeout'));
      }, timeoutMs);
    });
    try {
      const request = Promise.resolve().then(() => fetchFn(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      }));
      // Race the deadline so a transport that ignores AbortSignal still
      // cannot hold the export past its configured timeout.
      const response = await Promise.race([request, deadline]);
      return response !== null
        && typeof response === 'object'
        && response.ok === true
        && Number.isSafeInteger(response.status)
        && response.status >= 200
        && response.status < 300;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** One-call composition: HTTP transport behind the async exporter seam. */
export function createOtlpHttpExporter(
  endpoint: string,
  options: OtlpHttpTransportOptions = {},
): OtlpAsyncExportFn {
  return createAsyncOtlpExporter(createOtlpHttpTransport(endpoint, options));
}
