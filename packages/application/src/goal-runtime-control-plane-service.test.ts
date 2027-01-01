import { describe, expect, it } from 'vitest';
import {
  type WorkspaceAdmissionReceipt,
  GOAL_RUNTIME_CONTRACT_VERSION,
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  type AppendGoalRuntimeEventRequest,
  ContextBroker,
  ContextBrokerValidationError,
  type ContextCapsule,
  type ContextLease,
  type GoalRecord,
  type GoalRuntimeEventRecord,
  type GoalRuntimeEventRepository,
  type GoalRuntimeSnapshotRecord,
  type GoalRuntimeSnapshotRepository,
} from '@unified-mpc/domain';
import { SqliteDatabase, SqliteContextBrokerSnapshotRepository, SqliteWorkspaceRepository } from '@unified-mpc/storage';
import {
  ContextBrokerService,
  GoalRuntimeControlPlaneError,
  GoalRuntimeControlPlaneService,
} from './goal-runtime-control-plane-service.js';
import type { GoalWorkspaceAdmissionObservation, GoalWorkspaceIntegrationObservation, GoalWorkspaceTruthObservation } from './goal-workspace-truth-reader.js';

const workspaceId = 'workspace-1';

function goal(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return {
    id: 'goal-1',
    goalKey: 'runtime-producer',
    workspaceId,
    ownerClientId: 'client-1',
    objective: 'Publish truthful runtime state.',
    plan: { steps: [] },
    status: 'active',
    revision: 1,
    currentPhase: 'inspect',
    nextAction: 'continue',
    blockers: [],
    activeTaskIds: [],
    leaseGeneration: 1,
    executionId: 'execution-1',
    executionGeneration: 1,
    leaseActivitySeq: 0,
    leaseHeartbeatAt: '2026-09-22T00:00:00.000Z',
    leaseExpiresAt: '2026-09-22T00:10:00.000Z',
    createdAt: '2026-09-21T23:59:00.000Z',
    updatedAt: '2026-09-22T00:00:00.000Z',
    checkpoints: [],
    ...overrides,
  };
}

