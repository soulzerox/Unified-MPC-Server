import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appError,
  boundedTraceContextRef,
  boundedTraceparent,
  createTraceSpanId,
  err,
  formatTraceparent,
  isApplicationAuthorized,
  isFullBypassAuthorization,
  isTraceId,
  isTraceSpanId,
  ok,
  parseTraceparent,
  sanitizeTraceAttributes,
  type InvocationAuthorization,
  type Result,
} from '@unified-mpc/domain';
import {
  goalWorktreeRemovalPreview,
  type FileActor,
  type GoalWorktreeBlocker,
} from '@unified-mpc/application';
import { capabilityDescriptors, EventLogCapabilityBackend, isCredentialEnvironmentKey, withCapabilityTraceId, type CapabilityDescriptor } from '@unified-mpc/capabilities';
import { skillQueryIsRanked } from '@unified-mpc/extensions';
import { createProcessTreeTerminator } from '@unified-mpc/process';
import { normalizeProjectProfile, type McpRuntimeTraceContext, type McpRuntimeTraceEntry } from '@unified-mpc/shared';
import {
  WORKTREE_DEPENDENCY_POLICY_VERSION,
  comparableHostPath,
  hostPathApi,
  isAbsoluteHostPath,
  normalizeHostPath,
  parseRuntimeVersion,
  prepareDependencyBootstrap,
  resolveManagedWorktreePath,
  runtimeDeploymentCleanupBlocker,
  type DependencyBootstrapPlan,
  type RuntimeDeploymentCleanupBlocker,
  type DependencyInstallCommand,
  type ResourceAdmissionController,
  type Workspace,
} from '@unified-mpc/workspace';
import { z } from 'zod';
import { traceMetadataForContext, type McpApplicationServices, type McpToolDefinition, type McpToolExecutionContext } from './tools/tool-types.js';
import { summarizeSkillCatalog } from './tools/skill-summary.js';
import { ContextEngine } from './context-engine.js';
import type { ActivityTelemetrySnapshot, ActivityTracker, ToolTelemetrySnapshot } from './activity-tracker.js';
import { ContextEconomyRuntime } from './context-economy.js';
import { IncrementalVerifier } from './incremental-verifier.js';
import { DatabaseRuntimeService } from './database-runtime.js';
import { DocumentRuntimeService } from './document-runtime.js';
import { LspRuntimeService } from './lsp-runtime.js';
import { withReplacementRecoveryDetails } from './replacement-recovery.js';
import { withCapabilityOwnerMetadata } from './request-scope.js';
import { truthfulUnavailable } from './tool-delivery-contract.js';
import { UPGRADE_TOOL_CATALOG, type UpgradeToolCatalogEntry } from './upgrade-catalog.js';
import {
  upgradeToolAnnotations,
  upgradeToolExecution,
  upgradeToolInputJsonSchema,
  upgradeToolOutputJsonSchema,
} from './upgrade-tool-contracts.js';
import { UpgradeRuntimeStateStore, type UpgradeRuntimeSessionState, type UpgradeRuntimeSharedState } from './upgrade-runtime-state-store.js';

interface RuntimeTask {
  readonly id: string;
  readonly kind: 'task' | 'delegate';
  readonly createdAt: string;
  readonly inputDigest: string;
  state: 'queued' | 'running' | 'completed' | 'cancelled';
  result?: unknown;
}

interface SessionCheckpoint {
  readonly id: string;
  readonly createdAt: string;
  readonly summary: string;
  readonly inputDigest: string;
}

interface CacheCounters {
  hits: number;
  misses: number;
  bytesSaved: number;
  generation: number;
}

interface SearchCatalogEntry extends UpgradeToolCatalogEntry {
  readonly primitive?: boolean;
  readonly auditTarget?: string;
}

interface SearchEntryIndex {
  readonly normalizedName: string;
  readonly nameTokens: ReadonlySet<string>;
  readonly tagTokens: ReadonlySet<string>;
  readonly description: string;
  readonly schemaFields: readonly {
    readonly field: string;
    readonly tokens: readonly string[];
  }[];
}

interface RankedToolCandidate {
  readonly name: string;
  readonly score: number;
  readonly reasonCodes: readonly string[];
  readonly permission: UpgradeToolCatalogEntry['permission'];
  readonly permissionMetadata: {
    readonly permission: UpgradeToolCatalogEntry['permission'];
    readonly authorization: 'not_granted_by_ranking';
    readonly destructiveHint: boolean;
  };
  readonly rankingSignals: {
    readonly readiness: UpgradeToolCatalogEntry['deliveryState'];
    readonly schemaMatchedFields: readonly string[];
    readonly telemetrySamples: number;
    readonly successRate: number | null;
    readonly p95LatencyMs: number | null;
  };
  readonly source: 'primitive' | 'upgrade';
  readonly tags: readonly string[];
  readonly phase: number;
}

interface RuntimePluginDescriptor {
  readonly name: string;
  enabled: boolean;
  readonly source: string;
  readonly version: string;
  readonly trustTier: 'external';
  readonly namespace: string;
}

interface WorktreeDependencyPolicyState {
  readonly policyVersion: typeof WORKTREE_DEPENDENCY_POLICY_VERSION;
  readonly disposition: 'adopt' | 'grandfather';
  readonly status: 'pending_bootstrap' | 'ready' | 'blocked' | 'unsupported' | 'skipped' | 'bootstrap_failed' | 'grandfathered';
  readonly installMode: 'frozen' | 'mutable';
  readonly lastBootstrapResult: 'pending' | 'installed' | 'skipped' | 'failed';
  readonly strategyId?: string;
  readonly ecosystem?: string;
  readonly packageManager?: string;
  readonly packageManagerVersion?: string;
  readonly runtimeVersion?: string;
  readonly sharedStoreIdentity?: string;
  readonly localRuntimeIdentity?: string;
  readonly resourcePoolId?: string;
  readonly resourcePoolPath?: string;
  readonly runtimeView?: 'global_virtual_store' | 'centralized_env' | 'local';
  readonly linkMode?: 'symlink' | 'hardlink' | 'reflink' | 'copy' | 'local';
  readonly crossFilesystem?: 'unknown';
  readonly compatibilityIdentity?: string;
  readonly migrationPhase?: 'legacy_detected' | 'migration_pending' | 'waiting_for_idle' | 'preparing_shared_runtime' | 'validating' | 'activating' | 'reclaiming_legacy_bytes' | 'migrated' | 'migration_blocked';
  readonly resourceFallbackReason?: string;
  readonly emergencyOverride?: true;
  readonly blockingReasons: readonly string[];
  readonly integration: 'bounded_runtime_v1' | 'dependency_resource_manager_v1';
}

export interface WorktreeLedgerEntry {
  readonly workspaceId: string;
  readonly worktreePath: string;
  readonly ref: string;
  readonly owner: string;
  readonly ownerSessionId?: string;
  readonly createdAt: string;
  readonly dependencyPolicy: WorktreeDependencyPolicyState;
}

type WorktreeTopologyClassification = 'canonical' | 'noncanonical' | 'unresolved';

interface WorktreeTopologyAnomaly {
  readonly workspaceId: string;
  readonly worktreePath: string;
  readonly classification: Exclude<WorktreeTopologyClassification, 'canonical'>;
  readonly reason: string;
}

interface WorktreeTopologyDiagnostics {
  readonly totalEntries: number;
  readonly scannedEntries: number;
  readonly canonicalEntries: number;
  readonly noncanonicalEntries: number;
  readonly unresolvedEntries: number;
  readonly truncated: boolean;
  readonly anomalies: readonly WorktreeTopologyAnomaly[];
  readonly mutationPolicy: 'diagnostic-only-preserve-existing-work';
  readonly remediationOwner: 'lifecycle-janitor';
}

interface SelfHealFix {
  readonly id: string;
  readonly kind: 'reindex_workspace' | 'cancel_stale_task';
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly description: string;
  readonly reversible: boolean;
  readonly requiresConfirmation: boolean;
}

const PRIMITIVE_SEARCH_ENTRIES: readonly SearchCatalogEntry[] = [
  primitiveEntry('workspace_list', 'List registered workspaces.', 'READ', ['workspace', 'read']),
  primitiveEntry('workspace_bootstrap', 'Load and fingerprint the workspace engineering harness and verify required native capabilities before code mutation.', 'READ', ['workspace', 'harness', 'bootstrap', 'code', 'read']),
  primitiveEntry('prepare_code_change', 'Run mandatory pre-edit diagnostics and authorize one development-artifact path for the active harness session.', 'READ', ['workspace', 'harness', 'code', 'pre-edit', 'read']),
  primitiveEntry('workspace_tree', 'Read a bounded registered workspace tree.', 'READ', ['workspace', 'tree', 'read']),
  primitiveEntry('read_file', 'Read one guarded workspace file.', 'READ', ['workspace', 'file', 'read']),
  primitiveEntry('read_files', 'Read multiple guarded workspace files.', 'READ', ['workspace', 'file', 'read']),
  primitiveEntry('search_files', 'Search guarded workspace file paths.', 'READ', ['workspace', 'search', 'read']),
  primitiveEntry('search_text', 'Search guarded workspace text.', 'READ', ['workspace', 'search', 'read']),
  primitiveEntry('skills_install', 'Install a validated local or HTTPS Git Agent Skill into the canonical parent-owned Unified MCP skill store.', 'WRITE', ['skills', 'install', 'git', 'url', 'unified-mpc']),
  primitiveEntry('skills_remove', 'Remove one installed Skill from the canonical parent-owned Unified MCP skill store without touching legacy client copies.', 'DANGEROUS', ['skills', 'remove', 'uninstall', 'unified-mpc']),
  primitiveEntry('mcp_install', 'Install or register a child MCP server in the canonical parent-owned Unified MCP registry; stdio accepts a command or HTTPS Git source and HTTP/SSE accept endpoint URLs.', 'WRITE', ['mcp', 'install', 'git', 'url', 'gateway', 'unified-mpc']),
  primitiveEntry('mcp_remove', 'Remove one child MCP server from the canonical parent-owned Unified MCP registry and stop its live child session without touching legacy client configs.', 'DANGEROUS', ['mcp', 'remove', 'uninstall', 'gateway', 'unified-mpc']),
  primitiveEntry('git', 'Run a guarded Git operation.', 'EXECUTE', ['git', 'execute']),
  primitiveEntry('write_file', 'Guarded text file creation or replacement with checkpoint protection; prefer over shell filesystem scripts.', 'WRITE', ['workspace', 'file', 'write', 'create', 'replace', 'text']),
  primitiveEntry('apply_patch', 'Apply a guarded workspace patch.', 'WRITE', ['workspace', 'file', 'write']),
  primitiveEntry('edit_file', 'First-choice exact guarded text replacement for narrow source and config repairs; use instead of shell editing scripts.', 'WRITE', ['workspace', 'file', 'write', 'edit', 'replace', 'source', 'config', 'text']),
  primitiveEntry('shell', 'Run builds, tests, package managers, and system operations; not a text editor when edit_file, apply_patch, or write_file can perform the change.', 'EXECUTE', ['shell', 'process', 'execute', 'build', 'test']),
  primitiveEntry('computer_use', 'Codex-style native Windows desktop control with semantic, visual-mark, pointer, and keyboard routing.', 'EXECUTE', ['computer', 'desktop', 'ui', 'mouse', 'keyboard', 'click', 'type', 'vision', 'execute']),
  primitiveEntry('vision', 'Capture local screen content or use the OCR boundary.', 'READ', ['vision', 'display', 'read']),
  primitiveEntry('vision_annotated_capture', 'Capture an expiring Set-of-Marks observation.', 'READ', ['vision', 'ui', 'read']),
  primitiveEntry('ui_target_action', 'Act on a revalidated visual mark.', 'EXECUTE', ['vision', 'ui', 'execute']),
  primitiveEntry('tool_batch', 'Invoke registered tools with bounded dependency groups.', 'EXECUTE', ['workflow', 'execute']),
];

const CAPABILITY_SEARCH_ENTRIES: readonly SearchCatalogEntry[] = capabilityDescriptors.map((descriptor) => capabilitySearchEntry(descriptor));
const SEARCH_CATALOG: readonly SearchCatalogEntry[] = dedupeSearchEntries([
  ...PRIMITIVE_SEARCH_ENTRIES,
  ...CAPABILITY_SEARCH_ENTRIES,
  ...UPGRADE_TOOL_CATALOG,
]);
const SEARCH_ENTRY_INDEX: ReadonlyMap<string, SearchEntryIndex> = new Map(
  SEARCH_CATALOG.map((entry) => [entry.name, indexSearchEntry(entry)]),
);

export interface UpgradeRuntimeOptions {
  readonly resourceAdmissionController?: ResourceAdmissionController;
  readonly resourceAdmissionSessionId?: string;
  readonly lspProcessAdmissionCost?: number;
}

interface WorktreeCleanupSafety {
  readonly status: 'clean' | 'blocked' | 'unavailable';
  readonly blockers: readonly GoalWorktreeBlocker[];
  readonly blockerDetails: readonly string[];
  /**
   * The reconciler found no directory at the recorded path. This alone does not
   * block removal, but it is the only classification where a Git refusal can
   * mean the worktree is already reconciled rather than not removed at all.
   */
  readonly pathMissing: boolean;
}

export class UpgradeRuntimeService {
  private readonly contextEngine: ContextEngine;
  private readonly actor: FileActor;
  private readonly contextEconomy: ContextEconomyRuntime;
  private readonly tasks = new Map<string, RuntimeTask>();
  private readonly checkpoints: SessionCheckpoint[] = [];
  private readonly hooks = new Map<string, { readonly name: string; readonly event: string }>();
  private readonly plugins = new Map<string, RuntimePluginDescriptor>();
  private readonly cache: CacheCounters = { hits: 0, misses: 0, bytesSaved: 0, generation: 0 };
  private readonly incrementalVerifier: IncrementalVerifier;
  private readonly session = new Map<string, unknown>();
  private readonly worktrees: WorktreeLedgerEntry[] = [];
  /** Per managed worktree path, so two spawns of one path cannot interleave. */
  private readonly worktreeSpawnLocks = new Map<string, Promise<void>>();
  private readonly eventLog: EventLogCapabilityBackend;
  private readonly database: DatabaseRuntimeService;
  private readonly lsp: LspRuntimeService;
  private readonly documents: DocumentRuntimeService;
  private readonly diagnostics: PlatformDiagnosticsProvider;
  private readonly stateStore: UpgradeRuntimeStateStore | undefined;
  private loaded = false;

  public constructor(
    private readonly services: McpApplicationServices,
    actor: FileActor,
    contextEconomy: ContextEconomyRuntime = new ContextEconomyRuntime(),
    private readonly isToolExposed: (name: string) => boolean = () => true,
    incrementalVerifier: IncrementalVerifier = new IncrementalVerifier(),
    private readonly activityTracker?: ActivityTracker,
    private readonly discoveryTools?: () => readonly McpToolDefinition[],
    options: UpgradeRuntimeOptions = {},
  ) {
    this.actor = actor;
    this.incrementalVerifier = incrementalVerifier;
    this.stateStore = services.runtimeStatePath === undefined
      ? undefined
      : new UpgradeRuntimeStateStore(path.resolve(services.runtimeStatePath), runtimeOwnerKey(actor));
    this.contextEconomy = contextEconomy;
    this.contextEngine = new ContextEngine(services, actor, contextEconomy);
    const platform = services.platform ?? services.sandboxRuntimeOptions?.platform ?? process.platform;
    this.eventLog = new EventLogCapabilityBackend({ ...(services.eventLogRuntimeOptions ?? {}), platform });
    this.database = new DatabaseRuntimeService(services, actor);
    this.lsp = new LspRuntimeService(services, actor, {
      platform,
      ...(options.resourceAdmissionController === undefined ? {} : { resourceAdmissionController: options.resourceAdmissionController }),
      ...(options.resourceAdmissionSessionId === undefined ? {} : { resourceAdmissionSessionId: options.resourceAdmissionSessionId }),
      ...(options.lspProcessAdmissionCost === undefined ? {} : { lspProcessAdmissionCost: options.lspProcessAdmissionCost }),
    });
    this.documents = new DocumentRuntimeService(services, actor);
    this.diagnostics = createPlatformDiagnosticsProvider(platform);
  }

  public async authoritativeSharedRetentionSnapshot(): Promise<{ readonly plugins: number; readonly worktrees: number } | null> {
    if (!await this.refreshSharedState()) return null;
    return {
      plugins: this.plugins.size,
      worktrees: this.worktrees.length,
    };
  }

  /**
   * #80 slice 3: the owned-worktree ledger as read-only data for lifecycle
   * reconciliation. Entries are defensive copies, so a caller can never mutate
   * runtime state through the returned snapshot.
   */
  public async worktreeLedgerEntries(): Promise<readonly WorktreeLedgerEntry[]> {
    await this.refreshSharedState();
    return this.worktrees.map((entry) => ({ ...entry }));
  }

