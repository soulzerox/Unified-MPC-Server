import { describe, expect, it } from 'vitest';
import type { ContextCapsule, ContextLease } from '@unified-mpc/domain';
import {
  contextBrokerSnapshotJson,
  EMPTY_CONTEXT_BROKER_SNAPSHOT,
  formatContextBrokerSnapshot,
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