function fixture(options: {
  goals?: readonly GoalRecord[];
  snapshot?: GoalRuntimeSnapshotRecord;
  events?: readonly GoalRuntimeEventRecord[];
  replayWindowMissed?: boolean;
  workspaceTruth?: {
    read(workspaceId: string, traceId?: string): Promise<GoalWorkspaceTruthObservation>;
    readIntegration?(goalId: string): Promise<GoalWorkspaceIntegrationObservation>;
  };
  workspaceAdmission?: { readAdmission(workspaceId: string, traceId?: string): Promise<GoalWorkspaceAdmissionObservation> };
  workspaceAdmissionReceipt?: {
    getAdmissionReceipt(workspaceId: string): Promise<WorkspaceAdmissionReceipt | null>;
    compareAndSwapAdmissionReceipt?(workspaceId: string, expectedGeneration: number, leaseGeneration: number, receipt: WorkspaceAdmissionReceipt): Promise<boolean>;
  };
  runtimeAdmissionIdentity?: {
    runtimeDeploymentId: string; runtimeGeneration: string; runtimeBuildVersion: string; runtimeBuildCommit: string;
    runtimeBuildDirty: boolean; runtimeProtocolGeneration: number; runtimeStartedAt: string;
  };
  now?: () => Date;
} = {}): {
  readonly service: GoalRuntimeControlPlaneService;
  readonly stored: GoalRuntimeSnapshotRecord[];
  readonly records: GoalRuntimeEventRecord[];
  readonly setGoal: (entry: GoalRecord) => void;
} {
  const goals = new Map((options.goals ?? [goal()]).map((entry) => [entry.id, entry]));
  const snapshotByGoal = new Map<string, GoalRuntimeSnapshotRecord>();
  if (options.snapshot !== undefined) {
    snapshotByGoal.set(options.snapshot.projection.goalId, options.snapshot);
  }
  const stored: GoalRuntimeSnapshotRecord[] = [];
  const records = [...(options.events ?? [])];

  const snapshots: GoalRuntimeSnapshotRepository = {
    getGoalRuntimeSnapshot: async (goalId) => snapshotByGoal.get(goalId) ?? null,
    listWorkspaceGoalRuntimeSnapshots: async (request) => [...snapshotByGoal.values()]
      .filter((entry) => entry.projection.workspaceId === request.workspaceId)
      .slice(0, request.limit),
    storeGoalRuntimeSnapshot: async (request) => {
      const snapshot = {
        projection: request.projection,
        lastEventSequence: request.lastEventSequence,
        updatedAt: request.updatedAt,
      };
      snapshotByGoal.set(request.projection.goalId, snapshot);
      stored.push(snapshot);
      return snapshot;
    },
  };

  const events: GoalRuntimeEventRepository = {
    appendGoalRuntimeEvent: async (request: AppendGoalRuntimeEventRequest) => {
      const existing = records.find((entry) => entry.event.eventId === request.event.eventId);
      if (existing !== undefined) return { appended: false, record: existing };
      const record: GoalRuntimeEventRecord = {
        sequence: (records.at(-1)?.sequence ?? 0) + 1,
        event: request.event,
        recordedAt: request.recordedAt,
      };
      records.push(record);
      return { appended: true, record };
    },
    replayWorkspaceGoalRuntimeEvents: async (request) => {
      const scoped = records.filter((entry) => entry.event.workspaceId === request.workspaceId);
      const oldest = scoped[0]?.sequence;
      const latest = scoped.at(-1)?.sequence;
      const after = request.afterSequence ?? -1;
      return {
        events: scoped.filter((entry) => entry.sequence > after).slice(0, request.limit),
        ...(oldest === undefined ? {} : { oldestAvailableSequence: oldest }),
        ...(latest === undefined ? {} : { latestSequence: latest }),
        replayWindowMissed: options.replayWindowMissed === true,
      };
    },
    listGoalRuntimeEvents: async (request) =>
      records.filter((entry) => entry.event.goalId === request.goalId)
        .sort((left, right) => right.sequence - left.sequence)
        .slice(0, request.limit),
  };

  const service = new GoalRuntimeControlPlaneService({
    getById: async (goalId): Promise<GoalRecord | null> => goals.get(goalId) ?? null,
    list: async (request): Promise<readonly GoalRecord[]> => [...goals.values()]
      .filter((entry) => request.workspaceId === undefined || entry.workspaceId === request.workspaceId)
      .slice(0, request.limit),
  }, snapshots, events, {
    ...(options.workspaceTruth === undefined ? {} : { workspaceTruth: options.workspaceTruth }),
    ...(options.workspaceAdmission === undefined ? {} : { workspaceAdmission: options.workspaceAdmission }),
    ...(options.workspaceAdmissionReceipt === undefined ? {} : { workspaceAdmissionReceipts: options.workspaceAdmissionReceipt }),
    ...(options.runtimeAdmissionIdentity === undefined ? {} : { runtimeAdmissionIdentity: options.runtimeAdmissionIdentity }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  return { service, stored, records, setGoal: (entry): void => { goals.set(entry.id, entry); } };
}

describe('GoalRuntimeControlPlaneService', () => {
  const receipt: WorkspaceAdmissionReceipt = {
    admissionId: 'admission-1', projectId: 'project-1', workspaceId, goalId: 'goal-1', workspaceKind: 'git',
    repositoryIdentity: 'opaque-repo', gitCommonDirIdentity: 'opaque-common', worktreeIdentity: 'opaque-worktree',
    branchName: 'goal/one', expectedWorkspaceHead: 'a'.repeat(40), observedWorkspaceHead: 'a'.repeat(40),
    baseRef: 'main', expectedBaseSha: 'b'.repeat(40), resolvedBaseSha: 'b'.repeat(40),
    remoteGoalRef: 'origin/goal/one', remoteGoalSha: 'c'.repeat(40), mergeBaseSha: 'b'.repeat(40),
    dirtyState: 'clean', dirtyFingerprint: 'opaque-dirty', stagedFingerprint: 'opaque-staged',
    checkpointId: 'checkpoint-1', checkpointRevision: 4, writeLeaseGeneration: 3,
    runtimeDeploymentId: 'deploy-7', runtimeGeneration: 'generation-7', runtimeBuildVersion: '4.61.0+0123456789ab',
    runtimeBuildCommit: '0123456789abcdef0123456789abcdef01234567', runtimeBuildDirty: false,
    runtimeProtocolGeneration: 1, runtimeStartedAt: '2026-09-23T00:00:00.000Z', workflowVersion: 1,
    admissionGeneration: 2, createdAt: '2026-09-23T00:00:00.000Z',
  };
  const observedAdmission: GoalWorkspaceAdmissionObservation = {
    workspaceId, workspaceKind: 'git', dirtyState: 'clean', goalId: 'goal-1', projectId: 'project-1',
    checkpointId: 'checkpoint-1', writerLeaseGeneration: 3, writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
    repositoryIdentity: 'opaque-repo', gitCommonDirIdentity: 'opaque-common', worktreeIdentity: 'opaque-worktree',
    branchName: 'goal/one', workspaceHead: 'a'.repeat(40), dirtyFingerprint: 'opaque-dirty',
    stagedFingerprint: 'opaque-staged', baseRef: 'main', baseSha: 'b'.repeat(40), mergeBaseSha: 'b'.repeat(40),
    remoteGoalSha: 'c'.repeat(40),
  };

  it('forwards the bounded trace id into workspace truth and admission reads', async () => {
    const traceId = '4'.repeat(32);
    const truthCalls: Array<readonly [string, string | undefined]> = [];
    const admissionCalls: Array<readonly [string, string | undefined]> = [];
    const runtime = fixture({
      workspaceTruth: {
        read: async (id, idTrace) => {
          truthCalls.push([id, idTrace]);
          return { state: 'clean', detail: 'Git workspace is clean' };
        },
      },
      workspaceAdmission: {
        readAdmission: async (id, idTrace) => {
          admissionCalls.push([id, idTrace]);
          return observedAdmission;
        },
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId, undefined, traceId)).resolves.toBeDefined();
    expect(truthCalls).toEqual([[workspaceId, traceId]]);
    expect(admissionCalls).toEqual([[workspaceId, traceId]]);

    truthCalls.length = 0;
    admissionCalls.length = 0;
    await expect(runtime.service.readWorkspaceAdmissionProjection(workspaceId, traceId)).resolves.toBeDefined();
    expect(truthCalls).toEqual([]);
    expect(admissionCalls).toEqual([[workspaceId, traceId]]);
  });

  it('admits bootstrap only when persisted receipt and exact current workspace/runtime identities match', async () => {
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observedAdmission },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => receipt },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'ADMITTED', admissionGeneration: 2 },
    });
  });

  it('captures the first admission from exact clean Git truth under a live writer lease', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = null;
    const initialObservation: GoalWorkspaceAdmissionObservation = {
      workspaceId, workspaceKind: 'git', dirtyState: 'clean', goalId: 'goal-1', projectId: 'project-1',
      writerLeaseGeneration: 3, writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
      repositoryIdentity: 'opaque-repo', gitCommonDirIdentity: 'opaque-common', worktreeIdentity: 'opaque-worktree',
      branchName: 'goal/one', workspaceHead: 'a'.repeat(40), dirtyFingerprint: 'opaque-dirty',
      stagedFingerprint: 'opaque-staged', baseRef: 'main', baseSha: 'b'.repeat(40), mergeBaseSha: 'b'.repeat(40),
      remoteGoalSha: 'c'.repeat(40),
    };
    let compareAndSwapCalls = 0;
    const compareAndSwapAdmissionReceipt = async (
      _workspaceId: string, expectedGeneration: number, leaseGeneration: number, next: WorkspaceAdmissionReceipt,
    ): Promise<boolean> => {
      if (expectedGeneration !== 0 || leaseGeneration !== 3) return false;
      savedReceipt = next;
      compareAndSwapCalls += 1;
      return true;
    };
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => initialObservation },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt,
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'ADMITTED', admissionGeneration: 1 },
    });
    expect(compareAndSwapCalls).toBe(1);
    expect(savedReceipt).toMatchObject({
      projectId: 'project-1', workspaceId, goalId: 'goal-1', workspaceKind: 'git',
      expectedWorkspaceHead: 'a'.repeat(40), observedWorkspaceHead: 'a'.repeat(40),
      resolvedBaseSha: 'b'.repeat(40), mergeBaseSha: 'b'.repeat(40),
      dirtyState: 'clean', writeLeaseGeneration: 3, admissionGeneration: 1,
    });
  });

  it('captures non-Git admission from the durable snapshot generation and content fingerprint', async () => {
    const nonGitObservation: GoalWorkspaceAdmissionObservation = {
      workspaceId,
      workspaceKind: 'non_git',
      dirtyState: 'clean',
      goalId: 'goal-1',
      projectId: 'project-1',
      checkpointId: 'snapshot-checkpoint',
      writerLeaseGeneration: 3,
      writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
      sourceSnapshotGeneration: 'snapshot-generation-1',
      sourceContentFingerprint: 'snapshot-content-1',
    };
    let savedReceipt: WorkspaceAdmissionReceipt | null = null;
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => nonGitObservation },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_id, expected, leaseGeneration, next): Promise<boolean> => {
          if (expected !== 0 || leaseGeneration !== 3) return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'ADMITTED', admissionGeneration: 1 },
    });
    expect(savedReceipt).toMatchObject({
      workspaceKind: 'non_git',
      expectedWorkspaceHead: 'snapshot-generation-1',
      observedWorkspaceHead: 'snapshot-generation-1',
      dirtyFingerprint: 'snapshot-content-1',
      writeLeaseGeneration: 3,
      admissionGeneration: 1,
    });
  });

  it('reports non-Git runtime drift without writing through a read-only admission port', async () => {
    const sourceSnapshotGeneration = 'snapshot-generation-1';
    const snapshotReceipt: WorkspaceAdmissionReceipt = {
      ...receipt,
      workspaceKind: 'non_git',
      worktreeIdentity: sourceSnapshotGeneration,
      expectedWorkspaceHead: sourceSnapshotGeneration,
      observedWorkspaceHead: sourceSnapshotGeneration,
      dirtyState: 'clean',
      dirtyFingerprint: 'snapshot-content-1',
      checkpointId: 'snapshot-checkpoint',
      runtimeGeneration: 'old-runtime',
    };
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => ({
        workspaceId, workspaceKind: 'non_git', dirtyState: 'clean',
        goalId: 'goal-1', projectId: 'project-1', checkpointId: 'snapshot-checkpoint',
        writerLeaseGeneration: 3, writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
        sourceSnapshotGeneration, sourceContentFingerprint: 'snapshot-content-1',
      }) },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => snapshotReceipt },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.readWorkspaceAdmissionProjection(workspaceId)).resolves.toMatchObject({
      admission: { status: 'RUNTIME_GENERATION_CHANGED', blocker: 'runtime_generation_changed' },
    });
  });

  it('fails closed rather than capturing an initially dirty workspace without checkpoint provenance', async () => {
    let compareAndSwapCalls = 0;
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => ({ ...observedAdmission, dirtyState: 'dirty' }) },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => null,
        compareAndSwapAdmissionReceipt: async (): Promise<boolean> => {
          compareAndSwapCalls += 1;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'RECOVERY_REQUIRED', reason: 'dirty_workspace_requires_checkpoint_admission' },
    });
    expect(compareAndSwapCalls).toBe(0);
  });

  it('advances expected workspace source state with the exact successful owner admission proof', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = receipt;
    const nextObservation: GoalWorkspaceAdmissionObservation = {
      ...observedAdmission, workspaceHead: 'd'.repeat(40), dirtyState: 'dirty',
      dirtyFingerprint: 'opaque-dirty-after-write', stagedFingerprint: 'opaque-staged-after-write',
    };
    const compareAndSwapAdmissionReceipt = async (
      _workspaceId: string, expectedGeneration: number, leaseGeneration: number, next: WorkspaceAdmissionReceipt,
    ): Promise<boolean> => {
      if (savedReceipt?.admissionGeneration !== expectedGeneration || next.writeLeaseGeneration !== leaseGeneration) return false;
      savedReceipt = next;
      return true;
    };
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => nextObservation },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt,
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
      now: () => new Date('2026-09-27T00:00:00.000Z'),
    });

    await runtime.service.recordSuccessfulWorkspaceMutation({
      callId: 'call-1', workspaceId, goalId: 'goal-1', leaseGeneration: 3, admissionGeneration: 2,
    });

    expect(savedReceipt).toMatchObject({
      expectedWorkspaceHead: 'd'.repeat(40), observedWorkspaceHead: 'd'.repeat(40),
      dirtyState: 'dirty', dirtyFingerprint: 'opaque-dirty-after-write',
      stagedFingerprint: 'opaque-staged-after-write', writeLeaseGeneration: 3, admissionGeneration: 3,
    });
  });

  it('recovers exact staged admission while rotating an older writer/runtime receipt onto the current owner', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = {
      ...receipt,
      dirtyState: 'dirty',
      dirtyFingerprint: 'dirty-before-stage',
      stagedFingerprint: 'staged-before-stage',
      writeLeaseGeneration: 3,
      admissionGeneration: 2,
    };
    const currentRuntime = {
      runtimeDeploymentId: 'deploy-8',
      runtimeGeneration: 'generation-8',
      runtimeBuildVersion: '4.61.0+fedcba987654',
      runtimeBuildCommit: 'fedcba9876543210fedcba9876543210fedcba98',
      runtimeBuildDirty: false,
      runtimeProtocolGeneration: 1,
      runtimeStartedAt: '2026-10-02T00:00:00.000Z',
    };
    const observation: GoalWorkspaceAdmissionObservation = {
      ...observedAdmission,
      dirtyState: 'dirty',
      dirtyFingerprint: 'dirty-after-stage',
      stagedFingerprint: 'staged-after-stage',
      writerLeaseGeneration: 4,
      writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
    };
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observation },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_id, expected, leaseGeneration, next): Promise<boolean> => {
          if (savedReceipt?.admissionGeneration !== expected || leaseGeneration !== 4) return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: currentRuntime,
      now: () => new Date('2026-10-02T00:01:00.000Z'),
    });

    await expect(runtime.service.recoverStagedWorkspaceAdmission({
      callId: 'staged-recovery:approved-hash',
      workspaceId,
      goalId: 'goal-1',
      leaseGeneration: 4,
      admissionGeneration: 2,
      expectedWorkspaceHead: receipt.expectedWorkspaceHead,
      expectedStagedFingerprint: 'staged-after-stage',
    })).resolves.toBe(3);

    expect(savedReceipt).toMatchObject({
      writeLeaseGeneration: 4,
      admissionGeneration: 3,
      expectedWorkspaceHead: receipt.expectedWorkspaceHead,
      observedWorkspaceHead: receipt.expectedWorkspaceHead,
      dirtyState: 'dirty',
      dirtyFingerprint: 'dirty-after-stage',
      stagedFingerprint: 'staged-after-stage',
      runtimeDeploymentId: currentRuntime.runtimeDeploymentId,
      runtimeGeneration: currentRuntime.runtimeGeneration,
      runtimeBuildCommit: currentRuntime.runtimeBuildCommit,
    });
  });

  it('advances non-Git admission after an exact successful owner mutation', async () => {
    const sourceSnapshotGeneration = 'snapshot-generation-1';
    let savedReceipt: WorkspaceAdmissionReceipt = {
      ...receipt,
      workspaceKind: 'non_git',
      worktreeIdentity: sourceSnapshotGeneration,
      expectedWorkspaceHead: sourceSnapshotGeneration,
      observedWorkspaceHead: sourceSnapshotGeneration,
      dirtyFingerprint: 'content-before',
    };
    const observation: GoalWorkspaceAdmissionObservation = {
      workspaceId,
      workspaceKind: 'non_git',
      dirtyState: 'clean',
      goalId: 'goal-1',
      projectId: 'project-1',
      checkpointId: 'checkpoint-1',
      writerLeaseGeneration: 3,
      writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
      sourceSnapshotGeneration,
      sourceContentFingerprint: 'content-after',
    };
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observation },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_id, expected, leaseGeneration, next): Promise<boolean> => {
          if (savedReceipt.admissionGeneration !== expected || leaseGeneration !== 3) return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.recordSuccessfulWorkspaceMutation({
      callId: 'non-git-call-1', workspaceId, goalId: 'goal-1', leaseGeneration: 3, admissionGeneration: 2,
    })).resolves.toBeUndefined();
    expect(savedReceipt).toMatchObject({
      workspaceKind: 'non_git',
      expectedWorkspaceHead: sourceSnapshotGeneration,
      observedWorkspaceHead: sourceSnapshotGeneration,
      dirtyFingerprint: 'content-after',
      writeLeaseGeneration: 3,
      admissionGeneration: 3,
    });
  });

  it('fails closed when the running artifact has a dirty build provenance', async () => {
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observedAdmission },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => receipt },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: true, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'RECOVERY_REQUIRED', reason: 'runtime_build_provenance_dirty' },
    });
  });

  it('classifies runtime-only generation drift without changing the workspace admission', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = receipt;
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observedAdmission },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_workspaceId, expectedGeneration, leaseGeneration, next) => {
          if (savedReceipt?.admissionGeneration !== expectedGeneration || next.writeLeaseGeneration !== leaseGeneration) return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'deploy-8', runtimeGeneration: 'generation-8',
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: '2026-09-23T00:01:00.000Z',
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'ADMITTED', admissionGeneration: 3, refreshedFromRuntimeGeneration: true },
      admissionProjection: {
        workspace: { observedHead: receipt.expectedWorkspaceHead },
        base: { currentResolvedSha: receipt.resolvedBaseSha },
      },
    });
    expect(savedReceipt).toMatchObject({ runtimeGeneration: 'generation-8', admissionGeneration: 3 });
  });

  it('refreshes admission when only the Goal Workspace writer lease generation rotates', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = receipt;
    const nextWriterGeneration = receipt.writeLeaseGeneration + 1;
    const runtime = fixture({
      workspaceAdmission: {
        readAdmission: async () => ({
          ...observedAdmission,
          writerLeaseGeneration: nextWriterGeneration,
          writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
        }),
      },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_workspaceId, expectedGeneration, leaseGeneration, next) => {
          if (savedReceipt?.admissionGeneration !== expectedGeneration || leaseGeneration !== nextWriterGeneration) return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId,
        runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion,
        runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty,
        runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: {
        status: 'ADMITTED',
        admissionGeneration: receipt.admissionGeneration + 1,
        refreshedFromWriterLeaseGeneration: true,
      },
    });
    expect(savedReceipt).toMatchObject({
      writeLeaseGeneration: nextWriterGeneration,
      admissionGeneration: receipt.admissionGeneration + 1,
      expectedWorkspaceHead: receipt.expectedWorkspaceHead,
      dirtyFingerprint: receipt.dirtyFingerprint,
      runtimeGeneration: receipt.runtimeGeneration,
    });
  });

  it('atomically refreshes both writer lease and runtime identity after a process restart', async () => {
    let savedReceipt: WorkspaceAdmissionReceipt | null = receipt;
    const nextWriterGeneration = receipt.writeLeaseGeneration + 1;
    let writes = 0;
    const runtime = fixture({
      workspaceAdmission: {
        readAdmission: async () => ({
          ...observedAdmission,
          writerLeaseGeneration: nextWriterGeneration,
          writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
        }),
      },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => savedReceipt,
        compareAndSwapAdmissionReceipt: async (_id, expected, lease, next) => {
          writes += 1;
          if (savedReceipt?.admissionGeneration !== expected
            || lease !== nextWriterGeneration
            || next.writeLeaseGeneration !== lease
            || next.runtimeGeneration !== 'generation-after-restart') return false;
          savedReceipt = next;
          return true;
        },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'deploy-after-restart',
        runtimeGeneration: 'generation-after-restart',
        runtimeBuildVersion: receipt.runtimeBuildVersion,
        runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false,
        runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: '2026-09-23T01:00:00.000Z',
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: {
        status: 'ADMITTED',
        admissionGeneration: receipt.admissionGeneration + 1,
        refreshedFromWriterLeaseGeneration: true,
        refreshedFromRuntimeGeneration: true,
      },
    });
    expect(writes).toBe(1);
    expect(savedReceipt).toMatchObject({
      writeLeaseGeneration: nextWriterGeneration,
      runtimeGeneration: 'generation-after-restart',
      expectedWorkspaceHead: receipt.expectedWorkspaceHead,
      dirtyFingerprint: receipt.dirtyFingerprint,
      admissionGeneration: receipt.admissionGeneration + 1,
    });
  });

  it('rejects simultaneous lease/runtime renewal if the Git workspace changed', async () => {
    let writes = 0;
    const runtime = fixture({
      workspaceAdmission: {
        readAdmission: async () => ({
          ...observedAdmission,
          writerLeaseGeneration: receipt.writeLeaseGeneration + 1,
          writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
          workspaceHead: 'f'.repeat(40),
        }),
      },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => receipt,
        compareAndSwapAdmissionReceipt: async () => { writes += 1; return true; },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'deploy-after-restart',
        runtimeGeneration: 'generation-after-restart',
        runtimeBuildVersion: receipt.runtimeBuildVersion,
        runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false,
        runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: '2026-09-23T01:00:00.000Z',
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'WORKSPACE_STATE_CHANGED', reason: 'expected_workspace_state_changed' },
    });
    expect(writes).toBe(0);
  });

  it('fails closed if the joint runtime and writer-lease refresh loses CAS', async () => {
    let writes = 0;
    const runtime = fixture({
      workspaceAdmission: {
        readAdmission: async () => ({
          ...observedAdmission,
          writerLeaseGeneration: receipt.writeLeaseGeneration + 1,
          writerLeaseExpiresAt: '2099-01-01T00:00:00.000Z',
        }),
      },
      workspaceAdmissionReceipt: {
        getAdmissionReceipt: async () => receipt,
        compareAndSwapAdmissionReceipt: async () => { writes += 1; return false; },
      },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'deploy-after-restart',
        runtimeGeneration: 'generation-after-restart',
        runtimeBuildVersion: receipt.runtimeBuildVersion,
        runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: false,
        runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: '2026-09-23T01:00:00.000Z',
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'RECOVERY_REQUIRED', reason: 'writer_lease_admission_refresh_raced' },
    });
    expect(writes).toBe(1);
  });

  it('fails closed when a missing admission receipt cannot be persisted with compare-and-swap', async () => {
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observedAdmission },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => null },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId, runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'RECOVERY_REQUIRED', reason: 'admission_receipt_storage_unavailable' },
    });
  });

  it('rejects workspace head changes before reporting runtime generation drift', async () => {
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => ({ ...observedAdmission, workspaceHead: 'd'.repeat(40) }) },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => receipt },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: 'deploy-8', runtimeGeneration: 'generation-8',
        runtimeBuildVersion: receipt.runtimeBuildVersion, runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty, runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: '2026-09-23T00:01:00.000Z',
      },
    });

    await expect(runtime.service.bootstrapWorkspace(workspaceId)).resolves.toMatchObject({
      admission: { status: 'WORKSPACE_STATE_CHANGED' },
    });
  });

  it('projects bounded workspace admission truth without exposing opaque source identities', async () => {
    const runtime = fixture({
      workspaceAdmission: { readAdmission: async () => observedAdmission },
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => receipt },
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: receipt.runtimeDeploymentId,
        runtimeGeneration: receipt.runtimeGeneration,
        runtimeBuildVersion: receipt.runtimeBuildVersion,
        runtimeBuildCommit: receipt.runtimeBuildCommit!,
        runtimeBuildDirty: receipt.runtimeBuildDirty,
        runtimeProtocolGeneration: receipt.runtimeProtocolGeneration,
        runtimeStartedAt: receipt.runtimeStartedAt,
      },
    });

    const result = await runtime.service.bootstrapWorkspace(workspaceId);
    expect(result).toMatchObject({
      workspaceId,
      goalsScanned: 1,
      snapshotsReady: 1,
      admissionProjection: {
        runtime: {
          source: 'current',
          deploymentId: receipt.runtimeDeploymentId,
          generation: receipt.runtimeGeneration,
          buildVersion: receipt.runtimeBuildVersion,
          buildCommit: receipt.runtimeBuildCommit,
          buildDirty: false,
          protocolGeneration: 1,
          startedAt: receipt.runtimeStartedAt,
        },
        workspace: {
          id: workspaceId,
          kind: 'git',
          branch: 'goal/one',
          expectedHead: receipt.expectedWorkspaceHead,
          observedHead: observedAdmission.workspaceHead,
          dirtyState: 'clean',
        },
        base: {
          ref: 'main',
          recordedSha: receipt.resolvedBaseSha,
          currentResolvedSha: observedAdmission.baseSha,
          freshness: 'current',
        },
        ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
        admission: { status: 'ADMITTED', generation: 2, remediation: 'none' },
      },
    });
    expect(JSON.stringify(result)).not.toContain('opaque-repo');
    expect(JSON.stringify(result)).not.toContain('opaque-worktree');
    expect(JSON.stringify(result)).not.toContain('opaque-dirty');
    expect(result).not.toHaveProperty('admissionObservation');
    expect(result).not.toHaveProperty('runtimeAdmissionIdentity');
  });

  it('projects persisted admission as last-admitted recovery evidence when live workspace proof is unavailable', async () => {
    const runtime = fixture({
      workspaceAdmissionReceipt: { getAdmissionReceipt: async () => receipt },
    });

    const projection = await runtime.service.readWorkspaceAdmissionProjection(workspaceId);
    expect(projection).toMatchObject({
      runtime: {
        source: 'last_admitted',
        deploymentId: receipt.runtimeDeploymentId,
        generation: receipt.runtimeGeneration,
      },
      workspace: {
        id: workspaceId,
        kind: 'git',
        branch: 'goal/one',
        expectedHead: receipt.expectedWorkspaceHead,
        dirtyState: 'clean',
      },
      base: {
        ref: 'main',
        recordedSha: receipt.resolvedBaseSha,
        freshness: 'unknown',
      },
      ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
      admission: {
        status: 'RECOVERY_REQUIRED',
        blocker: 'required_workspace_or_lease_proof_missing',
        remediation: 'recover_workspace',
      },
    });
    expect(projection?.workspace.observedHead).toBeUndefined();
    expect(projection?.base.currentResolvedSha).toBeUndefined();
  });

  it('bootstraps an active leased Goal as queued rather than fabricating running state', async () => {
    const runtime = fixture();
    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');

    expect(snapshot.projection).toMatchObject({
      contractVersion: GOAL_RUNTIME_CONTRACT_VERSION,
      lifecycleState: 'open',
      runtimeState: 'queued',
      desiredRuntimeState: 'running',
      integrationState: 'unknown',
      workspaceState: 'unknown',
      activeExecutionId: 'execution-1',
      executionGeneration: 1,
    });
    expect(snapshot.projection.lastHeartbeatAt).toBeUndefined();
  });

  it('projects durable Goal blockers without inventing integration truth', async () => {
    const runtime = fixture({
      goals: [goal({
        revision: 2,
        blockers: ['Dependency unavailable'],
        updatedAt: '2026-09-22T00:00:20.000Z',
      })],
      now: (): Date => new Date('2026-09-22T00:00:30.000Z'),
    });

    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');
    expect(snapshot.projection).toMatchObject({
      integrationState: 'unknown',
      blocker: {
        kind: 'goal_blocked',
        detail: 'Durable Goal blockers at revision 2: Dependency unavailable',
        observedAt: '2026-09-22T00:00:30.000Z',
      },
    });
    expect(runtime.records.map((entry) => entry.event.type)).toEqual(['goal_blocker_observed']);
  });
  it('re-surfaces durable Goal blockers after runtime activity clears the effective blocker', async () => {
    const times = [
      new Date('2026-09-22T00:00:30.000Z'),
      new Date('2026-09-22T00:01:01.000Z'),
    ];
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      now: (): Date => times.shift() ?? new Date('2026-09-22T00:01:01.000Z'),
    });
    await runtime.service.ensureGoalSnapshot('goal-1');

    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'phase-with-durable-blocker',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      phase: 'verify',
    });

    expect(snapshot.projection).toMatchObject({
      runtimeState: 'running',
      integrationState: 'unknown',
      blocker: { kind: 'goal_blocked' },
    });
    expect(runtime.records.map((entry) => entry.event.type)).toEqual([
      'goal_blocker_observed',
      'phase_started',
      'goal_blocker_observed',
    ]);
  });
  it('clears durable Goal blockers when the durable source is cleared', async () => {
    const times = [
      new Date('2026-09-22T00:00:30.000Z'),
      new Date('2026-09-22T00:01:01.000Z'),
    ];
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      now: (): Date => times.shift() ?? new Date('2026-09-22T00:01:01.000Z'),
    });
    await runtime.service.ensureGoalSnapshot('goal-1');

    runtime.setGoal(goal({
      revision: 3,
      blockers: [],
      updatedAt: '2026-09-22T00:01:00.000Z',
    }));
    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'heartbeat-after-durable-blocker-clear',
      type: 'execution_heartbeat',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
    });

    expect(snapshot.projection.integrationState).toBe('unknown');
    expect(snapshot.projection.blocker).toBeUndefined();
    expect(runtime.records.map((entry) => entry.event.type)).toEqual([
      'goal_blocker_observed',
      'execution_heartbeat',
      'goal_blocker_observed',
    ]);
    const clearEvent = runtime.records.at(-1)?.event;
    expect(clearEvent?.type).toBe('goal_blocker_observed');
    if (clearEvent?.type === 'goal_blocker_observed') {
      expect(clearEvent.blockerKind).toBeUndefined();
    }
  });

  it('keeps approval and input blockers above durable Goal blockers until they resolve', async () => {
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      now: (): Date => new Date('2026-09-22T00:02:00.000Z'),
    });
    await runtime.service.ensureGoalSnapshot('goal-1');

    const started = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'execution-started-before-transient-blockers',
      type: 'execution_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:00:50.000Z',
    });
    expect(started.projection).toMatchObject({
      runtimeState: 'running',
      blocker: { kind: 'goal_blocked' },
    });

    const approval = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'approval-over-durable-blocker',
      type: 'approval_required',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      detail: 'Host approval required',
    });
    expect(approval.projection.blocker?.kind).toBe('waiting_approval');

    const approved = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'approval-resolved-over-durable-blocker',
      type: 'approval_resolved',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:10.000Z',
    });
    expect(approved.projection.blocker?.kind).toBe('goal_blocked');

    const input = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'input-over-durable-blocker',
      type: 'input_required',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:20.000Z',
      detail: 'Operator input required',
    });
    expect(input.projection.blocker?.kind).toBe('waiting_input');

    const inputResolved = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'input-resolved-over-durable-blocker',
      type: 'input_resolved',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:30.000Z',
    });
    expect(inputResolved.projection.blocker?.kind).toBe('goal_blocked');
    expect(inputResolved.projection.integrationState).toBe('unknown');
  });

  it('keeps worker loss above durable Goal blockers and restores them after a fenced takeover', async () => {
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      now: (): Date => new Date('2026-09-22T00:03:00.000Z'),
    });
    await runtime.service.ensureGoalSnapshot('goal-1');

    const lost = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'worker-lost-over-durable-blocker',
      type: 'worker_lost',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      detail: 'Authoritative worker liveness expired',
    });
    expect(lost.projection.blocker?.kind).toBe('worker_lost');

    runtime.setGoal(goal({
      revision: 3,
      blockers: ['Dependency unavailable'],
      leaseGeneration: 2,
      executionId: 'execution-2',
      executionGeneration: 2,
      updatedAt: '2026-09-22T00:02:00.000Z',
    }));
    const takeover = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'takeover-after-worker-loss',
      type: 'execution_submitted',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-2',
      executionGeneration: 2,
      occurredAt: '2026-09-22T00:02:00.000Z',
    });
    expect(takeover.projection).toMatchObject({
      activeExecutionId: 'execution-2',
      executionGeneration: 2,
      blocker: { kind: 'goal_blocked' },
      integrationState: 'unknown',
    });
  });

  it('keeps integration conflict above durable Goal blockers until integration evidence changes', async () => {
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      now: (): Date => new Date('2026-09-22T00:03:00.000Z'),
    });
    await runtime.service.ensureGoalSnapshot('goal-1');

    const conflict = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'integration-conflict-over-durable-blocker',
      type: 'integration_conflict',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      detail: 'Authoritative integration conflict',
    });
    expect(conflict.projection).toMatchObject({
      integrationState: 'conflict',
      blocker: { kind: 'integration_conflict' },
    });

    const retry = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'integration-retry-after-conflict',
      type: 'integration_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:02:00.000Z',
    });
    expect(retry.projection).toMatchObject({
      integrationState: 'integrating',
      blocker: { kind: 'goal_blocked' },
    });
  });

  it('keeps workspace blockers above durable Goal blockers and restores them when workspace truth clears', async () => {
    let observation: GoalWorkspaceTruthObservation = {
      state: 'dirty',
      detail: 'Git workspace has uncommitted changes',
    };
    const runtime = fixture({
      goals: [goal({ revision: 2, blockers: ['Dependency unavailable'] })],
      workspaceTruth: {
        read: async () => observation,
      },
      now: (): Date => new Date('2026-09-22T00:03:00.000Z'),
    });

    const dirty = await runtime.service.ensureGoalSnapshot('goal-1');
    expect(dirty.projection).toMatchObject({
      workspaceState: 'dirty',
      integrationState: 'unknown',
      blocker: { kind: 'dirty_workspace' },
    });

    observation = { state: 'clean', detail: 'Git workspace is clean' };
    const clean = await runtime.service.refreshGoalWorkspaceTruth('goal-1');
    expect(clean.projection).toMatchObject({
      workspaceState: 'clean',
      integrationState: 'unknown',
      blocker: { kind: 'goal_blocked' },
    });
  });

  it('projects caller-verified Goal Workspace integration truth during snapshot bootstrap and deduplicates unchanged observations', async () => {
    let integrationState: 'pending' | 'integrated' | 'conflict' | 'unknown' = 'pending';
    const runtime = fixture({
      workspaceTruth: {
        read: async () => ({ state: 'clean', detail: 'Git workspace is clean' }),
        readIntegration: async () => ({
          state: integrationState,
          detail: `Goal Workspace integration metadata is ${integrationState}`,
        }),
      },
      now: (): Date => new Date('2026-09-22T00:00:30.000Z'),
    });

    const pending = await runtime.service.ensureGoalSnapshot('goal-1');
    expect(pending.projection).toMatchObject({
      workspaceState: 'clean',
      integrationState: 'pending',
    });
    expect(runtime.records.map((entry) => entry.event.type)).toEqual([
      'workspace_observed',
      'integration_observed',
    ]);

    await runtime.service.ensureGoalSnapshot('goal-1');
    expect(runtime.records.filter((entry) => entry.event.type === 'integration_observed')).toHaveLength(1);

    integrationState = 'integrated';
    const integrated = await runtime.service.refreshGoalWorkspaceTruth('goal-1');
    expect(integrated.projection.integrationState).toBe('integrated');
    expect(runtime.records.filter((entry) => entry.event.type === 'integration_observed')).toHaveLength(2);

    integrationState = 'pending';
    const reopened = await runtime.service.refreshGoalWorkspaceTruth('goal-1');
    expect(reopened.projection.integrationState).toBe('pending');
    expect(runtime.records.filter((entry) => entry.event.type === 'integration_observed')).toHaveLength(3);
  });

  it('projects conservative workspace truth without changing integration state', async () => {
    const runtime = fixture({
      workspaceTruth: {
        read: async () => ({ state: 'dirty', detail: 'Git workspace has uncommitted changes' }),
      },
      now: (): Date => new Date('2026-09-22T00:00:30.000Z'),
    });

    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');

    expect(snapshot.projection).toMatchObject({
      workspaceState: 'dirty',
      integrationState: 'unknown',
      blocker: {
        kind: 'dirty_workspace',
        detail: 'Git workspace has uncommitted changes',
        observedAt: '2026-09-22T00:00:30.000Z',
      },
    });
    expect(runtime.records.map((entry) => entry.event.type)).toEqual(['workspace_observed']);
  });

  it('does not append duplicate workspace observations when the authoritative state is unchanged', async () => {
    let reads = 0;
    const runtime = fixture({
      workspaceTruth: {
        read: async () => {
          reads += 1;
          return { state: 'clean', detail: 'Git workspace is clean' };
        },
      },
      now: (): Date => new Date('2026-09-22T00:00:30.000Z'),
    });

    await runtime.service.ensureGoalSnapshot('goal-1');
    await runtime.service.ensureGoalSnapshot('goal-1');

    expect(reads).toBe(2);
    expect(runtime.records.filter((entry) => entry.event.type === 'workspace_observed')).toHaveLength(1);
  });

  it('projects real phase activity from queued to running and persists the event cursor', async () => {
    const runtime = fixture();
    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'phase-1',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      phase: 'test',
      detail: 'integration tests',
    });

    expect(snapshot.lastEventSequence).toBe(1);
    expect(snapshot.projection).toMatchObject({
      runtimeState: 'running',
      phase: 'test',
      progress: { phase: 'test', detail: 'integration tests' },
    });
  });

  it('keeps concurrent Goal projections isolated across workspaces, shared sequence, and stale generations', async () => {
    const runtime = fixture({
      goals: [
        goal({
          id: 'goal-a',
          goalKey: 'runtime-a',
          ownerClientId: 'client-a',
          executionId: 'execution-a-1',
        }),
        goal({
          id: 'goal-b',
          goalKey: 'runtime-b',
          ownerClientId: 'client-b',
          executionId: 'execution-b-1',
        }),
        goal({
          id: 'goal-c',
          goalKey: 'runtime-c',
          workspaceId: 'workspace-2',
          ownerClientId: 'client-c',
          executionId: 'execution-c-1',
        }),
      ],
    });

    const runningA = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'goal-a-running',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-a',
      executionId: 'execution-a-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      phase: 'implement',
    });
    const runningB = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'goal-b-running',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-b',
      executionId: 'execution-b-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:10.000Z',
      phase: 'test',
    });
    const runningC = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'goal-c-running',
      type: 'phase_started',
      workspaceId: 'workspace-2',
      goalId: 'goal-c',
      executionId: 'execution-c-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:20.000Z',
      phase: 'review',
    });

    expect(runningA.lastEventSequence).toBe(1);
    expect(runningA.projection).toMatchObject({
      goalId: 'goal-a',
      runtimeState: 'running',
      activeExecutionId: 'execution-a-1',
      executionGeneration: 1,
      phase: 'implement',
    });
    expect(runningB.lastEventSequence).toBe(2);
    expect(runningB.projection).toMatchObject({
      goalId: 'goal-b',
      runtimeState: 'running',
      activeExecutionId: 'execution-b-1',
      executionGeneration: 1,
      phase: 'test',
    });
    expect(runningC.lastEventSequence).toBe(3);
    expect(runningC.projection).toMatchObject({
      goalId: 'goal-c',
      workspaceId: 'workspace-2',
      runtimeState: 'running',
      activeExecutionId: 'execution-c-1',
      executionGeneration: 1,
      phase: 'review',
    });

    runtime.setGoal(goal({
      id: 'goal-a',
      goalKey: 'runtime-a',
      ownerClientId: 'client-a',
      revision: 2,
      leaseGeneration: 2,
      executionId: 'execution-a-2',
      executionGeneration: 2,
      updatedAt: '2026-09-22T00:02:00.000Z',
    }));
    const takeoverA = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'goal-a-takeover',
      type: 'execution_submitted',
      workspaceId,
      goalId: 'goal-a',
      executionId: 'execution-a-2',
      executionGeneration: 2,
      occurredAt: '2026-09-22T00:02:00.000Z',
    });
    expect(takeoverA.lastEventSequence).toBe(4);
    expect(takeoverA.projection).toMatchObject({
      runtimeState: 'queued',
      activeExecutionId: 'execution-a-2',
      executionGeneration: 2,
    });

    const staleA = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'goal-a-stale-heartbeat',
      type: 'execution_heartbeat',
      workspaceId,
      goalId: 'goal-a',
      executionId: 'execution-a-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:02:10.000Z',
    });
    expect(staleA.lastEventSequence).toBe(5);
    expect(staleA.projection).toMatchObject({
      runtimeState: 'queued',
      activeExecutionId: 'execution-a-2',
      executionGeneration: 2,
    });
    expect(staleA.projection.lastHeartbeatAt).toBeUndefined();

    const stillRunningB = await runtime.service.ensureGoalSnapshot('goal-b');
    expect(stillRunningB.lastEventSequence).toBe(2);
    expect(stillRunningB.projection).toMatchObject({
      goalId: 'goal-b',
      runtimeState: 'running',
      activeExecutionId: 'execution-b-1',
      executionGeneration: 1,
      phase: 'test',
    });

    const stillRunningC = await runtime.service.ensureGoalSnapshot('goal-c');
    expect(stillRunningC.lastEventSequence).toBe(3);
    expect(stillRunningC.projection).toMatchObject({
      goalId: 'goal-c',
      workspaceId: 'workspace-2',
      runtimeState: 'running',
      activeExecutionId: 'execution-c-1',
      executionGeneration: 1,
      phase: 'review',
    });
  });

  it('ignores a stale previous-generation event while still advancing the durable cursor', async () => {
    const runtime = fixture({
      goals: [goal({
        leaseGeneration: 2,
        executionId: 'execution-2',
        executionGeneration: 2,
      })],
    });

    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'stale-heartbeat',
      type: 'execution_heartbeat',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
    });

    expect(snapshot.lastEventSequence).toBe(1);
    expect(snapshot.projection).toMatchObject({
      runtimeState: 'queued',
      activeExecutionId: 'execution-2',
      executionGeneration: 2,
    });
    expect(snapshot.projection.lastHeartbeatAt).toBeUndefined();
  });

  it('replays a durable crash-window event before publishing the next event', async () => {
    const initial: GoalRuntimeSnapshotRecord = {
      projection: {
        contractVersion: GOAL_RUNTIME_CONTRACT_VERSION,
        goalId: 'goal-1',
        workspaceId,
        lifecycleState: 'open',
        runtimeState: 'queued',
        desiredRuntimeState: 'running',
        integrationState: 'unknown',
        workspaceState: 'unknown',
        activeExecutionId: 'execution-1',
        executionGeneration: 1,
        lastActivityAt: '2026-09-22T00:00:00.000Z',
      },
      lastEventSequence: 0,
      updatedAt: '2026-09-22T00:00:00.000Z',
    };
    const runtime = fixture({
      snapshot: initial,
      events: [{
        sequence: 1,
        event: {
          eventId: 'heartbeat-1',
          type: 'execution_heartbeat',
          workspaceId,
          goalId: 'goal-1',
          executionId: 'execution-1',
          executionGeneration: 1,
          occurredAt: '2026-09-22T00:00:30.000Z',
        },
        recordedAt: '2026-09-22T00:00:31.000Z',
      }],
    });

    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'phase-2',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      phase: 'implement',
    });

    expect(snapshot.lastEventSequence).toBe(2);
    expect(snapshot.projection.lastHeartbeatAt).toBe('2026-09-22T00:00:30.000Z');
    expect(snapshot.projection).toMatchObject({ runtimeState: 'running', phase: 'implement' });
  });

  it('rejects a future-generation activity event instead of corrupting the projection', async () => {
    const runtime = fixture();
    await expect(runtime.service.publishGoalRuntimeEvent({
      eventId: 'future-heartbeat',
      type: 'execution_heartbeat',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-2',
      executionGeneration: 2,
      occurredAt: '2026-09-22T00:01:00.000Z',
    })).rejects.toMatchObject<Partial<GoalRuntimeControlPlaneError>>({
      reason: 'projection_rejected',
    });
    expect(runtime.records).toHaveLength(0);
  });

  it('does not confuse unrelated workspace retention with a brand-new Goal replay gap', async () => {
    const runtime = fixture({
      events: [{
        sequence: 100,
        event: {
          eventId: 'other-goal-event',
          type: 'goal_created',
          workspaceId,
          goalId: 'other-goal',
          occurredAt: '2026-09-22T00:00:00.000Z',
        },
        recordedAt: '2026-09-22T00:00:00.000Z',
      }],
    });

    const snapshot = await runtime.service.publishGoalRuntimeEvent({
      eventId: 'new-goal-phase',
      type: 'phase_started',
      workspaceId,
      goalId: 'goal-1',
      executionId: 'execution-1',
      executionGeneration: 1,
      occurredAt: '2026-09-22T00:01:00.000Z',
      phase: 'work',
    });

    expect(snapshot.lastEventSequence).toBe(101);
    expect(snapshot.projection).toMatchObject({ runtimeState: 'running', phase: 'work' });
  });

  it('keeps a Goal-local snapshot valid when only unrelated workspace history fell out of retention', async () => {
    const initial: GoalRuntimeSnapshotRecord = {
      projection: {
        contractVersion: GOAL_RUNTIME_CONTRACT_VERSION,
        goalId: 'goal-1',
        workspaceId,
        lifecycleState: 'open',
        runtimeState: 'queued',
        desiredRuntimeState: 'running',
        integrationState: 'unknown',
        workspaceState: 'unknown',
        activeExecutionId: 'execution-1',
        executionGeneration: 1,
        lastActivityAt: '2026-09-22T00:00:00.000Z',
      },
      lastEventSequence: 10,
      updatedAt: '2026-09-22T00:00:00.000Z',
    };
    const runtime = fixture({
      snapshot: initial,
      replayWindowMissed: true,
      events: [{
        sequence: 100,
        event: {
          eventId: 'other-goal-retained-event',
          type: 'goal_created',
          workspaceId,
          goalId: 'other-goal',
          occurredAt: '2026-09-22T00:05:00.000Z',
        },
        recordedAt: '2026-09-22T00:05:00.000Z',
      }],
    });

    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');

    expect(snapshot).toEqual(initial);
    expect(runtime.stored).toHaveLength(0);
  });

  it('repairs a stale running snapshot from durable terminal state after a crash window', async () => {
    const runningSnapshot: GoalRuntimeSnapshotRecord = {
      projection: {
        contractVersion: GOAL_RUNTIME_CONTRACT_VERSION,
        goalId: 'goal-1',
        workspaceId,
        lifecycleState: 'open',
        runtimeState: 'running',
        desiredRuntimeState: 'running',
        integrationState: 'unknown',
        workspaceState: 'unknown',
        activeExecutionId: 'execution-1',
        executionGeneration: 1,
        lastActivityAt: '2026-09-22T00:00:30.000Z',
      },
      lastEventSequence: 0,
      updatedAt: '2026-09-22T00:00:30.000Z',
    };
    const runtime = fixture({
      goals: [goal({
        status: 'cancelled',
        revision: 2,
        terminalAt: '2026-09-22T00:02:00.000Z',
        updatedAt: '2026-09-22T00:02:00.000Z',
        leaseHeartbeatAt: undefined,
        leaseExpiresAt: undefined,
      })],
      snapshot: runningSnapshot,
    });

    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');

    expect(snapshot.projection).toMatchObject({
      lifecycleState: 'abandoned',
      runtimeState: 'cancelled',
      desiredRuntimeState: 'cancelled',
      executionGeneration: 1,
    });
    expect(snapshot.projection.activeExecutionId).toBeUndefined();
    expect(runtime.records.map((entry) => entry.event.type)).toEqual([
      'execution_cancelled',
      'goal_abandoned',
    ]);
  });

  it('bootstraps terminal durable truth without retaining a fake active execution', async () => {
    const runtime = fixture({
      goals: [goal({
        status: 'cancelled',
        leaseExpiresAt: undefined,
        leaseHeartbeatAt: undefined,
      })],
    });
    const snapshot = await runtime.service.ensureGoalSnapshot('goal-1');
    expect(snapshot.projection).toMatchObject({
      lifecycleState: 'abandoned',
      runtimeState: 'cancelled',
      desiredRuntimeState: 'cancelled',
      executionGeneration: 1,
    });
    expect(snapshot.projection.activeExecutionId).toBeUndefined();
  });
});

