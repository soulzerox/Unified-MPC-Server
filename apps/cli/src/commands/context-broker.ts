import {
  appError,
  err,
  ok,
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  MAX_CONTEXT_BROKER_TEXT_LENGTH,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  parseContextCapsule,
  serializeContextCapsule,
  type ContextAuthorityAction,
  type ContextBrokerReclaimResult,
  type ContextCapsule,
  type ContextCandidate,
  type ContextFreshEvidenceResult,
  type ContextLease,
  type ContextSelectionReceipt,
  type DelegatedContextCompletion,
  type DelegatedResult,
  type EvidenceRef,
  type EvidenceRefKind,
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

export interface ContextBrokerSelectEvidenceCommand {
  readonly kind: 'context-broker-select-evidence';
  /** Print the full selection receipt instead of the operator lines. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly capsuleId: string;
  /** Path to one strict candidate JSON array. */
  readonly filePath: string;
}

export interface ContextBrokerFreshEvidenceCommand {
  readonly kind: 'context-broker-fresh-evidence';
  /** Print the full freshness result instead of the operator lines. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly capsuleId: string;
  /** Path to one strict JSON object mapping refId to current sourceFingerprint. */
  readonly filePath: string;
  /** Current execution generation; when present, a mismatch invalidates every ref. */
  readonly currentExecutionGeneration?: number;
}

export interface ContextBrokerLineageCommand {
  readonly kind: 'context-broker-lineage';
  /** Print the canonical root-first capsule array instead of the operator lines. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly capsuleId: string;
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

export interface ContextBrokerAcquireLeaseCommand {
  readonly kind: 'context-broker-acquire-lease';
  /** Print the stored lease as JSON instead of the operator line. */
  readonly json: boolean;
  /** Canonical workspace UUID whose broker stores the lease. */
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly ownerId: string;
  readonly acquiredAtMs: number;
  readonly expiresAtMs?: number;
  readonly capsuleIds: readonly string[];
  readonly evidenceRefIds: readonly string[];
}

export interface ContextBrokerRenewLeaseCommand {
  readonly kind: 'context-broker-renew-lease';
  /** Print the renewed lease as JSON instead of the operator line. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly ownerId: string;
  readonly expiresAtMs: number;
}

export interface ContextBrokerReleaseLeaseCommand {
  readonly kind: 'context-broker-release-lease';
  /** Print `{ released }` JSON instead of the operator line. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly ownerId: string;
}

export interface ContextBrokerReleaseLeasesByOwnerCommand {
  readonly kind: 'context-broker-release-leases-by-owner';
  /** Print `{ removed }` JSON instead of the operator line. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly ownerId: string;
}

export interface ContextBrokerDelegateCommand {
  readonly kind: 'context-broker-delegate';
  /** Print the stored canonical child capsule instead of the operator line. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly parentCapsuleId: string;
  readonly capsuleId: string;
  readonly delegationId: string;
  readonly objective: string;
  readonly authorityActions: readonly ContextAuthorityAction[];
  readonly evidenceRefIds: readonly string[];
  readonly tokenBudget: number;
}

export interface ContextBrokerCompleteDelegationCommand {
  readonly kind: 'context-broker-complete-delegation';
  /** Print the merged evidence completion JSON instead of the operator lines. */
  readonly json: boolean;
  readonly workspaceId: string;
  readonly parentCapsuleId: string;
  readonly childCapsuleId: string;
  readonly ownerId: string;
  /** Path to one strict delegated result JSON record. */
  readonly filePath: string;
}

export type ContextBrokerCommand =
  | ContextBrokerSnapshotCommand
  | ContextBrokerPutCapsuleCommand
  | ContextBrokerSelectEvidenceCommand
  | ContextBrokerFreshEvidenceCommand
  | ContextBrokerLineageCommand
  | ContextBrokerReclaimCommand
  | ContextBrokerAcquireLeaseCommand
  | ContextBrokerRenewLeaseCommand
  | ContextBrokerReleaseLeaseCommand
  | ContextBrokerReleaseLeasesByOwnerCommand
  | ContextBrokerDelegateCommand
  | ContextBrokerCompleteDelegationCommand;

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

const CONTEXT_BROKER_USAGE = 'Usage: unified-mpc context-broker snapshot|put-capsule|select-evidence|fresh-evidence|lineage|reclaim|acquire-lease|renew-lease|release-lease|release-leases-by-owner|delegate|complete-delegation --workspace <id> [--json]';
const CONTEXT_BROKER_SNAPSHOT_USAGE = 'Usage: unified-mpc context-broker snapshot --workspace <id> [--json]';
const CONTEXT_BROKER_PUT_CAPSULE_USAGE = 'Usage: unified-mpc context-broker put-capsule --workspace <id> --file <path> [--json]';
const CONTEXT_BROKER_SELECT_EVIDENCE_USAGE = 'Usage: unified-mpc context-broker select-evidence --workspace <id> --capsule <id> --file <path> [--json]';
const CONTEXT_BROKER_FRESH_EVIDENCE_USAGE = 'Usage: unified-mpc context-broker fresh-evidence --workspace <id> --capsule <id> --file <path> [--generation <n>] [--json]';
const CONTEXT_BROKER_LINEAGE_USAGE = 'Usage: unified-mpc context-broker lineage --workspace <id> --capsule <id> [--json]';
const CONTEXT_BROKER_RECLAIM_USAGE = 'Usage: unified-mpc context-broker reclaim --workspace <id> [--capsule <id>]... [--evidence-ref <id>]... [--json]';
const CONTEXT_BROKER_ACQUIRE_LEASE_USAGE = 'Usage: unified-mpc context-broker acquire-lease --workspace <id> --lease <id> --owner <id> --acquired-at-ms <ms> [--expires-at-ms <ms>] [--capsule <id>]... [--evidence-ref <id>]... [--json]';
const CONTEXT_BROKER_RENEW_LEASE_USAGE = 'Usage: unified-mpc context-broker renew-lease --workspace <id> --lease <id> --owner <id> --expires-at-ms <ms> [--json]';
const CONTEXT_BROKER_RELEASE_LEASE_USAGE = 'Usage: unified-mpc context-broker release-lease --workspace <id> --lease <id> --owner <id> [--json]';
const CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE = 'Usage: unified-mpc context-broker release-leases-by-owner --workspace <id> --owner <id> [--json]';
const CONTEXT_BROKER_DELEGATE_USAGE = 'Usage: unified-mpc context-broker delegate --workspace <id> --parent <id> --capsule <id> --delegation <id> --objective <text> --token-budget <n> [--authority <action>]... [--evidence-ref <id>]... [--json]';
const CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE = 'Usage: unified-mpc context-broker complete-delegation --workspace <id> --parent <id> --child <id> --owner <id> --file <path> [--json]';
const CONTEXT_BROKER_AUTHORITY_ACTIONS: readonly ContextAuthorityAction[] = [
  'read', 'edit', 'execute', 'network', 'install', 'uninstall',
  'publish', 'merge', 'delete', 'use_secret',
];
const CONTEXT_BROKER_EVIDENCE_REF_KINDS: readonly EvidenceRefKind[] = [
  'structural', 'semantic', 'diff', 'test', 'build', 'doc', 'decision', 'checkpoint',
];
const CONTEXT_BROKER_DELEGATED_STATUSES: readonly DelegatedResult['status'][] = ['completed', 'blocked', 'failed'];

export function parseContextBrokerArgs(args: readonly string[]): Result<ContextBrokerCommand> {
  if (args[0] === 'snapshot') return parseContextBrokerSnapshotArgs(args);
  if (args[0] === 'put-capsule') return parseContextBrokerPutCapsuleArgs(args);
  if (args[0] === 'select-evidence') return parseContextBrokerSelectEvidenceArgs(args);
  if (args[0] === 'fresh-evidence') return parseContextBrokerFreshEvidenceArgs(args);
  if (args[0] === 'lineage') return parseContextBrokerLineageArgs(args);
  if (args[0] === 'reclaim') return parseContextBrokerReclaimArgs(args);
  if (args[0] === 'acquire-lease') return parseContextBrokerAcquireLeaseArgs(args);
  if (args[0] === 'renew-lease') return parseContextBrokerRenewLeaseArgs(args);
  if (args[0] === 'release-lease') return parseContextBrokerReleaseLeaseArgs(args);
  if (args[0] === 'release-leases-by-owner') return parseContextBrokerReleaseLeasesByOwnerArgs(args);
  if (args[0] === 'delegate') return parseContextBrokerDelegateArgs(args);
  if (args[0] === 'complete-delegation') return parseContextBrokerCompleteDelegationArgs(args);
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

export function parseContextBrokerSelectEvidenceArgs(
  args: readonly string[],
): Result<ContextBrokerSelectEvidenceCommand> {
  if (args[0] !== 'select-evidence') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let capsuleId: string | undefined;
  let filePath: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_SELECT_EVIDENCE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule') {
      if (capsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_SELECT_EVIDENCE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      capsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--file') {
      if (filePath !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
      }
      filePath = value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
  }
  if (workspaceId === undefined || capsuleId === undefined || filePath === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_SELECT_EVIDENCE_USAGE));
  }
  return ok({ kind: 'context-broker-select-evidence', json, workspaceId, capsuleId, filePath });
}

