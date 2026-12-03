import path from 'node:path';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import {
  CanonicalManifestStore,
  CanonicalRefStore,
  GoalOverlayStore,
  resolveCanonicalSourceIdentity,
} from '@unified-mpc/workspace';
import { assertStorageIdentitySafe } from '@unified-mpc/storage';
import { resolveDataPath as resolveDataPathFromShared } from '@unified-mpc/shared';
import { resolveGoalRepositoryIds } from './canonical-git-source.js';

/**
 * Slice 33 of the Code Intelligence subsystem (#131): one identity resolution
 * path for `code query` and the MCP `code_query` port.
 *
 * This lives outside `index.ts` because `stdio-mcp-runtime.ts` is imported by
 * `index.ts`; importing the helper from `index.ts` would close a cycle.
 *
 * Resolved from the promoted canonical ref, never guessed from `HEAD`: the
 * store refuses a generation for an identity the canonical stores do not
 * describe, and `indexStructuralWorkspace` refuses a checkout whose `HEAD` is
 * not that commit. An unpromoted checkout is a refusal naming the reason, not
 * an empty generation.
 */
export async function resolveStructuralIdentity(root: string, ref: string): Promise<Result<CanonicalSourceIdentity>> {
  const dataPath = resolveDataPathFromShared();
  assertStorageIdentitySafe(dataPath);
  const storeRoot = path.join(dataPath, 'canonical');
  try {
    const resolution = await resolveCanonicalSourceIdentity(
      {
        refs: new CanonicalRefStore(storeRoot),
        manifests: new CanonicalManifestStore(storeRoot),
        overlays: new GoalOverlayStore(storeRoot),
      },
      {
        canonicalRef: ref,
        expectedRepositoryIds: await resolveGoalRepositoryIds(root),
        goal: null,
      },
    );
    if (resolution.status === 'bound') return ok(resolution.identity);
    if (resolution.status === 'absent') {
      return err(appError(
        'INVALID_INPUT',
        `no canonical ref ${ref} for this checkout (${resolution.reason}); promote it with \`unified-mpc index revision advance\``,
      ));
    }
    return err(appError('INVALID_INPUT', `this Goal workspace is not admitted to ${ref}: ${resolution.reason}`));
  } catch (error) {
    return err(appError('INVALID_INPUT', error instanceof Error ? error.message : String(error)));
  }
}
