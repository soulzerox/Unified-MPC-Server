import type { ToolRuntimeEvidence } from './tool-delivery-contract.js';

export type ToolRuntimePreparation =
  | 'workspace_bootstrap'
  | 'workspace_context'
  | 'workspace_full_scan'
  | 'read_file_page'
  | 'vision_annotated_capture'
  | 'cache_seed'
  | 'hook_register'
  | 'session_checkpoint'
  | 'git_worktree_spawn'
  | 'context_broker_lease'
  | 'context_broker_capsule'
  | 'context_broker_delegation'
  | 'context_broker_select_evidence'
  | 'context_broker_fresh_evidence'
  | 'context_broker_lineage';

export interface ToolRuntimeFixture {
  readonly input: Readonly<Record<string, unknown>>;
  readonly evidence: ToolRuntimeEvidence;
  readonly prepare?: ToolRuntimePreparation;
  readonly oracle?: ToolRuntimeOracle;
}

export interface ToolRuntimeOracle {
  readonly expected: Readonly<Record<string, unknown>>;
  readonly requiredKeys?: readonly string[];
  readonly allowedServiceCalls?: readonly string[];
  readonly alternate?: {
    readonly input: Readonly<Record<string, unknown>>;
    readonly expected: Readonly<Record<string, unknown>>;
  };
  /**
   * Further inputs the same oracle must hold for. A tool whose output depends on
   * an input that enables a side effect needs the enabling value here, because a
   * single fixture input can leave the decisive branch unexercised.
   */
  readonly alternates?: readonly {
    readonly input: Readonly<Record<string, unknown>>;
    readonly expected: Readonly<Record<string, unknown>>;
  }[];
  readonly state?: 'cache_generation' | 'hook_registered' | 'hook_removed' | 'session_checkpoint';
}

const workspaceId = 'workspace-1';
const zeroUuid = '00000000-0000-0000-0000-000000000000';

const service = (
  input: Readonly<Record<string, unknown>>,
  serviceCall: string,
  prepare?: ToolRuntimePreparation,
): ToolRuntimeFixture => ({ input, evidence: { kind: 'service_dispatch', serviceCall }, ...(prepare === undefined ? {} : { prepare }) });

const deterministic = (
  input: Readonly<Record<string, unknown>>,
  oracle: ToolRuntimeOracle,
  prepare?: ToolRuntimePreparation,
): ToolRuntimeFixture => ({ input, evidence: { kind: 'deterministic_operation' }, oracle, ...(prepare === undefined ? {} : { prepare }) });

const unavailable = (
  input: Readonly<Record<string, unknown>>,
  unavailableStatus: 'needs_setup' | 'disabled' | 'unsupported' = 'needs_setup',
): ToolRuntimeFixture => ({ input, evidence: { kind: 'truthful_unavailable', unavailableStatus } });

/**
 * Safe parse-valid inputs and expected delivery evidence for the core tools.
 * These are non-production fixtures: they use controlled workspace IDs, dry-run
 * inputs where available, and never point at a real user path.
 */
