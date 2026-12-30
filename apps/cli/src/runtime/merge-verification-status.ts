import {
  evaluateMergeEvidence,
  type MergeEvidenceDecision,
  type MergeVerificationReceipt,
  type RepositoryMergePolicy,
} from '@unified-mpc/domain';

export type MergeVerificationStatusAttemptState = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';

export interface MergeVerificationStatusAttemptView {
  readonly attemptId: string;
  readonly headSha: string;
  readonly status: MergeVerificationStatusAttemptState;
  readonly baseBranch?: string;
  readonly workspaceId?: string;
  readonly traceId?: string;
  readonly gateName?: string;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly finishedAt?: string;
  readonly detail?: string;
  readonly receiptRef?: string;
}

export interface MergeVerificationStatusReceiptView {
  readonly receiptRef: string;
  readonly sequence: number;
  readonly headSha: string;
  readonly createdAt: string;
  readonly recordedAt: string;
}

export interface MergeVerificationStatusResult {
  readonly repository: string;
  readonly pullRequest: number;
  readonly headSha?: string;
  readonly attempts: readonly MergeVerificationStatusAttemptView[];
  readonly receipts: readonly MergeVerificationStatusReceiptView[];
  readonly latestReceiptRef?: string;
  readonly decision?: MergeEvidenceDecision;
}

export interface MergeVerificationStatusRequest {
  readonly repository: string;
  readonly pullRequest: number;
  readonly headSha?: string;
  readonly limit?: number;
}

interface AttemptSourceRecord {
  readonly attemptId: string;
  readonly headSha: string;
  readonly status: MergeVerificationStatusAttemptState;
  readonly baseBranch?: string;
  readonly workspaceId?: string;
  readonly traceId?: string;
  readonly gateName?: string;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly finishedAt?: string;
  readonly detail?: string;
  readonly receiptRef?: string;
}

interface ReceiptSourceRecord {
  readonly receiptRef: string;
  readonly sequence: number;
  readonly receipt: MergeVerificationReceipt;
  readonly recordedAt: string;
}

export interface MergeVerificationStatusDependencies {
  readonly attempts: {
    list(request: {
      readonly repository: string;
      readonly pullRequest: number;
      readonly headSha?: string;
      readonly limit?: number;
    }): Promise<readonly AttemptSourceRecord[]>;
    /**
     * One row by id, for the closure probe's single-attempt question.
     *
     * ponytail: optional so the projection's existing callers and fixtures stay
     * unchanged; a caller that omits it gets `unknown`, which keeps the pin
     * instead of releasing it. Add it to every caller when a second one needs a
     * verdict.
     */
    getById?(attemptId: string): Promise<AttemptSourceRecord | undefined>;
  };
  readonly receipts: {
    listForExactHead(request: {
      readonly repository: string;
      readonly pullRequest: number;
      readonly headSha: string;
      readonly limit?: number;
    }): Promise<readonly ReceiptSourceRecord[]>;
    listForPullRequest(request: {
      readonly repository: string;
      readonly pullRequest: number;
      readonly limit?: number;
    }): Promise<readonly ReceiptSourceRecord[]>;
  };
  readonly policy: {
    getByRepository(repository: string): Promise<RepositoryMergePolicy | undefined>;
  };
  readonly now?: () => Date;
  readonly staleAfterMs?: number;
}

export interface MergeVerificationStatusPort {
  get(request: MergeVerificationStatusRequest): Promise<MergeVerificationStatusResult>;

  /**
   * Whether the attempt behind this id can still be running.
   *
   * This is the same reading `get` applies, asked about one row: a `running`
   * attempt whose heartbeat expired is `interrupted`, which is `gone` because the
   * runner that owned it never reported. An id this host never wrote, an attempt
   * of another workspace and an unreadable row are `unknown` — none of them is
   * evidence the verification ended.
   */
  attemptState(request: {
    readonly attemptId: string;
    readonly workspaceId: string;
  }): Promise<MergeVerificationAttemptLiveness>;
}

