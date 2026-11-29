import { describe, expect, it } from 'vitest';

import {
  DIRTY_HINT_AUTHORITY,
  MAX_DIRTY_HINTS,
  reconcileDirtyPathHints,
} from './dirty-path-hints.js';
import { structuralGenerationId } from './structural-record-store.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const hashA = 'c'.repeat(64);
const hashB = 'd'.repeat(64);
const hashC = 'e'.repeat(64);

function records(
  entries: readonly [string, string][] = [
    ['src/a.ts', hashA],
    ['src/b.ts', hashB],
  ],
): { path: string; fingerprint: string }[] {
  return entries.map(([path, fingerprint]) => ({ path, fingerprint: `sha256:${fingerprint}` }));
}

function reconcile(
  overrides: Partial<Parameters<typeof reconcileDirtyPathHints>[0]> = {},
): ReturnType<typeof reconcileDirtyPathHints> {
  return reconcileDirtyPathHints({
    identity,
    records: records(),
    hints: { paths: ['src/a.ts'] },
    currentFingerprints: new Map([['src/a.ts', `sha256:${hashA}`]]),
    ...overrides,
  });
}

function value(result: ReturnType<typeof reconcileDirtyPathHints>): NonNullable<Extract<typeof result, { ok: true }>['value']> {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe('dirty path hints', () => {
  it('does not reindex a hinted path whose fingerprint still matches', async () => {
    // The whole point of #131 line 688: the event is not evidence.
    const result = value(reconcile());
    expect(result.reindexPaths).toEqual([]);
    expect(result.unchangedPaths).toEqual(['src/a.ts']);
    expect(result.authority).toBe(DIRTY_HINT_AUTHORITY);
  });

  it('reindexes a hinted path whose fingerprint differs', async () => {
    const result = value(reconcile({ currentFingerprints: new Map([['src/a.ts', `sha256:${hashC}`]]) }));
    expect(result.reindexPaths).toEqual(['src/a.ts']);
    expect(result.unchangedPaths).toEqual([]);
  });

  it('reindexes a hinted path the generation does not have', async () => {
    const result = value(reconcile({
      hints: { paths: ['src/new.ts'] },
      currentFingerprints: new Map([['src/new.ts', `sha256:${hashC}`]]),
    }));
    expect(result.reindexPaths).toEqual(['src/new.ts']);
  });

  it('reports a hinted path the scan did not observe instead of calling it changed', async () => {
    // A deleted file, a scoped scan, a file above the size ceiling: absence is not a change, and
    // the hint does not get to say it is.
    const result = value(reconcile({ currentFingerprints: new Map() }));
    expect(result.reindexPaths).toEqual([]);
    expect(result.unobservedPaths).toEqual(['src/a.ts']);
  });

  it('collapses repeated hints for one path', async () => {
    const result = value(reconcile({
      hints: { paths: ['src/a.ts', 'src/a.ts', 'src/a.ts'] },
    }));
    expect(result.unchangedPaths).toEqual(['src/a.ts']);
    expect(result.ignoredHintCount).toBe(0);
  });

  it('ignores hints that do not name a canonical source path', async () => {
    const result = value(reconcile({
      hints: {
        paths: ['/abs/a.ts', '../a.ts', 'src\\a.ts', 'src', 7, null, 'C:a.ts', 'src/a.ts'],
      },
      currentFingerprints: new Map([['src/a.ts', `sha256:${hashA}`]]),
    }));
    expect(result.ignoredHintCount).toBe(6);
    // `src` is a legal path spelling and could be a file: whether it is a directory is the scan's
    // question, not the hint's, so it lands in `unobserved` rather than being guessed at.
    expect(result.unobservedPaths).toEqual(['src']);
    expect(result.unchangedPaths).toEqual(['src/a.ts']);
  });

  it('truncates a batch above the ceiling instead of iterating it', async () => {
    const many = Array.from({ length: MAX_DIRTY_HINTS + 5 }, (_, index) => `src/f${index}.ts`);
    const result = value(reconcile({ hints: { paths: many }, currentFingerprints: new Map() }));
    expect(result.truncated).toBe(true);
    expect(result.unobservedPaths).toHaveLength(MAX_DIRTY_HINTS);
  });

  it('sorts every list so one batch has one answer', async () => {
    const result = value(reconcile({
      hints: { paths: ['src/b.ts', 'src/a.ts'] },
      currentFingerprints: new Map([['src/a.ts', `sha256:${hashC}`], ['src/b.ts', `sha256:${hashB}`]]),
    }));
    expect(result.reindexPaths).toEqual(['src/a.ts']);
    expect(result.unchangedPaths).toEqual(['src/b.ts']);
  });

  it('names the generation it reconciled against', async () => {
    expect(value(reconcile()).generationId).toBe(structuralGenerationId(identity));
  });

  it('refuses a current fingerprint that is not sha256', async () => {
    // The authoritative side is a producer too: a bare hex or a `md5:` value would compare
    // unequal to every stored record and silently reindex the whole tree.
    expect(reconcile({ currentFingerprints: new Map([['src/a.ts', hashA]]) }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a records list the store would not have accepted', async () => {
    const cases: unknown[] = [
      'src/a.ts',
      [{ path: 'src/a.ts' }],
      [{ path: '/abs/a.ts', fingerprint: `sha256:${hashA}` }],
      [{ path: 'src/a.ts', fingerprint: hashA }],
      [
        { path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
        { path: 'src/a.ts', fingerprint: `sha256:${hashB}` },
      ],
    ];
    for (const caseRecords of cases) {
      expect(
        reconcileDirtyPathHints({
          identity,
          records: caseRecords as Parameters<typeof reconcileDirtyPathHints>[0]['records'],
          hints: { paths: ['src/a.ts'] },
          currentFingerprints: new Map([['src/a.ts', `sha256:${hashA}`]]),
        }),
        JSON.stringify(caseRecords),
      ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses untyped hints instead of reading them', async () => {
    for (const hints of [null, undefined, 'src/a.ts', ['src/a.ts'], { paths: 'src/a.ts' }, { paths: null }]) {
      expect(reconcile({ hints }), JSON.stringify(hints))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a null input instead of throwing on it', async () => {
    expect(reconcileDirtyPathHints(null as unknown as Parameters<typeof reconcileDirtyPathHints>[0]))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});