/**
 * Parse one strict candidate JSON array as accepted by
 * `context_broker_select_evidence`. Unknown keys, wrong types and out-of-range
 * lists refuse instead of being coerced.
 */
export function parseContextBrokerSelectEvidenceCandidates(
  text: string,
): Result<readonly ContextCandidate[]> {
  const invalid = (message: string): Result<readonly ContextCandidate[]> => err(appError('INVALID_INPUT', message));
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  if (!Array.isArray(raw)) return invalid('candidate list must be a JSON array');
  if (raw.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
    return invalid(`candidate list must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} candidates`);
  }
  const candidates: ContextCandidate[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return invalid('candidate must be a JSON object');
    }
    const record = entry as Record<string, unknown>;
    const allowedKeys = new Set(['ref', 'tokenCost', 'score', 'pinned']);
    for (const key of Object.keys(record)) {
      if (!allowedKeys.has(key)) return invalid(`unknown candidate field: ${key}`);
    }
    const ref = parseStrictEvidenceRef(record.ref);
    if (ref === undefined) return invalid('invalid candidate evidence ref');
    const tokenCost = record.tokenCost;
    if (typeof tokenCost !== 'number' || !Number.isInteger(tokenCost) || tokenCost < 1 || tokenCost > Number.MAX_SAFE_INTEGER) {
      return invalid('tokenCost must be a positive safe integer');
    }
    const score = record.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
      return invalid('score must be a finite number >= 0');
    }
    if (record.pinned !== undefined && typeof record.pinned !== 'boolean') {
      return invalid('pinned must be a boolean');
    }
    candidates.push({
      ref,
      tokenCost,
      score,
      ...(record.pinned === undefined ? {} : { pinned: record.pinned }),
    });
  }
  return ok(candidates);
}

