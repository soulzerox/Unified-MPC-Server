import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appError, err, isTraceId, ok, type Result } from '@unified-mpc/domain';
import { CanonicalExtensionRegistry } from './canonical-extension-registry.js';
import { legacySkillClientForSource, SkillCatalog } from './skill-catalog.js';
import type {
  InstallExtensionScope,
  InstallScope,
  InstallTarget,
  InstallerLegacyAuditOutcome,
  InstallerLegacyAuditSink,
} from './installer.js';
import { McpConfigLoader, stripJsonComments } from './mcp-config-loader.js';
import { resolveCodexHome, writeAtomic } from './ide-sync.js';
import type { McpSessionManager } from './mcp-session-manager.js';
import { withConfigMutationTransaction } from './config-mutation-lock.js';
import { DEFAULT_EXTENSIONS_SETTINGS, type ExtensionsSettings } from './types.js';

export interface PruneSkillInput {
  readonly name: string;
  readonly targets?: readonly InstallTarget[];
  readonly scope?: InstallScope;
  readonly workspaceRoot?: string;
  /** Canonical Skill directory resolved by the caller when the managed layout is not name-keyed (for example a promoted migration hash directory). */
  readonly canonicalDirectory?: string;
  /** `client-local` is the explicit non-canonical escape hatch for legacy targets and requires userConfirmed. */
  readonly extensionScope?: InstallExtensionScope;
  readonly userConfirmed?: boolean;
  /** Bounded W3C trace id forwarded to legacy removal audit metadata (#136). */
  readonly traceId?: string;
}

export interface LegacySkillDuplicate {
  /** Legacy client that owns the copy (`cursor`, `claude`, `agents`, `omp`, `github`, `opencode`, `antigravity`, `cline`, `codex`). */
  readonly client: string;
  readonly scope: InstallScope;
  readonly path: string;
}

export interface PruneSkillResult {
  readonly name: string;
  readonly removedPaths: readonly string[];
  /** Legacy client copies still present after pruning (#75 uninstall diagnostics, read-only report). */
  readonly legacyDuplicates: readonly LegacySkillDuplicate[];
}

export interface PruneServerInput {
  readonly name: string;
  readonly targets?: readonly InstallTarget[];
  readonly scope?: InstallScope;
  readonly workspaceRoot?: string;
  readonly purgeDataDirs?: readonly string[];
  /** `client-local` is the explicit non-canonical escape hatch for legacy targets and requires userConfirmed. */
  readonly extensionScope?: InstallExtensionScope;
  readonly userConfirmed?: boolean;
  /** Bounded W3C trace id forwarded to legacy removal audit metadata (#136). */
  readonly traceId?: string;
}

export interface LegacyServerDuplicate {
  readonly source: string;
  readonly scope: InstallScope;
  readonly path: string;
}

export interface PruneServerResult {
  readonly name: string;
  readonly updatedConfigFiles: readonly string[];
  readonly processTerminated: boolean;
  readonly removedPaths: readonly string[];
  readonly recoveryStatus: 'completed';
  readonly recoveryIds: readonly string[];
  /** Legacy client MCP configs still declaring the removed server name (#75 uninstall diagnostics, read-only report). */
  readonly legacyDuplicates: readonly LegacyServerDuplicate[];
}

export interface PrunerServiceOptions {
  readonly homeDir?: string;
  readonly appDataDir?: string;
  readonly workspaceRoot?: string;
  readonly dataDir?: string;
  /** Recovery Center workspace identity for workspace-scoped server pruning. */
  readonly workspaceId?: string;
  readonly sessionManager?: McpSessionManager;
  readonly recoveryTrashRoot?: string;
  readonly settings?: ExtensionsSettings;
  /** Records pruner legacy-target guard decisions and client-local escape-hatch provenance (#75). */
  readonly legacyExtensionAudit?: InstallerLegacyAuditSink;
  /** Actor recorded as the origin of pruner legacy-target guard decisions. */
  readonly legacyExtensionActor?: {
    readonly clientId: string;
    readonly clientName: string;
    readonly sessionId?: string;
  };
}

