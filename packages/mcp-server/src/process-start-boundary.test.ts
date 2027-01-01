import { describe, expect, it } from 'vitest';
import { ok } from '@unified-mpc/domain';
import { processTools } from './tools/process-tools.js';
import type { McpToolContext, McpToolExecutionContext } from './tools/tool-types.js';
import { ToolRegistry, type ApprovalExecutionPort, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';

const actor = { clientId: 'process-boundary', clientName: 'process-boundary-test' };
const activeScope = async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' });

describe('process_start gateway boundary', () => {
  it('fences an outside absolute cwd for the explicit process_start workspace identity', async () => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);

    // #214: process_start always carries an explicit workspaceId, which is a hard
    // execution identity; an outside cwd is refused outright rather than escalated
    // to the host approval boundary, and approval never overrides it.
    const blocked = await registry.invoke('process_start', {
      workspaceId: 'workspace-a', executable: 'node.exe', args: ['script.js'], cwd: 'E:\\project-b',
    });
    expect(blocked).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
    });
    expect(approvals).toEqual([]);
    expect(starts).toEqual([]);

    const approved = await registry.invoke('process_start', {
      workspaceId: 'workspace-a', executable: 'node.exe', args: ['script.js'], cwd: 'E:\\project-b', userConfirmed: true,
    });
    expect(approved).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspaceId') } },
    });
    expect(approvals).toEqual([]);
    expect(starts).toEqual([]);
  });

  it.each([
    ['rm', ['-rf', 'target']],
    ['powershell.exe', ['-Command', 'Remove-Item target']],
    ['git.exe', ['clean', '-fd']],
  ] as const)('requires confirmation for risky command %s and dispatches only after approval', async (executable, args) => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);

    const blocked = await registry.invoke('process_start', { workspaceId: 'workspace-a', executable, args });
    expect(blocked).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(approvals).toEqual([]);
    expect(starts).toEqual([]);

    const approved = await registry.invokeApproved('process_start', { workspaceId: 'workspace-a', executable, args, userConfirmed: true }, 'ap-1');
    expect(approved.isError).not.toBe(true);
    expect(approvals).toEqual(['ap-1']);
    expect(starts).toHaveLength(1);
  });

  it.each([
    ['cp', ['source', 'target']],
    ['mv.exe', ['source', 'target']],
  ] as const)('allows ordinary non-destructive command %s without confirmation', async (executable, args) => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);
    const response = await registry.invoke('process_start', { workspaceId: 'workspace-a', executable, args });
    expect(response.isError).not.toBe(true);
    expect(approvals).toEqual([]);
    expect(starts).toHaveLength(1);
  });

  it('anchors missing and relative cwd values to the host active workspace without prompting for ordinary execution', async () => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);

    const missing = await registry.invoke('process_start', { workspaceId: 'workspace-a', executable: 'node.exe', args: ['script.js'] });
    const relative = await registry.invoke('process_start', { workspaceId: 'workspace-a', executable: 'node.exe', args: ['script.js'], cwd: 'tools' });

    expect(missing.isError).not.toBe(true);
    expect(relative.isError).not.toBe(true);
    expect(approvals).toEqual([]);
    expect(starts).toEqual([
      expect.objectContaining({ cwd: 'E:\\project-a' }),
      expect.objectContaining({ cwd: 'E:\\project-a\\tools' }),
    ]);
  });

  it.each([
    ['gh', ['pr', 'merge', '275']],
    ['gh.exe', ['--repo', 'soulzerox/Unified-MPC-Server', 'pr', 'merge', '275', '--merge']],
    ['bash', ['-lc', 'gh pr merge 275 --merge']],
  ] as const)('hard-blocks unscoped PR merge via process_start even when confirmed: %s', async (executable, args) => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);
    const response = await registry.invokeApproved('process_start', {
      workspaceId: 'workspace-a', executable, args, userConfirmed: true,
    }, 'ap-1');
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(approvals).toEqual([]);
    expect(starts).toEqual([]);
  });

  it('hard-blocks machine-level destructive execution even when confirmed', async () => {
    const approvals: unknown[] = [];
    const starts: unknown[] = [];
    const registry = registryWithCapture(starts, approvals);
    const response = await registry.invokeApproved('process_start', { workspaceId: 'workspace-a', executable: 'shutdown.exe', args: ['/s'], userConfirmed: true }, 'ap-1');
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(approvals).toEqual([]);
    expect(starts).toEqual([]);
  });

  it('forwards only valid invocation trace ids to direct and project process starts', async () => {
    const traceId = '4'.repeat(32);
    const observedTraceIds: Array<string | undefined> = [];
    const context = {
      actor,
      services: {
        process: {
          async start(_actor: unknown, _workspaceId: string, _request: unknown, _signal?: AbortSignal, _authorization?: unknown, observed?: string) {
            observedTraceIds.push(observed);
            return ok({ processId: 'process-1' });
          },
          async startProjectCommand(
            _actor: unknown,
            _workspaceId: string,
            _kind: unknown,
            _signal?: AbortSignal,
            _userConfirmed?: boolean,
            _approvedCommand?: unknown,
            _authorization?: unknown,
            observed?: string,
          ) {
            observedTraceIds.push(observed);
            return ok({ processId: 'process-2' });
          },
        },
      },
    } as unknown as McpToolContext;
    const tools = processTools(context);
    const calls: ReadonlyArray<readonly [string, unknown]> = [
      ['process_start', { workspaceId: 'workspace-a', executable: 'node', args: [] }],
      ['project_test', { workspaceId: 'workspace-a' }],
    ];
    const cases: ReadonlyArray<{ readonly executionContext?: McpToolExecutionContext; readonly expected?: string }> = [
      { executionContext: { traceContext: { traceId } }, expected: traceId },
      { executionContext: { traceContext: { traceId: 'not-a-trace-id' } } },
      {},
    ];
    const signal = new AbortController().signal;

    for (const testCase of cases) {
      for (const [name, input] of calls) {
        const tool = tools.find((candidate) => candidate.name === name);
        if (tool === undefined) throw new Error(`Missing process tool: ${name}`);
        await tool.execute(input, signal, undefined, undefined, testCase.executionContext);
      }
      expect(observedTraceIds.splice(0)).toEqual([testCase.expected, testCase.expected]);
    }
  });
});

function registryWithCapture(starts: unknown[], approvals: unknown[]): ToolRegistry {
  const services: McpApplicationServices = {
    process: {
      async start(_actor, _workspaceId, request): Promise<ReturnType<typeof ok>> {
        starts.push(request);
        return ok({ processId: 'process-1' });
      },
    } as McpApplicationServices['process'],
  };
  const approvalExecutionPort: ApprovalExecutionPort = {
    async executeApproved(approvalId): Promise<ReturnType<typeof ok>> {
      approvals.push(approvalId);
      return ok(undefined);
    },
  };
  return new ToolRegistry(services, actor, {
    activeWorkspaceScopeProvider: activeScope,
    approvalExecutionPort,
  });
}
