import {
  ContextBrokerValidationError,
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  deriveChildCapsule,
  freshEvidenceRefs,
  mergeDelegatedResult,
  validateContextCapsule,
  validateCurrentFingerprintMap,
  validateDelegatedLineage,
  validateDelegatedResult,
  validateDeriveChildCapsuleInput,
  type ContextCapsule,
  type DelegatedResult,
  type DeriveChildCapsuleInput,
  type EvidenceRef,
} from './context-capsule.js';
import {
  selectContextCapsuleEvidence,
  validateContextCandidates,
  type ContextCandidate,
  type ContextSelectionReceipt,
} from './context-selection.js';

/**
 * Context capsule store (#143 phase 2): the broker lifecycle contract for
 * bounded capsules — immutable put, defensive-copy reads, explicit remove,
 * direct-children lookup and root-first lineage walks. A capsule id, once
 * stored, never changes content: an identical re-put is idempotent and a
 * conflicting re-put refuses, so a derived child can never be silently
 * rewritten under its parent. Capacity is ceilinged so broker state stays
 * bounded; eviction/restart persistence over the real store is wiring.
 *
 * Leases (#143 phase 3): an active execution pins the capsules and evidence
 * refs it still needs so retention/GC cannot reclaim them; release or expiry
 * lets normal retention resume. A lease is a pin, not a copy — it names ids
 * that live in the capsule and evidence stores. `planContextReclaim` turns
 * that pin into the retention/GC decision: candidate ids split into
 * reclaimable and blocked-by-lease, with the blocking lease ids reported.
 *
 * ponytail: durable persistence and restart rebuild over the shared evidence
 * store are the broker wiring phase — add them behind this lifecycle contract,
 * never fake a durable store with this map.
 */

export const MAX_CONTEXT_CAPSULES = 10_000;
export const DEFAULT_MAX_CONTEXT_CAPSULES = 1_000;

export interface ContextCapsuleStoreOptions {
  readonly maxCapsules?: number;
}

export class ContextCapsuleStore {
  private readonly maxCapsules: number;
  private readonly byId = new Map<string, ContextCapsule>();

  public constructor(options: ContextCapsuleStoreOptions = {}) {
    requireOptionsObject('capsule store options', options);
    const maxCapsules = options.maxCapsules ?? DEFAULT_MAX_CONTEXT_CAPSULES;
    if (!Number.isSafeInteger(maxCapsules) || maxCapsules < 1 || maxCapsules > MAX_CONTEXT_CAPSULES) {
      throw new ContextBrokerValidationError(`maxCapsules must be a safe integer in [1, ${MAX_CONTEXT_CAPSULES}]`);
    }
    this.maxCapsules = maxCapsules;
  }

  public put(capsule: ContextCapsule): ContextCapsule {
    const copy = copyCapsule(validateContextCapsule(capsule));
    const key = copy.capsuleId.trim();
    const existing = this.byId.get(key);
    if (existing !== undefined) {
      if (canonical(existing) !== canonical(copy)) {
        throw new ContextBrokerValidationError(`capsule ${copy.capsuleId} already exists with different content`);
      }
      return copyCapsule(existing);
    }
    if (this.byId.size >= this.maxCapsules) {
      throw new ContextBrokerValidationError(`capsule store capacity ${this.maxCapsules} exceeded`);
    }
    this.byId.set(key, copy);
    return copyCapsule(copy);
  }

  public get(capsuleId: string): ContextCapsule | undefined {
    requireId('capsuleId', capsuleId);
    const stored = this.byId.get(capsuleId.trim());
    return stored === undefined ? undefined : copyCapsule(stored);
  }

  public has(capsuleId: string): boolean {
    requireId('capsuleId', capsuleId);
    return this.byId.has(capsuleId.trim());
  }

  public remove(capsuleId: string): boolean {
    requireId('capsuleId', capsuleId);
    return this.byId.delete(capsuleId.trim());
  }

