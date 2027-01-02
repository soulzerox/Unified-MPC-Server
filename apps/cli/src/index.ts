#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_APPROVAL_OPERATOR_SECRET_LENGTH,
  appError,
  createApprovalOperatorCredential,
  err,
  ok,
  parseApprovalDecisionReply,
  parseApprovalOperatorCredential,
  parseTraceparent,
  isTraceId,
  serializeApprovalOperatorCredential,
  evaluateApprovalOperatorSecret,
  type ApprovalOperatorCredential,
  type ContextBrokerReclaimResult,
  type ContextCapsule,
  type ContextFreshEvidenceResult,
  type ContextLease,
  type ContextReclaimCandidates,
  type ContextSelectionReceipt,
  type DelegatedContextCompletion,
  type DeriveChildCapsuleInput,
  type GoalRuntimeProjection,
  type Result,
} from '@unified-mpc/domain';
import { AuditService, summarizeLegacyExtensionMutations, type LegacyExtensionMutationReport } from '@unified-mpc/audit';
import { CODE_INTELLIGENCE_CAPABILITY_ID } from '@unified-mpc/capabilities';
import {
  deleteStructuralGeneration,
  composeStructuralQueryReport,
  indexStructuralWorkspace,
  planStructuralGenerationRetention,
  runStructuralQuery,
  structuralGenerationId,
  sweepStructuralGenerationRetention,
  type StructuralGeneration,
  type StructuralQueryRequest,
} from '@unified-mpc/code-intelligence';
import { formatCodexDiscoveryError, type CodexDiscoveryResult } from '@unified-mpc/codex';
import { ApprovalRequestService, ContextBrokerService, DoctorService, GoalRuntimeControlPlaneService, WorkspaceSelectionService, combineApprovalLifecycleEventSinks, createApprovalAuditEventSink, createApprovalRuntimeEventSink, createGoalWorktreeRemovalPreviewPort, goalCompletionWorktreeBlockers, type DoctorProbes, type DoctorReport, type WorkspaceSelectionSnapshot } from '@unified-mpc/application';
import {
  advanceRevisionFromGit,
  ArtifactQuarantineStore,
  canonicalRevisionList,
  canonicalStatus,
  CanonicalArtifactStore,
  CanonicalManifestStore,
  CanonicalRefStore,
  DEFAULT_VERIFICATION_HEAVY_ADMISSION_COST,
  expireGcQuarantine,
  GcLeaseStore,
  gcStatus,
  GoalOverlayStore,
  IndexJobLedger,
  logicalSpaceReportFromRoot,
  ProviderGenerationLedger,
  pinCanonicalRevision,
  pruneRevisionManifests,
  repairCanonicalStore,
  RevisionPinRegistry,
  runGcCycle,
  runMaintenanceCycle,
  sharedProcessResourceAdmissionController,
  unpinCanonicalRevision,
  verifyCanonicalStore,
  workspaceLifecycleKind,
  WorkspaceService,
  type CanonicalStatusReport,
  type CanonicalRevisionListReport,
  type CanonicalRevisionPinReport,
  type CanonicalStoreRepairReport,
  type GcCycleReport,
  type GcCycleHeldFence,
  type GcExpireReport,
  type GcStatusReport,
  type GitRevisionAdvanceResult,
  type LogicalSpaceReport,
  type MaintenanceCompactionReport,
  type MaintenanceCycleReport,
  type RevisionPruneReport,
  type StoredArtifact,
  type Workspace,
} from '@unified-mpc/workspace';
import { createStdioMcpRuntime, type StdioMcpRuntime, type StdioMcpRuntimeOptions } from './runtime/stdio-mcp-runtime.js';
import { createGoalWorkspaceCleanupPort, goalWorkspaceCleanupInputs } from './commands/workspace-cleanup-inputs.js';
import { ThaiRagIndexJobStore, type ThaiRagIndexJobListing } from '@unified-mpc/thai-rag';
import { recordPublishCredentialSweep } from './runtime/publish-credential-sweep.js';
import { USER_SETTING_KEYS, resolveDataPath as resolveDataPathFromShared } from '@unified-mpc/shared';
import { assertStorageIdentitySafe, recoverHistoricalStorageIdentity, SecretToolSecretStore, SqliteApprovalRequestRepository, SqliteAuditRepository, SqliteContextBrokerSnapshotRepository, SqliteDatabase, SqliteGoalRepository, SqliteGoalRuntimeEventRepository, SqliteGoalRuntimeSnapshotRepository, SqlitePublishCredentialRepository, SqliteSettingsRepository, SqliteStructuralRecordStore, SqliteWorkspaceJournalRepository, SqliteWorkspaceRepository, type SqlitePhysicalMetrics, type StorageRecoveryResult } from '@unified-mpc/storage';
import { HarnessActivationLedger, ToolRegistry } from '@unified-mpc/mcp-server';
import {
  createLocalExtensionsService,
  EXTENSIONS_SETTINGS_KEY,
  IdeSyncService,
  InstallerService,
  McpLegacyDriftAuditService,
  parseExtensionsSettings,
  PrunerService,
  SkillInventoryAuditService,
  type InstallServerInput,
  type InstallServerResult,
  type InstallSkillInput,
  type InstallSkillResult,
  type McpLegacyDriftReport,
  type PruneServerInput,
  type PruneServerResult,
  type PruneSkillInput,
  type PruneSkillResult,
  type SkillInventoryAuditReport,
  type SyncTarget,
  type ExtensionsService,
} from '@unified-mpc/extensions';
import { createDoctorProbes, formatDoctorReport, resolveOnPath } from './commands/doctor.js';
import { resolveMcpHttpPort } from './commands/mcp-http.js';
import {
  parseInstallSkillArgs,
  parseInstallServerArgs,
  runInstallSkill,
  runInstallServer,
  type InstallSkillCommand,
  type InstallServerCommand,
} from './commands/install.js';
import {
  parsePruneSkillArgs,
  parsePruneServerArgs,
  runPruneSkill,
  runPruneServer,
  type PruneSkillCommand,
  type PruneServerCommand,
} from './commands/prune.js';
import { parseSyncArgs, runSync, type SyncCommand } from './commands/sync.js';
import { parseWebArgs, runWeb, type WebCommand, type WebRunOptions, type WebRunResult } from './commands/web.js';
import { parseToolsArgs, type ToolsCommand, type ToolSummary } from './commands/tools.js';
import {
  APPROVAL_DECISION_CREDENTIAL_UNUSABLE,
  APPROVAL_DECISION_ENROLMENT_REQUIRED,
  APPROVAL_DECISION_SECRET_REFUSED,
  APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY,
  APPROVAL_OPERATOR_CURRENT_PROMPT,
  APPROVAL_OPERATOR_ENROLL_PROMPT,
  APPROVAL_OPERATOR_REPEAT_PROMPT,
  APPROVAL_OPERATOR_SECRET_PROMPT,
  approvalDecisionRefusalMessage,
  approvalDecisionTerminalRefusal,
  confirmApprovalDecisionWithOperatingSystemDialog,
  formatApprovalHistory,
  formatPendingApprovals,
  parseApprovalsArgs,
  processHasInteractiveTerminal,
  readOperatorSecretFromTerminal,
  requestBrokerDecisionWithOperatingSystemDialog,
  requestBrokerOperatorSecretWithOperatingSystemDialog,
  type ApprovalDecisionConfirmationInput,
  type ApprovalsCommand,
  type DecidedApprovalRow,
  type HistoryApprovalRow,
  type PendingApprovalRow,
} from './commands/approvals.js';
import { createApprovalBrokerService, startApprovalBrokerServer } from './commands/approvals-broker.js';
import { parseStorageArgs, type StorageCommand } from './commands/storage.js';
import { runStorageMetricsCommand } from './commands/storage-metrics.js';
import {
  formatIndexRevisionAdvance,
  indexRevisionAdvanceExitCode,
  parseIndexRevisionArgs,
  type IndexRevisionCommand,
} from './commands/index-revision.js';
import {
  formatCanonicalStatus,
  indexStatusExitCode,
  parseIndexStatusArgs,
  type IndexStatusCommand,
} from './commands/index-status.js';
import {
  formatIndexJobList,
  indexJobListExitCode,
  parseIndexJobListArgs,
  type IndexJobListCommand,
} from './commands/index-job-list.js';
import {
  formatCanonicalRevisionList,
  parseIndexRevisionListArgs,
  type IndexRevisionListCommand,
} from './commands/index-revision-list.js';
import {
  formatCanonicalRevisionPin,
  parseIndexRevisionPinArgs,
  type IndexRevisionPinCommand,
} from './commands/index-revision-pin.js';
import {
  formatCanonicalRevisionPrune,
  indexRevisionPruneExitCode,
  parseIndexRevisionPruneArgs,
  type IndexRevisionPruneCommand,
} from './commands/index-revision-prune.js';
import {
  formatCanonicalStoreRepair,
  indexRepairExitCode,
  parseIndexRepairArgs,
  type IndexRepairCommand,
} from './commands/index-repair.js';
import {
  DEFAULT_GC_GRACE_MS,
  formatIndexGc,
  formatIndexMaintenance,
  indexGcExitCode,
  indexMaintenanceExitCode,
  parseIndexGcArgs,
  parseIndexMaintenanceArgs,
  type IndexGcCommand,
  type IndexMaintenanceCommand,
} from './commands/index-gc.js';
import {
  formatIndexGcExpire,
  indexGcExpireExitCode,
  parseIndexGcExpireArgs,
  type IndexGcExpireCommand,
} from './commands/index-gc-expire.js';
import {
  formatIndexGcStatus,
  indexGcStatusExitCode,
  parseIndexGcStatusArgs,
  type IndexGcStatusCommand,
} from './commands/index-gc-status.js';
import {
  contextBrokerCompleteDelegationJson,
  contextBrokerDelegateJson,
  contextBrokerDelegationExitCode,
  contextBrokerFreshEvidenceExitCode,
  contextBrokerFreshEvidenceJson,
  contextBrokerLineageExitCode,
  contextBrokerLineageJson,
  contextBrokerLeaseExitCode,
  contextBrokerLeaseJson,
  contextBrokerPutCapsuleExitCode,
  contextBrokerPutCapsuleJson,
  contextBrokerSelectEvidenceExitCode,
  contextBrokerSelectEvidenceJson,
  contextBrokerReclaimExitCode,
  contextBrokerReclaimJson,
  contextBrokerReleaseLeaseJson,
  contextBrokerReleaseLeasesByOwnerJson,
  contextBrokerSnapshotExitCode,
  contextBrokerSnapshotJson,
  EMPTY_CONTEXT_BROKER_SNAPSHOT,
  formatContextBrokerAcquireLease,
  formatContextBrokerCompleteDelegation,
  formatContextBrokerDelegate,
  formatContextBrokerFreshEvidence,
  formatContextBrokerLineage,
  formatContextBrokerPutCapsule,
  formatContextBrokerSelectEvidence,
  formatContextBrokerReclaim,
  formatContextBrokerReleaseLease,
  formatContextBrokerReleaseLeasesByOwner,
  formatContextBrokerRenewLease,
  formatContextBrokerSnapshot,
  parseContextBrokerArgs,
  parseContextBrokerDelegatedResult,
  parseContextBrokerFreshEvidenceFingerprints,
  parseContextBrokerPrimaryCapsule,
  parseContextBrokerSelectEvidenceCandidates,
  type ContextBrokerCommand,
  type ContextBrokerSnapshotView,
} from './commands/context-broker.js';
import {
  formatLogicalSpace,
  indexSpaceExitCode,
  parseIndexSpaceArgs,
  type IndexSpaceCommand,
} from './commands/index-space.js';
import {
  formatSkillInventoryAudit,
  parseSkillAuditArgs,
  skillAuditExitCode,
  type SkillAuditCommand,
} from './commands/skill-audit.js';
import {
  formatMcpLegacyDriftAudit,
  mcpAuditExitCode,
  parseMcpAuditArgs,
  type McpAuditCommand,
} from './commands/mcp-audit.js';
import {
  formatLegacyExtensionMutationAudit,
  parseExtensionsAuditArgs,
  type ExtensionsAuditCommand,
} from './commands/extensions-audit.js';
import { createCanonicalGitSource } from './runtime/canonical-git-source.js';
import { runAdmittedCodeIndex } from './runtime/code-index-admission.js';
import { resolveStructuralIdentity } from './runtime/structural-identity.js';
import { runStructuralImpact } from './runtime/structural-impact.js';
import { runStructuralReview } from './runtime/structural-review.js';
import { parseGateArgs, type GateCheckCommand } from './commands/gate.js';
import { runCloseGate, type CloseGatePorts } from './commands/gate-command.js';
import {
  parsePublishCredentialArgs,
  readPublishCredentialSecret,
  resolveGitPushUrls,
  resolvePublishCredentialDeployment,
  runPublishCredentialCommand,
  type PublishCredentialCommand,
} from './commands/publish-credential.js';
import { createRuntimeAdmissionIdentity, loadBuildProvenance } from './build-provenance.js';
import { unexpectedOption } from './commands/options.js';
import {
  parseCodeImpactArgs,
  parseCodeIndexArgs,
  parseCodeQueryArgs,
  parseCodeRetentionArgs,
  parseCodeReviewArgs,
  parseCodeStatusArgs,
  runCodeCommand,
  type CodeCommand,
  type StructuralDeletionReport,
  type StructuralImpactReport,
  type StructuralIndexReport,
  type StructuralQueryReport,
  type StructuralRetentionReport,
  type StructuralRetentionSweepReport,
  type StructuralReviewReport,
  type StructuralStatusReport,
} from './commands/code-intelligence.js';

export { formatDoctorReport } from './commands/doctor.js';
export { createStdioMcpRuntime, type StdioMcpRuntime } from './runtime/stdio-mcp-runtime.js';
export * from './commands/install.js';
export * from './commands/prune.js';
export * from './commands/sync.js';
export * from './commands/web.js';
export * from './commands/tools.js';
export * from './commands/approvals.js';
export * from './commands/gate.js';
export * from './commands/gate-command.js';
export * from './commands/storage.js';
export * from './commands/index-revision.js';
export * from './commands/index-revision-list.js';
export * from './commands/index-revision-pin.js';
export * from './commands/index-revision-prune.js';
export * from './commands/index-repair.js';
export * from './commands/index-gc.js';
export * from './commands/index-gc-expire.js';
export * from './commands/skill-audit.js';
export * from './commands/mcp-audit.js';
export * from './commands/extensions-audit.js';
export * from './commands/publish-credential.js';

export type CliCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'status' }
  | { readonly kind: 'workspace-add'; readonly rootPath: string }
  | { readonly kind: 'workspace-list' }
  | { readonly kind: 'workspace-active' }
  | { readonly kind: 'workspace-activate'; readonly workspaceReference: string }
  | { readonly kind: 'workspace-deactivate'; readonly workspaceReference: string }
  | { readonly kind: 'workspace-use'; readonly workspaceReference: string }
  | { readonly kind: 'mcp-stdio'; readonly workspaceReference?: string }
  | { readonly kind: 'mcp-http'; readonly workspaceReference?: string }
  | { readonly kind: 'doctor' }
  | { readonly kind: 'codex-doctor' }
  | InstallSkillCommand
  | InstallServerCommand
  | PruneSkillCommand
  | PruneServerCommand
  | SyncCommand
  | StorageCommand
  | IndexRevisionCommand
  | IndexRevisionListCommand
  | IndexRevisionPinCommand
  | IndexRevisionPruneCommand
  | IndexRepairCommand
  | IndexGcCommand
  | IndexMaintenanceCommand
  | IndexGcExpireCommand
  | IndexGcStatusCommand
  | ContextBrokerCommand
  | IndexStatusCommand
  | IndexJobListCommand
  | IndexSpaceCommand
  | CodeCommand
  | SkillAuditCommand
  | McpAuditCommand
  | ExtensionsAuditCommand
  | PublishCredentialCommand
  | WebCommand
  | ToolsCommand
  | ApprovalsCommand
  | GateCheckCommand;

