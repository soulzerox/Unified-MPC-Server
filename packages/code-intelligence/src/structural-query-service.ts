import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { runPinnedStructuralQuery } from './structural-pin.js';
import type { StructuralRecordStore } from './structural-record-store.js';
import type { StructuralReferenceHolder, StructuralReferenceRegistry } from './structural-retention.js';
import {
  findSymbols,
  repoSummary,
  type RepoSummary,
  type SymbolReport,
} from './structural-query.js';
import type { StructuralSymbolKind } from './structural-extractor.js';

/**
 * Slice 30 of the Code Intelligence subsystem (#131): the first production reader.
 *
 * Slice 29 built `runPinnedStructuralQuery` and nothing called it, so the reference registry it
 * writes was still a fact only tests could observe. This is the caller: one request in, one pure
 * projection out, run inside the pin so a guarded delete sees the read.
 *
 * The request is a closed set on purpose. Every query in `structural-query.ts` is already pure and
 * already implemented; exposing all of them here would add argument surface, not evidence, so this
 * slice carries the two whole-generation reads and leaves the path-scoped ones to the slice that
 * needs them.
 *
 * See `docs/superpowers/specs/2026-12-03-code-intelligence-slice-30-query-path-design.md`.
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
  | { readonly query: 'summary'; readonly limit: number };

export type StructuralQueryAnswer = SymbolReport | RepoSummary;

export interface RunStructuralQueryInput {
  readonly store: StructuralRecordStore;
  readonly references: StructuralReferenceRegistry;
  readonly identity: CanonicalSourceIdentity;
  readonly holder: StructuralReferenceHolder;
  readonly request: StructuralQueryRequest;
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
    default:
      // Unreachable through the type; a JavaScript caller can still send it.
      return err(appError('INVALID_INPUT', 'a structural query must be symbols or summary'));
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
    run: (evidence) => project(evidence.records, input.request),
  });
}