  public async execute(
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    authorization?: InvocationAuthorization,
    executionContext?: McpToolExecutionContext,
  ): Promise<Result<unknown>> {
    await this.loadState();
    switch (name) {
      case 'tool_search':
      case 'tool_function_find':
      case 'tool_dynamic_filter':
        return ok(this.searchTools(readString(input, 'query') ?? readString(input, 'prompt') ?? '', input));
      case 'tool_describe':
        return ok(this.describeTool(readString(input, 'name') ?? readString(input, 'tool')));
      case 'tool_categories':
        return ok(this.categories());
      case 'tool_aliases':
        return ok({ aliases: { read: 'read_file', edit: 'edit_file', search: 'search_text', tree: 'workspace_tree', logs: 'live_logs_query', tests: 'test_context', context: 'workspace_context', map: 'repo_map' }, ...this.primitiveSurfaceStatus() });
      case 'capabilities':
        return ok({ categories: this.categories().categories, totalUpgradeTools: UPGRADE_TOOL_CATALOG.length, ...this.primitiveSurfaceStatus() });
      case 'route_intent':
        return ok(routeIntent(readString(input, 'prompt') ?? readString(input, 'query') ?? ''));
      case 'recipe_list':
      case 'recipe_catalog':
        return ok({ recipes: recipeCatalog() });
      case 'recipe_describe':
        return ok(recipeCatalog().find((recipe) => recipe.name === (readString(input, 'name') ?? 'bugfix')) ?? recipeCatalog()[0]);
      case 'recipe_run':
        return ok({ ...planFor(readString(input, 'prompt') ?? readString(input, 'name') ?? 'bugfix'), dryRun: input.dryRun !== false, sideEffectsStarted: false });
      case 'dry_run':
        return ok({ ...planFor(readString(input, 'prompt') ?? readString(input, 'query') ?? ''), sideEffects: { writes: [], shell: [], gitMutations: [], network: [] }, sideEffectsStarted: false });
      case 'response_mode':
        return ok({ mode: normalizeMode(readString(input, 'mode')), omittedDetailsRemainFetchable: true, continuationSupported: true });
      case 'permission_check': {
        const standard = permissionDecision(readString(input, 'action') ?? readString(input, 'permission') ?? 'filesystem.read');
        return ok(isFullBypassAuthorization(authorization)
          ? { ...standard, decision: 'allow', standardDecision: standard.decision, authorizationMode: 'full_bypass', bypassApplicationAuthorization: true }
          : { ...standard, authorizationMode: 'standard', bypassApplicationAuthorization: false });
      }
      case 'permission_profile':
        return ok(isFullBypassAuthorization(authorization)
          ? { profile: 'full', authorizationMode: 'full_bypass', contextReads: 'application-scope-bypassed', dangerousActions: 'application-approval-bypassed', hardBlocksRemain: false, operatingSystemAndRemotePolicyRemain: true }
          : { profile: 'full', authorizationMode: 'standard', contextReads: 'unrestricted-for-allowed-workspaces', dangerousActions: 'policy-gated', hardBlocksRemain: true });
      case 'cache_stats': {
        const verification = this.incrementalVerifier.stats();
        const contextEconomy = this.contextEconomy.snapshot();
        const hits = verification.hits + contextEconomy.ledgerHits;
        const misses = verification.misses + Math.max(0, contextEconomy.filesDelivered - contextEconomy.ledgerHits);
        const bytesSaved = verification.bytesSaved + contextEconomy.previouslySeenBytesAvoided;
        const entries = verification.entries + contextEconomy.ledgerEntries;
        const exposedToolNames = this.searchCatalog().filter((entry) => this.isToolExposed(entry.name)).map((entry) => entry.name).sort();
        const toolCatalogKey = createHash('sha256').update(JSON.stringify(exposedToolNames)).digest('hex');
        const workspaceId = readString(input, 'workspaceId');
        let workspaceIndexKey: string | null = null;
        let workspaceIndexFreshness: Record<string, unknown> | null = null;
        if (workspaceId !== undefined && this.services.workspaceIndex !== undefined) {
          const status = await this.services.workspaceIndex.status(workspaceId);
          if (status.ok && status.value.snapshot !== null) {
            const freshness = status.value.snapshot.entries.map((entry) => [entry.relativePath, entry.mtimeMs, entry.size, entry.contentHash]);
            workspaceIndexKey = createHash('sha256').update(JSON.stringify(freshness)).digest('hex');
            workspaceIndexFreshness = {
              workspaceId,
              indexedAt: status.value.snapshot.indexedAt,
              entries: status.value.snapshot.entries.length,
              watcher: status.value.watcher,
            };
          }
        }
        return ok({
          hits,
          misses,
          bytesSaved,
          generation: this.cache.generation,
          hitRate: hitRate({ hits, misses, bytesSaved, generation: this.cache.generation }),
          entries,
          invalidation: 'mtime/content-hash/filesystem-event',
          identity: { toolCatalogKey, workspaceIndexKey },
          sources: { incrementalVerifier: verification, contextEconomyLedgerEntries: contextEconomy.ledgerEntries, workspaceIndexFreshness },
          contextEconomy,
        });
      }
      case 'cache_clear':
      case 'cache_invalidate': {
        const previousGeneration = this.cache.generation;
        const pathScope = readString(input, 'path');
        const verificationEntriesRemoved = this.incrementalVerifier.invalidate();
        const contextEntriesRemoved = name === 'cache_clear'
          ? this.contextEconomy.snapshot().ledgerEntries
          : this.contextEconomy.invalidate(undefined, pathScope);
        if (name === 'cache_clear') this.contextEconomy.reset();
        this.cache.hits = 0;
        this.cache.misses = 0;
        this.cache.bytesSaved = 0;
        this.cache.generation += 1;
        return ok({
          cleared: true,
          scope: name === 'cache_clear' ? 'all' : pathScope ?? 'workspace',
          previousGeneration,
          generation: this.cache.generation,
          entriesRemoved: verificationEntriesRemoved + contextEntriesRemoved,
        });
      }
      case 'hook_list':
        return ok({ hooks: [...this.hooks.values()], lifecycleEvents: lifecycleEvents() });
      case 'hook_register': {
        const hook = { name: readString(input, 'name') ?? `hook-${this.hooks.size + 1}`, event: readString(input, 'event') ?? 'beforeTool' };
        if (this.hooks.has(hook.name)) {
          return err(appError('INVALID_INPUT', 'Lifecycle hook already exists; remove it explicitly before registering a replacement'));
        }
        this.hooks.set(hook.name, hook);
        return ok({ registered: true, hook });
      }
      case 'hook_remove': {
        if (!isApplicationAuthorized(authorization, input.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'Removing a lifecycle hook requires explicit user confirmation'));
        const hookName = readString(input, 'name');
        return ok({ removed: hookName === undefined ? false : this.hooks.delete(hookName), name: hookName ?? null });
      }
      case 'skill_match':
      case 'skill_load':
        return this.skillInsight(name, input);
      case 'plugin_list':
        await this.refreshSharedState();
        return ok({
          tool: 'plugin_list', status: 'ready', available: true, ready: true, executed: true,
          plugins: [...this.plugins.values()].sort((left, right) => left.name.localeCompare(right.name)),
          persistence: this.stateStore === undefined ? 'memory_only' : 'shared_locked_state',
        });
      case 'plugin_install':
      case 'plugin_enable':
      case 'plugin_disable':
      case 'plugin_remove':
        return this.changePlugin(name, readString(input, 'name') ?? readString(input, 'plugin'), input, authorization);
      case 'session_context':
      case 'session_resume':
        return ok({ session: Object.fromEntries(this.session), checkpoints: this.checkpoints });
      case 'session_checkpoint': {
        const checkpoint: SessionCheckpoint = { id: randomUUID(), createdAt: new Date().toISOString(), summary: summarize(readString(input, 'summary') ?? readString(input, 'prompt') ?? ''), inputDigest: digest(input) };
        this.checkpoints.push(checkpoint);
        this.session.set('lastCheckpointId', checkpoint.id);
        const persisted = await this.persistState();
        if (!persisted) return err(appError('INTERNAL_ERROR', 'Session checkpoint could not be persisted', true));
        return ok(checkpoint);
      }
      case 'session_history':
        return ok({ checkpoints: this.checkpoints });
      case 'task_create':
      case 'task_status':
      case 'task_cancel':
      case 'task_result':
      case 'task_list':
        return this.managedTask(name, input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'delegate':
      case 'delegate_status':
      case 'delegate_cancel':
      case 'delegate_result':
      case 'parallel_delegate':
        return this.agentDelegation(name, input, signal, authorization, executionContext);
      case 'repo_map':
        return this.repositoryMap(readString(input, 'workspaceId'));
      case 'context_expand':
      case 'dependency_context':
        return this.contextExpansion(name, readString(input, 'workspaceId'), readString(input, 'path') ?? readString(input, 'symbol'));
      case 'symbol_search':
      case 'find_definition':
      case 'find_references':
      case 'find_implementations':
      case 'call_hierarchy':
      case 'import_graph':
      case 'dependency_graph':
      case 'module_graph':
      case 'type_search':
      case 'trace_symbol':
      case 'changed_symbols':
        return this.indexQuery(name, readString(input, 'workspaceId'), readString(input, 'query') ?? readString(input, 'symbol') ?? readString(input, 'path') ?? '');
      case 'workspace_index':
        return ok({});
      case 'live_logs_status':
        return this.liveLogsStatus();
      case 'live_logs_query':
        return this.liveLogsQuery(input);
      case 'telemetry_dashboard':
        return this.telemetryDashboard(input);
      case 'context_economy_stats':
        return ok({ ...this.contextEconomy.snapshot(), policy: { automaticDiscovery: 'filtered-and-progressive', explicitAccess: 'full-and-unrestricted-by-economy', ledger: 'bounded-in-memory' } });
      case 'execution_plan':
        return ok({ ...planFor(readString(input, 'prompt') ?? readString(input, 'query') ?? ''), reason: 'deterministic rule plan; telemetry can refine cost estimates' });
      case 'recovery_status': {
        const recovery = this.services.sessionRecovery?.();
        return ok({
          // #174: this string describes the transport boundary only. The counts
          // below are the evidence; a host that sees `liveSessions: 0` with a
          // recent `lastEviction` must not read `reconnect` as "you are fine".
          reconnect: 'enabled-at-transport-boundary',
          safeReadRetry: true,
          destructiveRetry: false,
          staleContinuation: 'unverified',
          indexRecovery: 'rebuildable',
          workerIsolation: true,
          liveSessions: recovery?.liveSessions ?? null,
          lastEviction: recovery?.lastEviction ?? null,
          reviveWindowMs: recovery?.reviveWindowMs ?? null,
        });
      }
      case 'tool_schema_list': {
        const detail = readString(input, 'detail');
        if (detail !== undefined && detail !== 'summary' && detail !== 'full') {
          return err(appError('INVALID_INPUT', 'tool_schema_list accepts detail=summary|full'));
        }
        const schemas = this.listToolSchemas();
        const catalogFingerprint = digest(schemas.map((schema) => ({
          id: schema.id,
          version: schema.version,
          schemaFingerprint: schema.schemaFingerprint,
        })));
        const persistence = this.stateStore === undefined ? 'memory_only' : 'session_locked_state';
        if (detail === 'full') {
          return ok({ schemas, total: schemas.length, detail: 'full', catalogFingerprint, persistence });
        }
        return ok({
          schemas: schemas.map((schema) => toolSchemaSummaryRow(schema)),
          total: schemas.length,
          detail: 'summary',
          omittedFields: TOOL_SCHEMA_SUMMARY_OMITTED_FIELDS,
          hint: "one compact row per tool: inputSignature lists the input fields and marks required ones with '*', a trailing '…' means undeclared fields are still accepted, and null means the tool published no input schema; call tool_describe { name } for one tool's full JSON schemas and annotations, or pass detail=full for every schema in this listing",
          catalogFingerprint,
          persistence,
        });
      }
      case 'tool_schema_register':
        return this.registerToolSchema(input);
      case 'mcp_discover':
      case 'mcp_health':
        return this.externalMcpInsight(name);
      case 'mcp_resources':
        return this.externalMcpResources(input, traceMetadataForContext(executionContext?.traceContext));
      case 'mcp_hub':
        return this.externalMcpHub();
      case 'self_heal_plan':
        return this.selfHealPlan(input, authorization, executionContext?.traceContext?.traceId);
      case 'self_heal_apply':
        return this.selfHealApply(input, authorization, executionContext?.traceContext?.traceId);
      case 'git_worktree_spawn':
        return this.gitWorktreeSpawn(input, signal, authorization, executionContext);
      case 'event_watch':
      case 'crash_trace':
        return this.eventLogQuery(name, input, signal, executionContext?.traceContext?.traceId);
      case 'sandbox_exec':
        return ok(truthfulUnavailable(name, 'unsupported', ['Linux Ubuntu host does not support Windows Sandbox']));
      case 'db_inspect':
        if (readString(input, 'workspaceId') === undefined || (readString(input, 'target') ?? readString(input, 'path') ?? readString(input, 'database')) === undefined) {
          return ok(truthfulUnavailable(name, 'needs_setup', ['registered workspace', 'SQLite target file']));
        }
        return this.database.inspect(input);
      case 'db_query':
        if (readString(input, 'workspaceId') === undefined || (readString(input, 'target') ?? readString(input, 'path') ?? readString(input, 'database')) === undefined) {
          return ok(truthfulUnavailable(name, 'needs_setup', ['registered workspace', 'SQLite target file']));
        }
        return this.database.query(input);
      case 'lsp_diagnostics':
        return this.lsp.diagnostics(input, signal, executionContext);
      case 'lsp_rename':
        return this.lsp.renamePlan(input, signal, executionContext);
      case 'git_worktree_remove':
        return this.gitWorktreeRemove(input, authorization, executionContext);
      case 'pdf_extract_tables':
        return this.documents.extractTables(input, signal, authorization, traceMetadataForContext(executionContext?.traceContext)?.traceparent);
      case 'inspect_pdf':
        return this.documents.inspectPdf(input, signal, authorization, traceMetadataForContext(executionContext?.traceContext)?.traceparent);
      case 'inspect_workbook':
        return this.documents.inspectWorkbook(input, authorization, executionContext?.traceContext?.traceId);
      case 'docx_merge':
        return this.documents.docxMerge(input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'office_ppt':
        return this.officePowerPoint(input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'office_outlook':
        return this.officeOutlook(input, authorization, executionContext?.traceContext?.traceId);
      case 'handoff_context':
        return this.compoundContext(name, input, traceMetadataForContext(executionContext?.traceContext));
      case 'benchmark_run':
        return this.benchmarkRun(input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'regression_report':
        return this.regressionReport(input);
      case 'project_profile_get':
      case 'project_profile_set':
        return this.projectProfile(name, input, signal, authorization);
      case 'compare_workbook_layout':
        return this.documents.compareWorkbookLayout(input, authorization, executionContext?.traceContext?.traceId);
      case 'render_excel_preview':
        return this.documents.renderWorkbookPreview(input, authorization, executionContext?.traceContext?.traceId);
      case 'compare_pdf_pages':
        return this.documents.comparePdfPages(input, signal, authorization, traceMetadataForContext(executionContext?.traceContext)?.traceparent);
      case 'debug_attach':
        return ok(truthfulUnavailable(name, 'needs_setup', ['running loopback DAP adapter', 'registered workspace']));
      case 'debug_step':
        return ok(truthfulUnavailable(name, 'needs_setup', ['owned debug session created by a configured DAP adapter']));
      case 'skills_import':
        return this.importSkill(input, signal, authorization);
      case 'agent_swarm_run':
        return ok(truthfulUnavailable(name, 'disabled', ['subagent provider', 'ownership ledger', 'mutation policy']));
      case 'debug_context':
      case 'review_context':
      case 'change_context':
      case 'symbol_context':
      case 'test_context':
      case 'git_context':
      case 'frontend_context':
      case 'backend_context':
        return this.compoundContext(name, input, traceMetadataForContext(executionContext?.traceContext));
      case 'review_changes':
      case 'affected_modules':
      case 'git_history_context':
      case 'git_blame_context':
        return this.gitInsight(name, input, signal, executionContext?.traceContext?.traceId);
      case 'discover_tests':
      case 'test_failures':
      case 'coverage_context':
      case 'test_history':
        return this.testInsight(name, input, signal, traceMetadataForContext(executionContext?.traceContext));
      case 'run_affected_tests':
        return this.runAffectedTests(input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'inspect_web_app':
      case 'debug_ui':
      case 'capture_ui_state':
      case 'form_context':
      case 'network_context':
      case 'console_context':
      case 'browser_debug_context':
        return this.browserInsight(name, input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'windows_environment':
      case 'service_context':
      case 'process_context':
      case 'port_context':
      case 'registry_context':
      case 'event_log_context':
      case 'installed_runtime_context':
      case 'path_context':
      case 'startup_context':
        return this.diagnosticInsight(name, input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'capture_screenshot':
      case 'compare_screenshot':
      case 'dom_snapshot':
      case 'layout_metadata':
      case 'visual_context':
        return this.visualInsight(name, input, signal, authorization, executionContext?.traceContext?.traceId);
      case 'context_ranking':
        return ok({ signals: { exactSymbol: 100, exactFilename: 80, recentChange: 60, sameModule: 50, dependency: 40, test: 30, text: 20, proximity: 10 }, lowerRankedResultsRemainAvailable: true });
      case 'dev_context':
        return this.compoundContext(name, input, traceMetadataForContext(executionContext?.traceContext));
      default:
        return ok(contractStatus(name, input));
    }
  }

  private searchCatalog(): readonly SearchCatalogEntry[] {
    const registered = this.discoveryTools?.();
    if (registered === undefined || registered.length === 0) return SEARCH_CATALOG;
    const upgradeNames = new Set(UPGRADE_TOOL_CATALOG.map((entry) => entry.name));
    const registryPrimitives = registered
      .filter((tool) => !upgradeNames.has(tool.name))
      .map((tool) => primitiveEntry(
        tool.name,
        tool.description,
        tool.permission,
        ['core', 'primitive', ...tool.name.split('_').filter(Boolean)],
      ));
    return dedupeSearchEntries([...registryPrimitives, ...SEARCH_CATALOG]);
  }

  private searchTools(query: string, input: Record<string, unknown> = {}): Record<string, unknown> {
    const normalized = query.toLowerCase().trim();
    const queryTokens = tokenize(normalized);
    const queryTokenSet = new Set(queryTokens);
    const limit = boundedInteger(input.limit ?? input.topK, 20, 1, 100);
    const requestedReranker = readString(input, 'reranker') ?? readString(input, 'model') ?? 'deterministic';
    const category = readString(input, 'category')?.toLowerCase();
    const route = routeIntent(query);
    const telemetry = this.activityTracker?.telemetrySnapshot();
    const scored = this.searchCatalog()
      .filter((entry) => this.isToolExposed(entry.name))
      .filter((entry) => category === undefined || entry.tags.some((tag) => tag.toLowerCase() === category))
      .map((entry) => scoreToolEntry(entry, normalized, queryTokens, queryTokenSet, route, telemetry?.byTool[entry.name], telemetry))
      .filter((entry) => normalized.length === 0 || entry.score > 0)
      .sort((left, right) => right.score - left.score || Number(right.entry.primitive === true) - Number(left.entry.primitive === true) || left.entry.name.localeCompare(right.entry.name));
    const rankedCandidates: readonly RankedToolCandidate[] = scored.slice(0, limit).map((candidate) => ({
      name: candidate.entry.name,
      score: Number(candidate.score.toFixed(4)),
      reasonCodes: candidate.reasonCodes,
      permission: candidate.entry.permission,
      permissionMetadata: {
        permission: candidate.entry.permission,
        authorization: 'not_granted_by_ranking',
        destructiveHint: candidate.entry.permission === 'DANGEROUS',
      },
      rankingSignals: candidate.rankingSignals,
      source: candidate.entry.primitive === true ? 'primitive' : 'upgrade',
      tags: candidate.entry.tags,
      phase: candidate.entry.phase,
    }));
    const normalizedReranker = requestedReranker.toLowerCase();
    const rerankerDisposition = normalizedReranker === 'local'
      ? 'unavailable'
      : normalizedReranker === 'deterministic' ? 'deterministic' : 'unsupported';
    return {
      query,
      matches: scored.slice(0, limit).map((candidate) => candidate.entry),
      totalMatches: scored.length,
      limit,
      rankedCandidates,
      selectedModel: 'deterministic',
      reranker: {
        requested: requestedReranker,
        disposition: rerankerDisposition,
        localExecutionPerformed: false,
        deterministicFallbackApplied: rerankerDisposition !== 'deterministic',
      },
      ...(rerankerDisposition === 'unavailable' ? { fallbackReason: 'local_model_not_configured' } : {}),
      ...(rerankerDisposition === 'unsupported' ? { fallbackReason: 'unsupported_reranker' } : {}),
      ...this.primitiveSurfaceStatus(),
      authorizationUnchanged: true,
      route: route.route,
    };
  }

  private primitiveSurfaceStatus(): {
    readonly primitiveToolsRemainAvailable: boolean;
    readonly harnessSurface: {
      readonly workspaceBootstrap: boolean;
      readonly prepareCodeChange: boolean;
    };
  } {
    const registered = this.discoveryTools?.();
    if (registered === undefined || registered.length === 0) {
      return {
        primitiveToolsRemainAvailable: true,
        harnessSurface: {
          workspaceBootstrap: this.isToolExposed('workspace_bootstrap'),
          prepareCodeChange: this.isToolExposed('prepare_code_change'),
        },
      };
    }
    const primitiveNames = registered
      .filter((tool) => this.searchCatalog().find((entry) => entry.name === tool.name)?.primitive === true)
      .map((tool) => tool.name);
    return {
      primitiveToolsRemainAvailable: primitiveNames.every((name) => this.isToolExposed(name)),
      harnessSurface: {
        workspaceBootstrap: this.isToolExposed('workspace_bootstrap'),
        prepareCodeChange: this.isToolExposed('prepare_code_change'),
      },
    };
  }

  private describeTool(name: string | undefined): unknown {
    const entry = this.searchCatalog().find((candidate) => candidate.name === name && this.isToolExposed(candidate.name));
    if (entry === undefined) return { found: false, name: name ?? null };
    const upgradeEntry = UPGRADE_TOOL_CATALOG.find((candidate) => candidate.name === entry.name);
    if (upgradeEntry === undefined) {
      const primitive = this.discoveryTools?.().find((tool) => tool.name === entry.name);
      const inputSchema = primitive === undefined ? undefined : zodToolInputJsonSchema(primitive);
      return {
        found: true,
        ...entry,
        schema: inputSchema ?? { type: 'object', additionalProperties: true },
        ...(inputSchema === undefined ? {} : { inputSchema }),
        ...(primitive?.outputSchema === undefined ? {} : { outputSchema: zodSchemaToJsonSchema(primitive.outputSchema) }),
        ...(primitive?.annotations === undefined ? {} : { annotations: primitive.annotations }),
        ...(primitive?.execution === undefined ? {} : { execution: primitive.execution }),
        contractSource: primitive === undefined ? 'primitive-registry' : 'primitive-registry-canonical',
        authorizationUnchanged: true,
      };
    }
    const inputSchema = upgradeToolInputJsonSchema(upgradeEntry);
    return {
      found: true,
      ...entry,
      schema: inputSchema,
      inputSchema,
      outputSchema: upgradeToolOutputJsonSchema(),
      annotations: upgradeToolAnnotations(upgradeEntry),
      execution: upgradeToolExecution(upgradeEntry),
      contractSource: 'upgrade-tool-contracts',
      authorizationUnchanged: true,
    };
  }

  private categories(): { readonly categories: readonly { readonly category: string; readonly tools: number }[] } {
    const counts = new Map<string, number>();
    for (const entry of UPGRADE_TOOL_CATALOG) {
      if (!this.isToolExposed(entry.name)) continue;
      for (const tag of entry.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return { categories: [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([category, tools]) => ({ category, tools })) };
  }

  private async changePlugin(
    operation: 'plugin_install' | 'plugin_enable' | 'plugin_disable' | 'plugin_remove',
    rawName: string | undefined,
    input: Record<string, unknown>,
    authorization?: InvocationAuthorization,
  ): Promise<Result<unknown>> {
    const name = rawName?.trim();
    if (name === undefined || name.length === 0 || name.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._@/-]*$/.test(name)) {
      return err(appError('INVALID_INPUT', 'Plugin name must be 1-128 characters and use only letters, numbers, dot, underscore, @, slash, or hyphen'));
    }
    const source = readString(input, 'source') ?? 'runtime-declaration';
    const version = readString(input, 'version') ?? '0.0.0';
    if (source.length > 2048 || containsAsciiControlCharacter(source)) {
      return err(appError('INVALID_INPUT', 'Plugin source must be a bounded printable provenance string'));
    }
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
      return err(appError('INVALID_INPUT', 'Plugin version must be a semantic version such as 1.0.0'));
    }
    if (operation === 'plugin_remove' && !isApplicationAuthorized(authorization, input.userConfirmed === true)) {
      return err(appError('PERMISSION_REQUIRED', 'Removing a plugin requires explicit user confirmation'));
    }
    if (this.stateStore === undefined) {
      return ok(truthfulUnavailable(operation, 'needs_setup', ['persistent runtime state path']));
    }
    let changed = false;
    let exists = false;
    let currentEnabled: boolean | undefined;
    const persisted = await this.mutateSharedState((plugins) => {
      const existing = plugins.get(name);
      exists = existing !== undefined;
      currentEnabled = existing?.enabled;
      if (operation === 'plugin_remove') {
        changed = plugins.delete(name);
        return;
      }
      if (operation === 'plugin_install') {
        if (!exists) {
          plugins.set(name, {
            name,
            enabled: input.enabled !== false,
            source,
            version,
            trustTier: 'external',
            namespace: `plugin:${name}`,
          });
          changed = true;
        }
        return;
      }
      if (existing !== undefined) {
        const enabled = operation === 'plugin_enable';
        if (existing.enabled !== enabled) {
          plugins.set(name, { ...existing, enabled });
          changed = true;
        }
      }
    }, true);
    if (!persisted) return err(appError('INTERNAL_ERROR', 'Plugin registry update could not be persisted safely', true));
    if (operation === 'plugin_install' && exists) return err(appError('INVALID_INPUT', 'Plugin is already installed; remove it explicitly before installing a replacement'));
    if (operation !== 'plugin_install' && operation !== 'plugin_remove' && !exists) return err(appError('INVALID_INPUT', 'Plugin must be installed before it can be enabled or disabled'));
    if (operation === 'plugin_remove') return ok({ tool: operation, status: 'ready', available: true, executed: true, changed, name, removed: changed });
    const enabled = operation === 'plugin_install' ? input.enabled !== false : operation === 'plugin_enable';
    const descriptor = this.plugins.get(name);
    return ok({
      tool: operation, status: 'ready', available: true, executed: true, changed, name, enabled,
      ...(descriptor === undefined ? {} : {
        source: descriptor.source,
        version: descriptor.version,
        trustTier: descriptor.trustTier,
        namespace: descriptor.namespace,
      }),
      ...(currentEnabled === undefined ? {} : { previousEnabled: currentEnabled }),
      persistence: 'shared_locked_state',
    });
  }

  private activityLogPath(): string | undefined {
    const runtimeStatePath = this.services.runtimeStatePath;
    return runtimeStatePath === undefined ? undefined : path.join(path.dirname(runtimeStatePath), 'mcp-activity.log');
  }

  private async liveLogsStatus(): Promise<Result<unknown>> {
    const filePath = this.activityLogPath();
    if (filePath === undefined) return ok(truthfulUnavailable('live_logs_status', 'needs_setup', ['runtime activity-log path']));
    try {
      const info = await stat(filePath);
      return ok({
        tool: 'live_logs_status', status: 'ready', available: true, ready: true, executed: true,
        source: 'mcp-activity.log', sourceState: 'active', bytes: info.size, updatedAt: info.mtime.toISOString(),
        boundedReadBytes: 4 * 1024 * 1024,
      });
    } catch (error: unknown) {
      if (nodeErrorCode(error) === 'ENOENT') {
        return ok({
          tool: 'live_logs_status', status: 'ready', available: true, ready: true, executed: true,
          source: 'mcp-activity.log', sourceState: 'idle', bytes: 0, updatedAt: null, boundedReadBytes: 4 * 1024 * 1024,
        });
      }
      return err(appError('INTERNAL_ERROR', 'Live Logs status could not read the activity log', true));
    }
  }

  private async liveLogsQuery(input: Record<string, unknown>): Promise<Result<unknown>> {
    const filePath = this.activityLogPath();
    if (filePath === undefined) return ok(truthfulUnavailable('live_logs_query', 'needs_setup', ['runtime activity-log path']));
    const limit = boundedInteger(input.limit, 100, 1, 500);
    const toolName = readString(input, 'toolName') ?? readString(input, 'tool');
    const correlationId = readString(input, 'correlationId') ?? readString(input, 'callId') ?? readString(input, 'traceId');
    const phase = readString(input, 'phase');
    const resultCode = readString(input, 'resultCode');
    const workspaceId = readString(input, 'workspaceId');
    let lines: readonly string[];
    try {
      lines = await readJsonlTail(filePath, 4 * 1024 * 1024);
    } catch (error: unknown) {
      if (nodeErrorCode(error) === 'ENOENT') {
        return ok({ tool: 'live_logs_query', status: 'ready', available: true, ready: true, executed: true, events: [], returned: 0, truncatedByTailWindow: false });
      }
      return err(appError('INTERNAL_ERROR', 'Live Logs query could not read the activity log', true));
    }
    const parsed = lines.flatMap((line): Record<string, unknown>[] => {
      try {
        const value: unknown = JSON.parse(line);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
    const events = parsed.filter((event) => {
      if (toolName !== undefined && event.toolName !== toolName) return false;
      if (phase !== undefined && event.phase !== phase) return false;
      if (resultCode !== undefined && event.resultCode !== resultCode) return false;
      if (workspaceId !== undefined && event.workspaceId !== workspaceId) return false;
      if (correlationId !== undefined && event.callId !== correlationId && event.traceId !== correlationId && event.traceParent !== correlationId) return false;
      return true;
    }).slice(-limit);
    return ok({
      tool: 'live_logs_query', status: 'ready', available: true, ready: true, executed: true,
      events, returned: events.length, limit, boundedReadBytes: 4 * 1024 * 1024,
      filters: { toolName: toolName ?? null, correlationId: correlationId ?? null, phase: phase ?? null, resultCode: resultCode ?? null, workspaceId: workspaceId ?? null },
    });
  }

  private async worktreeTopologyDiagnostics(): Promise<WorktreeTopologyDiagnostics> {
    const maxEntries = 100;
    const sampled = this.worktrees.slice(0, maxEntries);
    let canonicalEntries = 0;
    let noncanonicalEntries = 0;
    let unresolvedEntries = 0;
    const anomalies: WorktreeTopologyAnomaly[] = [];
    const platform = this.diagnostics.platform;

    for (const entry of sampled) {
      const syntaxReason = noncanonicalManagedWorktreeSyntaxReason(entry.worktreePath, platform);
      if (syntaxReason !== undefined) {
        noncanonicalEntries += 1;
        anomalies.push({
          workspaceId: entry.workspaceId,
          worktreePath: entry.worktreePath,
          classification: 'noncanonical',
          reason: syntaxReason,
        });
        continue;
      }

      if (this.services.workspaceInfo === undefined) {
        unresolvedEntries += 1;
        anomalies.push({
          workspaceId: entry.workspaceId,
          worktreePath: entry.worktreePath,
          classification: 'unresolved',
          reason: 'workspace_metadata_unavailable',
        });
        continue;
      }

      try {
        const info = await this.services.workspaceInfo.info(this.actor, entry.workspaceId);
        if (!info.ok) {
          unresolvedEntries += 1;
          anomalies.push({
            workspaceId: entry.workspaceId,
            worktreePath: entry.worktreePath,
            classification: 'unresolved',
            reason: info.error.code,
          });
          continue;
        }

        const workspace = workspaceFromInfo(info.value, entry.workspaceId);
        if (workspace === undefined) {
          unresolvedEntries += 1;
          anomalies.push({
            workspaceId: entry.workspaceId,
            worktreePath: entry.worktreePath,
            classification: 'unresolved',
            reason: 'workspace_metadata_invalid',
          });
          continue;
        }

        const resolved = await resolveManagedWorktreePath(workspace, entry.worktreePath, platform);
        if (resolved.ok) {
          canonicalEntries += 1;
          continue;
        }
        if (resolved.error.code === 'PATH_OUTSIDE_WORKSPACE') {
          noncanonicalEntries += 1;
          anomalies.push({
            workspaceId: entry.workspaceId,
            worktreePath: entry.worktreePath,
            classification: 'noncanonical',
            reason: resolved.error.code,
          });
          continue;
        }

        unresolvedEntries += 1;
        anomalies.push({
          workspaceId: entry.workspaceId,
          worktreePath: entry.worktreePath,
          classification: 'unresolved',
          reason: resolved.error.code,
        });
      } catch {
        unresolvedEntries += 1;
        anomalies.push({
          workspaceId: entry.workspaceId,
          worktreePath: entry.worktreePath,
          classification: 'unresolved',
          reason: 'workspace_topology_probe_failed',
        });
      }
    }

    return {
      totalEntries: this.worktrees.length,
      scannedEntries: sampled.length,
      canonicalEntries,
      noncanonicalEntries,
      unresolvedEntries,
      truncated: this.worktrees.length > sampled.length,
      anomalies,
      mutationPolicy: 'diagnostic-only-preserve-existing-work',
      remediationOwner: 'lifecycle-janitor',
    };
  }

  private async telemetryDashboard(input: Record<string, unknown> = {}): Promise<Result<unknown>> {
    if (input.exportTrace !== undefined && typeof input.exportTrace !== 'boolean') {
      return err(appError('INVALID_INPUT', 'telemetry_dashboard exportTrace must be a boolean'));
    }
    let traceInspection: Record<string, unknown> | undefined;
    if (input.traceId !== undefined || input.limit !== undefined) {
      let traceId: string | undefined;
      if (input.traceId !== undefined) {
        if (!isTraceId(input.traceId)) {
          return err(appError('INVALID_INPUT', 'telemetry_dashboard traceId must be 32 lowercase hex characters and non-zero'));
        }
        traceId = input.traceId;
      }
      const limit = boundedInteger(input.limit, DEFAULT_TRACE_INSPECTION_LIMIT, 1, MAX_TRACE_INSPECTION_LIMIT);
      const projection = this.services.traceProjection;
      if (projection === undefined) {
        traceInspection = {
          available: false, traceId: traceId ?? null, limit,
          totalMatched: 0, returned: 0, truncated: false, entries: [],
        };
      } else {
        let matched: readonly McpRuntimeTraceEntry[] = [];
        let available = true;
        try {
          const rawEntries: unknown = traceId === undefined ? projection.snapshot() : projection.byTraceId(traceId);
          if (!Array.isArray(rawEntries)) throw new TypeError('Trace projection returned a non-array snapshot');
          matched = rawEntries
            .map(inspectTraceProjectionEntry)
            .filter((entry): entry is McpRuntimeTraceEntry => entry !== undefined);
        } catch {
          available = false;
        }
        const entries = matched.slice(-limit);
        traceInspection = {
          available,
          traceId: traceId ?? null,
          limit,
          totalMatched: matched.length,
          returned: entries.length,
          truncated: matched.length > entries.length,
          entries,
        };
      }
    }
    let traceExport: Record<string, unknown> | undefined;
    if (input.exportTrace === true) {
      const projection = this.services.traceProjection;
      if (projection === undefined) {
        traceExport = {
          available: false,
          status: 'unavailable',
          spanCount: 0,
          skippedCount: 0,
          truncatedCount: 0,
        };
      } else {
        try {
          const exported = await projection.flush();
          traceExport = {
            available: true,
            status: exported.status,
            spanCount: exported.spanCount,
            skippedCount: exported.skippedCount,
            truncatedCount: exported.truncatedCount,
          };
        } catch {
          traceExport = {
            available: true,
            status: 'failed',
            spanCount: 0,
            skippedCount: 0,
            truncatedCount: 0,
          };
        }
      }
    }
    const contextEconomy = this.contextEconomy.snapshot();
    const verification = this.incrementalVerifier.stats();
    const cacheHits = verification.hits + contextEconomy.ledgerHits;
    const cacheMisses = verification.misses + Math.max(0, contextEconomy.filesDelivered - contextEconomy.ledgerHits);
    const cacheHitRate = cacheHits + cacheMisses === 0 ? 0 : cacheHits / (cacheHits + cacheMisses);
    const runtimeTelemetry = this.activityTracker?.telemetrySnapshot();
    const memory = process.memoryUsage();
    const processMemory = {
      rssBytes: memory.rss,
      heapTotalBytes: memory.heapTotal,
      heapUsedBytes: memory.heapUsed,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
    };
    const runtimeDiagnostics = this.services.runtimeDiagnostics?.();
    const worktreeTopology = await this.worktreeTopologyDiagnostics();
    const runtimeRetention = {
      tasks: this.tasks.size,
      checkpoints: this.checkpoints.length,
      hooks: this.hooks.size,
      plugins: this.plugins.size,
      sessionEntries: this.session.size,
      worktrees: this.worktrees.length,
      activityInflight: runtimeTelemetry?.active ?? 0,
      activityCompletedEntries: runtimeTelemetry?.retainedCompletedEntries ?? 0,
      activityCompletedEntryLimit: runtimeTelemetry?.maxRetainedCompletedEntries ?? 0,
      incrementalVerificationEntries: verification.entries,
      contextLedgerEntries: contextEconomy.ledgerEntries,
      toolAvailabilitySubscriptions: runtimeDiagnostics?.toolAvailabilitySubscriptions ?? 0,
      traceEntries: runtimeDiagnostics?.traceEntries ?? 0,
      traceDroppedEntries: runtimeDiagnostics?.traceDroppedEntries ?? 0,
      traceExpiredEntries: runtimeDiagnostics?.traceExpiredEntries ?? 0,
    };
    if (runtimeTelemetry !== undefined) {
      return ok({
        tool: 'telemetry_dashboard', status: 'ready', available: true, ready: true, executed: true,
        source: 'activity-tracker',
        mcpCalls: runtimeTelemetry.calls,
        completedCalls: runtimeTelemetry.completed,
        successes: runtimeTelemetry.successes,
        errors: runtimeTelemetry.errors,
        cancellations: runtimeTelemetry.cancellations,
        active: runtimeTelemetry.active,
        averageLatencyMs: runtimeTelemetry.averageLatencyMs,
        p50LatencyMs: runtimeTelemetry.p50LatencyMs,
        p95LatencyMs: runtimeTelemetry.p95LatencyMs,
        maxLatencyMs: runtimeTelemetry.maxLatencyMs,
        perTool: runtimeTelemetry.byTool,
        batchPartialFailures: runtimeTelemetry.batchPartialFailures,
        taskLifecycleCalls: runtimeTelemetry.taskLifecycleCalls,
        recentErrorClasses: runtimeTelemetry.recentErrorClasses,
        processMemory,
        runtimeRetention,
        worktreeTopology,
        cache: { hits: cacheHits, misses: cacheMisses, hitRate: cacheHitRate, entries: verification.entries + contextEconomy.ledgerEntries, bytesSaved: verification.bytesSaved + contextEconomy.previouslySeenBytesAvoided },
        cacheHitRate,
        contextBytes: contextEconomy.contextSentBytes,
        filesScanned: contextEconomy.filesDiscovered,
        filesDelivered: contextEconomy.filesDelivered,
        contextEconomy,
        ...(traceInspection === undefined ? {} : { traceInspection }),
        ...(traceExport === undefined ? {} : { traceExport }),
      });
    }
    const filePath = this.activityLogPath();
    if (filePath === undefined) {
      return ok({
        tool: 'telemetry_dashboard', status: 'ready', available: true, ready: true, executed: true,
        source: 'runtime-counters', mcpCalls: 0, completedCalls: 0, errors: 0, averageLatencyMs: 0, p95LatencyMs: 0,
        processMemory, runtimeRetention, worktreeTopology,
        cacheHitRate: hitRate(this.cache), contextBytes: contextEconomy.contextSentBytes,
        filesScanned: contextEconomy.filesDiscovered, filesDelivered: contextEconomy.filesDelivered,
        contextEconomy,
        ...(traceInspection === undefined ? {} : { traceInspection }),
        ...(traceExport === undefined ? {} : { traceExport }),
      });
    }
    let lines: readonly string[] = [];
    try { lines = await readJsonlTail(filePath, 4 * 1024 * 1024); } catch (error: unknown) {
      if (nodeErrorCode(error) !== 'ENOENT') return err(appError('INTERNAL_ERROR', 'Telemetry could not read the local activity log', true));
    }
    const completed: { readonly durationMs: number; readonly resultCode: string }[] = [];
    let started = 0;
    for (const line of lines) {
      try {
        const value: unknown = JSON.parse(line);
        if (!isRecord(value)) continue;
        if (value.phase === 'started') started += 1;
        if (value.phase !== 'completed') continue;
        const durationMs = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) ? Math.max(0, value.durationMs) : 0;
        completed.push({ durationMs, resultCode: typeof value.resultCode === 'string' ? value.resultCode : 'UNKNOWN' });
      } catch { /* ignore malformed historical lines */ }
    }
    const durations = completed.map((entry) => entry.durationMs).sort((left, right) => left - right);
    const totalDuration = durations.reduce((sum, value) => sum + value, 0);
    const p95Index = durations.length === 0 ? -1 : Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * 0.95) - 1));
    const errors = completed.filter((entry) => entry.resultCode !== 'SUCCESS' && entry.resultCode !== 'OK' && entry.resultCode !== 'STARTED').length;
    return ok({
      tool: 'telemetry_dashboard', status: 'ready', available: true, ready: true, executed: true,
      source: 'mcp-activity.log', boundedReadBytes: 4 * 1024 * 1024,
      mcpCalls: Math.max(started, completed.length), completedCalls: completed.length, errors,
      averageLatencyMs: completed.length === 0 ? 0 : Number((totalDuration / completed.length).toFixed(2)),
      p95LatencyMs: p95Index < 0 ? 0 : durations[p95Index],
      processMemory, runtimeRetention, worktreeTopology,
      cacheHitRate: hitRate(this.cache), contextBytes: contextEconomy.contextSentBytes,
      filesScanned: contextEconomy.filesDiscovered, filesDelivered: contextEconomy.filesDelivered,
      contextEconomy,
      ...(traceInspection === undefined ? {} : { traceInspection }),
      ...(traceExport === undefined ? {} : { traceExport }),
    });
  }

  private async managedTask(
    name: 'task_create' | 'task_status' | 'task_cancel' | 'task_result' | 'task_list',
    input: Record<string, unknown>,
    signal?: AbortSignal,
    authorization?: InvocationAuthorization,
    traceId?: string,
  ): Promise<Result<unknown>> {
    const capabilities = this.services.capabilities;
    if (capabilities === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['local shell task runtime']));
    const workspaceId = readString(input, 'workspaceId');
    if (name === 'task_create') {
      const executable = readString(input, 'executable') ?? readString(input, 'command');
      if (executable === undefined) {
        return err(appError('INVALID_INPUT', 'task_create requires executable (or command); pass arguments, cwd, timeout_seconds, and workspaceId as needed'));
      }
      return capabilities.execute('shell', withCapabilityTraceId(withCapabilityOwnerMetadata({
        ...input,
        operation: 'run',
        executable,
        execution: 'background',
        ...(workspaceId === undefined ? {} : { workspaceId }),
      }, this.actor), traceId), signal, authorization);
    }
    if (name === 'task_list') {
      return capabilities.execute('shell', withCapabilityTraceId(withCapabilityOwnerMetadata({
        operation: 'list',
        ...(workspaceId === undefined ? {} : { workspaceId }),
      }, this.actor), traceId), signal, authorization);
    }
    const taskId = readString(input, 'taskId') ?? readString(input, 'task_id');
    if (taskId === undefined) return err(appError('INVALID_INPUT', `${name} requires taskId`));
    const operation = name === 'task_status' ? 'status' : name === 'task_result' ? 'result' : 'cancel';
    return capabilities.execute('shell', withCapabilityTraceId(withCapabilityOwnerMetadata({
      operation,
      task_id: taskId,
      include_stdout: true,
      include_stderr: true,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(name === 'task_cancel' ? { userConfirmed: input.userConfirmed === true } : {}),
    }, this.actor), traceId), signal, authorization);
  }

  private async agentDelegation(
    name: 'delegate' | 'delegate_status' | 'delegate_cancel' | 'delegate_result' | 'parallel_delegate',
    input: Record<string, unknown>,
    signal?: AbortSignal,
    authorization?: InvocationAuthorization,
    executionContext?: McpToolExecutionContext,
  ): Promise<Result<unknown>> {
    const provider = this.services.agentSwarm;
    if (provider === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['configured owned agent-swarm provider']));
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', `${name} requires workspaceId`));

    if (name === 'delegate' || name === 'parallel_delegate') {
      const rawTasks = name === 'delegate'
        ? [{ id: readString(input, 'taskId') ?? 'delegate-1', prompt: readString(input, 'instruction') ?? readString(input, 'prompt') ?? readString(input, 'task') ?? '' }]
        : (Array.isArray(input.tasks) ? input.tasks : []).map((entry, index) => {
          const record = isRecord(entry) ? entry : { prompt: String(entry) };
          return {
            id: readString(record, 'id') ?? `delegate-${index + 1}`,
            prompt: readString(record, 'prompt') ?? readString(record, 'instruction') ?? readString(record, 'task') ?? '',
            ...(Array.isArray(record.dependsOn) ? { dependsOn: record.dependsOn.map(String) } : {}),
          };
        });
      if (rawTasks.length === 0 || rawTasks.some((task) => task.prompt.trim().length === 0)) {
        return err(appError('INVALID_INPUT', `${name} requires ${name === 'delegate' ? 'instruction/prompt' : 'one or more tasks with prompt/instruction'}`));
      }
      if (rawTasks.length > 4) return err(appError('INVALID_INPUT', 'parallel_delegate supports at most four tasks'));
      const ids = new Set(rawTasks.map((task) => task.id));
      if (ids.size !== rawTasks.length) return err(appError('INVALID_INPUT', 'Delegated task IDs must be unique'));
      for (const task of rawTasks) {
        if (task.dependsOn?.some((dependency) => !ids.has(dependency) || dependency === task.id)) return err(appError('INVALID_INPUT', 'Delegated task dependencies must reference another task in the same request'));
      }
      const idempotencyKey = readString(input, 'idempotencyKey') ?? digest({ workspaceId, tasks: rawTasks });
      const trace = executionContext === undefined ? undefined : {
        toolName: name,
        ...(executionContext.traceContext === undefined ? {} : { traceContext: executionContext.traceContext }),
        ...(executionContext.callId === undefined ? {} : { callId: executionContext.callId }),
        ...(executionContext.goalId === undefined ? {} : { goalId: executionContext.goalId }),
        ...(executionContext.executionGeneration === undefined ? {} : { executionGeneration: executionContext.executionGeneration }),
      };
      const started = await provider.start(this.actor, {
        workspaceId,
        idempotencyKey,
        accessMode: 'read_only',
        tasks: rawTasks,
        maxConcurrency: name === 'delegate' ? 1 : boundedInteger(input.maxConcurrency, Math.min(2, rawTasks.length), 1, 4),
      }, signal, authorization, trace);
      return started.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, delegateId: started.value.swarmId, swarm: started.value }) : started;
    }

    const delegateId = readString(input, 'delegateId') ?? readString(input, 'swarmId');
    if (delegateId === undefined) return err(appError('INVALID_INPUT', `${name} requires delegateId`));
    if (name === 'delegate_status') {
      const status = await provider.status(this.actor, workspaceId, delegateId);
      return status.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, delegateId, swarm: status.value }) : status;
    }
    if (name === 'delegate_cancel') {
      const cancelled = await provider.cancel(this.actor, workspaceId, delegateId, authorization);
      return cancelled.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, delegateId, swarm: cancelled.value }) : cancelled;
    }
    const taskId = readString(input, 'taskId') ?? 'delegate-1';
    const result = await provider.result(this.actor, workspaceId, delegateId, taskId, readString(input, 'cursor') ?? '0', boundedInteger(input.maxBytes, 8_192, 1, 16_384));
    return result.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, delegateId, result: result.value }) : result;
  }

  private async createTask(kind: RuntimeTask['kind'], input: Record<string, unknown>): Promise<RuntimeTask> {
    const task: RuntimeTask = { id: randomUUID(), kind, createdAt: new Date().toISOString(), inputDigest: digest(input), state: 'queued' };
    this.tasks.set(task.id, task);
    await this.persistState();
    return task;
  }

  private taskView(id: string | undefined): unknown {
    const task = id === undefined ? undefined : this.tasks.get(id);
    return task === undefined ? { found: false, id: id ?? null } : publicTask(task);
  }

  private async cancelTask(id: string | undefined): Promise<unknown> {
    const task = id === undefined ? undefined : this.tasks.get(id);
    if (task === undefined) return { cancelled: false, id: id ?? null };
    task.state = 'cancelled';
    await this.persistState();
    return { cancelled: true, id };
  }

  private listToolSchemas(): readonly Record<string, unknown>[] {
    const discovered = this.discoveryTools?.();
    const baseline = discovered === undefined
      ? UPGRADE_TOOL_CATALOG.map((entry) => ({
          id: entry.name,
          version: '1.0.0',
          permissions: [entry.permission],
          streamable: entry.streamable === true,
          parallelSafe: entry.parallelSafe === true,
          source: 'upgrade-catalog-fallback',
          schema: upgradeToolInputJsonSchema(entry),
          inputSchema: upgradeToolInputJsonSchema(entry),
          outputSchema: upgradeToolOutputJsonSchema(),
          annotations: upgradeToolAnnotations(entry),
          execution: upgradeToolExecution(entry),
        }))
      : discovered
          .filter((tool) => this.isToolExposed(tool.name))
          .map((tool) => {
            const inputSchema = zodToolInputJsonSchema(tool);
            const outputSchema = zodSchemaToJsonSchema(tool.outputSchema);
            return {
              id: tool.name,
              version: '1.0.0',
              permissions: [tool.permission],
              streamable: tool.execution.taskSupport !== 'forbidden',
              parallelSafe: tool.permission === 'READ' && tool.annotations.readOnlyHint && !tool.annotations.destructiveHint,
              source: 'canonical-tool-registry',
              ...(inputSchema === undefined ? {} : { schema: inputSchema, inputSchema }),
              ...(outputSchema === undefined ? {} : { outputSchema }),
              annotations: tool.annotations,
              execution: tool.execution,
            };
          });
    const stored = this.session.get('toolSchemas');
    const custom = Array.isArray(stored) ? stored.filter(isRegisteredToolSchema) : [];
    const fingerprinted: Record<string, unknown>[] = [...baseline, ...custom].map((entry) => ({
      ...entry,
      schemaFingerprint: digest({
        id: entry.id,
        version: entry.version,
        permissions: entry.permissions,
        inputSchema: entry.inputSchema ?? entry.schema,
        outputSchema: entry.outputSchema,
        annotations: entry.annotations,
        execution: entry.execution,
      }),
    }));
    return fingerprinted.sort((left, right) => String(left.id).localeCompare(String(right.id)) || String(left.version).localeCompare(String(right.version)));
  }

  private async registerToolSchema(input: Record<string, unknown>): Promise<Result<unknown>> {
    const id = readString(input, 'id') ?? readString(input, 'name');
    const version = readString(input, 'version');
    const schema = isRecord(input.schema) ? input.schema : undefined;
    if (id === undefined || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) return err(appError('INVALID_INPUT', 'tool_schema_register requires a valid id/name'));
    if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) return err(appError('INVALID_INPUT', 'tool_schema_register requires a semantic version such as 1.1.0'));
    if (schema === undefined || schema.type !== 'object') return err(appError('INVALID_INPUT', 'tool_schema_register requires an object JSON schema descriptor'));
    const builtIn = UPGRADE_TOOL_CATALOG.find((entry) => entry.name === id);
    const requestedPermission = readString(input, 'permission');
    if (builtIn !== undefined && requestedPermission !== undefined && requestedPermission !== builtIn.permission) {
      return err(appError('PERMISSION_DENIED', 'A registered schema cannot change a built-in tool permission'));
    }
    const current = this.listToolSchemas().filter((entry) => entry.id === id);
    if (current.some((entry) => entry.version === version)) return err(appError('CONFLICT', 'That tool schema version is already registered'));
    const latest = current.at(-1);
    if (latest !== undefined && semanticMajor(String(latest.version)) !== semanticMajor(version)) {
      return err(appError('INVALID_INPUT', 'Schema registration must remain within the current major version'));
    }
    const previousRequired = latest !== undefined && isRecord(latest.schema) && Array.isArray(latest.schema.required) ? latest.schema.required.map(String) : [];
    const nextRequired = Array.isArray(schema.required) ? schema.required.map(String) : [];
    const newlyRequired = nextRequired.filter((key) => !previousRequired.includes(key));
    if (latest !== undefined && newlyRequired.length > 0) return err(appError('INVALID_INPUT', `Backward-compatible schemas cannot add required properties: ${newlyRequired.join(', ')}`));
    const record = {
      id, version, permissions: [builtIn?.permission ?? normalizePermission(requestedPermission)],
      streamable: input.streamable === true, parallelSafe: input.parallelSafe === true,
      source: 'registered', schema,
    };
    const stored = this.session.get('toolSchemas');
    const custom = Array.isArray(stored) ? stored.filter(isRegisteredToolSchema) : [];
    custom.push(record);
    this.session.set('toolSchemas', custom);
    const persisted = await this.persistState();
    if (!persisted) return err(appError('INTERNAL_ERROR', 'Tool schema registry could not be persisted', true));
    return ok({ tool: 'tool_schema_register', status: 'ready', available: true, ready: true, executed: true, registered: true, backwardCompatible: true, schema: record, persistence: this.stateStore === undefined ? 'memory_only' : 'session_locked_state' });
  }

  private async externalMcpInsight(name: 'mcp_discover' | 'mcp_health'): Promise<Result<unknown>> {
    const extensions = this.services.extensions;
    if (extensions === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['configured external MCP catalog']));
    const listed = await extensions.listMcpServers();
    if (!listed.ok) return listed;
    if (name === 'mcp_discover') {
      return ok({
        tool: name,
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        servers: listed.value.servers,
        nativeToolsRemainVisible: true,
        flattenChildTools: false,
      });
    }
    const servers = listed.value.servers.map((server) => ({
      name: server.name,
      enabled: server.enabled,
      connected: server.connected,
      pinned: server.pinned,
      required: server.required,
      state: server.state,
      ...(server.lastCheckedAt === undefined ? {} : { lastCheckedAt: server.lastCheckedAt }),
      ...(server.lastError === undefined ? {} : { lastError: server.lastError }),
      excluded: server.excluded,
      ...(server.exclusionReason === undefined ? {} : { exclusionReason: server.exclusionReason }),
    }));
    const nativeCapabilities = ['rag_recall', 'rag_remember', 'workspace_memory_record', 'rag_pre_edit_context', 'rag_code_search', 'rag_code_context', 'rag_code_blast_radius', 'rag_adopt_legacy_index', 'rag_code_index', 'rag_index_status', 'rag_cancel_index', 'rag_resolve_constraint', 'rag_get_event', 'rag_memory_reconcile', 'rag_code_reconcile'];
    return ok({
      tool: name,
      status: 'ready',
      available: true,
      ready: true,
      executed: true,
      servers,
      connected: servers.filter((server) => server.connected).length,
      enabled: servers.filter((server) => server.enabled).length,
      runtimePolicy: {
        version: 2,
        approval: { mode: 'trusted-memory-only', safeInternalMemoryOps: 'auto', arbitraryChildTools: 'normal-policy' },
        nativeCapabilities: { available: nativeCapabilities, workspaceScoped: true, selectiveMemory: true, automaticTurnCapture: false },
        externalMcp: { connected: servers.filter((server) => server.connected).length, enabled: servers.filter((server) => server.enabled).length },
      },
    });
  }

  private async externalMcpHub(): Promise<Result<unknown>> {
    const extensions = this.services.extensions;
    if (extensions === undefined) return ok(truthfulUnavailable('mcp_hub', 'needs_setup', ['configured external MCP catalog']));
    const listed = await extensions.listMcpServers();
    if (!listed.ok) return listed;
    const servers = listed.value.servers.map((server) => ({
      name: server.name,
      enabled: server.enabled,
      connected: server.connected,
      excluded: server.excluded,
    }));
    return ok({
      tool: 'mcp_hub', status: 'ready', available: true, ready: true, executed: true,
      servers, connected: servers.filter((server) => server.connected).length,
      flattenChildTools: false, credentialsStoredInRepository: false, authorizationUnchanged: true,
    });
  }

  private async externalMcpResources(input: Record<string, unknown>, trace?: ReturnType<typeof traceMetadataForContext>): Promise<Result<unknown>> {
    const extensions = this.services.extensions;
    if (extensions === undefined) return ok(truthfulUnavailable('mcp_resources', 'needs_setup', ['configured external MCP server with resources capability']));
    const server = readString(input, 'server');
    if (server !== undefined) {
      const listed = await extensions.listMcpResources({ server }, undefined, trace);
      if (!listed.ok) return listed;
      return ok({ tool: 'mcp_resources', status: 'ready', available: true, ready: true, executed: true, ...listed.value });
    }
    const discovered = await extensions.listMcpServers();
    if (!discovered.ok) return discovered;
    const candidates = discovered.value.servers.filter((entry) => entry.enabled && !entry.excluded);
    if (candidates.length === 0) return ok(truthfulUnavailable('mcp_resources', 'needs_setup', ['configured external MCP server with resources capability']));
    const servers: Record<string, unknown>[] = [];
    for (const candidate of candidates) {
      const listed = await extensions.listMcpResources({ server: candidate.name }, undefined, trace);
      if (listed.ok) servers.push({ server: candidate.name, connected: listed.value.connected, resources: listed.value.resources });
      else servers.push({ server: candidate.name, connected: candidate.connected, status: 'unknown', error: summarize(listed.error.message) });
    }
    return ok({ tool: 'mcp_resources', status: 'ready', available: true, ready: true, executed: true, servers });
  }

  private async selfHealPlan(input: Record<string, unknown>, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    const evidence: Record<string, unknown> = {};
    const fixes: SelfHealFix[] = [];

    if (workspaceId !== undefined && this.services.workspaceIndex !== undefined) {
      const status = await this.services.workspaceIndex.status(workspaceId);
      if (status.ok) {
        evidence.index = { indexed: status.value.indexed, entries: status.value.snapshot?.entries?.length ?? 0 };
        if (status.value.indexed !== true) {
          fixes.push({
            id: 'reindex-workspace', kind: 'reindex_workspace', tool: 'workspace_index', args: { workspaceId },
            description: 'Rebuild the persistent workspace index (read-only re-scan)', reversible: true, requiresConfirmation: false,
          });
        }
      }
    }

    if (this.services.capabilities !== undefined) {
      const list = await this.services.capabilities.execute('shell', withCapabilityTraceId({ operation: 'list' }, traceId), undefined, authorization);
      if (list.ok && typeof list.value === 'object' && list.value !== null && Array.isArray((list.value as { tasks?: unknown }).tasks)) {
        const tasks = (list.value as { tasks: Record<string, unknown>[] }).tasks;
        const cutoff = Date.now() - 24 * 60 * 60 * 1_000;
        const stale = tasks.filter((task) => task.durable === true && task.state === 'running' && typeof task.started_at === 'string' && Date.parse(task.started_at) < cutoff);
        evidence.durableTasks = { total: tasks.length, staleOlderThan24h: stale.length };
        for (const task of stale.slice(0, 10)) {
          fixes.push({
            id: `cancel-stale-task-${String(task.task_id)}`, kind: 'cancel_stale_task', tool: 'shell',
            args: { operation: 'cancel', task_id: task.task_id },
            description: `Cancel durable task ${String(task.task_id)} that has been running for over 24 hours`, reversible: false, requiresConfirmation: true,
          });
        }
      }
    }

    const planId = digest({ workspaceId: workspaceId ?? null, evidence, fixes: fixes.map((fix) => ({ id: fix.id, kind: fix.kind, args: fix.args })) });
    return ok({
      tool: 'self_heal_plan', status: 'ready', available: true, applied: false,
      planId,
      mutationRequired: fixes.some((fix) => fix.requiresConfirmation),
      safeReversibleFixes: fixes,
      automaticDestructiveRetry: false,
      auditTarget: 'recovery-plan',
      evidence,
    });
  }

  private async selfHealApply(input: Record<string, unknown>, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const plan = await this.selfHealPlan(input, authorization, traceId);
    if (!plan.ok) return plan;
    const planValue = plan.value as { planId: string; safeReversibleFixes: SelfHealFix[] };
    const requested = Array.isArray(input.fixIds) ? input.fixIds.map(String) : undefined;
    const selected = planValue.safeReversibleFixes.filter((fix) => requested === undefined || requested.includes(fix.id));
    const preview = {
      tool: 'self_heal_apply',
      planId: planValue.planId,
      selected: selected.map((fix) => ({ id: fix.id, kind: fix.kind, description: fix.description, requiresConfirmation: fix.requiresConfirmation })),
      automaticDestructiveRetry: false,
      auditTarget: 'recovery-mutation',
    };
    if (input.dryRun !== false && input.dry_run !== false) return ok({ ...preview, dryRun: true, applied: [] });
    if (!isApplicationAuthorized(authorization, input.userConfirmed === true)) {
      return err(appError('PERMISSION_REQUIRED', 'Applying a recovery plan requires explicit chat confirmation. Review self_heal_plan first, then retry with userConfirmed: true'));
    }
    const approvedPlanId = readString(input, 'planId');
    if (approvedPlanId === undefined) {
      return err(appError('PERMISSION_REQUIRED', 'Applying a recovery plan requires the planId returned by self_heal_plan'));
    }
    if (approvedPlanId !== planValue.planId) {
      return err(appError('INVALID_INPUT', 'Recovery evidence changed after preview. Run self_heal_plan again and review the new plan before applying it'));
    }

    const applied: Record<string, unknown>[] = [];
    for (const fix of selected) {
      if (fix.kind === 'reindex_workspace' && this.services.workspaceIndex !== undefined) {
        const result = await this.services.workspaceIndex.indexWorkspace(String(fix.args.workspaceId));
        applied.push({ id: fix.id, kind: fix.kind, ok: result.ok, ...(result.ok ? {} : { error: result.error.message }) });
      } else if (fix.kind === 'cancel_stale_task' && this.services.capabilities !== undefined) {
        const result = await this.services.capabilities.execute('shell', withCapabilityTraceId(fix.args, traceId), undefined, authorization);
        applied.push({ id: fix.id, kind: fix.kind, ok: result.ok, ...(result.ok ? {} : { error: result.error.message }) });
      } else {
        applied.push({ id: fix.id, kind: fix.kind, ok: false, error: 'unsupported-fix-kind' });
      }
    }
    return ok({ ...preview, dryRun: false, applied, automaticDestructiveRetry: false });
  }

  private async officePowerPoint(input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const capabilities = this.services.capabilities;
    if (capabilities === undefined) return ok({ tool: 'office_ppt', status: 'optional', available: false, reason: 'Office capability is not configured' });
    const action = readString(input, 'action') ?? 'read';
    if (action !== 'read' && action !== 'save_as') return err(appError('INVALID_INPUT', 'office_ppt action must be read or save_as'));
    const filePath = readString(input, 'file_path') ?? readString(input, 'path');
    if (filePath === undefined) return err(appError('INVALID_INPUT', 'office_ppt requires file_path'));
    const targetPath = readString(input, 'target_path') ?? readString(input, 'target');
    if (action === 'save_as' && targetPath === undefined) return err(appError('INVALID_INPUT', 'office_ppt save_as requires target_path'));
    const plan = { tool: 'office_ppt', status: 'ready', available: true, app: 'powerpoint', action, file_path: filePath, ...(targetPath === undefined ? {} : { target_path: targetPath }) };
    if (action === 'save_as' && input.dryRun !== false && input.dry_run !== false) return ok({ ...plan, dryRun: true, executed: false });
    if (action === 'save_as' && !isApplicationAuthorized(authorization, input.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'PowerPoint save_as requires explicit user confirmation'));
    let safeFilePath = filePath;
    let safeTargetPath = targetPath;
    let replacementBackup: { readonly recoveryId: string; readonly recoveryPath: string } | undefined;
    if (action === 'save_as') {
      const workspaceId = readString(input, 'workspaceId');
      if (workspaceId === undefined) return err(appError('INVALID_INPUT', 'PowerPoint save_as requires workspaceId'));
      const fileSafety = this.services.file;
      if (fileSafety === undefined) return err(appError('INTERNAL_ERROR', 'File safety service is unavailable; refusing PowerPoint save_as', true));
      const prepared = await fileSafety.prepareExternalFileMutation(this.actor, workspaceId, {
        sourcePaths: [filePath],
        targetPath: targetPath!,
        ...(input.userConfirmed === true ? { userConfirmed: true } : {}),
      }, signal, authorization);
      if (!prepared.ok) return prepared;
      safeFilePath = prepared.value.sourcePaths[0]!;
      safeTargetPath = prepared.value.targetPath;
      replacementBackup = prepared.value.replacementBackup;
    }
    const result = await capabilities.execute('office', withCapabilityTraceId({
      app: 'powerpoint',
      action,
      file_path: safeFilePath,
      ...(safeTargetPath === undefined ? {} : { target_path: safeTargetPath }),
      ...(action === 'save_as' && input.userConfirmed === true ? { userConfirmed: true } : {}),
    }, traceId), signal, authorization);
    if (!result.ok) return withReplacementRecoveryDetails(result, replacementBackup);
    return ok({
      ...plan,
      dryRun: false,
      executed: true,
      result: result.value,
      ...(replacementBackup === undefined ? {} : { replacementBackup }),
    });
  }

  private async officeOutlook(input: Record<string, unknown>, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    if (this.diagnostics.platform !== 'win32') {
      return ok(truthfulUnavailable('office_outlook', 'unsupported', ['Windows host', 'Microsoft Outlook COM'])) as Result<unknown>;
    }
    const capabilities = this.services.capabilities;
    if (capabilities === undefined) return ok({ tool: 'office_outlook', status: 'optional', available: false, reason: 'Office capability is not configured' });
    const action = readString(input, 'action') ?? 'list_messages';
    if (action !== 'list_folders' && action !== 'list_messages') return err(appError('INVALID_INPUT', 'office_outlook action must be list_folders or list_messages'));
    const folder = readString(input, 'folder');
    const maxMessages = typeof input.max_messages === 'number' ? Math.min(100, Math.max(1, Math.trunc(input.max_messages))) : undefined;
    const result = await capabilities.execute('office', withCapabilityTraceId({ app: 'outlook', action, ...(folder === undefined ? {} : { folder }), ...(maxMessages === undefined ? {} : { max_messages: maxMessages }) }, traceId), undefined, authorization);
    return result.ok ? ok({ tool: 'office_outlook', status: 'ready', available: true, action, result: result.value }) : result;
  }

  private async eventLogQuery(name: string, input: Record<string, unknown>, signal?: AbortSignal, traceId?: string): Promise<Result<unknown>> {
    const result = await this.eventLog.execute(withCapabilityTraceId({
      operation: name === 'crash_trace' ? 'crashes' : 'query',
      ...(readString(input, 'log_name') === undefined && readString(input, 'logName') === undefined ? {} : { log_name: readString(input, 'log_name') ?? readString(input, 'logName') }),
      ...(readString(input, 'provider') === undefined ? {} : { provider: readString(input, 'provider') }),
      ...(readString(input, 'since') === undefined ? {} : { since: readString(input, 'since') }),
      ...(typeof input.hours === 'number' ? { hours: input.hours } : {}),
      ...(typeof input.max_events === 'number' ? { max_events: input.max_events } : {}),
    }, traceId), signal);
    if (!result.ok) return result;
    const payload = result.value as Record<string, unknown>;
    return ok({
      tool: name,
      status: payload.available === false ? 'optional' : 'ready',
      ...payload,
    });
  }

  private async gitWorktreeSpawn(
    input: Record<string, unknown>,
    signal?: AbortSignal,
    authorization?: InvocationAuthorization,
    executionContext?: McpToolExecutionContext,
  ): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', 'workspaceId is required for a Git worktree'));
    const traceId = isTraceId(executionContext?.traceContext?.traceId) ? executionContext.traceContext.traceId : undefined;
    const worktreePath = readString(input, 'worktreePath') ?? `.worktrees/agent-${randomUUID().slice(0, 8)}`;
    const platform = this.diagnostics.platform;
    if (platform !== 'win32' && worktreePath.includes('\\')) {
      return err(appError('INVALID_INPUT', 'Git worktree path uses a foreign host path syntax'));
    }
    const pathApi = hostPathApi(platform);
    const normalizedHostPath = normalizeHostPath(worktreePath, platform);
    if (normalizedHostPath === null) return err(appError('INVALID_INPUT', 'Git worktree path uses a foreign host path syntax'));
    const absolutePath = isAbsoluteHostPath(worktreePath, platform);
    const normalizedPath = normalizedHostPath.split(pathApi.sep).join('/');
    const scopedRelativePath = !absolutePath
      && !normalizedPath.split('/').some((part) => part === '..')
      && (normalizedPath.startsWith('.worktrees/') || normalizedPath.startsWith('.unified-mpc/worktrees/'));
    if (!scopedRelativePath) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Git worktree path must remain under .worktrees or .unified-mpc/worktrees'));
    }
    const ref = readString(input, 'ref') ?? 'HEAD';
    if (ref.includes('\0') || ref.length > 256) return err(appError('INVALID_INPUT', 'Git worktree ref is invalid'));
    const installMode = input.dependencyInstallMode === 'mutable' ? 'mutable' : 'frozen';
    const bootstrapDependencies = input.bootstrapDependencies !== false;
    const emergencyOverride = !bootstrapDependencies && input.dependencyEmergencyOverride === true;
    if (!bootstrapDependencies && !emergencyOverride) {
      return err(appError(
        'INVALID_INPUT',
        'Managed worktrees require dependency bootstrap; disabling it is allowed only with dependencyEmergencyOverride for recovery.',
      ));
    }
    const dependencyPolicy = pendingDependencyPolicy(installMode);
    const plan = {
      tool: 'git_worktree_spawn',
      workspaceId,
      worktreePath: normalizedPath,
      ref,
      owner: this.actor.clientId,
      ownerSessionId: actorSessionId(this.actor),
      collisionPolicy: 'one-owner-per-worktree-path',
      mutationPolicy: 'explicit-confirmation-and-dry-run',
      dependencyPolicy,
      bootstrapDependencies,
      dependencyEmergencyOverride: emergencyOverride,
      sideEffectsStarted: false,
    };
    const dryRun = input.dryRun !== false && input.dry_run !== false;
    if (dryRun) return ok({ ...plan, dryRun: true });
    if (!isApplicationAuthorized(authorization, input.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'Creating a Git worktree requires explicit user confirmation'));
    const resolvedWorktreePath = await this.resolveManagedWorktreePath(workspaceId, normalizedPath);
    if (!resolvedWorktreePath.ok) return resolvedWorktreePath;
    const managedWorktree = resolvedWorktreePath.value;
    const managedWorktreePath = managedWorktree.relativePath;
    await this.refreshSharedState();
    if (this.worktrees.some((candidate) => candidate.workspaceId === workspaceId && candidate.worktreePath === managedWorktreePath)) {
      return err(appError('INVALID_INPUT', 'Git worktree path is already present in the shared ownership ledger'));
    }
    if (this.services.git === undefined) return ok({ ...plan, worktreePath: managedWorktreePath, dryRun: false, status: 'optional', available: false, reason: 'Git service is not configured' });
    // Two spawns of the same managed path must not interleave. Without this,
    // both can read the pre-state before either `git worktree add` registers the
    // path, and the loser then sees the winner's fresh registration as its own
    // leftover and removes the winner's worktree. The lock is keyed by the host
    // path identity (case-folded on win32, like `sameHostPath`) and lives in the
    // shared runtime state directory, so it also covers the per-request,
    // per-session and per-connection runtime instances.
    const spawnLockKey = `${workspaceId}\0${comparableHostPath(managedWorktree.absolutePath, platform) ?? managedWorktree.absolutePath}`;
    let result: Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
    try {
      result = await this.withWorktreeSpawnLock(spawnLockKey, () =>
        this.addManagedWorktree({
          workspaceId,
          managedWorktreePath,
          absolutePath: managedWorktree.absolutePath,
          ref,
          userConfirmed: input.userConfirmed === true,
          candidateTimeoutMs: typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined,
          signal,
          authorization,
          traceId,
        }));
    } catch (error) {
      if (!isRuntimeLockTimeout(error)) throw error;
      return err(appError(
        'CONFLICT',
        `Another session is already creating ${managedWorktreePath}, so this attempt did not start. Retry after that spawn finishes.`,
        true,
      ));
    }
    if (!result.ok) return result;

    const ledgerEntry: WorktreeLedgerEntry = {
      workspaceId,
      worktreePath: managedWorktreePath,
      ref,
      owner: this.actor.clientId,
      ownerSessionId: actorSessionId(this.actor),
      createdAt: new Date().toISOString(),
      dependencyPolicy,
    };
    await this.mutateSharedState((_plugins, worktrees) => {
      if (!worktrees.some((candidate) => candidate.workspaceId === workspaceId && candidate.worktreePath === managedWorktreePath)) {
        worktrees.push(ledgerEntry);
      }
    });

    const traceparent = traceMetadataForContext(executionContext?.traceContext)?.traceparent;
    const dependencyBootstrap = bootstrapDependencies
      ? await this.bootstrapNewWorktreeDependencies(workspaceId, managedWorktreePath, installMode, input, signal, traceparent)
      : ok(skippedDependencyPolicy(
        installMode,
        'Dependency bootstrap was disabled under the explicit emergency recovery override; migration remains pending.',
        true,
      ));
    if (!dependencyBootstrap.ok) return dependencyBootstrap;

    await this.mutateSharedState((_plugins, worktrees) => {
      const index = worktrees.findIndex((candidate) => candidate.workspaceId === workspaceId && candidate.worktreePath === managedWorktreePath);
      if (index !== -1) worktrees[index] = { ...worktrees[index]!, dependencyPolicy: dependencyBootstrap.value };
    });

    if (dependencyBootstrap.value.status === 'blocked' || dependencyBootstrap.value.status === 'bootstrap_failed') {
      return err(appError(
        'CONFLICT',
        `Worktree was created but dependency bootstrap did not complete: ${dependencyBootstrap.value.blockingReasons.join('; ') || dependencyBootstrap.value.status}`,
        true,
      ));
    }

    return ok({
      ...plan,
      worktreePath: managedWorktreePath,
      dryRun: false,
      sideEffectsStarted: true,
      status: 'completed',
      result: result.value,
      ownershipLedger: true,
      dependencyPolicy: dependencyBootstrap.value,
    });
  }

  /**
   * Worktree paths Git currently registers, or `undefined` when the listing is
   * unavailable. This is the ownership evidence for spawn cleanup: the pre-add
   * list plus the post-failure list prove whether a registration appeared
   * during the attempt, so an unavailable listing must stay silent instead of
   * inventing a leftover.
   */
  private async registeredWorktreePaths(
    workspaceId: string,
    authorization: InvocationAuthorization | undefined,
    userConfirmed: boolean,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<readonly string[] | undefined> {
    if (this.services.git === undefined) return undefined;
    const listing = await this.services.git.run(this.actor, {
      workspaceId,
      args: ['worktree', 'list', '--porcelain', '-z'],
      userConfirmed,
      ...(traceId === undefined ? {} : { traceId }),
    }, signal, authorization);
    if (!listing.ok || listing.value.exitCode !== 0) return undefined;
    // `-z` separates fields with NUL instead of newline and never quotes a
    // path, so a path that contains a newline or a quote still compares as the
    // exact bytes Git stores. An older Git that rejects `-z` fails the listing,
    // which stays silent rather than guessing.
    return listing.value.stdout
      .split('\0')
      .filter((record) => record.startsWith('worktree '))
      .map((record) => record.slice('worktree '.length))
      .filter((candidate) => candidate.length > 0);
  }

  /**
   * Run the `git worktree add` attempt for one managed path and clear a
   * registration that the attempt itself left behind.
   *
   * The pre-state is the only evidence that separates "this attempt created the
   * registration" from "another owner's worktree is already at that path", so it
   * is captured before the mutation instead of guessed from the failure. The
   * caller holds the per-path lock, so a second spawn of the same path cannot
   * observe this attempt's registration as its own leftover.
   */
  private async addManagedWorktree(params: {
    readonly workspaceId: string;
    readonly managedWorktreePath: string;
    readonly absolutePath: string;
    readonly ref: string;
    readonly userConfirmed: boolean;
    readonly candidateTimeoutMs: number | undefined;
    readonly signal: AbortSignal | undefined;
    readonly authorization: InvocationAuthorization | undefined;
    readonly traceId: string | undefined;
  }): Promise<Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>> {
    const { workspaceId, managedWorktreePath, absolutePath, ref, traceId } = params;
    const git = this.services.git;
    if (git === undefined) return err(appError('INTERNAL_ERROR', 'Git service is not configured', true));
    const platform = this.diagnostics.platform;
    const registrationsBefore = await this.registeredWorktreePaths(
      workspaceId,
      params.authorization,
      params.userConfirmed,
      params.signal,
      traceId,
    );
    const registeredBefore = registrationsBefore?.some(
      (candidate) => sameHostPath(candidate, absolutePath, platform),
    ) === true;
    const result = await git.run(this.actor, {
      workspaceId,
      args: ['worktree', 'add', '--detach', managedWorktreePath, ref],
      ...(params.candidateTimeoutMs === undefined ? {} : { timeoutMs: params.candidateTimeoutMs }),
      ...(traceId === undefined ? {} : { traceId }),
    }, undefined, params.authorization);
    if (!result.ok) return result;
    // `git worktree add` reports a refusal as an ordinary result, so the exit
    // code is the only evidence the directory exists. Registering ownership for
    // a worktree Git never created would make every later reconcile trust a
    // path that was never there, and would hide the real failure from callers.
    if (result.value.exitCode === 0) return ok(result.value);
    // A failed add can leave the path registered even though the command
    // reported failure, which is why a retry then fails with "already exists"
    // instead of the original cause.
    //
    // The post-list deliberately does not reuse the caller's signal: a
    // cancelled add still needs to be observed, because Git can leave the path
    // registered when it is terminated mid-checkout, and the next attempt would
    // then classify that registration as someone else's and refuse to clear it.
    const registered = await this.registeredWorktreePaths(
      workspaceId,
      params.authorization,
      params.userConfirmed,
      undefined,
      traceId,
    );
    const leftRegistered = registered?.some(
      (candidate) => sameHostPath(candidate, absolutePath, platform),
    ) === true;
    // Only a registration that appeared during this attempt is ours to clear.
    // A path that was already registered stays untouched even when the add
    // failed, because removing it would delete another owner's worktree; an
    // unreadable listing keeps the conservative report-only behaviour too.
    const cleanup = leftRegistered && registrationsBefore !== undefined && !registeredBefore
      ? await this.clearSpawnLeftover(workspaceId, managedWorktreePath, traceId)
      : undefined;
    const detail = result.value.stderr.trim();
    return err(appError(
      'CONFLICT',
      `Git refused to create worktree ${managedWorktreePath}`
        + (detail.length === 0 ? ` with exit code ${result.value.exitCode}` : `: ${detail}`)
        + describeSpawnLeftover({ leftRegistered, registeredBefore, cleanup, worktreePath: managedWorktreePath }),
      true,
    ));
  }

  /**
   * Serialize work on one managed worktree path while leaving different paths
   * parallel. With durable state the lock is a shared file lock, so it also
   * covers the other runtime instances the server builds per request, session
   * and connection; without durable state only this instance can collide, and
   * the in-process chain is enough. `run` still executes when the previous
   * holder failed, so one broken spawn cannot deadlock the path.
   */
  private async withWorktreeSpawnLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (this.stateStore !== undefined) return this.stateStore.withSpawnLock(key, run);
    const previous = this.worktreeSpawnLocks.get(key);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const queued = (previous ?? Promise.resolve()).then(() => held, () => held);
    this.worktreeSpawnLocks.set(key, queued);
    if (previous !== undefined) await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
      if (this.worktreeSpawnLocks.get(key) === queued) this.worktreeSpawnLocks.delete(key);
    }
  }

  /**
   * Clear a registration that this failed spawn created. The caller has already
   * proven it appeared during the attempt; a pre-existing registration is never
   * passed here, and no ledger entry is written for a worktree that was never
   * created. A refused removal reports Git's own reason instead of a hint that
   * cannot work for that state.
   */
  private async clearSpawnLeftover(
    workspaceId: string,
    worktreePath: string,
    traceId?: string,
  ): Promise<{ readonly cleared: boolean; readonly reason?: string }> {
    if (this.services.git === undefined) return { cleared: false, reason: 'Git service is not configured' };
    const removed = await this.services.git.removeManagedWorktree(this.actor, workspaceId, {
      worktreePath,
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (!removed.ok) return { cleared: false, reason: summarizeGitFailure(removed.error.message) };
    if (removed.value.exitCode !== 0) {
      const reason = summarizeGitFailure(removed.value.stderr);
      return {
        cleared: false,
        reason: reason.length === 0 ? `git worktree remove exited with code ${removed.value.exitCode}` : reason,
      };
    }
    return { cleared: true };
  }

  private async resolveManagedWorktreePath(
    workspaceId: string,
    worktreePath: string,
  ): Promise<Result<{ readonly relativePath: string; readonly absolutePath: string }>> {
    if (this.services.workspaceInfo === undefined) {
      return err(appError('INTERNAL_ERROR', 'Managed worktree creation requires workspace metadata to resolve the owning root', true));
    }

    const workspaceInfo = await this.services.workspaceInfo.info(this.actor, workspaceId);
    if (!workspaceInfo.ok) return err(workspaceInfo.error);
    const workspace = workspaceFromInfo(workspaceInfo.value, workspaceId);
    if (workspace === undefined) {
      return err(appError('INTERNAL_ERROR', 'Workspace metadata did not include a canonical workspace identity and root', true));
    }

    const resolved = await resolveManagedWorktreePath(workspace, worktreePath, this.diagnostics.platform);
    return resolved.ok
      ? ok({ relativePath: resolved.value.relativePath, absolutePath: resolved.value.absolutePath })
      : err(resolved.error);
  }

  private async bootstrapNewWorktreeDependencies(
    workspaceId: string,
    worktreePath: string,
    installMode: 'frozen' | 'mutable',
    input: Record<string, unknown>,
    signal?: AbortSignal,
    traceparent?: string,
  ): Promise<Result<WorktreeDependencyPolicyState>> {
    if (this.services.workspaceInfo === undefined) {
      return ok(skippedDependencyPolicy(installMode, 'Workspace metadata service is unavailable.'));
    }

    const workspaceInfo = await this.services.workspaceInfo.info(this.actor, workspaceId);
    if (!workspaceInfo.ok) return err(workspaceInfo.error);
    const workspaceRoot = workspaceRootFromInfo(workspaceInfo.value);
    if (workspaceRoot === undefined) {
      return err(appError('INTERNAL_ERROR', 'Workspace metadata did not include a usable root path', true));
    }

    const platform = this.diagnostics.platform;
    const pathApi = hostPathApi(platform);
    const nativeWorktreePath = worktreePath.split('/').join(pathApi.sep);
    const worktreeRoot = isAbsoluteHostPath(worktreePath, platform)
      ? normalizeHostPath(worktreePath, platform)
      : pathApi.resolve(workspaceRoot, nativeWorktreePath);
    if (worktreeRoot === null) return err(appError('INVALID_INPUT', 'Worktree path could not be normalized for dependency bootstrap'));

    const sharedCacheRoot = this.services.runtimeStatePath === undefined
      ? pathApi.join(os.homedir(), '.unified-mpc', 'dependency-cache')
      : pathApi.join(pathApi.dirname(this.services.runtimeStatePath), 'dependency-cache');

    const bootstrapInput = {
      rootPath: worktreeRoot,
      sharedCacheRoot,
      installMode,
      worktree: { isNew: true } as const,
    };
    let prepared: DependencyBootstrapPlan;
    try {
      prepared = await prepareDependencyBootstrap(bootstrapInput);
    } catch (error: unknown) {
      return ok(failedDependencyPolicy(installMode, `Dependency policy resolution failed: ${error instanceof Error ? error.message : String(error)}`));
    }

    const timeoutMs = dependencyBootstrapTimeout(input);
    let runtimeVersion: string | undefined;
    if (prepared.status === 'ready' && prepared.strategy.ecosystem === 'python-uv') {
      const probed = await runDependencyCommand({
        executable: 'uv',
        args: ['--version'],
        cwd: prepared.strategy.rootPath,
        environment: {},
        phase: 'setup',
      }, signal, timeoutMs, platform, traceparent);
      if (!probed.ok) return ok(failedDependencyPolicy(installMode, probed.error.message));
      runtimeVersion = parseRuntimeVersion(probed.value.stdout, 'uv');
      if (runtimeVersion === undefined) {
        return ok(failedDependencyPolicy(installMode, `Unable to parse uv runtime version from: ${probed.value.stdout.trim() || '<empty>'}`));
      }
      try {
        prepared = await prepareDependencyBootstrap({
          ...bootstrapInput,
          runtimeVersions: { uv: runtimeVersion },
        });
      } catch (error: unknown) {
        return ok(failedDependencyPolicy(installMode, `Dependency resource resolution failed after uv probe: ${error instanceof Error ? error.message : String(error)}`));
      }
    }

    const policy = dependencyPolicyFromPlan(prepared, runtimeVersion);
    if (prepared.status === 'unsupported') return ok({ ...policy, lastBootstrapResult: 'skipped' });
    if (prepared.status !== 'ready') return ok(policy);
    if (prepared.strategy.versionCheck !== undefined) {
      const checkCommand: DependencyInstallCommand = {
        executable: prepared.strategy.versionCheck.executable,
        args: prepared.strategy.versionCheck.args,
        cwd: prepared.strategy.rootPath,
        environment: {},
        phase: 'setup',
      };
      const checked = await runDependencyCommand(checkCommand, signal, timeoutMs, platform, traceparent);
      if (!checked.ok) return ok(failedDependencyPolicy(installMode, checked.error.message, policy));
      const actualVersion = checked.value.stdout.trim();
      if (actualVersion !== prepared.strategy.versionCheck.expectedVersion) {
        return ok(failedDependencyPolicy(
          installMode,
          `Expected ${prepared.strategy.packageManager}@${prepared.strategy.versionCheck.expectedVersion} but found ${actualVersion || 'unknown version'}.`,
          policy,
        ));
      }
    }

    for (const command of prepared.strategy.commands) {
      const executed = await runDependencyCommand(command, signal, timeoutMs, platform, traceparent);
      if (!executed.ok) return ok(failedDependencyPolicy(installMode, executed.error.message, policy));
    }

    return ok({
      ...policy,
      status: 'ready',
      lastBootstrapResult: prepared.strategy.commands.length === 0 ? 'skipped' : 'installed',
      migrationPhase: 'migrated',
    });
  }

  private async gitWorktreeRemove(
    input: Record<string, unknown>,
    authorization?: InvocationAuthorization,
    executionContext?: McpToolExecutionContext,
  ): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    const rawWorktreePath = readString(input, 'worktreePath');
    const traceId = isTraceId(executionContext?.traceContext?.traceId) ? executionContext.traceContext.traceId : undefined;
    const platform = this.diagnostics.platform;
    if (rawWorktreePath !== undefined && platform !== 'win32' && rawWorktreePath.includes('\\')) {
      return err(appError('INVALID_INPUT', 'Git worktree path uses a foreign host path syntax'));
    }
    const normalizedHostPath = rawWorktreePath === undefined ? undefined : normalizeHostPath(rawWorktreePath, platform);
    const worktreePath = normalizedHostPath === null || normalizedHostPath === undefined
      ? undefined
      : normalizedHostPath.split(hostPathApi(platform).sep).join('/');
    if (workspaceId === undefined || worktreePath === undefined) return err(appError('INVALID_INPUT', 'workspaceId and worktreePath are required'));
    await this.refreshSharedState();
    const entry = this.worktrees.find((candidate) => candidate.workspaceId === workspaceId && candidate.worktreePath === worktreePath);
    if (entry === undefined) return err(appError('PROCESS_NOT_FOUND', 'Worktree is not in the ownership ledger; refusing to remove unknown worktrees'));
    if (entry.owner !== this.actor.clientId || (entry.ownerSessionId !== undefined && entry.ownerSessionId !== actorSessionId(this.actor))) {
      return err(appError('PERMISSION_DENIED', 'Worktree is owned by another client session'));
    }
    const cleanupBlocker = await this.runtimeDeploymentCleanupBlocker(workspaceId, worktreePath);
    const worktreeSafety = await this.worktreeCleanupSafety(workspaceId, worktreePath, traceId);
    if (!worktreeSafety.ok) return worktreeSafety;
    const plan = {
      tool: 'git_worktree_remove', workspaceId, worktreePath,
      owner: entry.owner,
      mutationPolicy: 'explicit-confirmation-and-dry-run',
      dependencyPolicy: entry.dependencyPolicy,
      cleanupBlocker,
      worktreeSafety: worktreeSafety.value,
    };
    if (input.dryRun !== false && input.dry_run !== false) return ok({ ...plan, dryRun: true });
    if (!isApplicationAuthorized(authorization, input.userConfirmed === true)) return err(appError('PERMISSION_REQUIRED', 'Removing a Git worktree requires explicit user confirmation'));
    if (this.services.git === undefined) return ok({ ...plan, dryRun: false, status: 'optional', available: false, reason: 'Git service is not configured' });
    // A dry run may report that safety is unavailable, but the destructive
    // call must never fall back to the old ownership-only check.
    if (worktreeSafety.value.status === 'unavailable') {
      return err(appError(
        'CONFLICT',
        'Goal worktree reconciliation is unavailable; refusing to remove a worktree whose safety cannot be verified',
        true,
      ));
    }
    if (worktreeSafety.value.status === 'blocked') {
      const details = worktreeSafety.value.blockerDetails.length === 0
        ? worktreeSafety.value.blockers.join(', ')
        : worktreeSafety.value.blockerDetails.join('; ');
      return err(appError(
        'CONFLICT',
        `Worktree ${worktreePath} still holds work that removal would discard or cannot verify: ${details}`,
        true,
      ));
    }
    if (cleanupBlocker.blocked) {
      const details = cleanupBlocker.reason === 'active_runtime_reference'
        ? cleanupBlocker.references.map((reference) => `${reference.kind}:${reference.path}`).join(', ')
        : cleanupBlocker.uncertainties.join('; ');
      return err(appError(
        'CONFLICT',
        `Worktree cleanup blocked by ${cleanupBlocker.reason ?? 'runtime deployment state'}${details.length === 0 ? '' : `: ${details}`}`,
        true,
      ));
    }
    // Removal goes through the purpose-scoped capability, not the agent-facing
    // `git_run` gate: that gate keeps its blanket refusal of `git worktree
    // remove`, while this capability only ever targets a managed path. This
    // caller's ownership evidence is ledger ownership; spawn cleanup passes the
    // pre-state proof instead.
    const result = await this.services.git.removeManagedWorktree(this.actor, workspaceId, {
      worktreePath,
      ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (!result.ok) return result;
    // Git reports a refusal as an ordinary command result, so the exit code is
    // the only evidence that the worktree was really removed. The one benign
    // refusal is a path that is already gone and already unregistered: a
    // registration Git has pruned cannot be removed again, and the ownership
    // record is stale rather than wrong. Every other refusal keeps the ledger
    // entry so the failure stays visible instead of echoing a success that
    // never happened.
    const alreadyReconciled = result.value.exitCode !== 0
      && worktreeSafety.value.pathMissing
      && /is not a working tree/i.test(result.value.stderr);
    if (result.value.exitCode !== 0 && !alreadyReconciled) {
      const detail = result.value.stderr.trim();
      return err(appError(
        'CONFLICT',
        `Git refused to remove worktree ${worktreePath}${detail.length === 0 ? ` with exit code ${result.value.exitCode}` : `: ${detail}`}`,
        true,
      ));
    }
    await this.mutateSharedState((_plugins, worktrees) => {
      const index = worktrees.findIndex((candidate) => candidate.workspaceId === workspaceId && candidate.worktreePath === worktreePath);
      if (index !== -1) worktrees.splice(index, 1);
    });
    return ok({
      ...plan,
      dryRun: false,
      sideEffectsStarted: true,
      status: alreadyReconciled ? 'already_absent' : 'completed',
      result: result.value,
    });
  }

  /**
   * A removal is irreversible for uncommitted or conflicted work, so ask the
   * same reconciliation the lifecycle report and goal completion use. An
   * unverifiable classification fails the removal closed instead of assuming
   * the worktree is clean.
   */
  private async worktreeCleanupSafety(
    workspaceId: string,
    worktreePath: string,
    traceId?: string,
  ): Promise<Result<WorktreeCleanupSafety>> {
    const goalWorktrees = this.services.goalWorktrees;
    if (goalWorktrees === undefined) {
      return ok({ status: 'unavailable', blockers: [], blockerDetails: [], pathMissing: false });
    }
    const classified = await goalWorktrees.classify({
      workspaceId,
      actor: { clientId: this.actor.clientId, sessionId: actorSessionId(this.actor) },
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (!classified.ok) {
      return err(appError(
        'CONFLICT',
        `Worktree safety could not be verified: ${classified.error.message}`,
        true,
      ));
    }
    const entry = classified.value.entries.find((candidate) => candidate.worktreePath === worktreePath);
    if (entry === undefined) {
      return err(appError(
        'CONFLICT',
        `Worktree ${worktreePath} is in the ownership ledger but the reconciler did not classify it; refusing to remove unverified work`,
        true,
      ));
    }
    const preview = goalWorktreeRemovalPreview(entry);
    return ok({
      status: preview.status,
      blockers: preview.blockers,
      blockerDetails: preview.blockerDetails,
      // `path_missing` returns before any removal blocker is derived, so a
      // missing path never weakens a refusal that holds recoverable work.
      pathMissing: preview.pathMissing,
    });
  }

  private async runtimeDeploymentCleanupBlocker(
    workspaceId: string,
    worktreePath: string,
  ): Promise<RuntimeDeploymentCleanupBlocker> {
    if (this.diagnostics.platform !== 'linux') {
      return { blocked: false, reason: null, references: [], uncertainties: [] };
    }
    if (this.services.workspaceInfo === undefined) {
      return {
        blocked: true,
        reason: 'runtime_reference_unknown',
        references: [],
        uncertainties: ['workspace root is unavailable for runtime-reference reconciliation'],
      };
    }

    const info = await this.services.workspaceInfo.info(this.actor, workspaceId);
    if (!info.ok || typeof info.value !== 'object' || info.value === null || Array.isArray(info.value)) {
      return {
        blocked: true,
        reason: 'runtime_reference_unknown',
        references: [],
        uncertainties: ['workspace root could not be resolved for runtime-reference reconciliation'],
      };
    }
    const workspace = info.value as Record<string, unknown>;
    const rootValue = typeof workspace.realRootPath === 'string'
      ? workspace.realRootPath
      : typeof workspace.rootPath === 'string'
        ? workspace.rootPath
        : undefined;
    if (rootValue === undefined || !path.isAbsolute(rootValue)) {
      return {
        blocked: true,
        reason: 'runtime_reference_unknown',
        references: [],
        uncertainties: ['workspace root is not an absolute host path'],
      };
    }

    const cleanupPath = path.isAbsolute(worktreePath)
      ? path.resolve(worktreePath)
      : path.resolve(rootValue, worktreePath);
    return runtimeDeploymentCleanupBlocker(cleanupPath, this.services.runtimeDeploymentReferenceOptions);
  }

  private async repositoryMap(workspaceId: string | undefined): Promise<Result<unknown>> {
    if (workspaceId === undefined || this.services.workspaceIndex === undefined) return ok({ workspaceId: workspaceId ?? null, entries: [], indexed: false, traversable: true });
    // #139: entries are the answer, so they come from the reconciling read. `status()` would report
    // an aged snapshot without repairing it.
    const snapshot = await this.services.workspaceIndex.readSnapshot(workspaceId);
    if (!snapshot.ok) return snapshot;
    const entries = snapshot.value?.entries ?? [];
    return ok({ workspaceId, indexed: snapshot.value !== null, traversable: true, counts: countKinds(entries), entries: entries.map((entry) => ({ path: entry.relativePath, kind: entry.kind, language: entry.language, isTest: entry.isTest })) });
  }

  private async contextExpansion(name: string, workspaceId: string | undefined, query: string | undefined): Promise<Result<unknown>> {
    if (workspaceId === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['registered workspace']));
    if (this.services.workspaceIndex === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['workspace index service']));
    const snapshot = await this.services.workspaceIndex.readSnapshot(workspaceId);
    if (!snapshot.ok) return snapshot;
    const needle = (query ?? '').toLowerCase();
    const references = (snapshot.value?.entries ?? []).filter((entry) => needle.length === 0 || entry.relativePath.toLowerCase().includes(needle) || entry.symbols.some((symbol) => symbol.toLowerCase().includes(needle))).slice(0, 100).map((entry) => ({ path: entry.relativePath, imports: entry.imports, exports: entry.exports, tests: entry.isTest }));
    return ok({ workspaceId, query: query ?? '', references, optional: true, continuationAvailable: false });
  }

  private async indexQuery(name: string, workspaceId: string | undefined, query: string): Promise<Result<unknown>> {
    if (workspaceId === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['registered workspace']));
    if (this.services.workspaceIndex === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['workspace index service']));
    // #139: serve through the reconciling read path. `status()` reports freshness but never repairs
    // it, so an aged snapshot after a lost watcher hint would have answered these queries for as
    // long as the process lived.
    const snapshot = await this.services.workspaceIndex.readSnapshot(workspaceId);
    if (!snapshot.ok) return snapshot;
    const needle = query.toLowerCase();
    const entries = snapshot.value?.entries ?? [];
    const matches = entries.filter((entry) => entry.symbols.some((symbol) => symbol.toLowerCase().includes(needle)) || entry.relativePath.toLowerCase().includes(needle)).map((entry) => ({ path: entry.relativePath, symbols: entry.symbols, functions: entry.functions, classes: entry.classes, interfaces: entry.interfaces, imports: entry.imports, exports: entry.exports, isTest: entry.isTest }));
    return ok({ tool: name, query, indexed: snapshot.value !== null, matches, lowerRankedResultsRemainAvailable: true });
  }

  private async benchmarkRun(input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', 'benchmark_run requires workspaceId'));
    const processService = this.services.process;
    const fileService = this.services.file;
    if (processService === undefined || fileService === undefined) {
      return ok(truthfulUnavailable('benchmark_run', 'needs_setup', [
        ...(processService === undefined ? ['managed process service'] : []),
        ...(fileService === undefined ? ['workspace file service'] : []),
      ]));
    }
    const detected = await this.detectBenchmarkCommand(workspaceId, authorization);
    if (!detected.ok) return detected;
    const plan = {
      tool: 'benchmark_run', status: 'ready', available: true, ready: true,
      workspaceId, scenario: readString(input, 'scenario') ?? detected.value.script,
      command: detected.value, mutationPolicy: 'managed-process-policy',
    };
    if (input.dryRun !== false && input.dry_run !== false) return ok({ ...plan, dryRun: true, executed: false, started: false });
    const started = await processService.start(this.actor, workspaceId, {
      executable: detected.value.executable,
      args: detected.value.args,
      timeoutMs: boundedInteger(input.timeoutMs ?? input.timeout_ms, 15 * 60_000, 1_000, 4 * 60 * 60_000),
      ...(input.userConfirmed === true ? { userConfirmed: true } : {}),
    }, signal, authorization, traceId);
    if (!started.ok) return started;
    const run = {
      id: randomUUID(), workspaceId, processId: started.value.processId,
      scenario: readString(input, 'scenario') ?? detected.value.script,
      command: detected.value,
      startedAt: new Date().toISOString(),
    };
    const existing = this.session.get('benchmarkRuns');
    const runs = Array.isArray(existing) ? existing.filter(isBenchmarkRunRecord) : [];
    runs.push(run);
    this.session.set('benchmarkRuns', runs.slice(-50));
    await this.persistState();
    return ok({ ...plan, dryRun: false, executed: true, started: true, benchmarkRunId: run.id, process: started.value });
  }

  private async detectBenchmarkCommand(workspaceId: string, authorization?: InvocationAuthorization): Promise<Result<{ readonly executable: string; readonly args: readonly string[]; readonly script: string }>> {
    const file = this.services.file;
    if (file === undefined) return ok(truthfulUnavailable('benchmark_run', 'needs_setup', ['workspace file service'])) as Result<{ readonly executable: string; readonly args: readonly string[]; readonly script: string }>;
    const packageJson = await file.readFile(this.actor, workspaceId, { path: 'package.json' }, authorization);
    if (!packageJson.ok) {
      if (packageJson.error.code === 'FILE_NOT_FOUND') return err(appError('INVALID_INPUT', 'No package.json benchmark script was detected in this workspace'));
      return packageJson as Result<{ readonly executable: string; readonly args: readonly string[]; readonly script: string }>;
    }
    const content = (packageJson.value as { content?: unknown }).content;
    if (typeof content !== 'string') return err(appError('INVALID_INPUT', 'package.json is not a readable text file'));
    let parsed: unknown;
    try { parsed = JSON.parse(content); } catch { return err(appError('INVALID_INPUT', 'package.json contains invalid JSON')); }
    if (!isRecord(parsed) || !isRecord(parsed.scripts)) return err(appError('INVALID_INPUT', 'No package.json scripts were found for benchmark detection'));
    const scripts = parsed.scripts;
    const script = ['benchmark:baseline', 'benchmark', 'bench'].find((candidate) => typeof scripts[candidate] === 'string' && String(scripts[candidate]).trim().length > 0);
    if (script === undefined) return err(appError('INVALID_INPUT', 'No benchmark:baseline, benchmark, or bench package script was detected'));
    const packageManager = typeof parsed.packageManager === 'string' ? parsed.packageManager.trim() : '';
    return ok(benchmarkPackageCommand(packageManager, script, this.diagnostics.platform));
  }

  private async regressionReport(input: Record<string, unknown>): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    const stored = this.session.get('benchmarkRuns');
    const runs = (Array.isArray(stored) ? stored.filter(isBenchmarkRunRecord) : [])
      .filter((run) => workspaceId === undefined || run.workspaceId === workspaceId);
    const processService = this.services.process;
    const reports: Record<string, unknown>[] = [];
    for (const run of runs.slice(-20)) {
      if (processService === undefined) {
        reports.push({ ...run, state: 'unavailable', reason: 'managed process service is not configured' });
        continue;
      }
      const status = await processService.status(this.actor, run.workspaceId, run.processId);
      if (!status.ok) {
        reports.push({ ...run, state: 'unavailable', reason: status.error.message });
        continue;
      }
      let output: unknown = null;
      if (['exited', 'failed', 'stopped', 'timed_out'].includes(status.value.state)) {
        const logs = await processService.logs(this.actor, run.workspaceId, run.processId, { tailLines: 200 });
        output = logs.ok ? logs.value : { error: logs.error.message };
      }
      const durationMs = status.value.finishedAt === undefined
        ? null
        : Math.max(0, new Date(status.value.finishedAt).getTime() - new Date(status.value.startedAt).getTime());
      reports.push({ ...run, state: status.value.state, exitCode: status.value.exitCode ?? null, durationMs, output });
    }
    const terminal = reports.filter((entry) => ['exited', 'failed', 'stopped', 'timed_out'].includes(String(entry.state)));
    const failed = terminal.filter((entry) => entry.state !== 'exited' || (typeof entry.exitCode === 'number' && entry.exitCode !== 0));
    return ok({
      tool: 'regression_report', status: 'ready', available: true, ready: true, executed: true,
      workspaceId: workspaceId ?? null, runs: reports, retainedRuns: runs.length,
      terminalRuns: terminal.length, regressions: failed.map((entry) => ({ benchmarkRunId: entry.id, scenario: entry.scenario, state: entry.state, exitCode: entry.exitCode })),
      persistence: this.stateStore === undefined ? 'memory_only' : 'session_locked_state',
    });
  }

  private async projectProfile(
    name: 'project_profile_get' | 'project_profile_set',
    input: Record<string, unknown>,
    signal?: AbortSignal,
    authorization?: InvocationAuthorization,
  ): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', `${name} requires workspaceId`));
    const file = this.services.file;
    if (file === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['workspace file service']));
    const profilePath = '.unified-mpc/project-profile.json';
    if (name === 'project_profile_get') {
      const loaded = await file.readFile(this.actor, workspaceId, { path: profilePath }, authorization);
      if (!loaded.ok) {
        if (loaded.error.code === 'FILE_NOT_FOUND') return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, workspaceId, source: profilePath, profile: null });
        return loaded;
      }
      const content = (loaded.value as { content?: unknown }).content;
      if (typeof content !== 'string') return err(appError('INTERNAL_ERROR', 'Project profile file returned a non-text payload', true));
      try {
        const profile: unknown = JSON.parse(content);
        if (!isRecord(profile)) return err(appError('INVALID_INPUT', 'Project profile must contain a JSON object'));
        return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, workspaceId, source: profilePath, profile });
      } catch {
        return err(appError('INVALID_INPUT', 'Project profile contains invalid JSON'));
      }
    }
    const profile = isRecord(input.profile) ? input.profile : isRecord(input.conventions) ? input.conventions : undefined;
    if (profile === undefined) return err(appError('INVALID_INPUT', 'project_profile_set requires profile (a JSON object)'));
    const normalized = validateProjectProfile(profile);
    if (!normalized.ok) return normalized;
    const content = `${JSON.stringify(normalized.value, null, 2)}\n`;
    if (Buffer.byteLength(content, 'utf8') > 128 * 1024) return err(appError('FILE_TOO_LARGE', 'Project profile exceeds 128 KiB'));
    if (input.dryRun !== false && input.dry_run !== false) return ok({ tool: name, status: 'ready', available: true, ready: true, executed: false, dryRun: true, workspaceId, source: profilePath, profile: normalized.value });
    const saved = await file.writeFile(this.actor, workspaceId, { path: profilePath, content, overwriteExisting: true, ...(input.userConfirmed === true ? { userConfirmed: true } : {}) }, signal, authorization);
    return saved.ok
      ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, dryRun: false, workspaceId, source: profilePath, profile: normalized.value, write: saved.value })
      : saved;
  }

  private async compoundContext(name: string, input: Record<string, unknown>, trace?: ReturnType<typeof traceMetadataForContext>): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    const requirements = [
      ...(workspaceId === undefined ? ['registered workspace'] : []),
      ...(this.services.search === undefined ? ['workspace search service'] : []),
      ...(this.services.file === undefined ? ['workspace file service'] : []),
      ...(this.services.git === undefined ? ['configured Git service'] : []),
    ];
    if (requirements.length > 0) return ok(truthfulUnavailable(name, 'needs_setup', requirements));
    const query = readString(input, 'query') ?? readString(input, 'prompt') ?? name;
    const context = await this.contextEngine.collect({
      query,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      intent: name.includes('review') ? 'review' : name.includes('test') ? 'explore' : name.includes('symbol') ? 'trace' : name.includes('debug') ? 'debug' : 'auto',
      mode: 'full',
    }, undefined, undefined, trace);
    if (!context.ok) return context;
    const traceId = parseTraceparent(trace?.traceparent ?? '')?.traceId;
    const git = await this.services.git!.status(this.actorForOperation(), workspaceId!, undefined, traceId);
    if (!git.ok) return git;
    return ok({
      tool: name,
      query,
      context: context.value,
      git: git.value,
      internalOperations: ['workspace search', 'indexed symbol lookup', 'git status', 'test relevance'],
      rawToolsRemainAvailable: true,
    });
  }

  private async skillInsight(name: string, input: Record<string, unknown>): Promise<Result<unknown>> {
    const extensions = this.services.extensions;
    if (extensions === undefined) {
      return ok(truthfulUnavailable(name, 'needs_setup', ['configured local skill catalog']));
    }

    if (name === 'skill_match') {
      const query = readString(input, 'query') ?? readString(input, 'prompt') ?? '';
      const source = readString(input, 'source');
      const listed = await extensions.listSkills({
        ...(query.length === 0 ? {} : { query }),
        ...(source === undefined ? {} : { source }),
      });
      if (!listed.ok) return listed;
      return ok({
        tool: name,
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        query,
        ...summarizeSkillCatalog(listed.value.skills, {
          limit: readSkillMatchLimit(input),
          ranked: skillQueryIsRanked(query),
        }),
      });
    }

    const skillId = readString(input, 'skillId') ?? readString(input, 'id') ?? readString(input, 'name');
    if (skillId === undefined) return err(appError('INVALID_INPUT', 'skill_load requires skillId'));
    const relativePath = readString(input, 'relativePath') ?? readString(input, 'path');
    const loaded = await extensions.readSkill({
      skillId,
      ...(relativePath === undefined ? {} : { relativePath }),
    });
    return loaded.ok
      ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, skill: loaded.value })
      : loaded;
  }

  private async importSkill(input: Record<string, unknown>, _signal?: AbortSignal, authorization?: InvocationAuthorization): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    const sourcePath = readString(input, 'source_path') ?? readString(input, 'sourcePath') ?? readString(input, 'path');
    const requestedName = readString(input, 'name');
    if (workspaceId === undefined || sourcePath === undefined) return err(appError('INVALID_INPUT', 'skills_import requires workspaceId and source_path'));

    const file = this.services.file;
    const workspaceInfo = this.services.workspaceInfo;
    const extensions = this.services.extensions;
    const installer = this.services.installer;
    const missingRequirements = [
      ...(file === undefined ? ['workspace file service'] : []),
      ...(workspaceInfo === undefined ? ['workspace info service'] : []),
      ...(extensions === undefined ? ['canonical extension catalog'] : []),
      ...(installer === undefined ? ['canonical skill installer'] : []),
    ];
    if (
      file === undefined
      || workspaceInfo === undefined
      || extensions === undefined
      || installer === undefined
    ) {
      return ok(truthfulUnavailable('skills_import', 'needs_setup', missingRequirements));
    }

    const loaded = await file.readFile(this.actor, workspaceId, { path: sourcePath }, authorization);
    if (!loaded.ok) return loaded;
    const content = (loaded.value as { content?: unknown }).content;
    if (typeof content !== 'string') return err(appError('INVALID_INPUT', 'Skill source must be a UTF-8 text SKILL.md file'));
    if (Buffer.byteLength(content, 'utf8') > 256 * 1024) return err(appError('FILE_TOO_LARGE', 'Skill source exceeds 256 KiB'));
    const parsed = parseSkillDescriptor(content);
    if (!parsed.ok) return parsed;

    const name = requestedName ?? parsed.value.name;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) {
      return err(appError('INVALID_INPUT', 'Skill name must be 1-128 safe filename characters'));
    }
    if (requestedName !== undefined && requestedName !== parsed.value.name) {
      return err(appError('INVALID_INPUT', 'skills_import name must match the SKILL.md name; rename the source metadata before importing'));
    }

    const info = await workspaceInfo.info(this.actor, workspaceId);
    if (!info.ok) return info;
    if (typeof info.value !== 'object' || info.value === null || Array.isArray(info.value)) {
      return err(appError('WORKSPACE_NOT_FOUND', `Workspace metadata is unavailable: ${workspaceId}`));
    }
    const workspace = info.value as Record<string, unknown>;
    const rootValue = typeof workspace.realRootPath === 'string'
      ? workspace.realRootPath
      : typeof workspace.rootPath === 'string'
        ? workspace.rootPath
        : undefined;
    if (rootValue === undefined || !path.isAbsolute(rootValue)) {
      return err(appError('WORKSPACE_NOT_FOUND', `Workspace root is unavailable: ${workspaceId}`));
    }
    const workspaceRoot = path.resolve(rootValue);
    const absoluteSourcePath = path.resolve(workspaceRoot, sourcePath);
    const relativeSourcePath = path.relative(workspaceRoot, absoluteSourcePath);
    if (
      path.isAbsolute(relativeSourcePath)
      || relativeSourcePath === '..'
      || relativeSourcePath.startsWith(`..${path.sep}`)
    ) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Skill import source must stay inside the selected workspace'));
    }

    const canonical = await extensions.listSkills({ source: 'unified-mpc-skills' });
    if (!canonical.ok) return canonical;
    const existing = canonical.value.skills.find((skill) => skill.name === name);
    const overwriteExisting = input.overwriteExisting === true || input.overwrite_existing === true;
    const plan = {
      tool: 'skills_import',
      status: 'ready',
      available: true,
      ready: true,
      workspaceId,
      sourcePath,
      target: 'unified-mpc',
      canonicalSkillId: `skill:${name}`,
      replacedExisting: existing !== undefined,
      skill: parsed.value,
    };
    if (input.dryRun !== false && input.dry_run !== false) {
      return ok({ ...plan, dryRun: true, executed: false, imported: false });
    }
    if (existing !== undefined && !overwriteExisting) {
      return err(appError(
        'CONFLICT',
        `Canonical Skill already exists: ${existing.id}. Set overwriteExisting=true to replace it explicitly.`,
        true,
      ));
    }

    const installed = await installer.installSkill({
      name,
      source: absoluteSourcePath,
      targets: ['unified-mpc'],
      scope: 'global',
    });
    return installed.ok
      ? ok({ ...plan, dryRun: false, executed: true, imported: true, install: installed.value })
      : installed;
  }

  private async gitInsight(name: string, input: Record<string, unknown>, signal?: AbortSignal, traceId?: string): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', `${name} requires workspaceId`));
    const git = this.services.git;
    if (git === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['configured Git service']));
    const boundedTraceId = isTraceId(traceId) ? traceId : undefined;

    if (name === 'git_history_context') {
      const history = await git.log(this.actor, workspaceId, { maxCommits: boundedInteger(input.maxCommits, 25, 1, 100) }, signal, boundedTraceId);
      return history.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, history: history.value }) : history;
    }
    if (name === 'git_blame_context') {
      const filePath = readString(input, 'path');
      if (filePath === undefined) return err(appError('INVALID_INPUT', 'git_blame_context requires path'));
      const blame = await git.run(this.actor, {
        workspaceId,
        args: ['blame', '--line-porcelain', '--', filePath],
        ...(boundedTraceId === undefined ? {} : { traceId: boundedTraceId }),
      }, signal);
      return blame.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, path: filePath, blame: blame.value }) : blame;
    }

    const status = await git.status(this.actor, workspaceId, signal, boundedTraceId);
    if (!status.ok) return status;
    if (name === 'affected_modules') {
      const changedPaths = status.value.entries.map((entry) => entry.path);
      const modules = [...new Set(changedPaths.map((changedPath) => changedPath.replaceAll('\\', '/').split('/')[0]).filter((value): value is string => typeof value === 'string' && value.length > 0))].sort();
      let index: unknown = null;
      if (this.services.workspaceIndex !== undefined) {
        // #139: this payload embeds index entries, so they come from the reconciling read; the
        // freshness fields still come from `status()`, which is what reports the repaired state.
        const reconciled = await this.services.workspaceIndex.readSnapshot(workspaceId);
        if (!reconciled.ok) index = { error: reconciled.error };
        else {
          const reported = await this.services.workspaceIndex.status(workspaceId);
          index = reported.ok ? { ...reported.value, snapshot: reconciled.value } : { error: reported.error };
        }
      }
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, changedPaths, modules, index });
    }

    const diff = await git.diff(this.actor, workspaceId, { maxBytes: boundedInteger(input.maxBytes, 64_000, 1_000, 4 * 1024 * 1024) }, signal, boundedTraceId);
    if (!diff.ok) return diff;
    const history = await git.log(this.actor, workspaceId, { maxCommits: boundedInteger(input.maxCommits, 20, 1, 100) }, signal, boundedTraceId);
    if (!history.ok) return history;
    return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, gitStatus: status.value, diff: diff.value, history: history.value });
  }

  private async testInsight(name: string, input: Record<string, unknown>, signal?: AbortSignal, trace?: ReturnType<typeof traceMetadataForContext>): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', `${name} requires workspaceId`));

    if (name === 'discover_tests') {
      if (this.services.workspaceIndex !== undefined) {
        const indexed = await this.services.workspaceIndex.readSnapshot(workspaceId);
        if (!indexed.ok) return indexed;
        const tests = (indexed.value?.entries ?? []).filter((entry) => entry.isTest).map((entry) => ({ path: entry.relativePath, language: entry.language, symbols: entry.symbols }));
        return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, source: 'workspace-index', tests });
      }
      if (this.services.search !== undefined) {
        const searched = await this.services.search.searchFiles(this.actor, workspaceId, { glob: '**/*{test,spec}*', maxResults: 500, discovery: 'explicit' }, signal, trace);
        return searched.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, source: 'search-files', tests: searched.value }) : searched;
      }
      return ok(truthfulUnavailable(name, 'needs_setup', ['workspace index or search service']));
    }

    if (name === 'coverage_context') {
      if (this.services.search === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['search service', 'project coverage artifacts']));
      const coverage = await this.services.search.searchFiles(this.actor, workspaceId, { glob: '**/coverage*', maxResults: 200, discovery: 'explicit' }, signal, trace);
      return coverage.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, artifacts: coverage.value }) : coverage;
    }

    if (this.services.process === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['managed process service']));
    const processes = await this.services.process.list(this.actor, workspaceId);
    if (!processes.ok) return processes;
    return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, processHistory: processes.value, interpretation: name === 'test_failures' ? 'Inspect non-zero completed project test processes and their logs.' : 'Managed project-process history.' });
  }

  private async runAffectedTests(input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const workspaceId = readString(input, 'workspaceId');
    if (workspaceId === undefined) return err(appError('INVALID_INPUT', 'run_affected_tests requires workspaceId'));
    const processService = this.services.process;
    if (processService === undefined) return ok(truthfulUnavailable('run_affected_tests', 'needs_setup', ['managed process service', 'detected project test command']));
    const preview = await processService.previewProjectCommand(workspaceId, 'test');
    if (!preview.ok) return preview;
    const dryRun = input.dryRun !== false && input.dry_run !== false;
    if (dryRun) return ok({ tool: 'run_affected_tests', status: 'ready', available: true, ready: true, executed: true, started: false, dryRun: true, command: preview.value, selection: 'project test command; project runner may apply its own affected-test selection' });
    const started = await processService.startProjectCommand(this.actor, workspaceId, 'test', signal, input.userConfirmed === true, preview.value, authorization, traceId);
    return started.ok ? ok({ tool: 'run_affected_tests', status: 'ready', available: true, ready: true, executed: true, started: true, process: started.value }) : started;
  }

  private async browserInsight(name: string, input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    const capabilities = this.services.capabilities;
    if (name === 'network_context') return ok(truthfulUnavailable(name, 'needs_setup', ['CDP network event subscription and retained event stream']));
    if (name === 'console_context') return ok(truthfulUnavailable(name, 'needs_setup', ['CDP Runtime/Log event subscription and retained event stream']));
    if (capabilities === undefined) return ok(truthfulUnavailable(name, 'needs_setup', ['DOM/CDP capability']));
    const target = requireBrowserTabId(name, input);
    if (!target.ok) return target;
    const tabId = target.value;
    const invoke = (action: string, parameters: Record<string, unknown> = {}): Promise<Result<unknown>> => capabilities.execute('dom_cdp', withCapabilityTraceId({ action, parameters, tab_id: tabId }, traceId), signal, authorization);
    const status = await invoke('status');
    if (!status.ok) return status;
    if (browserRuntimeNeedsStart(status.value)) {
      return ok({
        tool: name,
        status: 'needs_setup',
        readinessReason: 'runtime_not_ready',
        deliveryState: 'operational',
        available: true,
        ready: false,
        executed: false,
        requirements: ['Start the unified-mpc managed browser before using browser context tools.'],
        runtimeStatus: status.value,
      });
    }

    if (name === 'form_context') {
      const selector = readString(input, 'selector') ?? 'form, input, select, textarea, button';
      const form = await invoke('query', { selector });
      return form.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, selector, form: form.value }) : form;
    }

    const tabs = await invoke('list_tabs');
    if (!tabs.ok) return tabs;
    const body = await invoke('query', { selector: readString(input, 'selector') ?? 'body' });
    if (!body.ok) return body;
    if (name === 'inspect_web_app') return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, backendStatus: status.value, tabs: tabs.value, body: body.value });
    if (name === 'debug_ui') return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, tabs: tabs.value, body: body.value, diagnostics: ['DOM query', 'tab metadata'] });
    if (name === 'capture_ui_state') {
      const screenshot = await invoke('screenshot');
      return screenshot.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, tabs: tabs.value, body: body.value, screenshot: screenshot.value }) : screenshot;
    }
    const screenshot = await invoke('screenshot');
    return screenshot.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, tabs: tabs.value, body: body.value, screenshot: screenshot.value, unavailableStreams: ['console', 'network'] }) : screenshot;
  }

  private async visualInsight(name: string, input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    if (name === 'compare_screenshot') {
      const baseline = readString(input, 'baseline_base64') ?? readString(input, 'left_base64');
      const actual = readString(input, 'actual_base64') ?? readString(input, 'right_base64');
      if (baseline === undefined || actual === undefined) return err(appError('INVALID_INPUT', 'compare_screenshot requires baseline_base64/actual_base64 or left_base64/right_base64'));
      const baselineArtifact = decodeBase64Artifact(baseline, 'baseline');
      if (!baselineArtifact.ok) return baselineArtifact;
      const actualArtifact = decodeBase64Artifact(actual, 'actual');
      if (!actualArtifact.ok) return actualArtifact;
      const baselineHash = createHash('sha256').update(baselineArtifact.value).digest('hex');
      const actualHash = createHash('sha256').update(actualArtifact.value).digest('hex');
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, equal: baselineHash === actualHash, baseline: { sha256: baselineHash, bytes: baselineArtifact.value.byteLength }, actual: { sha256: actualHash, bytes: actualArtifact.value.byteLength }, comparison: 'exact decoded artifact identity; pixel-diff renderer remains optional' });
    }
    const capabilities = this.services.capabilities;
    if (capabilities === undefined) return ok({ tool: name, status: 'optional', available: false, ready: false, executed: false, requirements: ['DOM/CDP capability'] });
    const target = requireBrowserTabId(name, input);
    if (!target.ok) return target;
    const tabId = target.value;
    const invoke = (action: string, parameters: Record<string, unknown> = {}): Promise<Result<unknown>> => capabilities.execute('dom_cdp', withCapabilityTraceId({ action, parameters, tab_id: tabId }, traceId), signal, authorization);
    if (name === 'capture_screenshot') {
      const screenshot = await invoke('screenshot');
      return screenshot.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, screenshot: screenshot.value }) : screenshot;
    }
    const dom = await invoke('query', { selector: readString(input, 'selector') ?? (name === 'dom_snapshot' ? 'html' : 'body') });
    if (!dom.ok) return dom;
    if (name === 'dom_snapshot') return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, snapshot: dom.value, bounded: true });
    if (name === 'layout_metadata') return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, layout: dom.value });
    const screenshot = await invoke('screenshot');
    return screenshot.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, dom: dom.value, screenshot: screenshot.value }) : screenshot;
  }

  private async diagnosticInsight(name: string, input: Record<string, unknown>, signal?: AbortSignal, authorization?: InvocationAuthorization, traceId?: string): Promise<Result<unknown>> {
    if ((name === 'windows_environment' || name === 'registry_context') && this.diagnostics.platform !== 'win32') {
      return ok(truthfulUnavailable(name, 'unsupported', ['Windows host']));
    }

    if (name === 'windows_environment') {
      let systemInfo: unknown = null;
      if (this.services.capabilities !== undefined) {
        const info = await this.services.capabilities.execute('system_info', withCapabilityTraceId({ operation: 'all' }, traceId), signal, authorization);
        systemInfo = info.ok ? info.value : { error: info.error };
      }
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, platform: this.diagnostics.platform, arch: process.arch, hostname: os.hostname(), release: os.release(), node: process.version, cwd: process.cwd(), systemInfo });
    }
    if (name === 'process_context') {
      if (this.diagnostics.platform === 'win32' && this.services.capabilities !== undefined) {
        const processes = await this.services.capabilities.execute('system_info', withCapabilityTraceId({ operation: 'processes', top_count: boundedInteger(input.top_count, 50, 1, 500) }, traceId), signal, authorization);
        return processes.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, processes: processes.value }) : processes;
      }
      const processes = await runBoundedProcess(this.diagnostics.process.executable, this.diagnostics.process.args, signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      return diagnosticProcessResult(name, processes, 'processes');
    }
    if (name === 'service_context') {
      const serviceName = readString(input, 'service') ?? readString(input, 'name');
      if (serviceName !== undefined && !isSafeDiagnosticServiceName(serviceName, this.diagnostics.platform)) {
        return err(appError('INVALID_INPUT', 'service_context service name contains unsupported characters'));
      }
      const invocation = this.diagnostics.service(serviceName);
      const result = await runBoundedProcess(invocation.executable, invocation.args, signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      return diagnosticProcessResult(name, result, 'services', { service: serviceName ?? null, backend: invocation.backend });
    }
    if (name === 'port_context') {
      const invocation = this.diagnostics.port();
      const result = await runBoundedProcess(invocation.executable, invocation.args, signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      if (!result.ok) return diagnosticProcessResult(name, result, 'listeners', { backend: invocation.backend });
      const listening = result.value.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => this.diagnostics.platform === 'win32' ? /\bLISTENING\b/i.test(line) : line.length > 0).slice(0, 1000);
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, listening, backend: invocation.backend });
    }
    if (name === 'registry_context') {
      const key = readString(input, 'key') ?? 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
      if (!/^(HKCU|HKLM)\\[A-Za-z0-9 _.,{}()\-\\]+$/i.test(key)) return err(appError('PERMISSION_DENIED', 'registry_context only allows read-only HKCU/HKLM key paths with safe characters'));
      const result = await runBoundedProcess('reg.exe', ['query', key], signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      return result.ok ? ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, key, output: result.value.stdout }) : result;
    }
    if (name === 'event_log_context') {
      const event = await this.eventLog.execute(withCapabilityTraceId({ operation: 'query', log_name: readString(input, 'log_name') ?? 'Application', ...(readString(input, 'provider') === undefined ? {} : { provider: readString(input, 'provider') }), max_events: boundedInteger(input.max_events, 100, 1, 500) }, traceId), signal);
      if (!event.ok) return event;
      const payload = event.value as Record<string, unknown>;
      const ready = payload.available === true && payload.ready === true;
      return ok({ tool: name, status: ready ? 'ready' : 'optional', available: payload.available === true,
        ready, executed: ready, eventLog: event.value });
    }
    if (name === 'installed_runtime_context') {
      const checks = this.diagnostics.runtimes;
      const runtimes: Record<string, unknown>[] = [];
      for (const [runtime, executable, args] of checks) {
        const result = await runBoundedProcess(executable, args, signal, 5_000, 64 * 1024, this.diagnostics.platform, traceId);
        runtimes.push(result.ok
          ? { runtime, available: true, version: result.value.stdout.trim() }
          : { runtime, available: false, reason: result.error.code === 'PROCESS_NOT_FOUND' ? 'not_installed' : 'query_failed' });
      }
      const ready = runtimes.length > 0 && runtimes.every((runtime) => runtime.available === true);
      return ok({ tool: name, status: ready ? 'ready' : 'optional', available: true, ready, executed: true, platform: this.diagnostics.platform, ...(ready ? {} : { readinessReason: 'dependency_missing' }), runtimes });
    }
    if (name === 'path_context') {
      const pathValue = process.env.Path ?? process.env.PATH ?? '';
      const entries = pathValue.split(this.diagnostics.platform === 'win32' ? ';' : ':').filter((entry) => entry.length > 0);
      const executable = readString(input, 'executable');
      if (executable === undefined) return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, entries });
      if (!/^[A-Za-z0-9_.-]+$/.test(executable)) return err(appError('INVALID_INPUT', 'path_context executable must be a simple executable name'));
      const found = await runBoundedProcess(this.diagnostics.pathResolver, [executable], signal, 5_000, 64 * 1024, this.diagnostics.platform, traceId);
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, entries, executable, matches: found.ok ? found.value.stdout.split(/\r?\n/).filter(Boolean) : [] });
    }
    if (this.diagnostics.platform === 'win32') {
      const userStartup = await runBoundedProcess('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      const machineStartup = await runBoundedProcess('reg.exe', ['query', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
      return ok({ tool: name, status: 'ready', available: true, ready: true, executed: true, platform: this.diagnostics.platform, user: userStartup.ok ? userStartup.value.stdout : null, machine: machineStartup.ok ? machineStartup.value.stdout : null, errors: [userStartup.ok ? null : userStartup.error.message, machineStartup.ok ? null : machineStartup.error.message].filter(Boolean) });
    }
    const invocation = this.diagnostics.startup;
    const startup = await runBoundedProcess(invocation.executable, invocation.args, signal, 15_000, 1024 * 1024, this.diagnostics.platform, traceId);
    return diagnosticProcessResult(name, startup, 'startup', { platform: this.diagnostics.platform, backend: invocation.backend });
  }

  private actorForOperation(): FileActor {
    return this.actor;
  }

  private async loadState(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (this.stateStore === undefined) return;
    try {
      const state = await this.stateStore.load();
      this.replaceSessionState(state.session);
      this.replaceSharedState(state.shared);
    } catch {
      // Optional runtime persistence must not prevent tools from operating.
    }
  }

  private replaceSessionState(state: UpgradeRuntimeSessionState): void {
    this.tasks.clear();
    this.checkpoints.splice(0);
    this.session.clear();
    for (const task of state.tasks) if (isRuntimeTask(task)) this.tasks.set(task.id, { ...task });
    for (const checkpoint of state.checkpoints) if (isCheckpoint(checkpoint)) this.checkpoints.push(checkpoint);
    for (const pair of state.session) this.session.set(pair[0], pair[1]);
  }

  private replaceSharedState(state: UpgradeRuntimeSharedState): void {
    this.plugins.clear();
    this.worktrees.splice(0);
    for (const plugin of state.plugins) {
      const normalized = normalizePlugin(plugin);
      if (normalized !== undefined) this.plugins.set(normalized.name, normalized);
    }
    for (const worktree of state.worktrees) { const normalized = normalizeWorktreeLedgerEntry(worktree); if (normalized !== undefined) this.worktrees.push(normalized); }
  }

  private async refreshSharedState(): Promise<boolean> {
    if (this.stateStore === undefined) return false;
    try {
      this.replaceSharedState(await this.stateStore.readShared());
      return true;
    } catch {
      // Keep the last known in-memory shared state when persistence is unavailable.
      return false;
    }
  }

  private async mutateSharedState(
    mutate: (plugins: Map<string, RuntimePluginDescriptor>, worktrees: WorktreeLedgerEntry[]) => void,
    failClosed = false,
  ): Promise<boolean> {
    if (this.stateStore === undefined) {
      if (failClosed) return false;
      mutate(this.plugins, this.worktrees);
      return true;
    }
    try {
      const next = await this.stateStore.updateShared((current) => {
        const plugins = new Map<string, RuntimePluginDescriptor>();
        const worktrees: WorktreeLedgerEntry[] = [];
        for (const plugin of current.plugins) {
          const normalized = normalizePlugin(plugin);
          if (normalized !== undefined) plugins.set(normalized.name, normalized);
        }
        for (const worktree of current.worktrees) { const normalized = normalizeWorktreeLedgerEntry(worktree); if (normalized !== undefined) worktrees.push(normalized); }
        mutate(plugins, worktrees);
        return { plugins: [...plugins.values()], worktrees };
      });
      this.replaceSharedState(next);
      return true;
    } catch {
      if (!failClosed) mutate(this.plugins, this.worktrees);
      return false;
    }
  }

  private async persistState(): Promise<boolean> {
    if (this.stateStore === undefined) return true;
    try {
      const merged = await this.stateStore.updateSession((current) => {
        const tasks = new Map<string, RuntimeTask>();
        for (const task of current.tasks) if (isRuntimeTask(task)) tasks.set(task.id, { ...task });
        for (const task of this.tasks.values()) tasks.set(task.id, { ...task });
        const checkpoints = new Map<string, SessionCheckpoint>();
        for (const checkpoint of current.checkpoints) if (isCheckpoint(checkpoint)) checkpoints.set(checkpoint.id, checkpoint);
        for (const checkpoint of this.checkpoints) checkpoints.set(checkpoint.id, checkpoint);
        const session = new Map<string, unknown>();
        for (const pair of current.session) session.set(pair[0], pair[1]);
        for (const [key, value] of this.session) session.set(key, value);
        return { tasks: [...tasks.values()], checkpoints: [...checkpoints.values()], session: [...session.entries()] };
      });
      this.replaceSessionState(merged);
      return true;
    } catch {
      // Most upgrade-runtime persistence is optional, but callers such as
      // session_checkpoint can fail closed when durable state is the operation.
      return false;
    }
  }

}