export const CORE_TOOL_RUNTIME_FIXTURES = {
  workspace_list: service({}, 'workspaceInfo.list'),
  workspace_active_list: service({}, 'workspaceSelection.list'),
  workspace_activate: service({ workspaceId }, 'workspaceSelection.activate'),
  workspace_deactivate: service({ workspaceId }, 'workspaceSelection.deactivate'),
  workspace_set_primary: service({ workspaceId }, 'workspaceSelection.setPrimary'),
  workspace_register: service({ path: 'E:\\project' }, 'workspaceInfo.register'),
  workspace_info: service({ workspaceId }, 'workspaceInfo.info'),
  workspace_bootstrap: service({ workspaceId }, 'thaiRag.health'),
  prepare_code_change: service({ workspaceId, filePath: 'src/smoke.ts', proposedSymbol: 'smoke' }, 'thaiRag.call:pre_edit_context', 'workspace_bootstrap'),
  workspace_tree: service({}, 'workspaceQuery.tree'),
  project_snapshot: service({ workspaceId }, 'projectSnapshot.snapshot'),
  working_memory_search: service({ workspaceId, query: 'current smoke task' }, 'thaiRag.call:recall', 'workspace_bootstrap'),
  working_memory_record: service({ workspaceId, name: 'goal:smoke', observations: ['smoke progress'] }, 'thaiRag.call:record_event', 'workspace_bootstrap'),
  read_file: service({ workspaceId, path: 'README.md' }, 'file.readFile'),
  read_files: service({ workspaceId, files: [{ path: 'README.md' }] }, 'file.readFiles'),
  search_files: service({ workspaceId }, 'search.searchFiles'),
  search_text: service({ workspaceId, query: 'needle' }, 'search.searchText'),
  git_status: service({ workspaceId }, 'git.status'),
  git_diff: service({ workspaceId }, 'git.diff'),
  git_log: service({ workspaceId }, 'git.log'),
  git: service({ workspaceId, args: ['status', '--short'] }, 'git.run'),
  git_publish_preflight: service({ workspaceId, remote: 'origin', branch: 'goal/publish' }, 'git.publishPreflight'),
  publish_approve: service({ workspaceId, remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40), userConfirmed: true }, 'git.approvePublish'),
  git_publish: service({ workspaceId, remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40), approvalId: 'approval-1' }, 'git.publish'),
  write_file: service({ workspaceId, path: 'tmp-smoke.txt', content: 'smoke' }, 'file.writeFile'),
  apply_patch: service({ workspaceId, files: [{ path: 'tmp-smoke.txt', content: 'smoke' }] }, 'file.applyPatch'),
  edit_file: service({ workspaceId, path: 'tmp-smoke.txt', oldText: 'before', newText: 'after' }, 'file.editFile'),
  move_file: service({ workspaceId, sourcePath: 'from.txt', destinationPath: 'to.txt' }, 'file.moveFile'),
  copy_file: service({ workspaceId, sourcePath: 'from.txt', destinationPath: 'to.txt' }, 'file.copyFile'),
  delete_file: service({ workspaceId, path: 'tmp-smoke.txt', userConfirmed: true }, 'file.deleteFile'),
  list_recovery_items: service({ workspaceId }, 'file.listRecoveryItems'),
  restore_deleted_file: service({ workspaceId, recoveryId: zeroUuid, userConfirmed: true }, 'file.restoreDeletedFile'),
  list_checkpoints: service({ workspaceId }, 'checkpoint.list'),
  restore_checkpoint: service({ workspaceId, checkpointId: zeroUuid, userConfirmed: true }, 'checkpoint.restore'),
  process_start: service({ workspaceId, executable: 'node', args: ['--version'] }, 'process.start'),
  process_list: service({ workspaceId }, 'process.list'),
  process_status: service({ workspaceId, processId: 'process-1' }, 'process.status'),
  process_logs: service({ workspaceId, processId: 'process-1' }, 'process.logs'),
  process_stop: service({ workspaceId, processId: 'process-1', userConfirmed: true }, 'process.stop'),
  project_dev: service({ workspaceId, userConfirmed: true }, 'process.startProjectCommand'),
  project_test: service({ workspaceId, userConfirmed: true }, 'process.startProjectCommand'),
  project_lint: service({ workspaceId, userConfirmed: true }, 'process.startProjectCommand'),
  project_typecheck: service({ workspaceId, userConfirmed: true }, 'process.startProjectCommand'),
  project_build: service({ workspaceId, userConfirmed: true }, 'process.startProjectCommand'),
  codex_status: service({}, 'codex.status'),
  codex_run: service({ workspaceId, instruction: 'read-only smoke', userConfirmed: true }, 'codex.run'),
  codex_task_list: service({ workspaceId }, 'codex.list'),
  codex_task_status: service({ workspaceId, codexTaskId: 'codex-1' }, 'codex.taskStatus'),
  codex_task_logs: service({ workspaceId, codexTaskId: 'codex-1' }, 'codex.taskLogs'),
  codex_stop: service({ workspaceId, codexTaskId: 'codex-1', userConfirmed: true }, 'codex.stop'),
  shell: service({ workspaceId, operation: 'list' }, 'capabilities.shell'),
  dom_cdp: service({ action: 'status' }, 'capabilities.dom_cdp'),
  computer_use: service({ workspaceId, action: 'inspect' }, 'capabilities.accessibility'),
  accessibility: service({ action: 'status' }, 'capabilities.accessibility'),
  input_event: service({ operation: 'release_all', userConfirmed: true }, 'capabilities.input_event'),
  vision: service({ action: 'capture_display', dry_run: true }, 'capabilities.vision'),
  vision_annotated_capture: service({ workspaceId, capture: 'display' }, 'capabilities.vision'),
  ui_target_action: service({ workspaceId, observationId: 'observation-1', markId: 'm1', dry_run: true }, 'capabilities.accessibility', 'vision_annotated_capture'),
  window: service({ operation: 'list' }, 'capabilities.window'),
  health: service({}, 'capabilities.health'),
  system_info: service({}, 'capabilities.system_info'),
  notification: service({ title: 'Smoke', message: 'Readiness check', dry_run: true }, 'capabilities.notification'),
  file_dialog: service({ action: 'open', dry_run: true }, 'capabilities.file_dialog'),
  clipboard: service({ action: 'get_text' }, 'capabilities.clipboard'),
  web_fetch: service({ url: 'https://example.com', method: 'GET', dry_run: true }, 'capabilities.web_fetch'),
  audio: service({ action: 'stop', dry_run: true }, 'capabilities.audio'),
  screen_record: service({ action: 'status' }, 'capabilities.screen_record'),
  office: service({ app: 'outlook', action: 'list_folders' }, 'capabilities.office'),
  scheduler: service({ action: 'list' }, 'capabilities.scheduler'),
  wsl_exec: service({ workspaceId, operation: 'run', executable: 'printf', arguments: ['smoke'], dry_run: true }, 'capabilities.wsl_exec'),
  wsl_fs: service({ operation: 'status' }, 'capabilities.wsl_fs'),
  skills_list: service({}, 'extensions.listSkills'),
  skills_read: service({ skillId: 'skill-1' }, 'extensions.readSkill'),
  skills_install: service({ name: 'smoke-skill', source: 'https://github.com/example/smoke-skill.git' }, 'installer.installSkill'),
  skills_remove: service({ name: 'smoke-skill' }, 'extensions.removeSkill'),
  ponytail_session: service({ workspaceId, suppressed: true }, 'file.readFile'),
  task_bootstrap: service({}, 'extensions.runtimePolicySnapshot'),
  policy_snapshot: service({}, 'extensions.runtimePolicySnapshot'),
  mcp_list: service({}, 'extensions.listMcpServers'),
  mcp_describe: service({ server: 'server-1' }, 'extensions.describeMcpServer'),
  rag_recall: service({ workspaceId, query: 'smoke memory', limit: 3 }, 'thaiRag.call:recall'),
  rag_remember: service({ workspaceId, content: 'smoke durable memory', category: 'smoke' }, 'thaiRag.call:remember'),
  workspace_memory_record: service({ workspaceId, name: 'goal:smoke', observations: ['smoke progress'], category: 'work-log' }, 'thaiRag.call:record_event'),
  rag_forget: service({ workspaceId, memoryId: 'memory-1', userConfirmed: true }, 'thaiRag.call:forget'),
  rag_pre_edit_context: service({ workspaceId, filePath: 'src/smoke.ts', proposedSymbol: 'smoke' }, 'thaiRag.call:pre_edit_context'),
  rag_code_search: service({ workspaceId, query: 'smoke', topK: 3 }, 'thaiRag.call:code_search'),
  rag_code_context: service({ workspaceId, filePath: 'src/smoke.ts', lineNumber: 1, window: 5 }, 'thaiRag.call:code_context'),
  rag_code_blast_radius: service({ workspaceId, symbolName: 'smoke', maxDepth: 2 }, 'thaiRag.call:code_blast_radius'),
  rag_adopt_legacy_index: service({
    workspaceId,
    dryRun: true,
    legacyEmbeddingProfileFingerprint: 'embed-legacy',
    legacyChunkingFingerprint: 'chunk-legacy',
  }, 'thaiRag.call:adopt_legacy_index'),
  rag_code_index: service({ workspaceId, force: false, background: false }, 'thaiRag.call:code_index'),
  rag_index_status: service({ workspaceId, jobId: 'job-1' }, 'thaiRag.call:index_status'),
  rag_index_job_list: service({ limit: 5 }, 'ragIndexJobList'),
  rag_cancel_index: service({ workspaceId, jobId: 'job-1' }, 'thaiRag.call:cancel_index'),
  rag_resolve_constraint: service({ workspaceId, turnId: 'event-1', resolution: 'condition retired', evidence: 'gen 1' }, 'thaiRag.call:resolve_event'),
  rag_get_event: service({ workspaceId, turnId: 'event-1' }, 'thaiRag.call:get_event'),
  rag_memory_reconcile: service({ workspaceId, dryRun: true }, 'thaiRag.call:memory_reconcile'),
  rag_code_reconcile: service({ workspaceId, dryRun: true }, 'thaiRag.call:code_reconcile'),
  mcp_install: service({ name: 'smoke-server', transport: 'stdio', command: 'node' }, 'installer.installServer'),
  mcp_remove: service({ name: 'smoke-server' }, 'extensions.removeServer'),
  mcp_call: service({ server: 'server-1', tool: 'noop', arguments: {}, descriptorFingerprint: '0'.repeat(64), catalogFingerprint: '0'.repeat(64), userConfirmed: true }, 'extensions.callMcpTool'),
  heavy_job_queue_status: service({ limit: 5 }, 'heavyJobQueue.listLive'),
  canonical_index_status: service({ limit: 5 }, 'canonicalIndexStatus'),
  canonical_gc_status: service({}, 'canonicalGcStatus'),
  canonical_revision_list: service({ limit: 5 }, 'canonicalRevisionList'),
  code_query: service({ workspaceId, query: 'summary', limit: 5 }, 'codeIntelligence.query'),
  code_impact: service({ workspaceId, baseRef: 'refs/heads/main', limit: 5 }, 'codeIntelligence.impact'),
  code_review_evidence: service({ workspaceId, baseRef: 'refs/heads/main', limit: 5 }, 'codeIntelligence.review'),
  code_index: service({ workspaceId, ref: 'refs/heads/main' }, 'codeIntelligence.index'),
  merge_policy_get: service({ repository: 'soulzerox/Unified-MPC-Server' }, 'mergePolicy.getByRepository'),
  merge_verification_run: service({
    repository: 'soulzerox/Unified-MPC-Server',
    pullRequest: 278,
    review: { outcome: 'missing' },
  }, 'mergeVerificationRun.run'),
  merge_verification_status: service({
    repository: 'soulzerox/Unified-MPC-Server',
    pullRequest: 278,
    headSha: '1'.repeat(40),
  }, 'mergeVerificationStatus.get'),
  guarded_pr_merge: service({
    repository: 'soulzerox/Unified-MPC-Server',
    pullRequest: 278,
    headSha: '1'.repeat(40),
    baseBranch: 'main',
    receiptRef: 'runtime-contract-receipt',
  }, 'guardedMerge.dispatch'),
  merge_reconcile: service({
    repository: 'soulzerox/Unified-MPC-Server',
    pullRequest: 278,
    expectedMergeMethod: 'merge',
  }, 'mergeReconciliation.reconcile'),
  workspace_context: service({ workspaceId, query: 'smoke' }, 'search.searchText'),
  workspace_context_continue: service({ continuationToken: 'context-token' }, 'file.readFile', 'workspace_context'),
  workspace_full_scan: service({ workspaceId }, 'search.searchFiles'),
  workspace_full_scan_continue: deterministic(
    { continuationToken: 'scan-token' },
    { expected: { scannedWorkspaces: 1, scannedFiles: 2, hasMore: false }, requiredKeys: ['files'] },
    'workspace_full_scan',
  ),
  workspace_snapshot: service({ workspaceId }, 'projectSnapshot.snapshot'),
  context_broker_snapshot: service({ workspaceId }, 'contextBroker.load'),
  context_broker_select_evidence: service({
    workspaceId,
    capsuleId: 'cap-select',
    candidates: [{
      ref: { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' },
      tokenCost: 100,
      score: 1,
    }],
  }, 'contextBroker.load', 'context_broker_select_evidence'),
  context_broker_fresh_evidence: service({
    workspaceId,
    capsuleId: 'cap-fresh',
    fingerprints: { e1: 'fp-1' },
  }, 'contextBroker.load', 'context_broker_fresh_evidence'),
  context_broker_lineage: service({
    workspaceId,
    capsuleId: 'cap-lineage',
  }, 'contextBroker.load', 'context_broker_lineage'),
  context_broker_put_capsule: service({
    workspaceId,
    capsule: {
      capsuleId: 'cap-1',
      schemaVersion: 1,
      audience: 'primary',
      projectId: 'proj-1',
      executionGeneration: 1,
      delegationDepth: 0,
      objective: 'smoke objective',
      constraints: [],
      authorityActions: ['read'],
      evidenceRefs: [],
      tokenBudget: 1000,
    },
  }, 'contextBroker.mutate'),
  context_broker_delegate: service({
    workspaceId,
    parentCapsuleId: 'cap-1',
    child: {
      capsuleId: 'cap-2',
      delegationId: 'del-1',
      objective: 'child objective',
      authorityActions: ['read'],
      evidenceRefIds: [],
      tokenBudget: 500,
    },
  }, 'contextBroker.mutate', 'context_broker_capsule'),
  context_broker_complete_delegation: service({
    workspaceId,
    parentCapsuleId: 'cap-1',
    childCapsuleId: 'cap-2',
    ownerId: 'owner-1',
    result: {
      delegationId: 'del-1',
      status: 'completed',
      summary: 'done',
      evidenceRefs: [],
      blockers: [],
    },
  }, 'contextBroker.mutate', 'context_broker_delegation'),
  context_broker_acquire_lease: service({
    workspaceId,
    lease: {
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      acquiredAtMs: 0,
      expiresAtMs: 4_102_444_800_000,
      capsuleIds: ['cap-1'],
      evidenceRefIds: [],
    },
  }, 'contextBroker.mutate'),
  context_broker_renew_lease: service({
    workspaceId,
    leaseId: 'lease-1',
    ownerId: 'owner-1',
    expiresAtMs: 4_102_444_800_001,
  }, 'contextBroker.mutate', 'context_broker_lease'),
  context_broker_release_lease: service({ workspaceId, leaseId: 'lease-1', ownerId: 'owner-1' }, 'contextBroker.mutate', 'context_broker_lease'),
  context_broker_release_leases_by_owner: service({ workspaceId, ownerId: 'owner-1' }, 'contextBroker.mutate', 'context_broker_lease'),
  context_broker_reclaim: service({ workspaceId, capsuleIds: ['cap-1'], evidenceRefIds: [] }, 'contextBroker.mutate', 'context_broker_capsule'),
  search_all: service({ workspaceId, query: 'smoke' }, 'search.searchText'),
  read_many_files: service({ workspaceId, files: [{ path: 'README.md' }] }, 'file.readFile'),
  read_file_page: service({ workspaceId, path: 'README.md' }, 'file.readFile'),
  read_file_page_continue: service({ continuationToken: 'page-token' }, 'file.readFile', 'read_file_page'),
  workspace_index: service({ workspaceId }, 'workspaceIndex.indexWorkspace'),
  workspace_index_status: service({ workspaceId }, 'workspaceIndex.status'),
  workspace_index_watch: service({ workspaceId }, 'workspaceIndex.startWatch'),
  workspace_index_stop: service({ workspaceId }, 'workspaceIndex.stopWatch'),
  session_handoff: service({ workspaceId }, 'file.readFile'),
  verify_incremental: service({ workspaceId, userConfirmed: true }, 'git.observeWorkspace'),
  workspace_resume: service({ workspaceId }, 'workspaceResume.read'),
  run_goal: service({ workspaceId, goalKey: 'smoke-goal', objective: 'Smoke durable goal contract' }, 'goals.runGoal'),
  retry_goal_workspace_admission: service({ workspaceId, goalId: 'goal-1', leaseToken: 'lease-token', leaseGeneration: 1 }, 'goalRunWorkspace.recoverRunWorkspace'),
  rebase_goal_workspace: service({
    workspaceId, goalId: 'goal-1', leaseToken: 'lease-token', leaseGeneration: 1, expectedAdmissionGeneration: 1,
  }, 'goalRunWorkspace.rebaseRunWorkspace'),
  get_goal: service({ goalId: 'goal-1' }, 'goals.getGoal'),
  checkpoint_goal: service({
    goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, currentPhase: 'smoke', summary: 'smoke',
    stepUpdates: [], nextAction: '', blockers: [], evidence: [], activeTaskIds: [],
  }, 'goals.checkpointGoal'),
  finish_goal: service({ goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, status: 'completed', summary: 'smoke', evidence: [] }, 'goals.finishGoal'),
  cancel_goal: service({ goalId: 'goal-1', expectedRevision: 0, summary: 'cancel smoke', evidence: [] }, 'goals.cancelGoal'),
  reconcile_goals: service({ workspaceId, goalIds: ['goal-1'], reason: 'abandoned', summary: 'reconcile smoke', apply: false }, 'goals.reconcileGoals'),
  reconcile_goal_worktrees: service({ workspaceId }, 'goalWorktrees.classify'),
  list_goals: service({}, 'goals.listGoals'),
  prepare_scheduled_continuation: service({
    goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, currentPhase: 'smoke', summary: 'smoke',
    stepUpdates: [], nextAction: 'continue smoke', blockers: [], evidence: [], activeTaskIds: [], successorDelayMinutes: 25, executionPreference: 'cloud',
  }, 'scheduledContinuations.prepareScheduledContinuation'),
  record_scheduled_continuation_receipt: service({ continuationId: 'continuation-1', expectedVersion: 0, outcome: 'create_failed' }, 'scheduledContinuations.recordScheduledContinuationReceipt'),
  claim_scheduled_continuation: service({ continuationId: 'continuation-1' }, 'scheduledContinuations.claimScheduledContinuation'),
  get_scheduled_continuation: service({ continuationId: 'continuation-1' }, 'scheduledContinuations.getScheduledContinuation'),
  expedite_scheduled_continuation: service({
    goalId: 'goal-1', continuationId: 'continuation-1', leaseToken: 'lease-token',
    expectedLeaseGeneration: 1, expectedGoalRevision: 1, expectedContinuationVersion: 1,
    reason: 'host_budget_warning',
  }, 'scheduledContinuations.expediteScheduledContinuation'),
  cancel_scheduled_continuation: service({ continuationId: 'continuation-1', expectedVersion: 0 }, 'scheduledContinuations.cancelScheduledContinuation'),
  tool_batch: service({ calls: [{ id: 'readiness-child', tool: 'workspace_list', arguments: {} }] }, 'workspaceInfo.list'),
} as const satisfies Readonly<Record<string, ToolRuntimeFixture>>;

