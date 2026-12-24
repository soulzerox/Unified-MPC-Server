import { describe, expect, it } from 'vitest';
import {
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  MAX_CONTEXT_BROKER_TEXT_LENGTH,
  type ContextBrokerReclaimResult,
  type ContextCapsule,
  type ContextFreshEvidenceResult,
  type ContextLease,
  type ContextSelectionReceipt,
  type DelegatedContextCompletion,
} from '@unified-mpc/domain';
import {
  contextBrokerCompleteDelegationJson,
  contextBrokerDelegateJson,
  contextBrokerDelegationExitCode,
  contextBrokerFreshEvidenceExitCode,
  contextBrokerFreshEvidenceJson,
  contextBrokerLineageExitCode,
  contextBrokerLineageJson,
  contextBrokerLeaseExitCode,
  contextBrokerLeaseJson,
  contextBrokerPutCapsuleJson,
  contextBrokerSelectEvidenceExitCode,
  contextBrokerSelectEvidenceJson,
  contextBrokerReclaimExitCode,
  contextBrokerReclaimJson,
  contextBrokerReleaseLeaseJson,
  contextBrokerReleaseLeasesByOwnerJson,
  contextBrokerSnapshotJson,
  EMPTY_CONTEXT_BROKER_SNAPSHOT,
  formatContextBrokerAcquireLease,
  formatContextBrokerCompleteDelegation,
  formatContextBrokerDelegate,
  formatContextBrokerFreshEvidence,
  formatContextBrokerLineage,
  formatContextBrokerPutCapsule,
  formatContextBrokerSelectEvidence,
  formatContextBrokerReclaim,
  formatContextBrokerReleaseLease,
  formatContextBrokerReleaseLeasesByOwner,
  formatContextBrokerRenewLease,
  formatContextBrokerSnapshot,
  parseContextBrokerAcquireLeaseArgs,
  parseContextBrokerArgs,
  parseContextBrokerCompleteDelegationArgs,
  parseContextBrokerDelegateArgs,
  parseContextBrokerDelegatedResult,
  parseContextBrokerFreshEvidenceArgs,
  parseContextBrokerFreshEvidenceFingerprints,
  parseContextBrokerLineageArgs,
  parseContextBrokerPrimaryCapsule,
  parseContextBrokerPutCapsuleArgs,
  parseContextBrokerSelectEvidenceArgs,
  parseContextBrokerSelectEvidenceCandidates,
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
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('delegationDepth') },
    });
    expect(parseContextBrokerPrimaryCapsule(JSON.stringify({ ...capsule, parentCapsuleId: 'cap_parent', delegationDepth: 1 }), WORKSPACE_ID)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('delegationDepth') },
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
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--capsule', 'cap_a', '--capsule', ' cap_a ',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerReclaimArgs([
      'reclaim', '--workspace', WORKSPACE_ID, '--evidence-ref', 'ev_1', '--evidence-ref', 'ev_1',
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
    expect(parseContextBrokerAcquireLeaseArgs([
      ...base, '--capsule', ' cap_root ',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '0', '--evidence-ref', 'ev_1', '--evidence-ref', ' ev_1 ',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '1797897600000', '--expires-at-ms', '1797897600000', '--capsule', 'cap_root',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerAcquireLeaseArgs([
      'acquire-lease', '--workspace', WORKSPACE_ID, '--lease', 'lease_1', '--owner', 'unified-mpc:123',
      '--acquired-at-ms', '1797897600000', '--expires-at-ms', '1797897599999', '--capsule', 'cap_root',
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

  it('renders timestamps outside the Date ISO range without throwing', () => {
    const leaseWithLargeTimestamp: ContextLease = {
      ...lease,
      acquiredAtMs: Number.MAX_SAFE_INTEGER,
      expiresAtMs: undefined,
    };
    expect(formatContextBrokerAcquireLease(leaseWithLargeTimestamp)).toBe(
      `acquired lease lease_1 owner unified-mpc:123 acquired ${Number.MAX_SAFE_INTEGER} no-expiry pins capsules=1 evidence=2`,
    );
    const leasePastDateRange: ContextLease = {
      ...lease,
      acquiredAtMs: 8_640_000_000_000_001,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
    };
    expect(formatContextBrokerSnapshot({
      capsules: [],
      leases: [leasePastDateRange],
    }, WORKSPACE_ID)).toContain(`expires ${Number.MAX_SAFE_INTEGER}`);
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

const childCapsule: ContextCapsule = {
  capsuleId: 'cap_child',
  schemaVersion: 1,
  audience: 'delegated',
  projectId: 'project_1',
  workspaceId: WORKSPACE_ID,
  executionGeneration: 1,
  delegationId: 'del_1',
  parentCapsuleId: 'cap_root',
  delegationDepth: 1,
  objective: 'Review the failing close gate',
  constraints: ['no force push'],
  authorityActions: ['read'],
  evidenceRefs: [capsule.evidenceRefs[0]!],
  tokenBudget: 2000,
};

const completion: DelegatedContextCompletion = {
  mergedEvidenceRefs: [
    ...capsule.evidenceRefs,
    {
      refId: 'ev_check',
      kind: 'test',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: 'fingerprint_close_gate_v1',
    },
  ],
  releasedLeaseCount: 1,
};

describe('parseContextBrokerDelegateArgs', () => {
  it('accepts repeatable authority actions and evidence refs while accepting --json', () => {
    expect(parseContextBrokerDelegateArgs([
      'delegate',
      '--workspace', WORKSPACE_ID,
      '--parent', ' cap_root ',
      '--capsule', ' cap_child ',
      '--delegation', ' del_1 ',
      '--objective', '  Review the failing close gate  ',
      '--token-budget', '2000',
      '--authority', 'read',
      '--authority', 'edit',
      '--evidence-ref', ' ev_1 ',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-delegate',
        json: false,
        workspaceId: WORKSPACE_ID,
        parentCapsuleId: 'cap_root',
        capsuleId: 'cap_child',
        delegationId: 'del_1',
        objective: 'Review the failing close gate',
        authorityActions: ['read', 'edit'],
        evidenceRefIds: ['ev_1'],
        tokenBudget: 2000,
      },
    });
    expect(parseContextBrokerArgs([
      'delegate', '--json',
      '--workspace', WORKSPACE_ID,
      '--parent', 'cap_root',
      '--capsule', 'cap_child',
      '--delegation', 'del_1',
      '--objective', 'Review the failing close gate',
      '--token-budget', '1',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-delegate',
        json: true,
        workspaceId: WORKSPACE_ID,
        parentCapsuleId: 'cap_root',
        capsuleId: 'cap_child',
        delegationId: 'del_1',
        objective: 'Review the failing close gate',
        authorityActions: [],
        evidenceRefIds: [],
        tokenBudget: 1,
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'delegate',
      '--workspace', WORKSPACE_ID,
      '--parent', 'cap_root',
      '--capsule', 'cap_child',
      '--delegation', 'del_1',
      '--objective', 'Review the failing close gate',
      '--token-budget', '2000',
    ];
    const withValue = (flag: string, value: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index + 1), value, ...base.slice(index + 2)];
    };
    const without = (flag: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index), ...base.slice(index + 2)];
    };
    expect(parseContextBrokerDelegateArgs(['delegate'])).toMatchObject({ ok: false });
    for (const flag of ['--workspace', '--parent', '--capsule', '--delegation', '--objective', '--token-budget']) {
      expect(parseContextBrokerDelegateArgs(without(flag))).toMatchObject({ ok: false });
      expect(parseContextBrokerDelegateArgs([...without(flag), flag])).toMatchObject({ ok: false });
      const index = base.indexOf(flag);
      expect(parseContextBrokerDelegateArgs([...base, flag, base[index + 1]!])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerDelegateArgs(withValue('--workspace', 'Unified MCP Server'))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    for (const flag of ['--parent', '--capsule', '--delegation']) {
      for (const value of ['--json', '   ', 'x'.repeat(513)]) {
        expect(parseContextBrokerDelegateArgs(withValue(flag, value))).toMatchObject({ ok: false });
      }
    }
    for (const objective of ['', '   ', '--json', 'x'.repeat(4097)]) {
      expect(parseContextBrokerDelegateArgs(withValue('--objective', objective))).toMatchObject({ ok: false });
    }
    for (const budget of ['0', '-1', '1.5', '01', '9007199254740992', '--json', '']) {
      expect(parseContextBrokerDelegateArgs(withValue('--token-budget', budget))).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerDelegateArgs([...base, '--authority', ' read '])).toMatchObject({
      ok: true,
      value: { authorityActions: ['read'] },
    });
    expect(parseContextBrokerDelegateArgs([...base, '--authority', '   '])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--authority', 'root'])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--authority'])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--authority', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--evidence-ref'])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--evidence-ref', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--evidence-ref', '  '])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([
      ...base, '--evidence-ref', 'ev_1', '--evidence-ref', ' ev_1 ',
    ])).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegateArgs([...base, '--apply'])).toMatchObject({ ok: false });
    expect(parseContextBrokerArgs(['list', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
  });

  it('caps each repeatable list at 256 entries', () => {
    const base = [
      'delegate',
      '--workspace', WORKSPACE_ID,
      '--parent', 'cap_root',
      '--capsule', 'cap_child',
      '--delegation', 'del_1',
      '--objective', 'Review the failing close gate',
      '--token-budget', '2000',
    ];
    const authorities = Array.from({ length: 256 }, () => ['--authority', 'read']).flat();
    expect(parseContextBrokerDelegateArgs([...base, ...authorities])).toMatchObject({ ok: true });
    expect(parseContextBrokerDelegateArgs([...base, ...authorities, '--authority', 'edit'])).toMatchObject({ ok: false });
    const refs = Array.from({ length: 256 }, (_, index) => ['--evidence-ref', `ev_${index}`]).flat();
    expect(parseContextBrokerDelegateArgs([...base, ...refs])).toMatchObject({ ok: true });
    expect(parseContextBrokerDelegateArgs([...base, ...refs, '--evidence-ref', 'ev_256'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerCompleteDelegationArgs', () => {
  it('requires workspace, parent, child, owner and file while accepting --json', () => {
    expect(parseContextBrokerCompleteDelegationArgs([
      'complete-delegation',
      '--workspace', WORKSPACE_ID,
      '--parent', ' cap_root ',
      '--child', ' cap_child ',
      '--owner', ' unified-mpc:123 ',
      '--file', 'delegation-result.json',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-complete-delegation',
        json: false,
        workspaceId: WORKSPACE_ID,
        parentCapsuleId: 'cap_root',
        childCapsuleId: 'cap_child',
        ownerId: 'unified-mpc:123',
        filePath: 'delegation-result.json',
      },
    });
    expect(parseContextBrokerArgs([
      'complete-delegation', '--json',
      '--workspace', WORKSPACE_ID,
      '--parent', 'cap_root',
      '--child', 'cap_child',
      '--owner', 'unified-mpc:123',
      '--file', 'delegation-result.json',
    ])).toMatchObject({
      ok: true,
      value: { kind: 'context-broker-complete-delegation', json: true },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'complete-delegation',
      '--workspace', WORKSPACE_ID,
      '--parent', 'cap_root',
      '--child', 'cap_child',
      '--owner', 'unified-mpc:123',
      '--file', 'delegation-result.json',
    ];
    const withValue = (flag: string, value: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index + 1), value, ...base.slice(index + 2)];
    };
    const without = (flag: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index), ...base.slice(index + 2)];
    };
    expect(parseContextBrokerCompleteDelegationArgs(['complete-delegation'])).toMatchObject({ ok: false });
    for (const flag of ['--workspace', '--parent', '--child', '--owner', '--file']) {
      expect(parseContextBrokerCompleteDelegationArgs(without(flag))).toMatchObject({ ok: false });
      expect(parseContextBrokerCompleteDelegationArgs([...without(flag), flag])).toMatchObject({ ok: false });
      const index = base.indexOf(flag);
      expect(parseContextBrokerCompleteDelegationArgs([...base, flag, base[index + 1]!])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--workspace', 'Unified MCP Server'))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--parent', '  '))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--parent', 'x'.repeat(513)))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--child', '  '))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--child', 'x'.repeat(513)))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--owner', '  '))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--owner', 'x'.repeat(513)))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--file', ''))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs(withValue('--file', '--json'))).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerCompleteDelegationArgs([...base, '--apply'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerDelegatedResult', () => {
  it('accepts strict results with defaults and trims ids, summary and changedRevision', () => {
    const minimal = parseContextBrokerDelegatedResult(JSON.stringify({
      delegationId: ' del_1 ',
      status: 'completed',
      summary: '  Close gate reviewed  ',
    }));
    expect(minimal).toEqual({
      ok: true,
      value: {
        delegationId: 'del_1',
        status: 'completed',
        summary: 'Close gate reviewed',
        evidenceRefs: [],
        blockers: [],
      },
    });
    if (minimal.ok) expect('changedRevision' in minimal.value).toBe(false);

    expect(parseContextBrokerDelegatedResult(JSON.stringify({
      delegationId: 'del_1',
      status: 'blocked',
      summary: 'Close gate blocked',
      evidenceRefs: [{
        refId: ' ev_check ',
        kind: 'test',
        workspaceId: ` ${WORKSPACE_ID} `,
        sourceFingerprint: ' fingerprint_close_gate_v1 ',
        restricted: false,
      }, {
        refId: 'ev_other',
        kind: 'doc',
        workspaceId: WORKSPACE_ID,
        sourceFingerprint: 'fp',
      }],
      changedRevision: ' rev_1 ',
      blockers: ['no force push', 'retry after fix'],
    }))).toEqual({
      ok: true,
      value: {
        delegationId: 'del_1',
        status: 'blocked',
        summary: 'Close gate blocked',
        evidenceRefs: [
          {
            refId: 'ev_check',
            kind: 'test',
            workspaceId: WORKSPACE_ID,
            sourceFingerprint: 'fingerprint_close_gate_v1',
            restricted: false,
          },
          {
            refId: 'ev_other',
            kind: 'doc',
            workspaceId: WORKSPACE_ID,
            sourceFingerprint: 'fp',
          },
        ],
        changedRevision: 'rev_1',
        blockers: ['no force push', 'retry after fix'],
      },
    });
    for (const status of ['completed', 'blocked', 'failed']) {
      expect(parseContextBrokerDelegatedResult(JSON.stringify({
        delegationId: 'del_1', status, summary: 'ok',
      }))).toMatchObject({ ok: true, value: { status } });
    }
  });

  it('rejects malformed, non-object, unknown-key and wrong-type records', () => {
    const base = { delegationId: 'del_1', status: 'completed', summary: 'ok' };
    for (const text of ['{', '[]', 'null', '"text"', '1']) {
      expect(parseContextBrokerDelegatedResult(text)).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, extra: true }))).toMatchObject({ ok: false });
    for (const key of ['delegationId', 'status', 'summary']) {
      const record: Record<string, unknown> = { ...base };
      delete record[key];
      expect(parseContextBrokerDelegatedResult(JSON.stringify(record))).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, delegationId: '  ' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, delegationId: 'x'.repeat(513) }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, delegationId: 1 }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, status: 'done' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, status: 1 }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, summary: '  ' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, summary: 'x'.repeat(4097) }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, summary: 1 }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, changedRevision: '  ' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, changedRevision: 'x'.repeat(513) }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, changedRevision: 1 }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, blockers: 'x' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, blockers: [1] }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, blockers: [''] }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, blockers: ['   '] }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, blockers: ['x'.repeat(4097)] }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({
      ...base, blockers: Array.from({ length: 257 }, () => 'x'),
    }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, evidenceRefs: 'x' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({
      ...base,
      evidenceRefs: Array.from({ length: 257 }, (_, index) => ({
        refId: `ev_${index}`, kind: 'test', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp',
      })),
    }))).toMatchObject({ ok: false });
  });

  it('reports shared broker bounds in delegated result validation messages', () => {
    const base = { delegationId: 'del_1', status: 'completed', summary: 'ok' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...base, delegationId: 'x'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1) }, `delegationId must be trimmed 1-${MAX_CONTEXT_BROKER_ID_LENGTH} characters`],
      [{ ...base, summary: 1 }, `summary must be trimmed 1-${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`],
      [{ ...base, summary: 'x'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1) }, `summary must be trimmed 1-${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`],
      [{ ...base, evidenceRefs: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => ({})) }, `evidenceRefs must be an array of at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} refs`],
      [{ ...base, changedRevision: 'x'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1) }, `changedRevision must be trimmed 1-${MAX_CONTEXT_BROKER_ID_LENGTH} characters`],
      [{ ...base, blockers: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => 'x') }, `blockers must be an array of at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} strings`],
      [{ ...base, blockers: ['x'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1)] }, `blockers must be non-empty strings of at most ${MAX_CONTEXT_BROKER_TEXT_LENGTH} characters`],
    ];
    for (const [record, message] of cases) {
      expect(parseContextBrokerDelegatedResult(JSON.stringify(record))).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT', message },
      });
    }
  });

  it('rejects duplicate delegated result evidence refs', () => {
    const base = { delegationId: 'del_1', status: 'completed', summary: 'ok' };
    const ref = { refId: 'ev_1', kind: 'test', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp' };
    expect(parseContextBrokerDelegatedResult(JSON.stringify({
      ...base,
      evidenceRefs: [ref, ref],
    }))).toMatchObject({ ok: false });
    expect(parseContextBrokerDelegatedResult(JSON.stringify({
      ...base,
      evidenceRefs: [ref, { ...ref, refId: 'ev_2' }],
    }))).toMatchObject({ ok: true });
  });

  it('rejects malformed delegated evidence refs', () => {
    const base = { delegationId: 'del_1', status: 'completed', summary: 'ok' };
    const ref = { refId: 'ev_1', kind: 'test', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp' };
    for (const evidenceRefs of [
      [null],
      [[]],
      ['x'],
      [{ ...ref, extra: true }],
      [{ ...ref, refId: '  ' }],
      [{ ...ref, refId: 'x'.repeat(513) }],
      [{ ...ref, kind: 'unknown' }],
      [{ ...ref, workspaceId: '  ' }],
      [{ ...ref, workspaceId: 'x'.repeat(129) }],
      [{ ...ref, sourceFingerprint: '  ' }],
      [{ ...ref, sourceFingerprint: 'x'.repeat(513) }],
      [{ ...ref, restricted: 'yes' }],
      [{ kind: 'test', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp' }],
      [{ refId: 'ev_1', kind: 'test', workspaceId: WORKSPACE_ID }],
    ]) {
      expect(parseContextBrokerDelegatedResult(JSON.stringify({ ...base, evidenceRefs }))).toMatchObject({ ok: false });
    }
  });
});

describe('context broker delegation output', () => {
  it('renders the delegated capsule line, canonical JSON and exit code', () => {
    expect(formatContextBrokerDelegate(childCapsule)).toBe(
      'delegated capsule cap_child delegated objective "Review the failing close gate" evidence 1 tokens 2000 parent cap_root constraints 1',
    );
    expect(JSON.parse(contextBrokerDelegateJson(childCapsule))).toEqual(childCapsule);
    expect(contextBrokerDelegationExitCode()).toBe(0);
  });

  it('renders merged evidence, released leases and JSON', () => {
    expect(formatContextBrokerCompleteDelegation(completion, 'cap_root', 'cap_child')).toBe([
      'completed delegation parent cap_root child cap_child',
      'merged evidence 2',
      `  evidence ev_1 structural ${WORKSPACE_ID} ${'a'.repeat(64)}`,
      `  evidence ev_check test ${WORKSPACE_ID} fingerprint_close_gate_v1`,
      'released leases 1',
    ].join('\n'));
    expect(JSON.parse(contextBrokerCompleteDelegationJson(completion))).toEqual({
      mergedEvidenceRefs: completion.mergedEvidenceRefs,
      releasedLeaseCount: 1,
    });
  });
});

describe('parseContextBrokerSelectEvidenceArgs', () => {
  it('requires workspace, capsule and file while accepting --json', () => {
    expect(parseContextBrokerSelectEvidenceArgs([
      'select-evidence',
      '--workspace', WORKSPACE_ID,
      '--capsule', ' cap_root ',
      '--file', 'candidates.json',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-select-evidence',
        json: false,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_root',
        filePath: 'candidates.json',
      },
    });
    expect(parseContextBrokerArgs([
      'select-evidence', '--json',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_root',
      '--file', 'candidates.json',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-select-evidence',
        json: true,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_root',
        filePath: 'candidates.json',
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'select-evidence',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_root',
      '--file', 'candidates.json',
    ];
    const withValue = (flag: string, value: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index + 1), value, ...base.slice(index + 2)];
    };
    const without = (flag: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index), ...base.slice(index + 2)];
    };
    expect(parseContextBrokerSelectEvidenceArgs(['select-evidence'])).toMatchObject({ ok: false });
    for (const flag of ['--workspace', '--capsule', '--file']) {
      expect(parseContextBrokerSelectEvidenceArgs(without(flag))).toMatchObject({ ok: false });
      expect(parseContextBrokerSelectEvidenceArgs([...without(flag), flag])).toMatchObject({ ok: false });
      const index = base.indexOf(flag);
      expect(parseContextBrokerSelectEvidenceArgs([...base, flag, base[index + 1]!])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerSelectEvidenceArgs(withValue('--workspace', 'Unified MCP Server'))).toMatchObject({ ok: false });
    for (const value of ['', '   ', '--json', 'x'.repeat(513)]) {
      expect(parseContextBrokerSelectEvidenceArgs(withValue('--capsule', value))).toMatchObject({ ok: false });
    }
    for (const value of ['', '--json']) {
      expect(parseContextBrokerSelectEvidenceArgs(withValue('--file', value))).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerSelectEvidenceArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerSelectEvidenceArgs([...base, '--apply'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerSelectEvidenceCandidates', () => {
  const ref = {
    refId: ' ev_1 ',
    kind: 'structural',
    workspaceId: ` ${WORKSPACE_ID} `,
    sourceFingerprint: ` ${'a'.repeat(64)} `,
  };

  it('accepts a strict candidate array with defaults and trims ref fields', () => {
    expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([]))).toEqual({ ok: true, value: [] });
    expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([
      { ref, tokenCost: 100, score: 10 },
      {
        ref: { ...ref, refId: 'ev_2', restricted: true },
        tokenCost: 5,
        score: 0,
        pinned: true,
      },
    ]))).toEqual({
      ok: true,
      value: [
        {
          ref: {
            refId: 'ev_1',
            kind: 'structural',
            workspaceId: WORKSPACE_ID,
            sourceFingerprint: 'a'.repeat(64),
          },
          tokenCost: 100,
          score: 10,
        },
        {
          ref: {
            refId: 'ev_2',
            kind: 'structural',
            workspaceId: WORKSPACE_ID,
            sourceFingerprint: 'a'.repeat(64),
            restricted: true,
          },
          tokenCost: 5,
          score: 0,
          pinned: true,
        },
      ],
    });
  });

  it('rejects malformed, non-array, unknown-key and out-of-range candidates', () => {
    const candidate = { ref, tokenCost: 100, score: 10 };
    for (const text of ['{', '{}', 'null', '"text"', '1']) {
      expect(parseContextBrokerSelectEvidenceCandidates(text)).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([
      ...Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS }, () => candidate),
      candidate,
    ]))).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `candidate list must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} candidates`,
      },
    });
    for (const entry of [null, [], 'x', { ...candidate, extra: true }]) {
      expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([entry]))).toMatchObject({ ok: false });
    }
    for (const tokenCost of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100', null]) {
      expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([{ ...candidate, tokenCost }]))).toMatchObject({ ok: false });
    }
    for (const score of [-1, '10', null]) {
      expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([{ ...candidate, score }]))).toMatchObject({ ok: false });
    }
    for (const pinned of ['yes', 1, null]) {
      expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([{ ...candidate, pinned }]))).toMatchObject({ ok: false });
    }
    for (const badRef of [
      null,
      { ...ref, extra: true },
      { ...ref, refId: '  ' },
      { ...ref, kind: 'unknown' },
      { ...ref, workspaceId: '  ' },
      { ...ref, sourceFingerprint: '  ' },
      { ...ref, restricted: 'yes' },
      { kind: 'structural', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp' },
    ]) {
      expect(parseContextBrokerSelectEvidenceCandidates(JSON.stringify([{ ...candidate, ref: badRef }]))).toMatchObject({ ok: false });
    }
  });
});

