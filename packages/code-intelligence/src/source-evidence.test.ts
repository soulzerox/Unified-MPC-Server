import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  SOURCE_EVIDENCE_ID_VERSION,
  isCanonicalSourcePath,
  isSourceEvidenceId,
  sourceEvidenceId,
  sourceEvidenceRef,
  sourceEvidenceRefOfRecord,
} from './source-evidence.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const fingerprint = `sha256:${'1'.repeat(64)}`;

function idOf(path: string, overrides: Record<string, string> = {}): string {
  const computed = sourceEvidenceId({ ...identity, ...overrides }, path);
  if (!computed.ok) throw new Error(computed.error.message);
  return computed.value;
}

describe('source evidence id', () => {
  it('hashes exactly the encoding the module documents', async () => {
    // Recomputed here from the written format rather than from the module's own helper, so the
    // documented encoding is what the test proves. A consumer in another language follows this.
    // `v1` is a literal, not the constant: bumping the version without editing the doc and the
    // JSDoc must fail here instead of silently disagreeing with a non-TypeScript consumer.
    expect(SOURCE_EVIDENCE_ID_VERSION).toBe(1);
    const material = [
      'source-evidence',
      'v1',
      identity.repository_id,
      identity.manifest_id,
      identity.revision_id,
      identity.commit_sha,
      identity.tree_oid,
      identity.ref,
      'src/a.ts',
    ].join('\0');
    const expected = `sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`;
    expect(idOf('src/a.ts')).toBe(expected);
  });

  it('is stable for one file at one revision and differs for every identity field', async () => {
    const base = idOf('src/a.ts');
    expect(idOf('src/a.ts')).toBe(base);

    const fields = ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'] as const;
    for (const field of fields) {
      const changed = idOf('src/a.ts', { [field]: `${identity[field]}-other` });
      expect(changed, `${field} must be part of the id`).not.toBe(base);
    }
  });

  it('differs for two paths in the same tree', async () => {
    expect(idOf('src/a.ts')).not.toBe(idOf('src/b.ts'));
    // Not a prefix collision: `src/a` and `src/a/b` are different files, not the same one.
    expect(idOf('src/a')).not.toBe(idOf('src/a/b'));
  });

  it('refuses an identity field that carries the separator itself', async () => {
    // Without this check the two tuples below re-split the same material and collide.
    const withNul = sourceEvidenceId({ ...identity, tree_oid: 'e\0f', ref: 'g' }, 'src/a.ts');
    const shifted = sourceEvidenceId({ ...identity, tree_oid: 'e', ref: 'f\0g' }, 'src/a.ts');
    for (const refused of [withNul, shifted]) {
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('is not confused by a field that shifts bytes between neighbours', async () => {
    // `manifest_id` ends where `revision_id` begins in the material, so a naive concatenation
    // without a separator would let these two tuples collide.
    const left = idOf('src/a.ts', { manifest_id: 'ab', revision_id: 'c' });
    const right = idOf('src/a.ts', { manifest_id: 'a', revision_id: 'bc' });
    expect(left).not.toBe(right);
  });

  it('refuses an identity with a missing or empty field instead of defaulting it', async () => {
    for (const field of ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'] as const) {
      const refused = sourceEvidenceId({ ...identity, [field]: '' }, 'src/a.ts');
      expect(refused, `${field} must be required`).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      if (refused.ok) throw new Error('unreachable');
      expect(refused.error.message).toContain(field);
    }
  });

  it('refuses a path that is not repo-relative and canonical', async () => {
    for (const path of ['', '/src/a.ts', 'src/../a.ts', './a.ts', 'src//a.ts', 'src/a.ts/', 'src\\a.ts', 'src/a\0.ts', 'C:/repo/src/a.ts', 'c:a.ts', 'C:foo', 'a:b']) {
      expect(isCanonicalSourcePath(path), path).toBe(false);
      expect(sourceEvidenceId(identity, path)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(isCanonicalSourcePath('src/a.ts')).toBe(true);
    expect(isCanonicalSourcePath('LICENSE')).toBe(true);
    // Only the first segment is checked, so a colon deeper in the path is an ordinary file name.
    expect(isCanonicalSourcePath('src/c:a.ts')).toBe(true);
    expect(isCanonicalSourcePath('src/x/c:')).toBe(true);
  });

  it('hashes the path as UTF-8 bytes with no normalization', async () => {
    // A producer that normalizes, or that hashes UTF-16, disagrees with this module on these two
    // paths — which is why the encoding block states the rule.
    const nfc = idOf('src/caf\u00e9.ts');
    const nfd = idOf('src/cafe\u0301.ts');
    expect(nfc).not.toBe(nfd);

    const material = [
      'source-evidence', 'v1',
      identity.repository_id, identity.manifest_id, identity.revision_id,
      identity.commit_sha, identity.tree_oid, identity.ref,
      'src/caf\u00e9.ts',
    ].join('\0');
    expect(nfc).toBe(`sha256:${createHash('sha256').update(Buffer.from(material, 'utf8')).digest('hex')}`);
  });

  it('returns a reference whose identity is the snapshot it hashed', async () => {
    // `sourceEvidenceRef` must not hand back the caller's live object: a ref whose `identity`
    // re-reads as something else would break the equality the module exists for.
    let reads = 0;
    const shifty = {
      ...identity,
      get tree_oid(): string {
        reads += 1;
        return reads === 1 ? identity.tree_oid : 'e\0f';
      },
    };
    const ref = sourceEvidenceRef(shifty, 'src/a.ts', fingerprint);
    if (!ref.ok) throw new Error(ref.error.message);
    expect(ref.value.identity.tree_oid).toBe(identity.tree_oid);
    expect(ref.value.evidenceId).toBe(idOf('src/a.ts'));
  });

  it('hashes the value it validated, not a second read of the field', async () => {
    // An accessor that answers cleanly once and then hands back a NUL would otherwise pass the
    // checks and hash the collision they exist to prevent.
    let reads = 0;
    const shifty = {
      ...identity,
      get tree_oid(): string {
        reads += 1;
        return reads === 1 ? identity.tree_oid : 'e\0f';
      },
    };
    const refused = sourceEvidenceId(shifty, 'src/a.ts');
    // Either it refuses, or it hashes the clean value it validated; it must never hash the NUL.
    if (refused.ok) {
      expect(refused.value).toBe(idOf('src/a.ts'));
    } else {
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('rejects a value that is not an evidence id', async () => {
    expect(isSourceEvidenceId(idOf('src/a.ts'))).toBe(true);
    expect(isSourceEvidenceId('sha1:abc')).toBe(false);
    expect(isSourceEvidenceId(`sha256:${'A'.repeat(64)}`)).toBe(false);
    expect(isSourceEvidenceId(undefined)).toBe(false);
  });
});

describe('source evidence reference', () => {
  it('carries the id and the content proof together', async () => {
    const ref = sourceEvidenceRef(identity, 'src/a.ts', fingerprint);
    if (!ref.ok) throw new Error(ref.error.message);
    expect(ref.value).toEqual({
      evidenceId: idOf('src/a.ts'),
      identity,
      path: 'src/a.ts',
      fingerprint,
    });
  });

  it('refuses a fingerprint a consumer could not verify', async () => {
    for (const bad of ['1'.repeat(64), 'sha256:xyz', `md5:${'1'.repeat(32)}`, '']) {
      expect(sourceEvidenceRef(identity, 'src/a.ts', bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('gives a stored record and a semantic hit the same id for the same file', async () => {
    const record = { identity, path: 'src/a.ts', fingerprint };
    const fromRecord = sourceEvidenceRefOfRecord(record);
    if (!fromRecord.ok) throw new Error(fromRecord.error.message);

    // A Thai-RAG hit only knows the path it indexed plus the revision it was indexed under; the
    // shared id is what lets a consumer say "same file" without comparing path strings.
    const hit = { file_path: 'src/a.ts', indexedIdentity: identity };
    const fromHit = sourceEvidenceRef(hit.indexedIdentity, hit.file_path, fingerprint);
    if (!fromHit.ok) throw new Error(fromHit.error.message);

    expect(fromHit.value.evidenceId).toBe(fromRecord.value.evidenceId);

    const otherRevision = sourceEvidenceRef({ ...identity, revision_id: 'revision-2' }, 'src/a.ts', fingerprint);
    if (!otherRevision.ok) throw new Error(otherRevision.error.message);
    expect(otherRevision.value.evidenceId).not.toBe(fromRecord.value.evidenceId);
  });

  it('fails closed on a record the record store accepted but an id cannot name', async () => {
    // The store's validator refuses only a platform-absolute path and empty, `.` or `..`
    // segments, so it stores a backslash path and a NUL-bearing identity field. Naming those
    // would make the encoding ambiguous, so the id refuses instead of guessing.
    for (const record of [
      { identity, path: 'a\\b.ts', fingerprint },
      { identity: { ...identity, tree_oid: 'e\0f' }, path: 'src/a.ts', fingerprint },
    ]) {
      expect(sourceEvidenceRefOfRecord(record)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });
});
