import { describe, expect, it } from 'vitest';
import { appError, err, ok } from '@unified-mpc/domain';
import { ContextEconomyRuntime } from '../context-economy.js';
import { ActivityTracker, type ActivitySinkEvent } from '../activity-tracker.js';
import { ToolRegistry } from '../tool-registry.js';
import { HarnessActivationLedger, hashHarnessText } from '../harness-runtime.js';
import { goalTools } from './goal-tools.js';
import { mcpBridgeTools } from './mcp-bridge-tools.js';
import { skillTools } from './skill-tools.js';
import type { McpToolContext, McpToolDefinition, McpToolExecutionContext } from './tool-types.js';

const actor = { clientId: 'chatgpt-web-client', clientName: 'ChatGPT Web', sessionId: 'session-a' };

function tool(context: McpToolContext, name: string): McpToolDefinition {
  const found = goalTools(context).find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`Missing goal tool ${name}`);
  return found;
}

describe('durable goal MCP tools', () => {
  it('publishes typed schemas and safe permission annotations', () => {
    const context = { actor, contextEconomy: new ContextEconomyRuntime(), services: {} } as McpToolContext;
    const byName = new Map(goalTools(context).map((entry) => [entry.name, entry]));
    expect([...byName.keys()]).toEqual(['run_goal', 'retry_goal_workspace_admission', 'rebase_goal_workspace', 'get_goal', 'checkpoint_goal', 'finish_goal', 'cancel_goal', 'reconcile_goals', 'reconcile_goal_worktrees', 'list_goals']);
    expect(byName.get('reconcile_goal_worktrees')).toMatchObject({
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    expect(byName.get('reconcile_goal_worktrees')?.description).toContain('Read-only lifecycle inspection');
    expect(byName.get('reconcile_goal_worktrees')?.parse({})).toMatchObject({ ok: true });
    expect(byName.get('reconcile_goal_worktrees')?.parse({ workspaceId: 'workspace-1' })).toMatchObject({ ok: true, value: { workspaceId: 'workspace-1' } });
    expect(byName.get('reconcile_goal_worktrees')?.parse({ workspaceId: 'workspace-1', apply: true })).toMatchObject({ ok: false });
    expect(byName.get('run_goal')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: false } });
    expect(byName.get('retry_goal_workspace_admission')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: false } });
    expect(byName.get('rebase_goal_workspace')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: true } });
    expect(byName.get('rebase_goal_workspace')?.description).toContain('BASE_STALE');
    expect(byName.get('rebase_goal_workspace')?.description).toContain('durable goal checkpoint');
    expect(byName.get('rebase_goal_workspace')?.parse({
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-token', leaseGeneration: 1, expectedAdmissionGeneration: 2,
    })).toMatchObject({ ok: true });
    expect(byName.get('rebase_goal_workspace')?.parse({
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-token', leaseGeneration: 1,
    })).toMatchObject({ ok: false });
    expect(byName.get('rebase_goal_workspace')?.parse({
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-token', leaseGeneration: 1,
      expectedAdmissionGeneration: 2, force: true,
    })).toMatchObject({ ok: false });
    expect(byName.get('get_goal')).toMatchObject({ permission: 'READ', annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(byName.get('list_goals')).toMatchObject({ permission: 'READ', annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(byName.get('list_goals')?.description).toContain('Returns a summary row per goal by default');
    expect(byName.get('list_goals')?.parse({})).toMatchObject({ ok: true, value: { limit: 50, detail: 'summary' } });
    expect(byName.get('list_goals')?.parse({ detail: 'full' })).toMatchObject({ ok: true, value: { detail: 'full' } });
    expect(byName.get('list_goals')?.parse({ detail: 'everything' })).toMatchObject({ ok: false });
    expect(byName.get('checkpoint_goal')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: false } });
    expect(byName.get('finish_goal')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: false } });
    expect(byName.get('cancel_goal')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: true } });
    expect(byName.get('reconcile_goals')).toMatchObject({ permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } });
    expect(byName.get('finish_goal')?.description).toContain('must be called before any completion report');
    expect(byName.get('finish_goal')?.description).toContain('even when scheduling was disabled');
    expect(byName.get('finish_goal')?.description).toContain('completionState=pending_native_cleanup');
    expect(byName.get('finish_goal')?.description).toContain('call finish_goal again');
    expect(byName.get('cancel_goal')?.description).toContain('aborts in-flight fenced MCP requests');
    expect(byName.get('cancel_goal')?.description).toContain('status=skipped');
    expect(byName.get('cancel_goal')?.description).toContain('provider that is unavailable');
    expect(byName.get('run_goal')?.description).toContain('before the first mutation of any non-trivial multi-step change');
    expect(byName.get('run_goal')?.description).toContain('hourly recurring watchdog');
    expect(byName.get('run_goal')?.description).toContain('scheduledContinuation=auto');
    expect(byName.get('run_goal')?.description).toContain('without waiting for the user to type continue/ทำต่อ');
    expect(byName.get('checkpoint_goal')?.description).toContain('exactly one confirmed Native ChatGPT hourly recurring watchdog');
    expect(byName.get('checkpoint_goal')?.description).toContain('execution mode may remain unverified');
    expect(byName.get('run_goal')?.description).toContain('never substitutes browser/DOM automation');

    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key' })).toMatchObject({ ok: true, value: { scheduledContinuation: 'auto' } });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', scheduledContinuation: 'off' })).toMatchObject({ ok: true, value: { scheduledContinuation: 'off' } });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', ponytailMode: 'full' })).toMatchObject({ ok: true, value: { ponytailMode: 'full' } });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', ponytailMode: 'inherit' })).toMatchObject({ ok: false });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', leaseSeconds: 5 })).toMatchObject({ ok: false });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', leaseSeconds: 600 })).toMatchObject({ ok: true });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', leaseSeconds: 601 })).toMatchObject({ ok: false });
    expect(byName.get('run_goal')?.parse({ workspaceId: 'workspace-1', goalKey: 'stable-key', leaseSeconds: 3_600 })).toMatchObject({ ok: false });
    expect(byName.get('checkpoint_goal')?.parse({ goalId: 'goal-1' })).toMatchObject({ ok: false });
    expect(byName.get('checkpoint_goal')?.parse({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'verify', summary: 'check',
      stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [],
      trackedTasks: [{ taskId: 'job-1', provider: 'shell', role: 'blocking_job', cancelWithGoal: true }], ponytailMode: 'inherit',
    })).toMatchObject({ ok: true, value: { ponytailMode: 'inherit' } });
    const pin = { repositoryId: 'repo-1', generationId: `sha256:${'a'.repeat(64)}` };
    expect(byName.get('checkpoint_goal')?.parse({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'verify', summary: 'check',
      stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], trackedTasks: [],
      structuralGenerationPins: [pin],
    })).toMatchObject({ ok: true, value: { structuralGenerationPins: [pin] } });
    expect(byName.get('checkpoint_goal')?.parse({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'verify', summary: 'check',
      stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], trackedTasks: [],
      structuralGenerationPins: [{ ...pin, extra: true }],
    })).toMatchObject({ ok: false });
    expect(byName.get('checkpoint_goal')?.parse({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'verify', summary: 'check',
      stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], trackedTasks: [],
      structuralGenerationPins: [{ repositoryId: 'r', generationId: 'x'.repeat(257) }],
    })).toMatchObject({ ok: false });
    expect(byName.get('checkpoint_goal')?.parse({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'verify', summary: 'check',
      stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], activeTaskIds: ['job-1'],
      trackedTasks: [{ taskId: 'job-1', provider: 'shell', role: 'blocking_job', cancelWithGoal: true }],
    })).toMatchObject({ ok: false });
    expect(byName.get('cancel_goal')?.parse({ goalId: 'goal-1', expectedRevision: 1, summary: 'stop', evidence: [] })).toMatchObject({ ok: true });
    expect(byName.get('cancel_goal')?.parse({ goalId: 'goal-1', leaseToken: 'old-token', expectedRevision: 1, summary: 'stop', evidence: [] })).toMatchObject({ ok: false });
    expect(byName.get('get_goal')?.parse({})).toMatchObject({ ok: false });
    expect(byName.get('get_goal')?.parse({ goalId: 'goal-1', workspaceId: 'workspace-1', goalKey: 'key' })).toMatchObject({ ok: false });
  });

  it('forwards structuralGenerationPins from checkpoint_goal to the goal service (#131)', async () => {
    let forwarded: unknown;
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async checkpointGoal(_actor: unknown, request: unknown) {
            forwarded = request;
            return ok({ goalId: 'goal-1', revision: 2, status: 'active' });
          },
        },
      },
    } as unknown as McpToolContext;
    const pin = { repositoryId: 'repo-1', generationId: `sha256:${'a'.repeat(64)}` };
    const result = await tool(context, 'checkpoint_goal').execute({
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 1, currentPhase: 'implement',
      summary: 'pin generation', stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [],
      trackedTasks: [], structuralGenerationPins: [pin],
    }, new AbortController().signal);
    expect(result).toMatchObject({ ok: true });
    expect(forwarded).toMatchObject({ structuralGenerationPins: [pin] });
  });

  it('routes a project run_goal through a Goal Workspace and returns its admission generation', async () => {
    const orchestration: string[] = [];
    let runRequest: unknown;
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goalRunWorkspace: {
          async resolveRunWorkspace(_actor: unknown, request: { workspaceId: string; goalKey: string }) {
            orchestration.push(`resolve:${request.workspaceId}:${request.goalKey}`);
            return ok({
              workspaceId: 'goal-workspace-1',
              canonicalAdmission: { status: 'skipped', reason: 'repository_mismatch', detail: 'origin maps to another repository' },
            });
          },
          async admitRunWorkspace(_actor: unknown, request: {
            workspaceId: string;
            goalId: string;
            leaseGeneration: number;
            leaseExpiresAt: string;
          }) {
            orchestration.push(`admit:${request.workspaceId}:${request.goalId}:${request.leaseGeneration}`);
            return ok({ admissionGeneration: 4 });
          },
        },
        goals: {
          async runGoal(_actor: unknown, request: unknown) {
            runRequest = request;
            return ok({
              goalId: 'goal-1',
              goalKey: 'stable-key',
              status: 'active',
              revision: 0,
              acquired: true,
              leaseToken: 'lease-secret',
              leaseGeneration: 4,
              leaseActivitySeq: 0,
              leaseExpiresAt: '2026-08-26T00:10:00.000Z',
              currentPhase: 'created',
              plan: { steps: [] },
              completedSteps: [],
              pendingSteps: [],
              nextAction: 'Start work.',
              blockers: [],
              activeTaskIds: [],
              trackedTasks: [],
              ponytailMode: 'inherit',
              lastCheckpoint: null,
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({
      workspaceId: 'project-1',
      goalKey: 'stable-key',
      scheduledContinuation: 'off',
    }, new AbortController().signal);

    expect(runRequest).toMatchObject({ workspaceId: 'goal-workspace-1', goalKey: 'stable-key' });
    expect(orchestration).toEqual([
      'resolve:project-1:stable-key',
      'admit:goal-workspace-1:goal-1:4',
    ]);
    expect(result).toMatchObject({
      ok: true,
      value: {
        acquired: true,
        goalId: 'goal-1',
        workspaceId: 'goal-workspace-1',
        admissionGeneration: 4,
        canonicalAdmission: { status: 'skipped', reason: 'repository_mismatch', detail: 'origin maps to another repository' },
      },
    });
  });

  it('preserves a newly acquired goal lease when writer admission fails after acquisition', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goalRunWorkspace: {
          async resolveRunWorkspace() {
            return ok({
              workspaceId: 'goal-workspace-1',
              canonicalAdmission: { status: 'skipped', reason: 'repository_unknown', detail: 'no origin remote' },
            });
          },
          async admitRunWorkspace() { return err(appError('CONFLICT', 'writer admission temporarily unavailable', true)); },
        },
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-1', goalKey: 'stable-key', status: 'active', revision: 0,
              acquired: true, leaseToken: 'must-not-be-lost', leaseGeneration: 8,
              leaseExpiresAt: '2026-10-01T12:00:00.000Z', currentPhase: 'created',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Retry admission.',
              blockers: [], activeTaskIds: [], trackedTasks: [], lastCheckpoint: null,
            });
          },
        },
      },
    } as unknown as McpToolContext;
    const result = await tool(context, 'run_goal').execute({
      workspaceId: 'parent-project', goalKey: 'stable-key', scheduledContinuation: 'off',
    }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        outcome: 'admission_required',
        acquired: true,
        leaseToken: 'must-not-be-lost',
        leaseGeneration: 8,
        workspaceId: 'goal-workspace-1',
        admissionRequired: true,
        nextRequiredAction: 'retry_goal_workspace_admission_with_current_lease',
        canonicalAdmission: { status: 'skipped', reason: 'repository_unknown', detail: 'no origin remote' },
      },
    });
  });

  it('recovers a pending admission using the exact existing lease without creating a new goal', async () => {
    let received: unknown;
    const services = {
      goalRunWorkspace: {
        async recoverRunWorkspace(_actor: unknown, request: unknown): Promise<unknown> {
          received = request;
          return ok({ admissionGeneration: 11 });
        },
      },
    };
    const registry = new ToolRegistry(services as unknown as McpToolContext['services'], actor, {
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'parent-project', rootPath: 'E:\\parent' }),
    });
    const response = await registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 8,
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      outcome: 'admitted', admissionRequired: false, admissionGeneration: 11,
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseGeneration: 8,
    });
    expect(received).toEqual({
      workspaceId: 'goal-workspace-1', goalId: 'goal-1',
      leaseToken: 'current-token', leaseGeneration: 8,
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('forwards an explicit guarded rebase and flattens both safe outcomes', async () => {
    const requests: unknown[] = [];
    let outcome: 'REBASED' | 'RECOVERY_REQUIRED' = 'REBASED';
    const registry = new ToolRegistry({
      goalRunWorkspace: {
        async rebaseRunWorkspace(_actor: unknown, request: unknown): Promise<unknown> {
          requests.push(request);
          return outcome === 'REBASED'
            ? ok({
                status: 'REBASED',
                operationId: 'rebase-1',
                oldHead: 'a'.repeat(40),
                newHead: 'b'.repeat(40),
                oldBaseSha: 'c'.repeat(40),
                newBaseSha: 'd'.repeat(40),
                checkpointId: 'checkpoint-1',
                recoveryRef: 'refs/unified-mpc/recovery/rebase/rebase-1',
                canonicalAdmission: { status: 'skipped', reason: 'commit_not_live' },
              })
            : ok({ status: 'RECOVERY_REQUIRED', reason: 'dirty_workspace' });
        },
      },
    } as unknown as McpToolContext['services'], actor, {
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'parent-project', rootPath: 'E:\\parent' }),
    });
    const request = {
      workspaceId: 'goal-workspace-1',
      goalId: 'goal-1',
      leaseToken: 'current-token',
      leaseGeneration: 8,
      expectedAdmissionGeneration: 3,
    };

    const rebased = await registry.invoke('rebase_goal_workspace', request);
    expect(rebased.isError).not.toBe(true);
    expect(rebased.structuredContent).toMatchObject({
      outcome: 'rebased',
      status: 'REBASED',
      workspaceId: 'goal-workspace-1',
      goalId: 'goal-1',
      canonicalAdmission: { status: 'skipped', reason: 'commit_not_live' },
    });

    outcome = 'RECOVERY_REQUIRED';
    const refused = await registry.invoke('rebase_goal_workspace', request);
    expect(refused.isError).not.toBe(true);
    expect(refused.structuredContent).toMatchObject({
      outcome: 'recovery_required',
      status: 'RECOVERY_REQUIRED',
      reason: 'dirty_workspace',
    });
    expect(requests).toMatchObject([request, request]);
    for (const received of requests) {
      expect(received).toMatchObject({ traceId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    }
  });

  it('forwards the bounded execution trace id from run_goal and guarded rebase (#136)', async () => {
    const traceId = '4'.repeat(32);
    const executionContext = {
      traceContext: { traceId, traceParent: `00-${traceId}-${'a'.repeat(16)}-01` },
    };
    let resolveRequest: unknown;
    let rebaseRequest: unknown;
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goalRunWorkspace: {
          async resolveRunWorkspace(_actor: unknown, request: unknown) {
            resolveRequest = request;
            return ok({ workspaceId: 'goal-workspace-1' });
          },
          async admitRunWorkspace() { return ok({ admissionGeneration: 1 }); },
          async rebaseRunWorkspace(_actor: unknown, request: unknown) {
            rebaseRequest = request;
            return ok({ status: 'RECOVERY_REQUIRED', reason: 'dirty_workspace' });
          },
        },
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-1', goalKey: 'stable-key', status: 'active', revision: 0,
              acquired: true, leaseToken: 'lease-secret', leaseGeneration: 1,
              leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'created',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Start work.',
              blockers: [], activeTaskIds: [], trackedTasks: [], lastCheckpoint: null,
            });
          },
        },
      },
    } as unknown as McpToolContext;
    const signal = new AbortController().signal;

    const run = await tool(context, 'run_goal').execute({
      workspaceId: 'project-1', goalKey: 'stable-key', scheduledContinuation: 'off',
    }, signal, undefined, undefined, executionContext);
    expect(run.ok).toBe(true);
    expect(resolveRequest).toEqual({ workspaceId: 'project-1', goalKey: 'stable-key', traceId });

    const rebaseInput = {
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'lease-secret',
      leaseGeneration: 1, expectedAdmissionGeneration: 1,
    };
    const rebase = await tool(context, 'rebase_goal_workspace').execute(
      rebaseInput, signal, undefined, undefined, executionContext,
    );
    expect(rebase.ok).toBe(true);
    expect(rebaseRequest).toEqual({ ...rebaseInput, traceId });
  });

  it('forwards only a bounded execution trace id from finish_goal and reconcile_goal_worktrees (#136)', async () => {
    const traceId = '5'.repeat(32);
    const cases: Array<{ readonly executionContext?: { readonly traceContext: { readonly traceId: string; readonly traceParent: string } }; readonly expected: string | undefined }> = [
      { executionContext: { traceContext: { traceId, traceParent: `00-${traceId}-${'a'.repeat(16)}-01` } }, expected: traceId },
      { executionContext: { traceContext: { traceId: 'malformed', traceParent: 'not-a-traceparent' } }, expected: undefined },
      { expected: undefined },
    ];
    const finishInput = {
      goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 3,
      status: 'completed', summary: 'done', evidence: [],
    };
    for (const testCase of cases) {
      let finishRequest: unknown;
      let worktreeRequest: unknown;
      const context = {
        actor,
        contextEconomy: new ContextEconomyRuntime(),
        services: {
          goals: {
            async finishGoal(_actor: unknown, request: unknown) {
              finishRequest = request;
              return ok({ goalId: 'goal-1', status: 'completed' });
            },
          },
          goalWorktrees: {
            async classify(request: unknown) {
              worktreeRequest = request;
              return ok({ integrationBase: 'origin/main', entries: [], safeToCleanCount: 0, keepCount: 0 });
            },
          },
        },
      } as unknown as McpToolContext;
      const signal = new AbortController().signal;

      const finished = await tool(context, 'finish_goal').execute(
        finishInput, signal, undefined, undefined, testCase.executionContext,
      );
      expect(finished.ok).toBe(true);
      expect(finishRequest).toEqual({
        ...finishInput,
        ...(testCase.expected === undefined ? {} : { traceId: testCase.expected }),
      });

      const classified = await tool(context, 'reconcile_goal_worktrees').execute(
        { workspaceId: 'workspace-1' }, signal, undefined, undefined, testCase.executionContext,
      );
      expect(classified.ok).toBe(true);
      expect(worktreeRequest).toEqual({
        actor: { clientId: actor.clientId, sessionId: actor.sessionId },
        workspaceId: 'workspace-1',
        ...(testCase.expected === undefined ? {} : { traceId: testCase.expected }),
      });
    }
  });

  it('forwards only a bounded execution trace id from skills_remove and mcp_remove (#136)', async () => {
    const traceId = '6'.repeat(32);
    const cases: Array<{ readonly executionContext?: McpToolExecutionContext; readonly expected: string | undefined }> = [
      { executionContext: { traceContext: { traceId, traceParent: `00-${traceId}-${'b'.repeat(16)}-01` } }, expected: traceId },
      { executionContext: { traceContext: { traceId: 'malformed', traceParent: 'not-a-traceparent' } }, expected: undefined },
      { expected: undefined },
    ];
    for (const testCase of cases) {
      const skillRequests: unknown[] = [];
      const serverRequests: unknown[] = [];
      const context = {
        actor,
        contextEconomy: new ContextEconomyRuntime(),
        services: {
          extensions: {
            async removeSkill(input: unknown) {
              skillRequests.push(input);
              return ok({ name: 'demo-skill', removedPaths: [], legacyDuplicates: [] });
            },
            async removeServer(input: unknown) {
              serverRequests.push(input);
              return ok({
                name: 'demo-server', updatedConfigFiles: [], processTerminated: true,
                removedPaths: [], recoveryStatus: 'completed', recoveryIds: [], legacyDuplicates: [],
              });
            },
          },
        },
      } as unknown as McpToolContext;
      const signal = new AbortController().signal;
      const skillsRemove = skillTools(context).find((entry) => entry.name === 'skills_remove');
      const mcpRemove = mcpBridgeTools(context).find((entry) => entry.name === 'mcp_remove');
      if (skillsRemove === undefined || mcpRemove === undefined) throw new Error('removal tools are not registered');

      const skillResult = await skillsRemove.execute(
        { name: 'demo-skill' }, signal, undefined, undefined, testCase.executionContext,
      );
      expect(skillResult.ok).toBe(true);
      expect(skillRequests).toEqual([{
        name: 'demo-skill',
        ...(testCase.expected === undefined ? {} : { traceId: testCase.expected }),
      }]);

      const serverResult = await mcpRemove.execute(
        { name: 'demo-server' }, signal, undefined, undefined, testCase.executionContext,
      );
      expect(serverResult.ok).toBe(true);
      expect(serverRequests).toEqual([{
        name: 'demo-server',
        ...(testCase.expected === undefined ? {} : { traceId: testCase.expected }),
      }]);
    }
  });

  it('passes an exact bounded staged-recovery proof without weakening lease ownership', async () => {
    let received: unknown;
    const registry = new ToolRegistry({
      goalRunWorkspace: {
        async recoverRunWorkspace(_actor: unknown, request: unknown): Promise<unknown> {
          received = request;
          return ok({ admissionGeneration: 12 });
        },
      },
    } as unknown as McpToolContext['services'], actor, {
      activeWorkspaceScopeProvider: async (): Promise<{ workspaceId: string; rootPath: string }> => ({ workspaceId: 'parent-project', rootPath: 'E:\\parent' }),
    });
    const stagedRecovery = {
      expectedAdmissionGeneration: 11,
      expectedWorkspaceHead: 'a'.repeat(40),
      expectedStagedPaths: ['src/a.ts', 'src/b.ts'],
      expectedStagedDiffSha256: 'b'.repeat(64),
    };
    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token',
      leaseGeneration: 8, stagedRecovery,
    })).resolves.toMatchObject({ structuredContent: { outcome: 'admitted', admissionGeneration: 12 } });
    expect(received).toEqual({
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token',
      leaseGeneration: 8, stagedRecovery,
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('passes an exact bounded unstaged-recovery proof without weakening lease ownership', async () => {
    let received: unknown;
    let recoveries = 0;
    const nativeRagCalls: string[] = [];
    // The unstaged target must be readable and hash-bindable: prepare_code_change
    // refuses to authorize a path whose current content it cannot bind to the
    // provider's pre-edit evidence.
    const unstagedTargetContent = '# generated lifecycle report\n';
    const services = {
      file: {
        async readFile(_actor: unknown, _workspaceId: string, request: { path: string }) {
          if (request.path === 'AGENTS.md') return ok({ path: request.path, content: '# Rules\nUse mandatory native pre-edit checks.\n', startLine: 1, endLine: 2 });
          if (request.path === 'docs/generated.md') return ok({ path: request.path, content: unstagedTargetContent, startLine: 1, endLine: 2 });
          return err(appError('FILE_NOT_FOUND', `missing ${request.path}`));
        },
      },
      git: {
        async observeWorkspace() {
          return ok({
            repositoryIdentity: 'repo-1', gitCommonDirIdentity: 'common-1', worktreeIdentity: 'worktree-1',
            branch: 'goal/one', head: 'c'.repeat(40), statusEntries: [], dirtyFingerprint: 'dirty-1', stagedFingerprint: 'staged-1',
          });
        },
      },
      thaiRag: {
        async health() {
          return ok({
            providerId: 'thai-rag' as const,
            state: 'ready',
            embeddingIndexGeneration: 1,
            components: {
              workerReachable: true,
              sqliteAvailable: true,
              ftsAvailable: true,
              vectorStoreAvailable: true,
              embedderAvailable: true,
              lexicalRetrievalAvailable: true,
              semanticRetrievalAvailable: true,
              activeJobs: [],
            },
          });
        },
        async call(toolName: string) {
          nativeRagCalls.push(toolName);
          if (toolName !== 'pre_edit_context') return ok({ called: true, tool: toolName });
          return ok({
            status: 'ok',
            evidence_state: 'evidence_available',
            can_proceed: true,
            evidence_fresh: true,
            target_sha256: hashHarnessText(unstagedTargetContent),
          });
        },
      },
      extensions: {
        async runtimePolicySnapshot() {
          return ok({ ready: true, policies: [{
            priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resolvedResourceId: 'agents-skills/ask-matt',
            resourceType: 'skill', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true,
          }] });
        },
        async readSkill(input: { skillId: string }) {
          return ok({ id: input.skillId, name: 'ask-matt', description: 'Router', source: 'agents-skills', path: '/skills/ask-matt/SKILL.md', content: '# Ask Matt' });
        },
        async bootstrapMandatoryMcpServers() {
          return ok({ ready: true, servers: [] });
        },
      },
      goalRunWorkspace: {
        async recoverRunWorkspace(_actor: unknown, request: unknown): Promise<unknown> {
          recoveries += 1;
          received = request;
          return ok({ admissionGeneration: 13 });
        },
      },
    } as unknown as McpToolContext['services'];
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'unstaged-recovery-session',
      activeWorkspaceScopeProvider: async (): Promise<{ workspaceId: string; rootPath: string }> => ({
        workspaceId: 'goal-workspace-1',
        rootPath: '/tmp/goal-workspace-1',
      }),
    });
    const unstagedRecovery = {
      expectedAdmissionGeneration: 12,
      expectedWorkspaceHead: 'c'.repeat(40),
      expectedUnstagedPaths: ['docs/generated.md'],
      expectedUnstagedDiffSha256: 'd'.repeat(64),
    };

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'goal-workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token',
      leaseGeneration: 8, unstagedRecovery,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('prepare_code_change') } },
    });
    expect(recoveries).toBe(0);

    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'goal-workspace-1',
      filePath: 'docs/generated.md',
    })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);

    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token',
      leaseGeneration: 8, unstagedRecovery,
    })).resolves.toMatchObject({ structuredContent: { outcome: 'admitted', admissionGeneration: 13 } });
    expect(received).toEqual({
      workspaceId: 'goal-workspace-1', goalId: 'goal-1', leaseToken: 'current-token',
      leaseGeneration: 8, unstagedRecovery,
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(recoveries).toBe(1);
  });

  it('rejects stale retry proofs without echoing the supplied token', async () => {
    const services = {
      goalRunWorkspace: {
        async recoverRunWorkspace(): Promise<unknown> { return err(appError('PERMISSION_DENIED', 'Invalid lease proof')); },
      },
    };
    const result = await tool({
      actor, contextEconomy: new ContextEconomyRuntime(), services,
    } as unknown as McpToolContext, 'retry_goal_workspace_admission').execute({
      workspaceId: 'goal-workspace-1', goalId: 'goal-1',
      leaseToken: 'invalid-token', leaseGeneration: 8,
    }, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(JSON.stringify(result)).not.toContain('invalid-token');
  });

  it('run_goal returns immediately and never invokes process/capability execution', async () => {
    let runs = 0;
    let runRequest: unknown;
    let processStarts = 0;
    let capabilityRuns = 0;
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal(_actor: unknown, request: unknown) {
            runs += 1;
            runRequest = request;
            return ok({
              goalId: 'goal-1', goalKey: 'stable-key', status: 'active', revision: 0, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'created',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Start the first short tool call.', blockers: [], activeTaskIds: [], lastCheckpoint: null,
            });
          },
        },
        process: {
          async start() { processStarts += 1; return ok({}); },
        },
        capabilities: {
          async execute() { capabilityRuns += 1; return ok({}); },
        },
      },
    } as unknown as McpToolContext;

    const startedAt = performance.now();
    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key', objective: 'Do work', ponytailMode: 'full' }, new AbortController().signal);
    const elapsedMs = performance.now() - startedAt;
    expect(result).toMatchObject({
      ok: true,
      value: {
        acquired: true,
        goalId: 'goal-1',
        continuationDirective: {
          mode: 'auto',
          skillId: 'workspace-agents-skills/unified-mpc-scheduled-continuation',
          nativeTaskHostRequired: true,
          userMustPromptAgain: false,
          nextRequiredAction: 'checkpoint_then_ensure_one_cloud_successor',
        },
      },
    });
    expect(runs).toBe(1);
    expect(runRequest).toMatchObject({ workspaceId: 'workspace-1', goalKey: 'stable-key', objective: 'Do work', ponytailMode: 'full' });
    expect(processStarts).toBe(0);
    expect(capabilityRuns).toBe(0);
    expect(elapsedMs).toBeLessThan(100);
    expect(tool(context, 'run_goal').description).toMatch(/Immediate-return/i);
  });

  it('never treats a prepared reservation as a confirmed cloud successor on resume', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-prepared', goalKey: 'stable-key', status: 'active', revision: 2, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'work',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Keep working.', blockers: [], activeTaskIds: [], lastCheckpoint: { id: 'cp-1' },
            });
          },
        },
        scheduledContinuations: {
          async getScheduledContinuation() {
            return ok({
              continuationId: 'continuation-prepared', goalId: 'goal-prepared', generation: 1, sourceGoalRevision: 2,
              status: 'prepared', occurrence: 'once', destination: 'current_chat', executionPreference: 'cloud',
              dueAt: '2026-08-26T00:25:00.000Z', rescheduleCount: 0, orphanRecoveryCount: 0, version: 0,
              createdAt: '2026-08-26T00:00:00.000Z', updatedAt: '2026-08-26T00:00:00.000Z',
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key' }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        continuationDirective: {
          successorHostState: 'prepared_unconfirmed',
          successorHandoffReady: false,
          nextRequiredAction: 'continue_current_run_and_create_native_receipt_before_yield',
        },
      },
    });
  });

  it('keeps the durable goal active when native successor creation truthfully failed', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-create-failed', goalKey: 'stable-key', status: 'active', revision: 2, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'work',
              plan: { steps: [{ id: 'implement', title: 'Implement', status: 'in_progress' }] }, completedSteps: [],
              pendingSteps: [{ id: 'implement', title: 'Implement', status: 'in_progress' }], nextAction: 'Keep working.', blockers: [], activeTaskIds: [], lastCheckpoint: { id: 'cp-1' },
            });
          },
        },
        scheduledContinuations: {
          async getScheduledContinuation() {
            return ok({
              continuationId: 'continuation-create-failed', goalId: 'goal-create-failed', generation: 2, sourceGoalRevision: 2,
              status: 'create_failed', occurrence: 'once', destination: 'current_chat', executionPreference: 'cloud',
              dueAt: '2026-08-26T00:10:00.000Z', rescheduleCount: 0, orphanRecoveryCount: 0, version: 1,
              createdAt: '2026-08-26T00:00:00.000Z', updatedAt: '2026-08-26T00:00:01.000Z',
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key' }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'active',
        continuationDirective: {
          mode: 'auto',
          successorHostState: 'create_failed_no_native_task',
          successorHandoffReady: false,
          nextRequiredAction: 'continue_current_run_scheduler_degraded_goal_stays_active',
          stopOnlyWhen: 'goal_terminal_or_scheduling_explicitly_disabled',
        },
      },
    });
  });

  it('recognizes only scheduled native cloud receipts as handoff-ready', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-scheduled', goalKey: 'stable-key', status: 'active', revision: 2, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'work',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Keep working.', blockers: [], activeTaskIds: [], lastCheckpoint: { id: 'cp-1' },
            });
          },
        },
        scheduledContinuations: {
          async getScheduledContinuation() {
            return ok({
              continuationId: 'continuation-scheduled', goalId: 'goal-scheduled', generation: 1, sourceGoalRevision: 2,
              status: 'scheduled', occurrence: 'once', destination: 'current_chat', executionPreference: 'cloud', confirmedRunsOn: 'cloud',
              dueAt: '2026-08-26T00:25:00.000Z', nativeTaskId: 'native-task-1', rescheduleCount: 0, orphanRecoveryCount: 0, version: 1,
              createdAt: '2026-08-26T00:00:00.000Z', updatedAt: '2026-08-26T00:00:01.000Z',
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key' }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        continuationDirective: {
          successorHostState: 'confirmed_cloud',
          successorHandoffReady: true,
          nextRequiredAction: 'continue_with_confirmed_cloud_successor',
        },
      },
    });
  });

  it('treats a native host task with an unreported execution mode as confirmed coverage without claiming cloud proof', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-unverified', goalKey: 'stable-key', status: 'active', revision: 2, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'work',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Keep working.', blockers: [], activeTaskIds: [], lastCheckpoint: { id: 'cp-1' },
            });
          },
        },
        scheduledContinuations: {
          async getScheduledContinuation() {
            return ok({
              continuationId: 'continuation-unverified', goalId: 'goal-unverified', generation: 1, sourceGoalRevision: 2,
              status: 'scheduled', occurrence: 'once', destination: 'current_chat', executionPreference: 'cloud', confirmedRunsOn: 'unverified',
              dueAt: '2026-08-26T00:25:00.000Z', nativeTaskId: 'native-task-unverified', rescheduleCount: 0, orphanRecoveryCount: 0, version: 1,
              createdAt: '2026-08-26T00:00:00.000Z', updatedAt: '2026-08-26T00:00:01.000Z',
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key' }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        continuationDirective: {
          successorHostState: 'confirmed_execution_unverified',
          successorHandoffReady: true,
          nextRequiredAction: 'continue_with_confirmed_native_successor_execution_unverified',
        },
      },
    });
  });

  it('lets an explicit scheduling opt-out disable only the successor directive', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async runGoal() {
            return ok({
              goalId: 'goal-off', goalKey: 'stable-key', status: 'active', revision: 2, acquired: true,
              leaseToken: 'lease-secret', leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'work',
              plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'Keep working.', blockers: [], activeTaskIds: [], lastCheckpoint: { id: 'cp-1' },
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'run_goal').execute({ workspaceId: 'workspace-1', goalKey: 'stable-key', scheduledContinuation: 'off' }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'active',
        continuationDirective: {
          mode: 'off',
          userMustPromptAgain: false,
          nextRequiredAction: 'continue_current_run_without_successor',
        },
      },
    });
  });

  it('passes exact pending-native-task cancellation guidance through finish_goal', async () => {
    let finishes = 0;
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async finishGoal() {
            finishes += 1;
            return ok({
              goalId: 'goal-1',
              status: 'active',
              completionState: 'pending_native_cleanup',
              scheduledTaskCancellation: {
                action: 'make_native_task_non_runnable',
                continuationId: 'continuation-c',
                nativeTaskId: 'native-task-c',
                provider: 'chatgpt_scheduled_task',
                expectedContinuationVersion: 4,
                receiptRequired: true,
                reason: 'live_task_confirmed',
              },
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'finish_goal').execute({
      goalId: 'goal-1',
      leaseToken: 'lease-token',
      expectedRevision: 3,
      status: 'completed',
      summary: 'done',
      evidence: [],
    }, new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'active',
        completionState: 'pending_native_cleanup',
        scheduledTaskCancellation: {
          action: 'make_native_task_non_runnable',
          continuationId: 'continuation-c',
          nativeTaskId: 'native-task-c',
          provider: 'chatgpt_scheduled_task',
          expectedContinuationVersion: 4,
          receiptRequired: true,
        },
      },
    });
    expect(finishes).toBe(1);
  });

  it('never exposes leaseToken or sensitive goal text through activity records', async () => {
    const events: ActivitySinkEvent[] = [];
    const leaseToken = 'lease-token-SUPERSECRET';
    const activityTracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const registry = new ToolRegistry({
      goals: {
        async runGoal() {
          return ok({
            goalId: 'goal-1', goalKey: 'stable-key', status: 'active', revision: 0, acquired: true,
            leaseToken, leaseExpiresAt: '2026-08-26T00:10:00.000Z', currentPhase: 'created', plan: { steps: [] },
            completedSteps: [], pendingSteps: [], nextAction: 'continue', blockers: [], activeTaskIds: [], lastCheckpoint: null,
          });
        },
        async checkpointGoal() {
          return ok({ goalId: 'goal-1', goalKey: 'stable-key', workspaceId: 'workspace-1', objective: 'safe', status: 'active', revision: 1, currentPhase: 'verify', plan: { steps: [] }, completedSteps: [], pendingSteps: [], nextAction: 'continue', blockers: [], activeTaskIds: [], lastCheckpoint: null, createdAt: '2026-08-26T00:00:00.000Z', updatedAt: '2026-08-26T00:00:01.000Z' });
        },
      } as never,
    }, actor, { activityTracker });

    const started = await registry.invoke('run_goal', {
      workspaceId: 'workspace-1', goalKey: 'stable-key', objective: 'token=objective-secret',
    });
    expect(started.isError).not.toBe(true);
    const checkpointed = await registry.invoke('checkpoint_goal', {
      goalId: 'goal-1', leaseToken, expectedRevision: 0, currentPhase: 'verify', summary: 'token=summary-secret', stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], activeTaskIds: [],
    });
    expect(checkpointed.isError).not.toBe(true);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(leaseToken);
    expect(serialized).not.toContain('objective-secret');
    expect(serialized).not.toContain('summary-secret');
    expect(events.find((entry) => entry.toolName === 'checkpoint_goal')?.targetSummary).toContain('goal-1');
  });

  it('forwards the caller and workspace to the read-only worktree reconciliation port', async () => {
    const requests: unknown[] = [];
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goalWorktrees: {
          async classify(request: unknown) {
            requests.push(request);
            return ok({
              integrationBase: 'origin/main',
              entries: [{ worktreePath: '/workspaces/.worktrees/agent-1', ref: 'main', owner: actor.clientId, disposition: 'keep', blockers: ['dirty'], blockerDetails: [] }],
              safeToCleanCount: 0,
              keepCount: 1,
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const result = await tool(context, 'reconcile_goal_worktrees').execute({ workspaceId: 'workspace-1' }, new AbortController().signal);
    expect(requests).toEqual([{ actor: { clientId: actor.clientId, sessionId: actor.sessionId }, workspaceId: 'workspace-1' }]);
    expect(result).toMatchObject({
      ok: true,
      value: {
        keepCount: 1,
        removalBlockedCount: 1,
        entries: [{ blockers: ['dirty'], disposition: 'keep', removalBlocked: true, removalBlockers: ['dirty'] }],
      },
    });

    const unscoped = await tool(context, 'reconcile_goal_worktrees').execute({}, new AbortController().signal);
    expect(unscoped).toMatchObject({ ok: true });
    expect(requests.at(-1)).toEqual({ actor: { clientId: actor.clientId, sessionId: actor.sessionId } });

    const missing = await tool({
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {},
    } as unknown as McpToolContext, 'reconcile_goal_worktrees').execute({}, new AbortController().signal);
    expect(missing).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('lists goals as bounded summaries and keeps the whole snapshot behind get_goal', async () => {
    const requests: unknown[] = [];
    const longText = 'x'.repeat(1_200);
    const goal = {
      goalId: 'goal-1',
      executionId: 'exec-1',
      executionGeneration: 2,
      goalKey: 'stable-key',
      workspaceId: 'workspace-1',
      objective: 'objective '.repeat(80),
      status: 'active',
      revision: 3,
      currentPhase: 'verify',
      plan: { steps: [{ id: 's1', title: 'step one' }, { id: 's2', title: 'step two' }] },
      completedSteps: [{ id: 's1', title: longText }],
      pendingSteps: [{ id: 's2', title: longText }],
      nextAction: 'continue',
      blockers: Array.from({ length: 12 }, (_, index) => `blocker-${index}`),
      activeTaskIds: ['job-1'],
      trackedTasks: [{ taskId: 'job-1', provider: 'shell', role: 'blocking_job', cancelWithGoal: true }],
      ponytailMode: 'full',
      lastCheckpoint: {
        id: 'checkpoint-1', goalId: 'goal-1', revision: 2, currentPhase: 'verify', summary: 'checkpoint summary',
        stepUpdates: [], nextAction: 'continue', blockers: [], evidence: [], activeTaskIds: [],
        createdAt: '2026-10-29T00:00:00.000Z',
      },
      leaseGeneration: 4,
      leaseActivitySeq: 9,
      leaseExpiresAt: '2026-10-29T01:00:00.000Z',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-29T00:00:00.000Z',
      terminalSummary: 'finished '.repeat(200),
      terminalEvidence: [{ kind: 'note', value: 'evidence-value' }],
    };
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async listGoals(_actor: unknown, request: unknown) {
            requests.push(request);
            return ok({ goals: [goal] });
          },
        },
      },
    } as unknown as McpToolContext;

    const summary = await tool(context, 'list_goals').execute(
      { workspaceId: 'workspace-1', status: 'active', limit: 20 },
      new AbortController().signal,
    );
    expect(requests).toEqual([{ limit: 20, workspaceId: 'workspace-1', status: 'active' }]);
    expect(summary).toMatchObject({
      ok: true,
      value: {
        goalCount: 1,
        detail: 'summary',
        omittedFields: ['plan', 'completedSteps', 'pendingSteps', 'lastCheckpoint', 'terminalEvidence'],
        goals: [{
          goalId: 'goal-1',
          executionId: 'exec-1',
          status: 'active',
          revision: 3,
          objectiveTruncated: true,
          planStepCount: 2,
          completedStepCount: 1,
          pendingStepCount: 1,
          lastCheckpointAt: '2026-10-29T00:00:00.000Z',
          blockerCount: 12,
          blockersTruncated: true,
          terminalSummaryTruncated: true,
          trackedTasks: [{ taskId: 'job-1', role: 'blocking_job' }],
        }],
      },
    });
    expect(JSON.stringify(summary)).toContain('get_goal');
    const serializedSummary = JSON.stringify(summary);
    expect(serializedSummary).not.toContain(longText);
    expect(serializedSummary).not.toContain('evidence-value');
    expect(serializedSummary).not.toContain('blocker-11');
    if (!summary.ok) throw new Error('expected a summary listing');
    expect(Object.keys(summary.value.goals[0] ?? {})).not.toContain('lastCheckpoint');
    expect((summary.value.goals[0] as { blockers: string[] }).blockers).toHaveLength(5);
    expect((summary.value.goals[0] as { objective: string }).objective).toHaveLength(193);

    const full = await tool(context, 'list_goals').execute({ detail: 'full' }, new AbortController().signal);
    expect(full).toEqual(ok({ goals: [goal] }));

    const failed = await tool({
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: { goals: { async listGoals() { return err(appError('INTERNAL_ERROR', 'goal read failed')); } } },
    } as unknown as McpToolContext, 'list_goals').execute({}, new AbortController().signal);
    expect(failed).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });

    const missing = await tool({
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {},
    } as unknown as McpToolContext, 'list_goals').execute({}, new AbortController().signal);
    expect(missing).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('reports a single clipped blocker as truncation', async () => {
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: {
        goals: {
          async listGoals() {
            return ok({
              goals: [{
                goalId: 'goal-1', goalKey: 'stable-key', workspaceId: 'workspace-1', objective: 'objective',
                status: 'blocked', revision: 1, currentPhase: 'unblock', plan: { steps: [] },
                completedSteps: [], pendingSteps: [], nextAction: 'wait', blockers: ['b'.repeat(900)],
                activeTaskIds: [], trackedTasks: [], ponytailMode: 'inherit', lastCheckpoint: null,
                leaseGeneration: 0, leaseActivitySeq: 0,
                createdAt: '2026-10-28T00:00:00.000Z', updatedAt: '2026-10-29T00:00:00.000Z',
              }],
            });
          },
        },
      },
    } as unknown as McpToolContext;

    const listed = await tool(context, 'list_goals').execute({}, new AbortController().signal);
    if (!listed.ok) throw new Error('expected a summary listing');
    expect(listed.value.goals[0]).toMatchObject({ blockerCount: 1, blockersTruncated: true });
    expect((listed.value.goals[0] as { blockers: string[] }).blockers[0]).toHaveLength(193);
  });

  it('keeps a maximum-size goal listing inside the tool-result budget', async () => {
    const stepTitle = 'step '.repeat(210);
    const goals = Array.from({ length: 50 }, (_, index) => ({
      goalId: `goal-${index}`,
      goalKey: `goal-key-${index}`,
      workspaceId: 'workspace-1',
      objective: 'objective '.repeat(400),
      status: 'completed',
      revision: index,
      currentPhase: 'delivered',
      plan: { steps: Array.from({ length: 100 }, (_, step) => ({ id: `s${step}`, title: stepTitle })) },
      completedSteps: Array.from({ length: 100 }, (_, step) => ({ id: `s${step}`, title: stepTitle })),
      pendingSteps: [],
      nextAction: 'none',
      blockers: Array.from({ length: 20 }, () => 'blocker '.repeat(60)),
      activeTaskIds: Array.from({ length: 50 }, (_, task) => `job-${task}`),
      trackedTasks: Array.from({ length: 50 }, (_, task) => ({ taskId: `job-${task}`, provider: 'shell', role: 'blocking_job', cancelWithGoal: true })),
      ponytailMode: 'inherit',
      lastCheckpoint: null,
      leaseGeneration: 0,
      leaseActivitySeq: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-02T00:00:00.000Z',
      terminalSummary: 'delivered '.repeat(200),
      terminalEvidence: [{ kind: 'note', value: 'terminal evidence '.repeat(60) }],
    }));
    const context = {
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: { goals: { async listGoals() { return ok({ goals }); } } },
    } as unknown as McpToolContext;

    const summary = await tool(context, 'list_goals').execute({ limit: 50 }, new AbortController().signal);
    if (!summary.ok) throw new Error('expected a summary listing');
    const summaryBytes = Buffer.byteLength(JSON.stringify(summary.value));
    const unprojectedBytes = Buffer.byteLength(JSON.stringify({ goals }));
    expect(unprojectedBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(summary.value.goals[0]).toMatchObject({
      blockersTruncated: true,
      activeTaskIdsTruncated: true,
      trackedTasksTruncated: true,
      trackedTaskCount: 50,
    });
    expect(summaryBytes).toBeLessThan(128 * 1024);

    // The pathological row above is far worse than real goal state: ordinary
    // content (short blockers, one tracked job, a few plan steps) must cost a
    // fraction of the old whole-snapshot listing.
    const realistic = goals.slice(0, 34).map((goal, index) => ({
      ...goal,
      goalId: `real-${index}`,
      blockers: ['waiting on CI'],
      activeTaskIds: [`job-${index}`],
      trackedTasks: [{ taskId: `job-${index}`, provider: 'shell', role: 'blocking_job', cancelWithGoal: true }],
    }));
    const realisticSummary = await tool({
      actor,
      contextEconomy: new ContextEconomyRuntime(),
      services: { goals: { async listGoals() { return ok({ goals: realistic }); } } },
    } as unknown as McpToolContext, 'list_goals').execute({ limit: 50 }, new AbortController().signal);
    if (!realisticSummary.ok) throw new Error('expected a summary listing');
    const realisticBytes = Buffer.byteLength(JSON.stringify(realisticSummary.value));
    expect(Buffer.byteLength(JSON.stringify({ goals: realistic }))).toBeGreaterThan(2 * 1024 * 1024);
    expect(realisticBytes).toBeLessThan(48 * 1024);
  });

  it('registers every goal tool in the public registry/catalog with typed schemas', () => {
    const registry = new ToolRegistry({}, actor);
    const names = registry.list().map((entry) => entry.name);
    for (const name of ['run_goal', 'get_goal', 'checkpoint_goal', 'finish_goal', 'cancel_goal', 'reconcile_goals', 'reconcile_goal_worktrees', 'list_goals']) expect(names).toContain(name);
    const runSchema = registry.describeSchema('run_goal');
    const checkpointSchema = registry.describeSchema('checkpoint_goal');
    expect(JSON.stringify(runSchema)).toContain('goalKey');
    expect(JSON.stringify(runSchema)).toContain('leaseSeconds');
    expect(JSON.stringify(runSchema)).toContain('scheduledContinuation');
    expect(JSON.stringify(checkpointSchema)).toContain('expectedRevision');
    expect(JSON.stringify(checkpointSchema)).toContain('releaseLease');
    const runJsonSchema = registry.describeInputJsonSchema('run_goal');
    expect(runJsonSchema).toMatchObject({ type: 'object' });
    expect(JSON.stringify(runJsonSchema)).toContain('goalKey');
    expect(() => structuredClone(runJsonSchema)).not.toThrow();
  });
});