const ALL_TARGETS: readonly InstallTarget[] = [
  'antigravity',
  'cline',
  'cursor',
  'claude',
  'opencode',
  'codex',
];
const SUPPORTED_TARGETS: readonly InstallTarget[] = ['unified-mpc', ...ALL_TARGETS, 'all'];

function validateTargets(targets: readonly InstallTarget[] | undefined): ReturnType<typeof appError> | undefined {
  if (!targets || targets.length === 0) return appError('INVALID_INPUT', 'At least one target must be specified');
  const supported = new Set<string>(SUPPORTED_TARGETS);
  const invalid = [...new Set(targets.filter((target) => !supported.has(target)))];
  if (invalid.length === 0) return undefined;
  return appError(
    'UNSUPPORTED_TARGET',
    `Unsupported target(s): ${invalid.join(', ')}. Supported targets: ${SUPPORTED_TARGETS.join(', ')}`,
    false,
    { invalidTargets: invalid.join(', '), supportedTargets: SUPPORTED_TARGETS.join(', ') },
  );
}

export class PrunerService {
  private readonly home: string;
  private readonly codexHome: string;
  private readonly appData: string;
  private readonly workspace: string | undefined;
  private readonly dataDir: string;
  private readonly workspaceId: string | undefined;
  private readonly sessionManager: McpSessionManager | undefined;
  private readonly recoveryTrashRoot: string;
  private readonly settings: ExtensionsSettings;
  private readonly legacyExtensionAudit: InstallerLegacyAuditSink | undefined;
  private readonly legacyExtensionActor: {
    readonly clientId: string;
    readonly clientName: string;
    readonly sessionId?: string;
  };

  public constructor(options: PrunerServiceOptions = {}) {
    this.home = options.homeDir ?? os.homedir();
    this.codexHome = resolveCodexHome(this.home, options.homeDir);
    this.appData = options.appDataDir?.trim() ?? path.join(this.home, '.config');
    this.workspace = options.workspaceRoot?.trim() || undefined;
    this.dataDir = options.dataDir?.trim() ?? path.join(this.home, '.local', 'share', 'unified-mpc');
    this.workspaceId = options.workspaceId?.trim();
    this.sessionManager = options.sessionManager;
    this.recoveryTrashRoot = options.recoveryTrashRoot ?? path.join(this.home, '.unified-mpc', 'recovery-trash');
    this.settings = options.settings ?? DEFAULT_EXTENSIONS_SETTINGS;
    this.legacyExtensionAudit = options.legacyExtensionAudit;
    this.legacyExtensionActor = options.legacyExtensionActor ?? {
      clientId: 'pruner',
      clientName: 'Unified-MPC Pruner',
    };
  }