  /** All capsules, sorted by capsuleId for determinism. */
  public list(): readonly ContextCapsule[] {
    return [...this.byId.values()]
      .sort((a, b) => compareStrings(a.capsuleId, b.capsuleId))
      .map(copyCapsule);
  }

  /**
   * Direct delegated children of a capsule, sorted by capsuleId. Each child is
   * resolved through its validated root-first lineage so a forged stored
   * parent/child pair refuses instead of leaking through a direct lookup.
   */
  public childrenOf(parentCapsuleId: string): readonly ContextCapsule[] {
    requireId('parentCapsuleId', parentCapsuleId);
    const normalizedParentId = parentCapsuleId.trim();
    return [...this.byId.values()]
      .filter((capsule) => capsule.parentCapsuleId?.trim() === normalizedParentId)
      .sort((a, b) => compareStrings(a.capsuleId, b.capsuleId))
      .map((capsule) => {
        const lineage = this.lineage(capsule.capsuleId);
        return lineage === undefined ? copyCapsule(capsule) : lineage[lineage.length - 1]!;
      });
  }

  /**
   * Root-first lineage through registered parents. Stops before an
   * unregistered ancestor (a parent outside this store is a valid root
   * boundary); a parent cycle refuses instead of looping.
   */
  public lineage(capsuleId: string): readonly ContextCapsule[] | undefined {
    requireId('capsuleId', capsuleId);
    const start = this.byId.get(capsuleId.trim());
    if (start === undefined) return undefined;
    const chain: ContextCapsule[] = [];
    const seen = new Set<string>();
    let current: ContextCapsule | undefined = start;
    while (current !== undefined) {
      const normalizedId = current.capsuleId.trim();
      if (seen.has(normalizedId)) {
        throw new ContextBrokerValidationError(`capsule lineage cycle detected at ${current.capsuleId}`);
      }
      seen.add(normalizedId);
      chain.push(current);
      current = current.parentCapsuleId === undefined
        ? undefined
        : this.byId.get(current.parentCapsuleId.trim());
    }
    const ordered = chain.reverse();
    for (let index = 1; index < ordered.length; index += 1) {
      validateDelegatedLineage(ordered[index - 1]!, ordered[index]!);
    }
    return ordered.map(copyCapsule);
  }

  public get size(): number {
    return this.byId.size;
  }
}

function copyCapsule(capsule: ContextCapsule): ContextCapsule {
  return {
    capsuleId: capsule.capsuleId,
    schemaVersion: capsule.schemaVersion,
    audience: capsule.audience,
    projectId: capsule.projectId,
    workspaceId: capsule.workspaceId,
    ...(capsule.goalId !== undefined ? { goalId: capsule.goalId } : {}),
    executionGeneration: capsule.executionGeneration,
    ...(capsule.delegationId !== undefined ? { delegationId: capsule.delegationId } : {}),
    ...(capsule.parentCapsuleId !== undefined ? { parentCapsuleId: capsule.parentCapsuleId } : {}),
    delegationDepth: capsule.delegationDepth,
    objective: capsule.objective,
    constraints: [...capsule.constraints],
    authorityActions: [...capsule.authorityActions],
    evidenceRefs: capsule.evidenceRefs.map(copyRef),
    tokenBudget: capsule.tokenBudget,
  };
}

function copyRef(ref: EvidenceRef): EvidenceRef {
  return {
    refId: ref.refId,
    kind: ref.kind,
    workspaceId: ref.workspaceId,
    sourceFingerprint: ref.sourceFingerprint,
    ...(ref.restricted !== undefined ? { restricted: ref.restricted } : {}),
  };
}

