import { boundedTraceparent, createTraceSpanId, err, formatTraceparent, isTraceId, ok, parseTraceparent, type GoalLeaseProof, type InvocationAuthorization, type MergeEvidenceDecision, type MergeReviewOutcome, type MergeVerificationRunOutcome, type RepositoryMergePolicy, type Result, type ResultBudget, type TraceProjection, type WorkspaceAdmissionProjection } from '@unified-mpc/domain';
import type { CapabilityService, EventLogBackendOptions, ShellHeavyAdmissionPort } from '@unified-mpc/capabilities';
import type { ExtensionsService, InstallerService, McpTraceMetadata } from '@unified-mpc/extensions';
import type {
  CanonicalRevisionListReport,
  CanonicalStatusReport,
  GcStatusReport,
  HeavyJobQueueStore,
  ResourceAdmissionController,
  ResourceAdmissionLease,
  RuntimeDeploymentReferenceOptions,
} from '@unified-mpc/workspace';
import type {
  AgentSwarmService,
  ApplyPatchRequest,
  CheckpointService,
  CodexService,
  ContextBrokerService,
  DeleteFileRequest,
  DiagnosticLogger,
  EditFileRequest,
  FileActor,
  FileService,
  GitService,
  GuardedMergeService,
  ObservedMergeReconciliationService,
  GoalRequestCancellationPort,
  GoalWorktreeReconciliationPort,
  GoalContinuationService,
  GoalMutationFenceService,
  GoalCanonicalAdmissionOutcome,
  GoalWorkspaceGuardedRebaseResult,
  MoveFileRequest,
  ProcessService,
  ProjectService,
  ReadFileRequest,
  ReadFilesRequest,
  SearchService,
  ScheduledContinuationService,
  WorkspaceIndexService,
  WorkspaceQueryService,
  WorkspaceResumeSnapshotReader,
  WriteFileRequest,
} from '@unified-mpc/application';
import { z } from 'zod';
import type { StructuralQueryReport } from '@unified-mpc/code-intelligence/structural-query-report';
import type { ImpactReport, ReviewEvidenceReport, StructuralChangeSet } from '@unified-mpc/code-intelligence';
import type { ContextEconomyRuntime } from '../context-economy.js';
import type { BatchManifest } from '../approval-batch.js';
import type { TraceContext } from '../activity-tracker.js';

export interface WorkspaceInfoPort {
  info(actor: FileActor, workspaceId: string): Promise<Result<unknown>>;
  list?(actor: FileActor): Promise<Result<unknown>>;
  register?(actor: FileActor, request: {
    readonly parentWorkspaceId?: string;
    readonly path: string;
    readonly displayName?: string;
  }): Promise<Result<unknown>>;
}

export interface WorkspaceSelectionPort {
  list(): Promise<Result<unknown>>;
  activate(workspaceId: string): Promise<Result<unknown>>;
  deactivate(workspaceId: string): Promise<Result<unknown>>;
  setPrimary(workspaceId: string): Promise<Result<unknown>>;
}

export interface PreferredGoalPort {
  get(workspaceId: string): Promise<{
    readonly goalId: string;
    readonly goalKey: string;
    readonly objective: string;
    readonly currentPhase: string;
    readonly updatedAt: string;
  } | null>;
}

export interface ProjectSnapshotPort {
  snapshot(actor: FileActor, workspaceId: string): Promise<Result<unknown>>;
}

export interface WorkspaceAdmissionProjectionPort {
  readWorkspaceAdmissionProjection(workspaceId: string, traceId?: string): Promise<WorkspaceAdmissionProjection | undefined>;
}

