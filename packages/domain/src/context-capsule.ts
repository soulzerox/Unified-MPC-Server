/**
 * Agent context capsule contract (#143, phase 1).
 *
 * Agents receive a bounded, versioned capsule derived from canonical state
 * via evidence *refs* — never a copied parent transcript and never source
 * blobs (shared evidence stays one immutable artifact, referenced by many
 * capsules). A child capsule can only narrow: authority actions, evidence
 * refs and token budget are subsets of the parent, workspace/project are
 * inherited unchanged, restricted (#137) evidence never flows to a delegated
 * capsule by default, and nesting is depth-capped.
 *
 * ponytail: broker persistence/lifecycle, #132 ranking/budgeting selection,
 * lease pinning and restart rebuild are later #143 phases — add them behind
 * this contract when the broker service is wired (#6/#82/#133).
 */

/** Mirrors the #134 action vocabulary; domain stays dependency-free, mapped at the application layer. */
export type ContextAuthorityAction =
  | 'read' | 'edit' | 'execute' | 'network' | 'install' | 'uninstall'
  | 'publish' | 'merge' | 'delete' | 'use_secret';

export type EvidenceRefKind =
  | 'structural' | 'semantic' | 'diff' | 'test' | 'build' | 'doc' | 'decision' | 'checkpoint';

export const CONTEXT_AUTHORITY_ACTIONS: ReadonlySet<string> = new Set([
  'read', 'edit', 'execute', 'network', 'install', 'uninstall',
  'publish', 'merge', 'delete', 'use_secret',
]);

export const EVIDENCE_REF_KINDS: ReadonlySet<string> = new Set([
  'structural', 'semantic', 'diff', 'test', 'build', 'doc', 'decision', 'checkpoint',
]);

export const CONTEXT_DELEGATED_RESULT_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'blocked', 'failed',
]);

/** Reference only — deliberately no content/text field; source lives in the shared evidence store. */
export interface EvidenceRef {
  readonly refId: string;
  readonly kind: EvidenceRefKind;
  readonly workspaceId: string;
  readonly sourceFingerprint: string;
  /** #137 secret/restricted evidence: requires explicit policy; never inherited by a child capsule here. */
  readonly restricted?: boolean;
}

export type ContextAudience = 'primary' | 'delegated';

export interface ContextCapsule {
  readonly capsuleId: string;
  readonly schemaVersion: 1;
  readonly audience: ContextAudience;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly executionGeneration: number;
  readonly delegationId?: string;
  readonly parentCapsuleId?: string;
  readonly delegationDepth: number;
  readonly objective: string;
  readonly constraints: readonly string[];
  readonly authorityActions: readonly ContextAuthorityAction[];
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly tokenBudget: number;
}

export const MAX_DELEGATION_DEPTH = 4;
export const MAX_CONTEXT_BROKER_ID_LENGTH = 512;
export const MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH = 128;
export const MAX_CONTEXT_BROKER_TEXT_LENGTH = 4_096;
export const MAX_CONTEXT_BROKER_LIST_ITEMS = 256;

/**
 * Input-validation failure raised by the context broker domain (#143).
 * A distinct type so callers (including the MCP boundary) can report invalid
 * caller input as INVALID_INPUT while unexpected internal or persistence
 * faults stay sanitized INTERNAL_ERROR.
 */
export class ContextBrokerValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ContextBrokerValidationError';
  }
}

export interface DeriveChildCapsuleInput {
  readonly capsuleId: string;
  readonly delegationId: string;
  readonly objective: string;
  readonly authorityActions: readonly ContextAuthorityAction[];
  readonly evidenceRefIds: readonly string[];
  readonly tokenBudget: number;
}

export interface DelegatedResult {
  readonly delegationId: string;
  readonly status: 'completed' | 'blocked' | 'failed';
  readonly summary: string;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly changedRevision?: string;
  readonly blockers: readonly string[];
}

