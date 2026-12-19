import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  err,
  isValidApprovalRequestRecord,
  ok,
  type ApprovalRequestRecord,
  type ApprovalRequestStorePort,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import { ApprovalRequestService } from '@unified-mpc/application';
import { permissionProfiles, type PermissionProfile } from '@unified-mpc/permissions';
import { ToolRegistry, type ApprovalRequestCreationPort, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';

const actor = { clientId: 'client-1', clientName: 'target-binding-test' };
const workspaceId = 'workspace-1';
const approveMutation = async (): Promise<boolean> => true;

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix = 'unified-target-binding-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

class MemoryApprovalStore implements ApprovalRequestStorePort {
  public readonly records = new Map<string, StoredApprovalRequest>();

  public async createPending(record: ApprovalRequestRecord): Promise<boolean> {
    if (!isValidApprovalRequestRecord(record) || this.records.has(record.id)) return false;
    this.records.set(record.id, { ...record, state: 'pending', decidedAt: null, consumedAt: null });
    return true;
  }

  public async getById(id: string): Promise<StoredApprovalRequest | null> {
    return this.records.get(id) ?? null;
  }

  public async decide(id: string, decision: 'approved' | 'denied', now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'pending' || record.expiresAt <= now) return false;
    this.records.set(id, { ...record, state: decision, decidedAt: now });
    return true;
  }

  public async cancel(workspaceId: string, id: string, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.workspaceId !== workspaceId || record.consumedAt !== null) return false;
    if (record.state !== 'approved' && !(record.state === 'pending' && record.expiresAt > now)) return false;
    this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
    return true;
  }

  public async cancelApprovedForTargetDrift(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.actionFingerprint !== actionFingerprint
      || record.state !== 'approved' || record.consumedAt !== null) return false;
    this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
    return true;
  }

  public async cancelForGoal(): Promise<readonly string[]> {
    return [];
  }

  public async consume(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'approved' || record.consumedAt !== null
      || record.expiresAt <= now || record.actionFingerprint !== actionFingerprint) return false;
    this.records.set(id, { ...record, state: 'consumed', consumedAt: now });
    return true;
  }

  public async expirePending(): Promise<readonly string[]> {
    return [];
  }

  public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
    return [...this.records.values()]
      .filter((record) => record.workspaceId === workspaceId && record.state === 'pending')
      .map((record) => record.id);
  }
}

function approvalDetails(response: Awaited<ReturnType<ToolRegistry['invoke']>>): {
  readonly approvalId: string;
  readonly actionFingerprint: string;
} {
  const details = (response.structuredContent as {
    error?: { code?: string; details?: { approval?: { approvalId?: unknown; actionFingerprint?: unknown } } };
  }).error;
  expect(details?.code).toBe('PERMISSION_REQUIRED');
  expect(typeof details?.details?.approval?.approvalId).toBe('string');
  return {
    approvalId: details!.details!.approval!.approvalId as string,
    actionFingerprint: details!.details!.approval!.actionFingerprint as string,
  };
}

function registryFor(options: {
  readonly rootPath: string;
  readonly store?: MemoryApprovalStore;
  readonly service?: ApprovalRequestService;
  readonly fileDelete?: () => void;
  readonly shellRun?: () => void;
  readonly gitRun?: () => void;
  readonly gitStatus?: () => readonly { readonly path: string; readonly kind: string }[];
  readonly creationPort?: ApprovalRequestCreationPort;
  readonly profile?: PermissionProfile;
  readonly goalMutationFence?: McpApplicationServices['goalMutationFence'];
}): { readonly registry: ToolRegistry; readonly store: MemoryApprovalStore; readonly service: ApprovalRequestService } {
  const store = options.store ?? new MemoryApprovalStore();
  const service = options.service ?? new ApprovalRequestService(store);
  const registry = new ToolRegistry({
    file: {
      async deleteFile(): Promise<ReturnType<typeof ok>> {
        options.fileDelete?.();
        return ok(undefined);
      },
    } as McpApplicationServices['file'],
    git: {
      async run(): Promise<ReturnType<typeof ok>> {
        options.gitRun?.();
        return ok({ exitCode: 0, stdout: '', stderr: '' });
      },
      ...(options.gitStatus === undefined ? {} : {
        async status(): Promise<ReturnType<typeof ok>> {
          return ok({ entries: options.gitStatus!() });
        },
      }),
    } as McpApplicationServices['git'],
    capabilities: {
      async execute(): Promise<ReturnType<typeof ok>> {
        options.shellRun?.();
        return ok({ accepted: true });
      },
    },
    ...(options.goalMutationFence === undefined ? {} : { goalMutationFence: options.goalMutationFence }),
  }, actor, {
    profileProvider: (): PermissionProfile => options.profile ?? permissionProfiles.balanced,
    activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: options.rootPath }),
    hostMutationApprovalProvider: approveMutation,
    approvalExecutionPort: service,
    approvalRequestCreationPort: options.creationPort ?? service,
  });
  return { registry, store, service };
}

