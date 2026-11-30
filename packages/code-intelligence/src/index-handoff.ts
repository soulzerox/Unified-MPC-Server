import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { copyBounded, readArrayLength } from './bounded-input.js';
import { isCanonicalSourcePath, snapshotSourceIdentity } from './source-evidence.js';
import {
  isStructuralFingerprint,
  structuralGenerationId,
  type StructuralFingerprint,
} from './structural-record-store.js';

/**
 * Slice 21 of the Code Intelligence subsystem (#131): the versioned handoff between the
 * structural generation this build owns and the Thai-RAG `code_index` call that publishes it.
 *
 * Two consumers share one source evidence graph, and the sharing is safe only if both sides name
 * the same tree. The structural store already addresses a generation by
 * `structuralGenerationId(identity)` over the six canonical identity fields; the provider already
 * accepts `source_identity` and `expected_paths` on `canonical_index_request`, and already returns
 * `generation_id` and `source_identity` on `code_index_publication_data`. What was missing is the
 * bridge: a request built from a generation, and a check that the publication the provider
 * returned is the generation we handed off.
 *
 * ## The fence
 *
 * A structural fingerprint is `sha256:<hex>`; the provider's `expected_paths` values are bare
 * 64-hex `sha256` per its `sha256` definition. The builder strips the prefix, so the same bytes
 * have one spelling on both sides instead of two that a caller could mix up.
 *
 * ## Why a check, not a convention
 *
 * `generation_id` and `source_identity` are provider-supplied strings. A publication that names a
 * different generation, a different identity, or a path outside the fence describes bytes this
 * consumer cannot tie to the evidence it asked for, so it is refused rather than accepted with a
 * warning — a silently mis-joined index is worse than a failed one.
 */

/** Version of the request/receipt pair, pinned so both sides can refuse a mismatch. */
export const INDEX_HANDOFF_CONTRACT_VERSION = 1;

/** The six identity fields, in the order both sides name them. */
const IDENTITY_FIELDS = [
  'repository_id',
  'manifest_id',
  'revision_id',
  'commit_sha',
  'tree_oid',
  'ref',
] as const;

/**
 * The fields this build pins on one `code_index` request, plus the tie to the generation.
 *
 * Not a complete request: `workspace_id` and the run options belong to the caller, which also owns
 * the provider call. These are the fields whose disagreement would publish bytes under the wrong
 * evidence.
 */
export interface IndexHandoffRequest {
  readonly version: typeof INDEX_HANDOFF_CONTRACT_VERSION;
  /** `sha256:<hex>` over the six identity fields — the same id the structural store uses. */
  readonly generationId: string;
  /** The identity's `manifest_id`, carried explicitly so a caller need not re-derive it. */
  readonly manifestId: string;
  readonly sourceIdentity: CanonicalSourceIdentity;
  /**
   * Repo-relative path → bare `sha256` hex, as `expected_paths` spells it.
   *
   * Every path the generation extracted is fenced: a path with no hash would let the provider
   * publish bytes under this identity that the structural evidence never saw.
   */
  readonly expectedPaths: Readonly<Record<string, string>>;
  /** Declared removals. A path cannot be both fenced and deleted. */
  readonly deletedPaths: readonly string[];
}

export interface BuildIndexHandoffInput {
  readonly identity: CanonicalSourceIdentity;
  /**
   * The generation's fingerprints.
   *
   * The store no longer answers fingerprints on their own: a caller reads records through
   * `readEvidence` and takes `path` and `fingerprint` from each one, so the paths fenced here
   * are the paths that evidence read returned.
   */
  readonly fingerprints: readonly StructuralFingerprint[];
  readonly deletedPaths?: readonly string[];
  /**
   * The generation id to hand off, when the caller already read one.
   *
   * Omitted, it is derived from `identity` — which is what the store wrote. Supplied, it must
   * agree: a caller that hands off a generation id the identity does not produce is publishing
   * evidence under a name nothing stored.
   */
  readonly generationId?: string;
}

/** What the provider returned, reduced to the fields that can be checked against the request. */
export interface IndexHandoffPublicationFields {
  readonly generation_id?: unknown;
  readonly source_identity?: unknown;
  readonly deleted_paths?: unknown;
  /** Expected paths the provider's scanner skipped by policy while they still exist on disk. */
  readonly unfenced_paths?: unknown;
  readonly cancelled?: unknown;
}

