import {
  canonicalJsonStringify,
  computeApprovalActionFingerprint,
  fingerprintCanonicalJson,
  isActionFingerprint,
  isApprovalTargetState,
  isTraceId,
  isValidApprovalRequestRecord,
  MAX_APPROVAL_HISTORY_ENTRIES,
  parseApprovalDecisionReply,
  buildApprovalPresentationRequest,
  renderApprovalPresentation,
  renderApprovalSummary,
  type ApprovalPresentationOptions,
  type ApprovalPresentationRequest,
  type ApprovalRequestRecord,
  type ApprovalRequestState,
  type ApprovalRequestStorePort,
  type ApprovalReversibility,
  type ApprovalRiskCategory,
  type ApprovalTargetState,
  type GoalStatus,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import {
  consumeApprovalForExecution,
  type ApprovalExecutionResult,
  type PolicyRequest,
} from '@unified-mpc/permissions';

/**
 * Approval lifecycle service (#19 phase 2): creates pending approval
 * requests from a frozen action + approved policy scope, records the
 * human decision, and spends the approval at execution time.
 *
 * The fingerprint is always computed here from the canonical frozen
 * action — callers never assert one — and `executeApproved`
 * recomputes it from the frozen action presented at execution, so a
 * mutated action fails the gate's fingerprint check before scope is
 * even considered. Creation refuses (returns `null`) on non-JSON
 * frozen actions/scopes, invalid clocks/TTLs, and store refusal;
 * decision and sweep delegate to the store's once-only semantics and
 * fail closed on store errors. This service grants nothing by
 * itself: only the permissions gate spending an approved,
 * exact-fingerprint, exact-scope record authorizes execution.
 * ToolRegistry wiring is a later #19 phase.
 */

export const MAX_APPROVAL_TTL_MS = 86_400_000;

export interface CreateApprovalRequestInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly traceId?: string;
  readonly category: ApprovalRiskCategory;
  /** Plain JSON data only; canonicalized + fingerprinted by this service. */
  readonly frozenAction: unknown;
  readonly scope: PolicyRequest;
  readonly agentRationale?: string;
  readonly effectSummary: string;
  readonly consequenceSummary: string;
  readonly declineEffect: string;
  readonly blastRadius?: readonly string[];
  readonly reversibility?: ApprovalReversibility;
  readonly safeguards?: readonly string[];
  readonly uncertainty?: readonly string[];
  /** #19 §14: whether the target-state digest is required at spend; new requests always set it. */
  readonly targetStateRequired?: boolean;
  readonly targetState?: ApprovalTargetState;
  readonly now: number;
  readonly ttlMs: number;
}

export interface CreatedApprovalRequest {
  readonly approvalId: string;
  readonly actionFingerprint: string;
}

export interface CancelGoalApprovalsInput {
  /** Workspace whose goal is being cancelled; the goal's grants are scoped to it. */
  readonly workspaceId: string;
  readonly goalId: string;
  readonly now: number;
}

/**
 * One audit fact of the approval lifecycle (#19 §20). Events carry identity and
 * classification only: the frozen action, the policy scope and the human-readable
 * summaries stay in the approval record, so an audit sink never becomes a second
 * place where request content (and whatever a caller embedded in it) is stored.
 */
export type ApprovalLifecycleEvent = {
  readonly type: 'requested' | 'approved' | 'denied' | 'consumed' | 'cancelled' | 'expired';
  readonly at: number;
  readonly approvalId: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly traceId?: string;
  readonly category: ApprovalRiskCategory;
  readonly actionFingerprint: string;
  /** Bounded cancellation reason for target-state drift (#19 §14); absent otherwise. */
  readonly reason?: 'target-drift';
};

/** Audit sink for lifecycle facts. A failing sink never changes a lifecycle outcome. */
export interface ApprovalLifecycleEventSink {
  record(event: ApprovalLifecycleEvent): void | Promise<void>;
}

