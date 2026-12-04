import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { STRUCTURAL_SOURCE_EXTENSION } from './structural-source-pattern.js';
import type {
  SourceStructuralRecord,
  StructuralImport,
  StructuralLanguage,
  StructuralSymbolKind,
} from './structural-extractor.js';

/**
 * Slice 3 of the Code Intelligence subsystem (#131): the query surface.
 *
 * A projection, not a second system. These functions take records the caller
 * already read from one stored generation, so every answer is attributable to the
 * extraction those records came from, and nothing here opens a database, reads a file, resolves an
 * edge or ranks a result. See
 * `docs/superpowers/specs/2026-11-28-code-intelligence-slice-3-query-design.md`.
 *
 * Three properties carry the slice:
 *
 * - bounded: every query takes a `limit` and says when it truncated, so a short
 *   answer is never mistaken for a complete one;
 * - deterministic: path (code unit), then line, then name — no locale, no score;
 * - honest: a file that failed to parse reports `parseError` instead of looking
 *   empty, and a specifier match is labelled `heuristic`, because slice 1 stores
 *   specifiers un-resolved.
 */

export const MAX_QUERY_LIMIT = 2_000;

export interface SymbolHit {
  readonly path: string;
  readonly name: string;
  readonly kind: StructuralSymbolKind;
  readonly container: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly exported: boolean;
}

export interface DependentHit {
  readonly path: string;
  readonly specifier: string;
  /** Always `heuristic`: matching an un-resolved specifier does not resolve it. */
  readonly resolution: 'heuristic';
}

export interface CallHit {
  readonly path: string;
  readonly startLine: number;
  /** Always `heuristic`: a stored callee name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface CallersReport {
  readonly items: readonly CallHit[];
  readonly truncated: boolean;
  /**
   * Files whose parse failed. The parser recovers, so these may carry call sites — but a
   * recovered tree can also have dropped some, so a hit here is "incomplete", not "safe".
   */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
  /**
   * Files stored before call sites were recorded: no call data at all.
   *
   * Empty `items` plus a non-empty list here is "not looked at", not "not called" — a
   * different statement from `unparsedPaths`, which was looked at and may be partial.
   */
  readonly unrecordedPaths: readonly string[];
  readonly unrecordedTruncated: boolean;
}

export interface HeritageHit {
  readonly path: string;
  readonly relation: 'extends' | 'implements';
  readonly startLine: number;
  /** Always `heuristic`: a stored type name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface HeritageReport {
  readonly items: readonly HeritageHit[];
  readonly truncated: boolean;
  /** Parse-failed files: their clause list may be short. */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
  /** Files stored before heritage was recorded: no clause data at all. */
  readonly unrecordedPaths: readonly string[];
  readonly unrecordedTruncated: boolean;
  /**
   * Files with a clause whose supertype had no written identifier (`extends mixin(Base)`),
   * so `items` may be missing a clause that does exist.
   */
  readonly unresolvedPaths: readonly string[];
  readonly unresolvedTruncated: boolean;
}

export interface FileOutline {
  readonly path: string;
  readonly language: StructuralLanguage;
  readonly symbols: readonly SymbolHit[];
  readonly imports: readonly StructuralImport[];
  /** Present when the file could not be parsed; the outline is then not complete. */
  readonly parseError?: string;
}

/**
 * One file's size in the repo map. Counts only: a map is for orientation, so it says
 * where the weight is without shipping the content again.
 */
export interface RepoMapEntry {
  readonly path: string;
  readonly language: StructuralLanguage;
  readonly symbols: number;
  readonly imports: number;
  /** Absent when the generation predates call recording, so no count was taken. */
  readonly calls?: number;
  /** Absent when the generation predates heritage recording, so no count was taken. */
  readonly heritage?: number;
  /** Absent when the generation predates reference recording, so no count was taken. */
  readonly references?: number;
  /**
   * True when a heritage clause had no written name, so `heritage` is a lower bound.
   * Absent means no such clause was seen; older generations have no flag at all.
   */
  readonly heritageUnresolved?: boolean;
  /**
   * Present when the file did not parse. Its counts are what a recovering parser saw, so
   * `symbols: 0` here means "unknown", not "an empty file".
   */
  readonly parseError?: string;
}

