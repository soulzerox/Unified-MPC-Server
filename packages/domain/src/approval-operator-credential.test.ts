import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APPROVAL_OPERATOR_CREDENTIAL_COST,
  MIN_APPROVAL_OPERATOR_SECRET_LENGTH,
  createApprovalOperatorCredential,
  evaluateApprovalOperatorSecret,
  parseApprovalOperatorCredential,
  serializeApprovalOperatorCredential,
  verifyApprovalOperatorSecret,
} from './approval-operator-credential.js';

const SECRET = 'operator-secret-1234';

describe('approval operator credential (#19 §15)', () => {
  it('accepts the enrolled secret and refuses every other one', () => {
    const credential = createApprovalOperatorCredential(SECRET);
    expect(credential).not.toBeNull();
    if (credential === null) throw new Error('unreachable');
    expect(verifyApprovalOperatorSecret(SECRET, credential)).toBe(true);
    expect(verifyApprovalOperatorSecret('operator-secret-1235', credential)).toBe(false);
    expect(verifyApprovalOperatorSecret('', credential)).toBe(false);
    expect(verifyApprovalOperatorSecret(SECRET, { ...credential, hashB64: 'AAAA' })).toBe(false);
  });

  it('salts every enrollment, so the same secret never produces the same row', () => {
    const first = createApprovalOperatorCredential(SECRET);
    const second = createApprovalOperatorCredential(SECRET);
    expect(first?.saltB64).not.toBe(second?.saltB64);
    expect(first?.hashB64).not.toBe(second?.hashB64);
  });

  it('refuses a secret shorter than the floor instead of enrolling it', () => {
    expect(createApprovalOperatorCredential('short')).toBeNull();
    expect(createApprovalOperatorCredential('x'.repeat(MIN_APPROVAL_OPERATOR_SECRET_LENGTH))).not.toBeNull();
  });

  it('round-trips the stored document and keeps the cost it was created with', () => {
    const credential = createApprovalOperatorCredential(SECRET, { N: 1_024, r: 8, p: 1 });
    if (credential === null) throw new Error('unreachable');
    const parsed = parseApprovalOperatorCredential(serializeApprovalOperatorCredential(credential));
    expect(parsed).toEqual(credential);
    expect(parsed === null ? null : verifyApprovalOperatorSecret(SECRET, parsed)).toBe(true);
  });

  it('treats a missing, malformed or tampered document as no credential at all', () => {
    expect(parseApprovalOperatorCredential(null)).toBeNull();
    expect(parseApprovalOperatorCredential('')).toBeNull();
    expect(parseApprovalOperatorCredential('not json')).toBeNull();
    expect(parseApprovalOperatorCredential('[]')).toBeNull();
    expect(parseApprovalOperatorCredential(JSON.stringify({ version: 2, saltB64: 'a', hashB64: 'b', cost: { N: 1, r: 1, p: 1 } }))).toBeNull();
    // A row that asks for unbounded work is a refusal, not a long decision.
    expect(parseApprovalOperatorCredential(JSON.stringify({
      version: 1,
      saltB64: 'a',
      hashB64: 'b',
      cost: { N: 2_000_000, r: 8, p: 1 },
    }))).toBeNull();
    // scrypt rejects these triples outright. They still parse (only the outer
    // bounds are enforced here), so the evaluator must report them as unusable
    // rather than as a wrong secret, or the row would lock the rotation that can
    // replace it.
    const shape = createApprovalOperatorCredential(SECRET);
    if (shape === null) throw new Error('test secret must be long enough');
    for (const cost of [
      { N: 1, r: 8, p: 1 },
      { N: 1_000, r: 8, p: 1 },
      { N: 65_536, r: 1, p: 1 },
      { N: 1_048_576, r: 32, p: 1 },
    ]) {
      const credential = parseApprovalOperatorCredential(JSON.stringify({
        version: 1,
        saltB64: shape.saltB64,
        hashB64: shape.hashB64,
        cost,
      }));
      expect(credential).not.toBeNull();
      expect(credential === null ? 'none' : evaluateApprovalOperatorSecret(SECRET, credential)).toBe('unusable');
    }
    // A truncated salt or hash can never verify, so it must read as no credential
    // at all; otherwise `decide` refuses forever and rotation cannot replace it.
    const credential = createApprovalOperatorCredential(SECRET);
    if (credential === null) throw new Error('test secret must be long enough');
    expect(parseApprovalOperatorCredential(JSON.stringify({ ...credential, saltB64: 'c2hvcnQ=' }))).toBeNull();
    expect(parseApprovalOperatorCredential(JSON.stringify({ ...credential, hashB64: 'c2hvcnQ=' }))).toBeNull();
  });

  it('defaults to a cost that is a real hash, not a plain compare', () => {
    const credential = createApprovalOperatorCredential(SECRET);
    expect(credential?.cost).toEqual({ ...DEFAULT_APPROVAL_OPERATOR_CREDENTIAL_COST });
    expect(credential === null ? '' : credential.hashB64).not.toContain(SECRET);
  });
});
