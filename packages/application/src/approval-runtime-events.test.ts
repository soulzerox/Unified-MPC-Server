import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  projectGoalRuntimeEvent,
  type ApprovalRequestRecord,
  type ApprovalRequestStorePort,
  type GoalRuntimeEvent,
  type GoalRuntimeSnapshotRecord,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteGoalRepository,
  SqliteGoalRuntimeEventRepository,
  SqliteGoalRuntimeSnapshotRepository,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  ApprovalRequestService,
  type CreateApprovalRequestInput,
} from './approval-request-service.js';
import { GoalRuntimeControlPlaneService } from './goal-runtime-control-plane-service.js';
import {
  combineApprovalLifecycleEventSinks,
  createApprovalRuntimeEventSink,
  type ApprovalRuntimeEventSinkOptions,
} from './approval-runtime-events.js';

const WORKSPACE = 'ws-approval-runtime';
const GOAL = 'goal-1';
const NOW = 1_780_000_000_000;
const LATER = NOW + 1_000;
const LATER2 = NOW + 2_000;

class MemoryStore implements ApprovalRequestStorePort {
  public readonly records = new Map<string, StoredApprovalRequest>();
  public failPendingGoalQuery = false;
  public failGetById = false;

  public async createPending(record: ApprovalRequestRecord): Promise<boolean> {
    if (this.records.has(record.id)) return false;
    this.records.set(record.id, { ...record, state: 'pending', decidedAt: null, consumedAt: null });
    return true;
  }
  public async getById(id: string): Promise<StoredApprovalRequest | null> {
    if (this.failGetById) throw new Error('store unavailable');
    return this.records.get(id) ?? null;
  }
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
    return [...this.records.values()]
      .filter((record) => record.workspaceId === workspaceId && record.state === 'pending')
      .map((record) => record.id);
  }
  public async hasPendingApprovalForGoal(
    workspaceId: string,
    goalId: string,
    excludeApprovalId: string,
    now: number,
  ): Promise<boolean> {
    if (this.failPendingGoalQuery) throw new Error('store unavailable');
    for (const record of this.records.values()) {
      if (record.workspaceId === workspaceId
        && record.goalId === goalId
        && record.id !== excludeApprovalId
        && record.state === 'pending'
        && record.expiresAt > now) return true;
    }
    return false;
  }
}

function runtimeSnapshot(
  overrides: Partial<GoalRuntimeSnapshotRecord['projection']> = {},
): GoalRuntimeSnapshotRecord {
  return {
    projection: {
      contractVersion: 1,
      goalId: GOAL,
      workspaceId: WORKSPACE,
      lifecycleState: 'open',
      runtimeState: 'waiting_approval',
      desiredRuntimeState: 'running',
      integrationState: 'unknown',
      workspaceState: 'unknown',
      activeExecutionId: 'exec-1',
      executionGeneration: 2,
      lastActivityAt: '2026-08-27T10:00:00.000Z',
      ...overrides,
    },
    lastEventSequence: 1,
    updatedAt: '2026-08-27T10:00:00.000Z',
  };
}

function fakePublisher(
  snapshot: GoalRuntimeSnapshotRecord = runtimeSnapshot(),
  failures: { readonly failEnsure?: boolean; readonly failPublish?: boolean } = {},
  beforeAppend?: () => Promise<void>,
): { readonly published: GoalRuntimeEvent[]; readonly publisher: ApprovalRuntimeEventSinkOptions['publisher'] } {
  const published: GoalRuntimeEvent[] = [];
  let current = snapshot;
  let chain: Promise<void> = Promise.resolve();
  const publisher: ApprovalRuntimeEventSinkOptions['publisher'] = {
    publishGoalRuntimeEventWhen: (_goalId, prepare): Promise<GoalRuntimeSnapshotRecord> => {
      const run = chain.then(async (): Promise<GoalRuntimeSnapshotRecord> => {
        if (failures.failEnsure === true) throw new Error('snapshot unavailable');
        const event = await prepare(current);
        if (event === undefined) return current;
        if (beforeAppend !== undefined) await beforeAppend();
        if (failures.failPublish === true) throw new Error('projection rejected');
        const projected = projectGoalRuntimeEvent(current.projection, event);
        if (projected.decision.disposition !== 'apply') throw new Error('projection rejected');
        current = {
          ...current,
          projection: projected.projection,
          lastEventSequence: current.lastEventSequence + 1,
        };
        published.push(event);
        return current;
      });
      chain = run.then((): void => undefined, (): void => undefined);
      return run;
    },
  };
  return { published, publisher };
}

