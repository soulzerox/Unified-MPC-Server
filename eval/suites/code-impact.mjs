/**
 * Code impact (#133 structural query, #140 code-impact suite).
 *
 * `impactOf` is what a pre-edit or review flow asks "what is around this change". The unit tests
 * cover its shape; this suite pins the claims that make it safe to act on: it answers one hop of
 * stored imports and says so, a call edge never masquerades as a dependency, and a path it cannot
 * see is named instead of being silently counted as unaffected. Every metric is an invariant that
 * must hold, so a change that quietly widens the claim turns a `1` into a `0` here.
 */

import { MAX_QUERY_LIMIT, callersOf, impactOf } from '../../packages/code-intelligence/dist/index.js';

export const name = 'code-impact';

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

const fingerprint = (seed) => `sha256:${seed.repeat(64)}`;

const symbol = (name, kind = 'function') => ({
  name,
  kind,
  startLine: 1,
  endLine: 1,
  container: '',
  exported: true,
});

const record = (path, overrides = {}) => ({
  path,
  identity,
  fingerprint: fingerprint(path.replace(/[^a-z0-9]/g, '').slice(0, 1) || 'a'),
  language: 'typescript',
  symbols: [],
  imports: [],
  calls: [],
  heritage: [],
  ...overrides,
});

const specifier = (value, line = 1, kind = 'static') => ({ specifier: value, kind, startLine: line });

// `b.ts` and `c.ts` import `a.ts`; `c.ts` names it twice. `src/f.ts` names it without an extension.
// `g.ts` imports `b.ts`, so a transitive answer would wrongly include it. `d.ts` only *calls* a
// symbol from `a.ts` without importing it. `e.ts` failed to parse, so its import list may be short.
const records = [
  record('a.ts', { symbols: [symbol('thing'), symbol('Thing', 'class')] }),
  record('b.ts', { imports: [specifier('./a.js')] }),
  record('c.ts', { imports: [specifier('./a.js'), specifier('./a', 3, 'dynamic')] }),
  record('src/f.ts', { imports: [specifier('../a')] }),
  record('g.ts', { imports: [specifier('./b.js')] }),
  record('d.ts', { calls: [{ callee: 'thing', startLine: 2 }] }),
  record('e.ts', { parseError: 'line 1: } expected.', imports: [specifier('./a.js')] }),
  record('u2.ts', { parseError: 'line 1: unexpected token.', imports: [specifier('./a.js')] }),
  record('h.ts', { imports: [specifier('')] }),
];

const flag = (condition) => (condition ? 1 : 0);

function report(changedPaths, limit = 10) {
  const result = impactOf(records, { changedPaths, limit });
  if (!result.ok) return { ok: false, report: undefined, error: result.error.message };
  return { ok: true, report: result.value, error: undefined };
}

const callersOfThing = () => {
  const result = callersOf(records, { name: 'thing', limit: 10 });
  return result.ok ? result.value.items.map((hit) => hit.path) : [];
};

const dependentsOfA = () => {
  const { ok, report: value } = report(['a.ts']);
  return ok ? (value.targets[0]?.dependents ?? []).map((hit) => hit.path) : [];
};

export async function run() {
  const base = report(['a.ts']);
  const callers = callersOfThing();
  const dependents = dependentsOfA();
  const duplicated = report(['a.ts', 'a.ts']);
  const unparsed = report(['e.ts']);  const bounded = report(['a.ts', 'b.ts'], 1);
  const tightSymbols = report(['a.ts'], 1);
  const missing = report(['gone.ts', 'b.ts']);
  const empty = report([]);
  const nonPath = impactOf(records, { changedPaths: [3], limit: 10 });
  const overLimit = impactOf(records, { changedPaths: ['a.ts'], limit: MAX_QUERY_LIMIT + 1 });

  return {
    metrics: {
      validQueryAccepted: flag(base.ok === true),
      basisIsImportsOnly: flag(base.ok && base.report.basis === 'imports-only'),
      dependentsOneHop: flag(
        dependents.join(',') === 'b.ts,c.ts,e.ts,src/f.ts,u2.ts',
      ),
      // The fixture must carry a real call edge, or the exclusion below proves nothing.
      callFixtureIsRealCallEdge: flag(callers.includes('d.ts')),
      callEdgeIsNotDependency: flag(!dependents.includes('d.ts')),
      transitiveDependentExcluded: flag(!dependents.includes('g.ts')),
      dependentsDedupedPerFile: flag(new Set(dependents).size === dependents.length),
      extensionlessSpecifierMatched: flag(dependents.includes('src/f.ts')),
      emptySpecifierIsNotAMatch: flag(!dependents.includes('h.ts')),
      duplicateChangedPathsDeduped: flag(duplicated.ok && duplicated.report.targets.length === 1),
      missingPathReported: flag(missing.ok && missing.report.missingPaths.join(',') === 'gone.ts'),
      parseErrorCarried: flag(unparsed.ok && unparsed.report.targets[0]?.parseError === 'line 1: } expected.'),
      unparsedBlindSpotReported: flag(
        base.ok && base.report.unparsedPaths.join(',') === 'e.ts,u2.ts',
      ),
      dependentsTruncatedFlagged: flag(
        bounded.ok === true && bounded.report.targets[0]?.dependentsTruncated === true,
      ),
      unparsedTruncatedFlagged: flag(bounded.ok === true && bounded.report.unparsedTruncated === true),
      targetsBoundedAndFlagged: flag(
        bounded.ok === true &&
          bounded.report.targets.length === 1 &&
          bounded.report.truncated === true,
      ),
      symbolsBoundedAndFlagged: flag(
        tightSymbols.ok === true && tightSymbols.report.targets[0]?.symbolsTruncated === true,
      ),
      emptyChangeSetRefused: flag(empty.ok === false),
      nonPathEntryRefused: flag(nonPath.ok === false),
      limitCeilingRefused: flag(overLimit.ok === false),
    },
    direction: {
      validQueryAccepted: 'higher',
      basisIsImportsOnly: 'higher',
      dependentsOneHop: 'higher',
      callFixtureIsRealCallEdge: 'higher',
      callEdgeIsNotDependency: 'higher',
      transitiveDependentExcluded: 'higher',
      dependentsDedupedPerFile: 'higher',
      extensionlessSpecifierMatched: 'higher',
      emptySpecifierIsNotAMatch: 'higher',
      duplicateChangedPathsDeduped: 'higher',
      missingPathReported: 'higher',
      parseErrorCarried: 'higher',
      unparsedBlindSpotReported: 'higher',
      dependentsTruncatedFlagged: 'higher',
      unparsedTruncatedFlagged: 'higher',
      targetsBoundedAndFlagged: 'higher',
      symbolsBoundedAndFlagged: 'higher',
      emptyChangeSetRefused: 'higher',
      nonPathEntryRefused: 'higher',
      limitCeilingRefused: 'higher',
    },
  };
}
