import { describe, expect, it } from 'vitest';

import { searchHitEvidenceId, type SearchHitEvidenceFields } from './search-hit-evidence.js';
import { sourceEvidenceId } from './source-evidence.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const evidenceId = `sha256:${'1'.repeat(64)}`;

function idOf(path: string): string {
  const computed = sourceEvidenceId(identity, path);
  if (!computed.ok) throw new Error(computed.error.message);
  return computed.value;
}

describe('search hit evidence id', () => {
  it('reports nothing recorded when the provider sent neither field', async () => {
    // Not a failure: an older provider has no evidence to report, and the consumer must be able
    // to tell that apart from a broken id.
    const result = searchHitEvidenceId({ file_path: 'src/a.ts' });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBeUndefined();
  });

  it('reads a declared id after validating its shape', async () => {
    const result = searchHitEvidenceId({ file_path: 'src/a.ts', evidence_id: evidenceId });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBe(evidenceId);
  });

  it('derives the id from the identity the hit was indexed under', async () => {
    const result = searchHitEvidenceId({ file_path: 'src/a.ts', source_identity: identity });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBe(idOf('src/a.ts'));
  });

  it('accepts a declared id that agrees with the identity it came with', async () => {
    const result = searchHitEvidenceId({
      file_path: 'src/a.ts',
      evidence_id: idOf('src/a.ts'),
      source_identity: identity,
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBe(idOf('src/a.ts'));
  });

  it('refuses a declared id that disagrees with its own identity and path', async () => {
    // Two answers for one file is the ambiguity the id exists to remove; picking one would make
    // the join unsound.
    expect(searchHitEvidenceId({
      file_path: 'src/a.ts',
      evidence_id: evidenceId,
      source_identity: identity,
    })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses an id or an identity the consumer cannot verify', async () => {
    // The full matrix, so neither ordering of the two fields can hide a dropped claim: a
    // malformed declared id must be refused even when a usable identity is present (the id is
    // validated first), and a malformed identity must be refused even when the declared id is
    // well formed.
    const badIds = ['sha1:abc', '', 42];
    const badIdentities: unknown[] = ['repo@main', { repository_id: 'repo' }, {}];
    // The valid identity is in the first loop on purpose: a malformed declared id must be refused
    // even when the identity would let a refactor derive a perfectly good id instead.
    const hits: SearchHitEvidenceFields[] = [];
    for (const declared of badIds) {
      for (const identityField of [undefined, null, identity, ...badIdentities]) {
        hits.push({ file_path: 'src/a.ts', evidence_id: declared, source_identity: identityField });
      }
    }
    for (const declared of [undefined, null, idOf('src/a.ts')]) {
      for (const identityField of badIdentities) {
        hits.push({ file_path: 'src/a.ts', evidence_id: declared, source_identity: identityField });
      }
    }
    for (const hit of hits) {
      expect(searchHitEvidenceId(hit), JSON.stringify(hit))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a path it cannot name', async () => {
    for (const file_path of ['', '/src/a.ts', 'src\\a.ts', 'src/../a.ts', 'C:/repo/a.ts']) {
      expect(searchHitEvidenceId({ file_path, evidence_id: evidenceId }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('hashes the path it checked, not a second read of the field', async () => {
    // A getter that answers with one canonical path for the check and another for the hash would
    // otherwise mint an id for a path the check never saw.
    let reads = 0;
    const shifty = {
      get file_path(): string {
        reads += 1;
        return reads === 1 ? 'src/a.ts' : 'src/b.ts';
      },
      source_identity: identity,
    };
    const result = searchHitEvidenceId(shifty);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBe(idOf('src/a.ts'));
  });

  it('treats null as not recorded, the contract spelling for an absent optional field', async () => {
    const result = searchHitEvidenceId({ file_path: 'src/a.ts', evidence_id: null, source_identity: null });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBeUndefined();
  });

  it('derives when a null declared id sits beside a usable identity', async () => {
    // `null` means not recorded, so it must never be compared against the derived id: a guard
    // that compares it would refuse this hit instead of deriving, which is a false refusal.
    const result = searchHitEvidenceId({
      file_path: 'src/a.ts',
      evidence_id: null,
      source_identity: identity,
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBe(idOf('src/a.ts'));
  });
});
