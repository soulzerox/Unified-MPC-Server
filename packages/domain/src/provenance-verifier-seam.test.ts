import { describe, expect, it, vi } from 'vitest';
import {
  decideProvenanceActivation,
  type ArtifactProvenanceRecord,
  type ProvenanceActivationPolicy,
} from './provenance-gate.js';
import {
  createProvenanceVerifierAdapter,
  withVerificationOutcome,
  type ProvenanceVerificationRequest,
} from './provenance-verifier-seam.js';

const HASH = `sha256:${'a'.repeat(64)}`;

const request: ProvenanceVerificationRequest = {
  sourceId: 'skill:demo',
  contentHash: HASH,
  bundleRef: 'bundle:demo-1.2.3',
};

const record: ArtifactProvenanceRecord = {
  sourceId: 'skill:demo',
  repository: 'soulzerox/demo',
  contentHash: HASH,
  signerIdentity: 'issuer:good@example.com',
  issuer: 'sigstore',
  artifactVersion: '1.2.3',
  installGeneration: 4,
  bundleRef: 'bundle:demo-1.2.3',
  verification: 'unverifiable',
};

const policy: ProvenanceActivationPolicy = {
  trustedSigners: ['issuer:good@example.com'],
  allowUnsignedSourceIds: ['local:dev-tool'],
};

describe('provenance verifier seam (#138 phase 2)', () => {
  it('passes through exact provider outcomes', () => {
    for (const outcome of ['verified', 'failed', 'unverifiable'] as const) {
      const verify = createProvenanceVerifierAdapter(() => outcome);
      expect(verify(request)).toBe(outcome);
    }
  });

  it('fails closed to unverifiable on provider throws and garbage outcomes', () => {
    const throwing = createProvenanceVerifierAdapter(() => {
      throw new Error('cosign exploded: bundle detail must not leak');
    });
    expect(() => throwing(request)).not.toThrow();
    expect(throwing(request)).toBe('unverifiable');

    for (const garbage of ['allow', 'unsigned', 'verified ', true, 1, undefined, null, {}]) {
      const verify = createProvenanceVerifierAdapter(() => garbage);
      expect(verify(request)).toBe('unverifiable');
    }
  });

  it('short-circuits malformed requests without calling the provider', () => {
    const provider = vi.fn(() => 'verified' as const);
    const verify = createProvenanceVerifierAdapter(provider);
    expect(verify({ ...request, sourceId: ' ' })).toBe('unverifiable');
    expect(verify({ ...request, contentHash: 'sha256:not-hex' })).toBe('unverifiable');
    expect(verify({ ...request, contentHash: 'deadbeef' })).toBe('unverifiable');
    expect(verify({ ...request, bundleRef: ' ' })).toBe('unverifiable');
    expect(provider).not.toHaveBeenCalled();
  });

  it('refuses a non-function verifier at composition time', () => {
    expect(() => createProvenanceVerifierAdapter(undefined as never)).toThrow(TypeError);
    expect(() => createProvenanceVerifierAdapter('cosign' as never)).toThrow(TypeError);
  });

  it('stamps the outcome onto a copy of the record for the gate', () => {
    const stamped = withVerificationOutcome(record, () => 'verified');
    expect(stamped).toEqual({ ...record, verification: 'verified' });
    expect(stamped).not.toBe(record);
    expect(record.verification).toBe('unverifiable');
    expect(decideProvenanceActivation(stamped, policy).decision).toBe('allow');
  });

  it('never turns provider failure into activation', () => {
    const failed = withVerificationOutcome(record, () => 'failed');
    expect(decideProvenanceActivation(failed, policy)).toMatchObject({ decision: 'deny', reason: 'verification-failed' });
    const broken = withVerificationOutcome(record, () => {
      throw new Error('verifier offline');
    });
    expect(decideProvenanceActivation(broken, policy)).toMatchObject({ decision: 'deny', reason: 'unverifiable' });
    const garbage = withVerificationOutcome(record, () => 'allow');
    expect(decideProvenanceActivation(garbage, policy).decision).toBe('deny');
  });
});
