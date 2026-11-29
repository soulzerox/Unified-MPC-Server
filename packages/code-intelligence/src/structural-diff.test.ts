import { describe, expect, it } from 'vitest';

import type { SourceStructuralRecord } from './structural-extractor.js';
import { changedPathsOf, diffStructuralGenerations } from './structural-diff.js';
import { MAX_QUERY_LIMIT, impactOf } from './structural-query.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

function fingerprint(seed: string): string {
  return `sha256:${seed.repeat(64).slice(0, 64)}`;
}

function view(path: string, seed: string): { path: string; fingerprint: string } {
  return { path, fingerprint: fingerprint(seed) };
}

function record(path: string, seed: string, overrides: Partial<SourceStructuralRecord> = {}): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: fingerprint(seed),
    language: 'typescript',
    symbols: [{ name: 'a', kind: 'function', startLine: 1, endLine: 1, container: '', exported: true }],
    imports: [],
    ...overrides,
  };
}

describe('structural diff', () => {
  it('names added, removed and modified paths and stays silent about the rest', async () => {
    const base = [view('src/kept.ts', '1'), view('src/changed.ts', '2'), view('src/gone.ts', '3')];
    const head = [view('src/kept.ts', '1'), view('src/changed.ts', '9'), view('src/new.ts', '4')];

    const diff = diffStructuralGenerations(base, head, { limit: 10 });
    if (!diff.ok) throw new Error(diff.error.message);
    // Sorted by path, and `src/kept.ts` is absent because its fingerprint did not move.
    expect(diff.value).toEqual({
      changes: [
        { path: 'src/changed.ts', change: 'modified' },
        { path: 'src/gone.ts', change: 'removed' },
        { path: 'src/new.ts', change: 'added' },
      ],
      truncated: false,
    });
  });

  it('answers two identical generations with an empty list instead of a change', async () => {
    const side = [view('a.ts', '1'), view('b.ts', '2')];
    const diff = diffStructuralGenerations(side, side, { limit: 10 });
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.value).toEqual({ changes: [], truncated: false });
  });

  it('reports an empty base as every head path being added', async () => {
    const diff = diffStructuralGenerations([], [view('a.ts', '1'), view('b.ts', '2')], { limit: 10 });
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.value.changes).toEqual([
      { path: 'a.ts', change: 'added' },
      { path: 'b.ts', change: 'added' },
    ]);
  });

  it('reports an empty head as every base path being removed', async () => {
    const diff = diffStructuralGenerations([view('a.ts', '1')], [], { limit: 10 });
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.value.changes).toEqual([{ path: 'a.ts', change: 'removed' }]);
  });

  it('truncates at the limit and says the list is short', async () => {
    const base = [view('a.ts', '1'), view('b.ts', '2'), view('c.ts', '3')];
    const diff = diffStructuralGenerations([], base, { limit: 2 });
    if (!diff.ok) throw new Error(diff.error.message);
    // The prefix is the sorted prefix, so a truncated answer is still deterministic.
    expect(diff.value.changes).toEqual([
      { path: 'a.ts', change: 'added' },
      { path: 'b.ts', change: 'added' },
    ]);
    expect(diff.value.truncated).toBe(true);
  });

  it('refuses a limit above the ceiling instead of clamping it', async () => {
    const refused = diffStructuralGenerations([], [], { limit: MAX_QUERY_LIMIT + 1 });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a limit that is not a positive integer', async () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      const refused = diffStructuralGenerations([], [], { limit });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a query that is missing instead of throwing', async () => {
    // An untyped caller is why `base` and `head` are runtime-guarded; `query` gets the same
    // treatment, so no argument can escape the `Result` contract.
    for (const query of [undefined, null]) {
      const refused = diffStructuralGenerations([], [], query as unknown as { limit: number });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a side that is not a list', async () => {
    const refused = diffStructuralGenerations(undefined as unknown as [], [], { limit: 10 });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a duplicate path instead of picking one of its fingerprints', async () => {
    const refused = diffStructuralGenerations([view('a.ts', '1'), view('a.ts', '2')], [], { limit: 10 });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.error.message).toContain('a.ts');
  });

  it('refuses a fingerprint that is not sha256:<64 hex>', async () => {
    const refused = diffStructuralGenerations([], [{ path: 'a.ts', fingerprint: 'sha1:abc' }], { limit: 10 });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses an empty path and an entry that is not an object', async () => {
    const emptyPath = diffStructuralGenerations([], [{ path: '', fingerprint: fingerprint('1') }], { limit: 10 });
    expect(emptyPath).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const notAnObject = diffStructuralGenerations([null as unknown as { path: string; fingerprint: string }], [], { limit: 10 });
    expect(notAnObject).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('hands its paths to the impact query, so a change set answers what is around it', async () => {
    const base = [
      record('src/a.ts', '1'),
      record('src/b.ts', '2'),
      record('src/gone.ts', '3'),
    ];
    const head = [
      record('src/a.ts', '9'),
      record('src/b.ts', '2'),
      record('src/c.ts', '4', { imports: [{ specifier: './a.js', kind: 'static', startLine: 1 }] }),
    ];

    const diff = diffStructuralGenerations(base, head, { limit: 10 });
    if (!diff.ok) throw new Error(diff.error.message);
    // The kinds, not just the paths: a `modified` file reported as `added` would still produce
    // this path list, and the caller would lose the fact that the file existed before.
    expect(diff.value.changes).toEqual([
      { path: 'src/a.ts', change: 'modified' },
      { path: 'src/c.ts', change: 'added' },
      { path: 'src/gone.ts', change: 'removed' },
    ]);

    const impact = impactOf(head, { changedPaths: changedPathsOf(diff.value), limit: 10 });
    if (!impact.ok) throw new Error(impact.error.message);

    expect(impact.value.targets.map((target) => target.path)).toEqual(['src/a.ts', 'src/c.ts']);
    // `src/c.ts` imports `./a.js`, so it is a dependent of the modified file: the diff and the
    // impact query agree about the same evidence.
    expect(impact.value.targets[0]?.dependents.map((hit) => hit.path)).toEqual(['src/c.ts']);
    // A removed path has no head evidence, so the impact answer names it instead of dropping it.
    expect(impact.value.missingPaths).toEqual(['src/gone.ts']);
  });
});
