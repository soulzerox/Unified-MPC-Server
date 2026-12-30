import { randomUUID } from 'node:crypto';

import { DEFAULT_HEAVY_JOB_HEARTBEAT_STALE_AFTER_MS } from '@unified-mpc/application';
import { appError, err, isTraceId, type Result } from '@unified-mpc/domain';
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
 * running when the CLI starts. Store throws after enqueue cancel the owned row best-effort,
 * and a settle throw never skips the in-process lease release or masks the run outcome; the
 * row then lives only until heartbeat-staleness recovery reaps it.
 */
export const CODE_INDEX_JOB_KIND = 'structural_code_index';

const QUEUE_LIMIT = 16;

export interface AdmittedCodeIndexInput<T> {
  readonly database: SqliteDatabase;
  /** Canonical repository id the heavy row is charged to. */
  readonly workspaceId: string;
  /** Bounded OTel trace id carried into durable admission when the caller has one (#136). */
  readonly traceId?: string;
  /** The admitted work; receives the process-signal abort for `--` cancellation. */
  readonly run: (signal: AbortSignal) => Promise<Result<T>>;
}

export async function runAdmittedCodeIndex<T>(input: AdmittedCodeIndexInput<T>): Promise<Result<T>> {
  const store = new SqliteHeavyJobQueueRepository(input.database);
  store.startHeartbeat();
  const controller = sharedProcessResourceAdmissionController();
  const queue = new HeavyJobWaiterQueue(controller, { store, maxQueued: QUEUE_LIMIT });
  const operationId = `code-index:${randomUUID()}`;
  const traceId = input.traceId !== undefined && isTraceId(input.traceId) ? input.traceId : undefined;
  const abort = new AbortController();
  const onSignal = (): void => { abort.abort(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let settled = false;
  let ownsQueuedRow = false;
  try {
    const enqueued = queue.enqueue({
      operationId,
      workspaceId: input.workspaceId,
      resourceClass: 'rag_indexing',
      cost: DEFAULT_RAG_INDEX_ADMISSION_COST,
      blocking: true,
      jobKind: CODE_INDEX_JOB_KIND,
      ...(traceId === undefined ? {} : { traceId }),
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
    ownsQueuedRow = true;
    try {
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
      // observe this job as still running after its slot frees. A settle throw must not
      // skip the in-process release or mask the run's own outcome: the row then lives
      // only until heartbeat-staleness recovery reaps it (bounded, not silent).
      try {
        queue.settle(lease.operationId, outcome, outcome);
      } catch {
        // Recovery-bound: the stale-heartbeat sweep settles the row later.
      }
      try {
        controller.release(lease);
      } catch {
        // Lease release is in-process bookkeeping; nothing durable to record.
      }
    };
    try {
      const outcome = await input.run(abort.signal);
      settleOnce(outcome.ok ? 'completed' : 'failed', grant.lease);
      return outcome;
    } catch (error) {
      settleOnce('failed', grant.lease);
      throw error;
    }
    } catch (error) {
      // A store throw between enqueue and settle (listLive, drain, cancel) must not
      // strand our queued row until recovery: cancel it best-effort, then rethrow
      // the original failure. A settled row is never cancelled.
      if (ownsQueuedRow && !settled) {
        try {
          queue.cancel(operationId);
        } catch {
          // Recovery-bound: the stale-heartbeat sweep settles the row later.
        }
      }
      throw error;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    store.close();
  }
}
