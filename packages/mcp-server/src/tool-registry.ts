import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  appError,
  canonicalJsonStringify,
  classifyWorkspaceSourceEvidence,
  createTraceId,
  err,
  isTraceId,
  MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH,
  MAX_APPROVAL_SUMMARY_LENGTH as MAX_APPROVAL_RECORD_SUMMARY_LENGTH,
  ok,
  type CommandSpec,
  type GoalLeaseProof,
  type AppError,
  type AppErrorCode,
  type ApprovalRiskCategory,
  type ApprovalTargetState,
  type InvocationAuthorization,
  type InvocationAuthorizationMode,
  type InvocationAuthorizationSource,
  type Result,
  type ResultBudget,
  type TraceProjection,
  type WorkspaceSourceEvidenceIdentity,
} from '@unified-mpc/domain';
import { classifySecretMaterial } from '@unified-mpc/code-intelligence';
import type { McpTraceMetadata } from '@unified-mpc/extensions';
import { z } from 'zod';
import { WORKSPACE_RESUME_DEFAULT_LIMIT, redactDiagnosticText, sanitizeException, type CreateApprovalRequestInput, type CreatedApprovalRequest, type DiagnosticLogger, type FileActor, type WorkspaceResumeSnapshot } from '@unified-mpc/application';
import type { ActivityTargetDetail } from '@unified-mpc/audit';
import { CAPABILITY_ACTIVE_WORKSPACE_ROOT_METADATA_KEY, CAPABILITY_GOAL_CORRELATION_METADATA_KEY, CAPABILITY_TRACE_ID_METADATA_KEY, withCapabilityGoalCorrelation, withCapabilityTraceId } from '@unified-mpc/capabilities';
import { DefaultPermissionEngine, permissionProfiles, type ApprovalExecutionResult, type PermissionProfile, type PolicyRequest } from '@unified-mpc/permissions';
import {
  DEFAULT_CHILD_MCP_CALL_ADMISSION_COST,
  DEFAULT_CONTEXT_SCAN_ADMISSION_COST,
  DEFAULT_LSP_PROCESS_ADMISSION_COST,
  DEFAULT_RAG_INDEX_ADMISSION_COST,
  DEFAULT_GOAL_PROCESS_ADMISSION_COST,
  tryAdmitChildMcpCall,
  tryAdmitContextScan,
  tryAdmitRagIndex,
  tryAdmitGoalProcess,
  type ResourceAdmissionController,
  type ResourceAdmissionLease,
} from '@unified-mpc/workspace';
import {
  DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY,
  DEFAULT_PONYTAIL_MODE,
  DEFAULT_TOOL_AVAILABILITY_SNAPSHOT,
  parsePonytailMode,
  parsePonytailModeOverride,
  prohibitedAgentCommandReason,
  prohibitedAgentGitInvocationReason,
  parseGitInvocation,
  resolveEffectiveToolAvailability,
  resolvePonytailPolicy,
  workspacePonytailMode,
  type DestructiveAutoApprovalPolicy,
  type PonytailMode,
  type ResolvedPonytailPolicy,
  type ToolAvailabilitySnapshot,
} from '@unified-mpc/shared';
import { ActivityTracker, describeStructuredResultDetail, readTraceContext, summarizeStructuredResultTarget, summarizeToolTarget, type ActivitySink, type TraceContext } from './activity-tracker.js';
import { recordAgentSwarmOperationTrace, recordApprovalTrace, recordCacheOperationTrace, recordCanonicalOperationTrace, recordCapabilityOperationTrace, recordCodeIntelligenceOperationTrace, recordCodeNavigationOperationTrace, recordCodexOperationTrace, recordCompoundContextOperationTrace, recordContextBrokerOperationTrace, recordContributionTrace, recordDiagnosticsOperationTrace, recordDispatchOperationTrace, recordExtensionCatalogOperationTrace, recordExtensionLifecycleOperationTrace, recordFileOperationTrace, recordHarnessBootstrapOperationTrace, recordHostDiagnosticsOperationTrace, recordGitOperationTrace, recordGoalOperationTrace, recordLspOperationTrace, recordMergeOperationTrace, recordPermissionOperationTrace, recordPlanningOperationTrace, recordPolicyDecisionTrace, recordProcessOperationTrace, recordRagIndexOperationTrace, recordRepositoryContextOperationTrace, recordGitTestInsightOperationTrace, recordBrowserContextOperationTrace, recordVisualInsightOperationTrace, recordDocumentInsightOperationTrace, recordDatabaseOperationTrace, recordProjectOperationTrace, recordOpsOperationTrace, recordSupportOperationTrace, recordWorktreeOperationTrace, recordRagRetrievalOperationTrace, recordResourceAdmissionTrace, recordRuntimeObservation, recordRuntimeTaskOperationTrace, recordScheduledContinuationOperationTrace, recordSearchOperationTrace, recordSessionOperationTrace, recordShellAdmissionTrace, recordToolDiscoveryOperationTrace, recordWorkspaceIndexOperationTrace, recordWorkspaceManagementOperationTrace, recordWorkspaceQueryOperationTrace, type ApprovalTraceOutcome } from './trace-contribution.js';
import { recordableDeferredHandle, recordableDeferredSettlement, type DeferredHandleRecorder, type DeferredSettlementRecorder } from './deferred-handle-descriptor.js';
import { ContextEngine } from './context-engine.js';
import { ContextEconomyRuntime } from './context-economy.js';
import { isScopedAutoApprovalAllowed, type WorkspaceScope, type WorkspaceScopeUnavailable } from './destructive-scope.js';
import { FilePageEngine } from './file-page-engine.js';
import { IncrementalVerifier } from './incremental-verifier.js';
import { HarnessActivationLedger, codeMutationPaths, hashHarnessText, isPhaseDecidedMutation, isRestoreMutationTool, requiresActiveWorkspaceScope, type HarnessActivationContext, type PreparationReceipt } from './harness-runtime.js';
import { normalizeBatchManifest, type BatchManifest, type BatchManifestCall } from './approval-batch.js';
import { buildBatchApprovalAnalysis, buildToolApprovalAnalysis, buildToolApprovalRiskCategory as classifyApprovalRiskCategory, classifyToolApprovalRiskCategory, collectApprovalPathFacts, curlCredentialShortOption, redactApprovalText, type ApprovalAnalysisFacts, type BatchApprovalChildAnalysis } from './approval-analysis.js';
import { combineBatchTargetState, computeTargetStateDigest, extractApprovalTargetPaths } from './approval-target-state.js';
import { resolveMutationSubjects, type MutationSubjectResolvers } from './mutation-subject.js';
import {
  DEFAULT_MUTATE_MODE,
  DEFAULT_OPAQUE_MUTATE_POLICY,
  describeMutateBlockers,
  describeOpaqueMutateAdmission,
  describeOpaqueMutateRefusal,
  evaluateMutateGate,
  evaluateOpaqueMutateGate,
  workspaceWorkflowGate,
  type WorkspaceWorkflowGate,
} from './mutate-gate.js';
import { explainMutationBlockers, type BlockedWorkProjection } from './workflow-blockers.js';
import {
  BUNDLED_PONYTAIL_REVIEW_SKILL_ID,
  BUNDLED_PONYTAIL_SKILL_ID,
  PonytailActivationLedger,
  isCodingMutation,
  type PonytailActivationContext,
} from './ponytail-runtime.js';
import { ambiguousGitCheckoutTargetForTool, inspectMutationOperation, permissionLevelForMutationDecision, requiresMutationConfirmation, type GitCheckoutRefContext, type MutationKind, type MutationPolicyDecision } from './mutation-policy.js';
import { mapError, mapResult, type McpToolResponse } from './result-mapper.js';
import { sharedProcessRagIndexAdmissionTracker, type RagIndexAdmissionTracker } from './rag-index-admission.js';
import { sharedProcessGoalProcessAdmissionTracker, type GoalProcessAdmissionTracker } from './goal-process-admission.js';
import {
  DEFAULT_PRE_EDIT_DEMAND_QUEUE_LIMIT,
  DEFAULT_PRE_EDIT_DEMAND_WAIT_TIMEOUT_MS,
  flatSubmissionDetails,
  isDemandablePreEditHead,
  MAX_PRE_EDIT_DELTA_FILES,
  preEditOperationId,
  PreEditDemandRuntime,
  type PreEditDeltaJob,
} from './pre-edit-demand.js';
import { agentSwarmTools } from './tools/agent-swarm-tools.js';
import { batchTools } from './tools/batch-tools.js';
import { contextTools } from './tools/context-tools.js';
import { filePageTools } from './tools/file-page-tools.js';
import { workspaceIndexTools } from './tools/workspace-index-tools.js';
import { upgradeTools } from './tools/upgrade-tools.js';
import { ToolSchemaRegistry } from './tool-schema-registry.js';
import { isAdvertisedDeliveryState } from './tool-delivery-contract.js';
import { upgradeCatalogEntry } from './upgrade-catalog.js';
import type { SetOfMarksObservationStore } from './set-of-marks-service.js';
import { codexTools } from './tools/codex-tools.js';
import { capabilityTools } from './tools/capability-tools.js';
import { fileTools } from './tools/file-tools.js';
import { gitTools } from './tools/git-tools.js';
import { goalTools } from './tools/goal-tools.js';
import { harnessTools } from './tools/harness-tools.js';
import { mcpBridgeTools } from './tools/mcp-bridge-tools.js';
import { canonicalTools } from './tools/canonical-tools.js';
import { codeIntelligenceTools } from './tools/code-intelligence-tools.js';
import { heavyJobQueueTools } from './tools/heavy-job-queue-tools.js';
import { mergeTools } from './tools/merge-tools.js';
import { processTools } from './tools/process-tools.js';
import { ragTools } from './tools/rag-tools.js';
import { sessionTools } from './tools/session-tools.js';
import { searchTools } from './tools/search-tools.js';
import { scheduledContinuationTools } from './tools/scheduled-continuation-tools.js';
import { skillTools } from './tools/skill-tools.js';
import { workspaceTools } from './tools/workspace-tools.js';
import { traceMetadataForContext, type BatchManifestGrant, type CodeFileEvidenceReport, type McpApplicationServices, type McpToolContext, type McpToolDefinition, type McpToolExecutionContext } from './tools/tool-types.js';

const THAI_RAG_EVENT_TYPES = ['decision', 'requirement', 'constraint', 'preference', 'milestone', 'handoff', 'root_cause_fix', 'explicit_remember'] as const;
const THAI_RAG_EVENT_TYPE_SET = new Set<string>(THAI_RAG_EVENT_TYPES);

/**
 * Slice 50 (#131): the bounded structural evidence attached to a pre-edit
 * prepare. Absence degrades to a reason instead of failing the prepare, because
 * a workspace without a stored generation is still safe to edit.
 */
type PreEditStructuralEvidence =
  | ({ readonly available: true } & CodeFileEvidenceReport)
  | {
      readonly available: false;
      readonly reason: 'no-generation' | 'outside-workspace' | 'unavailable' | 'error';
      readonly message: string;
    };

/** Bounds each of the three file-scoped structural answers a prepare carries. */
const PRE_EDIT_STRUCTURAL_EVIDENCE_LIMIT = 25;

export type { McpApplicationServices } from './tools/tool-types.js';
export type { ActiveProjectScope, WorkspaceScope, WorkspaceScopeUnavailable, WorkspaceScopeUnavailableReason } from './destructive-scope.js';
export type AuthorizationMode = InvocationAuthorizationMode;

export const MANDATORY_HARNESS_TOOL_NAMES = ['workspace_bootstrap', 'prepare_code_change'] as const;

export interface ToolRegistryOptions {
  readonly diagnostic?: DiagnosticLogger;
  readonly activity?: ActivitySink;
  readonly activityTracker?: ActivityTracker;
  /** Opt-in bounded trace projection for RAG/context/code-evidence contribution correlation (#136). */
  readonly traceProjection?: TraceProjection;
  /**
   * Records the handle a deferred call returned, so a later probe can ask the
   * authority that owns it. Best-effort: a recorder that throws is swallowed,
   * and a call with no recorded handle stays pinned.
   */
  readonly deferredHandleRecorder?: DeferredHandleRecorder;
  /**
   * Closes the journal row of a call its own response proved finished. Best-effort
   * too: a recorder that throws leaves the pin where the journal already put it.
   */
  readonly deferredSettlementRecorder?: DeferredSettlementRecorder;
  readonly sessionId?: string;
  readonly profileProvider?: () => PermissionProfile;
  /** Explicit transport-scoped authorization override. Effective only while the active profile is Full. */
  readonly authorizationModeProvider?: () => AuthorizationMode;
  /** Legacy compatibility. New callers should supply destructivePolicyProvider. */
  readonly allowAiDeleteProvider?: () => boolean;
  /** Fine-grained local destructive auto-approval policy. */
  readonly destructivePolicyProvider?: () => DestructiveAutoApprovalPolicy;
  /** @deprecated Request-selected workspace lookup is not an authorization boundary. */
  readonly workspaceScopeResolver?: (workspaceId: string) => WorkspaceScope | null | Promise<WorkspaceScope | null>;
  /** Host-owned active workspace used as the mutation authorization boundary. */
  readonly activeWorkspaceScopeProvider?: () => WorkspaceScope | null | Promise<WorkspaceScope | null>;
  /** Host-owned active project set; first entry is the primary/default project. */
  readonly activeWorkspaceScopesProvider?: () => readonly WorkspaceScope[] | Promise<readonly WorkspaceScope[]>;
  /**
   * #428: why the host has no usable active scope. Consulted only when a scope
   * cannot be resolved, so the failure names the real cause instead of claiming
   * the target path is outside the workspace.
   */
  readonly activeWorkspaceScopeUnavailableProvider?: () => WorkspaceScopeUnavailable | null | Promise<WorkspaceScopeUnavailable | null>;
  /** @deprecated Compatibility alias for activeWorkspaceScopeProvider. */
  readonly activeProjectProvider?: () => WorkspaceScope | null;
  /**
   * #19 consume-side approval spend port (e.g. `ApprovalRequestService`).
   * Required for a governed action supplied with `approvalId`; absent, the
   * call fails closed naming the approval broker configuration. `invokeApproved`
   * spends the approval once via this port before dispatch.
   */
  readonly approvalExecutionPort?: ApprovalExecutionPort;
  /**
   * #19 create-side seam (e.g. `ApprovalRequestService`). Required for a
   * governed mutation: a mutation needing confirmation creates a pending
   * approval at the exact-action point and returns `PERMISSION_REQUIRED` with
   * the approval payload instead of executing. Absent, a governed mutation
   * fails closed naming the approval broker configuration; there is no
   * native-prompt or chat-confirmation fallback.
   */
  readonly approvalRequestCreationPort?: ApprovalRequestCreationPort;
  /** Pending-approval lifetime for registry-created requests. Service-validated; invalid values fail closed at creation. */
  readonly approvalRequestTtlMs?: number;
  /** Exposes quota-consuming Codex delegation tools. Disabled unless explicitly enabled. */
  readonly codexToolsEnabled?: boolean;
  /** Current persisted global Ponytail coding policy. Missing or invalid values fail safely to OFF. */
  readonly ponytailModeProvider?: () => PonytailMode;
  /** Shared by transport-scoped server factories so exact skill activation survives per-request registry recreation. */
  readonly ponytailActivationLedger?: PonytailActivationLedger;
  /** Shared workspace harness/bootstrap and pre-edit authorization state for one MCP transport session. */
  readonly harnessActivationLedger?: HarnessActivationLedger;
  /** Current persisted per-tool user availability snapshot. Read dynamically so one registry instance observes live changes. */
  readonly toolAvailabilitySnapshotProvider?: () => ToolAvailabilitySnapshot;
  readonly incrementalVerifier?: IncrementalVerifier;
  readonly setOfMarksStore?: SetOfMarksObservationStore;
  readonly maxToolDurationMs?: number;
  /** Global text-result ceiling before returning data to an MCP client. */
  readonly maxToolResultBytes?: number;
  /** Tighter ceiling for opaque child MCP results, which clients commonly retain in conversation history. */
  readonly maxMcpCallResultBytes?: number;
  /** Shared process-level admission controller. Production server factories provide one by default. */
  readonly resourceAdmissionController?: ResourceAdmissionController;
  /** Weighted cost charged for each admitted heavy context/workspace read. */
  readonly contextScanAdmissionCost?: number;
  /** Weighted cost charged for each admitted child MCP call. */
  readonly mcpCallAdmissionCost?: number;
  /** Weighted cost charged while one LSP server process is alive. */
  readonly lspProcessAdmissionCost?: number;
  /** Weighted cost charged while one foreground native RAG indexing call is running. */
  readonly ragIndexAdmissionCost?: number;
  /** Bounded demand-first waiter queue bound (#346 behaviour 5, Slice A). */
  readonly preEditDemandQueueLimit?: number;
  /** Bounded blocking wait for the target's own demand-first delta (#346 Slice B). */
  readonly preEditDemandWaitTimeoutMs?: number;
  /** Weighted cost held for the real lifetime of one Goal-owned managed process. */
  readonly goalProcessAdmissionCost?: number;
}

export interface HostMutationApprovalRequest {
  readonly toolName: string;
  readonly mutationKind: MutationPolicyDecision['kind'];
  readonly reason: string;
  readonly summary: string;
  readonly workspaceId?: string;
  readonly workspaceRoot?: string;
  readonly externalMcpContract?: {
    readonly descriptorFingerprint: string;
    readonly catalogFingerprint?: string;
  };
}

/**
 * #19 consume-side seam: spend one approved exact action. Structural on
 * purpose — `ApprovalRequestService.executeApproved` satisfies it without
 * the mcp-server package depending on the application class.
 */
export interface ApprovalExecutionPort {
  executeApproved(approvalId: string, frozenAction: unknown, attempt: PolicyRequest, now: number, targetState?: ApprovalTargetState): Promise<ApprovalExecutionResult>;
}

/** #19 create-side seam: persist one pending approval for an exact action. Structural — `ApprovalRequestService` satisfies it. */
export interface ApprovalRequestCreationPort {
  requestApproval(input: CreateApprovalRequestInput): Promise<CreatedApprovalRequest | null>;
}

export const DEFAULT_TOOL_APPROVAL_REQUEST_TTL_MS = 900_000;

/** One governed `tool_batch` child prepared exactly as it was frozen at create time. */
interface PreparedBatchChild {
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly mutationKind: MutationKind;
  readonly workspaceRoot: string | undefined;
  readonly workspaceScope: WorkspaceScope | null;
  readonly activityWorkspaceId: string | undefined;
  readonly gitCheckoutRefContext: GitCheckoutRefContext | undefined;
}

/** One side-effect-free create-side evaluation of a normalized batch manifest. */
interface EvaluatedBatchManifest {
  readonly manifest: BatchManifest;
  readonly orderedCalls: readonly BatchManifestCall[];
  readonly preparedManifest: BatchManifest;
  readonly childGoalLeases: ReadonlyMap<string, GoalLeaseProof>;
  readonly children: readonly PreparedBatchChild[];
  readonly childWorkspaceIds: ReadonlySet<string>;
  readonly needsApproval: boolean;
  readonly askingCount: number;
  readonly highestMutationKind: MutationKind;
}

interface BatchRefusal {
  readonly response: McpToolResponse;
  readonly code: string;
  readonly message: string;
}

/** Conservative semantic risk category for a registry-created approval. Unknown/opaque effects classify high, never safe. */
export function buildToolApprovalRiskCategory(mutationKind: MutationKind, toolName?: string, input?: unknown): ApprovalRiskCategory {
  if (toolName !== undefined) return classifyToolApprovalRiskCategory(toolName, input, mutationKind);
  return classifyApprovalRiskCategory(mutationKind);
}

/** Frozen action presented at spend time: the exact tool + routed input about to execute. Creation (`requestApproval`) must derive the identical shape via `buildToolApprovalFrozenAction`. */
export function buildToolApprovalFrozenAction(toolName: string, input: unknown): { readonly tool: string; readonly input: unknown } {
  return { tool: toolName, input };
}

export interface ToolApprovalAttemptInput {
  readonly toolName: string;
  readonly mutationKind: MutationKind;
  readonly principalId: string;
  readonly workspaceId: string | undefined;
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

/**
 * Deterministic #19 attempt scope derived inside the registry at spend
 * time (never caller-asserted): agent principal, semantic action mapped
 * from the mutation kind, tool resource, and the routed workspace/goal
 * identity. Absent goal/generation stay absent so scope containment
 * compares drift exactly. An unknown workspace or blank principal
 * renders as `''`, which the execution gate refuses as malformed —
 * fail closed, never wildcard or shared identity.
 */
export function buildToolApprovalAttempt(input: ToolApprovalAttemptInput): PolicyRequest {
  const action: PolicyRequest['action'] = ((): PolicyRequest['action'] => {
    switch (input.mutationKind) {
      case 'read': return 'read';
      case 'bounded_write':
      case 'replace': return 'edit';
      case 'delete': return 'delete';
      case 'execute':
      case 'opaque_mutation': return 'execute';
    }
  })();
  return {
    principal: { kind: 'agent', id: input.principalId },
    action,
    resource: { kind: 'tool', id: input.toolName },
    context: {
      workspaceId: input.workspaceId ?? '',
      ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
      ...(input.executionGeneration === undefined ? {} : { executionGeneration: input.executionGeneration }),
    },
  };
}

const HEAVY_CONTEXT_ADMISSION_TOOLS = new Set(['workspace_context', 'workspace_full_scan', 'search_all', 'read_many_files']);
const GOAL_PROCESS_ADMISSION_TOOLS = new Set(['process_start', 'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build']);
/**
 * #305: these tools own a durable attempt/receipt before their expensive work
 * starts. Losing the client request must not cancel the run; the caller can
 * inspect the durable status and the registry reports the detached
 * continuation instead of pretending the work stopped.
 */
const DETACHED_PARENT_LOSS_TOOLS = new Set(['merge_verification_run']);

const DEFAULT_MCP_TOOL_RESPONSE_BUDGET_MS: number | null = null;
const DEFAULT_MAX_TOOL_RESULT_BYTES = 512 * 1024;
const DEFAULT_MAX_MCP_CALL_RESULT_BYTES = 256 * 1024;
/**
 * `tool_schema_list` with `detail=full` is the one listing whose whole purpose
 * is returning every tool's complete JSON schema, and `schema` duplicates
 * `inputSchema` by contract. At ~286 tools that catalog passed the 512 KiB
 * general ceiling, so the opt-in full listing gets its own bounded default
 * ceiling rather than shrinking the general one or paginating a response
 * callers and tests already read whole. It applies only to `detail=full` and
 * only when the caller did not configure an explicit `maxToolResultBytes`.
 */
const DEFAULT_MAX_TOOL_SCHEMA_LIST_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_APPROVAL_SUMMARY_LENGTH = 8_192;
const MAX_REMEMBERED_SHELL_TASKS = 512;
const MAX_REMEMBERED_ACTIVITY_HANDLES = 512;
const TRUSTED_INTERNAL_MEMORY_RAG_TOOLS = new Set([
  'working_memory_search',
  'working_memory_record',
  'workspace_memory_record',
  'rag_recall',
  'rag_remember',
  'rag_pre_edit_context',
  'rag_code_search',
  'rag_code_context',
  'rag_code_blast_radius',
  'rag_adopt_legacy_index',
  'rag_code_index',
  'rag_index_status',
  'rag_cancel_index',
  'rag_resolve_constraint',
  'rag_get_event',
]);

interface BudgetedToolExecution {
  readonly response: McpToolResponse;
  readonly settledResult?: Result<unknown>;
  readonly deferredSettlement?: Promise<Result<unknown> | undefined>;
}

type ProjectCommandKind = 'dev' | 'test' | 'lint' | 'typecheck' | 'build';

type ApprovalPreparation =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: McpToolResponse; readonly code: string; readonly message: string };

interface ResolvedPonytailInvocation {
  readonly context: PonytailActivationContext;
  readonly policy: ResolvedPonytailPolicy;
}

export class ToolRegistry {
  private readonly allTools: readonly McpToolDefinition[];
  private readonly describeBatchTool: (name: string) => McpToolDefinition | undefined;
  private readonly systemEligibleToolNames: ReadonlySet<string>;
  private readonly defaultExposedToolNames: ReadonlySet<string>;
  private readonly toolAvailabilitySnapshotProvider: () => ToolAvailabilitySnapshot;
  private readonly services: McpApplicationServices;
  private readonly actor: FileActor;
  private readonly diagnostic: DiagnosticLogger | undefined;
  private readonly activity: ActivityTracker;
  private readonly traceProjection: TraceProjection | undefined;
  private readonly deferredHandleRecorder: DeferredHandleRecorder | undefined;
  private readonly deferredSettlementRecorder: DeferredSettlementRecorder | undefined;
  private readonly schemaRegistry: ToolSchemaRegistry;
  private readonly sessionId: string | undefined;
  private readonly permissionEngine = new DefaultPermissionEngine();
  private readonly profileProvider: () => PermissionProfile;
  private readonly authorizationModeProvider: () => AuthorizationMode;
  private readonly destructivePolicyProvider: () => DestructiveAutoApprovalPolicy;
  private readonly ponytailModeProvider: () => PonytailMode;
  private readonly ponytailActivation: PonytailActivationLedger;
  private readonly harnessActivation: HarnessActivationLedger;
  private readonly activeWorkspaceScopeProvider: () => Promise<WorkspaceScope | null>;
  private readonly activeWorkspaceScopesProvider: (() => Promise<readonly WorkspaceScope[]>) | undefined;
  private readonly activeWorkspaceScopeUnavailableProvider: (() => Promise<WorkspaceScopeUnavailable | null>) | undefined;
  private readonly enforceActiveWorkspaceScope: boolean;
  private readonly approvalExecutionPort: ApprovalExecutionPort | undefined;
  private readonly approvalRequestCreationPort: ApprovalRequestCreationPort | undefined;
  private readonly approvalRequestTtlMs: number;
  private readonly activityWorkspaceResolver: (cwd: string) => Promise<string | undefined>;
  private readonly shellTaskWorkspaces = new Map<string, string>();
  private readonly shellTaskTargets = new Map<string, string>();
  private readonly processTargets = new Map<string, string>();
  private readonly codexTaskTargets = new Map<string, string>();
  private readonly maxToolDurationMs: number | null;
  private readonly maxToolResultBytes: number;
  private readonly maxToolSchemaListResultBytes: number;
  private readonly maxMcpCallResultBytes: number;
  private readonly resourceAdmissionController: ResourceAdmissionController | undefined;
  private readonly ragIndexAdmissionTracker: RagIndexAdmissionTracker | undefined;
  private readonly goalProcessAdmissionTracker: GoalProcessAdmissionTracker | undefined;
  private readonly contextScanAdmissionCost: number;
  private readonly mcpCallAdmissionCost: number;
  private readonly lspProcessAdmissionCost: number;
  private readonly ragIndexAdmissionCost: number;
  private readonly preEditDemand: PreEditDemandRuntime | undefined;
  private readonly preEditDemandWaitTimeoutMs: number;
  private readonly goalProcessAdmissionCost: number;

