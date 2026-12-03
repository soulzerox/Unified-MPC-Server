import type { RepoSummary, SymbolReport } from './structural-query.js';
import type { StructuralQueryRequest } from './structural-query-service.js';

/**
 * Slice 33 of the Code Intelligence subsystem (#131): the report shape shared by
 * the CLI and the MCP `code_query` tool.
 *
 * The CLI used to own this shape and the mapping from `SymbolReport | RepoSummary`
 * to it. `@unified-mpc/mcp-server` depends neither on `apps/cli` nor on this
 * package's barrel, so the shape moves here and is exported through a dedicated
 * subpath: a value import from the barrel would evaluate `structural-extractor.ts`
 * and its runtime `typescript` import inside the MCP process.
 */

/** The translator between a query request and its answer; shared so both callers agree. */
export const DEFAULT_STRUCTURAL_QUERY_LIMIT = 50;

export type StructuralQueryKind = 'symbols' | 'summary';

export interface StructuralSymbolLine {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
}

export interface StructuralQueryReport {
  readonly query: StructuralQueryKind;
  readonly generationId: string;
  /** Symbols only; empty for a summary. */
  readonly symbols: readonly StructuralSymbolLine[];
  readonly truncated: boolean;
  /** Symbols only: files whose parse failed, so the list may be short. */
  readonly unparsedPaths: readonly string[];
  /** The unparsed list was capped, so `unparsedCount` is not the whole set. */
  readonly unparsedTruncated: boolean;
  /** Summary only; zero for a symbols answer. */
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly unparsedCount: number;
  readonly languages: readonly { readonly language: string; readonly fileCount: number }[];
}

/**
 * Projects one stored-generation answer into the operator/MCP report.
 *
 * `request.query` is the discriminant; a summary answer is never mapped as a
 * symbol list, so a mismatched pair would be caught by the caller's own type.
 */
export function composeStructuralQueryReport(input: {
  readonly request: StructuralQueryRequest;
  readonly generationId: string;
  readonly answer: SymbolReport | RepoSummary;
}): StructuralQueryReport {
  if (input.request.query === 'summary') {
    const summary = input.answer as RepoSummary;
    return {
      query: 'summary',
      generationId: input.generationId,
      symbols: [],
      truncated: summary.truncated,
      unparsedPaths: [],
      // The summary counts every stored record, so its unparsed count is never capped.
      unparsedTruncated: false,
      fileCount: summary.fileCount,
      symbolCount: summary.symbolCount,
      unparsedCount: summary.unparsedCount,
      languages: summary.languages.map((entry) => ({ language: entry.language, fileCount: entry.fileCount })),
    };
  }
  const symbols = input.answer as SymbolReport;
  return {
    query: 'symbols',
    generationId: input.generationId,
    symbols: symbols.items.map((hit) => ({
      path: hit.path,
      name: hit.name,
      kind: hit.kind,
      startLine: hit.startLine,
    })),
    truncated: symbols.truncated,
    unparsedPaths: symbols.unparsedPaths,
    unparsedTruncated: symbols.unparsedTruncated,
    fileCount: 0,
    symbolCount: symbols.items.length,
    unparsedCount: symbols.unparsedPaths.length,
    languages: [],
  };
}
