import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { McpLegacyDriftName, McpLegacyDriftReport } from '@unified-mpc/extensions';
import { missingOptionValue, unexpectedOption } from './options.js';

export interface McpAuditCommand {
  readonly kind: 'mcp-audit';
  /** Print the unprojected report instead of the operator lines. */
  readonly json: boolean;
  /** Workspace root whose workspace-local MCP configs should join the audit. */
  readonly workspaceRoot?: string;
}

const MCP_AUDIT_USAGE = 'Usage: unified-mpc mcp audit [--json] [--workspace <path>]';

export function parseMcpAuditArgs(args: readonly string[]): Result<McpAuditCommand> {
  if (args[0] !== 'audit') return err(appError('INVALID_INPUT', MCP_AUDIT_USAGE));

  let json = false;
  let workspaceRoot: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (flag === '--json') {
      if (json) return err(appError('INVALID_INPUT', MCP_AUDIT_USAGE));
      json = true;
      continue;
    }
    if (flag === '--workspace') {
      if (value === undefined) return missingOptionValue(flag);
      const trimmed = value.trim();
      if (trimmed.length === 0) return err(appError('INVALID_INPUT', MCP_AUDIT_USAGE));
      workspaceRoot = trimmed;
      index += 1;
      continue;
    }
    return unexpectedOption(flag);
  }

  return ok({
    kind: 'mcp-audit',
    json,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
  });
}

function shortFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 12);
}

function canonicalLabel(entry: McpLegacyDriftName): string {
  switch (entry.canonicalState) {
    case 'duplicate':
      return 'canonical duplicate';
    case 'unverified':
      return 'canonical unverified';
    case 'absent':
      return 'canonical absent';
    case 'only-canonical':
      return 'canonical only copy';
    case 'matches':
      return 'canonical matches a legacy copy';
    case 'diverges':
      return 'canonical diverges';
  }
}

function renderName(entry: McpLegacyDriftName): string[] {
  const variants = entry.classification === 'unverified'
    ? ''
    : `  variants ${entry.variantFingerprints.length}`;
  const duplicate = entry.legacyDuplicate ? '  legacy duplicate' : '';
  const lines = [
    `  ${entry.name}  [${entry.classification}] ${canonicalLabel(entry)}${duplicate}${variants}`,
  ];
  for (const copy of entry.entries) {
    const fingerprint = copy.fingerprint === undefined ? 'unfingerprintable' : shortFingerprint(copy.fingerprint);
    const marker = copy.isCanonical ? 'canonical' : copy.source;
    lines.push(`    ${fingerprint}  ${marker.padEnd(24)} ${copy.enabled ? 'enabled' : 'disabled'}`);
  }
  return lines;
}

/**
 * Render the read-only MCP legacy drift projection. The summary is always
 * printed; per-name detail is limited to names that need a decision — a
 * legacy duplicate, a divergent group, a canonical duplicate/divergence/absence,
 * or an unverified entry. `--json` keeps the complete inventory.
 */
export function formatMcpLegacyDriftAudit(report: McpLegacyDriftReport): string {
  const summary = report.summary;
  const lines = [
    `mcp config drift: ${summary.declaredNames} declared names across ${summary.sources} client sources`,
    `  unique ${summary.uniqueNames} · identical ${summary.identicalNames} · divergent ${summary.divergentNames} · unverified ${summary.unverifiedNames}`,
    `canonical ${[
      `${summary.canonicalMatchNames} matching`,
      `${summary.canonicalDivergingNames} diverging`,
      `${summary.canonicalOnlyNames} only copy`,
      `${summary.canonicalAbsentNames} absent`,
      `${summary.duplicateCanonicalNames} duplicate`,
      `${summary.canonicalUnverifiedNames} unverified`,
    ].join(' · ')}`,
    `legacy duplicates ${summary.legacyDuplicateNames}`,
  ];

  const needsDecision = report.names.filter((entry) => (
    entry.legacyDuplicate
    || entry.classification === 'divergent'
    || entry.classification === 'unverified'
    || entry.canonicalState === 'duplicate'
    || entry.canonicalState === 'diverges'
    || entry.canonicalState === 'absent'
  ));
  if (needsDecision.length === 0) {
    lines.push('no MCP server name needs a precedence decision');
  } else {
    lines.push(`names needing a decision (${needsDecision.length}):`);
    for (const entry of needsDecision) lines.push(...renderName(entry));
    lines.push('use --json for the full inventory, including identical and unique names');
  }
  return lines.join('\n');
}

/**
 * A duplicate canonical name or a legacy copy still declaring a canonical name
 * is the #75 drift defect, so it exits non-zero and can gate a check.
 * Divergence between existing copies is expected during migration.
 */
export function mcpAuditExitCode(report: McpLegacyDriftReport): number {
  return report.summary.duplicateCanonicalNames > 0 || report.summary.legacyDuplicateNames > 0 ? 1 : 0;
}
