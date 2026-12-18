import { describe, expect, it } from 'vitest';
import type { ApprovalRequestStorePort } from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  ApprovalRequestService,
  isLiveApprovalGoalStatus,
  type ApprovalGoalLivenessPort,
  type CreateApprovalRequestInput,
} from './approval-request-service.js';

const WORKSPACE = 'ws-approval-liveness';
const NOW = 1_780_000_000_000;
const GOAL = 'goal-1';

function scope(workspaceId = WORKSPACE, goalId = GOAL): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId, goalId, executionGeneration: 2 },
  };
}

function frozenAction(): Record<string, unknown> {
  return { tool: 'delete', paths: ['dist/a.js'], cwd: '/srv/ws' };
}

function createInput(overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
  return {
    id: 'ap-1',
    workspaceId: WORKSPACE,
    goalId: GOAL,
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

class RecordingLiveness implements ApprovalGoalLivenessPort {
  public readonly calls: Array<{ workspaceId: string; goalId: string }> = [];
  public live = true;
  public throwOnRead = false;

  public async isGoalLive(workspaceId: string, goalId: string): Promise<boolean> {
    this.calls.push({ workspaceId, goalId });
    if (this.throwOnRead) throw new Error('goal store down');
    return this.live;
  }
}

async function setup(liveness?: ApprovalGoalLivenessPort): Promise<{
  store: ApprovalRequestStorePort;
  service: ApprovalRequestService;
}> {
  const database = new SqliteDatabase(':memory:');
  await new SqliteWorkspaceRepository(database).insert({
    id: WORKSPACE,
    displayName: 'Approval liveness workspace',
    rootPath: '/srv/unified-mpc/approval-liveness',
    realRootPath: '/srv/unified-mpc/approval-liveness',
    createdAt: '2026-10-29T00:00:00.000Z',
    lifecycleKind: 'goal',
  });
  const store = new SqliteApprovalRequestRepository(database);
  return {
    store,
    service: new ApprovalRequestService(store, liveness === undefined ? {} : { goalLiveness: liveness }),
  };
}

describe('ApprovalRequestService goal-liveness fence (#19 §13)', () => {
  it('treats only an active goal as live; blocked is terminal like the rest', (): void => {
    // `blocked` is a GoalTerminalStatus: a goal that blocked is finished, and
    // finish_goal('blocked') revokes its approvals the same way cancellation does.
    expect(isLiveApprovalGoalStatus('active')).toBe(true);
    for (const status of ['blocked', 'completed', 'failed', 'cancelled'] as const) {
      expect(isLiveApprovalGoalStatus(status)).toBe(false);
    }
  });

  it('spends an approval whose goal is still live', async (): Promise<void> => {
    const liveness = new RecordingLiveness();
    const { store, service } = await setup(liveness);
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);

    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: true });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'consumed', consumedAt: NOW + 30 });
    expect(liveness.calls).toEqual([{ workspaceId: WORKSPACE, goalId: GOAL }]);
  });

  it('refuses a spend whose goal went terminal after approval and leaves the row unconsumed', async (): Promise<void> => {
    // The race #19 §13 cares about: a request admitted just before cancellation can
    // land after the revocation sweep, so the approval row alone is not authority.
    const liveness = new RecordingLiveness();
    const { store, service } = await setup(liveness);
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);

    liveness.live = false;
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: false, reason: 'not-approved' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
  });

  it('fails closed when the liveness read throws, without consuming', async (): Promise<void> => {
    const liveness = new RecordingLiveness();
    const { store, service } = await setup(liveness);
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);

    liveness.throwOnRead = true;
    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: false, reason: 'store-failed' });
    await expect(store.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
  });

  it('does not consult liveness for an approval that names no goal', async (): Promise<void> => {
    const liveness = new RecordingLiveness();
    liveness.live = false;
    const { service } = await setup(liveness);
    const noGoalScope: PolicyRequest = {
      principal: { kind: 'agent', id: 'agent-1' },
      action: 'delete',
      resource: { kind: 'file', id: 'dist/a.js' },
      context: { workspaceId: WORKSPACE, executionGeneration: 2 },
    };
    const { goalId: _dropped, ...noGoal } = createInput({ scope: noGoalScope });
    await service.requestApproval(noGoal);
    await service.decideApproval('ap-1', 'approved', NOW + 20);

    await expect(service.executeApproved('ap-1', frozenAction(), noGoalScope, NOW + 30))
      .resolves.toEqual({ ok: true });
    expect(liveness.calls).toEqual([]);
  });

  it('keeps the pre-fence behaviour when no liveness port is configured', async (): Promise<void> => {
    const { service } = await setup();
    await service.requestApproval(createInput());
    await service.decideApproval('ap-1', 'approved', NOW + 20);

    await expect(service.executeApproved('ap-1', frozenAction(), scope(), NOW + 30))
      .resolves.toEqual({ ok: true });
  });

  it('rejects a liveness port without isGoalLive at construction', async (): Promise<void> => {
    const { store } = await setup();
    expect(() => new ApprovalRequestService(store, {
      goalLiveness: {} as ApprovalGoalLivenessPort,
    })).toThrow(TypeError);
  });
});
