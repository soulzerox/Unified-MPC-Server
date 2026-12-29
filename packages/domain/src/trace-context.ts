/**
 * End-to-end trace context contract (#136, phase 1).
 *
 * One trace follows work across core + workers by propagating bounded
 * reference ids (project/workspace/goal/execution/task/tool/capability/
 * worker, generation, optional snapshot/evidence refs) — never sensitive
 * or high-cardinality payloads. Child spans inherit trace and
 * project/workspace/goal/execution identity unchanged (the override type
 * has no fields for them); only span/task/tool/capability/worker ids and a
 * non-regressing execution generation may be set per hop. Attributes pass
 * through `sanitizeTraceAttributes`: secret-shaped keys and raw-content
 * keys are dropped, values are scalar-bounded and truncated, counts capped.
 *
 * ponytail: OTel SDK instrumentation, bounded local trace projection,
 * optional OTLP export and worker correlation wiring are later #136
 * phases — add them behind this propagation contract; no resident
 * collector is required for local operation.
 */

import { randomBytes } from 'node:crypto';

export interface TraceContext {
  /** 32 lowercase hex chars, non-zero (OTel trace id shape). */
  readonly traceId: string;
  /** 16 lowercase hex chars, non-zero (OTel span id shape). */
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

/** Per-hop fields only — identity fields are inherited and cannot be redirected. */
export interface ChildTraceOverrides {
  readonly spanId?: string;
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly capabilityId?: string;
  readonly workerId?: string;
  readonly executionGeneration?: number;
}

export interface ParsedTraceparent {
  readonly version: string;
  readonly traceId: string;
  readonly parentId: string;
  readonly traceFlags: string;
}

export const MAX_TRACE_ATTRIBUTES = 32;
export const MAX_TRACE_ATTRIBUTE_KEY_LENGTH = 128;
export const MAX_TRACE_ATTRIBUTE_VALUE_LENGTH = 256;
export const MAX_TRACE_CONTEXT_FIELD_LENGTH = 256;

/**
 * Truncate a string without splitting a UTF-16 surrogate pair at the cut.
 * A cut between a high and low surrogate would emit a lone surrogate that
 * JSON/OTLP consumers must escape or reject.
 */
export function truncateTraceString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 0) return '';
  const last = value.charCodeAt(maxLength - 1);
  const next = value.charCodeAt(maxLength);
  const splitPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return value.slice(0, splitPair ? maxLength - 1 : maxLength);
}

/** True when a string contains a UTF-16 surrogate not paired with its neighbor. */
export function containsUnpairedSurrogate(value: string): boolean {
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

/**
 * Trim and bound one optional trace context ref before projection. Malformed
 * refs (non-string, blank, control chars, unpaired surrogates) are dropped so
 * a single bad id cannot make validation reject and discard the observation.
 */
export function boundedTraceContextRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0
    || containsControlCharacters(trimmed)
    || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, MAX_TRACE_CONTEXT_FIELD_LENGTH).trim();
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const TRACEPARENT_HEX_BYTE_PATTERN = /^[0-9a-f]{2}$/;
const SECRET_KEY_PATTERN = /secret|token|password|passwd|passphrase|passcode|authorization|cookie|bearer|jwt|auth|api[-_]?key|access[-_]?key|credential|private[-_]?key/i;
// Finite metadata keys that legitimately contain `auth`.
const SECRET_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'contextbrokerauthorityactions',
  'harnessauthorized',
  'harnessauthzmode',
]);
// Prototype-polluting keys are rejected after the same normalization as secrets.
const PROTOTYPE_ATTRIBUTE_KEY_NAMES: ReadonlySet<string> = new Set([
  'constructor',
  'proto',
  'prototype',
]);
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
const RAW_CONTENT_KEYS: ReadonlySet<string> = new Set([
  'content', 'text', 'prompt', 'transcript', 'body', 'raw', 'source', 'message', 'output',
]);
// Finite metadata keys that legitimately contain a raw-content word.
const RAW_CONTENT_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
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
const RAW_CONTENT_BENIGN_WORDS: readonly string[] = [
  'discontent', 'everybody', 'overdraw', 'resource', 'somebody', 'withdraw',
  'anybody', 'context', 'pretext', 'subtext', 'nobody', 'redraw', 'straw', 'draw',
];

