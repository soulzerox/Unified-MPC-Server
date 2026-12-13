import { describe, expect, it } from 'vitest';
import { buildSandboxMountPlan, type SandboxMountPlan } from './sandbox-mount-plan.js';
import { renderSandboxBwrapArgv } from './sandbox-bwrap-argv.js';
import type { SandboxProfile } from './sandbox-profile.js';

const profile: SandboxProfile = {
  workspaceRoot: '/work/goal-1',
  readOnlyMounts: ['/deps/node_modules'],
  readWriteMounts: ['/work/goal-1'],
  hiddenPaths: ['/home/user/.ssh'],
  network: { mode: 'disabled' },
  envAllowlist: ['PATH', 'NODE_ENV'],
  secretHandleIds: ['secret-handle:1'],
  limits: { maxProcesses: 8, timeoutMs: 60000 },
};

describe('renderSandboxBwrapArgv (#135 bwrap argv)', () => {
  it('renders the exact argv for a disabled-network plan', () => {
    expect(renderSandboxBwrapArgv(buildSandboxMountPlan(profile))).toEqual([
      'bwrap',
      '--die-with-parent',
      '--unshare-all',
      '--clearenv',
      '--ro-bind', '/deps/node_modules', '/deps/node_modules',
      '--bind', '/work/goal-1', '/work/goal-1',
      '--tmpfs', '/home/user/.ssh',
      '--proc', '/proc',
      '--dev', '/dev',
      '--chdir', '/work/goal-1',
      '--',
    ]);
  });

  it('masks hidden paths after mounts and leaks no env names, secret handles, or limits into argv', () => {
    const argv = renderSandboxBwrapArgv(buildSandboxMountPlan(profile));
    expect(argv.indexOf('--tmpfs')).toBeGreaterThan(argv.indexOf('--bind'));
    expect(argv).not.toContain('PATH');
    expect(argv).not.toContain('NODE_ENV');
    expect(argv).not.toContain('secret-handle:1');
    expect(argv.join(' ')).not.toContain('60000');
  });

  it('renders overlapping mounts parent-before-child so read-only children are never shadowed', () => {
    const plan = buildSandboxMountPlan(profile);
    // Hand-built reverse order: read-only child listed before its read-write
    // parent must still render after the parent bind (declared access kept).
    const reversed: SandboxMountPlan = {
      ...plan,
      mounts: [
        { source: '/work/goal-1/node_modules', target: '/work/goal-1/node_modules', access: 'read-only' },
        { source: '/work/goal-1', target: '/work/goal-1', access: 'read-write' },
      ],
    };
    const argv = renderSandboxBwrapArgv(reversed);
    expect(argv.indexOf('--bind')).toBeLessThan(argv.indexOf('--ro-bind'));
    expect(argv.indexOf('--ro-bind')).toBeGreaterThan(argv.indexOf('--bind'));
  });

  it('refuses scoped network instead of faking destination filtering', () => {
    const plan = buildSandboxMountPlan({
      ...profile,
      network: { mode: 'scoped', destinations: ['registry.npmjs.org'] },
    });
    expect(() => renderSandboxBwrapArgv(plan)).toThrow(/scoped network/);
  });

  it('refuses malformed plans at the runtime boundary', () => {
    const plan = buildSandboxMountPlan(profile);
    const asPlan = (patch: Partial<SandboxMountPlan>): SandboxMountPlan => ({ ...plan, ...patch });
    expect(() => renderSandboxBwrapArgv(asPlan({ mounts: '/work' as never }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ hiddenPaths: '/home/user/.ssh' as never }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ envAllowlist: 'PATH' as never }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [{ source: '/deps', target: '/deps', access: 'rw' as never }],
    }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [{ source: 'relative', target: '/deps', access: 'read-only' }],
    }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ hiddenPaths: ['relative'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ cwd: 'relative' }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ envAllowlist: ['1BAD'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ network: { mode: 'ambient' } as never }))).toThrow();
    // Plan-invariant widening: hand-built plans must refuse, not render.
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [{ source: '/etc', target: '/work/goal-1', access: 'read-write' }],
    }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [{ source: '/etc', target: '/etc', access: 'read-write' }],
    }))).toThrow(/escapes/);
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [{ source: '/work/goal-1/../../etc/passwd', target: '/work/goal-1/../../etc/passwd', access: 'read-only' }],
    }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({
      mounts: [
        { source: '/deps', target: '/deps', access: 'read-only' },
        { source: '/deps', target: '/deps', access: 'read-write' },
      ],
    }))).toThrow(/duplicate/);
    expect(() => renderSandboxBwrapArgv(asPlan({ cwd: '/work/other' }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ workspaceRoot: 'relative' }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ envAllowlist: ['GITHUB_TOKEN'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ envAllowlist: ['PATH', 'PATH'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ secretHandleIds: 'secret-handle:1' as never }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ secretHandleIds: [' '] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ secretHandleIds: ['dup', 'dup'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ limits: { timeoutMs: 0 } }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ hiddenPaths: ['/work/goal-1/.env'] }))).toThrow();
    expect(() => renderSandboxBwrapArgv(asPlan({ cwd: '/work/goal-1\u0000' }))).toThrow();
  });
});
