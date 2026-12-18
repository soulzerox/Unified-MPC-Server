import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceInfoService } from './workspace-info-service.js';
import { WorkspaceService, type Workspace, type WorkspaceRepository } from '@unified-mpc/workspace';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('WorkspaceInfoService.register', () => {
  it('registers an explicit absolute project without an automatically generated machine root', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-register-direct-'));
    temporaryRoots.push(projectRoot);
    const projectRealRoot = await realpath(projectRoot);

    const store = new Map<string, Workspace>();
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> { return [...store.values()]; },
      async get(id: string): Promise<Workspace | null> { return store.get(id) ?? null; },
      async insert(workspace: Workspace): Promise<void> { store.set(workspace.id, workspace); },
      async delete(id: string): Promise<void> { store.delete(id); },
    };
    const service = new WorkspaceInfoService(repository, new WorkspaceService(repository));
    const actor = { clientId: 't', clientName: 't' };

    const registered = await service.register(actor, { path: projectRoot });

    expect(registered).toMatchObject({
      ok: true,
      value: { kind: 'project', realRootPath: projectRealRoot },
    });
    expect([...store.values()].some((entry) => /^[A-Za-z]:\\$/.test(entry.rootPath))).toBe(false);
  });

  it('registers a project under whichever drive-root machine root owns it and is idempotent', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-register-'));
    temporaryRoots.push(projectRoot);
    const machineRoot = path.parse(projectRoot).root;
    if (!/^[A-Za-z]:\\$/.test(machineRoot)) return;

    const store = new Map<string, Workspace>();
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> { return [...store.values()]; },
      async get(id: string): Promise<Workspace | null> { return store.get(id) ?? null; },
      async insert(workspace: Workspace): Promise<void> { store.set(workspace.id, workspace); },
      async delete(id: string): Promise<void> { store.delete(id); },
    };
    const workspaceService = new WorkspaceService(repository);
    const machine = await workspaceService.add(`Local Disk ${machineRoot[0]}:`, machineRoot);
    expect(machine.ok).toBe(true);
    if (!machine.ok) return;

    const service = new WorkspaceInfoService(repository, workspaceService);
    const actor = { clientId: 't', clientName: 't' };
    const first = await service.register(actor, { parentWorkspaceId: machine.value.id, path: projectRoot });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.kind).toBe('project');

    const second = await service.register(actor, { parentWorkspaceId: machine.value.id, path: projectRoot });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.id).toBe(first.value.id);

    const alternateDrive = machineRoot[0]?.toUpperCase() === 'Z' ? 'Y' : 'Z';
    const outside = await service.register(actor, {
      parentWorkspaceId: machine.value.id,
      path: `${alternateDrive}:\\outside-unified-mpc`,
    });
    expect(outside).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('classifies every drive root as machine_root without a special drive letter', async () => {
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> {
        return [{
          id: 'c-root',
          displayName: 'Local Disk C:',
          rootPath: 'C:\\',
          realRootPath: 'C:\\',
          createdAt: new Date(0).toISOString(),
        }];
      },
      async get(): Promise<Workspace | null> { return null; },
      async insert(): Promise<void> {},
      async delete(): Promise<void> {},
    };
    const listed = await new WorkspaceInfoService(repository, undefined, false, 'win32').list({ clientId: 't', clientName: 't' });
    expect(listed).toMatchObject({ ok: true, value: [{ kind: 'machine_root' }] });
  });

  it('reports temporary and inspection lifecycle kinds distinctly from projects', async () => {
    const entries: Workspace[] = [
      { id: 'temporary', displayName: 'Temporary', rootPath: '/tmp/a', realRootPath: '/tmp/a', createdAt: new Date(0).toISOString(), lifecycleKind: 'temporary' },
      { id: 'inspection', displayName: 'Inspection', rootPath: '/tmp/b', realRootPath: '/tmp/b', createdAt: new Date(0).toISOString(), lifecycleKind: 'inspection' },
    ];
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> { return entries; },
      async get(id: string): Promise<Workspace | null> { return entries.find((entry) => entry.id === id) ?? null; },
      async insert(): Promise<void> {},
      async delete(): Promise<void> {},
    };
    const listed = await new WorkspaceInfoService(repository).list({ clientId: 't', clientName: 't' });
    expect(listed).toMatchObject({
      ok: true,
      value: [
        { id: 'temporary', kind: 'temporary' },
        { id: 'inspection', kind: 'inspection' },
      ],
    });
  });

  it('reports stored goal-workspace identity fields through info and list', async () => {
    const workspace: Workspace = {
      id: 'goal-ws-1',
      displayName: 'Goal workspace',
      rootPath: '/tmp/goal-ws',
      realRootPath: '/tmp/goal-ws',
      createdAt: new Date(0).toISOString(),
      lifecycleKind: 'goal',
      goalWorkspaceKind: 'git_worktree',
      branchName: 'goal/g1',
      parentWorkspaceId: 'parent-ws',
      checkpointId: 'cp-ws-1',
    };
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> { return [workspace]; },
      async get(id: string): Promise<Workspace | null> { return id === workspace.id ? workspace : null; },
      async insert(): Promise<void> {},
      async delete(): Promise<void> {},
    };
    const service = new WorkspaceInfoService(repository);
    const actor = { clientId: 't', clientName: 't' };

    const info = await service.info(actor, workspace.id);
    expect(info).toMatchObject({
      ok: true,
      value: {
        id: 'goal-ws-1',
        kind: 'goal',
        goalWorkspaceKind: 'git_worktree',
        branchName: 'goal/g1',
        parentWorkspaceId: 'parent-ws',
        checkpointId: 'cp-ws-1',
      },
    });
    const listed = await service.list(actor);
    expect(listed).toMatchObject({
      ok: true,
      value: [{
        id: 'goal-ws-1',
        goalWorkspaceKind: 'git_worktree',
        branchName: 'goal/g1',
        parentWorkspaceId: 'parent-ws',
        checkpointId: 'cp-ws-1',
      }],
    });
  });

  it('relinks an archived canonical path without creating a second workspace identity', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-register-relink-'));
    temporaryRoots.push(projectRoot);
    const archived: Workspace = {
      id: 'workspace-relink',
      displayName: 'Old name',
      rootPath: projectRoot,
      realRootPath: await realpath(projectRoot),
      createdAt: new Date(0).toISOString(),
      archivedAt: '2026-08-24T00:00:00.000Z',
    };
    const store = new Map<string, Workspace>([[archived.id, archived]]);
    const repository: WorkspaceRepository = {
      async list(): Promise<Workspace[]> { return [...store.values()].filter((entry) => entry.archivedAt === undefined); },
      async listAll(): Promise<Workspace[]> { return [...store.values()]; },
      async get(): Promise<Workspace | null> { return null; },
      async insert(workspace: Workspace): Promise<void> { store.set(workspace.id, workspace); },
      async delete(id: string): Promise<void> { store.delete(id); },
      async restore(id: string, workspace?: Workspace): Promise<void> { if (workspace !== undefined) store.set(id, workspace); },
    };

    const result = await new WorkspaceInfoService(repository, new WorkspaceService(repository)).register(
      { clientId: 't', clientName: 't' },
      { path: projectRoot, displayName: 'Reconnected' },
    );

    expect(result).toMatchObject({ ok: true, value: { id: archived.id, displayName: 'Reconnected' } });
    expect((await repository.list()).map((entry) => entry.id)).toEqual([archived.id]);
  });
});
