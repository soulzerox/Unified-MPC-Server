import { describe, expect, it } from 'vitest';
import {
  buildSandboxMountPlan,
  type SandboxMountPlanEntry,
} from './sandbox-mount-plan.js';
import type { SandboxProfile } from './sandbox-profile.js';

const profile: SandboxProfile = {
  workspaceRoot: '/work/goal-1',
  readOnlyMounts: ['/deps/node_modules', '/work/goal-1/package.json'],
  readWriteMounts: ['/work/goal-1'],
  hiddenPaths: ['/home/user/.ssh'],
  network: { mode: 'scoped', destinations: ['registry.npmjs.org', 'api.example.com'] },
  envAllowlist: ['PATH', 'NODE_ENV'],
  secretHandleIds: ['secret-handle:1'],
  limits: { maxProcesses: 8, timeoutMs: 60000 },
};

function entry(source: string, access: SandboxMountPlanEntry['access']): SandboxMountPlanEntry {
  return { source, target: source, access };
}

describe('buildSandboxMountPlan (#135 mount plan)', () => {
  it('builds a deterministic plan with cwd at the workspace root', () => {
    const plan = buildSandboxMountPlan(profile);
    expect(plan.workspaceRoot).toBe('/work/goal-1');
    expect(plan.cwd).toBe('/work/goal-1');
    expect(plan.mounts).toEqual([
      entry('/deps/node_modules', 'read-only'),
      entry('/work/goal-1', 'read-write'),
      entry('/work/goal-1/package.json', 'read-only'),
    ]);
    expect(plan.hiddenPaths).toEqual(['/home/user/.ssh']);
    expect(plan.network).toEqual({ mode: 'scoped', destinations: ['api.example.com', 'registry.npmjs.org'] });
    expect(plan.envAllowlist).toEqual(['NODE_ENV', 'PATH']);
    expect(plan.secretHandleIds).toEqual(['secret-handle:1']);
    expect(plan.limits).toEqual({ maxProcesses: 8, timeoutMs: 60000 });
  });

  it('is input-order independent and collapses exact duplicates', () => {
    const shuffled: SandboxProfile = {
      ...profile,
      readOnlyMounts: [...profile.readOnlyMounts].reverse(),
      network: { mode: 'scoped', destinations: ['api.example.com', 'registry.npmjs.org', 'api.example.com'] },
      envAllowlist: ['NODE_ENV', 'PATH'],
    };
    expect(buildSandboxMountPlan(shuffled)).toEqual(buildSandboxMountPlan(profile));
    expect(buildSandboxMountPlan({
      ...profile, readOnlyMounts: ['/deps/node_modules', '/deps/node_modules'],
    }).mounts).toEqual([entry('/deps/node_modules', 'read-only'), entry('/work/goal-1', 'read-write')]);
  });

  it('canonicalizes dot segments in mounts, root and hidden paths', () => {
    const plan = buildSandboxMountPlan({
      ...profile,
      workspaceRoot: '/work//goal-1/./',
      readOnlyMounts: ['/deps/../deps/node_modules'],
      hiddenPaths: ['/home/user/.ssh/../.ssh'],
    });
    expect(plan.workspaceRoot).toBe('/work/goal-1');
    expect(plan.mounts.map((m) => m.source)).toContain('/deps/node_modules');
    expect(plan.hiddenPaths).toEqual(['/home/user/.ssh']);
  });

  it('refuses conflicting access for the same target', () => {
    expect(() => buildSandboxMountPlan({
      ...profile, readOnlyMounts: ['/work/goal-1'],
    })).toThrow(/conflicting access/);
    expect(() => buildSandboxMountPlan({
      ...profile, readOnlyMounts: ['/work/goal-1/src/../src'], readWriteMounts: ['/work/goal-1/src'],
    })).toThrow(/conflicting access/);
  });

  it('keeps disabled network destination-free and copies inputs defensively', () => {
    const input: SandboxProfile = { ...profile, network: { mode: 'disabled' } };
    const plan = buildSandboxMountPlan(input);
    expect(plan.network).toEqual({ mode: 'disabled' });
    expect(plan.envAllowlist).not.toBe(input.envAllowlist);
    expect(plan.limits).not.toBe(input.limits);
  });

  it('rejects invalid profiles through the shared validator', () => {
    expect(() => buildSandboxMountPlan({ ...profile, readWriteMounts: ['/home/user'] })).toThrow();
    expect(() => buildSandboxMountPlan({ ...profile, envAllowlist: ['GITHUB_TOKEN'] })).toThrow();
    expect(() => buildSandboxMountPlan({ ...profile, hiddenPaths: ['/work/goal-1/.env'] })).toThrow();
  });
});
