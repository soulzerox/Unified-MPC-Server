import assert from 'node:assert/strict';
import test from 'node:test';
import { compareToBaseline, toBaseline } from '../eval/harness.mjs';
import { name, run } from '../eval/suites/stale-generation-rejection.mjs';

test('a lower metric under a higher direction is a regression', () => {
  const current = { suite: { metrics: { recall: 2 }, direction: { recall: 'higher' } } };
  const { regressions } = compareToBaseline(current, { suite: { recall: 3 } });
  assert.deepEqual(regressions, [{ suite: 'suite', metric: 'recall', previous: 3, value: 2, direction: 'higher' }]);
});

test('a higher metric under a lower direction is a regression', () => {
  const current = { suite: { metrics: { wrongCalls: 4 }, direction: { wrongCalls: 'lower' } } };
  const { regressions } = compareToBaseline(current, { suite: { wrongCalls: 1 } });
  assert.equal(regressions.length, 1);
  assert.equal(regressions[0].metric, 'wrongCalls');
});

test('equal or improved metrics are not regressions', () => {
  const current = {
    suite: { metrics: { recall: 3, wrongCalls: 0 }, direction: { recall: 'higher', wrongCalls: 'lower' } },
  };
  const { regressions } = compareToBaseline(current, { suite: { recall: 3, wrongCalls: 1 } });
  assert.deepEqual(regressions, []);
});

test('a suite or metric with no baseline is recorded, not failed', () => {
  const current = { fresh: { metrics: { recall: 1 }, direction: { recall: 'higher' } } };
  const { regressions, added } = compareToBaseline(current, {});
  assert.deepEqual(regressions, []);
  assert.deepEqual(added, ['fresh']);
});

test('the baseline keeps metric names without their directions', () => {
  const current = { suite: { metrics: { recall: 2 }, direction: { recall: 'higher' } } };
  assert.deepEqual(toBaseline(current), { suite: { recall: 2 } });
});

test('the deterministic suite reports the hint invariants', async () => {
  assert.equal(name, 'stale-generation-rejection');
  const result = await run();
  assert.deepEqual(result.metrics, {
    reindexedPaths: 1,
    unchangedPaths: 1,
    unobservedPaths: 1,
    ignoredHints: 2,
    truncatedBatches: 0,
    hintOnlyPromotions: 0,
  });
  assert.equal(result.direction.hintOnlyPromotions, 'lower');
});
