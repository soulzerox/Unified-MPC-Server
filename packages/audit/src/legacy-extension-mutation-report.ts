import type { AuditEvent, LegacyExtensionMutationAuditOutcome } from './audit-types.js';

export interface LegacyExtensionMutationReportEntry {
  readonly timestamp: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly extensionKind: 'skill' | 'mcp';
  readonly client: string;
  readonly operation: 'install' | 'remove';
  readonly requestedPath: string;
  readonly canonicalOperation: string;
  readonly outcome: LegacyExtensionMutationAuditOutcome;
  readonly extensionScope?: 'unified' | 'client-local';
  readonly userConfirmed?: boolean;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly traceId?: string;
}

export interface LegacyExtensionMutationReportSummary {
  readonly total: number;
  readonly blocked: number;
  readonly confirmationRequired: number;
  readonly clientLocalAllowed: number;
  readonly ignored: number;
}

export interface LegacyExtensionMutationReport {
  readonly summary: LegacyExtensionMutationReportSummary;
  readonly events: readonly LegacyExtensionMutationReportEntry[];
}

const OUTCOMES: readonly LegacyExtensionMutationAuditOutcome[] = [
  'blocked',
  'confirmation_required',
  'client_local_allowed',
];

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseTraceId(value: unknown): string | undefined {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== '0'.repeat(32)
    ? value
    : undefined;
}

function parseOutcome(value: unknown): LegacyExtensionMutationAuditOutcome | undefined {
  return typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value)
    ? value as LegacyExtensionMutationAuditOutcome
    : undefined;
}

function parseEntry(event: AuditEvent): LegacyExtensionMutationReportEntry | undefined {
  const meta = event.metadata;
  const extensionKind = meta['extensionKind'];
  const client = nonEmptyString(meta['client']);
  const operation = meta['operation'];
  const requestedPath = nonEmptyString(meta['requestedPath']);
  const canonicalOperation = nonEmptyString(meta['canonicalOperation']);
  const outcome = parseOutcome(meta['outcome']);
  if (
    (extensionKind !== 'skill' && extensionKind !== 'mcp')
    || client === undefined
    || (operation !== 'install' && operation !== 'remove')
    || requestedPath === undefined
    || canonicalOperation === undefined
    || outcome === undefined
  ) return undefined;

  const extensionScope = meta['extensionScope'];
  const userConfirmed = meta['userConfirmed'];
  const traceId = parseTraceId(meta['traceId']);
  return {
    timestamp: event.timestamp,
    actorId: event.actorId,
    actorName: event.actorName,
    ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
    ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
    extensionKind,
    client,
    operation,
    requestedPath,
    canonicalOperation,
    outcome,
    ...(extensionScope === 'unified' || extensionScope === 'client-local' ? { extensionScope } : {}),
    ...(typeof userConfirmed === 'boolean' ? { userConfirmed } : {}),
    resultCode: event.resultCode,
    durationMs: event.durationMs,
    ...(traceId === undefined ? {} : { traceId }),
  };
}

/**
 * Project `legacy_extension_mutation` audit rows into the operator-facing
 * guard report (#75 diagnostics). Malformed rows are counted as ignored instead
 * of being dropped silently or crashing the audit.
 */
export function summarizeLegacyExtensionMutations(events: readonly AuditEvent[]): LegacyExtensionMutationReport {
  const entries: LegacyExtensionMutationReportEntry[] = [];
  let actionEvents = 0;
  for (const event of events) {
    if (event.action !== 'legacy_extension_mutation') continue;
    actionEvents += 1;
    const entry = parseEntry(event);
    if (entry !== undefined) entries.push(entry);
  }
  return {
    summary: {
      total: actionEvents,
      blocked: entries.filter((entry) => entry.outcome === 'blocked').length,
      confirmationRequired: entries.filter((entry) => entry.outcome === 'confirmation_required').length,
      clientLocalAllowed: entries.filter((entry) => entry.outcome === 'client_local_allowed').length,
      ignored: actionEvents - entries.length,
    },
    events: entries,
  };
}
