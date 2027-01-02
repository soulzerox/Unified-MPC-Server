import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, stat, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  appError,
  classifyWorkspaceSourceEvidence,
  err,
  ok,
  parseTraceparent,
  type AppError,
  type Result,
  type ResultBudget,
  type WorkspaceSourceEvidenceIdentity,
} from '@unified-mpc/domain';
import {
  McpSessionManager,
  createPrivateFdAuthorizedClientFactory,
  type McpClientFactory,
  type McpServerLaunchConfig,
} from '@unified-mpc/extensions';
import { parseBooleanSetting, parseIntegerSetting } from '@unified-mpc/shared';
import { redactDiagnosticText } from '@unified-mpc/application';
import { buildIndexHandoffRequest, discoverStructuralFiles, gitListFilesZ, SecretClassificationCache, suppressSecretKinds, verifyIndexHandoffPublication, type SecretSuppression } from '@unified-mpc/code-intelligence';
import {
  CanonicalManifestStore,
  CanonicalRefStore,
  CanonicalSourceExpectationError,
  GoalOverlayStore,
  ProviderGenerationLedger,
  buildCanonicalSourceExpectations,
  resolveCanonicalSourceIdentity,
  resolveGoalLogicalView,
  type CanonicalSourceIdentity,
  type CanonicalSourceResolution,
  type WorkspaceLifecycleKind,
} from '@unified-mpc/workspace';
import { createThaiRagPrivateWorkerBootstrap } from './native-thai-rag-private-bootstrap.js';
import { thaiRagReadCallBudgetMs } from './thai-rag-call-budget.js';
import {
  ThaiRagIndexJobStore,
  ThaiRagWorkspaceVerificationStore,
  parseCanonicalWorkspaceId,
  resolveThaiRagProviderRoot,
  type ThaiRagWorkspaceVerificationRecord,
  THAI_RAG_ALLOWED_DEGRADED_CAPABILITIES,
  THAI_RAG_CANCEL_CAPABILITY,
  THAI_RAG_EMBEDDING_COMPATIBILITY,
  THAI_RAG_LEGACY_ADOPTION_CAPABILITY,
  THAI_RAG_PRODUCTION_BRIDGE,
  boundedThaiRagTraceMetadata,
  isThaiRagProviderErrorCode,
  mapThaiRagProviderErrorCode,
  parseThaiRagHandshakePayload,
  validateThaiRagHandshake,
  type ThaiRagProviderDriver,
  type ThaiRagProviderDriverHealth,
  type ThaiRagTraceMetadata,
  type ThaiRagIndexJobProgress,
  type ThaiRagProviderDriverStartOptions,
  type ThaiRagProviderHandshake,
  type ThaiRagReindexReason,
} from '@unified-mpc/thai-rag';

const SERVER_NAME = 'thai-rag-native';
/**
 * Code indexing is FTS5-first (thai-rag-mcp #356): Unified indexes code
 * lexically and does not require an embedding backend for it, so a code pass
 * costs minutes instead of the 12 h CPU baseline it used to force. Embeddings
 * stay for chat/memory, which is a separate, small-volume pipeline.
 *
 * This policy needs the provider to answer a lexical-only publication as a
 * positive state (`evidence.semantic = "lexical_only"`, thai-rag-mcp #392);
 * `readPreEditReadiness` accepts that state as current, so `prepare_code_change`
 * no longer needs to force vectors to keep the gate open (issue #463).
 *
 * The default stays lexical-only. An operator who deliberately wants a
 * semantic baseline opts in per deployment with
 * `UNIFIED_MPC_THAI_RAG_CODE_INDEX_VECTORS=1`; on a CPU-only host that is a
 * many-hour one-off pass, not a flag flip (issue #445 option 4).
 */
export const DEFAULT_CODE_INDEX_VECTORS = false;

/** Reads the code-index vector opt-in; an unknown value keeps the default. */
export function codeIndexVectorsFromEnv(value: string | null | undefined): boolean {
  return parseBooleanSetting(value, DEFAULT_CODE_INDEX_VECTORS);
}

// Publishing a full generation (CPG resolution + generation copy) can take far
// longer than a request; the provider answers as soon as the job is created,
// but the follow-up status/often-blocking calls must survive the publish.
//
// issue #901: a cold hybrid build on a CPU-only host ran `duration_s 25096`
// (~7 h), so the one-hour bound cut a call that was still making progress and
// reported a false `failed` while the provider published normally. The default
// stays one hour; a deployment that knows its build is slower raises it.
export const DEFAULT_INDEX_CALL_TIMEOUT_MS = 3_600_000;
const MAX_INDEX_CALL_TIMEOUT_MS = 24 * 60 * 60_000;
/** #137: secret-scan read cap mirroring the child scanner's default `max_file_bytes`. */
const MAX_SECRET_SCAN_BYTES = 2 * 1024 * 1024;

/** Reads the index-call deadline (issue #901); an invalid value keeps the default. */
export function indexCallTimeoutFromEnv(value: string | null | undefined): number {
  return parseIntegerSetting(value, DEFAULT_INDEX_CALL_TIMEOUT_MS, 1_000, MAX_INDEX_CALL_TIMEOUT_MS);
}
const INDEX_ADMISSION_WAIT_MS = 5_000;
/**
 * A terminal admission failure is surfaced for this long before an automatic
 * retry re-arms the same pass. A mandatory pre-edit check that starts a fresh
 * multi-minute provider build on every read hides the provider's real reason
 * behind "indexing started" and can never make progress while the cause
 * persists (issue #762). An explicit `code_index` clears the window.
 */
const ADMISSION_FAILURE_COOLDOWN_MS = 5 * 60_000;
/**
 * A status read answers from the worker's in-memory job registry; it never
 * waits for publishing. Bounding it separately keeps the #407 deadline real:
 * `cap * timeout` is the longest a wedged worker can hold the read gate.
 */
export const DEFAULT_INDEX_STATUS_TIMEOUT_MS = 30_000;
/** Consecutive timed-out status polls before the mirrored job is failed (#407). */
export const DEFAULT_INDEX_STATUS_TIMEOUT_POLLS = 30;
/** Heartbeat cadence for synchronous provider calls that carry no provider job id. */
const SYNC_CALL_HEARTBEAT_MS = 60_000;

/**
 * Runs `work` while ticking `beat` on `intervalMs`, then stops ticking.
 *
 * A synchronous provider call (the bounded admission trial) carries no provider
 * job id, so the monitor has nothing to poll and the poll-driven heartbeat in
 * `waitForWorkspaceAdmissionIndex` never runs. Without this tick a multi-minute
 * trial is indistinguishable from a wedged owner and the stuck-job reaper
 * interrupts it (issue #445).
 */
export async function runWithHeartbeat<T>(
  work: Promise<T>,
  intervalMs: number,
  beat: () => unknown,
): Promise<T> {
  const timer = setInterval(() => {
    void beat();
  }, intervalMs);
  timer.unref?.();
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}
const WORKSPACE_VERIFICATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const REQUIRED_TOOLS = new Set([
  'remember', 'recall', 'record_event', 'pre_edit_context', 'code_blast_radius',
  'forget', 'code_index', 'index_status', 'code_search', 'code_context',
  'health', 'version',
]);
// Memory/health operations are backed by their own provider state, not the
// code-index generation. They must stay usable while a workspace admission
// verification holds the single-indexer slot (issue #422).
const INDEX_GATE_EXEMPT_TOOLS = new Set([
  'remember', 'recall', 'forget', 'record_event', 'resolve_event', 'health', 'version',
  // The vector outbox belongs to the memory pipeline, so replaying it never
  // touches the code generation the indexer owns (issue #470).
  'memory_reconcile',
]);
// Read-only code queries answer from the active generation of their own
// workspace. Another workspace's index run is not a reason to fail them once
// `canServeReadyWorkspaceDuringIndex` proves this workspace is ready, so a
// long index in one project cannot take code search away from every other
// project on the host.
const READY_WORKSPACE_READ_TOOLS = new Set(['code_search', 'code_context', 'code_blast_radius']);

export interface NativeThaiRagWorkspace {
  readonly id: string;
  readonly rootPath?: string;
  readonly realRootPath: string;
  /**
   * `goal` selects the overlay-backed source view for `code_index` (#210 §13);
   * every other lifecycle kind is a plain checkout. Both workspace providers
   * must carry these fields, or a strict FD3 Goal silently indexes unanchored.
   */
  readonly lifecycleKind?: WorkspaceLifecycleKind;
  readonly goalId?: string;
}

export interface NativeThaiRagProviderDriverOptions {
  readonly dataRoot: string;
  readonly launchConfig: McpServerLaunchConfig;
  readonly workspacesProvider: () => Promise<readonly NativeThaiRagWorkspace[]>;
  /**
   * #137 path-scoped secret suppressions, read fresh for each secret scan.
   * Absent: no suppressions (every secret-bearing candidate is tombstoned).
   */
  readonly secretSuppressionsProvider?: () => Promise<readonly SecretSuppression[]>;
  readonly clientFactory?: McpClientFactory;
  /** Explicit native-only strict FD3 authority. Default remains legacy until security E2E cutover. */
  readonly strictWorkerAuthority?: boolean;
  /** Optional first-party host event signal per private child; a revoked signal permanently fences that child. */
  readonly strictWorkerRevocationSignalProvider?: () => AbortSignal;
  /** Optional trusted epoch source; read per child and fail closed on overflow. */
  readonly strictWorkerAuthorityGenerationProvider?: () => number;
  /** Reads the durable SQLite epoch for each private FD3 child's live RPC check. */
  readonly strictWorkerRegistryGenerationProvider?: () => number;
  /** Required for strict mode: admission-checked, host-owned workspace scopes; legacy uses workspacesProvider. */
  readonly strictWorkerAuthorizedWorkspacesProvider?: () => Promise<readonly NativeThaiRagWorkspace[]>;
  /**
   * Global MCP call deadline. A native Thai-RAG read uses the larger of this
   * and the provider's own data-owner budget (#770): the child declares how
   * long it may wait for the serial data owner, and a driver deadline below
   * that drops a child that is still working.
   */
  readonly callTimeoutMs?: number;
  /**
   * #766: one line per child call that failed on the transport. A dropped child
   * session reaches the client only as a generic `INTERNAL_ERROR`, and the
   * session manager keeps no record, so without this sink a killed provider is
   * invisible in the journal. `stdio-mcp-runtime` defaults it to stderr.
   */
  readonly diagnostics?: (line: string) => void;
  /**
   * How long a terminal admission failure is surfaced before an automatic retry
   * re-arms it (issue #762). `0` retries on the next read; an explicit
   * `code_index` clears the window regardless.
   */
  readonly admissionFailureCooldownMs?: number;
  /** Per-session timeout for the isolated admission snapshot probe (issue #422). */
  readonly snapshotProbeTimeoutMs?: number;
  readonly healthRefreshMs?: number;
  /** Poll interval for provider-owned background index jobs mirrored into the durable Unified job store. */
  readonly indexJobPollMs?: number;
  /**
   * Per-call deadline for one `index_status` poll (issue #407). Status polls
   * must not inherit the index session budget: a worker that stops answering
   * would otherwise hold the read gate for up to an hour per poll.
   */
  readonly indexStatusTimeoutMs?: number;
  /** Consecutive index_status call timeouts tolerated by the admission monitor before the job is failed and the admission gate released (issue #407 deadline). */
  readonly indexStatusTimeoutCap?: number;
  /**
   * Per-call deadline for one `code_index`/index-session call (issue #901).
   * Defaults to one hour and may be raised for a deployment whose cold build is
   * slower than that; it is floored by the data-owner read budget.
   */
  readonly indexCallTimeoutMs?: number;
  /**
   * Ask the provider to embed code chunks as well as index them lexically
   * (issue #445 option 4). Default `false` keeps the #463 FTS5-first policy;
   * enabling it costs a full semantic baseline pass on CPU-only hosts.
   */
  readonly codeIndexVectors?: boolean;
  /** Stuck-job reaper window for mirrored index jobs (issue #445 exposes it so a test can prove an embedding-phase heartbeat keeps a build alive). */
  readonly indexJobStuckTimeoutMs?: number;
  /**
   * Heartbeat cadence used while a synchronous provider call is in flight. The
   * bounded admission trial runs with `background: false`, so it has no provider
   * job id and the poll-driven heartbeat cannot fire; without this tick a long
   * trial is indistinguishable from a wedged owner (issue #445).
   */
  readonly indexJobHeartbeatMs?: number;
  /**
   * Durable source identity used to make admission verification idempotent
   * across provider restarts (issue #422). Returning null keeps the
   * conservative behaviour: the workspace is verified on every admission.
   */
  readonly workspaceSourceIdentityProvider?: (
    workspace: NativeThaiRagWorkspace,
    trace?: ThaiRagTraceMetadata,
  ) => Promise<WorkspaceSourceEvidenceIdentity | null>;
  /**
   * The exact canonical ref this workspace means to bind, plus the repository
   * ids its origin proves (#210 §13). The driver owns no branch or merge-policy
   * port, so the runtime resolves them where that state already lives. `null`
   * means this checkout can never name a ref and indexes `absent`.
   */
  readonly codeIndexSourceProvider?: (
    workspace: NativeThaiRagWorkspace,
    trace?: ThaiRagTraceMetadata,
  ) => Promise<{ readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null>;
  /** Canonical store root; defaults to `<dataRoot>/canonical`. */
  readonly canonicalRoot?: string;
}

/**
 * Unified-side description of the identity claim a `code_index` call makes
 * (#210 §13). `canonical_binding` and `canonical_fence` are operator-facing
 * result fields: they are never sent to the provider, whose identity validator
 * would refuse an unknown field.
 */
export interface CanonicalIndexRecord {
  readonly binding: 'bound' | 'dirty' | 'absent' | 'goal_unadmitted' | 'unsupported';
  readonly fence: 'fenced' | 'unfenced' | 'none';
  readonly bindingReason?: string;
}

interface CanonicalIndexPlan extends CanonicalIndexRecord {
  readonly sourceIdentity?: CanonicalSourceIdentity;
  readonly expectedPaths?: Readonly<Record<string, string>>;
  readonly deletedPaths?: readonly string[];
  /** #137: candidate paths classified secret-bearing and tombstoned instead of indexed. */
  readonly secretExcludedPaths?: readonly string[];
}

export class NativeThaiRagProviderDriver implements ThaiRagProviderDriver {
  private readonly sessions: McpSessionManager;
  private readonly indexSessions: McpSessionManager;
  // Isolated session for admission snapshot probes: a timed-out probe drops
  // only this child, never the warm request session or a live index session.
  private readonly probeSessions: McpSessionManager;
  private readonly snapshotProbeTimeoutMs: number;
  private readonly jobs: ThaiRagIndexJobStore;
  private readonly verifications: ThaiRagWorkspaceVerificationStore;
  private readonly canonicalRefs: CanonicalRefStore;
  private readonly canonicalManifests: CanonicalManifestStore;
  private readonly canonicalOverlays: GoalOverlayStore;
  /**
   * Active provider generation -> canonical manifest (#210 bullet 4). GC and
   * revision prune read this ledger so the revision a live generation was
   * built from cannot be collected as unreferenced.
   */
  private readonly providerGenerations: ProviderGenerationLedger;
  /** Binding/fence per Unified job id, merged into the job ledger on completion. */
  private readonly canonicalIndexRecords = new Map<string, CanonicalIndexPlan>();
  /** #137 changed-only reuse: verdicts by content hash + policy fingerprint, process-lifetime. */
  private readonly secretClassifications = new SecretClassificationCache();
  private readonly workspaceMetadata = new Map<string, { readonly lifecycleKind?: WorkspaceLifecycleKind; readonly goalId?: string }>();
  private revisionManifestSupported = false;
  private expectedHashFenceSupported = false;
  private readonly healthRefreshMs: number;
  private readonly indexJobPollMs: number;
  private readonly admissionFailureCooldownMs: number;
  private readonly indexStatusTimeoutMs: number;
  private readonly indexStatusTimeoutCap: number;
  private readonly codeIndexVectors: boolean;
  private readonly diagnostics: ((line: string) => void) | undefined;
  private ownerId: string | undefined;
  private launchConfig: McpServerLaunchConfig | undefined;
  private lastHealth: ThaiRagProviderDriverHealth | undefined;
  private lastHealthAt = 0;
  private workerQueue: Promise<unknown> = Promise.resolve();
  private readonly workspaceRoots = new Map<string, string>();
  private readonly workspaceRootIds = new Map<string, string>();
  private readonly pendingReindexIds = new Set<string>();
  private readonly pendingReindexReasons = new Map<string, ThaiRagReindexReason>();
  private readonly queuedAdmissionWorkspaceIds = new Set<string>();
  private readonly adoptedProviderJobIds = new Set<string>();
  private readonly workspaceIndexJobIds = new Map<string, string>();
  private readonly workspaceIndexMonitors = new Map<string, Promise<Result<void>>>();
  /**
   * Last terminal admission failure per workspace, so the next read surfaces it
   * instead of re-arming the same pass (issue #762).
   */
  private readonly admissionFailures = new Map<string, {
    readonly jobId: string;
    readonly message: string;
    readonly failedAt: number;
    readonly providerReason?: string;
  }>();
  private indexingWorkspaceId: string | undefined;
  private expectedEmbeddingIndexGeneration = 1;
  private started = false;
  private lifecycleGeneration = 0;
  private shuttingDown = false;
  private stopRequested = false;
  private stopped = false;
  private activeOperations = 0;
  private idleWaiters: Array<() => void> = [];
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private stopPromise: Promise<Result<void>> | undefined;
  private cancellableIndexJobs = false;
  private readonly indexJobMonitors = new Map<string, Promise<void>>();

