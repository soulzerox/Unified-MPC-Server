import type { ApprovalAuditAction, ApprovalAuditInput, ApprovalAuditSink } from '@unified-mpc/audit';
import type { ApprovalLifecycleEvent, ApprovalLifecycleEventSink } from './approval-request-service.js';

export interface ApprovalAuditActor {
  readonly actorId: string;
  readonly actorName: string;
}

const ACTION_BY_TYPE: Record<ApprovalLifecycleEvent['type'], ApprovalAuditAction> = {
  requested: 'approval_requested',
  approved: 'approval_approved',
  denied: 'approval_denied',
  cancelled: 'approval_cancelled',
  consumed: 'approval_consumed',
  expired: 'approval_expired',
};

function eventTimestamp(at: number): string | undefined {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Bridges #19 approval lifecycle events onto the audit ledger (§20). Only the
 * event's identity/classification fields cross the boundary; the frozen action
 * and human summaries never reach this sink.
 */
export function createApprovalAuditEventSink(
  audit: ApprovalAuditSink,
  actor: ApprovalAuditActor,
): ApprovalLifecycleEventSink {
  return {
    async record(event: ApprovalLifecycleEvent): Promise<void> {
      const timestamp = eventTimestamp(event.at);
      const action = ACTION_BY_TYPE[event.type];
      let input: ApprovalAuditInput;
      if (event.type === 'expired') {
        input = {
          ...(timestamp === undefined ? {} : { timestamp }),
          actorId: actor.actorId,
          actorName: actor.actorName,
          action,
          count: event.count,
          resultCode: 'EXPIRED',
        };
      } else {
        input = {
          ...(timestamp === undefined ? {} : { timestamp }),
          actorId: actor.actorId,
          actorName: actor.actorName,
          workspaceId: event.workspaceId,
          action,
          approvalId: event.approvalId,
          ...(event.goalId === undefined ? {} : { goalId: event.goalId }),
          category: event.category,
          actionFingerprint: event.actionFingerprint,
          resultCode: event.type.toUpperCase(),
        };
      }
      await audit.recordApproval(input);
    },
  };
}
