import { describe, expect, it } from 'vitest';
import type { ContextBrokerReclaimResult, ContextCapsule, ContextLease } from '@unified-mpc/domain';
import {
  contextBrokerLeaseExitCode,
  contextBrokerLeaseJson,
  contextBrokerPutCapsuleJson,
  contextBrokerReclaimExitCode,
  contextBrokerReclaimJson,
  contextBrokerReleaseLeaseJson,
  contextBrokerReleaseLeasesByOwnerJson,
  contextBrokerSnapshotJson,
  EMPTY_CONTEXT_BROKER_SNAPSHOT,
  formatContextBrokerAcquireLease,
  formatContextBrokerPutCapsule,
  formatContextBrokerReclaim,
  formatContextBrokerReleaseLease,
  formatContextBrokerReleaseLeasesByOwner,
  formatContextBrokerRenewLease,
  formatContextBrokerSnapshot,
  parseContextBrokerAcquireLeaseArgs,
  parseContextBrokerArgs,
  parseContextBrokerPrimaryCapsule,
  parseContextBrokerPutCapsuleArgs,
  parseContextBrokerReclaimArgs,
  parseContextBrokerReleaseLeaseArgs,
  parseContextBrokerReleaseLeasesByOwnerArgs,
  parseContextBrokerRenewLeaseArgs,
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

describe('parseContextBrokerAcquireLeaseArgs', () => {
  it('accepts pins, expiry and --json', () => {
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease',
      '--workspace', WORKSPACE_ID,
      '--lease', ' lease_1 ',
      '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '1797897600000',
      '--expires-at-ms', '1797901200000',
      '--capsule', 'cap_root',
      '--evidence-ref', 'ev_1',
      '--capsule', 'cap_other',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-acquire-lease',
        json: false,
        workspaceId: WORKSPACE_ID,
        leaseId: 'lease_1',
        ownerId: 'unified-mpc:123',
        acquiredAtMs: 1797897600000,
        expiresAtMs: 1797901200000,
        capsuleIds: ['cap_root', 'cap_other'],
        evidenceRefIds: ['ev_1'],
      },
    });
    expect(parseContextBrokerArgs([
      'acquire-lease', '--json',
      '--workspace', WORKSPACE_ID,
      '--lease', 'lease_1',
      '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '0',
      '--capsule', 'cap_root',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-acquire-lease',
        json: true,
        workspaceId: WORKSPACE_ID,
        leaseId: 'lease_1',
        ownerId: 'unified-mpc:123',
        acquiredAtMs: 0,
        capsuleIds: ['cap_root'],
        evidenceRefIds: [],
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '1797897600000', '--capsule', 'cap_root',
    ];
    expect(parseContextBrokerAcquireLeaseArgs(['acquire-lease'])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs(base.filter((value) => value !== WORKSPACE_ID))).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123', '--acquired-at-ms', '0', '--capsule', 'cap_root',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--acquired-at-ms', '0', '--capsule', 'cap_root',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--capsule', 'cap_root',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--acquired-at-ms', '0',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--workspace', WORKSPACE_ID,
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--lease', 'lease_2',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--owner', 'unified-mpc:456',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--acquired-at-ms', '1',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--expires-at-ms', '1797901200000', '--expires-at-ms', '1797904800000',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--json', '--json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--acquired-at-ms', '-1',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--capsule',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--capsule', '--json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--capsule', '   ',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', 'not-a-workspace', '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--acquired-at-ms', '0', '--capsule', 'cap_root',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--policy', 'broad',
    ])).toMatchObject({ ok: false });
  });

  it('caps each pin list at 256 ids', () => {
    const ids = Array.from({ length: 256 }, (_, index) => `cap_${index}`);
    const args = [
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '0',
      ...ids.flatMap((id) => ['--capsule', id]),
    ];
    expect(parseContextBrokerAcquireLeaseArgs(args)).toMatchObject({ ok: true });
    expect(parseContextBrokerAcquireLeaseArgs([...args, '--capsule', 'cap_256'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerRenewLeaseArgs', () => {
  it('requires workspace, lease, owner and expiry while accepting --json', () => {
    expect(parseContextBrokerRenewLeaseArgs([
      'renew-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--expires-at-ms', '1797904800000',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-renew-lease',
        json: false,
        workspaceId: WORKSPACE_ID,
        leaseId: 'lease_1',
        ownerId: 'unified-mpc:123',
        expiresAtMs: 1797904800000,
      },
    });
    expect(parseContextBrokerArgs([
      'renew-lease', '--json', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--expires-at-ms', '1797904800000',
    ])).toMatchObject({ ok: true, value: { kind: 'context-broker-renew-lease', json: true } });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'renew-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--expires-at-ms', '1797904800000',
    ];
    expect(parseContextBrokerRenewLeaseArgs(['renew-lease'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([
      'renew-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--lease', 'lease_2'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--owner', 'other'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--expires-at-ms', '1'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--expires-at-ms', '1.5'])).toMatchObject({ ok: false });
    expect(parseContextBrokerRenewLeaseArgs([...base, '--unknown'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerReleaseLeaseArgs', () => {
  it('requires workspace, lease and owner while accepting --json', () => {
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-release-lease',
        json: false,
        workspaceId: WORKSPACE_ID,
        leaseId: 'lease_1',
        ownerId: 'unified-mpc:123',
      },
    });
    expect(parseContextBrokerArgs([
      'release-lease', '--json', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
    ])).toMatchObject({ ok: true, value: { kind: 'context-broker-release-lease', json: true } });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    expect(parseContextBrokerReleaseLeaseArgs(['release-lease'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--owner', 'unified-mpc:456',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', 'bad', '--lease', 'lease_1', '--owner', 'unified-mpc:123',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--json', '--json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeaseArgs([
      'release-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123', '--apply',
    ])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerReleaseLeasesByOwnerArgs', () => {
  it('requires workspace and owner while accepting --json', () => {
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-release-leases-by-owner',
        json: false,
        workspaceId: WORKSPACE_ID,
        ownerId: 'unified-mpc:123',
      },
    });
    expect(parseContextBrokerArgs([
      'release-leases-by-owner', '--json', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123',
    ])).toMatchObject({ ok: true, value: { kind: 'context-broker-release-leases-by-owner', json: true } });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    expect(parseContextBrokerReleaseLeasesByOwnerArgs(['release-leases-by-owner'])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--workspace', WORKSPACE_ID,
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--owner', 'unified-mpc:123',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123', '--owner', 'unified-mpc:456',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123', '--json', '--json',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReleaseLeasesByOwnerArgs([
      'release-leases-by-owner', '--workspace', WORKSPACE_ID, '--owner', 'unified-mpc:123', '--force',
    ])).toMatchObject({ ok: false });
  });
});

describe('context broker lease output', () => {
  it('renders acquired and renewed leases plus canonical JSON', () => {
    expect(formatContextBrokerAcquireLease(lease)).toBe(
      `acquired lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T01:00:00.000Z pins capsules=1 evidence=2`,
    );
    expect(formatContextBrokerRenewLease({ ...lease, expiresAtMs: Date.parse('2026-12-22T02:00:00.000Z') })).toBe(
      `renewed lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T02:00:00.000Z pins capsules=1 evidence=2`,
    );
    expect(JSON.parse(contextBrokerLeaseJson(lease))).toEqual(lease);
    expect(contextBrokerLeaseExitCode()).toBe(0);
  });

  it('renders release results for found and unknown lease ids', () => {
    expect(formatContextBrokerReleaseLease('lease_1', true)).toBe('released lease lease_1');
    expect(formatContextBrokerReleaseLease('lease_1', false)).toBe('lease lease_1 not stored');
    expect(JSON.parse(contextBrokerReleaseLeaseJson(true))).toEqual({ released: true });
    expect(JSON.parse(contextBrokerReleaseLeaseJson(false))).toEqual({ released: false });
  });

  it('renders release-by-owner count and JSON', () => {
    expect(formatContextBrokerReleaseLeasesByOwner('unified-mpc:123', 2)).toBe(
      'released 2 leases owned by unified-mpc:123',
    );
    expect(JSON.parse(contextBrokerReleaseLeasesByOwnerJson(2))).toEqual({ removed: 2 });
  });
});
