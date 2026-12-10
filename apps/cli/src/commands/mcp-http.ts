import { HOST_PROJECTION_PROOF_SETTINGS_KEY, MCP_RUNTIME_GENERATION_SETTINGS_KEY, USER_SETTING_KEYS, parseBooleanSetting, serializeHostProjectionProof, type HostProjectionProof } from '@unified-mpc/shared';
import { appError, err, type Result } from '@unified-mpc/domain';
import { DEFAULT_LEGACY_SESSION_TTL_MS, startMcpHttp, type McpHttpServerHandle, type McpHttpServerOptions } from '@unified-mpc/mcp-server';
import type { Workspace } from '@unified-mpc/workspace';
import { createStderrDiagnosticSink } from '../runtime/diagnostic-sink.js';

/** The loopback port the HTTP MCP runtime binds unless `UNIFIED_MPC_PORT` overrides it. */
export const DEFAULT_MCP_HTTP_PORT = 18_765;

/**
 * `UNIFIED_MPC_PORT` is operator input, so an unusable value must not crash the
 * runtime: fall back to the documented default instead. `doctor` uses the same
 * parser so its port check describes the port the runtime would actually bind.
 */
export function resolveMcpHttpPort(environment: NodeJS.ProcessEnv = process.env): number {
  const value = Number(environment.UNIFIED_MPC_PORT ?? DEFAULT_MCP_HTTP_PORT);
  return Number.isInteger(value) && value >= 0 && value <= 65_535 ? value : DEFAULT_MCP_HTTP_PORT;
}

export interface ConfiguredWorkspaceResolver {
  resolve(reference: string): Promise<Result<Workspace>>;
}

export interface McpHttpServerStarter {
  start(options: McpHttpServerOptions): Promise<McpHttpServerHandle>;
}

export interface McpHttpCommandOptions {
  readonly workspaceReference: string;
  readonly resolver: ConfiguredWorkspaceResolver;
  readonly createServerOptions: (workspace: Workspace) => McpHttpServerOptions;
  readonly starter?: McpHttpServerStarter;
}

export interface McpHttpCommandResult {
  readonly workspaceId: string;
  readonly handle: McpHttpServerHandle;
}

export type McpHttpProviderStartupState =
  | { readonly phase: 'starting' }
  | { readonly phase: 'ready' }
  | { readonly phase: 'degraded'; readonly error: string };

export interface McpHttpProviderStartup {
  readonly handle: McpHttpServerHandle;
  readonly providerReady: Promise<void>;
  state(): McpHttpProviderStartupState;
}

export interface McpHttpProviderStartupOptions {
  start(): Promise<McpHttpServerHandle>;
  initializeProvider(): Promise<void>;
}

const defaultStarter: McpHttpServerStarter = {
  start: startMcpHttp,
};

export interface HttpFullBypassSettings {
  get(key: string): string | null;
}

export function desktopFullBypassAllEnabled(
  settings: HttpFullBypassSettings,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = environment.UNIFIED_MPC_DESKTOP_FULL_BYPASS_ALL;
  return configured !== undefined
    ? parseBooleanSetting(configured, false)
    : parseBooleanSetting(settings.get(USER_SETTING_KEYS.desktopFullBypassAll), false);
}

export function configuredLegacySessionTtlMs(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = environment.UNIFIED_MPC_LEGACY_SESSION_TTL_MS?.trim();
  if (configured === undefined || configured.length === 0) return DEFAULT_LEGACY_SESSION_TTL_MS;
  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('UNIFIED_MPC_LEGACY_SESSION_TTL_MS must be a positive integer number of milliseconds');
  }
  return value;
}

export async function startMcpHttpBeforeProvider(
  options: McpHttpProviderStartupOptions,
): Promise<McpHttpProviderStartup> {
  const handle = await options.start();
  let state: McpHttpProviderStartupState = { phase: 'starting' };
  const providerReady = options.initializeProvider().then(
    () => {
      state = { phase: 'ready' };
    },
    (error: unknown) => {
      state = { phase: 'degraded', error: error instanceof Error ? error.message : String(error) };
      throw error;
    },
  );
  void providerReady.catch(() => undefined);
  return { handle, providerReady, state: (): McpHttpProviderStartupState => state };
}

/**
 * #174: starts the HTTP runtime, then persists this boot's generation. The row is written only
 * after `start()` resolved (the port is actually bound): a failed bind must not name a generation
 * that never served, or every proof the process still serving writes would be rejected as foreign.
 */
export async function startMcpHttpBeforeProviderWithGeneration(
  options: McpHttpProviderStartupOptions,
  settings: { set(key: string, value: string): void },
  generation: string,
): Promise<McpHttpProviderStartup> {
  const startup = await startMcpHttpBeforeProvider(options);
  settings.set(MCP_RUNTIME_GENERATION_SETTINGS_KEY, generation);
  return startup;
}

export type WebMcpHttpServerOptions = Omit<McpHttpServerOptions, 'hostMutationApprovalProvider'> & {
  readonly hostMutationApprovalProvider?: NonNullable<McpHttpServerOptions['hostMutationApprovalProvider']>;
};

/**
 * Web never inherits a direct trusted-host adapter from its upstream runtime.
 * A broker provider must be supplied explicitly through the second argument so
 * remote Web calls can only reach a separately connected trusted local worker.
 *
 * #766: an internal exception is redacted into a generic `INTERNAL_ERROR`
 * before it reaches the client, so the reason only survives through the
 * `DiagnosticLogger`. Installing the stderr sink here keeps every HTTP runtime
 * failure greppable in the journal instead of vanishing.
 */
export function createWebMcpHttpServerOptions(
  options: McpHttpServerOptions,
  brokeredHostMutationApprovalProvider?: McpHttpServerOptions['hostMutationApprovalProvider'],
): WebMcpHttpServerOptions {
  const { hostMutationApprovalProvider, ...webOptions } = options;
  void hostMutationApprovalProvider;
  const diagnosed: McpHttpServerOptions = {
    ...webOptions,
    diagnostic: webOptions.diagnostic ?? createStderrDiagnosticSink({ label: 'Unified-MPC MCP HTTP' }),
  };
  return brokeredHostMutationApprovalProvider === undefined
    ? diagnosed
    : { ...diagnosed, hostMutationApprovalProvider: brokeredHostMutationApprovalProvider };
}

/**
 * #174: the MCP process is the only one that can witness a host request, so it writes the proof
 * into the shared per-user settings row the gateway reads. The CLI and the web app open the same
 * `unified-mpc.sqlite`, so this survives them being different processes and different restarts.
 */
export function createHostProjectionRecorder(
  settings: { set(key: string, value: string): void },
): (proof: HostProjectionProof) => void {
  return (proof: HostProjectionProof): void => {
    settings.set(HOST_PROJECTION_PROOF_SETTINGS_KEY, serializeHostProjectionProof(proof));
  };
}

export async function runMcpHttpCommand(
  options: McpHttpCommandOptions,
): Promise<Result<McpHttpCommandResult>> {
  if (options.workspaceReference.trim().length === 0) {
    return err(appError('INVALID_INPUT', 'A workspace reference is required'));
  }

  const resolved = await options.resolver.resolve(options.workspaceReference);
  if (!resolved.ok) return resolved;

  const serverOptions = createWebMcpHttpServerOptions(options.createServerOptions(resolved.value));
  const handle = await (options.starter ?? defaultStarter).start(serverOptions);
  return {
    ok: true,
    value: { workspaceId: resolved.value.id, handle },
  };
}
