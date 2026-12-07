/**
 * Capability supervisor crash-loop and replacement guards (#140, capability-supervisor suite).
 *
 * The supervisor is the only place that owns a worker record, so the failures worth pinning are the
 * ones that strand or duplicate a process: a crash loop that keeps respawning, a re-registration that
 * replaces a record whose worker is still alive, an unverified stop that reads as idle, a late spawn
 * whose process is never stopped, and an exit attributed to the wrong attempt.
 *
 * Every port is a fake and the clock is injected, so the policy is pinned as numbers.
 */

import { PassThrough } from 'node:stream';

import {
  CapabilitySupervisor,
  normalizeCapabilityManifest,
} from '../../packages/capabilities/dist/index.js';

export const name = 'capability-supervisor';

const ROOT = '/home/eval/workspace';
const FAIL = 'worker';
const SPEC = { executable: '/usr/bin/node', args: [], cwd: ROOT };

const flag = (condition) => (condition ? 1 : 0);

const ok = (value) => ({ ok: true, value });
const err = (code, message) => ({ ok: false, error: { code, message, recoverable: false } });

function manifest(overrides = {}) {
  const normalized = normalizeCapabilityManifest({
    id: FAIL,
    provides: ['token'],
    runtimeKind: 'native-worker',
    startupTimeoutMs: 100,
    shutdownTimeoutMs: 100,
    ...overrides,
  });
  if (!normalized.ok) throw new Error('manifest fixture is invalid');
  return normalized.value;
}

/** The registry as the supervisor sees it: states, leases and the two failure writes. */
function lifecycle() {
  const workers = new Map();
  const port = {
    failures: [],
    completions: [],
    reclaims: [],
    set(id, state, leaseCount = 0) {
      workers.set(id, { state, leaseCount });
    },
    snapshot() {
      return [...workers].map(([id, worker]) => ({
        id,
        state: worker.state,
        leaseCount: worker.leaseCount,
        recyclable: true,
        idleSince: 0,
        idleTtlMs: 60_000,
      }));
    },
    health(id) {
      const worker = workers.get(id);
      return worker === undefined ? undefined : { id, state: worker.state, leaseCount: worker.leaseCount };
    },
    async reclaim(id) {
      port.reclaims.push(id);
      const worker = workers.get(id);
      if (worker !== undefined && worker.leaseCount === 0) worker.state = 'COLD';
      return ok(undefined);
    },
    fail(id, reason) {
      port.failures.push({ id, reason });
      const worker = workers.get(id);
      if (worker !== undefined) worker.state = 'FAILED';
      return ok(undefined);
    },
    complete(id, exitCode) {
      port.completions.push({ id, exitCode });
      const worker = workers.get(id);
      if (worker !== undefined) worker.state = 'COLD';
      return ok(undefined);
    },
  };
  return port;
}

/** The process manager as a scripted fake: every spawn, stop and exit is observable. */
function processes() {
  let next = 0;
  const listeners = new Map();
  let stateOf = () => 'running';
  let startBehaviour;
  let stopBehaviour = async () => ok(undefined);

  const spawn = (onCreated, pipes = false) => {
    const processId = `proc-${next}`;
    next += 1;
    const process = {
      processId,
      state: 'running',
      ...(pipes
        ? { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }
        : {}),
    };
    onCreated?.(process);
    return ok(process);
  };

  const port = {
    specs: [],
    stops: [],
    onState(fn) {
      stateOf = fn;
    },
    onStart(fn) {
      startBehaviour = fn;
    },
    onStop(fn) {
      stopBehaviour = fn;
    },
    async start(spec, _signal, onCreated) {
      port.specs.push(spec);
      return startBehaviour === undefined ? spawn(onCreated) : startBehaviour(onCreated);
    },
    async stop(processId) {
      port.stops.push(processId);
      return stopBehaviour(processId);
    },
    status(processId) {
      const state = stateOf(processId);
      if (state === undefined) return err('PROCESS_NOT_FOUND', `no process ${processId}`);
      return ok({ processId, state, exitCode: 0, executable: '/usr/bin/node', args: [], cwd: ROOT, startedAt: '' });
    },
    onExit(processId, listener) {
      listeners.set(processId, listener);
      return () => {
        listeners.delete(processId);
      };
    },
    exit(processId) {
      listeners.get(processId)?.();
    },
  };
  return port;
}

function world(options = {}) {
  const clock = { value: 1_000 };
  const life = lifecycle();
  const procs = processes();
  const supervisor = new CapabilitySupervisor({
    now: () => clock.value,
    crashWindowMs: options.crashWindowMs ?? 1_000,
    maxCrashRestarts: options.maxCrashRestarts ?? 2,
    shutdownDeadlineMs: 50,
    lifecycle: life,
    processManager: procs,
    resolveWorkerCwd: async (requested) => ok(requested),
  });
  return { clock, life, procs, supervisor };
}