/** The validated tie between one request and the publication it produced. */
export interface IndexHandoffReceipt {
  readonly version: typeof INDEX_HANDOFF_CONTRACT_VERSION;
  /** The structural generation handed off, re-derived from the identity rather than trusted. */
  readonly generationId: string;
  /**
   * The provider's own generation id, recorded but never compared.
   *
   * `code_index_publication_data.generation_id` is opaque — the schema pins only a non-empty
   * string, and the fixtures publish `gen-8`. It names the provider's index generation, not this
   * build's evidence generation; the tie between the two is `sourceIdentity`.
   */
  readonly providerGenerationId: string;
  readonly manifestId: string;
  /** The validated snapshot of the identity the provider returned, not the caller's object. */
  readonly sourceIdentity: CanonicalSourceIdentity;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/**
 * The provider's `relative_path`, not just this build's canonical path.
 *
 * `isCanonicalSourcePath` covers the segment rules but accepts two names the vendored pattern
 * refuses: a whitespace-only path (`(?=.*\S)` fails) and one containing a line terminator (`.` in
 * `.+$` does not cross it, and git permits newlines in paths). Both must fail here rather than at
 * the provider boundary.
 */
function isProviderRelativePath(value: unknown): value is string {
  return isCanonicalSourcePath(value) && /^(?=.*\S).+$/.test(value);
}

/** `sha256:<hex>` → bare `<hex>`; `undefined` when the value is not a fingerprint this build wrote. */
function bareFingerprint(value: unknown): string | undefined {
  return isStructuralFingerprint(value) ? value.slice('sha256:'.length) : undefined;
}

/**
 * Name a refused value without serializing it: `JSON.stringify` throws on a BigInt or a circular
 * object, and a refusal must come back as a `Result`, not as an exception.
 */
function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : `a ${typeof value} value`;
}

/**
 * Build the handoff request for one structural generation.
 *
 * Refused rather than repaired: a fingerprint that is not `sha256:<hex>`, a duplicate path, a
 * path that is not repo-relative, a path both fenced and deleted, and a `generationId` that the
 * identity does not produce are all contradictions the provider would otherwise publish under
 * this identity.
 */
export function buildIndexHandoffRequest(input: BuildIndexHandoffInput): Result<IndexHandoffRequest> {
  // Untyped callers reach this too: `null` input, a `null` list or a bare string would throw or
  // iterate character by character into tombstones.
  if (typeof input !== 'object' || input === null) {
    return invalid('handoff input must be an object');
  }
  const identity = snapshotSourceIdentity(input.identity);
  if (!identity.ok) return identity;
  const derived = structuralGenerationId(identity.value);
  const generationId = input.generationId ?? derived;
  if (generationId !== derived) {
    return invalid('handoff generation id does not match the id its source identity produces');
  }

  const declaredRemovals = input.deletedPaths ?? [];
  if (!Array.isArray(declaredRemovals)) {
    return invalid('handoff deleted_paths must be an array');
  }
  // Bounded like every other untrusted list: `for...of` would honour a custom iterator and let a
  // Proxy yield without bound. Above the ceiling the request is refused, not truncated — an
  // under-fenced request is worse than none.
  const removalCount = readArrayLength(declaredRemovals, 'handoff deleted_paths');
  if (!removalCount.ok) return removalCount;
  if (removalCount.value > MAX_REPORTED_PATHS) {
    return invalid(`handoff deleted_paths reports more than ${MAX_REPORTED_PATHS} paths`);
  }
  const deleted = new Set<string>();
  for (const removal of copyBounded(declaredRemovals, removalCount.value)) {
    if (!isProviderRelativePath(removal)) {
      return invalid(`handoff deleted path is not a provider relative_path: ${describe(removal)}`);
    }
    deleted.add(removal);
  }

  const fingerprints = input.fingerprints;
  if (!Array.isArray(fingerprints)) {
    return invalid('handoff fingerprints must be an array');
  }
  const fingerprintCount = readArrayLength(fingerprints, 'handoff fingerprints');
  if (!fingerprintCount.ok) return fingerprintCount;
  if (fingerprintCount.value > MAX_REPORTED_PATHS) {
    return invalid(`handoff fingerprints reports more than ${MAX_REPORTED_PATHS} paths`);
  }

  // Paths accumulate as entries, not as `expected[path] = hash`: a plain object routes a path
  // literally named `__proto__` through the inherited setter, which silently drops it from the
  // fence. `Object.fromEntries` defines own properties instead, so that path survives.
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const entry of copyBounded(fingerprints, fingerprintCount.value)) {
    if (typeof entry !== 'object' || entry === null) {
      return invalid('handoff fingerprint entry must be an object');
    }
    // One read per field, as everywhere else: a getter must not pass the check with one path and
    // have another fenced.
    const record = entry as { readonly path?: unknown; readonly fingerprint?: unknown };
    const entryPath = record.path;
    const hash = bareFingerprint(record.fingerprint);
    if (hash === undefined) {
      return invalid(`handoff fingerprint for ${describe(entryPath)} is not sha256:<64 hex>`);
    }
    if (!isProviderRelativePath(entryPath)) {
      return invalid(`handoff path is not a provider relative_path: ${describe(entryPath)}`);
    }
    if (deleted.has(entryPath)) {
      return invalid(`handoff path ${entryPath} is both fenced and deleted`);
    }
    if (seen.has(entryPath)) {
      return invalid(`handoff path ${entryPath} appears twice`);
    }
    seen.add(entryPath);
    entries.push([entryPath, hash]);
  }

  const sortedExpected = Object.fromEntries(
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return ok({
    version: INDEX_HANDOFF_CONTRACT_VERSION,
    generationId,
    manifestId: identity.value.manifest_id,
    sourceIdentity: identity.value,
    expectedPaths: sortedExpected,
    deletedPaths: [...deleted].sort(),
  });
}