function scope(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId: WORKSPACE, goalId: GOAL },
    ...overrides,
  };
}

function createInput(overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
  return {
    id: 'ap-1',
    workspaceId: WORKSPACE,
    goalId: GOAL,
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

function serviceFor(
  store: MemoryStore,
  publisher: ApprovalRuntimeEventSinkOptions['publisher'],
): ApprovalRequestService {
  return new ApprovalRequestService(store, {
    eventSink: createApprovalRuntimeEventSink({ publisher, approvals: store }),
  });
}

function typesOf(published: readonly GoalRuntimeEvent[]): readonly string[] {
  return published.map((event) => event.type);
}

describe('approval runtime event sink (#19 gap 4)', () => {
  it('publishes approval_required with the snapshot active execution on request', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const created = await serviceFor(store, publisher).requestApproval(createInput());
    expect(created).not.toBeNull();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      type: 'approval_required',
      workspaceId: WORKSPACE,
      goalId: GOAL,
      executionId: 'exec-1',
      executionGeneration: 2,
      occurredAt: new Date(NOW).toISOString(),
    });
    expect(published[0]!.eventId).toMatch(/^approval-runtime-[0-9a-f]{64}$/);
  });

  it('publishes approval_resolved only when the last pending approval for the goal resolves', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-1' }));
    await service.requestApproval(createInput({ id: 'ap-2' }));

    expect(await service.decideApproval('ap-1', 'approved', LATER)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_required']);

    expect(await service.decideApproval('ap-2', 'approved', LATER2)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_required', 'approval_resolved']);
    expect(published[2]).toMatchObject({
      type: 'approval_resolved',
      workspaceId: WORKSPACE,
      goalId: GOAL,
      executionId: 'exec-1',
      executionGeneration: 2,
      occurredAt: new Date(LATER2).toISOString(),
    });
  });

  it('publishes approval_resolved for denied and expired requests too', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-deny' }));
    expect(await service.decideApproval('ap-deny', 'denied', LATER)).toBe(true);
    await service.requestApproval(createInput({ id: 'ap-expire', now: LATER }));
    const expired = await service.expirePendingApprovals(WORKSPACE, LATER + 60_000);
    expect(expired).toEqual(['ap-expire']);
    expect(typesOf(published)).toEqual([
      'approval_required',
      'approval_resolved',
      'approval_required',
      'approval_resolved',
    ]);
  });

  it('publishes one approval_resolved when one expiry sweep resolves several pending approvals for the goal', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-sweep-1', now: NOW }));
    await service.requestApproval(createInput({ id: 'ap-sweep-2', now: NOW + 1 }));

    expect(await service.expirePendingApprovals(WORKSPACE, NOW + 120_000)).toEqual(['ap-sweep-1', 'ap-sweep-2']);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_required', 'approval_resolved']);
  });

  it('publishes one approval_resolved when one goal cancellation sweep cancels several pending approvals', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-cancel-1', now: NOW }));
    await service.requestApproval(createInput({ id: 'ap-cancel-2', now: NOW + 1 }));

    expect(await service.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: GOAL, now: LATER }))
      .toEqual(['ap-cancel-1', 'ap-cancel-2']);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_required', 'approval_resolved']);
  });

  it('publishes approval_resolved when a pending request is cancelled, not when an approved one is cancelled', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);

    await service.requestApproval(createInput({ id: 'ap-pending' }));
    expect(await service.cancelApproval(WORKSPACE, 'ap-pending', LATER)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_resolved']);

    await service.requestApproval(createInput({ id: 'ap-approved', now: LATER }));
    expect(await service.decideApproval('ap-approved', 'approved', LATER2)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_resolved', 'approval_required', 'approval_resolved']);

    // Already-approved cancellation keeps its earlier decidedAt, so it does not resolve runtime state again.
    expect(await service.cancelApproval(WORKSPACE, 'ap-approved', LATER2 + 500)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_resolved', 'approval_required', 'approval_resolved']);
  });

  it('publishes nothing for consumed approvals', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    const created = await service.requestApproval(createInput({ id: 'ap-consume' }));
    expect(created).not.toBeNull();
    expect(await service.decideApproval('ap-consume', 'approved', LATER)).toBe(true);
    const result = await service.consumeApprovedByFingerprint({
      approvalId: 'ap-consume',
      actionFingerprint: created!.actionFingerprint,
      attempt: scope(),
      now: LATER2,
    });
    expect(result.ok).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required', 'approval_resolved']);
  });

  it('publishes nothing when the approval has no goalId', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    const { goalId: _goalId, ...inputWithoutGoal } = createInput({ id: 'ap-no-goal' });
    const created = await service.requestApproval(inputWithoutGoal);
    expect(created).not.toBeNull();
    expect(await service.decideApproval('ap-no-goal', 'approved', LATER)).toBe(true);
    expect(published).toEqual([]);
  });

  it('skips publishing when the goal snapshot has no active execution', async () => {
    const store = new MemoryStore();
    const { activeExecutionId: _active, executionGeneration: _generation, ...idleProjection } = runtimeSnapshot().projection;
    const idleSnapshot: GoalRuntimeSnapshotRecord = { ...runtimeSnapshot(), projection: idleProjection };
    const { published, publisher } = fakePublisher(idleSnapshot);
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-idle' }));
    expect(await service.decideApproval('ap-idle', 'approved', LATER)).toBe(true);
    expect(published).toEqual([]);
  });

  it('skips publishing when the goal snapshot belongs to another workspace', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher(runtimeSnapshot({ workspaceId: 'ws-other' }));
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-foreign' }));
    expect(published).toEqual([]);
  });

  it('uses the goal-scoped live pending predicate instead of the capped reply inbox list', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    const listSpy = vi.spyOn(store, 'listPendingIds').mockRejectedValue(new Error('capped inbox must not be used'));

    // ap-stale is already past expiry but still `pending`; ap-other-goal belongs
    // to another Goal, so neither keeps this Goal waiting after ap-live resolves.
    await service.requestApproval(createInput({ id: 'ap-stale', now: NOW, ttlMs: 100 }));
    await service.requestApproval(createInput({ id: 'ap-live', now: NOW + 100 }));
    await service.requestApproval(createInput({ id: 'ap-other-goal', goalId: 'goal-2', now: NOW + 150 }));

    expect(await service.decideApproval('ap-live', 'approved', NOW + 200)).toBe(true);
    expect(store.records.get('ap-stale')).toMatchObject({ state: 'pending' });
    expect(store.records.get('ap-other-goal')).toMatchObject({ state: 'pending' });
    expect(typesOf(published)).toEqual(['approval_required', 'approval_required', 'approval_resolved']);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('keeps the pending check and publication serialized against a concurrent request', async () => {
    const store = new MemoryStore();
    let markBlockedStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { markBlockedStarted = resolve; });
    let releaseAppend!: () => void;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    let armed = false;
    let blockedOnce = false;
    const { published, publisher } = fakePublisher(runtimeSnapshot(), {}, async () => {
      if (!armed || blockedOnce) return;
      blockedOnce = true;
      markBlockedStarted();
      await appendGate;
    });
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-1' }));
    armed = true;

    const deciding = service.decideApproval('ap-1', 'approved', LATER);
    await blocked;
    const requesting = service.requestApproval(createInput({ id: 'ap-2', now: LATER }));
    while (!store.records.has('ap-2')) await Promise.resolve();
    releaseAppend();

    expect(await deciding).toBe(true);
    expect(await requesting).not.toBeNull();
    // ap-2's approval_required cannot interleave inside the resolution append;
    // it lands after approval_resolved, so the Goal ends waiting again.
    expect(typesOf(published)).toEqual([
      'approval_required',
      'approval_resolved',
      'approval_required',
    ]);
    expect(published[2]!.eventId).not.toBe(published[0]!.eventId);
    expect(published[2]).toMatchObject({
      type: 'approval_required',
      occurredAt: new Date(LATER).toISOString(),
    });
  });

  it('fails closed without changing lifecycle outcomes when the publisher rejects or snapshot lookup throws', async () => {
    for (const failures of [{ failPublish: true }, { failEnsure: true }] as const) {
      const store = new MemoryStore();
      const { published, publisher } = fakePublisher(runtimeSnapshot(), failures);
      const service = serviceFor(store, publisher);
      const created = await service.requestApproval(createInput({ id: 'ap-fail' }));
      expect(created).not.toBeNull();
      expect(await service.decideApproval('ap-fail', 'approved', LATER)).toBe(true);
      expect(published).toEqual([]);
      expect(store.records.get('ap-fail')?.state).toBe('approved');
    }
  });

  it('fails closed without changing lifecycle outcomes when the approval store read fails during the pending check', async () => {
    const store = new MemoryStore();
    const { published, publisher } = fakePublisher();
    const service = serviceFor(store, publisher);
    await service.requestApproval(createInput({ id: 'ap-read-fail' }));
    store.failPendingGoalQuery = true;
    expect(await service.decideApproval('ap-read-fail', 'approved', LATER)).toBe(true);
    expect(typesOf(published)).toEqual(['approval_required']);
  });

  it('validates constructor options', () => {
    expect(() => createApprovalRuntimeEventSink(null as unknown as ApprovalRuntimeEventSinkOptions)).toThrow(TypeError);
    expect(() => createApprovalRuntimeEventSink({
      publisher: {} as ApprovalRuntimeEventSinkOptions['publisher'],
      approvals: new MemoryStore(),
    })).toThrow(TypeError);
    expect(() => createApprovalRuntimeEventSink({
      publisher: fakePublisher().publisher,
      approvals: {} as ApprovalRuntimeEventSinkOptions['approvals'],
    })).toThrow(TypeError);
  });
});

