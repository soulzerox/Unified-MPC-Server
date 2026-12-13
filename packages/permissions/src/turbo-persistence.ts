import type { TurboProfile, TurboScope } from './turbo-policy.js';

/**
 * Turbo profile persistence contract (#162, phase 2).
 *
 * The canonical durable record a store may keep and restart may restore:
 * versioned, strictly keyed, and restorable only when `enabledBy` is the
 * explicit human/user control. Anything else — agent/delegated/session
 * inference, unknown keys, version or scope drift, malformed identity or
 * generation — parses to `undefined` (restore nothing, fail conservative),
 * never throwing on garbage input. `serializeTurboProfile` is the only
 * writer and throws on a malformed or non-user profile rather than
 * persisting it. Expiry/revocation is not baked into the record: restored
 * profiles still pass `evaluateTurboExpiry` before use.
 *
 * ponytail: the actual durable store (repository/goal runtime state) and
 * immediate-revoke propagation to running work are the wiring phase — add
 * them behind this record contract, never restore from model inference.
 */

export const TURBO_PERSISTED_RECORD_VERSION = 1;

export interface TurboPersistedRecord {
  readonly version: typeof TURBO_PERSISTED_RECORD_VERSION;
  readonly scope: TurboScope;
  readonly enabledBy: 'user';
  readonly userId: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'version', 'scope', 'enabledBy', 'userId', 'workspaceId', 'goalId', 'executionGeneration',
]);

export function serializeTurboProfile(profile: TurboProfile): TurboPersistedRecord {
  if ((profile as { enabledBy?: unknown }).enabledBy !== 'user') {
    throw new TypeError('only user-enabled Turbo profiles may be persisted');
  }
  validateProfile(profile);
  return {
    version: TURBO_PERSISTED_RECORD_VERSION,
    scope: profile.scope,
    enabledBy: 'user',
    userId: profile.userId,
    workspaceId: profile.workspaceId,
    ...(profile.goalId !== undefined ? { goalId: profile.goalId } : {}),
    ...(profile.executionGeneration !== undefined
      ? { executionGeneration: profile.executionGeneration }
      : {}),
  };
}

/** Restore a profile from a durable record; `undefined` means restore nothing. Never throws. */
export function parseTurboPersistedRecord(raw: unknown): TurboProfile | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) return undefined;
  }
  if (record.version !== TURBO_PERSISTED_RECORD_VERSION) return undefined;
  if (record.enabledBy !== 'user') return undefined;
  if (record.scope !== 'off' && record.scope !== 'goal' && record.scope !== 'workspace') return undefined;
  if (!isNonBlankString(record.userId) || !isNonBlankString(record.workspaceId)) return undefined;
  if (record.goalId !== undefined && !isNonBlankString(record.goalId)) return undefined;
  if (record.scope === 'goal' && record.goalId === undefined) return undefined;
  const generation = record.executionGeneration;
  if (generation !== undefined
    && (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0)) {
    return undefined;
  }
  return {
    scope: record.scope,
    enabledBy: 'user',
    userId: record.userId,
    workspaceId: record.workspaceId,
    ...(typeof record.goalId === 'string' ? { goalId: record.goalId } : {}),
    ...(typeof generation === 'number' ? { executionGeneration: generation } : {}),
  };
}

function validateProfile(profile: TurboProfile): void {
  if (profile.userId.trim().length === 0) throw new TypeError('Turbo profile userId must be non-empty');
  if (profile.workspaceId.trim().length === 0) throw new TypeError('Turbo profile workspaceId must be non-empty');
  if (profile.scope === 'off' || profile.scope === 'goal' || profile.scope === 'workspace') {
    // known scope, fall through to identity checks below
  } else {
    throw new TypeError(`unknown Turbo scope: ${(profile as { scope: string }).scope}`);
  }
  if (profile.scope === 'goal' && (profile.goalId === undefined || profile.goalId.trim().length === 0)) {
    throw new TypeError('goal-scoped Turbo profile requires a goalId');
  }
  if (profile.goalId !== undefined && profile.goalId.trim().length === 0) {
    throw new TypeError('Turbo profile goalId must be non-empty when present');
  }
  const generation = profile.executionGeneration;
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 0)) {
    throw new RangeError('Turbo profile executionGeneration must be a non-negative integer');
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
