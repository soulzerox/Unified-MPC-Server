import { describe, expect, it } from 'vitest';
import type { ContextBrokerReclaimResult, ContextCapsule, ContextLease } from '@unified-mpc/domain';
import {
  contextBrokerPutCapsuleJson,
  contextBrokerReclaimExitCode,
  contextBrokerReclaimJson,
  contextBrokerSnapshotJson,
  EMPTY_CONTEXT_BROKER_SNAPSHOT,
  formatContextBrokerPutCapsule,
  formatContextBrokerReclaim,
  formatContextBrokerSnapshot,
  parseContextBrokerArgs,
  parseContextBrokerPrimaryCapsule,
  parseContextBrokerPutCapsuleArgs,
  parseContextBrokerReclaimArgs,
  parseContextBrokerSnapshotArgs,
  type ContextBrokerSnapshotView,
} from './context-broker.js';

const WORKSPACE_ID = '9628fc78-f52f-428e-b358-bbfb66037150';

const capsule: ContextCapsule = {
  capsuleId: 'cap_root',
  schemaVersion: 1,
  audience: 'primary',
  projectId: 'project_1',
  workspaceId: WORKSPACE_ID,
  executionGeneration: 1,
  delegationDepth: 0,
  objective: 'Trace the failing close gate',
  constraints: ['no force push'],
  authorityActions: ['read'],
  evidenceRefs: [{
    refId: 'ev_1',
    kind: 'structural',
    workspaceId: WORKSPACE_ID,
    sourceFingerprint: 'a'.repeat(64),
  }],
  tokenBudget: 8000,
};

const lease: ContextLease = {
  leaseId: 'lease_1',
  ownerId: 'unified-mpc:123',
  workspaceId: WORKSPACE_ID,
  acquiredAtMs: Date.parse('2026-12-22T00:00:00.000Z'),
  expiresAtMs: Date.parse('2026-12-22T01:00:00.000Z'),
  capsuleIds: ['cap_root'],
  evidenceRefIds: ['ev_1', 'ev_2'],
};

describe('parseContextBrokerSnapshotArgs', () => {
  it('requires a canonical workspace id and accepts --json', () => {
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--workspace', WORKSPACE_ID])).toEqual({
      ok: true,
      value: { kind: 'context-broker-snapshot', json: false, workspaceId: WORKSPACE_ID },
    });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--json', '--workspace', WORKSPACE_ID])).toEqual({
      ok: true,
      value: { kind: 'context-broker-snapshot', json: true, workspaceId: WORKSPACE_ID },
    });
  });

  it('rejects missing, malformed and unknown arguments', () => {
    expect(parseContextBrokerSnapshotArgs(['snapshot'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--workspace'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--workspace', 'Unified MCP Server'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--workspace', WORKSPACE_ID, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--workspace', WORKSPACE_ID, '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['snapshot', '--apply'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSnapshotArgs(['list', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
  });
});

describe('formatContextBrokerSnapshot', () => {
  it('prints zero counts for an empty broker', () => {
    expect(formatContextBrokerSnapshot(EMPTY_CONTEXT_BROKER_SNAPSHOT, WORKSPACE_ID)).toBe([
      `context broker ${WORKSPACE_ID}`,
      'capsules 0',
      'leases 0',
    ].join('\n'));
  });

  it('renders stored capsules and leases without judging expiry', () => {
    const view: ContextBrokerSnapshotView = { capsules: [capsule], leases: [lease] };
    expect(formatContextBrokerSnapshot(view, WORKSPACE_ID)).toBe([
      `context broker ${WORKSPACE_ID}`,
      'capsules 1',
      '  capsule cap_root primary objective "Trace the failing close gate" evidence 1 tokens 8000 constraints 1',
      'leases 1',
      '  lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T01:00:00.000Z pins capsules=1 evidence=2',
    ].join('\n'));
  });

  it('prints no-expiry for an open-ended lease', () => {
    const open: ContextLease = { ...lease, expiresAtMs: undefined };
    expect(formatContextBrokerSnapshot({ capsules: [], leases: [open] }, WORKSPACE_ID)).toContain(
      'lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z no-expiry pins capsules=1 evidence=2',
    );
  });
});

describe('contextBrokerSnapshotJson', () => {
  it('serializes the persisted envelope shape', () => {
    const view: ContextBrokerSnapshotView = { capsules: [capsule], leases: [lease] };
    expect(JSON.parse(contextBrokerSnapshotJson(view))).toEqual({
      schemaVersion: 1,
      capsules: [capsule],
      leases: [lease],
    });
  });
});

describe('parseContextBrokerPutCapsuleArgs', () => {
  it('requires workspace and file while accepting --json', () => {
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID, '--file', 'capsule.json'])).toEqual({
      ok: true,
      value: { kind: 'context-broker-put-capsule', json: false, workspaceId: WORKSPACE_ID, filePath: 'capsule.json' },
    });
    expect(parseContextBrokerArgs(['put-capsule', '--json', '--file', 'capsule.json', '--workspace', WORKSPACE_ID])).toEqual({
      ok: true,
      value: { kind: 'context-broker-put-capsule', json: true, workspaceId: WORKSPACE_ID, filePath: 'capsule.json' },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--file', 'capsule.json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID, '--file'])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID, '--file', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', 'Unified MCP Server', '--file', 'capsule.json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs([
      'put-capsule', '--workspace', WORKSPACE_ID, '--file', 'a.json', '--file', 'b.json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs([
      'put-capsule', '--workspace', WORKSPACE_ID, '--workspace', WORKSPACE_ID, '--file', 'a.json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID, '--file', 'a.json', '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerPutCapsuleArgs(['put-capsule', '--workspace', WORKSPACE_ID, '--file', 'a.json', '--apply'])).toMatchObject({ ok: false });
    expect(parseContextBrokerArgs(['list', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerPrimaryCapsule', () => {
  it('accepts one strict primary capsule for the named workspace', () => {
    expect(parseContextBrokerPrimaryCapsule(JSON.stringify(capsule), WORKSPACE_ID)).toEqual({ ok: true, value: capsule });
  });

  it('refuses delegated capsules, foreign workspaces and malformed records', () => {
    expect(parseContextBrokerPrimaryCapsule(JSON.stringify({ ...capsule, audience: 'delegated' }), WORKSPACE_ID)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('primary root') },
    });
    expect(parseContextBrokerPrimaryCapsule(JSON.stringify({ ...capsule, parentCapsuleId: 'cap_parent', delegationDepth: 1 }), WORKSPACE_ID)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('primary root') },
    });
    expect(parseContextBrokerPrimaryCapsule(
      JSON.stringify({ ...capsule, workspaceId: 'd5d3fbb7-8e6a-4e7a-9c66-5f6f8f6c0000' }),
      WORKSPACE_ID,
    )).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('another workspace') },
    });
    expect(parseContextBrokerPrimaryCapsule('{', WORKSPACE_ID)).toMatchObject({ ok: false });
    expect(parseContextBrokerPrimaryCapsule(JSON.stringify({ ...capsule, extra: true }), WORKSPACE_ID)).toMatchObject({ ok: false });
  });
});

