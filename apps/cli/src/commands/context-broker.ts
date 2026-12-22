import {
  appError,
  err,
  ok,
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

const CONTEXT_BROKER_SNAPSHOT_USAGE = 'Usage: unified-mpc context-broker snapshot --workspace <id> [--json]';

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
