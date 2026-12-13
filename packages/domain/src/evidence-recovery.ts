import { createHash } from 'node:crypto';

/**
 * Evidence recovery receipts (#132, phase 1).
 *
 * A receipt binds one evidence id to the content hash of its full source
 * plus the sha256 of an exact byte-range fragment, so original bytes can
 * be recovered from the one shared #131 evidence store and verified —
 * `verifyEvidenceRecovery` fails closed on source drift, fragment drift,
 * out-of-bounds ranges and malformed receipts. Receipts carry hashes and
 * ranges only, never content, and never become canonical source data.
 *
 * ponytail: store-backed recovery reads and Context Assurance assembly
 * wiring are later #132 phases — add them behind this verify contract.
 */

export interface EvidenceRecoveryReceipt {
  readonly evidenceId: string;
  /** Full-source identity, `sha256:<64 hex>`, as recorded by the evidence store. */
  readonly sourceFingerprint: string;
  readonly byteStart: number;
  /** Exclusive end offset, following `Uint8Array.subarray` semantics. */
  readonly byteEnd: number;
  /** sha256 hex of the exact fragment bytes `[byteStart, byteEnd)`. */
  readonly fragmentSha256: string;
}

export type EvidenceRecoveryFailureReason =
  | 'malformed-receipt' | 'source-fingerprint-mismatch' | 'fragment-mismatch' | 'range-out-of-bounds';

export type EvidenceRecoveryResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: EvidenceRecoveryFailureReason };

const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

export function createEvidenceRecoveryReceipt(
  evidenceId: string,
  sourceFingerprint: string,
  sourceBytes: Uint8Array,
  byteStart: number,
  byteEnd: number,
): EvidenceRecoveryReceipt {
  if (evidenceId.trim().length === 0) throw new TypeError('evidenceId must be non-empty');
  if (!FINGERPRINT_PATTERN.test(sourceFingerprint)) {
    throw new TypeError('sourceFingerprint must be sha256:<64 hex>');
  }
  if (!Number.isSafeInteger(byteStart) || !Number.isSafeInteger(byteEnd)
    || byteStart < 0 || byteEnd < byteStart || byteEnd > sourceBytes.length) {
    throw new RangeError('byte range must satisfy 0 <= byteStart <= byteEnd <= source length');
  }
  return {
    evidenceId,
    sourceFingerprint,
    byteStart,
    byteEnd,
    fragmentSha256: sha256Hex(sourceBytes.subarray(byteStart, byteEnd)),
  };
}

export function verifyEvidenceRecovery(
  receipt: EvidenceRecoveryReceipt,
  sourceBytes: Uint8Array,
): EvidenceRecoveryResult {
  if (!isWellFormed(receipt)) return { ok: false, reason: 'malformed-receipt' };
  if (receipt.byteEnd > sourceBytes.length) return { ok: false, reason: 'range-out-of-bounds' };
  if (`sha256:${sha256Hex(sourceBytes)}` !== receipt.sourceFingerprint) {
    return { ok: false, reason: 'source-fingerprint-mismatch' };
  }
  const fragment = sourceBytes.subarray(receipt.byteStart, receipt.byteEnd);
  if (sha256Hex(fragment) !== receipt.fragmentSha256) {
    return { ok: false, reason: 'fragment-mismatch' };
  }
  return { ok: true };
}

function isWellFormed(receipt: EvidenceRecoveryReceipt): boolean {
  if (receipt.evidenceId.trim().length === 0) return false;
  if (!FINGERPRINT_PATTERN.test(receipt.sourceFingerprint)) return false;
  if (!HEX64_PATTERN.test(receipt.fragmentSha256)) return false;
  if (!Number.isSafeInteger(receipt.byteStart) || !Number.isSafeInteger(receipt.byteEnd)) return false;
  if (receipt.byteStart < 0 || receipt.byteEnd < receipt.byteStart) return false;
  return true;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
