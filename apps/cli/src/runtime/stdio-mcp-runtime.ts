import fs from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  AgentSwarmService,
  ApprovalRequestService,
  combineApprovalLifecycleEventSinks,
  createApprovalAuditEventSink,
  createApprovalRuntimeEventSink,
  CheckpointService,
  CodexService,
  ContextBrokerService,
  FileService,
  GitService,
  AutomaticMergeReconciliationService,
  GuardedMergeService,
  MergeReconciliationService,
  ObservedMergeReconciliationService,
  GoalContinuationService,
  GoalRequestCancellationService,
  GoalTaskCancellationService,
  GoalMutationFenceService,
  GoalRuntimeControlPlaneService,
  GoalRuntimeReconciliationService,
  GoalWorkspaceService,
  GoalWorkspaceTruthReader,
  isLiveApprovalGoalStatus,
  ManagedResourceRecoveryService,
  ScheduledContinuationService,
  HeavyJobQueueRecoveryService,
  ProcessService,
  ProjectService,
  ProjectSnapshotService,
  SearchService,
  WorkspaceInfoService,
  WorkspaceSelectionService,
  JsonWorkspaceIndexStore,
  WorkspaceIndexService,
  WorkspaceQueryService,
  ToolAvailabilityService,
  type FileActor,
  type GoalRelocationHostFence,
  GoalWorkspaceCustodyAttestationService,
  GoalWorkspaceRelocationOrchestrator,
  type GoalRelocationCustodyPin,
  GoalWorkspaceRetentionEvidenceSealingService,
  createGoalWorktreeReconciliationPort,
  createWorkspaceResumeSnapshotReader,
  type GoalCanonicalAdmissionOutcome,
  type GoalWorktreeClassificationReport,
} from '@unified-mpc/application';
import { GitAdapter, type GitPublishCredentialDeployment } from '@unified-mpc/git';
import { AuditService, decodeActivityTargetReference } from '@unified-mpc/audit';
import {
  createPlatformCapabilitySet,
  type LocalCapabilityService,
  type ShellCapabilityBackend,
} from '@unified-mpc/capabilities';
import {
  composeStructuralQueryReport,
  indexStructuralWorkspace,
  parseSecretSuppressionsSetting,
  isCanonicalSourcePath,
  runStructuralQuery,
  structuralGenerationId,
  type SecretSuppression,
  type StructuralQueryRequest,
  type StructuralQueryReport,
} from '@unified-mpc/code-intelligence';
import { ALLOW_AI_DELETE_SETTING_KEY, DESTRUCTIVE_AUTO_APPROVAL_SETTING_KEY, DEFAULT_CODEX_TOOLS_ENABLED, DEFAULT_MCP_CALL_TIMEOUT_MS, DEFAULT_MCP_IDLE_TIMEOUT_MS, DEFAULT_PROCESS_TIMEOUT_MS, DEFAULT_MCP_POLL_WAIT_SECONDS, DEFAULT_PONYTAIL_MODE, DEFAULT_SHELL_SYNCHRONOUS_WAIT_SECONDS, MAX_CONFIGURABLE_WAIT_SECONDS, MIN_CONFIGURABLE_WAIT_SECONDS, USER_SETTING_KEYS, parseBooleanSetting, parseCustomPermissionSettings, parseDestructiveAutoApprovalPolicy, parseIntegerSetting, parsePathList, parsePonytailMode, parseStringRecordSetting, type DestructiveAutoApprovalPolicy, type PonytailMode } from '@unified-mpc/shared';
import {
  EXTENSIONS_SETTINGS_KEY,
  IdeSyncService,
  InstallerService,
  createLocalExtensionsService,
  ensureExtensionsSettingsMigrated,
  parseExtensionsSettings,
  type ExtensionsService,
  type ManagedPolicyRepairReport,
} from '@unified-mpc/extensions';
import { ActivityTracker, RuntimeGoalManagedTaskStateReader, SharedActivitySnapshotLease, activityLogMaxBytes, composeActivitySinks, createFileActivitySink, createGoalWorktreeLedgerReader, currentSharedActivityOwner, DIRECT_PROCESS_TOOLS, isAgentSwarmTool, isCodexTaskTool, isDirectProcessTool, isDurableTaskTool, isWrappedProcessTool, WRAPPED_PROCESS_TOOLS, mcpActivityLogPath, recordResourceAdmissionTrace, type ActivitySink, type ActivitySinkEvent, type ApprovalExecutionPort, type ApprovalRequestCreationPort, type McpApplicationServices, type WorkspaceScope, type WorkspaceScopeUnavailable } from '@unified-mpc/mcp-server';
import { permissionProfiles, type PermissionProfile, type PermissionProfileName } from '@unified-mpc/permissions';
import {
  ThaiRagIndexJobStore,
  ThaiRagProviderCoordinator,
  THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
  boundedThaiRagTraceMetadata,
  resolveThaiRagProviderRoot,
  type ThaiRagProviderDriver,
  type ThaiRagTraceMetadata,
} from '@unified-mpc/thai-rag';
import {
  AesGcmCheckpointCipher,
  SecretToolSecretStore,
  SqliteAgentSwarmRepository,
  SqliteApprovalRequestRepository,
  SqliteAuditRepository,
  SqliteCheckpointRepository,
  SqliteContextBrokerSnapshotRepository,
  SqliteDatabase,
  SqliteGoalRepository,
  SqliteGoalRelocationApprovalRepository,
  SqliteGoalWorkspaceRetentionCustodyRepository,
  SqliteGoalWorkspaceRetentionEvidenceRepository,
  SqliteGoalWorkspaceTransferRepository,
  SqliteGoalRuntimeEventRepository,
  SqliteGoalRuntimeSnapshotRepository,
  SqliteHeavyJobQueueRepository,
  SqliteManagedResourceBindingRepository,
  SqliteMergeReconciliationRepository,
  SqliteMergeVerificationAttemptRepository,
  SqliteMergeVerificationReceiptRepository,
  SqlitePublishApprovalRepository,
  SqlitePublishCredentialRepository,
  SqliteDeferredHandleRepository,
  SqliteSettingsRepository,
  SqliteStructuralRecordStore,
  SqliteWorkspaceJournalRepository,
  SqliteWorkspaceRepository,
  assertStorageIdentitySafe,
  DEFERRED_CLOSURE_OPERATION_KINDS,
} from '@unified-mpc/storage';
import { ArtifactQuarantineStore, CanonicalManifestStore, CanonicalRefStore, GcLeaseStore, GoalOverlayStore, IndexJobLedger, ProviderGenerationLedger, RevisionPinRegistry, SecretPolicy, WorkspacePathGuard, WorkspaceService, boundCanonicalStatusReport, canonicalRevisionList, canonicalStatus, gcStatus, isHostPathWithin, pinGoalBaseAtCommit, sharedProcessResourceAdmissionController, type Workspace } from '@unified-mpc/workspace';
import { appError, createAsyncOtlpExporter, createOtlpHttpExporter, createTraceProjection, err, ok, parseTraceparent, type GoalRecord, type RepositoryMergePolicy, type Result, type TraceProjection, type WorkspaceAdmissionReceipt, type WorkspaceSourceEvidenceIdentity } from '@unified-mpc/domain';
import {
  DEFAULT_INDEX_STATUS_TIMEOUT_MS,
  DEFAULT_INDEX_STATUS_TIMEOUT_POLLS,
  NativeThaiRagProviderDriver,
  codeIndexVectorsFromEnv,
  indexCallTimeoutFromEnv,
  type NativeThaiRagWorkspace,
} from './native-thai-rag-provider.js';
import { THAI_RAG_WORKER_ID, wireThaiRagCapability } from './capability-pressure.js';
import { createStrictThaiRagGoalAdmissionProvider } from './native-thai-rag-goal-admission.js';
import { DEFAULT_THAI_RAG_CONNECT_BUDGET_SECONDS, DEFAULT_THAI_RAG_RESPONSE_BUDGET_SECONDS } from './thai-rag-call-budget.js';
import { createActivityRecordErrorSink } from './diagnostic-sink.js';
import { closeJudgedDeferredCalls, settleRememberedCalls } from './deferred-journal-closure.js';
import {
  createDeferredClosureAuthority,
  type DeferredClosureAuthority,
} from './deferred-closure-authority.js';
import { resolveGoalBaseBranch, resolveGoalRepositoryIds } from './canonical-git-source.js';
import { CrossProcessWorkspaceAuthorityWatcher, LocalWorkspaceAuthorityEpoch } from './workspace-authority-epoch.js';
import { StrictWorkspaceRepository } from './strict-workspace-repository.js';
import {
  createBuiltinGuardedMergeDispatchPort,
  createGitHubMergeApi,
  createGuardedMergeDispatchPort,
  resolveGuardedMergeProviderServer,
  type GitHubMergeApi,
} from './guarded-merge-provider.js';
import { createGitHubApiReader, createGitHubMergeObservationPort, type GitHubApiReader } from './github-merge-observer.js';
import { createAuthoritativeMergeSubjectSource } from './github-pull-request-subject.js';
import { canonicalRefForBranch, createCanonicalMergeAdvance } from './canonical-merge-advance.js';
import { createMergeVerificationRunPort } from './merge-verification-runner.js';
import { createMergeGateCommandRunner } from './merge-gate-capability.js';
import { createMergeVerificationStatusPort } from './merge-verification-status.js';
import { projectIndexJobHistory } from './index-job-history-projection.js';
import { createRuntimePromotionTaskReconciliation } from './runtime-promotion-task-reconciliation.js';
import {
  createShellHeavyAdmissionPort,
  resolveShellHeavyAdmissionPerWorkspaceLimit,
} from './shell-heavy-admission.js';
import {
  createGitHubClosedPullRequestFeed,
  createSettingsMergeReconciliationPollStateStore,
  GitHubMergeReconciliationPoller,
} from './github-merge-reconciliation-poller.js';
import { parseRepositoryMergePoliciesSetting, parseRepositoryMergePolicySetting } from './merge-policy-settings.js';
import { startPublishCredentialSweep } from './publish-credential-sweep.js';
import { resolvePublishCredentialDeployment } from '../commands/publish-credential.js';
import { createApprovalBrokerCreationPort, createApprovalBrokerExecutionPort } from '../commands/approvals-broker.js';
import { DEFAULT_STRUCTURAL_REF } from '../commands/code-intelligence.js';
import { resolveStructuralIdentity } from './structural-identity.js';
import { structuralHolderForWorkspace } from './structural-holder.js';
import { structuralOverlayDelta, type ResolvedStructuralOverlayDelta } from './structural-overlay-delta.js';
import { runStructuralImpact } from './structural-impact.js';
import { runStructuralReview } from './structural-review.js';
import type { AuthorizationMode, UnifiedRuntimeAdmissionIdentity, HostMutationApprovalRequest, DeferredHandleRecorder, DeferredSettlementRecorder } from '@unified-mpc/mcp-server';
import { createTrustedGoalRelocationHostFence, type TrustedGoalRelocationHostActor } from './goal-relocation-host-fence.js';

