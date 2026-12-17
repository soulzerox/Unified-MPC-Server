import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalRequestService } from '@unified-mpc/application';
import { canonicalJsonStringify, fingerprintCanonicalJson } from '@unified-mpc/domain';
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
  readonly create: (target: string, ttlMs?: number) => Promise<{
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
  const service = new ApprovalRequestService(approvals);
  const broker = createApprovalBrokerService({
    getApprovalService: () => service,
    operatorCredential: () => null,
  });
  const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
  const harness: Harness = {
    broker,
    service,
    approvals,
    nowMs,
    async create(target: string, ttlMs?: number) {
      const frozenAction = frozenActionFor(target);
      const response = await answerApprovalBrokerLine(JSON.stringify({
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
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
});
