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
  public readonly decisions: Array<{ id: string; decision: 'approved' | 'denied'; now: number }> = [];
  public pendingIds: string[] = [];
  public listCalls: string[] = [];
  public failGet = false;
  public failDecide = false;
  public failList = false;
  public decideResult = true;

  public async createPending(_record: ApprovalRequestRecord): Promise<boolean> {
    return false;
  }

  public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
    this.listCalls.push(workspaceId);
    if (this.failList) throw new Error('boom');
    return this.pendingIds;
  }

  public async getById(id: string): Promise<StoredApprovalRequest | null> {
    if (this.failGet) throw new Error('boom');
    return this.rows.get(id) ?? null;
  }

  public async decide(id: string, decision: 'approved' | 'denied', now: number): Promise<boolean> {
    if (this.failDecide) throw new Error('boom');
    this.decisions.push({ id, decision, now });
    return this.decideResult;
  }

  public async cancel(_workspaceId: string, _id: string, _now: number): Promise<boolean> {
    return false;
  }

  public async cancelForGoal(_workspaceId: string, _goalId: string, _now: number): Promise<readonly string[]> {
    return [];
  }

  public async consume(): Promise<boolean> {
    return false;
  }

  public async expirePending(): Promise<readonly string[]> {
    return [];
  }
}

function serviceWith(row: StoredApprovalRequest | null): { service: ApprovalRequestService; store: FakeStore } {
  const store = new FakeStore();
  if (row !== null) store.rows.set(row.id, row);
  return { service: new ApprovalRequestService(store), store };
}

describe('deciding an approval from a human reply (#19 §15)', () => {
  it('approves the exact pending request of the caller workspace', async () => {
    const { service, store } = serviceWith(record());
    const result = await service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    });
    expect(result).toEqual({ ok: true, requestId: 'AP-7F2C', state: 'approved' });
    expect(store.decisions).toEqual([{ id: 'AP-7F2C', decision: 'approved', now: NOW }]);
  });

  it('records a denial without executing anything', async () => {
    const { service, store } = serviceWith(record());
    const result = await service.decideFromReply({
      reply: 'Deny AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    });
    expect(result).toEqual({ ok: true, requestId: 'AP-7F2C', state: 'denied' });
    expect(store.decisions).toEqual([{ id: 'AP-7F2C', decision: 'denied', now: NOW }]);
  });

  it('refuses to decide a request that belongs to another workspace', async () => {
    const { service, store } = serviceWith(record({ workspaceId: 'ws-2' }));
    const result = await service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C', 'AP-OTHER'],
      workspaceId: 'ws-1',
      now: NOW,
    });
    expect(result).toEqual({ ok: false, reason: 'workspace-mismatch' });
    expect(store.decisions).toEqual([]);
  });

  it('refuses a request that is no longer pending, already decided or expired', async () => {
    for (const [row, reason] of [
      [record({ state: 'denied', decidedAt: NOW - 500 }), 'not-pending'],
      [record({ state: 'consumed', consumedAt: NOW - 500 }), 'not-pending'],
      [record({ expiresAt: NOW }), 'expired'],
    ] as const) {
      const { service, store } = serviceWith(row);
      const result = await service.decideFromReply({
        reply: 'Approve AP-7F2C',
        pendingRequestIds: ['AP-7F2C'],
        workspaceId: 'ws-1',
        now: NOW,
      });
      expect(result).toEqual({ ok: false, reason });
      expect(store.decisions).toEqual([]);
    }
  });

  it('never decides on a reply the parser did not turn into a decision', async () => {
    const { service, store } = serviceWith(record());
    for (const [reply, reason] of [
      ['yes', 'not-a-command'],
      ['Approve', 'ambiguous-pending'],
      ['Approve AP-UNKNOWN', 'unknown-request'],
    ] as const) {
      const result = await service.decideFromReply({
        reply,
        pendingRequestIds: reply === 'Approve' ? ['AP-7F2C', 'AP-OTHER'] : ['AP-7F2C'],
        workspaceId: 'ws-1',
        now: NOW,
      });
      expect(result).toEqual({ ok: false, reason });
    }
    expect(store.decisions).toEqual([]);
  });

  it('reports a missing request and a lost race instead of inventing success', async () => {
    const missing = serviceWith(null);
    expect(await missing.service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    })).toEqual({ ok: false, reason: 'not-found' });

    const lost = serviceWith(record());
    lost.store.decideResult = false;
    expect(await lost.service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    })).toEqual({ ok: false, reason: 'not-pending' });
  });

  it('fails closed on store errors and malformed input', async () => {
    const failingGet = serviceWith(record());
    failingGet.store.failGet = true;
    expect(await failingGet.service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    })).toEqual({ ok: false, reason: 'store-failed' });

    const failingDecide = serviceWith(record());
    failingDecide.store.failDecide = true;
    expect(await failingDecide.service.decideFromReply({
      reply: 'Approve AP-7F2C',
      pendingRequestIds: ['AP-7F2C'],
      workspaceId: 'ws-1',
      now: NOW,
    })).toEqual({ ok: false, reason: 'store-failed' });

    const { service } = serviceWith(record());
    for (const input of [
      { reply: 'Approve AP-7F2C', pendingRequestIds: ['AP-7F2C'], workspaceId: '', now: NOW },
      { reply: 'Approve AP-7F2C', pendingRequestIds: ['AP-7F2C'], workspaceId: 'ws-1', now: -1 },
      { reply: 'Approve AP-7F2C', pendingRequestIds: 'AP-7F2C' as never, workspaceId: 'ws-1', now: NOW },
      { reply: 42 as never, pendingRequestIds: ['AP-7F2C'], workspaceId: 'ws-1', now: NOW },
    ]) {
      expect(await service.decideFromReply(input)).toEqual({ ok: false, reason: 'malformed-request' });
    }
  });
});

