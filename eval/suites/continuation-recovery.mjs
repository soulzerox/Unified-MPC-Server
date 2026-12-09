/**
 * Continuation recovery diagnosis (#174, deterministic half).
 *
 * `continuation-recovery.ts` decides why a resumed continuation may not reach the Unified tool
 * surface yet, and what to do about it. The decision is a precedence rule, so it is pinned cell by
 * cell: a down transport must stay ours instead of asking the host to reconnect, and no amount of
 * healthy transport may produce `ready` without host projection proof.
 *
 * Every metric is an invariant: a wrong rule turns a `1` into a `0`.
 */

import { diagnoseContinuation } from '../../packages/shared/dist/index.js';

export const name = 'continuation-recovery';

const transports = ['healthy', 'down', 'unknown'];
const projections = ['confirmed', 'unconfirmed'];

const evidence = transports.flatMap((transport) => projections.map((hostProjection) => ({ transport, hostProjection })));
const results = evidence.map((input) => ({ input, recovery: diagnoseContinuation(input) }));

const every = (predicate) => Number(results.every(({ input, recovery }) => predicate(recovery, input)));

export function run() {
  const cell = (transport, hostProjection) => results.find(({ input }) => input.transport === transport && input.hostProjection === hostProjection).recovery;

  const metrics = {
    transportDownConfirmedRetriesTransport: Number(cell('down', 'confirmed').diagnosis === 'transport_unavailable' && cell('down', 'confirmed').action === 'retry_transport'),
    transportDownUnconfirmedRetriesTransport: Number(cell('down', 'unconfirmed').diagnosis === 'transport_unavailable' && cell('down', 'unconfirmed').action === 'retry_transport'),
    transportUnknownConfirmedIsUnverified: Number(cell('unknown', 'confirmed').diagnosis === 'unverified'),
    transportUnknownUnconfirmedIsUnverified: Number(cell('unknown', 'unconfirmed').diagnosis === 'unverified'),
    unknownTransportReconnectsHost: Number(cell('unknown', 'confirmed').action === 'reconnect_host_session' && cell('unknown', 'unconfirmed').action === 'reconnect_host_session' && cell('unknown', 'confirmed').retryable === true && cell('unknown', 'unconfirmed').retryable === true),
    healthyConfirmedIsReady: Number(cell('healthy', 'confirmed').diagnosis === 'ready'),
    healthyUnconfirmedIsHostProjection: Number(cell('healthy', 'unconfirmed').diagnosis === 'host_projection_unverified'),
    readyIsNotRetryable: Number(cell('healthy', 'confirmed').retryable === false && cell('healthy', 'confirmed').action === 'none'),
    unresolvedIsRetryable: Number(results.filter(({ recovery }) => recovery.diagnosis !== 'ready').every(({ recovery }) => recovery.retryable === true)),
    hostProjectionReconnectsHost: Number(cell('healthy', 'unconfirmed').action === 'reconnect_host_session'),
    transportUnavailableIsRetryable: Number(cell('down', 'confirmed').retryable === true && cell('down', 'unconfirmed').retryable === true),
    downNeverBlamesHost: Number(results.filter(({ input }) => input.transport === 'down').every(({ recovery }) => recovery.action !== 'reconnect_host_session')),
    readyNeedsBothAxes: Number(cell('healthy', 'unconfirmed').diagnosis !== 'ready' && cell('unknown', 'confirmed').diagnosis !== 'ready'),
    noResumeCompletesGoal: every((recovery) => recovery.goalCompletionAllowed === false),
    noResumeDuplicatesWork: every((recovery) => recovery.duplicateWorkAllowed === false),
  };

  const direction = Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher']));
  return { metrics, direction };
}
