import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  GoalStateError,
  appError,
  err,
  ok,
  type GoalCheckpointRecord,
  type CancelGoalRecordResult,
  type GoalEvidence,
  type GoalExecutionRecord,
  type GoalExecutionRepository,
  type GoalExecutionCancellationRepository,
  type GoalLeaseRecoveryEvidence,
  type GoalReconciliationReason,
  type GoalPlan,
  type GoalPlanStep,
  type GoalPonytailMode,
  type GoalRecord,
  type GoalRepository,
  type GoalRuntimeEvent,
  type GoalStatus,
  type GoalStepStatus,
  type GoalStepUpdate,
  type GoalTrackedTask,
  type StructuralGenerationPin,
  type GoalTerminalStatus,
  type AppError,
  type Result,
  type ScheduledContinuationRecord,
  type ScheduledContinuationRepository,
  type ScheduledContinuationWorkerLivenessPort,
  type ScheduledTaskCancellationInstruction,
} from '@unified-mpc/domain';
import type { WorkspaceRepository } from '@unified-mpc/workspace';
import type { FileActor } from './file-service.js';
import {
  failedGoalTaskCancellation,
  isGoalTaskStopped,
  skippedGoalTaskCancellation,
  type GoalTaskCancellationPort,
  type GoalTaskCancellationResult,
} from './goal-task-cancellation-service.js';
import type { GoalRequestCancellationPort, GoalRequestCancellationResult } from './goal-request-cancellation-service.js';
import type { ApprovalRequestService } from './approval-request-service.js';
import type { GoalRuntimeEventPublisher } from './goal-runtime-control-plane-service.js';
import type { GoalWorktreeReconciliationPort } from './goal-worktree-reconciliation-port.js';
import type {
  GoalWorktreeBlocker,
  GoalWorktreeClassificationEntry,
} from './goal-worktree-reconciliation-service.js';

export const DEFAULT_GOAL_LEASE_SECONDS = 600;
export const MIN_GOAL_LEASE_SECONDS = 30;
export const MAX_GOAL_LEASE_SECONDS = 600;

const MAX_OWNER_CLIENT_ID = 128;
const MAX_GOAL_KEY = 128;
const MAX_OBJECTIVE = 4_096;
const MAX_PHASE = 256;
const MAX_SUMMARY = 2_048;
const MAX_NEXT_ACTION = 1_024;
const MAX_STEP_ID = 128;
const MAX_STEP_TITLE = 512;
const MAX_STEP_SUMMARY = 1_024;
const MAX_STEPS = 100;
const MAX_BLOCKERS = 20;
const MAX_BLOCKER = 512;
const MAX_EVIDENCE = 20;
const MAX_EVIDENCE_VALUE = 1_024;
const MAX_ACTIVE_TASKS = 50;
const MAX_TASK_ID = 256;

export interface GoalPlanInputStep {
  readonly id: string;
  readonly title: string;
}

export interface GoalPlanInput {
  readonly steps: readonly GoalPlanInputStep[];
}

export type GoalPonytailModeOverride = 'inherit' | GoalPonytailMode;

export interface RunGoalRequest {
  readonly workspaceId: string;
  readonly goalKey: string;
  readonly objective?: string;
  readonly plan?: GoalPlanInput;
  readonly ponytailMode?: GoalPonytailModeOverride;
  readonly leaseSeconds?: number;
}

export interface GetGoalRequest {
  readonly goalId?: string;
  readonly workspaceId?: string;
  readonly goalKey?: string;
}

export interface CheckpointGoalRequest {
  readonly goalId: string;
  readonly leaseToken: string;
  readonly expectedRevision: number;
  readonly currentPhase: string;
  readonly summary: string;
  readonly stepUpdates: readonly GoalStepUpdate[];
  readonly nextAction: string;
  readonly blockers: readonly string[];
  readonly evidence: readonly GoalEvidence[];
  readonly activeTaskIds?: readonly string[];
  readonly trackedTasks?: readonly GoalTrackedTask[];
  /** Generations to pin for this goal at checkpoint time (#131); accumulated, never shrunk here. */
  readonly structuralGenerationPins?: readonly StructuralGenerationPin[];
  readonly ponytailMode?: GoalPonytailModeOverride;
  readonly releaseLease?: boolean;
}

export interface FinishGoalRequest {
  readonly goalId: string;
  readonly leaseToken: string;
  readonly expectedRevision: number;
  readonly status: GoalTerminalStatus;
  readonly summary: string;
  readonly evidence: readonly GoalEvidence[];
  readonly traceId?: string;
}

export interface CancelGoalRequest {
  readonly goalId: string;
  readonly expectedRevision: number;
  readonly summary: string;
  readonly evidence: readonly GoalEvidence[];
}

export interface GetGoalExecutionRequest {
  readonly executionId: string;
}

export interface CancelGoalExecutionRequest {
  readonly executionId: string;
  readonly executionGeneration: number;
  readonly summary: string;
  readonly evidence: readonly GoalEvidence[];
}

export interface ReconcileGoalsRequest {
  readonly workspaceId: string;
  readonly goalIds: readonly string[];
  readonly reason: GoalReconciliationReason;
  readonly summary: string;
  readonly apply?: boolean;
  readonly supersededByGoalId?: string;
}

export type GoalReconciliationDisposition =
  | 'eligible'
  | 'reconciled'
  | 'not_active'
  | 'live_lease'
  | 'live_worker'
  | 'liveness_unavailable'
  | 'liveness_untrusted'
  | 'native_cleanup_required'
  | 'concurrent_change';

export interface GoalReconciliationEntry {
  readonly goalId: string;
  readonly goalKey?: string;
  readonly disposition: GoalReconciliationDisposition;
  readonly reason?: string;
  readonly snapshot?: GoalSnapshot;
  readonly continuationId?: string;
  readonly nativeTaskId?: string;
  /** #19 §13: approval ids this reconciliation reported revoked. Omitted when the best-effort sweep reported none, which includes a failed sweep. */
  readonly cancelledApprovalIds?: readonly string[];
}

export interface ReconcileGoalsResult {
  readonly apply: boolean;
  readonly reason: GoalReconciliationReason;
  readonly results: readonly GoalReconciliationEntry[];
}

export interface ListGoalsRequest {
  readonly workspaceId?: string;
  readonly status?: GoalStatus;
  readonly limit?: number;
}

export interface PendingScheduledTaskCleanup {
  readonly continuationId: string;
  readonly nativeTaskId: string;
  readonly expectedContinuationVersion: number;
  readonly provider: 'chatgpt_scheduled_task';
  readonly requiredEffect: 'non_runnable';
  readonly state: 'required' | 'failed' | 'uncertain';
}

export interface GoalSnapshot {
  readonly goalId: string;
  readonly executionId?: string;
  readonly executionGeneration?: number;
  readonly goalKey: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly status: GoalStatus;
  readonly revision: number;
  readonly currentPhase: string;
  readonly plan: GoalPlan;
  readonly completedSteps: readonly GoalPlanStep[];
  readonly pendingSteps: readonly GoalPlanStep[];
  readonly nextAction: string;
  readonly blockers: readonly string[];
  readonly activeTaskIds: readonly string[];
  readonly trackedTasks: readonly GoalTrackedTask[];
  readonly ponytailMode: GoalPonytailModeOverride;
  readonly lastCheckpoint: GoalCheckpointRecord | null;
  readonly leaseGeneration: number;
  readonly leaseActivitySeq: number;
  readonly leaseExpiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly terminalSummary?: string;
  readonly terminalEvidence?: readonly GoalEvidence[];
  readonly terminalAt?: string;
  readonly pendingScheduledTaskCleanup?: PendingScheduledTaskCleanup;
  /**
   * #131: pins whose best-effort release failed at a terminal transition. Present only
   * on terminal results that could not release everything; the pins stay recorded on
   * the goal row and keep blocking retention deletion of those generations.
   */
  readonly structuralPinsLeaked?: readonly StructuralGenerationPin[];
}

export type FinishGoalCompletionState = 'completed' | 'pending_native_cleanup';

export interface FinishGoalResult extends GoalSnapshot {
  readonly scheduledTaskCancellation: ScheduledTaskCancellationInstruction;
  readonly completionState: FinishGoalCompletionState;
  /** #19 §13: approvals this goal registered that reaching a terminal status revoked. */
  readonly cancelledApprovalIds?: readonly string[];
}

