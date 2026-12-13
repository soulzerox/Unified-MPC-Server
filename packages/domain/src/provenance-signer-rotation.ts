import { createHash } from 'node:crypto';
import type {
  ArtifactProvenanceRecord,
  ProvenanceActivationPolicy,
} from './provenance-gate.js';

/**
 * Signer-rotation receipt (#138, phase 3).
 *
 * When an update replaces the signer, the phase-1 gate allows it only
 * when `allowSignerRotation` is set and the new signer is trusted. This
 * receipt is the auditable record of that decision: it binds the source,
 * previous→new signer identities, both content hashes, both install
 * generations (strictly increasing) and a canonical fingerprint of the
 * policy that authorized the rotation. `createSignerRotationReceipt`
 * refuses at wiring time when the pair/policy do not establish an
 * allowed rotation; `verifySignerRotationReceipt` recomputes the
 * binding from the presented records and policy and fails closed with a
 * stable reason per drifted field. The receipt binds records to each
 * other and to the policy — it does not prove the records authentic;
 * the registry/#75 pipeline owns record custody.
 *
 * ponytail: install-pipeline (#75) wiring and registry/WebUI surfacing
 * of rotation receipts are later #138 phases — add them behind this
 * verify contract; do not fake a registry entry here.
 */

export interface SignerRotationReceipt {
  readonly sourceId: string;
  readonly previousSignerIdentity: string;
  readonly newSignerIdentity: string;
  /** `sha256:<64 hex>` of the previously installed artifact. */
  readonly previousContentHash: string;
  /** `sha256:<64 hex>` of the rotating candidate artifact. */
  readonly newContentHash: string;
  readonly previousInstallGeneration: number;
  readonly newInstallGeneration: number;
  /** Canonical fingerprint of the authorizing policy, `sha256:<64 hex>`. */
  readonly policyFingerprint: string;
}

export type SignerRotationFailureReason =
  | 'malformed-receipt' | 'source-mismatch' | 'signer-mismatch'
  | 'content-mismatch' | 'generation-mismatch' | 'policy-fingerprint-mismatch'
  | 'rotation-not-allowed';

export type SignerRotationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: SignerRotationFailureReason };

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Canonical policy fingerprint: sorted, de-duplicated string lists plus
 * the rotation flag, hashed as fixed-key-order JSON. Caller arrays are
 * copied, never mutated. Throws on malformed policy lists.
 */
export function fingerprintProvenancePolicy(policy: ProvenanceActivationPolicy): string {
  const canonical = canonicalPolicy(policy);
  if (canonical === undefined) throw new TypeError('provenance policy is malformed');
  return `sha256:${sha256Hex(JSON.stringify(canonical))}`;
}

export function createSignerRotationReceipt(
  previous: ArtifactProvenanceRecord,
  candidate: ArtifactProvenanceRecord,
  policy: ProvenanceActivationPolicy,
): SignerRotationReceipt {
  const problem = rotationProblem(previous, candidate, policy);
  if (problem !== undefined) throw new TypeError(`signer rotation not allowed: ${problem}`);
  return {
    sourceId: previous.sourceId,
    previousSignerIdentity: previous.signerIdentity as string,
    newSignerIdentity: candidate.signerIdentity as string,
    previousContentHash: previous.contentHash,
    newContentHash: candidate.contentHash,
    previousInstallGeneration: previous.installGeneration,
    newInstallGeneration: candidate.installGeneration,
    policyFingerprint: fingerprintProvenancePolicy(policy),
  };
}

export function verifySignerRotationReceipt(
  receipt: SignerRotationReceipt,
  previous: ArtifactProvenanceRecord,
  candidate: ArtifactProvenanceRecord,
  policy: ProvenanceActivationPolicy,
): SignerRotationResult {
  if (!isWellFormedReceipt(receipt)) return { ok: false, reason: 'malformed-receipt' };
  if (!isRecordLike(previous) || !isRecordLike(candidate)) {
    return { ok: false, reason: 'rotation-not-allowed' };
  }
  if (previous.sourceId !== candidate.sourceId || receipt.sourceId !== previous.sourceId) {
    return { ok: false, reason: 'source-mismatch' };
  }
  if (receipt.previousSignerIdentity !== previous.signerIdentity
    || receipt.newSignerIdentity !== candidate.signerIdentity) {
    return { ok: false, reason: 'signer-mismatch' };
  }
  if (receipt.previousContentHash !== previous.contentHash
    || receipt.newContentHash !== candidate.contentHash) {
    return { ok: false, reason: 'content-mismatch' };
  }
  if (receipt.previousInstallGeneration !== previous.installGeneration
    || receipt.newInstallGeneration !== candidate.installGeneration
    || candidate.installGeneration <= previous.installGeneration) {
    return { ok: false, reason: 'generation-mismatch' };
  }
  const expectedFingerprint = tryFingerprint(policy);
  if (expectedFingerprint !== receipt.policyFingerprint) {
    return { ok: false, reason: 'policy-fingerprint-mismatch' };
  }
  if (rotationProblem(previous, candidate, policy) !== undefined) {
    return { ok: false, reason: 'rotation-not-allowed' };
  }
  return { ok: true };
}

