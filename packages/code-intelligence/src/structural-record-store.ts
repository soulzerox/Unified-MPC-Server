import { createHash } from 'node:crypto';

import type { Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import type { SourceStructuralRecord } from './structural-extractor.js';

/**
 * Slice 2 of the Code Intelligence subsystem (#131): the durable half.
 *
 * The port lives here and the SQLite adapter lives in `@unified-mpc/storage`, so
 * this package never depends on `node:sqlite` and the extractor stays a pure
 * function. See `docs/superpowers/specs/2026-11-28-code-intelligence-slice-2-store-design.md`.
 *
 * The durable unit is the **generation**: one canonical identity, one extraction.
 * Its id is derived from the six identity fields, so a consumer that pins an id keeps
 * reading the same bytes after the ref moves — **while that generation is stored**.
 * A guarded delete can remove it, and a re-index after that delete puts a different
 * extraction under the same id, so a pin is a claim about the store's state and not
 * about the id alone. A holder that needs the bytes to survive has to be visible to
 * the reference source the delete asks; nothing here can see an id held in memory.
 *
 * An identity has at most one *stored* generation — a second write is refused rather
 * than merged, because the store cannot tell a retry from a disagreeing re-extraction.
 * That refusal is what keeps a disagreeing re-extraction from overwriting evidence a
 * Project or Goal is currently reading. A deleted identity can be written again, and the
 * id comes back the same, because the id is the identity.
 *
 * A generation leaves the store only by an explicit delete, and the store itself cannot
 * tell a safe delete from an unsafe one. `deleteStructuralGeneration` in
 * `structural-retention.ts` asks a reference source before removing anything; the storage
 * adapter's `deleteGeneration` is public and asks the source nothing, but the database does:
 * the reference registry's foreign key refuses the row while a pin exists, so a direct
 * adapter delete is stopped in SQL rather than left to a convention. The guarded function does have
 * a production caller: `code retention delete` in the CLI composes it with this adapter as the
 * deletion port and as the reference source. The registry also
 * has a production writer: `runPinnedStructuralQuery` in `structural-pin.ts` acquires a
 * `capability` reference for the duration of a read and releases it in `finally`. What remains
 * true: a holder that stores an id without registering it is invisible to both checks.
 */

export type { SourceStructuralRecord } from './structural-extractor.js';

export const STRUCTURAL_RECORD_SCHEMA_VERSION = 1;

/**
 * The most skipped paths one generation stores.
 *
 * A monorepo can leave out more files than a model-facing surface should carry, so the
 * stored report is bounded the same way a read is: past this the generation says the
 * list is truncated instead of claiming it is complete.
 */
export const MAX_STORED_SKIPPED_PATHS = 2_000;

/**
 * Why a file was left out of a generation.
 *
 * A closed set on purpose: a reason is evidence, so it must not be free text a caller can
 * invent. Three are known today because three gates exist — discovery's extension filter, the
 * size gate, and the secret-classification gate. A parse failure or an unreadable file is still a
 * whole-generation refusal, not a skip, so it has no reason here yet.
 */
export const STRUCTURAL_SKIP_REASONS = ['unsupported-extension', 'oversize', 'secret-bearing'] as const;

export type StructuralSkipReason = (typeof STRUCTURAL_SKIP_REASONS)[number];

/** True when `value` is one of the reasons this build understands. */
export function isStructuralSkipReason(value: unknown): value is StructuralSkipReason {
  return typeof value === 'string' && (STRUCTURAL_SKIP_REASONS as readonly string[]).includes(value);
}

export interface StructuralGeneration {
  readonly identity: CanonicalSourceIdentity;
  readonly generationId: string;
  readonly schemaVersion: number;
  readonly writtenAt: string;
  readonly fileCount: number;
  /**
   * Files discovery left out of this generation, code-unit sorted.
   *
   * The store normalizes the order on both write and read, so a generation written before
   * the store sorted still reads back in this order: the set is the information, the order
   * is presentation.
   *
   * Optional because a generation written before the report was stored has no answer:
   * absent means "not recorded", never "nothing was skipped". An empty list is the
   * recorded answer that nothing was.
   */
  readonly skippedPaths?: readonly string[];
  /** True when more files were skipped than `MAX_STORED_SKIPPED_PATHS`; the list is then short. */
  readonly skippedTruncated?: boolean;
  /**
   * Why each skipped path was skipped, keyed by path.
   *
   * Only paths in `skippedPaths` may appear here, and only reasons in
   * `STRUCTURAL_SKIP_REASONS` may be stored: a reason for a file that was not skipped, or a
   * reason this build does not understand, is a contradiction the store refuses rather than
   * repairs. Absent means "not recorded", the same convention `skippedPaths` uses — a
   * generation written before reasons existed has no answer.
   */
  readonly skippedReasons?: Readonly<Record<string, StructuralSkipReason>>;
  /**
   * Secret-classification policy fingerprint stamped at write (#137): which
   * classifier version produced the secret skips above. Absent on generations
   * written before stamping existed — "policy unknown", never "policy clean";
   * a mismatch against the current fingerprint means SOURCE_POLICY_CHANGED.
   */
  readonly secretPolicyFingerprint?: string;
}

export interface StructuralFingerprint {
  readonly path: string;
  readonly fingerprint: string;
}

export interface WriteStructuralGenerationInput {
  readonly identity: CanonicalSourceIdentity;
  readonly records: readonly SourceStructuralRecord[];
  /** Discovery's skipped half; omitted means the caller did not report coverage. */
  readonly skippedPaths?: readonly string[];
  /** Why each skipped path was skipped; keys must be a subset of `skippedPaths`. */
  readonly skippedReasons?: Readonly<Record<string, StructuralSkipReason>>;
  /** Classifier policy fingerprint for this write; `sha256:<64 hex>` when present. */
  readonly secretPolicyFingerprint?: string;
}

/** The bounded evidence read, as one request. */
export interface ReadStructuralEvidenceInput {
  readonly identity: CanonicalSourceIdentity;
  /**
   * Exactly these paths, or the first page when omitted.
   *
   * A named path that is not stored is simply absent from the answer: the caller already
   * bounds the request, so there is nothing to page and nothing to refuse.
   */
  readonly paths?: readonly string[];
  /**
   * The page ceiling, required when `paths` is omitted and not consulted when it is present.
   *
   * Bounded: a caller reads a page or names paths, never a whole repository.
   */
  readonly limit?: number;
}

/**
 * One generation's coverage and at most one page of its records, from one snapshot.
 *
 * There is no "there is more" flag: a page that is not whole refuses instead of returning a
 * short answer, because a caller that receives 2000 rows cannot tell how many it missed.
 */
export interface StructuralEvidenceSlice {
  readonly generation: StructuralGeneration;
  readonly records: readonly SourceStructuralRecord[];
}

/** One page of a repository's generations, newest first. */
export interface ListStructuralGenerationsInput {
  readonly repositoryId: string;
  /**
   * Required, and bounded: a repository gains one generation per commit, so a caller pages
   * instead of pulling every generation it ever indexed.
   */
  readonly limit: number;
}

export interface StructuralRecordStore {
  // No delete method, deliberately: this port is handed to every consumer, so a delete here
  // would be a way to remove evidence a Project or Goal may still be reading. The guarded
  // delete lives on `StructuralGenerationDeletion` in `structural-retention.ts`, which only
  // `deleteStructuralGeneration` receives. That is a type-surface narrowing, and the database
  // is the second boundary: holding the adapter still skips the reference *check*, and no
  // longer skips the registry's foreign key, which refuses a pinned generation.

  /**
   * Writes a whole generation in one transaction.
   *
   * A re-write of an identity that is *still stored* is refused; an identity whose generation
   * was deleted may be written again, and its id comes back the same.
   */
  writeGeneration(input: WriteStructuralGenerationInput): Promise<Result<StructuralGeneration>>;

  /**
   * The coverage and records of the generation for exactly this identity, from one snapshot.
   *
   * One call, one snapshot, on purpose: the metadata, the page and the completeness probe are
   * three statements, and a delete plus re-index between them would let a caller receive the
   * *replacement* extraction's rows under the id it resolved, or a page it believes is whole
   * when the replacement has no path past its cursor. There is no "the latest generation"
   * fallback — a newer tree would be evidence about code the caller is not looking at — and
   * there is no separate id-addressed read, because resolving the identity is part of the
   * snapshot rather than a call of its own.
   */
  readEvidence(input: ReadStructuralEvidenceInput): Promise<Result<StructuralEvidenceSlice>>;

  /**
   * This repository's generations, newest `writtenAt` first, `generationId` breaking ties.
   *
   * Ordered by when they were written rather than by commit, because "newest" for retention
   * means "most recently indexed": a caller that checks out an old commit today still owns
   * the freshest generation for it.
   */
  listGenerations(input: ListStructuralGenerationsInput): Promise<Result<readonly StructuralGeneration[]>>;

  /**
   * Whether the generation for exactly this identity is stored. One row, no page.
   *
   * Identity-addressed on purpose: `listGenerations` is a bounded page keyed by
   * `repositoryId`, so a generation older than the page would look absent while it
   * is stored. `ok(false)` is a miss; an error is a store failure.
   */
  hasGeneration(input: { readonly identity: CanonicalSourceIdentity }): Promise<Result<boolean>>;
}

/** The identity fields, in the one order the id is derived from. */
const IDENTITY_FIELDS = ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'] as const;

/** `sha256:<hex>` over the six identity fields. Identity-addressed, not content-addressed. */
export function structuralGenerationId(identity: CanonicalSourceIdentity): string {
  const material = IDENTITY_FIELDS.map((field) => identity[field]).join('\0');
  return `sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`;
}

export function isStructuralFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

/** True when both identities name the same tree, field by field. */
export function sameStructuralIdentity(left: CanonicalSourceIdentity, right: CanonicalSourceIdentity): boolean {
  return IDENTITY_FIELDS.every((field) => left[field] === right[field]);
}
