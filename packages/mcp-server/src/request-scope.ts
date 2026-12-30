import { createHash, randomUUID } from 'node:crypto';
import type { FileActor } from '@unified-mpc/application';
import { CAPABILITY_TASK_OWNER_METADATA_KEY } from '@unified-mpc/capabilities';
import { containsControlCharacters, containsUnpairedSurrogate, MAX_TRACE_CONTEXT_FIELD_LENGTH, normalizePercentEncodedKey, parseTraceparent, truncateTraceString } from '@unified-mpc/domain';

export type McpTransportKind = 'http' | 'stdio';

export interface McpRequestScope {
  readonly sessionId: string;
  readonly transport: McpTransportKind;
  readonly protocolSessionId?: string;
  readonly workspaceId?: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly traceParent?: string;
  readonly traceState?: string;
  readonly baggage?: string;
}

export interface HttpRequestScopeOptions {
  readonly request?: Request;
  readonly fallbackSessionId: string;
}

/** One synthetic identity for one STDIO serving lifetime. */
export function createStdioRequestScope(sessionId = randomUUID()): McpRequestScope {
  return { sessionId: normalizeInternalSessionId(sessionId), transport: 'stdio' };
}

/**
 * HTTP prefers an MCP protocol session when the transport exposes one. Modern
 * stateless requests intentionally fall back to one endpoint-scoped identity;
 * no ChatGPT conversation identifier is guessed or invented from client data.
 */
export function createHttpRequestScope(options: HttpRequestScopeOptions): McpRequestScope {
  const protocolSessionId = boundedHeader(options.request?.headers.get('mcp-session-id'), 256);
  const rawTraceParent = options.request?.headers.get('traceparent');
  const traceParent = boundedTraceparentField(rawTraceParent);
  const parsedTraceParent = traceParent === undefined ? undefined : parseTraceparent(traceParent);
  const traceId = parsedTraceParent?.traceId;
  const malformedTraceParent = (typeof rawTraceParent === 'string' && rawTraceParent.trim().length > 0 && traceParent === undefined)
    || (traceParent !== undefined && parsedTraceParent === undefined);
  const traceState = malformedTraceParent ? undefined : boundedHeader(options.request?.headers.get('tracestate'), 512);
  const baggage = malformedTraceParent ? undefined : boundedBaggageHeader(options.request?.headers.get('baggage'));
  return {
    sessionId: protocolSessionId === undefined
      ? normalizeInternalSessionId(options.fallbackSessionId)
      : `http-${fingerprint(protocolSessionId)}`,
    transport: 'http',
    ...(protocolSessionId === undefined ? {} : { protocolSessionId }),
    ...(traceId === undefined ? {} : { traceId }),
    ...(traceParent === undefined ? {} : { traceParent }),
    ...(traceState === undefined ? {} : { traceState }),
    ...(baggage === undefined ? {} : { baggage }),
  };
}

export function createProtocolHttpRequestScope(protocolSessionId: string): McpRequestScope {
  const bounded = boundedHeader(protocolSessionId, 256);
  if (bounded === undefined) throw new Error('Protocol session ID is invalid');
  return { sessionId: `http-${fingerprint(bounded)}`, transport: 'http', protocolSessionId: bounded };
}

/** Keep the transport client identity stable while making ownership session-specific. */
export function actorForRequestScope(actor: FileActor, scope: McpRequestScope | undefined): FileActor {
  if (scope === undefined) return actor;
  return { ...actor, sessionId: scope.sessionId };
}


export function withCapabilityOwnerMetadata(input: unknown, actor: FileActor): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const request = input as Record<string, unknown>;
  const existingMetadata = typeof request.metadata === 'object' && request.metadata !== null && !Array.isArray(request.metadata)
    ? request.metadata as Record<string, unknown>
    : {};
  const workspaceId = typeof request.workspaceId === 'string' && request.workspaceId.trim().length > 0 ? request.workspaceId.trim() : undefined;
  return {
    ...request,
    metadata: {
      ...existingMetadata,
      [CAPABILITY_TASK_OWNER_METADATA_KEY]: {
        clientId: actor.clientId,
        sessionId: actor.sessionId?.trim() || actor.clientId,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      },
    },
  };
}

