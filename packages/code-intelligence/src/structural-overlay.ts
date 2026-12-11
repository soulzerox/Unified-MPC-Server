import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { isCanonicalSourcePath, snapshotSourceIdentity } from './source-evidence.js';
import type { SourceStructuralRecord } from './structural-extractor.js';

/**
 * Goal-worktree overlay merge (#131 §4, first step): a Goal does not get a second
 * generation (slice 2's contract) — it shares the immutable base generation and
 * carries only its delta. This pure merge resolves the logical record set a
 * Goal-scoped structural query reads:
 *
 * ```text
 * shared immutable base records
 * + delta records (changed/added files only, extracted under the same identity)
 * − deletion tombstones
 * ```
 *
 * Wiring (extracting the delta from a worktree's overlay entries and feeding
 * merged records into the query service/provider) is the follow-up slice; this
 * module is the semantic core both will share, the same derivation-first shape
 * slice 19 took for file evidence ids.
 *
 * Refusals are explicit, never guessed:
 * - a delta record whose identity differs from the base identity: delta bytes
 *   extracted under another tree silently relabelled would corrupt the view;
 * - a path in both delta and tombstones: the overlay must say one thing;
 * - duplicate paths within base or delta, and non-canonical tombstone paths.
 *
 * A tombstone naming a path absent from base and delta is a no-op (the file was
 * deleted before it was ever indexed); a delta record for a path the base never
 * held is an added file joining the view.
 */
export interface StructuralOverlayMergeInput {
  /**
   * Expected identity every record must carry. When present, base and delta are
   * both checked against it — with an empty base (path-scoped miss, delta-only
   * view) the delta alone would otherwise anchor the identity unchecked.
   */
  readonly identity?: CanonicalSourceIdentity;
  /** Immutable base generation records (any order; output is path-sorted). */
  readonly base: readonly SourceStructuralRecord[];
  /** Changed/added files only, extracted under the base identity. */
  readonly delta: readonly SourceStructuralRecord[];
  /** Paths the overlay deletes from the logical view. */
  readonly deletedPaths: readonly string[];
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function sameIdentity(left: CanonicalSourceIdentity, right: CanonicalSourceIdentity): boolean {
  return left.repository_id === right.repository_id
    && left.manifest_id === right.manifest_id
    && left.revision_id === right.revision_id
    && left.commit_sha === right.commit_sha
    && left.tree_oid === right.tree_oid
    && left.ref === right.ref;
}

/** Resolves the logical overlay view; see the module header for the refusal rules. */
export function mergeStructuralOverlay(
  input: StructuralOverlayMergeInput,
): Result<readonly SourceStructuralRecord[]> {
  const deleted = new Set<string>();
  for (const path of input.deletedPaths) {
    if (!isCanonicalSourcePath(path)) {
      return invalid(`structural overlay tombstone ${JSON.stringify(path)} is not a canonical repo-relative path`);
    }
    if (deleted.has(path)) return invalid(`structural overlay tombstone ${path} appears twice`);
    deleted.add(path);
  }

  let baseIdentity: CanonicalSourceIdentity | undefined;
  if (input.identity !== undefined) {
    const expected = snapshotSourceIdentity(input.identity);
    if (!expected.ok) return expected;
    baseIdentity = expected.value;
  }

  const byPath = new Map<string, SourceStructuralRecord>();
  for (const record of input.base) {
    const snapshot = snapshotSourceIdentity(record.identity);
    if (!snapshot.ok) return snapshot;
    if (baseIdentity === undefined) baseIdentity = snapshot.value;
    else if (!sameIdentity(baseIdentity, snapshot.value)) {
      return invalid(`structural overlay base record ${record.path} carries a different identity than the expected identity`);
    }
    if (byPath.has(record.path)) return invalid(`structural overlay base record ${record.path} appears twice`);
    byPath.set(record.path, record);
  }

  const deltaPaths = new Set<string>();
  for (const record of input.delta) {
    const snapshot = snapshotSourceIdentity(record.identity);
    if (!snapshot.ok) return snapshot;
    if (baseIdentity !== undefined && !sameIdentity(baseIdentity, snapshot.value)) {
      return invalid(`structural overlay delta record ${record.path} was extracted under a different identity than the expected identity`);
    }
    baseIdentity ??= snapshot.value;
    if (deltaPaths.has(record.path)) return invalid(`structural overlay delta record ${record.path} appears twice`);
    if (deleted.has(record.path)) {
      return invalid(`structural overlay path ${record.path} is both changed and deleted`);
    }
    deltaPaths.add(record.path);
    byPath.set(record.path, record);
  }

  for (const path of deleted) byPath.delete(path);
  return ok([...byPath.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)));
}
