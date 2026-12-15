import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GoalContinuationService, type GoalSnapshot, type RunGoalResult } from '@unified-mpc/application';
import { ScheduledContinuationService } from '@unified-mpc/application';
import type { ApprovalRequestService, FileActor, GoalRequestCancellationPort, GoalTaskCancellationPort } from '@unified-mpc/application';
import { appError, err, ok, type GoalTrackedTask, type Result, type ScheduledContinuationWorkerLiveness } from '@unified-mpc/domain';
import { WorkspaceService, type CanonicalSourceIdentity, type Workspace } from '@unified-mpc/workspace';
import { sweepStructuralGenerationRetention, type StructuralRetentionSweepReport } from '@unified-mpc/code-intelligence';
import { SqliteDatabase } from './database.js';
import { SqliteGoalRepository } from './goal-repository.js';
import { SqliteWorkspaceRepository } from './workspace-repository.js';
import { SqliteStructuralRecordStore } from './structural-record-repository.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; filename: string; workspace: Workspace }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-goal-'));
  temporaryRoots.push(root);
  return {
    root,
    filename: path.join(root, 'state.sqlite'),
    workspace: {
      id: 'workspace-1',
      displayName: 'Fixture',
      rootPath: root,
      realRootPath: root,
      createdAt: '2026-08-26T00:00:00.000Z',
    },
  };
}

async function open(
  filename: string,
  workspace: Workspace,
  now: () => Date,
  taskCancellation?: GoalTaskCancellationPort,
  requestCancellation?: GoalRequestCancellationPort,
  approvalCancellation?: Pick<ApprovalRequestService, 'cancelGoalApprovals'>,
): Promise<{
  database: SqliteDatabase;
  workspaces: SqliteWorkspaceRepository;
  repository: SqliteGoalRepository;
  service: GoalContinuationService;
  scheduledService: ScheduledContinuationService;
}> {
  const database = new SqliteDatabase(filename);
  const workspaces = new SqliteWorkspaceRepository(database);
  if (await workspaces.get(workspace.id) === null) await workspaces.insert(workspace);
  const repository = new SqliteGoalRepository(database);
  const scheduledService = new ScheduledContinuationService(repository, { now });
  const service = new GoalContinuationService(workspaces, repository, {
    now,
    scheduledContinuations: repository,
    goalExecutions: repository,
    executionCancellation: repository,
    ...(taskCancellation === undefined ? {} : { taskCancellation }),
    ...(requestCancellation === undefined ? {} : { requestCancellation }),
    ...(approvalCancellation === undefined ? {} : { approvalCancellation }),
  });
  return { database, workspaces, repository, service, scheduledService };
}

const actor = (sessionId: string, clientId = 'chatgpt-web-client'): FileActor => ({
  clientId,
  clientName: 'ChatGPT Web',
  sessionId,
});

const createRequest = {
  workspaceId: 'workspace-1',
  goalKey: 'release-v4.11-goal',
  objective: 'Finish the durable continuation implementation safely.',
  plan: {
    steps: [
      { id: 'implement', title: 'Implement typed persistence' },
      { id: 'verify', title: 'Run verification' },
    ],
  },
  leaseSeconds: 60,
} as const;

