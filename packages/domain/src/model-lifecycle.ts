/**
 * Independent model lifecycle contract (#133, phase 1).
 *
 * Embedding/model servers are far more expensive to reload than a worker,
 * so model residency is governed separately from worker lifecycle: a query
 * worker may exit while its model stays warm, and pressure may unload the
 * model only when its request queue is empty. This pure state machine
 * (`cold -> loading -> warm -> unloading -> cold`, load failure back to
 * cold, unload failure back to warm) is the contract both sides share —
 * it carries model id + state only, no worker fields.
 *
 * ponytail: measured load/unload cost and resident-memory telemetry, and
 * wiring into the capability supervisor's pressure driver, are later #133
 * phases — add them behind this transition contract.
 */

export type ModelLifecycleState = 'cold' | 'loading' | 'warm' | 'unloading';

export interface ModelLifecycle {
  readonly modelId: string;
  readonly state: ModelLifecycleState;
}

export type ModelLifecycleEvent =
  | 'load-requested' | 'load-succeeded' | 'load-failed'
  | 'unload-requested' | 'unload-succeeded' | 'unload-failed';

export type ModelPressureTier = 'normal' | 'elevated' | 'critical';

export interface ModelUnloadCheck {
  readonly queuedRequests: number;
  readonly idleMs: number;
  readonly keepaliveMs: number;
  readonly pressure: ModelPressureTier;
}

export function createModelLifecycle(modelId: string): ModelLifecycle {
  if (modelId.trim().length === 0) throw new TypeError('modelId must be non-empty');
  return { modelId, state: 'cold' };
}

const TRANSITIONS: Readonly<Record<ModelLifecycleState, Readonly<Partial<Record<ModelLifecycleEvent, ModelLifecycleState>>>>> = {
  cold: { 'load-requested': 'loading' },
  loading: { 'load-succeeded': 'warm', 'load-failed': 'cold' },
  warm: { 'unload-requested': 'unloading' },
  unloading: { 'unload-succeeded': 'cold', 'unload-failed': 'warm' },
};

/** Pure transition: returns a new record; illegal event/state pairs throw. */
export function transitionModelLifecycle(model: ModelLifecycle, event: { type: ModelLifecycleEvent }): ModelLifecycle {
  const next = TRANSITIONS[model.state][event.type];
  if (next === undefined) {
    throw new TypeError(`illegal model lifecycle transition: ${model.state} + ${event.type}`);
  }
  return { modelId: model.modelId, state: next };
}

/**
 * Unload only a warm model with an empty queue, and only when its keepalive
 * has expired or pressure is critical. Elevated pressure alone never
 * overrides a fresh keepalive; any queued request pins the model.
 */
export function shouldUnloadModel(model: ModelLifecycle, check: ModelUnloadCheck): boolean {
  if (!Number.isInteger(check.queuedRequests) || check.queuedRequests < 0) {
    throw new RangeError('queuedRequests must be a non-negative integer');
  }
  if (!Number.isFinite(check.idleMs) || check.idleMs < 0) {
    throw new RangeError('idleMs must be finite and >= 0');
  }
  if (!Number.isFinite(check.keepaliveMs) || check.keepaliveMs <= 0) {
    throw new RangeError('keepaliveMs must be finite and > 0');
  }
  if (model.state !== 'warm') return false;
  if (check.queuedRequests > 0) return false;
  return check.pressure === 'critical' || check.idleMs >= check.keepaliveMs;
}
