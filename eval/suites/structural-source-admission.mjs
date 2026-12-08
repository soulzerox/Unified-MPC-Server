/**
 * Structural source admission (#131, #140 structural-source-admission suite).
 *
 * One short pattern decides which files this subsystem reads: `STRUCTURAL_SOURCE_EXTENSION`.
 * It is its own module because three call sites consume it — discovery decides what to index,
 * `dependentsOf` decides whether a specifier names a stored file, and review decides whether a
 * changed file has test-convention siblings. A language added to the extractor but not to this
 * pattern is silently invisible in all three places, so this suite pins the admission verdict at
 * each call site rather than the regex alone.
 *
 * Every metric is an invariant: a wrong admission turns a `1` into a `0` here.
 */

import { discoverStructuralFiles, dependentsOf, reviewEvidence } from '../../packages/code-intelligence/dist/index.js';

export const name = 'structural-source-admission';

const EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'];

const listing = (files) => async () => ({ ok: true, value: files });

const discover = (files) => discoverStructuralFiles({ repositoryRoot: '/repo', listFiles: listing(files) });

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

const record = (path, overrides = {}) => ({
  path,
  identity,
  fingerprint: `sha256:${path.charCodeAt(0).toString(16).padStart(2, '0').repeat(64)}`,
  language: 'typescript',
  symbols: [],
  imports: [],
  calls: [],
  heritage: [],
  ...overrides,
});

const specifier = (value) => ({ specifier: value, kind: 'static', startLine: 1 });

// `b.ts` writes the extension it imports, `c.ts` omits it, `d.ts` uses the repo-relative sibling
// form. Each one has to find `a.ts` even though the stored path carries an extension.
// `e.ts` and `f.ts` name something else that merely starts like the target, so a matcher that
// answered "yes" too easily is visible, not just one that answered "no" too often.
const dependents = [
  record('a.ts'),
  record('b.ts', { imports: [specifier('./a.js')] }),
  record('c.ts', { imports: [specifier('./a')] }),
  record('d.ts', { imports: [specifier('../a')] }),
  record('e.ts', { imports: [specifier('./ab')] }),
  record('f.ts', { imports: [specifier('./a.json')] }),
  // The authoritative path is repo-relative, so a specifier written relative to its own directory
  // only matches by suffix. These two are the only pair that can show that.
  record('src/a.ts'),
  record('src/b.ts', { imports: [specifier('./a')] }),
];

// The report is kept, not flattened, so a refused lookup can never read as "no dependents".
const dependentPaths = (path) => {
  const report = dependentsOf(dependents, { path, limit: 20 });
  return { ok: report.ok, paths: report.ok ? report.value.items.map((hit) => hit.path) : [] };
};

// A changed `src/a.mts` with all four test-convention siblings present, a changed `lib/b.js` with
// two, and a changed markdown file whose would-be sibling exists so an over-broad pattern shows up
// as a wrong hit. Two extensions, so a lookup that hardcoded one is visible.
const reviewRecords = [
  record('src/a.mts'),
  record('src/a.mts.test.mts'),
  record('src/a.test.mts'),
  record('src/a.spec.mts'),
  record('src/__tests__/a.test.mts'),
  record('src/__tests__/a.spec.mts'),
  record('lib/b.js'),
  record('lib/b.test.js'),
  record('lib/__tests__/b.spec.js'),
  record('docs/readme.md'),
  record('docs/readme.test.md'),
];

// The report shape is kept, not flattened, so a refused call can never read as "no convention".
const reviewFor = (path) => {
  const report = reviewEvidence({
    base: reviewRecords,
    head: reviewRecords,
    changeSet: { changes: [{ path, change: 'modified' }], truncated: false },
    limit: 50,
  });
  const related = report.ok ? (report.value.targets[0]?.related ?? []) : [];
  return {
    ok: report.ok,
    targets: report.ok ? report.value.targets.length : 0,
    conventions: related.filter((hit) => hit.detail === 'path-convention'),
  };
};

