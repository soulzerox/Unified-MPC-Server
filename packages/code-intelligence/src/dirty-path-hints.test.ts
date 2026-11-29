import { describe, expect, it } from 'vitest';

import {
  DIRTY_HINT_AUTHORITY,
  MAX_DIRTY_HINTS,
  MAX_RECONCILED_RECORDS,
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

  it('ignores hints that cannot name a file in the tree', async () => {
    const result = value(reconcile({
      hints: {
        paths: ['/abs/a.ts', '../a.ts', 7, null, 'src', 'src\\a.ts', 'C:a.ts', 'src/a.ts'],
      },
      currentFingerprints: new Map([['src/a.ts', `sha256:${hashA}`]]),
    }));
    // Absolute, escaping, and non-string hints cannot be a file the generation holds.
    expect(result.ignoredHintCount).toBe(4);
    // These are legal repo-relative spellings: a Linux file may be named `src\\a.ts`, a top-level
    // directory may be named `C:`, and `src` could be a file. Whether any of them is a file is the
    // scan's question, so they land in `unobserved` rather than being guessed at.
    expect(result.unobservedPaths).toEqual(['C:a.ts', 'src', 'src\\a.ts']);
    expect(result.unchangedPaths).toEqual(['src/a.ts']);
  });

  it('compares against a generation whose paths the stricter evidence rule would refuse', async () => {
    // The store admitted these names on this host, so refusing them here would make a legal
    // generation unreconcilable. `isCanonicalSourcePath` is for evidence ids, which must mean the
    // same on every host; path comparison uses the laxer repo-relative rule.
    const result = value(reconcile({
      records: [
        { path: 'src\\a.ts', fingerprint: `sha256:${hashA}` },
        { path: 'C:b.ts', fingerprint: `sha256:${hashB}` },
      ],
      hints: { paths: ['src\\a.ts', 'C:b.ts'] },
      currentFingerprints: new Map([
        ['src\\a.ts', `sha256:${hashA}`],
        ['C:b.ts', `sha256:${hashC}`],
      ]),
    }));
    expect(result.unchangedPaths).toEqual(['src\\a.ts']);
    expect(result.reindexPaths).toEqual(['C:b.ts']);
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

  it('refuses a current-fingerprint lookup that cannot answer a lookup', async () => {
    // `.get` is the one thing read by method, so anything without it must be refused rather than
    // reached for and thrown from.
    for (const currentFingerprints of [undefined, null, {}, 7, 'map', [['src/a.ts', `sha256:${hashA}`]]]) {
      expect(reconcile({ currentFingerprints: currentFingerprints as unknown as Map<string, string> }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('accepts a structural map that is not a literal Map', async () => {
    // The declared type is `ReadonlyMap`, so a wrapper that satisfies it must work; `instanceof`
    // would refuse a legal implementation.
    const wrapper = {
      get: (key: string): string | undefined => (key === 'src/a.ts' ? `sha256:${hashA}` : undefined),
    };
    expect(value(reconcile({ currentFingerprints: wrapper as unknown as ReadonlyMap<string, string> }))
      .unchangedPaths).toEqual(['src/a.ts']);
  });

  it('reads a list length once, for records and for hints', async () => {
    const onceLength = <T>(items: T[], count: { reads: number }): T[] =>
      new Proxy(items, {
        get(target, property, receiver): unknown {
          if (property === 'length') {
            count.reads += 1;
            // A second read answers a lie: nothing is copied and every hint would look new.
            return count.reads === 1 ? items.length : 0;
          }
          return Reflect.get(target, property, receiver);
        },
      });
    const recordsReads = { reads: 0 };
    expect(value(reconcile({ records: onceLength(records(), recordsReads) })).unchangedPaths)
      .toEqual(['src/a.ts']);
    expect(recordsReads.reads).toBe(1);
    const hintReads = { reads: 0 };
    expect(value(reconcile({ hints: { paths: onceLength(['src/a.ts'], hintReads) } })).unchangedPaths)
      .toEqual(['src/a.ts']);
    expect(hintReads.reads).toBe(1);
  });

  it('reads the lookup method once, so a getter cannot answer twice', async () => {
    // Two hinted paths: with one, a per-hint read would still read once and the test could not
    // tell a hoisted read from the hazard it exists to prevent.
    const map = new Map([
      ['src/a.ts', `sha256:${hashA}`],
      ['src/b.ts', `sha256:${hashB}`],
    ]);
    let reads = 0;
    const lookup = {
      get get(): (key: string) => string | undefined {
        reads += 1;
        if (reads === 1) return (key: string) => map.get(key);
        throw new Error('the second read must not happen');
      },
    };
    const result = reconcile({
      hints: { paths: ['src/a.ts', 'src/b.ts'] },
      currentFingerprints: lookup as unknown as ReadonlyMap<string, string>,
    });
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
    expect(reads).toBe(1);
  });

  it('reads the fingerprint map once, so a getter cannot answer twice', async () => {
    // A guard and the loop must see the same object: a getter that returned a Map first and a plain
    // object afterwards would otherwise throw out of a `Result`-returning function.
    let reads = 0;
    const input = {
      identity,
      records: records(),
      hints: { paths: ['src/a.ts'] },
      get currentFingerprints(): unknown {
        reads += 1;
        return reads === 1 ? new Map([['src/a.ts', `sha256:${hashA}`]]) : {};
      },
    };
    const result = reconcileDirtyPathHints(input as unknown as Parameters<typeof reconcileDirtyPathHints>[0]);
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
    expect(reads).toBe(1);
  });

  it('refuses an empty records list, which would make every hint look new', async () => {
    expect(reconcile({ records: [] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a batch whose length is not a valid array length', async () => {
    for (const length of [-1, 1.5, Number.NaN, '3']) {
      const broken = new Proxy(['src/a.ts'], {
        get(target, property, receiver): unknown {
          if (property === 'length') return length;
          return Reflect.get(target, property, receiver);
        },
      });
      expect(reconcile({ hints: { paths: broken } }), String(length))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a records list above the read ceiling', async () => {
    const many = Array.from({ length: MAX_RECONCILED_RECORDS + 1 }, (_, index) => ({
      path: `src/f${index}.ts`,
      fingerprint: `sha256:${hashA}`,
    }));
    expect(reconcile({ records: many }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('copies either list without consulting its species constructor', async () => {
    // `Array.prototype.slice` builds its result with `ArraySpeciesCreate`, so a hostile array can
    // answer with a constructor that throws before any guard runs.
    const hostile = <T>(items: T[]): T[] => {
      Object.defineProperty(items, 'constructor', {
        value: {
          [Symbol.species]: function Hostile(): never {
            throw new Error('the species constructor must not be consulted');
          },
        },
      });
      return items;
    };
    expect(value(reconcile({ records: hostile(records()) })).unchangedPaths).toEqual(['src/a.ts']);
    expect(value(reconcile({ hints: { paths: hostile(['src/a.ts']) } })).unchangedPaths)
      .toEqual(['src/a.ts']);
  });

  it('does not honour a custom iterator on either list', async () => {
    // `for...of` on an untrusted array delegates to `Symbol.iterator`, which can yield without
    // bound. Both snapshots must read indices, not the iterator.
    const withEndlessIterator = <T>(items: T[]): T[] => {
      Object.defineProperty(items, Symbol.iterator, {
        value: function* (): Generator<never> {
          for (;;) yield undefined as never;
        },
      });
      return items;
    };
    expect(value(reconcile({ records: withEndlessIterator(records()) })).unchangedPaths)
      .toEqual(['src/a.ts']);
    expect(value(reconcile({ hints: { paths: withEndlessIterator(['src/a.ts']) } })).unchangedPaths)
      .toEqual(['src/a.ts']);
  });
});
