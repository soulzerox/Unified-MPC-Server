import { createHash } from 'node:crypto';
import { isTraceId } from './trace-context.js';

/**
 * Human approval request record (#19 phases 1-2).
 *
 * One frozen exact action awaiting (or holding) a human decision: the
 * canonical frozen action and its `sha256:<64 hex>` fingerprint, the
 * policy scope the approval covers (`scopeJson`, revalidated field by
 * field at the execution gate — never trusted from storage), and the
 * structured plain-language explanation fields from #19 §6. This
 * module is the shared record contract only: persistence lives in the
 * storage repository, single-use consumption behind the permissions
 * execution gate. A stored record is never authority by itself — only
 * the gate spending an `approved`, unexpired, exact-fingerprint,
 * exact-scope record grants execution, exactly once.
 *
 * Bounds are fail-closed validation, not formatting convenience:
 * oversized or malformed records refuse at every boundary that
 * revalidates them (store write, gate read).
 */

export type ApprovalRequestState =
  | 'pending' | 'approved' | 'denied' | 'expired' | 'consumed' | 'cancelled';

export type ApprovalRiskCategory =
  | 'SAFE_READ' | 'SAFE_BOUNDED_WRITE' | 'BOUNDED_MUTATION' | 'DESTRUCTIVE_FILE'
  | 'DESTRUCTIVE_GIT' | 'PERMISSION_CHANGE' | 'PACKAGE_INSTALL' | 'SYSTEM_CONFIGURATION'
  | 'NETWORK_MUTATION' | 'EXTERNAL_SIDE_EFFECT' | 'CREDENTIAL_OR_SECRET_ACCESS'
  | 'PRIVILEGED_SYSTEM' | 'UNKNOWN_HIGH_RISK';

/** Algorithm name bound into the target-state digest document (#19 §14). */
export const APPROVAL_TARGET_STATE_ALGORITHM = 'unified-approval-target-state/v1';

/**
 * Canonical bounded target-state digest captured at approval creation and
 * re-presented at spend time (#19 §14, slice 40 design). Separate from the
 * frozen action fingerprint: the action identity stays `{ tool, input }`, while
 * this binds the state of the local targets the action will touch.
 */
export interface ApprovalTargetState {
  readonly version: 1;
  readonly algorithm: typeof APPROVAL_TARGET_STATE_ALGORITHM;
  /** `sha256:<64 hex>` over the canonical target-state document. */
  readonly digest: string;
  readonly kind: 'filesystem' | 'git' | 'composite';
}

