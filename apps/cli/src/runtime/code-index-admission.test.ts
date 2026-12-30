import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { err, ok } from '@unified-mpc/domain';
import { SqliteDatabase, SqliteHeavyJobQueueRepository } from '@unified-mpc/storage';
import { HeavyJobWaiterQueue, ResourceAdmissionController } from '@unified-mpc/workspace';

import { runAdmittedCodeIndex } from './code-index-admission.js';

const roots: string[] = [];
const WORKSPACE_ID = 'repo-admission-test';

afterEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function database(): Promise<{ db: SqliteDatabase; filename: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'code-index-admission-'));
  roots.push(root);
  const filename = path.join(root, 'state.sqlite');
  return { db: new SqliteDatabase(filename), filename };
}

function controller(): ResourceAdmissionController {
  return new ResourceAdmissionController({
    globalCost: 8,
    workspaceCost: 8,
    maxOperations: 4,
    resourceClassCost: { rag_indexing: 8 },
  });
}

/** Another process's heavy job: claimed and started in the shared store, lease held. */
function holdForeignSlot(filename: string): { queue: HeavyJobWaiterQueue; store: SqliteHeavyJobQueueRepository; operationId: string } {
  const db = new SqliteDatabase(filename);
  const store = new SqliteHeavyJobQueueRepository(db, {
    ownerId: 'owner-foreign',
    heartbeatIntervalMs: 0,
  });
  const queue = new HeavyJobWaiterQueue(controller(), { store });
  const operationId = 'foreign-heavy:1';
  queue.enqueue({
    operationId,
    workspaceId: WORKSPACE_ID,
    resourceClass: 'rag_indexing',
    cost: 8,
    blocking: true,
  });
  const grants = queue.drain();
  if (grants.length !== 1) throw new Error(`foreign slot not admitted: ${grants.length} grants`);
  return { queue, store, operationId };
}

describe('runAdmittedCodeIndex (#131 item 13)', () => {
  it('runs and settles completed when the heavy slot is free', async () => {
    const { db } = await database();
    try {
      let ran = false;
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => { ran = true; return ok('indexed'); },
      });
      expect(result).toEqual(ok('indexed'));
      expect(ran).toBe(true);
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('carries a valid traceId on the live queued row', async () => {
    const { db } = await database();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    try {
      let liveTraceId: string | undefined;
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        traceId,
        run: async () => {
          const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
          liveTraceId = store.listLive().find((row) => row.operationId.startsWith('code-index:'))?.traceId;
          return ok('indexed');
        },
      });
      expect(result).toEqual(ok('indexed'));
      expect(liveTraceId).toBe(traceId);
    } finally {
      db.close();
    }
  });

  it('omits an invalid traceId instead of failing admission', async () => {
    const { db } = await database();
    try {
      let liveTraceId: string | undefined = 'unset';
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        traceId: 'not-a-trace-id',
        run: async () => {
          const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
          liveTraceId = store.listLive().find((row) => row.operationId.startsWith('code-index:'))?.traceId;
          return ok('indexed');
        },
      });
      expect(result).toEqual(ok('indexed'));
      expect(liveTraceId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('refuses while a foreign owner holds a fresh running heavy job', async () => {
    const { db, filename } = await database();
    const foreign = holdForeignSlot(filename);
    try {
      let ran = false;
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => { ran = true; return ok('indexed'); },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('RESOURCE_PRESSURE');
      expect(result.error.details).toMatchObject({
        reason: 'heavy_job_active',
        activeOperationId: foreign.operationId,
      });
      expect(ran).toBe(false);
      // The refused claim is cancelled, not left queued behind the foreign job.
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive().map((row) => row.operationId)).toEqual([foreign.operationId]);
    } finally {
      db.close();
    }
  });

  it('admits past a stale foreign running row', async () => {
    const { db, filename } = await database();
    const foreign = holdForeignSlot(filename);
    // Backdate the foreign heartbeat beyond the 90s staleness grace.
    foreign.store.heartbeat(new Date(Date.now() - 120_000).toISOString());
    try {
      let ran = false;
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => { ran = true; return ok('indexed'); },
      });
      expect(result).toEqual(ok('indexed'));
      expect(ran).toBe(true);
    } finally {
      db.close();
    }
  });

  it('settles failed and propagates the refusal when the run fails', async () => {
    const { db } = await database();
    try {
      const failure = err(new Error('boom'));
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => failure,
      });
      expect(result.ok).toBe(false);
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('cancels its queued row when the store throws between enqueue and grant (#131)', async () => {
    const { db } = await database();
    try {
      vi.spyOn(SqliteHeavyJobQueueRepository.prototype, 'listLive').mockImplementation(() => {
        throw new Error('store down');
      });
      await expect(runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => ok('indexed'),
      })).rejects.toThrow('store down');
      vi.restoreAllMocks();
      // Best-effort cleanup removed the queued row instead of stranding it for recovery.
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('does not mask the run outcome or leak the lease when settle throws (#131)', async () => {
    const { db } = await database();
    try {
      vi.spyOn(SqliteHeavyJobQueueRepository.prototype, 'settle').mockImplementation(() => {
        throw new Error('settle down');
      });
      const result = await runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => ok('indexed'),
      });
      expect(result).toEqual(ok('indexed'));
      vi.restoreAllMocks();
      // The row itself is recovery-bound (heartbeat staleness), documented in the module:
      // exactly one live row remains because settle never landed.
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive().map((row) => row.state)).toEqual(['running']);
    } finally {
      db.close();
    }
  });

  it('settles failed and propagates when the run itself throws (#131)', async () => {
    const { db } = await database();
    try {
      await expect(runAdmittedCodeIndex({
        database: db,
        workspaceId: WORKSPACE_ID,
        run: async () => { throw new Error('run boom'); },
      })).rejects.toThrow('run boom');
      const store = new SqliteHeavyJobQueueRepository(db, { heartbeatIntervalMs: 0 });
      expect(store.listLive()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
