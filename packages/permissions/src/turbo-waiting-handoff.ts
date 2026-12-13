import { createHash } from 'node:crypto';
import {
  evaluateTurboBranchStates,
  type TurboBranchEvaluation,
  type TurboBranchStep,
} from './turbo-waiting-approval.js';

/**
 * Turbo waiting-step handoff record (#162 phase 3, #19 boundary).
 *
 * When a Turbo Goal reaches an action that requires approval, issue
 * §6 step 1 persists the exact frozen action through #19 and marks
 * only that branch waiting. This module is the pure record shape for
 * that handoff: one entry per `waiting_approval` step binding the
 * step, the policy decision that made it wait, and the frozen action's
 * fingerprint as recorded by #19 — plus the exact workspace/goal/
 * execution-generation scope and a canonical fingerprint over the
 * whole record. Dependents (`waiting_dependency`) get no entry: they
 * froze nothing. The builder recomputes branch states from the steps
 * and refuses stale evaluations, missing/duplicate/extra frozen
 * actions, and malformed scope at wiring time; the verifier
 * recomputes the binding and fails closed per drifted field.
 *
 * Honest boundary: this creates no approval request, persists
 * nothing, and grants nothing. #19 owns frozen-action custody,
 * approval lifecycle, expiry and single-use semantics; this record
 * only binds #19 fingerprints to the Turbo branch predicate output.
 *
 * ponytail: #19 store wiring, branch execution resumption and UI
 * surfacing are later phases — add them behind this record contract.
 */

export interface FrozenActionRef {
  readonly stepId: string;
  /** Frozen-action identity from #19, `sha256:<64 hex>`; raw action payloads never enter here. */
  readonly actionFingerprint: string;
}

export interface TurboWaitingScope {
  readonly workspaceId: string;
  readonly goalId: string;
  readonly executionGeneration: number;
}

export interface TurboWaitingHandoffEntry {
  readonly stepId: string;
  readonly decision: 'requires_approval' | 'indeterminate';
  readonly actionFingerprint: string;
}

export interface TurboWaitingHandoff {
  readonly workspaceId: string;
  readonly goalId: string;
  readonly executionGeneration: number;
  /** One entry per waiting step, sorted by stepId. */
  readonly entries: readonly TurboWaitingHandoffEntry[];
  /** Canonical sha256 over scope + entries, `sha256:<64 hex>`. */
  readonly handoffFingerprint: string;
}

export type TurboWaitingHandoffFailureReason =
  | 'malformed-handoff' | 'scope-mismatch' | 'waiting-set-mismatch'
  | 'frozen-action-mismatch' | 'handoff-fingerprint-mismatch';

export type TurboWaitingHandoffResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: TurboWaitingHandoffFailureReason };

const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function buildTurboWaitingHandoff(
  steps: readonly TurboBranchStep[],
  evaluation: TurboBranchEvaluation,
  frozenActions: readonly FrozenActionRef[],
  scope: TurboWaitingScope,
): TurboWaitingHandoff {
  const built = tryBuild(steps, evaluation, frozenActions, scope);
  if (built === undefined) {
    throw new TypeError('turbo waiting handoff inputs do not establish a valid handoff');
  }
  return built;
}

export function verifyTurboWaitingHandoff(
  handoff: TurboWaitingHandoff,
  steps: readonly TurboBranchStep[],
  evaluation: TurboBranchEvaluation,
  frozenActions: readonly FrozenActionRef[],
  scope: TurboWaitingScope,
): TurboWaitingHandoffResult {
  if (!isWellFormedHandoff(handoff)) return { ok: false, reason: 'malformed-handoff' };
  if (!isWellFormedScope(scope)
    || handoff.workspaceId !== scope.workspaceId
    || handoff.goalId !== scope.goalId
    || handoff.executionGeneration !== scope.executionGeneration) {
    return { ok: false, reason: 'scope-mismatch' };
  }
  const expected = tryBuild(steps, evaluation, frozenActions, scope);
  if (expected === undefined) {
    // Inputs cannot establish any valid handoff for this evaluation:
    // attribute by which input family is unusable.
    if (!hasUsableWaitingSet(steps, evaluation)) return { ok: false, reason: 'waiting-set-mismatch' };
    return { ok: false, reason: 'frozen-action-mismatch' };
  }
  const expectedByStep = new Map(expected.entries.map((e) => [e.stepId, e]));
  const actualIds = handoff.entries.map((e) => e.stepId);
  // Distinct + subset + equal length = set equality; without distinctness a
  // duplicated entry could hide an omitted waiting step behind a copied fingerprint.
  if (actualIds.length !== expected.entries.length
    || new Set(actualIds).size !== actualIds.length
    || actualIds.some((id) => !expectedByStep.has(id))) {
    return { ok: false, reason: 'waiting-set-mismatch' };
  }
  for (const entry of handoff.entries) {
    const want = expectedByStep.get(entry.stepId) as TurboWaitingHandoffEntry;
    if (entry.decision !== want.decision || entry.actionFingerprint !== want.actionFingerprint) {
      return { ok: false, reason: 'frozen-action-mismatch' };
    }
  }
  if (handoff.handoffFingerprint !== expected.handoffFingerprint) {
    return { ok: false, reason: 'handoff-fingerprint-mismatch' };
  }
  return { ok: true };
}

