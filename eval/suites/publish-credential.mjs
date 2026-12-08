/**
 * Publish credential shape contract (#140 publish-credential suite).
 *
 * `publish-credential.ts` is the last gate before a lease reaches the ledger or the SecretStore:
 * every predicate here answers "may this value be stored, compared or handed to a Git child", and a
 * wrong `true` is a credential installed for the wrong host. Each predicate is therefore pinned on
 * both sides of every boundary it claims — the accepted shape and the neighbouring refusal — and
 * the host/binding checks are pinned to concrete values rather than to `truthy`.
 */

import { createHash } from 'node:crypto';

import {
  PUBLISH_CREDENTIAL_HELPER_NAME,
  fingerprintPublishCredentialHosts,
  isPublishCredentialAuthorization,
  isPublishCredentialAuthorizationToken,
  isPublishCredentialHost,
  isPublishCredentialHostFingerprint,
  isPublishCredentialLeaseId,
  isPublishCredentialSecret,
  isPublishCredentialTimestamp,
  isPublishCredentialUsername,
  isValidPublishCredentialLease,
  normalizePublishCredentialPushHost,
} from '../../packages/domain/dist/index.js';

export const name = 'publish-credential';

const lease = {
  leaseId: 'lease-1_A.b',
  workspaceId: 'workspace-1',
  remote: 'origin',
  hosts: ['example.com', 'example.com:8443'],
  username: 'git',
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_000_600_000,
};
const withField = (field, value) => ({ ...lease, [field]: value });
const digest = (hosts) =>
  `sha256:${createHash('sha256').update([...new Set(hosts)].sort().join('\n')).digest('hex')}`;

