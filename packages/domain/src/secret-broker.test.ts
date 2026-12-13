import { describe, expect, it } from 'vitest';
import {
  createScopedSecretBroker,
  type ScopedSecretBroker,
  type SecretScope,
} from './secret-broker.js';

const scope: SecretScope = {
  principalKind: 'agent',
  principalId: 'agent-1',
  action: 'use_secret',
  resourceRefId: 'secret:git-token',
};

const broker = (): ScopedSecretBroker =>
  createScopedSecretBroker((refId) => refId === 'secret:git-token');

describe('Scoped secret broker (#141 phase 1)', () => {
  it('issues an opaque scoped handle carrying no secret value', () => {
    const handle = broker().issueHandle(scope, { nowEpochMs: 1000, ttlMs: 500 });
    expect(handle).toMatchObject({
      secretRefId: 'secret:git-token',
      scope,
      brokerGeneration: 0,
      expiresAtEpochMs: 1500,
    });
    expect(Object.keys(handle).sort()).toEqual(
      ['brokerGeneration', 'expiresAtEpochMs', 'handleId', 'scope', 'secretRefId'],
    );
    expect(handle.handleId).toBeTruthy();
  });

  it('accepts only an exact scope match before expiry', () => {
    const b = broker();
    const handle = b.issueHandle(scope, { nowEpochMs: 1000, ttlMs: 500 });
    expect(b.isUsable(handle, scope, 1499)).toBe(true);
    expect(b.isUsable(handle, scope, 1500)).toBe(false);
    expect(b.isUsable(handle, { ...scope, principalId: 'agent-2' }, 1000)).toBe(false);
    expect(b.isUsable(handle, { ...scope, principalKind: 'delegated_agent' }, 1000)).toBe(false);
    expect(b.isUsable(handle, { ...scope, action: 'read' }, 1000)).toBe(false);
    expect(b.isUsable(handle, { ...scope, resourceRefId: 'secret:other' }, 1000)).toBe(false);
  });

  it('supports non-expiring handles', () => {
    const b = broker();
    const handle = b.issueHandle(scope, { nowEpochMs: 1000 });
    expect(handle.expiresAtEpochMs).toBeUndefined();
    expect(b.isUsable(handle, scope, Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('revocation and rotation invalidate future leases of older handles', () => {
    const b = broker();
    const before = b.issueHandle(scope, { nowEpochMs: 1000 });
    b.revoke('secret:git-token');
    expect(b.isUsable(before, scope, 1000)).toBe(false);
    const afterRevoke = b.issueHandle(scope, { nowEpochMs: 1000 });
    expect(afterRevoke.brokerGeneration).toBe(1);
    expect(b.isUsable(afterRevoke, scope, 1000)).toBe(true);
    b.rotate('secret:git-token');
    expect(b.isUsable(afterRevoke, scope, 1000)).toBe(false);
    expect(b.generationOf('secret:git-token')).toBe(2);
  });

  it('refuses unknown secret refs and malformed scopes', () => {
    const b = broker();
    expect(() => b.issueHandle({ ...scope, resourceRefId: 'secret:missing' }, { nowEpochMs: 1 })).toThrow();
    expect(() => b.issueHandle({ ...scope, principalId: ' ' }, { nowEpochMs: 1 })).toThrow();
    expect(() => b.issueHandle({ ...scope, resourceRefId: '' }, { nowEpochMs: 1 })).toThrow();
    expect(() => b.issueHandle(scope, { nowEpochMs: 1, ttlMs: 0 })).toThrow();
    expect(() => b.issueHandle(scope, { nowEpochMs: Number.NaN })).toThrow();
  });

  it('keeps generations independent per secret ref', () => {
    const b = createScopedSecretBroker(() => true);
    b.revoke('secret:a');
    expect(b.generationOf('secret:a')).toBe(1);
    expect(b.generationOf('secret:b')).toBe(0);
    const handleB = b.issueHandle({ ...scope, resourceRefId: 'secret:b' }, { nowEpochMs: 1 });
    expect(b.isUsable(handleB, { ...scope, resourceRefId: 'secret:b' }, 1)).toBe(true);
  });
});