describe('context broker put-capsule output', () => {
  it('renders the operator line and canonical JSON capsule', () => {
    expect(formatContextBrokerPutCapsule(capsule)).toBe(
      `stored capsule cap_root workspace ${WORKSPACE_ID} tokens 8000`,
    );
    expect(JSON.parse(contextBrokerPutCapsuleJson(capsule))).toEqual(capsule);
  });
});

describe('parseContextBrokerReclaimArgs', () => {
  it('accepts repeatable candidates and --json', () => {
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--capsule', 'cap_a', '--evidence-ref', 'ev_1', '--capsule', 'cap_b',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-reclaim',
        json: false,
        workspaceId: WORKSPACE_ID,
        capsuleIds: ['cap_a', 'cap_b'],
        evidenceRefIds: ['ev_1'],
      },
    });
    expect(parseContextBrokerArgs([
      'reclaim', '--json', '--evidence-ref', ' ev_1 ', '--workspace', WORKSPACE_ID,
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-reclaim',
        json: true,
        workspaceId: WORKSPACE_ID,
        capsuleIds: [],
        evidenceRefIds: ['ev_1'],
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    expect(parseContextBrokerReclaimArgs(['reclaim'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--capsule', 'cap_a'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', 'Unified MCP Server', '--capsule', 'cap_a'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', WORKSPACE_ID, '--capsule'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', WORKSPACE_ID, '--capsule', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', WORKSPACE_ID, '--capsule', '   '])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs(['reclaim', '--workspace', WORKSPACE_ID, '--capsule', 'x'.repeat(513)])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--capsule', 'cap_a', '--capsule', 'cap_b', '--json', '--json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--workspace', WORKSPACE_ID, '--capsule', 'cap_a',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--capsule', 'cap_a', '--apply',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerArgs(['list', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
  });

  it('caps each candidate list at 256 ids', () => {
    const ids = Array.from({ length: 256 }, (_, index) => `cap_${index}`);
    const args = ['reclaim', '--workspace', WORKSPACE_ID, ...ids.flatMap((id) => ['--capsule', id])];
    expect(parseContextBrokerReclaimArgs(args)).toMatchObject({ ok: true });
    expect(parseContextBrokerReclaimArgs([...args, '--capsule', 'cap_256'])).toMatchObject({ ok: false });
  });
});

describe('context broker reclaim output', () => {
  const result: ContextBrokerReclaimResult = {
    plan: {
      reclaimableCapsuleIds: ['cap_keep'],
      reclaimableEvidenceRefIds: ['ev_keep'],
      blockedCapsules: [
        { id: 'cap_pinned', kind: 'capsule', reason: 'pinned-by-lease', leaseIds: ['lease_1', 'lease_2'] },
      ],
      blockedEvidenceRefs: [
        { id: 'ev_pinned', kind: 'evidence-ref', reason: 'pinned-by-lease', leaseIds: ['lease_1'] },
      ],
    },
    removedCapsuleIds: ['cap_old'],
    removedLeaseCount: 2,
  };

  it('renders removed, reclaimable and blocked entries deterministically', () => {
    expect(formatContextBrokerReclaim(result, WORKSPACE_ID)).toBe([
      `context broker reclaim ${WORKSPACE_ID}`,
      'removed capsules 1',
      '  removed capsule cap_old',
      'removed leases 2',
      'reclaimable capsules 1',
      '  reclaimable capsule cap_keep',
      'reclaimable evidence refs 1',
      '  reclaimable evidence-ref ev_keep',
      'blocked 2',
      '  blocked capsule cap_pinned pinned-by-lease leases lease_1,lease_2',
      '  blocked evidence-ref ev_pinned pinned-by-lease leases lease_1',
    ].join('\n'));
  });

  it('serializes the full result shape and exits 0', () => {
    expect(JSON.parse(contextBrokerReclaimJson(result))).toEqual(result);
    expect(contextBrokerReclaimExitCode()).toBe(0);
  });
});