export interface CliServerHandle {
  close(): Promise<void>;
}

export interface CliStatus {
  readonly workspaceCount: number;
}

export interface CliDependencies {
  status(): Promise<CliStatus>;
  workspaceAdd(rootPath: string): Promise<Result<Workspace>>;
  workspaceList(): Promise<readonly Workspace[]>;
  workspaceActive?(): Promise<Result<WorkspaceSelectionSnapshot>>;
  workspaceActivate?(workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>>;
  workspaceDeactivate?(workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>>;
  workspaceUse?(workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>>;
  mcpStdio(workspaceReference?: string): Promise<Result<{ readonly handle: CliServerHandle }>>;
  mcpHttp(workspaceReference?: string): Promise<Result<{ readonly handle: CliServerHandle }>>;
  doctor(): Promise<DoctorReport>;
  codexDoctor(): Promise<Result<CodexDiscoveryResult>>;
  installSkill?(input: InstallSkillInput): Promise<Result<InstallSkillResult>>;
  installServer?(input: InstallServerInput): Promise<Result<InstallServerResult>>;
  pruneSkill?(input: PruneSkillInput): Promise<Result<PruneSkillResult>>;
  pruneServer?(input: PruneServerInput): Promise<Result<PruneServerResult>>;
  sync?(targets?: readonly SyncTarget[], workspaceRoot?: string): Promise<Result<{ readonly updatedFiles: readonly string[] }>>;
  storageRecover?(): Promise<StorageRecoveryResult>;
  storageMetrics?(): Promise<SqlitePhysicalMetrics>;
  indexRevisionAdvance?(input: {
    readonly ref: string;
    readonly repositoryId?: string;
    readonly traceId?: string;
  }): Promise<GitRevisionAdvanceResult>;
  canonicalStatus?(): Promise<CanonicalStatusReport>;
  structuralIndex?(input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralIndexReport>;
  structuralQuery?(input: {
    readonly path: string;
    readonly ref: string;
    readonly request: {
      readonly query: 'symbols' | 'summary' | 'callers' | 'references' | 'heritage' | 'dependents' | 'imports' | 'callees' | 'skeleton';
      readonly name?: string;
      readonly pathPrefix?: string;
      readonly targetPath?: string;
      readonly filePath?: string;
      readonly limit: number;
    };
    readonly traceId?: string;
  }): Promise<StructuralQueryReport>;
  structuralRetentionPlan?(input: {
    readonly path: string;
    readonly ref: string;
    readonly keep: number;
    readonly limit?: number;
    readonly traceId?: string;
  }): Promise<StructuralRetentionReport>;
  structuralStatus?(input: {
    readonly path: string;
    readonly ref: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralStatusReport>;
  structuralGenerationDelete?(input: {
    readonly path: string;
    readonly ref: string;
    readonly generationId: string;
    readonly traceId?: string;
  }): Promise<StructuralDeletionReport>;
  structuralRetentionSweep?(input: {
    readonly keep: number;
    readonly apply: boolean;
    readonly deletePolicyStale?: boolean;
  }): Promise<StructuralRetentionSweepReport>;
  structuralImpact?(input: {
    readonly path: string;
    readonly baseRef: string;
    readonly headRef: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralImpactReport>;
  structuralReview?(input: {
    readonly path: string;
    readonly baseRef: string;
    readonly headRef: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralReviewReport>;
  indexJobList?(input: {
    readonly workspaceId?: string;
    readonly limit?: number;
  }): Promise<ThaiRagIndexJobListing>;
  canonicalLogicalSpace?(): Promise<LogicalSpaceReport>;
  skillAudit?(input: {
    readonly canonicalRoot?: string;
    readonly workspaceRoot?: string;
  }): Promise<Result<SkillInventoryAuditReport>>;
  mcpAudit?(input: {
    readonly workspaceRoot?: string;
  }): Promise<Result<McpLegacyDriftReport>>;
  legacyExtensionAudit?(input: {
    readonly limit?: number;
  }): Promise<Result<LegacyExtensionMutationReport>>;
  canonicalRevisionList?(options?: { readonly limit?: number }): Promise<CanonicalRevisionListReport>;
  canonicalRevisionPin?(input: {
    readonly action: 'pin' | 'unpin';
    readonly manifestId: string;
    readonly note?: string;
  }): Promise<CanonicalRevisionPinReport>;
  indexRevisionPrune?(input: {
    readonly dryRun: boolean;
  }): Promise<RevisionPruneReport>;
  indexRepair?(input: {
    readonly dryRun: boolean;
  }): Promise<CanonicalStoreRepairReport>;
  indexGc?(input: {
    readonly dryRun: boolean;
    readonly graceMs: number;
  }): Promise<GcCycleReport>;
  indexMaintenance?(input: {
    readonly dryRun: boolean;
  }): Promise<MaintenanceCycleReport>;
  indexGcExpire?(input: {
    readonly dryRun: boolean;
  }): Promise<GcExpireReport>;
  indexGcStatus?(): Promise<GcStatusReport>;
  contextBrokerSnapshot?(workspaceId: string): Promise<ContextBrokerSnapshotView>;
  contextBrokerPutCapsule?(workspaceId: string, filePath: string): Promise<ContextCapsule>;
  contextBrokerSelectEvidence?(
    workspaceId: string,
    capsuleId: string,
    filePath: string,
  ): Promise<ContextSelectionReceipt>;
  contextBrokerFreshEvidence?(
    workspaceId: string,
    capsuleId: string,
    filePath: string,
    currentExecutionGeneration?: number,
  ): Promise<ContextFreshEvidenceResult>;
  contextBrokerLineage?(workspaceId: string, capsuleId: string): Promise<readonly ContextCapsule[]>;
  contextBrokerReclaim?(workspaceId: string, candidates: ContextReclaimCandidates): Promise<ContextBrokerReclaimResult>;
  contextBrokerAcquireLease?(workspaceId: string, lease: ContextLease): Promise<ContextLease>;
  contextBrokerRenewLease?(
    workspaceId: string,
    leaseId: string,
    ownerId: string,
    expiresAtMs: number,
  ): Promise<ContextLease>;
  contextBrokerReleaseLease?(workspaceId: string, leaseId: string, ownerId: string): Promise<boolean>;
  contextBrokerReleaseLeasesByOwner?(workspaceId: string, ownerId: string): Promise<number>;
  contextBrokerDelegate?(
    workspaceId: string,
    parentCapsuleId: string,
    input: DeriveChildCapsuleInput,
  ): Promise<ContextCapsule>;
  contextBrokerCompleteDelegation?(
    workspaceId: string,
    parentCapsuleId: string,
    childCapsuleId: string,
    ownerId: string,
    filePath: string,
  ): Promise<DelegatedContextCompletion>;
  publishCredential?(
    command: PublishCredentialCommand,
    write: (text: string) => void,
    writeError: (text: string) => void,
  ): Promise<number>;
  web?(options?: WebRunOptions): Promise<Result<WebRunResult>>;
  approvalsList?(input: {
    readonly workspaceId: string;
    /**
     * Defaults to sweeping past-deadline requests to `expired` first, which is
     * what the `list` inbox wants. The `decide` path passes `false` so a
     * timed-out request is still visible and refused as `expired` instead of
     * vanishing into an `unknown-request` refusal.
     */
    readonly sweepExpired?: boolean;
  }): Promise<Result<readonly PendingApprovalRow[]>>;
  approvalsHistory?(input: { readonly workspaceId: string; readonly limit?: number }): Promise<Result<readonly HistoryApprovalRow[]>>;
  approvalsDecide?(input: { readonly workspaceId: string; readonly reply: string }): Promise<Result<DecidedApprovalRow>>;
  /** Stores the serialized operator credential; refuses instead of overwriting a valid row badly. */
  approvalsEnroll?(serialized: string): Result<void>;
  /** The stored operator credential document, or `null` when nothing is enrolled. */
  approvalsOperatorCredential?(): string | null;
  /**
   * Serve the local approval broker transport until the process is interrupted.
   * It holds the store handle; callers can create and read requests and request
   * a decision bound to an exact id + fingerprint, which is recorded only after
   * the broker-owned operator secret prompt verifies the broker-owned credential
   * and the decision dialog confirms. Resolves when the broker shuts down.
   */
  approvalsBroker?(input: { readonly socketPath: string; readonly groupAccess: boolean }, write: (text: string) => void): Promise<Result<void>>;
  /**
   * Whether this process owns a terminal on standard input. Absent, the real
   * stream decides; the decision gate refuses when it is not a TTY.
   */
  isInteractiveTerminal?(): boolean;
  /** Hidden read of one operator secret. Absent, the terminal itself is prompted. */
  readOperatorSecret?(prompt: string): Promise<Result<string>>;
  /**
   * Native OS dialog gesture confirming the exact pending request before a
   * decision is recorded. Absent, the platform dialog is requested with no
   * controlling-TTY fallback.
   */
  confirmApprovalDecision?(input: ApprovalDecisionConfirmationInput): Promise<Result<void>>;
  toolsList?(): Promise<readonly ToolSummary[]> | readonly ToolSummary[];
  toolsCall?(name: string, args: Record<string, unknown>, traceId?: string): Promise<Result<unknown>>;
  gateCheck?(command: GateCheckCommand): Promise<Result<{ readonly lines: readonly string[]; readonly exitCode: number }>>;
  readonly write?: (text: string) => void;
  readonly writeError?: (text: string) => void;
}

export function parseCliArgs(args: readonly string[]): Result<CliCommand> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') return ok({ kind: 'help' });
  if (args[0] === 'status') {
    return args.length === 1 ? ok({ kind: 'status' }) : unexpectedOption(args[1]!);
  }
  if (args[0] === 'doctor') {
    return args.length === 1 ? ok({ kind: 'doctor' }) : unexpectedOption(args[1]!);
  }
  if (args[0] === 'codex' && args[1] === 'doctor') {
    return args.length === 2 ? ok({ kind: 'codex-doctor' }) : unexpectedOption(args[2]!);
  }
  if (args[0] === 'workspace') return parseWorkspaceArgs(args);
  if (args[0] === 'mcp' && args[1] === 'audit') return parseMcpAuditArgs(args.slice(1));
  if (args[0] === 'extensions') return parseExtensionsAuditArgs(args.slice(1));
  if (args[0] === 'mcp') return parseMcpArgs(args);
  if (args[0] === 'install') return parseInstallArgs(args.slice(1));
  if (args[0] === 'prune') return parsePruneArgs(args.slice(1));
  if (args[0] === 'sync') return parseSyncArgs(args.slice(1));
  if (args[0] === 'storage') return parseStorageArgs(args.slice(1));
  if (args[0] === 'code') {
    if (args[1] === 'index') return parseCodeIndexArgs(args.slice(2));
    if (args[1] === 'query') return parseCodeQueryArgs(args.slice(2));
    if (args[1] === 'impact') return parseCodeImpactArgs(args.slice(2));
    if (args[1] === 'review') return parseCodeReviewArgs(args.slice(2));
    if (args[1] === 'status') return parseCodeStatusArgs(args.slice(2));
    if (args[1] === 'retention') return parseCodeRetentionArgs(args.slice(2));
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc code index|query|impact|review|status|retention ...'));
  }
  if (args[0] === 'index') {
    if (args[1] === 'status') return parseIndexStatusArgs(args.slice(1));
    if (args[1] === 'job') {
      if (args[2] === 'list') return parseIndexJobListArgs(args.slice(1));
      return err(appError('INVALID_INPUT', 'Usage: unified-mpc index job list [--json] [--workspace <id>] [--limit <n>]'));
    }
    if (args[1] === 'maintenance') return parseIndexMaintenanceArgs(args.slice(1));
    if (args[1] === 'repair') return parseIndexRepairArgs(args.slice(1));
    if (args[1] === 'space') return parseIndexSpaceArgs(args.slice(1));
    if (args[1] === 'gc') {
      if (args[2] === 'expire') return parseIndexGcExpireArgs(args.slice(1));
      if (args[2] === 'status') return parseIndexGcStatusArgs(args.slice(1));
      return parseIndexGcArgs(args.slice(1));
    }
    if (args[1] === 'revision') {
      if (args[2] === 'list') return parseIndexRevisionListArgs(args.slice(1));
      if (args[2] === 'pin' || args[2] === 'unpin') return parseIndexRevisionPinArgs(args.slice(1));
      if (args[2] === 'prune') return parseIndexRevisionPruneArgs(args.slice(1));
      if (args[2] === 'advance') return parseIndexRevisionArgs(args.slice(1));
      return err(appError('INVALID_INPUT', 'Usage: unified-mpc index revision list|pin|unpin|prune|advance ...'));
    }
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc index status|space|revision|gc|maintenance|repair ...'));
  }
  if (args[0] === 'publish-credential') return parsePublishCredentialArgs(args.slice(1));
  if (args[0] === 'context-broker') return parseContextBrokerArgs(args.slice(1));
  if (args[0] === 'skill') return parseSkillAuditArgs(args.slice(1));
  if (args[0] === 'web') return parseWebArgs(args.slice(1));
  if (args[0] === 'gate') return parseGateArgs(args.slice(1));
  if (args[0] === 'tools') return parseToolsArgs(args.slice(1));
  if (args[0] === 'approvals') return parseApprovalsArgs(args.slice(1));
  return err(appError('INVALID_INPUT', 'Unknown unified-mpc command'));
}

export async function runCli(args: readonly string[], dependencies: CliDependencies): Promise<number> {
  const parsed = parseCliArgs(args);
  const write = dependencies.write ?? ((text: string): void => { process.stdout.write(`${text}\n`); });
  const writeError = dependencies.writeError ?? ((text: string): void => { process.stderr.write(`${text}\n`); });
  if (!parsed.ok) {
    writeError(parsed.error.message);
    return 2;
  }

  switch (parsed.value.kind) {
    case 'help': {
      write(`Usage: unified-mpc <command> [options]

Commands:
  status                                 Report the registered workspace count
  sync [--targets <t...>]                Synchronize runtime policy rules across IDEs
  install skill <name> <source>          Install an agent skill
  install server <name> ...              Install an executable MCP server
  prune skill <name>                     Prune an installed skill
  prune server <name>                    Prune an installed MCP server
  storage recover                        Recover one unambiguous historical SQLite database safely
  storage metrics [--json]               Report SQLite db/WAL/SHM bytes, page/freelist counts and compaction evidence
  index revision advance [--ref <ref>]   Advance the canonical revision pointer from an exact Git tree
  index revision list [--json]           List stored revision manifests and what still references them
  index revision pin <manifest-id>       Pin a revision with the operator reason
  index revision unpin <manifest-id>     Remove the operator pin from a revision
  index revision prune --dry-run|--apply Plan or apply the prune of unreferenced revisions
  index repair --dry-run|--apply        Plan or remove pins whose revision manifest is missing
  index gc --dry-run                     Plan artifact GC reachability without quarantining
  index gc --apply [--grace <duration>]  Quarantine unreachable artifacts under the GC lease
  index gc expire --dry-run              Plan quarantine expiry and deletion without deleting
  index gc expire --apply                Release due quarantine rows and delete artifacts
  index gc status [--json]               Report the GC lease and quarantine deadlines
  index maintenance --dry-run|--apply    Plan or run one bounded maintenance cycle (--json for the report)
  index status [--json]                  Report canonical store health, refs and blocking state
  index job list [--json]                List durable index jobs with reuse, embedding and failure detail
  index space [--json]                   Report logical canonical-space counts, never physical bytes
  code index [--path <root>] [--ref <ref>] Store one structural generation for a promoted canonical ref
  code query symbols|summary|callers|references|heritage|dependents|imports|callees|skeleton Answer a structural query from a stored generation, pinned
  code impact --base <ref>               Compare two stored generations and report what the change touches
  code review --base <ref>               Report the symbols and leads a review of one change set should inspect
  code status                            List the structural generations this repository has stored
  code retention plan --keep <n>        Plan which stored generations a reference check allows to go
  code retention delete <generation-id> Delete one unreferenced generation, refusing while it is pinned
  code retention sweep --keep <n>        Apply the reference-aware plan to every stored repository
  skill audit [--json]                   Inventory every discoverable Skill copy and its canonical match
  mcp audit [--json]                     Report legacy MCP config copies and canonical drift
  extensions audit [--json] [--limit <n>] Report legacy extension guard outcomes and escape-hatch uses
  publish-credential grant <remote>      Grant a publish credential lease from stdin
  publish-credential revoke <lease>      Revoke a publish credential lease
  publish-credential status <lease>      Show lease expiry and hosts without the secret
  web [--port <p>]                       Start the Local Web Control Plane
  approvals list --workspace <id> [--json]
                                         Show the pending approval requests of one workspace
  approvals history --workspace <id> [--json] [--limit <n>]
                                         Show decided approval requests, newest first, without the frozen action
  approvals decide --workspace <id> --reply "<Approve|Deny> <id>"
                                         Record one human decision exactly as typed; it executes nothing
  approvals enroll                       Enroll or rotate the operator secret that decide requires
  approvals broker --socket <path> [--allow-caller-group]
                                         Serve the local approval broker transport until interrupted
  context-broker snapshot --workspace <id> [--json]
                                         Show one workspace's persisted capsules and leases without mutating them
  context-broker put-capsule --workspace <id> --file <path> [--json]
                                         Store one root primary capsule from a JSON file
  context-broker select-evidence --workspace <id> --capsule <id> --file <path> [--json]
                                         Select bounded evidence for one stored capsule without mutating it
  context-broker fresh-evidence --workspace <id> --capsule <id> --file <path> [--generation <n>] [--json]
                                         Report fresh and stale evidence refs for one stored capsule
  context-broker lineage --workspace <id> --capsule <id> [--json]
                                         Show stored root-first capsule ancestry without mutating state
  context-broker reclaim --workspace <id> [--capsule <id>]... [--evidence-ref <id>]... [--json]
                                         Reclaim unpinned capsules and prune expired leases
  context-broker acquire-lease --workspace <id> --lease <id> --owner <id> --acquired-at-ms <ms> [--expires-at-ms <ms>] [--capsule <id>]... [--evidence-ref <id>]... [--json]
                                         Acquire one idempotent lease pinning capsules or evidence refs
  context-broker renew-lease --workspace <id> --lease <id> --owner <id> --expires-at-ms <ms> [--json]
                                         Extend an active owned lease to a later expiry
  context-broker release-lease --workspace <id> --lease <id> --owner <id> [--json]
                                         Release one owned lease; unknown ids are a no-op
  context-broker release-leases-by-owner --workspace <id> --owner <id> [--json]
                                         Release every stored lease owned by one execution
  context-broker delegate --workspace <id> --parent <id> --capsule <id> --delegation <id> --objective <text> --token-budget <n> [--authority <action>]... [--evidence-ref <id>]... [--json]
                                         Derive and store a narrowed child capsule from a stored parent
  context-broker complete-delegation --workspace <id> --parent <id> --child <id> --owner <id> --file <path> [--json]
                                         Merge a delegated result into the parent and release owner leases
  tools list                             List available downstream MCP tools
  tools call <tool> <args-json>          Call a downstream MCP tool headlessly
  gate check --phase close --workspace <id> [--goal <id>] [--worktree <path>]...
                                         Decide the Workflow Gate close phase and record its receipt
  workspace add <path>                   Register a workspace root
  workspace list                         List registered workspaces
  workspace active                       Show the HTTP/ChatGPT Active Project set
  workspace activate <id-or-path>        Activate a registered project
  workspace deactivate <id-or-path>      Deactivate a registered project
  workspace use <id-or-path>             Activate and make a project Primary
  doctor                                 Run system health checks
  help, --help, -h                       Display this help message`);
      return 0;
    }
    case 'status': {
      const status = await dependencies.status();
      write(`workspaces: ${status.workspaceCount}`);
      return 0;
    }
    case 'workspace-add': {
      const result = await dependencies.workspaceAdd(parsed.value.rootPath);
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`workspace added: ${result.value.id}`);
      return 0;
    }
    case 'workspace-list': {
      const workspaces = await dependencies.workspaceList();
      for (const workspace of workspaces) write(`${workspace.id}\t${workspace.displayName}\t${workspace.rootPath}`);
      if (workspaces.length === 0) write('No workspaces configured');
      return 0;
    }
    case 'workspace-active':
      return runWorkspaceSelectionCommand(dependencies.workspaceActive, undefined, write, writeError);
    case 'workspace-activate':
      return runWorkspaceSelectionCommand(dependencies.workspaceActivate, parsed.value.workspaceReference, write, writeError);
    case 'workspace-deactivate':
      return runWorkspaceSelectionCommand(dependencies.workspaceDeactivate, parsed.value.workspaceReference, write, writeError);
    case 'workspace-use':
      return runWorkspaceSelectionCommand(dependencies.workspaceUse, parsed.value.workspaceReference, write, writeError);
    case 'mcp-stdio':
      return runMcpLaunch(dependencies.mcpStdio, parsed.value.workspaceReference, writeError);
    case 'mcp-http':
      return runMcpLaunch(dependencies.mcpHttp, parsed.value.workspaceReference, writeError);
    case 'doctor': {
      const report = await dependencies.doctor();
      write(formatDoctorReport(report));
      return report.exitCode;
    }
    case 'codex-doctor': {
      const result = await dependencies.codexDoctor();
      if (!result.ok) {
        writeError(formatCodexDiscoveryError(result.error));
        return 1;
      }
      write(result.value.status.installed ? 'Codex available' : 'Codex not installed (optional)');
      return 0;
    }
    case 'storage-recover': {
      if (dependencies.storageRecover === undefined) {
        writeError('Storage recovery service is not available');
        return 1;
      }
      try {
        const result = await dependencies.storageRecover();
        if (result.status === 'not_needed') {
          write('storage recovery not needed');
          return 0;
        }
        write(`storage recovered: ${result.sourcePath ?? 'unknown'} -> ${result.destinationPath}`);
        if (result.provenancePath !== null) write(`provenance: ${result.provenancePath}`);
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'storage-metrics': {
      return runStorageMetricsCommand(
        dependencies.storageMetrics === undefined ? undefined : { metrics: dependencies.storageMetrics },
        parsed.value.json,
        write,
        writeError,
      );
    }
    case 'index-revision-advance': {
      if (dependencies.indexRevisionAdvance === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
        const report = await dependencies.indexRevisionAdvance({
          ref: parsed.value.ref,
          ...(parsed.value.repositoryId === undefined ? {} : { repositoryId: parsed.value.repositoryId }),
          ...(traceId === undefined ? {} : { traceId }),
        });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatIndexRevisionAdvance(report));
        return indexRevisionAdvanceExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-revision-list': {
      if (dependencies.canonicalRevisionList === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.canonicalRevisionList();
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatCanonicalRevisionList(report));
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-revision-pin': {
      if (dependencies.canonicalRevisionPin === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.canonicalRevisionPin({
          action: parsed.value.action,
          manifestId: parsed.value.manifestId,
          ...(parsed.value.note === undefined ? {} : { note: parsed.value.note }),
        });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatCanonicalRevisionPin(report));
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-revision-prune': {
      if (dependencies.indexRevisionPrune === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexRevisionPrune({ dryRun: parsed.value.dryRun });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatCanonicalRevisionPrune(report, parsed.value.dryRun));
        return indexRevisionPruneExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-repair': {
      if (dependencies.indexRepair === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexRepair({ dryRun: parsed.value.dryRun });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatCanonicalStoreRepair(report));
        return indexRepairExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-gc': {
      if (dependencies.indexGc === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexGc({
          dryRun: parsed.value.dryRun,
          graceMs: parsed.value.graceMs,
        });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatIndexGc(report, parsed.value.dryRun));
        return indexGcExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-maintenance': {
      if (dependencies.indexMaintenance === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexMaintenance({ dryRun: parsed.value.dryRun });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatIndexMaintenance(report, parsed.value.dryRun));
        return indexMaintenanceExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-gc-expire': {
      if (dependencies.indexGcExpire === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexGcExpire({ dryRun: parsed.value.dryRun });
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatIndexGcExpire(report, parsed.value.dryRun));
        return indexGcExpireExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-gc-status': {
      if (dependencies.indexGcStatus === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.indexGcStatus();
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatIndexGcStatus(report));
        return indexGcStatusExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-snapshot': {
      if (dependencies.contextBrokerSnapshot === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const view = await dependencies.contextBrokerSnapshot(parsed.value.workspaceId);
        write(parsed.value.json
          ? contextBrokerSnapshotJson(view)
          : formatContextBrokerSnapshot(view, parsed.value.workspaceId));
        return contextBrokerSnapshotExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-put-capsule': {
      if (dependencies.contextBrokerPutCapsule === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const capsule = await dependencies.contextBrokerPutCapsule(
          parsed.value.workspaceId,
          parsed.value.filePath,
        );
        write(parsed.value.json
          ? contextBrokerPutCapsuleJson(capsule)
          : formatContextBrokerPutCapsule(capsule));
        return contextBrokerPutCapsuleExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-select-evidence': {
      if (dependencies.contextBrokerSelectEvidence === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const receipt = await dependencies.contextBrokerSelectEvidence(
          parsed.value.workspaceId,
          parsed.value.capsuleId,
          parsed.value.filePath,
        );
        write(parsed.value.json
          ? contextBrokerSelectEvidenceJson(receipt)
          : formatContextBrokerSelectEvidence(receipt, parsed.value.capsuleId));
        return contextBrokerSelectEvidenceExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-fresh-evidence': {
      if (dependencies.contextBrokerFreshEvidence === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const result = await dependencies.contextBrokerFreshEvidence(
          parsed.value.workspaceId,
          parsed.value.capsuleId,
          parsed.value.filePath,
          parsed.value.currentExecutionGeneration,
        );
        write(parsed.value.json
          ? contextBrokerFreshEvidenceJson(result)
          : formatContextBrokerFreshEvidence(result));
        return contextBrokerFreshEvidenceExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-lineage': {
      if (dependencies.contextBrokerLineage === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const lineage = await dependencies.contextBrokerLineage(
          parsed.value.workspaceId,
          parsed.value.capsuleId,
        );
        write(parsed.value.json
          ? contextBrokerLineageJson(lineage)
          : formatContextBrokerLineage(lineage, parsed.value.capsuleId));
        return contextBrokerLineageExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-reclaim': {
      if (dependencies.contextBrokerReclaim === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const result = await dependencies.contextBrokerReclaim(parsed.value.workspaceId, {
          capsuleIds: parsed.value.capsuleIds,
          evidenceRefIds: parsed.value.evidenceRefIds,
        });
        write(parsed.value.json
          ? contextBrokerReclaimJson(result)
          : formatContextBrokerReclaim(result, parsed.value.workspaceId));
        return contextBrokerReclaimExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-acquire-lease': {
      if (dependencies.contextBrokerAcquireLease === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const lease = await dependencies.contextBrokerAcquireLease(parsed.value.workspaceId, {
          leaseId: parsed.value.leaseId,
          ownerId: parsed.value.ownerId,
          workspaceId: parsed.value.workspaceId,
          acquiredAtMs: parsed.value.acquiredAtMs,
          ...(parsed.value.expiresAtMs === undefined ? {} : { expiresAtMs: parsed.value.expiresAtMs }),
          capsuleIds: parsed.value.capsuleIds,
          evidenceRefIds: parsed.value.evidenceRefIds,
        });
        write(parsed.value.json
          ? contextBrokerLeaseJson(lease)
          : formatContextBrokerAcquireLease(lease));
        return contextBrokerLeaseExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-renew-lease': {
      if (dependencies.contextBrokerRenewLease === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const lease = await dependencies.contextBrokerRenewLease(
          parsed.value.workspaceId,
          parsed.value.leaseId,
          parsed.value.ownerId,
          parsed.value.expiresAtMs,
        );
        write(parsed.value.json
          ? contextBrokerLeaseJson(lease)
          : formatContextBrokerRenewLease(lease));
        return contextBrokerLeaseExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-release-lease': {
      if (dependencies.contextBrokerReleaseLease === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const released = await dependencies.contextBrokerReleaseLease(
          parsed.value.workspaceId,
          parsed.value.leaseId,
          parsed.value.ownerId,
        );
        write(parsed.value.json
          ? contextBrokerReleaseLeaseJson(released)
          : formatContextBrokerReleaseLease(parsed.value.leaseId, released));
        return contextBrokerLeaseExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-release-leases-by-owner': {
      if (dependencies.contextBrokerReleaseLeasesByOwner === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const removed = await dependencies.contextBrokerReleaseLeasesByOwner(
          parsed.value.workspaceId,
          parsed.value.ownerId,
        );
        write(parsed.value.json
          ? contextBrokerReleaseLeasesByOwnerJson(removed)
          : formatContextBrokerReleaseLeasesByOwner(parsed.value.ownerId, removed));
        return contextBrokerLeaseExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-delegate': {
      if (dependencies.contextBrokerDelegate === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const capsule = await dependencies.contextBrokerDelegate(
          parsed.value.workspaceId,
          parsed.value.parentCapsuleId,
          {
            capsuleId: parsed.value.capsuleId,
            delegationId: parsed.value.delegationId,
            objective: parsed.value.objective,
            authorityActions: parsed.value.authorityActions,
            evidenceRefIds: parsed.value.evidenceRefIds,
            tokenBudget: parsed.value.tokenBudget,
          },
        );
        write(parsed.value.json
          ? contextBrokerDelegateJson(capsule)
          : formatContextBrokerDelegate(capsule));
        return contextBrokerDelegationExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'context-broker-complete-delegation': {
      if (dependencies.contextBrokerCompleteDelegation === undefined) {
        writeError('Context broker service is not available');
        return 1;
      }
      try {
        const completion = await dependencies.contextBrokerCompleteDelegation(
          parsed.value.workspaceId,
          parsed.value.parentCapsuleId,
          parsed.value.childCapsuleId,
          parsed.value.ownerId,
          parsed.value.filePath,
        );
        write(parsed.value.json
          ? contextBrokerCompleteDelegationJson(completion)
          : formatContextBrokerCompleteDelegation(
            completion,
            parsed.value.parentCapsuleId,
            parsed.value.childCapsuleId,
          ));
        return contextBrokerDelegationExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'code-index':
    case 'code-query':
    case 'code-impact':
    case 'code-review':
    case 'code-status':
    case 'code-retention-plan':
    case 'code-retention-delete':
    case 'code-retention-sweep': {
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      return runCodeCommand(
        parsed.value,
        {
          ...(traceId === undefined ? {} : { traceId }),
          ...(dependencies.structuralIndex === undefined ? {} : { index: dependencies.structuralIndex }),
          ...(dependencies.structuralQuery === undefined ? {} : { query: dependencies.structuralQuery }),
          ...(dependencies.structuralImpact === undefined ? {} : { impact: dependencies.structuralImpact }),
          ...(dependencies.structuralReview === undefined ? {} : { review: dependencies.structuralReview }),
          ...(dependencies.structuralStatus === undefined ? {} : { status: dependencies.structuralStatus }),
          ...(dependencies.structuralRetentionPlan === undefined
            ? {}
            : { retentionPlan: dependencies.structuralRetentionPlan }),
          ...(dependencies.structuralGenerationDelete === undefined
            ? {}
            : { retentionDelete: dependencies.structuralGenerationDelete }),
          ...(dependencies.structuralRetentionSweep === undefined
            ? {}
            : { retentionSweep: dependencies.structuralRetentionSweep }),
        },
        write,
        writeError,
      );
    }
    case 'index-status': {
      if (dependencies.canonicalStatus === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.canonicalStatus();
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatCanonicalStatus(report));
        return indexStatusExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-job-list': {
      if (dependencies.indexJobList === undefined) {
        writeError('Index job ledger is not available');
        return 1;
      }
      try {
        const listing = await dependencies.indexJobList({
          ...(parsed.value.workspaceId === undefined ? {} : { workspaceId: parsed.value.workspaceId }),
          ...(parsed.value.limit === undefined ? {} : { limit: parsed.value.limit }),
        });
        write(parsed.value.json ? JSON.stringify(listing, null, 2) : formatIndexJobList(listing));
        return indexJobListExitCode();
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'index-space': {
      if (dependencies.canonicalLogicalSpace === undefined) {
        writeError('Canonical index service is not available');
        return 1;
      }
      try {
        const report = await dependencies.canonicalLogicalSpace();
        write(parsed.value.json ? JSON.stringify(report, null, 2) : formatLogicalSpace(report));
        return indexSpaceExitCode(report);
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'skill-audit': {
      if (dependencies.skillAudit === undefined) {
        writeError('Skill inventory audit is not available');
        return 1;
      }
      const audit = await dependencies.skillAudit({
        ...(parsed.value.canonicalRoot === undefined ? {} : { canonicalRoot: parsed.value.canonicalRoot }),
        ...(parsed.value.workspaceRoot === undefined ? {} : { workspaceRoot: parsed.value.workspaceRoot }),
      });
      if (!audit.ok) {
        writeError(audit.error.message);
        return 1;
      }
      write(parsed.value.json
        ? JSON.stringify(audit.value, null, 2)
        : formatSkillInventoryAudit(audit.value));
      return skillAuditExitCode(audit.value);
    }
    case 'mcp-audit': {
      if (dependencies.mcpAudit === undefined) {
        writeError('MCP legacy drift audit is not available');
        return 1;
      }
      const audit = await dependencies.mcpAudit({
        ...(parsed.value.workspaceRoot === undefined ? {} : { workspaceRoot: parsed.value.workspaceRoot }),
      });
      if (!audit.ok) {
        writeError(audit.error.message);
        return 1;
      }
      write(parsed.value.json
        ? JSON.stringify(audit.value, null, 2)
        : formatMcpLegacyDriftAudit(audit.value));
      return mcpAuditExitCode(audit.value);
    }
    case 'extensions-audit': {
      if (dependencies.legacyExtensionAudit === undefined) {
        writeError('Legacy extension guard audit is not available');
        return 1;
      }
      const audit = await dependencies.legacyExtensionAudit({
        ...(parsed.value.limit === undefined ? {} : { limit: parsed.value.limit }),
      });
      if (!audit.ok) {
        writeError(audit.error.message);
        return 1;
      }
      write(parsed.value.json
        ? JSON.stringify(audit.value, null, 2)
        : formatLegacyExtensionMutationAudit(audit.value));
      return 0;
    }
    case 'publish-credential-grant':
    case 'publish-credential-revoke':
    case 'publish-credential-status': {
      if (dependencies.publishCredential === undefined) {
        writeError('Publish credential service is not available');
        return 1;
      }
      return dependencies.publishCredential(parsed.value, write, writeError);
    }
    case 'install-skill': {
      const installer = dependencies.installSkill !== undefined
        ? { installSkill: dependencies.installSkill }
        : new InstallerService({ dataDir: resolveDataPathFromShared() });
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const result = await runInstallSkill(installer, {
        ...parsed.value,
        ...(traceId === undefined ? {} : { traceId }),
      });
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`Installed skill "${result.value.name}" to: ${result.value.installedPaths.join(', ')}`);
      return 0;
    }
    case 'install-server': {
      const installer = dependencies.installServer !== undefined
        ? { installServer: dependencies.installServer }
        : new InstallerService({ dataDir: resolveDataPathFromShared() });
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const result = await runInstallServer(installer, {
        ...parsed.value,
        ...(traceId === undefined ? {} : { traceId }),
      });
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`Installed server "${result.value.name}" into: ${result.value.updatedConfigFiles.join(', ')}`);
      return 0;
    }
    case 'prune-skill': {
      const pruner = dependencies.pruneSkill !== undefined
        ? { pruneSkill: dependencies.pruneSkill }
        : { pruneSkill: createDefaultCliDependencies().pruneSkill };
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const result = await runPruneSkill(pruner, {
        ...parsed.value,
        ...(traceId === undefined ? {} : { traceId }),
      });
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`Pruned skill "${result.value.name}" from: ${result.value.removedPaths.join(', ')}`);
      if (result.value.legacyDuplicates.length > 0) {
        write(`Legacy Skill copies still exist for "${result.value.name}": ${result.value.legacyDuplicates.map((duplicate) => duplicate.path).join(', ')}`);
      }
      return 0;
    }
    case 'prune-server': {
      const pruner = dependencies.pruneServer !== undefined
        ? { pruneServer: dependencies.pruneServer }
        : { pruneServer: createDefaultCliDependencies().pruneServer };
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const result = await runPruneServer(pruner, {
        ...parsed.value,
        ...(traceId === undefined ? {} : { traceId }),
      });
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`Pruned server "${result.value.name}" from: ${result.value.updatedConfigFiles.join(', ')}`);
      if (result.value.legacyDuplicates.length > 0) {
        write(`Legacy MCP configs still declare "${result.value.name}": ${result.value.legacyDuplicates.map((duplicate) => duplicate.path).join(', ')}`);
      }
      return 0;
    }
    case 'sync': {
      const command = parsed.value;
      const syncService = dependencies.sync !== undefined
        ? { sync: (targets?: readonly SyncTarget[]): Promise<Result<{ readonly updatedFiles: readonly string[] }>> => dependencies.sync!(targets, command.workspaceRoot) }
        : new IdeSyncService(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {});
      const result = await runSync(syncService, command.targets);
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(`Synchronized policy across ${result.value.updatedFiles.length} file(s):`);
      for (const file of result.value.updatedFiles) {
        write(`  - ${file}`);
      }
      return 0;
    }
    case 'web': {
      const launch = dependencies.web ?? runWeb;
      // The control plane is the only startup path that owns host-global
      // instruction files, so it opts into the #4 §4 managed-block repair.
      const result = await launch({ port: parsed.value.port, repairManagedPolicies: true });
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      const repaired = result.value.policyRepair;
      if (repaired !== undefined) {
        if (repaired.updated.length > 0) write(`Repaired ${repaired.updated.length} generated policy artifact(s) at startup`);
        for (const failure of repaired.failed) writeError(`Policy repair failed for ${failure.file}: ${failure.message}`);
      }
      if (result.value.policyRepairError !== undefined) {
        writeError(`Policy repair failed: ${result.value.policyRepairError}`);
      }
      write(`Control Plane running on ${result.value.url}`);
      return 0;
    }
    case 'approvals-list': {
      if (dependencies.approvalsList === undefined) {
        writeError('Approval store is not available');
        return 1;
      }
      try {
        const rows = await dependencies.approvalsList({ workspaceId: parsed.value.workspaceId });
        if (!rows.ok) {
          writeError(rows.error.message);
          return 1;
        }
        write(parsed.value.json
          ? JSON.stringify(rows.value, null, 2)
          : formatPendingApprovals(parsed.value.workspaceId, rows.value, Date.now()));
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'approvals-history': {
      if (dependencies.approvalsHistory === undefined) {
        writeError('Approval store is not available');
        return 1;
      }
      try {
        const rows = await dependencies.approvalsHistory({
          workspaceId: parsed.value.workspaceId,
          ...(parsed.value.limit === undefined ? {} : { limit: parsed.value.limit }),
        });
        if (!rows.ok) {
          writeError(rows.error.message);
          return 1;
        }
        write(parsed.value.json
          ? JSON.stringify(rows.value, null, 2)
          : formatApprovalHistory(parsed.value.workspaceId, rows.value));
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'approvals-broker': {
      if (dependencies.approvalsBroker === undefined) {
        writeError('This build does not include the approval broker transport.');
        return 1;
      }
      const served = await dependencies.approvalsBroker({
        socketPath: parsed.value.socketPath,
        groupAccess: parsed.value.groupAccess,
      }, write);
      if (!served.ok) {
        writeError(served.error.message);
        return 1;
      }
      return 0;
    }
    case 'approvals-enroll': {
      const enrollmentTerminalRefusal = approvalDecisionTerminalRefusal(
        dependencies.isInteractiveTerminal?.() ?? processHasInteractiveTerminal(),
      );
      if (!enrollmentTerminalRefusal.ok) {
        writeError(enrollmentTerminalRefusal.error.message);
        return 1;
      }
      const readSecret = dependencies.readOperatorSecret ?? readOperatorSecretFromTerminal;
      // Rotating the secret is gated on the current one, so this command cannot
      // replace an enrolled credential. The row itself is still ordinary
      // settings state: a caller that can write the database can overwrite or
      // delete it, and a missing row is read as a first enrollment.
      const enrolled = readStoredApprovalOperatorCredential(dependencies, writeError);
      if (enrolled === undefined) return 1;
      if (enrolled !== null) {
        const current = await readSecret(APPROVAL_OPERATOR_CURRENT_PROMPT);
        if (!current.ok) {
          writeError(current.error.message);
          writeError('Nothing was enrolled.');
          return 1;
        }
        const evaluation = evaluateApprovalOperatorSecret(current.value, enrolled);
        if (evaluation === 'unusable') {
          // The stored row cannot be verified at all (bad salt, hash or cost), so it
          // must not lock the only path that can replace it.
          writeError('The enrolled operator credential cannot be used, so it is replaced rather than confirmed.');
        } else if (evaluation === 'mismatch') {
          writeError('The current operator secret did not match. Nothing was enrolled.');
          return 1;
        }
      }
      const first = await readSecret(APPROVAL_OPERATOR_ENROLL_PROMPT);
      if (!first.ok) {
        writeError(first.error.message);
        writeError('Nothing was enrolled.');
        return 1;
      }
      const second = await readSecret(APPROVAL_OPERATOR_REPEAT_PROMPT);
      if (!second.ok) {
        writeError(second.error.message);
        writeError('Nothing was enrolled.');
        return 1;
      }
      if (first.value !== second.value) {
        writeError('The two entries did not match. Nothing was enrolled.');
        return 1;
      }
      const created = createApprovalOperatorCredential(first.value);
      if (created === null) {
        writeError(`The operator secret must be at least ${MIN_APPROVAL_OPERATOR_SECRET_LENGTH} characters. Nothing was enrolled.`);
        return 1;
      }
      const stored = dependencies.approvalsEnroll?.(serializeApprovalOperatorCredential(created));
      if (stored === undefined) {
        writeError('The operator credential store is not available. Nothing was enrolled.');
        return 1;
      }
      if (!stored.ok) {
        writeError(stored.error.message);
        return 1;
      }
      write('Operator secret enrolled. `unified-mpc approvals decide` now requires it.');
      return 0;
    }
    case 'approvals-decide': {
      // Presence first: nothing is read or written for a caller that cannot show
      // this command to a human, which is the ordinary shell-tool case (stdin a
      // pipe or /dev/null).
      const terminalRefusal = approvalDecisionTerminalRefusal(
        dependencies.isInteractiveTerminal?.() ?? processHasInteractiveTerminal(),
      );
      if (!terminalRefusal.ok) {
        writeError(terminalRefusal.error.message);
        return 1;
      }
      // Identity next: a terminal is not a human, so the enrolled secret is the
      // part an automated caller does not have.
      const credential = readStoredApprovalOperatorCredential(dependencies, writeError);
      if (credential === undefined) return 1;
      if (credential === null) {
        writeError(APPROVAL_DECISION_ENROLMENT_REQUIRED);
        return 1;
      }
      const secret = await (dependencies.readOperatorSecret ?? readOperatorSecretFromTerminal)(APPROVAL_OPERATOR_SECRET_PROMPT);
      if (!secret.ok) {
        writeError(secret.error.message);
        writeError('Nothing was decided.');
        return 1;
      }
      const evaluation = evaluateApprovalOperatorSecret(secret.value, credential);
      if (evaluation === 'unusable') {
        writeError(APPROVAL_DECISION_CREDENTIAL_UNUSABLE);
        return 1;
      }
      if (evaluation !== 'match') {
        writeError(APPROVAL_DECISION_SECRET_REFUSED);
        return 1;
      }
      if (dependencies.approvalsList === undefined) {
        writeError('Approval store is not available');
        return 1;
      }
      let pendingRows: readonly PendingApprovalRow[];
      try {
        // No sweep here: a past-deadline request must stay visible so the reply
        // is refused with the documented `expired` reason, not as unknown.
        const listed = await dependencies.approvalsList({
          workspaceId: parsed.value.workspaceId,
          sweepExpired: false,
        });
        if (!listed.ok) {
          writeError(listed.error.message);
          return 1;
        }
        pendingRows = listed.value;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
      const parsedReply = parseApprovalDecisionReply(
        parsed.value.reply,
        pendingRows.map((row) => row.requestId),
      );
      if (parsedReply.kind !== 'decision') {
        writeError(approvalDecisionRefusalMessage(parsedReply.reason));
        return 1;
      }
      const pending = pendingRows.find((row) => row.requestId === parsedReply.requestId);
      if (pending === undefined) {
        writeError(approvalDecisionRefusalMessage('unknown-request'));
        return 1;
      }
      // User gesture last, once identity, pending state and target are known:
      // the native dialog shows this exact request and reply and has no TTY
      // fallback. Its desktop session comes from the caller environment, so
      // this raises the cost of the ordinary command path rather than proving
      // the operator's desktop.
      const confirmation = await (
        dependencies.confirmApprovalDecision ?? confirmApprovalDecisionWithOperatingSystemDialog
      )({
        workspaceId: parsed.value.workspaceId,
        reply: parsed.value.reply,
        requestId: parsedReply.requestId,
        decision: parsedReply.decision,
        presentation: pending.presentation,
        ...(pending.traceId === undefined ? {} : { traceId: pending.traceId }),
      });
      if (!confirmation.ok) {
        writeError(confirmation.error.message);
        return 1;
      }
      if (dependencies.approvalsDecide === undefined) {
        writeError('Approval store is not available');
        return 1;
      }
      // Bind the write to the request the dialog actually showed: an id-less
      // reply could otherwise re-resolve to a different sole pending request if
      // the confirmed one disappeared while the dialog was open.
      const confirmedReply = `${parsedReply.decision === 'approve' ? 'Approve' : 'Deny'} ${parsedReply.requestId}`;
      try {
        const decided = await dependencies.approvalsDecide({
          workspaceId: parsed.value.workspaceId,
          reply: confirmedReply,
        });
        if (!decided.ok) {
          writeError(decided.error.message);
          return 1;
        }
        write(`${decided.value.state} ${decided.value.requestId}`);
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    case 'tools-list': {
      const listFn = dependencies.toolsList;
      if (listFn === undefined) {
        writeError('Tools service not available');
        return 1;
      }
      const tools = await listFn();
      for (const tool of tools) {
        write(`${tool.name}\t${tool.description ?? ''}`);
      }
      if (tools.length === 0) write('No tools registered');
      return 0;
    }
    case 'tools-call': {
      const callFn = dependencies.toolsCall;
      if (callFn === undefined) {
        writeError('Tools service not available');
        return 1;
      }
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const result = await callFn(parsed.value.toolName, parsed.value.args, traceId);
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      write(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2));
      return 0;
    }
    case 'gate-check': {
      const gateFn = dependencies.gateCheck;
      if (gateFn === undefined) {
        writeError('Workflow gate not available');
        return 1;
      }
      const result = await gateFn(parsed.value);
      if (!result.ok) {
        writeError(result.error.message);
        return 1;
      }
      for (const line of result.value.lines) write(line);
      return result.value.exitCode;
    }
  }
}

/**
 * The stored credential, `null` when nothing is enrolled or the row is
 * unreadable, or `undefined` when reading it failed and was reported. A storage
 * failure is a refusal here, not an escaping fatal CLI error.
 */
function readStoredApprovalOperatorCredential(
  dependencies: CliDependencies,
  writeError: (text: string) => void,
): ApprovalOperatorCredential | null | undefined {
  try {
    return parseApprovalOperatorCredential(dependencies.approvalsOperatorCredential?.() ?? null);
  } catch (error) {
    writeError(`The operator credential could not be read (${error instanceof Error ? error.message : String(error)}). Nothing was read.`);
    return undefined;
  }
}

function parseWorkspaceArgs(args: readonly string[]): Result<CliCommand> {  if (args[1] === 'add' && args.length === 3 && args[2] !== undefined) return ok({ kind: 'workspace-add', rootPath: args[2] });
  if (args[1] === 'list' && args.length === 2) return ok({ kind: 'workspace-list' });
  if (args[1] === 'active' && args.length === 2) return ok({ kind: 'workspace-active' });
  if (args[1] === 'activate' && args.length === 3 && args[2] !== undefined) return ok({ kind: 'workspace-activate', workspaceReference: args[2] });
  if (args[1] === 'deactivate' && args.length === 3 && args[2] !== undefined) return ok({ kind: 'workspace-deactivate', workspaceReference: args[2] });
  if (args[1] === 'use' && args.length === 3 && args[2] !== undefined) return ok({ kind: 'workspace-use', workspaceReference: args[2] });
  return err(appError('INVALID_INPUT', 'Usage: unified-mpc workspace add <path> | workspace list|active|activate|deactivate|use'));
}

function parseMcpArgs(args: readonly string[]): Result<CliCommand> {
  let kind: 'mcp-stdio' | 'mcp-http' | undefined;
  let workspaceReference: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--stdio' || flag === '--http') {
      if (kind !== undefined) return err(appError('INVALID_INPUT', 'Choose exactly one MCP transport'));
      kind = flag === '--stdio' ? 'mcp-stdio' : 'mcp-http';
    } else if (flag === '--workspace' && args[index + 1] !== undefined) {
      workspaceReference = args[index + 1];
      index += 1;
    } else {
      return err(appError('INVALID_INPUT', 'Usage: unified-mpc mcp --stdio|--http [--workspace <id-or-path>]'));
    }
  }
  if (kind === undefined) return err(appError('INVALID_INPUT', 'Choose an MCP transport with --stdio or --http'));
  return workspaceReference === undefined ? ok({ kind }) : ok({ kind, workspaceReference });
}

function parseInstallArgs(args: readonly string[]): Result<InstallSkillCommand | InstallServerCommand> {
  if (args.length === 0) {
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc install skill <name> <source> | install server <name> [options]'));
  }
  if (args[0] === 'skill') return parseInstallSkillArgs(args.slice(1));
  if (args[0] === 'server') return parseInstallServerArgs(args.slice(1));
  return err(appError('INVALID_INPUT', 'Usage: unified-mpc install skill <name> <source> | install server <name> [options]'));
}

function parsePruneArgs(args: readonly string[]): Result<PruneSkillCommand | PruneServerCommand> {
  if (args.length === 0) {
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc prune skill <name> | prune server <name> [options]'));
  }
  if (args[0] === 'skill') return parsePruneSkillArgs(args.slice(1));
  if (args[0] === 'server') return parsePruneServerArgs(args.slice(1));
  return err(appError('INVALID_INPUT', 'Usage: unified-mpc prune skill <name> | prune server <name> [options]'));
}

async function runMcpLaunch(
  launch: (workspaceReference?: string) => Promise<Result<{ readonly handle: CliServerHandle }>>,
  workspaceReference: string | undefined,
  writeError: (text: string) => void,
): Promise<number> {
  const result = await launch(workspaceReference);
  if (!result.ok) {
    writeError(result.error.message);
    return 1;
  }
  return 0;
}

async function runWorkspaceSelectionCommand(
  action: (() => Promise<Result<WorkspaceSelectionSnapshot>>) | ((workspaceReference: string) => Promise<Result<WorkspaceSelectionSnapshot>>) | undefined,
  workspaceReference: string | undefined,
  write: (text: string) => void,
  writeError: (text: string) => void,
): Promise<number> {
  if (action === undefined) {
    writeError('Workspace selection service not available');
    return 1;
  }
  const result = workspaceReference === undefined
    ? await (action as () => Promise<Result<WorkspaceSelectionSnapshot>>)()
    : await (action as (reference: string) => Promise<Result<WorkspaceSelectionSnapshot>>)(workspaceReference);
  if (!result.ok) {
    writeError(result.error.message);
    return 1;
  }
  write(`primary\t${result.value.primaryWorkspaceId}`);
  for (const id of result.value.activeWorkspaceIds) {
    if (id !== result.value.primaryWorkspaceId) write(`active\t${id}`);
  }
  return 0;
}

export interface DefaultCliDependenciesOptions {
  readonly runtimeAdmissionIdentity?: StdioMcpRuntimeOptions['runtimeAdmissionIdentity'];
  readonly thaiRagDriver?: StdioMcpRuntimeOptions['thaiRagDriver'];
  readonly extensions?: ExtensionsService;
  /** Overrides the host probes behind `doctor`; production always uses the real ones. */
  readonly doctorProbes?: DoctorProbes;
}

export type DefaultCliDependencies = CliDependencies & Required<Pick<
  CliDependencies,
  'pruneSkill' | 'pruneServer'
>>;

/**
 * How long one CLI GC pass may hold the single-owner cleanup lease.
 *
 * Generous enough to cover a full artifact list plus manifest reads on a large
 * store, short enough that a crashed pass stops blocking the next one within a
 * coffee break: an expired lease is deliberately takeable, and the generation
 * fence still prevents the stale owner from releasing its successor's lease.
 */
const GC_LEASE_TTL_MS = 15 * 60 * 1000;

/**
 * Owner stamp for the U28 cleanup lease (#210 §12).
 *
 * Host + pid is enough to tell two concurrent CLI passes apart while staying
 * readable in the refusal message, which is the whole point: an operator must
 * be able to see who holds the lease without decoding a UUID.
 */
function gcLeaseOwnerId(): string {
  return `unified-mpc-cli:${os.hostname()}:${process.pid}`;
}

type StrictGcRootRead =
  | { readonly status: 'read'; readonly manifestIds: readonly string[] }
  | { readonly status: 'refused'; readonly reason: string };

/**
 * Read the index-job ledger as a GC input without letting a raw throw escape.
 *
 * A corrupt or unreadable ledger fails closed in the planner, but a throw from
 * the CLI's own pre-pass read would print a bare error message while the docs
 * promise `refused <reason>`. Both GC verbs and the revision prune read the
 * ledger before their pass, so they share one mapping instead of three
 * near-identical try/catch blocks.
 */
async function readIndexJobManifestsForGc(jobs: IndexJobLedger): Promise<StrictGcRootRead> {
  try {
    return { status: 'read', manifestIds: await jobs.liveManifestIds({ strict: true }) };
  } catch (error) {
    return {
      status: 'refused',
      reason: error instanceof Error ? error.message : 'failed to read the index job ledger',
    };
  }
}

/**
 * Read the provider-generation ledger as a GC input (#210 bullet 4).
 *
 * A live Thai-RAG generation holds its source manifest even after the index
 * job that built it finishes. Reading strictly is the point: a missing or
 * malformed row would look like "no generation" and let the planner prune the
 * revision the generation still answers from.
 */
async function readProviderGenerationManifestsForGc(
  generations: ProviderGenerationLedger,
): Promise<StrictGcRootRead> {
  try {
    return { status: 'read', manifestIds: await generations.liveManifestIds({ strict: true }) };
  } catch (error) {
    return {
      status: 'refused',
      reason: error instanceof Error ? error.message : 'failed to read the provider generation ledger',
    };
  }
}

interface CanonicalGcRun {
  readonly dryRun: boolean;
  readonly graceMs: number;
  /**
   * Set when this pass owns the fence. Omitted when the caller already holds
   * it: `runGcCycle` would self-deny a second acquire of the same live record.
   */
  readonly lease?: { readonly store: GcLeaseStore; readonly ownerId: string; readonly ttlMs: number };
  /**
   * The fence a wider owner already holds. Passed instead of `lease` so the
   * pass still renews and asserts that record before its write, without
   * acquiring or releasing it.
   */
  readonly heldFence?: GcCycleHeldFence;
}

/**
 * Plan or apply artifact GC against one canonical root.
 *
 * Shared by `index gc` (which owns its fence) and by the maintenance cycle's
 * GC closure (which runs under the cycle's fence). Reads the index-job ledger
 * immediately before planning so a live job cannot lose its manifest to a
 * stale list, and a corrupt artifact record refuses the pass instead of hiding
 * both a candidate and the bindings that keep live artifacts reachable.
 */
async function runCanonicalGc(root: string, input: CanonicalGcRun): Promise<GcCycleReport> {
  const artifacts = new CanonicalArtifactStore(root);
  // A GC plan must read the whole store: a skipped corrupt record hides both a
  // candidate and the bindings that keep live artifacts reachable.
  let stored: StoredArtifact[];
  try {
    stored = await artifacts.list({ strict: true });
  } catch (error) {
    return { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
  }
  const contentHashes = new Set<string>();
  const artifactCandidates: { repositoryId: string; artifactKey: string }[] = [];
  const seen = new Set<string>();
  for (const artifact of stored) {
    // Semantic (chunk) artifacts are owned by the Thai-RAG GC boundary, and
    // the artifact-key planner reads file bindings only, so feeding chunk
    // keys here would mark every one of them unreachable.
    if (artifact.kind !== 'file') continue;
    contentHashes.add(artifact.sourceContentSha256);
    const identity = `${artifact.repositoryId}\u0000${artifact.artifactKey}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    artifactCandidates.push({ repositoryId: artifact.repositoryId, artifactKey: artifact.artifactKey });
  }
  const jobs = new IndexJobLedger(root);
  // A refusal returns before the lease is taken, so nothing is quarantined.
  const ledger = await readIndexJobManifestsForGc(jobs);
  if (ledger.status === 'refused') return ledger;
  const generations = await readProviderGenerationManifestsForGc(new ProviderGenerationLedger(root));
  if (generations.status === 'refused') return generations;
  return runGcCycle({
    refs: new CanonicalRefStore(root),
    manifests: new CanonicalManifestStore(root),
    pins: new RevisionPinRegistry(root),
    overlays: new GoalOverlayStore(root),
    quarantine: new ArtifactQuarantineStore(root),
    artifacts,
  }, {
    candidates: [...contentHashes].sort(),
    artifactCandidates,
    indexJobManifestIds: ledger.manifestIds,
    providerGenerationManifestIds: generations.manifestIds,
    now: new Date(),
    // The caller's window: every row this pass writes carries the same
    // deadline, so a later `index gc expire --apply` can prove grace.
    graceMs: input.graceMs,
    dryRun: input.dryRun,
    ...(input.lease === undefined ? {} : { lease: input.lease }),
    ...(input.heldFence === undefined ? {} : { heldFence: input.heldFence }),
  });
}

/**
 * Free bytes on the filesystem that holds the data path.
 *
 * `statfsSync` reports blocks available to an unprivileged writer, which is the
 * number that matters when the maintenance copy needs headroom. Any failure
 * returns null so the cycle refuses as `headroom-unknown` instead of guessing.
 */
function availableDiskBytes(target: string): number | null {
  try {
    const stats = fs.statfsSync(target);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isSafeInteger(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

export function createDefaultCliDependencies(options: DefaultCliDependenciesOptions = {}): DefaultCliDependencies {
  let workspaceState: {
    readonly database: SqliteDatabase;
    readonly repository: SqliteWorkspaceRepository;
    readonly settings: SqliteSettingsRepository;
    readonly service: WorkspaceService;
  } | undefined;
  const getWorkspaceState = (): NonNullable<typeof workspaceState> => {
    if (workspaceState !== undefined) return workspaceState;
    const dataPath = resolveDataPathFromShared();
    assertStorageIdentitySafe(dataPath);
    fs.mkdirSync(dataPath, { recursive: true });
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const repository = new SqliteWorkspaceRepository(database);
    workspaceState = {
      database,
      repository,
      settings: new SqliteSettingsRepository(database),
      service: new WorkspaceService(repository),
    };
    return workspaceState;
  };
  let secretStore: SecretToolSecretStore | undefined;
  const getSecretStore = (): SecretToolSecretStore => (secretStore ??= new SecretToolSecretStore());
  let auditService: AuditService | undefined;
  const getAuditService = (): AuditService => {
    if (auditService === undefined) {
      auditService = new AuditService(new SqliteAuditRepository(getWorkspaceState().database));
    }
    return auditService;
  };
  const getWorkspaceService = (): WorkspaceService => getWorkspaceState().service;
  /**
   * The #19 approval store as the human transport sees it. Constructed without a
   * goal-liveness port because this surface only reads the inbox and records a
   * decision; the spend fence that needs liveness lives in the runtime.
   */
  let approvalService: ApprovalRequestService | undefined;
  const getApprovalService = (): ApprovalRequestService => {
    if (approvalService === undefined) {
      const { database } = getWorkspaceState();
      const approvals = new SqliteApprovalRequestRepository(database);
      const goalRuntimeControlPlane = new GoalRuntimeControlPlaneService(
        new SqliteGoalRepository(database),
        new SqliteGoalRuntimeSnapshotRepository(database),
        new SqliteGoalRuntimeEventRepository(database),
      );
      approvalService = new ApprovalRequestService(approvals, {
        eventSink: combineApprovalLifecycleEventSinks([
          createApprovalAuditEventSink(getAuditService(), {
            actorId: 'cli',
            actorName: 'Unified-MPC CLI',
          }),
          createApprovalRuntimeEventSink({
            publisher: goalRuntimeControlPlane,
            approvals,
          }),
        ]),
      });
    }
    return approvalService;
  };
  const getWorkspaceSelection = async (): Promise<Result<WorkspaceSelectionService>> => {
    const state = getWorkspaceState();
    const workspaces = await state.service.list();
    const initial = workspaces[0];
    if (initial === undefined) return err(appError('WORKSPACE_NOT_FOUND', 'No registered project workspace is available', true));
    return ok(new WorkspaceSelectionService(state.repository, initial.id, {
      get: () => state.settings.get(USER_SETTING_KEYS.httpWorkspaceSelection),
      set: (value) => state.settings.set(USER_SETTING_KEYS.httpWorkspaceSelection, value),
    }));
  };
  const resolveWorkspaceReference = async (reference: string): Promise<Result<Workspace>> => {
    const trimmed = reference.trim();
    const workspaces = await getWorkspaceService().list();
    const absolute = path.resolve(trimmed);
    const workspace = workspaces.find((candidate) => candidate.id === trimmed
      || candidate.rootPath === trimmed
      || candidate.realRootPath === trimmed
      || path.resolve(candidate.rootPath) === absolute
      || path.resolve(candidate.realRootPath) === absolute);
    return workspace === undefined
      ? err(appError('WORKSPACE_NOT_FOUND', 'Workspace is not a registered project', true))
      : ok(workspace);
  };
  let extensions: ReturnType<typeof createLocalExtensionsService> | undefined;
  const getExtensions = (): ReturnType<typeof createLocalExtensionsService> => {
    extensions ??= createLocalExtensionsService({
      workspaceRootProvider: async (): Promise<string> => process.cwd(),
      dataDir: resolveDataPathFromShared(),
    });
    return extensions;
  };
  // The audit must honour the same root enable/disable rules as discovery, so it
  // reads the persisted extensions settings instead of assuming the defaults. A
  // host whose storage identity is unusable still gets an audit: the defaults
  // enable every root, which is the widest inventory and never hides a copy.
  const getAuditSettings = (): ReturnType<typeof parseExtensionsSettings> => {
    try {
      return parseExtensionsSettings(getWorkspaceState().settings.get(EXTENSIONS_SETTINGS_KEY));
    } catch {
      return parseExtensionsSettings(undefined);
    }
  };
  // Writing the managed block is the one place where "fall back to defaults" is
  // destructive: it replaces a curated document with DEFAULT_POLICIES (#872). So
  // a sync whose persisted settings cannot be read refuses instead of guessing,
  // while read-only callers above stay permissive.
  const readSyncSettings = (): Result<ReturnType<typeof parseExtensionsSettings>> => {
    try {
      const persisted = getWorkspaceState().settings.get(EXTENSIONS_SETTINGS_KEY);
      // `parseExtensionsSettings` swallows a malformed document and returns the
      // defaults, so a damaged row would still authorise a default-policy write
      // over a curated block (#872). Validate the raw value first: it must be a
      // JSON object, which is the only shape the settings document has.
      if (persisted !== undefined && persisted !== null) {
        const parsed: unknown = JSON.parse(persisted);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(`the stored document is ${Array.isArray(parsed) ? 'an array' : typeof parsed}, not an object`);
        }
      }
      return ok(parseExtensionsSettings(persisted));
    } catch (error) {
      return err(appError(
        'INTERNAL_ERROR',
        `Refusing to sync policies: the persisted extensions settings cannot be read (${error instanceof Error ? error.message : String(error)})`,
        true,
      ));
    }
  };
  let toolRegistry: ToolRegistry | undefined;
  let mcpRuntime: StdioMcpRuntime | undefined;
  const harnessActivationLedger = new HarnessActivationLedger();
  const getToolRegistry = async (): Promise<ToolRegistry> => {
    const workspaces = await getWorkspaceService().list();
    const workspace = workspaces[0];
    if (toolRegistry !== undefined && (mcpRuntime !== undefined || workspace === undefined)) return toolRegistry;
    if (workspace !== undefined) {
      const runtimeAdmissionIdentity = options.runtimeAdmissionIdentity ?? createRuntimeAdmissionIdentity(loadBuildProvenance());
      mcpRuntime = createStdioMcpRuntime(resolveDataPathFromShared(), workspace, true, {
        runtimeAdmissionIdentity,
        activityDiagnosticsLabel: 'Unified-MPC CLI',
        ...(options.thaiRagDriver === undefined ? {} : { thaiRagDriver: options.thaiRagDriver }),
        ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
      });
      await mcpRuntime.recoveryReady;
    }
    const services = mcpRuntime?.services ?? { extensions: options.extensions ?? getExtensions(), installer: new InstallerService({ workspaceRoot: process.cwd(), dataDir: resolveDataPathFromShared() }) };
    toolRegistry = new ToolRegistry(
      services,
      { clientId: 'cli', clientName: 'unified-mpc-cli' },
      {
        harnessActivationLedger,
        sessionId: 'cli',
        ...(mcpRuntime === undefined ? {} : {
          // `unified-mpc tools call run_goal|task_create|process_start` creates
          // real durable work, so the CLI registry has to report through the same
          // activity sink as the stdio host; a tracker of its own would leave no
          // `workspace_journal_events` row and the goal would read as `clear`.
          activityTracker: mcpRuntime.activityTracker,
          traceProjection: mcpRuntime.traceProjection,
          // Paying the same sink is only half the record: the journal row says the
          // call started, and the ledger says which handle it owns. Without this the
          // CLI launcher's call is journaled and can never be released.
          deferredHandleRecorder: mcpRuntime.deferredHandleRecorder,
          deferredSettlementRecorder: mcpRuntime.deferredSettlementRecorder,
          activeWorkspaceScopeProvider: mcpRuntime.activeWorkspaceScopeProvider,
          activeWorkspaceScopeUnavailableProvider: mcpRuntime.activeWorkspaceScopeUnavailableProvider,
          activeWorkspaceScopesProvider: mcpRuntime.activeWorkspaceScopesProvider,
          profileProvider: mcpRuntime.profileProvider,
          authorizationModeProvider: mcpRuntime.authorizationModeProvider,
          allowAiDeleteProvider: mcpRuntime.allowAiDeleteProvider,
          destructivePolicyProvider: mcpRuntime.destructivePolicyProvider,
          codexToolsEnabled: mcpRuntime.codexToolsEnabled,
          ponytailModeProvider: (): StdioMcpRuntime['ponytailMode'] => mcpRuntime!.ponytailMode,
          ...(mcpRuntime.approvalRequestCreationPort === undefined ? {} : { approvalRequestCreationPort: mcpRuntime.approvalRequestCreationPort }),
          ...(mcpRuntime.approvalExecutionPort === undefined ? {} : { approvalExecutionPort: mcpRuntime.approvalExecutionPort }),
        }),
      },
    );
    return toolRegistry;
  };

  return {
    status: async (): Promise<CliStatus> => {
      const workspaces = await getWorkspaceService().list();
      return { workspaceCount: workspaces.length };
    },
    workspaceAdd: async (rootPath: string): Promise<Result<Workspace>> => {
      return getWorkspaceService().add(path.basename(rootPath), rootPath);
    },
    workspaceList: async (): Promise<readonly Workspace[]> => {
      return getWorkspaceService().list();
    },
    workspaceActive: async (): Promise<Result<WorkspaceSelectionSnapshot>> => {
      const selection = await getWorkspaceSelection();
      return selection.ok ? selection.value.list() : selection;
    },
    workspaceActivate: async (workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>> => {
      const [selection, workspace] = await Promise.all([getWorkspaceSelection(), resolveWorkspaceReference(workspaceReference)]);
      if (!selection.ok) return selection;
      if (!workspace.ok) return workspace;
      return selection.value.activate(workspace.value.id);
    },
    workspaceDeactivate: async (workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>> => {
      const [selection, workspace] = await Promise.all([getWorkspaceSelection(), resolveWorkspaceReference(workspaceReference)]);
      if (!selection.ok) return selection;
      if (!workspace.ok) return workspace;
      return selection.value.deactivate(workspace.value.id);
    },
    workspaceUse: async (workspaceReference: string): Promise<Result<WorkspaceSelectionSnapshot>> => {
      const [selection, workspace] = await Promise.all([getWorkspaceSelection(), resolveWorkspaceReference(workspaceReference)]);
      if (!selection.ok) return selection;
      if (!workspace.ok) return workspace;
      return selection.value.setPrimary(workspace.value.id);
    },
    mcpStdio: async (): Promise<Result<{ readonly handle: CliServerHandle }>> => {
      return err(appError('INTERNAL_ERROR', 'Direct stdio MCP launch requires mcp-stdio runner'));
    },
    mcpHttp: async (): Promise<Result<{ readonly handle: CliServerHandle }>> => {
      return err(appError('INTERNAL_ERROR', 'Direct HTTP MCP launch requires mcp-http runner'));
    },
    doctor: async (): Promise<DoctorReport> => {
      const probes = options.doctorProbes ?? createDoctorProbes({
        lookupExecutable: async (executable) => resolveOnPath(executable),
        probeDatabase: async () => {
          getWorkspaceState().database.connection.prepare('SELECT 1').get();
        },
        workspaceCount: async () => (await getWorkspaceService().list()).length,
        mcpPort: resolveMcpHttpPort(),
      });
      return new DoctorService(probes).run();
    },
    codexDoctor: async (): Promise<Result<CodexDiscoveryResult>> => {
      return ok({
        status: { installed: false, capabilities: [] },
        capabilities: { instructionMode: null, names: [] },
      });
    },
    installSkill: async (input: InstallSkillInput): Promise<Result<InstallSkillResult>> => new InstallerService({
      dataDir: resolveDataPathFromShared(),
      legacyExtensionAudit: getAuditService(),
      legacyExtensionActor: { clientId: 'cli', clientName: 'unified-mpc-cli' },
    }).installSkill(input),
    installServer: async (input: InstallServerInput): Promise<Result<InstallServerResult>> => new InstallerService({
      dataDir: resolveDataPathFromShared(),
      legacyExtensionAudit: getAuditService(),
      legacyExtensionActor: { clientId: 'cli', clientName: 'unified-mpc-cli' },
    }).installServer(input),
    pruneSkill: async (input: PruneSkillInput): Promise<Result<PruneSkillResult>> => new PrunerService({
      dataDir: resolveDataPathFromShared(),
      settings: getAuditSettings(),
      legacyExtensionAudit: getAuditService(),
      legacyExtensionActor: { clientId: 'cli', clientName: 'unified-mpc-cli' },
    }).pruneSkill(input),
    pruneServer: async (input: PruneServerInput): Promise<Result<PruneServerResult>> => new PrunerService({
      dataDir: resolveDataPathFromShared(),
      settings: getAuditSettings(),
      legacyExtensionAudit: getAuditService(),
      legacyExtensionActor: { clientId: 'cli', clientName: 'unified-mpc-cli' },
    }).pruneServer(input),
    sync: async (targets?: readonly SyncTarget[], workspaceRoot?: string): Promise<Result<{ readonly updatedFiles: readonly string[] }>> => {
      // The managed policy block must come from the persisted document, not from
      // DEFAULT_POLICIES: a host that curated its policies would otherwise lose
      // that curation on the next sync, silently (#872).
      const settings = readSyncSettings();
      if (!settings.ok) return settings;
      return new IdeSyncService({
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        settings: settings.value,
      }).sync(targets);
    },
    storageRecover: async (): Promise<StorageRecoveryResult> =>
      recoverHistoricalStorageIdentity(resolveDataPathFromShared()),
    storageMetrics: async (): Promise<SqlitePhysicalMetrics> => getWorkspaceState().database.physicalMetrics(),
    indexRevisionAdvance: async (input): Promise<GitRevisionAdvanceResult> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const traceId = input.traceId !== undefined && isTraceId(input.traceId) ? input.traceId : undefined;
      return advanceRevisionFromGit({
        root: path.join(dataPath, 'canonical'),
        source: createCanonicalGitSource(process.cwd(), traceId),
        targetRef: input.ref,
        now: new Date(),
        ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
      });
    },
    canonicalStatus: async (): Promise<CanonicalStatusReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      return canonicalStatus({
        refs: new CanonicalRefStore(root),
        manifests: new CanonicalManifestStore(root),
        pins: new RevisionPinRegistry(root),
        overlays: new GoalOverlayStore(root),
        quarantine: new ArtifactQuarantineStore(root),
        jobs: new IndexJobLedger(root),
      });
    },
    structuralIndex: async (input): Promise<StructuralIndexReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      const identity = await resolveStructuralIdentity(root, input.ref, dataPath, input.traceId);
      if (!identity.ok) throw new Error(identity.error.message);
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      // #131 item 13 option A: the standalone CLI admits through the durable heavy-job
      // queue, so a server-side heavy job already running refuses this invocation
      // instead of overlapping it in a second process.
      const admitted = await runAdmittedCodeIndex({
        database: getWorkspaceState().database,
        workspaceId: identity.value.repository_id,
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
        run: (signal) => indexStructuralWorkspace({
          repositoryRoot: root,
          identity: identity.value,
          store,
          signal,
          ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
        }),
      });
      if (!admitted.ok) throw new Error(admitted.error.message);
      const indexed = admitted.value;
      return {
        generationId: indexed.generation.generationId,
        ref: identity.value.ref,
        commitSha: identity.value.commit_sha,
        repositoryId: identity.value.repository_id,
        fileCount: indexed.generation.fileCount,
        ...(indexed.generation.skippedPaths === undefined
          ? {}
          : { skippedPaths: indexed.generation.skippedPaths }),
        ...(indexed.generation.skippedTruncated === undefined
          ? {}
          : { skippedTruncated: indexed.generation.skippedTruncated }),
      };
    },
    structuralQuery: async (input): Promise<StructuralQueryReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      const identity = await resolveStructuralIdentity(root, input.ref, dataPath, input.traceId);
      if (!identity.ok) throw new Error(identity.error.message);
      // One adapter is both halves: the store the read uses and the registry the pin is written to.
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      // Built once and passed to both halves: the projection must project the request that ran.
      const requested = input.request;
      let request: StructuralQueryRequest;
      if (requested.query === 'callers') {
        if (requested.name === undefined || requested.name.length === 0) {
          throw new Error('a caller lookup needs a name');
        }
        request = { query: 'callers', name: requested.name, limit: requested.limit };
      } else if (requested.query === 'references') {
        if (requested.name === undefined || requested.name.length === 0) {
          throw new Error('a reference lookup needs a name');
        }
        request = { query: 'references', name: requested.name, limit: requested.limit };
      } else if (requested.query === 'heritage') {
        if (requested.name === undefined || requested.name.length === 0) {
          throw new Error('a heritage lookup needs a name');
        }
        request = { query: 'heritage', name: requested.name, limit: requested.limit };
      } else if (requested.query === 'dependents') {
        if (requested.targetPath === undefined || requested.targetPath.length === 0) {
          throw new Error('a dependent lookup needs a target path');
        }
        request = { query: 'dependents', targetPath: requested.targetPath, limit: requested.limit };
      } else if (requested.query === 'imports') {
        if (requested.filePath === undefined || requested.filePath.length === 0) {
          throw new Error('an import lookup needs a file path');
        }
        request = { query: 'imports', filePath: requested.filePath, limit: requested.limit };
      } else if (requested.query === 'callees') {
        if (requested.filePath === undefined || requested.filePath.length === 0) {
          throw new Error('a callee lookup needs a file path');
        }
        request = { query: 'callees', filePath: requested.filePath, limit: requested.limit };
      } else if (requested.query === 'skeleton') {
        if (requested.filePath === undefined || requested.filePath.length === 0) {
          throw new Error('a skeleton lookup needs a file path');
        }
        request = { query: 'skeleton', filePath: requested.filePath, limit: requested.limit };
      } else if (requested.query === 'symbols') {
        request = {
          query: 'symbols',
          limit: requested.limit,
          ...(requested.name === undefined ? {} : { name: requested.name }),
          ...(requested.pathPrefix === undefined ? {} : { pathPrefix: requested.pathPrefix }),
        };
      } else {
        request = { query: 'summary', limit: requested.limit };
      }
      const answer = await runStructuralQuery({
        store,
        references: store,
        identity: identity.value,
        holder: { kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID },
        request,
      });
      if (!answer.ok) throw new Error(answer.error.message);
      const generationId = structuralGenerationId(identity.value);
      return composeStructuralQueryReport({
        request,
        generationId,
        answer: answer.value,
      });
    },
    structuralImpact: async (input): Promise<StructuralImpactReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      // Both generations are addressed by canonical identity, never by "the newest": a
      // comparison of a generation with an unrelated tree would be a change set for nothing.
      const baseIdentity = await resolveStructuralIdentity(root, input.baseRef, dataPath, input.traceId);
      if (!baseIdentity.ok) throw new Error(baseIdentity.error.message);
      const headIdentity = await resolveStructuralIdentity(root, input.headRef, dataPath, input.traceId);
      if (!headIdentity.ok) throw new Error(headIdentity.error.message);
      const answer = await runStructuralImpact({
        store: new SqliteStructuralRecordStore(getWorkspaceState().database),
        base: baseIdentity.value,
        head: headIdentity.value,
        limit: input.limit,
      });
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.value;
    },
    structuralReview: async (input): Promise<StructuralReviewReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      // The same identity rules as impact, for the same reason: a change set is only
      // meaningful between two generations the canonical stores describe.
      const baseIdentity = await resolveStructuralIdentity(root, input.baseRef, dataPath, input.traceId);
      if (!baseIdentity.ok) throw new Error(baseIdentity.error.message);
      const headIdentity = await resolveStructuralIdentity(root, input.headRef, dataPath, input.traceId);
      if (!headIdentity.ok) throw new Error(headIdentity.error.message);
      const answer = await runStructuralReview({
        store: new SqliteStructuralRecordStore(getWorkspaceState().database),
        base: baseIdentity.value,
        head: headIdentity.value,
        limit: input.limit,
      });
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.value;
    },
    structuralStatus: async (input): Promise<StructuralStatusReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      // The ref only resolves the repository the generations belong to: a status is about
      // everything this repository stored, never about one ref's generation.
      const identity = await resolveStructuralIdentity(root, input.ref, dataPath, input.traceId);
      if (!identity.ok) throw new Error(identity.error.message);
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      const listed = await store.listGenerations({
        repositoryId: identity.value.repository_id,
        limit: input.limit,
      });
      if (!listed.ok) throw new Error(listed.error.message);
      return {
        repositoryId: identity.value.repository_id,
        generations: listed.value.map((generation) => ({
          generationId: generation.generationId,
          ref: generation.identity.ref,
          commitSha: generation.identity.commit_sha,
          writtenAt: generation.writtenAt,
          schemaVersion: generation.schemaVersion,
          fileCount: generation.fileCount,
          ...(generation.skippedPaths === undefined ? {} : { skippedCount: generation.skippedPaths.length }),
          ...(generation.skippedTruncated === undefined ? {} : { skippedTruncated: generation.skippedTruncated }),
        })),
        // The store has no total, so a full page is the only honest truncation signal.
        truncated: listed.value.length === input.limit,
      };
    },
    structuralRetentionPlan: async (input): Promise<StructuralRetentionReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      const identity = await resolveStructuralIdentity(root, input.ref, dataPath, input.traceId);
      if (!identity.ok) throw new Error(identity.error.message);
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      const plan = await planStructuralGenerationRetention({
        store,
        references: store,
        repositoryId: identity.value.repository_id,
        keep: input.keep,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      });
      if (!plan.ok) throw new Error(plan.error.message);
      const entry = (generation: StructuralGeneration): { generationId: string; ref: string; commitSha: string } => ({
        generationId: generation.generationId,
        ref: generation.identity.ref,
        commitSha: generation.identity.commit_sha,
      });
      // The plan is a candidate list, never a delete instruction: nothing here removes anything.
      return {
        repositoryId: plan.value.repositoryId,
        keep: plan.value.keep.length,
        droppable: plan.value.droppable.map(entry),
        blocked: plan.value.blocked.map(entry),
        truncated: plan.value.truncated,
      };
    },
    structuralGenerationDelete: async (input): Promise<StructuralDeletionReport> => {
      const dataPath = resolveDataPathFromShared();
      const root = path.resolve(input.path);
      const identity = await resolveStructuralIdentity(root, input.ref, dataPath, input.traceId);
      if (!identity.ok) throw new Error(identity.error.message);
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      // The reference check is re-asked inside the delete, never inherited from a plan.
      const deleted = await deleteStructuralGeneration({
        deletion: store,
        references: store,
        repositoryId: identity.value.repository_id,
        generationId: input.generationId,
      });
      if (!deleted.ok) throw new Error(deleted.error.message);
      return { generationId: deleted.value.generationId };
    },
    structuralRetentionSweep: async (input): Promise<StructuralRetentionSweepReport> => {
      // One store instance implements inventory, reads, references and deletion, so the sweep
      // walks what this installation already has instead of one checkout's identity.
      const store = new SqliteStructuralRecordStore(getWorkspaceState().database);
      const goals = new SqliteGoalRepository(getWorkspaceState().database);
      const answer = await sweepStructuralGenerationRetention({
        inventory: store,
        store,
        references: store,
        deletion: store,
        keep: input.keep,
        apply: input.apply,
        ...(input.deletePolicyStale === undefined ? {} : { deletePolicyStale: input.deletePolicyStale }),
        // #131: reconcile orphaned goal pins before planning — terminal or missing
        // goals release, active goals keep, lookup failures keep (recorded by the sweep).
        goalPins: {
          inventory: store,
          registry: store,
          dispositions: {
            goalPinDisposition: async (holder) => {
              try {
                const goal = await goals.getById(holder.goalId);
                return ok(goal === null || goal.status !== 'active' ? 'release' as const : 'keep' as const);
              } catch (error) {
                return err(appError('INTERNAL_ERROR', `goal lookup failed for ${holder.goalId}: ${error instanceof Error ? error.message : String(error)}`));
              }
            },
          },
        },
      });
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.value;
    },
    indexJobList: async (input): Promise<ThaiRagIndexJobListing> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      // Read-only: the runtime owner may be writing progress right now, so the
      // operator surface must not migrate, reap or persist a snapshot.
      return new ThaiRagIndexJobStore(dataPath).listForOperator(input);
    },
    canonicalRevisionList: async (options): Promise<CanonicalRevisionListReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      return canonicalRevisionList({
        refs: new CanonicalRefStore(root),
        manifests: new CanonicalManifestStore(root),
        pins: new RevisionPinRegistry(root),
        overlays: new GoalOverlayStore(root),
        jobs: new IndexJobLedger(root),
        providerGenerations: new ProviderGenerationLedger(root),
      }, options);
    },
    canonicalLogicalSpace: async (): Promise<LogicalSpaceReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      return logicalSpaceReportFromRoot(path.join(dataPath, 'canonical'));
    },
    skillAudit: async (input): Promise<Result<SkillInventoryAuditReport>> => {
      const canonicalRoot = input.canonicalRoot ?? path.join(resolveDataPathFromShared(), 'extensions', 'skills');
      return new SkillInventoryAuditService({
        settings: getAuditSettings(),
        managedRoot: canonicalRoot,
        ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: path.resolve(input.workspaceRoot) }),
        bundledRoots: [],
      }).audit();
    },
    mcpAudit: async (input): Promise<Result<McpLegacyDriftReport>> => new McpLegacyDriftAuditService({
      dataDir: resolveDataPathFromShared(),
      settings: getAuditSettings(),
      ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: path.resolve(input.workspaceRoot) }),
    }).audit(),
    legacyExtensionAudit: async (input): Promise<Result<LegacyExtensionMutationReport>> => {
      const events = await new SqliteAuditRepository(getWorkspaceState().database).listScoped(
        { actionPrefix: 'legacy_extension_mutation' },
        input.limit ?? 100,
      );
      return ok(summarizeLegacyExtensionMutations(events));
    },
    canonicalRevisionPin: async (input): Promise<CanonicalRevisionPinReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      const deps = {
        manifests: new CanonicalManifestStore(root),
        pins: new RevisionPinRegistry(root),
      };
      if (input.action === 'unpin') return unpinCanonicalRevision(deps, { manifestId: input.manifestId });
      // Pinning takes the same single-owner fence a prune does, so it cannot
      // land between the prune's pin snapshot and the manifest delete, apart
      // from the lease's inherited double-grant race.
      return pinCanonicalRevision({
        ...deps,
        lease: { store: new GcLeaseStore(root), ownerId: gcLeaseOwnerId(), ttlMs: GC_LEASE_TTL_MS },
      }, {
        manifestId: input.manifestId,
        ...(input.note === undefined ? {} : { note: input.note }),
      });
    },
    indexRevisionPrune: async (input): Promise<RevisionPruneReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      const jobs = new IndexJobLedger(root);
      // The ledger is read immediately before the pass so a live index job
      // cannot have its manifest collected by a plan built from a stale list.
      // A refusal returns before the lease is taken, so nothing is deleted.
      const ledger = await readIndexJobManifestsForGc(jobs);
      if (ledger.status === 'refused') return ledger;
      const generations = await readProviderGenerationManifestsForGc(new ProviderGenerationLedger(root));
      if (generations.status === 'refused') return generations;
      // Only the mutating pass takes the U28 fence; a plan stays read-only and
      // unfenced, exactly like the artifact GC verbs.
      const lease = input.dryRun
        ? undefined
        : { store: new GcLeaseStore(root), ownerId: gcLeaseOwnerId(), ttlMs: GC_LEASE_TTL_MS };
      return pruneRevisionManifests({
        refs: new CanonicalRefStore(root),
        manifests: new CanonicalManifestStore(root),
        pins: new RevisionPinRegistry(root),
        overlays: new GoalOverlayStore(root),
        indexJobManifestIds: ledger.manifestIds,
        providerGenerationManifestIds: generations.manifestIds,
        dryRun: input.dryRun,
        now: new Date(),
        ...(lease === undefined ? {} : { lease }),
      });
    },
    indexRepair: async (input): Promise<CanonicalStoreRepairReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      // Only the removal pass takes the U28 fence; a dry run stays read-only
      // and unfenced. The strict manifest store makes a corrupt row abort the
      // plan instead of reading as "missing" and dropping a live pin.
      const lease = input.dryRun
        ? undefined
        : { store: new GcLeaseStore(root), ownerId: gcLeaseOwnerId(), ttlMs: GC_LEASE_TTL_MS };
      return repairCanonicalStore({
        refs: new CanonicalRefStore(root),
        manifests: new CanonicalManifestStore(root, { strictReads: true }),
        pins: new RevisionPinRegistry(root),
        overlays: new GoalOverlayStore(root),
        dryRun: input.dryRun,
        now: new Date(),
        ...(lease === undefined ? {} : { lease }),
      });
    },
    indexGc: async (input): Promise<GcCycleReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      // Only the mutating pass takes the U28 fence; a dry run stays read-only
      // and unfenced, exactly like the expire verb.
      const lease = input.dryRun
        ? undefined
        : { store: new GcLeaseStore(root), ownerId: gcLeaseOwnerId(), ttlMs: GC_LEASE_TTL_MS };
      return runCanonicalGc(root, {
        dryRun: input.dryRun,
        graceMs: input.graceMs,
        ...(lease === undefined ? {} : { lease }),
      });
    },
    indexMaintenance: async (input): Promise<MaintenanceCycleReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      const now = new Date();
      // Real measured pressure: the gate refuses unmeasurable headroom and
      // skips below threshold or under reader pressure instead of inferring
      // safety. The passive checkpoint stays bounded and non-blocking.
      const database = getWorkspaceState().database;
      const physical = await database.physicalMetrics();
      return runMaintenanceCycle({
        physical: {
          databaseBytes: physical.databaseBytes,
          freelistBytes: physical.freelistBytes,
          freelistRatio: physical.freelistRatio,
          compactionRecommended: physical.compactionRecommended,
          // A checkpoint a reader blocked is the only cross-process pressure
          // signal a one-shot CLI can observe.
          checkpointBusy: physical.checkpoint.busy,
        },
        diskFreeBytes: availableDiskBytes(dataPath),
        // This process is the only reader it can prove: it holds no
        // long-lived transaction of its own.
        activeReaderCount: 0,
        ownerId: gcLeaseOwnerId(),
        workspaceId: 'canonical-store',
        now,
        ttlMs: GC_LEASE_TTL_MS,
        leaseStore: new GcLeaseStore(root),
        controller: sharedProcessResourceAdmissionController(),
        resourceClass: 'verification_heavy',
        admissionCost: DEFAULT_VERIFICATION_HEAVY_ADMISSION_COST,
        // The cycle holds the single-owner fence for the whole pass, so the GC
        // closure renews and asserts that same record instead of taking a
        // second lease, which would self-deny while the record is live.
        runGcQuarantine: (fence) => runCanonicalGc(root, {
          dryRun: input.dryRun,
          graceMs: DEFAULT_GC_GRACE_MS,
          heldFence: {
            store: fence.store,
            ownerId: fence.ownerId,
            generation: fence.generation,
            ttlMs: fence.ttlMs,
            grantedAt: fence.grantedAt,
          },
        }),
        // A dry run reports the compaction the pressure gate admitted; an
        // apply vacuums and truncates under the fence the cycle already holds.
        compactStore: input.dryRun
          ? async (): Promise<MaintenanceCompactionReport> => ({ status: 'planned', reason: 'pressure-justified' })
          : async (): Promise<MaintenanceCompactionReport> => database.compact(),
        // Strict reads: a corrupt manifest must degrade the verdict instead of
        // reading as "missing" and hiding a live binding.
        verifyStore: () => verifyCanonicalStore({
          refs: new CanonicalRefStore(root),
          manifests: new CanonicalManifestStore(root, { strictReads: true }),
          pins: new RevisionPinRegistry(root),
          overlays: new GoalOverlayStore(root),
        }),
      });
    },
    indexGcExpire: async (input): Promise<GcExpireReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      const artifacts = new CanonicalArtifactStore(root);
      const jobs = new IndexJobLedger(root);
      // A refusal returns before the lease is taken, so nothing is released.
      const ledger = await readIndexJobManifestsForGc(jobs);
      if (ledger.status === 'refused') return ledger;
      const generations = await readProviderGenerationManifestsForGc(new ProviderGenerationLedger(root));
      if (generations.status === 'refused') return generations;
      // Only the mutating pass takes the U28 fence and owns the delete
      // callbacks; a plan is read-only and unfenced.
      const lease = input.dryRun
        ? undefined
        : { store: new GcLeaseStore(root), ownerId: gcLeaseOwnerId(), ttlMs: GC_LEASE_TTL_MS };
      return expireGcQuarantine({
        refs: new CanonicalRefStore(root),
        manifests: new CanonicalManifestStore(root),
        pins: new RevisionPinRegistry(root),
        overlays: new GoalOverlayStore(root),
        quarantine: new ArtifactQuarantineStore(root),
        artifacts,
      }, {
        indexJobManifestIds: ledger.manifestIds,
        providerGenerationManifestIds: generations.manifestIds,
        now: new Date(),
        // Each quarantine row carries its own grace deadline; the cycle-level
        // window is unused by the expire pass, but the contract requires it.
        graceMs: 0,
        dryRun: input.dryRun,
        ...(lease === undefined ? {} : {
          // Artifact-key rows name a record this store owns, so deleting the
          // record is the physical delete. Content-hash rows deliberately get
          // no callback: the canonical store holds no content-addressed bytes
          // (Git owns them), so releasing the ledger row is all there is.
          //
          // A failed delete aborts the pass instead of releasing the row: the
          // ledger must keep the evidence until the record is really gone, or
          // a permission error would silently orphan the artifact. An
          // already-missing record is a no-op, so a retry after a failure
          // converges. `delete` is the fail-closed call: it throws for any
          // failure other than "already gone", and it never reads the record,
          // so an unreadable or corrupt file can still be removed by path.
          //
          // The cause is preserved in the message: without it an operator sees
          // only which key failed, not whether the store is read-only, out of
          // space or unreadable.
          deleteStoredArtifact: async (repositoryId: string, artifactKey: string): Promise<void> => {
            try {
              await artifacts.delete(repositoryId, artifactKey);
            } catch (error) {
              const cause = error instanceof Error ? error.message : String(error);
              throw new Error(`failed to delete canonical artifact ${artifactKey} in ${repositoryId}: ${cause}`);
            }
          },
          lease,
        }),
      });
    },
    indexGcStatus: async (): Promise<GcStatusReport> => {
      const dataPath = resolveDataPathFromShared();
      assertStorageIdentitySafe(dataPath);
      const root = path.join(dataPath, 'canonical');
      // Read-only: the lease is inspected, never acquired, and the ledger is
      // listed without a reachability plan.
      return gcStatus(
        { quarantine: new ArtifactQuarantineStore(root), lease: new GcLeaseStore(root) },
        { now: new Date() },
      );
    },
    contextBrokerSnapshot: async (workspaceId: string): Promise<ContextBrokerSnapshotView> => {
      // Read-only: `load` opens the persisted snapshot without a mutation
      // transaction, so a status read never rewrites durable broker state.
      const broker = new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).load(workspaceId);
      if (broker === null) return EMPTY_CONTEXT_BROKER_SNAPSHOT;
      return { capsules: broker.capsules.list(), leases: broker.leases.list() };
    },
    contextBrokerPutCapsule: async (workspaceId: string, filePath: string): Promise<ContextCapsule> => {
      const parsed = parseContextBrokerPrimaryCapsule(fs.readFileSync(filePath, 'utf8'), workspaceId);
      if (!parsed.ok) throw new Error(parsed.error.message);
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).putCapsule(workspaceId, parsed.value);
    },
    contextBrokerSelectEvidence: async (
      workspaceId: string,
      capsuleId: string,
      filePath: string,
    ): Promise<ContextSelectionReceipt> => {
      const parsed = parseContextBrokerSelectEvidenceCandidates(fs.readFileSync(filePath, 'utf8'));
      if (!parsed.ok) throw new Error(parsed.error.message);
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).selectEvidence(workspaceId, capsuleId, parsed.value);
    },
    contextBrokerFreshEvidence: async (
      workspaceId: string,
      capsuleId: string,
      filePath: string,
      currentExecutionGeneration?: number,
    ): Promise<ContextFreshEvidenceResult> => {
      const parsed = parseContextBrokerFreshEvidenceFingerprints(fs.readFileSync(filePath, 'utf8'));
      if (!parsed.ok) throw new Error(parsed.error.message);
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).freshEvidence(workspaceId, capsuleId, parsed.value, currentExecutionGeneration);
    },
    contextBrokerLineage: async (
      workspaceId: string,
      capsuleId: string,
    ): Promise<readonly ContextCapsule[]> => {
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).lineage(workspaceId, capsuleId);
    },
    contextBrokerReclaim: async (
      workspaceId: string,
      candidates: ContextReclaimCandidates,
    ): Promise<ContextBrokerReclaimResult> => {
      // Reclaim uses the server clock so an expired lease cannot block a
      // candidate based on a caller-supplied timestamp.
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).reclaim(workspaceId, candidates, Date.now());
    },
    contextBrokerAcquireLease: async (workspaceId: string, lease: ContextLease): Promise<ContextLease> => {
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).acquireLease(workspaceId, lease);
    },
    contextBrokerRenewLease: async (
      workspaceId: string,
      leaseId: string,
      ownerId: string,
      expiresAtMs: number,
    ): Promise<ContextLease> => {
      // Renewal checks liveness against the server clock, never a caller time.
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).renewLease(workspaceId, leaseId, ownerId, expiresAtMs, Date.now());
    },
    contextBrokerReleaseLease: async (workspaceId: string, leaseId: string, ownerId: string): Promise<boolean> => {
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).releaseLease(workspaceId, leaseId, ownerId);
    },
    contextBrokerReleaseLeasesByOwner: async (workspaceId: string, ownerId: string): Promise<number> => {
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).releaseLeasesByOwner(workspaceId, ownerId);
    },
    contextBrokerDelegate: async (
      workspaceId: string,
      parentCapsuleId: string,
      input: DeriveChildCapsuleInput,
    ): Promise<ContextCapsule> => {
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).delegate(workspaceId, parentCapsuleId, input);
    },
    contextBrokerCompleteDelegation: async (
      workspaceId: string,
      parentCapsuleId: string,
      childCapsuleId: string,
      ownerId: string,
      filePath: string,
    ): Promise<DelegatedContextCompletion> => {
      const parsed = parseContextBrokerDelegatedResult(fs.readFileSync(filePath, 'utf8'));
      if (!parsed.ok) throw new Error(parsed.error.message);
      return new ContextBrokerService(
        new SqliteContextBrokerSnapshotRepository(getWorkspaceState().database),
      ).completeDelegation(workspaceId, parentCapsuleId, childCapsuleId, parsed.value, ownerId);
    },
    publishCredential: async (
      command: PublishCredentialCommand,
      write: (text: string) => void,
      writeError: (text: string) => void,
    ): Promise<number> => {
      const state = getWorkspaceState();
      const credential = new SqlitePublishCredentialRepository({
        database: state.database,
        secretStore: getSecretStore(),
      });
      const audit = getAuditService();
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      // #297 §5 startup sweep: an abandoned lease must not survive the next
      // credential command. `sweepExpired` fails closed to 0, so it cannot block.
      const swept = await credential.sweepExpired(Date.now(), traceId);
      await recordPublishCredentialSweep(audit, {
        reclaimed: swept,
        ...(traceId === undefined ? {} : { traceId }),
      });
      return runPublishCredentialCommand(command, {
        credential,
        audit,
        ...(traceId === undefined ? {} : { traceId }),
        resolveWorkspace: async (workspaceReference: string) => {
          const workspace = await resolveWorkspaceReference(workspaceReference);
          return workspace.ok
            ? ok({ id: workspace.value.id, rootPath: workspace.value.rootPath })
            : workspace;
        },
        resolvePushUrls: resolveGitPushUrls,
        readSecret: readPublishCredentialSecret,
        resolveDeployment: async () => ok(await resolvePublishCredentialDeployment()),
        inspect: (leaseId: string) => credential.inspect(leaseId),
      }, write, writeError);
    },
    web: async (options?: WebRunOptions): Promise<Result<WebRunResult>> => runWeb(options),
    approvalsList: async (input): Promise<Result<readonly PendingApprovalRow[]>> => {
      const now = Date.now();
      // The operator inbox is the production sweep point: a request past its
      // deadline is terminal, so it leaves the pending list and becomes history.
      if (input.sweepExpired !== false) {
        await getApprovalService().expirePendingApprovals(input.workspaceId, now);
      }
      const listed = await getApprovalService().listPendingRequests({
        workspaceId: input.workspaceId,
        now,
      });
      if (!listed.ok) {
        return err(appError(
          'INTERNAL_ERROR',
          listed.reason === 'store-failed'
            ? 'The approval store could not be read, so the pending inbox is unknown rather than empty'
            : 'The approval inbox request was refused as malformed',
          true,
        ));
      }
      return ok(listed.requests);
    },
    approvalsHistory: async (input): Promise<Result<readonly HistoryApprovalRow[]>> => {
      const now = Date.now();
      await getApprovalService().expirePendingApprovals(input.workspaceId, now);
      const listed = await getApprovalService().listApprovalHistory({
        workspaceId: input.workspaceId,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        now,
      });
      if (!listed.ok) {
        return err(appError(
          'INTERNAL_ERROR',
          listed.reason === 'store-failed'
            ? 'The approval store could not be read, so the decided history is unknown rather than empty'
            : 'The approval history request was refused as malformed',
          true,
        ));
      }
      return ok(listed.rows);
    },
    approvalsEnroll: (serialized: string): Result<void> => {
      try {
        getWorkspaceState().settings.set(APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY, serialized);
        return ok(undefined);
      } catch (error) {
        return err(appError(
          'INTERNAL_ERROR',
          `The operator credential could not be stored (${error instanceof Error ? error.message : String(error)}). Nothing was enrolled.`,
          true,
        ));
      }
    },
    approvalsOperatorCredential: (): string | null => getWorkspaceState().settings.get(APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY),
    approvalsBroker: async (input, write): Promise<Result<void>> => {
      const brokerService = createApprovalBrokerService({
        getApprovalService,
        operatorCredential: () => getWorkspaceState().settings.get(APPROVAL_OPERATOR_CREDENTIAL_SETTING_KEY),
      });
      const started = await startApprovalBrokerServer({
        socketPath: input.socketPath,
        callerGroupAccess: input.groupAccess,
        service: brokerService,
        decisionDialog: requestBrokerDecisionWithOperatingSystemDialog,
        operatorSecretPrompt: requestBrokerOperatorSecretWithOperatingSystemDialog,
      });
      if (!started.ok) return started;
      write(`Approval broker listening on ${started.value.socketPath}. A caller can create and read requests; decisions require the broker-owned operator secret prompt and dialog. Stop it with Ctrl-C.`);
      // The broker is a long-running surface: it serves until the operator stops it.
      await new Promise<void>((resolve) => {
        const stop = (): void => resolve();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      await started.value.close();
      return ok(undefined);
    },
    approvalsDecide: async (input): Promise<Result<DecidedApprovalRow>> => {
      const decided = await getApprovalService().decideClientReply({
        reply: input.reply,
        workspaceId: input.workspaceId,
        now: Date.now(),
      });
      if (!decided.ok) return err(appError('INVALID_INPUT', approvalDecisionRefusalMessage(decided.reason)));
      return ok({ requestId: decided.requestId, state: decided.state });
    },
    toolsList: async (): Promise<readonly ToolSummary[]> => {
      const registry = await getToolRegistry();
      return registry.listExposedDefinitions().map((tool) => {
        const inputSchema = registry.describeInputJsonSchema(tool.name);
        return {
          name: tool.name,
          description: tool.description,
          ...(inputSchema === undefined ? {} : { inputSchema }),
          permission: tool.permission,
          annotations: tool.annotations,
        };
      });
    },
    toolsCall: async (name: string, args: Record<string, unknown>, traceId?: string): Promise<Result<unknown>> => {
      const response = await (await getToolRegistry()).invoke(
        name,
        args,
        traceId === undefined ? undefined : { traceId },
      );
      if (response.isError) {
        const errorText = response.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
        return err(appError('INTERNAL_ERROR', errorText || `Tool ${name} failed`));
      }
      return ok(response);
    },
    gateCheck: async (command: GateCheckCommand): Promise<Result<{ readonly lines: readonly string[]; readonly exitCode: number }>> => {
      const state = getWorkspaceState();
      const workspaces = await state.service.list();
      const target = workspaces.find((workspace) => workspace.id === command.workspaceId);
      if (target === undefined) {
        return err(appError('WORKSPACE_NOT_FOUND', `Workspace ${command.workspaceId} is not registered`, true));
      }
      // The reconciliation port lives on the runtime, so the gate borrows the
      // same ledger view the tools use instead of opening a second one.
      await getToolRegistry();
      const reconciliation = mcpRuntime?.services.goalWorktrees;
      if (reconciliation === undefined) {
        return err(appError('INTERNAL_ERROR', 'Goal worktree reconciliation is unavailable'));
      }
      const actor = { clientId: 'cli', sessionId: 'cli' };
      const traceId = parseTraceparent(process.env.TRACEPARENT ?? '')?.traceId;
      const journal = new SqliteWorkspaceJournalRepository(state.database);
      const goalRuntimeSnapshots = new SqliteGoalRuntimeSnapshotRepository(state.database);
      const goalRuntimeProjections = new Map<string, GoalRuntimeProjection>();
      for (const workspace of workspaces) {
        if (workspaceLifecycleKind(workspace) !== 'goal' || workspace.goalId === undefined) continue;
        const snapshot = await goalRuntimeSnapshots.getGoalRuntimeSnapshot(workspace.goalId);
        if (snapshot !== null) goalRuntimeProjections.set(workspace.goalId, snapshot.projection);
      }
      const preview = createGoalWorktreeRemovalPreviewPort({ reconciliation });
      // The gate must refuse what the lifecycle path refuses. `reconcileLifecycle`
      // protects the Active Project selection and any workspace an open goal is
      // still attached to; without the same list here a protected workspace can
      // be classified `retention_candidate` and the gate can report `allowed`
      // for a worktree the lifecycle path would have called `protected_workspace`.
      // Both paths ask the same assembly so the lists cannot drift apart.
      const cleanupInputs = await goalWorkspaceCleanupInputs({
        settings: state.settings,
        goals: new SqliteGoalRepository(state.database),
        journal,
        workspaces,
      });
      const ports: CloseGatePorts = {
        cleanup: createGoalWorkspaceCleanupPort({
          cleanupInputs,
          goalRuntimeProjections,
          evaluate: (evaluationOptions) => state.service.evaluateGoalWorkspaceCleanup(evaluationOptions),
        }),
        removal: async (request) => {
          const previewed = await preview.preview({
            workspaceId: request.workspaceId,
            worktreePath: request.worktreePath,
            actor,
            ...(traceId === undefined ? {} : { traceId }),
          });
          if (!previewed.ok) return previewed;
          return ok({
            worktreePath: previewed.value.worktreePath,
            status: previewed.value.status,
            blockers: previewed.value.blockers,
            blockerDetails: previewed.value.blockerDetails,
          });
        },
        completion: async (request) => {
          const classified = await reconciliation.classify({
            workspaceId: request.workspaceId,
            actor,
            ownershipScope: 'client',
            ...(traceId === undefined ? {} : { traceId }),
          });
          if (!classified.ok) return classified;
          return ok(goalCompletionWorktreeBlockers(classified.value.entries));
        },
      };
      return runCloseGate({
        ports,
        workspaceId: command.workspaceId,
        ...(command.goalId === undefined ? {} : { goalId: command.goalId }),
        worktrees: command.worktrees,
        // Evidence lives beside the other stores in the checkout the gate is
        // asked about, so a receipt stays discoverable after a session handoff.
        receiptDirectory: path.join(target.realRootPath || target.rootPath, '.unified-mpc', 'gates'),
        dryRun: command.dryRun,
        json: command.json,
      });
    },
  };
}

const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
let isDirectlyExecuted = false;
try {
  const thisFile = fileURLToPath(import.meta.url);
  isDirectlyExecuted = entryFile === thisFile || (
    entryFile.endsWith('/dist/index.js') ||
    entryFile.endsWith('/dist/index') ||
    entryFile.endsWith('/bin/unified-mpc') ||
    entryFile.endsWith('/bin/unified-mcp') ||
    entryFile.endsWith('/src/index.ts')
  );
} catch {
  isDirectlyExecuted = false;
}

if (isDirectlyExecuted) {
  const deps = createDefaultCliDependencies();
  runCli(process.argv.slice(2), deps).then((exitCode) => {
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
    const cmd = process.argv[2];
    if (cmd !== 'web') {
      process.exit(0);
    }
    const shutdown = (): void => {
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch((err) => {
    process.stderr.write(`Fatal CLI error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