function git(root: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  }).trim();
}

async function gitRepo(prefix: string): Promise<string> {
  const root = await tempDir(prefix);
  git(root, ['init', '-q']);
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  git(root, ['add', '--', 'a.txt']);
  git(root, ['commit', '-q', '-m', 'first']);
  return root;
}

describe('approval target-state binding integration (#19 §14)', () => {
  it('refuses drifted file deletion, cancels the approved row, and creates a fresh request with the changed scope', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    const targetPath = path.join(root, 'dist/target.js');
    await writeFile(targetPath, 'one');

    const store = new MemoryApprovalStore();
    let deletes = 0;
    const { registry, service } = registryFor({
      rootPath: root,
      store,
      fileDelete: () => { deletes += 1; },
    });
    const input = { workspaceId, path: 'dist/target.js' };

    const pending = await registry.invoke('delete_file', input);
    const first = approvalDetails(pending);
    const firstRecord = store.records.get(first.approvalId);
    expect(firstRecord?.state).toBe('pending');
    expect(firstRecord?.targetStateRequired).toBe(true);
    expect(firstRecord?.targetState?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The rendered pending reply never exposes the binding digest.
    expect(JSON.stringify(pending.structuredContent)).not.toContain(firstRecord!.targetState!.digest);
    expect(JSON.stringify(pending.structuredContent)).not.toContain('targetState');

    await expect(service.decideApproval(first.approvalId, 'approved', Date.now())).resolves.toBe(true);
    await writeFile(targetPath, 'two');

    const drifted = await registry.invokeApproved('delete_file', input, first.approvalId);
    expect(drifted).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
    });
    expect(deletes).toBe(0);
    expect((await store.getById(first.approvalId))?.state).toBe('cancelled');
    expect((await store.getById(first.approvalId))?.consumedAt).toBeNull();

    // A fresh request after the change binds the changed scope and succeeds once.
    const freshPending = await registry.invoke('delete_file', input);
    const second = approvalDetails(freshPending);
    const secondRecord = store.records.get(second.approvalId);
    expect(secondRecord?.targetState?.digest).not.toBe(firstRecord?.targetState?.digest);
    await expect(service.decideApproval(second.approvalId, 'approved', Date.now())).resolves.toBe(true);

    const spent = await registry.invokeApproved('delete_file', input, second.approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(1);
    expect((await store.getById(second.approvalId))?.state).toBe('consumed');

    const replay = await registry.invokeApproved('delete_file', input, second.approvalId);
    expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(1);
  });

  it('binds shell rm to its concrete target and refuses drift after approval', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/generated.ts'), 'one');
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry, service } = registryFor({
      rootPath: root,
      store,
      shellRun: () => { runs += 1; },
    });
    const input = {
      workspaceId,
      operation: 'run',
      executable: 'rm',
      arguments: ['src/generated.ts'],
    };

    const pending = await registry.invoke('shell', input);
    const approval = approvalDetails(pending);
    const record = store.records.get(approval.approvalId);
    expect(record?.targetStateRequired).toBe(true);
    expect(record?.targetState?.kind).toBe('filesystem');
    await expect(service.decideApproval(approval.approvalId, 'approved', Date.now())).resolves.toBe(true);

    await writeFile(path.join(root, 'src/generated.ts'), 'two');
    const drifted = await registry.invokeApproved('shell', input, approval.approvalId);
    expect(drifted).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
    });
    expect(runs).toBe(0);
    expect((await store.getById(approval.approvalId))?.state).toBe('cancelled');
  });

  it('refuses Git target drift after a branch move or linked-worktree swap', async () => {
    const repo = await gitRepo('unified-target-binding-git-');
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry, service } = registryFor({
      rootPath: repo,
      store,
      gitRun: () => { runs += 1; },
    });
    const input = { workspaceId, args: ['add', '--', 'src/file.ts'] };

    const pending = await registry.invoke('git', input);
    const approval = approvalDetails(pending);
    const record = store.records.get(approval.approvalId);
    expect(record?.targetStateRequired).toBe(true);
    expect(record?.targetState?.kind).toBe('composite');
    await expect(service.decideApproval(approval.approvalId, 'approved', Date.now())).resolves.toBe(true);

    git(repo, ['checkout', '-q', '-b', 'moved-branch']);
    const drifted = await registry.invokeApproved('git', input, approval.approvalId);
    expect(drifted).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
    });
    expect(runs).toBe(0);
    expect((await store.getById(approval.approvalId))?.state).toBe('cancelled');

    // Linked worktree/common repository swap at the same workspace path.
    const repoA = await gitRepo('unified-target-binding-worktree-a-');
    const repoB = await gitRepo('unified-target-binding-worktree-b-');
    const worktreePath = await tempDir('unified-target-binding-worktree-w-');
    await rm(worktreePath, { recursive: true, force: true });
    git(repoA, ['worktree', 'add', '-q', '-b', 'linked-a', worktreePath]);
    const worktreeStore = new MemoryApprovalStore();
    const linked = registryFor({
      rootPath: worktreePath,
      store: worktreeStore,
      gitRun: () => { runs += 1; },
    });
    const linkedPending = await linked.registry.invoke('git', input);
    const linkedApproval = approvalDetails(linkedPending);
    await expect(linked.service.decideApproval(linkedApproval.approvalId, 'approved', Date.now())).resolves.toBe(true);

    git(repoA, ['worktree', 'remove', '--force', worktreePath]);
    git(repoB, ['worktree', 'add', '-q', '-b', 'linked-b', worktreePath]);
    const swapped = await linked.registry.invokeApproved('git', input, linkedApproval.approvalId);
    expect(swapped).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
    });
    expect(runs).toBe(0);
    expect((await worktreeStore.getById(linkedApproval.approvalId))?.state).toBe('cancelled');
    git(repoB, ['worktree', 'remove', '--force', worktreePath]);
  });

  it('fails closed at create on unbounded or unreadable path and Git targets without creating a request', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'big'));
    for (let index = 0; index < 201; index += 1) {
      await writeFile(path.join(root, 'big', `f${index}`), '');
    }
    await symlink('loop', path.join(root, 'loop'));

    const created: unknown[] = [];
    const creationPort: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<null> {
        created.push(input);
        return null;
      },
    };

    // Unbounded directory target.
    const unbounded = registryFor({ rootPath: root, creationPort, profile: permissionProfiles.full });
    const unboundedResponse = await unbounded.registry.invoke('delete_file', { workspaceId, path: 'big' });
    expect(unboundedResponse).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('unbounded') } },
    });
    expect(JSON.stringify(unboundedResponse.structuredContent)).not.toContain('details');

    // Unreadable path through a symlink loop.
    const unreadable = registryFor({ rootPath: root, creationPort, profile: permissionProfiles.full });
    const unreadableResponse = await unreadable.registry.invoke('delete_file', { workspaceId, path: 'loop/child.ts' });
    expect(unreadableResponse).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('unreadable') } },
    });

    // Unreadable Git state when the workspace is not a repository.
    const nonRepo = await tempDir();
    const gitUnreadable = registryFor({ rootPath: nonRepo, creationPort, profile: permissionProfiles.balanced });
    const gitResponse = await gitUnreadable.registry.invoke('git', { workspaceId, args: ['add', '--', 'src/file.ts'] });
    expect(gitResponse).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('unreadable') } },
    });

    expect(created).toHaveLength(0);
    expect(unbounded.store.records.size).toBe(0);
    expect(unreadable.store.records.size).toBe(0);
    expect(gitUnreadable.store.records.size).toBe(0);
  });
});

