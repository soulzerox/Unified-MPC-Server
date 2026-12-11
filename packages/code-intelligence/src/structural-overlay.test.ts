import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import type { SourceStructuralRecord } from './structural-extractor.js';
import { mergeStructuralOverlay } from './structural-overlay.js';

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

function record(path: string, overrides: Partial<SourceStructuralRecord> = {}): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: `sha256:${'c'.repeat(64)}`,
    language: 'typescript',
    symbols: [],
    imports: [],
    ...overrides,
  };
}

describe('mergeStructuralOverlay (#131 §4)', () => {
  it('replaces changed paths with delta records and keeps untouched base records', async () => {
    const base = [record('a.ts'), record('b.ts'), record('c.ts')];
    const changed = record('b.ts', { fingerprint: `sha256:${'d'.repeat(64)}` });
    const merged = mergeStructuralOverlay({ base, delta: [changed], deletedPaths: [] });
    if (!merged.ok) throw new Error(merged.error.message);

    expect(merged.value.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(merged.value[1]).toBe(changed);
    expect(merged.value[0]).toBe(base[0]);
  });

  it('adds delta-only paths and removes tombstoned paths, output sorted by path', async () => {
    const merged = mergeStructuralOverlay({
      base: [record('z.ts'), record('a.ts'), record('gone.ts')],
      delta: [record('m.ts')],
      deletedPaths: ['gone.ts', 'never-existed.ts'],
    });
    if (!merged.ok) throw new Error(merged.error.message);

    expect(merged.value.map((entry) => entry.path)).toEqual(['a.ts', 'm.ts', 'z.ts']);
  });

  it('returns the base unchanged (sorted) when delta and tombstones are empty', async () => {
    const merged = mergeStructuralOverlay({
      base: [record('b.ts'), record('a.ts')],
      delta: [],
      deletedPaths: [],
    });
    if (!merged.ok) throw new Error(merged.error.message);

    expect(merged.value.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('refuses a delta record extracted under a different identity', async () => {
    const foreign = record('b.ts', { identity: { ...identity, commit_sha: 'e'.repeat(40) } });
    const merged = mergeStructuralOverlay({ base: [record('a.ts')], delta: [foreign], deletedPaths: [] });

    expect(merged.ok).toBe(false);
    if (!merged.ok) expect(merged.error.message).toContain('different identity');
  });

  it('refuses a base whose records disagree on identity', async () => {
    const merged = mergeStructuralOverlay({
      base: [record('a.ts'), record('b.ts', { identity: { ...identity, tree_oid: 'f'.repeat(40) } })],
      delta: [],
      deletedPaths: [],
    });

    expect(merged.ok).toBe(false);
    if (!merged.ok) expect(merged.error.message).toContain('different identity');
  });

  it('refuses a path that is both changed and deleted, and duplicate paths', async () => {
    const conflict = mergeStructuralOverlay({
      base: [record('a.ts')],
      delta: [record('a.ts')],
      deletedPaths: ['a.ts'],
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.message).toContain('both changed and deleted');

    const duplicate = mergeStructuralOverlay({
      base: [record('a.ts'), record('a.ts')],
      delta: [],
      deletedPaths: [],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error.message).toContain('appears twice');
  });

  it('refuses non-canonical and duplicated tombstone paths', async () => {
    const escaping = mergeStructuralOverlay({ base: [], delta: [], deletedPaths: ['../evil.ts'] });
    expect(escaping.ok).toBe(false);

    const duplicated = mergeStructuralOverlay({
      base: [],
      delta: [],
      deletedPaths: ['a.ts', 'a.ts'],
    });
    expect(duplicated.ok).toBe(false);
    if (!duplicated.ok) expect(duplicated.error.message).toContain('appears twice');
  });

  it('checks delta identity against the expected identity even with an empty base', async () => {
    const foreign = record('only.ts', { identity: { ...identity, commit_sha: 'e'.repeat(40) } });
    const refused = mergeStructuralOverlay({ identity, base: [], delta: [foreign], deletedPaths: [] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.message).toContain('different identity');

    const accepted = mergeStructuralOverlay({ identity, base: [], delta: [record('only.ts')], deletedPaths: [] });
    expect(accepted.ok).toBe(true);
  });

  it('accepts a delta-only view with no base records', async () => {
    const merged = mergeStructuralOverlay({
      base: [],
      delta: [record('only.ts')],
      deletedPaths: [],
    });
    if (!merged.ok) throw new Error(merged.error.message);

    expect(merged.value.map((entry) => entry.path)).toEqual(['only.ts']);
  });
});