function isRawContentKey(key: string, normalizedKey: string): boolean {
  if (RAW_CONTENT_KEY_ALLOWLIST.has(normalizedKey)) return false;
  if (RAW_CONTENT_KEYS.has(normalizedKey)) return true;
  const tokens = key
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
  if (tokens.some((token) => RAW_CONTENT_KEYS.has(token))) return true;
  // Reject `sourcecode` with obscured separators unless it is `resource.code`
  // (`resourcecode` contains `sourcecode` starting at its third character).
  if (normalizedKey.includes('sourcecode') && normalizedKey !== 'resourcecode') return true;
  let remaining = normalizedKey;
  for (const benign of RAW_CONTENT_BENIGN_WORDS) {
    remaining = remaining.split(benign).join('');
  }
  // Reject affixed/concatenated/obscured raw-content words anywhere
  // (`r.e.s.p.o.n.s.e.b.o.d.y`, `r.a.w.p.a.y.l.o.a.d`, `foosource`).
  return [...RAW_CONTENT_KEYS].some((rawKey) => remaining.includes(rawKey));
}

export function containsControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== '0'.repeat(32);
}

/** True for a non-zero lowercase 16-hex OTel span id (does not coerce). */
export function isTraceSpanId(value: unknown): value is string {
  return typeof value === 'string' && SPAN_ID_PATTERN.test(value) && value !== '0'.repeat(16);
}

/** New random non-zero W3C trace id for a locally recorded trace root. */
export function createTraceId(): string {
  for (;;) {
    const traceId = randomBytes(16).toString('hex');
    if (traceId !== '0'.repeat(32)) return traceId;
  }
}

/** New random non-zero W3C span id for a locally recorded trace observation. */
export function createTraceSpanId(): string {
  for (;;) {
    const spanId = randomBytes(8).toString('hex');
    if (spanId !== '0'.repeat(16)) return spanId;
  }
}

/**
 * Strict W3C Trace Context traceparent parser. Returns undefined for malformed
 * values, all-zero ids, uppercase hex, version ff, or version 00 with trailing
 * fields. Future versions may carry additional dash-separated fields.
 */
export function parseTraceparent(value: string): ParsedTraceparent | undefined {
  if (typeof value !== 'string') return undefined;
  const [version, traceId, parentId, traceFlags, ...extra] = value.split('-');
  if (version === undefined || traceId === undefined || parentId === undefined || traceFlags === undefined) return undefined;
  if (!TRACEPARENT_HEX_BYTE_PATTERN.test(version) || version === 'ff') return undefined;
  if (!isTraceId(traceId)) return undefined;
  if (!isTraceSpanId(parentId)) return undefined;
  if (!TRACEPARENT_HEX_BYTE_PATTERN.test(traceFlags)) return undefined;
  if (version === '00' && extra.length > 0) return undefined;
  if (extra.some((field) => field.length === 0)) return undefined;
  return { version, traceId, parentId, traceFlags };
}

/** Keep only a trimmed, bounded, valid W3C traceparent; invalid, control-bearing or oversized values are dropped. */
export function boundedTraceparent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const traceparent = value.trim();
  if (traceparent.length === 0
    || traceparent.length > MAX_TRACE_CONTEXT_FIELD_LENGTH
    || containsControlCharacters(traceparent)
    || containsUnpairedSurrogate(traceparent)) return undefined;
  return parseTraceparent(traceparent) === undefined ? undefined : traceparent;
}

export function formatTraceparent(traceId: string, parentId: string, traceFlags = '01'): string {
  if (!isTraceId(traceId)) {
    throw new TypeError('traceId must be 32 lowercase hex chars and non-zero');
  }
  if (!isTraceSpanId(parentId)) {
    throw new TypeError('parentId must be 16 lowercase hex chars and non-zero');
  }
  if (typeof traceFlags !== 'string' || !TRACEPARENT_HEX_BYTE_PATTERN.test(traceFlags)) {
    throw new TypeError('traceFlags must be 2 lowercase hex chars');
  }
  return `00-${traceId}-${parentId}-${traceFlags}`;
}