describe('governed tool_batch manifest create-side (#19 §12)', () => {
  it('creates one pending manifest request for a mixed batch, runs no child, and binds the composite target state', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/target.js'), 'one');
    let deletes = 0;
    let gitRuns = 0;
    const store = new MemoryApprovalStore();
    const { registry } = registryFor({
      rootPath: root,
      store,
      fileDelete: () => { deletes += 1; },
      gitRun: () => { gitRuns += 1; },
    });

    const pending = await registry.invoke('tool_batch', {
      calls: [
        { id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/target.js' } },
        { id: 'read', tool: 'git', arguments: { workspaceId, args: ['status'] } },
      ],
    });
    const approval = approvalDetails(pending);
    expect(deletes).toBe(0);
    expect(gitRuns).toBe(0);
    expect(store.records.size).toBe(1);
    const record = store.records.get(approval.approvalId);
    expect(record?.state).toBe('pending');
    expect(record?.workspaceId).toBe(workspaceId);
    expect(JSON.parse(record!.scopeJson)).toMatchObject({ context: { workspaceId } });
    expect(record?.category).toBe('DESTRUCTIVE_FILE');
    expect(record?.effectSummary).toBe('Execute 2 exact actions: delete_file, git');
    expect(record?.blastRadius).toEqual([
      expect.stringContaining('del: delete_file — dist/target.js'),
      expect.stringContaining('read: git — '),
    ]);
    expect(JSON.stringify(pending.structuredContent)).not.toContain('targetState');
    expect(record?.targetStateRequired).toBe(true);
    expect(record?.targetState?.version).toBe(1);
    expect(record?.targetState?.kind).toBe('composite');
    expect(record?.targetState?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const frozen = JSON.parse(record!.frozenActionJson) as {
      readonly tool: string;
      readonly input: { readonly calls: readonly Record<string, unknown>[] };
    };
    expect(frozen.tool).toBe('tool_batch');
    expect(frozen.input.calls).toHaveLength(2);
    expect(frozen.input.calls[0]).toMatchObject({
      id: 'del',
      tool: 'delete_file',
      input: { workspaceId, path: 'dist/target.js' },
      dependencies: [],
      parallelSafe: false,
    });
    expect(frozen.input.calls[1]).toMatchObject({ id: 'read', tool: 'git', parallelSafe: false });
  });

  it('collects child approval facts so manifest safeguards match standalone children', async () => {
    const root = await tempDir();
    await writeFile(path.join(root, 'target.txt'), 'one');
    const store = new MemoryApprovalStore();
    const { registry } = registryFor({ rootPath: root, store, gitStatus: () => [] });
    const pending = await registry.invoke('tool_batch', {
      calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'target.txt' } }],
    });
    const record = store.records.get(approvalDetails(pending).approvalId);
    expect(record?.safeguards).toEqual(expect.arrayContaining([
      expect.stringContaining('Git tracks 1 named target(s) with no uncommitted changes'),
    ]));
  });

  it('executes an all-ALLOW batch with no approval request and no grant', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    let gitRuns = 0;
    const { registry } = registryFor({ rootPath: root, store, gitRun: () => { gitRuns += 1; } });
    const response = await registry.invoke('tool_batch', {
      calls: [{ id: 'read', tool: 'git', arguments: { workspaceId, args: ['status'] } }],
    });
    expect(response.isError).not.toBe(true);
    expect(gitRuns).toBe(1);
    expect(store.records.size).toBe(0);
  });

  it('refuses the whole batch with no pending record when any child is profile-DENY', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    let gitRuns = 0;
    const { registry } = registryFor({
      rootPath: root,
      store,
      profile: permissionProfiles.safe,
      gitRun: () => { gitRuns += 1; },
    });
    const response = await registry.invoke('tool_batch', {
      calls: [
        { id: 'read', tool: 'git', arguments: { workspaceId, args: ['status'] } },
        { id: 'denied', tool: 'git', arguments: { workspaceId, args: ['clean', '-fd'] } },
      ],
    });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(gitRuns).toBe(0);
    expect(store.records.size).toBe(0);
  });

  it('refuses a governed batch whose child target state is unbounded with no pending record', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/a.js'), 'one');
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry } = registryFor({ rootPath: root, store, shellRun: () => { runs += 1; } });
    const unbounded = await registry.invoke('tool_batch', {
      calls: [
        { id: 'wild', tool: 'shell', arguments: { workspaceId, operation: 'run', executable: 'rm', arguments: ['dist/*'] } },
      ],
    });
    expect(unbounded).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('unbounded') } },
    });
    expect(store.records.size).toBe(0);
    expect(runs).toBe(0);
  });

  it('executes an all-ALLOW batch whose child target state is unbounded without asking for approval', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry } = registryFor({ rootPath: root, store, shellRun: () => { runs += 1; } });
    const allowed = await registry.invoke('tool_batch', {
      calls: [
        { id: 'acl', tool: 'shell', arguments: { workspaceId, operation: 'run', executable: 'setfacl', arguments: ['-m', 'u:test:r', 'a.txt'] } },
      ],
    });
    expect(allowed.isError).not.toBe(true);
    expect(runs).toBe(1);
    expect(store.records.size).toBe(0);
  });

  it('records targetStateRequired false for a governed target-less manifest', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    const { registry } = registryFor({ rootPath: root, store });
    const pending = await registry.invoke('tool_batch', {
      calls: [
        { id: 'script', tool: 'shell', arguments: { workspaceId, operation: 'run', executable: 'node', arguments: ['-e', 'process.exit(0)'] } },
      ],
    });
    const approval = approvalDetails(pending);
    const record = store.records.get(approval.approvalId);
    expect(record?.targetStateRequired).toBe(false);
    expect(record?.targetState).toBeUndefined();
  });

  it('strips child approval and goal-lease envelopes before freezing the manifest', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    const { registry } = registryFor({ rootPath: root, store });
    const pending = await registry.invoke('tool_batch', {
      calls: [
        {
          id: 'script',
          tool: 'shell',
          arguments: {
            workspaceId,
            operation: 'run',
            executable: 'node',
            arguments: ['-e', 'process.exit(0)'],
            userConfirmed: true,
            agentRationale: 'caller rationale that must stay out of the frozen manifest',
            goalLease: { goalId: 'goal-1', leaseToken: 'lease-secret', leaseGeneration: 1 },
          },
        },
      ],
    });
    const approval = approvalDetails(pending);
    const record = store.records.get(approval.approvalId);
    expect(record?.frozenActionJson).not.toContain('lease-secret');
    expect(record?.frozenActionJson).not.toContain('caller rationale');
    const frozen = JSON.parse(record!.frozenActionJson) as {
      readonly input: { readonly calls: readonly { readonly input: Record<string, unknown> }[] };
    };
    const frozenInput = frozen.input.calls[0]?.input;
    expect(frozenInput).toMatchObject({ workspaceId, operation: 'run', executable: 'node', arguments: ['-e', 'process.exit(0)'] });
    expect(frozenInput).not.toHaveProperty('userConfirmed');
    expect(frozenInput).not.toHaveProperty('agentRationale');
    expect(frozenInput).not.toHaveProperty('goalLease');
  });

  it('refuses a manifest whose canonical frozen action exceeds the record bound with no pending record', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    const { registry } = registryFor({ rootPath: root, store, profile: permissionProfiles.safe });
    const content = 'x'.repeat(4_000);
    const calls = Array.from({ length: 20 }, (_, index) => ({
      id: `w-${index}`,
      tool: 'write_file',
      arguments: { workspaceId, path: `out-${index}.txt`, content },
    }));
    const response = await registry.invoke('tool_batch', { calls });
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('frozen manifest exceeds') } },
    });
    expect(store.records.size).toBe(0);
  });

  it('refuses a command child escaping the active workspace with no pending record', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry } = registryFor({ rootPath: root, store, shellRun: () => { runs += 1; } });
    const response = await registry.invoke('tool_batch', {
      calls: [
        { id: 'escape', tool: 'shell', arguments: { workspaceId, operation: 'run', executable: 'node', arguments: ['-e', 'process.exit(0)'], cwd: '../outside' } },
      ],
    });
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('does not contain the requested working directory') } },
    });
    expect(store.records.size).toBe(0);
    expect(runs).toBe(0);
  });

  it('refuses malformed and nested manifests with nothing created or executed', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    let runs = 0;
    const { registry } = registryFor({ rootPath: root, store, gitRun: () => { runs += 1; } });
    const nested = await registry.invoke('tool_batch', {
      calls: [{ id: 'nested', tool: 'tool_batch', arguments: { calls: [] } }],
    });
    expect(nested).toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    const malformed = await registry.invoke('tool_batch', { calls: 'nope' });
    expect(malformed).toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    expect(store.records.size).toBe(0);
    expect(runs).toBe(0);
  });
});

