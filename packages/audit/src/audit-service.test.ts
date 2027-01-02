import { describe, expect, it } from 'vitest';
import { AuditService, type ActivityAuditEvent, type ActivityTargetDetail, type AuditEvent, type AuditEventQuery, type AuditEventRepository, type AuditEventSummaryProjection } from './audit-service.js';

class MemoryAuditRepository implements AuditEventRepository {
  public readonly events: AuditEvent[] = [];

  public async insert(event: AuditEvent): Promise<void> {
    this.events.push(event);
  }

  public async list(limit = 100): Promise<AuditEvent[]> {
    return [...this.events].reverse().slice(0, limit);
  }

  public async listByActionPrefix(prefix: string, limit = 100): Promise<AuditEvent[]> {
    return this.listScoped({ actionPrefix: prefix }, limit);
  }

  public async listScoped(query: AuditEventQuery, limit = 100): Promise<AuditEvent[]> {
    return this.events.filter((event) => {
      if (query.actionPrefix !== undefined && !event.action.startsWith(query.actionPrefix)) return false;
      if (query.workspaceId !== undefined && (event.workspaceId ?? null) !== query.workspaceId) return false;
      if (query.sessionId !== undefined && (event.sessionId ?? null) !== query.sessionId) return false;
      return true;
    }).reverse().slice(0, limit);
  }

  public async listSummaries(limit = 100): Promise<AuditEventSummaryProjection[]> {
    return this.events.slice().reverse().slice(0, limit).map((event) => ({
      id: event.id,
      timestamp: event.timestamp,
      action: event.action,
      resultCode: event.resultCode,
    }));
  }

  public async listActivityScoped(): Promise<ActivityAuditEvent[]> {
    return [];
  }

  public async resolveActivityTargetDetail(): Promise<ActivityTargetDetail | null> {
    return null;
  }
}

