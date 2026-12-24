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

async function runTool(registry: ToolRegistry, name: string, input: Readonly<Record<string, unknown>>): Promise<Result<unknown>> {
  const tool = registry.listAll().find((candidate) => candidate.name === name);
  expect(tool).toBeDefined();
  if (tool === undefined) throw new Error(`missing ${name}`);
  const parsed = tool.parse(input);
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

describe('context broker capsule lifecycle tools', () => {
  const capsuleInput = {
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
  };
  const childInput = {
    capsuleId: 'cap-2',
    delegationId: 'del-1',
    objective: 'child objective',
    authorityActions: ['read'],
    evidenceRefIds: [],
    tokenBudget: 500,
  };

  it('puts a capsule, delegates a narrowed child, and merges the bounded result while releasing owner leases', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    const now = Date.now();

    const put = await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: capsuleInput });
    expect(put).toMatchObject({ ok: true, value: { capsuleId: 'cap-1', workspaceId } });

    const child = await runTool(registry, 'context_broker_delegate', { workspaceId, parentCapsuleId: 'cap-1', child: childInput });
    expect(child).toMatchObject({ ok: true, value: { capsuleId: 'cap-2', parentCapsuleId: 'cap-1', audience: 'delegated' } });

    await runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: {
        leaseId: 'lease-1', ownerId: 'owner-1', acquiredAtMs: now, expiresAtMs: now + 60_000,
        capsuleIds: ['cap-1'], evidenceRefIds: [],
      },
    });
    const completed = await runTool(registry, 'context_broker_complete_delegation', {
      workspaceId,
      parentCapsuleId: 'cap-1',
      childCapsuleId: 'cap-2',
      ownerId: 'owner-1',
      result: {
        delegationId: 'del-1',
        status: 'completed',
        summary: 'done',
        evidenceRefs: [{ refId: 'ev-1', kind: 'test', workspaceId, sourceFingerprint: 'sha256:1' }],
        blockers: [],
      },
    });
    expect(completed).toMatchObject({
      ok: true,
      value: {
        mergedEvidenceRefs: [{ refId: 'ev-1' }],
        releasedLeaseCount: 1,
      },
    });
    const stored = await snapshot(registry);
    expect(stored).toMatchObject({ ok: true, value: { capsules: [{ capsuleId: 'cap-1' }, { capsuleId: 'cap-2' }], leases: [] } });
  });

  it('refuses delegated capsules on put and bounded list overflow at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_put_capsule');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({ workspaceId, capsule: { ...capsuleInput, audience: 'delegated' } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, capsule: { ...capsuleInput, delegationDepth: 1 } })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsule: { ...capsuleInput, constraints: Array.from({ length: 257 }, (_, index) => `c-${index}`) },
    })).toMatchObject({ ok: false });
  });

  it('rejects blank capsule constraints at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_put_capsule');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({
      workspaceId,
      capsule: { ...capsuleInput, constraints: ['   '] },
    })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsule: { ...capsuleInput, constraints: ['no force push'] },
    })).toMatchObject({ ok: true });
  });

  it('rejects duplicate capsule evidence refs at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_put_capsule');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const ref = {
      refId: 'ev-1',
      kind: 'test',
      workspaceId,
      sourceFingerprint: 'fp-1',
    };
    expect(tool.parse({
      workspaceId,
      capsule: { ...capsuleInput, evidenceRefs: [ref, ref] },
    })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsule: { ...capsuleInput, evidenceRefs: [ref, { ...ref, refId: 'ev-2' }] },
    })).toMatchObject({ ok: true });
  });

  it('rejects duplicate delegate evidence refs at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_delegate');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const input = {
      workspaceId,
      parentCapsuleId: 'cap-1',
      child: { ...childInput, evidenceRefIds: ['ev-1', 'ev-1'] },
    };
    expect(tool.parse(input)).toMatchObject({ ok: false });
    expect(tool.parse({
      ...input,
      child: { ...childInput, evidenceRefIds: ['ev-1', 'ev-2'] },
    })).toMatchObject({ ok: true });
  });

  it('rejects duplicate lease pin ids at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_acquire_lease');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const lease = {
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      acquiredAtMs: 0,
      capsuleIds: ['cap-1'],
      evidenceRefIds: ['ev-1'],
    };
    expect(tool.parse({ workspaceId, lease: { ...lease, capsuleIds: ['cap-1', 'cap-1'] } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, lease: { ...lease, evidenceRefIds: ['ev-1', 'ev-1'] } })).toMatchObject({ ok: false });
    const tooManyPins = Array.from({ length: 257 }, (_, index) => `pin-${index}`);
    expect(tool.parse({ workspaceId, lease: { ...lease, capsuleIds: tooManyPins } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, lease: { ...lease, evidenceRefIds: tooManyPins } })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      lease: { ...lease, capsuleIds: ['cap-1', 'cap-2'], evidenceRefIds: ['ev-1', 'ev-2'] },
    })).toMatchObject({ ok: true });
  });

  it('rejects non-future lease expiry at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_acquire_lease');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const lease = {
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      acquiredAtMs: 1_000,
      capsuleIds: ['cap-1'],
      evidenceRefIds: ['ev-1'],
    };
    expect(tool.parse({ workspaceId, lease: { ...lease, expiresAtMs: 1_000 } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, lease: { ...lease, expiresAtMs: 999 } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, lease: { ...lease, expiresAtMs: 1_001 } })).toMatchObject({ ok: true });
  });

  it('rejects duplicate delegated result evidence refs at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_complete_delegation');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const ref = {
      refId: 'ev-1',
      kind: 'test',
      workspaceId,
      sourceFingerprint: 'fp-1',
    };
    const input = {
      workspaceId,
      parentCapsuleId: 'cap-1',
      childCapsuleId: 'cap-2',
      ownerId: 'owner-1',
      result: {
        delegationId: 'del-1',
        status: 'completed',
        summary: 'done',
        evidenceRefs: [ref, ref],
        blockers: [],
      },
    };
    expect(tool.parse(input)).toMatchObject({ ok: false });
    expect(tool.parse({
      ...input,
      result: { ...input.result, evidenceRefs: [ref, { ...ref, refId: 'ev-2' }] },
    })).toMatchObject({ ok: true });
  });

  it('rejects blank delegated result blockers at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_complete_delegation');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const input = {
      workspaceId,
      parentCapsuleId: 'cap-1',
      childCapsuleId: 'cap-2',
      ownerId: 'owner-1',
      result: {
        delegationId: 'del-1',
        status: 'completed',
        summary: 'done',
        evidenceRefs: [],
        blockers: ['   '],
      },
    };
    expect(tool.parse(input)).toMatchObject({ ok: false });
    expect(tool.parse({ ...input, result: { ...input.result, blockers: ['retry after fix'] } })).toMatchObject({ ok: true });
  });

  it('returns INVALID_INPUT for conflicting capsule content and broadening delegation', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: capsuleInput });
    const conflict = await runTool(registry, 'context_broker_put_capsule', {
      workspaceId,
      capsule: { ...capsuleInput, objective: 'different objective' },
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const broadening = await runTool(registry, 'context_broker_delegate', {
      workspaceId,
      parentCapsuleId: 'cap-1',
      child: { ...childInput, authorityActions: ['edit'] },
    });
    expect(broadening).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    for (const [name, input] of [
      ['context_broker_put_capsule', { workspaceId, capsule: capsuleInput }],
      ['context_broker_delegate', { workspaceId, parentCapsuleId: 'cap-1', child: childInput }],
      ['context_broker_complete_delegation', {
        workspaceId,
        parentCapsuleId: 'cap-1',
        childCapsuleId: 'cap-2',
        ownerId: 'owner-1',
        result: { delegationId: 'del-1', status: 'completed', summary: 'done', evidenceRefs: [], blockers: [] },
      }],
    ] as const) {
      await expect(runTool(registry, name, input)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    }
  });
});