  public constructor(private readonly options: NativeThaiRagProviderDriverOptions) {
    if (options.strictWorkerAuthority === true && options.clientFactory !== undefined) {
      throw new Error('native_thai_rag_strict_factory_conflict');
    }
    if (options.strictWorkerAuthority === true && options.strictWorkerAuthorizedWorkspacesProvider === undefined) {
      throw new Error('native_thai_rag_strict_admission_provider_required');
    }
    // Both normal and admission/index sessions MUST use this same trusted factory
    // so every child, including reconnects, gets its own independently keyed FD3.
    const chosenFactory = options.strictWorkerAuthority === true
      ? createPrivateFdAuthorizedClientFactory({
          createBootstrap: async () => {
            if (this.ownerId === undefined || this.stopRequested || this.shuttingDown) {
              throw new Error('native_thai_rag_strict_worker_not_ready');
            }
            return createThaiRagPrivateWorkerBootstrap({
              ownerId: this.ownerId,
              authorityGeneration: this.lifecycleGeneration + (options.strictWorkerAuthorityGenerationProvider?.() ?? 1),
              workspacesProvider: options.strictWorkerAuthorizedWorkspacesProvider!,
              ...(options.strictWorkerRegistryGenerationProvider === undefined ? {} : {
                registryGenerationProvider: options.strictWorkerRegistryGenerationProvider,
              }),
              ...(options.strictWorkerRevocationSignalProvider === undefined ? {} : {
                revocationSignal: options.strictWorkerRevocationSignalProvider(),
              }),
            });
          },
        })
      : options.clientFactory;
    this.snapshotProbeTimeoutMs = Math.max(1, Math.floor(options.snapshotProbeTimeoutMs ?? 5_000));
    const indexCallTimeoutMs = Math.max(
      1_000,
      Math.floor(options.indexCallTimeoutMs ?? DEFAULT_INDEX_CALL_TIMEOUT_MS),
    );
    this.sessions = new McpSessionManager({
      ...(chosenFactory === undefined ? {} : { clientFactory: chosenFactory }),
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
      validateToolSchemas: false,
      preserveReadOnlyStatusSessionOnTimeout: true,
      idleTimeoutMs: 24 * 60 * 60_000,
    });
    this.indexSessions = new McpSessionManager({
      ...(chosenFactory === undefined ? {} : { clientFactory: chosenFactory }),
      callTimeoutMs: Math.max(
        options.callTimeoutMs ?? 60_000,
        indexCallTimeoutMs,
        // #770: an index start may wait for the same serial data owner, and the
        // provider's long-pass bound must stay the first deadline to fire.
        thaiRagReadCallBudgetMs(options.launchConfig.env),
      ),
      validateToolSchemas: false,
      preserveReadOnlyStatusSessionOnTimeout: true,
      idleTimeoutMs: 24 * 60 * 60_000,
    });
    this.probeSessions = new McpSessionManager({
      ...(chosenFactory === undefined ? {} : { clientFactory: chosenFactory }),
      callTimeoutMs: this.snapshotProbeTimeoutMs,
      validateToolSchemas: false,
      // A probe child is not pinned: let it age out instead of keeping a
      // permanent extra provider child alive for the whole driver lifetime.
      idleTimeoutMs: 60_000,
    });
    this.jobs = new ThaiRagIndexJobStore(
      options.dataRoot,
      undefined,
      options.indexJobStuckTimeoutMs === undefined ? undefined : { stuckJobTimeoutMs: options.indexJobStuckTimeoutMs },
    );
    this.verifications = new ThaiRagWorkspaceVerificationStore(options.dataRoot);
    const canonicalRoot = options.canonicalRoot ?? path.join(options.dataRoot, 'canonical');
    this.canonicalRefs = new CanonicalRefStore(canonicalRoot);
    // Strict reads: a corrupt ref/manifest must refuse the index, never read as
    // "never promoted" and silently drop the identity claim (#210 §13).
    this.canonicalManifests = new CanonicalManifestStore(canonicalRoot, { strictReads: true });
    this.canonicalOverlays = new GoalOverlayStore(canonicalRoot);
    this.providerGenerations = new ProviderGenerationLedger(canonicalRoot);
    this.healthRefreshMs = options.healthRefreshMs ?? 5_000;
    this.indexJobPollMs = Math.max(10, Math.floor(options.indexJobPollMs ?? 500));
    this.admissionFailureCooldownMs = Math.max(0, Math.floor(options.admissionFailureCooldownMs ?? ADMISSION_FAILURE_COOLDOWN_MS));
    this.indexStatusTimeoutMs = Math.max(1_000, Math.floor(options.indexStatusTimeoutMs ?? DEFAULT_INDEX_STATUS_TIMEOUT_MS));
    this.indexStatusTimeoutCap = Math.max(1, Math.floor(options.indexStatusTimeoutCap ?? DEFAULT_INDEX_STATUS_TIMEOUT_POLLS));
    this.codeIndexVectors = options.codeIndexVectors ?? DEFAULT_CODE_INDEX_VECTORS;
    this.diagnostics = options.diagnostics;
  }

  public start(options: ThaiRagProviderDriverStartOptions, signal?: AbortSignal, trace?: ThaiRagTraceMetadata): Promise<Result<ThaiRagProviderDriverHealth>> {
    if (this.stopRequested || this.stopped) {
      return Promise.resolve(err(appError('CONFLICT', 'Native Thai-RAG provider cannot restart after stop', true)));
    }
    return this.enqueueLifecycle(() => this.startNow(options, signal, trace));
  }

  private async startNow(options: ThaiRagProviderDriverStartOptions, signal?: AbortSignal, trace?: ThaiRagTraceMetadata): Promise<Result<ThaiRagProviderDriverHealth>> {
    if (this.stopRequested) return err(appError('CONFLICT', 'Native Thai-RAG provider cannot start while stopping', true));
    const boundedTrace = boundedThaiRagTraceMetadata(trace);
    this.shuttingDown = false;
    this.expectedEmbeddingIndexGeneration = options.embeddingIndexGeneration;
    this.ownerId = options.ownerId;
    await this.jobs.initialize(options.ownerId);
    const providerRoot = resolveThaiRagProviderRoot(this.options.dataRoot);
    if (!providerRoot.ok) return providerRoot;
    const refreshed = await this.refreshWorkspaceRoots(this.lifecycleGeneration, undefined, boundedTrace);
    if (!refreshed.ok) return refreshed;
    if (this.stopRequested) return err(appError('CONFLICT', 'Native Thai-RAG provider stopped during startup', true));
    const sourcesRoot = path.join(providerRoot.value, 'sources');

    this.launchConfig = {
      ...this.options.launchConfig,
      cwd: sourcesRoot,
      env: {
        ...(this.options.launchConfig.env ?? {}),
        THAI_RAG_CACHE_DIR: path.join(options.providerRoot, 'runtime'),
        // This driver is the native adapter: it owns source truth through the
        // canonical workspace, so the worker must report unified_native rather
        // than the standalone default (contract gaps 1-2).
        THAI_RAG_CONTROL_MODE: 'unified_native',
      },
    };
    const described = await this.sessions.describe(SERVER_NAME, this.launchConfig, signal, boundedTrace);
    if (!described.ok) return described;
    if (this.stopRequested) {
      await this.sessions.close().catch(() => undefined);
      return err(appError('CONFLICT', 'Native Thai-RAG provider stopped during startup', true));
    }
    const toolNames = new Set(described.value.tools.map((tool) => tool.name));
    const missing = [...REQUIRED_TOOLS].filter((tool) => !toolNames.has(tool));
    if (missing.length > 0) {
      await this.sessions.close().catch(() => undefined);
      return err(appError('CONFLICT', `Native Thai-RAG worker handshake missing capabilities: ${missing.join(', ')}`, true, { reason: 'missing-capability', missing: missing.join(',') }));
    }
    const version = await this.callWorker('version', {}, signal, undefined, undefined, boundedTrace);
    if (!version.ok) {
      await this.sessions.close().catch(() => undefined);
      return version;
    }
    const handshake = parseProviderHandshake(version.value);
    if (!handshake.ok) {
      await this.sessions.close().catch(() => undefined);
      return handshake;
    }
    const compatible = validateThaiRagHandshake(handshake.value, {
      embeddingIndexGeneration: options.embeddingIndexGeneration,
      allowLegacyAdapter: handshake.value.legacyAdapter === THAI_RAG_PRODUCTION_BRIDGE,
      allowMissingPreprocessingVersion: true,
      ...embeddingCompatibility(handshake.value.contractVersion),
      allowedDegradedCapabilities: THAI_RAG_ALLOWED_DEGRADED_CAPABILITIES,
    });
    if (!compatible.ok) {
      await this.sessions.close().catch(() => undefined);
      return compatible;
    }
    const versionSupportsCancellation = handshake.value.indexJobContractVersion === '1.1'
      && handshake.value.capabilities.includes(THAI_RAG_CANCEL_CAPABILITY);
    if (versionSupportsCancellation && !toolNames.has(THAI_RAG_CANCEL_CAPABILITY)) {
      await this.sessions.close().catch(() => undefined);
      return err(appError(
        'CONFLICT',
        'Native Thai-RAG worker attests cancellable index jobs but does not expose cancel_index',
        true,
        { reason: 'missing-capability', missing: THAI_RAG_CANCEL_CAPABILITY },
      ));
    }
    const versionSupportsLegacyAdoption = handshake.value.capabilities.includes(
      THAI_RAG_LEGACY_ADOPTION_CAPABILITY,
    );
    if (versionSupportsLegacyAdoption && !toolNames.has(THAI_RAG_LEGACY_ADOPTION_CAPABILITY)) {
      await this.sessions.close().catch(() => undefined);
      return err(appError(
        'CONFLICT',
        'Native Thai-RAG worker attests legacy index adoption but does not expose adopt_legacy_index',
        true,
        { reason: 'missing-capability', missing: THAI_RAG_LEGACY_ADOPTION_CAPABILITY },
      ));
    }
    const healthProbe = await this.callWorker('health', {}, signal, undefined, undefined, boundedTrace);
    if (!healthProbe.ok) {
      await this.sessions.close().catch(() => undefined);
      return healthProbe;
    }
    const healthHandshake = parseProviderHandshake(healthProbe.value);
    if (!healthHandshake.ok) {
      await this.sessions.close().catch(() => undefined);
      return healthHandshake;
    }
    const healthy = validateThaiRagHandshake(healthHandshake.value, {
      embeddingIndexGeneration: options.embeddingIndexGeneration,
      allowLegacyAdapter: healthHandshake.value.legacyAdapter === THAI_RAG_PRODUCTION_BRIDGE,
      allowMissingPreprocessingVersion: true,
      ...embeddingCompatibility(healthHandshake.value.contractVersion),
      allowedDegradedCapabilities: THAI_RAG_ALLOWED_DEGRADED_CAPABILITIES,
    });
    if (!healthy.ok) {
      await this.sessions.close().catch(() => undefined);
      return healthy;
    }
    this.cancellableIndexJobs = versionSupportsCancellation
      && healthHandshake.value.indexJobContractVersion === '1.1'
      && healthHandshake.value.capabilities.includes(THAI_RAG_CANCEL_CAPABILITY);
    // Both the version and the live health handshake must attest a flag before
    // this adapter relies on it: either child can be an older provider (#210 §4).
    this.revisionManifestSupported = handshake.value.revisionManifest === true
      && healthHandshake.value.revisionManifest === true;
    this.expectedHashFenceSupported = handshake.value.expectedHashFence === true
      && healthHandshake.value.expectedHashFence === true;
    this.sessions.pin(SERVER_NAME);
    this.started = true;
    for (const workspaceId of this.workspaceRoots.keys()) {
      this.pendingReindexIds.add(workspaceId);
      if (!this.pendingReindexReasons.has(workspaceId)) {
        this.pendingReindexReasons.set(workspaceId, 'startup_verification');
      }
    }
    const health = await this.refreshHealth(signal, boundedTrace);
    if (!health.ok) return health;
    if (this.stopRequested) {
      await this.sessions.close().catch(() => undefined);
      return err(appError('CONFLICT', 'Native Thai-RAG provider stopped during startup', true));
    }
    return health;
  }

  public health(signal?: AbortSignal, trace?: ThaiRagTraceMetadata): Promise<Result<ThaiRagProviderDriverHealth>> {
    return this.withOperation(() => this.healthStarted(signal, trace));
  }

  private async healthStarted(signal?: AbortSignal, trace?: ThaiRagTraceMetadata): Promise<Result<ThaiRagProviderDriverHealth>> {
    if (!this.started || this.launchConfig === undefined) {
      return err(appError('CONFLICT', 'Native Thai-RAG worker is not started', true));
    }
    await this.releaseGateWithoutLiveJob();
    const refreshed = this.indexingWorkspaceId === undefined
      ? await this.refreshWorkspaceRoots(this.lifecycleGeneration, undefined, boundedThaiRagTraceMetadata(trace))
      : ok(undefined);
    if (!refreshed.ok) return refreshed;
    const activeJobs = await this.jobs.active(this.ownerId ?? '');
    if (activeJobs.length > 0 && this.lastHealth !== undefined) {
      return ok({ ...this.lastHealth, activeJobs: activeJobs.map((job) => job.jobId) });
    }
    if (this.lastHealth !== undefined && Date.now() - this.lastHealthAt < this.healthRefreshMs) {
      return ok(this.lastHealth);
    }
    return this.refreshHealth(signal, trace);
  }

  public call(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    return this.withOperation(() => this.callStarted(tool, args, signal, budget, trace));
  }

