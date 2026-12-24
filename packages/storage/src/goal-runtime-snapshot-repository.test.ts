import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ContextBrokerValidationError,
  ContextCapsuleStore,
  ContextLeaseRegistry,
  GOAL_RUNTIME_CONTRACT_VERSION,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  projectGoalRuntimeEvent,
  type ContextCapsule,
  type ContextLease,
  type ExecutionScopedRuntimeEvent,
  type GoalRuntimeProjection,
} from '@unified-mpc/domain';
import { SqliteDatabase } from './database.js';
import { SqliteGoalRepository } from './goal-repository.js';
import { SqliteGoalRuntimeEventRepository } from './goal-runtime-event-repository.js';
import {
  ContextBrokerSnapshotStoreError,
  SqliteContextBrokerSnapshotRepository,
  SqliteGoalRuntimeSnapshotRepository,
} from './goal-runtime-snapshot-repository.js';
import { SqliteWorkspaceRepository } from './workspace-repository.js';

const now = '2026-09-21T14:00:00.000Z';

async function fixture(): Promise<{
  database: SqliteDatabase;
  events: SqliteGoalRuntimeEventRepository;
  snapshots: SqliteGoalRuntimeSnapshotRepository;
  goals: SqliteGoalRepository;
  executionId: string;
  initial: GoalRuntimeProjection;
}> {
  const database = new SqliteDatabase(':memory:');
  const workspaces = new SqliteWorkspaceRepository(database);
  await workspaces.insert({
    id: 'workspace-1',
    displayName: 'Runtime snapshots',
    rootPath: '/tmp/unified-runtime-snapshots',
    realRootPath: '/tmp/unified-runtime-snapshots',
    createdAt: now,
  });
  const goals = new SqliteGoalRepository(database);
  const acquired = await goals.acquire({
    goalId: 'goal-1',
    workspaceId: 'workspace-1',
    goalKey: 'runtime-snapshots',
    ownerClientId: 'client-1',
    ownerSessionId: 'session-1',
    objective: 'Persist authoritative runtime snapshots.',
    plan: { steps: [] },
    leaseTokenHash: 'lease-hash',
    leaseSeconds: 60,
    now,
  });
  if (!acquired.acquired || acquired.goal.executionId === undefined) {
    throw new Error('goal execution fixture was not acquired');
  }

  return {
    database,
    events: new SqliteGoalRuntimeEventRepository(database),
    snapshots: new SqliteGoalRuntimeSnapshotRepository(database),
    goals,
    executionId: acquired.goal.executionId,
    initial: baseProjection(),
  };
}

function baseProjection(overrides: Partial<GoalRuntimeProjection> = {}): GoalRuntimeProjection {
  return {
    contractVersion: GOAL_RUNTIME_CONTRACT_VERSION,
    goalId: 'goal-1',
    workspaceId: 'workspace-1',
    lifecycleState: 'open',
    runtimeState: 'idle',
    desiredRuntimeState: 'idle',
    integrationState: 'not_started',
    workspaceState: 'clean',
    lastActivityAt: now,
    ...overrides,
  };
}

function executionEvent(
  executionId: string,
  type: ExecutionScopedRuntimeEvent['type'],
  sequenceHint: number,
  overrides: Partial<ExecutionScopedRuntimeEvent> = {},
): ExecutionScopedRuntimeEvent {
  return {
    eventId: `event-${sequenceHint}-${type}`,
    type,
    workspaceId: 'workspace-1',
    goalId: 'goal-1',
    executionId,
    executionGeneration: 1,
    occurredAt: new Date(Date.parse(now) + sequenceHint * 1_000).toISOString(),
    ...overrides,
  };
}

async function appendAndProject(
  runtime: Awaited<ReturnType<typeof fixture>>,
  current: GoalRuntimeProjection,
  event: ExecutionScopedRuntimeEvent,
): Promise<{ projection: GoalRuntimeProjection; sequence: number }> {
  const appended = await runtime.events.appendGoalRuntimeEvent({
    event,
    recordedAt: event.occurredAt,
  });
  const projected = projectGoalRuntimeEvent(current, event);
  expect(projected.decision).toEqual({ disposition: 'apply' });
  return { projection: projected.projection, sequence: appended.record.sequence };
}