describe('context broker select evidence output', () => {
  const receipt: ContextSelectionReceipt = {
    selected: [
      { ref: capsule.evidenceRefs[0]!, tokenCost: 100, score: 10 },
      {
        ref: { refId: 'ev_2', kind: 'doc', workspaceId: WORKSPACE_ID, sourceFingerprint: 'fp_2' },
        tokenCost: 20,
        score: 1,
        pinned: true,
      },
    ],
    omitted: [{ refId: 'ev_3', reason: 'over-budget' }],
    totalTokens: 120,
    budget: 8000,
    overBudget: false,
  };

  it('renders selected, omitted and budget lines, JSON and exit code', () => {
    expect(formatContextBrokerSelectEvidence(receipt, 'cap_root')).toBe([
      'context broker select evidence capsule cap_root',
      'selected 2 tokens 120 budget 8000 over-budget no',
      `  selected ev_1 structural 100 tokens score 10`,
      '  selected ev_2 doc 20 tokens score 1 pinned',
      'omitted 1',
      '  omitted ev_3 over-budget',
    ].join('\n'));
    expect(JSON.parse(contextBrokerSelectEvidenceJson(receipt))).toEqual(receipt);
    expect(contextBrokerSelectEvidenceExitCode()).toBe(0);
  });
});

