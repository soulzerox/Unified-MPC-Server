import { describe, expect, it } from 'vitest';
import type { PublishApprovalBinding } from '@unified-mpc/domain';
import { SqliteDatabase } from './database.js';
import {
  SqlitePublishApprovalRepository,
  type PublishApprovalRecord,
} from './publish-approval-repository.js';
import { SqliteWorkspaceRepository } from './workspace-repository.js';

const WORKSPACE = 'goal-publish-workspace';
const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(64);
const NOW = 1_780_000_000_000;
const TTL_MS = 15 * 60_000;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const LEASE_ID = 'lease-1';

function approval(overrides: Partial<PublishApprovalRecord> = {}): PublishApprovalRecord {
  return {
    approvalId: 'approval-1',
    workspaceId: WORKSPACE,
    remote: 'origin',
    branch: 'goal/publish',
    expectedSha: HEAD,
    approvedBy: 'host:desktop',
    approvedAt: NOW,
    expiresAt: NOW + TTL_MS,
    ...overrides,
  };
}

function binding(overrides: Partial<PublishApprovalBinding> = {}): PublishApprovalBinding {
  const record = approval();
  return {
    workspaceId: record.workspaceId,
    remote: record.remote,
    branch: record.branch,
    expectedSha: record.expectedSha,
    ...overrides,
  };
}

async function setup(): Promise<{ database: SqliteDatabase; repository: SqlitePublishApprovalRepository }> {
  const database = new SqliteDatabase(':memory:');
  const workspaces = new SqliteWorkspaceRepository(database);
  await workspaces.insert({
    id: WORKSPACE,
    displayName: 'Publish workspace',
    rootPath: '/srv/unified-mpc/publish',
    realRootPath: '/srv/unified-mpc/publish',
    createdAt: '2026-10-29T00:00:00.000Z',
    lifecycleKind: 'goal',
  });
  return { database, repository: new SqlitePublishApprovalRepository(database) };
}