  /**
   * Legacy client targets (Cursor, Cline, Claude, Codex, Antigravity, OpenCode)
   * delete directly under client-owned paths, so they require the explicit
   * `client-local` escape hatch with human confirmation (#75). Canonical
   * `unified-mpc` targets stay unguarded.
   */
  private async clientLocalRemoveBlock(input: {
    readonly kind: 'skill' | 'mcp';
    readonly targets: readonly InstallTarget[];
    readonly scope: InstallScope;
    readonly workspaceRoot: string | undefined;
    readonly name: string;
    readonly extensionScope: InstallExtensionScope | undefined;
    readonly userConfirmed: boolean;
    readonly traceId?: string;
  }): Promise<Result<never> | undefined> {
    const legacyTargets = this.expandTargets(input.targets).filter((target) => target !== 'unified-mpc');
    if (legacyTargets.length === 0) return undefined;
    const extensionLabel = input.kind === 'skill' ? 'Skill' : 'MCP server';
    const canonicalOperation = `extensions.${input.kind}.remove`;
    const extensionScope = input.extensionScope;
    const confirmed = extensionScope === 'client-local' && input.userConfirmed;
    const outcome: InstallerLegacyAuditOutcome = confirmed
      ? 'client_local_allowed'
      : extensionScope === 'client-local'
        ? 'confirmation_required'
        : 'blocked';
    const startedAt = Date.now();
    let denial: Result<never> | undefined;
    for (const target of legacyTargets) {
      const requestedPath = input.kind === 'skill'
        ? this.skillTargetDirectory(target, input.scope, input.name, input.workspaceRoot)
        : this.serverTargetConfigFile(target, input.scope, input.workspaceRoot);
      if (requestedPath === undefined) continue;
      const details = {
        reason: 'legacy-extension-path-mutation',
        extensionKind: input.kind,
        client: target,
        requestedPath,
        canonicalOperation,
        escapeHatch: {
          extensionScope: 'client-local',
          requiresUserConfirmed: true,
        },
      } as const;
      const auditRecorded = this.legacyExtensionAudit === undefined
        ? false
        : await this.legacyExtensionAudit.recordLegacyExtensionMutation({
          actorId: this.legacyExtensionActor.clientId,
          actorName: this.legacyExtensionActor.clientName,
          ...(this.legacyExtensionActor.sessionId === undefined ? {} : { sessionId: this.legacyExtensionActor.sessionId }),
          extensionKind: input.kind,
          client: target,
          operation: 'remove',
          requestedPath,
          canonicalOperation,
          outcome,
          ...(extensionScope === undefined ? {} : { extensionScope }),
          userConfirmed: input.userConfirmed,
          resultCode: confirmed ? 'OK' : outcome === 'blocked' ? 'PERMISSION_DENIED' : 'PERMISSION_REQUIRED',
          durationMs: Math.max(0, Date.now() - startedAt),
          ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
        }).then(() => true, () => false);
      if (confirmed && !auditRecorded) {
        return err(appError(
          'INTERNAL_ERROR',
          `Client-local ${extensionLabel} removal provenance could not be recorded; refusing the non-canonical mutation`,
          true,
        ));
      }
      if (confirmed) continue;
      denial ??= outcome === 'blocked'
        ? err(appError(
            'PERMISSION_DENIED',
            `Direct ${extensionLabel} removal from legacy ${target} path is blocked; use the canonical 'unified-mpc' target or request extensionScope 'client-local' with userConfirmed: true`,
            false,
            details,
          ))
        : err(appError(
            'PERMISSION_REQUIRED',
            `Client-local ${extensionLabel} removal requires explicit human confirmation; prefer the canonical Unified ${canonicalOperation}`,
            false,
            details,
          ));
    }
    return denial;
  }

  public async pruneSkill(input: PruneSkillInput): Promise<Result<PruneSkillResult>> {
    const skillName = input.name.trim();
    if (skillName.length === 0 || !/^[A-Za-z0-9_-]+$/.test(skillName)) {
      return err(appError('INVALID_INPUT', `Invalid skill name: "${input.name}"`));
    }

    const workspaceRoot = input.workspaceRoot?.trim() || this.workspace;
    const scope: InstallScope = input.scope ?? (workspaceRoot !== undefined && workspaceRoot.length > 0 ? 'workspace' : 'global');

    if (scope === 'workspace' && (workspaceRoot === undefined || workspaceRoot.length === 0)) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Workspace root is required for workspace-scoped skill pruning'));
    }

    const targetError = validateTargets(input.targets ?? ['unified-mpc']);
    if (targetError !== undefined) return err(targetError);