export interface RepoSummary {
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly unparsedCount: number;
  readonly languages: readonly { readonly language: StructuralLanguage; readonly fileCount: number; readonly symbolCount: number }[];
  readonly truncated: boolean;
  /** Heaviest files first: most symbols, then path. Bounded by the same `limit`. */
  readonly files: readonly RepoMapEntry[];
  readonly filesTruncated: boolean;
}

export interface QueryPage<T> {
  readonly items: readonly T[];
  readonly truncated: boolean;
}

/**
 * The files a lookup could not fully read, bounded by the same `limit` as its page.
 *
 * "Not found" and "could not look" are different answers: a parse failure means the list
 * may be short, so a lookup that scans many files carries this beside its items. A lookup
 * that answers about one file carries that file's own `parseError` instead, because a
 * single broken file is not a list.
 */
export interface UnparsedPage {
  /** Files whose parse failed; their contribution to `items` may be incomplete. */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
}

export interface SymbolReport extends QueryPage<SymbolHit>, UnparsedPage {}
export interface DependentsReport extends QueryPage<DependentHit>, UnparsedPage {}

export interface ImportsReport extends QueryPage<StructuralImport> {
  /** Present when the file could not be parsed; its import list may then be short. */
  readonly parseError?: string;
}

/**
 * What a stored generation can say about one file's imports. `undefined` from `importsOf`
 * means the generation holds no record for that path at all, so the caller must not present
 * an empty list as "this file imports nothing".
 */
export type ImportsAnswer = ImportsReport | { readonly present: false };

/** One file's bounded symbol skeleton, with the language the extractor recorded. */
export interface SkeletonReport extends QueryPage<SymbolHit> {
  readonly path: string;
  readonly language: StructuralLanguage;
  /** Present when the file could not be parsed; its symbol list may then be short. */
  readonly parseError?: string;
}

/**
 * What a stored generation can say about one file's skeleton. As with imports, `undefined`
 * means no record for that path, not an empty file.
 */
export type SkeletonAnswer = SkeletonReport | { readonly present: false };

export interface SymbolQuery {
  readonly name?: string;
  readonly kind?: StructuralSymbolKind;
  readonly exported?: boolean;
  readonly pathPrefix?: string;
  readonly limit: number;
}

export interface OutlineQuery {
  readonly path: string;
}

export interface ReferenceHit {
  readonly path: string;
  readonly startLine: number;
  /** Always `heuristic`: a stored name is not a resolved declaration. */
  readonly resolution: 'heuristic';
}

export interface ReferencesReport {
  readonly items: readonly ReferenceHit[];
  readonly truncated: boolean;
  /** Parse-failed files: their name list may be short. */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
  /** Files stored before references were recorded: no name data at all. */
  readonly unrecordedPaths: readonly string[];
  readonly unrecordedTruncated: boolean;
}

export interface HeritageQuery {
  /** The named type, exactly as the extractor recorded it (final identifier). */
  readonly name: string;
  readonly limit: number;
}

export interface ReferencesQuery {
  /** The identifier, exactly as written. */
  readonly name: string;
  readonly limit: number;
}

export interface CalleesQuery {
  /** Repo-relative path whose call sites to list. */
  readonly path: string;
  readonly limit: number;
}

export interface CallersQuery {
  /** The called name, exactly as the extractor recorded it (final identifier). */
  readonly name: string;
  readonly limit: number;
}

export interface PathQuery {
  readonly path: string;
  readonly limit: number;
}

export interface SummaryQuery {
  readonly limit: number;
}

const SYMBOL_KINDS = new Set<StructuralSymbolKind>([
  'class',
  'function',
  'method',
  'interface',
  'type',
  'enum',
  'const',
  'variable',
]);

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function validateLimit(limit: unknown): Result<number> {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    return invalid(`a structural query needs an integer limit between 1 and ${MAX_QUERY_LIMIT}`);
  }
  return ok(limit);
}

/** Records arrive sorted by the store; an array a caller built may not be. */
function byPath(records: readonly StructuralRecordView[]): readonly StructuralRecordView[] {
  return [...records].sort((left, right) => compareCodeUnit(left.path, right.path));
}

