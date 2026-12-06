/**
 * Goal resume (#131/#140, goal-resume suite).
 *
 * Lease takeover after a resume rests on one decision: is the previous worker still alive? Getting
 * it wrong in the permissive direction lets two workers mutate one goal; getting it wrong in the
 * other direction abandons a live run. `assessGoalWorkerLiveness` is shared by lease takeover and
 * the runtime control plane, so this suite pins its fail-closed rules: absent or contradictory
 * evidence is `untrusted` and never `inactive`, only a goal-owned running job or a fresh heartbeat
 * keeps a goal live, and a supporting service is not liveness.
 */

import { assessGoalWorkerLiveness } from '../../packages/domain/dist/index.js';

export const name = 'goal-resume';

const NOW = '2026-12-06T19:00:00.000Z';
const at = (secondsAgo) => new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();

const baseGoal = {
  id: 'goal-1',
  goalKey: 'eval-goal',
  workspaceId: 'eval-workspace',
  ownerClientId: 'client-1',
  objective: 'finish the slice',
  plan: { steps: [{ id: 'step-1', title: 'work', status: 'in_progress' }] },
  status: 'active',
  revision: 4,
  currentPhase: 'execute',
  nextAction: 'continue',
  blockers: [],
  activeTaskIds: [],
  trackedTasks: [{ taskId: 'job-1', provider: 'process', role: 'blocking_job', cancelWithGoal: true }],
  leaseOwnerClientId: 'client-1',
  leaseOwnerSessionId: 'session-1',
  leaseTokenHash: `sha256:${'1'.repeat(64)}`,
  leaseDurationSeconds: 600,
  leaseGeneration: 3,
  leaseActivitySeq: 7,
  leaseHeartbeatAt: at(10),
  createdAt: at(3600),
  updatedAt: at(10),
  checkpoints: [],
};

const baseEvidence = {
  trustworthy: true,
  observedAt: NOW,
  leaseGeneration: 3,
  leaseActivitySeq: 7,
  liveFencedCallCount: 0,
  blockingTaskStates: [{ taskId: 'job-1', provider: 'process', state: 'terminal' }],
};

const assess = (overrides = {}) =>
  assessGoalWorkerLiveness({
    goal: { ...baseGoal, ...(overrides.goal ?? {}) },
    evidence: 'evidence' in overrides ? overrides.evidence : { ...baseEvidence, ...(overrides.evidenceOverride ?? {}) },
    now: NOW,
    hasLiveScheduledContinuation: overrides.hasLiveScheduledContinuation ?? true,
    ...(overrides.grace === undefined ? {} : { staleHeartbeatGraceSeconds: overrides.grace }),
  });

const flag = (condition) => (condition ? 1 : 0);

const isState = (assessment, state, reason) =>
  flag(assessment.state === state && (reason === undefined || assessment.reason === reason));

/** The one direction that is never safe: no evidence must not read as "definitely gone". */
const untrustedFixtures = [
  assess({ evidence: undefined }),
  assess({ evidenceOverride: { trustworthy: false } }),
  assess({ evidenceOverride: { leaseGeneration: 2 } }),
  assess({ evidenceOverride: { leaseActivitySeq: 6 } }),
  assess({ evidenceOverride: { observedAt: at(-60) } }),
  assess({
    goal: { trackedTasks: [{ taskId: 'job-1', provider: 'codex', role: 'blocking_job', cancelWithGoal: true }] },
  }),
  assess({ goal: { leaseHeartbeatAt: undefined } }),
  assess({ goal: { leaseHeartbeatAt: at(-60) } }),
];

