import {
  validateContextCapsule,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';

/**
 * Context capsule store (#143 phase 2): the broker lifecycle contract for
 * bounded capsules — immutable put, defensive-copy reads, explicit remove,
 * direct-children lookup and root-first lineage walks. A capsule id, once
 * stored, never changes content: an identical re-put is idempotent and a
 * conflicting re-put refuses, so a derived child can never be silently
 * rewritten under its parent. Capacity is ceilinged so broker state stays
 * bounded; eviction/restart persistence over the real store is wiring.
 *
 * ponytail: durable persistence, lease pinning and restart rebuild over
 * the shared evidence store are the broker wiring phase — add them behind
 * this lifecycle contract, never fake a durable store with this map.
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
    const maxCapsules = options.maxCapsules ?? DEFAULT_MAX_CONTEXT_CAPSULES;
    if (!Number.isSafeInteger(maxCapsules) || maxCapsules < 1 || maxCapsules > MAX_CONTEXT_CAPSULES) {
      throw new RangeError(`maxCapsules must be a safe integer in [1, ${MAX_CONTEXT_CAPSULES}]`);
    }
    this.maxCapsules = maxCapsules;
  }

  public put(capsule: ContextCapsule): ContextCapsule {
    const copy = copyCapsule(validateContextCapsule(capsule));
    const existing = this.byId.get(copy.capsuleId);
    if (existing !== undefined) {
      if (canonical(existing) !== canonical(copy)) {
        throw new TypeError(`capsule ${copy.capsuleId} already exists with different content`);
      }
      return copyCapsule(existing);
    }
    if (this.byId.size >= this.maxCapsules) {
      throw new RangeError(`capsule store capacity ${this.maxCapsules} exceeded`);
    }
    this.byId.set(copy.capsuleId, copy);
    return copyCapsule(copy);
  }

  public get(capsuleId: string): ContextCapsule | undefined {
    const stored = this.byId.get(capsuleId);
    return stored === undefined ? undefined : copyCapsule(stored);
  }

  public has(capsuleId: string): boolean {
    return this.byId.has(capsuleId);
  }

  public remove(capsuleId: string): boolean {
    return this.byId.delete(capsuleId);
  }

  /** All capsules, sorted by capsuleId for determinism. */
  public list(): readonly ContextCapsule[] {
    return [...this.byId.values()]
      .sort((a, b) => compareStrings(a.capsuleId, b.capsuleId))
      .map(copyCapsule);
  }

  /** Direct delegated children of a capsule, sorted by capsuleId. */
  public childrenOf(parentCapsuleId: string): readonly ContextCapsule[] {
    return [...this.byId.values()]
      .filter((capsule) => capsule.parentCapsuleId === parentCapsuleId)
      .sort((a, b) => compareStrings(a.capsuleId, b.capsuleId))
      .map(copyCapsule);
  }

  /**
   * Root-first lineage through registered parents. Stops before an
   * unregistered ancestor (a parent outside this store is a valid root
   * boundary); a parent cycle refuses instead of looping.
   */
  public lineage(capsuleId: string): readonly ContextCapsule[] | undefined {
    const start = this.byId.get(capsuleId);
    if (start === undefined) return undefined;
    const chain: ContextCapsule[] = [];
    const seen = new Set<string>();
    let current: ContextCapsule | undefined = start;
    while (current !== undefined) {
      if (seen.has(current.capsuleId)) {
        throw new TypeError(`capsule lineage cycle detected at ${current.capsuleId}`);
      }
      seen.add(current.capsuleId);
      chain.push(current);
      current = current.parentCapsuleId === undefined
        ? undefined
        : this.byId.get(current.parentCapsuleId);
    }
    return chain.reverse().map(copyCapsule);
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