export interface GoalRunWorkspacePort {
  resolveRunWorkspace(actor: FileActor, request: {
    readonly workspaceId: string;
    readonly goalKey: string;
    /** Bounded W3C trace id forwarded to base-branch and canonical admission probes (#136). */
    readonly traceId?: string;
  }): Promise<Result<{
    readonly workspaceId: string;
    /**
     * Present only when this call created the Goal Workspace, because a reused
     * workspace runs no canonical pin. Surfaces a refused/skipped pin (#210 §11).
     */
    readonly canonicalAdmission?: GoalCanonicalAdmissionOutcome;
  }>>;
  admitRunWorkspace(actor: FileActor, request: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly leaseGeneration: number;
    readonly leaseExpiresAt: string;
    /** Bounded W3C trace id forwarded to runtime admission Git probes (#136). */
    readonly traceId?: string;
  }): Promise<Result<{ readonly admissionGeneration: number }>>;
  /** Retry a failed post-acquisition admission without rotating the durable lease. */
  recoverRunWorkspace(actor: FileActor, request: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly leaseToken: string;
    readonly leaseGeneration: number;
    /** Bounded W3C trace id forwarded to recovery Git probes (#136). */
    readonly traceId?: string;
    readonly stagedRecovery?: {
      readonly expectedAdmissionGeneration: number;
      readonly expectedWorkspaceHead: string;
      readonly expectedStagedPaths: readonly string[];
      readonly expectedStagedDiffSha256: string;
    };
    readonly unstagedRecovery?: {
      readonly expectedAdmissionGeneration: number;
      readonly expectedWorkspaceHead: string;
      readonly expectedUnstagedPaths: readonly string[];
      readonly expectedUnstagedDiffSha256: string;
    };
  }): Promise<Result<{ readonly admissionGeneration: number }>>;
  /**
   * Explicit guarded base rebase for a BASE_STALE Goal Workspace (#210 §4).
   * The caller proves durable goal ownership with the exact lease; the
   * runtime refreshes the checkpoint-bound admission receipt and lets the
   * Goal Workspace service decide whether the rebase is safe.
   */
  rebaseRunWorkspace(actor: FileActor, request: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly leaseToken: string;
    readonly leaseGeneration: number;
    readonly expectedAdmissionGeneration: number;
    /** Bounded W3C trace id forwarded to the best-effort canonical re-pin (#136). */
    readonly traceId?: string;
  }): Promise<Result<GoalWorkspaceGuardedRebaseResult>>;
}

export interface McpRuntimeTiming {
  readonly mcpPollWaitSeconds: number;
}

/** Live transport-session evidence for `recovery_status` (#174). */
export interface McpSessionRecoverySnapshot {
  readonly liveSessions: number;
  readonly lastEviction: {
    readonly sessionId: string;
    readonly reason: string;
    readonly at: string;
  } | null;
  /** How long an evicted session id stays revivable, in ms (#174 phase 3). */
  readonly reviveWindowMs: number;
}

export interface ThaiRagProviderPort {
  health(signal?: AbortSignal, trace?: McpTraceMetadata): Promise<Result<{
    readonly providerId: 'thai-rag';
    readonly state: string;
    readonly contractVersion?: string;
    readonly capabilities?: readonly string[];
    readonly workspaceScopeModel?: string;
    readonly embedding?: { readonly profile: string; readonly model: string; readonly dimension: number; readonly preprocessingVersion?: string };
    readonly compatibilityRange?: { readonly min: string; readonly max: string };
    readonly contractFingerprint?: string;
    readonly generation?: { readonly contract: string; readonly embedding: string; readonly index: string; readonly storage: string };
    readonly embeddingIndexGeneration: number;
    readonly degradation?: readonly string[];
    readonly components?: {
      readonly workerReachable: boolean;
      readonly sqliteAvailable: boolean;
      readonly ftsAvailable: boolean;
      readonly vectorStoreAvailable: boolean;
      readonly embedderAvailable: boolean;
      readonly lexicalRetrievalAvailable: boolean;
      readonly semanticRetrievalAvailable: boolean;
      readonly activeJobs: readonly unknown[];
    };
  }>>;
  call(tool: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata): Promise<Result<unknown>>;
}

