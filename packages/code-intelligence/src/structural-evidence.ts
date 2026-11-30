import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import type { SourceStructuralRecord, StructuralRecordStore } from './structural-record-store.js';

/**
 * #131 slice 8: reading a generation out of the store so the pure queries can answer.
 *
 * Slices 3 to 7 built two halves that never touched: the store writes and pages a
 * generation, and the query functions project an array of records the caller already
 * holds. Nothing loaded one into the other, so no consumer could actually ask a
 * question about a stored generation.
 *
 * This is the join, and it is deliberately only the join: it returns records, not
 * answers, because each consumer already knows which query it wants. It is bounded for
 * the same reason the store is — a model-facing surface must not pull a whole repository
 * into memory to say "symbol not found".
 */

/**
 * The most files one whole-generation read will load.
 *
 * Matches `MAX_QUERY_LIMIT` and the store's read ceiling, so a generation that fits the
 * read path always fits one answer. A larger generation is not truncated silently: the
 * caller is told to name the paths it needs, which is the bounded shape anyway.
 */
export const MAX_EVIDENCE_FILES = 2_000;

export interface LoadStructuralEvidenceInput {
  readonly store: StructuralRecordStore;
  readonly identity: CanonicalSourceIdentity;
  /**
   * Restrict the read to these repository-relative paths.
   *
   * A path-scoped read is not capped by the generation's size, which is what makes a
   * large repository answerable: the caller names the file it is asking about.
   */
  readonly paths?: readonly string[];
}

export interface StructuralEvidence {
  readonly generationId: string;
  readonly records: readonly SourceStructuralRecord[];
  /**
   * The files discovery left out of this generation, straight from the generation.
   *
   * Absent when the generation predates the stored report; an empty list is the recorded
   * answer that nothing was skipped. Without this a consumer cannot tell "fully covered"
   * from "the code is in a language this subsystem does not read".
   */
  readonly skippedPaths?: readonly string[];
  /** True when the generation stored only the first `MAX_STORED_SKIPPED_PATHS` skipped paths. */
  readonly skippedTruncated?: boolean;
}

/**
 * The stored generation for exactly this identity, or an explicit refusal.
 *
 * There is no "latest generation" fallback: a query answered from a newer tree would be
 * evidence about code the caller is not looking at. Missing evidence is an error, not an
 * empty list, so a consumer cannot report "no symbols" for a repository nobody indexed.
 *
 * One `readEvidence` call, not a generation read plus a page plus a probe: the coverage, the
 * records and the completeness refusal have to describe one extraction, and only the store can
 * hold them in one snapshot.
 */
export async function loadStructuralEvidence(
  input: LoadStructuralEvidenceInput,
): Promise<Result<StructuralEvidence>> {
  // Refused before the store is touched: a caller with more paths than the ceiling is asking
  // for a whole repository by name, which the bounded shape does not offer.
  if (input.paths !== undefined && input.paths.length > MAX_EVIDENCE_FILES) {
    return err(appError(
      'INVALID_INPUT',
      `a structural evidence read accepts at most ${MAX_EVIDENCE_FILES} paths`,
    ));
  }

  const slice = await input.store.readEvidence({
    identity: input.identity,
    ...(input.paths === undefined ? { limit: MAX_EVIDENCE_FILES } : { paths: input.paths }),
  });
  if (!slice.ok) return slice;
  const { generation } = slice.value;
  const coverage = {
    ...(generation.skippedPaths === undefined
      ? {}
      : { skippedPaths: generation.skippedPaths, skippedTruncated: generation.skippedTruncated === true }),
  };
  return ok({ generationId: generation.generationId, records: slice.value.records, ...coverage });
}
