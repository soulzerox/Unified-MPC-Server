import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { MAX_QUERY_LIMIT } from './structural-query.js';
import { isStructuralFingerprint } from './structural-record-store.js';

/**
 * Slice 18 of the Code Intelligence subsystem (#131): the changed set between two
 * generations, so a caller can hand it to `impactOf` without re-reading either tree.
 *
 * A generation is identity-addressed and stored once, so "what changed" is a comparison of two
 * stored answers, not a diff of the working tree. Those two answers are the same id only while
 * it is stored: a delete and re-index under one identity replaces the extraction, so a
 * comparison across that delete is a comparison of two different extractions under one id. The comparison is by path and fingerprint:
 * a path present in both with the same fingerprint was not touched, and anything else is one
 * of `added`, `removed` or `modified`. Nothing is inferred from file contents, so the answer is
 * exactly as trustworthy as the fingerprints it compares.
 *
 * This is the missing half of the pre-edit question: `impactOf` already answers "what is
 * around these paths", but it takes the paths as given. Here they come from the evidence.
 */
export interface StructuralPathChange {
  readonly path: string;
  readonly change: 'added' | 'removed' | 'modified';
}

export interface StructuralChangeSet {
  /** One entry per path, code-unit sorted by path. A path appears at most once. */
  readonly changes: readonly StructuralPathChange[];
  /** True when more paths changed than `limit` allowed; the list is then a prefix. */
  readonly truncated: boolean;
}

export interface StructuralDiffQuery {
  /** Required, and bounded: a whole-tree commit touches more paths than one surface should carry. */
  readonly limit: number;
}

/** The two fields a comparison needs, so a caller may pass records or a lighter view. */
export type StructuralFingerprintView = {
  readonly path: string;
  readonly fingerprint: string;
};

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function compareCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Index one side by path, refusing anything that is not a set of comparable fingerprints.
 *
 * A duplicate path is refused rather than resolved: two records for one path mean the list
 * is not the generation the caller claims, and picking one would answer a question nobody
 * asked.
 */
function indexByPath(
  side: readonly StructuralFingerprintView[],
  label: 'base' | 'head',
): Result<ReadonlyMap<string, string>> {
  if (!Array.isArray(side)) return invalid(`structural diff needs the ${label} list to be an array`);
  const byPath = new Map<string, string>();
  for (const entry of side) {
    if (typeof entry !== 'object' || entry === null) {
      return invalid(`every ${label} entry must be an object with a path and a fingerprint`);
    }
    const { path, fingerprint } = entry as { path?: unknown; fingerprint?: unknown };
    if (typeof path !== 'string' || path.length === 0) {
      return invalid(`every ${label} path must be a non-empty string`);
    }
    if (!isStructuralFingerprint(fingerprint)) {
      return invalid(`structural ${label} fingerprint for ${path} is not sha256:<64 hex>`);
    }
    if (byPath.has(path)) return invalid(`structural ${label} lists ${path} twice`);
    byPath.set(path, fingerprint);
  }
  return ok(byPath);
}

/**
 * What changed between a base generation and a head generation.
 *
 * Both sides are required: an omitted side would be indistinguishable from an empty tree, and
 * "no evidence" must never read as "everything was deleted".
 */
export function diffStructuralGenerations(
  base: readonly StructuralFingerprintView[],
  head: readonly StructuralFingerprintView[],
  query: StructuralDiffQuery,
): Result<StructuralChangeSet> {
  // `query` is guarded like the two sides: an untyped caller can pass anything, and a thrown
  // TypeError would escape the `Result` contract every other refusal keeps.
  if (typeof query !== 'object' || query === null) {
    return invalid('structural diff needs a query object with a limit');
  }
  const { limit } = query as { limit?: unknown };
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    return invalid('structural diff limit must be a positive integer');
  }
  // Above the ceiling is refused, not clamped: a caller that asked for more than the subsystem
  // promises would silently get a prefix it did not expect.
  if (limit > MAX_QUERY_LIMIT) {
    return invalid(`structural diff limit must not exceed ${MAX_QUERY_LIMIT}`);
  }

  const basePaths = indexByPath(base, 'base');
  if (!basePaths.ok) return basePaths;
  const headPaths = indexByPath(head, 'head');
  if (!headPaths.ok) return headPaths;

  const changes: StructuralPathChange[] = [];
  for (const [path, fingerprint] of headPaths.value) {
    const before = basePaths.value.get(path);
    if (before === undefined) changes.push({ path, change: 'added' });
    else if (before !== fingerprint) changes.push({ path, change: 'modified' });
  }
  for (const path of basePaths.value.keys()) {
    if (!headPaths.value.has(path)) changes.push({ path, change: 'removed' });
  }

  changes.sort((left, right) => compareCodeUnit(left.path, right.path));
  const truncated = changes.length > limit;
  return ok({ changes: truncated ? changes.slice(0, limit) : changes, truncated });
}

/**
 * The changed paths of a change set, for `impactOf`.
 *
 * Separate from the change set so a caller can see which paths it is asking about: an
 * `added` path has no base evidence, and a `removed` path has no head evidence, so passing the
 * full list to `impactOf` is how a caller learns that half the picture is missing.
 */
export function changedPathsOf(changeSet: StructuralChangeSet): readonly string[] {
  return changeSet.changes.map((entry) => entry.path);
}