/** Code-unit order, so the answer does not depend on the process locale. */
function compareCodeUnit(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** What a heritage lookup needs; narrower than the shared view so a caller can pass less. */
export type HeritageRecordView = Pick<SourceStructuralRecord, 'path' | 'heritage' | 'heritageUnresolved' | 'parseError'>;

/** What a reference lookup needs; narrower than the shared view so a caller can pass less. */
export type ReferenceRecordView = Pick<SourceStructuralRecord, 'path' | 'references' | 'parseError'>;

/** What a caller lookup needs; narrower than the shared view so a caller can pass less. */
export type CallableRecordView = Pick<SourceStructuralRecord, 'path' | 'calls' | 'parseError'>;

/** The subset every query reads; a stored record satisfies it. Exported so a caller can name it. */
export type StructuralRecordView = Pick<
  SourceStructuralRecord,
  'path' | 'language' | 'symbols' | 'imports' | 'calls' | 'heritage' | 'heritageUnresolved' | 'references' | 'parseError'
>;

function hitsOf(records: readonly StructuralRecordView[], matches: (record: StructuralRecordView) => boolean): SymbolHit[] {
  const hits: SymbolHit[] = [];
  for (const record of byPath(records)) {
    if (!matches(record)) continue;
    const symbols = [...record.symbols]
      .sort((left, right) => left.startLine - right.startLine || compareCodeUnit(left.name, right.name))
      .map((symbol): SymbolHit => ({
        path: record.path,
        name: symbol.name,
        kind: symbol.kind,
        container: symbol.container,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        exported: symbol.exported,
      }));
    hits.push(...symbols);
  }
  return hits;
}

function paginate<T>(items: readonly T[], limit: number): QueryPage<T> {
  return items.length > limit
    ? { items: items.slice(0, limit), truncated: true }
    : { items, truncated: false };
}

/** The bounded pair of fields a multi-file answer carries when it may have read a broken file. */
function boundedUnparsed(paths: readonly string[], limit: number): UnparsedPage {
  const page = paginate(paths, limit);
  return { unparsedPaths: page.items, unparsedTruncated: page.truncated };
}

/**
 * The files a scan saw whose parse failed, in path order and bounded.
 *
 * `accepts` narrows by *file identity* only — the `pathPrefix` a lookup scoped itself to,
 * or the queried path a dependent lookup already excludes from its items. It never
 * narrows by symbol name, kind or exported flag: an unparsed file's symbols are unknown,
 * so `pathPrefix: 'src/'` cannot be short because `other/c.ts` failed to parse, while a
 * broken `src/b.ts` is still reported even when the name filter excludes it.
 */
function unparsedPage(
  records: readonly StructuralRecordView[],
  limit: number,
  accepts: (record: StructuralRecordView) => boolean,
): UnparsedPage {
  return boundedUnparsed(
    byPath(records)
      .filter((record) => record.parseError !== undefined && accepts(record))
      .map((record) => record.path),
    limit,
  );
}

/** Symbols whose name, kind, exported flag and path match every supplied filter. */
export function findSymbols(records: readonly StructuralRecordView[], query: SymbolQuery): Result<SymbolReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (query.name !== undefined && typeof query.name !== 'string') {
    return invalid('structural query name must be a string');
  }
  if (query.exported !== undefined && typeof query.exported !== 'boolean') {
    return invalid('structural query exported must be a boolean');
  }
  if (query.kind !== undefined && !SYMBOL_KINDS.has(query.kind)) {
    return invalid(`structural query kind ${String(query.kind)} is not a symbol kind`);
  }
  if (query.pathPrefix !== undefined
    && (typeof query.pathPrefix !== 'string' || query.pathPrefix.length === 0)) {
    return invalid('structural query pathPrefix must be a non-empty string');
  }

  const inScope = (record: StructuralRecordView): boolean =>
    query.pathPrefix === undefined || record.path.startsWith(query.pathPrefix);
  const hits = hitsOf(records, inScope)
    .filter((hit) => (query.name === undefined || hit.name === query.name)
      && (query.kind === undefined || hit.kind === query.kind)
      && (query.exported === undefined || hit.exported === query.exported));
  return ok({ ...paginate(hits, limit.value), ...unparsedPage(records, limit.value, inScope) });
}

/** Exact, case-sensitive definitions. A prefix or a substring is not a definition. */
export function definitionsOf(
  records: readonly StructuralRecordView[],
  query: { readonly name: string; readonly limit: number },
): Result<SymbolReport> {
  if (typeof query.name !== 'string' || query.name.length === 0) {
    return invalid('a definition lookup needs a non-empty name');
  }
  return findSymbols(records, { name: query.name, limit: query.limit });
}

