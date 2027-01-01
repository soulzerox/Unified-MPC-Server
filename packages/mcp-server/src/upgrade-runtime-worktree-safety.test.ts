import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import { GitService } from '@unified-mpc/application';
import type {
  FileActor,
  GoalWorktreeBlocker,
  GoalWorktreeClassificationEntry,
  GoalWorktreeClassificationReport,
  GoalWorktreeReconciliationRequest,
} from '@unified-mpc/application';
import { UpgradeRuntimeService } from './upgrade-runtime.js';
import { UpgradeRuntimeStateStore } from './upgrade-runtime-state-store.js';
import type { McpApplicationServices, McpToolExecutionContext } from './tools/tool-types.js';

const actor: FileActor = { clientId: 'client-a', clientName: 'test', sessionId: 'session-a' };
const workspaceId = 'ws-1';
const worktreePath = '.worktrees/agent-1';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function entry(options: {
  readonly blockers?: readonly GoalWorktreeBlocker[];
  readonly worktreePath?: string;
} = {}): GoalWorktreeClassificationEntry {
  const blockers = options.blockers ?? [];
  return {
    worktreePath: options.worktreePath ?? worktreePath,
    ref: 'main',
    owner: actor.clientId,
    disposition: blockers.length === 0 ? 'safe_to_clean' : 'keep',
    blockers,
    blockerDetails: blockers.map((blocker) => `${blocker} detail`),
  };
}

function report(entries: readonly GoalWorktreeClassificationEntry[]): GoalWorktreeClassificationReport {
  return {
    integrationBase: 'origin/main',
    entries,
    safeToCleanCount: entries.filter((item) => item.disposition === 'safe_to_clean').length,
    keepCount: entries.filter((item) => item.disposition === 'keep').length,
  };
}

interface Fixture {
  readonly runtime: UpgradeRuntimeService;
  readonly gitCalls: unknown[];
  readonly requests: unknown[];
  readonly state: UpgradeRuntimeStateStore;
}

interface FixtureOptions {
  /** Exit code and output the Git stub reports, so a refusal can be modelled. */
  readonly git?: { readonly exitCode: number; readonly stdout?: string; readonly stderr?: string };
  /** Skip creating the recorded directory to model a path the reconciler calls missing. */
  readonly materializePath?: boolean;
  /** Replace the Git port, e.g. to run the real service against a stub adapter. */
  readonly gitService?: (workspaceRoot: string) => McpApplicationServices['git'];
}

async function fixture(
  classify?: (request: GoalWorktreeReconciliationRequest) => Promise<Result<GoalWorktreeClassificationReport>>,
  options: FixtureOptions = {},
): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-worktree-safety-'));
  temporaryRoots.push(root);
  const workspaceRoot = path.join(root, 'repo');
  if (options.materializePath !== false) {
    await mkdir(path.join(workspaceRoot, worktreePath), { recursive: true });
  } else {
    await mkdir(workspaceRoot, { recursive: true });
  }
  const runtimeStatePath = path.join(root, 'upgrade-runtime.json');
  const state = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
  await state.updateShared(() => ({
    plugins: [],
    worktrees: [{
      workspaceId,
      worktreePath,
      ref: 'main',
      owner: actor.clientId,
      ownerSessionId: actor.sessionId,
      createdAt: '2026-11-11T00:00:00.000Z',
    }],
  }));

  const gitCalls: unknown[] = [];
  const requests: unknown[] = [];
  const runtime = new UpgradeRuntimeService({
    runtimeStatePath,
    platform: 'linux',
    ...(classify === undefined ? {} : {
      goalWorktrees: {
        async classify(request: GoalWorktreeReconciliationRequest): Promise<Result<GoalWorktreeClassificationReport>> {
          requests.push(request);
          return classify(request);
        },
      },
    }),
    workspaceInfo: {
      async info(): Promise<ReturnType<typeof ok>> {
        return ok({
          id: workspaceId,
          displayName: 'fixture',
          rootPath: workspaceRoot,
          realRootPath: workspaceRoot,
          createdAt: '2026-11-11T00:00:00.000Z',
        });
      },
    },
    git: options.gitService === undefined
      ? {
        // Removal must reach the purpose-scoped capability. `run` stays wired
        // to the same recorder so an accidental fallback to the agent-facing
        // gate still shows up in the assertions instead of throwing silently.
        async run(_actor, request): Promise<ReturnType<typeof ok>> {
          gitCalls.push({ ...request, viaRun: true });
          return ok({
            exitCode: options.git?.exitCode ?? 0,
            stdout: options.git?.stdout ?? 'removed',
            stderr: options.git?.stderr ?? '',
          });
        },
        async removeManagedWorktree(_actor, targetWorkspaceId, request): Promise<ReturnType<typeof ok>> {
          gitCalls.push({ workspaceId: targetWorkspaceId, args: ['worktree', 'remove', request.worktreePath] });
          return ok({
            exitCode: options.git?.exitCode ?? 0,
            stdout: options.git?.stdout ?? 'removed',
            stderr: options.git?.stderr ?? '',
          });
        },
      }
      : options.gitService(workspaceRoot),
  } as unknown as McpApplicationServices, actor);
  return { runtime, gitCalls, requests, state };
}

