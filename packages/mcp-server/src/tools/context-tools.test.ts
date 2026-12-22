import { describe, expect, it } from 'vitest';
import type { ContextCapsule, Result } from '@unified-mpc/domain';
import { ToolRegistry } from '../tool-registry.js';
import { createRuntimeSuccessServices } from '../tool-runtime-test-harness.js';
import type { McpApplicationServices } from './tool-types.js';

const actor = { clientId: 'context-tools-test', clientName: 'context-tools-test' };
const workspaceId = 'workspace-1';

const capsule: ContextCapsule = {
  capsuleId: 'cap-1',
  schemaVersion: 1,
  audience: 'primary',
  projectId: 'proj-1',
  workspaceId,
  executionGeneration: 1,
  delegationDepth: 0,
  objective: 'smoke objective',
  constraints: [],
  authorityActions: ['read'],
  evidenceRefs: [],
  tokenBudget: 1000,
};

function registryFor(services: McpApplicationServices): ToolRegistry {
  return new ToolRegistry(services, actor, {
    activeWorkspaceScopeProvider: async () => ({ workspaceId, rootPath: process.cwd() }),
  });
}

async function snapshot(registry: ToolRegistry): Promise<Result<unknown>> {
  const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_snapshot');
  expect(tool).toBeDefined();
  if (tool === undefined) throw new Error('missing context_broker_snapshot');
  const parsed = tool.parse({ workspaceId });
  expect(parsed).toMatchObject({ ok: true });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return tool.execute(parsed.value, new AbortController().signal);
}

describe('context_broker_snapshot tool', () => {
  it('returns an empty persisted envelope for an unknown workspace and stored capsules for a workspace', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    if (services.contextBroker === undefined) throw new Error('harness must provide contextBroker');

    const empty = await snapshot(registry);
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.value).toEqual({ schemaVersion: 1, capsules: [], leases: [] });

    services.contextBroker.putCapsule(workspaceId, capsule);
    const stored = await snapshot(registry);
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;
    const value = stored.value as { capsules: Array<{ capsuleId: string }> };
    expect(value.capsules.map((entry) => entry.capsuleId)).toEqual(['cap-1']);
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const result = await snapshot(registryFor(services));
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });
});