describe('context broker lease lifecycle tools', () => {
  it('acquires, renews, releases one lease and releases all leases for one owner', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    const now = Date.now();
    const lease = {
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      acquiredAtMs: now,
      expiresAtMs: now + 60_000,
      capsuleIds: ['cap-1'],
      evidenceRefIds: [],
    };

    const acquired = await runTool(registry, 'context_broker_acquire_lease', { workspaceId, lease });
    expect(acquired).toMatchObject({ ok: true, value: { leaseId: 'lease-1', workspaceId } });

    const renewed = await runTool(registry, 'context_broker_renew_lease', {
      workspaceId,
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      expiresAtMs: now + 120_000,
    });
    expect(renewed).toMatchObject({ ok: true, value: { leaseId: 'lease-1', expiresAtMs: now + 120_000 } });

    const stored = await snapshot(registry);
    expect(stored).toMatchObject({ ok: true, value: { leases: [{ leaseId: 'lease-1' }] } });

    const released = await runTool(registry, 'context_broker_release_lease', { workspaceId, leaseId: 'lease-1', ownerId: 'owner-1' });
    expect(released).toEqual({ ok: true, value: { released: true } });
    const releasedAgain = await runTool(registry, 'context_broker_release_lease', { workspaceId, leaseId: 'lease-1', ownerId: 'owner-1' });
    expect(releasedAgain).toEqual({ ok: true, value: { released: false } });

    await runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: { ...lease, leaseId: 'lease-2', ownerId: 'owner-1', acquiredAtMs: now + 1_000, expiresAtMs: now + 61_000 },
    });
    await runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: { ...lease, leaseId: 'lease-3', ownerId: 'owner-2', acquiredAtMs: now + 1_000, expiresAtMs: now + 61_000 },
    });
    const releasedByOwner = await runTool(registry, 'context_broker_release_leases_by_owner', { workspaceId, ownerId: 'owner-1' });
    expect(releasedByOwner).toEqual({ ok: true, value: { removed: 1 } });
    const remaining = await snapshot(registry);
    expect(remaining).toMatchObject({ ok: true, value: { leases: [{ leaseId: 'lease-3' }] } });
  });

  it('returns INVALID_INPUT for conflicting pins, mismatched owners and shortening renewals', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    const now = Date.now();
    const lease = {
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      acquiredAtMs: now,
      expiresAtMs: now + 60_000,
      capsuleIds: ['cap-1'],
      evidenceRefIds: [],
    };
    await runTool(registry, 'context_broker_acquire_lease', { workspaceId, lease });

    const conflict = await runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: { ...lease, capsuleIds: ['cap-2'] },
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const mismatch = await runTool(registry, 'context_broker_release_lease', { workspaceId, leaseId: 'lease-1', ownerId: 'owner-2' });
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const shortening = await runTool(registry, 'context_broker_renew_lease', {
      workspaceId,
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      expiresAtMs: now + 30_000,
    });
    expect(shortening).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    for (const [name, input] of [
      ['context_broker_acquire_lease', { workspaceId, lease: { leaseId: 'lease-1', ownerId: 'owner-1', acquiredAtMs: 0, capsuleIds: ['cap-1'], evidenceRefIds: [] } }],
      ['context_broker_renew_lease', { workspaceId, leaseId: 'lease-1', ownerId: 'owner-1', expiresAtMs: 1 }],
      ['context_broker_release_lease', { workspaceId, leaseId: 'lease-1', ownerId: 'owner-1' }],
      ['context_broker_release_leases_by_owner', { workspaceId, ownerId: 'owner-1' }],
    ] as const) {
      await expect(runTool(registry, name, input)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    }
  });

  it('returns a sanitized INTERNAL_ERROR for persistence failures', async () => {
    const services = {
      ...createRuntimeSuccessServices([]),
      contextBroker: {
        acquireLease: () => { throw new Error('SQLITE_CORRUPT: /private/path'); },
      },
    } as unknown as McpApplicationServices;
    const result = await runTool(registryFor(services), 'context_broker_acquire_lease', {
      workspaceId,
      lease: { leaseId: 'lease-1', ownerId: 'owner-1', acquiredAtMs: 0, capsuleIds: ['cap-1'], evidenceRefIds: [] },
    });
    expect(result).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Context broker operation failed', recoverable: true },
    });
  });

  it('sanitizes corrupt persisted snapshot failures instead of returning raw INVALID_INPUT', async () => {
    const services = {
      ...createRuntimeSuccessServices([]),
      contextBroker: {
        load: () => { throw new TypeError('serialized context text is not valid JSON'); },
        acquireLease: () => { throw new RangeError('context broker snapshot capsule cap-x belongs to another workspace'); },
      },
    } as unknown as McpApplicationServices;
    const registry = registryFor(services);
    const sanitized = {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Context broker operation failed', recoverable: true },
    };
    await expect(snapshot(registry)).resolves.toEqual(sanitized);
    await expect(runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: { leaseId: 'lease-1', ownerId: 'owner-1', acquiredAtMs: 0, capsuleIds: ['cap-1'], evidenceRefIds: [] },
    })).resolves.toEqual(sanitized);
  });
});

