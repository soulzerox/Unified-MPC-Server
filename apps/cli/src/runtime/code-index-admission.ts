import { randomUUID } from 'node:crypto';

import { DEFAULT_HEAVY_JOB_HEARTBEAT_STALE_AFTER_MS } from '@unified-mpc/application';
import { appError, err, type Result } from '@unified-mpc/domain';
import { SqliteHeavyJobQueueRepository, type SqliteDatabase } from '@unified-mpc/storage';
import {
  DEFAULT_RAG_INDEX_ADMISSION_COST,
  HeavyJobWaiterQueue,
  sharedProcessResourceAdmissionController,
  type ResourceAdmissionLease,
} from '@unified-mpc/workspace';

/**
 * Durable cross-process admission for the standalone `code index` CLI (#131 item 13, option A).
 *
 * The server tool already admits through the process-owned controller, but a CLI invocation is
 * its own process with an empty controller, so it used to admit itself while the server ran a
 * heavy verification. The durable heavy-job queue is the shared truth: this process enqueues a
 * row in the same SQLite store, refuses while another owner's fresh running row holds the heavy
 * slot, drains its own row through its local controller, and settles the row on every exit.
 *
 * The foreign-running check is a list-then-start sequence, so two CLI processes can still race
 * inside the window between the check and `start()` — the same residual class as the secret
 * gate's TOCTOU. What it closes is the sustained-overlap case: a server-side heavy job already
 * running when the CLI starts.
 */
export const CODE_INDEX_JOB_KIND = 'structural_code_index';

const QUEUE_LIMIT = 16;

export interface AdmittedCodeIndexInput<T> {
  readonly database: SqliteDatabase;
  /** Canonical repository id the heavy row is charged to. */
  readonly workspaceId: string;
  /** The admitted work; receives the process-signal abort for `--` cancellation. */
  readonly run: (signal: AbortSignal) => Promise<Result<T>>;
}

export async function runAdmittedCodeIndex<T>(input: AdmittedCodeIndexInput<T>): Promise<Result<T>> {
  const store = new SqliteHeavyJobQueueRepository(input.database);
  store.startHeartbeat();
  const controller = sharedProcessResourceAdmissionController();
  const queue = new HeavyJobWaiterQueue(controller, { store, maxQueued: QUEUE_LIMIT });
  const operationId = `code-index:${randomUUID()}`;
  const abort = new AbortController();
  const onSignal = (): void => { abort.abort(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let settled = false;
  try {
    const enqueued = queue.enqueue({
      operationId,
      workspaceId: input.workspaceId,
      resourceClass: 'rag_indexing',
      cost: DEFAULT_RAG_INDEX_ADMISSION_COST,
      blocking: true,
      jobKind: CODE_INDEX_JOB_KIND,
    });
    if (enqueued.status === 'rejected') {
      return err(appError(
        'RESOURCE_PRESSURE',
        `structural indexing rejected: heavy queue is full (${enqueued.code})`,
        true,
        { reason: enqueued.code, depth: enqueued.depth },
      ));
    }
    if (enqueued.status === 'coalesced' && !enqueued.queued) {
      return err(appError(
        'RESOURCE_PRESSURE',
        'structural indexing rejected: the same operation is already running elsewhere',
        true,
        { reason: 'operation_already_running', depth: enqueued.depth },
      ));
    }
    const foreign = store.listLive().find((row) => row.state === 'running'
      && row.operationId !== operationId
      && Date.now() - Date.parse(row.heartbeatAt) <= DEFAULT_HEAVY_JOB_HEARTBEAT_STALE_AFTER_MS);
    if (foreign !== undefined) {
      queue.cancel(operationId);
      return err(appError(
        'RESOURCE_PRESSURE',
        `structural indexing refused: heavy job ${foreign.operationId} is running in another process`,
        true,
        { reason: 'heavy_job_active', activeOperationId: foreign.operationId, depth: enqueued.depth },
      ));
    }
    const grant = queue.drain().find((admission) => admission.lease.operationId === operationId);
    if (grant === undefined) {
      queue.cancel(operationId);
      return err(appError(
        'RESOURCE_PRESSURE',
        'structural indexing rejected by resource admission',
        true,
        { reason: 'not_admitted', depth: enqueued.depth },
      ));
    }
    const settleOnce = (outcome: 'completed' | 'failed', lease: ResourceAdmissionLease): void => {
      if (settled) return;
      settled = true;
      // Settle the durable row before releasing capacity, so a concurrent CLI can never
      // observe this job as still running after its slot frees.
      queue.settle(lease.operationId, outcome, outcome);
      controller.release(lease);
    };
    try {
      const outcome = await input.run(abort.signal);
      settleOnce(outcome.ok ? 'completed' : 'failed', grant.lease);
      return outcome;
    } catch (error) {
      settleOnce('failed', grant.lease);
      throw error;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    store.close();
  }
}
