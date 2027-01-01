import { z } from 'zod';
import {
  DEFAULT_GOAL_LEASE_SECONDS,
  MAX_GOAL_LEASE_SECONDS,
  MIN_GOAL_LEASE_SECONDS,
  goalWorktreeRemovalBlocked,
  goalWorktreeRemovalBlockers,
  type GoalSnapshot,
  type GoalCanonicalAdmissionOutcome,
  type ListGoalsResult,
} from '@unified-mpc/application';
import { ok } from '@unified-mpc/domain';
import { defineTool, missingService, traceIdForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';

const goalKey = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const goalId = z.string().min(1).max(128);
const leaseToken = z.string().min(1).max(256);
const ponytailMode = z.enum(['off', 'lite', 'full', 'ultra']);
const ponytailModeOverride = z.enum(['inherit', 'off', 'lite', 'full', 'ultra']);
const stepStatus = z.enum(['pending', 'in_progress', 'completed', 'blocked']);
const evidence = z.object({
  kind: z.enum(['path', 'hash', 'task', 'note']),
  value: z.string().min(1).max(1024),
}).strict();
const plan = z.object({
  steps: z.array(z.object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(512),
  }).strict()).max(100),
}).strict();
const stepUpdate = z.object({
  stepId: z.string().min(1).max(128),
  status: stepStatus,
  summary: z.string().max(1024).optional(),
}).strict();
const trackedTask = z.object({
  taskId: z.string().min(1).max(256),
  provider: z.enum(['process', 'codex', 'shell', 'agent_swarm']),
  role: z.enum(['blocking_job', 'supporting_service']),
  cancelWithGoal: z.boolean(),
}).strict();

const runGoalSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  goalKey,
  objective: z.string().min(1).max(4096).optional(),
  plan: plan.optional(),
  ponytailMode: ponytailMode.optional(),
  leaseSeconds: z.number().int().min(MIN_GOAL_LEASE_SECONDS).max(MAX_GOAL_LEASE_SECONDS).default(DEFAULT_GOAL_LEASE_SECONDS),
  scheduledContinuation: z.enum(['auto', 'off']).default('auto'),
}).strict();

const stagedRecoverySchema = z.object({
  expectedAdmissionGeneration: z.number().int().min(1),
  expectedWorkspaceHead: z.string().regex(/^[0-9a-f]{40,64}$/i),
  expectedStagedPaths: z.array(z.string().min(1).max(4096)).min(1).max(100),
  expectedStagedDiffSha256: z.string().regex(/^[0-9a-f]{64}$/i),
}).strict();

const unstagedRecoverySchema = z.object({
  expectedAdmissionGeneration: z.number().int().min(1),
  expectedWorkspaceHead: z.string().regex(/^[0-9a-f]{40,64}$/i),
  expectedUnstagedPaths: z.array(z.string().min(1).max(4096)).min(1).max(100),
  expectedUnstagedDiffSha256: z.string().regex(/^[0-9a-f]{64}$/i),
}).strict();

const retryGoalAdmissionSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  goalId,
  leaseToken,
  leaseGeneration: z.number().int().min(1),
  stagedRecovery: stagedRecoverySchema.optional(),
  unstagedRecovery: unstagedRecoverySchema.optional(),
}).strict().refine((value) => value.stagedRecovery === undefined || value.unstagedRecovery === undefined, {
  message: 'Use stagedRecovery or unstagedRecovery, not both',
});

const rebaseGoalWorkspaceSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  goalId,
  leaseToken,
  leaseGeneration: z.number().int().min(1),
  expectedAdmissionGeneration: z.number().int().min(1),
}).strict();

const getGoalSchema = z.union([
  z.object({ goalId }).strict(),
  z.object({ workspaceId: z.string().min(1).max(128), goalKey }).strict(),
]);

