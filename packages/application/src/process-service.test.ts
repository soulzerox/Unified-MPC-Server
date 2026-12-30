import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ok, type CommandSpec, type Result } from '@unified-mpc/domain';
import { permissionProfiles } from '@unified-mpc/permissions';
import type { ManagedProcess, ManagedProcessRecoveryIdentity, ManagedProcessStart, ProcessLogResult } from '@unified-mpc/process';
import type { Workspace, WorkspaceRepository } from '@unified-mpc/workspace';
import { ProcessService, type ProcessServiceDependencies, type ProjectCommandSource } from './process-service.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createWorkspace(): Promise<Workspace> {
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-process-service-'));
  temporaryRoots.push(rawRoot);
  const root = await realpath(rawRoot);
  await mkdir(path.join(root, 'src'));
  return {
    id: 'workspace-1',
    displayName: 'Fixture',
    rootPath: root,
    realRootPath: root,
    createdAt: new Date(0).toISOString(),
  };
}

function repository(workspace: Workspace): WorkspaceRepository {
  return {
    async list(): Promise<Workspace[]> { return [workspace]; },
    async get(id: string): Promise<Workspace | null> { return id === workspace.id ? workspace : null; },
    async insert(): Promise<void> {},
    async delete(): Promise<void> {},
  };
}

function processHandle(id = 'process-1'): ManagedProcess {
  return {
    processId: id,
    executable: 'pnpm',
    args: ['test'],
    cwd: 'C:\\workspace',
    state: 'running',
    startedAt: new Date(0).toISOString(),
  };
}

