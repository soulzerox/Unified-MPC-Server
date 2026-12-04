import { describe, expect, it } from 'vitest';

import type { SourceStructuralRecord, StructuralImport, StructuralSymbol } from './structural-extractor.js';
import {
  calleesOf,
  callersOf,
  heritageOf,
  definitionsOf,
  dependentsOf,
  findSymbols,
  impactOf,
  importsOf,
  outlineOf,
  repoSummary,
  referencesOf,
  skeletonOf,
} from './structural-query.js';

function symbol(overrides: Partial<StructuralSymbol> = {}): StructuralSymbol {
  return { name: 'thing', kind: 'function', startLine: 1, endLine: 1, container: '', exported: true, ...overrides };
}

function record(overrides: Partial<SourceStructuralRecord> = {}): SourceStructuralRecord {
  return {
    path: 'a.ts',
    identity: {
      repository_id: 'repo',
      manifest_id: 'manifest',
      revision_id: 'revision',
      commit_sha: 'a'.repeat(40),
      tree_oid: 'b'.repeat(40),
      ref: 'refs/heads/main',
    },
    fingerprint: `sha256:${'1'.repeat(64)}`,
    language: 'typescript',
    symbols: [symbol()],
    imports: [],
    calls: [],
    heritage: [],
    ...overrides,
  };
}

const records: readonly SourceStructuralRecord[] = [
  record({ path: 'b.ts', symbols: [symbol({ name: 'Thing', startLine: 5 })] }),
  record({ path: 'a.ts', symbols: [symbol({ name: 'thing', startLine: 1 }), symbol({ name: 'thing', startLine: 9, kind: 'class' })] }),
  record({
    path: 'src/c.ts',
    symbols: [],
    parseError: 'line 1: } expected.',
    imports: [
      { specifier: './a.js', kind: 'static', startLine: 1 },
      { specifier: './a', kind: 'dynamic', startLine: 3 },
    ],
  }),
];