export async function run() {
  const everyExtension = await discover(EXTENSIONS.map((extension) => `src/file.${extension}`));
  const admitted = everyExtension.ok ? everyExtension.value.files : [];

  const mixedCase = await discover(['src/FILE.TS', 'src/file.Tsx', 'src/FILE.MJS']);
  const mixedCaseFiles = mixedCase.ok ? mixedCase.value.files : [];

  const trailing = await discover(['src/file.ts.bak', 'src/file.tsx.bak', 'src/file.mjs~']);
  const trailingSources = trailing.ok ? trailing.value.files : [];
  const trailingSkipped = trailing.ok ? trailing.value.skippedPaths : [];

  const reason = await discover(['src/file.ts', 'src/data.json', 'src/readme.md']);
  const reasons = reason.ok ? reason.value.skippedReasons : {};

  const rootDependents = dependentPaths('a.ts');
  const nestedDependents = dependentPaths('src/a.ts');
  const mtsReview = reviewFor('src/a.mts');
  const jsReview = reviewFor('lib/b.js');
  const markdownReview = reviewFor('docs/readme.md');

  return {
    metrics: {
      admitsTs: everyExtension.ok && admitted.includes('src/file.ts') ? 1 : 0,
      admitsTsx: everyExtension.ok && admitted.includes('src/file.tsx') ? 1 : 0,
      admitsMts: everyExtension.ok && admitted.includes('src/file.mts') ? 1 : 0,
      admitsCts: everyExtension.ok && admitted.includes('src/file.cts') ? 1 : 0,
      admitsJs: everyExtension.ok && admitted.includes('src/file.js') ? 1 : 0,
      admitsJsx: everyExtension.ok && admitted.includes('src/file.jsx') ? 1 : 0,
      admitsMjs: everyExtension.ok && admitted.includes('src/file.mjs') ? 1 : 0,
      admitsCjs: everyExtension.ok && admitted.includes('src/file.cjs') ? 1 : 0,
      // The extractor lowercases before its language table, so `FOO.TS` was admitted before this
      // pattern existed and has to stay admitted.
      admitsMixedCaseExtension:
        mixedCaseFiles.join(',') === 'src/FILE.MJS,src/FILE.TS,src/file.Tsx' ? 1 : 0,
      // Suffix, not basename: a file that merely ends in a known extension plus a backup suffix is
      // a different file and stays out.
      rejectsTrailingSuffix: trailingSources.length === 0 && trailingSkipped.length === 3 ? 1 : 0,
      // The other half of admission: a file the gate left out is named, with the reason, so
      // "nothing to read here" never looks like "read everything here".
      namesSkipReason:
        reasons['src/data.json'] === 'unsupported-extension'
          && reasons['src/readme.md'] === 'unsupported-extension'
          && reasons['src/file.ts'] === undefined
          ? 1
          : 0,
      // The same pattern is what lets a written extension name a stored file: `./a.js` is the
      // import of `a.ts`, and a lookup that stopped stripping would answer "nothing depends on it".
      matchesWrittenExtension: rootDependents.ok && rootDependents.paths.includes('b.ts') ? 1 : 0,
      // An extensionless specifier is normal, so the stored extension has to be stripped from the
      // target side too.
      matchesExtensionlessSpecifier: rootDependents.ok && rootDependents.paths.includes('c.ts') ? 1 : 0,
      // A specifier may climb out of its own directory, so the leading `../` segments go too.
      matchesParentRelativeSpecifier: rootDependents.ok && rootDependents.paths.includes('d.ts') ? 1 : 0,
      // A specifier written relative to its own directory only matches at the end of the stored
      // path, which is what makes a nested import resolve at all.
      matchesRelativeSuffix:
        nestedDependents.ok && nestedDependents.paths.includes('src/b.ts') ? 1 : 0,
      // A neighbouring name that only looks similar is not a dependent: a matcher that answered
      // "yes" for every specifier would show up here. The lookup has to have succeeded, so a
      // refusal is not mistaken for a correctly empty answer.
      rejectsUnrelatedSpecifier:
        rootDependents.ok
          && !rootDependents.paths.includes('e.ts')
          && !rootDependents.paths.includes('f.ts')
          ? 1
          : 0,
      // Review-side convention lookup shares the pattern: the candidate keeps the real extension,
      // in the same directory and under `__tests__`, and the unstripped `a.mts.test.mts` is not one
      // of them even though that file exists.
      testConventionKeepsExtension:
        mtsReview.ok
          && mtsReview.conventions.length === 4
          && !mtsReview.conventions.some((hit) => hit.path === 'src/a.mts.test.mts')
          ? 1
          : 0,
      // The same derivation for a different extension, so a lookup that hardcoded `.mts` cannot
      // pass on the first metric alone.
      testConventionKeepsJsExtension: jsReview.ok && jsReview.conventions.length === 2 ? 1 : 0,
      // A non-source change has no test convention at all, even when a lookalike file exists. The
      // change must have been examined, so neither a refused call nor an empty target list reads as
      // "no convention".
      testConventionNeedsSourcePath:
        markdownReview.ok && markdownReview.targets === 1 && markdownReview.conventions.length === 0
          ? 1
          : 0,
    },
    direction: Object.fromEntries(
      [
        'admitsTs',
        'admitsTsx',
        'admitsMts',
        'admitsCts',
        'admitsJs',
        'admitsJsx',
        'admitsMjs',
        'admitsCjs',
        'admitsMixedCaseExtension',
        'rejectsTrailingSuffix',
        'namesSkipReason',
        'matchesWrittenExtension',
        'matchesExtensionlessSpecifier',
        'matchesParentRelativeSpecifier',
        'matchesRelativeSuffix',
        'rejectsUnrelatedSpecifier',
        'testConventionKeepsExtension',
        'testConventionKeepsJsExtension',
        'testConventionNeedsSourcePath',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
