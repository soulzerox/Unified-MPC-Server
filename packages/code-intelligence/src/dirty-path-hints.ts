import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import {
  copyBounded,
  readArrayLength,
  readGenerationFingerprints,
  MAX_GENERATION_RECORDS,
} from './bounded-input.js';
import { isRepoRelativePath, snapshotSourceIdentity } from './source-evidence.js';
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

/**
 * The most records one reconciliation will read.
 *
 * Matches the evidence read ceiling: a generation that fits the read path fits one
 * reconciliation, and a larger list is refused rather than truncated — a partial fingerprint map
 * would silently compare a hint against nothing.
 */
export const MAX_RECONCILED_RECORDS = MAX_GENERATION_RECORDS;

/**
 * The literal that names the rule which produced a result.
 *
 * A label, not provenance: the module cannot tell whether the caller filled
 * `currentFingerprints` from the authoritative scan or from the hints themselves. A consumer may
 * check that the rule was a fingerprint comparison, not that a fingerprint was ever trusted.
 */
export const DIRTY_HINT_AUTHORITY = 'content-fingerprint' as const;

export interface ReconcileDirtyPathHintsInput {
  readonly identity: CanonicalSourceIdentity;
  /**
   * The stored generation, as its records: one per file.
   *
   * Only the path and the fingerprint are read; the rest of a record is the consumer's business.
   *
   * The whole generation, not a page: a partial map cannot tell a new file from one the caller
   * left out, so a generation above `MAX_RECONCILED_RECORDS` is refused rather than half-compared.
   * Above that ceiling the authoritative scan is the only answer, exactly as a structural evidence
   * read above `MAX_EVIDENCE_FILES` refuses instead of paging silently.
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
  /**
   * Hinted paths the authoritative scan shows differ from the generation, code-unit sorted.
   *
   * This is **not** a complete diff: a path that changed without a hint is the authoritative
   * scan's to find. A consumer that treats this list as the whole answer would serve stale
   * evidence for every unhinted change.
   */
  readonly reindexPaths: readonly string[];
  /** Hinted paths whose fingerprint still matches: the event was noise, code-unit sorted. */
  readonly unchangedPaths: readonly string[];
  /** Hinted paths the scan did not report on, code-unit sorted. */
  readonly unobservedPaths: readonly string[];
  /**
   * Hint entries that cannot name a file in the tree: absolute, escaping with `..`, empty, or not a
   * string. A directory-looking hint such as `src` is a legal spelling and is not counted here —
   * whether it is a file is the scan's question.
   */
  readonly ignoredHintCount: number;
  /**
   * True when the batch carried more than `MAX_DIRTY_HINTS` entries, so the rest were not
   * examined. Computed from the raw entry count, before duplicates and invalid hints are
   * discarded: it says "some of this batch was not read", not "some distinct path was lost".
   */
  readonly truncated: boolean;
  readonly authority: typeof DIRTY_HINT_AUTHORITY;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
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

  // Read once into a local, and `get` read once with it: a stateful getter or a Proxy input that
  // answered a `Map` to a guard and a plain object to the loop would otherwise reach `.get` and
  // throw out of a `Result`-returning function. Calling `get` with the map as its receiver keeps a
  // structural `ReadonlyMap` working without demanding a literal `Map`.
  const fingerprints = input.currentFingerprints as unknown;
  if (typeof fingerprints !== 'object' || fingerprints === null) {
    return invalid('reconciliation needs a map of current fingerprints');
  }
  const getFingerprint = (fingerprints as { readonly get?: unknown }).get;
  if (typeof getFingerprint !== 'function') {
    return invalid('reconciliation needs a map of current fingerprints');
  }

  const storedResult = readGenerationFingerprints(input.records, 'reconciliation');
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

  // One read of `length`, validated, and the copy bounded by it: a watcher that grew its buffer
  // past the ceiling is truncated, not iterated to the end.
  const length = readArrayLength(paths, 'dirty path hints');
  if (!length.ok) return length;
  const batch = copyBounded(paths, Math.min(length.value, MAX_DIRTY_HINTS));
  const truncated = length.value > MAX_DIRTY_HINTS;

  const seen = new Set<string>();
  const reindex: string[] = [];
  const unchanged: string[] = [];
  const unobserved: string[] = [];
  let ignoredHintCount = 0;

  for (const hint of batch) {
    if (!isRepoRelativePath(hint)) {
      // An absolute path, a `..` escape, an empty string, a non-string: the watcher reports what
      // it reports, and none of it names a file this generation could hold.
      ignoredHintCount += 1;
      continue;
    }
    if (seen.has(hint)) continue;
    seen.add(hint);

    const current = (getFingerprint as (this: unknown, key: string) => unknown).call(fingerprints, hint);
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
