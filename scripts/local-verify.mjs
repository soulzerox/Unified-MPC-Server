#!/usr/bin/env node
/* global process, console, Buffer, setInterval, clearInterval */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { workflowStamp } from './workflow-definition.mjs';

/**
 * Local-only merge-readiness verification profile (#144).
 *
 * GitHub is the PR/merge surface; build, test, lint and typecheck run here.
 * One command replaces the hand-derived command list every session used to
 * assemble, and it writes a durable exact-head receipt so a later merge can
 * prove which tree was verified.
 *
 * The `merge` profile is the only one that can report `mergeReady`. It refuses
 * a dirty worktree by default because `dist` provenance and the build
 * provenance test both describe the committed tree, not the working copy.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECEIPT_ROOT = path.join(ROOT, '.unified-mpc', 'local-verify');
const MAX_LOG_CHARS = 2 * 1024 * 1024;
const PNPM = 'corepack';
const PNPM_PREFIX = ['pnpm@10.15.0'];

// `evidence:prune` collects log directories that no receipt references, which
// are exactly the runs that were killed before they could write one. A running
// verification writes nothing inside its log directory between two steps (step
// logs are written when a step finishes), so the directory mtime cannot tell a
// long step from a dead run. The heartbeat file advances while the process
// lives; its mtime is the signal the pruner reads.
const ACTIVE_MARKER = 'active.json';
const HEARTBEAT_INTERVAL_MS = 15_000;

// Bump when a profile's step set changes, so a durable receipt names the exact
// set of steps it vouches for. The number alone is not evidence: every version
// must also record the digest of the step set it ran, and a mismatch refuses
// the merge profile instead of reusing a stale number (#579 review).
export const PROFILE_VERSION = 7;
export const PROFILES = ['merge', 'targeted'];

/**
 * Digest of the ordered merge-profile step names, recorded per version. A
 * receipt is evidence for the steps that produced it, so adding, removing or
 * reordering a step without recording a new version must fail. Entries are
 * append-only: a changed step set gets a new version, never an edited digest.
 */
const RECORDED_STEP_SET_DIGESTS = new Map([
  [4, 'sha256:215be23752cd3f3b58ee52280d87a98aa212bf8565f954fb63dee052812f8f5f'],
  [5, 'sha256:b5cff5d69a19e1e5a8fde656d0eaec81fa35bd919df69735406d3bbd09babb91'],
  [6, 'sha256:55f84af90d41214620099d4ed03ee56d6fc9f074624920f7514b90e05f464358'],
  [7, 'sha256:4af6c66fd7eb9953579f9e2225c0ea83547af41b10a3009adf76d79c4d8da0f6'],
]);

const testStep = (packageName) => ({
  name: `test:${packageName.replace('@unified-mpc/', '')}`,
  profiles: ['merge'],
  command: [PNPM, ...PNPM_PREFIX, '--filter', packageName, 'test'],
});

/**
 * Ordered profile steps. `diff-check` runs first because it is the cheapest
 * failure, and `build` runs before every package test because the suites import
 * built workspace output.
 *
 * Package suites run in dependency order — each one after everything it depends
 * on — so a broken dependency names a single package instead of cascading into
 * its consumers. Every workspace project that defines a `test` script belongs
 * in this list; `local-verify.test.mjs` fails when one is missing.
 */