describe('durable goal continuation persistence', () => {
  it('keeps an existing goal discoverable after workspace archive and path relink', async () => {
    const { filename, root, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (!created.ok) throw new Error('goal create failed');

      await runtime.workspaces.archive(workspace.id, '2026-08-26T00:01:00.000Z');
      const relinked = await new WorkspaceService(runtime.workspaces).add('Relinked', root);

      expect(relinked).toMatchObject({ ok: true, value: { id: workspace.id } });
      await expect(runtime.service.getGoal(actor('session-b'), { goalId: created.value.goalId })).resolves.toMatchObject({
        ok: true,
        value: { goalId: created.value.goalId, workspaceId: workspace.id },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('binds a new durable goal to the pre-created Goal Workspace goal id', async () => {
    const { filename, root } = await fixture();
    const goalWorkspace: Workspace = {
      id: 'goal-workspace-1',
      displayName: 'Goal workspace',
      rootPath: root,
      realRootPath: root,
      createdAt: '2026-08-26T00:00:00.000Z',
      lifecycleKind: 'goal',
      goalId: 'goal-owner-1',
      parentWorkspaceId: 'project-1',
      goalWorkspaceKind: 'git_worktree',
      parentSource: 'committed_head',
      baseRevision: '622d02d6fa2d18c032dbd5bc876777dc58658573',
      branchName: 'goal/goal-owner-1',
      integrationState: 'pending',
    };
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, goalWorkspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), {
        workspaceId: goalWorkspace.id,
        goalKey: 'goal-workspace-binding',
        objective: 'Bind durable goal ownership to its isolated Goal Workspace.',
        plan: { steps: [{ id: 'implement', title: 'Implement safely' }] },
        leaseSeconds: 60,
      });

      expect(created).toMatchObject({
        ok: true,
        value: {
          acquired: true,
          goalId: goalWorkspace.goalId,
        },
      });
      await expect(runtime.repository.getById(goalWorkspace.goalId!)).resolves.toMatchObject({
        id: goalWorkspace.goalId,
        workspaceId: goalWorkspace.id,
        goalKey: 'goal-workspace-binding',
      });
    } finally {
      runtime.database.close();
    }
  });

  it('creates once, is idempotent by workspace + goalKey, and resumes after a runtime/database restart', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const first = await open(filename, workspace, () => now);
    const created = await first.service.runGoal(actor('session-a'), createRequest);
    expect(created).toMatchObject({
      ok: true,
      value: {
        acquired: true,
        goalKey: createRequest.goalKey,
        revision: 0,
        executionId: expect.any(String),
        executionGeneration: 1,
      },
    });
    if (!created.ok) throw new Error('goal create failed');
    const goalId = created.value.goalId;
    const executionId = created.value.executionId;
    const leaseToken = created.value.leaseToken;
    expect(leaseToken).toEqual(expect.any(String));

    const duplicate = await first.service.runGoal(actor('session-a'), createRequest);
    expect(duplicate).toMatchObject({
      ok: true,
      value: {
        acquired: false,
        goalId,
        executionId,
        executionGeneration: 1,
        retryAfterSeconds: expect.any(Number),
      },
    });
    expect((await first.repository.list({ ownerClientId: actor('session-a').clientId, workspaceId: workspace.id, limit: 20 }))).toHaveLength(1);
    first.database.close();

    now = new Date('2026-08-26T00:01:01.000Z');
    const second = await open(filename, workspace, () => now);
    const resumed = await second.service.runGoal(actor('session-b'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 60 });
    expect(resumed).toMatchObject({
      ok: true,
      value: {
        acquired: true,
        goalId,
        revision: 0,
        executionId: expect.any(String),
        executionGeneration: 2,
      },
    });
    if (!resumed.ok || resumed.value.executionId === undefined) throw new Error('goal resume failed');
    expect(resumed.value.executionId).not.toBe(executionId);
    expect(resumed.value.leaseToken).not.toBe(leaseToken);
    await expect(second.service.getGoal(actor('session-c'), { goalId })).resolves.toMatchObject({
      ok: true,
      value: {
        executionId: resumed.value.executionId,
        executionGeneration: 2,
      },
    });
    const executions = await second.repository.listGoalExecutions({ goalId, limit: 20 });
    expect(executions).toEqual([
      expect.objectContaining({
        id: resumed.value.executionId,
        goalId,
        workspaceId: workspace.id,
        executionGeneration: 2,
        leaseGeneration: 2,
        receiptState: 'active',
      }),
      expect.objectContaining({
        id: executionId,
        goalId,
        workspaceId: workspace.id,
        executionGeneration: 1,
        leaseGeneration: 1,
        receiptState: 'superseded',
      }),
    ]);
    await expect(second.repository.getExecutionById(resumed.value.executionId)).resolves.toMatchObject({
      id: resumed.value.executionId,
      goalId,
      executionGeneration: 2,
      receiptState: 'active',
    });
    await expect(second.repository.getExecutionById('missing-execution')).resolves.toBeNull();
    await expect(second.repository.listGoalExecutions({ goalId, limit: 1 })).resolves.toEqual([
      expect.objectContaining({ id: resumed.value.executionId, executionGeneration: 2 }),
    ]);
    expect(JSON.stringify(executions)).not.toContain(String(leaseToken));
    expect(JSON.stringify(executions)).not.toContain(String(resumed.value.leaseToken));
    second.database.close();
  });

  it('refuses a stale execution task handle and cancels only the exact active generation', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const first = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (!first.ok || first.value.executionId === undefined) throw new Error('first execution failed');

      now = new Date('2026-08-26T00:01:01.000Z');
      const second = await runtime.service.runGoal(actor('session-b'), {
        workspaceId: workspace.id,
        goalKey: createRequest.goalKey,
        leaseSeconds: 60,
      });
      if (!second.ok || second.value.executionId === undefined) throw new Error('second execution failed');

      const staleCancel = await runtime.service.cancelGoalExecution(actor('session-stale'), {
        executionId: first.value.executionId,
        executionGeneration: 1,
        summary: 'stale task cancellation must be fenced',
        evidence: [{ kind: 'note', value: 'test:stale-execution-handle' }],
      });
      expect(staleCancel).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      });
      await expect(runtime.service.getGoal(actor('session-check'), { goalId: first.value.goalId })).resolves.toMatchObject({
        ok: true,
        value: {
          status: 'active',
          executionId: second.value.executionId,
          executionGeneration: 2,
        },
      });

      const exactCancel = await runtime.service.cancelGoalExecution(actor('session-current'), {
        executionId: second.value.executionId,
        executionGeneration: 2,
        summary: 'cancel exact current execution',
        evidence: [{ kind: 'note', value: 'test:exact-execution-handle' }],
      });
      expect(exactCancel).toMatchObject({
        ok: true,
        value: {
          status: 'cancelled',
          executionId: second.value.executionId,
          executionGeneration: 2,
        },
      });
      await expect(runtime.repository.getExecutionById(second.value.executionId)).resolves.toMatchObject({
        id: second.value.executionId,
        executionGeneration: 2,
        receiptState: 'terminal',
      });
      await expect(runtime.repository.getExecutionById(first.value.executionId)).resolves.toMatchObject({
        id: first.value.executionId,
        executionGeneration: 1,
        receiptState: 'superseded',
      });
    } finally {
      runtime.database.close();
    }
  });

  it('keeps the current released execution generation cancellable until a takeover supersedes it', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (
        !created.ok
        || created.value.executionId === undefined
        || created.value.leaseToken === undefined
      ) {
        throw new Error('goal create failed');
      }

      const released = await runtime.service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'waiting',
        summary: 'release the lease for durable continuation',
        stepUpdates: [],
        nextAction: 'resume later',
        blockers: [],
        evidence: [{ kind: 'note', value: 'test:released-execution' }],
        releaseLease: true,
      });
      expect(released).toMatchObject({
        ok: true,
        value: {
          executionId: created.value.executionId,
          executionGeneration: 1,
        },
      });
      await expect(runtime.repository.getExecutionById(created.value.executionId)).resolves.toMatchObject({
        receiptState: 'released',
      });

      const cancelled = await runtime.service.cancelGoalExecution(actor('session-b'), {
        executionId: created.value.executionId,
        executionGeneration: 1,
        summary: 'cancel released current execution',
        evidence: [{ kind: 'note', value: 'test:cancel-released-current-execution' }],
      });
      expect(cancelled).toMatchObject({
        ok: true,
        value: {
          status: 'cancelled',
          executionId: created.value.executionId,
          executionGeneration: 1,
        },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('counts only active workspace goals for the host Projects summary', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const created = await runtime.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');

    await expect(runtime.repository.countWorkspaceGoalsForHost(workspace.id)).resolves.toBe(1);
    await expect(runtime.repository.listWorkspaceGoalsForHost(workspace.id)).resolves.toHaveLength(1);

    await expect(runtime.service.finishGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: created.value.revision,
      status: 'failed',
      summary: 'Closed as failed for host goal-count verification.',
      evidence: [],
    })).resolves.toMatchObject({ ok: true, value: { status: 'failed' } });

    await expect(runtime.repository.countWorkspaceGoalsForHost(workspace.id)).resolves.toBe(0);
    await expect(runtime.repository.listWorkspaceGoalsForHost(workspace.id)).resolves.toEqual([]);
    runtime.database.close();
  });

  it('persists a goal Ponytail override across restart and changes it only through leased checkpoint CAS', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const first = await open(filename, workspace, () => now);
    const created = await first.service.runGoal(actor('session-a'), { ...createRequest, ponytailMode: 'full' });
    expect(created).toMatchObject({ ok: true, value: { acquired: true, revision: 0, ponytailMode: 'full' } });
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
    const goalId = created.value.goalId;
    first.database.close();

    const second = await open(filename, workspace, () => now);
    const persisted = await second.service.getGoal(actor('session-b'), { goalId });
    expect(persisted).toMatchObject({ ok: true, value: { ponytailMode: 'full' } });
    expect(second.database.connection.prepare('SELECT ponytail_mode FROM goals WHERE id = ?').get(goalId))
      .toMatchObject({ ponytail_mode: 'full' });

    const unleasedChange = await second.service.runGoal(actor('session-b'), {
      workspaceId: workspace.id,
      goalKey: createRequest.goalKey,
      ponytailMode: 'ultra',
    });
    expect(unleasedChange).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: expect.stringContaining('Omit ponytailMode when resuming an existing goal'),
      },
    });

    now = new Date('2026-08-26T00:01:01.000Z');
    const resumed = await second.service.runGoal(actor('session-b'), {
      workspaceId: workspace.id,
      goalKey: createRequest.goalKey,
    });
    expect(resumed).toMatchObject({ ok: true, value: { acquired: true, ponytailMode: 'full' } });
    if (!resumed.ok || resumed.value.leaseToken === undefined) throw new Error('goal resume failed');

    const inherited = await second.service.checkpointGoal(actor('session-b'), {
      goalId,
      leaseToken: resumed.value.leaseToken,
      expectedRevision: resumed.value.revision,
      currentPhase: 'policy',
      summary: 'Return the goal to inherited Ponytail policy.',
      stepUpdates: [],
      nextAction: 'Continue with inherited policy.',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
      ponytailMode: 'inherit',
      releaseLease: true,
    });
    expect(inherited).toMatchObject({ ok: true, value: { revision: 1, ponytailMode: 'inherit' } });
    expect(second.database.connection.prepare('SELECT ponytail_mode FROM goals WHERE id = ?').get(goalId))
      .toMatchObject({ ponytail_mode: null });
    second.database.close();
  });

  it('allows a different client to resume the same workspace goal while isolating other workspaces', async () => {
    const { filename, workspace, root } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const otherWorkspace: Workspace = {
      id: 'workspace-2', displayName: 'Other', rootPath: path.join(root, 'other'), realRootPath: path.join(root, 'other'), createdAt: workspace.createdAt,
    };
    await runtime.workspaces.insert(otherWorkspace);
    const created = await runtime.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok) throw new Error('goal create failed');

    now = new Date('2026-08-26T00:01:01.000Z');
    const resumed = await runtime.service.runGoal(actor('session-b'), { workspaceId: workspace.id, goalKey: createRequest.goalKey });
    expect(resumed).toMatchObject({ ok: true, value: { goalId: created.value.goalId, acquired: true } });
    if (!resumed.ok || resumed.value.leaseToken === undefined) throw new Error('goal resume failed');
    const released = await runtime.service.checkpointGoal(actor('session-b'), {
      goalId: created.value.goalId,
      leaseToken: resumed.value.leaseToken,
      expectedRevision: resumed.value.revision,
      currentPhase: 'handoff',
      summary: 'Release the workspace goal for another authorized client.',
      stepUpdates: [],
      nextAction: 'Resume from another client.',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
      releaseLease: true,
    });
    expect(released).toMatchObject({ ok: true });

    const crossClient = await runtime.service.runGoal(actor('other-session', 'other-client'), { workspaceId: workspace.id, goalKey: createRequest.goalKey });
    expect(crossClient).toMatchObject({
      ok: true,
      value: { goalId: created.value.goalId, acquired: true },
    });
    if (!crossClient.ok || crossClient.value.leaseToken === undefined) throw new Error('cross-client goal resume failed');
    await expect(runtime.repository.getById(created.value.goalId)).resolves.toMatchObject({
      ownerClientId: 'chatgpt-web-client',
      leaseOwnerClientId: 'other-client',
      leaseOwnerSessionId: 'other-session',
    });
    await expect(runtime.service.checkpointGoal(actor('other-session', 'other-client'), {
      goalId: created.value.goalId,
      leaseToken: crossClient.value.leaseToken,
      expectedRevision: crossClient.value.revision,
      currentPhase: 'cross-client',
      summary: 'Continue the workspace goal from a different client.',
      stepUpdates: [],
      nextAction: 'Keep working from the new client.',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
      releaseLease: true,
    })).resolves.toMatchObject({ ok: true });
    await expect(runtime.service.getGoal(actor('other-session', 'other-client'), { goalId: created.value.goalId })).resolves.toMatchObject({
      ok: true,
      value: { goalId: created.value.goalId, workspaceId: workspace.id },
    });
    await expect(runtime.service.listGoals(actor('other-session', 'other-client'), { workspaceId: workspace.id })).resolves.toMatchObject({
      ok: true,
      value: { goals: [expect.objectContaining({ goalId: created.value.goalId, workspaceId: workspace.id })] },
    });
    await expect(runtime.service.listGoals(actor('other-session', 'other-client'), { workspaceId: otherWorkspace.id })).resolves.toMatchObject({
      ok: true,
      value: { goals: [] },
    });
    const finisher = await runtime.service.runGoal(actor('finish-session', 'third-client'), { workspaceId: workspace.id, goalKey: createRequest.goalKey });
    expect(finisher).toMatchObject({ ok: true, value: { acquired: true } });
    if (!finisher.ok || finisher.value.leaseToken === undefined) throw new Error('cross-client finish lease failed');
    await expect(runtime.service.reconcileGoals(actor('reconcile-session', 'fourth-client'), {
      workspaceId: workspace.id,
      goalIds: [created.value.goalId],
      reason: 'abandoned',
      summary: 'Preview reconciliation from another authorized client.',
      apply: false,
    })).resolves.toMatchObject({
      ok: true,
      value: { results: [expect.objectContaining({ goalId: created.value.goalId, disposition: 'live_lease' })] },
    });
    await expect(runtime.service.finishGoal(actor('finish-session', 'third-client'), {
      goalId: created.value.goalId,
      leaseToken: finisher.value.leaseToken,
      expectedRevision: finisher.value.revision,
      status: 'failed',
      summary: 'Finish from another client after a seamless workspace handoff.',
      evidence: [],
    })).resolves.toMatchObject({ ok: true, value: { status: 'failed', completionState: 'completed' } });
    await expect(runtime.service.getGoal(actor('session-b'), { workspaceId: otherWorkspace.id, goalKey: createRequest.goalKey })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    runtime.database.close();
  });

  it('allows only one concurrent lease winner and permits takeover only after expiry', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const first = await open(filename, workspace, () => now);
    const initial = await first.service.runGoal(actor('creator'), createRequest);
    if (!initial.ok || initial.value.leaseToken === undefined) throw new Error('goal create failed');
    await first.service.checkpointGoal(actor('creator'), {
      goalId: initial.value.goalId,
      leaseToken: initial.value.leaseToken,
      expectedRevision: initial.value.revision,
      currentPhase: 'ready',
      summary: 'Ready for the next scheduled turn.',
      stepUpdates: [],
      nextAction: 'Acquire the next lease.',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
      releaseLease: true,
    });

    const second = await open(filename, workspace, () => now);
    const [left, right] = await Promise.all([
      first.service.runGoal(actor('scheduled-a'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 30 }),
      second.service.runGoal(actor('scheduled-b'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 30 }),
    ]);
    const winners = [left, right].filter((entry) => entry.ok && entry.value.acquired);
    expect(winners).toHaveLength(1);
    expect([left, right].filter((entry) => entry.ok && !entry.value.acquired)).toHaveLength(1);

    const held = await first.service.runGoal(actor('scheduled-c'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 30 });
    expect(held).toMatchObject({ ok: true, value: { acquired: false, retryAfterSeconds: expect.any(Number) } });
    now = new Date('2026-08-26T00:00:31.000Z');
    const takeover = await first.service.runGoal(actor('scheduled-d'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 30 });
    expect(takeover).toMatchObject({ ok: true, value: { acquired: true } });
    first.database.close();
    second.database.close();
  });

  it('recovers a stale rolling-worker lease after one minute of trustworthy inactivity and invalidates the old worker generation', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const prepared = await runtime.scheduledService.prepareScheduledContinuation(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'rolling-work',
        summary: 'Rolling work has one native watchdog.',
        stepUpdates: [],
        nextAction: 'Resume safely if this worker disappears.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
        successorDelayMinutes: 25,
        executionPreference: 'cloud',
      });
      if (!prepared.ok) throw new Error('successor prepare failed');
      const scheduled = await runtime.scheduledService.recordScheduledContinuationReceipt(actor('session-a'), {
        continuationId: prepared.value.continuation.continuationId,
        expectedVersion: prepared.value.continuation.version,
        outcome: 'created',
        nativeTaskId: 'native-stale-lease-recovery',
        dueAt: prepared.value.continuation.dueAt,
        runsOn: 'cloud',
      });
      expect(scheduled).toMatchObject({ ok: true, value: { status: 'scheduled' } });

      const recoveryService = new GoalContinuationService(runtime.workspaces, runtime.repository, {
        now: (): Date => now,
        scheduledContinuations: runtime.repository,
        workerLiveness: {
          observe: async (goalId, trackedTasks): Promise<ScheduledContinuationWorkerLiveness> => {
            const goal = await runtime.repository.getById(goalId);
            if (goal === null) throw new Error('goal missing during liveness probe');
            return {
              trustworthy: true,
              observedAt: now.toISOString(),
              leaseGeneration: goal.leaseGeneration,
              leaseActivitySeq: goal.leaseActivitySeq,
              liveFencedCallCount: 0,
              blockingTaskStates: trackedTasks
                .filter((task) => task.role === 'blocking_job')
                .map((task) => ({ taskId: task.taskId, provider: task.provider, state: 'terminal' as const })),
            };
          },
        },
      });

      now = new Date('2026-08-26T00:00:30.000Z');
      const tooSoon = await recoveryService.runGoal(actor('session-b'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 600 });
      expect(tooSoon).toMatchObject({ ok: true, value: { acquired: false, retryAfterSeconds: 30 } });

      now = new Date('2026-08-26T00:01:01.000Z');
      const recovered = await recoveryService.runGoal(actor('session-c'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 600 });
      expect(recovered).toMatchObject({
        ok: true,
        value: {
          acquired: true,
          leaseRecovery: 'stale_worker_recovered',
          goalId: created.value.goalId,
          leaseGeneration: prepared.value.goal.leaseGeneration + 1,
        },
      });

      const staleWorker = await runtime.service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: prepared.value.goal.revision,
        currentPhase: 'stale-worker',
        summary: 'This worker must no longer own the goal.',
        stepUpdates: [],
        nextAction: 'Must fail.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
      });
      expect(staleWorker).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    } finally {
      runtime.database.close();
    }
  });

  it.each([1, 120])(
    'immediately recovers an orphaned foreground lease with %i seconds elapsed when trustworthy liveness proves no worker exists',
    async (elapsedSeconds) => {
    const { filename, workspace } = await fixture();
    const startedAt = new Date('2026-08-26T00:00:00.000Z');
    let now = startedAt;
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('foreground-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      now = new Date(startedAt.getTime() + elapsedSeconds * 1_000);

      const recoveryService = new GoalContinuationService(runtime.workspaces, runtime.repository, {
        now: (): Date => now,
        workerLiveness: {
          observe: async (goalId, trackedTasks): Promise<ScheduledContinuationWorkerLiveness> => {
            const goal = await runtime.repository.getById(goalId);
            if (goal === null) throw new Error('goal missing during liveness probe');
            return {
              trustworthy: true,
              observedAt: now.toISOString(),
              leaseGeneration: goal.leaseGeneration,
              leaseActivitySeq: goal.leaseActivitySeq,
              liveFencedCallCount: 0,
              blockingTaskStates: trackedTasks
                .filter((task) => task.role === 'blocking_job')
                .map((task) => ({ taskId: task.taskId, provider: task.provider, state: 'absent' as const })),
            };
          },
        },
      });

      const recovered = await recoveryService.runGoal(actor('foreground-b'), {
        workspaceId: workspace.id,
        goalKey: createRequest.goalKey,
        leaseSeconds: 600,
      });
      expect(recovered).toMatchObject({
        ok: true,
        value: {
          acquired: true,
          leaseRecovery: 'stale_worker_recovered',
          goalId: created.value.goalId,
          leaseGeneration: created.value.leaseGeneration + 1,
        },
      });

      const staleWorker = await runtime.service.checkpointGoal(actor('foreground-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'stale-foreground-worker',
        summary: 'The orphaned foreground lease must no longer be valid.',
        stepUpdates: [],
        nextAction: 'Must fail.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
      });
      expect(staleWorker).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    } finally {
      runtime.database.close();
    }
  });

  it('does not reclaim an unexpired foreground lease while trustworthy liveness still sees a fenced worker call', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('foreground-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok) throw new Error('goal create failed');

      const recoveryService = new GoalContinuationService(runtime.workspaces, runtime.repository, {
        now: (): Date => now,
        scheduledContinuations: runtime.repository,
        workerLiveness: {
          observe: async (goalId): Promise<ScheduledContinuationWorkerLiveness> => {
            const goal = await runtime.repository.getById(goalId);
            if (goal === null) throw new Error('goal missing during liveness probe');
            return {
              trustworthy: true,
              observedAt: now.toISOString(),
              leaseGeneration: goal.leaseGeneration,
              leaseActivitySeq: goal.leaseActivitySeq,
              liveFencedCallCount: 1,
              blockingTaskStates: [],
            };
          },
        },
      });

      const held = await recoveryService.runGoal(actor('foreground-b'), {
        workspaceId: workspace.id,
        goalKey: createRequest.goalKey,
        leaseSeconds: 600,
      });
      expect(held).toMatchObject({
        ok: true,
        value: { acquired: false, goalId: created.value.goalId, retryAfterSeconds: 600 },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('does not reclaim an unexpired foreground lease while a blocking task is still running', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('foreground-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const checkpointed = await runtime.service.checkpointGoal(actor('foreground-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'blocking-verification',
        summary: 'A blocking verification task is still running.',
        stepUpdates: [],
        nextAction: 'Wait for the blocking task to finish.',
        blockers: [],
        evidence: [],
        trackedTasks: [
          { taskId: 'verification-job', provider: 'shell', role: 'blocking_job', cancelWithGoal: true },
        ],
      });
      if (!checkpointed.ok) throw new Error('goal checkpoint failed');

      const recoveryService = new GoalContinuationService(runtime.workspaces, runtime.repository, {
        now: (): Date => now,
        scheduledContinuations: runtime.repository,
        workerLiveness: {
          observe: async (goalId, trackedTasks): Promise<ScheduledContinuationWorkerLiveness> => {
            const goal = await runtime.repository.getById(goalId);
            if (goal === null) throw new Error('goal missing during liveness probe');
            return {
              trustworthy: true,
              observedAt: now.toISOString(),
              leaseGeneration: goal.leaseGeneration,
              leaseActivitySeq: goal.leaseActivitySeq,
              liveFencedCallCount: 0,
              blockingTaskStates: trackedTasks.map((task) => ({
                taskId: task.taskId,
                provider: task.provider,
                state: 'running' as const,
              })),
            };
          },
        },
      });

      const held = await recoveryService.runGoal(actor('foreground-b'), {
        workspaceId: workspace.id,
        goalKey: createRequest.goalKey,
        leaseSeconds: 600,
      });
      expect(held).toMatchObject({
        ok: true,
        value: {
          acquired: false,
          goalId: created.value.goalId,
          leaseGeneration: checkpointed.value.leaseGeneration,
          retryAfterSeconds: 600,
        },
      });
    } finally {
      runtime.database.close();
    }
  });

  it.each(['unavailable', 'ambiguous'] as const)(
    'fails closed when foreground lease liveness is %s',
    async (livenessMode) => {
      const { filename, workspace } = await fixture();
      const now = new Date('2026-08-26T00:00:00.000Z');
      const runtime = await open(filename, workspace, () => now);
      try {
        const created = await runtime.service.runGoal(actor('foreground-a'), { ...createRequest, leaseSeconds: 600 });
        if (!created.ok) throw new Error('goal create failed');

        const recoveryService = new GoalContinuationService(runtime.workspaces, runtime.repository, {
          now: (): Date => now,
          scheduledContinuations: runtime.repository,
          workerLiveness: {
            observe: async (goalId): Promise<ScheduledContinuationWorkerLiveness> => {
              if (livenessMode === 'unavailable') throw new Error('liveness provider unavailable');
              const goal = await runtime.repository.getById(goalId);
              if (goal === null) throw new Error('goal missing during liveness probe');
              return {
                trustworthy: false,
                observedAt: now.toISOString(),
                leaseGeneration: goal.leaseGeneration,
                leaseActivitySeq: goal.leaseActivitySeq,
                liveFencedCallCount: 0,
                blockingTaskStates: [],
              };
            },
          },
        });

        const held = await recoveryService.runGoal(actor('foreground-b'), {
          workspaceId: workspace.id,
          goalKey: createRequest.goalKey,
          leaseSeconds: 600,
        });
        expect(held).toMatchObject({
          ok: true,
          value: {
            acquired: false,
            goalId: created.value.goalId,
            leaseGeneration: created.value.leaseGeneration,
            retryAfterSeconds: 600,
          },
        });
      } finally {
        runtime.database.close();
      }
    },
  );

  it('allows exactly one concurrent early-orphan takeover winner before lease expiry', async () => {
    const { filename, workspace } = await fixture();
    const startedAt = new Date('2026-08-26T00:00:00.000Z');
    let now = startedAt;
    const first = await open(filename, workspace, () => now);
    const second = await open(filename, workspace, () => now);
    try {
      const created = await first.service.runGoal(actor('foreground-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      now = new Date(startedAt.getTime() + 1_000);

      let observedCount = 0;
      let releaseProbes!: () => void;
      const bothProbed = new Promise<void>((resolve) => {
        releaseProbes = resolve;
      });
      const createWorkerLiveness = (repository: SqliteGoalRepository): { observe: (goalId: string, trackedTasks: readonly GoalTrackedTask[]) => Promise<ScheduledContinuationWorkerLiveness> } => ({
        observe: async (
          goalId: string,
          trackedTasks: readonly GoalTrackedTask[],
        ): Promise<ScheduledContinuationWorkerLiveness> => {
          const goal = await repository.getById(goalId);
          if (goal === null) throw new Error('goal missing during liveness probe');
          observedCount += 1;
          if (observedCount === 2) releaseProbes();
          await bothProbed;
          return {
            trustworthy: true,
            observedAt: now.toISOString(),
            leaseGeneration: goal.leaseGeneration,
            leaseActivitySeq: goal.leaseActivitySeq,
            liveFencedCallCount: 0,
            blockingTaskStates: trackedTasks
              .filter((task) => task.role === 'blocking_job')
              .map((task) => ({ taskId: task.taskId, provider: task.provider, state: 'absent' as const })),
          };
        },
      });

      const firstRecovery = new GoalContinuationService(first.workspaces, first.repository, {
        now: (): Date => now,
        workerLiveness: createWorkerLiveness(first.repository),
      });
      const secondRecovery = new GoalContinuationService(second.workspaces, second.repository, {
        now: (): Date => now,
        workerLiveness: createWorkerLiveness(second.repository),
      });

      const [left, right] = await Promise.all([
        firstRecovery.runGoal(actor('foreground-b'), {
          workspaceId: workspace.id,
          goalKey: createRequest.goalKey,
          leaseSeconds: 600,
        }),
        secondRecovery.runGoal(actor('foreground-c'), {
          workspaceId: workspace.id,
          goalKey: createRequest.goalKey,
          leaseSeconds: 600,
        }),
      ]);

      const winners = [left, right].filter((entry) => entry.ok && entry.value.acquired);
      const losers = [left, right].filter((entry) => entry.ok && !entry.value.acquired);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(winners[0]).toMatchObject({
        ok: true,
        value: {
          goalId: created.value.goalId,
          leaseGeneration: created.value.leaseGeneration + 1,
          leaseRecovery: 'stale_worker_recovered',
        },
      });

      const staleWorker = await first.service.checkpointGoal(actor('foreground-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'stale-racing-worker',
        summary: 'The pre-takeover worker must be fenced after the CAS winner rotates generation.',
        stepUpdates: [],
        nextAction: 'Must fail.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
      });
      expect(staleWorker).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    } finally {
      first.database.close();
      second.database.close();
    }
  });

  it('enforces CAS revisions, renews the lease, and persists append-only checkpoint history plus active task IDs across restart', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const first = await open(filename, workspace, () => now);
    const created = await first.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');

    now = new Date('2026-08-26T00:00:20.000Z');
    const checkpointed = await first.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: 0,
      currentPhase: 'implementation',
      summary: 'Repository migration is implemented.',
      stepUpdates: [{ stepId: 'implement', status: 'completed', summary: 'SQLite CAS is in place.' }],
      nextAction: 'Check existing background task before starting verification.',
      blockers: [],
      evidence: [{ kind: 'path', value: 'packages/storage/src/goal-repository.ts' }],
      activeTaskIds: ['durable-task-123'],
    });
    expect(checkpointed).toMatchObject({
      ok: true,
      value: { revision: 1, activeTaskIds: ['durable-task-123'], leaseExpiresAt: '2026-08-26T00:01:20.000Z' },
    });

    await expect(first.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: 0,
      currentPhase: 'stale',
      summary: 'This stale turn must not win.',
      stepUpdates: [],
      nextAction: 'none',
      blockers: [],
      evidence: [],
      activeTaskIds: [],
    })).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT', recoverable: true } });
    first.database.close();

    const second = await open(filename, workspace, () => now);
    const snapshot = await second.service.getGoal(actor('session-b'), { goalId: created.value.goalId });
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        revision: 1,
        activeTaskIds: ['durable-task-123'],
        completedSteps: [expect.objectContaining({ id: 'implement' })],
        lastCheckpoint: expect.objectContaining({ revision: 1, summary: 'Repository migration is implemented.' }),
      },
    });
    const persisted = await second.repository.getById(created.value.goalId);
    expect(persisted?.checkpoints).toHaveLength(1);
    expect(persisted?.checkpoints[0]).toMatchObject({ revision: 1, summary: 'Repository migration is implemented.' });
    second.database.close();
  });

  it('keeps terminal goals terminal and never reopens them through runGoal', async () => {
    const { filename, workspace } = await fixture();
    const runtime = await open(filename, workspace, () => new Date('2026-08-26T00:00:00.000Z'));
    const created = await runtime.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
    const accepted = await runtime.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: created.value.revision,
      currentPhase: 'acceptance',
      summary: 'All durable work and verification steps passed.',
      stepUpdates: [
        { stepId: 'implement', status: 'completed', summary: 'Implementation accepted.' },
        { stepId: 'verify', status: 'completed', summary: 'Verification accepted.' },
      ],
      nextAction: '',
      blockers: [],
      evidence: [{ kind: 'hash', value: 'sha256:abc123' }],
      activeTaskIds: [],
    });
    if (!accepted.ok) throw new Error('acceptance checkpoint failed');
    const finished = await runtime.service.finishGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: accepted.value.revision,
      status: 'completed',
      summary: 'All acceptance criteria passed.',
      evidence: [{ kind: 'hash', value: 'sha256:abc123' }],
    });
    expect(finished).toMatchObject({ ok: true, value: { status: 'completed', revision: 2 } });

    const rerun = await runtime.service.runGoal(actor('session-b'), { workspaceId: workspace.id, goalKey: createRequest.goalKey });
    expect(rerun).toMatchObject({ ok: true, value: { status: 'completed', acquired: false, goalId: created.value.goalId } });
    expect(rerun.ok && 'leaseToken' in rerun.value).toBe(false);
    runtime.database.close();
  });

  it('fails closed on corrupted authoritative state and never stores raw lease tokens or sensitive checkpoint text', async () => {
    const { filename, workspace } = await fixture();
    const runtime = await open(filename, workspace, () => new Date('2026-08-26T00:00:00.000Z'));
    const created = await runtime.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
    const secret = 'sk-test-SUPERSECRET0123456789';
    const leaseRow = runtime.database.connection.prepare('SELECT lease_token_hash FROM goals WHERE id = ?').get(created.value.goalId);
    expect(JSON.stringify(leaseRow)).not.toContain(created.value.leaseToken);
    expect(JSON.stringify(leaseRow)).toMatch(/[a-f0-9]{64}/);

    const checkpointed = await runtime.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: created.value.revision,
      currentPhase: 'verification',
      summary: `Verification key ${secret} must never persist.`,
      stepUpdates: [],
      nextAction: `Do not print ${secret}`,
      blockers: [`token=${secret}`],
      evidence: [{ kind: 'note', value: `Authorization: Bearer ${secret}` }],
      activeTaskIds: ['task-safe-id'],
    });
    expect(JSON.stringify(checkpointed)).not.toContain(secret);
    const raw = runtime.database.connection.prepare('SELECT summary, next_action, blockers_json, evidence_json FROM goal_checkpoints WHERE goal_id = ?').get(created.value.goalId);
    expect(JSON.stringify(raw)).not.toContain(secret);

    runtime.database.connection.prepare('UPDATE goals SET plan_json = ? WHERE id = ?').run('{broken-json', created.value.goalId);
    await expect(runtime.service.getGoal(actor('session-a'), { goalId: created.value.goalId })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    runtime.database.close();
  }, 20_000);

  it('simulates a dead turn and resumes the same active task after lease expiry without repeating the mutation', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    let mutationCount = 0;
    const first = await open(filename, workspace, () => now);
    const created = await first.service.runGoal(actor('timed-out-session'), { ...createRequest, leaseSeconds: 30 });
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
    if (!created.value.activeTaskIds.includes('task-long-1')) mutationCount += 1;
    const checkpointed = await first.service.checkpointGoal(actor('timed-out-session'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: 0,
      currentPhase: 'long-test',
      summary: 'Started one durable verification task before the turn expired.',
      stepUpdates: [],
      nextAction: 'Inspect task-long-1 status; do not start a duplicate command.',
      blockers: [],
      evidence: [{ kind: 'task', value: 'task-long-1' }],
      activeTaskIds: ['task-long-1'],
    });
    expect(checkpointed).toMatchObject({ ok: true, value: { revision: 1 } });
    first.database.close();

    now = new Date('2026-08-26T00:00:31.000Z');
    const second = await open(filename, workspace, () => now);
    const resumed = await second.service.runGoal(actor('scheduled-next-session'), { workspaceId: workspace.id, goalKey: createRequest.goalKey, leaseSeconds: 30 });
    expect(resumed).toMatchObject({
      ok: true,
      value: {
        acquired: true,
        goalId: created.value.goalId,
        revision: 1,
        activeTaskIds: ['task-long-1'],
        nextAction: 'Inspect task-long-1 status; do not start a duplicate command.',
      },
    });
    if (resumed.ok && !resumed.value.activeTaskIds.includes('task-long-1')) mutationCount += 1;
    expect(mutationCount).toBe(1);
    const listed = await second.service.listGoals(actor('scheduled-next-session'), { workspaceId: workspace.id, limit: 20 });
    expect(listed).toMatchObject({ ok: true, value: { goals: [expect.objectContaining({ goalId: created.value.goalId })] } });
    second.database.close();
  });

  it('persists goal-relative task roles and provider bindings across restart', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const first = await open(filename, workspace, () => now);
    const created = await first.service.runGoal(actor('session-a'), createRequest);
    if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
    const trackedTasks = [
      { taskId: 'verification-job', provider: 'shell' as const, role: 'blocking_job' as const, cancelWithGoal: true },
      { taskId: 'delegated-research', provider: 'agent_swarm' as const, role: 'blocking_job' as const, cancelWithGoal: true },
      { taskId: 'xampp-mariadb', provider: 'process' as const, role: 'supporting_service' as const, cancelWithGoal: false },
    ];
    const checkpointed = await first.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: 0,
      currentPhase: 'verification',
      summary: 'Track the bounded job separately from the shared database service.',
      stepUpdates: [],
      nextAction: 'Wait for the verification job.',
      blockers: [],
      evidence: [],
      trackedTasks,
    });
    expect(checkpointed).toMatchObject({
      ok: true,
      value: { activeTaskIds: ['verification-job', 'delegated-research'], trackedTasks },
    });
    first.database.close();

    const second = await open(filename, workspace, () => now);
    try {
      await expect(second.service.getGoal(actor('session-b'), { goalId: created.value.goalId })).resolves.toMatchObject({
        ok: true,
        value: { activeTaskIds: ['verification-job', 'delegated-research'], trackedTasks },
      });
      const raw = second.database.connection.prepare('SELECT tracked_tasks_json, active_task_ids_json FROM goals WHERE id = ?').get(created.value.goalId);
      expect(raw).toMatchObject({ tracked_tasks_json: JSON.stringify(trackedTasks), active_task_ids_json: JSON.stringify(['verification-job', 'delegated-research']) });
    } finally {
      second.database.close();
    }
  });

  it('does not cancel a shared supporting service when cancelling a goal', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const calls: string[] = [];
    const taskCancellation: GoalTaskCancellationPort = {
      async cancelForGoal(_ownerClientId, _workspaceId, tasks) {
        return tasks.map((task) => {
          const taskId = typeof task === 'string' ? task : task.taskId;
          calls.push(taskId);
          return { taskId, status: 'cancelled' as const, providers: [] };
        });
      },
    };
    const runtime = await open(filename, workspace, () => now, taskCancellation);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      await runtime.service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: 0,
        currentPhase: 'verification',
        summary: 'Keep the shared database service alive.',
        stepUpdates: [],
        nextAction: 'Cancel only goal-owned work.',
        blockers: [],
        evidence: [],
        trackedTasks: [
          { taskId: 'owned-job', provider: 'shell', role: 'blocking_job', cancelWithGoal: true },
          { taskId: 'shared-db', provider: 'process', role: 'supporting_service', cancelWithGoal: false },
        ],
      });
      const cancelled = await runtime.service.cancelGoal(actor('session-b'), {
        goalId: created.value.goalId,
        expectedRevision: 1,
        summary: 'Stop the goal-owned job.',
        evidence: [],
      });
      expect(cancelled).toMatchObject({
        ok: true,
        value: {
          trackedTaskIds: ['owned-job', 'shared-db'],
          trackedTasks: [
            { taskId: 'owned-job', provider: 'shell', role: 'blocking_job', cancelWithGoal: true },
            { taskId: 'shared-db', provider: 'process', role: 'supporting_service', cancelWithGoal: false },
          ],
          taskCancellations: [
            { taskId: 'owned-job', status: 'cancelled' },
            { taskId: 'shared-db', status: 'skipped', error: 'Task remains running because cancelWithGoal=false' },
          ],
          allTasksStopped: false,
        },
      });
      expect(calls).toEqual(['owned-job']);
      expect((await runtime.repository.getById(created.value.goalId))?.checkpoints.at(-1)).toMatchObject({
        trackedTasks: [
          { taskId: 'owned-job', provider: 'shell', role: 'blocking_job', cancelWithGoal: true },
          { taskId: 'shared-db', provider: 'process', role: 'supporting_service', cancelWithGoal: false },
        ],
      });
    } finally {
      runtime.database.close();
    }
  });

  it('cancels an active goal from another client after lease expiry and stops every legacy-tracked task', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const calls: Array<{ ownerClientId: string; workspaceId: string; taskId: string }> = [];
    const taskCancellation: GoalTaskCancellationPort = {
      async cancelForGoal(ownerClientId, workspaceId, taskIds) {
        return taskIds.map((taskId) => {
          calls.push({ ownerClientId, workspaceId, taskId });
          return { taskId, status: 'cancelled' as const, providers: [] };
        });
      },
    };
    const requestCancellations: string[] = [];
    const requestCancellation: GoalRequestCancellationPort = {
      register: () => ({ accepted: true, done: Promise.resolve(), release: () => undefined }),
      async cancelForGoal(goalId) {
        requestCancellations.push(goalId);
        return { goalId, requested: 1, stopped: 1, remaining: 0, timedOut: false, requestIds: ['call-live'] };
      },
    };
    const runtime = await open(filename, workspace, () => now, taskCancellation, requestCancellation);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), { ...createRequest, leaseSeconds: 30 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const checkpointed = await runtime.service.checkpointGoal(actor('session-a'), {
      goalId: created.value.goalId,
      leaseToken: created.value.leaseToken,
      expectedRevision: created.value.revision,
      currentPhase: 'running',
      summary: 'Three managed tasks are still tracked.',
      stepUpdates: [],
      nextAction: 'Cancel all tracked work.',
      blockers: [],
      evidence: [],
      activeTaskIds: ['process-task', 'codex-task', 'shell-task'],
      });
      expect(checkpointed).toMatchObject({ ok: true, value: { revision: 1 } });

      now = new Date('2026-08-26T00:00:31.000Z');
      const cancelled = await runtime.service.cancelGoal(actor('session-b', 'other-client'), {
        goalId: created.value.goalId,
        expectedRevision: 1,
        summary: 'User cancelled the goal and all tracked background work.',
        evidence: [{ kind: 'note', value: 'manual cancellation' }],
      });
      expect(cancelled).toMatchObject({
      ok: true,
      value: {
        status: 'cancelled',
        revision: 2,
        activeTaskIds: [],
        trackedTaskIds: ['process-task', 'codex-task', 'shell-task'],
        allTasksStopped: true,
        allRequestsStopped: true,
        requestCancellation: {
          goalId: created.value.goalId,
          requested: 1,
          stopped: 1,
          remaining: 0,
          timedOut: false,
          requestIds: ['call-live'],
        },
        taskCancellations: [
          { taskId: 'process-task', status: 'cancelled' },
          { taskId: 'codex-task', status: 'cancelled' },
          { taskId: 'shell-task', status: 'cancelled' },
        ],
      },
      });
      expect(calls).toEqual([
      { ownerClientId: 'chatgpt-web-client', workspaceId: 'workspace-1', taskId: 'process-task' },
      { ownerClientId: 'chatgpt-web-client', workspaceId: 'workspace-1', taskId: 'codex-task' },
      { ownerClientId: 'chatgpt-web-client', workspaceId: 'workspace-1', taskId: 'shell-task' },
      ]);
      expect(requestCancellations).toEqual([created.value.goalId]);
      expect(await runtime.repository.getById(created.value.goalId)).toMatchObject({ status: 'cancelled', activeTaskIds: [] });
      expect((await runtime.repository.getById(created.value.goalId))?.checkpoints.at(-1)).toMatchObject({
        revision: 2,
        activeTaskIds: ['process-task', 'codex-task', 'shell-task'],
      });
    } finally {
      runtime.database.close();
    }
  });

  it('revokes the cancelled goal approvals with exact workspace, goal and clock (#19 §13)', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const calls: Array<{ workspaceId: string; goalId: string; now: number }> = [];
    const approvalCancellation: Pick<ApprovalRequestService, 'cancelGoalApprovals'> = {
      async cancelGoalApprovals(input) {
        calls.push({ workspaceId: input.workspaceId, goalId: input.goalId, now: input.now });
        return ['approval-1', 'approval-2'];
      },
    };
    const runtime = await open(filename, workspace, () => now, undefined, undefined, approvalCancellation);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (!created.ok) throw new Error('goal create failed');

      now = new Date('2026-08-26T00:00:05.000Z');
      const cancelled = await runtime.service.cancelGoal(actor('session-a'), {
        goalId: created.value.goalId,
        expectedRevision: created.value.revision,
        summary: 'Cancel the goal and its approvals.',
        evidence: [],
      });
      expect(cancelled).toMatchObject({
        ok: true,
        value: { status: 'cancelled', cancelledApprovalIds: ['approval-1', 'approval-2'] },
      });
      expect(calls).toEqual([{
        workspaceId: 'workspace-1',
        goalId: created.value.goalId,
        now: now.getTime(),
      }]);
    } finally {
      runtime.database.close();
    }
  });

  it('keeps the goal cancellation intact when the approval store fails (#19 §13)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const approvalCancellation: Pick<ApprovalRequestService, 'cancelGoalApprovals'> = {
      async cancelGoalApprovals() {
        throw new Error('approval store unavailable');
      },
    };
    const runtime = await open(filename, workspace, () => now, undefined, undefined, approvalCancellation);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), createRequest);
      if (!created.ok) throw new Error('goal create failed');

      const cancelled = await runtime.service.cancelGoal(actor('session-a'), {
        goalId: created.value.goalId,
        expectedRevision: created.value.revision,
        summary: 'Cancel the goal while the approval store is down.',
        evidence: [],
      });
      expect(cancelled).toMatchObject({
        ok: true,
        value: { status: 'cancelled', cancelledApprovalIds: [] },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('keeps a cancelled goal wake cleanup-only until the exact recurring native task is non-runnable', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    try {
      const created = await runtime.service.runGoal(actor('session-a'), { ...createRequest, leaseSeconds: 600 });
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const prepared = await runtime.scheduledService.prepareScheduledContinuation(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'running',
        summary: 'A successor is armed while work continues.',
        stepUpdates: [],
        nextAction: 'Continue the goal.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
        successorDelayMinutes: 25,
        executionPreference: 'cloud',
      });
      expect(prepared).toMatchObject({ ok: true, value: { continuation: { status: 'prepared' } } });
      if (!prepared.ok) throw new Error('successor prepare failed');
      const scheduled = await runtime.scheduledService.recordScheduledContinuationReceipt(actor('session-a'), {
        continuationId: prepared.value.continuation.continuationId,
        expectedVersion: prepared.value.continuation.version,
        outcome: 'created',
        nativeTaskId: 'native-cancel-me',
        dueAt: prepared.value.continuation.dueAt,
        runsOn: 'cloud',
      });
      expect(scheduled).toMatchObject({ ok: true, value: { status: 'scheduled' } });
      await runtime.repository.beginGoalFencedMutation({
        callId: 'live-call-before-cancel',
        goalId: created.value.goalId,
        workspaceId: workspace.id,
        ownerClientId: 'chatgpt-web-client',
        ownerSessionId: 'session-a',
        leaseTokenHash: createHash('sha256').update(created.value.leaseToken).digest('hex'),
        leaseGeneration: prepared.value.goal.leaseGeneration,
        startedAt: '2026-08-26T00:00:05.000Z',
        expiresAt: '2026-08-26T00:01:05.000Z',
      });
      expect((await runtime.repository.observeGoalFencedMutations(created.value.goalId, '2026-08-26T00:00:06.000Z')).liveFencedCallCount).toBe(1);

      now = new Date('2026-08-26T00:00:05.000Z');
      const cancelled = await runtime.service.cancelGoal(actor('session-b'), {
        goalId: created.value.goalId,
        expectedRevision: prepared.value.goal.revision,
        summary: 'Stop the goal and prevent its obsolete wake from continuing.',
        evidence: [{ kind: 'note', value: 'manual cancellation' }],
      });
      expect(cancelled).toMatchObject({
        ok: true,
        value: {
          status: 'cancelled',
          scheduledTaskCancellation: {
            action: 'make_native_task_non_runnable',
            nativeTaskId: 'native-cancel-me',
            receiptRequired: true,
            requiredEffect: 'non_runnable',
          },
        },
      });
      expect((await runtime.repository.observeGoalFencedMutations(created.value.goalId, '2026-08-26T00:00:06.000Z')).liveFencedCallCount).toBe(0);

      const lateWake = await runtime.scheduledService.claimScheduledContinuation(actor('session-c'), {
        continuationId: prepared.value.continuation.continuationId,
      });
      expect(lateWake).toMatchObject({
        ok: true,
        value: {
          outcome: 'terminal_cleanup_required',
          goal: { status: 'cancelled' },
          continuation: { status: 'cancel_required', nativeTaskId: 'native-cancel-me' },
        },
      });
      if (!lateWake.ok) throw new Error('late cleanup wake failed');
      expect('leaseToken' in lateWake.value).toBe(false);
      expect((await runtime.repository.getById(created.value.goalId))?.status).toBe('cancelled');
    } finally {
      runtime.database.close();
    }
  });

  it('pins structural generations at checkpoint and releases them at finish (#131)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const acquired: string[] = [];
    const released: string[] = [];
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      structuralReferences: {
        acquire: async (input): Promise<Result<{ readonly pins: number }>> => {
          acquired.push(`${input.repositoryId}:${input.generationId}:${input.holder.id}`);
          return ok({ pins: 1 });
        },
        release: async (input): Promise<Result<{ readonly pins: number }>> => {
          released.push(`${input.repositoryId}:${input.generationId}:${input.holder.id}`);
          return ok({ pins: 0 });
        },
      },
    });
    try {
      const created = await service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const pin = { repositoryId: 'repo-1', generationId: `sha256:${'a'.repeat(64)}` };
      const checkpoint = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'implement',
        summary: 'pin the generation this goal reads',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin],
      });
      if (!checkpoint.ok) throw new Error('checkpoint failed');
      expect(acquired).toEqual([`repo-1:${pin.generationId}:${created.value.goalId}`]);
      expect((await runtime.repository.getById(created.value.goalId))?.structuralGenerationPins).toEqual([pin]);

      // Re-declaring the same pin at the next checkpoint acquires nothing new.
      const again = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: checkpoint.value.revision,
        currentPhase: 'implement',
        summary: 'still pinned',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin],
      });
      if (!again.ok) throw new Error('second checkpoint failed');
      expect(acquired).toHaveLength(1);

      // A failed checkpoint write releases only the pins that call newly acquired (#131):
      // pin2 comes and goes, pin1 (held from earlier checkpoints) stays held.
      const pin2 = { repositoryId: 'repo-1', generationId: `sha256:${'b'.repeat(64)}` };
      const stale = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: checkpoint.value.revision,
        currentPhase: 'implement',
        summary: 'stale revision must fail',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin2],
      });
      expect(stale.ok).toBe(false);
      expect(released).toEqual([`repo-1:${pin2.generationId}:${created.value.goalId}`]);

      const finished = await service.finishGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: again.value.revision,
        status: 'failed',
        summary: 'terminal',
        evidence: [],
      });
      expect(finished.ok).toBe(true);
      expect(released).toEqual([
        `repo-1:${pin2.generationId}:${created.value.goalId}`,
        `repo-1:${pin.generationId}:${created.value.goalId}`,
      ]);
    } finally {
      runtime.database.close();
    }
  });

  it('surfaces leaked structural pins on the terminal result when release fails (#131)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      structuralReferences: {
        acquire: async (): Promise<Result<{ readonly pins: number }>> => ok({ pins: 1 }),
        release: async (): Promise<Result<{ readonly pins: number }>> => err(appError('INTERNAL_ERROR', 'release down')),
      },
    });
    try {
      const created = await service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const pin = { repositoryId: 'repo-1', generationId: `sha256:${'c'.repeat(64)}` };
      const checkpoint = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'implement',
        summary: 'pin then fail release',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin],
      });
      if (!checkpoint.ok) throw new Error('checkpoint failed');

      const finished = await service.finishGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: checkpoint.value.revision,
        status: 'failed',
        summary: 'terminal',
        evidence: [],
      });
      if (!finished.ok) throw new Error('finish failed');
      // The terminal write is durable and reports success for the goal itself, but the
      // leaked pin is visible on the result instead of silently dropped (#131 review note).
      expect(finished.value.status).toBe('failed');
      expect(finished.value.structuralPinsLeaked).toEqual([pin]);
    } finally {
      runtime.database.close();
    }
  });

  it('releases structural pins when reconcileGoals terminals the goal (#131)', async () => {
    const { filename, workspace } = await fixture();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const released: string[] = [];
    const approvalRevocations: Array<{ workspaceId: string; goalId: string; now: number }> = [];
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      scheduledContinuations: runtime.repository,
      approvalCancellation: {
        async cancelGoalApprovals(input): Promise<readonly string[]> {
          approvalRevocations.push({ workspaceId: input.workspaceId, goalId: input.goalId, now: input.now });
          return ['approval-reconciled'];
        },
      },
      workerLiveness: {
        observe: async (goalId: string): Promise<ScheduledContinuationWorkerLiveness> => {
          const goal = await runtime.repository.getById(goalId);
          if (goal === null) throw new Error('goal missing during liveness probe');
          return {
            trustworthy: true,
            observedAt: now.toISOString(),
            leaseGeneration: goal.leaseGeneration,
            leaseActivitySeq: goal.leaseActivitySeq,
            liveFencedCallCount: 0,
            blockingTaskStates: [],
          };
        },
      },
      structuralReferences: {
        acquire: async (): Promise<Result<{ readonly pins: number }>> => ok({ pins: 1 }),
        release: async (input): Promise<Result<{ readonly pins: number }>> => {
          released.push(`${input.repositoryId}:${input.generationId}:${input.holder.id}`);
          return ok({ pins: 0 });
        },
      },
    });
    try {
      const created = await service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      const pin = { repositoryId: 'repo-1', generationId: `sha256:${'d'.repeat(64)}` };
      const checkpoint = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'implement',
        summary: 'pin then abandon',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin],
      });
      if (!checkpoint.ok) throw new Error('checkpoint failed');

      // Lease (60s) expired and no live worker observes: reconcile terminals the goal,
      // and the terminal transition must release the accumulated pin (#1208 review note).
      now = new Date('2026-08-26T00:02:00.000Z');
      const reconciled = await service.reconcileGoals(actor('reconcile-session'), {
        workspaceId: workspace.id,
        goalIds: [created.value.goalId],
        reason: 'abandoned',
        summary: 'abandoned after lease expiry',
        apply: true,
      });
      if (!reconciled.ok) throw new Error('reconcile failed');
      expect(reconciled.value.results).toEqual([
        expect.objectContaining({ goalId: created.value.goalId, disposition: 'reconciled' }),
      ]);
      // Revoked ids are reported, like every other terminal path (#19 §13). Absence stays
      // ambiguous: the sweep is best-effort, so a failure reports nothing too.
      expect(reconciled.value.results[0]?.cancelledApprovalIds).toEqual(['approval-reconciled']);
      expect(released).toEqual([`repo-1:${pin.generationId}:${created.value.goalId}`]);
      expect(approvalRevocations).toEqual([{
        workspaceId: workspace.id,
        goalId: created.value.goalId,
        now: now.getTime(),
      }]);
      await expect(runtime.repository.getById(created.value.goalId)).resolves.toMatchObject({ status: 'cancelled' });
    } finally {
      runtime.database.close();
    }
  });

  it('revokes the goal approvals when finishGoal reaches a terminal status (#19 §13)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const approvalRevocations: Array<{ workspaceId: string; goalId: string; now: number }> = [];
    // Reading the stored row from inside the sweep pins the ordering the fix rests on:
    // revoked only after the terminal write is durable, never while the goal is active.
    const statusAtRevocation: string[] = [];
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      approvalCancellation: {
        async cancelGoalApprovals(input): Promise<readonly string[]> {
          approvalRevocations.push({ workspaceId: input.workspaceId, goalId: input.goalId, now: input.now });
          const goal = await runtime.repository.getById(input.goalId);
          if (goal === null) throw new Error('goal missing at approval revocation');
          statusAtRevocation.push(goal.status);
          return ['approval-blocked'];
        },
      },
    });
    try {
      const created = await service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
      // `blocked` is terminal: the goal that justified its approvals is over, and the
      // grants must not survive it even though this is not the cancellation path.
      const finished = await service.finishGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        status: 'blocked',
        summary: 'blocked on an external dependency',
        evidence: [],
      });
      if (!finished.ok) throw new Error('finish failed');
      expect(finished.value.status).toBe('blocked');
      expect(finished.value.cancelledApprovalIds).toEqual(['approval-blocked']);
      expect(approvalRevocations).toEqual([{
        workspaceId: workspace.id,
        goalId: created.value.goalId,
        now: now.getTime(),
      }]);
      expect(statusAtRevocation).toEqual(['blocked']);
    } finally {
      runtime.database.close();
    }
  });

  it('releases structural pins when cancelGoalExecution terminals the goal (#131)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    const released: string[] = [];
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      goalExecutions: runtime.repository,
      executionCancellation: runtime.repository,
      structuralReferences: {
        acquire: async (): Promise<Result<{ readonly pins: number }>> => ok({ pins: 1 }),
        release: async (input): Promise<Result<{ readonly pins: number }>> => {
          released.push(`${input.repositoryId}:${input.generationId}:${input.holder.id}`);
          return ok({ pins: 0 });
        },
      },
    });
    try {
      const created = await service.runGoal(actor('session-a'), createRequest);
      if (!created.ok || created.value.leaseToken === undefined || created.value.executionId === undefined) {
        throw new Error('goal create failed');
      }
      const pin = { repositoryId: 'repo-1', generationId: `sha256:${'e'.repeat(64)}` };
      const checkpoint = await service.checkpointGoal(actor('session-a'), {
        goalId: created.value.goalId,
        leaseToken: created.value.leaseToken,
        expectedRevision: created.value.revision,
        currentPhase: 'implement',
        summary: 'pin then cancel execution',
        stepUpdates: [],
        nextAction: 'continue',
        blockers: [],
        evidence: [],
        structuralGenerationPins: [pin],
      });
      if (!checkpoint.ok) throw new Error('checkpoint failed');

      const cancelled = await service.cancelGoalExecution(actor('session-a'), {
        executionId: created.value.executionId,
        executionGeneration: 1,
        summary: 'cancel exact execution',
        evidence: [{ kind: 'note', value: 'test:pin-release-cancel-execution' }],
      });
      expect(cancelled).toMatchObject({ ok: true, value: { status: 'cancelled' } });
      expect(released).toEqual([`repo-1:${pin.generationId}:${created.value.goalId}`]);
    } finally {
      runtime.database.close();
    }
  });

  it('cleanup of one goal never deletes a generation another goal still pins (#131 §18)', async () => {
    const { filename, workspace } = await fixture();
    const now = new Date('2026-08-26T00:00:00.000Z');
    const runtime = await open(filename, workspace, () => now);
    // Injected clock: written_at ordering must not depend on wall-clock ties
    // between the two generation writes (hash order would break the keep window).
    let storeNow = new Date('2026-08-26T00:00:00.000Z');
    const store = new SqliteStructuralRecordStore(runtime.database, { now: (): Date => storeNow });
    // Real registry: checkpoint pins land in the same store retention reads.
    const service = new GoalContinuationService(runtime.workspaces, runtime.repository, {
      now: (): Date => now,
      structuralReferences: store,
    });
    const identityFor = (commitChar: string): CanonicalSourceIdentity => ({
      repository_id: 'repo-1',
      manifest_id: 'manifest-1',
      revision_id: `revision-${commitChar}`,
      commit_sha: commitChar.repeat(40),
      tree_oid: 'b'.repeat(40),
      ref: 'refs/heads/main',
    });
    const writeGeneration = async (identity: CanonicalSourceIdentity): Promise<string> => {
      const written = await store.writeGeneration({
        identity,
        records: [{
          path: 'src/a.ts',
          identity,
          fingerprint: `sha256:${'c'.repeat(64)}`,
          language: 'typescript',
          symbols: [],
          imports: [],
        }],
      });
      if (!written.ok) throw new Error(written.error.message);
      return written.value.generationId;
    };
    const sweep = async (): Promise<Result<StructuralRetentionSweepReport>> => sweepStructuralGenerationRetention({
      inventory: store,
      store,
      references: store,
      deletion: store,
      keep: 1,
      apply: true,
      goalPins: {
        inventory: store,
        registry: store,
        dispositions: {
          goalPinDisposition: async (holder) => {
            const goal = await runtime.repository.getById(holder.goalId);
            return ok(goal === null || goal.status !== 'active' ? 'release' as const : 'keep' as const);
          },
        },
      },
    });
    try {
      const pinnedIdentity = identityFor('a');
      const pinnedGenerationId = await writeGeneration(pinnedIdentity);
      // A newer generation pushes the pinned one past the keep window.
      storeNow = new Date('2026-08-26T00:01:00.000Z');
      await writeGeneration(identityFor('e'));
      const pin = { repositoryId: 'repo-1', generationId: pinnedGenerationId };

      const runAndPin = async (goalKey: string): Promise<{ created: RunGoalResult; checkpoint: GoalSnapshot }> => {
        const created = await service.runGoal(actor('session-a'), { ...createRequest, goalKey });
        if (!created.ok || created.value.leaseToken === undefined) throw new Error('goal create failed');
        const checkpoint = await service.checkpointGoal(actor('session-a'), {
          goalId: created.value.goalId,
          leaseToken: created.value.leaseToken,
          expectedRevision: created.value.revision,
          currentPhase: 'implement',
          summary: 'pin shared generation',
          stepUpdates: [],
          nextAction: 'continue',
          blockers: [],
          evidence: [],
          structuralGenerationPins: [pin],
        });
        if (!checkpoint.ok) throw new Error('checkpoint failed');
        return { created: created.value, checkpoint: checkpoint.value };
      };
      const first = await runAndPin(createRequest.goalKey);
      const second = await runAndPin('second-goal');
      await expect(store.isReferenced(pinnedGenerationId)).resolves.toEqual(ok(true));

      // Finish the first goal: its pin releases, but the second goal still holds the generation.
      const finishedFirst = await service.finishGoal(actor('session-a'), {
        goalId: first.created.goalId,
        leaseToken: first.created.leaseToken!,
        expectedRevision: first.checkpoint.revision,
        status: 'failed',
        summary: 'terminal',
        evidence: [],
      });
      expect(finishedFirst.ok).toBe(true);
      const sweepAfterFirst = await sweep();
      if (!sweepAfterFirst.ok) throw new Error(sweepAfterFirst.error.message);
      expect(sweepAfterFirst.value.repositories[0]).toMatchObject({ blocked: 1, deleted: 0 });
      await expect(store.hasGeneration({ identity: pinnedIdentity })).resolves.toEqual(ok(true));

      // Finish the second goal: now unreferenced, the sweep deletes it.
      const finishedSecond = await service.finishGoal(actor('session-a'), {
        goalId: second.created.goalId,
        leaseToken: second.created.leaseToken!,
        expectedRevision: second.checkpoint.revision,
        status: 'failed',
        summary: 'terminal',
        evidence: [],
      });
      expect(finishedSecond.ok).toBe(true);
      const sweepAfterSecond = await sweep();
      if (!sweepAfterSecond.ok) throw new Error(sweepAfterSecond.error.message);
      expect(sweepAfterSecond.value.repositories[0]).toMatchObject({ droppable: 1, deleted: 1 });
      await expect(store.hasGeneration({ identity: pinnedIdentity })).resolves.toEqual(ok(false));
    } finally {
      runtime.database.close();
    }
  });
});