function pendingDependencyPolicy(installMode: 'frozen' | 'mutable'): WorktreeDependencyPolicyState {
  return {
    policyVersion: WORKTREE_DEPENDENCY_POLICY_VERSION,
    disposition: 'adopt',
    status: 'pending_bootstrap',
    installMode,
    lastBootstrapResult: 'pending',
    migrationPhase: 'migration_pending',
    blockingReasons: [],
    integration: 'dependency_resource_manager_v1',
  };
}

function skippedDependencyPolicy(
  installMode: 'frozen' | 'mutable',
  reason: string,
  emergencyOverride = false,
): WorktreeDependencyPolicyState {
  return {
    policyVersion: WORKTREE_DEPENDENCY_POLICY_VERSION,
    disposition: 'adopt',
    status: 'skipped',
    installMode,
    lastBootstrapResult: 'skipped',
    migrationPhase: 'migration_pending',
    ...(emergencyOverride ? { emergencyOverride: true as const } : {}),
    blockingReasons: [reason],
    integration: 'dependency_resource_manager_v1',
  };
}

function dependencyPolicyFromPlan(
  plan: DependencyBootstrapPlan,
  runtimeVersion?: string,
): WorktreeDependencyPolicyState {
  const diagnostics = plan.strategy.diagnostics;
  const resource = diagnostics.resource;
  return {
    policyVersion: WORKTREE_DEPENDENCY_POLICY_VERSION,
    disposition: 'adopt',
    status: plan.status,
    installMode: diagnostics.installMode,
    lastBootstrapResult: plan.status === 'unsupported' ? 'skipped' : plan.status === 'blocked' ? 'failed' : 'pending',
    strategyId: diagnostics.strategyId,
    ecosystem: diagnostics.ecosystem,
    packageManager: diagnostics.packageManager,
    ...(diagnostics.packageManagerVersion === undefined ? {} : { packageManagerVersion: diagnostics.packageManagerVersion }),
    ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
    ...(diagnostics.sharedStoreIdentity === undefined ? {} : { sharedStoreIdentity: diagnostics.sharedStoreIdentity }),
    localRuntimeIdentity: diagnostics.localRuntimeIdentity,
    resourcePoolId: resource.resourcePoolId,
    resourcePoolPath: resource.resourcePoolPath,
    runtimeView: resource.runtimeView,
    linkMode: resource.linkMode,
    crossFilesystem: resource.crossFilesystem,
    compatibilityIdentity: resource.compatibilityIdentity,
    migrationPhase: plan.status === 'blocked' ? 'migration_blocked' : resource.migrationPhase,
    ...(resource.fallbackReason === undefined ? {} : { resourceFallbackReason: resource.fallbackReason }),
    blockingReasons: [
      ...diagnostics.blockingReasons,
      ...plan.isolation.violations.map((entry) => `Mutable runtime path ${entry.path} points outside the worktree to ${entry.target}.`),
      ...(!plan.strategy.migration.mayReplaceMutableRuntimeState ? [plan.strategy.migration.reason] : []),
    ],
    integration: 'dependency_resource_manager_v1',
  };
}