describe('deciding an approval from a client reply (#19 §15)', () => {
  function clientService(): { service: ApprovalRequestService; store: FakeStore } {
    const store = new FakeStore();
    store.rows.set('AP-7F2C', record());
    store.pendingIds = ['AP-7F2C'];
    return { service: new ApprovalRequestService(store), store };
  }

  it('resolves the reply against the pending list the store reports for the workspace', async () => {
    const { service, store } = clientService();
    expect(await service.decideClientReply({ reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: NOW }))
      .toEqual({ ok: true, requestId: 'AP-7F2C', state: 'approved' });
    expect(store.listCalls).toEqual(['ws-1']);
    expect(store.decisions).toEqual([{ id: 'AP-7F2C', decision: 'approved', now: NOW }]);
  });

  it('will not decide an id the store does not list as pending in that workspace', async () => {
    const { service, store } = clientService();
    store.pendingIds = ['AP-OTHER'];
    expect(await service.decideClientReply({ reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: NOW }))
      .toEqual({ ok: false, reason: 'unknown-request' });
    // The caller cannot widen the list: the reply names a stored row that is not listed.
    expect(store.decisions).toEqual([]);
  });

  it('keeps the expiry and state refusals of the row itself', async () => {
    const { service, store } = clientService();
    store.rows.set('AP-7F2C', record({ expiresAt: NOW }));
    expect(await service.decideClientReply({ reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: NOW }))
      .toEqual({ ok: false, reason: 'expired' });
    expect(store.decisions).toEqual([]);
  });

  it('fails closed when the pending listing fails or lies, without deciding', async () => {
    const failing = clientService();
    failing.store.failList = true;
    expect(await failing.service.decideClientReply({ reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: NOW }))
      .toEqual({ ok: false, reason: 'store-failed' });
    expect(failing.store.decisions).toEqual([]);

    const lying = clientService();
    lying.store.pendingIds = 'AP-7F2C' as never;
    expect(await lying.service.decideClientReply({ reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: NOW }))
      .toEqual({ ok: false, reason: 'store-failed' });
    expect(lying.store.decisions).toEqual([]);
    expect(lying.store.listCalls).toEqual(['ws-1']);
  });

  it('rejects malformed input before touching the store', async () => {
    const { service, store } = clientService();
    for (const input of [
      null as never,
      { reply: 'Approve AP-7F2C', workspaceId: '', now: NOW },
      { reply: 'Approve AP-7F2C', workspaceId: 'ws-1', now: -1 },
      { reply: 42 as never, workspaceId: 'ws-1', now: NOW },
    ]) {
      expect(await service.decideClientReply(input)).toEqual({ ok: false, reason: 'malformed-request' });
    }
    expect(store.listCalls).toEqual([]);
    expect(store.decisions).toEqual([]);
  });
});