/**
 * The most paths one publication may report, and the most a build request may fence or delete.
 *
 * A list is untrusted input, and a huge or growing `length` would allocate before anything is
 * validated; the ceiling is generous and fails closed above it, with no override. A generation
 * larger than this cannot be handed off in one request — the same fail-closed choice an evidence
 * read makes above `MAX_EVIDENCE_FILES`.
 */
export const MAX_REPORTED_PATHS = 10_000;

function stringArray(value: unknown, field: string): Result<readonly string[]> {
  if (!Array.isArray(value)) {
    return invalid(`publication ${field} must be an array of strings`);
  }
  // One validated read of `length`, then a copy bounded by it. Both live in `bounded-input.ts` so
  // this file and the dirty-path module cannot drift: `slice` would honour a species constructor,
  // and `for...of` would honour a custom iterator.
  const length = readArrayLength(value as readonly unknown[], `publication ${field}`);
  if (!length.ok) return length;
  if (length.value > MAX_REPORTED_PATHS) {
    return invalid(`publication ${field} reports more than ${MAX_REPORTED_PATHS} paths`);
  }
  const items = copyBounded(value as readonly unknown[], length.value);
  if (items.some((item) => typeof item !== 'string')) {
    return invalid(`publication ${field} must be an array of strings`);
  }
  return ok(items as readonly string[]);
}

/**
 * Check that a publication was produced under the identity the request handed off.
 *
 * The provider's `generation_id` is its own opaque index-generation name; this build's evidence
 * generation is `structuralGenerationId(identity)`. They are different namespaces, so the tie is
 * the echoed `source_identity`, not the generation id — comparing them would demand a provider
 * change this slice does not make.
 *
 * Each way it can fail is refused rather than warned about:
 *
 * | returned | why it is refused |
 * |---|---|
 * | `generation_id` absent, empty or non-string | the publication named no index generation |
 * | `generation_id: null` without `cancelled: true` | a run that published nothing must say so |
 * | `source_identity` absent, `null` or different | this build cannot tie the bytes to a tree (a cancelled run may omit it) |
 * | request `generationId`/`manifestId` disagree with its identity | a hand-built request asserted a tie that does not exist |
 * | `expectedPaths` is not an object | there is no fence to check the publication against |
 * | `unfenced_paths` names a path this request never fenced | a published path outside the fence |
 * | `deleted_paths` contains a fenced path | the provider hid a path it was told to read |
 *
 * `unfenced_paths` is **not** a failure: the contract defines it as an expected path the provider's
 * scanner skipped by policy while it still exists on disk — a normal successful publication, and
 * exactly the skip decision Unified is told not to duplicate. What is refused is a path this
 * request never fenced, because that byte is not tied to the identity at all.
 *
 * Absent `deleted_paths`/`unfenced_paths` reads as "not reported", the subsystem's usual
 * convention; a reported empty list is the same answer, and neither is a failure.
 */