describe('ContextBrokerService (#143 durable application wiring)', () => {
  const parent: ContextCapsule = {
    capsuleId: 'cap-parent',
    schemaVersion: 1,
    audience: 'primary',
    projectId: 'proj-1',
    workspaceId: 'ws-1',
    executionGeneration: 1,
    delegationDepth: 0,
    objective: 'ship the context broker',
    constraints: ['no force push'],
    authorityActions: ['read', 'edit'],
    evidenceRefs: [{
      refId: 'e1',
      kind: 'structural',
      workspaceId: 'ws-1',
      sourceFingerprint: 'sha256:e1',
    }],
    tokenBudget: 1_000,
  };
  const lease: ContextLease = {
    leaseId: 'lease-1',
    ownerId: 'child-owner',
    workspaceId: 'ws-1',
    acquiredAtMs: 1_000,
    expiresAtMs: 5_000,
    capsuleIds: ['cap-child'],
    evidenceRefIds: ['e1'],
  };

  it('persists broker lifecycle mutations through the workspace snapshot', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      await new SqliteWorkspaceRepository(database).insert({
        id: 'ws-1',
        displayName: 'Context broker',
        rootPath: '/tmp/unified-context-broker',
        realRootPath: '/tmp/unified-context-broker',
        createdAt: '2026-12-22T00:00:00.000Z',
      });
      const persistence = new SqliteContextBrokerSnapshotRepository(database);
      const service = new ContextBrokerService(persistence, {
        capsules: { maxCapsules: 10 },
        leases: { maxLeases: 10 },
      });
      expect(() => new ContextBrokerService(null as never)).toThrow(/persistence/);
      expect(() => new ContextBrokerService({} as never)).toThrow(/persistence/);
      expect(() => new ContextBrokerService(persistence, null as never)).toThrow(/options must be an object/);
      expect(() => new ContextBrokerService(persistence, [] as never)).toThrow(/options must be an object/);
      expect(() => new ContextBrokerService(persistence, { capsules: { maxCapsules: 0 } })).toThrow(/maxCapsules/);
      expect(() => new ContextBrokerService(persistence, { leases: { maxLeases: 0 } })).toThrow(/maxLeases/);
      expect(service.load('ws-1')).toBeNull();
      expect(() => service.load(' ')).toThrow(/workspaceId/);
      expect(() => service.putCapsule('ws-1', null as never)).toThrow(/capsule must be an object/);
      expect(() => service.putCapsule('ws-1', [] as never)).toThrow(/capsule must be an object/);
      expect(() => service.putCapsule('ws-2', parent)).toThrow(/another workspace/);
      expect(() => service.acquireLease('ws-1', null as never)).toThrow(/lease must be an object/);
      expect(() => service.acquireLease('ws-1', [] as never)).toThrow(/lease must be an object/);
      expect(() => service.acquireLease('ws-2', lease)).toThrow(/another workspace/);
      expect(() => service.reclaim('ws-1', null as never, 1_000)).toThrow(/candidates must be an object/);
      expect(() => service.reclaim('ws-1', [] as never, 1_000)).toThrow(/candidates must be an object/);
      expect(service.load('ws-2')).toBeNull();
      expect(service.putCapsule('ws-1', parent).capsuleId).toBe('cap-parent');
      expect(() => service.putCapsule('ws-1', {
        ...parent,
        capsuleId: 'cap-forged-delegated',
        audience: 'delegated',
        delegationId: 'del-forged',
        parentCapsuleId: 'cap-parent',
        delegationDepth: 1,
      })).toThrow(/root primary capsules only/);
      expect(() => service.putCapsule('ws-1', {
        ...parent,
        capsuleId: 'cap-forged-depth',
        delegationDepth: 1,
      })).toThrow(/root primary capsules only/);
      expect(() => service.putCapsule('ws-1', {
        ...parent,
        capsuleId: 'cap-forged-parent',
        parentCapsuleId: 'cap-parent',
      })).toThrow(/root primary capsules only/);
      expect(service.load('ws-1')?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-parent']);
      expect(service.delegate('ws-1', 'cap-parent', {
        capsuleId: 'cap-child',
        delegationId: 'del-1',
        objective: 'review the change',
        authorityActions: ['read'],
        evidenceRefIds: ['e1'],
        tokenBudget: 400,
      }).parentCapsuleId).toBe('cap-parent');
      expect(service.acquireLease('ws-1', lease).leaseId).toBe('lease-1');
      expect(service.renewLease('ws-1', 'lease-1', 'child-owner', 9_000, 4_000).expiresAtMs).toBe(9_000);
      expect(() => service.reclaim('ws-1', {
        capsuleIds: ['cap-child'],
        evidenceRefIds: [],
        workspaceId: 'ws-2',
      }, 10_000)).toThrow(/another workspace/);
      expect(service.reclaim('ws-1', { capsuleIds: ['cap-child'], evidenceRefIds: [] }, 4_000).removedCapsuleIds)
        .toEqual([]);
      expect(service.load('ws-1')?.capsules.get('cap-child')).toBeDefined();

      const selection = service.selectEvidence('ws-1', 'cap-parent', [{
        ref: parent.evidenceRefs[0]!,
        tokenCost: 10,
        score: 1,
      }]);
      expect(selection.selected.map((candidate) => candidate.ref.refId)).toEqual(['e1']);

      const fresh = service.freshEvidence('ws-1', 'cap-parent', new Map([['e1', 'sha256:e1']]));
      expect(fresh.freshEvidenceRefs.map((ref) => ref.refId)).toEqual(['e1']);
      expect(fresh.staleEvidenceRefIds).toEqual([]);
      const staleGeneration = service.freshEvidence('ws-1', 'cap-parent', new Map([['e1', 'sha256:e1']]), 2);
      expect(staleGeneration.freshEvidenceRefs).toEqual([]);
      expect(staleGeneration.staleEvidenceRefIds).toEqual(['e1']);
      expect(() => service.freshEvidence('ws-2', 'cap-parent', new Map())).toThrow(/not persisted/);

      const lineage = service.lineage('ws-1', 'cap-child');
      expect(lineage.map((capsule) => capsule.capsuleId)).toEqual(['cap-parent', 'cap-child']);
      expect(lineage.map((capsule) => capsule.delegationDepth)).toEqual([0, 1]);
      expect(() => service.lineage('ws-1', 'cap-missing')).toThrow(/not stored/);
      expect(() => service.lineage('ws-1', '   ')).toThrow(/non-empty/);
      expect(() => service.lineage('ws-1', 1 as never)).toThrow(/capsuleId/);
      expect(() => service.lineage('ws-2', 'cap-parent')).toThrow(/not persisted/);

      const completion = service.completeDelegation('ws-1', 'cap-parent', 'cap-child', {
        delegationId: 'del-1',
        status: 'completed',
        summary: 'review done',
        evidenceRefs: [{
          refId: 'e-result',
          kind: 'diff',
          workspaceId: 'ws-1',
          sourceFingerprint: 'sha256:e-result',
        }],
        blockers: [],
      }, 'child-owner');
      expect(completion.mergedEvidenceRefs.map((ref) => ref.refId)).toEqual(['e1', 'e-result']);
      expect(completion.releasedLeaseCount).toBe(1);
      expect(service.reclaim('ws-1', { capsuleIds: ['cap-child'], evidenceRefIds: [] }, 10_000).removedCapsuleIds)
        .toEqual(['cap-child']);

      const restored = service.load('ws-1');
      expect(restored?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-parent']);
      expect(restored?.leases.list()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('validates persistence load results and pre-validates broker operation arguments', () => {
    let loadCalls = 0;
    let mutateCalls = 0;
    const persistence = {
      load: (id: string): ContextBroker | null => {
        loadCalls += 1;
        return id === 'ws-bad' ? ({} as never) : null;
      },
      mutate: <T>(_id: string, _mutation: (broker: ContextBroker) => T): T => {
        mutateCalls += 1;
        return undefined as T;
      },
    };
    const service = new ContextBrokerService(persistence);
    expect(service.load('ws-1')).toBeNull();
    expect(() => service.load('ws-bad')).toThrow(/must return a ContextBroker or null/);
    expect(() => service.putCapsule(' ', null as never)).toThrow(/workspaceId/);
    expect(() => service.delegate(' ', ' ', [] as never)).toThrow(/workspaceId/);
    expect(() => service.completeDelegation(' ', ' ', ' ', null as never, ' ')).toThrow(/workspaceId/);
    expect(() => service.acquireLease(' ', null as never)).toThrow(/workspaceId/);
    expect(() => service.renewLease(' ', ' ', ' ', -1, -1)).toThrow(/workspaceId/);
    expect(() => service.releaseLease(' ', ' ', ' ')).toThrow(/workspaceId/);
    expect(() => service.releaseLeasesByOwner(' ', ' ')).toThrow(/workspaceId/);
    expect(() => service.reclaim(' ', null as never, -1)).toThrow(/workspaceId/);
    expect(() => service.selectEvidence(' ', ' ', null as never)).toThrow(/workspaceId/);
    expect(() => service.freshEvidence(' ', ' ', null as never)).toThrow(/workspaceId/);
    expect(() => service.lineage(' ', ' ')).toThrow(/workspaceId/);

    const tooLongWorkspace = 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1);
    const tooLongId = 'c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1);
    const callsBeforeBounds = loadCalls;
    expect(() => service.load(tooLongWorkspace)).toThrow(/workspaceId must be at most 128 characters/);
    expect(() => service.putCapsule(tooLongWorkspace, parent)).toThrow(/workspaceId must be at most 128 characters/);
    expect(() => service.delegate(tooLongWorkspace, 'cap-parent', {
      capsuleId: 'cap-child',
      delegationId: 'del-1',
      objective: 'review',
      authorityActions: ['read'],
      evidenceRefIds: [],
      tokenBudget: 1,
    })).toThrow(/workspaceId must be at most 128 characters/);
    expect(() => service.delegate('ws-1', tooLongId, {
      capsuleId: 'cap-child',
      delegationId: 'del-1',
      objective: 'review',
      authorityActions: ['read'],
      evidenceRefIds: [],
      tokenBudget: 1,
    })).toThrow(/parentCapsuleId must be at most 512 characters/);
    expect(() => service.completeDelegation('ws-1', 'cap-parent', tooLongId, {
      delegationId: 'del-1', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, 'owner')).toThrow(/childCapsuleId must be at most 512 characters/);
    expect(() => service.completeDelegation('ws-1', 'cap-parent', 'cap-child', {
      delegationId: 'del-1', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, tooLongId)).toThrow(/ownerId must be at most 512 characters/);
    expect(() => service.acquireLease(tooLongWorkspace, lease)).toThrow(/workspaceId must be at most 128 characters/);
    expect(() => service.renewLease('ws-1', tooLongId, 'owner', 2_000, 1_000))
      .toThrow(/leaseId must be at most 512 characters/);
    expect(() => service.renewLease('ws-1', 'lease-1', tooLongId, 2_000, 1_000))
      .toThrow(/ownerId must be at most 512 characters/);
    expect(() => service.releaseLease('ws-1', tooLongId, 'owner'))
      .toThrow(/leaseId must be at most 512 characters/);
    expect(() => service.releaseLeasesByOwner('ws-1', tooLongId))
      .toThrow(/ownerId must be at most 512 characters/);
    expect(() => service.reclaim(tooLongWorkspace, { capsuleIds: [], evidenceRefIds: [] }, 1_000))
      .toThrow(/workspaceId must be at most 128 characters/);
    expect(() => service.selectEvidence('ws-1', tooLongId, [])).toThrow(/capsuleId must be at most 512 characters/);
    expect(() => service.freshEvidence('ws-1', tooLongId, new Map())).toThrow(/capsuleId must be at most 512 characters/);
    expect(() => service.lineage('ws-1', tooLongId)).toThrow(/capsuleId must be at most 512 characters/);
    expect(service.load('w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH))).toBeNull();
    expect(loadCalls - callsBeforeBounds).toBe(1);

    expect(() => service.delegate('ws-1', ' ', {
      capsuleId: 'cap-child',
      delegationId: 'del-1',
      objective: 'review',
      authorityActions: ['read'],
      evidenceRefIds: [],
      tokenBudget: 1,
    })).toThrow(/parentCapsuleId/);
    expect(() => service.delegate('ws-1', 'cap-parent', [] as never)).toThrow(/delegation input/);
    expect(() => service.delegate('ws-1', 'cap-parent', {
      capsuleId: 'cap-child',
      delegationId: 'del-1',
      objective: 'review',
      authorityActions: ['read'],
      evidenceRefIds: [],
      tokenBudget: 0,
    })).toThrow(/tokenBudget/);
    expect(() => service.delegate('ws-1', 'cap-parent', {
      capsuleId: 'cap-child',
      delegationId: 'del-1',
      objective: 'review',
      authorityActions: ['read'],
      evidenceRefIds: ['e1', 'e1'],
      tokenBudget: 1,
    })).toThrow(/duplicate evidence ref/);
    expect(() => service.completeDelegation('ws-1', 'cap-parent', ' ', {
      delegationId: 'del-1', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, 'owner')).toThrow(/childCapsuleId/);
    expect(() => service.completeDelegation('ws-1', 'cap-parent', 'cap-child', [] as never, 'owner'))
      .toThrow(/delegated result/);
    expect(() => service.completeDelegation('ws-1', 'cap-parent', 'cap-child', {
      delegationId: 'del-1', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [],
    }, ' ')).toThrow(/ownerId/);
    expect(() => service.renewLease('ws-1', ' ', 'owner', 2_000, 1_000)).toThrow(/leaseId/);
    expect(() => service.renewLease('ws-1', 'lease-1', ' ', 2_000, 1_000)).toThrow(/ownerId/);
    expect(() => service.renewLease('ws-1', 'lease-1', 'owner', -1, 1_000)).toThrow(/expiresAtMs/);
    expect(() => service.renewLease('ws-1', 'lease-1', 'owner', 2_000, -1)).toThrow(/nowMs/);
    expect(() => service.releaseLease('ws-1', ' ', 'owner')).toThrow(/leaseId/);
    expect(() => service.releaseLease('ws-1', 'lease-1', ' ')).toThrow(/ownerId/);
    expect(() => service.releaseLeasesByOwner('ws-1', ' ')).toThrow(/ownerId/);
    expect(() => service.reclaim('ws-1', { capsuleIds: [''], evidenceRefIds: [] }, 1_000))
      .toThrow(/capsuleIds/);
    expect(() => service.reclaim('ws-1', { capsuleIds: [], evidenceRefIds: [] }, -1))
      .toThrow(/nowMs/);
    expect(mutateCalls).toBe(0);

    const callsBefore = loadCalls;
    expect(() => service.selectEvidence('ws-1', ' ', [])).toThrow(/capsuleId/);
    expect(() => service.selectEvidence('ws-1', 'cap-parent', null as never)).toThrow(/candidates must be an array/);
    expect(() => service.selectEvidence('ws-1', 'cap-parent', [{
      ref: {
        refId: 'e1', kind: 'mystery' as never, workspaceId: 'ws-1', sourceFingerprint: 'sha256:e1',
      },
      tokenCost: 1,
      score: 1,
    }])).toThrow(/evidence kind/);
    expect(() => service.freshEvidence('ws-1', ' ', new Map())).toThrow(/capsuleId/);
    expect(() => service.freshEvidence('ws-1', 'cap-parent', new Map([[' ', 'sha256:e1']])))
      .toThrow(/non-empty/);
    expect(() => service.freshEvidence('ws-1', 'cap-parent', new Map([['e1', ' ']]))).toThrow(/non-empty/);
    expect(() => service.freshEvidence('ws-1', 'cap-parent', null as never)).toThrow(/must be a map/);
    expect(() => service.freshEvidence('ws-1', 'cap-parent', new Map(), -1))
      .toThrow(/non-negative safe integer/);
    expect(() => service.lineage('ws-1', ' ')).toThrow(/capsuleId/);
    expect(loadCalls).toBe(callsBefore);
  });

  it('rejects persistence brokers containing another workspace capsules or leases', () => {
    const capsuleBroker = new ContextBroker();
    capsuleBroker.capsules.put({
      ...parent,
      capsuleId: 'cap-foreign',
      workspaceId: 'ws-2',
      evidenceRefs: parent.evidenceRefs.map((ref) => ({ ...ref, workspaceId: 'ws-2' })),
    });
    const capsuleService = new ContextBrokerService({
      load: (): ContextBroker => capsuleBroker,
      mutate: <T>(_id: string, mutation: (broker: ContextBroker) => T): T => mutation(capsuleBroker),
    });
    expect(() => capsuleService.load('ws-1')).toThrow(/capsule cap-foreign belongs to another workspace/);
    expect(() => capsuleService.lineage('ws-1', 'cap-parent')).toThrow(/another workspace/);
    expect(() => capsuleService.putCapsule('ws-1', parent)).toThrow(/another workspace/);
    expect(capsuleBroker.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-foreign']);

    const leaseBroker = new ContextBroker();
    leaseBroker.leases.acquire({ ...lease, leaseId: 'lease-foreign', workspaceId: 'ws-2' });
    const leaseService = new ContextBrokerService({
      load: (): ContextBroker => leaseBroker,
      mutate: <T>(_id: string, mutation: (broker: ContextBroker) => T): T => mutation(leaseBroker),
    });
    expect(() => leaseService.load('ws-1')).toThrow(/lease lease-foreign belongs to another workspace/);
    expect(() => leaseService.acquireLease('ws-1', lease)).toThrow(/another workspace/);
    expect(leaseBroker.leases.list().map((entry) => entry.leaseId)).toEqual(['lease-foreign']);

    const invalidMutate = new ContextBrokerService({
      load: (): null => null,
      mutate: <T>(_id: string, mutation: (broker: ContextBroker) => T): T => mutation({} as never),
    });
    expect(() => invalidMutate.putCapsule('ws-1', parent)).toThrow(/mutate must provide a ContextBroker/);
  });

  it('validates capsule and lease payloads before workspace ownership checks', () => {
    let mutateCalls = 0;
    const service = new ContextBrokerService({
      load: (): null => null,
      mutate: <T>(_workspaceId: string, mutation: (broker: ContextBroker) => T): T => {
        mutateCalls += 1;
        return mutation(new ContextBroker());
      },
    });
    const malformedCapsule = {
      ...parent,
      capsuleId: Symbol('capsule'),
      workspaceId: 'ws-2',
    } as unknown as ContextCapsule;
    expect(() => service.putCapsule('ws-1', malformedCapsule))
      .toThrow(ContextBrokerValidationError);
    expect(() => service.putCapsule('ws-1', malformedCapsule))
      .toThrow(/capsuleId must be a string/);
    const malformedLease = {
      ...lease,
      leaseId: Symbol('lease'),
      workspaceId: 'ws-2',
    } as unknown as ContextLease;
    expect(() => service.acquireLease('ws-1', malformedLease))
      .toThrow(ContextBrokerValidationError);
    expect(() => service.acquireLease('ws-1', malformedLease))
      .toThrow(/leaseId must be a string/);
    expect(mutateCalls).toBe(0);
  });
});
