import { describe, expect, it } from 'vitest';
import type { RepoSummary, SymbolReport } from './structural-query.js';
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
});