describe('context_broker_reclaim tool', () => {
  const capsuleInput = (capsuleId: string): Record<string, unknown> => ({
    capsuleId,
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
  });

  it('removes unpinned capsules, reports lease-pinned blockers, and prunes expired leases', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    const now = Date.now();
    for (const capsuleId of ['cap-1', 'cap-2']) {
      const put = await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: capsuleInput(capsuleId) });
      expect(put).toMatchObject({ ok: true });
    }
    await runTool(registry, 'context_broker_acquire_lease', {
      workspaceId,
      lease: {
        leaseId: 'lease-1',
        ownerId: 'owner-1',
        acquiredAtMs: now,
        expiresAtMs: now + 60_000,
        capsuleIds: ['cap-1'],
        evidenceRefIds: [],
      },
    });

    const result = await runTool(registry, 'context_broker_reclaim', {
      workspaceId,
      capsuleIds: ['cap-1', 'cap-2'],
      evidenceRefIds: ['ev-free'],
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        plan: {
          reclaimableCapsuleIds: ['cap-2'],
          reclaimableEvidenceRefIds: ['ev-free'],
          blockedCapsules: [{ id: 'cap-1', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease-1'] }],
          blockedEvidenceRefs: [],
        },
        removedCapsuleIds: ['cap-2'],
        removedLeaseCount: 0,
      },
    });
    await expect(snapshot(registry)).resolves.toMatchObject({
      ok: true,
      value: { capsules: [{ capsuleId: 'cap-1' }], leases: [{ leaseId: 'lease-1' }] },
    });
  });

  it('rejects empty candidate lists and bounded list overflow at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_reclaim');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({ workspaceId, capsuleIds: [], evidenceRefIds: [] })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsuleIds: Array.from({ length: 257 }, (_, index) => `cap-${index}`),
      evidenceRefIds: [],
    })).toMatchObject({ ok: false });
  });

  it('rejects duplicate reclaim candidate ids at schema validation', () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_reclaim');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({ workspaceId, capsuleIds: ['cap-1', 'cap-1'], evidenceRefIds: [] })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, capsuleIds: [], evidenceRefIds: ['ev-1', 'ev-1'] })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsuleIds: ['cap-1', 'cap-2'],
      evidenceRefIds: ['ev-1', 'ev-2'],
    })).toMatchObject({ ok: true });
  });
});