const checkpointGoalSchema = z.object({
  goalId,
  leaseToken,
  expectedRevision: z.number().int().min(0),
  currentPhase: z.string().min(1).max(256),
  summary: z.string().min(1).max(2048),
  stepUpdates: z.array(stepUpdate).max(100),
  nextAction: z.string().max(1024),
  blockers: z.array(z.string().min(1).max(512)).max(20),
  evidence: z.array(evidence).max(20),
  activeTaskIds: z.array(z.string().min(1).max(256)).max(50).optional(),
  trackedTasks: z.array(trackedTask).max(50).optional(),
  structuralGenerationPins: z.array(z.object({
    repositoryId: z.string().min(1).max(256),
    generationId: z.string().min(1).max(256),
  }).strict()).max(50).optional(),
  ponytailMode: ponytailModeOverride.optional(),
  releaseLease: z.boolean().optional(),
}).strict().refine((value) => value.activeTaskIds !== undefined || value.trackedTasks !== undefined, {
  message: 'activeTaskIds or trackedTasks is required',
}).refine((value) => value.activeTaskIds === undefined || value.trackedTasks === undefined || value.activeTaskIds.length === 0, {
  message: 'Use trackedTasks or activeTaskIds, not both',
});

const finishGoalSchema = z.object({
  goalId,
  leaseToken,
  expectedRevision: z.number().int().min(0),
  status: z.enum(['completed', 'failed', 'blocked']),
  summary: z.string().min(1).max(2048),
  evidence: z.array(evidence).max(20),
}).strict();

const cancelGoalSchema = z.object({
  goalId,
  expectedRevision: z.number().int().min(0),
  summary: z.string().min(1).max(2048),
  evidence: z.array(evidence).max(20),
}).strict();

const reconcileGoalsSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  goalIds: z.array(goalId).min(1).max(20),
  reason: z.enum(['abandoned', 'superseded']),
  summary: z.string().min(1).max(2048),
  apply: z.boolean().default(false),
  supersededByGoalId: goalId.optional(),
}).strict().refine((value) => value.reason !== 'superseded' || value.supersededByGoalId !== undefined, {
  message: 'supersededByGoalId is required when reason=superseded',
});

const listGoalsSchema = z.object({
  workspaceId: z.string().min(1).max(128).optional(),
  status: z.enum(['active', 'completed', 'failed', 'blocked', 'cancelled']).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  detail: z.enum(['summary', 'full']).default('summary'),
}).strict();

const reconcileGoalWorktreesSchema = z.object({
  workspaceId: z.string().min(1).max(128).optional(),
}).strict();

export const GOAL_TOOL_NAMES = ['run_goal', 'get_goal', 'checkpoint_goal', 'finish_goal', 'cancel_goal', 'reconcile_goals', 'reconcile_goal_worktrees', 'list_goals'] as const;

