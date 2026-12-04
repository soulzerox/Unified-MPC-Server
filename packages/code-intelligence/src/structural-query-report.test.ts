import { describe, expect, it } from 'vitest';
import type {
  CallersReport,
  DependentsReport,
  ImportsAnswer,
  RepoSummary,
  SkeletonAnswer,
  SymbolReport,
} from './structural-query.js';
import {
  DEFAULT_STRUCTURAL_QUERY_LIMIT,
  composeStructuralQueryReport,
} from './structural-query-report.js';

const generationId = `sha256:${'a'.repeat(64)}`;

const symbols: SymbolReport = {
  items: [{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 4 }],
  truncated: true,
  unparsedPaths: ['b.ts'],
  unparsedTruncated: true,
};

const summary: RepoSummary = {
  fileCount: 2,
  symbolCount: 3,
  unparsedCount: 1,
  languages: [{ language: 'typescript', fileCount: 2 }],
  truncated: false,
};

describe('composeStructuralQueryReport', () => {
  it('shares the CLI default', () => {
    expect(DEFAULT_STRUCTURAL_QUERY_LIMIT).toBe(50);
  });

  it('projects a symbols answer exactly as the CLI did', () => {
    expect(composeStructuralQueryReport({
      request: { query: 'symbols', limit: 10 },
      generationId,
      answer: symbols,
    })).toEqual({
      query: 'symbols',
      generationId,
      symbols: [{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 4 }],
      truncated: true,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: true,
      fileCount: 0,
      symbolCount: 1,
      unparsedCount: 1,
      languages: [],
    });
  });

  it('projects a summary answer exactly as the CLI did', () => {
    expect(composeStructuralQueryReport({
      request: { query: 'summary', limit: 10 },
      generationId,
      answer: summary,
    })).toEqual({
      query: 'summary',
      generationId,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 2,
      symbolCount: 3,
      unparsedCount: 1,
      languages: [{ language: 'typescript', fileCount: 2 }],
    });
  });

  it('projects a caller answer as call sites, unparsed files and unrecorded files', () => {
    const callers: CallersReport = {
      items: [{ path: 'a.ts', startLine: 7, resolution: 'heuristic' }],
      truncated: false,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: true,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'callers', name: 'run', limit: 10 },
      generationId,
      answer: callers,
    })).toEqual({
      query: 'callers',
      generationId,
      symbols: [],
      truncated: false,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 1,
      languages: [],
      calls: [{ path: 'a.ts', startLine: 7, resolution: 'heuristic' }],
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: true,
    });
  });

  it('projects a dependent answer as path plus the specifier that names it', () => {
    const dependents: DependentsReport = {
      items: [{ path: 'a.ts', specifier: './b.js', resolution: 'heuristic' }],
      truncated: true,
      unparsedPaths: [],
      unparsedTruncated: false,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'dependents', targetPath: 'b.ts', limit: 10 },
      generationId,
      answer: dependents,
    })).toEqual({
      query: 'dependents',
      generationId,
      symbols: [],
      truncated: true,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      dependents: [{ path: 'a.ts', specifier: './b.js', resolution: 'heuristic' }],
    });
  });

  it('projects one file\'s imports and keeps a missing record distinct from no imports', () => {
    const present: ImportsAnswer = {
      items: [{ specifier: './b.js', kind: 'static', startLine: 1 }],
      truncated: false,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'imports', filePath: 'a.ts', limit: 10 },
      generationId,
      answer: present,
    })).toEqual({
      query: 'imports',
      generationId,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      imports: [{ specifier: './b.js', kind: 'static', startLine: 1, resolution: 'heuristic' }],
      importsPresent: true,
    });

    expect(composeStructuralQueryReport({
      request: { query: 'imports', filePath: 'missing.ts', limit: 10 },
      generationId,
      answer: { present: false },
    })).toMatchObject({ imports: [], importsPresent: false });
  });

  it('projects one file\'s skeleton, its language, and keeps a missing record distinct', () => {
    const present: SkeletonAnswer = {
      path: 'a.ts',
      language: 'typescript',
      items: [{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 4 }],
      truncated: true,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'skeleton', filePath: 'a.ts', limit: 10 },
      generationId,
      answer: present,
    })).toEqual({
      query: 'skeleton',
      generationId,
      symbols: [{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 4 }],
      truncated: true,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 1,
      unparsedCount: 0,
      languages: [],
      language: 'typescript',
      skeletonPresent: true,
    });

    // A parse failure is that one file's own and cannot be a capped list.
    expect(composeStructuralQueryReport({
      request: { query: 'skeleton', filePath: 'broken.ts', limit: 10 },
      generationId,
      answer: { path: 'broken.ts', language: 'typescript', items: [], truncated: false, parseError: 'line 1' },
    })).toMatchObject({
      unparsedPaths: ['broken.ts'],
      unparsedCount: 1,
      unparsedTruncated: false,
      skeletonPresent: true,
    });

    expect(composeStructuralQueryReport({
      request: { query: 'skeleton', filePath: 'missing.ts', limit: 10 },
      generationId,
      answer: { present: false },
    })).toMatchObject({ symbols: [], symbolCount: 0, skeletonPresent: false });
  });
});
