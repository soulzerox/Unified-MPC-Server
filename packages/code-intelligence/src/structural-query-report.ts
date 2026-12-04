import type {
  CalleesAnswer,
  CallersReport,
  DependentsReport,
  HeritageReport,
  ImportsAnswer,
  ReferencesReport,
  RepoSummary,
  SkeletonAnswer,
  SymbolReport,
} from './structural-query.js';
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

export type StructuralQueryKind = 'symbols' | 'summary' | 'callers' | 'references' | 'heritage' | 'dependents' | 'imports' | 'callees' | 'skeleton';

export interface StructuralSymbolLine {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
}

export interface StructuralCallLine {
  readonly path: string;
  readonly startLine: number;
  /** Always `heuristic`: a stored callee name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface StructuralCalleeLine {
  readonly path: string;
  readonly callee: string;
  readonly startLine: number;
  /** Always `heuristic`: a stored callee name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface StructuralReferenceLine {
  readonly path: string;
  readonly startLine: number;
  /** Always `heuristic`: a stored name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface StructuralHeritageLine {
  readonly path: string;
  readonly relation: 'extends' | 'implements';
  readonly startLine: number;
  /** Always `heuristic`: a stored type name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface StructuralDependentLine {
  readonly path: string;
  readonly specifier: string;
  /** Always `heuristic`: a stored specifier is not a resolved import edge. */
  readonly resolution: 'heuristic';
}

export interface StructuralImportLine {
  readonly specifier: string;
  readonly kind: 'static' | 'dynamic' | 'require' | 're-export';
  readonly startLine: number;
  /** Always `heuristic`: a stored specifier is not a resolved import edge. */
  readonly resolution: 'heuristic';
}