export function goalTools(context: McpToolContext): McpToolDefinition[] {
  return [
    defineTool({
      name: 'run_goal',
      description: 'Immediate-return durable goal create/resume and lease acquisition. Invoke run_goal before the first mutation of any non-trivial multi-step change. For an active rolling goal whose prior worker died, stale-lease recovery still requires trustworthy runtime liveness and rotates the lease generation. Unfinished goals default to scheduledContinuation=auto: the client must load/follow the bundled unified-mpc-scheduled-continuation skill and maintain exactly one Native ChatGPT hourly recurring watchdog with cloud execution requested. New v4.53 goals reuse the same native task ID across ordinary hourly wakes; checkpoints and collisions never imply per-wake successor creation or recurrence retiming. Historical v4.52 occurrence=once rows are migrated compatibly and must not overlap a new recurring watchdog. Continue useful work without waiting for the user to type continue/ทำต่อ. The leased worker is work-conserving: a milestone checkpoint is not a turn boundary, a transient tool/task-observation failure is not a handoff signal, and a safely reacquirable lease expiry should be recovered with the same goalKey so useful work continues in the same host turn. A truthful native create failure or Resource not found is scheduler transport degradation only: keep the durable goal active and continue the current leased worker rather than terminalizing the work, and never substitute another scheduler. Stop scheduling only when the goal is terminal or scheduling is explicitly disabled. Native ChatGPT task operations remain host-owned through the Scheduled Task surface exposed to the chat; this tool never claims that a task was created and never substitutes browser/DOM automation, Windows Task Scheduler, cron, or shell timers.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: runGoalSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        const goals = context.services.goals;
        if (goals === undefined) return missingService();
        let runWorkspaceId = input.workspaceId;
        let canonicalAdmission: GoalCanonicalAdmissionOutcome | undefined;
        const goalRunWorkspace = context.services.goalRunWorkspace;
        const traceId = traceIdForContext(executionContext);
        if (goalRunWorkspace !== undefined) {
          const resolved = await goalRunWorkspace.resolveRunWorkspace(context.actor, {
            workspaceId: input.workspaceId,
            goalKey: input.goalKey,
            ...(traceId === undefined ? {} : { traceId }),
          });
          if (!resolved.ok) return resolved;
          runWorkspaceId = resolved.value.workspaceId;
          canonicalAdmission = resolved.value.canonicalAdmission;
        }
        const result = await goals.runGoal(context.actor, {
          workspaceId: runWorkspaceId,
          goalKey: input.goalKey,
          leaseSeconds: input.leaseSeconds,
          ...(input.objective === undefined ? {} : { objective: input.objective }),
          ...(input.plan === undefined ? {} : { plan: input.plan }),
          ...(input.ponytailMode === undefined ? {} : { ponytailMode: input.ponytailMode }),
        });
        if (!result.ok) return result;
        let admissionGeneration: number | undefined;
        if (result.value.acquired && goalRunWorkspace !== undefined) {
          if (result.value.leaseExpiresAt === undefined) {
            return ok({ ...result.value, outcome: 'admission_required' as const, workspaceId: runWorkspaceId,
              admissionRequired: true, admissionError: { code: 'CONFLICT', message: 'Acquired durable goal omitted lease expiry' },
              ...(canonicalAdmission === undefined ? {} : { canonicalAdmission }),
              nextRequiredAction: 'retry_goal_workspace_admission_with_current_lease' as const });
          }
          const admitted = await goalRunWorkspace.admitRunWorkspace(context.actor, {
            workspaceId: runWorkspaceId,
            goalId: result.value.goalId,
            leaseGeneration: result.value.leaseGeneration,
            leaseExpiresAt: result.value.leaseExpiresAt,
            ...(traceId === undefined ? {} : { traceId }),
          });
          if (!admitted.ok) {
            // Acquisition already rotated the durable lease. Never erase its token
            // behind an admission error: the caller must be able to recover safely
            // without stealing the lease or starting a second Goal Workspace.
            return ok({
              ...result.value,
              outcome: 'admission_required' as const,
              workspaceId: runWorkspaceId,
              admissionRequired: true as const,
              admissionError: {
                code: admitted.error.code,
                message: admitted.error.message,
              },
              ...(canonicalAdmission === undefined ? {} : { canonicalAdmission }),
              nextRequiredAction: 'retry_goal_workspace_admission_with_current_lease' as const,
            });
          }
          admissionGeneration = admitted.value.admissionGeneration;
        }
        const active = result.value.status === 'active';
        const scheduledContinuation = input.scheduledContinuation ?? 'auto';
        const auto = scheduledContinuation === 'auto';
        const latestContinuation = active && auto && context.services.scheduledContinuations !== undefined
          ? await context.services.scheduledContinuations.getScheduledContinuation(context.actor, { goalId: result.value.goalId, latest: true })
          : undefined;
        const successor = latestContinuation?.ok ? latestContinuation.value : undefined;
        const successorConfirmed = successor?.status === 'scheduled'
          && successor.nativeTaskId !== undefined
          && (successor.confirmedRunsOn === 'cloud' || successor.confirmedRunsOn === 'unverified');
        const successorHostState = successorConfirmed
          ? successor?.confirmedRunsOn === 'cloud' ? 'confirmed_cloud' : 'confirmed_execution_unverified'
          : successor?.status === 'prepared'
            ? 'prepared_unconfirmed'
            : successor?.status === 'create_uncertain'
              ? 'confirmation_uncertain'
              : successor?.status === 'create_failed'
                ? 'create_failed_no_native_task'
                : successor === undefined
                  ? 'none'
                  : 'not_confirmed';
        return ok({
          ...result.value,
          workspaceId: runWorkspaceId,
          ...(canonicalAdmission === undefined ? {} : { canonicalAdmission }),
          ...(admissionGeneration === undefined ? {} : { admissionGeneration }),
          ...(!result.value.acquired && result.value.retryAfterSeconds !== undefined && result.value.retryAfterSeconds <= 60
            ? {
                leaseGuidance: `Previous worker appears inactive. The bounded stale-recovery grace expires in ${result.value.retryAfterSeconds}s. Wait ${result.value.retryAfterSeconds}s and call run_goal again to take over the lease; do not yield or treat as occupied.`,
              }
            : {}),
          continuationDirective: {
            mode: scheduledContinuation,
            skillId: 'workspace-agents-skills/unified-mpc-scheduled-continuation',
            nativeTaskHostRequired: true,
            userMustPromptAgain: false,
            successorHostState,
            successorHandoffReady: successorConfirmed,
            nextRequiredAction: !active
              ? 'terminal_noop'
              : !auto
                ? 'continue_current_run_without_successor'
                : !result.value.acquired
                  ? (result.value.retryAfterSeconds !== undefined && result.value.retryAfterSeconds <= 60
                    ? 'retry_run_goal_after_stale_grace_window'
                    : 'do_not_mutate_retry_or_use_existing_successor')
                  : result.value.lastCheckpoint === null
                    ? 'checkpoint_then_ensure_one_cloud_successor'
                    : successorConfirmed
                      ? successor?.confirmedRunsOn === 'cloud'
                        ? 'continue_with_confirmed_cloud_successor'
                        : 'continue_with_confirmed_native_successor_execution_unverified'
                      : successor?.status === 'prepared'
                        ? 'continue_current_run_and_create_native_receipt_before_yield'
                        : successor?.status === 'create_uncertain'
                          ? 'continue_current_run_and_reconcile_native_receipt_before_yield'
                          : successor?.status === 'create_failed'
                            ? 'continue_current_run_scheduler_degraded_goal_stays_active'
                            : 'continue_current_run_and_prepare_cloud_successor_before_yield',
            stopOnlyWhen: 'goal_terminal_or_scheduling_explicitly_disabled',
          },
        });
      },
    }),
    defineTool({
      name: 'retry_goal_workspace_admission',
      description: 'Recover the current Goal Workspace admission after an acquired run_goal or scheduled claim returned admission_required. Requires the exact still-valid owner lease token and generation; stale and cross-session proofs are rejected. Optional stagedRecovery or unstagedRecovery adopts only an exact bounded owner delta when HEAD, exact paths, diff hash, repository identity, and prior admission generation match. Does not create a goal, rotate a lease, or bypass the writer admission gate.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: retryGoalAdmissionSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        const workspace = context.services.goalRunWorkspace;
        if (workspace === undefined) return missingService();
        const traceId = traceIdForContext(executionContext);
        const recovered = await workspace.recoverRunWorkspace(context.actor, {
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          leaseToken: input.leaseToken,
          leaseGeneration: input.leaseGeneration,
          ...(traceId === undefined ? {} : { traceId }),
          ...(input.stagedRecovery === undefined ? {} : { stagedRecovery: input.stagedRecovery }),
          ...(input.unstagedRecovery === undefined ? {} : { unstagedRecovery: input.unstagedRecovery }),
        });
        if (!recovered.ok) {
          if (recovered.error.code === 'PERMISSION_DENIED') return recovered;
          return ok({
            outcome: 'admission_required' as const,
            admissionRequired: true,
            workspaceId: input.workspaceId,
            goalId: input.goalId,
            leaseToken: input.leaseToken,
            leaseGeneration: input.leaseGeneration,
            admissionError: { code: recovered.error.code, message: recovered.error.message },
            nextRequiredAction: 'retry_goal_workspace_admission_with_current_lease' as const,
          });
        }
        return ok({
          outcome: 'admitted' as const,
          admissionRequired: false,
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          leaseGeneration: input.leaseGeneration,
          admissionGeneration: recovered.value.admissionGeneration,
        });
      },
    }),
    defineTool({
      name: 'rebase_goal_workspace',
      description: 'Explicitly remediate a BASE_STALE Goal Workspace admission by rebasing its private Goal branch onto the advanced base. Requires the exact still-valid owner lease token and generation plus the admission generation the caller observed before the base moved. The runtime rebinds the admission receipt to the latest durable goal checkpoint at the exact observed HEAD, then lets the Goal Workspace service decide. Dirty worktrees, published branches, pinned bases, missing or stale checkpoints, a moved writer lease, rewritten base history, a moved remote Goal branch, and every conflict return outcome=recovery_required with the exact reason and move no history. A completed rebase invalidates the prior admission and best-effort re-pins the canonical base; a skipped re-pin never downgrades the rebase. Use checkpoint_goal first when no durable checkpoint exists. This tool does not rotate the lease, create a goal, merge, or mutate source files directly.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: rebaseGoalWorkspaceSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        const workspace = context.services.goalRunWorkspace;
        if (workspace === undefined) return missingService();
        const traceId = traceIdForContext(executionContext);
        const rebased = await workspace.rebaseRunWorkspace(context.actor, {
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          leaseToken: input.leaseToken,
          leaseGeneration: input.leaseGeneration,
          expectedAdmissionGeneration: input.expectedAdmissionGeneration,
          ...(traceId === undefined ? {} : { traceId }),
        });
        if (!rebased.ok) return rebased;
        return ok({
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          outcome: rebased.value.status === 'REBASED' ? 'rebased' as const : 'recovery_required' as const,
          ...rebased.value,
        });
      },
    }),
    defineTool({
      name: 'get_goal',
      description: 'Read the latest durable goal snapshot without changing state or returning a lease token.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: getGoalSchema,
      handler: async (input) => context.services.goals?.getGoal(context.actor, input) ?? missingService(),
    }),
    defineTool({
      name: 'checkpoint_goal',
      description: 'Atomically checkpoint durable goal progress using the current lease and expected revision. Use trackedTasks for goal-relative blocking_job/supporting_service roles and explicit provider routing; activeTaskIds remains a legacy compatibility form. Supporting services do not block continuation liveness and are cancelled only when cancelWithGoal=true. A checkpoint records durable progress only; it is not a turn boundary or permission to yield, and it does not create a new Scheduled Task. After an ordinary checkpoint keep useful work moving on the current lease. A transient task/status/log/result observation failure must be retried or re-resolved in the same turn, and a tracked blocking job that becomes terminal must have its terminal result inspected before handoff. Before yielding an active automatic-continuation goal, ensure exactly one confirmed Native ChatGPT hourly recurring watchdog exists with cloud execution requested. Reuse the same nativeTaskId across checkpoints and ordinary hourly wakes; never create a per-wake successor and never retime the recurring cadence merely because a checkpoint changed. Historical v4.52 one-time rows keep their compatibility behavior until they become historical, and one-time plus recurring watchdogs must never overlap for the same goal. A real native task ID is required for confirmed coverage, while execution mode may remain unverified when the host does not expose it. At the actual turn boundary, after confirmed watchdog coverage and the final durable state are recorded, use one final checkpoint with releaseLease=true and then perform no further mutation. Never wait for the user to type continue/ทำต่อ.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: checkpointGoalSchema,
      handler: async (input) => context.services.goals?.checkpointGoal(context.actor, {
        goalId: input.goalId,
        leaseToken: input.leaseToken,
        expectedRevision: input.expectedRevision,
        currentPhase: input.currentPhase,
        summary: input.summary,
        stepUpdates: input.stepUpdates.map((update) => ({
          stepId: update.stepId,
          status: update.status,
          ...(update.summary === undefined ? {} : { summary: update.summary }),
        })),
        nextAction: input.nextAction,
        blockers: input.blockers,
        evidence: input.evidence,
        ...(input.activeTaskIds === undefined ? {} : { activeTaskIds: input.activeTaskIds }),
        ...(input.trackedTasks === undefined ? {} : { trackedTasks: input.trackedTasks }),
        ...(input.ponytailMode === undefined ? {} : { ponytailMode: input.ponytailMode }),
        ...(input.structuralGenerationPins === undefined ? {} : { structuralGenerationPins: input.structuralGenerationPins }),
        ...(input.releaseLease === undefined ? {} : { releaseLease: input.releaseLease }),
      }) ?? missingService(),
    }),
    defineTool({
      name: 'finish_goal',
      description: 'Finish the local durable goal using lease/revision compare-and-swap. It must be called before any completion report, even when scheduling was disabled or the user requested no watchdog. status=completed is rejected while durable plan work, blockers, or blocking tasks remain. It is also rejected while a goal-owned worktree reports uncommitted, conflicted, or unverifiable work (dirty, unmerged_changes, probe_failed); integrate or clean that worktree first. Preferred v4.54 completion cleans any live Native ChatGPT watchdog first: call cancel_scheduled_continuation while the goal is still active, make the exact task non-runnable using host delete or confirmed disable, record truthful cleanup evidence, then call finish_goal once. Explicit user-attested manual deletion is a separate evidence class and must never be represented as host-native proof. Defensive compatibility remains: if finish_goal returns status=active with completionState=pending_native_cleanup, recover the exact cleanup locator from get_goal/get_scheduled_continuation, perform cleanup only, record evidence, and call finish_goal again without resuming workspace work. A recurring hourly run never consumes the task and outcome=consumed is not cleanup proof. Report completion only after completionState=completed and get_goal is terminal with no pending scheduled-task cleanup.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: finishGoalSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        const traceId = traceIdForContext(executionContext);
        return context.services.goals?.finishGoal(context.actor, {
          ...input,
          ...(traceId === undefined ? {} : { traceId }),
        }) ?? missingService();
      },
    }),
    defineTool({
      name: 'cancel_goal',
      description: 'Cancel a durable goal independently of any scheduled watchdog. It records the goal as cancelled, aborts in-flight fenced MCP requests for that goal, revokes every unspent approval the goal registered (cancelledApprovalIds), and attempts to stop only tracked tasks whose cancelWithGoal policy is true; shared supporting services remain running by default and are reported as taskCancellations status=skipped. An explicitly bound provider that is unavailable or cannot verify termination is reported as failed, so allTasksStopped remains false until the unresolved task is inspected. Inspect requestCancellation, taskCancellations, cancelledApprovalIds, and allRequestsStopped/allTasksStopped for unresolved work. If scheduledTaskCancellation requests make_native_task_non_runnable, use cancel_scheduled_continuation separately, resolve the actual native ChatGPT cleanup operation exposed by the host, and record exact proof that the pending task is non-runnable.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: cancelGoalSchema,
      handler: async (input) => context.services.goals?.cancelGoal(context.actor, input) ?? missingService(),
    }),
    defineTool({
      name: 'reconcile_goals',
      description: 'Preview or apply exact durable-goal reconciliation after runtime liveness checks.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: reconcileGoalsSchema,
      handler: async (input) => context.services.goals?.reconcileGoals(context.actor, {
        workspaceId: input.workspaceId,
        goalIds: input.goalIds,
        reason: input.reason,
        summary: input.summary,
        apply: input.apply,
        ...(input.supersededByGoalId === undefined ? {} : { supersededByGoalId: input.supersededByGoalId }),
      }) ?? missingService(),
    }),
    defineTool({
      name: 'reconcile_goal_worktrees',
      description: 'Read-only lifecycle inspection of Unified-owned goal worktrees. Classifies every ledger entry for the caller as safe_to_clean or keep and reports the exact blocker codes (externally_owned, active_lease, path_missing, dirty, unmerged_changes, unintegrated_head, probe_failed) with probe details, plus removalBlocked using the same policy the destructive removal applies (dirty, unmerged_changes, probe_failed, active_lease, externally_owned; path_missing and unintegrated_head stay removable). Needs no confirmation because it never deletes, archives or rewrites a worktree; removal stays a separate confirmed operation, and an unprovable entry is always kept.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: reconcileGoalWorktreesSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        const goalWorktrees = context.services.goalWorktrees;
        if (goalWorktrees === undefined) return missingService();
        const traceId = traceIdForContext(executionContext);
        const classified = await goalWorktrees.classify({
          actor: {
            clientId: context.actor.clientId,
            ...(context.actor.sessionId === undefined ? {} : { sessionId: context.actor.sessionId }),
          },
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(traceId === undefined ? {} : { traceId }),
        });
        if (!classified.ok) return classified;
        return ok({
          ...classified.value,
          entries: classified.value.entries.map((entry) => ({
            ...entry,
            removalBlocked: goalWorktreeRemovalBlocked(entry.blockers),
            removalBlockers: goalWorktreeRemovalBlockers(entry.blockers),
          })),
          removalBlockedCount: classified.value.entries.filter((entry) => goalWorktreeRemovalBlocked(entry.blockers)).length,
        });
      },
    }),
    defineTool({
      name: 'list_goals',
      description: 'List a bounded set of durable goals owned by the current stable MCP client, optionally filtered by workspace/status. Returns a summary row per goal by default (status, phase, objective preview, step counts, lease and checkpoint time); plan steps, completed/pending step text, the last checkpoint and terminal evidence are omitted because a full snapshot per goal makes this listing unusable on a host with many goals. Call get_goal with a goalId for the full record, or pass detail=full to get the unprojected { goals } snapshots without this summary envelope.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: listGoalsSchema,
      handler: async (input) => {
        const goals = context.services.goals;
        if (goals === undefined) return missingService();
        const listed = await goals.listGoals(context.actor, {
          limit: input.limit,
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(input.status === undefined ? {} : { status: input.status }),
        });
        if (!listed.ok || input.detail === 'full') return listed;
        return ok(summarizeGoalList(listed.value));
      },
    }),
  ];
}