/** Runtime fixtures for the exact 53 upgrade definitions delivered in phases 5-18. */
export const PHASE_5_TO_18_TOOL_RUNTIME_FIXTURES = {
  symbol_search: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  find_definition: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  find_references: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  find_implementations: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  call_hierarchy: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  import_graph: service({ workspaceId, path: 'src/smoke.ts' }, 'workspaceIndex.readSnapshot'),
  dependency_graph: service({ workspaceId, path: 'src/smoke.ts' }, 'workspaceIndex.readSnapshot'),
  module_graph: service({ workspaceId, path: 'src/smoke.ts' }, 'workspaceIndex.readSnapshot'),
  type_search: service({ workspaceId, query: 'Smoke' }, 'workspaceIndex.readSnapshot'),
  trace_symbol: service({ workspaceId, symbol: 'smoke' }, 'workspaceIndex.readSnapshot'),
  context_ranking: deterministic({ query: 'smoke' }, { expected: {
    signals: { exactSymbol: 100, exactFilename: 80, recentChange: 60, sameModule: 50, dependency: 40, test: 30, text: 20, proximity: 10 },
    lowerRankedResultsRemainAvailable: true,
  } }),
  debug_context: service({ workspaceId, query: 'smoke failure' }, 'git.status'),
  review_context: service({ workspaceId, query: 'review smoke' }, 'git.status'),
  change_context: service({ workspaceId, query: 'changed smoke' }, 'git.status'),
  symbol_context: service({ workspaceId, query: 'smoke' }, 'git.status'),
  test_context: service({ workspaceId, query: 'smoke test' }, 'git.status'),
  dependency_context: service({ workspaceId, path: 'src/smoke.ts' }, 'workspaceIndex.readSnapshot'),
  git_context: service({ workspaceId, query: 'smoke' }, 'git.status'),
  frontend_context: service({ workspaceId, query: 'component smoke' }, 'git.status'),
  backend_context: service({ workspaceId, query: 'service smoke' }, 'git.status'),
  route_intent: deterministic({ prompt: 'debug the smoke failure' }, {
    expected: { route: 'debug', domain: 'desktop/mcp/logging', confidence: 'high', selectedModel: 'deterministic', reasonCodes: ['keyword:debug'], authorizationUnchanged: true },
    alternate: { input: { prompt: 'test the smoke project' }, expected: { route: 'test', domain: 'project/tests', selectedModel: 'deterministic', reasonCodes: ['keyword:test'] } },
  }),
  recipe_list: deterministic({}, { expected: { recipes: [
    { name: 'bugfix', steps: ['workspace_context', 'git_context', 'test_context', 'live_logs_query'], optional: false },
    { name: 'code-review', steps: ['review_context', 'changed_symbols', 'discover_tests'], optional: false },
    { name: 'frontend-debug', steps: ['debug_ui', 'console_context', 'network_context', 'capture_ui_state'], optional: true },
    { name: 'release-check', steps: ['git_context', 'regression_report', 'benchmark_run'], optional: false },
  ] } }),
  recipe_describe: deterministic({ name: 'bugfix' }, { expected: {
    name: 'bugfix', steps: ['workspace_context', 'git_context', 'test_context', 'live_logs_query'], optional: false,
  } }),
  recipe_run: deterministic({ prompt: 'debug a smoke failure', dryRun: true }, {
    expected: { route: 'debug', operations: ['workspace_context', 'git_context', 'live_logs_query', 'test_context'], permissions: ['filesystem.read', 'git.read'], dryRun: true, sideEffectsStarted: false },
    alternate: { input: { prompt: 'test the smoke project', dryRun: true }, expected: { route: 'test', operations: ['workspace_context', 'discover_tests', 'test_context'] } },
    // The delegation reason says the handler never runs the recipe it names, so
    // the input that asks it to is the one that has to answer with the preview.
    alternates: [{ input: { prompt: 'debug a smoke failure', dryRun: false }, expected: { dryRun: false, sideEffectsStarted: false } }],
  }),
  dry_run: deterministic({ prompt: 'build the smoke project' }, {
    expected: { route: 'workspace', operations: ['workspace_context', 'repo_map'], permissions: ['filesystem.read', 'git.read'], sideEffects: { writes: [], shell: [], gitMutations: [], network: [] }, sideEffectsStarted: false },
    alternate: { input: { prompt: 'test the smoke project' }, expected: { route: 'test', operations: ['workspace_context', 'discover_tests', 'test_context'] } },
  }),
  review_changes: service({ workspaceId }, 'git.status'),
  changed_symbols: service({ workspaceId, query: 'smoke' }, 'workspaceIndex.readSnapshot'),
  affected_modules: service({ workspaceId }, 'git.status'),
  git_history_context: service({ workspaceId }, 'git.log'),
  git_blame_context: service({ workspaceId, path: 'src/smoke.ts' }, 'git.run'),
  discover_tests: service({ workspaceId }, 'workspaceIndex.readSnapshot'),
  run_affected_tests: service({ workspaceId, dryRun: true }, 'process.previewProjectCommand'),
  test_failures: service({ workspaceId }, 'process.list'),
  coverage_context: service({ workspaceId }, 'search.searchFiles'),
  test_history: service({ workspaceId }, 'process.list'),
  cache_stats: deterministic({}, { expected: { hits: 0, misses: 0, bytesSaved: 0, generation: 0, hitRate: 0, entries: 0, invalidation: 'mtime/content-hash/filesystem-event' }, requiredKeys: ['contextEconomy'] }),
  cache_clear: deterministic({}, { expected: { cleared: true, scope: 'all', previousGeneration: 0, generation: 1 }, state: 'cache_generation' }, 'cache_seed'),
  cache_invalidate: deterministic({ path: 'src/smoke.ts' }, { expected: { cleared: true, scope: 'src/smoke.ts', previousGeneration: 0, generation: 1 }, state: 'cache_generation' }, 'cache_seed'),
  hook_list: deterministic({}, { expected: { hooks: [{ name: 'runtime-contract', event: 'beforeTool' }] }, requiredKeys: ['lifecycleEvents'], state: 'hook_registered' }, 'hook_register'),
  hook_register: deterministic({ name: 'runtime-contract', event: 'beforeTool' }, { expected: { registered: true, hook: { name: 'runtime-contract', event: 'beforeTool' } }, state: 'hook_registered' }),
  hook_remove: deterministic({ name: 'runtime-contract', userConfirmed: true }, { expected: { removed: true, name: 'runtime-contract' }, state: 'hook_removed' }, 'hook_register'),
  skill_match: service({ query: 'smoke', source: 'workspace' }, 'extensions.listSkills'),
  skill_load: service({ skillId: 'skill-1' }, 'extensions.readSkill'),
  plugin_install: unavailable({ name: 'safe-plugin' }, 'needs_setup'),
  plugin_list: deterministic({}, { expected: {
    tool: 'plugin_list', status: 'ready', available: true, ready: true, executed: true,
    plugins: [], persistence: 'memory_only',
  } }),
  plugin_enable: unavailable({ name: 'safe-plugin' }, 'needs_setup'),
  plugin_disable: unavailable({ name: 'safe-plugin' }, 'needs_setup'),
  plugin_remove: unavailable({ name: 'safe-plugin', userConfirmed: true }, 'needs_setup'),
  session_context: deterministic({}, { expected: { checkpoints: [{ summary: 'prepared checkpoint' }] }, requiredKeys: ['session'], state: 'session_checkpoint' }, 'session_checkpoint'),
  session_checkpoint: deterministic({ summary: 'runtime contract checkpoint' }, { expected: { summary: 'runtime contract checkpoint' }, requiredKeys: ['id', 'createdAt', 'inputDigest'], state: 'session_checkpoint' }),
  session_resume: deterministic({}, { expected: { checkpoints: [{ summary: 'prepared checkpoint' }] }, requiredKeys: ['session'], state: 'session_checkpoint' }, 'session_checkpoint'),
  session_history: deterministic({}, { expected: { checkpoints: [{ summary: 'prepared checkpoint' }] }, state: 'session_checkpoint' }, 'session_checkpoint'),
  response_mode: deterministic({ mode: 'compact' }, {
    expected: { mode: 'compact', omittedDetailsRemainFetchable: true, continuationSupported: true },
    alternate: { input: { mode: 'verbose' }, expected: { mode: 'verbose', omittedDetailsRemainFetchable: true, continuationSupported: true } },
  }),
} as const satisfies Readonly<Record<string, ToolRuntimeFixture>>;