describe('SqlitePublishApprovalRepository', () => {
  it('records a host approval and reads it back unconsumed', async () => {
    const { repository } = await setup();
    await expect(repository.record(approval())).resolves.toBe(true);
    await expect(repository.read('approval-1')).resolves.toEqual({
      ...approval(),
      consumedAt: null,
    });
  });

  it('refuses an approval for a workspace that does not exist', async () => {
    const { repository } = await setup();
    await expect(repository.record(approval({ workspaceId: 'forged-workspace' }))).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toBeNull();
  });

  it('is idempotent for the exact binding and refuses to widen a recorded approval', async () => {
    const { repository } = await setup();
    await expect(repository.record(approval())).resolves.toBe(true);
    await expect(repository.record(approval())).resolves.toBe(true);
    await expect(repository.record(approval({ branch: 'goal/other' }))).resolves.toBe(false);
    await expect(repository.record(approval({ expectedSha: NEXT_HEAD }))).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: null });
  });

  it('round-trips the force-with-lease remote head binding (#297)', async () => {
    const { repository } = await setup();
    const expectedRemoteSha = 'c'.repeat(40);
    await expect(repository.record(approval({ expectedRemoteSha }))).resolves.toBe(true);
    await expect(repository.read('approval-1')).resolves.toEqual({
      ...approval({ expectedRemoteSha }),
      consumedAt: null,
    });
    // A re-record under the same id cannot widen or narrow the lease binding.
    await expect(repository.record(approval({ expectedRemoteSha: 'd'.repeat(40) }))).resolves.toBe(false);
    await expect(repository.record(approval())).resolves.toBe(false);
  });

  it('refuses a malformed force-with-lease remote head without writing (#297)', async () => {
    const { repository } = await setup();
    await expect(repository.record(approval({ expectedRemoteSha: 'not-a-sha' }))).resolves.toBe(false);
    await expect(repository.record(approval({ expectedRemoteSha: 'A'.repeat(40) }))).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toBeNull();
  });

  it('consumes exactly once and never rewinds the consumption', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    await expect(repository.consume('approval-1', binding(), NOW + 1_000)).resolves.toBe(true);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: NOW + 1_000 });
    await expect(repository.consume('approval-1', binding(), NOW + 2_000)).resolves.toBe(false);
    await expect(repository.record(approval())).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: NOW + 1_000 });
  });

  it('refuses an approval at and after its expiry boundary', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    await expect(repository.consume('approval-1', binding(), approval().expiresAt)).resolves.toBe(false);
    await expect(repository.consume('approval-1', binding(), approval().expiresAt + 1)).resolves.toBe(false);
    await expect(repository.consume('approval-1', binding({ expectedSha: 'c'.repeat(40) }), approval().expiresAt)).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: null });
  });

  it('refuses a receipt bound to a different commit and keeps the stored binding spendable', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    await expect(repository.consume('approval-1', binding({ expectedSha: NEXT_HEAD }), NOW + 1_000)).resolves.toBe(false);
    await expect(repository.consume('approval-1', binding({ remote: 'upstream' }), NOW + 1_000)).resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: null });
    await expect(repository.consume('approval-1', binding(), NOW + 1_000)).resolves.toBe(true);
  });

  it('rejects malformed bindings without writing', async () => {
    const { repository } = await setup();
    const malformed: readonly Partial<PublishApprovalRecord>[] = [
      { approvalId: '' },
      { approvalId: 'a'.repeat(129) },
      { workspaceId: '' },
      { remote: '' },
      { remote: '../origin' },
      { remote: 'origin --upload-pack=x' },
      { remote: null as unknown as string },
      { branch: '' },
      { branch: '-force' },
      { branch: 'goal/publish branch' },
      { branch: 'goal/../main' },
      { branch: 'goal/publish.lock' },
      { expectedSha: 'a'.repeat(39) },
      { expectedSha: 'not-a-sha' },
      { approvedBy: '' },
      { approvedAt: -1 },
      { approvedAt: 1.5 },
      { expiresAt: NOW },
      { expiresAt: NOW - 1 },
    ];
    for (const overrides of malformed) {
      await expect(repository.record(approval(overrides))).resolves.toBe(false);
    }
    await expect(repository.read('approval-1')).resolves.toBeNull();
  });

  it('rejects an invalid consumption clock without spending the approval', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    for (const now of [-1, 1.5, Number.NaN, Number.MAX_VALUE]) {
      await expect(repository.consume('approval-1', binding(), now)).resolves.toBe(false);
    }
    await expect(repository.read('approval-1')).resolves.toEqual({ ...approval(), consumedAt: null });
  });

  it('reads no approval for an out-of-range identifier', async () => {
    const { repository } = await setup();
    await expect(repository.read('')).resolves.toBeNull();
    await expect(repository.read('a'.repeat(129))).resolves.toBeNull();
  });

  it('reports the ledger state for one exact binding', async () => {
    const { repository } = await setup();
    const exact = { workspaceId: WORKSPACE, remote: 'origin', branch: 'goal/publish', expectedSha: HEAD };
    await expect(repository.inspect(exact, NOW)).resolves.toBe('missing');
    await repository.record(approval());
    await expect(repository.inspect(exact, NOW)).resolves.toBe('pending');
    await expect(repository.inspect({ ...exact, expectedSha: NEXT_HEAD }, NOW)).resolves.toBe('missing');
    await expect(repository.inspect({ ...exact, branch: 'goal/other' }, NOW)).resolves.toBe('missing');
    await expect(repository.inspect(exact, approval().expiresAt)).resolves.toBe('expired');
    await repository.consume('approval-1', binding(), NOW + 1_000);
    await expect(repository.inspect(exact, NOW + 1_000)).resolves.toBe('consumed');
  });

  it('prefers a live receipt over an expired one for the same binding', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    await repository.record(approval({
      approvalId: 'approval-2',
      approvedAt: NOW + TTL_MS + 1,
      expiresAt: NOW + (2 * TTL_MS) + 1,
    }));
    await expect(repository.inspect({
      workspaceId: WORKSPACE, remote: 'origin', branch: 'goal/publish', expectedSha: HEAD,
    }, NOW + TTL_MS + 1)).resolves.toBe('pending');
  });

  it('fails closed to missing for a malformed binding or clock', async () => {
    const { repository } = await setup();
    await repository.record(approval());
    const binding = { workspaceId: WORKSPACE, remote: 'origin', branch: 'goal/publish', expectedSha: HEAD };
    await expect(repository.inspect({ ...binding, expectedSha: 'not-a-sha' }, NOW)).resolves.toBe('missing');
    await expect(repository.inspect({ ...binding, remote: '../origin' }, NOW)).resolves.toBe('missing');
    await expect(repository.inspect(binding, -1)).resolves.toBe('missing');
    await expect(repository.inspect(binding, 1.5)).resolves.toBe('missing');
  });

  it('enforces the binding shape in SQLite even when a row is written directly', async () => {
    const { database } = await setup();
    const insertDirect = (approvalId: string, workspaceId: string, expiresAt: number): void => {
      database.connection.prepare(`
        INSERT INTO publish_approvals (
          approval_id, workspace_id, remote, branch, expected_sha, approved_by,
          approved_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(approvalId, workspaceId, 'origin', 'goal/publish', HEAD, 'host:desktop', NOW, expiresAt);
    };
    expect(() => insertDirect('direct-1', WORKSPACE, NOW)).toThrow();
    expect(() => insertDirect('direct-2', 'missing-workspace', NOW + 1_000)).toThrow();
  });

  it('round-trips the credential binding a receipt was minted with', async () => {
    const { repository } = await setup();
    const bound = approval({ pushUrlFingerprint: FINGERPRINT, leaseId: LEASE_ID });
    await expect(repository.record(bound)).resolves.toBe(true);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...bound, consumedAt: null });
  });

  it('refuses a half-bound or malformed credential receipt without writing', async () => {
    const { repository } = await setup();
    await expect(repository.record(approval({ pushUrlFingerprint: FINGERPRINT }))).resolves.toBe(false);
    await expect(repository.record(approval({ leaseId: LEASE_ID }))).resolves.toBe(false);
    await expect(repository.record(approval({ pushUrlFingerprint: 'sha256:not-a-digest', leaseId: LEASE_ID })))
      .resolves.toBe(false);
    await expect(repository.record(approval({ pushUrlFingerprint: FINGERPRINT, leaseId: 'bad lease id' })))
      .resolves.toBe(false);
    await expect(repository.read('approval-1')).resolves.toBeNull();
  });

  it('keeps a credential binding spendable only for its exact binding', async () => {
    const { repository } = await setup();
    const bound = approval({ pushUrlFingerprint: FINGERPRINT, leaseId: LEASE_ID });
    await repository.record(bound);
    await expect(repository.consume('approval-1', binding(), NOW + 1_000)).resolves.toBe(true);
    await expect(repository.read('approval-1')).resolves.toEqual({ ...bound, consumedAt: NOW + 1_000 });
  });
});
