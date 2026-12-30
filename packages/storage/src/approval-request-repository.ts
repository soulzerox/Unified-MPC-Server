import {
  canonicalJsonStringify,
  isActionFingerprint,
  isApprovalTargetState,
  isValidApprovalRequestRecord,
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH,
  MAX_APPROVAL_SAFEGUARD_ENTRIES,
  MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH,
  MAX_APPROVAL_UNCERTAINTY_ENTRIES,
  MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH,
  MAX_APPROVAL_HISTORY_ENTRIES,
  MAX_PENDING_APPROVAL_IDS,
  type ApprovalRequestRecord,
  type ApprovalRequestState,
  type ApprovalRequestStorePort,
  type ApprovalReversibility,
  type ApprovalRiskCategory,
  type ApprovalTargetState,
  type StoredApprovalRequest,
} from '@unified-mpc/domain';
import type { SqliteDatabase } from './database.js';

export type {
  ApprovalRequestRecord,
  ApprovalRequestState,
  ApprovalRequestStorePort,
  StoredApprovalRequest,
};

interface ApprovalRequestRow {
  id: string;
  workspace_id: string;
  goal_id: string | null;
  trace_id: string | null;
  category: string;
  frozen_action_json: string;
  action_fingerprint: string;
  scope_json: string;
  target_state_required: number | null;
  target_state_json: string | null;
  agent_rationale: string | null;
  effect_summary: string;
  consequence_summary: string;
  decline_effect: string;
  blast_radius_json: string | null;
  reversibility_json: string | null;
  safeguards_json: string | null;
  uncertainty_json: string | null;
  created_at: number;
  expires_at: number;
  state: string;
  decided_at: number | null;
  consumed_at: number | null;
}

const APPROVAL_REQUEST_COLUMNS = `
  id, workspace_id, goal_id, trace_id, category, frozen_action_json, action_fingerprint,
  scope_json, target_state_required, target_state_json,
  agent_rationale, effect_summary, consequence_summary, decline_effect,
  blast_radius_json, reversibility_json, safeguards_json,
  uncertainty_json, created_at, expires_at, state, decided_at, consumed_at
`;

const SELECT_APPROVAL_REQUEST = `
  SELECT ${APPROVAL_REQUEST_COLUMNS}
  FROM approval_requests WHERE id = ?
`;

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function validNow(now: number): boolean {
  return Number.isSafeInteger(now) && now >= 0;
}

function parseStringList(
  raw: string | null,
  maxEntries: number,
  maxEntryLength: number,
): readonly string[] | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > maxEntries) return undefined;
    return parsed.every((entry: unknown): boolean =>
      typeof entry === 'string' && entry.length <= maxEntryLength)
      ? (parsed as string[])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decode a stored reversibility object, refusing values the domain validator
 * would reject. Malformed, unbounded or tampered JSON decodes as absent, so the
 * presentation renders the honest "not analysed" fallback instead of throwing
 * on a row a producer no longer vouches for. Replay comparison still compares
 * the encoded column, so a tampered row can never replay as the same record.
 */
function parseReversibility(raw: string | null): ApprovalReversibility | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const entry = parsed as Record<string, unknown>;
    if (typeof entry.canUndo !== 'boolean') return undefined;
    if (typeof entry.summary !== 'string'
      || entry.summary.length > MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH
      || entry.summary.trim().length === 0) return undefined;
    if (entry.recovery !== undefined && (typeof entry.recovery !== 'string'
      || entry.recovery.length > MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH
      || entry.recovery.trim().length === 0)) return undefined;
    return {
      canUndo: entry.canUndo,
      summary: entry.summary,
      ...(entry.recovery === undefined ? {} : { recovery: entry.recovery }),
    };
  } catch {
    return undefined;
  }
}

