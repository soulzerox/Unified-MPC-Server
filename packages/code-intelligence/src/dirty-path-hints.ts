import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { isCanonicalSourcePath, snapshotSourceIdentity } from './source-evidence.js';
import { isStructuralFingerprint, structuralGenerationId } from './structural-record-store.js';

/**
 * #131 line 688: filesystem notifications are dirty-path **hints**, never an invalidation.
 *
 * A watcher says "something under this path may have changed". That is cheap, lossy and racy: it
 * fires twice for one write, misses events while a process is suspended, and reports directories,
 * deleted files and paths outside the tree. So a hint cannot by itself make evidence stale —
 * only a content fingerprint that differs from the stored generation can. This module is the
 * reconciliation that turns one into the other, and it is pure: the caller supplies the
 * authoritative fingerprints it already computed.
 *
 * The shape deliberately has no "invalidate" entry point. A consumer that reads this result gets
 * a list of paths to re-extract, and a list of hints that proved to be noise; it never gets a
 * verdict derived from an event.
 */

/**
 * The most hints one batch may carry.
 *
 * A watcher that has been buffering during a long pause can report far more paths than it has
 * files, and the batch is untrusted input. Above the ceiling the list is truncated and the
 * result says so rather than refusing: dropping hints is safe here precisely because they are
 * only hints, and the authoritative scan is what decides.
 */
export const MAX_DIRTY_HINTS = 2_000;

/** The literal a consumer can check to see that no event was trusted. */
export const DIRTY_HINT_AUTHORITY = 'content-fingerprint' as const;

export interface ReconcileDirtyPathHintsInput {
  readonly identity: CanonicalSourceIdentity;
  /**
   * The stored generation, as its records: one per file.
   *
   * Only the path and the fingerprint are read; the rest of a record is the consumer's business.
   */
  readonly records: readonly { readonly path: string; readonly fingerprint: string }[];
  /** Raw watcher output: untrusted, unordered, possibly stale, possibly repeated. */
  readonly hints: unknown;
  /**
   * Content fingerprint per path from the authoritative scan.
   *
   * A path that is absent was not observed: deleted, outside a scoped scan, or too large to read.
   * That is `unobserved`, never `changed` — absence in a hint batch is not evidence either.
   */
  readonly currentFingerprints: ReadonlyMap<string, string>;
}

export interface DirtyPathReconciliation {
  /** The generation the hints were reconciled against. */
  readonly generationId: string;
  /** Paths the authoritative scan says differ from the generation, code-unit sorted. */
  readonly reindexPaths: readonly string[];
  /** Hinted paths whose fingerprint still matches: the event was noise, code-unit sorted. */
  readonly unchangedPaths: readonly string[];
  /** Hinted paths the scan did not report on, code-unit sorted. */
  readonly unobservedPaths: readonly string[];
  /** Hint entries that were not canonical source paths (absolute, `..`, a directory, a non-string). */
  readonly ignoredHintCount: number;
  /** True when more than `MAX_DIRTY_HINTS` distinct paths arrived and the rest were dropped. */
  readonly truncated: boolean;
  readonly authority: typeof DIRTY_HINT_AUTHORITY;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/**
 * The generation's stored fingerprints, read once per record.
 *
 * A duplicate path is refused rather than collapsed: the store writes one record per path, so two
 * would mean the caller assembled a generation the store would not have accepted, and picking one
 * would silently decide which fingerprint a hint is compared against.
 */
function storedFingerprints(
  records: readonly { readonly path: string; readonly fingerprint: string }[],
): Result<Map<string, string>> {
  if (!Array.isArray(records)) return invalid('reconciliation records must be an array');
  const stored = new Map<string, string>();
  for (const record of records) {
    if (typeof record !== 'object' || record === null) {
      return invalid('reconciliation record must be an object');
    }
    const path = record.path;
    const fingerprint = record.fingerprint;
    if (!isCanonicalSourcePath(path)) {
      return invalid('reconciliation record path is not a canonical source path');
    }
    if (!isStructuralFingerprint(fingerprint)) {
      return invalid(`reconciliation record for ${JSON.stringify(path)} has no sha256 fingerprint`);
    }
    if (stored.has(path)) {
      return invalid(`reconciliation records name ${JSON.stringify(path)} twice`);
    }
    stored.set(path, fingerprint);
  }
  return ok(stored);
}

/**
 * Reconcile one hint batch against the stored generation and the authoritative fingerprints.
 *
 * The only way a path reaches `reindexPaths` is a current fingerprint that differs from the stored
 * one, or a current fingerprint for a path the generation does not have. A hint on its own never
 * reindexes anything.
 */
export function reconcileDirtyPathHints(
  input: ReconcileDirtyPathHintsInput,
): Result<DirtyPathReconciliation> {
  if (typeof input !== 'object' || input === null) {
    return invalid('reconciliation input must be an object');
  }
  const identity = snapshotSourceIdentity(input.identity);
  if (!identity.ok) return identity;
  const generationId = structuralGenerationId(identity.value);

  const storedResult = storedFingerprints(input.records);
  if (!storedResult.ok) return storedResult;
  const stored = storedResult.value;

  const hints = input.hints;
  if (typeof hints !== 'object' || hints === null) {
    return invalid('dirty path hints must be an object');
  }
  const paths = (hints as { readonly paths?: unknown }).paths;
  if (!Array.isArray(paths)) {
    return invalid('dirty path hints must carry a paths array');
  }

  // One read of `length`, and `slice` ignores a custom iterator: a watcher that grew its buffer
  // past the ceiling is truncated, not iterated to the end.
  const length = paths.length as number;
  const batch = Array.prototype.slice.call(paths, 0, MAX_DIRTY_HINTS) as unknown[];
  const truncated = length > MAX_DIRTY_HINTS;

  const seen = new Set<string>();
  const reindex: string[] = [];
  const unchanged: string[] = [];
  const unobserved: string[] = [];
  let ignoredHintCount = 0;

  for (const hint of batch) {
    if (!isCanonicalSourcePath(hint)) {
      // A directory, an absolute path, a `..` escape, a non-string: the watcher reports what it
      // reports, and none of it names a file this generation could hold.
      ignoredHintCount += 1;
      continue;
    }
    if (seen.has(hint)) continue;
    seen.add(hint);

    const current = input.currentFingerprints.get(hint);
    if (current === undefined) {
      unobserved.push(hint);
      continue;
    }
    if (!isStructuralFingerprint(current)) {
      return invalid(`current fingerprint for ${JSON.stringify(hint)} is not sha256:<64 hex>`);
    }
    const previous = stored.get(hint);
    if (previous === undefined || previous !== current) {
      reindex.push(hint);
      continue;
    }
    unchanged.push(hint);
  }

  const sorted = (list: readonly string[]): string[] => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ok({
    generationId,
    reindexPaths: sorted(reindex),
    unchangedPaths: sorted(unchanged),
    unobservedPaths: sorted(unobserved),
    ignoredHintCount,
    truncated,
    authority: DIRTY_HINT_AUTHORITY,
  });
}