describe('structural query', () => {
  it('finds a name across files in path then line order, and reports truncation', () => {
    const all = findSymbols(records, { name: 'thing', limit: 10 });
    if (!all.ok) throw new Error(all.error.message);
    expect(all.value.items.map((hit) => `${hit.path}:${hit.startLine}`)).toEqual(['a.ts:1', 'a.ts:9']);
    expect(all.value.truncated).toBe(false);

    const one = findSymbols(records, { name: 'thing', limit: 1 });
    if (!one.ok) throw new Error(one.error.message);
    expect(one.value.items.map((hit) => hit.startLine)).toEqual([1]);
    expect(one.value.truncated).toBe(true);
  });

  it('narrows by kind, exported and path prefix, and returns an empty page when nothing matches', () => {
    const classes = findSymbols(records, { kind: 'class', limit: 10 });
    if (!classes.ok) throw new Error(classes.error.message);
    expect(classes.value.items.map((hit) => hit.kind)).toEqual(['class']);

    const exported = findSymbols(records, { exported: false, limit: 10 });
    if (!exported.ok) throw new Error(exported.error.message);
    expect(exported.value.items).toEqual([]);

    const prefixed = findSymbols(records, { pathPrefix: 'src/', limit: 10 });
    if (!prefixed.ok) throw new Error(prefixed.error.message);
    // `src/c.ts` parses to no symbols, so a prefix that matches only a broken file
    // is an empty page, not an error.
    expect(prefixed.value.items).toEqual([]);

    const matchedPrefix = findSymbols(records, { pathPrefix: 'a', limit: 10 });
    if (!matchedPrefix.ok) throw new Error(matchedPrefix.error.message);
    expect(matchedPrefix.value.items.map((hit) => hit.path)).toEqual(['a.ts', 'a.ts']);

    // A `null` pathPrefix used to throw out of the `Result` contract; a non-string
    // name or non-boolean exported used to return a quietly empty page.
    for (const bad of [
      { pathPrefix: null as never },
      { name: null as never },
      { name: 3 as never },
      { exported: 'yes' as never },
    ]) {
      const refused = findSymbols(records, { ...bad, limit: 10 });
      expect(refused, JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }

    const kind = findSymbols(records, { kind: 'not-a-kind' as never, limit: 10 });
    expect(kind).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('is case-sensitive and exact for a definition lookup', () => {
    const exact = definitionsOf(records, { name: 'thing', limit: 10 });
    if (!exact.ok) throw new Error(exact.error.message);
    expect(exact.value.items).toHaveLength(2);

    const upper = definitionsOf(records, { name: 'Thing', limit: 10 });
    if (!upper.ok) throw new Error(upper.error.message);
    expect(upper.value.items.map((hit) => hit.path)).toEqual(['b.ts']);

    const partial = definitionsOf(records, { name: 'thin', limit: 10 });
    if (!partial.ok) throw new Error(partial.error.message);
    expect(partial.value.items).toEqual([]);
  });

  it('refuses a limit outside 1..2000, a fractional limit and an empty name', () => {
    for (const limit of [0, -1, 2_001, 1.5, Number.NaN]) {
      expect(findSymbols(records, { limit }), String(limit)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(repoSummary(records, { limit }), String(limit)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(definitionsOf(records, { name: '', limit: 10 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('reports a broken file instead of an empty one, and does not invent a path', () => {
    const broken = outlineOf(records, { path: 'src/c.ts' });
    if (!broken.ok) throw new Error(broken.error.message);
    expect(broken.value?.parseError).toMatch(/line 1/);
    expect(broken.value?.symbols).toEqual([]);

    const missing = outlineOf(records, { path: 'nope.ts' });
    if (!missing.ok) throw new Error(missing.error.message);
    expect(missing.value).toBeUndefined();

    const summary = repoSummary(records, { limit: 10 });
    if (!summary.ok) throw new Error(summary.error.message);
    expect(summary.value).toMatchObject({ fileCount: 3, symbolCount: 3, unparsedCount: 1, truncated: false });
    expect(summary.value.languages).toEqual([{ language: 'typescript', fileCount: 3, symbolCount: 3 }]);

    // Both bounded parts of the summary must say they cut: the language breakdown and
    // the file map. A silent short list would read as the complete repo.
    const twoLanguages = [...records, record({ path: 'd.js', language: 'javascript', symbols: [symbol()] })];
    const bounded = repoSummary(twoLanguages, { limit: 1 });
    if (!bounded.ok) throw new Error(bounded.error.message);
    expect(bounded.value.truncated).toBe(true);
    expect(bounded.value.languages).toHaveLength(1);
    expect(bounded.value.files).toHaveLength(1);
    expect(bounded.value.filesTruncated).toBe(true);
    expect(bounded.value.fileCount).toBe(4);
  });

  it('maps files heaviest first and leaves an unrecorded count absent, not zero', () => {
    const older = record({ path: 'older.ts' });
    delete (older as { calls?: unknown }).calls;
    const mapped = repoSummary(
      [
        record({ path: 'light.ts', symbols: [], imports: [] }),
        record({
          path: 'heavy.ts',
          symbols: [symbol(), symbol({ startLine: 2 })],
          imports: [{ specifier: './light.js', kind: 'static', startLine: 1 }],
          calls: [{ callee: 'run', startLine: 3 }],
          references: [{ name: 'run', startLine: 3 }],
        }),
        older,
      ],
      { limit: 10 },
    );

    if (!mapped.ok) throw new Error(mapped.error.message);
    expect(mapped.value.files.map((entry) => entry.path)).toEqual(['heavy.ts', 'older.ts', 'light.ts']);
    expect(mapped.value.files[0]).toEqual({
      path: 'heavy.ts',
      language: 'typescript',
      symbols: 2,
      imports: 1,
      calls: 1,
      heritage: 0,
      references: 1,
    });
    expect(mapped.value.files[1]).toEqual({ path: 'older.ts', language: 'typescript', symbols: 1, imports: 0, heritage: 0 });

    // Equal weight falls back to path, so the map does not depend on input order.
    const tied = repoSummary([record({ path: 'b.ts' }), record({ path: 'a.ts' })], { limit: 5 });
    if (!tied.ok) throw new Error(tied.error.message);
    expect(tied.value.files.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('marks a parse failure and an unresolved clause instead of reading them as empty', () => {
    const mapped = repoSummary(
      [
        record({ path: 'broken.ts', symbols: [], parseError: 'line 1: } expected.' }),
        record({ path: 'mixed.ts', heritage: [], heritageUnresolved: true }),
      ],
      { limit: 10 },
    );

    if (!mapped.ok) throw new Error(mapped.error.message);
    const byPath = new Map(mapped.value.files.map((entry) => [entry.path, entry]));
    expect(byPath.get('broken.ts')).toMatchObject({ symbols: 0, parseError: 'line 1: } expected.' });
    expect(byPath.get('mixed.ts')).toMatchObject({ heritage: 0, heritageUnresolved: true });
  });

  it('returns imports in line order, respects the limit, and keeps them attached to the file', () => {
    const outline = outlineOf(records, { path: 'src/c.ts' });
    if (!outline.ok) throw new Error(outline.error.message);
    expect(outline.value?.imports.map((entry) => entry.startLine)).toEqual([1, 3]);

    const first = importsOf(records, { path: 'src/c.ts', limit: 1 });
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value?.items.map((entry: StructuralImport) => entry.specifier)).toEqual(['./a.js']);
    expect(first.value?.truncated).toBe(true);

    const missing = importsOf(records, { path: 'nope.ts', limit: 1 });
    if (!missing.ok) throw new Error(missing.error.message);
    expect(missing.value).toBeUndefined();
  });

  it('answers one file skeleton bounded, with its language and parse failure, and undefined for no record', () => {
    const whole = skeletonOf(records, { path: 'a.ts', limit: 10 });
    if (!whole.ok) throw new Error(whole.error.message);
    expect(whole.value?.language).toBe('typescript');
    expect(whole.value?.items.map((hit) => hit.startLine)).toEqual([1, 9]);
    expect(whole.value?.truncated).toBe(false);
    expect(whole.value?.parseError).toBeUndefined();

    const bounded = skeletonOf(records, { path: 'a.ts', limit: 1 });
    if (!bounded.ok) throw new Error(bounded.error.message);
    expect(bounded.value?.items.map((hit) => hit.startLine)).toEqual([1]);
    expect(bounded.value?.truncated).toBe(true);

    // A file that failed to parse keeps its language and names the failure, so a
    // short skeleton is never read as "this file has two symbols".
    const broken = skeletonOf(records, { path: 'src/c.ts', limit: 10 });
    if (!broken.ok) throw new Error(broken.error.message);
    expect(broken.value).toMatchObject({ path: 'src/c.ts', language: 'typescript', parseError: 'line 1: } expected.' });
    expect(broken.value?.items).toEqual([]);

    const missing = skeletonOf(records, { path: 'nope.ts', limit: 10 });
    if (!missing.ok) throw new Error(missing.error.message);
    expect(missing.value).toBeUndefined();
  });

  it('labels every dependent match heuristic and never claims a resolution', () => {
    const hits = dependentsOf(records, { path: 'a.ts', limit: 10 });
    if (!hits.ok) throw new Error(hits.error.message);
    // `./a.js` and `./a` both name a.ts, ordered by line, and each is a guess.
    expect(hits.value.items.map((hit) => `${hit.specifier}:${hit.resolution}`)).toEqual([
      './a.js:heuristic',
      './a:heuristic',
    ]);

    const unrelated = dependentsOf(records, { path: 'b.ts', limit: 10 });
    if (!unrelated.ok) throw new Error(unrelated.error.message);
    expect(unrelated.value.items).toEqual([]);
  });

  it('is a pure function: the same records queried twice give the same answer', () => {
    const first = findSymbols(records, { limit: 10 });
    const second = findSymbols(records, { limit: 10 });
    if (!first.ok || !second.ok) throw new Error('expected both queries to succeed');
    expect(first.value).toEqual(second.value);
    // The input order is not the output order: `b.ts` was first in the fixture.
    expect(first.value.items[0]?.path).toBe('a.ts');
  });
});

describe('structural impact', () => {
  it('names the changed file definitions and the files that import it, one hop only', () => {
    const impact = impactOf(records, { changedPaths: ['a.ts'], limit: 10 });
    if (!impact.ok) throw new Error(impact.error.message);

    expect(impact.value.basis).toBe('imports-only');
    expect(impact.value.truncated).toBe(false);
    const [target] = impact.value.targets;
    if (target === undefined) throw new Error('expected one target');
    expect(target.path).toBe('a.ts');
    expect(target.symbols.map((hit) => hit.startLine)).toEqual([1, 9]);
    // `src/c.ts` names `./a.js` and `./a`; the file is one lead, not two.
    expect(target.dependents.map((hit) => hit.path)).toEqual(['src/c.ts']);
    expect(target.dependentsTruncated).toBe(false);
    // `src/c.ts` is also the dependent that failed to parse, so its import list may be short.
    expect(impact.value.unparsedPaths).toEqual(['src/c.ts']);
    expect(impact.value.unparsedTruncated).toBe(false);
  });

  it('reports a changed path the generation does not carry instead of calling it unaffected', () => {
    const impact = impactOf(records, { changedPaths: ['gone.ts', 'b.ts'], limit: 10 });
    if (!impact.ok) throw new Error(impact.error.message);

    expect(impact.value.missingPaths).toEqual(['gone.ts']);
    expect(impact.value.targets.map((target) => target.path)).toEqual(['b.ts']);
  });

  it('carries a parse error through, because a partial symbol list is not a complete one', () => {
    const impact = impactOf(records, { changedPaths: ['src/c.ts'], limit: 10 });
    if (!impact.ok) throw new Error(impact.error.message);
    expect(impact.value.targets[0]).toMatchObject({ path: 'src/c.ts', symbols: [], parseError: 'line 1: } expected.' });
  });

  it('bounds every list it returns and says when it did', () => {
    const impact = impactOf(records, { changedPaths: ['a.ts', 'b.ts'], limit: 1 });
    if (!impact.ok) throw new Error(impact.error.message);

    expect(impact.value.targets).toHaveLength(1);
    expect(impact.value.truncated).toBe(true);
    expect(impact.value.targets[0]?.symbolsTruncated).toBe(true);
  });

  it('spends the dependent budget on distinct files, not on repeated specifiers', () => {
    // `a.ts` is imported twice by the same file and once more by another.
    const many = [
      record({ path: 'a.ts', symbols: [symbol()] }),
      record({
        path: 'c.ts',
        symbols: [],
        imports: [
          { specifier: './a.js', kind: 'static', startLine: 1 },
          { specifier: './a', kind: 'dynamic', startLine: 3 },
        ],
      }),
      record({ path: 'd.ts', symbols: [], imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }] }),
    ];

    const impact = impactOf(many, { changedPaths: ['a.ts'], limit: 2 });
    if (!impact.ok) throw new Error(impact.error.message);
    const [target] = impact.value.targets;
    if (target === undefined) throw new Error('expected one target');
    expect(target.dependents.map((hit) => hit.path)).toEqual(['c.ts', 'd.ts']);
    expect(target.dependentsTruncated).toBe(false);

    const tight = impactOf(many, { changedPaths: ['a.ts'], limit: 1 });
    if (!tight.ok) throw new Error(tight.error.message);
    expect(tight.value.targets[0]?.dependents.map((hit) => hit.path)).toEqual(['c.ts']);
    expect(tight.value.targets[0]?.dependentsTruncated).toBe(true);
  });

  it('says when the missing-path list itself was cut', () => {
    const impact = impactOf(records, { changedPaths: ['gone-a.ts', 'gone-b.ts'], limit: 1 });
    if (!impact.ok) throw new Error(impact.error.message);

    expect(impact.value.missingPaths).toHaveLength(1);
    expect(impact.value.truncated).toBe(true);
  });

  it('refuses an empty change set and a non-path entry, and dedupes repeats', () => {
    for (const changedPaths of [[], [''], [3 as never], 'a.ts' as never]) {
      expect(impactOf(records, { changedPaths: changedPaths as never, limit: 10 }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }

    const deduped = impactOf(records, { changedPaths: ['b.ts', 'b.ts'], limit: 10 });
    if (!deduped.ok) throw new Error(deduped.error.message);
    expect(deduped.value.targets).toHaveLength(1);
  });
});

describe('callersOf', () => {
  it('reports every call site of a name across files, in path then line order', () => {
    const found = callersOf(
      [
        record({ path: 'b.ts', calls: [{ callee: 'run', startLine: 9 }] }),
        record({ path: 'a.ts', calls: [{ callee: 'run', startLine: 7 }, { callee: 'run', startLine: 3 }] }),
        record({ path: 'c.ts', calls: [{ callee: 'other', startLine: 1 }] }),
      ],
      { name: 'run', limit: 10 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toEqual([
      { path: 'a.ts', startLine: 3, resolution: 'heuristic' },
      { path: 'a.ts', startLine: 7, resolution: 'heuristic' },
      { path: 'b.ts', startLine: 9, resolution: 'heuristic' },
    ]);
    expect(found.value.truncated).toBe(false);
  });

  it('is exact, so a longer name is not a match', () => {
    const found = callersOf([record({ calls: [{ callee: 'running', startLine: 1 }] })], { name: 'run', limit: 5 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toEqual([]);
  });

  it('truncates at the limit rather than growing the page', () => {
    const calls = Array.from({ length: 5 }, (_, index) => ({ callee: 'run', startLine: index + 1 }));
    const found = callersOf([record({ calls })], { name: 'run', limit: 2 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toHaveLength(2);
    expect(found.value.truncated).toBe(true);
  });

  it('marks a parse-failed file as incomplete while still reporting the calls it has', () => {
    // The parser recovers, so a file with diagnostics can still yield call sites: the
    // list is partial, not empty, and saying otherwise would hide real evidence.
    const found = callersOf(
      [
        record({ path: 'a.ts', parseError: 'Expression expected.', calls: [{ callee: 'run', startLine: 2 }] }),
        record({ path: 'b.ts', calls: [{ callee: 'run', startLine: 4 }] }),
      ],
      { name: 'run', limit: 10 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual(['a.ts']);
    expect(found.value.items).toEqual([
      { path: 'a.ts', startLine: 2, resolution: 'heuristic' },
      { path: 'b.ts', startLine: 4, resolution: 'heuristic' },
    ]);
  });

  it('separates a generation that never recorded calls from one that recorded none', () => {
    const older: SourceStructuralRecord = record({ path: 'old.ts' });
    delete (older as { calls?: unknown }).calls;
    const found = callersOf([older, record({ path: 'new.ts', calls: [] })], { name: 'run', limit: 10 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unrecordedPaths).toEqual(['old.ts']);
    expect(found.value.unparsedPaths).toEqual([]);
    expect(found.value.items).toEqual([]);
  });

  it('bounds the diagnostic lists at the query limit instead of growing them', () => {
    const older = Array.from({ length: 3 }, (_, index) => {
      const entry: SourceStructuralRecord = record({ path: `old${String(index)}.ts` });
      delete (entry as { calls?: unknown }).calls;
      return entry;
    });
    const found = callersOf(older, { name: 'run', limit: 2 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unrecordedPaths).toHaveLength(2);
    expect(found.value.unrecordedTruncated).toBe(true);
  });

  it('refuses an empty name and a limit outside 1..2000', () => {
    expect(callersOf([record()], { name: '', limit: 5 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(callersOf([record()], { name: 'run', limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('calleesOf', () => {
  it('lists one file\'s call sites in line then name order', () => {
    const found = calleesOf(
      [record({ path: 'a.ts', calls: [{ callee: 'z', startLine: 4 }, { callee: 'a', startLine: 4 }, { callee: 'm', startLine: 2 }] })],
      { path: 'a.ts', limit: 10 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toMatchObject({ path: 'a.ts', callsRecorded: true, truncated: false });
    expect(found.value?.items).toEqual([
      { callee: 'm', startLine: 2 },
      { callee: 'a', startLine: 4 },
      { callee: 'z', startLine: 4 },
    ]);
  });

  it('answers undefined for a path the generation does not carry', () => {
    const found = calleesOf([record({ path: 'a.ts', calls: [] })], { path: 'missing.ts', limit: 5 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toBeUndefined();
  });

  it('reports an empty list for a file that was looked at and calls nothing', () => {
    const found = calleesOf([record({ path: 'a.ts', calls: [] })], { path: 'a.ts', limit: 5 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toEqual({ path: 'a.ts', items: [], truncated: false, callsRecorded: true });
  });

  it('carries a parse failure, so a short list is not read as a complete one', () => {
    const found = calleesOf(
      [record({ path: 'a.ts', parseError: 'Expression expected.', calls: [{ callee: 'run', startLine: 2 }] })],
      { path: 'a.ts', limit: 5 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toMatchObject({
      items: [{ callee: 'run', startLine: 2 }],
      callsRecorded: true,
      parseError: 'Expression expected.',
    });
  });

  it('says calls were not recorded instead of reporting an empty file', () => {
    const older: SourceStructuralRecord = record({ path: 'a.ts' });
    delete (older as { calls?: unknown }).calls;
    const found = calleesOf([older], { path: 'a.ts', limit: 5 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toEqual({ path: 'a.ts', items: [], truncated: false, callsRecorded: false });
  });

  it('truncates at the limit and refuses a bad path or limit', () => {
    const calls = Array.from({ length: 4 }, (_, index) => ({ callee: 'f', startLine: index + 1 }));
    const found = calleesOf([record({ calls })], { path: 'a.ts', limit: 2 });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value?.items).toHaveLength(2);
    expect(found.value?.truncated).toBe(true);

    expect(calleesOf([record()], { path: '', limit: 5 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(calleesOf([record()], { path: 'a.ts', limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('heritageOf', () => {
  it('reports extends and implements hits separately, in path then line order', () => {
    const found = heritageOf(
      [
        record({ path: 'b.ts', heritage: [{ relation: 'implements', name: 'Codec', startLine: 3 }] }),
        record({
          path: 'a.ts',
          heritage: [
            { relation: 'extends', name: 'Codec', startLine: 1 },
            { relation: 'implements', name: 'Codec', startLine: 1 },
          ],
        }),
      ],
      { name: 'Codec', limit: 10 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toEqual([
      { path: 'a.ts', relation: 'extends', startLine: 1, resolution: 'heuristic' },
      { path: 'a.ts', relation: 'implements', startLine: 1, resolution: 'heuristic' },
      { path: 'b.ts', relation: 'implements', startLine: 3, resolution: 'heuristic' },
    ]);
  });

  it('is exact, so a longer name is not a match', () => {
    const found = heritageOf(
      [record({ heritage: [{ relation: 'extends', name: 'Base2', startLine: 1 }] })],
      { name: 'Base', limit: 5 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toEqual([]);
  });

  it('lists a file whose clause had no written name, so the omission is visible', () => {
    const found = heritageOf(
      [record({ path: 'a.ts', heritage: [], heritageUnresolved: true })],
      { name: 'Base', limit: 5 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toEqual({
      items: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      unrecordedPaths: [],
      unrecordedTruncated: false,
      unresolvedPaths: ['a.ts'],
      unresolvedTruncated: false,
    });
  });

  it('separates a generation without heritage data from one with none', () => {
    const older: SourceStructuralRecord = record({ path: 'old.ts' });
    delete (older as { heritage?: unknown }).heritage;
    const found = heritageOf([older, record({ path: 'new.ts', heritage: [] })], { name: 'Base', limit: 10 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unrecordedPaths).toEqual(['old.ts']);
    expect(found.value.items).toEqual([]);
  });

  it('carries a parse failure and bounds the diagnostic lists', () => {
    const broken = record({ path: 'a.ts', parseError: 'Expression expected.', heritage: [] });
    const found = heritageOf([broken], { name: 'Base', limit: 1 });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual(['a.ts']);

    const older = Array.from({ length: 3 }, (_, index) => {
      const entry: SourceStructuralRecord = record({ path: `old${String(index)}.ts` });
      delete (entry as { heritage?: unknown }).heritage;
      return entry;
    });
    const bounded = heritageOf(older, { name: 'Base', limit: 2 });
    if (!bounded.ok) throw new Error(bounded.error.message);
    expect(bounded.value.unrecordedPaths).toHaveLength(2);
    expect(bounded.value.unrecordedTruncated).toBe(true);
  });

  it('truncates hits and refuses a bad name or limit', () => {
    const heritage = Array.from({ length: 4 }, (_, index) => ({
      relation: 'extends' as const,
      name: 'Base',
      startLine: index + 1,
    }));
    const found = heritageOf([record({ heritage })], { name: 'Base', limit: 2 });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toHaveLength(2);
    expect(found.value.truncated).toBe(true);

    expect(heritageOf([record()], { name: '', limit: 5 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(heritageOf([record()], { name: 'Base', limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('parse status', () => {
  it('tells a symbol lookup which files it could not fully read', () => {
    const found = findSymbols(records, { name: 'thing', limit: 10 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual(['src/c.ts']);
    expect(found.value.unparsedTruncated).toBe(false);
  });

  it('carries a parse failure on a single file import list', () => {
    const imports = importsOf(records, { path: 'src/c.ts', limit: 10 });

    if (!imports.ok) throw new Error(imports.error.message);
    expect(imports.value?.items).toHaveLength(2);
    expect(imports.value?.parseError).toMatch(/line 1/);
  });

  it('does not report a blind spot outside the lookup own scope', () => {
    const brokenOutsidePrefix = record({ path: 'other/c.ts', symbols: [], parseError: 'line 1: } expected.' });

    const found = findSymbols([record({ path: 'src/a.ts' }), brokenOutsidePrefix], {
      pathPrefix: 'src/',
      limit: 10,
    });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual([]);

    // The same filter keeps an unparsed file that *is* in scope, so the list is not
    // quietly empty for every prefixed query.
    const brokenInsidePrefix = record({ path: 'src/b.ts', symbols: [], parseError: 'line 1: } expected.' });
    const inScope = findSymbols([record({ path: 'src/a.ts' }), brokenInsidePrefix, brokenOutsidePrefix], {
      pathPrefix: 'src/',
      limit: 10,
    });
    if (!inScope.ok) throw new Error(inScope.error.message);
    expect(inScope.value.unparsedPaths).toEqual(['src/b.ts']);

    // The queried file is excluded from its own dependent list, so it cannot be its own blind spot.
    const dependents = dependentsOf([brokenOutsidePrefix], { path: 'other/c.ts', limit: 10 });
    if (!dependents.ok) throw new Error(dependents.error.message);
    expect(dependents.value.unparsedPaths).toEqual([]);
  });

  it('surfaces an inner truncation in an impact report instead of claiming a complete list', () => {
    const broken = (index: number): SourceStructuralRecord =>
      record({
        path: `d${String(index).padStart(5, '0')}.ts`,
        symbols: [],
        parseError: 'line 1: } expected.',
        imports: [{ specifier: './z.js', kind: 'static', startLine: 1 }],
      });
    // One more unparsed dependent than the inner hard ceiling can report.
    const many = [record({ path: 'z.ts' }), ...Array.from({ length: 2_001 }, (_, index) => broken(index))];

    const impact = impactOf(many, { changedPaths: ['z.ts'], limit: 2_000 });
    if (!impact.ok) throw new Error(impact.error.message);
    expect(impact.value.unparsedPaths).toHaveLength(2_000);
    expect(impact.value.unparsedTruncated).toBe(true);
  });

  it('tells a dependent lookup which files it could not fully read, bounded', () => {
    const broken = (path: string): SourceStructuralRecord =>
      record({
        path,
        symbols: [],
        parseError: 'line 1: } expected.',
        imports: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
      });
    const found = dependentsOf([record({ path: 'b.ts' }), broken('a.ts'), broken('c.ts')], { path: 'b.ts', limit: 1 });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual(['a.ts']);
    expect(found.value.unparsedTruncated).toBe(true);
  });
});

describe('referencesOf', () => {
  it('reports one hit per file in path order, and matches the name exactly', () => {
    const found = referencesOf(
      [
        record({ path: 'b.ts', references: [{ name: 'Base', startLine: 7 }] }),
        record({ path: 'a.ts', references: [{ name: 'Base2', startLine: 1 }, { name: 'Base', startLine: 4 }] }),
      ],
      { name: 'Base', limit: 10 },
    );

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.items).toEqual([
      { path: 'a.ts', startLine: 4, resolution: 'heuristic' },
      { path: 'b.ts', startLine: 7, resolution: 'heuristic' },
    ]);
  });

  it('separates a generation without reference data from one that uses no name', () => {
    const found = referencesOf([record({ path: 'old.ts' }), record({ path: 'new.ts', references: [] })], {
      name: 'Base',
      limit: 10,
    });

    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unrecordedPaths).toEqual(['old.ts']);
    expect(found.value.items).toEqual([]);
  });

  it('carries a parse failure, truncates, and refuses a bad name or limit', () => {
    const broken = record({ path: 'a.ts', references: [], parseError: 'Expression expected.' });
    const found = referencesOf([broken], { name: 'Base', limit: 5 });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value.unparsedPaths).toEqual(['a.ts']);

    const many = ['a.ts', 'b.ts', 'c.ts'].map((path) =>
      record({ path, references: [{ name: 'Base', startLine: 1 }] }),
    );
    const bounded = referencesOf(many, { name: 'Base', limit: 2 });
    if (!bounded.ok) throw new Error(bounded.error.message);
    expect(bounded.value.items).toHaveLength(2);
    expect(bounded.value.truncated).toBe(true);

    expect(referencesOf([record()], { name: '', limit: 5 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(referencesOf([record()], { name: 'Base', limit: 2_001 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});
