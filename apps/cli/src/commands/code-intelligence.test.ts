import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STRUCTURAL_QUERY_LIMIT,
  DEFAULT_STRUCTURAL_REF,
  formatStructuralDeletion,
  formatStructuralImpact,
  formatStructuralIndex,
  formatStructuralQuery,
  formatStructuralRetention,
  formatStructuralRetentionSweep,
  formatStructuralReview,
  formatStructuralStatus,
  parseCodeImpactArgs,
  parseCodeIndexArgs,
  parseCodeQueryArgs,
  parseCodeRetentionArgs,
  parseCodeReviewArgs,
  parseCodeStatusArgs,
  runCodeCommand,
  type CodeCommand,
  type StructuralDeletionReport,
  type StructuralImpactReport,
  type StructuralIndexReport,
  type StructuralQueryReport,
  type StructuralRetentionReport,
  type StructuralReviewReport,
  type StructuralStatusReport,
} from './code-intelligence.js';

describe('parseCodeIndexArgs', () => {
  it('accepts the documented forms and defaults the ref', () => {
    expect(parseCodeIndexArgs([])).toEqual({ ok: true, value: { kind: 'code-index', json: false } });
    expect(parseCodeIndexArgs(['--path', '/repo', '--ref', 'refs/remotes/origin/dev', '--json'])).toEqual({
      ok: true,
      value: { kind: 'code-index', path: '/repo', ref: 'refs/remotes/origin/dev', json: true },
    });
  });

  it('refuses an unknown flag, a repeated flag and a flag with no value', () => {
    for (const args of [['--wat'], ['--path', '/a', '--path', '/b'], ['--ref'], ['--json', '--json'], ['extra']]) {
      expect(parseCodeIndexArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

describe('parseCodeQueryArgs', () => {
  it('defaults the limit and accepts symbols filters', () => {
    expect(parseCodeQueryArgs(['symbols'])).toEqual({
      ok: true,
      value: { kind: 'code-query', query: 'symbols', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeQueryArgs(['symbols', '--name', 'parse', '--path-prefix', 'src/', '--limit', '5'])).toEqual({
      ok: true,
      value: {
        kind: 'code-query',
        query: 'symbols',
        limit: 5,
        json: false,
        name: 'parse',
        pathPrefix: 'src/',
      },
    });
  });

  it('requires the scope each navigation kind needs', () => {
    expect(parseCodeQueryArgs(['callers', '--name', 'run'])).toEqual({
      ok: true,
      value: { kind: 'code-query', query: 'callers', name: 'run', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeQueryArgs(['references', '--name', 'Base'])).toEqual({
      ok: true,
      value: { kind: 'code-query', query: 'references', name: 'Base', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeQueryArgs(['heritage', '--name', 'Base'])).toEqual({
      ok: true,
      value: { kind: 'code-query', query: 'heritage', name: 'Base', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeQueryArgs(['dependents', '--target', 'src/b.ts', '--limit', '5'])).toEqual({
      ok: true,
      value: { kind: 'code-query', query: 'dependents', targetPath: 'src/b.ts', limit: 5, json: false },
    });
    for (const args of [
      ['callers'],
      ['callers', '--name', ''],
      ['callers', '--name', 'run', '--target', 'src/b.ts'],
      ['callers', '--name', 'run', '--path-prefix', 'src/'],
      ['references'],
      ['references', '--name', ''],
      ['references', '--name', 'Base', '--target', 'src/b.ts'],
      ['references', '--name', 'Base', '--path-prefix', 'src/'],
      ['references', '--name', 'Base', '--file', 'src/a.ts'],
      ['references', '--name', '   '],
      ['heritage'],
      ['heritage', '--name', ''],
      ['heritage', '--name', 'Base', '--target', 'src/b.ts'],
      ['heritage', '--name', 'Base', '--path-prefix', 'src/'],
      ['heritage', '--name', 'Base', '--file', 'src/a.ts'],
      ['heritage', '--name', '   '],
      ['dependents'],
      ['dependents', '--target', ''],
      ['dependents', '--target', 'src/b.ts', '--name', 'run'],
      ['dependents', '--target', '/abs/b.ts'],
      ['dependents', '--target', 'a/../../b.ts'],
      ['callers', '--name', '   '],
      ['dependents', '--target', '   '],
      // The store refuses `.`, `..` and empty segments; a target with one names
      // nothing a generation holds, so it refuses instead of answering empty.
      ['dependents', '--target', './src/b.ts'],
      ['dependents', '--target', 'src/./b.ts'],
      ['dependents', '--target', 'src//b.ts'],
      ['dependents', '--target', 'src/b.ts/'],
    ]) {
      expect(parseCodeQueryArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    // The rule is the store's own `isRepoRelativePath`, so a literal backslash and a
    // top-level `C:`-named file are accepted and an absolute path is not.
    expect(parseCodeQueryArgs(['dependents', '--target', 'a\\b.ts'])).toMatchObject({ ok: true });
    expect(parseCodeQueryArgs(['dependents', '--target', 'C:\\repo\\b.ts'])).toMatchObject({ ok: true });
    expect(parseCodeQueryArgs(['dependents', '--target', 'C:/src/b.ts'])).toMatchObject({ ok: true });
    // The MCP schema trims a name, so a padded one must answer the same here.
    expect(parseCodeQueryArgs(['callers', '--name', ' run '])).toMatchObject({
      ok: true,
      value: { name: 'run' },
    });
  });

  it('requires a repo-relative --file for imports, callees and skeleton, and refuses it on every other kind', () => {
    expect(parseCodeQueryArgs(['imports', '--file', 'src/a.ts'])).toMatchObject({
      ok: true,
      value: { kind: 'code-query', query: 'imports', filePath: 'src/a.ts', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT },
    });
    expect(parseCodeQueryArgs(['callees', '--file', 'src/a.ts'])).toMatchObject({
      ok: true,
      value: { kind: 'code-query', query: 'callees', filePath: 'src/a.ts', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT },
    });
    expect(parseCodeQueryArgs(['skeleton', '--file', 'src/a.ts'])).toMatchObject({
      ok: true,
      value: { kind: 'code-query', query: 'skeleton', filePath: 'src/a.ts', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT },
    });
    for (const args of [
      ['imports'],
      ['imports', '--file', ''],
      ['imports', '--file', '/abs/a.ts'],
      ['imports', '--file', './src/a.ts'],
      ['imports', '--file', 'src/a.ts', '--name', 'run'],
      ['imports', '--file', 'src/a.ts', '--target', 'src/a.ts'],
      ['callees'],
      ['callees', '--file', ''],
      ['callees', '--file', '/abs/a.ts'],
      ['callees', '--file', './src/a.ts'],
      ['callees', '--file', 'src/a.ts', '--name', 'run'],
      ['callees', '--file', 'src/a.ts', '--path-prefix', 'src/'],
      ['callees', '--file', 'src/a.ts', '--target', 'src/a.ts'],
      ['skeleton'],
      ['skeleton', '--file', ''],
      ['skeleton', '--file', '/abs/a.ts'],
      ['skeleton', '--file', './src/a.ts'],
      ['skeleton', '--file', 'src/a.ts', '--name', 'run'],
      ['skeleton', '--file', 'src/a.ts', '--path-prefix', 'src/'],
      ['skeleton', '--file', 'src/a.ts', '--target', 'src/a.ts'],
      ['symbols', '--file', 'src/a.ts'],
      ['summary', '--file', 'src/a.ts'],
      ['callers', '--name', 'run', '--file', 'src/a.ts'],
      ['dependents', '--target', 'src/a.ts', '--file', 'src/a.ts'],
    ]) {
      expect(parseCodeQueryArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a summary carrying a symbol filter', () => {
    expect(parseCodeQueryArgs(['summary', '--name', 'parse'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(parseCodeQueryArgs(['summary', '--path-prefix', 'src/'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses an unknown kind, a non-numeric limit, a zero limit, a repeated limit and an over-limit', () => {
    for (const args of [
      ['everything'],
      [],
      ['summary', '--limit', 'ten'],
      ['summary', '--limit', '0'],
      ['summary', '--limit'],
      ['summary', '--limit', '5', '--limit', '6'],
      ['summary', '--limit', '2001'],
    ]) {
      expect(parseCodeQueryArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

const GENERATION = 'sha256:' + 'a'.repeat(64);

describe('parseCodeRetentionArgs', () => {
  it('requires --keep and bounds both counts', () => {
    expect(parseCodeRetentionArgs(['plan', '--keep', '2'])).toEqual({
      ok: true,
      value: { kind: 'code-retention-plan', keep: 2, json: false },
    });
    expect(parseCodeRetentionArgs(['plan', '--keep', '2', '--limit', '10', '--json'])).toEqual({
      ok: true,
      value: { kind: 'code-retention-plan', keep: 2, limit: 10, json: true },
    });
    for (const args of [
      ['plan'],
      ['plan', '--keep', '0'],
      ['plan', '--keep', '1001'],
      ['plan', '--keep', '5', '--limit', '4'],
      ['plan', '--keep', '5', '--limit', '2001'],
      ['plan', '--keep', '5', '--keep', '6'],
      ['plan', '--keep'],
      ['plan', '--unknown'],
      ['prune'],
    ]) {
      expect(parseCodeRetentionArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('sweeps with exactly one mode and a required keep', () => {
    expect(parseCodeRetentionArgs(['sweep', '--keep', '2', '--dry-run'])).toEqual({
      ok: true,
      value: { kind: 'code-retention-sweep', keep: 2, apply: false, json: false },
    });
    expect(parseCodeRetentionArgs(['sweep', '--keep', '2', '--apply', '--json'])).toEqual({
      ok: true,
      value: { kind: 'code-retention-sweep', keep: 2, apply: true, json: true },
    });
    expect(parseCodeRetentionArgs(['sweep', '--keep', '2', '--apply', '--delete-policy-stale'])).toEqual({
      ok: true,
      value: { kind: 'code-retention-sweep', keep: 2, apply: true, deletePolicyStale: true, json: false },
    });
    for (const args of [
      ['sweep'],
      ['sweep', '--keep', '2'],
      ['sweep', '--dry-run'],
      ['sweep', '--keep', '2', '--dry-run', '--apply'],
      ['sweep', '--keep', '0', '--dry-run'],
      ['sweep', '--keep', '1001', '--dry-run'],
      ['sweep', '--keep', '2', '--dry-run', '--limit', '5'],
      ['sweep', '--keep', '2', '--apply', '--delete-policy-stale', '--delete-policy-stale'],
      // The sweep walks every repository, so a checkout-scoped flag is a usage error.
      ['sweep', '--keep', '2', '--dry-run', '--path', '/tmp/repo'],
      ['sweep', '--keep', '2', '--dry-run', '--ref', 'refs/heads/main'],
    ]) {
      expect(parseCodeRetentionArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('accepts one full generation id and refuses anything else', () => {
    expect(parseCodeRetentionArgs(['delete', GENERATION])).toEqual({
      ok: true,
      value: { kind: 'code-retention-delete', generationId: GENERATION, json: false },
    });
    for (const args of [
      ['delete'],
      ['delete', 'sha256:' + 'A'.repeat(64)],
      ['delete', 'sha256:abc'],
      ['delete', GENERATION.slice(0, 20)],
      ['delete', GENERATION, '--keep', '2'],
    ]) {
      expect(parseCodeRetentionArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

describe('code retention output', () => {
  const plan = {
    repositoryId: 'repo:v1:test',
    keep: 2,
    droppable: [{ generationId: GENERATION, ref: 'refs/remotes/origin/main', commitSha: 'b'.repeat(40) }],
    blocked: [{ generationId: 'sha256:' + 'c'.repeat(64), ref: 'refs/remotes/origin/main', commitSha: 'd'.repeat(40) }],
    truncated: false,
  } as const;

  it('prints the plan and warns when the page was full', () => {
    const printed = formatStructuralRetention(plan);
    expect(printed).toContain('keep 2 · droppable 1 · blocked 1 · truncated no');
    expect(printed).toContain(`droppable ${GENERATION}`);
    expect(printed).not.toContain('more generations may exist');

    expect(formatStructuralRetention({ ...plan, truncated: true })).toContain('more generations may exist');
    expect(formatStructuralDeletion({ generationId: GENERATION })).toBe(`deleted ${GENERATION}`);
  });

  it('answers 0 on success and 1 when a delete is refused', async () => {
    const lines: string[] = [];
    const write = (line: string): void => void lines.push(line);

    expect(await runCodeCommand({ kind: 'code-retention-plan', keep: 2, json: false }, {}, write, write)).toBe(1);
    expect(lines.at(-1)).toContain('not available');

    const exit = await runCodeCommand(
      { kind: 'code-retention-delete', generationId: GENERATION, json: false },
      { retentionDelete: async () => { throw new Error('structural generation ' + GENERATION + ' is still referenced'); } },
      write,
      write,
    );
    expect(exit).toBe(1);
    expect(lines.at(-1)).toContain('still referenced');

    const ok = await runCodeCommand(
      { kind: 'code-retention-delete', generationId: GENERATION, json: false },
      { retentionDelete: async () => ({ generationId: GENERATION }) },
      write,
      write,
    );
    expect(ok).toBe(0);
    expect(lines.at(-1)).toBe(`deleted ${GENERATION}`);
  });

  it('prints the sweep and warns when either page was full', async () => {
    const sweep = {
      keep: 2,
      applied: false,
      repositories: [{
        repositoryId: 'repo:v1:test',
        kept: 2,
        droppable: 1,
        blocked: 0,
        deleted: 0,
        deletedPolicyStale: 0,
        failures: [],
        truncated: false,
      }],
      repositoryPageTruncated: false,
    } as const;

    const printed = formatStructuralRetentionSweep(sweep);
    expect(printed).toContain('planned (dry-run) keep 2 repositories 1');
    expect(printed).toContain('repo:v1:test kept 2 droppable 1 blocked 0 deleted 0');
    expect(printed).not.toContain('more repositories may exist');

    expect(formatStructuralRetentionSweep({ ...sweep, repositoryPageTruncated: true }))
      .toContain('more repositories may exist');
    expect(formatStructuralRetentionSweep({
      ...sweep,
      applied: true,
      repositories: [{ ...sweep.repositories[0], deleted: 1, truncated: true }],
    })).toContain('repo:v1:test may hold more generations');
    expect(formatStructuralRetentionSweep({
      ...sweep,
      applied: true,
      repositories: [{ ...sweep.repositories[0], deletedPolicyStale: 2 }],
    })).toContain('deleted-policy-stale 2');

    const lines: string[] = [];
    const write = (line: string): void => void lines.push(line);
    expect(await runCodeCommand({ kind: 'code-retention-sweep', keep: 2, apply: false, json: false }, {}, write, write)).toBe(1);
    expect(lines.at(-1)).toContain('not available');

    const applied = await runCodeCommand(
      { kind: 'code-retention-sweep', keep: 2, apply: true, json: false },
      { retentionSweep: async () => sweep },
      write,
      write,
    );
    expect(applied).toBe(0);
    expect(lines.at(-1)).toContain('repo:v1:test');

    const failed = await runCodeCommand(
      { kind: 'code-retention-sweep', keep: 2, apply: true, json: false },
      {
        retentionSweep: async () => ({
          ...sweep,
          applied: true,
          repositories: [{ ...sweep.repositories[0], failures: [`${GENERATION}: still referenced`] }],
        }),
      },
      write,
      write,
    );
    // A refused deletion is a nonzero exit even though the other repositories were swept.
    expect(failed).toBe(1);
    expect(lines.at(-1)).toContain('still referenced');

    let received: { keep: number; apply: boolean; deletePolicyStale?: boolean } | undefined;
    await runCodeCommand(
      { kind: 'code-retention-sweep', keep: 2, apply: true, deletePolicyStale: true, json: true },
      { retentionSweep: async (input) => { received = input; return sweep; } },
      write,
      write,
    );
    expect(received).toEqual({ keep: 2, apply: true, deletePolicyStale: true });
  });
});

const report: StructuralQueryReport = {
  query: 'symbols',
  generationId: 'sha256:' + '1'.repeat(64),
  symbols: [{ path: 'src/a.ts', name: 'alpha', kind: 'function', startLine: 3 }],
  truncated: true,
  unparsedPaths: ['src/broken.ts'],
  unparsedTruncated: false,
  fileCount: 0,
  symbolCount: 1,
  unparsedCount: 1,
  languages: [],
};

describe('parseCodeStatusArgs', () => {
  it('defaults the limit and accepts the shared location flags', () => {
    expect(parseCodeStatusArgs([])).toEqual({
      ok: true,
      value: { kind: 'code-status', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeStatusArgs(['--limit', '5', '--path', '/tmp/repo', '--ref', 'refs/heads/main', '--json'])).toEqual({
      ok: true,
      value: { kind: 'code-status', limit: 5, path: '/tmp/repo', ref: 'refs/heads/main', json: true },
    });
  });

  it('refuses an unknown flag, a repeated flag, a flag with no value and a bad limit', () => {
    for (const args of [
      ['--unknown'],
      ['--limit', '5', '--limit', '6'],
      ['--path'],
      ['--limit', '0'],
      ['--limit', '2001'],
      ['--limit', 'ten'],
    ]) {
      expect(parseCodeStatusArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

describe('code status output', () => {
  const report = {
    repositoryId: 'repo:v1:test',
    generations: [
      {
        generationId: GENERATION,
        ref: 'refs/remotes/origin/main',
        commitSha: 'b'.repeat(40),
        writtenAt: '2026-12-04T10:00:00.000Z',
        schemaVersion: 1,
        fileCount: 42,
        skippedCount: 3,
      },
    ],
    truncated: false,
  } as const;

  it('lists one generation with its write time, coverage and schema', () => {
    const printed = formatStructuralStatus(report);
    expect(printed).toContain('structural generations for repo:v1:test (1)');
    expect(printed).toContain(GENERATION);
    expect(printed).toContain('written 2026-12-04T10:00:00.000Z files 42 skipped 3 schema 1');
    expect(printed).not.toContain('more generations may exist');
    // The store caps the stored skipped list, so a capped count must not read as exact.
    expect(formatStructuralStatus({
      ...report,
      generations: [{ ...report.generations[0], skippedTruncated: true }],
    })).toContain('skipped 3 (truncated)');
    // A generation written before coverage recording has no skipped answer at all.
    const uncovered = formatStructuralStatus({
      ...report,
      generations: [{
        generationId: GENERATION,
        ref: 'refs/remotes/origin/main',
        commitSha: 'b'.repeat(40),
        writtenAt: '2026-12-04T10:00:00.000Z',
        schemaVersion: 1,
        fileCount: 42,
      }],
    });
    // Pin the line itself: without this, a regression that printed no generation line would pass.
    expect(uncovered).toContain('files 42 schema 1');
    expect(uncovered).not.toContain('skipped');
  });

  it('says nothing is stored instead of printing an empty list, and warns when the page was full', () => {
    const empty = formatStructuralStatus({ repositoryId: 'repo:v1:test', generations: [], truncated: false });
    expect(empty).toContain('(0)');
    expect(empty).toContain('no structural generation is stored for this repository');
    expect(formatStructuralStatus({ ...report, truncated: true })).toContain('more generations may exist');
  });
});

describe('code command output', () => {
  it('prints the index generation and the query answer', () => {
    expect(formatStructuralIndex({
      generationId: 'sha256:' + '1'.repeat(64),
      ref: DEFAULT_STRUCTURAL_REF,
      commitSha: 'a'.repeat(40),
      repositoryId: 'repo',
      fileCount: 4,
      skippedPaths: ['docs/x.md'],
    })).toContain('files 4');

    const printed = formatStructuralQuery(report);
    expect(printed).toContain('src/a.ts:3 alpha (function)');
    expect(printed).toContain('truncated');
    expect(printed).toContain('src/broken.ts');
  });

  it('prints call sites and unrecorded files, and dependents with their specifier', () => {
    const callers: StructuralQueryReport = {
      ...report,
      query: 'callers',
      symbols: [],
      calls: [{ path: 'src/a.ts', startLine: 9, resolution: 'heuristic' }],
      unrecordedPaths: ['src/old.ts'],
      unrecordedTruncated: true,
    };
    const printedCallers = formatStructuralQuery(callers);
    expect(printedCallers).toContain('src/a.ts:9');
    expect(printedCallers).toContain('unrecorded calls in 1 (truncated): src/old.ts');
    expect(printedCallers).toContain('basis heuristic');

    const references: StructuralQueryReport = {
      ...report,
      query: 'references',
      symbols: [],
      references: [{ path: 'src/a.ts', startLine: 12, resolution: 'heuristic' }],
      unrecordedPaths: ['src/old.ts'],
      unrecordedTruncated: false,
    };
    const printedReferences = formatStructuralQuery(references);
    expect(printedReferences).toContain('structural references for ');
    expect(printedReferences).toContain('src/a.ts:12');
    expect(printedReferences).toContain('unrecorded references in 1: src/old.ts');
    expect(printedReferences).toContain('basis heuristic');
    expect(printedReferences).not.toContain('unrecorded calls in');

    const heritage: StructuralQueryReport = {
      ...report,
      query: 'heritage',
      symbols: [],
      heritage: [{ path: 'src/a.ts', relation: 'implements', startLine: 5, resolution: 'heuristic' }],
      unrecordedPaths: ['src/old.ts'],
      unrecordedTruncated: false,
      unresolvedPaths: ['src/mixed.ts'],
      unresolvedTruncated: true,
    };
    const printedHeritage = formatStructuralQuery(heritage);
    expect(printedHeritage).toContain('structural heritage for ');
    expect(printedHeritage).toContain('src/a.ts:5 implements');
    expect(printedHeritage).toContain('unrecorded heritage in 1: src/old.ts');
    expect(printedHeritage).toContain('unresolved heritage in 1 (truncated): src/mixed.ts');
    expect(printedHeritage).toContain('basis heuristic');
    expect(printedHeritage).not.toContain('unrecorded references in');

    const dependents: StructuralQueryReport = {
      ...report,
      query: 'dependents',
      symbols: [],
      dependents: [{ path: 'src/a.ts', specifier: './b.js', resolution: 'heuristic' }],
    };
    const printedDependents = formatStructuralQuery(dependents);
    expect(printedDependents).toContain('src/a.ts -> ./b.js');
    expect(printedDependents).toContain('basis heuristic');

    const imports: StructuralQueryReport = {
      ...report,
      query: 'imports',
      symbols: [],
      imports: [{ specifier: './b.js', kind: 'static', startLine: 3, resolution: 'heuristic' }],
      importsPresent: true,
    };
    const printedImports = formatStructuralQuery(imports);
    expect(printedImports).toContain('3 static ./b.js');
    expect(printedImports).toContain('basis heuristic');

    // An empty list from a path the generation never stored must not read as "no imports".
    const absent = formatStructuralQuery({ ...imports, imports: [], importsPresent: false });
    expect(absent).toContain('no record for this path in the generation');
  });

  it('prints one file skeleton with its language and says when the record is absent', () => {
    const skeleton: StructuralQueryReport = {
      ...report,
      query: 'skeleton',
      symbols: [{ path: 'src/a.ts', name: 'alpha', kind: 'function', startLine: 3 }],
      truncated: false,
      language: 'typescript',
      skeletonPresent: true,
    };
    const printed = formatStructuralQuery(skeleton);
    expect(printed).toContain('structural skeleton for ');
    expect(printed).toContain('(typescript)');
    expect(printed).toContain('3 alpha (function)');

    // An empty list from a path the generation never stored must not read as "no symbols".
    const { language: _language, ...withoutLanguage } = skeleton;
    const absent = formatStructuralQuery({ ...withoutLanguage, symbols: [], skeletonPresent: false });
    expect(absent).toContain('no record for this path in the generation');

    // A present record that defines nothing is not absence: no "no record" line, still a count.
    const empty = formatStructuralQuery({ ...skeleton, symbols: [] });
    expect(empty).toContain('(0)');
    expect(empty).not.toContain('no record for this path');
  });

  it('prints one file callees and keeps absent, unrecorded and no-calls apart', () => {
    const callees: StructuralQueryReport = {
      ...report,
      query: 'callees',
      symbols: [],
      callees: [{ path: 'src/a.ts', callee: 'run', startLine: 4, resolution: 'heuristic' }],
      callsRecorded: true,
      calleesPresent: true,
    };
    const printed = formatStructuralQuery(callees);
    expect(printed).toContain('structural callees for ');
    expect(printed).toContain('4 run');
    expect(printed).toContain('basis heuristic');

    const unrecorded = formatStructuralQuery({ ...callees, callees: [], callsRecorded: false });
    expect(unrecorded).toContain('calls were not recorded');
    expect(unrecorded).not.toContain('no record for this path');

    const absent = formatStructuralQuery({ ...callees, callees: [], calleesPresent: false });
    expect(absent).toContain('no record for this path in the generation');
    expect(absent).not.toContain('calls were not recorded');

    // A present record that genuinely calls nothing is not absence and not "not recorded".
    const noCalls = formatStructuralQuery({ ...callees, callees: [] });
    expect(noCalls).toContain('(0)');
    expect(noCalls).not.toContain('no record for this path');
    expect(noCalls).not.toContain('calls were not recorded');

    // A present record never prints either absence line, even when it does have hits.
    expect(printed).not.toContain('no record for this path');
    expect(printed).not.toContain('calls were not recorded');

    const capped = formatStructuralQuery({
      ...callees,
      truncated: true,
      unparsedPaths: ['src/broken.ts'],
      unparsedTruncated: true,
    });
    expect(capped).toContain('truncated: raise --limit for the rest');
    expect(capped).toContain('unparsed 1 (truncated): src/broken.ts');
  });

  it('marks a capped skipped or unparsed list as truncated', () => {
    expect(formatStructuralIndex({
      generationId: 'sha256:' + '1'.repeat(64),
      ref: DEFAULT_STRUCTURAL_REF,
      commitSha: 'a'.repeat(40),
      repositoryId: 'repo',
      fileCount: 4,
      skippedPaths: ['docs/x.md'],
      skippedTruncated: true,
    })).toContain('skipped 1 (truncated)');

    expect(formatStructuralQuery({ ...report, unparsedTruncated: true })).toContain('unparsed 1 (truncated)');
    expect(formatStructuralQuery({
      query: 'summary',
      generationId: report.generationId,
      symbols: [],
      truncated: true,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 4,
      symbolCount: 9,
      unparsedCount: 0,
      languages: [{ language: 'typescript', fileCount: 4 }],
    })).toContain('truncated: raise --limit for more languages');
  });

  it('answers 0 on success and 1 when the service is missing', async () => {
    const lines: string[] = [];
    const write = (line: string): void => void lines.push(line);

    expect(await runCodeCommand({ kind: 'code-query', query: 'symbols', limit: 5, json: true }, {}, write, write)).toBe(1);
    expect(lines.at(-1)).toContain('not available');

    const exit = await runCodeCommand(
      { kind: 'code-query', query: 'symbols', limit: 5, json: false },
      { query: async () => report },
      write,
      write,
    );
    expect(exit).toBe(0);
    expect(lines.at(-1)).toContain('src/a.ts:3');
  });
});

describe('parseCodeImpactArgs', () => {
  it('requires a base ref and defaults the limit', () => {
    expect(parseCodeImpactArgs(['--base', 'refs/heads/main'])).toEqual({
      ok: true,
      value: { kind: 'code-impact', baseRef: 'refs/heads/main', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeImpactArgs(['--base', 'refs/heads/main', '--ref', 'refs/remotes/origin/main', '--limit', '7', '--json']))
      .toEqual({
        ok: true,
        value: {
          kind: 'code-impact',
          baseRef: 'refs/heads/main',
          limit: 7,
          json: true,
          ref: 'refs/remotes/origin/main',
        },
      });
  });

  it('refuses a missing base, a repeated base, an unknown flag and a bad limit', () => {
    for (const args of [
      [],
      ['--ref', 'refs/heads/main'],
      ['--base', 'a', '--base', 'b'],
      ['--base', 'a', '--limit', '0'],
      ['--base', 'a', '--limit', '2001'],
      ['--base', 'a', '--unknown'],
      ['--base'],
    ]) {
      expect(parseCodeImpactArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

const impactReport = {
  baseRef: 'refs/heads/main',
  headRef: 'refs/remotes/origin/main',
  changeSet: {
    changes: [
      { path: 'src/a.ts', change: 'modified' as const },
      { path: 'src/gone.ts', change: 'removed' as const },
    ],
    truncated: true,
  },
  impact: {
    basis: 'imports-only' as const,
    targets: [
      {
        path: 'src/a.ts',
        symbols: [{ path: 'src/a.ts', name: 'alpha', kind: 'function' as const, container: '', startLine: 1, endLine: 2, exported: true }],
        symbolsTruncated: false,
        dependents: [{ path: 'src/b.ts', specifier: './a', resolution: 'heuristic' as const }],
        dependentsTruncated: false,
      },
    ],
    missingPaths: ['src/gone.ts'],
    truncated: false,
    unparsedPaths: ['src/broken.ts'],
    unparsedTruncated: false,
  },
};

describe('code impact output', () => {
  it('prints the change set, the basis and the unparsed or missing sides', () => {
    const printed = formatStructuralImpact(impactReport);
    expect(printed).toContain('structural impact refs/heads/main..refs/remotes/origin/main');
    expect(printed).toContain('modified src/a.ts');
    expect(printed).toContain('removed src/gone.ts');
    expect(printed).toContain('(truncated)');
    expect(printed).toContain('basis imports-only · targets 1');
    expect(printed).toContain('src/a.ts symbols 1 dependents 1 [alpha]');
    expect(printed).toContain('missing from the head generation 1: src/gone.ts');
    expect(printed).toContain('src/broken.ts');
  });

  it('answers 0 on success and 1 when the impact service is missing', async () => {
    const lines: string[] = [];
    const write = (line: string): void => void lines.push(line);

    expect(await runCodeCommand(
      { kind: 'code-impact', baseRef: 'refs/heads/main', limit: 5, json: false },
      {},
      write,
      write,
    )).toBe(1);
    expect(lines.at(-1)).toContain('not available');

    const exit = await runCodeCommand(
      { kind: 'code-impact', baseRef: 'refs/heads/main', limit: 5, json: false },
      { impact: async () => impactReport },
      write,
      write,
    );
    expect(exit).toBe(0);
    expect(lines.at(-1)).toContain('basis imports-only');
  });
});

describe('parseCodeReviewArgs', () => {
  it('shares the impact shape and requires a base ref', () => {
    expect(parseCodeReviewArgs(['--base', 'refs/heads/main'])).toEqual({
      ok: true,
      value: { kind: 'code-review', baseRef: 'refs/heads/main', limit: DEFAULT_STRUCTURAL_QUERY_LIMIT, json: false },
    });
    expect(parseCodeReviewArgs(['--base', 'refs/heads/main', '--ref', 'refs/remotes/origin/main', '--limit', '7', '--json']))
      .toEqual({
        ok: true,
        value: {
          kind: 'code-review',
          baseRef: 'refs/heads/main',
          limit: 7,
          json: true,
          ref: 'refs/remotes/origin/main',
        },
      });
  });

  it('refuses a limit above the review ceiling', () => {
    expect(parseCodeReviewArgs(['--base', 'a', '--limit', '500'])).toMatchObject({ ok: true });
    expect(parseCodeReviewArgs(['--base', 'a', '--limit', '501']))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a missing base and an unknown flag', () => {
    for (const args of [[], ['--ref', 'refs/heads/main'], ['--base', 'a', '--unknown']]) {
      expect(parseCodeReviewArgs(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});

const reviewReport = {
  baseRef: 'refs/heads/main',
  headRef: 'refs/remotes/origin/main',
  changeSet: {
    changes: [
      { path: 'src/a.ts', change: 'modified' as const },
      { path: 'src/gone.ts', change: 'removed' as const },
    ],
    truncated: false,
  },
  evidence: {
    targets: [
      {
        path: 'src/a.ts',
        change: 'modified' as const,
        symbolChanges: [
          { path: 'src/a.ts', change: 'moved' as const, name: 'beta', kind: 'function' as const, container: '', exported: true, from: { startLine: 7, endLine: 9 }, to: { startLine: 9, endLine: 11 } },
          { path: 'src/a.ts', change: 'added' as const, name: 'delta', kind: 'function' as const, container: '', exported: true },
          { path: 'src/a.ts', change: 'export-changed' as const, name: 'gamma', kind: 'function' as const, container: '', exported: false },
        ],
        symbolChangesTruncated: false,
        related: [
          { path: 'src/a.test.ts', relation: 'likely-test' as const, detail: 'imports' },
          { path: 'src/caller.ts', relation: 'calls' as const, detail: 'beta', line: 2 },
        ],
        relatedTruncated: false,
      },
      {
        path: 'src/gone.ts',
        change: 'removed' as const,
        symbolChanges: [],
        symbolChangesTruncated: false,
        related: [],
        relatedTruncated: false,
      },
    ],
    truncated: false,
    missingPaths: ['src/gone.ts'],
    missingTruncated: false,
    unparsedPaths: [],
    unparsedTruncated: false,
    callsUnrecordedPaths: ['src/old.ts'],
    callsUnrecordedTruncated: false,
  },
};

describe('code review output', () => {
  it('prints symbol changes, leads and the honesty sides', () => {
    const printed = formatStructuralReview(reviewReport);
    expect(printed).toContain('structural review refs/heads/main..refs/remotes/origin/main');
    expect(printed).toContain('modified src/a.ts');
    expect(printed).toContain('moved beta 7-9 to 9-11');
    expect(printed).toContain('added delta');
    expect(printed).toContain('export-changed gamma exported=false');
    expect(printed).toContain('likely-test src/a.test.ts imports');
    expect(printed).toContain('calls src/caller.ts:2 beta');
    expect(printed).toContain('missing from the head generation 1: src/gone.ts');
    expect(printed).toContain('calls unrecorded in 1: src/old.ts');
    expect(printed).toContain('basis stored symbols, imports and calls');
  });

  it('answers 0 on success and 1 when the review service is missing', async () => {
    const lines: string[] = [];
    const write = (line: string): void => void lines.push(line);

    expect(await runCodeCommand(
      { kind: 'code-review', baseRef: 'refs/heads/main', limit: 5, json: false },
      {},
      write,
      write,
    )).toBe(1);
    expect(lines.at(-1)).toContain('not available');

    const exit = await runCodeCommand(
      { kind: 'code-review', baseRef: 'refs/heads/main', limit: 5, json: false },
      { review: async () => reviewReport },
      write,
      write,
    );
    expect(exit).toBe(0);
    expect(lines.at(-1)).toContain('structural review');
  });
});

describe('code command trace propagation', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const indexReport = {
    generationId: GENERATION,
    ref: 'refs/remotes/origin/main',
    commitSha: 'b'.repeat(40),
    repositoryId: 'repo:v1:test',
    fileCount: 1,
  };
  const statusReport = { repositoryId: 'repo:v1:test', generations: [], truncated: false };
  const planReport = { repositoryId: 'repo:v1:test', keep: 1, droppable: [], blocked: [], truncated: false };
  const commands: readonly CodeCommand[] = [
    { kind: 'code-index', json: false },
    { kind: 'code-query', query: 'symbols', limit: 5, json: false },
    { kind: 'code-impact', baseRef: 'refs/heads/main', limit: 5, json: false },
    { kind: 'code-review', baseRef: 'refs/heads/main', limit: 5, json: false },
    { kind: 'code-status', limit: 5, json: false },
    { kind: 'code-retention-plan', keep: 1, json: false },
    { kind: 'code-retention-delete', generationId: GENERATION, json: false },
  ];

  async function runWithTrace(traceId?: string): Promise<Record<string, unknown>> {
    const received: Record<string, unknown> = {};
    const write = (): void => {};
    const dependencies = {
      ...(traceId === undefined ? {} : { traceId }),
      index: async (input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralIndexReport> => {
        received.index = input;
        return indexReport;
      },
      query: async (input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralQueryReport> => {
        received.query = input;
        return report;
      },
      impact: async (input: { readonly path: string; readonly baseRef: string; readonly headRef: string; readonly traceId?: string }): Promise<StructuralImpactReport> => {
        received.impact = input;
        return impactReport;
      },
      review: async (input: { readonly path: string; readonly baseRef: string; readonly headRef: string; readonly traceId?: string }): Promise<StructuralReviewReport> => {
        received.review = input;
        return reviewReport;
      },
      status: async (input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralStatusReport> => {
        received.status = input;
        return statusReport;
      },
      retentionPlan: async (input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralRetentionReport> => {
        received.retentionPlan = input;
        return planReport;
      },
      retentionDelete: async (input: { readonly path: string; readonly ref: string; readonly generationId: string; readonly traceId?: string }): Promise<StructuralDeletionReport> => {
        received.retentionDelete = input;
        return { generationId: input.generationId };
      },
    };
    for (const command of commands) expect(await runCodeCommand(command, dependencies, write, write)).toBe(0);
    return received;
  }

  it('forwards a validated trace id to every structural dependency', async () => {
    const received = await runWithTrace(traceId);
    expect(Object.keys(received).sort()).toEqual([
      'impact', 'index', 'query', 'retentionDelete', 'retentionPlan', 'review', 'status',
    ]);
    for (const input of Object.values(received)) expect(input).toMatchObject({ traceId });
  });

  it('omits malformed and absent trace ids from dependency inputs', async () => {
    for (const invalid of [undefined, 'not-a-trace-id', `${'a'.repeat(32)}-\n`]) {
      const received = await runWithTrace(invalid);
      for (const input of Object.values(received)) expect(input).not.toHaveProperty('traceId');
    }
  });
});
