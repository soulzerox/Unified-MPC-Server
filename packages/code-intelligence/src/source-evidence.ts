import { createHash } from 'node:crypto';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

/**
 * Slice 19 of the Code Intelligence subsystem (#131): one name for one piece of source
 * evidence, so a semantic memory, a structural record and a pre-edit answer can point at the
 * same file instead of three path strings that look alike.
 *
 * §7 of the issue is explicit that Thai-RAG stays the semantic memory owner and must not
 * become a second structural database; the sharing that makes that safe is an identity, not a
 * copy of the graph. This module is that identity and nothing else: no storage, no query, no
 * dependency on the record store.
 *
 * ## What the id covers
 *
 * `(canonical source identity, repo-relative path)` — the *file evidence item*, not the bytes.
 * The identity already pins the tree, so two different contents cannot share an id; the
 * fingerprint travels beside the id as the proof of which bytes were read, and a consumer that
 * wants to check it compares `fingerprint` instead of re-hashing the id.
 *
 * Encoding, fixed for `SOURCE_EVIDENCE_ID_VERSION = 1` so a non-TypeScript consumer can
 * compute the same value:
 *
 * ```text
 * sha256:<hex> of  "source-evidence\0v1\0" + repository_id \0 manifest_id \0 revision_id \0
 *                  commit_sha \0 tree_oid \0 ref \0 path
 * ```
 *
 * `\0` is refused in the path *and* in every identity field, so the concatenation is
 * unambiguous: no two different tuples can produce the same material. The field check is not
 * cosmetic — without it `{tree_oid: 'e\0f', ref: 'g'}` and `{tree_oid: 'e', ref: 'f\0g'}`
 * re-split the same material and collide.
 *
 * The material is hashed as **UTF-8 bytes, byte-for-byte, with no Unicode normalization**: the
 * path is used exactly as given, so a producer that normalizes NFC/NFD or hashes UTF-16 computes
 * a different id for the same file. That is the whole compatibility rule for another language.
 */
export const SOURCE_EVIDENCE_ID_VERSION = 1;

/** The six identity fields, in the order the id hashes them. */
const IDENTITY_FIELDS = [
  'repository_id',
  'manifest_id',
  'revision_id',
  'commit_sha',
  'tree_oid',
  'ref',
] as const;

/** One piece of source evidence, addressable by id. */
export interface SourceEvidenceRef {
  /** `sha256:<64 hex>` over the identity and path; the same file at the same revision. */
  readonly evidenceId: string;
  readonly identity: CanonicalSourceIdentity;
  /** Repo-relative, `/`-separated. */
  readonly path: string;
  /**
   * `sha256:<64 hex>` of the bytes that were read, as the extractor recorded them.
   *
   * Beside the id rather than inside it: the id names the evidence item, the fingerprint
   * proves which content was seen. A consumer that only has a hit from an older read can
   * compare fingerprints without recomputing an id it may not have the identity for.
   */
  readonly fingerprint: string;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/**
 * True when `path` is a canonical repo-relative path.
 *
 * Stricter than the record store's own validator on purpose: the store only refuses a
 * platform-absolute path and empty, `.` or `..` segments, while an id additionally has to stay
 * unambiguous, so a backslash or a NUL is refused here even though a stored record can carry
 * one. That direction is fail-closed — the id refuses to name such a record rather than naming
 * it ambiguously — and it is why `sourceEvidenceRefOfRecord` can return an error for a record
 * the store accepted.
 *
 * A path whose first segment starts with one letter and a colon (`C:`, `C:/x`, `C:foo`) is
 * refused even on a POSIX host: that is a Windows drive prefix, absolute or drive-relative, and
 * it resolves outside the tree where it was produced. A root file legitimately named `a:b` is
 * refused by the same rule — it is indistinguishable from a drive prefix, so the refusal is
 * fail-closed rather than clever. Only the first segment is checked, so `src/c:a.ts` is a normal
 * path.
 */
export function isCanonicalSourcePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * Whether a path is repo-relative in the sense a structural generation used.
 *
 * Deliberately laxer than `isCanonicalSourcePath`: that rule additionally refuses a backslash
 * and a first segment like `C:`, because an evidence id must mean the same thing on every host.
 * A generation is produced from one host's own filenames, so a Linux file literally named
 * `a\b.ts`, or one under a top-level directory named `C:`, is admitted and must stay comparable
 * here. A consumer that compared paths with the stricter rule would refuse a generation the
 * store accepted.
 */
export function isRepoRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.startsWith('/') || value.includes('\0')) return false;
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * The evidence id for one file at one canonical revision.
 *
 * A field that is absent is refused rather than defaulted: the id must mean the same thing to
 * every producer, and an empty string standing in for "unknown ref" would make two different
 * trees collide.
 */
