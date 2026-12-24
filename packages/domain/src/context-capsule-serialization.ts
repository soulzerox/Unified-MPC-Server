import {
  CONTEXT_AUTHORITY_ACTIONS,
  ContextBrokerValidationError,
  EVIDENCE_REF_KINDS,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  validateContextCapsule,
  validateDelegatedLineage,
  type ContextAudience,
  type ContextAuthorityAction,
  type ContextCapsule,
  type EvidenceRef,
  type EvidenceRefKind,
} from './context-capsule.js';
import {
  ContextBroker,
  ContextCapsuleStore,
  ContextLeaseRegistry,
  DEFAULT_MAX_CONTEXT_CAPSULES,
  DEFAULT_MAX_CONTEXT_LEASES,
  validateContextLease,
  type ContextCapsuleStoreOptions,
  type ContextLease,
  type ContextLeaseRegistryOptions,
} from './context-capsule-store.js';

/**
 * Context capsule and lease serialization (#143 restart rebuild): canonical
 * JSON records for a lifecycle store and a lease registry — each serializes
 * to one sorted, versioned envelope and parses back through the same
 * `put()` / `acquire()` validation and capacity ceiling, so a rebuilt object
 * carries exactly the invariants the live one enforced. A combined broker
 * snapshot packs both envelopes into one record for atomic restart rebuild;
 * text only, durable persistence (file/object store writes) stays broker
 * wiring, never faked here.
 *
 * Strict at both boundaries:
 * - serialize validates first (shared capsule validator plus the enum /
 *   safe-integer checks the validator's TS-typed surface assumes), so
 *   emitted text always parses back byte-identically.
 * - parse refuses drift instead of coercing it: malformed JSON,
 *   unknown keys at capsule/ref/envelope level, wrong schema versions,
 *   non-array list fields, non-string list entries, unknown
 *   audience/action/ref-kind values, non-boolean `restricted`,
 *   non-safe-integer numbers, duplicate capsule ids, and any capsule
 *   the shared validator rejects (cross-workspace refs, restricted
 *   evidence in a delegated capsule, duplicate ref ids).
 *
 * ponytail: durable runtime wiring of these records (shared evidence
 * store, host save/load hooks) is the broker wiring phase — add it
 * behind this record contract, never fake durability with this text.
 */

const AUDIENCES: ReadonlySet<string> = new Set(['primary', 'delegated']);
const CAPSULE_KEYS: ReadonlySet<string> = new Set([
  'capsuleId', 'schemaVersion', 'audience', 'projectId', 'workspaceId', 'goalId',
  'executionGeneration', 'delegationId', 'parentCapsuleId', 'delegationDepth',
  'objective', 'constraints', 'authorityActions', 'evidenceRefs', 'tokenBudget',
]);
const REF_KEYS: ReadonlySet<string> = new Set(['refId', 'kind', 'workspaceId', 'sourceFingerprint', 'restricted']);
const LEASE_KEYS: ReadonlySet<string> = new Set([
  'leaseId', 'ownerId', 'workspaceId', 'acquiredAtMs', 'expiresAtMs', 'capsuleIds', 'evidenceRefIds',
]);

export function serializeContextCapsule(capsule: ContextCapsule): string {
  const valid = parseCapsuleRecord(toRecord(validateContextCapsule(capsule)));
  return JSON.stringify(valid);
}

export function parseContextCapsule(text: string): ContextCapsule {
  return parseCapsuleRecord(parseJson(text));
}

export function serializeContextCapsuleStore(store: ContextCapsuleStore): string {
  requireCapsuleStore(store, 'store');
  assertStoredLineage(store);
  const capsules = store.list().map((capsule) => parseCapsuleRecord(toRecord(capsule)));
  return JSON.stringify({ schemaVersion: 1, capsules });
}

