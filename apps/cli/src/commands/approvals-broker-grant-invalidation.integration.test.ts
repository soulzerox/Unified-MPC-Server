import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalRequestService, type ApprovalLifecycleEvent } from '@unified-mpc/application';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  canonicalJsonStringify,
  fingerprintCanonicalJson,
  type ApprovalTargetState,
} from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  APPROVAL_BROKER_PROTOCOL_VERSION,
  answerApprovalBrokerLine,
  createApprovalBrokerService,
  type ApprovalBrokerResponse,
  type ApprovalBrokerService,
} from './approvals-broker.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const workspaceId = 'workspace-broker-grant-invalidation';
const frozenActionFor = (target: string): Record<string, unknown> => ({
  tool: 'file_delete',
  input: { path: target },
});
const scopeFor = (target: string): PolicyRequest => ({
  principal: { kind: 'client', id: 'broker-grant-test-client' },
  action: 'delete',
  resource: { id: target, kind: 'file' },
  context: { workspaceId },
});

interface Harness {
  readonly broker: ApprovalBrokerService;
  readonly service: ApprovalRequestService;
  readonly approvals: SqliteApprovalRequestRepository;
  readonly events: ApprovalLifecycleEvent[];
  readonly create: (target: string, ttlMs?: number, targetState?: ApprovalTargetState) => Promise<{
    readonly approvalId: string;
    readonly expiresAt: number;
    readonly fingerprint: string;
  }>;
  readonly approve: (approvalId: string, fingerprint: string, now: number) => Promise<void>;
  nowMs: number;
  close(): void;
}

async function createHarness(): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-broker-grant-'));
  temporaryRoots.push(root);
  const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
  const workspaces = new SqliteWorkspaceRepository(database);
  await workspaces.insert({
    id: workspaceId,
    displayName: 'Broker grant invalidation workspace',
    rootPath: root,
    realRootPath: root,
    createdAt: '2026-12-17T00:00:00.000Z',
  });
  const approvals = new SqliteApprovalRequestRepository(database);
  const events: ApprovalLifecycleEvent[] = [];
  const service = new ApprovalRequestService(approvals, {
    eventSink: { record(event): void { events.push(event); } },
  });
  const broker = createApprovalBrokerService({
    getApprovalService: () => service,
    operatorCredential: () => null,
  });
  const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
  const harness: Harness = {
    broker,
    service,
    approvals,
    events,
    nowMs,
    async create(target: string, ttlMs?: number, targetState?: ApprovalTargetState) {
      const frozenAction = frozenActionFor(target);
      const response = await answerApprovalBrokerLine(JSON.stringify({
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        ...(targetState === undefined
          ? { targetStateRequired: false }
          : { targetStateRequired: true, targetState }),
        workspaceId,
        category: 'DESTRUCTIVE_FILE',
        frozenAction,
        scope: scopeFor(target),
        ...(ttlMs === undefined ? {} : { ttlMs }),
      }), broker, harness.nowMs);
      if (!response.ok || response.op !== 'create') throw new Error('broker create failed');
      return {
        approvalId: response.approvalId,
        expiresAt: response.expiresAt,
        fingerprint: fingerprintCanonicalJson(canonicalJsonStringify(frozenAction)),
      };
    },
    async approve(approvalId: string, fingerprint: string, now: number): Promise<void> {
      const recorded = await broker.recordDecision({
        approvalId,
        actionFingerprint: fingerprint,
        decision: 'approve',
        now,
      });
      expect(recorded).toEqual({ ok: true, approvalId, state: 'approved' });
    },
    close() {
      database.close();
    },
  };
  return harness;
}

