import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  type ApprovalRequestRecord,
  type ApprovalRequestStorePort,
  type ApprovalTargetState,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  ApprovalRequestService,
  type ApprovalLifecycleEvent,
  type CreateApprovalRequestInput,
} from './approval-request-service.js';

const WORKSPACE = 'ws-lifecycle-events';
const NOW = 1_780_000_000_000;
const LATER = NOW + 1_000;

class MemoryStore implements ApprovalRequestStorePort {
  public readonly records = new Map<string, StoredApprovalRequest>();
  public async createPending(record: ApprovalRequestRecord): Promise<boolean> {
    if (this.records.has(record.id)) return false;
    this.records.set(record.id, { ...record, state: 'pending', decidedAt: null, consumedAt: null });
    return true;
  }
  public async getById(id: string): Promise<StoredApprovalRequest | null> { return this.records.get(id) ?? null; }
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
  public async cancelForGoal(workspaceId: string, goalId: string, now: number): Promise<readonly string[]> {
    const cancelled: string[] = [];
    for (const [id, record] of this.records) {
      if (record.workspaceId !== workspaceId || record.goalId !== goalId || record.consumedAt !== null) continue;
      if (record.state !== 'approved' && !(record.state === 'pending' && record.expiresAt > now)) continue;
      this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
      cancelled.push(id);
    }
    return cancelled;
  }
  public async cancelApprovedForTargetDrift(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'approved' || record.consumedAt !== null
      || record.actionFingerprint !== actionFingerprint) return false;
    this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
    return true;
  }
  public async consume(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'approved' || record.consumedAt !== null
      || record.expiresAt <= now || record.actionFingerprint !== actionFingerprint) return false;
    this.records.set(id, { ...record, state: 'consumed', consumedAt: now });
    return true;
  }
  public async expirePending(workspaceId: string, now: number): Promise<readonly string[]> {
    const swept: string[] = [];
    for (const [id, record] of this.records) {
      if (record.workspaceId === workspaceId && record.state === 'pending' && record.expiresAt <= now) {
        this.records.set(id, { ...record, state: 'expired' });
        swept.push(id);
      }
    }
    return swept;
  }
  public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
    return [...this.records.values()].filter((record) => record.workspaceId === workspaceId && record.state === 'pending').map((record) => record.id);
  }
}

function scope(): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId: WORKSPACE, goalId: 'goal-1' },
  };
}

function createInput(overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
  return {
    id: 'ap-1',
    workspaceId: WORKSPACE,
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenAction: { tool: 'delete_file', input: { path: 'dist/a.js' } },
    scope: scope(),
    effectSummary: 'delete dist/a.js',
    consequenceSummary: 'removes a generated file',
    declineEffect: 'nothing changes',
    blastRadius: ['dist/a.js'],
    now: NOW,
    ttlMs: 60_000,
    ...overrides,
  };
}

function service(store: ApprovalRequestStorePort, events: ApprovalLifecycleEvent[], throwOnRecord = false): ApprovalRequestService {
  return new ApprovalRequestService(store, {
    eventSink: {
      record(event): void {
        events.push(event);
        if (throwOnRecord) throw new Error('sink unavailable');
      },
    },
  });
}

