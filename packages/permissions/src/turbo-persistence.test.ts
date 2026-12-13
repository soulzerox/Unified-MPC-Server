import { describe, expect, it } from 'vitest';
import type { TurboProfile } from './turbo-policy.js';
import {
  parseTurboPersistedRecord,
  serializeTurboProfile,
  TURBO_PERSISTED_RECORD_VERSION,
} from './turbo-persistence.js';

const goalProfile: TurboProfile = {
  scope: 'goal',
  enabledBy: 'user',
  userId: 'user-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
};

const workspaceProfile: TurboProfile = {
  scope: 'workspace',
  enabledBy: 'user',
  userId: 'user-1',
  workspaceId: 'ws-1',
};

describe('Turbo persistence (#162 phase 2)', () => {
  it('round-trips goal and workspace profiles through the canonical record', () => {
    expect(serializeTurboProfile(goalProfile)).toEqual({
      version: TURBO_PERSISTED_RECORD_VERSION,
      scope: 'goal',
      enabledBy: 'user',
      userId: 'user-1',
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      executionGeneration: 3,
    });
    expect(parseTurboPersistedRecord(serializeTurboProfile(goalProfile))).toEqual(goalProfile);
    expect(parseTurboPersistedRecord(serializeTurboProfile(workspaceProfile))).toEqual(workspaceProfile);
    expect(serializeTurboProfile({ ...workspaceProfile, scope: 'off' })).toEqual({
      version: TURBO_PERSISTED_RECORD_VERSION,
      scope: 'off',
      enabledBy: 'user',
      userId: 'user-1',
      workspaceId: 'ws-1',
    });
  });

  it('restores only canonical user-enabled records', () => {
    const record = serializeTurboProfile(goalProfile);
    expect(parseTurboPersistedRecord({ ...record, enabledBy: 'agent' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, enabledBy: 'delegated' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, enabledBy: undefined })).toBeUndefined();
    expect(() => serializeTurboProfile({
      ...goalProfile, enabledBy: 'agent' as TurboProfile['enabledBy'],
    })).toThrow();
  });

  it('refuses version, scope and identity drift', () => {
    const record = serializeTurboProfile(goalProfile);
    expect(parseTurboPersistedRecord({ ...record, version: 2 })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, version: '1' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, scope: 'everything' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, userId: ' ' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, workspaceId: '' })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, goalId: undefined })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, executionGeneration: -1 })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, executionGeneration: 1.5 })).toBeUndefined();
  });

  it('refuses unknown keys and non-record garbage without throwing', () => {
    const record = serializeTurboProfile(goalProfile);
    expect(parseTurboPersistedRecord({ ...record, modelInference: true })).toBeUndefined();
    expect(parseTurboPersistedRecord({ ...record, ttl: 99 })).toBeUndefined();
    for (const garbage of [undefined, null, 42, 'turbo', [], { scope: 'goal' }]) {
      expect(parseTurboPersistedRecord(garbage)).toBeUndefined();
    }
  });

  it('serialize throws on malformed profiles instead of writing them', () => {
    expect(() => serializeTurboProfile({ ...goalProfile, userId: ' ' })).toThrow();
    expect(() => serializeTurboProfile({
      scope: 'goal', enabledBy: 'user', userId: 'user-1', workspaceId: 'ws-1',
    })).toThrow();
    expect(() => serializeTurboProfile({ ...goalProfile, executionGeneration: -2 })).toThrow();
    expect(() => serializeTurboProfile({ ...goalProfile, goalId: ' ' })).toThrow();
  });

  it('copies defensively: mutating a record does not mutate the restored profile', () => {
    const record = serializeTurboProfile(goalProfile);
    const restored = parseTurboPersistedRecord(record) as TurboProfile;
    (record as { userId: string }).userId = 'user-2';
    expect(restored.userId).toBe('user-1');
    expect(parseTurboPersistedRecord(record)?.userId).toBe('user-2');
  });
});
