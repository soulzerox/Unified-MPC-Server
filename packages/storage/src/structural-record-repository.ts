import path from 'node:path';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import {
  MAX_STORED_SKIPPED_PATHS,
  STRUCTURAL_RECORD_SCHEMA_VERSION,
  STRUCTURAL_SKIP_REASONS,
  isStructuralFingerprint,
  isStructuralSkipReason,
  sameStructuralIdentity,
  structuralGenerationId,
  type ListStructuralGenerationsInput,
  type ReadStructuralEvidenceInput,
  type StructuralEvidenceSlice,
  type StructuralGeneration,
  type SourceStructuralRecord,
  type StructuralRecordStore,
  type StructuralSkipReason,
  type WriteStructuralGenerationInput,
} from '@unified-mpc/code-intelligence/structural-record-store';
import type {
  ListStructuralRepositoriesInput,
  StructuralGenerationInventory,
  StructuralRepositoryGenerationSummary,
} from '@unified-mpc/code-intelligence/structural-inventory';
import type {
  StructuralGenerationDeletion,
  StructuralGoalPinHolder,
  StructuralGoalPinInventory,
  StructuralReferenceHolder,
  StructuralReferenceRegistry,
  StructuralReferenceSource,
} from '@unified-mpc/code-intelligence/structural-retention';
import type { SqliteDatabase } from './database.js';

/**
 * SQLite adapter for the Code Intelligence record store (#131, slice 2).
 *
 * Rows are content the extractor produced; this adapter only refuses what it
 * cannot store honestly: two identities in one write, a duplicate path, a
 * fingerprint that is not `sha256:<hex>`, an unbounded read, and a second write
 * of an identity that already has a generation.
 */
/** The most rows one structural read may ask for. Exported so a caller can refuse at parse time. */
export const MAX_READ_LIMIT = 2_000;

const HOLDER_KINDS: readonly StructuralReferenceHolder['kind'][] = ['project', 'goal', 'capability'];

/**
 * `ON DELETE RESTRICT` is enforced as an internal trigger, so a blocked parent delete raises
 * `SQLITE_CONSTRAINT_TRIGGER` (1811) while a child insert of a missing parent raises
 * `SQLITE_CONSTRAINT_FOREIGNKEY` (787). The codes differ by direction, the message does not.
 */
function isForeignKeyViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('FOREIGN KEY constraint failed');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The registry's three statements, exported so a test can plan the SQL this adapter prepares
 * rather than a copy of it. A plan assertion over a literal proves the planner, not the code.
 */
export const STRUCTURAL_REFERENCE_LOOKUP_SQL =
  'SELECT EXISTS(SELECT 1 FROM structural_generation_references WHERE generation_id = ?) AS present';

export const STRUCTURAL_REFERENCE_RELEASE_DELETE_SQL = `DELETE FROM structural_generation_references
              WHERE generation_id = ? AND repository_id = ? AND holder_kind = ? AND holder_id = ?
                AND pin_count = 1`;

export const STRUCTURAL_REFERENCE_RELEASE_DECREMENT_SQL = `UPDATE structural_generation_references
                SET pin_count = pin_count - 1
              WHERE generation_id = ? AND repository_id = ? AND holder_kind = ? AND holder_id = ?
                AND pin_count > 1
              RETURNING pin_count`;

/** The six identity fields, in the order `structuralGenerationId` derives from. */
const EVIDENCE_IDENTITY_FIELDS = ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'] as const;

/**
 * One row per repository: the newest generation at position 1 of the window, joined to the
 * repository totals. `LIMIT` is bound by the caller's validated page size.
 */
const STRUCTURAL_REPOSITORY_INVENTORY_SQL = `WITH ranked AS (
  SELECT repository_id, generation_id, ref, commit_sha, written_at, file_count, schema_version,
         ROW_NUMBER() OVER (
           PARTITION BY repository_id ORDER BY written_at DESC, generation_id DESC
         ) AS position
    FROM structural_record_generations
), totals AS (
  SELECT repository_id, COUNT(*) AS generation_count, SUM(file_count) AS file_count
    FROM structural_record_generations
   GROUP BY repository_id
)
SELECT t.repository_id, t.generation_count, t.file_count,
       r.generation_id, r.ref, r.commit_sha, r.written_at AS latest_written_at,
       r.file_count AS latest_file_count, r.schema_version,
       g.skipped_paths, g.skipped_truncated, g.skipped_reasons
  FROM totals t
  JOIN ranked r ON r.repository_id = t.repository_id AND r.position = 1
  -- Skip JSON is read only for each repository's newest generation, not for
  -- every generation in the ranking CTE: the card polls this every 15 seconds.
  JOIN structural_record_generations g ON g.generation_id = r.generation_id
 ORDER BY r.written_at DESC, t.repository_id ASC
 LIMIT ?`;

interface RepositoryInventoryRow {
  readonly repository_id: unknown;
  readonly generation_count: unknown;
  readonly file_count: unknown;
  readonly generation_id: unknown;
  readonly ref: unknown;
  readonly commit_sha: unknown;
  readonly latest_written_at: unknown;
  readonly latest_file_count: unknown;
  readonly schema_version: unknown;
  readonly skipped_paths: unknown;
  readonly skipped_truncated: unknown;
  readonly skipped_reasons: unknown;
}

