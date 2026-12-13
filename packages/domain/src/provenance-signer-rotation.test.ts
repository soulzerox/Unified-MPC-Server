import { describe, expect, it } from 'vitest';
import type { ArtifactProvenanceRecord, ProvenanceActivationPolicy } from './provenance-gate.js';
import {
  createSignerRotationReceipt,
  fingerprintProvenancePolicy,
  verifySignerRotationReceipt,
} from './provenance-signer-rotation.js';

const OLD_HASH = `sha256:${'a'.repeat(64)}`;
const NEW_HASH = `sha256:${'b'.repeat(64)}`;

const previous: ArtifactProvenanceRecord = {
  sourceId: 'skill:demo',
  contentHash: OLD_HASH,
  signerIdentity: 'issuer:old@example.com',
  artifactVersion: '1.2.3',
  installGeneration: 4,
  verification: 'verified',
};

const candidate: ArtifactProvenanceRecord = {
  ...previous,
  contentHash: NEW_HASH,
  signerIdentity: 'issuer:new@example.com',
  artifactVersion: '1.3.0',
  installGeneration: 5,
};

const policy: ProvenanceActivationPolicy = {
  trustedSigners: ['issuer:new@example.com', 'issuer:old@example.com'],
  allowUnsignedSourceIds: ['local:dev'],
  allowSignerRotation: true,
};

