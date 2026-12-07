/**
 * One bounded maintenance cycle (#140, maintenance-cycle suite).
 *
 * The cycle is the only place that holds a GC fence, an admission lease, compaction and
 * verification at once, so the dangerous failures are the ones that keep a lock, forget a
 * refusal, or let one failure hide another. Every branch is driven through fake ports, so the
 * policy is pinned as numbers without touching a database or the clock.
 */

import {
  GcLeaseLostError,
  runMaintenanceCycle,
} from '../../packages/workspace/dist/index.js';

export const name = 'maintenance-cycle';

const MIB = 1024 * 1024;
const NOW = new Date('2026-12-07T00:00:00.000Z');
const TTL = 60_000;
const OWNER = 'maintenance-worker';
const DEFAULT_RESERVE = 10 * MIB * 2 + 64 * MIB;

const flag = (condition) => (condition ? 1 : 0);

function physical(overrides = {}) {
  return {
    databaseBytes: 10 * MIB,
    freelistBytes: 8 * MIB,
    freelistRatio: 0.8,
    compactionRecommended: true,
    checkpointBusy: false,
    ...overrides,
  };
}

const HEALTHY = { status: 'healthy' };
const DEGRADED = {
  status: 'degraded',
  danglingRefs: ['refs/remotes/origin/main'],
  missingOverlays: ['ws_missing'],
  orphanedPins: ['pin_orphan'],
  manifests: [],
};
const GC_PLANNED = {
  status: 'planned',
  reachable: [],
  unreachable: [],
  unreachableArtifacts: [],
  quarantined: [],
  quarantinedArtifacts: [],
};

/**
 * The fence port keeps the shape the cycle uses, so no filesystem and no token generation
 * leaks into the numbers. It also records whether a lock was taken or released at all.
 */
function leasePort(mode = 'granted') {
  const state = { acquires: 0, releases: [], renews: 0, renewsAtCompaction: null, fenceViolations: 0 };
  // The real store fences renew and release on owner *and* generation, so the fake must too:
  // a lock written under the wrong identity is the production leak these metrics exist for.
  const owned = (input) => input.ownerId === OWNER && input.generation === 7;
  const fence = (input) => {
    if (!owned(input)) state.fenceViolations += 1;
    return owned(input);
  };
  return {
    state,
    async acquire() {
      state.acquires += 1;
      if (mode === 'held') {
        return { status: 'denied', reason: 'held', holder: 'other-worker', expiresAt: '2026-12-07T02:00:00.000Z' };
      }
      if (mode === 'corrupt') return { status: 'denied', reason: 'corrupt' };
      return {
        status: 'granted',
        ownerId: OWNER,
        generation: 7,
        token: 'token',
        expiresAt: new Date(NOW.getTime() + TTL).toISOString(),
      };
    },
    async renew(input) {
      state.renews += 1;
      return fence(input);
    },
    async release(input) {
      state.releases.push(input);
      return fence(input);
    },
  };
}

function admissionPort(admitted = true) {
  const state = { acquires: 0, releases: [] };
  return {
    state,
    tryAcquire() {
      state.acquires += 1;
      return admitted
        ? { admitted: true, lease: { id: 'lease-1' } }
        : { admitted: false, reason: 'child_mcp_call class is full' };
    },
    release(lease) {
      state.releases.push(lease);
    },
  };
}

/**
 * Run one cycle against fake ports and collect what every branch is judged on: the report, a
 * thrown error, how often each lock was taken or released, and how often each step ran.
 */
async function cycle(overrides = {}) {
  const lease = leasePort(overrides.lease ?? 'granted');
  const admission = admissionPort(overrides.admitted !== false);
  const counts = { gc: 0, compact: 0, verify: 0 };

  const deps = {
    physical: overrides.physical ?? physical(),
    diskFreeBytes: 'diskFreeBytes' in overrides ? overrides.diskFreeBytes : 1024 * MIB,
    activeReaderCount: overrides.activeReaderCount ?? 0,
    ownerId: OWNER,
    workspaceId: 'ws_maintenance',
    now: NOW,
    ttlMs: TTL,
    leaseStore: lease,
    controller: admission,
    resourceClass: 'child_mcp_call',
    admissionCost: 8,
    runGcQuarantine: async () => {
      counts.gc += 1;
      if (overrides.gc === 'throw') throw overrides.gcError ?? new Error('gc planner crashed');
      return overrides.gcReport ?? GC_PLANNED;
    },
    verifyStore: async () => {
      counts.verify += 1;
      if (overrides.verify === 'throw') throw overrides.verifyError ?? new Error('manifest is unreadable');
      return overrides.verifyReport ?? HEALTHY;
    },
    ...(overrides.clock === undefined ? {} : { clock: overrides.clock }),
  };

  if (overrides.compact !== 'absent') {
    deps.compactStore = async () => {
      counts.compact += 1;
      lease.state.renewsAtCompaction = lease.state.renews;
      if (overrides.compact === 'throw') throw overrides.compactError ?? new Error('disk I/O error');
      return overrides.compactReport ?? { status: 'planned', reason: 'pressure-justified' };
    };
  }

  let report;
  let threw;
  try {
    report = await runMaintenanceCycle(deps, overrides.options ?? {});
  } catch (error) {
    threw = error;
  }
  return { report, threw, lease: lease.state, admission: admission.state, counts };
}

