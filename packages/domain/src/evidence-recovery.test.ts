import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createEvidenceRecoveryReceipt,
  verifyEvidenceRecovery,
  type EvidenceRecoveryReceipt,
} from './evidence-recovery.js';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const source = new TextEncoder().encode('hello evidence world');
const sourceFingerprint = `sha256:${sha256(source)}`;

describe('Evidence recovery (#132 phase 1)', () => {
  it('creates a receipt binding a byte range of the fingerprinted source', () => {
    const receipt = createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 6, 14);
    expect(receipt).toMatchObject({
      evidenceId: 'ev-1',
      sourceFingerprint,
      byteStart: 6,
      byteEnd: 14,
      fragmentSha256: sha256(source.subarray(6, 14)),
    });
    expect(verifyEvidenceRecovery(receipt, source)).toEqual({ ok: true });
  });

  it('fails when the source no longer matches the receipt fingerprint', () => {
    const receipt = createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 6, 14);
    const tampered = new TextEncoder().encode('hello evidence worlD');
    expect(verifyEvidenceRecovery(receipt, tampered))
      .toEqual({ ok: false, reason: 'source-fingerprint-mismatch' });
  });

  it('fails when the recovered fragment does not match the receipt hash', () => {
    const receipt: EvidenceRecoveryReceipt = {
      ...createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 6, 14),
      fragmentSha256: '0'.repeat(64),
    };
    expect(verifyEvidenceRecovery(receipt, source)).toEqual({ ok: false, reason: 'fragment-mismatch' });
  });

  it('fails closed on out-of-bounds ranges at verify time', () => {
    const receipt: EvidenceRecoveryReceipt = {
      ...createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 6, 14),
      byteEnd: source.length + 10,
    };
    expect(verifyEvidenceRecovery(receipt, source)).toEqual({ ok: false, reason: 'range-out-of-bounds' });
  });

  it('supports empty fragments', () => {
    const receipt = createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 5, 5);
    expect(receipt.fragmentSha256).toBe(sha256(new Uint8Array()));
    expect(verifyEvidenceRecovery(receipt, source)).toEqual({ ok: true });
  });

  it('refuses malformed creation inputs', () => {
    expect(() => createEvidenceRecoveryReceipt(' ', sourceFingerprint, source, 0, 1)).toThrow();
    expect(() => createEvidenceRecoveryReceipt('ev-1', 'not-a-fingerprint', source, 0, 1)).toThrow();
    expect(() => createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, -1, 1)).toThrow();
    expect(() => createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 5, 4)).toThrow();
    expect(() => createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 0, source.length + 1)).toThrow();
    expect(() => createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 0.5, 1)).toThrow();
  });

  it('reports malformed receipts at verify time instead of throwing', () => {
    const receipt = createEvidenceRecoveryReceipt('ev-1', sourceFingerprint, source, 6, 14);
    expect(verifyEvidenceRecovery({ ...receipt, sourceFingerprint: 'bogus' }, source))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
    expect(verifyEvidenceRecovery({ ...receipt, fragmentSha256: 'xyz' }, source))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
    expect(verifyEvidenceRecovery({ ...receipt, byteStart: -1 }, source))
      .toEqual({ ok: false, reason: 'malformed-receipt' });
  });
});