export interface StdioMcpRuntime {
  readonly runtimeAdmissionIdentity?: UnifiedRuntimeAdmissionIdentity;
  readonly services: McpApplicationServices;
  readonly goalRelocationHostFence: GoalRelocationHostFence;
  /** Not installed without trusted native-host actor and exact-action approval. */
  readonly goalCustodyAttestation?: GoalWorkspaceCustodyAttestationService;
  readonly goalWorkspaceRelocation?: GoalWorkspaceRelocationOrchestrator;
  readonly goalRetentionEvidenceSealing?: GoalWorkspaceRetentionEvidenceSealingService;
  readonly actor: FileActor;
  /** Records the handle a deferred call returned, next to the journal row that names the call. */
  readonly deferredHandleRecorder: DeferredHandleRecorder;
  /** Closes the journal row of a call whose own response proved the work ended. */
  readonly deferredSettlementRecorder: DeferredSettlementRecorder;
  /**
   * #19 create-side approval port, present only when an approval broker socket
   * is explicitly configured (`UNIFIED_MPC_APPROVAL_BROKER_SOCKET`). Creating a
   * pending request never spends it.
   */
  readonly approvalRequestCreationPort?: ApprovalRequestCreationPort;
  /**
   * #19 consume-side approval port, present only when the same absolute
   * `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` is configured. Asks the broker to
   * consume one approved grant by exact fingerprint; the frozen action stays
   * in this runtime and is executed only after the broker answers ok.
   */
  readonly approvalExecutionPort?: ApprovalExecutionPort;
  readonly extensions: ExtensionsService;
  /**
   * #4 §4: one-shot repair of generated workspace policy artifacts that still
   * describe the retired mandatory child topology. Global instruction files are
   * never touched here; the long-lived control plane owns those. `close()`
   * awaits the same promise, so a host can also observe the report directly.
   */
  readonly managedPolicyRepairReady: Promise<ManagedPolicyRepairReport | undefined>;
  readonly activityTracker: ActivityTracker;
  /** Bounded local trace projection shared by every transport and CLI registry of this runtime (#136). */
  readonly traceProjection: TraceProjection;
  readonly activityReady: Promise<void>;
  readonly recoveryReady: Promise<void>;
  readonly profileProvider: () => PermissionProfile;
  readonly authorizationModeProvider: () => AuthorizationMode;
  readonly allowAiDeleteProvider: () => boolean;
  readonly destructivePolicyProvider: () => DestructiveAutoApprovalPolicy;
  readonly activeWorkspaceScopeProvider: () => Promise<WorkspaceScope | null>;
  readonly activeWorkspaceScopeUnavailableProvider: () => Promise<WorkspaceScopeUnavailable | null>;
  readonly activeWorkspaceScopesProvider: () => Promise<readonly WorkspaceScope[]>;
  readonly codexToolsEnabled: boolean;
  readonly ponytailMode: PonytailMode;
  readonly toolAvailabilityService: ToolAvailabilityService;
  readonly mergeReconciliationPoller: Pick<GitHubMergeReconciliationPoller, 'start' | 'close' | 'reconcileOnce'>;
  initializeThaiRag(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Default cooldown before a failed Thai-RAG provider start is retried.
 *
 * A failed start stays pinned for the cooldown, so every tool call in that
 * window returns the cached error in ~1-4 ms. That amplification is what turned
 * one missed follower attach into multi-minute catalog blackouts in #418, so the
 * cooldown stays short enough to re-attach during the next owner boot.
 */
const DEFAULT_THAI_RAG_START_RETRY_MS = 5_000;

/**
 * How often a live owner re-reconciles durable heavy-job queue state (#145 U5).
 *
 * Startup recovery alone cannot distinguish "this process restarted 5 s ago"
 * from "another process is still alive", so the 90 s heartbeat grace keeps a
 * freshly dead owner's rows retained on the first sweep. Re-running the sweep
 * on a bounded cadence guarantees those rows are eventually orphaned or
 * interrupted instead of holding queue capacity forever.
 */
const HEAVY_JOB_QUEUE_RECOVERY_INTERVAL_MS = 60_000;

/**
 * Age bound for the resident local trace projection (#136). The buffer is also
 * capacity-bounded; pruning on the existing recovery tick keeps idle processes
 * from retaining expired observations until the next append.
 */
const TRACE_BUFFER_MAX_AGE_MS = 60 * 60_000;

/**
 * Tools whose call can leave work behind in a workspace, so the durable journal
 * keeps a row for them (#170, first slice). Read-only and preview-only tools are
 * deliberately absent: they cannot own a result worth recovering, and journaling
 * them would turn a recovery index into a request log.
 *
 * The deferred-closure kinds are unioned in rather than repeated: a kind the
 * projection treats as unproven must be journaled, or the policy is silently
 * dead — which is exactly how `shell` and `merge_verification_run` were missed.
 */
export const RECOVERY_JOURNAL_TOOLS: ReadonlySet<string> = new Set([
  ...DEFERRED_CLOSURE_OPERATION_KINDS,
  'task_cancel', 'process_stop', 'codex_stop', 'delegate_cancel',
  'git_publish', 'guarded_pr_merge', 'run_goal', 'rebase_goal_workspace',
  'git_worktree_remove', 'agent_swarm_run',
]);

/**
 * Tools whose response hands back a handle this runtime can be asked about later.
 *
 * One definition, shared with the recorder that writes the handle ledger and with
 * the MCP Tasks projection: a tool the recorder stores a handle for must be a tool
 * the sweep will revisit, and vice versa, or a row is written that nothing reads.
 * `shell`/`wsl_exec` are absent by contract — a backgrounded child outlives the
 * shell that launched it. `merge_verification_run` is absent for the opposite
 * reason: only a queued attempt carries a handle, so the recorder remembers the
 * call and a name entry would retry a completed run forever. `codex_run` is here
 * because every successful call hands back a `codexTaskId` its service can answer
 * for, and the process listing cannot see it. An agent swarm (`agent_swarm_run`
 * `start`, `delegate`, `parallel_delegate`) is here for the same reason: its swarm id
 * is answered by the swarm service, never by a process listing.
 */
const ownsDeferredHandle = (toolName: string): boolean =>
  isDirectProcessTool(toolName) || isWrappedProcessTool(toolName) || isDurableTaskTool(toolName)
  || isCodexTaskTool(toolName) || isAgentSwarmTool(toolName);

/**
 * Kinds a managed-process listing can speak for.
 *
 * The closure sweep judges a call with no recorded handle by asking whether the
 * workspace holds a live process, which is only evidence for tools whose work is
 * such a process. A `task_create` handle lives in the durable task directory, so
 * that listing can never see it and must not be asked about it.
 */
const PROCESS_HANDLE_TOOLS: ReadonlySet<string> = new Set([...DIRECT_PROCESS_TOOLS, ...WRAPPED_PROCESS_TOOLS]);

/** Builds stdio/CLI MCP services. Defaults stay full/unrestricted unless an explicit stdio policy constrains them. */
export interface StdioMcpRuntimeOptions {
  readonly runtimeAdmissionIdentity?: UnifiedRuntimeAdmissionIdentity;
  readonly permissionProfile?: PermissionProfileName;
  readonly strictAllowedRoots?: readonly string[];
  readonly fullBypassAll?: boolean;
  /** Live host setting for Trusted Full Bypass. When present it supersedes the static startup flag. */
  readonly fullBypassAllProvider?: () => boolean;
  /** Persist the HTTP active-project profile so WebUI/CLI changes are visible without restart. */
  readonly persistWorkspaceSelection?: boolean;
  /** Unified-owned Thai-RAG install root; repository MCP configs never supply this path. */
  readonly thaiRagProviderPath?: string;
  /** Test seam for the parent-owned provider worker. */
  readonly thaiRagDriver?: ThaiRagProviderDriver;
  /** #766: destination for one line per failed provider child call; defaults to stderr. */
  readonly thaiRagDiagnostics?: (line: string) => void;
  /** Prefix for activity-sink failure diagnostics so each entrypoint is greppable; defaults to `Unified-MPC`. */
  readonly activityDiagnosticsLabel?: string;
  /** Cooldown before re-attempting a failed Thai-RAG provider start so one transient failure does not outlive the process. */
  readonly thaiRagStartRetryMs?: number;
  /** Steady-state follower retry budget while the owner socket is being recreated (#418). */
  readonly thaiRagFollowerRequestRetryMs?: number;
  /** Startup-attach budget for a verified live owner that holds the lock before it listens (#418). */
  readonly thaiRagOwnerBootWaitMs?: number;
  /**
   * Default for a client-facing stdio peer: follow the designated HTTP host
   * instead of electing ownership when no host is running (#407 single-host).
   * `UNIFIED_THAI_RAG_FORWARD_ONLY` still wins: `0`/`false`/`no`/`off`
   * restores local election for standalone deployments without an HTTP host.
   */
  readonly thaiRagForwardOnlyDefault?: boolean;
  readonly extensions?: ExtensionsService;
  /** Supplied by the first-party host transport, never by request parameters. */
  readonly trustedGoalRelocationActorProvider?: () => TrustedGoalRelocationHostActor | null;
  readonly goalRelocationExactActionApproval?: (request: HostMutationApprovalRequest) => Promise<boolean> | boolean;
  /** Pure Node development only; packaged STDIO is hosted by Electron. */
  readonly checkpointEncryptionKey?: Uint8Array;
  /** Test seam for the read-only GitHub surface; production uses the credential-backed CLI reader. */
  readonly githubApi?: GitHubApiReader;
  /** Test seam for the built-in exact-head merge executor; production uses the authenticated `gh` CLI. */
  readonly githubMergeApi?: GitHubMergeApi;
  /**
   * Approval broker socket that opts this runtime into broker-backed approval
   * creation and consumption. Defaults to `UNIFIED_MPC_APPROVAL_BROKER_SOCKET`;
   * absent or not absolute leaves `approvalRequestCreationPort` and
   * `approvalExecutionPort` unwired.
   */
  readonly approvalBrokerSocketPath?: string;
}

/**
 * The checkout a structural read addresses: an absolute `path` when the tool resolved
 * one, otherwise the registered workspace's real root. `undefined` means the workspace
 * row is gone, which each caller turns into its own refusal.
 */
async function resolveStructuralRoot(
  input: { readonly workspaceId: string; readonly path?: string },
  lookup: (workspaceId: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (input.path !== undefined) return path.resolve(input.path);
  return lookup(input.workspaceId);
}

/**
 * #136: workspace source identity observation is a traced path, so a bounded
 * traceparent on the provider call becomes the validated trace id passed to
 * Git observation.
 */
export function createWorkspaceSourceIdentityProvider(
  gitService: Pick<GitService, 'observeWorkspace'>,
  custodyActor: FileActor,
): (
  workspace: NativeThaiRagWorkspace,
  trace?: ThaiRagTraceMetadata,
) => Promise<WorkspaceSourceEvidenceIdentity | null> {
  return async (workspace, trace): Promise<WorkspaceSourceEvidenceIdentity | null> => {
    // Admission verification must be idempotent for the exact source the
    // provider already admitted (issue #422). Git identity is cheap to read
    // and changes whenever tracked or untracked source content changes.
    try {
      const traceId = parseTraceparent(boundedThaiRagTraceMetadata(trace)?.traceparent ?? '')?.traceId;
      const observed = await gitService.observeWorkspace(custodyActor, workspace.id, {}, undefined, traceId);
      if (!observed.ok) return null;
      const source = observed.value;
      return {
        repositoryIdentity: source.repositoryIdentity,
        gitCommonDirIdentity: source.gitCommonDirIdentity,
        worktreeIdentity: source.worktreeIdentity,
        ...(source.branch === null ? {} : { branchName: source.branch }),
        workspaceHead: source.head,
        dirtyFingerprint: source.dirtyFingerprint,
        stagedFingerprint: source.stagedFingerprint,
        // #210 §13: a plain checkout binds only when the worktree is clean
        // and exactly on the manifest commit; deletions are declared to the
        // provider instead of being fenced as expectations.
        dirtyState: source.statusEntries.length === 0 ? 'clean' : 'dirty',
        deletedPaths: source.statusEntries
          .filter((entry) => entry.kind === 'deleted')
          .map((entry) => entry.path),
        // The additions counterpart: the fence cannot see a Goal path the
        // overlay never recorded, so the binding check needs the full set.
        changedPaths: Array.from(new Set(source.statusEntries.map((entry) => entry.path))).sort(),
      };
    } catch {
      return null;
    }
  };
}

export function createStdioMcpRuntime(
  dataPath: string,
  workspace: Workspace,
  unrestricted: boolean = false,
  options: StdioMcpRuntimeOptions = {},
): StdioMcpRuntime {
  const goalRelocationHostFence = createTrustedGoalRelocationHostFence({
    currentHostActor: options.trustedGoalRelocationActorProvider ?? ((): null => null),
    ...(options.goalRelocationExactActionApproval === undefined ? {}
      : { approveExactAction: options.goalRelocationExactActionApproval }),
    // Single-use authority: the capability exists only once the durable ledger
    // holds it, because storage spends that exact row inside the transfer CAS.
    recordApproval: async (approval): Promise<boolean> =>
      new SqliteGoalRelocationApprovalRepository(database).record(approval),
  });
  // Local, bounded trace projection (#136). OTLP export is opt-in through an
  // explicit endpoint and only runs on demand via `flush()`; without one the
  // exporter reports failure instead of silently claiming delivery.
  const traceOtlpEndpoint = process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT?.trim();
  let traceExporter = createAsyncOtlpExporter(() => false);
  if (traceOtlpEndpoint) {
    try {
      traceExporter = createOtlpHttpExporter(traceOtlpEndpoint);
    } catch {
      // Optional OTLP misconfiguration must not block local runtime startup.
      // Never echo the endpoint: it may embed credentials.
      process.stderr.write('Unified-MPC ignored invalid UNIFIED_MPC_TRACE_OTLP_ENDPOINT; OTLP trace export disabled.\n');
    }
  }
  const traceProjection = createTraceProjection({
    buffer: { capacity: 1_000, maxAgeMs: TRACE_BUFFER_MAX_AGE_MS },
    exporter: traceExporter,
  });
  const databaseFilename = path.join(dataPath, 'unified-mpc.sqlite');
  const database = new SqliteDatabase(databaseFilename, { backupDirectory: path.join(dataPath, 'backups') });
  const resourceAdmissionController = sharedProcessResourceAdmissionController();
  const managedResourceBindings = new SqliteManagedResourceBindingRepository(database);
  const managedResourceRecovery = new ManagedResourceRecoveryService(
    managedResourceBindings,
    resourceAdmissionController,
  );
  // Local-process pre-write revocation fence. Other host processes require
  // a separate durable cross-process authority epoch boundary (Issue #2).
  const workspaceAuthorityEpoch = new LocalWorkspaceAuthorityEpoch();
  const rawWorkspaceRepository = new SqliteWorkspaceRepository(database, {
    onBeforeAuthorityMutation: workspaceAuthorityEpoch.revokeBeforeMutation,
  });
  // Created eagerly, but polls only after a strict worker requests a signal.
  const workspaceAuthorityWatcher = new CrossProcessWorkspaceAuthorityWatcher(
    (): number => rawWorkspaceRepository.readAuthorityGeneration(), workspaceAuthorityEpoch,
  );
  const workspaceRepository = options.strictAllowedRoots === undefined
    ? rawWorkspaceRepository
    : new StrictWorkspaceRepository(rawWorkspaceRepository, options.strictAllowedRoots);
  const goalRepository = new SqliteGoalRepository(database);
  const workspaceIndex = new WorkspaceIndexService(workspaceRepository, new JsonWorkspaceIndexStore(path.join(dataPath, 'workspace-index')));
  const settingsRepository = new SqliteSettingsRepository(database);
  // #4: reconcile the persisted extensions document before any catalog, policy
  // snapshot or generated client block reads it. Deterministic, so concurrent
  // starts converge on the same bytes instead of racing.
  ensureExtensionsSettingsMigrated(settingsRepository, EXTENSIONS_SETTINGS_KEY);
  // #4 §4: an upgraded install keeps the managed policy block it generated
  // before the native-capability topology existed. Repair the active workspace
  // once, in the background, so a session start converges the block without the
  // user pressing "Sync Policies". Repair only rewrites an existing managed
  // block and never creates or appends one, and global instruction files are
  // deliberately out of scope: a per-session child process must not rewrite
  // instructions that belong to every project. That is the control plane's job.
  const managedPolicyRepairReady: Promise<ManagedPolicyRepairReport | undefined> = new IdeSyncService({
    workspaceRoot: workspace.realRootPath || workspace.rootPath,
    settings: parseExtensionsSettings(settingsRepository.get(EXTENSIONS_SETTINGS_KEY)),
  }).repairManagedBlocks({ includeGlobalTargets: false }).then(
    (result): ManagedPolicyRepairReport | undefined => {
      if (result.ok) return result.value;
      // A failed pass has no per-file report, so the whole-run reason would
      // otherwise disappear. stdout carries the MCP protocol; stderr is the
      // only safe diagnostics channel for this process.
      process.stderr.write(`Unified-MPC managed policy repair failed: ${result.error.message}\n`);
      return undefined;
    },
    (error: unknown): undefined => {
      // A best-effort upgrade must never take the session host down. A thrown
      // pass is still surfaced on stderr instead of becoming an unhandled
      // rejection or disappearing.
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Unified-MPC managed policy repair failed: ${message}\n`);
      return undefined;
    },
  );
  const workspaceSelection = new WorkspaceSelectionService(
    workspaceRepository,
    workspace.id,
    options.persistWorkspaceSelection === true
      ? {
          get: (): string | null => settingsRepository.get(USER_SETTING_KEYS.httpWorkspaceSelection),
          set: (value): void => settingsRepository.set(USER_SETTING_KEYS.httpWorkspaceSelection, value),
        }
      : undefined,
  );
  const activeWorkspaces = async (): Promise<readonly Workspace[]> => {
    const selected = await workspaceSelection.activeWorkspaces();
    if (selected.ok) return selected.value;
    if (selected.error.code === 'WORKSPACE_NOT_FOUND') return [];
    throw new Error(selected.error.message);
  };
  const primaryWorkspaceRoot = async (): Promise<string> => {
    const primary = (await activeWorkspaces())[0];
    if (primary === undefined) throw new Error('No active project workspace is available');
    return primary.realRootPath;
  };
  // #428: one resolution shared by the scope provider and its failure reason, so
  // callers can distinguish "nothing selected" from "the row is gone" and "the
  // row is archived" instead of collapsing all three into a bare null.
  const resolveActiveScope = async (): Promise<{ readonly scope: WorkspaceScope } | { readonly unavailable: WorkspaceScopeUnavailable }> => {
    const selected = (await activeWorkspaces())[0];
    if (selected === undefined) {
      // No active selection is not the same as no workspace: an archived or
      // deleted primary disappears from the selection, so inspect its row to
      // name the cause instead of reporting a bare "nothing active".
      const primary = rawWorkspaceRepository.getAny === undefined
        ? await rawWorkspaceRepository.get(workspace.id)
        : await rawWorkspaceRepository.getAny(workspace.id);
      if (primary === null) return { unavailable: { reason: 'workspace-row-missing', workspaceId: workspace.id } };
      if (primary.archivedAt !== undefined && primary.archivedAt !== null) {
        return { unavailable: { reason: 'workspace-archived', workspaceId: primary.id } };
      }
      return { unavailable: { reason: 'no-active-selection' } };
    }
    const current = rawWorkspaceRepository.getAny === undefined
      ? await rawWorkspaceRepository.get(selected.id)
      : await rawWorkspaceRepository.getAny(selected.id);
    if (current === null) return { unavailable: { reason: 'workspace-row-missing', workspaceId: selected.id } };
    if (current.archivedAt !== undefined && current.archivedAt !== null) {
      return { unavailable: { reason: 'workspace-archived', workspaceId: current.id } };
    }
    return { scope: { workspaceId: current.id, rootPath: current.rootPath, realRootPath: current.realRootPath } };
  };
  // #297 S2d: one audit sink for the publish spend and the expiry sweep. It
  // must exist before `GitService` so a spend can always name its lease and
  // outcome. The credential CLI runs in its own process and builds a second
  // `AuditService` over the same SQLite ledger.
  const auditRepository = new SqliteAuditRepository(database);
  const auditService = new AuditService(auditRepository);
  // #170 first slice: the durable-reference source the close gate needed. Rows
  // are written beside the audit entry for the operations that can leave work
  // behind, so a later session (or the close phase) can see that an operation
  // touched a Goal Workspace without replaying chat context.
  const workspaceJournal = new SqliteWorkspaceJournalRepository(database);
  // Deferred handle calls THIS runtime journaled, oldest first. A
  // `project_dev`/`process_start`/`task_create` call returns while its work is
  // still live, and a `merge_verification_run` denied admission returns with a
  // queued attempt, so the closure verdict can only be reached by a later sweep;
  // remembering the callIds is what keeps that sweep to calls this runtime can
  // answer for. The cap bounds the map: an entry that never resolves costs one
  // integer in an `IN (...)` list, never a correctness decision.
  const ownDeferredHandleCalls = new Map<string, string>();
  const MAX_REMEMBERED_DEFERRED_CALLS = 256;
  const rememberDeferredCall = (callId: string, workspaceId: string): void => {
    ownDeferredHandleCalls.set(callId, workspaceId);
    while (ownDeferredHandleCalls.size > MAX_REMEMBERED_DEFERRED_CALLS) {
      const oldest = ownDeferredHandleCalls.keys().next().value;
      if (oldest === undefined) break;
      ownDeferredHandleCalls.delete(oldest);
    }
  };
  // #170 freshness: the journal says the call happened, this ledger says which
  // handle it handed back, so the next sweep can ask that provider instead of
  // reading "not in the process store" as finished. Best-effort by contract: a
  // missing row just leaves the call pinned.
  const deferredHandles = new SqliteDeferredHandleRepository(database);
  const deferredHandleRecorder: DeferredHandleRecorder = (record): void => {
    // A verification call is remembered here, not by tool name: only a queued
    // attempt records a handle, and only a recorded handle has an authority that
    // can prove it ended. A completed run records nothing and is never retried.
    if (record.provider === 'verification') rememberDeferredCall(record.callId, record.workspaceId);
    try {
      deferredHandles.record(record);
    } catch (error) {
      process.stderr.write(
        `Unified-MPC deferred handle record failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
  const deferredSettlementRecorder: DeferredSettlementRecorder = (record): void => {
    // A call whose own response ended its deferral never reaches the sweep: it
    // recorded no handle, so nothing would ever ask about it and its `started` row
    // would pin the goal `present` for good. The verdict is the call's own, so it
    // is written here rather than by a later probe.
    try {
      workspaceJournal.closeDeferredCalls({
        workspaceId: record.workspaceId,
        operationKinds: [...DEFERRED_CLOSURE_OPERATION_KINDS],
        callIds: [record.callId],
        closureCode: record.closureCode,
      });
    } catch (error) {
      process.stderr.write(
        `Unified-MPC workspace journal settlement failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
  const publishApprovals = new SqlitePublishApprovalRepository(database);
  // #297 S2c: the same lease ledger backs the publish path and the expiry sweep.
  const publishCredentials = new SqlitePublishCredentialRepository({
    database,
    secretStore: new SecretToolSecretStore(),
  });
  // The adapter proves the helper belongs to the running promoted release; a
  // canonical checkout or an unset runtime root keeps every credential path
  // closed. The service passes only the opened material, never a tool value.
  const gitAdapter = new GitAdapter(undefined, {
    resolvePublishCredentialDeployment: async (): Promise<GitPublishCredentialDeployment> => {
      const deployment = await resolvePublishCredentialDeployment();
      return { root: deployment.root, promoted: deployment.promoted };
    },
  });
  const gitService = new GitService(workspaceRepository, undefined, gitAdapter, {
    publishApprovals,
    publishApprovalAuthority: publishApprovals,
    publishCredentials,
    publishAudit: auditService,
  });
  const custodyActor: FileActor = {
    clientId: 'trusted-goal-custody-runtime', clientName: 'Unified Goal Custody Runtime',
  };
  const thaiRagInstallRoot = path.resolve(
    options.thaiRagProviderPath?.trim()
      || settingsRepository.get(USER_SETTING_KEYS.thaiRagProviderPath)?.trim()
      || process.env.UNIFIED_MPC_THAI_RAG_PROVIDER_PATH?.trim()
      || path.join(os.homedir(), 'thai-rag-mcp'),
  );
  // The supervised child must start with the launch the provider driver will
  // actually ask for: `start()` rewrites `cwd` to the provider's own sources root
  // and adds the cache dir and control mode (`native-thai-rag-provider.ts:454-467`).
  // Registering the install root instead would both refuse that connect and spawn
  // the worker without the contract env it needs.
  const thaiRagProviderRoot = resolveThaiRagProviderRoot(dataPath);
  const thaiRagSourcesRoot = thaiRagProviderRoot.ok
    ? path.join(thaiRagProviderRoot.value, 'sources')
    : thaiRagInstallRoot;
  // The provider creates this root on its own start, but the worker must be
  // spawnable with it as its cwd before that start happens.
  if (thaiRagProviderRoot.ok) fs.mkdirSync(thaiRagSourcesRoot, { recursive: true });
  const thaiRagWorkerLaunch = {
    executable: process.platform === 'win32'
      ? path.join(thaiRagInstallRoot, 'venv', 'Scripts', 'python.exe')
      : path.join(thaiRagInstallRoot, 'venv', 'bin', 'python3'),
    args: [path.join(thaiRagInstallRoot, 'thai_rag_context_mcp.py')],
    cwd: thaiRagSourcesRoot,
    env: {
      ...thaiRagProviderLaunchEnv(),
      ...(thaiRagProviderRoot.ok ? {
        THAI_RAG_CACHE_DIR: path.join(thaiRagProviderRoot.value, 'runtime'),
        THAI_RAG_CONTROL_MODE: 'unified_native',
      } : {}),
    },
  };
  // #133 phase 3: the provider child moves under the capability supervisor, so a
  // pressure sweep can reclaim it instead of a warm worker staying resident. The
  // registry, the supervisor and the worker registration are boot work; the
  // sweep itself is a 30 s unref-ed tick that boot never awaits. A registration
  // failure is reported here and fails the provider closed — one spawn path for
  // one worker is the point of this slice, so there is no unsupervised fallback —
  // which the host reports as a degraded provider rather than a failed runtime.
  const thaiRagDiagnostics = options.thaiRagDiagnostics ?? ((line: string): void => { process.stderr.write(`${line}\n`); });
  // A caller that injects its own driver owns the provider's child; there is no
  // worker for the supervisor to own.
  // #133 phase 4: an eviction is a request to the layer that owns the lane, and
  // that layer (the provider driver) is built after the capability runtime. The
  // holder is the one seam between them; the sweep never touches a lane itself.
  const thaiRagLaneRelease: { release?: () => Promise<boolean> } = {};
  const thaiRagCapability = options.thaiRagDriver !== undefined
    ? undefined
    : wireThaiRagCapability({
      launch: thaiRagWorkerLaunch,
      installRoot: thaiRagInstallRoot,
      // The sources root is runtime-owned, not user input: the provider creates and
      // owns it, and it is the cwd the driver's own launch asks for.
      extraCwdRoots: [thaiRagSourcesRoot],
      workspaceRoots: async (): Promise<readonly string[]> => (await activeWorkspaces()).map((entry) => entry.realRootPath),
      requestEviction: async (id: string): Promise<boolean> => {
        if (id !== THAI_RAG_WORKER_ID) return false;
        const release = thaiRagLaneRelease.release;
        return release === undefined ? false : release();
      },
      // The provider driver is the only lane this runtime registered, so it is
      // the only leased id a mark may be written for.
      ownsLeasedWorker: (id: string): boolean => id === THAI_RAG_WORKER_ID,
      onError: (error: unknown): void => {
        thaiRagDiagnostics(`thai-rag capability pressure sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      },
      traceProjection,
    });
  if (thaiRagCapability !== undefined) {
    thaiRagCapability.start();
    void thaiRagCapability.ready.then((runtime) => {
      if (!runtime.ok) {
        thaiRagDiagnostics(`thai-rag capability worker unavailable, provider calls fail until it registers: ${runtime.error.message}`);
      }
    }).catch(() => undefined);
  }
  // #210 §1: admission, Goal base pinning and the `code_index` identity port
  // must all read the same base branch, so the policy is built before the
  // provider driver that now needs it.
  const mergePolicy = {
    async getByRepository(repository: string): Promise<RepositoryMergePolicy | undefined> {
      return parseRepositoryMergePolicySetting(
        settingsRepository.get(USER_SETTING_KEYS.repositoryMergePolicies),
        repository,
      );
    },
  };
  const thaiRagDriver = options.thaiRagDriver ?? new NativeThaiRagProviderDriver({
    dataRoot: dataPath,
    // #137: path-scoped secret suppressions from settings, read fresh per scan.
    secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
    // #766: stderr is this process's diagnostics channel, and the client never
    // sees the transport failure behind a generic `INTERNAL_ERROR`.
    diagnostics: thaiRagDiagnostics,
    launchConfig: {
      command: thaiRagWorkerLaunch.executable,
      args: [...thaiRagWorkerLaunch.args],
      cwd: thaiRagWorkerLaunch.cwd,
      env: thaiRagWorkerLaunch.env,
    },
    // Take the worker lease before connecting so the provider's sessions are the
    // supervisor's children, not a second spawn path beside it.
    ...(thaiRagCapability === undefined ? {} : { clientFactory: thaiRagCapability.factory }),
    canonicalRoot: path.join(dataPath, 'canonical'),
    workspacesProvider: async (): Promise<readonly NativeThaiRagWorkspace[]> => (await rawWorkspaceRepository.list())
      .map((entry) => ({
        id: entry.id,
        rootPath: entry.rootPath,
        realRootPath: entry.realRootPath,
        ...(entry.lifecycleKind === undefined ? {} : { lifecycleKind: entry.lifecycleKind }),
        ...(entry.goalId === undefined ? {} : { goalId: entry.goalId }),
      })),
    workspaceSourceIdentityProvider: createWorkspaceSourceIdentityProvider(gitService, custodyActor),
    // #210 §13: the driver owns no branch or merge-policy port, so resolve the
    // exact ref where that state already lives. A checkout without a branch or
    // origin returns null and indexes `absent`; a corrupt store throws and the
    // driver refuses instead of dropping the claim.
    codeIndexSourceProvider: async (workspace, trace): Promise<{
      readonly canonicalRef: string;
      readonly expectedRepositoryIds: readonly string[] | null;
    } | null> => {
      const registered = rawWorkspaceRepository.getAny === undefined
        ? await rawWorkspaceRepository.get(workspace.id)
        : await rawWorkspaceRepository.getAny(workspace.id);
      if (registered === null) return null;
      const branchName = registered.branchName?.trim() ?? '';
      if (branchName.length === 0) return null;
      const traceId = parseTraceparent(boundedThaiRagTraceMetadata(trace)?.traceparent ?? '')?.traceId;
      const baseBranch = await resolveGoalBaseBranch(registered.realRootPath, branchName, mergePolicy, undefined, traceId);
      return {
        canonicalRef: canonicalRefForBranch(baseBranch),
        expectedRepositoryIds: await resolveGoalRepositoryIds(registered.realRootPath, undefined, traceId),
      };
    },
    strictWorkerAuthorizedWorkspacesProvider: createStrictThaiRagGoalAdmissionProvider(rawWorkspaceRepository),
    strictWorkerRevocationSignalProvider: workspaceAuthorityWatcher.signal,
    strictWorkerAuthorityGenerationProvider: workspaceAuthorityEpoch.currentGeneration,
    strictWorkerRegistryGenerationProvider: (): number => rawWorkspaceRepository.readAuthorityGeneration(),
    callTimeoutMs: parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.mcpCallTimeoutMs), DEFAULT_MCP_CALL_TIMEOUT_MS, 1_000, 60 * 60_000),
    // #407 deadline: status polls get their own bounded call timeout instead
    // of the one-hour index-session budget, so `polls * timeout` is the real
    // upper bound on how long a wedged worker can hold the read gate.
    indexStatusTimeoutMs: parseIntegerSetting(
      process.env.UNIFIED_MPC_THAI_RAG_INDEX_STATUS_TIMEOUT_MS,
      DEFAULT_INDEX_STATUS_TIMEOUT_MS,
      1_000,
      60 * 60_000,
    ),
    indexStatusTimeoutCap: parseIntegerSetting(
      process.env.UNIFIED_MPC_THAI_RAG_INDEX_STATUS_TIMEOUT_POLLS,
      DEFAULT_INDEX_STATUS_TIMEOUT_POLLS,
      1,
      600,
    ),
    // #901: a cold hybrid build can outlast the one-hour index-call default, and
    // the status-poll timeout is clamped to an hour too, so this is the only
    // knob that can raise the deadline a slow build needs.
    indexCallTimeoutMs: indexCallTimeoutFromEnv(
      process.env.UNIFIED_MPC_THAI_RAG_INDEX_CALL_TIMEOUT_MS,
    ),
    // #463 keeps code indexing FTS5-first. Enabling vectors is a deliberate
    // per-deployment opt-in: on a CPU-only host it is a multi-hour baseline
    // pass (issue #445 option 4), so it must never be implicit.
    codeIndexVectors: codeIndexVectorsFromEnv(process.env.UNIFIED_MPC_THAI_RAG_CODE_INDEX_VECTORS),
  });
  // A caller-injected driver owns its own lanes, so only the supervised provider
  // can be asked to release one.
  const laneReleaser = (thaiRagDriver as Partial<Pick<NativeThaiRagProviderDriver, 'releaseWorkerLane'>>).releaseWorkerLane;
  if (laneReleaser !== undefined) {
    thaiRagLaneRelease.release = (): Promise<boolean> => laneReleaser.call(thaiRagDriver);
  }
  // Designated forward-only mode (#407 req 3): a peer never runs the owner
  // election; it follows the designated owner straight or fails with the
  // machine-readable forward-host-unreachable reason (locked hosts stay
  // untouched). The shipped stdio entry defaults to this; the env var still
  // opts a standalone stdio deployment back into election.
  const thaiRagForwardOnly = parseBooleanSetting(
    process.env.UNIFIED_THAI_RAG_FORWARD_ONLY,
    options.thaiRagForwardOnlyDefault === true,
  );
  const thaiRagCoordinator = new ThaiRagProviderCoordinator({
    dataRoot: dataPath,
    ownerId: `unified-mpc:${process.pid}`,
    providerVersion: '4.61.0',
    embeddingIndexGeneration: 1,
    driver: thaiRagDriver,
    ...(thaiRagForwardOnly ? { forwardOnly: true } : {}),
    ...(options.thaiRagFollowerRequestRetryMs === undefined ? {} : { followerRequestRetryMs: options.thaiRagFollowerRequestRetryMs }),
    ...(options.thaiRagOwnerBootWaitMs === undefined ? {} : { ownerBootWaitMs: options.thaiRagOwnerBootWaitMs }),
    traceProjection,
  });
  const thaiRagStartRetryMs = options.thaiRagStartRetryMs ?? DEFAULT_THAI_RAG_START_RETRY_MS;
  let thaiRagStart: ReturnType<ThaiRagProviderCoordinator['start']> | undefined;
  let thaiRagStartSettled = false;
  let thaiRagStartOk = false;
  let thaiRagStartFailedAtMs = 0;
  const ensureThaiRagStarted = (trace?: ThaiRagTraceMetadata): ReturnType<ThaiRagProviderCoordinator['start']> => {
    if (thaiRagStart !== undefined) {
      const canRetry = thaiRagStartSettled
        && !thaiRagStartOk
        && Date.now() - thaiRagStartFailedAtMs >= thaiRagStartRetryMs;
      if (!canRetry) return thaiRagStart;
      // A failed start may only outlive the retry window if nothing retried it:
      // pinning the very first failure for the whole process lifetime kept
      // callers offline forever when a mcp-stdio spawned before the provider
      // owner was created and the follower connect window expired.
      void thaiRagStart.catch(() => undefined);
    }
    thaiRagStartSettled = false;
    thaiRagStartOk = false;
    const attempt = thaiRagCoordinator.start(undefined, trace);
    thaiRagStart = attempt;
    void attempt.then((start) => {
      thaiRagStartSettled = true;
      thaiRagStartOk = start.ok;
      if (!start.ok) thaiRagStartFailedAtMs = Date.now();
    }, () => {
      thaiRagStartSettled = true;
      thaiRagStartFailedAtMs = Date.now();
    });
    return attempt;
  };
  const thaiRagPort: NonNullable<McpApplicationServices['thaiRag']> = {
    async health(signal, trace) {
      const started = await ensureThaiRagStarted(trace);
      if (!started.ok) return { ok: false, error: started.error };
      return thaiRagCoordinator.health(signal, trace);
    },
    async call(tool, args, signal, budget, trace) {
      const started = await ensureThaiRagStarted(trace);
      if (!started.ok) return { ok: false, error: started.error };
      return thaiRagCoordinator.call(tool, args, signal, budget, trace);
    },
  };
  const initializeThaiRag = async (): Promise<void> => {
    const started = await ensureThaiRagStarted();
    if (!started.ok) throw new Error(started.error.message);
  };
  const toolAvailabilityService = new ToolAvailabilityService(settingsRepository);
  const stopToolAvailabilityWatch = toolAvailabilityService.watch(250);
  const checkpointKey = resolveStdioCheckpointKey(options.checkpointEncryptionKey, dataPath);
  const checkpointRepository = new SqliteCheckpointRepository(database, new AesGcmCheckpointCipher(checkpointKey));
  const workspaceService = new WorkspaceService(workspaceRepository);
  const profileName = options.permissionProfile ?? 'full';
  const activeProfile = profileName === 'custom' ? customPermissionProfile(settingsRepository) : permissionProfiles[profileName];
  const fullBypassAllProvider = (): boolean => profileName === 'full'
    && (options.fullBypassAllProvider?.() ?? options.fullBypassAll === true);
  const fullBypassAllAtStartup = fullBypassAllProvider();
  const strictRoots = options.strictAllowedRoots !== undefined && !fullBypassAllAtStartup;
  const effectiveUnrestricted = strictRoots ? false : unrestricted || fullBypassAllAtStartup;
  const profileProvider = (): PermissionProfile => activeProfile;
  const authorizationModeProvider = (): AuthorizationMode => fullBypassAllProvider() ? 'full_bypass' : 'standard';
  const destructivePolicyProvider = (): DestructiveAutoApprovalPolicy => parseDestructiveAutoApprovalPolicy(
    settingsRepository.get(DESTRUCTIVE_AUTO_APPROVAL_SETTING_KEY),
    parseBooleanSetting(settingsRepository.get(ALLOW_AI_DELETE_SETTING_KEY), false),
  );
  const allowAiDeleteProvider = (): boolean => fullBypassAllProvider() || destructivePolicyProvider().approvals.delete_file;

  const projectService = new ProjectService(workspaceRepository);
  const processService = new ProcessService(workspaceRepository, {
    projectService,
    profileProvider,
    defaultTimeoutMsProvider: (): number => parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.processTimeoutMs), DEFAULT_PROCESS_TIMEOUT_MS, 1_000, 4 * 60 * 60_000),
    unrestricted: effectiveUnrestricted,
    authorizationBypassProvider: fullBypassAllProvider,
  });
  const checkpointService = new CheckpointService(workspaceRepository, checkpointRepository, {
    profile: activeProfile,
    platform: process.platform,
    legacyExtensionAudit: auditService,
  });
  const pathGuard = new WorkspacePathGuard(new SecretPolicy(), { unrestricted: effectiveUnrestricted, trustedWorkspaceAccess: !strictRoots });
  const fileService = new FileService(workspaceRepository, pathGuard, undefined, {
    checkpointService,
    profileProvider,
    unrestricted: effectiveUnrestricted,
    trustedWorkspaceAccess: !strictRoots,
    allowDeleteWithoutConfirmation: allowAiDeleteProvider,
    protectCriticalFiles: (): boolean => !fullBypassAllProvider() && destructivePolicyProvider().protectCriticalFiles,
    recoverableDelete: (): boolean => destructivePolicyProvider().recoverableDelete,
    recoveryTrashRoot: path.join(dataPath, 'recovery-trash'),
    legacyExtensionAudit: auditService,
  });
  const fileRecoveryReady = fileService.reconcileRecoveryItemsForWorkspace(workspace).then((result) => {
    if (!result.ok) throw new Error(result.error.message);
    const unsafe = result.value.entries.filter((entry) => entry.state !== 'moved');
    if (unsafe.length > 0) throw new Error(`Recovery reconciliation found unsafe entries: ${unsafe.length}`);
  });
  const evidenceLedger = new SqliteGoalWorkspaceRetentionEvidenceRepository(database);
  const getRegisteredGoal = async (rootPath: string): Promise<Workspace | null> =>
    (await workspaceRepository.list()).find((entry) =>
      entry.realRootPath === rootPath && entry.lifecycleKind === 'goal') ?? null;
  const observeRegisteredGoal = async (
    rootPath: string,
    traceId?: string,
  ): ReturnType<GitService['observeWorkspace']> => {
    const registered = await getRegisteredGoal(rootPath);
    if (registered === null) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Goal retention Git observation requires a registered Goal workspace'));
    }
    return gitService.observeWorkspace(custodyActor, registered.id, {}, undefined, traceId);
  };
// The relocation target is a clean temporary workspace, not a Goal one.
  const observeRegisteredReplacement = async (
    rootPath: string,
    traceId?: string,
  ): ReturnType<GitService['observeWorkspace']> => {
    const registered = (await workspaceRepository.list()).find((entry) =>
      entry.realRootPath === rootPath && entry.lifecycleKind === 'temporary') ?? null;
    if (registered === null) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Goal relocation requires a registered replacement workspace'));
    }
    return gitService.observeWorkspace(custodyActor, registered.id, {}, undefined, traceId);
  };
  // Relocation observes both sides: the Goal source and the clean temporary
  // replacement that becomes the Goal.
  const observeRegisteredRelocation = async (
    rootPath: string,
    traceId?: string,
  ): ReturnType<GitService['observeWorkspace']> => {
    const registered = (await workspaceRepository.list()).find((entry) =>
      entry.realRootPath === rootPath
      && (entry.lifecycleKind === 'goal' || entry.lifecycleKind === 'temporary')) ?? null;
    if (registered === null) {
      return err(appError('WORKSPACE_NOT_FOUND', 'Goal relocation requires a registered Goal or replacement workspace'));
    }
    // Carry the REGISTERED base proof into the observation. Without it the
    // replacement snapshot has no base/merge-base, so the admission receipt
    // cannot be re-verified against the canonical Goal afterwards.
    const baseRef = registered.baseRef ?? registered.baseRevision;
    return gitService.observeWorkspace(custodyActor, registered.id,
      baseRef === undefined ? {} : { baseRef }, undefined, traceId);
  };
  const registeredGitSeal = {
    status: async (rootPath: string, traceId?: string): ReturnType<GitService['status']> => {
      const registered = await getRegisteredGoal(rootPath);
      return registered === null
        ? err(appError('WORKSPACE_NOT_FOUND', 'Goal retention Git status requires a registered Goal workspace'))
        : gitService.status(custodyActor, registered.id, undefined, traceId);
    },
    run: async (
      rootPath: string,
      args: readonly string[],
      traceId?: string,
    ): ReturnType<GitService['run']> => {
      const registered = await getRegisteredGoal(rootPath);
      return registered === null
        ? err(appError('WORKSPACE_NOT_FOUND', 'Goal retention Git command requires a registered Goal workspace'))
        : gitService.run(custodyActor, {
          workspaceId: registered.id,
          args: [...args],
          ...(traceId === undefined ? {} : { traceId }),
        });
    },
  };
  const goalWorkspacePorts = {
    get: async (workspaceId: string): Promise<Workspace | null> => workspaceRepository.get(workspaceId),
    getAdmissionReceipt: async (workspaceId: string): Promise<WorkspaceAdmissionReceipt | null> => {
      if (await workspaceRepository.get(workspaceId) === null) return null;
      return rawWorkspaceRepository.getAdmissionReceipt(workspaceId);
    },
  };
  // A native host must supply BOTH its trusted current actor and exact-action
  // approval; generic Full Bypass never enables the transfer pipeline.
  const trustedGoalHostReady = options.goalRelocationExactActionApproval !== undefined
    && options.trustedGoalRelocationActorProvider !== undefined;
  const goalRetentionEvidenceSealing = trustedGoalHostReady
    ? new GoalWorkspaceRetentionEvidenceSealingService({
        host: goalRelocationHostFence,
        goals: goalRepository,
        workspaces: goalWorkspacePorts,
        git: { observeWorkspace: observeRegisteredGoal, seal: registeredGitSeal },
        evidence: evidenceLedger,
        retentionRoot: path.join(dataPath, 'goal-retention-evidence'),
      })
    : undefined;
  const goalCustodyPins = new SqliteGoalWorkspaceRetentionCustodyRepository(database);
  const goalCustodyAttestation = trustedGoalHostReady
    ? new GoalWorkspaceCustodyAttestationService({
        host: goalRelocationHostFence,
        trustedEvidence: evidenceLedger,
        goals: goalRepository,
        workspaces: goalWorkspacePorts,
        git: { observeWorkspace: observeRegisteredGoal, observeReplacement: observeRegisteredReplacement },
        custody: goalCustodyPins,
      })
    : undefined;
  const workspaceQuery = new WorkspaceQueryService(workspaceRepository, pathGuard);
  const extensions = options.extensions ?? createLocalExtensionsService({
    settingsJsonProvider: (): string | null => settingsRepository.get(EXTENSIONS_SETTINGS_KEY),
    dataDir: dataPath,
    workspaceRootProvider: primaryWorkspaceRoot,
    callTimeoutMs: parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.mcpCallTimeoutMs), DEFAULT_MCP_CALL_TIMEOUT_MS, 1_000, 60 * 60_000),
    idleTimeoutMs: parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.mcpIdleTimeoutMs), DEFAULT_MCP_IDLE_TIMEOUT_MS, 30_000, 24 * 60 * 60_000),
  });
  const mergeReceiptRepository = new SqliteMergeVerificationReceiptRepository(database);
  const mergeAttemptRepository = new SqliteMergeVerificationAttemptRepository(database);
  const mergeReconciliationRepository = new SqliteMergeReconciliationRepository(database);
  const githubApi = options.githubApi ?? createGitHubApiReader();
  const mergeObserver = createGitHubMergeObservationPort(githubApi);
  // A heavy local gate is a supervised `burst` worker: its own exit is the
  // verdict, so the registry and the crash window account for it. The
  // `verification_heavy` admission above still decides whether it may run.
  // The allowlist is every workspace the verifier could accept, not only the
  // ones selected as Active Projects: the gate runs in whichever exact-head
  // checkout the receipt names.
  const mergeGateCommandRunner = createMergeGateCommandRunner({
    workspaceRoots: async (): Promise<readonly string[]> =>
      ((await workspaceRepository.listAll?.()) ?? (await workspaceRepository.list()))
        .map((workspace) => workspace.realRootPath),
    traceProjection,
  });
  const mergeVerificationRun = createMergeVerificationRunPort({
    github: githubApi,
    receipts: mergeReceiptRepository,
    workspaces: workspaceRepository,
    attempts: mergeAttemptRepository,
    admission: resourceAdmissionController,
    commandRunner: mergeGateCommandRunner,
  });
  const mergeReconciliationCore = new MergeReconciliationService(
    mergeReceiptRepository,
    mergeReconciliationRepository,
  );
  const mergeVerificationStatus = createMergeVerificationStatusPort({
    attempts: mergeAttemptRepository,
    receipts: mergeReceiptRepository,
    policy: mergePolicy,
  });
  const guardedMerge = new GuardedMergeService(
    mergeReceiptRepository,
    createGuardedMergeDispatchPort(
      extensions,
      () => resolveGuardedMergeProviderServer(
        settingsRepository.get(USER_SETTING_KEYS.guardedMergeProviderServer),
      ),
      createBuiltinGuardedMergeDispatchPort(options.githubMergeApi ?? createGitHubMergeApi()),
    ),
    // The caller names the subject; GitHub proves it. A receipt can only
    // authorize the pull request the provider holds, and a merge can only land
    // into the base the provider reports.
    createAuthoritativeMergeSubjectSource(githubApi),
  );
  const mergeReconciliation = new ObservedMergeReconciliationService(
    mergeObserver,
    mergeReconciliationCore,
  );
  const automaticMergeReconciliation = new AutomaticMergeReconciliationService(
    mergeObserver,
    mergeReceiptRepository,
    mergeReconciliationCore,
  );
  const mergeReconciliationPoller = new GitHubMergeReconciliationPoller(
    () => {
      const configured = settingsRepository.get(USER_SETTING_KEYS.repositoryMergePolicies);
      if (configured === null || configured.trim().length === 0) return [];
      const policies = parseRepositoryMergePoliciesSetting(configured);
      if (policies === undefined) throw new Error('Configured repository merge policies are invalid');
      return policies;
    },
    createGitHubClosedPullRequestFeed(githubApi),
    createSettingsMergeReconciliationPollStateStore(settingsRepository),
    automaticMergeReconciliation,
    {
      // #210 §3: a reconciled merge is the runtime event that advances the
      // canonical ref. Policies without `checkoutPath` still reconcile; they
      // report `refused` instead of advancing a checkout nobody named.
      canonicalAdvance: createCanonicalMergeAdvance({ canonicalRoot: path.join(dataPath, 'canonical') }),
      // The scheduled pass has no caller reading its summary, so a refused
      // advance is surfaced here or not at all.
      onSummary: (summary): void => {
        for (const entry of summary.repositories) {
          if (entry.canonicalAdvance.status === 'refused') {
            process.stderr.write(
              `Unified-MPC canonical advance refused repository=${entry.repository} reason=${entry.canonicalAdvance.reason}\n`,
            );
            continue;
          }
          // The ref moved, so this is not a refusal — but a registration gap
          // would otherwise leave no trace in an unattended pass.
          if (entry.canonicalAdvance.status !== 'skipped'
            && entry.canonicalAdvance.artifacts.status === 'refused') {
            process.stderr.write(
              `Unified-MPC canonical advance registered no artifacts repository=${entry.repository} reason=${entry.canonicalAdvance.artifacts.reason ?? 'unknown'}\n`,
            );
          }
        }
      },
    },
  );
  const codexService = new CodexService(workspaceRepository, {
    auditService,
    profileProvider,
  });
  // #145 step 3: keep the port reference so diagnostics can project the same
  // fair order the shell queue actually drains, not a second reconstruction.
  const shellHeavyAdmission = createShellHeavyAdmissionPort(
    () => resourceAdmissionController,
    () => heavyJobQueue,
    resolveShellHeavyAdmissionPerWorkspaceLimit(),
  );
  const capabilityRuntime = createStdioCapabilityService(dataPath, async () => (await activeWorkspaces()).map((entry) => entry.realRootPath), effectiveUnrestricted, options.strictAllowedRoots, () => parsePathList(settingsRepository.get(USER_SETTING_KEYS.capabilityRoots)),
  () => parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.shellSynchronousWaitSeconds), DEFAULT_SHELL_SYNCHRONOUS_WAIT_SECONDS, MIN_CONFIGURABLE_WAIT_SECONDS, MAX_CONFIGURABLE_WAIT_SECONDS),
  createRuntimePromotionTaskReconciliation(),
  shellHeavyAdmission);
  const requestCancellation = new GoalRequestCancellationService();
  const goalRuntimeSnapshots = new SqliteGoalRuntimeSnapshotRepository(database);
  const contextBroker = new ContextBrokerService(new SqliteContextBrokerSnapshotRepository(database));
  const goalRuntimeEvents = new SqliteGoalRuntimeEventRepository(database);
  const goalWorkspaceTruth = new GoalWorkspaceTruthReader(workspaceRepository, gitService);
  const goalRuntimeControlPlane = new GoalRuntimeControlPlaneService(
    goalRepository,
    goalRuntimeSnapshots,
    goalRuntimeEvents,
    {
      workspaceTruth: goalWorkspaceTruth,
      workspaceAdmission: goalWorkspaceTruth,
      workspaceAdmissionReceipts: {
        getAdmissionReceipt: async (workspaceId: string): Promise<WorkspaceAdmissionReceipt | null> => {
          if (await workspaceRepository.get(workspaceId) === null) return null;
          return rawWorkspaceRepository.getAdmissionReceipt(workspaceId);
        },
        compareAndSwapAdmissionReceipt: async (workspaceId, expectedGeneration, leaseGeneration, receipt): Promise<boolean> => {
          if (await workspaceRepository.get(workspaceId) === null) return false;
          return rawWorkspaceRepository.compareAndSwapAdmissionReceipt(workspaceId, expectedGeneration, leaseGeneration, receipt);
        },
      },
      ...(options.runtimeAdmissionIdentity === undefined ? {} : { runtimeAdmissionIdentity: options.runtimeAdmissionIdentity }),
    },
  );
  const transferRepository = new SqliteGoalWorkspaceTransferRepository(database);
  const goalWorkspaceRelocation = trustedGoalHostReady && options.runtimeAdmissionIdentity !== undefined
    ? new GoalWorkspaceRelocationOrchestrator({
        host: goalRelocationHostFence,
        goals: { getById: (goalId: string): Promise<GoalRecord | null> => goalRepository.getById(goalId) },
        workspaces: goalWorkspacePorts,
        git: { observeWorkspace: observeRegisteredRelocation },
        custody: { readPinned: (operationId: string): Promise<GoalRelocationCustodyPin | null> =>
          goalCustodyPins.readPinned(operationId) },
        transfer: transferRepository,
        runtimeIdentity: options.runtimeAdmissionIdentity,
        validateAdmission: goalRuntimeControlPlane.validateWorkspaceAdmission.bind(goalRuntimeControlPlane),
      })
    : undefined;
  // #210 §4: a Goal admitted from the live canonical commit pins its overlay
  // base there. The merge reconciliation above owns advancing that ref, so an
  // admission pins only what the ref already verifiably contains; a Goal
  // admitted from a historical or feature base is skipped, not failed.
  const goalCanonicalRoot = path.join(dataPath, 'canonical');
  const goalCanonicalRefs = new CanonicalRefStore(goalCanonicalRoot);
  const goalCanonicalOverlays = new GoalOverlayStore(goalCanonicalRoot);
  const goalCanonicalManifests = new CanonicalManifestStore(goalCanonicalRoot, { strictReads: true });
  const goalWorkspaceService = new GoalWorkspaceService(workspaceRepository, new GitAdapter(), {
    canonicalAdmission: {
      pinBaseAtCommit: async (input): Promise<GoalCanonicalAdmissionOutcome> => {
        // Refs are store-wide; only the Goal worktree itself proves which
        // repository the live manifest it names must belong to (#210 §1).
        const repositoryIds = await resolveGoalRepositoryIds(input.worktreePath, undefined, input.traceId);
        if (repositoryIds === null) {
          const detail = `no origin remote in ${input.worktreePath}`;
          process.stderr.write(
            `Unified-MPC Goal canonical pin skipped goal=${input.goalWorkspaceId} reason=repository_unknown detail=${detail}\n`,
          );
          return {
            status: 'skipped',
            reason: 'repository_unknown',
            detail,
          };
        }
        const outcome = await pinGoalBaseAtCommit(goalCanonicalRefs, goalCanonicalOverlays, {
          goalWorkspaceId: input.goalWorkspaceId,
          canonicalRef: canonicalRefForBranch(input.baseBranch),
          commitSha: input.commitSha,
        }, {
          manifests: goalCanonicalManifests,
          expectedRepositoryIds: repositoryIds,
        });
        // A skip is expected without canonical data or on a feature base; a
        // repository mismatch is not, and no client may be watching the create
        // result that also carries it (#210 §11).
        if (outcome.status === 'failed') {
          process.stderr.write(
            `Unified-MPC Goal canonical pin failed goal=${input.goalWorkspaceId} reason=${outcome.reason}\n`,
          );
        } else if (outcome.status === 'skipped' && outcome.reason === 'repository_mismatch') {
          process.stderr.write(
            `Unified-MPC Goal canonical pin skipped goal=${input.goalWorkspaceId} reason=${outcome.reason} detail=${outcome.detail}\n`,
          );
        }
        return outcome;
      },
      releaseBase: async (goalWorkspaceId): Promise<void> => {
        try {
          await goalCanonicalOverlays.delete(goalWorkspaceId);
        } catch (error) {
          // The overlay base is a GC root: a real unlink failure would retain
          // the removed Goal's manifest and artifacts, so surface it here.
          process.stderr.write(
            `Unified-MPC Goal canonical overlay release failed goal=${goalWorkspaceId} `
            + `reason=${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      },
    },
  });

  /**
   * Shared proof for every operation that acts on a live Goal Workspace under
   * the durable goal lease. Same MCP session identity is not ownership proof:
   * the token hash, generation, owner client/session and expiry must all match.
   */
  const requireGoalLeaseProof = async (
    runActor: { readonly clientId: string; readonly sessionId?: string },
    request: {
      readonly workspaceId: string;
      readonly goalId: string;
      readonly leaseToken: string;
      readonly leaseGeneration: number;
    },
    rejectionMessage: string,
  ): Promise<Result<{ readonly leaseExpiresAt: string }>> => {
    const goal = await goalRepository.getById(request.goalId);
    const actualDigest = createHash('sha256').update(request.leaseToken).digest();
    const expectedDigest = Buffer.from(goal?.leaseTokenHash ?? '', 'hex');
    if (goal === null
      || goal.status !== 'active'
      || goal.workspaceId !== request.workspaceId
      || goal.leaseGeneration !== request.leaseGeneration
      || goal.leaseOwnerClientId !== runActor.clientId
      || goal.leaseOwnerSessionId !== (runActor.sessionId?.trim() || runActor.clientId)
      || goal.leaseExpiresAt === undefined
      || Date.parse(goal.leaseExpiresAt) <= Date.now()
      || expectedDigest.length !== actualDigest.length
      || !timingSafeEqual(expectedDigest, actualDigest)) {
      return err(appError('PERMISSION_DENIED', rejectionMessage));
    }
    return ok({ leaseExpiresAt: goal.leaseExpiresAt });
  };
  const goalRunWorkspace: NonNullable<McpApplicationServices['goalRunWorkspace']> = {
    async resolveRunWorkspace(runActor, request) {
      const parent = await workspaceRepository.get(request.workspaceId);
      if (parent === null) return err(appError('WORKSPACE_NOT_FOUND', 'run_goal workspace was not found'));
      if (parent.lifecycleKind === 'goal') {
        if (parent.goalId === undefined) {
          return err(appError('CONFLICT', 'Goal Workspace registration is missing its goal identity', true));
        }
        return ok({ workspaceId: parent.id });
      }
      if (parent.lifecycleKind !== undefined && parent.lifecycleKind !== 'project') {
        return err(appError('INVALID_INPUT', 'run_goal requires a project or Goal Workspace'));
      }
      const legacy = await goalRepository.getByKey(parent.id, request.goalKey);
      if (legacy !== null) {
        return err(appError(
          'CONFLICT',
          'Existing durable goal is bound directly to the project workspace; reconcile or finish that legacy goal before starting a Goal Workspace run',
          true,
          { reason: 'legacy-project-goal-requires-reconciliation' },
        ));
      }
      const goalId = `goal-${createHash('sha256')
        .update([parent.id, request.goalKey].join('\0'))
        .digest('hex')
        .slice(0, 40)}`;
      const existing = (await workspaceRepository.list())
        .find((entry) => entry.lifecycleKind === 'goal'
          && entry.goalId === goalId
          && entry.parentWorkspaceId === parent.id);
      if (existing !== undefined) return ok({ workspaceId: existing.id });

      // A selected feature/detached worktree may contain commits not on the
      // repository base branch. Pin its exact committed head; only a checkout
      // already on the base branch uses the freshly fetched remote commit.
      const currentBranch = await gitService.run(runActor, {
        workspaceId: parent.id,
        args: ['branch', '--show-current'],
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
      if (!currentBranch.ok) return currentBranch;
      if (currentBranch.value.exitCode !== 0) {
        return err(appError('CONFLICT', 'Cannot identify project branch for Goal Workspace admission', true));
      }
      const branchName = currentBranch.value.stdout.trim();
      const baseBranch = await resolveGoalBaseBranch(parent.realRootPath, branchName, mergePolicy, undefined, request.traceId);
      let baseRevision: string | undefined;
      if (branchName !== baseBranch) {
        const history = await gitService.log(runActor, parent.id, { maxCommits: 1 }, undefined, request.traceId);
        if (!history.ok) return history;
        const head = history.value.entries[0]?.hash;
        if (head === undefined || !/^[0-9a-f]{40}$/.test(head)) {
          return err(appError('CONFLICT', 'Cannot pin the selected feature branch commit', true));
        }
        baseRevision = head;
      }
      const created = await goalWorkspaceService.create({
        goalId,
        parentWorkspaceId: parent.id,
        branchName: `goal/${goalId}`,
        baseBranch,
        ...(baseRevision === undefined ? {} : { baseRevision }),
        ...(runActor.sessionId === undefined ? {} : { ownerSessionId: runActor.sessionId }),
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
      if (created.ok) {
        const canonicalAdmission = created.value.canonicalAdmission;
        return ok({
          workspaceId: created.value.workspace.id,
          ...(canonicalAdmission === undefined ? {} : { canonicalAdmission }),
        });
      }

      const raced = (await workspaceRepository.list())
        .find((entry) => entry.lifecycleKind === 'goal'
          && entry.goalId === goalId
          && entry.parentWorkspaceId === parent.id);
      return raced === undefined ? created : ok({ workspaceId: raced.id });
    },
    async admitRunWorkspace(runActor, request) {
      const goalWorkspace = await workspaceRepository.get(request.workspaceId);
      if (goalWorkspace === null
        || goalWorkspace.lifecycleKind !== 'goal'
        || goalWorkspace.goalId !== request.goalId) {
        return err(appError('WORKSPACE_ADMISSION_STALE', 'Durable goal does not own the requested Goal Workspace', true));
      }
      const ownerId = `${runActor.clientId}:${runActor.sessionId ?? 'sessionless'}`;
      const writer = await goalWorkspaceService.synchronizeWriterLease(
        request.goalId,
        ownerId,
        request.leaseGeneration,
        request.leaseExpiresAt,
      );
      if (!writer.ok) return writer;

      const bootstrapped = await goalRuntimeControlPlane.bootstrapWorkspace(
        request.workspaceId,
        undefined,
        request.traceId,
      );
      if (bootstrapped.admission?.status !== 'ADMITTED'
        || bootstrapped.admission.admissionGeneration === undefined) {
        return err(appError(
          'WORKSPACE_ADMISSION_STALE',
          `Goal Workspace admission could not be established: ${bootstrapped.admission?.reason ?? 'admission-unavailable'}`,
          true,
        ));
      }
      return ok({ admissionGeneration: bootstrapped.admission.admissionGeneration });
    },
    async recoverRunWorkspace(runActor, request) {
      const proof = await requireGoalLeaseProof(
        runActor,
        request,
        'Stale or invalid goal lease proof; admission retry rejected',
      );
      if (!proof.ok) return proof;
      const leaseExpiresAt = proof.value.leaseExpiresAt;
      const stagedRecovery = request.stagedRecovery;
      const unstagedRecovery = request.unstagedRecovery;
      if (stagedRecovery === undefined && unstagedRecovery === undefined) {
        return goalRunWorkspace.admitRunWorkspace(runActor, {
          workspaceId: request.workspaceId,
          goalId: request.goalId,
          leaseGeneration: request.leaseGeneration,
          leaseExpiresAt,
          ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
        });
      }
      if (stagedRecovery !== undefined && unstagedRecovery !== undefined) {
        return err(appError('INVALID_INPUT', 'Use stagedRecovery or unstagedRecovery, not both'));
      }

      const recoveryKind = stagedRecovery !== undefined ? 'staged' : 'unstaged';
      const recovery = stagedRecovery ?? unstagedRecovery!;
      const goalWorkspace = await workspaceRepository.get(request.workspaceId);
      if (goalWorkspace === null || goalWorkspace.lifecycleKind !== 'goal'
        || goalWorkspace.goalId !== request.goalId || goalWorkspace.goalWorkspaceKind !== 'git_worktree') {
        return err(appError('WORKSPACE_ADMISSION_STALE', `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery requires the exact owned Git Goal Workspace`, true));
      }
      const ownerId = `${runActor.clientId}:${runActor.sessionId ?? 'sessionless'}`;
      const writer = await goalWorkspaceService.synchronizeWriterLease(
        request.goalId,
        ownerId,
        request.leaseGeneration,
        leaseExpiresAt,
      );
      if (!writer.ok) return writer;

      const receipt = await rawWorkspaceRepository.getAdmissionReceipt(request.workspaceId);
      if (receipt === null
        || receipt.admissionGeneration !== recovery.expectedAdmissionGeneration
        || receipt.expectedWorkspaceHead !== recovery.expectedWorkspaceHead
        || receipt.observedWorkspaceHead !== recovery.expectedWorkspaceHead
        || receipt.goalId !== request.goalId
        || receipt.writeLeaseGeneration > request.leaseGeneration
        || receipt.invalidatedAt !== undefined) {
        return err(appError('WORKSPACE_ADMISSION_STALE', `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery no longer matches the prior owner admission receipt`, true));
      }

      const observed = await goalWorkspaceTruth.readAdmission(request.workspaceId, request.traceId);
      if (observed.workspaceKind !== 'git'
        || observed.workspaceHead !== recovery.expectedWorkspaceHead
        || observed.goalId !== request.goalId
        || observed.projectId !== receipt.projectId
        || observed.repositoryIdentity !== receipt.repositoryIdentity
        || observed.gitCommonDirIdentity !== receipt.gitCommonDirIdentity
        || observed.worktreeIdentity !== receipt.worktreeIdentity
        || observed.branchName !== receipt.branchName
        || observed.baseRef !== receipt.baseRef
        || observed.baseSha !== receipt.resolvedBaseSha
        || observed.mergeBaseSha !== receipt.mergeBaseSha
        || (observed.remoteGoalSha ?? undefined) !== receipt.remoteGoalSha
        || observed.writerLeaseGeneration !== request.leaseGeneration) {
        return err(appError('WORKSPACE_ADMISSION_STALE', `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery detected repository, branch, HEAD, base, or lease drift`, true));
      }

      const status = await gitService.status(runActor, request.workspaceId, undefined, request.traceId);
      if (!status.ok) return status;
      const changedEntries = recoveryKind === 'staged'
        ? status.value.entries.filter((entry) => entry.indexStatus !== ' ' && entry.indexStatus !== '?' && entry.indexStatus !== '!')
        : status.value.entries.filter((entry) => entry.worktreeStatus !== ' ' && entry.worktreeStatus !== '?' && entry.worktreeStatus !== '!');
      const expectedPathInput = recoveryKind === 'staged'
        ? stagedRecovery!.expectedStagedPaths
        : unstagedRecovery!.expectedUnstagedPaths;
      const exactModeOnly = changedEntries.length === status.value.entries.length
        && changedEntries.length > 0
        && changedEntries.every((entry) => recoveryKind === 'staged'
          ? entry.worktreeStatus === ' '
          : entry.indexStatus === ' ');
      const expectedPaths = [...new Set(expectedPathInput.map((entry) => entry.replaceAll('\\', '/')))].sort();
      const observedPaths = changedEntries.map((entry) => entry.path.replaceAll('\\', '/')).sort();
      if (!exactModeOnly || expectedPaths.length !== expectedPathInput.length
        || expectedPaths.length !== observedPaths.length
        || expectedPaths.some((entry, index) => entry !== observedPaths[index])) {
        return err(appError('WORKSPACE_ADMISSION_STALE',
          `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery paths do not exactly match the approved ${recoveryKind}-only delta`, true));
      }

      const diff = await gitService.diff(runActor, request.workspaceId, {
        ...(recoveryKind === 'staged' ? { staged: true } : {}),
        maxBytes: 1024 * 1024,
      }, undefined, request.traceId);
      if (!diff.ok) return diff;
      if (diff.value.truncated) {
        return err(appError('WORKSPACE_ADMISSION_STALE',
          `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery diff exceeded the bounded verification budget`, true));
      }
      const diffSha256 = createHash('sha256').update(diff.value.patch).digest('hex');
      const expectedDiffSha256 = recoveryKind === 'staged'
        ? stagedRecovery!.expectedStagedDiffSha256
        : unstagedRecovery!.expectedUnstagedDiffSha256;
      if (!timingSafeEqual(
        Buffer.from(diffSha256, 'hex'),
        Buffer.from(expectedDiffSha256.toLowerCase(), 'hex'),
      )) {
        return err(appError('WORKSPACE_ADMISSION_STALE',
          `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery diff hash does not match the approved delta`, true));
      }

      let recoveredGeneration: number;
      try {
        recoveredGeneration = recoveryKind === 'staged'
          ? await goalRuntimeControlPlane.recoverStagedWorkspaceAdmission({
              callId: `staged-recovery:${diffSha256}`,
              workspaceId: request.workspaceId,
              goalId: request.goalId,
              leaseGeneration: request.leaseGeneration,
              admissionGeneration: recovery.expectedAdmissionGeneration,
              expectedWorkspaceHead: recovery.expectedWorkspaceHead,
              expectedStagedFingerprint: observed.stagedFingerprint ?? '',
              ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
            })
          : await goalRuntimeControlPlane.recoverUnstagedWorkspaceAdmission({
              callId: `unstaged-recovery:${diffSha256}`,
              workspaceId: request.workspaceId,
              goalId: request.goalId,
              leaseGeneration: request.leaseGeneration,
              admissionGeneration: recovery.expectedAdmissionGeneration,
              expectedWorkspaceHead: recovery.expectedWorkspaceHead,
              expectedDirtyFingerprint: observed.dirtyFingerprint ?? '',
              expectedStagedFingerprint: observed.stagedFingerprint ?? '',
              ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
            });
      } catch {
        return err(appError('WORKSPACE_ADMISSION_STALE',
          `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery lost its exact owner/source proof or durable compare-and-swap`, true));
      }
      const recoveredReceipt = await rawWorkspaceRepository.getAdmissionReceipt(request.workspaceId);
      const recoveredFingerprintMatches = recoveryKind === 'staged'
        ? recoveredReceipt?.stagedFingerprint === observed.stagedFingerprint
        : recoveredReceipt?.dirtyFingerprint === observed.dirtyFingerprint
          && recoveredReceipt?.stagedFingerprint === observed.stagedFingerprint;
      if (recoveredReceipt === null
        || recoveredReceipt.admissionGeneration !== recoveredGeneration
        || recoveredGeneration !== recovery.expectedAdmissionGeneration + 1
        || recoveredReceipt.expectedWorkspaceHead !== recovery.expectedWorkspaceHead
        || !recoveredFingerprintMatches
        || recoveredReceipt.writeLeaseGeneration !== request.leaseGeneration
        || recoveredReceipt.runtimeGeneration !== options.runtimeAdmissionIdentity?.runtimeGeneration) {
        return err(appError('WORKSPACE_ADMISSION_STALE',
          `${recoveryKind === 'staged' ? 'Staged' : 'Unstaged'} admission recovery receipt could not be verified after capture`, true));
      }
      return ok({ admissionGeneration: recoveredGeneration });
    },
    async rebaseRunWorkspace(runActor, request) {
      const proof = await requireGoalLeaseProof(
        runActor,
        request,
        'Stale or invalid goal lease proof; guarded rebase rejected',
      );
      if (!proof.ok) return proof;
      const goal = await goalRepository.getById(request.goalId);
      const checkpoint = goal?.checkpoints.at(-1);
      if (goal === null || checkpoint === undefined) {
        return ok({
          status: 'RECOVERY_REQUIRED' as const,
          reason: 'durable_checkpoint_missing',
        });
      }
      const goalWorkspace = await workspaceRepository.get(request.workspaceId);
      if (goalWorkspace === null || goalWorkspace.lifecycleKind !== 'goal'
        || goalWorkspace.goalId !== request.goalId) {
        return err(appError('WORKSPACE_ADMISSION_STALE', 'Guarded rebase requires the exact owned Goal Workspace', true));
      }
      const ownerId = `${runActor.clientId}:${runActor.sessionId ?? 'sessionless'}`;
      const writer = await goalWorkspaceService.synchronizeWriterLease(
        request.goalId,
        ownerId,
        request.leaseGeneration,
        proof.value.leaseExpiresAt,
      );
      if (!writer.ok) return writer;
      const lease = { leaseId: writer.value.leaseId, generation: writer.value.generation };

      const observed = await goalWorkspaceTruth.readAdmission(request.workspaceId, request.traceId);
      if (observed.workspaceKind !== 'git' || observed.workspaceHead === undefined) {
        return ok({
          status: 'RECOVERY_REQUIRED' as const,
          reason: 'workspace_head_unavailable',
        });
      }
      const existing = await rawWorkspaceRepository.getAdmissionReceipt(request.workspaceId);
      if (existing === null) {
        return ok({
          status: 'RECOVERY_REQUIRED' as const,
          reason: 'admission_receipt_missing',
        });
      }
      if (existing.invalidatedAt !== undefined) {
        return ok({
          status: 'RECOVERY_REQUIRED' as const,
          reason: 'admission_receipt_invalidated',
        });
      }
      if (existing.admissionGeneration !== request.expectedAdmissionGeneration) {
        return ok({
          status: 'RECOVERY_REQUIRED' as const,
          reason: 'admission_generation_mismatch',
        });
      }

      // The live admission pass never records checkpoint evidence, while the
      // guarded rebase requires it. Bind the exact durable checkpoint and the
      // observed HEAD into the receipt the rebase consumes; the rebase then
      // re-validates every field before moving any history.
      const recorded = await goalWorkspaceService.recordCheckpoint(request.goalId, checkpoint.id, lease);
      if (!recorded.ok) return recorded;
      let admissionGeneration = existing.admissionGeneration;
      const alreadyBound = existing.checkpointId === checkpoint.id
        && existing.checkpointRevision === checkpoint.revision
        && existing.expectedWorkspaceHead === observed.workspaceHead;
      if (!alreadyBound) {
        const runtime = options.runtimeAdmissionIdentity;
        if (runtime === undefined) {
          return ok({
            status: 'RECOVERY_REQUIRED' as const,
            reason: 'runtime_admission_identity_missing',
          });
        }
        const captured = await goalWorkspaceService.captureAdmission({
          workspaceId: request.workspaceId,
          checkpointId: checkpoint.id,
          checkpointRevision: checkpoint.revision,
          checkpointHead: observed.workspaceHead,
          workflowVersion: 1,
          runtime,
          ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
        });
        if (!captured.ok) {
          return ok({
            status: 'RECOVERY_REQUIRED' as const,
            reason: 'admission_capture_conflict',
          });
        }
        admissionGeneration = captured.value.admissionGeneration;
      }

      return goalWorkspaceService.rebaseStaleBase({
        goalId: request.goalId,
        expectedAdmissionGeneration: admissionGeneration,
        lease,
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
    },
  };

  const agentSwarmService = new AgentSwarmService(
    new SqliteAgentSwarmRepository(database),
    codexService,
    undefined,
    undefined,
    {
      resourceAdmissionController,
      managedResourceBindings,
      workspaceAdmissionProjection: goalRuntimeControlPlane,
      recordAdmissionTrace: (event): void => {
        if (event.trace.callId === undefined) return;
        recordResourceAdmissionTrace({
          projection: traceProjection,
          toolName: event.trace.toolName,
          traceContext: event.trace.traceContext,
          callId: event.trace.callId,
          workspaceId: event.workspaceId,
          ...(event.trace.goalId === undefined ? {} : { goalId: event.trace.goalId }),
          ...(event.trace.executionGeneration === undefined ? {} : { executionGeneration: event.trace.executionGeneration }),
          queuedWaitMs: event.queuedWaitMs,
          durationMs: event.durationMs,
          decision: event.decision,
        });
      },
    },
  );
  const taskCancellation = new GoalTaskCancellationService([
    { provider: 'process', cancelForGoal: processService.cancelForGoal.bind(processService) },
    { provider: 'codex', cancelForGoal: codexService.cancelForGoal.bind(codexService) },
    { provider: 'shell', cancelForGoal: capabilityRuntime.shell.cancelForGoal.bind(capabilityRuntime.shell) },
    { provider: 'agent_swarm', cancelForGoal: agentSwarmService.cancelForGoal.bind(agentSwarmService) },
  ]);
  const goalMutationFence = new GoalMutationFenceService(goalRepository, {
    taskStateReader: new RuntimeGoalManagedTaskStateReader({
      process: processService,
      codex: codexService,
      shell: capabilityRuntime.shell,
      agentSwarm: agentSwarmService,
    }),
    runtimeEvents: goalRuntimeControlPlane,
    validateAdmission: goalRuntimeControlPlane.validateWorkspaceAdmission.bind(goalRuntimeControlPlane),
    recordSuccessfulMutation: goalRuntimeControlPlane.recordSuccessfulWorkspaceMutation.bind(goalRuntimeControlPlane),
  });
  const goalWorktreeClassifier: { current?: NonNullable<McpApplicationServices['goalWorktrees']> } = {};
  // #19 §13: goal cancellation revokes the approvals that goal registered, and a
  // spend under a goal that has since gone terminal refuses instead of trusting
  // the row alone — cancellation is a sweep, so a request admitted just before it
  // could otherwise land after it.
  const approvalGoalLiveness = {
    async isGoalLive(workspaceId: string, goalId: string): Promise<boolean> {
      const goal = await goalRepository.getById(goalId);
      return goal !== null && goal.workspaceId === workspaceId
        && isLiveApprovalGoalStatus(goal.status);
    },
  };
  const approvalRequestRepository = new SqliteApprovalRequestRepository(database);
  const approvalRequestService = new ApprovalRequestService(approvalRequestRepository, {
    eventSink: combineApprovalLifecycleEventSinks([
      createApprovalAuditEventSink(auditService, {
        actorId: 'approval-runtime',
        actorName: 'Unified Approval Runtime',
      }),
      createApprovalRuntimeEventSink({
        publisher: goalRuntimeControlPlane,
        approvals: approvalRequestRepository,
      }),
    ]),
    goalLiveness: approvalGoalLiveness,
  });
  const goalService = new GoalContinuationService(workspaceRepository, goalRepository, {
    scheduledContinuations: goalRepository,
    workerLiveness: goalMutationFence,
    taskCancellation,
    requestCancellation,
    approvalCancellation: approvalRequestService,
    goalExecutions: goalRepository,
    executionCancellation: goalRepository,
    runtimeEvents: goalRuntimeControlPlane,
    // #131: durable goal generation pins ride the same structural store the read tools use.
    structuralReferences: new SqliteStructuralRecordStore(database),
    // The reconciler is constructed below with the full runtime services; the
    // delegate keeps this seam typed without reordering the runtime graph.
    goalWorktrees: {
      async classify(request): Promise<Result<GoalWorktreeClassificationReport>> {
        const classifier = goalWorktreeClassifier.current;
        return classifier === undefined
          ? err(appError('INTERNAL_ERROR', 'Goal worktree classification is unavailable'))
          : classifier.classify(request);
      },
    },
  });
  const scheduledContinuationService = new ScheduledContinuationService(goalRepository, {
    workerLiveness: goalMutationFence,
    workspaceIsActive: async (workspaceId: string): Promise<boolean> => (await workspaceRepository.get(workspaceId)) !== null,
  });
  const goalRuntimeReconciliation = new GoalRuntimeReconciliationService(
    goalRepository,
    goalRuntimeSnapshots,
    goalRuntimeEvents,
    goalRepository,
    goalMutationFence,
  );
  const goalRuntimeRecoveryReady = (async (): Promise<void> => {
    // Runtime reconciliation is registration-scoped, never Web selection/default scoped.
    // A project may keep durable work running while it is outside the current UI context.
    for (const registeredWorkspace of await rawWorkspaceRepository.list()) {
      await goalRuntimeControlPlane.bootstrapWorkspace(registeredWorkspace.id);
      await goalRuntimeReconciliation.reconcileWorkspace(registeredWorkspace.id);
    }
  })();
  const managedResourceRecoveryReady = managedResourceRecovery.start().then(() => undefined);
  // #145 U5: durable heavy-job queue state. This process owns its rows through
  // a per-process owner id, proves liveness with heartbeats, and reconciles
  // stale rows so a dead owner can never hold queue capacity forever.
  const heavyJobQueue = new SqliteHeavyJobQueueRepository(database);
  const heavyJobQueueRecovery = new HeavyJobQueueRecoveryService(heavyJobQueue, {
    currentOwnerId: heavyJobQueue.ownerId,
  });
  heavyJobQueue.startHeartbeat();
  const heavyJobQueueRecoveryTimer = setInterval(() => {
    try {
      traceProjection.prune(Date.now());
      heavyJobQueueRecovery.reconcileOnce();
      // Parked declared shell runs follow the same sweep: once a dead owner's
      // queue row is orphaned, this runtime adopts it and starts the reserved
      // worker without a caller retry (#145 restart re-attachment).
      void capabilityRuntime.shell.recoverParkedHeavy().catch(() => undefined);
    } catch {
      // A failed sweep must not take the runtime down; the next sweep retries.
    }
  }, HEAVY_JOB_QUEUE_RECOVERY_INTERVAL_MS);
  heavyJobQueueRecoveryTimer.unref?.();
  const heavyJobQueueRecoveryReady = (async (): Promise<void> => {
    heavyJobQueueRecovery.reconcileOnce();
    await capabilityRuntime.shell.recoverParkedHeavy().catch(() => undefined);
  })();
  // #297 S2a: reclaim publish credential leases whose TTL passed. `open` already
  // refuses an expired lease, so this timer is what actually deletes an abandoned
  // `publish-<leaseId>` secret. It runs on start and hourly, never blocks boot,
  // and never rejects: a Secret Service outage must not take the runtime down.
  const publishCredentialSweep = startPublishCredentialSweep({
    leases: publishCredentials,
    audit: auditService,
  });
  const recoveryReady = Promise.all([
    fileRecoveryReady,
    goalRuntimeRecoveryReady,
    managedResourceRecoveryReady,
    heavyJobQueueRecoveryReady,
  ]).then(() => undefined);
  // Callers await this to learn whether recovery succeeded, but a stdio host can
  // also be torn down (or lose its client) before it ever awaits. Mark the
  // rejection handled so a failed recovery stays observable through the same
  // promise instead of terminating the process as an unhandled rejection.
  void recoveryReady.catch(() => undefined);
  const actor: FileActor = { clientId: 'cli-mcp-stdio', clientName: 'Unified-MPC-Server CLI' };
  const sharedActivityLease = createSharedActivityLease(process.env.TUNNEL_CLIENT_PROFILE_DIR);
  const activityReady = sharedActivityLease.then(async (lease) => lease?.initialize());
  const sharedActivitySink: ActivitySink = {
    async record(event: ActivitySinkEvent): Promise<void> {
      await (await sharedActivityLease)?.record(event);
    },
  };
  const durableActivitySink = createFileActivitySink(mcpActivityLogPath(dataPath), { maxBytes: activityLogMaxBytes() });
  // The authority is what answers "did the handle end"; the runtime never asks a
  // store directly, so a provider gains a verdict by gaining an adapter. It is
  // created before the services with no adapter, and `unknown` closes nothing, so
  // the sink cannot release a pin on a store it has not been given yet.
  const deferredClosureAuthority: { current: DeferredClosureAuthority } = {
    current: createDeferredClosureAuthority({}),
  };
  /**
   * #170 freshness: a handle-returning call ends, but its `completed` row is not
   * evidence the work did. Ask the authority that owns each recorded handle; only
   * it may close the pin. A launcher returns while its process is still live, so
   * every later completion in the workspace retries the calls this runtime opened
   * — the pin is released by the first request that finds them gone, never by
   * another host's view. Best-effort by contract: an unclosed pin errs closed.
   */
  const sweepDeferredClosure = async (event: ActivitySinkEvent): Promise<void> => {
    if (event.workspaceId === undefined) return;
    if (event.phase === 'started' && ownsDeferredHandle(event.toolName)) {
      rememberDeferredCall(event.callId, event.workspaceId);
      return;
    }
    if (event.phase !== 'completed') return;
    const completedWorkspaceId = event.workspaceId;
    if (
      !ownsDeferredHandle(event.toolName)
      && ![...ownDeferredHandleCalls.values()].includes(completedWorkspaceId)
    ) return;
    try {
      // The handles this probe accounted for are forgotten instead of costing a
      // store read plus a journal UPDATE on every later completion. The completing
      // call is this runtime's own: its `started` event is where the ownership
      // came from, so it may be judged even when the memory cap has since evicted
      // it from the map.
      await settleRememberedCalls({
        remembered: ownDeferredHandleCalls,
        workspaceId: completedWorkspaceId,
        additionalOwnedCallIds: ownsDeferredHandle(event.toolName) ? [event.callId] : [],
        maxRemembered: MAX_REMEMBERED_DEFERRED_CALLS,
        probe: async (ownedCallIds) => closeJudgedDeferredCalls({
          journal: workspaceJournal,
          handles: deferredHandles,
          authority: deferredClosureAuthority.current,
          operationKinds: [...DEFERRED_CLOSURE_OPERATION_KINDS],
          workspaceFallbackKinds: PROCESS_HANDLE_TOOLS,
          actor,
          workspaceId: completedWorkspaceId,
          ownedCallIds,
          closedAt: event.timestamp,
        }),
      });
    } catch (error) {
      process.stderr.write(
        `Unified-MPC workspace journal closure failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
  const activityTracker = new ActivityTracker({
    async record(event: ActivitySinkEvent): Promise<void> {
      // Publish starts before slower durable evidence so updater quiet-time
      // cannot overlap a newly accepted remote call. Publish completion last.
      await composeActivitySinks(event.phase === 'started'
        ? [sharedActivitySink, durableActivitySink]
        : [durableActivitySink, sharedActivitySink]).record(event);
    },
  }, createActivityRecordErrorSink({ label: options.activityDiagnosticsLabel ?? 'Unified-MPC' }), {
    async record(event: ActivitySinkEvent, detail): Promise<void> {
      await auditService.recordMcpTool({
        actorId: actor.clientId,
        actorName: actor.clientName,
        ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
        ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
        toolName: event.toolName,
        callId: event.callId,
        phase: event.phase,
        ...(event.targetSummary === undefined ? {} : { targetSummary: event.targetSummary }),
        targetDetail: event.targetDetail ?? decodeActivityTargetReference(undefined, event.targetSummary),
        ...(detail === undefined ? {} : { activityTargetDetail: detail }),
        resultCode: event.resultCode,
        ...(event.resultMessage === undefined ? {} : { resultMessage: event.resultMessage }),
        ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
        ...(event.traceParent === undefined ? {} : { traceParent: event.traceParent }),
        ...(event.authorizationMode === undefined ? {} : { authorizationMode: event.authorizationMode }),
        durationMs: event.durationMs,
        timestamp: event.timestamp,
      });
      if (event.workspaceId !== undefined && RECOVERY_JOURNAL_TOOLS.has(event.toolName)) {
        try {
          workspaceJournal.append({
            workspaceId: event.workspaceId,
            operationKind: event.toolName,
            toolName: event.toolName,
            callId: event.callId,
            phase: event.phase,
            status: event.phase === 'started' ? 'started' : 'completed',
            resultCode: event.resultCode,
            ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
            ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
            ...(event.goalId === undefined || event.executionGeneration === undefined
              ? {}
              : { goalId: event.goalId, executionGeneration: event.executionGeneration }),
            recordedAt: event.timestamp,
          });
        } catch (error) {
          // Best-effort by contract: a journal write must never fail the tool
          // call it describes. The audit entry above already succeeded. It must
          // still be visible: a silently missing `started` row reads as "no
          // durable references" in a fail-closed cleanup decision.
          process.stderr.write(
            `Unified-MPC workspace journal append failed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      }
      // Runs for every completion in the workspace, journaled or not: the
      // release point must not depend on which tool the next request happens to be.
      await sweepDeferredClosure(event);
    },
  }, traceProjection);
  // #80 slice 3: read-only worktree lifecycle inspection. The ownership ledger
  // is shared runtime state (read lazily, never cached twice), and a workspace
  // that still holds a live goal lease can never be reported cleanable, so a
  // failing lease probe fails the whole call closed.
  let goalWorktreeLedgerReader: ReturnType<typeof createGoalWorktreeLedgerReader> | undefined;
  const goalWorktrees: NonNullable<McpApplicationServices['goalWorktrees']> = createGoalWorktreeReconciliationPort({
    listLedgerEntries: async () => {
      goalWorktreeLedgerReader ??= createGoalWorktreeLedgerReader({ services, actor });
      return goalWorktreeLedgerReader();
    },
    listActivelyLeasedWorkspaceIds: async () => {
      const goals = await goalRepository.list({ status: 'active', limit: 200 });
      const now = new Date().toISOString();
      return [...new Set(goals
        .filter((goal) => goal.leaseExpiresAt === undefined || goal.leaseExpiresAt > now)
        .map((goal) => goal.workspaceId))];
    },
  });
  goalWorktreeClassifier.current = goalWorktrees;
  const services: McpApplicationServices = {
    platform: process.platform,
    runtimeStatePath: path.join(dataPath, 'upgrade-runtime.json'),
    runtimeTiming: () => ({
      mcpPollWaitSeconds: parseIntegerSetting(settingsRepository.get(USER_SETTING_KEYS.mcpPollWaitSeconds), DEFAULT_MCP_POLL_WAIT_SECONDS, MIN_CONFIGURABLE_WAIT_SECONDS, MAX_CONFIGURABLE_WAIT_SECONDS),
    }),
    runtimeDiagnostics: () => ({
      toolAvailabilitySubscriptions: toolAvailabilityService.listenerCount(),
      traceEntries: traceProjection.size,
      traceDroppedEntries: traceProjection.droppedCount,
      traceExpiredEntries: traceProjection.expiredCount,
    }),
    traceProjection,
    localProviders: () => ({
      ...(settingsRepository.get(USER_SETTING_KEYS.pdfProviderPath)?.trim() ? { pdfProvider: settingsRepository.get(USER_SETTING_KEYS.pdfProviderPath)!.trim() } : {}),
      lspCommands: parseStringRecordSetting(settingsRepository.get(USER_SETTING_KEYS.lspCommands)),
    }),
    capabilities: capabilityRuntime.service,
    extensions,
    contextBroker,
    heavyJobQueue,
    heavyJobFairness: shellHeavyAdmission,
    canonicalIndexStatus: async (options) => {
      assertStorageIdentitySafe(dataPath);
      const canonicalRoot = path.join(dataPath, 'canonical');
      const report = await canonicalStatus({
        refs: new CanonicalRefStore(canonicalRoot),
        manifests: new CanonicalManifestStore(canonicalRoot),
        pins: new RevisionPinRegistry(canonicalRoot),
        overlays: new GoalOverlayStore(canonicalRoot),
        quarantine: new ArtifactQuarantineStore(canonicalRoot),
        jobs: new IndexJobLedger(canonicalRoot),
      });
      // The MCP tool bounds again; this keeps the bound true for every caller of
      // the service, including a future one that does not re-slice.
      return options?.limit === undefined ? report : boundCanonicalStatusReport(report, options.limit);
    },
    canonicalRevisionList: async (options) => {
      assertStorageIdentitySafe(dataPath);
      const canonicalRoot = path.join(dataPath, 'canonical');
      return canonicalRevisionList({
        refs: new CanonicalRefStore(canonicalRoot),
        manifests: new CanonicalManifestStore(canonicalRoot),
        pins: new RevisionPinRegistry(canonicalRoot),
        overlays: new GoalOverlayStore(canonicalRoot),
        jobs: new IndexJobLedger(canonicalRoot),
        providerGenerations: new ProviderGenerationLedger(canonicalRoot),
      }, options);
    },
    canonicalGcStatus: async () => {
      assertStorageIdentitySafe(dataPath);
      const canonicalRoot = path.join(dataPath, 'canonical');
      return gcStatus(
        { quarantine: new ArtifactQuarantineStore(canonicalRoot), lease: new GcLeaseStore(canonicalRoot) },
        { now: new Date() },
      );
    },
    codeIntelligence: {
      // The same store the CLI uses, addressed by the same identity resolution.
      // The pin is taken by `runStructuralQuery` for the whole read, so a guarded
      // delete during this call sees the reference and answers CONFLICT.
      query: async (input) => {
        try {
          const root = await resolveStructuralRoot(input, async (workspaceId) => {
            const workspaceRow = await workspaceRepository.get(workspaceId);
            return workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
          });
          if (root === undefined) {
            return { ok: false as const, reason: 'error' as const, message: `workspace ${input.workspaceId} was not found` };
          }
          const ref = input.ref ?? DEFAULT_STRUCTURAL_REF;
          const identity = await resolveStructuralIdentity(root, ref, dataPath);
          if (!identity.ok) {
            return { ok: false as const, reason: 'error' as const, message: identity.error.message };
          }
          const store = new SqliteStructuralRecordStore(database);
          // Identity-addressed presence: a generation older than any `listGenerations`
          // page is still a hit, so absence is a fact and never an inferred empty page.
          const present = await store.hasGeneration({ identity: identity.value });
          if (!present.ok) {
            return { ok: false as const, reason: 'error' as const, message: present.error.message };
          }
          if (!present.value) {
            return {
              ok: false as const,
              reason: 'no-generation' as const,
              message: `no structural generation is stored for ${ref}`,
            };
          }
          // #131 §4: a goal workspace reads its logical view (shared base + overlay
          // delta); a stale overlay refuses the query instead of answering from base.
          const workspaceRow = await workspaceRepository.get(input.workspaceId);
          let overlay: ResolvedStructuralOverlayDelta | null = null;
          if (workspaceRow?.lifecycleKind === 'goal' && workspaceRow.goalId) {
            const delta = await structuralOverlayDelta({
              overlays: new GoalOverlayStore(path.join(dataPath, 'canonical')),
              goalWorkspaceId: input.workspaceId,
              rootPath: root,
              identity: identity.value,
              secretSuppressions: parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
            });
            if (!delta.ok) {
              return { ok: false as const, reason: 'error' as const, message: delta.error.message };
            }
            overlay = delta.value;
          }
          const request: StructuralQueryRequest = input.query === 'symbols'
            ? {
                query: 'symbols',
                limit: input.limit,
                ...(input.name === undefined ? {} : { name: input.name }),
                ...(input.pathPrefix === undefined ? {} : { pathPrefix: input.pathPrefix }),
              }
            : input.query === 'callers'
              ? { query: 'callers', name: input.name, limit: input.limit }
              : input.query === 'references'
                ? { query: 'references', name: input.name, limit: input.limit }
                : input.query === 'heritage'
                  ? { query: 'heritage', name: input.name, limit: input.limit }
                  : input.query === 'dependents'
                ? { query: 'dependents', targetPath: input.targetPath, limit: input.limit }
                : input.query === 'imports'
                  ? { query: 'imports', filePath: input.filePath, limit: input.limit }
                  : input.query === 'callees'
                    ? { query: 'callees', filePath: input.filePath, limit: input.limit }
                    : input.query === 'skeleton'
                      ? { query: 'skeleton', filePath: input.filePath, limit: input.limit }
                      : { query: 'summary', limit: input.limit };
          const answer = await runStructuralQuery({
            store,
            references: store,
            identity: identity.value,
            // #131: a goal workspace's reads pin as the goal, so retention deletion observes
            // the goal reference instead of an anonymous capability read.
            holder: structuralHolderForWorkspace(workspaceRow),
            request,
            ...(overlay === null ? {} : { overlay }),
          });
          if (!answer.ok) {
            return { ok: false as const, reason: 'error' as const, message: answer.error.message };
          }
          return {
            ok: true as const,
            report: composeStructuralQueryReport({
              request,
              generationId: structuralGenerationId(identity.value),
              answer: answer.value,
            }),
          };
        } catch (error) {
          return {
            ok: false as const,
            reason: 'error' as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
      // #131 item 13 option B: the writer behind `code index`, now reachable through the
      // server surface where the process-owned admission controller is authoritative.
      index: async (input, signal) => {
        // The admission lease is already held when this port runs, so a request that
        // was cancelled before the first read must release it without resolving git.
        if (signal?.aborted === true) {
          return err(appError('PROCESS_TIMEOUT', 'structural indexing cancelled before it started', true));
        }
        try {
          const root = await resolveStructuralRoot(input, async (workspaceId) => {
            const workspaceRow = await workspaceRepository.get(workspaceId);
            return workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
          });
          if (root === undefined) {
            return err(appError('WORKSPACE_NOT_FOUND', `workspace ${input.workspaceId} was not found`));
          }
          // The tool's containment check is lexical, and a symlink inside a workspace can
          // still point at another repository. The writer reads that tree, so resolve both
          // sides before indexing and refuse an escape the read tools would not observe.
          if (input.path !== undefined) {
            const workspaceRow = await workspaceRepository.get(input.workspaceId);
            const registeredRoot = workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
            const [resolvedRoot, resolvedRegistered] = await Promise.all([
              fs.promises.realpath(root).catch(() => undefined),
              registeredRoot === undefined ? Promise.resolve(undefined) : fs.promises.realpath(registeredRoot).catch(() => undefined),
            ]);
            if (resolvedRoot === undefined || resolvedRegistered === undefined || !isHostPathWithin(resolvedRegistered, resolvedRoot)) {
              return err(appError('PATH_OUTSIDE_WORKSPACE', 'structural indexing path resolves outside the workspace root'));
            }
          }
          // Indexing needs a promoted identity, and the generation is addressed by that
          // identity, so the reported ref and commit are the ones that were stored.
          const identity = await resolveStructuralIdentity(root, input.ref ?? DEFAULT_STRUCTURAL_REF, dataPath, input.traceId);
          if (!identity.ok) return err(identity.error);
          const indexed = await indexStructuralWorkspace({
            repositoryRoot: root,
            identity: identity.value,
            store: new SqliteStructuralRecordStore(database),
            secretSuppressions: parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
            ...(signal === undefined ? {} : { signal }),
            ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
          });
          if (!indexed.ok) return err(indexed.error);
          const generation = indexed.value.generation;
          return ok({
            generationId: generation.generationId,
            ref: identity.value.ref,
            commitSha: identity.value.commit_sha,
            repositoryId: identity.value.repository_id,
            fileCount: generation.fileCount,
            ...(generation.skippedPaths === undefined ? {} : { skippedPaths: generation.skippedPaths }),
            ...(generation.skippedTruncated === undefined ? {} : { skippedTruncated: generation.skippedTruncated }),
          });
        } catch (error) {
          return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
        }
      },
      // The same identity rules as `query`, for both ends of the comparison: a ref that
      // was never promoted refuses by name, and the store's absence refusal names the
      // generation that still needs indexing.
      impact: async (input) => {
        try {
          const root = await resolveStructuralRoot(input, async (workspaceId) => {
            const workspaceRow = await workspaceRepository.get(workspaceId);
            return workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
          });
          if (root === undefined) {
            return { ok: false as const, reason: 'error' as const, message: `workspace ${input.workspaceId} was not found` };
          }
          const baseIdentity = await resolveStructuralIdentity(root, input.baseRef, dataPath);
          if (!baseIdentity.ok) {
            return { ok: false as const, reason: 'error' as const, message: baseIdentity.error.message };
          }
          const headIdentity = await resolveStructuralIdentity(root, input.ref ?? DEFAULT_STRUCTURAL_REF, dataPath);
          if (!headIdentity.ok) {
            return { ok: false as const, reason: 'error' as const, message: headIdentity.error.message };
          }
          // #131 §4 step 2c: goal workspaces diff their overlay-merged head; an
          // explicit other-ref head simply has no overlay to apply.
          const workspaceRow = await workspaceRepository.get(input.workspaceId);
          let headOverlay: ResolvedStructuralOverlayDelta | null = null;
          if (workspaceRow?.lifecycleKind === 'goal' && workspaceRow.goalId) {
            const delta = await structuralOverlayDelta({
              overlays: new GoalOverlayStore(path.join(dataPath, 'canonical')),
              goalWorkspaceId: input.workspaceId,
              rootPath: root,
              identity: headIdentity.value,
              secretSuppressions: parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
            });
            if (!delta.ok) {
              if (delta.error.details?.reason !== 'overlay_base_mismatch') {
                return { ok: false as const, reason: 'error' as const, message: delta.error.message };
              }
            } else {
              headOverlay = delta.value;
            }
          }
          const answer = await runStructuralImpact({
            store: new SqliteStructuralRecordStore(database),
            base: baseIdentity.value,
            head: headIdentity.value,
            limit: input.limit,
            ...(headOverlay === null ? {} : { headOverlay }),
          });
          if (!answer.ok) {
            return { ok: false as const, reason: 'error' as const, message: answer.error.message };
          }
          return { ok: true as const, report: answer.value };
        } catch (error) {
          return {
            ok: false as const,
            reason: 'error' as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
      // Slice 53 (#131): the same two identities as `impact`, asked what a reviewer
      // should look at. The change set stays the one seam both answers share.
      review: async (input) => {
        try {
          const root = await resolveStructuralRoot(input, async (workspaceId) => {
            const workspaceRow = await workspaceRepository.get(workspaceId);
            return workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
          });
          if (root === undefined) {
            return { ok: false as const, reason: 'error' as const, message: `workspace ${input.workspaceId} was not found` };
          }
          const baseIdentity = await resolveStructuralIdentity(root, input.baseRef, dataPath);
          if (!baseIdentity.ok) {
            return { ok: false as const, reason: 'error' as const, message: baseIdentity.error.message };
          }
          const headIdentity = await resolveStructuralIdentity(root, input.ref ?? DEFAULT_STRUCTURAL_REF, dataPath);
          if (!headIdentity.ok) {
            return { ok: false as const, reason: 'error' as const, message: headIdentity.error.message };
          }
          // #131 §4 step 2c: goal workspaces review their overlay-merged head (see impact).
          const workspaceRow = await workspaceRepository.get(input.workspaceId);
          let headOverlay: ResolvedStructuralOverlayDelta | null = null;
          if (workspaceRow?.lifecycleKind === 'goal' && workspaceRow.goalId) {
            const delta = await structuralOverlayDelta({
              overlays: new GoalOverlayStore(path.join(dataPath, 'canonical')),
              goalWorkspaceId: input.workspaceId,
              rootPath: root,
              identity: headIdentity.value,
              secretSuppressions: parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
            });
            if (!delta.ok) {
              if (delta.error.details?.reason !== 'overlay_base_mismatch') {
                return { ok: false as const, reason: 'error' as const, message: delta.error.message };
              }
            } else {
              headOverlay = delta.value;
            }
          }
          const answer = await runStructuralReview({
            store: new SqliteStructuralRecordStore(database),
            base: baseIdentity.value,
            head: headIdentity.value,
            limit: input.limit,
            ...(headOverlay === null ? {} : { headOverlay }),
          });
          if (!answer.ok) {
            return { ok: false as const, reason: 'error' as const, message: answer.error.message };
          }
          return { ok: true as const, report: answer.value };
        } catch (error) {
          return {
            ok: false as const,
            reason: 'error' as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
      // Slice 50 (#131): one identity resolution for three file-scoped reads, so
      // a pre-edit prepare can show what the target imports, calls and defines.
      // Absence is a fact the caller degrades on, never a prepare failure.
      fileEvidence: async (input) => {
        try {
          const normalized = input.filePath.replaceAll('\\', '/');
          // Repository-relative means exactly that: no empty segments, no `.`/`..`
          // segment, no absolute path, and no Windows drive prefix on any platform.
          // `isCanonicalSourcePath` is that whole rule in one predicate.
          if (!isCanonicalSourcePath(normalized)) {
            return {
              ok: false as const,
              reason: 'outside-workspace' as const,
              message: `${input.filePath} is not a repository-relative path inside the workspace`,
            };
          }
          const root = await resolveStructuralRoot(input, async (workspaceId) => {
            const workspaceRow = await workspaceRepository.get(workspaceId);
            return workspaceRow === null ? undefined : workspaceRow.realRootPath || workspaceRow.rootPath;
          });
          if (root === undefined) {
            return { ok: false as const, reason: 'error' as const, message: `workspace ${input.workspaceId} was not found` };
          }
          const ref = input.ref ?? DEFAULT_STRUCTURAL_REF;
          const identity = await resolveStructuralIdentity(root, ref, dataPath);
          if (!identity.ok) {
            return { ok: false as const, reason: 'error' as const, message: identity.error.message };
          }
          const store = new SqliteStructuralRecordStore(database);
          const present = await store.hasGeneration({ identity: identity.value });
          if (!present.ok) {
            return { ok: false as const, reason: 'error' as const, message: present.error.message };
          }
          if (!present.value) {
            return { ok: false as const, reason: 'no-generation' as const, message: `no structural generation is stored for ${ref}` };
          }
          // #131 §4: goal workspaces read the overlay-merged logical view (see query site).
          const workspaceRow = await workspaceRepository.get(input.workspaceId);
          let overlay: ResolvedStructuralOverlayDelta | null = null;
          if (workspaceRow?.lifecycleKind === 'goal' && workspaceRow.goalId) {
            const delta = await structuralOverlayDelta({
              overlays: new GoalOverlayStore(path.join(dataPath, 'canonical')),
              goalWorkspaceId: input.workspaceId,
              rootPath: root,
              identity: identity.value,
              secretSuppressions: parseSecretSuppressionsSetting(settingsRepository.get(USER_SETTING_KEYS.secretSuppressions)),
            });
            if (!delta.ok) {
              return { ok: false as const, reason: 'error' as const, message: delta.error.message };
            }
            overlay = delta.value;
          }
          const generationId = structuralGenerationId(identity.value);
          const read = async (request: StructuralQueryRequest): Promise<StructuralQueryReport> => {
            const answer = await runStructuralQuery({
              store,
              references: store,
              identity: identity.value,
              holder: structuralHolderForWorkspace(workspaceRow),
              request,
              // File-scoped: never load a whole generation for three one-file answers,
              // and never trip the store's file cap on a large repository.
              paths: [normalized],
              ...(overlay === null ? {} : { overlay }),
            });
            if (!answer.ok) throw new Error(answer.error.message);
            return composeStructuralQueryReport({ request, generationId, answer: answer.value });
          };
          return {
            ok: true as const,
            report: {
              generationId,
              imports: await read({ query: 'imports', filePath: normalized, limit: input.limit }),
              callees: await read({ query: 'callees', filePath: normalized, limit: input.limit }),
              skeleton: await read({ query: 'skeleton', filePath: normalized, limit: input.limit }),
            },
          };
        } catch (error) {
          return {
            ok: false as const,
            reason: 'error' as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
    },
    ragIndexJobList: async (input) => {
      assertStorageIdentitySafe(dataPath);
      // Read-only: a live runtime owner may be writing progress right now, so
      // the operator listing must not migrate, reap or persist a snapshot.
      return projectIndexJobHistory(await new ThaiRagIndexJobStore(dataPath).listForOperator({
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      }));
    },
    mergePolicy,
    mergeVerificationRun,
    mergeVerificationStatus,
    guardedMerge,
    mergeReconciliation,
    thaiRag: thaiRagPort,
    installer: {
      installSkill: async (input) => new InstallerService({
        workspaceRoot: await primaryWorkspaceRoot(),
        dataDir: dataPath,
        legacyExtensionAudit: auditService,
        legacyExtensionActor: actor,
      }).installSkill(input),
      installServer: async (input) => new InstallerService({
        workspaceRoot: await primaryWorkspaceRoot(),
        dataDir: dataPath,
        legacyExtensionAudit: auditService,
        legacyExtensionActor: actor,
      }).installServer(input),
    },
    workspaceInfo: new WorkspaceInfoService(workspaceRepository, workspaceService, effectiveUnrestricted),
    workspaceAdmissionProjection: goalRuntimeControlPlane,
    goalRunWorkspace,
    goalWorktrees,
    workspaceSelection,
    preferredGoal: {
      get: async (workspaceId) => {
        const goalId = parseStringRecordSetting(settingsRepository.get(USER_SETTING_KEYS.preferredWorkspaceGoals))[workspaceId.toLowerCase()];
        if (goalId === undefined) return null;
        const goal = await goalRepository.getById(goalId);
        if (goal === null || goal.workspaceId !== workspaceId || goal.status !== 'active') return null;
        return {
          goalId: goal.id,
          goalKey: goal.goalKey,
          objective: goal.objective,
          currentPhase: goal.currentPhase,
          updatedAt: goal.updatedAt,
        };
      },
    },
    workspaceQuery,
    // Read-only: the same journal this runtime appends and closes, projected into a
    // bounded resumable view. No second store, so a resumed session cannot see a
    // different history from the one this host wrote.
    workspaceResume: createWorkspaceResumeSnapshotReader({
      journal: workspaceJournal,
      // The fence is the only authority on which generation is current. Judging from the
      // journal window instead would let a dead generation's newest row look like the live
      // one, and a fence that cannot answer leaves rows unjudged rather than assumed stale.
      currentGoal: async (workspaceId) => {
        const fence = await goalMutationFence.inspectWorkspaceFence(actor, workspaceId);
        return fence.ok && fence.value !== null
          ? { goalId: fence.value.goalId, executionGeneration: fence.value.leaseGeneration }
          : null;
      },
    }),
    projectSnapshot: new ProjectSnapshotService(workspaceRepository, {
      projectService,
      gitService,
      workspaceQuery,
      processService,
    }),
    project: projectService,
    file: fileService,
    checkpoint: checkpointService,
    managedResourceBindings,
    goals: goalService,
    goalRequestCancellation: requestCancellation,
    scheduledContinuations: scheduledContinuationService,
    goalMutationFence,
    search: new SearchService(workspaceRepository),
    workspaceIndex,
    git: gitService,
    process: processService,
    codex: codexService,
    agentSwarm: agentSwarmService,
  };
  deferredClosureAuthority.current = createDeferredClosureAuthority({
    processes: processService,
    // A `task_create` handle is a durable shell task id, so the verdict comes from
    // the backend that wrote the task directory rather than a second store.
    durableTasks: capabilityRuntime.shell,
    // A queued verification attempt is answered by the status port, which already
    // reads a `running` row with an expired heartbeat as a dead runner.
    verification: mergeVerificationStatus,
    // A `codex_run` task is only visible to the codex service that launched it: the
    // CLI process listing is a different manager and cannot see its process.
    codex: codexService,
    // An agent swarm's state lives in the swarm service that started it; the CLI
    // process listing has no entry for it.
    swarm: agentSwarmService,
  });

  // #19: opt-in create-side broker adapter. Only an absolute socket path wires
  // the port; anything else leaves it unwired so governed mutations fail closed.
  const approvalBrokerSocketPath = (options.approvalBrokerSocketPath ?? process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET)?.trim();
  const approvalRequestCreationPort: ApprovalRequestCreationPort | undefined = approvalBrokerSocketPath !== undefined
    && path.isAbsolute(approvalBrokerSocketPath)
    ? createApprovalBrokerCreationPort(approvalBrokerSocketPath)
    : undefined;
  // #19: opt-in consume-side broker adapter, installed under the same absolute
  // socket gate as the create side. Only the broker's ok lets the registry
  // execute; absent or relative leaves the execution port unwired.
  const approvalExecutionPort: ApprovalExecutionPort | undefined = approvalBrokerSocketPath !== undefined
    && path.isAbsolute(approvalBrokerSocketPath)
    ? createApprovalBrokerExecutionPort({ socketPath: approvalBrokerSocketPath, goalLiveness: approvalGoalLiveness })
    : undefined;
  return {
    ...(options.runtimeAdmissionIdentity === undefined ? {} : { runtimeAdmissionIdentity: options.runtimeAdmissionIdentity }),
    services,
    goalRelocationHostFence,
    ...(goalWorkspaceRelocation === undefined ? {} : { goalWorkspaceRelocation }),
    ...(goalCustodyAttestation === undefined ? {} : { goalCustodyAttestation }),
    ...(goalRetentionEvidenceSealing === undefined ? {} : { goalRetentionEvidenceSealing }),
    actor,
    deferredHandleRecorder,
    deferredSettlementRecorder,
    ...(approvalRequestCreationPort === undefined ? {} : { approvalRequestCreationPort }),
    ...(approvalExecutionPort === undefined ? {} : { approvalExecutionPort }),
    extensions,
    managedPolicyRepairReady,
    activityTracker,
    traceProjection,
    activityReady,
    recoveryReady,
    profileProvider,
    authorizationModeProvider,
    allowAiDeleteProvider,
    destructivePolicyProvider,
    activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => {
      const resolved = await resolveActiveScope();
      return 'scope' in resolved ? resolved.scope : null;
    },
    activeWorkspaceScopeUnavailableProvider: async (): Promise<WorkspaceScopeUnavailable | null> => {
      const resolved = await resolveActiveScope();
      return 'scope' in resolved ? null : resolved.unavailable;
    },
    activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => (await activeWorkspaces())
      .map((selected) => ({ workspaceId: selected.id, rootPath: selected.rootPath, realRootPath: selected.realRootPath })),
    codexToolsEnabled: parseBooleanSetting(settingsRepository.get(USER_SETTING_KEYS.codexToolsEnabled), DEFAULT_CODEX_TOOLS_ENABLED),
    ponytailMode: parsePonytailMode(settingsRepository.get(USER_SETTING_KEYS.ponytailMode), DEFAULT_PONYTAIL_MODE),
    toolAvailabilityService,
    mergeReconciliationPoller,
    initializeThaiRag,
    close: async (): Promise<void> => {
      workspaceAuthorityWatcher.close();
      stopToolAvailabilityWatch();
      await recoveryReady.catch(() => undefined);
      await managedPolicyRepairReady;
      managedResourceRecovery.close();
      clearInterval(heavyJobQueueRecoveryTimer);
      heavyJobQueue.close();
      publishCredentialSweep.stop();
      mergeReconciliationPoller.close();
      await thaiRagCoordinator.close().catch(() => undefined);
      // After the provider's own sessions are closed: the sweep stops first, then
      // any worker still alive is stopped through the supervisor.
      await thaiRagCapability?.close().catch(() => undefined);
      // A gate still running must not outlive the runtime: it writes into a
      // checkout the next verification is about to inspect.
      await mergeGateCommandRunner.close().catch(() => undefined);
      await (await sharedActivityLease)?.close();
      await extensions.close().catch(() => undefined);
      await workspaceIndex.close().catch(() => undefined);
      traceProjection.close();
      database.close();
    },
  };
}

/**
 * Environment forwarded into every Thai-RAG data-owner launch (#413).
 *
 * The MCP session manager only passes the safe environment subset
 * (PATH/HOME/TMP/LANG, see `isSafeExternalEnvironmentKey`), so anything the
 * provider must know about this node's deployment has to be listed here
 * explicitly. The node contract attests the deployment embedding profile
 * (`THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE` via llama.cpp); naming it here keeps a
 * 1.0 handshake attesting the artifact this build expects instead of relying on
 * the provider's own fallback. An explicitly configured host environment stays
 * authoritative.
 */
export function thaiRagProviderLaunchEnv(processEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  // Empty-string values are treated as unset: Python treats ``""`` for
  // THAI_RAG_LLAMACPP_BASE_URL as a real override, which breaks requests,
  // so only non-blank host environment stays authoritative.
  const authoritative = (key: string): string | undefined => {
    const value = processEnv[key];
    return value !== undefined && value.trim().length > 0 ? value : undefined;
  };
  return {
    // The provider reuses this as the response budget of an ordinary call, and
    // the driver derives its request deadline from it together with the
    // long-running response budget, so the two sides cannot disagree (#770,
    // see `thai-rag-call-budget.ts`).
    THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT: authoritative('THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT') ?? String(DEFAULT_THAI_RAG_CONNECT_BUDGET_SECONDS),
    // Long-running forwarded methods (`code_index`, the reconciles, base
    // attach/detach) are budgeted separately from the connect/retry deadline
    // above (`THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT`, soulzerox/thai-rag-mcp#431).
    // The driver derives its request deadline from this env too, so it is
    // attested here rather than left to the provider's own default: otherwise an
    // unset value would make the driver rely on an assumption about the
    // installed provider, and a provider default change would silently
    // reintroduce the undercut this pair of budgets removes (#770). An explicit
    // host value stays authoritative.
    THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT: authoritative('THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT') ?? String(DEFAULT_THAI_RAG_RESPONSE_BUDGET_SECONDS),
    // One code-index batch embeds every chunk of a single file in one
    // `embed_documents` request, so the deadline has to cover the largest file
    // of a real repository, not one average chunk. The provider's own 60s
    // default abandons those requests (`AbandonedRequest: embedding request
    // exceeded 60s`), the index job then fails as a whole, no semantic
    // generation is published, and the mandatory pre-edit gate stays shut
    // (issue #439). 300s was still short: measured on a CPU-only host at
    // ~5.9s per chunk, a 1874-line file needs ~660s and a 3195-line file
    // ~1120s, so a 300s deadline failed the largest files of the very
    // workspace this default exists for. 1800s covers ~300 chunks (~12k
    // lines) at that rate; a hung batch is still bounded by the monitor's
    // consecutive index_status timeout cap, not by this deadline.
    // An explicitly configured host environment stays authoritative.
    THAI_RAG_LLAMACPP_REQUEST_TIMEOUT: authoritative('THAI_RAG_LLAMACPP_REQUEST_TIMEOUT') ?? '1800',
    THAI_RAG_EMBEDDING_BACKEND: authoritative('THAI_RAG_EMBEDDING_BACKEND') ?? 'llamacpp',
    THAI_RAG_LLAMACPP_MODEL: authoritative('THAI_RAG_LLAMACPP_MODEL') ?? THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
    // The Python provider already defaults the llama.cpp base URL; the launcher
    // only passes these through when the host configured them explicitly.
    ...(authoritative('THAI_RAG_LLAMACPP_BASE_URL') === undefined ? {} : { THAI_RAG_LLAMACPP_BASE_URL: authoritative('THAI_RAG_LLAMACPP_BASE_URL') as string }),
    ...(authoritative('THAI_RAG_LLAMACPP_MODEL_PATH') === undefined ? {} : { THAI_RAG_LLAMACPP_MODEL_PATH: authoritative('THAI_RAG_LLAMACPP_MODEL_PATH') as string }),
    // llama.cpp's own `-b`/`-ub` defaults (512) are a deployment property: a
    // chunk longer than the physical batch is rejected with HTTP 500
    // ("input (1600 tokens) is too large to process ... current batch size:
    // 512"), the adapter raises, the coordinator falls back to an embedding
    // backend that is not running, the vector channel degrades to zero vectors
    // and the pre-edit gate stays shut (issue #438). The provider hands this
    // verbatim to the llama-server it launches, so a tuned host must reach it
    // or every cold start silently regresses to the unusable default.
    ...(authoritative('THAI_RAG_LLAMACPP_SERVER_ARGS') === undefined ? {} : { THAI_RAG_LLAMACPP_SERVER_ARGS: authoritative('THAI_RAG_LLAMACPP_SERVER_ARGS') as string }),
    // The provider spawns `llama-server` from PATH unless a spawn command is
    // configured. A host that keeps the binary outside PATH (the documented
    // CPU-only deployment does) must reach the child, otherwise the on-demand
    // Phase A start fails closed on the first cold request. Only an explicit
    // host value is forwarded; the provider owns the default.
    ...(authoritative('THAI_RAG_LLAMACPP_SERVER_CMD') === undefined ? {} : { THAI_RAG_LLAMACPP_SERVER_CMD: authoritative('THAI_RAG_LLAMACPP_SERVER_CMD') as string }),
    // This launch environment is an allowlist, not a copy of the host env: a
    // key the launcher does not name here never reaches the provider. The
    // timings below decide whether an on-demand llama.cpp start can succeed and
    // how long the server stays warm, so a host tuned for slow CPU-only
    // hardware (the CPU-only deployment is the reference) must keep them.
    // Without them a cold start silently runs against the provider's 60s
    // startup / 30s health default and fails closed, exactly like a missing
    // spawn command (soulzerox/thai-rag-mcp#328). Values stay provider-owned: only an explicit host
    // value is forwarded, and a blank one is unset like every other key.
    // `THAI_RAG_CACHE_DIR` is deliberately absent (the driver redirects it into
    // the provider root) and so are the search-rescue knobs, which are
    // retrieval policy rather than launch configuration.
    ...(authoritative('THAI_RAG_LLAMACPP_STARTUP_TIMEOUT') === undefined ? {} : { THAI_RAG_LLAMACPP_STARTUP_TIMEOUT: authoritative('THAI_RAG_LLAMACPP_STARTUP_TIMEOUT') as string }),
    ...(authoritative('THAI_RAG_LLAMACPP_HEALTH_TIMEOUT') === undefined ? {} : { THAI_RAG_LLAMACPP_HEALTH_TIMEOUT: authoritative('THAI_RAG_LLAMACPP_HEALTH_TIMEOUT') as string }),
    ...(authoritative('THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS') === undefined ? {} : { THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS: authoritative('THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS') as string }),
    ...(authoritative('THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT') === undefined ? {} : { THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT: authoritative('THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT') as string }),
  };
}

export function resolveStdioCheckpointKey(configured: Uint8Array | undefined = undefined, dataPath?: string): Buffer {
  if (configured !== undefined) {
    if (configured.byteLength !== 32) throw new Error('Stdio checkpoint encryption key must be 32 bytes');
    return Buffer.from(configured);
  }
  const encoded = process.env.UNIFIED_MPC_CHECKPOINT_KEY_BASE64?.trim()
    ?? process.env.UNIFIED_MPC_CHECKPOINT_KEY_BASE64?.trim();
  if (encoded !== undefined && encoded.length > 0) {
    const key = Buffer.from(encoded, 'base64');
    if (key.byteLength !== 32 || key.toString('base64') !== encoded) throw new Error('UNIFIED_MPC_CHECKPOINT_KEY_BASE64 must decode to 32 bytes');
    return key;
  }
  // Pure Node Linux headless execution: auto-generate or load key from dataPath/.checkpoint-key
  if (dataPath !== undefined) {
    const keyFilePath = path.join(dataPath, '.checkpoint-key');
    try {
      if (fs.existsSync(keyFilePath)) {
        const existing = fs.readFileSync(keyFilePath);
        if (existing.byteLength === 32) return existing;
      }
      const generated = randomBytes(32);
      fs.mkdirSync(dataPath, { recursive: true });
      fs.writeFileSync(keyFilePath, generated, { mode: 0o600 });
      return generated;
    } catch {
      return randomBytes(32);
    }
  }
  return randomBytes(32);
}

function customPermissionProfile(settingsRepository: SqliteSettingsRepository): PermissionProfile {
  const custom = parseCustomPermissionSettings(settingsRepository.get(USER_SETTING_KEYS.customPermissionProfile));
  return {
    name: 'custom',
    defaults: { READ: custom.read, WRITE: custom.write, EXECUTE: custom.execute, DANGEROUS: custom.dangerous },
    allowedProjectExecutables: [...new Set([...permissionProfiles.custom.allowedProjectExecutables, ...custom.allowedExecutables])],
  };
}

async function createSharedActivityLease(profileDirectory: string | undefined): Promise<SharedActivitySnapshotLease | null> {
  if (profileDirectory === undefined || profileDirectory.trim().length === 0) return null;
  return new SharedActivitySnapshotLease({ profileDirectory: path.resolve(profileDirectory), owner: await currentSharedActivityOwner() });
}

interface StdioCapabilityRuntime {
  readonly service: LocalCapabilityService;
  readonly shell: ShellCapabilityBackend;
}

function createStdioCapabilityService(
  dataPath: string,
  workspaceRootsProvider: () => Promise<readonly string[]>,
  unrestricted: boolean,
  strictAllowedRoots?: readonly string[],
  configuredRootsProvider: () => readonly string[] = () => [],
  synchronousWaitSecondsProvider: () => number = () => DEFAULT_SHELL_SYNCHRONOUS_WAIT_SECONDS,
  durableTaskReconciliation = createRuntimePromotionTaskReconciliation(),
  heavyAdmission?: import('@unified-mpc/capabilities').ShellHeavyAdmissionPort,
): StdioCapabilityRuntime {
  const runtime = createPlatformCapabilitySet({
    platform: process.platform,
    dataPath,
    workspaceRootsProvider,
    unrestricted,
    configuredRootsProvider: () => strictAllowedRoots ?? [...readCapabilityRoots(process.env.UNIFIED_MPC_CAPABILITY_ROOTS), ...configuredRootsProvider()],
    synchronousWaitSecondsProvider,
    durableTaskReconciliation,
    ...(heavyAdmission === undefined ? {} : { heavyAdmission }),
  });
  return { service: runtime.service, shell: runtime.shell };
}

function readCapabilityRoots(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim().length === 0) return [];
  return value.split(path.delimiter).map((root) => root.trim()).filter((root) => root.length > 0).map((root) => path.resolve(root));
}