function remove(
  runtime: UpgradeRuntimeService,
  input: Record<string, unknown> = {},
  executionContext?: McpToolExecutionContext,
): Promise<Result<unknown>> {
  return runtime.execute('git_worktree_remove', {
    workspaceId,
    worktreePath,
    dryRun: false,
    userConfirmed: true,
    ...input,
  }, undefined, undefined, executionContext);
}

describe('git_worktree_remove worktree safety gate', () => {
  it('refuses to discard uncommitted work and leaves the ledger alone', async () => {
    const { runtime, gitCalls, requests, state } = await fixture(async () => ok(report([entry({ blockers: ['dirty'] })])));

    const refused = await remove(runtime);

    expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    if (!refused.ok) expect(refused.error.message).toContain('dirty detail');
    expect(gitCalls).toEqual([]);
    // Session scope is the default: removal stays strict to the owning session.
    expect(requests).toEqual([{ workspaceId, actor: { clientId: actor.clientId, sessionId: actor.sessionId } }]);
    expect((await state.readShared()).worktrees).toHaveLength(1);
  });

  it('refuses conflicted, unverifiable and leaselessly-owned worktrees but not a vanished path', async () => {
    const blocked = await fixture(async () => ok(report([entry({ blockers: ['unmerged_changes', 'dirty'] })])));
    await expect(remove(blocked.runtime)).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

    const unverifiable = await fixture(async () => ok(report([entry({ blockers: ['probe_failed'] })])));
    await expect(remove(unverifiable.runtime)).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

    const leased = await fixture(async () => ok(report([entry({ blockers: ['active_lease'] })])));
    await expect(remove(leased.runtime)).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

    // A missing directory whose registration still exists is removable: Git
    // prunes the stale registration and exits 0, so the ledger entry goes too.
    const vanished = await fixture(async () => ok(report([entry({ blockers: ['path_missing'] })])), { materializePath: false });
    const removed = await remove(vanished.runtime);
    expect(removed).toMatchObject({ ok: true, value: { status: 'completed' } });
    expect(vanished.gitCalls).toHaveLength(1);
    expect((await vanished.state.readShared()).worktrees).toEqual([]);
  });

  it('does not block on the advisory unintegrated head that a squash merge leaves behind', async () => {
    const { runtime, gitCalls } = await fixture(async () => ok(report([entry({ blockers: ['unintegrated_head'] })])));

    const removed = await remove(runtime);

    expect(removed).toMatchObject({ ok: true, value: { status: 'completed' } });
    expect(gitCalls).toEqual([{ workspaceId, args: ['worktree', 'remove', worktreePath] }]);
  });

  it('fails closed when classification or the ledger entry itself cannot be verified', async () => {
    const unclassified = await fixture(async () => err(appError('INTERNAL_ERROR', 'ledger unavailable')));
    const refused = await remove(unclassified.runtime);
    expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    if (!refused.ok) expect(refused.error.message).toContain('could not be verified');
    expect(unclassified.gitCalls).toEqual([]);

    const missing = await fixture(async () => ok(report([])));
    const missingRefused = await remove(missing.runtime);
    expect(missingRefused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(missing.gitCalls).toEqual([]);
  });

  it('reports the classification in a dry run without touching git or the ledger', async () => {
    const { runtime, gitCalls, state } = await fixture(async () => ok(report([entry({ blockers: ['dirty'] })])));

    const preview = await remove(runtime, { dryRun: true });

    expect(preview).toMatchObject({
      ok: true,
      value: {
        dryRun: true,
        worktreeSafety: { status: 'blocked', blockers: ['dirty'] },
      },
    });
    expect(gitCalls).toEqual([]);
    expect((await state.readShared()).worktrees).toHaveLength(1);
  });

  it('refuses a real removal when the reconciler is unavailable but still previews it', async () => {
    const { runtime, gitCalls, state } = await fixture();

    const preview = await remove(runtime, { dryRun: true });
    expect(preview).toMatchObject({ ok: true, value: { worktreeSafety: { status: 'unavailable' } } });

    const refused = await remove(runtime);
    expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    if (!refused.ok) expect(refused.error.message).toContain('reconciliation is unavailable');
    expect(gitCalls).toEqual([]);
    expect((await state.readShared()).worktrees).toHaveLength(1);
  });

  it('removes a clean worktree and drops its ledger entry', async () => {
    const { runtime, gitCalls, state } = await fixture(async () => ok(report([entry()])));

    const removed = await remove(runtime);

    expect(removed).toMatchObject({
      ok: true,
      value: {
        dryRun: false,
        status: 'completed',
        worktreeSafety: { status: 'clean', blockers: [] },
        result: { exitCode: 0 },
      },
    });
    expect(gitCalls).toEqual([{ workspaceId, args: ['worktree', 'remove', worktreePath] }]);
    expect((await state.readShared()).worktrees).toEqual([]);
  });

  it('reconciles an already-unregistered missing path without claiming a removal', async () => {
    const { runtime, gitCalls, state } = await fixture(
      async () => ok(report([entry({ blockers: ['path_missing'] })])),
      {
        materializePath: false,
        git: { exitCode: 128, stderr: "fatal: '.worktrees/agent-1' is not a working tree\n" },
      },
    );

    const reconciled = await remove(runtime);

    expect(reconciled).toMatchObject({ ok: true, value: { status: 'already_absent' } });
    expect(gitCalls).toHaveLength(1);
    expect((await state.readShared()).worktrees).toEqual([]);
  });

  it('reports a Git refusal as a conflict and keeps the ownership record', async () => {
    const { runtime, gitCalls, state } = await fixture(
      async () => ok(report([entry()])),
      { git: { exitCode: 128, stdout: '', stderr: 'fatal: cannot remove worktree: Permission denied\n' } },
    );

    const refused = await remove(runtime);

    expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
    if (!refused.ok) expect(refused.error.message).toContain('Permission denied');
    expect(gitCalls).toHaveLength(1);
    expect((await state.readShared()).worktrees).toHaveLength(1);
  });

  it('removes a clean ledger-owned worktree in standard mode through the purpose-scoped capability', async () => {
    let workspaceRoot = '';
    const calls: unknown[][] = [];
    const { runtime } = await fixture(
      async () => ok(report([entry()])),
      {
        gitService: (root) => {
          workspaceRoot = root;
          const workspace = {
            id: workspaceId,
            displayName: 'fixture',
            rootPath: root,
            realRootPath: root,
            createdAt: '2026-11-11T00:00:00.000Z',
          };
          return new GitService({
            async list(): Promise<Array<typeof workspace>> { return [workspace]; },
            async get(id: string): Promise<typeof workspace | null> { return id === workspaceId ? workspace : null; },
            async insert(): Promise<void> {},
            async delete(): Promise<void> {},
          }, undefined, {
            async run(cwd: string, args: readonly string[]) {
              calls.push([cwd, args]);
              return ok({ exitCode: 0, stdout: 'removed', stderr: '' });
            },
          } as unknown as ConstructorParameters<typeof GitService>[2]);
        },
      },
    );

    // No Full Bypass authorization is passed: this is the standard-mode path
    // that the agent-facing `git_run` gate keeps refusing.
    const removed = await remove(runtime);

    expect(removed).toMatchObject({ ok: true, value: { status: 'completed' } });
    expect(calls).toEqual([[workspaceRoot, ['worktree', 'remove', worktreePath]]]);
  });

  it('forwards bounded trace ids into managed worktree removals (#136)', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const cases: Array<{ readonly executionContext?: { readonly traceContext: { readonly traceId: string } }; readonly expected: string | undefined }> = [
      { executionContext: { traceContext: { traceId } }, expected: traceId },
      { executionContext: { traceContext: { traceId: 'not-a-trace-id' } }, expected: undefined },
      { expected: undefined },
    ];
    for (const testCase of cases) {
      const observedTraceIds: Array<string | undefined> = [];
      const { runtime } = await fixture(
        async () => ok(report([entry()])),
        {
          gitService: () => ({
            async removeManagedWorktree(
              _actor: FileActor,
              _targetWorkspaceId: string,
              request: { readonly traceId?: string },
            ): Promise<ReturnType<typeof ok>> {
              observedTraceIds.push(request.traceId);
              return ok({ exitCode: 0, stdout: 'removed', stderr: '' });
            },
          }) as unknown as McpApplicationServices['git'],
        },
      );

      await expect(runtime.execute('git_worktree_remove', {
        workspaceId,
        worktreePath,
        dryRun: false,
        userConfirmed: true,
      }, undefined, undefined, testCase.executionContext)).resolves.toMatchObject({ ok: true, value: { status: 'completed' } });
      expect(observedTraceIds).toEqual([testCase.expected]);
    }
  });

  it('forwards only a bounded trace id into worktree cleanup classification (#136)', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const cases: Array<{ readonly executionContext?: McpToolExecutionContext; readonly expected: string | undefined }> = [
      { executionContext: { traceContext: { traceId } }, expected: traceId },
      { executionContext: { traceContext: { traceId: 'not-a-trace-id' } }, expected: undefined },
      { expected: undefined },
    ];
    for (const testCase of cases) {
      const { runtime, requests } = await fixture(
        async () => ok(report([entry()])),
        {
          gitService: () => ({
            async removeManagedWorktree(): Promise<ReturnType<typeof ok>> {
              return ok({ exitCode: 0, stdout: 'removed', stderr: '' });
            },
          }) as unknown as McpApplicationServices['git'],
        },
      );
      await expect(remove(runtime, {}, testCase.executionContext)).resolves.toMatchObject({
        ok: true, value: { status: 'completed' },
      });
      expect(requests).toEqual([{
        workspaceId,
        actor: { clientId: actor.clientId, sessionId: actor.sessionId },
        ...(testCase.expected === undefined ? {} : { traceId: testCase.expected }),
      }]);
    }
  });

  it('never reconciles "not a working tree" while the path is still registered', async () => {
    const { runtime, state } = await fixture(
      async () => ok(report([entry()])),
      { git: { exitCode: 128, stderr: "fatal: '.worktrees/agent-1' is not a working tree\n" } },
    );

    const refused = await remove(runtime);

    expect(refused).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect((await state.readShared()).worktrees).toHaveLength(1);
  });
});
