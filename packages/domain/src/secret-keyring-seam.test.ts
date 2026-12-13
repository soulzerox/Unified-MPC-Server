import { describe, expect, it, vi } from 'vitest';
import {
  createBrokerWithKeyring,
  createSecretExistsFromKeyring,
} from './secret-keyring-seam.js';
import type { SecretScope } from './secret-broker.js';

const scope: SecretScope = {
  principalKind: 'agent',
  principalId: 'agent-1',
  action: 'use_secret',
  resourceRefId: 'secret:git-token',
};

describe('secret keyring seam (#141)', () => {
  it('delegates existence checks to the injected keyring lookup', () => {
    const exists = createSecretExistsFromKeyring((refId) => refId === 'secret:git-token');
    expect(exists('secret:git-token')).toBe(true);
    expect(exists('secret:other')).toBe(false);
  });

  it('short-circuits blank refs without calling the provider', () => {
    const lookup = vi.fn(() => true);
    const exists = createSecretExistsFromKeyring(lookup);
    expect(exists('')).toBe(false);
    expect(exists('   ')).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('fails closed on provider throws and non-true results', () => {
    const throwing = createSecretExistsFromKeyring(() => {
      throw new Error('keyring locked: secret detail must not leak');
    });
    expect(() => throwing('secret:git-token')).not.toThrow();
    expect(throwing('secret:git-token')).toBe(false);

    const truthy = createSecretExistsFromKeyring(() => 1 as unknown as boolean);
    expect(truthy('secret:git-token')).toBe(false);
    const stringy = createSecretExistsFromKeyring(() => 'yes' as unknown as boolean);
    expect(stringy('secret:git-token')).toBe(false);
  });

  it('refuses a non-function lookup at composition time', () => {
    expect(() => createSecretExistsFromKeyring(undefined as never)).toThrow(TypeError);
    expect(() => createSecretExistsFromKeyring('libsecret' as never)).toThrow(TypeError);
  });

  it('composes a broker that issues only for keyring-held refs', () => {
    const broker = createBrokerWithKeyring((refId) => refId === 'secret:git-token');
    const handle = broker.issueHandle(scope, { nowEpochMs: 1000, ttlMs: 5000 });
    expect(handle.secretRefId).toBe('secret:git-token');
    expect(broker.isUsable(handle, scope, 2000)).toBe(true);
    expect(() => broker.issueHandle(
      { ...scope, resourceRefId: 'secret:missing' },
      { nowEpochMs: 1000 },
    )).toThrow(/unknown secret ref/);
    broker.revoke('secret:git-token');
    expect(broker.isUsable(handle, scope, 2000)).toBe(false);
  });

  it('never lets provider failures surface as issued handles', () => {
    const broker = createBrokerWithKeyring(() => {
      throw new Error('dbus unavailable');
    });
    expect(() => broker.issueHandle(scope, { nowEpochMs: 1000 })).toThrow(/unknown secret ref/);
  });
});
