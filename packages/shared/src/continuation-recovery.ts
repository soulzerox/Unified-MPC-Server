/**
 * Continuation recovery diagnosis (#174).
 *
 * A resumed continuation can wake with durable Unified state intact while the host no longer
 * exposes the Unified tool surface. Two very different causes produce that symptom, and they need
 * different actions, so the diagnosis is a pure function of the evidence a caller actually holds
 * instead of a fixed string: a Unified transport that is down is not the host's fault, and a host
 * that never confirmed the projection has not shown the surface is serving.
 *
 * Nothing here completes or repeats durable work. `goalCompletionAllowed` and
 * `duplicateWorkAllowed` are `false` for every input, because a resume can only re-attach to the
 * task that already owns the work.
 */

export type ContinuationTransport = 'healthy' | 'down' | 'unknown';
export type HostProjectionEvidence = 'confirmed' | 'unconfirmed';

export type ContinuationDiagnosis =
  | 'ready'
  | 'unverified'
  | 'transport_unavailable'
  | 'host_projection_unverified';

export type ContinuationAction = 'none' | 'retry_transport' | 'reconnect_host_session';

export interface ContinuationEvidence {
  /** Whether the Unified bridge/transport itself is reachable. */
  readonly transport: ContinuationTransport;
  /** Whether the host has proved it is presenting the Unified tool surface. */
  readonly hostProjection: HostProjectionEvidence;
}

export interface ContinuationRecovery {
  readonly diagnosis: ContinuationDiagnosis;
  readonly action: ContinuationAction;
  readonly retryable: boolean;
  readonly goalCompletionAllowed: false;
  readonly duplicateWorkAllowed: false;
}

function recovery(diagnosis: ContinuationDiagnosis, action: ContinuationAction, retryable: boolean): ContinuationRecovery {
  return { diagnosis, action, retryable, goalCompletionAllowed: false, duplicateWorkAllowed: false };
}

export function diagnoseContinuation(evidence: ContinuationEvidence): ContinuationRecovery {
  // A down transport outranks every host signal: telling the host to reconnect cannot fix a
  // Unified-side outage, and the resume must not blame the client for it.
  if (evidence.transport === 'down') return recovery('transport_unavailable', 'retry_transport', true);
  if (evidence.transport !== 'healthy') return recovery('unverified', 'reconnect_host_session', true);
  if (evidence.hostProjection === 'confirmed') return recovery('ready', 'none', false);
  return recovery('host_projection_unverified', 'reconnect_host_session', true);
}
