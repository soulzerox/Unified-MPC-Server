import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { isRepoRelativePath } from './source-evidence.js';
import { isStructuralFingerprint } from './structural-record-store.js';

/**
 * The bounded reads every evidence consumer shares.
 *
 * Three modules now read the same two untrusted shapes — an array a caller handed in, and the
 * generation's records — so the rules live here once instead of being copied per consumer:
 *
 * - `length` is read **once**, validated, and the copy is bounded by that number;
 * - the copy is an index loop, never `Array.prototype.slice`, which builds its result with
 *   `ArraySpeciesCreate` and therefore reads `constructor[Symbol.species]` off a hostile input;
 * - the copy never consults `Symbol.iterator`, so a Proxy cannot yield without bound;
 * - the generation is the whole list: empty and above-cap lists are refused, because a partial
 *   map cannot tell "new file" from "file the caller left out".
 */

/** The most records one generation read accepts, matching the structural evidence ceiling. */
export const MAX_GENERATION_RECORDS = 2_000;

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/**
 * One validated read of an untrusted array's `length`.
 *
 * A negative, fractional or non-numeric length is refused rather than coerced: a copy would treat
 * it as zero and the batch would read as empty, which is a silent "nothing here".
 */
export function readArrayLength(value: readonly unknown[], label: string): Result<number> {
  const length = (value as { readonly length?: unknown }).length;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    return invalid(`${label} must have a valid length`);
  }
  return ok(length);
}

/**
 * Copy the first `length` indices into an array this module owns.
 *
 * The caller has already validated `length` with `readArrayLength`; this function only copies.
 */
export function copyBounded(value: readonly unknown[], length: number): unknown[] {
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) items.push(value[index]);
  return items;
}

/**
 * The generation's stored fingerprints, read once per record.
 *
 * A duplicate path is refused rather than collapsed: the store writes one record per path, so two
 * would mean the caller assembled a generation the store would not have accepted, and picking one
 * would silently decide which fingerprint a comparison uses.
 */
export function readGenerationFingerprints(
  records: unknown,
  label: string,
): Result<Map<string, string>> {
  if (!Array.isArray(records)) return invalid(`${label} records must be an array`);
  const length = readArrayLength(records, `${label} records`);
  if (!length.ok) return length;
  if (length.value === 0) {
    // The store refuses an empty generation, so an empty list is a failed or partial read.
    return invalid(`${label} records are empty, so there is no generation to compare against`);
  }
  if (length.value > MAX_GENERATION_RECORDS) {
    return invalid(`${label} reads at most ${MAX_GENERATION_RECORDS} records`);
  }
  const stored = new Map<string, string>();
  for (const entry of copyBounded(records, length.value)) {
    if (typeof entry !== 'object' || entry === null) {
      return invalid(`${label} record must be an object`);
    }
    const record = entry as { readonly path?: unknown; readonly fingerprint?: unknown };
    const path = record.path;
    const fingerprint = record.fingerprint;
    if (!isRepoRelativePath(path)) {
      return invalid(`${label} record path is not repo-relative`);
    }
    if (!isStructuralFingerprint(fingerprint)) {
      return invalid(`${label} record for ${JSON.stringify(path)} has no sha256 fingerprint`);
    }
    if (stored.has(path)) {
      return invalid(`${label} records name ${JSON.stringify(path)} twice`);
    }
    stored.set(path, fingerprint);
  }
  return ok(stored);
}
