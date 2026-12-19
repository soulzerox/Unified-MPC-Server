import { describe, expect, it } from 'vitest';
import { computeApprovalActionFingerprint } from '@unified-mpc/domain';
import { normalizeBatchManifest, type BatchManifestToolDescriptor } from './approval-batch.js';

const describeTool = (name: string): BatchManifestToolDescriptor | undefined => {
  if (name === 'read_file') {
    return { permission: 'READ', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
  }
  if (name === 'delete_file') {
    return { permission: 'WRITE', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } };
  }
  return undefined;
};

describe('normalizeBatchManifest', () => {
  it('normalizes calls and groups with the executor default ids and raw key mapping', () => {
    const result = normalizeBatchManifest({
      calls: [
        { tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'a.txt' } },
        { id: 'del', tool: 'delete_file', arguments: { workspaceId: 'ws-1', path: 'b.txt' }, dependsOn: ['call-1'], timeoutMs: 5000 },
      ],
      groups: [
        { calls: [{ tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'c.txt' } }] },
        { id: 'second', parallel: false, calls: [{ tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'd.txt' } }] },
      ],
    }, describeTool);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      parallel: true,
      maxConcurrency: 8,
      calls: [
        { id: 'call-1', tool: 'read_file', input: { workspaceId: 'ws-1', path: 'a.txt' }, dependencies: [], parallelSafe: true },
        { id: 'del', tool: 'delete_file', input: { workspaceId: 'ws-1', path: 'b.txt' }, dependencies: ['call-1'], timeoutMs: 5000, parallelSafe: false },
      ],
      groups: [
        {
          id: 'group-1',
          parallel: true,
          calls: [{ id: 'call-3', tool: 'read_file', input: { workspaceId: 'ws-1', path: 'c.txt' }, dependencies: [], parallelSafe: true }],
        },
        {
          id: 'second',
          parallel: false,
          calls: [{ id: 'call-4', tool: 'read_file', input: { workspaceId: 'ws-1', path: 'd.txt' }, dependencies: [], parallelSafe: true }],
        },
      ],
    });
  });

  it('omits empty groups and absent timeouts and keeps the plan deterministic', () => {
    const raw = {
      parallel: false,
      maxConcurrency: 3,
      calls: [{ tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'a.txt' } }],
    };
    const first = normalizeBatchManifest(raw, describeTool);
    const second = normalizeBatchManifest(raw, describeTool);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.groups).toBeUndefined();
    expect(first.value.parallel).toBe(false);
    expect(first.value.maxConcurrency).toBe(3);
    expect(first.value.calls[0]).not.toHaveProperty('timeoutMs');
  });

  it('marks unknown tool metadata as not parallel-safe', () => {
    const result = normalizeBatchManifest({
      calls: [{ tool: 'custom_tool', arguments: {} }],
    }, () => undefined);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.calls[0]?.parallelSafe).toBe(false);
  });

  it('rejects nested tool_batch calls', () => {
    const result = normalizeBatchManifest({
      calls: [{ tool: 'tool_batch', arguments: { calls: [] } }],
    }, describeTool);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_INPUT');
    expect(result.error.message).toContain('Nested tool_batch');
  });

  it('rejects duplicate call ids across top-level calls and groups', () => {
    const result = normalizeBatchManifest({
      calls: [{ id: 'same', tool: 'read_file', arguments: {} }],
      groups: [{ calls: [{ id: 'same', tool: 'read_file', arguments: {} }] }],
    }, describeTool);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('Duplicate batch call id');
  });

  it('rejects duplicate group ids', () => {
    const result = normalizeBatchManifest({
      groups: [
        { id: 'g', calls: [{ tool: 'read_file', arguments: {} }] },
        { id: 'g', calls: [{ tool: 'read_file', arguments: {} }] },
      ],
    }, describeTool);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('Duplicate batch group id');
  });

  it('rejects unknown dependencies and dependencies on a later sequential group', () => {
    const unknown = normalizeBatchManifest({
      calls: [{ tool: 'read_file', arguments: {}, dependsOn: ['ghost'] }],
    }, describeTool);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.message).toContain('Unknown batch dependency');

    const laterGroup = normalizeBatchManifest({
      groups: [
        { calls: [{ id: 'a', tool: 'read_file', arguments: {}, dependsOn: ['b'] }] },
        { calls: [{ id: 'b', tool: 'read_file', arguments: {} }] },
      ],
    }, describeTool);
    expect(laterGroup.ok).toBe(false);
    if (!laterGroup.ok) expect(laterGroup.error.message).toContain('later sequential group');
  });

  it('rejects plans beyond the schema bounds', () => {
    const calls = Array.from({ length: 51 }, (_, index) => ({ id: `c-${index}`, tool: 'read_file', arguments: {} }));
    const result = normalizeBatchManifest({ calls }, describeTool);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_INPUT');
  });

  it('ignores approval and goal-lease envelopes added by the registry', () => {
    const result = normalizeBatchManifest({
      userConfirmed: true,
      agentRationale: 'why',
      goalLease: { goalId: 'g', leaseToken: 't', leaseGeneration: 1 },
      calls: [{ tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'a.txt' } }],
    }, describeTool);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).not.toHaveProperty('userConfirmed');
    expect(result.value.calls).toHaveLength(1);
  });

  it('fingerprints the whole manifest: any added, removed, reordered or edited field changes it', () => {
    const base = {
      parallel: true,
      maxConcurrency: 8,
      calls: [
        { id: 'a', tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'a.txt' } },
        { id: 'b', tool: 'delete_file', arguments: { workspaceId: 'ws-1', path: 'b.txt' }, dependsOn: ['a'], timeoutMs: 5000 },
      ],
    };
    const fingerprintOf = (raw: unknown): string => {
      const normalized = normalizeBatchManifest(raw, describeTool);
      if (!normalized.ok) throw new Error(normalized.error.message);
      return computeApprovalActionFingerprint({ tool: 'tool_batch', input: normalized.value });
    };
    const baseline = fingerprintOf(base);
    expect(fingerprintOf(base)).toBe(baseline);
    expect(fingerprintOf({
      ...base,
      calls: [...base.calls, { id: 'c', tool: 'read_file', arguments: { workspaceId: 'ws-1', path: 'c.txt' } }],
    })).not.toBe(baseline);
    expect(fingerprintOf({ ...base, calls: [base.calls[1], base.calls[0]] })).not.toBe(baseline);
    expect(fingerprintOf({
      ...base,
      calls: [base.calls[0], { ...base.calls[1], arguments: { workspaceId: 'ws-1', path: 'other.txt' } }],
    })).not.toBe(baseline);
    expect(fingerprintOf({
      ...base,
      calls: [base.calls[0], { ...base.calls[1], dependsOn: [] }],
    })).not.toBe(baseline);
    expect(fingerprintOf({
      ...base,
      calls: [base.calls[0], { ...base.calls[1], timeoutMs: 6000 }],
    })).not.toBe(baseline);
    expect(fingerprintOf({ ...base, maxConcurrency: 4 })).not.toBe(baseline);
    expect(fingerprintOf({ ...base, parallel: false })).not.toBe(baseline);
    expect(fingerprintOf({ ...base, calls: [base.calls[0]] })).not.toBe(baseline);
    // Tool metadata is derived into the manifest: a metadata change flipping
    // `parallelSafe` changes the frozen action and requires a new approval.
    const readAsNonParallel = (name: string): BatchManifestToolDescriptor | undefined => {
      const descriptor = describeTool(name);
      return name === 'read_file' && descriptor !== undefined
        ? { ...descriptor, permission: 'EXECUTE' }
        : descriptor;
    };
    const flipped = normalizeBatchManifest(base, readAsNonParallel);
    expect(flipped.ok).toBe(true);
    if (flipped.ok) {
      expect(flipped.value.calls[0]?.parallelSafe).toBe(false);
      expect(computeApprovalActionFingerprint({ tool: 'tool_batch', input: flipped.value })).not.toBe(baseline);
    }
  });
});