/**
 * A goal snapshot is the right shape for `get_goal`, not for a listing: every
 * row carries its plan steps, the same steps again as completed/pending text,
 * the last checkpoint and terminal evidence. On this host 34 owned goals made a
 * default `list_goals` call 117 KB (~29k tokens) of history, so the listing was
 * paid for on every scheduled-continuation wake. Summary rows keep the
 * decision-grade facts and report truncation explicitly; `detail=full` and
 * `get_goal` remain the way to read a whole record.
 */
const GOAL_LIST_OMITTED_FIELDS = ['plan', 'completedSteps', 'pendingSteps', 'lastCheckpoint', 'terminalEvidence'] as const;
const GOAL_LIST_PREVIEW_CHARS = 192;
const GOAL_LIST_BLOCKER_LIMIT = 5;
const GOAL_LIST_TASK_LIMIT = 5;

function previewText(text: string): { value: string; truncated: boolean } {
  return text.length <= GOAL_LIST_PREVIEW_CHARS
    ? { value: text, truncated: false }
    : { value: `${text.slice(0, GOAL_LIST_PREVIEW_CHARS)}…`, truncated: true };
}

function summarizeGoalList(result: ListGoalsResult): Record<string, unknown> {
  return {
    goalCount: result.goals.length,
    detail: 'summary',
    omittedFields: GOAL_LIST_OMITTED_FIELDS,
    hint: 'call get_goal with goalId for the full plan, step text, checkpoint and terminal evidence, or list_goals with detail=full for whole snapshots',
    goals: result.goals.map(summarizeGoal),
  };
}

