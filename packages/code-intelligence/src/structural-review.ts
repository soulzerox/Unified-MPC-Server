import { appError, err, ok, type Result } from '@unified-mpc/domain';

import { STRUCTURAL_SOURCE_EXTENSION } from './structural-source-pattern.js';
import type { StructuralPathChange, StructuralChangeSet } from './structural-diff.js';
import {
  MAX_QUERY_LIMIT,
  callersOf,
  dependentsOf,
  findSymbols,
} from './structural-query.js';
import type { SourceStructuralRecord, StructuralSymbol, StructuralSymbolKind } from './structural-extractor.js';

/**
 * Slice 53 of the Code Intelligence subsystem (#131): review-side structural evidence.
 *
 * The change set is the seam. `diffStructuralGenerations` already answers which paths moved
 * between two stored generations, and `code_impact` already consumes it. This module takes
 * that same change set and the two generations it came from, so a reviewer can ask what the
 * stored evidence knows about the change without a second diff, a tree read or a new scan.
 *
 * Three answers per changed path, each bounded and each honest about what it cannot see:
 * the symbols that appeared, vanished or moved; the code that imports, calls or redefines
 * them; and the test-convention files that most likely cover them. Every relation is one
 * hop and a lead, exactly as the primitives this composes already say.
 */

export type ReviewRelation = 'imports' | 'calls' | 'same-name-definition' | 'likely-test';

/** Why a test-convention file is a lead, kept apart so a naming guess never reads as a call. */
export type ReviewTestBasis = 'imports' | 'calls' | 'path-convention';

export interface ReviewSymbolChange {
  readonly path: string;
  /**
   * `moved` means the stored range moved; it is not a body edit, which stored records
   * cannot see. `export-changed` is the same identity with a different `exported` flag.
   */
  readonly change: 'added' | 'removed' | 'moved' | 'export-changed';
  readonly name: string;
  readonly kind: StructuralSymbolKind;
  readonly container: string;
  /** The head value, or the base value for `removed`. */
  readonly exported: boolean;
  /** Present for `moved`: the stored range before and after. */
  readonly from?: { readonly startLine: number; readonly endLine: number };
  readonly to?: { readonly startLine: number; readonly endLine: number };
}

export interface ReviewRelatedHit {
  readonly path: string;
  readonly relation: ReviewRelation;
  /**
   * The import specifier, the called name, the shared symbol name, or a `ReviewTestBasis`
   * for `likely-test`. Never a resolved edge.
   */
  readonly detail: string;
  /** 1-based call line for `calls`; absent when the relation is file-scoped. */
  readonly line?: number;
}

export interface ReviewTarget {
  readonly path: string;
  readonly change: StructuralPathChange['change'];
  readonly symbolChanges: readonly ReviewSymbolChange[];
  readonly symbolChangesTruncated: boolean;
  /** One bounded list of leads, ordered by path, relation, detail then line. */
  readonly related: readonly ReviewRelatedHit[];
  readonly relatedTruncated: boolean;
  /**
   * Present when the head record, or the base record a modified or removed path was
   * compared against, could not be parsed. A broken head makes the listed symbols
   * partial; a broken base makes the change set's base side partial.
   */
  readonly parseError?: string;
}

export interface ReviewEvidenceReport {
  readonly targets: readonly ReviewTarget[];
  /** True when the change set itself was cut, so some changed paths are not targets here. */
  readonly truncated: boolean;
  /** Changed paths with no head record (a removed file); their symbols came from the base. */
  readonly missingPaths: readonly string[];
  readonly missingTruncated: boolean;
  /** Files that failed to parse while the relations were scanned, so a list may be short. */
  readonly unparsedPaths: readonly string[];
  readonly unparsedTruncated: boolean;
  /** Files whose generation predates call-site recording; an empty caller list is not proof. */
  readonly callsUnrecordedPaths: readonly string[];
  readonly callsUnrecordedTruncated: boolean;
}

