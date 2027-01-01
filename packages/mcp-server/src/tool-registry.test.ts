import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appError, err, ok, type ApprovalRequestRecord, type ApprovalRequestStorePort, type StoredApprovalRequest } from '@unified-mpc/domain';
import { CAPABILITY_TRACE_ID_METADATA_KEY, LocalCapabilityService, ShellCapabilityBackend } from '@unified-mpc/capabilities';
import { permissionProfiles, type ApprovalExecutionResult, type PermissionProfile } from '@unified-mpc/permissions';
import { ResourceAdmissionController } from '@unified-mpc/workspace';
import { DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, type DestructiveAutoApprovalPolicy, type ToolAvailabilitySnapshot } from '@unified-mpc/shared';
import type { ActivitySinkEvent } from './activity-tracker.js';
import { buildToolApprovalAttempt, buildToolApprovalRiskCategory, MANDATORY_HARNESS_TOOL_NAMES, ToolRegistry, type ApprovalExecutionPort, type ApprovalRequestCreationPort, type McpApplicationServices, type ToolRegistryOptions, type WorkspaceScope } from './tool-registry.js';
import { ApprovalRequestService, GoalRequestCancellationService, type CreateApprovalRequestInput, type CreatedApprovalRequest } from '@unified-mpc/application';
import { CODEX_TOOL_NAMES } from './tools/codex-tools.js';
import { isAdvertisedDeliveryState } from './tool-delivery-contract.js';
import { UPGRADE_TOOL_CATALOG } from './upgrade-catalog.js';

