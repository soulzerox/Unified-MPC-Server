import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { appError, err, type Result } from '@unified-mpc/domain';
import { nodeErrorCode } from '@unified-mpc/filesystem';
import { classifyLegacyExtensionAncestor, classifyLegacyExtensionPath, type LegacyExtensionPathMatch } from '@unified-mpc/shared';
import type { ResolvedWorkspacePath } from '@unified-mpc/workspace';

export type LegacyExtensionMutationAction = 'install' | 'remove';

export interface LegacyExtensionMutationOptions {
  /** `client-local` is the explicit non-canonical escape hatch and requires userConfirmed. */
  readonly extensionScope?: 'unified' | 'client-local';
  readonly userConfirmed?: boolean;
}

interface LegacyExtensionActor {
  readonly clientId: string;
  readonly clientName: string;
  readonly sessionId?: string;
}

export interface LegacyExtensionGuardOptions {
  /** Directory transfers/deletes also guard strict ancestors of legacy roots. */
  readonly includeAncestors?: boolean;
}

export async function legacyExtensionMutationBlock(
  actor: LegacyExtensionActor,
  resolved: Pick<ResolvedWorkspacePath, 'relativePath' | 'absolutePath' | 'realPath' | 'outsideWorkspace'>,
  action: LegacyExtensionMutationAction,
  request: LegacyExtensionMutationOptions,
  options: LegacyExtensionGuardOptions = {},
): Promise<Result<never> | undefined> {
  const match = await findLegacyExtensionMatch(resolved, options.includeAncestors === true);
  if (match === undefined) return undefined;
  const canonicalOperation = `extensions.${match.kind}.${action}`;
  const extensionLabel = match.kind === 'skill' ? 'Skill' : 'MCP';
  const requestedPath = resolved.outsideWorkspace === true
    ? resolved.realPath ?? resolved.absolutePath
    : resolved.relativePath;
  const details = {
    reason: 'legacy-extension-path-mutation',
    extensionKind: match.kind,
    client: match.client,
    requestedPath,
    canonicalOperation,
    escapeHatch: {
      extensionScope: 'client-local',
      requiresUserConfirmed: true,
    },
    origin: {
      clientId: actor.clientId,
      clientName: actor.clientName,
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId }),
    },
  } as const;
  if (request.extensionScope === 'client-local') {
    if (request.userConfirmed === true) return undefined;
    return err(appError(
      'PERMISSION_REQUIRED',
      `Client-local ${extensionLabel} mutation requires explicit human confirmation; prefer canonical Unified ${canonicalOperation}`,
      false,
      details,
    ));
  }
  return err(appError(
    'PERMISSION_DENIED',
    `Direct ${extensionLabel} mutation in legacy ${match.client} path is blocked; use canonical Unified ${canonicalOperation}`,
    false,
    details,
  ));
}

async function findLegacyExtensionMatch(
  resolved: Pick<ResolvedWorkspacePath, 'relativePath' | 'absolutePath' | 'realPath' | 'outsideWorkspace'>,
  includeAncestors: boolean,
): Promise<LegacyExtensionPathMatch | undefined> {
  const candidates = new Set<string>([resolved.relativePath, resolved.realPath ?? resolved.absolutePath]);
  if (resolved.realPath === undefined) {
    const canonical = await realpathForMissingTarget(resolved.absolutePath);
    if (canonical !== undefined) candidates.add(canonical);
  }
  for (const candidate of candidates) {
    const match = classifyLegacyExtensionPath(candidate)
      ?? (includeAncestors ? classifyLegacyExtensionAncestor(candidate) : undefined);
    if (match !== undefined) return match;
  }
  return undefined;
}

/**
 * New targets have no realPath from WorkspacePathGuard, so resolve the nearest
 * existing ancestor to catch symlinked directories pointing at legacy roots.
 */
async function realpathForMissingTarget(absolutePath: string): Promise<string | undefined> {
  const missing: string[] = [];
  let current = absolutePath;
  while (true) {
    try {
      await lstat(current);
      try {
        return path.join(await realpath(current), ...missing);
      } catch {
        return undefined;
      }
    } catch (error: unknown) {
      if (nodeErrorCode(error) !== 'ENOENT') return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}