async function storeRunningSnapshot(
  runtime: Awaited<ReturnType<typeof fixture>>,
): Promise<{ projection: GoalRuntimeProjection; sequence: number }> {
  const submitted = await appendAndProject(
    runtime,
    runtime.initial,
    executionEvent(runtime.executionId, 'execution_submitted', 1),
  );
  const started = await appendAndProject(
    runtime,
    submitted.projection,
    executionEvent(runtime.executionId, 'execution_started', 2),
  );
  await runtime.snapshots.storeGoalRuntimeSnapshot({
    projection: started.projection,
    lastEventSequence: started.sequence,
    updatedAt: '2026-09-21T14:00:03.000Z',
  });
  return started;
}

describe('SqliteGoalRuntimeSnapshotRepository', () => {
  it('persists a projected snapshot with its durable replay cursor and round-trips truthful progress', async () => {
    const runtime = await fixture();
    try {
      const submitted = await appendAndProject(
        runtime,
        runtime.initial,
        executionEvent(runtime.executionId, 'execution_submitted', 1),
      );
      const started = await appendAndProject(
        runtime,
        submitted.projection,
        executionEvent(runtime.executionId, 'execution_started', 2),
      );
      const phase = await appendAndProject(
        runtime,
        started.projection,
        executionEvent(runtime.executionId, 'phase_started', 3, {
          phase: 'test',
          detail: '18/24 tests passed',
        }),
      );

      const stored = await runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: phase.projection,
        lastEventSequence: phase.sequence,
        updatedAt: '2026-09-21T14:00:04.000Z',
      });

      expect(stored).toMatchObject({
        lastEventSequence: 3,
        projection: {
          runtimeState: 'running',
          activeExecutionId: runtime.executionId,
          executionGeneration: 1,
          phase: 'test',
          progress: { phase: 'test', detail: '18/24 tests passed' },
        },
      });
      expect(JSON.stringify(stored)).not.toContain('lease-hash');

      await expect(runtime.snapshots.getGoalRuntimeSnapshot('goal-1')).resolves.toEqual(stored);
      const listed = await runtime.snapshots.listWorkspaceGoalRuntimeSnapshots({
        workspaceId: 'workspace-1',
        limit: 50_000,
      });
      expect(listed).toEqual([stored]);
    } finally {
      runtime.database.close();
    }
  });

  it('is idempotent for the same cursor/state and rejects a conflicting projection at that cursor', async () => {
    const runtime = await fixture();
    try {
      const submitted = await appendAndProject(
        runtime,
        runtime.initial,
        executionEvent(runtime.executionId, 'execution_submitted', 1),
      );
      const first = await runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: submitted.projection,
        lastEventSequence: submitted.sequence,
        updatedAt: '2026-09-21T14:00:02.000Z',
      });
      const retry = await runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: submitted.projection,
        lastEventSequence: submitted.sequence,
        updatedAt: '2026-09-21T14:00:03.000Z',
      });
      expect(retry).toEqual(first);

      await expect(runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: {
          ...submitted.projection,
          workspaceState: 'dirty',
        },
        lastEventSequence: submitted.sequence,
        updatedAt: '2026-09-21T14:00:03.000Z',
      })).rejects.toMatchObject({ reason: 'sequence_conflict' });
    } finally {
      runtime.database.close();
    }
  });

  it('never lets an older event cursor replace a newer authoritative snapshot', async () => {
    const runtime = await fixture();
    try {
      const submitted = await appendAndProject(
        runtime,
        runtime.initial,
        executionEvent(runtime.executionId, 'execution_submitted', 1),
      );
      const started = await appendAndProject(
        runtime,
        submitted.projection,
        executionEvent(runtime.executionId, 'execution_started', 2),
      );
      await runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: started.projection,
        lastEventSequence: started.sequence,
        updatedAt: '2026-09-21T14:00:03.000Z',
      });

      await expect(runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: submitted.projection,
        lastEventSequence: submitted.sequence,
        updatedAt: '2026-09-21T14:00:04.000Z',
      })).rejects.toMatchObject({ reason: 'stale_sequence' });

      await expect(runtime.snapshots.getGoalRuntimeSnapshot('goal-1')).resolves.toMatchObject({
        lastEventSequence: 2,
        projection: { runtimeState: 'running' },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('rejects a cursor that does not identify a durable event for the same Goal', async () => {
    const runtime = await fixture();
    try {
      await expect(runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: runtime.initial,
        lastEventSequence: 99,
        updatedAt: now,
      })).rejects.toMatchObject({
        reason: 'invalid_projection',
        message: expect.stringContaining('cursor'),
      });
    } finally {
      runtime.database.close();
    }
  });

  it('persists terminal execution projection while retaining generation history and clearing active identity', async () => {
    const runtime = await fixture();
    try {
      const submitted = await appendAndProject(
        runtime,
        runtime.initial,
        executionEvent(runtime.executionId, 'execution_submitted', 1),
      );
      const started = await appendAndProject(
        runtime,
        submitted.projection,
        executionEvent(runtime.executionId, 'execution_started', 2),
      );
      const completed = await appendAndProject(
        runtime,
        started.projection,
        executionEvent(runtime.executionId, 'execution_completed', 3),
      );
      const stored = await runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: completed.projection,
        lastEventSequence: completed.sequence,
        updatedAt: '2026-09-21T14:00:04.000Z',
      });

      expect(stored.projection).toMatchObject({
        runtimeState: 'idle',
        executionGeneration: 1,
      });
      expect(stored.projection.activeExecutionId).toBeUndefined();
    } finally {
      runtime.database.close();
    }
  });

  it('rejects active execution identity that has no matching durable receipt', async () => {
    const runtime = await fixture();
    try {
      const submitted = await appendAndProject(
        runtime,
        runtime.initial,
        executionEvent(runtime.executionId, 'execution_submitted', 1),
      );
      await expect(runtime.snapshots.storeGoalRuntimeSnapshot({
        projection: {
          ...submitted.projection,
          activeExecutionId: 'not-a-real-execution',
        },
        lastEventSequence: submitted.sequence,
        updatedAt: '2026-09-21T14:00:02.000Z',
      })).rejects.toMatchObject({
        reason: 'invalid_projection',
        message: expect.stringContaining('receipt'),
      });
    } finally {
      runtime.database.close();
    }
  });

  it('atomically appends worker_lost only while the probed runtime fence is still current', async () => {
    const runtime = await fixture();
    try {
      const running = await storeRunningSnapshot(runtime);
      const workerLost = executionEvent(runtime.executionId, 'worker_lost', 3, {
        blockerKind: 'worker_lost',
        detail: 'restart reconciliation: no_live_worker',
      });

      const committed = await runtime.events.appendGoalRuntimeReconciliationEvent({
        event: workerLost,
        recordedAt: workerLost.occurredAt,
        expectedSnapshotSequence: running.sequence,
        expectedLeaseGeneration: 1,
        expectedLeaseActivitySeq: 0,
        expectedLiveScheduledContinuation: null,
      });

      expect(committed).toMatchObject({
        disposition: 'appended',
        record: { sequence: 3, event: workerLost },
      });
    } finally {
      runtime.database.close();
    }
  });

  it('rejects a duplicate worker_lost retry when the event stream advances after the first commit', async () => {
    const runtime = await fixture();
    try {
      const running = await storeRunningSnapshot(runtime);
      const workerLost = executionEvent(runtime.executionId, 'worker_lost', 3, {
        blockerKind: 'worker_lost',
        detail: 'restart reconciliation: no_live_worker',
      });
      const request = {
        event: workerLost,
        recordedAt: workerLost.occurredAt,
        expectedSnapshotSequence: running.sequence,
        expectedLeaseGeneration: 1,
        expectedLeaseActivitySeq: 0,
        expectedLiveScheduledContinuation: null,
      } as const;

      await expect(runtime.events.appendGoalRuntimeReconciliationEvent(request)).resolves.toMatchObject({
        disposition: 'appended',
        record: { event: workerLost },
      });

      const heartbeat = executionEvent(runtime.executionId, 'execution_heartbeat', 4);
      await runtime.events.appendGoalRuntimeEvent({
        event: heartbeat,
        recordedAt: heartbeat.occurredAt,
      });

      await expect(runtime.events.appendGoalRuntimeReconciliationEvent(request)).resolves.toEqual({
        disposition: 'concurrent_change',
        reason: 'event_stream_advanced',
      });
    } finally {
      runtime.database.close();
    }
  });

  it('does not append worker_lost when the event stream advances after the liveness probe', async () => {
    const runtime = await fixture();
    try {
      const running = await storeRunningSnapshot(runtime);
      await runtime.events.appendGoalRuntimeEvent({
        event: executionEvent(runtime.executionId, 'execution_heartbeat', 3),
        recordedAt: '2026-09-21T14:00:03.000Z',
      });

      const result = await runtime.events.appendGoalRuntimeReconciliationEvent({
        event: executionEvent(runtime.executionId, 'worker_lost', 4, {
          blockerKind: 'worker_lost',
        }),
        recordedAt: '2026-09-21T14:00:04.000Z',
        expectedSnapshotSequence: running.sequence,
        expectedLeaseGeneration: 1,
        expectedLeaseActivitySeq: 0,
        expectedLiveScheduledContinuation: null,
      });

      expect(result).toEqual({
        disposition: 'concurrent_change',
        reason: 'event_stream_advanced',
      });
      expect((await runtime.events.listGoalRuntimeEvents({ goalId: 'goal-1', limit: 10 }))
        .some((entry) => entry.event.type === 'worker_lost')).toBe(false);
    } finally {
      runtime.database.close();
    }
  });

  it('does not append worker_lost when lease generation rotates after the liveness probe', async () => {
    const runtime = await fixture();
    try {
      const running = await storeRunningSnapshot(runtime);
      const takeover = await runtime.goals.acquire({
        goalId: 'ignored-for-existing-goal',
        workspaceId: 'workspace-1',
        goalKey: 'runtime-snapshots',
        ownerClientId: 'client-2',
        ownerSessionId: 'session-2',
        leaseTokenHash: 'lease-hash-2',
        leaseSeconds: 60,
        now: '2026-09-21T14:02:00.000Z',
      });
      expect(takeover.acquired).toBe(true);
      expect(takeover.goal.leaseGeneration).toBe(2);

      const result = await runtime.events.appendGoalRuntimeReconciliationEvent({
        event: executionEvent(runtime.executionId, 'worker_lost', 3, {
          blockerKind: 'worker_lost',
        }),
        recordedAt: '2026-09-21T14:02:00.000Z',
        expectedSnapshotSequence: running.sequence,
        expectedLeaseGeneration: 1,
        expectedLeaseActivitySeq: 0,
        expectedLiveScheduledContinuation: null,
      });

      expect(result).toEqual({
        disposition: 'concurrent_change',
        reason: 'lease_changed',
      });
      expect((await runtime.events.listGoalRuntimeEvents({ goalId: 'goal-1', limit: 10 }))
        .some((entry) => entry.event.type === 'worker_lost')).toBe(false);
    } finally {
      runtime.database.close();
    }
  });
});
function brokerCapsule(workspaceId: string, capsuleId: string): ContextCapsule {
  return {
    capsuleId,
    schemaVersion: 1,
    audience: 'primary',
    projectId: `project-${workspaceId}`,
    workspaceId,
    executionGeneration: 1,
    delegationDepth: 0,
    objective: 'persist broker snapshot',
    constraints: [],
    authorityActions: ['read'],
    evidenceRefs: [{
      refId: `evidence-${capsuleId}`,
      kind: 'structural',
      workspaceId,
      sourceFingerprint: `sha256:${capsuleId}`,
    }],
    tokenBudget: 1_000,
  };
}

