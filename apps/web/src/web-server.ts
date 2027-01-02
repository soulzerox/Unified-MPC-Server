import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import { renderDashboardHtml } from './dashboard-html.js';
import { CloudflareTunnelReconciler, type CloudflareTunnelSetup } from './cloudflare-client.js';
import { GatewayService } from '@unified-mpc/cf-gateway';
import type { GatewayTunnelConfiguration } from '@unified-mpc/cf-gateway';
import { boundedTraceparent, createTraceSpanId, err, formatTraceparent, isTraceId, ok, MAX_APPROVAL_HISTORY_ENTRIES, parseTraceparent, type Result } from '@unified-mpc/domain';
import type {
  GoalRuntimeEventReplayPage,
  GoalRuntimeSnapshotRecord,
  MultiplexedGoalRuntimeEventReplayPage,
  ListWorkspaceGoalRuntimeSnapshotsRequest,
  ReplayGoalRuntimeEventsRequest,
  ReplayWorkspaceGoalRuntimeEventsRequest,
  WorkspaceAdmissionProjection,
} from '@unified-mpc/domain';
import type { SecretStore, SqliteSettingsRepository } from '@unified-mpc/storage';
import { isMcpRuntimeDiagnosticsSnapshot, resolveDataPath, HOST_PROJECTION_PROOF_SETTINGS_KEY, MCP_RUNTIME_GENERATION_SETTINGS_KEY, type McpRuntimeDiagnosticsSnapshot } from '@unified-mpc/shared';
import {
  CanonicalExtensionRegistry,
  CanonicalMcpMigrationCutoverStateStore,
  CanonicalSkillMigrationCutoverStateStore,
  DEFAULT_EXTENSIONS_SETTINGS,
  EXTENSIONS_SETTINGS_KEY,
  IdeSyncService,
  McpConfigLoader,
  PrunerService,
  SkillCatalog,
  configuredPolicies,
  parseExtensionsSettings,
  reconcileRuntimePolicies,
  type CanonicalExtensionEntry,
  type ExtensionsSettings,
  type PolicyEntry,
  type PruneServerInput,
  type RuntimePolicySnapshot,
  type SyncTarget,
} from '@unified-mpc/extensions';

export interface WebWorkspaceSummary {
  readonly id: string;
  readonly displayName: string;
  readonly rootPath: string;
  readonly realRootPath: string;
}

export interface WebWorkspaceSelectionSnapshot {
  readonly primaryWorkspaceId: string;
  readonly activeWorkspaceIds: readonly string[];
}

export interface WebGoalStepSummary {
  readonly id: string;
  readonly title: string;
  readonly status: string;
}

export interface WebGoalSummary {
  readonly goalId: string;
  readonly goalKey: string;
  readonly objective: string;
  readonly status: 'active';
  readonly currentPhase: string;
  readonly progress: { readonly completed: number; readonly total: number };
  readonly blockers: readonly string[];
  readonly nextAction: string;
  readonly steps: readonly WebGoalStepSummary[];
  readonly updatedAt: string;
}

export interface WebWorkspaceCleanupEvaluation {
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly disposition: 'blocked' | 'retention_pending' | 'retention_candidate';
  readonly blockers: readonly string[];
  readonly workspaceAvailable: boolean;
  readonly writerLeaseActive: boolean;
  readonly durableReferenceState: 'clear' | 'present' | 'unknown';
  readonly retentionStartedAt?: string;
  readonly retentionEligibleAt?: string;
  readonly retentionRemainingMs?: number;
}

export interface WorkspaceControlPort {
  list(): Promise<readonly WebWorkspaceSummary[]>;
  /** Optional for embedders; production Web composition supplies the read-only #80 evaluator. */
  cleanupEvaluations?(): Promise<readonly WebWorkspaceCleanupEvaluation[]>;
  selection(): Promise<WebWorkspaceSelectionSnapshot | null>;
  activate(workspaceId: string): Promise<WebWorkspaceSelectionSnapshot>;
  deactivate(workspaceId: string): Promise<WebWorkspaceSelectionSnapshot>;
  setPrimary(workspaceId: string): Promise<WebWorkspaceSelectionSnapshot>;
  remove(workspaceId: string): Promise<WebWorkspaceSelectionSnapshot | null>;
}

/** One workspace's `mutate` posture, supplied by the CLI which owns the profile read. */
export interface WebWorkflowGateProjection {
  readonly phase: 'mutate';
  readonly mode: string;
  /** False when the runtime could not read a fact the decision needs. */
  readonly evaluated: boolean;
  /**
   * The verdict, or absent when the answer depends on evidence this reader cannot
   * see. Absent is not `false`: the WebUI has no harness ledger, so for an opt-in
   * workspace the requirement is reported and the verdict is left to the runtime.
   */
  readonly blocked?: boolean;
  readonly blockers?: readonly {
    readonly code: string;
    readonly detail?: string;
    readonly clearedBy: string;
  }[];
  readonly note?: string;
}

/**
 * Read-only projection of the workflow gate's `mutate` phase for one workspace.
 * The WebUI shows posture and rules, never a verdict about another session's
 * evidence: harness activation is in-process and per session, so a web process
 * cannot see it and must say so rather than guess.
 */
export type WorkflowGateProbe = (workspaceId: string) => Promise<WebWorkflowGateProjection | undefined>;

/**
 * One pending approval as the inbox read renders it (#19 §15): the id, when it
 * expires, and the plain-language summary the operator CLI explains. The
 * summary stops before the exact-scope block, so the frozen action, its
 * fingerprint, the scope and any credential never reach this projection, and
 * neither does a reply command a client must never issue.
 */
export interface WebApprovalPendingSummary {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly summary: string;
  /**
   * Derived from the stored deadline against the probe's `now`, not from the
   * stored state: this probe never sweeps, so a past-deadline row stays in this
   * list until a CLI read or a decision closes it. The decision gate refuses
   * such a request as `expired` before any store write, so showing it as
   * actionable here would be the lie. Nothing is written to derive this.
   */
  readonly expired: boolean;
}

/** One decided approval row (#19 observability). Terminal states only. */
export interface WebApprovalHistoryRow {
  readonly requestId: string;
  readonly state: 'approved' | 'denied' | 'expired' | 'cancelled' | 'consumed';
  readonly category: string;
  readonly goalId?: string;
  readonly effectSummary: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
}

export interface WebApprovalInboxProjection {
  readonly pending: readonly WebApprovalPendingSummary[];
  readonly history: readonly WebApprovalHistoryRow[];
}

/**
 * Read-only approval inbox for one workspace. The CLI owns the store, so it
 * supplies this projection; the control plane never decides, revives, spends or
 * executes an approval, and a probe failure degrades this endpoint only.
 */
export type ApprovalInboxProbe = (input: {
  readonly workspaceId: string;
  readonly limit?: number;
  readonly now: number;
}) => Promise<WebApprovalInboxProjection>;

export interface GoalControlPort {
  countOpen(workspaceId: string): Promise<number>;
  preferred(workspaceId: string): Promise<string | null>;
  listOpen(workspaceId: string): Promise<readonly WebGoalSummary[]>;
  continue(workspaceId: string, goalId: string): Promise<WebGoalSummary>;
}

export interface GoalRuntimeReadPort {
  listWorkspaceGoalRuntimeSnapshots(
    request: ListWorkspaceGoalRuntimeSnapshotsRequest,
  ): Promise<readonly GoalRuntimeSnapshotRecord[]>;
  replayWorkspaceGoalRuntimeEvents(
    request: ReplayWorkspaceGoalRuntimeEventsRequest,
  ): Promise<GoalRuntimeEventReplayPage>;
  replayGoalRuntimeEvents?(
    request: ReplayGoalRuntimeEventsRequest,
  ): Promise<MultiplexedGoalRuntimeEventReplayPage>;
  readWorkspaceAdmissionProjection?(workspaceId: string): Promise<WorkspaceAdmissionProjection | undefined>;
}

export interface WebMcpRuntimeIdentity {
  readonly product: string;
  readonly service: string;
  readonly protocol: number;
  readonly version: string;
  readonly buildVersion?: string;
  readonly buildCommit?: string;
  readonly buildShortCommit?: string;
  readonly buildTime?: string;
  readonly buildDirty?: boolean;
}

export type McpIdentityProbe = (localPort: number, traceId?: string) => Promise<WebMcpRuntimeIdentity | null>;
export type McpRuntimeDiagnosticsProbe = (localPort: number, traceId?: string) => Promise<McpRuntimeDiagnosticsSnapshot | null>;

export interface StorageDiagnosticsSnapshot {
  readonly dataRoot: string;
  readonly sqlite: {
    readonly path: string;
    readonly exists: boolean;
    readonly schemaVersion: string | null;
    readonly settingsRowCount: number;
    readonly keyPresence: Readonly<Record<string, boolean>>;
  };
  readonly secretService: {
    readonly provider: string;
    readonly service: string | null;
    readonly available: boolean;
    readonly secretPresence: Readonly<Record<string, boolean | null>>;
    readonly error?: 'lookup_failed';
  };
}

export type StorageDiagnosticsProbe = (traceId?: string) => Promise<StorageDiagnosticsSnapshot>;

/**
 * Read-only canonical store projection supplied by the CLI, which owns the
 * canonical stores. The web server never reads those stores directly.
 */
export type CanonicalStatusProbe = (options?: {
  /** Bound on refs, overlays, jobs and blocker rows; the probe applies its own default/cap. */
  readonly limit?: number;
}) => Promise<unknown>;

/** The WebUI status card is bounded; `?limit=` may not exceed this. */
export const CANONICAL_STATUS_MAX_LIMIT = 200;

/**
 * Read-only repository inventory of stored structural generations, supplied by
 * the CLI/control-plane owner. The web server never reads the record store.
 */
export type StructuralStatusProbe = (options?: {
  /** Bound on repositories; the probe applies its own default/cap. */
  readonly limit?: number;
}) => Promise<unknown>;

/** The structural generations card is bounded; `?limit=` may not exceed this. */
export const STRUCTURAL_STATUS_MAX_LIMIT = 200;

/**
 * Read-only canonical revision history plus GC lease/quarantine snapshot,
 * supplied by the CLI. `revisions` is the `index revision list` report and `gc`
 * is the `index gc status` report; the web server never reads those stores
 * directly.
 */
export interface CanonicalLifecycleSnapshot {
  readonly revisions: unknown;
  readonly gc: unknown;
}

/** The WebUI lifecycle card is bounded; `?limit=` may not exceed this. */
export const CANONICAL_LIFECYCLE_MAX_LIMIT = 200;

export type CanonicalLifecycleProbe = (options?: {
  /** Bound on revisions and quarantine rows; the probe applies its own default/cap. */
  readonly limit?: number;
}) => Promise<CanonicalLifecycleSnapshot>;

export type GatewayPersistenceLoadState = 'never_configured' | 'loaded' | 'partial' | 'load_failed';
export interface GatewayPersistenceStatus {
  readonly state: GatewayPersistenceLoadState;
  readonly nonSecretConfigured: boolean;
  readonly tunnelToken: {
    readonly configured: boolean;
    readonly present: boolean | null;
  };
  readonly apiToken: {
    readonly configured: boolean;
    readonly present: boolean | null;
  };
}

export type GatewayRestoreState = 'idle' | 'restoring' | 'degraded' | 'connected' | 'stopped';
export interface GatewayRestoreStatus {
  readonly state: GatewayRestoreState;
  readonly attempt: number;
  readonly lastError?: string;
  readonly retryInMs?: number;
}

export interface ControlPlaneServerOptions {
  readonly port?: number;
  readonly gatewayLocalPort?: number;
  readonly workspaceRoots?: readonly string[];
  readonly dataDir?: string;
  readonly gateway?: GatewayService;
  readonly pruner?: PrunerService;
  readonly ideSync?: IdeSyncService;
  readonly skillCatalog?: SkillCatalog;
  readonly serverCatalog?: McpConfigLoader;
  /** Test-only override; production generates a fresh token on every startup. */
  readonly capabilityToken?: string;
  readonly settingsRepository?: Pick<SqliteSettingsRepository, 'get' | 'set' | 'delete'>;
  readonly secretStore?: SecretStore;
  readonly cloudflareReconciler?: CloudflareTunnelReconciler;
  readonly workspaceControl?: WorkspaceControlPort;
  readonly goalControl?: GoalControlPort;
  readonly goalRuntimeRead?: GoalRuntimeReadPort;
  /** Test-only override for the bounded SSE event-log poll cadence. */
  readonly goalRuntimeStreamPollMs?: number;
  /** Test-only override for one runtime read before the stream degrades/reconnects. */
  readonly goalRuntimeStreamReadTimeoutMs?: number;
  /** Test-only override for graceful HTTP shutdown before lingering browser sockets are closed. */
  readonly serverShutdownGraceMs?: number;
  readonly mcpIdentityProbe?: McpIdentityProbe;
  readonly mcpRuntimeDiagnosticsProbe?: McpRuntimeDiagnosticsProbe;
  readonly storageDiagnosticsProbe?: StorageDiagnosticsProbe;
  readonly canonicalStatusProbe?: CanonicalStatusProbe;
  readonly structuralStatusProbe?: StructuralStatusProbe;
  readonly workflowGateProbe?: WorkflowGateProbe;
  readonly approvalInboxProbe?: ApprovalInboxProbe;
  readonly canonicalLifecycleProbe?: CanonicalLifecycleProbe;
  /** Test-only override for persisted Gateway restore retry cadence. */
  readonly gatewayRestoreRetryBaseMs?: number;
  /** Test-only override for persisted Gateway restore retry ceiling. */
  readonly gatewayRestoreRetryMaxMs?: number;
  /** Test-only override for stalled persisted Gateway supervision deadline. */
  readonly gatewayRestoreStallMs?: number;
  readonly closeSettings?: () => void;
}

const GOAL_RUNTIME_SNAPSHOT_LIMIT = 500;
const GOAL_RUNTIME_REPLAY_LIMIT = 100;
const DEFAULT_GOAL_RUNTIME_STREAM_POLL_MS = 500;
const DEFAULT_GOAL_RUNTIME_STREAM_READ_TIMEOUT_MS = 5_000;
const DEFAULT_SERVER_SHUTDOWN_GRACE_MS = 1_000;
const DEFAULT_GATEWAY_RESTORE_STALL_MS = 120_000;
const GOAL_RUNTIME_STREAM_KEEPALIVE_MS = 15_000;
const GOAL_RUNTIME_SNAPSHOT_CONCURRENCY = 8;

