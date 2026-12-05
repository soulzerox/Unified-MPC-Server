import { describe, expect, it } from 'vitest';

import { diffStructuralGenerations, type StructuralChangeSet } from './structural-diff.js';
import type { SourceStructuralRecord, StructuralSymbol } from './structural-extractor.js';
import { MAX_QUERY_LIMIT } from './structural-query.js';
import { reviewEvidence, type ReviewEvidenceReport } from './structural-review.js';

function symbol(overrides: Partial<StructuralSymbol> = {}): StructuralSymbol {
  return { name: 'thing', kind: 'function', startLine: 1, endLine: 1, container: '', exported: true, ...overrides };
}

function record(overrides: Partial<SourceStructuralRecord> = {}): SourceStructuralRecord {
  return {
    path: 'src/a.ts',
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
    symbols: [],
    imports: [],
    calls: [],
    heritage: [],
    ...overrides,
  };
}

const base: readonly SourceStructuralRecord[] = [
  record({
    path: 'src/a.ts',
    fingerprint: `sha256:${'1'.repeat(64)}`,
    symbols: [
      symbol({ name: 'alpha', startLine: 1, endLine: 5 }),
      symbol({ name: 'beta', startLine: 7, endLine: 9 }),
      symbol({ name: 'gamma', startLine: 11, endLine: 13 }),
    ],
  }),
  record({
    path: 'src/gone.ts',
    fingerprint: `sha256:${'2'.repeat(64)}`,
    symbols: [symbol({ name: 'legacy', startLine: 1, endLine: 3 })],
  }),
  record({
    path: 'src/caller.ts',
    fingerprint: `sha256:${'3'.repeat(64)}`,
    symbols: [symbol({ name: 'beta', startLine: 1, endLine: 3 })],
    imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }],
    calls: [{ callee: 'beta', startLine: 2 }],
  }),
  record({
    path: 'src/a.test.ts',
    fingerprint: `sha256:${'4'.repeat(64)}`,
    imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }],
  }),
  record({
    path: 'src/other.ts',
    fingerprint: `sha256:${'5'.repeat(64)}`,
    imports: [{ specifier: './gone.js', kind: 'static', startLine: 1 }],
  }),
];

const head: readonly SourceStructuralRecord[] = [
  record({
    path: 'src/a.ts',
    fingerprint: `sha256:${'6'.repeat(64)}`,
    symbols: [
      symbol({ name: 'alpha', startLine: 1, endLine: 5 }),
      symbol({ name: 'beta', startLine: 9, endLine: 11 }),
      symbol({ name: 'gamma', startLine: 11, endLine: 13, exported: false }),
      symbol({ name: 'delta', startLine: 15, endLine: 17 }),
    ],
  }),
  record({
    path: 'src/caller.ts',
    fingerprint: `sha256:${'3'.repeat(64)}`,
    symbols: [symbol({ name: 'beta', startLine: 1, endLine: 3 })],
    imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }],
    calls: [{ callee: 'beta', startLine: 2 }],
  }),
  record({
    path: 'src/a.test.ts',
    fingerprint: `sha256:${'4'.repeat(64)}`,
    imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }],
  }),
  record({
    path: 'src/other.ts',
    fingerprint: `sha256:${'5'.repeat(64)}`,
    imports: [{ specifier: './gone.js', kind: 'static', startLine: 1 }],
  }),
];

function changeSetOf(): StructuralChangeSet {
  const diff = diffStructuralGenerations(base, head, { limit: 10 });
  if (!diff.ok) throw new Error(diff.error.message);
  return diff.value;
}

function review(overrides: Partial<Parameters<typeof reviewEvidence>[0]> = {}): ReviewEvidenceReport {
  const answer = reviewEvidence({ base, head, changeSet: changeSetOf(), limit: 10, ...overrides });
  if (!answer.ok) throw new Error(answer.error.message);
  return answer.value;
}