export function parseContextCapsuleStore(
  text: string,
  options: ContextCapsuleStoreOptions = {},
): ContextCapsuleStore {
  const envelope = parseJson(text);
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('capsule store envelope must be an object');
  }
  const record = envelope as Record<string, unknown>;
  requireExactKeys(record, new Set(['schemaVersion', 'capsules']), 'capsule store envelope');
  if (record['schemaVersion'] !== 1) throw new TypeError('capsule store schemaVersion must be 1');
  const records = record['capsules'];
  if (!Array.isArray(records)) throw new TypeError('capsule store capsules must be an array');
  return rebuildCapsuleStore(records, options);
}

function rebuildCapsuleStore(
  records: readonly unknown[],
  options: ContextCapsuleStoreOptions,
): ContextCapsuleStore {
  const store = new ContextCapsuleStore(options);
  if (records.length > storeCapacity(options)) {
    throw new RangeError('capsule store record count exceeds the rebuilt store capacity');
  }
  const seen = new Set<string>();
  for (const record of records) {
    const capsule = parseCapsuleRecord(record);
    const capsuleId = capsule.capsuleId.trim();
    if (seen.has(capsuleId)) throw new TypeError(`duplicate capsule in serialization: ${capsuleId}`);
    seen.add(capsuleId);
    store.put(capsule);
  }
  assertStoredLineage(store);
  return store;
}

/**
 * A restored/serialized store may omit an ancestor (reclaim or an external
 * root boundary), but whenever both a delegated capsule and its named parent
 * are present the child must still be a valid narrowing derivation.
 */
function assertStoredLineage(store: ContextCapsuleStore): void {
  for (const capsule of store.list()) {
    if (capsule.audience !== 'delegated' || capsule.parentCapsuleId === undefined) continue;
    const parent = store.get(capsule.parentCapsuleId);
    if (parent === undefined) continue;
    validateDelegatedLineage(parent, capsule);
  }
}

function storeCapacity(options: ContextCapsuleStoreOptions): number {
  // The constructor itself re-validates the range; this only bounds
  // the pre-put count check so oversized rebuilds refuse before work.
  return options.maxCapsules ?? DEFAULT_MAX_CONTEXT_CAPSULES;
}

export function serializeContextLeaseRegistry(registry: ContextLeaseRegistry): string {
  requireLeaseRegistry(registry, 'registry');
  const leases = registry.list().map((lease) => parseLeaseRecord(toLeaseRecord(lease)));
  return JSON.stringify({ schemaVersion: 1, leases });
}

export function parseContextLeaseRegistry(
  text: string,
  options: ContextLeaseRegistryOptions = {},
): ContextLeaseRegistry {
  const envelope = parseJson(text);
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('lease registry envelope must be an object');
  }
  const record = envelope as Record<string, unknown>;
  requireExactKeys(record, new Set(['schemaVersion', 'leases']), 'lease registry envelope');
  if (record['schemaVersion'] !== 1) throw new TypeError('lease registry schemaVersion must be 1');
  const records = record['leases'];
  if (!Array.isArray(records)) throw new TypeError('lease registry leases must be an array');
  return rebuildLeaseRegistry(records, options);
}

function rebuildLeaseRegistry(
  records: readonly unknown[],
  options: ContextLeaseRegistryOptions,
): ContextLeaseRegistry {
  const registry = new ContextLeaseRegistry(options);
  if (records.length > (options.maxLeases ?? DEFAULT_MAX_CONTEXT_LEASES)) {
    throw new RangeError('lease registry record count exceeds the rebuilt registry capacity');
  }
  const seen = new Set<string>();
  for (const record of records) {
    const lease = parseLeaseRecord(record);
    const leaseId = lease.leaseId.trim();
    if (seen.has(leaseId)) throw new TypeError(`duplicate lease in serialization: ${leaseId}`);
    seen.add(leaseId);
    registry.acquire(lease);
  }
  return registry;
}

export interface ContextBrokerSnapshot {
  readonly capsules: ContextCapsuleStore;
  readonly leases: ContextLeaseRegistry;
}

export interface ContextBrokerSnapshotOptions {
  readonly capsules?: ContextCapsuleStoreOptions;
  readonly leases?: ContextLeaseRegistryOptions;
}

/**
 * One atomic restart payload for both broker stores, sorted by id inside each
 * section. Parsing rebuilds both through the shared validators and capacity
 * ceilings, so a snapshot never restores a capsule or lease the live stores
 * would refuse.
 */
