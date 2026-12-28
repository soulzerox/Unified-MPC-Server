import { createHash, randomUUID } from 'node:crypto';
import type { FileActor } from '@unified-mpc/application';
import { CAPABILITY_TASK_OWNER_METADATA_KEY } from '@unified-mpc/capabilities';
import { containsControlCharacters, containsUnpairedSurrogate, MAX_TRACE_CONTEXT_FIELD_LENGTH, parseTraceparent, truncateTraceString } from '@unified-mpc/domain';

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
  const protocolSessionId = boundedProtocolSessionId(options.request?.headers.get('mcp-session-id'));
  const traceParent = boundedTraceparentField(options.request?.headers.get('traceparent'));
  const traceId = traceParent === undefined ? undefined : parseTraceparent(traceParent)?.traceId;
  const traceState = boundedHeader(options.request?.headers.get('tracestate'), 512);
  const baggage = boundedBaggageHeader(options.request?.headers.get('baggage'));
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
  const bounded = boundedProtocolSessionId(protocolSessionId);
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

function boundedProtocolSessionId(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsControlCharacters(trimmed) || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, 256);
}

function boundedHeader(value: string | null | undefined, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsControlCharacters(trimmed) || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, maxLength);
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
  return members.length === 0 ? undefined : truncateTraceString(members, 1024);
}

export function redactSensitiveText(value: string): string {
  const normalized = value.normalize('NFKC');
  const redacted = normalized
    .replace(
      /(^|[\s"',;[\]=])(["']?)([A-Za-z0-9%._+-]*%[0-9a-f]{2}[A-Za-z0-9%._+-]*)\2(\s*[:=]\s*)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\r\n]+))/gi,
      (whole, lead: string, quote: string, key: string, separator: string, doubleQuoted: string | undefined) => {
        if (!isSensitiveKey(key)) return whole;
        return `${lead}${quote}${key}${quote}${separator}${doubleQuoted === undefined ? '[redacted]' : '"[redacted]"'}`;
      },
    )
    .replace(/(["']?(?:authorization|cookie)["']?)\s*[:=]\s*[^\r\n]*/gi, '$1=[redacted]')
    .replace(/(^|[\s"',;[\]])(--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|passphrase|passcode|api[._-]?key|access[._-]?key|private[._-]?key|authorization|cookie|oauth(?:[._ -][A-Za-z0-9_-]*)?|authz(?:[._ -][A-Za-z0-9_-]*)?|auth(?:[._ -]?(?:key|header)|(?![a-z]))|credential|bearer|jwt)[A-Za-z0-9_-]*)((?:[ \t]+|[ \t]*[:=][ \t]*))[^\r\n]*/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])((?:-u|-U|--user|--proxy-user))((?:[ \t]+|[ \t]*[:=][ \t]*))[^\r\n]*/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])(-u|-U)(?=[^\s"',;[\]]+)(?=[^\s"',;[\]]*:)[^\r\n]+/gi, '$1$2[redacted]')
    .replace(/\b(bearer)[ \t]+(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\r\n]+)/gi, '$1 [redacted]')
    .replace(/(["']?(?:(?:token|secret[._ -]?key|secret|password|passwd|passphrase|passcode|pass[._ -]?(?:word|phrase|code|wd)|api[._ -]?key|access[._ -]?key|private[._ -]?key|auth[._ -]?key|auth[._ -]?header|authorization|credential|cookie|bearer|jwt|oauth(?:[._ -][A-Za-z0-9_-]*)?|authz(?:[._ -][A-Za-z0-9_-]*)?|auth(?![a-z]))[A-Za-z0-9_-]*)["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\r\n]+))/gi, (_whole, prefix: string, doubleQuoted: string | undefined) => {
      if (doubleQuoted !== undefined) return `${prefix}"[redacted]"`;
      return `${prefix}[redacted]`;
    });
  return redacted === normalized ? value : redacted;
}

export function isSensitiveKey(key: string): boolean {
  const normalized = decodePercentEncodedKey(key.normalize('NFKC'))
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return /(secret|token|password|passwd|passphrase|passcode|authorization|cookie|bearer|jwt|auth(?![a-z])|authz|authkey|authheader|oauth|apikey|accesskey|credential|privatekey)/.test(normalized);
}

// Decode only valid escape runs; malformed sequences stay literal and never throw.
function decodePercentEncodedKey(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  });
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