export function sourceEvidenceId(
  identity: CanonicalSourceIdentity,
  path: string,
): Result<string> {
  const snapshot = snapshotSourceIdentity(identity);
  if (!snapshot.ok) return snapshot;
  return evidenceIdOfSnapshot(snapshot.value, path);
}

/**
 * One read per field, validated, copied into a plain object.
 *
 * Reading `identity[field]` again later would let an accessor or a Proxy answer differently on
 * the second read, so a value that passed the checks could be replaced by one carrying `\0` —
 * the collision the checks exist to prevent. Every consumer therefore works from the copy.
 */
export function snapshotSourceIdentity(identity: CanonicalSourceIdentity): Result<CanonicalSourceIdentity> {
  if (typeof identity !== 'object' || identity === null) {
    return invalid('source evidence needs a canonical source identity');
  }
  const entries = {
    repository_id: identity.repository_id,
    manifest_id: identity.manifest_id,
    revision_id: identity.revision_id,
    commit_sha: identity.commit_sha,
    tree_oid: identity.tree_oid,
    ref: identity.ref,
  };
  for (const field of IDENTITY_FIELDS) {
    const value = entries[field];
    if (typeof value !== 'string' || value.length === 0) {
      return invalid(`source evidence identity is missing ${field}`);
    }
    // A NUL would re-split the material and let two different tuples hash the same bytes.
    if (value.includes('\0')) {
      return invalid(`source evidence identity field ${field} must not contain a NUL`);
    }
  }
  return ok(entries);
}

/** The id for an identity that has already been snapshotted and validated. */
function evidenceIdOfSnapshot(identity: CanonicalSourceIdentity, path: string): Result<string> {
  if (!isCanonicalSourcePath(path)) {
    return invalid('source evidence path must be repo-relative with no empty, "." or ".." segment');
  }
  const material = [
    'source-evidence',
    `v${SOURCE_EVIDENCE_ID_VERSION}`,
    ...IDENTITY_FIELDS.map((field) => identity[field]),
    path,
  ].join('\0');
  return ok(`sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`);
}

/** True when `value` is an evidence id this module could have produced. */
export function isSourceEvidenceId(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

/**
 * The full reference for one file, id and proof together.
 *
 * The fingerprint is validated as `sha256:<64 hex>` because a reference carrying an
 * unverifiable content claim is worse than one carrying none: a consumer would treat it as
 * proof and be wrong.
 *
 * The returned `identity` is the validated snapshot, not the caller's object: a reference whose
 * `identity` re-reads as something other than what `evidenceId` hashed would break the equality
 * the whole module exists for.
 */
export function sourceEvidenceRef(
  identity: CanonicalSourceIdentity,
  path: string,
  fingerprint: string,
): Result<SourceEvidenceRef> {
  const snapshot = snapshotSourceIdentity(identity);
  if (!snapshot.ok) return snapshot;
  const id = evidenceIdOfSnapshot(snapshot.value, path);
  if (!id.ok) return id;
  if (typeof fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(fingerprint)) {
    return invalid(`source evidence fingerprint for ${path} is not sha256:<64 hex>`);
  }
  return ok({ evidenceId: id.value, identity: snapshot.value, path, fingerprint });
}

/**
 * The reference a stored structural record already stands for.
 *
 * This is the seam a semantic consumer uses: a Thai-RAG hit and a structural record describe
 * the same file exactly when their `evidenceId` values match, with no path-string guessing in
 * between.
 */
export function sourceEvidenceRefOfRecord(record: {
  readonly identity: CanonicalSourceIdentity;
  readonly path: string;
  readonly fingerprint: string;
}): Result<SourceEvidenceRef> {
  return sourceEvidenceRef(record.identity, record.path, record.fingerprint);
}