/** One file's symbols and imports, or `undefined` when the records do not carry it. */
export function outlineOf(records: readonly StructuralRecordView[], query: OutlineQuery): Result<FileOutline | undefined> {
  if (typeof query.path !== 'string' || query.path.length === 0) {
    return invalid('a file outline needs a path');
  }
  const record = byPath(records).find((entry) => entry.path === query.path);
  if (record === undefined) return ok(undefined);

  const symbols = [...record.symbols]
    .sort((left, right) => left.startLine - right.startLine || compareCodeUnit(left.name, right.name))
    .map((symbol): SymbolHit => ({
      path: record.path,
      name: symbol.name,
      kind: symbol.kind,
      container: symbol.container,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      exported: symbol.exported,
    }));
  const imports = [...record.imports].sort((left, right) => left.startLine - right.startLine);
  return ok({
    path: record.path,
    language: record.language,
    symbols,
    imports,
    ...(record.parseError === undefined ? {} : { parseError: record.parseError }),
  });
}

/**
 * One file's symbol skeleton, bounded like every other answer.
 *
 * `outlineOf` returns every symbol of a file, so exposing it directly would let one large
 * file answer unbounded. The skeleton keeps the outline's language and parse failure and
 * pages the symbols instead.
 */
export function skeletonOf(
  records: readonly StructuralRecordView[],
  query: PathQuery,
): Result<SkeletonReport | undefined> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  const outline = outlineOf(records, { path: query.path });
  if (!outline.ok) return outline;
  if (outline.value === undefined) return ok(undefined);
  return ok({
    path: outline.value.path,
    language: outline.value.language,
    ...paginate(outline.value.symbols, limit.value),
    ...(outline.value.parseError === undefined ? {} : { parseError: outline.value.parseError }),
  });
}

/** One file's imports in line order. */
export function importsOf(
  records: readonly StructuralRecordView[],
  query: PathQuery,
): Result<ImportsReport | undefined> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  const outline = outlineOf(records, { path: query.path });
  if (!outline.ok) return outline;
  if (outline.value === undefined) return ok(undefined);
  return ok({
    ...paginate(outline.value.imports, limit.value),
    ...(outline.value.parseError === undefined ? {} : { parseError: outline.value.parseError }),
  });
}

/**
 * Files whose stored, un-resolved specifier names `path`.
 *
 * `./b.js` is not resolved to `b.ts` here: slice 1 stores the specifier as written,
 * and claiming a resolution needs the provenance levels #131 names. Every hit is
 * therefore `heuristic`, and the caller must treat it as a lead, not a proof.
 */
export function dependentsOf(records: readonly StructuralRecordView[], query: PathQuery): Result<DependentsReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (typeof query.path !== 'string' || query.path.length === 0) {
    return invalid('a dependent lookup needs a path');
  }

  const hits: DependentHit[] = [];
  for (const record of byPath(records)) {
    if (record.path === query.path) continue;
    for (const imported of [...record.imports].sort((left, right) => left.startLine - right.startLine)) {
      if (!specifierNames(imported.specifier, query.path)) continue;
      hits.push({ path: record.path, specifier: imported.specifier, resolution: 'heuristic' });
    }
  }
  // The target itself is excluded from `items`, so its own parse failure cannot make
  // this list short: it is not a candidate dependent.
  return ok({
    ...paginate(hits, limit.value),
    ...unparsedPage(records, limit.value, (record) => record.path !== query.path),
  });
}

export interface CalleeHit {
  /** The called name as written; see `StructuralCall`. */
  readonly callee: string;
  readonly startLine: number;
}

export interface CalleesReport {
  readonly path: string;
  readonly items: readonly CalleeHit[];
  readonly truncated: boolean;
  /**
   * False when the generation predates call recording, so `items` is empty because
   * nothing was looked at, not because the file calls nothing.
   */
  readonly callsRecorded: boolean;
  /**
   * Present when the file could not be parsed. The parser recovers, so `items` can still
   * hold calls — but the list may be short, and a caller must not read it as complete.
   */
  readonly parseError?: string;
}

/**
 * What a stored generation can say about one file's calls. As with imports, `undefined`
 * means no record for that path, not a file that calls nothing.
 */
export type CalleesAnswer = CalleesReport | { readonly present: false };

/**
 * The call sites of one file, which is the other half of `callersOf`.
 *
 * `undefined` means the generation does not carry that path at all, so "no such file"
 * stays distinguishable from "a file that calls nothing".
 */
