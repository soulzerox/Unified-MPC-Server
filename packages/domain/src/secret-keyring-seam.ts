import {
  createScopedSecretBroker,
  type ScopedSecretBroker,
} from './secret-broker.js';

/**
 * OS-keyring custody seam (#141, phase 2).
 *
 * The broker deals only in scoped handles; whether the backing keyring
 * actually holds a ref is an injected lookup at this seam. The adapter
 * here is deliberately fail-closed: blank refs never reach the provider,
 * a throwing/locked/unavailable keyring answers "does not exist" (no
 * exception text — which may embed ref details — propagates toward
 * handle issuance or logs), and only an exact `true` counts as held.
 * Secret *values* never enter this layer: a real libsecret/keyring
 * provider is injected at the application layer and only existence is
 * consulted here.
 *
 * ponytail: real OS-keyring drivers (libsecret/secret-tool), optional
 * age/SOPS encrypted-file providers, redaction wiring (#137) and sandbox
 * injection (#135) are later #141 phases — add them behind this seam.
 */

/** Injected keyring existence check. Must return true only when the keyring holds the ref. */
export type SecretKeyringLookup = (secretRefId: string) => boolean;

export function createSecretExistsFromKeyring(
  lookup: SecretKeyringLookup,
): (secretRefId: string) => boolean {
  if (typeof lookup !== 'function') {
    throw new TypeError('secret keyring lookup must be a function');
  }
  return (secretRefId: string): boolean => {
    if (typeof secretRefId !== 'string' || secretRefId.trim().length === 0) return false;
    try {
      return lookup(secretRefId) === true;
    } catch {
      return false;
    }
  };
}

/** Compose the scoped broker over an injected keyring lookup. */
export function createBrokerWithKeyring(lookup: SecretKeyringLookup): ScopedSecretBroker {
  return createScopedSecretBroker(createSecretExistsFromKeyring(lookup));
}