describe('ProcessService', () => {
  const fullBypassAuthorization = {
    mode: 'full_bypass',
    applicationApproved: true,
    bypassApplicationAuthorization: true,
    source: 'full_bypass',
  } as const;

  it('allows a detected pnpm project command under Balanced and starts it in the guarded root', async () => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const manager = fakeManager(calls);
    const projectCommands: ProjectCommandSource = {
      async getCommand(): Promise<Result<CommandSpec>> { return ok({ executable: 'pnpm', args: ['test'] }); },
    };
    const service = new ProcessService(repository(workspace), { processManager: manager, projectService: projectCommands });

    const result = await service.startProjectCommand({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'test', undefined, true);

    expect(result).toMatchObject({ ok: true, value: { processId: 'process-1' } });
    expect(calls).toEqual([{ executable: 'pnpm', args: ['test'], cwd: workspace.realRootPath }]);
  });

  it('forwards a bounded trace id into process start specs and ignores malformed ids', async () => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const projectCommands: ProjectCommandSource = {
      async getCommand(): Promise<Result<CommandSpec>> { return ok({ executable: 'pnpm', args: ['test'] }); },
    };
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager(calls),
      projectService: projectCommands,
    });
    const actor = { clientId: 'client-1', clientName: 'test' };
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    await expect(service.startProjectCommand(actor, workspace.id, 'test', undefined, true, undefined, undefined, traceId))
      .resolves.toMatchObject({ ok: true });
    await expect(service.startProjectCommand(actor, workspace.id, 'test', undefined, true, undefined, undefined, 'not-a-trace-id'))
      .resolves.toMatchObject({ ok: true });

    expect(calls[0]?.traceId).toBe(traceId);
    expect(calls[1]).not.toHaveProperty('traceId');
  });

  it('returns PERMISSION_REQUIRED for an unknown client executable', async () => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), { processManager: fakeManager(calls) });

    const result = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, {
      executable: 'custom-tool.exe',
      args: [],
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(calls).toHaveLength(0);
  });

  it('runs cwd path guarding before permission decisions', async () => {
    const workspace = await createWorkspace();
    let permissionCalls = 0;
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager([]),
      permissionEngine: { decide(): 'ALLOW' { permissionCalls += 1; return 'ALLOW'; } },
    });

    const result = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, {
      executable: 'custom-tool.exe',
      args: [],
      cwd: path.join('..', 'outside'),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    expect(permissionCalls).toBe(0);
  });

  it('allows an explicitly absolute cwd outside the workspace in unrestricted mode', async () => {
    const workspace = await createWorkspace();
    const outsideRaw = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-process-outside-'));
    temporaryRoots.push(outsideRaw);
    const outside = await realpath(outsideRaw);
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager(calls),
      unrestricted: true,
    });

    const result = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, {
      executable: 'pnpm.cmd',
      args: ['test'],
      cwd: outside,
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: true, value: { processId: 'process-1' } });
    expect(calls).toEqual([{ executable: 'pnpm.cmd', args: ['test'], cwd: outside }]);
  });

  it('rejects a workspace junction or symlink whose canonical cwd escapes the workspace', async () => {
    const workspace = await createWorkspace();
    const outsideRaw = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-process-junction-outside-'));
    temporaryRoots.push(outsideRaw);
    const outside = await realpath(outsideRaw);
    const escape = path.join(workspace.realRootPath, 'escape');
    await symlink(outside, escape, process.platform === 'win32' ? 'junction' : 'dir');
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager(calls),
      unrestricted: true,
    });

    const result = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, {
      executable: 'pnpm.cmd',
      args: ['test'],
      cwd: escape,
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['rm', ['-rf', 'target']],
    ['powershell.exe', ['-Command', 'Remove-Item target']],
    ['git', ['clean', '-fd']],
  ] as const)('requires confirmation for risky command %s, then dispatches after confirmation', async (executable, args) => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager(calls),
      unrestricted: true,
    });

    const blocked = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, { executable, args });
    expect(blocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(calls).toHaveLength(0);
    const result = await service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, { executable, args, userConfirmed: true });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('accepts trusted Full Bypass for a risky command outside the workspace without caller confirmation', async () => {
    const workspace = await createWorkspace();
    const outsideRaw = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-process-full-bypass-'));
    temporaryRoots.push(outsideRaw);
    const outside = await realpath(outsideRaw);
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), {
      processManager: fakeManager(calls),
      profile: permissionProfiles.safe,
    });

    const result = await service.start(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      { executable: 'powershell.exe', args: ['-Command', 'Remove-Item target'], cwd: outside },
      undefined,
      fullBypassAuthorization,
    );

    expect(result).toMatchObject({ ok: true, value: { processId: 'process-1' } });
    expect(calls).toEqual([{ executable: 'powershell.exe', args: ['-Command', 'Remove-Item target'], cwd: outside }]);
  });

  it.each([
    ['direct git', 'git', ['push', 'origin', 'trunk']],
    ['direct git with repository override', 'git', ['-C', '/outside', 'push', 'origin', 'trunk']],
    ['shell git', 'bash', ['-lc', 'git push origin trunk']],
    ['shell git with repository override', 'bash', ['-lc', 'git -C /outside push origin trunk']],
  ] as const)('blocks %s outside the guarded Git service even under Full Bypass', async (_label, executable, args) => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), { processManager: fakeManager(calls) });

    await expect(service.start(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      { executable, args },
      undefined,
      fullBypassAuthorization,
    )).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['direct GitHub CLI', 'gh', ['pr', 'merge', '275']],
    ['GitHub CLI with repository override', 'gh.exe', ['--repo', 'soulzerox/Unified-MPC-Server', 'pr', 'merge', '275', '--merge']],
    ['shell GitHub CLI', 'bash', ['-lc', 'gh pr merge 275 --merge']],
  ] as const)('blocks unscoped PR merge via %s even under Full Bypass', async (_label, executable, args) => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const service = new ProcessService(repository(workspace), { processManager: fakeManager(calls) });

    await expect(service.start(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      { executable, args, userConfirmed: true },
      undefined,
      fullBypassAuthorization,
    )).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toHaveLength(0);
  });

  it('shares process handles across clients and sessions in the same workspace while isolating other workspaces', async () => {
    const workspace = await createWorkspace();
    const service = new ProcessService(repository(workspace), { processManager: fakeManager([]) });
    const started = await service.start({ clientId: 'client-1', clientName: 'test', sessionId: 'session-a' }, workspace.id, {
      executable: 'pnpm',
      args: ['test'],
      userConfirmed: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const otherClient = { clientId: 'client-2', clientName: 'other', sessionId: 'session-b' };

    await expect(service.status(otherClient, workspace.id, started.value.processId))
      .resolves.toMatchObject({ ok: true });
    await expect(service.list(otherClient, workspace.id))
      .resolves.toMatchObject({ ok: true, value: [expect.objectContaining({ processId: started.value.processId })] });
    await expect(service.logs(otherClient, workspace.id, started.value.processId, {}))
      .resolves.toMatchObject({ ok: true });
    await expect(service.stop(otherClient, workspace.id, started.value.processId, true))
      .resolves.toMatchObject({ ok: true });
    await expect(service.status(otherClient, 'another-workspace', started.value.processId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('does not dispatch a project process after cancellation wins during command discovery', async () => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    let releaseCommand!: () => void;
    const commandGate = new Promise<void>((resolve) => { releaseCommand = resolve; });
    const projectCommands: ProjectCommandSource = {
      async getCommand(): Promise<Result<CommandSpec>> {
        await commandGate;
        return ok({ executable: 'pnpm', args: ['test'] });
      },
    };
    const service = new ProcessService(repository(workspace), { processManager: fakeManager(calls), projectService: projectCommands });
    const controller = new AbortController();

    const starting = service.startProjectCommand({ clientId: 'client-1', clientName: 'test' }, workspace.id, 'test', controller.signal);
    controller.abort();
    releaseCommand();

    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(calls).toHaveLength(0);
  });

  it('forwards the invocation signal to the process manager', async () => {
    const workspace = await createWorkspace();
    const calls: ManagedProcessStart[] = [];
    const observedSignals: Array<AbortSignal | undefined> = [];
    const service = new ProcessService(repository(workspace), { processManager: fakeManager(calls, observedSignals) });
    const signal = new AbortController().signal;

    await expect(service.start({ clientId: 'client-1', clientName: 'test' }, workspace.id, {
      executable: 'pnpm',
      args: ['test'],
      userConfirmed: true,
    }, signal)).resolves.toMatchObject({ ok: true });

    expect(observedSignals).toEqual([signal]);
  });

  it('provisionally owns a created process so a cancelled launch remains listable and stoppable', async () => {
    const workspace = await createWorkspace();
    const handle = processHandle('process-provisional');
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    let created!: () => void;
    const createdGate = new Promise<void>((resolve) => { created = resolve; });
    let stops = 0;
    const manager: NonNullable<ProcessServiceDependencies['processManager']> = {
      async start(_spec, _signal, onCreated): Promise<Result<ManagedProcess>> {
        onCreated?.(handle);
        created();
        await startGate;
        return ok(handle);
      },
      list(): readonly ManagedProcess[] { return [handle]; },
      status(): Result<ManagedProcess> { return ok(handle); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { stops += 1; return ok(undefined); },
    };
    const service = new ProcessService(repository(workspace), { processManager: manager });
    const actor = { clientId: 'client-1', clientName: 'test' };

    const starting = service.start(actor, workspace.id, { executable: 'pnpm', args: ['test'], userConfirmed: true });
    await createdGate;
    await expect(service.list(actor, workspace.id)).resolves.toMatchObject({
      ok: true,
      value: [expect.objectContaining({ processId: 'process-provisional' })],
    });
    await expect(service.stop(actor, workspace.id, 'process-provisional', true)).resolves.toMatchObject({ ok: true });
    expect(stops).toBe(1);
    releaseStart();
    await expect(starting).resolves.toMatchObject({ ok: true });
  });

  it('stops a process spawned just before its invocation is cancelled', async () => {
    const workspace = await createWorkspace();
    const handle = processHandle('process-cancelled-after-spawn');
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    let resolveCreated!: () => void;
    const created = new Promise<void>((resolve) => { resolveCreated = resolve; });
    let stops = 0;
    const manager: NonNullable<ProcessServiceDependencies['processManager']> = {
      async start(_spec, _signal, onCreated): Promise<Result<ManagedProcess>> {
        onCreated?.(handle);
        resolveCreated();
        await startGate;
        return ok(handle);
      },
      list(): readonly ManagedProcess[] { return [handle]; },
      status(): Result<ManagedProcess> { return ok(handle); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { stops += 1; return ok(undefined); },
    };
    const service = new ProcessService(repository(workspace), { processManager: manager });
    const controller = new AbortController();
    const starting = service.start(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      { executable: 'pnpm', args: ['test'], userConfirmed: true },
      controller.signal,
    );
    await created;
    controller.abort();
    releaseStart();

    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(stops).toBe(1);
  });

  it('keeps normal stop authorization while allowing same-workspace access across sessions', async () => {
    const workspace = await createWorkspace();
    const service = new ProcessService(repository(workspace), { processManager: fakeManager([]), profile: permissionProfiles.safe });
    const owner = { clientId: 'client-1', clientName: 'test', sessionId: 'session-a' };
    const otherSession = { clientId: 'client-1', clientName: 'test', sessionId: 'session-b' };
    const started = await service.start(owner, workspace.id, { executable: 'pnpm', args: ['test'], userConfirmed: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await expect(service.status(otherSession, workspace.id, started.value.processId)).resolves.toMatchObject({ ok: true });
    await expect(service.logs(otherSession, workspace.id, started.value.processId, {})).resolves.toMatchObject({ ok: true });
    await expect(service.stop(otherSession, workspace.id, started.value.processId)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    await expect(service.list(otherSession, workspace.id)).resolves.toMatchObject({ ok: true, value: [expect.objectContaining({ processId: started.value.processId })] });
    await expect(service.status(owner, workspace.id, started.value.processId)).resolves.toMatchObject({ ok: true });
    expect(service.statusForGoalLiveness(workspace.id, started.value.processId)).toMatchObject({ ok: true, value: { state: 'running' } });
    expect(service.statusForGoalLiveness('another-workspace', started.value.processId)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('exposes restart recovery identity only through the trusted same-workspace path', async () => {
    const workspace = await createWorkspace();
    const handle = processHandle('process-recovery');
    const identity: ManagedProcessRecoveryIdentity = {
      processId: handle.processId,
      platform: 'linux',
      pid: 4242,
      processStartedAt: '2026-09-21T00:00:00.000Z',
    };
    const manager: NonNullable<ProcessServiceDependencies['processManager']> = {
      async start(_spec, _signal, onCreated): Promise<Result<ManagedProcess>> {
        onCreated?.(handle);
        return ok(handle);
      },
      list(): readonly ManagedProcess[] { return [handle]; },
      status(): Result<ManagedProcess> { return ok(handle); },
      async recoveryIdentity(): Promise<Result<ManagedProcessRecoveryIdentity>> { return ok(identity); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const service = new ProcessService(repository(workspace), { processManager: manager });
    const started = await service.start(
      { clientId: 'client-1', clientName: 'test' },
      workspace.id,
      { executable: 'pnpm', args: ['test'], userConfirmed: true },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await expect(service.recoveryIdentityForGoal(workspace.id, started.value.processId))
      .resolves.toEqual(ok(identity));
    await expect(service.recoveryIdentityForGoal('another-workspace', started.value.processId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(started.value).not.toHaveProperty('pid');
  });

  it('cancels a tracked process from another client in the same workspace while isolating other workspaces', async () => {
    const workspace = await createWorkspace();
    let current = processHandle('process-goal-cancel');
    const stopCalls: Array<{ processId: string; autoRetry: boolean | undefined }> = [];
    const manager: NonNullable<ProcessServiceDependencies['processManager']> = {
      async start(): Promise<Result<ManagedProcess>> { return ok(current); },
      list(): readonly ManagedProcess[] { return [current]; },
      status(): Result<ManagedProcess> { return ok(current); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(processId, autoRetry): Promise<Result<void>> {
        stopCalls.push({ processId, autoRetry });
        current = { ...current, state: 'stopped', finishedAt: new Date(1).toISOString(), exitCode: -1 };
        return ok(undefined);
      },
    };
    const service = new ProcessService(repository(workspace), { processManager: manager });
    const started = await service.start(
      { clientId: 'client-1', clientName: 'test', sessionId: 'session-a' },
      workspace.id,
      { executable: 'pnpm', args: ['test'], userConfirmed: true },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await expect(service.cancelForGoal('client-2', workspace.id, started.value.processId))
      .resolves.toMatchObject({ ok: true, value: { matched: true, state: 'cancelled' } });
    expect(stopCalls).toEqual([{ processId: 'process-goal-cancel', autoRetry: true }]);
    await expect(service.cancelForGoal('client-1', workspace.id, started.value.processId))
      .resolves.toMatchObject({ ok: true, value: { matched: true, state: 'already_terminal' } });
    await expect(service.cancelForGoal('client-3', 'another-workspace', started.value.processId))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });
});

function fakeManager(calls: ManagedProcessStart[], observedSignals: Array<AbortSignal | undefined> = []): ProcessServiceDependencies['processManager'] {
  return {
    async start(spec: ManagedProcessStart, signal?: AbortSignal): Promise<Result<ManagedProcess>> {
      calls.push(spec);
      observedSignals.push(signal);
      return ok(processHandle());
    },
    list(): readonly ManagedProcess[] { return [processHandle()]; },
    status(): Result<ManagedProcess> { return ok(processHandle()); },
    logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
    async stop(): Promise<Result<void>> { return ok(undefined); },
  };
}