/** The skipped columns are the same names the store's own parsers read. */
type SkippedRow = Pick<GenerationRow, 'generation_id' | 'skipped_paths' | 'skipped_truncated' | 'skipped_reasons'>;

/** A row this build cannot read is a store failure, never a silently dropped repository. */
function toRepositorySummary(row: RepositoryInventoryRow): StructuralRepositoryGenerationSummary {
  const text = [row.repository_id, row.generation_id, row.ref, row.commit_sha, row.latest_written_at];
  if (text.some((value) => typeof value !== 'string')) {
    throw new Error('structural repository inventory row is malformed');
  }
  const skippedRow: SkippedRow = {
    generation_id: row.generation_id as string,
    skipped_paths: row.skipped_paths as GenerationRow['skipped_paths'],
    skipped_truncated: row.skipped_truncated as GenerationRow['skipped_truncated'],
    skipped_reasons: row.skipped_reasons as GenerationRow['skipped_reasons'],
  };
  const skipped = parseStoredSkipped(skippedRow);
  if (!skipped.ok) throw new Error(skipped.error.message);
  const reasons = parseStoredReasons(skippedRow, skipped.value);
  if (!reasons.ok) throw new Error(reasons.error.message);
  const reasonCounts = countSkippedReasons(skipped.value, reasons.value);
  return {
    repositoryId: row.repository_id as string,
    generationCount: Number(row.generation_count),
    fileCount: Number(row.file_count),
    latest: {
      generationId: row.generation_id as string,
      ref: row.ref as string,
      commitSha: row.commit_sha as string,
      writtenAt: row.latest_written_at as string,
      fileCount: Number(row.latest_file_count),
      schemaVersion: Number(row.schema_version),
      // Absent coverage stays absent; a recorded empty list is the answer "nothing was skipped".
      ...(skipped.value === undefined
        ? {}
        : {
          skippedCount: skipped.value.length,
          skippedTruncated: skippedRow.skipped_truncated === 1,
          ...(reasonCounts === undefined ? {} : { skippedReasons: reasonCounts }),
        }),
    },
  };
}

/** Counts only reasons the store actually kept; a path without a reason adds no kind. */
function countSkippedReasons(
  skippedPaths: readonly string[] | undefined,
  reasons: Readonly<Record<string, StructuralSkipReason>> | undefined,
): Readonly<Partial<Record<StructuralSkipReason, number>>> | undefined {
  if (skippedPaths === undefined || reasons === undefined) return undefined;
  const counts: Partial<Record<StructuralSkipReason, number>> = {};
  for (const path of skippedPaths) {
    const reason = reasons[path];
    if (reason === undefined) continue;
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  // Sparse on purpose: a path without a reason adds no kind, so absent keys mean "none", not 0.
  return counts;
}

export interface SqliteStructuralRecordStoreOptions {
  /** Injected so a test can pin `written_at`; defaults to the wall clock. */
  readonly now?: () => Date;
}

interface GenerationRow {
  readonly generation_id: string;
  readonly repository_id: string;
  readonly manifest_id: string;
  readonly revision_id: string;
  readonly commit_sha: string;
  readonly tree_oid: string;
  readonly ref: string;
  readonly schema_version: number;
  readonly written_at: string;
  readonly file_count: number;
  readonly skipped_paths: string | null;
  readonly skipped_truncated: number;
  readonly skipped_reasons: string | null;
  readonly secret_policy_fingerprint: string | null;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validateLimit(limit: unknown): Result<number> {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    return invalid(`structural record read needs an integer limit between 1 and ${MAX_READ_LIMIT}`);
  }
  return ok(limit);
}

function validateRecordPath(recordPath: unknown): Result<string> {
  if (typeof recordPath !== 'string' || recordPath.length === 0) {
    return invalid('a structural record needs a path');
  }
  if (path.isAbsolute(recordPath)) {
    return invalid(`structural record path ${recordPath} is not repo-relative`);
  }
  // Segment-wise: `..foo.ts` is a legal name, but `.`, `..` and an empty segment
  // are not, so `../x`, `src/../../x`, `a/./b` and `a//b` are refused here rather
  // than stored in a generation, where a reader would resolve it somewhere else.
  const segments = recordPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return invalid(`structural record path ${recordPath} is not repo-relative`);
  }
  return ok(recordPath);
}

/**
 * A skipped path is held to the same rules as a record path: repo-relative, no `.`,
 * `..` or empty segment, and no duplicate. A path cannot be both indexed and skipped.
 *
 * The result is code-unit sorted, the order the port promises. Sorting here rather than
 * trusting the caller matters because the cap keeps a prefix: an unsorted list would make
 * *which* skipped files survive truncation depend on discovery order.
 */