export function parseContextBrokerFreshEvidenceArgs(
  args: readonly string[],
): Result<ContextBrokerFreshEvidenceCommand> {
  if (args[0] !== 'fresh-evidence') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let capsuleId: string | undefined;
  let filePath: string | undefined;
  let currentExecutionGeneration: number | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_FRESH_EVIDENCE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule') {
      if (capsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_FRESH_EVIDENCE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      capsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--file') {
      if (filePath !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      }
      filePath = value;
      index += 1;
      continue;
    }
    if (argument === '--generation') {
      if (currentExecutionGeneration !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
      const parsed = parseContextBrokerNonNegativeIntegerOption(args[index + 1], CONTEXT_BROKER_FRESH_EVIDENCE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      currentExecutionGeneration = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
  }
  if (workspaceId === undefined || capsuleId === undefined || filePath === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_FRESH_EVIDENCE_USAGE));
  }
  return ok({
    kind: 'context-broker-fresh-evidence',
    json,
    workspaceId,
    capsuleId,
    filePath,
    ...(currentExecutionGeneration === undefined ? {} : { currentExecutionGeneration }),
  });
}

/**
 * Parse one strict JSON object mapping evidence refId to its current source
 * fingerprint for `context-broker fresh-evidence`. Unknown shapes, empty keys
 * or non-string values refuse instead of being coerced.
 */
