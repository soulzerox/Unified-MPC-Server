import { describe, expect, it } from 'vitest';
import {
  computeApprovalActionFingerprint,
  type ApprovalRequestStorePort,
} from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  ApprovalRequestService,
  type ApprovalLifecycleEvent,
  type CreateApprovalRequestInput,
} from './approval-request-service.js';

const WORKSPACE = 'ws-approval-service';
const NOW = 1_780_000_000_000;

function scope(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId: WORKSPACE, goalId: 'goal-1', executionGeneration: 2 },
    ...overrides,
  };
}

function frozenAction(): Record<string, unknown> {
  return { tool: 'delete', paths: ['dist/a.js'], cwd: '/srv/ws' };
}

function createInput(overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
  return {
    id: 'ap-1',
    workspaceId: WORKSPACE,
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenAction: frozenAction(),
    scope: scope(),
    effectSummary: 'Deletes dist/a.js inside the workspace.',
    consequenceSummary: 'The generated file no longer exists.',
    declineEffect: 'The cleanup step is skipped.',
    now: NOW,
    ttlMs: 900_000,
    ...overrides,
  };
}

async function setup(): Promise<{
  database: SqliteDatabase;
  store: ApprovalRequestStorePort;
  service: ApprovalRequestService;
}> {
  const database = new SqliteDatabase(':memory:');
  await new SqliteWorkspaceRepository(database).insert({
    id: WORKSPACE,
    displayName: 'Approval service workspace',
    rootPath: '/srv/unified-mpc/approval',
    realRootPath: '/srv/unified-mpc/approval',
    createdAt: '2026-10-29T00:00:00.000Z',
    lifecycleKind: 'goal',
  });
  const store = new SqliteApprovalRequestRepository(database);
  return { database, store, service: new ApprovalRequestService(store) };
}