function normalizeInternalSessionId(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0
    && trimmed.length <= 128
    && !containsControlCharacters(trimmed)
    && !containsUnpairedSurrogate(trimmed)
    ? trimmed
    : `session-${fingerprint(trimmed || randomUUID())}`;
}

function boundedHeader(value: string | null | undefined, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsControlCharacters(trimmed) || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, maxLength).trim();
}

// Oversized traceparent headers or metadata are dropped instead of truncated;
// small malformed values stay raw so diagnostic scope keeps the caller's value.
export function boundedTraceparentField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0
    || trimmed.length > MAX_TRACE_CONTEXT_FIELD_LENGTH
    || containsControlCharacters(trimmed)
    || containsUnpairedSurrogate(trimmed)) return undefined;
  return trimmed;
}

export function boundedBaggageHeader(value: string | null | undefined): string | undefined {
  const bounded = boundedHeader(value, 2048);
  if (bounded === undefined) return undefined;
  const members = bounded.split(',').slice(0, 32).map((member) => {
    const [rawKey, ...rest] = member.trim().split('=');
    if (rawKey === undefined || rest.length === 0) return undefined;
    const key = rawKey.trim();
    if (key.length === 0) return undefined;
    if (isSensitiveKey(key)) return `${key}=[redacted]`;
    const rawValue = rest.join('=').trim();
    return `${key}=${redactSensitiveText(rawValue)}`;
  }).filter((member): member is string => member !== undefined).join(',');
  if (members.length === 0) return undefined;
  const rawTruncated = truncateTraceString(members, 1024);
  const truncated = rawTruncated.trim();
  if (rawTruncated.length === members.length) return truncated;
  if (members[rawTruncated.length] === ',') return truncated;
  const lastComma = truncated.lastIndexOf(',');
  if (lastComma >= 0) {
    // Drop a partial trailing member created by truncation (including a trailing comma).
    const complete = truncated.slice(0, lastComma);
    return complete.length === 0 ? undefined : complete;
  }
  // A single member may be truncated in place as long as key=value survives.
  return truncated.includes('=') ? truncated : undefined;
}

export function redactSensitiveText(value: string): string {
  const normalized = value.normalize('NFKC');
  const redacted = redactPercentEncodedKeyValues(normalized)
    .replace(/(["']?(?:authorization|cookie)["']?)\s*[:=]\s*[^\r\n]*/gi, '$1=[redacted]')
    .replace(/(^|[\s"',;[\]])(--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|passphrase|passcode|api[._-]?key|access[._-]?key|private[._-]?key|authorization|cookie|oauth(?:[._ -][A-Za-z0-9_-]*)?|authz(?:[._ -][A-Za-z0-9_-]*)?|auth(?:[._ -]?(?:key|header)|(?![a-z]))|credential|bearer|jwt)[A-Za-z0-9_-]*)((?:[ \t]+|[ \t]*[:=][ \t]*))[^\r\n]*/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])((?:-u|-U|--user|--proxy-user))((?:[ \t]+|[ \t]*[:=][ \t]*))[^\r\n]*/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])(-u|-U)(?=[^\s"',;[\]]+)(?=[^\s"',;[\]]*:)[^\r\n]+/gi, '$1$2[redacted]')
    .replace(/\b(bearer)[ \t]+(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\r\n]+)/gi, '$1 [redacted]')
    .replace(/(["']?(?:(?:token|secret[._ /-]?key|secret|password|passwd|passphrase|passcode|pass[._ /-]?(?:word|phrase|code|wd)|api[._ /-]?key|access[._ /-]?key|private[._ /-]?key|auth[._ /-]?key|auth[._ /-]?header|authorization|credential|cookie|bearer|jwt|oauth(?:[._ /-][A-Za-z0-9_-]*)?|authz(?:[._ /-][A-Za-z0-9_-]*)?|auth(?![a-z]))[A-Za-z0-9_-]*)["']?\s*(?:[:=]|%(?:25)*(?:3[aAdD])(?!["']?\s*[:=]))\s*)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\r\n]+))/gi, (_whole, prefix: string, doubleQuoted: string | undefined) => {
      if (doubleQuoted !== undefined) return `${prefix}"[redacted]"`;
      return `${prefix}[redacted]`;
    });
  return redacted === normalized ? value : redacted;
}