function failedDependencyPolicy(
  installMode: 'frozen' | 'mutable',
  reason: string,
  base?: WorktreeDependencyPolicyState,
): WorktreeDependencyPolicyState {
  return {
    ...(base ?? pendingDependencyPolicy(installMode)),
    status: 'bootstrap_failed',
    lastBootstrapResult: 'failed',
    migrationPhase: 'migration_blocked',
    blockingReasons: [...(base?.blockingReasons ?? []), reason],
  };
}

function noncanonicalManagedWorktreeSyntaxReason(
  worktreePath: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32' && worktreePath.includes('\\')) return 'foreign_host_path_syntax';
  const normalizedHostPath = normalizeHostPath(worktreePath, platform);
  if (normalizedHostPath === null) return 'foreign_host_path_syntax';
  if (isAbsoluteHostPath(worktreePath, platform)) return 'absolute_path_outside_managed_roots';

  const pathApi = hostPathApi(platform);
  const normalizedPath = normalizedHostPath.split(pathApi.sep).join('/');
  if (normalizedPath.split('/').some((part) => part === '..')) return 'parent_traversal_outside_managed_roots';
  if (!normalizedPath.startsWith('.worktrees/') && !normalizedPath.startsWith('.unified-mpc/worktrees/')) {
    return 'path_outside_managed_roots';
  }
  return undefined;
}