describe('approval lifecycle events (#19 §20)', () => {
  it('emits requested with identity but no action body or human summaries', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const created = await service(store, events).requestApproval(createInput());
    expect(created).not.toBeNull();
    expect(events).toEqual([{
      type: 'requested',
      at: NOW,
      approvalId: 'ap-1',
      workspaceId: WORKSPACE,
      goalId: 'goal-1',
      category: 'DESTRUCTIVE_FILE',
      actionFingerprint: created?.actionFingerprint,
    }]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('delete dist/a.js');
    expect(serialized).not.toContain('dist/a.js');
  });

  it('emits nothing when creation is refused', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const duplicate = await service(store, events).requestApproval(createInput());
    expect(duplicate).not.toBeNull();
    events.length = 0;
    expect(await service(store, events).requestApproval(createInput())).toBeNull();
    expect(events).toEqual([]);
  });

  it('emits approved and denied once the store accepts the decision', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    events.length = 0;

    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'approved', at: LATER, approvalId: 'ap-1', workspaceId: WORKSPACE, category: 'DESTRUCTIVE_FILE' });

    // Already decided: no second event.
    events.length = 0;
    expect(await subject.decideApproval('ap-1', 'denied', LATER)).toBe(false);
    expect(events).toEqual([]);

    await subject.requestApproval(createInput({ id: 'ap-2' }));
    events.length = 0;
    expect(await subject.decideApproval('ap-2', 'denied', LATER)).toBe(true);
    expect(events).toEqual([expect.objectContaining({ type: 'denied', approvalId: 'ap-2' })]);
  });

  it('emits from a reply decision with the loaded request context', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    events.length = 0;
    const result = await subject.decideFromReply({
      reply: 'Approve ap-1',
      pendingRequestIds: ['ap-1'],
      workspaceId: WORKSPACE,
      now: LATER,
    });
    expect(result).toMatchObject({ ok: true, requestId: 'ap-1', state: 'approved' });
    expect(events).toEqual([expect.objectContaining({ type: 'approved', at: LATER, approvalId: 'ap-1', category: 'DESTRUCTIVE_FILE' })]);
  });

  it('emits consumed only when the single-use spend succeeds', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    const created = await subject.requestApproval(createInput());
    if (created === null) throw new Error('creation refused');
    await subject.decideApproval('ap-1', 'approved', LATER);
    events.length = 0;

    const mismatch = await subject.executeApproved('ap-1', { tool: 'delete_file', input: { path: 'other.js' } }, scope(), LATER);
    expect(mismatch.ok).toBe(false);
    expect(events).toEqual([]);

    const spent = await subject.executeApproved('ap-1', { tool: 'delete_file', input: { path: 'dist/a.js' } }, scope(), LATER);
    expect(spent.ok).toBe(true);
    expect(events).toEqual([expect.objectContaining({ type: 'consumed', at: LATER, approvalId: 'ap-1', actionFingerprint: created.actionFingerprint })]);
  });

  it('emits consumed through the broker fingerprint path and nothing on refusal', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    const created = await subject.requestApproval(createInput());
    if (created === null) throw new Error('creation refused');
    await subject.decideApproval('ap-1', 'approved', LATER);
    events.length = 0;

    const mismatch = await subject.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: `sha256:${'b'.repeat(64)}`,
      attempt: scope(),
      now: LATER,
    });
    expect(mismatch).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(events).toEqual([]);

    const spent = await subject.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
      attempt: scope(),
      now: LATER,
    });
    expect(spent).toEqual({ ok: true });
    expect(events).toEqual([expect.objectContaining({
      type: 'consumed',
      at: LATER,
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
    })]);

    events.length = 0;
    const replay = await subject.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
      attempt: scope(),
      now: LATER + 1,
    });
    expect(replay).toEqual({ ok: false, reason: 'not-approved' });
    expect(events).toEqual([]);
  });

  it('emits one scoped expiry event per swept row in the swept workspace', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    await subject.requestApproval(createInput({ id: 'ap-2' }));
    events.length = 0;

    expect(await subject.expirePendingApprovals(WORKSPACE, NOW + 60_000)).toEqual(['ap-1', 'ap-2']);
    expect(events).toEqual([
      expect.objectContaining({ type: 'expired', at: NOW + 60_000, approvalId: 'ap-1', workspaceId: WORKSPACE, category: 'DESTRUCTIVE_FILE' }),
      expect.objectContaining({ type: 'expired', at: NOW + 60_000, approvalId: 'ap-2', workspaceId: WORKSPACE, category: 'DESTRUCTIVE_FILE' }),
    ]);

    events.length = 0;
    expect(await subject.expirePendingApprovals(WORKSPACE, NOW + 120_000)).toEqual([]);
    expect(events).toEqual([]);
  });

  it('loses the event but not the outcome when the decided row cannot be read back', async () => {
    const events: ApprovalLifecycleEvent[] = [];
    const unreadable = new MemoryStore();
    unreadable.getById = async (): Promise<StoredApprovalRequest | null> => { throw new Error('store unavailable'); };
    const subject = service(unreadable, events);
    await subject.requestApproval(createInput());
    events.length = 0;
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    expect(events).toEqual([]);
  });

  it('drops an event whose read-back row describes another approval', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    await subject.requestApproval(createInput({ id: 'ap-2' }));
    events.length = 0;

    const decoy = store.records.get('ap-2');
    if (decoy === undefined) throw new Error('ap-2 was not stored');
    store.getById = async (): Promise<StoredApprovalRequest | null> => decoy;
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    expect(store.records.get('ap-1')?.state).toBe('approved');
    expect(events).toEqual([]);
  });

  it('emits cancelled once and stops the grant', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    await subject.decideApproval('ap-1', 'approved', LATER);
    events.length = 0;

    expect(await subject.cancelApproval(WORKSPACE, 'ap-1', LATER)).toBe(true);
    expect(events).toEqual([expect.objectContaining({ type: 'cancelled', at: LATER, approvalId: 'ap-1', category: 'DESTRUCTIVE_FILE' })]);
    expect(store.records.get('ap-1')?.state).toBe('cancelled');

    events.length = 0;
    expect(await subject.cancelApproval(WORKSPACE, 'ap-1', LATER)).toBe(false);
    expect(events).toEqual([]);

    const spent = await subject.executeApproved('ap-1', { tool: 'delete_file', input: { path: 'dist/a.js' } }, scope(), LATER);
    expect(spent).toEqual({ ok: false, reason: 'not-approved' });
    expect(events).toEqual([]);
  });

  it('emits one cancelled event per grant when a goal is cancelled', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    await subject.requestApproval(createInput());
    await subject.requestApproval(createInput({ id: 'ap-2', goalId: 'goal-2' }));
    await subject.requestApproval(createInput({ id: 'ap-3' }));
    await subject.decideApproval('ap-1', 'approved', LATER);
    events.length = 0;

    expect(await subject.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: 'goal-1', now: LATER }))
      .toEqual(['ap-1', 'ap-3']);
    expect(events).toEqual([
      expect.objectContaining({ type: 'cancelled', at: LATER, approvalId: 'ap-1', workspaceId: WORKSPACE, goalId: 'goal-1' }),
      expect.objectContaining({ type: 'cancelled', at: LATER, approvalId: 'ap-3', workspaceId: WORKSPACE, goalId: 'goal-1' }),
    ]);
    expect(store.records.get('ap-2')?.state).toBe('pending');

    events.length = 0;
    expect(await subject.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: 'goal-1', now: LATER }))
      .toEqual([]);
    expect(events).toEqual([]);
  });

  it('emits nothing and returns no ids when the store refuses the goal cancel', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const failing = Object.create(store) as MemoryStore;
    failing.cancelForGoal = async (): Promise<readonly string[]> => {
      throw new Error('db down');
    };
    await service(store, events).requestApproval(createInput());
    events.length = 0;
    expect(await service(failing, events).cancelGoalApprovals({
      workspaceId: WORKSPACE, goalId: 'goal-1', now: LATER,
    })).toEqual([]);
    expect(events).toEqual([]);
    expect(store.records.get('ap-1')?.state).toBe('pending');
  });

  it('never lets a failing sink change a lifecycle outcome', async () => {    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events, true);

    const created = await subject.requestApproval(createInput());
    expect(created).not.toBeNull();
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    const spent = await subject.executeApproved('ap-1', { tool: 'delete_file', input: { path: 'dist/a.js' } }, scope(), LATER);
    expect(spent.ok).toBe(true);
    expect(store.records.get('ap-1')?.state).toBe('consumed');
  });

  it('awaits an async sink and swallows its rejection', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = new ApprovalRequestService(store, {
      eventSink: {
        async record(event): Promise<void> {
          await Promise.resolve();
          events.push(event);
          throw new Error('audit unavailable');
        },
      },
    });
    expect(await subject.requestApproval(createInput())).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'requested', approvalId: 'ap-1' });
    expect(store.records.get('ap-1')?.state).toBe('pending');
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    expect(events).toHaveLength(2);
  });

  it('keeps working without a sink', async () => {
    const store = new MemoryStore();
    const plain = new ApprovalRequestService(store);
    expect(await plain.requestApproval(createInput())).not.toBeNull();
    expect(await plain.decideApproval('ap-1', 'approved', LATER)).toBe(true);
  });

  it('refuses invalid target-state combinations before writing (#19 §14)', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    const targetState: ApprovalTargetState = {
      version: 1,
      algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
      digest: `sha256:${'c'.repeat(64)}`,
      kind: 'filesystem',
    };
    expect(await subject.requestApproval(createInput({ targetStateRequired: true }))).toBeNull();
    expect(await subject.requestApproval(createInput({ targetStateRequired: false, targetState }))).toBeNull();
    expect(await subject.requestApproval(createInput({
      targetStateRequired: true,
      targetState: { ...targetState, digest: 'bad' } as never,
    }))).toBeNull();
    expect(await subject.requestApproval(createInput({ targetState }))).toBeNull();
    expect(store.records.size).toBe(0);
    expect(events).toEqual([]);
    const created = await subject.requestApproval(createInput({
      targetStateRequired: true,
      targetState,
    }));
    expect(created).not.toBeNull();
    expect(store.records.get('ap-1')).toMatchObject({ targetStateRequired: true, targetState });
  });

  it('emits one cancelled event with target-drift reason when spend invalidates the grant', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events);
    const targetState: ApprovalTargetState = {
      version: 1,
      algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
      digest: `sha256:${'c'.repeat(64)}`,
      kind: 'filesystem',
    };
    await subject.requestApproval(createInput({ targetStateRequired: true, targetState }));
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    events.length = 0;
    const action = { tool: 'delete_file', input: { path: 'dist/a.js' } };
    const drifted = await subject.executeApproved('ap-1', action, scope(), LATER, {
      ...targetState,
      digest: `sha256:${'d'.repeat(64)}`,
    });
    expect(drifted).toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    expect(events).toEqual([expect.objectContaining({
      type: 'cancelled',
      at: LATER,
      approvalId: 'ap-1',
      reason: 'target-drift',
    })]);
    expect(store.records.get('ap-1')?.state).toBe('cancelled');

    events.length = 0;
    const replay = await subject.executeApproved('ap-1', action, scope(), LATER + 1, targetState);
    expect(replay).toEqual({ ok: false, reason: 'not-approved' });
    expect(events).toEqual([]);
  });

  it('keeps the drift refusal when the event sink throws', async () => {
    const store = new MemoryStore();
    const events: ApprovalLifecycleEvent[] = [];
    const subject = service(store, events, true);
    const targetState: ApprovalTargetState = {
      version: 1,
      algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
      digest: `sha256:${'c'.repeat(64)}`,
      kind: 'git',
    };
    await subject.requestApproval(createInput({ targetStateRequired: true, targetState }));
    expect(await subject.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    const result = await subject.executeApproved(
      'ap-1',
      { tool: 'delete_file', input: { path: 'dist/a.js' } },
      scope(),
      LATER,
      { ...targetState, digest: `sha256:${'e'.repeat(64)}` },
    );
    expect(result).toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    expect(store.records.get('ap-1')?.state).toBe('cancelled');
  });
});