export function parseContextBrokerFreshEvidenceFingerprints(
  text: string,
): Result<ReadonlyMap<string, string>> {
  const invalid = (message: string): Result<ReadonlyMap<string, string>> => err(appError('INVALID_INPUT', message));
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('fingerprint file must be a JSON object');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
    return invalid(`fingerprint file must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
  }
  const fingerprints = new Map<string, string>();
  for (const [key, value] of entries) {
    const refId = parseStrictTrimmedString(key, MAX_CONTEXT_BROKER_ID_LENGTH);
    const sourceFingerprint = parseStrictTrimmedString(value, MAX_CONTEXT_BROKER_ID_LENGTH);
    if (refId === undefined) return invalid('fingerprint refId must be non-empty');
    if (sourceFingerprint === undefined) return invalid(`fingerprint for ${refId} must be a non-empty string`);
    if (fingerprints.has(refId)) return invalid(`duplicate fingerprint refId: ${refId}`);
    fingerprints.set(refId, sourceFingerprint);
  }
  return ok(fingerprints);
}

export function parseContextBrokerLineageArgs(
  args: readonly string[],
): Result<ContextBrokerLineageCommand> {
  if (args[0] !== 'lineage') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let capsuleId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_LINEAGE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule') {
      if (capsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_LINEAGE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      capsuleId = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
  }
  if (workspaceId === undefined || capsuleId === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_LINEAGE_USAGE));
  }
  return ok({ kind: 'context-broker-lineage', json, workspaceId, capsuleId });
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
      if (source.length >= MAX_CONTEXT_BROKER_LIST_ITEMS) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      }
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      const id = value.trim();
      if (id.length === 0 || id.length > MAX_CONTEXT_BROKER_ID_LENGTH) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RECLAIM_USAGE));
      if (source.includes(id)) {
        const kind = argument === '--capsule' ? 'capsule id' : 'evidence ref';
        return err(appError('INVALID_INPUT', `duplicate ${kind}: ${id}`));
      }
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

function parseContextBrokerWorkspaceOption(value: string | undefined, usage: string): Result<string> {
  if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', usage));
  return parseCanonicalWorkspaceId(value);
}

function parseContextBrokerIdOption(value: string | undefined, usage: string): Result<string> {
  if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', usage));
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_CONTEXT_BROKER_ID_LENGTH) return err(appError('INVALID_INPUT', usage));
  return ok(id);
}

function parseContextBrokerTimestampOption(value: string | undefined, usage: string): Result<number> {
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value)) return err(appError('INVALID_INPUT', usage));
  const ms = Number(value);
  if (!Number.isSafeInteger(ms)) return err(appError('INVALID_INPUT', usage));
  return ok(ms);
}

function parseContextBrokerTextOption(value: string | undefined, usage: string): Result<string> {
  if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', usage));
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_CONTEXT_BROKER_TEXT_LENGTH) {
    return err(appError('INVALID_INPUT', usage));
  }
  return ok(text);
}

function parseContextBrokerPositiveIntegerOption(value: string | undefined, usage: string): Result<number> {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) return err(appError('INVALID_INPUT', usage));
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return err(appError('INVALID_INPUT', usage));
  return ok(parsed);
}

function parseContextBrokerNonNegativeIntegerOption(value: string | undefined, usage: string): Result<number> {
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value)) return err(appError('INVALID_INPUT', usage));
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return err(appError('INVALID_INPUT', usage));
  return ok(parsed);
}

function parseContextBrokerAuthorityOption(value: string | undefined, usage: string): Result<ContextAuthorityAction> {
  const trimmed = value?.trim();
  if (trimmed === undefined || !CONTEXT_BROKER_AUTHORITY_ACTIONS.includes(trimmed as ContextAuthorityAction)) {
    return err(appError('INVALID_INPUT', usage));
  }
  return ok(trimmed as ContextAuthorityAction);
}

export function parseContextBrokerAcquireLeaseArgs(args: readonly string[]): Result<ContextBrokerAcquireLeaseCommand> {
  if (args[0] !== 'acquire-lease') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let leaseId: string | undefined;
  let ownerId: string | undefined;
  let acquiredAtMs: number | undefined;
  let expiresAtMs: number | undefined;
  const capsuleIds: string[] = [];
  const evidenceRefIds: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--lease') {
      if (leaseId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      leaseId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--owner') {
      if (ownerId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      ownerId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--acquired-at-ms') {
      if (acquiredAtMs !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      const parsed = parseContextBrokerTimestampOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      acquiredAtMs = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--expires-at-ms') {
      if (expiresAtMs !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      const parsed = parseContextBrokerTimestampOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      expiresAtMs = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule' || argument === '--evidence-ref') {
      const source = argument === '--capsule' ? capsuleIds : evidenceRefIds;
      if (source.length >= MAX_CONTEXT_BROKER_LIST_ITEMS) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
      }
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_ACQUIRE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      if (source.includes(parsed.value)) {
        const kind = argument === '--capsule' ? 'capsule id' : 'evidence ref';
        return err(appError('INVALID_INPUT', `duplicate ${kind}: ${parsed.value}`));
      }
      source.push(parsed.value);
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
  }
  if (
    workspaceId === undefined
    || leaseId === undefined
    || ownerId === undefined
    || acquiredAtMs === undefined
    || (capsuleIds.length === 0 && evidenceRefIds.length === 0)
    || (expiresAtMs !== undefined && expiresAtMs <= acquiredAtMs)
  ) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_ACQUIRE_LEASE_USAGE));
  }
  return ok({
    kind: 'context-broker-acquire-lease',
    json,
    workspaceId,
    leaseId,
    ownerId,
    acquiredAtMs,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    capsuleIds,
    evidenceRefIds,
  });
}

export function parseContextBrokerRenewLeaseArgs(args: readonly string[]): Result<ContextBrokerRenewLeaseCommand> {
  if (args[0] !== 'renew-lease') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let leaseId: string | undefined;
  let ownerId: string | undefined;
  let expiresAtMs: number | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_RENEW_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--lease') {
      if (leaseId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_RENEW_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      leaseId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--owner') {
      if (ownerId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_RENEW_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      ownerId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--expires-at-ms') {
      if (expiresAtMs !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
      const parsed = parseContextBrokerTimestampOption(args[index + 1], CONTEXT_BROKER_RENEW_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      expiresAtMs = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
  }
  if (workspaceId === undefined || leaseId === undefined || ownerId === undefined || expiresAtMs === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RENEW_LEASE_USAGE));
  }
  return ok({ kind: 'context-broker-renew-lease', json, workspaceId, leaseId, ownerId, expiresAtMs });
}

export function parseContextBrokerReleaseLeaseArgs(args: readonly string[]): Result<ContextBrokerReleaseLeaseCommand> {
  if (args[0] !== 'release-lease') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let leaseId: string | undefined;
  let ownerId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_RELEASE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--lease') {
      if (leaseId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_RELEASE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      leaseId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--owner') {
      if (ownerId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_RELEASE_LEASE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      ownerId = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
  }
  if (workspaceId === undefined || leaseId === undefined || ownerId === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASE_USAGE));
  }
  return ok({ kind: 'context-broker-release-lease', json, workspaceId, leaseId, ownerId });
}

export function parseContextBrokerReleaseLeasesByOwnerArgs(
  args: readonly string[],
): Result<ContextBrokerReleaseLeasesByOwnerCommand> {
  if (args[0] !== 'release-leases-by-owner') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let ownerId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--owner') {
      if (ownerId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE);
      if (!parsed.ok) return err(parsed.error);
      ownerId = parsed.value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
  }
  if (workspaceId === undefined || ownerId === undefined) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_RELEASE_LEASES_BY_OWNER_USAGE));
  }
  return ok({ kind: 'context-broker-release-leases-by-owner', json, workspaceId, ownerId });
}

export function parseContextBrokerDelegateArgs(args: readonly string[]): Result<ContextBrokerDelegateCommand> {
  if (args[0] !== 'delegate') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let parentCapsuleId: string | undefined;
  let capsuleId: string | undefined;
  let delegationId: string | undefined;
  let objective: string | undefined;
  let tokenBudget: number | undefined;
  const authorityActions: ContextAuthorityAction[] = [];
  const evidenceRefIds: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--parent') {
      if (parentCapsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      parentCapsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--capsule') {
      if (capsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      capsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--delegation') {
      if (delegationId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      delegationId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--objective') {
      if (objective !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerTextOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      objective = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--token-budget') {
      if (tokenBudget !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      const parsed = parseContextBrokerPositiveIntegerOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      tokenBudget = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--authority') {
      if (authorityActions.length >= MAX_CONTEXT_BROKER_LIST_ITEMS) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      }
      const parsed = parseContextBrokerAuthorityOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      authorityActions.push(parsed.value);
      index += 1;
      continue;
    }
    if (argument === '--evidence-ref') {
      if (evidenceRefIds.length >= MAX_CONTEXT_BROKER_LIST_ITEMS) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
      }
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_DELEGATE_USAGE);
      if (!parsed.ok) return err(parsed.error);
      if (evidenceRefIds.includes(parsed.value)) {
        return err(appError('INVALID_INPUT', `duplicate evidence ref: ${parsed.value}`));
      }
      evidenceRefIds.push(parsed.value);
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
  }
  if (
    workspaceId === undefined
    || parentCapsuleId === undefined
    || capsuleId === undefined
    || delegationId === undefined
    || objective === undefined
    || tokenBudget === undefined
  ) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_DELEGATE_USAGE));
  }
  return ok({
    kind: 'context-broker-delegate',
    json,
    workspaceId,
    parentCapsuleId,
    capsuleId,
    delegationId,
    objective,
    authorityActions,
    evidenceRefIds,
    tokenBudget,
  });
}

export function parseContextBrokerCompleteDelegationArgs(
  args: readonly string[],
): Result<ContextBrokerCompleteDelegationCommand> {
  if (args[0] !== 'complete-delegation') {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
  }

  let json = false;
  let workspaceId: string | undefined;
  let parentCapsuleId: string | undefined;
  let childCapsuleId: string | undefined;
  let ownerId: string | undefined;
  let filePath: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      json = true;
      continue;
    }
    if (argument === '--workspace') {
      if (workspaceId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      const parsed = parseContextBrokerWorkspaceOption(args[index + 1], CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE);
      if (!parsed.ok) return err(parsed.error);
      workspaceId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--parent') {
      if (parentCapsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE);
      if (!parsed.ok) return err(parsed.error);
      parentCapsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--child') {
      if (childCapsuleId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE);
      if (!parsed.ok) return err(parsed.error);
      childCapsuleId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--owner') {
      if (ownerId !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      const parsed = parseContextBrokerIdOption(args[index + 1], CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE);
      if (!parsed.ok) return err(parsed.error);
      ownerId = parsed.value;
      index += 1;
      continue;
    }
    if (argument === '--file') {
      if (filePath !== undefined) return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value.length === 0) {
        return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
      }
      filePath = value;
      index += 1;
      continue;
    }
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
  }
  if (
    workspaceId === undefined
    || parentCapsuleId === undefined
    || childCapsuleId === undefined
    || ownerId === undefined
    || filePath === undefined
  ) {
    return err(appError('INVALID_INPUT', CONTEXT_BROKER_COMPLETE_DELEGATION_USAGE));
  }
  return ok({
    kind: 'context-broker-complete-delegation',
    json,
    workspaceId,
    parentCapsuleId,
    childCapsuleId,
    ownerId,
    filePath,
  });
}

/**
 * Parse one strict delegated result JSON record as accepted by
 * `context_broker_complete_delegation`. Unknown keys, wrong types and
 * out-of-range lists refuse instead of being coerced.
 */
export function parseContextBrokerDelegatedResult(text: string): Result<DelegatedResult> {
  const invalid = (message: string): Result<DelegatedResult> => err(appError('INVALID_INPUT', message));
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('delegated result must be a JSON object');
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set(['delegationId', 'status', 'summary', 'evidenceRefs', 'changedRevision', 'blockers']);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return invalid(`unknown delegated result field: ${key}`);
  }
  const delegationId = parseStrictTrimmedString(record.delegationId, MAX_CONTEXT_BROKER_ID_LENGTH);
  if (delegationId === undefined) return invalid(`delegationId must be trimmed 1-${MAX_CONTEXT_BROKER_ID_LENGTH} characters`);
  if (typeof record.status !== 'string' || !CONTEXT_BROKER_DELEGATED_STATUSES.includes(record.status as DelegatedResult['status'])) {
    return invalid('status must be completed, blocked or failed');
  }
  if (typeof record.summary !== 'string') return invalid(`summary must be trimmed 1-${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
  const summary = record.summary.trim();
  if (summary.length === 0 || summary.length > MAX_CONTEXT_BROKER_TEXT_LENGTH) {
    return invalid(`summary must be trimmed 1-${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
  }
  const evidenceRefs: EvidenceRef[] = [];
  const seenEvidenceRefIds = new Set<string>();
  if (record.evidenceRefs !== undefined) {
    if (!Array.isArray(record.evidenceRefs) || record.evidenceRefs.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
      return invalid(`evidenceRefs must be an array of at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} refs`);
    }
    for (const entry of record.evidenceRefs) {
      const parsed = parseStrictEvidenceRef(entry);
      if (parsed === undefined) return invalid('invalid delegated evidence ref');
      if (seenEvidenceRefIds.has(parsed.refId)) {
        return invalid(`duplicate delegated result evidence ref: ${parsed.refId}`);
      }
      seenEvidenceRefIds.add(parsed.refId);
      evidenceRefs.push(parsed);
    }
  }
  let changedRevision: string | undefined;
  if (record.changedRevision !== undefined) {
    changedRevision = parseStrictTrimmedString(record.changedRevision, MAX_CONTEXT_BROKER_ID_LENGTH);
    if (changedRevision === undefined) return invalid(`changedRevision must be trimmed 1-${MAX_CONTEXT_BROKER_ID_LENGTH} characters`);
  }
  const blockers: string[] = [];
  if (record.blockers !== undefined) {
    if (!Array.isArray(record.blockers) || record.blockers.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
      return invalid(`blockers must be an array of at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} strings`);
    }
    for (const blocker of record.blockers) {
      if (
        typeof blocker !== 'string'
        || blocker.length > MAX_CONTEXT_BROKER_TEXT_LENGTH
        || blocker.trim().length === 0
      ) {
        return invalid(`blockers must be non-empty strings of at most ${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`);
      }
      blockers.push(blocker);
    }
  }
  return ok({
    delegationId,
    status: record.status as DelegatedResult['status'],
    summary,
    evidenceRefs,
    ...(changedRevision === undefined ? {} : { changedRevision }),
    blockers,
  });
}

function parseStrictTrimmedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function parseStrictEvidenceRef(value: unknown): EvidenceRef | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const allowedKeys = new Set(['refId', 'kind', 'workspaceId', 'sourceFingerprint', 'restricted']);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return undefined;
  }
  const refId = parseStrictTrimmedString(record.refId, MAX_CONTEXT_BROKER_ID_LENGTH);
  if (refId === undefined) return undefined;
  if (typeof record.kind !== 'string' || !CONTEXT_BROKER_EVIDENCE_REF_KINDS.includes(record.kind as EvidenceRefKind)) {
    return undefined;
  }
  const workspaceId = parseStrictTrimmedString(record.workspaceId, MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH);
  if (workspaceId === undefined) return undefined;
  const sourceFingerprint = parseStrictTrimmedString(record.sourceFingerprint, MAX_CONTEXT_BROKER_ID_LENGTH);
  if (sourceFingerprint === undefined) return undefined;
  if (record.restricted !== undefined && typeof record.restricted !== 'boolean') return undefined;
  return {
    refId,
    kind: record.kind as EvidenceRefKind,
    workspaceId,
    sourceFingerprint,
    ...(record.restricted === undefined ? {} : { restricted: record.restricted }),
  };
}

function iso(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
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
 * Render one evidence-selection receipt: the selected refs in ranking order,
 * omitted refs with their reason, and the capsule token budget verdict.
 */
export function formatContextBrokerSelectEvidence(
  receipt: ContextSelectionReceipt,
  capsuleId: string,
): string {
  const lines = [
    `context broker select evidence capsule ${capsuleId}`,
    `selected ${receipt.selected.length} tokens ${receipt.totalTokens} budget ${receipt.budget} over-budget ${receipt.overBudget ? 'yes' : 'no'}`,
    ...receipt.selected.map(
      (candidate) => `  selected ${candidate.ref.refId} ${candidate.ref.kind} ${candidate.tokenCost} tokens score ${candidate.score}${candidate.pinned === true ? ' pinned' : ''}`,
    ),
    `omitted ${receipt.omitted.length}`,
    ...receipt.omitted.map((entry) => `  omitted ${entry.refId} ${entry.reason}`),
  ];
  return lines.join('\n');
}

/** The full selection receipt, pretty-printed for operator inspection. */
export function contextBrokerSelectEvidenceJson(receipt: ContextSelectionReceipt): string {
  return JSON.stringify(receipt, null, 2);
}

/** A successful selection means the receipt was produced, even when nothing fit the budget. */
export function contextBrokerSelectEvidenceExitCode(): number {
  return 0;
}

/**
 * Render one freshness verdict: which stored refs still match the current
 * source fingerprints or execution generation and which were invalidated.
 */
export function formatContextBrokerFreshEvidence(result: ContextFreshEvidenceResult): string {
  const lines = [
    `context broker fresh evidence capsule ${result.capsuleId}`,
    `fresh ${result.freshEvidenceRefs.length} stale ${result.staleEvidenceRefIds.length}`,
    ...result.freshEvidenceRefs.map(
      (ref) => `  fresh ${ref.refId} ${ref.kind} ${ref.sourceFingerprint}`,
    ),
    ...result.staleEvidenceRefIds.map((refId) => `  stale ${refId}`),
  ];
  return lines.join('\n');
}

/** The full freshness result, pretty-printed for operator inspection. */
export function contextBrokerFreshEvidenceJson(result: ContextFreshEvidenceResult): string {
  return JSON.stringify(result, null, 2);
}

/** A successful freshness check means the verdict was produced, even when all refs are stale. */
export function contextBrokerFreshEvidenceExitCode(): number {
  return 0;
}

/**
 * Render one stored capsule lineage in root-first order. Each line uses the
 * same capsule summary as the snapshot so parent references stay visible.
 */
export function formatContextBrokerLineage(
  lineage: readonly ContextCapsule[],
  capsuleId: string,
): string {
  const lines = [
    `context broker lineage capsule ${capsuleId}`,
    `ancestry ${lineage.length}`,
    ...lineage.map((capsule) => `  ${renderCapsule(capsule)}`),
  ];
  return lines.join('\n');
}

/** The canonical stored capsules, root-first and pretty-printed for operator inspection. */
export function contextBrokerLineageJson(lineage: readonly ContextCapsule[]): string {
  return JSON.stringify(
    lineage.map((capsule) => JSON.parse(serializeContextCapsule(capsule)) as unknown),
    null,
    2,
  );
}

/** A successful lineage read means the stored ancestry was produced. */
export function contextBrokerLineageExitCode(): number {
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

export function formatContextBrokerAcquireLease(lease: ContextLease): string {
  return `acquired ${renderLease(lease)}`;
}

export function formatContextBrokerRenewLease(lease: ContextLease): string {
  return `renewed ${renderLease(lease)}`;
}

/** The stored lease record, pretty-printed for operator inspection. */
export function contextBrokerLeaseJson(lease: ContextLease): string {
  return JSON.stringify(lease, null, 2);
}

/** A successful lease mutation means the store accepted the operation. */
export function contextBrokerLeaseExitCode(): number {
  return 0;
}

export function formatContextBrokerReleaseLease(leaseId: string, released: boolean): string {
  return released ? `released lease ${leaseId}` : `lease ${leaseId} not stored`;
}

/** Matches the MCP release result shape `{ released }`. */
export function contextBrokerReleaseLeaseJson(released: boolean): string {
  return JSON.stringify({ released }, null, 2);
}

export function formatContextBrokerReleaseLeasesByOwner(ownerId: string, removed: number): string {
  return `released ${removed} leases owned by ${ownerId}`;
}

/** Matches the MCP release-by-owner result shape `{ removed }`. */
export function contextBrokerReleaseLeasesByOwnerJson(removed: number): string {
  return JSON.stringify({ removed }, null, 2);
}

export function formatContextBrokerDelegate(capsule: ContextCapsule): string {
  return `delegated ${renderCapsule(capsule)}`;
}

/** The canonical stored child capsule record, pretty-printed for operator inspection. */
export function contextBrokerDelegateJson(capsule: ContextCapsule): string {
  return JSON.stringify(JSON.parse(serializeContextCapsule(capsule)) as unknown, null, 2);
}

/** A successful delegation means the derived child capsule is durably persisted. */
export function contextBrokerDelegationExitCode(): number {
  return 0;
}

/**
 * Render one completed delegation: the parent/child pair, every merged parent
 * evidence ref and how many execution-owner leases were released.
 */
export function formatContextBrokerCompleteDelegation(
  completion: DelegatedContextCompletion,
  parentCapsuleId: string,
  childCapsuleId: string,
): string {
  const lines = [
    `completed delegation parent ${parentCapsuleId} child ${childCapsuleId}`,
    `merged evidence ${completion.mergedEvidenceRefs.length}`,
    ...completion.mergedEvidenceRefs.map(
      (ref) => `  evidence ${ref.refId} ${ref.kind} ${ref.workspaceId} ${ref.sourceFingerprint}`,
    ),
    `released leases ${completion.releasedLeaseCount}`,
  ];
  return lines.join('\n');
}

/** Matches the MCP completion result shape `{ mergedEvidenceRefs, releasedLeaseCount }`. */
export function contextBrokerCompleteDelegationJson(completion: DelegatedContextCompletion): string {
  return JSON.stringify({
    mergedEvidenceRefs: completion.mergedEvidenceRefs,
    releasedLeaseCount: completion.releasedLeaseCount,
  }, null, 2);
}
