import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STRUCTURAL_QUERY_LIMIT,
  DEFAULT_STRUCTURAL_REF,
  formatStructuralIndex,
  formatStructuralQuery,
  parseCodeIndexArgs,
  parseCodeQueryArgs,
  runCodeCommand,
  type StructuralQueryReport,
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
