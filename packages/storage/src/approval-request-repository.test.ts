import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  type ApprovalRequestRecord,
  type ApprovalTargetState,
} from '@unified-mpc/domain';
import { MAX_PENDING_APPROVAL_IDS } from '@unified-mpc/domain';
import { SqliteDatabase } from './database.js';
import { SqliteApprovalRequestRepository } from './approval-request-repository.js';
import { SqliteWorkspaceRepository } from './workspace-repository.js';
import { APPROVAL_REQUEST_MIGRATION_SQL } from './migrations/approval-request-migration.js';
import { APPROVAL_REQUEST_ANALYSIS_MIGRATION_SQL } from './migrations/approval-request-analysis-migration.js';
import { APPROVAL_REQUEST_TARGET_STATE_MIGRATION_SQL } from './migrations/approval-request-target-state-migration.js';

const WORKSPACE = 'ws-approval-1';
const NOW = 1_780_000_000_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const OTHER_FINGERPRINT = `sha256:${'b'.repeat(64)}`;

function requestRecord(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-1',
    workspaceId: WORKSPACE,
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenActionJson: '{"tool":"delete","paths":["dist/a.js"]}',
    actionFingerprint: FINGERPRINT,
    scopeJson: '{"principal":{"kind":"agent","id":"agent-1"},"action":"delete"}',
    agentRationale: 'Remove stale build output.',
    effectSummary: 'Deletes dist/a.js inside the workspace.',
    consequenceSummary: 'The generated file no longer exists.',
    declineEffect: 'The cleanup step is skipped.',
    uncertainty: ['Effect confidence: limited'],
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

async function setup(): Promise<{ database: SqliteDatabase; repository: SqliteApprovalRequestRepository }> {
  const database = new SqliteDatabase(':memory:');
  const workspaces = new SqliteWorkspaceRepository(database);
  await workspaces.insert({
    id: WORKSPACE,
    displayName: 'Approval workspace',
    rootPath: '/srv/unified-mpc/approval',
    realRootPath: '/srv/unified-mpc/approval',
    createdAt: '2026-10-29T00:00:00.000Z',
    lifecycleKind: 'goal',
  });
  return { database, repository: new SqliteApprovalRequestRepository(database) };
}

describe('SqliteApprovalRequestRepository (#19)', () => {
  it('creates a pending request and reads it back with lifecycle fields', async (): Promise<void> => {
    const { repository } = await setup();
    await expect(repository.createPending(requestRecord())).resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toEqual({
      ...requestRecord(),
      state: 'pending',
      decidedAt: null,
      consumedAt: null,
    });
    await expect(repository.getById('missing')).resolves.toBeNull();
    await expect(repository.getById('')).resolves.toBeNull();
  });

  it('persists the bounded trace id and rejects invalid trace ids (#136)', async (): Promise<void> => {
    const { repository } = await setup();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await expect(repository.createPending(requestRecord({ traceId }))).resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ traceId });
    await expect(repository.createPending(requestRecord({ traceId }))).resolves.toBe(true);
    await expect(repository.createPending(requestRecord({
      traceId: '5cf92f3577b34da6a3ce929d0e0e4737',
    }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ id: 'ap-2', traceId: 'not-a-trace-id' }))).resolves.toBe(false);
    await expect(repository.getById('ap-2')).resolves.toBeNull();
  });

  it('refuses unknown workspaces and malformed records', async (): Promise<void> => {
    const { repository } = await setup();
    await expect(repository.createPending(requestRecord({ workspaceId: 'forged-ws' }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ actionFingerprint: 'nope' }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ expiresAt: NOW }))).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toBeNull();
  });

  it('is idempotent for the exact record and never rewinds a decided request', async (): Promise<void> => {
    const { repository } = await setup();
    await expect(repository.createPending(requestRecord())).resolves.toBe(true);
    await expect(repository.createPending(requestRecord())).resolves.toBe(true);
    await expect(repository.createPending(requestRecord({ actionFingerprint: OTHER_FINGERPRINT }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ effectSummary: 'Widened scope.' }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ uncertainty: ['Different uncertainty.'] }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ uncertainty: undefined }))).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ uncertainty: ['Effect confidence: limited'] });

    await expect(repository.decide('ap-1', 'approved', NOW + 1)).resolves.toBe(true);
    await expect(repository.createPending(requestRecord())).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'approved', decidedAt: NOW + 1 });
  });

  it('decides pending requests exactly once and expires stale pending ones', async (): Promise<void> => {
    const { repository } = await setup();
    await repository.createPending(requestRecord());
    await repository.createPending(requestRecord({ id: 'ap-2' }));
    await expect(repository.decide('ap-1', 'denied', NOW + 10)).resolves.toBe(true);
    await expect(repository.decide('ap-1', 'approved', NOW + 20)).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'denied', decidedAt: NOW + 10 });

    const afterExpiry = NOW + 900_000;
    await expect(repository.decide('ap-2', 'approved', afterExpiry)).resolves.toBe(false);
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'expired' });
  });

  it('consumes an approved exact fingerprint exactly once', async (): Promise<void> => {
    const { repository } = await setup();
    await repository.createPending(requestRecord());
    await expect(repository.consume('ap-1', FINGERPRINT, NOW + 1)).resolves.toBe(false);
    await repository.decide('ap-1', 'approved', NOW + 2);
    await expect(repository.consume('ap-1', OTHER_FINGERPRINT, NOW + 3)).resolves.toBe(false);
    await expect(repository.consume('ap-1', FINGERPRINT, NOW + 4)).resolves.toBe(true);
    await expect(repository.consume('ap-1', FINGERPRINT, NOW + 5)).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'consumed', consumedAt: NOW + 4 });
  });

  it('refuses consumption at or after expiry', async (): Promise<void> => {
    const { repository } = await setup();
    await repository.createPending(requestRecord());
    await repository.decide('ap-1', 'approved', NOW + 1);
    await expect(repository.consume('ap-1', FINGERPRINT, NOW + 900_000)).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'approved', consumedAt: null });
  });

  it('sweeps only pending requests past expiry', async (): Promise<void> => {
    const { repository } = await setup();
    await repository.createPending(requestRecord());
    await repository.createPending(requestRecord({ id: 'ap-2' }));
    await repository.createPending(requestRecord({
      id: 'ap-3', createdAt: NOW + 800_000, expiresAt: NOW + 1_700_000,
    }));
    await repository.decide('ap-2', 'approved', NOW + 1);
    await expect(repository.expirePending(WORKSPACE, NOW + 900_000)).resolves.toEqual(['ap-1']);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'expired' });
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'approved' });
    await expect(repository.getById('ap-3')).resolves.toMatchObject({ state: 'pending' });
  });

  it('cancels an unspent request once, including an approved one, and never rewinds a spent one', async (): Promise<void> => {
    const { repository } = await setup();
    await repository.createPending(requestRecord({ id: 'ap-1' }));
    await expect(repository.cancel(WORKSPACE, 'ap-1', NOW + 10)).resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'cancelled', decidedAt: NOW + 10 });
    await expect(repository.cancel(WORKSPACE, 'ap-1', NOW + 20)).resolves.toBe(false);
    await expect(repository.decide('ap-1', 'approved', NOW + 30)).resolves.toBe(false);
    await expect(repository.listPendingIds(WORKSPACE)).resolves.toEqual([]);

    // The case that matters: a grant must not outlive the goal that justified it.
    await repository.createPending(requestRecord({ id: 'ap-2' }));
    await expect(repository.decide('ap-2', 'approved', NOW + 10)).resolves.toBe(true);
    await expect(repository.cancel(WORKSPACE, 'ap-2', NOW + 20)).resolves.toBe(true);
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'cancelled', decidedAt: NOW + 10 });

    await repository.createPending(requestRecord({ id: 'ap-3' }));
    await repository.decide('ap-3', 'approved', NOW + 10);
    await expect(repository.consume('ap-3', FINGERPRINT, NOW + 20)).resolves.toBe(true);
    await expect(repository.cancel(WORKSPACE, 'ap-3', NOW + 30)).resolves.toBe(false);
    await expect(repository.getById('ap-3')).resolves.toMatchObject({ state: 'consumed' });
  });

  it('refuses to cancel through another workspace and leaves a stale pending row to the sweep', async (): Promise<void> => {
    const { database, repository } = await setup();
    await new SqliteWorkspaceRepository(database).insert({
      id: 'ws-approval-2',
      displayName: 'Other approval workspace',
      rootPath: '/srv/unified-mpc/approval-2',
      realRootPath: '/srv/unified-mpc/approval-2',
      createdAt: '2026-10-29T00:00:00.000Z',
      lifecycleKind: 'goal',
    });
    await repository.createPending(requestRecord({ id: 'ap-1' }));
    await repository.createPending(requestRecord({ id: 'ap-2', workspaceId: 'ws-approval-2' }));
    await expect(repository.cancel('ws-approval-2', 'ap-1', NOW + 10)).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'pending', decidedAt: null });

    // A pending row past `expires_at` is a timeout, not a cancellation: it stays
    // pending so `expirePending` records it as `expired`.
    await expect(repository.cancel(WORKSPACE, 'ap-1', NOW + 900_000)).resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'pending', decidedAt: null });
    // The sweep is workspace-scoped, so the other workspace's stale row stays pending.
    await expect(repository.expirePending(WORKSPACE, NOW + 900_000)).resolves.toEqual(['ap-1']);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'expired' });
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'pending' });
  });

  it('cancels every live grant of one goal in one workspace and nothing else', async (): Promise<void> => {
    const { database, repository } = await setup();
    await new SqliteWorkspaceRepository(database).insert({
      id: 'ws-approval-2',
      displayName: 'Other approval workspace',
      rootPath: '/srv/unified-mpc/approval-2',
      realRootPath: '/srv/unified-mpc/approval-2',
      createdAt: '2026-10-29T00:00:00.000Z',
      lifecycleKind: 'goal',
    });
    await repository.createPending(requestRecord({ id: 'ap-1' }));
    await repository.decide('ap-1', 'approved', NOW + 10);
    await repository.createPending(requestRecord({ id: 'ap-2', createdAt: NOW + 1 }));
    await repository.createPending(requestRecord({ id: 'ap-3', goalId: 'goal-2', createdAt: NOW + 2 }));
    await repository.createPending(requestRecord({ id: 'ap-4', workspaceId: 'ws-approval-2', createdAt: NOW + 3 }));
    await repository.createPending(requestRecord({ id: 'ap-5', createdAt: NOW + 4 }));
    await repository.decide('ap-5', 'approved', NOW + 10);
    await repository.consume('ap-5', FINGERPRINT, NOW + 20);
    // Past expiry, so it is a timeout, not a cancellation: the goal cancel must
    // leave it for `expirePending`.
    await repository.createPending(requestRecord({ id: 'ap-6', createdAt: NOW + 5, expiresAt: NOW + 25 }));

    await expect(repository.cancelForGoal(WORKSPACE, 'goal-1', NOW + 30)).resolves.toEqual(['ap-1', 'ap-2']);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'cancelled', decidedAt: NOW + 10 });
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'cancelled', decidedAt: NOW + 30 });
    await expect(repository.getById('ap-3')).resolves.toMatchObject({ state: 'pending' });
    await expect(repository.getById('ap-4')).resolves.toMatchObject({ state: 'pending' });
    await expect(repository.getById('ap-5')).resolves.toMatchObject({ state: 'consumed' });
    await expect(repository.getById('ap-6')).resolves.toMatchObject({ state: 'pending', decidedAt: null });
    await expect(repository.expirePending(WORKSPACE, NOW + 30)).resolves.toEqual(['ap-6']);
    await expect(repository.getById('ap-6')).resolves.toMatchObject({ state: 'expired' });
    await expect(repository.cancelForGoal(WORKSPACE, 'goal-1', NOW + 40)).resolves.toEqual([]);
    await expect(repository.cancelForGoal('', 'goal-1', NOW + 40)).resolves.toEqual([]);
  });

  it('lists pending ids newest first and only for the requested workspace', async (): Promise<void> => {
    const { database, repository } = await setup();
    await new SqliteWorkspaceRepository(database).insert({
      id: 'ws-approval-2',
      displayName: 'Other approval workspace',
      rootPath: '/srv/unified-mpc/approval-2',
      realRootPath: '/srv/unified-mpc/approval-2',
      createdAt: '2026-10-29T00:00:00.000Z',
      lifecycleKind: 'goal',
    });
    await repository.createPending(requestRecord({ id: 'ap-1' }));
    await repository.createPending(requestRecord({ id: 'ap-2', createdAt: NOW + 1 }));
    await repository.createPending(requestRecord({ id: 'ap-3', workspaceId: 'ws-approval-2' }));

    await expect(repository.listPendingIds(WORKSPACE)).resolves.toEqual(['ap-2', 'ap-1']);
    await expect(repository.listPendingIds('ws-approval-2')).resolves.toEqual(['ap-3']);
    await expect(repository.listPendingIds('')).resolves.toEqual([]);

    // A decided row is no longer an approval a reply may address.
    await expect(repository.decide('ap-1', 'denied', NOW + 10)).resolves.toBe(true);
    await expect(repository.listPendingIds(WORKSPACE)).resolves.toEqual(['ap-2']);
  });

  it('caps the pending listing so one reply never reads an unbounded inbox', async (): Promise<void> => {
    const { repository } = await setup();
    for (let index = 0; index < MAX_PENDING_APPROVAL_IDS + 5; index += 1) {
      await expect(repository.createPending(requestRecord({
        id: `ap-${index}`, createdAt: NOW + index,
      }))).resolves.toBe(true);
    }
    const ids = await repository.listPendingIds(WORKSPACE);
    expect(ids).toHaveLength(MAX_PENDING_APPROVAL_IDS);
    // Newest kept: `created_at DESC` drops the oldest five out of the window.
    expect(ids[0]).toBe(`ap-${MAX_PENDING_APPROVAL_IDS + 4}`);
    expect(ids).not.toContain('ap-0');
  });

  it('answers goal-scoped live pending checks without the inbox cap or expired rows', async (): Promise<void> => {
    const { repository } = await setup();
    for (let index = 0; index < MAX_PENDING_APPROVAL_IDS + 5; index += 1) {
      await expect(repository.createPending(requestRecord({
        id: `ap-${index}`, createdAt: NOW + index,
      }))).resolves.toBe(true);
    }
    await repository.createPending(requestRecord({
      id: 'ap-other-goal', goalId: 'goal-2', createdAt: NOW + 200,
    }));
    await repository.createPending(requestRecord({
      id: 'ap-expired-only', goalId: 'goal-3', createdAt: NOW + 201, expiresAt: NOW + 300,
    }));

    // Even excluding a newest row, the oldest live sibling beyond the capped
    // inbox window still keeps the Goal waiting.
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-1', 'ap-104', NOW + 1_000))
      .resolves.toBe(true);
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-1', 'ap-1', NOW + 1_000))
      .resolves.toBe(true);
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-2', 'ap-none', NOW + 1_000))
      .resolves.toBe(true);
    // Excluded/expired/foreign-scope rows never block.
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-3', 'ap-none', NOW + 1_000))
      .resolves.toBe(false);
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-2', 'ap-other-goal', NOW + 1_000))
      .resolves.toBe(false);
    await expect(repository.hasPendingApprovalForGoal('ws-other', 'goal-1', 'ap-1', NOW + 1_000))
      .resolves.toBe(false);
    await expect(repository.hasPendingApprovalForGoal(WORKSPACE, 'goal-1', 'ap-1', NOW + 900_000))
      .resolves.toBe(false);
    await expect(repository.hasPendingApprovalForGoal('', 'goal-1', 'ap-1', NOW))
      .rejects.toThrow(RangeError);
  });

  it('lists decided history newest first, excluding pending rows and other workspaces', async (): Promise<void> => {
    const { database, repository } = await setup();
    await new SqliteWorkspaceRepository(database).insert({
      id: 'ws-approval-2',
      displayName: 'Other approval workspace',
      rootPath: '/srv/unified-mpc/approval-2',
      realRootPath: '/srv/unified-mpc/approval-2',
      createdAt: '2026-10-29T00:00:00.000Z',
      lifecycleKind: 'goal',
    });
    await repository.createPending(requestRecord({ id: 'ap-pending' }));
    await repository.createPending(requestRecord({ id: 'ap-approved', createdAt: NOW + 1 }));
    await repository.createPending(requestRecord({ id: 'ap-denied', createdAt: NOW + 2 }));
    await repository.createPending(requestRecord({ id: 'ap-consumed', createdAt: NOW + 3 }));
    await expect(repository.decide('ap-approved', 'approved', NOW + 10)).resolves.toBe(true);
    await expect(repository.decide('ap-denied', 'denied', NOW + 11)).resolves.toBe(true);
    await expect(repository.decide('ap-consumed', 'approved', NOW + 12)).resolves.toBe(true);
    await expect(repository.consume('ap-consumed', FINGERPRINT, NOW + 13)).resolves.toBe(true);

    const history = await repository.listHistory(WORKSPACE, 10);
    // `pending` is the inbox read, not history; ordering is newest-first.
    expect(history.map((row) => row.id)).toEqual(['ap-consumed', 'ap-denied', 'ap-approved']);
    expect(history[0]).toMatchObject({ state: 'consumed', consumedAt: NOW + 13 });

    await expect(repository.listHistory(WORKSPACE, 2)).resolves.toHaveLength(2);
    await expect(repository.listHistory('ws-approval-2', 10)).resolves.toEqual([]);
    await expect(repository.listHistory('', 10)).resolves.toEqual([]);
    // A limit no caller can use falls back to the capped default instead of scanning everything.
    await expect(repository.listHistory(WORKSPACE, 0)).resolves.toHaveLength(3);
  });

  it('round-trips and replays the optional blast-radius, reversibility and safeguard analysis', async (): Promise<void> => {    const { repository } = await setup();
    const analysis = {
      blastRadius: ['dist/a.js (inside the workspace)'],
      reversibility: {
        canUndo: false,
        summary: 'Generated build output can be recreated by the build command.',
        recovery: 'Run the documented build command.',
      },
      safeguards: ['Goal Workspace checkpoint'],
    };
    const record = requestRecord(analysis);
    await expect(repository.createPending(record)).resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toMatchObject(analysis);
    // Same record again replays as pending; changed analysis is a different frozen record.
    await expect(repository.createPending(record)).resolves.toBe(true);
    await expect(repository.createPending(requestRecord({
      ...analysis,
      blastRadius: ['dist/a.js and dist/b.js'],
    }))).resolves.toBe(false);
  });

  it('decodes missing, malformed or out-of-bounds stored analysis as absent', async (): Promise<void> => {
    const { database, repository } = await setup();
    // No analysis recorded: legacy and plain records must not invent one.
    await expect(repository.createPending(requestRecord())).resolves.toBe(true);
    const plain = await repository.getById('ap-1');
    expect(plain).not.toHaveProperty('blastRadius');
    expect(plain).not.toHaveProperty('reversibility');
    expect(plain).not.toHaveProperty('safeguards');

    // A row whose analysis is tampered past the domain bounds degrades to
    // "not analysed" instead of making the presentation throw.
    const tampered = JSON.stringify({ canUndo: true, summary: 'x'.repeat(2_049) });
    database.connection.prepare('UPDATE approval_requests SET reversibility_json = ? WHERE id = ?')
      .run(tampered, 'ap-1');
    const afterReversibilityTamper = await repository.getById('ap-1');
    expect(afterReversibilityTamper?.state).toBe('pending');
    expect(afterReversibilityTamper?.reversibility).toBeUndefined();
    database.connection.prepare('UPDATE approval_requests SET blast_radius_json = ? WHERE id = ?')
      .run(JSON.stringify(['ok', 7]), 'ap-1');
    const afterBlastRadiusTamper = await repository.getById('ap-1');
    expect(afterBlastRadiusTamper?.state).toBe('pending');
    expect(afterBlastRadiusTamper?.blastRadius).toBeUndefined();
  });

  it('replays the same analysis regardless of reversibility key order', async (): Promise<void> => {
    const { repository } = await setup();
    await expect(repository.createPending(requestRecord({
      reversibility: { canUndo: false, summary: 'Generated output can be rebuilt.', recovery: 'Run the build.' },
    }))).resolves.toBe(true);
    await expect(repository.createPending(requestRecord({
      reversibility: { recovery: 'Run the build.', summary: 'Generated output can be rebuilt.', canUndo: false },
    }))).resolves.toBe(true);
  });

  it('persists, replays and decodes target-state binding (#19 §14)', async (): Promise<void> => {
    const { repository } = await setup();
    const targetState: ApprovalTargetState = {
      version: 1,
      algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
      digest: `sha256:${'d'.repeat(64)}`,
      kind: 'composite',
    };
    const bound = requestRecord({ targetStateRequired: true, targetState });
    await expect(repository.createPending(bound)).resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({
      targetStateRequired: true,
      targetState,
    });
    // Same record replays; a different digest or kind is a different frozen record.
    await expect(repository.createPending(bound)).resolves.toBe(true);
    await expect(repository.createPending(requestRecord({
      targetStateRequired: true,
      targetState: { ...targetState, digest: `sha256:${'e'.repeat(64)}` },
    }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({
      targetStateRequired: true,
      targetState: { ...targetState, kind: 'git' },
    }))).resolves.toBe(false);
    await expect(repository.createPending(requestRecord({ targetStateRequired: false }))).resolves.toBe(false);
    expect((await repository.getById('ap-1'))?.targetState?.digest).toBe(targetState.digest);

    await expect(repository.createPending(requestRecord({ id: 'ap-2', targetStateRequired: false })))
      .resolves.toBe(true);
    const notRequired = await repository.getById('ap-2');
    expect(notRequired?.targetStateRequired).toBe(false);
    expect(notRequired).not.toHaveProperty('targetState');

    // Legacy rows with both columns null decode as absent, not malformed.
    await expect(repository.createPending(requestRecord({ id: 'ap-3' }))).resolves.toBe(true);
    const legacy = await repository.getById('ap-3');
    expect(legacy).not.toHaveProperty('targetStateRequired');
    expect(legacy).not.toHaveProperty('targetState');
  });

  it('migration 061 adds nullable target-state columns leaving legacy rows null', () => {
    const conn = new DatabaseSync(':memory:');
    try {
      conn.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY NOT NULL);');
      conn.prepare('INSERT INTO workspaces (id) VALUES (?)').run(WORKSPACE);
      conn.exec(APPROVAL_REQUEST_MIGRATION_SQL);
      conn.exec(APPROVAL_REQUEST_ANALYSIS_MIGRATION_SQL);
      conn.exec(APPROVAL_REQUEST_TARGET_STATE_MIGRATION_SQL);
      const columns = conn.prepare('PRAGMA table_info(approval_requests)').all()
        .map((row) => row as { name: string; notnull: number });
      const targetRequired = columns.find((column) => column.name === 'target_state_required');
      const targetJson = columns.find((column) => column.name === 'target_state_json');
      expect(targetRequired?.notnull).toBe(0);
      expect(targetJson?.notnull).toBe(0);
      conn.prepare(`
        INSERT INTO approval_requests (
          id, workspace_id, category, frozen_action_json, action_fingerprint, scope_json,
          effect_summary, consequence_summary, decline_effect, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'legacy', WORKSPACE, 'DESTRUCTIVE_FILE', '{}', FINGERPRINT, '{}',
        'summary', 'consequence', 'decline', NOW, NOW + 1,
      );
      const row = conn.prepare(
        'SELECT target_state_required, target_state_json FROM approval_requests WHERE id = ?',
      ).get('legacy') as { target_state_required: unknown; target_state_json: unknown };
      expect(row.target_state_required).toBeNull();
      expect(row.target_state_json).toBeNull();
    } finally {
      conn.close();
    }
  });

  it('atomically cancels only an approved matching row for target drift', async (): Promise<void> => {
    const { repository } = await setup();
    await expect(repository.cancelApprovedForTargetDrift?.('missing', FINGERPRINT, NOW + 5))
      .resolves.toBe(false);
    await expect(repository.cancelApprovedForTargetDrift?.('ap-1', 'bad', NOW + 5))
      .resolves.toBe(false);

    await repository.createPending(requestRecord());
    await expect(repository.cancelApprovedForTargetDrift?.('ap-1', FINGERPRINT, NOW + 5))
      .resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'pending' });

    await repository.decide('ap-1', 'approved', NOW + 1);
    await expect(repository.cancelApprovedForTargetDrift?.('ap-1', OTHER_FINGERPRINT, NOW + 5))
      .resolves.toBe(false);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({ state: 'approved' });
    await expect(repository.cancelApprovedForTargetDrift?.('ap-1', FINGERPRINT, NOW + 5))
      .resolves.toBe(true);
    await expect(repository.getById('ap-1')).resolves.toMatchObject({
      state: 'cancelled',
      decidedAt: NOW + 1,
      consumedAt: null,
    });
    await expect(repository.cancelApprovedForTargetDrift?.('ap-1', FINGERPRINT, NOW + 6))
      .resolves.toBe(false);

    await repository.createPending(requestRecord({ id: 'ap-2' }));
    await repository.decide('ap-2', 'approved', NOW + 1);
    await expect(repository.consume('ap-2', FINGERPRINT, NOW + 2)).resolves.toBe(true);
    await expect(repository.cancelApprovedForTargetDrift?.('ap-2', FINGERPRINT, NOW + 5))
      .resolves.toBe(false);
    await expect(repository.getById('ap-2')).resolves.toMatchObject({ state: 'consumed' });
  });
});
