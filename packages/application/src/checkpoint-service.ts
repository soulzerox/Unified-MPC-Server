import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import type { LegacyExtensionMutationAuditSink } from '@unified-mpc/audit';
import { appError, err, isApplicationAuthorized, ok, type InvocationAuthorization, type Result } from '@unified-mpc/domain';
import { AtomicFileWriter, MAX_FILE_WRITE_BYTES } from '@unified-mpc/filesystem';
import { DefaultPermissionEngine, permissionProfiles, type PermissionEngine, type PermissionProfile } from '@unified-mpc/permissions';
import { WorkspacePathGuard, type Checkpoint, type CheckpointFile, type CheckpointRepository, type Workspace, type WorkspaceRepository } from '@unified-mpc/workspace';
import type { FileActor } from './file-service.js';
import { legacyExtensionMutationBlock, type LegacyExtensionMutationOptions } from './legacy-extension-mutation.js';

export interface CheckpointServicePort {
  createForFiles(actor: FileActor, workspaceId: string, paths: readonly string[]): Promise<Result<Checkpoint>>;
}

export interface RestoreOptions extends LegacyExtensionMutationOptions {
  readonly profile?: PermissionProfile;
  readonly expectedCurrentHashes?: Readonly<Record<string, string>>;
  /** Required after a human reviews and confirms the restore. */
  readonly userConfirmed?: boolean;
  /** Validated OTel trace id from the invoking request; malformed values are dropped (#136). */
  readonly traceId?: string;
}

export interface RestoreResult {
  readonly restoredPaths: readonly string[];
  /** Snapshot of the live files immediately before this restore, for one-click undo. */
  readonly rollbackCheckpointId?: string;
}

export interface CheckpointSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdAt: string;
  readonly files: readonly {
    readonly path: string;
    readonly contentSha256: string;
    readonly size: number;
  }[];
}

export interface CheckpointServiceDependencies {
  readonly guard?: WorkspacePathGuard;
  readonly writer?: AtomicFileWriter;
  readonly permissionEngine?: PermissionEngine;
  readonly profile?: PermissionProfile;
  readonly profileProvider?: () => PermissionProfile;
  /** Test/fixture override; production composition uses the real host. */
  readonly platform?: NodeJS.Platform;
  /** Records legacy-path guard decisions and client-local escape-hatch provenance. */
  readonly legacyExtensionAudit?: LegacyExtensionMutationAuditSink;
}

export class CheckpointService implements CheckpointServicePort {
  private readonly guard: WorkspacePathGuard;
  private readonly writer: AtomicFileWriter;
  private readonly permissionEngine: PermissionEngine;
  private readonly profileProvider: () => PermissionProfile;
  private readonly platform: NodeJS.Platform;
  private readonly legacyExtensionAudit: LegacyExtensionMutationAuditSink | undefined;

