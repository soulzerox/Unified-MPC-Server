import { describe, expect, it } from 'vitest';
import {
  createModelLifecycle,
  shouldUnloadModel,
  transitionModelLifecycle,
  type ModelLifecycle,
} from './model-lifecycle.js';

const cold: ModelLifecycle = createModelLifecycle('embed-model-1');

function warm(): ModelLifecycle {
  return transitionModelLifecycle(
    transitionModelLifecycle(cold, { type: 'load-requested' }),
    { type: 'load-succeeded' },
  );
}

describe('Model lifecycle (#133 phase 1)', () => {
  it('starts cold and walks loading -> warm -> unloading -> cold', () => {
    expect(cold).toMatchObject({ modelId: 'embed-model-1', state: 'cold' });
    const loading = transitionModelLifecycle(cold, { type: 'load-requested' });
    expect(loading.state).toBe('loading');
    const warmModel = transitionModelLifecycle(loading, { type: 'load-succeeded' });
    expect(warmModel.state).toBe('warm');
    const unloading = transitionModelLifecycle(warmModel, { type: 'unload-requested' });
    expect(unloading.state).toBe('unloading');
    expect(transitionModelLifecycle(unloading, { type: 'unload-succeeded' }).state).toBe('cold');
    // Transitions are pure: inputs are never mutated.
    expect(cold.state).toBe('cold');
    expect(warmModel.state).toBe('warm');
  });

  it('returns to cold on load failure and to warm on unload failure', () => {
    const loading = transitionModelLifecycle(cold, { type: 'load-requested' });
    expect(transitionModelLifecycle(loading, { type: 'load-failed' }).state).toBe('cold');
    const unloading = transitionModelLifecycle(warm(), { type: 'unload-requested' });
    expect(transitionModelLifecycle(unloading, { type: 'unload-failed' }).state).toBe('warm');
  });

  it('refuses illegal transitions instead of guessing', () => {
    expect(() => transitionModelLifecycle(cold, { type: 'load-succeeded' })).toThrow();
    expect(() => transitionModelLifecycle(cold, { type: 'unload-requested' })).toThrow();
    expect(() => transitionModelLifecycle(warm(), { type: 'load-requested' })).toThrow();
    expect(() => transitionModelLifecycle(warm(), { type: 'unload-succeeded' })).toThrow();
    expect(() => createModelLifecycle(' ')).toThrow();
  });

  it('unloads only an idle warm model: keepalive expiry or critical pressure, empty queue', () => {
    const model = warm();
    const base = { queuedRequests: 0, idleMs: 0, keepaliveMs: 1000, pressure: 'normal' as const };
    expect(shouldUnloadModel(model, base)).toBe(false);
    expect(shouldUnloadModel(model, { ...base, idleMs: 1000 })).toBe(true);
    expect(shouldUnloadModel(model, { ...base, pressure: 'critical' })).toBe(true);
    expect(shouldUnloadModel(model, { ...base, pressure: 'elevated', idleMs: 9999 })).toBe(true);
    // Elevated alone does not override a fresh keepalive.
    expect(shouldUnloadModel(model, { ...base, pressure: 'elevated' })).toBe(false);
    // A queued request pins the model regardless of pressure/idle.
    expect(shouldUnloadModel(model, { ...base, queuedRequests: 1, idleMs: 99999, pressure: 'critical' })).toBe(false);
    // Non-warm states never unload.
    expect(shouldUnloadModel(cold, { ...base, pressure: 'critical' })).toBe(false);
    expect(shouldUnloadModel(
      transitionModelLifecycle(cold, { type: 'load-requested' }),
      { ...base, pressure: 'critical' },
    )).toBe(false);
  });

  it('rejects malformed unload inputs', () => {
    const model = warm();
    const base = { queuedRequests: 0, idleMs: 0, keepaliveMs: 1000, pressure: 'normal' as const };
    expect(() => shouldUnloadModel(model, { ...base, queuedRequests: -1 })).toThrow();
    expect(() => shouldUnloadModel(model, { ...base, idleMs: -1 })).toThrow();
    expect(() => shouldUnloadModel(model, { ...base, keepaliveMs: 0 })).toThrow();
    expect(() => shouldUnloadModel(model, { ...base, idleMs: Number.NaN })).toThrow();
  });

  it('is independent of worker lifecycle: model state has no worker fields', () => {
    // A query worker may exit while this model stays warm; the contract
    // surface is model id + model state only.
    expect(Object.keys(warm()).sort()).toEqual(['modelId', 'state']);
  });
});
