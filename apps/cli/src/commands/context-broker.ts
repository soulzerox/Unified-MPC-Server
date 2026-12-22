import {
  appError,
  err,
  ok,
  parseContextCapsule,
  serializeContextCapsule,
  type ContextBrokerReclaimResult,
  type ContextCapsule,
  type ContextLease,
  type Result,
} from '@unified-mpc/domain';
import { parseCanonicalWorkspaceId } from '@unified-mpc/thai-rag';

export interface ContextBrokerSnapshotCommand {
  readonly kind: 'context-broker-snapshot';
  /** Print the persisted envelope instead of the operator lines. */
  readonly json: boolean;
  /** Canonical workspace UUID whose snapshot is read. */
  readonly workspaceId: string;
}

export interface ContextBrokerPutCapsuleCommand {
  readonly kind: 'context-broker-put-capsule';
  /** Print the stored canonical capsule instead of the operator line. */
  readonly json: boolean;
  /** Canonical workspace UUID the capsule is stored under. */
  readonly workspaceId: string;
  /** Path to one strict root primary capsule JSON record. */
  readonly filePath: string;
}

export interface ContextBrokerReclaimCommand {
  readonly kind: 'context-broker-reclaim';
  /** Print the full reclaim result instead of the operator lines. */
  readonly json: boolean;
  /** Canonical workspace UUID whose broker is reclaimed. */
  readonly workspaceId: string;
  /** Candidate capsule ids to reclaim when not lease-pinned. */
  readonly capsuleIds: readonly string[];
  /** Candidate evidence ref ids to report when not lease-pinned. */
  readonly evidenceRefIds: readonly string[];
}

export type ContextBrokerCommand =
  | ContextBrokerSnapshotCommand
  | ContextBrokerPutCapsuleCommand
  | ContextBrokerReclaimCommand;

/**
 * What one workspace's persisted broker holds. `null` persistence means the
 * workspace never stored a snapshot, which is reported as an empty broker
 * rather than a failure.
 */
export interface ContextBrokerSnapshotView {
  readonly capsules: readonly ContextCapsule[];
  readonly leases: readonly ContextLease[];
}

export const EMPTY_CONTEXT_BROKER_SNAPSHOT: ContextBrokerSnapshotView = { capsules: [], leases: [] };

const CONTEXT_BROKER_USAGE = 'Usage: unified-mpc context-broker snapshot|put-capsule|reclaim --workspace <id> [--json]';
const CONTEXT_BROKER_SNAPSHOT_USAGE = 'Usage: unified-mpc context-broker snapshot --workspace <id> [--json]';
const CONTEXT_BROKER_PUT_CAPSULE_USAGE = 'Usage: unified-mpc context-broker put-capsule --workspace <id> --file <path> [--json]';
const CONTEXT_BROKER_RECLAIM_USAGE = 'Usage: unified-mpc context-broker reclaim --workspace <id> [--capsule <id>]... [--evidence-ref <id>]... [--json]';
const MAX_CONTEXT_BROKER_RECLAIM_IDS = 256;

export function parseContextBrokerArgs(args: readonly string[]): Result<ContextBrokerCommand> {
  if (args[0] === 'snapshot') return parseContextBrokerSnapshotArgs(args);
  if (args[0] === 'put-capsule') return parseContextBrokerPutCapsuleArgs(args);
  if (args[0] === 'reclaim') return parseContextBrokerReclaimArgs(args);
  return err(appError('INVALID_INPUT', CONTEXT_BROKER_USAGE));
}

export function parseContextBrokerSnapshotArgs(args: readonly string[]): Result<ContextBrokerSnapshotCommand> {
  if (args[0] !== 'snapshot') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
      const parsed = parseCanonicalWorkspaceId(value);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
  }
  if (workspaceId === undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SNAPSHOT_USAGE));
  return ok({ kind: 'context-broker-snapshot', json, workspaceId });
}

export function parseContextBrokerPutCapsuleArgs(args: readonly string[]): Result<ContextBrokerPutCapsuleCommand> {
  if (args[0] !== 'put-capsule') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let filePath: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
      const parsed = parseCanonicalWorkspaceId(value);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--file') {
      if (filePath !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
      }
      filePath = value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
  }
  if (workspaceId === undefined || filePath === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_PUT_CAPSULE_USAGE));
  }
  return ok({ kind: 'context-broker-put-capsule', json, workspaceId, filePath });
}

/**
 * Parse one capsule file as a root primary capsule for the named workspace.
 * Delegated capsules carry lineage and narrowing that only `delegate` can
 * enforce, so direct ingestion refuses them instead of bypassing that path.
 */
export function parseContextBrokerPrimaryCapsule(text: string, workspaceId: string): Result<ContextCapsule> {
  try {
    const capsule = parseContextCapsule(text);
    if (capsule.workspaceId !== workspaceId) {
      return err(appError('INVALID_INPUT', `capsule ${capsule.capsuleId} belongs to another workspace`));
    }
    if (
      capsule.audience !== 'primary'
      || capsule.delegationDepth !== 0
      || capsule.delegationId !== undefined
      || capsule.parentCapsuleId !== undefined
    ) {
      return err(appError('INVALID_INPUT', 'context-broker put-capsule accepts primary root capsules only'));
    }
    return ok(capsule);
  } catch (error) {
    return err(appError('INVALID_INPUT', error instanceof Error ? error.message : String(error)));
  }
}

