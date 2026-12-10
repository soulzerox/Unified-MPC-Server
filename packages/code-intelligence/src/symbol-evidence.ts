import { createHash } from 'node:crypto';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { isCanonicalSourcePath, snapshotSourceIdentity } from './source-evidence.js';
import type { StructuralSymbolKind } from './structural-extractor.js';

/**
 * Symbol-level source evidence ids (#131, slice-19 follow-up).
 *
 * Slice 19 named a file; a symbol is addressed inside a file, and this module names it the
 * same way: `(canonical source identity, path, kind, container, name)`. The decisions slice
 * 19 left open are settled here, deliberately aligned with the `kind\0container\0name`
 * identity structural review already uses to compare before/after symbols:
 *
 * - A rename is new evidence: `name` is in the material, so a renamed symbol gets a new id,
 *   exactly like a renamed file in slice 19. Continuity across renames is a similarity
 *   judgement for review tooling, not an identity claim.
 * - Overloads share an id: two declarations with the same kind/container/name (function
 *   overloads) are one evidence item; their ranges travel beside the id on the record's
 *   symbol, not inside it. Ranges move with edits; the id must not.
 * - `container` may be empty (top-level), and then it is hashed as the empty segment —
 *   present in the material, so `Outer` + `inner` cannot collide with top-level `inner`
 *   followed by a kind shift.
 *
 * Encoding mirrors slice 19 so a non-TypeScript consumer computes the same value:
 *
 * ```text
 * sha256:<hex> of "symbol-evidence\0v1\0" + repository_id \0 manifest_id \0 revision_id \0
 *                 commit_sha \0 tree_oid \0 ref \0 path \0 kind \0 container \0 name
 * ```
 *
 * Hashed as UTF-8 bytes with no normalization; `\0` is refused in every field, `kind` must
 * be one of the closed `StructuralSymbolKind` set, and an empty `name` is refused, so the
 * concatenation stays unambiguous. The file fingerprint
 * travels beside the id exactly as in slice 19: the id names the declaration, the
 * fingerprint proves which bytes were read.
 */
export const SYMBOL_EVIDENCE_ID_VERSION = 1;

/** The closed kind set the extractor emits; anything else is refused, never hashed. */
const SYMBOL_KINDS: ReadonlySet<string> = new Set([
  'class',
  'function',
  'method',
  'interface',
  'type',
  'enum',
  'const',
  'variable',
]);

/** The symbol part of an evidence id: what slice 19's file id leaves unnamed. */
export interface SymbolEvidencePart {
  readonly kind: StructuralSymbolKind;
  /** Dotted owner chain, e.g. `Outer.inner`. Empty for top level. */
  readonly container: string;
  readonly name: string;
}

/** One named declaration inside one piece of source evidence. */
export interface SymbolEvidenceRef {
  /** `sha256:<64 hex>` over the identity, path, kind, container and name. */
  readonly evidenceId: string;
  /** Validated snapshot (see slice 19), never the caller's live object. */
  readonly identity: CanonicalSourceIdentity;
  /** Repo-relative, `/`-separated. */
  readonly path: string;
  /** `sha256:<64 hex>` of the bytes that were read, beside the id as in slice 19. */
  readonly fingerprint: string;
  readonly kind: StructuralSymbolKind;
  readonly container: string;
  readonly name: string;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function symbolPartOf(part: SymbolEvidencePart): Result<SymbolEvidencePart> {
  if (typeof part !== 'object' || part === null) {
    return invalid('symbol evidence needs a kind, container and name');
  }
  const { kind, container, name } = part;
  if (typeof kind !== 'string' || !SYMBOL_KINDS.has(kind)) {
    return invalid(`symbol evidence kind must be one of ${[...SYMBOL_KINDS].join(', ')}`);
  }
  if (typeof container !== 'string' || container.includes('\0')) {
    return invalid('symbol evidence container must be a string without a NUL');
  }
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) {
    return invalid('symbol evidence name must be a non-empty string without a NUL');
  }
  return ok({ kind, container, name });
}

function symbolIdOfSnapshot(
  identity: CanonicalSourceIdentity,
  path: string,
  part: SymbolEvidencePart,
): Result<string> {
  if (!isCanonicalSourcePath(path)) {
    return invalid('symbol evidence path must be repo-relative with no empty, "." or ".." segment');
  }
  const material = [
    'symbol-evidence',
    `v${SYMBOL_EVIDENCE_ID_VERSION}`,
    identity.repository_id,
    identity.manifest_id,
    identity.revision_id,
    identity.commit_sha,
    identity.tree_oid,
    identity.ref,
    path,
    part.kind,
    part.container,
    part.name,
  ].join('\0');
  return ok(`sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`);
}

/** The evidence id for one named declaration at one canonical revision. */
export function symbolEvidenceId(
  identity: CanonicalSourceIdentity,
  path: string,
  part: SymbolEvidencePart,
): Result<string> {
  const snapshot = snapshotSourceIdentity(identity);
  if (!snapshot.ok) return snapshot;
  const checked = symbolPartOf(part);
  if (!checked.ok) return checked;
  return symbolIdOfSnapshot(snapshot.value, path, checked.value);
}

/** True when `value` is shaped like an evidence id (file and symbol ids share the shape). */
export function isSymbolEvidenceId(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

/** The full reference for one declaration, id and file proof together. */
export function symbolEvidenceRef(
  identity: CanonicalSourceIdentity,
  path: string,
  fingerprint: string,
  part: SymbolEvidencePart,
): Result<SymbolEvidenceRef> {
  const snapshot = snapshotSourceIdentity(identity);
  if (!snapshot.ok) return snapshot;
  const checked = symbolPartOf(part);
  if (!checked.ok) return checked;
  const id = symbolIdOfSnapshot(snapshot.value, path, checked.value);
  if (!id.ok) return id;
  if (typeof fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(fingerprint)) {
    return invalid(`symbol evidence fingerprint for ${path} is not sha256:<64 hex>`);
  }
  return ok({ evidenceId: id.value, identity: snapshot.value, path, fingerprint, ...checked.value });
}

/**
 * The reference a stored structural symbol already stands for: its record's identity, path
 * and fingerprint, plus the symbol's own kind/container/name.
 */
export function symbolEvidenceRefOfSymbol(
  record: {
    readonly identity: CanonicalSourceIdentity;
    readonly path: string;
    readonly fingerprint: string;
  },
  symbol: SymbolEvidencePart,
): Result<SymbolEvidenceRef> {
  return symbolEvidenceRef(record.identity, record.path, record.fingerprint, symbol);
}
