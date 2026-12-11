import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { runPinnedStructuralQuery } from './structural-pin.js';
import type { StructuralRecordStore } from './structural-record-store.js';
import type { StructuralReferenceHolder, StructuralReferenceRegistry } from './structural-retention.js';
import {
  calleesOf,
  callersOf,
  dependentsOf,
  findSymbols,
  heritageOf,
  importsOf,
  referencesOf,
  repoSummary,
  skeletonOf,
  type CalleesAnswer,
  type CallersReport,
  type DependentsReport,
  type HeritageReport,
  type ImportsAnswer,
  type ReferencesReport,
  type RepoSummary,
  type SkeletonAnswer,
  type SymbolReport,
} from './structural-query.js';
import type { SourceStructuralRecord, StructuralSymbolKind } from './structural-extractor.js';
import { mergeStructuralOverlay } from './structural-overlay.js';

/**
 * Slice 30 of the Code Intelligence subsystem (#131): the first production reader.
 *
 * Slice 29 built `runPinnedStructuralQuery` and nothing called it, so the reference registry it
 * writes was still a fact only tests could observe. This is the caller: one request in, one pure
 * projection out, run inside the pin so a guarded delete sees the read.
 *
 * The request is a closed set on purpose. Every query in `structural-query.ts` is already pure and
 * already implemented; exposing all of them here would add argument surface, not evidence, so this
 * slice carries the two whole-generation reads and the path/symbol-scoped navigation reads:
 * callers of a symbol, references to an identifier, heritage of a type, dependents of a path,
 * one file's imports, one file's callees and one file's skeleton. All stay heuristic where they
 * read a stored name or specifier, and all are bounded.
 *
 * See `docs/superpowers/specs/2026-12-03-code-intelligence-slice-30-query-path-design.md`
 * and `docs/superpowers/specs/2026-12-04-code-intelligence-slice-38-query-navigation-design.md`.
 */

export type StructuralQueryRequest =
  | {
    readonly query: 'symbols';
    /** Matched exactly, as the extractor recorded it. Omitted means every name. */
    readonly name?: string;
    readonly kind?: StructuralSymbolKind;
    readonly pathPrefix?: string;
    readonly limit: number;
  }
  | { readonly query: 'summary'; readonly limit: number }
  /**
   * Call sites of one symbol name, repo-relative. Every hit is `heuristic`: a stored
   * callee name is not resolved to a declaration, and a generation that predates call
   * recording names itself in `unrecordedPaths` rather than looking uncalled.
   */
  | { readonly query: 'callers'; readonly name: string; readonly limit: number }
  /**
   * Files that mention one identifier, at the first line each mentions it. Exact on the
   * stored name. Every hit is `heuristic`: the extractor does not resolve shadowing, and a
   * generation that predates reference recording names itself in `unrecordedPaths`.
   */
  | { readonly query: 'references'; readonly name: string; readonly limit: number }
  /**
   * Clauses that extend or implement one type, one per clause, with `extends` and
   * `implements` kept apart. Every hit is `heuristic`. A generation that predates heritage
   * recording names itself in `unrecordedPaths`, and a file whose clause names its
   * supertype through an expression names itself in `unresolvedPaths`.
   */
  | { readonly query: 'heritage'; readonly name: string; readonly limit: number }
  /** Files whose stored, un-resolved specifier names one repo-relative path. */
  | { readonly query: 'dependents'; readonly targetPath: string; readonly limit: number }
  /**
   * One file's stored imports, in line order. A generation that holds no record for the
   * path answers `present: false` rather than an empty list: absent, skipped and
   * "imports nothing" must not look alike.
   */
  | { readonly query: 'imports'; readonly filePath: string; readonly limit: number }
  /**
   * One file's stored calls, in line order. The other half of `callers`. A generation that
   * holds no record for the path answers `present: false` rather than an empty list, and a
   * generation stored before call recording answers `callsRecorded: false`.
   */
  | { readonly query: 'callees'; readonly filePath: string; readonly limit: number }
  /**
   * One file's symbol skeleton, bounded. `outlineOf` stays unexposed because it returns every
   * symbol with no bound; this answers the same file-shaped question through `limit`.
   */
  | { readonly query: 'skeleton'; readonly filePath: string; readonly limit: number };

export type StructuralQueryAnswer =
  | SymbolReport
  | RepoSummary
  | CallersReport
  | ReferencesReport
  | HeritageReport
  | DependentsReport
  | ImportsAnswer
  | CalleesAnswer
  | SkeletonAnswer;