describe('ApprovalRequestService (#19 phase 2)', () => {
  it('requests approval with a computed fingerprint and canonical persisted JSON', async (): Promise<void> => {
    const { store, service } = await setup();
    const created = await service.requestApproval(createInput());
    expect(created).toEqual({
      approvalId: 'ap-1',
      actionFingerprint: computeApprovalActionFingerprint(frozenAction()),
    });
    const stored = await store.getById('ap-1');
    expect(stored).toMatchObject({
      state: 'pending',
      createdAt: NOW,
      expiresAt: NOW + 900_000,
      frozenActionJson: '{"cwd":"/srv/ws","paths":["dist/a.js"],"tool":"delete"}',
    });
    expect(stored?.scopeJson).toBe(
      '{"action":"delete","context":{"executionGeneration":2,"goalId":"goal-1","workspaceId":"ws-approval-service"},"principal":{"id":"agent-1","kind":"agent"},"resource":{"id":"dist/a.js","kind":"file"}}',
    );
  });

  it('persists the bounded trace id and carries it on lifecycle events (#136)', async (): Promise<void> => {
    const { store } = await setup();
    const events: ApprovalLifecycleEvent[] = [];
    const service = new ApprovalRequestService(store, {
      eventSink: { record(event): void { events.push(event); } },
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await expect(service.requestApproval(createInput({ traceId }))).resolves.toMatchObject({ approvalId: 'ap-1' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ traceId });
    expect(events[0]).toMatchObject({ type: 'requested', approvalId: 'ap-1', traceId });
    await expect(service.listPendingRequests({ workspaceId: WORKSPACE, now: NOW + 10 }))
      .resolves.toMatchObject({ ok: true, requests: [{ requestId: 'ap-1', traceId }] });
    await expect(service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: computeApprovalActionFingerprint(frozenAction()),
      now: NOW + 10,
    })).resolves.toMatchObject({ ok: true, description: { requestId: 'ap-1', traceId } });
    await expect(service.requestApproval(createInput({
      id: 'ap-2',
      traceId: 'not-a-trace-id',
    }))).resolves.toBeNull();
    await expect(store.getById('ap-2')).resolves.toBeNull();
  });

  it('passes recorded blast-radius, reversibility and safeguard analysis through to the stored request', async (): Promise<void> => {
    const { service, store } = await setup();
    const analysis = {
      blastRadius: ['dist/a.js (inside the workspace)'],
      reversibility: { canUndo: false, summary: 'Generated output can be rebuilt.' },
      safeguards: ['Goal Workspace checkpoint'],
    };
    await expect(service.requestApproval(createInput(analysis))).resolves.toEqual({
      approvalId: 'ap-1',
      actionFingerprint: computeApprovalActionFingerprint(frozenAction()),
    });
    await expect(store.getById('ap-1')).resolves.toMatchObject(analysis);
  });

  it('is key-order independent: reordered frozen actions share one fingerprint', async (): Promise<void> => {
    const { service } = await setup();
    const first = await service.requestApproval(createInput());
    const second = await service.requestApproval(createInput({
      id: 'ap-2',
      frozenAction: { cwd: '/srv/ws', paths: ['dist/a.js'], tool: 'delete' },
    }));
    expect(first?.actionFingerprint).toBe(second?.actionFingerprint);
  });

  it('executes an approved action once when frozen action and scope still match', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 10))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(service.decideApproval('ap-1', 'approved', NOW + 20)).resolves.toBe(true);
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: true });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'consumed', consumedAt: NOW + 30 });
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 40))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
  });

  it('refuses a mutated frozen action by fingerprint and leaves the approval unconsumed', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);
    await expect(service.executeApproved(
      'ap-1',
      { tool: 'delete', paths: ['dist/a.js', 'dist/b.js'], cwd: '/srv/ws' },
      scope(),
      NOW + 30,
    )).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 40))
      .resolves.toEqual({ ok: true });
  });

  it('refuses scope drift through the gate without consuming', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);
    await expect(service.executeApproved(
      'ap-1', frozenAction(), scope({ context: { workspaceId: 'ws-other', goalId: 'goal-1', executionGeneration: 2 } }), NOW + 30,
    )).resolves.toEqual({ ok: false, reason: 'workspace-mismatch' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
  });

  it('consumes by presented fingerprint once and refuses drift or incoherent stored scope', async (): Promise<void> => {
    const { store, service } = await setup();
    const created = await service.requestApproval(createInput());
    if (created === null) throw new Error('creation refused');
    await service.decideApproval('ap-1', 'approved', NOW + 20);
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
      attempt: scope({ context: { workspaceId: 'ws-other', goalId: 'goal-1', executionGeneration: 2 } }),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'workspace-mismatch' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: `sha256:${'b'.repeat(64)}`,
      attempt: scope(),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
      attempt: scope(),
      now: NOW + 30,
    })).resolves.toEqual({ ok: true });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'consumed', consumedAt: NOW + 30 });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-1',
      actionFingerprint: created.actionFingerprint,
      attempt: scope(),
      now: NOW + 40,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-missing',
      actionFingerprint: created.actionFingerprint,
      attempt: scope(),
      now: NOW + 40,
    })).resolves.toEqual({ ok: false, reason: 'not-found' });

    for (const [id, context, goalId] of [
      ['ap-incoherent-ws', { workspaceId: 'ws-other', goalId: 'goal-1', executionGeneration: 2 }, 'goal-1'],
      ['ap-incoherent-goal', { workspaceId: WORKSPACE, goalId: 'goal-other', executionGeneration: 2 }, 'goal-1'],
    ] as const) {
      const legacy = await service.requestApproval(createInput({
        id,
        goalId,
        scope: scope({ context }),
      }));
      if (legacy === null) throw new Error('creation refused');
      await service.decideApproval(id, 'approved', NOW + 20);
      await expect(service.consumeApprovedByFingerprint({
        approvalId: id,
        actionFingerprint: legacy.actionFingerprint,
        attempt: scope({ context }),
        now: NOW + 30,
      })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
      await expect(store.getById(id)).resolves.toMatchObject({ state: 'approved', consumedAt: null });
    }
  });

  it('checks input, state and fingerprint before the stored record/scope coherence back-stop', async (): Promise<void> => {
    const { store, service } = await setup();
    const incoherentContext = { workspaceId: 'ws-other', goalId: 'goal-1', executionGeneration: 2 };
    const pending = await service.requestApproval(createInput({
      id: 'ap-incoherent-pending',
      goalId: 'goal-1',
      scope: scope({ context: incoherentContext }),
    }));
    if (pending === null) throw new Error('creation refused');
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-incoherent-pending',
      actionFingerprint: pending.actionFingerprint,
      attempt: scope({ context: incoherentContext }),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });

    const approved = await service.requestApproval(createInput({
      id: 'ap-incoherent-approved',
      goalId: 'goal-1',
      scope: scope({ context: incoherentContext }),
    }));
    if (approved === null) throw new Error('creation refused');
    await service.decideApproval('ap-incoherent-approved', 'approved', NOW + 20);
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-incoherent-approved',
      actionFingerprint: `sha256:${'b'.repeat(64)}`,
      attempt: scope({ context: incoherentContext }),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-incoherent-approved',
      actionFingerprint: 'bad',
      attempt: scope({ context: incoherentContext }),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-missing-malformed',
      actionFingerprint: 'bad',
      attempt: scope(),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(service.consumeApprovedByFingerprint({
      approvalId: 'ap-incoherent-approved',
      actionFingerprint: approved.actionFingerprint,
      attempt: scope({ context: incoherentContext }),
      now: NOW + 30,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(store.getById('ap-incoherent-approved')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
  });

  it('fails closed on non-JSON frozen actions, bad ttl/clock, and unknown workspaces', async (): Promise<void> => {
    const { service } = await setup();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(service.requestApproval(createInput({ frozenAction: circular }))).resolves.toBeNull();
    await expect(service.requestApproval(createInput({ frozenAction: { paths: [10n] } }))).resolves.toBeNull();
    for (const ttlMs of [0, -1, 1.5, 1e21, 86_400_001]) {
      await expect(service.requestApproval(createInput({ ttlMs }))).resolves.toBeNull();
    }
    await expect(service.requestApproval(createInput({ now: -5 }))).resolves.toBeNull();
    await expect(service.requestApproval(createInput({ workspaceId: 'forged-ws' }))).resolves.toBeNull();

    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);
    await expect(service.executeApproved('ap-1', circular, scope(), NOW + 30))
      .resolves.toEqual({ ok: false, reason: 'malformed-request' });
  });

  it('fails closed on store errors and invalid swept counts without leaking them', async (): Promise<void> => {
    const throwingStore: ApprovalRequestStorePort = {
      createPending: async (): Promise<boolean> => {
        throw new Error('db down token=secret');
      },
      getById: async (): Promise<null> => {
        throw new Error('db down token=secret');
      },
      decide: async (): Promise<boolean> => {
        throw new Error('db down token=secret');
      },
      cancel: async (): Promise<boolean> => {
        throw new Error('db down token=secret');
      },
      cancelForGoal: async (): Promise<readonly string[]> => {
        throw new Error('db down token=secret');
      },
      consume: async (): Promise<boolean> => {
        throw new Error('db down token=secret');
      },
      expirePending: async (): Promise<readonly string[]> => {
        throw new Error('db down token=secret');
      },
      listPendingIds: async (): Promise<readonly string[]> => {
        throw new Error('db down token=secret');
      },
    };
    const service = new ApprovalRequestService(throwingStore);
    await expect(service.requestApproval(createInput())).resolves.toBeNull();
    await expect(service.decideApproval('ap-1', 'approved', NOW + 10)).resolves.toBe(false);
    await expect(service.expirePendingApprovals(WORKSPACE, NOW + 10)).resolves.toEqual([]);
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 10))
      .resolves.toEqual({ ok: false, reason: 'store-failed' });
    await expect(service.cancelApproval(WORKSPACE, 'ap-1', NOW + 10)).resolves.toBe(false);
    await expect(service.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: 'goal-1', now: NOW + 10 }))
      .resolves.toEqual([]);

    const lyingStore: ApprovalRequestStorePort = {
      ...throwingStore,
      expirePending: async (): Promise<readonly string[]> => -1 as unknown as readonly string[],
    };
    await expect(new ApprovalRequestService(lyingStore).expirePendingApprovals(WORKSPACE, NOW + 10)).resolves.toEqual([]);
  });

  it('refuses a store that cannot cancel a goal instead of silently cancelling nothing', async (): Promise<void> => {
    const store = { cancel: async (): Promise<boolean> => false } as unknown as ApprovalRequestStorePort;
    expect(() => new ApprovalRequestService(store)).toThrow(TypeError);
  });

  it('cancels an approved request so the execution gate refuses it', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await expect(service.decideApproval('ap-1', 'approved', NOW + 10)).resolves.toBe(true);
    await expect(service.cancelApproval(WORKSPACE, 'ap-1', NOW + 20)).resolves.toBe(true);
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'cancelled' });
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(service.cancelApproval(WORKSPACE, 'ap-1', NOW + 40)).resolves.toBe(false);
    await expect(service.cancelApproval(WORKSPACE, '', NOW + 40)).resolves.toBe(false);
  });

  it('refuses to cancel another workspace\'s grant and leaves a stale pending row for the sweep', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await expect(service.cancelApproval('ws-other', 'ap-1', NOW + 20)).resolves.toBe(false);
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'pending' });

    await expect(service.cancelApproval(WORKSPACE, 'ap-1', NOW + 900_000)).resolves.toBe(false);
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'pending', decidedAt: null });
    await expect(service.expirePendingApprovals(WORKSPACE, NOW + 900_000)).resolves.toEqual(['ap-1']);
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'expired' });
  });

  it('cancels every live grant of one goal and nothing outside it', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await service.requestApproval(createInput({ id: 'ap-2', goalId: 'goal-2' }));
    await service.requestApproval(createInput({ id: 'ap-3' }));
    await service.decideApproval('ap-1', 'approved', NOW + 10);
    await service.decideApproval('ap-3', 'approved', NOW + 10);
    await service.executeApproved('ap-3', frozenAction(), scope(), NOW + 20);

    await expect(service.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: 'goal-1', now: NOW + 30 }))
      .resolves.toEqual(['ap-1']);
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'cancelled', decidedAt: NOW + 10 });
    await expect(store.getById('ap-2')).resolves.toMatchObject({ state: 'pending' });
    await expect(store.getById('ap-3')).resolves.toMatchObject({ state: 'consumed' });

    await expect(service.cancelGoalApprovals({ workspaceId: 'ws-other', goalId: 'goal-2', now: NOW + 40 }))
      .resolves.toEqual([]);
    await expect(store.getById('ap-2')).resolves.toMatchObject({ state: 'pending' });
    await expect(service.cancelGoalApprovals({ workspaceId: WORKSPACE, goalId: 'goal-1', now: NOW + 50 }))
      .resolves.toEqual([]);
  });

  it('describes a pending request by exact id + fingerprint and refuses mismatches without writing', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    const fingerprint = computeApprovalActionFingerprint(frozenAction());

    const described = await service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      now: NOW + 10,
    });
    expect(described.ok).toBe(true);
    if (!described.ok) throw new Error('unreachable');
    expect(described.description).toMatchObject({
      requestId: 'ap-1',
      workspaceId: WORKSPACE,
      actionFingerprint: fingerprint,
    });
    expect(described.description.presentation).toContain('Deletes dist/a.js inside the workspace.');
    expect(described.description.presentationRequest).toMatchObject({
      requestId: 'ap-1',
      effectSummary: 'Deletes dist/a.js inside the workspace.',
    });
    expect(described.description.presentationRequest).not.toHaveProperty('actionFingerprint');
    expect(described.description.presentationRequest).not.toHaveProperty('scopeJson');
    expect(JSON.stringify(described.description.presentationRequest)).not.toContain(fingerprint);

    const wrongFingerprint = computeApprovalActionFingerprint({ tool: 'delete', paths: ['dist/b.js'] });
    await expect(service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: wrongFingerprint,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    await expect(service.describeApprovalDecision({
      approvalId: 'missing',
      actionFingerprint: fingerprint,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'not-found' });
    await expect(service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      now: NOW + 900_000,
    })).resolves.toEqual({ ok: false, reason: 'expired' });
    await expect(service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: 'bad',
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });

    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-1',
      actionFingerprint: wrongFingerprint,
      decision: 'approve',
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      decision: 'approve',
      now: NOW + 900_000,
    })).resolves.toEqual({ ok: false, reason: 'expired' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'pending', decidedAt: null });
  });

  it('records an identity-bound decision once and refuses a repeat as not-pending', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    const fingerprint = computeApprovalActionFingerprint(frozenAction());
    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      decision: 'approve',
      now: NOW + 10,
    })).resolves.toEqual({ ok: true, requestId: 'ap-1', state: 'approved' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', decidedAt: NOW + 10 });
    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      decision: 'deny',
      now: NOW + 20,
    })).resolves.toEqual({ ok: false, reason: 'not-pending' });
    await expect(service.describeApprovalDecision({
      approvalId: 'ap-1',
      actionFingerprint: fingerprint,
      now: NOW + 20,
    })).resolves.toEqual({ ok: false, reason: 'not-pending' });
  });

  it('sweeps expired pending approvals and delegates denial once', async (): Promise<void> => {
    const { store, service } = await setup();
    await service.requestApproval(createInput());
    await expect(service.decideApproval('ap-1', 'denied', NOW + 10)).resolves.toBe(true);
    await expect(service.decideApproval('ap-1', 'approved', NOW + 20)).resolves.toBe(false);
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });

    await service.requestApproval(createInput({ id: 'ap-2' }));
    await expect(service.expirePendingApprovals(WORKSPACE, NOW + 900_000)).resolves.toEqual(['ap-2']);
    await expect(store.getById('ap-2')).resolves.toMatchObject({ state: 'expired' });
  });

  it('keeps concurrent pending approvals isolated by exact id and spends each grant once', async (): Promise<void> => {
    const { store, service } = await setup();
    const secondAction = { tool: 'delete', paths: ['dist/b.js'], cwd: '/srv/ws' };
    const secondScope = (): PolicyRequest => scope({ resource: { kind: 'file', id: 'dist/b.js' } });
    await service.requestApproval(createInput());
    await service.requestApproval(createInput({
      id: 'ap-2',
      frozenAction: secondAction,
      scope: secondScope(),
    }));
    expect(await service.listPendingRequests({ workspaceId: WORKSPACE, now: NOW + 10 }))
      .toMatchObject({ ok: true, requests: [{ requestId: 'ap-1' }, { requestId: 'ap-2' }] });

    const secondFingerprint = computeApprovalActionFingerprint(secondAction);
    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-2',
      actionFingerprint: computeApprovalActionFingerprint(frozenAction()),
      decision: 'approve',
      now: NOW + 20,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });

    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-1',
      actionFingerprint: computeApprovalActionFingerprint(frozenAction()),
      decision: 'approve',
      now: NOW + 30,
    })).resolves.toEqual({ ok: true, requestId: 'ap-1', state: 'approved' });
    await expect(store.getById('ap-2')).resolves.toMatchObject({ state: 'pending', decidedAt: null });
    await expect(service.executeApproved('ap-2', secondAction, secondScope(), NOW + 40))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 50))
      .resolves.toEqual({ ok: true });
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 60))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });

    await expect(service.decideApprovalByIdentity({
      approvalId: 'ap-2',
      actionFingerprint: secondFingerprint,
      decision: 'deny',
      now: NOW + 70,
    })).resolves.toEqual({ ok: true, requestId: 'ap-2', state: 'denied' });
    await expect(service.executeApproved('ap-2', secondAction, secondScope(), NOW + 80))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'consumed', consumedAt: NOW + 50 });
    await expect(store.getById('ap-2')).resolves.toMatchObject({ state: 'denied', consumedAt: null });
  });
});
