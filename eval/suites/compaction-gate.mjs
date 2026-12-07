/**
 * Physical compaction gate (#140, compaction-gate suite).
 *
 * Compaction rewrites the database through a temporary copy, so the dangerous answers are the
 * optimistic ones: compacting with a live reader, without the owner fence, or without room for the
 * copy. Every branch is a pure decision over its inputs, so the policy is pinned as numbers.
 */

import { compactionGate } from '../../packages/workspace/dist/index.js';

export const name = 'compaction-gate';

const MIB = 1024 * 1024;
const NOW = new Date('2026-12-07T00:00:00.000Z');
const OWNER = {
  ownerId: 'maintenance',
  generation: 1,
  token: 'token',
  acquiredAt: '2026-12-06T23:00:00.000Z',
  expiresAt: '2026-12-07T01:00:00.000Z',
};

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

function input(overrides = {}) {
  return {
    physical: physical(),
    // Generous by default, so only the headroom fixtures sit on the boundary.
    diskFreeBytes: 1024 * MIB,
    activeReaderCount: 0,
    owner: OWNER,
    now: NOW,
    ...overrides,
  };
}

const verdict = (value) => `${value.status}:${value.reason}`;

export async function run() {
  const metrics = {};

  metrics.enqueuesAtExactHeadroom = flag(
    verdict(compactionGate({ ...input(), diskFreeBytes: 10 * MIB * 2 + 64 * MIB }))
      === 'enqueue:pressure-justified',
  );
  metrics.refusesOneByteBelowHeadroom = flag(
    verdict(compactionGate({ ...input(), diskFreeBytes: 10 * MIB * 2 + 64 * MIB - 1 }))
      === 'refuse:headroom-insufficient',
  );
  // An exact/one-short pair: with free space far above the smaller reserve, dropping either
  // override alone still enqueues, so only the boundary shows the override reached the formula.
  const overrideOptions = {
    physical: physical({ databaseBytes: 1 * MIB }),
    headroomMultiplier: 8,
    headroomMarginBytes: 1 * MIB,
  };
  metrics.honoursHeadroomOverrides = flag(
    verdict(compactionGate({ ...input(), ...overrideOptions, diskFreeBytes: 9 * MIB }))
      === 'enqueue:pressure-justified'
      && verdict(compactionGate({ ...input(), ...overrideOptions, diskFreeBytes: 9 * MIB - 1 }))
        === 'refuse:headroom-insufficient',
  );

  // One rule, two inputs: a missing fence and a retired one are the same refusal.
  metrics.refusesMissingOrReleasedFence = flag(
    verdict(compactionGate(input({ owner: null }))) === 'refuse:no-owner-fence'
      && verdict(compactionGate(input({ owner: { ...OWNER, releasedAt: '2026-12-06T23:30:00.000Z' } })))
        === 'refuse:no-owner-fence',
  );
  metrics.refusesFenceExpiringNow = flag(
    verdict(compactionGate(input({ owner: { ...OWNER, expiresAt: NOW.toISOString() } })))
      === 'refuse:owner-fence-expired',
  );
  metrics.refusesUnparseableExpiry = flag(
    verdict(compactionGate(input({ owner: { ...OWNER, expiresAt: 'not-a-date' } })))
      === 'refuse:owner-fence-expired',
  );
  // Both unmeasurable shapes, because either guard alone would let one of them through.
  metrics.refusesUnmeasurableHeadroom = flag(
    verdict(compactionGate(input({ diskFreeBytes: null }))) === 'refuse:headroom-unknown'
      && verdict(compactionGate(input({ diskFreeBytes: Number.POSITIVE_INFINITY })))
        === 'refuse:headroom-unknown',
  );
  metrics.refusesNegativeDatabaseSize = flag(
    verdict(compactionGate(input({ physical: physical({ databaseBytes: -1 }) })))
      === 'refuse:headroom-unknown',
  );

  metrics.skipsOnReaderPressure = flag(
    verdict(compactionGate(input({ activeReaderCount: 1 }))) === 'skip:reader-pressure',
  );
  metrics.skipsOnBusyCheckpoint = flag(
    verdict(compactionGate(input({ physical: physical({ checkpointBusy: true }) })))
      === 'skip:reader-pressure',
  );
  metrics.skipsBelowThreshold = flag(
    verdict(compactionGate(input({ physical: physical({ compactionRecommended: false }) })))
      === 'skip:below-threshold',
  );

  // The order is the policy: a refusal must win over a skip, and a skip over an enqueue.
  metrics.fenceOutranksHeadroom = flag(
    verdict(compactionGate(input({ owner: null, diskFreeBytes: null }))) === 'refuse:no-owner-fence',
  );
  metrics.headroomOutranksReaderPressure = flag(
    verdict(compactionGate(input({ diskFreeBytes: 0, activeReaderCount: 5 })))
      === 'refuse:headroom-insufficient',
  );
  metrics.readerPressureOutranksThreshold = flag(
    verdict(compactionGate(input({
      activeReaderCount: 1,
      physical: physical({ compactionRecommended: false }),
    }))) === 'skip:reader-pressure',
  );

  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