  public constructor(services: McpApplicationServices, actor: FileActor, options: ToolRegistryOptions = {}) {
    this.services = services;
    this.actor = actor;
    this.diagnostic = options.diagnostic;
    this.activity = options.activityTracker ?? new ActivityTracker(options.activity, undefined, undefined, options.traceProjection);
    this.traceProjection = options.traceProjection;
    this.deferredHandleRecorder = options.deferredHandleRecorder;
    this.deferredSettlementRecorder = options.deferredSettlementRecorder;
    this.sessionId = options.sessionId;
    this.profileProvider = options.profileProvider ?? ((): PermissionProfile => permissionProfiles.full);
    this.authorizationModeProvider = options.authorizationModeProvider ?? ((): AuthorizationMode => 'standard');
    this.destructivePolicyProvider = options.destructivePolicyProvider ?? ((): DestructiveAutoApprovalPolicy => legacyDeletePolicy(options.allowAiDeleteProvider?.() === true));
    this.ponytailModeProvider = options.ponytailModeProvider ?? ((): PonytailMode => DEFAULT_PONYTAIL_MODE);
    this.ponytailActivation = options.ponytailActivationLedger ?? new PonytailActivationLedger();
    this.harnessActivation = options.harnessActivationLedger ?? new HarnessActivationLedger();
    this.activeWorkspaceScopeProvider = normalizeActiveWorkspaceScopeProvider(options);
    this.activeWorkspaceScopesProvider = normalizeActiveWorkspaceScopesProvider(options);
    this.activeWorkspaceScopeUnavailableProvider = options.activeWorkspaceScopeUnavailableProvider === undefined
      ? undefined
      : async (): Promise<WorkspaceScopeUnavailable | null> => options.activeWorkspaceScopeUnavailableProvider!();
    this.enforceActiveWorkspaceScope = options.activeWorkspaceScopesProvider !== undefined || options.activeWorkspaceScopeProvider !== undefined || options.activeProjectProvider !== undefined;
    this.approvalExecutionPort = options.approvalExecutionPort;
    this.approvalRequestCreationPort = options.approvalRequestCreationPort;
    this.approvalRequestTtlMs = options.approvalRequestTtlMs ?? DEFAULT_TOOL_APPROVAL_REQUEST_TTL_MS;
    this.activityWorkspaceResolver = normalizeActivityWorkspaceResolver(services, actor);
    this.maxToolDurationMs = normalizeToolResponseBudget(options.maxToolDurationMs);
    this.maxToolResultBytes = normalizeToolResultBudget(options.maxToolResultBytes, DEFAULT_MAX_TOOL_RESULT_BYTES);
    this.maxToolSchemaListResultBytes = options.maxToolResultBytes === undefined
      ? DEFAULT_MAX_TOOL_SCHEMA_LIST_RESULT_BYTES
      : this.maxToolResultBytes;
    this.maxMcpCallResultBytes = Math.min(
      normalizeToolResultBudget(options.maxMcpCallResultBytes, DEFAULT_MAX_MCP_CALL_RESULT_BYTES),
      this.maxToolResultBytes,
    );
    this.resourceAdmissionController = options.resourceAdmissionController;
    this.ragIndexAdmissionTracker = this.resourceAdmissionController === undefined
      ? undefined
      : sharedProcessRagIndexAdmissionTracker(this.resourceAdmissionController);
    this.goalProcessAdmissionTracker = this.resourceAdmissionController === undefined
      ? undefined
      : sharedProcessGoalProcessAdmissionTracker(this.resourceAdmissionController);
    this.contextScanAdmissionCost = normalizePositiveInteger(
      options.contextScanAdmissionCost,
      DEFAULT_CONTEXT_SCAN_ADMISSION_COST,
    );
    this.mcpCallAdmissionCost = normalizePositiveInteger(
      options.mcpCallAdmissionCost,
      DEFAULT_CHILD_MCP_CALL_ADMISSION_COST,
    );
    this.lspProcessAdmissionCost = normalizePositiveInteger(
      options.lspProcessAdmissionCost,
      DEFAULT_LSP_PROCESS_ADMISSION_COST,
    );
    this.ragIndexAdmissionCost = normalizePositiveInteger(
      options.ragIndexAdmissionCost,
      DEFAULT_RAG_INDEX_ADMISSION_COST,
    );
    this.goalProcessAdmissionCost = normalizePositiveInteger(
      options.goalProcessAdmissionCost,
      DEFAULT_GOAL_PROCESS_ADMISSION_COST,
    );
    // Demand-first pre-edit evidence (#346 behaviour 5): the queue runtime is
    // process-lifetime demand state, so it shares the registry's admission
    // controller instead of inventing a second scheduler (non-goal).
    this.preEditDemand = this.resourceAdmissionController === undefined ? undefined : new PreEditDemandRuntime({
      controller: this.resourceAdmissionController,
      cost: this.ragIndexAdmissionCost,
      queueLimit: normalizePositiveInteger(
        options.preEditDemandQueueLimit,
        DEFAULT_PRE_EDIT_DEMAND_QUEUE_LIMIT,
      ),
      executor: (job: PreEditDeltaJob): Promise<void> => this.runPreEditDelta(job),
      ...(services.heavyJobQueue === undefined ? {} : { store: services.heavyJobQueue }),
    });
    this.preEditDemandWaitTimeoutMs = normalizePositiveInteger(
      options.preEditDemandWaitTimeoutMs,
      DEFAULT_PRE_EDIT_DEMAND_WAIT_TIMEOUT_MS,
    );
    const contextEconomy = new ContextEconomyRuntime();
    const context: McpToolContext = {
      services,
      actor,
      contextEconomy,
      ...(this.diagnostic === undefined ? {} : { diagnostic: this.diagnostic }),
      ...(this.resourceAdmissionController === undefined ? {} : { resourceAdmissionController: this.resourceAdmissionController }),
      resourceAdmissionSessionId: this.sessionId ?? (this.actor.sessionId?.trim() || this.actor.clientId),
      lspProcessAdmissionCost: this.lspProcessAdmissionCost,
      ragIndexAdmissionCost: this.ragIndexAdmissionCost,
      isToolExposed: (name) => this.isEffectivelyExposed(name),
      discoveryTools: () => this.allTools,
      setPonytailSessionSuppressed: (workspaceId, goalId, suppressed) => this.setPonytailSessionSuppressed(workspaceId, goalId, suppressed),
      bootstrapTaskContext: (signal) => this.bootstrapTaskContext(signal),
      bootstrapWorkspaceHarness: (workspaceId, signal, trace) => this.bootstrapWorkspaceHarness(workspaceId, signal, trace),
      prepareCodeChange: (workspaceId, filePath, proposedSymbol, runGodkillerSafetyCheck, signal, trace) => this.prepareCodeChange(workspaceId, filePath, proposedSymbol, runGodkillerSafetyCheck, signal, false, trace),
      workingMemorySearch: (workspaceId, query, signal, budget, trace) => this.workingMemorySearch(workspaceId, query, signal, budget, trace),
      workingMemoryRecord: (workspaceId, name, entityType, observations, signal, budget, trace) => this.workingMemoryRecord(workspaceId, name, entityType, observations, signal, budget, trace),
      ragRecall: (workspaceId, query, category, limit, signal, budget, trace) => this.ragRecall(workspaceId, query, category, limit, signal, budget, trace),
      ragRemember: (workspaceId, content, category, signal, budget, trace) => this.ragRemember(workspaceId, content, category, signal, budget, trace),
      nativeRagCall: (workspaceId, tool, args, signal, budget, trace) => this.nativeRagCall(workspaceId, tool, args, signal, budget, trace),
    };
    const contextEngine = new ContextEngine(services, actor, contextEconomy);
    const filePageEngine = new FilePageEngine(services, actor);
    const incrementalVerifier = options.incrementalVerifier ?? new IncrementalVerifier();
    const workspace = workspaceTools(context);
    const files = fileTools(context);
    const allBaseTools: readonly McpToolDefinition[] = [
      ...workspace,
      ...harnessTools(context),
      ...files.slice(0, 2),
      ...searchTools(context),
      ...gitTools(context),
      ...files.slice(2),
      ...processTools(context),
      ...codexTools(context),
      ...agentSwarmTools(context),
      ...capabilityTools(context, options.setOfMarksStore),
      ...skillTools(context),
      ...mcpBridgeTools(context),
      ...mergeTools(context),
      ...heavyJobQueueTools(context),
      ...canonicalTools(context),
      ...codeIntelligenceTools(context),
      ...ragTools(context),
      ...contextTools(context, contextEngine),
      ...filePageTools(filePageEngine),
      ...workspaceIndexTools(context),
      ...sessionTools(context, incrementalVerifier),
      ...goalTools(context),
      ...scheduledContinuationTools(context),
      ...upgradeTools(context, incrementalVerifier, this.activity),
    ];
    const exposedAllBaseTools = allBaseTools.map((tool) => withToolEnvelopes(tool));
    const systemEligibleBaseTools = exposedAllBaseTools.filter((tool) => {
      if ((tool.name.startsWith('codex_') || tool.name === 'agent_swarm_run') && options.codexToolsEnabled !== true) return false;
      if (tool.name === 'agent_swarm_run' && services.agentSwarm === undefined) return false;
      const catalogEntry = upgradeCatalogEntry(tool.name);
      return catalogEntry === undefined || isAdvertisedDeliveryState(catalogEntry.deliveryState);
    });
    const defaultExposedBaseTools = systemEligibleBaseTools.filter((tool) => {
      if (tool.name.startsWith('codex_')) return options.codexToolsEnabled === true;
      if (tool.name === 'agent_swarm_run') return options.codexToolsEnabled === true;
      return true;
    });
    const describeBatchTool = (name: string): McpToolDefinition | undefined =>
      exposedAllBaseTools.find((tool) => tool.name === name);
    this.describeBatchTool = describeBatchTool;
    const exposedBatchTools = batchTools({
      // Recursive batch children never create or spend approvals: each
      // subcall is covered only by the consumed exact batch manifest grant,
      // so no orphan pending records are buried inside a batch result.
      invoke: (name, input, signal, grant, callId, traceContext) => this.invokeInternal(
        name,
        input,
        traceContext,
        signal,
        undefined,
        true,
        grant === undefined || callId === undefined ? undefined : { grant, callId },
      ),
      describe: describeBatchTool,
    }).map((tool) => withToolEnvelopes(tool));
    this.allTools = [...exposedAllBaseTools, ...exposedBatchTools];
    this.systemEligibleToolNames = new Set([...systemEligibleBaseTools, ...exposedBatchTools].map((tool) => tool.name));
    this.defaultExposedToolNames = new Set([...defaultExposedBaseTools, ...exposedBatchTools].map((tool) => tool.name));
    this.toolAvailabilitySnapshotProvider = options.toolAvailabilitySnapshotProvider ?? ((): ToolAvailabilitySnapshot => DEFAULT_TOOL_AVAILABILITY_SNAPSHOT);
    this.schemaRegistry = new ToolSchemaRegistry();
    for (const tool of this.allTools) this.schemaRegistry.register(tool);
  }

