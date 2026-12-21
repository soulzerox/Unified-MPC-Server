import type { LegacyExtensionMutationReport, LegacyExtensionMutationReportEntry } from '@unified-mpc/audit';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import { missingOptionValue, unexpectedOption } from './options.js';

export interface ExtensionsAuditCommand {
  readonly kind: 'extensions-audit';
  /** Print the unprojected report instead of the operator lines. */
  readonly json: boolean;
  readonly limit?: number;
}

const EXTENSIONS_AUDIT_USAGE = 'Usage: unified-mpc extensions audit [--json] [--limit <n>]';
const MAX_AUDIT_LIMIT = 500;

export function parseExtensionsAuditArgs(args: readonly string[]): Result<ExtensionsAuditCommand> {
  if (args[0] !== 'audit') return err(appError('INVALID_INPUT', EXTENSIONS_AUDIT_USAGE));

  let json = false;
  let limit: number | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (flag === '--json') {
      if (json) return err(appError('INVALID_INPUT', EXTENSIONS_AUDIT_USAGE));
      json = true;
      continue;
    }
    if (flag === '--limit') {
      if (value === undefined) return missingOptionValue(flag);
      if (limit !== undefined) return err(appError('INVALID_INPUT', EXTENSIONS_AUDIT_USAGE));
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_AUDIT_LIMIT) {
        return err(appError('INVALID_INPUT', EXTENSIONS_AUDIT_USAGE));
      }
      limit = parsed;
      index += 1;
      continue;
    }
    return unexpectedOption(flag);
  }

  return ok({
    kind: 'extensions-audit',
    json,
    ...(limit === undefined ? {} : { limit }),
  });
}

function outcomeLabel(outcome: LegacyExtensionMutationReportEntry['outcome']): string {
  switch (outcome) {
    case 'blocked':
      return 'blocked';
    case 'confirmation_required':
      return 'confirmation required';
    case 'client_local_allowed':
      return 'client-local allowed';
  }
}

/**
 * Render the read-only legacy extension guard audit report. Events are listed
 * newest-first as the audit repository returns them; `--json` keeps the full
 * structured entries and summary counts.
 */
export function formatLegacyExtensionMutationAudit(report: LegacyExtensionMutationReport): string {
  const summary = report.summary;
  const lines = [
    `legacy extension guard: ${summary.total} events (${summary.blocked} blocked · ${summary.confirmationRequired} confirmation required · ${summary.clientLocalAllowed} client-local allowed${summary.ignored > 0 ? ` · ${summary.ignored} ignored` : ''})`,
  ];
  if (report.events.length === 0) {
    lines.push('no legacy extension guard events recorded');
    return lines.join('\n');
  }
  for (const entry of report.events) {
    const session = entry.sessionId === undefined ? '' : ` session=${entry.sessionId}`;
    const scope = entry.extensionScope === undefined ? '' : ` scope=${entry.extensionScope}`;
    lines.push(
      `  ${entry.timestamp}  ${outcomeLabel(entry.outcome)}  ${entry.extensionKind} ${entry.operation}  ${entry.client}  ${entry.requestedPath}${scope}${session}  actor=${entry.actorId} (${entry.actorName})  -> ${entry.canonicalOperation}  (${entry.resultCode})`,
    );
  }
  return lines.join('\n');
}