export function calleesOf(
  records: readonly CallableRecordView[],
  query: CalleesQuery,
): Result<CalleesReport | undefined> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (typeof query.path !== 'string' || query.path.length === 0) {
    return invalid('a callee lookup needs a path');
  }

  const record = records.find((entry) => entry.path === query.path);
  if (record === undefined) return ok(undefined);
  if (record.calls === undefined) {
    return ok({
      path: query.path,
      items: [],
      truncated: false,
      callsRecorded: false,
      ...(record.parseError === undefined ? {} : { parseError: record.parseError }),
    });
  }
  const items = [...record.calls]
    .sort((left, right) => left.startLine - right.startLine || compareCodeUnit(left.callee, right.callee))
    .map((call): CalleeHit => ({ callee: call.callee, startLine: call.startLine }));
  const page = paginate(items, limit.value);
  return ok({
    path: query.path,
    items: page.items,
    truncated: page.truncated,
    callsRecorded: true,
    ...(record.parseError === undefined ? {} : { parseError: record.parseError }),
  });
}

/**
 * Files that mention `name`, at the first line each mentions it.
 *
 * Exact on the stored name, so `Base` does not match `Base2`. A hit is a lead, not a
 * resolved reference: the extractor records the name as written and does not resolve
 * shadowing, so `resolution` is always `heuristic`. One hit per file, because the record
 * keeps one entry per name.
 */
export function referencesOf(
  records: readonly ReferenceRecordView[],
  query: ReferencesQuery,
): Result<ReferencesReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (typeof query.name !== 'string' || query.name.length === 0) {
    return invalid('a reference lookup needs a name');
  }

  const hits: ReferenceHit[] = [];
  const unparsed: string[] = [];
  const unrecorded: string[] = [];
  const ordered = [...records].sort((left, right) => compareCodeUnit(left.path, right.path));
  for (const record of ordered) {
    if (record.parseError !== undefined) unparsed.push(record.path);
    if (record.references === undefined) {
      unrecorded.push(record.path);
      continue;
    }
    const match = record.references.find((reference) => reference.name === query.name);
    if (match === undefined) continue;
    hits.push({ path: record.path, startLine: match.startLine, resolution: 'heuristic' });
  }
  const page = paginate(hits, limit.value);
  const unrecordedPage = paginate(unrecorded, limit.value);
  return ok({
    items: page.items,
    truncated: page.truncated,
    ...boundedUnparsed(unparsed, limit.value),
    unrecordedPaths: unrecordedPage.items,
    unrecordedTruncated: unrecordedPage.truncated,
  });
}

/**
 * Declarations that extend or implement `name`.
 *
 * `extends` and `implements` are kept apart in each hit, because a subclass and an
 * implementation of an interface are different claims about a type. Matching is exact on
 * the stored name, so `Base` does not match `Base2`.
 */
export function heritageOf(
  records: readonly HeritageRecordView[],
  query: HeritageQuery,
): Result<HeritageReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (typeof query.name !== 'string' || query.name.length === 0) {
    return invalid('a heritage lookup needs a name');
  }

  const hits: HeritageHit[] = [];
  const unparsed: string[] = [];
  const unrecorded: string[] = [];
  const unresolved: string[] = [];
  const ordered = [...records].sort((left, right) => compareCodeUnit(left.path, right.path));
  for (const record of ordered) {
    if (record.parseError !== undefined) unparsed.push(record.path);
    if (record.heritageUnresolved === true) unresolved.push(record.path);
    if (record.heritage === undefined) {
      unrecorded.push(record.path);
      continue;
    }
    for (const clause of [...record.heritage].sort(
      (left, right) => left.startLine - right.startLine || compareCodeUnit(left.name, right.name),
    )) {
      if (clause.name !== query.name) continue;
      hits.push({
        path: record.path,
        relation: clause.relation,
        startLine: clause.startLine,
        resolution: 'heuristic',
      });
    }
  }
  const page = paginate(hits, limit.value);
  const unrecordedPage = paginate(unrecorded, limit.value);
  const unresolvedPage = paginate(unresolved, limit.value);
  return ok({
    items: page.items,
    truncated: page.truncated,
    ...boundedUnparsed(unparsed, limit.value),
    unrecordedPaths: unrecordedPage.items,
    unrecordedTruncated: unrecordedPage.truncated,
    unresolvedPaths: unresolvedPage.items,
    unresolvedTruncated: unresolvedPage.truncated,
  });
}