export interface ReviewEvidenceInput {
  /** The base generation's records, exactly as the change set compared them. */
  readonly base: readonly SourceStructuralRecord[];
  /** The head generation's records, exactly as the change set compared them. */
  readonly head: readonly SourceStructuralRecord[];
  /** The authoritative change set; this module never parses a diff. */
  readonly changeSet: StructuralChangeSet;
  readonly limit: number;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function compareCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function paginate<T>(items: readonly T[], limit: number): { readonly items: readonly T[]; readonly truncated: boolean } {
  return items.length > limit ? { items: items.slice(0, limit), truncated: true } : { items, truncated: false };
}

function symbolIdentity(symbol: StructuralSymbol): string {
  return `${symbol.kind}\u0000${symbol.container}\u0000${symbol.name}`;
}

function byPath(records: readonly SourceStructuralRecord[]): readonly SourceStructuralRecord[] {
  return [...records].sort((left, right) => compareCodeUnit(left.path, right.path));
}

function recordFor(records: readonly SourceStructuralRecord[], path: string): SourceStructuralRecord | undefined {
  return records.find((record) => record.path === path);
}

function changeOf(
  path: string,
  change: 'added' | 'removed' | 'export-changed',
  symbol: StructuralSymbol,
): ReviewSymbolChange {
  return {
    path,
    change,
    name: symbol.name,
    kind: symbol.kind,
    container: symbol.container,
    exported: symbol.exported,
  };
}

/**
 * Symbol identity changes between two records of one path.
 *
 * Identities are matched as multisets: a file may define the same name in two containers,
 * and a count that fell by one is one removal, not "unchanged because the name exists".
 */
function symbolChangesOf(
  path: string,
  base: SourceStructuralRecord | undefined,
  head: SourceStructuralRecord | undefined,
): ReviewSymbolChange[] {
  const order = (left: StructuralSymbol, right: StructuralSymbol): number =>
    compareCodeUnit(symbolIdentity(left), symbolIdentity(right)) || left.startLine - right.startLine;
  const baseSymbols = [...(base?.symbols ?? [])].sort(order);
  const headSymbols = [...(head?.symbols ?? [])].sort(order);
  const changes: ReviewSymbolChange[] = [];

  let baseIndex = 0;
  let headIndex = 0;
  while (baseIndex < baseSymbols.length && headIndex < headSymbols.length) {
    const before = baseSymbols[baseIndex]!;
    const after = headSymbols[headIndex]!;
    const position = compareCodeUnit(symbolIdentity(before), symbolIdentity(after));
    if (position < 0) {
      changes.push(changeOf(path, 'removed', before));
      baseIndex += 1;
      continue;
    }
    if (position > 0) {
      changes.push(changeOf(path, 'added', after));
      headIndex += 1;
      continue;
    }
    if (before.startLine !== after.startLine || before.endLine !== after.endLine) {
      changes.push({
        path,
        change: 'moved',
        name: after.name,
        kind: after.kind,
        container: after.container,
        exported: after.exported,
        from: { startLine: before.startLine, endLine: before.endLine },
        to: { startLine: after.startLine, endLine: after.endLine },
      });
    }
    if (before.exported !== after.exported) {
      changes.push(changeOf(path, 'export-changed', after));
    }
    baseIndex += 1;
    headIndex += 1;
  }
  for (; baseIndex < baseSymbols.length; baseIndex += 1) {
    changes.push(changeOf(path, 'removed', baseSymbols[baseIndex]!));
  }
  for (; headIndex < headSymbols.length; headIndex += 1) {
    changes.push(changeOf(path, 'added', headSymbols[headIndex]!));
  }
  return changes.sort((left, right) =>
    compareCodeUnit(left.name, right.name)
    || compareCodeUnit(left.kind, right.kind)
    || compareCodeUnit(left.container, right.container)
    || compareCodeUnit(left.change, right.change));
}

const TEST_PATH = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[^/]+$/i;

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** The test-convention siblings of a source path, in the same directory or an `__tests__` one. */
function testConventionPaths(path: string): readonly string[] {
  const slash = path.lastIndexOf('/');
  const directory = slash === -1 ? '' : path.slice(0, slash);
  const fileName = slash === -1 ? path : path.slice(slash + 1);
  const stem = fileName.replace(STRUCTURAL_SOURCE_EXTENSION, '');
  const extension = fileName.slice(stem.length);
  if (extension.length === 0 || stem.length === 0) return [];
  const prefix = directory.length === 0 ? '' : `${directory}/`;
  return [
    `${prefix}${stem}.test${extension}`,
    `${prefix}${stem}.spec${extension}`,
    `${prefix}__tests__/${stem}.test${extension}`,
    `${prefix}__tests__/${stem}.spec${extension}`,
  ];
}

function relationRank(relation: ReviewRelation): number {
  switch (relation) {
    case 'imports': return 0;
    case 'calls': return 1;
    case 'same-name-definition': return 2;
    case 'likely-test': return 3;
  }
}

function sortRelated(hits: readonly ReviewRelatedHit[]): ReviewRelatedHit[] {
  return [...hits].sort((left, right) =>
    compareCodeUnit(left.path, right.path)
    || relationRank(left.relation) - relationRank(right.relation)
    || compareCodeUnit(left.detail, right.detail)
    || (left.line ?? 0) - (right.line ?? 0));
}

interface RelatedScan {
  readonly hits: readonly ReviewRelatedHit[];
  readonly truncated: boolean;
  readonly unparsed: ReadonlySet<string>;
  readonly unparsedTruncated: boolean;
  readonly unrecorded: ReadonlySet<string>;
  readonly unrecordedTruncated: boolean;
}

/**
 * One hop of relations for a target path, from the head generation only.
 *
 * A removed path is scanned against the head on purpose: a file that still imports it, or a
 * call site that still names a symbol it no longer defines, is exactly what a review wants
 * to see. `names` are the symbols the change touches, so a caller of an unchanged symbol is
 * not dragged in as if it were affected.
 */
function relatedOf(
  path: string,
  head: readonly SourceStructuralRecord[],
  names: readonly string[],
  limit: number,
): Result<RelatedScan> {
  const hits: ReviewRelatedHit[] = [];
  const unparsed = new Set<string>();
  const unrecorded = new Set<string>();
  let truncated = false;
  let unparsedTruncated = false;
  let unrecordedTruncated = false;

  const dependents = dependentsOf(head, { path, limit });
  if (!dependents.ok) return dependents;
  for (const hit of dependents.value.items) {
    hits.push({ path: hit.path, relation: 'imports', detail: hit.specifier });
  }
  truncated ||= dependents.value.truncated;
  for (const blindSpot of dependents.value.unparsedPaths) unparsed.add(blindSpot);
  unparsedTruncated ||= dependents.value.unparsedTruncated;

  for (const name of [...new Set(names)].sort(compareCodeUnit)) {
    const callers = callersOf(head, { name, limit });
    if (!callers.ok) return callers;
    for (const hit of callers.value.items) {
      if (hit.path === path) continue;
      hits.push({ path: hit.path, relation: 'calls', detail: name, line: hit.startLine });
    }
    truncated ||= callers.value.truncated;
    for (const blindSpot of callers.value.unparsedPaths) unparsed.add(blindSpot);
    unparsedTruncated ||= callers.value.unparsedTruncated;
    for (const blindSpot of callers.value.unrecordedPaths) unrecorded.add(blindSpot);
    unrecordedTruncated ||= callers.value.unrecordedTruncated;

    const definitions = findSymbols(head, { name, limit });
    if (!definitions.ok) return definitions;
    for (const hit of definitions.value.items) {
      if (hit.path === path) continue;
      hits.push({ path: hit.path, relation: 'same-name-definition', detail: hit.name });
    }
    truncated ||= definitions.value.truncated;
    for (const blindSpot of definitions.value.unparsedPaths) unparsed.add(blindSpot);
    unparsedTruncated ||= definitions.value.unparsedTruncated;
  }

  // A test is a lead, not a duplicate: reclassify its import/call hit so the reviewer sees
  // one entry per test file and the reason it was named. A same-name definition stays what
  // it is, even when it happens to live in a test file.
  const tests = new Set(head.filter((record) => isTestPath(record.path)).map((record) => record.path));
  const related: ReviewRelatedHit[] = [];
  const seenTests = new Set<string>();
  for (const hit of hits) {
    if (hit.relation !== 'imports' && hit.relation !== 'calls') {
      related.push(hit);
      continue;
    }
    if (!tests.has(hit.path)) {
      related.push(hit);
      continue;
    }
    if (seenTests.has(hit.path)) continue;
    seenTests.add(hit.path);
    related.push({
      path: hit.path,
      relation: 'likely-test',
      detail: hit.relation === 'calls' ? 'calls' : 'imports',
    });
  }

  const present = new Set(head.map((record) => record.path));
  for (const candidate of testConventionPaths(path)) {
    if (!present.has(candidate) || seenTests.has(candidate)) continue;
    seenTests.add(candidate);
    related.push({ path: candidate, relation: 'likely-test', detail: 'path-convention' });
  }

  return ok({ hits: sortRelated(related), truncated, unparsed, unparsedTruncated, unrecorded, unrecordedTruncated });
}

function uniqueSorted(values: Iterable<string>, limit: number): { readonly items: readonly string[]; readonly truncated: boolean } {
  return paginate([...new Set(values)].sort(compareCodeUnit), limit);
}

/**
 * Review evidence for one change set, from the two generations it compared.
 *
 * The change set is validated rather than trusted: a caller can pass anything, and a
 * duplicate path would make "one target per changed path" false.
 */
export function reviewEvidence(input: ReviewEvidenceInput): Result<ReviewEvidenceReport> {
  if (typeof input !== 'object' || input === null) return invalid('review evidence needs an input object');
  if (!Array.isArray(input.base)) return invalid('review evidence needs the base records to be an array');
  if (!Array.isArray(input.head)) return invalid('review evidence needs the head records to be an array');
  const changeSet = input.changeSet as { readonly changes?: unknown; readonly truncated?: unknown } | null | undefined;
  if (typeof changeSet !== 'object' || changeSet === null || !Array.isArray(changeSet.changes)) {
    return invalid('review evidence needs a change set with a changes array');
  }
  if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1) {
    return invalid('review evidence limit must be a positive integer');
  }
  if (input.limit > MAX_QUERY_LIMIT) {
    return invalid(`review evidence limit must not exceed ${MAX_QUERY_LIMIT}`);
  }
  const seen = new Set<string>();
  for (const entry of changeSet.changes as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null) return invalid('every change entry must be an object');
    const { path, change } = entry as { readonly path?: unknown; readonly change?: unknown };
    if (typeof path !== 'string' || path.length === 0) return invalid('every change path must be a non-empty string');
    if (change !== 'added' && change !== 'removed' && change !== 'modified') {
      return invalid(`change for ${path} must be added, removed or modified`);
    }
    if (seen.has(path)) return invalid(`the change set lists ${path} twice`);
    seen.add(path);
  }

  const base = byPath(input.base);
  const head = byPath(input.head);
  const targets: ReviewTarget[] = [];
  const unparsed = new Set<string>();
  let unparsedTruncated = false;
  let unrecordedTruncated = false;
  // The extractor always writes `calls`; a record without it predates call recording, so
  // "nothing calls this" would be a claim the generation cannot support. This is a property
  // of the generation, not of the names a target happens to touch.
  const unrecorded = new Set(head.filter((record) => record.calls === undefined).map((record) => record.path));

  for (const entry of changeSet.changes as readonly StructuralPathChange[]) {
    const baseRecord = recordFor(base, entry.path);
    const headRecord = recordFor(head, entry.path);
    const symbols = symbolChangesOf(entry.path, baseRecord, headRecord);
    const boundedSymbols = paginate(symbols, input.limit);
    // Relations are about the code that is here now: a removed file's symbols are still
    // scanned, so a live call site naming a symbol it no longer defines stays visible.
    // Only the visible symbol page is scanned: every name costs two whole-generation
    // scans, and the page is the reviewer's view anyway.
    const names = [...new Set(boundedSymbols.items.map((symbol) => symbol.name))].sort(compareCodeUnit);
    const related = relatedOf(entry.path, head, names, input.limit);
    if (!related.ok) return related;
    for (const blindSpot of related.value.unparsed) unparsed.add(blindSpot);
    // A sub-scan capped at `limit` may contribute only part of its blind-spot list, and
    // the union can then look complete, so its own cut has to survive here.
    unparsedTruncated ||= related.value.unparsedTruncated;
    for (const blindSpot of related.value.unrecorded) unrecorded.add(blindSpot);
    unrecordedTruncated ||= related.value.unrecordedTruncated;

    const boundedRelated = paginate(related.value.hits, input.limit);
    // A removed path's symbols come from the base generation, so its parse failure is the
    // only warning there is.
    const parseError = headRecord?.parseError ?? baseRecord?.parseError;
    targets.push({
      path: entry.path,
      change: entry.change,
      symbolChanges: boundedSymbols.items,
      symbolChangesTruncated: boundedSymbols.truncated,
      related: boundedRelated.items,
      // A sub-scan can cut its own list below the page size, so the page alone cannot say
      // whether the leads are complete. A cut symbol page also leaves later symbols' leads
      // unscanned.
      relatedTruncated: boundedRelated.truncated || related.value.truncated || boundedSymbols.truncated,
      ...(parseError === undefined ? {} : { parseError }),
    });
  }

  const headPaths = new Set(head.map((record) => record.path));
  const missing = uniqueSorted((changeSet.changes as readonly StructuralPathChange[])
    .map((entry) => entry.path)
    .filter((path) => !headPaths.has(path)), input.limit);
  const boundedUnparsed = uniqueSorted(unparsed, input.limit);
  const boundedUnrecorded = uniqueSorted(unrecorded, input.limit);
  return ok({
    targets,
    truncated: changeSet.truncated === true,
    missingPaths: missing.items,
    missingTruncated: missing.truncated,
    unparsedPaths: boundedUnparsed.items,
    unparsedTruncated: boundedUnparsed.truncated || unparsedTruncated,
    callsUnrecordedPaths: boundedUnrecorded.items,
    callsUnrecordedTruncated: boundedUnrecorded.truncated || unrecordedTruncated,
  });
}