function summarizeGoal(goal: GoalSnapshot): Record<string, unknown> {
  const objective = previewText(goal.objective);
  const nextAction = previewText(goal.nextAction);
  const terminalSummary = goal.terminalSummary === undefined ? undefined : previewText(goal.terminalSummary);
  const keptBlockers = goal.blockers.slice(0, GOAL_LIST_BLOCKER_LIMIT);
  const blockers = keptBlockers.map((blocker) => previewText(blocker).value);
  // A dropped blocker and a clipped blocker are both truncation: report either.
  const blockersTruncated = goal.blockers.length > GOAL_LIST_BLOCKER_LIMIT
    || keptBlockers.some((blocker) => blocker.length > GOAL_LIST_PREVIEW_CHARS);
  const keptTasks = goal.trackedTasks.slice(0, GOAL_LIST_TASK_LIMIT);
  const keptTaskIds = goal.activeTaskIds.slice(0, GOAL_LIST_TASK_LIMIT);
  return {
    goalId: goal.goalId,
    goalKey: goal.goalKey,
    workspaceId: goal.workspaceId,
    ...(goal.executionId === undefined ? {} : { executionId: goal.executionId }),
    ...(goal.executionGeneration === undefined ? {} : { executionGeneration: goal.executionGeneration }),
    status: goal.status,
    revision: goal.revision,
    currentPhase: goal.currentPhase,
    ponytailMode: goal.ponytailMode,
    objective: objective.value,
    objectiveTruncated: objective.truncated,
    nextAction: nextAction.value,
    nextActionTruncated: nextAction.truncated,
    blockers,
    blockerCount: goal.blockers.length,
    blockersTruncated,
    activeTaskIds: keptTaskIds,
    activeTaskIdCount: goal.activeTaskIds.length,
    activeTaskIdsTruncated: goal.activeTaskIds.length > keptTaskIds.length,
    trackedTasks: keptTasks,
    trackedTaskCount: goal.trackedTasks.length,
    trackedTasksTruncated: goal.trackedTasks.length > keptTasks.length,
    planStepCount: goal.plan.steps.length,
    completedStepCount: goal.completedSteps.length,
    pendingStepCount: goal.pendingSteps.length,
    lastCheckpointAt: goal.lastCheckpoint?.createdAt ?? null,
    leaseGeneration: goal.leaseGeneration,
    leaseActivitySeq: goal.leaseActivitySeq,
    ...(goal.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: goal.leaseExpiresAt }),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    ...(goal.terminalAt === undefined ? {} : { terminalAt: goal.terminalAt }),
    ...(terminalSummary === undefined ? {} : { terminalSummary: terminalSummary.value, terminalSummaryTruncated: terminalSummary.truncated }),
    ...(goal.pendingScheduledTaskCleanup === undefined ? {} : { pendingScheduledTaskCleanup: goal.pendingScheduledTaskCleanup }),
  };
}
