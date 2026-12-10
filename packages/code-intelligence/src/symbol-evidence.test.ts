import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  SYMBOL_EVIDENCE_ID_VERSION,
  isSymbolEvidenceId,
  symbolEvidenceId,
  symbolEvidenceRef,
  symbolEvidenceRefOfSymbol,
} from './symbol-evidence.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const fingerprint = `sha256:${'1'.repeat(64)}`;
const part = { kind: 'method', container: 'Outer', name: 'inner' } as const;

function idOf(
  overrides: Record<string, string> = {},
  path = 'src/a.ts',
  symbol: { kind: string; container: string; name: string } = part,
): string {
  const computed = symbolEvidenceId({ ...identity, ...overrides }, path, symbol);
  if (!computed.ok) throw new Error(computed.error.message);
  return computed.value;
}

describe('symbol evidence id', () => {
  it('hashes exactly the encoding the module documents', () => {
    // Recomputed from the written format, `v1` as a literal: bumping the version without
    // editing the doc must fail here rather than silently disagree with another producer.
    expect(SYMBOL_EVIDENCE_ID_VERSION).toBe(1);
    const material = [
      'symbol-evidence',
      'v1',
      identity.repository_id,
      identity.manifest_id,
      identity.revision_id,
      identity.commit_sha,
      identity.tree_oid,
      identity.ref,
      'src/a.ts',
      'method',
      'Outer',
      'inner',
    ].join('\0');
    const expected = `sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`;
    expect(idOf()).toBe(expected);
    expect(isSymbolEvidenceId(expected)).toBe(true);
  });

  it('distinguishes kind, container, name, path and tree', () => {
    const base = idOf();
    expect(idOf({}, 'src/a.ts', { ...part, kind: 'function' })).not.toBe(base);
    expect(idOf({}, 'src/a.ts', { ...part, container: 'Other' })).not.toBe(base);
    expect(idOf({}, 'src/a.ts', { ...part, name: 'renamed' })).not.toBe(base);
    expect(idOf({}, 'src/b.ts')).not.toBe(base);
    expect(idOf({ tree_oid: 'c'.repeat(40) })).not.toBe(base);
  });

  it('refuses ambiguous material instead of hashing it', () => {
    // A NUL in any segment would let two tuples re-split into the same bytes.
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, name: 'in\0ner' }).ok).toBe(false);
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, container: 'Ou\0ter' }).ok).toBe(false);
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, kind: 'method\0x' as never }).ok).toBe(false);
    // A kind outside the closed extractor set — typo, case variant, corrupt record — refuses
    // instead of minting a valid-looking id for a declaration that cannot exist.
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, kind: 'Method' as never }).ok).toBe(false);
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, kind: 'property' as never }).ok).toBe(false);
    expect(symbolEvidenceId(identity, 'src/a.ts', { ...part, name: '' }).ok).toBe(false);
    expect(symbolEvidenceId(identity, '../a.ts', part).ok).toBe(false);
    expect(symbolEvidenceId({ ...identity, tree_oid: 'b\0x' }, 'src/a.ts', part).ok).toBe(false);
  });

  it('hashes an empty top-level container as its own segment', () => {
    const topLevel = idOf({}, 'src/a.ts', { kind: 'function', container: '', name: 'inner' });
    expect(topLevel).not.toBe(idOf({}, 'src/a.ts', { kind: 'function', container: 'x', name: 'inner' }));
    // Dropping the empty segment would collide with this shifted tuple; the encoding must not.
    expect(topLevel).not.toBe(idOf({}, 'src/a.ts', { kind: 'function', container: 'inner', name: 'x' }));
  });

  it('references a record symbol with the snapshot identity and fingerprint beside the id', () => {
    const record = { identity: { ...identity }, path: 'src/a.ts', fingerprint };
    const ref = symbolEvidenceRefOfSymbol(record, part);
    if (!ref.ok) throw new Error(ref.error.message);
    expect(ref.value.evidenceId).toBe(idOf());
    expect(ref.value.identity).toEqual(identity);
    expect(ref.value).toMatchObject({ path: 'src/a.ts', fingerprint, kind: 'method', container: 'Outer', name: 'inner' });
    // The fingerprint is a content claim, so an unverifiable one is refused (slice-19 rule).
    expect(symbolEvidenceRef(identity, 'src/a.ts', 'not-a-hash', part).ok).toBe(false);
    expect(isSymbolEvidenceId('sha256:xyz')).toBe(false);
    expect(isSymbolEvidenceId('')).toBe(false);
  });
});