export const STEP_DEFINITIONS = [
  { name: 'diff-check', profiles: ['targeted', 'merge'], command: ['git', 'diff', '--check'] },
  { name: 'typecheck', profiles: ['targeted', 'merge'], command: [PNPM, ...PNPM_PREFIX, 'typecheck'] },
  { name: 'lint', profiles: ['targeted', 'merge'], command: [PNPM, ...PNPM_PREFIX, 'lint'] },
  // The merge gate's own tests run before the expensive build: a broken guard
  // must fail fast, and these suites need no workspace output.
  { name: 'test:merge-gate', profiles: ['merge'], command: ['node', '--test', 'scripts/workflow-gate-core.test.mjs', 'scripts/workflow-definition.test.mjs', 'scripts/local-verify.test.mjs', 'scripts/guarded-merge.test.mjs', 'scripts/review-gate.test.mjs', 'scripts/check-issue-closing-keywords.test.mjs', 'scripts/user-services.test.mjs', 'scripts/prune-unused-husky-hooks.test.mjs', 'scripts/prune-evidence.test.mjs', 'scripts/smoke-runtime-child-env.test.mjs', 'scripts/smoke-materialized-runtime.test.mjs', 'scripts/release-verify.test.mjs', 'scripts/check-native-rag-generation.test.mjs', 'scripts/check-dist-provenance-freshness.test.mjs', 'scripts/eval-local.test.mjs'] },
  { name: 'build', profiles: ['merge'], command: [PNPM, ...PNPM_PREFIX, 'build'] },
  // The eval suites score built workspace output, so this runs after build and before the package
  // tests: a metric that moved the wrong way must block the merge, not wait for someone to run it.
  { name: 'eval:local', profiles: ['merge'], command: [PNPM, ...PNPM_PREFIX, 'eval:local'] },
  // The runtime scripts are not package tests, so nothing ran them and two of the
  // six had rotted. They need a built dist (the materializer reads the CLI's
  // provenance), so this step runs after build and before the package tests.
  {
    name: 'test:runtime-scripts',
    profiles: ['merge'],
    command: [
      'bash',
      '-c',
      'set -euo pipefail; for f in scripts/*.test.sh; do printf "== %s\\n" "$f"; bash "$f"; done',
    ],
  },
  testStep('@unified-mpc/audit'),
  testStep('@unified-mpc/domain'),
  testStep('@unified-mpc/ipc-contracts'),
  testStep('@unified-mpc/shared'),
  testStep('@unified-mpc/cf-gateway'),
  testStep('@unified-mpc/permissions'),
  testStep('@unified-mpc/process'),
  testStep('@unified-mpc/project'),
  testStep('@unified-mpc/workspace'),
  testStep('@unified-mpc/code-intelligence'),
  testStep('@unified-mpc/capabilities'),
  testStep('@unified-mpc/codex'),
  testStep('@unified-mpc/filesystem'),
  testStep('@unified-mpc/git'),
  testStep('@unified-mpc/search'),
  testStep('@unified-mpc/storage'),
  testStep('@unified-mpc/thai-rag'),
  testStep('@unified-mpc/application'),
  testStep('@unified-mpc/extensions'),
  testStep('@unified-mpc/mcp-server'),
  testStep('@unified-mpc/web'),
  testStep('@unified-mpc/cli'),
  { name: 'version', profiles: ['merge'], command: ['node', 'scripts/check-version-consistency.mjs'] },
  { name: 'docs:tools', profiles: ['merge'], command: ['node', 'scripts/generate-tool-catalog.mjs', '--check'] },
  { name: 'provenance', profiles: ['merge'], command: ['node', 'scripts/check-dist-provenance-freshness.mjs'] },
];

/** Package names the merge profile runs a `test` script for. */
export function gatedTestSuites() {
  const gated = new Set();
  for (const step of STEP_DEFINITIONS) {
    const filterIndex = step.command.indexOf('--filter');
    if (filterIndex === -1 || step.command.at(-1) !== 'test') continue;
    gated.add(step.command[filterIndex + 1]);
  }
  return gated;
}

/** Ordered merge step names, read straight from the definitions (no validation). */
function mergeStepNames() {
  return STEP_DEFINITIONS
    .filter((step) => step.profiles.includes('merge'))
    .map((step) => step.name);
}

/** Rough content address for an ordered step set. */
export function stepSetDigest(stepNames) {
  return `sha256:${createHash('sha256').update(stepNames.join('\n'), 'utf8').digest('hex')}`;
}

/**
 * Compare a profile version with the step set it claims to vouch for.
 * Returns `{ ok, digest, reason }` instead of throwing so callers can report a
 * precise drift message and tests can assert on it.
 */
export function profileStepSetVerdict({ version = PROFILE_VERSION, stepNames = mergeStepNames() } = {}) {
  const digest = stepSetDigest(stepNames);
  const recorded = RECORDED_STEP_SET_DIGESTS.get(version);
  if (recorded === undefined) {
    return { ok: false, digest, reason: `profile version ${version} has no recorded step set` };
  }
  if (recorded !== digest) {
    return {
      ok: false,
      digest,
      reason: `profile version ${version} records ${recorded} but the merge profile is ${digest} (${stepNames.length} steps)`,
    };
  }
  return { ok: true, digest, reason: `profile version ${version} records the ${stepNames.length} merge steps` };
}

/** Throw unless the current version names the exact merge step set. */
export function assertProfileStepSet(options) {
  const verdict = profileStepSetVerdict(options);
  if (!verdict.ok) {
    throw new Error(`${verdict.reason}. Bump PROFILE_VERSION and record ${verdict.digest} for the new step set.`);
  }
  return verdict;
}