export async function run() {
  const fingerprints = {
    ordered: fingerprintPublishCredentialHosts(['a.example', 'b.example']),
    reversed: fingerprintPublishCredentialHosts(['b.example', 'a.example', 'a.example']),
    other: fingerprintPublishCredentialHosts(['c.example']),
  };

  const hosts = {
    longestHostFits: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`,
    tooLongHost: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`,
  };

  return {
    metrics: {
      // ---- lease id: charset and the key-length bound ------------------------------------------
      // The id becomes part of a SecretStore key, so exactly 120 characters still fit and 121 do
      // not; a `/` or a space would change the key shape rather than extend it.
      acceptsLeaseIdCharset:
        isPublishCredentialLeaseId('lease-1_A.b') && isPublishCredentialLeaseId('a'.repeat(120)) ? 1 : 0,
      refusesLeaseIdLength:
        !isPublishCredentialLeaseId('a'.repeat(121)) && !isPublishCredentialLeaseId('') ? 1 : 0,
      refusesLeaseIdSeparators:
        !isPublishCredentialLeaseId('a/b')
          && !isPublishCredentialLeaseId('a b')
          && !isPublishCredentialLeaseId('lease:x')
          && !isPublishCredentialLeaseId('léase')
          ? 1
          : 0,
      refusesLeaseIdNonString:
        !isPublishCredentialLeaseId(1) && !isPublishCredentialLeaseId(null) && !isPublishCredentialLeaseId({}) ? 1 : 0,

      // ---- host: one lowercase DNS name, optional non-default port ------------------------------
      acceptsHosts:
        isPublishCredentialHost('example.com')
          && isPublishCredentialHost('localhost')
          && isPublishCredentialHost('a-b.example.com:8443')
          && isPublishCredentialHost(hosts.longestHostFits)
          ? 1
          : 0,
      // Uppercase and bracketed IPv6 are refused so two spellings cannot compare unequal for the
      // same target. Uppercase is gated twice — whole-string lowercase and the ASCII-lowercase label
      // pattern — so mutating either gate alone is unobservable; this asserts the answer, not the
      // gate that produced it.
      refusesAmbiguousHost:
        !isPublishCredentialHost('Example.com')
          && !isPublishCredentialHost('[::1]')
          && !isPublishCredentialHost('a:b:c')
          && !isPublishCredentialHost('example.com:')
          ? 1
          : 0,
      // An empty or hyphen-edged label is a different host than the one it resembles, and a label
      // is capped at 63 characters — the accepted fixture's longest label is exactly 63.
      refusesMalformedLabels:
        !isPublishCredentialHost('.example.com')
          && !isPublishCredentialHost('example.com.')
          && !isPublishCredentialHost('a..b')
          && !isPublishCredentialHost('-a.com')
          && !isPublishCredentialHost('a-.com')
          && !isPublishCredentialHost(`${'a'.repeat(64)}.com`)
          ? 1
          : 0,
      // The port bound is inclusive at 65535 and a leading zero is not a port spelling.
      refusesPortOutsideRange:
        !isPublishCredentialHost('example.com:0')
          && !isPublishCredentialHost('example.com:65536')
          && !isPublishCredentialHost('example.com:01')
          && isPublishCredentialHost('example.com:65535')
          ? 1
          : 0,
      refusesOversizeHost: !isPublishCredentialHost(hosts.tooLongHost) && !isPublishCredentialHost('') ? 1 : 0,

      // ---- username: bounded printable operator string -----------------------------------------
      acceptsUsername:
        isPublishCredentialUsername('git')
          && isPublishCredentialUsername('a b')
          && isPublishCredentialUsername('ü')
          && isPublishCredentialUsername('a'.repeat(256))
          ? 1
          : 0,
      // Control characters would corrupt the helper's line-oriented output.
      refusesUsernameControlChars:
        !isPublishCredentialUsername('a\u0000b')
          && !isPublishCredentialUsername('a\u001fb')
          && !isPublishCredentialUsername('a\u007fb')
          && !isPublishCredentialUsername('a\tb')
          ? 1
          : 0,
      refusesUsernameLength:
        !isPublishCredentialUsername('') && !isPublishCredentialUsername('a'.repeat(257)) && !isPublishCredentialUsername(1)
          ? 1
          : 0,

      // ---- secret: single line, non-blank, bounded ---------------------------------------------
      acceptsSecret:
        isPublishCredentialSecret('token') && isPublishCredentialSecret('a'.repeat(8_192)) && isPublishCredentialSecret(' x ') ? 1 : 0,
      refusesBlankSecret:
        !isPublishCredentialSecret('') && !isPublishCredentialSecret('   ') && !isPublishCredentialSecret('\t\t') ? 1 : 0,
      // The helper writes one line, so an embedded newline would split the secret.
      refusesMultilineSecret:
        !isPublishCredentialSecret('a\nb') && !isPublishCredentialSecret('a\rb') ? 1 : 0,
      refusesOversizeSecret: !isPublishCredentialSecret('a'.repeat(8_193)) && !isPublishCredentialSecret(1) ? 1 : 0,

      // ---- timestamp --------------------------------------------------------------------------
      acceptsTimestamps:
        isPublishCredentialTimestamp(0)
          && isPublishCredentialTimestamp(1_700_000_000_000)
          && isPublishCredentialTimestamp(Number.MAX_SAFE_INTEGER)
          ? 1
          : 0,
      refusesUnsafeTimestamps:
        !isPublishCredentialTimestamp(-1)
          && !isPublishCredentialTimestamp(1.5)
          && !isPublishCredentialTimestamp(Number.NaN)
          && !isPublishCredentialTimestamp(Number.POSITIVE_INFINITY)
          && !isPublishCredentialTimestamp(Number.MAX_SAFE_INTEGER + 1)
          && !isPublishCredentialTimestamp('1')
          ? 1
          : 0,

      // ---- lease: the whole shape --------------------------------------------------------------
      acceptsLease: isValidPublishCredentialLease(lease) ? 1 : 0,
      // Each field is corrupted on its own, so a validator that ignores one of them is caught even
      // if every other field would still pass.
      refusesLeasePerField:
        !isValidPublishCredentialLease(withField('leaseId', 'bad id'))
          && !isValidPublishCredentialLease(withField('workspaceId', ''))
          && !isValidPublishCredentialLease(withField('workspaceId', 'w'.repeat(129)))
          && !isValidPublishCredentialLease(withField('remote', 'https://example.com/r.git'))
          && !isValidPublishCredentialLease(withField('hosts', []))
          && !isValidPublishCredentialLease(withField('hosts', ['example.com', 'example.com']))
          && !isValidPublishCredentialLease(withField('hosts', ['Example.com']))
          && !isValidPublishCredentialLease(withField('hosts', 'example.com'))
          // One valid host beside one invalid host, in both orders: a validator that checks only
          // the first or only the last entry accepts a lease that carries an unvalidated target.
          && !isValidPublishCredentialLease(withField('hosts', ['example.com', 'bad_host']))
          && !isValidPublishCredentialLease(withField('hosts', ['bad_host', 'example.com']))
          && !isValidPublishCredentialLease(withField('username', 'a\tb'))
          && !isValidPublishCredentialLease(withField('createdAt', -1))
          // A fractional expiry is ordered after creation, so only the timestamp rule refuses it.
          && !isValidPublishCredentialLease(withField('expiresAt', lease.createdAt + 0.5))
          ? 1
          : 0,
      // A lease that expires exactly when it was created grants no usable window; one millisecond
      // more does, so the comparison is strict in the right direction.
      requiresExpiryAfterCreation:
        !isValidPublishCredentialLease(withField('expiresAt', lease.createdAt))
          && isValidPublishCredentialLease(withField('expiresAt', lease.createdAt + 1))
          ? 1
          : 0,

      // ---- authorization: mode-specific tokens -------------------------------------------------
      acceptsDiagnosticAuthorization: isPublishCredentialAuthorization({ kind: 'diagnostic', lease }) ? 1 : 0,
      acceptsReceiptAuthorizations:
        isPublishCredentialAuthorization({ kind: 'publish', lease, approvalId: 'approval-1', spendNonce: 'nonce-1' })
          && isPublishCredentialAuthorization({ kind: 'verify', lease, approvalId: 'approval-2', spendNonce: 'nonce-2' })
          ? 1
          : 0,
      // A `publish`/`verify` authorization without the receipt and nonce could install a helper for
      // a spawn that no receipt authorised.
      refusesMissingReceiptToken:
        !isPublishCredentialAuthorization({ kind: 'publish', lease, spendNonce: 'nonce-1' })
          && !isPublishCredentialAuthorization({ kind: 'verify', lease, approvalId: 'approval-1' })
          && !isPublishCredentialAuthorization({ kind: 'publish', lease, approvalId: 'a/b', spendNonce: 'nonce-1' })
          && !isPublishCredentialAuthorization({ kind: 'verify', lease, approvalId: 'approval-1', spendNonce: '' })
          ? 1
          : 0,
      refusesUnknownAuthorizationKind:
        !isPublishCredentialAuthorization({ kind: 'other', lease })
          && !isPublishCredentialAuthorization({ lease })
          && !isPublishCredentialAuthorization(null)
          && !isPublishCredentialAuthorization({ kind: 'diagnostic', lease: withField('leaseId', 'bad id') })
          ? 1
          : 0,
      // The token bound is 128: the last fitting length is accepted and one more is not.
      pinsAuthorizationTokenLength:
        isPublishCredentialAuthorizationToken('a'.repeat(128))
          && !isPublishCredentialAuthorizationToken('a'.repeat(129))
          && !isPublishCredentialAuthorizationToken('a b')
          && !isPublishCredentialAuthorizationToken(1)
          ? 1
          : 0,

      // ---- normalizing a resolved push URL -----------------------------------------------------
      // `:443` is the default, so it is dropped; another port is part of the target identity.
      normalizesPushHost:
        normalizePublishCredentialPushHost('https://example.com:443/r.git') === 'example.com'
          && normalizePublishCredentialPushHost('https://Example.COM/r.git') === 'example.com'
          && normalizePublishCredentialPushHost('https://example.com:8443/r.git') === 'example.com:8443'
          ? 1
          : 0,
      // Userinfo and path never reach the comparison, so a URL carrying a token cannot make two
      // hosts look equal — or unequal.
      ignoresUserinfoAndPath:
        normalizePublishCredentialPushHost('https://user:tok@example.com/r.git') === 'example.com'
          && normalizePublishCredentialPushHost('https://example.com/a/b?c=d#e') === 'example.com'
          ? 1
          : 0,
      refusesNonHttpsTargets:
        normalizePublishCredentialPushHost('http://example.com') === null
          && normalizePublishCredentialPushHost('ssh://example.com') === null
          && normalizePublishCredentialPushHost('git@example.com:x/y.git') === null
          ? 1
          : 0,
      // A URL whose host is not a credential target answers null rather than a near miss.
      refusesAmbiguousTargets:
        normalizePublishCredentialPushHost('https://[::1]/r.git') === null
          && normalizePublishCredentialPushHost('https://example.com./r.git') === null
          && normalizePublishCredentialPushHost('not a url') === null
          && normalizePublishCredentialPushHost('') === null
          && normalizePublishCredentialPushHost(`https://example.com/${'a'.repeat(4_096)}`) === null
          && normalizePublishCredentialPushHost(42) === null
          ? 1
          : 0,

      // ---- host binding fingerprint ------------------------------------------------------------
      // The digest is computed here independently: sorted, deduplicated hosts joined by newline.
      // Matching it pins the exact binding rather than "a sha256-looking string".
      matchesIndependentDigest:
        fingerprints.ordered === digest(['a.example', 'b.example'])
          && fingerprints.ordered === `sha256:${createHash('sha256').update('a.example\nb.example').digest('hex')}`
          ? 1
          : 0,
      // Argument order and a duplicate host cannot change the binding.
      ignoresOrderAndDuplicates: fingerprints.ordered === fingerprints.reversed ? 1 : 0,
      // A different host set must produce a different binding.
      changesWithHostSet: fingerprints.ordered !== fingerprints.other ? 1 : 0,
      refusesFingerprintInputs:
        fingerprintPublishCredentialHosts([]) === null
          && fingerprintPublishCredentialHosts('a.example') === null
          && fingerprintPublishCredentialHosts(['UPPER.example']) === null
          && fingerprintPublishCredentialHosts(['a.example', 'a.example:0']) === null
          ? 1
          : 0,
      // A stored fingerprint is the exact `sha256:` form, lowercase hex, never a URL or bare host.
      validatesHostFingerprint:
        isPublishCredentialHostFingerprint(`sha256:${'a'.repeat(64)}`)
          && !isPublishCredentialHostFingerprint(`sha256:${'A'.repeat(64)}`)
          && !isPublishCredentialHostFingerprint(`sha256:${'a'.repeat(63)}`)
          && !isPublishCredentialHostFingerprint(`sha256:${'a'.repeat(65)}`)
          && !isPublishCredentialHostFingerprint(`sha1:${'a'.repeat(40)}`)
          && !isPublishCredentialHostFingerprint('a.example')
          ? 1
          : 0,

      // ---- helper name is a contract, not configuration ----------------------------------------
      pinsHelperName: PUBLISH_CREDENTIAL_HELPER_NAME === 'publish-credential-helper' ? 1 : 0,
    },
    direction: Object.fromEntries(
      [
        'acceptsLeaseIdCharset',
        'refusesLeaseIdLength',
        'refusesLeaseIdSeparators',
        'refusesLeaseIdNonString',
        'acceptsHosts',
        'refusesAmbiguousHost',
        'refusesMalformedLabels',
        'refusesPortOutsideRange',
        'refusesOversizeHost',
        'acceptsUsername',
        'refusesUsernameControlChars',
        'refusesUsernameLength',
        'acceptsSecret',
        'refusesBlankSecret',
        'refusesMultilineSecret',
        'refusesOversizeSecret',
        'acceptsTimestamps',
        'refusesUnsafeTimestamps',
        'acceptsLease',
        'refusesLeasePerField',
        'requiresExpiryAfterCreation',
        'acceptsDiagnosticAuthorization',
        'acceptsReceiptAuthorizations',
        'refusesMissingReceiptToken',
        'refusesUnknownAuthorizationKind',
        'pinsAuthorizationTokenLength',
        'normalizesPushHost',
        'ignoresUserinfoAndPath',
        'refusesNonHttpsTargets',
        'refusesAmbiguousTargets',
        'matchesIndependentDigest',
        'ignoresOrderAndDuplicates',
        'changesWithHostSet',
        'refusesFingerprintInputs',
        'validatesHostFingerprint',
        'pinsHelperName',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
