import { McpServer, type CallToolResult, type RegisteredTool } from '@modelcontextprotocol/server';
import type { DiagnosticLogger, FileActor } from '@unified-mpc/application';
import { isTraceId, parseTraceparent, type TraceProjection } from '@unified-mpc/domain';
import type { PermissionProfile } from '@unified-mpc/permissions';
import { APP_NAME, APP_VERSION, DEFAULT_PONYTAIL_MODE, parsePonytailMode, type DestructiveAutoApprovalPolicy, type PonytailMode, type ToolAvailabilitySnapshot } from '@unified-mpc/shared';
import { readTraceContext, type ActivitySink, type ActivityTracker } from './activity-tracker.js';
import type { DeferredHandleRecorder, DeferredSettlementRecorder } from './deferred-handle-descriptor.js';
import { withProgressHeartbeat, type ProgressNotifyContext } from './progress-heartbeat.js';
import { IncrementalVerifier } from './incremental-verifier.js';
import { RunBudgetGuard, type RunBudgetContext } from './run-budget.js';
import { registerTasksProtocol } from './tasks-protocol.js';
import { MODERN_TASKS_EXTENSION_ID } from './modern-tasks-protocol.js';
import { registerModernTasksProtocol } from './modern-tasks-wire.js';
import { ToolRegistry, type ActiveProjectScope, type ApprovalExecutionPort, type ApprovalRequestCreationPort, type AuthorizationMode, type McpApplicationServices, type WorkspaceScope, type WorkspaceScopeUnavailable } from './tool-registry.js';
import type { SetOfMarksObservationStore } from './set-of-marks-service.js';
import { BUNDLED_PONYTAIL_SKILL_ID, PonytailActivationLedger } from './ponytail-runtime.js';
import { HarnessActivationLedger } from './harness-runtime.js';
import { actorForRequestScope, type McpRequestScope } from './request-scope.js';
import { sharedProcessResourceAdmissionController, type ResourceAdmissionController } from '@unified-mpc/workspace';

export const MCP_OUTCOME_DRIVEN_INSTRUCTIONS = [
  'Continue using unified-mpc tools until the requested outcome is complete.',
  'Do not stop, hand off, or ask the user to say "continue" merely because elapsed time has passed.',
  'Stop only when the outcome is complete, a user decision or new authority is required, or an external blocker prevents safe progress.',
  'Before the first mutation of any multi-step change that includes verification, build, package, push, release preparation, or is likely to outlive the current turn, call run_goal with scheduledContinuation=auto and follow the bundled unified-mpc-scheduled-continuation skill; if such work is already in progress without an active durable goal, enroll it before the next mutation.',
  'At the start of every user task, call task_bootstrap. It resolves policy_snapshot and loads ask-matt in one server-side read; then follow that skill and prefer canonical native capabilities, using optional policy-listed child MCP servers only when relevant and available without waiting for the user to name them. Native memory is selective: recall when prior context matters and remember only durable decisions, constraints, preferences, or explicit user-requested memory; never persist ordinary turns automatically.',
  'Use canonical first-party rag_* and workspace_memory_record tools for native workspace-scoped memory and code retrieval. Do not route native Thai-RAG through generic mcp_call, substitute optional child MCPs for native tools, or create automatic per-turn memory writes.',
  'For coding work in a registered workspace, call workspace_bootstrap before the first code mutation; it loads the workspace harness and verifies required native capabilities, failing closed when they are unavailable. Optional child MCP connections do not replace canonical native tools. Before mutating each development-artifact path, call prepare_code_change for that path so required native pre-edit diagnostics run before the write. For high-risk refactors, migrations, security-sensitive changes, or unclear blast radius, set runGodkillerSafetyCheck=true on prepare_code_change to add the curated optional Godkiller edit_safe analysis.',
  'For Git code changes, never push commits directly to the repository default branch, including main or master. Work on a feature or issue branch, push that branch, open or update a pull request, inspect the final PR diff and CI, perform a code review, resolve review findings, and only then merge. A request to commit + push means push the working branch and continue through the PR/review workflow; it never authorizes skipping the pull request or review gate. Route Git integration through the guarded Git tool; direct Git and common shell/interpreter Git-push forms through process_start or shell are denied, while arbitrary generic executables remain an agent-routing concern rather than an OS-level guarantee. Follow this workflow even when GitHub branch protection or rulesets are absent.',
  'Use durable background tasks for naturally long-running commands, then keep checking them and continue the work while the current run remains active.',
].join(' ');