const windowsRuntime = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  serviceCall?: string,
): ToolRuntimeFixture => process.platform === 'win32'
  ? serviceCall === undefined
    ? deterministic(input, { expected: { tool: name, status: 'ready', available: true, ready: true, executed: true } })
    : service(input, serviceCall)
  : unavailable(input, 'unsupported');

const nativeRuntime = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  portableEvidence: Readonly<Record<string, unknown>>,
  windowsServiceCall?: string,
): ToolRuntimeFixture => process.platform === 'win32'
  ? windowsRuntime(name, input, windowsServiceCall)
  : deterministic(input, { expected: { tool: name, status: 'ready', available: true, ready: true, executed: true, ...portableEvidence } });

/** Runtime fixtures for the exact 46 upgrade definitions delivered in phases 19-33. */
export const PHASE_19_TO_33_TOOL_RUNTIME_FIXTURES = {
  inspect_web_app: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  debug_ui: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  capture_ui_state: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  form_context: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  network_context: unavailable({}, 'needs_setup'),
  console_context: unavailable({}, 'needs_setup'),
  browser_debug_context: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  windows_environment: windowsRuntime('windows_environment', {}, 'capabilities.system_info'),
  service_context: nativeRuntime('service_context', { service: 'EventLog' }, { services: 'fixture service\n' }),
  process_context: nativeRuntime('process_context', {}, { processes: '42 1 fixture 0.0 0.0\n' }, 'capabilities.system_info'),
  port_context: nativeRuntime('port_context', {}, { listening: ['fixture listener'] }),
  registry_context: windowsRuntime('registry_context', { key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' }),
  event_log_context: nativeRuntime('event_log_context', { log_name: 'Application', max_events: 1 }, { eventLog: { count: 1, events: [{ message: 'fixture event' }] } }),
  installed_runtime_context: deterministic({}, {
    expected: { tool: 'installed_runtime_context', available: true, executed: true },
    requiredKeys: ['status', 'ready', 'runtimes'],
  }),
  path_context: nativeRuntime('path_context', {}, {}),
  startup_context: nativeRuntime('startup_context', {}, { startup: 'fixture startup\n' }),
  mcp_discover: service({}, 'extensions.listMcpServers'),
  mcp_health: service({}, 'extensions.listMcpServers'),
  mcp_resources: service({ server: 'server-1' }, 'extensions.listMcpResources'),
  task_create: service({ workspaceId, executable: 'node.exe', arguments: ['--version'] }, 'capabilities.shell'),
  task_status: service({ workspaceId, taskId: 'task-1' }, 'capabilities.shell'),
  task_cancel: service({ workspaceId, taskId: 'task-1', userConfirmed: true }, 'capabilities.shell'),
  task_result: service({ workspaceId, taskId: 'task-1' }, 'capabilities.shell'),
  task_list: service({ workspaceId }, 'capabilities.shell'),
  delegate: service({ workspaceId, instruction: 'smoke delegate' }, 'agentSwarm.start'),
  delegate_status: service({ workspaceId, delegateId: 'delegate-1' }, 'agentSwarm.status'),
  delegate_cancel: service({ workspaceId, delegateId: 'delegate-1' }, 'agentSwarm.cancel'),
  delegate_result: service({ workspaceId, delegateId: 'delegate-1' }, 'agentSwarm.result'),
  parallel_delegate: service({ workspaceId, tasks: [{ id: 'inspect', instruction: 'inspect smoke' }] }, 'agentSwarm.start'),
  permission_check: deterministic({ action: 'filesystem.read' }, { expected: { decision: 'allow', class: 'read-or-safe', contextAccess: 'unrestricted' } }),
  permission_profile: deterministic({}, { expected: { profile: 'full', authorizationMode: 'standard', dangerousActions: 'policy-gated', hardBlocksRemain: true } }),
  live_logs_query: unavailable({}, 'needs_setup'),
  live_logs_status: unavailable({}, 'needs_setup'),
  telemetry_dashboard: deterministic({}, { expected: { status: 'ready', available: true, ready: true, executed: true }, requiredKeys: ['mcpCalls', 'averageLatencyMs', 'contextEconomy'] }),
  execution_plan: deterministic({ prompt: 'test smoke' }, { expected: { route: 'test', operations: ['workspace_context', 'discover_tests', 'test_context'], reason: 'deterministic rule plan; telemetry can refine cost estimates' } }),
  repo_map: service({ workspaceId }, 'workspaceIndex.readSnapshot'),
  context_expand: service({ workspaceId, path: 'src/smoke.ts' }, 'workspaceIndex.readSnapshot'),
  // #174: `reconnect` is asserted for presence only — its value is a static
  // string, so pinning it would hide the case the issue is about (numbers
  // healthy, binding gone). The counts that can disagree with it are asserted
  // in upgrade-runtime.test.ts and mcp-http.integration.test.ts.
  recovery_status: deterministic({}, { expected: { safeReadRetry: true, destructiveRetry: false, staleContinuation: 'unverified', workerIsolation: true }, requiredKeys: ['reconnect'] }),
  tool_schema_list: deterministic({}, { expected: {}, requiredKeys: ['schemas'] }),
  tool_schema_register: deterministic({ id: 'smoke-schema', version: '1.0.0', schema: { type: 'object', properties: {} } }, { expected: { status: 'ready', available: true, ready: true, executed: true, registered: true }, requiredKeys: ['schema'] }),
  capabilities: deterministic({}, { expected: { primitiveToolsRemainAvailable: true }, requiredKeys: ['categories', 'totalUpgradeTools'] }),
  tool_search: deterministic({ query: 'workspace search' }, { expected: { selectedModel: 'deterministic', primitiveToolsRemainAvailable: true, authorizationUnchanged: true }, requiredKeys: ['matches', 'rankedCandidates'] }),
  tool_dynamic_filter: deterministic({ query: 'workspace search', limit: 10 }, { expected: { selectedModel: 'deterministic', primitiveToolsRemainAvailable: true, authorizationUnchanged: true }, requiredKeys: ['rankedCandidates'] }),
  tool_describe: deterministic({ name: 'tool_search' }, { expected: { found: true, name: 'tool_search', authorizationUnchanged: true } }),
  tool_categories: deterministic({}, { expected: {}, requiredKeys: ['categories'] }),
  tool_aliases: deterministic({}, { expected: { primitiveToolsRemainAvailable: true }, requiredKeys: ['aliases'] }),
} as const satisfies Readonly<Record<string, ToolRuntimeFixture>>;

/** Runtime fixtures for the exact 39 upgrade definitions delivered in phases 34-46. */
export const PHASE_34_TO_46_TOOL_RUNTIME_FIXTURES = {
  context_economy_stats: deterministic({}, { expected: { policy: { automaticDiscovery: 'filtered-and-progressive', explicitAccess: 'full-and-unrestricted-by-economy', ledger: 'bounded-in-memory' } } }),
  tool_function_find: deterministic({ prompt: 'replace exact text in a TypeScript source file without a shell script', limit: 10 }, { expected: { selectedModel: 'deterministic', primitiveToolsRemainAvailable: true, authorizationUnchanged: true }, requiredKeys: ['rankedCandidates'] }),
  mcp_hub: service({}, 'extensions.listMcpServers'),
  dev_context: service({ workspaceId, query: 'smoke development context' }, 'git.status'),
  recipe_catalog: deterministic({}, { expected: {}, requiredKeys: ['recipes'] }),
  capture_screenshot: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  compare_screenshot: deterministic({ baseline_base64: 'c2FtZQ==', actual_base64: 'c2FtZQ==' }, { expected: { executed: true, equal: true }, requiredKeys: ['baseline', 'actual'] }),
  dom_snapshot: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  layout_metadata: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  visual_context: service({ tab_id: 'tab-1' }, 'capabilities.dom_cdp'),
  inspect_workbook: service({ workspaceId, file_path: 'package.json' }, 'capabilities.office'),
  compare_workbook_layout: service({ workspaceId, baseline_path: 'package.json', actual_path: 'package.json' }, 'capabilities.office'),
  render_excel_preview: service({ workspaceId, file_path: 'package.json' }, 'capabilities.office'),
  inspect_pdf: unavailable({ workspaceId, file_path: 'package.json' }, 'needs_setup'),
  compare_pdf_pages: unavailable({ workspaceId, baseline_path: 'package.json', actual_path: 'package.json' }, 'needs_setup'),
  project_profile_get: service({ workspaceId }, 'file.readFile'),
  project_profile_set: deterministic({ workspaceId, profile: { language: 'typescript' } }, { expected: { status: 'ready', available: true, ready: true, executed: false, dryRun: true }, requiredKeys: ['profile'] }),
  handoff_context: service({ workspaceId, query: 'handoff smoke' }, 'git.status'),
  benchmark_run: service({ workspaceId }, 'file.readFile'),
  regression_report: deterministic({ workspaceId }, { expected: { status: 'ready', available: true, ready: true, executed: true }, requiredKeys: ['runs', 'regressions'] }),
  sandbox_exec: unavailable({}, process.platform === 'win32' ? 'needs_setup' : 'unsupported'),
  event_watch: deterministic({ log_name: 'Application', max_events: 1 }, { expected: { status: 'ready', available: true, ...(process.platform === 'win32' ? {} : { count: 1, events: [{ message: 'fixture event' }] }) }, requiredKeys: ['available'] }),
  crash_trace: deterministic({ hours: 1, max_events: 1 }, { expected: { status: 'ready', available: true, ...(process.platform === 'win32' ? {} : { count: 1, events: [{ message: 'fixture event' }] }) }, requiredKeys: ['available'] }),
  lsp_diagnostics: unavailable({ workspaceId, files: ['src/upgrade-runtime.ts'] }, 'needs_setup'),
  lsp_rename: unavailable({ workspaceId, file: 'src/upgrade-runtime.ts', newName: 'smokeRenamed' }, 'needs_setup'),
  debug_attach: unavailable({ workspaceId }, 'needs_setup'),
  debug_step: unavailable({ workspaceId }, 'needs_setup'),
  git_worktree_spawn: deterministic({ workspaceId, worktreePath: '.worktrees/runtime-contract', ref: 'HEAD' }, { expected: { dryRun: true, sideEffectsStarted: false, mutationPolicy: 'explicit-confirmation-and-dry-run' } }),
  git_worktree_remove: service({ workspaceId, worktreePath: '.worktrees/runtime-contract' }, 'workspaceInfo.info', 'git_worktree_spawn'),
  db_inspect: unavailable({}, 'needs_setup'),
  db_query: unavailable({}, 'needs_setup'),
  office_ppt: service({ action: 'read', file_path: 'package.json' }, 'capabilities.office'),
  office_outlook: process.platform === 'win32' ? service({ action: 'list_folders' }, 'capabilities.office') : unavailable({ action: 'list_folders' }, 'unsupported'),
  pdf_extract_tables: unavailable({ workspaceId, file_path: 'package.json' }, 'needs_setup'),
  docx_merge: service({ workspaceId, file_path: 'package.json', merge_paths: ['tsconfig.json'], target_path: 'runtime-contract-output.docx' }, 'workspaceInfo.info'),
  self_heal_plan: service({}, 'capabilities.shell'),
  self_heal_apply: service({}, 'capabilities.shell'),
  skills_import: service({ workspaceId, source_path: '.agents/skills/unified-mpc-scheduled-continuation/SKILL.md' }, 'file.readFile'),
  agent_swarm_run: service({ operation: 'list', workspaceId }, 'agentSwarm.list'),
} as const satisfies Readonly<Record<string, ToolRuntimeFixture>>;

export const TOOL_RUNTIME_FIXTURES: Readonly<Record<string, ToolRuntimeFixture>> = Object.freeze({
  ...CORE_TOOL_RUNTIME_FIXTURES,
  ...PHASE_5_TO_18_TOOL_RUNTIME_FIXTURES,
  ...PHASE_19_TO_33_TOOL_RUNTIME_FIXTURES,
  ...PHASE_34_TO_46_TOOL_RUNTIME_FIXTURES,
});

export const CORE_TOOL_SMOKE_INPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze(
  Object.fromEntries(Object.entries(CORE_TOOL_RUNTIME_FIXTURES).map(([name, fixture]) => [name, fixture.input])),
);
