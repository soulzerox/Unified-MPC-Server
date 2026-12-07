/**
 * Capability eviction (#140, capability-eviction suite).
 *
 * Under memory pressure the supervisor must stop warm-idle recyclable workers, oldest first, and
 * must never stop a worker somebody holds. The two plans are pure, so their policy can be pinned as
 * numbers: a plan that stops a leased worker is a correctness bug, and one that stops nothing under
 * `critical` pressure is a reclamation leak. `pendingEvictionPlan` is the softer half — it only
 * marks leased work at `critical`, because a lease still forbids a kill.
 */

import { CapabilitySupervisor } from '../../packages/capabilities/dist/index.js';

export const name = 'capability-eviction';

const NOW = 1_000_000;

const candidate = (id, state, leaseCount, idleAgoMs, idleTtlMs, recyclable = true) => ({
  id,
  state,
  leaseCount,
  idleSince: NOW - idleAgoMs,
  idleTtlMs,
  recyclable,
});

/**
 * `b` is inside the 5s elevated clamp; `c` is inside the 5s window but past its own 2s manifest TTL,
 * so only `min(idleTtlMs, 5000)` can make it eligible. `i` is leased *and* pinned, which neither plan
 * may select. `j`-`l` carry the states neither plan may touch, because a state filter that admits
 * COLD/STARTING/FAILED would otherwise stay green on an ACTIVE-and-WARM_IDLE-only fixture.
 */
const SNAPSHOT = [
  candidate('a-old-warm', 'WARM_IDLE', 0, 10_000, 60_000),
  candidate('b-youthful-warm', 'WARM_IDLE', 0, 1_000, 60_000),
  candidate('c-short-ttl', 'WARM_IDLE', 0, 3_000, 2_000),
  candidate('d-below-own-ttl', 'WARM_IDLE', 0, 100, 500),
  candidate('e-active', 'ACTIVE', 0, 20_000, 60_000),
  candidate('f-leased-warm', 'WARM_IDLE', 2, 30_000, 60_000),
  candidate('g-pinned-warm', 'WARM_IDLE', 0, 40_000, 60_000, false),
  candidate('h-leased-active', 'ACTIVE', 1, 50_000, 60_000),
  candidate('i-leased-pinned', 'WARM_IDLE', 1, 60_000, 60_000, false),
  candidate('j-cold', 'COLD', 0, 5_000, 60_000),
  candidate('k-starting', 'STARTING', 0, 5_000, 60_000),
  candidate('l-failed-leased', 'FAILED', 1, 70_000, 60_000),
  candidate('m-leased-cold', 'COLD', 1, 80_000, 60_000),
];

const flag = (condition) => (condition ? 1 : 0);

function supervisor(now = NOW) {
  return new CapabilitySupervisor({
    now: () => now,
    lifecycle: {
      snapshot: () => SNAPSHOT,
      health: () => undefined,
      reclaim: async () => ({ ok: true, value: undefined }),
      fail: () => ({ ok: true, value: undefined }),
    },
    resolveWorkerCwd: async () => ({ ok: true, value: '/tmp' }),
  });
}

export async function run() {
  const runtime = supervisor();
  const copy = JSON.stringify(SNAPSHOT);

  const normal = runtime.evictionPlan('normal', SNAPSHOT);
  const elevated = runtime.evictionPlan('elevated', SNAPSHOT);
  const critical = runtime.evictionPlan('critical', SNAPSHOT);
  const pendingElevated = runtime.pendingEvictionPlan('elevated', SNAPSHOT);
  const pendingCritical = runtime.pendingEvictionPlan('critical', SNAPSHOT);

  const criticalSet = new Set(critical);
  const leased = SNAPSHOT.filter((entry) => entry.leaseCount > 0).map((entry) => entry.id);
  const nonRecyclable = SNAPSHOT.filter((entry) => !entry.recyclable).map((entry) => entry.id);

  // The elevated clamp is `min(manifest ttl, 5s)`, so a candidate past its own short TTL is
  // eligible even while it is well inside the 5s window.
  const elevatedExpected = ['a-old-warm', 'c-short-ttl'];

  return {
    metrics: {
      normalEvictsNothing: flag(normal.length === 0),
      elevatedRespectsClamp: flag(elevated.join(',') === elevatedExpected.join(',')),
      elevatedSkipsYoungIdle: flag(!elevated.includes('b-youthful-warm')),
      elevatedSkipsBelowManifestTtl: flag(!elevated.includes('d-below-own-ttl')),
      elevatedUsesShortManifestTtl: flag(elevated.includes('c-short-ttl')),
      evictionOrderedOldestFirst: flag(
        critical.join(',') === 'a-old-warm,c-short-ttl,b-youthful-warm,d-below-own-ttl',
      ),
      criticalEvictsEveryRecyclableWarmIdle: flag(
        criticalSet.size === 4 && [...criticalSet].every((id) => !leased.includes(id)),
      ),
      leasedNeverKilled: flag(leased.every((id) => !criticalSet.has(id))),
      activeNeverKilled: flag(!criticalSet.has('e-active') && !criticalSet.has('h-leased-active')),
      nonRecyclableNeverKilled: flag(nonRecyclable.every((id) => !criticalSet.has(id))),
      coldNeverEvicted: flag(!criticalSet.has('j-cold')),
      startingNeverEvicted: flag(!criticalSet.has('k-starting')),
      failedNeverMarkedPending: flag(!pendingCritical.includes('l-failed-leased')),
      leasedColdNeverMarkedPending: flag(!pendingCritical.includes('m-leased-cold')),
      pendingNeverBelowCritical: flag(pendingElevated.length === 0),
      pendingCriticalMarksLeasedOnly: flag(
        pendingCritical.join(',') === 'h-leased-active,f-leased-warm',
      ),
      pendingExcludesUnleased: flag(pendingCritical.every((id) => leased.includes(id))),
      pendingExcludesPinnedLeased: flag(!pendingCritical.includes('i-leased-pinned')),
      emptySnapshotPlansNothing: flag(
        runtime.evictionPlan('critical', []).length === 0 && runtime.pendingEvictionPlan('critical', []).length === 0,
      ),
      snapshotNotMutated: flag(JSON.stringify(SNAPSHOT) === copy),
      plansAreIdempotent: flag(runtime.evictionPlan('critical', SNAPSHOT).join(',') === critical.join(',')),
      plansIndependentOfPriorCalls: flag(runtime.evictionPlan('elevated', SNAPSHOT).join(',') === elevated.join(',')),
    },
    direction: {
      normalEvictsNothing: 'higher',
      elevatedRespectsClamp: 'higher',
      elevatedSkipsYoungIdle: 'higher',
      elevatedSkipsBelowManifestTtl: 'higher',
      elevatedUsesShortManifestTtl: 'higher',
      evictionOrderedOldestFirst: 'higher',
      criticalEvictsEveryRecyclableWarmIdle: 'higher',
      leasedNeverKilled: 'higher',
      activeNeverKilled: 'higher',
      nonRecyclableNeverKilled: 'higher',
      coldNeverEvicted: 'higher',
      startingNeverEvicted: 'higher',
      failedNeverMarkedPending: 'higher',
      leasedColdNeverMarkedPending: 'higher',
      pendingNeverBelowCritical: 'higher',
      pendingCriticalMarksLeasedOnly: 'higher',
      pendingExcludesUnleased: 'higher',
      pendingExcludesPinnedLeased: 'higher',
      emptySnapshotPlansNothing: 'higher',
      snapshotNotMutated: 'higher',
      plansAreIdempotent: 'higher',
      plansIndependentOfPriorCalls: 'higher',
    },
  };
}