export interface StructuralQueryReport {
  readonly query: StructuralQueryKind;
  readonly generationId: string;
  /** Symbols and skeleton: the symbol hits. Empty for every other kind. */
  readonly symbols: readonly StructuralSymbolLine[];
  readonly truncated: boolean;
  /**
   * Symbols, callers, dependents, references, heritage and skeleton: files whose parse failed,
   * so the list may be short. An imports or callees answer names its own file here when that
   * file failed to parse.
   */
  readonly unparsedPaths: readonly string[];
  /** The unparsed list was capped, so `unparsedCount` is not the whole set. */
  readonly unparsedTruncated: boolean;
  /** Summary only; zero for every other answer. */
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly unparsedCount: number;
  readonly languages: readonly { readonly language: string; readonly fileCount: number }[];
  /** Skeleton only: the language the extractor recorded for the queried file. */
  readonly language?: string;
  /** Callers only: the call sites, one per file and line. */
  readonly calls?: readonly StructuralCallLine[];
  /** Callers, references and heritage: files stored before that evidence was recorded. */
  readonly unrecordedPaths?: readonly string[];
  readonly unrecordedTruncated?: boolean;
  /** Heritage only: files whose clause names a supertype through an expression, so `heritage` may be short. */
  readonly unresolvedPaths?: readonly string[];
  readonly unresolvedTruncated?: boolean;
  /** Dependents only: the import hits whose stored specifier names the queried path, one per specifier. */
  readonly dependents?: readonly StructuralDependentLine[];
  /** Imports only: the imports stored for one file, in line order. */
  readonly imports?: readonly StructuralImportLine[];
  /**
   * Imports only. False when the generation holds no record for the queried path, so the
   * empty `imports` list means "nothing was stored for this file" (absent, skipped, or
   * generated before it existed), never "the file has no imports".
   */
  readonly importsPresent?: boolean;
  /**
   * Skeleton only. False when the generation holds no record for the queried path, so the
   * empty `symbols` list means "nothing was stored for this file", never "the file has no
   * symbols".
   */
  readonly skeletonPresent?: boolean;
  /** Callees only: the call sites of the queried file, in line order. */
  readonly callees?: readonly StructuralCalleeLine[];
  /**
   * Callees only. False when the generation predates call recording, so an empty `callees`
   * list means "not looked at", never "this file calls nothing".
   */
  readonly callsRecorded?: boolean;
  /**
   * Callees only. False when the generation holds no record for the queried path, so the
   * empty `callees` list means "nothing was stored for this file", never "no calls".
   */
  readonly calleesPresent?: boolean;
  /** References only: the files that mention the queried name, one per file. */
  readonly references?: readonly StructuralReferenceLine[];
  /** Heritage only: the clauses that extend or implement the queried type, one per clause. */
  readonly heritage?: readonly StructuralHeritageLine[];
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
  readonly answer: SymbolReport | RepoSummary | CallersReport | DependentsReport | ImportsAnswer | CalleesAnswer | SkeletonAnswer | ReferencesReport | HeritageReport;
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
  if (input.request.query === 'callers') {
    const callers = input.answer as CallersReport;
    return {
      query: 'callers',
      generationId: input.generationId,
      symbols: [],
      truncated: callers.truncated,
      unparsedPaths: callers.unparsedPaths,
      unparsedTruncated: callers.unparsedTruncated,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: callers.unparsedPaths.length,
      languages: [],
      calls: callers.items.map((hit) => ({ path: hit.path, startLine: hit.startLine, resolution: hit.resolution })),
      unrecordedPaths: callers.unrecordedPaths,
      unrecordedTruncated: callers.unrecordedTruncated,
    };
  }
  if (input.request.query === 'references') {
    const references = input.answer as ReferencesReport;
    return {
      query: 'references',
      generationId: input.generationId,
      symbols: [],
      truncated: references.truncated,
      unparsedPaths: references.unparsedPaths,
      unparsedTruncated: references.unparsedTruncated,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: references.unparsedPaths.length,
      languages: [],
      references: references.items.map((hit) => ({
        path: hit.path,
        startLine: hit.startLine,
        resolution: hit.resolution,
      })),
      unrecordedPaths: references.unrecordedPaths,
      unrecordedTruncated: references.unrecordedTruncated,
    };
  }
  if (input.request.query === 'heritage') {
    const heritage = input.answer as HeritageReport;
    return {
      query: 'heritage',
      generationId: input.generationId,
      symbols: [],
      truncated: heritage.truncated,
      unparsedPaths: heritage.unparsedPaths,
      unparsedTruncated: heritage.unparsedTruncated,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: heritage.unparsedPaths.length,
      languages: [],
      heritage: heritage.items.map((hit) => ({
        path: hit.path,
        relation: hit.relation,
        startLine: hit.startLine,
        resolution: hit.resolution,
      })),
      unrecordedPaths: heritage.unrecordedPaths,
      unrecordedTruncated: heritage.unrecordedTruncated,
      unresolvedPaths: heritage.unresolvedPaths,
      unresolvedTruncated: heritage.unresolvedTruncated,
    };
  }
  if (input.request.query === 'dependents') {
    const dependents = input.answer as DependentsReport;
    return {
      query: 'dependents',
      generationId: input.generationId,
      symbols: [],
      truncated: dependents.truncated,
      unparsedPaths: dependents.unparsedPaths,
      unparsedTruncated: dependents.unparsedTruncated,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: dependents.unparsedPaths.length,
      languages: [],
      dependents: dependents.items.map((hit) => ({
        path: hit.path,
        specifier: hit.specifier,
        resolution: hit.resolution,
      })),
    };
  }
  if (input.request.query === 'imports') {
    const imports = input.answer as ImportsAnswer;
    if ('present' in imports) {
      return {
        query: 'imports',
        generationId: input.generationId,
        symbols: [],
        truncated: false,
        unparsedPaths: [],
        unparsedTruncated: false,
        fileCount: 0,
        symbolCount: 0,
        unparsedCount: 0,
        languages: [],
        imports: [],
        importsPresent: false,
      };
    }
    return {
      query: 'imports',
      generationId: input.generationId,
      symbols: [],
      truncated: imports.truncated,
      // A single file, so a parse failure is that file's own: naming it keeps the list
      // honest without pretending it was a bounded page of skipped files.
      unparsedPaths: imports.parseError === undefined ? [] : [input.request.filePath],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: imports.parseError === undefined ? 0 : 1,
      languages: [],
      imports: imports.items.map((entry) => ({
        specifier: entry.specifier,
        kind: entry.kind,
        startLine: entry.startLine,
        resolution: 'heuristic',
      })),
      importsPresent: true,
    };
  }
  if (input.request.query === 'callees') {
    const callees = input.answer as CalleesAnswer;
    if ('present' in callees) {
      return {
        query: 'callees',
        generationId: input.generationId,
        symbols: [],
        truncated: false,
        unparsedPaths: [],
        unparsedTruncated: false,
        fileCount: 0,
        symbolCount: 0,
        unparsedCount: 0,
        languages: [],
        callees: [],
        calleesPresent: false,
      };
    }
    return {
      query: 'callees',
      generationId: input.generationId,
      symbols: [],
      truncated: callees.truncated,
      // A single file, so a parse failure is that file's own and cannot be a capped list.
      unparsedPaths: callees.parseError === undefined ? [] : [callees.path],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: callees.parseError === undefined ? 0 : 1,
      languages: [],
      callees: callees.items.map((hit) => ({
        path: callees.path,
        callee: hit.callee,
        startLine: hit.startLine,
        resolution: 'heuristic',
      })),
      callsRecorded: callees.callsRecorded,
      calleesPresent: true,
    };
  }
  if (input.request.query === 'skeleton') {
    const skeleton = input.answer as SkeletonAnswer;
    if ('present' in skeleton) {
      return {
        query: 'skeleton',
        generationId: input.generationId,
        symbols: [],
        truncated: false,
        unparsedPaths: [],
        unparsedTruncated: false,
        fileCount: 0,
        symbolCount: 0,
        unparsedCount: 0,
        languages: [],
        skeletonPresent: false,
      };
    }
    return {
      query: 'skeleton',
      generationId: input.generationId,
      symbols: skeleton.items.map((hit) => ({
        path: hit.path,
        name: hit.name,
        kind: hit.kind,
        startLine: hit.startLine,
      })),
      truncated: skeleton.truncated,
      // One file, so a parse failure is that file's own and cannot be a capped list.
      unparsedPaths: skeleton.parseError === undefined ? [] : [skeleton.path],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: skeleton.items.length,
      unparsedCount: skeleton.parseError === undefined ? 0 : 1,
      languages: [],
      language: skeleton.language,
      skeletonPresent: true,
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
