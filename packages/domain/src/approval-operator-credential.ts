import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Operator credential for the #19 approval decision surface (§15 "verify human
 * authorization").
 *
 * The CLI is reachable from a shell, so "a decision command ran" cannot mean "a
 * human decided". A terminal on stdin raises the cost of the automated path but
 * a caller that allocates a pseudo-terminal satisfies it. This credential is the
 * part an automated caller cannot produce on its own: a secret the operator
 * enrolled once, verified against a salted hash, never stored or echoed in clear
 * and never accepted as a command-line argument.
 *
 * What it is not: it is not an OS-level user gesture, so a caller that can read
 * the operator's keystrokes or that the operator shares the secret with can still
 * decide. It is identity, not presence-on-this-console.
 */

/** Below this the secret is guessable faster than the decision is worth. */
export const MIN_APPROVAL_OPERATOR_SECRET_LENGTH = 12;

export const DEFAULT_APPROVAL_OPERATOR_CREDENTIAL_COST = { N: 16_384, r: 8, p: 1 } as const;

export interface ApprovalOperatorCredential {
  readonly version: 1;
  /** Random per enrollment, base64. */
  readonly saltB64: string;
  /** scrypt output, base64. */
  readonly hashB64: string;
  readonly cost: { readonly N: number; readonly r: number; readonly p: number };
}

const SALT_BYTES = 16;
const HASH_BYTES = 32;
/** scrypt needs 128*N*r bytes; ask for headroom rather than the 32 MiB default. */
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

function derive(secret: string, salt: Buffer, cost: ApprovalOperatorCredential['cost']): Buffer {
  return scryptSync(secret, salt, HASH_BYTES, { ...cost, maxmem: SCRYPT_MAXMEM });
}

/** `null` for a secret that is too short; the caller decides how to report that. */
export function createApprovalOperatorCredential(
  secret: string,
  cost: ApprovalOperatorCredential['cost'] = DEFAULT_APPROVAL_OPERATOR_CREDENTIAL_COST,
): ApprovalOperatorCredential | null {
  if (typeof secret !== 'string' || secret.length < MIN_APPROVAL_OPERATOR_SECRET_LENGTH) return null;
  const salt = randomBytes(SALT_BYTES);
  return {
    version: 1,
    saltB64: salt.toString('base64'),
    hashB64: derive(secret, salt, cost).toString('base64'),
    cost: { N: cost.N, r: cost.r, p: cost.p },
  };
}

/**
 * How one typed secret relates to a stored credential.
 *
 * `unusable` is the third state that matters: a stored row whose salt, hash or
 * cost scrypt refuses can never verify, so calling it a simple mismatch would
 * refuse every decision *and* block the rotation that could replace it. The CLI
 * treats it as no credential, which is the documented recovery path.
 */
export type ApprovalOperatorSecretEvaluation = 'match' | 'mismatch' | 'unusable';

/** Constant-time over the derived digests; every malformed input is a refusal, never a match. */
export function evaluateApprovalOperatorSecret(
  secret: string,
  credential: ApprovalOperatorCredential,
): ApprovalOperatorSecretEvaluation {
  if (typeof secret !== 'string' || secret.length === 0) return 'mismatch';
  try {
    const salt = Buffer.from(credential.saltB64, 'base64');
    const expected = Buffer.from(credential.hashB64, 'base64');
    if (salt.length !== SALT_BYTES || expected.length !== HASH_BYTES) return 'unusable';
    const actual = derive(secret, salt, credential.cost);
    return timingSafeEqual(actual, expected) ? 'match' : 'mismatch';
  } catch {
    // scrypt rejects some stored cost triples outright, so this is a row that
    // cannot be used rather than a secret that did not match.
    return 'unusable';
  }
}

export function verifyApprovalOperatorSecret(secret: string, credential: ApprovalOperatorCredential): boolean {
  return evaluateApprovalOperatorSecret(secret, credential) === 'match';
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Parse one stored document. Anything unrecognised is `null`, never a permissive default. */
export function parseApprovalOperatorCredential(raw: string | null | undefined): ApprovalOperatorCredential | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (typeof record.saltB64 !== 'string' || typeof record.hashB64 !== 'string') return null;
  const costRecord = record.cost;
  if (costRecord === null || typeof costRecord !== 'object' || Array.isArray(costRecord)) return null;
  const cost = costRecord as Record<string, unknown>;
  const N = positiveInteger(cost.N);
  const r = positiveInteger(cost.r);
  const p = positiveInteger(cost.p);
  if (N === null || r === null || p === null) return null;
  // Bound the work a stored document can ask for, so a tampered row cannot turn
  // one decision into an unbounded scrypt run. Whether the triple is otherwise
  // acceptable to scrypt is not re-derived here: a triple it refuses surfaces as
  // `unusable` from the evaluator, which is not a lockout.
  if (N > 1_048_576 || r > 32 || p > 16) return null;
  // A salt or hash of the wrong length can never verify. Reading it as a
  // credential would lock `decide` and block the gated rotation path with no CLI
  // recovery, so it is "no credential at all": the documented first-enrollment path.
  const salt = Buffer.from(record.saltB64, 'base64');
  const hash = Buffer.from(record.hashB64, 'base64');
  if (salt.length !== SALT_BYTES || hash.length !== HASH_BYTES) return null;
  return { version: 1, saltB64: record.saltB64, hashB64: record.hashB64, cost: { N, r, p } };
}

export function serializeApprovalOperatorCredential(credential: ApprovalOperatorCredential): string {
  return JSON.stringify({
    version: credential.version,
    saltB64: credential.saltB64,
    hashB64: credential.hashB64,
    cost: { N: credential.cost.N, r: credential.cost.r, p: credential.cost.p },
  });
}
