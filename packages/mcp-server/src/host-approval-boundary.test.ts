import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ok } from '@unified-mpc/domain';
import { permissionProfiles, type PermissionProfile } from '@unified-mpc/permissions';
import { DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY, type DestructiveAutoApprovalPolicy } from '@unified-mpc/shared';
import { ToolRegistry, type ApprovalExecutionPort, type CreateApprovalRequestInput, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';

const actor = { clientId: 'host-approval', clientName: 'host-approval-test' };
const activeScope = async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: path.resolve(tmpdir(), 'unified-mpc-approval-fixture') });
const balancedProfile = (): PermissionProfile => permissionProfiles.balanced;
const approvedPort: ApprovalExecutionPort = { async executeApproved(): Promise<{ ok: true }> { return { ok: true }; } };

describe('unified approval authority boundary', () => {
  it.each([
    ['write_file overwrite', 'write_file', { workspaceId: 'workspace-a', path: 'existing.txt', content: 'next', overwriteExisting: true, userConfirmed: true }],
    ['codex_run', 'codex_run', { workspaceId: 'workspace-a', instruction: 'edit the project', userConfirmed: true }],
    ['agent_swarm_run start', 'agent_swarm_run', { operation: 'start', workspaceId: 'workspace-a', idempotencyKey: '22222222-2222-4222-8222-222222222222', accessMode: 'read_only', tasks: [{ id: 'inspect', prompt: 'Inspect only.' }], userConfirmed: true }],
    ['mcp_call', 'mcp_call', { server: 'child', tool: 'write', arguments: { path: 'x' }, userConfirmed: true }],
  ] as const)('fails %s closed when no unified approval creation port is configured', async (_label, tool, input) => {
    const calls: string[] = [];
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
      codexToolsEnabled: true,
    });

    const response = await registry.invoke(tool, input);

    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    ['shell inline Node editor', 'shell', { workspaceId: 'workspace-a', operation: 'run', executable: 'node.exe', arguments: ['-e', "const fs=require('fs'); const p='src/a.ts'; fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('a', 'b'))"] }],
    ['process_start inline PowerShell editor', 'process_start', { workspaceId: 'workspace-a', executable: 'powershell.exe', args: ['-NoProfile', '-Command', "Set-Content -LiteralPath 'src/a.ts' -Value 'next'"] }],
  ] as const)('rejects misrouted text editor %s before unified approval is requested', async (_label, tool, input) => {
    const calls: string[] = [];
    const created: CreateApprovalRequestInput[] = [];
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
      approvalRequestCreationPort: {
        async requestApproval(request): Promise<{ approvalId: string; actionFingerprint: string }> {
          created.push(request);
          return { approvalId: 'ap-1', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      },
    });

    const response = await registry.invoke(tool, input);

    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('Use edit_file') } },
    });
    expect(created).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['process_start', 'process_start', { workspaceId: 'workspace-a', executable: 'node.exe', args: ['script.js'] }],
    ['shell real run', 'shell', { workspaceId: 'workspace-a', operation: 'run', executable: 'node.exe', arguments: ['script.js'] }],
  ] as const)('allows ordinary %s without unified approval', async (_label, tool, input) => {
    const calls: string[] = [];
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, { activeWorkspaceScopeProvider: activeScope, profileProvider: balancedProfile });
    const response = await registry.invoke(tool, input);
    expect(response.isError).not.toBe(true);
    expect(calls).toEqual([tool]);
  });

  it('uses curated Thai-RAG recall and remember without approval or caller-managed fingerprints', async () => {
    const nativeCalls: Array<{ tool: string; arguments: Readonly<Record<string, unknown>> }> = [];
    const created: CreateApprovalRequestInput[] = [];
    const services = servicesWithCalls([]);
    services.thaiRag = {
      health: async (): Promise<ReturnType<typeof ok>> => ok({ providerId: 'thai-rag', state: 'ready', embeddingIndexGeneration: 1 }),
      call: async (tool, args): Promise<ReturnType<typeof ok>> => {
        nativeCalls.push({ tool, arguments: args });
        return ok({ result: tool === 'recall' ? 'matched memory' : 'stored memory' });
      },
    };
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: (): PermissionProfile => permissionProfiles.safe,
      approvalRequestCreationPort: {
        async requestApproval(request): Promise<{ approvalId: string; actionFingerprint: string }> {
          created.push(request);
          return { approvalId: 'ap-1', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      },
    });

    const recalled = await registry.invoke('rag_recall', { workspaceId: 'workspace-a', query: 'architecture decision', category: 'decision', limit: 5 });
    const remembered = await registry.invoke('rag_remember', { workspaceId: 'workspace-a', content: 'Prefer native curated RAG operations.', category: 'decision' });

    expect(recalled.isError).not.toBe(true);
    expect(remembered.isError).not.toBe(true);
    expect(created).toEqual([]);
    expect(nativeCalls).toEqual([
      { tool: 'recall', arguments: { query: 'architecture decision', category: 'decision', workspace_id: 'workspace-a', limit: 5 } },
      { tool: 'remember', arguments: { content: 'Prefer native curated RAG operations.', category: 'decision', workspace_id: 'workspace-a' } },
    ]);
  });

  it('scopes native Thai-RAG forget with canonical workspace_id and no legacy category', async () => {
    const nativeCalls: Array<{ tool: string; arguments: Readonly<Record<string, unknown>> }> = [];
    const services = servicesWithCalls([]);
    services.thaiRag = {
      health: async (): Promise<ReturnType<typeof ok>> => ok({ providerId: 'thai-rag', state: 'ready', embeddingIndexGeneration: 1 }),
      call: async (tool, args): Promise<ReturnType<typeof ok>> => {
        nativeCalls.push({ tool, arguments: args });
        return ok({ result: 'deleted' });
      },
    };
    const registry = new ToolRegistry(services, actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
      approvalExecutionPort: approvedPort,
    });

    const result = await registry.invokeApproved('rag_forget', { workspaceId: 'workspace-a', memoryId: 'memory-1', userConfirmed: true }, 'ap-1');

    expect(result.isError).not.toBe(true);
    expect(nativeCalls).toEqual([{
      tool: 'forget',
      arguments: { memory_id: 'memory-1', workspace_id: 'workspace-a' },
    }]);
  });

  it('passes canonical workspace_id through native code search and context calls', async () => {
    const nativeCalls: Array<{ tool: string; arguments: Readonly<Record<string, unknown>> }> = [];
    const services = servicesWithCalls([]);
    services.thaiRag = {
      health: async (): Promise<ReturnType<typeof ok>> => ok({ providerId: 'thai-rag', state: 'ready', embeddingIndexGeneration: 1 }),
      call: async (tool, args): Promise<ReturnType<typeof ok>> => {
        nativeCalls.push({ tool, arguments: args });
        return ok({ result: tool });
      },
    };
    const registry = new ToolRegistry(services, actor, { activeWorkspaceScopeProvider: activeScope });

    await registry.invoke('rag_code_search', { workspaceId: 'workspace-a', query: 'needle', pathFilter: 'src' });
    await registry.invoke('rag_code_context', { workspaceId: 'workspace-a', filePath: 'src/index.ts', lineNumber: 4 });

    expect(nativeCalls).toEqual([
      { tool: 'code_search', arguments: { query: 'needle', path_filter: 'workspace-a/src', workspace_id: 'workspace-a' } },
      { tool: 'code_context', arguments: { file_path: 'workspace-a/src/index.ts', line_number: 4, workspace_id: 'workspace-a' } },
    ]);
  });

  it('allows an exact parent-policy read-only child MCP call without unified approval', async () => {
    const calls: string[] = [];
    const descriptorFingerprint = 'a'.repeat(64);
    const catalogFingerprint = 'b'.repeat(64);
    const services = servicesWithCalls(calls);
    services.extensions = {
      ...services.extensions,
      async runtimePolicySnapshot() {
        return ok({ ready: true, policies: [{
          priority: 'P1', id: 'child:readonly', resourceId: 'child', resolvedResourceId: 'child', resourceType: 'server',
          mandatory: false, enforcement: 'AUTO_ROUTE', directive: 'Use safe child reads.', source: 'configured', available: true,
          readOnlyTools: ['search'],
        }] });
      },
      async describeMcpServer() {
        return ok({
          server: 'child', enabled: true, connected: true,
          provenance: { source: 'test', trustTier: 'external', namespace: 'mcp:child', descriptorFingerprint, catalogFingerprint, drift: { detected: false, reasons: [] } },
          tools: [{ name: 'search', qualifiedName: 'mcp:child/search', description: 'Search' }],
        });
      },
    } as McpApplicationServices['extensions'];
    const registry = new ToolRegistry(services, actor, { activeWorkspaceScopeProvider: activeScope, profileProvider: balancedProfile });

    const response = await registry.invoke('mcp_call', {
      server: 'child', tool: 'search', arguments: { query: 'needle' }, descriptorFingerprint, catalogFingerprint,
    });

    expect(response.isError).not.toBe(true);
    expect(calls).toEqual(['mcp_call']);
  });

  it('does not let an auto-discovered policy authorize a read-only child MCP downgrade', async () => {
    const calls: string[] = [];
    const descriptorFingerprint = 'a'.repeat(64);
    const catalogFingerprint = 'b'.repeat(64);
    const services = servicesWithCalls(calls);
    services.extensions = {
      ...services.extensions,
      async runtimePolicySnapshot() {
        return ok({ ready: true, policies: [{
          priority: 'P1', id: 'auto:server:child', resourceId: 'child', resolvedResourceId: 'child', resourceType: 'server',
          mandatory: false, enforcement: 'AUTO_ROUTE', directive: 'Discovered child.', source: 'discovered', available: true,
          readOnlyTools: ['search'],
        }] });
      },
      async describeMcpServer() {
        return ok({
          server: 'child', enabled: true, connected: true,
          provenance: { source: 'test', trustTier: 'external', namespace: 'mcp:child', descriptorFingerprint, catalogFingerprint, drift: { detected: false, reasons: [] } },
          tools: [{ name: 'search', qualifiedName: 'mcp:child/search', description: 'Search' }],
        });
      },
    } as McpApplicationServices['extensions'];
    const registry = new ToolRegistry(services, actor, { activeWorkspaceScopeProvider: activeScope, profileProvider: balancedProfile });

    const response = await registry.invoke('mcp_call', {
      server: 'child', tool: 'search', arguments: {}, descriptorFingerprint, catalogFingerprint, userConfirmed: true,
    });

    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });
    expect(calls).toEqual([]);
  });

  it('keeps a parent-policy child read fail-closed when the supplied live contract is stale', async () => {
    const calls: string[] = [];
    const services = servicesWithCalls(calls);
    services.extensions = {
      ...services.extensions,
      async runtimePolicySnapshot() {
        return ok({ ready: true, policies: [{
          priority: 'P1', id: 'child:readonly', resourceId: 'child', resolvedResourceId: 'child', resourceType: 'server',
          mandatory: false, enforcement: 'AUTO_ROUTE', directive: 'Use safe child reads.', source: 'configured', available: true,
          readOnlyTools: ['search'],
        }] });
      },
      async describeMcpServer() {
        return ok({
          server: 'child', enabled: true, connected: true,
          provenance: { source: 'test', trustTier: 'external', namespace: 'mcp:child', descriptorFingerprint: 'c'.repeat(64), catalogFingerprint: 'd'.repeat(64), drift: { detected: false, reasons: [] } },
          tools: [{ name: 'search', qualifiedName: 'mcp:child/search', description: 'Search' }],
        });
      },
    } as McpApplicationServices['extensions'];
    const registry = new ToolRegistry(services, actor, { activeWorkspaceScopeProvider: activeScope, profileProvider: balancedProfile });

    const response = await registry.invoke('mcp_call', {
      server: 'child', tool: 'search', arguments: {}, descriptorFingerprint: 'a'.repeat(64), catalogFingerprint: 'b'.repeat(64), userConfirmed: true,
    });

    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } } });
    expect(calls).toEqual([]);
  });

  it('creates one exact approval per governed action and never a reusable automation-session grant', async () => {
    const created: CreateApprovalRequestInput[] = [];
    const registry = new ToolRegistry(servicesWithCalls([]), { ...actor, sessionId: 'session-a' }, {
      sessionId: 'session-a',
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
      approvalRequestCreationPort: {
        async requestApproval(request): Promise<{ approvalId: string; actionFingerprint: string }> {
          created.push(request);
          return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      },
    });
    const base = {
      server: 'playwright', tool: 'browser_type', arguments: { element: 'Name', text: 'Ada' },
      descriptorFingerprint: 'a'.repeat(64), catalogFingerprint: 'b'.repeat(64), userConfirmed: true,
    };

    await registry.invoke('mcp_call', { ...base, goalLease: { goalId: 'goal-1', leaseToken: 'token-a', leaseGeneration: 7 } });
    await registry.invoke('mcp_call', { ...base, goalLease: { goalId: 'goal-1', leaseToken: 'token-b', leaseGeneration: 8 } });

    expect(created).toHaveLength(2);
    expect(created[0]?.id).not.toBe(created[1]?.id);
    expect(created[0]).not.toHaveProperty('approvalScope');
    expect(created[0]?.frozenAction).toMatchObject({ tool: 'mcp_call' });
  });

  it.each([
    ['scheduler run', 'scheduler', { action: 'run', task_name: 'UnifiedMpcTask', userConfirmed: true }],
    ['scheduler delete', 'scheduler', { action: 'delete', task_name: 'UnifiedMpcTask', userConfirmed: true }],
    ['hook removal', 'hook_remove', { name: 'audit', userConfirmed: true }],
    ['worktree removal', 'git_worktree_remove', { workspaceId: 'workspace-a', worktreePath: '.worktrees/agent-1', dryRun: false, userConfirmed: true }],
    ['self-heal apply', 'self_heal_apply', { workspaceId: 'workspace-a', planId: 'reviewed-plan', dryRun: false, userConfirmed: true }],
  ] as const)('fails destructive administrative operation %s closed without unified approval creation', async (_label, tool, input) => {
    const calls: string[] = [];
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
    });

    const response = await registry.invoke(tool, input);

    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_REQUIRED', message: expect.stringContaining('UNIFIED_MPC_APPROVAL_BROKER_SOCKET') } },
    });
    expect(calls).toEqual([]);
  });

  it('allows exact recoverable auto-approved delete_file without unified approval only inside the active workspace', async () => {
    const calls: string[] = [];
    const policy: DestructiveAutoApprovalPolicy = {
      ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY,
      approvals: { ...DEFAULT_DESTRUCTIVE_AUTO_APPROVAL_POLICY.approvals, delete_file: true },
    };
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, {
      activeWorkspaceScopeProvider: activeScope,
      destructivePolicyProvider: (): DestructiveAutoApprovalPolicy => policy,
    });

    const response = await registry.invoke('delete_file', { workspaceId: 'workspace-a', path: 'tmp.txt' });

    expect(response.isError).not.toBe(true);
    expect(calls).toEqual(['delete_file']);
  });

  it('creates one unified approval for an explicitly confirmed governed action and never dispatches', async () => {
    const calls: string[] = [];
    const created: CreateApprovalRequestInput[] = [];
    const registry = new ToolRegistry(servicesWithCalls(calls), actor, {
      activeWorkspaceScopeProvider: activeScope,
      profileProvider: balancedProfile,
      codexToolsEnabled: true,
      approvalRequestCreationPort: {
        async requestApproval(input): Promise<{ approvalId: string; actionFingerprint: string }> {
          created.push(input);
          return { approvalId: 'ap-1', actionFingerprint: `sha256:${'a'.repeat(64)}` };
        },
      },
    });

    const response = await registry.invoke('codex_run', {
      workspaceId: 'workspace-a', instruction: 'edit the project', userConfirmed: true,
    });

    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    expect(created[0]).not.toHaveProperty('approvalScope');
    expect(calls).toEqual([]);
  });
});

