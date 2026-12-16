import { describe, expect, it } from 'vitest';
import {
  MAX_APPROVAL_HISTORY_ENTRIES,
  type ApprovalRequestRecord,
  type ApprovalRequestStorePort,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import { ApprovalRequestService, type ListApprovalHistoryResult } from './approval-request-service.js';

const NOW = 1_780_000_000_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;

function record(overrides: Partial<StoredApprovalRequest> = {}): StoredApprovalRequest {
  return {
    id: 'ap-1',
    workspaceId: 'ws-1',
    category: 'DESTRUCTIVE_FILE',
    frozenActionJson: '{"tool":"delete_file"}',
    actionFingerprint: FINGERPRINT,
    scopeJson: '{}',
    effectSummary: 'Deletes generated files.',
    consequenceSummary: 'Only dist is affected.',
    declineEffect: 'The cleanup is skipped.',
    createdAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    state: 'approved',
    decidedAt: NOW - 500,
    consumedAt: null,
    ...overrides,
  };
}

/** Store double: every method the port requires, plus a history reader the test can break or omit. */
class FakeStore implements ApprovalRequestStorePort {
  public rows: readonly StoredApprovalRequest[] = [];
  public calls: Array<{ workspaceId: string; limit: number }> = [];
  public fail = false;
  public result: unknown = undefined;
  public listHistory: ApprovalRequestStorePort['listHistory'] = async (workspaceId, limit) => {
    this.calls.push({ workspaceId, limit });
    if (this.fail) throw new Error('boom');
    return (this.result ?? this.rows) as readonly StoredApprovalRequest[];
  };

  public async createPending(_record: ApprovalRequestRecord): Promise<boolean> {
    return false;
  }

  public async getById(): Promise<StoredApprovalRequest | null> {
    return null;
  }

  public async decide(): Promise<boolean> {
    return false;
  }

  public async cancel(): Promise<boolean> {
    return false;
  }

  public async cancelForGoal(): Promise<readonly string[]> {
    return [];
  }

  public async consume(): Promise<boolean> {
    return false;
  }

  public async expirePending(): Promise<readonly string[]> {
    return [];
  }

  public async listPendingIds(): Promise<readonly string[]> {
    return [];
  }
}

async function run(store: FakeStore, input: { workspaceId?: string; now?: number; limit?: number } = {}): Promise<ListApprovalHistoryResult> {
  return await new ApprovalRequestService(store).listApprovalHistory({
    workspaceId: input.workspaceId ?? 'ws-1',
    now: input.now ?? NOW,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
}

describe('approval history', () => {
  it('returns terminal rows as surface facts, without the frozen action or fingerprint', async () => {
    const store = new FakeStore();
    store.rows = [
      record({ id: 'ap-consumed', state: 'consumed', consumedAt: NOW - 100 }),
      record({ id: 'ap-denied', state: 'denied', decidedAt: NOW - 200 }),
    ];
    const listed = await run(store);
    expect(listed).toEqual({
      ok: true,
      rows: [
        {
          requestId: 'ap-consumed',
          state: 'consumed',
          category: 'DESTRUCTIVE_FILE',
          effectSummary: 'Deletes generated files.',
          createdAt: NOW - 1_000,
          expiresAt: NOW + 60_000,
          decidedAt: NOW - 500,
          consumedAt: NOW - 100,
        },
        {
          requestId: 'ap-denied',
          state: 'denied',
          category: 'DESTRUCTIVE_FILE',
          effectSummary: 'Deletes generated files.',
          createdAt: NOW - 1_000,
          expiresAt: NOW + 60_000,
          decidedAt: NOW - 200,
          consumedAt: null,
        },
      ],
    });
    expect(store.calls).toEqual([{ workspaceId: 'ws-1', limit: MAX_APPROVAL_HISTORY_ENTRIES }]);
  });

  it('skips pending, foreign and malformed rows instead of rendering them', async () => {
    const store = new FakeStore();
    store.rows = [
      record({ id: 'ap-pending', state: 'pending', decidedAt: null }),
      record({ id: 'ap-foreign', workspaceId: 'ws-2' }),
      record({ id: 'ap-bad-fingerprint', actionFingerprint: 'sha256:nope' }),
      record({ id: 'ap-ok' }),
    ];
    const listed = await run(store);
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error('unreachable');
    expect(listed.rows.map((row) => row.requestId)).toEqual(['ap-ok']);
  });

  it('refuses malformed asks and unusable limits', async () => {
    const store = new FakeStore();
    await expect(run(store, { workspaceId: '' })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(run(store, { now: -1 })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(run(store, { limit: 0 })).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(run(store, { limit: MAX_APPROVAL_HISTORY_ENTRIES + 1 }))
      .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    expect(store.calls).toEqual([]);
  });

  it('reports a store failure or a missing reader as store-failed, never as empty history', async () => {
    const throwing = new FakeStore();
    throwing.fail = true;
    await expect(run(throwing)).resolves.toEqual({ ok: false, reason: 'store-failed' });

    const wrongShape = new FakeStore();
    wrongShape.result = { rows: [] };
    await expect(run(wrongShape)).resolves.toEqual({ ok: false, reason: 'store-failed' });

    // A store written before history existed must not look like "nothing was decided".
    const withoutReader = new FakeStore();
    withoutReader.listHistory = undefined;
    await expect(run(withoutReader)).resolves.toEqual({ ok: false, reason: 'store-failed' });
  });

  it('passes an explicit limit through to the store', async () => {
    const store = new FakeStore();
    store.rows = [];
    await expect(run(store, { limit: 5 })).resolves.toEqual({ ok: true, rows: [] });
    expect(store.calls).toEqual([{ workspaceId: 'ws-1', limit: 5 }]);
  });
});