export interface ManagedResourceBindingPort {
  storeActive(input: {
    readonly lease: ResourceAdmissionLease & {
      readonly resourceClass: 'goal_process' | 'delegated_agent';
    };
    readonly logicalHandle: string;
    readonly platform: 'linux' | 'darwin';
    readonly pid: number;
    readonly processStartedAt: string;
    readonly createdAt: string;
  }): unknown;
  markTerminationUnverified(operationId: string, updatedAt: string): unknown;
  markReleased(operationId: string, updatedAt: string): unknown;
}

export interface MergeVerificationRunPort {
  run(request: {
    readonly policy: RepositoryMergePolicy;
    readonly repository: string;
    readonly pullRequest: number;
    readonly workspaceId?: string;
    readonly traceId?: string;
    readonly review: {
      readonly outcome: MergeReviewOutcome;
      readonly reviewId?: number;
      readonly evidence?: string;
      readonly userConfirmed?: boolean;
    };
  }, signal?: AbortSignal): Promise<Result<MergeVerificationRunOutcome>>;
}

export interface MergeVerificationStatusAttemptView {
  readonly attemptId: string;
  readonly headSha: string;
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
  readonly baseBranch?: string;
  readonly workspaceId?: string;
  readonly traceId?: string;
  readonly gateName?: string;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly finishedAt?: string;
  readonly detail?: string;
  readonly receiptRef?: string;
}

export interface MergeVerificationStatusReceiptView {
  readonly receiptRef: string;
  readonly sequence: number;
  readonly headSha: string;
  readonly createdAt: string;
  readonly recordedAt: string;
}

export interface MergeVerificationStatusView {
  readonly repository: string;
  readonly pullRequest: number;
  readonly headSha?: string;
  readonly attempts: readonly MergeVerificationStatusAttemptView[];
  readonly receipts: readonly MergeVerificationStatusReceiptView[];
  readonly latestReceiptRef?: string;
  /** Present only when an exact head and an authoritative policy were both available. */
  readonly decision?: MergeEvidenceDecision;
}

export interface MergeVerificationStatusPort {
  get(request: {
    readonly repository: string;
    readonly pullRequest: number;
    readonly headSha?: string;
    readonly limit?: number;
  }): Promise<MergeVerificationStatusView>;
}

export type RagIndexJobHistoryStatus = 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'interrupted';

/**
 * One durable provider index-job row as the MCP operator surface may expose it.
 *
 * Deliberately absent from this projection: the provider job id, the raw
 * provider `result` payload, owner identity (owner ids embed the host pid),
 * owner-process identity and `legacyData`. Those stay in the CLI's `--json`
 * output and never reach a tool response.
 */
export interface RagIndexJobHistoryRow {
  readonly jobId: string;
  readonly workspaceId: string;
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
  readonly status: RagIndexJobHistoryStatus;
  readonly force: boolean;
  readonly reindexReason?: string;
  readonly startedAt: string;
  readonly progressAt?: string;
  readonly finishedAt?: string;
  /** Sanitized terminal failure text; the runtime collapses control chars and bounds it. */
  readonly error?: string;
}

export interface RagIndexJobHistoryQuery {
  /** Restrict the listing to one canonical registration UUID. */
  readonly workspaceId?: string;
  /** Bound on terminal rows; active rows are always listed. */
  readonly limit?: number;
}

export interface RagIndexJobHistory {
  readonly jobs: readonly RagIndexJobHistoryRow[];
  readonly totalRowCount: number;
  readonly matchingRowCount: number;
  readonly legacyRowCount: number;
}

/**
 * Slice 33 (#131): the structural query port, mirroring the CLI's
 * `parseCodeQueryArgs` union so a request `code query` refuses is not accepted
 * here either.
 */
export type CodeQueryInput = {
  readonly workspaceId: string;
  readonly path?: string;
  readonly ref?: string;
} & (
  | { readonly query: 'symbols'; readonly name?: string; readonly pathPrefix?: string }
  | { readonly query: 'summary' }
  | { readonly query: 'callers'; readonly name: string }
  | { readonly query: 'references'; readonly name: string }
  | { readonly query: 'heritage'; readonly name: string }
  | { readonly query: 'dependents'; readonly targetPath: string }
  | { readonly query: 'imports'; readonly filePath: string }
  | { readonly query: 'callees'; readonly filePath: string }
  | { readonly query: 'skeleton'; readonly filePath: string }
) & { readonly limit: number };