describe('combineApprovalLifecycleEventSinks', () => {
  it('isolates a throwing sink so every other sink still records the event', async () => {
    const received: string[] = [];
    const combined = combineApprovalLifecycleEventSinks([
      { record: (): void => { throw new Error('sync failure'); } },
      { record: async (): Promise<void> => { throw new Error('async failure'); } },
      { record: (event): void => { received.push(`first:${event.type}`); } },
      { record: async (event): Promise<void> => { received.push(`second:${event.type}`); } },
    ]);
    const store = new MemoryStore();
    const service = new ApprovalRequestService(store, { eventSink: combined });
    const created = await service.requestApproval(createInput({ id: 'ap-combined' }));
    expect(created).not.toBeNull();
    expect(received).toEqual(['first:requested', 'second:requested']);
  });
});

describe('approval runtime event fence across processes (#19)', () => {
  it('skips approval_resolved when another process commits a pending sibling after the check', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'unified-approval-fence-'));
    const databasePath = join(directory, 'runtime.sqlite');
    const brokerDb = new SqliteDatabase(databasePath);
    const runtimeDb = new SqliteDatabase(databasePath);
    try {
      const workspaceId = 'ws-approval-fence';
      const goalId = 'goal-fence';
      const createdAt = '2026-12-20T05:00:00.000Z';
      const at = Date.parse(createdAt);
      const fingerprint = `sha256:${'a'.repeat(64)}`;

      await new SqliteWorkspaceRepository(brokerDb).insert({
        id: workspaceId,
        displayName: 'Approval fence workspace',
        rootPath: '/tmp/unified-approval-fence',
        realRootPath: '/tmp/unified-approval-fence',
        createdAt,
        lifecycleKind: 'goal',
      });
      const brokerGoals = new SqliteGoalRepository(brokerDb);
      const acquired = await brokerGoals.acquire({
        goalId,
        workspaceId,
        goalKey: 'approval-fence',
        ownerClientId: 'broker',
        ownerSessionId: 'broker-session',
        objective: 'Project approval lifecycle into goal runtime truth.',
        plan: { steps: [] },
        leaseTokenHash: 'lease-hash',
        leaseSeconds: 60,
        now: createdAt,
      });
      expect(acquired.acquired).toBe(true);

      const brokerEvents = new SqliteGoalRuntimeEventRepository(brokerDb);
      const brokerRuntime = new GoalRuntimeControlPlaneService(
        brokerGoals,
        new SqliteGoalRuntimeSnapshotRepository(brokerDb),
        brokerEvents,
      );
      await brokerRuntime.publishGoalRuntimeEvent({
        eventId: 'execution-started-1',
        type: 'execution_started',
        workspaceId,
        goalId,
        executionId: acquired.goal.executionId!,
        executionGeneration: 1,
        occurredAt: createdAt,
      });
      const runtimeEvents = new SqliteGoalRuntimeEventRepository(runtimeDb);
      const runtimeControl = new GoalRuntimeControlPlaneService(
        new SqliteGoalRepository(runtimeDb),
        new SqliteGoalRuntimeSnapshotRepository(runtimeDb),
        runtimeEvents,
      );
      const brokerApprovals = new SqliteApprovalRequestRepository(brokerDb);
      const runtimeApprovals = new SqliteApprovalRequestRepository(runtimeDb);

      const insertApproval = (database: SqliteDatabase, id: string, expiresAt: number): void => {
        database.connection.prepare(`
          INSERT INTO approval_requests (
            id, workspace_id, goal_id, category, frozen_action_json, action_fingerprint, scope_json,
            effect_summary, consequence_summary, decline_effect, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, workspaceId, goalId, 'DESTRUCTIVE_FILE', '{}', fingerprint, '{}',
          'summary', 'consequence', 'decline', at, expiresAt,
        );
      };

      insertApproval(brokerDb, 'ap-broker', at + 60_000);

      let raced = false;
      const brokerSink = createApprovalRuntimeEventSink({
        publisher: brokerRuntime,
        approvals: {
          getById: (id) => brokerApprovals.getById(id),
          hasPendingApprovalForGoal: async (workspace, goal, excludeId, now) => {
            const pending = await brokerApprovals.hasPendingApprovalForGoal(workspace, goal, excludeId, now);
            if (pending || raced) return pending;
            raced = true;
            // The MCP runtime process commits a new pending approval and its
            // approval_required between the broker's check and append.
            insertApproval(runtimeDb, 'ap-runtime', at + 60_000);
            await runtimeSink.record({
              type: 'requested',
              at: at + 1,
              approvalId: 'ap-runtime',
              workspaceId,
              goalId,
              category: 'DESTRUCTIVE_FILE',
              actionFingerprint: fingerprint,
            });
            return pending;
          },
        },
      });
      const runtimeSink = createApprovalRuntimeEventSink({
        publisher: runtimeControl,
        approvals: runtimeApprovals,
      });

      await brokerSink.record({
        type: 'requested', at, approvalId: 'ap-broker', workspaceId, goalId,
        category: 'DESTRUCTIVE_FILE', actionFingerprint: fingerprint,
      });
      brokerDb.connection.prepare(
        "UPDATE approval_requests SET state = 'approved', decided_at = ? WHERE id = ?",
      ).run(at + 10, 'ap-broker');
      await brokerSink.record({
        type: 'approved', at: at + 10, approvalId: 'ap-broker', workspaceId, goalId,
        category: 'DESTRUCTIVE_FILE', actionFingerprint: fingerprint,
      });

      expect(raced).toBe(true);
      const events = await brokerEvents.listGoalRuntimeEvents({ goalId, limit: 50 });
      expect(events
        .filter((entry) => entry.event.type === 'approval_required' || entry.event.type === 'approval_resolved')
        .map((entry) => entry.event.type)).toEqual(['approval_required', 'approval_required']);
      expect((await runtimeControl.ensureGoalSnapshot(goalId)).projection.runtimeState)
        .toBe('waiting_approval');

      brokerDb.connection.prepare(
        "UPDATE approval_requests SET state = 'approved', decided_at = ? WHERE id = ?",
      ).run(at + 20, 'ap-runtime');
      await brokerSink.record({
        type: 'approved', at: at + 20, approvalId: 'ap-runtime', workspaceId, goalId,
        category: 'DESTRUCTIVE_FILE', actionFingerprint: fingerprint,
      });

      const after = await brokerEvents.listGoalRuntimeEvents({ goalId, limit: 50 });
      expect(after.filter((entry) => entry.event.type === 'approval_resolved')).toHaveLength(1);
      expect((await runtimeControl.ensureGoalSnapshot(goalId)).projection.runtimeState).toBe('running');
    } finally {
      brokerDb.close();
      runtimeDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
