/**
 * Resource admission decisions (#140, resource-admission suite).
 *
 * Every expensive operation asks this controller for a lease, and the answer is a pure decision
 * over the configured ceilings and the live pressure sample. The dangerous directions are the
 * permissive ones: admitting past a ceiling, forgetting a lease, or trusting a stale sample.
 */

import { ResourceAdmissionController } from '../../packages/workspace/dist/index.js';

export const name = 'resource-admission';

const GIB = 1024 ** 3;
const flag = (condition) => (condition ? 1 : 0);

/** Wide limits, so a fixture only exercises the ceiling it names. */
const WIDE = {
  globalCost: 64,
  workspaceCost: 64,
  sessionCost: 64,
  maxOperations: 32,
  maxHeavyOperations: 8,
  heavyHeadroom: { maxExtraHeavyJobs: 0 },
};

const BASE = { ...WIDE, globalCost: 16, workspaceCost: 8, sessionCost: 8, maxOperations: 4 };

function controller(limits = {}, options = {}) {
  return new ResourceAdmissionController({ ...BASE, ...limits }, options);
}

function request(overrides = {}) {
  return {
    operationId: 'op-1',
    workspaceId: 'ws-a',
    sessionId: 's-1',
    resourceClass: 'context_scan',
    cost: 4,
    ...overrides,
  };
}

function pressure(overrides = {}) {
  return {
    state: 'normal',
    totalMemoryBytes: 16 * GIB,
    availableMemoryBytes: 8 * GIB,
    availableRatio: 0.5,
    processRssBytes: 1 * GIB,
    sampledAtMs: 0,
    ...overrides,
  };
}

const probe = (sample) => ({ sample: () => sample });
const cpu = (loadAverage1m, cpuCount) => ({ sample: () => ({ loadAverage1m, cpuCount, sampledAtMs: 0 }) });