export function buildMcpInstructions(ponytailMode: PonytailMode = DEFAULT_PONYTAIL_MODE): string {
  if (ponytailMode === 'off') return MCP_OUTCOME_DRIVEN_INSTRUCTIONS;
  return `${MCP_OUTCOME_DRIVEN_INSTRUCTIONS} For coding tasks, the global unified-mpc Ponytail policy is ${ponytailMode.toUpperCase()}. Load the exact bundled skill ${BUNDLED_PONYTAIL_SKILL_ID} before the first code mutation and follow it at the selected intensity. Workspace or durable-goal overrides are resolved at execution time and may change the effective mode. Do not substitute workspace/user copies. If the user explicitly asks to stop Ponytail or return to normal mode, call ponytail_session with suppressed=true for the active workspace/goal; use suppressed=false to resume without changing persisted settings. Ponytail is subordinate to unified-mpc security, approvals, durable goals, recovery, compatibility, observability, required tests, release verification, project rules, and explicit user instructions.`;
}

export interface McpServerOptions {
  readonly services: McpApplicationServices;
  readonly actor: FileActor;
  readonly requestScope?: McpRequestScope;
  /** Immutable build-specific MCP implementation identity; defaults to the semantic app version. */
  readonly implementationVersion?: string;
  readonly diagnostic?: DiagnosticLogger;
  readonly activity?: ActivitySink;
  readonly activityTracker?: ActivityTracker;
  /** Opt-in bounded trace projection for RAG/context/code-evidence contribution correlation (#136). */
  readonly traceProjection?: TraceProjection;
  /** Records the handle a deferred call returned, for the next freshness probe. */
  readonly deferredHandleRecorder?: DeferredHandleRecorder;
  /** Closes the journal row of a call its own response proved finished. */
  readonly deferredSettlementRecorder?: DeferredSettlementRecorder;
  readonly profileProvider?: () => PermissionProfile;
  readonly authorizationModeProvider?: () => AuthorizationMode;
  readonly allowAiDeleteProvider?: () => boolean;
  readonly destructivePolicyProvider?: () => DestructiveAutoApprovalPolicy;
  readonly activeWorkspaceScopeProvider?: () => WorkspaceScope | null | Promise<WorkspaceScope | null>;
  /** Host-owned active project set. The first scope is the primary/default workspace. */
  readonly activeWorkspaceScopesProvider?: () => readonly WorkspaceScope[] | Promise<readonly WorkspaceScope[]>;
  /**
   * #19 create-side approval port. Opt-in to the separate-uid broker: present,
   * a governed mutation creates a pending approval and returns
   * `PERMISSION_REQUIRED` instead of executing. Absent, a governed mutation
   * fails closed naming the broker configuration; there is no native-prompt
   * or chat-confirmation fallback. Hosts pass the broker-backed port only when
   * an approval broker socket is configured. The execution port is forwarded
   * only when explicitly provided under the same absolute-socket gate.
   */
  readonly approvalRequestCreationPort?: ApprovalRequestCreationPort;
  /**
   * #19 consume-side approval port. Opt-in: a stdio/HTTP runtime installs the
   * broker-backed port only when `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` names an
   * absolute path; absent fails closed naming the broker configuration.
   */
  readonly approvalExecutionPort?: ApprovalExecutionPort;
  /** Why no usable active scope exists, when the host can tell the causes apart (#428). */
  readonly activeWorkspaceScopeUnavailableProvider?: () => WorkspaceScopeUnavailable | null | Promise<WorkspaceScopeUnavailable | null>;
  /** @deprecated Request-selected workspace lookup is not an authorization boundary. */
  readonly workspaceScopeResolver?: (workspaceId: string) => WorkspaceScope | null | Promise<WorkspaceScope | null>;
  /** @deprecated Compatibility alias for activeWorkspaceScopeProvider. */
  readonly activeProjectProvider?: () => ActiveProjectScope | null;
  /** Exposes quota-consuming Codex delegation tools. Disabled unless explicitly enabled. */
  readonly codexToolsEnabled?: boolean;
  /** Current persisted global Ponytail mode. Workspace/goal overrides are resolved by ToolRegistry at execution time. */
  readonly ponytailModeProvider?: () => PonytailMode;
  /** Shared activation/review state for transport factories that recreate MCP servers per request. */
  readonly ponytailActivationLedger?: PonytailActivationLedger;
  /** Shared workspace-harness bootstrap/pre-edit state for transport factories that recreate MCP servers per request. */
  readonly harnessActivationLedger?: HarnessActivationLedger;
  /** Current persisted per-tool availability snapshot. */
  readonly toolAvailabilitySnapshotProvider?: () => ToolAvailabilitySnapshot;
  /** Subscribes to persisted per-tool availability changes for live SDK handle toggling. */
  readonly toolAvailabilitySubscribe?: (listener: (snapshot: ToolAvailabilitySnapshot) => void) => () => void;
  /** Shared across per-request server factories so repeated diff fingerprints can hit cache. */
  readonly incrementalVerifier?: IncrementalVerifier;
  /** Shared by transport-scoped server factories so visual observations survive the next MCP request. */
  readonly setOfMarksStore?: SetOfMarksObservationStore;
  /** Global UTF-8 text-result ceiling before data crosses the MCP client boundary. */
  readonly maxToolResultBytes?: number;
  /** Tighter UTF-8 result ceiling for proxied child MCP calls. */
  readonly maxMcpCallResultBytes?: number;
  /** Process-owned admission controller shared across MCP server/transport instances. */
  readonly resourceAdmissionController?: ResourceAdmissionController;
  /** Weighted admission cost for one heavy context/workspace read. */
  readonly contextScanAdmissionCost?: number;
  /** Weighted admission cost for one proxied child MCP call. */
  readonly mcpCallAdmissionCost?: number;
  /** Weighted admission cost held while one LSP server process is alive. */
  readonly lspProcessAdmissionCost?: number;
  /** Weighted admission cost held while one foreground native RAG indexing call is active. */
  readonly ragIndexAdmissionCost?: number;
  /** Compatibility result guard; it must not apply elapsed-time behavior. */
  readonly runBudgetGuard?: RunBudgetGuard;
  /**
   * Opt in only for MCP 2025-11-25 legacy clients. The core `tasks`
   * capability was removed from the modern protocol in favor of the
   * io.modelcontextprotocol/tasks extension, so modern clients must never
   * see this legacy surface advertised.
   */
  readonly legacyTasksProtocol?: boolean;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const actor = actorForRequestScope(options.actor, options.requestScope);
  const registry = new ToolRegistry(options.services, actor, {
    ...(options.diagnostic === undefined ? {} : { diagnostic: options.diagnostic }),
    ...(options.activity === undefined ? {} : { activity: options.activity }),
    ...(options.activityTracker === undefined ? {} : { activityTracker: options.activityTracker }),
    ...(options.traceProjection === undefined ? {} : { traceProjection: options.traceProjection }),
    ...(options.deferredHandleRecorder === undefined ? {} : { deferredHandleRecorder: options.deferredHandleRecorder }),
    ...(options.deferredSettlementRecorder === undefined ? {} : { deferredSettlementRecorder: options.deferredSettlementRecorder }),
    ...(options.requestScope === undefined ? {} : { sessionId: options.requestScope.sessionId }),
    ...(options.profileProvider === undefined ? {} : { profileProvider: options.profileProvider }),
    ...(options.authorizationModeProvider === undefined ? {} : { authorizationModeProvider: options.authorizationModeProvider }),
    ...(options.allowAiDeleteProvider === undefined ? {} : { allowAiDeleteProvider: options.allowAiDeleteProvider }),
    ...(options.destructivePolicyProvider === undefined ? {} : { destructivePolicyProvider: options.destructivePolicyProvider }),
    ...(options.activeWorkspaceScopeProvider === undefined ? {} : { activeWorkspaceScopeProvider: options.activeWorkspaceScopeProvider }),
    ...(options.activeWorkspaceScopesProvider === undefined ? {} : { activeWorkspaceScopesProvider: options.activeWorkspaceScopesProvider }),
    ...(options.approvalRequestCreationPort === undefined ? {} : { approvalRequestCreationPort: options.approvalRequestCreationPort }),
    ...(options.approvalExecutionPort === undefined ? {} : { approvalExecutionPort: options.approvalExecutionPort }),
    ...(options.activeWorkspaceScopeUnavailableProvider === undefined ? {} : { activeWorkspaceScopeUnavailableProvider: options.activeWorkspaceScopeUnavailableProvider }),
    ...(options.workspaceScopeResolver === undefined ? {} : { workspaceScopeResolver: options.workspaceScopeResolver }),
    ...(options.activeProjectProvider === undefined ? {} : { activeProjectProvider: options.activeProjectProvider }),
    ...(options.codexToolsEnabled === undefined ? {} : { codexToolsEnabled: options.codexToolsEnabled }),
    ...(options.ponytailModeProvider === undefined ? {} : { ponytailModeProvider: options.ponytailModeProvider }),
    ...(options.ponytailActivationLedger === undefined ? {} : { ponytailActivationLedger: options.ponytailActivationLedger }),
    ...(options.harnessActivationLedger === undefined ? {} : { harnessActivationLedger: options.harnessActivationLedger }),
    ...(options.toolAvailabilitySnapshotProvider === undefined ? {} : { toolAvailabilitySnapshotProvider: options.toolAvailabilitySnapshotProvider }),
    ...(options.incrementalVerifier === undefined ? {} : { incrementalVerifier: options.incrementalVerifier }),
    ...(options.setOfMarksStore === undefined ? {} : { setOfMarksStore: options.setOfMarksStore }),
    ...(options.maxToolResultBytes === undefined ? {} : { maxToolResultBytes: options.maxToolResultBytes }),
    ...(options.maxMcpCallResultBytes === undefined ? {} : { maxMcpCallResultBytes: options.maxMcpCallResultBytes }),
    resourceAdmissionController: options.resourceAdmissionController ?? sharedProcessResourceAdmissionController(),
    ...(options.contextScanAdmissionCost === undefined ? {} : { contextScanAdmissionCost: options.contextScanAdmissionCost }),
    ...(options.mcpCallAdmissionCost === undefined ? {} : { mcpCallAdmissionCost: options.mcpCallAdmissionCost }),
    ...(options.lspProcessAdmissionCost === undefined ? {} : { lspProcessAdmissionCost: options.lspProcessAdmissionCost }),
    ...(options.ragIndexAdmissionCost === undefined ? {} : { ragIndexAdmissionCost: options.ragIndexAdmissionCost }),
  });
  const runBudgetGuard = options.runBudgetGuard ?? new RunBudgetGuard();
  let configuredPonytailMode = DEFAULT_PONYTAIL_MODE;
  try {
    configuredPonytailMode = parsePonytailMode(options.ponytailModeProvider?.(), DEFAULT_PONYTAIL_MODE);
  } catch {
    configuredPonytailMode = DEFAULT_PONYTAIL_MODE;
  }
  // The core `tasks` capability belongs only to MCP 2025-11-25 legacy
  // negotiation. Modern MCP moved Tasks to the io.modelcontextprotocol/tasks
  // extension, so advertising the old core capability to a modern host is a
  // protocol mismatch. Keep the legacy bridge available only when the
  // transport has already identified a legacy client.
  const legacyTasksProtocol = options.legacyTasksProtocol === true;
  const server = new McpServer({ name: APP_NAME, version: options.implementationVersion ?? APP_VERSION }, {
    capabilities: legacyTasksProtocol
      ? { tools: { listChanged: true }, tasks: { list: {}, cancel: {} } }
      : { tools: { listChanged: true }, extensions: { [MODERN_TASKS_EXTENSION_ID]: {} } },
    instructions: buildMcpInstructions(configuredPonytailMode),
    debouncedNotificationMethods: ['notifications/tools/list_changed'],
  });
  if (legacyTasksProtocol) registerTasksProtocol(server, options.services, { actor });
  else registerModernTasksProtocol(server, options.services, { actor });