export function profileSteps(profile) {
  if (!PROFILES.includes(profile)) {
    throw new RangeError(`unknown profile '${profile}'`);
  }
  // The merge profile is the only one that can report `mergeReady`, so refuse
  // to hand out its steps for a version that does not describe them.
  if (profile === 'merge') assertProfileStepSet();
  return STEP_DEFINITIONS
    .filter((step) => step.profiles.includes(profile))
    .map((step) => ({ name: step.name, command: [...step.command] }));
}

export function parseArgs(argv) {
  const options = { profile: 'merge', json: false, allowDirty: false, prNumber: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      options.json = true;
    } else if (argument === '--allow-dirty') {
      options.allowDirty = true;
    } else if (argument === '--profile') {
      index += 1;
      options.profile = argv[index];
    } else if (argument === '--pr') {
      index += 1;
      const value = Number(argv[index]);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError('--pr must be a positive integer');
      }
      options.prNumber = value;
    } else if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else {
      throw new RangeError(`unknown argument '${String(argument)}'`);
    }
  }
  if (!PROFILES.includes(options.profile)) {
    throw new RangeError(`--profile must be one of ${PROFILES.join(', ')}`);
  }
  return options;
}

/**
 * A merge profile is only merge-ready when every step ran and passed on a clean
 * worktree. A targeted run, a dirty tree or any skipped/failed step is never
 * evidence for a merge.
 */
export function mergeReadiness({ profile, dirty, steps }) {
  if (profile !== 'merge') return false;
  if (dirty) return false;
  if (!Array.isArray(steps) || steps.length === 0) return false;
  return steps.every((step) => step.status === 'passed');
}

export function buildReceipt(input) {
  const ok = input.steps.length > 0 && input.steps.every((step) => step.status === 'passed');
  const receipt = {
    verificationId: input.verificationId,
    workflow: workflowStamp('verify'),
    profile: input.profile,
    profileVersion: PROFILE_VERSION,
    workspacePath: input.workspacePath,
    headSha: input.headSha,
    branch: input.branch,
    dirty: input.dirty,
    diffFingerprint: input.diffFingerprint,
    toolchain: input.toolchain,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    ok,
    mergeReady: mergeReadiness({ profile: input.profile, dirty: input.dirty, steps: input.steps }),
    steps: input.steps,
  };
  if (input.prNumber !== undefined) receipt.prNumber = input.prNumber;
  return receipt;
}

/** Stable identity for the verified input: the commit plus any local delta. */
export function diffFingerprint({ headSha, status, diff }) {
  return `sha256:${createHash('sha256').update(headSha).update('\n').update(status).update('\n').update(diff).digest('hex')}`;
}

/**
 * The fingerprint a merge-ready receipt must carry: the head alone, on a clean
 * tree with no local delta. Both guards compare against this, so a receipt whose
 * fingerprint was produced any other way fails the same way in both.
 */
export function expectedFingerprint(headSha) {
  return diffFingerprint({ headSha, status: '', diff: '' });
}

/** Keep the tail: test failures and stack traces are at the end of a log. */
export function truncateLog(text, limit = MAX_LOG_CHARS) {
  if (text.length <= limit) return { text, truncated: false };
  const marker = `[truncated ${text.length - limit} characters from the start]\n`;
  return { text: marker + text.slice(text.length - limit), truncated: true };
}

export function summarize(receipt, receiptPath) {
  const lines = [
    `local-verify ${receipt.profile} v${receipt.profileVersion} — ${receipt.headSha.slice(0, 12)}`
      + `${receipt.dirty ? ' (dirty)' : ''}`,
  ];
  for (const step of receipt.steps) {
    const seconds = (step.durationMs / 1000).toFixed(1);
    lines.push(`  ${step.status === 'passed' ? 'ok  ' : step.status === 'skipped' ? 'skip' : 'FAIL'} ${step.name} (${seconds}s)`);
  }
  lines.push(receipt.mergeReady
    ? 'merge-ready: yes'
    : `merge-ready: no${receipt.profile !== 'merge' ? ' (targeted profile)' : receipt.dirty ? ' (dirty worktree)' : ''}`);
  lines.push(`receipt: ${receiptPath}`);
  return lines.join('\n');
}