/** The verdict a closure probe may act on: only `gone` releases a pin. */
export type MergeVerificationAttemptLiveness = 'live' | 'gone' | 'unknown';

const LIVE_ATTEMPT_STATES: ReadonlySet<MergeVerificationStatusAttemptState> = new Set(['queued', 'running']);
const GONE_ATTEMPT_STATES: ReadonlySet<MergeVerificationStatusAttemptState> = new Set([
  'completed', 'failed', 'interrupted',
]);

const DEFAULT_STALE_AFTER_MS = 90_000;
const EXPIRED_DETAIL = 'Heartbeat expired without a verdict; the runner never reported completion';
const RECONCILED_DETAIL = 'The attempt was never closed by its runner, but a persisted exact-head receipt '
  + 'recorded after it started carries the verdict; the receipt is authoritative.';
const QUEUED_DETAIL = 'Queued behind heavy admission; no gate has run and no receipt exists yet. '
  + 'A merge_verification_run for this exact head claims it.';

/**
 * Read-only projection of durable verification state.
 *
 * This port never writes: a `running` row whose heartbeat expired is *reported* as
 * `interrupted`, and the owning runner repairs the stored row on its next attempt. That keeps
 * `merge_verification_status` genuinely read-only while still refusing to claim that a dead
 * runner is working. One exception is reconciled from durable evidence, never assumed: when a
 * receipt for the exact head was persisted after the attempt started, the verdict survived the
 * dead runner, so the attempt is projected as `completed` with that receipt. No decision is
 * derived without an exact head, a persisted receipt and the most recent base branch a
 * verification attempt observed.
 */
export function createMergeVerificationStatusPort(
  deps: MergeVerificationStatusDependencies,
): MergeVerificationStatusPort {
  const now = deps.now ?? ((): Date => new Date());
  const staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;

  return {
    async get(request: MergeVerificationStatusRequest): Promise<MergeVerificationStatusResult> {
      const observedAt = now().toISOString();
      const staleCutoff = Date.parse(observedAt) - staleAfterMs;

      const attempts = request.headSha === undefined
        ? await deps.attempts.list({
            repository: request.repository,
            pullRequest: request.pullRequest,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          })
        : await deps.attempts.list({
            repository: request.repository,
            pullRequest: request.pullRequest,
            headSha: request.headSha,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          });

      const receipts = request.headSha === undefined
        ? await deps.receipts.listForPullRequest({
            repository: request.repository,
            pullRequest: request.pullRequest,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          })
        : await deps.receipts.listForExactHead({
            repository: request.repository,
            pullRequest: request.pullRequest,
            headSha: request.headSha,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          });

      const latest = receipts[0];
      const baseBranch = attempts.find((attempt) => attempt.baseBranch !== undefined)?.baseBranch;
      const policy = request.headSha === undefined || latest === undefined || baseBranch === undefined
        ? undefined
        : await deps.policy.getByRepository(request.repository);

      const decision = policy === undefined || latest === undefined || request.headSha === undefined || baseBranch === undefined
        ? undefined
        : evaluateMergeEvidence(policy, {
            repository: request.repository,
            pullRequest: request.pullRequest,
            headSha: request.headSha,
            baseBranch,
            ...(latest.receipt.baseSha === undefined ? {} : { baseSha: latest.receipt.baseSha }),
          }, latest.receipt);

      return {
        repository: request.repository,
        pullRequest: request.pullRequest,
        ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
        attempts: attempts.map((record) => toAttemptView(record, staleCutoff, receipts)),
        receipts: receipts.map((record) => ({
          receiptRef: record.receiptRef,
          sequence: record.sequence,
          headSha: record.receipt.headSha,
          createdAt: record.receipt.createdAt,
          recordedAt: record.recordedAt,
        })),
        ...(latest === undefined ? {} : { latestReceiptRef: latest.receiptRef }),
        ...(decision === undefined ? {} : { decision }),
      };
    },

    async attemptState({ attemptId, workspaceId }): Promise<MergeVerificationAttemptLiveness> {
      const read = deps.attempts.getById;
      if (read === undefined) return 'unknown';
      let record: AttemptSourceRecord | undefined;
      try {
        record = await read.call(deps.attempts, attemptId);
      } catch {
        return 'unknown';
      }
      if (record === undefined) return 'unknown';
      // An attempt recorded for another workspace says nothing about this one.
      if (record.workspaceId !== workspaceId) return 'unknown';
      const staleCutoff = Date.parse(now().toISOString()) - staleAfterMs;
      const state = record.status === 'running' && Date.parse(record.heartbeatAt) <= staleCutoff
        ? 'interrupted'
        : record.status;
      if (LIVE_ATTEMPT_STATES.has(state)) return 'live';
      if (GONE_ATTEMPT_STATES.has(state)) return 'gone';
      // A state added later is not evidence the verification ended.
      return 'unknown';
    },
  };
}