function validateSkippedPaths(
  skippedPaths: readonly string[] | undefined,
  recordPaths: ReadonlySet<string>,
): Result<readonly string[] | undefined> {
  // Absent is not empty: a caller that never discovered the tree has no answer to store,
  // and writing `[]` there would claim the tree was fully covered.
  if (skippedPaths === undefined) return ok(undefined);
  // A generation is written once, so a caller that hands over a bare string is refused here:
  // iterating it would store one path per character. A non-string entry needs no guard of
  // its own — `validateRecordPath` takes `unknown` and refuses it.
  if (!Array.isArray(skippedPaths)) return invalid('structural skipped paths must be an array of strings');
  const seen = new Set<string>();
  for (const skippedPath of skippedPaths) {
    const valid = validateRecordPath(skippedPath);
    if (!valid.ok) return err(appError('INVALID_INPUT', valid.error.message.replace('structural record', 'skipped file')));
    if (recordPaths.has(valid.value)) {
      return invalid(`skipped file ${valid.value} is also an indexed record in this generation`);
    }
    if (seen.has(valid.value)) {
      return invalid(`skipped file ${valid.value} appears twice in one generation`);
    }
    seen.add(valid.value);
  }
  return ok([...seen].sort());
}

/**
 * Why each skipped path was skipped, held to the paths it explains.
 *
 * A reason for a file that was not skipped, or one this build does not understand, is a
 * contradiction: the store refuses instead of dropping the entry and serving a report
 * nobody wrote. Absent stays absent — "not recorded" is not "skipped for no reason".
 */
function validateSkippedReasons(
  reasons: Readonly<Record<string, StructuralSkipReason>> | undefined,
  skippedPaths: readonly string[] | undefined,
): Result<Readonly<Record<string, StructuralSkipReason>> | undefined> {
  if (reasons === undefined) return ok(undefined);
  if (typeof reasons !== 'object' || reasons === null || Array.isArray(reasons)) {
    return invalid('structural skipped reasons must be an object keyed by skipped path');
  }
  // Reasons annotate a skip list, so a map without one would be stored as a row the reader
  // refuses — a stored generation nobody can read. Refuse it at the door instead.
  if (skippedPaths === undefined) {
    return invalid('structural skipped reasons need the skipped-path list they explain');
  }
  const skipped = new Set(skippedPaths ?? []);
  const entries: [string, StructuralSkipReason][] = [];
  for (const [path, reason] of Object.entries(reasons)) {
    if (!skipped.has(path)) {
      return invalid(`structural skipped reason for ${path} does not match a skipped path in this generation`);
    }
    if (!isStructuralSkipReason(reason)) {
      return invalid(`structural skipped reason for ${path} is not one of ${STRUCTURAL_SKIP_REASONS.join(', ')}`);
    }
    entries.push([path, reason]);
  }
  // No count ceiling here on purpose: the stored skip list is capped and reasons are filtered
  // to the paths that survived that cap, so a large tree truncates like it always did instead
  // of failing the write.
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return ok(Object.fromEntries(entries));
}

/**
 * `StructuralGenerationDeletion` and the reference registry as well as the read/write store.
 *
 * The ports stay separate: a consumer that is handed `StructuralRecordStore` cannot delete
 * evidence through it. The class is exported, so the split is a type-surface narrowing, and the
 * database is the boundary behind it: the registry's foreign key refuses a pinned generation even
 * for a caller that holds the delete and never asks the source.
 */