function brokerLease(leaseId: string, workspaceId: string, capsuleId: string): ContextLease {
  return {
    leaseId,
    ownerId: `owner-${leaseId}`,
    workspaceId,
    acquiredAtMs: 1_000,
    capsuleIds: [capsuleId],
    evidenceRefIds: [],
  };
}

describe('SqliteContextBrokerSnapshotRepository', () => {
  it('validates construction arguments and per-call snapshot options', () => {
    const database = new SqliteDatabase(':memory:');
    try {
      expect(() => new SqliteContextBrokerSnapshotRepository(null as never)).toThrow(ContextBrokerValidationError);
      expect(() => new SqliteContextBrokerSnapshotRepository({} as never)).toThrow(/database/);
      expect(() => new SqliteContextBrokerSnapshotRepository(database, null as never)).toThrow(/options must be an object/);
      expect(() => new SqliteContextBrokerSnapshotRepository(database, { now: 'later' as never })).toThrow(/now/);

      const repository = new SqliteContextBrokerSnapshotRepository(database);
      expect(() => repository.load('ws-1', null as never)).toThrow(/options must be an object/);
      expect(() => repository.load('ws-1', [] as never)).toThrow(/options must be an object/);
      expect(() => repository.load('ws-1', { capsules: { maxCapsules: 0 } })).toThrow(/maxCapsules/);
      expect(() => repository.mutate('ws-1', (broker) => broker, null as never))
        .toThrow(/options must be an object/);
      expect(() => repository.mutate('ws-1', (broker) => broker, { leases: { maxLeases: 0 } })).toThrow(/maxLeases/);
      const tooLongWorkspace = 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1);
      expect(() => repository.load(' ')).toThrow(ContextBrokerValidationError);
      expect(() => repository.load(42 as never)).toThrow(ContextBrokerValidationError);
      expect(() => repository.save(tooLongWorkspace, {
        capsules: new ContextCapsuleStore(),
        leases: new ContextLeaseRegistry(),
      })).toThrow(/workspaceId must be at most 128 characters/);
      const emptySnapshot = { capsules: new ContextCapsuleStore(), leases: new ContextLeaseRegistry() };
      expect(() => repository.save('ws-1', emptySnapshot, null as never)).toThrow(/options must be an object/);
      expect(() => repository.save('ws-1', emptySnapshot, { capsules: { maxCapsules: 0 } }))
        .toThrow(/maxCapsules/);
      expect(() => repository.load(tooLongWorkspace)).toThrow(ContextBrokerValidationError);
      expect(() => repository.load(tooLongWorkspace)).toThrow(/workspaceId must be at most 128 characters/);
      expect(() => repository.mutate(tooLongWorkspace, (broker) => broker))
        .toThrow(/workspaceId must be at most 128 characters/);
      expect(() => repository.delete(tooLongWorkspace)).toThrow(/workspaceId must be at most 128 characters/);
      expect(repository.load('w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH))).toBeNull();
    } finally {
      database.close();
    }
  });

  it('enforces configured snapshot capacities on save and restores matching configured options', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const workspaces = new SqliteWorkspaceRepository(database);
      await workspaces.insert({
        id: 'ws-1',
        displayName: 'ws-1',
        rootPath: '/tmp/ws-1',
        realRootPath: '/tmp/ws-1',
        createdAt: now,
      });
      const repository = new SqliteContextBrokerSnapshotRepository(database);
      const count = 1_001;
      const capsules = new ContextCapsuleStore({ maxCapsules: count });
      const leases = new ContextLeaseRegistry({ maxLeases: count });
      for (let index = 0; index < count; index += 1) {
        const capsuleId = `cap-${String(index).padStart(4, '0')}`;
        capsules.put(brokerCapsule('ws-1', capsuleId));
        leases.acquire(brokerLease(`lease-${String(index).padStart(4, '0')}`, 'ws-1', capsuleId));
      }
      const snapshot = { capsules, leases };

      expect(() => repository.save('ws-1', snapshot)).toThrow(/maxCapsules 1000/);
      expect(() => repository.save('ws-1', snapshot, { capsules: { maxCapsules: count } }))
        .toThrow(/maxLeases 1000/);
      expect(repository.load('ws-1')).toBeNull();

      repository.save('ws-1', snapshot, {
        capsules: { maxCapsules: count },
        leases: { maxLeases: count },
      });
      expect(() => repository.load('ws-1')).toThrow(/capacity/);
      const restored = repository.load('ws-1', {
        capsules: { maxCapsules: count },
        leases: { maxLeases: count },
      });
      expect(restored?.capsules.list()).toHaveLength(count);
      expect(restored?.leases.list()).toHaveLength(count);
      expect(repository.mutate(
        'ws-1',
        (broker) => broker.capsules.get('cap-0000')?.capsuleId,
        { capsules: { maxCapsules: count }, leases: { maxLeases: count } },
      )).toBe('cap-0000');
    } finally {
      database.close();
    }
  });

  it('persists workspace-scoped snapshots across reopen, replaces them atomically and refuses foreign rows', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'unified-mpc-broker-snapshot-'));
    const filename = path.join(root, 'state.sqlite');
    try {
      const database = new SqliteDatabase(filename);
      const workspaces = new SqliteWorkspaceRepository(database);
      for (const workspaceId of ['ws-1', 'ws-2']) {
        await workspaces.insert({
          id: workspaceId,
          displayName: workspaceId,
          rootPath: path.join(root, workspaceId),
          realRootPath: path.join(root, workspaceId),
          createdAt: now,
        });
      }
      const repository = new SqliteContextBrokerSnapshotRepository(database, {
        now: (): Date => new Date('2026-12-22T04:00:00.000Z'),
      });
      const capsules = new ContextCapsuleStore();
      capsules.put(brokerCapsule('ws-1', 'cap-a'));
      capsules.put(brokerCapsule('ws-2', 'cap-b'));
      const leases = new ContextLeaseRegistry();
      leases.acquire(brokerLease('lease-1', 'ws-1', 'cap-a'));
      leases.acquire(brokerLease('lease-2', 'ws-2', 'cap-b'));
      repository.save('ws-1', { capsules, leases });
      repository.save('ws-2', { capsules, leases });

      const replacementCapsules = new ContextCapsuleStore();
      replacementCapsules.put(brokerCapsule('ws-1', 'cap-new'));
      const replacementLeases = new ContextLeaseRegistry();
      replacementLeases.acquire(brokerLease('lease-new', 'ws-1', 'cap-new'));
      repository.save('ws-1', { capsules: replacementCapsules, leases: replacementLeases });

      expect(database.connection.prepare(
        'SELECT workspace_id, updated_at FROM context_broker_snapshots ORDER BY workspace_id',
      ).all()).toEqual([
        { workspace_id: 'ws-1', updated_at: '2026-12-22T04:00:00.000Z' },
        { workspace_id: 'ws-2', updated_at: '2026-12-22T04:00:00.000Z' },
      ]);
      database.close();

      const reopened = new SqliteDatabase(filename);
      try {
        const restoredRepository = new SqliteContextBrokerSnapshotRepository(reopened);
        const restored = restoredRepository.load('ws-1');
        expect(restored).not.toBeNull();
        expect(restored?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-new']);
        expect(restored?.leases.list().map((entry) => entry.leaseId)).toEqual(['lease-new']);
        expect(restoredRepository.load('ws-2')?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-b']);
        expect(restoredRepository.load('missing')).toBeNull();

        reopened.connection.prepare(
          'UPDATE context_broker_snapshots SET snapshot_json = (SELECT snapshot_json FROM context_broker_snapshots WHERE workspace_id = ?) WHERE workspace_id = ?',
        ).run('ws-2', 'ws-1');
        expect(() => restoredRepository.load('ws-1')).toThrow(ContextBrokerSnapshotStoreError);
        expect(() => restoredRepository.load('ws-1')).toThrow(/another workspace/);
        reopened.connection.prepare(
          'UPDATE context_broker_snapshots SET snapshot_json = ? WHERE workspace_id = ?',
        ).run('not json', 'ws-2');
        expect(() => restoredRepository.load('ws-2')).toThrow(ContextBrokerSnapshotStoreError);
        expect(() => restoredRepository.load('ws-2')).toThrow(/not valid JSON/);
        expect(() => restoredRepository.mutate('ws-2', (broker) => broker)).toThrow(ContextBrokerSnapshotStoreError);
        let corruptError: unknown;
        try {
          restoredRepository.load('ws-2');
        } catch (error) {
          corruptError = error;
        }
        expect(corruptError).not.toBeInstanceOf(TypeError);
        expect(corruptError).not.toBeInstanceOf(RangeError);
        expect(() => restoredRepository.load(' ')).toThrow(/workspaceId/);
        expect(() => restoredRepository.delete('')).toThrow(/workspaceId/);
        expect(restoredRepository.delete('ws-1')).toBe(true);
        expect(restoredRepository.delete('ws-1')).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('mutates durable broker state atomically and rolls back failed callbacks', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'unified-mpc-broker-mutate-'));
    const filename = path.join(root, 'state.sqlite');
    try {
      const database = new SqliteDatabase(filename);
      const workspaces = new SqliteWorkspaceRepository(database);
      for (const workspaceId of ['ws-1', 'ws-2']) {
        await workspaces.insert({
          id: workspaceId,
          displayName: workspaceId,
          rootPath: path.join(root, workspaceId),
          realRootPath: path.join(root, workspaceId),
          createdAt: now,
        });
      }
      const repository = new SqliteContextBrokerSnapshotRepository(database);
      repository.mutate('ws-1', (broker) => broker.capsules.put(brokerCapsule('ws-1', 'cap-1')));
      const child = repository.mutate('ws-1', (broker) => broker.delegate('cap-1', {
        capsuleId: 'cap-2',
        delegationId: 'del-1',
        objective: 'review child work',
        authorityActions: ['read'],
        evidenceRefIds: ['evidence-cap-1'],
        tokenBudget: 400,
      }));
      expect(child.parentCapsuleId).toBe('cap-1');
      repository.mutate('ws-1', (broker) => broker.leases.acquire(brokerLease('lease-1', 'ws-1', 'cap-1')));
      expect(() => repository.mutate('ws-1', (broker) => {
        broker.capsules.put(brokerCapsule('ws-1', 'cap-rolled-back'));
        broker.leases.acquire(brokerLease('lease-rolled-back', 'ws-1', 'cap-rolled-back'));
        throw new Error('boom');
      })).toThrow('boom');
      expect(() => repository.mutate('ws-2', (broker) => {
        broker.capsules.put(brokerCapsule('ws-2', 'cap-b-1'));
        broker.capsules.put(brokerCapsule('ws-2', 'cap-b-2'));
      }, { capsules: { maxCapsules: 1 } })).toThrow(/capacity/);
      expect(() => repository.mutate('ws-1', () => {
        throw new TypeError('caller validation stays typed');
      })).toThrow(TypeError);
      expect(() => repository.mutate('ws-1', null as never)).toThrow(ContextBrokerValidationError);
      expect(() => repository.mutate('ws-1', 'not-a-function' as never)).toThrow(ContextBrokerValidationError);
      expect(repository.load('ws-2')).toBeNull();
      expect(repository.mutate('ws-2', (broker) => broker.capsules.put(brokerCapsule('ws-2', 'cap-b')), {
        capsules: { maxCapsules: 1 },
      }).capsuleId).toBe('cap-b');
      database.close();

      const reopened = new SqliteDatabase(filename);
      try {
        const restored = new SqliteContextBrokerSnapshotRepository(reopened);
        const broker = restored.load('ws-1');
        expect(broker?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-1', 'cap-2']);
        expect(broker?.leases.list().map((lease) => lease.leaseId)).toEqual(['lease-1']);
        expect(restored.load('ws-2')?.capsules.list().map((capsule) => capsule.capsuleId)).toEqual(['cap-b']);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