export function parseContextBrokerReclaimArgs(args: readonly string[]): Result<ContextBrokerReclaimCommand> {
  if (args[0] !== 'reclaim') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  const capsuleIds: string[] = [];
  const evidenceRefIds: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      const parsed = parseCanonicalWorkspaceId(value);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule' || argument === '--evidence-ref') {
      const source = argument === '--capsule' ? capsuleIds : evidenceRefIds;
      if (source.length >= MAX_CONTEXT_BROKER_RECLAIM_IDS) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      }
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      const id = value.trim();
      if (id.length === 0 || id.length > 512) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      source.push(id);
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
  }
  if (workspaceId === undefined || (capsuleIds.length === 0 && evidenceRefIds.length === 0)) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
  }
  return ok({ kind: 'context-broker-reclaim', json, workspaceId, capsuleIds, evidenceRefIds });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function renderCapsule(capsule: ContextCapsule): string {
  const parts = [
    `capsule ${capsule.capsuleId}`,
    capsule.audience,
    `objective "${oneLine(capsule.objective)}"`,
    `evidence ${capsule.evidenceRefs.length}`,
    `tokens ${capsule.tokenBudget}`,
  ];
  if (capsule.goalId !== undefined) parts.push(`goal ${capsule.goalId}`);
  if (capsule.parentCapsuleId !== undefined) parts.push(`parent ${capsule.parentCapsuleId}`);
  if (capsule.constraints.length > 0) parts.push(`constraints ${capsule.constraints.length}`);
  return parts.join(' ');
}

function renderLease(lease: ContextLease): string {
  const parts = [
    `lease ${lease.leaseId}`,
    `owner ${lease.ownerId}`,
    `acquired ${iso(lease.acquiredAtMs)}`,
    lease.expiresAtMs === undefined ? 'no-expiry' : `expires ${iso(lease.expiresAtMs)}`,
    `pins capsules=${lease.capsuleIds.length} evidence=${lease.evidenceRefIds.length}`,
  ];
  return parts.join(' ');
}

/**
 * Render one workspace's persisted Context Broker snapshot (#143).
 *
 * Read-only: it describes what durable storage holds and never mutates the
 * broker. Stored leases are printed as they are, including a lease whose
 * deadline already passed, because pruning is a separate mutation and calling
 * every stored row "active" would claim a liveness nobody checked.
 */
export function formatContextBrokerSnapshot(view: ContextBrokerSnapshotView, workspaceId: string): string {
  const lines = [
    `context broker ${workspaceId}`,
    `capsules ${view.capsules.length}`,
    ...view.capsules.map((capsule) => `  ${renderCapsule(capsule)}`),
    `leases ${view.leases.length}`,
    ...view.leases.map((lease) => `  ${renderLease(lease)}`),
  ];
  return lines.join('\n');
}

/** The persisted envelope, shaped exactly as the durable snapshot stores it. */
export function contextBrokerSnapshotJson(view: ContextBrokerSnapshotView): string {
  return JSON.stringify({ schemaVersion: 1, capsules: view.capsules, leases: view.leases }, null, 2);
}

/** A readable snapshot is the whole verdict; an empty broker is a real answer. */
export function contextBrokerSnapshotExitCode(): number {
  return 0;
}

export function formatContextBrokerPutCapsule(capsule: ContextCapsule): string {
  return `stored capsule ${capsule.capsuleId} workspace ${capsule.workspaceId} tokens ${capsule.tokenBudget}`;
}

/** The canonical stored capsule record, pretty-printed for operator inspection. */
export function contextBrokerPutCapsuleJson(capsule: ContextCapsule): string {
  return JSON.stringify(JSON.parse(serializeContextCapsule(capsule)) as unknown, null, 2);
}

/** A successful put means the capsule is durably persisted. */
export function contextBrokerPutCapsuleExitCode(): number {
  return 0;
}

/**
 * Render one pin-aware reclaim outcome (#143): what the plan allows, what the
 * store actually removed, and which candidates a live lease blocked.
 */
export function formatContextBrokerReclaim(result: ContextBrokerReclaimResult, workspaceId: string): string {
  const { plan } = result;
  const blocked = [...plan.blockedCapsules, ...plan.blockedEvidenceRefs];
  const lines = [
    `context broker reclaim ${workspaceId}`,
    `removed capsules ${result.removedCapsuleIds.length}`,
    ...result.removedCapsuleIds.map((capsuleId) => `  removed capsule ${capsuleId}`),
    `removed leases ${result.removedLeaseCount}`,
    `reclaimable capsules ${plan.reclaimableCapsuleIds.length}`,
    ...plan.reclaimableCapsuleIds.map((capsuleId) => `  reclaimable capsule ${capsuleId}`),
    `reclaimable evidence refs ${plan.reclaimableEvidenceRefIds.length}`,
    ...plan.reclaimableEvidenceRefIds.map((refId) => `  reclaimable evidence-ref ${refId}`),
    `blocked ${blocked.length}`,
    ...blocked.map((entry) => `  blocked ${entry.kind} ${entry.id} ${entry.reason} leases ${entry.leaseIds.join(',')}`),
  ];
  return lines.join('\n');
}

/** The full reclaim result, pretty-printed for operator inspection. */
export function contextBrokerReclaimJson(result: ContextBrokerReclaimResult): string {
  return JSON.stringify(result, null, 2);
}

/** A successful reclaim means the store mutation completed, even when nothing was removed. */
export function contextBrokerReclaimExitCode(): number {
  return 0;
}