export interface ApprovalRequestRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  /** Bounded caller trace that requested this approval (#136). */
  readonly traceId?: string;
  readonly category: ApprovalRiskCategory;
  /** Canonical JSON of the frozen exact action. Never rendered as authority by itself. */
  readonly frozenActionJson: string;
  /** `sha256:<64 hex>` over the canonical frozen action. */
  readonly actionFingerprint: string;
  /** Canonical JSON of the approved policy scope; revalidated at the gate. */
  readonly scopeJson: string;
  /**
   * Whether this record must carry a matching `targetState` at spend (#19 §14).
   * New records always set it; absent means a legacy pre-v4 row that cannot be
   * consumed until re-requested.
   */
  readonly targetStateRequired?: boolean;
  /** Create-time target-state digest; present exactly when `targetStateRequired` is true. */
  readonly targetState?: ApprovalTargetState;
  readonly agentRationale?: string;
  readonly effectSummary: string;
  readonly consequenceSummary: string;
  readonly declineEffect: string;
  /** Concrete scope facts the action may affect (#19 §8), one per entry. */
  readonly blastRadius?: readonly string[];
  /** Whether and how the action can be undone (#19 §9). */
  readonly reversibility?: ApprovalReversibility;
  /** Protections that exist before approval (#19 §10). */
  readonly safeguards?: readonly string[];
  readonly uncertainty?: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * Producer-measured reversibility of one frozen action (#19 §9).
 *
 * `canUndo: false` means no undo path is known — never claim recovery merely
 * because the project uses Git. `recovery` names the concrete recovery step
 * when one exists; `summary` explains the reasoning in plain language.
 */
export interface ApprovalReversibility {
  readonly canUndo: boolean;
  readonly summary: string;
  readonly recovery?: string;
}

export interface StoredApprovalRequest extends ApprovalRequestRecord {
  readonly state: ApprovalRequestState;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
}

/**
 * Persistence port for the approval lifecycle. Implementations must
 * make `consume` an atomic single-use spend: true only when the row
 * was `approved`, unexpired, fingerprint-exact, and unconsumed, and
 * is consumed by that call.
 */
export interface ApprovalRequestStorePort {
  createPending(record: ApprovalRequestRecord): Promise<boolean>;
  getById(id: string): Promise<StoredApprovalRequest | null>;
  decide(id: string, decision: 'approved' | 'denied', now: number): Promise<boolean>;
  /**
   * Marks a request that has not been spent `cancelled` (#19 §13): a grant must
   * never outlive the goal or job that justified it. True only when the row
   * belongs to `workspaceId`, was `approved`, or was `pending` and still
   * unexpired, and is unconsumed; a `consumed` row is never rewound and an
   * already-stale `pending` row is left to `expirePending`. The workspace
   * predicate is the same authorization `decide` gets from its caller: holding
   * an id is not authority to cancel another workspace's grant.
   */
  cancel(workspaceId: string, id: string, now: number): Promise<boolean>;
  /**
   * Atomically invalidates one `approved`, unconsumed row whose action
   * fingerprint matches, after spend-time target-state drift was observed (#19
   * §14). True only when the row transitioned to `cancelled`; a racing spender
   * that consumed first leaves it false, and a future/foreign row is never
   * touched. Optional so legacy store implementations remain valid; the gate
   * refuses `store-failed` when the method is missing rather than spending.
   */
  cancelApprovedForTargetDrift?(id: string, actionFingerprint: string, now: number): Promise<boolean>;
  /**
   * Cancels every unspent request one goal registered inside a workspace,
   * atomically, and returns the ids that were cancelled (#19 §13). Same state
   * rule as `cancel`: `approved` rows are revocable, `pending` rows only while
   * unexpired, `consumed` rows never. Ids come from the store, never from a
   * caller, so a goal cancellation cannot be widened to another workspace.
   */
  cancelForGoal(workspaceId: string, goalId: string, now: number): Promise<readonly string[]>;
  consume(id: string, actionFingerprint: string, now: number): Promise<boolean>;
  /**
   * Marks every `pending` row of one workspace whose deadline has passed as
   * `expired`, atomically, and returns the ids that transitioned (#19 §13).
   * Ids come from the store, so a sweep cannot reach another workspace and the
   * lifecycle event can name each request instead of one unscoped count.
   * `approved` rows are left for the execution gate's clock check.
   */
  expirePending(workspaceId: string, now: number): Promise<readonly string[]>;
  /**
   * Ids of the requests still `pending` in one workspace, newest first, at most
   * `MAX_PENDING_APPROVAL_IDS`. A reply transport resolves a human reply against
   * this list instead of a pending list supplied by an agent, so a model cannot
   * widen what a reply may address. Expired rows that are still `pending` may be
   * listed; deciding one refuses as `expired`, so truncation or staleness can
   * only cause a refusal, never a wrong decision.
   */
  listPendingIds(workspaceId: string): Promise<readonly string[]>;
  /**
   * True when the workspace still holds a live `pending` request for `goalId`
   * other than `excludeApprovalId` at `now` (`state = 'pending' &&
   * expiresAt > now`). Goal-scoped and uncapped, unlike `listPendingIds`:
   * runtime approval projection needs an exact "last pending approval"
   * predicate, not a bounded reply inbox, and expired-but-unswept rows are no
   * longer waiting on a human. Optional so legacy stores remain valid; a
   * projection that cannot answer skips publishing rather than guessing.
   */
  hasPendingApprovalForGoal?(
    workspaceId: string,
    goalId: string,
    excludeApprovalId: string,
    now: number,
  ): Promise<boolean>;
  /**
   * Terminal rows only (`approved`, `denied`, `expired`, `cancelled`, `consumed`)
   * for one workspace, newest first, at most `limit` and never more than
   * `MAX_APPROVAL_HISTORY_ENTRIES` (#19 observability). Ordering is
   * `created_at DESC, id ASC` so rows created in the same millisecond still read
   * stably. A listed row is a record of what happened, never authority: only the
   * execution gate spends an `approved` row, and a `pending` row is not history.
   *
   * Optional because it is a read: a store written before history existed can
   * still create, decide and spend, and the service reports a missing reader as
   * `store-failed` instead of showing an empty history that looks like "nothing
   * was ever decided".
   */
  listHistory?(workspaceId: string, limit: number): Promise<readonly StoredApprovalRequest[]>;
}

const ACTION_FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;
const APPROVAL_CATEGORIES: ReadonlySet<string> = new Set([
  'SAFE_READ', 'SAFE_BOUNDED_WRITE', 'BOUNDED_MUTATION', 'DESTRUCTIVE_FILE',
  'DESTRUCTIVE_GIT', 'PERMISSION_CHANGE', 'PACKAGE_INSTALL', 'SYSTEM_CONFIGURATION',
  'NETWORK_MUTATION', 'EXTERNAL_SIDE_EFFECT', 'CREDENTIAL_OR_SECRET_ACCESS',
  'PRIVILEGED_SYSTEM', 'UNKNOWN_HIGH_RISK',
]);

/** Runtime mirror of `ApprovalRiskCategory`, so a transport can refuse an unknown category at its boundary. */
export function isApprovalRiskCategory(value: unknown): value is ApprovalRiskCategory {
  return typeof value === 'string' && APPROVAL_CATEGORIES.has(value);
}

export const MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH = 65_536;
export const MAX_APPROVAL_SCOPE_JSON_LENGTH = 8_192;
export const MAX_APPROVAL_SUMMARY_LENGTH = 2_048;
/** Cap on the pending ids one transport lists per reply: a reply names one id, so a long inbox only costs a refusal, never a wrong decision. */
export const MAX_PENDING_APPROVAL_IDS = 100;
/** Cap on terminal rows one history read returns, so an audit listing stays bounded. */
export const MAX_APPROVAL_HISTORY_ENTRIES = 100;
export const MAX_APPROVAL_UNCERTAINTY_ENTRIES = 16;
export const MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH = 512;
export const MAX_APPROVAL_BLAST_RADIUS_ENTRIES = 50;
export const MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH = 512;
export const MAX_APPROVAL_SAFEGUARD_ENTRIES = 8;
export const MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH = 512;
export const MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH = 2_048;
export const MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH = 2_048;
/** Nesting cap for `canonicalJsonStringify`: deeper frozen actions refuse with `TypeError` instead of overflowing the stack on untrusted (LLM-supplied) arguments. */
export const MAX_CANONICAL_JSON_DEPTH = 64;

/**
 * Deterministic JSON rendering of a frozen action: object keys sorted
 * recursively, array order preserved, `undefined` object properties
 * skipped (JSON semantics for optional scope fields). Non-JSON values
 * (`undefined` at top level or in arrays, functions, symbols, bigint,
 * non-finite numbers, circular references, nesting deeper than
 * `MAX_CANONICAL_JSON_DEPTH`) throw `TypeError` — a
 * frozen action must never be fingerprinted through a lossy rendering
 * that silently drops or coerces parts of what was approved.
 */
export function canonicalJsonStringify(value: unknown): string {
  const seen = new Set<object>();
  function render(current: unknown, depth: number): string {
    if (current === null) return 'null';
    if (typeof current === 'string') return JSON.stringify(current);
    if (typeof current === 'boolean') return current ? 'true' : 'false';
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new TypeError('canonical JSON cannot render non-finite numbers');
      return JSON.stringify(current);
    }
    if (Array.isArray(current)) {
      if (depth > MAX_CANONICAL_JSON_DEPTH) throw new TypeError('canonical JSON exceeds maximum nesting depth');
      const ownKeys = Reflect.ownKeys(current);
      const hasIllegalKey = ownKeys.some((key: string | symbol): boolean => {
        if (typeof key !== 'string') return true;
        if (key === 'length') return false;
        const index = Number(key);
        return !Number.isSafeInteger(index) || index < 0 || index >= current.length || String(index) !== key;
      });
      if (ownKeys.length !== current.length + 1 || hasIllegalKey) {
        throw new TypeError('canonical JSON cannot render sparse or decorated arrays');
      }
      if (seen.has(current)) throw new TypeError('canonical JSON cannot render circular structures');
      seen.add(current);
      const parts: string[] = [];
      for (let index = 0; index < current.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
        if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
          throw new TypeError('canonical JSON cannot render sparse or decorated arrays');
        }
        parts.push(render(descriptor.value, depth + 1));
      }
      seen.delete(current);
      return `[${parts.join(',')}]`;
    }
    if (typeof current === 'object') {
      if (depth > MAX_CANONICAL_JSON_DEPTH) throw new TypeError('canonical JSON exceeds maximum nesting depth');
      const prototype: unknown = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('canonical JSON renders plain objects only');
      }
      if (seen.has(current)) throw new TypeError('canonical JSON cannot render circular structures');
      seen.add(current);
      const entries: Array<readonly [string, unknown]> = [];
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== 'string') {
          throw new TypeError('canonical JSON cannot render symbol-keyed properties');
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
          throw new TypeError('canonical JSON renders enumerable data properties only');
        }
        if (descriptor.value !== undefined) entries.push([key, descriptor.value]);
      }
      entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const parts = entries.map(([key, entry]): string => `${JSON.stringify(key)}:${render(entry, depth + 1)}`);
      seen.delete(current);
      return `{${parts.join(',')}}`;
    }
    throw new TypeError(`canonical JSON cannot render ${typeof current} values`);
  }
  return render(value, 1);
}

