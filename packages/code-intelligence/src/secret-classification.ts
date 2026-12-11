import { createHash } from 'node:crypto';

/**
 * Pre-persistence secret classification (#131 addendum, #137 seed).
 *
 * A deterministic, pattern-based classifier that answers one question: does this file's text
 * carry material that must never be persisted as structural evidence or handed to Thai-RAG?
 * It is deliberately narrow — four closed kinds, matched by fixed patterns — because its job in
 * this slice is to keep obvious credentials out of the store and the index handoff fence, not to
 * be a general secret scanner. The fuller #137 programme (allowlist/suppression config,
 * redaction and restricted-evidence handles) is follow-up work; this module is the
 * classification core those follow-ups reuse. Changed-only reuse by content hash and
 * rule generation is `SecretClassificationCache` below: process-lifetime only, never
 * persisted — a verdict cache holds kinds keyed by content hash, which is safe to keep
 * in memory but is not evidence and must not outlive the policy that produced it.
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
  // No word anchors: a canonical id glued to an identifier (`x_AKIA...`) or followed by more
  // key material (`AKIA...X`) is still the credential shape, rare enough in prose to flag.
  ['aws-access-key', /(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}/],
  ['github-token', /gh[pousr]_[A-Za-z0-9_]{30,}\b|github_pat_[A-Za-z0-9_]{20,}\b/],
];

/**
 * A credential-shaped key name: quoted or compound (`secretKey`, `dbPassword`,
 * `AWS_SECRET_ACCESS_KEY`, JSON `"password":`, `this.password`, `process.env.API_KEY`,
 * bracket access `config["password"]`). The name must start at a non-word boundary and both
 * name segments are length-bounded, so a long word-char run has no candidate starts inside
 * it. Only the name is matched by regex; the separator, optional type annotation, and quoted
 * value are scanned forward by index in `hasGenericCredentialAssignment`, which keeps the
 * whole check linear — stacked `\s*` segments around an optional annotation backtracked
 * quadratically on whitespace runs.
 */
const GENERIC_CREDENTIAL_NAME =
  /(?:^|[^-\w])[\w-]{0,64}?(?:api[_-]?key|api[_-]?token|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|passphrase|private[_-]?key|pwd|secret)[\w-]{0,64}["']?/gi;

function skipWhitespace(contents: string, index: number): number {
  let i = index;
  while (i < contents.length && /\s/.test(contents[i] as string)) i += 1;
  return i;
}

/**
 * From just after a credential-shaped name: an optional bracket-access close (`]`) and TS
 * optional/definite modifier (`?`/`!`), an optional bounded type annotation (`: string`,
 * `: string | undefined`), a `:`/`=` separator, and a quoted value. The value runs to its
 * closing quote on the same line (spaces included, so passphrases count) and must reach 8
 * characters — the floor is what keeps `password = "short"` unflagged. Every step only
 * moves the index forward.
 */
function hasGenericCredentialAssignment(contents: string): boolean {
  const names = new RegExp(GENERIC_CREDENTIAL_NAME.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = names.exec(contents)) !== null) {
    let i = match.index + match[0].length;
    i = skipWhitespace(contents, i);
    if (contents[i] === ']') i = skipWhitespace(contents, i + 1);
    if (contents[i] === '?' || contents[i] === '!') i = skipWhitespace(contents, i + 1);
    if (contents[i] === ':') {
      // Possible annotation or the separator itself: consume a bounded type, then re-check.
      let j = skipWhitespace(contents, i + 1);
      const typeStart = j;
      while (j - typeStart < 40 && j < contents.length && /[\w<>[\]| ]/.test(contents[j] as string)) j += 1;
      const afterType = skipWhitespace(contents, j);
      if (contents[afterType] === '=' || contents[afterType] === ':') i = afterType;
    }
    if (contents[i] !== ':' && contents[i] !== '=') continue;
    i = skipWhitespace(contents, i + 1);
    const quote = contents[i];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    let valueLength = 0;
    let j = i + 1;
    while (j < contents.length && contents[j] !== quote && contents[j] !== '\n' && contents[j] !== '\r') {
      valueLength += 1;
      j += 1;
    }
    if (contents[j] === quote && valueLength >= 8) return true;
  }
  return false;
}

/**
 * Classify one file's decoded text. Kinds are sorted and deduplicated so the answer is stable
 * regardless of how many times a pattern hits.
 */
/**
 * A scoped false-positive suppression (#137): for one exact repo-relative path, ignore the
 * named kinds. Scoping is the point — a suppression never disables a rule class globally;
 * the same kind on any other path still verdicts secret-bearing.
 */
export interface SecretSuppression {
  /** Repo-relative path in the same form callers report skips (posix separators), exact match. */
  readonly path: string;
  readonly kinds: readonly SecretKind[];
}

/**
 * Apply path-scoped suppressions to a verdict. Clean verdicts and non-matching paths
 * pass through untouched (same object); suppressing every kind yields `clean`.
 */
export function suppressSecretKinds(
  verdict: SecretClassification,
  path: string,
  suppressions: readonly SecretSuppression[] | undefined,
): SecretClassification {
  if (verdict.classification === 'clean' || suppressions === undefined || suppressions.length === 0) return verdict;
  const suppressed = new Set<SecretKind>();
  for (const suppression of suppressions) {
    if (suppression.path !== path) continue;
    for (const kind of suppression.kinds) suppressed.add(kind);
  }
  if (suppressed.size === 0) return verdict;
  const kinds = verdict.kinds.filter((kind) => !suppressed.has(kind));
  return kinds.length === 0 ? { classification: 'clean' } : { classification: 'secret-bearing', kinds };
}

