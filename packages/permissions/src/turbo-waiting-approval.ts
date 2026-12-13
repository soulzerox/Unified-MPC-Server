import type { PolicyDecisionKind } from './policy-engine.js';

/**
 * Turbo waiting-approval branch states (#162 phase 2): given each
 * branch step's already-decided Turbo/`PolicyDecision` and its
 * dependencies, compute which step waits for approval, which work may
 * continue independently, and whether the Goal is partially blocked —
 * per issue §6. Pure predicate over decisions: it persists nothing,
 * freezes no action (that stays #19), and never re-decides policy.
 *
 * State rules, in precedence order:
 * - `blocked`: the step's own decision is `deny`, or any dependency is
 *   blocked (a denied ancestor can never be satisfied).
 * - `waiting_approval`: the step itself requires approval —
 *   `requires_approval`, or `indeterminate` treated conservatively the
 *   same way (fail-closed: indeterminate never runs).
 * - `waiting_dependency`: the step is allowed but an ancestor is
 *   waiting on approval.
 * - `runnable`: allowed and every dependency runnable.
 *
 * Only the asking step is `waiting_approval`; dependents are
 * `waiting_dependency`, so a Goal with unrelated runnable branches is
 * partially blocked, not failed (`partiallyBlocked`).
 *
 * ponytail: #19 frozen-action persistence, branch execution and UI
 * surfacing are later #162 phases — wire them behind this predicate,
 * never fake a persisted approval here.
 */

export type TurboBranchState = 'runnable' | 'waiting_approval' | 'waiting_dependency' | 'blocked';

export interface TurboBranchStep {
  readonly stepId: string;
  readonly decision: PolicyDecisionKind;
  readonly dependsOn?: readonly string[];
}

export interface TurboBranchStateEntry {
  readonly stepId: string;
  readonly state: TurboBranchState;
}

export interface TurboBranchEvaluation {
  readonly states: readonly TurboBranchStateEntry[];
  readonly runnableStepIds: readonly string[];
  readonly waitingApprovalStepIds: readonly string[];
  readonly blockedStepIds: readonly string[];
  readonly partiallyBlocked: boolean;
}

const DECISIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'requires_approval', 'indeterminate']);

export function evaluateTurboBranchStates(steps: readonly TurboBranchStep[]): TurboBranchEvaluation {
  if (!Array.isArray(steps)) throw new TypeError('branch steps must be an array');
  const byId = new Map<string, TurboBranchStep>();
  for (const step of steps) {
    if (step === null || typeof step !== 'object') throw new TypeError('branch step must be an object');
    if (typeof step.stepId !== 'string' || step.stepId.trim().length === 0) {
      throw new TypeError('branch stepId must be a non-empty string');
    }
    if (byId.has(step.stepId)) throw new TypeError(`duplicate branch step id: ${step.stepId}`);
    if (!DECISIONS.has(step.decision)) {
      throw new TypeError(`branch step ${step.stepId} has unknown decision: ${String(step.decision)}`);
    }
    if (step.dependsOn !== undefined) {
      if (!Array.isArray(step.dependsOn)) {
        throw new TypeError(`branch step ${step.stepId} dependsOn must be an array`);
      }
      for (const dep of step.dependsOn) {
        if (typeof dep !== 'string' || dep.trim().length === 0) {
          throw new TypeError(`branch step ${step.stepId} dependsOn entries must be non-empty strings`);
        }
      }
    }
    byId.set(step.stepId, step);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!byId.has(dep)) throw new TypeError(`branch step ${step.stepId} has unknown dependency: ${dep}`);
    }
  }

  const memo = new Map<string, TurboBranchState>();
  const visiting = new Set<string>();
  const stateOf = (stepId: string): TurboBranchState => {
    const done = memo.get(stepId);
    if (done !== undefined) return done;
    if (visiting.has(stepId)) throw new TypeError(`branch dependency cycle detected at ${stepId}`);
    visiting.add(stepId);
    const step = byId.get(stepId) as TurboBranchStep;
    const depStates = (step.dependsOn ?? []).map(stateOf);
    visiting.delete(stepId);
    let state: TurboBranchState;
    if (step.decision === 'deny' || depStates.includes('blocked')) {
      state = 'blocked';
    } else if (step.decision === 'requires_approval' || step.decision === 'indeterminate') {
      state = 'waiting_approval';
    } else if (depStates.includes('waiting_approval') || depStates.includes('waiting_dependency')) {
      state = 'waiting_dependency';
    } else {
      state = 'runnable';
    }
    memo.set(stepId, state);
    return state;
  };

  const states = steps.map((step) => ({ stepId: step.stepId, state: stateOf(step.stepId) }));
  const waitingApprovalStepIds = states.filter((s) => s.state === 'waiting_approval').map((s) => s.stepId);
  return {
    states,
    runnableStepIds: states.filter((s) => s.state === 'runnable').map((s) => s.stepId),
    waitingApprovalStepIds,
    blockedStepIds: states.filter((s) => s.state === 'blocked').map((s) => s.stepId),
    partiallyBlocked: waitingApprovalStepIds.length > 0,
  };
}