describe('parseContextBrokerFreshEvidenceArgs', () => {
  it('requires workspace, capsule and file while accepting --generation and --json', () => {
    expect(parseContextBrokerFreshEvidenceArgs([
      'fresh-evidence',
      '--workspace', WORKSPACE_ID,
      '--capsule', ' cap_root ',
      '--file', 'fingerprints.json',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-fresh-evidence',
        json: false,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_root',
        filePath: 'fingerprints.json',
      },
    });
    expect(parseContextBrokerArgs([
      'fresh-evidence', '--json',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_root',
      '--file', 'fingerprints.json',
      '--generation', '0',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-fresh-evidence',
        json: true,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_root',
        filePath: 'fingerprints.json',
        currentExecutionGeneration: 0,
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'fresh-evidence',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_root',
      '--file', 'fingerprints.json',
    ];
    const withValue = (flag: string, value: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index + 1), value, ...base.slice(index + 2)];
    };
    const without = (flag: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index), ...base.slice(index + 2)];
    };
    expect(parseContextBrokerFreshEvidenceArgs(['fresh-evidence'])).toMatchObject({ ok: false });
    for (const flag of ['--workspace', '--capsule', '--file']) {
      expect(parseContextBrokerFreshEvidenceArgs(without(flag))).toMatchObject({ ok: false });
      expect(parseContextBrokerFreshEvidenceArgs([...without(flag), flag])).toMatchObject({ ok: false });
      const index = base.indexOf(flag);
      expect(parseContextBrokerFreshEvidenceArgs([...base, flag, base[index + 1]!])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerFreshEvidenceArgs(withValue('--workspace', 'Unified MCP Server'))).toMatchObject({ ok: false });
    for (const value of ['', '   ', '--json', 'x'.repeat(513)]) {
      expect(parseContextBrokerFreshEvidenceArgs(withValue('--capsule', value))).toMatchObject({ ok: false });
    }
    for (const value of ['', '--json']) {
      expect(parseContextBrokerFreshEvidenceArgs(withValue('--file', value))).toMatchObject({ ok: false });
    }
    for (const value of ['-1', '1.5', 'abc', '', '--json']) {
      expect(parseContextBrokerFreshEvidenceArgs([...base, '--generation', value])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerFreshEvidenceArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerFreshEvidenceArgs([...base, '--generation', '1', '--generation', '1'])).toMatchObject({ ok: false });
    expect(parseContextBrokerFreshEvidenceArgs([...base, '--apply'])).toMatchObject({ ok: false });
  });
});

