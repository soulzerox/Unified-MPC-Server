/**
 * Artifact provenance activation gate (#138, phase 1).
 *
 * Extensions (Skill/MCP/provider) must carry verifiable identity before
 * activation. This is the deterministic policy core over a bounded,
 * non-secret provenance record: a failed verification can never become a
 * success (no policy override exists), unverifiable artifacts are denied,
 * unsigned artifacts pass only for explicitly listed local/offline sources,
 * verified artifacts need a trusted signer, and an update that silently
 * replaces the signer is denied unless rotation to a trusted signer is
 * explicitly allowed. Actual Sigstore/Cosign verification (signature,
 * certificate, transparency bundle) runs on-demand behind the
 * `verification` outcome recorded here — Unified owns registry policy.
 *
 * ponytail: verifier provider calls, #75 install pipeline wiring, #134/#135
 * gates and registry/WebUI surfacing are later #138 phases — add them
 * behind this decision contract.
 */

export type ProvenanceVerification = 'verified' | 'failed' | 'unsigned' | 'unverifiable';

export interface ArtifactProvenanceRecord {
  readonly sourceId: string;
  readonly repository?: string;
  readonly releaseRef?: string;
  /** Immutable content identity, `sha256:<64 hex>`; a tampered/malformed hash denies. */
  readonly contentHash: string;
  readonly signerIdentity?: string;
  readonly issuer?: string;
  readonly artifactVersion: string;
  readonly installGeneration: number;
  /** Reference to the provenance/signature bundle; never bundle secrets. */
  readonly bundleRef?: string;
  readonly verification: ProvenanceVerification;
}

export interface ProvenanceActivationPolicy {
  readonly trustedSigners: readonly string[];
  /** Source ids with a documented offline/local trust path that may install unsigned. */
  readonly allowUnsignedSourceIds: readonly string[];
  readonly allowSignerRotation?: boolean;
}

export type ProvenanceGateReason =
  | 'verified-trusted-signer' | 'verification-failed' | 'unverifiable'
  | 'unsigned-source-allowed' | 'unsigned-not-allowed' | 'untrusted-signer'
  | 'signer-changed' | 'malformed-record';

export interface ProvenanceGateDecision {
  readonly decision: 'allow' | 'deny';
  readonly reason: ProvenanceGateReason;
  /** Echoed for registry/audit surfacing; provenance metadata is bounded and non-secret. */
  readonly record: ArtifactProvenanceRecord;
}

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function decideProvenanceActivation(
  candidate: ArtifactProvenanceRecord,
  policy: ProvenanceActivationPolicy,
  previous?: ArtifactProvenanceRecord,
): ProvenanceGateDecision {
  const deny = (reason: ProvenanceGateReason): ProvenanceGateDecision =>
    ({ decision: 'deny', reason, record: candidate });

  if (!isWellFormed(candidate)) return deny('malformed-record');

  switch (candidate.verification) {
    case 'failed':
      return deny('verification-failed');
    case 'unverifiable':
      return deny('unverifiable');
    case 'unsigned':
      return policy.allowUnsignedSourceIds.includes(candidate.sourceId)
        ? { decision: 'allow', reason: 'unsigned-source-allowed', record: candidate }
        : deny('unsigned-not-allowed');
    case 'verified': {
      const signer = candidate.signerIdentity as string;
      if (!policy.trustedSigners.includes(signer)) return deny('untrusted-signer');
      const previousSigner = previous?.signerIdentity;
      if (previousSigner !== undefined && previousSigner !== signer && policy.allowSignerRotation !== true) {
        return deny('signer-changed');
      }
      return { decision: 'allow', reason: 'verified-trusted-signer', record: candidate };
    }
  }
}

function isWellFormed(record: ArtifactProvenanceRecord): boolean {
  if (record.sourceId.trim().length === 0) return false;
  if (record.artifactVersion.trim().length === 0) return false;
  if (!CONTENT_HASH_PATTERN.test(record.contentHash)) return false;
  if (!Number.isInteger(record.installGeneration) || record.installGeneration < 0) return false;
  if (record.verification === 'verified'
    && (record.signerIdentity === undefined || record.signerIdentity.trim().length === 0)) return false;
  return true;
}