  const registeredTools = new Map<string, RegisteredTool>();
  const initiallyExposed = new Set(registry.listExposedDefinitions().map((tool) => tool.name));
  for (const tool of registry.listAll()) {
    const registeredTool = server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
    }, async (input: unknown, context): Promise<CallToolResult> => {
      const dispatchContext = context as ProgressNotifyContext & RunBudgetContext;
      runBudgetGuard.begin(dispatchContext);
      const { traceId: rawSdkTraceId, traceParent: rawSdkTraceParent, ...sdkTrace } = readTraceContext(context);
      const requestScope = options.requestScope;
      const traceId = isTraceId(rawSdkTraceId)
        ? rawSdkTraceId
        : isTraceId(requestScope?.traceId) ? requestScope.traceId : undefined;
      const parsedSdkTraceParent = rawSdkTraceParent === undefined ? undefined : parseTraceparent(rawSdkTraceParent);
      const rawRequestTraceParent = requestScope?.traceParent;
      const parsedRequestTraceParent = rawRequestTraceParent === undefined ? undefined : parseTraceparent(rawRequestTraceParent);
      const traceParent = rawSdkTraceParent !== undefined
        && parsedSdkTraceParent !== undefined
        && parsedSdkTraceParent.traceId === traceId
        ? rawSdkTraceParent
        : rawRequestTraceParent !== undefined
          && parsedRequestTraceParent !== undefined
          && parsedRequestTraceParent.traceId === traceId
          ? rawRequestTraceParent
          : rawRequestTraceParent === undefined && parsedSdkTraceParent === undefined ? rawSdkTraceParent : undefined;
      const sdkTraceIdentified = rawSdkTraceId !== undefined || rawSdkTraceParent !== undefined;
      const sdkTraceCoherent = sdkTraceIdentified
        && traceId !== undefined
        && (rawSdkTraceId === undefined || rawSdkTraceId === traceId)
        && (rawSdkTraceParent === undefined
          || (parsedSdkTraceParent !== undefined && parsedSdkTraceParent.traceId === traceId));
      const clientTraceState = sdkTraceCoherent ? sdkTrace.traceState : undefined;
      const clientBaggage = sdkTraceCoherent ? sdkTrace.baggage : undefined;
      const requestTraceIdentified = requestScope?.traceId !== undefined || rawRequestTraceParent !== undefined;
      const requestTraceCoherent = requestTraceIdentified
        && traceId !== undefined
        && (requestScope?.traceId === undefined || requestScope.traceId === traceId)
        && (rawRequestTraceParent === undefined
          || (parsedRequestTraceParent !== undefined && parsedRequestTraceParent.traceId === traceId));
      const traceContext = {
        ...(requestScope?.sessionId === undefined ? {} : { sessionId: requestScope.sessionId }),
        ...(traceId === undefined ? {} : { traceId }),
        ...(traceParent === undefined ? {} : { traceParent }),
        ...(clientTraceState === undefined ? {} : { traceState: clientTraceState }),
        ...(clientBaggage === undefined ? {} : { baggage: clientBaggage }),
        ...(clientTraceState !== undefined || !requestTraceCoherent || requestScope?.traceState === undefined ? {} : { traceState: requestScope.traceState }),
        ...(clientBaggage !== undefined || !requestTraceCoherent || requestScope?.baggage === undefined ? {} : { baggage: requestScope.baggage }),
      };
      const result = await withProgressHeartbeat(dispatchContext, tool.name, async () => (
        // The MCP SDK exposes the request signal on `mcpReq`; without forwarding it a
        // client cancel could never reach the tool, so its lease was held to the end.
        registry.invoke(tool.name, input, traceContext, context.mcpReq.signal) as unknown as Promise<CallToolResult>
      ));
      const finished = runBudgetGuard.finish(dispatchContext, result);
      return finished;
    });
    if (!initiallyExposed.has(tool.name)) registeredTool.disable();
    registeredTools.set(tool.name, registeredTool);
  }

  const syncRegisteredToolAvailability = (): void => {
    const exposed = new Set(registry.listExposedDefinitions().map((tool) => tool.name));
    for (const [name, registeredTool] of registeredTools) {
      const shouldEnable = exposed.has(name);
      if (registeredTool.enabled === shouldEnable) continue;
      if (shouldEnable) registeredTool.enable();
      else registeredTool.disable();
    }
  };

  const unsubscribeToolAvailability = options.toolAvailabilitySubscribe?.(() => {
    syncRegisteredToolAvailability();
  });
  if (unsubscribeToolAvailability !== undefined) {
    let availabilitySubscriptionClosed = false;
    const closeAvailabilitySubscription = (): void => {
      if (availabilitySubscriptionClosed) return;
      availabilitySubscriptionClosed = true;
      unsubscribeToolAvailability();
    };

    // Modern HTTP serving closes the low-level protocol server after each
    // request exchange without necessarily calling the high-level McpServer
    // wrapper close(). Chain that lifecycle so per-request subscriptions do
    // not retain the registered tool graph after the exchange completes.
    const previousProtocolOnClose = server.server.onclose;
    server.server.onclose = (): void => {
      closeAvailabilitySubscription();
      previousProtocolOnClose?.();
    };

    const closeServer = server.close.bind(server);
    server.close = async (): Promise<void> => {
      closeAvailabilitySubscription();
      await closeServer();
    };
  }

  return server;
}