describe('context_broker_select_evidence tool', () => {
  const evidenceCapsule = {
    capsuleId: 'cap-select',
    schemaVersion: 1,
    audience: 'primary',
    projectId: 'proj-1',
    executionGeneration: 1,
    delegationDepth: 0,
    objective: 'select evidence capsule',
    constraints: [],
    authorityActions: ['read'],
    evidenceRefs: [
      { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' },
      { refId: 'e2', kind: 'semantic', workspaceId, sourceFingerprint: 'fp-2' },
      { refId: 'e3', kind: 'diff', workspaceId, sourceFingerprint: 'fp-3', restricted: true },
    ],
    tokenBudget: 150,
  };

  it('returns the bounded selection receipt for a stored capsule and refuses foreign candidates', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: evidenceCapsule });

    const selected = await runTool(registry, 'context_broker_select_evidence', {
      workspaceId,
      capsuleId: 'cap-select',
      candidates: [
        { ref: { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' }, tokenCost: 100, score: 10 },
        { ref: { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' }, tokenCost: 10, score: 1 },
        { ref: { refId: 'e2', kind: 'semantic', workspaceId, sourceFingerprint: 'fp-2' }, tokenCost: 60, score: 5 },
        { ref: { refId: 'e3', kind: 'diff', workspaceId, sourceFingerprint: 'fp-3', restricted: true }, tokenCost: 5, score: 99 },
      ],
    });
    expect(selected).toMatchObject({
      ok: true,
      value: {
        selected: [{ ref: { refId: 'e1' }, tokenCost: 100, score: 10 }],
        totalTokens: 100,
        budget: 150,
        overBudget: false,
      },
    });
    if (selected.ok) {
      const receipt = selected.value as { omitted: Array<{ refId: string; reason: string }> };
      expect(receipt.omitted).toEqual(expect.arrayContaining([
        { refId: 'e1', reason: 'duplicate' },
        { refId: 'e2', reason: 'over-budget' },
        { refId: 'e3', reason: 'restricted' },
      ]));
    }

    const foreign = await runTool(registry, 'context_broker_select_evidence', {
      workspaceId,
      capsuleId: 'cap-select',
      candidates: [{ ref: { refId: 'e-foreign', kind: 'doc', workspaceId, sourceFingerprint: 'fp-x' }, tokenCost: 1, score: 1 }],
    });
    expect(foreign).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const missingCapsule = await runTool(registry, 'context_broker_select_evidence', {
      workspaceId,
      capsuleId: 'cap-missing',
      candidates: [],
    });
    expect(missingCapsule).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const result = await runTool(registryFor(services), 'context_broker_select_evidence', {
      workspaceId,
      capsuleId: 'cap-select',
      candidates: [],
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });
});

describe('context_broker_fresh_evidence tool', () => {
  const freshCapsule = {
    capsuleId: 'cap-fresh',
    schemaVersion: 1,
    audience: 'primary',
    projectId: 'proj-1',
    executionGeneration: 3,
    delegationDepth: 0,
    objective: 'freshness capsule',
    constraints: [],
    authorityActions: ['read'],
    evidenceRefs: [
      { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' },
      { refId: 'e2', kind: 'semantic', workspaceId, sourceFingerprint: 'fp-2' },
      { refId: 'e3', kind: 'diff', workspaceId, sourceFingerprint: 'fp-3', restricted: true },
    ],
    tokenBudget: 1000,
  };

  it('reports fresh refs and stale ids from fingerprints and generation without mutating stored state', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: freshCapsule });

    const result = await runTool(registry, 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: { e1: 'fp-1', e2: 'fp-changed', e3: 'fp-3' },
      currentExecutionGeneration: 3,
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        capsuleId: 'cap-fresh',
        freshEvidenceRefs: [
          { refId: 'e1', kind: 'doc', sourceFingerprint: 'fp-1' },
          { refId: 'e3', kind: 'diff', sourceFingerprint: 'fp-3', restricted: true },
        ],
        staleEvidenceRefIds: ['e2'],
      },
    });

    const staleGeneration = await runTool(registry, 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: { e1: 'fp-1', e2: 'fp-2', e3: 'fp-3' },
      currentExecutionGeneration: 4,
    });
    expect(staleGeneration).toMatchObject({
      ok: true,
      value: { freshEvidenceRefs: [], staleEvidenceRefIds: ['e1', 'e2', 'e3'] },
    });

    await expect(snapshot(registry)).resolves.toMatchObject({
      ok: true,
      value: { capsules: [{ capsuleId: 'cap-fresh', evidenceRefs: expect.any(Array) }] },
    });
  });

  it('refuses a missing capsule, malformed fingerprint maps and negative generation', async () => {
    const registry = registryFor(createRuntimeSuccessServices([]));
    await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: freshCapsule });

    const missingCapsule = await runTool(registry, 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-missing',
      fingerprints: {},
    });
    expect(missingCapsule).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const foreignFingerprint = await runTool(registry, 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: { e1: 'fp-1', foreign: 'fp-foreign' },
    });
    expect(foreignFingerprint).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const padded = await runTool(registry, 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: { ' e1 ': 'fp-1', e2: 'fp-2', e3: 'fp-3' },
      currentExecutionGeneration: 3,
    });
    expect(padded).toMatchObject({
      ok: true,
      value: { staleEvidenceRefIds: [] },
    });

    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_fresh_evidence');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({ workspaceId, capsuleId: 'cap-fresh', fingerprints: { e1: 1 } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, capsuleId: 'cap-fresh', fingerprints: { '   ': 'fp-1' } })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, capsuleId: 'cap-fresh', fingerprints: { e1: '   ' } })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: { ' e1 ': 'fp-1', e1: 'fp-2' },
    })).toMatchObject({ ok: false });
    expect(tool.parse({ workspaceId, capsuleId: 'cap-fresh', fingerprints: { e1: 'fp-1' }, currentExecutionGeneration: -1 })).toMatchObject({ ok: false });
    expect(tool.parse({
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`e${index}`, 'fp'])),
    })).toMatchObject({ ok: false });
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const result = await runTool(registryFor(services), 'context_broker_fresh_evidence', {
      workspaceId,
      capsuleId: 'cap-fresh',
      fingerprints: {},
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });
});