function runCommand(argv, { cwd, onChunk }) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const collect = (chunk) => {
      chunks.push(chunk);
      if (onChunk !== undefined) onChunk(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

function git(argv) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`git ${argv.join(' ')} failed: ${Buffer.concat(chunks).toString('utf8').trim()}`));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function readTreeIdentity() {
  const [headSha, branch, status, diff] = await Promise.all([
    git(['rev-parse', 'HEAD']),
    git(['rev-parse', '--abbrev-ref', 'HEAD']),
    git(['status', '--porcelain=v1']),
    git(['diff', '--binary', 'HEAD']),
  ]);
  return {
    headSha: headSha.trim(),
    branch: branch.trim(),
    dirty: status.trim().length > 0,
    status: status.trim(),
    diff,
  };
}

/**
 * Starts the liveness marker `evidence:prune` reads, and returns the function
 * that stops it once the receipt exists. The marker is removed only after the
 * receipt is written, so there is no moment where a finished run looks like an
 * orphan. A run that dies never reaches the cleanup, and its stale marker is
 * what lets the pruner collect the directory later.
 */
async function startHeartbeat(logDirectory, { verificationId, startedAt }) {
  const markerPath = path.join(logDirectory, ACTIVE_MARKER);
  const beat = async () => {
    const now = new Date().toISOString();
    await writeFile(markerPath, `${JSON.stringify({ verificationId, pid: process.pid, startedAt, updatedAt: now })}\n`, 'utf8');
  };
  await beat();
  const timer = setInterval(() => {
    beat().catch((error) => {
      // The pruner probes the pid recorded in the marker, so a failed beat is no
      // longer proof that the run is gone; say so instead of hiding it.
      process.stderr.write(`verification heartbeat failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await rm(markerPath, { force: true });
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help === true) {
    console.log('usage: node scripts/local-verify.mjs [--profile merge|targeted] [--pr N] [--json] [--allow-dirty]');
    return 0;
  }

  const identity = await readTreeIdentity();
  if (options.profile === 'merge' && identity.dirty && !options.allowDirty) {
    console.error(
      'refusing the merge profile on a dirty worktree: commit first, then verify the exact head\n'
      + '(use --profile targeted for iterative checks, or --allow-dirty to run anyway without merge evidence)',
    );
    return 2;
  }

  const verificationId = randomUUID();
  const startedAt = new Date().toISOString();
  const logDirectory = path.join(RECEIPT_ROOT, 'logs', verificationId);
  await mkdir(logDirectory, { recursive: true });
  const stopHeartbeat = await startHeartbeat(logDirectory, { verificationId, startedAt });

  const steps = [];
  for (const step of profileSteps(options.profile)) {
    const stepStartedAt = Date.now();
    const result = await runCommand(step.command, {
      cwd: ROOT,
      onChunk: options.json ? undefined : (chunk) => process.stdout.write(chunk),
    });
    const durationMs = Date.now() - stepStartedAt;
    const log = truncateLog(result.output);
    const logPath = path.join(logDirectory, `${step.name.replace(/[^a-z0-9.-]+/gi, '-')}.log`);
    await writeFile(logPath, log.text, 'utf8');
    const status = result.exitCode === 0 ? 'passed' : 'failed';
    steps.push({
      name: step.name,
      command: step.command.join(' '),
      status,
      exitCode: result.exitCode,
      durationMs,
      logRef: path.relative(ROOT, logPath),
      logTruncated: log.truncated,
    });
    if (status === 'failed') break;
  }
  for (const remaining of profileSteps(options.profile).slice(steps.length)) {
    steps.push({ name: remaining.name, command: remaining.command.join(' '), status: 'skipped', exitCode: null, durationMs: 0, logRef: null, logTruncated: false });
  }

  const receipt = buildReceipt({
    verificationId,
    profile: options.profile,
    workspacePath: ROOT,
    headSha: identity.headSha,
    branch: identity.branch,
    dirty: identity.dirty,
    diffFingerprint: diffFingerprint(identity),
    toolchain: { node: process.version, pnpm: '10.15.0' },
    startedAt,
    completedAt: new Date().toISOString(),
    prNumber: options.prNumber,
    steps,
  });

  await mkdir(RECEIPT_ROOT, { recursive: true });
  const receiptPath = path.join(RECEIPT_ROOT, `${identity.headSha.slice(0, 12)}-${verificationId}.json`);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  await writeFile(path.join(RECEIPT_ROOT, 'latest.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  await stopHeartbeat();

  if (options.json) {
    console.log(JSON.stringify({ receiptPath, receipt }));
  } else {
    console.log(`\n${summarize(receipt, path.relative(ROOT, receiptPath))}`);
  }
  return receipt.ok && (options.profile !== 'merge' || receipt.mergeReady) ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