/** `sha256:<64 hex>` over the canonical rendering of one frozen action. */
export function computeApprovalActionFingerprint(frozenAction: unknown): string {
  return fingerprintCanonicalJson(canonicalJsonStringify(frozenAction));
}

/** Fingerprint of an already-canonical string, so stored JSON and its fingerprint come from one rendering. */
export function fingerprintCanonicalJson(canonicalJson: string): string {
  return `sha256:${createHash('sha256').update(canonicalJson, 'utf8').digest('hex')}`;
}

export function isActionFingerprint(value: unknown): value is string {
  return typeof value === 'string' && ACTION_FINGERPRINT_PATTERN.test(value);
}

function isBoundedId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function isBoundedText(value: unknown, max: number, allowEmpty = false): value is string {
  return typeof value === 'string'
    && value.length <= max
    && (allowEmpty || value.trim().length > 0);
}

function isBoundedTextList(value: unknown, maxEntries: number, maxEntryLength: number): value is readonly string[] {
  if (!Array.isArray(value) || value.length > maxEntries) return false;
  for (const entry of value) {
    if (!isBoundedText(entry, maxEntryLength, true)) return false;
  }
  return true;
}

function ownDataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && descriptor.enumerable && 'value' in descriptor
    ? descriptor.value
    : undefined;
}