export interface CancelGoalResult extends GoalSnapshot {
  readonly trackedTaskIds: readonly string[];
  readonly trackedTasks: readonly GoalTrackedTask[];
  readonly taskCancellations: readonly GoalTaskCancellationResult[];
  readonly allTasksStopped: boolean;
  readonly requestCancellation: GoalRequestCancellationResult;
  readonly allRequestsStopped: boolean;
  /** #19 §13: approvals this goal registered that the cancellation revoked. */
  readonly cancelledApprovalIds: readonly string[];
  readonly scheduledTaskCancellation: ScheduledTaskCancellationInstruction;
}

export interface RunGoalResult extends Omit<GoalSnapshot, 'workspaceId' | 'objective' | 'createdAt' | 'updatedAt' | 'terminalSummary' | 'terminalEvidence' | 'terminalAt'> {
  readonly acquired: boolean;
  readonly leaseToken?: string;
  readonly retryAfterSeconds?: number;
  readonly leaseRecovery?: 'stale_worker_recovered';
}

export interface ListGoalsResult {
  readonly goals: readonly GoalSnapshot[];
}

/**
 * Structural generation pin registry port (#131), shaped like the code-intelligence
 * registry without importing it: the application layer must not depend on that package.
 */
export interface GoalStructuralPinPort {
  acquire(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: { readonly kind: 'goal'; readonly id: string };
  }): Promise<Result<{ readonly pins: number }>>;
  release(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: { readonly kind: 'goal'; readonly id: string };
  }): Promise<Result<{ readonly pins: number }>>;
}

export interface GoalContinuationServiceOptions {
  readonly now?: () => Date;
  readonly scheduledContinuations?: Pick<ScheduledContinuationRepository, 'markGoalFinishedForScheduledContinuation' | 'getLiveScheduledContinuation'>;
  readonly workerLiveness?: ScheduledContinuationWorkerLivenessPort;
  readonly taskCancellation?: Pick<GoalTaskCancellationPort, 'cancelForGoal'>;
  readonly requestCancellation?: Pick<GoalRequestCancellationPort, 'cancelForGoal'>;
  /**
   * #19 §13: revokes the approvals a goal registered once it stops being live —
   * `cancel_goal`, `cancel_goal_execution`, `finish_goal` (completed/failed/blocked)
   * and reconciliation all route here; omitted revokes none.
   */
  readonly approvalCancellation?: Pick<ApprovalRequestService, 'cancelGoalApprovals'>;
  readonly goalExecutions?: Pick<GoalExecutionRepository, 'getExecutionById'>;
  readonly executionCancellation?: Pick<GoalExecutionCancellationRepository, 'cancelExecution'>;
  readonly runtimeEvents?: GoalRuntimeEventPublisher;
  /** Read-only worktree reconciliation used by the CLOSE gate on completion. */
  readonly goalWorktrees?: Pick<GoalWorktreeReconciliationPort, 'classify'>;
  /** Structural generation pin registry (#131); omitted pins nothing. */
  readonly structuralReferences?: GoalStructuralPinPort;
}

const COMPLETION_BLOCKING_WORKTREE_BLOCKERS: ReadonlySet<GoalWorktreeBlocker> = new Set([
  'dirty',
  'unmerged_changes',
  'probe_failed',
]);

export interface GoalCompletionWorktreeBlocker {
  readonly worktreePath: string;
  readonly blockers: readonly GoalWorktreeBlocker[];
}

/**
 * A completed goal must not leave recoverable work behind in a worktree it
 * owns. `unintegrated_head` is deliberately not blocking: the documented merge
 * flow squash-merges pull requests, so a worktree HEAD is normally not an
 * ancestor of `origin/main` even after its work is integrated. `active_lease`
 * describes the finishing goal's own live lease, and `externally_owned` entries
 * belong to another client and are not this goal's responsibility.
 */
export function goalCompletionWorktreeBlockers(
  entries: readonly GoalWorktreeClassificationEntry[],
): readonly GoalCompletionWorktreeBlocker[] {
  const blocking: GoalCompletionWorktreeBlocker[] = [];
  for (const entry of entries) {
    if (entry.blockers.includes('externally_owned')) continue;
    const blockers = entry.blockers.filter((blocker) => COMPLETION_BLOCKING_WORKTREE_BLOCKERS.has(blocker));
    if (blockers.length > 0) blocking.push({ worktreePath: entry.worktreePath, blockers });
  }
  return blocking;
}

export class GoalContinuationService {
  private readonly now: () => Date;
  private readonly scheduledContinuations: Pick<ScheduledContinuationRepository, 'markGoalFinishedForScheduledContinuation' | 'getLiveScheduledContinuation'> | undefined;
  private readonly workerLiveness: ScheduledContinuationWorkerLivenessPort | undefined;
  private readonly taskCancellation: Pick<GoalTaskCancellationPort, 'cancelForGoal'> | undefined;
  private readonly requestCancellation: Pick<GoalRequestCancellationPort, 'cancelForGoal'> | undefined;
  private readonly approvalCancellation: Pick<ApprovalRequestService, 'cancelGoalApprovals'> | undefined;
  private readonly goalExecutions: Pick<GoalExecutionRepository, 'getExecutionById'> | undefined;
  private readonly executionCancellation: Pick<GoalExecutionCancellationRepository, 'cancelExecution'> | undefined;
  private readonly runtimeEvents: GoalRuntimeEventPublisher | undefined;
  private readonly goalWorktrees: Pick<GoalWorktreeReconciliationPort, 'classify'> | undefined;
  private readonly structuralReferences: GoalStructuralPinPort | undefined;

