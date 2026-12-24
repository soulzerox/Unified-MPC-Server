import fs from 'node:fs';
import path from 'node:path';
import { startMcpStdio } from '@unified-mpc/mcp-server';
import {
  STDIO_ALLOWED_ROOTS_SETTING_KEY,
  STDIO_PERMISSION_PROFILE_SETTING_KEY,
  STDIO_STRICT_ROOTS_SETTING_KEY,
  UNRESTRICTED_SETTING_KEY,
  USER_SETTING_KEYS,
  isUnrestricted,
  parseAllowedRoots,
  parseBooleanSetting,
  parseStdioPermissionProfile,
  resolveDataPath as resolveDataPathFromShared,
} from '@unified-mpc/shared';
import { applyPendingSqliteRestoreSync, assertStorageIdentitySafe, SqliteBackupService, SqliteDatabase, SqliteSettingsRepository, SqliteWorkspaceRepository } from '@unified-mpc/storage';
import { comparableHostPath, hostPathApi, isMachineRootPath, normalizeWorkspaceRoot, ProviderGenerationLedger, WorkspaceService, type Workspace } from '@unified-mpc/workspace';
import { ThaiRagWorkspaceVerificationStore } from '@unified-mpc/thai-rag';
import { createStdioMcpRuntime, resolveStdioCheckpointKey } from '../runtime/stdio-mcp-runtime.js';
import { startNativeProviderOrDegrade } from '../runtime/native-provider-startup.js';
import { createStderrDiagnosticSink } from '../runtime/diagnostic-sink.js';
import { createRuntimeAdmissionIdentity, loadBuildProvenance } from '../build-provenance.js';
import { StrictWorkspaceRepository, canonicalizeAllowedRoots, requestedPathInsideAllowedRoot } from '../runtime/strict-workspace-repository.js';
import { reconcileProviderGenerations } from '../runtime/provider-generation-reconcile.js';
import { resolveRequestedWorkspacePath } from '../runtime/workspace-selection.js';
import { resetWorkspaceRegistrations } from '../runtime/workspace-reset.js';

function readArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readArgs(flag: string): readonly string[] {
  const values: string[] = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== flag) continue;
    const value = process.argv[index + 1];
    if (typeof value === 'string' && value.trim().length > 0) values.push(value.trim());
  }
  return values;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function resolveDataPath(): string {
  return resolveDataPathFromShared(process.env);
}

