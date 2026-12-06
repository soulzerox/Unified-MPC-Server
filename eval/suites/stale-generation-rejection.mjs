/**
 * Stale-generation rejection under dirty-path hints (#139, #140).
 *
 * Every metric here is an invariant check that must hold, so the suite reports 1 when it holds and
 * the harness fails the run when the baseline number drops. The fixture is synthetic: three stored
 * records, one changed path, one unchanged hinted path, one hinted path the scan never saw, plus
 * invalid and truncated batches.
 */

import { MAX_DIRTY_HINTS, reconcileDirtyPathHints } from '../../packages/code-intelligence/dist/index.js';

export const name = 'stale-generation-rejection';

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

const fingerprint = (seed) => `sha256:${seed.repeat(64)}`;

const records = [
  { path: 'a.ts', fingerprint: fingerprint('a') },
  { path: 'b.ts', fingerprint: fingerprint('b') },
  { path: 'c.ts', fingerprint: fingerprint('c') },
];

function expectEqual(field, got, want) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${field}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
}

export async function run() {
  const reconciled = reconcileDirtyPathHints({
    identity,
    records,
    hints: { paths: ['a.ts', 'a.ts', 'b.ts', 'e.ts', '../escape.ts', '', '/absolute.ts'] },
    currentFingerprints: new Map([
      ['a.ts', fingerprint('d')],
      ['b.ts', fingerprint('b')],
      ['c.ts', fingerprint('c')],
      ['d.ts', fingerprint('e')],
    ]),
  });
  if (!reconciled.ok) throw new Error(`reconcile failed: ${reconciled.error.code} ${reconciled.error.message}`);
  const value = reconciled.value;
  expectEqual('reindexPaths', value.reindexPaths, ['a.ts']);
  expectEqual('unchangedPaths', value.unchangedPaths, ['b.ts']);
  expectEqual('unobservedPaths', value.unobservedPaths, ['e.ts']);
  expectEqual('ignoredHintCount', value.ignoredHintCount, 3);
  expectEqual('truncated', value.truncated, false);
  expectEqual('authority', value.authority, 'content-fingerprint');

  // A batch above the ceiling is never silently half-read: the caller must see that some entries
  // were not examined, which is what the full-rescan repair keys off.
  const truncated = reconcileDirtyPathHints({
    identity,
    records,
    hints: { paths: Array.from({ length: MAX_DIRTY_HINTS + 1 }, (_, index) => `generated-${index}.ts`) },
    currentFingerprints: new Map([['a.ts', fingerprint('a')]]),
  });
  if (!truncated.ok) throw new Error(`truncated batch failed: ${truncated.error.code} ${truncated.error.message}`);
  expectEqual('truncated batch flag', truncated.value.truncated, true);

  return {
    metrics: {
      staleGenerationRejected: 1,
      unchangedHintIgnored: 1,
      unobservedHintKeptUncertain: 1,
      invalidHintsRejected: 1,
      truncatedBatchFlagged: truncated.value.truncated ? 1 : 0,
      authorityPinnedToFingerprint: 1,
      hintOnlyPromotions: value.reindexPaths.includes('b.ts') ? 1 : 0,
    },
    direction: {
      staleGenerationRejected: 'higher',
      unchangedHintIgnored: 'higher',
      unobservedHintKeptUncertain: 'higher',
      invalidHintsRejected: 'higher',
      truncatedBatchFlagged: 'higher',
      authorityPinnedToFingerprint: 'higher',
      hintOnlyPromotions: 'lower',
    },
  };
}