  private async callStarted(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    if (!this.started || this.launchConfig === undefined) {
      return err(appError('CONFLICT', 'Native Thai-RAG worker is not started', true));
    }
    // A UUID-shaped caller argument is not proof of workspace ownership.
    // Check Unified's authoritative live registry before any scoped dispatch,
    // including index-job reads/cancellation and the provider IPC bridge.
    // code_index can also resolve a registered workspace from workspace_path.
    const requestedId = typeof args.workspace_id === 'string' ? args.workspace_id : '';
    if (tool !== 'health' && tool !== 'version' && (tool !== 'code_index' || requestedId.length > 0)) {
      const canonical = parseCanonicalWorkspaceId(requestedId);
      if (!canonical.ok) {
        return err(appError('INVALID_INPUT', 'Native Thai-RAG requires a canonical workspace_id',
          false, { reason: 'workspace_scope_required' }));
      }
      let registered: readonly NativeThaiRagWorkspace[];
      try {
        registered = await this.options.workspacesProvider();
      } catch (error: unknown) {
        return err(appError('INTERNAL_ERROR', `Native Thai-RAG cannot verify workspace registration: ${errorMessage(error)}`, true));
      }
      if (!registered.some((workspace) => workspace.id === canonical.value)) {
        return err(appError('WORKSPACE_NOT_FOUND', `Native Thai-RAG workspace is not registered: ${canonical.value}`));
      }
    }
    if (tool === 'adopt_legacy_index') return this.adoptLegacyIndex(args, signal, budget, trace);
    if (tool === 'index_status') {
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
      const workspaceValue = typeof args.workspace_id === 'string' ? args.workspace_id : '';
      const workspace = parseCanonicalWorkspaceId(workspaceValue);
      if (jobId.length === 0 || !workspace.ok) return err(appError('INVALID_INPUT', 'Thai-RAG index_status requires job_id and workspace_id'));
      const job = await this.jobs.get(jobId, this.ownerId ?? '', workspace.value);
      if (job !== null) return ok(job);
      // Issue #445: a provider-owned build has no mirror row, so the owner
      // fence has nothing to return. Mirrored ids stay fenced exactly as
      // before; an id the mirror can never hold is read from its authority.
      if (!isProviderOwnedIndexJobId(jobId)) {
        return err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`));
      }
      return this.readProviderOwnedIndexJob(jobId, workspace.value, budget, trace);
    }
    const bypassBusyRefresh = INDEX_GATE_EXEMPT_TOOLS.has(tool)
      || ((tool === 'pre_edit_context' || READY_WORKSPACE_READ_TOOLS.has(tool))
        && await this.canServeReadyWorkspaceDuringIndex(args));
    const workspaceId = typeof args.workspace_id === 'string' ? args.workspace_id : undefined;
    // An explicit code_index is caller intent to rebuild; it may retry even
    // while a failed admission is still cooling down (issue #762).
    if (tool === 'code_index' && workspaceId !== undefined) this.admissionFailures.delete(workspaceId);
    const refreshed = tool === 'cancel_index' || bypassBusyRefresh
      ? ok(undefined)
      : await this.refreshWorkspaceRoots(this.lifecycleGeneration, workspaceId, trace);
    if (!refreshed.ok) {
      const details = refreshed.error.details;
      // Reusing the running job is an idempotent answer only for a plain
      // refresh: a cold-start admission runs `force: false`, so reporting it as
      // the receipt for a forced rebuild would tell the caller a rebuild was
      // enqueued when it was not (issue #460). A forced request keeps the
      // truthful CONFLICT and its blocking job id.
      if (tool === 'code_index' && args.force !== true && isRecord(details)
        && details.reason === 'workspace-indexing'
        && typeof details.jobId === 'string'
        && typeof details.workspaceId === 'string'
        && details.workspaceId === workspaceId) {
        return ok({ job_id: details.jobId, status: 'running', workspace_id: workspaceId });
      }
      return refreshed;
    }
    if (tool === 'cancel_index') return this.cancelIndex(args, budget, trace);
    if (tool === 'code_index') return this.codeIndex(args, signal, budget, trace);
    const normalizedArgs = tool === 'pre_edit_context' ? this.canonicalPreEditArgs(args) : ok(args);
    if (!normalizedArgs.ok) return normalizedArgs;
    if (bypassBusyRefresh) {
      // A gate-exempt or already-ready read skips the worker queue, so it has
      // its own dispatch and needs its own record (#766): a steady-state
      // `code_search` failure is the exact symptom that was invisible.
      const raw = await this.sessions.call(SERVER_NAME, this.launchConfig, tool, normalizedArgs.value, signal, {}, budget, this.requestCallBudgetMs(), trace);
      this.reportChildCallFailure(tool, raw);
      return normalizeWorkerCallResult(tool, raw);
    }
    return this.callWorker(tool, normalizedArgs.value, signal, budget, this.requestCallBudgetMs(), trace);
  }

  private async canServeReadyWorkspaceDuringIndex(args: Readonly<Record<string, unknown>>): Promise<boolean> {
    const workspaceId = typeof args.workspace_id === 'string' ? args.workspace_id : '';
    const knownRoot = this.workspaceRoots.get(workspaceId);
    const sourcesRoot = this.launchConfig?.cwd;
    if (knownRoot === undefined || sourcesRoot === undefined || this.pendingReindexIds.has(workspaceId)) return false;
    try {
      const current = (await this.options.workspacesProvider()).find((workspace) => workspace.id === workspaceId);
      if (current === undefined || path.resolve(current.realRootPath) !== knownRoot) return false;
      const alias = path.join(sourcesRoot, workspaceId);
      const metadata = await lstat(alias);
      return metadata.isSymbolicLink() && path.resolve(path.dirname(alias), await readlink(alias)) === knownRoot;
    } catch {
      return false;
    }
  }

  /**
   * #133 phase 4: lets memory pressure end this provider's one lane so the
   * capability supervisor can stop the worker underneath it. All three managers
   * share the one capability factory, which allows a single live session, so the
   * lease can sit on the request, index or probe lane; whichever holds it is
   * unpinned first, so the manager's idle sweep cannot keep it alive again once
   * pressure has decided against it, and then dropped. The provider stays
   * started: the next call reconnects through `ensure`, onto a fresh child,
   * exactly as a worker death after `#766` does. Returns `false` when no lane
   * was left to release or the provider is already stopping.
   */
  public async releaseWorkerLane(): Promise<boolean> {
    if (this.stopped || this.shuttingDown) return false;
    return releaseLaneAcrossManagers([this.sessions, this.indexSessions, this.probeSessions], SERVER_NAME);
  }

  public stop(): Promise<Result<void>> {
    if (this.stopPromise !== undefined) return this.stopPromise;
    this.stopRequested = true;
    this.stopPromise = this.enqueueLifecycle(() => this.stopNow());
    return this.stopPromise;
  }

  private async stopNow(): Promise<Result<void>> {
    this.started = false;
    this.shuttingDown = true;
    this.lifecycleGeneration += 1;
    this.queuedAdmissionWorkspaceIds.clear();
    this.admissionFailures.clear();
    if (this.cancellableIndexJobs) await this.cancelActiveProviderIndexJobs();
    await this.jobs.interruptRunning(this.ownerId ?? '');
    await this.waitForOperations();
    await this.workerQueue.catch(() => undefined);
    this.sessions.unpin(SERVER_NAME);
    await this.sessions.close().catch(() => undefined);
    await this.indexSessions.close().catch(() => undefined);
    await this.probeSessions.close().catch(() => undefined);
    await Promise.allSettled(this.workspaceIndexMonitors.values());
    this.stopped = true;
    return ok(undefined);
  }

  private async adoptLegacyIndex(
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    // Refresh aliases/roots without a requested workspace so a relink is
    // observed but cannot trigger admission code_index ahead of adoption.
    const refreshed = await this.refreshWorkspaceRoots(this.lifecycleGeneration, undefined, trace);
    if (!refreshed.ok) return refreshed;
    const workspaceValue = typeof args.workspace_id === 'string' ? args.workspace_id : '';
    const workspace = this.resolveIndexWorkspace(workspaceValue);
    if (!workspace.ok) return workspace;
    const legacyEmbedding = typeof args.legacy_embedding_profile_fingerprint === 'string'
      ? args.legacy_embedding_profile_fingerprint
      : undefined;
    const legacyChunking = typeof args.legacy_chunking_fingerprint === 'string'
      ? args.legacy_chunking_fingerprint
      : undefined;
    return this.callWorker('adopt_legacy_index', {
      workspace_path: workspace.value.rootPath,
      workspace_id: workspace.value.workspaceId,
      dry_run: args.dry_run !== false,
      ...(legacyEmbedding === undefined ? {} : {
        legacy_embedding_profile_fingerprint: legacyEmbedding,
      }),
      ...(legacyChunking === undefined ? {} : {
        legacy_chunking_fingerprint: legacyChunking,
      }),
    }, signal, budget, this.requestCallBudgetMs(), trace);
  }

  private async codeIndex(
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const workspaceValue = typeof args.workspace_path === 'string' ? args.workspace_path : '';
    const workspace = this.resolveIndexWorkspace(workspaceValue);
    if (!workspace.ok) return workspace;
    if (typeof args.workspace_id === 'string' && args.workspace_id !== workspace.value.workspaceId) {
      return err(appError('PERMISSION_DENIED', 'Native Thai-RAG code_index workspace_id does not match registered workspace root'));
    }
    const force = args.force === true;
    const background = args.background === true;
    // Scoped demand-first deltas (#346 U10) are described by the caller as
    // `paths` + `max_files`. They must reach the provider verbatim: dropping
    // them silently turns a bounded 8-file delta into a full-workspace pass.
    const requestedPaths = Array.isArray(args.paths)
      ? args.paths
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim())
      : [];
    const maxFiles = typeof args.max_files === 'number'
      && Number.isInteger(args.max_files)
      && args.max_files > 0
      ? args.max_files
      : undefined;
    const plan = await this.canonicalCodeIndexPlan(workspace.value, requestedPaths, trace);
    if (!plan.ok) return plan;
    // #137: secret paths are tombstoned via the plan's `deleted_paths`; forwarding them in
    // `paths` too would ask the child to index what it must hide. Filtering to empty omits
    // `paths`, which correctly falls back to a full scan whose publish is tombstone-hidden.
    const excludedPaths = new Set(plan.value.secretExcludedPaths ?? []);
    const forwardedPaths = requestedPaths.filter((rel) => !excludedPaths.has(rel));
    const childSecretSuppressions = await this.secretSuppressionsForChild();
    const childArgs = {
      workspace_path: workspace.value.rootPath,
      workspace_id: workspace.value.workspaceId,
      force,
      background: false,
      vectors: this.codeIndexVectors,
      ...(forwardedPaths.length === 0 ? {} : { paths: forwardedPaths }),
      ...(maxFiles === undefined ? {} : { max_files: maxFiles }),
      ...(childSecretSuppressions === undefined ? {} : {
        secret_suppressions: childSecretSuppressions.map((s) => ({ path: s.path, kinds: [...s.kinds] })),
      }),
      ...canonicalChildArgs(plan.value),
    };
    if (!background) {
      const result = await this.callIndexWorker('code_index', childArgs, signal, budget, trace);
      if (!result.ok) return result;
      let bindingReason: string | undefined;
      try {
        bindingReason = await this.recordProviderGeneration(workspace.value.workspaceId, plan.value, result.value);
      } catch (error) {
        // The generation is live at the provider but Unified cannot prove which
        // manifest it came from. Reporting success would let GC prune that
        // manifest, so the request fails and a retry re-records the binding.
        return err(appError(
          'CONFLICT',
          `canonical provider generation ledger write failed for workspace ${workspace.value.workspaceId}: ${errorMessage(error)}`,
          true,
          { reason: 'provider-generation-ledger-write-failed', workspaceId: workspace.value.workspaceId },
        ));
      }
      return ok(mergeCanonicalIndexRecord(result.value, withBindingReason(plan.value, bindingReason)));
    }
    if (!this.cancellableIndexJobs) {
      return this.legacyBackgroundCodeIndex(workspace.value.workspaceId, childArgs, force, plan.value, budget, trace);
    }
    return this.cancellableBackgroundCodeIndex(workspace.value.workspaceId, childArgs, force, plan.value, budget, trace);
  }

  /**
   * Resolve what this `code_index` call may claim about its source (#210 §13).
   *
   * The resolver refuses a corrupt ref/manifest/overlay and a foreign
   * repository; a missing ref is `absent` and a Goal whose base drifted is
   * `goal_unadmitted`, and both keep indexing instead of failing. The fence is
   * built from the same view the bytes come from: the manifest only when the
   * checkout is exactly on it, or the admitted Goal's logical view. A view that
   * the worktree no longer holds is never claimed: the request records `dirty`
   * and fences the live bytes, so an unsynced overlay or a probe race degrades
   * the binding instead of turning an ordinary index into `stale_index`.
   */
  private async canonicalCodeIndexPlan(
    workspace: {
      readonly workspaceId: string;
      readonly rootPath: string;
      readonly lifecycleKind?: WorkspaceLifecycleKind;
      readonly goalId?: string;
    },
    requestedPaths: readonly string[],
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<CanonicalIndexPlan>> {
    // #137: secret-bearing candidates are tombstoned (`deleted_paths`), not indexed — the
    // fence alone cannot exclude them (`expected_paths` verifies declared hashes; the child
    // walks the tree regardless), while the child's declared-delete semantics hide the path
    // from every served channel at publish. Scoped paths are classified first so the
    // `absent` returns below cannot bypass exclusion for scoped requests.
    const requestedSecrets = await this.secretPathsAmong(workspace.rootPath, requestedPaths);
    const goalWorkspaceId = workspace.lifecycleKind === 'goal' && workspace.goalId !== undefined
      ? workspace.workspaceId
      : null;
    const sourceProvider = this.options.codeIndexSourceProvider;
    let source: { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null = null;
    if (sourceProvider !== undefined) {
      try {
        source = await sourceProvider({
          id: workspace.workspaceId,
          rootPath: workspace.rootPath,
          realRootPath: workspace.rootPath,
          ...(workspace.lifecycleKind === undefined ? {} : { lifecycleKind: workspace.lifecycleKind }),
          ...(workspace.goalId === undefined ? {} : { goalId: workspace.goalId }),
        }, boundedThaiRagTraceMetadata(trace));
      } catch (error: unknown) {
        return canonicalSourceInvalid(error);
      }
    }
    if (source === null) {
      // Full request with no canonical source: no view will ever enumerate candidates, so the
      // tracked-file enumeration is the only check that can fire (#137). Scoped paths were
      // already classified at entry.
      const excluded = requestedPaths.length === 0
        ? [...new Set([...requestedSecrets, ...(await this.trackedSecretPaths(workspace.rootPath, trace))])]
        : requestedSecrets;
      return ok(this.planWithSecretExclusions({ binding: 'absent', fence: 'none' }, excluded));
    }
    let resolution: CanonicalSourceResolution;
    try {
      resolution = await resolveCanonicalSourceIdentity(
        { refs: this.canonicalRefs, manifests: this.canonicalManifests, overlays: this.canonicalOverlays },
        {
          canonicalRef: source.canonicalRef,
          expectedRepositoryIds: source.expectedRepositoryIds,
          goal: goalWorkspaceId === null ? null : { goalWorkspaceId },
        },
      );
    } catch (error: unknown) {
      return canonicalSourceInvalid(error);
    }
    if (resolution.status === 'absent') {
      const excluded = requestedPaths.length === 0
        ? [...new Set([...requestedSecrets, ...(await this.trackedSecretPaths(workspace.rootPath, trace))])]
        : requestedSecrets;
      return ok(this.planWithSecretExclusions({ binding: 'absent', fence: 'none' }, excluded));
    }
    try {
      if (resolution.status === 'goal_unadmitted') {
        // An unadmitted Goal cannot resolve its logical view (admission fails
        // closed), so a scoped request hashes the live paths and only the
        // overlay tombstones are declared; a full request declares them too.
        const tombstones = goalWorkspaceId === null ? [] : await this.goalTombstones(goalWorkspaceId);
        const fence = await this.buildCanonicalFence(workspace.rootPath, requestedPaths, null, tombstones);
        const excluded = requestedPaths.length === 0
          ? [...new Set([...requestedSecrets, ...(await this.trackedSecretPaths(workspace.rootPath, trace))])]
          : requestedSecrets;
        return ok(this.planWithSecretExclusions({
          binding: 'goal_unadmitted',
          bindingReason: resolution.reason,
          fence: fence.fence,
          ...fence.fields,
        }, excluded));
      }
      const identity = resolution.identity;
      const manifest = await this.canonicalManifests.get(identity.manifest_id);
      if (manifest === null) {
        throw new Error(`canonical manifest ${identity.manifest_id} disappeared after resolution`);
      }
      if (goalWorkspaceId !== null) {
        // Admission is verified again here by design: the view and the binding
        // must describe the same ref, so a concurrent advance refuses the call.
        const view = await resolveGoalLogicalView(this.canonicalRefs, this.canonicalOverlays, {
          goalWorkspaceId,
          canonicalRef: source.canonicalRef,
          baseEntries: manifest.entries,
        });
        const tombstones = await this.goalTombstones(goalWorkspaceId);
        const fence = await this.buildCanonicalFence(workspace.rootPath, requestedPaths, view, tombstones);
        // Classified after the fence hashed the same candidates, so the check reads the bytes
        // closest to what the child will scan. A writer racing the child scan itself remains
        // a residual window no Unified-side check can close without child cooperation.
        const excluded = [...new Set([
          ...requestedSecrets,
          ...(await this.secretPathsAmong(workspace.rootPath, await this.fullRequestCandidates(workspace.rootPath, [...view.keys()], requestedPaths, trace))),
        ])];
        // A Goal's worktree may be dirty because the overlay records the
        // changed bytes. When it does not — no entry yet for a change, an
        // addition, or a tombstone that was never recorded — the logical view
        // is not what this worktree holds, so claiming it would publish bytes
        // the base revision never contained. The fence sees only view keys, so
        // the status paths from the admission probe supply the additions.
        const evidence = await this.workspaceEvidence(workspace.workspaceId, trace);
        if (fence.drifted || !this.goalViewCoversWorktree(evidence, view, tombstones)) {
          return ok(this.planWithSecretExclusions({
            binding: 'dirty',
            bindingReason: 'view_drift',
            fence: fence.fence,
            ...fence.fields,
          }, excluded));
        }
        if (!this.revisionManifestSupported) {
          return ok(this.planWithSecretExclusions({ binding: 'unsupported', fence: fence.fence, ...fence.fields }, excluded));
        }
        return ok(this.planWithSecretExclusions({ binding: 'bound', fence: fence.fence, ...fence.fields, sourceIdentity: identity }, excluded));
      }
      const evidence = await this.workspaceEvidence(workspace.workspaceId, trace);
      const sameRevision = evidence?.workspaceHead === identity.commit_sha;
      const view = sameRevision
        ? new Map(manifest.entries.map((entry) => [entry.path, entry.contentHash] as const))
        : null;
      const fence = await this.buildCanonicalFence(
        workspace.rootPath,
        requestedPaths,
        view,
        evidence?.deletedPaths ?? [],
      );
      // Post-fence classification (see the Goal branch): view candidates when a view exists,
      // otherwise the tracked+untracked enumeration for a full request. Gitignored files
      // remain outside that enumeration; only the child's own sensitive-path skip answers.
      const postFenceSecrets = view !== null
        ? await this.secretPathsAmong(workspace.rootPath, await this.fullRequestCandidates(workspace.rootPath, [...view.keys()], requestedPaths, trace))
        : requestedPaths.length === 0
          ? await this.trackedSecretPaths(workspace.rootPath, trace)
          : [];
      const excluded = [...new Set([...requestedSecrets, ...postFenceSecrets])];
      // Only a clean checkout exactly on the manifest commit contains the
      // revision's bytes. A path that drifted from the manifest between the
      // evidence probe and the fence disproves the same claim, so all three
      // gate `bound`.
      if (evidence?.dirtyState !== 'clean' || !sameRevision || fence.drifted) {
        return ok(this.planWithSecretExclusions({ binding: 'dirty', fence: fence.fence, ...fence.fields }, excluded));
      }
      if (!this.revisionManifestSupported) {
        return ok(this.planWithSecretExclusions({ binding: 'unsupported', fence: fence.fence, ...fence.fields }, excluded));
      }
      return ok(this.planWithSecretExclusions({ binding: 'bound', fence: fence.fence, ...fence.fields, sourceIdentity: identity }, excluded));
    } catch (error: unknown) {
      if (error instanceof CanonicalSourceExpectationError) {
        return err(appError(
          'INVALID_INPUT',
          `Native Thai-RAG code_index path ${error.relativePath} exists in neither the workspace nor the canonical view`,
          false,
          { reason: 'canonical_source_unknown_path', path: error.relativePath },
        ));
      }
      return canonicalSourceInvalid(error);
    }
  }

  private async goalTombstones(goalWorkspaceId: string): Promise<readonly string[]> {
    const overlay = await this.canonicalOverlays.read(goalWorkspaceId, { strict: true });
    if (overlay === null) return [];
    return overlay.entries
      .filter((entry) => entry.contentHash === null)
      .map((entry) => entry.path);
  }

  private async workspaceEvidence(workspaceId: string, trace?: ThaiRagTraceMetadata): Promise<WorkspaceSourceEvidenceIdentity | null> {
    const provider = this.options.workspaceSourceIdentityProvider;
    if (provider === undefined) return null;
    try {
      return await provider({ id: workspaceId, realRootPath: this.workspaceRoots.get(workspaceId) ?? '' }, boundedThaiRagTraceMetadata(trace));
    } catch {
      // No observation means `dirtyState` is unknown, which never binds a
      // plain checkout; the call still indexes, just unanchored.
      return null;
    }
  }

  /**
   * #137: every tracked-or-untracked file whose live bytes classify secret-bearing, for
   * requests that have no view/requested candidate set to enumerate (absent binding,
   * unadmitted Goal, dirty full request, provider-loss restart). Discovery failing (e.g. a
   * non-git workspace) is "not checked here", like every other unchecked candidate: the
   * child's own skip policy answers, and a gitignored secret file remains outside this net.
   */
  private async trackedSecretPaths(rootPath: string, trace?: ThaiRagTraceMetadata): Promise<readonly string[]> {
    const files = await this.trackedFiles(rootPath, trace);
    return files === null ? [] : this.secretPathsAmong(rootPath, files);
  }

  /**
   * Post-fence candidates for a view branch: the view keys, plus — on a full request — every
   * tracked file. A staged secret absent from the manifest/view is inside the tracked net
   * (`git ls-files --cached` includes staged additions) while the plan still returns dirty
   * and the child walks the whole tree; classifying view keys alone would miss exactly it.
   * Scoped requests keep to requested ∪ view: the child fences only requested paths there.
   */
  private async fullRequestCandidates(
    rootPath: string,
    viewKeys: readonly string[],
    requestedPaths: readonly string[],
    trace?: ThaiRagTraceMetadata,
  ): Promise<readonly string[]> {
    if (requestedPaths.length > 0) return viewKeys;
    const tracked = await this.trackedFiles(rootPath, trace);
    if (tracked === null) return viewKeys;
    return [...new Set([...viewKeys, ...tracked])];
  }

  /**
   * Every file git lists under `--cached --others --exclude-standard`, or null when discovery
   * cannot answer. Tracked plus untracked-not-ignored: an untracked secret file is inside
   * this net (the child walks it and only its sensitive-name skip would answer), while a
   * gitignored file is outside both — the child's gitignored skip covers it. The union of
   * the discovery halves is the full set, extension-blind.
   */
  private async trackedFiles(rootPath: string, trace?: ThaiRagTraceMetadata): Promise<readonly string[] | null> {
    // No `.git`-at-root pre-check: a workspace root need not be the repo root (the evidence
    // layer canonicalizes via `--show-toplevel` from any in-repo cwd), so gating on an entry
    // at the root would fail open for subdir workspaces. Discovery failure is the null case.
    const traceId = parseTraceparent(boundedThaiRagTraceMetadata(trace)?.traceparent ?? '')?.traceId;
    const discovered = await discoverStructuralFiles({
      repositoryRoot: rootPath,
      ...(traceId === undefined ? {} : { traceId }),
      listFiles: async (root) => {
        const listed = await gitListFilesZ(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], undefined, traceId);
        return listed.ok ? listed : err(appError(listed.error.code, `secret candidate discovery refused ${root}: ${listed.error.message}`));
      },
    });
    if (!discovered.ok) return null;
    const listed = [...discovered.value.files, ...discovered.value.skippedPaths];
    return this.expandGitlinkDirs(rootPath, listed);
  }

  /**
   * #137: `git ls-files` names a submodule by its gitlink directory alone, but the child
   * walks straight into it (verified: its scanner descends every non-hidden directory),
   * so secrets inside submodules need the same candidate net as tracked files. Directory
   * entries in the listing are gitlinks by construction (ls-files never lists plain
   * directories); expand each recursively — `.git` segments and symlinks skipped, the
   * child's own walk does not follow symlinks either — under depth and entry caps beyond
   * which expansion simply stops (documented ceiling: deeper/wider submodule trees keep
   * the child's skip policy as their only answer, exactly like an unchecked candidate).
   */
  private async expandGitlinkDirs(rootPath: string, listed: readonly string[]): Promise<readonly string[]> {
    const expanded = [...listed];
    let budget = 100_000;
    const walk = async (absoluteDir: string, relativeDir: string, depth: number): Promise<void> => {
      if (depth > 16 || budget <= 0) return;
      const entries = await readdir(absoluteDir).catch(() => undefined);
      if (entries === undefined) return;
      for (const entry of entries) {
        if (budget <= 0) return;
        if (entry === '.git') continue;
        const relative = `${relativeDir}/${entry}`;
        const absolute = path.join(absoluteDir, entry);
        const stats = await lstat(absolute).catch(() => undefined);
        if (stats === undefined || stats.isSymbolicLink()) continue;
        budget -= 1;
        if (stats.isDirectory()) await walk(absolute, relative, depth + 1);
        else if (stats.isFile()) expanded.push(relative);
      }
    };
    for (const rel of listed) {
      if (budget <= 0) break;
      const stats = await lstat(path.resolve(rootPath, rel)).catch(() => undefined);
      if (stats !== undefined && stats.isDirectory() && !stats.isSymbolicLink()) {
        await walk(path.resolve(rootPath, rel), rel, 1);
      }
    }
    return expanded;
  }

  /**
   * #137: every candidate path whose live bytes classify secret-bearing.
   *
   * The scan cap mirrors the child's default `max_file_bytes` (2 MiB in its
   * `source_scanner.py` policy), NOT the structural gate's 1 MiB: files in the
   * 1–2 MiB band are skipped as oversized by structural extraction but still
   * indexed by the child, so scanning only to 1 MiB left that band unchecked.
   * A deployment that raises the child's cap via `THAI_RAG_MAX_FILE_BYTES`
   * reopens the gap above 2 MiB — documented ceiling, the provider cannot read
   * the child's environment. Unreadable, non-UTF8 (the child decodes strictly
   * and skips those too), escaping, or oversize candidates classify as "not
   * checked here"; this check never invents an exclusion it did not verify.
   *
   * TOCTOU bound, stated precisely: this scan races a writer between here and
   * the child's walk. On hash-fenced plans the child verifies observed hashes
   * against `expected_paths` (`fence_violations` in its `source_fence.py`), so
   * a secret landing after this scan moves the hash and is refused
   * publication instead of indexing clean. On unfenced plans (absent binding,
   * no manifest fence to carry) the window between scan and child walk stays
   * open; closing it needs classification inside the child's scan, not a
   * rescan here that only moves the window.
   */
  /**
   * #137: suppressions for the child scan, read once per index entry. The child
   * classifies inside its own scan (thai-rag #563), so a suppressed false
   * positive is admitted there instead of only surviving Unified's tombstone
   * plan. A throwing/absent source yields `undefined` (argument omitted):
   * fail-closed, the child excludes every secret-bearing file.
   */
  private async secretSuppressionsForChild(): Promise<readonly SecretSuppression[] | undefined> {
    const suppressions = await this.options.secretSuppressionsProvider?.().catch(() => undefined);
    return suppressions === undefined || suppressions.length === 0 ? undefined : suppressions;
  }

  private async secretPathsAmong(rootPath: string, paths: readonly string[]): Promise<readonly string[]> {
    const realRoot = await realpath(rootPath).catch(() => undefined);
    if (realRoot === undefined) return [];
    const decoder = new TextDecoder('utf-8', { fatal: true });
    // #137 suppressions, read once per scan. A throwing source fails closed:
    // no suppressions means more tombstones, never a secret indexed clean.
    const suppressions = await this.options.secretSuppressionsProvider?.().catch(() => undefined);
    const secrets: string[] = [];
    for (const rel of paths) {
      const real = await realpath(path.resolve(rootPath, rel)).catch(() => undefined);
      if (real === undefined || !(real === realRoot || real.startsWith(`${realRoot}${path.sep}`))) continue;
      const stats = await stat(real).catch(() => undefined);
      if (stats === undefined || !stats.isFile() || stats.size > MAX_SECRET_SCAN_BYTES) continue;
      const contents = await readFile(real).then((bytes) => decoder.decode(bytes)).catch(() => undefined);
      if (contents !== undefined && suppressSecretKinds(this.secretClassifications.classify(contents), rel, suppressions).classification === 'secret-bearing') secrets.push(rel);
    }
    return secrets;
  }

  /**
   * #137: fold secret exclusions into a plan. The child walks the tree regardless of the
   * fence, so exclusion travels as `deleted_paths` tombstones (verified in the real child's
   * issue-60 semantics: a declared delete hides the path from every served channel and
   * persists across restarts), stripped from `expected_paths` to avoid the child's
   * deleted-and-expected refusal. A `bound`/`unsupported` claim cannot survive hiding a
   * manifest file, so it downgrades to `dirty`/`secret_path_excluded`; `absent` and
   * `goal_unadmitted` keep their binding and reason.
   */
  private planWithSecretExclusions(base: CanonicalIndexPlan, excluded: readonly string[]): CanonicalIndexPlan {
    if (excluded.length === 0) return base;
    const excludedSet = new Set(excluded);
    const expectedPaths = base.expectedPaths === undefined
      ? undefined
      : Object.fromEntries(Object.entries(base.expectedPaths).filter(([rel]) => !excludedSet.has(rel)));
    const downgraded = base.binding === 'bound' || base.binding === 'unsupported';
    const reason = downgraded || (base.binding === 'dirty' && base.bindingReason === undefined)
      ? { bindingReason: 'secret_path_excluded' }
      : {};
    // Rest-destructure so the pre-filter fence and (on downgrade) the manifest identity cannot
    // leak through a spread: an emptied fence must vanish entirely (sending it alongside
    // `deleted_paths` is the overlap the child refuses), and a downgraded plan must not claim
    // the manifest identity it just hid a file from.
    const { expectedPaths: _baseExpectedPaths, sourceIdentity: baseSourceIdentity, ...rest } = base;
    return {
      ...rest,
      ...(downgraded ? { binding: 'dirty' as const } : {}),
      ...reason,
      ...(downgraded || baseSourceIdentity === undefined ? {} : { sourceIdentity: baseSourceIdentity }),
      ...(expectedPaths === undefined || Object.keys(expectedPaths).length === 0 ? {} : { expectedPaths }),
      deletedPaths: [...new Set([...(base.deletedPaths ?? []), ...excluded])].sort(),
      secretExcludedPaths: [...excludedSet].sort(),
    };
  }

  private async buildCanonicalFence(
    rootPath: string,
    requestedPaths: readonly string[],
    view: ReadonlyMap<string, string> | null,
    deletedPaths: readonly string[],
  ): Promise<{
    readonly fence: CanonicalIndexRecord['fence'];
    readonly fields: Pick<CanonicalIndexPlan, 'expectedPaths' | 'deletedPaths'>;
    /** The worktree no longer holds the path set the caller's view declared. */
    readonly drifted: boolean;
  }> {
    // The fence flag is independent of the identity flag: a provider can
    // consume `expected_paths` without recording a revision anchor (#210 §4).
    // Drift is not a provider feature, though: it decides whether the caller
    // may still claim the view, so the view is always hashed and the flag only
    // gates what is sent.
    const plan = await buildCanonicalSourceExpectations({
      rootPath,
      requestedPaths: requestedPaths.length === 0 ? null : requestedPaths,
      view,
      ...(deletedPaths.length === 0 ? {} : { deletedPaths }),
    });
    if (!this.expectedHashFenceSupported) {
      return { fence: 'none', fields: {}, drifted: plan.driftedPaths.length > 0 };
    }
    const expectedPaths = Object.keys(plan.expectedPaths).length === 0 ? undefined : plan.expectedPaths;
    const deleted = plan.deletedPaths.length === 0 ? undefined : plan.deletedPaths;
    const fence = expectedPaths !== undefined || deleted !== undefined
      ? 'fenced'
      : requestedPaths.length > 0 || view !== null
        ? 'unfenced'
        : 'none';
    return {
      fence,
      fields: {
        ...(expectedPaths === undefined ? {} : { expectedPaths }),
        ...(deleted === undefined ? {} : { deletedPaths: deleted }),
      },
      drifted: plan.driftedPaths.length > 0,
    };
  }

  /**
   * A Goal may legitimately be dirty because its overlay records the changed
   * bytes, so `dirtyState` cannot be the binding gate. The fence only hashes
   * the view's own keys, though, so an added path the overlay never recorded
   * is invisible to it. The admission probe's status paths are the additions
   * counterpart: bind only when the worktree was clean, or every changed path
   * is described by the logical view or an overlay tombstone.
   */
  private goalViewCoversWorktree(
    evidence: WorkspaceSourceEvidenceIdentity | null,
    view: ReadonlyMap<string, string>,
    tombstones: readonly string[],
  ): boolean {
    if (evidence?.dirtyState === 'clean') return true;
    const changed = evidence?.changedPaths;
    // An empty set on a dirty worktree is a legacy record, not proof.
    if (changed === undefined || changed.length === 0) return false;
    const declared = new Set(tombstones);
    return changed.every((candidate) => view.has(candidate) || declared.has(candidate));
  }

  private mergeCanonicalJobResult(jobId: string, result: unknown, bindingReason?: string): unknown {
    const record = this.canonicalIndexRecords.get(jobId);
    return record === undefined ? result : mergeCanonicalIndexRecord(result, withBindingReason(record, bindingReason));
  }

  /**
   * Bind the provider generation that just became active to the canonical
   * manifest it was built from (#210 bullet 4).
   *
   * A bound generation keeps its manifest reachable for GC and revision prune.
   * When the same workspace publishes a *different* generation from bytes no
   * manifest describes (the plan is absent/dirty/unsupported), the previous row
   * is released: retaining that manifest for a generation that no longer
   * references it would only postpone ordinary revision GC.
   *
   * Reusing the same generation id proves nothing was replaced, so the row is
   * kept even when this request had no manifest identity: an unbound request
   * can legitimately be answered from the existing generation, and releasing
   * its manifest would strand it. A provider response without `generation_id`
   * (legacy contract) likewise leaves the last proven binding in place.
   *
   * A publication that echoes a *different* source identity is not bound at
   * all. The provider already published bytes, so failing the pass would not
   * undo anything; what must not happen is recording a tie to a manifest those
   * bytes were not built from. The versioned handoff contract owns that
   * comparison (`index-handoff.ts`), and a lexical-only publication with no
   * echoed identity stays legal, exactly as the contract says.
   *
   * A ledger write failure is deliberately *not* swallowed — the pass returns
   * an error and the next admission retries, while a silently missing row would
   * let GC prune the manifest the generation still needs.
   *
   * Returns the operator-visible reason when the row was released because the
   * publication disagreed with the handoff the request fenced, so the merged
   * result can say why a `bound` request retains no manifest. Every other path
   * returns `undefined`.
   */
  private async recordProviderGeneration(
    workspaceId: string,
    plan: CanonicalIndexPlan | undefined,
    result: unknown,
  ): Promise<string | undefined> {
    const generationId = nestedString(result, 'generation_id');
    if (generationId === undefined) return undefined;
    const identity = plan?.sourceIdentity;
    if (plan !== undefined && identity !== undefined && !publicationTiesToPlan(plan, result)) {
      await this.providerGenerations.release(workspaceId);
      return 'provider_handoff_mismatch';
    }
    const current = await this.providerGenerations.get(workspaceId);
    if (generationId === current?.generationId) {
      if (identity === undefined) return undefined;
      if (current.manifestId === identity.manifest_id && current.repositoryId === identity.repository_id) return undefined;
    }
    if (identity === undefined) {
      await this.providerGenerations.release(workspaceId);
      return undefined;
    }
    await this.providerGenerations.record({
      workspaceId,
      generationId,
      manifestId: identity.manifest_id,
      repositoryId: identity.repository_id,
    });
    return undefined;
  }

  private async legacyBackgroundCodeIndex(
    workspaceId: string,
    childArgs: Readonly<Record<string, unknown>>,
    force: boolean,
    plan: CanonicalIndexPlan,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const job = await this.jobs.create(
      workspaceId,
      force,
      this.ownerId ?? '',
      force ? 'explicit_force_reindex' : 'explicit_request',
    );
    this.canonicalIndexRecords.set(job.jobId, plan);
    const operation = this.enqueueWorker(async () => {
      const result = await this.retryStorageBusy(async () => normalizeWorkerCallResult(
        'code_index',
        await this.indexSessions.call(SERVER_NAME, this.launchConfig!, 'code_index', childArgs, undefined, {}, budget, undefined, trace),
      ));
      if (result.ok) {
        const bindingReason = await this.recordProviderGeneration(workspaceId, plan, result.value);
        await this.jobs.complete(job.jobId, mergeCanonicalIndexRecord(result.value, withBindingReason(plan, bindingReason)), this.ownerId ?? '');
      } else {
        await this.jobs.fail(job.jobId, result.error.message, this.ownerId ?? '');
      }
      this.canonicalIndexRecords.delete(job.jobId);
      return result;
    });
    void operation.catch(async (error: unknown) => {
      await this.jobs.fail(job.jobId, errorMessage(error), this.ownerId ?? '').catch(() => undefined);
      this.canonicalIndexRecords.delete(job.jobId);
    });
    return ok({ job_id: job.jobId, status: 'running', workspace_id: workspaceId, ...canonicalRecordFields(plan) });
  }

  private async cancellableBackgroundCodeIndex(
    workspaceId: string,
    childArgs: Readonly<Record<string, unknown>>,
    force: boolean,
    plan: CanonicalIndexPlan,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const ownerId = this.ownerId ?? '';
    const job = await this.jobs.create(
      workspaceId,
      force,
      ownerId,
      force ? 'explicit_force_reindex' : 'explicit_request',
    );
    this.canonicalIndexRecords.set(job.jobId, plan);
    const started = await this.retryStorageBusy(
      () => this.callIndexWorker('code_index', { ...childArgs, background: true }, undefined, budget, trace),
    );
    if (!started.ok) {
      await this.jobs.fail(job.jobId, started.error.message, ownerId);
      this.canonicalIndexRecords.delete(job.jobId);
      return started;
    }
    const providerJobId = nestedString(started.value, 'job_id');
    if (providerJobId === undefined) {
      const message = 'Native Thai-RAG background index response omitted provider job_id';
      await this.jobs.fail(job.jobId, message, ownerId);
      this.canonicalIndexRecords.delete(job.jobId);
      return err(appError('CONFLICT', message, true, { reason: 'missing-provider-job-id' }));
    }
    await this.jobs.bindProviderJob(job.jobId, providerJobId, ownerId);
    this.startIndexJobMonitor(job.jobId, providerJobId, workspaceId, ownerId);
    return ok({ job_id: job.jobId, status: 'running', workspace_id: workspaceId, ...canonicalRecordFields(plan) });
  }

  private async cancelIndex(
    args: Readonly<Record<string, unknown>>,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    const workspaceValue = typeof args.workspace_id === 'string' ? args.workspace_id : '';
    const workspace = parseCanonicalWorkspaceId(workspaceValue);
    if (jobId.length === 0 || !workspace.ok) {
      return err(appError('INVALID_INPUT', 'Thai-RAG cancel_index requires job_id and workspace_id'));
    }
    const ownerId = this.ownerId ?? '';
    const job = await this.jobs.get(jobId, ownerId, workspace.value);
    if (job === null) {
      // Issue #445: the provider can be running an index job this mirror never
      // recorded. Its own durable "desired work" queue drains straight into
      // `code_index` after a restart, while the previous owner's row is already
      // `interrupted`, so no mirror row exists to resolve. Owner-scoped rows
      // stay fenced, but a provider job id the store can never hold is a
      // different case: the provider is its authority, and without forwarding
      // the only way to stop a runaway build was killing the provider.
      if (!isProviderOwnedIndexJobId(jobId)) {
        return err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`));
      }
      if (!this.cancellableIndexJobs) {
        return err(appError(
          'CONFLICT',
          'Native Thai-RAG index job cannot be cancelled because the active provider uses the legacy job contract',
          true,
          { reason: 'cancellation-unavailable', jobId },
        ));
      }
      return this.cancelProviderOwnedIndexJob(jobId, workspace.value, budget, trace);
    }
    if (job.status !== 'running' && job.status !== 'cancelling') return ok(job);
    if (!this.cancellableIndexJobs || job.providerJobId === undefined) {
      return err(appError(
        'CONFLICT',
        'Native Thai-RAG index job cannot be cancelled because the active provider uses the legacy job contract',
        true,
        { reason: 'cancellation-unavailable', jobId },
      ));
    }

    const cancelled = this.workspaceIndexJobIds.get(workspace.value) === jobId
      ? await this.callAdmissionWorker('cancel_index', { job_id: job.providerJobId, workspace_id: workspace.value }, undefined, trace)
      : await this.callWorker('cancel_index', { job_id: job.providerJobId, workspace_id: workspace.value }, undefined, budget, undefined, trace);
    if (!cancelled.ok) {
      // Issue #445: the provider can forget a job it accepted (restart or
      // retention expiry). Cancellation can then never succeed, and returning
      // the raw CONFLICT left the mirrored row `running` forever: health kept
      // advertising a job that no longer exists, and `healthStarted` kept
      // serving its cached snapshot instead of refreshing while it did.
      // Nothing can cancel an unknown provider job, so record the truth.
      if (isLostProviderIndexJob(cancelled.error)) {
        const terminal = await this.jobs.fail(
          jobId,
          `Native Thai-RAG provider no longer knows index job ${job.providerJobId ?? jobId} (provider-job-lost); it cannot be cancelled`,
          ownerId,
        );
        return terminal === null
          ? err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`))
          : ok(terminal);
      }
      return cancelled;
    }

    const remoteStatus = nestedString(cancelled.value, 'status');
    if (remoteStatus === 'cancelled') {
      const terminal = await this.jobs.cancel(
        jobId,
        this.mergeCanonicalJobResult(jobId, nestedValue(cancelled.value, 'result') ?? cancelled.value),
        ownerId,
      );
      return terminal === null ? err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`)) : ok(terminal);
    }
    if (remoteStatus === 'done') {
      const terminal = await this.jobs.complete(
        jobId,
        this.mergeCanonicalJobResult(jobId, nestedValue(cancelled.value, 'result') ?? cancelled.value),
        ownerId,
      );
      return terminal === null ? err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`)) : ok(terminal);
    }
    if (remoteStatus === 'error') {
      const message = nestedString(cancelled.value, 'error') ?? 'Native Thai-RAG provider reported an index error while cancellation was requested';
      const terminal = await this.jobs.fail(jobId, message, ownerId);
      this.canonicalIndexRecords.delete(jobId);
      return terminal === null ? err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`)) : ok(terminal);
    }
    const next = await this.jobs.requestCancellation(jobId, ownerId);
    return next === null ? err(appError('FILE_NOT_FOUND', `Native Thai-RAG index job was not found: ${jobId}`)) : ok(next);
  }

  /**
   * Forward a cancellation for a provider job that has no mirror row (issue
   * #445). Nothing local is written: the provider owns the job, and its own
   * answer is the only truthful status. Mirror rows keep their owner fence —
   * this path is reachable only for ids the mirror can never hold.
   */
  private async cancelProviderOwnedIndexJob(
    providerJobId: string,
    workspaceId: string,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const cancelled = await this.callWorker(
      'cancel_index',
      { job_id: providerJobId, workspace_id: workspaceId },
      undefined,
      budget,
      undefined,
      trace,
    );
    if (!cancelled.ok) return cancelled;
    const status = nestedString(cancelled.value, 'status');
    if (status === undefined || status === 'unknown' || status === 'scope_denied') {
      const message = nestedString(cancelled.value, 'error')
        ?? `Native Thai-RAG provider does not know index job ${providerJobId}`;
      return err(appError('FILE_NOT_FOUND', message, false, {
        reason: 'provider-job-unknown',
        jobId: providerJobId,
        workspaceId,
      }));
    }
    return ok({
      jobId: providerJobId,
      workspaceId,
      providerJobId,
      status,
      source: 'provider',
    });
  }

  /**
   * Read a provider-owned index job that has no mirror row (issue #445). The
   * provider is the only authority for a build it drained from its own durable
   * queue, so its snapshot is returned as-is instead of inventing a local row.
   * A job the provider cannot resolve maps to FILE_NOT_FOUND, matching the
   * mirrored lookup contract.
   */
  private async readProviderOwnedIndexJob(
    providerJobId: string,
    workspaceId: string,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const status = await this.callWorker(
      'index_status',
      { job_id: providerJobId, workspace_id: workspaceId },
      undefined,
      budget,
      undefined,
      trace,
    );
    if (!status.ok) {
      if (!isLostProviderIndexJob(status.error)) return status;
      return err(appError('FILE_NOT_FOUND', status.error.message, false, {
        reason: 'provider-job-unknown',
        jobId: providerJobId,
        workspaceId,
      }));
    }
    const state = nestedString(status.value, 'status');
    if (state === undefined || state === 'unknown' || state === 'scope_denied') {
      const message = nestedString(status.value, 'error')
        ?? `Native Thai-RAG provider does not know index job ${providerJobId}`;
      return err(appError('FILE_NOT_FOUND', message, false, {
        reason: 'provider-job-unknown',
        jobId: providerJobId,
        workspaceId,
      }));
    }
    const progress = nativeIndexProgress(status.value);
    const error = nestedString(status.value, 'error');
    const result = nestedValue(status.value, 'result');
    return ok({
      jobId: providerJobId,
      workspaceId,
      providerJobId,
      status: state,
      source: 'provider',
      ...(progress === undefined ? {} : progress),
      ...(error === undefined ? {} : { error }),
      ...(result === undefined ? {} : { result }),
    });
  }

  /**
   * Re-issue the index for a mirrored job whose provider-side registry entry
   * vanished (issue #449). The provider stays the authority for the job id, so
   * the durable row keeps its identity and only the provider binding moves.
   * Returns undefined when no replacement could be bound; the caller then
   * falls back to its terminal failure path.
   */
  private async restartIndexJobAfterProviderLoss(
    jobId: string,
    workspaceId: string,
    ownerId: string,
    session: 'index' | 'admission',
  ): Promise<string | undefined> {
    const rootPath = this.workspaceRoots.get(workspaceId);
    if (rootPath === undefined) return undefined;
    // #137: a restart replays `code_index` with no fence, bypassing the plan funnel entirely.
    // Re-classify before the child call (stored fence keys, else tracked files) and declare
    // the union of stored and fresh exclusions as tombstones, so the replacement scan hides
    // exactly what the original plan hid — and anything that turned secret since.
    const stored = this.canonicalIndexRecords.get(jobId);
    const storedSecrets = stored?.expectedPaths === undefined
      ? []
      : await this.secretPathsAmong(rootPath, Object.keys(stored.expectedPaths));
    const restartDeletedPaths = [...new Set([
      ...(stored?.deletedPaths ?? []),
      ...(stored?.secretExcludedPaths ?? []),
      ...storedSecrets,
      ...(await this.trackedSecretPaths(rootPath)),
    ])].sort();
    const childSecretSuppressions = await this.secretSuppressionsForChild();
    const args = {
      workspace_path: path.resolve(rootPath),
      workspace_id: workspaceId,
      // A lost job is resumable: published chunk embeddings are reused, so the
      // restart continues the generation instead of rebuilding it.
      force: false,
      background: true,
      vectors: this.codeIndexVectors,
      ...(restartDeletedPaths.length === 0 ? {} : { deleted_paths: restartDeletedPaths }),
      ...(childSecretSuppressions === undefined ? {} : {
        secret_suppressions: childSecretSuppressions.map((s) => ({ path: s.path, kinds: [...s.kinds] })),
      }),
    };
    const started = await this.retryStorageBusy(() => (session === 'admission'
      ? this.callAdmissionWorker('code_index', args)
      : this.callIndexWorker('code_index', args)));
    if (!started.ok) return undefined;
    const providerJobId = nestedString(started.value, 'job_id');
    if (providerJobId === undefined) return undefined;
    const rebound = await this.jobs.bindProviderJob(jobId, providerJobId, ownerId);
    if (rebound === null) return undefined;
    // The replacement sends no identity or fence, so the original anchor must
    // not survive into its ledger result: merging it would claim revision M for
    // bytes this call never fenced. Anchoring a restart is a later rollout step.
    this.canonicalIndexRecords.delete(jobId);
    return providerJobId;
  }

  private startIndexJobMonitor(jobId: string, providerJobId: string, workspaceId: string, ownerId: string): void {
    const monitor = this.monitorIndexJob(jobId, providerJobId, workspaceId, ownerId)
      .catch(async (error: unknown) => {
        if (!this.shuttingDown) await this.jobs.fail(jobId, errorMessage(error), ownerId).catch(() => undefined);
      })
      .finally(() => {
        if (this.indexJobMonitors.get(jobId) === monitor) this.indexJobMonitors.delete(jobId);
        // The terminal paths above already merged this record into the job
        // ledger; keeping it would leak one entry per completed index.
        this.canonicalIndexRecords.delete(jobId);
      });
    this.indexJobMonitors.set(jobId, monitor);
  }

  private async monitorIndexJob(
    jobId: string,
    providerJobId: string,
    workspaceId: string,
    ownerId: string,
    restarts = 0,
  ): Promise<void> {
    let consecutiveStatusTimeouts = 0;
    while (!this.shuttingDown) {
      await delay(this.indexJobPollMs);
      if (this.shuttingDown) return;
      const local = await this.jobs.get(jobId, ownerId, workspaceId);
      if (local === null || (local.status !== 'running' && local.status !== 'cancelling')) return;

      const status = await this.callWorker('index_status', {
        job_id: providerJobId,
        workspace_id: workspaceId,
      }, undefined, undefined, this.indexStatusTimeoutMs);
      if (this.shuttingDown) return;
      if (!status.ok) {
        // Issue #439: the worker answers index_status from the same session
        // that is busy embedding, so a heavy batch starves the read. A
        // timed-out read is not evidence that the provider-owned job failed;
        // keep the provider job, the local running row and the same
        // providerJobId, and retry with backoff until the same bounded cap the
        // admission monitor uses (issue #407) turns an unreachable provider
        // into an actionable failure.
        if (!isIndexStatusPollTimeout(status.error)) {
          // Issue #449: the provider lost its in-memory job registry entry.
          // Its contract is "re-run code_index", so restart and rebind the
          // same mirrored job instead of abandoning the generation.
          if (isLostProviderIndexJob(status.error) && restarts < PROVIDER_JOB_LOSS_RESTART_LIMIT) {
            const replacement = await this.restartIndexJobAfterProviderLoss(jobId, workspaceId, ownerId, 'index');
            if (replacement !== undefined) {
              await this.monitorIndexJob(jobId, replacement, workspaceId, ownerId, restarts + 1);
              return;
            }
          }
          await this.jobs.fail(jobId, status.error.message, ownerId);
          return;
        }
        consecutiveStatusTimeouts += 1;
        if (consecutiveStatusTimeouts >= this.indexStatusTimeoutCap) {
          // The worker is unresponsive by definition here, so the best-effort
          // cancel must use the same deadline: the session manager drops a
          // session that times out, which releases the queue the next read
          // needs instead of blocking it for the index-session budget.
          const deadlineCancel = this.callWorker(
            'cancel_index',
            { job_id: providerJobId, workspace_id: workspaceId },
            undefined,
            undefined,
            this.indexStatusTimeoutMs,
          );
          void deadlineCancel.catch(() => undefined);
          await this.jobs.fail(
            jobId,
            `Native Thai-RAG index_status stayed unreachable for ${this.indexStatusTimeoutCap} consecutive polls (index-status-unreachable)`,
            ownerId,
          );
          return;
        }
        await delay(Math.min(5_000, 250 * (2 ** Math.min(consecutiveStatusTimeouts, 5))));
        continue;
      }
      consecutiveStatusTimeouts = 0;
      // Issue #445: a healthy poll proves the owner is alive even while the
      // embedding phase reports no file progress; keep the reaper off it.
      await this.jobs.recordHeartbeat(jobId, ownerId);
      const progress = nativeIndexProgress(status.value);
      const durable = progress === undefined ? undefined : durableIndexProgress(progress);
      if (durable !== undefined) {
        await this.jobs.recordProgress(jobId, durable, ownerId);
      }
      const remoteStatus = nestedString(status.value, 'status');
      if (remoteStatus !== undefined && NON_TERMINAL_INDEX_STATUSES.has(remoteStatus)) continue;
      if (remoteStatus === 'done') {
        const result = nestedValue(status.value, 'result') ?? status.value;
        const resultStatus = nestedString(result, 'status');
        const errors = nestedValue(result, 'errors');
        const failedFiles = isRecord(errors) ? Object.keys(errors) : Array.isArray(errors) ? errors : [];
        if (resultStatus === 'cancelled') {
          await this.jobs.cancel(jobId, this.mergeCanonicalJobResult(jobId, result), ownerId);
          return;
        }
        if (failedFiles.length > 0 || (resultStatus !== undefined
          // python contract (issue-#329): 'degraded' is the expected terminal
          // status of a completed lexical-only default build; the channel
          // state carries the vector-coverage truth. File-level `errors` are
          // still rejected above, so degraded-with-errors keeps failing.
          && !['complete', 'completed', 'ok', 'done', 'success', 'degraded'].includes(resultStatus))) {
          const reason = nestedString(result, 'error') ?? nestedString(result, 'message')
            ?? (failedFiles.length > 0 ? 'one or more indexed files failed'
              : `provider result status: ${resultStatus}`);
          await this.jobs.fail(jobId, `Native Thai-RAG background index failed: ${reason}`, ownerId);
          return;
        }
        const bindingReason = await this.recordProviderGeneration(
          workspaceId,
          this.canonicalIndexRecords.get(jobId),
          result,
        );
        await this.jobs.complete(jobId, this.mergeCanonicalJobResult(jobId, result, bindingReason), ownerId);
        return;
      }
      if (remoteStatus === 'cancelled') {
        await this.jobs.cancel(
          jobId,
          this.mergeCanonicalJobResult(jobId, nestedValue(status.value, 'result') ?? status.value),
          ownerId,
        );
        return;
      }
      if (remoteStatus === 'error') {
        await this.jobs.fail(jobId, nestedString(status.value, 'error') ?? 'Native Thai-RAG provider background index failed', ownerId);
        return;
      }
      await this.jobs.fail(jobId, `Native Thai-RAG provider returned unknown index status: ${remoteStatus ?? 'missing'}`, ownerId);
      return;
    }
  }

  private async cancelActiveProviderIndexJobs(): Promise<void> {
    const ownerId = this.ownerId ?? '';
    const active = await this.jobs.active(ownerId);
    for (const job of active) {
      if (job.providerJobId === undefined) continue;
      // Never cancel a pass this process only adopted: another owner may hold it.
      if (this.adoptedProviderJobIds.has(job.providerJobId)) continue;
      const isAdmissionJob = this.workspaceIndexJobIds.get(job.workspaceId) === job.jobId;
      const cancellation = isAdmissionJob
        ? this.callAdmissionWorker('cancel_index', { job_id: job.providerJobId, workspace_id: job.workspaceId })
        : this.callWorker('cancel_index', { job_id: job.providerJobId, workspace_id: job.workspaceId });
      await cancellation.catch(() => undefined);
    }
  }

  private resolveIndexWorkspace(workspaceValue: string): Result<{
    readonly workspaceId: string;
    readonly rootPath: string;
    readonly lifecycleKind?: WorkspaceLifecycleKind;
    readonly goalId?: string;
  }> {
    const parsed = parseCanonicalWorkspaceId(workspaceValue);
    if (parsed.ok) {
      const rootPath = this.workspaceRoots.get(parsed.value);
      return rootPath === undefined
        ? err(appError('WORKSPACE_NOT_FOUND', `Thai-RAG workspace is not registered: ${parsed.value}`))
        : ok({ workspaceId: parsed.value, rootPath, ...this.workspaceMetadata.get(parsed.value) });
    }

    if (!path.isAbsolute(workspaceValue)) return parsed;
    const requestedRoot = path.resolve(workspaceValue);
    const workspaceId = this.workspaceRootIds.get(requestedRoot);
    if (workspaceId === undefined) {
      return err(appError('WORKSPACE_NOT_FOUND', `Thai-RAG workspace root is not registered: ${requestedRoot}`));
    }
    const rootPath = this.workspaceRoots.get(workspaceId);
    return rootPath === undefined
      ? err(appError('WORKSPACE_NOT_FOUND', `Thai-RAG workspace is not registered: ${workspaceId}`))
      : ok({ workspaceId, rootPath, ...this.workspaceMetadata.get(workspaceId) });
  }

  private refreshWorkspaceRoots(
    generation = this.lifecycleGeneration,
    requestedWorkspaceId?: string,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<void>> {
    return this.enqueueWorker(() => this.refreshWorkspaceRootsNow(generation, requestedWorkspaceId, trace));
  }

  private async refreshWorkspaceRootsNow(
    generation: number,
    requestedWorkspaceId?: string,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<void>> {
    const providerRoot = resolveThaiRagProviderRoot(this.options.dataRoot);
    if (!providerRoot.ok) return providerRoot;
    let rawWorkspaces: readonly NativeThaiRagWorkspace[];
    try {
      rawWorkspaces = await this.options.workspacesProvider();
    } catch (error: unknown) {
      return err(appError('INTERNAL_ERROR', `Unable to refresh Native Thai-RAG workspaces: ${errorMessage(error)}`, true));
    }
    const workspaces: NativeThaiRagWorkspace[] = [];
    for (const workspace of rawWorkspaces) {
      const parsedId = parseCanonicalWorkspaceId(workspace.id);
      if (!parsedId.ok) {
        return err(appError('CONFLICT', `Native Thai-RAG workspace ID is not canonical: ${workspace.id}`, true));
      }
      workspaces.push({ ...workspace, id: parsedId.value });
    }

    // Issue #407: the gate is only trustworthy while it still names a durable
    // job this process is driving. Heal a leftover gate before answering, so a
    // read never waits on a job that already ended elsewhere.
    await this.releaseGateWithoutLiveJob();
    if (this.indexingWorkspaceId !== undefined) {
      const activeWorkspaceId = this.indexingWorkspaceId;
      if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== activeWorkspaceId) {
        const requestedWorkspace = workspaces.find((workspace) => workspace.id === requestedWorkspaceId);
        if (requestedWorkspace === undefined) {
          return err(appError('WORKSPACE_NOT_FOUND', `Thai-RAG workspace is not registered: ${requestedWorkspaceId}`));
        }
        this.pendingReindexIds.add(requestedWorkspaceId);
        if (!this.pendingReindexReasons.has(requestedWorkspaceId)) {
          this.pendingReindexReasons.set(requestedWorkspaceId, 'startup_verification');
        }
        this.queuedAdmissionWorkspaceIds.add(requestedWorkspaceId);
        return err(appError(
          'CONFLICT',
          `Native Thai-RAG workspace ${requestedWorkspaceId} is queued behind active indexing for ${activeWorkspaceId}`,
          true,
          {
            reason: 'workspace-indexing',
            workspaceId: requestedWorkspaceId,
            blockedByWorkspaceId: activeWorkspaceId,
            queueState: 'queued',
          },
        ));
      }
      const jobId = this.workspaceIndexJobIds.get(activeWorkspaceId);
      return err(appError('CONFLICT', `Native Thai-RAG workspace indexing is still running for ${activeWorkspaceId}`, true, {
        reason: 'workspace-indexing',
        workspaceId: activeWorkspaceId,
        ...(jobId === undefined ? {} : { jobId }),
      }));
    }

    const sourcesRoot = path.join(providerRoot.value, 'sources');
    const previousWorkspaces: readonly NativeThaiRagWorkspace[] = [...this.workspaceRoots].map(([id, realRootPath]) => ({ id, realRootPath }));
    const previousRoots = new Map(this.workspaceRoots);
    const previousRootIds = new Map(this.workspaceRootIds);
    try {
      await mkdir(sourcesRoot, { recursive: true });
    } catch (error: unknown) {
      return err(appError('INTERNAL_ERROR', `Unable to prepare Native Thai-RAG sources: ${errorMessage(error)}`, true));
    }
    if (!this.refreshIsCurrent(generation)) return ok(undefined);
    const aliases = await syncWorkspaceSourceAliases(sourcesRoot, workspaces, () => this.refreshIsCurrent(generation));
    if (!aliases.ok) return aliases;
    if (!this.refreshIsCurrent(generation)) return this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
    for (const workspaceId of aliases.value) {
      // New or repaired aliases require source verification, not a forced rebuild.
      this.pendingReindexIds.add(workspaceId);
      this.pendingReindexReasons.set(workspaceId, 'alias_created_or_repaired');
    }
    const relinked = workspaces.filter((workspace) => {
      const previousRoot = this.workspaceRoots.get(workspace.id);
      return previousRoot !== undefined && previousRoot !== path.resolve(workspace.realRootPath);
    });
    for (const workspace of relinked) {
      // The provider compares file hashes and fingerprints when a root changes.
      this.pendingReindexIds.add(workspace.id);
      this.pendingReindexReasons.set(workspace.id, 'workspace_relinked');
    }
    if (generation === this.lifecycleGeneration && this.started && this.launchConfig !== undefined) {
      const pending = new Set(this.pendingReindexIds);
      for (const workspace of workspaces.filter((entry) => pending.has(entry.id)
        && requestedWorkspaceId === entry.id)) {
        const reason = this.pendingReindexReasons.get(workspace.id) ?? 'startup_verification';
        const verification = await this.evaluateWorkspaceVerification(workspace, reason, trace);
        if (verification.skip) {
          // The persisted verification proves this exact source identity was
          // already admitted. Drop the pending marker so a restart or another
          // child cannot re-enqueue the same no-op pass (issue #422).
          this.pendingReindexIds.delete(workspace.id);
          this.pendingReindexReasons.delete(workspace.id);
          this.admissionFailures.delete(workspace.id);
          continue;
        }
        if (!this.refreshIsCurrent(generation) || !this.started) return ok(undefined);
        // Issue #762: do not re-arm a pass that just failed. Surface the
        // provider's terminal reason for the cooldown window so the mandatory
        // pre-edit gate names the real cause instead of "indexing started".
        const coolingDown = this.admissionFailureCooldown(workspace.id);
        if (coolingDown !== undefined) return coolingDown;
        return this.startWorkspaceAdmissionIndex(
          workspace,
          false, // Preserve provider-side validated incremental reuse on admission.
          reason,
          generation,
          sourcesRoot,
          workspaces,
          previousWorkspaces,
          previousRoots,
          previousRootIds,
          verification.sourceIdentity,
          trace,
        );
      }
    }

    if (!this.refreshIsCurrent(generation)) return this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
    const nextRoots = new Map<string, string>();
    const nextRootIds = new Map<string, string>();
    for (const workspace of workspaces) {
      const realRootPath = path.resolve(workspace.realRootPath);
      nextRoots.set(workspace.id, realRootPath);
      nextRootIds.set(realRootPath, workspace.id);
      if (workspace.rootPath !== undefined) nextRootIds.set(path.resolve(workspace.rootPath), workspace.id);
    }

    this.workspaceRoots.clear();
    this.workspaceRootIds.clear();
    this.workspaceMetadata.clear();
    for (const [id, root] of nextRoots) this.workspaceRoots.set(id, root);
    for (const [root, id] of nextRootIds) this.workspaceRootIds.set(root, id);
    for (const workspace of workspaces) {
      this.workspaceMetadata.set(workspace.id, {
        ...(workspace.lifecycleKind === undefined ? {} : { lifecycleKind: workspace.lifecycleKind }),
        ...(workspace.goalId === undefined ? {} : { goalId: workspace.goalId }),
      });
    }
    if (requestedWorkspaceId !== undefined && this.queuedAdmissionWorkspaceIds.size > 0) {
      // A verified workspace releases the admission slot without starting a
      // monitor, so its finally block will never drain the queue. Continue the
      // chain here instead of leaving queued workspaces parked forever.
      queueMicrotask(() => this.scheduleNextQueuedWorkspaceAdmission(generation));
    }
    return ok(undefined);
  }

  private async evaluateWorkspaceVerification(
    workspace: NativeThaiRagWorkspace,
    reason: ThaiRagReindexReason,
    trace?: ThaiRagTraceMetadata,
  ): Promise<{ readonly skip: boolean; readonly sourceIdentity?: WorkspaceSourceEvidenceIdentity }> {
    if (reason === 'explicit_request' || reason === 'explicit_force_reindex') {
      return { skip: false };
    }
    const provider = this.options.workspaceSourceIdentityProvider;
    if (provider === undefined) return { skip: false };
    let sourceIdentity: WorkspaceSourceEvidenceIdentity | null;
    try {
      sourceIdentity = await provider(workspace, boundedThaiRagTraceMetadata(trace));
    } catch {
      return { skip: false };
    }
    if (sourceIdentity === null) return { skip: false };
    const recorded = await this.verifications.get(workspace.id);
    if (!recorded.ok || recorded.value === null) return { skip: false, sourceIdentity };
    const verifiedAt = Date.parse(recorded.value.verifiedAt);
    if (!Number.isFinite(verifiedAt) || Date.now() - verifiedAt > WORKSPACE_VERIFICATION_MAX_AGE_MS) {
      return { skip: false, sourceIdentity };
    }
    if (classifyWorkspaceSourceEvidence(recorded.value.sourceIdentity, sourceIdentity) !== 'fresh') {
      return { skip: false, sourceIdentity };
    }
    // Fresh git identity alone is not proof that the provider still has a
    // usable snapshot. Pre-edit evidence resolves the provider's persisted
    // active generation, which survives provider process restarts; matching it
    // to the recorded generation proves the snapshot is still active (#422).
    return { skip: await this.workspaceSnapshotIsCurrent(recorded.value, trace), sourceIdentity };
  }

  private async workspaceSnapshotIsCurrent(
    record: ThaiRagWorkspaceVerificationRecord,
    trace?: ThaiRagTraceMetadata,
  ): Promise<boolean> {
    if (record.probeFilePath === undefined || record.generationId === undefined || this.launchConfig === undefined || !this.started) {
      return false;
    }
    try {
      // The probe has its own short-timeout session, so a slow/hung probe can
      // never drop the warm request session or the dedicated index session.
      const status = await this.probeSessions.call(SERVER_NAME, this.launchConfig, 'pre_edit_context', {
        file_path: record.probeFilePath,
        workspace_id: record.workspaceId,
      }, undefined, {}, undefined, this.snapshotProbeTimeoutMs, boundedThaiRagTraceMetadata(trace));
      const normalized = normalizeWorkerCallResult('pre_edit_context', status);
      if (!normalized.ok) return false;
      const generation = nestedString(normalized.value, 'index_generation_id');
      return generation === record.generationId;
    } catch {
      return false;
    }
  }

  /**
   * Issue #407: the admission gate must describe the provider's durable index
   * job, not "this process happens to hold a pending monitor promise". A gate
   * whose mirror row is gone, already terminal (another runtime's reaper, a
   * deadline failure, an owner loss), or no longer backed by a local monitor is
   * a leftover: release it so reads answer against the active generation
   * without a runtime restart. A live row still holds the gate.
   */
  private async releaseGateWithoutLiveJob(): Promise<void> {
    const workspaceId = this.indexingWorkspaceId;
    if (workspaceId === undefined) return;
    const jobId = this.workspaceIndexJobIds.get(workspaceId);
    if (jobId !== undefined && await this.indexJobIsLive(jobId, workspaceId)) return;
    this.indexingWorkspaceId = undefined;
    if (jobId !== undefined) this.workspaceIndexJobIds.delete(workspaceId);
    this.scheduleNextQueuedWorkspaceAdmission(this.lifecycleGeneration);
  }

  private async indexJobIsLive(jobId: string, workspaceId: string): Promise<boolean> {
    // No monitor means nothing in this process can ever finish or fail the row,
    // so the boolean cannot be trusted as evidence of live indexing.
    if (!this.workspaceIndexMonitors.has(jobId)) return false;
    try {
      const job = await this.jobs.get(jobId, this.ownerId ?? '', workspaceId);
      return job !== null && (job.status === 'running' || job.status === 'cancelling');
    } catch {
      // An unreadable mirror is not proof of a live job. Reads serve the active
      // generation, so releasing the gate is the safe direction.
      return false;
    }
  }

  private scheduleNextQueuedWorkspaceAdmission(generation: number): void {
    if (!this.refreshIsCurrent(generation) || !this.started || this.shuttingDown || this.indexingWorkspaceId !== undefined) return;
    const nextWorkspaceId = this.queuedAdmissionWorkspaceIds.values().next().value as string | undefined;
    if (nextWorkspaceId === undefined) return;
    this.queuedAdmissionWorkspaceIds.delete(nextWorkspaceId);
    void this.refreshWorkspaceRoots(generation, nextWorkspaceId).then((result) => {
      if (!result.ok && result.error.details?.queueState === 'queued'
        && this.refreshIsCurrent(generation) && this.started && !this.shuttingDown) {
        this.queuedAdmissionWorkspaceIds.add(nextWorkspaceId);
      }
    }, () => {
      if (this.refreshIsCurrent(generation) && this.started && !this.shuttingDown) {
        this.queuedAdmissionWorkspaceIds.add(nextWorkspaceId);
      }
    });
  }

  /**
   * Remembers why an automatic admission ended so the next read reports the
   * provider's own reason instead of starting the same failing pass again
   * (issue #762). Cleared by a success, a verified skip or an explicit
   * `code_index`.
   */
  private recordAdmissionFailure(workspaceId: string, jobId: string, error: AppError): void {
    this.admissionFailures.set(workspaceId, {
      jobId,
      message: error.message,
      failedAt: Date.now(),
      ...(typeof error.details?.reason === 'string' ? { providerReason: error.details.reason } : {}),
    });
  }

  /**
   * Fails a read closed with the reason the last admission actually ended.
   * Returns `undefined` once the cooldown elapsed (or was never set), which is
   * the only path that may re-arm the pass.
   */
  private admissionFailureCooldown(workspaceId: string): Result<void> | undefined {
    const failure = this.admissionFailures.get(workspaceId);
    if (failure === undefined) return undefined;
    const retryAt = failure.failedAt + this.admissionFailureCooldownMs;
    if (Date.now() >= retryAt) {
      this.admissionFailures.delete(workspaceId);
      return undefined;
    }
    const failedAt = new Date(failure.failedAt).toISOString();
    const retryAfter = new Date(retryAt).toISOString();
    return err(appError(
      'CONFLICT',
      `Native Thai-RAG workspace ${workspaceId} admission failed at ${failedAt}: ${failure.message}; automatic retry at ${retryAfter}`,
      true,
      {
        reason: 'workspace-indexing-failed',
        workspaceId,
        jobId: failure.jobId,
        failedAt,
        retryAfter,
        ...(failure.providerReason === undefined ? {} : { providerReason: failure.providerReason }),
      },
    ));
  }

  /** Keeps the durable job row alive while a synchronous provider call is in flight (issue #445). */
  private async withJobHeartbeat<T>(
    jobId: string,
    ownerId: string,
    work: Promise<T>,
  ): Promise<T> {
    return runWithHeartbeat(
      work,
      this.options.indexJobHeartbeatMs ?? SYNC_CALL_HEARTBEAT_MS,
      () => this.jobs.recordHeartbeat(jobId, ownerId).catch(() => undefined),
    );
  }

  private async startWorkspaceAdmissionIndex(
    workspace: NativeThaiRagWorkspace,
    force: boolean,
    reindexReason: ThaiRagReindexReason,
    generation: number,
    sourcesRoot: string,
    workspaces: readonly NativeThaiRagWorkspace[],
    previousWorkspaces: readonly NativeThaiRagWorkspace[],
    previousRoots: ReadonlyMap<string, string>,
    previousRootIds: ReadonlyMap<string, string>,
    sourceIdentity?: WorkspaceSourceEvidenceIdentity,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<void>> {
    const ownerId = this.ownerId ?? '';
    const job = await this.jobs.create(workspace.id, force, ownerId, reindexReason);
    // #906: declared outside the monitor's `try` so its `finally` cannot touch
    // them in the temporal dead zone when an earlier await rejects.
    // An adopted pass proves the workspace is being built, not that the bytes
    // this read would skip came from our canonical claim, so the claim and the
    // snapshot verification stay unrecorded and a later admission re-proves
    // them.
    let adoptedStart = false;
    let adoptedProviderJobId: string | undefined;
    this.indexingWorkspaceId = workspace.id;
    this.workspaceIndexJobIds.set(workspace.id, job.jobId);
    const monitor = (async (): Promise<Result<void>> => {
      try {
        // #210 §13 (rollout step 5): an automatic admission generation is a
        // code_index request like any other, so it makes the same canonical
        // claim. The resolver's ordinary outcomes (absent, goal_unadmitted,
        // dirty, unsupported) keep indexing and only change what the ledger
        // records; a corrupt canonical store refuses the admission exactly as
        // it refuses a demand pass.
        // A clean checkout or an admitted Goal builds the fence by hashing
        // every manifest/view path, so this is the one admission step that can
        // outlast the stuck-job window on a large workspace. Beat while it
        // resolves: a concurrent admission check would otherwise reap this
        // healthy job as `owner-stuck-no-progress`, and the later completion
        // would be ignored because the store refuses a non-active row.
        const canonical = await this.withJobHeartbeat(job.jobId, ownerId, this.canonicalCodeIndexPlan({
          workspaceId: workspace.id,
          rootPath: path.resolve(workspace.realRootPath),
          ...(workspace.lifecycleKind === undefined ? {} : { lifecycleKind: workspace.lifecycleKind }),
          ...(workspace.goalId === undefined ? {} : { goalId: workspace.goalId }),
        }, [], trace));
        if (!canonical.ok) {
          await this.jobs.fail(job.jobId, canonical.error.message, ownerId);
          this.recordAdmissionFailure(workspace.id, job.jobId, canonical.error);
          await this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
          return canonical;
        }
        this.canonicalIndexRecords.set(job.jobId, canonical.value);
        const canonicalArgs = canonicalChildArgs(canonical.value);
        // #137: one suppression read per admission, shared by trial + delta.
        const admissionSuppressions = await this.secretSuppressionsForChild();
        const suppressionsArg = admissionSuppressions === undefined ? {} : {
          secret_suppressions: admissionSuppressions.map((s) => ({ path: s.path, kinds: [...s.kinds] })),
        };
        let indexed: Result<unknown>;
        // Issue #407 keeps its promise: a pass that actually started and then
        // terminalized already spent its provider work, so failing the read and
        // releasing the gate is the documented recovery and the next read may
        // re-admit at once. Only a refusal to start is cooled down (issue #762),
        // because that one re-arms cheaply and can loop unnoticed.
        let passTerminalized = false;
        // issue-202: trial-first — bounded foreground probe proves the
        // pipeline before full admission. Trial failure takes the same
        // fail-closed path below; pending stays set for a later retry.
        {
          const trial = await this.withJobHeartbeat(job.jobId, ownerId, this.retryStorageBusy(async () => (this.cancellableIndexJobs
            ? await this.callAdmissionWorker('code_index', {
              workspace_path: path.resolve(workspace.realRootPath),
              workspace_id: workspace.id,
              force: false,
              background: false,
              max_files: 3,
              vectors: this.codeIndexVectors,
              ...suppressionsArg,
              ...canonicalArgs,
            })
            : normalizeWorkerCallResult(
              'code_index',
              await this.indexSessions.call(SERVER_NAME, this.launchConfig!, 'code_index', {
                workspace_path: path.resolve(workspace.realRootPath),
                workspace_id: workspace.id,
                force: false,
                background: false,
                max_files: 3,
                vectors: this.codeIndexVectors,
                ...suppressionsArg,
                ...canonicalArgs,
              }),
            ))));
          if (!trial.ok) indexed = trial;
          else indexed = { ok: true as const, value: undefined };
          if (!trial.ok) {
            await this.jobs.fail(job.jobId, trial.error.message, ownerId);
            this.recordAdmissionFailure(workspace.id, job.jobId, trial.error);
            await this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
            // The trial error already carries the provider's classification.
            // Rebuilding it with a hard-coded `true` advertised an unmapped
            // terminal code as retryable on the path that starts indexing.
            return err(appError(
              'CONFLICT',
              `Native Thai-RAG reindex failed for workspace ${workspace.id}: ${trial.error.message}`,
              trial.error.recoverable,
              trial.error.details,
            ));
          }
        }
        if (this.cancellableIndexJobs) {
          // issue-202 T8: demand-first — trial already proved the pipeline,
          // so the remainder runs as background delta (never sync full
          // force, which fails at tail and blocks the pre-edit gate).
          const started = await this.retryStorageBusy(() => this.callAdmissionWorker('code_index', {
            workspace_path: path.resolve(workspace.realRootPath),
            workspace_id: workspace.id,
            force: false,
            background: true,
            mode: 'delta',
            vectors: this.codeIndexVectors,
            ...suppressionsArg,
            ...canonicalArgs,
          }));
          if (!started.ok) {
            // #906: a start that hit its call deadline carries no `job_id`, but
            // the provider may still be building. Adopt the pass it owns instead
            // of recording a terminal failure: that record is what makes the
            // next read re-arm a second, competing generation.
            const adopted = isCodeIndexCallTimeout(started.error)
              ? await this.withJobHeartbeat(
                job.jobId,
                ownerId,
                this.adoptTimedOutIndexStart(job.jobId, workspace.id, ownerId),
              )
              : undefined;
            if (adopted === undefined) {
              indexed = started;
            } else if (this.shuttingDown) {
              // Adoption is inference, not proof of ownership: the provider may
              // have refused our start (`indexing_conflict`) and the refusal is
              // what timed out. Never cancel a pass another owner may hold.
              indexed = err(appError('CONFLICT', 'Native Thai-RAG workspace indexing was interrupted during shutdown', true));
            } else {
              adoptedStart = true;
              adoptedProviderJobId = adopted;
              indexed = await this.waitForWorkspaceAdmissionIndex(job.jobId, adopted, workspace.id, ownerId);
              // Not `passTerminalized`: an adopted pass may still be building
              // and is not ours to cancel, so a failed follow keeps #762's
              // cooldown instead of re-arming at once.
            }
          } else {
            const providerJobId = nestedString(started.value, 'job_id');
            if (providerJobId === undefined) {
              indexed = err(appError('CONFLICT', 'Native Thai-RAG background index response omitted provider job_id', true, {
                reason: 'missing-provider-job-id',
              }));
            } else {
              await this.jobs.bindProviderJob(job.jobId, providerJobId, ownerId);
              if (this.shuttingDown) {
                await this.callAdmissionWorker('cancel_index', {
                  job_id: providerJobId,
                  workspace_id: workspace.id,
                }).catch(() => undefined);
                indexed = err(appError('CONFLICT', 'Native Thai-RAG workspace indexing was interrupted during shutdown', true));
              } else {
                indexed = await this.waitForWorkspaceAdmissionIndex(job.jobId, providerJobId, workspace.id, ownerId);
                passTerminalized = true;
              }
            }
          }
        } else {
          // issue-202 T8: demand-first — same treatment on the legacy
          // path: background delta instead of sync full force.
          const raw = await this.indexSessions.call(SERVER_NAME, this.launchConfig!, 'code_index', {
            workspace_path: path.resolve(workspace.realRootPath),
            workspace_id: workspace.id,
            force: false,
            background: true,
            mode: 'delta',
            vectors: this.codeIndexVectors,
            ...suppressionsArg,
            ...canonicalArgs,
          });
          indexed = normalizeWorkerCallResult('code_index', raw);
        }

        if (indexed.ok) {
          const bindingReason = adoptedStart
            ? undefined
            : await this.recordProviderGeneration(workspace.id, canonical.value, indexed.value);
          await this.jobs.complete(job.jobId, this.mergeCanonicalJobResult(job.jobId, indexed.value, bindingReason), ownerId);
        } else {
          await this.jobs.fail(job.jobId, indexed.error.message, ownerId);
          if (!passTerminalized) this.recordAdmissionFailure(workspace.id, job.jobId, indexed.error);
        }

        if (!this.refreshIsCurrent(generation) || !this.started || !indexed.ok) {
          await this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
          return indexed.ok
            ? ok(undefined)
            : err(appError(
              'CONFLICT',
              `Native Thai-RAG reindex failed for workspace ${workspace.id}: ${indexed.error.message}`,
              indexed.error.recoverable,
              indexed.error.details,
            ));
        }
        this.workspaceRoots.clear();
        this.workspaceRootIds.clear();
        this.workspaceMetadata.clear();
        for (const entry of workspaces) {
          const realRootPath = path.resolve(entry.realRootPath);
          this.workspaceRoots.set(entry.id, realRootPath);
          this.workspaceRootIds.set(realRootPath, entry.id);
          if (entry.rootPath !== undefined) this.workspaceRootIds.set(path.resolve(entry.rootPath), entry.id);
          this.workspaceMetadata.set(entry.id, {
            ...(entry.lifecycleKind === undefined ? {} : { lifecycleKind: entry.lifecycleKind }),
            ...(entry.goalId === undefined ? {} : { goalId: entry.goalId }),
          });
        }
        this.pendingReindexIds.delete(workspace.id);
        this.pendingReindexReasons.delete(workspace.id);
        this.admissionFailures.delete(workspace.id);
        // A legacy 1.0 provider returns from the background-start call before
        // the pass is terminal. Recording freshness there would authorize a
        // permanent skip while the pass may still fail or be running.
        if (this.cancellableIndexJobs && !adoptedStart) {
          await this.recordWorkspaceVerification(workspace.id, sourceIdentity, job.jobId, indexed.value, ownerId);
        }
        return ok(undefined);
      } catch (error: unknown) {
        await this.jobs.fail(job.jobId, errorMessage(error), ownerId).catch(() => undefined);
        this.recordAdmissionFailure(workspace.id, job.jobId, appError('CONFLICT', errorMessage(error), true));
        await this.restoreRefreshState(sourcesRoot, previousWorkspaces, previousRoots, previousRootIds);
        return err(appError('CONFLICT', `Native Thai-RAG reindex failed for workspace ${workspace.id}: ${errorMessage(error)}`, true));
      } finally {
        this.workspaceIndexJobIds.delete(workspace.id);
        const releasedAdmissionSlot = this.indexingWorkspaceId === workspace.id;
        if (releasedAdmissionSlot) this.indexingWorkspaceId = undefined;
        this.workspaceIndexMonitors.delete(job.jobId);
        // The terminal writes above already merged the admission's canonical
        // claim into the job ledger; keep only one entry per live admission.
        this.canonicalIndexRecords.delete(job.jobId);
        // The row is terminal now, so cancel paths skip it on status alone.
        if (adoptedProviderJobId !== undefined) this.adoptedProviderJobIds.delete(adoptedProviderJobId);
        if (releasedAdmissionSlot) this.scheduleNextQueuedWorkspaceAdmission(generation);
      }
    })();
    this.workspaceIndexMonitors.set(job.jobId, monitor);
    let timeout: NodeJS.Timeout | undefined;
    const completed = await Promise.race([
      monitor,
      new Promise<undefined>((resolve) => { timeout = setTimeout(() => resolve(undefined), Math.min(this.options.callTimeoutMs ?? INDEX_ADMISSION_WAIT_MS, INDEX_ADMISSION_WAIT_MS)); }),
    ]);
    if (timeout !== undefined) clearTimeout(timeout);
    if (completed !== undefined) return completed;
    return err(appError('CONFLICT', `Native Thai-RAG indexing started for workspace ${workspace.id}; retry after the index job completes`, true, {
      reason: 'workspace-indexing',
      workspaceId: workspace.id,
      jobId: job.jobId,
    }));
  }

  private async recordWorkspaceVerification(
    workspaceId: string,
    sourceIdentity: WorkspaceSourceEvidenceIdentity | undefined,
    jobId: string,
    result: unknown,
    ownerId: string,
  ): Promise<void> {
    if (sourceIdentity === undefined) return;
    const progress = nativeIndexProgress(result);
    const localJob = await this.jobs.get(jobId, ownerId, workspaceId).catch(() => null);
    const providerJobId = localJob?.providerJobId;
    // Without a provider job id there is no way to re-prove that the snapshot
    // is still usable after a restart. Recording would authorize a skip we
    // cannot justify, so leave the workspace unverified.
    if (providerJobId === undefined) return;
    const indexedFiles = progress?.indexedFiles ?? localJob?.indexedFiles ?? 0;
    const skippedFiles = progress?.skippedFiles ?? localJob?.skippedFiles ?? 0;
    const totalFiles = Math.max(progress?.totalFiles ?? localJob?.totalFiles ?? 0, indexedFiles + skippedFiles);
    const providerStatus = nestedString(result, 'status');
    const lexicalOnly = nestedValue(result, 'lexical_only') === true;
    const outcome = providerStatus === 'degraded' || lexicalOnly
      ? 'degraded' as const
      : indexedFiles > 0 ? 'changed' as const : 'unchanged' as const;
    const sourceSnapshotId = nestedString(result, 'source_snapshot_id');
    const generationId = nestedString(result, 'generation_id');
    // A synthetic, non-existent target keeps the proof read-only: pre-edit
    // overlay refresh has nothing to refresh, so probing cannot mutate the
    // index (a dirty package.json would otherwise trigger a one-file delta).
    const probeFilePath = '.unified-mpc-verification-probe';
    try {
      await this.verifications.record({
        workspaceId,
        sourceIdentity,
        outcome,
        ...(providerStatus === undefined ? {} : { providerStatus }),
        indexedFiles,
        skippedFiles,
        totalFiles,
        ...(sourceSnapshotId === undefined ? {} : { sourceSnapshotId }),
        ...(generationId === undefined ? {} : { generationId }),
        providerJobId,
        probeFilePath,
      });
    } catch {
      // Verification persistence is an optimization: a failed write must never
      // fail an admission that already published a usable generation.
    }
  }

  private async waitForWorkspaceAdmissionIndex(
    jobId: string,
    providerJobId: string,
    workspaceId: string,
    ownerId: string,
    restarts = 0,
  ): Promise<Result<unknown>> {
    let consecutiveStatusTimeouts = 0;
    while (!this.shuttingDown) {
      await delay(this.indexJobPollMs);
      if (this.shuttingDown) break;
      const local = await this.jobs.get(jobId, ownerId, workspaceId);
      if (local === null || (local.status !== 'running' && local.status !== 'cancelling')) {
        return err(appError('CONFLICT', `Native Thai-RAG admission index job is no longer active: ${jobId}`, true));
      }

      const status = await this.callAdmissionWorker(
        'index_status',
        { job_id: providerJobId, workspace_id: workspaceId },
        this.indexStatusTimeoutMs,
      );
      if (!status.ok) {
        // A timed-out read is not evidence that the provider-owned background
        // job failed. Keep the same providerJobId, dedicated stdio session, and
        // local running job instead of starting another full index generation.
        if (!isIndexStatusPollTimeout(status.error)) {
          // Issue #449: a provider-lost job (registry dropped on provider or
          // data-owner rebind) is restartable, not a dead workspace. Re-run
          // the delta on the same admission session and keep waiting.
          if (isLostProviderIndexJob(status.error) && restarts < PROVIDER_JOB_LOSS_RESTART_LIMIT) {
            const replacement = await this.restartIndexJobAfterProviderLoss(jobId, workspaceId, ownerId, 'admission');
            if (replacement !== undefined) {
              return this.waitForWorkspaceAdmissionIndex(jobId, replacement, workspaceId, ownerId, restarts + 1);
            }
          }
          return status;
        }
        consecutiveStatusTimeouts += 1;
        if (consecutiveStatusTimeouts >= this.indexStatusTimeoutCap) {
          // Issue #407: bound the read gate. A provider whose index_status
          // stays unreachable past the deadline must not hold admission reads
          // hostage: fire a non-blocking best-effort cancel, fail the local
          // job, and surface an actionable CONFLICT so the finally block in
          // the admission monitor releases the gate deterministically.
          // An adopted pass is not ours to cancel; fail the local row only.
          if (!this.adoptedProviderJobIds.has(providerJobId)) {
            const deadlineCancel = this.callAdmissionWorker(
              'cancel_index',
              { job_id: providerJobId, workspace_id: workspaceId },
              this.indexStatusTimeoutMs,
            );
            void deadlineCancel.catch(() => undefined);
          }
          return err(appError('CONFLICT', `Native Thai-RAG index_status stayed unreachable for ${this.indexStatusTimeoutCap} consecutive polls; workspace ${workspaceId} index job marked failed (index-status-unreachable)`, true, {
            reason: 'index-status-unreachable',
            workspaceId,
            providerJobId,
          }));
        }
        await delay(Math.min(5_000, 250 * (2 ** Math.min(consecutiveStatusTimeouts, 5))));
        continue;
      }
      consecutiveStatusTimeouts = 0;
      // Issue #445: a healthy poll proves the owner is alive even while the
      // embedding phase reports no file progress; keep the reaper off it.
      await this.jobs.recordHeartbeat(jobId, ownerId);
      const progress = nativeIndexProgress(status.value);
      const durable = progress === undefined ? undefined : durableIndexProgress(progress);
      if (durable !== undefined) {
        await this.jobs.recordProgress(jobId, durable, ownerId);
      }
      const remoteStatus = nestedString(status.value, 'status');
      if (remoteStatus !== undefined && NON_TERMINAL_INDEX_STATUSES.has(remoteStatus)) continue;
      if (remoteStatus === 'done') {
        const result = nestedValue(status.value, 'result') ?? status.value;
        const resultStatus = nestedString(result, 'status');
        const reportedErrors = nestedValue(result, 'errors');
        const failedPaths = isRecord(reportedErrors) ? Object.keys(reportedErrors) : [];
        if (resultStatus === 'cancelled') {
          await this.jobs.cancel(jobId, result, ownerId);
          return err(appError('CONFLICT', `Native Thai-RAG provider background index was cancelled: ${providerJobId}`, true));
        }
        if (failedPaths.length > 0 || (resultStatus !== undefined
          // python contract (issue-#329): 'degraded' is the expected terminal
          // status of a completed lexical-only default build; the channel
          // state carries the vector-coverage truth. File-level `errors` are
          // still rejected above, so degraded-with-errors keeps failing.
          && !['complete', 'completed', 'ok', 'done', 'success', 'degraded'].includes(resultStatus))) {
          const detail = nestedString(result, 'error') ?? nestedString(result, 'message')
            ?? (failedPaths.length > 0 ? `files with errors: ${failedPaths.slice(0, 3).join(', ')}`
              : `provider result status: ${resultStatus}`);
          return err(appError('CONFLICT', `Native Thai-RAG provider background index failed: ${detail}`, true));
        }
        return ok(result);
      }
      if (remoteStatus === 'cancelled') {
        await this.jobs.cancel(jobId, nestedValue(status.value, 'result') ?? status.value, ownerId);
        return err(appError('CONFLICT', `Native Thai-RAG admission index job was cancelled: ${jobId}`, true));
      }
      if (remoteStatus === 'error') {
        return err(appError('CONFLICT', nestedString(status.value, 'error') ?? 'Native Thai-RAG provider background index failed', true));
      }
      return err(appError('CONFLICT', `Native Thai-RAG provider returned unknown index status: ${remoteStatus ?? 'missing'}`, true));
    }
    return err(appError('CONFLICT', 'Native Thai-RAG workspace indexing stopped before completion', true));
  }

  /**
   * #906: a `code_index` call that hits its deadline carries no `job_id`, so
   * the id the provider assigned never reached this process. The provider does
   * publish the ids it is running (`health.components.active_jobs`), and
   * `index_status` echoes a job's own `workspace_id` while answering
   * `scope_denied` for a foreign one, so one probe per active id identifies the
   * pass this workspace owns. Returns `undefined` when nothing is adoptable, so
   * the caller keeps the terminal path and #762's cooldown parks the next read
   * instead of this function inventing a pass that does not exist.
   */
  private async adoptTimedOutIndexStart(jobId: string, workspaceId: string, ownerId: string): Promise<string | undefined> {
    // Deliberately not `refreshHealth()`: it enqueues on `workerQueue`, and this
    // runs inside the queued refresh, so it would wait on itself and only run
    // after the admission wait lapsed.
    const config = this.launchConfig;
    if (!this.started || config === undefined) return undefined;
    const raw = normalizeWorkerCallResult('health', await this.indexSessions.call(
      SERVER_NAME,
      config,
      'health',
      {},
      undefined,
      {},
      undefined,
      this.indexStatusTimeoutMs,
    ));
    if (!raw.ok) return undefined;
    const handshake = parseProviderHandshake(raw.value);
    if (!handshake.ok) return undefined;
    const activeJobs = handshake.value.components?.activeJobs ?? [];
    // A pass this process already mirrors belongs to another row; following it
    // twice would let two monitors complete or cancel one provider job. Read
    // the file, not the startup snapshot: another live runtime at the same data
    // root binds rows after this driver started.
    const boundElsewhere = new Set(
      (await this.jobs.reloadForRead())
        .filter((row) => row.status === 'running' || row.status === 'cancelling')
        .map((row) => row.providerJobId)
        .filter((id) => id !== undefined),
    );
    for (const candidate of activeJobs) {
      if (!isProviderOwnedIndexJobId(candidate)) continue;
      if (boundElsewhere.has(candidate)) continue;
      const status = await this.callAdmissionWorker('index_status', {
        job_id: candidate,
        workspace_id: workspaceId,
      }, this.indexStatusTimeoutMs);
      if (!status.ok) continue;
      const remoteStatus = nestedString(status.value, 'status');
      if (remoteStatus === undefined || !NON_TERMINAL_INDEX_STATUSES.has(remoteStatus)) continue;
      // Contract 1.1 guarantees the echo; a missing one is not evidence of
      // scope, so it fails closed here rather than adopting a foreign pass.
      if (nestedString(status.value, 'workspace_id') !== workspaceId) continue;
      const rebound = await this.jobs.bindProviderJob(jobId, candidate, ownerId);
      if (rebound === null) continue;
      // Adopted, not started: we may never cancel it. ponytail: memory only —
      // after a restart the row looks like any other, so cancel-on-stop
      // resumes; persist a marker on the row if that ever matters.
      this.adoptedProviderJobIds.add(candidate);
      return candidate;
    }
    return undefined;
  }

  private async restoreRefreshState(
    sourcesRoot: string,
    previousWorkspaces: readonly NativeThaiRagWorkspace[],
    previousRoots: ReadonlyMap<string, string>,
    previousRootIds: ReadonlyMap<string, string>,
  ): Promise<Result<void>> {
    const aliases = await syncWorkspaceSourceAliases(sourcesRoot, previousWorkspaces);
    if (!aliases.ok) {
      this.workspaceRoots.clear();
      this.workspaceRootIds.clear();
      return err(appError('CONFLICT', `Native Thai-RAG refresh could not restore aliases after shutdown: ${aliases.error.message}`, true));
    }
    this.workspaceRoots.clear();
    this.workspaceRootIds.clear();
    for (const [id, root] of previousRoots) this.workspaceRoots.set(id, root);
    for (const [root, id] of previousRootIds) this.workspaceRootIds.set(root, id);
    return ok(undefined);
  }

  /**
   * #770: a request-session deadline that undercuts the provider's own budget
   * kills a call the child was still willing to serve. The child is launched
   * with the data-owner budgets (see `thaiRagProviderLaunchEnv`): ordinary calls
   * may wait `THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT` for the serial data owner,
   * and the methods the provider lists as long-running — `pre_edit_context`
   * among them — may wait `THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT`. The driver
   * cannot see that per-method list, so the larger of the two wins, as does the
   * configured MCP deadline when it is larger still. Startup probes and status
   * polls keep their own short deadlines: they are how a wedged child is
   * detected, and waiting on the read budget there would only delay it.
   */
  private requestCallBudgetMs(): number {
    return Math.max(
      this.options.callTimeoutMs ?? 0,
      thaiRagReadCallBudgetMs(this.launchConfig?.env),
    );
  }

  private async callWorker(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    callTimeoutMs?: number,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const raw = await this.enqueueWorker(() => this.sessions.call(SERVER_NAME, this.launchConfig!, tool, args, signal, {}, budget, callTimeoutMs, trace));
    this.reportChildCallFailure(tool, raw);
    return normalizeWorkerCallResult(tool, raw);
  }

  /**
   * #766: a worker that dies mid-call reaches the client only as a generic
   * `INTERNAL_ERROR`, and the session manager answers the next call from a fresh
   * child. Recording the transport failure is the only way to tell a recovered
   * restart from a wedged provider afterwards.
   *
   * The direct `indexSessions.call` sites in the index monitors are deliberately
   * left out: a failed index call is already mirrored into the durable job
   * ledger with its reason, so the journal would only repeat it.
   */
  private reportChildCallFailure(tool: string, result: Result<unknown>): void {
    if (result.ok || this.diagnostics === undefined) return;
    // Only a transport failure is news. A deliberate cancel comes back as
    // PROCESS_TIMEOUT and a structured child refusal as CONFLICT/INVALID_INPUT.
    if (result.error.code !== 'INTERNAL_ERROR') return;
    // An index_status poll timeout is the documented busy-worker answer whose
    // job ledger row already carries the reason (#439), so repeating it in the
    // journal says nothing new. The exemption is scoped to that tool: the
    // matcher also accepts a timed-out tool-catalog refresh, which can surface
    // on any tool, and a steady-state read has no ledger row to fall back on
    // (issue #768).
    if (tool === 'index_status' && isIndexStatusPollTimeout(result.error)) return;
    // `sanitizeError` already collapsed whitespace and capped the length; keep
    // credentials out of the journal with the same redaction the tool boundary
    // uses for a diagnostic exception.
    const reason = redactDiagnosticText(result.error.message);
    try {
      this.diagnostics(`Unified-MPC Thai-RAG child call failed tool=${tool} code=${result.error.code} error=${reason}`);
    } catch {
      // Diagnostics must never change the safe application result.
    }
  }

  /**
   * Index calls use the dedicated index session: the provider has to wait for
   * the data owner to publish a generation, which can take minutes, and the
   * default request session timeout would abort the call long before that.
   */
  private async callIndexWorker(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    budget?: ResultBudget,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const raw = await this.enqueueWorker(() => this.indexSessions.call(SERVER_NAME, this.launchConfig!, tool, args, signal, {}, budget, undefined, trace));
    this.reportChildCallFailure(tool, raw);
    return normalizeWorkerCallResult(tool, raw);
  }

  private async callAdmissionWorker(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    callTimeoutMs?: number,
    trace?: ThaiRagTraceMetadata,
  ): Promise<Result<unknown>> {
    const raw = await this.indexSessions.call(SERVER_NAME, this.launchConfig!, tool, args, undefined, {}, undefined, callTimeoutMs, trace);
    this.reportChildCallFailure(tool, raw);
    return normalizeWorkerCallResult(tool, raw);
  }

  /**
   * Retry an index **start** that the provider rejected because another
   * session held the SQLite write lock. Only the start is retried: once the
   * provider admits the job, its own job id owns the work and a second start
   * would create a competing generation.
   */
  private async retryStorageBusy<T>(operation: () => Promise<Result<T>>, attempts = 4): Promise<Result<T>> {
    let result = await operation();
    for (let attempt = 1; attempt < attempts && !result.ok && isRetryableStorageBusy(result.error); attempt += 1) {
      await delay(Math.min(5_000, 250 * (2 ** attempt)));
      result = await operation();
    }
    return result;
  }

  private canonicalPreEditArgs(args: Readonly<Record<string, unknown>>): Result<Readonly<Record<string, unknown>>> {
    const workspaceValue = typeof args.workspace_id === 'string' ? args.workspace_id : '';
    const workspace = parseCanonicalWorkspaceId(workspaceValue);
    if (!workspace.ok) return workspace;
    const root = this.workspaceRoots.get(workspace.value);
    if (root === undefined) return err(appError('WORKSPACE_NOT_FOUND', `Thai-RAG workspace is not registered: ${workspace.value}`));
    if (typeof args.file_path !== 'string' || args.file_path.trim().length === 0) {
      return err(appError('INVALID_INPUT', 'Thai-RAG pre-edit file_path is required'));
    }
    const original = args.file_path.trim();
    const prefixed = `${workspace.value}/`;
    let relative = original.replaceAll('\\', '/');
    if (relative.startsWith(prefixed)) relative = relative.slice(prefixed.length);
    else if (path.isAbsolute(original)) relative = path.relative(root, path.resolve(original)).replaceAll('\\', '/');
    relative = relative.replace(/^\.\//, '');
    if (relative.length === 0 || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
      return err(appError('PERMISSION_DENIED', `Thai-RAG pre-edit path escapes canonical workspace ${workspace.value}`));
    }
    return ok({ ...args, workspace_id: workspace.value, file_path: `${workspace.value}/${relative}` });
  }

  private async refreshHealth(signal?: AbortSignal, trace?: ThaiRagTraceMetadata): Promise<Result<ThaiRagProviderDriverHealth>> {
    const config = this.launchConfig;
    if (!this.started || config === undefined) return err(appError('CONFLICT', 'Native Thai-RAG worker is not started', true));
    const boundedTrace = boundedThaiRagTraceMetadata(trace);
    const raw = normalizeWorkerCallResult('health', await this.enqueueWorker(() => this.sessions.call(
      SERVER_NAME,
      config,
      'health',
      {},
      signal,
      {},
      undefined,
      undefined,
      boundedTrace,
    )));
    if (!raw.ok) return raw;
    const handshake = parseProviderHandshake(raw.value);
    if (!handshake.ok) return handshake;
    const compatible = validateThaiRagHandshake(handshake.value, {
      embeddingIndexGeneration: this.expectedEmbeddingIndexGeneration,
      allowLegacyAdapter: handshake.value.legacyAdapter === THAI_RAG_PRODUCTION_BRIDGE,
      allowMissingPreprocessingVersion: true,
      ...embeddingCompatibility(handshake.value.contractVersion),
      allowedDegradedCapabilities: THAI_RAG_ALLOWED_DEGRADED_CAPABILITIES,
    });
    if (!compatible.ok) return compatible;
    if (handshake.value.components === undefined) {
      return err(appError('CONFLICT', 'Native Thai-RAG health response omitted structured component diagnostics', true, { reason: 'missing-health-components' }));
    }
    const activeJobs = await this.jobs.active(this.ownerId ?? '');
    const health: ThaiRagProviderDriverHealth = {
      indexJobContractVersion: handshake.value.indexJobContractVersion,
      ...handshake.value.components,
      capabilities: handshake.value.capabilities,
      workspaceScopeModel: handshake.value.workspaceScopeModel,
      embedding: handshake.value.embedding,
      contractVersion: handshake.value.contractVersion,
      ...(handshake.value.compatibilityRange === undefined ? {} : { compatibilityRange: handshake.value.compatibilityRange }),
      contractFingerprint: handshake.value.contractFingerprint,
      generation: handshake.value.generation,
      ...(handshake.value.revisionManifest === undefined ? {} : { revisionManifest: handshake.value.revisionManifest }),
      ...(handshake.value.expectedHashFence === undefined ? {} : { expectedHashFence: handshake.value.expectedHashFence }),
      ...(handshake.value.degradedReasons === undefined ? {} : { degradation: handshake.value.degradedReasons }),
      activeJobs: [...new Set([...handshake.value.components.activeJobs, ...activeJobs.map((job) => job.jobId)])],
    };
    this.lastHealth = health;
    this.lastHealthAt = Date.now();
    return ok(health);
  }

  private enqueueWorker<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.workerQueue.then(operation, operation);
    this.workerQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async withOperation<T>(operation: () => Promise<Result<T>>): Promise<Result<T>> {
    if (this.shuttingDown) return err(appError('CONFLICT', 'Native Thai-RAG worker is stopping', true));
    this.activeOperations += 1;
    try {
      return await operation();
    } finally {
      this.activeOperations -= 1;
      if (this.activeOperations === 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private waitForOperations(): Promise<void> {
    if (this.activeOperations === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private refreshIsCurrent(generation: number): boolean {
    return !this.stopRequested && generation === this.lifecycleGeneration;
  }
}

/**
 * #133 phase 4: ends the lane that holds the capability lease. The managers of
 * one driver share one capability factory, which allows a single live session,
 * so the lease sits on whichever lane connected last: every manager is asked,
 * and an id is only reported released when a lane (or a connect in flight) was
 * actually there. A release that found nothing is not a release.
 */
export async function releaseLaneAcrossManagers(
  managers: readonly McpSessionManager[],
  server: string,
): Promise<boolean> {
  let released = false;
  for (const manager of managers) {
    manager.unpin(server);
    if (await manager.dropServer(server)) released = true;
  }
  return released;
}

async function syncWorkspaceSourceAliases(
  sourcesRoot: string,
  workspaces: readonly NativeThaiRagWorkspace[],
  isCurrent: () => boolean = () => true,
): Promise<Result<readonly string[]>> {
  const expected = new Map(workspaces.map((workspace) => [workspace.id, path.resolve(workspace.realRootPath)]));
  const changed: Array<{ readonly alias: string; readonly previousTarget: string | null }> = [];
  const changedWorkspaceIds = new Set<string>();

  try {
    const entries = await readdir(sourcesRoot, { withFileTypes: true });
    if (!isCurrent()) return staleAliasResult(changed);
    for (const entry of entries) {
      if (!parseCanonicalWorkspaceId(entry.name).ok || expected.has(entry.name)) continue;
      const alias = path.join(sourcesRoot, entry.name);
      if (!isCurrent()) return staleAliasResult(changed);
      const metadata = await lstat(alias);
      if (!metadata.isSymbolicLink()) {
        if (!await rollbackWorkspaceAliases(changed)) return err(appError('CONFLICT', `Unable to restore Thai-RAG aliases after conflict: ${alias}`, true));
        return err(appError('CONFLICT', `Thai-RAG source alias path is occupied by a non-symlink: ${alias}`, true));
      }
      changed.push({ alias, previousTarget: await readlink(alias) });
      if (!isCurrent()) return staleAliasResult(changed);
      await unlink(alias);
    }

    for (const [workspaceId, target] of expected) {
      if (!isCurrent()) return staleAliasResult(changed);
      const alias = path.join(sourcesRoot, workspaceId);
      let existingTarget: string | null = null;
      try {
        const metadata = await lstat(alias);
        if (!metadata.isSymbolicLink()) {
          if (!await rollbackWorkspaceAliases(changed)) return err(appError('CONFLICT', `Unable to restore Thai-RAG aliases after conflict: ${alias}`, true));
          return err(appError('CONFLICT', `Thai-RAG source alias path is occupied by a non-symlink: ${alias}`, true));
        }
        existingTarget = await readlink(alias);
      } catch (error: unknown) {
        if (!isNodeError(error, 'ENOENT')) throw error;
      }

      if (existingTarget !== null && path.resolve(path.dirname(alias), existingTarget) === target) continue;
      if (existingTarget !== null) {
        changed.push({ alias, previousTarget: existingTarget });
        if (!isCurrent()) return staleAliasResult(changed);
        await unlink(alias);
        changedWorkspaceIds.add(workspaceId);
      } else {
        changed.push({ alias, previousTarget: null });
        changedWorkspaceIds.add(workspaceId);
      }
      if (!isCurrent()) return staleAliasResult(changed);
      await symlink(target, alias, 'dir');
    }
    return ok([...changedWorkspaceIds]);
  } catch (error: unknown) {
    if (!await rollbackWorkspaceAliases(changed)) return err(appError('CONFLICT', `Unable to restore Thai-RAG aliases after refresh failure: ${errorMessage(error)}`, true));
    return err(appError('INTERNAL_ERROR', `Unable to refresh Thai-RAG workspace aliases: ${errorMessage(error)}`, true));
  }
}

async function staleAliasResult(changed: readonly { readonly alias: string; readonly previousTarget: string | null }[]): Promise<Result<readonly string[]>> {
  if (!await rollbackWorkspaceAliases(changed)) return err(appError('CONFLICT', 'Unable to restore stale Thai-RAG aliases after lifecycle invalidation', true));
  return ok([]);
}

async function rollbackWorkspaceAliases(changed: readonly { readonly alias: string; readonly previousTarget: string | null }[]): Promise<boolean> {
  let restored = true;
  for (const { alias, previousTarget } of [...changed].reverse()) {
    try {
      await rm(alias, { force: true, recursive: true });
      if (previousTarget !== null) await symlink(previousTarget, alias, 'dir');
    } catch {
      restored = false;
    }
  }
  return restored;
}

/**
 * `index_status` is read over the same worker session that runs the embedding
 * batch, so a busy index starves the poll instead of failing it. A timed-out
 * read therefore keeps the provider job (issues #407, #439); every other
 * worker error still fails the job.
 */
/**
 * Provider index statuses that mean "still in progress". The python provider
 * answers `queued` between job admission and the first runner step (#441), so a
 * monitor that accepted only `running` failed a healthy job on its first poll.
 */
const NON_TERMINAL_INDEX_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'pending',
  'running',
  'cancelling',
]);

/**
 * The provider keeps its index job registry in memory and only prunes
 * terminal rows, so a mirrored job can disappear when the provider process or
 * its data owner re-binds. Its contract for that case is "re-run code_index",
 * which makes a lost job a restart instead of a permanent workspace failure
 * (issue #449). The bound stops a provider that keeps dropping its registry
 * from restarting the generation forever.
 */
const PROVIDER_JOB_LOSS_RESTART_LIMIT = 3;

function isLostProviderIndexJob(error: {
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}): boolean {
  if (error.details?.providerReason === 'provider_restart_or_retention_expiry') return true;
  return /index job is unknown/i.test(error.message);
}

/**
 * True for a provider-side index job id (`idx_<token>`). Mirrored jobs are
 * `idx_umcp_<token>`, so the store can never hold one of these; that is what
 * makes forwarding a cancellation to the provider safe (issue #445).
 */
function isProviderOwnedIndexJobId(jobId: string): boolean {
  return /^idx_(?!umcp_)[0-9a-z]{6,}$/i.test(jobId);
}

function isIndexStatusPollTimeout(error: { readonly code: string; readonly message: string }): boolean {
  if (error.code !== 'INTERNAL_ERROR') return false;
  if (error.message.startsWith('Timed out refreshing tool catalog for ')) return true;
  return error.message.startsWith('Timed out calling ') && error.message.endsWith('/index_status');
}

/**
 * #906: a `code_index` call that ran out of deadline says nothing about the
 * pass the provider already accepted — only that the answer never arrived.
 * Terminal admission failures (a typed refusal, a lost registry entry) keep
 * their own classification and are not matched here.
 */
function isCodeIndexCallTimeout(error: { readonly code: string; readonly message: string }): boolean {
  if (error.code !== 'INTERNAL_ERROR') return false;
  return error.message.startsWith('Timed out calling ') && error.message.endsWith('/code_index');
}

function parseProviderHandshake(value: unknown): Result<ThaiRagProviderHandshake> {
  // `structuredContent` / `content[0].text` is an MCP transport detail. The
  // payload reader is shared with the vendored provider-contract corpus.
  return parseThaiRagHandshakePayload(normalizeWorkerPayload(value));
}

function embeddingCompatibility(contractVersion: string): {
  readonly expectedEmbeddingProfile?: string;
  readonly expectedEmbeddingModel?: string;
  readonly expectedPreprocessingVersion?: string;
} {
  const compatibility = THAI_RAG_EMBEDDING_COMPATIBILITY[contractVersion as keyof typeof THAI_RAG_EMBEDDING_COMPATIBILITY];
  if (compatibility === undefined) return {};
  if ('preprocessingVersion' in compatibility) {
    return { expectedEmbeddingProfile: compatibility.profile, expectedEmbeddingModel: compatibility.model, expectedPreprocessingVersion: compatibility.preprocessingVersion };
  }
  return { expectedEmbeddingProfile: compatibility.profile, expectedEmbeddingModel: compatibility.model };
}

function canonicalRecordFields(record: CanonicalIndexRecord): Record<string, unknown> {
  return {
    canonical_binding: record.binding,
    canonical_fence: record.fence,
    ...(record.bindingReason === undefined ? {} : { canonical_binding_reason: record.bindingReason }),
  };
}

/**
 * Attach the release reason to the record that is merged into the result. A
 * record that already explains itself keeps its own reason: the only release
 * this adds is a `bound` request whose publication the handoff refused, and a
 * `bound` record carries no reason to overwrite.
 */
function withBindingReason(record: CanonicalIndexRecord, reason: string | undefined): CanonicalIndexRecord {
  if (reason === undefined || record.bindingReason !== undefined) return record;
  return { ...record, bindingReason: reason };
}

/**
 * The provider's exact input fields (#210 §13). `canonical_binding` and
 * `canonical_fence` stay Unified-side: the child refuses unknown fields.
 */
function canonicalChildArgs(plan: CanonicalIndexPlan): Record<string, unknown> {
  return {
    ...(plan.sourceIdentity === undefined ? {} : { source_identity: plan.sourceIdentity }),
    ...(plan.expectedPaths === undefined ? {} : { expected_paths: plan.expectedPaths }),
    ...(plan.deletedPaths === undefined ? {} : { deleted_paths: plan.deletedPaths }),
  };
}

/**
 * Add the binding record to whatever shape the child answered without
 * replacing its envelope: the provider answers `{content, structuredContent}`,
 * and callers read through `nestedValue`.
 */
function mergeCanonicalIndexRecord(value: unknown, record: CanonicalIndexRecord): unknown {
  const fields = canonicalRecordFields(record);
  if (!isRecord(value)) return value;
  if (isRecord(value.structuredContent)) {
    return { ...value, structuredContent: { ...value.structuredContent, ...fields } };
  }
  if (Array.isArray(value.content)) {
    const [first, ...rest] = value.content;
    if (isRecord(first) && typeof first.text === 'string') {
      try {
        const parsed: unknown = JSON.parse(first.text);
        if (isRecord(parsed)) {
          return { ...value, content: [{ ...first, text: JSON.stringify({ ...parsed, ...fields }) }, ...rest] };
        }
      } catch {
        // Not JSON: the binding still belongs on the envelope.
      }
    }
  }
  return { ...value, ...fields };
}

function canonicalSourceInvalid(error: unknown): Result<never> {
  return err(appError(
    'INTERNAL_ERROR',
    `Native Thai-RAG canonical source is invalid: ${errorMessage(error)}`,
    false,
    { reason: 'canonical_source_invalid' },
  ));
}

function normalizeWorkerCallResult(tool: string, result: Result<unknown>): Result<unknown> {
  if (!result.ok) return result;
  const structuredError = structuredProviderError(result.value);
  if (structuredError !== undefined) {
    // Contract v1 makes an unknown ErrorCode terminal unless the envelope marks
    // it retryable, so the flag decides; an unmapped code never guesses. Known
    // codes keep the classification they had before the vocabulary became open.
    const knownCode = isThaiRagProviderErrorCode(structuredError.code);
    return err(appError(
      mapThaiRagProviderErrorCode(structuredError.code),
      `Native Thai-RAG ${tool} failed: ${structuredError.message}`,
      knownCode || structuredError.retryable,
      {
        reason: structuredError.code,
        providerStatus: structuredError.status,
        // The provider's own retry classification must survive this mapping:
        // dropping it makes a contended write look terminal to the caller.
        ...(structuredError.retryable ? { retryable: 1 } : {}),
        ...(knownCode ? {} : { unmappedProviderCode: 1 }),
        ...(structuredError.reason === undefined ? {} : { providerReason: structuredError.reason }),
      },
    ));
  }
  const text = toolResultText(result.value)?.trim();
  return text !== undefined && /^(?:❌\s*)?Error\b/i.test(text)
    ? err(appError('CONFLICT', `Native Thai-RAG ${tool} failed: ${text}`, true))
    : result;
}

function structuredProviderError(value: unknown): {
  readonly code: string;
  readonly message: string;
  readonly status: string;
  readonly retryable: boolean;
  readonly reason?: string;
} | undefined {
  const payload = normalizeWorkerPayload(value);
  if (!isRecord(payload)) return undefined;
  const data = isRecord(payload.data) ? payload.data : payload;
  if (!Array.isArray(data.errors) || data.errors.length === 0 || !isRecord(data.errors[0])) return undefined;
  const error = data.errors[0];
  if (typeof error.code !== 'string' || typeof error.message !== 'string') return undefined;
  const details = isRecord(error.details) ? error.details : {};
  return {
    code: error.code,
    message: error.message,
    status: typeof data.status === 'string' ? data.status : 'unavailable',
    retryable: details.retryable === true,
    ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
  };
}

/**
 * A provider-owner SQLite write is single-writer: a code_index start that
 * arrives while another session is committing answers `database is locked`
 * and marks itself retryable. The start is idempotent until the provider
 * admits a job, so retrying is correct; failing it abandons the workspace's
 * generation and restarts the whole build (issue #445 churn).
 */
function isRetryableStorageBusy(error: { readonly details?: Readonly<Record<string, unknown>> }): boolean {
  return error.details?.providerReason === 'sqlite_busy';
}

function normalizeWorkerPayload(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (isRecord(value.structuredContent)) return value.structuredContent;
  if (!Array.isArray(value.content)) return value;
  const first = value.content[0];
  if (!isRecord(first) || typeof first.text !== 'string') return value;
  try {
    const parsed: unknown = JSON.parse(first.text);
    return isRecord(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

function toolResultText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (isRecord(value.structuredContent) && typeof value.structuredContent.result === 'string') return value.structuredContent.result;
  if (!Array.isArray(value.content) || value.content.length === 0) return undefined;
  const first = value.content[0];
  return isRecord(first) && typeof first.text === 'string' ? first.text : undefined;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function nestedValue(value: unknown, key: string, depth = 0): unknown {
  if (depth > 5) return undefined;
  const current = depth === 0 ? normalizeWorkerPayload(value) : value;
  if (!isRecord(current)) return undefined;
  if (isRecord(current.data)) {
    const nested = nestedValue(current.data, key, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (isRecord(current.structuredContent)) {
    const nested = nestedValue(current.structuredContent, key, depth + 1);
    if (nested !== undefined) return nested;
  }
  // Own properties describe the envelope; `result` is the terminal provider
  // payload. Check the current object first so an envelope status (`done`) is
  // never shadowed by a result status (`complete`).
  if (Object.hasOwn(current, key)) return current[key];
  if (isRecord(current.result)) {
    const nested = nestedValue(current.result, key, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * The plan fields this decision reads. A structural subset of the driver's plan,
 * so the identity test can exercise the fence ceiling without a 10 001-file
 * workspace.
 */
export interface IndexHandoffPlanView {
  readonly sourceIdentity?: CanonicalSourceIdentity;
  readonly expectedPaths?: Readonly<Record<string, string>>;
  readonly deletedPaths?: readonly string[];
}

/**
 * True when the publication may be bound to the manifest this request handed
 * off: either it echoed no identity (a lexical-only core, which the contract
 * allows) or the versioned handoff contract accepts the echoed identity against
 * the fence the adapter actually sent.
 *
 * The request is rebuilt from the canonical plan because that is the exact
 * identity and fence the child received; the provider's `generation_id` is its
 * own opaque name and is recorded, never compared.
 *
 * A tree too large to fence (above `MAX_REPORTED_PATHS`) or a path spelling the
 * contract refuses means the request cannot be built, which says nothing about
 * what the provider echoed. That case falls back to the identity alone instead
 * of releasing the row: the fence is an optional extra check, while the identity
 * is what the ledger records, and dropping a truthful row would lose the
 * manifest retention the ledger exists for.
 */
export function publicationTiesToPlan(plan: IndexHandoffPlanView, result: unknown): boolean {
  const publishedIdentity = nestedValue(result, 'source_identity');
  if (publishedIdentity === undefined || publishedIdentity === null) return true;
  const identity = plan.sourceIdentity;
  if (identity === undefined) return true;
  const request = buildIndexHandoffRequest({
    identity,
    fingerprints: Object.entries(plan.expectedPaths ?? {}).map(([filePath, fingerprint]) => ({
      path: filePath,
      fingerprint: `sha256:${fingerprint}`,
    })),
    ...(plan.deletedPaths === undefined ? {} : { deletedPaths: plan.deletedPaths }),
  });
  if (!request.ok) {
    const identityOnly = buildIndexHandoffRequest({ identity, fingerprints: [], deletedPaths: [] });
    if (!identityOnly.ok) return false;
    return verifyIndexHandoffPublication(identityOnly.value, {
      generation_id: nestedValue(result, 'generation_id'),
      source_identity: publishedIdentity,
      cancelled: nestedValue(result, 'cancelled'),
    }).ok;
  }
  return verifyIndexHandoffPublication(request.value, {
    generation_id: nestedValue(result, 'generation_id'),
    source_identity: publishedIdentity,
    deleted_paths: nestedValue(result, 'deleted_paths'),
    unfenced_paths: nestedValue(result, 'unfenced_paths'),
    cancelled: nestedValue(result, 'cancelled'),
  }).ok;
}

interface NativeIndexProgress {
  readonly indexedFiles: number;
  readonly skippedFiles?: number;
  readonly totalFiles?: number;
  readonly cacheHitFiles?: number;
  readonly cacheHitChunks?: number;
  readonly cacheMissFiles?: number;
  readonly cacheMissChunks?: number;
  readonly newEmbeddedFiles?: number;
  readonly newEmbeddedChunks?: number;
  readonly cacheMissReasons?: Readonly<Record<string, number>>;
}

/**
 * A durable progress row needs the skipped counter; the store derives the total
 * from the counters it stores. The reader itself never invents one, so a
 * provider payload that reports no total stays unknown on the read path.
 */
function durableIndexProgress(progress: NativeIndexProgress): ThaiRagIndexJobProgress | undefined {
  if (progress.skippedFiles === undefined) return undefined;
  return {
    ...progress,
    skippedFiles: progress.skippedFiles,
    totalFiles: progress.totalFiles ?? progress.indexedFiles + progress.skippedFiles,
  };
}

function nativeIndexProgress(value: unknown): NativeIndexProgress | undefined {
  const valid = (number: unknown): number is number =>
    typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 && number <= 100_000_000;
  // The provider reports final counters as `indexed`/`skipped` inside the
  // terminal result, while progress envelopes use `indexed_files`. Accept both
  // so the durable job never records 0 for a pass that actually indexed files.
  const indexedFiles = nestedValue(value, 'indexed_files') ?? nestedValue(value, 'indexed');
  if (!valid(indexedFiles)) return undefined;
  // `index_status_data` pins `indexed_files` but not `skipped_files` or
  // `total_files`: a terminal state such as `cancelled` may report only what it
  // indexed. An absent counter stays absent — the CLI/UI treat "not reported"
  // as unknown, and defaulting it to 0 would claim a measurement nobody made.
  const reportedSkipped = nestedValue(value, 'skipped_files') ?? nestedValue(value, 'skipped');
  if (reportedSkipped !== undefined && !valid(reportedSkipped)) return undefined;
  const reportedTotal = nestedValue(value, 'total_files');
  if (reportedTotal !== undefined && !valid(reportedTotal)) return undefined;
  const skippedFiles = reportedSkipped;
  const totalFiles = reportedTotal;
  // A reported total still bounds the pass even when the skipped counter is
  // missing, so a payload that indexed more files than it claims to contain is
  // rejected instead of published as `indexed > total`.
  if (totalFiles !== undefined && indexedFiles + (skippedFiles ?? 0) > totalFiles) {
    return undefined;
  }
  const base = {
    indexedFiles,
    ...(skippedFiles === undefined ? {} : { skippedFiles }),
    ...(totalFiles === undefined ? {} : { totalFiles }),
  };

  const cacheHitFiles = nestedValue(value, 'cache_hit_files');
  const cacheHitChunks = nestedValue(value, 'cache_hit_chunks');
  const cacheMissFiles = nestedValue(value, 'cache_miss_files');
  const cacheMissChunks = nestedValue(value, 'cache_miss_chunks');
  const newEmbeddedFiles = nestedValue(value, 'new_embedded_files');
  const newEmbeddedChunks = nestedValue(value, 'new_embedded_chunks');
  const cacheMissReasonsValue = nestedValue(value, 'cache_miss_reasons');
  const cacheValues = [
    cacheHitFiles, cacheHitChunks, cacheMissFiles, cacheMissChunks,
    newEmbeddedFiles, newEmbeddedChunks,
  ];
  const hasAnyCacheMetric = cacheValues.some((entry) => entry !== undefined)
    || cacheMissReasonsValue !== undefined;
  if (!hasAnyCacheMetric) return base;
  if (cacheValues.some((entry) => !valid(entry))
    || !isRecord(cacheMissReasonsValue)) return base;
  const cacheMissReasons: Record<string, number> = {};
  for (const [reason, count] of Object.entries(cacheMissReasonsValue)) {
    if (reason.trim().length === 0 || !valid(count)) return base;
    cacheMissReasons[reason] = count;
  }
  // Cache metrics are validated against the total; without a reported or
  // derivable total there is no denominator, so keep the counters unknown.
  if (totalFiles === undefined) return base;
  if ((cacheHitFiles as number) + (cacheMissFiles as number) > totalFiles
    || (newEmbeddedFiles as number) > (cacheMissFiles as number)
    || (newEmbeddedChunks as number) > (cacheMissChunks as number)) return base;
  return {
    ...base,
    cacheHitFiles: cacheHitFiles as number,
    cacheHitChunks: cacheHitChunks as number,
    cacheMissFiles: cacheMissFiles as number,
    cacheMissChunks: cacheMissChunks as number,
    newEmbeddedFiles: newEmbeddedFiles as number,
    newEmbeddedChunks: newEmbeddedChunks as number,
    cacheMissReasons,
  };
}

function nestedString(value: unknown, key: string): string | undefined {
  const nested = nestedValue(value, key);
  return typeof nested === 'string' && nested.trim().length > 0 ? nested.trim() : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown, code: string): value is NodeJS.ErrnoException {
  return value instanceof Error && 'code' in value && value.code === code;
}
