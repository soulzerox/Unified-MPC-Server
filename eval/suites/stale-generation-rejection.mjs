/**
 * Stale-generation rejection under dirty-path hints (#139, #140).
 *
 * The determinism this measures is the invariant, not the code: a hint never reindexes by itself,
 * only a differing authoritative fingerprint does. A change that let a hint promote a path, or that
 * dropped the unchanged/unobserved split, moves these numbers.
 */

import { reconcileDirtyPathHints } from '../../packages/code-intelligence/dist/index.js';

export const name = 'stale-generation-rejection';

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

export async function run() {
  const result = reconcileDirtyPathHints({
    identity,
    records: [
      { path: 'a.ts', fingerprint: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { path: 'b.ts', fingerprint: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      { path: 'c.ts', fingerprint: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' },
    ],
    hints: { paths: ['a.ts', 'a.ts', 'b.ts', 'e.ts', '../escape.ts', ''] },
    currentFingerprints: new Map([
      ['a.ts', 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'],
      ['b.ts', 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      ['c.ts', 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'],
      ['d.ts', 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'],
    ]),
  });
  if (!result.ok) throw new Error(`reconcile failed: ${result.error.code} ${result.error.message}`);
  const value = result.value;

  const expected = {
    reindexPaths: ['a.ts'],
    unchangedPaths: ['b.ts'],
    unobservedPaths: ['e.ts'],
    ignoredHintCount: 2,
    truncated: false,
  };
  for (const [field, want] of Object.entries(expected)) {
    const got = value[field];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`${field}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  }
  if (value.authority !== 'content-fingerprint') throw new Error(`authority: ${value.authority}`);

  return {
    metrics: {
      reindexedPaths: value.reindexPaths.length,
      unchangedPaths: value.unchangedPaths.length,
      unobservedPaths: value.unobservedPaths.length,
      ignoredHints: value.ignoredHintCount,
      truncatedBatches: value.truncated ? 1 : 0,
      hintOnlyPromotions: value.reindexPaths.includes('b.ts') ? 1 : 0,
    },
    direction: {
      reindexedPaths: 'higher',
      unchangedPaths: 'higher',
      unobservedPaths: 'higher',
      ignoredHints: 'higher',
      truncatedBatches: 'lower',
      hintOnlyPromotions: 'lower',
    },
  };
}
