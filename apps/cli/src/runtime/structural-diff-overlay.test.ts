import { describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, ok, type Result } from '@unified-mpc/domain';

import type {
  SourceStructuralRecord,
  StructuralGeneration,
  StructuralRecordStore,
} from '@unified-mpc/code-intelligence';
import { structuralGenerationId } from '@unified-mpc/code-intelligence';
import { runStructuralImpact } from './structural-impact.js';
import { runStructuralReview } from './structural-review.js';
import type { ResolvedStructuralOverlayDelta } from './structural-overlay-delta.js';

const baseIdentity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision-base',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/base',
};

const headIdentity: CanonicalSourceIdentity = {
  ...baseIdentity,
  revision_id: 'revision-head',
  commit_sha: 'e'.repeat(40),
  ref: 'refs/heads/main',
};

function record(
  identity: CanonicalSourceIdentity,
  path: string,
  names: readonly string[],
  fingerprintChar: string,
): SourceStructuralRecord {
  return {
    path,
    identity,
    fingerprint: `sha256:${fingerprintChar.repeat(64)}`,
    language: 'typescript',
    symbols: names.map((name, index) => ({
      name,
      kind: 'function' as const,
      container: '',
      exported: true,
      startLine: index + 1,
      endLine: index + 2,
    })),
    imports: [],
    calls: [],
  };
}

function fakeStore(byCommit: Readonly<Record<string, readonly SourceStructuralRecord[]>>): StructuralRecordStore {
  const generationFor = (identity: CanonicalSourceIdentity): StructuralGeneration => ({
    identity,
    generationId: structuralGenerationId(identity),
    schemaVersion: 1,
    writtenAt: '2026-12-03T00:00:00.000Z',
    fileCount: byCommit[identity.commit_sha]?.length ?? 0,
  });
  return {
    async writeGeneration(): Promise<Result<never>> {
      return err(appError('INVALID_INPUT', 'unused'));
    },
    async readEvidence(input): Promise<Result<{ generation: StructuralGeneration; records: readonly SourceStructuralRecord[] }>> {
      return ok({ generation: generationFor(input.identity), records: byCommit[input.identity.commit_sha] ?? [] });
    },
    async listGenerations(): Promise<Result<readonly StructuralGeneration[]>> {
      return ok([]);
    },
    async hasGeneration(): Promise<Result<boolean>> {
      return ok(false);
    },
  };
}

const baseRecords = [record(baseIdentity, 'src/a.ts', ['alpha'], '1')];
const headRecords = [record(headIdentity, 'src/a.ts', ['alpha'], '1')];

function overlayWith(deltaRecord: SourceStructuralRecord): ResolvedStructuralOverlayDelta {
  return { delta: [deltaRecord], deletedPaths: [] };
}

describe('structural diff overlays (#131 §4 step 2c)', () => {
  it('impact sees the goal delta on the head side only', async () => {
    const store = fakeStore({
      [baseIdentity.commit_sha]: baseRecords,
      [headIdentity.commit_sha]: headRecords,
    });
    const delta = record(headIdentity, 'src/a.ts', ['alpha', 'gamma'], '2');

    const plain = await runStructuralImpact({ store, base: baseIdentity, head: headIdentity, limit: 10 });
    if (!plain.ok) throw new Error(plain.error.message);
    expect(plain.value.changeSet.changes).toEqual([]);

    const overlaid = await runStructuralImpact({
      store,
      base: baseIdentity,
      head: headIdentity,
      limit: 10,
      headOverlay: overlayWith(delta),
    });
    if (!overlaid.ok) throw new Error(overlaid.error.message);
    expect(overlaid.value.changeSet.changes.map((change) => change.path)).toEqual(['src/a.ts']);
    expect(overlaid.value.impact.targets.map((target) => target.path)).toEqual(['src/a.ts']);
  });

  it('review sees the goal delta on the head side', async () => {
    const store = fakeStore({
      [baseIdentity.commit_sha]: baseRecords,
      [headIdentity.commit_sha]: headRecords,
    });
    const delta = record(headIdentity, 'src/a.ts', ['alpha', 'gamma'], '2');

    const result = await runStructuralReview({
      store,
      base: baseIdentity,
      head: headIdentity,
      limit: 10,
      headOverlay: overlayWith(delta),
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.changeSet.changes.map((change) => change.path)).toEqual(['src/a.ts']);
  });

  it('refuses a head overlay extracted under a different identity', async () => {
    const store = fakeStore({
      [baseIdentity.commit_sha]: baseRecords,
      [headIdentity.commit_sha]: headRecords,
    });
    const foreign = record(baseIdentity, 'src/a.ts', ['alpha', 'gamma'], '2');

    const result = await runStructuralImpact({
      store,
      base: baseIdentity,
      head: headIdentity,
      limit: 10,
      headOverlay: overlayWith(foreign),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('different identity');
  });
});