function toAttemptView(
  record: AttemptSourceRecord,
  staleCutoff: number,
  receipts: readonly ReceiptSourceRecord[],
): MergeVerificationStatusAttemptView {
  const expired = record.status === 'running' && Date.parse(record.heartbeatAt) <= staleCutoff;
  const queued = record.status === 'queued';
  const recovered = queued ? undefined : findReceiptRecordedAfterAttemptStart(record, receipts);
  if (recovered !== undefined && (expired || record.status === 'interrupted')) {
    return {
      attemptId: record.attemptId,
      headSha: record.headSha,
      status: 'completed',
      ...(record.baseBranch === undefined ? {} : { baseBranch: record.baseBranch }),
      ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId }),
      ...(record.traceId === undefined ? {} : { traceId: record.traceId }),
      ...(record.gateName === undefined ? {} : { gateName: record.gateName }),
      startedAt: record.startedAt,
      heartbeatAt: record.heartbeatAt,
      finishedAt: recovered.recordedAt,
      detail: RECONCILED_DETAIL,
      receiptRef: recovered.receiptRef,
    };
  }
  return {
    attemptId: record.attemptId,
    headSha: record.headSha,
    status: expired ? 'interrupted' : record.status,
    ...(record.baseBranch === undefined ? {} : { baseBranch: record.baseBranch }),
    ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId }),
    ...(record.traceId === undefined ? {} : { traceId: record.traceId }),
    ...(record.gateName === undefined ? {} : { gateName: record.gateName }),
    startedAt: record.startedAt,
    heartbeatAt: record.heartbeatAt,
    ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
    ...(record.detail === undefined && !expired && !queued
      ? {}
      : { detail: record.detail ?? (expired ? EXPIRED_DETAIL : QUEUED_DETAIL) }),
    ...(record.receiptRef === undefined ? {} : { receiptRef: record.receiptRef }),
  };
}

/**
 * A receipt recorded at or after the attempt started is the durable verdict that attempt was
 * producing, even when its runner died before closing the row. Receipts recorded earlier belong
 * to a previous verification of the same head and must not make a dead re-run look complete.
 */
function findReceiptRecordedAfterAttemptStart(
  record: AttemptSourceRecord,
  receipts: readonly ReceiptSourceRecord[],
): ReceiptSourceRecord | undefined {
  const startedAt = Date.parse(record.startedAt);
  if (!Number.isFinite(startedAt)) return undefined;
  // A reaped attempt was closed at `finishedAt`, so a later receipt belongs to a later attempt.
  const finishedAt = record.finishedAt === undefined ? undefined : Date.parse(record.finishedAt);
  return receipts.find((entry) => {
    const recordedAt = Date.parse(entry.recordedAt);
    if (entry.receipt.headSha.toLowerCase() !== record.headSha.toLowerCase()) return false;
    if (recordedAt < startedAt) return false;
    return finishedAt === undefined || !Number.isFinite(finishedAt) || recordedAt <= finishedAt;
  });
}
