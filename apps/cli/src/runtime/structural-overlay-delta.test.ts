import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { GoalOverlayStore } from '@unified-mpc/workspace';

import { structuralOverlayDelta } from './structural-overlay-delta.js';

const roots: string[] = [];

afterEach(async (): Promise<void> => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: `man:v1:${'c'.repeat(64)}`,
  revision_id: 'revision-1',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

const GOAL_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

async function fixture(): Promise<{ rootPath: string; overlays: GoalOverlayStore }> {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'overlay-delta-root-'));
  const canonicalRoot = await mkdtemp(path.join(os.tmpdir(), 'overlay-delta-canonical-'));
  roots.push(rootPath, canonicalRoot);
  return { rootPath, overlays: new GoalOverlayStore(canonicalRoot) };
}

async function writeChanged(
  rootPath: string,
  overlays: GoalOverlayStore,
  relativePath: string,
  contents: string,
  kind: 'modified' | 'added' = 'modified',
): Promise<void> {
  await mkdir(path.dirname(path.join(rootPath, relativePath)), { recursive: true });
  await writeFile(path.join(rootPath, relativePath), contents, 'utf8');
  const contentHash = createHash('sha256').update(contents, 'utf8').digest('hex');
  await overlays.upsert(GOAL_WORKSPACE_ID, { path: relativePath, kind, contentHash });
}

async function createOverlay(overlays: GoalOverlayStore): Promise<void> {
  await overlays.create(GOAL_WORKSPACE_ID, {
    baseCommitSha: identity.commit_sha,
    baseTreeOid: identity.tree_oid,
    baseManifestId: identity.manifest_id,
  });
}

describe('structuralOverlayDelta (#131 §4 step 2b)', () => {
  it('returns null when the workspace has no overlay', async () => {
    const { rootPath, overlays } = await fixture();
    const result = await structuralOverlayDelta({ overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity });
    expect(result).toEqual({ ok: true, value: null });
  });

  it('extracts changed files as delta and deleted entries as tombstones', async () => {
    const { rootPath, overlays } = await fixture();
    await createOverlay(overlays);
    await writeChanged(rootPath, overlays, 'src/changed.ts', 'export function fresh(): void {}\n');
    await overlays.upsert(GOAL_WORKSPACE_ID, { path: 'src/gone.ts', kind: 'deleted', contentHash: null });
    // Non-source changes are not structural evidence and are ignored.
    await writeChanged(rootPath, overlays, 'notes.md', '# hello\n', 'added');

    const result = await structuralOverlayDelta({ overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value?.deletedPaths).toEqual(['src/gone.ts']);
    expect(result.value?.delta.map((entry) => entry.path)).toEqual(['src/changed.ts']);
    expect(result.value?.delta[0]?.symbols.map((symbol) => symbol.name)).toEqual(['fresh']);
    expect(result.value?.delta[0]?.symbols[0]?.evidenceId).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('refuses when live bytes no longer match the overlay content hash', async () => {
    const { rootPath, overlays } = await fixture();
    await createOverlay(overlays);
    await writeChanged(rootPath, overlays, 'src/changed.ts', 'export function v1(): void {}\n');
    // Edited after the overlay synced: the fence must refuse, not extract stale bytes.
    await writeFile(path.join(rootPath, 'src/changed.ts'), 'export function v2(): void {}\n', 'utf8');

    const result = await structuralOverlayDelta({ overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('no longer matches its overlay content hash');
  });

  it('refuses when the overlay base does not match the resolved identity', async () => {
    const { rootPath, overlays } = await fixture();
    await overlays.create(GOAL_WORKSPACE_ID, {
      baseCommitSha: 'f'.repeat(40),
      baseTreeOid: identity.tree_oid,
      baseManifestId: identity.manifest_id,
    });

    const result = await structuralOverlayDelta({ overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('does not match the resolved identity');
      // Diff sites read this reason to skip the overlay for explicit other-ref heads.
      expect(result.error.details).toMatchObject({ reason: 'overlay_base_mismatch' });
    }
  });

  it('tombstones a secret-bearing changed file instead of extracting it', async () => {
    const { rootPath, overlays } = await fixture();
    await createOverlay(overlays);
    await writeChanged(rootPath, overlays, 'src/keys.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');

    const result = await structuralOverlayDelta({ overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value?.delta).toEqual([]);
    expect(result.value?.deletedPaths).toEqual(['src/keys.ts']);
  });

  it('admits a suppressed secret-bearing changed file to the delta (#137)', async () => {
    const { rootPath, overlays } = await fixture();
    await createOverlay(overlays);
    await writeChanged(rootPath, overlays, 'docs/example.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\nexport function sample(): void {}\n');

    const result = await structuralOverlayDelta({
      overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity,
      secretSuppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value?.deletedPaths).toEqual([]);
    expect(result.value?.delta.map((entry) => entry.path)).toEqual(['docs/example.ts']);
  });

  it('still tombstones when the suppression names a different kind (#137)', async () => {
    const { rootPath, overlays } = await fixture();
    await createOverlay(overlays);
    await writeChanged(rootPath, overlays, 'docs/example.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');

    const result = await structuralOverlayDelta({
      overlays, goalWorkspaceId: GOAL_WORKSPACE_ID, rootPath, identity,
      secretSuppressions: [{ path: 'docs/example.ts', kinds: ['github-token'] }],
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value?.delta).toEqual([]);
    expect(result.value?.deletedPaths).toEqual(['docs/example.ts']);
  });
});