    const targets = this.expandTargets(input.targets ?? ['unified-mpc']);
    const traceId = isTraceId(input.traceId) ? input.traceId : undefined;
    const block = await this.clientLocalRemoveBlock({
      kind: 'skill',
      targets,
      scope,
      workspaceRoot,
      name: skillName,
      extensionScope: input.extensionScope,
      userConfirmed: input.userConfirmed === true,
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (block !== undefined) return block;
    let canonicalDirectory: string | undefined;
    if (targets.includes('unified-mpc')) {
      const candidate = input.canonicalDirectory
        ?? this.skillTargetDirectory('unified-mpc', scope, skillName, workspaceRoot);
      if (candidate === undefined) {
        return err(appError('INTERNAL_ERROR', `Canonical Skill directory unavailable for "${input.name}"`, true));
      }
      const safe = await this.resolveSafeCanonicalSkillDirectory(candidate);
      if (!safe.ok) return err(safe.error);
      canonicalDirectory = safe.value;
    }

    const removedPaths: string[] = [];

    for (const target of targets) {
      const targetDir = target === 'unified-mpc'
        ? canonicalDirectory
        : this.skillTargetDirectory(target, scope, skillName, workspaceRoot);
      if (targetDir === undefined) continue;

      if (target === 'unified-mpc') {
        const canonical = await this.pruneCanonicalSkill(skillName, targetDir);
        if (!canonical.ok) return err(canonical.error);
        if (canonical.value) removedPaths.push(targetDir);
        continue;
      }

      try {
        const s = await stat(targetDir);
        if (s.isDirectory() || s.isFile()) {
          await rm(targetDir, { recursive: true, force: true });
          removedPaths.push(targetDir);
        }
      } catch (error: unknown) {
        if (isMissingPath(error)) continue;
        return err(appError('INTERNAL_ERROR', `Failed to remove skill path '${targetDir}': ${error instanceof Error ? error.message : String(error)}`));
      }
    }

    return ok({
      name: skillName,
      removedPaths,
      legacyDuplicates: await this.findLegacySkillDuplicates(skillName, workspaceRoot),
    });
  }

  /**
   * Legacy client copies are discovered through `SkillCatalog` and classified
   * by the catalog root source, so every root the catalog reads (`.agents`,
   * `.omp`, `.github`, `.cursor/skills-cursor`, nested Codex plugin caches and
   * a custom `CODEX_HOME`, …) is reported instead of only the installer write
   * targets (#75).
   */
  private async findLegacySkillDuplicates(
    skillName: string,
    workspaceRoot: string | undefined,
  ): Promise<readonly LegacySkillDuplicate[]> {
    const workspace = workspaceRoot?.trim();
    const normalizedWorkspace = workspace !== undefined && workspace.length > 0 ? path.resolve(workspace) : undefined;
    const listed = await new SkillCatalog({
      homeDir: this.home,
      codexHome: this.codexHome,
      settings: this.settings,
      ...(normalizedWorkspace === undefined ? {} : { workspaceRoot: normalizedWorkspace }),
    }).list();
    if (!listed.ok) return [];

    const duplicates: LegacySkillDuplicate[] = [];
    const seen = new Set<string>();
    for (const skill of listed.value.skills) {
      const directory = path.dirname(skill.skillPath);
      if (path.basename(directory) !== skillName) continue;
      const client = legacySkillClientForSource(skill.source);
      if (client === undefined) continue;
      if (seen.has(directory)) continue;
      seen.add(directory);
      duplicates.push({
        client,
        scope: skill.source.startsWith('workspace-') ? 'workspace' : 'global',
        path: directory,
      });
    }
    return duplicates;
  }

  private async pruneCanonicalSkill(
    skillName: string,
    targetDir: string,
  ): Promise<Result<boolean>> {
    const backupRoot = path.join(
      this.dataDir,
      'extensions',
      'state',
      'skill-prune-backups',
    );
    let backupPath: string | undefined;
    let moved = false;

    const removed = await new CanonicalExtensionRegistry({ dataDir: this.dataDir }).removeAtomically(
      'skill',
      `skill:${skillName}`,
      [],
      async () => {
        try {
          const target = await stat(targetDir);
          if (!target.isDirectory() && !target.isFile()) return ok(false);
          await mkdir(backupRoot, { recursive: true });
          backupPath = path.join(backupRoot, `${skillName}-${randomUUID()}`);
          await rename(targetDir, backupPath);
          moved = true;
          return ok(true);
        } catch (error: unknown) {
          if (isMissingPath(error)) return ok(false);
          return err(appError(
            'INTERNAL_ERROR',
            `Failed to stage canonical Skill removal '${targetDir}': ${error instanceof Error ? error.message : String(error)}`,
            true,
          ));
        }
      },
      async () => {
        if (!moved || backupPath === undefined) return;
        await mkdir(path.dirname(targetDir), { recursive: true });
        await rename(backupPath, targetDir);
        moved = false;
      },
    );
    if (!removed.ok) return err(removed.error);

    if (moved && backupPath !== undefined) {
      await rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
      moved = false;
    }
    return ok(removed.value.operationValue);
  }

  private async resolveSafeCanonicalSkillDirectory(input: string): Promise<Result<string>> {
    const canonicalRoot = path.resolve(this.dataDir, 'extensions', 'skills');
    const resolved = path.resolve(input);
    if (resolved === canonicalRoot || !resolved.startsWith(canonicalRoot + path.sep)) {
      return err(appError(
        'PERMISSION_DENIED',
        `Canonical Skill directory is outside the managed Skill store: "${input}"`,
      ));
    }

    try {
      const rootStat = await lstat(canonicalRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return err(appError(
          'PERMISSION_DENIED',
          `Canonical Skill store is not a real directory: "${canonicalRoot}"`,
        ));
      }
    } catch (error: unknown) {
      if (isMissingPath(error)) return ok(resolved);
      return err(appError(
        'INTERNAL_ERROR',
        `Failed to inspect canonical Skill store: ${error instanceof Error ? error.message : String(error)}`,
        true,
      ));
    }

    const relative = path.relative(canonicalRoot, resolved);
    let current = canonicalRoot;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      try {
        const metadata = await lstat(current);
        if (metadata.isSymbolicLink()) {
          return err(appError(
            'PERMISSION_DENIED',
            `Canonical Skill directory traverses a symbolic link: "${input}"`,
          ));
        }
      } catch (error: unknown) {
        if (isMissingPath(error)) return ok(resolved);
        return err(appError(
          'INTERNAL_ERROR',
          `Failed to inspect canonical Skill directory: ${error instanceof Error ? error.message : String(error)}`,
          true,
        ));
      }
    }
    return ok(resolved);
  }

