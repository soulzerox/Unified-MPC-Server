#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createCrossClientHostMutationApprovalProvider, createMcpRuntimeDiagnosticsProvider, hostApprovalBrokerDirectory, IncrementalVerifier, startMcpHttp } from '@unified-mpc/mcp-server';
import { isUnrestricted, MCP_RUNTIME_GENERATION_SETTINGS_KEY, resolveDataPath as resolveDataPathFromShared } from '@unified-mpc/shared';
import { assertStorageIdentitySafe, SqliteDatabase, SqliteSettingsRepository, SqliteWorkspaceRepository } from '@unified-mpc/storage';
import { WorkspaceService, type Workspace } from '@unified-mpc/workspace';
import { configuredLegacySessionTtlMs, createHostProjectionRecorder, createWebMcpHttpServerOptions, desktopFullBypassAllEnabled, resolveMcpHttpPort, startMcpHttpBeforeProvider } from '../commands/mcp-http.js';
import { createStdioMcpRuntime } from '../runtime/stdio-mcp-runtime.js';
import { createRuntimeAdmissionIdentity, loadBuildProvenance } from '../build-provenance.js';

function envList(name: string): readonly string[] | undefined {
  const values = (process.env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  return values.length === 0 ? undefined : values;
}

async function selectWorkspace(service: WorkspaceService): Promise<Workspace> {
  const requested = process.env.UNIFIED_MPC_WORKSPACE?.trim();
  if (requested === undefined) throw new Error('UNIFIED_MPC_WORKSPACE is required for HTTP MCP runtime');
  const resolved = path.resolve(requested);
  if (!fs.existsSync(resolved)) throw new Error(`Workspace path does not exist: ${resolved}`);
  const existing = (await service.list()).find((entry) => entry.realRootPath === resolved || entry.rootPath === resolved);
  if (existing !== undefined) return existing;
  const added = await service.add(path.basename(resolved) || 'Workspace', resolved);
  if (!added.ok) throw new Error(added.error.message);
  return added.value;
}

async function main(): Promise<void> {
  const dataPath = resolveDataPathFromShared();
  assertStorageIdentitySafe(dataPath);
  fs.mkdirSync(dataPath, { recursive: true });
  const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
  const settings = new SqliteSettingsRepository(database);
  const workspace = await selectWorkspace(new WorkspaceService(new SqliteWorkspaceRepository(database)));
  const desktopFullBypassAllProvider = (): boolean => desktopFullBypassAllEnabled(settings);

  const buildProvenance = loadBuildProvenance();
  const runtimeAdmissionIdentity = createRuntimeAdmissionIdentity(buildProvenance);
  const runtime = createStdioMcpRuntime(dataPath, workspace, isUnrestricted(process.env, undefined), {
    persistWorkspaceSelection: true,
    activityDiagnosticsLabel: 'Unified-MPC MCP HTTP',
    runtimeAdmissionIdentity,
    fullBypassAllProvider: desktopFullBypassAllProvider,
  });
  await runtime.activityReady;
  await runtime.recoveryReady;
  const brokeredHostMutationApprovalProvider = createCrossClientHostMutationApprovalProvider({
    directory: hostApprovalBrokerDirectory(dataPath),
  });
  const incrementalVerifier = new IncrementalVerifier();
  const runtimeDiagnosticsProvider = createMcpRuntimeDiagnosticsProvider({
    services: runtime.services,
    actor: runtime.actor,
    activityTracker: runtime.activityTracker,
    incrementalVerifier,
  });
  const startup = await startMcpHttpBeforeProvider({
    start: async () => startMcpHttp(createWebMcpHttpServerOptions({
      port: resolveMcpHttpPort(),
      buildProvenance,
      runtimeAdmissionIdentity,
      services: runtime.services,
      actor: runtime.actor,
      deferredHandleRecorder: runtime.deferredHandleRecorder,
      deferredSettlementRecorder: runtime.deferredSettlementRecorder,
      activityTracker: runtime.activityTracker,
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
      legacySessionTtlMs: configuredLegacySessionTtlMs(),
      hostProjectionRecorder: createHostProjectionRecorder(settings),
      incrementalVerifier,
      runtimeDiagnosticsProvider,
      allowedHostnamesProvider: (): readonly string[] | undefined => settingList(settings, 'mcp_allowed_hostnames', 'UNIFIED_MPC_MCP_ALLOWED_HOSTNAMES'),
      allowedOriginsProvider: (): readonly string[] | undefined => settingList(settings, 'mcp_allowed_origins', 'UNIFIED_MPC_MCP_ALLOWED_ORIGINS'),
    }, brokeredHostMutationApprovalProvider)),
    initializeProvider: runtime.initializeThaiRag,
  });
  // #174: the gateway reads this row instead of reaching into this process, so a proof from a
  // previous boot cannot be mistaken for evidence about the process serving now. It is written
  // only after the bind succeeded: a failed start (for example EADDRINUSE while an older runtime
  // still owns the port) must not name a generation that never served, or every proof the real
  // process writes would be rejected as foreign.
  settings.set(MCP_RUNTIME_GENERATION_SETTINGS_KEY, runtimeAdmissionIdentity.runtimeGeneration);
  process.stderr.write(`Unified-MPC MCP HTTP ready endpoint=${startup.handle.endpoint.href} identity=${new URL('/_unified-mpc/identity', startup.handle.endpoint).href} thai-rag=starting\n`);
  void runtime.mergeReconciliationPoller.start().then((summary) => {
    const nonOk = summary.repositories.filter((entry) => entry.status !== 'ok');
    process.stderr.write(`Unified-MPC merge reconciliation polling started repositories=${summary.repositories.length} non_ok=${nonOk.length}\n`);
  }).catch((error: unknown) => {
    process.stderr.write(`Unified-MPC merge reconciliation polling startup error=${error instanceof Error ? error.message : String(error)}\n`);
  });

  let closing = false;
  let exitCode = 0;
  void startup.providerReady.then(() => {
    process.stderr.write('Unified-MPC Thai-RAG startup state=ready\n');
  }).catch((error: unknown) => {
    exitCode = 1;
    process.stderr.write(`Unified-MPC Thai-RAG startup state=degraded error=${error instanceof Error ? error.message : String(error)}\n`);
  });
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await startup.handle.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    database.close();
    process.exit(exitCode);
  };
  process.once('SIGINT', () => { void close(); });
  process.once('SIGTERM', () => { void close(); });
}

function settingList(settings: SqliteSettingsRepository, key: string, envName: string): readonly string[] | undefined {
  const persisted = parseList(settings.get(key));
  return persisted ?? envList(envName);
}

function parseList(value: string | null): readonly string[] | undefined {
  if (value === null) return undefined;
  const values = value.split(',').map((item) => item.trim()).filter(Boolean);
  return values.length === 0 ? undefined : values;
}

main().catch((error: unknown) => {
  process.stderr.write(`Unified-MPC MCP HTTP failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