export const APPROVAL_TARGET_STATE_KINDS: ReadonlySet<string> = new Set(['filesystem', 'git', 'composite']);

function hasOnlyKeys(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/** Structural validation for one `ApprovalTargetState` (#19 §14): exact shape, known enum values, sha256 digest. */
export function isApprovalTargetState(value: unknown): value is ApprovalTargetState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const record = value as Readonly<Record<string, unknown>>;
  if (!hasOnlyKeys(record, ['version', 'algorithm', 'digest', 'kind'])) return false;
  return ownDataProperty(value, 'version') === 1
    && ownDataProperty(value, 'algorithm') === APPROVAL_TARGET_STATE_ALGORITHM
    && isActionFingerprint(ownDataProperty(value, 'digest'))
    && typeof ownDataProperty(value, 'kind') === 'string'
    && APPROVAL_TARGET_STATE_KINDS.has(ownDataProperty(value, 'kind') as string);
}

function isValidTargetStateBinding(record: ApprovalRequestRecord): boolean {
  const required = record.targetStateRequired;
  const state = record.targetState;
  if (required === undefined) return state === undefined;
  if (typeof required !== 'boolean') return false;
  if (required) return isApprovalTargetState(state);
  return state === undefined;
}

/**
 * Only a plain object with own enumerable data properties is a reversibility
 * analysis. An object backed by a prototype or accessors can validate here and
 * then serialize to `{}`, which would silently drop the analysis while two
 * different analyses replay as the same record.
 */