  private expandTargets(targets: readonly InstallTarget[]): readonly InstallTarget[] {
    if (targets.includes('all')) {
      return ALL_TARGETS;
    }
    const unique = new Set<InstallTarget>();
    for (const t of targets) {
      if (t !== 'all') unique.add(t);
    }
    return [...unique];
  }

  private skillTargetDirectory(
    target: InstallTarget,
    scope: InstallScope,
    skillName: string,
    workspaceRoot?: string,
  ): string | undefined {
    if (target === 'unified-mpc') {
      return path.join(this.dataDir, 'extensions', 'skills', skillName);
    }
    if (scope === 'workspace') {
      if (workspaceRoot === undefined) return undefined;
      switch (target) {
        case 'antigravity':
          return path.join(workspaceRoot, '.gemini', 'skills', skillName);
        case 'cline':
          return path.join(workspaceRoot, '.cline', 'skills', skillName);
        case 'cursor':
          return path.join(workspaceRoot, '.cursor', 'skills', skillName);
        case 'claude':
          return path.join(workspaceRoot, '.claude', 'skills', skillName);
        case 'opencode':
          return path.join(workspaceRoot, '.opencode', 'skills', skillName);
        case 'codex':
          return path.join(workspaceRoot, '.codex', 'skills', skillName);
        default:
          return undefined;
      }
    }

    switch (target) {
      case 'antigravity':
        return path.join(this.home, '.gemini', 'config', 'skills', skillName);
      case 'cline':
        return path.join(this.home, '.cline', 'skills', skillName);
      case 'cursor':
        return path.join(this.home, '.cursor', 'skills', skillName);
      case 'claude':
        return path.join(this.home, '.claude', 'skills', skillName);
      case 'opencode':
        return path.join(this.home, '.config', 'opencode', 'skill', skillName);
      case 'codex':
        return path.join(this.codexHome, 'skills', skillName);
      default:
        return undefined;
    }
  }