describe('context_broker_lineage tool', () => {
  const lineageRoot = {
    capsuleId: 'cap-lineage-root',
    schemaVersion: 1,
    audience: 'primary',
    projectId: 'proj-1',
    executionGeneration: 1,
    delegationDepth: 0,
    objective: 'lineage root capsule',
    constraints: [],
    authorityActions: ['read'],
    evidenceRefs: [
      { refId: 'e1', kind: 'doc', workspaceId, sourceFingerprint: 'fp-1' },
    ],
    tokenBudget: 1000,
  };

  it('returns root-first ancestry for nested delegated capsules and refuses missing capsules', async () => {
    const services = createRuntimeSuccessServices([]);
    const registry = registryFor(services);
    await runTool(registry, 'context_broker_put_capsule', { workspaceId, capsule: lineageRoot });
    await runTool(registry, 'context_broker_delegate', {
      workspaceId,
      parentCapsuleId: 'cap-lineage-root',
      child: {
        capsuleId: 'cap-lineage-child',
        delegationId: 'del-lineage-1',
        objective: 'lineage child capsule',
        authorityActions: ['read'],
        evidenceRefIds: ['e1'],
        tokenBudget: 500,
      },
    });
    await runTool(registry, 'context_broker_delegate', {
      workspaceId,
      parentCapsuleId: 'cap-lineage-child',
      child: {
        capsuleId: 'cap-lineage-grandchild',
        delegationId: 'del-lineage-2',
        objective: 'lineage grandchild capsule',
        authorityActions: ['read'],
        evidenceRefIds: ['e1'],
        tokenBudget: 250,
      },
    });

    const lineage = await runTool(registry, 'context_broker_lineage', {
      workspaceId,
      capsuleId: 'cap-lineage-grandchild',
    });
    expect(lineage).toMatchObject({
      ok: true,
      value: [
        { capsuleId: 'cap-lineage-root', delegationDepth: 0 },
        { capsuleId: 'cap-lineage-child', parentCapsuleId: 'cap-lineage-root', delegationDepth: 1 },
        { capsuleId: 'cap-lineage-grandchild', parentCapsuleId: 'cap-lineage-child', delegationDepth: 2 },
      ],
    });

    const missingCapsule = await runTool(registry, 'context_broker_lineage', {
      workspaceId,
      capsuleId: 'cap-lineage-missing',
    });
    expect(missingCapsule).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const tool = registry.listAll().find((candidate) => candidate.name === 'context_broker_lineage');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    expect(tool.parse({ workspaceId, capsuleId: '   ' })).toMatchObject({ ok: false });
  });

  it('fails closed when the context broker service is unavailable', async () => {
    const { contextBroker: _omitted, ...services } = createRuntimeSuccessServices([]);
    const result = await runTool(registryFor(services), 'context_broker_lineage', {
      workspaceId,
      capsuleId: 'cap-lineage-root',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });
});
