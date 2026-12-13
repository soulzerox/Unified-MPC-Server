import { describe, expect, it } from 'vitest';
import {
  decideProvenanceActivation,
  type ArtifactProvenanceRecord,
  type ProvenanceActivationPolicy,
} from './provenance-gate.js';

const HASH = `sha256:${'a'.repeat(64)}`;

const verified: ArtifactProvenanceRecord = {
  sourceId: 'skill:demo',
  repository: 'soulzerox/demo',
  contentHash: HASH,
  signerIdentity: 'issuer:good@example.com',
  issuer: 'sigstore',
  artifactVersion: '1.2.3',
  installGeneration: 4,
  bundleRef: 'bundle:demo-1.2.3',
  verification: 'verified',
};

const policy: ProvenanceActivationPolicy = {
  trustedSigners: ['issuer:good@example.com'],
  allowUnsignedSourceIds: ['local:dev-tool'],
};

describe('Provenance activation gate (#138 phase 1)', () => {
  it('allows a verified artifact from a trusted signer', () => {
    expect(decideProvenanceActivation(verified, policy))
      .toMatchObject({ decision: 'allow', reason: 'verified-trusted-signer' });
  });

  it('never lets policy turn a failed verification into success', () => {
    expect(decideProvenanceActivation({ ...verified, verification: 'failed' }, policy))
      .toMatchObject({ decision: 'deny', reason: 'verification-failed' });
    expect(decideProvenanceActivation(
      { ...verified, verification: 'failed' },
      { ...policy, allowUnsignedSourceIds: ['skill:demo'] },
    ).decision).toBe('deny');
  });

  it('denies unverifiable artifacts outright', () => {
    expect(decideProvenanceActivation({ ...verified, verification: 'unverifiable' }, policy))
      .toMatchObject({ decision: 'deny', reason: 'unverifiable' });
  });

  it('allows unsigned sources only when explicitly listed for that source', () => {
    const unsigned: ArtifactProvenanceRecord = {
      ...verified, sourceId: 'local:dev-tool', signerIdentity: undefined, verification: 'unsigned',
    };
    expect(decideProvenanceActivation(unsigned, policy))
      .toMatchObject({ decision: 'allow', reason: 'unsigned-source-allowed' });
    expect(decideProvenanceActivation({ ...unsigned, sourceId: 'skill:other' }, policy))
      .toMatchObject({ decision: 'deny', reason: 'unsigned-not-allowed' });
  });

  it('denies verified artifacts from untrusted or missing signers', () => {
    expect(decideProvenanceActivation({ ...verified, signerIdentity: 'issuer:stranger@example.com' }, policy))
      .toMatchObject({ decision: 'deny', reason: 'untrusted-signer' });
    expect(decideProvenanceActivation({ ...verified, signerIdentity: undefined }, policy))
      .toMatchObject({ decision: 'deny', reason: 'malformed-record' });
  });

  it('refuses signer replacement on update unless rotation is allowed to a trusted signer', () => {
    const rotated: ArtifactProvenanceRecord = { ...verified, signerIdentity: 'issuer:new@example.com' };
    const trustingBoth: ProvenanceActivationPolicy = {
      trustedSigners: ['issuer:good@example.com', 'issuer:new@example.com'],
      allowUnsignedSourceIds: [],
    };
    expect(decideProvenanceActivation(rotated, trustingBoth, verified))
      .toMatchObject({ decision: 'deny', reason: 'signer-changed' });
    expect(decideProvenanceActivation(rotated, { ...trustingBoth, allowSignerRotation: true }, verified))
      .toMatchObject({ decision: 'allow', reason: 'verified-trusted-signer' });
    // Same signer update is fine.
    expect(decideProvenanceActivation({ ...verified, installGeneration: 5 }, policy, verified).decision)
      .toBe('allow');
    // Rotation to an untrusted signer stays denied even when rotation is allowed.
    expect(decideProvenanceActivation(rotated, { ...policy, allowSignerRotation: true }, verified))
      .toMatchObject({ decision: 'deny', reason: 'untrusted-signer' });
  });

  it('denies malformed records instead of guessing', () => {
    expect(decideProvenanceActivation({ ...verified, contentHash: 'sha256:xyz' }, policy))
      .toMatchObject({ decision: 'deny', reason: 'malformed-record' });
    expect(decideProvenanceActivation({ ...verified, contentHash: 'a'.repeat(64) }, policy).decision)
      .toBe('deny');
    expect(decideProvenanceActivation({ ...verified, sourceId: ' ' }, policy).decision).toBe('deny');
    expect(decideProvenanceActivation({ ...verified, installGeneration: -1 }, policy).decision).toBe('deny');
    expect(decideProvenanceActivation({ ...verified, artifactVersion: '' }, policy).decision).toBe('deny');
  });

  it('echoes the record so the registry decision is auditable', () => {
    const decision = decideProvenanceActivation(verified, policy);
    expect(decision.record).toEqual(verified);
  });
});
