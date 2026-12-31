import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import type { CodexRunAuditInput } from '@unified-mpc/audit';
import { permissionProfiles } from '@unified-mpc/permissions';
import type { ManagedProcess, ManagedProcessRecoveryIdentity, ProcessLogResult } from '@unified-mpc/process';
import type { Workspace, WorkspaceRepository } from '@unified-mpc/workspace';
import type { CodexStatus } from '@unified-mpc/codex';
import { CodexService, type CodexAdapterPort } from './codex-service.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('CodexService', () => {
  it('requires EXECUTE permission before starting a Codex task and audits only metadata', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const audit = { calls: [] as string[], async recordCodexRun(input: { codexTaskId: string; instruction: string }): Promise<void> { this.calls.push(`${input.codexTaskId}:${input.instruction}`); } };
    const service = new CodexService(repository(workspace), { adapter, auditService: audit, profile: permissionProfiles.balanced, taskIdFactory: (): string => 'codex-task-1' });

    const result = await service.run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'review this workspace', undefined, true);

    expect(result).toMatchObject({ ok: true, value: { codexTaskId: 'codex-task-1', processId: 'process-1' } });
    expect(adapter.starts).toEqual([{ cwd: workspace.realRootPath, instruction: 'review this workspace' }]);
    expect(audit.calls).toHaveLength(1);
    expect(audit.calls[0]).toContain('codex-task-1:review this workspace');
  });

  it('records only a valid invoking trace id on the Codex audit row', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const audits: CodexRunAuditInput[] = [];
    const service = new CodexService(repository(workspace), {
      adapter,
      auditService: { recordCodexRun: async (input: CodexRunAuditInput): Promise<void> => { audits.push(input); } },
      profile: permissionProfiles.balanced,
      taskIdFactory: (): string => 'codex-trace',
    });
    const actor = { clientId: 'client-1', clientName: 'test' };
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;

    await expect(service.run(actor, workspace.id, 'review', undefined, true, undefined, 'workspace-write', traceId, traceparent))
      .resolves.toMatchObject({ ok: true });
    await expect(service.run(actor, workspace.id, 'review', undefined, true, undefined, 'workspace-write', 'not-a-trace-id', 'not-a-traceparent'))
      .resolves.toMatchObject({ ok: true });

    expect(audits).toHaveLength(2);
    expect(audits[0]?.traceId).toBe(traceId);
    expect(audits[1]).not.toHaveProperty('traceId');
    expect(adapter.starts[0]).toMatchObject({ traceId, traceparent });
    expect(adapter.starts[1]).not.toHaveProperty('traceId');
    expect(adapter.starts[1]).not.toHaveProperty('traceparent');
  });

  it('returns PERMISSION_REQUIRED under Safe without starting or auditing a task', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const audit = { calls: 0, async recordCodexRun(): Promise<void> { this.calls += 1; } };
    const result = await new CodexService(repository(workspace), { adapter, auditService: audit, profile: permissionProfiles.safe })
      .run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'review this workspace');

    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(adapter.starts).toHaveLength(0);
    expect(audit.calls).toBe(0);
  });

  it('accepts trusted Full Bypass authorization without rewriting caller confirmation', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const service = new CodexService(repository(workspace), { adapter, profile: permissionProfiles.safe });
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(service.run(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      'review this workspace',
      undefined,
      false,
      authorization,
    )).resolves.toMatchObject({ ok: true, value: { processId: 'process-1' } });
    expect(adapter.starts).toEqual([{ cwd: workspace.realRootPath, instruction: 'review this workspace' }]);
  });

  it('reads the current permission profile for later Codex tasks', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    let profile = permissionProfiles.safe;
    const service = new CodexService(repository(workspace), {
      adapter,
      profileProvider: (): typeof profile => profile,
    });

    await expect(service.run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'blocked first'))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    profile = permissionProfiles.balanced;
    await expect(service.run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'allowed second', undefined, true))
      .resolves.toMatchObject({ ok: true, value: { processId: 'process-1' } });
  });

  it('exposes bounded task status/logs and cancellation only to the owning client', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const service = new CodexService(repository(workspace), { adapter, taskIdFactory: (): string => 'codex-task-1' });
    const started = await service.run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'review this workspace', undefined, true);
    if (!started.ok) throw new Error('Codex task did not start');

    await expect(service.taskStatus({ clientId: 'client-1', clientName: 'test' }, workspace.id, started.value.codexTaskId))
      .resolves.toMatchObject({ ok: true, value: { processId: 'process-1' } });
    await expect(service.taskLogs({ clientId: 'client-1', clientName: 'test' }, workspace.id, started.value.codexTaskId, { tailLines: 20 }))
      .resolves.toMatchObject({ ok: true, value: { entries: [] } });
    await expect(service.stop({ clientId: 'client-2', clientName: 'other' }, workspace.id, started.value.codexTaskId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    await expect(service.stop({ clientId: 'client-1', clientName: 'test' }, workspace.id, started.value.codexTaskId, true))
      .resolves.toMatchObject({ ok: true });
  });

  it('stops a Codex process with verified retry when cancellation races its launch response', async () => {
    const workspace = await createWorkspace();
    const controller = new AbortController();
    const stopCalls: Array<{ processId: string; autoRetry: boolean | undefined }> = [];
    const adapter = fakeAdapter();
    adapter.start = async (cwd, instruction): Promise<Result<ManagedProcess>> => {
      controller.abort();
      return ok({ processId: 'process-race', executable: 'codex', args: ['exec', instruction], cwd, state: 'running', startedAt: new Date(0).toISOString() });
    };
    adapter.stop = async (processId, autoRetry): Promise<Result<void>> => {
      stopCalls.push({ processId, autoRetry });
      return ok(undefined);
    };
    const service = new CodexService(repository(workspace), { adapter });

    await expect(service.run({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'review', controller.signal, true))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(stopCalls).toEqual([{ processId: 'process-race', autoRetry: true }]);
  });

  it('lists and authorizes a provisionally created Codex task before start settles', async () => {
    const workspace = await createWorkspace();
    const handle: ManagedProcess = {
      processId: 'process-provisional',
      executable: 'codex',
      args: ['exec', 'review'],
      cwd: workspace.realRootPath,
      state: 'termination_unverified',
      startedAt: new Date(0).toISOString(),
      error: 'Process termination could not be verified',
    };
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    let created!: () => void;
    const createdGate = new Promise<void>((resolve) => { created = resolve; });
    let stops = 0;
    const adapter = fakeAdapter();
    adapter.start = async (_cwd, _instruction, _signal, onCreated): Promise<Result<ManagedProcess>> => {
      onCreated?.(handle);
      created();
      await startGate;
      return ok(handle);
    };
    adapter.statusProcess = (): Result<ManagedProcess> => ok(handle);
    adapter.stop = async (): Promise<Result<void>> => { stops += 1; return ok(undefined); };
    const service = new CodexService(repository(workspace), { adapter, taskIdFactory: (): string => 'codex-provisional' });
    const actor = { clientId: 'client-1', clientName: 'test' };

    const starting = service.run(actor, workspace.id, 'review', undefined, true);
    await createdGate;
    await expect(service.list(actor, workspace.id)).resolves.toMatchObject({
      ok: true,
      value: [{ codexTaskId: 'codex-provisional', process: { processId: 'process-provisional', state: 'termination_unverified' } }],
    });
    await expect(service.stop(actor, workspace.id, 'codex-provisional', true)).resolves.toMatchObject({ ok: true });
    expect(stops).toBe(1);
    releaseStart();
    await expect(starting).resolves.toMatchObject({ ok: true, value: { codexTaskId: 'codex-provisional' } });
  });

  it('shares Codex task handles across clients and sessions in the same workspace while isolating other workspaces', async () => {
    const workspace = await createWorkspace();
    const service = new CodexService(repository(workspace), { adapter: fakeAdapter(), taskIdFactory: (): string => 'codex-session-task' });
    const owner = { clientId: 'client-1', clientName: 'test', sessionId: 'session-a' };
    const otherClient = { clientId: 'client-2', clientName: 'other', sessionId: 'session-b' };
    const started = await service.run(owner, workspace.id, 'review', undefined, true);
    if (!started.ok) throw new Error('Codex task did not start');

    await expect(service.taskStatus(otherClient, workspace.id, started.value.codexTaskId)).resolves.toMatchObject({ ok: true });
    await expect(service.list(otherClient, workspace.id)).resolves.toMatchObject({ ok: true, value: [expect.objectContaining({ codexTaskId: started.value.codexTaskId })] });
    await expect(service.taskLogs(otherClient, workspace.id, started.value.codexTaskId, {})).resolves.toMatchObject({ ok: true });
    await expect(service.stop(otherClient, workspace.id, started.value.codexTaskId, true)).resolves.toMatchObject({ ok: true });
    await expect(service.taskStatus(otherClient, 'another-workspace', started.value.codexTaskId)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(service.statusForGoalLiveness(workspace.id, started.value.codexTaskId)).toMatchObject({ ok: true, value: { state: 'running' } });
    expect(service.statusForGoalLiveness('another-workspace', started.value.codexTaskId)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('exposes delegated restart identity only through the trusted same-workspace path', async () => {
    const workspace = await createWorkspace();
    const adapter = fakeAdapter();
    const identity: ManagedProcessRecoveryIdentity = {
      processId: 'process-1',
      platform: 'linux',
      pid: 4242,
      processStartedAt: '2026-09-21T00:00:00.000Z',
    };
    adapter.recoveryIdentity = async (): Promise<Result<ManagedProcessRecoveryIdentity>> => ok(identity);
    const service = new CodexService(repository(workspace), { adapter, taskIdFactory: (): string => 'codex-recovery' });
    const started = await service.run(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      'review',
      undefined,
      true,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(started.value).not.toHaveProperty('pid');
    await expect(service.recoveryIdentityForGoal(workspace.id, started.value.codexTaskId))
      .resolves.toEqual(ok(identity));
    await expect(service.recoveryIdentityForGoal('another-workspace', started.value.codexTaskId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('cancels a tracked Codex task from another client in the same workspace while isolating other workspaces', async () => {
    const workspace = await createWorkspace();
    let current: ManagedProcess = {
      processId: 'process-1', executable: 'codex', args: [], cwd: workspace.realRootPath,
      state: 'running', startedAt: new Date(0).toISOString(),
    };
    const stopCalls: Array<{ processId: string; autoRetry: boolean | undefined }> = [];
    const adapter = fakeAdapter();
    adapter.statusProcess = (): Result<ManagedProcess> => ok(current);
    adapter.stop = async (processId, autoRetry): Promise<Result<void>> => {
      stopCalls.push({ processId, autoRetry });
      current = { ...current, state: 'stopped', finishedAt: new Date(1).toISOString(), exitCode: -1 };
      return ok(undefined);
    };
    const service = new CodexService(repository(workspace), { adapter, taskIdFactory: (): string => 'codex-goal-cancel' });
    const started = await service.run(
      { clientId: 'client-1', clientName: 'test', sessionId: 'session-a' },
      workspace.id,
      'review',
      undefined,
      true,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await expect(service.cancelForGoal('client-2', workspace.id, started.value.codexTaskId))
      .resolves.toMatchObject({ ok: true, value: { matched: true, state: 'cancelled' } });
    expect(stopCalls).toEqual([{ processId: 'process-1', autoRetry: true }]);
    await expect(service.cancelForGoal('client-1', workspace.id, started.value.codexTaskId))
      .resolves.toMatchObject({ ok: true, value: { matched: true, state: 'already_terminal' } });
    await expect(service.cancelForGoal('client-3', 'another-workspace', started.value.codexTaskId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });
});

async function createWorkspace(): Promise<Workspace> {
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-codex-service-'));
  roots.push(rawRoot);
  const root = await realpath(rawRoot);
  await mkdir(path.join(root, 'src'));
  return { id: 'workspace-1', displayName: 'Fixture', rootPath: root, realRootPath: root, createdAt: new Date(0).toISOString() };
}

function repository(workspace: Workspace): WorkspaceRepository {
  return { async list(): Promise<Workspace[]> { return [workspace]; }, async get(id: string): Promise<Workspace | null> { return id === workspace.id ? workspace : null; }, async insert(): Promise<void> {}, async delete(): Promise<void> {} };
}

function fakeAdapter(): CodexAdapterPort & { starts: { cwd: string; instruction: string; traceId?: string; traceparent?: string }[] } {
  const starts: { cwd: string; instruction: string; traceId?: string; traceparent?: string }[] = [];
  return {
    starts,
    async status(): Promise<Result<CodexStatus>> { return ok({ installed: true, executablePath: 'C:\\tools\\codex.exe', version: '0.42.1', capabilities: ['exec'] }); },
    async start(cwd, instruction, _signal, _onCreated, _sandboxMode, traceId, traceparent): Promise<Result<ManagedProcess>> {
      starts.push({
        cwd,
        instruction,
        ...(traceId === undefined ? {} : { traceId }),
        ...(traceparent === undefined ? {} : { traceparent }),
      });
      return ok({ processId: 'process-1', executable: 'codex', args: ['exec', instruction], cwd, state: 'running', startedAt: new Date(0).toISOString() });
    },
    statusProcess(): Result<ManagedProcess> { return ok({ processId: 'process-1', executable: 'codex', args: [], cwd: 'C:\\workspace', state: 'running', startedAt: new Date(0).toISOString() }); },
    logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
    async stop(): Promise<Result<void>> { return ok(undefined); },
  };
}