  public constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly goals: GoalRepository,
    options: GoalContinuationServiceOptions = {},
  ) {
    this.now = options.now ?? ((): Date => new Date());
    this.scheduledContinuations = options.scheduledContinuations;
    this.workerLiveness = options.workerLiveness;
    this.taskCancellation = options.taskCancellation;
    this.requestCancellation = options.requestCancellation;
    this.approvalCancellation = options.approvalCancellation;
    this.goalExecutions = options.goalExecutions;
    this.executionCancellation = options.executionCancellation;
    this.runtimeEvents = options.runtimeEvents;
    this.goalWorktrees = options.goalWorktrees;
    this.structuralReferences = options.structuralReferences;
  }

  public async runGoal(actor: FileActor, request: RunGoalRequest): Promise<Result<RunGoalResult>> {
    try {
      const workspaceId = requiredBounded(request.workspaceId, 'workspaceId', 128);
      const workspace = await this.workspaces.get(workspaceId);
      if (workspace === null) return err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found'));
      const goalKey = normalizeGoalKey(request.goalKey);
      const existing = await this.goals.getByKey(workspaceId, goalKey);
      const ownerClientId = stableOwnerClientId(actor);
      if (existing === null && request.objective === undefined) return err(appError('INVALID_INPUT', 'objective is required when creating a goal'));

      const objective = request.objective === undefined ? undefined : safeText(request.objective, MAX_OBJECTIVE, 'objective');
      const plan = request.plan === undefined
        ? (existing === null ? { steps: [] } : undefined)
        : normalizePlan(request.plan);
      const ponytailMode = request.ponytailMode === undefined ? undefined : normalizeGoalPonytailModeOverride(request.ponytailMode);
      if (existing !== null && ponytailMode !== undefined && ponytailMode !== (existing.ponytailMode ?? 'inherit')) {
        return err(appError('INVALID_INPUT', 'Omit ponytailMode when resuming an existing goal; policy changes require a leased goal checkpoint'));
      }
      const leaseSeconds = normalizeLeaseSeconds(request.leaseSeconds);
      let recoveryEvidence: GoalLeaseRecoveryEvidence | undefined;
      if (existing?.status === 'active' && existing.leaseExpiresAt !== undefined && this.workerLiveness !== undefined) {
        const expiresAtMs = Date.parse(existing.leaseExpiresAt);
        if (Number.isFinite(expiresAtMs) && expiresAtMs > this.now().getTime()) {
          try {
            // Observe real fenced worker/task liveness even when this goal has no
            // scheduled continuation. A foreground worker can disappear while
            // leaving a long lease behind; requiring a watchdog here made that
            // lease impossible to recover until its TTL expired.
            const trackedTasks = existing.trackedTasks ?? existing.activeTaskIds.map((taskId) => ({
              taskId,
              provider: 'legacy_auto' as const,
              role: 'blocking_job' as const,
              cancelWithGoal: true as const,
            }));
            const observed = await this.workerLiveness.observe(existing.id, trackedTasks);
            recoveryEvidence = {
              trustworthy: observed.trustworthy,
              observedAt: observed.observedAt,
              leaseGeneration: observed.leaseGeneration,
              leaseActivitySeq: observed.leaseActivitySeq,
              liveFencedCallCount: observed.liveFencedCallCount,
              blockingTaskStates: observed.blockingTaskStates
                ?? observed.activeTaskStates?.map((entry) => ({ ...entry, provider: 'legacy_auto' as const }))
                ?? [],
            };
          } catch {
            recoveryEvidence = undefined;
          }
        }
      }

      const leaseToken = createLeaseToken();
      const goalId = existing?.id ?? workspace.goalId ?? randomUUID();
      if (workspace.goalId !== undefined && existing !== null && existing.id !== workspace.goalId) {
        return err(appError('CONFLICT', 'Goal Workspace durable goal identity does not match the existing goal', true));
      }
      const acquired = await this.goals.acquire({
        goalId,
        workspaceId,
        goalKey,
        ownerClientId,
        ownerSessionId: stableOwnerSessionId(actor),
        ...(objective === undefined ? {} : { objective }),
        ...(plan === undefined ? {} : { plan }),
        ...(ponytailMode === undefined || ponytailMode === 'inherit' ? {} : { ponytailMode }),
        leaseTokenHash: hashLeaseToken(leaseToken),
        leaseSeconds,
        ...(recoveryEvidence === undefined ? {} : { recoveryEvidence }),
        now: this.now().toISOString(),
      });
      if (acquired.acquired) {
        const runtimeEvents: GoalRuntimeEvent[] = [];
        if (existing === null) {
          runtimeEvents.push({
            eventId: goalRuntimeEventId(acquired.goal.id, 'goal_created', 'created'),
            type: 'goal_created',
            workspaceId: acquired.goal.workspaceId,
            goalId: acquired.goal.id,
            occurredAt: acquired.goal.updatedAt,
          });
        }
        if (acquired.goal.executionId !== undefined && acquired.goal.executionGeneration !== undefined) {
          runtimeEvents.push({
            eventId: goalRuntimeEventId(
              acquired.goal.id,
              'execution_submitted',
              `${acquired.goal.executionId}:${acquired.goal.executionGeneration}`,
            ),
            type: 'execution_submitted',
            workspaceId: acquired.goal.workspaceId,
            goalId: acquired.goal.id,
            executionId: acquired.goal.executionId,
            executionGeneration: acquired.goal.executionGeneration,
            occurredAt: acquired.goal.updatedAt,
            detail: acquired.leaseRecovery === 'stale_worker_recovered'
              ? 'durable execution generation acquired after stale-worker recovery'
              : 'durable execution generation acquired',
          });
        }
        await this.publishRuntimeEventsBestEffort(runtimeEvents);
      }
      const base = toRunSnapshot(acquired.goal);
      return ok({
        ...base,
        acquired: acquired.acquired,
        ...(acquired.acquired ? { leaseToken } : {}),
        ...(acquired.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: acquired.retryAfterSeconds }),
        ...(acquired.leaseRecovery === undefined ? {} : { leaseRecovery: acquired.leaseRecovery }),
      });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async getGoal(actor: FileActor, request: GetGoalRequest): Promise<Result<GoalSnapshot>> {
    try {
      stableOwnerClientId(actor);
      const byId = request.goalId !== undefined;
      const byKey = request.workspaceId !== undefined || request.goalKey !== undefined;
      if (byId === byKey) return err(appError('INVALID_INPUT', 'Use goalId or workspaceId + goalKey, but not both'));
      if (!byId) {
        const workspaceId = requiredBounded(request.workspaceId!, 'workspaceId', 128);
        if (await this.workspaces.get(workspaceId) === null) return err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found'));
      }
      const goal = byId
        ? await this.goals.getById(requiredBounded(request.goalId!, 'goalId', 128))
        : await this.goals.getByKey(
          requiredBounded(request.workspaceId!, 'workspaceId', 128),
          normalizeGoalKey(request.goalKey!),
        );
      if (goal === null) return err(appError('INVALID_INPUT', 'Goal was not found'));
      const snapshot = toSnapshot(goal);
      if (this.scheduledContinuations === undefined) return ok(snapshot);
      const liveContinuation = await this.scheduledContinuations.getLiveScheduledContinuation(goal.id);
      const pendingScheduledTaskCleanup = pendingScheduledTaskCleanupFrom(liveContinuation);
      return ok(pendingScheduledTaskCleanup === undefined
        ? snapshot
        : { ...snapshot, pendingScheduledTaskCleanup });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  /**
   * #131: pins a goal's structural generations before checkpointing, so retention cleanup
   * can never sweep a generation this checkpoint is about to depend on. Acquired-before-write
   * keeps the checkpoint failure path compensable: a failed write releases only the pins this
   * call newly acquired (pins from earlier checkpoints stay held).
   */
  private normalizeStructuralPins(pins: readonly StructuralGenerationPin[] | undefined): StructuralGenerationPin[] {
    if (pins === undefined) return [];
    const seen = new Set<string>();
    const normalized: StructuralGenerationPin[] = [];
    for (const pin of pins) {
      const repositoryId = requiredBounded(pin.repositoryId, 'structural pin repositoryId', 256);
      const generationId = requiredBounded(pin.generationId, 'structural pin generationId', 256);
      const key = `${repositoryId}\0${generationId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({ repositoryId, generationId });
    }
    return normalized;
  }

  private async acquireStructuralPins(goalId: string, pins: readonly StructuralGenerationPin[]): Promise<Result<void>> {
    if (this.structuralReferences === undefined || pins.length === 0) return ok(undefined);
    const acquired: StructuralGenerationPin[] = [];
    for (const pin of pins) {
      let answer: Awaited<ReturnType<GoalStructuralPinPort['acquire']>>;
      try {
        answer = await this.structuralReferences.acquire({ ...pin, holder: { kind: 'goal', id: goalId } });
      } catch {
        await this.releaseStructuralPinsBestEffort(goalId, acquired);
        return err(appError('INTERNAL_ERROR', 'structural pin acquire failed'));
      }
      if (!answer.ok) {
        await this.releaseStructuralPinsBestEffort(goalId, acquired);
        return err(answer.error);
      }
      acquired.push(pin);
    }
    return ok(undefined);
  }

  private async releaseStructuralPinsBestEffort(
    goalId: string,
    pins: readonly StructuralGenerationPin[] | undefined,
  ): Promise<readonly StructuralGenerationPin[]> {
    if (this.structuralReferences === undefined || pins === undefined) return [];
    const leaked: StructuralGenerationPin[] = [];
    for (const pin of pins) {
      try {
        const answer = await this.structuralReferences.release({ ...pin, holder: { kind: 'goal', id: goalId } });
        if (!answer.ok) leaked.push(pin);
      } catch {
        leaked.push(pin);
      }
    }
    // Best-effort by design at terminal transitions: the goal write is already durable, so a
    // release failure must not fail the goal's own lifecycle. Failures are returned to the
    // caller, which surfaces them on the terminal result (structuralPinsLeaked); a leaked pin
    // also stays listed on the (terminal) goal record, and retention treats a held pin as
    // permanently referenced — deletion of that generation stays blocked until a
    // holder-reconciliation sweep exists (none does yet) or the pin is released manually.
    return leaked;
  }

  public async checkpointGoal(actor: FileActor, request: CheckpointGoalRequest): Promise<Result<GoalSnapshot>> {
    try {
      const ownerClientId = stableOwnerClientId(actor);
      const goalId = requiredBounded(request.goalId, 'goalId', 128);
      const current = await this.goals.getById(goalId);
      if (current === null) return err(appError('INVALID_INPUT', 'Goal was not found'));
      if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 0) return err(appError('INVALID_INPUT', 'expectedRevision is invalid'));
      const stepUpdates = normalizeStepUpdates(request.stepUpdates, current.plan);
      const updatedPlan = applyStepUpdates(current.plan, stepUpdates);
      const trackedTasks = normalizeTrackedTasks(request.trackedTasks, request.activeTaskIds);
      const requestedPins = this.normalizeStructuralPins(request.structuralGenerationPins);
      const currentPinKeys = new Set((current.structuralGenerationPins ?? []).map((pin) => `${pin.repositoryId}\0${pin.generationId}`));
      const accumulatedPins = [...(current.structuralGenerationPins ?? [])];
      for (const pin of requestedPins) {
        if (!currentPinKeys.has(`${pin.repositoryId}\0${pin.generationId}`)) accumulatedPins.push(pin);
      }
      const newPins = accumulatedPins.filter((pin) => !(current.structuralGenerationPins ?? []).some(
        (existing) => existing.repositoryId === pin.repositoryId && existing.generationId === pin.generationId,
      ));
      const requestedPonytailMode = request.ponytailMode === undefined ? undefined : normalizeGoalPonytailModeOverride(request.ponytailMode);
      const ponytailMode = requestedPonytailMode === undefined
        ? current.ponytailMode ?? null
        : requestedPonytailMode === 'inherit' ? null : requestedPonytailMode;
      const acquiredPins = await this.acquireStructuralPins(goalId, newPins);
      if (!acquiredPins.ok) return acquiredPins;
      const checkpointId = randomUUID();
      const checkpointAt = this.now().toISOString();
      let goal: GoalRecord;
      try {
        goal = await this.goals.checkpoint({
          checkpointId,
          goalId,
          ownerClientId,
          ownerSessionId: stableOwnerSessionId(actor),
          leaseTokenHash: hashLeaseToken(requiredBounded(request.leaseToken, 'leaseToken', 256)),
          expectedRevision: request.expectedRevision,
          plan: updatedPlan,
          currentPhase: safeText(request.currentPhase, MAX_PHASE, 'currentPhase'),
          summary: safeText(request.summary, MAX_SUMMARY, 'summary'),
          stepUpdates,
          nextAction: safeText(request.nextAction, MAX_NEXT_ACTION, 'nextAction', true),
          blockers: normalizeStrings(request.blockers, MAX_BLOCKERS, MAX_BLOCKER, 'blockers'),
          evidence: normalizeEvidence(request.evidence),
          activeTaskIds: blockingTaskIds(trackedTasks),
          trackedTasks,
          structuralGenerationPins: accumulatedPins,
          ponytailMode,
          releaseLease: request.releaseLease === true,
          now: checkpointAt,
        });
      } catch (error) {
        // The checkpoint did not land: release only the pins this call newly acquired.
        await this.releaseStructuralPinsBestEffort(goalId, newPins);
        throw error;
      }
      if (goal.executionId !== undefined && goal.executionGeneration !== undefined) {
        const execution = {
          workspaceId: goal.workspaceId,
          goalId: goal.id,
          executionId: goal.executionId,
          executionGeneration: goal.executionGeneration,
          occurredAt: goal.updatedAt,
        } as const;
        const runtimeEvents: GoalRuntimeEvent[] = [
          {
            ...execution,
            eventId: goalRuntimeEventId(goal.id, 'execution_heartbeat', `${checkpointId}:heartbeat`),
            type: 'execution_heartbeat',
          },
          {
            ...execution,
            eventId: goalRuntimeEventId(goal.id, 'phase_started', `${checkpointId}:${goal.currentPhase}`),
            type: 'phase_started',
            phase: goal.currentPhase,
            detail: request.summary,
          },
          {
            ...execution,
            eventId: goalRuntimeEventId(goal.id, 'checkpoint_created', checkpointId),
            type: 'checkpoint_created',
            checkpointId,
            detail: request.summary,
          },
        ];
        if (request.releaseLease === true) {
          runtimeEvents.push({
            ...execution,
            eventId: goalRuntimeEventId(goal.id, 'execution_completed', `${checkpointId}:released`),
            type: 'execution_completed',
            detail: 'execution lease released at durable checkpoint',
          });
        }
        await this.publishRuntimeEventsBestEffort(runtimeEvents);
      }
      return ok(toSnapshot(goal));
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async finishGoal(actor: FileActor, request: FinishGoalRequest): Promise<Result<FinishGoalResult>> {
    try {
      const ownerClientId = stableOwnerClientId(actor);
      const goalId = requiredBounded(request.goalId, 'goalId', 128);
      const current = await this.goals.getById(goalId);
      if (current === null) return err(appError('INVALID_INPUT', 'Goal was not found'));
      if (await this.workspaces.get(current.workspaceId) === null) return err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found'));
      if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 0) return err(appError('INVALID_INPUT', 'expectedRevision is invalid'));
      const now = this.now().toISOString();
      await this.ensureRuntimeSnapshotBestEffort(goalId);
      const finishRequest = {
        checkpointId: randomUUID(),
        goalId,
        ownerClientId,
        ownerSessionId: stableOwnerSessionId(actor),
        leaseTokenHash: hashLeaseToken(requiredBounded(request.leaseToken, 'leaseToken', 256)),
        expectedRevision: request.expectedRevision,
        status: request.status,
        summary: safeText(request.summary, MAX_SUMMARY, 'summary'),
        evidence: normalizeEvidence(request.evidence),
        now,
      } as const;

      try {
        await this.goals.validateFinish(finishRequest);
      } catch (error: unknown) {
        return this.mapError(error);
      }
      if (request.status === 'completed') {
        const worktreeBlocker = await this.goalCompletionWorktreeBlocker(actor, current, request.traceId);
        if (worktreeBlocker !== undefined) return err(worktreeBlocker);
      }

      let scheduledTaskCancellation: ScheduledTaskCancellationInstruction = {
        action: 'none',
        reason: 'no_live_task',
      };
      if (this.scheduledContinuations !== undefined) {
        try {
          const marked = await this.scheduledContinuations.markGoalFinishedForScheduledContinuation(goalId, now);
          scheduledTaskCancellation = cancellationInstruction(marked.continuation);
          if (requiresNativeCleanup(scheduledTaskCancellation)) {
            const pendingGoal = await this.goals.getById(goalId);
            if (pendingGoal === null) return err(appError('INVALID_INPUT', 'Goal was not found'));
            return ok({
              ...toSnapshot(pendingGoal),
              completionState: 'pending_native_cleanup',
              scheduledTaskCancellation,
            });
          }
        } catch {
          return err(appError(
            'CONFLICT',
            'Goal completion is waiting for scheduled-continuation cleanup to be verified',
            true,
          ));
        }
      }
      const goal = await this.goals.finish(finishRequest);
      // #19 §13: every terminal status — completed, failed and blocked — ends the
      // goal that justified its approvals, so they are revoked eagerly, not only at
      // cancellation. Best-effort like the rest: the terminal write is durable and
      // the spend-side liveness fence refuses a grant whose goal is no longer active.
      const cancelledApprovalIds = await this.cancelGoalApprovalsBestEffort(current.workspaceId, goalId, now);
      // #131: terminal — release every generation pin this goal accumulated. Best-effort:
      // the terminal write is already durable; failures surface on the result, not as errors.
      const leakedPins = await this.releaseStructuralPinsBestEffort(goalId, current.structuralGenerationPins);
      const runtimeEvents: GoalRuntimeEvent[] = [];
      if (current.executionId !== undefined && current.executionGeneration !== undefined) {
        const execution = {
          workspaceId: current.workspaceId,
          goalId: current.id,
          executionId: current.executionId,
          executionGeneration: current.executionGeneration,
          occurredAt: now,
        } as const;
        if (request.status === 'completed') {
          runtimeEvents.push({
            ...execution,
            eventId: goalRuntimeEventId(current.id, 'execution_started', `${finishRequest.checkpointId}:finish`),
            type: 'execution_started',
            detail: 'execution reached explicit Goal finish',
          });
          runtimeEvents.push({
            ...execution,
            eventId: goalRuntimeEventId(current.id, 'execution_completed', finishRequest.checkpointId),
            type: 'execution_completed',
            detail: request.summary,
          });
        } else {
          runtimeEvents.push({
            ...execution,
            eventId: goalRuntimeEventId(current.id, 'execution_failed', finishRequest.checkpointId),
            type: 'execution_failed',
            detail: request.summary,
          });
        }
      }
      runtimeEvents.push({
        eventId: goalRuntimeEventId(current.id, 'goal_completed', finishRequest.checkpointId),
        type: 'goal_completed',
        workspaceId: current.workspaceId,
        goalId: current.id,
        occurredAt: now,
        detail: `terminal Goal status: ${request.status}`,
      });
      await this.publishRuntimeEventsBestEffort(runtimeEvents);
      await this.ensureRuntimeSnapshotBestEffort(goalId);
      return ok({
        ...toSnapshot(goal),
        completionState: 'completed',
        scheduledTaskCancellation,
        ...(leakedPins.length === 0 ? {} : { structuralPinsLeaked: leakedPins }),
        ...(cancelledApprovalIds.length === 0 ? {} : { cancelledApprovalIds }),
      });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  /**
   * CLOSE gate for epic #142: a completed goal must not abandon recoverable
   * work in a worktree it owns. The reconciler stays the single owner of the
   * classification; this method only turns its verdict into a refusal.
   */
  private async goalCompletionWorktreeBlocker(
    actor: FileActor,
    goal: GoalRecord,
    traceId?: string,
  ): Promise<AppError | undefined> {
    if (this.goalWorktrees === undefined) return undefined;
    try {
      const classified = await this.goalWorktrees.classify({
        actor: {
          clientId: stableOwnerClientId(actor),
          sessionId: stableOwnerSessionId(actor),
        },
        // A durable goal outlives the session that spawned a worktree, so the
        // completion gate is client-scoped while cleanup stays session-strict.
        ownershipScope: 'client',
        workspaceId: goal.workspaceId,
        ...(traceId === undefined ? {} : { traceId }),
      });
      if (!classified.ok) {
        return appError('CONFLICT', 'Goal completion is blocked because goal worktree safety could not be verified', true);
      }
      const blocking = goalCompletionWorktreeBlockers(classified.value.entries);
      if (blocking.length === 0) return undefined;
      const detail = blocking
        .map((entry) => `${entry.worktreePath} (${entry.blockers.join(', ')})`)
        .join('; ');
      return appError(
        'CONFLICT',
        `Goal cannot be completed while goal-owned worktrees contain uncommitted, conflicted, or unverifiable work: ${detail}`,
        true,
      );
    } catch {
      return appError('CONFLICT', 'Goal completion is blocked because goal worktree safety could not be verified', true);
    }
  }

  public async getGoalExecution(actor: FileActor, request: GetGoalExecutionRequest): Promise<Result<GoalExecutionRecord>> {
    try {
      const ownerClientId = stableOwnerClientId(actor);
      const executionId = requiredBounded(request.executionId, 'executionId', 128);
      if (this.goalExecutions === undefined) {
        return err(appError('INTERNAL_ERROR', 'Durable goal execution repository is unavailable'));
      }
      const execution = await this.goalExecutions.getExecutionById(executionId);
      if (execution === null || execution.ownerClientId !== ownerClientId) {
        return err(appError('INVALID_INPUT', 'Goal execution was not found'));
      }
      return ok(execution);
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async cancelGoalExecution(
    actor: FileActor,
    request: CancelGoalExecutionRequest,
  ): Promise<Result<CancelGoalResult>> {
    try {
      const ownerClientId = stableOwnerClientId(actor);
      const executionId = requiredBounded(request.executionId, 'executionId', 128);
      if (!Number.isInteger(request.executionGeneration) || request.executionGeneration < 1) {
        return err(appError('INVALID_INPUT', 'executionGeneration is invalid'));
      }
      if (this.goalExecutions === undefined || this.executionCancellation === undefined) {
        return err(appError('INTERNAL_ERROR', 'Exact durable goal execution cancellation is unavailable'));
      }
      const execution = await this.goalExecutions.getExecutionById(executionId);
      if (
        execution === null
        || execution.ownerClientId !== ownerClientId
        || execution.executionGeneration !== request.executionGeneration
      ) {
        return err(appError('INVALID_INPUT', 'Goal execution was not found'));
      }
      const now = this.now().toISOString();
      await this.ensureRuntimeSnapshotBestEffort(execution.goalId);
      const cancellationCheckpointId = randomUUID();
      const cancelled = await this.executionCancellation.cancelExecution({
        checkpointId: cancellationCheckpointId,
        goalId: execution.goalId,
        executionId,
        expectedExecutionGeneration: request.executionGeneration,
        ownerClientId,
        summary: safeText(request.summary, MAX_SUMMARY, 'summary'),
        evidence: normalizeEvidence(request.evidence),
        now,
      });
      // #131: terminal — release accumulated generation pins (best-effort, as in cancelGoal).
      const goalForPins = await this.goals.getById(execution.goalId);
      const executionLeakedPins = await this.releaseStructuralPinsBestEffort(execution.goalId, goalForPins?.structuralGenerationPins);
      const result = await this.buildCancellationResult(
        ownerClientId,
        execution.goalId,
        now,
        cancelled,
      );
      await this.publishRuntimeEventsBestEffort([
        {
          eventId: goalRuntimeEventId(execution.goalId, 'execution_cancel_requested', `${cancellationCheckpointId}:requested`),
          type: 'execution_cancel_requested',
          workspaceId: execution.workspaceId,
          goalId: execution.goalId,
          executionId,
          executionGeneration: request.executionGeneration,
          occurredAt: now,
          detail: request.summary,
        },
        {
          eventId: goalRuntimeEventId(execution.goalId, 'execution_cancelled', cancellationCheckpointId),
          type: 'execution_cancelled',
          workspaceId: execution.workspaceId,
          goalId: execution.goalId,
          executionId,
          executionGeneration: request.executionGeneration,
          occurredAt: now,
          detail: request.summary,
        },
        {
          eventId: goalRuntimeEventId(execution.goalId, 'goal_abandoned', cancellationCheckpointId),
          type: 'goal_abandoned',
          workspaceId: execution.workspaceId,
          goalId: execution.goalId,
          occurredAt: now,
          detail: 'explicit exact-generation cancellation',
        },
      ]);
      await this.ensureRuntimeSnapshotBestEffort(execution.goalId);
      return ok(executionLeakedPins.length === 0 ? result : { ...result, structuralPinsLeaked: executionLeakedPins });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async cancelGoal(actor: FileActor, request: CancelGoalRequest): Promise<Result<CancelGoalResult>> {
    try {
      stableOwnerClientId(actor);
      const goalId = requiredBounded(request.goalId, 'goalId', 128);
      const current = await this.goals.getById(goalId);
      if (current === null) return err(appError('INVALID_INPUT', 'Goal was not found'));
      const ownerClientId = current.ownerClientId;
      if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 0) return err(appError('INVALID_INPUT', 'expectedRevision is invalid'));
      const now = this.now().toISOString();
      await this.ensureRuntimeSnapshotBestEffort(goalId);
      const cancellationCheckpointId = randomUUID();
      const cancelled = await this.goals.cancel({
        checkpointId: cancellationCheckpointId,
        goalId,
        ownerClientId,
        expectedRevision: request.expectedRevision,
        summary: safeText(request.summary, MAX_SUMMARY, 'summary'),
        evidence: normalizeEvidence(request.evidence),
        now,
      });
      // #131: terminal — release accumulated generation pins (best-effort, as in finishGoal).
      const cancelLeakedPins = await this.releaseStructuralPinsBestEffort(goalId, current.structuralGenerationPins);
      const result = await this.buildCancellationResult(ownerClientId, goalId, now, cancelled);
      const runtimeEvents: GoalRuntimeEvent[] = [];
      if (current.executionId !== undefined && current.executionGeneration !== undefined) {
        runtimeEvents.push(
          {
            eventId: goalRuntimeEventId(goalId, 'execution_cancel_requested', `${cancellationCheckpointId}:requested`),
            type: 'execution_cancel_requested',
            workspaceId: current.workspaceId,
            goalId,
            executionId: current.executionId,
            executionGeneration: current.executionGeneration,
            occurredAt: now,
            detail: request.summary,
          },
          {
            eventId: goalRuntimeEventId(goalId, 'execution_cancelled', cancellationCheckpointId),
            type: 'execution_cancelled',
            workspaceId: current.workspaceId,
            goalId,
            executionId: current.executionId,
            executionGeneration: current.executionGeneration,
            occurredAt: now,
            detail: request.summary,
          },
        );
      }
      runtimeEvents.push({
        eventId: goalRuntimeEventId(goalId, 'goal_abandoned', cancellationCheckpointId),
        type: 'goal_abandoned',
        workspaceId: current.workspaceId,
        goalId,
        occurredAt: now,
        detail: 'explicit Goal cancellation',
      });
      await this.publishRuntimeEventsBestEffort(runtimeEvents);
      await this.ensureRuntimeSnapshotBestEffort(goalId);
      return ok(cancelLeakedPins.length === 0 ? result : { ...result, structuralPinsLeaked: cancelLeakedPins });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async reconcileGoals(actor: FileActor, request: ReconcileGoalsRequest): Promise<Result<ReconcileGoalsResult>> {
    try {
      stableOwnerClientId(actor);
      const workspaceId = requiredBounded(request.workspaceId, 'workspaceId', 128);
      if (await this.workspaces.get(workspaceId) === null) return err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found'));
      if (!Array.isArray(request.goalIds) || request.goalIds.length < 1 || request.goalIds.length > 20) {
        return err(appError('INVALID_INPUT', 'goalIds must contain between 1 and 20 exact durable goal IDs'));
      }
      const goalIds = [...new Set(request.goalIds.map((goalId) => requiredBounded(goalId, 'goalId', 128)))];
      const summary = safeText(request.summary, MAX_SUMMARY, 'summary');
      const apply = request.apply === true;
      const supersededByGoalId = request.supersededByGoalId === undefined
        ? undefined
        : requiredBounded(request.supersededByGoalId, 'supersededByGoalId', 128);
      if (request.reason === 'superseded' && supersededByGoalId === undefined) {
        return err(appError('INVALID_INPUT', 'supersededByGoalId is required when reason=superseded'));
      }
      const results: GoalReconciliationEntry[] = [];
      for (const goalId of goalIds) {
        const current = await this.goals.getById(goalId);
        if (current === null) {
          results.push({ goalId, disposition: 'not_active', reason: 'goal_not_found' });
          continue;
        }
        const ownerClientId = current.ownerClientId;
        if (current.workspaceId !== workspaceId) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'not_active', reason: 'workspace_mismatch' });
          continue;
        }
        if (current.status !== 'active') {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'not_active', snapshot: toSnapshot(current) });
          continue;
        }
        const now = this.now();
        const expiresAtMs = current.leaseExpiresAt === undefined ? Number.NaN : Date.parse(current.leaseExpiresAt);
        if (Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime()) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'live_lease', snapshot: toSnapshot(current) });
          continue;
        }
        if (this.workerLiveness === undefined || this.scheduledContinuations === undefined) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'liveness_unavailable', snapshot: toSnapshot(current) });
          continue;
        }
        const trackedTasks = current.trackedTasks ?? legacyTrackedTasks(current.activeTaskIds);
        const observed = await this.workerLiveness.observe(goalId, trackedTasks);
        if (!observed.trustworthy) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'liveness_untrusted', snapshot: toSnapshot(current) });
          continue;
        }
        if (observed.leaseGeneration !== current.leaseGeneration || observed.leaseActivitySeq !== current.leaseActivitySeq) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'concurrent_change', snapshot: toSnapshot(current) });
          continue;
        }
        const blockingStates = observed.blockingTaskStates
          ?? observed.activeTaskStates?.map((entry) => ({ ...entry, provider: 'legacy_auto' as const }))
          ?? [];
        if (observed.liveFencedCallCount > 0 || blockingStates.some((entry) => entry.state === 'running' || entry.state === 'unknown')) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'live_worker', snapshot: toSnapshot(current) });
          continue;
        }
        const liveContinuation = await this.scheduledContinuations.getLiveScheduledContinuation(goalId);
        if (liveContinuation !== null) {
          results.push({
            goalId,
            goalKey: current.goalKey,
            disposition: 'native_cleanup_required',
            reason: 'scheduled_continuation_must_be_made_historical_before_reconciliation',
            snapshot: toSnapshot(current),
            continuationId: liveContinuation.continuationId,
            ...(liveContinuation.nativeTaskId === undefined ? {} : { nativeTaskId: liveContinuation.nativeTaskId }),
          });
          continue;
        }
        if (!apply) {
          results.push({ goalId, goalKey: current.goalKey, disposition: 'eligible', snapshot: toSnapshot(current) });
          continue;
        }
        try {
          const evidence: GoalEvidence[] = [
            { kind: 'note', value: `reconciliation_liveness:gen=${observed.leaseGeneration};seq=${observed.leaseActivitySeq};fenced=${observed.liveFencedCallCount}` },
            ...(supersededByGoalId === undefined ? [] : [{ kind: 'note' as const, value: `superseded_by_goal:${supersededByGoalId}` }]),
          ];
          const reconciled = await this.goals.reconcile({
            checkpointId: randomUUID(),
            goalId,
            ownerClientId,
            expectedRevision: current.revision,
            expectedLeaseGeneration: current.leaseGeneration,
            expectedLeaseActivitySeq: current.leaseActivitySeq,
            reason: request.reason,
            summary,
            evidence,
            now: now.toISOString(),
          });
          // #131: terminal — release accumulated generation pins (best-effort, as in finishGoal).
          const reconciledLeakedPins = await this.releaseStructuralPinsBestEffort(goalId, current.structuralGenerationPins);
          // #19 §13: reconciliation writes the same terminal `cancelled` state, so the
          // goal's unspent approvals must go with it (best-effort, as in cancelGoal).
          // Revoked ids are reported like every other terminal path, so an operator can
          // see which grants died. An absent field is ambiguous by construction: a sweep
          // that failed and one that matched nothing both report nothing.
          const reconciledCancelledApprovals = await this.cancelGoalApprovalsBestEffort(
            current.workspaceId,
            goalId,
            now.toISOString(),
          );
          results.push({
            goalId,
            goalKey: reconciled.goalKey,
            disposition: 'reconciled',
            snapshot: reconciledLeakedPins.length === 0
              ? toSnapshot(reconciled)
              : { ...toSnapshot(reconciled), structuralPinsLeaked: reconciledLeakedPins },
            ...(reconciledCancelledApprovals.length === 0
              ? {}
              : { cancelledApprovalIds: reconciledCancelledApprovals }),
          });
        } catch (error: unknown) {
          if (error instanceof GoalStateError && (error.reason === 'conflict' || error.reason === 'terminal')) {
            const latest = await this.goals.getById(goalId);
            results.push({
              goalId,
              goalKey: current.goalKey,
              disposition: 'concurrent_change',
              ...(latest === null ? {} : { snapshot: toSnapshot(latest) }),
            });
            continue;
          }
          throw error;
        }
      }
      return ok({ apply, reason: request.reason, results });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  public async listGoals(actor: FileActor, request: ListGoalsRequest): Promise<Result<ListGoalsResult>> {
    try {
      const ownerClientId = stableOwnerClientId(actor);
      const limit = request.limit === undefined ? 50 : request.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return err(appError('INVALID_INPUT', 'limit must be between 1 and 100'));
      let workspaceId: string | undefined;
      if (request.workspaceId !== undefined) {
        workspaceId = requiredBounded(request.workspaceId, 'workspaceId', 128);
        if (await this.workspaces.get(workspaceId) === null) return err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found'));
      }
      const goals = await this.goals.list({
        ...(workspaceId === undefined ? { ownerClientId } : { workspaceId }),
        ...(request.status === undefined ? {} : { status: request.status }),
        limit,
      });
      return ok({ goals: goals.map(toSnapshot) });
    } catch (error: unknown) {
      return this.mapError(error);
    }
  }

  private mapError(error: unknown): Result<never> {
    if (error instanceof GoalStateError) {
      switch (error.reason) {
        case 'owner_mismatch': return err(appError('PERMISSION_DENIED', 'Goal belongs to another client'));
        case 'lease_invalid': return err(appError('CONFLICT', `Goal lease is no longer valid (${error.message}); read the latest goal and reacquire or claim the scheduled continuation before retrying`, true));
        case 'conflict': return err(appError('CONFLICT', 'Goal state changed concurrently; read the latest revision and retry', true));
        case 'terminal': return err(appError('CONFLICT', 'Goal is already terminal'));
        case 'not_found': return err(appError('INVALID_INPUT', 'Goal was not found'));
        case 'corrupt': return err(appError('INTERNAL_ERROR', 'Durable goal state is corrupt and was rejected'));
      }
    }
    if (error instanceof Error) return err(appError('INVALID_INPUT', 'Durable goal input is invalid'));
    return err(appError('INTERNAL_ERROR', 'Durable goal operation failed'));
  }

  private async buildCancellationResult(
    ownerClientId: string,
    goalId: string,
    now: string,
    cancelled: CancelGoalRecordResult,
  ): Promise<CancelGoalResult> {
    const [requestCancellation, taskCancellations, cancelledApprovalIds] = await Promise.all([
      this.cancelInFlightRequests(goalId),
      this.cancelTrackedTasks(
        ownerClientId,
        cancelled.goal.workspaceId,
        cancelled.trackedTasks ?? legacyTrackedTasks(cancelled.trackedTaskIds),
      ),
      this.cancelGoalApprovalsBestEffort(cancelled.goal.workspaceId, goalId, now),
    ]);
    let scheduledTaskCancellation: ScheduledTaskCancellationInstruction = {
      action: 'none',
      reason: 'no_live_task',
    };
    if (this.scheduledContinuations !== undefined) {
      try {
        const marked = await this.scheduledContinuations.markGoalFinishedForScheduledContinuation(goalId, now);
        scheduledTaskCancellation = cancellationInstruction(marked.continuation);
      } catch {
        scheduledTaskCancellation = { action: 'none', reason: 'native_task_unverified' };
      }
    }
    return {
      ...toSnapshot(cancelled.goal),
      trackedTaskIds: cancelled.trackedTaskIds,
      trackedTasks: cancelled.trackedTasks ?? legacyTrackedTasks(cancelled.trackedTaskIds),
      taskCancellations,
      allTasksStopped: taskCancellations.every((entry) => isGoalTaskStopped(entry.status)),
      requestCancellation,
      allRequestsStopped: requestCancellation.remaining === 0,
      cancelledApprovalIds,
      scheduledTaskCancellation,
    };
  }

  private async cancelTrackedTasks(
    ownerClientId: string,
    workspaceId: string,
    trackedTasks: readonly GoalTrackedTask[],
  ): Promise<readonly GoalTaskCancellationResult[]> {
    const cancellationTargets = trackedTasks.filter((task) => task.cancelWithGoal);
    const skippedTasks = trackedTasks.filter((task) => !task.cancelWithGoal);
    if (this.taskCancellation === undefined) {
      return trackedTasks.map((task) => task.cancelWithGoal
        ? failedGoalTaskCancellation(task.taskId, 'Goal task cancellation service is unavailable', task.provider)
        : skippedGoalTaskCancellation(task));
    }
    if (cancellationTargets.length === 0) return skippedTasks.map(skippedGoalTaskCancellation);
    try {
      const cancellationInputs = cancellationTargets.map((task) => task.provider === 'legacy_auto' ? task.taskId : task);
      const results = await this.taskCancellation.cancelForGoal(ownerClientId, workspaceId, cancellationInputs);
      const byTask = new Map(results.map((entry) => [`${entry.provider ?? 'legacy_auto'}\0${entry.taskId}`, entry]));
      return trackedTasks.map((task) => task.cancelWithGoal
        ? byTask.get(`${task.provider}\0${task.taskId}`)
          ?? byTask.get(`legacy_auto\0${task.taskId}`)
          ?? failedGoalTaskCancellation(task.taskId, 'Task cancellation provider omitted a tracked task', task.provider)
        : skippedGoalTaskCancellation(task));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Goal task cancellation failed';
      return trackedTasks.map((task) => task.cancelWithGoal
        ? failedGoalTaskCancellation(task.taskId, message, task.provider)
        : skippedGoalTaskCancellation(task));
    }
  }

  private async ensureRuntimeSnapshotBestEffort(goalId: string): Promise<void> {
    if (this.runtimeEvents === undefined) return;
    try {
      await this.runtimeEvents.ensureGoalSnapshot(goalId);
    } catch {
      // Runtime projection is recoverable from durable Goal state/events and
      // must never turn an otherwise valid durable Goal mutation into failure.
    }
  }

  private async publishRuntimeEventsBestEffort(events: readonly GoalRuntimeEvent[]): Promise<void> {
    if (this.runtimeEvents === undefined) return;
    for (const event of events) {
      try {
        await this.runtimeEvents.publishGoalRuntimeEvent(event);
      } catch {
        // Keep event/projection delivery non-critical. Startup bootstrap and
        // later durable events reconcile the authoritative snapshot.
      }
    }
  }

  /**
   * #19 §13: a cancelled goal must not leave an approval a human could still
   * spend. Best-effort like every other cancellation consumer: the goal write is
   * already durable, and a store failure is reported as "nothing cancelled"
   * rather than turning the cancellation into an error.
   */
  private async cancelGoalApprovalsBestEffort(
    workspaceId: string,
    goalId: string,
    now: string,
  ): Promise<readonly string[]> {
    if (this.approvalCancellation === undefined) return [];
    try {
      return await this.approvalCancellation.cancelGoalApprovals({ workspaceId, goalId, now: Date.parse(now) });
    } catch {
      return [];
    }
  }

  private async cancelInFlightRequests(goalId: string): Promise<GoalRequestCancellationResult> {
    if (this.requestCancellation === undefined) {
      return { goalId, requested: 0, stopped: 0, remaining: 0, timedOut: false, requestIds: [] };
    }
    try {
      return await this.requestCancellation.cancelForGoal(goalId);
    } catch {
      return { goalId, requested: 0, stopped: 0, remaining: 0, timedOut: true, requestIds: [] };
    }
  }
}

function pendingScheduledTaskCleanupFrom(continuation: ScheduledContinuationRecord | null): PendingScheduledTaskCleanup | undefined {
  if (continuation?.nativeTaskId === undefined) return undefined;
  const state = continuation.status === 'cancel_required'
    ? 'required'
    : continuation.status === 'cancel_failed'
      ? 'failed'
      : continuation.status === 'cancel_uncertain'
        ? 'uncertain'
        : undefined;
  if (state === undefined) return undefined;
  return {
    continuationId: continuation.continuationId,
    nativeTaskId: continuation.nativeTaskId,
    expectedContinuationVersion: continuation.version,
    provider: 'chatgpt_scheduled_task',
    requiredEffect: 'non_runnable',
    state,
  };
}

function cancellationInstruction(continuation: ScheduledContinuationRecord | null): ScheduledTaskCancellationInstruction {
  if (continuation === null || continuation.status === 'superseded') {
    return { action: 'none', reason: 'no_live_task' };
  }
  if (
    (continuation.status === 'cancel_required' || continuation.status === 'cancel_failed')
    && continuation.nativeTaskId !== undefined
  ) {
    return {
      action: 'make_native_task_non_runnable',
      continuationId: continuation.continuationId,
      nativeTaskId: continuation.nativeTaskId,
      provider: 'chatgpt_scheduled_task',
      expectedContinuationVersion: continuation.version,
      receiptRequired: true,
      requiredEffect: 'non_runnable',
      reason: 'live_task_confirmed',
    };
  }
  if (continuation.status === 'cancelled') {
    return {
      action: 'none',
      continuationId: continuation.continuationId,
      ...(continuation.nativeTaskId === undefined ? {} : { nativeTaskId: continuation.nativeTaskId }),
      reason: 'already_cancelled',
    };
  }
  if (continuation.status === 'claimed' || continuation.status === 'terminal_noop') {
    return {
      action: 'none',
      continuationId: continuation.continuationId,
      ...(continuation.nativeTaskId === undefined ? {} : { nativeTaskId: continuation.nativeTaskId }),
      reason: 'already_fired',
    };
  }
  return {
    action: 'none',
    continuationId: continuation.continuationId,
    ...(continuation.nativeTaskId === undefined ? {} : { nativeTaskId: continuation.nativeTaskId }),
    reason: 'native_task_unverified',
  };
}

function toRunSnapshot(goal: GoalRecord): Omit<RunGoalResult, 'acquired' | 'leaseToken' | 'retryAfterSeconds'> {
  const snapshot = toSnapshot(goal);
  return {
    goalId: snapshot.goalId,
    ...(snapshot.executionId === undefined ? {} : { executionId: snapshot.executionId }),
    ...(snapshot.executionGeneration === undefined ? {} : { executionGeneration: snapshot.executionGeneration }),
    goalKey: snapshot.goalKey,
    status: snapshot.status,
    revision: snapshot.revision,
    currentPhase: snapshot.currentPhase,
    plan: snapshot.plan,
    completedSteps: snapshot.completedSteps,
    pendingSteps: snapshot.pendingSteps,
    nextAction: snapshot.nextAction,
    blockers: snapshot.blockers,
    activeTaskIds: snapshot.activeTaskIds,
    trackedTasks: snapshot.trackedTasks,
    ponytailMode: snapshot.ponytailMode,
    lastCheckpoint: snapshot.lastCheckpoint,
    leaseGeneration: snapshot.leaseGeneration,
    leaseActivitySeq: snapshot.leaseActivitySeq,
    ...(snapshot.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: snapshot.leaseExpiresAt }),
  };
}

function toSnapshot(goal: GoalRecord): GoalSnapshot {
  return {
    goalId: goal.id,
    ...(goal.executionId === undefined ? {} : { executionId: goal.executionId }),
    ...(goal.executionGeneration === undefined ? {} : { executionGeneration: goal.executionGeneration }),
    goalKey: goal.goalKey,
    workspaceId: goal.workspaceId,
    objective: goal.objective,
    status: goal.status,
    revision: goal.revision,
    currentPhase: goal.currentPhase,
    plan: goal.plan,
    completedSteps: goal.plan.steps.filter((step) => step.status === 'completed'),
    pendingSteps: goal.plan.steps.filter((step) => step.status !== 'completed'),
    nextAction: goal.nextAction || nextActionFromPlan(goal.plan),
    blockers: goal.blockers,
    activeTaskIds: goal.activeTaskIds,
    trackedTasks: goal.trackedTasks ?? legacyTrackedTasks(goal.activeTaskIds),
    ponytailMode: goal.ponytailMode ?? 'inherit',
    lastCheckpoint: goal.checkpoints.at(-1) ?? null,
    leaseGeneration: goal.leaseGeneration,
    leaseActivitySeq: goal.leaseActivitySeq,
    ...(goal.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: goal.leaseExpiresAt }),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    ...(goal.terminalSummary === undefined ? {} : { terminalSummary: goal.terminalSummary }),
    ...(goal.terminalEvidence === undefined ? {} : { terminalEvidence: goal.terminalEvidence }),
    ...(goal.terminalAt === undefined ? {} : { terminalAt: goal.terminalAt }),
  };
}

function normalizePlan(input: GoalPlanInput): GoalPlan {
  if (!Array.isArray(input.steps) || input.steps.length > MAX_STEPS) throw new Error('plan steps are invalid');
  const ids = new Set<string>();
  const steps = input.steps.map((step): GoalPlanStep => {
    const id = requiredBounded(step.id, 'step id', MAX_STEP_ID);
    if (ids.has(id)) throw new Error('plan step ids must be unique');
    ids.add(id);
    return { id, title: safeText(step.title, MAX_STEP_TITLE, 'step title'), status: 'pending' };
  });
  return { steps };
}

function normalizeStepUpdates(updates: readonly GoalStepUpdate[], plan: GoalPlan): readonly GoalStepUpdate[] {
  if (!Array.isArray(updates) || updates.length > MAX_STEPS) throw new Error('stepUpdates are invalid');
  const known = new Set(plan.steps.map((step) => step.id));
  const seen = new Set<string>();
  return updates.map((update) => {
    const stepId = requiredBounded(update.stepId, 'stepId', MAX_STEP_ID);
    if (!known.has(stepId)) throw new Error(`Unknown goal step: ${stepId}`);
    if (seen.has(stepId)) throw new Error(`Duplicate goal step update: ${stepId}`);
    seen.add(stepId);
    if (!isStepStatus(update.status)) throw new Error('Goal step status is invalid');
    return {
      stepId,
      status: update.status,
      ...(update.summary === undefined ? {} : { summary: safeText(update.summary, MAX_STEP_SUMMARY, 'step summary', true) }),
    };
  });
}

function applyStepUpdates(plan: GoalPlan, updates: readonly GoalStepUpdate[]): GoalPlan {
  const byId = new Map(updates.map((update) => [update.stepId, update]));
  return {
    steps: plan.steps.map((step) => {
      const update = byId.get(step.id);
      if (update === undefined) return step;
      return { ...step, status: update.status, ...(update.summary === undefined ? {} : { summary: update.summary }) };
    }),
  };
}

function normalizeEvidence(evidence: readonly GoalEvidence[]): readonly GoalEvidence[] {
  if (!Array.isArray(evidence) || evidence.length > MAX_EVIDENCE) throw new Error('evidence is invalid');
  return evidence.map((entry) => {
    if (entry.kind !== 'path' && entry.kind !== 'hash' && entry.kind !== 'task' && entry.kind !== 'note') throw new Error('evidence kind is invalid');
    return { kind: entry.kind, value: safeText(entry.value, MAX_EVIDENCE_VALUE, 'evidence value') };
  });
}

function normalizeTaskIds(values: readonly string[] | undefined): readonly string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > MAX_ACTIVE_TASKS) throw new Error('activeTaskIds are invalid');
  return [...new Set(values.map((value) => requiredBounded(value, 'task id', MAX_TASK_ID)))];
}

function requiresNativeCleanup(instruction: ScheduledTaskCancellationInstruction): boolean {
  return instruction.action === 'make_native_task_non_runnable' || instruction.reason === 'native_task_unverified';
}

function normalizeTrackedTasks(
  trackedTasks: readonly GoalTrackedTask[] | undefined,
  activeTaskIds: readonly string[] | undefined,
): readonly GoalTrackedTask[] {
  if (trackedTasks !== undefined && activeTaskIds !== undefined && activeTaskIds.length > 0) {
    throw new Error('Use trackedTasks or activeTaskIds, not both');
  }
  if (trackedTasks !== undefined) {
    if (!Array.isArray(trackedTasks) || trackedTasks.length > MAX_ACTIVE_TASKS) throw new Error('trackedTasks are invalid');
    const seen = new Set<string>();
    return trackedTasks.map((entry) => {
      if (!isRecord(entry) || typeof entry.taskId !== 'string') throw new Error('tracked task is invalid');
      const taskId = requiredBounded(entry.taskId, 'task id', MAX_TASK_ID);
      const provider = entry.provider;
      if (provider !== 'process' && provider !== 'codex' && provider !== 'shell' && provider !== 'agent_swarm') throw new Error('tracked task provider is invalid');
      if (entry.role !== 'blocking_job' && entry.role !== 'supporting_service') throw new Error('tracked task role is invalid');
      if (typeof entry.cancelWithGoal !== 'boolean') throw new Error('tracked task cancellation policy is invalid');
      const key = `${provider}\0${taskId}`;
      if (seen.has(key)) throw new Error('tracked task bindings must be unique');
      seen.add(key);
      return { taskId, provider, role: entry.role, cancelWithGoal: entry.cancelWithGoal };
    });
  }
  return normalizeTaskIds(activeTaskIds).map((taskId) => legacyTrackedTask(taskId));
}

function blockingTaskIds(tasks: readonly GoalTrackedTask[]): readonly string[] {
  return tasks.filter((task) => task.role === 'blocking_job').map((task) => task.taskId);
}

function legacyTrackedTask(taskId: string): GoalTrackedTask {
  return { taskId, provider: 'legacy_auto', role: 'blocking_job', cancelWithGoal: true };
}

function legacyTrackedTasks(taskIds: readonly string[]): readonly GoalTrackedTask[] {
  return taskIds.map((taskId) => legacyTrackedTask(taskId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStrings(values: readonly string[], maxItems: number, maxLength: number, label: string): readonly string[] {
  if (!Array.isArray(values) || values.length > maxItems) throw new Error(`${label} are invalid`);
  return values.map((value) => safeText(value, maxLength, label));
}

function normalizeGoalKey(value: string): string {
  const key = requiredBounded(value, 'goalKey', MAX_GOAL_KEY);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(key)) throw new Error('goalKey must be a stable ASCII key');
  return key;
}

function normalizeLeaseSeconds(value: number | undefined): number {
  if (value === undefined) return DEFAULT_GOAL_LEASE_SECONDS;
  if (!Number.isInteger(value) || value < MIN_GOAL_LEASE_SECONDS || value > MAX_GOAL_LEASE_SECONDS) throw new Error('leaseSeconds is out of range');
  return value;
}

function normalizeGoalPonytailModeOverride(value: unknown): GoalPonytailModeOverride {
  if (value === 'inherit' || value === 'off' || value === 'lite' || value === 'full' || value === 'ultra') return value;
  throw new Error('ponytailMode is invalid');
}

function nextActionFromPlan(plan: GoalPlan): string {
  const next = plan.steps.find((step) => step.status !== 'completed');
  return next === undefined ? '' : `Continue step ${next.id}: ${next.title}`;
}

function safeText(value: string, maxLength: number, label: string, allowEmpty = false): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text`);
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) throw new Error(`${label} is required`);
  if (trimmed.length > maxLength) throw new Error(`${label} exceeds the allowed length`);
  return redactSensitiveText(trimmed);
}

function requiredBounded(value: string, label: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) throw new Error(`${label} is invalid`);
  return trimmed;
}

function stableOwnerSessionId(actor: FileActor): string {
  return requiredBounded(actor.sessionId?.trim() || actor.clientId, 'session identity', 128);
}

function stableOwnerClientId(actor: FileActor): string {
  return requiredBounded(actor.clientId, 'client identity', MAX_OWNER_CLIENT_ID);
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/(\bauthorization\s*:\s*bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(token|secret|password|api[_-]?key|private[_-]?key|credential)\s*[:=]\s*[^\s]+/gi, '$1=[REDACTED]');
}

function goalRuntimeEventId(goalId: string, type: GoalRuntimeEvent['type'], discriminator: string): string {
  const digest = createHash('sha256')
    .update([goalId, type, discriminator].join('\0'))
    .digest('hex');
  return `goal-runtime-${digest}`;
}

function createLeaseToken(): string { return randomBytes(32).toString('base64url'); }
function hashLeaseToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function isStepStatus(value: unknown): value is GoalStepStatus { return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'blocked'; }