function rotationProblem(
  previous: ArtifactProvenanceRecord,
  candidate: ArtifactProvenanceRecord,
  policy: ProvenanceActivationPolicy,
): string | undefined {
  if (!isRecordLike(previous) || !isRecordLike(candidate)) return 'malformed record';
  if (previous.sourceId !== candidate.sourceId) return 'source changed';
  if (previous.verification !== 'verified' || candidate.verification !== 'verified') {
    return 'both records must be verified';
  }
  if (previous.signerIdentity === candidate.signerIdentity) return 'signer did not rotate';
  if (!isNonBlankString(previous.signerIdentity)) return 'previous signer missing';
  if (!isNonBlankString(candidate.signerIdentity)) return 'new signer missing';
  if (candidate.installGeneration <= previous.installGeneration) {
    return 'install generation must increase';
  }
  if (policy === null || typeof policy !== 'object' || policy.allowSignerRotation !== true) {
    return 'rotation not enabled by policy';
  }
  const canonical = canonicalPolicy(policy);
  if (canonical === undefined) return 'malformed policy';
  if (!canonical.trustedSigners.includes(candidate.signerIdentity as string)) {
    return 'new signer untrusted';
  }
  return undefined;
}

function canonicalPolicy(policy: ProvenanceActivationPolicy): {
  readonly allowSignerRotation: boolean;
  readonly allowUnsignedSourceIds: readonly string[];
  readonly trustedSigners: readonly string[];
} | undefined {
  if (policy === null || typeof policy !== 'object') return undefined;
  const trusted = canonicalStringList(policy.trustedSigners);
  const unsigned = canonicalStringList(policy.allowUnsignedSourceIds);
  if (trusted === undefined || unsigned === undefined) return undefined;
  return {
    allowSignerRotation: policy.allowSignerRotation === true,
    allowUnsignedSourceIds: unsigned,
    trustedSigners: trusted,
  };
}

function canonicalStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    if (!isNonBlankString(entry)) return undefined;
  }
  return [...new Set(value as string[])].sort();
}

function isRecordLike(record: unknown): record is ArtifactProvenanceRecord {
  if (record === null || typeof record !== 'object') return false;
  const candidate = record as ArtifactProvenanceRecord;
  return isNonBlankString(candidate.sourceId)
    && typeof candidate.contentHash === 'string'
    && CONTENT_HASH_PATTERN.test(candidate.contentHash)
    && Number.isSafeInteger(candidate.installGeneration)
    && candidate.installGeneration >= 0;
}

function isWellFormedReceipt(receipt: unknown): receipt is SignerRotationReceipt {
  if (receipt === null || typeof receipt !== 'object') return false;
  const candidate = receipt as SignerRotationReceipt;
  return isNonBlankString(candidate.sourceId)
    && isNonBlankString(candidate.previousSignerIdentity)
    && isNonBlankString(candidate.newSignerIdentity)
    && typeof candidate.previousContentHash === 'string'
    && CONTENT_HASH_PATTERN.test(candidate.previousContentHash)
    && typeof candidate.newContentHash === 'string'
    && CONTENT_HASH_PATTERN.test(candidate.newContentHash)
    && Number.isSafeInteger(candidate.previousInstallGeneration)
    && candidate.previousInstallGeneration >= 0
    && Number.isSafeInteger(candidate.newInstallGeneration)
    && candidate.newInstallGeneration >= 0
    && typeof candidate.policyFingerprint === 'string'
    && CONTENT_HASH_PATTERN.test(candidate.policyFingerprint);
}

function tryFingerprint(policy: ProvenanceActivationPolicy): string | undefined {
  try {
    return fingerprintProvenancePolicy(policy);
  } catch {
    return undefined;
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