export function verifyIndexHandoffPublication(
  request: IndexHandoffRequest,
  publication: IndexHandoffPublicationFields | null | undefined,
): Result<IndexHandoffReceipt | undefined> {
  if (typeof request !== 'object' || request === null) {
    return invalid('handoff request must be an object');
  }
  if (typeof publication !== 'object' || publication === null) {
    return invalid('publication must be an object');
  }

  // One read per request field: a getter that answered differently on a second read could pass a
  // check with one value and have another stamped into the receipt.
  const version = request.version;
  const requestGenerationId = request.generationId;
  const requestManifestId = request.manifestId;
  const expectedPaths = request.expectedPaths;
  if (version !== INDEX_HANDOFF_CONTRACT_VERSION) {
    return invalid(`handoff request version ${describe(version)} is not supported by this build`);
  }
  if (typeof expectedPaths !== 'object' || expectedPaths === null || Array.isArray(expectedPaths)) {
    return invalid('handoff request expected_paths must be an object');
  }

  // The request is untrusted input too: it is an exported interface, so a hand-built one can pair
  // any generation id with any identity. Re-deriving is what makes the receipt an assertion.
  const requestIdentity = snapshotSourceIdentity(request.sourceIdentity);
  if (!requestIdentity.ok) return requestIdentity;
  if (requestIdentity.value.manifest_id !== requestManifestId) {
    return invalid('handoff request manifest id disagrees with its source identity');
  }
  if (structuralGenerationId(requestIdentity.value) !== requestGenerationId) {
    return invalid('handoff request generation id is not the one its source identity produces');
  }

  // One read per publication field, for the same reason: a getter must not answer the guard with
  // `undefined` and the check with a list.
  const returnedGenerationId = publication.generation_id;
  const returnedIdentityField = publication.source_identity;
  const returnedUnfenced = publication.unfenced_paths;
  const returnedDeleted = publication.deleted_paths;

  // A cancelled run is read as a publication that pinned nothing. The shape is inferred, not
  // pinned: the vendored schema types `generation_id` as `[string, null]` without tying it to
  // `cancelled`, and the corpus has no cancelled-publication fixture. Anything else that publishes
  // no generation is a failed or malformed run, not a cancellation — and a cancellation still has
  // to be internally consistent, so it falls through the remaining checks instead of returning
  // early.
  const published = returnedGenerationId !== null;
  if (!published) {
    if (publication.cancelled !== true) {
      return invalid('publication published no generation but did not report a cancellation');
    }
  } else if (typeof returnedGenerationId !== 'string' || returnedGenerationId.length === 0) {
    return invalid('publication did not name the generation it produced');
  }

  let returnedIdentity: CanonicalSourceIdentity | undefined;
  if (returnedIdentityField === undefined || returnedIdentityField === null) {
    // Only a run that published nothing may omit the identity it would have published under.
    if (published) return invalid('publication did not name the source identity it published under');
  } else {
    const snapshot = snapshotSourceIdentity(returnedIdentityField as CanonicalSourceIdentity);
    if (!snapshot.ok) return snapshot;
    for (const field of IDENTITY_FIELDS) {
      if (snapshot.value[field] !== requestIdentity.value[field]) {
        return invalid(`publication source_identity disagrees on ${field}`);
      }
    }
    returnedIdentity = snapshot.value;
  }

  if (returnedUnfenced !== undefined) {
    const unfenced = stringArray(returnedUnfenced, 'unfenced_paths');
    if (!unfenced.ok) return unfenced;
    for (const path of unfenced.value) {
      // A policy-skipped expected path is normal; one we never fenced is not.
      if (!Object.hasOwn(expectedPaths, path)) {
        return invalid(`publication reported ${path} unfenced, but this request never fenced it`);
      }
    }
  }

  if (returnedDeleted !== undefined) {
    const returnedDeletions = stringArray(returnedDeleted, 'deleted_paths');
    if (!returnedDeletions.ok) return returnedDeletions;
    for (const removed of returnedDeletions.value) {
      if (Object.hasOwn(expectedPaths, removed)) {
        return invalid(`publication deleted ${removed}, which this request fenced`);
      }
    }
  }

  if (!published || returnedIdentity === undefined) return ok(undefined);
  return ok({
    version,
    generationId: requestGenerationId,
    providerGenerationId: returnedGenerationId as string,
    manifestId: returnedIdentity.manifest_id,
    sourceIdentity: returnedIdentity,
  });
}