/** Call sites of `name`, one per file and line, labelled heuristic. */
export function callersOf(records: readonly CallableRecordView[], query: CallersQuery): Result<CallersReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (typeof query.name !== 'string' || query.name.length === 0) {
    return invalid('a caller lookup needs a name');
  }

  const hits: CallHit[] = [];
  const unparsed: string[] = [];
  const unrecorded: string[] = [];
  const ordered = [...records].sort((left, right) => compareCodeUnit(left.path, right.path));
  for (const record of ordered) {
    if (record.parseError !== undefined) unparsed.push(record.path);
    if (record.calls === undefined) {
      unrecorded.push(record.path);
      continue;
    }
    for (const call of [...record.calls].sort((left, right) => left.startLine - right.startLine)) {
      if (call.callee !== query.name) continue;
      hits.push({ path: record.path, startLine: call.startLine, resolution: 'heuristic' });
    }
  }
  const page = paginate(hits, limit.value);
  const unrecordedPage = paginate(unrecorded, limit.value);
  return ok({
    items: page.items,
    truncated: page.truncated,
    ...boundedUnparsed(unparsed, limit.value),
    unrecordedPaths: unrecordedPage.items,
    unrecordedTruncated: unrecordedPage.truncated,
  });
}

/** Counts per language, with unparsed files kept distinct from files without symbols. */
export function repoSummary(records: readonly StructuralRecordView[], query: SummaryQuery): Result<RepoSummary> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;

  const byLanguage = new Map<StructuralLanguage, { fileCount: number; symbolCount: number }>();
  const files: RepoMapEntry[] = [];
  let symbolCount = 0;
  let unparsedCount = 0;
  for (const record of byPath(records)) {
    symbolCount += record.symbols.length;
    if (record.parseError !== undefined) unparsedCount += 1;
    files.push({
      path: record.path,
      language: record.language,
      symbols: record.symbols.length,
      imports: record.imports.length,
      ...(record.calls === undefined ? {} : { calls: record.calls.length }),
      ...(record.heritage === undefined ? {} : { heritage: record.heritage.length }),
      ...(record.references === undefined ? {} : { references: record.references.length }),
      ...(record.heritageUnresolved === true ? { heritageUnresolved: true } : {}),
      ...(record.parseError === undefined ? {} : { parseError: record.parseError }),
    });
    const entry = byLanguage.get(record.language) ?? { fileCount: 0, symbolCount: 0 };
    byLanguage.set(record.language, {
      fileCount: entry.fileCount + 1,
      symbolCount: entry.symbolCount + record.symbols.length,
    });
  }

  const languages = [...byLanguage]
    .map(([language, counts]) => ({ language, ...counts }))
    .sort((left, right) => compareCodeUnit(left.language, right.language));
  const page = paginate(languages, limit.value);
  const filesPage = paginate(
    files.sort((left, right) => right.symbols - left.symbols || compareCodeUnit(left.path, right.path)),
    limit.value,
  );
  return ok({
    fileCount: records.length,
    symbolCount,
    unparsedCount,
    languages: page.items,
    truncated: page.truncated,
    files: filesPage.items,
    filesTruncated: filesPage.truncated,
  });
}

/**
 * Whether a stored specifier names `path` without resolving it.
 *
 * A relative specifier is compared by suffix after dropping `./` and any `../`
 * segments it is relative to, and an extension-less specifier also matches the eight
 * extensions a source can live under. Both rules are guesses, which is
 * why the hit is labelled heuristic.
 */
function specifierNames(specifier: string, target: string): boolean {
  const normalised = specifier.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '');
  if (normalised.length === 0) return false;
  const specifierStem = normalised.replace(STRUCTURAL_SOURCE_EXTENSION, '');
  const targetStem = target.replace(STRUCTURAL_SOURCE_EXTENSION, '');
  if (normalised === target || normalised === targetStem) return true;
  if (specifierStem === target || specifierStem === targetStem) return true;
  // A specifier may be written relative to its own directory, so a suffix match
  // against the repo-relative target is the closest a guess can get.
  return target.endsWith(`/${normalised}`) || targetStem.endsWith(`/${specifierStem}`);
}

export interface ImpactQuery {
  /** Repo-relative paths whose change the caller wants to understand. */
  readonly changedPaths: readonly string[];
  /** Per-list bound: targets, each target's symbols, each target's dependents, missing paths. */
  readonly limit: number;
}

