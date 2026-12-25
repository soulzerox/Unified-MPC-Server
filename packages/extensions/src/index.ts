export type {
  DiscoveredMcpServer,
  ExtensionsMode,
  ExtensionsService,
  ExtensionsSettings,
  MandatoryMcpBootstrapResult,
  MandatoryMcpServerStatus,
  McpServerLaunchConfig,
  McpServerListItem,
  McpToolSummary,
  McpTraceMetadata,
  ResolvedPolicyEntry,
  RuntimePolicySnapshot,
  SkillContent,
  SkillSummary,
} from './types.js';
export { DEFAULT_EXTENSIONS_SETTINGS, DEFAULT_MANDATORY_MCP_SERVERS, EXTENSIONS_SETTINGS_SCHEMA_VERSION } from './types.js';
export { isServerEnabled, isSkillRootEnabled, parseExtensionsSettings } from './allowlist.js';
export { configuredPolicies, reconcileRuntimePolicies } from './runtime-policy.js';
export {
  ensureExtensionsSettingsMigrated,
  migrateExtensionsSettings,
  type ExtensionsSettingsMigrationNotice,
  type ExtensionsSettingsMigrationNoticeCode,
  type ExtensionsSettingsMigrationResult,
  type ExtensionsSettingsStore,
  type PersistedExtensionsSettingsMigrationReport,
} from './settings-migration.js';
export { SkillCatalog, parseSkillMarkdown, skillQueryIsRanked } from './skill-catalog.js';
export {
  SkillInventoryAuditService,
  type SkillInventoryAuditEntry,
  type SkillInventoryAuditName,
  type SkillInventoryAuditOptions,
  type SkillInventoryAuditReport,
  type SkillInventoryAuditRoot,
  type SkillInventoryAuditSkipped,
  type SkillInventoryAuditSummary,
  type SkillInventoryCanonicalState,
  type SkillInventoryClassification,
} from './skill-inventory-audit.js';
export {
  McpLegacyDriftAuditService,
  type McpLegacyDriftAuditOptions,
  type McpLegacyDriftCanonicalState,
  type McpLegacyDriftClassification,
  type McpLegacyDriftEntry,
  type McpLegacyDriftName,
  type McpLegacyDriftReport,
  type McpLegacyDriftSource,
  type McpLegacyDriftSummary,
} from './mcp-legacy-drift-audit.js';
export { McpConfigLoader, exclusionReason, normalizeLaunchConfig, stripJsonComments } from './mcp-config-loader.js';
export {
  McpSessionManager,
  defaultMcpClientFactory,
  mcpClientSession,
  type McpClientFactory,
  type McpClientSession,
} from './mcp-session-manager.js';
export {
  ProcessManagerMcpClientFactory,
  PipeTransport,
  type CapabilityWorkerPipes,
  type CapabilityWorkerSource,
  type ProcessManagerMcpClientFactoryOptions,
} from './capability-worker-client-factory.js';
export {
  PrivateFdStdioClientTransport,
  type PrivateFdStdioClientTransportOptions,
} from './private-fd-stdio-transport.js';
export {
  createPrivateFdAuthorizedClientFactory,
  type PrivateFdAuthorizedClientFactoryOptions,
  type PrivateFdSessionBootstrap,
} from './private-fd-authorized-client.js';
export { LocalExtensionsService, type LocalExtensionsServiceOptions } from './extensions-service.js';
export {
  CanonicalExtensionRegistry,
  canonicalExtensionRegistryPath,
  reconcileCanonicalExtensionCandidates,
  type CanonicalExtensionCandidate,
  type CanonicalExtensionCompatibility,
  type CanonicalExtensionCompatibilityState,
  type CanonicalExtensionEntry,
  type CanonicalExtensionHostProfile,
  type CanonicalExtensionKind,
  type CanonicalExtensionOriginType,
  type CanonicalExtensionProvenance,
  type CanonicalExtensionRegistryOptions,
  type CanonicalExtensionRegistrySnapshot,
} from './canonical-extension-registry.js';
export {
  buildCanonicalExtensionMigrationManifest,
  type CanonicalExtensionCutoverBlocker,
  type CanonicalExtensionCutoverDecision,
  type CanonicalExtensionMigrationCandidate,
  type CanonicalExtensionMigrationClassification,
  type CanonicalExtensionMigrationConflictReason,
  type CanonicalExtensionMigrationManifest,
  type CanonicalExtensionMigrationManifestEntry,
  type CanonicalExtensionMigrationSource,
  type CanonicalExtensionMigrationSummary,
} from './canonical-extension-migration-manifest.js';
export {
  CanonicalMcpMigrationStager,
  type CanonicalMcpMigrationSkipReason,
  type CanonicalMcpMigrationSkippedEntry,
  type CanonicalMcpMigrationStagedServer,
  type CanonicalMcpMigrationStageResult,
  type CanonicalMcpMigrationStagerOptions,
} from './canonical-mcp-migration-stager.js';
export {
  CanonicalMcpMigrationCutoverStateStore,
  type CanonicalMcpMigrationActiveGeneration,
  type CanonicalMcpMigrationCutoverActivation,
  type CanonicalMcpMigrationCutoverRollback,
  type CanonicalMcpMigrationCutoverState,
  type CanonicalMcpMigrationRollbackTarget,
  type CanonicalMcpMigrationCutoverStateStoreOptions,
} from './canonical-mcp-migration-cutover-state.js';
export {
  CanonicalSkillMigrationStager,
  fingerprintCanonicalSkillDirectory,
  type CanonicalSkillMigrationSkipReason,
  type CanonicalSkillMigrationSkippedEntry,
  type CanonicalSkillMigrationStagedSkill,
  type CanonicalSkillMigrationStageResult,
  type CanonicalSkillMigrationStagerOptions,
} from './canonical-skill-migration-stager.js';
export {
  CanonicalSkillMigrationDryRunVerifier,
  type CanonicalSkillMigrationDryRunResolvedSkill,
  type CanonicalSkillMigrationDryRunResult,
} from './canonical-skill-migration-dry-run.js';
export {
  CanonicalSkillMigrationCutoverStateStore,
  type CanonicalSkillMigrationActiveGeneration,
  type CanonicalSkillMigrationCutoverActivation,
  type CanonicalSkillMigrationCutoverRollback,
  type CanonicalSkillMigrationCutoverState,
  type CanonicalSkillMigrationRollbackTarget,
  type CanonicalSkillMigrationCutoverStateStoreOptions,
} from './canonical-skill-migration-cutover-state.js';
export {
  EXTENSIONS_SETTINGS_KEY,
  createLocalExtensionsService,
  type CreateLocalExtensionsOptions,
} from './create-local-extensions.js';
export {
  IdeSyncService,
  DEFAULT_POLICIES,
  POLICY_BLOCK_START,
  POLICY_BLOCK_END,
  replaceOrAppendPolicyBlock,
  writeAtomic,
  type IdeSyncOptions,
  type ManagedPolicyRepairOptions,
  type ManagedPolicyRepairReport,
  type PolicyEntry,
  type PolicyPriority,
  type SyncTarget,
} from './ide-sync.js';
export {
  InstallerService,
  type InstallExtensionScope,
  type InstallTarget,
  type InstallScope,
  type InstallSkillInput,
  type InstallSkillResult,
  type InstallServerInput,
  type InstallServerResult,
  type InstallerLegacyAuditInput,
  type InstallerLegacyAuditOutcome,
  type InstallerLegacyAuditSink,
  type InstallerServiceOptions,
} from './installer.js';
export {
  PrunerService,
  cleanOrphanedArtifacts,
  type PruneSkillInput,
  type PruneSkillResult,
  type LegacySkillDuplicate,
  type LegacyServerDuplicate,
  type PruneServerInput,
  type PruneServerResult,
  type PrunerServiceOptions,
} from './pruner.js';