export function validateTraceContext(context: TraceContext): TraceContext {
  if (!isTraceId(context.traceId)) {
    throw new TypeError('traceId must be 32 lowercase hex chars and non-zero');
  }
  for (const [name, value] of [
    ['spanId', context.spanId],
    ['parentSpanId', context.parentSpanId],
  ] as const) {
    if (value !== undefined && !isTraceSpanId(value)) {
      throw new TypeError(`${name} must be 16 lowercase hex chars and non-zero`);
    }
  }
  for (const name of TRACE_CONTEXT_ID_FIELDS) {
    const value = context[name];
    if (value === undefined) continue;
    if (value.trim().length === 0) {
      throw new TypeError(`${name} must be non-empty when present`);
    }
    if (containsControlCharacters(value)) {
      throw new TypeError(`${name} must not contain control characters`);
    }
    if (containsUnpairedSurrogate(value)) {
      throw new TypeError(`${name} must not contain unpaired UTF-16 surrogates`);
    }
  }
  if (context.executionGeneration !== undefined
    && (!Number.isSafeInteger(context.executionGeneration) || context.executionGeneration < 0)) {
    throw new RangeError('executionGeneration must be a non-negative safe integer');
  }
  return context;
}

/**
 * Validate then bound identifier refs to `MAX_TRACE_CONTEXT_FIELD_LENGTH`
 * before they enter the local buffer. Shared diagnostics validation and OTLP
 * export already bound at 256; this keeps the in-memory ring bounded too.
 */
export function boundTraceContextFields(context: TraceContext): TraceContext {
  const validated = validateTraceContext(context);
  return {
    traceId: validated.traceId,
    ...(validated.spanId !== undefined ? { spanId: validated.spanId } : {}),
    ...(validated.parentSpanId !== undefined ? { parentSpanId: validated.parentSpanId } : {}),
    ...(validated.projectId !== undefined ? { projectId: boundedField(validated.projectId) } : {}),
    ...(validated.workspaceId !== undefined ? { workspaceId: boundedField(validated.workspaceId) } : {}),
    ...(validated.goalId !== undefined ? { goalId: boundedField(validated.goalId) } : {}),
    ...(validated.executionId !== undefined ? { executionId: boundedField(validated.executionId) } : {}),
    ...(validated.executionGeneration !== undefined ? { executionGeneration: validated.executionGeneration } : {}),
    ...(validated.taskId !== undefined ? { taskId: boundedField(validated.taskId) } : {}),
    ...(validated.toolCallId !== undefined ? { toolCallId: boundedField(validated.toolCallId) } : {}),
    ...(validated.capabilityId !== undefined ? { capabilityId: boundedField(validated.capabilityId) } : {}),
    ...(validated.workerId !== undefined ? { workerId: boundedField(validated.workerId) } : {}),
    ...(validated.sourceSnapshotId !== undefined ? { sourceSnapshotId: boundedField(validated.sourceSnapshotId) } : {}),
    ...(validated.evidenceId !== undefined ? { evidenceId: boundedField(validated.evidenceId) } : {}),
  };
}

function boundedField(value: string): string {
  // Trim after truncation too: a cut can land on trailing whitespace, which
  // would violate the trimmed bounded-context invariant in diagnostics.
  return truncateTraceString(value.trim(), MAX_TRACE_CONTEXT_FIELD_LENGTH).trim();
}

export function deriveChildTraceContext(parent: TraceContext, overrides: ChildTraceOverrides): TraceContext {
  validateTraceContext(parent);
  if (overrides.executionGeneration !== undefined
    && parent.executionGeneration !== undefined
    && overrides.executionGeneration < parent.executionGeneration) {
    throw new RangeError('child executionGeneration must not regress below the parent generation');
  }
  const generation = overrides.executionGeneration ?? parent.executionGeneration;
  return boundTraceContextFields({
    traceId: parent.traceId,
    ...(parent.projectId !== undefined ? { projectId: parent.projectId } : {}),
    ...(parent.workspaceId !== undefined ? { workspaceId: parent.workspaceId } : {}),
    ...(parent.goalId !== undefined ? { goalId: parent.goalId } : {}),
    ...(parent.executionId !== undefined ? { executionId: parent.executionId } : {}),
    ...(parent.sourceSnapshotId !== undefined ? { sourceSnapshotId: parent.sourceSnapshotId } : {}),
    ...(parent.evidenceId !== undefined ? { evidenceId: parent.evidenceId } : {}),
    ...(generation !== undefined ? { executionGeneration: generation } : {}),
    ...(parent.spanId !== undefined ? { parentSpanId: parent.spanId } : {}),
    ...(overrides.spanId !== undefined ? { spanId: overrides.spanId } : {}),
    ...(overrides.taskId !== undefined ? { taskId: overrides.taskId } : {}),
    ...(overrides.toolCallId !== undefined ? { toolCallId: overrides.toolCallId } : {}),
    ...(overrides.capabilityId !== undefined ? { capabilityId: overrides.capabilityId } : {}),
    ...(overrides.workerId !== undefined ? { workerId: overrides.workerId } : {}),
  });
}