/** Fixed-key-order serialization so content equality is order-safe for fields, order-sensitive for lists. */
function canonical(capsule: ContextCapsule): string {
  return JSON.stringify(copyCapsule(capsule));
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const MAX_CONTEXT_LEASES = 10_000;
export const DEFAULT_MAX_CONTEXT_LEASES = 1_000;

/**
 * One active execution's pin on broker state. `ownerId` names the execution
 * (delegation or generation id) so a host can audit who holds a pin; the
 * pinned ids must exist in the capsule/evidence stores, but this registry does
 * not resolve them, so a pin never resurrects a reclaimed artifact by itself.
 */
export interface ContextLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly workspaceId: string;
  readonly acquiredAtMs: number;
  /** Absent means the lease is released explicitly; present must be after `acquiredAtMs`. */
  readonly expiresAtMs?: number;
  readonly capsuleIds: readonly string[];
  readonly evidenceRefIds: readonly string[];
}

export interface ContextLeaseRegistryOptions {
  readonly maxLeases?: number;
}

export function validateContextLease(lease: ContextLease): ContextLease {
  if (lease === null || typeof lease !== 'object' || Array.isArray(lease)) {
    throw new ContextBrokerValidationError('lease must be an object');
  }
  requireId('leaseId', lease.leaseId);
  requireId('ownerId', lease.ownerId);
  requireId('workspaceId', lease.workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
  validateContextTimestamp('acquiredAtMs', lease.acquiredAtMs);
  if (lease.expiresAtMs !== undefined) {
    validateContextTimestamp('expiresAtMs', lease.expiresAtMs);
    if (lease.expiresAtMs <= lease.acquiredAtMs) {
      throw new ContextBrokerValidationError('expiresAtMs must be after acquiredAtMs');
    }
  }
  requireUniqueIds('capsuleIds', lease.capsuleIds);
  requireUniqueIds('evidenceRefIds', lease.evidenceRefIds);
  if (lease.capsuleIds.length === 0 && lease.evidenceRefIds.length === 0) {
    throw new ContextBrokerValidationError('a lease must pin at least one capsule or evidence ref');
  }
  return lease;
}

/** Expired means `expiresAtMs <= nowMs`; a lease without expiry stays active until released. */
export function isContextLeaseActive(lease: ContextLease, nowMs: number): boolean {
  validateContextLease(lease);
  validateContextTimestamp('nowMs', nowMs);
  return lease.expiresAtMs === undefined || lease.expiresAtMs > nowMs;
}

/**
 * Registry of active leases (#143 phase 3). Acquisition is defensive-copy in
 * and out, an identical re-acquire is idempotent and a conflicting one
 * refuses, so an execution cannot silently widen or narrow an existing pin.
 */
export class ContextLeaseRegistry {
  private readonly maxLeases: number;
  private readonly byId = new Map<string, ContextLease>();

  public constructor(options: ContextLeaseRegistryOptions = {}) {
    requireOptionsObject('lease registry options', options);
    const maxLeases = options.maxLeases ?? DEFAULT_MAX_CONTEXT_LEASES;
    if (!Number.isSafeInteger(maxLeases) || maxLeases < 1 || maxLeases > MAX_CONTEXT_LEASES) {
      throw new ContextBrokerValidationError(`maxLeases must be a safe integer in [1, ${MAX_CONTEXT_LEASES}]`);
    }
    this.maxLeases = maxLeases;
  }

  public acquire(lease: ContextLease): ContextLease {
    const copy = copyLease(validateContextLease(lease));
    const key = copy.leaseId.trim();
    const existing = this.byId.get(key);
    if (existing !== undefined) {
      if (canonicalLease(existing) !== canonicalLease(copy)) {
        throw new ContextBrokerValidationError(`lease ${copy.leaseId} already exists with different content`);
      }
      return copyLease(existing);
    }
    if (this.byId.size >= this.maxLeases) {
      throw new ContextBrokerValidationError(`lease registry capacity ${this.maxLeases} exceeded`);
    }
    this.byId.set(key, copy);
    return copyLease(copy);
  }

  /**
   * Owner-checked release: unknown lease ids are a no-op, while a mismatched
   * owner refuses instead of releasing another execution's pin.
   */
  public release(leaseId: string, ownerId: string): boolean {
    requireId('leaseId', leaseId);
    requireId('ownerId', ownerId);
    const key = leaseId.trim();
    const existing = this.byId.get(key);
    if (existing === undefined) return false;
    if (existing.ownerId.trim() !== ownerId.trim()) {
      throw new ContextBrokerValidationError(`lease ${leaseId} is not owned by ${ownerId}`);
    }
    return this.byId.delete(key);
  }

  /**
   * Drops every stored lease owned by `ownerId` (expired ones included) so a
   * completed or dead execution can release all its pins without enumerating
   * lease ids. Other owners are untouched; returns how many were removed.
   */
  public releaseByOwner(ownerId: string): number {
    requireId('ownerId', ownerId);
    const normalizedOwnerId = ownerId.trim();
    let removed = 0;
    for (const [leaseId, lease] of this.byId) {
      if (lease.ownerId.trim() === normalizedOwnerId) {
        this.byId.delete(leaseId);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Extend a still-active, owned lease's expiry. Renewal never shortens an
   * expiry, adds one to an open-ended lease, or revives an expired lease.
   */
  public renew(leaseId: string, ownerId: string, expiresAtMs: number, nowMs: number): ContextLease {
    requireId('leaseId', leaseId);
    requireId('ownerId', ownerId);
    validateContextTimestamp('expiresAtMs', expiresAtMs);
    validateContextTimestamp('nowMs', nowMs);
    const key = leaseId.trim();
    const existing = this.byId.get(key);
    if (existing === undefined) throw new ContextBrokerValidationError(`lease ${leaseId} does not exist`);
    if (existing.ownerId.trim() !== ownerId.trim()) {
      throw new ContextBrokerValidationError(`lease ${leaseId} is not owned by ${ownerId}`);
    }
    if (existing.expiresAtMs === undefined) {
      throw new ContextBrokerValidationError(`lease ${leaseId} has no expiry to renew`);
    }
    if (!isContextLeaseActive(existing, nowMs)) {
      throw new ContextBrokerValidationError(`lease ${leaseId} is not active at ${nowMs}`);
    }
    if (expiresAtMs <= existing.expiresAtMs) {
      throw new ContextBrokerValidationError(`renewed expiresAtMs must be after current expiry ${existing.expiresAtMs}`);
    }
    const renewed = copyLease({ ...existing, expiresAtMs });
    validateContextLease(renewed);
    this.byId.set(key, renewed);
    return copyLease(renewed);
  }

  /** Drops every lease expired at `nowMs`; returns how many were removed. */
  public pruneExpired(nowMs: number): number {
    validateContextTimestamp('nowMs', nowMs);
    let removed = 0;
    for (const [leaseId, lease] of this.byId) {
      if (!isContextLeaseActive(lease, nowMs)) {
        this.byId.delete(leaseId);
        removed += 1;
      }
    }
    return removed;
  }

  /** Leases still active at `nowMs`, sorted by leaseId for determinism. */
  public activeLeases(nowMs: number): readonly ContextLease[] {
    validateContextTimestamp('nowMs', nowMs);
    return [...this.byId.values()]
      .filter((lease) => isContextLeaseActive(lease, nowMs))
      .sort((a, b) => compareStrings(a.leaseId, b.leaseId))
      .map(copyLease);
  }

  /** All stored leases (including expired, not-yet-pruned ones), sorted by leaseId. */
  public list(): readonly ContextLease[] {
    return [...this.byId.values()]
      .sort((a, b) => compareStrings(a.leaseId, b.leaseId))
      .map(copyLease);
  }

  /** Union of capsules pinned by active leases, optionally only in one workspace. */
  public pinnedCapsuleIds(nowMs: number, workspaceId?: string): readonly string[] {
    return this.pinnedIds(nowMs, workspaceId, (lease) => lease.capsuleIds);
  }

  /** Union of evidence refs pinned by active leases, optionally only in one workspace. */
  public pinnedEvidenceRefIds(nowMs: number, workspaceId?: string): readonly string[] {
    return this.pinnedIds(nowMs, workspaceId, (lease) => lease.evidenceRefIds);
  }

  public get size(): number {
    return this.byId.size;
  }

  private pinnedIds(
    nowMs: number,
    workspaceId: string | undefined,
    select: (lease: ContextLease) => readonly string[],
  ): readonly string[] {
    const pinned = new Set<string>();
    validateContextTimestamp('nowMs', nowMs);
    if (workspaceId !== undefined) {
      requireId('workspaceId', workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
    }
    const normalizedWorkspaceId = workspaceId?.trim();
    for (const lease of this.byId.values()) {
      if (!isContextLeaseActive(lease, nowMs)) continue;
      if (normalizedWorkspaceId !== undefined && lease.workspaceId.trim() !== normalizedWorkspaceId) continue;
      for (const id of select(lease)) pinned.add(id.trim());
    }
    return [...pinned].sort(compareStrings);
  }
}

function copyLease(lease: ContextLease): ContextLease {
  return {
    leaseId: lease.leaseId,
    ownerId: lease.ownerId,
    workspaceId: lease.workspaceId,
    acquiredAtMs: lease.acquiredAtMs,
    ...(lease.expiresAtMs !== undefined ? { expiresAtMs: lease.expiresAtMs } : {}),
    capsuleIds: [...lease.capsuleIds],
    evidenceRefIds: [...lease.evidenceRefIds],
  };
}

function canonicalLease(lease: ContextLease): string {
  return JSON.stringify(copyLease(lease));
}

function requireOptionsObject(name: string, value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContextBrokerValidationError(`${name} must be an object`);
  }
}

function requireId(name: string, value: string, maxLength = MAX_CONTEXT_BROKER_ID_LENGTH): void {
  if (typeof value !== 'string') throw new ContextBrokerValidationError(`${name} must be a string`);
  if (value.trim().length === 0) throw new ContextBrokerValidationError(`${name} must be non-empty`);
  if (value.length > maxLength) {
    throw new ContextBrokerValidationError(`${name} must be at most ${maxLength} characters`);
  }
}

export function validateContextTimestamp(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ContextBrokerValidationError(`${name} must be a non-negative safe integer`);
  }
}

function requireUniqueIds(name: string, ids: readonly string[]): void {
  if (!Array.isArray(ids)) throw new ContextBrokerValidationError(`${name} must be an array`);
  if (ids.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
    throw new ContextBrokerValidationError(`${name} must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string') throw new ContextBrokerValidationError(`${name} entries must be strings`);
    requireId(`${name} entry`, id);
    const normalized = id.trim();
    if (seen.has(normalized)) throw new ContextBrokerValidationError(`duplicate ${name} entry: ${normalized}`);
    seen.add(normalized);
  }
}

function requireCapsuleStore(value: unknown): asserts value is ContextCapsuleStore {
  if (!(value instanceof ContextCapsuleStore)) {
    throw new ContextBrokerValidationError('store must be a ContextCapsuleStore');
  }
}

function requireLeaseRegistry(value: unknown): asserts value is ContextLeaseRegistry {
  if (!(value instanceof ContextLeaseRegistry)) {
    throw new ContextBrokerValidationError('registry must be a ContextLeaseRegistry');
  }
}

export type ContextReclaimTargetKind = 'capsule' | 'evidence-ref';
export type ContextReclaimBlockerReason = 'pinned-by-lease';

export interface ContextReclaimBlocker {
  readonly id: string;
  readonly kind: ContextReclaimTargetKind;
  readonly reason: ContextReclaimBlockerReason;
  readonly leaseIds: readonly string[];
}

export interface ContextReclaimPlan {
  readonly reclaimableCapsuleIds: readonly string[];
  readonly reclaimableEvidenceRefIds: readonly string[];
  readonly blockedCapsules: readonly ContextReclaimBlocker[];
  readonly blockedEvidenceRefs: readonly ContextReclaimBlocker[];
}

export interface ContextReclaimCandidates {
  readonly capsuleIds: readonly string[];
  readonly evidenceRefIds: readonly string[];
  /** When set, only leases in this workspace can block a candidate. */
  readonly workspaceId?: string;
}

/**
 * Validates the caller-supplied reclaim candidate shape (unique non-empty id
 * lists and optional workspace scope). Shared so service boundaries can reject
 * malformed candidates before opening a persistence transaction.
 */
export function validateContextReclaimCandidates(
  candidates: ContextReclaimCandidates,
): ContextReclaimCandidates {
  if (candidates === null || typeof candidates !== 'object' || Array.isArray(candidates)) {
    throw new ContextBrokerValidationError('reclaim candidates must be an object');
  }
  requireUniqueIds('capsuleIds', candidates.capsuleIds);
  requireUniqueIds('evidenceRefIds', candidates.evidenceRefIds);
  if (candidates.workspaceId !== undefined) {
    requireId('workspaceId', candidates.workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
  }
  return candidates;
}

/**
 * Pin-aware retention/GC decision (#132 §13, #143): splits candidate ids into
 * reclaimable and blocked-by-lease. A candidate is blocked only by an active
 * lease at `nowMs`; blocked entries name the sorted lease ids holding the pin.
 * Decision only — this deletes nothing and never resolves store contents.
 */
export function planContextReclaim(
  candidates: ContextReclaimCandidates,
  registry: ContextLeaseRegistry,
  nowMs: number,
): ContextReclaimPlan {
  validateContextReclaimCandidates(candidates);
  requireLeaseRegistry(registry);
  validateContextTimestamp('nowMs', nowMs);
  const workspaceId = candidates.workspaceId?.trim();
  const active = registry.activeLeases(nowMs)
    .filter((lease) => workspaceId === undefined || lease.workspaceId.trim() === workspaceId);
  const plan = (
    ids: readonly string[],
    kind: ContextReclaimTargetKind,
    select: (lease: ContextLease) => readonly string[],
  ): { reclaimable: string[]; blocked: ContextReclaimBlocker[] } => {
    // One pass over active leases builds id -> holder set, so the decision is
    // linear in pinned ids rather than candidates x leases.
    const holders = new Map<string, Set<string>>();
    for (const lease of active) {
      for (const id of select(lease)) {
        const normalized = id.trim();
        let set = holders.get(normalized);
        if (set === undefined) {
          set = new Set<string>();
          holders.set(normalized, set);
        }
        set.add(lease.leaseId);
      }
    }
    const reclaimable: string[] = [];
    const blocked: ContextReclaimBlocker[] = [];
    for (const id of [...ids].sort(compareStrings)) {
      const leaseIds = [...(holders.get(id.trim()) ?? [])].sort(compareStrings);
      if (leaseIds.length === 0) reclaimable.push(id);
      else blocked.push({ id, kind, reason: 'pinned-by-lease', leaseIds });
    }
    return { reclaimable, blocked };
  };
  const capsules = plan(candidates.capsuleIds, 'capsule', (lease) => lease.capsuleIds);
  const evidenceRefs = plan(candidates.evidenceRefIds, 'evidence-ref', (lease) => lease.evidenceRefIds);
  return {
    reclaimableCapsuleIds: capsules.reclaimable,
    reclaimableEvidenceRefIds: evidenceRefs.reclaimable,
    blockedCapsules: capsules.blocked,
    blockedEvidenceRefs: evidenceRefs.blocked,
  };
}

export interface ContextCapsuleReclaimResult {
  readonly plan: ContextReclaimPlan;
  readonly removedCapsuleIds: readonly string[];
}

/**
 * Applies the pin-aware reclaim decision to the capsule store: computes the
 * plan from the current lease registry at `nowMs` and removes only the
 * reclaimable capsules that exist in the store. Pinned capsules, unknown ids
 * and evidence refs (owned by the shared evidence store) are left untouched.
 * Synchronous so no lease can be acquired between planning and removal.
 */
export function reclaimContextCapsules(
  store: ContextCapsuleStore,
  candidates: ContextReclaimCandidates,
  registry: ContextLeaseRegistry,
  nowMs: number,
): ContextCapsuleReclaimResult {
  requireCapsuleStore(store);
  requireLeaseRegistry(registry);
  const plan = planContextReclaim(candidates, registry, nowMs);
  const removedCapsuleIds: string[] = [];
  for (const capsuleId of plan.reclaimableCapsuleIds) {
    if (store.remove(capsuleId)) removedCapsuleIds.push(capsuleId);
  }
  return { plan, removedCapsuleIds };
}

export interface DelegatedContextCompletion {
  readonly mergedEvidenceRefs: readonly EvidenceRef[];
  readonly releasedLeaseCount: number;
}

export interface ContextFreshEvidenceResult {
  readonly capsuleId: string;
  readonly freshEvidenceRefs: readonly EvidenceRef[];
  readonly staleEvidenceRefIds: readonly string[];
}

/**
 * Delegated-execution finish step (#143 on-demand lifecycle): validates and
 * merges the bounded result into the parent's evidence set, then releases all
 * context leases owned by the execution. A rejected result throws before any
 * lease is released, so a failed merge cannot drop the execution's pins.
 */
export function completeDelegatedContext(
  parent: ContextCapsule,
  child: ContextCapsule,
  result: DelegatedResult,
  registry: ContextLeaseRegistry,
  ownerId: string,
): DelegatedContextCompletion {
  validateDelegatedResult(result);
  requireLeaseRegistry(registry);
  const mergedEvidenceRefs = mergeDelegatedResult(parent, child, result);
  const releasedLeaseCount = registry.releaseByOwner(ownerId);
  return { mergedEvidenceRefs, releasedLeaseCount };
}

export interface ContextBrokerOptions {
  readonly capsules?: ContextCapsuleStoreOptions;
  readonly leases?: ContextLeaseRegistryOptions;
}

export interface ContextBrokerStores {
  readonly capsules: ContextCapsuleStore;
  readonly leases: ContextLeaseRegistry;
}

export interface ContextBrokerReclaimResult extends ContextCapsuleReclaimResult {
  readonly removedLeaseCount: number;
}

/**
 * Broker service wiring (#143): a lightweight coordinator over one capsule
 * store and one lease registry. Delegation and completion resolve capsules
 * from the store, so a derived child always has a stored parent and a finish
 * step only merges back stored capsules. Reclaim is the retention/GC worker
 * step: pin-aware reclaim removes only unpinned candidate capsules and then
 * drops expired leases from the registry. Persistence/restart still goes
 * through the serialization snapshot contract.
 */
export class ContextBroker {
  public readonly capsules: ContextCapsuleStore;
  public readonly leases: ContextLeaseRegistry;

  public constructor(stores: ContextBrokerStores);
  public constructor(options?: ContextBrokerOptions);
  public constructor(input: ContextBrokerStores | ContextBrokerOptions = {}) {
    requireOptionsObject('context broker options', input);
    this.capsules = input.capsules instanceof ContextCapsuleStore
      ? input.capsules
      : new ContextCapsuleStore(input.capsules);
    this.leases = input.leases instanceof ContextLeaseRegistry
      ? input.leases
      : new ContextLeaseRegistry(input.leases);
  }

  public delegate(parentCapsuleId: string, input: DeriveChildCapsuleInput): ContextCapsule {
    requireId('parentCapsuleId', parentCapsuleId);
    validateDeriveChildCapsuleInput(input);
    const parent = this.requireStoredCapsule(parentCapsuleId, 'parent');
    return this.capsules.put(deriveChildCapsule(parent, input));
  }

  public completeDelegation(
    parentCapsuleId: string,
    childCapsuleId: string,
    result: DelegatedResult,
    ownerId: string,
  ): DelegatedContextCompletion {
    requireId('parentCapsuleId', parentCapsuleId);
    requireId('childCapsuleId', childCapsuleId);
    validateDelegatedResult(result);
    requireId('ownerId', ownerId);
    const parent = this.requireStoredCapsule(parentCapsuleId, 'parent');
    const child = this.requireStoredCapsule(childCapsuleId, 'child');
    return completeDelegatedContext(parent, child, result, this.leases, ownerId);
  }

  public reclaim(candidates: ContextReclaimCandidates, nowMs: number): ContextBrokerReclaimResult {
    const result = reclaimContextCapsules(this.capsules, candidates, this.leases, nowMs);
    const removedLeaseCount = this.leases.pruneExpired(nowMs);
    return { ...result, removedLeaseCount };
  }

  /**
   * Selects evidence for a stored capsule only, so callers cannot pass a
   * forged capsule object past the store's immutable registration.
   */
  public selectEvidence(capsuleId: string, candidates: readonly ContextCandidate[]): ContextSelectionReceipt {
    requireId('capsuleId', capsuleId);
    validateContextCandidates(candidates);
    const capsule = this.requireStoredCapsule(capsuleId);
    return selectContextCapsuleEvidence(capsule, candidates);
  }

  /**
   * Freshness check for one stored capsule: a ref survives only when its
   * current source fingerprint matches the stored ref and, when a current
   * execution generation is supplied, the capsule is still on that generation.
   * Stale refs are reported by id so callers can rebuild or narrow a child
   * capsule without losing the unaffected refs.
   */
  public freshEvidence(
    capsuleId: string,
    currentFingerprintByRefId: ReadonlyMap<string, string>,
    currentExecutionGeneration?: number,
  ): ContextFreshEvidenceResult {
    requireId('capsuleId', capsuleId);
    validateCurrentFingerprintMap(currentFingerprintByRefId, currentExecutionGeneration);
    const capsule = this.requireStoredCapsule(capsuleId);
    const knownRefIds = new Set(capsule.evidenceRefs.map((ref) => ref.refId.trim()));
    for (const refId of currentFingerprintByRefId.keys()) {
      if (!knownRefIds.has(refId.trim())) {
        throw new ContextBrokerValidationError(`current fingerprint ref ${refId} is not in capsule ${capsuleId}`);
      }
    }
    const generationStale = currentExecutionGeneration !== undefined
      && currentExecutionGeneration !== capsule.executionGeneration;
    const fresh = generationStale ? [] : freshEvidenceRefs(capsule, currentFingerprintByRefId);
    const freshIds = new Set(fresh.map((ref) => ref.refId.trim()));
    return {
      capsuleId,
      freshEvidenceRefs: fresh,
      staleEvidenceRefIds: capsule.evidenceRefs
        .filter((ref) => !freshIds.has(ref.refId.trim()))
        .map((ref) => ref.refId),
    };
  }

  /**
   * Resolves one stored capsule through a validated root-first lineage walk,
   * so a forged stored parent/child pair is refused on every broker path, not
   * only on explicit lineage reads.
   */
  private requireStoredCapsule(capsuleId: string, label?: string): ContextCapsule {
    const lineage = this.capsules.lineage(capsuleId);
    if (lineage === undefined) {
      const name = label === undefined ? `capsule ${capsuleId}` : `${label} capsule ${capsuleId}`;
      throw new ContextBrokerValidationError(`${name} is not stored`);
    }
    return lineage[lineage.length - 1]!;
  }
}