export async function run() {
  const metrics = {};

  // A granted lease is accounted everywhere the snapshot is read.
  {
    const admission = controller();
    const decision = admission.tryAcquire(request({ cost: 4 }));
    const snapshot = decision.snapshot;
    metrics.admitsWithinLimits = flag(
      decision.admitted === true
        && snapshot.activeCost === 4
        && snapshot.activeOperations === 1
        && snapshot.activeCostByClass.context_scan === 4
        && snapshot.activeCostByWorkspace['ws-a'] === 4
        && snapshot.activeCostBySession['s-1'] === 4,
    );
  }

  // The global ceiling is inclusive: exactly 16 weighted cost fits, one more does not. The
  // workspace and session ceilings are widened so only the global rule can refuse.
  {
    const admission = controller({ workspaceCost: 64, sessionCost: 64 });
    const first = admission.tryAcquire(request({ operationId: 'op-a', workspaceId: 'ws-a', sessionId: 's-a', cost: 8 }));
    const second = admission.tryAcquire(request({
      operationId: 'op-b',
      workspaceId: 'ws-b',
      sessionId: 's-b',
      resourceClass: 'dependency_bootstrap',
      cost: 8,
    }));
    const third = admission.tryAcquire(request({ operationId: 'op-c', workspaceId: 'ws-c', sessionId: 's-c', cost: 1 }));
    metrics.admitsExactGlobalCost = flag(
      first.admitted === true && second.admitted === true && second.snapshot.activeCost === 16,
    );
    metrics.refusesGlobalCostOverflow = flag(
      third.admitted === false
        && third.code === 'RESOURCE_PRESSURE'
        && third.reason === 'global_cost_exhausted'
        && third.retryable === true,
    );
  }

  // The reason names the narrowest ceiling that actually blocked the request, so every fixture
  // below makes the narrower AND the wider rule block; only the precedence decides the reason.
  {
    const admission = controller({
      resourceClassCost: { context_scan: 8 },
      workspaceCost: 8,
      sessionCost: 16,
      globalCost: 16,
    });
    admission.tryAcquire(request({ operationId: 'op-1', workspaceId: 'ws-a', sessionId: 's-1', cost: 8 }));
    const sameWorkspace = admission.tryAcquire(request({
      operationId: 'op-2',
      workspaceId: 'ws-a',
      sessionId: 's-2',
      cost: 8,
    }));
    metrics.workspaceCeilingWinsOverClass = flag(sameWorkspace.reason === 'workspace_cost_exhausted');
  }
  {
    const admission = controller({ resourceClassCost: { context_scan: 8 }, workspaceCost: 16, sessionCost: 8 });
    admission.tryAcquire(request({ operationId: 'op-1', workspaceId: 'ws-a', sessionId: 's-1', cost: 8 }));
    const sameSession = admission.tryAcquire(request({
      operationId: 'op-2',
      workspaceId: 'ws-b',
      sessionId: 's-1',
      cost: 8,
    }));
    metrics.sessionCeilingWinsOverClass = flag(sameSession.reason === 'session_cost_exhausted');
  }
  {
    const admission = controller({
      resourceClassCost: { rag_indexing: 8 },
      workspaceCost: 16,
      sessionCost: 16,
      globalCost: 16,
      maxHeavyOperations: 1,
    });
    admission.tryAcquire(request({
      operationId: 'op-1',
      workspaceId: 'ws-a',
      sessionId: 's-1',
      resourceClass: 'rag_indexing',
      cost: 8,
    }));
    const secondIndex = admission.tryAcquire(request({
      operationId: 'op-2',
      workspaceId: 'ws-b',
      sessionId: 's-2',
      resourceClass: 'rag_indexing',
      cost: 8,
    }));
    metrics.classCeilingWinsOverHeavy = flag(secondIndex.reason === 'resource_class_cost_exhausted');
  }

  // Heavy classes share one machine budget even when their global and class costs would fit.
  {
    const admission = controller({ maxHeavyOperations: 1, globalCost: 16, workspaceCost: 16, sessionCost: 16 });
    admission.tryAcquire(request({
      operationId: 'op-index',
      workspaceId: 'ws-a',
      sessionId: 's-1',
      resourceClass: 'rag_indexing',
      cost: 8,
    }));
    const verify = admission.tryAcquire(request({
      operationId: 'op-verify',
      workspaceId: 'ws-b',
      sessionId: 's-2',
      resourceClass: 'verification_heavy',
      cost: 8,
    }));
    metrics.heavyCeilingSharesAcrossClasses = flag(verify.reason === 'heavy_capacity_exhausted');
  }
  {
    const admission = controller({
      maxHeavyOperations: 1,
      globalCost: 64,
      workspaceCost: 64,
      sessionCost: 64,
    });
    admission.tryAcquire(request({
      operationId: 'op-index',
      workspaceId: 'ws-a',
      sessionId: 's-1',
      resourceClass: 'rag_indexing',
      cost: 8,
    }));
    const goal = admission.tryAcquire(request({
      operationId: 'op-goal',
      workspaceId: 'ws-b',
      sessionId: 's-2',
      resourceClass: 'goal_process',
      cost: 8,
    }));
    metrics.heavyCeilingDoesNotBlockLightWork = flag(goal.admitted === true);
  }
  {
    const admission = controller({ maxOperations: 2, resourceClassCost: { context_scan: 16 } });
    admission.tryAcquire(request({ operationId: 'op-1', sessionId: 's-1', cost: 1 }));
    admission.tryAcquire(request({ operationId: 'op-2', sessionId: 's-2', cost: 1 }));
    const third = admission.tryAcquire(request({ operationId: 'op-3', sessionId: 's-3', cost: 1 }));
    metrics.operationLimitCountsLeases = flag(third.reason === 'operation_limit_exhausted');
  }

  // Malformed input is rejected without pressure retry advice, and the rejection counter counts
  // refusals only: a successful grant and the pressure path are both exercised here.
  {
    const admission = controller();
    const granted = admission.tryAcquire(request({ operationId: 'op-ok', cost: 4 }));
    const zeroCost = admission.tryAcquire(request({ cost: 0 }));
    const emptyId = admission.tryAcquire(request({ operationId: '  ' }));
    const snapshot = admission.snapshot();
    metrics.invalidRequestRefused = flag(
      zeroCost.admitted === false
        && zeroCost.code === 'INVALID_INPUT'
        && zeroCost.reason === 'invalid_request'
        && zeroCost.retryable === false
        && emptyId.reason === 'invalid_request',
    );
    const pressured = controller({}, { pressureProbe: probe(pressure({ state: 'critical' })) });
    pressured.tryAcquire(request({ operationId: 'op-p', cost: 1 }));
    metrics.rejectedCountCountsOnlyRefusals = flag(
      granted.admitted === true
        && snapshot.rejected === 2
        && snapshot.activeOperations === 1
        && pressured.snapshot().rejected === 1,
    );
  }

  // One lease per operation id: a second request is invalid, not a second lease.
  {
    const admission = controller();
    admission.tryAcquire(request({ operationId: 'op-1', workspaceId: 'ws-a' }));
    const duplicate = admission.tryAcquire(request({ operationId: 'op-1', workspaceId: 'ws-b', sessionId: 's-2' }));
    metrics.duplicateOperationRefused = flag(
      duplicate.code === 'INVALID_INPUT'
        && duplicate.reason === 'duplicate_operation'
        && duplicate.retryable === false
        && admission.snapshot().activeOperations === 1,
    );
  }

  // Release is fenced on the exact lease, and frees the id for reuse.
  {
    const admission = controller();
    const granted = admission.tryAcquire(request({ operationId: 'op-1', cost: 4 }));
    if (!granted.admitted) throw new Error('grant fixture failed');
    const wrong = admission.release({ ...granted.lease, cost: 5 });
    const kept = admission.snapshot().activeOperations;
    const released = admission.release(granted.lease);
    const reused = admission.tryAcquire(request({ operationId: 'op-1', cost: 4 }));
    metrics.releaseRequiresSameLease = flag(wrong === false && kept === 1);
    metrics.releaseFreesOperationId = flag(
      released === true && admission.snapshot().activeOperations === 1 && reused.admitted === true,
    );
  }

  // Wake-on-release listeners run once each, and a throwing listener cannot fail the release.
  {
    const admission = controller();
    const granted = admission.tryAcquire(request({ operationId: 'op-1' }));
    if (!granted.admitted) throw new Error('grant fixture failed');
    let notified = 0;
    let threw = 0;
    let notifiedAfterThrow = 0;
    const unsubscribe = admission.onRelease(() => { notified += 1; });
    admission.onRelease(() => { threw += 1; throw new Error('wake failed'); });
    admission.onRelease(() => { notifiedAfterThrow += 1; });
    // A thrown wake is caught here so the fixture itself stays deterministic: the metric has to
    // report the throw, not die with it.
    let released;
    try { released = admission.release(granted.lease); } catch { released = 'threw'; }
    unsubscribe();
    const second = admission.tryAcquire(request({ operationId: 'op-2' }));
    if (!second.admitted) throw new Error('second grant failed');
    try { admission.release(second.lease); } catch { /* the throwing listener is still subscribed */ }
    metrics.releaseNotifiesListenersOnce = flag(released === true && notified === 1);
    metrics.throwingListenerCannotFailRelease = flag(
      released === true && threw === 2 && notifiedAfterThrow === 2,
    );
  }

  // Restored debt is idempotent, and a collision fails closed instead of rewriting ownership.
  {
    const admission = controller();
    const lease = request({ operationId: 'op-1', cost: 3 });
    const first = admission.restore(lease);
    const again = admission.restore(lease);
    const collision = admission.restore({ ...lease, cost: 4 });
    const snapshot = admission.snapshot();
    metrics.restoreIsIdempotent = flag(
      first === true && again === true && snapshot.activeOperations === 1 && snapshot.activeCost === 3,
    );
    metrics.restoreCollisionFailsClosed = flag(collision === false && snapshot.activeCost === 3);
  }

  // Pressure lowers the effective global ceiling, and the reason names pressure, not cost.
  {
    const admission = controller({}, { pressureProbe: probe(pressure({ state: 'elevated' })) });
    const snapshot = admission.snapshot();
    const atCeiling = admission.tryAcquire(request({ operationId: 'op-1', cost: 8 }));
    const over = admission.tryAcquire(request({ operationId: 'op-2', workspaceId: 'ws-b', sessionId: 's-2', cost: 1 }));
    metrics.elevatedPressureHalvesGlobalCost = flag(
      snapshot.effectiveGlobalCost === 8
        && snapshot.pressureState === 'elevated'
        && atCeiling.admitted === true
        && over.admitted === false
        && over.reason === 'memory_pressure',
    );
  }
  {
    const admission = controller({}, { pressureProbe: probe(pressure({ state: 'critical' })) });
    const decision = admission.tryAcquire(request({ cost: 1 }));
    metrics.criticalPressureZeroesCapacity = flag(
      admission.snapshot().effectiveGlobalCost === 0
        && decision.admitted === false
        && decision.reason === 'memory_pressure',
    );
  }
  // A failed probe must not take admission down: the static ceilings stay in force.
  {
    const admission = controller({}, { pressureProbe: { sample: () => { throw new Error('probe failed'); } } });
    const decision = admission.tryAcquire(request({ operationId: 'op-1', cost: 8 }));
    const snapshot = admission.snapshot();
    metrics.probeFailureKeepsStaticCeilings = flag(
      decision.admitted === true
        && snapshot.pressureState === 'normal'
        && snapshot.effectiveGlobalCost === 16
        && snapshot.pressure === undefined,
    );
  }

  // Measured headroom can add a heavy slot, but only while memory and CPU both pass.
  const headroom = { maxExtraHeavyJobs: 1, bytesPerExtraHeavyJob: GIB, reserveBytes: GIB, maxLoadPerCore: 0.5 };
  const heavyLimits = { maxHeavyOperations: 1, globalCost: 16, workspaceCost: 16, sessionCost: 16, heavyHeadroom: headroom };
  const twoHeavy = (admission) => {
    const index = admission.tryAcquire(request({
      operationId: 'op-index',
      workspaceId: 'ws-a',
      sessionId: 's-1',
      resourceClass: 'rag_indexing',
      cost: 8,
    }));
    const verify = admission.tryAcquire(request({
      operationId: 'op-verify',
      workspaceId: 'ws-b',
      sessionId: 's-2',
      resourceClass: 'verification_heavy',
      cost: 8,
    }));
    return { index, verify };
  };
  {
    const admission = controller(heavyLimits, {
      pressureProbe: probe(pressure({ availableMemoryBytes: 3 * GIB })),
      cpuProbe: cpu(0.5, 2),
    });
    const { index, verify } = twoHeavy(admission);
    metrics.measuredRoomAddsHeavySlot = flag(
      admission.snapshot().effectiveMaxHeavyOperations === 2 && index.admitted === true && verify.admitted === true,
    );
  }
  {
    const admission = controller(heavyLimits, {
      pressureProbe: probe(pressure({ availableMemoryBytes: 3 * GIB })),
      cpuProbe: cpu(2, 2),
    });
    const { verify } = twoHeavy(admission);
    metrics.cpuSaturationRemovesMeasuredSlot = flag(
      admission.snapshot().effectiveMaxHeavyOperations === 1
        && verify.admitted === false
        && verify.reason === 'heavy_capacity_exhausted',
    );
  }
  {
    const admission = controller(heavyLimits, {
      pressureProbe: probe(pressure({ availableMemoryBytes: GIB })),
      cpuProbe: cpu(0, 2),
    });
    const { verify } = twoHeavy(admission);
    metrics.memoryBelowReserveKeepsBaseCap = flag(
      admission.snapshot().effectiveMaxHeavyOperations === 1
        && verify.admitted === false
        && verify.reason === 'heavy_capacity_exhausted',
    );
  }

  // The snapshot is the operator view: per-class, per-workspace and per-session totals agree.
  {
    const admission = controller({ workspaceCost: 16, sessionCost: 16 });
    admission.tryAcquire(request({ operationId: 'op-1', workspaceId: 'ws-a', sessionId: 's-1', cost: 4 }));
    admission.tryAcquire(request({
      operationId: 'op-2',
      workspaceId: 'ws-b',
      sessionId: 's-2',
      resourceClass: 'lsp_process',
      cost: 8,
    }));
    const snapshot = admission.snapshot();
    metrics.snapshotAggregatesByClassWorkspaceSession = flag(
      snapshot.activeCost === 12
        && snapshot.activeOperations === 2
        && snapshot.activeCostByClass.context_scan === 4
        && snapshot.activeCostByClass.lsp_process === 8
        && snapshot.activeCostByWorkspace['ws-a'] === 4
        && snapshot.activeCostByWorkspace['ws-b'] === 8
        && snapshot.activeCostBySession['s-1'] === 4
        && snapshot.activeCostBySession['s-2'] === 8,
    );
  }

  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