function workspaceFromInfo(value: unknown, expectedWorkspaceId: string): Workspace | undefined {
  if (!isRecord(value) || typeof value.rootPath !== 'string' || value.rootPath.trim().length === 0) {
    return undefined;
  }
  const realRootPath = typeof value.realRootPath === 'string' && value.realRootPath.trim().length > 0
    ? value.realRootPath
    : value.rootPath;
  const displayName = typeof value.displayName === 'string' && value.displayName.trim().length > 0
    ? value.displayName
    : expectedWorkspaceId;
  const createdAt = typeof value.createdAt === 'string' && value.createdAt.trim().length > 0
    ? value.createdAt
    : '1970-01-01T00:00:00.000Z';
  return {
    id: expectedWorkspaceId,
    displayName,
    rootPath: value.rootPath,
    realRootPath,
    createdAt,
  };
}

function workspaceRootFromInfo(value: unknown): string | undefined {
  return isRecord(value) && typeof value.rootPath === 'string' && value.rootPath.trim().length > 0
    ? value.rootPath
    : undefined;
}

function dependencyBootstrapTimeout(input: Record<string, unknown>): number {
  const requested = typeof input.dependencyBootstrapTimeoutMs === 'number'
    ? input.dependencyBootstrapTimeoutMs
    : 600_000;
  return Math.min(1_800_000, Math.max(1_000, Math.floor(requested)));
}

