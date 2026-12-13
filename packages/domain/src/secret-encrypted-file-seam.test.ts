import { describe, expect, it, vi } from 'vitest';
import {
  chainSecretExistsProviders,
  createBrokerWithSecretProviders,
  createSecretExistsFromEncryptedFile,
} from './secret-encrypted-file-seam.js';
import { createSecretExistsFromKeyring } from './secret-keyring-seam.js';
import type { SecretScope } from './secret-broker.js';

const scope: SecretScope = {
  principalKind: 'agent',
  principalId: 'agent-1',
  action: 'use_secret',
  resourceRefId: 'secret:git-token',
};

describe('secret encrypted-file seam (#141)', () => {
  it('delegates to the injected encrypted-file lookup with the bound file ref', () => {
    const lookup = vi.fn((refId: string, fileRef: string) => refId === 'secret:git-token' && fileRef === 'age:prod');
    const exists = createSecretExistsFromEncryptedFile(lookup, 'age:prod');
    expect(exists('secret:git-token')).toBe(true);
    expect(exists('secret:other')).toBe(false);
    expect(lookup).toHaveBeenCalledWith('secret:git-token', 'age:prod');
  });

  it('short-circuits blank refs without calling the provider', () => {
    const lookup = vi.fn(() => true);
    const exists = createSecretExistsFromEncryptedFile(lookup, 'age:prod');
    expect(exists('')).toBe(false);
    expect(exists('   ')).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('fails closed on provider throws and non-true results without leaking error text', () => {
    const throwing = createSecretExistsFromEncryptedFile(() => {
      throw new Error('age decrypt failed: secret detail must not leak');
    }, 'age:prod');
    expect(() => throwing('secret:git-token')).not.toThrow();
    expect(throwing('secret:git-token')).toBe(false);
    const truthy = createSecretExistsFromEncryptedFile(() => 1 as unknown as boolean, 'age:prod');
    expect(truthy('secret:git-token')).toBe(false);
  });

  it('refuses non-function lookups and blank file refs at composition time', () => {
    expect(() => createSecretExistsFromEncryptedFile(undefined as never, 'age:prod')).toThrow(TypeError);
    expect(() => createSecretExistsFromEncryptedFile(() => true, '  ')).toThrow(TypeError);
    expect(() => createSecretExistsFromEncryptedFile(() => true, 42 as never)).toThrow(TypeError);
  });

  it('chains providers in order: first exact true wins, throws fall through', () => {
    const keyring = createSecretExistsFromKeyring(() => false);
    const encrypted = createSecretExistsFromEncryptedFile(
      (refId) => refId === 'secret:git-token',
      'age:prod',
    );
    const exists = chainSecretExistsProviders([keyring, encrypted]);
    expect(exists('secret:git-token')).toBe(true);
    expect(exists('secret:missing')).toBe(false);

    const throwingFirst = chainSecretExistsProviders([
      (): boolean => { throw new Error('locked'); },
      (): boolean => true,
    ]);
    expect(throwingFirst('secret:git-token')).toBe(true);
    expect(chainSecretExistsProviders([])('secret:git-token')).toBe(false);
    const spy = vi.fn(() => true);
    expect(chainSecretExistsProviders([spy])('  ')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses malformed provider chains at composition time', () => {
    expect(() => chainSecretExistsProviders('nope' as never)).toThrow(TypeError);
    expect(() => chainSecretExistsProviders([42 as never])).toThrow(TypeError);
    expect(() => chainSecretExistsProviders([undefined as never])).toThrow(TypeError);
  });

  it('composes a broker over keyring-first providers that issues only for held refs', () => {
    const broker = createBrokerWithSecretProviders([
      createSecretExistsFromKeyring(() => false),
      createSecretExistsFromEncryptedFile((refId) => refId === 'secret:git-token', 'age:prod'),
    ]);
    const handle = broker.issueHandle(scope, { nowEpochMs: 1000, ttlMs: 5000 });
    expect(handle.secretRefId).toBe('secret:git-token');
    expect(broker.isUsable(handle, scope, 2000)).toBe(true);
    expect(() => broker.issueHandle(
      { ...scope, resourceRefId: 'secret:missing' },
      { nowEpochMs: 1000 },
    )).toThrow(/unknown secret ref/);
  });
});
