import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { isCanonicalSourcePath, isSourceEvidenceId, sourceEvidenceId } from './source-evidence.js';

/**
 * Slice 20 of the Code Intelligence subsystem (#131): the join between a semantic hit and the
 * evidence id, so a Thai-RAG match and a structural record describe the same file exactly when
 * their ids are equal.
 *
 * The provider contract says `code_search_item` is open in 1.x — "extra fields may be added" —
 * so a hit may carry `evidence_id` and `source_identity` without a contract change. This module
 * is the reader for those two optional fields, and it is deliberately strict: a field whose shape
 * this consumer cannot verify is refused rather than dropped, because a dropped field would look
 * like "the provider recorded nothing" and silently fall back to path-string guessing.
 *
 * The three outcomes are the honest-emptiness convention the subsystem already keeps:
 *
 * | hit | result |
 * |---|---|
 * | no `evidence_id`, no `source_identity` | `ok(undefined)` — the provider recorded no evidence |
 * | `source_identity` (with or without `evidence_id`) | the id derived from identity + path |
 * | `evidence_id` only | that id, after shape validation |
 *
 * A declared `evidence_id` that disagrees with the id its own `source_identity` and path produce
 * is refused: two different answers for one file is exactly the ambiguity the id exists to remove,
 * and guessing which one is right would make the join unsound.
 */

/** The two optional evidence fields a `code_search_item` may carry, plus the path it names. */
export interface SearchHitEvidenceFields {
  /** Repo-relative, `/`-separated. Required by the contract. */
  readonly file_path: string;
  /** `sha256:<64 hex>` the provider computed for this hit, if it computed one. */
  readonly evidence_id?: unknown;
  /** The canonical revision the hit was indexed under, if the provider knows it. */
  readonly source_identity?: unknown;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/**
 * The evidence id a search hit names, or `undefined` when it names none.
 *
 * `undefined` is not a failure: a provider that indexed before this convention existed has
 * nothing to report, and a consumer must be able to tell "no evidence recorded" apart from "the
 * evidence is broken". The latter is an error.
 */
export function searchHitEvidenceId(hit: SearchHitEvidenceFields): Result<string | undefined> {
  if (typeof hit !== 'object' || hit === null) {
    return invalid('a search hit must be an object');
  }
  // One read per field: a getter or Proxy that answers differently on a second read could pass
  // the path check with one canonical path and have a different one hashed, which is an unsound
  // join. The captured path is the path that is hashed.
  const filePath = hit.file_path;
  if (!isCanonicalSourcePath(filePath)) {
    return invalid('search hit file_path must be repo-relative with no empty, "." or ".." segment');
  }

  const declared = hit.evidence_id;
  // `null` is the contract's own spelling for "absent" on optional fields, so it reads as
  // not-recorded rather than as a malformed id.
  if (declared !== undefined && declared !== null && !isSourceEvidenceId(declared)) {
    return invalid('search hit evidence_id is not sha256:<64 hex>');
  }

  const identity = hit.source_identity;
  if (identity === undefined || identity === null) {
    return ok(isSourceEvidenceId(declared) ? declared : undefined);
  }
  if (typeof identity !== 'object') {
    return invalid('search hit source_identity must be an object');
  }

  const derived = sourceEvidenceId(identity as CanonicalSourceIdentity, filePath);
  if (!derived.ok) return derived;
  if (isSourceEvidenceId(declared) && declared !== derived.value) {
    return invalid('search hit evidence_id disagrees with the id its source identity and path produce');
  }
  return ok(derived.value);
}