export class SqliteStructuralRecordStore
  implements
    StructuralRecordStore,
    StructuralGenerationDeletion,
    StructuralReferenceSource,
    StructuralReferenceRegistry,
    StructuralGoalPinInventory,
    StructuralGenerationInventory
{
  private readonly now: () => Date;

  constructor(
    private readonly database: SqliteDatabase,
    options: SqliteStructuralRecordStoreOptions = {},
  ) {
    this.now = options.now ?? ((): Date => new Date());
  }

  public writeGeneration(input: WriteStructuralGenerationInput): Promise<Result<StructuralGeneration>> {
    try {
      return Promise.resolve(this.write(input));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural generation write failed: ${describe(error)}`)));
    }
  }

  /**
   * Removes one generation and, through `ON DELETE CASCADE`, its records.
   *
   * Scoped to the repository as well as the id: the only producer of delete candidates is a
   * repository-scoped retention plan, so an id that belongs to another repository is a stale or
   * transposed one and must not be deletable. The pair matches a row only when the id and the
   * repository agree, so another repository's row can never be the one this deletes — and a
   * caller that passes the wrong repository gets the unknown-id refusal, not a delete.
   *
   * An unknown id is refused rather than reported as deleted: a caller that removed nothing has
   * cleaned nothing, and a caller must not read this refusal as "already deleted".
   *
   * A pinned generation is refused by the registry's foreign key as `CONFLICT`, not as a storage
   * failure. That is the refusal a caller can act on: something still holds the evidence, so it
   * stays. `ON DELETE RESTRICT` is an internal trigger, so the violation arrives as
   * `SQLITE_CONSTRAINT_TRIGGER` and is recognised by its message, not its code.
   */
  public deleteGeneration(input: {
    readonly repositoryId: string;
    readonly generationId: string;
  }): Promise<Result<{ readonly deleted: true }>> {
    try {
      const connection = this.database.connection;
      connection.exec('BEGIN IMMEDIATE;');
      try {
        const removed = connection
          .prepare('DELETE FROM structural_record_generations WHERE generation_id = ? AND repository_id = ?')
          .run(input.generationId, input.repositoryId);
        if (Number(removed.changes) === 0) {
          connection.exec('ROLLBACK;');
          return Promise.resolve(invalid(`structural generation ${input.generationId} is not stored in this repository`));
        }
        connection.exec('COMMIT;');
        return Promise.resolve(ok({ deleted: true as const }));
      } catch (error) {
        connection.exec('ROLLBACK;');
        throw error;
      }
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        return Promise.resolve(err(appError('CONFLICT', `structural generation ${input.generationId} is still referenced`)));
      }
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural generation delete failed: ${describe(error)}`)));
    }
  }

  /** True when any holder still pins this generation: one indexed lookup on the primary key. */
  public isReferenced(generationId: string): Promise<Result<boolean>> {
    try {
      if (!isNonEmptyString(generationId)) return Promise.resolve(invalid('structural reference lookup needs a generation id'));
      const row = this.database.connection.prepare(STRUCTURAL_REFERENCE_LOOKUP_SQL).get(generationId) as {
        readonly present: number;
      };
      return Promise.resolve(ok(Number(row.present) === 1));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural reference lookup failed: ${describe(error)}`)));
    }
  }

  /** Every durable goal pin currently held, for retention-sweep reconciliation (#131). */
  public listGoalPinHolders(): Promise<Result<readonly StructuralGoalPinHolder[]>> {
    try {
      const rows = this.database.connection.prepare(`
        SELECT repository_id, generation_id, holder_id
        FROM structural_generation_references
        WHERE holder_kind = 'goal'
        ORDER BY repository_id, generation_id, holder_id
      `).all() as { readonly repository_id: string; readonly generation_id: string; readonly holder_id: string }[];
      return Promise.resolve(ok(rows.map((row) => ({
        repositoryId: row.repository_id,
        generationId: row.generation_id,
        goalId: row.holder_id,
      }))));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural goal pin listing failed: ${describe(error)}`)));
    }
  }

  /**
   * Pins a generation to a holder, or adds one to a pin the holder already has.
   *
   * The generation must exist and belong to the repository, so a transposed id is refused instead
   * of writing a row that would block a delete forever. The upsert's conflict target is the
   * primary key, which is what makes two readers of one holder share a count rather than a row.
   */
  public acquire(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>> {
    try {
      const shape = this.referenceRequest(input);
      if (!shape.ok) return Promise.resolve(shape);
      const connection = this.database.connection;
      connection.exec('BEGIN IMMEDIATE;');
      try {
        const owner = connection
          .prepare('SELECT repository_id FROM structural_record_generations WHERE generation_id = ?')
          .get(input.generationId) as { readonly repository_id: string } | undefined;
        if (owner === undefined) {
          connection.exec('ROLLBACK;');
          return Promise.resolve(invalid(`structural generation ${input.generationId} is not stored`));
        }
        if (owner.repository_id !== input.repositoryId) {
          connection.exec('ROLLBACK;');
          return Promise.resolve(invalid(`structural generation ${input.generationId} belongs to another repository`));
        }
        const row = connection
          .prepare(
            `INSERT INTO structural_generation_references
               (generation_id, repository_id, holder_kind, holder_id, pin_count, acquired_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(generation_id, holder_kind, holder_id)
               DO UPDATE SET pin_count = pin_count + 1
             RETURNING pin_count`,
          )
          .get(input.generationId, input.repositoryId, input.holder.kind, input.holder.id, this.now().toISOString()) as
          | { readonly pin_count: number }
          | undefined;
        connection.exec('COMMIT;');
        return Promise.resolve(ok({ pins: row?.pin_count ?? 0 }));
      } catch (error) {
        connection.exec('ROLLBACK;');
        throw error;
      }
    } catch (error) {
      // No FK mapping here on purpose: the write lock taken above holds the generation row for
      // the whole lookup-and-upsert, so the only missing-generation refusal this can reach is the
      // ownership lookup's. The constraint would otherwise be reported as a storage failure.
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural reference acquire failed: ${describe(error)}`)));
    }
  }

  /**
   * Releases one pin of a holder, removing the row only under its last pin.
   *
   * The delete runs before the decrement: a decrement-first pair would let one call drop
   * `pin_count` to 1 and then delete the row in the same call, unpinning a generation a second
   * holder is still reading. A wrong repository matches neither statement and answers `pins: 0`,
   * which is also the retry answer, and neither case removed evidence.
   */
  public release(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>> {
    try {
      const shape = this.referenceRequest(input);
      if (!shape.ok) return Promise.resolve(shape);
      const connection = this.database.connection;
      const tuple = [input.generationId, input.repositoryId, input.holder.kind, input.holder.id] as const;
      connection.exec('BEGIN IMMEDIATE;');
      try {
        const removed = connection.prepare(STRUCTURAL_REFERENCE_RELEASE_DELETE_SQL).run(...tuple);
        if (Number(removed.changes) > 0) {
          connection.exec('COMMIT;');
          return Promise.resolve(ok({ pins: 0 }));
        }
        const row = connection.prepare(STRUCTURAL_REFERENCE_RELEASE_DECREMENT_SQL).get(...tuple) as
          | { readonly pin_count: number }
          | undefined;
        connection.exec('COMMIT;');
        return Promise.resolve(ok({ pins: row?.pin_count ?? 0 }));
      } catch (error) {
        connection.exec('ROLLBACK;');
        throw error;
      }
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural reference release failed: ${describe(error)}`)));
    }
  }

  /** The shared shape check: an id-addressed write must not become a table scan or a silent no-op. */
  private referenceRequest(input: {
    readonly repositoryId: unknown;
    readonly generationId: unknown;
    readonly holder: { readonly kind: unknown; readonly id: unknown };
  }): Result<void> {
    if (!isNonEmptyString(input.repositoryId)) return invalid('structural reference write needs a repository id');
    if (!isNonEmptyString(input.generationId)) return invalid('structural reference write needs a generation id');
    if (!isNonEmptyString(input.holder?.id)) return invalid('structural reference write needs a holder id');
    if (!HOLDER_KINDS.includes(input.holder.kind as StructuralReferenceHolder['kind'])) {
      return invalid(`structural reference holder kind must be one of ${HOLDER_KINDS.join(', ')}`);
    }
    return ok(undefined);
  }

  /**
   * The generation's coverage and one page of its records, from one snapshot.
   *
   * The identity resolution, the generation row, the page and the completeness probe are all
   * statements inside one `BEGIN DEFERRED`, so a delete plus re-index cannot make them describe
   * two extractions: the metadata belongs to the rows that come back, and the probe asks about
   * the same tree the page came from. A page at the ceiling with a row past it refuses rather
   * than returning a prefix the caller cannot distinguish from a whole answer.
   *
   * The request is checked before the snapshot opens: a bad path or an unbounded limit is a bad
   * question, and answering "nothing indexed here" would hide it behind the wrong refusal.
   */
  public readEvidence(input: ReadStructuralEvidenceInput): Promise<Result<StructuralEvidenceSlice>> {
    try {
      const requested = this.evidenceRequest(input);
      if (!requested.ok) return Promise.resolve(requested);

      return Promise.resolve(this.inReadSnapshot(() => {
        const generation = this.evidenceGeneration(input.identity);
        if (!generation.ok) return generation;
        const generationId = generation.value.generationId;

        if ('paths' in requested.value) {
          const { paths } = requested.value;
          if (paths.length === 0) return ok({ generation: generation.value, records: [] });
          const filtered = this.rows({ generationId, limit: paths.length, paths }, 'payload');
          return this.toRecords(generation.value, filtered);
        }

        const { limit } = requested.value;
        const page = this.toRecords(generation.value, this.rows({ generationId, limit }, 'payload'));
        if (!page.ok) return page;
        if (page.value.records.length < limit) return page;

        // A full page means the generation may hold more: one keyset probe answers that without
        // reading the rest, so the ceiling is `limit + 1` rows regardless of repository size.
        // The probe shares this snapshot, so it asks about the page's own extraction.
        const cursor = page.value.records.at(-1)?.path;
        if (cursor === undefined) return page;
        const beyond = this.rows({ generationId, limit: 1, afterPath: cursor }, 'path');
        if (beyond.length > 0) {
          return invalid(`structural generation ${generationId} holds more than ${limit} files: pass the paths you need`);
        }
        return page;
      }));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural evidence read failed: ${describe(error)}`)));
    }
  }

  /** The bounded request, validated before any statement runs. */
  private evidenceRequest(
    input: ReadStructuralEvidenceInput,
  ): Result<{ readonly paths: readonly string[] } | { readonly limit: number }> {
    if (input.paths !== undefined) {
      // Bounded by the same ceiling as a page: one placeholder per path, so an unbounded filter
      // would turn into SQLITE_TOOMANYVARIABLES instead of a refusal.
      if (!Array.isArray(input.paths) || input.paths.length > MAX_READ_LIMIT) {
        return invalid(`structural evidence read accepts at most ${MAX_READ_LIMIT} paths`);
      }
      for (const recordPath of input.paths) {
        const valid = validateRecordPath(recordPath);
        if (!valid.ok) return valid;
      }
      return ok({ paths: input.paths });
    }
    const limit = validateLimit(input.limit);
    if (!limit.ok) return limit;
    return ok({ limit: limit.value });
  }

  /**
   * The generation for this identity, or the one refusal that covers "nothing indexed here".
   *
   * The existence probe: the write path refuses an empty generation, so every stored row has at
   * least one record. That is not the same as "an empty page means the id is wrong" — a `paths`
   * filter can legitimately match nothing, and `paths: []` asks for no records at all — so only
   * a missing row, never an empty page, refuses the read.
   */
  private evidenceGeneration(identity: ReadStructuralEvidenceInput['identity']): Result<StructuralGeneration> {
    if (typeof identity !== 'object' || identity === null) {
      return invalid('structural evidence read needs an identity');
    }
    for (const field of EVIDENCE_IDENTITY_FIELDS) {
      const value = (identity as unknown as Record<string, unknown>)[field];
      if (typeof value !== 'string' || value.length === 0) {
        return invalid(`structural evidence read needs a ${field}`);
      }
    }
    const generationId = structuralGenerationId(identity);
    const row = this.database.connection
      .prepare('SELECT * FROM structural_record_generations WHERE generation_id = ?')
      .get(generationId);
    if (row === undefined) {
      return invalid('no stored structural generation for this identity: index the workspace before querying it');
    }
    const version = (row as { readonly schema_version?: unknown }).schema_version;
    if (version !== STRUCTURAL_RECORD_SCHEMA_VERSION) {
      return invalid(`structural generation was stored with schema version ${String(version)}; this build reads version ${STRUCTURAL_RECORD_SCHEMA_VERSION}`);
    }
    const skipped = parseStoredSkipped(row as unknown as GenerationRow);
    if (!skipped.ok) return skipped;
    const reasons = parseStoredReasons(row as unknown as GenerationRow, skipped.value);
    if (!reasons.ok) return reasons;
    return ok(toGeneration(row, skipped.value, reasons.value));
  }

  private toRecords(
    generation: StructuralGeneration,
    rows: readonly Record<string, unknown>[],
  ): Result<StructuralEvidenceSlice> {
    const records: SourceStructuralRecord[] = [];
    for (const row of rows) {
      const parsed = parseRecord((row as unknown as { readonly payload: string }).payload);
      if (!parsed.ok) return parsed;
      records.push(parsed.value);
    }
    return ok({ generation, records });
  }

  /**
   * Whether the generation for exactly this identity is stored. One existence
   * lookup on the identity-derived id, never a page over the repository.
   */
  public hasGeneration(input: { readonly identity: CanonicalSourceIdentity }): Promise<Result<boolean>> {
    try {
      if (typeof input?.identity !== 'object' || input.identity === null) {
        return Promise.resolve(invalid('structural generation presence needs an identity'));
      }
      for (const field of EVIDENCE_IDENTITY_FIELDS) {
        const value = (input.identity as unknown as Record<string, unknown>)[field];
        if (typeof value !== 'string' || value.length === 0) {
          return Promise.resolve(invalid(`structural generation presence needs a ${field}`));
        }
      }
      const row = this.database.connection
        .prepare('SELECT EXISTS(SELECT 1 FROM structural_record_generations WHERE generation_id = ?) AS present')
        .get(structuralGenerationId(input.identity)) as { readonly present: number };
      return Promise.resolve(ok(Number(row.present) === 1));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural generation presence lookup failed: ${describe(error)}`)));
    }
  }

  public listGenerations(input: ListStructuralGenerationsInput): Promise<Result<readonly StructuralGeneration[]>> {    try {
      if (typeof input.repositoryId !== 'string' || input.repositoryId.length === 0) {
        return Promise.resolve(invalid('listing structural generations needs a repository id'));
      }
      const limit = validateLimit(input.limit);
      if (!limit.ok) return Promise.resolve(limit);

      const rows = this.database.connection
        .prepare(
          `SELECT * FROM structural_record_generations
           WHERE repository_id = ?
           ORDER BY written_at DESC, generation_id DESC
           LIMIT ?`,
        )
        .all(input.repositoryId, limit.value);

      const generations: StructuralGeneration[] = [];
      for (const row of rows) {
        const version = (row as { readonly schema_version?: unknown }).schema_version;
        // A row this build cannot read is not skipped over: a retention plan that silently
        // drops an unreadable generation would leave it in storage forever, uncounted.
        if (version !== STRUCTURAL_RECORD_SCHEMA_VERSION) {
          return Promise.resolve(invalid(`structural generation was stored with schema version ${String(version)}; this build reads version ${STRUCTURAL_RECORD_SCHEMA_VERSION}`));
        }
        const skipped = parseStoredSkipped(row as unknown as GenerationRow);
        if (!skipped.ok) return Promise.resolve(skipped);
        const reasons = parseStoredReasons(row as unknown as GenerationRow, skipped.value);
        if (!reasons.ok) return Promise.resolve(reasons);
        generations.push(toGeneration(row, skipped.value, reasons.value));
      }
      return Promise.resolve(ok(generations));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural generation list failed: ${describe(error)}`)));
    }
  }

  public listRepositories(
    input: ListStructuralRepositoriesInput,
  ): Promise<Result<readonly StructuralRepositoryGenerationSummary[]>> {
    try {
      const limit = validateLimit(input.limit);
      if (!limit.ok) return Promise.resolve(limit);

      const rows = this.database.connection
        .prepare(STRUCTURAL_REPOSITORY_INVENTORY_SQL)
        .all(limit.value) as unknown as RepositoryInventoryRow[];
      return Promise.resolve(ok(rows.map(toRepositorySummary)));
    } catch (error) {
      return Promise.resolve(err(appError('INTERNAL_ERROR', `structural repository inventory failed: ${describe(error)}`)));
    }
  }

  /** Validates every refusal the contract names, so a write is all-or-nothing. */
  private write(input: WriteStructuralGenerationInput): Result<StructuralGeneration> {
    // A generation is corrected by deleting and re-indexing, not by an overwrite. An empty
    // extraction would state "this tree has no code" as evidence under an identity a real
    // extraction should own, and the duplicate-write refusal means the claim could then only be
    // corrected by a delete plus a re-index under an id that already answered.
    if (input.records.length === 0) {
      return invalid('a structural generation needs at least one record; an empty extraction cannot claim an identity');
    }
    const generationId = structuralGenerationId(input.identity);
    const seen = new Set<string>();
    for (const record of input.records) {
      const recordPath = validateRecordPath(record.path);
      if (!recordPath.ok) return recordPath;
      if (!sameStructuralIdentity(record.identity, input.identity)) {
        return invalid(`structural record ${recordPath.value} carries a different identity than the generation`);
      }
      if (!isStructuralFingerprint(record.fingerprint)) {
        return invalid(`structural record ${recordPath.value} has a fingerprint that is not sha256:<64 hex>`);
      }
      if (seen.has(recordPath.value)) {
        return invalid(`structural record ${recordPath.value} appears twice in one generation`);
      }
      seen.add(recordPath.value);
    }

    const skipped = validateSkippedPaths(input.skippedPaths, seen);
    if (!skipped.ok) return skipped;
    // Bounded like a read: past the ceiling the generation says so instead of storing a
    // list a consumer would mistake for the whole truth.
    const storedSkipped = skipped.value?.slice(0, MAX_STORED_SKIPPED_PATHS);
    const skippedTruncated = (skipped.value?.length ?? 0) > MAX_STORED_SKIPPED_PATHS;
    const reasons = validateSkippedReasons(input.skippedReasons, skipped.value);
    if (!reasons.ok) return reasons;
    // A truncated list dropped some paths, so their reasons must go too: a reason for a path
    // the report no longer names would explain nothing.
    const storedReasons = reasons.value === undefined || storedSkipped === undefined
      ? reasons.value
      : Object.fromEntries(Object.entries(reasons.value).filter(([path]) => storedSkipped.includes(path)));

    if (input.secretPolicyFingerprint !== undefined
      && !/^sha256:[0-9a-f]{64}$/.test(input.secretPolicyFingerprint)) {
      return invalid('structural secret policy fingerprint is not sha256:<64 hex>');
    }

    const writtenAt = this.now().toISOString();
    const connection = this.database.connection;
    connection.exec('BEGIN IMMEDIATE;');
    try {
      // Inside the transaction: a concurrent writer that wins the race makes this
      // probe see its row, so the refusal stays a refusal instead of a UNIQUE
      // violation surfacing as INTERNAL_ERROR.
      const existing = connection
        .prepare('SELECT generation_id FROM structural_record_generations WHERE generation_id = ?')
        .get(generationId);
      if (existing !== undefined) {
        connection.exec('ROLLBACK;');
        return invalid(`structural generation ${generationId} is already stored; a stored generation is not overwritten`);
      }

      connection.prepare(`
        INSERT INTO structural_record_generations (
          generation_id, repository_id, manifest_id, revision_id, commit_sha, tree_oid, ref,
          schema_version, written_at, file_count, skipped_paths, skipped_truncated, skipped_reasons,
          secret_policy_fingerprint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        generationId,
        input.identity.repository_id,
        input.identity.manifest_id,
        input.identity.revision_id,
        input.identity.commit_sha,
        input.identity.tree_oid,
        input.identity.ref,
        STRUCTURAL_RECORD_SCHEMA_VERSION,
        writtenAt,
        input.records.length,
        storedSkipped === undefined ? null : JSON.stringify(storedSkipped),
        skippedTruncated ? 1 : 0,
        storedReasons === undefined ? null : JSON.stringify(storedReasons),
        input.secretPolicyFingerprint ?? null,
      );

      const insert = connection.prepare(`
        INSERT INTO structural_records (generation_id, path, fingerprint, language, parse_error, payload)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const record of input.records) {
        insert.run(
          generationId,
          record.path,
          record.fingerprint,
          record.language,
          record.parseError ?? null,
          JSON.stringify(record),
        );
      }
      connection.exec('COMMIT;');
    } catch (error) {
      connection.exec('ROLLBACK;');
      throw error;
    }

    return ok({
      identity: input.identity,
      generationId,
      schemaVersion: STRUCTURAL_RECORD_SCHEMA_VERSION,
      writtenAt,
      fileCount: input.records.length,
      ...(storedSkipped === undefined ? {} : { skippedPaths: storedSkipped, skippedTruncated }),
      ...(storedReasons === undefined ? {} : { skippedReasons: storedReasons }),
      ...(input.secretPolicyFingerprint === undefined ? {} : { secretPolicyFingerprint: input.secretPolicyFingerprint }),
    });
  }

  /**
   * Runs a whole answer in one snapshot.
   *
   * `readEvidence` is several statements — the identity's generation row, then the payloads,
   * then possibly the probe — and without a transaction a writer between them makes the row
   * describe a different extraction than the records that come back, or leaves the probe
   * asking about a page that no longer exists. `BEGIN DEFERRED` takes the snapshot at the
   * first read rather than at the call, so the cost is a snapshot, not a lock: WAL keeps the
   * writer running while this reads.
   */
  private inReadSnapshot<T>(read: () => Result<T>): Result<T> {
    const connection = this.database.connection;
    connection.exec('BEGIN DEFERRED;');
    // ROLLBACK rather than COMMIT, in `finally` rather than on each path: a read-only
    // snapshot ends the same either way, and `finally` is the only form that cannot be
    // skipped by a `return` from inside `read`.
    try {
      return read();
    } finally {
      connection.exec('ROLLBACK;');
    }
  }

  private rows(
    input: {
      readonly generationId: string;
      readonly limit: number;
      readonly paths?: readonly string[];
      readonly afterPath?: string;
    },
    columns: string,
  ): readonly Record<string, unknown>[] {
    const base = `SELECT ${columns} FROM structural_records WHERE generation_id = ?`;
    if (input.paths !== undefined && input.paths.length === 0) return [];
    const placeholders = input.paths === undefined ? '' : ` AND path IN (${input.paths.map(() => '?').join(', ')})`;
    const cursor = input.afterPath === undefined ? '' : ' AND path > ?';
    // BINARY collation is byte order: deterministic and locale-free, unlike a
    // text collation that would depend on how SQLite was built.
    const rows = this.database.connection
      .prepare(`${base}${placeholders}${cursor} ORDER BY path COLLATE BINARY LIMIT ?`)
      .all(
        input.generationId,
        ...(input.paths ?? []),
        ...(input.afterPath === undefined ? [] : [input.afterPath]),
        input.limit,
      );
    return rows.filter(isRecord);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRecord(payload: string): Result<SourceStructuralRecord> {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed) || typeof parsed.path !== 'string' || typeof parsed.fingerprint !== 'string') {
      return err(appError('INTERNAL_ERROR', 'a stored structural record is not a record'));
    }
    return ok(parsed as unknown as SourceStructuralRecord);
  } catch (error) {
    return err(appError('INTERNAL_ERROR', `a stored structural record is not JSON: ${describe(error)}`));
  }
}

/**
 * The stored skipped half, or `undefined` when the generation predates the column.
 *
 * A malformed list is refused rather than repaired: the stored row is what the writer
 * produced, so a reader that "fixes" it would answer from evidence nobody wrote.
 */
function parseStoredSkipped(row: SkippedRow): Result<readonly string[] | undefined> {
  if (row.skipped_paths === null || row.skipped_paths === undefined) return ok(undefined);
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.skipped_paths);
  } catch {
    return invalid(`structural generation ${row.generation_id} has a skipped-path list that is not JSON`);
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    return invalid(`structural generation ${row.generation_id} has a skipped-path list that is not an array of strings`);
  }
  // This writer never stores more than the cap, so a longer list is not a row this code
  // produced. Refuse it rather than serve a report that claims more than any write may hold.
  if (parsed.length > MAX_STORED_SKIPPED_PATHS) {
    return invalid(`structural generation ${row.generation_id} stores ${parsed.length} skipped paths, above the ${MAX_STORED_SKIPPED_PATHS} ceiling`);
  }
  // Order carries no information here, only the set does, so normalizing on read is not a
  // repair of the row: it makes the documented order true for generations written before
  // the write path sorted, which cannot be re-sorted in place without rewriting evidence.
  return ok([...(parsed as readonly string[])].sort());
}

/**
 * The stored reasons, or `undefined` when the generation predates the column.
 *
 * A reason must explain a path the same row says was skipped, and must be one this build
 * understands: a row that disagrees with itself is refused, not trimmed, because a reader
 * cannot tell which half of it was true.
 *
 * No count ceiling here: every key must be in the skipped list, and `parseStoredSkipped`
 * already refuses a list above `MAX_STORED_SKIPPED_PATHS`, so the map cannot outgrow it.
 */
function parseStoredReasons(
  row: SkippedRow,
  skippedPaths: readonly string[] | undefined,
): Result<Readonly<Record<string, StructuralSkipReason>> | undefined> {
  if (row.skipped_reasons === null || row.skipped_reasons === undefined) return ok(undefined);
  if (skippedPaths === undefined) {
    return invalid(`structural generation ${row.generation_id} stores skip reasons without a skipped-path list`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.skipped_reasons);
  } catch {
    return invalid(`structural generation ${row.generation_id} has skip reasons that are not JSON`);
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) {
    return invalid(`structural generation ${row.generation_id} has skip reasons that are not an object keyed by path`);
  }
  const skipped = new Set(skippedPaths);
  const entries: [string, StructuralSkipReason][] = [];
  for (const [path, reason] of Object.entries(parsed)) {
    if (!skipped.has(path)) {
      return invalid(`structural generation ${row.generation_id} has a skip reason for ${path}, which it does not list as skipped`);
    }
    if (!isStructuralSkipReason(reason)) {
      return invalid(`structural generation ${row.generation_id} has a skip reason for ${path} this build does not understand`);
    }
    entries.push([path, reason]);
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return ok(Object.fromEntries(entries));
}

function toGeneration(
  row: unknown,
  skippedPaths: readonly string[] | undefined,
  skippedReasons: Readonly<Record<string, StructuralSkipReason>> | undefined,
): StructuralGeneration {
  if (!isRecord(row)) throw new Error('structural generation row is not an object');
  const generation = row as unknown as GenerationRow;
  return {
    identity: {
      repository_id: generation.repository_id,
      manifest_id: generation.manifest_id,
      revision_id: generation.revision_id,
      commit_sha: generation.commit_sha,
      tree_oid: generation.tree_oid,
      ref: generation.ref,
    },
    generationId: generation.generation_id,
    schemaVersion: generation.schema_version,
    writtenAt: generation.written_at,
    fileCount: generation.file_count,
    ...(skippedPaths === undefined
      ? {}
      : { skippedPaths, skippedTruncated: generation.skipped_truncated === 1 }),
    ...(skippedReasons === undefined ? {} : { skippedReasons }),
    ...(generation.secret_policy_fingerprint === null || generation.secret_policy_fingerprint === undefined
      ? {}
      : { secretPolicyFingerprint: generation.secret_policy_fingerprint }),
  };
}