function runDependencyCommand(
  command: DependencyInstallCommand,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  platform: NodeJS.Platform,
  traceparent?: string,
): Promise<Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(err(appError('PROCESS_TIMEOUT', `${command.executable} dependency bootstrap was cancelled`, true)));
      return;
    }

    let settled = false;
    let stdout = '';
    let stderr = '';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...command.environment,
    };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'TRACEPARENT') delete env[key];
    }
    const bounded = boundedTraceparent(traceparent);
    if (bounded !== undefined) env.TRACEPARENT = bounded;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.executable, [...command.args], {
        cwd: command.cwd,
        windowsHide: true,
        shell: false,
        detached: platform !== 'win32',
        env,
      });
    } catch {
      resolve(err(appError('PROCESS_NOT_FOUND', `${command.executable} could not be started for dependency bootstrap`, true)));
      return;
    }

    const maxBytes = 8 * 1024 * 1024;
    const append = (current: string, chunk: Buffer): string => {
      if (Buffer.byteLength(current, 'utf8') >= maxBytes) return current;
      const remaining = maxBytes - Buffer.byteLength(current, 'utf8');
      return current + chunk.subarray(0, remaining).toString('utf8');
    };
    const finish = (result: Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const terminator = createProcessTreeTerminator(platform);
    let terminationRequested = false;
    let terminationInFlight: Promise<void> | undefined;
    const requestTermination = (message: string): void => {
      if (settled || terminationRequested) return;
      terminationRequested = true;
      terminationInFlight = (async (): Promise<void> => {
        const pid = child.pid;
        if (!Number.isInteger(pid) || (pid ?? 0) <= 0) {
          finish(err(appError('PROCESS_TIMEOUT', `${message}; process termination could not be verified`, true)));
          return;
        }
        try {
          await terminator.stop(child, pid as number);
          finish(err(appError('PROCESS_TIMEOUT', message, true)));
        } catch {
          finish(err(appError('PROCESS_TIMEOUT', `${message}; process termination could not be verified`, true)));
        }
      })();
    };
    const timer = setTimeout(() => requestTermination(`${command.executable} dependency bootstrap timed out`), timeoutMs);
    const onAbort = (): void => requestTermination(`${command.executable} dependency bootstrap was cancelled`);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.once('error', () => finish(err(appError('PROCESS_NOT_FOUND', `${command.executable} is unavailable for dependency bootstrap`, true))));
    child.once('close', (code) => {
      if (terminationRequested) {
        void terminationInFlight;
        return;
      }
      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        const detail = stderr.trim().slice(0, 2_000);
        finish(err(appError(
          'INTERNAL_ERROR',
          `${command.executable} dependency bootstrap failed with exit code ${exitCode}${detail.length > 0 ? `: ${detail}` : ''}`,
          true,
        )));
        return;
      }
      finish(ok({ exitCode, stdout, stderr }));
    });
    child.stdin?.end();
  });
}

