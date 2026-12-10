/**
 * Pre-persistence secret classification (#131 addendum, #137 seed).
 *
 * A deterministic, pattern-based classifier that answers one question: does this file's text
 * carry material that must never be persisted as structural evidence or handed to Thai-RAG?
 * It is deliberately narrow — four closed kinds, matched by fixed patterns — because its job in
 * this slice is to keep obvious credentials out of the store and the index handoff fence, not to
 * be a general secret scanner. The fuller #137 programme (allowlist/suppression config,
 * redaction and restricted-evidence handles, classifying changed files by content hash) is
 * follow-up work; this module is the classification core those follow-ups reuse.
 *
 * The result names kinds only. It never contains matched text: a verdict that echoed the secret
 * would leak it into logs, receipts and coverage reports, which is the exact harm #137 exists
 * to prevent. Callers may log the path and the kinds; they must not need the text.
 */

export type SecretKind =
  | 'private-key-block'
  | 'aws-access-key'
  | 'github-token'
  | 'generic-credential-assignment';

export type SecretClassification =
  | { readonly classification: 'clean' }
  | { readonly classification: 'secret-bearing'; readonly kinds: readonly SecretKind[] };

const SECRET_KIND_PATTERNS: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9_]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  // Quoted or compound key names (`secretKey`, `dbPassword`, `AWS_SECRET_ACCESS_KEY`,
  // JSON `"password":`, `this.password`, `process.env.API_KEY`), a separator, and a quoted
  // value long enough to be a credential: the value floor is what keeps `password = "short"`
  // unflagged. The key must start at a non-word boundary and both name segments are
  // length-bounded, so a long word-char run has no candidate starts inside it and cannot
  // drive quadratic backtracking. A bounded TypeScript type annotation (`: string`) before
  // the `=` is tolerated; the optional annotation backtracks away for JSON's bare colon.
  ['generic-credential-assignment', /(?:^|[^-\w])[\w-]{0,64}?(?:api[_-]?key|access[_-]?key|access[_-]?token|client[_-]?secret|password|passwd|secret)[\w-]{0,64}?["']?\s*(?::\s*[\w<>[\]| ]{0,32}?)?\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/i],
];

/**
 * Classify one file's decoded text. Kinds are sorted and deduplicated so the answer is stable
 * regardless of how many times a pattern hits.
 */
export function classifySecretMaterial(contents: string): SecretClassification {
  const kinds: SecretKind[] = [];
  for (const [kind, pattern] of SECRET_KIND_PATTERNS) {
    if (pattern.test(contents)) kinds.push(kind);
  }
  if (kinds.length === 0) return { classification: 'clean' };
  return { classification: 'secret-bearing', kinds: [...kinds].sort() };
}