export function validateContextCapsule(capsule: ContextCapsule): ContextCapsule {
  if (capsule === null || typeof capsule !== 'object' || Array.isArray(capsule)) {
    throw new ContextBrokerValidationError('capsule must be an object');
  }
  requireId('capsuleId', capsule.capsuleId);
  if (capsule.schemaVersion !== 1) throw new ContextBrokerValidationError('capsule schemaVersion must be 1');
  requireId('projectId', capsule.projectId);
  requireId('workspaceId', capsule.workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
  if (capsule.goalId !== undefined) requireId('goalId', capsule.goalId);
  if (!Number.isSafeInteger(capsule.executionGeneration) || capsule.executionGeneration < 0) {
    throw new ContextBrokerValidationError('executionGeneration must be a non-negative safe integer');
  }
  if (capsule.audience !== 'primary' && capsule.audience !== 'delegated') {
    throw new ContextBrokerValidationError(`unsupported capsule audience: ${String(capsule.audience)}`);
  }
  if (!Number.isSafeInteger(capsule.delegationDepth) || capsule.delegationDepth < 0) {
    throw new ContextBrokerValidationError('delegationDepth must be a non-negative safe integer');
  }
  if (capsule.delegationDepth > MAX_DELEGATION_DEPTH) {
    throw new ContextBrokerValidationError(`delegation depth exceeds ${MAX_DELEGATION_DEPTH}`);
  }
  if (capsule.audience === 'primary') {
    if (capsule.delegationDepth !== 0) {
      throw new ContextBrokerValidationError('primary capsule delegationDepth must be 0');
    }
    if (capsule.delegationId !== undefined) {
      throw new ContextBrokerValidationError('primary capsule must not carry delegationId');
    }
    if (capsule.parentCapsuleId !== undefined) {
      throw new ContextBrokerValidationError('primary capsule must not carry parentCapsuleId');
    }
  } else {
    if (capsule.delegationDepth < 1) {
      throw new ContextBrokerValidationError('delegated capsule delegationDepth must be at least 1');
    }
    if (capsule.delegationId === undefined) {
      throw new ContextBrokerValidationError('delegated capsule must carry delegationId');
    }
    requireId('delegationId', capsule.delegationId);
    if (capsule.parentCapsuleId === undefined) {
      throw new ContextBrokerValidationError('delegated capsule must carry parentCapsuleId');
    }
    requireId('parentCapsuleId', capsule.parentCapsuleId);
  }
  requireBoundedText('objective', capsule.objective);
  const constraints = requireList('constraints', capsule.constraints);
  for (const constraint of constraints) {
    if (typeof constraint !== 'string' || constraint.trim().length === 0) {
      throw new ContextBrokerValidationError('constraints entries must be non-empty strings');
    }
    if (constraint.length > MAX_CONTEXT_BROKER_TEXT_LENGTH) {
      throw new ContextBrokerValidationError(`constraints entries must be at most ${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
    }
  }
  const authorityActions = requireList('authorityActions', capsule.authorityActions);
  for (const action of authorityActions) {
    if (!CONTEXT_AUTHORITY_ACTIONS.has(action)) {
      throw new ContextBrokerValidationError(`unsupported authority action: ${String(action)}`);
    }
  }
  if (!Number.isSafeInteger(capsule.tokenBudget) || capsule.tokenBudget <= 0) {
    throw new ContextBrokerValidationError('tokenBudget must be a positive safe integer');
  }
  const evidenceRefs = requireList('evidenceRefs', capsule.evidenceRefs);
  const seen = new Set<string>();
  for (const ref of evidenceRefs) {
    validateEvidenceRef(ref);
    const refId = ref.refId.trim();
    if (seen.has(refId)) throw new ContextBrokerValidationError(`duplicate evidence ref: ${refId}`);
    seen.add(refId);
    if (ref.workspaceId !== capsule.workspaceId) {
      throw new ContextBrokerValidationError(`evidence ${ref.refId} belongs to another workspace`);
    }
    if (capsule.audience === 'delegated' && ref.restricted === true) {
      throw new ContextBrokerValidationError(`restricted evidence ${ref.refId} must not enter a delegated capsule by default`);
    }
  }
  return capsule;
}

/**
 * Validates one delegated execution result before merge-back: non-blank
 * delegation/summary/changedRevision, known status vocabulary, string
 * blockers, and evidence refs with the same shape/kind/duplicate rules as
 * capsules. Keeps direct domain callers at parity with the MCP/CLI schemas.
 */
export function validateDelegatedResult(result: DelegatedResult): DelegatedResult {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new ContextBrokerValidationError('delegated result must be an object');
  }
  requireId('delegationId', result.delegationId);
  if (!CONTEXT_DELEGATED_RESULT_STATUSES.has(result.status)) {
    throw new ContextBrokerValidationError(`unsupported delegated result status: ${String(result.status)}`);
  }
  requireBoundedText('delegated result summary', result.summary);
  if (result.changedRevision !== undefined) requireId('changedRevision', result.changedRevision);
  const blockers = requireList('delegated result blockers', result.blockers);
  for (const blocker of blockers) {
    if (typeof blocker !== 'string' || blocker.trim().length === 0) {
      throw new ContextBrokerValidationError('delegated result blockers must be non-empty strings');
    }
    if (blocker.length > MAX_CONTEXT_BROKER_TEXT_LENGTH) {
      throw new ContextBrokerValidationError(`delegated result blockers must be at most ${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
    }
  }
  const evidenceRefs = requireList('delegated result evidenceRefs', result.evidenceRefs);
  const seen = new Set<string>();
  for (const ref of evidenceRefs) {
    validateEvidenceRef(ref);
    const refId = ref.refId.trim();
    if (seen.has(refId)) {
      throw new ContextBrokerValidationError(`duplicate delegated result evidence ref: ${refId}`);
    }
    seen.add(refId);
  }
  return result;
}

export function validateEvidenceRef(ref: EvidenceRef): void {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new ContextBrokerValidationError('evidence ref must be an object');
  }
  requireId('evidence refId', ref.refId);
  if (!EVIDENCE_REF_KINDS.has(ref.kind)) {
    throw new ContextBrokerValidationError(`unsupported evidence kind: ${String(ref.kind)}`);
  }
  requireId('evidence workspaceId', ref.workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
  requireId('evidence sourceFingerprint', ref.sourceFingerprint);
  if (ref.restricted !== undefined && typeof ref.restricted !== 'boolean') {
    throw new ContextBrokerValidationError('evidence restricted must be a boolean');
  }
}

/**
 * Validates the caller-supplied shape of a child derivation request before any
 * store is loaded, while parent-relative narrowing checks stay in
 * `deriveChildCapsule`.
 */
export function validateDeriveChildCapsuleInput(input: DeriveChildCapsuleInput): DeriveChildCapsuleInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContextBrokerValidationError('delegation input must be an object');
  }
  requireId('capsuleId', input.capsuleId);
  requireId('delegationId', input.delegationId);
  requireBoundedText('objective', input.objective);
  const authorityActions = requireList('authorityActions', input.authorityActions);
  for (const action of authorityActions) {
    if (typeof action !== 'string' || !CONTEXT_AUTHORITY_ACTIONS.has(action)) {
      throw new ContextBrokerValidationError(`unsupported authority action: ${String(action)}`);
    }
  }
  const evidenceRefIds = requireList('evidenceRefIds', input.evidenceRefIds);
  const seenEvidenceRefIds = new Set<string>();
  for (const refId of evidenceRefIds) {
    if (typeof refId !== 'string' || refId.trim().length === 0) {
      throw new ContextBrokerValidationError('evidenceRefIds entries must be non-empty strings');
    }
    if (refId.length > MAX_CONTEXT_BROKER_ID_LENGTH) {
      throw new ContextBrokerValidationError(`evidenceRefIds entries must be at most ${MAX_CONTEXT_BROKER_ID_LENGTH} characters`);
    }
    const normalized = refId.trim();
    if (seenEvidenceRefIds.has(normalized)) {
      throw new ContextBrokerValidationError(`duplicate evidence ref: ${normalized}`);
    }
    seenEvidenceRefIds.add(normalized);
  }
  if (!Number.isSafeInteger(input.tokenBudget) || input.tokenBudget <= 0) {
    throw new ContextBrokerValidationError('child tokenBudget must be a positive safe integer');
  }
  return input;
}

/**
 * Derives a delegated child capsule from its parent. Throws on any
 * broadening: authority actions outside the parent's, evidence refs not in
 * the parent (or restricted), a budget above the parent's, or depth beyond
 * `MAX_DELEGATION_DEPTH`. Project/workspace/goal/generation are inherited
 * unchanged — there is intentionally no input to redirect them.
 */
export function deriveChildCapsule(parent: ContextCapsule, input: DeriveChildCapsuleInput): ContextCapsule {
  validateContextCapsule(parent);
  validateDeriveChildCapsuleInput(input);
  if (parent.delegationDepth + 1 > MAX_DELEGATION_DEPTH) {
    throw new ContextBrokerValidationError(`delegation depth exceeds ${MAX_DELEGATION_DEPTH}`);
  }
  for (const action of input.authorityActions) {
    if (!parent.authorityActions.includes(action)) {
      throw new ContextBrokerValidationError(`child authority broadens parent: ${action} not granted to parent`);
    }
  }
  if (input.tokenBudget > parent.tokenBudget) {
    throw new ContextBrokerValidationError('child tokenBudget must be positive and <= parent tokenBudget');
  }
  const byId = new Map(parent.evidenceRefs.map((ref) => [ref.refId.trim(), ref]));
  const evidenceRefs = input.evidenceRefIds.map((refId) => {
    const normalized = refId.trim();
    const ref = byId.get(normalized);
    if (ref === undefined) throw new ContextBrokerValidationError(`evidence ${refId} is not in the parent capsule`);
    if (ref.restricted === true) throw new ContextBrokerValidationError(`restricted evidence ${refId} requires explicit policy`);
    return ref;
  });
  return validateContextCapsule({
    capsuleId: input.capsuleId,
    schemaVersion: 1,
    audience: 'delegated',
    projectId: parent.projectId,
    workspaceId: parent.workspaceId,
    ...(parent.goalId !== undefined ? { goalId: parent.goalId } : {}),
    executionGeneration: parent.executionGeneration,
    delegationId: input.delegationId,
    parentCapsuleId: parent.capsuleId,
    delegationDepth: parent.delegationDepth + 1,
    objective: input.objective,
    constraints: [...parent.constraints],
    authorityActions: [...input.authorityActions],
    evidenceRefs,
    tokenBudget: input.tokenBudget,
  });
}

/** Keeps only refs whose source fingerprint still matches the current source; stale/unknown refs are dropped. */
export function freshEvidenceRefs(
  capsule: ContextCapsule,
  currentFingerprintByRefId: ReadonlyMap<string, string>,
): readonly EvidenceRef[] {
  validateContextCapsule(capsule);
  validateCurrentFingerprintMap(currentFingerprintByRefId);
  const fingerprintsByNormalizedRefId = new Map<string, string>();
  for (const [refId, fingerprint] of currentFingerprintByRefId) {
    fingerprintsByNormalizedRefId.set(refId.trim(), fingerprint);
  }
  return capsule.evidenceRefs.filter(
    (ref) => fingerprintsByNormalizedRefId.get(ref.refId.trim()) === ref.sourceFingerprint,
  );
}

/**
 * Validates a current-fingerprint map and optional execution generation before
 * a broker lookup, so malformed freshness inputs refuse without touching
 * persistence.
 */
export function validateCurrentFingerprintMap(
  currentFingerprintByRefId: ReadonlyMap<string, string>,
  currentExecutionGeneration?: number,
): void {
  if (
    currentFingerprintByRefId === null
    || typeof currentFingerprintByRefId !== 'object'
    || Array.isArray(currentFingerprintByRefId)
    || typeof (currentFingerprintByRefId as { get?: unknown; keys?: unknown }).get !== 'function'
    || typeof (currentFingerprintByRefId as { get?: unknown; keys?: unknown }).keys !== 'function'
    || typeof (currentFingerprintByRefId as unknown as Record<PropertyKey, unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw new ContextBrokerValidationError('currentFingerprintByRefId must be a map');
  }
  const seen = new Set<string>();
  let entryCount = 0;
  for (const [refId, fingerprint] of currentFingerprintByRefId) {
    entryCount += 1;
    if (entryCount > MAX_CONTEXT_BROKER_LIST_ITEMS) {
      throw new ContextBrokerValidationError(`currentFingerprintByRefId must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
    }
    requireId('current fingerprint refId', refId);
    const normalized = refId.trim();
    if (seen.has(normalized)) {
      throw new ContextBrokerValidationError(`duplicate current fingerprint refId: ${normalized}`);
    }
    seen.add(normalized);
    requireId('current fingerprint sourceFingerprint', fingerprint);
  }
  if (
    currentExecutionGeneration !== undefined
    && (!Number.isSafeInteger(currentExecutionGeneration) || currentExecutionGeneration < 0)
  ) {
    throw new ContextBrokerValidationError('currentExecutionGeneration must be a non-negative safe integer');
  }
}

/**
 * Verifies a delegated capsule actually narrows the parent it names: exact
 * parent link, next depth, inherited identity/generation, authority/evidence
 * subsets, and a budget no larger than the parent's. Rejects forged lineage
 * passed directly to merge-back or restored from a tampered snapshot.
 */
export function validateDelegatedLineage(parent: ContextCapsule, child: ContextCapsule): void {
  validateContextCapsule(parent);
  validateContextCapsule(child);
  if (child.audience !== 'delegated') {
    throw new ContextBrokerValidationError('child capsule must be delegated');
  }
  if (child.parentCapsuleId?.trim() !== parent.capsuleId.trim()) {
    throw new ContextBrokerValidationError('child capsule does not derive from this parent capsule');
  }
  if (child.delegationDepth !== parent.delegationDepth + 1) {
    throw new ContextBrokerValidationError('child delegationDepth must be parent delegationDepth + 1');
  }
  if (child.projectId !== parent.projectId || child.workspaceId !== parent.workspaceId) {
    throw new ContextBrokerValidationError('child capsule must inherit parent project and workspace');
  }
  if (child.goalId !== parent.goalId || child.executionGeneration !== parent.executionGeneration) {
    throw new ContextBrokerValidationError('child capsule must inherit parent goal and executionGeneration');
  }
  if (
    child.constraints.length !== parent.constraints.length
    || child.constraints.some((constraint, index) => constraint !== parent.constraints[index])
  ) {
    throw new ContextBrokerValidationError('child capsule must inherit parent constraints unchanged');
  }
  for (const action of child.authorityActions) {
    if (!parent.authorityActions.includes(action)) {
      throw new ContextBrokerValidationError(`child authority broadens parent: ${action} not granted to parent`);
    }
  }
  if (child.tokenBudget > parent.tokenBudget) {
    throw new ContextBrokerValidationError('child tokenBudget must be <= parent tokenBudget');
  }
  const parentById = new Map(parent.evidenceRefs.map((ref) => [ref.refId.trim(), ref]));
  for (const ref of child.evidenceRefs) {
    const parentRef = parentById.get(ref.refId.trim());
    if (parentRef === undefined || !sameEvidenceRef(parentRef, ref)) {
      throw new ContextBrokerValidationError(`child evidence ${ref.refId} does not match the parent capsule`);
    }
  }
}

/**
 * Merges a child's bounded structured result into the parent's evidence set
 * (deduped by refId, parent order preserved, new refs appended in result
 * order). Rejects results addressed to a different delegation, a child capsule
 * whose evidence is not an exact subset of the parent, or result refs that
 * mutate a ref the child already held. A ref not in the child capsule is
 * admitted only as verified child-produced evidence: it must belong to the
 * parent workspace, must not be restricted, and must not conflict with an
 * existing parent ref of the same id.
 */
export function mergeDelegatedResult(
  parent: ContextCapsule,
  child: ContextCapsule,
  result: DelegatedResult,
): readonly EvidenceRef[] {
  validateDelegatedResult(result);
  validateDelegatedLineage(parent, child);
  if (result.delegationId.trim() !== child.delegationId?.trim()) {
    throw new ContextBrokerValidationError('delegated result delegationId does not match the child capsule');
  }
  const childById = new Map(child.evidenceRefs.map((ref) => [ref.refId.trim(), ref]));
  const merged = [...parent.evidenceRefs];
  const seen = new Map(merged.map((ref) => [ref.refId.trim(), ref]));
  for (const ref of result.evidenceRefs) {
    const normalizedRefId = ref.refId.trim();
    const childRef = childById.get(normalizedRefId);
    if (childRef !== undefined) {
      if (!sameEvidenceRef(childRef, ref)) {
        throw new ContextBrokerValidationError(`result evidence ${ref.refId} does not match the child capsule`);
      }
    } else {
      requireId('result evidence refId', ref.refId);
      requireId('result evidence workspaceId', ref.workspaceId);
      requireId('result evidence sourceFingerprint', ref.sourceFingerprint);
      if (ref.workspaceId !== parent.workspaceId) {
        throw new ContextBrokerValidationError(`result evidence ${ref.refId} belongs to another workspace`);
      }
      if (ref.restricted === true) {
        throw new ContextBrokerValidationError(`restricted evidence ${ref.refId} must not be merged from a delegated result`);
      }
    }
    const existing = seen.get(normalizedRefId);
    if (existing !== undefined) {
      if (!sameEvidenceRef(existing, ref)) {
        throw new ContextBrokerValidationError(`result evidence ${ref.refId} conflicts with existing parent evidence`);
      }
      continue;
    }
    if (merged.length >= MAX_CONTEXT_BROKER_LIST_ITEMS) {
      throw new ContextBrokerValidationError(`merged evidence refs must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
    }
    merged.push(ref);
    seen.set(normalizedRefId, ref);
  }
  return merged;
}

function requireId(name: string, value: string, maxLength = MAX_CONTEXT_BROKER_ID_LENGTH): void {
  if (typeof value !== 'string') throw new ContextBrokerValidationError(`${name} must be a string`);
  if (value.trim().length === 0) throw new ContextBrokerValidationError(`${name} must be non-empty`);
  if (value.length > maxLength) {
    throw new ContextBrokerValidationError(`${name} must be at most ${maxLength} characters`);
  }
}

function requireBoundedText(name: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ContextBrokerValidationError(`${name} must be non-empty`);
  }
  if (value.length > MAX_CONTEXT_BROKER_TEXT_LENGTH) {
    throw new ContextBrokerValidationError(`${name} must be at most ${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
  }
}

function requireList<T>(name: string, value: readonly T[]): readonly T[] {
  if (!Array.isArray(value)) throw new ContextBrokerValidationError(`${name} must be an array`);
  if (value.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
    throw new ContextBrokerValidationError(`${name} must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
  }
  return value;
}

export function sameEvidenceRef(a: EvidenceRef, b: EvidenceRef): boolean {
  return a.refId.trim() === b.refId.trim()
    && a.kind === b.kind
    && a.workspaceId === b.workspaceId
    && a.sourceFingerprint === b.sourceFingerprint
    && a.restricted === b.restricted;
}