describe('broker-created grant invalidation (#1308 / #19)', () => {
  it('refuses a denied broker-created grant at spend', async () => {
    const harness = await createHarness();
    try {
      const request = await harness.create('dist/denied.js');
      const denied = await harness.broker.recordDecision({
        approvalId: request.approvalId,
        actionFingerprint: request.fingerprint,
        decision: 'deny',
        now: harness.nowMs,
      });
      expect(denied).toEqual({ ok: true, approvalId: request.approvalId, state: 'denied' });
      const spend = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/denied.js'),
        scopeFor('dist/denied.js'),
        harness.nowMs + 10,
      );
      expect(spend).toEqual({ ok: false, reason: 'not-approved' });
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('denied');
    } finally {
      harness.close();
    }
  });

  it('expires a pending broker-created grant and refuses later spend', async () => {
    const harness = await createHarness();
    try {
      const request = await harness.create('dist/expired-pending.js', 1_000);
      const beforeSweep = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/expired-pending.js'),
        scopeFor('dist/expired-pending.js'),
        request.expiresAt,
      );
      expect(beforeSweep).toEqual({ ok: false, reason: 'not-approved' });
      await expect(harness.service.expirePendingApprovals(workspaceId, request.expiresAt))
        .resolves.toEqual([request.approvalId]);
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('expired');
      const spend = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/expired-pending.js'),
        scopeFor('dist/expired-pending.js'),
        request.expiresAt,
      );
      expect(spend).toEqual({ ok: false, reason: 'not-approved' });
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('expired');
    } finally {
      harness.close();
    }
  });

  it('refuses spend of an approved broker-created grant after its deadline', async () => {
    const harness = await createHarness();
    try {
      const request = await harness.create('dist/expired-approved.js', 1_000);
      await harness.approve(request.approvalId, request.fingerprint, harness.nowMs);
      const spend = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/expired-approved.js'),
        scopeFor('dist/expired-approved.js'),
        request.expiresAt,
      );
      expect(spend).toEqual({ ok: false, reason: 'not-approved' });
      const stored = await harness.approvals.getById(request.approvalId);
      expect(stored?.state).toBe('approved');
      expect(stored?.consumedAt ?? null).toBeNull();
    } finally {
      harness.close();
    }
  });

  it('cancels an approved broker-created grant so spend refuses', async () => {
    const harness = await createHarness();
    try {
      const request = await harness.create('dist/cancelled.js');
      await harness.approve(request.approvalId, request.fingerprint, harness.nowMs);
      await expect(harness.service.cancelApproval(workspaceId, request.approvalId, harness.nowMs + 10))
        .resolves.toBe(true);
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('cancelled');
      const spend = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/cancelled.js'),
        scopeFor('dist/cancelled.js'),
        harness.nowMs + 10,
      );
      expect(spend).toEqual({ ok: false, reason: 'not-approved' });
    } finally {
      harness.close();
    }
  });

  it('spends an approved broker-created grant once and refuses target drift without consuming', async () => {
    const harness = await createHarness();
    try {
      const request = await harness.create('dist/frozen.js');
      await harness.approve(request.approvalId, request.fingerprint, harness.nowMs);
      const drifted = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/other.js'),
        scopeFor('dist/other.js'),
        harness.nowMs + 10,
      );
      expect(drifted).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('approved');
      const spent = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/frozen.js'),
        scopeFor('dist/frozen.js'),
        harness.nowMs + 10,
      );
      expect(spent).toEqual({ ok: true });
      expect((await harness.approvals.getById(request.approvalId))?.state).toBe('consumed');
      const again = await harness.service.executeApproved(
        request.approvalId,
        frozenActionFor('dist/frozen.js'),
        scopeFor('dist/frozen.js'),
        harness.nowMs + 11,
      );
      expect(again).toEqual({ ok: false, reason: 'not-approved' });
    } finally {
      harness.close();
    }
  });

  it('spends an approved target-state binding once and invalidates changed or missing state with one cancelled event', async () => {
    const harness = await createHarness();
    try {
      const targetState: ApprovalTargetState = {
        version: 1,
        algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
        digest: `sha256:${'c'.repeat(64)}`,
        kind: 'filesystem',
      };
      const changed: ApprovalTargetState = { ...targetState, digest: `sha256:${'d'.repeat(64)}` };
      const target = 'dist/target-bound.js';
      const attempt = {
        principal: { kind: 'client', id: 'broker-grant-test-client' },
        action: 'delete',
        resource: { kind: 'file', id: target },
        context: { workspaceId },
      };
      const consume = async (
        approvalId: string,
        actionFingerprint: string,
        presented?: ApprovalTargetState,
        now = harness.nowMs + 10,
      ): Promise<ApprovalBrokerResponse> => answerApprovalBrokerLine(JSON.stringify({
        op: 'consume',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint,
        attempt,
        ...(presented === undefined ? {} : { targetState: presented }),
      }), harness.broker, now);

      const first = await harness.create(target, undefined, targetState);
      await harness.approve(first.approvalId, first.fingerprint, harness.nowMs);
      harness.events.length = 0;
      await expect(consume(first.approvalId, first.fingerprint, changed))
        .resolves.toEqual({ ok: false, reason: 'target-drift' });
      expect((await harness.approvals.getById(first.approvalId))?.state).toBe('cancelled');
      expect(harness.events).toEqual([expect.objectContaining({
        type: 'cancelled',
        approvalId: first.approvalId,
        reason: 'target-drift',
      })]);
      harness.events.length = 0;
      await expect(consume(first.approvalId, first.fingerprint, targetState))
        .resolves.toEqual({ ok: false, reason: 'not-approved' });
      expect(harness.events).toEqual([]);

      const second = await harness.create(target, undefined, targetState);
      await harness.approve(second.approvalId, second.fingerprint, harness.nowMs);
      await expect(consume(second.approvalId, second.fingerprint, targetState))
        .resolves.toEqual({ ok: true, op: 'consume' });
      expect((await harness.approvals.getById(second.approvalId))?.state).toBe('consumed');
      await expect(consume(second.approvalId, second.fingerprint, targetState, harness.nowMs + 11))
        .resolves.toEqual({ ok: false, reason: 'not-approved' });

      const third = await harness.create(target, undefined, targetState);
      await harness.approve(third.approvalId, third.fingerprint, harness.nowMs);
      harness.events.length = 0;
      await expect(consume(third.approvalId, third.fingerprint))
        .resolves.toEqual({ ok: false, reason: 'target-drift' });
      expect((await harness.approvals.getById(third.approvalId))?.state).toBe('cancelled');
      expect(harness.events).toHaveLength(1);
      expect(harness.events[0]).toMatchObject({ type: 'cancelled', reason: 'target-drift' });
    } finally {
      harness.close();
    }
  });

  it('refuses a legacy approved record as target drift and atomically cancels it', async () => {
    const harness = await createHarness();
    try {
      const target = 'dist/legacy.js';
      const frozenAction = frozenActionFor(target);
      const frozenActionJson = canonicalJsonStringify(frozenAction);
      const fingerprint = fingerprintCanonicalJson(frozenActionJson);
      await expect(harness.approvals.createPending({
        id: 'legacy-broker-grant',
        workspaceId,
        category: 'DESTRUCTIVE_FILE',
        frozenActionJson,
        actionFingerprint: fingerprint,
        scopeJson: canonicalJsonStringify(scopeFor(target)),
        effectSummary: 'Legacy grant.',
        consequenceSummary: 'Legacy effect.',
        declineEffect: 'Nothing changes.',
        createdAt: harness.nowMs,
        expiresAt: harness.nowMs + 60_000,
      })).resolves.toBe(true);
      await expect(harness.approvals.decide('legacy-broker-grant', 'approved', harness.nowMs)).resolves.toBe(true);
      const consumed = await answerApprovalBrokerLine(JSON.stringify({
        op: 'consume',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'legacy-broker-grant',
        actionFingerprint: fingerprint,
        attempt: scopeFor(target),
      }), harness.broker, harness.nowMs + 10);
      expect(consumed).toEqual({ ok: false, reason: 'target-drift' });
      expect((await harness.approvals.getById('legacy-broker-grant'))?.state).toBe('cancelled');
    } finally {
      harness.close();
    }
  });

  it('never renders the target-state digest in pending, history or decision previews', async () => {
    const harness = await createHarness();
    try {
      const targetState: ApprovalTargetState = {
        version: 1,
        algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
        digest: `sha256:${'f'.repeat(64)}`,
        kind: 'git',
      };
      const request = await harness.create('dist/private-digest.js', undefined, targetState);
      const pending = await harness.broker.listPending({ workspaceId, now: harness.nowMs });
      const history = await harness.broker.history({ workspaceId, now: harness.nowMs });
      await harness.approve(request.approvalId, request.fingerprint, harness.nowMs);
      const decidedHistory = await harness.broker.history({ workspaceId, now: harness.nowMs });
      const preview = await harness.broker.inspectDecision({
        approvalId: request.approvalId,
        actionFingerprint: request.fingerprint,
        now: harness.nowMs,
      });
      const rendered = JSON.stringify({ pending, history, decidedHistory, preview });
      expect(rendered).not.toContain(targetState.digest);
      expect(rendered).not.toContain(targetState.digest.slice('sha256:'.length));
      expect(rendered).not.toContain('targetState');
    } finally {
      harness.close();
    }
  });
});
