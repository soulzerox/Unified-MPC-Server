/**
 * Context economy decisions (#140, context-economy suite).
 *
 * Before any file enters a model context, `packages/search` decides three things: whether the path
 * is worth discovering at all, how much text it may contribute, and how a line diff is presented.
 * A wrong tier sends a lockfile or a binary to the model, a missing summary cap lets one file eat
 * the budget, and a broken diff hides the change. All fixtures are synthetic strings.
 */

import {
  DEFAULT_CONTEXT_IGNORE_GLOBS,
  classifyContextPath,
  createLineDiff,
  fingerprintContent,
  isBinaryContent,
  isGeneratedContent,
  normalizeContextPath,
  summarizeContextText,
} from '../../packages/search/dist/index.js';

export const name = 'context-economy';

const flag = (condition) => (condition ? 1 : 0);

export async function run() {
  const pathOf = (filePath, mode) => classifyContextPath(filePath, mode);

  const ignoreGlobs = new Set(DEFAULT_CONTEXT_IGNORE_GLOBS);
  // A missing ignore glob silently re-enables discovery of an entire directory tree.
  const ignoredDirectories = [
    'node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', 'cache',
    'vendor', 'target', 'bin', 'obj', '.venv', 'venv', '__pycache__',
  ];

  const importHeavy = [
    "import { a } from 'first-package';",
    "import second from '@scope/second';",
    "const third = require('third-package');",
    "export { helper } from 'fourth-package';",
  ].join('\n');

  const symbolSource = [
    'export function alpha() {}',
    'export class Beta {}',
    'interface Gamma {}',
    'const delta = 1;',
    'def epsilon(): pass',
    'fn zeta() {}',
  ].join('\n');

  const manyImports = Array.from({ length: 200 }, (_, index) => `import x${index} from 'pkg-${index}';`).join('\n');
  const manySymbols = Array.from({ length: 400 }, (_, index) => `const symbol${index} = ${index};`).join('\n');

  const diff = createLineDiff('a\nb\nc\nd', 'a\nB\nc\nd');
  const appended = createLineDiff('a\nb', 'a\nb\nc');
  const longDiff = createLineDiff(
    Array.from({ length: 400 }, (_, index) => `old-${index}`).join('\n'),
    Array.from({ length: 400 }, (_, index) => `new-${index}`).join('\n'),
  );

  const emptySummary = summarizeContextText('');
  const multilineSummary = summarizeContextText('one\r\ntwo\r\nthree');
  const singleLineSummary = summarizeContextText('only line');

  const metrics = {
    // --- path normalisation -------------------------------------------------------------------
    normalizesBackslashes: flag(normalizeContextPath('src\\a\\b.ts') === 'src/a/b.ts'),
    stripsLeadingDotSlash: flag(normalizeContextPath('./src/a.ts') === 'src/a.ts'),
    stripsLeadingSlashes: flag(normalizeContextPath('/src/a.ts') === 'src/a.ts'),
    normalizeIsIdempotent: flag(
      normalizeContextPath(normalizeContextPath('./src\\a.ts')) === 'src/a.ts',
    ),

    // --- automatic tiering --------------------------------------------------------------------
    // Source is the only kind that competes for tier 2 and stays discoverable.
    sourceIsTierTwo: flag(
      pathOf('src/engine.ts').kind === 'source'
        && pathOf('src/engine.ts').tier === 2
        && pathOf('src/engine.ts').discoverable === true,
    ),
    // A lockfile is reachable cheaply, but it must not expand into source context.
    metadataIsTierOne: flag(
      pathOf('pnpm-lock.yaml').kind === 'metadata'
        && pathOf('pnpm-lock.yaml').tier === 1
        && pathOf('pnpm-lock.yaml').discoverable === true,
    ),
    // Every default ignored directory is tier 0, and the reason names the offending segment.
    ignoresEveryDefaultDirectory: flag(
      ignoredDirectories.every((directory) => {
        const classification = pathOf(`${directory}/thing.ts`);
        return classification.kind === 'ignored'
          && classification.tier === 0
          && classification.discoverable === false
          && classification.reason.includes(directory);
      }),
    ),
    // Nested ignored directories are caught at any depth, not only under the root.
    ignoresNestedDirectory: flag(
      pathOf('packages/a/node_modules/b/index.js').kind === 'ignored'
        && pathOf('packages/a/dist/c.js').kind === 'ignored',
    ),
    // Binary content never becomes text context, whatever the extension case is.
    binaryIsTierZero: flag(
      pathOf('assets/logo.png').kind === 'binary'
        && pathOf('assets/logo.PNG').tier === 0
        && pathOf('assets/logo.PNG').discoverable === false,
    ),
    // Generated artifacts are deferred, both by name pattern and by /generated/ directory.
    generatedIsDeferred: flag(
      pathOf('src/schema.generated.ts').kind === 'generated'
        && pathOf('web/app.bundle.js').kind === 'generated'
        && pathOf('src/generated/api.ts').kind === 'generated'
        && pathOf('web/app.min.css').tier === 0,
    ),
    // An ignored directory wins over being generated: the cheaper reason is reported.
    ignoreBeatsGenerated: flag(pathOf('dist/app.min.js').kind === 'ignored'),
    // An explicit request bypasses every automatic filter.
    explicitBypassesFilters: flag(
      pathOf('node_modules/pkg/index.js', 'explicit').tier === 3
        && pathOf('node_modules/pkg/index.js', 'explicit').discoverable === true
        && pathOf('assets/logo.png', 'explicit').tier === 3
        && pathOf('src/a.ts', 'explicit').tier === 3,
    ),
    // Explicit mode still reports the kind it bypassed, so a caller can warn.
    explicitStillClassifies: flag(
      pathOf('node_modules/pkg/index.js', 'explicit').kind === 'ignored'
        && pathOf('assets/logo.png', 'explicit').kind === 'binary',
    ),
    // Extension matching is case-insensitive, so an upper-case asset is still binary.
    binaryExtensionIsCaseInsensitive: flag(
      pathOf('ASSETS/LOGO.PNG').kind === 'binary'
        && pathOf('ASSETS/LOGO.PNG').tier === 0,
    ),
    // Every ignore glob is a negation, so a missing one silently widens discovery.
    ignoreGlobsCoverEveryDefaultDirectory: flag(
      ignoredDirectories.every((directory) => ignoreGlobs.has(`!**/${directory}/**`)),
    ),

    // --- content sniffing ---------------------------------------------------------------------
    // A NUL byte is the binary signal for both representations.
    detectsBinaryBytes: flag(
      isBinaryContent(new Uint8Array([104, 105, 0, 106])) === true
        && isBinaryContent(new Uint8Array([104, 105, 106])) === false,
    ),
    detectsBinaryString: flag(
      isBinaryContent('plain text') === false && isBinaryContent('has\u0000nul') === true,
    ),
    // Only the first 8192 bytes are sniffed, so a NUL late in a large file is not a binary signal.
    sniffsBinaryHeadOnly: flag(
      isBinaryContent(new Uint8Array(8192).fill(65)) === false
        && isBinaryContent(Uint8Array.from([...new Uint8Array(9000).fill(65), 0])) === false,
    ),
    // A generated banner is recognised in the common comment shapes, including a bare "do not edit"
    // header that no other alternative matches.
    detectsGeneratedBanner: flag(
      isGeneratedContent('// Code generated by tool. DO NOT EDIT.') === true
        && isGeneratedContent('# auto-generated file') === true
        && isGeneratedContent('/* machine generated */') === true
        && isGeneratedContent('<!-- do not edit -->') === true,
    ),
    generatedBannerOnlyAtFileStart: flag(
      isGeneratedContent(`${'padding line\n'.repeat(1000)}// do not edit`) === false,
    ),
    plainContentIsNotGenerated: flag(isGeneratedContent('const value = 1;\n') === false),

    // --- fingerprint ---------------------------------------------------------------------------
    fingerprintIsStableSha256: flag(
      fingerprintContent('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    ),
    fingerprintReadsBytes: flag(
      fingerprintContent(new Uint8Array([97, 98, 99])) === fingerprintContent('abc'),
    ),

    // --- text summary --------------------------------------------------------------------------
    // Byte length, not character length, so a multi-byte file is not under-counted.
    summaryCountsBytes: flag(summarizeContextText('漢字').byteLength === 6),
    // An empty file has no lines instead of one phantom line.
    summaryEmptyHasNoLines: flag(emptySummary.lineCount === 0 && emptySummary.byteLength === 0),
    summaryCountsLines: flag(multilineSummary.lineCount === 3 && singleLineSummary.lineCount === 1),
    // Imports are collected from every supported form and de-duplicated.
    summaryCollectsImports: flag(
      summarizeContextText(importHeavy).imports.join(',')
        === 'first-package,@scope/second,third-package,fourth-package',
    ),
    summaryCollectsExportsAndSymbols: flag(
      summarizeContextText(symbolSource).exports.join(',') === 'alpha,Beta'
        && summarizeContextText(symbolSource).symbols.join(',')
          === 'alpha,Beta,Gamma,delta,epsilon,zeta',
    ),
    // Each list is bounded, so one pathological file cannot inflate the summary.
    summaryCapsImports: flag(summarizeContextText(manyImports).imports.length === 128),
    summaryCapsSymbols: flag(summarizeContextText(manySymbols).symbols.length === 256),

    // --- line diff -----------------------------------------------------------------------------
    // An unchanged body has no diff to show.
    diffUndefinedWhenEqual: flag(createLineDiff('a\nb', 'a\nb') === undefined),
    // The hunk header reports the changed region, not the whole file.
    diffTrimsUnchangedEdges: flag(
      diff?.startsWith('@@ lines 2-2 @@') === true
        && diff.includes('-b') === true
        && diff.includes('+B') === true
        && diff.includes('-a') === false
        && diff.includes('-d') === false,
    ),
    // A pure append keeps the shared prefix out of the hunk.
    diffAppendKeepsPrefix: flag(
      appended?.startsWith('@@ lines 3-3 @@') === true
        && appended.includes('+c') === true
        && appended.includes('-a') === false,
    ),
    // The diff itself is bounded, so a whole-file rewrite cannot blow the context budget.
    diffCapsLines: flag(longDiff.split('\n').length === 160),
  };

  // Every metric is a boolean turned into 1/0: a wrongly discovered binary or a missing cap has to
  // move a number, not just a test name.
  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