/** Every path below starts from a registered worker: `start` refuses an unregistered id. */
async function registered(options = {}) {
  const item = world(options);
  item.life.set(FAIL, 'COLD');
  const first = await item.supervisor.register(manifest(), SPEC);
  if (!first.ok) throw new Error('register fixture failed');
  return item;
}

async function failingStart(item) {
  item.procs.onStart(() => err('PROCESS_SPAWN_FAILED', 'boom'));
  const failed = await item.supervisor.start(manifest());
  if (failed.ok) throw new Error('a failed spawn must not report a start');
}

export async function run() {
  const metrics = {};

  // A fresh record starts, and a refusal inside the window names the reason.
  {
    const item = await registered();
    const started = await item.supervisor.start(manifest());
    metrics.startSucceedsBelowCrashLoop = flag(started.ok === true);

    await failingStart(item);
    await failingStart(item);
    const refused = await item.supervisor.start(manifest());
    metrics.crashLoopRefusedAtBound = flag(
      refused.ok === false && refused.error.details?.reason === 'crash_loop',
    );

    // The health view reports the same verdict, so a diagnosis never re-derives it.
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.crashLoopReportedInHealth = flag(health?.crashLoop === true);
    metrics.restartsCounted = flag(health?.restarts === 2);
  }

  // A successful restart counts as one restart with no crash, which the crash tally cannot say.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    await item.supervisor.start(manifest());
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.restartsCountsSuccessfulStarts = flag(health?.restarts === 1 && health?.crashLoop === false);
  }

  // The bound is a window, not a verdict: once the oldest failure falls out, starts reopen.
  {
    const item = await registered();
    await failingStart(item);
    await failingStart(item);
    item.clock.value += 1_001;
    item.procs.onStart((onCreated) => {
      const process = { processId: 'proc-reopened', state: 'running' };
      onCreated?.(process);
      return ok(process);
    });
    const reopened = await item.supervisor.start(manifest());
    metrics.crashLoopReopensAfterWindow = flag(reopened.ok === true);
  }

  // The window edge is inclusive: a failure exactly `crashWindowMs` old still counts.
  {
    const item = await registered({ maxCrashRestarts: 1 });
    await failingStart(item);
    item.clock.value += 1_000;
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.failureAtWindowEdgeCounted = flag(health?.crashLoop === true);
  }

  // A started worker's record cannot be replaced: the recorded process is what strands it.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    // No `onCreated`: the id is recorded from the settled spawn, with no subscription.
    item.procs.onStart(() => ok({ processId: 'proc-unsubscribed', state: 'running' }));
    await item.supervisor.start(manifest());
    const replaced = await item.supervisor.register(manifest(), SPEC);
    metrics.replacementRefusedWhileProcessRecorded = flag(replaced.ok === false);
  }

  // A spawn still in flight is not idle either: its subscription is the only live marker.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    item.procs.onStart((onCreated) => {
      onCreated?.({ processId: 'proc-subscribed', state: 'running' });
      return new Promise(() => undefined);
    });
    await item.supervisor.start(manifest({ startupTimeoutMs: 1 }));
    const replaced = await item.supervisor.register(manifest(), SPEC);
    metrics.replacementRefusedWhileSubscribed = flag(replaced.ok === false);
  }

  // Its death clears the claim, so the next command may register again.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    item.procs.exit('proc-0');
    const replaced = await item.supervisor.register(manifest(), SPEC);
    metrics.replacementAllowedAfterExit = flag(replaced.ok === true);
  }

  // An unverified stop keeps the id it named, and the registry is told the truth.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    item.procs.onState(() => 'termination_unverified');
    const stopped = await item.supervisor.stop(manifest());
    metrics.unverifiedStopRefused = flag(stopped.ok === false);
    metrics.unverifiedStopWritesFailure = flag(
      item.life.failures.some((entry) => entry.id === FAIL && entry.reason === 'stop-unverified'),
    );
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.unverifiedStopReportedInHealth = flag(health?.stopUnverified === true);
    // One rule, two markers: neither the recorded process nor the unverified flag may be
    // forgotten, because either one cleared alone still keeps this refusal.
    const replaced = await item.supervisor.register(manifest(), SPEC);
    metrics.unverifiedStopKeepsIdUnreplaceable = flag(replaced.ok === false);
  }

  // A settled, reported, running kill is the verified path: ok, no marker, id reusable.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    const stopped = await item.supervisor.stop(manifest());
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    const replaced = await item.supervisor.register(manifest(), SPEC);
    metrics.verifiedStopReturnsOkAndClearsRecord = flag(
      stopped.ok === true
        && health?.stopUnverified !== true
        && item.life.failures.length === 0
        && replaced.ok === true,
    );
  }

  // A kill the manager refuses is unverified even though the process state looks settled.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    item.procs.onStop(async () => err('PROCESS_STOP_FAILED', 'boom'));
    const stopped = await item.supervisor.stop(manifest());
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.stopRejectionIsUnverified = flag(stopped.ok === false && health?.stopUnverified === true);
  }

  // A kill that never answers inside its deadline is unverified too.
  {
    const item = await registered();
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest());
    let releaseStop;
    item.procs.onStop(() => new Promise((resolve) => {
      releaseStop = () => resolve(ok(undefined));
    }));
    const stopped = await item.supervisor.stop(manifest({ shutdownTimeoutMs: 1 }));
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.stopTimeoutIsUnverified = flag(
      stopped.ok === false
        && health?.stopUnverified === true
        && item.life.failures.some((entry) => entry.id === FAIL && entry.reason === 'stop-unverified'),
    );
    releaseStop?.();
    await Promise.resolve();
  }

  // A spawn that lands after its deadline is stopped, not adopted.
  {
    const item = world();
    item.life.set(FAIL, 'COLD');
    await item.supervisor.register(manifest(), { ...SPEC, exposeStdio: true });
    item.life.set(FAIL, 'ACTIVE');
    let releaseLate;
    let lateSpawn;
    let handedOver = false;
    item.procs.onStart((onCreated) => {
      const process = {
        processId: 'proc-late',
        state: 'running',
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      onCreated?.(process);
      // Read inside `onCreated`: this is the only instant the pipes are known to be live.
      handedOver = item.supervisor.pipes(FAIL) !== undefined;
      // A spawn that answers only when the test says so: no timer, no wall clock.
      lateSpawn = new Promise((resolve) => {
        releaseLate = () => resolve(ok(process));
      });
      return lateSpawn;
    });
    const timedOut = await item.supervisor.start(manifest({ startupTimeoutMs: 1 }));
    // A regression that refuses every start never reaches the handover, so this must still
    // report rather than throw: the release only exists once a spawn happened.
    // One rule, both halves: the pipes did arrive, and the timeout still left none behind.
    metrics.timeoutClearsHandedOverPipes = flag(
      handedOver === true && item.supervisor.pipes(FAIL) === undefined,
    );
    releaseLate?.();
    await lateSpawn;
    await Promise.resolve();
    metrics.lateStartRefused = flag(timedOut.ok === false);
    metrics.lateStartStopsItsProcess = flag(item.procs.stops.includes('proc-late') === true);
  }

  // A start that times out is a failure, so a worker that only ever times out still crashes out.
  {
    const item = await registered({ maxCrashRestarts: 1 });
    item.life.set(FAIL, 'ACTIVE');
    item.procs.onStart((onCreated) => {
      onCreated?.({ processId: 'proc-never', state: 'running' });
      return new Promise(() => undefined);
    });
    await item.supervisor.start(manifest({ startupTimeoutMs: 1 }));
    const health = item.supervisor.health().find((entry) => entry.id === FAIL);
    metrics.startTimeoutCountsAsFailure = flag(health?.crashLoop === true);
  }

  // A death delivered from `onCreated` is reported, not dropped: the record is not marked started.
  {
    const item = await registered();
    item.life.set(FAIL, 'STARTING');
    item.procs.onStart((onCreated) => {
      const process = { processId: 'proc-dead', state: 'running' };
      onCreated?.(process);
      item.procs.exit('proc-dead');
      return ok(process);
    });
    const started = await item.supervisor.start(manifest());
    metrics.earlyExitFailsStart = flag(started.ok === false);
  }

  // A `burst` worker's own exit is completion, and only a port that cannot express it sees a death.
  {
    const item = world();
    item.life.set(FAIL, 'COLD');
    await item.supervisor.register(manifest({ activation: 'burst' }), SPEC);
    item.life.set(FAIL, 'ACTIVE');
    await item.supervisor.start(manifest({ activation: 'burst' }));
    item.procs.exit('proc-0');
    metrics.burstExitCompletes = flag(
      item.life.completions.length === 1 && item.life.failures.length === 0,
    );
  }

  // Pipes belong to the live worker and are dropped with it.
  {
    const item = world();
    item.life.set(FAIL, 'COLD');
    await item.supervisor.register(manifest(), { ...SPEC, exposeStdio: true });
    item.life.set(FAIL, 'ACTIVE');
    item.procs.onStart((onCreated) => {
      const process = {
        processId: 'proc-pipes',
        state: 'running',
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      onCreated?.(process);
      return ok(process);
    });
    await item.supervisor.start(manifest());
    const live = item.supervisor.pipes(FAIL) !== undefined;
    item.procs.exit('proc-pipes');
    metrics.pipesHandedOverWhileLive = flag(live);
    metrics.pipesClearedAfterExit = flag(item.supervisor.pipes(FAIL) === undefined);
  }

  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