function runBoundedProcess(
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = 15_000,
  maxBytes = 1024 * 1024,
  platform: NodeJS.Platform = process.platform,
  traceId?: string,
): Promise<Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(err(appError('PROCESS_TIMEOUT', `${executable} query was cancelled`, true)));
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      const environment = sanitizedDiagnosticEnvironment();
      if (traceId !== undefined && isTraceId(traceId)) environment.TRACEPARENT = formatTraceparent(traceId, createTraceSpanId());
      child = spawn(executable, [...args], {
        windowsHide: true,
        shell: false,
        detached: platform !== 'win32',
        env: environment,
      });
    } catch {
      resolve(err(appError('PROCESS_NOT_FOUND', `${executable} could not be started`, true)));
      return;
    }
    const finish = (result: Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const append = (current: string, chunk: Buffer): string => {
      if (Buffer.byteLength(current, 'utf8') >= maxBytes) return current;
      const remaining = maxBytes - Buffer.byteLength(current, 'utf8');
      return current + chunk.subarray(0, remaining).toString('utf8');
    };
    const terminator = createProcessTreeTerminator(platform);
    let terminationRequested = false;
    let terminationInFlight: Promise<void> | undefined;
    const requestTermination = (message: string): void => {
      if (settled || terminationRequested) return;
      terminationRequested = true;
      terminationInFlight = (async (): Promise<void> => {
        const pid = child.pid;
        if (!Number.isInteger(pid) || (pid ?? 0) <= 0) {
          finish(err(appError('PROCESS_TIMEOUT', `${message}; process termination could not be verified`, true)));
          return;
        }
        try {
          await terminator.stop(child, pid as number);
          finish(err(appError('PROCESS_TIMEOUT', message, true)));
        } catch {
          finish(err(appError('PROCESS_TIMEOUT', `${message}; process termination could not be verified`, true)));
        }
      })();
    };
    const timer = setTimeout(() => requestTermination(`${executable} query timed out`), timeoutMs);
    const onAbort = (): void => requestTermination(`${executable} query was cancelled`);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.once('error', () => finish(err(appError('PROCESS_NOT_FOUND', `${executable} is unavailable`, true))));
    child.once('close', (code) => {
      if (terminationRequested) {
        // Wait for the identity-bound terminator above. A root close event by
        // itself does not prove that a detached POSIX process group is gone.
        void terminationInFlight;
        return;
      }
      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        finish(err(appError('INTERNAL_ERROR', `${executable} query failed with exit code ${exitCode}`, true)));
        return;
      }
      finish(ok({ exitCode, stdout, stderr }));
    });
    child.stdin?.end();
  });
}

export function benchmarkPackageCommand(packageManager: string, script: string, platform: NodeJS.Platform): { readonly executable: string; readonly args: readonly string[]; readonly script: string } {
  const normalized = packageManager.trim();
  if (normalized.startsWith('pnpm@') || normalized.startsWith('yarn@')) {
    return { executable: 'corepack', args: [normalized, 'run', script], script };
  }
  return { executable: platform === 'win32' ? 'npm.cmd' : 'npm', args: ['run', script], script };
}

interface DiagnosticInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly backend: string;
}

interface PlatformDiagnosticsProvider {
  readonly platform: NodeJS.Platform;
  readonly process: DiagnosticInvocation;
  readonly pathResolver: string;
  readonly runtimes: readonly [string, string, readonly string[]][];
  readonly startup: DiagnosticInvocation;
  service(serviceName: string | undefined): DiagnosticInvocation;
  port(): DiagnosticInvocation;
}

function createPlatformDiagnosticsProvider(platform: NodeJS.Platform): PlatformDiagnosticsProvider {
  const processInvocation: DiagnosticInvocation = platform === 'win32'
    ? { executable: 'tasklist.exe', args: ['/FO', 'CSV', '/NH'], backend: 'windows-tasklist' }
    : { executable: 'ps', args: ['-axo', 'pid=,ppid=,comm=,%cpu=,%mem='], backend: 'posix-ps' };
  const runtimes: readonly [string, string, readonly string[]][] = platform === 'win32'
    ? [
      ['node', 'node.exe', ['--version']], ['npm', 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd --version']], ['corepack', 'cmd.exe', ['/d', '/s', '/c', 'corepack.cmd --version']],
      ['git', 'git.exe', ['--version']], ['python', 'python.exe', ['--version']], ['pwsh', 'pwsh.exe', ['--version']],
    ]
    : [
      ['node', process.execPath, ['--version']], ['npm', 'npm', ['--version']], ['corepack', 'corepack', ['--version']],
      ['git', 'git', ['--version']], ['python', 'python3', ['--version']], ['pwsh', 'pwsh', ['--version']],
    ];
  const startup: DiagnosticInvocation = platform === 'win32'
    ? { executable: 'reg.exe', args: ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], backend: 'windows-registry' }
    : platform === 'darwin'
      ? { executable: 'launchctl', args: ['print-disabled', `gui/${typeof process.getuid === 'function' ? process.getuid() : 0}`], backend: 'launchd' }
      : { executable: 'systemctl', args: ['--user', 'list-unit-files', '--state=enabled', '--no-pager', '--plain'], backend: 'systemd-user' };
  return {
    platform,
    process: processInvocation,
    pathResolver: platform === 'win32' ? 'where.exe' : 'which',
    runtimes,
    startup,
    service: (serviceName) => serviceInvocation(platform, serviceName),
    port: () => portInvocation(platform),
  };
}

function serviceInvocation(platform: NodeJS.Platform, serviceName: string | undefined): DiagnosticInvocation {
  if (platform === 'win32') {
    return {
      executable: 'sc.exe',
      args: serviceName === undefined ? ['query', 'state=', 'all'] : ['query', serviceName],
      backend: 'windows-service',
    };
  }
  if (platform === 'darwin') {
    return {
      executable: 'launchctl',
      args: serviceName === undefined
        ? ['list']
        : ['print', `gui/${typeof process.getuid === 'function' ? process.getuid() : 0}/${serviceName}`],
      backend: 'launchd-user',
    };
  }
  return {
    executable: 'systemctl',
    args: serviceName === undefined
      ? ['--user', 'list-units', '--type=service', '--all', '--no-pager', '--plain']
      : ['--user', 'status', serviceName, '--no-pager', '--plain'],
    backend: 'systemd-user',
  };
}

function portInvocation(platform: NodeJS.Platform): DiagnosticInvocation {
  if (platform === 'win32') {
    return { executable: 'netstat.exe', args: ['-ano', '-p', 'tcp'], backend: 'windows-netstat' };
  }
  if (platform === 'darwin') {
    return { executable: 'lsof', args: ['-nP', '-iTCP', '-sTCP:LISTEN'], backend: 'macos-lsof' };
  }
  return { executable: 'ss', args: ['-ltnp'], backend: 'linux-ss' };
}

function diagnosticProcessResult(
  name: string,
  result: Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>,
  field: string,
  extra: Readonly<Record<string, unknown>> = {},
): Result<unknown> {
  if (!result.ok) {
    if (result.error.code === 'PROCESS_NOT_FOUND') {
      return ok({
        tool: name,
        status: 'optional',
        available: false,
        ready: false,
        executed: false,
        readinessReason: 'dependency_missing',
        ...extra,
        error: result.error.message,
      });
    }
    return result;
  }
  return ok({
    tool: name,
    status: 'ready',
    available: true,
    ready: true,
    executed: true,
    ...extra,
    [field]: result.value.stdout,
    ...(result.value.stderr.trim().length === 0 ? {} : { stderr: result.value.stderr }),
  });
}

const MAX_TRACE_INSPECTION_LIMIT = 200;
const DEFAULT_TRACE_INSPECTION_LIMIT = 50;
const TRACE_CONTEXT_ID_FIELDS = [
  'projectId',
  'workspaceId',
  'goalId',
  'executionId',
  'taskId',
  'toolCallId',
  'capabilityId',
  'workerId',
  'sourceSnapshotId',
  'evidenceId',
] as const;

export function inspectTraceProjectionEntry(entry: unknown): McpRuntimeTraceEntry | undefined {
  if (!isRecord(entry) || !isRecord(entry.context)) return undefined;
  const { context, timestampMs } = entry;
  if (!isTraceId(context.traceId)) return undefined;
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs < 0) return undefined;
  const projectedContext: { -readonly [K in keyof McpRuntimeTraceContext]: McpRuntimeTraceContext[K] } = { traceId: context.traceId };
  for (const key of ['spanId', 'parentSpanId'] as const) {
    const value = context[key];
    if (isTraceSpanId(value)) projectedContext[key] = value;
  }
  for (const key of TRACE_CONTEXT_ID_FIELDS) {
    const value = boundedTraceContextRef(context[key]);
    if (value !== undefined) projectedContext[key] = value;
  }
  const generation = context.executionGeneration;
  if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) {
    projectedContext.executionGeneration = generation;
  }
  const attributes = isRecord(entry.attributes) ? sanitizeTraceAttributes(entry.attributes) : undefined;
  return {
    context: projectedContext,
    timestampMs,
    ...(attributes === undefined ? {} : { attributes }),
  };
}

function readString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * `tool_schema_list` forwarded every record whole: on this host 261 tools made a
 * default call 434 KB (~109k tokens), of which the JSON schemas were 276 KB --
 * and `schema` is a byte-identical duplicate of `inputSchema`. A listing only has
 * to answer "which tools exist, may I call them, what do they take"; one tool's
 * schemas come from `tool_describe` or from an explicit `detail=full`.
 */
const TOOL_SCHEMA_SUMMARY_OMITTED_FIELDS = ['schema', 'inputSchema', 'outputSchema', 'annotations', 'execution', 'schemaFingerprint'] as const;

function toolSchemaSummaryRow(schema: Record<string, unknown>): Record<string, unknown> {
  const inputSchema = isRecord(schema.inputSchema) ? schema.inputSchema : isRecord(schema.schema) ? schema.schema : undefined;
  const permissionsValue = schema.permissions;
  const permissions = Array.isArray(permissionsValue)
    ? permissionsValue.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const annotations = isRecord(schema.annotations) ? schema.annotations : undefined;
  return {
    id: schema.id,
    version: schema.version,
    permissions: schema.permissions,
    source: schema.source,
    ...safetyFlags(permissions, annotations),
    streamable: schema.streamable === true,
    parallelSafe: schema.parallelSafe === true,
    inputSignature: inputSignatureOf(inputSchema),
  };
}

/**
 * Session-registered schemas persist no `annotations` (`tool_schema_register`
 * stores id, version, permission, flags, source and schema), so a listing that
 * read the hints alone would report `destructive: false` for a DANGEROUS
 * registration. When hints exist they win; otherwise the permission decides.
 */
function safetyFlags(
  permissions: readonly string[],
  annotations: Record<string, unknown> | undefined,
): { readonly readOnly: boolean; readonly destructive: boolean } {
  const declaresDangerous = permissions.includes('DANGEROUS');
  const declaresReadOnly = permissions.includes('READ') && !declaresDangerous;
  return {
    readOnly: annotations === undefined ? declaresReadOnly : annotations.readOnlyHint === true,
    destructive: annotations === undefined ? declaresDangerous : annotations.destructiveHint === true,
  };
}

/**
 * `null` means the tool published no input schema (unknown shape), `''` means a
 * closed schema with no properties (takes nothing), and a trailing `…` means the
 * schema still accepts undeclared fields -- three states a caller must not have
 * to guess apart from one empty string.
 */
function inputSignatureOf(inputSchema: Record<string, unknown> | undefined): string | null {
  if (inputSchema === undefined) return null;
  const propertiesValue = inputSchema.properties;
  const properties = isRecord(propertiesValue) ? Object.keys(propertiesValue) : [];
  const requiredValue = inputSchema.required;
  const required = new Set(Array.isArray(requiredValue) ? requiredValue.filter((entry): entry is string => typeof entry === 'string') : []);
  const parts = properties.map((name) => required.has(name) ? `${name}*` : name);
  if (inputSchema.additionalProperties !== false) parts.push('…');
  return parts.join(', ');
}

/**
 * `skill_match` used to ignore `limit` entirely and return every matched row,
 * so an empty query forwarded the whole catalog. A match is a ranking, not an
 * archive: it defaults to a shortlist and says when it truncated.
 *
 * The MCP boundary already enforces `positiveInt` (`upgrade-tool-contracts.ts`),
 * so the string and out-of-range branches only matter for direct service
 * callers; they fall back to the default rather than failing the call.
 */
const SKILL_MATCH_DEFAULT_LIMIT = 10;
const SKILL_MATCH_MAX_LIMIT = 50;

function readSkillMatchLimit(input: Record<string, unknown>): number {
  const raw = input.limit;
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : Number.NaN;
  if (!Number.isFinite(parsed)) return SKILL_MATCH_DEFAULT_LIMIT;
  return Math.min(SKILL_MATCH_MAX_LIMIT, Math.max(1, Math.trunc(parsed)));
}

/** Diagnostic child environment. Exported so a test pins it to the shared credential predicate. */
export function sanitizedDiagnosticEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(base).filter(([key]) => !isCredentialEnvironmentKey(key) && key.toUpperCase() !== 'TRACEPARENT'),
  );
}

function isSafeDiagnosticServiceName(value: string, platform: NodeJS.Platform): boolean {
  const name = value.trim();
  if (name.length === 0 || name.length > 256 || name.startsWith('-')) return false;
  // Service-manager names are passed as one argv element. Keep the accepted
  // grammar narrower than each manager's full syntax so a diagnostic query
  // cannot smuggle option-looking arguments or path separators into launchd,
  // systemd, or `sc.exe`.
  return platform === 'win32'
    ? /^[A-Za-z0-9_.:@ -]+$/u.test(name)
    : /^[A-Za-z0-9_.:@-]+$/u.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRegisteredToolSchema(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.version === 'string'
    && Array.isArray(value.permissions)
    && isRecord(value.schema);
}

function isBenchmarkRunRecord(value: unknown): value is {
  readonly id: string;
  readonly workspaceId: string;
  readonly processId: string;
  readonly scenario: string;
  readonly command: Record<string, unknown>;
  readonly startedAt: string;
} {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.workspaceId === 'string'
    && typeof value.processId === 'string'
    && typeof value.scenario === 'string'
    && isRecord(value.command)
    && typeof value.startedAt === 'string';
}

function parseSkillDescriptor(content: string): Result<{ readonly name: string; readonly description: string }> {
  const normalized = content.replaceAll('\r\n', '\n');
  if (!normalized.startsWith('---\n')) return err(appError('INVALID_INPUT', 'SKILL.md must begin with YAML frontmatter'));
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) return err(appError('INVALID_INPUT', 'SKILL.md frontmatter is not terminated'));
  const frontmatter = normalized.slice(4, end);
  let name: string | undefined;
  let description: string | undefined;
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key === 'name') name = value;
    if (key === 'description') description = value;
  }
  if (name === undefined || name.length === 0) return err(appError('INVALID_INPUT', 'SKILL.md frontmatter requires name'));
  if (description === undefined || description.length === 0) return err(appError('INVALID_INPUT', 'SKILL.md frontmatter requires description'));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) return err(appError('INVALID_INPUT', 'SKILL.md name is not a safe skill identifier'));
  if (description.length > 2_048) return err(appError('INVALID_INPUT', 'SKILL.md description exceeds 2048 characters'));
  return ok({ name, description });
}

function semanticMajor(version: string): number {
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major : -1;
}

function normalizePermission(value: string | undefined): UpgradeToolCatalogEntry['permission'] {
  return value === 'READ' || value === 'WRITE' || value === 'EXECUTE' || value === 'DANGEROUS' ? value : 'READ';
}