export function serializeContextBrokerSnapshot(snapshot: ContextBrokerSnapshot): string {
  requireContextBrokerSnapshot(snapshot);
  assertStoredLineage(snapshot.capsules);
  const capsules = snapshot.capsules.list().map((capsule) => parseCapsuleRecord(toRecord(capsule)));
  const leases = snapshot.leases.list().map((lease) => parseLeaseRecord(toLeaseRecord(lease)));
  return JSON.stringify({ schemaVersion: 1, capsules, leases });
}

export function parseContextBrokerSnapshot(
  text: string,
  options: ContextBrokerSnapshotOptions = {},
): ContextBrokerSnapshot {
  requireContextBrokerSnapshotOptions(options);
  const envelope = parseJson(text);
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('context broker snapshot envelope must be an object');
  }
  const record = envelope as Record<string, unknown>;
  requireExactKeys(record, new Set(['schemaVersion', 'capsules', 'leases']), 'context broker snapshot envelope');
  if (record['schemaVersion'] !== 1) throw new TypeError('context broker snapshot schemaVersion must be 1');
  const capsuleRecords = record['capsules'];
  if (!Array.isArray(capsuleRecords)) throw new TypeError('context broker snapshot capsules must be an array');
  const leaseRecords = record['leases'];
  if (!Array.isArray(leaseRecords)) throw new TypeError('context broker snapshot leases must be an array');
  return {
    capsules: rebuildCapsuleStore(capsuleRecords, options.capsules ?? {}),
    leases: rebuildLeaseRegistry(leaseRecords, options.leases ?? {}),
  };
}

/**
 * Rebuilds a live ContextBroker from one snapshot record. Durable persistence
 * behind this text is added in storage; runtime wiring to its callers remains
 * a later phase.
 */
export function restoreContextBroker(
  text: string,
  options: ContextBrokerSnapshotOptions = {},
): ContextBroker {
  return new ContextBroker(parseContextBrokerSnapshot(text, options));
}

/**
 * Serializes only the capsules and leases owned by one workspace, so durable
 * per-workspace persistence cannot leak another workspace's broker state.
 */
export function serializeContextBrokerWorkspaceSnapshot(
  snapshot: ContextBrokerSnapshot,
  workspaceId: string,
): string {
  requireContextBrokerSnapshot(snapshot);
  requireWorkspaceId(workspaceId);
  assertStoredLineage(snapshot.capsules);
  const workspaceCapsules = snapshot.capsules.list()
    .filter((capsule) => capsule.workspaceId === workspaceId);
  const capsules = new ContextCapsuleStore({
    maxCapsules: Math.max(DEFAULT_MAX_CONTEXT_CAPSULES, workspaceCapsules.length),
  });
  for (const capsule of workspaceCapsules) capsules.put(capsule);
  const workspaceLeases = snapshot.leases.list()
    .filter((lease) => lease.workspaceId === workspaceId);
  const leases = new ContextLeaseRegistry({
    maxLeases: Math.max(DEFAULT_MAX_CONTEXT_LEASES, workspaceLeases.length),
  });
  for (const lease of workspaceLeases) leases.acquire(lease);
  return serializeContextBrokerSnapshot({ capsules, leases });
}

/**
 * Parses one persisted workspace snapshot and refuses foreign capsules or
 * leases, so a tampered or mis-keyed row cannot restore cross-workspace state.
 */
export function parseContextBrokerWorkspaceSnapshot(
  text: string,
  workspaceId: string,
  options: ContextBrokerSnapshotOptions = {},
): ContextBrokerSnapshot {
  requireWorkspaceId(workspaceId);
  const snapshot = parseContextBrokerSnapshot(text, options);
  for (const capsule of snapshot.capsules.list()) {
    if (capsule.workspaceId !== workspaceId) {
      throw new TypeError(`context broker snapshot capsule ${capsule.capsuleId} belongs to another workspace`);
    }
  }
  for (const lease of snapshot.leases.list()) {
    if (lease.workspaceId !== workspaceId) {
      throw new TypeError(`context broker snapshot lease ${lease.leaseId} belongs to another workspace`);
    }
  }
  return snapshot;
}