  public constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly repository: CheckpointRepository,
    dependencies: CheckpointServiceDependencies = {},
  ) {
    this.guard = dependencies.guard ?? new WorkspacePathGuard();
    this.writer = dependencies.writer ?? new AtomicFileWriter();
    this.permissionEngine = dependencies.permissionEngine ?? new DefaultPermissionEngine();
    this.profileProvider = dependencies.profileProvider ?? ((): PermissionProfile => dependencies.profile ?? permissionProfiles.balanced);
    this.platform = dependencies.platform ?? process.platform;
    this.legacyExtensionAudit = dependencies.legacyExtensionAudit;
  }

  public async createForFiles(actor: FileActor, workspaceId: string, paths: readonly string[]): Promise<Result<Checkpoint>> {
    void actor;
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 20) return err(appError('INVALID_INPUT', 'Checkpoint requires 1 to 20 files'));
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace.ok) return workspace;
    const files: CheckpointFile[] = [];
    let totalBytes = 0;
    const seen = new Set<string>();
    for (const inputPath of paths) {
      const resolved = await this.guard.resolveForRead(workspace.value, inputPath);
      if (!resolved.ok) return resolved;
      const duplicateKey = this.platform === 'win32' ? resolved.value.relativePath.toLowerCase() : resolved.value.relativePath;
      if (seen.has(duplicateKey)) return err(appError('INVALID_INPUT', 'Checkpoint contains duplicate paths'));
      seen.add(duplicateKey);
      const file = await this.readCheckpointFile(resolved.value.realPath ?? resolved.value.absolutePath, resolved.value.relativePath);
      if (!file.ok) return file;
      totalBytes += file.value.size;
      if (totalBytes > MAX_FILE_WRITE_BYTES) return err(appError('FILE_TOO_LARGE', 'Checkpoint exceeds the maximum size'));
      files.push(file.value);
    }
    const checkpoint: Checkpoint = { id: randomUUID(), workspaceId, createdAt: new Date().toISOString(), files };
    await this.repository.insert(checkpoint);
    return ok(checkpoint);
  }

  public async list(workspaceId: string, limit = 100): Promise<Result<readonly CheckpointSummary[]>> {
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace.ok) return workspace;
    const checkpoints = await this.repository.list(workspaceId, limit);
    return ok(checkpoints.map(summarizeCheckpoint));
  }

  /**
   * One checkpoint by id, for a caller that needs the subject a restore names
   * rather than a listing. The workspace is validated first, like every other
   * read on this class, so an unknown workspace is an error and not an absence;
   * a checkpoint that belongs to another workspace is still reported as absent,
   * because this read must not confirm that it exists. `restore` is the path
   * that names that case explicitly with `PERMISSION_DENIED`.
   *
   * This is the read that lets `restore_checkpoint` resolve its subject from the
   * id it was given instead of scanning a window of recent checkpoints and
   * treating "not in the window" as "nothing to prepare".
   */
  public async get(workspaceId: string, checkpointId: string): Promise<Result<CheckpointSummary | null>> {
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace.ok) return workspace;
    const checkpoint = await this.repository.get(checkpointId);
    if (checkpoint === null || checkpoint.workspaceId !== workspaceId) return ok(null);
    return ok(summarizeCheckpoint(checkpoint));
  }

  public async restore(
    actor: FileActor,
    workspaceId: string,
    checkpointId: string,
    options: RestoreOptions = {},
    authorization?: InvocationAuthorization,
  ): Promise<Result<RestoreResult>> {
    if (!isApplicationAuthorized(authorization, options.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'Checkpoint restore requires explicit user confirmation'));
    const checkpoint = await this.repository.get(checkpointId);
    if (checkpoint === null) return err(appError('FILE_NOT_FOUND', 'Checkpoint was not found'));
    if (checkpoint.workspaceId !== workspaceId) return err(appError('PERMISSION_DENIED', 'Checkpoint belongs to another workspace'));
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace.ok) return workspace;

    const resolvedFiles: { readonly file: CheckpointFile; readonly absolutePath: string }[] = [];
    for (const file of checkpoint.files) {
      const resolved = await this.guard.resolveForWrite(workspace.value, file.path);
      if (!resolved.ok) return resolved;
      const legacyBlock = await legacyExtensionMutationBlock(actor, resolved.value, 'install', options, {
        workspaceId,
        ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
        ...(this.legacyExtensionAudit === undefined ? {} : { audit: this.legacyExtensionAudit }),
      });
      if (legacyBlock !== undefined) return legacyBlock;
      if (!resolved.value.exists) return err(appError('INVALID_INPUT', 'Checkpoint restore target is missing; use Recovery Trash for deleted paths'));
      if (options.expectedCurrentHashes !== undefined) {
        const currentHash = await this.hashCurrentFile(resolved.value.realPath ?? resolved.value.absolutePath);
        const expected = options.expectedCurrentHashes[file.path];
        if (expected !== undefined && currentHash !== expected) return err(appError('INVALID_INPUT', 'Checkpoint restore conflict detected'));
      }
      resolvedFiles.push({ file, absolutePath: resolved.value.realPath ?? resolved.value.absolutePath });
    }

    const profile = options.profile ?? this.profileProvider();
    const decision = this.permissionEngine.decide(profile, { action: 'restore_checkpoint', level: 'WRITE', workspaceId, target: checkpointId, destructive: false });
    if (decision === 'DENY') return err(appError('PERMISSION_DENIED', 'Checkpoint restore is denied'));
    if (decision === 'ASK' && !isApplicationAuthorized(authorization, options.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'Checkpoint restore requires permission'));
    const rollback = await this.createForFiles(actor, workspaceId, checkpoint.files.map((file) => file.path));
    if (!rollback.ok) return rollback;
    const restoredPaths: string[] = [];
    for (const resolved of resolvedFiles) {
      const result = await this.writer.write(resolved.absolutePath, resolved.file.content);
      if (!result.ok) return result;
      restoredPaths.push(resolved.file.path);
    }
    return ok({ restoredPaths, rollbackCheckpointId: rollback.value.id });
  }

  private async readCheckpointFile(filePath: string, relativePath: string): Promise<Result<CheckpointFile>> {
    let data: Buffer;
    try {
      if (!(await lstat(filePath)).isFile()) return err(appError('INVALID_INPUT', 'Checkpoint target must be a file'));
      data = await readFile(filePath);
    } catch {
      return err(appError('FILE_NOT_FOUND', 'Checkpoint file was not found'));
    }
    if (data.byteLength > MAX_FILE_WRITE_BYTES) return err(appError('FILE_TOO_LARGE', 'Checkpoint file exceeds the maximum size'));
    if (data.subarray(0, 8192).includes(0)) return err(appError('BINARY_FILE', 'Binary files cannot be checkpointed'));
    const content = data.toString('utf8');
    return ok({ path: relativePath, content, contentSha256: hash(content), size: data.byteLength });
  }

  private async hashCurrentFile(filePath: string): Promise<string | null> {
    try {
      const data = await readFile(filePath);
      return hash(data.toString('utf8'));
    } catch {
      return null;
    }
  }

  private async getWorkspace(workspaceId: string): Promise<Result<Workspace>> {
    const workspace = await this.workspaces.get(workspaceId);
    return workspace === null ? err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found')) : ok(workspace);
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function summarizeCheckpoint(checkpoint: Checkpoint): CheckpointSummary {
  return {
    id: checkpoint.id,
    workspaceId: checkpoint.workspaceId,
    createdAt: checkpoint.createdAt,
    files: checkpoint.files.map((file) => ({
      path: file.path,
      contentSha256: file.contentSha256,
      size: file.size,
    })),
  };
}
