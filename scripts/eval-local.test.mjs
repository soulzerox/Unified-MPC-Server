import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareToBaseline, runHarness, toBaseline } from '../eval/harness.mjs';

async function tempSuiteDirectory(source) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-eval-'));
  await writeFile(path.join(directory, 'fixture.mjs'), source);
  return directory;
}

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

test('a suite with no baseline is recorded, not failed', () => {
  const current = { fresh: { metrics: { recall: 1 }, direction: { recall: 'higher' } } };
  const { regressions, added } = compareToBaseline(current, {});
  assert.deepEqual(regressions, []);
  assert.deepEqual(added, ['fresh']);
});

test('a suite that disappeared from disk is a regression on a full run', () => {
  const { regressions } = compareToBaseline({}, { gone: { recall: 1 } }, { requireAll: true });
  assert.deepEqual(regressions, [
    { suite: 'gone', metric: '<suite missing>', previous: 'present', value: 'missing', direction: 'higher' },
  ]);
});

test('a baseline metric the suite no longer reports is listed, not silently retired', () => {
  const current = { suite: { metrics: { recall: 2 }, direction: { recall: 'higher' } } };
  const { regressions, removed } = compareToBaseline(current, { suite: { recall: 2, wrongCalls: 0 } });
  assert.deepEqual(regressions, []);
  assert.deepEqual(removed, ['suite.wrongCalls']);
});

test('the baseline keeps metric names without their directions', () => {
  const current = { suite: { metrics: { recall: 2 }, direction: { recall: 'higher' } } };
  assert.deepEqual(toBaseline(current), { suite: { recall: 2 } });
});

test('a suite that reports no metrics is refused', async () => {
  const directory = await tempSuiteDirectory(
    'export const name = "empty";\nexport async function run() { return { metrics: {}, direction: {} }; }\n',
  );
  await assert.rejects(runHarness({ suiteDirectory: directory }), /reported no metrics/);
});

test('a metric without a direction is refused', async () => {
  const directory = await tempSuiteDirectory(
    'export const name = "directionless";\nexport async function run() { return { metrics: { recall: 1 }, direction: {} }; }\n',
  );
  await assert.rejects(runHarness({ suiteDirectory: directory }), /needs a 'higher' or 'lower' direction/);
});

test('a regression fails the run and a clean run reports none', async () => {
  const directory = await tempSuiteDirectory(
    'export const name = "recall";\nexport async function run() { return { metrics: { recall: 2 }, direction: { recall: "higher" } }; }\n',
  );
  const directory2 = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-eval-baseline-'));
  const baselinePath = path.join(directory2, 'baseline.json');
  const reportPath = path.join(directory2, 'report.json');
  await writeFile(baselinePath, `${JSON.stringify({ recall: { recall: 3 } })}\n`);

  const regressed = await runHarness({ suiteDirectory: directory, baselinePath, reportPath });
  assert.equal(regressed.regressions.length, 1);
  assert.equal(regressed.regressions[0].metric, 'recall');

  await writeFile(baselinePath, `${JSON.stringify({ recall: { recall: 2 } })}\n`);
  const clean = await runHarness({ suiteDirectory: directory, baselinePath, reportPath });
  assert.deepEqual(clean.regressions, []);
});

test('the report names the suites that ran, not every baseline suite', async () => {
  const directory = await tempSuiteDirectory(
    'export const name = "ran";\nexport async function run() { return { metrics: { recall: 1 }, direction: { recall: "higher" } }; }\n',
  );
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-eval-report-'));
  const baselinePath = path.join(scratch, 'baseline.json');
  const reportPath = path.join(scratch, 'report.json');
  await writeFile(baselinePath, `${JSON.stringify({ ran: { recall: 1 }, absent: { recall: 9 } })}\n`);
  const { report } = await runHarness({ suiteDirectory: directory, baselinePath, reportPath, only: 'ran' });
  assert.deepEqual(report.suites, ['ran']);
});

test('the persisted report names the metric whose removal failed the run', async () => {
  const directory = await tempSuiteDirectory(
    'export const name = "shrunk";\nexport async function run() { return { metrics: { recall: 1 }, direction: { recall: "higher" } }; }\n',
  );
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-eval-removed-'));
  const baselinePath = path.join(scratch, 'baseline.json');
  const reportPath = path.join(scratch, 'report.json');
  await writeFile(baselinePath, `${JSON.stringify({ shrunk: { recall: 1, wrongCalls: 0 } })}\n`);
  const { report } = await runHarness({ suiteDirectory: directory, baselinePath, reportPath });
  assert.deepEqual(report.removed, ['shrunk.wrongCalls']);
  assert.deepEqual(JSON.parse(await readFile(reportPath, 'utf8')).removed, ['shrunk.wrongCalls']);
});

test('--only cannot overwrite the committed baseline with one suite', async () => {
  await assert.rejects(runHarness({ only: 'recall', updateBaseline: true }), /cannot be combined/);
});