export function restoreContextBrokerWorkspaceSnapshot(
  text: string,
  workspaceId: string,
  options: ContextBrokerSnapshotOptions = {},
): ContextBroker {
  return new ContextBroker(parseContextBrokerWorkspaceSnapshot(text, workspaceId, options));
}

function requireCapsuleStore(value: unknown, name: string): asserts value is ContextCapsuleStore {
  if (!(value instanceof ContextCapsuleStore)) {
    throw new ContextBrokerValidationError(`${name} must be a ContextCapsuleStore`);
  }
}

function requireLeaseRegistry(value: unknown, name: string): asserts value is ContextLeaseRegistry {
  if (!(value instanceof ContextLeaseRegistry)) {
    throw new ContextBrokerValidationError(`${name} must be a ContextLeaseRegistry`);
  }
}

function requireContextBrokerSnapshot(value: unknown): asserts value is ContextBrokerSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContextBrokerValidationError('context broker snapshot must be an object');
  }
  const record = value as Record<string, unknown>;
  requireCapsuleStore(record['capsules'], 'context broker snapshot capsules');
  requireLeaseRegistry(record['leases'], 'context broker snapshot leases');
}

function requireContextBrokerSnapshotOptions(
  options: unknown,
): asserts options is ContextBrokerSnapshotOptions {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ContextBrokerValidationError('context broker snapshot options must be an object');
  }
  const record = options as Record<string, unknown>;
  if (record['capsules'] !== undefined) {
    new ContextCapsuleStore(record['capsules'] as ContextCapsuleStoreOptions);
  }
  if (record['leases'] !== undefined) {
    new ContextLeaseRegistry(record['leases'] as ContextLeaseRegistryOptions);
  }
}

function parseJson(text: string): unknown {
  if (typeof text !== 'string') throw new TypeError('serialized context text must be a string');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TypeError('serialized context text is not valid JSON');
  }
}

function parseCapsuleRecord(value: unknown): ContextCapsule {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('capsule record must be an object');
  }
  const record = value as Record<string, unknown>;
  requireExactKeys(record, CAPSULE_KEYS, 'capsule');
  if (record['schemaVersion'] !== 1) throw new TypeError('capsule schemaVersion must be 1');
  const audience = requireStringEnum('audience', record['audience'], AUDIENCES) as ContextAudience;
  if (!Array.isArray(record['constraints'])) throw new TypeError('constraints must be an array');
  const constraints = record['constraints'].map((entry) => requireString('constraints entry', entry));
  if (!Array.isArray(record['authorityActions'])) throw new TypeError('authorityActions must be an array');
  const authorityActions = record['authorityActions'].map(
    (entry) => requireStringEnum('authorityActions entry', entry, CONTEXT_AUTHORITY_ACTIONS) as ContextAuthorityAction,
  );
  if (!Array.isArray(record['evidenceRefs'])) throw new TypeError('evidenceRefs must be an array');
  const evidenceRefs = record['evidenceRefs'].map(parseRefRecord);
  const capsule: ContextCapsule = {
    capsuleId: requireString('capsuleId', record['capsuleId']),
    schemaVersion: 1,
    audience,
    projectId: requireString('projectId', record['projectId']),
    workspaceId: requireString('workspaceId', record['workspaceId']),
    ...(record['goalId'] !== undefined ? { goalId: requireString('goalId', record['goalId']) } : {}),
    executionGeneration: requireSafeInteger('executionGeneration', record['executionGeneration']),
    ...(record['delegationId'] !== undefined ? { delegationId: requireIdString('delegationId', record['delegationId']) } : {}),
    ...(record['parentCapsuleId'] !== undefined ? { parentCapsuleId: requireIdString('parentCapsuleId', record['parentCapsuleId']) } : {}),
    delegationDepth: requireSafeInteger('delegationDepth', record['delegationDepth']),
    objective: requireString('objective', record['objective']),
    constraints,
    authorityActions,
    evidenceRefs,
    tokenBudget: requireSafeInteger('tokenBudget', record['tokenBudget']),
  };
  return validateContextCapsule(capsule);
}