describe('parseContextBrokerFreshEvidenceFingerprints', () => {
  it('accepts a strict refId to fingerprint object and trims keys/values', () => {
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({}))).toEqual({
      ok: true,
      value: new Map(),
    });
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({
      ' ev_1 ': ' fp_1 ',
      ev_2: 'fp_2',
    }))).toEqual({
      ok: true,
      value: new Map([['ev_1', 'fp_1'], ['ev_2', 'fp_2']]),
    });
  });

  it('rejects malformed JSON, non-object roots, bad keys/values and oversized maps', () => {
    for (const text of ['not json', '[]', 'null', '"text"', '1']) {
      expect(parseContextBrokerFreshEvidenceFingerprints(text)).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({ '   ': 'fp' }))).toMatchObject({ ok: false });
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({ [ 'x'.repeat(513) ]: 'fp' }))).toMatchObject({ ok: false });
    for (const value of ['', '   ', 1, null, {}, [], 'x'.repeat(513)]) {
      expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({ ev_1: value }))).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify({
      ev_1: 'fp_1',
      ' ev_1 ': 'fp_2',
    }))).toMatchObject({ ok: false });
    const tooMany = Object.fromEntries(
      Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, (_, index) => [`ev_${index}`, 'fp']),
    );
    expect(parseContextBrokerFreshEvidenceFingerprints(JSON.stringify(tooMany))).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `fingerprint file must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`,
      },
    });
  });
});