describe('Signer rotation receipt (#138 phase 3)', () => {
  it('binds previous→new signer, both content hashes, generations and policy fingerprint', () => {
    const receipt = createSignerRotationReceipt(previous, candidate, policy);
    expect(receipt).toEqual({
      sourceId: 'skill:demo',
      previousSignerIdentity: 'issuer:old@example.com',
      newSignerIdentity: 'issuer:new@example.com',
      previousContentHash: OLD_HASH,
      newContentHash: NEW_HASH,
      previousInstallGeneration: 4,
      newInstallGeneration: 5,
      policyFingerprint: fingerprintProvenancePolicy(policy),
    });
    expect(receipt.policyFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifySignerRotationReceipt(receipt, previous, candidate, policy)).toEqual({ ok: true });
  });

  it('fingerprints policy canonically: order and duplicates do not matter, values do', () => {
    const reordered: ProvenanceActivationPolicy = {
      trustedSigners: ['issuer:old@example.com', 'issuer:new@example.com', 'issuer:new@example.com'],
      allowUnsignedSourceIds: ['local:dev', 'local:dev'],
      allowSignerRotation: true,
    };
    expect(fingerprintProvenancePolicy(reordered)).toBe(fingerprintProvenancePolicy(policy));
    expect(fingerprintProvenancePolicy({ ...policy, allowSignerRotation: false }))
      .not.toBe(fingerprintProvenancePolicy(policy));
    expect(fingerprintProvenancePolicy({ ...policy, trustedSigners: ['issuer:new@example.com'] }))
      .not.toBe(fingerprintProvenancePolicy(policy));
    // Caller's arrays are never mutated by canonicalization.
    const signers = ['issuer:new@example.com', 'issuer:old@example.com'];
    fingerprintProvenancePolicy({ ...policy, trustedSigners: signers });
    expect(signers).toEqual(['issuer:new@example.com', 'issuer:old@example.com']);
  });

  it('refuses at creation unless rotation is allowed to a trusted new signer', () => {
    expect(() => createSignerRotationReceipt(previous, candidate, { ...policy, allowSignerRotation: false }))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, candidate, { ...policy, allowSignerRotation: undefined }))
      .toThrow(TypeError);
    // New signer untrusted, even with rotation allowed.
    expect(() => createSignerRotationReceipt(previous, candidate, {
      ...policy, trustedSigners: ['issuer:old@example.com'],
    })).toThrow(TypeError);
    // No actual rotation: same signer both sides.
    expect(() => createSignerRotationReceipt(previous, { ...candidate, signerIdentity: previous.signerIdentity }, policy))
      .toThrow(TypeError);
    // Candidate not verified.
    expect(() => createSignerRotationReceipt(previous, { ...candidate, verification: 'failed' }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt({ ...previous, verification: 'unverifiable' }, candidate, policy))
      .toThrow(TypeError);
  });

  it('refuses source drift and non-increasing generations at creation', () => {
    expect(() => createSignerRotationReceipt(previous, { ...candidate, sourceId: 'skill:other' }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, { ...candidate, installGeneration: 4 }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, { ...candidate, installGeneration: 3 }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, { ...candidate, contentHash: 'sha256:xyz' }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, { ...candidate, signerIdentity: ' ' }, policy))
      .toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, { ...candidate, installGeneration: 1e21 }, policy))
      .toThrow(TypeError);
  });

  it('refuses malformed policies at creation (non-array/non-string lists are config errors, witnessed early)', () => {
    const bad = (value: unknown): ProvenanceActivationPolicy =>
      value as ProvenanceActivationPolicy;
    expect(() => createSignerRotationReceipt(previous, candidate, bad({
      trustedSigners: 'issuer:new@example.com', allowUnsignedSourceIds: [], allowSignerRotation: true,
    }))).toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, candidate, bad({
      ...policy, trustedSigners: [42],
    }))).toThrow(TypeError);
    expect(() => createSignerRotationReceipt(previous, candidate, bad(null))).toThrow(TypeError);
  });

  it('verify fails closed per tampered field, in a stable reason order', () => {
    const receipt = createSignerRotationReceipt(previous, candidate, policy);
    expect(verifySignerRotationReceipt({ ...receipt, newSignerIdentity: 'issuer:evil@example.com' }, previous, candidate, policy))
      .toEqual({ ok: false, reason: 'signer-mismatch' });
    expect(verifySignerRotationReceipt({ ...receipt, previousContentHash: NEW_HASH }, previous, candidate, policy))
      .toEqual({ ok: false, reason: 'content-mismatch' });
    expect(verifySignerRotationReceipt({ ...receipt, newInstallGeneration: 9 }, previous, candidate, policy))
      .toEqual({ ok: false, reason: 'generation-mismatch' });
    expect(verifySignerRotationReceipt(receipt, previous, { ...candidate, sourceId: 'skill:other' }, policy))
      .toEqual({ ok: false, reason: 'source-mismatch' });
    expect(verifySignerRotationReceipt(receipt, previous, candidate, { ...policy, allowSignerRotation: false }))
      .toEqual({ ok: false, reason: 'policy-fingerprint-mismatch' });
    expect(verifySignerRotationReceipt(receipt, previous, candidate, {
      ...policy, trustedSigners: ['issuer:old@example.com'],
    })).toEqual({ ok: false, reason: 'policy-fingerprint-mismatch' });
  });

  it('verify never throws on garbage receipts or records', () => {
    const receipt = createSignerRotationReceipt(previous, candidate, policy);
    const asReceipt = (value: unknown): typeof receipt => value as typeof receipt;
    const asRecord = (value: unknown): ArtifactProvenanceRecord => value as ArtifactProvenanceRecord;
    expect(verifySignerRotationReceipt(asReceipt(null), previous, candidate, policy))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
    expect(verifySignerRotationReceipt(asReceipt({ ...receipt, policyFingerprint: 'nope' }), previous, candidate, policy))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
    expect(verifySignerRotationReceipt(asReceipt({ ...receipt, newInstallGeneration: 1e21 }), previous, candidate, policy))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
    expect(verifySignerRotationReceipt(receipt, asRecord(null), candidate, policy))
      .toEqual({ ok: false, reason: 'rotation-not-allowed' });
    expect(verifySignerRotationReceipt(receipt, previous, asRecord('junk'), policy))
      .toEqual({ ok: false, reason: 'rotation-not-allowed' });
    // Records honestly presented but rotation conditions no longer hold.
    const sameSigner: ArtifactProvenanceRecord = { ...candidate, signerIdentity: previous.signerIdentity };
    const sameReceipt = createSignerRotationReceipt(previous, candidate, policy);
    expect(verifySignerRotationReceipt(
      { ...sameReceipt, newSignerIdentity: previous.signerIdentity as string },
      previous, sameSigner, policy,
    )).toEqual({ ok: false, reason: 'rotation-not-allowed' });
  });
});