function parseRefRecord(value: unknown): EvidenceRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('evidence ref record must be an object');
  }
  const record = value as Record<string, unknown>;
  requireExactKeys(record, REF_KEYS, 'evidence ref');
  return {
    refId: requireString('evidence refId', record['refId']),
    kind: requireStringEnum('evidence kind', record['kind'], EVIDENCE_REF_KINDS) as EvidenceRefKind,
    workspaceId: requireString('evidence workspaceId', record['workspaceId']),
    sourceFingerprint: requireString('evidence sourceFingerprint', record['sourceFingerprint']),
    ...(record['restricted'] !== undefined
      ? { restricted: requireBoolean('evidence restricted', record['restricted']) }
      : {}),
  };
}

function parseLeaseRecord(value: unknown): ContextLease {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('lease record must be an object');
  }
  const record = value as Record<string, unknown>;
  requireExactKeys(record, LEASE_KEYS, 'lease');
  return validateContextLease({
    leaseId: requireIdString('leaseId', record['leaseId']),
    ownerId: requireIdString('ownerId', record['ownerId']),
    workspaceId: requireIdString('workspaceId', record['workspaceId']),
    acquiredAtMs: requireSafeInteger('acquiredAtMs', record['acquiredAtMs']),
    ...(record['expiresAtMs'] !== undefined
      ? { expiresAtMs: requireSafeInteger('expiresAtMs', record['expiresAtMs']) }
      : {}),
    capsuleIds: requireStringArray('capsuleIds', record['capsuleIds']),
    evidenceRefIds: requireStringArray('evidenceRefIds', record['evidenceRefIds']),
  });
}

function toLeaseRecord(lease: ContextLease): Record<string, unknown> {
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

/** Canonical fixed-key-order record, mirroring the store's copy order. */
function toRecord(capsule: ContextCapsule): Record<string, unknown> {
  // validateContextCapsule rejects non-array list fields; keep the guard
  // here so a future caller cannot spread a runtime string per-character.
  if (!Array.isArray(capsule.constraints)) throw new TypeError('constraints must be an array');
  if (!Array.isArray(capsule.authorityActions)) throw new TypeError('authorityActions must be an array');
  if (!Array.isArray(capsule.evidenceRefs)) throw new TypeError('evidenceRefs must be an array');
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
    evidenceRefs: capsule.evidenceRefs.map((ref) => ({
      refId: ref.refId,
      kind: ref.kind,
      workspaceId: ref.workspaceId,
      sourceFingerprint: ref.sourceFingerprint,
      ...(ref.restricted !== undefined ? { restricted: ref.restricted } : {}),
    })),
    tokenBudget: capsule.tokenBudget,
  };
}

function requireExactKeys(value: object, allowed: ReadonlySet<string>, name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${name} has unknown key: ${key}`);
  }
}

function requireIdString(name: string, value: unknown): string {
  const text = requireString(name, value);
  if (text.trim().length === 0) throw new TypeError(`${name} must be non-empty`);
  return text;
}

function requireWorkspaceId(value: string): void {
  if (typeof value !== 'string') throw new ContextBrokerValidationError('workspaceId must be a string');
  if (value.trim().length === 0) throw new ContextBrokerValidationError('workspaceId must be non-empty');
  if (value.length > MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH) {
    throw new ContextBrokerValidationError(`workspaceId must be at most ${MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH} characters`);
  }
}

function requireString(name: string, value: unknown): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  return value;
}

function requireStringEnum(name: string, value: unknown, allowed: ReadonlySet<string>): string {
  const text = requireString(name, value);
  if (!allowed.has(text)) throw new TypeError(`${name} has unknown value: ${text}`);
  return text;
}

function requireBoolean(name: string, value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  return value;
}

function requireSafeInteger(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
  return value;
}

function requireStringArray(name: string, value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  return value.map((entry) => requireString(`${name} entry`, entry));
}