/**
 * Goal-liveness seam for the spend side of #19 §13: a grant scoped to a goal must
 * die with that goal, including the window where a request passes the mutation
 * fence just before cancellation and lands after the revocation sweep. Structural;
 * the runtime adapter reads the durable goal and reports only `active` as live.
 */
export interface ApprovalGoalLivenessPort {
  isGoalLive(workspaceId: string, goalId: string): Promise<boolean>;
}

/**
 * The one mapping from durable `GoalStatus` to spend-side liveness. Only `active`
 * is live: `blocked` is a `GoalTerminalStatus` (a goal that blocked is finished and
 * its approvals are revoked like any other terminal goal), and `completed`,
 * `failed` and `cancelled` are terminal too. Kept here so the adapter and its tests
 * share one predicate instead of restating the set inline.
 */
export function isLiveApprovalGoalStatus(status: GoalStatus): boolean {
  return status === 'active';
}

export interface ApprovalRequestServiceOptions {
  readonly eventSink?: ApprovalLifecycleEventSink;
  readonly goalLiveness?: ApprovalGoalLivenessPort;
  /** Language tag for rendered presentations (#19 §23). Presentation only: never alters the record, fingerprint or reply tokens. */
  readonly presentationLocale?: string;
}

export interface DecideFromReplyInput {
  /** The human's reply, exactly as received from the client. */
  readonly reply: string;
  /** Requests the caller considers pending and visible to that human. */
  readonly pendingRequestIds: readonly string[];
  /** Workspace whose approval inbox the reply came from. */
  readonly workspaceId: string;
  readonly now: number;
}

export interface DecideClientReplyInput {
  /** The human's reply, exactly as received from the client. */
  readonly reply: string;
  /** Workspace whose approval inbox the reply came from; the pending list is read from it. */
  readonly workspaceId: string;
  readonly now: number;
}

export interface ListPendingApprovalsInput {
  /** Workspace whose approval inbox is being read. */
  readonly workspaceId: string;
  readonly now: number;
}

export interface PendingApprovalSummary {
  readonly requestId: string;
  readonly expiresAt: number;
  /**
   * Plain-language presentation of the stored request. The Approve/Deny lines
   * it prints are interpreted by the decision surface, never by the model, and
   * printing them grants nothing.
   */
  readonly presentation: string;
  /**
   * The same presentation without the exact-scope block, the action fingerprint,
   * the timestamps or the reply lines. A read-only surface shows this one, so it
   * cannot hand a client the frozen action's identity or a reply it must never
   * issue on the operator's behalf.
   */
  readonly summary: string;
  /** Structured fields for read-only/intent presentation adapters (#19 slice 43/2). */
  readonly presentationRequest: ApprovalPresentationRequest;
  /** Bounded creation trace id for operator-surface correlation (#136). */
  readonly traceId?: string;
}

export type ListPendingApprovalsResult =
  | { readonly ok: true; readonly requests: readonly PendingApprovalSummary[] }
  | { readonly ok: false; readonly reason: 'malformed-request' | 'store-failed' };

export interface ListApprovalHistoryInput {
  /** Workspace whose decided history is being read. */
  readonly workspaceId: string;
  readonly now: number;
  /** Rows to return; defaults to `MAX_APPROVAL_HISTORY_ENTRIES` and must not exceed it. */
  readonly limit?: number;
}

/** One decided row as a human-facing surface reads it: no frozen action, no fingerprint. */
export interface ApprovalHistoryRow {
  readonly requestId: string;
  readonly state: Exclude<ApprovalRequestState, 'pending'>;
  readonly category: ApprovalRiskCategory;
  readonly goalId?: string;
  readonly effectSummary: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
}

export type ListApprovalHistoryResult =
  | { readonly ok: true; readonly rows: readonly ApprovalHistoryRow[] }
  | { readonly ok: false; readonly reason: 'malformed-request' | 'store-failed' };

export type ApprovalReplyRefusalReason =
  | 'malformed-request'
  | 'not-a-command'
  | 'missing-id'
  | 'ambiguous-pending'
  | 'unknown-request'
  | 'not-found'
  | 'workspace-mismatch'
  | 'not-pending'
  | 'expired'
  | 'store-failed';

