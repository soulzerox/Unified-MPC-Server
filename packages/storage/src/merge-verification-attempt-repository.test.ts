import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from './database.js';
import {
  MergeVerificationAttemptStoreError,
  SqliteMergeVerificationAttemptRepository,
  type BeginMergeVerificationAttemptRequest,
} from './merge-verification-attempt-repository.js';

const REPOSITORY = 'soulzerox/Unified-MPC-Server';
const HEAD = '1111111111111111111111111111111111111111';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:05:00.000Z';

function attempt(
  overrides: Partial<BeginMergeVerificationAttemptRequest> = {},
): BeginMergeVerificationAttemptRequest {
  return {
    attemptId: 'attempt-1',
    repository: REPOSITORY,
    pullRequest: 305,
    headSha: HEAD,
    workspaceId: 'workspace-1',
    startedAt: NOW,
    ...overrides,
  };
}

describe('SqliteMergeVerificationAttemptRepository', () => {
  it('records a running attempt, then a terminal verdict bound to the receipt', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      const started = await repository.begin(attempt({ baseBranch: 'main' }));

      expect(started).toEqual({
        attemptId: 'attempt-1',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        baseBranch: 'main',
        workspaceId: 'workspace-1',
        status: 'running',
        startedAt: NOW,
        heartbeatAt: NOW,
      });

      expect(await repository.heartbeat('attempt-1', {
        heartbeatAt: '2026-10-27T10:01:00.000Z',
        gateName: 'pnpm test',
      })).toBe(true);

      const finished = await repository.finish('attempt-1', {
        status: 'completed',
        finishedAt: LATER,
        receiptRef: 'merge-verification:305@head:receipt',
      });

      expect(finished).toMatchObject({
        status: 'completed',
        gateName: 'pnpm test',
        finishedAt: LATER,
        receiptRef: 'merge-verification:305@head:receipt',
      });
      expect(await repository.list({ repository: REPOSITORY, pullRequest: 305 })).toEqual([finished]);
    } finally {
      database.close();
    }
  });

  it('rejects a duplicate attempt id and a second live attempt for the same exact head', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      await repository.begin(attempt());

      await expect(repository.begin(attempt())).rejects.toBeInstanceOf(MergeVerificationAttemptStoreError);
      await expect(repository.begin(attempt({ attemptId: 'attempt-2' }))).rejects.toMatchObject({
        reason: 'attempt_conflict',
      });

      await repository.finish('attempt-1', { status: 'failed', finishedAt: LATER, detail: 'gate failed' });
      await expect(repository.begin(attempt({ attemptId: 'attempt-2' }))).resolves.toMatchObject({
        attemptId: 'attempt-2',
        status: 'running',
      });
    } finally {
      database.close();
    }
  });

  it('reaps only stale running attempts and reports them as interrupted', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      await repository.begin(attempt({ attemptId: 'stale', startedAt: '2026-10-27T09:00:00.000Z' }));
      await repository.begin(attempt({
        attemptId: 'fresh',
        headSha: '2222222222222222222222222222222222222222',
        startedAt: '2026-10-27T09:59:30.000Z',
      }));

      const reaped = await repository.reapStale({ now: NOW, staleAfterMs: 90_000 });

      expect(reaped).toEqual(['stale']);
      expect(await repository.getById('stale')).toMatchObject({
        status: 'interrupted',
        finishedAt: NOW,
      });
      expect((await repository.getById('stale'))?.detail).toContain('heartbeat expired');
      expect(await repository.getById('fresh')).toMatchObject({ status: 'running' });
    } finally {
      database.close();
    }
  });

  it('never reports a stale attempt as live and never finishes an already-terminal attempt twice', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      await repository.begin(attempt({ startedAt: '2026-10-27T09:00:00.000Z' }));

      expect(await repository.findLive({
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        now: NOW,
        staleAfterMs: 90_000,
      })).toBeUndefined();

      await repository.markInterrupted('attempt-1', { finishedAt: NOW, detail: 'host restarted' });
      await expect(repository.finish('attempt-1', { status: 'completed', finishedAt: LATER })).rejects.toMatchObject({
        reason: 'attempt_conflict',
      });
    } finally {
      database.close();
    }
  });

  it('rejects malformed attempt identity instead of persisting it', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      await expect(repository.begin(attempt({ headSha: 'not-a-sha' }))).rejects.toMatchObject({
        reason: 'invalid_attempt',
      });
    } finally {
      database.close();
    }
  });

  it('persists a queued attempt that survives as the single live row for the exact head', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      const queued = await repository.enqueue({
        attemptId: 'queued-1',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        baseBranch: 'main',
        workspaceId: 'workspace-1',
        requestedAt: NOW,
      });

      expect(queued).toEqual({
        attemptId: 'queued-1',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        baseBranch: 'main',
        workspaceId: 'workspace-1',
        status: 'queued',
        startedAt: NOW,
        heartbeatAt: NOW,
      });

      // A queued row is durable, so it is never reaped as a stale runner.
      expect(await repository.reapStale({ now: LATER, staleAfterMs: 90_000 })).toEqual([]);
      expect(await repository.getById('queued-1')).toMatchObject({ status: 'queued' });

      // One live-or-queued row per exact head: neither a second queue entry nor a
      // fresh running attempt may be inserted beside it.
      await expect(repository.enqueue({
        attemptId: 'queued-2',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        requestedAt: LATER,
      })).rejects.toMatchObject({ reason: 'attempt_conflict' });
      await expect(repository.begin(attempt({ attemptId: 'running-2' }))).rejects.toMatchObject({
        reason: 'attempt_conflict',
      });

      expect(await repository.findActive({
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        now: LATER,
        staleAfterMs: 90_000,
      })).toMatchObject({ attemptId: 'queued-1', status: 'queued' });
    } finally {
      database.close();
    }
  });

  it('persists the trace id on attempts and keeps the queued trace when claimed (#136)', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      const queuedTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const callerTraceId = '5cf92f3577b34da6a3ce929d0e0e4737';

      const queued = await repository.enqueue({
        attemptId: 'queued-trace',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        traceId: queuedTraceId,
        requestedAt: NOW,
      });
      expect(queued).toMatchObject({ status: 'queued', traceId: queuedTraceId });
      expect(await repository.findActive({
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        now: LATER,
        staleAfterMs: 90_000,
      })).toMatchObject({ attemptId: 'queued-trace', traceId: queuedTraceId });

      const claimed = await repository.claimQueued('queued-trace', {
        claimedAt: LATER,
        traceId: callerTraceId,
      });
      expect(claimed).toMatchObject({ status: 'running', traceId: queuedTraceId });
      await repository.finish('queued-trace', { status: 'completed', finishedAt: LATER });

      const running = await repository.begin(attempt({ attemptId: 'running-trace', traceId: callerTraceId }));
      expect(running).toMatchObject({ status: 'running', traceId: callerTraceId });
      await expect(repository.begin(attempt({
        attemptId: 'bad-trace',
        headSha: '2222222222222222222222222222222222222222',
        traceId: 'not-a-trace-id',
      }))).rejects.toMatchObject({ reason: 'invalid_attempt' });
    } finally {
      database.close();
    }
  });

  it('fills a legacy queued attempt trace id on claim when the row has none', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      const traceId = '6cf92f3577b34da6a3ce929d0e0e4738';
      await repository.enqueue({
        attemptId: 'queued-legacy',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        requestedAt: NOW,
      });

      const claimed = await repository.claimQueued('queued-legacy', {
        claimedAt: LATER,
        traceId,
      });
      expect(claimed).toMatchObject({ status: 'running', traceId });
      await expect(repository.claimQueued('queued-legacy', { claimedAt: LATER })).rejects.toMatchObject({
        reason: 'attempt_conflict',
      });
    } finally {
      database.close();
    }
  });

  it('promotes exactly one queued attempt to running and keeps the row truthful', async () => {
    const database = new SqliteDatabase(':memory:');
    try {
      const repository = new SqliteMergeVerificationAttemptRepository(database);
      await repository.enqueue({
        attemptId: 'queued-1',
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        requestedAt: NOW,
      });

      const claimed = await repository.claimQueued('queued-1', {
        claimedAt: LATER,
        workspaceId: 'workspace-2',
      });
      expect(claimed).toMatchObject({
        status: 'running',
        workspaceId: 'workspace-2',
        startedAt: NOW,
        heartbeatAt: LATER,
      });

      // A second claim loses: only one runner may execute the gates.
      await expect(repository.claimQueued('queued-1', { claimedAt: LATER })).rejects.toMatchObject({
        reason: 'attempt_conflict',
      });

      expect(await repository.findActive({
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        now: LATER,
        staleAfterMs: 90_000,
      })).toMatchObject({ attemptId: 'queued-1', status: 'running' });

      const finished = await repository.finish('queued-1', {
        status: 'completed',
        finishedAt: LATER,
        receiptRef: 'merge-verification:305@head:receipt',
      });
      expect(finished).toMatchObject({ status: 'completed', receiptRef: 'merge-verification:305@head:receipt' });
      expect(await repository.findActive({
        repository: REPOSITORY,
        pullRequest: 305,
        headSha: HEAD,
        now: LATER,
        staleAfterMs: 90_000,
      })).toBeUndefined();
    } finally {
      database.close();
    }
  });
});
