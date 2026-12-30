import { describe, expect, it } from 'vitest';
import type { ApprovalAuditInput, ApprovalAuditSink } from '@unified-mpc/audit';
import { createApprovalAuditEventSink } from './approval-audit.js';
import type { ApprovalLifecycleEvent } from './approval-request-service.js';

const ACTOR = { actorId: 'approval-runtime', actorName: 'Unified Approval Runtime' };

function recordingSink(): { sink: ApprovalAuditSink; inputs: ApprovalAuditInput[] } {
  const inputs: ApprovalAuditInput[] = [];
  return {
    inputs,
    sink: {
      async recordApproval(input): Promise<void> {
        inputs.push(input);
      },
    },
  };
}

describe('approval audit event sink (#19 §20)', () => {
  it('maps each record event onto closed audit metadata', async () => {
    const { sink, inputs } = recordingSink();
    const auditSink = createApprovalAuditEventSink(sink, ACTOR);
    const event: ApprovalLifecycleEvent = {
      type: 'approved',
      at: 1_780_000_000_000,
      approvalId: 'ap-1',
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
    };
    await auditSink.record(event);
    expect(inputs).toEqual([{
      timestamp: '2026-05-28T20:26:40.000Z',
      actorId: 'approval-runtime',
      actorName: 'Unified Approval Runtime',
      workspaceId: 'ws-1',
      action: 'approval_approved',
      approvalId: 'ap-1',
      goalId: 'goal-1',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
      resultCode: 'APPROVED',
    }]);
  });

  it('maps a record-scoped expiry event onto workspace-scoped audit metadata', async () => {
    const { sink, inputs } = recordingSink();
    const auditSink = createApprovalAuditEventSink(sink, ACTOR);
    await auditSink.record({
      type: 'expired',
      at: 1_780_000_000_000,
      approvalId: 'ap-4',
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
    });
    expect(inputs).toEqual([{
      timestamp: '2026-05-28T20:26:40.000Z',
      actorId: 'approval-runtime',
      actorName: 'Unified Approval Runtime',
      workspaceId: 'ws-1',
      action: 'approval_expired',
      approvalId: 'ap-4',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
      resultCode: 'EXPIRED',
    }]);
  });

  it('maps a target-drift cancellation to a distinct result code', async () => {
    const { sink, inputs } = recordingSink();
    const auditSink = createApprovalAuditEventSink(sink, ACTOR);
    await auditSink.record({
      type: 'cancelled',
      reason: 'target-drift',
      at: 1_780_000_000_000,
      approvalId: 'ap-1',
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
    });
    expect(inputs[0]).toMatchObject({
      action: 'approval_cancelled',
      approvalId: 'ap-1',
      resultCode: 'CANCELLED:target-drift',
    });
  });

  it('omits an invalid timestamp instead of throwing', async () => {
    const { sink, inputs } = recordingSink();
    const auditSink = createApprovalAuditEventSink(sink, ACTOR);
    await auditSink.record({
      type: 'cancelled',
      at: Number.MAX_SAFE_INTEGER,
      approvalId: 'ap-1',
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: 'sha256:abc',
    });
    expect(inputs[0]?.timestamp).toBeUndefined();
    expect(inputs[0]).toMatchObject({ action: 'approval_cancelled', resultCode: 'CANCELLED' });
  });
});