export interface RunStructuralQueryInput {
  readonly store: StructuralRecordStore;
  readonly references: StructuralReferenceRegistry;
  readonly identity: CanonicalSourceIdentity;
  readonly holder: StructuralReferenceHolder;
  readonly request: StructuralQueryRequest;
  /**
   * Bounded path filter, forwarded to `loadStructuralEvidence`. Omitted reads the
   * whole generation; a file-scoped query passes its one path so a large
   * generation is never loaded, and never trips the store's file cap.
   */
  readonly paths?: readonly string[];
  /**
   * Goal-worktree overlay (#131 §4): delta records extracted from changed/added
   * files plus deletion tombstones, merged over the loaded base generation
   * inside the pin before projection. Delta records must carry this query's
   * identity — a mismatch refuses the query instead of answering from a stale
   * overlay. Omitted reads the base generation exactly as stored.
   */
  readonly overlay?: {
    readonly delta: readonly SourceStructuralRecord[];
    readonly deletedPaths: readonly string[];
  };
}

function project(
  records: Parameters<typeof findSymbols>[0],
  request: StructuralQueryRequest,
): Result<StructuralQueryAnswer> {
  switch (request.query) {
    case 'symbols': {
      const found = findSymbols(records, {
        limit: request.limit,
        ...(request.name === undefined ? {} : { name: request.name }),
        ...(request.kind === undefined ? {} : { kind: request.kind }),
        ...(request.pathPrefix === undefined ? {} : { pathPrefix: request.pathPrefix }),
      });
      return found.ok ? ok(found.value) : found;
    }
    case 'summary':
      return repoSummary(records, { limit: request.limit });
    case 'callers':
      if (typeof request.name !== 'string' || request.name.length === 0) {
        return err(appError('INVALID_INPUT', 'a caller lookup needs a non-empty name'));
      }
      return callersOf(records, { name: request.name, limit: request.limit });
    case 'references':
      if (typeof request.name !== 'string' || request.name.length === 0) {
        return err(appError('INVALID_INPUT', 'a reference lookup needs a non-empty name'));
      }
      return referencesOf(records, { name: request.name, limit: request.limit });
    case 'heritage':
      if (typeof request.name !== 'string' || request.name.length === 0) {
        return err(appError('INVALID_INPUT', 'a heritage lookup needs a non-empty name'));
      }
      return heritageOf(records, { name: request.name, limit: request.limit });
    case 'dependents':
      if (typeof request.targetPath !== 'string' || request.targetPath.length === 0) {
        return err(appError('INVALID_INPUT', 'a dependent lookup needs a non-empty target path'));
      }
      return dependentsOf(records, { path: request.targetPath, limit: request.limit });
    case 'imports': {
      if (typeof request.filePath !== 'string' || request.filePath.length === 0) {
        return err(appError('INVALID_INPUT', 'an import lookup needs a non-empty file path'));
      }
      const found = importsOf(records, { path: request.filePath, limit: request.limit });
      if (!found.ok) return found;
      return ok(found.value ?? { present: false });
    }
    case 'callees': {
      if (typeof request.filePath !== 'string' || request.filePath.length === 0) {
        return err(appError('INVALID_INPUT', 'a callee lookup needs a non-empty file path'));
      }
      const found = calleesOf(records, { path: request.filePath, limit: request.limit });
      if (!found.ok) return found;
      return ok(found.value ?? { present: false });
    }
    case 'skeleton': {
      if (typeof request.filePath !== 'string' || request.filePath.length === 0) {
        return err(appError('INVALID_INPUT', 'a skeleton lookup needs a non-empty file path'));
      }
      const found = skeletonOf(records, { path: request.filePath, limit: request.limit });
      if (!found.ok) return found;
      return ok(found.value ?? { present: false });
    }
    default:
      // Unreachable through the type; a JavaScript caller can still send it.
      return err(appError(
        'INVALID_INPUT',
        'a structural query must be symbols, summary, callers, references, heritage, dependents, imports, callees or skeleton',
      ));
  }
}

/**
 * Answers one structural query from one stored generation, pinned for the whole call.
 *
 * The identity must already be stored: `runPinnedStructuralQuery` acquires the pin before it
 * reads, so "not indexed" and "belongs to another repository" are refusals from `acquire`, not
 * empty answers.
 */
export async function runStructuralQuery(
  input: RunStructuralQueryInput,
): Promise<Result<StructuralQueryAnswer>> {
  if (typeof input.request !== 'object' || input.request === null) {
    return err(appError('INVALID_INPUT', 'a structural query needs a request'));
  }
  if (!Number.isInteger(input.request.limit) || input.request.limit <= 0) {
    return err(appError('INVALID_INPUT', 'a structural query needs a positive integer limit'));
  }
  return runPinnedStructuralQuery({
    store: input.store,
    references: input.references,
    identity: input.identity,
    holder: input.holder,
    ...(input.paths === undefined ? {} : { paths: input.paths }),
    run: (evidence) => {
      if (input.overlay === undefined) return project(evidence.records, input.request);
      const merged = mergeStructuralOverlay({
        identity: input.identity,
        base: evidence.records,
        delta: input.overlay.delta,
        deletedPaths: input.overlay.deletedPaths,
      });
      return merged.ok ? project(merged.value, input.request) : merged;
    },
  });
}
