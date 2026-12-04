import { describe, expect, it } from 'vitest';
import type {
  CalleesAnswer,
  CallersReport,
  DependentsReport,
  ImportsAnswer,
  HeritageReport,
  ReferencesReport,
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

  it('projects a reference answer as one hit per file plus unrecorded files', () => {
    const references: ReferencesReport = {
      items: [{ path: 'a.ts', startLine: 3, resolution: 'heuristic' }],
      truncated: true,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: false,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'references', name: 'Base', limit: 10 },
      generationId,
      answer: references,
    })).toEqual({
      query: 'references',
      generationId,
      symbols: [],
      truncated: true,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 1,
      languages: [],
      references: [{ path: 'a.ts', startLine: 3, resolution: 'heuristic' }],
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: false,
    });
  });

  it('projects a heritage answer as clauses plus unrecorded and unresolved files', () => {
    const heritage: HeritageReport = {
      items: [{ path: 'a.ts', relation: 'extends', startLine: 2, resolution: 'heuristic' }],
      truncated: false,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: false,
      unresolvedPaths: ['d.ts'],
      unresolvedTruncated: true,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'heritage', name: 'Base', limit: 10 },
      generationId,
      answer: heritage,
    })).toEqual({
      query: 'heritage',
      generationId,
      symbols: [],
      truncated: false,
      unparsedPaths: ['b.ts'],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 1,
      languages: [],
      heritage: [{ path: 'a.ts', relation: 'extends', startLine: 2, resolution: 'heuristic' }],
      unrecordedPaths: ['c.ts'],
      unrecordedTruncated: false,
      unresolvedPaths: ['d.ts'],
      unresolvedTruncated: true,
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

    // A record that parsed cleanly and defines nothing is still present: that is the
    // state the absence flag exists to separate from "no record".
    expect(composeStructuralQueryReport({
      request: { query: 'skeleton', filePath: 'empty.ts', limit: 10 },
      generationId,
      answer: { path: 'empty.ts', language: 'typescript', items: [], truncated: false },
    })).toMatchObject({
      symbols: [],
      symbolCount: 0,
      skeletonPresent: true,
      language: 'typescript',
      unparsedPaths: [],
      unparsedCount: 0,
    });
  });

  it('projects one file\'s callees and keeps absent, unrecorded and no-calls apart', () => {
    const present: CalleesAnswer = {
      path: 'a.ts',
      items: [{ callee: 'run', startLine: 4 }],
      truncated: false,
      callsRecorded: true,
    };
    expect(composeStructuralQueryReport({
      request: { query: 'callees', filePath: 'a.ts', limit: 10 },
      generationId,
      answer: present,
    })).toEqual({
      query: 'callees',
      generationId,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      callees: [{ path: 'a.ts', callee: 'run', startLine: 4, resolution: 'heuristic' }],
      callsRecorded: true,
      calleesPresent: true,
    });

    // Stored before call recording: empty because nothing was looked at.
    expect(composeStructuralQueryReport({
      request: { query: 'callees', filePath: 'old.ts', limit: 10 },
      generationId,
      answer: { path: 'old.ts', items: [], truncated: false, callsRecorded: false },
    })).toMatchObject({ callees: [], callsRecorded: false, calleesPresent: true });

    // No record for the path at all.
    expect(composeStructuralQueryReport({
      request: { query: 'callees', filePath: 'missing.ts', limit: 10 },
      generationId,
      answer: { present: false },
    })).toMatchObject({ callees: [], calleesPresent: false });

    // A parse failure is that one file's own and cannot be a capped list.
    expect(composeStructuralQueryReport({
      request: { query: 'callees', filePath: 'broken.ts', limit: 10 },
      generationId,
      answer: { path: 'broken.ts', items: [], truncated: false, callsRecorded: true, parseError: 'line 1' },
    })).toMatchObject({ unparsedPaths: ['broken.ts'], unparsedCount: 1, unparsedTruncated: false });
  });
});
