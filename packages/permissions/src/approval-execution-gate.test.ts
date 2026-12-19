import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  type ApprovalRequestRecord,
  type ApprovalRequestState,
  type ApprovalRequestStorePort,
  type ApprovalTargetState,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import type { PolicyRequest } from './policy-engine.js';
import { consumeApprovalForExecution } from './approval-execution-gate.js';

const NOW = 1_780_000_000_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const OTHER_FINGERPRINT = `sha256:${'b'.repeat(64)}`;
const TARGET_STATE: ApprovalTargetState = {
  version: 1,
  algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
  digest: `sha256:${'c'.repeat(64)}`,
  kind: 'filesystem',
};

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
    targetStateRequired: false,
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
  public cancelCalls = 0;
  public cancelApprovedForTargetDrift?: (id: string, actionFingerprint: string, now: number) => Promise<boolean>;
  private row: StoredApprovalRequest | null;

  public constructor(
    record: ApprovalRequestRecord,
    state: ApprovalRequestState = 'approved',
    targetDriftCancel: 'method' | 'missing' | 'throw' = 'method',
  ) {
    this.row = {
      ...record,
      state,
      decidedAt: state === 'pending' ? null : NOW + 1,
      consumedAt: null,
    };
    if (targetDriftCancel === 'method') {
      this.cancelApprovedForTargetDrift = async (
        id: string,
        actionFingerprint: string,
        now: number,
      ): Promise<boolean> => {
        this.cancelCalls += 1;
        if (this.row === null || this.row.id !== id || this.row.actionFingerprint !== actionFingerprint
          || this.row.state !== 'approved' || this.row.consumedAt !== null) {
          return false;
        }
        this.row = { ...this.row, state: 'cancelled', decidedAt: this.row.decidedAt ?? now };
        return true;
      };
    } else if (targetDriftCancel === 'throw') {
      this.cancelApprovedForTargetDrift = async (): Promise<boolean> => {
        this.cancelCalls += 1;
        throw new Error('store exploded');
      };
    }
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

  it('consumes a matching required target state exactly once', async (): Promise<void> => {
    const record = storedRecord({ targetStateRequired: true, targetState: TARGET_STATE });
    const store = new FakeStore(record);
    const input = {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt(),
      targetState: TARGET_STATE,
      now: NOW + 10,
    };
    await expect(consumeApprovalForExecution(store, input)).resolves.toEqual({ ok: true });
    expect(store.snapshot()).toMatchObject({ state: 'consumed', consumedAt: NOW + 10 });
    await expect(consumeApprovalForExecution(store, input)).resolves.toEqual({ ok: false, reason: 'not-approved' });
  });

  it('refuses target drift, atomically cancels the approved row, and executes nothing', async (): Promise<void> => {
    const drifted: Array<Partial<ApprovalTargetState> | undefined> = [
      { digest: `sha256:${'d'.repeat(64)}` },
      { kind: 'git' },
      undefined,
    ];
    for (const change of drifted) {
      const store = new FakeStore(storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }));
      const result = await consumeApprovalForExecution(store, {
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        attempt: attempt(),
        ...(change === undefined ? {} : { targetState: { ...TARGET_STATE, ...change } }),
        now: NOW + 10,
      });
      expect(result).toEqual({ ok: false, reason: 'target-drift', invalidated: true });
      expect(store.consumeCalls).toBe(0);
      expect(store.cancelCalls).toBe(1);
      expect(store.snapshot()).toMatchObject({ state: 'cancelled', consumedAt: null });
      // A second attempt cannot replay the invalidated grant.
      await expect(consumeApprovalForExecution(store, {
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        attempt: attempt(),
        targetState: TARGET_STATE,
        now: NOW + 11,
      })).resolves.toEqual({ ok: false, reason: 'not-approved' });
    }

    // Malformed stored or presented target state is drift, not malformed-request.
    const malformedStored = new FakeStore(storedRecord({
      targetStateRequired: true,
      targetState: { ...TARGET_STATE, digest: 'bad' } as never,
    }));
    await expect(consumeApprovalForExecution(malformedStored, {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt(),
      targetState: TARGET_STATE,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    const malformedPresented = new FakeStore(storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }));
    await expect(consumeApprovalForExecution(malformedPresented, {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt(),
      targetState: { ...TARGET_STATE, extra: true } as never,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'target-drift', invalidated: true });
  });

  it('classifies legacy and not-required bindings correctly', async (): Promise<void> => {
    const legacy = new FakeStore(storedRecord({ targetStateRequired: undefined }));
    await expect(consumeApprovalForExecution(legacy, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    expect(legacy.consumeCalls).toBe(0);

    const notRequired = new FakeStore(storedRecord({ targetStateRequired: false }));
    await expect(consumeApprovalForExecution(notRequired, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: true });

    const unexpectedDigest = new FakeStore(storedRecord({ targetStateRequired: false }));
    await expect(consumeApprovalForExecution(unexpectedDigest, {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt(),
      targetState: TARGET_STATE,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    expect(unexpectedDigest.consumeCalls).toBe(0);
  });

  it('keeps earlier refusal ordering ahead of target drift and fails closed on cancellation store failures', async (): Promise<void> => {
    const fingerprintMismatch = new FakeStore(storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }));
    await expect(consumeApprovalForExecution(fingerprintMismatch, {
      approvalId: 'ap-1',
      actionFingerprint: OTHER_FINGERPRINT,
      attempt: attempt(),
      targetState: TARGET_STATE,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(fingerprintMismatch.cancelCalls).toBe(0);

    const scopeMismatch = new FakeStore(storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }));
    await expect(consumeApprovalForExecution(scopeMismatch, {
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt: attempt({ resource: { kind: 'file', id: 'dist/other.js' } }),
      targetState: TARGET_STATE,
      now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'resource-mismatch' });
    expect(scopeMismatch.cancelCalls).toBe(0);

    const missingMethod = new FakeStore(
      storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }),
      'approved',
      'missing',
    );
    await expect(consumeApprovalForExecution(missingMethod, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'store-failed' });
    expect(missingMethod.consumeCalls).toBe(0);

    const throwing = new FakeStore(
      storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }),
      'approved',
      'throw',
    );
    await expect(consumeApprovalForExecution(throwing, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'store-failed' });
    expect(throwing.consumeCalls).toBe(0);

    // A racing spender consumed first: cancellation reports false and the gate
    // classifies the lost race as not-approved rather than drift.
    const racing = new FakeStore(storedRecord({ targetStateRequired: true, targetState: TARGET_STATE }));
    racing.cancelApprovedForTargetDrift = async (): Promise<boolean> => false;
    await expect(consumeApprovalForExecution(racing, {
      approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: attempt(), now: NOW + 10,
    })).resolves.toEqual({ ok: false, reason: 'not-approved' });
    expect(racing.consumeCalls).toBe(0);
  });
});