export interface ImpactTarget {
  readonly path: string;
  /** Definitions the changed file carries, so a caller can name what moved. */
  readonly symbols: readonly SymbolHit[];
  readonly symbolsTruncated: boolean;
  /** Files whose stored specifier names this path. One entry per file, not per import. */
  readonly dependents: readonly DependentHit[];
  readonly dependentsTruncated: boolean;
  /** Present when the changed file could not be parsed; its symbol list is then partial. */
  readonly parseError?: string;
}

export interface ImpactReport {
  /**
   * Always `imports-only`: slice 1 stores symbols and un-resolved specifiers, not
   * call/reference/extends edges, so this is not a transitive blast radius and does
   * not claim to be one.
   */
  readonly basis: 'imports-only';
  readonly targets: readonly ImpactTarget[];
  /** Changed paths the records do not carry, so the caller knows the picture is partial. */
  readonly missingPaths: readonly string[];
  readonly truncated: boolean;
  /**
   * Files that failed to parse while the dependent scan read them, so a target's
   * `dependents` list may be short. Same meaning as `UnparsedPage`.
   */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
}

/**
 * Bounded impact for a set of changed files, using only what slice 1 stored.
 *
 * The useful question a pre-edit or review flow asks is "what is around this change".
 * This answers the part the records can support — the changed file's definitions and
 * the files that import it — and says `imports-only` instead of implying callers,
 * references or a transitive closure that would need edge resolution.
 *
 * One hop, no depth, no ranking: a dependent is a lead, like `dependentsOf`.
 */
export function impactOf(records: readonly StructuralRecordView[], query: ImpactQuery): Result<ImpactReport> {
  const limit = validateLimit(query.limit);
  if (!limit.ok) return limit;
  if (!Array.isArray(query.changedPaths)) return invalid('impact needs a list of changed paths');
  if (query.changedPaths.length === 0) return invalid('impact needs at least one changed path');
  for (const path of query.changedPaths) {
    if (typeof path !== 'string' || path.length === 0) {
      return invalid('every changed path must be a non-empty string');
    }
  }

  const changed = [...new Set(query.changedPaths)].sort(compareCodeUnit);
  const targets: ImpactTarget[] = [];
  const missingPaths: string[] = [];
  const unparsed = new Set<string>();
  let unparsedTruncated = false;

  for (const path of changed) {
    const outline = outlineOf(records, { path });
    if (!outline.ok) return outline;
    if (outline.value === undefined) {
      missingPaths.push(path);
      continue;
    }

    // Read to the hard ceiling, then dedupe, then page: paging first would spend the
    // budget on repeated specifiers from one file and drop a distinct file that fits.
    const dependents = dependentsOf(records, { path, limit: MAX_QUERY_LIMIT });
    if (!dependents.ok) return dependents;
    const seen = new Set<string>();
    const distinct: DependentHit[] = [];
    for (const hit of dependents.value.items) {
      if (seen.has(hit.path)) continue;
      seen.add(hit.path);
      distinct.push(hit);
    }
    const unique = paginate(distinct, limit.value);
    const dependentsTruncated = dependents.value.truncated || unique.truncated;
    for (const blindSpot of dependents.value.unparsedPaths) unparsed.add(blindSpot);
    // The inner scan is capped at the hard ceiling, so its own cut must surface here too.
    unparsedTruncated ||= dependents.value.unparsedTruncated;

    const symbols = paginate(outline.value.symbols, limit.value);
    targets.push({
      path,
      symbols: symbols.items,
      symbolsTruncated: symbols.truncated,
      dependents: unique.items,
      dependentsTruncated,
      ...(outline.value.parseError === undefined ? {} : { parseError: outline.value.parseError }),
    });
  }

  const boundedTargets = paginate(targets, limit.value);
  const boundedMissing = paginate(missingPaths, limit.value);
  const unparsedBounded = boundedUnparsed([...unparsed].sort(compareCodeUnit), limit.value);
  return ok({
    basis: 'imports-only',
    targets: boundedTargets.items,
    missingPaths: boundedMissing.items,
    truncated: boundedTargets.truncated || boundedMissing.truncated,
    unparsedPaths: unparsedBounded.unparsedPaths,
    unparsedTruncated: unparsedBounded.unparsedTruncated || unparsedTruncated,
  });
}
