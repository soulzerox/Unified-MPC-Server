import type { Result, ResultBudget } from '@unified-mpc/domain';
import type { PruneServerResult, PruneSkillResult } from './pruner.js';

export type ExtensionsMode = 'enable_all' | 'allowlist';
export type PolicyResourceType = 'server' | 'skill' | 'capability';
export type PolicySource = 'configured' | 'discovered';

export interface PolicyEntry {
  readonly id: string;
  readonly resourceId: string;
  readonly resourceType: PolicyResourceType;
  readonly mandatory: boolean;
  readonly enforcement: 'REALTIME' | 'EVERY_SESSION' | 'SAFETY_PRE_CHECK' | 'ON_DEMAND' | 'AUTO_ROUTE' | string;
  readonly directive: string;
  readonly requiredTools?: readonly string[];
  /** Parent-owned native capabilities that must exist for a capability policy to be available. */
  readonly requiredCapabilities?: readonly string[];
  /** Parent-owned allowlist of exact child tools proven safe to invoke as reads when the live MCP contract fingerprints match. */
  readonly readOnlyTools?: readonly string[];
}

export interface ResolvedPolicyEntry extends PolicyEntry {
  readonly priority: string;
  readonly source: PolicySource;
  readonly available: boolean;
  readonly resolvedResourceId?: string;
}

export interface RuntimePolicySnapshot {
  readonly ready: boolean;
  readonly policies: readonly ResolvedPolicyEntry[];
}

export interface McpServerLaunchConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly type?: string;
  readonly url?: string;
}

/** Bounded W3C trace metadata carried as MCP request `_meta` on child calls. */
export interface McpTraceMetadata {
  readonly traceparent: string;
}

export interface ExtensionsSettings {
  readonly mode: ExtensionsMode;
  readonly disabledServers: readonly string[];
  readonly enabledServers: readonly string[];
  readonly disabledSkillRoots: readonly string[];
  readonly extraSkillRoots: readonly string[];
  readonly extraMcpServers: Readonly<Record<string, McpServerLaunchConfig>>;
  readonly mandatoryMcpServers: readonly string[];
  readonly policies?: readonly PolicyEntry[];
  /**
   * Schema version of the persisted settings document. Documents written before
   * the native-capability topology omit it; `settings-migration.ts` reconciles
   * them to `EXTENSIONS_SETTINGS_SCHEMA_VERSION`.
   */
  readonly settingsVersion?: number;
}

export interface MandatoryMcpServerStatus {
  readonly name: string;
  readonly required: true;
  readonly connected: boolean;
  readonly pinned: boolean;
  readonly descriptorFingerprint?: string;
  readonly catalogFingerprint?: string;
  readonly tools: readonly string[];
  readonly requiredTools: readonly string[];
  readonly error?: string;
}

export interface MandatoryMcpBootstrapResult {
  readonly ready: boolean;
  readonly servers: readonly MandatoryMcpServerStatus[];
}

export type ExtensionTrustTier = 'bundled' | 'workspace' | 'user' | 'external';

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly trustTier: ExtensionTrustTier;
  readonly rootPath: string;
  readonly skillPath: string;
  readonly canonicalSkillPath?: string;
}

export interface SkillContent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly trustTier: ExtensionTrustTier;
  readonly path: string;
  readonly canonicalPath?: string;
  readonly content: string;
}

export interface DiscoveredMcpServer {
  readonly name: string;
  readonly source: string;
  readonly enabled: boolean;
  readonly excluded: boolean;
  readonly exclusionReason?: string;
  readonly config: McpServerLaunchConfig;
  /** Legacy config file the entry was read from; absent for registry/settings entries. */
  readonly configPath?: string;
}

export interface McpToolSummary {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
}

export interface ExternalMcpContractDrift {
  readonly detected: boolean;
  readonly reasons: readonly ('launch_config' | 'tool_catalog')[];
  readonly previousCatalogFingerprint?: string;
}

export interface ExternalMcpProvenance {
  readonly source: string;
  readonly trustTier: 'external';
  readonly namespace: string;
  readonly descriptorFingerprint: string;
  readonly catalogFingerprint: string;
  readonly drift: ExternalMcpContractDrift;
}

export interface McpResourceSummary {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface ExtensionsService {
  listSkills(input: { readonly query?: string; readonly source?: string }): Promise<Result<{ readonly skills: readonly SkillSummary[] }>>;
  readSkill(input: { readonly skillId: string; readonly relativePath?: string }): Promise<Result<SkillContent>>;
  listMcpServers(): Promise<Result<{ readonly servers: readonly McpServerListItem[] }>>;
  runtimePolicySnapshot(): Promise<Result<RuntimePolicySnapshot>>;
  bootstrapMandatoryMcpServers(signal?: AbortSignal, trace?: McpTraceMetadata): Promise<Result<MandatoryMcpBootstrapResult>>;
  describeMcpServer(input: { readonly server: string }, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<Result<{
    readonly server: string;
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly provenance: ExternalMcpProvenance;
    readonly tools: readonly (McpToolSummary & { readonly qualifiedName: string })[];
  }>>;
  listMcpResources(input: { readonly server: string }, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<Result<{
    readonly server: string;
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly resources: readonly McpResourceSummary[];
  }>>;
  callMcpTool(input: {
    readonly server: string;
    readonly tool: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly descriptorFingerprint?: string;
    readonly catalogFingerprint?: string;
  }, signal?: AbortSignal, budget?: ResultBudget, trace?: McpTraceMetadata): Promise<Result<unknown>>;
  /** Remove one canonical Skill from the parent-owned store without touching legacy client copies. */
  removeSkill(input: { readonly name: string; readonly traceId?: string }): Promise<Result<PruneSkillResult>>;
  /** Remove one canonical MCP server registration, stopping its live child session and managed source. */
  removeServer(input: { readonly name: string; readonly traceId?: string }): Promise<Result<PruneServerResult>>;
  close(): Promise<void>;
}

export interface McpServerListItem {
  readonly name: string;
  readonly source: string;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly pinned: boolean;
  readonly required: boolean;
  readonly state: 'connected' | 'degraded' | 'offline';
  readonly lastCheckedAt?: string;
  readonly lastError?: string;
  readonly excluded: boolean;
  readonly exclusionReason?: string;
  readonly command: string;
}

export const DEFAULT_MANDATORY_MCP_SERVERS = Object.freeze([] as const);

export const EXTENSIONS_SETTINGS_SCHEMA_VERSION = 2;

export const DEFAULT_EXTENSIONS_SETTINGS: ExtensionsSettings = Object.freeze({
  mode: 'enable_all',
  disabledServers: Object.freeze([]),
  enabledServers: Object.freeze([]),
  disabledSkillRoots: Object.freeze([]),
  extraSkillRoots: Object.freeze([]),
  extraMcpServers: Object.freeze({}),
  mandatoryMcpServers: DEFAULT_MANDATORY_MCP_SERVERS,
  settingsVersion: EXTENSIONS_SETTINGS_SCHEMA_VERSION,
});
