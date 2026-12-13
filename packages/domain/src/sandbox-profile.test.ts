import { describe, expect, it } from 'vitest';
import {
  isPathWithinRoot,
  validateSandboxProfile,
  type SandboxProfile,
} from './sandbox-profile.js';

const profile: SandboxProfile = {
  workspaceRoot: '/work/goal-1',
  readOnlyMounts: ['/deps/node_modules', '/work/goal-1/package.json'],
  readWriteMounts: ['/work/goal-1'],
  hiddenPaths: ['/home/user/.ssh'],
  network: { mode: 'disabled' },
  envAllowlist: ['PATH', 'NODE_ENV'],
  secretHandleIds: ['secret-handle:1'],
  limits: { maxProcesses: 8, timeoutMs: 60000 },
};

describe('SandboxProfile (#135 phase 1)', () => {
  it('validates a bounded profile', () => {
    expect(validateSandboxProfile(profile)).toBe(profile);
  });

  it('contains read-write mounts inside the workspace root', () => {
    expect(() => validateSandboxProfile({ ...profile, readWriteMounts: ['/home/user'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, readWriteMounts: ['/work/goal-1-other'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, readWriteMounts: ['/work/goal-1/../secret'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, readWriteMounts: ['relative/path'] })).toThrow();
    expect(validateSandboxProfile({ ...profile, readWriteMounts: ['/work/goal-1/src'] })).toBeTruthy();
  });

  it('refuses writable access to hidden paths', () => {
    expect(() => validateSandboxProfile({ ...profile, hiddenPaths: ['/work/goal-1/.env'] })).toThrow();
    expect(validateSandboxProfile({ ...profile, hiddenPaths: ['/work/goal-1/.env'], readWriteMounts: ['/work/goal-1/src'] })).toBeTruthy();
  });

  it('keeps secrets out of the environment allowlist (handles only)', () => {
    expect(() => validateSandboxProfile({ ...profile, envAllowlist: ['PATH', 'GITHUB_TOKEN'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, envAllowlist: ['MY_SECRET_KEY'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, envAllowlist: ['1BAD'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, envAllowlist: ['PATH', 'PATH'] })).toThrow();
  });

  it('makes network disabled-or-scoped explicit', () => {
    expect(validateSandboxProfile({
      ...profile, network: { mode: 'scoped', destinations: ['registry.npmjs.org'] },
    })).toBeTruthy();
    expect(() => validateSandboxProfile({
      ...profile, network: { mode: 'scoped', destinations: [] },
    })).toThrow();
    expect(() => validateSandboxProfile({
      ...profile, network: { mode: 'scoped', destinations: [' '] },
    })).toThrow();
    const disabledWithDestinations = {
      ...profile, network: { mode: 'disabled', destinations: ['x.example'] },
    } as unknown as SandboxProfile;
    expect(() => validateSandboxProfile(disabledWithDestinations)).toThrow();
  });

  it('rejects malformed roots, handles, and limits', () => {
    expect(() => validateSandboxProfile({ ...profile, workspaceRoot: 'relative/root' })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, secretHandleIds: [' '] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, secretHandleIds: ['h1', 'h1'] })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, limits: { maxProcesses: 0 } })).toThrow();
    expect(() => validateSandboxProfile({ ...profile, limits: { timeoutMs: 1.5 } })).toThrow();
    expect(validateSandboxProfile({ ...profile, limits: {} })).toBeTruthy();
  });

  it('resolves dot segments when testing containment', () => {
    expect(isPathWithinRoot('/work/goal-1', '/work/goal-1')).toBe(true);
    expect(isPathWithinRoot('/work/goal-1', '/work/goal-1/src/../lib')).toBe(true);
    expect(isPathWithinRoot('/work/goal-1', '/work/goal-1/../goal-2')).toBe(false);
    expect(isPathWithinRoot('/work/goal-1', '/work/goal-12/src')).toBe(false);
    expect(isPathWithinRoot('/work/goal-1', 'relative')).toBe(false);
  });
});