function tryBuild(
  steps: readonly TurboBranchStep[],
  evaluation: TurboBranchEvaluation,
  frozenActions: readonly FrozenActionRef[],
  scope: TurboWaitingScope,
): TurboWaitingHandoff | undefined {
  if (!isWellFormedScope(scope)) return undefined;
  const waitingIds = usableWaitingIds(steps, evaluation);
  if (waitingIds === undefined) return undefined;
  if (!Array.isArray(frozenActions)) return undefined;
  const frozenByStep = new Map<string, string>();
  for (const ref of frozenActions) {
    if (ref === null || typeof ref !== 'object'
      || !isNonBlankString(ref.stepId)
      || typeof ref.actionFingerprint !== 'string'
      || !FINGERPRINT_PATTERN.test(ref.actionFingerprint)) {
      return undefined;
    }
    if (frozenByStep.has(ref.stepId)) return undefined;
    frozenByStep.set(ref.stepId, ref.actionFingerprint);
  }
  const waitingSet = new Set(waitingIds);
  for (const stepId of frozenByStep.keys()) {
    if (!waitingSet.has(stepId)) return undefined;
  }
  const decisionByStep = new Map(
    (steps as readonly TurboBranchStep[]).map((s) => [s.stepId, s.decision]),
  );
  const entries: TurboWaitingHandoffEntry[] = [];
  for (const stepId of waitingIds) {
    const fingerprint = frozenByStep.get(stepId);
    if (fingerprint === undefined) return undefined;
    const decision = decisionByStep.get(stepId);
    if (decision !== 'requires_approval' && decision !== 'indeterminate') return undefined;
    entries.push({ stepId, decision, actionFingerprint: fingerprint });
  }
  entries.sort((a, b) => (a.stepId < b.stepId ? -1 : a.stepId > b.stepId ? 1 : 0));
  const canonical = {
    workspaceId: scope.workspaceId,
    goalId: scope.goalId,
    executionGeneration: scope.executionGeneration,
    entries: entries.map((e) => ({
      stepId: e.stepId,
      decision: e.decision,
      actionFingerprint: e.actionFingerprint,
    })),
  };
  return {
    workspaceId: scope.workspaceId,
    goalId: scope.goalId,
    executionGeneration: scope.executionGeneration,
    entries,
    handoffFingerprint: `sha256:${sha256Hex(JSON.stringify(canonical))}`,
  };
}

/** Waiting ids only when steps validate and the presented evaluation matches a fresh recomputation. */
function usableWaitingIds(
  steps: readonly TurboBranchStep[],
  evaluation: TurboBranchEvaluation,
): readonly string[] | undefined {
  if (evaluation === null || typeof evaluation !== 'object'
    || !Array.isArray(evaluation.waitingApprovalStepIds)) {
    return undefined;
  }
  let fresh: TurboBranchEvaluation;
  try {
    fresh = evaluateTurboBranchStates(steps);
  } catch {
    return undefined;
  }
  const presented = evaluation.waitingApprovalStepIds;
  if (presented.length !== fresh.waitingApprovalStepIds.length
    || presented.some((id) => typeof id !== 'string')) {
    return undefined;
  }
  const freshSet = new Set(fresh.waitingApprovalStepIds);
  if (new Set(presented).size !== presented.length || presented.some((id) => !freshSet.has(id))) {
    return undefined;
  }
  return fresh.waitingApprovalStepIds;
}

function hasUsableWaitingSet(
  steps: readonly TurboBranchStep[],
  evaluation: TurboBranchEvaluation,
): boolean {
  return usableWaitingIds(steps, evaluation) !== undefined;
}

function isWellFormedScope(scope: unknown): scope is TurboWaitingScope {
  if (scope === null || typeof scope !== 'object') return false;
  const candidate = scope as TurboWaitingScope;
  return isNonBlankString(candidate.workspaceId)
    && isNonBlankString(candidate.goalId)
    && Number.isSafeInteger(candidate.executionGeneration)
    && candidate.executionGeneration >= 0;
}

function isWellFormedHandoff(handoff: unknown): handoff is TurboWaitingHandoff {
  if (handoff === null || typeof handoff !== 'object') return false;
  const candidate = handoff as TurboWaitingHandoff;
  if (!isNonBlankString(candidate.workspaceId) || !isNonBlankString(candidate.goalId)) return false;
  if (!Number.isSafeInteger(candidate.executionGeneration) || candidate.executionGeneration < 0) return false;
  if (typeof candidate.handoffFingerprint !== 'string'
    || !FINGERPRINT_PATTERN.test(candidate.handoffFingerprint)) {
    return false;
  }
  if (!Array.isArray(candidate.entries)) return false;
  for (const entry of candidate.entries) {
    if (entry === null || typeof entry !== 'object'
      || !isNonBlankString(entry.stepId)
      || (entry.decision !== 'requires_approval' && entry.decision !== 'indeterminate')
      || typeof entry.actionFingerprint !== 'string'
      || !FINGERPRINT_PATTERN.test(entry.actionFingerprint)) {
      return false;
    }
  }
  return true;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
