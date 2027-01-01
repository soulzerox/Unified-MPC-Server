import { describe, expect, it } from 'vitest';
import { ok } from '@unified-mpc/domain';
import { ContextEconomyRuntime } from './context-economy.js';
import { gitTools } from './tools/git-tools.js';
import type { McpToolContext, McpToolExecutionContext } from './tools/tool-types.js';
import { ToolRegistry, type McpApplicationServices, type WorkspaceScope } from './tool-registry.js';

const actor = { clientId: 'git-denial', clientName: 'git-denial-test' };
const activeScope = async (): Promise<WorkspaceScope | null> => ({ workspaceId: 'workspace-a', rootPath: 'E:\\project-a' });

describe('Git destructive deny boundary', () => {
  it.each([
    ['ambiguous checkout path', ['checkout', 'src/file.ts']],
    ['force branch rename', ['branch', '-M', 'old', 'existing']],
    ['force branch copy', ['branch', '-C', 'source', 'existing']],
  ] as const)('denies confirmed %s before approval creation and backend dispatch', async (_label, args) => {
    let backendCalls = 0;
    const registry = new ToolRegistry({
      git: {
        async run(): Promise<ReturnType<typeof ok>> {
          backendCalls += 1;
          return ok({ exitCode: 0, stdout: '', stderr: '' });
        },
      } as McpApplicationServices['git'],
    }, actor, {
      activeWorkspaceScopeProvider: activeScope,
    });

    const response = await registry.invoke('git', { workspaceId: 'workspace-a', args, userConfirmed: true });

    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
    expect(backendCalls).toBe(0);
  });
});

describe('Git tool trace normalization', () => {
  it('forwards only valid invocation trace ids to every Git service call', async () => {
    const traceId = '4'.repeat(32);
    const observedTraceIds: Array<string | undefined> = [];
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        git: {
          async status(_actor: unknown, _workspaceId: string, _signal?: AbortSignal, observed?: string) {
            observedTraceIds.push(observed);
            return ok({ entries: [] });
          },
          async diff(_actor: unknown, _workspaceId: string, _request: unknown, _signal?: AbortSignal, observed?: string) {
            observedTraceIds.push(observed);
            return ok({ patch: '', truncated: false });
          },
          async log(_actor: unknown, _workspaceId: string, _request: unknown, _signal?: AbortSignal, observed?: string) {
            observedTraceIds.push(observed);
            return ok({ entries: [], truncated: false });
          },
          async run(_actor: unknown, request: { readonly traceId?: string }) {
            observedTraceIds.push(request.traceId);
            return ok({ exitCode: 0, stdout: '', stderr: '' });
          },
          async publishPreflight(_actor: unknown, request: { readonly traceId?: string }) {
            observedTraceIds.push(request.traceId);
            return ok({
              remote: 'origin', branch: 'goal/publish', head: '0'.repeat(40), defaultBranches: [],
              protectedBranch: false, targets: ['https://example.invalid'], runtime: { ready: true }, approval: 'missing',
            });
          },
          async approvePublish(_actor: unknown, request: { readonly traceId?: string }) {
            observedTraceIds.push(request.traceId);
            return ok({
              approvalId: 'approval-1', workspaceId: 'workspace-1', remote: 'origin', branch: 'goal/publish',
              expectedSha: '0'.repeat(40), approvedBy: 'test', approvedAt: 0, expiresAt: 1,
            });
          },
          async publish(_actor: unknown, request: { readonly traceId?: string }) {
            observedTraceIds.push(request.traceId);
            return ok({
              remote: 'origin', branch: 'goal/publish', sha: '0'.repeat(40), targets: ['file'], approvalId: 'approval-1',
            });
          },
        },
      },
    } as unknown as McpToolContext;
    const tools = gitTools(context);
    const calls: ReadonlyArray<readonly [string, unknown]> = [
      ['git_status', { workspaceId: 'workspace-1' }],
      ['git_diff', { workspaceId: 'workspace-1' }],
      ['git_log', { workspaceId: 'workspace-1' }],
      ['git', { args: ['status'], workspaceId: 'workspace-1', userConfirmed: true }],
      ['git_publish_preflight', { remote: 'origin', branch: 'goal/publish', workspaceId: 'workspace-1' }],
      ['publish_approve', { remote: 'origin', branch: 'goal/publish', expectedSha: '0'.repeat(40), workspaceId: 'workspace-1', userConfirmed: true }],
      ['git_publish', { remote: 'origin', branch: 'goal/publish', expectedSha: '0'.repeat(40), approvalId: 'approval-1', workspaceId: 'workspace-1' }],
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
        if (tool === undefined) throw new Error(`Missing Git tool: ${name}`);
        await tool.execute(input, signal, undefined, undefined, testCase.executionContext);
      }
      expect(observedTraceIds.splice(0)).toEqual(Array(7).fill(testCase.expected));
    }
  });
});