function isApprovalReversibility(value: unknown): value is ApprovalReversibility {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (typeof ownDataProperty(value, 'canUndo') !== 'boolean') return false;
  if (!isBoundedText(ownDataProperty(value, 'summary'), MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH)) return false;
  const recovery = ownDataProperty(value, 'recovery');
  return recovery === undefined
    || isBoundedText(recovery, MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH);
}

export function isValidApprovalRequestRecord(value: unknown): value is ApprovalRequestRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as ApprovalRequestRecord;
  if (!isBoundedId(record.id) || !isBoundedId(record.workspaceId)) return false;
  if (record.goalId !== undefined && !isBoundedId(record.goalId)) return false;
  if (record.traceId !== undefined && !isTraceId(record.traceId)) return false;
  if (typeof record.category !== 'string' || !APPROVAL_CATEGORIES.has(record.category)) return false;
  if (!isBoundedText(record.frozenActionJson, MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH)) return false;
  if (!isActionFingerprint(record.actionFingerprint)) return false;
  if (!isBoundedText(record.scopeJson, MAX_APPROVAL_SCOPE_JSON_LENGTH)) return false;
  if (!isValidTargetStateBinding(record)) return false;
  if (!isBoundedText(record.effectSummary, MAX_APPROVAL_SUMMARY_LENGTH)) return false;
  if (!isBoundedText(record.consequenceSummary, MAX_APPROVAL_SUMMARY_LENGTH)) return false;
  if (!isBoundedText(record.declineEffect, MAX_APPROVAL_SUMMARY_LENGTH)) return false;
  if (record.agentRationale !== undefined
    && !isBoundedText(record.agentRationale, MAX_APPROVAL_SUMMARY_LENGTH, true)) return false;
  if (record.uncertainty !== undefined) {
    if (!Array.isArray(record.uncertainty) || record.uncertainty.length > MAX_APPROVAL_UNCERTAINTY_ENTRIES) return false;
    for (const entry of record.uncertainty) {
      if (!isBoundedText(entry, MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH, true)) return false;
    }
  }
  if (record.blastRadius !== undefined
    && !isBoundedTextList(record.blastRadius, MAX_APPROVAL_BLAST_RADIUS_ENTRIES, MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH)) return false;
  if (record.safeguards !== undefined
    && !isBoundedTextList(record.safeguards, MAX_APPROVAL_SAFEGUARD_ENTRIES, MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH)) return false;
  if (record.reversibility !== undefined && !isApprovalReversibility(record.reversibility)) return false;
  if (!Number.isSafeInteger(record.createdAt) || record.createdAt < 0) return false;
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.createdAt) return false;
  return true;
}