const SETTING_KEYS = Object.freeze({
  tunnelName: 'cloudflare_tunnel_name',
  publicUrl: 'cloudflare_public_url',
  allowedHostnames: 'mcp_allowed_hostnames',
  allowedOrigins: 'mcp_allowed_origins',
  tokenConfigured: 'cloudflare_tunnel_token_configured',
  accountId: 'cloudflare_account_id',
  zoneName: 'cloudflare_zone_name',
  originUrl: 'cloudflare_origin_url',
  remoteTunnelId: 'cloudflare_remote_tunnel_id',
  apiTokenConfigured: 'cloudflare_api_token_configured',
  gatewayDesiredState: 'cloudflare_gateway_desired_state',
  extensions: EXTENSIONS_SETTINGS_KEY,
});

interface RegisteredServer {
  readonly serverId: string;
  readonly name: string;
  readonly source: string;
}

interface CanonicalSkillGenerationDiagnostics {
  readonly activeGenerationId: string;
  readonly previousGenerationId?: string;
  readonly generationPath: string;
  readonly managedRoot: string;
  readonly stagedCount: number;
  readonly skippedCount: number;
}

interface CanonicalMcpGenerationDiagnostics {
  readonly activeGenerationId: string;
  readonly previousGenerationId?: string;
  readonly stageSchemaVersion: 1 | 2;
  readonly generationPath: string;
  readonly registryPath: string;
  readonly stagedCount: number;
  readonly skippedCount: number;
}

interface CanonicalExtensionDiagnostics {
  readonly registryGeneration: number;
  readonly skills: {
    readonly entries: readonly CanonicalExtensionEntry[];
    readonly activeGeneration: CanonicalSkillGenerationDiagnostics | null;
  };
  readonly mcpServers: {
    readonly entries: readonly CanonicalExtensionEntry[];
    readonly activeGeneration: CanonicalMcpGenerationDiagnostics | null;
  };
}

export interface TelemetryLogEntry {
  readonly time: string;
  readonly level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
  readonly msg: string;
}

export class ControlPlaneServer {
  private readonly server: HttpServer;
  private readonly configuredPort: number;
  private readonly workspaceRoots: ReadonlySet<string>;
  private boundPort = 0;
  private readonly gateway: GatewayService;
  private readonly ownsGateway: boolean;
  private readonly dataDir: string;
  private readonly prunerOverride: PrunerService | undefined;
  private readonly ideSync: IdeSyncService;
  private readonly skillCatalogOverride: SkillCatalog | undefined;
  private readonly serverCatalogOverride: McpConfigLoader | undefined;
  private readonly serverRegistry = new Map<string, RegisteredServer>();
  private readonly telemetryLogs: TelemetryLogEntry[] = [];
  private readonly capabilityToken: Buffer;
  private readonly settingsRepository: Pick<SqliteSettingsRepository, 'get' | 'set' | 'delete'> | undefined;
  private readonly secretStore: SecretStore | undefined;
  private readonly cloudflareReconciler: CloudflareTunnelReconciler;
  private readonly workspaceControl: WorkspaceControlPort | undefined;
  private readonly goalControl: GoalControlPort | undefined;
  private readonly goalRuntimeRead: GoalRuntimeReadPort | undefined;
  private readonly goalRuntimeStreamPollMs: number;
  private readonly goalRuntimeStreamReadTimeoutMs: number;
  private readonly serverShutdownGraceMs: number;
  private readonly goalRuntimeStreamClosers = new Set<() => void>();
  private readonly mcpIdentityProbe: McpIdentityProbe;
  private readonly mcpRuntimeDiagnosticsProbe: McpRuntimeDiagnosticsProbe;
  private readonly storageDiagnosticsProbe: StorageDiagnosticsProbe | undefined;
  private readonly canonicalStatusProbe: CanonicalStatusProbe | undefined;
  private readonly structuralStatusProbe: StructuralStatusProbe | undefined;
  private readonly workflowGateProbe: WorkflowGateProbe | undefined;
  private readonly approvalInboxProbe: ApprovalInboxProbe | undefined;
  private readonly canonicalLifecycleProbe: CanonicalLifecycleProbe | undefined;
  private readonly gatewayRestoreRetryBaseMs: number;
  private readonly gatewayRestoreRetryMaxMs: number;
  private readonly gatewayRestoreStallMs: number;
  private readonly closeSettings: (() => void) | undefined;
  private gatewayRestoreGeneration = 0;
  private gatewayRestoreRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private gatewayRestoreStatus: GatewayRestoreStatus = { state: 'idle', attempt: 0 };
  private gatewayRestoreOwnsLifecycle = false;
  private gatewayRestoreProgressPhase = 'idle';
  private gatewayRestoreLastProgressAt = Date.now();
  private gatewaySupervisionLastGatewayState: string | undefined;
  private closing = false;

  private recordLog(level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR', msg: string): void {
    const now = new Date();
    const time = now.toTimeString().split(' ')[0] ?? '00:00:00';
    this.telemetryLogs.push({ time, level, msg });
    if (this.telemetryLogs.length > 200) {
      this.telemetryLogs.shift();
    }
  }

