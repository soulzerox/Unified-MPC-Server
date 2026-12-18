import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalRequestService, GoalContinuationService, isLiveApprovalGoalStatus, type FileActor } from '@unified-mpc/application';
import { canonicalJsonStringify, fingerprintCanonicalJson } from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteGoalRepository,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  APPROVAL_BROKER_DEFAULT_TTL_MS,
  APPROVAL_BROKER_PROTOCOL_VERSION,
  answerApprovalBrokerLine,
  createApprovalBrokerService,
} from './approvals-broker.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const actor: FileActor = {
  clientId: 'chatgpt-web-client',
  clientName: 'ChatGPT Web',
  sessionId: 'session-a',
};

describe('broker-created goal-bound approvals (#19 §13)', () => {
  it('cancels pending and approved broker-created requests when the goal dies', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-broker-goal-'));
    temporaryRoots.push(root);
    const workspaceId = 'workspace-broker-goal';
    const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
    try {
      const workspaces = new SqliteWorkspaceRepository(database);
      await workspaces.insert({
        id: workspaceId,
        displayName: 'Broker goal workspace',
        rootPath: root,
        realRootPath: root,
        createdAt: '2026-12-17T00:00:00.000Z',
      });
      const goals = new SqliteGoalRepository(database);
      const approvals = new SqliteApprovalRequestRepository(database);
      let nowMs = Date.parse('2026-12-17T00:00:00.000Z');
      const now = (): Date => new Date(nowMs);
      // Mirror the CLI: the broker adapter and the goal runtime hold separate
      // ApprovalRequestService instances over the same SQLite store.
      const cliApprovals = new ApprovalRequestService(approvals);
      const runtimeApprovals = new ApprovalRequestService(approvals, {
        goalLiveness: {
          async isGoalLive(targetWorkspaceId, targetGoalId): Promise<boolean> {
            const goal = await goals.getById(targetGoalId);
            return goal !== null && goal.workspaceId === targetWorkspaceId
              && isLiveApprovalGoalStatus(goal.status);
          },
        },
      });
      const goalService = new GoalContinuationService(workspaces, goals, {
        now,
        scheduledContinuations: goals,
        goalExecutions: goals,
        executionCancellation: goals,
        approvalCancellation: runtimeApprovals,
      });
      const createdGoal = await goalService.runGoal(actor, {
        workspaceId,
        goalKey: 'broker-goal-approval-cancellation',
        objective: 'Prove broker-created goal-bound approvals are cancelled when the goal dies.',
        plan: { steps: [{ id: 'proof', title: 'Prove cancellation' }] },
        leaseSeconds: 60,
      });
      expect(createdGoal.ok).toBe(true);
      if (!createdGoal.ok) return;
      const goalId = createdGoal.value.goalId;
      const broker = createApprovalBrokerService({
        getApprovalService: () => cliApprovals,
        operatorCredential: () => null,
      });
      const frozenActionFor = (target: string): Record<string, unknown> => ({
        tool: 'file_delete',
        input: { path: target },
      });
      const scopeFor = (target: string, targetGoalId: string): PolicyRequest => ({
        principal: { kind: 'client', id: actor.clientId },
        action: 'delete',
        resource: { id: target, kind: 'file' },
        context: { workspaceId, goalId: targetGoalId },
      });
      const create = async (target: string, targetGoalId = goalId): Promise<{
        readonly approvalId: string;
        readonly expiresAt: number;
        readonly fingerprint: string;
      }> => {
        const frozenAction = frozenActionFor(target);
        const response = await answerApprovalBrokerLine(JSON.stringify({
          op: 'create',
          version: APPROVAL_BROKER_PROTOCOL_VERSION,
          targetStateRequired: false,
          workspaceId,
          goalId: targetGoalId,
          category: 'DESTRUCTIVE_FILE',
          frozenAction,
          scope: scopeFor(target, targetGoalId),
        }), broker, nowMs);
        if (!response.ok || response.op !== 'create') throw new Error('broker create failed');
        return {
          approvalId: response.approvalId,
          expiresAt: response.expiresAt,
          fingerprint: fingerprintCanonicalJson(canonicalJsonStringify(frozenAction)),
        };
      };
      const pending = await create('dist/a.js');
      const approved = await create('dist/b.js');
      const live = await create('dist/live.js');
      expect(pending.expiresAt).toBe(nowMs + APPROVAL_BROKER_DEFAULT_TTL_MS);
      const recorded = await broker.recordDecision({
        approvalId: approved.approvalId,
        actionFingerprint: approved.fingerprint,
        decision: 'approve',
        now: nowMs,
      });
      expect(recorded).toEqual({ ok: true, approvalId: approved.approvalId, state: 'approved' });
      const liveRecorded = await broker.recordDecision({
        approvalId: live.approvalId,
        actionFingerprint: live.fingerprint,
        decision: 'approve',
        now: nowMs,
      });
      expect(liveRecorded).toEqual({ ok: true, approvalId: live.approvalId, state: 'approved' });
      // Positive control: the same scope shape and well-formed attempt spend
      // while the goal is live, so the refusal after goal death is attributable
      // to goal liveness and not to a malformed or drifted attempt.
      const liveSpend = await runtimeApprovals.executeApproved(
        live.approvalId,
        frozenActionFor('dist/live.js'),
        scopeFor('dist/live.js', goalId),
        nowMs,
      );
      expect(liveSpend.ok).toBe(true);
      expect((await approvals.getById(live.approvalId))?.state).toBe('consumed');
      expect((await approvals.getById(pending.approvalId))?.state).toBe('pending');
      expect((await approvals.getById(approved.approvalId))?.state).toBe('approved');

      nowMs += 5_000;
      const cancelled = await goalService.cancelGoal(actor, {
        goalId,
        expectedRevision: createdGoal.value.revision,
        summary: 'Cancel the goal; its approvals must not outlive it.',
        evidence: [],
      });
      expect(cancelled.ok).toBe(true);
      if (!cancelled.ok) return;
      expect(cancelled.value.status).toBe('cancelled');
      expect([...cancelled.value.cancelledApprovalIds].sort())
        .toEqual([pending.approvalId, approved.approvalId].sort());
      expect((await approvals.getById(pending.approvalId))?.state).toBe('cancelled');
      expect((await approvals.getById(approved.approvalId))?.state).toBe('cancelled');
      const spendAttempt = await runtimeApprovals.executeApproved(
        approved.approvalId,
        frozenActionFor('dist/b.js'),
        scopeFor('dist/b.js', goalId),
        nowMs,
      );
      expect(spendAttempt).toEqual({ ok: false, reason: 'not-approved' });
      const pendingAfter = await answerApprovalBrokerLine(JSON.stringify({
        op: 'listPending',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId,
      }), broker, nowMs);
      expect(pendingAfter).toEqual({ ok: true, op: 'listPending', pending: [] });

      // Isolate the spend-side goal-liveness fence from the cancellation sweep:
      // cancel a second goal without the approval sweep so the grant row stays
      // `approved` with an exact matching scope, then prove spend still refuses.
      const secondGoal = await goalService.runGoal(actor, {
        workspaceId,
        goalKey: 'broker-goal-approval-liveness-fence',
        objective: 'Prove a dead goal refuses an approved grant even before any sweep.',
        plan: { steps: [{ id: 'proof', title: 'Prove liveness fence' }] },
        leaseSeconds: 60,
      });
      expect(secondGoal.ok).toBe(true);
      if (!secondGoal.ok) return;
      const fenced = await create('dist/c.js', secondGoal.value.goalId);
      const fencedRecorded = await broker.recordDecision({
        approvalId: fenced.approvalId,
        actionFingerprint: fenced.fingerprint,
        decision: 'approve',
        now: nowMs,
      });
      expect(fencedRecorded).toEqual({ ok: true, approvalId: fenced.approvalId, state: 'approved' });
      const noSweepGoals = new GoalContinuationService(workspaces, goals, {
        now,
        scheduledContinuations: goals,
        goalExecutions: goals,
        executionCancellation: goals,
      });
      const fencedCancel = await noSweepGoals.cancelGoal(actor, {
        goalId: secondGoal.value.goalId,
        expectedRevision: secondGoal.value.revision,
        summary: 'Cancel the second goal without revoking its approvals.',
        evidence: [],
      });
      expect(fencedCancel.ok).toBe(true);
      expect((await approvals.getById(fenced.approvalId))?.state).toBe('approved');
      const fencedSpend = await runtimeApprovals.executeApproved(
        fenced.approvalId,
        frozenActionFor('dist/c.js'),
        scopeFor('dist/c.js', secondGoal.value.goalId),
        nowMs,
      );
      expect(fencedSpend).toEqual({ ok: false, reason: 'not-approved' });
      expect((await approvals.getById(fenced.approvalId))?.state).toBe('approved');
    } finally {
      database.close();
    }
  });
});