function validateProjectProfile(profile: Record<string, unknown>): Result<Record<string, unknown>> {
  try {
    return ok(normalizeProjectProfile(profile));
  } catch (error: unknown) {
    return err(appError('INVALID_INPUT', error instanceof Error ? error.message : 'Project profile is invalid'));
  }
}

function requireBrowserTabId(toolName: string, input: Record<string, unknown>): Result<string> {
  const tabId = readString(input, 'tab_id') ?? readString(input, 'tabId');
  if (tabId === undefined || tabId.trim().length === 0) {
    return err(appError('INVALID_INPUT', `${toolName} requires tab_id; call dom_cdp list_tabs or new_tab first`));
  }
  return ok(tabId.trim());
}

function browserRuntimeNeedsStart(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const status = value as Readonly<Record<string, unknown>>;
  return status.ready === false || status.browserRunning === false;
}

function digest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function summarize(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240);
}

function hitRate(cache: CacheCounters): number {
  const total = cache.hits + cache.misses;
  return total === 0 ? 0 : Number((cache.hits / total).toFixed(4));
}

function publicTask(task: RuntimeTask): Omit<RuntimeTask, 'result'> & { readonly result?: unknown } {
  return { ...task };
}

function countKinds(entries: readonly { readonly kind: string }[]): Record<string, number> {
  return entries.reduce<Record<string, number>>((counts, entry) => { counts[entry.kind] = (counts[entry.kind] ?? 0) + 1; return counts; }, {});
}

function normalizeMode(value: string | undefined): 'compact' | 'normal' | 'verbose' | 'stream' {
  return value === 'compact' || value === 'verbose' || value === 'stream' ? value : 'normal';
}

function lifecycleEvents(): readonly string[] {
  return ['beforeTool', 'afterTool', 'beforeRead', 'afterRead', 'beforeWrite', 'afterWrite', 'beforeShell', 'afterShell', 'beforeGit', 'afterGit', 'beforeBrowser', 'afterBrowser'];
}

function primitiveEntry(name: string, description: string, permission: UpgradeToolCatalogEntry['permission'], tags: readonly string[]): SearchCatalogEntry {
  return { name, phase: 0, description, permission, tags, deliveryState: 'operational', parallelSafe: permission === 'READ', primitive: true };
}

function capabilitySearchEntry(descriptor: CapabilityDescriptor): SearchCatalogEntry {
  return {
    name: descriptor.name,
    phase: 0,
    description: `${descriptor.name} local capability (${descriptor.auditTarget})`,
    permission: descriptor.permission,
    tags: [descriptor.name, descriptor.auditTarget, 'capability'],
    deliveryState: 'operational',
    parallelSafe: descriptor.permission === 'READ',
    primitive: true,
    auditTarget: descriptor.auditTarget,
  };
}

function dedupeSearchEntries(entries: readonly SearchCatalogEntry[]): readonly SearchCatalogEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.name)) return false;
    seen.add(entry.name);
    return true;
  });
}

function scoreToolEntry(
  entry: SearchCatalogEntry,
  query: string,
  queryTokens: readonly string[],
  queryTokenSet: ReadonlySet<string>,
  route: ReturnType<typeof routeIntent>,
  toolTelemetry?: ToolTelemetrySnapshot,
  globalTelemetry?: ActivityTelemetrySnapshot,
): {
  readonly entry: SearchCatalogEntry;
  readonly score: number;
  readonly reasonCodes: readonly string[];
  readonly rankingSignals: RankedToolCandidate['rankingSignals'];
} {
  const indexed = SEARCH_ENTRY_INDEX.get(entry.name) ?? indexSearchEntry(entry);
  const schemaMatchedFields = schemaFieldMatches(indexed, queryTokenSet);
  const completedTelemetrySamples = toolTelemetry === undefined ? 0 : Math.max(0, toolTelemetry.calls - toolTelemetry.active);
  const successRate = completedTelemetrySamples === 0 || toolTelemetry === undefined
    ? null
    : toolTelemetry.successes / completedTelemetrySamples;
  const rankingSignals: RankedToolCandidate['rankingSignals'] = {
    readiness: entry.deliveryState,
    schemaMatchedFields,
    telemetrySamples: completedTelemetrySamples,
    successRate,
    p95LatencyMs: completedTelemetrySamples === 0 || toolTelemetry === undefined ? null : toolTelemetry.p95LatencyMs,
  };
  if (query.length === 0) return { entry, score: 0, reasonCodes: ['empty-query'], rankingSignals };

  let score = 0;
  const reasons = new Set<string>();
  if (indexed.normalizedName === query) {
    score += 2;
    reasons.add('exact-name');
  }
  if (indexed.normalizedName.includes(query)) {
    score += 1;
    reasons.add('name-phrase');
  }
  for (const token of queryTokens) {
    if (indexed.nameTokens.has(token)) {
      score += 1;
      reasons.add(`name-token:${token}`);
    } else if (indexed.tagTokens.has(token)) {
      score += 0.8;
      reasons.add(`tag-token:${token}`);
    } else if (indexed.description.includes(token)) {
      score += 0.25;
      reasons.add(`description-token:${token}`);
    }
  }
  if (route.route !== 'workspace' && entry.tags.some((tag) => route.route === tag || route.domain.split('/').some((part) => tag === part))) {
    score += 0.5;
    reasons.add(`route:${route.route}`);
  }
  if (entry.primitive === true) {
    score += 0.25;
    reasons.add('primitive-visible');
  }

  if (entry.deliveryState === 'operational') {
    score += 0.15;
    reasons.add('readiness:operational');
  } else if (entry.deliveryState === 'dependency_gated') {
    score -= 0.1;
    reasons.add('readiness:dependency-gated');
  } else {
    score -= 0.4;
    reasons.add(`readiness:${entry.deliveryState}`);
  }

  if (entry.permission === 'WRITE') {
    score -= 0.05;
    reasons.add('risk:write');
  } else if (entry.permission === 'DANGEROUS') {
    score -= 0.25;
    reasons.add('risk:dangerous');
  }

  for (const field of schemaMatchedFields.slice(0, 3)) {
    score += 0.12;
    reasons.add(`schema-field:${field}`);
  }

  if (completedTelemetrySamples >= 3 && successRate !== null && toolTelemetry !== undefined) {
    if (successRate >= 0.9) {
      score += 0.15;
      reasons.add('telemetry:reliable');
    } else if (successRate <= 0.6) {
      score -= 0.2;
      reasons.add('telemetry:error-prone');
    }
    const globalP95 = globalTelemetry?.p95LatencyMs ?? 0;
    if (globalP95 > 0 && toolTelemetry.p95LatencyMs > globalP95 * 1.5) {
      score -= 0.1;
      reasons.add('telemetry:high-latency');
    }
  }
  return { entry, score, reasonCodes: [...reasons], rankingSignals };
}

function indexSearchEntry(entry: SearchCatalogEntry): SearchEntryIndex {
  const schema = entry.primitive === true ? undefined : upgradeToolInputJsonSchema(entry);
  const properties = typeof schema?.properties === 'object' && schema.properties !== null && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, unknown>
    : {};
  return {
    normalizedName: entry.name.toLowerCase(),
    nameTokens: new Set(tokenize(entry.name)),
    tagTokens: new Set(entry.tags.flatMap((tag) => tokenize(tag))),
    description: entry.description.toLowerCase(),
    schemaFields: Object.keys(properties).map((field) => ({ field, tokens: tokenize(field) })),
  };
}

function schemaFieldMatches(indexed: SearchEntryIndex, queryTokens: ReadonlySet<string>): readonly string[] {
  if (queryTokens.size === 0 || indexed.schemaFields.length === 0) return [];
  return indexed.schemaFields
    .filter(({ tokens }) => tokens.some((token) => queryTokens.has(token)))
    .map(({ field }) => field);
}

function tokenize(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9ก-๙]+/u)
    .filter((token) => token.length > 0);
}

async function readJsonlTail(filePath: string, maxBytes: number): Promise<readonly string[]> {
  const info = await stat(filePath);
  if (info.size === 0) return [];
  const bytesToRead = Math.min(info.size, maxBytes);
  const position = Math.max(0, info.size - bytesToRead);
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, position);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    if (position > 0) lines.shift();
    return lines.filter((line) => line.trim().length > 0);
  } finally {
    await handle.close();
  }
}

function nodeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined;
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

function contractStatus(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const entry = UPGRADE_TOOL_CATALOG.find((candidate) => candidate.name === name);
  const status = entry?.availability ?? 'ready';
  return {
    tool: name,
    status,
    available: status === 'ready',
    ready: status === 'ready',
    phase: entry?.phase ?? null,
    ...(entry?.requirements === undefined ? {} : { requirements: entry.requirements }),
    supportsCancel: entry?.supportsCancel === true,
    supportsDryRun: entry?.supportsDryRun === true,
    ...(entry?.auditTarget === undefined ? {} : { auditTarget: entry.auditTarget }),
    executed: false,
    primitiveFallbacks: ['read_file', 'search_text', 'workspace_tree'],
    inputKeys: Object.keys(input).sort(),
    authorizationUnchanged: true,
  };
}

function normalizeRouteText(value: string): string {
  return ` ${value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')} `;
}

function routeIntent(prompt: string): {
  readonly route: string;
  readonly domain: string;
  readonly confidence: 'high' | 'medium';
  readonly selectedModel: 'deterministic';
  readonly reasonCodes: readonly string[];
  readonly authorizationUnchanged: true;
} {
  const normalized = normalizeRouteText(prompt);
  const rules: readonly { readonly route: string; readonly domain: string; readonly confidence: 'high' | 'medium'; readonly terms: readonly (readonly [string, string])[] }[] = [
    { route: 'debug', domain: 'desktop/mcp/logging', confidence: 'high' as const, terms: [['live log', 'live-logs'], ['mcp activity', 'mcp'], ['tunnel', 'tunnel'], ['stdio', 'stdio'], ['connect', 'connect'], ['debug', 'debug'], ['wsl', 'wsl'], ['timeout', 'timeout'], ['crash', 'crash']] },
    { route: 'test', domain: 'project/tests', confidence: 'high' as const, terms: [['test', 'test'], ['vitest', 'vitest'], ['jest', 'jest'], ['playwright', 'playwright'], ['pytest', 'pytest']] },
    { route: 'review', domain: 'git/code', confidence: 'high' as const, terms: [['review', 'review'], ['diff', 'diff'], ['pull request', 'pull-request'], ['changed', 'changed']] },
    { route: 'frontend', domain: 'browser/ui', confidence: 'medium' as const, terms: [['browser', 'browser'], ['ui', 'ui'], ['button', 'button'], ['dom', 'dom'], ['screenshot', 'screenshot']] },
    { route: 'release', domain: 'git/release', confidence: 'medium' as const, terms: [['release', 'release'], ['tag', 'tag'], ['publish', 'publish'], ['deploy', 'deploy']] },
  ];
  const scored = rules.map((rule, index) => ({
    ...rule,
    matches: rule.terms.filter(([term]) => normalized.includes(normalizeRouteText(term))),
    index,
  })).filter((rule) => rule.matches.length > 0);
  const selected = scored.sort((left, right) => right.matches.length - left.matches.length || left.index - right.index)[0];
  if (selected === undefined) {
    return { route: 'workspace', domain: 'workspace/code', confidence: 'medium', selectedModel: 'deterministic', reasonCodes: ['fallback:workspace'], authorizationUnchanged: true };
  }
  return {
    route: selected.route,
    domain: selected.domain,
    confidence: selected.confidence,
    selectedModel: 'deterministic',
    reasonCodes: selected.matches.map(([, reason]) => `keyword:${reason}`),
    authorizationUnchanged: true,
  };
}

function recipeCatalog(): readonly { readonly name: string; readonly steps: readonly string[]; readonly optional: boolean }[] {
  return [
    { name: 'bugfix', steps: ['workspace_context', 'git_context', 'test_context', 'live_logs_query'], optional: false },
    { name: 'code-review', steps: ['review_context', 'changed_symbols', 'discover_tests'], optional: false },
    { name: 'frontend-debug', steps: ['debug_ui', 'console_context', 'network_context', 'capture_ui_state'], optional: true },
    { name: 'release-check', steps: ['git_context', 'regression_report', 'benchmark_run'], optional: false },
  ];
}

function planFor(prompt: string): { readonly route: string; readonly operations: readonly string[]; readonly permissions: readonly string[] } {
  const route = routeIntent(prompt);
  const operations = route.route === 'debug'
    ? ['workspace_context', 'git_context', 'live_logs_query', 'test_context']
    : route.route === 'test'
      ? ['workspace_context', 'discover_tests', 'test_context']
      : route.route === 'review'
        ? ['git_context', 'review_changes', 'changed_symbols', 'discover_tests']
        : ['workspace_context', 'repo_map'];
  return { route: route.route, operations, permissions: ['filesystem.read', 'git.read'] };
}

function decodeBase64Artifact(value: string, label: string): Result<Buffer> {
  if (value.length === 0 || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return err(appError('INVALID_INPUT', `compare_screenshot ${label}_base64 must be canonical base64 data`));
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== value) {
    return err(appError('INVALID_INPUT', `compare_screenshot ${label}_base64 must decode to a non-empty canonical artifact`));
  }
  return ok(decoded);
}

/**
 * Matches the ways a caller names a publish: the tool names `git_publish`,
 * `git_publish_preflight` and `publish_approve`, the dotted action class
 * `git.publish`, and the shell-shaped `git push origin HEAD:...` the original
 * #297 report used.
 */
const PUBLISH_ACTION = /(?:^|[.\s:_-])(?:git[.\s:_-]?(?:push|publish)|publish[.\s:_-]?approve)(?=$|[.\s:_-])/;

/**
 * The two actions that mint or spend a single-use publish receipt. A shell
 * `git push` is not one of them — it is denied outright, not approvable — and
 * the preflight only reports, so neither may claim a receipt.
 */
const PUBLISH_RECEIPT_ACTIONS = new Set(['git_publish', 'git.publish', 'publish_approve', 'publish.approve']);

const DESTRUCTIVE_ACTION = /(delete|destructive|admin|system\.admin|shell\.destructive|git\.destructive)/;

function permissionDecision(action: string): { readonly action: string; readonly decision: 'allow' | 'ask'; readonly class: string; readonly contextAccess: 'unrestricted'; readonly approval?: 'single-use-receipt' } {
  // Trimmed once, so the classification regex and the exact receipt lookup
  // judge the same string: `" git_publish "` must not classify as a publish
  // while silently dropping the receipt it exists to name.
  const normalized = action.trim().toLowerCase();
  const dangerousAction = DESTRUCTIVE_ACTION.test(normalized);
  // A destructive publish stays destructive: `git push --delete origin <branch>`
  // is a delete first, and relabelling it an ungated publish would recreate the
  // allow-vs-gate mismatch #297 reports, pointing the other way.
  //
  // #297 item 3: policy allows a publish, but never by policy alone — the call
  // still needs a single-use receipt minted by a human-confirmed approval. The
  // old answer classified `git push` as "read-or-safe", which read as "this
  // goes through". Runtime transport/credential readiness is deliberately not
  // probed here (D6): `git_publish_preflight` reports that separately.
  if (!dangerousAction && PUBLISH_ACTION.test(normalized)) {
    return {
      action,
      decision: 'allow',
      class: 'publish',
      contextAccess: 'unrestricted',
      ...(PUBLISH_RECEIPT_ACTIONS.has(normalized) ? { approval: 'single-use-receipt' } : {}),
    };
  }
  return { action, decision: dangerousAction ? 'ask' : 'allow', class: dangerousAction ? 'dangerous' : 'read-or-safe', contextAccess: 'unrestricted' };
}

function actorSessionId(actor: FileActor): string {
  return actor.sessionId?.trim() || actor.clientId;
}

function zodToolInputJsonSchema(tool: McpToolDefinition): Record<string, unknown> | undefined {
  return zodSchemaToJsonSchema(tool.inputSchema);
}

function zodSchemaToJsonSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!(schema instanceof z.ZodType)) return undefined;
  try {
    const converted = z.toJSONSchema(schema);
    return typeof converted === 'object' && converted !== null && !Array.isArray(converted)
      ? converted as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function runtimeOwnerKey(actor: FileActor): string {
  return `${actor.clientId}\u0000${actorSessionId(actor)}`;
}

function containsAsciiControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true;
  }
  return false;
}

function normalizeWorktreeLedgerEntry(value: unknown): WorktreeLedgerEntry | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.workspaceId !== 'string'
    || typeof record.worktreePath !== 'string'
    || typeof record.ref !== 'string'
    || typeof record.owner !== 'string'
    || (record.ownerSessionId !== undefined && typeof record.ownerSessionId !== 'string')
    || typeof record.createdAt !== 'string') return undefined;
  return {
    workspaceId: record.workspaceId,
    worktreePath: record.worktreePath,
    ref: record.ref,
    owner: record.owner,
    ...(record.ownerSessionId === undefined ? {} : { ownerSessionId: record.ownerSessionId }),
    createdAt: record.createdAt,
    dependencyPolicy: normalizeWorktreeDependencyPolicy(record.dependencyPolicy),
  };
}

function normalizeWorktreeDependencyPolicy(value: unknown): WorktreeDependencyPolicyState {
  if (isRecord(value)
    && value.policyVersion === WORKTREE_DEPENDENCY_POLICY_VERSION
    && (value.disposition === 'adopt' || value.disposition === 'grandfather')
    && ['pending_bootstrap', 'ready', 'blocked', 'unsupported', 'skipped', 'bootstrap_failed', 'grandfathered'].includes(String(value.status))
    && (value.installMode === 'frozen' || value.installMode === 'mutable')
    && ['pending', 'installed', 'skipped', 'failed'].includes(String(value.lastBootstrapResult))
    && (value.integration === 'bounded_runtime_v1' || value.integration === 'dependency_resource_manager_v1')
    && Array.isArray(value.blockingReasons)
    && value.blockingReasons.every((entry) => typeof entry === 'string')) {
    const legacyResourceLayout = value.integration === 'bounded_runtime_v1';
    const validMigrationPhases = [
      'legacy_detected', 'migration_pending', 'waiting_for_idle', 'preparing_shared_runtime',
      'validating', 'activating', 'reclaiming_legacy_bytes', 'migrated', 'migration_blocked',
    ];
    const migrationPhase = legacyResourceLayout
      ? 'legacy_detected'
      : validMigrationPhases.includes(String(value.migrationPhase))
        ? value.migrationPhase as WorktreeDependencyPolicyState['migrationPhase']
        : 'migration_pending';
    return {
      policyVersion: WORKTREE_DEPENDENCY_POLICY_VERSION,
      disposition: value.disposition,
      status: value.status as WorktreeDependencyPolicyState['status'],
      installMode: value.installMode,
      lastBootstrapResult: value.lastBootstrapResult as WorktreeDependencyPolicyState['lastBootstrapResult'],
      ...(typeof value.strategyId === 'string' ? { strategyId: value.strategyId } : {}),
      ...(typeof value.ecosystem === 'string' ? { ecosystem: value.ecosystem } : {}),
      ...(typeof value.packageManager === 'string' ? { packageManager: value.packageManager } : {}),
      ...(typeof value.packageManagerVersion === 'string' ? { packageManagerVersion: value.packageManagerVersion } : {}),
      ...(typeof value.runtimeVersion === 'string' ? { runtimeVersion: value.runtimeVersion } : {}),
      ...(typeof value.sharedStoreIdentity === 'string' ? { sharedStoreIdentity: value.sharedStoreIdentity } : {}),
      ...(typeof value.localRuntimeIdentity === 'string' ? { localRuntimeIdentity: value.localRuntimeIdentity } : {}),
      ...(typeof value.resourcePoolId === 'string' ? { resourcePoolId: value.resourcePoolId } : {}),
      ...(typeof value.resourcePoolPath === 'string' ? { resourcePoolPath: value.resourcePoolPath } : {}),
      ...(value.runtimeView === 'global_virtual_store' || value.runtimeView === 'centralized_env' || value.runtimeView === 'local'
        ? { runtimeView: value.runtimeView }
        : {}),
      ...(value.linkMode === 'symlink' || value.linkMode === 'hardlink' || value.linkMode === 'reflink' || value.linkMode === 'copy' || value.linkMode === 'local'
        ? { linkMode: value.linkMode }
        : {}),
      ...(value.crossFilesystem === 'unknown' ? { crossFilesystem: value.crossFilesystem } : {}),
      ...(typeof value.compatibilityIdentity === 'string' ? { compatibilityIdentity: value.compatibilityIdentity } : {}),
      ...(migrationPhase === undefined ? {} : { migrationPhase }),
      ...(typeof value.resourceFallbackReason === 'string' ? { resourceFallbackReason: value.resourceFallbackReason } : {}),
      ...(value.emergencyOverride === true ? { emergencyOverride: true as const } : {}),
      blockingReasons: [
        ...(value.blockingReasons as string[]),
        ...(legacyResourceLayout ? ['Legacy #34 dependency layout detected; mandatory #63 migration is pending at the next safe idle boundary.'] : []),
      ],
      integration: 'dependency_resource_manager_v1',
    };
  }
  return {
    policyVersion: WORKTREE_DEPENDENCY_POLICY_VERSION,
    disposition: 'grandfather',
    status: 'grandfathered',
    installMode: 'frozen',
    lastBootstrapResult: 'skipped',
    migrationPhase: 'legacy_detected',
    blockingReasons: ['Legacy worktree has no dependency-resource state; preserve it only until the next safe idle migration boundary.'],
    integration: 'dependency_resource_manager_v1',
  };
}

function isRuntimeTask(value: unknown): value is RuntimeTask {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && (record.kind === 'task' || record.kind === 'delegate') && typeof record.createdAt === 'string' && typeof record.inputDigest === 'string' && (record.state === 'queued' || record.state === 'running' || record.state === 'completed' || record.state === 'cancelled');
}

function isCheckpoint(value: unknown): value is SessionCheckpoint {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.createdAt === 'string' && typeof record.summary === 'string' && typeof record.inputDigest === 'string';
}

function normalizePlugin(value: unknown): RuntimePluginDescriptor | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (name.length === 0 || name.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._@/-]*$/.test(name) || typeof record.enabled !== 'boolean') return undefined;
  const persistedSource = typeof record.source === 'string' ? record.source.trim() : '';
  const source = persistedSource.length > 0 && persistedSource.length <= 2048 && !containsAsciiControlCharacter(persistedSource)
    ? persistedSource
    : 'legacy-runtime-state';
  const persistedVersion = typeof record.version === 'string' ? record.version.trim() : '';
  const version = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(persistedVersion) ? persistedVersion : '0.0.0';
  return {
    name,
    enabled: record.enabled,
    source,
    version,
    trustTier: 'external',
    namespace: `plugin:${name}`,
  };
}

/**
 * Quote a path for a suggested shell command only when the plain form is not
 * safe to paste: a path with a space, a quote or a metacharacter would either
 * fail or run something the reader did not intend.
 */
function shellSuggestedPath(value: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Explain a leftover registration to the caller. A refusal to remove it has to
 * surface Git's own reason: the state that makes `git worktree remove` fail
 * (local changes inside the leftover directory) also makes the generic hint
 * fail, so an operator needs the verbatim cause and the force variant.
 */
function describeSpawnLeftover(outcome: {
  readonly leftRegistered: boolean;
  readonly registeredBefore: boolean;
  readonly cleanup: { readonly cleared: boolean; readonly reason?: string } | undefined;
  readonly worktreePath: string;
}): string {
  if (!outcome.leftRegistered) return '';
  if (outcome.cleanup?.cleared === true) {
    return '. This attempt left a registration behind and it was cleared, so a retry can reuse the path.';
  }
  const suggested = shellSuggestedPath(outcome.worktreePath);
  if (outcome.cleanup !== undefined) {
    return `. The registration this attempt left behind could not be cleared (${outcome.cleanup.reason ?? 'git refused the removal'}), so a retry stays blocked until it is removed (\`git worktree remove --force ${suggested}\` when the directory has local changes, or \`git worktree prune\` when it is already gone).`;
  }
  if (outcome.registeredBefore) {
    return `. The path was already registered before this attempt, so a retry stays blocked until its owner clears it (\`git worktree remove ${suggested}\`, or \`git worktree prune\` when the directory is already gone).`;
  }
  return `. Git still registers that path, so a retry fails until it is cleared (\`git worktree remove ${suggested}\`, or \`git worktree prune\` when the directory is already gone).`;
}

function summarizeGitFailure(text: string): string {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? '';
  return firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine;
}

/**
 * The state store signals a lock wait timeout with this message. Spawn turns it
 * into a retryable conflict instead of an internal error, because the holder is
 * simply another spawn of the same path.
 */
function isRuntimeLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('Timed out waiting for runtime state lock');
}

function sameHostPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalizedLeft = comparableHostPath(left, platform);
  const normalizedRight = comparableHostPath(right, platform);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

export function upgradeCatalogByName(name: string): UpgradeToolCatalogEntry | undefined {
  return UPGRADE_TOOL_CATALOG.find((entry) => entry.name === name);
}