  public list(): readonly McpToolDefinition[] {
    return this.listExposedDefinitions();
  }
  public listExposedDefinitions(): readonly McpToolDefinition[] {
    return this.allTools.filter((tool) => this.isEffectivelyExposed(tool.name));
  }
  public describeExposedDefinition(name: string): McpToolDefinition | undefined {
    const tool = this.allTools.find((candidate) => candidate.name === name);
    return tool !== undefined && this.isEffectivelyExposed(name) ? tool : undefined;
  }
  public listAll(): readonly McpToolDefinition[] { return this.allTools; }
  public listInFlight(): ReturnType<ActivityTracker['listInFlight']> { return this.activity.listInFlight(); }
  public listSchemas(): ReturnType<ToolSchemaRegistry['list']> { return this.schemaRegistry.list(); }
  public describeSchema(name: string): ReturnType<ToolSchemaRegistry['describe']> { return this.schemaRegistry.describe(name); }
  public describeInputJsonSchema(name: string): Record<string, unknown> | undefined {
    const inputSchema = this.schemaRegistry.describe(name)?.inputSchema;
    if (!(inputSchema instanceof z.ZodType)) return undefined;
    try {
      const jsonSchema = z.toJSONSchema(inputSchema);
      return typeof jsonSchema === 'object' && jsonSchema !== null && !Array.isArray(jsonSchema)
        ? jsonSchema as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  }

  private currentToolAvailabilitySnapshot(): ToolAvailabilitySnapshot {
    try {
      return this.toolAvailabilitySnapshotProvider();
    } catch {
      return DEFAULT_TOOL_AVAILABILITY_SNAPSHOT;
    }
  }

  private isEffectivelyExposed(name: string): boolean {
    const systemEligible = this.systemEligibleToolNames.has(name);
    if (!systemEligible) return false;
    // Harness preconditions are inseparable from a mutation-capable coding surface.
    // User/tool projection overrides must never hide the gates while leaving code
    // mutation tools callable, otherwise the host can deadlock before an edit.
    if (MANDATORY_HARNESS_TOOL_NAMES.some((toolName) => toolName === name)) return true;
    return resolveEffectiveToolAvailability({
      name,
      snapshot: this.currentToolAvailabilitySnapshot(),
      systemEligible,
      defaultEnabled: this.defaultExposedToolNames.has(name),
    }).effectiveExposed;
  }

  public async invoke(name: string, input: unknown, traceContext?: TraceContext, parentSignal?: AbortSignal): Promise<McpToolResponse> {
    return this.invokeInternal(name, input, traceContext, parentSignal, undefined, false);
  }

  /**
   * #19 phase 3: when unified approval substitution is actually required,
   * execute only after the configured approval port spends
   * `approvalId` once against the exact frozen action + derived attempt
   * scope. When no substitution is required (profile ALLOW, full bypass,
   * trusted internal, policy auto-approved), the approval is left unspent
   * and the call behaves exactly like `invoke`. Profile DENY, scope
   * fences, harness and admission gates still apply either way, and
   * internal recursive invokes (e.g. batch) never inherit the approval.
   */
  public async invokeApproved(name: string, input: unknown, approvalId: string, traceContext?: TraceContext, parentSignal?: AbortSignal): Promise<McpToolResponse> {
    return this.invokeInternal(name, input, traceContext, parentSignal, approvalId, false);
  }

  private async invokeInternal(name: string, input: unknown, suppliedTraceContext: TraceContext | undefined, parentSignal: AbortSignal | undefined, approvalId: string | undefined, approvalCreationSuppressed: boolean, batchGrantContext?: { readonly grant: BatchManifestGrant; readonly callId: string }): Promise<McpToolResponse> {
    const normalizedTrace = readTraceContext(suppliedTraceContext);
    const selectedTraceId = isTraceId(normalizedTrace.traceId) ? normalizedTrace.traceId : undefined;
    const traceId = selectedTraceId ?? createTraceId();
    const traceContext: TraceContext = {
      ...(suppliedTraceContext?.sessionId === undefined ? {} : { sessionId: suppliedTraceContext.sessionId }),
      traceId,
      ...(normalizedTrace.traceParent === undefined ? {} : { traceParent: normalizedTrace.traceParent }),
      // Identifier-less caller state must not attach to a generated local trace,
      // matching server dispatch coherence.
      ...(selectedTraceId === undefined ? {} : {
        ...(normalizedTrace.traceState === undefined ? {} : { traceState: normalizedTrace.traceState }),
        ...(normalizedTrace.baggage === undefined ? {} : { baggage: normalizedTrace.baggage }),
      }),
    };
    const profile = this.profileProvider();
    const fullBypass = profile.name === 'full' && this.authorizationModeProvider() === 'full_bypass';
    const authorizationMode: AuthorizationMode = fullBypass ? 'full_bypass' : 'standard';
    const activityWorkspaceId = await this.resolveActivityWorkspaceId(name, input);
    const workspaceActivityInput = withActivityWorkspaceId(stripCallerTraceCorrelation(stripCallerGoalCorrelation(stripGoalLeaseEnvelope(stripApprovalRationaleEnvelope(input)))), activityWorkspaceId);
    const activityInput = this.withRememberedActivityTarget(name, workspaceActivityInput);
    const callId = await this.activity.begin(
      name,
      activityInput,
      { ...traceContext, ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }) },
      authorizationMode,
    );
    const started = Date.now();
    let fencedMutationEnd: ((mutationSucceeded?: boolean) => Promise<void>) | undefined;
    let deferredSettled = false;
    let durableGoalExecutionAdmitted = false;
    let resourceAdmissionLease: ResourceAdmissionLease | undefined;
    let backgroundRagAdmissionWorkspaceId: string | undefined;
    let goalProcessAdmissionWorkspaceId: string | undefined;
    const releaseResourceAdmission = (): void => {
      if (resourceAdmissionLease === undefined || this.resourceAdmissionController === undefined) return;
      this.resourceAdmissionController.release(resourceAdmissionLease);
      resourceAdmissionLease = undefined;
    };
    try {
      const tool = this.allTools.find((candidate) => candidate.name === name);
      if (tool === undefined || !this.isEffectivelyExposed(name)) {
        const response = mapError(appError('INVALID_INPUT', 'Unknown MCP tool'));
        await this.activity.end(callId, 'INVALID_INPUT', Date.now() - started, 'Unknown MCP tool');
        return response;
      }
      let batchGrantAuthorized = false;
      let batchGrantExpectedInput: unknown;
      if (batchGrantContext !== undefined) {
        if (name === 'tool_batch' || !batchGrantContext.grant.claimChild(batchGrantContext.callId, name, input)) {
          const message = 'Batch manifest grant refused: child does not match the consumed manifest';
          const response = mapError(appError('PERMISSION_DENIED', message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
        batchGrantAuthorized = true;
        batchGrantExpectedInput = input;
      }
      if (approvalId !== undefined && this.approvalExecutionPort === undefined) {
        const message = 'Exact-action approval execution is unavailable; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to consume an approval';
        const response = mapError(appError('PERMISSION_DENIED', message));
        if (this.traceProjection !== undefined) {
          recordApprovalTrace({
            projection: this.traceProjection,
            traceContext,
            callId,
            ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
            observation: 'spend',
            outcome: 'unavailable',
            toolName: name,
            batch: name === 'tool_batch',
          });
        }
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
        return response;
      }
      const parsed = tool.parse(batchGrantAuthorized ? stripPreparedProjectCommandField(name, input) : input);
      if (!parsed.ok) {
        const response = mapError(parsed.error);
        await this.activity.end(callId, parsed.error.code, Date.now() - started, parsed.error.message);
        return response;
      }
      const goalLease = readGoalLeaseProof(parsed.value)
        ?? (batchGrantAuthorized && batchGrantContext !== undefined
          ? batchGrantContext.grant.goalLeaseFor(batchGrantContext.callId)
          : undefined);
      const agentRationale = readApprovalRationaleEnvelope(parsed.value);
      const parsedInput = stripCallerTraceCorrelation(stripCallerGoalCorrelation(stripGoalLeaseEnvelope(stripApprovalRationaleEnvelope(parsed.value))));
      let activeRoutedInput = await this.routeInputToActiveWorkspace(tool.name, parsedInput);
      const hardBlockedReason = hardBlockedInvocationReason(tool.name, activeRoutedInput);
      if (hardBlockedReason !== undefined) {
        const response = mapError(appError('PERMISSION_DENIED', hardBlockedReason));
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, hardBlockedReason);
        return response;
      }
      const prohibitedReason = fullBypass ? undefined : prohibitedInvocationReason(tool.name, activeRoutedInput);
      if (prohibitedReason !== undefined) {
        const response = mapError(appError('PERMISSION_DENIED', prohibitedReason));
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, prohibitedReason);
        return response;
      }
      let mutationDecision = await this.resolveMutationDecision(tool.name, activeRoutedInput, tool.permission, parentSignal);
      const policy = this.destructivePolicyProvider();
      const mutationWorkspaceId = readExplicitWorkspaceId(activeRoutedInput);
      const nativePathScopeRequired = requiresNativePathScope(tool.name, activeRoutedInput);
      let activeWorkspaceScope = !this.enforceActiveWorkspaceScope
        || (mutationDecision.kind === 'read' && !nativePathScopeRequired)
        ? null
        : await this.resolveActiveWorkspaceScope(mutationWorkspaceId);
      if (!fullBypass && mutationDecision.kind === 'execute' && commandExecutionLeavesActiveWorkspace(tool.name, activeRoutedInput, activeWorkspaceScope)) {
        mutationDecision = { kind: 'opaque_mutation', reason: 'Command execution explicitly targets a working directory outside the host Active Project' };
      }
      const mutationScopeMismatch = mutationDecision.kind !== 'read'
        && !COMMAND_EXECUTION_TOOLS.has(tool.name)
        && !ACTIVE_PROJECT_SELECTION_TOOLS.has(tool.name)
        && !GOAL_ADMISSION_RECOVERY_TOOLS.has(tool.name)
        && (mutationWorkspaceId !== undefined || requiresActiveWorkspaceScope(tool.name, mutationDecision))
        && (activeWorkspaceScope === null || mutationWorkspaceId === undefined || mutationWorkspaceId !== activeWorkspaceScope.workspaceId);
      const nativePathScopeMismatch = nativePathScopeRequired
        && (activeWorkspaceScope === null || (mutationWorkspaceId !== undefined && mutationWorkspaceId !== activeWorkspaceScope.workspaceId));
      if (!fullBypass && this.enforceActiveWorkspaceScope && (mutationScopeMismatch || nativePathScopeMismatch)) {
        const message = nativePathScopeMismatch
          ? 'Path-bearing native target does not match the host active workspace'
          : 'Mutation target does not match the host active workspace';
        const response = mapError(appError('PERMISSION_DENIED', message));
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
        return response;
      }
      const mutationFenceWorkspaceId = mutationWorkspaceId ?? activeWorkspaceScope?.workspaceId ?? activityWorkspaceId;
      let mutationFenceProof: GoalLeaseProof | undefined;
      // Only a proof the fence actually admitted may be recorded on a task. The
      // caller-supplied `goalLease` is a claim; without a live fence nothing
      // validates it, so a task must not inherit an unproven goal generation.
      let admittedGoalCorrelation: { readonly goalId: string; readonly executionGeneration: number } | undefined;
      if (
        mutationDecision.kind !== 'read'
        && mutationFenceWorkspaceId !== undefined
        && SCHEDULED_CONTINUATION_FENCED_TOOLS.has(tool.name)
        && this.services.goalMutationFence !== undefined
      ) {
        const fence = await this.services.goalMutationFence.inspectWorkspaceFence(this.actor, mutationFenceWorkspaceId);
        if (!fence.ok) {
          const response = mapError(fence.error);
          await this.activity.end(callId, fence.error.code, Date.now() - started, fence.error.message);
          return response;
        }
        if (fence.value !== null) {
          if (goalLease === undefined) {
            const message = 'This rolling scheduled goal requires the current goalLease proof before workspace mutation';
            const response = mapError(appError('CONFLICT', message, true));
            await this.activity.end(callId, 'CONFLICT', Date.now() - started, message);
            return response;
          }
          mutationFenceProof = goalLease;
        }
      }
      const explicitCommandWorkspaceScope = await this.resolveExplicitCommandWorkspaceScope(tool.name, activeRoutedInput);
      if (!explicitCommandWorkspaceScope.ok) {
        const response = mapError(explicitCommandWorkspaceScope.error);
        await this.activity.end(callId, explicitCommandWorkspaceScope.error.code, Date.now() - started, explicitCommandWorkspaceScope.error.message);
        return response;
      }
      if (explicitCommandWorkspaceScope.value !== null) {
        const identityBoundInput = bindCommandExecutionToActiveWorkspace(
          tool.name,
          activeRoutedInput,
          explicitCommandWorkspaceScope.value,
          true,
        );
        if (!identityBoundInput.ok) {
          const response = mapError(appError('PERMISSION_DENIED', identityBoundInput.message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, identityBoundInput.message);
          return response;
        }
        activeRoutedInput = identityBoundInput.value;
        activeWorkspaceScope = explicitCommandWorkspaceScope.value;
      }

      let gitCheckoutRefContext: GitCheckoutRefContext | undefined;
      if (mutationDecision.kind === 'delete') {
        const checkoutTarget = ambiguousGitCheckoutTargetForTool(tool.name, activeRoutedInput);
        if (checkoutTarget !== undefined) {
          gitCheckoutRefContext = await this.resolveGitCheckoutRefContext(
            checkoutTarget,
            mutationWorkspaceId ?? activeWorkspaceScope?.workspaceId ?? activityWorkspaceId,
            parentSignal,
            traceContext.traceId,
          );
          if (gitCheckoutRefContext?.resolvesAsGitRef?.(checkoutTarget) === true) {
            mutationDecision = inspectMutationOperation(tool.name, activeRoutedInput, tool.permission, gitCheckoutRefContext);
          }
        }
      }

      const policyAllowsScopedDestructive = !fullBypass && mutationWorkspaceId !== undefined
        && isScopedAutoApprovalAllowed(tool.name, activeRoutedInput, mutationDecision, policy, activeWorkspaceScope);
      const trustedInternalMemoryRag = TRUSTED_INTERNAL_MEMORY_RAG_TOOLS.has(tool.name);
      const effectivePermission = permissionLevelForMutationDecision(mutationDecision);
      const permissionDecision = fullBypass || trustedInternalMemoryRag ? 'ALLOW' : this.permissionEngine.decide(profile, {
        action: 'mcp:' + tool.name,
        level: policyAllowsScopedDestructive ? 'WRITE' : effectivePermission,
        workspaceId: readWorkspaceId(activeRoutedInput),
        target: tool.name,
        destructive: isDestructiveMutation(mutationDecision),
      });
      // #19 §12 / slice 43/1: unified approval is the only security authority
      // for a governed mutation. There is no native-prompt, chat-confirmation
      // or `userConfirmed` fallback; Full Bypass is a separately configured
      // runtime exception outside this protocol.
      const governedApprovalRequired = !trustedInternalMemoryRag
        && !policyAllowsScopedDestructive
        && (permissionDecision === 'ASK'
          || (!fullBypass && requiresProfileMutationConfirmation(tool.name, mutationDecision, profile)));
      if (this.traceProjection !== undefined) {
        recordPolicyDecisionTrace({
          projection: this.traceProjection,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          toolName: tool.name,
          profile: profile.name,
          mutationKind: mutationDecision.kind,
          permissionLevel: effectivePermission,
          permissionDecision,
          destructive: isDestructiveMutation(mutationDecision),
          governedApprovalRequired,
          fullBypass,
          scopedAutoApproval: policyAllowsScopedDestructive,
        });
      }
      // A profile DENY is never overridden by an approval or a batch grant.
      if (permissionDecision === 'DENY') {
        const message = 'MCP tool ' + tool.name + ' is denied by the active permission profile';
        const response = mapError(appError('PERMISSION_DENIED', message));
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
        return response;
      }
      if (governedApprovalRequired && approvalId === undefined && !batchGrantAuthorized
        && (approvalCreationSuppressed || this.approvalRequestCreationPort === undefined)) {
        const message = approvalCreationSuppressed
          ? `Batch child ${tool.name} requires a unified approval that only an exact batch manifest grant can supply; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to create a request`
          : 'Unified approval creation is unavailable for this mutation; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to create a request';
        const response = mapError(appError('PERMISSION_REQUIRED', message, true));
        if (this.traceProjection !== undefined) {
          recordApprovalTrace({
            projection: this.traceProjection,
            traceContext,
            callId,
            ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
            observation: 'request',
            outcome: 'unavailable',
            toolName: tool.name,
          });
        }
        await this.activity.end(callId, 'PERMISSION_REQUIRED', Date.now() - started, message);
        return response;
      }
      if (tool.name === 'finish_goal' && isRecord(activeRoutedInput) && activeRoutedInput.status === 'completed') {
        const finishGoalId = readTrimmedString(activeRoutedInput.goalId);
        const finishInvocation = finishGoalId === undefined ? undefined : await this.resolvePonytailInvocation(undefined, finishGoalId);
        if (finishInvocation !== undefined && (finishInvocation.policy.mode === 'full' || finishInvocation.policy.mode === 'ultra')) {
          const reviewState = this.ponytailActivation.state(finishInvocation.context, finishInvocation.policy);
          const currentSource = await this.observeWorkspaceSourceIdentity(finishInvocation.context.workspaceId, parentSignal);
          if (!currentSource.ok) {
            const message = `Ponytail ${finishInvocation.policy.mode.toUpperCase()} review freshness could not be verified: ${currentSource.error.message}`;
            const response = mapError(appError('CONFLICT', message, true));
            await this.activity.end(callId, 'CONFLICT', Date.now() - started, message);
            return response;
          }
          const sourceReviewStale = currentSource.value !== undefined
            && classifyWorkspaceSourceEvidence(reviewState.reviewSourceIdentity, currentSource.value) !== 'fresh';
          if (!reviewState.sessionSuppressed
            && reviewState.codeMutationGeneration > 0
            && (reviewState.reviewGeneration !== reviewState.codeMutationGeneration || sourceReviewStale)) {
            const message = `Ponytail ${finishInvocation.policy.mode.toUpperCase()} review is stale for the latest code/source state. Load ${BUNDLED_PONYTAIL_REVIEW_SKILL_ID}, run review_changes for this workspace/goal, then retry finish_goal.`;
            const response = mapError(appError('CONFLICT', message, true));
            await this.activity.end(callId, 'CONFLICT', Date.now() - started, message);
            return response;
          }
        }
      }
      if (tool.name === 'retry_goal_workspace_admission') {
        const recoveryHarnessError = await this.validateUnstagedRecoveryPreparedPaths(activeRoutedInput, parentSignal);
        if (recoveryHarnessError !== undefined && !recoveryHarnessError.ok) {
          const response = mapError(recoveryHarnessError.error);
          await this.activity.end(callId, recoveryHarnessError.error.code, Date.now() - started, recoveryHarnessError.error.message);
          return response;
        }
      }
      const codingMutation = mutationDecision.kind !== 'read' && isCodingMutation(tool.name, activeRoutedInput);
      const admissionIdentityMutation = mutationDecision.kind !== 'read'
        && isWorkspaceAdmissionIdentityMutation(tool.name, activeRoutedInput);
      // A restore names its subject through a store, and a command or a host task
      // names none at all, so none of them is a coding mutation by request shape.
      // They still reach the same seam: the phase decides what a subject it
      // cannot see is worth. The reach is the complement of the delegation list,
      // so the restore case is not a second branch — a tool that mutates cannot
      // leave it by being added under a new name.
      const subjectSeamTool = isPhaseDecidedMutation(tool.name);
      let claimedHarnessPaths: readonly string[] | undefined;
      let harnessGateNote: string | undefined;
      if (codingMutation || (mutationDecision.kind !== 'read' && subjectSeamTool)) {
        const harnessAdmission = await this.validateHarnessMutation(
          mutationFenceWorkspaceId ?? activeWorkspaceScope?.workspaceId ?? activityWorkspaceId,
          tool.name,
          activeRoutedInput,
          parentSignal,
          traceMetadataForContext(traceContext),
        );
        if (!harnessAdmission.ok) {
          const response = mapError(harnessAdmission.error);
          await this.activity.end(callId, harnessAdmission.error.code, Date.now() - started, harnessAdmission.error.message);
          return response;
        }
        claimedHarnessPaths = harnessAdmission.claimedPaths;
        harnessGateNote = harnessAdmission.gateNote;
      }
      const ponytailInvocation = codingMutation
        ? await this.resolvePonytailInvocation(mutationFenceWorkspaceId ?? activeWorkspaceScope?.workspaceId, goalLease?.goalId)
        : undefined;
      if (ponytailInvocation !== undefined && ponytailInvocation.policy.mode !== 'off') {
        const activation = this.ponytailActivation.state(ponytailInvocation.context, ponytailInvocation.policy);
        if (!activation.primarySkillLoaded && !activation.sessionSuppressed) {
          const message = `Ponytail ${ponytailInvocation.policy.mode.toUpperCase()} is active. Load ${BUNDLED_PONYTAIL_SKILL_ID} for this workspace/goal, then retry this code mutation.`;
          const response = mapError(appError('CONFLICT', message, true));
          await this.activity.end(callId, 'CONFLICT', Date.now() - started, message);
          return response;
        }
      }
      const scopedExecutionInput = fullBypass || explicitCommandWorkspaceScope.value !== null
        ? { ok: true as const, value: activeRoutedInput }
        : bindCommandExecutionToActiveWorkspace(tool.name, activeRoutedInput, activeWorkspaceScope);
      if (!scopedExecutionInput.ok) {
        const response = mapError(appError('PERMISSION_DENIED', scopedExecutionInput.message));
        await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, scopedExecutionInput.message);
        return response;
      }
      const approvalPreparation = await this.prepareApprovalInput(tool.name, scopedExecutionInput.value);
      if (!approvalPreparation.ok) {
        await this.activity.end(callId, approvalPreparation.code, Date.now() - started, approvalPreparation.message);
        return approvalPreparation.response;
      }
      const approvalExecutionInput = approvalPreparation.value;
      if (batchGrantAuthorized && batchGrantExpectedInput !== undefined) {
        let samePrepared = false;
        try {
          samePrepared = canonicalJsonStringify(approvalExecutionInput) === canonicalJsonStringify(batchGrantExpectedInput);
        } catch {
          samePrepared = false;
        }
        if (!samePrepared) {
          const message = 'Batch manifest grant refused: child preparation changed after approval';
          const response = mapError(appError('PERMISSION_DENIED', message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
      }
      // #19 §12: one exact `tool_batch` manifest is one governed action and
      // one approval request. Owned before the generic create point so a
      // batch never produces both a manifest request and a dispatcher-level
      // `tool_batch` request for the raw input. Missing broker ports fail
      // closed per child inside the dispatcher; structural batch validation
      // stays with the approval-creation path so non-approval batches keep
      // their per-child results.
      if (this.approvalRequestCreationPort !== undefined
        && approvalId === undefined
        && !approvalCreationSuppressed
        && tool.name === 'tool_batch') {
        const batchRefusal = await this.createBatchApprovalForManifest({
          rawInput: approvalExecutionInput,
          activeWorkspaceScope,
          mutationFenceWorkspaceId,
          agentRationale,
          goalLease,
          profile,
          fullBypass,
          parentSignal,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
        });
        if (batchRefusal !== undefined) {
          await this.activity.end(callId, batchRefusal.code, Date.now() - started, batchRefusal.message);
          return batchRefusal.response;
        }
      }
      // #19 create point: same post-preparation input the spend side
      // freezes, so a created fingerprint can match at spend time. Any
      // governed action needs a persisted request: explicit chat confirmation
      // or `userConfirmed` is human intent, never permission, so it cannot skip
      // creation. Creation refusal fails closed here in this call.
      if (this.approvalRequestCreationPort !== undefined && approvalId === undefined && !approvalCreationSuppressed
        && tool.name !== 'tool_batch'
        && governedApprovalRequired) {
        const facts = await this.collectApprovalFacts(tool.name, approvalExecutionInput, activeWorkspaceScope, mutationFenceWorkspaceId, goalLease?.goalId, traceContext.traceId);
        const analysis = buildToolApprovalAnalysis({
          toolName: tool.name,
          input: approvalExecutionInput,
          mutationKind: mutationDecision.kind,
          ...(activeWorkspaceScope === null ? {} : { workspaceRoot: activeWorkspaceScope.rootPath }),
          ...(gitCheckoutRefContext === undefined ? {} : { gitCheckoutRefContext }),
          facts,
        });
        const category = analysis.category;
        const effectSummary = summarizeMutationForApproval(tool.name, approvalExecutionInput, activeWorkspaceScope);
        const blastRadius = analysis.blastRadius;
        const reversibility = analysis.reversibility;
        const safeguards = analysis.safeguards;
        const uncertainty = analysis.uncertainty;
        const declineEffect = 'If denied, this exact action will not execute; the agent may try a safer alternative or stop this step.';
        const targetState = await computeTargetStateDigest({
          toolName: tool.name,
          input: approvalExecutionInput,
          mutationKind: mutationDecision.kind,
          ...(activeWorkspaceScope === null ? {} : { workspaceRoot: activeWorkspaceScope.rootPath }),
          ...(isTraceId(traceContext.traceId) ? { traceId: traceContext.traceId } : {}),
        });
        if (!targetState.ok) {
          const message = `Approval request refused: target state is ${targetState.reason} and cannot be bounded`;
          const response = mapError(appError('PERMISSION_REQUIRED', message, true));
          if (this.traceProjection !== undefined) {
            recordApprovalTrace({
              projection: this.traceProjection,
              traceContext,
              callId,
              ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
              observation: 'request',
              outcome: 'refused',
              toolName: tool.name,
              category,
            });
          }
          await this.activity.end(callId, 'PERMISSION_REQUIRED', Date.now() - started, message);
          return response;
        }
        let created: CreatedApprovalRequest | null = null;
        try {
          created = await this.approvalRequestCreationPort.requestApproval({
            id: `ap_${randomUUID()}`,
            workspaceId: mutationFenceWorkspaceId ?? '',
            ...(goalLease === undefined ? {} : { goalId: goalLease.goalId }),
            ...(isTraceId(traceContext.traceId) ? { traceId: traceContext.traceId } : {}),
            category,
            frozenAction: buildToolApprovalFrozenAction(tool.name, approvalExecutionInput),
            scope: this.buildCurrentApprovalAttempt(tool.name, mutationDecision.kind, mutationFenceWorkspaceId, goalLease),
            targetStateRequired: targetState.required,
            ...(targetState.required ? { targetState: targetState.state } : {}),
            ...(agentRationale === undefined ? {} : { agentRationale: boundedApprovalRecordSummary(agentRationale) }),
            effectSummary: boundedApprovalRecordSummary(effectSummary),
            consequenceSummary: boundedApprovalRecordSummary(mutationDecision.reason),
            declineEffect,
            ...(blastRadius === undefined ? {} : { blastRadius }),
            reversibility,
            ...(safeguards === undefined ? {} : { safeguards }),
            ...(uncertainty === undefined ? {} : { uncertainty }),
            now: Date.now(),
            ttlMs: this.approvalRequestTtlMs,
          });
        } catch {
          created = null;
        }
        if (created === null) {
          const message = 'Approval request could not be created for this mutation';
          const response = mapError(appError('PERMISSION_REQUIRED', message, true));
          if (this.traceProjection !== undefined) {
            recordApprovalTrace({
              projection: this.traceProjection,
              traceContext,
              callId,
              ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
              observation: 'request',
              outcome: 'refused',
              toolName: tool.name,
              category,
              targetStateRequired: targetState.required,
            });
          }
          await this.activity.end(callId, 'PERMISSION_REQUIRED', Date.now() - started, message);
          return response;
        }
        if (this.traceProjection !== undefined) {
          recordApprovalTrace({
            projection: this.traceProjection,
            traceContext,
            callId,
            ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
            observation: 'request',
            outcome: 'created',
            toolName: tool.name,
            category,
            targetStateRequired: targetState.required,
          });
        }
        const message = `Approval required (${created.approvalId}): ${effectSummary} Decide this exact action, then retry via invokeApproved with approvalId ${created.approvalId}.`;
        const response = mapError(appError('PERMISSION_REQUIRED', message, true, {
          approval: {
            approvalId: created.approvalId,
            actionFingerprint: created.actionFingerprint,
            tool: tool.name,
            category,
            ...(agentRationale === undefined ? {} : { agentRationale }),
            effectSummary,
            consequenceSummary: mutationDecision.reason,
            declineEffect,
            ...(blastRadius === undefined ? {} : { blastRadius }),
            reversibility,
            ...(safeguards === undefined ? {} : { safeguards }),
            ...(uncertainty === undefined ? {} : { uncertainty }),
          },
        }));
        await this.activity.end(callId, 'PERMISSION_REQUIRED', Date.now() - started, message);
        return response;
      }
      // #19 spend point: after every registry validation above, before the
      // mutation fence and dispatch. Consumption is the authority and is
      // single-use — a refused spend executes nothing and burns nothing
      // beyond the port's own atomic semantics; a passed spend followed by
      // a later fence/admission/handler failure is not refunded (fail
      // closed: re-approval is required, never silent replay).
      let approvalConsumed = false;
      let approvalAttempt: PolicyRequest | undefined;
      let batchGrant: BatchManifestGrant | undefined;
      if (tool.name === 'tool_batch' && approvalId !== undefined) {
        const port = this.approvalExecutionPort;
        if (port === undefined) {
          const message = 'Exact-action approval execution is unavailable; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to consume an approval';
          const response = mapError(appError('PERMISSION_DENIED', message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
        const evaluatedBatch = await this.evaluateBatchManifest({
          rawInput: approvalExecutionInput,
          activeWorkspaceScope,
          mutationFenceWorkspaceId,
          agentRationale,
          goalLease,
          profile,
          fullBypass,
          parentSignal,
          traceContext,
        });
        if (!evaluatedBatch.ok) {
          await this.activity.end(callId, evaluatedBatch.refusal.code, Date.now() - started, evaluatedBatch.refusal.message);
          return evaluatedBatch.refusal.response;
        }
        const batchPlan = evaluatedBatch.value;
        if (batchPlan.needsApproval) {
          const targetEntries: { readonly callId: string; readonly state: ApprovalTargetState }[] = [];
          let targetFailure = false;
          for (const child of batchPlan.children) {
            const childTargetState = await computeTargetStateDigest({
              toolName: child.toolName,
              input: child.input,
              mutationKind: child.mutationKind,
              ...(child.workspaceRoot === undefined ? {} : { workspaceRoot: child.workspaceRoot }),
              ...(isTraceId(traceContext.traceId) ? { traceId: traceContext.traceId } : {}),
            });
            if (!childTargetState.ok) {
              targetFailure = true;
              break;
            }
            if (childTargetState.required) targetEntries.push({ callId: child.callId, state: childTargetState.state });
          }
          const combinedTargetState = targetFailure ? undefined : combineBatchTargetState(targetEntries);
          const presentedTargetState: ApprovalTargetState | undefined = targetFailure
            ? {
                version: 1,
                algorithm: 'unified-approval-target-state/v1',
                digest: `sha256:${randomBytes(32).toString('hex')}`,
                kind: 'composite',
              }
            : combinedTargetState;
          const approvalWorkspaceId = await this.resolveBatchApprovalWorkspaceId(mutationFenceWorkspaceId, batchPlan.childWorkspaceIds);
          if (approvalWorkspaceId === undefined) {
            const message = 'Batch approval refused: no single workspace could be resolved for this manifest';
            const response = mapError(appError('PERMISSION_DENIED', message));
            await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
            return response;
          }
          const attempt = this.buildCurrentApprovalAttempt('tool_batch', batchPlan.highestMutationKind, approvalWorkspaceId, goalLease);
          approvalAttempt = attempt;
          let spend: ApprovalExecutionResult;
          try {
            spend = await port.executeApproved(
              approvalId,
              buildToolApprovalFrozenAction('tool_batch', batchPlan.preparedManifest),
              attempt,
              Date.now(),
              presentedTargetState,
            );
          } catch {
            spend = { ok: false, reason: 'store-failed' };
          }
          if (!spend.ok) {
            const message = spend.reason === 'target-drift'
              ? 'Approval invalidated: target changed; request a fresh approval with the new analysis'
              : `Exact-action approval refused: ${spend.reason}`;
            const response = mapError(appError('PERMISSION_DENIED', message));
            if (this.traceProjection !== undefined) {
              recordApprovalTrace({
                projection: this.traceProjection,
                traceContext,
                callId,
                ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
                observation: 'spend',
                outcome: 'refused',
                toolName: 'tool_batch',
                batch: true,
                refusalReason: spend.reason,
              });
            }
            await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
            return response;
          }
          approvalConsumed = true;
          if (this.traceProjection !== undefined) {
            recordApprovalTrace({
              projection: this.traceProjection,
              traceContext,
              callId,
              ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
              observation: 'spend',
              outcome: 'consumed',
              toolName: 'tool_batch',
              batch: true,
            });
          }
          const claimed = new Set<string>();
          const manifestCalls = [
            ...batchPlan.preparedManifest.calls,
            ...(batchPlan.preparedManifest.groups ?? []).flatMap((group) => group.calls),
          ];
          batchGrant = {
            manifest: batchPlan.preparedManifest,
            goalLeaseFor(callId: string): GoalLeaseProof | undefined {
              return batchPlan.childGoalLeases.get(callId);
            },
            claimChild(childCallId: string, childTool: string, childInput: unknown): boolean {
              if (claimed.has(childCallId)) return false;
              const call = manifestCalls.find((candidate) => candidate.id === childCallId);
              if (call === undefined || call.tool !== childTool) return false;
              let equal = false;
              try {
                equal = canonicalJsonStringify(call.input) === canonicalJsonStringify(childInput);
              } catch {
                equal = false;
              }
              if (!equal) return false;
              claimed.add(childCallId);
              return true;
            },
          };
        } else if (this.traceProjection !== undefined) {
          recordApprovalTrace({
            projection: this.traceProjection,
            traceContext,
            callId,
            ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
            observation: 'spend',
            outcome: 'not_required',
            toolName: 'tool_batch',
            batch: true,
          });
        }
      }
      // Spend exactly when the unified approval is substituting for the
      // governed confirmation a plain call would have needed.
      const approvalSubstitutionRequired = governedApprovalRequired;
      if (approvalId !== undefined && tool.name !== 'tool_batch'
        && !approvalSubstitutionRequired && this.traceProjection !== undefined) {
        recordApprovalTrace({
          projection: this.traceProjection,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          observation: 'spend',
          outcome: 'not_required',
          toolName: tool.name,
        });
      }
      if (approvalId !== undefined && tool.name !== 'tool_batch' && approvalSubstitutionRequired) {
        const port = this.approvalExecutionPort;
        if (port === undefined) {
          const message = 'Exact-action approval execution is unavailable; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to consume an approval';
          const response = mapError(appError('PERMISSION_DENIED', message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
        const attempt = this.buildCurrentApprovalAttempt(tool.name, mutationDecision.kind, mutationFenceWorkspaceId, goalLease);
        approvalAttempt = attempt;
        const computedTargetState = await computeTargetStateDigest({
          toolName: tool.name,
          input: approvalExecutionInput,
          mutationKind: mutationDecision.kind,
          ...(activeWorkspaceScope === null ? {} : { workspaceRoot: activeWorkspaceScope.rootPath }),
          ...(isTraceId(traceContext.traceId) ? { traceId: traceContext.traceId } : {}),
        });
        // A spend-time computation failure still goes through the gate with a
        // structurally valid, unpredictable sentinel digest so the gate
        // atomically invalidates an approved grant on drift rather than
        // bypassing invalidation. Randomness prevents matching a stored digest
        // selected by a caller.
        const presentedTargetState: ApprovalTargetState | undefined = computedTargetState.ok
          ? (computedTargetState.required ? computedTargetState.state : undefined)
          : {
              version: 1,
              algorithm: 'unified-approval-target-state/v1',
              digest: `sha256:${randomBytes(32).toString('hex')}`,
              kind: 'filesystem',
            };
        let spend: ApprovalExecutionResult;
        try {
          spend = await port.executeApproved(
            approvalId,
            buildToolApprovalFrozenAction(tool.name, approvalExecutionInput),
            attempt,
            Date.now(),
            presentedTargetState,
          );
        } catch {
          spend = { ok: false, reason: 'store-failed' };
        }
        if (!spend.ok) {
          const message = spend.reason === 'target-drift'
            ? 'Approval invalidated: target changed; request a fresh approval with the new analysis'
            : `Exact-action approval refused: ${spend.reason}`;
          const response = mapError(appError('PERMISSION_DENIED', message));
          if (this.traceProjection !== undefined) {
            recordApprovalTrace({
              projection: this.traceProjection,
              traceContext,
              callId,
              ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
              observation: 'spend',
              outcome: 'refused',
              toolName: tool.name,
              refusalReason: spend.reason,
            });
          }
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
        approvalConsumed = true;
        if (this.traceProjection !== undefined) {
          recordApprovalTrace({
            projection: this.traceProjection,
            traceContext,
            callId,
            ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
            observation: 'spend',
            outcome: 'consumed',
            toolName: tool.name,
          });
        }
      }
      if (
        mutationFenceProof !== undefined
        && mutationFenceWorkspaceId !== undefined
        && this.services.goalMutationFence !== undefined
      ) {
        const admitted = selectedTraceId === undefined
          ? await this.services.goalMutationFence.begin(
            this.actor,
            mutationFenceWorkspaceId,
            callId,
            mutationFenceProof,
          )
          : await this.services.goalMutationFence.begin(
            this.actor,
            mutationFenceWorkspaceId,
            callId,
            mutationFenceProof,
            selectedTraceId,
          );
        if (!admitted.ok) {
          const response = mapError(admitted.error);
          await this.activity.end(callId, admitted.error.code, Date.now() - started, admitted.error.message);
          return response;
        }
        fencedMutationEnd = startGoalMutationFenceHeartbeat(
          this.services.goalMutationFence,
          callId,
          admitted.value.leaseGeneration,
        );
        admittedGoalCorrelation = {
          goalId: admitted.value.goalId,
          executionGeneration: admitted.value.leaseGeneration,
        };
        // The capability goal-correlation metadata injected into shell
        // execution below is not part of the spent frozen action, so the
        // fence-admitted identity must recheck against the spent attempt:
        // any drift between the caller lease the attempt was derived from
        // and the lease the fence actually admitted refuses execution.
        if (approvalConsumed && approvalAttempt !== undefined
          && (approvalAttempt.context.goalId !== admittedGoalCorrelation.goalId
            || approvalAttempt.context.executionGeneration !== admittedGoalCorrelation.executionGeneration)) {
          const message = 'Exact-action approval scope does not match the admitted goal generation';
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const response = mapError(appError('PERMISSION_DENIED', message));
          await this.activity.end(callId, 'PERMISSION_DENIED', Date.now() - started, message);
          return response;
        }
        // Same proof, recorded on the in-flight call: the completion's journal row then
        // says which generation ran the work, which is what lets a resumed session tell
        // a dead generation's open row from current work.
        this.activity.updateGoalCorrelation(callId, admittedGoalCorrelation);
        durableGoalExecutionAdmitted = true;
      }
      if (
        durableGoalExecutionAdmitted
        && GOAL_PROCESS_ADMISSION_TOOLS.has(tool.name)
        && this.resourceAdmissionController !== undefined
        && mutationFenceWorkspaceId !== undefined
      ) {
        const admission = tryAdmitGoalProcess(this.resourceAdmissionController, {
          operationId: callId,
          workspaceId: mutationFenceWorkspaceId,
          sessionId: this.sessionId ?? (this.actor.sessionId?.trim() || this.actor.clientId),
          ...(traceContext.traceId === undefined ? {} : { traceId: traceContext.traceId }),
          cost: this.goalProcessAdmissionCost,
        });
        if (this.traceProjection !== undefined) {
          recordResourceAdmissionTrace({
            projection: this.traceProjection,
            toolName: name,
            traceContext,
            callId,
            workspaceId: mutationFenceWorkspaceId,
            ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
            durationMs: Date.now() - started,
            decision: admission,
          });
        }
        if (!admission.admitted) {
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const message = admission.code === 'RESOURCE_PRESSURE'
            ? `Goal-owned process rejected by resource admission (${admission.reason}); retry after current expensive work settles`
            : `Goal-owned process rejected by resource admission (${admission.reason})`;
          const response = mapError(appError(admission.code, message, admission.retryable, {
            reason: admission.reason,
            requestedCost: admission.requestedCost,
            activeCost: admission.snapshot.activeCost,
            activeOperations: admission.snapshot.activeOperations,
          }));
          await this.activity.end(callId, admission.code, Date.now() - started, message);
          return response;
        }
        resourceAdmissionLease = admission.lease;
        goalProcessAdmissionWorkspaceId = mutationFenceWorkspaceId;
      }
      if (HEAVY_CONTEXT_ADMISSION_TOOLS.has(tool.name) && this.resourceAdmissionController !== undefined) {
        const admissionWorkspaceId = await this.resolveContextAdmissionWorkspaceId(
          approvalExecutionInput,
          activityWorkspaceId,
        );
        const admission = tryAdmitContextScan(this.resourceAdmissionController, {
          operationId: callId,
          workspaceId: admissionWorkspaceId,
          sessionId: this.sessionId ?? (this.actor.sessionId?.trim() || this.actor.clientId),
          ...(traceContext.traceId === undefined ? {} : { traceId: traceContext.traceId }),
          cost: this.contextScanAdmissionCost,
        });
        if (this.traceProjection !== undefined) {
          recordResourceAdmissionTrace({
            projection: this.traceProjection,
            toolName: name,
            traceContext,
            callId,
            workspaceId: admissionWorkspaceId,
            ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
            durationMs: Date.now() - started,
            decision: admission,
          });
        }
        if (!admission.admitted) {
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const message = admission.code === 'RESOURCE_PRESSURE'
            ? `Context/workspace read rejected by resource admission (${admission.reason}); retry after current expensive work settles`
            : `Context/workspace read rejected by resource admission (${admission.reason})`;
          const response = mapError(appError(admission.code, message, admission.retryable, {
            reason: admission.reason,
            requestedCost: admission.requestedCost,
            activeCost: admission.snapshot.activeCost,
            activeOperations: admission.snapshot.activeOperations,
          }));
          await this.activity.end(callId, admission.code, Date.now() - started, message);
          return response;
        }
        resourceAdmissionLease = admission.lease;
      }
      if (tool.name === 'mcp_call' && this.resourceAdmissionController !== undefined) {
        const admissionWorkspaceId = await this.resolveMcpCallAdmissionWorkspaceId(
          approvalExecutionInput,
          mutationFenceWorkspaceId ?? activityWorkspaceId,
        );
        const admission = tryAdmitChildMcpCall(this.resourceAdmissionController, {
          operationId: callId,
          workspaceId: admissionWorkspaceId,
          sessionId: this.sessionId ?? (this.actor.sessionId?.trim() || this.actor.clientId),
          ...(traceContext.traceId === undefined ? {} : { traceId: traceContext.traceId }),
          cost: this.mcpCallAdmissionCost,
        });
        if (this.traceProjection !== undefined) {
          recordResourceAdmissionTrace({
            projection: this.traceProjection,
            toolName: name,
            traceContext,
            callId,
            workspaceId: admissionWorkspaceId,
            ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
            durationMs: Date.now() - started,
            decision: admission,
          });
        }
        if (!admission.admitted) {
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const message = admission.code === 'RESOURCE_PRESSURE'
            ? `Child MCP call rejected by resource admission (${admission.reason}); retry after current expensive work settles`
            : `Child MCP call rejected by resource admission (${admission.reason})`;
          const response = mapError(appError(admission.code, message, admission.retryable, {
            reason: admission.reason,
            requestedCost: admission.requestedCost,
            activeCost: admission.snapshot.activeCost,
            activeOperations: admission.snapshot.activeOperations,
          }));
          await this.activity.end(callId, admission.code, Date.now() - started, message);
          return response;
        }
        resourceAdmissionLease = admission.lease;
      }
      if (
        tool.name === 'rag_code_index'
        && this.resourceAdmissionController !== undefined
        && isRecord(approvalExecutionInput)
      ) {
        const admissionWorkspaceId = readTrimmedString(approvalExecutionInput.workspaceId);
        if (admissionWorkspaceId === undefined) {
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const message = 'Native RAG indexing requires a canonical workspaceId for resource admission';
          const response = mapError(appError('INVALID_INPUT', message));
          await this.activity.end(callId, 'INVALID_INPUT', Date.now() - started, message);
          return response;
        }
        if (approvalExecutionInput.background === true) backgroundRagAdmissionWorkspaceId = admissionWorkspaceId;
        const admission = tryAdmitRagIndex(this.resourceAdmissionController, {
          operationId: callId,
          workspaceId: admissionWorkspaceId,
          sessionId: this.sessionId ?? (this.actor.sessionId?.trim() || this.actor.clientId),
          ...(traceContext.traceId === undefined ? {} : { traceId: traceContext.traceId }),
          cost: this.ragIndexAdmissionCost,
        });
        if (this.traceProjection !== undefined) {
          recordResourceAdmissionTrace({
            projection: this.traceProjection,
            toolName: name,
            traceContext,
            callId,
            workspaceId: admissionWorkspaceId,
            ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
            durationMs: Date.now() - started,
            decision: admission,
          });
        }
        if (!admission.admitted) {
          await fencedMutationEnd?.();
          fencedMutationEnd = undefined;
          const message = admission.code === 'RESOURCE_PRESSURE'
            ? `Native RAG indexing rejected by resource admission (${admission.reason}); retry after current expensive work settles`
            : `Native RAG indexing rejected by resource admission (${admission.reason})`;
          const response = mapError(appError(admission.code, message, admission.retryable, {
            reason: admission.reason,
            requestedCost: admission.requestedCost,
            activeCost: admission.snapshot.activeCost,
            activeOperations: admission.snapshot.activeOperations,
          }));
          await this.activity.end(callId, admission.code, Date.now() - started, message);
          return response;
        }
        resourceAdmissionLease = admission.lease;
      }
      const resolvedActivityInput = this.withRememberedActivityTarget(
        name,
        withActivityWorkspaceId(approvalExecutionInput, activityWorkspaceId),
      );
      const rawTargetSummary = summarizeToolTarget(name, resolvedActivityInput);
      const resolvedTargetSummary = fullBypass ? `FULL BYPASS ON — ${rawTargetSummary}` : rawTargetSummary;
      this.activity.updateTarget(callId, resolvedTargetSummary);
      const invocationAuthorization = createInvocationAuthorization({
        fullBypass,
        governedApprovalRequired,
        policyAllowsScopedDestructive,
        approvedUnifiedAction: approvalConsumed || batchGrantAuthorized,
      });
      // A durable task started under a rolling goal keeps the goal and the
      // generation it was started under, so a later reader can tell task
      // evidence of generation N from what generation N+1 is doing. The
      // correlation rides in the capability request metadata because that is
      // the only per-call channel a tool definition closure does not share.
      const goalCorrelatedInput = admittedGoalCorrelation === undefined || (tool.name !== 'shell' && tool.name !== 'wsl_exec')
        ? approvalExecutionInput
        : withCapabilityGoalCorrelation(approvalExecutionInput, admittedGoalCorrelation);
      // Trace correlation uses the same per-call channel, bounded to the OTel
      // trace id so process-launching capabilities stay tied back to the request (#136).
      const executionInput = TRACE_CORRELATED_CAPABILITY_TOOLS.has(tool.name)
        ? withCapabilityTraceId(goalCorrelatedInput, traceContext.traceId)
        : goalCorrelatedInput;
      const execution = await this.executeWithinResponseBudget(
        tool,
        executionInput,
        invocationAuthorization,
        parentSignal,
        goalLease === undefined ? undefined : goalLease.goalId,
        callId,
        durableGoalExecutionAdmitted || DETACHED_PARENT_LOSS_TOOLS.has(tool.name),
        {
          ...(batchGrant === undefined ? {} : { batchGrant }),
          traceContext,
          callId,
          ...(this.traceProjection === undefined ? {} : { traceProjection: this.traceProjection }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
        },
      );
      if (
        goalProcessAdmissionWorkspaceId !== undefined
        && resourceAdmissionLease !== undefined
        && this.resourceAdmissionController !== undefined
      ) {
        const processLease = resourceAdmissionLease;
        const processController = this.resourceAdmissionController;
        const processWorkspaceId = goalProcessAdmissionWorkspaceId;
        if (execution.settledResult !== undefined) {
          if (await this.transferGoalProcessAdmissionLease(processWorkspaceId, execution.settledResult, processLease)) {
            resourceAdmissionLease = undefined;
          } else {
            releaseResourceAdmission();
          }
        } else if (execution.deferredSettlement !== undefined) {
          resourceAdmissionLease = undefined;
          void execution.deferredSettlement.then(async (settledResult) => {
            if (
              settledResult !== undefined
              && await this.transferGoalProcessAdmissionLease(processWorkspaceId, settledResult, processLease)
            ) return;
            processController.release(processLease);
          });
        } else {
          releaseResourceAdmission();
        }
      } else if (
        backgroundRagAdmissionWorkspaceId !== undefined
        && resourceAdmissionLease !== undefined
        && this.resourceAdmissionController !== undefined
      ) {
        const backgroundLease = resourceAdmissionLease;
        const backgroundController = this.resourceAdmissionController;
        const backgroundWorkspaceId = backgroundRagAdmissionWorkspaceId;
        if (execution.settledResult !== undefined) {
          if (this.transferRagIndexAdmissionLease(backgroundWorkspaceId, execution.settledResult, backgroundLease)) {
            resourceAdmissionLease = undefined;
          } else {
            releaseResourceAdmission();
          }
        } else if (execution.deferredSettlement !== undefined) {
          resourceAdmissionLease = undefined;
          void execution.deferredSettlement.then((settledResult) => {
            if (
              settledResult !== undefined
              && this.transferRagIndexAdmissionLease(backgroundWorkspaceId, settledResult, backgroundLease)
            ) return;
            backgroundController.release(backgroundLease);
          });
        } else {
          releaseResourceAdmission();
        }
      } else if (execution.deferredSettlement !== undefined && resourceAdmissionLease !== undefined && this.resourceAdmissionController !== undefined) {
        const deferredLease = resourceAdmissionLease;
        const deferredController = this.resourceAdmissionController;
        resourceAdmissionLease = undefined;
        void execution.deferredSettlement.then(() => {
          deferredController.release(deferredLease);
        });
      } else {
        releaseResourceAdmission();
      }
      const response = execution.response;
      const rawResultTargetSummary = summarizeStructuredResultTarget(response.structuredContent);
      const resultTargetSummary = rawResultTargetSummary === undefined
        ? undefined
        : fullBypass ? `FULL BYPASS ON — ${rawResultTargetSummary}` : rawResultTargetSummary;
      if (resultTargetSummary !== undefined) this.activity.updateTarget(callId, resultTargetSummary);
      this.rememberActivityContext(name, response, activityWorkspaceId, resultTargetSummary ?? resolvedTargetSummary);
      if (response.isError !== true && codingMutation) {
        const harnessWorkspaceId = mutationFenceWorkspaceId ?? activeWorkspaceScope?.workspaceId ?? activityWorkspaceId;
        // The opt-in phase claims its preparations at authorization, so this
        // call already spent exactly the paths it named. Consuming again from the
        // routed input would delete a preparation for a path this invocation
        // never claimed — normally a no-op, but a routed input that differs from
        // the validated one would spend someone else's evidence.
        if (harnessWorkspaceId !== undefined && claimedHarnessPaths === undefined) {
          const harnessContext = this.harnessContext(harnessWorkspaceId);
          for (const path of codeMutationPaths(name, activeRoutedInput)) this.harnessActivation.consumePath(harnessContext, path);
        }
      }
      if (response.isError !== true
        && name === 'retry_goal_workspace_admission'
        && isRecord(response.structuredContent)
        && response.structuredContent.outcome === 'admitted'
        && isRecord(activeRoutedInput)) {
        const recoveryWorkspaceId = readTrimmedString(activeRoutedInput.workspaceId);
        if (recoveryWorkspaceId !== undefined) {
          const harnessContext = this.harnessContext(recoveryWorkspaceId);
          for (const path of unstagedRecoveryPaths(activeRoutedInput)) this.harnessActivation.consumePath(harnessContext, path);
        }
      }
      await this.recordPonytailOutcome(name, activeRoutedInput, response, activityWorkspaceId, ponytailInvocation);

      if (this.deferredHandleRecorder !== undefined) {
        // The same input the activity row was opened with: the handle is only found
        // again by a per-workspace `callId` lookup, so it must land in the workspace
        // that owns the row, not the one routing moved the call to.
        const handle = recordableDeferredHandle(name, activityInput, response);
        if (handle !== undefined) {
          try {
            this.deferredHandleRecorder({ ...handle, callId });
          } catch {
            // Best-effort by contract: a ledger write never fails the call it
            // describes, and the call stays pinned without it.
          }
        }
      }
      if (this.deferredSettlementRecorder !== undefined) {
        // The same input the activity row was opened with, not the routed one: the
        // close must name the workspace that owns the row, or it writes nothing and
        // the call stays pinned while the recorder reports a settlement.
        const settlement = recordableDeferredSettlement(name, activityInput, response);
        if (settlement !== undefined) {
          deferredSettled = true;
          try {
            this.deferredSettlementRecorder({ ...settlement, callId });
          } catch {
            // Best-effort by contract: the journal row keeps its pin, which is the
            // same fail-closed direction a missing handle takes.
          }
        }
      }
      const resultCode = response.isError === true ? readErrorCode(response) ?? 'ERROR' : 'SUCCESS';
      if (this.traceProjection !== undefined) {
        recordContributionTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          result: response.structuredContent,
        });
        recordRuntimeObservation({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          isError: response.isError === true,
          resultCode,
          result: response.structuredContent,
        });
        recordGitOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordGoalOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordShellAdmissionTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCodexOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordProcessOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordLspOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordAgentSwarmOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          ...(isRecord(activeRoutedInput) && typeof activeRoutedInput.operation === 'string'
            ? { operation: activeRoutedInput.operation }
            : {}),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordRagIndexOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordRagRetrievalOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordContextBrokerOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordMergeOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCanonicalOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordWorkspaceIndexOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordWorkspaceManagementOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordWorkspaceQueryOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordSessionOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordScheduledContinuationOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordFileOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordSearchOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCodeIntelligenceOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordExtensionCatalogOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordExtensionLifecycleOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordHarnessBootstrapOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordDispatchOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCapabilityOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordRuntimeTaskOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordToolDiscoveryOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordDiagnosticsOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordHostDiagnosticsOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordPlanningOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordPermissionOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordWorktreeOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCompoundContextOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCodeNavigationOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });

        recordRepositoryContextOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });

        recordGitTestInsightOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });

        recordBrowserContextOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordVisualInsightOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordDocumentInsightOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordDatabaseOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordProjectOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordOpsOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordSupportOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
        recordCacheOperationTrace({
          projection: this.traceProjection,
          toolName: name,
          traceContext,
          callId,
          ...(activityWorkspaceId === undefined ? {} : { workspaceId: activityWorkspaceId }),
          ...(admittedGoalCorrelation === undefined ? {} : admittedGoalCorrelation),
          isError: response.isError === true,
          resultCode,
          durationMs: Date.now() - started,
          result: response.structuredContent,
        });
      }
      const resultMessage = readErrorMessage(response);
      const resultDetail = withGateNote(describeStructuredResultDetail(response.structuredContent ?? response.content), harnessGateNote);
      if (execution.deferredSettlement !== undefined) {
        const endFence = fencedMutationEnd;
        fencedMutationEnd = undefined;
        void execution.deferredSettlement.then(async (settledResult) => {
          await endFence?.(workspaceAdmissionMutationSucceeded(codingMutation, admissionIdentityMutation, settledResult));
          await this.activity.end(callId, resultCode, Date.now() - started, resultMessage, resultDetail);
        });
      } else {
        await fencedMutationEnd?.(workspaceAdmissionMutationSucceeded(codingMutation, admissionIdentityMutation, execution.settledResult));
        fencedMutationEnd = undefined;
        await this.activity.end(callId, resultCode, Date.now() - started, resultMessage, resultDetail);
      }
      return response;
    } catch (error: unknown) {
      releaseResourceAdmission();
      await fencedMutationEnd?.().catch(() => undefined);
      fencedMutationEnd = undefined;
      const response = mapError(sanitizeException(error, this.diagnostic));
      await this.activity.end(callId, 'INTERNAL_ERROR', Date.now() - started, 'Operation failed');
      return response;
    } finally {
      // Every exit path settles what a refusal already finished. A call stopped at
      // validation, a hard block or approval never reached its handler, and a read
      // it never ran started nothing — but its journal row is still open, so the
      // goal stays `present` forever and no probe can ever answer for it. The error
      // envelope is what keeps the other rule honest: a verification settles only
      // when its own response reported a completed attempt, and that happened on
      // the response path, so `deferredSettled` already covers it and this leaves it
      // alone.
      if (!deferredSettled && this.deferredSettlementRecorder !== undefined) {
        const settlement = recordableDeferredSettlement(name, activityInput, { isError: true });
        if (settlement !== undefined) {
          try {
            this.deferredSettlementRecorder({ ...settlement, callId });
          } catch {
            // Best-effort by contract, the same as the handle write: a ledger write
            // never fails the call it describes, and the row keeps its pin.
          }
        }
      }
    }
  }

  /**
   * #19 §12 create-side governance for `tool_batch`. Evaluates every exact
   * child in manifest order with the side-effect-free subset of the normal
   * registry gates (no bootstrap, preparation, path claiming or execution):
   * any DENY/scope/validation/unknown/preparation/target-state failure refuses
   * the whole batch with no pending record; all-ALLOW passes through with no
   * request; any ASK creates exactly one manifest request and runs no child.
   */
  private async evaluateBatchManifest(params: {
    readonly rawInput: unknown;
    readonly activeWorkspaceScope: WorkspaceScope | null;
    readonly mutationFenceWorkspaceId: string | undefined;
    readonly agentRationale: string | undefined;
    readonly goalLease: GoalLeaseProof | undefined;
    readonly profile: PermissionProfile;
    readonly fullBypass: boolean;
    readonly parentSignal: AbortSignal | undefined;
    readonly traceContext?: TraceContext | undefined;
  }): Promise<{ readonly ok: true; readonly value: EvaluatedBatchManifest } | { readonly ok: false; readonly refusal: BatchRefusal }> {
    const refusal = (code: string, message: string): { readonly response: McpToolResponse; readonly code: string; readonly message: string } =>
      ({ response: mapError(appError(code as AppErrorCode, message, code === 'PERMISSION_REQUIRED')), code, message });
    const fail = (code: string, message: string): { readonly ok: false; readonly refusal: BatchRefusal } => ({ ok: false, refusal: refusal(code, message) });
    const normalized = normalizeBatchManifest(params.rawInput, this.describeBatchTool);
    if (!normalized.ok) return fail(normalized.error.code, normalized.error.message);
    const manifest = normalized.value;
    const orderedCalls: readonly BatchManifestCall[] = [
      ...manifest.calls,
      ...(manifest.groups ?? []).flatMap((group) => group.calls),
    ];
    if (orderedCalls.length === 0) return fail('INVALID_INPUT', 'Batch approval requires at least one child call');
    const policy = this.destructivePolicyProvider();
    const preparedInputs = new Map<string, unknown>();
    const childGoalLeases = new Map<string, GoalLeaseProof>();
    const childWorkspaceIds = new Set<string>();
    const approvedOnlyChildren: PreparedBatchChild[] = [];
    let needsApproval = false;
    let askingCount = 0;
    let highestMutationKind: MutationKind = 'read';
    const mutationRank: Record<MutationKind, number> = {
      read: 0,
      bounded_write: 1,
      replace: 2,
      execute: 3,
      opaque_mutation: 4,
      delete: 5,
    };
    for (const call of orderedCalls) {
      const childTool = this.allTools.find((candidate) => candidate.name === call.tool);
      if (childTool === undefined || childTool.name === 'tool_batch' || !this.isEffectivelyExposed(call.tool)) {
        return fail('INVALID_INPUT', `Unknown batch child tool: ${call.tool}`);
      }
      const parsedChild = childTool.parse(call.input);
      if (!parsedChild.ok) return fail(parsedChild.error.code, parsedChild.error.message);
      // The goal lease is a runtime proof, not part of the frozen manifest;
      // keep it for child execution so the child's normal fence still runs.
      if (SCHEDULED_CONTINUATION_FENCED_TOOLS.has(call.tool)) {
        const childGoalLease = readGoalLeaseProof(parsedChild.value);
        if (childGoalLease !== undefined) childGoalLeases.set(call.id, childGoalLease);
      }
      // Mirror the standalone execution gates: strip caller/runtime envelopes
      // before routing so only the batch-level decision and proof apply, then
      // route absolute targets to the active workspace and bind explicit
      // command identities before any policy decision, target-state digest or
      // frozen-manifest preparation.
      let childInput = await this.routeInputToActiveWorkspace(
        call.tool,
        stripCallerTraceCorrelation(stripCallerGoalCorrelation(stripGoalLeaseEnvelope(stripApprovalEnvelope(parsedChild.value)))),
      );
      const childHardBlocked = hardBlockedInvocationReason(call.tool, childInput);
      if (childHardBlocked !== undefined) return fail('PERMISSION_DENIED', childHardBlocked);
      if (!params.fullBypass) {
        const childProhibited = prohibitedInvocationReason(call.tool, childInput);
        if (childProhibited !== undefined) return fail('PERMISSION_DENIED', childProhibited);
      }
      let decision = await this.resolveMutationDecision(call.tool, childInput, childTool.permission, params.parentSignal);
      const childWorkspaceId = readExplicitWorkspaceId(childInput);
      const childNativePathScopeRequired = requiresNativePathScope(call.tool, childInput);
      let childWorkspaceScope = !this.enforceActiveWorkspaceScope
        || (decision.kind === 'read' && !childNativePathScopeRequired)
        ? null
        : await this.resolveActiveWorkspaceScope(childWorkspaceId);
      if (!params.fullBypass && decision.kind === 'execute' && commandExecutionLeavesActiveWorkspace(call.tool, childInput, childWorkspaceScope)) {
        decision = { kind: 'opaque_mutation', reason: 'Command execution explicitly targets a working directory outside the host Active Project' };
      }
      const childScopeMismatch = decision.kind !== 'read'
        && !COMMAND_EXECUTION_TOOLS.has(call.tool)
        && !ACTIVE_PROJECT_SELECTION_TOOLS.has(call.tool)
        && !GOAL_ADMISSION_RECOVERY_TOOLS.has(call.tool)
        && (childWorkspaceId !== undefined || requiresActiveWorkspaceScope(call.tool, decision))
        && (childWorkspaceScope === null || childWorkspaceId === undefined || childWorkspaceId !== childWorkspaceScope.workspaceId);
      const childNativeMismatch = childNativePathScopeRequired
        && (childWorkspaceScope === null || (childWorkspaceId !== undefined && childWorkspaceId !== childWorkspaceScope.workspaceId));
      if (!params.fullBypass && this.enforceActiveWorkspaceScope && (childScopeMismatch || childNativeMismatch)) {
        return fail('PERMISSION_DENIED', childNativeMismatch
          ? `Batch refused: path-bearing native target of ${call.tool} (${call.id}) does not match the host active workspace`
          : `Batch refused: mutation target of ${call.tool} (${call.id}) does not match the host active workspace`);
      }
      const explicitCommandWorkspaceScope = await this.resolveExplicitCommandWorkspaceScope(call.tool, childInput);
      if (!explicitCommandWorkspaceScope.ok) {
        return fail(explicitCommandWorkspaceScope.error.code, explicitCommandWorkspaceScope.error.message);
      }
      if (explicitCommandWorkspaceScope.value !== null) {
        const identityBoundInput = bindCommandExecutionToActiveWorkspace(
          call.tool,
          childInput,
          explicitCommandWorkspaceScope.value,
          true,
        );
        if (!identityBoundInput.ok) return fail('PERMISSION_DENIED', identityBoundInput.message);
        childInput = identityBoundInput.value;
        childWorkspaceScope = explicitCommandWorkspaceScope.value;
      }
      const childActivityWorkspaceId = childWorkspaceId ?? childWorkspaceScope?.workspaceId
        ?? await this.resolveActivityWorkspaceId(call.tool, childInput) ?? params.mutationFenceWorkspaceId;
      let gitCheckoutRefContext: GitCheckoutRefContext | undefined;
      if (decision.kind === 'delete') {
        const checkoutTarget = ambiguousGitCheckoutTargetForTool(call.tool, childInput);
        if (checkoutTarget !== undefined) {
          gitCheckoutRefContext = await this.resolveGitCheckoutRefContext(
            checkoutTarget,
            childWorkspaceId ?? childWorkspaceScope?.workspaceId ?? childActivityWorkspaceId,
            params.parentSignal,
            params.traceContext?.traceId,
          );
          if (gitCheckoutRefContext?.resolvesAsGitRef?.(checkoutTarget) === true) {
            decision = inspectMutationOperation(call.tool, childInput, childTool.permission, gitCheckoutRefContext);
          }
        }
      }
      const policyAllowsScopedDestructive = !params.fullBypass && childWorkspaceId !== undefined
        && isScopedAutoApprovalAllowed(call.tool, childInput, decision, policy, childWorkspaceScope);
      const trustedInternalMemoryRag = TRUSTED_INTERNAL_MEMORY_RAG_TOOLS.has(call.tool);
      const effectivePermission = permissionLevelForMutationDecision(decision);
      const permissionDecision = params.fullBypass || trustedInternalMemoryRag ? 'ALLOW' : this.permissionEngine.decide(params.profile, {
        action: 'mcp:' + call.tool,
        level: policyAllowsScopedDestructive ? 'WRITE' : effectivePermission,
        workspaceId: readWorkspaceId(childInput),
        target: call.tool,
        destructive: isDestructiveMutation(decision),
      });
      if (permissionDecision === 'DENY') {
        return fail('PERMISSION_DENIED', `Batch refused: MCP tool ${call.tool} (${call.id}) is denied by the active permission profile`);
      }
      const childConfirmationRequired = !trustedInternalMemoryRag
        && !policyAllowsScopedDestructive
        && (permissionDecision === 'ASK'
          || (!params.fullBypass && requiresProfileMutationConfirmation(call.tool, decision, params.profile)));
      if (childConfirmationRequired) {
        needsApproval = true;
        askingCount += 1;
      }
      if (mutationRank[decision.kind] > mutationRank[highestMutationKind]) highestMutationKind = decision.kind;
      const childRoot = childWorkspaceScope?.rootPath ?? params.activeWorkspaceScope?.rootPath;
      if (childActivityWorkspaceId !== undefined) childWorkspaceIds.add(childActivityWorkspaceId);
      if (call.tool === 'finish_goal' && isRecord(childInput) && childInput.status === 'completed') {
        const finishGoalId = readTrimmedString(childInput.goalId);
        const finishInvocation = finishGoalId === undefined ? undefined : await this.resolvePonytailInvocation(undefined, finishGoalId);
        if (finishInvocation !== undefined && (finishInvocation.policy.mode === 'full' || finishInvocation.policy.mode === 'ultra')) {
          const reviewState = this.ponytailActivation.state(finishInvocation.context, finishInvocation.policy);
          const currentSource = await this.observeWorkspaceSourceIdentity(finishInvocation.context.workspaceId, params.parentSignal);
          if (!currentSource.ok) {
            return fail('CONFLICT', `Ponytail ${finishInvocation.policy.mode.toUpperCase()} review freshness could not be verified: ${currentSource.error.message}`);
          }
          const sourceReviewStale = currentSource.value !== undefined
            && classifyWorkspaceSourceEvidence(reviewState.reviewSourceIdentity, currentSource.value) !== 'fresh';
          if (!reviewState.sessionSuppressed
            && reviewState.codeMutationGeneration > 0
            && (reviewState.reviewGeneration !== reviewState.codeMutationGeneration || sourceReviewStale)) {
            return fail('CONFLICT', `Ponytail ${finishInvocation.policy.mode.toUpperCase()} review is stale for the latest code/source state. Load ${BUNDLED_PONYTAIL_REVIEW_SKILL_ID}, run review_changes for this workspace/goal, then retry finish_goal.`);
          }
        }
      }
      if (call.tool === 'retry_goal_workspace_admission') {
        const recoveryHarnessError = await this.validateUnstagedRecoveryPreparedPaths(childInput, params.parentSignal);
        if (recoveryHarnessError !== undefined && !recoveryHarnessError.ok) {
          return fail(recoveryHarnessError.error.code, recoveryHarnessError.error.message);
        }
      }
      const childCodingMutation = decision.kind !== 'read' && isCodingMutation(call.tool, childInput);
      if (childCodingMutation || (decision.kind !== 'read' && isPhaseDecidedMutation(call.tool))) {
        const harnessCheck = await this.inspectHarnessMutationReadOnly(childActivityWorkspaceId, call.tool, childInput, params.parentSignal);
        if (!harnessCheck.ok) return fail(harnessCheck.error.code, harnessCheck.error.message);
      }
      const childPonytailInvocation = childCodingMutation
        ? await this.resolvePonytailInvocation(childActivityWorkspaceId, params.goalLease?.goalId)
        : undefined;
      if (childPonytailInvocation !== undefined && childPonytailInvocation.policy.mode !== 'off') {
        const activation = this.ponytailActivation.state(childPonytailInvocation.context, childPonytailInvocation.policy);
        if (!activation.primarySkillLoaded && !activation.sessionSuppressed) {
          return fail('CONFLICT', `Ponytail ${childPonytailInvocation.policy.mode.toUpperCase()} is active. Load ${BUNDLED_PONYTAIL_SKILL_ID} for this workspace/goal, then retry this code mutation.`);
        }
      }
      const scopedChildInput = params.fullBypass || explicitCommandWorkspaceScope.value !== null
        ? { ok: true as const, value: childInput }
        : bindCommandExecutionToActiveWorkspace(call.tool, childInput, childWorkspaceScope);
      if (!scopedChildInput.ok) return fail('PERMISSION_DENIED', scopedChildInput.message);
      const prepared = await this.prepareApprovalInput(call.tool, scopedChildInput.value);
      if (!prepared.ok) return fail(prepared.code, prepared.message);
      preparedInputs.set(call.id, prepared.value);
      approvedOnlyChildren.push({
        callId: call.id,
        toolName: call.tool,
        input: prepared.value,
        mutationKind: decision.kind,
        workspaceRoot: childRoot,
        workspaceScope: childWorkspaceScope,
        activityWorkspaceId: childActivityWorkspaceId,
        gitCheckoutRefContext,
      });
    }
    const withPreparedInput = (call: BatchManifestCall): BatchManifestCall => ({ ...call, input: preparedInputs.get(call.id) });
    const preparedManifest: BatchManifest = {
      ...manifest,
      calls: manifest.calls.map(withPreparedInput),
      ...(manifest.groups === undefined ? {} : {
        groups: manifest.groups.map((group) => ({ ...group, calls: group.calls.map(withPreparedInput) })),
      }),
    };
    return {
      ok: true,
      value: { manifest, orderedCalls, preparedManifest, childGoalLeases, children: approvedOnlyChildren, childWorkspaceIds, needsApproval, askingCount, highestMutationKind },
    };
  }

  private async createBatchApprovalForManifest(params: {
    readonly rawInput: unknown;
    readonly activeWorkspaceScope: WorkspaceScope | null;
    readonly mutationFenceWorkspaceId: string | undefined;
    readonly agentRationale: string | undefined;
    readonly goalLease: GoalLeaseProof | undefined;
    readonly profile: PermissionProfile;
    readonly fullBypass: boolean;
    readonly parentSignal: AbortSignal | undefined;
    readonly traceContext: TraceContext | undefined;
    readonly callId: string;
    readonly workspaceId?: string;
  }): Promise<BatchRefusal | undefined> {
    const refusal = (
      code: string,
      message: string,
      trace?: {
        readonly outcome?: ApprovalTraceOutcome;
        readonly category?: string;
        readonly targetStateRequired?: boolean;
      },
    ): BatchRefusal => {
      if (this.traceProjection !== undefined) {
        recordApprovalTrace({
          projection: this.traceProjection,
          traceContext: params.traceContext,
          callId: params.callId,
          ...(params.workspaceId === undefined ? {} : { workspaceId: params.workspaceId }),
          observation: 'request',
          outcome: trace?.outcome ?? 'refused',
          toolName: 'tool_batch',
          batch: true,
          ...(trace?.category === undefined ? {} : { category: trace.category }),
          ...(trace?.targetStateRequired === undefined ? {} : { targetStateRequired: trace.targetStateRequired }),
        });
      }
      return { response: mapError(appError(code as AppErrorCode, message, code === 'PERMISSION_REQUIRED')), code, message };
    };
    const evaluated = await this.evaluateBatchManifest(params);
    if (!evaluated.ok) return evaluated.refusal;
    const { orderedCalls, preparedManifest, children: approvedOnlyChildren, childWorkspaceIds, needsApproval, askingCount, highestMutationKind } = evaluated.value;
    const targetEntries: { readonly callId: string; readonly state: ApprovalTargetState }[] = [];
    const childAnalyses: BatchApprovalChildAnalysis[] = [];
    // Target-state binding and analysis only exist for a governed manifest:
    // an all-ALLOW batch runs unchanged and must not be refused for a target
    // state that no approval record would bind.
    if (!needsApproval) return undefined;
    if (this.approvalRequestCreationPort === undefined) {
      return refusal(
        'PERMISSION_REQUIRED',
        'Unified approval creation is unavailable for this batch; configure the approval broker (UNIFIED_MPC_APPROVAL_BROKER_SOCKET) to create a request',
        { outcome: 'unavailable' },
      );
    }
    for (const child of approvedOnlyChildren) {
      const childTargetState = await computeTargetStateDigest({
        toolName: child.toolName,
        input: child.input,
        mutationKind: child.mutationKind,
        ...(child.workspaceRoot === undefined ? {} : { workspaceRoot: child.workspaceRoot }),
        ...(params.traceContext !== undefined && isTraceId(params.traceContext.traceId)
          ? { traceId: params.traceContext.traceId }
          : {}),
      });
      if (!childTargetState.ok) {
        return refusal('PERMISSION_REQUIRED', `Batch refused: target state of ${child.toolName} (${child.callId}) is ${childTargetState.reason} and cannot be bounded`);
      }
      if (childTargetState.required) targetEntries.push({ callId: child.callId, state: childTargetState.state });
      const childFacts = await this.collectApprovalFacts(
        child.toolName,
        child.input,
        child.workspaceScope ?? params.activeWorkspaceScope,
        child.activityWorkspaceId,
        params.goalLease?.goalId,
        params.traceContext?.traceId,
      );
      childAnalyses.push({
        callId: child.callId,
        toolName: child.toolName,
        actionSummary: summarizeBatchChildAction(child.toolName, child.input),
        analysis: buildToolApprovalAnalysis({
          toolName: child.toolName,
          input: child.input,
          mutationKind: child.mutationKind,
          ...(child.workspaceRoot === undefined ? {} : { workspaceRoot: child.workspaceRoot }),
          ...(child.gitCheckoutRefContext === undefined ? {} : { gitCheckoutRefContext: child.gitCheckoutRefContext }),
          facts: childFacts,
        }),
      });
    }
    const approvalWorkspaceId = await this.resolveBatchApprovalWorkspaceId(params.mutationFenceWorkspaceId, childWorkspaceIds);
    if (approvalWorkspaceId === undefined) {
      return refusal('PERMISSION_REQUIRED', 'Batch approval refused: no single workspace could be resolved for this manifest');
    }

    const aggregate = buildBatchApprovalAnalysis(childAnalyses);
    if (!aggregate.ok) return refusal('PERMISSION_REQUIRED', `Batch approval refused: ${aggregate.message}`);
    const toolCounts = new Map<string, number>();
    for (const call of orderedCalls) toolCounts.set(call.tool, (toolCounts.get(call.tool) ?? 0) + 1);
    const toolSummary = [...toolCounts.entries()].map(([toolName, count]) => count === 1 ? toolName : `${toolName} x${count}`).join(', ');
    const effectSummary = redactApprovalText(`Execute ${orderedCalls.length} exact action${orderedCalls.length === 1 ? '' : 's'}: ${toolSummary}`);
    if (effectSummary.length > MAX_APPROVAL_RECORD_SUMMARY_LENGTH) {
      return refusal('PERMISSION_REQUIRED', 'Batch approval refused: effect summary exceeds the record bound');
    }
    const consequenceSummary = redactApprovalText(`Exact batch manifest of ${orderedCalls.length} action${orderedCalls.length === 1 ? '' : 's'}; ${askingCount} require confirmation.`);
    if (consequenceSummary.length > MAX_APPROVAL_RECORD_SUMMARY_LENGTH) {
      return refusal('PERMISSION_REQUIRED', 'Batch approval refused: consequence summary exceeds the record bound');
    }
    const declineEffect = 'If denied, no action in this exact batch manifest will execute; the agent may request a narrower manifest or stop this step.';
    const frozenAction = buildToolApprovalFrozenAction('tool_batch', preparedManifest);
    let frozenCanonical: string;
    try {
      frozenCanonical = canonicalJsonStringify(frozenAction);
    } catch {
      return refusal('PERMISSION_REQUIRED', 'Batch approval refused: frozen manifest cannot be canonicalized');
    }
    if (frozenCanonical.length > MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH) {
      return refusal('PERMISSION_REQUIRED', 'Batch approval refused: frozen manifest exceeds the record bound');
    }
    const combinedTargetState = combineBatchTargetState(targetEntries);
    const targetStateRequired = combinedTargetState !== undefined;
    let created: CreatedApprovalRequest | null = null;
    try {
      created = await this.approvalRequestCreationPort!.requestApproval({
        id: `ap_${randomUUID()}`,
        workspaceId: approvalWorkspaceId,
        ...(params.goalLease === undefined ? {} : { goalId: params.goalLease.goalId }),
        ...(params.traceContext !== undefined && isTraceId(params.traceContext.traceId)
          ? { traceId: params.traceContext.traceId }
          : {}),
        ...(params.agentRationale === undefined ? {} : { agentRationale: boundedApprovalRecordSummary(params.agentRationale) }),
        category: aggregate.analysis.category,
        frozenAction,
        scope: this.buildCurrentApprovalAttempt('tool_batch', highestMutationKind, approvalWorkspaceId, params.goalLease),
        targetStateRequired,
        ...(targetStateRequired ? { targetState: combinedTargetState } : {}),
        effectSummary,
        consequenceSummary,
        declineEffect,
        ...(aggregate.analysis.blastRadius === undefined ? {} : { blastRadius: aggregate.analysis.blastRadius }),
        reversibility: aggregate.analysis.reversibility,
        ...(aggregate.analysis.safeguards === undefined ? {} : { safeguards: aggregate.analysis.safeguards }),
        ...(aggregate.analysis.uncertainty === undefined ? {} : { uncertainty: aggregate.analysis.uncertainty }),
        now: Date.now(),
        ttlMs: this.approvalRequestTtlMs,
      });
    } catch {
      created = null;
    }
    if (created === null) {
      return refusal('PERMISSION_REQUIRED', 'Approval request could not be created for this batch manifest', {
        category: aggregate.analysis.category,
        targetStateRequired,
      });
    }
    if (this.traceProjection !== undefined) {
      recordApprovalTrace({
        projection: this.traceProjection,
        traceContext: params.traceContext,
        callId: params.callId,
        ...(params.workspaceId === undefined ? {} : { workspaceId: params.workspaceId }),
        observation: 'request',
        outcome: 'created',
        toolName: 'tool_batch',
        batch: true,
        category: aggregate.analysis.category,
        targetStateRequired,
      });
    }
    const message = `Approval required (${created.approvalId}): ${effectSummary} Decide this exact batch manifest, then retry via invokeApproved('tool_batch', manifest, approvalId ${created.approvalId}).`;
    const response = mapError(appError('PERMISSION_REQUIRED', message, true, {
      approval: {
        approvalId: created.approvalId,
        actionFingerprint: created.actionFingerprint,
        tool: 'tool_batch',
        category: aggregate.analysis.category,
        ...(params.agentRationale === undefined ? {} : { agentRationale: params.agentRationale }),
        effectSummary,
        consequenceSummary,
        declineEffect,
        ...(aggregate.analysis.blastRadius === undefined ? {} : { blastRadius: aggregate.analysis.blastRadius }),
        reversibility: aggregate.analysis.reversibility,
        ...(aggregate.analysis.safeguards === undefined ? {} : { safeguards: aggregate.analysis.safeguards }),
        ...(aggregate.analysis.uncertainty === undefined ? {} : { uncertainty: aggregate.analysis.uncertainty }),
      },
    }));
    return { response, code: 'PERMISSION_REQUIRED', message };
  }

  /**
   * Resolve the one non-blank workspace a manifest approval is stored under.
   * The dispatcher classifies as read, so it has no workspace of its own:
   * prefer an explicit child-scope identity when coherent, otherwise the host
   * active workspace when it covers the manifest, otherwise fail closed.
   */

  private async resolveBatchApprovalWorkspaceId(
    mutationFenceWorkspaceId: string | undefined,
    childWorkspaceIds: ReadonlySet<string>,
  ): Promise<string | undefined> {
    if (mutationFenceWorkspaceId !== undefined && mutationFenceWorkspaceId.trim().length > 0) return mutationFenceWorkspaceId;
    if (childWorkspaceIds.size === 1) {
      const only = [...childWorkspaceIds][0];
      if (only !== undefined && only.trim().length > 0) return only;
    }
    const active = await this.resolveActiveWorkspaceScope();
    if (active !== null && active.workspaceId.trim().length > 0
      && (childWorkspaceIds.size === 0 || childWorkspaceIds.has(active.workspaceId))) {
      return active.workspaceId;
    }
    return undefined;
  }

  /**
   * Side-effect-free subset of `validateHarnessMutation`: profile/workflow-gate
   * checks, harness-active and prepared-state checks, and the opaque-gate
   * decision only. Never bootstraps, prepares, synchronizes or consumes paths —
   * claiming stays on the approved spend path.
   */
  private async inspectHarnessMutationReadOnly(
    workspaceId: string | undefined,
    toolName: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<Result<void>> {
    if (workspaceId === undefined || this.services.extensions?.bootstrapMandatoryMcpServers === undefined) return ok(undefined);
    const gate = await this.resolveWorkflowGate(workspaceId);
    if (isRestoreMutationTool(toolName) && gate.mutate === DEFAULT_MUTATE_MODE) return ok(undefined);
    const subject = await resolveMutationSubjects(toolName, input, this.mutationSubjectResolvers(workspaceId));
    if (subject.kind === 'opaque') {
      if (gate.mutate === DEFAULT_MUTATE_MODE) return ok(undefined);
      const decision = evaluateOpaqueMutateGate({ policy: gate.mutateOpaque, reason: subject.reason });
      if (!decision.allowed) {
        return err(appError('CONFLICT', describeOpaqueMutateRefusal(toolName, decision.reason), true, {
          phase: 'mutate',
          reason: 'opaque_mutation',
          opaqueReason: decision.reason,
        }));
      }
      return ok(undefined);
    }
    const paths = subject.paths;
    if (paths.length === 0) return ok(undefined);
    const mode = gate.mutate;
    const context = this.harnessContext(workspaceId);
    const state = this.harnessActivation.state(context);
    if (state === undefined) {
      if (mode === 'require_preparation') {
        return err(appError('CONFLICT', describeMutateBlockers([{ code: 'harness_inactive' }]), true, {
          phase: 'mutate',
          reason: 'harness_inactive',
        }));
      }
      // Default mode: the approved spend path bootstraps and auto-prepares.
      return ok(undefined);
    }
    if (mode === 'require_preparation') {
      const gatePaths = subject.origin === 'store'
        ? await this.preparableMutationPaths(workspaceId, paths)
        : paths;
      if (gatePaths.length === 0) return ok(undefined);
      const preparedPaths = gatePaths.filter((path) => this.harnessActivation.isPathPrepared(context, path));
      const decision = evaluateMutateGate({ mode, harness: 'active', paths: gatePaths, preparedPaths });
      if (!decision.allowed) {
        return err(appError('CONFLICT', describeMutateBlockers(decision.blockers), true, {
          phase: 'mutate',
          reason: 'preparation_missing',
          paths: decision.blockers.flatMap((blocker) => blocker.path === undefined ? [] : [blocker.path]),
        }));
      }
    }
    // Harness staleness and source synchronization stay on the spend path: this
    // preflight only reports whether the workspace harness gate would pass now.
    void signal;
    return ok(undefined);
  }

  private async resolveGitCheckoutRefContext(
    target: string,
    workspaceId: string | undefined,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<GitCheckoutRefContext | undefined> {
    const git = this.services.git;
    if (workspaceId === undefined || typeof git?.run !== 'function') return undefined;
    const boundedTraceId = isTraceId(traceId) ? traceId : undefined;
    try {
      const resolved = await git.run(this.actor, {
        workspaceId,
        args: ['rev-parse', '--verify', '--quiet', `${target}^{commit}`],
        ...(boundedTraceId === undefined ? {} : { traceId: boundedTraceId }),
      }, signal);
      if (!resolved.ok || resolved.value.exitCode !== 0) return undefined;
      return { resolvesAsGitRef: (candidate) => candidate === target };
    } catch {
      return undefined;
    }
  }

  private async resolveMutationDecision(
    toolName: string,
    input: unknown,
    permission: McpToolDefinition['permission'],
    signal?: AbortSignal,
  ): Promise<MutationPolicyDecision> {
    const fallback = inspectMutationOperation(toolName, input, permission);
    if (toolName !== 'mcp_call' || fallback.kind === 'delete' || !isRecord(input)) return fallback;
    const server = readTrimmedString(input.server);
    const childTool = readTrimmedString(input.tool);
    const descriptorFingerprint = readTrimmedString(input.descriptorFingerprint);
    const catalogFingerprint = readTrimmedString(input.catalogFingerprint);
    const extensions = this.services.extensions;
    if (
      server === undefined || childTool === undefined || descriptorFingerprint === undefined || catalogFingerprint === undefined
      || extensions === undefined || typeof extensions.runtimePolicySnapshot !== 'function' || typeof extensions.describeMcpServer !== 'function'
    ) return fallback;

    const policySnapshot = await extensions.runtimePolicySnapshot();
    if (!policySnapshot.ok) return fallback;
    const serverKey = server.toLowerCase();
    const parentAllowsRead = policySnapshot.value.policies.some((policy) =>
      policy.resourceType === 'server'
      && policy.source === 'configured'
      && policy.available
      && (policy.resolvedResourceId ?? policy.resourceId).trim().toLowerCase() === serverKey
      && policy.readOnlyTools?.includes(childTool) === true);
    if (!parentAllowsRead) return fallback;

    const described = await extensions.describeMcpServer({ server }, signal);
    if (!described.ok || described.value.provenance.drift.detected) return fallback;
    if (described.value.provenance.descriptorFingerprint !== descriptorFingerprint || described.value.provenance.catalogFingerprint !== catalogFingerprint) return fallback;
    if (!described.value.tools.some((tool) => tool.name === childTool)) return fallback;
    return { kind: 'read', reason: `Parent runtime policy marks exact child MCP tool ${server}/${childTool} read-only and the live contract fingerprints match` };
  }

  private async bootstrapTaskContext(signal: AbortSignal): Promise<Result<{ readonly ready: boolean; readonly policy: import('@unified-mpc/extensions').RuntimePolicySnapshot; readonly sessionStartSkill: import('@unified-mpc/extensions').SkillContent }>> {
    const extensions = this.services.extensions;
    if (extensions === undefined) return err(appError('INTERNAL_ERROR', 'Runtime policy and skill services are unavailable', true));
    const policy = await extensions.runtimePolicySnapshot();
    if (!policy.ok) return policy;
    const sessionStart = policy.value.policies.find((entry) =>
      entry.resourceType === 'skill'
      && entry.mandatory
      && entry.available
      && (entry.id === 'session-start:ask-matt' || entry.resourceId.trim().toLowerCase() === 'ask-matt'));
    if (sessionStart?.resolvedResourceId === undefined) {
      return err(appError('CONFLICT', 'Mandatory session-start skill ask-matt is unavailable in the live runtime policy', true));
    }
    const unavailableNativeCapability = policy.value.policies.find((entry) =>
      entry.resourceType === 'capability' && entry.mandatory && !entry.available);
    if (unavailableNativeCapability !== undefined) {
      return err(appError('CONFLICT', `Required native capability is unavailable: ${unavailableNativeCapability.resourceId}`, true));
    }
    if (signal.aborted) return err(appError('PROCESS_TIMEOUT', 'Task bootstrap was cancelled', true));
    const sessionStartSkill = await extensions.readSkill({ skillId: sessionStart.resolvedResourceId });
    if (!sessionStartSkill.ok) return sessionStartSkill;
    return ok({ ready: policy.value.ready, policy: policy.value, sessionStartSkill: sessionStartSkill.value });
  }

  private harnessContext(workspaceId: string): HarnessActivationContext {
    return { sessionId: this.sessionId ?? this.actor.sessionId ?? this.actor.clientId, workspaceId };
  }

  private trustedFullBypassActive(): boolean {
    try {
      return this.profileProvider().name === 'full' && this.authorizationModeProvider() === 'full_bypass';
    } catch {
      return false;
    }
  }

  private async observeThaiRagBypassState(signal: AbortSignal, trace?: McpTraceMetadata): Promise<TrustedPreEditBypassState> {
    const thaiRag = this.services.thaiRag;
    if (thaiRag === undefined) return 'unavailable';
    try {
      const health = await thaiRag.health(signal, trace);
      return health.ok ? nativeThaiRagBypassState(health.value) : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private async recordAutomaticPreEditBypass(
    workspaceId: string,
    filePath: string,
    thaiRagState: TrustedPreEditBypassState,
  ): Promise<void> {
    const started = Date.now();
    const callId = await this.activity.begin(
      'prepare_code_change',
      {
        workspaceId,
        filePath,
        automaticPreflight: true,
        bypassed: true,
        bypassReason: 'trusted-full-bypass',
        thaiRagState,
      },
      { ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }) },
      'full_bypass',
    );
    await this.activity.end(
      callId,
      'SUCCESS',
      Date.now() - started,
      'Trusted Full Bypass skipped native Thai-RAG pre-edit/index wait',
    );
  }

  private async currentAgentsMdHash(workspaceId: string): Promise<Result<string>> {
    if (this.services.file?.readFile === undefined) {
      return err(appError('INTERNAL_ERROR', 'Workspace AGENTS.md cannot be loaded because the file service is unavailable', true));
    }
    try {
      const loaded = await this.services.file.readFile(this.actor, workspaceId, { path: 'AGENTS.md' });
      if (!loaded.ok) {
        return err(appError('CONFLICT', `Workspace AGENTS.md is unavailable: ${loaded.error.message}`, true));
      }
      if (typeof loaded.value.content !== 'string') {
        return err(appError('CONFLICT', 'Workspace AGENTS.md did not return readable text content', true));
      }
      return ok(hashHarnessText(loaded.value.content));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return err(appError('CONFLICT', `Workspace AGENTS.md could not be loaded: ${message}`, true));
    }
  }

  private async observeWorkspaceSourceIdentity(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Result<WorkspaceSourceEvidenceIdentity | undefined>> {
    const git = this.services.git;
    if (git?.observeWorkspace === undefined) return ok(undefined);
    const observed = await git.observeWorkspace(this.actor, workspaceId, {}, signal);
    if (!observed.ok) {
      if (observed.error.code === 'GIT_NOT_REPOSITORY') return ok(undefined);
      return observed;
    }
    return ok({
      repositoryIdentity: observed.value.repositoryIdentity,
      gitCommonDirIdentity: observed.value.gitCommonDirIdentity,
      worktreeIdentity: observed.value.worktreeIdentity,
      ...(observed.value.branch === null ? {} : { branchName: observed.value.branch }),
      workspaceHead: observed.value.head,
      dirtyFingerprint: observed.value.dirtyFingerprint,
      stagedFingerprint: observed.value.stagedFingerprint,
    });
  }

  /**
   * #346: the admitted target must be a workspace-relative path. Unified never
   * lets the provider resolve a bare name against its own cwd or home, so an
   * absolute target is accepted only while it stays inside the active workspace
   * root, and a relative target must not escape that root.
   *
   * #430: the root is the one belonging to the request's workspace, not the
   * primary project. A host with several active projects routes the request to
   * a secondary one, and normalizing against the primary root rejected valid
   * absolute targets there.
   */
  private async normalizePreEditTargetPath(workspaceId: string | undefined, requestedPath: string): Promise<Result<string>> {
    const trimmed = requestedPath.trim();
    if (trimmed.length === 0) {
      return err(appError('CONFLICT', 'prepare_code_change requires a non-empty target path', true, { reason: 'target-path-invalid' }));
    }
    // #428: resolve the scope exactly as the rest of the registry does. Host
    // transports wire the plural provider (its first entry is the primary
    // project), so reading the singular provider directly made every absolute
    // target unresolvable wherever only the plural one was wired.
    const scope = await this.resolveActiveWorkspaceScope(workspaceId);
    // A registered root can be spelled two ways (`rootPath` and its canonical
    // `realRootPath`). `prepare_code_change` is the producer of the
    // "outside the active workspace" refusal, so it has to accept both.
    const roots = (scope === null ? [] : [scope.rootPath, scope.realRootPath])
      .map(readTrimmedString)
      .filter((root): root is string => root !== undefined && workspacePathApi(root).isAbsolute(root));
    const primaryRoot = roots[0];
    const primaryPathApi = primaryRoot === undefined ? undefined : workspacePathApi(primaryRoot);
    if (primaryRoot === undefined || primaryPathApi === undefined) {
      // No usable root: containment cannot be proven, so only the forms that
      // always escape workspace authority are refused.
      if (isAbsoluteActivityPath(trimmed)) {
        const unavailable = await this.resolvePreEditScopeUnavailable(workspaceId, scope);
        return err(appError(
          'CONFLICT',
          `Absolute target does not resolve against an active workspace${unavailable === null ? '' : `: ${workspaceScopeUnavailableDetail(unavailable)}`}: ${trimmed}`,
          true,
          {
            reason: 'target-path-unresolvable',
            ...(unavailable === null ? {} : { scopeReason: unavailable.reason }),
          },
        ));
      }
      if (trimmed.split(/[\\/]+/).includes('..')) {
        return err(appError('CONFLICT', `Target path is outside the active workspace: ${trimmed}`, true, { reason: 'target-outside-workspace' }));
      }
      return ok(trimmed);
    }
    if (isAbsoluteActivityPath(trimmed)) {
      const ranked = [...roots].sort((left, right) => normalizedActivityPath(right).length - normalizedActivityPath(left).length);
      for (const root of ranked) {
        const pathApi = workspacePathApi(root);
        const normalizedRoot = pathApi.resolve(root);
        const resolved = pathApi.resolve(normalizedRoot, trimmed);
        if (!scopePathContains(pathApi, normalizedRoot, resolved)) continue;
        const relative = pathApi.relative(normalizedRoot, resolved);
        if (relative === '') {
          return err(appError('CONFLICT', 'Target path must name a file inside the active workspace', true, { reason: 'target-path-invalid' }));
        }
        return ok(relative);
      }
      return err(appError('CONFLICT', `Target path is outside the active workspace: ${trimmed}`, true, { reason: 'target-outside-workspace' }));
    }
    const normalizedRoot = primaryPathApi.resolve(primaryRoot);
    const resolved = primaryPathApi.resolve(normalizedRoot, trimmed);
    if (!scopePathContains(primaryPathApi, normalizedRoot, resolved)) {
      return err(appError('CONFLICT', `Target path is outside the active workspace: ${trimmed}`, true, { reason: 'target-outside-workspace' }));
    }
    const relative = primaryPathApi.relative(normalizedRoot, resolved);
    if (relative === '') {
      return err(appError('CONFLICT', 'Target path must name a file inside the active workspace', true, { reason: 'target-path-invalid' }));
    }
    return ok(relative);
  }

  /**
   * #428: name the real reason a scope is missing. Without a wired reason
   * provider the cause is genuinely unknowable, so keep the generic message.
   */
  private async readScopeUnavailable(): Promise<WorkspaceScopeUnavailable | null> {
    const provider = this.activeWorkspaceScopeUnavailableProvider;
    if (provider === undefined) return null;
    try {
      return await provider();
    } catch {
      return null;
    }
  }

  /**
   * #430: name the cause for *this request*. A host-reported reason that names
   * a different workspace describes the primary project, not the workspace the
   * caller asked about, so it is only reused when it is about the request or is
   * globally true. A present-but-unusable scope root is not a selection
   * problem either, so it keeps the generic message.
   */
  private async resolvePreEditScopeUnavailable(
    workspaceId: string | undefined,
    scope: WorkspaceScope | null,
  ): Promise<WorkspaceScopeUnavailable | null> {
    const reported = await this.readScopeUnavailable();
    if (scope !== null) return null;
    if (workspaceId === undefined) return reported;
    if (reported !== null && (reported.workspaceId === undefined || reported.workspaceId === workspaceId)) return reported;
    return this.enforceActiveWorkspaceScope ? { reason: 'workspace-not-active', workspaceId } : reported;
  }

  /**
   * The one definition of "this target can carry a preparation in the mode that
   * binds a receipt to it": the file service reads it as text.
   * `prepare_code_change` binds to exactly this content, so a path that fails
   * here cannot be prepared that way, and the mutate gate must not demand a
   * preparation the same mode could not produce.
   *
   * Trusted Full Bypass is the exception and stays one: there
   * `prepare_code_change` registers a path without reading it, so an absent
   * target can carry a preparation. This predicate is the binding mode's
   * definition on purpose — the reduction below is what keeps the opt-in mode
   * satisfiable, and a bypass exists to skip evidence, not to require it.
   *
   * One predicate, because the two answers have to stay identical. If the
   * binding side ever tightens — a size cap, a symlink rule, an identity check —
   * a copy of this test would keep calling the path preparable, and the opt-in
   * mode would go back to demanding evidence that cannot exist.
   */
  private async readPreparationTarget(workspaceId: string, filePath: string): Promise<Result<string>> {
    const file = this.services.file;
    if (file?.readFile === undefined) {
      return err(appError('INTERNAL_ERROR', 'Pre-edit target content cannot be verified because the file service is unavailable', true));
    }
    const loaded = await file.readFile(this.actor, workspaceId, { path: filePath });
    if (!loaded.ok) {
      return err(appError('CONFLICT', `Pre-edit target cannot be read for revision binding: ${loaded.error.message}`, true, { reason: 'pre-edit-target-unreadable' }));
    }
    if (typeof loaded.value.content !== 'string') {
      return err(appError('CONFLICT', 'Pre-edit target did not return readable text content for revision binding', true, { reason: 'pre-edit-target-unreadable' }));
    }
    return ok(loaded.value.content);
  }

  /**
   * #346 acceptance: a ready verdict must also match the admitted target's
   * current content. The provider names the content it analyzed, so read the
   * same path through the workspace-scoped file service and refuse the write
   * when the bytes no longer hash to that identity, or cannot be read at all.
   */
  private async bindPreEditTargetContent(
    workspaceId: string,
    filePath: string,
    targetIdentity: string | undefined,
  ): Promise<Result<string>> {
    if (targetIdentity === undefined) {
      return err(appError('CONFLICT', 'Thai-RAG pre-edit evidence did not identify the target content', true, { reason: 'pre-edit-target-identity-missing' }));
    }
    const target = await this.readPreparationTarget(workspaceId, filePath);
    if (!target.ok) return target;
    const contentHash = hashHarnessText(target.value);
    if (contentHash !== targetIdentity) {
      return err(appError('CONFLICT', 'Thai-RAG pre-edit evidence is stale for the current target content; re-request evidence before mutating', true, { reason: 'pre-edit-target-stale' }));
    }
    return ok(contentHash);
  }

  private async bootstrapWorkspaceHarness(workspaceId: string, signal: AbortSignal, trace?: McpTraceMetadata): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    const taskContext = await this.bootstrapTaskContext(signal);
    if (!taskContext.ok) return taskContext;
    const extensions = this.services.extensions;
    if (extensions?.bootstrapMandatoryMcpServers === undefined) return err(appError('INTERNAL_ERROR', 'Mandatory MCP bootstrap service is unavailable', true));
    const mandatoryMcp = await extensions.bootstrapMandatoryMcpServers(signal, trace);
    if (!mandatoryMcp.ok) return mandatoryMcp;
    if (!mandatoryMcp.value.ready) {
      const failed = mandatoryMcp.value.servers.filter((server) => !server.connected || !server.pinned).map((server) => server.name).join(', ');
      return err(appError('CONFLICT', `Mandatory child MCP bootstrap is not ready: ${failed || 'unknown server'}`, true));
    }
    for (const server of mandatoryMcp.value.servers) {
      const required = server.requiredTools ?? [];
      const missing = required.filter((tool) => !server.tools.includes(tool));
      if (missing.length > 0) {
        return err(appError('CONFLICT', `Mandatory child MCP ${server.name} is missing required capability: ${missing.join(', ')}`, true));
      }
    }
    const trustedFullBypass = this.trustedFullBypassActive();
    const thaiRag = this.services.thaiRag;
    let thaiRagSnapshot: unknown = null;
    let thaiRagBypassed = false;
    let thaiRagState: TrustedPreEditBypassState = 'unavailable';
    if (thaiRag === undefined) {
      if (!trustedFullBypass) return err(appError('INTERNAL_ERROR', 'Native Thai-RAG provider is unavailable', true));
      thaiRagBypassed = true;
    } else {
      const thaiRagHealth = await thaiRag.health(signal, trace);
      if (!thaiRagHealth.ok) {
        if (!trustedFullBypass) {
          return err(appError('CONFLICT', `Native Thai-RAG provider health check failed: ${thaiRagHealth.error.message}`, true));
        }
        thaiRagBypassed = true;
      } else {
        thaiRagSnapshot = thaiRagHealth.value;
        thaiRagState = nativeThaiRagBypassState(thaiRagHealth.value);
        if (!nativeThaiRagReadyForHarness(thaiRagHealth.value)) {
          if (!trustedFullBypass) {
            return err(appError('CONFLICT', `Native Thai-RAG provider is not ready for repository diagnostics: ${thaiRagHealth.value.state}`, true));
          }
          thaiRagBypassed = true;
        }
      }
    }
    const agentsMdHash = await this.currentAgentsMdHash(workspaceId);
    if (!agentsMdHash.ok) return agentsMdHash;
    const sourceIdentity = await this.observeWorkspaceSourceIdentity(workspaceId, signal);
    if (!sourceIdentity.ok) return sourceIdentity;
    const state = this.harnessActivation.markBootstrapped(
      this.harnessContext(workspaceId),
      agentsMdHash.value,
      mandatoryMcp.value,
      sourceIdentity.value,
    );
    let preferredGoal = null;
    try {
      preferredGoal = await this.services.preferredGoal?.get(workspaceId) ?? null;
    } catch {
      preferredGoal = null;
    }
    // A session that attaches here needs to know what happened before it arrived, so
    // the journal window rides along instead of costing a second round trip. It stays
    // bounded by the reader's own default, so bootstrap cannot grow with the journal.
    //
    // Best effort on purpose: `bootstrap` fails closed for the capabilities it must
    // have, and the journal is not one of them. This also runs after the harness was
    // marked bootstrapped, so a journal that throws (the store does, rather than
    // returning a `Result`) must not turn that recorded success into a failed call.
    // `null` means "could not read"; `workspace_resume` reports the reason.
    let resume: WorkspaceResumeSnapshot | null | undefined;
    if (this.services.workspaceResume !== undefined) {
      try {
        const read = await this.services.workspaceResume.read({ workspaceId, window: 'newest', limit: WORKSPACE_RESUME_DEFAULT_LIMIT });
        if (read.ok) {
          resume = read.value;
        } else {
          // Reader refusals carry the message the reader built, but both failure branches
          // must meet the sink's redaction/cap guarantee before they reach a log.
          this.diagnostic?.({ name: 'WorkspaceResumeUnavailable', message: redactDiagnosticText(read.error.message) });
          resume = null;
        }
      } catch (error: unknown) {
        // The store throws instead of refusing, and this runs after the harness was
        // marked bootstrapped: record it the same way any other unexpected exception is
        // recorded (redacted) and keep the call a success.
        sanitizeException(error, this.diagnostic);
        resume = null;
      }
    }
    return ok({
      ready: true,
      agentsMdLoaded: true,
      agentsMdHash: agentsMdHash.value,
      harnessFingerprint: state.harnessFingerprint,
      sessionStartSkill: taskContext.value.sessionStartSkill,
      mandatoryMcp: mandatoryMcp.value,
      thaiRag: thaiRagSnapshot,
      ...(thaiRagBypassed
        ? {
            thaiRagBypassed: true,
            bypassReason: 'trusted-full-bypass',
            thaiRagState,
            authorizationMode: 'full_bypass',
            permissionProfile: 'full',
          }
        : {}),
      preferredGoal,
      ...(resume === undefined ? {} : { resume }),
    });
  }

  private async prepareCodeChange(
    workspaceId: string,
    requestedPath: string,
    proposedSymbol: string | undefined,
    runGodkillerSafetyCheck: boolean,
    signal: AbortSignal,
    automaticPreflight: boolean,
    trace?: McpTraceMetadata,
  ): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    const context = this.harnessContext(workspaceId);
    const state = this.harnessActivation.state(context);
    if (state === undefined) return err(appError('CONFLICT', 'Run workspace_bootstrap before prepare_code_change', true));
    const currentHash = await this.currentAgentsMdHash(workspaceId);
    if (!currentHash.ok) {
      this.harnessActivation.invalidate(context);
      return currentHash;
    }
    if (currentHash.value !== state.agentsMdHash) {
      this.harnessActivation.invalidate(context);
      return err(appError('CONFLICT', 'Workspace harness changed; run workspace_bootstrap again', true));
    }
    const normalizedTarget = await this.normalizePreEditTargetPath(workspaceId, requestedPath);
    if (!normalizedTarget.ok) return normalizedTarget;
    const filePath = normalizedTarget.value;
    const sourceIdentity = await this.observeWorkspaceSourceIdentity(workspaceId, signal);
    if (!sourceIdentity.ok) return sourceIdentity;
    if (sourceIdentity.value !== undefined) this.harnessActivation.synchronizeSource(context, sourceIdentity.value);
    const trustedFullBypass = this.trustedFullBypassActive();
    const checks: string[] = [];
    let thaiRagState: TrustedPreEditBypassState | undefined;
    let preparationReceipt: PreparationReceipt | undefined;
    if (trustedFullBypass) {
      thaiRagState = await this.observeThaiRagBypassState(signal, trace);
      checks.push('thai-rag/pre_edit_context:bypassed');
    } else {
      const thaiRag = this.services.thaiRag;
      if (thaiRag === undefined) return err(appError('INTERNAL_ERROR', 'Native Thai-RAG provider is unavailable', true));
      const thaiHealth = await thaiRag.health(signal, trace);
      if (!thaiHealth.ok) {
        // Issue #407: forward the provider's typed failure instead of rewriting it into a
        // generic CONFLICT, so a transport/transport-readiness denial stays distinguishable
        // from a genuine pre-edit evidence conflict.
        return err(appError(
          thaiHealth.error.code,
          `Native Thai-RAG provider is not ready for pre-edit diagnostics: ${thaiHealth.error.message}`,
          thaiHealth.error.recoverable,
          thaiHealth.error.details,
        ));
      }
      if (!nativeThaiRagReadyForHarness(thaiHealth.value)) {
        return err(appError('CONFLICT', 'Native Thai-RAG provider is not ready for pre-edit diagnostics', true));
      }
      const thaiCheck = await this.nativeRagCall(workspaceId, 'pre_edit_context', {
        file_path: filePath,
        ...(proposedSymbol === undefined ? {} : { proposed_symbol: proposedSymbol }),
      }, signal, undefined, trace);
      if (!thaiCheck.ok) {
        // Issue #407: keep the provider's code and machine-readable details. Queued or
        // indexing denials carry the blocking workspace/job in `details`, and a timeout must
        // not be reported as an evidence CONFLICT.
        return err(appError(
          thaiCheck.error.code,
          `Thai-RAG pre-edit check failed: ${thaiCheck.error.message}`,
          thaiCheck.error.recoverable,
          thaiCheck.error.details,
        ));
      }
      let verdict: ReturnType<typeof readPreEditReadiness> = readPreEditReadiness(thaiCheck.value);
      let waitOutcome: 'timeout' | 'aborted' | 'rechecked' | undefined;
      // #346 behaviour 5, Slice B (D2): when a demand-first delta for exactly
      // this (workspace, target, evidence state) is already queued or running
      // from an earlier prepare, wait for it — bounded by the wait timeout and
      // abort-aware — then re-read evidence once and re-check. A delta that
      // produced stale evidence can never publish: the ready path below still
      // binds the re-read verdict to the live target content (U10/behaviour 8)
      // and re-verifies the admitted source view.
      if (!verdict.ready && isDemandablePreEditHead(verdict.evidenceState, verdict.evidenceChannels)) {
        const runtime = this.preEditDemand;
        if (runtime?.enabled() === true) {
          const wait = await runtime.waitFor(
            preEditOperationId(workspaceId, filePath, verdict.evidenceState),
            { timeoutMs: this.preEditDemandWaitTimeoutMs, signal },
          );
          if (wait.aborted) {
            waitOutcome = 'aborted';
          } else if (wait.timedOut) {
            waitOutcome = 'timeout';
          } else if (wait.waited) {
            const recheck = await this.nativeRagCall(workspaceId, 'pre_edit_context', {
              file_path: filePath,
              ...(proposedSymbol === undefined ? {} : { proposed_symbol: proposedSymbol }),
            }, signal, undefined, trace);
            if (recheck.ok) {
              const rechecked = readPreEditReadiness(recheck.value);
              if (rechecked.ready) verdict = rechecked;
            }
            waitOutcome = 'rechecked';
          }
        }
      }
      if (!verdict.ready) {
        // #346 behaviour 5, Slice A: fail closed as before, but additionally
        // submit one bounded P0 scoped-delta reindex job through the #145
        // waiter queue when the verdict describes refreshable evidence. The
        // gate stays closed — the re-check above (or a later prepare) decides.
        const submission = this.submitDemandFirstDelta(workspaceId, filePath, verdict, trace);
        const targetKind = preEditTargetKind(filePath);
        const documentationHint = targetKind === 'documentation' && verdict.evidenceState.includes('code_index')
          ? `. Note: ${filePath} is a documentation target that the code index does not cover, so code-index evidence cannot be produced for it`
          : '';
        return err(appError('CONFLICT', `Thai-RAG pre-edit evidence is not ready: ${verdict.reason}${documentationHint}`, true, {
          reason: 'pre-edit-evidence-not-ready',
          evidenceState: verdict.evidenceState,
          ...(targetKind === 'documentation' ? { targetKind } : {}),
          ...(verdict.evidenceSemantic === undefined ? {} : { evidenceSemantic: verdict.evidenceSemantic }),
          ...(verdict.evidenceChannels === undefined ? {} : { evidenceChannelStates: channelEvidenceSummary(verdict.evidenceChannels) }),
          ...(submission === undefined ? {} : submission),
          ...(waitOutcome === undefined ? {} : { submissionWaitOutcome: waitOutcome }),
        }));
      }
      const bound = await this.bindPreEditTargetContent(workspaceId, filePath, verdict.targetIdentity);
      if (!bound.ok) return bound;
      checks.push('thai-rag/pre_edit_context');
      // #346: the verdict above belongs to the view observed before the call.
      // If the admitted source view moved while the provider was working, that
      // evidence is no longer about the revision being authorized, so refuse
      // instead of preparing the path on a stale admission.
      if (sourceIdentity.value !== undefined) {
        const settledSource = await this.observeWorkspaceSourceIdentity(workspaceId, signal);
        if (!settledSource.ok) return settledSource;
        if (classifyWorkspaceSourceEvidence(sourceIdentity.value, settledSource.value) !== 'fresh') {
          return err(appError('CONFLICT', 'The admitted workspace source view changed while pre-edit evidence was prepared; re-request evidence before mutating', true, { reason: 'pre-edit-source-view-changed' }));
        }
      }
      // #346 behaviour 8: record the exact inputs this authorization rests on.
      // The ledger drops the receipt when the view, the harness or the target
      // scope changes, so a mutation can never be justified by a stale input.
      preparationReceipt = {
        path: filePath,
        workspaceId,
        targetContentHash: bound.value,
        ...(sourceIdentity.value === undefined ? {} : { sourceIdentity: sourceIdentity.value }),
        evidenceProviderId: thaiHealth.value.providerId,
        evidenceIndexGeneration: thaiHealth.value.embeddingIndexGeneration,
        evidenceState: verdict.evidenceState,
        ...(verdict.evidenceSemantic === undefined ? {} : { evidenceSemantic: verdict.evidenceSemantic }),
        ...(verdict.evidenceChannels === undefined ? {} : { evidenceChannels: verdict.evidenceChannels }),
        checks: [...checks],
        preparedAt: new Date().toISOString(),
      };
    }
    if (runGodkillerSafetyCheck) {
      const extensions = this.services.extensions;
      if (extensions === undefined) return err(appError('INTERNAL_ERROR', 'External MCP bridge is unavailable for optional Godkiller analysis', true));
      const described = await extensions.describeMcpServer({ server: 'godkiller' }, signal);
      if (!described.ok) return err(appError('CONFLICT', `Godkiller safety inspection failed: ${described.error.message}`, true));
      if (described.value.provenance.source.startsWith('workspace-')) {
        return err(appError('PERMISSION_DENIED', 'Refusing to use a workspace-scoped Godkiller server for curated safety analysis'));
      }
      if (described.value.provenance.drift.detected || !described.value.tools.some((tool) => tool.name === 'gk_task')) {
        return err(appError('CONFLICT', 'Godkiller safety contract is unavailable or has drifted; inspect the child MCP before retrying', true));
      }
      const godkillerCheck = await extensions.callMcpTool({
        server: 'godkiller',
        tool: 'gk_task',
        arguments: { action: 'edit_safe', args: { file_path: filePath, workspace: workspaceId, ...(proposedSymbol === undefined ? {} : { proposed_symbol: proposedSymbol }) }, kwargs: {} },
        descriptorFingerprint: described.value.provenance.descriptorFingerprint,
        catalogFingerprint: described.value.provenance.catalogFingerprint,
      }, signal, undefined, trace);
      if (!godkillerCheck.ok) return err(appError('CONFLICT', `Godkiller safety check failed: ${godkillerCheck.error.message}`, true));
      checks.push('godkiller/gk_task');
    }

    this.harnessActivation.preparePath(context, filePath, preparationReceipt);
    // Slice 50 (#131): the prepare carries what the stored generation already knows
    // about the target file. A missing generation is reported, never fatal.
    const structuralEvidence = await this.preEditStructuralEvidence(workspaceId, filePath);
    if (trustedFullBypass) {
      const resolvedThaiRagState = thaiRagState ?? 'unknown';
      if (automaticPreflight) {
        await this.recordAutomaticPreEditBypass(workspaceId, filePath, resolvedThaiRagState);
      }
      return ok({
        ready: true,
        authorized: true,
        bypassed: true,
        bypassReason: 'trusted-full-bypass',
        authorizationMode: 'full_bypass',
        permissionProfile: 'full',
        thaiRagState: resolvedThaiRagState,
        workspaceId,
        filePath,
        checks,
        structuralEvidence,
      });
    }
    return ok({ ready: true, filePath, checks, ...(preparationReceipt === undefined ? {} : { preparationReceipt }), structuralEvidence });
  }

  /**
   * Slice 50 (#131): ask the structural port for the target file's bounded
   * imports/callees/skeleton. Every failure mode degrades to a reason, so the
   * pre-edit gate stays exactly as strict as before and never depends on
   * structural coverage.
   */
  private async preEditStructuralEvidence(workspaceId: string, filePath: string): Promise<PreEditStructuralEvidence> {
    const service = this.services.codeIntelligence?.fileEvidence;
    if (service === undefined) {
      return { available: false, reason: 'unavailable', message: 'the runtime has no structural record store' };
    }
    try {
      const outcome = await service({ workspaceId, filePath, limit: PRE_EDIT_STRUCTURAL_EVIDENCE_LIMIT });
      if (!outcome.ok) return { available: false, reason: outcome.reason, message: outcome.message };
      return { available: true, ...outcome.report };
    } catch (error) {
      return { available: false, reason: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Submit one bounded demand-first delta for the exact not-ready target
   * (#346 behaviour 5, Slice A).
   *
   * Flat scalar details for the CONFLICT envelope, or `undefined` when the
   * verdict is not refreshable demand — in which case the fail-closed
   * envelope is byte-for-byte identical to the pre-demand-first one.
   */
  private submitDemandFirstDelta(
    workspaceId: string,
    filePath: string,
    readiness: ReturnType<typeof readPreEditReadiness>,
    trace?: McpTraceMetadata,
  ): Record<string, string | number> | undefined {
    const runtime = this.preEditDemand;
    if (runtime === undefined || runtime.enabled() === false) return undefined;
    if (isDemandablePreEditHead(readiness.evidenceState, readiness.evidenceChannels) === false) return undefined;
    const submission = runtime.submit({
      workspaceId,
      filePath,
      evidenceState: readiness.evidenceState,
      demandable: true,
      ...(trace === undefined ? {} : { trace }),
    });
    return submission === undefined ? undefined : flatSubmissionDetails(submission);
  }

  /**
   * Execute an admitted demand-first delta: one synchronous scoped-delta
   * `code_index` for the exact target path, capped by
   * `MAX_PRE_EDIT_DELTA_FILES`.
   *
   * The caller's prepare call keeps its own (aborted) signal, so demand
   * work runs on a detached signal — its outcome is only ever consumed
   * by a later provider readiness check, never by this call.
   */
  private async runPreEditDelta(job: PreEditDeltaJob): Promise<void> {
    if (this.services.thaiRag === undefined) return;
    const detached = new AbortController().signal;
    await this.nativeRagCall(job.workspaceId, 'code_index', {
      paths: [...job.paths],
      max_files: MAX_PRE_EDIT_DELTA_FILES,
    }, detached, undefined, job.trace);
  }

  private async workingMemorySearch(workspaceId: string, query: string, signal: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    return this.ragRecall(workspaceId, query, 'working-memory', 10, signal, budget, trace);
  }

  private async workingMemoryRecord(
    workspaceId: string,
    name: string,
    entityType: string,
    observations: readonly string[],
    signal: AbortSignal,
    budget?: ResultBudget,
    trace?: McpTraceMetadata,
  ): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    return this.nativeRagCall(workspaceId, 'workspace_memory_record', {
      name,
      entityType,
      observations,
    }, signal, budget, trace);
  }

  private async ragRecall(
    workspaceId: string,
    query: string,
    category: string | undefined,
    limit: number | undefined,
    signal: AbortSignal,
    budget?: ResultBudget,
    trace?: McpTraceMetadata,
  ): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    return this.nativeRagCall(workspaceId, 'recall', {
      query,
      ...(category === undefined ? {} : { category }),
      ...(limit === undefined ? {} : { limit }),
    }, signal, budget, trace);
  }

  private async ragRemember(
    workspaceId: string,
    content: string,
    category: string | undefined,
    signal: AbortSignal,
    budget?: ResultBudget,
    trace?: McpTraceMetadata,
  ): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    return this.nativeRagCall(workspaceId, 'remember', {
      content,
      ...(category === undefined ? {} : { category }),
    }, signal, budget, trace);
  }

  private async nativeRagCall(
    workspaceId: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    budget?: ResultBudget,
    trace?: McpTraceMetadata,
  ): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
    const scope = await this.resolveActiveWorkspaceScope(workspaceId);
    if (scope === null || scope.workspaceId !== workspaceId) {
      return err(appError('WORKSPACE_NOT_FOUND', `Native Thai-RAG workspace is not active: ${workspaceId}`, true));
    }
    const thaiRag = this.services.thaiRag;
    if (thaiRag === undefined) return err(appError('INTERNAL_ERROR', 'Native Thai-RAG provider is unavailable', true));
    let providerTool = tool;
    let providerArgs: Readonly<Record<string, unknown>> = { ...args, workspace_id: workspaceId };

    if (tool === 'workspace_memory_record') {
      const name = typeof args.name === 'string' ? args.name : 'workspace-note';
      const observations = Array.isArray(args.observations)
        ? args.observations.filter((value): value is string => typeof value === 'string')
        : [];
      const entityType = typeof args.entityType === 'string' && args.entityType.trim().length > 0
        ? args.entityType.trim()
        : typeof args.category === 'string' && args.category.trim().length > 0
          ? args.category.trim()
          : 'work-log';
      const eventType = entityType === 'work-log' ? 'explicit_remember' : entityType;
      if (!THAI_RAG_EVENT_TYPE_SET.has(eventType)) {
        return err(appError('INVALID_INPUT', `Unsupported workspace memory event type: ${entityType}`, false, {
          reason: 'unsupported-event-type',
          entityType,
          supportedEventTypes: THAI_RAG_EVENT_TYPES.join(','),
        }));
      }
      providerTool = 'record_event';
      providerArgs = {
        workspace_id: workspaceId,
        event_type: eventType,
        content: `[${eventType}] ${name}\n${observations.map((value) => `- ${value}`).join('\n')}`,
      };
    } else if (tool === 'code_index') {
      providerArgs = { ...providerArgs, workspace_path: scope.rootPath };
    } else if (tool === 'code_search') {
      const requestedFilter = typeof args.path_filter === 'string' ? args.path_filter.trim().replace(/^\.\//, '') : '';
      const pathFilter = requestedFilter.length === 0
        ? workspaceId
        : requestedFilter.startsWith(`${workspaceId}/`) ? requestedFilter : `${workspaceId}/${requestedFilter}`;
      providerArgs = { ...providerArgs, path_filter: pathFilter };
    } else if (tool === 'code_context') {
      const requestedPath = typeof args.file_path === 'string' ? args.file_path.trim().replaceAll('\\', '/').replace(/^\.\//, '') : '';
      if (requestedPath.length === 0 || requestedPath === '..' || requestedPath.startsWith('../')) {
        return err(appError('INVALID_INPUT', 'Native Thai-RAG code_context requires a workspace-relative file path'));
      }
      providerArgs = {
        ...providerArgs,
        file_path: requestedPath.startsWith(`${workspaceId}/`) ? requestedPath : `${workspaceId}/${requestedPath}`,
      };
    }

    // #137: memory ingest persists and embeds content in the provider, so the
    // classification gate runs here, before the provider call. It scans every
    // string field of the persistence-bound tools (content, name, category,
    // resolution, evidence, resolved_by), not just `content`. The refusal names
    // kinds only — never the matched text.
    if (providerTool === 'remember' || providerTool === 'record_event' || providerTool === 'resolve_event') {
      const strings: string[] = [];
      const collect = (value: unknown): void => {
        if (typeof value === 'string') strings.push(value);
        else if (Array.isArray(value)) value.forEach(collect);
      };
      Object.values(providerArgs).forEach(collect);
      const verdict = classifySecretMaterial(strings.join('\n'));
      if (verdict.classification === 'secret-bearing') {
        return err(appError('PERMISSION_DENIED', `Native Thai-RAG ingest refused: content is secret-bearing (${verdict.kinds.join(', ')})`, false, {
          reason: 'secret-bearing-memory',
          kinds: verdict.kinds,
        }));
      }
    }

    const result = trace === undefined
      ? await thaiRag.call(providerTool, providerArgs, signal, budget)
      : await thaiRag.call(providerTool, providerArgs, signal, budget, trace);
    if (!result.ok) {
      return result;
    }
    if ((tool === 'index_status' || tool === 'cancel_index') && isRecord(result.value) && typeof result.value.workspaceId === 'string' && result.value.workspaceId !== workspaceId) {
      return err(appError('PERMISSION_DENIED', `Native Thai-RAG index job belongs to another workspace: ${result.value.workspaceId}`));
    }
    if (tool === 'index_status' || tool === 'cancel_index') {
      const jobId = readTrimmedString(args.job_id);
      if (jobId !== undefined) this.ragIndexAdmissionTracker?.reconcile(workspaceId, jobId, result.value);
    }
    return result;
  }

  private async transferGoalProcessAdmissionLease(
    workspaceId: string,
    result: Result<unknown>,
    lease: ResourceAdmissionLease,
  ): Promise<boolean> {
    if (!result.ok || !isRecord(result.value)) return false;
    const processId = readTrimmedString(result.value.processId);
    const tracker = this.goalProcessAdmissionTracker;
    const processService = this.services.process;
    if (
      processId === undefined
      || tracker === undefined
      || processService?.statusForGoalLiveness === undefined
    ) return false;
    if (tracker.has(workspaceId, processId)) return false;

    let releaseDurable: (() => boolean) | undefined;
    const bindings = this.services.managedResourceBindings;
    if (
      bindings !== undefined
      && lease.resourceClass === 'goal_process'
      && processService.recoveryIdentityForGoal !== undefined
    ) {
      try {
        const identity = await processService.recoveryIdentityForGoal(workspaceId, processId);
        if (identity.ok) {
          bindings.storeActive({
            lease: { ...lease, resourceClass: 'goal_process' },
            logicalHandle: processId,
            platform: identity.value.platform,
            pid: identity.value.pid,
            processStartedAt: identity.value.processStartedAt,
            createdAt: new Date().toISOString(),
          });
          releaseDurable = (): boolean => {
            try {
              bindings.markReleased(lease.operationId, new Date().toISOString());
              return true;
            } catch {
              return false;
            }
          };
        }
      } catch {
        // Keep the runtime lease fail-closed when durable identity persistence is unavailable.
      }
    }

    return tracker.bind({
      workspaceId,
      processId,
      lease,
      initialStatus: result.value,
      readStatus: () => processService.statusForGoalLiveness(workspaceId, processId),
      ...(releaseDurable === undefined ? {} : { releaseDurable }),
    });
  }

  private transferRagIndexAdmissionLease(
    workspaceId: string,
    result: Result<unknown>,
    lease: ResourceAdmissionLease,
  ): boolean {
    if (!result.ok) return false;
    const jobId = readBackgroundRagJobId(result.value);
    const tracker = this.ragIndexAdmissionTracker;
    const thaiRag = this.services.thaiRag;
    if (jobId === undefined || tracker === undefined || thaiRag === undefined) return false;
    return tracker.bind({
      workspaceId,
      jobId,
      lease,
      initialStatus: result.value,
      readStatus: () => thaiRag.call('index_status', { workspace_id: workspaceId, job_id: jobId }),
    });
  }

  private async validateUnstagedRecoveryPreparedPaths(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof err> | undefined> {
    if (!isRecord(input)) return undefined;
    const paths = unstagedRecoveryPaths(input);
    if (paths.length === 0) return undefined;
    const workspaceId = readTrimmedString(input.workspaceId);
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', 'Unstaged admission recovery requires workspaceId'));

    const context = this.harnessContext(workspaceId);
    const state = this.harnessActivation.state(context);
    if (state === undefined) {
      return err(appError('CONFLICT',
        'Run workspace_bootstrap and prepare_code_change for every unstaged recovery path before retrying admission', true));
    }
    const currentHash = await this.currentAgentsMdHash(workspaceId);
    if (!currentHash.ok) {
      this.harnessActivation.invalidate(context);
      return currentHash;
    }
    if (currentHash.value !== state.agentsMdHash) {
      this.harnessActivation.invalidate(context);
      return err(appError('CONFLICT',
        'Workspace harness changed; run workspace_bootstrap and prepare_code_change again before unstaged recovery', true));
    }
    const operationSignal = signal ?? new AbortController().signal;
    const sourceIdentity = await this.observeWorkspaceSourceIdentity(workspaceId, operationSignal);
    if (!sourceIdentity.ok) return sourceIdentity;
    if (sourceIdentity.value !== undefined) this.harnessActivation.synchronizeSource(context, sourceIdentity.value);

    for (const path of paths) {
      if (!this.harnessActivation.isPathPrepared(context, path)) {
        return err(appError('CONFLICT',
          `Run prepare_code_change for ${path} against the current workspace state before unstaged admission recovery`, true));
      }
    }
    return undefined;
  }

  private async validateHarnessMutation(
    workspaceId: string | undefined,
    toolName: string,
    input: unknown,
    signal?: AbortSignal,
    trace?: McpTraceMetadata,
  ): Promise<HarnessMutationAdmission> {
    if (workspaceId === undefined || this.services.extensions?.bootstrapMandatoryMcpServers === undefined) return { ok: true };
    // One profile read answers both settings. A restore names its subject only
    // through a store, so resolving it costs a store read: an enumeration of the
    // recovery trash, or one checkpoint row read by id. The default mode keeps
    // restores exactly as they were — auto-preparing one would read pre-edit
    // context for a path that the restore exists because it is missing — so ask
    // for the mode before paying for a lookup whose answer that mode would
    // discard.
    let gate: WorkspaceWorkflowGate | undefined;
    const workflowGate = async (): Promise<WorkspaceWorkflowGate> => (gate ??= await this.resolveWorkflowGate(workspaceId));
    const storeNamed = isRestoreMutationTool(toolName);
    const storeGate = storeNamed ? await workflowGate() : undefined;
    if (storeGate !== undefined && storeGate.mutate === DEFAULT_MUTATE_MODE) return { ok: true };
    const subject = await resolveMutationSubjects(toolName, input, this.mutationSubjectResolvers(workspaceId));
    if (subject.kind === 'opaque') {
      // Nothing here names a path a preparation could bind to, so the phase has
      // no evidence to require. It still owes the operator an answer: admit the
      // mutation and record that it was admitted without evidence, or refuse it
      // because the workspace asked for a gate that can actually gate.
      const { mutate, mutateOpaque } = storeGate ?? (await workflowGate());
      if (mutate === DEFAULT_MUTATE_MODE) return { ok: true };
      const decision = evaluateOpaqueMutateGate({ policy: mutateOpaque, reason: subject.reason });
      if (!decision.allowed) {
        return err(appError('CONFLICT', describeOpaqueMutateRefusal(toolName, decision.reason), true, {
          phase: 'mutate',
          reason: 'opaque_mutation',
          opaqueReason: decision.reason,
        }));
      }
      return { ok: true, gateNote: describeOpaqueMutateAdmission(toolName, subject.reason) };
    }
    const paths = subject.paths;
    if (paths.length === 0) return { ok: true };
    const context = this.harnessContext(workspaceId);
    const operationSignal = signal ?? new AbortController().signal;
    const mode = storeGate?.mutate ?? (await workflowGate()).mutate;

    let state = this.harnessActivation.state(context);
    if (state === undefined) {
      // The opt-in phase refuses instead of manufacturing its own evidence: a
      // harness the mutation had to bootstrap is a harness that was not active
      // when the mutation was planned.
      if (mode === 'require_preparation') {
        return err(appError('CONFLICT',
          describeMutateBlockers([{ code: 'harness_inactive' }]), true,
          { phase: 'mutate', reason: 'harness_inactive' }));
      }
      const bootstrapped = await this.bootstrapWorkspaceHarness(workspaceId, operationSignal, trace);
      if (!bootstrapped.ok) return err(bootstrapped.error);
      state = this.harnessActivation.state(context);
      if (state === undefined) {
        return err(appError('CONFLICT', 'Workspace engineering harness could not be activated for code mutation', true));
      }
    }

    const sourceIdentity = await this.observeWorkspaceSourceIdentity(workspaceId, operationSignal);
    if (!sourceIdentity.ok) return err(sourceIdentity.error);
    if (sourceIdentity.value !== undefined) this.harnessActivation.synchronizeSource(context, sourceIdentity.value);

    const currentHash = await this.currentAgentsMdHash(workspaceId);
    if (!currentHash.ok) {
      this.harnessActivation.invalidate(context);
      return err(currentHash.error);
    }
    if (currentHash.value !== state.agentsMdHash) {
      this.harnessActivation.invalidate(context);
      if (mode === 'require_preparation') {
        return err(appError('CONFLICT',
          describeMutateBlockers([{ code: 'harness_stale' }]), true,
          { phase: 'mutate', reason: 'harness_stale' }));
      }
      const reloaded = await this.bootstrapWorkspaceHarness(workspaceId, operationSignal, trace);
      if (!reloaded.ok) return err(reloaded.error);
      state = this.harnessActivation.state(context);
      if (state === undefined) {
        return err(appError('CONFLICT', 'Workspace engineering harness could not be reactivated after harness change', true));
      }
    }

    if (mode === 'require_preparation') {
      // A store can name a path that does not exist, and a restore of a deleted
      // file is the normal case: file-service refuses to restore a `deleted`
      // item onto an existing target, so the path is absent by construction.
      // Such a path cannot carry a preparation — `prepare_code_change` binds its
      // receipt to the target's current content — so demanding one would refuse
      // the restore forever instead of gating it. Reduce a store-named subject
      // to the paths that can be prepared. The harness checks above have already
      // run, so this is about the preparation only.
      const gatePaths = subject.origin === 'store'
        ? await this.preparableMutationPaths(workspaceId, paths)
        : paths;
      if (gatePaths.length === 0) return { ok: true };
      const preparedPaths = gatePaths.filter((path) => this.harnessActivation.isPathPrepared(context, path));
      const decision = evaluateMutateGate({ mode, harness: 'active', paths: gatePaths, preparedPaths });
      if (!decision.allowed) {
        return err(appError('CONFLICT', describeMutateBlockers(decision.blockers), true, {
          phase: 'mutate',
          reason: 'preparation_missing',
          paths: decision.blockers.flatMap((blocker) => blocker.path === undefined ? [] : [blocker.path]),
        }));
      }
      // Claim the preparation here, not after the mutation lands. Two concurrent
      // writes to the same path would otherwise both validate against the same
      // ledger row, and the second would mutate on evidence the first had
      // already spent. A claim is fail-closed on failure: a write that fails may
      // still have changed the file, so the next attempt must re-prepare.
      for (const path of gatePaths) this.harnessActivation.consumePath(context, path);
      return { ok: true, claimedPaths: gatePaths };
    }

    for (const path of paths) {
      if (this.harnessActivation.isPathPrepared(context, path)) continue;
      const prepared = await this.prepareCodeChange(workspaceId, path, undefined, false, operationSignal, true, trace);
      if (!prepared.ok) return err(prepared.error);
    }
    return { ok: true };
  }

  /**
   * The subset of a store-named subject that can carry a binding preparation.
   *
   * A path that `prepare_code_change` could not bind has no gate to satisfy and
   * must not be demanded as if it did: absence is the normal case for a delete
   * recovery, and refusing it would break the flow the recovery trash exists
   * for. The predicate is shared with the binding side, so the two can never
   * disagree about which targets are preparable.
   */
  private async preparableMutationPaths(workspaceId: string, paths: readonly string[]): Promise<readonly string[]> {
    const preparable: string[] = [];
    for (const path of paths) {
      const target = await this.readPreparationTarget(workspaceId, path);
      if (target.ok) preparable.push(path);
    }
    return preparable;
  }

  /**
   * Store lookups for the mutations that name their subject indirectly. Both
   * services are optional picks, so a deployment that does not wire a store
   * resolves those mutations to an opaque subject and keeps today's behaviour
   * rather than refusing on a lookup it cannot perform.
   *
   * The checkpoint read is by id. A listing was the only checkpoint read this
   * seam had, and answering "is this id mine?" from the newest 500 rows made an
   * older checkpoint indistinguishable from an unknown one — an opaque subject,
   * which the opt-in gate allows. `get` answers the question the gate asks, and
   * it reads one row instead of decrypting a window of payloads. The recovery
   * read stays a listing: the trash is enumerated as a whole, and the id is
   * answered from it.
   */
  private mutationSubjectResolvers(workspaceId: string): MutationSubjectResolvers | undefined {
    const file = this.services.file;
    const checkpoint = this.services.checkpoint;
    if (file?.listRecoveryItems === undefined && checkpoint?.get === undefined) return undefined;
    return {
      recoveryPaths: async (recoveryId: string): Promise<readonly string[] | undefined> => {
        if (file?.listRecoveryItems === undefined) return undefined;
        const listed = await file.listRecoveryItems(workspaceId);
        if (!listed.ok) return undefined;
        const item = listed.value.items.find((entry) => entry.recoveryId === recoveryId);
        return item === undefined ? undefined : [item.relativePath];
      },
      checkpointPaths: async (checkpointId: string): Promise<readonly string[] | undefined> => {
        if (checkpoint?.get === undefined) return undefined;
        const found = await checkpoint.get(workspaceId, checkpointId);
        if (!found.ok || found.value === null) return undefined;
        return found.value.files.map((file) => file.path);
      },
    };
  }

  /**
   * The workspace opt-in for the `mutate` phase, both settings from one read. A
   * profile that cannot be read or parsed resolves to the defaults, so a broken
   * file cannot tighten a gate the workspace never asked for.
   */
  private async resolveWorkflowGate(workspaceId: string): Promise<WorkspaceWorkflowGate> {
    const defaults: WorkspaceWorkflowGate = { mutate: DEFAULT_MUTATE_MODE, mutateOpaque: DEFAULT_OPAQUE_MUTATE_POLICY };
    if (this.services.file?.readFile === undefined) return defaults;
    try {
      const loaded = await this.services.file.readFile(this.actor, workspaceId, { path: '.unified-mpc/project-profile.json' });
      if (!loaded.ok) return defaults;
      const content = (loaded.value as { content?: unknown }).content;
      if (typeof content !== 'string') return defaults;
      try {
        return workspaceWorkflowGate(JSON.parse(content));
      } catch {
        return defaults;
      }
    } catch {
      return defaults;
    }
  }

  /**
   * Read-only: what the `mutate` phase would do with a mutation right now.
   *
   * This answers with the same decision the seam enforces, because it is the same
   * decision: `explainMutationBlockers` consumes exactly the facts
   * `validateHarnessMutation` consumes, in the order the seam reads them — the
   * harness ledger, the workspace source identity that voids every preparation when
   * it moves, and then its AGENTS.md hash. What it cannot see is another session's
   * evidence: the activation ledger is in-process and keyed by session, so a caller
   * whose own ledger is empty is told `evaluated: false` rather than that the
   * workspace has no harness. The opaque half of the phase (`mutateOpaque`) is
   * decided from the mutation, not from a preparation, and is named in the note when
   * it refuses.
   */
  public async workflowGateProjection(
    workspaceId: string,
    requestedPaths: readonly string[] = [],
  ): Promise<BlockedWorkProjection> {
    const gate = await this.resolveWorkflowGate(workspaceId);
    // No harness service means the seam admits the mutation before reading a gate,
    // so reporting a harness blocker here would describe a refusal that cannot happen.
    if (this.services.extensions?.bootstrapMandatoryMcpServers === undefined) {
      return explainMutationBlockers({ gate, harness: 'active' });
    }
    const context = this.harnessContext(workspaceId);
    const state = this.harnessActivation.state(context);
    if (state === undefined) {
      return explainMutationBlockers({ gate, harness: 'unknown', unreadable: 'no_activation', requestedPaths });
    }
    // The seam voids every preparation when the admitted workspace source moved, and
    // it does so before it reads the harness hash. A projection that skipped this
    // would report prepared paths the next mutation refuses — the disagreement this
    // module exists to make impossible — so it reads the same identity first.
    const source = await this.observeWorkspaceSourceIdentity(workspaceId);
    if (!source.ok) {
      return explainMutationBlockers({ gate, harness: 'unknown', unreadable: 'source_identity', requestedPaths });
    }
    // Staleness is not a flag in the ledger: the seam decides it by re-reading the
    // harness and comparing hashes. A projection that skipped the read would report
    // `active` for a harness the next mutation refuses, so it pays the same read.
    const currentHash = await this.currentAgentsMdHash(workspaceId);
    if (!currentHash.ok) {
      return explainMutationBlockers({ gate, harness: 'unknown', unreadable: 'agents_md', requestedPaths });
    }
    const stale = currentHash.value !== state.agentsMdHash;
    const sourceMoved = source.value !== undefined
      && classifyWorkspaceSourceEvidence(state.sourceIdentity, source.value) !== 'fresh';
    const preparedPaths = stale || sourceMoved
      ? []
      : requestedPaths.filter((path) => this.harnessActivation.isPathPrepared(context, path));
    return explainMutationBlockers({
      gate,
      harness: stale ? 'stale' : 'active',
      requestedPaths,
      preparedPaths,
      ...(sourceMoved ? { sourceMoved } : {}),
    });
  }

  public async setPonytailSessionSuppressed(workspaceId: string, goalId: string | undefined, suppressed: boolean): Promise<boolean> {
    const resolved = await this.resolvePonytailInvocation(workspaceId, goalId);
    if (resolved === undefined) return false;
    this.ponytailActivation.setSessionSuppressed(resolved.context, resolved.policy, suppressed);
    return true;
  }

  private async resolvePonytailInvocation(workspaceId: string | undefined, goalId: string | undefined): Promise<ResolvedPonytailInvocation | undefined> {
    let resolvedWorkspaceId = workspaceId;
    let goalMode = parsePonytailModeOverride(undefined);
    if (goalId !== undefined && this.services.goals !== undefined) {
      try {
        const goal = await this.services.goals.getGoal(this.actor, { goalId });
        if (goal.ok) {
          goalMode = parsePonytailModeOverride(goal.value.ponytailMode);
          if (resolvedWorkspaceId === undefined && typeof goal.value.workspaceId === 'string' && goal.value.workspaceId.length > 0) {
            resolvedWorkspaceId = goal.value.workspaceId;
          }
        }
      } catch {
        goalMode = parsePonytailModeOverride(undefined);
      }
    }
    if (resolvedWorkspaceId === undefined) {
      try {
        const scopes = await this.activeWorkspaceScopesProvider?.();
        resolvedWorkspaceId = scopes?.[0]?.workspaceId;
      } catch {
        resolvedWorkspaceId = undefined;
      }
    }
    if (resolvedWorkspaceId === undefined) {
      try {
        resolvedWorkspaceId = (await this.activeWorkspaceScopeProvider())?.workspaceId;
      } catch {
        resolvedWorkspaceId = undefined;
      }
    }
    if (resolvedWorkspaceId === undefined) return undefined;

    let workspaceMode = parsePonytailModeOverride(undefined);
    if (this.services.file?.readFile !== undefined) {
      try {
        const loaded = await this.services.file.readFile(this.actor, resolvedWorkspaceId, { path: '.unified-mpc/project-profile.json' });
        if (loaded.ok && typeof loaded.value.content === 'string') {
          try {
            workspaceMode = workspacePonytailMode(JSON.parse(loaded.value.content));
          } catch {
            workspaceMode = parsePonytailModeOverride(undefined);
          }
        }
      } catch {
        workspaceMode = parsePonytailModeOverride(undefined);
      }
    }

    let globalMode = DEFAULT_PONYTAIL_MODE;
    try {
      globalMode = parsePonytailMode(this.ponytailModeProvider(), DEFAULT_PONYTAIL_MODE);
    } catch {
      globalMode = DEFAULT_PONYTAIL_MODE;
    }
    return {
      context: {
        sessionId: this.sessionId ?? this.actor.sessionId ?? this.actor.clientId,
        workspaceId: resolvedWorkspaceId,
        ...(goalId === undefined ? {} : { goalId }),
      },
      policy: resolvePonytailPolicy(globalMode, workspaceMode, goalMode),
    };
  }

  private async recordPonytailOutcome(
    toolName: string,
    input: unknown,
    response: McpToolResponse,
    activityWorkspaceId: string | undefined,
    codingInvocation: ResolvedPonytailInvocation | undefined,
  ): Promise<void> {
    if (response.isError === true) return;
    if (codingInvocation !== undefined && codingInvocation.policy.mode !== 'off') {
      const state = this.ponytailActivation.state(codingInvocation.context, codingInvocation.policy);
      if (!state.sessionSuppressed) this.ponytailActivation.recordCodeMutation(codingInvocation.context, codingInvocation.policy);
    }
    if (!isRecord(input)) return;
    if (toolName === 'skill_load') {
      if (readTrimmedString(input.relativePath) !== undefined || readTrimmedString(input.path) !== undefined) return;
      const requestedSkillId = readTrimmedString(input.skillId) ?? readTrimmedString(input.id) ?? readTrimmedString(input.name);
      if (requestedSkillId !== BUNDLED_PONYTAIL_SKILL_ID && requestedSkillId !== BUNDLED_PONYTAIL_REVIEW_SKILL_ID) return;
      const skill = isRecord(response.structuredContent?.skill) ? response.structuredContent.skill : undefined;
      if (skill === undefined || readTrimmedString(skill.id) !== requestedSkillId || readTrimmedString(skill.trustTier) !== 'bundled') return;
      const resolved = await this.resolvePonytailInvocation(
        readExplicitWorkspaceId(input) ?? activityWorkspaceId,
        readTrimmedString(input.goalId),
      );
      if (resolved === undefined) return;
      if (requestedSkillId === BUNDLED_PONYTAIL_SKILL_ID) {
        this.ponytailActivation.markPrimaryLoaded(resolved.context, resolved.policy, requestedSkillId);
      } else {
        this.ponytailActivation.markReviewSkillLoaded(resolved.context, resolved.policy, requestedSkillId);
      }
      return;
    }
    if (toolName === 'review_changes') {
      const resolved = await this.resolvePonytailInvocation(
        readExplicitWorkspaceId(input) ?? activityWorkspaceId,
        readTrimmedString(input.goalId),
      );
      if (resolved !== undefined) {
        const sourceIdentity = await this.observeWorkspaceSourceIdentity(resolved.context.workspaceId);
        if (sourceIdentity.ok) this.ponytailActivation.markReviewComplete(resolved.context, resolved.policy, sourceIdentity.value);
      }
    }
  }

  // Blank stays blank: the execution gate refuses a blank principal as
  // malformed instead of collapsing identity-less registries onto one
  // shared principal (same fail-closed rule as workspaceId '').
  private resolveApprovalPrincipalId(): string {
    return this.sessionId?.trim() || this.actor.sessionId?.trim() || this.actor.clientId?.trim() || '';
  }

  private buildCurrentApprovalAttempt(toolName: string, mutationKind: MutationKind, workspaceId: string | undefined, goalLease: GoalLeaseProof | undefined): PolicyRequest {
    return buildToolApprovalAttempt({
      toolName,
      mutationKind,
      principalId: this.resolveApprovalPrincipalId(),
      workspaceId,
      ...(goalLease === undefined ? {} : { goalId: goalLease.goalId, executionGeneration: goalLease.leaseGeneration }),
    });
  }

  private async collectApprovalFacts(
    toolName: string,
    input: unknown,
    scope: WorkspaceScope | null,
    workspaceId: string | undefined,
    goalId: string | undefined,
    traceId?: string,
  ): Promise<ApprovalAnalysisFacts> {
    const rootPath = scope?.rootPath;
    const git = this.services.git;
    const boundedTraceId = isTraceId(traceId) ? traceId : undefined;
    let statusEntries: readonly { readonly path: string; readonly kind: string }[] | undefined;
    if (git?.status !== undefined && workspaceId !== undefined) {
      try {
        const statusResult = await git.status(this.actor, workspaceId, undefined, boundedTraceId);
        if (statusResult.ok) statusEntries = statusResult.value.entries;
      } catch {
        statusEntries = undefined;
      }
    }
    const relativePath = (target: string, resolvedPath: string | undefined): string => {
      if (resolvedPath !== undefined && rootPath !== undefined) {
        const relative = path.relative(rootPath, resolvedPath).replaceAll('\\', '/');
        if (!relative.startsWith('../') && relative !== '..') return relative;
      }
      return target.replaceAll('\\', '/').replace(/^\.\//, '');
    };
    const paths = await collectApprovalPathFacts({
      toolName,
      input,
      ...(rootPath === undefined ? {} : { workspaceRoot: rootPath }),
      ...(statusEntries === undefined ? {} : {
        gitStateForPath: async ({ target, resolvedPath, exists, kind }): Promise<'tracked-clean' | 'tracked-modified' | 'untracked' | 'ignored' | undefined> => {
          const relative = relativePath(target, resolvedPath);
          const matching = statusEntries.filter((entry) => entry.path === relative
            || (kind === 'directory' && entry.path.startsWith(`${relative.replace(/\/$/, '')}/`)));
          if (matching.length > 0) {
            if (matching.some((entry) => entry.kind === 'untracked')) return 'untracked';
            if (matching.some((entry) => entry.kind === 'ignored')) return 'ignored';
            return 'tracked-modified';
          }
          if (!exists) return undefined;
          if (git?.run === undefined || workspaceId === undefined) return undefined;
          try {
            const tracked = await git.run(this.actor, {
              workspaceId,
              args: ['ls-files', '--error-unmatch', '--', relative],
              ...(boundedTraceId === undefined ? {} : { traceId: boundedTraceId }),
            });
            if (!tracked.ok) return undefined;
            return tracked.value.exitCode === 0 ? 'tracked-clean' : 'untracked';
          } catch {
            return undefined;
          }
        },
      }),
    });
    let checkpoint: { readonly id: string; readonly paths: readonly string[] } | undefined;
    const targets = [...new Set(extractApprovalTargetPaths(toolName, input))];
    if (targets.length > 0 && workspaceId !== undefined && typeof this.services.checkpoint?.list === 'function') {
      try {
        const listed = await this.services.checkpoint.list(workspaceId);
        if (listed.ok) {
          let bestCoverage = 0;
          for (const entry of listed.value) {
            const checkpointPaths = new Set(entry.files.map((file) => file.path.replaceAll('\\', '/').replace(/^\.\//, '')));
            const covered = targets.filter((target) => {
              const normalized = target.replaceAll('\\', '/').replace(/^\.\//, '');
              const relative = relativePath(target, isAbsoluteActivityPath(target) ? target : rootPath === undefined ? undefined : path.resolve(rootPath, target));
              return checkpointPaths.has(normalized) || checkpointPaths.has(relative);
            });
            // Newest-first listing must not let a partial checkpoint hide an
            // older one that covers every target.
            if (covered.length > bestCoverage) {
              checkpoint = { id: entry.id, paths: covered };
              bestCoverage = covered.length;
              if (covered.length === targets.length) break;
            }
          }
        }
      } catch {
        checkpoint = undefined;
      }
    }
    let workspace: ApprovalAnalysisFacts['workspace'];
    if (workspaceId !== undefined && this.services.workspaceInfo !== undefined) {
      try {
        const info = await this.services.workspaceInfo.info(this.actor, workspaceId);
        if (info.ok && info.value !== null && typeof info.value === 'object' && !Array.isArray(info.value)) {
          const record = info.value as Record<string, unknown>;
          const text = (key: string): string | undefined => typeof record[key] === 'string' && (record[key] as string).length > 0 ? record[key] as string : undefined;
          const goalWorkspaceKind = text('goalWorkspaceKind');
          const branchName = text('branchName');
          const parentWorkspaceId = text('parentWorkspaceId');
          const checkpointId = text('checkpointId');
          workspace = {
            ...(goalWorkspaceKind === undefined ? {} : { goalWorkspaceKind }),
            ...(branchName === undefined ? {} : { branchName }),
            ...(parentWorkspaceId === undefined ? {} : { parentWorkspaceId }),
            ...(checkpointId === undefined ? {} : { checkpointId }),
          };
        }
      } catch {
        workspace = undefined;
      }
    }
    return {
      paths,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      ...(workspace === undefined || Object.keys(workspace).length === 0 ? {} : { workspace }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(goalId === undefined ? {} : { goalId }),
    };
  }

  private async prepareApprovalInput(toolName: string, input: unknown): Promise<ApprovalPreparation> {
    const kind = projectCommandKind(toolName);
    if (kind === undefined) return { ok: true, value: input };
    if (!isRecord(input)) {
      const message = 'Project command input is invalid';
      return { ok: false, response: mapError(appError('PERMISSION_DENIED', message)), code: 'PERMISSION_DENIED', message };
    }
    const workspaceId = readExplicitWorkspaceId(input);
    if (workspaceId === undefined || this.services.process?.previewProjectCommand === undefined) {
      const message = 'Project command preview is unavailable; exact-action approval cannot be verified';
      return { ok: false, response: mapError(appError('PERMISSION_DENIED', message)), code: 'PERMISSION_DENIED', message };
    }
    const preview = await this.services.process.previewProjectCommand(workspaceId, kind);
    if (!preview.ok) {
      return { ok: false, response: mapError(preview.error), code: preview.error.code, message: preview.error.message };
    }
    return { ok: true, value: { ...input, __unifiedMpcApprovedProjectCommand: preview.value } };
  }

  private async resolveActivityWorkspaceId(name: string, input: unknown): Promise<string | undefined> {
    if (!isRecord(input)) return readExplicitWorkspaceId(input);
    if (name === 'shell') {
      const taskId = readTrimmedString(input.task_id);
      if (taskId !== undefined) {
        const remembered = this.shellTaskWorkspaces.get(taskId);
        if (remembered !== undefined) return remembered;
      }
    }
    const explicitWorkspaceId = readExplicitWorkspaceId(input);
    if (COMMAND_EXECUTION_TOOLS.has(name) && explicitWorkspaceId !== undefined) return explicitWorkspaceId;
    const candidatePath = firstAbsoluteActivityPath(input);
    if (candidatePath !== undefined && this.activeWorkspaceScopesProvider !== undefined) {
      try {
        const matched = commonActiveWorkspaceScope(await this.activeWorkspaceScopesProvider(), [candidatePath]);
        if (matched !== null) return matched.workspaceId;
      } catch {
        // Fall through to the existing activity resolver / explicit workspace fallback.
      }
    }
    if (explicitWorkspaceId !== undefined) return explicitWorkspaceId;
    return candidatePath === undefined ? undefined : this.activityWorkspaceResolver(candidatePath);
  }

  private withRememberedActivityTarget(name: string, input: unknown): unknown {
    if (!isRecord(input)) return input;
    if (name === 'shell') {
      const taskId = readTrimmedString(input.task_id);
      const target = taskId === undefined ? undefined : this.shellTaskTargets.get(taskId);
      if (target !== undefined) return { ...input, command: target };
    }
    const processId = readTrimmedString(input.processId);
    const processTarget = processId === undefined ? undefined : this.processTargets.get(processId);
    if (processTarget !== undefined) return { ...input, command: processTarget };
    const codexTaskId = readTrimmedString(input.codexTaskId);
    const codexTarget = codexTaskId === undefined ? undefined : this.codexTaskTargets.get(codexTaskId);
    if (codexTarget !== undefined) return { ...input, command: codexTarget };
    return input;
  }

  private rememberActivityContext(name: string, response: McpToolResponse, workspaceId: string | undefined, targetSummary: string | undefined): void {
    if (response.isError === true) return;
    const structured = response.structuredContent;
    const processId = readTrimmedString(structured?.processId);
    if (processId !== undefined && targetSummary !== undefined) rememberBounded(this.processTargets, processId, targetSummary, MAX_REMEMBERED_ACTIVITY_HANDLES);
    const codexTaskId = readTrimmedString(structured?.codexTaskId);
    if (codexTaskId !== undefined && targetSummary !== undefined) rememberBounded(this.codexTaskTargets, codexTaskId, targetSummary, MAX_REMEMBERED_ACTIVITY_HANDLES);
    if (name !== 'shell') return;
    const taskId = readTrimmedString(structured?.task_id);
    if (taskId === undefined) return;
    if (workspaceId !== undefined) this.shellTaskWorkspaces.set(taskId, workspaceId);
    if (targetSummary !== undefined) this.shellTaskTargets.set(taskId, targetSummary);
    while (this.shellTaskTargets.size > MAX_REMEMBERED_SHELL_TASKS || this.shellTaskWorkspaces.size > MAX_REMEMBERED_SHELL_TASKS) {
      const oldestTaskId = this.shellTaskTargets.keys().next().value ?? this.shellTaskWorkspaces.keys().next().value;
      if (typeof oldestTaskId !== 'string') break;
      this.shellTaskTargets.delete(oldestTaskId);
      this.shellTaskWorkspaces.delete(oldestTaskId);
    }
  }

  private async routeInputToActiveWorkspace(toolName: string, input: unknown): Promise<unknown> {
    if (!isRecord(input) || this.activeWorkspaceScopesProvider === undefined) return input;
    if (COMMAND_EXECUTION_TOOLS.has(toolName) && readExplicitWorkspaceId(input) !== undefined) return input;
    const absolutePaths = absoluteWorkspaceScopePaths(input);
    if (absolutePaths.length === 0) return input;
    try {
      const scopes = await this.activeWorkspaceScopesProvider();
      const matched = commonActiveWorkspaceScope(scopes, absolutePaths);
      if (matched === null || readExplicitWorkspaceId(input) === matched.workspaceId) return input;
      return { ...input, workspaceId: matched.workspaceId };
    } catch {
      return input;
    }
  }

  private async resolveExplicitCommandWorkspaceScope(toolName: string, input: unknown): Promise<Result<WorkspaceScope | null>> {
    if (!commandExecutionRequiresWorkspaceIdentityFence(toolName, input)) return ok(null);
    const workspaceId = readExplicitWorkspaceId(input);
    if (workspaceId === undefined) return ok(null);

    // An explicit workspaceId is a hard execution identity only when the host
    // can resolve it from canonical registered workspace truth. Active/recent
    // project state is deliberately not a substitute: that was the #214
    // cross-project rerouting failure mode.
    const workspaceInfo = this.services.workspaceInfo;
    if (workspaceInfo === undefined) {
      const activeScope = await this.resolveActiveWorkspaceScope(workspaceId);
      return activeScope?.workspaceId === workspaceId
        ? ok(activeScope)
        : err(appError('WORKSPACE_NOT_FOUND', 'Explicit command workspaceId is not available in canonical workspace truth', true));
    }

    const info = await workspaceInfo.info(this.actor, workspaceId);
    if (!info.ok) return err(info.error);
    if (!isRecord(info.value)) {
      return err(appError('PERMISSION_DENIED', `Explicit command workspaceId ${workspaceId} did not resolve to a canonical workspace`));
    }
    const returnedWorkspaceId = readTrimmedString(info.value.id);
    if (returnedWorkspaceId !== undefined && returnedWorkspaceId !== workspaceId) {
      return err(appError('PERMISSION_DENIED', `Explicit command workspaceId ${workspaceId} resolved to a different workspace`));
    }
    const registeredRootPath = readTrimmedString(info.value.rootPath) ?? readTrimmedString(info.value.realRootPath);
    const realRootPath = readTrimmedString(info.value.realRootPath) ?? registeredRootPath;
    if (registeredRootPath === undefined || realRootPath === undefined) {
      return err(appError('PERMISSION_DENIED', `Explicit command workspaceId ${workspaceId} has no canonical workspace root`));
    }
    // The fence validates against canonical truth, but the returned scope keeps
    // both spellings so the binding step can accept a cwd that names either.
    const rootPath = realRootPath;
    const requestedCwd = isRecord(input) ? readTrimmedString(input.cwd) : undefined;
    const pathApi = workspacePathApi(rootPath);
    const candidateCwd = requestedCwd === undefined
      ? pathApi.resolve(rootPath)
      : (isAbsoluteActivityPath(requestedCwd) ? pathApi.resolve(requestedCwd) : pathApi.resolve(rootPath, requestedCwd));
    if (workspaceInfo.list !== undefined) {
      const listed = await workspaceInfo.list(this.actor);
      if (!listed.ok) return err(listed.error);
      const scopes = registeredWorkspaceScopes(listed.value);
      // An absolute cwd can name either spelling. Map it through the explicit
      // workspace's registered spelling to its canonical one, so a nested goal
      // workspace is found whichever spelling the caller used.
      const candidates = new Set<string>([candidateCwd]);
      if (requestedCwd !== undefined && isAbsoluteActivityPath(requestedCwd)) {
        const registeredApi = workspacePathApi(registeredRootPath);
        const registeredRoot = registeredApi.resolve(registeredRootPath);
        const requested = registeredApi.resolve(requestedCwd);
        if (scopePathContains(registeredApi, registeredRoot, requested)) {
          candidates.add(workspacePathApi(realRootPath).resolve(realRootPath, registeredApi.relative(registeredRoot, requested)));
        }
      }
      for (const candidate of candidates) {
        const mostSpecific = mostSpecificActiveWorkspaceScope(scopes, candidate);
        if (mostSpecific !== null && mostSpecific.workspaceId !== workspaceId) {
          return err(appError(
            'PERMISSION_DENIED',
            `Explicit command workspaceId ${workspaceId} conflicts with canonical workspace ${mostSpecific.workspaceId} for the requested working directory`,
          ));
        }
      }
    }
    return ok({ workspaceId, rootPath: registeredRootPath, realRootPath });
  }

  private async resolveActiveWorkspaceScope(workspaceId?: string): Promise<WorkspaceScope | null> {
    try {
      if (this.activeWorkspaceScopesProvider !== undefined) {
        const scopes = await this.activeWorkspaceScopesProvider();
        if (workspaceId === undefined) return scopes[0] ?? null;
        return scopes.find((scope) => scope.workspaceId === workspaceId) ?? null;
      }
      const activeScope = await this.activeWorkspaceScopeProvider();
      return workspaceId !== undefined && activeScope !== null && activeScope.workspaceId !== workspaceId ? null : activeScope;
    } catch { return null; }
  }

  private async resolveContextAdmissionWorkspaceId(input: unknown, fallback?: string): Promise<string> {
    const explicitWorkspaceId = readExplicitWorkspaceId(input);
    if (explicitWorkspaceId !== undefined) return explicitWorkspaceId;
    if (fallback !== undefined) return fallback;
    if (this.activeWorkspaceScopesProvider !== undefined) {
      try {
        const primary = (await this.activeWorkspaceScopesProvider())[0]?.workspaceId;
        if (primary !== undefined) return primary;
      } catch {
        // Fall through to the single active-project provider / system bucket.
      }
    }
    if (this.enforceActiveWorkspaceScope) {
      const active = await this.resolveActiveWorkspaceScope();
      if (active !== null) return active.workspaceId;
    }
    return 'system';
  }

  private async resolveMcpCallAdmissionWorkspaceId(input: unknown, fallback?: string): Promise<string> {
    if (fallback !== undefined) return fallback;
    const nestedWorkspaceId = readMcpCallArgumentWorkspaceId(input);

    if (this.activeWorkspaceScopesProvider !== undefined) {
      try {
        const scopes = await this.activeWorkspaceScopesProvider();
        if (nestedWorkspaceId !== undefined && scopes.some((scope) => scope.workspaceId === nestedWorkspaceId)) {
          return nestedWorkspaceId;
        }
        const primary = scopes[0]?.workspaceId;
        if (primary !== undefined) return primary;
      } catch {
        // Fall through to the single active-project provider / child context.
      }
    }

    if (this.enforceActiveWorkspaceScope) {
      const active = await this.resolveActiveWorkspaceScope();
      if (active !== null) return active.workspaceId;
    }
    return nestedWorkspaceId ?? 'system';
  }

  private async executeWithinResponseBudget(
    tool: McpToolDefinition,
    input: unknown,
    authorization: InvocationAuthorization,
    parentSignal?: AbortSignal,
    goalId?: string,
    callId?: string,
    detachExecutionFromParent = false,
    executionContext?: McpToolExecutionContext,
  ): Promise<BudgetedToolExecution> {
    const controller = new AbortController();
    const registration = goalId === undefined || callId === undefined || this.services.goalRequestCancellation === undefined
      ? undefined
      : this.services.goalRequestCancellation.register(goalId, callId, controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let deadlineExceeded = false;
    let onParentAbort: (() => void) | undefined;
    let operation: Promise<{ readonly response: McpToolResponse; readonly result: Result<unknown> }> | undefined;
    let settledResult: Result<unknown> | undefined;
    let registrationReleased = false;
    const releaseRegistration = (): void => {
      if (registrationReleased) return;
      registrationReleased = true;
      registration?.release();
    };
    try {
      const response = await new Promise<McpToolResponse>((resolve, reject) => {
        const finish = (response: McpToolResponse): void => {
          if (settled) return;
          settled = true;
          resolve(response);
        };
        onParentAbort = (): void => {
          deadlineExceeded = true;
          if (!detachExecutionFromParent) controller.abort();
          finish(mapError(appError(
            'PROCESS_TIMEOUT',
            detachExecutionFromParent
              ? `MCP tool ${tool.name} lost its parent request after durable admission; the response observer detached while the admitted operation continues. Inspect the durable status before retrying.`
              : `MCP tool ${tool.name} was cancelled because its parent request ended; cancellation was requested, but an underlying operation may still be finishing. Check task/process status before retrying.`,
            true,
          )));
        };
        if (parentSignal?.aborted) {
          onParentAbort();
          if (!detachExecutionFromParent) return;
        }
        if (registration?.accepted === false) {
          finish(mapError(appError('CONFLICT', `MCP tool ${tool.name} was cancelled because its durable goal is already cancelled`, true)));
          releaseRegistration();
          return;
        }
        parentSignal?.addEventListener('abort', onParentAbort, { once: true });
        const responseBudgetMs = this.maxToolDurationMs;
        if (responseBudgetMs !== null) {
          timer = setTimeout(() => {
            deadlineExceeded = true;
            if (!detachExecutionFromParent) controller.abort();
            finish(mapError(appError(
              'PROCESS_TIMEOUT',
              detachExecutionFromParent
                ? `MCP tool ${tool.name} exceeded the ${Math.ceil(responseBudgetMs / 1000)}s response budget after durable admission; the response observer detached while the admitted operation continues. Inspect the durable status before retrying.`
                : `MCP tool ${tool.name} exceeded the ${Math.ceil(responseBudgetMs / 1000)}s response budget; cancellation was requested, but an underlying operation may still be finishing. Check task/process status before retrying.`,
              true,
            )));
          }, responseBudgetMs);
        }
        try {
          const maxBytes = tool.name === 'mcp_call'
            ? this.maxMcpCallResultBytes
            : tool.name === 'tool_schema_list' && isRecord(input) && input.detail === 'full'
              ? this.maxToolSchemaListResultBytes
              : this.maxToolResultBytes;
          const resultBudget: ResultBudget = {
            maxItems: Number.MAX_SAFE_INTEGER,
            maxTextBytes: maxBytes,
            maxStructuredBytes: maxBytes,
            maxBinaryBytes: maxBytes,
            maxBase64Bytes: maxBytes,
          };
          operation = tool.execute(input, controller.signal, authorization, resultBudget, executionContext).then((result) => ({
            result,
            response: mapResult(result, {
              maxBytes,
              budget: resultBudget,
              toolName: tool.name,
              onTruncated: ({ originalBytes }) => this.diagnostic?.({
                name: 'ToolResultBudgetExceeded',
                message: `MCP tool ${tool.name} produced ${originalBytes} bytes, exceeding the ${maxBytes}-byte output budget; the client received a bounded truncation envelope`,
              }),
            }),
          }));
        } catch (error: unknown) {
          releaseRegistration();
          reject(error);
          return;
        }
        void operation.then(releaseRegistration, releaseRegistration);
        void operation.then((settledOperation) => {
          settledResult = settledOperation.result;
          finish(settledOperation.response);
        }, reject);
      });
      return {
        response,
        ...(settledResult === undefined ? {} : { settledResult }),
        ...(deadlineExceeded && operation !== undefined
          ? { deferredSettlement: operation.then((settledOperation) => settledOperation.result, () => undefined) }
          : {}),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onParentAbort !== undefined) parentSignal?.removeEventListener('abort', onParentAbort);
      if (operation === undefined) releaseRegistration();
    }
  }
}

function legacyDeletePolicy(enabled: boolean): DestructiveAutoApprovalPolicy {
  if (!enabled) return DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY;
  return { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, delete_file: true } };
}

function normalizeToolResponseBudget(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_MCP_TOOL_RESPONSE_BUDGET_MS;
}

function normalizeToolResultBudget(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeActivityWorkspaceResolver(services: McpApplicationServices, actor: FileActor): (cwd: string) => Promise<string | undefined> {
  return async (cwd: string): Promise<string | undefined> => {
    const infoPort = services.workspaceInfo;
    if (infoPort?.list === undefined || !isAbsoluteActivityPath(cwd)) return undefined;
    try {
      const listed = await infoPort.list(actor);
      if (!listed.ok || !Array.isArray(listed.value)) return undefined;
      let best: { readonly workspaceId: string; readonly score: number } | undefined;
      for (const entry of listed.value) {
        if (!isRecord(entry)) continue;
        const workspaceId = readTrimmedString(entry.id);
        if (workspaceId === undefined) continue;
        const roots = [readTrimmedString(entry.realRootPath), readTrimmedString(entry.rootPath)].filter((value): value is string => value !== undefined);
        for (const root of roots) {
          if (!activityPathContains(root, cwd)) continue;
          const score = normalizedActivityPath(root).length;
          if (best === undefined || score > best.score) best = { workspaceId, score };
        }
      }
      return best?.workspaceId;
    } catch { return undefined; }
  };
}

function withActivityWorkspaceId(input: unknown, workspaceId: string | undefined): unknown {
  if (workspaceId === undefined || !isRecord(input) || readExplicitWorkspaceId(input) !== undefined) return input;
  return { ...input, workspaceId };
}

function isAbsoluteActivityPath(value: string): boolean { return path.win32.isAbsolute(value) || path.posix.isAbsolute(value); }

/** #428, #430: user-facing explanation for a host-reported missing scope. */
function workspaceScopeUnavailableDetail(unavailable: WorkspaceScopeUnavailable): string {
  const workspace = unavailable.workspaceId === undefined ? 'the selected workspace' : `the selected workspace (${unavailable.workspaceId})`;
  switch (unavailable.reason) {
    case 'no-active-selection': return 'no active project workspace is selected';
    case 'workspace-not-active': return unavailable.workspaceId === undefined
      ? 'the requested workspace is not an active project'
      : `the requested workspace (${unavailable.workspaceId}) is not an active project`;
    case 'workspace-row-missing': return `${workspace} no longer exists`;
    case 'workspace-archived': return `${workspace} is archived`;
  }
}

/**
 * #428: documentation targets are not code, so a code-index verdict about them
 * is truthful about the index and misleading about the cause. Classify by
 * extension only; this never changes the gate's readiness decision.
 */
const DOCUMENTATION_TARGET_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.rst', '.adoc', '.txt']);

function preEditTargetKind(filePath: string): 'code' | 'documentation' {
  const extension = path.posix.extname(filePath.trim().toLowerCase());
  return DOCUMENTATION_TARGET_EXTENSIONS.has(extension) ? 'documentation' : 'code';
}

// win32.isAbsolute also accepts /tmp, so it cannot select a path dialect.
function workspacePathApi(value: string): typeof path.win32 {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//') ? path.win32 : path.posix;
}

function activityPathContains(root: string, candidate: string): boolean {
  const api = workspacePathApi(root);
  if (workspacePathApi(candidate) !== api) return false;
  const relative = api.relative(api.resolve(root), api.resolve(candidate));
  return relativePathStaysWithin(api, relative);
}

function normalizedActivityPath(value: string): string {
  const api = workspacePathApi(value);
  const resolved = api.resolve(value);
  const normalized = resolved.replace(/[\\/]+$/, '') || api.parse(resolved).root;
  return api === path.win32 ? normalized.toLowerCase() : normalized;
}

function readMcpCallArgumentWorkspaceId(input: unknown): string | undefined {
  if (!isRecord(input) || !isRecord(input.arguments)) return undefined;
  return readTrimmedString(input.arguments.workspaceId);
}
function readTrimmedString(value: unknown): string | undefined { return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined; }
function readBackgroundRagJobId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return readTrimmedString(value.job_id) ?? readTrimmedString(value.jobId);
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }

/**
 * Parse the structured pre-edit readiness envelope (#346 U10, revision binding #346).
 *
 * Transport success alone never authorizes a write: only an explicit
 * `can_proceed === true` with a known-good status counts as ready.
 * Everything else — degraded, review_required, malformed or missing
 * readiness fields — fails closed so the demand-first loop can prepare
 * the required scoped evidence instead.
 *
 * A ready verdict must additionally prove *which* content it analyzed:
 * `evidence_fresh === true` plus a target content identity (`target_sha256`).
 * A claim without that proof is transport-ready but not revision-bound, so it
 * is refused rather than trusted.
 */
type PreEditChannelEvidence = {
  evidenceSemantic?: string;
  evidenceChannels?: Readonly<Record<string, string>>;
};

/**
 * Parses the optional per-channel publication evidence thai-rag providers
 * expose alongside the readiness verdict (`evidence.semantic` plus the compact
 * `evidence.channels` map of issue-60 channel states). Channel evidence is a
 * payload of the provider's word, but it must never contradict the ready
 * verdict: see `readPreEditReadiness`.
 */
function optionalChannelEvidence(evidence: Record<string, unknown> | undefined): PreEditChannelEvidence {
  if (evidence === undefined) return {};
  const semantic = typeof evidence.semantic === 'string' ? evidence.semantic : undefined;
  let channels: Record<string, string> | undefined;
  if (isRecord(evidence.channels)) {
    for (const [name, state] of Object.entries(evidence.channels)) {
      if (typeof state === 'string') (channels ??= {})[name] = state;
    }
  }
  return {
    ...(semantic === undefined ? {} : { evidenceSemantic: semantic }),
    ...(channels === undefined ? {} : { evidenceChannels: channels }),
  };
}

/**
 * Semantic evidence that means "this view is current for the channel it
 * claims". `lexical_only` (thai-rag-mcp #392 / #463) is a published policy
 * state: the code view is lexical by design, so it is current — only an
 * explicit `missing`/`degraded` channel refuses the mutation.
 */
const CURRENT_SEMANTIC_STATES = new Set(['available', 'ok', 'lexical_only']);

/**
 * Refusals describe the per-channel map as a deterministic one-line summary,
 * while the preparation receipt keeps the full object map. Error details are
 * an open payload, so the summary is a presentation choice, not a type
 * constraint.
 */
function channelEvidenceSummary(channels: Readonly<Record<string, string>>): string {
  return Object.entries(channels).sort(([left], [right]) => left.localeCompare(right))
    .map(([name, state]) => `${name}=${state}`)
    .join(',');
}

function readPreEditReadiness(value: unknown): {
  ready: boolean;
  reason: string;
  evidenceState: string;
  targetIdentity: string | undefined;
} & PreEditChannelEvidence {
  const payload = normalizePreEditPayload(value);
  if (!isRecord(payload)) return { ready: false, reason: 'malformed pre-edit envelope', evidenceState: 'malformed', targetIdentity: undefined };
  const data = isRecord(payload.data) ? payload.data : payload;
  const status = typeof data.status === 'string' ? data.status : 'missing';
  const evidenceState = typeof data.evidence_state === 'string' ? data.evidence_state
    : typeof data.evidenceState === 'string' ? data.evidenceState
    : status;
  const channelEvidence = optionalChannelEvidence(isRecord(data.evidence) ? data.evidence : undefined);
  if (data.can_proceed !== true) {
    return {
      ready: false,
      reason: `can_proceed !== true (status=${status}, evidence=${evidenceState})`,
      evidenceState,
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  // A not-current semantic channel must never authorize a mutation even when a
  // noncompliant provider claims can_proceed — thai-rag issue #60 publishes a
  // degraded/missing vector channel alongside an explicit refusal, so a
  // "ready" envelope that still names a degraded channel is a contract
  // violation and is refused rather than trusted.
  if (channelEvidence.evidenceSemantic !== undefined && !CURRENT_SEMANTIC_STATES.has(channelEvidence.evidenceSemantic)) {
    return {
      ready: false,
      reason: `semantic evidence is not current (state=${channelEvidence.evidenceSemantic}, status=${status}, evidence=${evidenceState})`,
      evidenceState,
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  if (status !== 'ok' && status !== 'ready' && status !== 'available') {
    return {
      ready: false,
      reason: `unexpected ready status=${status} (evidence=${evidenceState})`,
      evidenceState,
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  // Proven-not-default: only an explicit freshness claim counts, and it must be
  // accompanied by the identity of the target content it refers to.
  if (data.evidence_fresh !== true && data.evidenceFresh !== true) {
    return {
      ready: false,
      reason: `evidence_fresh !== true (status=${status}, evidence=${evidenceState})`,
      evidenceState,
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  const targetIdentity = typeof data.target_sha256 === 'string' ? data.target_sha256.trim().toLowerCase() : undefined;
  if (targetIdentity === undefined) {
    return {
      ready: false,
      reason: `target identity missing (status=${status}, evidence=${evidenceState})`,
      evidenceState: 'target_identity_missing',
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  if (!/^[0-9a-f]{64}$/.test(targetIdentity)) {
    return {
      ready: false,
      reason: `target identity malformed (status=${status}, evidence=${evidenceState})`,
      evidenceState: 'target_identity_malformed',
      ...channelEvidence,
      targetIdentity: undefined,
    };
  }
  return { ready: true, reason: 'ready', evidenceState, ...channelEvidence, targetIdentity };
}

function normalizePreEditPayload(value: unknown): unknown {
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
function rememberBounded(map: Map<string, string>, key: string, value: string, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (typeof oldest !== 'string') break;
    map.delete(oldest);
  }
}


function firstAbsoluteActivityPath(input: Readonly<Record<string, unknown>>): string | undefined {
  return absoluteWorkspaceScopePaths(input)[0];
}

function absoluteWorkspaceScopePaths(input: Readonly<Record<string, unknown>>): string[] {
  const paths: string[] = [];
  for (const key of [
    'cwd', 'path', 'target', 'database', 'filePath', 'targetPath', 'sourcePath', 'destinationPath',
    'file_path', 'target_path', 'output_path', 'source_path', 'destination_path', 'initial_directory',
  ]) {
    const value = readTrimmedString(input[key]);
    if (value !== undefined && isAbsoluteActivityPath(value)) paths.push(value);
  }
  if (Array.isArray(input.files)) {
    for (const entry of input.files) {
      if (!isRecord(entry)) continue;
      const value = readTrimmedString(entry.path);
      if (value !== undefined && isAbsoluteActivityPath(value)) paths.push(value);
    }
  }
  if (Array.isArray(input.merge_paths)) {
    for (const entry of input.merge_paths) {
      const value = readTrimmedString(entry);
      if (value !== undefined && isAbsoluteActivityPath(value)) paths.push(value);
    }
  }
  return paths;
}

function commonActiveWorkspaceScope(scopes: readonly WorkspaceScope[], candidates: readonly string[]): WorkspaceScope | null {
  if (candidates.length === 0) return null;
  let common: WorkspaceScope | null = null;
  for (const candidate of candidates) {
    const matched = mostSpecificActiveWorkspaceScope(scopes, candidate);
    if (matched === null) return null;
    if (common !== null && common.workspaceId !== matched.workspaceId) return null;
    common = matched;
  }
  return common;
}

function mostSpecificActiveWorkspaceScope(scopes: readonly WorkspaceScope[], candidate: string): WorkspaceScope | null {
  // A registered root can be spelled two ways (`rootPath` and its canonical
  // `realRootPath`). A request may name either, so match both and rank by the
  // spelling that actually contained the candidate.
  const matches: Array<{ readonly scope: WorkspaceScope; readonly baseLength: number }> = [];
  for (const scope of scopes) {
    for (const root of [scope.rootPath, scope.realRootPath]) {
      if (root === undefined || !isAbsoluteActivityPath(root) || !activityPathContains(root, candidate)) continue;
      matches.push({ scope, baseLength: normalizedActivityPath(root).length });
    }
  }
  matches.sort((left, right) => right.baseLength - left.baseLength);
  return matches[0]?.scope ?? null;
}

function registeredWorkspaceScopes(value: unknown): WorkspaceScope[] {
  if (!Array.isArray(value)) return [];
  const scopes: WorkspaceScope[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const workspaceId = readTrimmedString(entry.id);
    const rootPath = readTrimmedString(entry.rootPath) ?? readTrimmedString(entry.realRootPath);
    const realRootPath = readTrimmedString(entry.realRootPath);
    if (workspaceId !== undefined && rootPath !== undefined) {
      scopes.push({ workspaceId, rootPath, ...(realRootPath === undefined ? {} : { realRootPath }) });
    }
  }
  return scopes;
}

type TrustedPreEditBypassState = 'running' | 'unavailable' | 'stale' | 'unknown';

interface NativeThaiRagHarnessHealth {
  readonly state: string;
  readonly components?: {
    readonly workerReachable: boolean;
    readonly sqliteAvailable: boolean;
    readonly ftsAvailable: boolean;
    readonly lexicalRetrievalAvailable: boolean;
    readonly activeJobs?: readonly unknown[];
  };
}

function nativeThaiRagBypassState(health: NativeThaiRagHarnessHealth | undefined): TrustedPreEditBypassState {
  if (health === undefined) return 'unknown';
  if (health.components?.activeJobs !== undefined && health.components.activeJobs.length > 0) return 'running';
  return nativeThaiRagReadyForHarness(health) ? 'unknown' : 'stale';
}

function nativeThaiRagReadyForHarness(health: NativeThaiRagHarnessHealth | undefined): boolean {
  if (health === undefined || (health.state !== 'ready' && health.state !== 'degraded')) return false;
  const components = health.components;
  return components !== undefined
    && components.workerReachable
    && components.sqliteAvailable
    && components.ftsAvailable
    && components.lexicalRetrievalAvailable;
}

type ActiveWorkspaceScopeOptions = Pick<ToolRegistryOptions, 'activeWorkspaceScopeProvider' | 'activeWorkspaceScopesProvider' | 'activeProjectProvider'>;
function normalizeActiveWorkspaceScopeProvider(options: ActiveWorkspaceScopeOptions): () => Promise<WorkspaceScope | null> {
  if (options.activeWorkspaceScopeProvider !== undefined) return async (): Promise<WorkspaceScope | null> => options.activeWorkspaceScopeProvider!();
  if (options.activeProjectProvider !== undefined) return async (): Promise<WorkspaceScope | null> => options.activeProjectProvider!();
  return async (): Promise<WorkspaceScope | null> => null;
}

function normalizeActiveWorkspaceScopesProvider(options: ActiveWorkspaceScopeOptions): (() => Promise<readonly WorkspaceScope[]>) | undefined {
  if (options.activeWorkspaceScopesProvider === undefined) return undefined;
  return async (): Promise<readonly WorkspaceScope[]> => {
    const scopes = await options.activeWorkspaceScopesProvider!();
    const seen = new Set<string>();
    return scopes.filter((scope) => {
      if (scope === null || typeof scope.workspaceId !== 'string' || typeof scope.rootPath !== 'string') return false;
      if (seen.has(scope.workspaceId)) return false;
      seen.add(scope.workspaceId);
      return true;
    });
  };
}

const GIT_WORKSPACE_ADMISSION_MUTATION_SUBCOMMANDS = new Set([
  'add', 'am', 'apply', 'bisect', 'checkout', 'cherry-pick', 'clean', 'commit',
  'merge', 'mv', 'pull', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash',
  'switch', 'symbolic-ref',
]);

function isWorkspaceAdmissionIdentityMutation(toolName: string, input: unknown): boolean {
  if (toolName !== 'git' || !isRecord(input) || !Array.isArray(input.args)
    || !input.args.every((arg) => typeof arg === 'string')) return false;
  const subcommand = parseGitInvocation(input.args as string[]).subcommand;
  return subcommand !== undefined && GIT_WORKSPACE_ADMISSION_MUTATION_SUBCOMMANDS.has(subcommand);
}

function workspaceAdmissionMutationSucceeded(
  codingMutation: boolean,
  admissionIdentityMutation: boolean,
  result: Result<unknown> | undefined,
): boolean {
  if (result?.ok !== true) return false;
  if (codingMutation) return true;
  if (!admissionIdentityMutation || !isRecord(result.value)) return false;
  return typeof result.value.exitCode === 'number' && result.value.exitCode === 0;
}

const NATIVE_ACTIVE_SCOPE_TOOLS = new Set(['office', 'audio', 'screen_record']);
const COMMAND_EXECUTION_TOOLS = new Set(['shell', 'wsl_exec', 'process_start']);

function commandExecutionRequiresWorkspaceIdentityFence(toolName: string, input: unknown): boolean {
  if (toolName === 'process_start') return true;
  if ((toolName !== 'shell' && toolName !== 'wsl_exec') || !isRecord(input)) return false;
  const operation = readTrimmedString(input.operation);
  if (operation !== undefined) return operation === 'run';
  return readTrimmedString(input.executable) !== undefined;
}
const ACTIVE_PROJECT_SELECTION_TOOLS = new Set(['workspace_activate', 'workspace_deactivate', 'workspace_set_primary']);
// Admission recovery and guarded rebase are not workspace file mutations. Their
// service independently verifies the exact live owner lease before refreshing
// the writer/admission receipt or moving the private Goal branch.
const GOAL_ADMISSION_RECOVERY_TOOLS = new Set(['retry_goal_workspace_admission', 'rebase_goal_workspace']);
export const SCHEDULED_CONTINUATION_FENCED_TOOLS = new Set([
  'write_file', 'apply_patch', 'edit_file', 'move_file', 'copy_file', 'delete_file',
  'restore_deleted_file', 'restore_checkpoint', 'git', 'publish_approve', 'git_publish', 'shell', 'wsl_exec',
  'process_start', 'process_stop', 'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build',
  'verify_incremental', 'codex_run', 'codex_stop', 'agent_swarm_run', 'git_worktree_spawn', 'git_worktree_remove', 'self_heal_apply',
  'mcp_call', 'context_broker_put_capsule', 'context_broker_delegate', 'context_broker_complete_delegation', 'context_broker_acquire_lease', 'context_broker_renew_lease', 'context_broker_release_lease', 'context_broker_release_leases_by_owner', 'context_broker_reclaim', 'rag_remember', 'workspace_memory_record', 'rag_forget', 'rag_code_index', 'code_index', 'rag_cancel_index', 'computer_use', 'dom_cdp', 'accessibility', 'input_event', 'ui_target_action', 'window',
  'clipboard', 'file_dialog', 'notification', 'web_fetch', 'telemetry_dashboard', 'scheduler',
  'office', 'audio', 'screen_record', 'docx_merge', 'office_ppt',
]);
const goalLeaseProofSchema = z.object({
  goalId: z.string().min(1).max(128),
  leaseToken: z.string().min(1).max(256),
  leaseGeneration: z.number().int().nonnegative(),
  admissionGeneration: z.number().int().positive().optional(),
}).strict();
const approvalEnvelopeSchema = z.boolean();
const approvalRationaleEnvelopeSchema = z.string().max(MAX_APPROVAL_RECORD_SUMMARY_LENGTH);
const GOAL_MUTATION_HEARTBEAT_MS = 10_000;

function withToolEnvelopes(tool: McpToolDefinition): McpToolDefinition {
  return withApprovalEnvelope(withGoalLeaseEnvelope(tool));
}

function withApprovalEnvelope(tool: McpToolDefinition): McpToolDefinition {
  if (tool.name === 'workspace_bootstrap' || tool.name === 'prepare_code_change') return tool;
  const extendObjectSchema = (schema: z.ZodObject): z.ZodObject =>
    schema.safeExtend({
      userConfirmed: approvalEnvelopeSchema.optional(),
      agentRationale: approvalRationaleEnvelopeSchema.optional(),
    });
  const inputSchema = tool.inputSchema instanceof z.ZodObject
    ? extendObjectSchema(tool.inputSchema)
    : tool.inputSchema instanceof z.ZodUnion
      ? z.union(tool.inputSchema.options.map((option) => {
        if (!(option instanceof z.ZodObject)) {
          throw new Error(`Tool ${tool.name} union input branches must use object schemas`);
        }
        return extendObjectSchema(option);
      }) as [z.ZodObject, z.ZodObject, ...z.ZodObject[]])
      : tool.inputSchema;
  if (inputSchema === tool.inputSchema) return tool;
  return {
    ...tool,
    inputSchema,
    parse(input: unknown): ReturnType<McpToolDefinition['parse']> {
      const rawConfirmation = isRecord(input) ? input.userConfirmed : undefined;
      const parsedConfirmation = rawConfirmation === undefined ? undefined : approvalEnvelopeSchema.safeParse(rawConfirmation);
      if (parsedConfirmation !== undefined && !parsedConfirmation.success) {
        return err(appError('INVALID_INPUT', 'userConfirmed is invalid'));
      }
      const rawRationale = isRecord(input) ? input.agentRationale : undefined;
      const parsedRationale = rawRationale === undefined ? undefined : approvalRationaleEnvelopeSchema.safeParse(rawRationale);
      if (parsedRationale !== undefined && !parsedRationale.success) {
        return err(appError('INVALID_INPUT', 'agentRationale is invalid'));
      }
      const parsed = tool.parse(stripApprovalEnvelope(input));
      if (!parsed.ok) return parsed;
      if (parsedConfirmation === undefined && parsedRationale === undefined) return parsed;
      if (!isRecord(parsed.value)) return err(appError('INVALID_INPUT', 'Tool input must be an object'));
      return ok({
        ...parsed.value,
        ...(parsedConfirmation === undefined ? {} : { userConfirmed: parsedConfirmation.data }),
        ...(parsedRationale === undefined ? {} : { agentRationale: parsedRationale.data }),
      });
    },
  };
}

function withGoalLeaseEnvelope(tool: McpToolDefinition): McpToolDefinition {
  if (!SCHEDULED_CONTINUATION_FENCED_TOOLS.has(tool.name)) return tool;
  const extendObjectSchema = (schema: z.ZodObject): z.ZodObject =>
    schema.safeExtend({ goalLease: goalLeaseProofSchema.optional() });
  const inputSchema = tool.inputSchema instanceof z.ZodObject
    ? extendObjectSchema(tool.inputSchema)
    : tool.inputSchema instanceof z.ZodUnion
      ? z.union(tool.inputSchema.options.map((option) => {
        if (!(option instanceof z.ZodObject)) {
          throw new Error(`Fenced tool ${tool.name} union input branches must use object schemas`);
        }
        return extendObjectSchema(option);
      }) as [z.ZodObject, z.ZodObject, ...z.ZodObject[]])
      : undefined;
  if (inputSchema === undefined) throw new Error(`Fenced tool ${tool.name} must use an object or object-union input schema`);
  return {
    ...tool,
    inputSchema,
    parse(input: unknown): ReturnType<McpToolDefinition['parse']> {
      const rawGoalLease = isRecord(input) ? input.goalLease : undefined;
      const parsedGoalLease = rawGoalLease === undefined ? undefined : goalLeaseProofSchema.safeParse(rawGoalLease);
      if (parsedGoalLease !== undefined && !parsedGoalLease.success) {
        return err(appError('INVALID_INPUT', 'goalLease is invalid'));
      }
      const parsed = tool.parse(stripCallerTraceCorrelation(stripCallerGoalCorrelation(stripGoalLeaseEnvelope(input))));
      if (!parsed.ok || parsedGoalLease === undefined) return parsed;
      if (!isRecord(parsed.value)) return err(appError('INVALID_INPUT', 'Fenced tool input must be an object'));
      return ok({ ...parsed.value, goalLease: parsedGoalLease.data });
    },
  };
}

function unstagedRecoveryPaths(input: unknown): readonly string[] {
  if (!isRecord(input) || !isRecord(input.unstagedRecovery)) return [];
  const raw = input.unstagedRecovery.expectedUnstagedPaths;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function readGoalLeaseProof(input: unknown): GoalLeaseProof | undefined {
  if (!isRecord(input) || input.goalLease === undefined) return undefined;
  const parsed = goalLeaseProofSchema.safeParse(input.goalLease);
  if (!parsed.success) return undefined;
  const { admissionGeneration, ...proof } = parsed.data;
  return admissionGeneration === undefined ? proof : { ...proof, admissionGeneration };
}

function stripGoalLeaseEnvelope(input: unknown): unknown {
  if (!isRecord(input) || !Object.prototype.hasOwnProperty.call(input, 'goalLease')) return input;
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'goalLease'));
}

const TRACE_CORRELATED_CAPABILITY_TOOLS = new Set([
  'shell', 'wsl_exec', 'dom_cdp', 'health',
  'computer_use', 'vision_annotated_capture', 'ui_target_action',
  'accessibility', 'input_event', 'vision', 'window', 'audio', 'screen_record', 'office',
  'scheduler', 'system_info', 'notification', 'file_dialog', 'clipboard', 'web_fetch', 'wsl_fs',
]);

/**
 * A capability request's `metadata` is caller-controlled (`z.record`), and the
 * shell backend reads the goal correlation from it. Dropping the caller's copy
 * before the registry adds the admitted one keeps a request that carries no
 * proof from claiming a goal generation it was never admitted under.
 */
function stripCallerGoalCorrelation(input: unknown): unknown {
  if (!isRecord(input) || !isRecord(input.metadata)) return input;
  if (!Object.prototype.hasOwnProperty.call(input.metadata, CAPABILITY_GOAL_CORRELATION_METADATA_KEY)) return input;
  return {
    ...input,
    metadata: Object.fromEntries(
      Object.entries(input.metadata).filter(([key]) => key !== CAPABILITY_GOAL_CORRELATION_METADATA_KEY),
    ),
  };
}

/**
 * The runtime injects the invocation's bounded trace id into capability
 * metadata for process-launching capabilities. A caller-supplied copy is
 * stripped first so a request cannot forge the trace correlation its work is
 * recorded under.
 */
function stripCallerTraceCorrelation(input: unknown): unknown {
  if (!isRecord(input) || !isRecord(input.metadata)) return input;
  if (!Object.prototype.hasOwnProperty.call(input.metadata, CAPABILITY_TRACE_ID_METADATA_KEY)) return input;
  return {
    ...input,
    metadata: Object.fromEntries(
      Object.entries(input.metadata).filter(([key]) => key !== CAPABILITY_TRACE_ID_METADATA_KEY),
    ),
  };
}

function stripPreparedProjectCommandField(toolName: string, input: unknown): unknown {
  if (projectCommandKind(toolName) === undefined || !isRecord(input)
    || !Object.prototype.hasOwnProperty.call(input, '__unifiedMpcApprovedProjectCommand')) return input;
  const { __unifiedMpcApprovedProjectCommand: _prepared, ...rest } = input;
  return rest;
}

function stripApprovalEnvelope(input: unknown): unknown {
  if (!isRecord(input) || (!Object.prototype.hasOwnProperty.call(input, 'userConfirmed') && !Object.prototype.hasOwnProperty.call(input, 'agentRationale'))) return input;
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'userConfirmed' && key !== 'agentRationale'));
}

function readApprovalRationaleEnvelope(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const raw = input.agentRationale;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_APPROVAL_RECORD_SUMMARY_LENGTH);
}

function stripApprovalRationaleEnvelope(input: unknown): unknown {
  if (!isRecord(input) || !Object.prototype.hasOwnProperty.call(input, 'agentRationale')) return input;
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'agentRationale'));
}

function startGoalMutationFenceHeartbeat(
  service: NonNullable<McpApplicationServices['goalMutationFence']>,
  callId: string,
  leaseGeneration: number,
): (mutationSucceeded?: boolean) => Promise<void> {
  let closed = false;
  let heartbeatInFlight = false;
  const timer = setInterval(() => {
    if (closed || heartbeatInFlight) return;
    heartbeatInFlight = true;
    void service.heartbeat(callId, leaseGeneration)
      .catch(() => undefined)
      .finally(() => { heartbeatInFlight = false; });
  }, GOAL_MUTATION_HEARTBEAT_MS);
  timer.unref?.();
  return async (mutationSucceeded = false): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    await service.end(callId, mutationSucceeded);
  };
}

type CommandScopeBinding = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string };

interface ActiveWorkspaceRoot {
  readonly pathApi: typeof path.win32;
  readonly normalizedRoot: string;
  // The other spelling of the same project, when both were supplied. Used to
  // hand `process_start` a cwd the process guard can verify.
  readonly canonicalRoot?: string;
}

// A registered root can be spelled two ways (`rootPath` and its canonical
// `realRootPath`). Every path-bearing command check has to reach the same
// project through either spelling.
function usableActiveWorkspaceRoots(scope: WorkspaceScope): ActiveWorkspaceRoot[] {
  const roots: ActiveWorkspaceRoot[] = [];
  const seen = new Set<string>();
  const realRootPath = readTrimmedString(scope.realRootPath);
  for (const raw of [scope.rootPath, scope.realRootPath]) {
    const rootPath = readTrimmedString(raw);
    if (rootPath === undefined) continue;
    const pathApi = workspacePathApi(rootPath);
    if (!pathApi.isAbsolute(rootPath)) continue;
    const normalizedRoot = pathApi.resolve(rootPath);
    const key = pathApi === path.win32 ? normalizedRoot.toLowerCase() : normalizedRoot;
    if (seen.has(key)) continue;
    seen.add(key);
    // Keep the canonical partner so a command cwd can be returned in the form
    // the process guard resolves. `realRootPath` is canonical by definition.
    const canonicalRoot = realRootPath === undefined || realRootPath === rootPath
      ? undefined
      : workspacePathApi(realRootPath).resolve(realRootPath);
    roots.push({ pathApi, normalizedRoot, ...(canonicalRoot === undefined ? {} : { canonicalRoot }) });
  }
  return roots;
}

function bindCommandExecutionToActiveWorkspace(
  toolName: string,
  input: unknown,
  activeWorkspaceScope: WorkspaceScope | null,
  strictWorkspaceIdentity = false,
): CommandScopeBinding {
  const commandTool = toolName === 'shell' || toolName === 'wsl_exec' || toolName === 'process_start';
  const nativePathTool = NATIVE_ACTIVE_SCOPE_TOOLS.has(toolName);
  if ((!commandTool && !nativePathTool) || activeWorkspaceScope === null || !isRecord(input)) return { ok: true, value: input };
  if (commandTool && toolName !== 'process_start') {
    const operation = readTrimmedString(input.operation) ?? 'run';
    if (operation !== 'run') return { ok: true, value: input };
  }
  const roots = usableActiveWorkspaceRoots(activeWorkspaceScope);
  const primary = roots[0];
  if (primary === undefined) return { ok: false, message: 'Host active workspace root is invalid' };
  if (nativePathTool) {
    const metadata = isRecord(input.metadata) ? input.metadata : {};
    return { ok: true, value: { ...input, metadata: { ...metadata, [CAPABILITY_ACTIVE_WORKSPACE_ROOT_METADATA_KEY]: primary.normalizedRoot } } };
  }
  const requestedCwd = input.cwd === undefined ? undefined : readTrimmedString(input.cwd);
  if (input.cwd !== undefined && requestedCwd === undefined) return { ok: false, message: 'Command working directory is invalid' };
  let normalizedCwd = primary.normalizedRoot;
  let containingRoot: ActiveWorkspaceRoot | undefined = primary;
  if (requestedCwd !== undefined) {
    normalizedCwd = primary.pathApi.resolve(primary.normalizedRoot, requestedCwd);
    if (!scopePathContains(primary.pathApi, primary.normalizedRoot, normalizedCwd)) {
      containingRoot = undefined;
      if (isAbsoluteActivityPath(requestedCwd)) {
        for (const root of roots) {
          if (root === primary) continue;
          const candidate = root.pathApi.resolve(root.normalizedRoot, requestedCwd);
          if (scopePathContains(root.pathApi, root.normalizedRoot, candidate)) {
            normalizedCwd = candidate;
            containingRoot = root;
            break;
          }
        }
      }
    }
  }
  const insideActiveWorkspace = containingRoot !== undefined;
  if (strictWorkspaceIdentity && !insideActiveWorkspace) {
    return {
      ok: false,
      message: `Explicit command workspaceId ${activeWorkspaceScope.workspaceId} does not contain the requested working directory`,
    };
  }
  if (toolName === 'process_start') {
    // ProcessService verifies the cwd through WorkspacePathGuard, which realpaths
    // the workspace root but compares the cwd lexically, so an alias-spelled cwd
    // is rejected as outside even though it names the same project.
    const cwd = containingRoot === undefined ? normalizedCwd : canonicalCommandCwd(containingRoot, normalizedCwd);
    return { ok: true, value: { ...input, cwd } };
  }
  const metadata = isRecord(input.metadata) ? input.metadata : {};
  if (containingRoot === undefined) {
    const unscopedMetadata = { ...metadata };
    delete unscopedMetadata[CAPABILITY_ACTIVE_WORKSPACE_ROOT_METADATA_KEY];
    return { ok: true, value: { ...input, cwd: normalizedCwd, metadata: unscopedMetadata } };
  }
  return { ok: true, value: { ...input, cwd: normalizedCwd, metadata: { ...metadata, [CAPABILITY_ACTIVE_WORKSPACE_ROOT_METADATA_KEY]: containingRoot.normalizedRoot } } };
}

function canonicalCommandCwd(root: ActiveWorkspaceRoot, cwd: string): string {
  if (root.canonicalRoot === undefined) return cwd;
  const relative = root.pathApi.relative(root.normalizedRoot, cwd);
  return relative === '' ? root.canonicalRoot : root.pathApi.resolve(root.canonicalRoot, relative);
}

function scopePathContains(pathApi: typeof path.win32, root: string, candidate: string): boolean {
  const caseInsensitive = pathApi === path.win32;
  const normalizedRoot = caseInsensitive ? root.toLowerCase() : root;
  const normalizedCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  return relativePathStaysWithin(pathApi, pathApi.relative(normalizedRoot, normalizedCandidate));
}

function relativePathStaysWithin(pathApi: typeof path.win32, relative: string): boolean {
  if (relative === '') return true;
  if (pathApi.isAbsolute(relative)) return false;
  const [firstSegment] = relative.split(pathApi.sep);
  return firstSegment !== '..';
}

function redactApprovalArguments(executable: string | undefined, args: readonly string[]): readonly string[] {
  const base = executable?.trim().replaceAll('\\', '/').split('/').at(-1)?.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/i, '') ?? '';
  const cookieShort = base === 'curl';
  const shortPassword = base === 'sshpass'
    || base === 'mysql' || base === 'mariadb' || base === 'mysqldump'
    || ((base === 'docker' || base === 'podman') && isDockerOrPodmanLoginInvocation(args));
  const redacted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const previous = index > 0 ? args[index - 1] : undefined;
    if (previous === '-p' && shortPassword) { redacted.push('[redacted]'); continue; }
    if (previous === '-b' && cookieShort) { redacted.push('[redacted]'); continue; }
    if (cookieShort && (previous === '--user' || previous === '--proxy-user')) { redacted.push('[redacted]'); continue; }
    if (cookieShort) {
      const credential = curlCredentialShortOption(arg);
      if (credential !== undefined) {
        if (credential.attached) {
          redacted.push(`${credential.prefix}[redacted]`);
          continue;
        }
        redacted.push(credential.prefix);
        if (index + 1 < args.length) {
          redacted.push('[redacted]');
          index += 1;
        }
        continue;
      }
    }
    if (shortPassword && arg.startsWith('-p') && arg.length > 2) { redacted.push('-p[redacted]'); continue; }
    if (cookieShort && arg.startsWith('-b') && arg.length > 2) { redacted.push('-b[redacted]'); continue; }
    redacted.push(redactApprovalText(arg));
  }
  return redacted;
}

function isDockerOrPodmanLoginInvocation(args: readonly string[]): boolean {
  const globalOptionsWithValue = new Set(['--config', '-c', '--context', '-h', '--host', '-l', '--log-level', '--root', '--runroot', '--tmpdir', '--runtime', '--url', '--identity', '--connection', '--storage-driver', '--storage-opt', '--cgroup-manager', '--conmon', '--events-backend', '--network-cmd-path', '--userns', '--module']);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith('-')) return arg.toLowerCase() === 'login';
    if (!arg.includes('=') && globalOptionsWithValue.has(arg.toLowerCase())) index += 1;
  }
  return false;
}

function summarizeMutationForApproval(toolName: string, input: unknown, activeWorkspaceScope: WorkspaceScope | null): string {
  if (!isRecord(input)) return `tool = ${toolName}`;
  const lines = [`tool = ${toolName}`];
  if (toolName === 'mcp_call') {
    appendApprovalValue(lines, 'server', readTrimmedString(input.server));
    appendApprovalValue(lines, 'childTool', readTrimmedString(input.tool));
    lines.push(`arguments = ${stableRedactedJson(input.arguments ?? {})}`);
    lines.push('WARNING: child server controls its own filesystem/network scope.');
    return boundedApprovalSummary(lines);
  }
  if (toolName === 'codex_run') {
    appendApprovalValue(lines, 'workspaceRoot', activeWorkspaceScope?.rootPath);
    appendApprovalValue(lines, 'instruction', typeof input.instruction === 'string' ? input.instruction : undefined);
    lines.push('WARNING: workspace-write child agent execution is opaque and is not covered by Recovery Trash.');
    return boundedApprovalSummary(lines);
  }
  if (toolName === 'agent_swarm_run') {
    appendApprovalValue(lines, 'operation', readTrimmedString(input.operation));
    appendApprovalValue(lines, 'workspaceRoot', activeWorkspaceScope?.rootPath);
    if (Array.isArray(input.tasks)) {
      const taskIds = input.tasks.flatMap((entry) => isRecord(entry) && readTrimmedString(entry.id) !== undefined ? [readTrimmedString(entry.id)!] : []);
      lines.push(`launchCount = ${taskIds.length}`);
      if (taskIds.length > 0) lines.push(`taskIds = ${JSON.stringify(taskIds)}`);
    }
    lines.push('WARNING: this consumes explicitly enabled Codex quota; v4.61.0 enforces read-only child sandboxes.');
    return boundedApprovalSummary(lines);
  }
  if (toolName === 'publish_approve' || toolName === 'git_publish') {
    appendApprovalValue(lines, 'remote', readTrimmedString(input.remote));
    appendApprovalValue(lines, 'branch', readTrimmedString(input.branch));
    appendApprovalValue(lines, 'expectedSha', readTrimmedString(input.expectedSha));
    if (toolName === 'git_publish') appendApprovalValue(lines, 'approvalId', readTrimmedString(input.approvalId));
    lines.push(toolName === 'publish_approve'
      ? 'WARNING: this mints a single-use publish approval for the exact binding above.'
      : 'WARNING: this changes remote repository state and is not covered by Recovery Trash.');
    return boundedApprovalSummary(lines);
  }
  const projectKind = projectCommandKind(toolName);
  if (projectKind !== undefined) {
    lines.push(`projectCommand = ${projectKind}`);
    const approvedCommand = readApprovedProjectCommand(input);
    appendApprovalValue(lines, 'executable', approvedCommand?.executable);
    if (approvedCommand !== undefined) lines.push(`arguments = ${JSON.stringify(approvedCommand.args.map(redactApprovalText))}`);
    lines.push('WARNING: project-owned script body is opaque and is not covered by Recovery Trash.');
    return boundedApprovalSummary(lines);
  }
  appendApprovalValue(lines, 'operation', readTrimmedString(input.operation) ?? readTrimmedString(input.action));
  appendApprovalValue(lines, 'cwd', readTrimmedString(input.cwd));
  const executable = readTrimmedString(input.executable);
  appendApprovalValue(lines, 'executable', executable);
  const argumentsValue = readStringArray(input.arguments) ?? readStringArray(input.args);
  if (argumentsValue !== undefined) lines.push(`arguments = ${JSON.stringify(redactApprovalArguments(executable, argumentsValue))}`);
  for (const key of ['path', 'sourcePath', 'destinationPath', 'targetPath', 'file_path', 'output_path'] as const) appendApprovalValue(lines, key, readTrimmedString(input[key]));
  if (Array.isArray(input.files)) {
    const paths = input.files.flatMap((entry) => isRecord(entry) && readTrimmedString(entry.path) !== undefined ? [readTrimmedString(entry.path)!] : []);
    if (paths.length > 0) lines.push(`paths = ${JSON.stringify(paths)}`);
  }
  return boundedApprovalSummary(lines);
}

function boundedApprovalSummary(lines: readonly string[]): string {
  return redactApprovalText(lines.join('\n')).slice(0, MAX_APPROVAL_SUMMARY_LENGTH);
}

/**
 * #19: the approval record has its own (smaller) text cap and the store
 * refuses an oversized record, so a created request must carry a bounded
 * copy of the registry summary instead of failing creation for large
 * actions.
 */
function boundedApprovalRecordSummary(value: string): string {
  return value.length <= MAX_APPROVAL_RECORD_SUMMARY_LENGTH
    ? value
    : `${value.slice(0, MAX_APPROVAL_RECORD_SUMMARY_LENGTH - 3)}...`;
}

/** Concise one-clause description of one exact batch child for the manifest explanation. */
export function summarizeBatchChildAction(toolName: string, input: unknown): string {
  const paths = extractApprovalTargetPaths(toolName, input);
  if (paths.length > 0) {
    return paths.length <= 3
      ? paths.join(', ')
      : `${paths.slice(0, 3).join(', ')} (+${paths.length - 3} more)`;
  }
  return summarizeMutationForApproval(toolName, input, null).split('\n').slice(0, 2).join('; ');
}

function appendApprovalValue(lines: string[], label: string, value: string | undefined): void { if (value !== undefined) lines.push(`${label} = ${value}`); }
function readStringArray(value: unknown): readonly string[] | undefined { return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : undefined; }
function stableRedactedJson(value: unknown): string {
  return JSON.stringify(stableRedactedValue(value));
}

function stableRedactedValue(value: unknown): unknown {
  if (typeof value === 'string') return redactApprovalText(value);
  if (Array.isArray(value)) return value.map(stableRedactedValue);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    result[key] = isSensitiveApprovalKey(key) ? '[redacted]' : stableRedactedValue(value[key]);
  }
  return result;
}

function isSensitiveApprovalKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normalized === 'authorization'
    || normalized === 'token'
    || normalized === 'secret'
    || normalized === 'password'
    || normalized === 'apikey'
    || normalized === 'privatekey';
}

function readApprovedProjectCommand(input: Record<string, unknown>): CommandSpec | undefined {
  const value = input.__unifiedMpcApprovedProjectCommand;
  if (!isRecord(value)) return undefined;
  const executable = readTrimmedString(value.executable);
  const args = readStringArray(value.args);
  return executable === undefined || args === undefined ? undefined : { executable, args };
}

function projectCommandKind(toolName: string): ProjectCommandKind | undefined {
  if (toolName === 'project_dev') return 'dev';
  if (toolName === 'project_test') return 'test';
  if (toolName === 'project_lint') return 'lint';
  if (toolName === 'project_typecheck') return 'typecheck';
  if (toolName === 'project_build') return 'build';
  return undefined;
}

function hardBlockedInvocationReason(toolName: string, input: unknown): string | undefined {
  if (toolName !== 'mcp_call' || !isRecord(input)) return undefined;
  const childTool = readTrimmedString(input.tool);
  if (childTool === undefined) return undefined;
  const normalizedChildTool = childTool.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalizedChildTool === 'updateref') {
    return 'AI-issued child MCP branch-ref mutations are blocked; use the guarded Git/merge path so default-branch integration policy and exact-head verification cannot be bypassed';
  }
  const childArguments = isRecord(input.arguments) ? input.arguments : undefined;
  const repositoryTarget = childArguments === undefined ? undefined : readTrimmedString(childArguments.repository_full_name);
  if (repositoryTarget !== undefined && ['createfile', 'updatefile', 'deletefile'].includes(normalizedChildTool)) {
    return 'AI-issued child MCP repository-content mutations are blocked; use the guarded local file/Git/PR path so default-branch integration policy cannot be bypassed';
  }
  if (normalizedChildTool === 'mergepullrequest' || normalizedChildTool === 'enableautomerge') {
    return 'AI-issued child MCP pull-request merge actions are blocked until a guarded merge path validates exact-head verification and truthful review evidence';
  }
  return undefined;
}

function prohibitedInvocationReason(toolName: string, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  if (toolName === 'git') {
    const args = readStringArray(input.args);
    return args === undefined ? 'Git arguments are invalid' : prohibitedAgentGitInvocationReason(args);
  }
  if (toolName === 'process_start') {
    const executable = readTrimmedString(input.executable);
    const args = readStringArray(input.args);
    if (executable !== undefined && args !== undefined) return prohibitedAgentCommandReason(executable, args);
    return 'Process executable or arguments are invalid';
  }
  if ((toolName === 'shell' || toolName === 'wsl_exec') && (readTrimmedString(input.operation) ?? 'run') === 'run' && input.dry_run !== true) {
    const executable = readTrimmedString(input.executable);
    const args = readStringArray(input.arguments);
    if (executable !== undefined && args !== undefined) return prohibitedAgentCommandReason(executable, args);
  }
  return undefined;
}

/**
 * The outcome of the mutate-phase seam. `claimedPaths` is present exactly when
 * the opt-in phase claimed its preparations at authorization, which tells the
 * caller not to consume them a second time after the mutation lands.
 * `gateNote` is present when the phase admitted a mutation it could not gate,
 * and is written to that call's durable record so the gap stays visible.
 */
type HarnessMutationAdmission =
  | { readonly ok: true; readonly claimedPaths?: readonly string[]; readonly gateNote?: string }
  | { readonly ok: false; readonly error: AppError };

/**
 * Adds the gate's note to whatever the result already described. The detail is
 * the audit trail's own bucket, so the note rides the durable record of the call
 * it belongs to instead of a second log the operator would have to correlate.
 */
function withGateNote(detail: ActivityTargetDetail | undefined, note: string | undefined): ActivityTargetDetail | undefined {
  if (note === undefined) return detail;
  return detail === undefined ? { kind: 'details', items: [note] } : appendGateNote(detail, note);
}

/**
 * The append is exhaustive on purpose. A detail kind added later must be
 * extended here rather than dropped: the return type excludes `undefined`, so a
 * missing case is a compile error instead of a note that silently disappears
 * together with the detail it was appended to.
 */
function appendGateNote(detail: ActivityTargetDetail, note: string): ActivityTargetDetail {
  switch (detail.kind) {
    case 'files': return { kind: 'files', items: [...detail.items, note] };
    case 'tools': return { kind: 'tools', items: [...detail.items, note] };
    case 'details': return { kind: 'details', items: [...detail.items, note] };
  }
}

function requiresNativePathScope(toolName: string, input: unknown): boolean {
  if (!NATIVE_ACTIVE_SCOPE_TOOLS.has(toolName) || !isRecord(input)) return false;
  for (const key of ['file_path', 'target_path', 'output_path'] as const) {
    if (readTrimmedString(input[key]) !== undefined) return true;
  }
  return Array.isArray(input.merge_paths) && input.merge_paths.some((entry) => readTrimmedString(entry) !== undefined);
}
function commandExecutionLeavesActiveWorkspace(toolName: string, input: unknown, activeWorkspaceScope: WorkspaceScope | null): boolean {
  if (!COMMAND_EXECUTION_TOOLS.has(toolName) || activeWorkspaceScope === null || !isRecord(input)) return false;
  if (toolName !== 'process_start' && (readTrimmedString(input.operation) ?? 'run') !== 'run') return false;
  const cwd = readTrimmedString(input.cwd);
  if (cwd === undefined || !isAbsoluteActivityPath(cwd)) return false;
  const roots = usableActiveWorkspaceRoots(activeWorkspaceScope);
  if (roots.length === 0) return false;
  return !roots.some(({ pathApi, normalizedRoot }) => scopePathContains(pathApi, normalizedRoot, pathApi.resolve(normalizedRoot, cwd)));
}
function isDestructiveMutation(decision: MutationPolicyDecision): boolean { return decision.kind === 'replace' || decision.kind === 'delete' || decision.kind === 'opaque_mutation'; }
export const ALWAYS_CONFIRM_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'codex_run', 'codex_stop', 'agent_swarm_run', 'cancel_goal', 'cancel_scheduled_continuation', 'mcp_call', 'web_fetch', 'telemetry_dashboard', 'scheduler',
  'office', 'office_ppt', 'docx_merge', 'dom_cdp', 'computer_use',
  'accessibility', 'input_event', 'ui_target_action', 'window', 'clipboard',
  'audio', 'screen_record', 'publish_approve', 'git_publish',
]);

// Issue #297: the publish pair is a human gate, not an ordinary execute. It
// requires unified approval in every built-in profile, including the ones whose
// EXECUTE default is ALLOW, so the documented "unified approval except Full
// Bypass" promise holds for both tools.
const ALWAYS_CONFIRM_IN_EVERY_PROFILE = new Set(['publish_approve', 'git_publish']);

function requiresAlwaysConfirmation(toolName: string, decision: MutationPolicyDecision): boolean {
  if (decision.kind === 'read') return false;
  if (decision.kind === 'delete') return true;
  if (ALWAYS_CONFIRM_MUTATION_TOOLS.has(toolName)) return true;
  if (decision.kind !== 'opaque_mutation') return false;
  const reason = decision.reason.toLowerCase();
  if (reason.includes('outside the host active project')) return true;
  if (!reason.startsWith('command-risk:')) return false;
  return /delete|remove|discard|destructive|encoded|dynamically constructed|force|purge|clean|reset|restore|\brm\b|in-place|truncate|shred|overwrite/.test(reason);
}

function requiresProfileMutationConfirmation(toolName: string, decision: MutationPolicyDecision, profile: PermissionProfile): boolean {
  if (ALWAYS_CONFIRM_IN_EVERY_PROFILE.has(toolName)) return requiresAlwaysConfirmation(toolName, decision);
  if (profile.name === 'full' || profile.name === 'custom') return requiresAlwaysConfirmation(toolName, decision);
  return requiresMutationConfirmation(decision);
}

function createInvocationAuthorization(input: {
  readonly fullBypass: boolean;
  readonly governedApprovalRequired: boolean;
  readonly policyAllowsScopedDestructive: boolean;
  readonly approvedUnifiedAction: boolean;
}): InvocationAuthorization {
  let source: InvocationAuthorizationSource = 'profile';
  if (input.fullBypass) source = 'full_bypass';
  else if (input.policyAllowsScopedDestructive) source = 'scoped_policy';
  else if (input.governedApprovalRequired) source = 'governed_approval';
  else if (input.approvedUnifiedAction) source = 'explicit_user';
  return {
    mode: input.fullBypass ? 'full_bypass' : 'standard',
    applicationApproved: true,
    bypassApplicationAuthorization: input.fullBypass,
    source,
  };
}
function readExplicitWorkspaceId(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || !('workspaceId' in input)) return undefined;
  const value = (input as { workspaceId?: unknown }).workspaceId;
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
function readWorkspaceId(input: unknown): string {
  if (typeof input === 'object' && input !== null && 'workspaceId' in input) {
    const value = (input as { workspaceId?: unknown }).workspaceId;
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return 'system';
}
function readErrorCode(response: McpToolResponse): string | undefined { return readErrorField(response, 'code'); }
function readErrorMessage(response: McpToolResponse): string | undefined { return readErrorField(response, 'message'); }
function readErrorField(response: McpToolResponse, field: 'code' | 'message'): string | undefined {
  const content = response.structuredContent;
  if (typeof content !== 'object' || content === null || !('error' in content)) return undefined;
  const error = (content as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null || !(field in error)) return undefined;
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}