function redactPercentEncodedKeyValues(value: string): string {
  let result = '';
  let cursor = 0;
  let changed = false;
  for (const match of value.matchAll(/[A-Za-z0-9%._+/ -]+/g)) {
    const key = match[0];
    const keyStart = match.index;
    const keyEnd = keyStart + key.length;
    if (keyStart < cursor || !/%[0-9a-f]{2}/i.test(key)) continue;
    const openingChar = keyStart > 0 ? value[keyStart - 1] : undefined;
    const openingQuote = openingChar === '"' || openingChar === "'" ? openingChar : '';
    const valueStart = inlineCredentialValueStart(value, key, keyStart, keyEnd, openingQuote);
    if (valueStart === undefined) continue;
    let valueEnd: number;
    let replacement: string;
    if (value[valueStart] === '"' || value[valueStart] === "'") {
      const quote = value[valueStart];
      let closing: number;
      if (quote === '"') {
        closing = valueStart + 1;
        while (closing < value.length && value[closing] !== '"') {
          closing += value[closing] === '\\' ? 2 : 1;
        }
        if (closing >= value.length) closing = -1;
      } else {
        closing = value.indexOf("'", valueStart + 1);
      }
      if (closing !== -1) {
        valueEnd = closing + 1;
        replacement = quote === '"' ? '"[redacted]"' : '[redacted]';
      } else {
        let index = valueStart;
        while (index < value.length && value[index] !== '\r' && value[index] !== '\n') index += 1;
        valueEnd = index;
        replacement = '[redacted]';
      }
    } else if (value[valueStart] === '\r' || value[valueStart] === '\n') {
      continue;
    } else {
      let index = valueStart;
      while (index < value.length && value[index] !== '\r' && value[index] !== '\n') index += 1;
      valueEnd = index;
      replacement = '[redacted]';
    }
    result += value.slice(cursor, valueStart) + replacement;
    cursor = valueEnd;
    changed = true;
  }
  return changed ? result + value.slice(cursor) : value;
}

function inlineCredentialValueStart(
  value: string,
  key: string,
  keyStart: number,
  keyEnd: number,
  openingQuote: string,
): number | undefined {
  let segmentStart = 0;
  for (const separator of key.matchAll(/%(?:25)*(?:3[aAdD])/gi)) {
    const segment = key.slice(segmentStart, separator.index);
    segmentStart = separator.index + separator[0].length;
    if (segment.length === 0 || !isSensitiveKey(segment)) continue;
    const afterSeparator = skipInlineWhitespace(value, keyStart + segmentStart);
    if (openingQuote !== '' && value[afterSeparator] === openingQuote) {
      const separatorCursor = skipInlineWhitespace(value, afterSeparator + 1);
      if (value[separatorCursor] !== ':' && value[separatorCursor] !== '=') continue;
      const valueStart = skipInlineWhitespace(value, separatorCursor + 1);
      return valueStart < value.length ? valueStart : undefined;
    }
    return afterSeparator < value.length ? afterSeparator : undefined;
  }
  if (!isSensitiveKey(key)) return undefined;
  let afterKey = keyEnd;
  if (openingQuote !== '' && value[afterKey] === openingQuote) afterKey += 1;
  const separatorCursor = skipInlineWhitespace(value, afterKey);
  if (value[separatorCursor] !== ':' && value[separatorCursor] !== '=') return undefined;
  const valueStart = skipInlineWhitespace(value, separatorCursor + 1);
  return valueStart < value.length ? valueStart : undefined;
}

function skipInlineWhitespace(value: string, index: number): number {
  while (index < value.length && /\s/.test(value[index]!)) index += 1;
  return index;
}

export function isSensitiveKey(key: string): boolean {
  const normalized = normalizePercentEncodedKey(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return /(secret|token|password|passwd|passphrase|passcode|authorization|cookie|bearer|jwt|auth(?![a-z])|authz|authkey|authheader|oauth|apikey|accesskey|credential|privatekey)/.test(normalized);
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
