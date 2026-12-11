import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import {
  STRUCTURAL_SOURCE_EXTENSION,
  applyStructuralSecretGate,
  applyStructuralSizeGate,
  extractStructuralRecords,
  type SecretSuppression,
  type SourceStructuralRecord,
} from '@unified-mpc/code-intelligence';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import type { GoalOverlayStore } from '@unified-mpc/workspace';

/**
 * Goal-worktree overlay delta extraction (#131 §4, wiring step 2b).
 *
 * Reads a goal workspace's GoalOverlayStore entries and resolves them into the
 * `{delta, deletedPaths}` pair `runStructuralQuery` merges over the shared base
 * generation (#1220/#1221). Every entry is fenced before use:
 *
 * - the overlay's recorded base must match the resolved identity (commit, tree,
 *   manifest) — a moved ref makes the overlay stale, and a stale overlay must
 *   never be read as current, so the query refuses instead of silently
 *   answering from the base;
 * - each changed entry's live bytes must hash to the entry's content hash, and
 *   each extracted record's fingerprint must still equal it after extraction —
 *   a file edited after the overlay synced (or between the check and the
 *   extraction read) refuses the overlay rather than joining the view.
 *
 * Changed files pass the same size and secret gates as a generation build,
 * including the same path-scoped secret suppressions (#137), so a suppressed
 * false positive is admitted here exactly as in the base generation;
 * gated-out files (oversize, secret-bearing) become tombstones, because the
 * base record would otherwise keep answering for bytes the worktree no longer
 * has. Non-source changed files are not structural evidence and are ignored
 * (their deletion, when renamed away from a source path, arrives as its own
 * deleted entry). Returns `null` when the workspace has no overlay at all.
 */
export interface ResolvedStructuralOverlayDelta {
  readonly delta: readonly SourceStructuralRecord[];
  readonly deletedPaths: readonly string[];
}

function stale(message: string, reason?: string): Result<never> {
  return err(appError('INVALID_INPUT', `structural overlay refused: ${message}`, false, reason === undefined ? undefined : { reason }));
}

function normalizeOverlayPath(entryPath: string): string {
  return path.posix.normalize(entryPath);
}

export async function structuralOverlayDelta(input: {
  readonly overlays: GoalOverlayStore;
  readonly goalWorkspaceId: string;
  readonly rootPath: string;
  readonly identity: CanonicalSourceIdentity;
  /** Path-scoped secret suppressions (#137), same entries the build gate receives; absent means none. */
  readonly secretSuppressions?: readonly SecretSuppression[];
}): Promise<Result<ResolvedStructuralOverlayDelta | null>> {
  let overlay;
  try {
    overlay = await input.overlays.read(input.goalWorkspaceId, { strict: true });
  } catch (error) {
    return stale(`goal overlay ${input.goalWorkspaceId} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (overlay === null) return ok(null);
  if (overlay.baseCommitSha !== input.identity.commit_sha
    || overlay.baseTreeOid !== input.identity.tree_oid
    || overlay.baseManifestId !== input.identity.manifest_id) {
    return stale(`overlay base (${overlay.baseCommitSha}/${overlay.baseTreeOid}/${overlay.baseManifestId}) does not match the resolved identity (${input.identity.commit_sha}/${input.identity.tree_oid}/${input.identity.manifest_id})`, 'overlay_base_mismatch');
  }

  const deletedPaths = new Set<string>();
  const changed: { readonly path: string; readonly contentHash: string }[] = [];
  for (const entry of overlay.entries) {
    const entryPath = normalizeOverlayPath(entry.path);
    if (entry.kind === 'deleted' || entry.contentHash === null) {
      deletedPaths.add(entryPath);
      continue;
    }
    if (!STRUCTURAL_SOURCE_EXTENSION.test(entryPath)) continue;
    changed.push({ path: entryPath, contentHash: entry.contentHash.toLowerCase() });
  }
  if (changed.length === 0) {
    return ok({ delta: [], deletedPaths: [...deletedPaths].sort() });
  }

  const realRoot = await realpath(input.rootPath).catch(() => undefined);
  if (realRoot === undefined) return stale(`worktree root ${input.rootPath} is not readable`);
  const expectedHash = new Map<string, string>();
  for (const entry of changed) {
    if (expectedHash.has(entry.path)) return stale(`overlay entry ${entry.path} appears twice`);
    const real = await realpath(path.resolve(input.rootPath, entry.path)).catch(() => undefined);
    if (real === undefined || !(real === realRoot || real.startsWith(`${realRoot}${path.sep}`))) {
      return stale(`changed file ${entry.path} is missing or escapes the worktree`);
    }
    const bytes = await readFile(real).catch(() => undefined);
    if (bytes === undefined) return stale(`changed file ${entry.path} is unreadable`);
    // Overlay content hashes are bare 64-hex (no `sha256:` prefix, unlike record fingerprints).
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== entry.contentHash) {
      return stale(`changed file ${entry.path} no longer matches its overlay content hash`);
    }
    expectedHash.set(entry.path, entry.contentHash);
  }

  const sizeGated = await applyStructuralSizeGate({
    repositoryRoot: input.rootPath,
    files: changed.map((entry) => entry.path),
  });
  for (const skipped of sizeGated.skippedPaths) deletedPaths.add(skipped);
  const secretGated = await applyStructuralSecretGate({
    repositoryRoot: input.rootPath,
    files: sizeGated.files,
    ...(input.secretSuppressions === undefined ? {} : { secretSuppressions: input.secretSuppressions }),
  });
  for (const skipped of secretGated.skippedPaths) deletedPaths.add(skipped);

  const extracted = await extractStructuralRecords({
    repositoryRoot: input.rootPath,
    identity: input.identity,
    files: secretGated.files,
  });
  if (!extracted.ok) return extracted;
  for (const record of extracted.value) {
    const expected = expectedHash.get(record.path);
    if (expected === undefined || record.fingerprint !== `sha256:${expected}`) {
      return stale(`extracted record ${record.path} no longer matches its overlay content hash`);
    }
  }
  return ok({ delta: extracted.value, deletedPaths: [...deletedPaths].sort() });
}