function parseTargetState(raw: string | null): ApprovalTargetState | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isApprovalTargetState(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function encodedTargetState(value: ApprovalTargetState | undefined): string | null {
  return value === undefined ? null : canonicalJsonStringify(value);
}

function toStored(row: ApprovalRequestRow): StoredApprovalRequest {
  const targetState = parseTargetState(row.target_state_json);
  const uncertainty = parseStringList(row.uncertainty_json, MAX_APPROVAL_UNCERTAINTY_ENTRIES, MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH);
  const blastRadius = parseStringList(
    row.blast_radius_json, MAX_APPROVAL_BLAST_RADIUS_ENTRIES, MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
  );
  const safeguards = parseStringList(
    row.safeguards_json, MAX_APPROVAL_SAFEGUARD_ENTRIES, MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH,
  );
  const reversibility = parseReversibility(row.reversibility_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ...(row.goal_id === null ? {} : { goalId: row.goal_id }),
    ...(row.trace_id === null ? {} : { traceId: row.trace_id }),
    category: row.category as ApprovalRiskCategory,
    frozenActionJson: row.frozen_action_json,
    actionFingerprint: row.action_fingerprint,
    scopeJson: row.scope_json,
    ...(row.target_state_required === null
      ? {}
      : { targetStateRequired: row.target_state_required !== 0 }),
    ...(targetState === undefined ? {} : { targetState }),
    ...(row.agent_rationale === null ? {} : { agentRationale: row.agent_rationale }),
    effectSummary: row.effect_summary,
    consequenceSummary: row.consequence_summary,
    declineEffect: row.decline_effect,
    ...(blastRadius === undefined ? {} : { blastRadius }),
    ...(reversibility === undefined ? {} : { reversibility }),
    ...(safeguards === undefined ? {} : { safeguards }),
    ...(uncertainty === undefined ? {} : { uncertainty }),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    state: row.state as ApprovalRequestState,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
  };
}

function encodedList(value: readonly string[] | undefined): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

/**
 * Canonical rendering for the reversibility object, so the stored column and
 * the replay comparison do not depend on producer key order. `canonicalJsonStringify`
 * also refuses non-plain or accessor-backed objects instead of serializing them
 * to `{}` and losing the analysis.
 */
function encodedReversibility(value: ApprovalReversibility | undefined): string | null {
  return value === undefined ? null : canonicalJsonStringify(value);
}

function sameFrozenRecord(row: ApprovalRequestRow, record: ApprovalRequestRecord): boolean {
  return row.workspace_id === record.workspaceId
    && row.goal_id === (record.goalId ?? null)
    && row.trace_id === (record.traceId ?? null)
    && row.category === record.category
    && row.frozen_action_json === record.frozenActionJson
    && row.action_fingerprint === record.actionFingerprint
    && row.scope_json === record.scopeJson
    && row.target_state_required === (record.targetStateRequired === undefined
      ? null
      : record.targetStateRequired ? 1 : 0)
    && row.target_state_json === encodedTargetState(record.targetState)
    && row.agent_rationale === (record.agentRationale ?? null)
    && row.effect_summary === record.effectSummary
    && row.consequence_summary === record.consequenceSummary
    && row.decline_effect === record.declineEffect
    && row.blast_radius_json === encodedList(record.blastRadius)
    && row.reversibility_json === encodedReversibility(record.reversibility)
    && row.safeguards_json === encodedList(record.safeguards)
    && row.uncertainty_json === encodedList(record.uncertainty)
    && row.created_at === record.createdAt
    && row.expires_at === record.expiresAt;
}

/**
 * Transaction-scoped single-use spend. Succeeds only when the row is
 * `approved`, fingerprint-exact, unexpired, and unconsumed; the
 * `state = 'approved'` guard in the UPDATE is the replay barrier, so
 * a second spend can never succeed even under a racing caller.
 */
export function consumeApprovalRequest(
  conn: SqliteDatabase['connection'],
  id: string,
  actionFingerprint: string,
  now: number,
): boolean {
  if (!isBoundedId(id) || !isActionFingerprint(actionFingerprint) || !validNow(now)) return false;
  const row = conn.prepare(SELECT_APPROVAL_REQUEST).get(id) as ApprovalRequestRow | undefined;
  if (row === undefined || row.state !== 'approved' || row.consumed_at !== null
    || row.action_fingerprint !== actionFingerprint || row.expires_at <= now) {
    return false;
  }
  const consumed = conn.prepare(`
    UPDATE approval_requests
    SET state = 'consumed', consumed_at = ?
    WHERE id = ? AND state = 'approved' AND consumed_at IS NULL
  `).run(now, id);
  return Number(consumed.changes) === 1;
}

/**
 * Durable #19 approval ledger. Creation is idempotent per exact frozen
 * record while pending and never rewinds a decided request; decisions
 * land exactly once (a stale pending decision expires the row instead
 * of approving it); consumption is durable-first and single-use.
 */
export class SqliteApprovalRequestRepository implements ApprovalRequestStorePort {
  public constructor(private readonly database: SqliteDatabase) {}

  public async createPending(record: ApprovalRequestRecord): Promise<boolean> {
    if (!isValidApprovalRequestRecord(record)) return false;
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const existing = conn.prepare(SELECT_APPROVAL_REQUEST).get(record.id) as ApprovalRequestRow | undefined;
      if (existing !== undefined) {
        const replayable = existing.state === 'pending' && sameFrozenRecord(existing, record);
        conn.exec(replayable ? 'COMMIT;' : 'ROLLBACK;');
        return replayable;
      }
      if (conn.prepare('SELECT id FROM workspaces WHERE id = ?').get(record.workspaceId) === undefined) {
        conn.exec('ROLLBACK;');
        return false;
      }
      const inserted = conn.prepare(`
        INSERT INTO approval_requests (
          id, workspace_id, goal_id, trace_id, category, frozen_action_json, action_fingerprint,
          scope_json, target_state_required, target_state_json,
          agent_rationale, effect_summary, consequence_summary, decline_effect,
          blast_radius_json, reversibility_json, safeguards_json,
          uncertainty_json, created_at, expires_at, state, decided_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)
      `).run(
        record.id, record.workspaceId, record.goalId ?? null, record.traceId ?? null, record.category,
        record.frozenActionJson, record.actionFingerprint, record.scopeJson,
        record.targetStateRequired === undefined ? null : record.targetStateRequired ? 1 : 0,
        encodedTargetState(record.targetState),
        record.agentRationale ?? null, record.effectSummary, record.consequenceSummary,
        record.declineEffect,
        encodedList(record.blastRadius),
        encodedReversibility(record.reversibility),
        encodedList(record.safeguards),
        encodedList(record.uncertainty),
        record.createdAt, record.expiresAt,
      );
      if (Number(inserted.changes) !== 1) {
        conn.exec('ROLLBACK;');
        return false;
      }
      conn.exec('COMMIT;');
      return true;
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  public async getById(id: string): Promise<StoredApprovalRequest | null> {
    if (!isBoundedId(id)) return null;
    const row = this.database.connection.prepare(SELECT_APPROVAL_REQUEST).get(id) as ApprovalRequestRow | undefined;
    return row === undefined ? null : toStored(row);
  }

  public async decide(id: string, decision: 'approved' | 'denied', now: number): Promise<boolean> {
    if (!isBoundedId(id) || !validNow(now)) return false;
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const row = conn.prepare(SELECT_APPROVAL_REQUEST).get(id) as ApprovalRequestRow | undefined;
      if (row === undefined || row.state !== 'pending') {
        conn.exec('ROLLBACK;');
        return false;
      }
      if (row.expires_at <= now) {
        conn.prepare(`
          UPDATE approval_requests SET state = 'expired', decided_at = ?
          WHERE id = ? AND state = 'pending'
        `).run(now, id);
        conn.exec('COMMIT;');
        return false;
      }
      const decided = conn.prepare(`
        UPDATE approval_requests SET state = ?, decided_at = ?
        WHERE id = ? AND state = 'pending'
      `).run(decision, now, id);
      const ok = Number(decided.changes) === 1;
      conn.exec(ok ? 'COMMIT;' : 'ROLLBACK;');
      return ok;
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  /**
   * Cancels a request that has not been spent. An `approved` row is cancellable
   * on purpose — a grant must not outlive the goal that justified it — while a
   * `consumed` row is never rewound. The workspace predicate keeps an id-holder
   * from cancelling another workspace's grant, and a `pending` row that is
   * already past expiry stays `pending` for `expirePending`, so a timeout is
   * never audited as a cancellation. The execution gate refuses a `cancelled`
   * row because it only spends `approved` ones.
   */
  public async cancel(workspaceId: string, id: string, now: number): Promise<boolean> {
    if (!isBoundedId(workspaceId) || !isBoundedId(id) || !validNow(now)) return false;
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const cancelled = conn.prepare(`
        UPDATE approval_requests
        SET state = 'cancelled', decided_at = COALESCE(decided_at, ?)
        WHERE id = ? AND workspace_id = ? AND consumed_at IS NULL
          AND (state = 'approved' OR (state = 'pending' AND expires_at > ?))
      `).run(now, id, workspaceId, now);
      const ok = Number(cancelled.changes) === 1;
      conn.exec(ok ? 'COMMIT;' : 'ROLLBACK;');
      return ok;
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  /**
   * Atomically invalidates one `approved`, unconsumed row whose action
   * fingerprint matches after spend-time target-state drift was observed (#19
   * §14). True only when the row transitioned to `cancelled`; a racing spender
   * that consumed first leaves it false.
   */
  public async cancelApprovedForTargetDrift(
    id: string,
    actionFingerprint: string,
    now: number,
  ): Promise<boolean> {
    if (!isBoundedId(id) || !isActionFingerprint(actionFingerprint) || !validNow(now)) return false;
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const cancelled = conn.prepare(`
        UPDATE approval_requests
        SET state = 'cancelled', decided_at = COALESCE(decided_at, ?)
        WHERE id = ? AND action_fingerprint = ? AND state = 'approved' AND consumed_at IS NULL
      `).run(now, id, actionFingerprint);
      const ok = Number(cancelled.changes) === 1;
      conn.exec(ok ? 'COMMIT;' : 'ROLLBACK;');
      return ok;
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  /**
   * Cancels every unspent request of one goal in one workspace and returns the
   * cancelled ids, oldest first. Selection and update share one immediate
   * transaction, so a concurrent spend either lands before the selection (and
   * the row is left alone) or after the update (and loses to the gate's
   * state check). A goal with thousands of live grants is not a shape this
   * repository produces, so the id list is not additionally capped.
   */
  public async cancelForGoal(
    workspaceId: string,
    goalId: string,
    now: number,
  ): Promise<readonly string[]> {
    if (!isBoundedId(workspaceId) || !isBoundedId(goalId) || !validNow(now)) return [];
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const rows = conn.prepare(`
        SELECT id FROM approval_requests
        WHERE workspace_id = ? AND goal_id = ? AND consumed_at IS NULL
          AND (state = 'approved' OR (state = 'pending' AND expires_at > ?))
        ORDER BY created_at ASC, id ASC
      `).all(workspaceId, goalId, now) as Array<{ id: string }>;
      if (rows.length === 0) {
        conn.exec('COMMIT;');
        return [];
      }
      conn.prepare(`
        UPDATE approval_requests
        SET state = 'cancelled', decided_at = COALESCE(decided_at, ?)
        WHERE workspace_id = ? AND goal_id = ? AND consumed_at IS NULL
          AND (state = 'approved' OR (state = 'pending' AND expires_at > ?))
      `).run(now, workspaceId, goalId, now);
      conn.exec('COMMIT;');
      return rows.map((row) => row.id);
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  public async consume(id: string, actionFingerprint: string, now: number): Promise<boolean> {
    if (!validNow(now)) return false;
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const ok = consumeApprovalRequest(conn, id, actionFingerprint, now);
      conn.exec(ok ? 'COMMIT;' : 'ROLLBACK;');
      return ok;
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  /**
   * Sweeps one workspace's pending rows past expiry and returns their ids,
   * oldest first. Selection and update share one immediate transaction, so an
   * id is reported only for a row this call transitioned. Approved rows are
   * left for the gate's clock check.
   */
  public async expirePending(workspaceId: string, now: number): Promise<readonly string[]> {
    if (!isBoundedId(workspaceId) || !validNow(now)) return [];
    const conn = this.database.connection;
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const rows = conn.prepare(`
        SELECT id FROM approval_requests
        WHERE workspace_id = ? AND state = 'pending' AND expires_at <= ?
        ORDER BY created_at ASC, id ASC
      `).all(workspaceId, now) as Array<{ id: string }>;
      if (rows.length > 0) {
        conn.prepare(`
          UPDATE approval_requests SET state = 'expired'
          WHERE workspace_id = ? AND state = 'pending' AND expires_at <= ?
        `).run(workspaceId, now);
      }
      conn.exec('COMMIT;');
      return rows.map((row) => row.id);
    } catch (error) {
      conn.exec('ROLLBACK;');
      throw error;
    }
  }

  /**
   * Newest-first pending ids for one workspace, capped so a reply never reads an
   * unbounded list. Ordering is deterministic (`created_at DESC, id ASC`) so two
   * requests created in the same millisecond still list stably.
   */
  public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
    if (!isBoundedId(workspaceId)) return [];
    const rows = this.database.connection.prepare(`
      SELECT id FROM approval_requests
      WHERE workspace_id = ? AND state = 'pending'
      ORDER BY created_at DESC, id ASC
      LIMIT ?
    `).all(workspaceId, MAX_PENDING_APPROVAL_IDS) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * Uncapped goal-scoped pending predicate for runtime projection: an
   * unswept but expired row is not waiting for a human at `now`, and a
   * workspace with more pending rows than the reply-inbox cap must still
   * answer truthfully. Invalid arguments throw so a caller fails closed.
   */
  public async hasPendingApprovalForGoal(
    workspaceId: string,
    goalId: string,
    excludeApprovalId: string,
    now: number,
  ): Promise<boolean> {
    if (!isBoundedId(workspaceId) || !isBoundedId(goalId) || !isBoundedId(excludeApprovalId) || !validNow(now)) {
      throw new RangeError('Invalid approval goal-pending query');
    }
    const row = this.database.connection.prepare(`
      SELECT 1 AS present
      FROM approval_requests
      WHERE workspace_id = ? AND goal_id = ? AND id <> ?
        AND state = 'pending' AND expires_at > ?
      LIMIT 1
    `).get(workspaceId, goalId, excludeApprovalId, now) as { present?: number } | undefined;
    return row !== undefined;
  }

  /**
   * Terminal rows for one workspace (#19 observability), newest first. `pending`
   * is excluded because the pending inbox is a separate read; `limit` is clamped
   * to `MAX_APPROVAL_HISTORY_ENTRIES` so no caller can ask for an unbounded scan.
   */
  public async listHistory(workspaceId: string, limit: number): Promise<readonly StoredApprovalRequest[]> {
    if (!isBoundedId(workspaceId)) return [];
    const bounded = Number.isSafeInteger(limit) && limit > 0
      ? Math.min(limit, MAX_APPROVAL_HISTORY_ENTRIES)
      : MAX_APPROVAL_HISTORY_ENTRIES;
    const rows = this.database.connection.prepare(`
      SELECT ${APPROVAL_REQUEST_COLUMNS}
      FROM approval_requests
      WHERE workspace_id = ? AND state <> 'pending'
      ORDER BY created_at DESC, id ASC
      LIMIT ?
    `).all(workspaceId, bounded) as unknown as ApprovalRequestRow[];
    return rows.map(toStored);
  }
}
