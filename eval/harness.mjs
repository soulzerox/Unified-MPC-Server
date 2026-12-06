/* global console, process */

/**
 * Deterministic evaluation harness (#140).
 *
 * Dev/CI only: it runs when invoked, writes one bounded JSON report, and leaves no service behind.
 * Model, network and sandbox suites belong in a later slice; every suite here must be reproducible
 * from pinned fixtures, so a metric may only move when the code moves.
 *
 * A suite module exports `name` and `run()` returning `{ metrics, direction }`, where `metrics` maps
 * a metric name to a finite number and `direction` maps it to `'higher'` or `'lower'`, matching the
 * metric's meaning rather than a global rule.
 */

import { readFile, readdir, rename, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const suiteDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'suites');
const baselinePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'baseline.json');
const reportPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'reports', 'latest.json');

/** A missing baseline entry is not a regression: the first run records it. */
export function compareToBaseline(current, baseline, options = {}) {
  const regressions = [];
  const added = [];
  const removed = [];
  // A full run must also loud-load the suites it expects: a suite deleted from disk would otherwise
  // drop out of both sides of the comparison and look like an improvement by absence.
  if (options.requireAll === true) {
    for (const suite of Object.keys(baseline)) {
      if (current[suite] === undefined) regressions.push({ suite, metric: '<suite missing>', previous: 'present', value: 'missing', direction: 'higher' });
    }
  }
  for (const [suite, metrics] of Object.entries(current)) {
    const expected = baseline[suite];
    if (expected === undefined) {
      added.push(suite);
      continue;
    }
    for (const [metric, value] of Object.entries(metrics.metrics)) {
      const previous = expected[metric];
      if (previous === undefined) {
        added.push(`${suite}.${metric}`);
        continue;
      }
      const direction = metrics.direction[metric];
      if (direction === 'higher' && value < previous) regressions.push({ suite, metric, previous, value, direction });
      if (direction === 'lower' && value > previous) regressions.push({ suite, metric, previous, value, direction });
    }
    // A check that disappeared is not an improvement: dropping or renaming a metric would otherwise
    // retire it silently, because the loop above only sees what the suite still reports.
    for (const metric of Object.keys(expected)) {
      if (metrics.metrics[metric] === undefined) removed.push(`${suite}.${metric}`);
    }
  }
  return { regressions, added, removed };
}

export function toBaseline(current) {
  const baseline = {};
  for (const [suite, metrics] of Object.entries(current)) {
    baseline[suite] = {};
    for (const [metric, value] of Object.entries(metrics.metrics)) baseline[suite][metric] = value;
  }
  return baseline;
}

async function loadSuites(only, directory = suiteDirectory) {
  const entries = (await readdir(directory)).filter((name) => name.endsWith('.mjs')).sort();
  const suites = [];
  for (const entry of entries) {
    const module = await import(pathToFileURL(path.join(directory, entry)).href);
    if (typeof module.name !== 'string' || typeof module.run !== 'function') {
      throw new Error(`eval suite ${entry} must export a string name and a run function`);
    }
    if (only !== undefined && module.name !== only) continue;
    suites.push({ name: module.name, run: module.run });
  }
  if (suites.length === 0) throw new Error(only === undefined ? 'no eval suites found' : `eval suite ${only} not found`);
  return suites;
}

/**
 * Replace a file in one rename. An interrupted baseline write must not leave truncated JSON in the
 * tree: the next run would refuse to parse it, and git would be the only recovery.
 */
async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, file);
}

async function readBaseline(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

export async function runHarness(options = {}) {
  if (options.only !== undefined && options.updateBaseline === true) {
    // Writing one suite's numbers as the whole baseline would quietly drop every other suite: the
    // next full run would treat them as new records and never compare them again.
    throw new Error('--only cannot be combined with --update-baseline');
  }
  const suites = await loadSuites(options.only, options.suiteDirectory);
  const current = {};
  for (const suite of suites) {
    const result = await suite.run();
    if (!result?.metrics || Object.keys(result.metrics).length === 0) {
      throw new Error(`eval suite ${suite.name} reported no metrics, so it cannot fail`);
    }
    for (const [metric, value] of Object.entries(result.metrics)) {
      if (!Number.isFinite(value)) throw new Error(`${suite.name}.${metric} is not a finite number`);
      const direction = result.direction?.[metric];
      if (direction !== 'higher' && direction !== 'lower') {
        throw new Error(`${suite.name}.${metric} needs a 'higher' or 'lower' direction`);
      }
    }
    current[suite.name] = { metrics: result.metrics, direction: result.direction };
  }

  const baselineFile = options.baselinePath ?? baselinePath;
  const reportFile = options.reportPath ?? reportPath;
  const baseline = options.updateBaseline ? {} : await readBaseline(baselineFile);
  const comparison = options.updateBaseline
    ? { regressions: [], added: Object.keys(current), removed: [] }
    : compareToBaseline(current, baseline, { requireAll: options.only === undefined });

  const report = {
    generatedAt: new Date().toISOString(),
    suites: Object.keys(current),
    metrics: toBaseline(current),
    regressions: comparison.regressions,
    removed: comparison.removed,
    records: comparison.added,
  };
  await writeJson(reportFile, report);
  if (options.updateBaseline) await writeJson(baselineFile, report.metrics);

  return {
    report,
    regressions: comparison.regressions,
    removed: comparison.removed,
    baselinePath: baselineFile,
    reportPath: reportFile,
  };
}

async function main() {
  const updateBaseline = process.argv.includes('--update-baseline');
  const onlyIndex = process.argv.indexOf('--only');
  const only = onlyIndex === -1 ? undefined : process.argv[onlyIndex + 1];
  const { report, regressions, removed, baselinePath: written, reportPath: reportFile } = await runHarness({ updateBaseline, only });

  for (const suite of Object.keys(report.metrics)) {
    const metrics = Object.entries(report.metrics[suite]).map(([name, value]) => `${name}=${value}`).join(' ');
    console.log(`${suite}: ${metrics}`);
  }
  console.log(`report: ${path.relative(process.cwd(), reportFile)}`);
  if (updateBaseline) {
    console.log(`baseline written: ${path.relative(process.cwd(), written)}`);
    return;
  }
  if (report.records.length > 0) console.log(`new records (not regressions): ${report.records.join(', ')}`);
  for (const entry of removed) console.log(`REMOVED ${entry}: the baseline expects it, the suite no longer reports it`);
  if (regressions.length === 0 && removed.length === 0) {
    console.log('eval: no regressions');
    return;
  }
  for (const regression of regressions) {
    console.log(`REGRESSION ${regression.suite}.${regression.metric}: ${regression.previous} -> ${regression.value} (${regression.direction} is better)`);
  }
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