export type DecideFromReplyResult =
  | { readonly ok: true; readonly requestId: string; readonly state: 'approved' | 'denied' }
  | { readonly ok: false; readonly reason: ApprovalReplyRefusalReason };

/**
 * Refusals for a decision addressed by exact `approvalId` + `actionFingerprint`
 * (#19 approval broker). `fingerprint-mismatch` is separate from `not-found`
 * and `not-pending` so a caller with a stale action never reaches a dialog or a
 * write under another record's identity.
 */
export type ApprovalIdentityRefusalReason =
  | 'malformed-request'
  | 'not-found'
  | 'fingerprint-mismatch'
  | 'not-pending'
  | 'expired'
  | 'store-failed';

export interface DescribeApprovalDecisionInput {
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly now: number;
}

export interface ApprovalDecisionDescription {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly actionFingerprint: string;
  /** Presentation rendered from the stored record, never caller-supplied text. */
  readonly presentation: string;
  /** Structured fields a presentation adapter may see; no fingerprint or scope. */
  readonly presentationRequest: ApprovalPresentationRequest;
  /** Bounded creation trace id for broker dialog correlation (#136). */
  readonly traceId?: string;
}

export type DescribeApprovalDecisionResult =
  | { readonly ok: true; readonly description: ApprovalDecisionDescription }
  | { readonly ok: false; readonly reason: ApprovalIdentityRefusalReason };

export interface DecideApprovalByIdentityInput {
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly decision: 'approve' | 'deny';
  readonly now: number;
}

export type DecideApprovalByIdentityResult =
  | { readonly ok: true; readonly requestId: string; readonly state: 'approved' | 'denied' }
  | { readonly ok: false; readonly reason: ApprovalIdentityRefusalReason };

export class ApprovalRequestService {
  public constructor(
    private readonly store: ApprovalRequestStorePort,
    private readonly options: ApprovalRequestServiceOptions = {},
  ) {
    if (store === null || typeof store !== 'object'
      || typeof store.createPending !== 'function'
      || typeof store.decide !== 'function'
      || typeof store.cancel !== 'function'
      || typeof store.cancelForGoal !== 'function'
      || typeof store.consume !== 'function'
      || typeof store.expirePending !== 'function'
      || typeof store.listPendingIds !== 'function') {
      throw new TypeError('approval request service requires an approval store');
    }
    const liveness = options.goalLiveness;
    if (liveness !== undefined && (liveness === null || typeof liveness !== 'object'
      || typeof liveness.isGoalLive !== 'function')) {
      throw new TypeError('approval request service requires a goal liveness port with isGoalLive');
    }
  }