describe('formatContextBrokerFreshEvidence', () => {
  const result: ContextFreshEvidenceResult = {
    capsuleId: 'cap_root',
    freshEvidenceRefs: [{
      refId: 'ev_1',
      kind: 'structural',
      workspaceId: WORKSPACE_ID,
      sourceFingerprint: 'fp_1',
    }],
    staleEvidenceRefIds: ['ev_2'],
  };

  it('renders fresh and stale lines, JSON and exit code', () => {
    expect(formatContextBrokerFreshEvidence(result)).toBe([
      'context broker fresh evidence capsule cap_root',
      'fresh 1 stale 1',
      '  fresh ev_1 structural fp_1',
      '  stale ev_2',
    ].join('\n'));
    expect(JSON.parse(contextBrokerFreshEvidenceJson(result))).toEqual(result);
    expect(contextBrokerFreshEvidenceExitCode()).toBe(0);
  });
});

describe('parseContextBrokerLineageArgs', () => {
  it('requires workspace and capsule while accepting --json', () => {
    expect(parseContextBrokerLineageArgs([
      'lineage',
      '--workspace', WORKSPACE_ID,
      '--capsule', ' cap_child ',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-lineage',
        json: false,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_child',
      },
    });
    expect(parseContextBrokerArgs([
      'lineage', '--json',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_child',
    ])).toEqual({
      ok: true,
      value: {
        kind: 'context-broker-lineage',
        json: true,
        workspaceId: WORKSPACE_ID,
        capsuleId: 'cap_child',
      },
    });
  });

  it('rejects missing, duplicate, malformed and unknown arguments', () => {
    const base = [
      'lineage',
      '--workspace', WORKSPACE_ID,
      '--capsule', 'cap_child',
    ];
    const withValue = (flag: string, value: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index + 1), value, ...base.slice(index + 2)];
    };
    const without = (flag: string): string[] => {
      const index = base.indexOf(flag);
      return [...base.slice(0, index), ...base.slice(index + 2)];
    };
    expect(parseContextBrokerLineageArgs(['lineage'])).toMatchObject({ ok: false });
    for (const flag of ['--workspace', '--capsule']) {
      expect(parseContextBrokerLineageArgs(without(flag))).toMatchObject({ ok: false });
      expect(parseContextBrokerLineageArgs([...without(flag), flag])).toMatchObject({ ok: false });
      const index = base.indexOf(flag);
      expect(parseContextBrokerLineageArgs([...base, flag, base[index + 1]!])).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerLineageArgs(withValue('--workspace', 'Unified MCP Server'))).toMatchObject({ ok: false });
    for (const value of ['', '   ', '--json', 'x'.repeat(513)]) {
      expect(parseContextBrokerLineageArgs(withValue('--capsule', value))).toMatchObject({ ok: false });
    }
    expect(parseContextBrokerLineageArgs([...base, '--json', '--json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerLineageArgs([...base, '--file', 'fingerprints.json'])).toMatchObject({ ok: false });
    expect(parseContextBrokerLineageArgs([...base, '--apply'])).toMatchObject({ ok: false });
    expect(parseContextBrokerArgs(['list', '--workspace', WORKSPACE_ID])).toMatchObject({ ok: false });
  });
});

describe('formatContextBrokerLineage', () => {
  const child: ContextCapsule = {
    ...capsule,
    capsuleId: 'cap_child',
    audience: 'delegated',
    delegationId: 'del_1',
    parentCapsuleId: 'cap_root',
    delegationDepth: 1,
    objective: 'Review the failing close gate',
    constraints: [],
    tokenBudget: 2000,
  };

  it('renders root-first ancestry lines, JSON and exit code', () => {
    const lineage = [capsule, child];
    expect(formatContextBrokerLineage(lineage, 'cap_child')).toBe([
      'context broker lineage capsule cap_child',
      'ancestry 2',
      '  capsule cap_root primary objective "Trace the failing close gate" evidence 1 tokens 8000 constraints 1',
      '  capsule cap_child delegated objective "Review the failing close gate" evidence 1 tokens 2000 parent cap_root',
    ].join('\n'));
    expect(JSON.parse(contextBrokerLineageJson(lineage))).toEqual(lineage);
    expect(contextBrokerLineageExitCode()).toBe(0);
  });
});