const actor = { clientId: 'client-1', clientName: 'test' };
const autoApprovalPort: ApprovalExecutionPort = {
  async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; },
};

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MCP tool registry', () => {
  it.each([
    ['/tmp/Project', '/tmp/Project/src'],
    ['E:\\Project', 'E:\\Project\\src'],
    ['\\\\server\\share\\Project', '\\\\server\\share\\Project\\src'],
  ])('preserves command path syntax for %s', async (rootPath, expectedCwd) => {
    const calls: unknown[] = [];
    const registry = new ToolRegistry({ capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
      calls.push({ tool, input }); return ok({ accepted: true });
    } } }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath }),
      approvalExecutionPort: autoApprovalPort,
    });
    for (const cwd of [undefined, 'src', expectedCwd]) {
      const result = await registry.invoke('shell', {
        workspaceId: 'workspace-a', operation: 'run', executable: 'node', arguments: ['--version'], cwd,
      });
      expect(result.isError).not.toBe(true);
      expect(calls.at(-1)).toMatchObject({ tool: 'shell', input: {
        cwd: cwd === undefined ? rootPath : expectedCwd,
        metadata: { 'unified-mpc.activeWorkspaceRoot.v1': rootPath },
      } });
    }
  });

  it('keeps POSIX activity attribution case-sensitive', async () => {
    const events: ActivitySinkEvent[] = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(): Promise<ReturnType<typeof err>> { return err(appError('WORKSPACE_NOT_FOUND', 'not used')); },
        async list(): Promise<ReturnType<typeof ok>> { return ok([
          { id: 'upper', rootPath: '/tmp/Project', realRootPath: '/tmp/Project' },
          { id: 'lower', rootPath: '/tmp/project', realRootPath: '/tmp/project' },
        ]); },
      },
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { return ok({ accepted: true }); } },
    }, actor, {
      activity: { async record(event): Promise<void> { events.push(event); } },
      approvalExecutionPort: autoApprovalPort,
    });
    for (const cwd of ['/tmp/Project/src', '/tmp/project/src', '/tmp/PROJECT/src']) {
      await registry.invoke('shell', { operation: 'run', executable: 'node', arguments: ['--version'], cwd });
    }
    expect(events.filter((event) => event.phase === 'started').map((event) => event.workspaceId))
      .toEqual(['upper', 'lower', undefined]);
  });

  it('requires approval for a case-distinct POSIX sibling, strips its workspace metadata, and still fences an explicit workspace identity', async () => {
    const calls: unknown[] = [];
    const registry = new ToolRegistry({ capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
      calls.push({ tool, input }); return ok({ accepted: true });
    } } }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
      approvalExecutionPort: autoApprovalPort,
    });
    const input = { operation: 'run', executable: 'node', arguments: ['--version'],
      cwd: '/tmp/project', userConfirmed: true, metadata: { 'unified-mpc.activeWorkspaceRoot.v1': '/tmp/Project' } };
    expect((await registry.invoke('shell', input)).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect((await registry.invokeApproved('shell', input, 'ap-1')).isError).not.toBe(true);
    expect(calls).toEqual([{ tool: 'shell', input: expect.objectContaining({ cwd: '/tmp/project',
      metadata: expect.not.objectContaining({ 'unified-mpc.activeWorkspaceRoot.v1': expect.anything() }) }) }]);
    // A caller-supplied explicit workspaceId is a hard execution identity (#214):
    // the case-distinct sibling is refused even after approval, with no dispatch.
    await expect(registry.invokeApproved('shell', { ...input, workspaceId: 'workspace-a' }, 'ap-2')).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
    });
    expect(calls).toHaveLength(1);
  });

  it('returns the exact deterministic tool order', () => {
    const registry = new ToolRegistry({}, actor);
    expect(registry.list().map((tool) => tool.name)).toEqual([
      'workspace_list', 'workspace_active_list', 'workspace_activate', 'workspace_deactivate', 'workspace_set_primary', 'workspace_register', 'workspace_info', 'workspace_bootstrap', 'prepare_code_change', 'workspace_tree', 'project_snapshot', 'working_memory_search', 'working_memory_record', 'read_file', 'read_files',
      'search_files', 'search_text', 'git_status', 'git_diff', 'git_log', 'git', 'git_publish_preflight', 'publish_approve', 'git_publish', 'write_file',
      'apply_patch', 'edit_file', 'move_file', 'copy_file', 'delete_file', 'list_recovery_items', 'restore_deleted_file', 'list_checkpoints', 'restore_checkpoint', 'process_start', 'process_list', 'process_status',
      'process_logs', 'process_stop', 'project_dev', 'project_test', 'project_lint',
      'project_typecheck', 'project_build', 'shell', 'dom_cdp', 'computer_use', 'accessibility', 'input_event', 'vision', 'vision_annotated_capture', 'ui_target_action', 'window', 'health',
      'system_info', 'notification', 'file_dialog', 'clipboard', 'web_fetch',
      'audio', 'screen_record', 'office', 'scheduler',
      'wsl_exec', 'wsl_fs',
      'skills_list', 'skills_read', 'skills_install', 'skills_remove', 'ponytail_session', 'task_bootstrap', 'policy_snapshot', 'mcp_list', 'mcp_describe', 'mcp_install', 'mcp_remove', 'mcp_call', 'merge_policy_get', 'merge_verification_run', 'merge_verification_status', 'guarded_pr_merge', 'merge_reconcile', 'heavy_job_queue_status', 'canonical_index_status', 'canonical_gc_status', 'canonical_revision_list', 'code_query', 'code_impact', 'code_index', 'code_review_evidence', 'rag_recall', 'rag_remember', 'workspace_memory_record', 'rag_forget', 'rag_pre_edit_context', 'rag_code_search', 'rag_code_context', 'rag_code_blast_radius', 'rag_adopt_legacy_index', 'rag_code_index', 'rag_index_status', 'rag_index_job_list', 'rag_cancel_index', 'rag_resolve_constraint', 'rag_get_event', 'rag_memory_reconcile', 'rag_code_reconcile',
      'workspace_context', 'workspace_context_continue', 'workspace_full_scan', 'workspace_full_scan_continue',
      'workspace_snapshot', 'context_broker_snapshot', 'context_broker_select_evidence', 'context_broker_fresh_evidence', 'context_broker_lineage', 'context_broker_put_capsule', 'context_broker_delegate', 'context_broker_complete_delegation', 'context_broker_acquire_lease', 'context_broker_renew_lease', 'context_broker_release_lease', 'context_broker_release_leases_by_owner', 'context_broker_reclaim', 'search_all', 'read_many_files',
      'read_file_page', 'read_file_page_continue',
      'workspace_index', 'workspace_index_status', 'workspace_index_watch', 'workspace_index_stop',
      'session_handoff', 'verify_incremental', 'workspace_resume',
      'run_goal', 'retry_goal_workspace_admission', 'rebase_goal_workspace', 'get_goal', 'checkpoint_goal', 'finish_goal', 'cancel_goal', 'reconcile_goals', 'reconcile_goal_worktrees', 'list_goals',
      'prepare_scheduled_continuation', 'record_scheduled_continuation_receipt', 'claim_scheduled_continuation', 'get_scheduled_continuation', 'expedite_scheduled_continuation', 'cancel_scheduled_continuation',
      ...UPGRADE_TOOL_CATALOG
        .filter((entry) => entry.name !== 'agent_swarm_run' && isAdvertisedDeliveryState(entry.deliveryState))
        .map((entry) => entry.name),
      'tool_batch',
    ]);
  });

  it('adds a registry-level confirmation envelope to every advertised tool schema', () => {
    const registry = new ToolRegistry({}, actor);
    for (const tool of registry.list()) {
      if (tool.name === 'workspace_bootstrap' || tool.name === 'prepare_code_change') {
        expect(tool.inputSchema).not.toHaveProperty('shape.userConfirmed');
        continue;
      }
      if (tool.inputSchema instanceof z.ZodObject) {
        expect(tool.inputSchema.shape, tool.name).toHaveProperty('userConfirmed');
        continue;
      }
      expect(tool.inputSchema, tool.name).toBeInstanceOf(z.ZodUnion);
      if (tool.inputSchema instanceof z.ZodUnion) {
        for (const option of tool.inputSchema.options) {
          expect(option, tool.name).toBeInstanceOf(z.ZodObject);
          if (option instanceof z.ZodObject) {
            expect(option.shape, tool.name).toHaveProperty('userConfirmed');
          }
        }
      }
    }
  });

  it('hides quota-consuming Codex tools and agent swarm by default and exposes them only when explicitly enabled', () => {
    const services = {
      agentSwarm: {
        async start(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '00000000-0000-4000-8000-000000000001', state: 'running', tasks: [] }); },
        async status(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '00000000-0000-4000-8000-000000000001', state: 'running', tasks: [] }); },
        async result(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '00000000-0000-4000-8000-000000000001', taskId: 'a', state: 'completed', text: '', eof: true, outputTruncated: false }); },
        async cancel(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '00000000-0000-4000-8000-000000000001', state: 'cancelled', tasks: [] }); },
        async list(): Promise<ReturnType<typeof ok>> { return ok({ items: [] }); },
      },
    } as unknown as McpApplicationServices;
    const hidden = new ToolRegistry(services, actor);
    const enabled = new ToolRegistry(services, actor, { codexToolsEnabled: true });
    expect(hidden.list().filter((tool) => tool.name.startsWith('codex_'))).toHaveLength(0);
    expect(hidden.list().map((tool) => tool.name)).not.toContain('agent_swarm_run');
    expect(enabled.list().filter((tool) => tool.name.startsWith('codex_')).map((tool) => tool.name)).toEqual([...CODEX_TOOL_NAMES]);
    expect(enabled.list().map((tool) => tool.name)).toContain('agent_swarm_run');
    expect(enabled.list()).toHaveLength(hidden.list().length + CODEX_TOOL_NAMES.length + 1);
  });

  it('keeps every mutation-capable surface paired with the mandatory harness tools', (): void => {
    const registry = new ToolRegistry({}, actor, {
      toolAvailabilitySnapshotProvider: (): ToolAvailabilitySnapshot => ({
        version: 1,
        generation: 1,
        overrides: {
          workspace_bootstrap: 'disabled',
          prepare_code_change: 'disabled',
          write_file: 'enabled',
        },
      }),
    });
    const exposed = registry.listExposedDefinitions();
    const mutationSurface = exposed.filter((tool) => tool.permission !== 'READ' || !tool.annotations.readOnlyHint);

    expect(mutationSurface.map((tool) => tool.name)).toContain('write_file');
    for (const requiredToolName of MANDATORY_HARNESS_TOOL_NAMES) {
      expect(exposed.map((tool) => tool.name), requiredToolName).toContain(requiredToolName);
    }
  });

  it('applies live per-tool availability overrides to list and invoke without rebuilding the registry', async () => {
    let snapshot = { version: 1 as const, generation: 0, overrides: {} as Record<string, 'enabled' | 'disabled'> };
    let reads = 0;
    const registry = new ToolRegistry({
      file: {
        async readFile() {
          reads += 1;
          return ok({ path: 'file.txt', content: 'ok', truncated: false });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      codexToolsEnabled: false,
      toolAvailabilitySnapshotProvider: () => snapshot,
    } as ToolRegistryOptions);

    expect(registry.list().map((tool) => tool.name)).toContain('read_file');
    expect(registry.list().map((tool) => tool.name)).not.toContain('codex_run');
    expect((await registry.invoke('read_file', { workspaceId: 'workspace-1', path: 'file.txt' })).isError).not.toBe(true);
    expect(reads).toBe(1);

    snapshot = { version: 1, generation: 1, overrides: { read_file: 'disabled', codex_run: 'enabled' } };
    expect(registry.list().map((tool) => tool.name)).not.toContain('read_file');
    expect(registry.list().map((tool) => tool.name)).not.toContain('codex_run');
    expect((await registry.invoke('read_file', { workspaceId: 'workspace-1', path: 'file.txt' })).isError).toBe(true);
    expect((await registry.invoke('codex_run', {})).isError).toBe(true);
    expect(reads).toBe(1);
    expect(registry.listAll().map((tool) => tool.name)).toContain('read_file');
  });

  it('keeps mandatory harness preconditions exposed despite user availability overrides', () => {
    const registry = new ToolRegistry({}, actor, {
      toolAvailabilitySnapshotProvider: (): ReturnType<NonNullable<ToolRegistryOptions['toolAvailabilitySnapshotProvider']>> => ({
        version: 1,
        generation: 1,
        overrides: { workspace_bootstrap: 'disabled', prepare_code_change: 'disabled' },
      }),
    });

    const exposed = registry.list().map((tool) => tool.name);
    expect(exposed).toContain('workspace_bootstrap');
    expect(exposed).toContain('prepare_code_change');
  });

  it('reports actual primitive surface availability without hiding harness-gate reachability', async () => {
    const registry = new ToolRegistry({}, actor, {
      toolAvailabilitySnapshotProvider: (): ReturnType<NonNullable<ToolRegistryOptions['toolAvailabilitySnapshotProvider']>> => ({
        version: 1,
        generation: 1,
        overrides: { read_file: 'disabled' },
      }),
    });

    const result = await registry.invoke('tool_search', { query: 'read file', limit: 20 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      primitiveToolsRemainAvailable: false,
      harnessSurface: {
        workspaceBootstrap: true,
        prepareCodeChange: true,
      },
    });
  });

  it('passes canonical workspace ownership separately from semantic memory categories', async () => {
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string, args: Readonly<Record<string, unknown>>): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, args });
          return ok({ accepted: true });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      profileProvider: (): typeof permissionProfiles.full => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    const remember = await registry.invoke('rag_remember', {
      workspaceId,
      content: 'remember me',
      category: 'decision',
      userConfirmed: true,
    });
    const recall = await registry.invoke('rag_recall', {
      workspaceId,
      query: 'remember',
      category: 'decision',
      limit: 3,
    });
    const forget = await registry.invoke('rag_forget', {
      workspaceId,
      memoryId: 'mem-1',
      userConfirmed: true,
    });
    const record = await registry.invoke('workspace_memory_record', {
      workspaceId,
      name: 'architecture',
      observations: ['use exact scope'],
      category: 'decision',
      userConfirmed: true,
    });
    for (const result of [remember, recall, forget, record]) expect(result.isError).not.toBe(true);

    expect(calls).toEqual([
      { tool: 'remember', args: { workspace_id: workspaceId, content: 'remember me', category: 'decision' } },
      { tool: 'recall', args: { workspace_id: workspaceId, query: 'remember', category: 'decision', limit: 3 } },
      { tool: 'forget', args: { workspace_id: workspaceId, memory_id: 'mem-1' } },
      { tool: 'record_event', args: {
        workspace_id: workspaceId,
        event_type: 'decision',
        content: '[decision] architecture\n- use exact scope',
      } },
    ]);
    expect(calls.some((call) => Object.values(call.args).includes(`workspace:${workspaceId}`))).toBe(false);
  });

  it('refuses secret-bearing memory ingest before the provider persists it (#137)', async () => {
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string, args: Readonly<Record<string, unknown>>): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, args });
          return ok({ accepted: true });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      profileProvider: (): typeof permissionProfiles.full => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    const remember = await registry.invoke('rag_remember', {
      workspaceId,
      content: 'deploy key AKIAIOSFODNN7EXAMPLE',
      userConfirmed: true,
    });
    expect(remember.isError).toBe(true);
    expect(JSON.stringify(remember.structuredContent)).toContain('aws-access-key');
    expect(JSON.stringify(remember.structuredContent)).not.toContain('AKIAIOSFODNN7EXAMPLE');

    const record = await registry.invoke('workspace_memory_record', {
      workspaceId,
      name: 'note',
      observations: ['token ghp_123456789012345678901234567890ab'],
      userConfirmed: true,
    });
    expect(record.isError).toBe(true);
    expect(JSON.stringify(record.structuredContent)).toContain('github-token');
    expect(JSON.stringify(record.structuredContent)).not.toContain('ghp_123456789012345678901234567890ab');

    // A secret in the interpolated `name` is gated too (post-assembly scan).
    const named = await registry.invoke('workspace_memory_record', {
      workspaceId,
      name: 'key AKIAIOSFODNN7EXAMPLE',
      observations: ['clean observation'],
      userConfirmed: true,
    });
    expect(named.isError).toBe(true);

    // resolve_event persists resolution/evidence free text — same gate.
    const resolved = await registry.invoke('rag_resolve_constraint', {
      workspaceId,
      turnId: 'event-1',
      resolution: 'retired, see AKIAIOSFODNN7EXAMPLE',
      userConfirmed: true,
    });
    expect(resolved.isError).toBe(true);
    expect(JSON.stringify(resolved.structuredContent)).toContain('aws-access-key');
    expect(calls).toEqual([]);
  });

  it('preserves distinct provider memory error semantics at the public RAG boundary', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const reasons = ['memory_not_found', 'scope_denied', 'memory_reconciliation_pending'] as const;
    const expectedCodes = ['FILE_NOT_FOUND', 'PERMISSION_DENIED', 'CONFLICT'] as const;
    let callIndex = 0;
    const registry = new ToolRegistry({
      thaiRag: {
        async call(): Promise<ReturnType<typeof err>> {
          const reason = reasons[callIndex++] ?? 'memory_reconciliation_pending';
          const code = reason === 'scope_denied'
            ? 'PERMISSION_DENIED'
            : reason === 'memory_not_found' ? 'FILE_NOT_FOUND' : 'CONFLICT';
          return err(appError(code, reason, true, {
            reason,
            providerStatus: reason === 'memory_reconciliation_pending' ? 'degraded' : 'error',
          }));
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      profileProvider: (): typeof permissionProfiles.full => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    for (let index = 0; index < reasons.length; index += 1) {
      const result = await registry.invoke('rag_forget', {
        workspaceId,
        memoryId: `mem-${index}`,
        userConfirmed: true,
      });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: expectedCodes[index],
            details: { reason: reasons[index] },
          },
        },
      });
    }
  });

  it('passes the active workspace root to native code indexing', async () => {
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const rootPath = '/tmp/project-directory';
    const registry = new ToolRegistry({
      thaiRag: {
        async call(tool: string, args: Readonly<Record<string, unknown>>): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, args });
          return ok({ indexed: true });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath }),
      approvalExecutionPort: autoApprovalPort,
    });

    const result = await registry.invoke('rag_code_index', { workspaceId, background: false, userConfirmed: true });

    expect(result.isError).not.toBe(true);
    expect(calls).toEqual([{ tool: 'code_index', args: { background: false, force: false, workspace_id: workspaceId, workspace_path: rootPath } }]);
  });

  it('holds native foreground RAG indexing admission until provider settlement', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    let settleIndex: (() => void) | undefined;
    let indexStarted = false;
    const registry = new ToolRegistry({
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          indexStarted = true;
          return await new Promise((resolve) => {
            settleIndex = (): void => resolve(ok({ indexed: true }));
          });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    });

    const pending = registry.invoke('rag_code_index', { workspaceId, background: false, userConfirmed: true });
    for (let attempt = 0; attempt < 20 && !indexStarted; attempt += 1) await Promise.resolve();

    expect(indexStarted).toBe(true);
    expect(controller.snapshot()).toMatchObject({
      activeCost: 8,
      activeOperations: 1,
      activeCostByClass: { rag_indexing: 8 },
      activeCostByWorkspace: { [workspaceId]: 8 },
      activeCostBySession: { 'session-a': 8 },
    });

    settleIndex?.();
    await expect(pending).resolves.not.toMatchObject({ isError: true });
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('rejects native foreground RAG indexing under class pressure before provider execution', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 2,
      resourceClassCost: { rag_indexing: 8 },
    });
    const held = controller.tryAcquire({
      operationId: 'held-rag-index',
      workspaceId: 'workspace-held',
      sessionId: 'system',
      resourceClass: 'rag_indexing',
      cost: 8,
    });
    if (!held.admitted) throw new Error('expected held RAG indexing admission');
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const providerCall = vi.fn(async () => ok({ indexed: true }));
    const registry = new ToolRegistry({
      thaiRag: { call: providerCall },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    });

    const response = await registry.invoke('rag_code_index', { workspaceId, background: false, userConfirmed: true });

    expect(providerCall).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'RESOURCE_PRESSURE', details: { reason: 'resource_class_cost_exhausted' } } },
    });
    expect(controller.release(held.lease)).toBe(true);
  });

  it('rejects background native RAG indexing under class pressure before provider execution', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 2,
      resourceClassCost: { rag_indexing: 8 },
    });
    const held = controller.tryAcquire({
      operationId: 'held-rag-index',
      workspaceId: 'workspace-held',
      sessionId: 'system',
      resourceClass: 'rag_indexing',
      cost: 8,
    });
    if (!held.admitted) throw new Error('expected held RAG indexing admission');
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const providerCall = vi.fn(async () => ok({ status: 'running', job_id: 'idx-1' }));
    const registry = new ToolRegistry({
      thaiRag: { call: providerCall },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    });

    const response = await registry.invoke('rag_code_index', { workspaceId, background: true, userConfirmed: true });

    expect(providerCall).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'RESOURCE_PRESSURE', details: { reason: 'resource_class_cost_exhausted' } } },
    });
    expect(controller.release(held.lease)).toBe(true);
  });

  it('transfers background native RAG admission across ToolRegistry request instances until terminal status', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    let status = 'running';
    const providerCall = vi.fn(async (tool: string) => {
      if (tool === 'code_index') return ok({ status: 'running', job_id: 'idx-background', workspace_id: workspaceId });
      if (tool === 'index_status') return ok({ status, jobId: 'idx-background', workspaceId });
      throw new Error(`unexpected provider tool: ${tool}`);
    });
    const services = { thaiRag: { call: providerCall } } as unknown as McpApplicationServices;
    const options: ToolRegistryOptions = {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    };
    const startRegistry = new ToolRegistry(services, actor, options);

    const started = await startRegistry.invoke('rag_code_index', { workspaceId, background: true, userConfirmed: true });

    expect(started.isError).not.toBe(true);
    expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });
    const blocked = await new ToolRegistry(services, actor, options).invoke('rag_code_index', {
      workspaceId,
      background: true,
      userConfirmed: true,
    });
    expect(blocked).toMatchObject({ isError: true, structuredContent: { error: { code: 'RESOURCE_PRESSURE' } } });

    status = 'completed';
    const terminal = await new ToolRegistry(services, actor, options).invoke('rag_index_status', {
      workspaceId,
      jobId: 'idx-background',
    });

    expect(terminal.isError).not.toBe(true);
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('keeps background RAG admission after a start-response timeout and transfers it when start later settles', async () => {
    vi.useFakeTimers();
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    let settleIndex: (() => void) | undefined;
    let indexStarted = false;
    const providerCall = vi.fn(async (tool: string) => {
      if (tool === 'code_index') {
        indexStarted = true;
        return await new Promise<ReturnType<typeof ok>>((resolve) => {
          settleIndex = (): void => resolve(ok({ status: 'running', job_id: 'idx-timeout', workspace_id: workspaceId }));
        });
      }
      if (tool === 'index_status') return ok({ status: 'completed', jobId: 'idx-timeout', workspaceId });
      throw new Error(`unexpected provider tool: ${tool}`);
    });
    const registry = new ToolRegistry({
      thaiRag: { call: providerCall },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
      maxToolDurationMs: 10,
    });

    const pending = registry.invoke('rag_code_index', { workspaceId, background: true, userConfirmed: true });
    for (let attempt = 0; attempt < 20 && !indexStarted; attempt += 1) await Promise.resolve();
    expect(indexStarted).toBe(true);

    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });

    settleIndex?.();
    for (let attempt = 0; attempt < 20; attempt += 1) await Promise.resolve();
    expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });

    const terminal = await registry.invoke('rag_index_status', { workspaceId, jobId: 'idx-timeout' });
    expect(terminal.isError).not.toBe(true);
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
    vi.useRealTimers();
  });

  it('releases transferred RAG admission when explicit cancellation becomes terminal', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const providerCall = vi.fn(async (tool: string) => {
      if (tool === 'code_index') return ok({ status: 'running', job_id: 'idx-cancel', workspace_id: workspaceId });
      if (tool === 'cancel_index') return ok({ status: 'cancelled', jobId: 'idx-cancel', workspaceId });
      if (tool === 'index_status') return ok({ status: 'running', jobId: 'idx-cancel', workspaceId });
      throw new Error(`unexpected provider tool: ${tool}`);
    });
    const registry = new ToolRegistry({
      thaiRag: { call: providerCall },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
    });
    await registry.invoke('rag_code_index', { workspaceId, background: true, userConfirmed: true });
    expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });

    const cancelled = await registry.invoke('rag_cancel_index', { workspaceId, jobId: 'idx-cancel', userConfirmed: true });

    expect(cancelled.isError).not.toBe(true);
    expect(providerCall).toHaveBeenCalledWith(
      'cancel_index',
      { job_id: 'idx-cancel', workspace_id: workspaceId },
      expect.any(AbortSignal),
      expect.any(Object),
      expect.objectContaining({ traceparent: expect.any(String) }),
    );
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('keeps foreground native RAG admission while a timed-out provider call is still settling', async () => {
    vi.useFakeTimers();
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { rag_indexing: 8 },
    });
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    let settleIndex: (() => void) | undefined;
    let indexStarted = false;
    const registry = new ToolRegistry({
      thaiRag: {
        async call(): Promise<ReturnType<typeof ok>> {
          indexStarted = true;
          return await new Promise((resolve) => {
            settleIndex = (): void => resolve(ok({ indexed: true }));
          });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId, rootPath: '/tmp/project-directory' }),
      approvalExecutionPort: autoApprovalPort,
      resourceAdmissionController: controller,
      ragIndexAdmissionCost: 8,
      maxToolDurationMs: 10,
    });

    const pending = registry.invoke('rag_code_index', { workspaceId, background: false, userConfirmed: true });
    for (let attempt = 0; attempt < 20 && !indexStarted; attempt += 1) await Promise.resolve();
    expect(indexStarted).toBe(true);

    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });

    settleIndex?.();
    for (let attempt = 0; attempt < 20 && controller.snapshot().activeOperations > 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
    vi.useRealTimers();
  });

  it('governs all heavy context reads while cheap workspace metadata stays responsive', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 2,
      resourceClassCost: { context_scan: 4 },
    });
    const held = controller.tryAcquire({
      operationId: 'held-context-scan',
      workspaceId: 'workspace-held',
      sessionId: 'session-held',
      resourceClass: 'context_scan',
      cost: 4,
    });
    if (!held.admitted) throw new Error('expected held context admission');
    const workspaceInfo = vi.fn(async () => ok({ id: 'workspace-a' }));
    const registry = new ToolRegistry({
      workspaceInfo: { info: workspaceInfo },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      resourceAdmissionController: controller,
      contextScanAdmissionCost: 4,
    });

    const heavyCalls: Array<readonly [string, unknown]> = [
      ['workspace_context', { workspaceId: 'workspace-a', query: 'needle' }],
      ['workspace_full_scan', { workspaceId: 'workspace-a' }],
      ['search_all', { workspaceId: 'workspace-a', query: 'needle' }],
      ['read_many_files', { workspaceId: 'workspace-a', files: [{ path: 'README.md' }] }],
    ];
    for (const [tool, input] of heavyCalls) {
      await expect(registry.invoke(tool, input)).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: 'RESOURCE_PRESSURE',
            recoverable: true,
            details: { reason: 'resource_class_cost_exhausted' },
          },
        },
      });
    }

    const metadata = await registry.invoke('workspace_snapshot', { workspaceId: 'workspace-a' });
    expect(metadata.isError).not.toBe(true);
    expect(workspaceInfo).toHaveBeenCalledTimes(1);
    expect(controller.snapshot()).toMatchObject({
      activeCost: 4,
      activeOperations: 1,
      activeCostByClass: { context_scan: 4 },
    });
    expect(controller.release(held.lease)).toBe(true);
  });

  it('keeps heavy context admission while a timed-out backend is still settling', async () => {
    vi.useFakeTimers();
    const controller = new ResourceAdmissionController({
      globalCost: 4,
      workspaceCost: 4,
      sessionCost: 4,
      maxOperations: 1,
      resourceClassCost: { context_scan: 4 },
    });
    let settleSearch: (() => void) | undefined;
    let searchStarted = false;
    const registry = new ToolRegistry({
      search: {
        async searchText(): Promise<ReturnType<typeof ok>> {
          searchStarted = true;
          return await new Promise((resolve) => {
            settleSearch = (): void => resolve(ok({ matches: [], truncated: false }));
          });
        },
        async searchFiles(): Promise<ReturnType<typeof ok>> {
          return ok({ paths: [], truncated: false });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      sessionId: 'session-a',
      resourceAdmissionController: controller,
      contextScanAdmissionCost: 4,
      maxToolDurationMs: 10,
    });

    const pending = registry.invoke('search_all', { workspaceId: 'workspace-a', query: 'needle' });
    for (let attempt = 0; attempt < 20 && !searchStarted; attempt += 1) await Promise.resolve();
    expect(searchStarted).toBe(true);
    expect(controller.snapshot()).toMatchObject({
      activeCost: 4,
      activeOperations: 1,
      activeCostByClass: { context_scan: 4 },
    });

    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(controller.snapshot()).toMatchObject({ activeCost: 4, activeOperations: 1 });

    settleSearch?.();
    for (let attempt = 0; attempt < 20 && controller.snapshot().activeOperations > 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
    vi.useRealTimers();
  });

  it('lets an already-started call settle after disable while blocking future calls', async () => {
    let snapshot = { version: 1 as const, generation: 0, overrides: {} as Record<string, 'enabled' | 'disabled'> };
    let releaseRead!: () => void;
    let startedRead!: () => void;
    const started = new Promise<void>((resolve) => { startedRead = resolve; });
    const released = new Promise<void>((resolve) => { releaseRead = resolve; });
    let reads = 0;
    const registry = new ToolRegistry({
      file: {
        async readFile() {
          reads += 1;
          startedRead();
          await released;
          return ok({ path: 'file.txt', content: 'ok', truncated: false });
        },
      },
    } as unknown as McpApplicationServices, actor, {
      toolAvailabilitySnapshotProvider: (): ReturnType<NonNullable<ToolRegistryOptions['toolAvailabilitySnapshotProvider']>> => snapshot,
    });

    const inFlight = registry.invoke('read_file', { workspaceId: 'workspace-1', path: 'file.txt' });
    await started;
    snapshot = { version: 1, generation: 1, overrides: { read_file: 'disabled' } };
    releaseRead();
    expect((await inFlight).isError).not.toBe(true);
    expect(reads).toBe(1);

    expect((await registry.invoke('read_file', { workspaceId: 'workspace-1', path: 'file.txt' })).isError).toBe(true);
    expect(reads).toBe(1);
  });

  it('does not advertise a fixed drive letter in workspace registration metadata', () => {
    const registry = new ToolRegistry({}, actor);
    const registration = registry.list().find((tool) => tool.name === 'workspace_register');
    expect(registration?.description).not.toContain('E:\\');
  });

  it('marks workspace discovery as a genuine read-only operation', () => {
    const registry = new ToolRegistry({}, actor);
    const workspaceList = registry.list().find((tool) => tool.name === 'workspace_list');
    expect(workspaceList).toMatchObject({
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect(permissionProfiles.safe.defaults.READ).toBe('ALLOW');
    expect(permissionProfiles.balanced.defaults.READ).toBe('ALLOW');
    expect(permissionProfiles.full.defaults.READ).toBe('ALLOW');
  });

  it('lists workspaces without mutation approval in every built-in profile', async () => {
    const list = vi.fn(async () => ok([{ id: 'workspace-1', displayName: 'Project', rootPath: 'D:\\Project', realRootPath: 'D:\\Project' }]));
    const services = { workspaceInfo: { list } } as unknown as McpApplicationServices;
    for (const profile of [permissionProfiles.safe, permissionProfiles.balanced, permissionProfiles.full]) {
      const registry = new ToolRegistry(services, actor, {
        profileProvider: (): typeof profile => profile,
      });
      await expect(registry.invoke('workspace_list', {})).resolves.toMatchObject({
        structuredContent: { value: [{ id: 'workspace-1' }] },
      });
    }
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('exposes the local desktop capability contract', () => {
    const registry = new ToolRegistry({}, actor);
    const byName = new Map(registry.list().map((tool) => [tool.name, tool]));
    expect(byName.get('shell')?.parse({ operation: 'run', executable: 'node', arguments: [] })).toMatchObject({ ok: true });
    const domCdp = byName.get('dom_cdp');
    expect(domCdp?.parse({ action: 'query', parameters: { selector: '#app' } })).toMatchObject({ ok: false });
    expect(domCdp?.parse({ action: 'query', tab_id: 'tab-1', parameters: { selector: '#app' } })).toMatchObject({ ok: true });
    expect(domCdp?.parse({ action: 'list_tabs' })).toMatchObject({ ok: true });
    expect(domCdp?.parse({ action: 'new_tab', parameters: { url: 'about:blank' } })).toMatchObject({ ok: true });
    expect(domCdp?.parse({
      tab_id: 'tab-1',
      steps: [{ action: 'query', parameters: { selector: 'body', tab_id: 'tab-2' } }],
    })).toMatchObject({ ok: false });
    expect(byName.get('computer_use')?.parse({ workspaceId: 'workspace-1', action: 'click', target: { x: 10, y: 20 }, userConfirmed: true })).toMatchObject({ ok: true });
    expect(byName.get('accessibility')?.parse({})).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(byName.get('input_event')?.parse({ operation: 'click', parameters: { x: 1, y: 2 } })).toMatchObject({ ok: true });
    expect(byName.get('vision')?.parse({ action: 'capture_display' })).toMatchObject({ ok: true });
    expect(byName.get('window')?.parse({ operation: 'list' })).toMatchObject({ ok: true });
    expect(byName.get('window')?.parse({ operation: 'set_window_frame', parameters: { title: 'Editor', x: 0, y: 0, width: 800, height: 600 } })).toMatchObject({ ok: true });
    expect(byName.get('health')?.parse({ operation: 'check_all' })).toMatchObject({ ok: true });
    expect(byName.get('wsl_exec')?.parse({ workspaceId: 'workspace-1', executable: 'node', arguments: ['--version'] })).toMatchObject({ ok: true });
    expect(byName.get('wsl_fs')?.parse({ operation: 'translate', workspaceId: 'workspace-1', direction: 'windows_to_wsl', path: 'C:\\workspace' })).toMatchObject({ ok: true });
  });


  it('forwards the bounded invocation trace id into dom_cdp capability metadata', async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: {
        async execute(tool, input): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, input });
          return ok({ ok: true });
        },
      },
    }, actor);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const response = await registry.invoke('dom_cdp', {
      action: 'list_tabs',
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'a'.repeat(32) },
    }, { traceId });

    expect(response.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tool: 'dom_cdp',
      input: { action: 'list_tabs', metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId } },
    });
  });

  it('forwards the bounded invocation trace id into native capability metadata', async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: {
        async execute(tool, input): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, input });
          return ok({ ok: true });
        },
      },
    }, actor);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const response = await registry.invoke('window', {
      operation: 'list',
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'a'.repeat(32) },
    }, { traceId });

    expect(response.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tool: 'window',
      input: { operation: 'list', metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId } },
    });
  });

  it('forwards the bounded invocation trace id through native facade tools', async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: {
        async execute(tool, input): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, input });
          const request = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
          if (tool === 'accessibility' && request.action === 'observe') {
            return ok({ elements: [{ element: { name: 'Save', automation_id: 'save', enabled: true, offscreen: false, bounds: { x: 0, y: 0, width: 10, height: 10 } } }] });
          }
          if (tool === 'vision' && request.action === 'annotate') {
            return ok({ format: 'png', mime_type: 'image/png', data_base64: 'cG5n', width: 8, height: 6, annotated: true });
          }
          if (tool === 'vision') return ok({ format: 'png', mime_type: 'image/png', data_base64: 'cG5n', width: 8, height: 6 });
          return ok({ ok: true });
        },
      },
    }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/project-a' }),
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const forged = { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'a'.repeat(32) };

    expect((await registry.invoke('computer_use', {
      workspaceId: 'workspace-a', action: 'inspect', metadata: forged,
    }, { traceId })).isError).not.toBe(true);
    expect((await registry.invoke('vision_annotated_capture', {
      workspaceId: 'workspace-a', capture: 'display', metadata: forged,
    }, { traceId })).isError).not.toBe(true);
    expect((await registry.invoke('health', {
      operation: 'check_tool', tool: 'shell', metadata: forged,
    }, { traceId })).isError).not.toBe(true);

    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const call of calls) {
      expect(call).toMatchObject({ input: { metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId } } });
    }
  });

  it('forces MCP command execution to return immediately and caps follow-up waits', async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
          return workspaceId === 'workspace-1'
            ? ok({ id: workspaceId, rootPath: process.cwd(), realRootPath: process.cwd() })
            : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
        },
      },
      capabilities: {
        async execute(tool, input): Promise<ReturnType<typeof ok>> {
          calls.push({ tool, input });
          return ok({ accepted: true });
        },
      },
    }, actor, { approvalExecutionPort: autoApprovalPort });
    const byName = new Map(registry.list().map((tool) => [tool.name, tool]));
    expect(byName.get('shell')?.description).toContain('ALWAYS forced to execution=background');
    expect(byName.get('shell')?.parse({ operation: 'run', executable: 'node', arguments: [] })).toMatchObject({ ok: true, value: { execution: 'background' } });
    expect(byName.get('wsl_exec')?.parse({ operation: 'run', workspaceId: 'workspace-1', executable: 'true', arguments: [] })).toMatchObject({ ok: true, value: { execution: 'background' } });
    await registry.invokeApproved('shell', { operation: 'run', executable: 'node', arguments: ['--version'], execution: 'foreground', userConfirmed: true }, 'ap-1');
    await registry.invoke('shell', { operation: 'wait', task_id: 'task-1', timeout_seconds: 60 });
    await registry.invokeApproved('wsl_exec', { operation: 'run', workspaceId: 'workspace-1', executable: 'true', arguments: [], execution: 'foreground', userConfirmed: true }, 'ap-2');
    await registry.invoke('wsl_exec', { operation: 'wait', workspaceId: 'workspace-1', task_id: 'task-2', timeout_seconds: 60 });
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ tool: 'shell', input: { operation: 'run', execution: 'background' } });
    expect(calls[1]).toMatchObject({ tool: 'shell', input: { operation: 'wait', timeout_seconds: 5 } });
    expect(calls[2]).toMatchObject({ tool: 'wsl_exec', input: { operation: 'run', execution: 'background' } });
    expect(calls[3]).toMatchObject({ tool: 'wsl_exec', input: { operation: 'wait', timeout_seconds: 5 } });
  });

  it('uses the live configured MCP poll window and clamps it to the supported 5-60 second range', async () => {
    const waits: number[] = [];
    let configured = 30;
    const registry = new ToolRegistry({
      runtimeTiming: (): { mcpPollWaitSeconds: number } => ({ mcpPollWaitSeconds: configured }),
      capabilities: {
        async execute(_tool, input): Promise<ReturnType<typeof ok>> {
          const request = input as { operation?: string; timeout_seconds?: number };
          if (request.operation === 'wait' && request.timeout_seconds !== undefined) waits.push(request.timeout_seconds);
          return ok({ accepted: true });
        },
      },
    }, actor);
    await registry.invoke('shell', { operation: 'wait', task_id: 'task-1', timeout_seconds: 60 });
    configured = 1;
    await registry.invoke('shell', { operation: 'wait', task_id: 'task-1', timeout_seconds: 60 });
    configured = 999;
    await registry.invoke('wsl_exec', { operation: 'wait', workspaceId: 'workspace-1', task_id: 'task-2', timeout_seconds: 60 });
    expect(waits).toEqual([30, 5, 60]);
    const shellDescription = registry.list().find((tool) => tool.name === 'shell')?.description ?? '';
    const wslDescription = registry.list().find((tool) => tool.name === 'wsl_exec')?.description ?? '';
    expect(wslDescription).toContain('cwd accepts either an absolute Windows workspace path or an absolute WSL path');
    for (const description of [shellDescription, wslDescription]) {
      expect(description).toContain('When the user requires babysitting until completion, keep using bounded waits');
      expect(description).toContain('do not report completion until the terminal result is inspected');
      expect(description).not.toContain('do not keep polling in the same chat turn');
    }
  });

  it('blocks dangerous capability execution under the safe profile before reaching the backend', async () => {
    let executed = false;
    const registry = new ToolRegistry({ capabilities: { async execute(): Promise<ReturnType<typeof ok>> { executed = true; return ok({ executed: true }); } } }, actor, {
      profileProvider: (): typeof permissionProfiles.safe => permissionProfiles.safe,
    });
    const response = await registry.invoke('dom_cdp', { action: 'type', tab_id: 'tab-1', parameters: { selector: 'input', text: 'unsafe' } });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(false);
  });

  it('uses action-level permission for mixed tools so Safe can read without allowing mutations', async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const registry = new ToolRegistry({ capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> { calls.push({ tool, input }); return ok({ executed: true }); } } }, actor, {
      profileProvider: (): typeof permissionProfiles.safe => permissionProfiles.safe,
    });
    const read = await registry.invoke('web_fetch', { url: 'https://example.com', method: 'GET' });
    expect(read.isError).not.toBe(true);
    await expect(registry.invoke('web_fetch', { url: 'https://example.com', method: 'POST', userConfirmed: true })).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } },
    });
    const clipboardRead = await registry.invoke('clipboard', { action: 'get_text' });
    expect(clipboardRead.isError).not.toBe(true);
    expect(calls.map((call) => call.tool)).toEqual(['web_fetch', 'clipboard']);
  });

  it('requires unified approval for ASK without overriding a profile DENY', async () => {
    const calls: string[] = [];
    const services: McpApplicationServices = {
      capabilities: { async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ executed: true }); } },
    };
    const balanced = new ToolRegistry(services, actor, {
      profileProvider: (): typeof permissionProfiles.balanced => permissionProfiles.balanced,
      approvalExecutionPort: autoApprovalPort,
    });
    const safe = new ToolRegistry(services, actor, {
      profileProvider: (): typeof permissionProfiles.safe => permissionProfiles.safe,
      approvalExecutionPort: autoApprovalPort,
    });
    await expect(balanced.invoke('web_fetch', { url: 'https://example.com/item/1', method: 'DELETE', userConfirmed: true })).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } },
    });
    const allowed = await balanced.invokeApproved('web_fetch', { url: 'https://example.com/item/1', method: 'DELETE', userConfirmed: true }, 'ap-1');
    expect(allowed.isError).not.toBe(true);
    await expect(safe.invokeApproved('web_fetch', { url: 'https://example.com/item/1', method: 'DELETE', userConfirmed: true }, 'ap-2')).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } },
    });
    expect(calls).toEqual(['web_fetch']);
  });

  it('rejects invalid workspace IDs, line ranges, oversized results, and process log queries at the schema boundary', async () => {
    const registry = new ToolRegistry({}, actor);
    await expect(registry.invoke('read_file', { workspaceId: '', path: 'src\\file.ts' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    await expect(registry.invoke('read_file', { workspaceId: 'workspace-1', path: 'src\\file.ts', startLine: 10, endLine: 2 })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    await expect(registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'x', maxResults: 501 })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    await expect(registry.invoke('process_logs', { workspaceId: 'workspace-1', processId: 'process-1', tailLines: 10001 })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
  });

  it('propagates the registry output budget into producers before result materialization', async () => {
    let observedBudget: unknown;
    const registry = new ToolRegistry({
      search: {
        async searchText(_actor, _workspaceId, request): Promise<ReturnType<typeof ok>> {
          observedBudget = request.resultBudget;
          return ok({ matches: [{ path: 'large.ts', line: 1, text: 'x'.repeat(2_000) }], truncated: false });
        },
        async searchFiles(): Promise<ReturnType<typeof ok>> { return ok({ paths: [], truncated: false }); },
      },
    }, actor, { maxToolResultBytes: 256 });

    const response = await registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'large' });

    expect(observedBudget).toMatchObject({
      maxTextBytes: 256,
      maxStructuredBytes: 256,
      maxBinaryBytes: 256,
      maxBase64Bytes: 256,
    });
    expect(JSON.parse(response.content[0]?.type === 'text' ? response.content[0].text : '{}'))
      .toMatchObject({ truncated: true, maxBytes: 256 });
  });

  it('marks read-only and destructive annotations accurately and excludes forbidden tools', () => {
    const registry = new ToolRegistry({}, actor);
    const byName = new Map(registry.list().map((tool) => [tool.name, tool]));
    expect(byName.get('read_file')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('delete_file')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get('git')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get('write_file')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('edit_file')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('list_recovery_items')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('list_checkpoints')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('restore_checkpoint')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get('skills_list')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('mcp_call')?.permission).toBe('DANGEROUS');
    expect(byName.get('tool_batch')?.permission).toBe('EXECUTE');
    expect(byName.get('tool_batch')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get('workspace_context')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('read_file_page')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(registry.list().some((tool) => ['run_shell', 'powershell', 'cmd', 'git_reset', 'git_clean', 'kill_pid'].includes(tool.name))).toBe(false);
  });

  it('maps application errors without exposing internal details', async () => {
    const services: McpApplicationServices = { file: { async readFile(): Promise<ReturnType<typeof err>> { return err(appError('INTERNAL_ERROR', 'internal stack must not escape', true)); } } };
    const response = await new ToolRegistry(services, actor).invoke('read_file', { workspaceId: 'workspace-1', path: 'src\\file.ts' });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'INTERNAL_ERROR', recoverable: true } } });
    expect(response.content[0]?.text).not.toContain('stack');
  });

  it('does not impose a default 90-second response cutoff on long-running tools', async () => {
    vi.useFakeTimers();
    const services: McpApplicationServices = { search: {
      async searchText() { await new Promise((resolve) => setTimeout(resolve, 95_000)); return ok({ matches: [], truncated: false }); },
      async searchFiles() { return ok({ paths: [], truncated: false }); },
    } };
    const registry = new ToolRegistry(services, actor);
    let settled = false;
    const pending = registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'slow-but-valid' });
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(90_001);
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    await expect(pending).resolves.toMatchObject({ structuredContent: { matches: [], truncated: false } });
  });

  it('returns a recoverable timeout before a slow tool can outlive the MCP response budget', async () => {
    let backendSettled = false;
    let abortObserved = false;
    let settleBackend: (() => void) | undefined;
    const services: McpApplicationServices = { search: {
      async searchText(_actor, _workspaceId, _request, signal) {
        return await new Promise<ReturnType<typeof ok>>((resolve) => {
          settleBackend = (): void => { backendSettled = true; resolve(ok({ matches: [], truncated: false })); };
          signal?.addEventListener('abort', () => { abortObserved = true; }, { once: true });
        });
      },
      async searchFiles() { return ok({ paths: [], truncated: false }); },
    } };
    const registry = new ToolRegistry(services, actor, { maxToolDurationMs: 10 });
    const response = await registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'slow' });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } } });
    expect(abortObserved).toBe(true);
    expect(backendSettled).toBe(false);
    settleBackend?.();
    await Promise.resolve();
    expect(backendSettled).toBe(true);
  });

  it('keeps admitted merge verification running after the client request is lost (#305)', async () => {
    let abortObserved = false;
    let verificationFinished = false;
    let finishRun: (() => void) | undefined;
    const run = vi.fn((_request: unknown, signal?: AbortSignal) => new Promise<ReturnType<typeof ok>>((resolve) => {
      signal?.addEventListener('abort', () => { abortObserved = true; }, { once: true });
      finishRun = (): void => {
        verificationFinished = true;
        resolve(ok({
          receiptRef: 'merge-verification:305@head:receipt',
          receipt: {},
          decision: { status: 'MERGE_ALLOWED', blockers: [] },
          sequence: 1,
        }));
      };
    }));
    const services = {
      mergePolicy: {
        async getByRepository() {
          return {
            repository: 'soulzerox/Unified-MPC-Server',
            defaultBranch: 'main',
            verificationMode: 'local_exact_head',
            requiredGates: [{ name: 'test', source: 'local_command' }],
            reviewPolicy: { required: true, acceptedOutcomes: ['clean_llm_review'] },
          };
        },
      },
      mergeVerificationRun: { run },
    } as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, { maxToolDurationMs: 10 });

    const response = await registry.invoke('merge_verification_run', {
      repository: 'soulzerox/Unified-MPC-Server',
      pullRequest: 305,
      workspaceId: 'workspace-1',
      review: { outcome: 'clean_llm_review', reviewId: 55 },
    });

    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(response.structuredContent).toMatchObject({
      error: { message: expect.stringContaining('continues') },
    });
    expect(abortObserved).toBe(false);
    expect(verificationFinished).toBe(false);

    finishRun?.();
    await Promise.resolve();
    expect(verificationFinished).toBe(true);
    expect(abortObserved).toBe(false);
  });

  it('aborts a timed-out invocation before allowing the next MCP call to succeed', async () => {
    let firstInvocationAborted = false;
    const services: McpApplicationServices = { search: {
      async searchText(_actor, _workspaceId, request, signal) {
        if (request.query === 'fast') return ok({ matches: [], truncated: false });
        return new Promise<ReturnType<typeof ok>>((resolve) => {
          signal?.addEventListener('abort', () => { firstInvocationAborted = true; resolve(ok({ matches: [], truncated: true })); }, { once: true });
        });
      },
      async searchFiles() { return ok({ paths: [], truncated: false }); },
    } };
    const registry = new ToolRegistry(services, actor, { maxToolDurationMs: 15 });
    await expect(registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'slow' })).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(firstInvocationAborted).toBe(true);
    const followUp = await registry.invoke('search_text', { workspaceId: 'workspace-1', query: 'fast' });
    expect(followUp.isError).not.toBe(true);
    expect(followUp.structuredContent).toMatchObject({ matches: [], truncated: false });
  });

  it('maps thrown application exceptions to INTERNAL_ERROR and sends redacted diagnostics', async () => {
    const diagnostics: unknown[] = [];
    const services: McpApplicationServices = { search: {
      async searchText(): Promise<never> { throw new Error('Authorization: Bearer secret-token'); },
      async searchFiles() { return ok({ paths: [], truncated: false }); },
    } };
    const response = await new ToolRegistry(services, actor, { diagnostic: (event: unknown): void => { diagnostics.push(event); } }).invoke('search_text', { workspaceId: 'workspace-1', query: 'needle' });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'INTERNAL_ERROR', message: 'Operation failed' } } });
    expect(response.content[0]?.text).not.toContain('secret-token');
    expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
    expect(diagnostics).toHaveLength(1);
  });

  it('records activity sink events for successful tool calls', async () => {
    const events: Array<{ phase: string; toolName: string; resultCode: string }> = [];
    const services: McpApplicationServices = { file: {
      async readFile() { return ok({ path: 'src\\file.ts', content: 'hello', truncated: false }); },
      async readFiles() { return ok({ files: [] }); },
      async writeFile() { return ok({ path: 'x' }); },
      async applyPatch() { return ok({ paths: [] }); },
      async moveFile() { return ok({ from: 'a', to: 'b' }); },
      async copyFile() { return ok({ sourcePath: 'a', destinationPath: 'b' }); },
      async deleteFile() { return ok({ path: 'x' }); },
    } };
    const response = await new ToolRegistry(services, actor, { activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push({ phase: event.phase, toolName: event.toolName, resultCode: event.resultCode }); } } }).invoke('read_file', { workspaceId: 'workspace-1', path: 'src\\file.ts' });
    expect(response.isError).not.toBe(true);
    expect(events).toEqual([
      { phase: 'started', toolName: 'read_file', resultCode: 'STARTED' },
      { phase: 'completed', toolName: 'read_file', resultCode: 'SUCCESS' },
    ]);
  });

  it('attributes shell cwd and task follow-ups to the matching registered workspace for activity logs', async () => {
    const events: ActivitySinkEvent[] = [];
    let taskSequence = 0;
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(): Promise<ReturnType<typeof err>> { return err(appError('WORKSPACE_NOT_FOUND', 'not used')); },
        async list(): Promise<ReturnType<typeof ok>> { return ok([
          { id: 'machine-root', displayName: 'E', rootPath: 'E:\\', realRootPath: 'E:\\' },
          { id: 'workspace-project', displayName: 'unified-mpc', rootPath: 'E:\\unified-mpc', realRootPath: 'E:\\unified-mpc' },
        ]); },
      },
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        expect(tool).toBe('shell');
        const request = input as { operation?: string; task_id?: string };
        if (request.operation === 'run') { taskSequence += 1; return ok({ task_id: `task-${taskSequence}`, state: 'running' }); }
        return ok({ task_id: request.task_id, state: 'completed', exit_code: 0 });
      } },
    }, actor, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
      approvalExecutionPort: autoApprovalPort,
    });
    await registry.invoke('shell', { operation: 'run', executable: 'node', arguments: ['--version'], cwd: 'E:\\unified-mpc\\packages\\mcp-server', userConfirmed: true });
    await registry.invoke('shell', { operation: 'wait', task_id: 'task-1' });
    await registry.invoke('shell', { operation: 'run', executable: 'node', arguments: ['--version'], cwd: 'C:\\outside', userConfirmed: true });
    expect(events[0]?.targetSummary).toBe('node --version');
    expect(events[2]?.targetSummary).toBe('node --version');
    expect(events.slice(0, 4).map((event) => ({ phase: event.phase, workspaceId: event.workspaceId }))).toEqual([
      { phase: 'started', workspaceId: 'workspace-project' },
      { phase: 'completed', workspaceId: 'workspace-project' },
      { phase: 'started', workspaceId: 'workspace-project' },
      { phase: 'completed', workspaceId: 'workspace-project' },
    ]);
    expect(events.slice(4).every((event) => event.workspaceId === undefined)).toBe(true);
  });

  it('executes tool_batch children through the registry and records each child activity', async () => {
    const events: Array<{ phase: string; toolName: string; resultCode: string }> = [];
    const registry = new ToolRegistry({ file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: `content:${input.path}`, truncated: false }); } } }, actor, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push({ phase: event.phase, toolName: event.toolName, resultCode: event.resultCode }); } },
    });
    const response = await registry.invoke('tool_batch', { parallel: true, calls: [
      { id: 'read-a', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'a.txt' } },
      { id: 'read-b', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'b.txt' } },
    ] });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ summary: { total: 2, succeeded: 2, failed: 0 } });
    expect(events.filter((event) => event.phase === 'started').map((event) => event.toolName)).toEqual(['tool_batch', 'read_file', 'read_file']);
    expect(events.filter((event) => event.phase === 'completed').map((event) => event.toolName).sort()).toEqual(['read_file', 'read_file', 'tool_batch']);
  });

  it('blocks a user-disabled tool_batch child before the child backend executes', async () => {
    let reads = 0;
    const snapshot = { version: 1 as const, generation: 1, overrides: { read_file: 'disabled' as const } };
    const registry = new ToolRegistry({
      file: { async readFile(): Promise<ReturnType<typeof ok>> { reads += 1; return ok({ path: 'file.txt', content: 'unexpected', truncated: false }); } },
    } as unknown as McpApplicationServices, actor, {
      toolAvailabilitySnapshotProvider: (): ReturnType<NonNullable<ToolRegistryOptions['toolAvailabilitySnapshotProvider']>> => snapshot,
    });
    const response = await registry.invoke('tool_batch', { calls: [
      { id: 'disabled-read', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'file.txt' } },
    ] });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ summary: { total: 1, succeeded: 0, failed: 1 }, results: [
      { id: 'disabled-read', status: 'failed' },
    ] });
    expect(reads).toBe(0);
  });

  it('keeps successful batch siblings when one child returns an MCP error', async () => {
    const registry = new ToolRegistry({ file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: 'ok', truncated: false }); } } }, actor);
    const response = await registry.invoke('tool_batch', { parallel: true, calls: [
      { id: 'good-a', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'a.txt' } },
      { id: 'bad', tool: 'does_not_exist', arguments: {} },
      { id: 'good-b', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'b.txt' } },
    ] });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ summary: { total: 3, succeeded: 2, failed: 1 }, results: [
      { id: 'good-a', status: 'succeeded' },
      { id: 'bad', status: 'failed', error: { code: 'INVALID_INPUT' } },
      { id: 'good-b', status: 'succeeded' },
    ] });
  });

  it('requires explicit confirmation before recoverable Git mutations reach the backend', async () => {
    let executed = 0;
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: autoApprovalPort,
    });
    const blocked = await registry.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] });
    expect(blocked).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(executed).toBe(0);
    const allowed = await registry.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'], userConfirmed: true }, 'ap-1');
    expect(allowed.isError).not.toBe(true);
    expect(executed).toBe(1);
  });

  it('executes an ASK mutation through invokeApproved only after the approval port spends the exact action (#19 phase 3)', async () => {
    let executed = 0;
    const spent: Array<{ approvalId: string; frozenAction: unknown; attempt: unknown }> = [];
    const port: ApprovalExecutionPort = {
      async executeApproved(approvalId: string, frozenAction: unknown, attempt: Parameters<ApprovalExecutionPort['executeApproved']>[2]): Promise<ApprovalExecutionResult> {
        spent.push({ approvalId, frozenAction, attempt });
        return { ok: true };
      },
    };
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: port,
    });

    const result = await registry.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] }, 'ap-1');
    expect(result.isError).not.toBe(true);
    expect(executed).toBe(1);
    expect(spent).toHaveLength(1);
    expect(spent[0]?.approvalId).toBe('ap-1');
    expect(spent[0]?.frozenAction).toMatchObject({ tool: 'git', input: { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] } });
    expect(spent[0]?.attempt).toMatchObject({
      principal: { kind: 'agent', id: 'client-1' },
      action: 'edit',
      resource: { kind: 'tool', id: 'git' },
      context: { workspaceId: 'workspace-1' },
    });
    expect((spent[0]?.attempt as { context: Record<string, unknown> }).context).not.toHaveProperty('goalId');
  });

  it('fails invokeApproved closed without a port and when the port refuses the spend (#19 phase 3)', async () => {
    let executed = 0;
    const git = { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } };
    const noPort = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
    });
    await expect(noPort.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] }, 'ap-1'))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(0);
    // Plain invoke fails closed naming the broker configuration; no chat/host fallback.
    await expect(noPort.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] }))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });

    const refusingPort: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: false, reason: 'fingerprint-mismatch' }; },
    };
    const refusing = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: refusingPort,
    });
    await expect(refusing.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] }, 'ap-1'))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(0);
  });

  it('builds the exact approval attempt scope deterministically (#19 phase 3)', () => {
    expect(buildToolApprovalAttempt({
      toolName: 'delete_file', mutationKind: 'delete', principalId: 'client-1', workspaceId: 'workspace-1',
    })).toEqual({
      principal: { kind: 'agent', id: 'client-1' },
      action: 'delete',
      resource: { kind: 'tool', id: 'delete_file' },
      context: { workspaceId: 'workspace-1' },
    });
    expect(buildToolApprovalAttempt({
      toolName: 'shell', mutationKind: 'opaque_mutation', principalId: 'client-1', workspaceId: 'workspace-1', goalId: 'goal-1', executionGeneration: 3,
    }).action).toBe('execute');
    expect(buildToolApprovalAttempt({
      toolName: 'shell', mutationKind: 'opaque_mutation', principalId: 'client-1', workspaceId: 'workspace-1', goalId: 'goal-1', executionGeneration: 3,
    }).context).toEqual({ workspaceId: 'workspace-1', goalId: 'goal-1', executionGeneration: 3 });
    // Blank principal stays blank (gate refuses malformed) — never a shared fallback identity.
    expect(buildToolApprovalAttempt({
      toolName: 'git', mutationKind: 'bounded_write', principalId: '', workspaceId: undefined,
    }).principal).toEqual({ kind: 'agent', id: '' });
  });

  it('leaves the approval unspent when no ASK/host substitution is required (#19 phase 3)', async () => {
    let executed = 0;
    let spends = 0;
    const port: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spends += 1; return { ok: true }; },
    };
    const git = { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } };
    const balanced = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: port,
    });
    // Read path is profile-ALLOW: executes with the approval untouched.
    const read = await balanced.invokeApproved('git', { workspaceId: 'workspace-1', args: ['status'] }, 'ap-1');
    expect(read.isError).not.toBe(true);
    expect(executed).toBe(1);
    expect(spends).toBe(0);

    const bypass = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      approvalExecutionPort: port,
    });
    const bypassed = await bypass.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] }, 'ap-1');
    expect(bypassed.isError).not.toBe(true);
    expect(executed).toBe(2);
    expect(spends).toBe(0);

    // Chat confirmation already given, but the balanced profile still prompts the
    // host for this mutation — invokeApproved substitutes that host prompt, so it spends.
    const confirmed = await balanced.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'], userConfirmed: true }, 'ap-1');
    expect(confirmed.isError).not.toBe(true);
    expect(executed).toBe(3);
    expect(spends).toBe(1);

    // Scoped-policy auto-approved destructive command: no prompt would fire, no spend.
    const scoped = new ToolRegistry({
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ ok: true }); } },
    }, actor, {
      destructivePolicyProvider: (): DestructiveAutoApprovalPolicy => ({ ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, shell_rm_unlink: true } }),
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-1', rootPath: path.resolve(tmpdir(), 'unified-mpc-policy-fixture') }),
      approvalExecutionPort: port,
    });
    const autoApproved = await scoped.invokeApproved('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'rm', arguments: ['src/old.tmp'] }, 'ap-1');
    expect(autoApproved.isError).not.toBe(true);
    expect(executed).toBe(4);
    expect(spends).toBe(1);
  });

  it('never substitutes a profile DENY or batch inheritance for an approval (#19 phase 3)', async () => {
    let deletes = 0;
    let spends = 0;
    const port: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spends += 1; return { ok: true }; },
    };
    const denied = new ToolRegistry({
      file: { async deleteFile(): Promise<ReturnType<typeof ok>> { deletes += 1; return ok(undefined); } } as McpApplicationServices['file'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.safe,
      approvalExecutionPort: port,
    });
    await expect(denied.invokeApproved('delete_file', { workspaceId: 'workspace-1', path: 'tmp.txt' }, 'ap-1'))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(0);
    expect(spends).toBe(0);

    let reads = 0;
    const batch = new ToolRegistry({
      file: { async readFile(input): Promise<ReturnType<typeof ok>> { reads += 1; return ok({ path: input.path, content: 'ok', truncated: false }); } },
    }, actor, { approvalExecutionPort: port });
    const batched = await batch.invokeApproved('tool_batch', { calls: [
      { id: 'a', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'a.txt' } },
    ] }, 'ap-1');
    expect(batched.isError).not.toBe(true);
    expect(reads).toBe(1);
    expect(spends).toBe(0);
  });

  it('executes an approved batch manifest ASK child when only the execution port is configured', async () => {
    let executed = 0;
    let spends = 0;
    const port: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spends += 1; return { ok: true }; },
    };
    const registry = new ToolRegistry({
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ ok: true }); } },
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath: path.resolve(tmpdir(), 'unified-mpc-policy-fixture') }),
      approvalExecutionPort: port,
    });
    const response = await registry.invokeApproved('tool_batch', {
      calls: [{
        id: 'run',
        tool: 'shell',
        arguments: { workspaceId: 'workspace-1', operation: 'run', executable: 'node', arguments: ['-e', 'process.exit(0)'] },
      }],
    }, 'ap-1');
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ summary: { total: 1, succeeded: 1, failed: 0, skipped: 0 } });
    expect(executed).toBe(1);
    expect(spends).toBe(1);
  });

  it('creates a pending approval on ASK and spends it exactly once through the real service (#19 phase 3)', async () => {
    const store = new (class implements ApprovalRequestStorePort {
      private readonly records = new Map<string, StoredApprovalRequest>();
      public async createPending(record: ApprovalRequestRecord): Promise<boolean> {
        if (this.records.has(record.id)) return false;
        this.records.set(record.id, { ...record, state: 'pending', decidedAt: null, consumedAt: null });
        return true;
      }
      public async getById(id: string): Promise<StoredApprovalRequest | null> { return this.records.get(id) ?? null; }
      public async decide(id: string, decision: 'approved' | 'denied', now: number): Promise<boolean> {
        const record = this.records.get(id);
        if (record === undefined || record.state !== 'pending' || record.expiresAt <= now) return false;
        this.records.set(id, { ...record, state: decision, decidedAt: now });
        return true;
      }
      public async cancel(workspaceId: string, id: string, now: number): Promise<boolean> {
        const record = this.records.get(id);
        if (record === undefined || record.workspaceId !== workspaceId || record.consumedAt !== null) return false;
        if (record.state !== 'approved' && !(record.state === 'pending' && record.expiresAt > now)) return false;
        this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
        return true;
      }
      public async cancelForGoal(workspaceId: string, goalId: string, now: number): Promise<readonly string[]> {
        const cancelled: string[] = [];
        for (const [id, record] of this.records) {
          if (record.workspaceId !== workspaceId || record.goalId !== goalId || record.consumedAt !== null) continue;
          if (record.state !== 'approved' && !(record.state === 'pending' && record.expiresAt > now)) continue;
          this.records.set(id, { ...record, state: 'cancelled', decidedAt: record.decidedAt ?? now });
          cancelled.push(id);
        }
        return cancelled;
      }
      public async consume(id: string, actionFingerprint: string, now: number): Promise<boolean> {
        const record = this.records.get(id);
        if (record === undefined || record.state !== 'approved' || record.consumedAt !== null || record.expiresAt <= now || record.actionFingerprint !== actionFingerprint) return false;
        this.records.set(id, { ...record, state: 'consumed', consumedAt: now });
        return true;
      }
      public async expirePending(workspaceId: string, now: number): Promise<readonly string[]> {
        const swept: string[] = [];
        for (const [id, record] of this.records) {
          if (record.workspaceId === workspaceId && record.state === 'pending' && record.expiresAt <= now) {
            this.records.set(id, { ...record, state: 'expired' });
            swept.push(id);
          }
        }
        return swept;
      }
      public async listPendingIds(workspaceId: string): Promise<readonly string[]> {
        return [...this.records.values()]
          .filter((record) => record.workspaceId === workspaceId && record.state === 'pending')
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((record) => record.id);
      }
    })();
    const service = new ApprovalRequestService(store);
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-phase3-'));
    initGitRepo(rootPath);
    let executed = 0;
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalExecutionPort: service,
      approvalRequestCreationPort: service,
    });
    const exactInput = { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] };

    const pending = await registry.invoke('git', exactInput);
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(executed).toBe(0);
    const details = (pending.structuredContent as { error: { details?: { approval?: { approvalId: unknown; actionFingerprint: unknown; tool: unknown; category: unknown } } } }).error.details?.approval;
    expect(details).toMatchObject({ tool: 'git', category: 'BOUNDED_MUTATION' });
    expect(details?.actionFingerprint).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
    const approvalId = details?.approvalId;
    expect(typeof approvalId).toBe('string');
    if (typeof approvalId !== 'string') return;

    const stored = await store.getById(approvalId);
    expect(stored?.state).toBe('pending');
    expect(JSON.parse(stored!.frozenActionJson)).toMatchObject({ tool: 'git', input: exactInput });
    expect(JSON.parse(stored!.scopeJson)).toMatchObject({
      principal: { kind: 'agent', id: 'client-1' }, action: 'edit', resource: { kind: 'tool', id: 'git' }, context: { workspaceId: 'workspace-1' },
    });
    expect(stored!.effectSummary.length).toBeGreaterThan(0);
    expect(stored!.consequenceSummary.length).toBeGreaterThan(0);
    expect(stored!.declineEffect.length).toBeGreaterThan(0);

    // Not decided yet: spend refuses and consumes nothing.
    await expect(registry.invokeApproved('git', exactInput, approvalId))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(0);

    expect(await service.decideApproval(approvalId, 'approved', Date.now())).toBe(true);

    // Mutated action after approval: fingerprint mismatch, still unconsumed.
    await expect(registry.invokeApproved('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/other.ts'] }, approvalId))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(0);

    const spent = await registry.invokeApproved('git', exactInput, approvalId);
    expect(spent.isError).not.toBe(true);
    expect(executed).toBe(1);

    // Single-use: replay refuses.
    await expect(registry.invokeApproved('git', exactInput, approvalId))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toBe(1);
  });

  it('refuses a spent approval whose generation differs from the fence-admitted one, without running the handler (#19)', async () => {
    let executed = 0;
    let spends = 0;
    const end = vi.fn(async (): Promise<void> => undefined);
    const port: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spends += 1; return { ok: true }; },
    };
    const registry = new ToolRegistry({
      git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } },
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        // The fence admits a generation the caller lease did not name: the spent
        // frozen action and the admitted execution must not disagree.
        begin: async () => ok({ goalId: 'goal-1', leaseGeneration: 4 }),
        heartbeat: async () => undefined,
        end,
        observe: async () => ({ trustworthy: true, observedAt: '2026-10-02T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: port,
    });

    const refused = await registry.invokeApproved('git', {
      workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'],
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 3 },
    }, 'ap-1');
    expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(JSON.stringify(refused.structuredContent)).toContain('does not match the admitted goal generation');
    expect(executed).toBe(0);
    // Spent before the fence admitted, and the spend is not refunded: the
    // approval is gone and a retry needs a fresh one.
    expect(spends).toBe(1);
    expect(end).toHaveBeenCalled();
  });

  it('does not refund an approval when the fence refuses after the spend (#19)', async () => {
    let executed = 0;
    let spends = 0;
    const port: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spends += 1; return { ok: true }; },
    };
    const registry = new ToolRegistry({
      git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } },
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        begin: async () => err(appError('WORKSPACE_ADMISSION_STALE', 'WORKSPACE_ADMISSION_STALE: workspace HEAD changed', true)),
        heartbeat: async () => undefined,
        end: async () => undefined,
        observe: async () => ({ trustworthy: true, observedAt: '2026-10-02T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: port,
    });

    await expect(registry.invokeApproved('git', {
      workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'],
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7 },
    }, 'ap-1')).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: 'WORKSPACE_ADMISSION_STALE' } },
    });
    expect(executed).toBe(0);
    // Fail closed, never silent replay: the grant stays burned.
    expect(spends).toBe(1);
  });

  it('derives the approval blast radius from the request-named paths (#19 phase 4)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-blast-fixture-'));
    initGitRepo(rootPath);
    const created: CreateApprovalRequestInput[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'a'.repeat(64)}` };
      },
    };
    const registry = new ToolRegistry({
      file: { async deleteFile(): Promise<ReturnType<typeof ok>> { return ok(undefined); } } as McpApplicationServices['file'],
      git: { async run(): Promise<ReturnType<typeof ok>> { return ok({ exitCode: 0, stdout: '', stderr: '' }); } } as McpApplicationServices['git'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: port,
    });

    const inside = path.join(rootPath, 'notes.md');
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const pending = await registry.invoke('delete_file', { workspaceId: 'workspace-1', path: inside }, { traceId });
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    const expected = [`${inside} (inside workspace)`];
    expect(created[0]?.blastRadius).toEqual(expected);
    expect(created[0]?.traceId).toBe(traceId);
    const details = (pending.structuredContent as { error: { details?: { approval?: { blastRadius?: unknown } } } }).error.details?.approval;
    expect(details).toMatchObject({ blastRadius: expected });

    // A Git request reports the concrete Git scope instead of an invented path.
    const destructive = await registry.invoke('git', { workspaceId: 'workspace-1', args: ['clean', '-fd'] });
    expect(destructive).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(2);
    expect(created[1]?.blastRadius).toEqual(expect.arrayContaining([
      expect.stringContaining('Git operation: `clean`'),
      expect.stringContaining('uncommitted changes can be lost; remote state not affected'),
    ]));
    const gitDetails = (destructive.structuredContent as { error: { details?: { approval?: { blastRadius?: readonly string[] } } } }).error.details?.approval;
    expect(gitDetails?.blastRadius?.some((entry) => entry.includes('Git operation: `clean`'))).toBe(true);
  });

  it('forwards bounded invocation trace ids into approval Git facts (#136)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-approval-trace-'));
    try {
      const target = path.join(rootPath, 'notes.md');
      await writeFile(target, 'hello', 'utf8');
      const created: CreateApprovalRequestInput[] = [];
      const port: ApprovalRequestCreationPort = {
        async requestApproval(input): Promise<CreatedApprovalRequest> {
          created.push(input);
          return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      };
      const statusTraceIds: Array<string | undefined> = [];
      const runTraceIds: Array<string | undefined> = [];
      const git = {
        async status(_actor: unknown, _workspaceId: string, _signal?: AbortSignal, traceId?: string): Promise<ReturnType<typeof ok>> {
          statusTraceIds.push(traceId);
          return ok({ entries: [] });
        },
        async run(_actor: unknown, request: { args?: readonly string[]; traceId?: string }): Promise<ReturnType<typeof ok>> {
          runTraceIds.push(request.traceId);
          return ok({ exitCode: 1, stdout: '', stderr: '' });
        },
      } as unknown as McpApplicationServices['git'];
      const registry = new ToolRegistry({
        file: { async deleteFile(): Promise<ReturnType<typeof ok>> { return ok(undefined); } } as McpApplicationServices['file'],
        git,
      }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.full,
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-1', rootPath }),
        approvalExecutionPort: autoApprovalPort,
        approvalRequestCreationPort: port,
      });
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const input = { workspaceId: 'workspace-1', path: target };

      await expect(registry.invoke('delete_file', input, { traceId })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
      await expect(registry.invoke('delete_file', input, { traceId: 'not-a-trace-id' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
      await expect(registry.invoke('delete_file', input)).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });

      expect(created).toHaveLength(3);
      expect(statusTraceIds[0]).toBe(traceId);
      expect(statusTraceIds.slice(1).every((id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id))).toBe(true);
      expect(new Set(statusTraceIds).size).toBe(3);
      expect(runTraceIds).toEqual(statusTraceIds);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('resolves ambiguous git checkout refs before approval category creation (#19)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-checkout-ref-fixture-'));
    initGitRepo(rootPath);
    const created: CreateApprovalRequestInput[] = [];
    const gitCalls: string[][] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'a'.repeat(64)}` };
      },
    };
    const git = {
      async run(_actor: unknown, request: { args?: readonly string[] }): Promise<ReturnType<typeof ok>> {
        const args = [...(request.args ?? [])];
        gitCalls.push(args);
        if (args[0] === 'rev-parse') {
          return ok({ exitCode: args.at(-1) === 'main^{commit}' ? 0 : 1, stdout: '', stderr: '' });
        }
        return ok({ exitCode: 0, stdout: '', stderr: '' });
      },
    } as unknown as McpApplicationServices['git'];
    let executions = 0;
    const registry = new ToolRegistry({
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { executions += 1; return ok({ accepted: true }); } },
      git,
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: port,
    });

    const resolved = await registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'git', arguments: ['checkout', 'main'] });
    expect(resolved).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    expect(created[0]?.category).toBe('BOUNDED_MUTATION');
    expect((created[0]?.blastRadius ?? []).join('\n')).toContain('conflicting uncommitted changes block the checkout');
    expect((created[0]?.blastRadius ?? []).join('\n')).not.toContain('uncommitted changes can be lost');
    expect(gitCalls).toEqual([['rev-parse', '--verify', '--quiet', 'main^{commit}']]);

    const unresolved = await registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'git', arguments: ['checkout', 'README'] });
    expect(unresolved).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(2);
    expect(created[1]?.category).toBe('DESTRUCTIVE_GIT');
    expect((created[1]?.blastRadius ?? []).join('\n')).toContain('uncommitted changes can be lost');
    expect(gitCalls).toEqual([
      ['rev-parse', '--verify', '--quiet', 'main^{commit}'],
      ['rev-parse', '--verify', '--quiet', 'README^{commit}'],
    ]);
    expect(executions).toBe(0);
  });

  it('resolves ambiguous git checkout refs for governed batch children before approval analysis (#19)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-batch-checkout-ref-fixture-'));
    initGitRepo(rootPath);
    const created: CreateApprovalRequestInput[] = [];
    const gitCalls: string[][] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'a'.repeat(64)}` };
      },
    };
    const git = {
      async run(_actor: unknown, request: { args?: readonly string[] }): Promise<ReturnType<typeof ok>> {
        const args = [...(request.args ?? [])];
        gitCalls.push(args);
        if (args[0] === 'rev-parse') {
          return ok({ exitCode: args.at(-1) === 'main^{commit}' ? 0 : 1, stdout: '', stderr: '' });
        }
        return ok({ exitCode: 0, stdout: '', stderr: '' });
      },
    } as unknown as McpApplicationServices['git'];
    let executions = 0;
    const registry = new ToolRegistry({
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { executions += 1; return ok({ accepted: true }); } },
      git,
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: port,
    });

    const resolved = await registry.invoke('tool_batch', { calls: [
      { id: 'checkout', tool: 'shell', arguments: {
        workspaceId: 'workspace-1', operation: 'run', executable: 'git', arguments: ['checkout', 'main'],
      } },
    ] });
    expect(resolved).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    expect(created[0]?.category).toBe('BOUNDED_MUTATION');
    expect(gitCalls).toEqual([['rev-parse', '--verify', '--quiet', 'main^{commit}']]);
    expect(executions).toBe(0);
  });

  it('forwards bounded invocation trace ids into checkout ref resolution (#136)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-checkout-trace-'));
    try {
      initGitRepo(rootPath);
      const runTraceIds: Array<string | undefined> = [];
      const git = {
        async run(_actor: unknown, request: { traceId?: string }): Promise<ReturnType<typeof ok>> {
          runTraceIds.push(request.traceId);
          return ok({ exitCode: 0, stdout: '', stderr: '' });
        },
      } as unknown as McpApplicationServices['git'];
      const registry = new ToolRegistry({
        capabilities: { async execute(): Promise<ReturnType<typeof ok>> { return ok({ accepted: true }); } },
        git,
      }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.balanced,
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
        approvalExecutionPort: autoApprovalPort,
        approvalRequestCreationPort: { async requestApproval(): Promise<null> { return null; } },
      });
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const checkout = (): Record<string, unknown> => ({
        workspaceId: 'workspace-1',
        operation: 'run',
        executable: 'git',
        arguments: ['checkout', 'main'],
      });

      await registry.invoke('shell', checkout(), { traceId });
      await registry.invoke('shell', checkout(), { traceId: 'not-a-trace-id' });
      await registry.invoke('shell', checkout());
      await registry.invoke('tool_batch', { calls: [{ id: 'checkout', tool: 'shell', arguments: checkout() }] }, { traceId });

      expect(runTraceIds).toHaveLength(4);
      expect(runTraceIds[0]).toBe(traceId);
      expect(runTraceIds[3]).toBe(traceId);
      expect(runTraceIds.slice(1).every((id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id))).toBe(true);
      expect(runTraceIds[1]).not.toBe('not-a-trace-id');
      expect(new Set(runTraceIds).size).toBe(3);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('fails closed when approval creation is refused and keeps the legacy flow without a creation port (#19 phase 3)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-refusal-fixture-'));
    initGitRepo(rootPath);
    const scope = async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath });
    let executed = 0;
    const git = { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } };
    const refusingPort: ApprovalRequestCreationPort = {
      async requestApproval(): Promise<null> { return null; },
    };
    const refusing = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: scope,
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: refusingPort,
    });
    const refused = await refusing.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] });
    expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(JSON.stringify(refused.structuredContent)).toContain('could not be created');
    expect(executed).toBe(0);

    const throwingPort: ApprovalRequestCreationPort = {
      async requestApproval(): Promise<never> { throw new Error('store exploded'); },
    };
    const throwing = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: scope,
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: throwingPort,
    });
    const thrown = await throwing.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] });
    expect(thrown).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(JSON.stringify(thrown.structuredContent)).toContain('could not be created');
    expect(JSON.stringify(thrown.structuredContent)).not.toContain('store exploded');
    expect(executed).toBe(0);

    const legacy = new ToolRegistry({ git }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
    });
    const legacyResponse = await legacy.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'] });
    expect(legacyResponse).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(JSON.stringify(legacyResponse.structuredContent)).toContain('UNIFIED_MPC_APPROVAL_BROKER_SOCKET');
    expect((legacyResponse.structuredContent as { error: Record<string, unknown> }).error).not.toHaveProperty('details');
    expect(executed).toBe(0);
    expect(buildToolApprovalRiskCategory('opaque_mutation')).toBe('UNKNOWN_HIGH_RISK');
    expect(buildToolApprovalRiskCategory('delete')).toBe('DESTRUCTIVE_FILE');
  });

  it('creates exactly one manifest request for a governed batch and never per-child records (#19 phase 3)', async () => {
    let executed = 0;
    let creations = 0;
    const countingPort: ApprovalRequestCreationPort = {
      async requestApproval(): Promise<null> { creations += 1; return null; },
    };
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      // Create-side binding resolves the child's explicit command workspaceId
      // from canonical truth, so the fixture must register it as active.
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath: '/tmp/project-directory' }),
      // No host authority: outer governed batch must use the creation port
      // (one manifest request), never a per-child request.
      approvalRequestCreationPort: countingPort,
    });
    const batched = await registry.invoke('tool_batch', { calls: [
      { id: 'mut', tool: 'shell', arguments: { workspaceId: 'workspace-1', operation: 'run', executable: 'node', arguments: ['-e', 'process.exit(0)'] } },
    ] });
    expect(batched).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(JSON.stringify(batched.structuredContent)).toContain('could not be created for this batch manifest');
    expect(creations).toBe(1);
    expect(executed).toBe(0);
  });

  it('keeps a rooted failure for recursive batch subcalls without a creation port (#19 phase 3)', async () => {
    let executed = 0;
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      // Full profile makes the DANGEROUS subcall an ordinary profile ALLOW;
      // only the always-confirm rule keeps it interactive, which a suppressed
      // subcall must not lose.
      profileProvider: (): PermissionProfile => permissionProfiles.full,
    });
    const batched = await registry.invoke('tool_batch', { calls: [
      { id: 'destructive', tool: 'git', arguments: { workspaceId: 'workspace-1', args: ['clean', '-fd'] } },
    ] });
    expect(batched.isError).not.toBe(true);
    expect(batched.structuredContent).toMatchObject({ results: [
      { id: 'destructive', status: 'failed', error: { code: 'PERMISSION_REQUIRED' } },
    ] });
    expect(JSON.stringify(batched.structuredContent)).toContain('only an exact batch manifest grant can supply');
    expect(executed).toBe(0);
  });

  it('requires unified approval creation even when the caller already confirmed explicitly (#19 phase 3)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-explicit-confirm-fixture-'));
    initGitRepo(rootPath);
    let executed = 0;
    let creations = 0;
    const port: ApprovalRequestCreationPort = {
      async requestApproval(): Promise<CreatedApprovalRequest> {
        creations += 1;
        return { approvalId: 'ap-explicit-confirm', actionFingerprint: `sha256:${'a'.repeat(64)}` };
      },
    };
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: port,
    });
    const confirmed = await registry.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'], userConfirmed: true });
    expect(confirmed).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(executed).toBe(0);
    expect(creations).toBe(1);
  });

  it('spends the unified approval on invokeApproved even when the retry repeats userConfirmed: true (#19 phase 3)', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-explicit-confirm-spend-fixture-'));
    let creations = 0;
    const spends: string[] = [];
    const executed: string[] = [];
    const input = { workspaceId: 'workspace-1', path: 'note.txt', content: 'x', userConfirmed: true };
    const registry = new ToolRegistry({
      file: {
        async writeFile(): Promise<ReturnType<typeof ok>> {
          executed.push('approved');
          return ok({ path: 'note.txt', bytesWritten: 1 });
        },
      },
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.safe,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalRequestCreationPort: {
        async requestApproval(): Promise<CreatedApprovalRequest> {
          creations += 1;
          return { approvalId: 'ap-explicit-confirm', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      },
      approvalExecutionPort: {
        async executeApproved(approvalId: string): Promise<ApprovalExecutionResult> {
          spends.push(approvalId);
          return { ok: true };
        },
      },
    });

    const pending = await registry.invoke('write_file', input);
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(creations).toBe(1);
    expect(spends).toEqual([]);
    expect(executed).toEqual([]);

    const spent = await registry.invokeApproved('write_file', input, 'ap-explicit-confirm');
    expect(spent.isError).not.toBe(true);
    expect(spends).toEqual(['ap-explicit-confirm']);
    expect(executed).toEqual(['approved']);

    const refusing = new ToolRegistry({
      file: {
        async writeFile(): Promise<ReturnType<typeof ok>> {
          executed.push('refused');
          return ok({ path: 'note.txt', bytesWritten: 1 });
        },
      },
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.safe,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath }),
      approvalRequestCreationPort: {
        async requestApproval(): Promise<CreatedApprovalRequest> {
          return { approvalId: 'ap-never-created', actionFingerprint: `sha256:${'b'.repeat(64)}` };
        },
      },
      approvalExecutionPort: {
        async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: false, reason: 'not-found' }; },
      },
    });
    await expect(refusing.invokeApproved('write_file', input, 'unknown-approval'))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(executed).toEqual(['approved']);
  });

  it('never creates an approval when the profile denies the tool (#19 phase 3)', async () => {
    let executed = 0;
    let creations = 0;
    const port: ApprovalRequestCreationPort = {
      async requestApproval(): Promise<null> { creations += 1; return null; },
    };
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.safe,
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: port,
    });
    const denied = await registry.invoke('git', { workspaceId: 'workspace-1', args: ['clean', '-fd'] });
    expect(denied).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(creations).toBe(0);
    expect(executed).toBe(0);
  });

  it('allows only scoped delete_file to bypass chat confirmation when the AI delete policy is enabled', async () => {
    let deletes = 0;
    const registry = new ToolRegistry({
      file: { async deleteFile(): Promise<ReturnType<typeof ok>> { deletes += 1; return ok(undefined); } } as McpApplicationServices['file'],
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { return ok({ ok: true }); } },
    }, actor, {
      allowAiDeleteProvider: (): boolean => true,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-1', rootPath: path.resolve(tmpdir(), 'unified-mpc-policy-fixture') }),
    });
    const deleted = await registry.invoke('delete_file', { workspaceId: 'workspace-1', path: 'tmp.txt' });
    expect(deleted.isError).not.toBe(true);
    expect(deletes).toBe(1);
    await expect(registry.invoke('shell', { operation: 'run', executable: 'rm', arguments: ['tmp.txt'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
  });

  it('auto-approves enabled exact scoped destructive command families but keeps broad or escaped forms interactive', async () => {
    const capabilityInputs: unknown[] = [];
    const capabilityAuthorizations: unknown[] = [];
    let gitRuns = 0;
    const registry = new ToolRegistry({
      capabilities: { async execute(_tool, input, _signal, authorization): Promise<ReturnType<typeof ok>> { capabilityInputs.push(input); capabilityAuthorizations.push(authorization); return ok({ ok: true }); } },
      git: { async run(): Promise<ReturnType<typeof ok>> { gitRuns += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } as McpApplicationServices['git'],
    }, actor, {
      destructivePolicyProvider: (): DestructiveAutoApprovalPolicy => ({ ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, git_rm: true, shell_rm_unlink: true } }),
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-1', rootPath: path.resolve(tmpdir(), 'unified-mpc-policy-fixture') }),
    });

    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['rm', '--', 'src/old.ts'] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'rm', arguments: ['src/old.tmp'] })).resolves.not.toMatchObject({ isError: true });
    expect(gitRuns).toBe(1);
    expect(capabilityInputs).toHaveLength(1);
    expect(capabilityInputs[0]).not.toMatchObject({ userConfirmed: true });
    expect(capabilityAuthorizations[0]).toMatchObject({ applicationApproved: true, source: 'scoped_policy' });

    await expect(registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'rm', arguments: [path.join('..', 'outside.tmp')] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'rm', arguments: ['-rf', 'src'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['clean', '-fd'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(gitRuns).toBe(1);
    expect(capabilityInputs).toHaveLength(1);
  });

  it('binds mutation authority to the host active workspace instead of request workspaceId', async () => {
    const rootPath = path.resolve(tmpdir(), 'unified-mpc-policy-fixture');
    let deletes = 0;
    let projectStarts = 0;
    const registry = new ToolRegistry({
      file: { async deleteFile(): Promise<ReturnType<typeof ok>> { deletes += 1; return ok(undefined); } } as McpApplicationServices['file'],
      process: { async startProjectCommand(): Promise<ReturnType<typeof ok>> { projectStarts += 1; return ok({ processId: 'process-1', executable: 'pnpm', args: ['test'], cwd: rootPath, state: 'running', startedAt: new Date(0).toISOString() }); } } as McpApplicationServices['process'],
    }, actor, {
      destructivePolicyProvider: (): DestructiveAutoApprovalPolicy => ({ ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, delete_file: true } }),
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath }),
    });
    const deletedA = await registry.invoke('delete_file', { workspaceId: 'workspace-a', path: 'tmp-a.txt' });
    expect(deletedA.isError).not.toBe(true);
    expect(deletes).toBe(1);
    await expect(registry.invoke('delete_file', { workspaceId: 'workspace-b', path: 'tmp-b.txt', userConfirmed: true })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    await expect(registry.invoke('delete_file', { path: 'no-workspace.txt' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    await expect(registry.invoke('project_test', { workspaceId: 'workspace-b', userConfirmed: true })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(deletes).toBe(1);
    expect(projectStarts).toBe(0);
  });

  it('allows registered Active Project selection controls to target an inactive workspace without widening ordinary mutation scope', async () => {
    const selectionCalls: string[] = [];
    let writes = 0;
    const selectionSnapshot = { primaryWorkspaceId: 'workspace-a', activeWorkspaceIds: ['workspace-a'] };
    const services = {
      workspaceSelection: {
        async list() { return ok(selectionSnapshot); },
        async activate(workspaceId: string) {
          selectionCalls.push(`activate:${workspaceId}`);
          return workspaceId === 'workspace-b'
            ? ok({ primaryWorkspaceId: 'workspace-a', activeWorkspaceIds: ['workspace-a', 'workspace-b'] })
            : err(appError('WORKSPACE_NOT_FOUND', 'Workspace is not a registered project', true));
        },
        async deactivate(workspaceId: string) {
          selectionCalls.push(`deactivate:${workspaceId}`);
          return workspaceId === 'workspace-b'
            ? ok(selectionSnapshot)
            : err(appError('WORKSPACE_NOT_FOUND', 'Workspace is not a registered project', true));
        },
        async setPrimary(workspaceId: string) {
          selectionCalls.push(`setPrimary:${workspaceId}`);
          return workspaceId === 'workspace-b'
            ? ok({ primaryWorkspaceId: 'workspace-b', activeWorkspaceIds: ['workspace-b', 'workspace-a'] })
            : err(appError('WORKSPACE_NOT_FOUND', 'Workspace is not a registered project', true));
        },
      },
      file: {
        async writeFile() { writes += 1; return ok({ path: 'note.txt', bytesWritten: 1 }); },
      },
    } as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => [
        { workspaceId: 'workspace-a', rootPath: '/projects/a' },
      ],
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
    });

    for (const toolName of ['workspace_activate', 'workspace_deactivate', 'workspace_set_primary'] as const) {
      await expect(registry.invoke(toolName, { workspaceId: 'workspace-b' }))
        .resolves.not.toMatchObject({ isError: true });
    }
    await expect(registry.invoke('workspace_activate', { workspaceId: 'missing', userConfirmed: true }))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'WORKSPACE_NOT_FOUND' } } });
    await expect(registry.invoke('write_file', { workspaceId: 'workspace-b', path: 'note.txt', content: 'x', userConfirmed: true }))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });

    expect(selectionCalls).toEqual(['activate:workspace-b', 'deactivate:workspace-b', 'setPrimary:workspace-b', 'activate:missing']);
    expect(writes).toBe(0);
  });

  it('routes absolute file, database, and command targets to any matching member of the active workspace set', async () => {
    const rawRootA = await mkdtemp(path.join(tmpdir(), 'unified-mpc-active-a-'));
    const rawRootB = await mkdtemp(path.join(tmpdir(), 'unified-mpc-active-b-'));
    const rootA = await realpath(rawRootA);
    const rootB = await realpath(rawRootB);
    try {
      const databasePath = path.join(rootB, 'state.sqlite');
      const database = new DatabaseSync(databasePath);
      database.exec("CREATE TABLE probe (value TEXT NOT NULL); INSERT INTO probe (value) VALUES ('ok');");
      database.close();

      const fileWrites: Array<{ workspaceId: string | undefined; path: string }> = [];
      const capabilityCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];
      const services = {
        workspaceInfo: {
          info: async (_actor: unknown, workspaceId: string) => {
            if (workspaceId === 'workspace-a') return ok({ id: workspaceId, realRootPath: rootA, rootPath: rootA });
            if (workspaceId === 'workspace-b') return ok({ id: workspaceId, realRootPath: rootB, rootPath: rootB });
            return err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
          },
        },
        file: {
          async writeFile(_actor: unknown, workspaceId: string | undefined, request: { path: string }): Promise<ReturnType<typeof ok>> {
            fileWrites.push({ workspaceId, path: request.path });
            return ok({ path: request.path, bytesWritten: 1 });
          },
        } as McpApplicationServices['file'],
        capabilities: {
          async execute(tool: string, input: unknown): Promise<ReturnType<typeof ok>> {
            capabilityCalls.push({ tool, input: input as Record<string, unknown> });
            return ok({ accepted: true });
          },
        },
      } as unknown as McpApplicationServices;
      const registry = new ToolRegistry(services, actor, {
        activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => [
          { workspaceId: 'workspace-a', rootPath: rootA },
          { workspaceId: 'workspace-b', rootPath: rootB },
        ],
        approvalExecutionPort: autoApprovalPort,
      });

      const absoluteFile = path.join(rootB, 'note.txt');
      const write = await registry.invoke('write_file', { workspaceId: 'workspace-a', path: absoluteFile, content: 'x' });
      expect(write.isError).not.toBe(true);
      expect(fileWrites).toEqual([{ workspaceId: 'workspace-b', path: absoluteFile }]);

      const queried = await registry.invoke('db_query', {
        workspaceId: 'workspace-a',
        target: databasePath,
        sql: 'SELECT value FROM probe',
      });
      expect(queried).toMatchObject({ structuredContent: { result: [{ value: 'ok' }] } });

      const command = await registry.invoke('shell', {
        workspaceId: 'workspace-a',
        operation: 'run',
        executable: 'node.exe',
        arguments: ['--version'],
        cwd: rootB,
      });
      expect(command).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
      });
      expect(capabilityCalls).toHaveLength(0);
    } finally {
      await Promise.all([rm(rootA, { recursive: true, force: true }), rm(rootB, { recursive: true, force: true })]);
    }
  });

  it('routes a path spelled with the canonical real root to its active workspace', async () => {
    const realRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'unified-mpc-real-')));
    const aliasParent = await mkdtemp(path.join(tmpdir(), 'unified-mpc-alias-'));
    const aliasRoot = path.join(aliasParent, 'alias');
    const nestedRoot = path.join(realRoot, 'nested');
    await symlink(realRoot, aliasRoot, 'dir');
    await mkdir(nestedRoot);
    try {
      const fileWrites: Array<{ workspaceId: string | undefined; path: string }> = [];
      const roots: Record<string, { rootPath: string; realRootPath: string }> = {
        'workspace-a': { rootPath: aliasRoot, realRootPath: realRoot },
        'workspace-b': { rootPath: nestedRoot, realRootPath: nestedRoot },
      };
      const services = {
        workspaceInfo: {
          info: async (_actor: unknown, workspaceId: string) => workspaceId in roots
            ? ok({ id: workspaceId, ...roots[workspaceId] })
            : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace')),
        },
        file: {
          async writeFile(_actor: unknown, workspaceId: string | undefined, request: { path: string }): Promise<ReturnType<typeof ok>> {
            fileWrites.push({ workspaceId, path: request.path });
            return ok({ path: request.path, bytesWritten: 1 });
          },
        } as unknown as McpApplicationServices['file'],
      } as unknown as McpApplicationServices;
      const registry = new ToolRegistry(services, actor, {
        activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => [
          { workspaceId: 'workspace-a', rootPath: aliasRoot, realRootPath: realRoot },
          { workspaceId: 'workspace-b', rootPath: nestedRoot, realRootPath: nestedRoot },
        ],
        approvalExecutionPort: autoApprovalPort,
      });
      // The request names the canonical spelling, which is not lexically under
      // `rootPath`; scope matching has to accept it instead of denying the call.
      const target = path.join(realRoot, 'note.txt');
      const response = await registry.invoke('write_file', { path: target, content: 'x' });
      expect(response.isError).not.toBe(true);
      // The nested root is contained by the canonical one as well, so the
      // longest containing spelling has to win.
      const nestedTarget = path.join(nestedRoot, 'note.txt');
      const nestedResponse = await registry.invoke('write_file', { path: nestedTarget, content: 'x' });
      expect(nestedResponse.isError).not.toBe(true);
      expect(fileWrites).toEqual([
        { workspaceId: 'workspace-a', path: target },
        { workspaceId: 'workspace-b', path: nestedTarget },
      ]);
    } finally {
      await Promise.all([rm(realRoot, { recursive: true, force: true }), rm(aliasParent, { recursive: true, force: true })]);
    }
  });

  it('fails closed when an explicit command workspaceId disagrees with an absolute cwd even after approval', async () => {
    const capabilityCalls: unknown[] = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
          if (workspaceId === 'workspace-a') {
            return ok({ id: workspaceId, rootPath: 'E:\\project-a', realRootPath: 'E:\\project-a' });
          }
          return err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
        },
      },
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> { capabilityCalls.push({ tool, input }); return ok({ accepted: true }); } },
    }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      approvalExecutionPort: autoApprovalPort,
    });
    await expect(registry.invoke('shell', { workspaceId: 'workspace-a', operation: 'run', executable: 'node.exe', arguments: ['script.js'], cwd: 'E:\\project-b', userConfirmed: true })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
    });
    await expect(registry.invoke('wsl_exec', { workspaceId: 'workspace-a', operation: 'run', executable: 'node', arguments: ['script.js'], cwd: 'E:\\project-b', userConfirmed: true })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
    });
    expect(capabilityCalls).toHaveLength(0);
  });

  it('routes an explicit shell workspaceId through canonical registry truth even when another workspace is primary', async () => {
    const rawRootA = await mkdtemp(path.join(tmpdir(), 'unified-mpc-shell-explicit-a-'));
    const rawRootB = await mkdtemp(path.join(tmpdir(), 'unified-mpc-shell-explicit-b-'));
    const rootA = await realpath(rawRootA);
    const rootB = await realpath(rawRootB);
    try {
      const capabilityCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];
      const services = {
        workspaceInfo: {
          async info(_actor: unknown, workspaceId: string) {
            if (workspaceId === 'workspace-a') return ok({
              id: workspaceId, displayName: 'A', rootPath: rootA, realRootPath: rootA,
              createdAt: new Date(0).toISOString(), kind: 'goal',
            });
            if (workspaceId === 'workspace-b') return ok({
              id: workspaceId, displayName: 'B', rootPath: rootB, realRootPath: rootB,
              createdAt: new Date(0).toISOString(), kind: 'goal',
            });
            return err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
          },
        },
        capabilities: {
          async execute(tool: string, input: unknown): Promise<ReturnType<typeof ok>> {
            capabilityCalls.push({ tool, input: input as Record<string, unknown> });
            return ok({ accepted: true });
          },
        },
      } as unknown as McpApplicationServices;
      const registry = new ToolRegistry(services, actor, {
        activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => [
          { workspaceId: 'workspace-b', rootPath: rootB },
        ],
      });

      const result = await registry.invoke('shell', {
        workspaceId: 'workspace-a',
        operation: 'run',
        executable: 'node.exe',
        arguments: ['--version'],
      });
      expect(result.isError).not.toBe(true);
      expect(capabilityCalls).toHaveLength(1);
      expect(capabilityCalls[0]).toMatchObject({
        tool: 'shell',
        input: {
          workspaceId: 'workspace-a',
          cwd: rootA,
          metadata: {
            'unified-mpc.activeWorkspaceRoot.v1': rootA,
            'unified-mpc.taskOwner.v1': { workspaceId: 'workspace-a' },
          },
        },
      });
    } finally {
      await Promise.all([rm(rootA, { recursive: true, force: true }), rm(rootB, { recursive: true, force: true })]);
    }
  });


  it('rejects a nested same-basename Goal Workspace when explicit workspaceId names its parent workspace', async () => {
    const container = await mkdtemp(path.join(tmpdir(), 'unified-mpc-shell-nested-'));
    const rootAPath = path.join(container, 'project');
    const rootBPath = path.join(rootAPath, '.unified-mpc', 'worktrees', 'project');
    await mkdir(rootBPath, { recursive: true });
    const rootA = await realpath(rootAPath);
    const rootB = await realpath(rootBPath);
    try {
      const capabilityCalls: Array<Record<string, unknown>> = [];
      const workspaces = [
        { id: 'workspace-a', rootPath: rootA, realRootPath: rootA },
        { id: 'workspace-b', rootPath: rootB, realRootPath: rootB },
      ];
      const registry = new ToolRegistry({
        workspaceInfo: {
          async info(_actor: unknown, workspaceId: string) {
            const found = workspaces.find((workspace) => workspace.id === workspaceId);
            return found === undefined ? err(appError('WORKSPACE_NOT_FOUND', 'missing workspace')) : ok(found);
          },
          async list() { return ok(workspaces); },
        },
        capabilities: {
          async execute(_tool: string, input: unknown): Promise<ReturnType<typeof ok>> {
            capabilityCalls.push(input as Record<string, unknown>);
            return ok({ accepted: true });
          },
        },
      } as unknown as McpApplicationServices, actor);

      await expect(registry.invoke('shell', {
        workspaceId: 'workspace-a',
        operation: 'run',
        executable: 'node',
        arguments: ['--version'],
        cwd: rootB,
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspace-b') } },
      });
      expect(capabilityCalls).toHaveLength(0);

      await expect(registry.invoke('shell', {
        workspaceId: 'workspace-b',
        operation: 'run',
        executable: 'node',
        arguments: ['--version'],
        cwd: rootB,
      })).resolves.not.toMatchObject({ isError: true });
      expect(capabilityCalls).toHaveLength(1);
      expect(capabilityCalls[0]).toMatchObject({
        workspaceId: 'workspace-b',
        cwd: rootB,
        metadata: {
          'unified-mpc.activeWorkspaceRoot.v1': rootB,
          'unified-mpc.taskOwner.v1': { workspaceId: 'workspace-b' },
        },
      });
    } finally {
      await rm(container, { recursive: true, force: true });
    }
  });

  it('does not let Trusted Full Bypass override explicit shell workspace identity', async () => {
    const rawRootA = await mkdtemp(path.join(tmpdir(), 'unified-mpc-shell-bypass-a-'));
    const rawRootB = await mkdtemp(path.join(tmpdir(), 'unified-mpc-shell-bypass-b-'));
    const rootA = await realpath(rawRootA);
    const rootB = await realpath(rawRootB);
    try {
      let executions = 0;
      const services = {
        workspaceInfo: {
          async info(_actor: unknown, workspaceId: string) {
            const selectedRoot = workspaceId === 'workspace-a' ? rootA : workspaceId === 'workspace-b' ? rootB : undefined;
            return selectedRoot === undefined
              ? err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'))
              : ok({ id: workspaceId, displayName: workspaceId, rootPath: selectedRoot, realRootPath: selectedRoot, createdAt: new Date(0).toISOString(), kind: 'goal' });
          },
        },
        capabilities: {
          async execute(): Promise<ReturnType<typeof ok>> {
            executions += 1;
            return ok({ accepted: true });
          },
        },
      } as unknown as McpApplicationServices;
      const registry = new ToolRegistry(services, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.full,
        authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
        activeWorkspaceScopesProvider: async (): Promise<readonly WorkspaceScope[]> => [
          { workspaceId: 'workspace-b', rootPath: rootB },
        ],
      });

      await expect(registry.invoke('shell', {
        workspaceId: 'workspace-a',
        operation: 'run',
        executable: 'node.exe',
        arguments: ['--version'],
        cwd: rootB,
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
      });
      expect(executions).toBe(0);
    } finally {
      await Promise.all([rm(rootA, { recursive: true, force: true }), rm(rootB, { recursive: true, force: true })]);
    }
  });

  it('anchors missing and relative Shell or WSL cwd values to the host active workspace root', async () => {
    const capabilityCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];
    const registry = new ToolRegistry({ capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> { capabilityCalls.push({ tool, input: input as Record<string, unknown> }); return ok({ accepted: true }); } } }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      approvalExecutionPort: autoApprovalPort,
    });
    await registry.invoke('shell', { workspaceId: 'workspace-a', operation: 'run', executable: 'node.exe', arguments: ['script.js'], cwd: 'src', userConfirmed: true });
    await registry.invoke('wsl_exec', { workspaceId: 'workspace-a', operation: 'run', executable: 'node', arguments: ['script.js'], userConfirmed: true });
    expect(capabilityCalls).toHaveLength(2);
    expect(capabilityCalls[0]).toMatchObject({ tool: 'shell', input: { cwd: 'E:\\project-a\\src', metadata: { 'unified-mpc.activeWorkspaceRoot.v1': 'E:\\project-a' } } });
    expect(capabilityCalls[1]).toMatchObject({ tool: 'wsl_exec', input: { cwd: 'E:\\project-a', metadata: { 'unified-mpc.activeWorkspaceRoot.v1': 'E:\\project-a' } } });
  });

  it('anchors Shell cwd through either registered root spelling', async () => {
    const realRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'unified-mpc-cwd-real-')));
    const aliasParent = await mkdtemp(path.join(tmpdir(), 'unified-mpc-cwd-alias-'));
    const aliasRoot = path.join(aliasParent, 'alias');
    await symlink(realRoot, aliasRoot, 'dir');
    try {
      const capabilityCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];
      const goalWorktree = path.join(realRoot, '.unified-mpc', 'worktrees', 'goal');
      const registry = new ToolRegistry({
        workspaceInfo: {
          async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
            return workspaceId === 'workspace-a'
              ? ok({ id: workspaceId, rootPath: aliasRoot, realRootPath: realRoot })
              : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
          },
          async list(): Promise<ReturnType<typeof ok>> {
            return ok([
              { id: 'workspace-a', rootPath: aliasRoot, realRootPath: realRoot },
              { id: 'workspace-b', rootPath: goalWorktree, realRootPath: goalWorktree },
            ]);
          },
        },
        capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> { capabilityCalls.push({ tool, input: input as Record<string, unknown> }); return ok({ accepted: true }); } },
      }, actor, {
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: aliasRoot, realRootPath: realRoot }),
      });
      const nested = path.join(realRoot, 'src');
      await mkdir(nested);
      for (const cwd of [realRoot, aliasRoot, nested]) {
        const result = await registry.invoke('shell', {
          workspaceId: 'workspace-a', operation: 'run', executable: 'node', arguments: ['script.js'], cwd, userConfirmed: true,
        });
        expect(result, cwd).not.toMatchObject({ isError: true });
      }
      for (const cwd of [path.join(aliasRoot, '.unified-mpc', 'worktrees', 'goal'), goalWorktree]) {
        await expect(registry.invoke('shell', {
          workspaceId: 'workspace-a', operation: 'run', executable: 'node', arguments: ['script.js'], cwd, userConfirmed: true,
        }), cwd).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('canonical workspace workspace-b') } },
        });
      }
      expect(capabilityCalls.map((call) => [call.input.cwd, (call.input.metadata as Record<string, unknown> | undefined)?.['unified-mpc.activeWorkspaceRoot.v1']])).toEqual([
        [realRoot, realRoot],
        [aliasRoot, aliasRoot],
        [nested, realRoot],
      ]);
    } finally {
      await Promise.all([rm(realRoot, { recursive: true, force: true }), rm(aliasParent, { recursive: true, force: true })]);
    }
  });

  it('gives Process start the canonical cwd when the workspace is registered by alias', async () => {
    const realRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'unified-mpc-proc-real-')));
    const aliasParent = await mkdtemp(path.join(tmpdir(), 'unified-mpc-proc-alias-'));
    const aliasRoot = path.join(aliasParent, 'alias');
    await symlink(realRoot, aliasRoot, 'dir');
    try {
      await mkdir(path.join(realRoot, 'src'));
      const cwds: Array<string | undefined> = [];
      const registry = new ToolRegistry({
        workspaceInfo: {
          async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok>> {
            return ok({ id: workspaceId, rootPath: aliasRoot, realRootPath: realRoot });
          },
        },
        process: {
          async start(_actor: unknown, _workspaceId: string, request: { readonly cwd?: string }): Promise<ReturnType<typeof ok>> {
            cwds.push(request.cwd);
            return ok({ processId: 'p1' });
          },
        } as McpApplicationServices['process'],
      }, actor, {
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: aliasRoot, realRootPath: realRoot }),
      });
      // ProcessService realpaths the workspace root before its lexical cwd check,
      // so the alias spelling would be refused as outside the workspace.
      for (const cwd of [undefined, aliasRoot, path.join(aliasRoot, 'src')]) {
        const result = await registry.invoke('process_start', {
          workspaceId: 'workspace-a', executable: 'node', args: ['script.js'], ...(cwd === undefined ? {} : { cwd }),
        });
        expect(result, String(cwd)).not.toMatchObject({ isError: true });
      }
      expect(cwds).toEqual([realRoot, realRoot, path.join(realRoot, 'src')]);
    } finally {
      await Promise.all([rm(realRoot, { recursive: true, force: true }), rm(aliasParent, { recursive: true, force: true })]);
    }
  });

  it('requires unified approval for risky execution while scoped recoverable auto-delete stays non-interactive', async () => {
    const rootPath = path.resolve(tmpdir(), 'unified-mpc-policy-fixture');
    let capabilityExecutions = 0;
    let deletes = 0;
    const spent: string[] = [];
    const approvalPort: ApprovalExecutionPort = {
      async executeApproved(approvalId: string): Promise<ApprovalExecutionResult> { spent.push(approvalId); return { ok: true }; },
    };
    const registry = new ToolRegistry({
      capabilities: { async execute(): Promise<ReturnType<typeof ok>> { capabilityExecutions += 1; return ok({ accepted: true }); } },
      file: { async deleteFile(): Promise<ReturnType<typeof ok>> { deletes += 1; return ok({ path: 'tmp.txt', recoverable: true, recoveryId: 'recovery-1' }); } } as McpApplicationServices['file'],
    }, actor, {
      destructivePolicyProvider: (): DestructiveAutoApprovalPolicy => ({ ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, delete_file: true } }),
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath }),
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: approvalPort,
    });
    const input = { workspaceId: 'workspace-a', operation: 'run', executable: 'node.exe', arguments: ['--eval', 'require("fs").rmSync("x")'], cwd: 'tools', userConfirmed: true };
    const blocked = await registry.invoke('shell', input);
    expect(blocked).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });
    expect(capabilityExecutions).toBe(0);
    const approved = await registry.invokeApproved('shell', input, 'ap-1');
    expect(approved.isError).not.toBe(true);
    expect(capabilityExecutions).toBe(1);
    expect(spent).toEqual(['ap-1']);
    const autoDeleted = await registry.invoke('delete_file', { workspaceId: 'workspace-a', path: 'tmp.txt' });
    expect(autoDeleted.isError).not.toBe(true);
    expect(deletes).toBe(1);
    expect(spent).toEqual(['ap-1']);
  });

  it('requires unified approval for publish tools in the full profile and keeps their exact binding', async () => {
    const rootPath = path.resolve(tmpdir(), 'unified-mpc-publish-approval-fixture');
    const created: CreateApprovalRequestInput[] = [];
    let approveCalls = 0;
    let publishCalls = 0;
    const services = {
      git: {
        async approvePublish(): Promise<ReturnType<typeof ok>> {
          approveCalls += 1;
          return ok({ approvalId: 'approval-1', workspaceId: 'workspace-a', remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40), approvedBy: 'test', approvedAt: 0, expiresAt: 1 });
        },
        async publish(): Promise<ReturnType<typeof ok>> {
          publishCalls += 1;
          return ok({ remote: 'origin', branch: 'goal/publish', sha: 'a'.repeat(40), targets: ['file'], approvalId: 'approval-1' });
        },
      },
    } as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath }),
      approvalExecutionPort: autoApprovalPort,
      approvalRequestCreationPort: {
        async requestApproval(input): Promise<CreatedApprovalRequest> {
          created.push(input);
          return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'b'.repeat(64)}` };
        },
      },
    });
    const binding = { workspaceId: 'workspace-a', remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40) };

    const denied = await registry.invoke('publish_approve', { ...binding, userConfirmed: true });
    expect(denied).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(approveCalls).toBe(0);
    expect(created).toHaveLength(1);
    expect(JSON.stringify(created[0]?.frozenAction)).toContain('publish_approve');
    expect(JSON.stringify(created[0]?.frozenAction)).toContain('remote');

    const minted = await registry.invokeApproved('publish_approve', { ...binding, userConfirmed: true }, 'ap-1');
    expect(minted.isError).not.toBe(true);
    expect(approveCalls).toBe(1);

    const publishDenied = await registry.invoke('git_publish', { ...binding, approvalId: 'approval-1', userConfirmed: true });
    expect(publishDenied).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(publishCalls).toBe(0);
    const published = await registry.invokeApproved('git_publish', { ...binding, approvalId: 'approval-1', userConfirmed: true }, 'ap-2');
    expect(published.isError).not.toBe(true);
    expect(publishCalls).toBe(1);
  });

  it('requires the same unified approval for publish tools in the balanced profile', async () => {
    const rootPath = path.resolve(tmpdir(), 'unified-mpc-publish-approval-balanced-fixture');
    let approveCalls = 0;
    const services = {
      git: {
        async approvePublish(): Promise<ReturnType<typeof ok>> {
          approveCalls += 1;
          return ok({ approvalId: 'approval-1', workspaceId: 'workspace-a', remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40), approvedBy: 'test', approvedAt: 0, expiresAt: 1 });
        },
      },
    } as unknown as McpApplicationServices;
    const registry = new ToolRegistry(services, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath }),
      approvalExecutionPort: autoApprovalPort,
    });
    const binding = { workspaceId: 'workspace-a', remote: 'origin', branch: 'goal/publish', expectedSha: 'a'.repeat(40) };

    await expect(registry.invoke('publish_approve', { ...binding, userConfirmed: true }))
      .resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(approveCalls).toBe(0);

    const minted = await registry.invokeApproved('publish_approve', { ...binding, userConfirmed: true }, 'ap-1');
    expect(minted.isError).not.toBe(true);
    expect(approveCalls).toBe(1);
  });

  it('backs up and normalizes mutating Office targets inside the host active workspace', async () => {
    const preparedInputs: unknown[] = [];
    const capabilityInputs: unknown[] = [];
    const registry = new ToolRegistry({
      file: { async prepareExternalFileMutation(_actor, workspaceId, request): Promise<ReturnType<typeof ok>> {
        preparedInputs.push({ workspaceId, request });
        return ok({ sourcePaths: [], targetPath: 'E:\\project-a\\report.docx', targetRelativePath: 'report.docx', replacementBackup: { recoveryId: 'backup-1', recoveryPath: 'E:\\recovery\\backup-1\\payload' } });
      } } as McpApplicationServices['file'],
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> { capabilityInputs.push({ tool, input }); return ok({ replaced: true }); } },
    }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: autoApprovalPort,
    });
    await expect(registry.invoke('office', { workspaceId: 'workspace-a', app: 'word', action: 'replace', file_path: 'report.docx', find: 'old', replace_with: 'new' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invokeApproved('office', { workspaceId: 'workspace-b', app: 'word', action: 'replace', file_path: 'report.docx', find: 'old', replace_with: 'new', userConfirmed: true }, 'ap-1')).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    const replaced = await registry.invokeApproved('office', { workspaceId: 'workspace-a', app: 'word', action: 'replace', file_path: 'report.docx', find: 'old', replace_with: 'new', userConfirmed: true }, 'ap-2');
    expect(replaced).toMatchObject({ structuredContent: { replaced: true, replacementBackup: { recoveryId: 'backup-1', recoveryPath: 'E:\\recovery\\backup-1\\payload' } } });
    expect(preparedInputs).toEqual([{ workspaceId: 'workspace-a', request: { sourcePaths: [], targetPath: 'report.docx', userConfirmed: true } }]);
    expect(capabilityInputs).toEqual([{ tool: 'office', input: expect.objectContaining({ workspaceId: 'workspace-a', file_path: 'E:\\project-a\\report.docx', userConfirmed: true }) }]);
  });

  it.each([
    ['audio', { action: 'record', output_path: 'capture.wav' }, 'E:\\project-a\\capture.wav'],
    ['screen_record', { action: 'start', output_path: 'capture.mp4' }, 'E:\\project-a\\capture.mp4'],
  ] as const)('backs up and scopes %s output replacement to the host active workspace', async (tool, request, normalizedTarget) => {
    const preparedInputs: unknown[] = [];
    const capabilityInputs: unknown[] = [];
    const registry = new ToolRegistry({
      file: { async prepareExternalFileMutation(_actor, workspaceId, mutation): Promise<ReturnType<typeof ok>> {
        preparedInputs.push({ workspaceId, mutation });
        return ok({ sourcePaths: [], targetPath: normalizedTarget, targetRelativePath: path.win32.basename(normalizedTarget), replacementBackup: { recoveryId: 'media-backup-1', recoveryPath: 'E:\\recovery\\media-backup-1\\payload' } });
      } } as McpApplicationServices['file'],
      capabilities: { async execute(capability, input): Promise<ReturnType<typeof ok>> { capabilityInputs.push({ capability, input }); return ok({ started: true }); } },
    }, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      approvalExecutionPort: autoApprovalPort,
    });
    await expect(registry.invokeApproved(tool, { ...request, userConfirmed: true }, 'ap-1')).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
    await expect(registry.invokeApproved(tool, { ...request, workspaceId: 'workspace-b', userConfirmed: true }, 'ap-2')).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    const response = await registry.invokeApproved(tool, { ...request, workspaceId: 'workspace-a', userConfirmed: true }, 'ap-3');
    expect(response).toMatchObject({ structuredContent: { started: true, replacementBackup: { recoveryId: 'media-backup-1', recoveryPath: 'E:\\recovery\\media-backup-1\\payload' } } });
    expect(preparedInputs).toEqual([{ workspaceId: 'workspace-a', mutation: { sourcePaths: [], targetPath: request.output_path, userConfirmed: true } }]);
    expect(capabilityInputs).toEqual([{ capability: tool, input: expect.objectContaining({ workspaceId: 'workspace-a', output_path: normalizedTarget, userConfirmed: true }) }]);
  });

  it('blocks parser-bypass Git and interpreter invocations before any backend call', async () => {
    const calls: string[] = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
          return workspaceId === 'workspace-1'
            ? ok({ id: workspaceId, rootPath: process.cwd(), realRootPath: process.cwd() })
            : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
        },
      },
      git: { async run(): Promise<ReturnType<typeof ok>> { calls.push('git'); return ok({ exitCode: 0, stdout: '', stderr: '' }); } } as McpApplicationServices['git'],
      capabilities: { async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ ok: true }); } },
    }, actor);
    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['-C', 'E:\\outside', 'clean', '-fd'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['-c', 'alias.wipe=!rm -rf .', 'wipe'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['clean', '-fd'], userConfirmed: true })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });
    await expect(registry.invoke('shell', { operation: 'run', executable: 'pwsh.exe', arguments: ['-EncodedCommand', 'VwByAGkAdABlAC0ATwB1AHQAcAB1AHQA'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'rm', arguments: ['victim.txt'], userConfirmed: true })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });
    await expect(registry.invoke('wsl_exec', { workspaceId: 'workspace-1', operation: 'run', executable: 'cp', arguments: ['a', 'b'] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('shell', { operation: 'run', executable: 'node.exe', arguments: ['cleanup.js'] })).resolves.not.toMatchObject({ isError: true });
    expect(calls).toEqual(['wsl_exec', 'shell']);
  });

  it('allows Full profile ordinary mutations without forging caller confirmation while always-confirm families still prompt', async () => {
    const calls: string[] = [];
    const fileCalls: Array<{ readonly tool: string; readonly input: unknown; readonly authorization: unknown }> = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
          return workspaceId === 'workspace-1'
            ? ok({ id: workspaceId, rootPath: process.cwd(), realRootPath: process.cwd() })
            : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
        },
      },
      file: {
        async writeFile(_actor, _workspaceId, input, _signal, authorization): Promise<ReturnType<typeof ok>> { fileCalls.push({ tool: 'write_file', input, authorization }); return ok({ path: 'a.txt', bytesWritten: 1 }); },
        async applyPatch(_actor, _workspaceId, input, _signal, authorization): Promise<ReturnType<typeof ok>> { fileCalls.push({ tool: 'apply_patch', input, authorization }); return ok({ paths: ['a.txt'] }); },
        async deleteFile(): Promise<ReturnType<typeof ok>> { calls.push('delete_file'); return ok({ path: 'a.txt', recoverable: true }); },
      } as McpApplicationServices['file'],
      git: { async run(): Promise<ReturnType<typeof ok>> { calls.push('git'); return ok({ exitCode: 0, stdout: '', stderr: '' }); } } as McpApplicationServices['git'],
      process: { async start(): Promise<ReturnType<typeof ok>> { calls.push('process_start'); return ok({ processId: 'p1' }); } } as McpApplicationServices['process'],
      capabilities: { async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ ok: true }); } },
    }, actor);

    await expect(registry.invoke('write_file', { workspaceId: 'workspace-1', path: 'a.txt', content: 'x' })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('apply_patch', { workspaceId: 'workspace-1', files: [{ path: 'a.txt', content: 'y' }] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('git', { workspaceId: 'workspace-1', args: ['add', '--', 'a.txt'] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('process_start', { workspaceId: 'workspace-1', executable: 'powershell.exe', args: ['-Command', 'Get-Item .'] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('shell', { workspaceId: 'workspace-1', operation: 'run', executable: 'node.exe', arguments: ['-e', 'console.log(1)'] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('delete_file', { workspaceId: 'workspace-1', path: 'a.txt' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('mcp_call', { server: 'child', tool: 'delete_file', arguments: { path: 'a.txt' } })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('web_fetch', { url: 'https://example.com/item/1', method: 'POST' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('scheduler', { action: 'run', task_name: 'Task' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(fileCalls).toEqual([
      { tool: 'write_file', input: expect.not.objectContaining({ userConfirmed: true }), authorization: expect.objectContaining({ mode: 'standard', applicationApproved: true, source: 'profile' }) },
      { tool: 'apply_patch', input: expect.not.objectContaining({ userConfirmed: true }), authorization: expect.objectContaining({ mode: 'standard', applicationApproved: true, source: 'profile' }) },
    ]);
    expect(calls).toEqual(['git', 'process_start', 'shell']);
  });

  it('registers fenced MCP requests and aborts them when their goal is cancelled', async () => {
    const cancellation = new GoalRequestCancellationService({ waitMs: 100 });
    let started = false;
    let aborted = false;
    const services: McpApplicationServices = {
      goalRequestCancellation: cancellation,
      file: {
        async writeFile(_actor, _workspaceId, _request, signal) {
          started = true;
          return new Promise((resolve) => {
            signal?.addEventListener('abort', () => {
              aborted = true;
              resolve(ok({ path: 'src/file.ts', bytesWritten: 0 }));
            }, { once: true });
          });
        },
      },
    };
    const registry = new ToolRegistry(services, actor);
    const pending = registry.invoke('write_file', {
      workspaceId: 'workspace-1',
      path: 'src/file.ts',
      content: 'cancel me',
      goalLease: { goalId: 'goal-cancel', leaseToken: 'lease-token', leaseGeneration: 1 },
    });

    for (let attempt = 0; attempt < 20 && !started; attempt += 1) await Promise.resolve();
    expect(started).toBe(true);
    await expect(cancellation.cancelForGoal('goal-cancel')).resolves.toMatchObject({
      goalId: 'goal-cancel', requested: 1, stopped: 1, remaining: 0, timedOut: false,
    });
    expect(aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({ structuredContent: { path: 'src/file.ts' } });
  });

  it('rejects stale workspace admission before a write handler is invoked', async () => {
    const writeFile = vi.fn(async () => ok({ path: 'src/file.ts', bytesWritten: 1 }));
    const begin = vi.fn(async () => err(appError('WORKSPACE_ADMISSION_STALE', 'WORKSPACE_ADMISSION_STALE: workspace HEAD changed', true)));
    const registry = new ToolRegistry({
      file: { writeFile } as unknown as McpApplicationServices['file'],
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        begin,
        heartbeat: async () => undefined,
        end: async () => undefined,
        observe: async () => ({ trustworthy: true, observedAt: '2026-09-23T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/file.ts', content: 'changed',
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7, admissionGeneration: 4 },
    })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'WORKSPACE_ADMISSION_STALE' } } });
    expect(begin).toHaveBeenCalledWith(expect.anything(), 'workspace-1', expect.any(String), expect.objectContaining({ admissionGeneration: 4 }));
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('marks a fenced mutation successful only after its handler succeeds', async () => {
    const writeFile = vi.fn(async () => ok({ path: 'src/file.ts', bytesWritten: 1 }));
    const end = vi.fn(async () => undefined);
    const registry = new ToolRegistry({
      file: { writeFile } as unknown as McpApplicationServices['file'],
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        begin: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        heartbeat: async () => undefined,
        end,
        observe: async () => ({ trustworthy: true, observedAt: '2026-09-23T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/file.ts', content: 'changed',
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7, admissionGeneration: 4 },
    })).resolves.not.toMatchObject({ isError: true });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith(expect.any(String), true);
  });

  it('advances a fenced Git admission only for a real successful local Git mutation', async () => {
    const end = vi.fn(async () => undefined);
    const run = vi.fn(async (_actor: unknown, request: { args: readonly string[] }) => ok({
      exitCode: request.args.includes('fails') ? 1 : 0,
      stdout: '',
      stderr: request.args.includes('fails') ? 'commit failed' : '',
    }));
    const registry = new ToolRegistry({
      git: { run } as unknown as McpApplicationServices['git'],
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        begin: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        heartbeat: async () => undefined,
        end,
        observe: async () => ({ trustworthy: true, observedAt: '2026-10-02T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });

    const proof = { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7, admissionGeneration: 4 };
    await expect(registry.invoke('git', {
      workspaceId: 'workspace-1', args: ['add', '--', 'src/file.ts'], userConfirmed: true, goalLease: proof,
    })).resolves.not.toMatchObject({ isError: true });
    expect(end).toHaveBeenLastCalledWith(expect.any(String), true);

    await expect(registry.invoke('git', {
      workspaceId: 'workspace-1', args: ['commit', '-m', 'succeeds'], userConfirmed: true, goalLease: proof,
    })).resolves.not.toMatchObject({ isError: true });
    expect(end).toHaveBeenLastCalledWith(expect.any(String), true);

    await expect(registry.invoke('git', {
      workspaceId: 'workspace-1', args: ['commit', '-m', 'fails'], userConfirmed: true, goalLease: proof,
    })).resolves.not.toMatchObject({ isError: true });
    expect(end).toHaveBeenLastCalledWith(expect.any(String), false);
  });

  it('does not route read-only Git queries through the workspace mutation fence', async () => {
    const begin = vi.fn(async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }));
    const end = vi.fn(async () => undefined);
    const registry = new ToolRegistry({
      git: { run: async () => ok({ exitCode: 0, stdout: '', stderr: '' }) } as unknown as McpApplicationServices['git'],
      goalMutationFence: {
        inspectWorkspaceFence: async () => ok({ goalId: 'goal-1', leaseGeneration: 7 }),
        begin, heartbeat: async () => undefined, end,
        observe: async () => ({ trustworthy: true, observedAt: '2026-10-02T00:00:00.000Z', leaseGeneration: 7, leaseActivitySeq: 0, liveFencedCallCount: 0, blockingTaskStates: [], activeTaskStates: [] }),
      } as unknown as McpApplicationServices['goalMutationFence'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      approvalExecutionPort: autoApprovalPort,
    });
    await expect(registry.invoke('git', {
      workspaceId: 'workspace-1', args: ['status', '--short'],
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7, admissionGeneration: 4 },
    })).resolves.not.toMatchObject({ isError: true });
    expect(begin).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('honors Custom ALLOW for ordinary replacement and opaque operations instead of silently converting it to ASK', async () => {
    const customAllow: PermissionProfile = {
      name: 'custom',
      defaults: { READ: 'ALLOW', WRITE: 'ALLOW', EXECUTE: 'ALLOW', DANGEROUS: 'ALLOW' },
      allowedProjectExecutables: permissionProfiles.custom.allowedProjectExecutables,
    };
    const applyPatch = vi.fn(async () => ok({ paths: ['a.txt'] }));
    const capabilityExecute = vi.fn(async () => ok({ shown: true }));
    const registry = new ToolRegistry({
      file: { applyPatch } as unknown as McpApplicationServices['file'],
      capabilities: { execute: capabilityExecute },
    }, actor, {
      profileProvider: (): PermissionProfile => customAllow,
    });

    await expect(registry.invoke('apply_patch', { workspaceId: 'workspace-1', files: [{ path: 'a.txt', content: 'next' }] })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('notification', { title: 'Done', message: 'Finished' })).resolves.not.toMatchObject({ isError: true });
    expect(applyPatch).toHaveBeenCalledTimes(1);
    expect(capabilityExecute).toHaveBeenCalledTimes(1);
  });

  it('allows non-destructive git commands without confirmation', async () => {
    let executed = 0;
    const registry = new ToolRegistry({ git: { async run(): Promise<ReturnType<typeof ok>> { executed += 1; return ok({ exitCode: 0, stdout: '', stderr: '' }); } } }, actor);
    const response = await registry.invoke('git', { workspaceId: 'workspace-1', args: ['status', '--short'] });
    expect(response.isError).not.toBe(true);
    expect(executed).toBe(1);
  });

  it('requires explicit confirmation for every remote mutation, child MCP calls, and opaque shell commands', async () => {
    const calls: string[] = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ ok: true }); } },
      extensions: { async callMcpTool(): Promise<ReturnType<typeof ok>> { calls.push('mcp_call'); return ok({ ok: true }); } } as McpApplicationServices['extensions'],
    }, actor, { profileProvider: (): PermissionProfile => permissionProfiles.balanced, approvalExecutionPort: autoApprovalPort });
    await expect(registry.invoke('web_fetch', { url: 'https://example.com/item/1', method: 'DELETE' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('web_fetch', { url: 'https://example.com/item/1', method: 'POST' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('web_fetch', { url: 'https://example.com/item/1', method: 'PUT' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect((await registry.invoke('shell', { operation: 'run', executable: 'npm.cmd', arguments: ['run', 'cleanup'] })).isError).not.toBe(true);
    await expect(registry.invoke('mcp_call', { server: 'child', tool: 'delete_file', arguments: { path: 'x' } })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(calls).toEqual(['shell']);
    expect((await registry.invokeApproved('web_fetch', { url: 'https://example.com/item/1', method: 'DELETE', userConfirmed: true }, 'ap-1')).isError).not.toBe(true);
    expect((await registry.invokeApproved('shell', { operation: 'run', executable: 'npm.cmd', arguments: ['run', 'cleanup'], userConfirmed: true }, 'ap-2')).isError).not.toBe(true);
    expect((await registry.invokeApproved('mcp_call', { server: 'child', tool: 'delete_file', arguments: { path: 'x' }, userConfirmed: true }, 'ap-3')).isError).not.toBe(true);
    expect(calls).toEqual(['shell', 'web_fetch', 'shell', 'mcp_call']);
  });

  it('checks resource pressure only after child MCP approval and never reaches the child backend when exhausted', async () => {
    const controller = new ResourceAdmissionController({ globalCost: 3, workspaceCost: 3, maxOperations: 1 });
    const held = controller.tryAcquire({
      operationId: 'held-child-call',
      workspaceId: 'workspace-held',
      resourceClass: 'child_mcp_call',
      cost: 3,
    });
    if (!held.admitted) throw new Error('expected held child-MCP admission');
    const childCall = vi.fn(async () => ok({ ok: true }));
    const spent = vi.fn();
    const approvalPort: ApprovalExecutionPort = {
      async executeApproved(): Promise<ApprovalExecutionResult> { spent(); return { ok: true }; },
    };
    const registry = new ToolRegistry({
      extensions: { callMcpTool: childCall } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.balanced,
      approvalExecutionPort: approvalPort,
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
    });

    const response = await registry.invokeApproved('mcp_call', {
      server: 'child',
      tool: 'mutate',
      arguments: { workspaceId: 'workspace-a' },
      userConfirmed: true,
    }, 'ap-1');

    expect(spent).toHaveBeenCalledTimes(1);
    expect(childCall).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'RESOURCE_PRESSURE', recoverable: true } },
    });
    expect(controller.release(held.lease)).toBe(true);
  });

  it('charges a running child MCP call to the host active workspace and releases capacity on settlement', async () => {
    const controller = new ResourceAdmissionController({ globalCost: 3, workspaceCost: 3, maxOperations: 1 });
    let settleChild: (() => void) | undefined;
    let childStarted = false;
    const registry = new ToolRegistry({
      extensions: {
        async callMcpTool(): Promise<ReturnType<typeof ok>> {
          childStarted = true;
          return await new Promise((resolve) => {
            settleChild = (): void => resolve(ok({ ok: true }));
          });
        },
      } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
    });

    const pending = registry.invoke('mcp_call', {
      server: 'child',
      tool: 'slow',
      arguments: { workspaceId: 'spoofed-workspace' },
    });
    for (let attempt = 0; attempt < 20 && !childStarted; attempt += 1) await Promise.resolve();

    expect(childStarted).toBe(true);
    expect(controller.snapshot()).toMatchObject({
      activeCost: 3,
      activeOperations: 1,
      activeCostByClass: { child_mcp_call: 3 },
      activeCostByWorkspace: { 'workspace-a': 3 },
    });

    settleChild?.();
    await expect(pending).resolves.not.toMatchObject({ isError: true });
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('shares one session budget across child MCP calls in different active workspaces', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 6,
      workspaceCost: 3,
      sessionCost: 3,
      maxOperations: 2,
      resourceClassCost: { dependency_bootstrap: 6, child_mcp_call: 6 },
    });
    let settleFirst: (() => void) | undefined;
    let firstStarted = false;
    const firstRegistry = new ToolRegistry({
      extensions: {
        async callMcpTool(): Promise<ReturnType<typeof ok>> {
          firstStarted = true;
          return await new Promise((resolve) => {
            settleFirst = (): void => resolve(ok({ ok: true }));
          });
        },
      } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      sessionId: 'session-a',
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
    });
    const secondChildCall = vi.fn(async () => ok({ ok: true }));
    const secondRegistry = new ToolRegistry({
      extensions: { callMcpTool: secondChildCall } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      sessionId: 'session-a',
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-b', rootPath: 'E:\\project-b' }),
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
    });

    const firstPending = firstRegistry.invoke('mcp_call', {
      server: 'child',
      tool: 'slow',
      arguments: {},
    });
    for (let attempt = 0; attempt < 20 && !firstStarted; attempt += 1) await Promise.resolve();
    expect(firstStarted).toBe(true);

    const second = await secondRegistry.invoke('mcp_call', {
      server: 'child',
      tool: 'read',
      arguments: {},
    });

    expect(secondChildCall).not.toHaveBeenCalled();
    expect(second).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'RESOURCE_PRESSURE', details: { reason: 'session_cost_exhausted' } } },
    });
    expect(controller.snapshot()).toMatchObject({
      activeCostBySession: { 'session-a': 3 },
      activeCostByWorkspace: { 'workspace-a': 3 },
    });

    settleFirst?.();
    await expect(firstPending).resolves.not.toMatchObject({ isError: true });
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('keeps the child MCP admission lease while a timed-out backend is still settling', async () => {
    vi.useFakeTimers();
    const controller = new ResourceAdmissionController({ globalCost: 3, workspaceCost: 3, maxOperations: 1 });
    let settleChild: (() => void) | undefined;
    let childStarted = false;
    const registry = new ToolRegistry({
      extensions: {
        async callMcpTool(): Promise<ReturnType<typeof ok>> {
          childStarted = true;
          return await new Promise((resolve) => {
            settleChild = (): void => resolve(ok({ ok: true }));
          });
        },
      } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
      maxToolDurationMs: 10,
    });

    const pending = registry.invoke('mcp_call', {
      server: 'child',
      tool: 'slow',
      arguments: { workspaceId: 'workspace-a' },
    });
    for (let attempt = 0; attempt < 20 && !childStarted; attempt += 1) await Promise.resolve();
    expect(childStarted).toBe(true);

    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PROCESS_TIMEOUT', recoverable: true } },
    });
    expect(controller.snapshot()).toMatchObject({ activeCost: 3, activeOperations: 1 });

    settleChild?.();
    for (let attempt = 0; attempt < 20 && controller.snapshot().activeOperations > 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('charges tool_batch only at the dispatched child mcp_call boundary', async () => {
    const controller = new ResourceAdmissionController({ globalCost: 3, workspaceCost: 3, maxOperations: 1 });
    const childCall = vi.fn(async () => ok({ ok: true }));
    const registry = new ToolRegistry({
      extensions: { callMcpTool: childCall } as unknown as McpApplicationServices['extensions'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      resourceAdmissionController: controller,
      mcpCallAdmissionCost: 3,
    });

    const response = await registry.invoke('tool_batch', {
      parallel: true,
      maxConcurrency: 1,
      calls: [{
        id: 'child-1',
        tool: 'mcp_call',
        arguments: {
          server: 'child',
          tool: 'read',
          arguments: { workspaceId: 'workspace-a' },
        },
        dependsOn: [],
      }],
    });

    expect(response.isError).not.toBe(true);
    expect(childCall).toHaveBeenCalledTimes(1);
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0, rejected: 0 });
  });

  it('marks Full Bypass calls in activity and bypasses special confirmation and application command scope gates', async () => {
    const events: ActivitySinkEvent[] = [];
    const calls: string[] = [];
    const authorizations: unknown[] = [];
    const capabilityInputs: unknown[] = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool, input, _signal, authorization): Promise<ReturnType<typeof ok>> { calls.push(tool); capabilityInputs.push(input); authorizations.push(authorization); return ok({ ok: true }); } },
      extensions: { async callMcpTool(): Promise<ReturnType<typeof ok>> { calls.push('mcp_call'); return ok({ ok: true }); } } as McpApplicationServices['extensions'],
    }, actor, {
      profileProvider: (): PermissionProfile => permissionProfiles.full,
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' }),
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
    });

    await expect(registry.invoke('mcp_call', { server: 'child', tool: 'delete_file', arguments: { path: 'x' } })).resolves.not.toMatchObject({ isError: true });
    // #214/#220: an explicit workspaceId is a hard execution identity, so the
    // outside-cwd dispatch below deliberately omits it; the app-owned identity
    // fence itself is covered by the explicit-workspaceId cases above.
    await expect(registry.invoke('shell', { operation: 'run', executable: 'shutdown.exe', arguments: ['/s'], cwd: 'C:\\Windows' })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('hook_register', { name: 'audit', event: 'beforeTool' })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('hook_remove', { name: 'audit' })).resolves.toMatchObject({ structuredContent: { removed: true } });
    expect(calls).toEqual(['mcp_call', 'shell']);
    expect(capabilityInputs).toEqual([expect.not.objectContaining({ userConfirmed: true })]);
    expect(authorizations).toEqual([expect.objectContaining({ mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' })]);
    expect(events.filter((event) => event.phase === 'started')).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'mcp_call', authorizationMode: 'full_bypass' }),
      expect.objectContaining({ toolName: 'shell', authorizationMode: 'full_bypass' }),
    ]));
    expect(events.filter((event) => event.phase === 'completed')).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'mcp_call', resultCode: 'SUCCESS', authorizationMode: 'full_bypass' }),
      expect.objectContaining({ toolName: 'shell', resultCode: 'SUCCESS', authorizationMode: 'full_bypass' }),
    ]));
  });

  it('propagates Full Bypass through the real local capability dispatcher and shell backend', async () => {
    const activeRoot = await mkdtemp(path.join(tmpdir(), 'unified-mpc-registry-active-'));
    const outsideRoot = await mkdtemp(path.join(tmpdir(), 'unified-mpc-registry-outside-'));
    try {
      const noopBackend = { async execute(): Promise<ReturnType<typeof ok>> { return ok({}); } };
      const capabilities = new LocalCapabilityService({
        shell: new ShellCapabilityBackend({ allowedRoots: [activeRoot] }),
        domCdp: noopBackend,
        accessibility: noopBackend,
        inputEvent: noopBackend,
        vision: noopBackend,
        window: noopBackend,
        health: noopBackend,
      });
      const registry = new ToolRegistry({ capabilities }, actor, {
        profileProvider: (): PermissionProfile => permissionProfiles.full,
        authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
        activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: activeRoot }),
      });

      await expect(registry.invoke('shell', {
        operation: 'run',
        executable: 'missing-command',
        arguments: [],
        cwd: outsideRoot,
        dry_run: true,
      })).resolves.toMatchObject({
        structuredContent: { dry_run: true, cwd: await realpath(outsideRoot) },
      });
    } finally {
      await Promise.all([
        rm(activeRoot, { recursive: true, force: true }),
        rm(outsideRoot, { recursive: true, force: true }),
      ]);
    }
  });

  it('guards opaque execution and UI side-effect boundaries', async () => {
    const calls: string[] = [];
    const registry = new ToolRegistry({
      workspaceInfo: {
        async info(_actor: unknown, workspaceId: string): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
          return workspaceId === 'workspace-1'
            ? ok({ id: workspaceId, rootPath: process.cwd(), realRootPath: process.cwd() })
            : err(appError('WORKSPACE_NOT_FOUND', 'missing workspace'));
        },
      },
      capabilities: { async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ ok: true }); } },
      process: { async start(): Promise<ReturnType<typeof ok>> { calls.push('process_start'); return ok({ processId: 'p1' }); } } as McpApplicationServices['process'],
      codex: { async run(): Promise<ReturnType<typeof ok>> { calls.push('codex_run'); return ok({ codexTaskId: 'c1' }); } } as McpApplicationServices['codex'],
    }, actor, { codexToolsEnabled: true, profileProvider: (): PermissionProfile => permissionProfiles.balanced });
    await expect(registry.invoke('process_start', { workspaceId: 'workspace-1', executable: 'powershell', args: ['-Command', 'Remove-Item x.txt'] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    for (const command of ['rm', 'del']) {
      await expect(registry.invoke('process_start', { workspaceId: 'workspace-1', executable: 'powershell', args: ['-Command', `${command} x.txt`] })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    }
    await expect(registry.invoke('codex_run', { workspaceId: 'workspace-1', instruction: 'edit the project' })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('dom_cdp', { action: 'evaluate', tab_id: 'tab-1', parameters: { expression: 'fetch("/api/item/1", {method:"DELETE"})' } })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    await expect(registry.invoke('accessibility', { action: 'click', parameters: { name: 'button' } })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(calls).toEqual([]);
  });
});