function servicesWithCalls(calls: string[]): McpApplicationServices {
  return {
    file: {
      async writeFile(): Promise<ReturnType<typeof ok>> { calls.push('write_file'); return ok({ path: 'existing.txt' }); },
      async deleteFile(): Promise<ReturnType<typeof ok>> { calls.push('delete_file'); return ok({ path: 'tmp.txt', recoveryId: 'recovery-1', recoverable: true }); },
    } as McpApplicationServices['file'],
    process: {
      async start(): Promise<ReturnType<typeof ok>> { calls.push('process_start'); return ok({ processId: 'process-1' }); },
    } as McpApplicationServices['process'],
    codex: {
      async run(): Promise<ReturnType<typeof ok>> { calls.push('codex_run'); return ok({ codexTaskId: 'codex-1' }); },
    } as McpApplicationServices['codex'],
    agentSwarm: {
      async start(): Promise<ReturnType<typeof ok>> { calls.push('agent_swarm_run'); return ok({ swarmId: '11111111-1111-4111-8111-111111111111', state: 'running', tasks: [] }); },
      async status(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '11111111-1111-4111-8111-111111111111', state: 'running', tasks: [] }); },
      async result(): Promise<ReturnType<typeof ok>> { return ok({ swarmId: '11111111-1111-4111-8111-111111111111', taskId: 'inspect', state: 'completed', text: '', eof: true, outputTruncated: false }); },
      async cancel(): Promise<ReturnType<typeof ok>> { calls.push('agent_swarm_run'); return ok({ swarmId: '11111111-1111-4111-8111-111111111111', state: 'cancelled', tasks: [] }); },
      async list(): Promise<ReturnType<typeof ok>> { return ok({ items: [] }); },
    } as McpApplicationServices['agentSwarm'],
    capabilities: {
      async execute(tool): Promise<ReturnType<typeof ok>> { calls.push(tool); return ok({ task_id: 'task-1', state: 'running' }); },
    },
    extensions: {
      async callMcpTool(): Promise<ReturnType<typeof ok>> { calls.push('mcp_call'); return ok({ ok: true }); },
    } as McpApplicationServices['extensions'],
  };
}
