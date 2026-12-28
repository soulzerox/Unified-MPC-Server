export interface McpProcessMemorySnapshot {
  readonly rssBytes: number;
  readonly heapTotalBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
}

export interface McpRuntimeRetentionSnapshot {
  /** null means no process-authoritative owner is exposed for this counter. */
  readonly tasks: number | null;
  readonly checkpoints: number | null;
  readonly hooks: number | null;
  readonly plugins: number | null;
  readonly sessionEntries: number | null;
  readonly worktrees: number | null;
  readonly activityInflight: number | null;
  readonly activityCompletedEntries: number | null;
  readonly activityCompletedEntryLimit: number | null;
  readonly incrementalVerificationEntries: number | null;
  readonly contextLedgerEntries: number | null;
  readonly toolAvailabilitySubscriptions: number | null;
  readonly traceEntries: number | null;
  readonly traceDroppedEntries: number | null;
  readonly traceExpiredEntries: number | null;
}

export type McpRuntimeTraceAttributeValue = string | number | boolean;

export interface McpRuntimeTraceContext {
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly projectId?: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionId?: string;
  readonly executionGeneration?: number;
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly capabilityId?: string;
  readonly workerId?: string;
  readonly sourceSnapshotId?: string;
  readonly evidenceId?: string;
}

export interface McpRuntimeTraceEntry {
  readonly context: McpRuntimeTraceContext;
  readonly timestampMs: number;
  readonly attributes?: Readonly<Record<string, McpRuntimeTraceAttributeValue>>;
}

export interface McpRuntimeDiagnosticsSnapshot {
  readonly source: string;
  readonly processMemory: McpProcessMemorySnapshot;
  readonly runtimeRetention: McpRuntimeRetentionSnapshot;
  /** Bounded, sanitized local trace projection entries (#136); null when no projection owner is exposed. */
  readonly recentTraces?: readonly McpRuntimeTraceEntry[] | null;
}

export const MAX_RUNTIME_DIAGNOSTICS_TRACE_ENTRIES = 50;
const MAX_TRACE_CONTEXT_FIELD_LENGTH = 256;
const MAX_TRACE_ATTRIBUTE_ENTRIES = 32;
const MAX_TRACE_ATTRIBUTE_KEY_LENGTH = 128;
const MAX_TRACE_ATTRIBUTE_VALUE_LENGTH = 256;
const SECRET_TRACE_ATTRIBUTE_KEY_PATTERN = /secret|token|password|passwd|passphrase|passcode|authorization|cookie|bearer|jwt|auth|api[-_]?key|access[-_]?key|credential|private[-_]?key/i;
// Finite metadata keys that legitimately contain `auth`.
const SECRET_TRACE_ATTRIBUTE_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'contextbrokerauthorityactions',
  'harnessauthorized',
  'harnessauthzmode',
]);
// Prototype-polluting keys are rejected after the same normalization as secrets.
const PROTOTYPE_TRACE_ATTRIBUTE_KEY_NAMES: ReadonlySet<string> = new Set([
  'constructor',
  'proto',
  'prototype',
]);
const RAW_CONTENT_TRACE_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  'content', 'text', 'prompt', 'transcript', 'body', 'raw', 'source', 'message', 'output',
]);
const RAW_CONTENT_TRACE_ATTRIBUTE_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'browsercontextbodypresent',
  'compoundrawtoolsremainavailable',
  'diagnosticsrawcontextbytes',
  'diagnosticssource',
  'diagnosticssourcestate',
  'discoverycontractsource',
  'discoveryoutputschemapresent',
  'dispatchmcpcontentcount',
  'dispatchmcpstructuredcontentpresent',
  'dispatchwebbodykind',
  'documentinsightpreviewtextequal',
  'extensionscontentpresent',
  'extensionsmanagedsourcepresent',
  'extensionssourcedigestpresent',
  'extensionssourcerevisionpresent',
  'gittestinsighttestsource',
  'harnesssessionstartskillcontentpresent',
  'hostoutputlinecount',
  'swarmoutputtruncated',
  'swarmoutputtruncatedtasks',
]);
// Benign English words that contain a raw-content word. Mask them before the
// substring scan so `context` and `resource` survive while `rawcontext`,
// `sourcecontext` and `rawpayload` still expose their raw-content word.
const RAW_CONTENT_TRACE_ATTRIBUTE_BENIGN_WORDS: readonly string[] = [
  'discontent', 'everybody', 'overdraw', 'resource', 'somebody', 'withdraw',
  'anybody', 'context', 'pretext', 'subtext', 'nobody', 'redraw', 'straw', 'draw',
];
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const TRACE_CONTEXT_ID_FIELDS = [
  'projectId',
  'workspaceId',
  'goalId',
  'executionId',
  'taskId',
  'toolCallId',
  'capabilityId',
  'workerId',
  'sourceSnapshotId',
  'evidenceId',
] as const;

