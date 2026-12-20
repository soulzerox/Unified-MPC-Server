import { describe, expect, it } from 'vitest';
import type {
  ApprovalRequestRecord,
  ApprovalRequestStorePort,
  StoredApprovalRequest,
} from '@unified-mpc/domain';
import { ApprovalRequestService } from './approval-request-service.js';

const NOW = 1_780_000_000_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;

function record(overrides: Partial<StoredApprovalRequest> = {}): StoredApprovalRequest {
  return {
    id: 'AP-7F2C',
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
    state: 'pending',
    decidedAt: null,
    consumedAt: null,
    ...overrides,
  };
}

class FakeStore implements ApprovalRequestStorePort {
  public readonly rows = new Map<string, StoredApprovalRequest>();
  public pendingIds: string[] = [];
  public listCalls: string[] = [];
  public failGetIds: string[] = [];
  public failList = false;
  /** Set to a non-array to simulate a store that answers the wrong shape. */
  public listResult: unknown = undefined;

  public async createPending(_record: ApprovalRequestRecord): Promise<boolean> {
    return false;
  }

  public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
    this.listCalls.push(workspaceId);
    if (this.failList) throw new Error('boom');
    return (this.listResult ?? this.pendingIds) as readonly string[];
  }

  public async getById(id: string): Promise<StoredApprovalRequest | null> {
    if (this.failGetIds.includes(id)) throw new Error('boom');
    return this.rows.get(id) ?? null;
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
}

function serviceWith(rows: readonly StoredApprovalRequest[]): { service: ApprovalRequestService; store: FakeStore } {
  const store = new FakeStore();
  for (const row of rows) store.rows.set(row.id, row);
  store.pendingIds = rows.map((row) => row.id);
  return { service: new ApprovalRequestService(store), store };
}

describe('listing a workspace approval inbox (#19 §15)', () => {
  it('renders the pending requests in store order', async () => {
    const { service, store } = serviceWith([
      record({ id: 'AP-2', effectSummary: 'Deletes build output.', createdAt: NOW - 500 }),
      record({ id: 'AP-1', effectSummary: 'Rewrites one branch.', createdAt: NOW - 900 }),
    ]);
    const result = await service.listPendingRequests({ workspaceId: 'ws-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.requests.map((request) => request.requestId)).toEqual(['AP-2', 'AP-1']);
    expect(result.requests[0]?.expiresAt).toBe(NOW + 60_000);
    expect(result.requests[0]?.presentation).toContain('Deletes build output.');
    expect(result.requests[0]?.presentation).toContain('Approve AP-2');
    expect(store.listCalls).toEqual(['ws-1']);
  });

  it('reports an empty inbox as an empty list, not a failure', async () => {
    const { service } = serviceWith([]);
    await expect(service.listPendingRequests({ workspaceId: 'ws-1', now: NOW }))
      .resolves.toEqual({ ok: true, requests: [] });
  });

  it('skips a row that vanished, changed workspace, or is no longer pending', async () => {
    const { service, store } = serviceWith([
      record({ id: 'AP-2', workspaceId: 'ws-2' }),
      record({ id: 'AP-3', state: 'approved' }),
      record({ id: 'AP-4' }),
    ]);
    store.pendingIds = ['AP-1', 'AP-2', 'AP-3', 'AP-4'];
    const result = await service.listPendingRequests({ workspaceId: 'ws-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.requests.map((request) => request.requestId)).toEqual(['AP-4']);
  });

  it('keeps an expired row listable, since deciding it refuses', async () => {
    const { service } = serviceWith([record({ id: 'AP-9', expiresAt: NOW - 1 })]);
    const result = await service.listPendingRequests({ workspaceId: 'ws-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.requests.map((request) => request.requestId)).toEqual(['AP-9']);
  });

  it('skips one unreadable row instead of hiding the whole inbox', async () => {
    const { service, store } = serviceWith([record({ id: 'AP-1' }), record({ id: 'AP-2' })]);
    store.failGetIds = ['AP-1'];
    const result = await service.listPendingRequests({ workspaceId: 'ws-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.requests.map((request) => request.requestId)).toEqual(['AP-2']);
  });

  it('fails closed when the listing itself fails or is not a list', async () => {
    const throwing = serviceWith([]);
    throwing.store.failList = true;
    await expect(throwing.service.listPendingRequests({ workspaceId: 'ws-1', now: NOW }))
      .resolves.toEqual({ ok: false, reason: 'store-failed' });

    const malformed = serviceWith([]);
    malformed.store.listResult = { not: 'a list' };
    await expect(malformed.service.listPendingRequests({ workspaceId: 'ws-1', now: NOW }))
      .resolves.toEqual({ ok: false, reason: 'store-failed' });
  });

  it('rejects a malformed request before touching the store', async () => {
    const { service, store } = serviceWith([]);
    for (const input of [
      { workspaceId: '', now: NOW },
      { workspaceId: 'ws-1', now: -1 },
      { workspaceId: 'ws-1', now: 1.5 },
      { workspaceId: 'x'.repeat(129), now: NOW },
    ]) {
      await expect(service.listPendingRequests(input)).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    }
    await expect(service.listPendingRequests(null as never)).resolves.toEqual({ ok: false, reason: 'malformed-request' });
    expect(store.listCalls).toEqual([]);
  });

  it('renders the inbox in the configured presentation locale without touching stored rows', async () => {
    const store = new FakeStore();
    const row = record({ id: 'AP-1' });
    const before = JSON.stringify(row);
    store.rows.set(row.id, row);
    store.pendingIds = [row.id];
    const service = new ApprovalRequestService(store, { presentationLocale: 'th' });
    const result = await service.listPendingRequests({ workspaceId: 'ws-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pending = result.requests[0];
    expect(pending?.presentation.startsWith('ต้องขออนุมัติ — AP-1')).toBe(true);
    expect(pending?.summary.startsWith('ต้องขออนุมัติ — AP-1')).toBe(true);
    expect(pending?.presentation).toContain('Approve AP-1');
    expect(pending?.presentationRequest).toMatchObject({ requestId: 'AP-1', expiresAt: NOW + 60_000 });
    expect(pending?.presentationRequest).not.toHaveProperty('actionFingerprint');
    expect(pending?.presentationRequest).not.toHaveProperty('scopeJson');
    expect(JSON.stringify(pending?.presentationRequest)).not.toContain(FINGERPRINT);
    expect(JSON.stringify(store.rows.get(row.id))).toBe(before);
  });
});