export type TraceAttributeValue = string | number | boolean;

/**
 * Bounds attributes for baggage/logs/traces: secret-shaped and raw-content
 * keys are dropped outright (secret-shaped keys are matched after lowercasing
 * and stripping non-alphanumerics so dotted/spaced variants like `api.key`
 * cannot bypass; Unicode compatibility forms are NFKC-normalized first so
 * fullwidth variants like `ｐｒｏｍｐｔ` cannot bypass either; raw-content
 * keys are matched by normalized key after percent-decoding escapes, any
 * raw-content word after camelCase/separator split or obscured separators
 * (`r.a.w.p.a.y.l.o.a.d`, `rawpayload`), `source`+`code`, or concatenation of
 * raw-content words, while finite metadata keys and benign words like
 * `contentPresent`, `sourceState`, `context` and `resource` survive),
 * prototype-polluting keys (`__proto__`, `constructor`, `prototype`) are
 * dropped before they can reach a plain-object assignment,
 * reserved `unified.*` identity keys are dropped even when percent-encoded
 * or NFKC-compatible so user attributes cannot forge or shadow identity refs,
 * empty, whitespace-padded (including percent/NFKC-decoded padding and
 * control characters) or over-long keys (including after percent/NFKC
 * normalization) are dropped (so a huge key cannot blow the ring's memory
 * bound and padded keys cannot bypass key filters),
 * only finite scalars survive,
 * strings are truncated, and at most `MAX_TRACE_ATTRIBUTES` entries (in
 * sorted-key order, so the result is deterministic) are kept. Non-record
 * inputs (arrays, primitives, null) are rejected instead of being coerced
 * into numeric/index keys.
 */