const verdict = (report) => (report === undefined ? 'threw' : `${report.status}:${report.reason ?? ''}`);
const releasedOnce = (state) => state.releases.length === 1 && state.fenceViolations === 0;

export async function run() {
  const metrics = {};

  // Pre-flight: nothing may be taken when the answer is already unsafe.
  const unmeasurable = await Promise.all([
    cycle({ diskFreeBytes: null }),
    cycle({ diskFreeBytes: Number.POSITIVE_INFINITY }),
  ]);
  metrics.refusesUnmeasurableHeadroomBeforeLock = flag(
    unmeasurable.every((result) => verdict(result.report) === 'refused:headroom-unknown'
      && result.lease.acquires === 0
      && result.admission.acquires === 0),
  );
  const negativeSize = await cycle({ physical: physical({ databaseBytes: -1 }) });
  metrics.refusesNegativeDatabaseSizeBeforeLock = flag(
    verdict(negativeSize.report) === 'refused:headroom-unknown' && negativeSize.lease.acquires === 0,
  );
  const exact = await cycle({ diskFreeBytes: DEFAULT_RESERVE });
  metrics.acceptsExactDefaultReserve = flag(
    verdict(exact.report) === 'completed:' && exact.lease.acquires === 1 && exact.counts.gc === 1,
  );
  const oneByteShort = await cycle({ diskFreeBytes: DEFAULT_RESERVE - 1 });
  metrics.refusesOneByteBelowDefaultReserve = flag(
    verdict(oneByteShort.report) === 'refused:headroom-insufficient'
      && oneByteShort.report.detail === `required ${DEFAULT_RESERVE} bytes free ${DEFAULT_RESERVE - 1}`
      && oneByteShort.lease.acquires === 0,
  );
  // The options exist so an embedder can trade room for frequency; they must replace the reserve,
  // not decorate it. Both halves are needed: dropping either override alone leaves free space
  // above the smaller reserve, so only the exact/one-short pair catches it.
  const overrideOptions = { headroomMultiplier: 8, headroomMarginBytes: 1 * MIB };
  const overridePhysical = physical({ databaseBytes: 1 * MIB });
  const overrideReserve = 1 * MIB * 8 + 1 * MIB;
  const overrideExact = await cycle({
    physical: overridePhysical,
    diskFreeBytes: overrideReserve,
    options: overrideOptions,
  });
  const overrideShort = await cycle({
    physical: overridePhysical,
    diskFreeBytes: overrideReserve - 1,
    options: overrideOptions,
  });
  metrics.honoursHeadroomOverrides = flag(
    verdict(overrideExact.report) === 'completed:'
      && verdict(overrideShort.report) === 'refused:headroom-insufficient',
  );

  // One fence, so a live owner is a refusal and never a second holder.
  const held = await cycle({ lease: 'held' });
  metrics.fenceHeldRefused = flag(
    verdict(held.report) === 'refused:fence-acquire-failed'
      && held.report.detail === 'held by other-worker until 2026-12-07T02:00:00.000Z'
      && held.admission.acquires === 0,
  );
  const corrupt = await cycle({ lease: 'corrupt' });
  metrics.fenceCorruptRefused = flag(
    verdict(corrupt.report) === 'refused:fence-acquire-failed'
      && corrupt.report.detail === 'fence record is unreadable',
  );

  // Skips happen under the fence, so the fence must come back even when nothing ran.
  const belowThreshold = await cycle({ physical: physical({ compactionRecommended: false }) });
  // The port counters, not the report's own booleans, decide that a skip took nothing else: the
  // report is what a buggy cycle would also be wrong about.
  metrics.skipsBelowThreshold = flag(
    verdict(belowThreshold.report) === 'skipped:below-threshold'
      && belowThreshold.lease.acquires === 1
      && belowThreshold.admission.acquires === 0
      && belowThreshold.counts.gc === 0
      && releasedOnce(belowThreshold.lease),
  );
  const readers = await cycle({ activeReaderCount: 1 });
  const busyCheckpoint = await cycle({ physical: physical({ checkpointBusy: true }) });
  metrics.skipsWhileStoreBusy = flag(
    verdict(readers.report) === 'skipped:reader-pressure'
      && verdict(busyCheckpoint.report) === 'skipped:reader-pressure'
      && readers.lease.acquires === 1
      && busyCheckpoint.lease.acquires === 1
      && readers.admission.acquires === 0
      && busyCheckpoint.admission.acquires === 0
      && releasedOnce(readers.lease)
      && releasedOnce(busyCheckpoint.lease),
  );

  // The admission lease is a second, independent gate.
  const rejected = await cycle({ admitted: false });
  metrics.admissionRejected = flag(
    verdict(rejected.report) === 'refused:admission-rejected'
      && rejected.report.detail === 'admission denied: child_mcp_call class is full'
      && rejected.report.tookFence === true
      && rejected.report.tookAdmission === false
      && rejected.counts.gc === 0
      && releasedOnce(rejected.lease)
      && rejected.admission.releases.length === 0,
  );

  // A GC refusal keeps the planner's reason, because the token cannot tell an operator what to fix.
  const gcRefused = await cycle({ gcReport: { status: 'refused', reason: 'canonical roots are unreadable' } });
  metrics.gcRefusalKeepsPlannerReason = flag(
    verdict(gcRefused.report) === 'refused:gc-refused'
      && gcRefused.report.detail === 'canonical roots are unreadable'
      && gcRefused.report.tookAdmission === true
      && releasedOnce(gcRefused.lease)
      && gcRefused.admission.releases.length === 1,
  );
  const gcSilent = await cycle({ gcReport: { status: 'refused', reason: '' } });
  metrics.gcRefusalWithoutReasonGetsFallback = flag(
    gcSilent.report?.detail === 'gc planner refused without a reason',
  );

  // Every taken lock is released in one finally, including when the GC pass throws.
  const gcCrash = new Error('gc planner crashed');
  const crashed = await cycle({ gc: 'throw', gcError: gcCrash });
  metrics.thrownGcReleasesBothLocks = flag(
    crashed.threw === gcCrash
      && releasedOnce(crashed.lease)
      && crashed.admission.releases.length === 1
      && crashed.counts.verify === 0,
  );

  // A failed compaction is verified before it is reported: the counts are the stronger diagnosis.
  const compactCrash = new Error('disk I/O error');
  const compactFailed = await cycle({ compact: 'throw', compactError: compactCrash });
  metrics.compactionFailureReportsCompactionFailed = flag(
    verdict(compactFailed.report) === 'refused:compaction-failed'
      && compactFailed.report.detail === 'disk I/O error'
      && compactFailed.counts.verify === 1
      && releasedOnce(compactFailed.lease)
      && compactFailed.admission.releases.length === 1,
  );
  const compactFailedDegraded = await cycle({
    compact: 'throw',
    compactError: compactCrash,
    verifyReport: DEGRADED,
  });
  metrics.degradedVerifyOutranksCompactionFailure = flag(
    verdict(compactFailedDegraded.report) === 'refused:verify-degraded'
      && compactFailedDegraded.report.detail
        === 'dangling refs 1 missing overlays 1 orphaned pins 1; compaction failed: disk I/O error',
  );
  // A throwing verification must not replace the compaction failure that led to it.
  const compactFailedVerifyCrash = await cycle({
    compact: 'throw',
    compactError: compactCrash,
    verify: 'throw',
    verifyError: new Error('manifest is unreadable'),
  });
  metrics.throwingVerifyKeepsCompactionFailure = flag(
    verdict(compactFailedVerifyCrash.report) === 'refused:compaction-failed'
      && compactFailedVerifyCrash.report.detail
        === 'disk I/O error; verification threw: manifest is unreadable',
  );

  // A successful compaction still has to verify, and a degraded store refuses the cycle.
  const degraded = await cycle({ verifyReport: DEGRADED });
  metrics.degradedVerifyRefusesCompletedCycle = flag(
    verdict(degraded.report) === 'refused:verify-degraded'
      && degraded.report.detail === 'dangling refs 1 missing overlays 1 orphaned pins 1'
      && releasedOnce(degraded.lease)
      && degraded.admission.releases.length === 1,
  );

  // The common path: GC, no compaction requested, verification, both locks released once.
  const completed = await cycle({ compact: 'absent' });
  metrics.completesWithoutCompaction = flag(
    verdict(completed.report) === 'completed:'
      && completed.report.compaction.status === 'not-requested'
      && completed.report.verification.status === 'healthy'
      && completed.counts.gc === 1
      && completed.counts.verify === 1
      && releasedOnce(completed.lease)
      && completed.admission.releases.length === 1,
  );

  // Compaction is the next destructive boundary, so the fence is renewed against the grant, and
  // the renewal has to happen before the destructive call, not after it.
  const clock = () => new Date(NOW.getTime() + TTL / 2);
  const renewed = await cycle({ compact: 'present', clock });
  metrics.compactionRenewsFenceBeforeRunning = flag(
    verdict(renewed.report) === 'completed:'
      && renewed.lease.renews === 1
      && renewed.lease.renewsAtCompaction === 1,
  );

  // A lost fence is terminal for the pass and must not be turned into an ordinary refusal.
  const lost = new GcLeaseLostError('gc lease maintenance-worker#7 is no longer held');
  const lostCycle = await cycle({ compact: 'throw', compactError: lost });
  metrics.leaseLostDuringCompactionPropagates = flag(
    lostCycle.threw === lost
      && releasedOnce(lostCycle.lease)
      && lostCycle.admission.releases.length === 1,
  );

  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