export async function run() {
  const fallthrough = assess();

  let graceBoundRefused = false;
  try {
    assess({ grace: 601 });
  } catch {
    graceBoundRefused = true;
  }

  return {
    metrics: {
      missingEvidenceIsUntrusted: isState(assess({ evidence: undefined }), 'untrusted', 'missing_evidence'),
      untrustworthyEvidenceIsUntrusted: isState(assess({ evidenceOverride: { trustworthy: false } }), 'untrusted', 'evidence_untrustworthy'),
      generationMismatchIsUntrusted: isState(assess({ evidenceOverride: { leaseGeneration: 2 } }), 'untrusted', 'generation_mismatch'),
      activityMismatchIsUntrusted: isState(assess({ evidenceOverride: { leaseActivitySeq: 6 } }), 'untrusted', 'activity_mismatch'),
      futureObservationIsUntrusted: isState(assess({ evidenceOverride: { observedAt: at(-60) } }), 'untrusted', 'future_observation'),
      fencedCallIsLive: isState(assess({ evidenceOverride: { liveFencedCallCount: 1 } }), 'live', 'fenced_call'),
      runningBlockingTaskIsLive: isState(
        assess({ evidenceOverride: { blockingTaskStates: [{ taskId: 'job-1', provider: 'process', state: 'running' }] } }),
        'live',
        'blocking_task',
      ),
      unknownBlockingTaskIsUntrusted: isState(
        assess({ evidenceOverride: { blockingTaskStates: [] } }),
        'untrusted',
        'blocking_task_unknown',
      ),
      providerMismatchIsNotARunningTask: isState(
        assess({ evidenceOverride: { blockingTaskStates: [{ taskId: 'job-1', provider: 'codex', state: 'running' }] } }),
        'untrusted',
        'blocking_task_unknown',
      ),
      supportingServiceIsNotLiveness: isState(
        assess({
          goal: { trackedTasks: [{ taskId: 'svc-1', provider: 'process', role: 'supporting_service', cancelWithGoal: false }] },
          evidenceOverride: { blockingTaskStates: [{ taskId: 'svc-1', provider: 'process', state: 'running' }] },
          hasLiveScheduledContinuation: false,
        }),
        'inactive',
        'no_live_worker',
      ),
      legacyActiveTaskIdsDecodeAsBlocking: isState(
        assess({
          goal: { trackedTasks: undefined, activeTaskIds: ['job-1'] },
          evidenceOverride: { blockingTaskStates: [{ taskId: 'job-1', provider: 'legacy_auto', state: 'running' }] },
        }),
        'live',
        'blocking_task',
      ),
      legacyActiveTaskStatesAccepted: isState(
        assess({
          goal: { trackedTasks: undefined, activeTaskIds: ['job-1'] },
          evidenceOverride: { blockingTaskStates: undefined, activeTaskStates: [{ taskId: 'job-1', state: 'running' }] },
        }),
        'live',
        'blocking_task',
      ),
      noContinuationIsInactive: isState(assess({ hasLiveScheduledContinuation: false }), 'inactive', 'no_live_worker'),
      insideGraceIsLiveWithRetry: flag(
        fallthrough.state === 'live' &&
          fallthrough.reason === 'heartbeat_grace' &&
          fallthrough.retryAfterSeconds === 50,
      ),
      graceBoundaryIsStale: isState(assess({ goal: { leaseHeartbeatAt: at(60) }, grace: 60 }), 'inactive', 'stale_heartbeat'),
      defaultGraceIsSixty: isState(assess({ goal: { leaseHeartbeatAt: at(120) } }), 'inactive', 'stale_heartbeat'),
      missingHeartbeatIsUntrusted: isState(assess({ goal: { leaseHeartbeatAt: undefined } }), 'untrusted', 'missing_heartbeat'),
      futureHeartbeatIsUntrusted: isState(assess({ goal: { leaseHeartbeatAt: at(-60) } }), 'untrusted', 'future_heartbeat'),
      graceBoundRefused: flag(graceBoundRefused),
      untrustedIsNeverInactive: flag(untrustedFixtures.every((assessment) => assessment.state === 'untrusted')),
    },
    direction: {
      missingEvidenceIsUntrusted: 'higher',
      untrustworthyEvidenceIsUntrusted: 'higher',
      generationMismatchIsUntrusted: 'higher',
      activityMismatchIsUntrusted: 'higher',
      futureObservationIsUntrusted: 'higher',
      fencedCallIsLive: 'higher',
      runningBlockingTaskIsLive: 'higher',
      unknownBlockingTaskIsUntrusted: 'higher',
      providerMismatchIsNotARunningTask: 'higher',
      supportingServiceIsNotLiveness: 'higher',
      legacyActiveTaskIdsDecodeAsBlocking: 'higher',
      legacyActiveTaskStatesAccepted: 'higher',
      noContinuationIsInactive: 'higher',
      insideGraceIsLiveWithRetry: 'higher',
      graceBoundaryIsStale: 'higher',
      defaultGraceIsSixty: 'higher',
      missingHeartbeatIsUntrusted: 'higher',
      futureHeartbeatIsUntrusted: 'higher',
      graceBoundRefused: 'higher',
      untrustedIsNeverInactive: 'higher',
    },
  };
}
