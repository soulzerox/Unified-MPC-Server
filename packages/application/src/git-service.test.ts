import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitAdapter } from '@unified-mpc/git';
import type { PublishApprovalBinding, PublishApprovalRecord } from '@unified-mpc/domain';
import type { Workspace, WorkspaceRepository } from '@unified-mpc/workspace';
import { GitService } from './git-service.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createWorkspace(): Promise<Workspace> {
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-git-service-'));
  temporaryRoots.push(rawRoot);
  const root = await realpath(rawRoot);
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

describe('GitService', () => {
  it('routes admission observations and explicit-ref refresh through the registered workspace root', async () => {
    const workspace = await createWorkspace();
    const calls: unknown[][] = [];
    const adapter = {
      async observeWorkspace(cwd: string, options: unknown, signal?: AbortSignal) {
        calls.push(['observe', cwd, options, signal]);
        return { ok: true as const, value: { head: 'a'.repeat(40) } };
      },
      async refreshRemoteRef(cwd: string, remote: string, sourceRef: string, destinationRef: string, signal?: AbortSignal) {
        calls.push(['refresh', cwd, remote, sourceRef, destinationRef, signal]);
        return { ok: true as const, value: 'b'.repeat(40) };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const secondWorkspace = { ...workspace, id: 'workspace-2' };
    const secondService = new GitService(repository(secondWorkspace), undefined, adapter);
    const actor = { clientId: 'test', clientName: 'test' };
    const signal = new AbortController().signal;
    const options = { baseRef: 'refs/heads/main' };

    await expect(service.observeWorkspace(actor, workspace.id, options, signal)).resolves.toMatchObject({ ok: true });
    const firstRefresh = await service.refreshAdmissionRef(actor, workspace.id, 'origin', 'refs/heads/main', signal);
    const secondRefresh = await secondService.refreshAdmissionRef(actor, secondWorkspace.id, 'origin', 'refs/heads/main', signal);
    expect(firstRefresh).toEqual({ ok: true, value: { ref: calls[1]?.[4], sha: 'b'.repeat(40) } });
    expect(secondRefresh).toEqual({ ok: true, value: { ref: calls[2]?.[4], sha: 'b'.repeat(40) } });
    expect(calls[0]).toEqual(['observe', workspace.realRootPath, options, signal]);
    expect(calls[1]?.slice(0, 4)).toEqual(['refresh', workspace.realRootPath, 'origin', 'refs/heads/main']);
    expect(calls[2]?.slice(0, 4)).toEqual(['refresh', secondWorkspace.realRootPath, 'origin', 'refs/heads/main']);
    expect(calls[1]?.[4]).toMatch(/^refs\/unified-mpc\/admission\/workspaces\/[a-f0-9]{64}\/[a-f0-9]{64}$/);
    expect(calls[2]?.[4]).not.toBe(calls[1]?.[4]);
  });

  it('routes guarded rebase primitives through the registered workspace root', async () => {
    const workspace = await createWorkspace();
    const calls: unknown[][] = [];
    const adapter = {
      async remoteBranchSha(cwd: string, remote: string, branchName: string, signal?: AbortSignal) {
        calls.push(['remoteBranchSha', cwd, remote, branchName, signal]);
        return { ok: true as const, value: null };
      },
      async isAncestor(cwd: string, ancestorSha: string, descendantSha: string, signal?: AbortSignal) {
        calls.push(['isAncestor', cwd, ancestorSha, descendantSha, signal]);
        return { ok: true as const, value: true };
      },
      async createRecoveryRef(cwd: string, recoveryRef: string, expectedHead: string, signal?: AbortSignal) {
        calls.push(['createRecoveryRef', cwd, recoveryRef, expectedHead, signal]);
        return { ok: true as const, value: undefined };
      },
      async guardedRebase(cwd: string, request: unknown, signal?: AbortSignal) {
        calls.push(['guardedRebase', cwd, request, signal]);
        return { ok: true as const, value: { status: 'completed' as const, newHead: '4'.repeat(40) } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const actor = { clientId: 'test', clientName: 'test' };
    const signal = new AbortController().signal;
    const oldHead = '1'.repeat(40);
    const oldBase = '2'.repeat(40);
    const newBase = '3'.repeat(40);
    const recoveryRef = 'refs/unified-mpc/recovery/rebase/operation-1';
    const request = {
      expectedBranch: 'codex/goal-1', oldHead, oldBaseSha: oldBase, newBaseSha: newBase, recoveryRef,
    };

    await expect(service.remoteBranchSha(actor, workspace.id, 'origin', 'codex/goal-1', signal))
      .resolves.toEqual({ ok: true, value: null });
    await expect(service.isAncestor(actor, workspace.id, oldBase, newBase, signal))
      .resolves.toEqual({ ok: true, value: true });
    await expect(service.createRecoveryRef(actor, workspace.id, recoveryRef, oldHead, signal))
      .resolves.toEqual({ ok: true, value: undefined });
    await expect(service.guardedRebase(actor, workspace.id, request, signal))
      .resolves.toMatchObject({ ok: true, value: { status: 'completed', newHead: '4'.repeat(40) } });
    expect(calls).toEqual([
      ['remoteBranchSha', workspace.realRootPath, 'origin', 'codex/goal-1', signal],
      ['isAncestor', workspace.realRootPath, oldBase, newBase, signal],
      ['createRecoveryRef', workspace.realRootPath, recoveryRef, oldHead, signal],
      ['guardedRebase', workspace.realRootPath, request, signal],
    ]);
  });

  it('accepts prohibited Git forms and an outside cwd only with trusted Full Bypass authorization', async () => {
    const workspace = await createWorkspace();
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-git-outside-'));
    temporaryRoots.push(outsideRoot);
    const calls: Array<{ readonly cwd: string; readonly args: readonly string[] }> = [];
    const adapter = {
      async run(cwd: string, args: readonly string[]): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls.push({ cwd, args });
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['-C', outsideRoot, 'status'],
      workspaceId: workspace.id,
      cwd: outsideRoot,
    }, undefined, authorization)).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([{ cwd: await realpath(outsideRoot), args: ['-C', outsideRoot, 'status'] }]);
  });

  it('keeps the default-branch invariant under trusted Full Bypass', async () => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: true; value: undefined }> { return { ok: true, value: undefined }; },
      async defaultBranch(): Promise<{ ok: true; value: string }> { return { ok: true, value: 'trunk' }; },
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls += 1;
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', 'origin', 'trunk'],
      workspaceId: workspace.id,
    }, undefined, authorization)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it('denies a push that names both a positional repository and --repo', async () => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: true; value: undefined }> {
        calls += 1;
        return { ok: true, value: undefined };
      },
      async defaultBranch(): Promise<{ ok: true; value: string }> {
        calls += 1;
        return { ok: true, value: 'trunk' };
      },
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        throw new Error('ambiguous push target must be denied before adapter execution');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    // Git prefers the positional repository, so validating `--repo origin`
    // would clear a push that actually targets the URL (#297).
    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', 'https://example.invalid/owner/repo.git', '--repo', 'origin', 'goal/x:goal/x'],
      workspaceId: workspace.id,
    }, undefined, authorization)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it.each([
    ['-c', ['-c', 'color.ui=false', 'push', 'origin', 'trunk']],
    ['--no-pager', ['--no-pager', 'push', 'origin', 'trunk']],
    ['--exec-path=', ['--exec-path=/tmp/custom-bin', 'push', 'origin', 'feature/review-gate']],
    ['--exec-path value', ['--exec-path', '/tmp/custom-bin', 'push', 'origin', 'feature/review-gate']],
  ] as const)('keeps the default-branch invariant after Git global option %s under Full Bypass', async (_label, args) => {
    const workspace = await createWorkspace();
    let defaultBranchCalls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: true; value: undefined }> { return { ok: true, value: undefined }; },
      async defaultBranch(): Promise<{ ok: true; value: string }> {
        defaultBranchCalls += 1;
        return { ok: true, value: 'trunk' };
      },
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        throw new Error('default branch push must be denied before adapter execution');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(service.run({ clientId: 'test', clientName: 'test' }, { args, workspaceId: workspace.id }, undefined, authorization))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(defaultBranchCalls).toBe(_label === '--no-pager' ? 1 : 0);
  });

  it.each([
    ['-C', ['-C', '/outside', 'push', 'origin', 'trunk']],
    ['--git-dir', ['--git-dir', '/outside/.git', 'push', 'origin', 'trunk']],
    ['--work-tree', ['--work-tree', '/outside', 'push', 'origin', 'trunk']],
  ] as const)('rejects scope-changing Git global option %s before a push', async (_label, args) => {
    const workspace = await createWorkspace();
    let defaultBranchCalls = 0;
    const adapter = {
      async defaultBranch(): Promise<{ ok: true; value: string }> {
        defaultBranchCalls += 1;
        return { ok: true, value: 'trunk' };
      },
      async run(): Promise<never> { throw new Error('scope-changing push must be denied before adapter execution'); },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, { args, workspaceId: workspace.id }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(defaultBranchCalls).toBe(0);
  });

  it.each([
    ['stored alias', ['ship']],
    ['inline alias', ['-c', 'alias.ship=push origin HEAD:main', 'ship']],
  ] as const)('blocks %s under Full Bypass before Git alias expansion', async (_label, args) => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async run(): Promise<never> {
        calls += 1;
        throw new Error('Git aliases must be blocked before adapter execution');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, { args, workspaceId: workspace.id }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it('checks every actual push target default branch under Full Bypass', async () => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: true; value: undefined }> { return { ok: true, value: undefined }; },
      async defaultBranches(): Promise<{ ok: true; value: readonly string[] }> {
        return { ok: true, value: ['trunk', 'main'] };
      },
      async run(): Promise<never> {
        calls += 1;
        throw new Error('push to any target default branch must be denied');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', 'origin', 'main'],
      workspaceId: workspace.id,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it.each([
    ['push URL override', ['-c', 'remote.origin.pushurl=/tmp/other.git', 'push', 'origin', 'main']],
    ['included push URL override', ['-c', 'include.path=/tmp/override.cfg', 'push', 'origin', 'main']],
    ['config-env include override', ['--config-env=include.path=GIT_INCLUDE', 'push', 'origin', 'main']],
  ] as const)('rejects %s under Full Bypass before resolution', async (_label, args) => {
    const workspace = await createWorkspace();
    let defaultBranchCalls = 0;
    const adapter = {
      async defaultBranches(): Promise<{ ok: true; value: readonly string[] }> {
        defaultBranchCalls += 1;
        return { ok: true, value: ['trunk'] };
      },
      async run(): Promise<never> { throw new Error('push URL override must be denied before adapter execution'); },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args,
      workspaceId: workspace.id,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(defaultBranchCalls).toBe(0);
  });

  it.each([
    ['ssh command', ['config', 'core.sshCommand', '/tmp/ssh-wrapper']],
    ['askpass helper', ['config', 'core.askPass', '/tmp/askpass-wrapper']],
    ['remote upload-pack', ['config', '--add', 'remote.origin.uploadpack', '/tmp/upload-pack']],
    ['credential helper', ['config', '--unset', 'credential.helper']],
    ['URL-scoped credential helper', ['config', 'credential.https://example.invalid.helper', '!/tmp/credential-wrapper']],
    ['push signing', ['config', 'push.gpgSign', 'true']],
    ['recursive submodule push', ['config', 'push.recurseSubmodules', 'on-demand']],
    ['recursive submodule config', ['config', 'submodule.recurse', 'true']],
    ['GPG signing program', ['config', 'gpg.program', '/tmp/sign-wrapper']],
    ['external protocol allowlist', ['config', 'protocol.ext.allow', 'always']],
  ] as const)('rejects executable %s config mutations under Full Bypass', async (_label, args) => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async run(): Promise<never> {
        calls += 1;
        throw new Error('executable Git config mutation must be denied');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args,
      workspaceId: workspace.id,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it('denies a push when native push side effects cannot be verified under Full Bypass', async () => {
    const workspace = await createWorkspace();
    let defaultBranchCalls = 0;
    let runCalls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: false; error: { code: 'PERMISSION_DENIED' } }> {
        return { ok: false, error: { code: 'PERMISSION_DENIED' } };
      },
      async defaultBranches(): Promise<{ ok: true; value: readonly string[] }> {
        defaultBranchCalls += 1;
        return { ok: true, value: ['trunk'] };
      },
      async run(): Promise<never> {
        runCalls += 1;
        throw new Error('push must be denied before execution');
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', 'origin', 'feature/review-gate'],
      workspaceId: workspace.id,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(defaultBranchCalls).toBe(0);
    expect(runCalls).toBe(0);
  });

  it('parses push option values before resolving the push remote', async () => {
    const workspace = await createWorkspace();
    const remotes: string[] = [];
    let calls = 0;
    const adapter = {
      async validatePushSafety(): Promise<{ ok: true; value: undefined }> { return { ok: true, value: undefined }; },
      async defaultBranch(_cwd: string, remote: string): Promise<{ ok: true; value: string }> {
        remotes.push(remote);
        return { ok: true, value: 'trunk' };
      },
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls += 1;
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', '-o', 'ci.skip', 'origin', 'feature/review-gate'],
      workspaceId: workspace.id,
      userConfirmed: true,
    }, undefined, authorization)).resolves.toMatchObject({ ok: true });
    expect(remotes).toEqual(['origin']);
    expect(calls).toBe(1);
  });

  it('forwards cancellation to every MCP-exposed Git adapter operation', async () => {
    const workspace = await createWorkspace();
    const observedSignals: Array<AbortSignal | undefined> = [];
    const adapter = {
      async status(_cwd: string, signal?: AbortSignal) {
        observedSignals.push(signal);
        return { ok: true as const, value: { entries: [] } };
      },
      async diff(_cwd: string, _request: unknown, signal?: AbortSignal) {
        observedSignals.push(signal);
        return { ok: true as const, value: { patch: '', truncated: false } };
      },
      async log(_cwd: string, _request: unknown, signal?: AbortSignal) {
        observedSignals.push(signal);
        return { ok: true as const, value: { entries: [], truncated: false } };
      },
      async run(_cwd: string, _args: readonly string[], _timeoutMs: number | undefined, signal?: AbortSignal) {
        observedSignals.push(signal);
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const actor = { clientId: 'test', clientName: 'test' };
    const signal = new AbortController().signal;

    await service.status(actor, workspace.id, signal);
    await service.diff(actor, workspace.id, {}, signal);
    await service.log(actor, workspace.id, {}, signal);
    await service.run(actor, { args: ['status'], workspaceId: workspace.id }, signal);

    expect(observedSignals).toEqual([signal, signal, signal, signal]);
  });

  it('forwards invocation trace ids to every MCP-exposed Git adapter operation', async () => {
    const workspace = await createWorkspace();
    const observedTraceIds: Array<string | undefined> = [];
    const adapter = {
      async status(_cwd: string, _signal?: AbortSignal, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: { entries: [] } };
      },
      async diff(_cwd: string, _request: unknown, _signal?: AbortSignal, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: { patch: '', truncated: false } };
      },
      async log(_cwd: string, _request: unknown, _signal?: AbortSignal, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: { entries: [], truncated: false } };
      },
      async run(_cwd: string, _args: readonly string[], _timeoutMs: number | undefined, _signal?: AbortSignal, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const actor = { clientId: 'test', clientName: 'test' };
    const traceId = '4'.repeat(32);

    await service.status(actor, workspace.id, undefined, traceId);
    await service.diff(actor, workspace.id, {}, undefined, traceId);
    await service.log(actor, workspace.id, {}, undefined, traceId);
    await service.run(actor, { args: ['status'], workspaceId: workspace.id, traceId });

    expect(observedTraceIds).toEqual([traceId, traceId, traceId, traceId]);
  });

  it('forwards invocation trace ids through push safety and default branch probes', async () => {
    const workspace = await createWorkspace();
    const observedTraceIds: Array<string | undefined> = [];
    const adapter = {
      async validatePushSafety(_cwd: string, _remote: string, options: { readonly traceId?: string }) {
        observedTraceIds.push(options.traceId);
        return { ok: true as const, value: undefined };
      },
      async defaultBranches(_cwd: string, _remote: string, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: ['main'] };
      },
      async run(_cwd: string, _args: readonly string[], _timeoutMs: number | undefined, _signal?: AbortSignal, traceId?: string) {
        observedTraceIds.push(traceId);
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const traceId = '4'.repeat(32);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['push', 'origin', 'feature/x'],
      workspaceId: workspace.id,
      traceId,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: true });

    expect(observedTraceIds).toEqual([traceId, traceId, traceId]);
  });

  it('guards a diff path before delegating to the Git adapter', async () => {
    const workspace = await createWorkspace();
    const adapter = {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(rootPath: string, request: { path?: string; staged?: boolean; maxBytes?: number }): Promise<{ ok: true; value: { patch: string; truncated: boolean } }> {
        expect(rootPath).toBe(workspace.realRootPath);
        expect(request.path).toBe(path.join('src', 'new.txt'));
        return { ok: true, value: { patch: '', truncated: false } };
      },
      async log(): Promise<never> { throw new Error('not used'); },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    const result = await service.diff({ clientId: 'test', clientName: 'test' }, workspace.id, { path: path.join('src', 'new.txt') });

    expect(result).toEqual({ ok: true, value: { patch: '', truncated: false } });
  });

  it('rejects a diff path outside the workspace', async () => {
    const workspace = await createWorkspace();
    const service = new GitService(repository(workspace), undefined, {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(): Promise<never> { throw new Error('must not run'); },
      async log(): Promise<never> { throw new Error('not used'); },
    } as unknown as GitAdapter);

    const result = await service.diff({ clientId: 'test', clientName: 'test' }, workspace.id, { path: path.join('..', 'outside.txt') });

    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
  });

  it('runs git against an absolute cwd in a registered workspace', async () => {
    const workspace = await createWorkspace();
    const adapter = {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(): Promise<never> { throw new Error('not used'); },
      async log(): Promise<never> { throw new Error('not used'); },
      async run(cwd: string, args: readonly string[]): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        expect(path.resolve(cwd).toLowerCase()).toBe(path.resolve(workspace.realRootPath).toLowerCase());
        expect(args).toEqual(['init']);
        return { ok: true, value: { exitCode: 0, stdout: 'Initialized empty Git repository', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    const result = await service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['init'],
      cwd: workspace.realRootPath,
      userConfirmed: true,
    });

    expect(result).toEqual({
      ok: true,
      value: { exitCode: 0, stdout: 'Initialized empty Git repository', stderr: '' },
    });
  });

  it('keeps the agent-facing gate closed for worktree removal even after confirmation', async () => {
    const workspace = await createWorkspace();
    let calls = 0;
    const service = new GitService(repository(workspace), undefined, {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(): Promise<never> { throw new Error('not used'); },
      async log(): Promise<never> { throw new Error('not used'); },
      async run() {
        calls += 1;
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args: ['worktree', 'remove', '.worktrees/agent-1'],
      workspaceId: workspace.id,
      userConfirmed: true,
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it('removes one ledger-owned managed worktree with an argv it builds itself', async () => {
    const workspace = await createWorkspace();
    const calls: unknown[][] = [];
    const adapter = {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(): Promise<never> { throw new Error('not used'); },
      async log(): Promise<never> { throw new Error('not used'); },
      async run(cwd: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal, traceId?: string) {
        calls.push([cwd, args, timeoutMs, signal, traceId]);
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);
    const signal = new AbortController().signal;
    const traceId = '4'.repeat(32);

    const removed = await service.removeManagedWorktree(
      { clientId: 'test', clientName: 'test' },
      workspace.id,
      { worktreePath: '.unified-mpc/worktrees/goal-1', timeoutMs: 5_000, traceId },
      signal,
    );

    expect(removed).toEqual({ ok: true, value: { exitCode: 0, stdout: '', stderr: '' } });
    expect(calls).toEqual([[
      workspace.realRootPath,
      ['worktree', 'remove', '.unified-mpc/worktrees/goal-1'],
      5_000,
      signal,
      traceId,
    ]]);
  });

  it('refuses a purpose-scoped removal that is not a managed worktree path', async () => {
    const workspace = await createWorkspace();
    const calls: unknown[][] = [];
    const service = new GitService(repository(workspace), undefined, {
      async status(): Promise<never> { throw new Error('not used'); },
      async diff(): Promise<never> { throw new Error('not used'); },
      async log(): Promise<never> { throw new Error('not used'); },
      async run(...args: unknown[]) {
        calls.push(args);
        return { ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter);
    const actor = { clientId: 'test', clientName: 'test' };

    await expect(service.removeManagedWorktree(actor, workspace.id, { worktreePath: path.join('src', 'file.ts') }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    await expect(service.removeManagedWorktree(actor, workspace.id, { worktreePath: path.join('.worktrees', '..', 'outside') }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    await expect(service.removeManagedWorktree(actor, workspace.id, { worktreePath: path.join(workspace.realRootPath, '.worktrees', 'agent-1') }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    await expect(service.removeManagedWorktree(actor, 'missing-workspace', { worktreePath: '.worktrees/agent-1' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
    expect(calls).toEqual([]);
  });

  it.each([
    ['global option', ['-C', 'C:\\outside', 'status']],
    ['repository mutation', ['init']],
    ['deletion', ['rm', 'victim.txt']],
    ['read command with broad pathspec magic', ['status', ':/']],
  ] as const)('rejects an unconfirmed %s before the Git adapter runs', async (_label, args) => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls += 1;
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, { args, workspaceId: workspace.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(calls).toBe(0);
  });

  it.each([
    ['workspace override', ['-C', 'C:\\outside', 'status']],
    ['inline alias override', ['-c', 'alias.wipe=!rm -rf .', 'wipe']],
    ['repository shell alias', ['wipe']],
    ['path checkout', ['checkout', '--', 'victim.txt']],
    ['stash history deletion', ['stash', 'drop']],
    ['forced branch deletion', ['branch', '-D', 'old']],
    ['forced remote rewrite', ['push', '--force', 'origin', 'main']],
    ['remote ref deletion', ['push', 'origin', ':main']],
  ] as const)('denies confirmed Git %s because it can bypass scope or irreversibly discard recovery state', async (_label, args) => {
    const workspace = await createWorkspace();
    let calls = 0;
    const adapter = {
      async run(): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls += 1;
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args,
      workspaceId: workspace.id,
      userConfirmed: true,
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(calls).toBe(0);
  });

  it.each([
    ['rm', '--', 'victim.txt'],
    ['clean', '-fd'],
    ['reset', '--hard'],
    ['restore', '--worktree', 'victim.txt'],
    ['add', '--', 'src/file.ts'],
    ['commit', '-m', 'safe checkpoint'],
    ['reset', '--soft', 'HEAD~1'],
    ['restore', '--staged', 'src/file.ts'],
  ] as const)('allows a confirmed policy-supported Git command: %s', async (...args) => {
    const workspace = await createWorkspace();
    const observed: readonly string[][] = [];
    const calls: string[][] = observed as string[][];
    const adapter = {
      async run(_cwd: string, command: readonly string[]): Promise<{ ok: true; value: { exitCode: number; stdout: string; stderr: string } }> {
        calls.push([...command]);
        return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter);

    await expect(service.run({ clientId: 'test', clientName: 'test' }, {
      args,
      workspaceId: workspace.id,
      userConfirmed: true,
    })).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([[...args]]);
  });

  it('requires workspaceId unless cwd is an absolute path', async () => {
    const workspace = await createWorkspace();
    const service = new GitService(repository(workspace));

    const result = await service.run({ clientId: 'test', clientName: 'test' }, { args: ['status'] });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('reports the approval ledger state for the resolved publish head', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            remote: 'origin',
            branch: 'goal/publish',
            head,
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['https://github.com'],
            runtime: { ready: true },
            approval: 'missing',
          },
        };
      },
    } as unknown as GitAdapter;
    const observed: Array<{ binding: unknown; now: number }> = [];
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovals: {
        async inspect(binding: unknown, now: number): Promise<'pending'> {
          observed.push({ binding, now });
          return 'pending';
        },
      },
      now: (): number => 1_700_000_000_000,
    });

    const result = await service.publishPreflight(
      { clientId: 'test', clientName: 'test' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish' },
    );

    expect(result).toMatchObject({ ok: true, value: { approval: 'pending', head } });
    expect(observed).toEqual([{
      binding: { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head },
      now: 1_700_000_000_000,
    }]);
  });

  it('reports approval missing when no ledger is wired or the lookup fails', async () => {
    const workspace = await createWorkspace();
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            remote: 'origin',
            branch: 'goal/publish',
            head: 'b'.repeat(40),
            defaultBranches: [],
            protectedBranch: false,
            targets: ['ssh://github.com'],
            runtime: { ready: true },
            approval: 'missing',
          },
        };
      },
    } as unknown as GitAdapter;
    const actor = { clientId: 'test', clientName: 'test' };
    const request = { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish' };

    const withoutLedger = new GitService(repository(workspace), undefined, adapter);
    await expect(withoutLedger.publishPreflight(actor, request))
      .resolves.toMatchObject({ ok: true, value: { approval: 'missing' } });

    const failingLedger = new GitService(repository(workspace), undefined, adapter, {
      publishApprovals: {
        async inspect(): Promise<never> {
          throw new Error('ledger unavailable');
        },
      },
    });
    await expect(failingLedger.publishPreflight(actor, request))
      .resolves.toMatchObject({ ok: true, value: { approval: 'missing' } });
  });

  it('refuses to mint a publish approval without explicit user confirmation', async () => {
    const workspace = await createWorkspace();
    let preflightCalls = 0;
    const records: PublishApprovalRecord[] = [];
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        preflightCalls += 1;
        return { ok: true, value: {} };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovalAuthority: {
        async record(record: PublishApprovalRecord): Promise<boolean> { records.push(record); return true; },
        async consume(): Promise<boolean> { return false; },
      },
    });

    const result = await service.approvePublish(
      { clientId: 'test', clientName: 'test' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40) },
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_REQUIRED', details: { reason: 'publish-approval-confirmation-required' } },
    });
    expect(preflightCalls).toBe(0);
    expect(records).toHaveLength(0);
  });

  it('mints one bounded receipt for the exact approved head', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    const now = 1_700_000_000_000;
    const records: PublishApprovalRecord[] = [];
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            remote: 'origin',
            branch: 'goal/publish',
            head,
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['ssh://github.com'],
            runtime: { ready: true },
            approval: 'missing',
          },
        };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovalAuthority: {
        async record(record: PublishApprovalRecord): Promise<boolean> { records.push(record); return true; },
        async consume(): Promise<boolean> { return false; },
      },
      now: (): number => now,
    });

    const result = await service.approvePublish(
      { clientId: 'test', clientName: 'Host client' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head, userConfirmed: true },
    );

    expect(result).toMatchObject({
      ok: true,
      value: {
        workspaceId: workspace.id,
        remote: 'origin',
        branch: 'goal/publish',
        expectedSha: head,
        approvedBy: 'Host client',
        approvedAt: now,
        expiresAt: now + (15 * 60_000),
      },
    });
    expect(result.ok && result.value.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(records).toEqual(result.ok ? [result.value] : []);
  });

  it('refuses a minted approval when the checked-out head is not the expected commit', async () => {
    const workspace = await createWorkspace();
    const records: PublishApprovalRecord[] = [];
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head: 'b'.repeat(40),
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['file'],
            runtime: { ready: true },
          },
        };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovalAuthority: {
        async record(record: PublishApprovalRecord): Promise<boolean> { records.push(record); return true; },
        async consume(): Promise<boolean> { return false; },
      },
    });

    await expect(service.approvePublish(
      { clientId: 'test', clientName: 'test' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40), userConfirmed: true },
    )).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT', details: { reason: 'publish-head-moved' } } });
    expect(records).toHaveLength(0);
  });

  it('refuses to approve or publish a default branch and a runtime-blocked target', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    const actor = { clientId: 'test', clientName: 'test' };
    const protectedAdapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head,
            defaultBranches: ['main'],
            protectedBranch: true,
            targets: ['ssh://github.com'],
            runtime: { ready: true },
          },
        };
      },
    } as unknown as GitAdapter;
    const authority = {
      async record(): Promise<boolean> { return true; },
      async consume(): Promise<boolean> { return true; },
    };
    const protectedService = new GitService(repository(workspace), undefined, protectedAdapter, {
      publishApprovalAuthority: authority,
    });
    for (const method of ['approve', 'publish'] as const) {
      const result = method === 'approve'
        ? await protectedService.approvePublish(actor, {
          workspaceId: workspace.id, remote: 'origin', branch: 'main', expectedSha: head, userConfirmed: true,
        })
        : await protectedService.publish(actor, {
          workspaceId: workspace.id, remote: 'origin', branch: 'main', expectedSha: head, approvalId: 'approval-1',
        });
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'PERMISSION_DENIED', details: { reason: 'publish-protected-branch' } },
      });
    }

    const blockedAdapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head,
            defaultBranches: [],
            protectedBranch: false,
            targets: ['https://github.com'],
            runtime: { ready: false, reason: 'push-credential-helper', key: 'credential.helper' },
          },
        };
      },
    } as unknown as GitAdapter;
    const blockedService = new GitService(repository(workspace), undefined, blockedAdapter, {
      publishApprovalAuthority: authority,
    });
    await expect(blockedService.approvePublish(actor, {
      workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head, userConfirmed: true,
    })).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'PERMISSION_DENIED',
        details: { reason: 'push-credential-helper', key: 'credential.helper' },
      },
    });
  });

  it('spends the exact binding immediately before the host-built publish', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    const now = 1_700_000_000_000;
    const consumed: Array<{ approvalId: string; binding: PublishApprovalBinding; now: number }> = [];
    const publishCalls: unknown[] = [];
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head,
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['file'],
            runtime: { ready: true },
          },
        };
      },
      async publish(cwd: string, request: unknown): Promise<unknown> {
        publishCalls.push([cwd, request]);
        return {
          ok: true,
          value: { remote: 'origin', branch: 'goal/publish', sha: head, targets: ['file'] },
        };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovalAuthority: {
        async record(): Promise<boolean> { return true; },
        async consume(approvalId: string, binding: PublishApprovalBinding, at: number): Promise<boolean> {
          consumed.push({ approvalId, binding, now: at });
          return true;
        },
      },
      now: (): number => now,
    });

    const result = await service.publish(
      { clientId: 'test', clientName: 'test' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head, approvalId: 'approval-1' },
    );

    expect(result).toMatchObject({
      ok: true,
      value: { remote: 'origin', branch: 'goal/publish', sha: head, targets: ['file'], approvalId: 'approval-1' },
    });
    expect(consumed).toEqual([{
      approvalId: 'approval-1',
      binding: { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head },
      now,
    }]);
    expect(publishCalls).toEqual([[workspace.realRootPath, {
      remote: 'origin', branch: 'goal/publish', expectedSha: head,
    }]]);
  });

  it('denies a publish without a live approval and spawns no Git child', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    let publishCalls = 0;
    const adapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head,
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['file'],
            runtime: { ready: true },
          },
        };
      },
      async publish(): Promise<unknown> {
        publishCalls += 1;
        return { ok: true, value: {} };
      },
    } as unknown as GitAdapter;
    const service = new GitService(repository(workspace), undefined, adapter, {
      publishApprovalAuthority: {
        async record(): Promise<boolean> { return true; },
        async consume(): Promise<boolean> { return false; },
      },
    });

    await expect(service.publish(
      { clientId: 'test', clientName: 'test' },
      { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head, approvalId: 'approval-1' },
    )).resolves.toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_REQUIRED', details: { reason: 'publish-approval-required' } },
    });
    expect(publishCalls).toBe(0);
  });

  it('refuses a publish before spending when the head moved or the default branch is unresolved', async () => {
    const workspace = await createWorkspace();
    const head = 'a'.repeat(40);
    let consumed = 0;
    const actor = { clientId: 'test', clientName: 'test' };
    const request = { workspaceId: workspace.id, remote: 'origin', branch: 'goal/publish', expectedSha: head, approvalId: 'approval-1' };
    const authority = {
      async record(): Promise<boolean> { return true; },
      async consume(): Promise<boolean> { consumed += 1; return true; },
    };

    const movedAdapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head: 'b'.repeat(40),
            defaultBranches: ['main'],
            protectedBranch: false,
            targets: ['file'],
            runtime: { ready: true },
          },
        };
      },
    } as unknown as GitAdapter;
    await expect(new GitService(repository(workspace), undefined, movedAdapter, { publishApprovalAuthority: authority })
      .publish(actor, request)).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'publish-head-moved' } },
    });

    const unresolvedAdapter = {
      async publishPreflight(): Promise<unknown> {
        return {
          ok: true,
          value: {
            head,
            defaultBranches: [],
            protectedBranch: false,
            targets: ['file'],
            runtime: { ready: true },
          },
        };
      },
    } as unknown as GitAdapter;
    await expect(new GitService(repository(workspace), undefined, unresolvedAdapter, { publishApprovalAuthority: authority })
      .publish(actor, request)).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'publish-default-branch-unresolved' } },
    });
    expect(consumed).toBe(0);
  });
});