  public constructor(options: ControlPlaneServerOptions = {}) {
    this.configuredPort = options.port ?? configuredPort('UNIFIED_MPC_WEB_PORT', 3000);
    this.workspaceRoots = new Set((options.workspaceRoots ?? [process.cwd()]).map((root) => path.resolve(root.trim())).filter((root) => root.length > 0));
    this.ownsGateway = options.gateway === undefined;
    this.gateway = options.gateway ?? new GatewayService({
      localPort: options.gatewayLocalPort ?? configuredPort('UNIFIED_MPC_PORT', 18765),
      // #174: the MCP process writes the proof; this process only reads the shared settings row.
      hostProjectionProofReader: (): string | null => this.settingsRepository?.get(HOST_PROJECTION_PROOF_SETTINGS_KEY) ?? null,
      runtimeGenerationReader: (): string | null => this.settingsRepository?.get(MCP_RUNTIME_GENERATION_SETTINGS_KEY) ?? null,
    });
    this.dataDir = options.dataDir?.trim() || resolveDataPath();
    this.prunerOverride = options.pruner;
    this.ideSync = options.ideSync ?? new IdeSyncService();
    this.skillCatalogOverride = options.skillCatalog;
    this.serverCatalogOverride = options.serverCatalog;
    this.capabilityToken = Buffer.from(options.capabilityToken ?? randomBytes(32).toString('hex'), 'utf8');
    this.settingsRepository = options.settingsRepository;
    this.secretStore = options.secretStore;
    this.cloudflareReconciler = options.cloudflareReconciler ?? new CloudflareTunnelReconciler();
    this.workspaceControl = options.workspaceControl;
    this.goalControl = options.goalControl;
    this.goalRuntimeRead = options.goalRuntimeRead;
    if (options.goalRuntimeStreamPollMs !== undefined
      && (!Number.isInteger(options.goalRuntimeStreamPollMs) || options.goalRuntimeStreamPollMs <= 0)) {
      throw new Error('Goal runtime SSE poll interval must be a positive integer');
    }
    this.goalRuntimeStreamPollMs = options.goalRuntimeStreamPollMs ?? DEFAULT_GOAL_RUNTIME_STREAM_POLL_MS;
    if (options.goalRuntimeStreamReadTimeoutMs !== undefined
      && (!Number.isInteger(options.goalRuntimeStreamReadTimeoutMs) || options.goalRuntimeStreamReadTimeoutMs <= 0)) {
      throw new Error('Goal runtime SSE read timeout must be a positive integer');
    }
    this.goalRuntimeStreamReadTimeoutMs = options.goalRuntimeStreamReadTimeoutMs ?? DEFAULT_GOAL_RUNTIME_STREAM_READ_TIMEOUT_MS;
    if (options.serverShutdownGraceMs !== undefined
      && (!Number.isInteger(options.serverShutdownGraceMs) || options.serverShutdownGraceMs <= 0)) {
      throw new Error('Web server shutdown grace must be a positive integer');
    }
    this.serverShutdownGraceMs = options.serverShutdownGraceMs ?? DEFAULT_SERVER_SHUTDOWN_GRACE_MS;
    this.mcpIdentityProbe = options.mcpIdentityProbe ?? probeMcpRuntimeIdentity;
    this.mcpRuntimeDiagnosticsProbe = options.mcpRuntimeDiagnosticsProbe ?? probeMcpRuntimeDiagnostics;
    this.storageDiagnosticsProbe = options.storageDiagnosticsProbe;
    this.canonicalStatusProbe = options.canonicalStatusProbe;
    this.structuralStatusProbe = options.structuralStatusProbe;
    this.workflowGateProbe = options.workflowGateProbe;
    this.approvalInboxProbe = options.approvalInboxProbe;
    this.canonicalLifecycleProbe = options.canonicalLifecycleProbe;
    this.gatewayRestoreRetryBaseMs = options.gatewayRestoreRetryBaseMs ?? 1_000;
    this.gatewayRestoreRetryMaxMs = options.gatewayRestoreRetryMaxMs ?? 30_000;
    this.gatewayRestoreStallMs = options.gatewayRestoreStallMs ?? DEFAULT_GATEWAY_RESTORE_STALL_MS;
    if (!Number.isInteger(this.gatewayRestoreRetryBaseMs) || this.gatewayRestoreRetryBaseMs <= 0) {
      throw new Error('Gateway restore retry base must be a positive integer');
    }
    if (!Number.isInteger(this.gatewayRestoreRetryMaxMs) || this.gatewayRestoreRetryMaxMs < this.gatewayRestoreRetryBaseMs) {
      throw new Error('Gateway restore retry max must be greater than or equal to retry base');
    }
    if (!Number.isInteger(this.gatewayRestoreStallMs) || this.gatewayRestoreStallMs <= 0) {
      throw new Error('Gateway restore stall deadline must be a positive integer');
    }
    this.closeSettings = options.closeSettings;

    this.recordLog('INFO', 'ControlPlaneServer initialized with loopback policy guard');

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => this.handleRequestFailure(res, error));
    });
  }

  public get port(): number {
    return this.boundPort;
  }

  public async listen(): Promise<void> {
    this.closing = false;
    await new Promise<void>((resolve, reject) => {
      this.server.on('error', reject);
      this.server.listen(this.configuredPort, '127.0.0.1', () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
          this.recordLog('INFO', `ControlPlaneServer listening on http://127.0.0.1:${this.boundPort}`);
        }
        resolve();
      });
    });

    const generation = ++this.gatewayRestoreGeneration;
    void this.loadPersistedGatewayConfiguration(generation).catch((error: unknown) => {
      if (!this.isGatewayRestoreActive(generation)) return;
      const message = error instanceof Error ? error.message : 'unknown error';
      this.gatewayRestoreStatus = { state: 'degraded', attempt: this.gatewayRestoreStatus.attempt, lastError: message };
      this.recordLog('ERROR', `Persisted ChatGPT Gateway restore failed: ${message}`);
    });
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.cancelPersistedGatewayRestore('idle', false);
    for (const closeStream of [...this.goalRuntimeStreamClosers]) closeStream();
    this.goalRuntimeStreamClosers.clear();

    const serverClosed = new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server.closeIdleConnections();
    const forceCloseTimer = setTimeout(() => {
      this.recordLog('WARN', 'Web server graceful shutdown timed out; closing remaining HTTP connections');
      this.server.closeAllConnections();
    }, this.serverShutdownGraceMs);
    forceCloseTimer.unref?.();
    try {
      await serverClosed;
    } finally {
      clearTimeout(forceCloseTimer);
    }

    if (this.ownsGateway || this.gatewayRestoreOwnsLifecycle) await this.gateway.stop();
    this.closeSettings?.();
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (!isLoopbackHost(host) && !this.isAllowedControlPlaneHost(host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Host not allowed: loopback only' }));
      return;
    }

    // Browser Origin is required for mutations; Host remains primary loopback boundary.
    const origin = req.headers.origin;
    const requestPath = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort}`).pathname;
    const originRequired = req.method !== 'GET' && req.method !== 'HEAD' || requestPath === '/api/chatgpt-web/connect' || requestPath === '/api/chatgpt-web/disconnect';
    if (originRequired && origin === undefined) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Origin header required for mutations' }));
      return;
    }
    const mutation = (req.method !== 'GET' && req.method !== 'HEAD') || requestPath === '/api/chatgpt-web/connect' || requestPath === '/api/chatgpt-web/disconnect';
    if (mutation && !this.hasCapability(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Capability authorization required' }));
      return;
    }
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (
          (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
          (!isLoopbackHostname(parsed.hostname) && !this.isAllowedControlPlaneOrigin(parsed))
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Origin not allowed: loopback only' }));
          return;
        }
      } catch {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid origin header' }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }

    // 2. Static Dashboard HTML
    if (pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `unified_mpc_capability=${encodeURIComponent(this.capabilityToken.toString('utf8'))}; HttpOnly; SameSite=Strict; Path=/`,
      });
      res.end(renderDashboardHtml());
      return;
    }

    // 3. API Routes
    if (pathname === '/_unified-mpc/ready' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ready', service: 'web', port: this.boundPort }));
      return;
    }

    if (pathname === '/_unified-mpc/gateway-supervision' && req.method === 'GET') {
      const desiredState = this.settingsRepository?.get(SETTING_KEYS.gatewayDesiredState);
      const gatewayState = this.gateway.status().state;
      const supervised = this.gatewayRestoreOwnsLifecycle && desiredState !== 'STOPPED';
      if (!supervised) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          status: desiredState === 'STOPPED' ? 'stopped' : 'idle',
          supervised: false,
          gatewayState,
          gatewayRestore: this.gatewayRestoreStatus,
        }));
        return;
      }

      if (this.gatewaySupervisionLastGatewayState !== gatewayState) {
        this.gatewaySupervisionLastGatewayState = gatewayState;
        this.gatewayRestoreLastProgressAt = Date.now();
      }
      const stalledForMs = Math.max(0, Date.now() - this.gatewayRestoreLastProgressAt);
      const connected = gatewayState === 'SESSION_CONNECTED' && this.gatewayRestoreStatus.state === 'connected';
      const stalled = !connected && stalledForMs >= this.gatewayRestoreStallMs;
      res.writeHead(stalled ? 503 : 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        status: connected ? 'connected' : stalled ? 'stalled' : 'recovering',
        supervised: true,
        gatewayState,
        gatewayRestore: this.gatewayRestoreStatus,
        stalledForMs,
        stallAfterMs: this.gatewayRestoreStallMs,
      }));
      return;
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      const gateway = this.gateway.status();
      const traceId = readRequestTraceId(req);
      let mcpIdentity: WebMcpRuntimeIdentity | null = null;
      let mcpIdentityError: string | undefined;
      try {
        mcpIdentity = await this.mcpIdentityProbe(gateway.localPort, traceId);
      } catch (error) {
        mcpIdentityError = error instanceof Error ? error.message : String(error);
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        status: 'healthy',
        gateway,
        gatewayRestore: this.gatewayRestoreStatus,
        mcpIdentity,
        ...(mcpIdentityError === undefined ? {} : { mcpIdentityError }),
      }));
      return;
    }

    if (pathname === '/api/rag-index-jobs' && req.method === 'GET') {
      // The web server and MCP runtime share the canonical data root. Read only
      // the existing owner-written job ledger; no provider call or reindexing.
      let available = false;
      let jobs: readonly WebRagIndexProgress[] = [];
      let legacyRowCount = 0;
      try {
        const ledger = path.join(this.dataDir, 'thai-rag', 'index-jobs.json');
        const metadata = await stat(ledger);
        if (metadata.isFile() && metadata.size <= 2 * 1024 * 1024) {
          const summary = summarizeRagIndexJobs(JSON.parse(await readFile(ledger, 'utf8')));
          jobs = summary.jobs;
          legacyRowCount = summary.legacyRowCount;
          available = true;
        }
      } catch {
        // Missing/unavailable ledger must not make dashboard status unhealthy.
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ available, jobs, legacyRowCount }));
      return;
    }

    if (pathname === '/api/canonical-status' && req.method === 'GET') {
      // The CLI owns the canonical stores; the control plane only projects the
      // read-only report it supplies. A missing or failed probe degrades the
      // card, never the dashboard.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const rawLimits = url.searchParams.getAll('limit');
      const rawLimit = rawLimits[0] ?? null;
      // Only one plain decimal in range is accepted; `0`, `+1`, `1.0`, `201`
      // and repeated parameters are rejected before the store is touched.
      if (rawLimits.length > 1
        || (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > CANONICAL_STATUS_MAX_LIMIT))) {
        sendJsonError(res, 400, `limit must be an integer from 1 to ${CANONICAL_STATUS_MAX_LIMIT}`);
        return;
      }
      if (this.canonicalStatusProbe === undefined) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'canonical-store',
          error: 'Canonical store status unavailable',
        }));
        return;
      }
      try {
        const status = await this.canonicalStatusProbe(rawLimit === null ? {} : { limit: Number(rawLimit) });
        res.statusCode = 200;
        res.end(JSON.stringify({ available: true, scope: 'canonical-store', status }));
      } catch {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'canonical-store',
          error: 'Canonical store status unavailable',
        }));
      }
      return;
    }

    if (pathname === '/api/structural-status' && req.method === 'GET') {
      // Same contract as `/api/canonical-status`: the owner supplies a read-only
      // projection, and a missing or failed probe degrades this card only.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const rawLimits = url.searchParams.getAll('limit');
      const rawLimit = rawLimits[0] ?? null;
      // Only one plain decimal in range is accepted; `0`, `+1`, `1.0`, `201`,
      // and repeated parameters are rejected before the store is touched.
      if (rawLimits.length > 1
        || (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > STRUCTURAL_STATUS_MAX_LIMIT))) {
        sendJsonError(res, 400, `limit must be an integer from 1 to ${STRUCTURAL_STATUS_MAX_LIMIT}`);
        return;
      }
      if (this.structuralStatusProbe === undefined) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'structural-generations',
          error: 'Structural generation status unavailable',
        }));
        return;
      }
      try {
        const status = await this.structuralStatusProbe(rawLimit === null ? {} : { limit: Number(rawLimit) });
        res.statusCode = 200;
        res.end(JSON.stringify({ available: true, scope: 'structural-generations', status }));
      } catch {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'structural-generations',
          error: 'Structural generation status unavailable',
        }));
      }
      return;
    }

    if (pathname === '/api/canonical-lifecycle' && req.method === 'GET') {
      // Same contract as `/api/canonical-status`: the CLI owns the store, and a
      // missing or failed probe degrades this card only. Nothing from the thrown
      // error is copied out, because it can name a local path.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const rawLimits = url.searchParams.getAll('limit');
      const rawLimit = rawLimits[0] ?? null;
      // Only one plain decimal in range is accepted; `0`, `+1`, `1.0`, `201`
      // and repeated parameters are rejected before the store is touched.
      if (rawLimits.length > 1
        || (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > CANONICAL_LIFECYCLE_MAX_LIMIT))) {
        sendJsonError(res, 400, `limit must be an integer from 1 to ${CANONICAL_LIFECYCLE_MAX_LIMIT}`);
        return;
      }
      if (this.canonicalLifecycleProbe === undefined) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'canonical-store',
          error: 'Canonical store lifecycle detail unavailable',
        }));
        return;
      }
      try {
        const snapshot = await this.canonicalLifecycleProbe(rawLimit === null ? {} : { limit: Number(rawLimit) });
        res.statusCode = 200;
        res.end(JSON.stringify({
          available: true,
          scope: 'canonical-store',
          revisions: snapshot.revisions,
          gc: snapshot.gc,
        }));
      } catch {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'canonical-store',
          error: 'Canonical store lifecycle detail unavailable',
        }));
      }
      return;
    }

    if (pathname === '/api/storage-diagnostics' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      if (this.storageDiagnosticsProbe === undefined) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'control-plane-storage',
          error: 'Storage diagnostics unavailable',
        }));
        return;
      }
      try {
        const diagnostics = await this.storageDiagnosticsProbe(readRequestTraceId(req));
        res.statusCode = 200;
        res.end(JSON.stringify({
          available: true,
          scope: 'control-plane-storage',
          diagnostics,
        }));
      } catch {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'control-plane-storage',
          error: 'Storage diagnostics unavailable',
        }));
      }
      return;
    }

    if (pathname === '/api/runtime-diagnostics' && req.method === 'GET') {
      const gateway = this.gateway.status();
      const diagnostics = await this.mcpRuntimeDiagnosticsProbe(gateway.localPort, readRequestTraceId(req));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      if (diagnostics === null) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'control-plane-process',
          error: 'MCP runtime diagnostics unavailable',
        }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({
        available: true,
        scope: 'control-plane-process',
        diagnostics,
      }));
      return;
    }

    if (pathname === '/api/approvals' && req.method === 'GET') {
      // Read-only projection of the #19 approval record: the pending inbox and the
      // bounded decided history for one workspace. The CLI owns the store and
      // supplies the probe; this endpoint decides, revives, spends and executes
      // nothing, and exposes no frozen action, fingerprint, scope or credential.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const rawWorkspaceIds = url.searchParams.getAll('workspaceId');
      const workspaceId = rawWorkspaceIds[0] ?? null;
      if (rawWorkspaceIds.length > 1
        || workspaceId === null
        || workspaceId.length === 0
        || workspaceId.length > 128) {
        sendJsonError(res, 400, 'workspaceId must be supplied exactly once');
        return;
      }
      const rawLimits = url.searchParams.getAll('limit');
      const rawLimit = rawLimits[0] ?? null;
      if (rawLimits.length > 1
        || (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > MAX_APPROVAL_HISTORY_ENTRIES))) {
        sendJsonError(res, 400, `limit must be an integer from 1 to ${MAX_APPROVAL_HISTORY_ENTRIES}`);
        return;
      }
      if (this.approvalInboxProbe === undefined) {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'approval-inbox',
          error: 'Approval inbox unavailable',
        }));
        return;
      }
      // Same registration gate as the sibling workspace-scoped reads: an unknown
      // workspace id must not read another project's approval ids or effect
      // summaries, and a removed project must not keep an inbox on the wire.
      if (!(await this.isRegisteredWorkspace(workspaceId))) {
        sendJsonError(res, 404, 'Workspace is not a registered project');
        return;
      }
      try {
        const inbox = await this.approvalInboxProbe({
          workspaceId,
          ...(rawLimit === null ? {} : { limit: Number(rawLimit) }),
          now: Date.now(),
        });
        res.statusCode = 200;
        res.end(JSON.stringify({ available: true, scope: 'approval-inbox', workspaceId, inbox }));
      } catch {
        res.statusCode = 503;
        res.end(JSON.stringify({
          available: false,
          scope: 'approval-inbox',
          error: 'Approval inbox unavailable',
        }));
      }
      return;
    }

    if (pathname === '/api/workspaces' && req.method === 'GET') {
      const registeredWorkspaces = await this.workspaceControl?.list() ?? [];
      const selection = this.workspaceControl === undefined ? null : await this.workspaceControl.selection();
      const workspaces = await Promise.all(registeredWorkspaces.map(async (workspace) => ({
        ...workspace,
        openGoalCount: this.goalControl === undefined ? 0 : await this.goalControl.countOpen(workspace.id),
        preferredGoalId: this.goalControl === undefined ? null : await this.goalControl.preferred(workspace.id),
      })));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ workspaces, selection }));
      return;
    }

    if (pathname === '/api/workspaces/cleanup-evaluations' && req.method === 'GET') {
      if (this.workspaceControl?.cleanupEvaluations === undefined) {
        sendJsonError(res, 503, 'Workspace cleanup evaluation service is unavailable');
        return;
      }
      const evaluations = await this.workspaceControl.cleanupEvaluations();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ evaluations }));
      return;
    }

    const workspaceGoalsRoute = pathname.match(/^\/api\/workspaces\/([^/]+)\/goals$/);
    if (workspaceGoalsRoute !== null && req.method === 'GET') {
      const workspaceId = decodeURIComponent(workspaceGoalsRoute[1]!);
      const registered = await this.workspaceControl?.list() ?? [];
      if (!registered.some((workspace) => workspace.id === workspaceId)) {
        sendJsonError(res, 404, 'Workspace is not a registered project');
        return;
      }
      const goals = this.goalControl === undefined ? [] : await this.goalControl.listOpen(workspaceId);
      const preferredGoalId = this.goalControl === undefined ? null : await this.goalControl.preferred(workspaceId);
      // The gate posture travels with the goals because that is what an operator
      // reads when asking why this workspace's work is not moving; a separate
      // endpoint would be a second fetch for the same question.
      const workflowGate = await this.readWorkflowGateProjection(workspaceId);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        goals,
        preferredGoalId,
        ...(workflowGate === undefined ? {} : { workflowGate }),
      }));
      return;
    }

    if (pathname === '/api/goal-runtime/events' && req.method === 'GET') {
      if (this.goalRuntimeRead?.replayGoalRuntimeEvents === undefined) {
        sendJsonError(res, 503, 'Multiplexed Goal runtime event service is unavailable');
        return;
      }
      const cursor = parseGoalRuntimeEventCursor(req.headers['last-event-id']);
      if (!cursor.ok) {
        sendJsonError(res, 400, cursor.error);
        return;
      }
      const registered = await this.workspaceControl?.list() ?? [];
      await this.openMultiplexedGoalRuntimeEventStream(
        res,
        registered.map((workspace) => workspace.id),
        cursor.value,
      );
      return;
    }

    const workspaceGoalRuntimeEventsRoute = pathname.match(/^\/api\/workspaces\/([^/]+)\/goal-runtime\/events$/);
    if (workspaceGoalRuntimeEventsRoute !== null && req.method === 'GET') {
      if (this.goalRuntimeRead === undefined) {
        sendJsonError(res, 503, 'Goal runtime projection service is unavailable');
        return;
      }
      const workspaceId = decodeURIComponent(workspaceGoalRuntimeEventsRoute[1]!);
      if (!(await this.isRegisteredWorkspace(workspaceId))) {
        sendJsonError(res, 404, 'Workspace is not a registered project');
        return;
      }
      const cursor = parseGoalRuntimeEventCursor(req.headers['last-event-id']);
      if (!cursor.ok) {
        sendJsonError(res, 400, cursor.error);
        return;
      }
      await this.openGoalRuntimeEventStream(res, workspaceId, cursor.value);
      return;
    }

    const workspaceGoalRuntimeRoute = pathname.match(/^\/api\/workspaces\/([^/]+)\/goal-runtime$/);
    if (workspaceGoalRuntimeRoute !== null && req.method === 'GET') {
      if (this.goalRuntimeRead === undefined) {
        sendJsonError(res, 503, 'Goal runtime projection service is unavailable');
        return;
      }
      const workspaceId = decodeURIComponent(workspaceGoalRuntimeRoute[1]!);
      if (!(await this.isRegisteredWorkspace(workspaceId))) {
        sendJsonError(res, 404, 'Workspace is not a registered project');
        return;
      }
      const [snapshots, bounds, admission] = await Promise.all([
        this.goalRuntimeRead.listWorkspaceGoalRuntimeSnapshots({
          workspaceId,
          limit: GOAL_RUNTIME_SNAPSHOT_LIMIT,
        }),
        this.goalRuntimeRead.replayWorkspaceGoalRuntimeEvents({
          workspaceId,
          limit: 1,
        }),
        this.goalRuntimeRead.readWorkspaceAdmissionProjection?.(workspaceId) ?? Promise.resolve(undefined),
      ]);
      const cursor = goalRuntimeSnapshotCursor(snapshots, bounds);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        workspaceId,
        snapshots,
        ...(admission === undefined ? {} : { admission }),
        cursor,
        latestSequence: bounds.latestSequence ?? null,
        oldestAvailableSequence: bounds.oldestAvailableSequence ?? null,
      }));
      return;
    }

    const workspaceGoalContinueRoute = pathname.match(/^\/api\/workspaces\/([^/]+)\/goals\/([^/]+)\/continue$/);
    if (workspaceGoalContinueRoute !== null && req.method === 'PUT') {
      if (this.workspaceControl === undefined || this.goalControl === undefined) {
        sendJsonError(res, 503, 'Workspace goal service is unavailable');
        return;
      }
      const workspaceId = decodeURIComponent(workspaceGoalContinueRoute[1]!);
      const goalId = decodeURIComponent(workspaceGoalContinueRoute[2]!);
      try {
        const registered = await this.workspaceControl.list();
        if (!registered.some((workspace) => workspace.id === workspaceId)) throw new Error('Workspace is not a registered project');
        const goal = await this.goalControl.continue(workspaceId, goalId);
        const selection = await this.workspaceControl.selection();
        this.recordLog('SUCCESS', `Preferred workspace goal selected: ${workspaceId} ${goal.goalKey}`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ goal, preferredGoalId: goal.goalId, selection }));
      } catch (error) {
        sendJsonError(res, 400, error instanceof Error ? error.message : 'Goal continuation selection failed');
      }
      return;
    }

    const workspaceRemovalRoute = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
    if (workspaceRemovalRoute !== null && req.method === 'DELETE') {
      if (this.workspaceControl === undefined) {
        sendJsonError(res, 503, 'Workspace selection service is unavailable');
        return;
      }
      const workspaceId = decodeURIComponent(workspaceRemovalRoute[1]!);
      try {
        const selection = await this.workspaceControl.remove(workspaceId);
        this.recordLog('SUCCESS', `Workspace registration removed: ${workspaceId}`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ selection }));
      } catch (error) {
        sendJsonError(res, 400, error instanceof Error ? error.message : 'Workspace removal failed');
      }
      return;
    }

    const workspaceRoute = pathname.match(/^\/api\/workspaces\/([^/]+)\/(active|primary)$/);
    if (workspaceRoute !== null) {
      if (this.workspaceControl === undefined) {
        sendJsonError(res, 503, 'Workspace selection service is unavailable');
        return;
      }
      const workspaceId = decodeURIComponent(workspaceRoute[1]!);
      const action = workspaceRoute[2]!;
      try {
        let selection: WebWorkspaceSelectionSnapshot;
        if (action === 'active' && req.method === 'PUT') {
          selection = await this.workspaceControl.activate(workspaceId);
        } else if (action === 'active' && req.method === 'DELETE') {
          selection = await this.workspaceControl.deactivate(workspaceId);
        } else if (action === 'primary' && req.method === 'PUT') {
          selection = await this.workspaceControl.setPrimary(workspaceId);
        } else {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: action === 'active' ? 'PUT, DELETE' : 'PUT' });
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }
        this.recordLog('SUCCESS', `Workspace selection updated: ${workspaceId} ${action}`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ selection }));
      } catch (error) {
        sendJsonError(res, 400, error instanceof Error ? error.message : 'Workspace selection failed');
      }
      return;
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logs: this.telemetryLogs }));
      return;
    }

    if (pathname === '/api/policies' && req.method === 'GET') {
      const snapshot = await this.policySnapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(snapshot));
      return;
    }

    if (pathname === '/api/policies' && req.method === 'POST') {
      if (this.settingsRepository === undefined) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Persistent settings are unavailable' }));
        return;
      }
      const body = await parseRequestBody(req, res);
      if (body === undefined) return;
      const policies = parsePolicyEntries(body);
      if (!policies.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: policies.error }));
        return;
      }
      this.persistPolicies(policies.value);
      const snapshot = await this.policySnapshot();
      this.recordLog('SUCCESS', `Saved ${policies.value.length} runtime policies in user-selected priority order`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(snapshot));
      return;
    }

    if (pathname === '/api/extensions/canonical' && req.method === 'GET') {
      const diagnostics = await this.canonicalExtensionDiagnostics();
      res.writeHead(diagnostics.ok ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(diagnostics.ok ? diagnostics.value : diagnostics));
      return;
    }

    if (pathname === '/api/servers' && req.method === 'GET') {
      const servers = await this.listRegisteredServers();
      if (!servers.ok) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(servers));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ servers: servers.value }));
      return;
    }

    if (pathname === '/api/skills' && req.method === 'GET') {
      const catalog = await this.currentSkillCatalog();
      if (!catalog.ok) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(catalog));
        return;
      }
      const result = await catalog.value.list({});
      res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.ok ? result.value : result));
      return;
    }

    if (pathname === '/api/policies/sync' && req.method === 'POST') {
      const body = await parseRequestBody(req, res);
      if (body === undefined) return;
      const parsedBody = body as { targets?: readonly SyncTarget[] } | null;
      const targets = Array.isArray(parsedBody?.targets) ? parsedBody.targets : ['all'];
      const settings = this.extensionsSettings();
      const workspaceRoot = this.workspaceRoots.values().next().value as string | undefined;
      const syncService = this.settingsRepository === undefined
        ? this.ideSync
        : new IdeSyncService({
            settings,
            policies: configuredPolicies(settings),
            ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          });
      const result = await syncService.sync(targets);
      this.recordLog(result.ok ? 'SUCCESS' : 'ERROR', `Policy sync for targets [${targets.join(', ')}]: ${result.ok ? 'OK' : 'FAILED'}`);
      // A rejected target set is a caller mistake, not a server fault: report it as
      // 422/400 so clients can tell their own bad input from a real sync failure.
      res.writeHead(httpStatusForResult(result), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    // ChatGPT Gateway Routes
    if (pathname === '/api/chatgpt-gateway/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.gateway.status()));
      return;
    }

    if (pathname === '/api/chatgpt-gateway/start' && req.method === 'POST') {
      this.cancelPersistedGatewayRestore();
      const result = await this.gateway.start(readRequestTraceId(req));
      if (result.ok) this.settingsRepository?.set(SETTING_KEYS.gatewayDesiredState, 'RUNNING');
      this.recordLog(result.ok ? 'SUCCESS' : 'ERROR', `ChatGPT Gateway start: ${result.ok ? 'OK' : 'FAILED'}`);
      res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === '/api/chatgpt-gateway/stop' && req.method === 'POST') {
      this.cancelPersistedGatewayRestore('stopped');
      const result = await this.gateway.stop();
      this.settingsRepository?.set(SETTING_KEYS.gatewayDesiredState, 'STOPPED');
      this.recordLog('INFO', 'ChatGPT Gateway stopped');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      if (this.settingsRepository === undefined) {
        sendJsonError(res, 503, 'Settings persistence is unavailable');
        return;
      }
      const [settings, persistence] = await Promise.all([
        this.publicSettings(),
        this.gatewayPersistenceState(readRequestTraceId(req)),
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ settings, persistence }));
      return;
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      await this.updateSettings(req, res);
      return;
    }

    if (pathname === '/api/cloudflare/reconcile' && req.method === 'POST') {
      await this.reconcileCloudflare(req, res);
      return;
    }

    if (pathname === '/api/cloudflare/status' && req.method === 'GET') {
      if (this.settingsRepository === undefined) {
        sendJsonError(res, 503, 'Settings persistence is unavailable');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ settings: await this.publicSettings(), gateway: this.gateway.status() }));
      return;
    }

    // HARD GATING INVARIANT on /api/chatgpt-web/connect
    if (pathname === '/api/chatgpt-web/connect' && req.method === 'POST') {
      if (!this.gateway.canConnectSession()) {
        const current = this.gateway.status();
        this.recordLog('WARN', `Connect blocked by hard gate: state is ${current.state}`);
        res.writeHead(412, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: 'Bridge must be in BRIDGE_HEALTHY state before connecting ChatGPT Web',
          state: current.state,
        }));
        return;
      }

      this.cancelPersistedGatewayRestore();
      const sessionResult = await this.gateway.connectSession();
      if (!sessionResult.ok) {
        this.recordLog('ERROR', `Connect session failed: ${sessionResult.error.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sessionResult.error));
        return;
      }

      this.recordLog('SUCCESS', 'Connected ChatGPT Web session');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sessionResult.value));
      return;
    }

    if (pathname === '/api/chatgpt-web/disconnect' && req.method === 'POST') {
      this.cancelPersistedGatewayRestore();
      const result = await this.gateway.disconnectSession();
      this.recordLog('INFO', 'Disconnected ChatGPT Web session');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    // Pruning Routes
    if (pathname === '/api/skills/prune' && req.method === 'POST') {
      const body = await parseRequestBody(req, res);
      if (body === undefined) return;
      if (!isObject(body) || typeof body.name !== 'string') {
        sendJsonError(res, 400, 'Bad Request: skill prune fields are invalid');
        return;
      }
      const authorization = await this.authorizeWorkspaceMutation(body);
      if (!authorization.ok) {
        sendJsonError(res, authorization.status, authorization.message);
        return;
      }
      const result = await this.currentPruner().pruneSkill({
        name: body.name,
        targets: ['unified-mpc'],
        ...(authorization.scope === 'workspace' ? { scope: 'workspace', workspaceRoot: authorization.workspaceRoot } : {}),
      });
      this.recordLog(result.ok ? 'SUCCESS' : 'ERROR', `Prune skill '${body.name}': ${result.ok ? 'OK' : 'FAILED'}`);
      res.writeHead(result.ok ? 200 : httpStatusForResult(result), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === '/api/servers/prune' && req.method === 'POST') {
      const body = await parseRequestBody(req, res);
      if (body === undefined) return;
      if (!isObject(body) || typeof body.serverId !== 'string') {
        sendJsonError(res, 403, 'Server ownership proof required');
        return;
      }
      const registered = this.serverRegistry.get(body.serverId);
      if (registered === undefined) {
        sendJsonError(res, 403, 'Unknown or expired server ID');
        return;
      }
      if (body.purgeDataDirs !== undefined) {
        sendJsonError(res, 403, 'Caller-supplied purgeDataDirs are not allowed');
        return;
      }
      const authorization = await this.authorizeWorkspaceMutation(body);
      if (!authorization.ok) {
        sendJsonError(res, authorization.status, authorization.message);
        return;
      }
      const input: PruneServerInput = {
        name: registered.name,
        targets: ['unified-mpc'],
        ...(authorization.scope === 'workspace' ? { scope: 'workspace', workspaceRoot: authorization.workspaceRoot } : {}),
      };
      const result = await this.currentPruner().pruneServer(input);
      this.recordLog(result.ok ? 'SUCCESS' : 'ERROR', `Prune server '${registered.name}': ${result.ok ? 'OK' : 'FAILED'}`);
      res.writeHead(result.ok ? 200 : httpStatusForResult(result), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    // Fallback 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  }

  private controlPlaneAllowedHostnames(): readonly string[] {
    return splitList(this.settingsRepository?.get(SETTING_KEYS.allowedHostnames) ?? null)
      .map(normalizeAllowlistHostname)
      .filter((entry) => entry.length > 0);
  }

  private isAllowedControlPlaneHost(host: string | string[] | undefined): boolean {
    const hostname = parseHostname(host);
    return hostname !== null && this.controlPlaneAllowedHostnames().includes(hostname);
  }

  private isAllowedControlPlaneOrigin(origin: URL): boolean {
    const hostname = origin.hostname.toLowerCase();
    if (this.controlPlaneAllowedHostnames().includes(hostname)) return true;
    const candidate = `${origin.protocol}//${origin.host}`.toLowerCase().replace(/\/$/u, '');
    return splitList(this.settingsRepository?.get(SETTING_KEYS.allowedOrigins) ?? null)
      .map((entry) => entry.toLowerCase().replace(/\/$/u, ''))
      .includes(candidate);
  }

  private hasCapability(req: IncomingMessage): boolean {
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)unified_mpc_capability=([^;]+)/)?.[1];
    const presented = req.headers['x-unified-mpc-capability'] ?? cookie;
    if (typeof presented !== 'string') return false;
    let decoded: string;
    try { decoded = decodeURIComponent(presented); } catch { return false; }
    const candidate = Buffer.from(decoded, 'utf8');
    return candidate.length === this.capabilityToken.length && timingSafeEqual(candidate, this.capabilityToken);
  }

  private async publicSettings(): Promise<Record<string, unknown>> {
    const settings = this.settingsRepository!;
    return {
      tunnelName: settings.get(SETTING_KEYS.tunnelName),
      publicUrl: settings.get(SETTING_KEYS.publicUrl),
      allowedHostnames: splitList(settings.get(SETTING_KEYS.allowedHostnames)),
      allowedOrigins: splitList(settings.get(SETTING_KEYS.allowedOrigins)),
      tunnelTokenConfigured: settings.get(SETTING_KEYS.tokenConfigured) === 'true',
      accountId: settings.get(SETTING_KEYS.accountId),
      zoneName: settings.get(SETTING_KEYS.zoneName),
      originUrl: settings.get(SETTING_KEYS.originUrl),
      remoteTunnelId: settings.get(SETTING_KEYS.remoteTunnelId),
      cloudflareApiTokenConfigured: settings.get(SETTING_KEYS.apiTokenConfigured) === 'true',
    };
  }

  private async gatewayPersistenceState(traceId?: string): Promise<GatewayPersistenceStatus> {
    const settings = this.settingsRepository!;
    const requiredNonSecretValues = [
      settings.get(SETTING_KEYS.accountId),
      settings.get(SETTING_KEYS.zoneName),
      settings.get(SETTING_KEYS.tunnelName),
      settings.get(SETTING_KEYS.publicUrl),
      settings.get(SETTING_KEYS.originUrl),
      settings.get(SETTING_KEYS.allowedHostnames),
      settings.get(SETTING_KEYS.allowedOrigins),
    ];
    const hasValue = (value: string | null): boolean => value !== null && value.trim().length > 0;
    const nonSecretConfigured = requiredNonSecretValues.every(hasValue);
    const anyNonSecretConfigured = requiredNonSecretValues.some(hasValue);
    const tunnelConfigured = settings.get(SETTING_KEYS.tokenConfigured) === 'true';
    const apiConfigured = settings.get(SETTING_KEYS.apiTokenConfigured) === 'true';

    let tunnelPresent: boolean | null = false;
    let apiPresent: boolean | null = false;
    let loadFailed = false;

    if (this.secretStore === undefined) {
      if (anyNonSecretConfigured || tunnelConfigured || apiConfigured) {
        tunnelPresent = null;
        apiPresent = null;
        loadFailed = true;
      }
    } else {
      try {
        tunnelPresent = await this.secretStore.get('cloudflare_tunnel_token', traceId) !== null;
      } catch {
        tunnelPresent = null;
        loadFailed = true;
      }
      try {
        apiPresent = await this.secretStore.get('cloudflare_api_token', traceId) !== null;
      } catch {
        apiPresent = null;
        loadFailed = true;
      }
    }

    let state: GatewayPersistenceLoadState;
    if (loadFailed) {
      state = 'load_failed';
    } else if (
      !anyNonSecretConfigured
      && !tunnelConfigured
      && !apiConfigured
      && tunnelPresent === false
      && apiPresent === false
    ) {
      state = 'never_configured';
    } else if (
      nonSecretConfigured
      && tunnelConfigured
      && apiConfigured
      && tunnelPresent === true
      && apiPresent === true
    ) {
      state = 'loaded';
    } else {
      state = 'partial';
    }

    return {
      state,
      nonSecretConfigured,
      tunnelToken: { configured: tunnelConfigured, present: tunnelPresent },
      apiToken: { configured: apiConfigured, present: apiPresent },
    };
  }

  private async reconcileCloudflare(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.settingsRepository === undefined || this.secretStore === undefined) {
      sendJsonError(res, 503, 'Settings persistence and secure secret storage are required');
      return;
    }
    const body = await parseRequestBody(req, res);
    if (body === undefined || !isObject(body)) return;
    const traceId = readRequestTraceId(req);
    const previousConfiguration = this.gateway.configuration();
    const previousGatewayState = this.gateway.status().state;
    // Failure rollback covers runtime/credential identity only; user-entered desired
    // values persist so the settings form stays prefilled across failed attempts.
    const previousSettings = new Map<string, string | null>([
      [SETTING_KEYS.remoteTunnelId, this.settingsRepository.get(SETTING_KEYS.remoteTunnelId)],
      [SETTING_KEYS.apiTokenConfigured, this.settingsRepository.get(SETTING_KEYS.apiTokenConfigured)],
      [SETTING_KEYS.tokenConfigured, this.settingsRepository.get(SETTING_KEYS.tokenConfigured)],
      [SETTING_KEYS.gatewayDesiredState, this.settingsRepository.get(SETTING_KEYS.gatewayDesiredState)],
    ]);
    let previousApiToken: string | null = null;
    let previousTunnelToken: string | null = null;
    let secretSnapshotReady = false;
    let runtimeChanged = false;
    try {
      previousApiToken = await this.secretStore.get('cloudflare_api_token', traceId);
      previousTunnelToken = await this.secretStore.get('cloudflare_tunnel_token', traceId);
      secretSnapshotReady = true;
      const providedApiToken = readOptionalString(body.apiToken, 'apiToken');
      const apiToken = providedApiToken !== undefined && providedApiToken.length > 0 ? providedApiToken : await this.secretStore.get('cloudflare_api_token', traceId);
      const setup: CloudflareTunnelSetup = {
        accountId: readRequiredString(body.accountId, 'accountId'),
        zoneName: readRequiredString(body.zoneName, 'zoneName'),
        tunnelName: readRequiredString(body.tunnelName, 'tunnelName'),
        publicUrl: readRequiredString(body.publicUrl, 'publicUrl'),
        originUrl: readRequiredString(body.originUrl, 'originUrl'),
      };
      const allowlists = {
        hostnames: serializeList(body.allowedHostnames, 'allowedHostnames'),
        origins: serializeList(body.allowedOrigins, 'allowedOrigins'),
      };
      if (apiToken === undefined || apiToken === null || apiToken.length === 0) throw new Error('Cloudflare API token is required — enter a new token or keep the previously saved one');

      // Persist the user-entered desired configuration before contacting Cloudflare so a
      // failed attempt never forces re-typing the whole form. Secrets and runtime
      // identity are still rolled back on failure.
      this.settingsRepository.set(SETTING_KEYS.accountId, setup.accountId.trim());
      this.settingsRepository.set(SETTING_KEYS.zoneName, setup.zoneName.trim());
      this.settingsRepository.set(SETTING_KEYS.tunnelName, setup.tunnelName.trim());
      this.settingsRepository.set(SETTING_KEYS.publicUrl, setup.publicUrl.trim());
      this.settingsRepository.set(SETTING_KEYS.originUrl, setup.originUrl.trim());
      this.settingsRepository.set(SETTING_KEYS.allowedHostnames, allowlists.hostnames);
      this.settingsRepository.set(SETTING_KEYS.allowedOrigins, allowlists.origins);

      const result = await this.cloudflareReconciler.reconcile(apiToken, setup, traceId);
      this.cancelPersistedGatewayRestore();
      const applied = await this.gateway.applyConfiguration({ publicUrl: setup.publicUrl, tunnelToken: result.tunnelToken }, traceId);
      if (!applied.ok) throw new Error(applied.error.message);
      runtimeChanged = true;
      this.settingsRepository.set(SETTING_KEYS.accountId, setup.accountId.trim());
      this.settingsRepository.set(SETTING_KEYS.zoneName, setup.zoneName.trim());
      this.settingsRepository.set(SETTING_KEYS.tunnelName, setup.tunnelName.trim());
      this.settingsRepository.set(SETTING_KEYS.publicUrl, setup.publicUrl.trim());
      this.settingsRepository.set(SETTING_KEYS.originUrl, setup.originUrl.trim());
      this.settingsRepository.set(SETTING_KEYS.allowedHostnames, allowlists.hostnames);
      this.settingsRepository.set(SETTING_KEYS.allowedOrigins, allowlists.origins);
      this.settingsRepository.set(SETTING_KEYS.remoteTunnelId, result.tunnelId);
      if (providedApiToken !== undefined && providedApiToken.length > 0) await this.secretStore.set('cloudflare_api_token', apiToken, traceId);
      await this.secretStore.set('cloudflare_tunnel_token', result.tunnelToken, traceId);
      this.settingsRepository.set(SETTING_KEYS.apiTokenConfigured, 'true');
      this.settingsRepository.set(SETTING_KEYS.tokenConfigured, 'true');

      // Persist allowlists before probe; MCP reads them dynamically during gateway.start().
      const started = await this.gateway.start(traceId);
      if (!started.ok) throw new Error(started.error.message);
      this.settingsRepository.set(SETTING_KEYS.gatewayDesiredState, 'RUNNING');

      this.recordLog('SUCCESS', 'Cloudflare tunnel reconciled and gateway healthy');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, settings: await this.publicSettings(), gateway: this.gateway.status() }));
    } catch (error) {
      if (runtimeChanged) {
        await this.gateway.stop().catch(() => undefined);
        await this.gateway.applyConfiguration(previousConfiguration, traceId).catch(() => undefined);
        if ((previousGatewayState === 'BRIDGE_HEALTHY' || previousGatewayState === 'SESSION_CONNECTED') && previousConfiguration.publicUrl !== undefined && (previousConfiguration.tunnelName !== undefined || previousConfiguration.tunnelToken !== undefined)) {
          await this.gateway.start(traceId).catch(() => undefined);
        }
      }
      for (const [key, value] of previousSettings) writeOptional(this.settingsRepository, key, value ?? undefined);
      if (secretSnapshotReady) {
        await restoreSecret(this.secretStore, 'cloudflare_api_token', previousApiToken, traceId);
        await restoreSecret(this.secretStore, 'cloudflare_tunnel_token', previousTunnelToken, traceId);
      }
      this.recordLog('ERROR', 'Cloudflare tunnel reconcile failed');
      sendJsonError(res, 400, error instanceof Error ? error.message : 'Cloudflare tunnel reconcile failed');
    }
  }

  private async updateSettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.settingsRepository === undefined) {
      sendJsonError(res, 503, 'Settings persistence is unavailable');
      return;
    }
    const body = await parseRequestBody(req, res);
    if (body === undefined || !isObject(body)) return;
    const traceId = readRequestTraceId(req);
    const current = await this.readGatewayConfiguration(traceId);
    const currentSettings = await this.publicSettings();
    const previousStored = new Map<string, string | null>([
      [SETTING_KEYS.tunnelName, this.settingsRepository.get(SETTING_KEYS.tunnelName)],
      [SETTING_KEYS.publicUrl, this.settingsRepository.get(SETTING_KEYS.publicUrl)],
      [SETTING_KEYS.allowedHostnames, this.settingsRepository.get(SETTING_KEYS.allowedHostnames)],
      [SETTING_KEYS.allowedOrigins, this.settingsRepository.get(SETTING_KEYS.allowedOrigins)],
      [SETTING_KEYS.tokenConfigured, this.settingsRepository.get(SETTING_KEYS.tokenConfigured)],
    ]);
    let next: { readonly tunnelName?: string; readonly publicUrl?: string; readonly tunnelToken?: string };
    try {
      const tunnelName = readOptionalString(body.tunnelName, 'tunnelName');
      const publicUrl = readOptionalString(body.publicUrl, 'publicUrl');
      const tunnelToken = body.tunnelToken === undefined ? undefined : readOptionalString(body.tunnelToken, 'tunnelToken');
      next = {
        ...(tunnelName === undefined ? {} : { tunnelName }),
        ...(publicUrl === undefined ? {} : { publicUrl }),
        ...(tunnelToken === undefined ? {} : { tunnelToken }),
      };
    } catch (error) {
      sendJsonError(res, 400, error instanceof Error ? error.message : 'Settings are invalid');
      return;
    }
    const configuration: GatewayTunnelConfiguration = {
      ...(next.tunnelName === undefined ? (current.tunnelName === undefined ? {} : { tunnelName: current.tunnelName }) : next.tunnelName === '' ? {} : { tunnelName: next.tunnelName }),
      ...(next.publicUrl === undefined ? (current.publicUrl === undefined ? {} : { publicUrl: current.publicUrl }) : next.publicUrl === '' ? {} : { publicUrl: next.publicUrl }),
      ...(next.tunnelToken === undefined ? (current.tunnelToken === undefined ? {} : { tunnelToken: current.tunnelToken }) : next.tunnelToken === '' ? {} : { tunnelToken: next.tunnelToken }),
    };
    if (next.tunnelToken !== undefined && next.tunnelToken !== '' && this.secretStore === undefined) {
      sendJsonError(res, 503, 'Secure secret storage is unavailable');
      return;
    }
    let allowedHostnames: string | undefined;
    let allowedOrigins: string | undefined;
    try {
      if (body.allowedHostnames !== undefined) allowedHostnames = serializeList(body.allowedHostnames, 'allowedHostnames');
      if (body.allowedOrigins !== undefined) allowedOrigins = serializeList(body.allowedOrigins, 'allowedOrigins');
    } catch (error) {
      sendJsonError(res, 400, error instanceof Error ? error.message : 'Allowlist settings are invalid');
      return;
    }
    this.cancelPersistedGatewayRestore();
    const applied = await this.gateway.applyConfiguration(configuration, traceId);
    if (!applied.ok) {
      res.writeHead(applied.error.code === 'INVALID_INPUT' ? 400 : 409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(applied));
      return;
    }
    try {
      const settings = this.settingsRepository;
      writeOptional(settings, SETTING_KEYS.tunnelName, configuration.tunnelName);
      writeOptional(settings, SETTING_KEYS.publicUrl, configuration.publicUrl);
      if (allowedHostnames !== undefined) settings.set(SETTING_KEYS.allowedHostnames, allowedHostnames);
      if (allowedOrigins !== undefined) settings.set(SETTING_KEYS.allowedOrigins, allowedOrigins);
      if (next.tunnelToken !== undefined) {
        if (this.secretStore === undefined) throw new Error('Secure secret storage is unavailable');
        if (next.tunnelToken === '') await this.secretStore.delete('cloudflare_tunnel_token', traceId);
        else await this.secretStore.set('cloudflare_tunnel_token', next.tunnelToken, traceId);
        settings.set(SETTING_KEYS.tokenConfigured, next.tunnelToken === '' ? 'false' : 'true');
      }
    } catch (error) {
      await this.gateway.applyConfiguration(current, traceId);
      for (const [key, value] of previousStored) writeOptional(this.settingsRepository, key, value ?? undefined);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Settings persistence failed' }));
      return;
    }
    this.recordLog('SUCCESS', 'Runtime settings applied');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, settings: await this.publicSettings(), previous: currentSettings }));
  }

  private extensionsSettings(): ExtensionsSettings {
    if (this.settingsRepository === undefined) return DEFAULT_EXTENSIONS_SETTINGS;
    return parseExtensionsSettings(this.settingsRepository.get(SETTING_KEYS.extensions));
  }

  private async canonicalExtensionDiagnostics(): Promise<Result<CanonicalExtensionDiagnostics>> {
    const registry = await new CanonicalExtensionRegistry({ dataDir: this.dataDir }).load();
    if (!registry.ok) return err(registry.error);

    const [skillGeneration, mcpGeneration] = await Promise.all([
      new CanonicalSkillMigrationCutoverStateStore({ dataDir: this.dataDir }).resolveActiveGeneration(),
      new CanonicalMcpMigrationCutoverStateStore({ dataDir: this.dataDir }).resolveActiveGeneration(),
    ]);
    if (!skillGeneration.ok) return err(skillGeneration.error);
    if (!mcpGeneration.ok) return err(mcpGeneration.error);

    const skillActive = skillGeneration.value === undefined
      ? null
      : {
          activeGenerationId: skillGeneration.value.state.activeGenerationId,
          ...(skillGeneration.value.state.previousGenerationId === undefined
            ? {}
            : { previousGenerationId: skillGeneration.value.state.previousGenerationId }),
          generationPath: skillGeneration.value.generationPath,
          managedRoot: skillGeneration.value.managedRoot,
          stagedCount: skillGeneration.value.stagedSkills.length,
          skippedCount: skillGeneration.value.skipped.length,
        };
    const mcpActive = mcpGeneration.value === undefined
      ? null
      : {
          activeGenerationId: mcpGeneration.value.state.activeGenerationId,
          ...(mcpGeneration.value.state.previousGenerationId === undefined
            ? {}
            : { previousGenerationId: mcpGeneration.value.state.previousGenerationId }),
          stageSchemaVersion: mcpGeneration.value.stageSchemaVersion,
          generationPath: mcpGeneration.value.generationPath,
          registryPath: mcpGeneration.value.registryPath,
          stagedCount: mcpGeneration.value.stagedServers.length,
          skippedCount: mcpGeneration.value.skipped.length,
        };

    return ok({
      registryGeneration: registry.value.generation,
      skills: {
        entries: registry.value.entries.filter((entry) => entry.kind === 'skill'),
        activeGeneration: skillActive,
      },
      mcpServers: {
        entries: registry.value.entries.filter((entry) => entry.kind === 'mcp_server'),
        activeGeneration: mcpActive,
      },
    });
  }

  private async currentSkillCatalog(): Promise<Result<SkillCatalog>> {
    if (this.skillCatalogOverride !== undefined) return ok(this.skillCatalogOverride);

    const active = await new CanonicalSkillMigrationCutoverStateStore({ dataDir: this.dataDir })
      .resolveActiveGeneration();
    if (!active.ok) return err(active.error);

    return ok(new SkillCatalog({
      settings: this.extensionsSettings(),
      managedRoot: active.value?.managedRoot ?? path.join(this.dataDir, 'extensions', 'skills'),
      managedRootMode: 'exclusive',
    }));
  }

  private async currentServerCatalog(): Promise<Result<McpConfigLoader>> {
    if (this.serverCatalogOverride !== undefined) return ok(this.serverCatalogOverride);

    const active = await new CanonicalMcpMigrationCutoverStateStore({ dataDir: this.dataDir })
      .resolveActiveGeneration();
    if (!active.ok) return err(active.error);

    return ok(new McpConfigLoader({
      settings: this.extensionsSettings(),
      dataDir: this.dataDir,
      managedRegistryMode: 'exclusive',
      ...(active.value === undefined ? {} : {
        managedServers: active.value.stagedServers.map((server) => ({
          name: server.name,
          config: server.config,
        })),
      }),
    }));
  }

  private currentPruner(): PrunerService {
    return this.prunerOverride ?? new PrunerService({ dataDir: this.dataDir, settings: this.extensionsSettings() });
  }

  private async policySnapshot(): Promise<RuntimePolicySnapshot> {
    const settings = this.extensionsSettings();
    const [serverCatalog, catalog] = await Promise.all([
      this.currentServerCatalog(),
      this.currentSkillCatalog(),
    ]);
    const servers = serverCatalog.ok ? await serverCatalog.value.discover() : [];
    if (!catalog.ok) {
      return reconcileRuntimePolicies(settings, servers, []);
    }
    const skillsResult = await catalog.value.list({});
    return reconcileRuntimePolicies(settings, servers, skillsResult.ok ? skillsResult.value.skills : []);
  }

  private persistPolicies(policies: readonly PolicyEntry[]): void {
    if (this.settingsRepository === undefined) throw new Error('Persistent settings are unavailable');
    const current = this.extensionsSettings();
    const mandatoryMcpServers = [...new Set(policies
      .filter((policy) => policy.resourceType === 'server' && policy.mandatory)
      .map((policy) => policy.resourceId))];
    const updated: ExtensionsSettings = {
      ...current,
      policies,
      mandatoryMcpServers,
    };
    this.settingsRepository.set(SETTING_KEYS.extensions, JSON.stringify(updated));
  }

  private async readGatewayConfiguration(traceId?: string): Promise<GatewayTunnelConfiguration & { readonly tunnelToken?: string }> {
    const settings = this.settingsRepository!;
    const configured = settings.get(SETTING_KEYS.tokenConfigured) === 'true';
    const token = configured ? await this.secretStore?.get('cloudflare_tunnel_token', traceId) : null;
    return {
      ...(token ? {} : settings.get(SETTING_KEYS.tunnelName) ? { tunnelName: settings.get(SETTING_KEYS.tunnelName)! } : {}),
      ...(settings.get(SETTING_KEYS.publicUrl) ? { publicUrl: settings.get(SETTING_KEYS.publicUrl)! } : {}),
      ...(token ? { tunnelToken: token } : {}),
    };
  }

  private async isRegisteredWorkspace(workspaceId: string): Promise<boolean> {
    const registered = await this.workspaceControl?.list() ?? [];
    return registered.some((workspace) => workspace.id === workspaceId);
  }

  /**
   * A gate projection that cannot be produced is reported as absent, never as
   * "unblocked": the WebUI renders nothing rather than a verdict it does not have.
   */
  private async readWorkflowGateProjection(workspaceId: string): Promise<WebWorkflowGateProjection | undefined> {
    if (this.workflowGateProbe === undefined) return undefined;
    try {
      return await this.workflowGateProbe(workspaceId);
    } catch {
      return undefined;
    }
  }

  private async readMultiplexedGoalRuntimeSnapshots(
    workspaceIds: readonly string[],
  ): Promise<readonly MultiplexedWorkspaceRuntimeSnapshotRead[]> {
    const runtime = this.goalRuntimeRead;
    if (runtime === undefined) throw new Error('Goal runtime projection service is unavailable');
    if (workspaceIds.length === 0) return [];

    const results = new Array<MultiplexedWorkspaceRuntimeSnapshotRead>(workspaceIds.length);
    let nextIndex = 0;
    const workerCount = Math.min(GOAL_RUNTIME_SNAPSHOT_CONCURRENCY, workspaceIds.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= workspaceIds.length) return;
        const workspaceId = workspaceIds[index]!;
        try {
          const snapshots = await withGoalRuntimeReadTimeout(
            runtime.listWorkspaceGoalRuntimeSnapshots({
              workspaceId,
              limit: GOAL_RUNTIME_SNAPSHOT_LIMIT,
            }),
            this.goalRuntimeStreamReadTimeoutMs,
          );
          results[index] = { workspaceId, snapshots };
        } catch {
          results[index] = {
            workspaceId,
            error: 'Goal runtime snapshot timed out; preserving bounded realtime for other projects',
          };
        }
      }
    }));
    return results;
  }

  private multiplexedSnapshotCursor(
    workspaceIds: readonly string[],
    snapshotReads: readonly MultiplexedWorkspaceRuntimeSnapshotRead[],
    page: MultiplexedGoalRuntimeEventReplayPage,
  ): number {
    const snapshotsByWorkspace = new Map(snapshotReads.map((read) => [read.workspaceId, read]));
    const boundsByWorkspace = new Map(page.workspaceBounds.map((bound) => [bound.workspaceId, bound]));
    let cursor = page.latestSequence ?? 0;
    for (const workspaceId of workspaceIds) {
      const bounds = boundsByWorkspace.get(workspaceId);
      if (bounds?.latestSequence === undefined) continue;
      const read = snapshotsByWorkspace.get(workspaceId);
      const workspaceCursor = goalRuntimeSnapshotCursor(read?.snapshots ?? [], bounds);
      if (workspaceCursor < bounds.latestSequence) cursor = Math.min(cursor, workspaceCursor);
    }
    return cursor;
  }

  private async openMultiplexedGoalRuntimeEventStream(
    res: ServerResponse,
    workspaceIds: readonly string[],
    requestedCursor: number | undefined,
  ): Promise<void> {
    const runtime = this.goalRuntimeRead;
    const replay = runtime?.replayGoalRuntimeEvents;
    if (runtime === undefined || replay === undefined) {
      throw new Error('Multiplexed Goal runtime event service is unavailable');
    }

    let closed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let keepaliveTimer: NodeJS.Timeout | null = null;

    const dispose = (): void => {
      if (closed) return;
      closed = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
      this.goalRuntimeStreamClosers.delete(closeStream);
    };
    const closeStream = (): void => {
      dispose();
      if (!res.writableEnded) res.end();
    };
    this.goalRuntimeStreamClosers.add(closeStream);
    res.once('close', dispose);

    const replayPage = (afterSequence?: number): Promise<MultiplexedGoalRuntimeEventReplayPage> =>
      withGoalRuntimeReadTimeout(
        replay.call(runtime, {
          workspaceIds,
          ...(afterSequence === undefined ? {} : { afterSequence }),
          limit: GOAL_RUNTIME_REPLAY_LIMIT,
        }),
        this.goalRuntimeStreamReadTimeoutMs,
      );

    const initialPage = await replayPage(requestedCursor);
    if (closed || res.writableEnded || res.destroyed) return;

    const initialWindowMissed = requestedCursor !== undefined && (
      initialPage.replayWindowMissed
      || (initialPage.latestSequence !== undefined && requestedCursor > initialPage.latestSequence)
    );
    const needsSnapshot = requestedCursor === undefined
      || initialWindowMissed
      || initialPage.latestSequence === undefined;
    const initialSnapshotReads = needsSnapshot
      ? await this.readMultiplexedGoalRuntimeSnapshots(workspaceIds)
      : undefined;
    if (closed || res.writableEnded || res.destroyed) return;

    let cursor = initialSnapshotReads === undefined
      ? requestedCursor!
      : this.multiplexedSnapshotCursor(workspaceIds, initialSnapshotReads, initialPage);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (!res.write('retry: 1000\n\n')) await waitForGoalRuntimeSseDrain(res);

    if (initialSnapshotReads !== undefined) {
      for (const read of initialSnapshotReads) {
        if (read.snapshots !== undefined) {
          if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-snapshot', cursor, {
            workspaceId: read.workspaceId,
            snapshots: read.snapshots,
            cursor,
            replayWindowMissed: initialWindowMissed,
          })) {
            await waitForGoalRuntimeSseDrain(res);
          }
        } else {
          writeGoalRuntimeSseEvent(res, 'goal-runtime-stream-error', undefined, {
            workspaceId: read.workspaceId,
            error: read.error,
          });
        }
      }
    } else {
      for (const record of initialPage.events) {
        if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-event', record.sequence, record)) {
          await waitForGoalRuntimeSseDrain(res);
        }
        cursor = record.sequence;
      }
    }

    const schedule = (delayMs: number): void => {
      if (closed) return;
      pollTimer = setTimeout(() => { void pump(); }, delayMs);
      pollTimer.unref?.();
    };

    const refreshSnapshots = async (
      page: MultiplexedGoalRuntimeEventReplayPage,
      replayWindowMissed: boolean,
    ): Promise<void> => {
      const reads = await this.readMultiplexedGoalRuntimeSnapshots(workspaceIds);
      if (closed || res.writableEnded || res.destroyed) return;
      cursor = this.multiplexedSnapshotCursor(workspaceIds, reads, page);
      for (const read of reads) {
        if (read.snapshots !== undefined) {
          if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-snapshot', cursor, {
            workspaceId: read.workspaceId,
            snapshots: read.snapshots,
            cursor,
            replayWindowMissed,
          })) {
            await waitForGoalRuntimeSseDrain(res);
          }
        } else {
          writeGoalRuntimeSseEvent(res, 'goal-runtime-stream-error', undefined, {
            workspaceId: read.workspaceId,
            error: read.error,
          });
        }
      }
    };

    const pump = async (): Promise<void> => {
      if (closed) return;
      try {
        const page = await replayPage(cursor);
        if (closed || res.writableEnded || res.destroyed) return;
        const cursorAhead = page.latestSequence !== undefined && cursor > page.latestSequence;
        if (cursorAhead) {
          await refreshSnapshots(page, true);
          if (closed || res.writableEnded || res.destroyed) return;
          const hasMoreAfterSnapshot = page.latestSequence !== undefined && cursor < page.latestSequence;
          schedule(hasMoreAfterSnapshot ? 0 : this.goalRuntimeStreamPollMs);
          return;
        }

        if (page.replayWindowMissed) {
          const missedWorkspaceIds = page.workspaceBounds
            .filter((bound) => bound.oldestAvailableSequence !== undefined
              && cursor < bound.oldestAvailableSequence - 1)
            .map((bound) => bound.workspaceId);
          if (missedWorkspaceIds.length > 0) {
            const reads = await this.readMultiplexedGoalRuntimeSnapshots(missedWorkspaceIds);
            if (closed || res.writableEnded || res.destroyed) return;
            for (const read of reads) {
              if (read.snapshots !== undefined) {
                if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-snapshot', cursor, {
                  workspaceId: read.workspaceId,
                  snapshots: read.snapshots,
                  cursor,
                  replayWindowMissed: true,
                })) {
                  await waitForGoalRuntimeSseDrain(res);
                }
              } else {
                writeGoalRuntimeSseEvent(res, 'goal-runtime-stream-error', undefined, {
                  workspaceId: read.workspaceId,
                  error: read.error,
                });
              }
            }
          }
        }

        for (const record of page.events) {
          if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-event', record.sequence, record)) {
            await waitForGoalRuntimeSseDrain(res);
          }
          cursor = record.sequence;
        }
        const hasMore = page.latestSequence !== undefined && cursor < page.latestSequence;
        schedule(hasMore ? 0 : this.goalRuntimeStreamPollMs);
      } catch {
        if (closed || res.writableEnded || res.destroyed) return;
        this.recordLog('WARN', 'Multiplexed Goal runtime event stream read failed');
        writeGoalRuntimeSseEvent(res, 'goal-runtime-stream-error', undefined, {
          error: 'Goal runtime stream unavailable; reconnect for authoritative snapshots',
        });
        closeStream();
      }
    };

    keepaliveTimer = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed && !res.writableNeedDrain) {
        res.write(': keepalive\n\n');
      }
    }, GOAL_RUNTIME_STREAM_KEEPALIVE_MS);
    keepaliveTimer.unref?.();

    const hasMoreInitialEvents = initialPage.latestSequence !== undefined
      && cursor < initialPage.latestSequence;
    schedule(hasMoreInitialEvents ? 0 : this.goalRuntimeStreamPollMs);
  }

  private async openGoalRuntimeEventStream(
    res: ServerResponse,
    workspaceId: string,
    requestedCursor: number | undefined,
  ): Promise<void> {
    const runtime = this.goalRuntimeRead;
    if (runtime === undefined) throw new Error('Goal runtime projection service is unavailable');

    let closed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let keepaliveTimer: NodeJS.Timeout | null = null;

    const dispose = (): void => {
      if (closed) return;
      closed = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
      this.goalRuntimeStreamClosers.delete(closeStream);
    };
    const closeStream = (): void => {
      dispose();
      if (!res.writableEnded) res.end();
    };
    this.goalRuntimeStreamClosers.add(closeStream);
    res.once('close', dispose);

    const initialPage = await runtime.replayWorkspaceGoalRuntimeEvents({
      workspaceId,
      ...(requestedCursor === undefined ? {} : { afterSequence: requestedCursor }),
      limit: GOAL_RUNTIME_REPLAY_LIMIT,
    });
    if (closed || res.writableEnded || res.destroyed) return;

    const initialWindowMissed = requestedCursor !== undefined && (
      initialPage.replayWindowMissed
      || (initialPage.latestSequence !== undefined && requestedCursor > initialPage.latestSequence)
    );
    const needsSnapshot = requestedCursor === undefined
      || initialWindowMissed
      || initialPage.latestSequence === undefined;
    const initialSnapshots = needsSnapshot
      ? await runtime.listWorkspaceGoalRuntimeSnapshots({
          workspaceId,
          limit: GOAL_RUNTIME_SNAPSHOT_LIMIT,
        })
      : undefined;
    if (closed || res.writableEnded || res.destroyed) return;

    let cursor = needsSnapshot
      ? goalRuntimeSnapshotCursor(initialSnapshots ?? [], initialPage)
      : requestedCursor!;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (!res.write('retry: 1000\n\n')) await waitForGoalRuntimeSseDrain(res);

    if (initialSnapshots !== undefined) {
      if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-snapshot', cursor, {
        workspaceId,
        snapshots: initialSnapshots,
        cursor,
        replayWindowMissed: initialWindowMissed,
      })) {
        await waitForGoalRuntimeSseDrain(res);
      }
    } else {
      for (const record of initialPage.events) {
        if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-event', record.sequence, record)) {
          await waitForGoalRuntimeSseDrain(res);
        }
        cursor = record.sequence;
      }
    }

    const schedule = (delayMs: number): void => {
      if (closed) return;
      pollTimer = setTimeout(() => {
        void pump();
      }, delayMs);
      pollTimer.unref?.();
    };

    const pump = async (): Promise<void> => {
      if (closed) return;
      try {
        const page = await runtime.replayWorkspaceGoalRuntimeEvents({
          workspaceId,
          afterSequence: cursor,
          limit: GOAL_RUNTIME_REPLAY_LIMIT,
        });
        if (closed || res.writableEnded || res.destroyed) return;

        const replayWindowMissed = page.replayWindowMissed
          || (page.latestSequence !== undefined && cursor > page.latestSequence);
        if (replayWindowMissed) {
          const snapshots = await runtime.listWorkspaceGoalRuntimeSnapshots({
            workspaceId,
            limit: GOAL_RUNTIME_SNAPSHOT_LIMIT,
          });
          if (closed || res.writableEnded || res.destroyed) return;

          cursor = goalRuntimeSnapshotCursor(snapshots, page);
          if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-snapshot', cursor, {
            workspaceId,
            snapshots,
            cursor,
            replayWindowMissed: true,
          })) {
            await waitForGoalRuntimeSseDrain(res);
          }
          const hasMoreAfterSnapshot = page.latestSequence !== undefined && cursor < page.latestSequence;
          schedule(hasMoreAfterSnapshot ? 0 : this.goalRuntimeStreamPollMs);
          return;
        }

        for (const record of page.events) {
          if (!writeGoalRuntimeSseEvent(res, 'goal-runtime-event', record.sequence, record)) {
            await waitForGoalRuntimeSseDrain(res);
          }
          cursor = record.sequence;
        }
        const hasMore = page.latestSequence !== undefined && cursor < page.latestSequence;
        schedule(hasMore ? 0 : this.goalRuntimeStreamPollMs);
      } catch {
        if (closed || res.writableEnded || res.destroyed) return;
        this.recordLog('WARN', `Goal runtime event stream read failed for workspace ${workspaceId}`);
        if (!res.writableEnded && !res.destroyed) {
          writeGoalRuntimeSseEvent(res, 'goal-runtime-stream-error', undefined, {
            error: 'Goal runtime stream unavailable; reconnect for an authoritative snapshot',
          });
        }
        closeStream();
      }
    };

    if (closed || res.writableEnded || res.destroyed) return;

    keepaliveTimer = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed && !res.writableNeedDrain) {
        res.write(': keepalive\n\n');
      }
    }, GOAL_RUNTIME_STREAM_KEEPALIVE_MS);
    keepaliveTimer.unref?.();

    const hasMoreInitialEvents = initialPage.latestSequence !== undefined
      && cursor < initialPage.latestSequence;
    schedule(hasMoreInitialEvents ? 0 : this.goalRuntimeStreamPollMs);
  }

  private markGatewayRestoreProgress(phase: string): void {
    if (this.gatewayRestoreProgressPhase === phase) return;
    this.gatewayRestoreProgressPhase = phase;
    this.gatewayRestoreLastProgressAt = Date.now();
  }

  private cancelPersistedGatewayRestore(nextState: GatewayRestoreState = 'idle', releaseLifecycle = true): void {
    this.gatewayRestoreGeneration += 1;
    if (this.gatewayRestoreRetryTimer !== undefined) {
      clearTimeout(this.gatewayRestoreRetryTimer);
      this.gatewayRestoreRetryTimer = undefined;
    }
    if (releaseLifecycle) this.gatewayRestoreOwnsLifecycle = false;
    this.gatewayRestoreStatus = { state: nextState, attempt: 0 };
    this.gatewaySupervisionLastGatewayState = this.gateway.status().state;
    this.markGatewayRestoreProgress(nextState === 'stopped' ? 'stopped' : 'idle');
  }

  private isGatewayRestoreActive(generation: number): boolean {
    return !this.closing && this.server.listening && generation === this.gatewayRestoreGeneration;
  }

  private async loadPersistedGatewayConfiguration(generation: number): Promise<void> {
    const settings = this.settingsRepository;
    if (settings === undefined || !this.isGatewayRestoreActive(generation)) {
      this.gatewayRestoreOwnsLifecycle = false;
      this.gatewayRestoreStatus = { state: 'idle', attempt: 0 };
      this.markGatewayRestoreProgress('idle');
      return;
    }

    const hasPersistedConfiguration = settings.get(SETTING_KEYS.tunnelName) !== null
      || settings.get(SETTING_KEYS.publicUrl) !== null
      || settings.get(SETTING_KEYS.tokenConfigured) === 'true';
    if (!hasPersistedConfiguration) {
      this.gatewayRestoreOwnsLifecycle = false;
      this.gatewayRestoreStatus = { state: 'idle', attempt: 0 };
      this.markGatewayRestoreProgress('idle');
      return;
    }

    this.gatewayRestoreOwnsLifecycle = true;
    this.gatewaySupervisionLastGatewayState = this.gateway.status().state;
    this.markGatewayRestoreProgress('configuration');

    let attempt = 0;
    const scheduleRetry = (message: string): void => {
      if (!this.isGatewayRestoreActive(generation)) return;
      const exponent = Math.max(0, attempt - 1);
      const retryInMs = Math.min(this.gatewayRestoreRetryMaxMs, this.gatewayRestoreRetryBaseMs * (2 ** exponent));
      this.gatewayRestoreStatus = { state: 'degraded', attempt, lastError: message, retryInMs };
      this.recordLog('ERROR', message);
      if (this.gatewayRestoreRetryTimer !== undefined) clearTimeout(this.gatewayRestoreRetryTimer);
      this.gatewayRestoreRetryTimer = setTimeout(() => {
        this.gatewayRestoreRetryTimer = undefined;
        if (this.isGatewayRestoreActive(generation)) void restore();
      }, retryInMs);
      this.gatewayRestoreRetryTimer.unref?.();
    };

    const restore = async (): Promise<void> => {
      if (!this.isGatewayRestoreActive(generation)) return;
      attempt += 1;
      this.gatewayRestoreStatus = { state: 'restoring', attempt };

      let configuration: GatewayTunnelConfiguration & { readonly tunnelToken?: string };
      try {
        configuration = await this.readGatewayConfiguration();
      } catch (error) {
        scheduleRetry(`Persisted ChatGPT Gateway configuration restore failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (!this.isGatewayRestoreActive(generation)) return;

      const configurationMissing = configuration.tunnelName === undefined
        && configuration.tunnelToken === undefined
        && configuration.publicUrl === undefined;
      if (configurationMissing) {
        if (settings.get(SETTING_KEYS.tokenConfigured) === 'true') {
          scheduleRetry('Persisted ChatGPT Gateway credential is configured but unavailable');
          return;
        }
        this.gatewayRestoreOwnsLifecycle = false;
        this.gatewayRestoreStatus = { state: 'idle', attempt: 0 };
        this.markGatewayRestoreProgress('idle');
        return;
      }

      this.markGatewayRestoreProgress('configured');
      const applied = await this.gateway.applyConfiguration(configuration);
      if (!this.isGatewayRestoreActive(generation)) return;
      if (!applied.ok) {
        scheduleRetry(`Persisted gateway settings rejected: ${applied.error.message}`);
        return;
      }

      if (settings.get(SETTING_KEYS.gatewayDesiredState) === 'STOPPED') {
        this.gatewayRestoreStatus = { state: 'stopped', attempt };
        this.markGatewayRestoreProgress('stopped');
        this.recordLog('INFO', 'Persisted ChatGPT Gateway desired state is STOPPED');
        return;
      }

      const started = await this.gateway.start();
      if (!this.isGatewayRestoreActive(generation)) return;
      if (!started.ok) {
        scheduleRetry(`Persisted ChatGPT Gateway auto-start failed: ${started.error.message}`);
        return;
      }
      this.markGatewayRestoreProgress('bridge');
      this.gatewaySupervisionLastGatewayState = this.gateway.status().state;

      settings.set(SETTING_KEYS.gatewayDesiredState, 'RUNNING');
      const connected = await this.gateway.connectSession();
      if (!this.isGatewayRestoreActive(generation)) return;
      if (!connected.ok) {
        scheduleRetry(`Persisted ChatGPT Web auto-connect failed: ${connected.error.message}`);
        return;
      }

      this.gatewayRestoreStatus = { state: 'connected', attempt };
      this.markGatewayRestoreProgress('session');
      this.gatewaySupervisionLastGatewayState = this.gateway.status().state;
      this.recordLog('SUCCESS', 'Persisted ChatGPT Gateway and ChatGPT Web session restored automatically');
    };
    await restore();
  }

  private async listRegisteredServers(): Promise<Result<readonly (RegisteredServer & { readonly enabled: boolean; readonly excluded: boolean; readonly exclusionReason?: string; readonly command: string })[]>> {
    const catalog = await this.currentServerCatalog();
    if (!catalog.ok) return err(catalog.error);
    const discovered = await catalog.value.discover();
    const activeKeys = new Set<string>();
    const servers = discovered.map((server) => {
      const key = `${server.source}\0${server.name}`;
      activeKeys.add(key);
      let registered = [...this.serverRegistry.values()].find((entry) => `${entry.source}\0${entry.name}` === key);
      if (registered === undefined) {
        registered = { serverId: `server_${randomUUID().replaceAll('-', '')}`, name: server.name, source: server.source };
        this.serverRegistry.set(registered.serverId, registered);
      }
      return {
        ...registered,
        enabled: server.enabled,
        excluded: server.excluded,
        ...(server.exclusionReason === undefined ? {} : { exclusionReason: server.exclusionReason }),
        command: server.config.command,
      };
    });
    for (const [id, registered] of this.serverRegistry) {
      if (!activeKeys.has(`${registered.source}\0${registered.name}`)) this.serverRegistry.delete(id);
    }
    return ok(servers);
  }

  private handleRequestFailure(res: ServerResponse, error: unknown): void {
    if (res.headersSent || res.writableEnded) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    sendJsonError(res, 500, error instanceof Error ? error.message : 'Internal server error');
  }

  private async authorizeWorkspaceMutation(body: Record<string, unknown>, source?: unknown): Promise<
    | { readonly ok: true; readonly scope: 'global' }
    | { readonly ok: true; readonly scope: 'workspace'; readonly workspaceRoot: string }
    | { readonly ok: false; readonly status: 400 | 403; readonly message: string }
  > {
    const scope = body.scope ?? 'global';
    if (scope !== 'global' && scope !== 'workspace') {
      return { ok: false, status: 400, message: 'Invalid mutation scope' };
    }
    if (scope === 'global') {
      if (body.workspaceRoot !== undefined) {
        return { ok: false, status: 403, message: 'workspaceRoot is allowed only for registered workspace mutations' };
      }
      if (source !== undefined && !(await this.isAllowedSkillSource(source))) {
        return { ok: false, status: 403, message: 'Skill source must be an HTTPS Git URL or resolve inside a registered workspace root' };
      }
      return { ok: true, scope: 'global' };
    }
    if (typeof body.workspaceRoot !== 'string' || body.workspaceRoot.trim().length === 0) {
      return { ok: false, status: 403, message: 'Registered workspaceRoot required for workspace mutations' };
    }
    const workspaceRoot = path.resolve(body.workspaceRoot.trim());
    if (!this.workspaceRoots.has(workspaceRoot)) {
      return { ok: false, status: 403, message: 'workspaceRoot is not registered with control plane' };
    }
    if (source !== undefined && !(await this.isAllowedSkillSource(source))) {
      return { ok: false, status: 403, message: 'Skill source must be an HTTPS Git URL or resolve inside a registered workspace root' };
    }
    return { ok: true, scope: 'workspace', workspaceRoot };
  }

  private async isAllowedSkillSource(candidate: unknown): Promise<boolean> {
    if (typeof candidate !== 'string') return false;
    try {
      const remote = new URL(candidate.trim());
      if (remote.protocol === 'https:' && remote.username.length === 0 && remote.password.length === 0 && remote.hostname.length > 0) {
        return true;
      }
    } catch {
      // Local paths are validated below.
    }
    return this.isRegisteredPath(candidate);
  }

  private async isRegisteredPath(candidate: string): Promise<boolean> {
    try {
      const resolved = path.resolve(candidate.trim());
      const canonical = await realpath(resolved);
      return [...this.workspaceRoots].some((root) => canonical === root || canonical.startsWith(`${root}${path.sep}`));
    } catch {
      return false;
    }
  }
}

export interface WebRagIndexProgress {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly force?: boolean;
  readonly pendingFiles?: number;
  readonly indexedFiles?: number;
  readonly skippedFiles?: number;
  readonly totalFiles?: number;
  readonly cacheHitFiles?: number;
  readonly cacheHitChunks?: number;
  readonly cacheMissFiles?: number;
  readonly cacheMissChunks?: number;
  readonly newEmbeddedFiles?: number;
  readonly newEmbeddedChunks?: number;
  readonly cacheMissReasons?: Readonly<Record<string, number>>;
  readonly reindexReason?: 'startup_verification' | 'alias_created_or_repaired' | 'workspace_relinked' | 'explicit_request' | 'explicit_force_reindex';
  /** Sanitized terminal failure text; absent when the row recorded none. */
  readonly error?: string;
  readonly progressPercent?: number;
  readonly stage: 'scanning' | 'indexing' | 'finalizing' | 'completed' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly finishedAt?: string;
}

/** Browser-safe projection of the owner-written job ledger. */
export interface WebRagIndexJobSummary {
  readonly jobs: readonly WebRagIndexProgress[];
  /** Pre-contract rows: counted, never attributed to a workspace. */
  readonly legacyRowCount: number;
}

export function parseRagIndexJobs(value: unknown): readonly WebRagIndexProgress[] {
  return summarizeRagIndexJobs(value).jobs;
}

export function summarizeRagIndexJobs(value: unknown): WebRagIndexJobSummary {
  if (value === null || typeof value !== 'object' || !('jobs' in value) || !Array.isArray(value.jobs)) {
    return { jobs: [], legacyRowCount: 0 };
  }
  const jobs: WebRagIndexProgress[] = [];
  let legacyRowCount = 0;
  for (const row of value.jobs) {
    if (row === null || typeof row !== 'object') continue;
    const job = row as Record<string, unknown>;
    const jobId = typeof job.jobId === 'string' ? job.jobId.trim() : '';
    const ownerId = typeof job.ownerId === 'string' ? job.ownerId.trim() : '';
    const workspaceId = typeof job.workspaceId === 'string' ? job.workspaceId : '';
    const status = String(job.status);
    const canonicalWorkspace = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(workspaceId);
    const knownStatus = ['running', 'cancelling', 'completed', 'cancelled', 'failed', 'interrupted'].includes(status);
    // Mirror ThaiRagIndexJobStore.parseJob: a row without an owner, a canonical
    // workspace or a known status is pre-contract even before the store has
    // rewritten it with the legacy marker. Untrusted rows without a job id are
    // dropped, never counted.
    if (jobId.length > 0 && (ownerId.length === 0 || !canonicalWorkspace || !knownStatus)) {
      legacyRowCount += 1;
      continue;
    }
    if (!/^idx_umcp_[a-z0-9]{8,32}$/i.test(jobId) || !canonicalWorkspace || !knownStatus
      || typeof job.startedAt !== 'string' || !Number.isFinite(Date.parse(job.startedAt))) continue;
    const counter = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : undefined;
    const indexedFiles = counter(job.indexedFiles);
    const skippedFiles = counter(job.skippedFiles);
    const totalFiles = counter(job.totalFiles);
    const force = typeof job.force === 'boolean' ? job.force : undefined;
    const cacheHitFiles = counter(job.cacheHitFiles);
    const cacheHitChunks = counter(job.cacheHitChunks);
    const cacheMissFiles = counter(job.cacheMissFiles);
    const cacheMissChunks = counter(job.cacheMissChunks);
    const newEmbeddedFiles = counter(job.newEmbeddedFiles);
    const newEmbeddedChunks = counter(job.newEmbeddedChunks);
    const rawCacheReasons = job.cacheMissReasons;
    let cacheMissReasons: Readonly<Record<string, number>> | undefined;
    if (rawCacheReasons !== null && typeof rawCacheReasons === 'object' && !Array.isArray(rawCacheReasons)) {
      const normalized: Record<string, number> = {};
      let valid = true;
      for (const [reason, count] of Object.entries(rawCacheReasons)) {
        const normalizedCount = counter(count);
        if (!/^[a-z0-9_-]{1,64}$/i.test(reason) || normalizedCount === undefined) {
          valid = false;
          break;
        }
        normalized[reason] = normalizedCount;
      }
      if (valid) cacheMissReasons = normalized;
    }
    const rawReindexReason = typeof job.reindexReason === 'string' ? job.reindexReason : undefined;
    const reindexReason = rawReindexReason !== undefined && [
      'startup_verification',
      'alias_created_or_repaired',
      'workspace_relinked',
      'explicit_request',
      'explicit_force_reindex',
    ].includes(rawReindexReason)
      ? rawReindexReason as WebRagIndexProgress['reindexReason']
      : undefined;
    const error = typeof job.error === 'string' ? normalizeWebIndexError(job.error) : undefined;
    const cacheFields = [
      cacheHitFiles, cacheHitChunks, cacheMissFiles, cacheMissChunks,
      newEmbeddedFiles, newEmbeddedChunks,
    ];
    const hasAnyCacheField = cacheFields.some((entry) => entry !== undefined) || rawCacheReasons !== undefined;
    const cacheValid = hasAnyCacheField
      && cacheFields.every((entry) => entry !== undefined)
      && cacheMissReasons !== undefined
      && cacheHitFiles! + cacheMissFiles! <= (totalFiles ?? Number.MAX_SAFE_INTEGER)
      && newEmbeddedFiles! <= cacheMissFiles!
      && newEmbeddedChunks! <= cacheMissChunks!;
    const completed = indexedFiles !== undefined && skippedFiles !== undefined ? indexedFiles + skippedFiles : undefined;
    const countsValid = completed !== undefined && totalFiles !== undefined && completed <= totalFiles;
    const pendingFiles = countsValid ? totalFiles - completed : undefined;
    const stage: WebRagIndexProgress['stage'] =
      status === 'completed' ? 'completed'
        : status === 'cancelled' ? 'cancelled'
          : status === 'failed' || status === 'interrupted' ? 'failed'
            : !countsValid || totalFiles === 0 ? 'scanning'
              : completed === totalFiles ? 'finalizing' : 'indexing';
    jobs.push({
      jobId,
      workspaceId,
      status,
      ...(force === undefined ? {} : { force }),
      ...(pendingFiles === undefined ? {} : { pendingFiles }),
      ...(indexedFiles === undefined ? {} : { indexedFiles }),
      ...(skippedFiles === undefined ? {} : { skippedFiles }),
      ...(totalFiles === undefined ? {} : { totalFiles }),
      ...(cacheValid ? {
        cacheHitFiles: cacheHitFiles!,
        cacheHitChunks: cacheHitChunks!,
        cacheMissFiles: cacheMissFiles!,
        cacheMissChunks: cacheMissChunks!,
        newEmbeddedFiles: newEmbeddedFiles!,
        newEmbeddedChunks: newEmbeddedChunks!,
        cacheMissReasons: cacheMissReasons!,
      } : {}),
      ...(reindexReason === undefined ? {} : { reindexReason }),
      ...(error === undefined ? {} : { error }),
      ...(countsValid && totalFiles > 0 ? { progressPercent: Math.floor(100 * completed / totalFiles) } : {}),
      stage,
      startedAt: job.startedAt,
      ...(typeof job.finishedAt === 'string' && Number.isFinite(Date.parse(job.finishedAt)) ? { finishedAt: job.finishedAt } : {}),
    });
  }
  const active = jobs.filter((job) => job.status === 'running' || job.status === 'cancelling');
  const history = jobs.filter((job) => job.status !== 'running' && job.status !== 'cancelling');
  active.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  history.sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt));
  return { jobs: [...active.slice(0, 8), ...history.slice(0, 3)], legacyRowCount };
}

function normalizeWebIndexError(value: string): string | undefined {
  // The dashboard renders this inline, so collapse control characters and
  // whitespace and bound the length; the full text stays in the ledger.
  const normalized = [...value]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f || character.trim().length === 0 ? ' ' : character;
    })
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim();
  return normalized.length === 0 ? undefined : normalized.slice(0, 400);
}

function parseGoalRuntimeEventCursor(
  value: string | string[] | undefined,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: string } {
  if (value === undefined || value === '') return { ok: true, value: undefined };
  if (Array.isArray(value)) return { ok: false, error: 'Last-Event-ID must be one non-negative integer' };
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) return { ok: false, error: 'Last-Event-ID must be a non-negative integer' };
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { ok: false, error: 'Last-Event-ID must be a safe non-negative integer' };
  }
  return { ok: true, value: parsed };
}

interface MultiplexedWorkspaceRuntimeSnapshotRead {
  readonly workspaceId: string;
  readonly snapshots?: readonly GoalRuntimeSnapshotRecord[];
  readonly error?: string;
}

async function withGoalRuntimeReadTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Goal runtime read timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function goalRuntimeSnapshotCursor(
  snapshots: readonly GoalRuntimeSnapshotRecord[],
  page: Pick<GoalRuntimeEventReplayPage, 'oldestAvailableSequence' | 'latestSequence'>,
): number {
  const latest = page.latestSequence;
  if (latest === undefined) return 0;

  const retainedFloor = page.oldestAvailableSequence === undefined
    ? 0
    : Math.max(0, page.oldestAvailableSequence - 1);
  if (snapshots.length === 0) return Math.min(retainedFloor, latest);

  const snapshotFloor = snapshots.reduce(
    (minimum, snapshot) => Math.min(minimum, snapshot.lastEventSequence),
    latest,
  );
  return Math.min(latest, Math.max(retainedFloor, snapshotFloor));
}

function writeGoalRuntimeSseEvent(
  res: ServerResponse,
  event: string,
  id: number | undefined,
  data: unknown,
): boolean {
  if (res.writableEnded || res.destroyed) return true;
  const frame = [
    ...(id === undefined ? [] : [`id: ${id}\n`]),
    `event: ${event}\n`,
    `data: ${JSON.stringify(data)}\n\n`,
  ].join('');
  return res.write(frame);
}

async function waitForGoalRuntimeSseDrain(res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed || !res.writableNeedDrain) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      res.off('drain', finish);
      res.off('close', finish);
      res.off('error', finish);
      resolve();
    };
    res.once('drain', finish);
    res.once('close', finish);
    res.once('error', finish);
  });
}

function isLoopbackHost(value: string | string[] | undefined): boolean {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  try {
    const parsed = new URL(`http://${value}`);
    return parsed.username.length === 0
      && parsed.password.length === 0
      && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function parseHostname(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  try {
    const parsed = new URL(`http://${value}`);
    if (parsed.username.length > 0 || parsed.password.length > 0) return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeAllowlistHostname(entry: string): string {
  return parseHostname(entry) ?? '';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePolicyEntries(body: unknown):
  | { readonly ok: true; readonly value: readonly PolicyEntry[] }
  | { readonly ok: false; readonly error: string } {
  if (!isObject(body) || !Array.isArray(body.policies)) return { ok: false, error: 'policies must be an array' };
  if (body.policies.length > 100) return { ok: false, error: 'policies must contain at most 100 entries' };

  const seenIds = new Set<string>();
  const policies: PolicyEntry[] = [];
  for (const [index, raw] of body.policies.entries()) {
    if (!isObject(raw)) return { ok: false, error: `policies[${index}] must be an object` };
    let id: string;
    let resourceId: string;
    let enforcement: string;
    let directive: string;
    try {
      id = readRequiredString(raw.id, `policies[${index}].id`);
      resourceId = readRequiredString(raw.resourceId, `policies[${index}].resourceId`);
      enforcement = readRequiredString(raw.enforcement, `policies[${index}].enforcement`);
      directive = readRequiredString(raw.directive, `policies[${index}].directive`);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : `policies[${index}] is invalid` };
    }
    if (id.length > 128) return { ok: false, error: `policies[${index}].id is too long` };
    if (resourceId.length > 512) return { ok: false, error: `policies[${index}].resourceId is too long` };
    if (enforcement.length > 128) return { ok: false, error: `policies[${index}].enforcement is too long` };
    if (directive.length > 4096) return { ok: false, error: `policies[${index}].directive is too long` };
    if (raw.resourceType !== 'server' && raw.resourceType !== 'skill' && raw.resourceType !== 'capability') {
      return { ok: false, error: `policies[${index}].resourceType must be server, skill, or capability` };
    }
    if (typeof raw.mandatory !== 'boolean') return { ok: false, error: `policies[${index}].mandatory must be boolean` };
    const idKey = id.toLowerCase();
    if (seenIds.has(idKey)) return { ok: false, error: `Duplicate policy id: ${id}` };
    seenIds.add(idKey);

    let requiredTools: readonly string[] | undefined;
    if (raw.requiredTools !== undefined) {
      if (!Array.isArray(raw.requiredTools) || raw.requiredTools.some((tool) => typeof tool !== 'string' || tool.trim().length === 0)) {
        return { ok: false, error: `policies[${index}].requiredTools must be a string array` };
      }
      requiredTools = [...new Set(raw.requiredTools.map((tool) => (tool as string).trim()))];
    }
    let requiredCapabilities: readonly string[] | undefined;
    if (raw.requiredCapabilities !== undefined) {
      if (!Array.isArray(raw.requiredCapabilities) || raw.requiredCapabilities.some((capability) => typeof capability !== 'string' || capability.trim().length === 0)) {
        return { ok: false, error: `policies[${index}].requiredCapabilities must be a string array` };
      }
      requiredCapabilities = [...new Set(raw.requiredCapabilities.map((capability) => (capability as string).trim()))];
    }
    let readOnlyTools: readonly string[] | undefined;
    if (raw.readOnlyTools !== undefined) {
      if (!Array.isArray(raw.readOnlyTools) || raw.readOnlyTools.some((tool) => typeof tool !== 'string' || tool.trim().length === 0)) {
        return { ok: false, error: `policies[${index}].readOnlyTools must be a string array` };
      }
      readOnlyTools = [...new Set(raw.readOnlyTools.map((tool) => (tool as string).trim()))];
    }
    policies.push({
      id,
      resourceId,
      resourceType: raw.resourceType,
      mandatory: raw.mandatory,
      enforcement,
      directive,
      ...(requiredTools === undefined ? {} : { requiredTools }),
      ...(requiredCapabilities === undefined ? {} : { requiredCapabilities }),
      ...(readOnlyTools === undefined ? {} : { readOnlyTools }),
    });
  }
  return { ok: true, value: policies };
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

function splitList(value: string | null): readonly string[] {
  return value === null ? [] : value.split(',').map((item) => item.trim()).filter(Boolean);
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value.trim();
}

function readRequiredString(value: unknown, field: string): string {
  const result = readOptionalString(value, field);
  if (result === undefined || result.length === 0) throw new Error(`${field} is required`);
  return result;
}

function serializeList(value: unknown, field: string): string {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) throw new Error(`${field} must be a non-empty string list`);
  const normalized = [...new Set(value.map((item) => (item as string).trim()))];
  if (normalized.some((item) => item === '*' || item.includes('*'))) throw new Error(`${field} must not contain wildcards`);
  return normalized.join(',');
}

function writeOptional(settings: Pick<SqliteSettingsRepository, 'set' | 'delete'>, key: string, value: string | undefined): void {
  if (value === undefined) settings.delete(key);
  else settings.set(key, value);
}

async function restoreSecret(secretStore: SecretStore, key: string, value: string | null, traceId?: string): Promise<void> {
  if (value === null) await secretStore.delete(key, traceId).catch(() => undefined);
  else await secretStore.set(key, value, traceId).catch(() => undefined);
}

function readRequestTraceId(req: IncomingMessage): string | undefined {
  const raw = req.headers.traceparent;
  const traceparent = boundedTraceparent(Array.isArray(raw) ? raw[0] : raw);
  return traceparent === undefined ? undefined : parseTraceparent(traceparent)?.traceId;
}

function httpStatusForResult(result: { readonly ok: boolean; readonly error?: { readonly code: string } }): number {
  if (result.ok) return 200;
  switch (result.error?.code) {
    case 'UNSUPPORTED_TARGET': return 422;
    case 'PERMISSION_DENIED': return 403;
    case 'WORKSPACE_NOT_FOUND': return 404;
    // The services behind this helper (IDE policy sync, skill prune, server prune)
    // report an unwritable or full target as INTERNAL_ERROR. Mapping that to 400
    // would tell the caller a valid request was its own fault and would drop the
    // 5xx signal.
    case 'INTERNAL_ERROR': return 500;
    default: return 400;
  }
}

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB limit

function configuredPort(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) return fallback;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : fallback;
}

async function parseRequestBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === 'PAYLOAD_TOO_LARGE') {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Payload Too Large: body exceeds 1MB limit' }));
      return undefined;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Request: malformed JSON' }));
    return undefined;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    let exceeded = false;

    req.on('data', (chunk: Buffer | string) => {
      if (exceeded) return;
      size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (size > maxBytes) {
        exceeded = true;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      raw += chunk;
    });

    req.on('end', () => {
      if (exceeded) return;
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('MALFORMED_JSON'));
      }
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}


async function probeMcpRuntimeDiagnostics(localPort: number, traceId?: string): Promise<McpRuntimeDiagnosticsSnapshot | null> {
  if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65_535) return null;
  const traceparent = isTraceId(traceId) ? formatTraceparent(traceId, createTraceSpanId()) : undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${localPort}/_unified-mpc/runtime-diagnostics`, {
      headers: { Accept: 'application/json', ...(traceparent === undefined ? {} : { traceparent }) },
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return null;
    const value: unknown = await response.json();
    return isMcpRuntimeDiagnosticsSnapshot(value) ? value : null;
  } catch {
    return null;
  }
}

async function probeMcpRuntimeIdentity(localPort: number, traceId?: string): Promise<WebMcpRuntimeIdentity | null> {
  if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65_535) return null;
  const traceparent = isTraceId(traceId) ? formatTraceparent(traceId, createTraceSpanId()) : undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${localPort}/_unified-mpc/identity`, {
      headers: { Accept: 'application/json', ...(traceparent === undefined ? {} : { traceparent }) },
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return null;
    const value: unknown = await response.json();
    return isWebMcpRuntimeIdentity(value) ? value : null;
  } catch {
    return null;
  }
}

function isWebMcpRuntimeIdentity(value: unknown): value is WebMcpRuntimeIdentity {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.product !== 'string'
    || typeof candidate.service !== 'string'
    || typeof candidate.protocol !== 'number'
    || typeof candidate.version !== 'string') return false;
  for (const key of ['buildVersion', 'buildCommit', 'buildShortCommit', 'buildTime'] as const) {
    if (candidate[key] !== undefined && typeof candidate[key] !== 'string') return false;
  }
  return candidate.buildDirty === undefined || typeof candidate.buildDirty === 'boolean';
}