export function isMcpRuntimeDiagnosticsSnapshot(value: unknown): value is McpRuntimeDiagnosticsSnapshot {
  if (!isRecord(value) || typeof value.source !== 'string') return false;
  if (!isRecord(value.processMemory) || !isRecord(value.runtimeRetention)) return false;

  for (const key of ['rssBytes', 'heapTotalBytes', 'heapUsedBytes', 'externalBytes', 'arrayBuffersBytes'] as const) {
    if (!isCounter(value.processMemory[key])) return false;
  }

  for (const key of [
    'tasks',
    'checkpoints',
    'hooks',
    'plugins',
    'sessionEntries',
    'worktrees',
    'activityInflight',
    'activityCompletedEntries',
    'activityCompletedEntryLimit',
    'incrementalVerificationEntries',
    'contextLedgerEntries',
    'toolAvailabilitySubscriptions',
    'traceEntries',
    'traceDroppedEntries',
    'traceExpiredEntries',
  ] as const) {
    if (!isCounterOrUnavailable(value.runtimeRetention[key])) return false;
  }

  if (value.recentTraces !== undefined && value.recentTraces !== null) {
    if (!Array.isArray(value.recentTraces)) return false;
    if (value.recentTraces.length > MAX_RUNTIME_DIAGNOSTICS_TRACE_ENTRIES) return false;
    if (!value.recentTraces.every(isRuntimeTraceEntry)) return false;
  }

  return true;
}

function isRuntimeTraceEntry(value: unknown): value is McpRuntimeTraceEntry {
  if (!isRecord(value) || !isRecord(value.context)) return false;
  if (!isTraceIdValue(value.context.traceId)) return false;
  if (!isNonNegativeNumber(value.timestampMs)) return false;
  for (const key of ['spanId', 'parentSpanId'] as const) {
    const id = value.context[key];
    if (id !== undefined && !isSpanIdValue(id)) return false;
  }
  for (const key of TRACE_CONTEXT_ID_FIELDS) {
    const id = value.context[key];
    if (id !== undefined && !isBoundedContextValue(id)) return false;
  }
  const generation = value.context.executionGeneration;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || (generation as number) < 0)) return false;
  if (value.attributes === undefined) return true;
  if (!isRecord(value.attributes)) return false;
  const entries = Object.entries(value.attributes);
  if (entries.length > MAX_TRACE_ATTRIBUTE_ENTRIES) return false;
  return entries.every(([key, attribute]) => isTraceAttributeKey(key)
    && (typeof attribute === 'string'
      ? attribute.length <= MAX_TRACE_ATTRIBUTE_VALUE_LENGTH
        && !containsControlCharacters(attribute)
        && !containsUnpairedSurrogate(attribute)
      : typeof attribute === 'boolean' || (typeof attribute === 'number' && Number.isFinite(attribute))));
}

function isTraceAttributeKey(key: string): boolean {
  if (key.length === 0
    || key !== key.trim()
    || key.length > MAX_TRACE_ATTRIBUTE_KEY_LENGTH
    || containsControlCharacters(key)
    || containsUnpairedSurrogate(key)) return false;
  const decodedKey = normalizeTraceAttributeKey(key);
  const normalizedKey = decodedKey.toLowerCase().replace(/[^a-z0-9]/g, '');
  return !PROTOTYPE_TRACE_ATTRIBUTE_KEY_NAMES.has(normalizedKey)
    && !(SECRET_TRACE_ATTRIBUTE_KEY_PATTERN.test(normalizedKey) && !SECRET_TRACE_ATTRIBUTE_KEY_ALLOWLIST.has(normalizedKey))
    && !decodedKey.toLowerCase().startsWith('unified.')
    && !isRawContentTraceAttributeKey(decodedKey, normalizedKey);
}

// Match packages/domain/src/trace-context.ts key normalization: repeated NFKC
// and percent-decoding reach a fixed point so encoded fullwidth percents and
// nested escapes cannot disguise filtered keys. Malformed escapes stay literal.
function normalizeTraceAttributeKey(value: string): string {
  let current = value.normalize('NFKC');
  for (let pass = 0; pass <= value.length; pass += 1) {
    const decoded = current.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      }
    });
    const next = decoded.normalize('NFKC');
    if (next === current) break;
    current = next;
  }
  return current;
}

function isRawContentTraceAttributeKey(key: string, normalizedKey: string): boolean {
  if (RAW_CONTENT_TRACE_ATTRIBUTE_KEY_ALLOWLIST.has(normalizedKey)) return false;
  if (RAW_CONTENT_TRACE_ATTRIBUTE_KEYS.has(normalizedKey)) return true;
  const tokens = key
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
  if (tokens.some((token) => RAW_CONTENT_TRACE_ATTRIBUTE_KEYS.has(token))) {
    return true;
  }
  // Reject `sourcecode` with obscured separators unless it is `resource.code`
  // (`resourcecode` contains `sourcecode` starting at its third character).
  if (normalizedKey.includes('sourcecode') && normalizedKey !== 'resourcecode') return true;
  let remaining = normalizedKey;
  for (const benign of RAW_CONTENT_TRACE_ATTRIBUTE_BENIGN_WORDS) {
    remaining = remaining.split(benign).join('');
  }
  // Reject affixed/concatenated/obscured raw-content words anywhere
  // (`r.e.s.p.o.n.s.e.b.o.d.y`, `r.a.w.p.a.y.l.o.a.d`, `foosource`).
  return [...RAW_CONTENT_TRACE_ATTRIBUTE_KEYS].some((rawKey) => remaining.includes(rawKey));
}

function containsControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function containsUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isTraceIdValue(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== '0'.repeat(32);
}

function isSpanIdValue(value: unknown): value is string {
  return typeof value === 'string' && SPAN_ID_PATTERN.test(value) && value !== '0'.repeat(16);
}

function isBoundedContextValue(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && value.length <= MAX_TRACE_CONTEXT_FIELD_LENGTH
    && !containsControlCharacters(value)
    && !containsUnpairedSurrogate(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isCounterOrUnavailable(value: unknown): value is number | null {
  return value === null || isCounter(value);
}