export type CodeQueryOutcome =
  | { readonly ok: true; readonly report: StructuralQueryReport }
  /** `reason` is what the tool turns into a message; `message` is the store's own words. */
  | { readonly ok: false; readonly reason: 'no-generation' | 'error'; readonly message: string };

/**
 * #131 item 13 option B: the writer the read tools could not offer. Indexing is a
 * bounded write for one promoted ref of one workspace, addressed the same way as a
 * query, so the tool and the CLI share one service rather than two paths.
 */
export type CodeIndexInput = {
  readonly workspaceId: string;
  readonly path?: string;
  readonly ref?: string;
  /** Bounded W3C trace id from the invocation, forwarded to spawned Git probes. */
  readonly traceId?: string;
};

/** The same fields `unified-mpc code index` prints, minus the store's internal identity. */
export type CodeIndexReport = {
  readonly generationId: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly repositoryId: string;
  readonly fileCount: number;
  readonly skippedPaths?: readonly string[];
  /** The stored skipped list was capped, so `skippedPaths.length` is not the whole set. */
  readonly skippedTruncated?: boolean;
};

/**
 * Slice 50 (#131): the structural evidence a pre-edit prepare attaches for the
 * exact target file, so a caller sees what the file imports, calls and defines
 * before mutating it. One request, one identity resolution, three bounded reads.
 */
export type CodeFileEvidenceInput = {
  readonly workspaceId: string;
  /** Repository-relative path of the file being prepared. */
  readonly filePath: string;
  readonly ref?: string;
  readonly limit: number;
};

/**
 * The three file-scoped answers, each already bounded and each carrying its own
 * `*Present` / `callsRecorded` honesty flags. Nothing is merged, so an absent
 * record never reads as "this file imports/calls/defines nothing".
 */
export type CodeFileEvidenceReport = {
  readonly generationId: string;
  readonly imports: StructuralQueryReport;
  readonly callees: StructuralQueryReport;
  readonly skeleton: StructuralQueryReport;
};

export type CodeFileEvidenceOutcome =
  | { readonly ok: true; readonly report: CodeFileEvidenceReport }
  /** `reason` lets the caller degrade instead of failing a prepare. */
  | { readonly ok: false; readonly reason: 'no-generation' | 'outside-workspace' | 'error'; readonly message: string };

/**
 * The impact port: both generations are named refs of one checkout and both must be
 * stored, so the tool can only ask what two identities really carry.
 */
export type CodeImpactInput = {
  readonly workspaceId: string;
  readonly path?: string;
  /** The base ref to compare against; the head is `ref`. */
  readonly baseRef: string;
  readonly ref?: string;
  readonly limit: number;
};

/** The two package reports the impact answer is made of, in one shape. */
export type CodeImpactReport = {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly impact: ImpactReport;
};

export type CodeImpactOutcome =
  | { readonly ok: true; readonly report: CodeImpactReport }
  | { readonly ok: false; readonly reason: 'error'; readonly message: string };

/**
 * The review port: the same two stored generations `impact` compares, asked a different
 * question. Both refs are promoted canonical refs; there is no newest-generation fallback.
 */
export type CodeReviewInput = {
  readonly workspaceId: string;
  readonly path?: string;
  /** The base ref to compare against; the head is `ref`. */
  readonly baseRef: string;
  readonly ref?: string;
  readonly limit: number;
};

export type CodeReviewReport = {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly evidence: ReviewEvidenceReport;
};

export type CodeReviewOutcome =
  | { readonly ok: true; readonly report: CodeReviewReport }
  | { readonly ok: false; readonly reason: 'error'; readonly message: string };

