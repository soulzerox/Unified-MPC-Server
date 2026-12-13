import {
  createScopedSecretBroker,
  type ScopedSecretBroker,
} from './secret-broker.js';

/**
 * Encrypted-file custody seam (#141, phase 3) beside the OS-keyring seam.
 *
 * The optional encrypted-file provider (age/SOPS-shaped) is consulted
 * only through this injected existence lookup: whether an encrypted
 * file bound by ref actually holds a decryptable entry for the secret
 * ref. Same fail-closed discipline as the keyring seam — blank refs
 * never reach the provider, a throwing/locked/undecryptable provider
 * answers "does not exist" (no exception text propagates toward handle
 * issuance or logs), and only an exact `true` counts as held. Secret
 * *values* never enter this layer; no file format is parsed here.
 *
 * Providers compose keyring-first (the architecture's preference
 * order): `chainSecretExistsProviders` tries each existence function
 * in order, first exact `true` wins, throws fall through to the next.
 *
 * ponytail: real age/SOPS drivers, keyring+encrypted-file selection
 * policy UI, redaction wiring (#137) and sandbox injection (#135) are
 * later #141 phases — add them behind these seams, never as an
 * always-on service.
 */

/** Injected encrypted-file existence check. Must return true only when the file holds a decryptable entry for the ref. */
export type SecretEncryptedFileLookup = (secretRefId: string, encryptedFileRef: string) => boolean;

/** Any injected existence provider, already fail-closed at its own seam. */
export type SecretExistsProvider = (secretRefId: string) => boolean;

export function createSecretExistsFromEncryptedFile(
  lookup: SecretEncryptedFileLookup,
  encryptedFileRef: string,
): SecretExistsProvider {
  if (typeof lookup !== 'function') {
    throw new TypeError('secret encrypted-file lookup must be a function');
  }
  if (typeof encryptedFileRef !== 'string' || encryptedFileRef.trim().length === 0) {
    throw new TypeError('encrypted file ref must be a non-empty string');
  }
  return (secretRefId: string): boolean => {
    if (typeof secretRefId !== 'string' || secretRefId.trim().length === 0) return false;
    try {
      return lookup(secretRefId, encryptedFileRef) === true;
    } catch {
      return false;
    }
  };
}

/**
 * Compose existence providers in preference order. Blank refs answer
 * false without consulting any provider; a throwing provider falls
 * through to the next; only an exact `true` from any provider counts.
 */
export function chainSecretExistsProviders(
  providers: readonly SecretExistsProvider[],
): SecretExistsProvider {
  if (!Array.isArray(providers)) throw new TypeError('secret providers must be an array');
  for (const provider of providers) {
    if (typeof provider !== 'function') throw new TypeError('secret provider must be a function');
  }
  const chain = [...providers];
  return (secretRefId: string): boolean => {
    if (typeof secretRefId !== 'string' || secretRefId.trim().length === 0) return false;
    for (const provider of chain) {
      try {
        if (provider(secretRefId) === true) return true;
      } catch {
        // Fail-closed per provider: a locked/broken provider never
        // blocks the next one, and its error text never propagates.
      }
    }
    return false;
  };
}

/** Compose the scoped broker over an ordered provider chain (keyring first). */
export function createBrokerWithSecretProviders(
  providers: readonly SecretExistsProvider[],
): ScopedSecretBroker {
  return createScopedSecretBroker(chainSecretExistsProviders(providers));
}
