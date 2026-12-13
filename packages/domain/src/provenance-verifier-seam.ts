import type {
  ArtifactProvenanceRecord,
  ProvenanceVerification,
} from './provenance-gate.js';

/**
 * Sigstore/Cosign verifier provider seam (#138, phase 2).
 *
 * Actual verification (signature, certificate, transparency bundle) runs
 * on-demand in an injected provider at the application layer; this
 * adapter hardens its boundary fail-closed: malformed requests never
 * reach the provider, provider throws answer `unverifiable` with no
 * exception text propagating, and only the three exact gate outcomes
 * (`verified`/`failed`/`unverifiable`) pass through — anything else,
 * including a provider trying to answer `allow` or `unsigned`, collapses
 * to `unverifiable`, which the phase-1 gate always denies. Verification
 * failure can therefore never silently become success at this seam.
 *
 * ponytail: real Cosign/Sigstore provider calls, #75 install-pipeline
 * wiring, #134/#135 gate chaining and registry surfacing are later #138
 * phases — add them behind this adapter; do not fake a verifier here.
 */

export interface ProvenanceVerificationRequest {
  readonly sourceId: string;
  /** Immutable content identity, `sha256:<64 hex>`. */
  readonly contentHash: string;
  /** Reference to the provenance/signature bundle, when one exists. */
  readonly bundleRef?: string;
}

/** Injected on-demand verifier. Returns a gate outcome string; anything else fails closed. */
export type ProvenanceVerifierFn = (request: ProvenanceVerificationRequest) => unknown;

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const OUTCOMES: ReadonlySet<string> = new Set(['verified', 'failed', 'unverifiable']);

export function createProvenanceVerifierAdapter(
  verifier: ProvenanceVerifierFn,
): (request: ProvenanceVerificationRequest) => ProvenanceVerification {
  if (typeof verifier !== 'function') {
    throw new TypeError('provenance verifier must be a function');
  }
  return (request: ProvenanceVerificationRequest): ProvenanceVerification => {
    if (!isWellFormedRequest(request)) return 'unverifiable';
    try {
      const outcome = verifier(request);
      return typeof outcome === 'string' && OUTCOMES.has(outcome)
        ? (outcome as ProvenanceVerification)
        : 'unverifiable';
    } catch {
      return 'unverifiable';
    }
  };
}

/** Returns a copy of `record` stamped with the verifier outcome, for `decideProvenanceActivation`. */
export function withVerificationOutcome(
  record: ArtifactProvenanceRecord,
  verifier: ProvenanceVerifierFn,
): ArtifactProvenanceRecord {
  const verify = createProvenanceVerifierAdapter(verifier);
  return {
    ...record,
    verification: verify({
      sourceId: record.sourceId,
      contentHash: record.contentHash,
      ...(record.bundleRef !== undefined ? { bundleRef: record.bundleRef } : {}),
    }),
  };
}

function isWellFormedRequest(request: ProvenanceVerificationRequest): boolean {
  if (typeof request.sourceId !== 'string' || request.sourceId.trim().length === 0) return false;
  if (typeof request.contentHash !== 'string' || !CONTENT_HASH_PATTERN.test(request.contentHash)) return false;
  if (request.bundleRef !== undefined
    && (typeof request.bundleRef !== 'string' || request.bundleRef.trim().length === 0)) return false;
  return true;
}