describe('governed tool_batch manifest spend-side (#19 §12)', () => {
  it('spends one manifest grant once, executes every exact child, and refuses replay', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/target.js'), 'one');
    let deletes = 0;
    const { registry, store, service } = registryFor({ rootPath: root, fileDelete: () => { deletes += 1; } });
    const input = { calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/target.js' } }] };

    const pending = await registry.invoke('tool_batch', input);
    const { approvalId } = approvalDetails(pending);
    expect(deletes).toBe(0);
    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    const spent = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(1);
    expect(store.records.get(approvalId)?.state).toBe('consumed');

    const replay = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(1);
  });

  it('passes a child goalLease through the manifest grant under a live goal fence', async () => {
    const root = await tempDir();
    const goalLease = { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 2 };
    let executes = 0;
    let begins = 0;
    let ends = 0;
    const goalMutationFence = {
      async inspectWorkspaceFence(): Promise<ReturnType<typeof ok>> {
        return ok({ goalId: goalLease.goalId, leaseGeneration: goalLease.leaseGeneration });
      },
      async begin(_actor: unknown, _workspaceId: string, _callId: string, proof: unknown): Promise<ReturnType<typeof ok>> {
        begins += 1;
        expect(proof).toEqual(goalLease);
        return ok({ goalId: goalLease.goalId, leaseGeneration: goalLease.leaseGeneration });
      },
      async heartbeat(): Promise<void> {},
      async end(): Promise<void> {
        ends += 1;
      },
    } as unknown as NonNullable<McpApplicationServices['goalMutationFence']>;
    const { registry, service, store } = registryFor({
      rootPath: root,
      goalMutationFence,
      shellRun: () => { executes += 1; },
    });
    const input = {
      calls: [{
        id: 'run',
        tool: 'shell',
        arguments: {
          workspaceId,
          operation: 'run',
          executable: 'node',
          arguments: ['-e', 'process.exit(0)'],
          goalLease,
        },
      }],
    };
    const pending = await registry.invoke('tool_batch', input);
    expect(executes).toBe(0);
    const { approvalId } = approvalDetails(pending);
    expect(store.records.get(approvalId)?.frozenActionJson).not.toContain('current-token');
    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    const spent = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(spent.structuredContent).toMatchObject({ summary: { total: 1, succeeded: 1, failed: 0, skipped: 0 } });
    expect(executes).toBe(1);
    expect(begins).toBe(1);
    expect(ends).toBe(1);
    expect(store.records.get(approvalId)?.state).toBe('consumed');

    const replay = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executes).toBe(1);
  });

  it('refuses a changed manifest without consuming the grant or executing a child', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/a.js'), 'one');
    await writeFile(path.join(root, 'dist/b.js'), 'two');
    let deletes = 0;
    const { registry, store, service } = registryFor({ rootPath: root, fileDelete: () => { deletes += 1; } });
    const input = { calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/a.js' } }] };
    const { approvalId } = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    const changed = await registry.invokeApproved('tool_batch', {
      calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/b.js' } }],
    }, approvalId);
    expect(changed).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(0);
    expect(store.records.get(approvalId)?.state).toBe('approved');

    const spent = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(1);
  });

  it('cancels an approved manifest on target drift without executing and succeeds with a fresh approval', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    const targetPath = path.join(root, 'dist/target.js');
    await writeFile(targetPath, 'one');
    let deletes = 0;
    const { registry, store, service } = registryFor({ rootPath: root, fileDelete: () => { deletes += 1; } });
    const input = { calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/target.js' } }] };
    const first = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(first.approvalId, 'approved', Date.now())).toBe(true);

    await writeFile(targetPath, 'two');
    const drifted = await registry.invokeApproved('tool_batch', input, first.approvalId);
    expect(drifted).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
    });
    expect(deletes).toBe(0);
    expect(store.records.get(first.approvalId)?.state).toBe('cancelled');

    const second = approvalDetails(await registry.invoke('tool_batch', input));
    expect(second.approvalId).not.toBe(first.approvalId);
    expect(await service.decideApproval(second.approvalId, 'approved', Date.now())).toBe(true);
    const spent = await registry.invokeApproved('tool_batch', input, second.approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(1);
  });

  it('consumes the single grant on partial failure and requires a fresh approval to retry', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/a.js'), 'one');
    await writeFile(path.join(root, 'dist/b.js'), 'two');
    await writeFile(path.join(root, 'dist/c.js'), 'three');
    let deletes = 0;
    let failFirstDelete = true;
    const store = new MemoryApprovalStore();
    const service = new ApprovalRequestService(store);
    const registry = new ToolRegistry({
      file: {
        async deleteFile(_actor: unknown, _workspaceId: string, request: { path?: unknown }): Promise<ReturnType<typeof ok>> {
          deletes += 1;
          if (failFirstDelete && request.path === 'dist/a.js') {
            failFirstDelete = false;
            return err({ code: 'INTERNAL_ERROR', message: 'simulated failure', recoverable: true }) as unknown as ReturnType<typeof ok>;
          }
          return ok(undefined);
        },
      } as McpApplicationServices['file'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: root }),
      hostMutationApprovalProvider: approveMutation,
      approvalExecutionPort: service,
      approvalRequestCreationPort: service,
    });
    const input = {
      parallel: true,
      calls: [
        { id: 'a', tool: 'delete_file', arguments: { workspaceId, path: 'dist/a.js' } },
        { id: 'b', tool: 'delete_file', arguments: { workspaceId, path: 'dist/b.js' } },
        { id: 'c', tool: 'delete_file', arguments: { workspaceId, path: 'dist/c.js' }, dependsOn: ['a'] },
      ],
    };
    const firstPending = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(firstPending.approvalId, 'approved', Date.now())).toBe(true);
    const first = await registry.invokeApproved('tool_batch', input, firstPending.approvalId);
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({
      summary: { total: 3, succeeded: 1, failed: 1, skipped: 1 },
      results: [
        { id: 'a', status: 'failed' },
        { id: 'b', status: 'succeeded' },
        { id: 'c', status: 'skipped', error: { code: 'DEPENDENCY_FAILED' } },
      ],
    });
    expect(deletes).toBe(2);
    expect(store.records.get(firstPending.approvalId)?.state).toBe('consumed');

    const replay = await registry.invokeApproved('tool_batch', input, firstPending.approvalId);
    expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(2);

    const secondPending = approvalDetails(await registry.invoke('tool_batch', input));
    expect(secondPending.approvalId).not.toBe(firstPending.approvalId);
    expect(await service.decideApproval(secondPending.approvalId, 'approved', Date.now())).toBe(true);
    const retried = await registry.invokeApproved('tool_batch', input, secondPending.approvalId);
    expect(retried.isError).not.toBe(true);
    expect(retried.structuredContent).toMatchObject({
      summary: { total: 3, succeeded: 3, failed: 0, skipped: 0 },
    });
    expect(deletes).toBe(5);
    expect(store.records.get(secondPending.approvalId)?.state).toBe('consumed');
  });

  it('refuses every manifest mutation without consuming the grant or executing a child', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    for (let index = 1; index <= 18; index += 1) {
      await writeFile(path.join(root, `dist/f${index}.js`), `content-${index}`);
    }
    let deletes = 0;
    const { registry, store, service } = registryFor({ rootPath: root, fileDelete: () => { deletes += 1; } });
    const baselineCalls = Array.from({ length: 17 }, (_, index) => ({
      id: `del-${index + 1}`,
      tool: 'delete_file',
      arguments: { workspaceId, path: `dist/f${index + 1}.js` },
    }));
    const baseline = { parallel: true, maxConcurrency: 4, calls: baselineCalls };
    const { approvalId } = approvalDetails(await registry.invoke('tool_batch', baseline));
    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    const variants = [
      { ...baseline, maxConcurrency: 3 },
      { ...baseline, parallel: false },
      { ...baseline, calls: [...baselineCalls, { id: 'del-18', tool: 'delete_file', arguments: { workspaceId, path: 'dist/f18.js' } }] },
      { ...baseline, calls: baselineCalls.slice(0, 16) },
      { ...baseline, calls: [...baselineCalls].reverse() },
      {
        ...baseline,
        calls: baselineCalls.map((call, index) => index === 0
          ? { ...call, arguments: { workspaceId, path: 'dist/f18.js' } }
          : call),
      },
      {
        ...baseline,
        calls: baselineCalls.map((call, index) => index === 1
          ? { ...call, dependsOn: ['del-1'] }
          : call),
      },
      {
        ...baseline,
        calls: baselineCalls.map((call, index) => index === 0 ? { ...call, timeoutMs: 1000 } : call),
      },
    ];
    for (const variant of variants) {
      const response = await registry.invokeApproved('tool_batch', variant, approvalId);
      expect(response).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('fingerprint') } },
      });
      expect(deletes).toBe(0);
      expect(store.records.get(approvalId)?.state).toBe('approved');
    }

    const spent = await registry.invokeApproved('tool_batch', baseline, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(17);
    expect(store.records.get(approvalId)?.state).toBe('consumed');
  });

  it('refuses pending, denied, cancelled and expired manifests without consuming or executing', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/target.js'), 'one');
    let deletes = 0;
    const { registry, store, service } = registryFor({ rootPath: root, fileDelete: () => { deletes += 1; } });
    const input = { calls: [{ id: 'del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/target.js' } }] };

    const pending = approvalDetails(await registry.invoke('tool_batch', input));
    const pendingResponse = await registry.invokeApproved('tool_batch', input, pending.approvalId);
    expect(pendingResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(store.records.get(pending.approvalId)?.state).toBe('pending');
    expect(deletes).toBe(0);
    expect(await service.decideApproval(pending.approvalId, 'approved', Date.now())).toBe(true);
    expect(await service.cancelApproval(workspaceId, pending.approvalId, Date.now())).toBe(true);
    const cancelledResponse = await registry.invokeApproved('tool_batch', input, pending.approvalId);
    expect(cancelledResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(store.records.get(pending.approvalId)?.state).toBe('cancelled');
    expect(deletes).toBe(0);

    const denied = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(denied.approvalId, 'denied', Date.now())).toBe(true);
    const deniedResponse = await registry.invokeApproved('tool_batch', input, denied.approvalId);
    expect(deniedResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(store.records.get(denied.approvalId)?.state).toBe('denied');
    expect(deletes).toBe(0);

    const expired = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(expired.approvalId, 'approved', Date.now())).toBe(true);
    const expiredRecord = store.records.get(expired.approvalId)!;
    store.records.set(expired.approvalId, { ...expiredRecord, expiresAt: Date.now() - 1 });
    const expiredResponse = await registry.invokeApproved('tool_batch', input, expired.approvalId);
    expect(expiredResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(store.records.get(expired.approvalId)?.state).toBe('approved');
    expect(deletes).toBe(0);
  });

  it('executes an approved project-command child with its prepared command', async () => {
    const root = await tempDir();
    const store = new MemoryApprovalStore();
    const service = new ApprovalRequestService(store);
    const preview = { executable: 'pnpm', args: ['test', '--runInBand'] };
    let previews = 0;
    const starts: Array<{ readonly kind: unknown; readonly confirmed: unknown; readonly approved: unknown; readonly authorization: unknown }> = [];
    const registry = new ToolRegistry({
      process: {
        async previewProjectCommand(): Promise<ReturnType<typeof ok>> {
          previews += 1;
          return ok(preview);
        },
        async startProjectCommand(
          _actor: unknown,
          _workspaceId: string,
          kind: unknown,
          _signal: unknown,
          confirmed: unknown,
          approved: unknown,
          authorization: unknown,
        ): Promise<ReturnType<typeof ok>> {
          starts.push({ kind, confirmed, approved, authorization });
          return ok({ processId: 'process-1' });
        },
      } as unknown as McpApplicationServices['process'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: root }),
      hostMutationApprovalProvider: approveMutation,
      approvalExecutionPort: service,
      approvalRequestCreationPort: service,
    });
    const input = { calls: [{ id: 'test', tool: 'project_test', arguments: { workspaceId } }] };
    const { approvalId } = approvalDetails(await registry.invoke('tool_batch', input));
    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    const spent = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(spent.structuredContent).toMatchObject({ summary: { total: 1, succeeded: 1, failed: 0, skipped: 0 } });
    expect(previews).toBeGreaterThanOrEqual(2);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      kind: 'test',
      confirmed: false,
      approved: preview,
      authorization: { mode: 'standard', applicationApproved: true },
    });
    expect(store.records.get(approvalId)?.state).toBe('consumed');

    const replay = await registry.invokeApproved('tool_batch', input, approvalId);
    expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(starts).toHaveLength(1);
  });

  it('does not leak the manifest grant into recursive tool_batch calls from a child', async () => {
    const root = await tempDir();
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/a.js'), 'one');
    await writeFile(path.join(root, 'dist/b.js'), 'two');
    const store = new MemoryApprovalStore();
    const service = new ApprovalRequestService(store);
    let deletes = 0;
    let nestedResponse: Awaited<ReturnType<ToolRegistry['invoke']>> | undefined;
    const nestedInput = { calls: [{ id: 'nested-del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/b.js' } }] };
    const registry = new ToolRegistry({
      file: {
        async deleteFile(_actor: unknown, _workspaceId: string, request: { path?: unknown }): Promise<ReturnType<typeof ok>> {
          deletes += 1;
          if (request.path === 'dist/a.js') {
            nestedResponse = await registry.invoke('tool_batch', nestedInput);
          }
          return ok(undefined);
        },
      } as McpApplicationServices['file'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: root }),
      hostMutationApprovalProvider: approveMutation,
      approvalExecutionPort: service,
      approvalRequestCreationPort: service,
    });
    const outerInput = { calls: [{ id: 'outer-del', tool: 'delete_file', arguments: { workspaceId, path: 'dist/a.js' } }] };
    const outer = approvalDetails(await registry.invoke('tool_batch', outerInput));
    expect(await service.decideApproval(outer.approvalId, 'approved', Date.now())).toBe(true);

    const spent = await registry.invokeApproved('tool_batch', outerInput, outer.approvalId);
    expect(spent.isError).not.toBe(true);
    expect(deletes).toBe(1);
    expect(nestedResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(store.records.get(outer.approvalId)?.state).toBe('consumed');
    expect([...store.records.values()].filter((record) => record.state === 'pending')).toHaveLength(1);
  });
});