async function main(): Promise<void> {
  const dataPath = resolveDataPath();
  fs.mkdirSync(dataPath, { recursive: true });
  // Resolve the pure-Node checkpoint key before opening SQLite. Packaged
  // Electron STDIO supplies this through safeStorage instead; this entrypoint
  // deliberately accepts only an explicit development key.
  const checkpointEncryptionKey = resolveStdioCheckpointKey(undefined, dataPath);
  const restore = applyPendingSqliteRestoreSync(path.join(dataPath, 'unified-mpc.sqlite'), path.join(dataPath, 'backups'), { platform: process.platform, arch: process.arch });
  if (restore.error !== undefined) process.stderr.write(`Unified-MPC stdio: scheduled restore failed: ${restore.error}\n`);
  if (restore.applied) process.stderr.write(`Unified-MPC stdio: restored database from ${restore.backupId ?? 'scheduled backup'}\n`);
  assertStorageIdentitySafe(dataPath);

  const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'), { backupDirectory: path.join(dataPath, 'backups'), platform: process.platform, arch: process.arch });
  const rawWorkspaceRepository = new SqliteWorkspaceRepository(database);
  const settingsRepository = new SqliteSettingsRepository(database);

  const profileName = parseStdioPermissionProfile(
    readArg('--profile')
      ?? process.env.UNIFIED_MPC_STDIO_PROFILE
      ?? settingsRepository.get(STDIO_PERMISSION_PROFILE_SETTING_KEY),
    'full',
  );
  const stdioFullBypassAll = profileName === 'full' && (
    hasFlag('--full-bypass-all')
    || (process.env.UNIFIED_MPC_STDIO_FULL_BYPASS_ALL !== undefined
      ? parseBooleanSetting(process.env.UNIFIED_MPC_STDIO_FULL_BYPASS_ALL, false)
      : parseBooleanSetting(settingsRepository.get(USER_SETTING_KEYS.stdioFullBypassAll), false))
  );
  const strictRootsEnabled = !stdioFullBypassAll && (hasFlag('--strict-roots')
    || (process.env.UNIFIED_MPC_STRICT_ROOTS !== undefined
      ? parseBooleanSetting(process.env.UNIFIED_MPC_STRICT_ROOTS, false)
      : parseBooleanSetting(settingsRepository.get(STDIO_STRICT_ROOTS_SETTING_KEY), false)));
  const cliAllowedRoots = readArgs('--allowed-root');
  const envAllowedRoots = parseAllowedRoots(process.env.UNIFIED_MPC_ALLOWED_ROOTS);
  const storedAllowedRoots = parseAllowedRoots(settingsRepository.get(STDIO_ALLOWED_ROOTS_SETTING_KEY));
  const configuredAllowedRoots = cliAllowedRoots.length > 0
    ? cliAllowedRoots
    : envAllowedRoots.length > 0
      ? envAllowedRoots
      : storedAllowedRoots;
  const strictAllowedRoots = strictRootsEnabled ? await canonicalizeAllowedRoots(configuredAllowedRoots) : undefined;

  const rawWorkspaceService = new WorkspaceService(rawWorkspaceRepository);
  const reset = hasFlag('--reset-workspaces')
    || process.env.UNIFIED_MPC_RESET_WORKSPACES === '1'
    || process.env.UNIFIED_MPC_RESET_WORKSPACES === 'true';
  if (reset) {
    const backupService = new SqliteBackupService(database, {
      databaseFilename: path.join(dataPath, 'unified-mpc.sqlite'),
      backupDirectory: path.join(dataPath, 'backups'),
      platform: process.platform,
      arch: process.arch,
    });
    const result = await resetWorkspaceRegistrations(
      rawWorkspaceService,
      backupService,
      readArg('--confirm-reset-workspaces') ?? process.env.UNIFIED_MPC_CONFIRM_RESET_WORKSPACES,
    );
    process.stderr.write(
      `Unified-MPC stdio: archived ${result.archived} previous workspace registration(s)`
      + `${result.backupId === null ? '' : ` after backup ${result.backupId}`}\n`,
    );
  }

  const workspaceRepository = strictAllowedRoots === undefined
    ? rawWorkspaceRepository
    : new StrictWorkspaceRepository(rawWorkspaceRepository, strictAllowedRoots);
  const workspaceService = new WorkspaceService(workspaceRepository);
  const unrestricted = stdioFullBypassAll || (strictAllowedRoots === undefined
    ? isUnrestricted(process.env, settingsRepository.get(UNRESTRICTED_SETTING_KEY))
    : false);

  const requestedRaw = readArg('--workspace') ?? process.env.UNIFIED_MPC_WORKSPACE;
  const registeredProjects = (await workspaceService.list())
    .filter((entry) => !isMachineRootPath(entry.realRootPath) && !isMachineRootPath(entry.rootPath));
  const requestedPath = resolveRequestedWorkspacePath({
    ...(requestedRaw === undefined ? {} : { requestedPath: requestedRaw }),
    ...(strictAllowedRoots === undefined ? {} : { strictAllowedRoots }),
    registeredProjectPaths: registeredProjects.map((entry) => entry.realRootPath),
  });
  if (requestedPath === null) {
    process.stderr.write('Unified-MPC stdio: no project workspace is configured; pass --workspace <path>\n');
    process.exit(2);
  }
  if (!fs.existsSync(requestedPath)) {
    process.stderr.write(`Unified-MPC stdio: workspace path does not exist: ${requestedPath}\n`);
    process.exit(2);
  }

  let workspace: Workspace;
  if (strictAllowedRoots !== undefined) {
    // This environment variable is consumed by the host-native runtime. Use
    // the platform delimiter so POSIX roots remain independently addressable.
    process.env.UNIFIED_MPC_CAPABILITY_ROOTS = strictAllowedRoots.join(path.delimiter);
    for (const root of strictAllowedRoots) {
      const normalized = comparableWorkspaceRoot(root);
      const existing = normalized === null ? undefined : (await workspaceService.list()).find((entry) => comparableWorkspaceRoot(entry.realRootPath) === normalized);
      if (existing !== undefined) continue;
      const added = await workspaceService.add(hostPathApi(process.platform).basename(root) || root, root);
      if (!added.ok) throw new Error(`Could not register strict allowed root ${root}: ${added.error.message}`);
    }
    const selectedAllowedRoot = await requestedPathInsideAllowedRoot(requestedPath, strictAllowedRoots);
    const selectedNorm = comparableWorkspaceRoot(selectedAllowedRoot);
    const selected = selectedNorm === null ? undefined : (await workspaceService.list()).find((entry) => comparableWorkspaceRoot(entry.realRootPath) === selectedNorm);
    if (selected === undefined) throw new Error(`Strict allowed root was not registered: ${selectedAllowedRoot}`);
    workspace = selected;
  } else {
    const requestedNorm = comparableWorkspaceRoot(requestedPath);
    const workspaces = await workspaceService.list();
    let selected = requestedNorm === null ? undefined : workspaces.find((entry) => comparableWorkspaceRoot(entry.realRootPath) === requestedNorm);
    if (selected === undefined) {
      const added = await workspaceService.add(hostPathApi(process.platform).basename(requestedPath) || 'Workspace', requestedPath);
      if (!added.ok) throw new Error(`Could not register ${requestedPath}: ${added.error.message}`);
      selected = added.value;
    }
    workspace = selected;
  }

  for (const entry of await workspaceService.list()) {
    process.stderr.write(`Unified-MPC workspace id=${entry.id} root=${entry.realRootPath}\n`);
  }
  // A reset archives every registration, and this startup then restores the
  // workspace it serves with the same id. Reconcile only after that restore, so
  // a generation the provider will reuse without a reindex stays pinned. The
  // raw registry is the known set: a workspace outside the strict allowlist is
  // still a live registration and its ledger row must survive.
  const reconciled = await reconcileProviderGenerations(
    new ProviderGenerationLedger(path.join(dataPath, 'canonical')),
    rawWorkspaceService,
    new ThaiRagWorkspaceVerificationStore(dataPath),
  );
  if (reconciled.error !== undefined) {
    process.stderr.write(
      `Unified-MPC stdio: could not release orphaned provider generations: ${reconciled.error}\n`,
    );
  }
  database.close();

  const buildProvenance = loadBuildProvenance();
  const runtimeAdmissionIdentity = createRuntimeAdmissionIdentity(buildProvenance);
  const runtime = createStdioMcpRuntime(dataPath, workspace, unrestricted, {
    runtimeAdmissionIdentity,
    activityDiagnosticsLabel: 'Unified-MPC MCP stdio',
    checkpointEncryptionKey,
    permissionProfile: profileName,
    fullBypassAll: stdioFullBypassAll,
    persistWorkspaceSelection: true,
    // #407 single-host: the client-facing stdio peer follows the long-lived
    // HTTP host and never elects itself. Standalone stdio deployments set
    // UNIFIED_THAI_RAG_FORWARD_ONLY=0 to restore local election.
    thaiRagForwardOnlyDefault: true,
    ...(strictAllowedRoots === undefined ? {} : { strictAllowedRoots }),
  });
  await runtime.activityReady;
  await runtime.recoveryReady;
  await startNativeProviderOrDegrade(
    () => runtime.initializeThaiRag(),
    (line) => process.stderr.write(line),
  );
  process.stderr.write(
    `Unified-MPC MCP stdio ready primary=${workspace.id} root=${workspace.realRootPath} profile=${profileName}`
      + `${stdioFullBypassAll ? ' full_bypass=1' : ''}${unrestricted ? ' unrestricted=1' : ''}${strictAllowedRoots === undefined ? '' : ` strict_roots=${strictAllowedRoots.length}`}\n`,
  );

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await handle?.close(); } catch { /* transport may already be closed */ }
    try { await runtime.close(); } catch { /* runtime may already be closing */ }
    process.exit(0);
  };

  const handle = startMcpStdio({
    implementationVersion: buildProvenance.buildVersion,
    services: runtime.services,
    actor: runtime.actor,
    deferredHandleRecorder: runtime.deferredHandleRecorder,
    deferredSettlementRecorder: runtime.deferredSettlementRecorder,
    activityTracker: runtime.activityTracker,
    traceProjection: runtime.traceProjection,
    codexToolsEnabled: runtime.codexToolsEnabled,
    ponytailModeProvider: () => runtime.ponytailMode,
    profileProvider: runtime.profileProvider,
    authorizationModeProvider: runtime.authorizationModeProvider,
    allowAiDeleteProvider: runtime.allowAiDeleteProvider,
    destructivePolicyProvider: runtime.destructivePolicyProvider,
    activeWorkspaceScopeProvider: runtime.activeWorkspaceScopeProvider,
    activeWorkspaceScopeUnavailableProvider: runtime.activeWorkspaceScopeUnavailableProvider,
    activeWorkspaceScopesProvider: runtime.activeWorkspaceScopesProvider,
    toolAvailabilitySnapshotProvider: () => runtime.toolAvailabilityService.snapshot(),
    toolAvailabilitySubscribe: (listener) => runtime.toolAvailabilityService.subscribe(listener),
    ...(runtime.approvalRequestCreationPort === undefined ? {} : { approvalRequestCreationPort: runtime.approvalRequestCreationPort }),
    ...(runtime.approvalExecutionPort === undefined ? {} : { approvalExecutionPort: runtime.approvalExecutionPort }),
    // #766: the redacted reason for an internal exception only survives through
    // this sink; the parent runtime keeps the child's stderr tail for exactly
    // that purpose.
    diagnostic: createStderrDiagnosticSink({ label: 'Unified-MPC MCP stdio' }),
    onError: (error): void => {
      if (/EPIPE|ECONNRESET|broken pipe/i.test(error.message)) {
        process.stderr.write(`Unified-MPC MCP stdio: peer closed (${error.message})\n`);
        void shutdown();
        return;
      }
      process.stderr.write(`Unified-MPC MCP stdio error: ${error.message}\n`);
    },
  });

  process.stdin.on('end', () => { void shutdown(); });
  process.stdin.on('close', () => { void shutdown(); });
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'ECONNRESET') void shutdown();
  });
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

function comparableWorkspaceRoot(value: string): string | null {
  return comparableHostPath(normalizeWorkspaceRoot(value, process.platform), process.platform);
}

main().catch((error: unknown) => {
  process.stderr.write(`Unified-MPC MCP stdio failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
  process.exit(1);
});