describe('AuditService', () => {
  it('redacts metadata before handing it to persistence', async () => {
    const repository = new MemoryAuditRepository();
    await new AuditService(repository).record({
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      action: 'process_start',
      resultCode: 'SUCCESS',
      durationMs: 12,
      metadata: { Authorization: 'Bearer token-123', API_KEY: 'secret-123', safe: 'value' },
    });

    expect(repository.events).toHaveLength(1);
    expect(repository.events[0]?.metadata).toEqual({ Authorization: '[REDACTED]', API_KEY: '[REDACTED]', safe: 'value' });
    expect(JSON.stringify(repository.events[0])).not.toContain('token-123');
    expect(JSON.stringify(repository.events[0])).not.toContain('secret-123');
  });

  it('stores Codex instruction metadata without the instruction text', async () => {
    const repository = new MemoryAuditRepository();
    await new AuditService(repository).recordCodexRun({
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      codexTaskId: 'codex-1',
      instruction: 'do not persist this prompt',
      resultCode: 'STARTED',
      durationMs: 1,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    expect(repository.events[0]?.metadata).toMatchObject({
      codexTaskId: 'codex-1',
      instructionLength: 26,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    expect(JSON.stringify(repository.events[0])).not.toContain('do not persist this prompt');
  });

  it('records MCP tool activity with phase metadata', async () => {
    const repository = new MemoryAuditRepository();
    await new AuditService(repository).recordMcpTool({
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      toolName: 'read_file',
      callId: 'call-1',
      phase: 'completed',
      targetSummary: 'src\\app.ts',
      targetDetail: { detailRef: null, itemCount: 1, preview: ['src\\app.ts'], legacyIncomplete: false },
      resultCode: 'FILE_NOT_FOUND',
      resultMessage: 'File or directory was not found',
      durationMs: 8,
    });

    expect(repository.events[0]).toMatchObject({
      action: 'mcp_tool:read_file',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      targetSummary: 'src\\app.ts',
      resultCode: 'FILE_NOT_FOUND',
      metadata: { toolName: 'read_file', callId: 'call-1', phase: 'completed', errorMessage: 'File or directory was not found' },
    });
  });

  it('retains sanitized completed-result diagnostics for lazy log expansion', async () => {
    const repository = new MemoryAuditRepository();
    const workspaceId = '372e9384-9628-43be-b766-661cdb591383';
    const goalId = 'e27da685-745f-484c-86c8-235eb8cb42e5';
    await new AuditService(repository).recordMcpTool({
      actorId: 'client-1', actorName: 'test', workspaceId, sessionId: 'session-full',
      toolName: 'run_goal', callId: 'call-full', phase: 'completed',
      targetSummary: `goalKey=activity-log-full-detail-no-truncation workspace=${workspaceId}`,
      targetDetail: { detailRef: 'call-full:completed', itemCount: 4, preview: [], legacyIncomplete: false },
      activityTargetDetail: { kind: 'details', items: [`goalId=${goalId}`, `workspaceId=${workspaceId}`, 'status=active', 'password=must-never-leak'] },
      resultCode: 'SUCCESS', durationMs: 8,
    });

    expect(repository.events[0]?.metadata).toMatchObject({
      toolName: 'run_goal', callId: 'call-full', phase: 'completed',
      activityTargetDetail: {
        kind: 'details', items: [`goalId=${goalId}`, `workspaceId=${workspaceId}`, 'status=active', 'password=[REDACTED]'],
      },
    });
    expect(JSON.stringify(repository.events[0])).not.toContain('must-never-leak');
  });

  it('records a credential-bound publish use without the secret', async () => {
    const repository = new MemoryAuditRepository();
    await new AuditService(repository).recordPublish({
      actorId: 'client-1', actorName: 'goal-worker',
      workspaceId: 'workspace-1', action: 'publish_credential_use',
      remote: 'origin', leaseId: 'lease-1', approvalId: 'approval-1',
      branch: 'goal/publish', expectedSha: 'a'.repeat(40),
      hosts: ['github.com'], username: 'git',
      pushUrlFingerprint: `sha256:${'b'.repeat(64)}`,
      resultCode: 'SUCCESS', durationMs: 42, leaseRevokeFailed: true,
    });

    expect(repository.events[0]).toMatchObject({
      action: 'publish_credential_use',
      workspaceId: 'workspace-1',
      targetSummary: 'workspace=workspace-1 remote=origin lease=lease-1 approval=approval-1',
      resultCode: 'SUCCESS',
      durationMs: 42,
      metadata: {
        remote: 'origin', leaseId: 'lease-1', approvalId: 'approval-1',
        branch: 'goal/publish', expectedSha: 'a'.repeat(40),
        hosts: ['github.com'], username: 'git',
        pushUrlFingerprint: `sha256:${'b'.repeat(64)}`,
        leaseRevokeFailed: true,
      },
    });
    const serialized = JSON.stringify(repository.events[0]);
    expect(serialized).not.toContain('ghs_');
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('password');
  });

  it('records a revoke reason and a sweep count without a secret field', async () => {
    const repository = new MemoryAuditRepository();
    const service = new AuditService(repository);
    await service.recordPublish({
      actorId: 'publish-credential-cli', actorName: 'unified-mpc publish-credential',
      action: 'publish_credential_revoke', workspaceId: 'workspace-1',
      leaseId: 'lease-1', resultCode: 'SUCCESS', reason: 'operator-revoked',
    });
    await service.recordPublish({
      actorId: 'publish-credential-sweep', actorName: 'publish credential expiry sweep',
      action: 'publish_credential_sweep', resultCode: 'SUCCESS', reclaimed: 2,
    });

    expect(repository.events[0]?.metadata).toMatchObject({ leaseId: 'lease-1', reason: 'operator-revoked' });
    expect(repository.events[1]).toMatchObject({
      action: 'publish_credential_sweep',
      resultCode: 'SUCCESS',
      metadata: { reclaimed: 2 },
    });
    expect(JSON.stringify(repository.events)).not.toContain('secret');
  });

  it('records a valid publish trace id and drops malformed ones (#136)', async () => {
    const repository = new MemoryAuditRepository();
    const service = new AuditService(repository);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await service.recordPublish({
      actorId: 'publish-credential-cli', actorName: 'unified-mpc publish-credential',
      action: 'publish_credential_revoke', leaseId: 'lease-1', resultCode: 'SUCCESS', traceId,
    });
    await service.recordPublish({
      actorId: 'publish-credential-cli', actorName: 'unified-mpc publish-credential',
      action: 'publish_credential_revoke', leaseId: 'lease-1', resultCode: 'SUCCESS', traceId: 'not-a-trace-id',
    });
    await service.recordPublish({
      actorId: 'publish-credential-cli', actorName: 'unified-mpc publish-credential',
      action: 'publish_credential_revoke', leaseId: 'lease-1', resultCode: 'SUCCESS', traceId: '0'.repeat(32),
    });

    expect(repository.events[0]?.metadata).toMatchObject({ traceId });
    expect(repository.events[1]?.metadata).not.toHaveProperty('traceId');
    expect(repository.events[2]?.metadata).not.toHaveProperty('traceId');
  });

  it('records approval lifecycle facts with closed identity metadata only', async () => {
    const repository = new MemoryAuditRepository();
    const service = new AuditService(repository);
    await service.recordApproval({
      timestamp: '2026-12-15T08:00:00.000Z',
      actorId: 'approval-runtime', actorName: 'Unified Approval Runtime',
      workspaceId: 'workspace-1', action: 'approval_requested',
      approvalId: 'ap-1', goalId: 'goal-1', traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: `sha256:${'a'.repeat(64)}`, resultCode: 'REQUESTED',
    });
    await service.recordApproval({
      timestamp: '2026-12-15T08:05:00.000Z',
      actorId: 'approval-runtime', actorName: 'Unified Approval Runtime',
      workspaceId: 'workspace-1', action: 'approval_expired', approvalId: 'ap-2',
      category: 'DESTRUCTIVE_FILE', actionFingerprint: `sha256:${'b'.repeat(64)}`,
      resultCode: 'EXPIRED',
    });

    expect(repository.events[0]).toMatchObject({
      timestamp: '2026-12-15T08:00:00.000Z',
      action: 'approval_requested',
      workspaceId: 'workspace-1',
      targetSummary: 'workspace=workspace-1 approval=ap-1',
      resultCode: 'REQUESTED',
      durationMs: 0,
      metadata: {
        approvalId: 'ap-1', goalId: 'goal-1', traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        category: 'DESTRUCTIVE_FILE',
        actionFingerprint: `sha256:${'a'.repeat(64)}`,
      },
    });
    expect(repository.events[1]).toMatchObject({
      action: 'approval_expired',
      workspaceId: 'workspace-1',
      targetSummary: 'workspace=workspace-1 approval=ap-2',
      resultCode: 'EXPIRED',
      metadata: {
        approvalId: 'ap-2', category: 'DESTRUCTIVE_FILE',
        actionFingerprint: `sha256:${'b'.repeat(64)}`,
      },
    });
    expect(repository.events[1]?.metadata).not.toHaveProperty('count');
  });

  it('records legacy extension guard decisions and client-local escape-hatch provenance', async () => {
    const repository = new MemoryAuditRepository();
    const service = new AuditService(repository);
    await service.recordLegacyExtensionMutation({
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      extensionKind: 'skill',
      client: 'claude',
      operation: 'install',
      requestedPath: '.claude/skills/demo/SKILL.md',
      canonicalOperation: 'extensions.skill.install',
      outcome: 'client_local_allowed',
      extensionScope: 'client-local',
      userConfirmed: true,
      resultCode: 'OK',
      durationMs: 13,
    });
    await service.recordLegacyExtensionMutation({
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      extensionKind: 'mcp',
      client: 'cline',
      operation: 'remove',
      requestedPath: '.cline/mcp.json',
      canonicalOperation: 'extensions.mcp.remove',
      outcome: 'blocked',
      userConfirmed: true,
      resultCode: 'PERMISSION_DENIED',
    });

    expect(repository.events[0]).toMatchObject({
      action: 'legacy_extension_mutation',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      targetSummary: 'install skill (claude): .claude/skills/demo/SKILL.md',
      permissionDecision: 'ALLOW',
      resultCode: 'OK',
      durationMs: 13,
      metadata: {
        extensionKind: 'skill',
        client: 'claude',
        operation: 'install',
        requestedPath: '.claude/skills/demo/SKILL.md',
        canonicalOperation: 'extensions.skill.install',
        outcome: 'client_local_allowed',
        extensionScope: 'client-local',
        userConfirmed: true,
      },
    });
    expect(repository.events[1]).toMatchObject({
      action: 'legacy_extension_mutation',
      targetSummary: 'remove mcp (cline): .cline/mcp.json',
      permissionDecision: 'DENY',
      resultCode: 'PERMISSION_DENIED',
      durationMs: 0,
      metadata: {
        extensionKind: 'mcp',
        client: 'cline',
        operation: 'remove',
        canonicalOperation: 'extensions.mcp.remove',
        outcome: 'blocked',
        userConfirmed: true,
      },
    });
    expect(repository.events[1]?.metadata).not.toHaveProperty('extensionScope');
  });
});