// Derived from the pattern table so a new patterned kind is suppressable without a second
// edit here; 'generic-credential-assignment' comes from hasGenericCredentialAssignment, not
// a pattern, so it stays an explicit suffix. The parser test pins all four current kinds.
const SECRET_KIND_VALUES: readonly SecretKind[] = [
  ...SECRET_KIND_PATTERNS.map(([kind]) => kind),
  'generic-credential-assignment',
];

/** Bound for settings-sourced suppressions: past this, entries are dropped, never partially trusted silently beyond the cap. */
const MAX_SECRET_SUPPRESSIONS = 512;
const MAX_SUPPRESSION_PATH_LENGTH = 1024;

/**
 * Parse the `secret_suppressions_v1` setting (JSON array of `{path, kinds}`) fail-soft:
 * invalid JSON or shape yields no suppressions — the safe direction, since a dropped
 * suppression only means more files are excluded, never fewer. Unknown kinds and
 * malformed entries are dropped individually; duplicate kinds collapse.
 */
export function parseSecretSuppressionsSetting(value: string | null | undefined): readonly SecretSuppression[] {
  if (value === null || value === undefined || value.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const validKinds = new Set<string>(SECRET_KIND_VALUES);
  const suppressions: SecretSuppression[] = [];
  for (const entry of parsed) {
    if (suppressions.length >= MAX_SECRET_SUPPRESSIONS) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const { path, kinds } = entry as { readonly path?: unknown; readonly kinds?: unknown };
    if (typeof path !== 'string' || path.trim().length === 0 || path.length > MAX_SUPPRESSION_PATH_LENGTH) continue;
    if (!Array.isArray(kinds)) continue;
    const keptKinds = [...new Set(kinds.filter((kind): kind is SecretKind => typeof kind === 'string' && validKinds.has(kind)))];
    if (keptKinds.length === 0) continue;
    suppressions.push({ path: path.trim(), kinds: keptKinds });
  }
  return suppressions;
}

export function classifySecretMaterial(contents: string): SecretClassification {
  const kinds: SecretKind[] = [];
  for (const [kind, pattern] of SECRET_KIND_PATTERNS) {
    if (pattern.test(contents)) kinds.push(kind);
  }
  if (hasGenericCredentialAssignment(contents)) kinds.push('generic-credential-assignment');
  if (kinds.length === 0) return { classification: 'clean' };
  return { classification: 'secret-bearing', kinds: [...kinds].sort() };
}

/**
 * Classifier policy version (#137): bump on ANY behavior change to the patterns
 * or the generic-assignment scan — including thresholds that are not part of a
 * pattern source — so a fingerprint mismatch always means "reclassify".
 */
export const SECRET_CLASSIFICATION_POLICY_VERSION = 1;

/**
 * The fingerprint of the classification policy above: sha256 over the version,
 * every kind pattern (source + flags) and the generic-assignment constants.
 * Generations stamp it at write time so a later policy change is detectable
 * as SOURCE_POLICY_CHANGED instead of silently inheriting yesterday's verdicts
 * (#137 cross-mode contract). Deterministic: same module → same fingerprint.
 */
/**
 * Bounded reuse of prior verdicts by content hash + rule generation (#137): the key carries
 * the policy fingerprint, so a policy change can never serve a verdict the new patterns did
 * not produce — stale entries simply become unreachable and age out. Only kinds are retained,
 * keyed by sha256 of the contents; the contents themselves are never stored. Eviction is
 * oldest-first (Map insertion order); there is no TTL because the fingerprint in the key is
 * the invalidation.
 */
export class SecretClassificationCache {
  private readonly entries = new Map<string, SecretClassification>();
  private readonly policyFingerprint = secretClassificationPolicyFingerprint();
  private readonly maxEntries: number;

  constructor(maxEntries = 4096) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`secret classification cache bound must be a positive integer, got ${String(maxEntries)}`);
    }
    this.maxEntries = maxEntries;
  }

  /** How many verdicts are currently retained. */
  get size(): number {
    return this.entries.size;
  }

  classify(contents: string): SecretClassification {
    const key = `${this.policyFingerprint}\0${createHash('sha256').update(contents, 'utf8').digest('hex')}`;
    const hit = this.entries.get(key);
    if (hit !== undefined) return hit;
    const verdict = classifySecretMaterial(contents);
    // The stored object is shared by every later hit, so freeze it (and its kinds):
    // a caller mutating a verdict must not poison reuse into flipping a secret-bearing
    // file clean. The readonly types say this at compile time; freezing enforces it at runtime.
    if (verdict.classification === 'secret-bearing') Object.freeze(verdict.kinds);
    Object.freeze(verdict);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, verdict);
    return verdict;
  }
}

export function secretClassificationPolicyFingerprint(): string {
  const material = [
    'secret-classification-policy',
    `v${SECRET_CLASSIFICATION_POLICY_VERSION}`,
    ...SECRET_KIND_PATTERNS.map(([kind, pattern]) => `${kind}\0${pattern.source}\0${pattern.flags}`),
    `generic-credential-assignment\0${GENERIC_CREDENTIAL_NAME.source}\0${GENERIC_CREDENTIAL_NAME.flags}`,
    // Algorithm constants the patterns alone do not carry (value floor, type bound).
    'min-value-length=8;type-bound=40;name-bound=64',
  ].join('\n');
  return `sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`;
}
