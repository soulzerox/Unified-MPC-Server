import { describe, expect, it } from 'vitest';
import type {
  ApprovalRequestRecord,
  ApprovalRequestState,
  ApprovalRequestStorePort,
  StoredApprovalRequest,
} from '@unified-mpc/domain';
import type { PolicyRequest } from './policy-engine.js';
import { consumeApprovalForExecution } from './approval-execution-gate.js';

const NOW = 1_780_000_000_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const OTHER_FINGERPRINT = `sha256:${'b'.repeat(64)}`;

function attempt(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 2 },
    ...overrides,
  };
}

function storedRecord(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-1',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenActionJson: '{"tool":"delete","paths":["dist/a.js"]}',
    actionFingerprint: FINGERPRINT,
    scopeJson: JSON.stringify(attempt()),
    effectSummary: 'Deletes dist/a.js inside the workspace.',
    consequenceSummary: 'The generated file no longer exists.',
    declineEffect: 'The cleanup step is skipped.',
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

class FakeStore implements ApprovalRequestStorePort {
  public getCalls = 0;
  public consumeCalls = 0;
  private row: StoredApprovalRequest | null;

  public constructor(record: ApprovalRequestRecord, state: ApprovalRequestState = 'approved') {
    this.row = {
      ...record,
      state,
      decidedAt: state === 'pending' ? null : NOW + 1,
      consumedAt: null,
    };
  }

  public snapshot(): StoredApprovalRequest | null {
    return this.row;
  }

  public async createPending(_record: ApprovalRequestRecord): Promise<boolean> {
    return false;
  }

  public async listPendingIds(_workspaceId: string): Promise<readonly string[]> {
    return [];
  }

  public async getById(_id: string): Promise<StoredApprovalRequest | null> {
    this.getCalls += 1;
    return this.row;
  }

  public async decide(_id: string, _decision: 'approved' | 'denied', _now: number): Promise<boolean> {
    return false;
  }

  public async cancel(_workspaceId: string, _id: string, _now: number): Promise<boolean> {
    return false;
  }

  public async cancelForGoal(_workspaceId: string, _goalId: string, _now: number): Promise<readonly string[]> {
    return [];
  }

  public async consume(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    this.consumeCalls += 1;
    if (this.row === null || this.row.id !== id || this.row.state !== 'approved'
      || this.row.actionFingerprint !== actionFingerprint || this.row.expiresAt <= now
      || this.row.consumedAt !== null) {
      return false;
    }
    this.row = { ...this.row, state: 'consumed', consumedAt: now };
    return true;
  }

  public async expirePending(): Promise<readonly string[]> {
    return [];
  }
}

describe('consumeApprovalForExecution (#19 execution gate)', () => {
  it('consumes an approved exact-scope attempt exactly once', async (): Promise<void> => {
    const store = new FakeStore(storedRecord());
    const input = { approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10 };
    await expect(consumeApprovalForExecution(store, input)).resolves.toEqual({ ok: true });
    expect(store.snapshot()).toMatchObject({ state: 'consumed', consumedAt: NOW + 10 });
    await expect(consumeApprovalForExecution(store, input)).resolves.toEqual({ ok: false, reason: 'not-approved' });
  });

  it('refuses pending, denied, consumed, and clock-expired approvals without consuming', async (): Promise<void> => {
    for (const state of ['pending', 'denied', 'expired', 'consumed', 'cancelled'] as const) {
      const store = new FakeStore(storedRecord(), state);
      await expect(consumeApprovalForExecution(store, {
        approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
      })).resolves.toEqual({ ok: false, reason: 'not-approved' });
      expect(store.consumeCalls).toBe(0);
    }
    const clockExpired = new FakeStore(storedRecord());
    await expect(consumeApprovalForExecution(clockExpired, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 900_000,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });
    expect(clockExpired.consumeCalls).toBe(0);
  });

  it('refuses fingerprint drift and scope drift without consuming', async (): Promise<void> => {
    const driftedFingerprint = new FakeStore(storedRecord());
    await expect(consumeApprovalForExecution(driftedFingerprint, {
      approvalId: 'ap-1', actionFingerprint: OTHER_FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(driftedFingerprint.consumeCalls).toBe(0);

    const driftedScope = new FakeStore(storedRecord());
    await expect(consumeApprovalForExecution(driftedScope, {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt({ resource: { kind: 'file', id: 'dist/b.js' } }),
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'resource-mismatch' });
    expect(driftedScope.consumeCalls).toBe(0);
  });

  it('refuses every scope drift dimension without consuming (#19 execution gate)', async (): Promise<void> => {
    const drifts: ReadonlyArray<readonly [string, Partial<PolicyRequest>]> = [
      ['principal-mismatch', { principal: { kind: 'agent', id: 'agent-2' } }],
      ['action-mismatch', { action: 'edit' }],
      ['workspace-mismatch', { context: { workspaceId: 'ws-2', goalId: 'goal-1', executionGeneration: 2 } }],
      ['goal-mismatch', { context: { workspaceId: 'ws-1', goalId: 'goal-2', executionGeneration: 2 } }],
      ['generation-mismatch', { context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 3 } }],
      ['malformed-request', { principal: { kind: 'agent', id: ' ' } }],
    ];
    for (const [reason, override] of drifts) {
      const store = new FakeStore(storedRecord());
      await expect(consumeApprovalForExecution(store, {
        approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(override), now: NOW + 10,
      })).resolves.toEqual({ ok: false, reason });
      expect(store.consumeCalls).toBe(0);
    }
  });

  it('refuses a stored row whose id differs from the requested one without consuming (#19 execution gate)', async (): Promise<void> => {
    const store = new FakeStore(storedRecord({ id: 'ap-2' }));
    await expect(consumeApprovalForExecution(store, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    expect(store.consumeCalls).toBe(0);
  });

  it('refuses a stored record whose workspace/goal disagrees with its approved scope context (#19 execution gate)', async (): Promise<void> => {
    for (const record of [
      storedRecord({ workspaceId: 'ws-other' }),
      storedRecord({ goalId: 'goal-other' }),
    ]) {
      const store = new FakeStore(record);
      await expect(consumeApprovalForExecution(store, {
        approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
      })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
      expect(store.consumeCalls).toBe(0);
    }
    const pending = new FakeStore(storedRecord({ workspaceId: 'ws-other' }), 'pending');
    await expect(consumeApprovalForExecution(pending, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });
    const wrongPrint = new FakeStore(storedRecord({ workspaceId: 'ws-other' }));
    await expect(consumeApprovalForExecution(wrongPrint, {
      approvalId: 'ap-1', actionFingerprint: OTHER_FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(wrongPrint.consumeCalls).toBe(0);
  });

  it('fails closed on malformed stored scope, unknown ids, and store errors', async (): Promise<void> => {
    const badScope = new FakeStore(storedRecord({ scopeJson: 'not json' }));
    await expect(consumeApprovalForExecution(badScope, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    expect(badScope.consumeCalls).toBe(0);

    const nullStore: ApprovalRequestStorePort = {
      createPending: async (): Promise<boolean> => false,
      getById: async (): Promise<StoredApprovalRequest | null> => null,
      decide: async (): Promise<boolean> => false,
      cancel: async (): Promise<boolean> => false,
      cancelForGoal: async (): Promise<readonly string[]> => [],
      consume: async (): Promise<boolean> => false,
      expirePending: async (): Promise<readonly string[]> => [],
      listPendingIds: async (): Promise<readonly string[]> => [],
    };
    await expect(consumeApprovalForExecution(nullStore, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'not-found' });

    const throwing: ApprovalRequestStorePort = {
      createPending: async (): Promise<boolean> => false,
      getById: async (): Promise<StoredApprovalRequest | null> => {
        throw new Error('db down token=secret');
      },
      decide: async (): Promise<boolean> => false,
      cancel: async (): Promise<boolean> => false,
      cancelForGoal: async (): Promise<readonly string[]> => [],
      consume: async (): Promise<boolean> => false,
      expirePending: async (): Promise<readonly string[]> => [],
      listPendingIds: async (): Promise<readonly string[]> => [],
    };
    const failed = await consumeApprovalForExecution(throwing, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    });
    expect(failed).toEqual({ ok: false, reason: 'store-failed' });
    expect(Object.keys(failed).sort()).toEqual(['ok', 'reason']);
  });

  it('rejects malformed gate inputs before touching the store', async (): Promise<void> => {
    const store = new FakeStore(storedRecord());
    for (const input of [
      { approvalId: '', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10 },
      { approvalId: 'ap-1', actionFingerprint: 'nope', attempt: attempt(), now: NOW + 10 },
      { approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: -1 },
      { approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: 1e21 },
      { approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: null as never, now: NOW + 10 },
    ]) {
      await expect(consumeApprovalForExecution(store, input)).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    }
    expect(store.getCalls).toBe(0);
    expect(store.consumeCalls).toBe(0);
    const badStore = null as never;
    await expect(consumeApprovalForExecution(badStore, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
  });

  it('treats a lost consume race as not-approved', async (): Promise<void> => {
    const store: ApprovalRequestStorePort = {
      createPending: async (): Promise<boolean> => false,
      getById: async (): Promise<StoredApprovalRequest | null> => ({
        ...storedRecord(), state: 'approved', decidedAt: NOW + 1, consumedAt: null,
      }),
      decide: async (): Promise<boolean> => false,
      cancel: async (): Promise<boolean> => false,
      cancelForGoal: async (): Promise<readonly string[]> => [],
      consume: async (): Promise<boolean> => false,
      expirePending: async (): Promise<readonly string[]> => [],
      listPendingIds: async (): Promise<readonly string[]> => [],
    };
    await expect(consumeApprovalForExecution(store, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });
  });
});