describe('review evidence', () => {
  it('answers the change set from the two generations it compared', () => {
    const report = review();
    expect(report.targets.map((target) => `${target.change} ${target.path}`)).toEqual([
      'modified src/a.ts',
      'removed src/gone.ts',
    ]);
    expect(report.missingPaths).toEqual(['src/gone.ts']);
    expect(report.truncated).toBe(false);
  });

  it('names symbols that appeared, vanished, moved or changed export', () => {
    const target = review().targets.find((candidate) => candidate.path === 'src/a.ts')!;
    expect(target.symbolChanges).toEqual([
      { path: 'src/a.ts', change: 'moved', name: 'beta', kind: 'function', container: '', exported: true, from: { startLine: 7, endLine: 9 }, to: { startLine: 9, endLine: 11 } },
      { path: 'src/a.ts', change: 'added', name: 'delta', kind: 'function', container: '', exported: true },
      { path: 'src/a.ts', change: 'export-changed', name: 'gamma', kind: 'function', container: '', exported: false },
    ]);
  });

  it('keeps a removed file as a target with its base symbols and its still-live importers', () => {
    const target = review().targets.find((candidate) => candidate.path === 'src/gone.ts')!;
    expect(target.symbolChanges).toEqual([
      { path: 'src/gone.ts', change: 'removed', name: 'legacy', kind: 'function', container: '', exported: true },
    ]);
    expect(target.related).toEqual([{ path: 'src/other.ts', relation: 'imports', detail: './gone.js' }]);
  });

  it('collects importers, callers, same-name definitions and likely tests as leads', () => {
    const target = review().targets.find((candidate) => candidate.path === 'src/a.ts')!;
    expect(target.related).toEqual([
      { path: 'src/a.test.ts', relation: 'likely-test', detail: 'imports' },
      { path: 'src/caller.ts', relation: 'imports', detail: './a.js' },
      { path: 'src/caller.ts', relation: 'calls', detail: 'beta', line: 2 },
      { path: 'src/caller.ts', relation: 'same-name-definition', detail: 'beta' },
    ]);
  });

  it('does not claim a body edit: an unchanged identity with the same range is silent', () => {
    const same = [record({ path: 'src/a.ts', symbols: [symbol({ name: 'alpha', startLine: 1, endLine: 5 })] })];
    const report = review({
      base: same,
      head: [record({ path: 'src/a.ts', fingerprint: `sha256:${'7'.repeat(64)}`, symbols: [symbol({ name: 'alpha', startLine: 1, endLine: 5 })] })],
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
    });
    expect(report.targets[0]!.symbolChanges).toEqual([]);
  });

  it('surfaces a parse failure and a generation without call sites', () => {
    const report = review({
      base: [record({ path: 'src/a.ts', symbols: [] })],
      head: [record({ path: 'src/a.ts', fingerprint: `sha256:${'8'.repeat(64)}`, symbols: [], calls: undefined, parseError: 'line 1: } expected.' })],
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
    });
    expect(report.targets[0]!.parseError).toBe('line 1: } expected.');
    expect(report.callsUnrecordedPaths).toEqual(['src/a.ts']);
  });

  it('bounds symbol changes and relations with the same limit and says so', () => {
    const report = review({ limit: 1 });
    const target = report.targets.find((candidate) => candidate.path === 'src/a.ts')!;
    expect(target.symbolChanges).toHaveLength(1);
    expect(target.symbolChangesTruncated).toBe(true);
    expect(target.related).toHaveLength(1);
    expect(target.relatedTruncated).toBe(true);
  });

  it('says a bounded lead list is cut even when a sub-scan, not the page, cut it', () => {
    const headRecords = [
      record({ path: 'src/a.ts' }),
      record({ path: 'src/one.ts', imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }] }),
      record({ path: 'src/two.ts', imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }] }),
    ];
    const report = review({
      base: [record({ path: 'src/a.ts' })],
      head: headRecords,
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
      limit: 1,
    });
    const target = report.targets[0]!;
    expect(target.related).toHaveLength(1);
    expect(target.relatedTruncated).toBe(true);
  });

  it('says an unparsed list is cut even when a sub-scan, not the page, cut it', () => {
    const headRecords = [
      record({ path: 'src/a.ts' }),
      record({ path: 'src/one.ts', parseError: 'line 1: } expected.' }),
      record({ path: 'src/two.ts', parseError: 'line 1: } expected.' }),
    ];
    const report = review({
      base: [record({ path: 'src/a.ts' })],
      head: headRecords,
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
      limit: 1,
    });
    expect(report.unparsedPaths).toHaveLength(1);
    expect(report.unparsedTruncated).toBe(true);
  });

  it('keeps a removed file parse failure from its base record', () => {
    const report = review({
      base: [record({ path: 'src/gone.ts', parseError: 'line 2: boom.' })],
      head: [],
      changeSet: { changes: [{ path: 'src/gone.ts', change: 'removed' }], truncated: false },
    });
    expect(report.targets[0]!.parseError).toBe('line 2: boom.');
  });

  it('keeps a modified file base parse failure, because the compared base side is partial', () => {
    const report = review({
      base: [record({ path: 'src/a.ts', parseError: 'line 1: } expected.' })],
      head: [record({ path: 'src/a.ts', fingerprint: `sha256:${'9'.repeat(64)}`, symbols: [symbol({ name: 'alpha' })] })],
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
    });
    expect(report.targets[0]!.parseError).toBe('line 1: } expected.');
  });

  it('scans only the visible symbol page and says a later symbol was not scanned', () => {
    const report = review({
      base: [record({ path: 'src/a.ts' })],
      head: [
        record({ path: 'src/a.ts', symbols: [symbol({ name: 'alpha' }), symbol({ name: 'beta' })] }),
        record({ path: 'src/caller.ts', calls: [{ callee: 'beta', startLine: 2 }] }),
      ],
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
      limit: 1,
    });
    const target = report.targets[0]!;
    expect(target.related).toEqual([]);
    expect(target.relatedTruncated).toBe(true);
  });

  it('does not drag in a caller of a symbol the change did not touch', () => {
    const headRecords = [
      record({ path: 'src/a.ts', symbols: [symbol({ name: 'alpha' })] }),
      record({ path: 'src/caller.ts', calls: [{ callee: 'alpha', startLine: 2 }] }),
    ];
    const report = review({
      base: [record({ path: 'src/a.ts', symbols: [symbol({ name: 'alpha' })] })],
      head: headRecords,
      changeSet: { changes: [{ path: 'src/a.ts', change: 'modified' }], truncated: false },
    });
    expect(report.targets[0]!.related).toEqual([]);
  });

  it('reports a cut change set as cut', () => {
    expect(review({ changeSet: { changes: [], truncated: true } }).truncated).toBe(true);
  });

  it('refuses a malformed change set and a bad limit', () => {
    const duplicate = reviewEvidence({
      base,
      head,
      changeSet: { changes: [{ path: 'a.ts', change: 'modified' }, { path: 'a.ts', change: 'added' }], truncated: false },
      limit: 10,
    });
    expect(duplicate.ok).toBe(false);

    const badChange = reviewEvidence({
      base,
      head,
      changeSet: { changes: [{ path: 'a.ts', change: 'renamed' }], truncated: false } as unknown as StructuralChangeSet,
      limit: 10,
    });
    expect(badChange.ok).toBe(false);

    expect(reviewEvidence({ base, head, changeSet: changeSetOf(), limit: 0 }).ok).toBe(false);
    expect(reviewEvidence({ base, head, changeSet: changeSetOf(), limit: MAX_QUERY_LIMIT + 1 }).ok).toBe(false);
  });
});
