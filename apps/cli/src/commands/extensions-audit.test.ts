import { describe, expect, it } from 'vitest';
import type { LegacyExtensionMutationReport } from '@unified-mpc/audit';
import {
  formatLegacyExtensionMutationAudit,
  parseExtensionsAuditArgs,
} from './extensions-audit.js';

function report(): LegacyExtensionMutationReport {
  return {
    summary: {
      total: 2,
      blocked: 1,
      confirmationRequired: 0,
      clientLocalAllowed: 1,
      ignored: 0,
    },
    events: [
      {
        timestamp: '2026-12-21T00:00:00.000Z',
        actorId: 'cursor',
        actorName: 'cursor-agent',
        sessionId: 'session-1',
        extensionKind: 'skill',
        client: 'cursor',
        operation: 'install',
        requestedPath: '.cursor/skills/foo/SKILL.md',
        canonicalOperation: 'extensions.skill.install',
        outcome: 'blocked',
        resultCode: 'PERMISSION_DENIED',
        durationMs: 4,
      },
      {
        timestamp: '2026-12-21T00:01:00.000Z',
        actorId: 'cli',
        actorName: 'unified-mpc-cli',
        extensionKind: 'mcp',
        client: 'claude',
        operation: 'install',
        requestedPath: '.mcp.json',
        canonicalOperation: 'extensions.mcp.install',
        outcome: 'client_local_allowed',
        extensionScope: 'client-local',
        userConfirmed: true,
        resultCode: 'OK',
        durationMs: 8,
      },
    ],
  };
}

describe('extensions audit command', () => {
  it('parses audit flags and rejects bad usage', () => {
    expect(parseExtensionsAuditArgs(['audit', '--json', '--limit', '25'])).toEqual({
      ok: true,
      value: { kind: 'extensions-audit', json: true, limit: 25 },
    });
    expect(parseExtensionsAuditArgs([]).ok).toBe(false);
    expect(parseExtensionsAuditArgs(['audit', '--limit']).ok).toBe(false);
    expect(parseExtensionsAuditArgs(['audit', '--limit', '0']).ok).toBe(false);
    expect(parseExtensionsAuditArgs(['audit', '--limit', '501']).ok).toBe(false);
    expect(parseExtensionsAuditArgs(['audit', '--json', '--json']).ok).toBe(false);
    expect(parseExtensionsAuditArgs(['audit', '--bogus']).ok).toBe(false);
  });

  it('formats summary and event details', () => {
    const text = formatLegacyExtensionMutationAudit(report());
    expect(text).toContain('legacy extension guard: 2 events (1 blocked · 0 confirmation required · 1 client-local allowed)');
    expect(text).toContain('blocked  skill install  cursor');
    expect(text).toContain('session=session-1');
    expect(text).toContain('scope=client-local');
    expect(text).toContain('-> extensions.mcp.install');
  });

  it('reports an empty ledger without event lines', () => {
    expect(formatLegacyExtensionMutationAudit({
      summary: { total: 0, blocked: 0, confirmationRequired: 0, clientLocalAllowed: 0, ignored: 0 },
      events: [],
    })).toBe('legacy extension guard: 0 events (0 blocked · 0 confirmation required · 0 client-local allowed)\nno legacy extension guard events recorded');
  });
});
