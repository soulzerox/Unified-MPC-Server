import { describe, expect, it, vi } from 'vitest';
import { ok } from '@unified-mpc/domain';
import type { AgentSwarmStartTrace } from '@unified-mpc/application';
import { agentSwarmTools } from './agent-swarm-tools.js';
import type { McpToolContext } from './tool-types.js';

const actor = { clientId: 'client-a', clientName: 'ChatGPT', sessionId: 'session-a' };
const traceId = 'd'.repeat(32);

describe('agent_swarm_run tracing', () => {
  it('forwards the bounded invoking trace context into delegated swarm start', async () => {
    const start = vi.fn(async () => ok({ swarmId: '11111111-1111-4111-8111-111111111111', state: 'running', tasks: [] }));
    const tool = agentSwarmTools({
      actor,
      services: { agentSwarm: { start } },
    } as unknown as McpToolContext)[0]!;
    const result = await tool.execute({
      operation: 'start',
      workspaceId: 'workspace-a',
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
      accessMode: 'read_only',
      tasks: [{ id: 'inspect', prompt: 'Inspect only.' }],
    }, new AbortController().signal, undefined, undefined, {
      traceContext: { traceId },
      callId: 'call-swarm',
      goalId: 'goal-swarm',
      executionGeneration: 3,
    });
    expect(result).toMatchObject({ ok: true });
    expect(start).toHaveBeenCalledTimes(1);
    const trace = start.mock.calls[0]?.[4] as AgentSwarmStartTrace | undefined;
    expect(trace).toEqual({
      toolName: 'agent_swarm_run',
      traceContext: { traceId },
      callId: 'call-swarm',
      goalId: 'goal-swarm',
      executionGeneration: 3,
    });
  });
});
