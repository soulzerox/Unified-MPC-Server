import { createHash } from 'node:crypto';
import {
  isValidApprovalRequestRecord,
  type ApprovalRequestStorePort,
  type ExecutionScopedRuntimeEvent,
  type GoalRuntimeProjection,
} from '@unified-mpc/domain';
import type { ApprovalLifecycleEvent, ApprovalLifecycleEventSink } from './approval-request-service.js';
import type { GoalRuntimeEventPublisher } from './goal-runtime-control-plane-service.js';

export interface ApprovalRuntimeEventSinkOptions {
  readonly publisher: Required<Pick<GoalRuntimeEventPublisher, 'publishGoalRuntimeEventWhen'>>;
  readonly approvals: Pick<ApprovalRequestStorePort, 'getById'>
    & Required<Pick<ApprovalRequestStorePort, 'hasPendingApprovalForGoal'>>;
}

type ApprovalRuntimeResolutionType = 'approval_required' | 'approval_resolved';

const RESOLVING_EVENT_TYPES: ReadonlySet<ApprovalLifecycleEvent['type']> = new Set([
  'approved',
  'denied',
  'expired',
  'cancelled',
]);

/**
 * Projects #19 approval lifecycle transitions onto Goal runtime truth: a new
 * pending request enters `waiting_approval` via `approval_required`, and the
 * last live pending request for that goal resolving leaves it via
 * `approval_resolved`. The pending check and durable append run under the
 * publisher's per-Goal lock plus the event store's approval fence, so another
 * process over the same database cannot slip a pending sibling between the
 * check and the append or emit a duplicate batch resolution. Best-effort:
 * every failure (publisher rejection, store error, missing active execution)
 * skips the event and never changes the approval outcome.
 */
export function createApprovalRuntimeEventSink(options: ApprovalRuntimeEventSinkOptions): ApprovalLifecycleEventSink {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('approval runtime event sink requires options');
  }
  const { publisher, approvals } = options;
  if (publisher === null || typeof publisher !== 'object'
    || typeof publisher.publishGoalRuntimeEventWhen !== 'function') {
    throw new TypeError('approval runtime event sink requires a goal runtime event publisher');
  }
  if (approvals === null || typeof approvals !== 'object'
    || typeof approvals.getById !== 'function'
    || typeof approvals.hasPendingApprovalForGoal !== 'function') {
    throw new TypeError('approval runtime event sink requires an approval request store');
  }
  return {
    async record(event: ApprovalLifecycleEvent): Promise<void> {
      try {
        const goalId = event.goalId;
        if (goalId === undefined) return;
        if (event.type !== 'requested' && !RESOLVING_EVENT_TYPES.has(event.type)) return;
        await publisher.publishGoalRuntimeEventWhen(goalId, async (snapshot) => {
          const projection = snapshot.projection;
          if (!matchesSnapshot(projection, event, goalId)) return undefined;
          if (event.type === 'requested') {
            return approvalRuntimeEvent(projection, event, goalId, 'approval_required');
          }
          if (event.type === 'cancelled' && !(await cancelledWhilePending(approvals, event, goalId))) {
            return undefined;
          }
          // Multiple approvals for one Goal can resolve in one batch sweep
          // (`expirePendingApprovals` / `cancelGoalApprovals`) after every row
          // is already terminal. Only the first resolution sees the durable
          // projection in waiting_approval; followers are no-ops instead of
          // duplicate approval_resolved events.
          if (projection.runtimeState !== 'waiting_approval') return undefined;
          if (await hasOtherPendingGoalApproval(approvals, event, goalId)) return undefined;
          return approvalRuntimeEvent(projection, event, goalId, 'approval_resolved');
        }, {
          approvalFence: { approvalId: event.approvalId, at: event.at },
        });
      } catch {
        // Runtime projection is best-effort; a failed emit never alters the lifecycle outcome.
      }
    },
  };
}

/**
 * Fans one lifecycle event out to every sink, isolating failures: a throwing
 * sink is skipped and the remaining sinks still record the event.
 */
export function combineApprovalLifecycleEventSinks(
  sinks: readonly ApprovalLifecycleEventSink[],
): ApprovalLifecycleEventSink {
  const list = [...sinks];
  return {
    async record(event: ApprovalLifecycleEvent): Promise<void> {
      for (const sink of list) {
        try {
          await sink.record(event);
        } catch {
          // Isolated: one sink failure must not suppress the others.
        }
      }
    },
  };
}

/**
 * A cancellation of an already-decided (approved) request preserves its
 * earlier `decidedAt`, so only a cancellation whose `decidedAt` matches the
 * cancellation instant was pending and may resolve `waiting_approval`.
 */
async function cancelledWhilePending(
  approvals: ApprovalRuntimeEventSinkOptions['approvals'],
  event: ApprovalLifecycleEvent,
  goalId: string,
): Promise<boolean> {
  const record = await approvals.getById(event.approvalId);
  if (record === null || record === undefined || !isValidApprovalRequestRecord(record)) return false;
  return record.id === event.approvalId
    && record.workspaceId === event.workspaceId
    && record.goalId === goalId
    && record.state === 'cancelled'
    && record.decidedAt === event.at;
}

async function hasOtherPendingGoalApproval(
  approvals: ApprovalRuntimeEventSinkOptions['approvals'],
  event: ApprovalLifecycleEvent,
  goalId: string,
): Promise<boolean> {
  return approvals.hasPendingApprovalForGoal(
    event.workspaceId,
    goalId,
    event.approvalId,
    event.at,
  );
}

function matchesSnapshot(
  projection: GoalRuntimeProjection,
  event: ApprovalLifecycleEvent,
  goalId: string,
): boolean {
  return projection.goalId === goalId
    && projection.workspaceId === event.workspaceId
    && projection.activeExecutionId !== undefined
    && projection.executionGeneration !== undefined;
}

function approvalRuntimeEvent(
  projection: GoalRuntimeProjection,
  event: ApprovalLifecycleEvent,
  goalId: string,
  type: ApprovalRuntimeResolutionType,
): ExecutionScopedRuntimeEvent {
  return {
    eventId: approvalRuntimeEventId(goalId, type, event.approvalId, event.at),
    type,
    workspaceId: event.workspaceId,
    goalId,
    executionId: projection.activeExecutionId!,
    executionGeneration: projection.executionGeneration!,
    occurredAt: new Date(event.at).toISOString(),
  };
}

function approvalRuntimeEventId(
  goalId: string,
  type: ApprovalRuntimeResolutionType,
  approvalId: string,
  at: number,
): string {
  const digest = createHash('sha256')
    .update([goalId, type, approvalId, String(at)].join('\0'))
    .digest('hex');
  return `approval-runtime-${digest}`;
}