export interface McpApplicationServices {
  /** Host platform selected by the composition root; tests may inject a deterministic profile. */
  readonly platform?: NodeJS.Platform;  readonly runtimeStatePath?: string;
  /** Deterministic deployment-reference roots for cleanup fencing; production defaults to the #104 XDG/env paths. */
  readonly runtimeDeploymentReferenceOptions?: RuntimeDeploymentReferenceOptions;
  readonly runtimeTiming?: () => McpRuntimeTiming;
  /** Lightweight process/runtime cardinalities for diagnostics only; must stay bounded and side-effect free. */
  readonly runtimeDiagnostics?: () => {
    readonly toolAvailabilitySubscriptions: number;
    readonly traceEntries: number;
    readonly traceDroppedEntries: number;
    readonly traceExpiredEntries: number;
  };
  /** Bounded local trace projection exposed by `telemetry_dashboard` inspection (#136). */
  readonly traceProjection?: TraceProjection;
  /** Live session cardinality and last eviction; bounded and side-effect free (#174). */
  readonly sessionRecovery?: () => McpSessionRecoverySnapshot;
  /** Test-only deterministic override for Windows Sandbox discovery; production runtimes leave this undefined. */
  readonly sandboxRuntimeOptions?: { readonly platform?: NodeJS.Platform; readonly sandboxExecutable?: string };
  /** Test-only deterministic override for native event-log queries; production runtimes leave this undefined. */
  readonly eventLogRuntimeOptions?: EventLogBackendOptions;
  readonly localProviders?: () => { readonly pdfProvider?: string; readonly lspCommands?: Readonly<Record<string, string>> };
  readonly capabilities?: CapabilityService;
  readonly extensions?: ExtensionsService;
  /** Durable heavy-job queue authority (#145 U5); omitted keeps process-local queue state. */
  readonly heavyJobQueue?: HeavyJobQueueStore;
  /** Runtime-local fair-order projection (#145 step 3); omitted when the runtime has no shell admission queue. */
  readonly heavyJobFairness?: Pick<ShellHeavyAdmissionPort, 'fairnessSnapshot'>;
  /** Read-only canonical store projection (#210 §11); omitted when the runtime has no canonical store. */
  readonly canonicalIndexStatus?: (options?: { readonly limit?: number }) => Promise<CanonicalStatusReport>;
  /** Read-only canonical revision history (#210 §11); the exposing tool requests `limit` and also bounds the response itself. */
  readonly canonicalRevisionList?: (options?: { readonly limit?: number }) => Promise<CanonicalRevisionListReport>;
  /** Read-only canonical GC lease/quarantine projection (#210 §7). */
  readonly canonicalGcStatus?: () => Promise<GcStatusReport>;
  /** Read-only structural query over a stored generation (#131 slice 33); omitted when the runtime has no structural store. */
  readonly codeIntelligence?: {
    query(input: CodeQueryInput): Promise<CodeQueryOutcome>;
    impact(input: CodeImpactInput): Promise<CodeImpactOutcome>;
    /** Optional: a runtime with no structural store cannot write a generation. */
    index?(input: CodeIndexInput, signal?: AbortSignal): Promise<Result<CodeIndexReport>>;
    /** Optional: a runtime without the structural store leaves pre-edit evidence unavailable. */
    fileEvidence?(input: CodeFileEvidenceInput): Promise<CodeFileEvidenceOutcome>;
    /** Optional: a runtime without the structural store leaves review evidence unavailable. */
    review?(input: CodeReviewInput): Promise<CodeReviewOutcome>;
  };
  /** Read-only durable Thai-RAG index-job history (#210 §11); the exposing tool bounds the response. */
  readonly ragIndexJobList?: (input: RagIndexJobHistoryQuery) => Promise<RagIndexJobHistory>;
  readonly mergePolicy?: {
    getByRepository(repository: string): Promise<RepositoryMergePolicy | undefined>;
  };
  readonly mergeVerificationRun?: MergeVerificationRunPort;
  readonly mergeVerificationStatus?: MergeVerificationStatusPort;
  readonly guardedMerge?: Pick<GuardedMergeService, 'dispatch'>;
  readonly mergeReconciliation?: Pick<ObservedMergeReconciliationService, 'reconcile'>;
  /** Parent-owned native Thai-RAG provider. Repository-local child MCP configuration cannot replace this port. */
  readonly thaiRag?: ThaiRagProviderPort;
  readonly installer?: Pick<InstallerService, 'installSkill' | 'installServer'>;
  readonly workspaceInfo?: WorkspaceInfoPort;
  readonly workspaceAdmissionProjection?: WorkspaceAdmissionProjectionPort;
  readonly goalRunWorkspace?: GoalRunWorkspacePort;
  /** #80 slice 3: read-only lifecycle classification of owned goal worktrees. */
  readonly goalWorktrees?: GoalWorktreeReconciliationPort;
  readonly workspaceSelection?: WorkspaceSelectionPort;
  readonly preferredGoal?: PreferredGoalPort;
  readonly workspaceQuery?: Pick<WorkspaceQueryService, 'tree'>;
  /**
   * Read-only, bounded journal projection for a session that was not there (#170).
   * Omitted when the runtime has no workspace journal: the tool is still advertised
   * but refuses the call, rather than answering `clear` from nothing.
   */
  readonly workspaceResume?: WorkspaceResumeSnapshotReader;
  readonly projectSnapshot?: ProjectSnapshotPort;
  readonly project?: Pick<ProjectService, 'detect'>;
  readonly file?: Pick<FileService, 'readFile' | 'readFiles' | 'writeFile' | 'applyPatch' | 'editFile' | 'moveFile' | 'copyFile' | 'deleteFile' | 'listRecoveryItems' | 'restoreDeletedFile' | 'prepareExternalFileMutation'>;
  readonly checkpoint?: Pick<CheckpointService, 'get' | 'list' | 'restore'>;
  /** Internal durable resource ownership store; raw host identities never cross MCP responses. */
  readonly managedResourceBindings?: ManagedResourceBindingPort;
  readonly goals?: Pick<GoalContinuationService, 'runGoal' | 'getGoal' | 'getGoalExecution' | 'checkpointGoal' | 'finishGoal' | 'cancelGoal' | 'cancelGoalExecution' | 'reconcileGoals' | 'listGoals'>;
  /** Durable #143 context broker; absent only in runtimes built without SQLite storage. */
  readonly contextBroker?: Pick<ContextBrokerService, 'load' | 'putCapsule' | 'delegate' | 'completeDelegation' | 'acquireLease' | 'renewLease' | 'releaseLease' | 'releaseLeasesByOwner' | 'reclaim' | 'selectEvidence' | 'freshEvidence' | 'lineage'>;
  /** Runtime-shared cancellation registry for in-flight fenced MCP requests. */
  readonly goalRequestCancellation?: GoalRequestCancellationPort;
  readonly scheduledContinuations?: Pick<ScheduledContinuationService, 'prepareScheduledContinuation' | 'recordScheduledContinuationReceipt' | 'cancelScheduledContinuation' | 'claimScheduledContinuation' | 'getScheduledContinuation' | 'expediteScheduledContinuation'>;
  readonly goalMutationFence?: Pick<GoalMutationFenceService, 'inspectWorkspaceFence' | 'begin' | 'heartbeat' | 'end' | 'observe'>;
  readonly search?: Pick<SearchService, 'searchFiles' | 'searchText'>;
  readonly workspaceIndex?: Pick<WorkspaceIndexService, 'indexWorkspace' | 'readSnapshot' | 'status' | 'startWatch' | 'stopWatch' | 'forgetWorkspace'>;
  readonly git?: Pick<GitService, 'status' | 'diff' | 'log' | 'run' | 'observeWorkspace' | 'publishPreflight' | 'approvePublish' | 'publish' | 'removeManagedWorktree'>;
  readonly process?: Pick<ProcessService, 'start' | 'list' | 'status' | 'logs' | 'stop' | 'previewProjectCommand' | 'startProjectCommand' | 'statusForGoalLiveness' | 'recoveryIdentityForGoal'>;
  readonly codex?: Pick<CodexService, 'status' | 'run' | 'list' | 'taskStatus' | 'taskLogs' | 'stop'>;
  readonly agentSwarm?: Pick<AgentSwarmService, 'start' | 'status' | 'result' | 'cancel' | 'list'>;
}

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface McpToolAnnotationInput {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolExecution {
  readonly taskSupport: 'required' | 'optional' | 'forbidden';
}

export type McpPermissionLevel = 'READ' | 'WRITE' | 'EXECUTE' | 'DANGEROUS';

/**
 * One single-use manifest approval grant handed to the direct children of an
 * approved `tool_batch` invocation. Only the batch executor can pass it, and
 * each manifest entry can be claimed once.
 */
export interface BatchManifestGrant {
  readonly manifest: BatchManifest;
  /** Runtime goal proof for a child; never part of the frozen manifest. */
  goalLeaseFor(callId: string): GoalLeaseProof | undefined;
  claimChild(callId: string, tool: string, input: unknown): boolean;
}

export interface McpToolExecutionContext {
  readonly batchGrant?: BatchManifestGrant;
  /** Parent trace context, forwarded to nested `tool_batch` child invocations (#136). */
  readonly traceContext?: TraceContext;
  /** Owning invocation call id for bounded tool-local trace observations (#136). */
  readonly callId?: string;
  /** Process trace projection for bounded tool-local admission observations (#136). */
  readonly traceProjection?: TraceProjection;
  /** Fence-admitted goal correlation for bounded tool-local observations (#136). */
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

/** Derive bounded MCP trace metadata from an invocation's trace context (#136). */
export function traceMetadataForContext(trace: McpToolExecutionContext['traceContext']): McpTraceMetadata | undefined {
  if (trace === undefined) return undefined;
  const traceparent = boundedTraceparent(trace.traceParent);
  if (traceparent !== undefined) {
    const parsed = parseTraceparent(traceparent);
    if (parsed !== undefined && (trace.traceId === undefined || !isTraceId(trace.traceId) || trace.traceId === parsed.traceId)) {
      return { traceparent };
    }
  }
  return trace.traceId !== undefined && isTraceId(trace.traceId)
    ? { traceparent: formatTraceparent(trace.traceId, createTraceSpanId()) }
    : undefined;
}

/** Extract only the validated trace id from an invocation context (#136). */
export function traceIdForContext(executionContext?: McpToolExecutionContext): string | undefined {
  const trace = traceMetadataForContext(executionContext?.traceContext);
  return trace === undefined ? undefined : parseTraceparent(trace.traceparent)?.traceId;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly permission: McpPermissionLevel;
  readonly annotations: McpToolAnnotations;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly execution: McpToolExecution;
  parse(input: unknown): Result<unknown>;
  execute(input: unknown, signal: AbortSignal, authorization?: InvocationAuthorization, budget?: ResultBudget, context?: McpToolExecutionContext): Promise<Result<unknown>>;
}

export interface McpToolContext {
  readonly actor: FileActor;
  readonly services: McpApplicationServices;
  readonly contextEconomy: ContextEconomyRuntime;
  /**
   * Process diagnostic sink, when the runtime has one. A tool that degrades a failure to
   * a sentinel value must still leave a trace here: a silent `null` tells whoever operates
   * the host nothing. Same sink `workspace_bootstrap` reports journal failures through.
   */
  readonly diagnostic?: DiagnosticLogger;
  /** Process-owned controller shared across transports and expensive runtime subsystems. */
  readonly resourceAdmissionController?: ResourceAdmissionController;
  /** Stable caller/session owner used for admission accounting. */
  readonly resourceAdmissionSessionId?: string;
  /** Weighted cost of one live LSP server process. */
  readonly lspProcessAdmissionCost?: number;
  /** Weighted cost of one embedding/index batch, shared with RAG indexing (#13, #145). */
  readonly ragIndexAdmissionCost?: number;
  /** Dynamic registry exposure predicate used by discovery/ranking helpers. */
  readonly isToolExposed?: (name: string) => boolean;
  /** Live canonical tool definitions used by discovery so meta-catalogs cannot drift from the registry. */
  readonly discoveryTools?: () => readonly McpToolDefinition[];
  /** Session-scoped Ponytail suppression owned by the current ToolRegistry/transport ledger. */
  readonly setPonytailSessionSuppressed?: (workspaceId: string, goalId: string | undefined, suppressed: boolean) => Promise<boolean>;
  /** Resolve live policy, load the mandatory session-start routing skill, and register the correlated turn when supplied. */
  readonly bootstrapTaskContext?: (signal: AbortSignal) => Promise<Result<unknown>>;
  /** Bootstrap the effective workspace engineering harness and verify required native capabilities; optional child MCP connections cannot replace them. */
  readonly bootstrapWorkspaceHarness?: (workspaceId: string, signal: AbortSignal, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Run required canonical native pre-edit diagnostics, optionally add Godkiller safety analysis, and authorize one development-artifact path; unavailable required capabilities fail closed. */
  readonly prepareCodeChange?: (workspaceId: string, filePath: string, proposedSymbol: string | undefined, runGodkillerSafetyCheck: boolean, signal: AbortSignal, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Search the canonical parent-owned native working-memory capability through its curated read surface. */
  readonly workingMemorySearch?: (workspaceId: string, query: string, signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Create or append a work-log entity through the canonical parent-owned native working-memory capability. */
  readonly workingMemoryRecord?: (workspaceId: string, name: string, entityType: string, observations: readonly string[], signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Search parent-owned native Thai-RAG within one canonical workspace. */
  readonly ragRecall?: (workspaceId: string, query: string, category: string | undefined, limit: number | undefined, signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Persist one bounded long-term memory through the parent-owned native Thai-RAG capability. */
  readonly ragRemember?: (workspaceId: string, content: string, category: string | undefined, signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
  /** Invoke one parent-owned native Thai-RAG operation after canonical workspace validation. */
  readonly nativeRagCall?: (workspaceId: string, tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata) => Promise<Result<unknown>>;
}

export interface ToolConfig<T extends z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly permission: McpPermissionLevel;
  readonly annotations: McpToolAnnotationInput;
  readonly inputSchema: T;
  readonly outputSchema?: z.ZodType;
  readonly execution?: Partial<McpToolExecution>;
  handler(input: z.infer<T>, signal: AbortSignal, authorization?: InvocationAuthorization, budget?: ResultBudget, context?: McpToolExecutionContext): Promise<Result<unknown>>;
}

const defaultStructuredOutputSchema = z.object({}).catchall(z.unknown());

export function defineTool<T extends z.ZodType>(config: ToolConfig<T>): McpToolDefinition {
  return {
    name: config.name,
    description: config.description,
    permission: config.permission,
    annotations: {
      readOnlyHint: config.annotations.readOnlyHint,
      destructiveHint: config.annotations.destructiveHint,
      idempotentHint: config.annotations.idempotentHint ?? config.permission === 'READ',
      openWorldHint: config.annotations.openWorldHint ?? false,
    },
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema ?? defaultStructuredOutputSchema,
    execution: { taskSupport: config.execution?.taskSupport ?? 'forbidden' },
    parse(input: unknown): Result<unknown> {
      const parsed = config.inputSchema.safeParse(input);
      return parsed.success ? ok(parsed.data) : err({ code: 'INVALID_INPUT', message: 'Tool input is invalid', recoverable: false });
    },
    execute(input: unknown, signal: AbortSignal, authorization?: InvocationAuthorization, budget?: ResultBudget, context?: McpToolExecutionContext): Promise<Result<unknown>> {
      return config.handler(input as z.infer<T>, signal, authorization, budget, context);
    },
  };
}

export function missingService<T>(): Result<T> {
  return err({ code: 'INTERNAL_ERROR', message: 'MCP application service is unavailable', recoverable: true });
}

export type { ApplyPatchRequest, DeleteFileRequest, EditFileRequest, MoveFileRequest, ReadFileRequest, ReadFilesRequest, WriteFileRequest };
