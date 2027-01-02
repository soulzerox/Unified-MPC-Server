import { describe, expect, it } from 'vitest';
import { AuditService } from './audit-service.js';
import type { AuditEvent, AuditEventRepository } from './audit-types.js';
import { summarizeLegacyExtensionMutations } from './legacy-extension-mutation-report.js';

function memoryRepository(events: AuditEvent[]): AuditEventRepository {
  return {
    insert: async (event): Promise<void> => { events.push(event); },
    list: async () => events,
    listByActionPrefix: async () => events,
    listScoped: async () => events,
    listSummaries: async () => [],
    listActivityScoped: async () => [],
    resolveActivityTargetDetail: async () => null,
  };
}

function event(overrides: Partial<AuditEvent> = {}, metadata: Record<string, unknown> = {}): AuditEvent {
  return {
    id: 'audit-1',
    timestamp: '2026-12-21T00:00:00.000Z',
    actorId: 'cli',
    actorName: 'unified-mpc-cli',
    action: 'legacy_extension_mutation',
    resultCode: 'PERMISSION_DENIED',
    durationMs: 12,
    metadata: {
      extensionKind: 'skill',
      client: 'claude',
      operation: 'install',
      requestedPath: '.claude/skills/foo/SKILL.md',
      canonicalOperation: 'extensions.skill.install',
      outcome: 'blocked',
      ...metadata,
    },
    ...overrides,
  };
}

describe('AuditService trace bounds (#136)', () => {
  it('drops malformed trace ids and traceparents from approval, Codex and MCP audit metadata', async () => {
    const events: AuditEvent[] = [];
    const service = new AuditService(memoryRepository(events));
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const base = { actorId: 'test', actorName: 'test', resultCode: 'OK', durationMs: 1 };

    await service.recordApproval({ ...base, action: 'approval_requested', traceId });
    await service.recordApproval({ ...base, action: 'approval_requested', traceId: 'not-a-trace-id' });
    await service.recordCodexRun({ ...base, codexTaskId: 'codex-1', instruction: 'check', traceId });
    await service.recordCodexRun({ ...base, codexTaskId: 'codex-1', instruction: 'check', traceId: '0'.repeat(32) });
    await service.recordMcpTool({
      ...base,
      toolName: 'read_file',
      callId: 'call-1',
      phase: 'completed',
      targetDetail: { detailRef: null, itemCount: 0, preview: [], legacyIncomplete: false },
      traceId,
      traceParent,
    });
    await service.recordMcpTool({
      ...base,
      toolName: 'read_file',
      callId: 'call-2',
      phase: 'completed',
      targetDetail: { detailRef: null, itemCount: 0, preview: [], legacyIncomplete: false },
      traceId: 'not-a-trace-id',
      traceParent: `00-${traceId}-${'0'.repeat(16)}-01`,
    });

    expect(events[0]?.metadata).toMatchObject({ traceId });
    expect(events[1]?.metadata).not.toHaveProperty('traceId');
    expect(events[2]?.metadata).toMatchObject({ traceId });
    expect(events[3]?.metadata).not.toHaveProperty('traceId');
    expect(events[4]?.metadata).toMatchObject({ traceId, traceParent });
    expect(events[5]?.metadata).not.toHaveProperty('traceId');
    expect(events[5]?.metadata).not.toHaveProperty('traceParent');
  });
});

describe('summarizeLegacyExtensionMutations', () => {
  it('projects guard events and counts outcomes', () => {
    const report = summarizeLegacyExtensionMutations([
      event(),
      event({ id: 'audit-2', resultCode: 'PERMISSION_REQUIRED' }, { outcome: 'confirmation_required' }),
      event(
        { id: 'audit-3', resultCode: 'OK', workspaceId: 'ws-1', sessionId: 'session-1' },
        { client: 'cursor', operation: 'remove', extensionKind: 'mcp', outcome: 'client_local_allowed', extensionScope: 'client-local', userConfirmed: true },
      ),
      event({ id: 'audit-4', action: 'mcp_tool:read_file' }),
    ]);

    expect(report.summary).toEqual({
      total: 3,
      blocked: 1,
      confirmationRequired: 1,
      clientLocalAllowed: 1,
      ignored: 0,
    });
    expect(report.events[2]).toMatchObject({
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      client: 'cursor',
      extensionKind: 'mcp',
      operation: 'remove',
      outcome: 'client_local_allowed',
      extensionScope: 'client-local',
      userConfirmed: true,
    });
  });

  it('projects bounded trace ids and drops malformed ones (#136)', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const report = summarizeLegacyExtensionMutations([
      event({ id: 'traced' }, { traceId }),
      event({ id: 'malformed' }, { traceId: 'not-a-trace-id' }),
      event({ id: 'absent' }),
    ]);

    expect(report.events.map((entry) => entry.traceId)).toEqual([traceId, undefined, undefined]);
    expect('traceId' in report.events[1]!).toBe(false);
    expect('traceId' in report.events[2]!).toBe(false);
  });

  it('counts malformed guard rows as ignored instead of throwing', () => {
    const report = summarizeLegacyExtensionMutations([
      event({ id: 'bad-1' }, { outcome: 'unknown' }),
      event({ id: 'bad-2' }, { requestedPath: '' }),
      event({ id: 'good' }),
    ]);

    expect(report.summary).toEqual({
      total: 3,
      blocked: 1,
      confirmationRequired: 0,
      clientLocalAllowed: 0,
      ignored: 2,
    });
    expect(report.events.map((entry) => entry.requestedPath)).toEqual(['.claude/skills/foo/SKILL.md']);
  });
});
