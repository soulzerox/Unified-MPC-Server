import { describe, expect, it } from 'vitest';
import type { McpLegacyDriftReport } from '@unified-mpc/extensions';
import {
  formatMcpLegacyDriftAudit,
  mcpAuditExitCode,
  parseMcpAuditArgs,
} from './mcp-audit.js';

function report(legacyDuplicateNames: number, duplicateCanonicalNames = 0): McpLegacyDriftReport {
  return {
    schemaVersion: 1,
    generation: 2,
    names: legacyDuplicateNames > 0
      ? [{
          name: 'serena',
          canonicalId: 'mcp:serena',
          classification: 'divergent',
          canonicalState: 'diverges',
          legacyDuplicate: true,
          variantFingerprints: ['a'.repeat(64), 'b'.repeat(64)],
          canonicalFingerprints: ['a'.repeat(64)],
          entries: [
            { source: 'cursor', isCanonical: false, enabled: true, fingerprint: 'b'.repeat(64) },
            { source: 'unified-mpc-registry', isCanonical: true, enabled: true, fingerprint: 'a'.repeat(64) },
          ],
        }]
      : [],
    sources: [{ source: 'cursor', servers: legacyDuplicateNames > 0 ? 1 : 0 }],
    summary: {
      sources: legacyDuplicateNames > 0 ? 1 : 0,
      declaredNames: legacyDuplicateNames,
      uniqueNames: 0,
      identicalNames: 0,
      divergentNames: legacyDuplicateNames,
      unverifiedNames: 0,
      canonicalPresentNames: legacyDuplicateNames,
      canonicalMatchNames: 0,
      canonicalDivergingNames: legacyDuplicateNames,
      canonicalOnlyNames: 0,
      canonicalAbsentNames: 0,
      duplicateCanonicalNames,
      canonicalUnverifiedNames: 0,
      legacyDuplicateNames,
    },
  };
}

describe('mcp audit command', () => {
  it('parses audit flags and rejects bad usage', () => {
    expect(parseMcpAuditArgs(['audit', '--json', '--workspace', ' /repo '])).toEqual({
      ok: true,
      value: { kind: 'mcp-audit', json: true, workspaceRoot: '/repo' },
    });
    expect(parseMcpAuditArgs([]).ok).toBe(false);
    expect(parseMcpAuditArgs(['audit', '--workspace']).ok).toBe(false);
    expect(parseMcpAuditArgs(['audit', '--bogus']).ok).toBe(false);
  });

  it('formats a legacy duplicate and exits non-zero on drift', () => {
    const text = formatMcpLegacyDriftAudit(report(1));
    expect(text).toContain('serena  [divergent] canonical diverges  legacy duplicate');
    expect(text).toContain('cursor');
    expect(text).toContain('legacy duplicates 1');
    expect(mcpAuditExitCode(report(1))).toBe(1);
    expect(mcpAuditExitCode(report(0, 1))).toBe(1);
    expect(mcpAuditExitCode(report(0))).toBe(0);
  });
});