  public async requestApproval(
    input: CreateApprovalRequestInput,
  ): Promise<CreatedApprovalRequest | null> {
    if (input === null || typeof input !== 'object') return null;
    if (!Number.isSafeInteger(input.now) || input.now < 0) return null;
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > MAX_APPROVAL_TTL_MS) return null;
    const expiresAt = input.now + input.ttlMs;
    if (!Number.isSafeInteger(expiresAt)) return null;
    const targetStateRequired = input.targetStateRequired ?? false;
    if (typeof targetStateRequired !== 'boolean') return null;
    if (targetStateRequired
      ? !isApprovalTargetState(input.targetState)
      : input.targetState !== undefined) return null;
    if (input.traceId !== undefined && !isTraceId(input.traceId)) return null;
    let record: ApprovalRequestRecord;
    try {
      const frozenActionJson = canonicalJsonStringify(input.frozenAction);
      record = {
        id: input.id,
        workspaceId: input.workspaceId,
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
        category: input.category,
        frozenActionJson,
        actionFingerprint: fingerprintCanonicalJson(frozenActionJson),
        scopeJson: canonicalJsonStringify(input.scope),
        targetStateRequired,
        ...(input.targetState === undefined ? {} : { targetState: input.targetState }),
        ...(input.agentRationale === undefined ? {} : { agentRationale: input.agentRationale }),
        effectSummary: input.effectSummary,
        consequenceSummary: input.consequenceSummary,
        declineEffect: input.declineEffect,
        ...(input.blastRadius === undefined ? {} : { blastRadius: input.blastRadius }),
        ...(input.reversibility === undefined ? {} : { reversibility: input.reversibility }),
        ...(input.safeguards === undefined ? {} : { safeguards: input.safeguards }),
        ...(input.uncertainty === undefined ? {} : { uncertainty: input.uncertainty }),
        createdAt: input.now,
        expiresAt,
      };
    } catch {
      return null;
    }
    let created = false;
    try {
      created = await this.store.createPending(record);
    } catch {
      return null;
    }
    if (created !== true) return null;
    await this.emitRecordEvent('requested', record, input.now);
    return { approvalId: record.id, actionFingerprint: record.actionFingerprint };
  }

  public async decideApproval(
    id: string,
    decision: 'approved' | 'denied',
    now: number,
  ): Promise<boolean> {
    let decided = false;
    try {
      decided = (await this.store.decide(id, decision, now)) === true;
    } catch {
      return false;
    }
    if (!decided) return false;
    const record = await this.readRecord(id);
    if (record !== undefined) await this.emitRecordEvent(decision, record, now);
    return true;
  }

  /**
   * Cancels one request that has not been spent (#19 §13): an approval must never
   * outlive the goal or job that justified it, and cancelling an already
   * `approved` request is the case that matters. The workspace is part of the
   * request, so an id from another workspace refuses instead of cancelling.
   * True only when the store accepted; the `cancelled` event follows the same
   * read-back rule as every other event, so an unreadable row loses the event,
   * not the outcome. Never throws.
   */
  public async cancelApproval(workspaceId: string, id: string, now: number): Promise<boolean> {
    let cancelled = false;
    try {
      cancelled = (await this.store.cancel(workspaceId, id, now)) === true;
    } catch {
      return false;
    }
    if (!cancelled) return false;
    const record = await this.readRecord(id);
    if (record !== undefined) await this.emitRecordEvent('cancelled', record, now);
    return true;
  }

  /**
   * Cancels every unspent approval one goal registered in one workspace, the
   * goal-cancellation half of #19 §13. The ids come from the store, never from
   * the caller, so cancelling a goal cannot reach another workspace or an
   * approval that goal never requested. Returns the ids the store cancelled;
   * each one is followed by the same read-back `cancelled` event every other
   * lifecycle fact uses, and a failed read-back drops only that event. A store
   * failure returns an empty list and emits nothing. Never throws.
   */
  public async cancelGoalApprovals(input: CancelGoalApprovalsInput): Promise<readonly string[]> {
    if (input === null || typeof input !== 'object') return [];
    const { workspaceId, goalId, now } = input;
    if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 128) return [];
    if (typeof goalId !== 'string' || goalId.length === 0 || goalId.length > 128) return [];
    if (!Number.isSafeInteger(now) || now < 0) return [];
    let cancelled: readonly string[] = [];
    try {
      cancelled = await this.store.cancelForGoal(workspaceId, goalId, now);
    } catch {
      return [];
    }
    if (!Array.isArray(cancelled)) return [];
    for (const id of cancelled) {
      if (typeof id !== 'string') continue;
      const record = await this.readRecord(id);
      if (record !== undefined) await this.emitRecordEvent('cancelled', record, now);
    }
    return cancelled;
  }

  /**
   * Route one human reply to a decision on the exact request it names.
   *
   * This is the decide half of #19 §15, sitting on `parseApprovalDecisionReply`:
   * a reply that is not a whole `Approve|Deny <id>` command decides nothing, the
   * id is resolved against the caller's pending list, and the row must belong to
   * the calling workspace and still be pending at `now`. It records `approved` or
   * `denied` and nothing else — execution still needs the permissions gate's
   * single-use spend of the exact frozen action. Never throws.
   */
  public async decideFromReply(input: DecideFromReplyInput): Promise<DecideFromReplyResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.reply !== 'string') return { ok: false, reason: 'malformed-request' };
    if (!Array.isArray(input.pendingRequestIds)) return { ok: false, reason: 'malformed-request' };
    if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0 || input.workspaceId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };

    const parsed = parseApprovalDecisionReply(input.reply, input.pendingRequestIds);
    if (parsed.kind === 'absent') return { ok: false, reason: parsed.reason };

    let stored: StoredApprovalRequest | null;
    try {
      stored = await this.store.getById(parsed.requestId);
    } catch {
      return { ok: false, reason: 'store-failed' };
    }
    if (stored === null || stored === undefined) return { ok: false, reason: 'not-found' };
    if (!isValidApprovalRequestRecord(stored) || stored.id !== parsed.requestId) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (stored.workspaceId !== input.workspaceId) return { ok: false, reason: 'workspace-mismatch' };
    if (stored.state !== 'pending') return { ok: false, reason: 'not-pending' };
    if (stored.expiresAt <= input.now) return { ok: false, reason: 'expired' };

    const state = parsed.decision === 'approve' ? 'approved' : 'denied';
    let decided: boolean;
    try {
      decided = await this.store.decide(stored.id, state, input.now);
    } catch {
      return { ok: false, reason: 'store-failed' };
    }
    if (decided !== true) {
      // Another decider won the row, or the store expired it first.
      return { ok: false, reason: 'not-pending' };
    }
    await this.emitRecordEvent(state, stored, input.now);
    return { ok: true, requestId: stored.id, state };
  }

  /**
   * Resolve one exact `approvalId` + `actionFingerprint` to the broker-owned
   * presentation of the stored pending record. Refuses before any dialog can be
   * shown when the input is malformed, the record is missing, the fingerprint
   * differs, the row is no longer pending or its deadline has passed. Never
   * throws.
   */
  public async describeApprovalDecision(
    input: DescribeApprovalDecisionInput,
  ): Promise<DescribeApprovalDecisionResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.approvalId !== 'string' || input.approvalId.length === 0 || input.approvalId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!isActionFingerprint(input.actionFingerprint)) return { ok: false, reason: 'malformed-request' };
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };
    const resolved = await this.readDecisionRecord(input.approvalId, input.actionFingerprint, input.now);
    if (!resolved.ok) return resolved;
    let presentation: string;
    let presentationRequest: ApprovalPresentationRequest;
    try {
      presentationRequest = buildApprovalPresentationRequest(resolved.record);
      presentation = renderApprovalPresentation(resolved.record, this.presentationOptions());
    } catch {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      description: {
        requestId: resolved.record.id,
        workspaceId: resolved.record.workspaceId,
        actionFingerprint: resolved.record.actionFingerprint,
        presentation,
        presentationRequest,
        ...(resolved.record.traceId === undefined ? {} : { traceId: resolved.record.traceId }),
      },
    };
  }

  /**
   * Record a decision bound to the exact `approvalId` + `actionFingerprint` the
   * broker dialog displayed. The stored record is re-read and revalidated here,
   * after the dialog, so a row that changed, expired or left `pending` while
   * the dialog was open refuses instead of writing. Never throws.
   */
  public async decideApprovalByIdentity(
    input: DecideApprovalByIdentityInput,
  ): Promise<DecideApprovalByIdentityResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.approvalId !== 'string' || input.approvalId.length === 0 || input.approvalId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!isActionFingerprint(input.actionFingerprint)) return { ok: false, reason: 'malformed-request' };
    if (input.decision !== 'approve' && input.decision !== 'deny') return { ok: false, reason: 'malformed-request' };
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };
    const resolved = await this.readDecisionRecord(input.approvalId, input.actionFingerprint, input.now);
    if (!resolved.ok) return resolved;
    const state = input.decision === 'approve' ? 'approved' : 'denied';
    let decided: boolean;
    try {
      decided = await this.store.decide(resolved.record.id, state, input.now);
    } catch {
      return { ok: false, reason: 'store-failed' };
    }
    if (decided !== true) {
      // Another decider won the row, or the store expired it first.
      return { ok: false, reason: 'not-pending' };
    }
    await this.emitRecordEvent(state, resolved.record, input.now);
    return { ok: true, requestId: resolved.record.id, state };
  }

  private async readDecisionRecord(
    approvalId: string,
    actionFingerprint: string,
    now: number,
  ): Promise<
    | { readonly ok: true; readonly record: StoredApprovalRequest }
    | { readonly ok: false; readonly reason: ApprovalIdentityRefusalReason }
  > {
    let stored: StoredApprovalRequest | null;
    try {
      stored = await this.store.getById(approvalId);
    } catch {
      return { ok: false, reason: 'store-failed' };
    }
    if (stored === null || stored === undefined) return { ok: false, reason: 'not-found' };
    if (!isValidApprovalRequestRecord(stored) || stored.id !== approvalId) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (stored.actionFingerprint !== actionFingerprint) return { ok: false, reason: 'fingerprint-mismatch' };
    if (stored.state !== 'pending') return { ok: false, reason: 'not-pending' };
    if (stored.expiresAt <= now) return { ok: false, reason: 'expired' };
    return { ok: true, record: stored };
  }

  /**
   * Decide one human reply with the pending list read from the store, for a
   * transport that must not trust a pending list supplied by an agent (#19 §15
   * `approval_decide`). Same refusals as `decideFromReply`; input is validated
   * before the store is touched, a listing failure or a non-array listing is
   * `store-failed`, and nothing is decided on any refusal. Never throws.
   */
  public async decideClientReply(input: DecideClientReplyInput): Promise<DecideFromReplyResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.reply !== 'string') return { ok: false, reason: 'malformed-request' };
    if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0 || input.workspaceId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };

    let pendingRequestIds: readonly string[];
    try {
      const listed: unknown = await this.store.listPendingIds(input.workspaceId);
      if (!Array.isArray(listed)) return { ok: false, reason: 'store-failed' };
      pendingRequestIds = listed;
    } catch {
      return { ok: false, reason: 'store-failed' };
    }
    return this.decideFromReply({
      reply: input.reply,
      pendingRequestIds,
      workspaceId: input.workspaceId,
      now: input.now,
    });
  }

  /**
   * Read one workspace's pending approval inbox (#19 §15) as human-facing text.
   *
   * The ids come from the store, never from a caller, so a surface cannot widen
   * what a human sees. Each row is re-read and re-validated before it is
   * rendered: a row that vanished between the listing and the read, belongs to
   * another workspace, or is no longer `pending` is skipped rather than shown.
   * Expired-but-still-pending rows are listed because deciding one refuses as
   * `expired`, so staleness can only cause a refusal. A store read that throws
   * skips that row; a listing that fails is `store-failed`, never an empty
   * inbox. Rendering grants nothing: the exact-action gate still spends the
   * record.
   */
  public async listPendingRequests(input: ListPendingApprovalsInput): Promise<ListPendingApprovalsResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0 || input.workspaceId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };

    let pendingRequestIds: readonly string[];
    try {
      const listed: unknown = await this.store.listPendingIds(input.workspaceId);
      if (!Array.isArray(listed)) return { ok: false, reason: 'store-failed' };
      pendingRequestIds = listed;
    } catch {
      return { ok: false, reason: 'store-failed' };
    }

    const requests: PendingApprovalSummary[] = [];
    for (const id of pendingRequestIds) {
      let stored: StoredApprovalRequest | null;
      try {
        stored = await this.store.getById(id);
      } catch {
        continue;
      }
      if (stored === null || stored === undefined) continue;
      if (!isValidApprovalRequestRecord(stored) || stored.id !== id) continue;
      if (stored.workspaceId !== input.workspaceId || stored.state !== 'pending') continue;
      let presentation: string;
      let summary: string;
      let presentationRequest: ApprovalPresentationRequest;
      try {
        presentationRequest = buildApprovalPresentationRequest(stored);
        presentation = renderApprovalPresentation(stored, this.presentationOptions());
        summary = renderApprovalSummary(stored, this.presentationOptions());
      } catch {
        continue;
      }
      requests.push({
        requestId: stored.id,
        expiresAt: stored.expiresAt,
        presentation,
        summary,
        presentationRequest,
        ...(stored.traceId === undefined ? {} : { traceId: stored.traceId }),
      });
    }
    return { ok: true, requests };
  }

  /**
   * Read one workspace's decided history (#19 observability): terminal rows only,
   * newest first, bounded. `pending` stays on the inbox read. Every row is
   * re-validated and re-scoped before it is returned, so a tampered or foreign row
   * is skipped instead of rendered, and a store without a history reader is
   * `store-failed` rather than an empty list that would read as "nothing was ever
   * decided". History grants nothing: it records decisions already taken, and only
   * the execution gate spends a grant.
   */
  public async listApprovalHistory(input: ListApprovalHistoryInput): Promise<ListApprovalHistoryResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0 || input.workspaceId.length > 128) {
      return { ok: false, reason: 'malformed-request' };
    }
    if (!Number.isSafeInteger(input.now) || input.now < 0) return { ok: false, reason: 'malformed-request' };
    if (input.limit !== undefined
      && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_APPROVAL_HISTORY_ENTRIES)) {
      return { ok: false, reason: 'malformed-request' };
    }
    const listHistory = this.store.listHistory;
    if (typeof listHistory !== 'function') return { ok: false, reason: 'store-failed' };

    let stored: readonly StoredApprovalRequest[];
    try {
      const listed: unknown = await listHistory.call(
        this.store,
        input.workspaceId,
        input.limit ?? MAX_APPROVAL_HISTORY_ENTRIES,
      );
      if (!Array.isArray(listed)) return { ok: false, reason: 'store-failed' };
      stored = listed;
    } catch {
      return { ok: false, reason: 'store-failed' };
    }

    const rows: ApprovalHistoryRow[] = [];
    for (const record of stored) {
      if (record === null || record === undefined) continue;
      if (!isValidApprovalRequestRecord(record)) continue;
      if (record.workspaceId !== input.workspaceId) continue;
      if (record.state === 'pending') continue;
      rows.push({
        requestId: record.id,
        state: record.state,
        category: record.category,
        ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
        effectSummary: record.effectSummary,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        decidedAt: record.decidedAt,
        consumedAt: record.consumedAt,
      });
    }
    return { ok: true, rows };
  }

  public async executeApproved(
    approvalId: string,
    frozenAction: unknown,
    attempt: PolicyRequest,
    now: number,
    targetState?: ApprovalTargetState,
  ): Promise<ApprovalExecutionResult> {
    let actionFingerprint: string;
    try {
      actionFingerprint = computeApprovalActionFingerprint(frozenAction);
    } catch {
      return { ok: false, reason: 'malformed-request' };
    }
    // #19 §13 spend-side fence: the record's goal must still be live. Revocation on
    // cancellation is a sweep, so a request admitted just before cancellation could
    // otherwise land after it and stay spendable until expiry. A liveness read that
    // throws refuses rather than spends, matching creation's fail-closed shape.
    if (this.options.goalLiveness !== undefined) {
      let stored: StoredApprovalRequest | null;
      try {
        stored = await this.store.getById(approvalId);
      } catch {
        return { ok: false, reason: 'store-failed' };
      }
      if (stored !== null && stored !== undefined && stored.goalId !== undefined) {
        let live = false;
        try {
          live = (await this.options.goalLiveness.isGoalLive(stored.workspaceId, stored.goalId)) === true;
        } catch {
          return { ok: false, reason: 'store-failed' };
        }
        if (!live) return { ok: false, reason: 'not-approved' };
      }
    }
    const result = await consumeApprovalForExecution(this.store, {
      approvalId,
      actionFingerprint,
      attempt,
      ...(targetState === undefined ? {} : { targetState }),
      now,
    });
    if (result.ok) {
      const record = await this.readRecord(approvalId);
      if (record !== undefined) await this.emitRecordEvent('consumed', record, now);
    } else if (result.reason === 'target-drift' && result.invalidated) {
      const record = await this.readRecord(approvalId);
      if (record !== undefined) await this.emitRecordEvent('cancelled', record, now, 'target-drift');
    }
    return result;
  }

  /**
   * Broker-backed spend (#19 slice 37): consume by the caller-presented exact
   * fingerprint — the broker protocol never carries the frozen action back —
   * and emit `consumed` from the broker-owned store. The execution gate runs
   * the input, state, fingerprint, record/scope coherence and containment
   * checks in that order; a refusal emits nothing.
   */
  public async consumeApprovedByFingerprint(input: {
    readonly approvalId: string;
    readonly actionFingerprint: string;
    readonly attempt: PolicyRequest;
    readonly targetState?: ApprovalTargetState;
    readonly now: number;
  }): Promise<ApprovalExecutionResult> {
    if (input === null || typeof input !== 'object') return { ok: false, reason: 'malformed-request' };
    const result = await consumeApprovalForExecution(this.store, {
      approvalId: input.approvalId,
      actionFingerprint: input.actionFingerprint,
      attempt: input.attempt,
      ...(input.targetState === undefined ? {} : { targetState: input.targetState }),
      now: input.now,
    });
    if (result.ok) {
      const record = await this.readRecord(input.approvalId);
      if (record !== undefined) await this.emitRecordEvent('consumed', record, input.now);
    } else if (result.reason === 'target-drift' && result.invalidated) {
      const record = await this.readRecord(input.approvalId);
      if (record !== undefined) await this.emitRecordEvent('cancelled', record, input.now, 'target-drift');
    }
    return result;
  }

  /**
   * Closes one workspace's pending requests whose deadline has passed (#19 §13)
   * and emits one `expired` event per row whose read-back still describes that
   * expired request. A store failure returns an empty list and emits nothing;
   * never throws. The sweep only moves `pending` rows to a terminal state, so
   * it can refuse a later decision but never create or revive authority.
   */
  public async expirePendingApprovals(workspaceId: string, now: number): Promise<readonly string[]> {
    if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 128) return [];
    if (!Number.isSafeInteger(now) || now < 0) return [];
    let swept: readonly unknown[];
    try {
      const result: unknown = await this.store.expirePending(workspaceId, now);
      if (!Array.isArray(result)) return [];
      swept = result;
    } catch {
      return [];
    }
    const expiredIds: string[] = [];
    for (const id of swept) {
      if (typeof id !== 'string') continue;
      const record = await this.readRecord(id);
      if (record === undefined || record.workspaceId !== workspaceId || record.state !== 'expired') continue;
      expiredIds.push(id);
      await this.emitRecordEvent('expired', record, now);
    }
    return expiredIds;
  }

  private presentationOptions(): ApprovalPresentationOptions {
    const locale = this.options.presentationLocale;
    return locale === undefined ? {} : { locale };
  }

  private async emitRecordEvent(
    type: ApprovalLifecycleEvent['type'],
    record: ApprovalRequestRecord,
    at: number,
    reason?: ApprovalLifecycleEvent['reason'],
  ): Promise<void> {
    await this.emit({
      type,
      at,
      approvalId: record.id,
      workspaceId: record.workspaceId,
      ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
      ...(record.traceId === undefined ? {} : { traceId: record.traceId }),
      category: record.category,
      actionFingerprint: record.actionFingerprint,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /**
   * A decided or spent row is read back only to describe it; an unreadable row
   * loses the event, never the outcome. A row that does not describe the id that
   * was decided or spent is dropped too, so an event never names another
   * approval's id, workspace or fingerprint.
   */
  private async readRecord(id: string): Promise<StoredApprovalRequest | undefined> {
    try {
      const stored = await this.store.getById(id);
      if (stored === null || !isValidApprovalRequestRecord(stored) || stored.id !== id) return undefined;
      return stored;
    } catch {
      return undefined;
    }
  }

  private async emit(event: ApprovalLifecycleEvent): Promise<void> {
    const sink = this.options.eventSink;
    if (sink === undefined) return;
    try {
      await sink.record(event);
    } catch {
      // Audit is best-effort: a failing sink must not change an approval outcome.
    }
  }
}