  public async pruneServer(input: PruneServerInput): Promise<Result<PruneServerResult>> {
    const serverName = input.name.trim();
    if (serverName.length === 0 || !/^[A-Za-z0-9_-]+$/.test(serverName)) {
      return err(appError('INVALID_INPUT', `Invalid server name: "${input.name}"`));
    }

    const workspaceRoot = input.workspaceRoot?.trim() ?? this.workspace;
    const scope: InstallScope = input.scope ?? (workspaceRoot !== undefined && workspaceRoot.length > 0 ? 'workspace' : 'global');

    if (scope === 'workspace' && (workspaceRoot === undefined || workspaceRoot.length === 0)) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Workspace root is required for workspace-scoped server pruning'));
    }
    if (input.purgeDataDirs !== undefined && input.purgeDataDirs.length > 0 && this.workspaceId === undefined) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Workspace identity is required for recoverable server pruning'));
    }
    if (input.purgeDataDirs !== undefined && input.purgeDataDirs.length > 0
      && (scope !== 'workspace' || workspaceRoot === undefined || workspaceRoot.length === 0)) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Workspace scope and root are required for recoverable server pruning'));
    }
    const recoveryWorkspaceRoot = workspaceRoot ?? this.workspace;

    const targetError = validateTargets(input.targets ?? ['unified-mpc']);
    if (targetError !== undefined) return err(targetError);

    // Validate purgeDataDirs against path traversal and symlink boundaries before mutation.
    if (input.purgeDataDirs !== undefined) {
      for (const dir of input.purgeDataDirs) {
        if (!(await this.isSafePurgePath(dir, workspaceRoot))) {
          return err(appError('PERMISSION_DENIED', `Unsafe purge data directory outside allowed boundaries: "${dir}"`));
        }
      }
    }

    const targets = this.expandTargets(input.targets ?? ['unified-mpc']);
    const traceId = isTraceId(input.traceId) ? input.traceId : undefined;
    const block = await this.clientLocalRemoveBlock({
      kind: 'mcp',
      targets,
      scope,
      workspaceRoot,
      name: serverName,
      extensionScope: input.extensionScope,
      userConfirmed: input.userConfirmed === true,
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (block !== undefined) return block;
    const configFiles = targets
      .map((target) => this.serverTargetConfigFile(target, scope, workspaceRoot))
      .filter((configFile): configFile is string => configFile !== undefined);
    const updatedConfigFiles: string[] = [];
    const removedPaths: string[] = [];
    const recoveryIds: string[] = [];
    const movedData: Array<{ readonly source: string; readonly recoveryPath: string }> = [];
    let processTerminated = false;
    let recoveryStatus: 'partial' | 'rollback_failed' = 'partial';
    const canonicalTarget = targets.includes('unified-mpc');
    const managedServerRoot = path.join(this.dataDir, 'extensions', 'mcp', serverName);
    const managedBackupRoot = path.join(this.dataDir, 'extensions', 'state', 'mcp-prune-backups');
    let managedBackupPath: string | undefined;
    let managedServerMoved = false;

    const restoreManagedServer = async (): Promise<void> => {
      if (!managedServerMoved || managedBackupPath === undefined) return;
      await mkdir(path.dirname(managedServerRoot), { recursive: true });
      await rename(managedBackupPath, managedServerRoot);
      managedServerMoved = false;
    };

    const mutate = async (): Promise<void> => {
      for (const configFile of configFiles) {
        if (await purgeServerFromConfigFile(configFile, serverName)) {
          updatedConfigFiles.push(configFile);
        }
      }

      if (input.purgeDataDirs !== undefined) {
        for (const dir of input.purgeDataDirs) {
          const s = await lstat(dir);
          if (s.isSymbolicLink()) continue;
          if (s.isDirectory() || s.isFile()) {
            const recoveryId = randomUUID();
            const recoveryDir = path.join(this.recoveryTrashRoot, this.workspaceId!, recoveryId);
            const recoveryPath = path.join(recoveryDir, 'payload');
            await mkdir(recoveryDir, { recursive: true, mode: 0o700 });
            const metadata = {
              version: 2,
              kind: 'deleted' as const,
              state: 'prepared' as const,
              recoveryId,
              workspaceId: this.workspaceId!,
              relativePath: path.relative(recoveryWorkspaceRoot!, dir),
              deletedAt: new Date().toISOString(),
              isDirectory: s.isDirectory(),
            };
            await writeFile(path.join(recoveryDir, 'metadata.json'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
            await rename(dir, recoveryPath);
            movedData.push({ source: dir, recoveryPath });
            await writeFile(path.join(recoveryDir, 'metadata.json'), `${JSON.stringify({ ...metadata, state: 'moved' })}\n`, { mode: 0o600 });
            recoveryIds.push(recoveryId);
            removedPaths.push(dir);
          }
        }
      }

      // Terminate session before removing parent-managed source. If termination fails,
      // the transaction restores config while the managed checkout remains intact.
      if (this.sessionManager !== undefined) {
        await this.sessionManager.dropServer(serverName);
        processTerminated = true;
      }

      if (canonicalTarget) {
        try {
          await lstat(managedServerRoot);
          await mkdir(managedBackupRoot, { recursive: true });
          managedBackupPath = path.join(managedBackupRoot, `${serverName}-${randomUUID()}`);
          await rename(managedServerRoot, managedBackupPath);
          managedServerMoved = true;
          removedPaths.push(managedServerRoot);
        } catch (error: unknown) {
          if (!isMissingPath(error)) throw error;
        }
      }
    };

    try {
      if (canonicalTarget) {
        const removed = await new CanonicalExtensionRegistry({ dataDir: this.dataDir }).removeAtomically(
          'mcp_server',
          `mcp:${serverName}`,
          configFiles,
          async () => {
            await mutate();
            return ok(undefined);
          },
          restoreManagedServer,
        );
        if (!removed.ok) throw new Error(removed.error.message);
      } else {
        await withConfigMutationTransaction(configFiles, mutate);
      }
    } catch (error: unknown) {
      try {
        await restoreManagedServer();
        for (const moved of [...movedData].reverse()) {
          await mkdir(path.dirname(moved.source), { recursive: true });
          await rename(moved.recoveryPath, moved.source);
          await rm(path.dirname(moved.recoveryPath), { recursive: true, force: true });
        }
      } catch {
        recoveryStatus = 'rollback_failed';
      }
      return err(appError(
        'INTERNAL_ERROR',
        `Failed to prune server '${serverName}': ${error instanceof Error ? error.message : String(error)}`,
        recoveryStatus !== 'rollback_failed',
        { recoveryStatus },
      ));
    }

    if (managedServerMoved && managedBackupPath !== undefined) {
      await rm(managedBackupPath, { recursive: true, force: true }).catch(() => undefined);
      managedServerMoved = false;
    }

    return ok({
      name: serverName,
      updatedConfigFiles,
      processTerminated,
      removedPaths,
      recoveryStatus: 'completed',
      recoveryIds,
      legacyDuplicates: await this.findLegacyServerDuplicates(serverName, workspaceRoot),
    });
  }

  private async findLegacyServerDuplicates(
    serverName: string,
    workspaceRoot: string | undefined,
  ): Promise<readonly LegacyServerDuplicate[]> {
    const discovered = await new McpConfigLoader({
      settings: this.settings,
      homeDir: this.home,
      appDataDir: this.appData,
      dedupe: false,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    }).discover();
    const seen = new Set<string>();
    const duplicates: LegacyServerDuplicate[] = [];
    for (const server of discovered) {
      if (server.name !== serverName || server.configPath === undefined) continue;
      if (server.source === 'unified-mpc-registry' || server.source === 'unified-mpc-settings') continue;
      const key = `${server.source}\0${server.configPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      duplicates.push({
        source: server.source,
        scope: server.source.startsWith('workspace-') ? 'workspace' : 'global',
        path: server.configPath,
      });
    }
    // Codex configs are managed write targets that default McpConfigLoader discovery skips.
    const codexScopes: readonly InstallScope[] = workspaceRoot !== undefined && workspaceRoot.length > 0
      ? ['global', 'workspace']
      : ['global'];
    for (const scope of codexScopes) {
      const configPath = this.serverTargetConfigFile('codex', scope, workspaceRoot);
      if (configPath === undefined) continue;
      const source = scope === 'workspace' ? 'workspace-codex' : 'codex';
      const key = `${source}\0${configPath}`;
      if (seen.has(key)) continue;
      if (!(await configFileDeclaresServer(configPath, serverName))) continue;
      seen.add(key);
      duplicates.push({ source, scope, path: configPath });
    }
    return duplicates;
  }

  private async isSafePurgePath(dir: string, workspaceRoot?: string): Promise<boolean> {
    const trimmed = dir.trim();
    if (trimmed.length === 0) return false;
    const resolved = path.resolve(trimmed);
    const rootDir = path.parse(resolved).root;

    // Never allow root or dangerous system directories
    if (resolved === rootDir || resolved === '/') return false;
    const DANGEROUS_SYSTEM_DIRS = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/boot', '/dev', '/proc', '/sys', '/var', '/root'];
    if (DANGEROUS_SYSTEM_DIRS.some((d) => resolved === d || resolved.startsWith(d + path.sep))) return false;

    // Never allow wiping home or workspace directly
    if (resolved === path.resolve(this.home)) return false;
    if (resolved === path.resolve(this.appData)) return false;
    if (workspaceRoot !== undefined && resolved === path.resolve(workspaceRoot)) return false;

    const allowedParents = [
      path.resolve(this.home),
      path.resolve(this.appData),
      ...(workspaceRoot ? [path.resolve(workspaceRoot)] : []),
    ];
    if (!allowedParents.some((parent) => resolved.startsWith(parent + path.sep))) return false;

    // lstat every existing component. realpath/stat would follow a hostile parent symlink.
    let current = resolved;
    while (true) {
      try {
        const metadata = await lstat(current);
        if (metadata.isSymbolicLink()) return false;
        await realpath(current);
      } catch (error: unknown) {
        if (!isMissingPath(error)) return false;
      }
      if (current === rootDir) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return true;
  }

  private serverTargetConfigFile(
    target: InstallTarget,
    scope: InstallScope,
    workspaceRoot?: string,
  ): string | undefined {
    if (target === 'unified-mpc') {
      return path.join(this.dataDir, 'extensions', 'mcp', 'registry.json');
    }
    if (scope === 'workspace') {
      if (workspaceRoot === undefined) return undefined;
      switch (target) {
        case 'antigravity':
          return path.join(workspaceRoot, '.gemini', 'mcp.json');
        case 'cline':
          return path.join(workspaceRoot, '.cline', 'mcp.json');
        case 'cursor':
          return path.join(workspaceRoot, '.cursor', 'mcp.json');
        case 'claude':
          return path.join(workspaceRoot, '.claude', 'mcp.json');
        case 'opencode':
          return path.join(workspaceRoot, '.opencode', 'mcp.json');
        case 'codex':
          return path.join(workspaceRoot, '.codex', 'mcp.json');
        default:
          return undefined;
      }
    }

    switch (target) {
      case 'antigravity':
        return path.join(this.home, '.gemini', 'config', 'mcp_config.json');
      case 'cline':
        return path.join(
          this.appData,
          'Code',
          'User',
          'globalStorage',
          'saoudrizwan.claude-dev',
          'settings',
          'cline_mcp_settings.json',
        );
      case 'cursor':
        return path.join(this.home, '.cursor', 'mcp.json');
      case 'claude':
        return path.join(this.appData, 'Claude', 'claude_desktop_config.json');
      case 'opencode':
        return path.join(this.home, '.config', 'opencode', 'opencode.json');
      case 'codex':
        return path.join(this.codexHome, 'mcp.json');
      default:
        return undefined;
    }
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

async function configFileDeclaresServer(configFile: string, serverName: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(await readFile(configFile, 'utf8')));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const doc = parsed as Record<string, unknown>;
    return ['mcpServers', 'mcp'].some((key) => {
      const servers = doc[key];
      return typeof servers === 'object'
        && servers !== null
        && !Array.isArray(servers)
        && Object.hasOwn(servers, serverName);
    });
  } catch {
    return false;
  }
}

async function purgeServerFromConfigFile(configFile: string, serverName: string): Promise<boolean> {
  try {
    const raw = await readFile(configFile, 'utf8');
    const cleanJson = stripJsonComments(raw);
    const parsed: unknown = JSON.parse(cleanJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Configuration root must be an object');
    }
    const doc = parsed as Record<string, unknown>;

    let modified = false;
    for (const key of ['mcpServers', 'mcp']) {
      const servers = doc[key];
      if (typeof servers === 'object' && servers !== null && !Array.isArray(servers)) {
        const record = servers as Record<string, unknown>;
        if (Object.hasOwn(record, serverName)) {
          delete record[serverName];
          modified = true;
        }
      }
    }

    if (modified) {
      await writeAtomic(configFile, `${JSON.stringify(doc, null, 2)}\n`);
    }
    return modified;
  } catch (error: unknown) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

export async function cleanOrphanedArtifacts(dirs: readonly string[]): Promise<readonly string[]> {
  const removed: string[] = [];
  for (const dir of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          try {
            await stat(fullPath);
          } catch {
            // Broken symlink
            await unlink(fullPath);
            removed.push(fullPath);
          }
        }
      }
    } catch {
      // Ignore if directory does not exist
    }
  }
  return removed;
}