export function sanitizeTraceAttributes(
  attributes: Readonly<Record<string, unknown>>,
): Readonly<Record<string, TraceAttributeValue>> {
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new TypeError('trace attributes must be an object record');
  }
  const clean: Record<string, TraceAttributeValue> = {};
  for (const key of Object.keys(attributes).sort()) {
    if (Object.keys(clean).length >= MAX_TRACE_ATTRIBUTES) break;
    if (!isAllowedTraceAttributeKey(key)) continue;
    const value = attributes[key];
    if (typeof value === 'string') {
      if (!containsControlCharacters(value) && !containsUnpairedSurrogate(value)) {
        clean[key] = truncateTraceString(value, MAX_TRACE_ATTRIBUTE_VALUE_LENGTH);
      }
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) clean[key] = value;
    } else if (typeof value === 'boolean') {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Validation counterpart for sanitizeTraceAttributes: true when a trace
 * attribute key is bounded and not prototype-polluting, secret-shaped,
 * raw-content-shaped, or in the reserved `unified.*` identity namespace.
 * Shared trace projection/diagnostics boundaries use this to avoid a second
 * divergent copy of the key policy.
 */
export function isAllowedTraceAttributeKey(key: string): boolean {
  if (key.length === 0
    || key !== key.trim()
    || key.length > MAX_TRACE_ATTRIBUTE_KEY_LENGTH
    || containsControlCharacters(key)
    || containsUnpairedSurrogate(key)) return false;
  const decodedKey = normalizePercentEncodedKey(key);
  if (decodedKey.length > MAX_TRACE_ATTRIBUTE_KEY_LENGTH) return false;
  const trimmedDecoded = decodedKey.trim();
  if (trimmedDecoded.length === 0
    || trimmedDecoded !== decodedKey
    || containsControlCharacters(decodedKey)
    || containsUnpairedSurrogate(decodedKey)) return false;
  if (trimmedDecoded.toLowerCase().startsWith('unified.')) return false;
  const normalizedKey = decodedKey.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (PROTOTYPE_ATTRIBUTE_KEY_NAMES.has(normalizedKey)) return false;
  if (SECRET_KEY_PATTERN.test(normalizedKey) && !SECRET_KEY_ALLOWLIST.has(normalizedKey)) return false;
  return !isRawContentKey(decodedKey, normalizedKey);
}

// Decode only valid escape runs; malformed sequences stay literal and never throw.
// Rewrites local escape runs in a linked character list until stable, so nested
// and mixed encodings reach the same fixed point in linear total work.
export function decodePercentEncodedKey(value: string): string {
  const chars: Array<string | undefined> = Array.from(value);
  const prev: number[] = [];
  const next: number[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    prev.push(index - 1);
    next.push(index + 1 < chars.length ? index + 1 : -1);
  }
  let head = chars.length > 0 ? 0 : -1;
  const isHex = (char: string | undefined): char is string => char !== undefined && /^[0-9a-f]$/i.test(char);
  const decodeRun = (run: string): string => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  };
  const queue: number[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] === '%') queue.push(index);
  }
  while (queue.length > 0) {
    const start = queue.pop()!;
    if (chars[start] !== '%') continue;
    const previousOne = prev[start]!;
    const previousTwo = previousOne !== -1 ? prev[previousOne]! : -1;
    const previousThree = previousTwo !== -1 ? prev[previousTwo]! : -1;
    if (previousThree !== -1 && chars[previousThree] === '%'
      && isHex(chars[previousTwo]) && isHex(chars[previousOne])) continue;
    const runNodes: number[] = [];
    let run = '';
    let cursor = start;
    while (cursor !== -1 && chars[cursor] === '%') {
      const high = next[cursor]!;
      const low = high !== -1 ? next[high]! : -1;
      if (high === -1 || low === -1) break;
      const highChar = chars[high];
      const lowChar = chars[low];
      if (!isHex(highChar) || !isHex(lowChar)) break;
      run += `%${highChar}${lowChar}`;
      runNodes.push(cursor, high, low);
      cursor = next[low]!;
    }
    if (runNodes.length === 0) continue;
    const before = prev[start]!;
    const after = cursor;
    for (const removed of runNodes) {
      chars[removed] = undefined;
      prev[removed] = -1;
      next[removed] = -1;
    }
    const inserted: number[] = [];
    let lastInserted = -1;
    for (const char of Array.from(decodeRun(run))) {
      const id = chars.length;
      chars.push(char);
      prev.push(lastInserted !== -1 ? lastInserted : before);
      next.push(-1);
      if (lastInserted !== -1) next[lastInserted] = id;
      lastInserted = id;
      inserted.push(id);
    }
    if (lastInserted === -1) {
      if (before === -1) {
        head = after;
        if (after !== -1) prev[after] = -1;
      } else {
        next[before] = after;
        if (after !== -1) prev[after] = before;
      }
    } else {
      const firstInserted = inserted[0]!;
      if (before === -1) head = firstInserted;
      else next[before] = firstInserted;
      next[lastInserted] = after;
      if (after !== -1) prev[after] = lastInserted;
    }
    for (const id of inserted) queue.push(id);
    let candidate = before;
    for (let count = 0; count < 2 && candidate !== -1; count += 1) {
      queue.push(candidate);
      candidate = prev[candidate]!;
    }
  }
  const decoded: string[] = [];
  for (let node = head; node !== -1; node = next[node]!) decoded.push(chars[node]!);
  return decoded.join('');
}

// NFKC can reveal percent escapes only after a decode pass (for example an
// encoded fullwidth percent). Repeat both to a fixed point before key checks.
export function normalizePercentEncodedKey(value: string): string {
  let current = value.normalize('NFKC');
  for (let pass = 0; pass <= value.length; pass += 1) {
    const next = decodePercentEncodedKey(current).normalize('NFKC');
    if (next === current) break;
    current = next;
  }
  return current;
}
