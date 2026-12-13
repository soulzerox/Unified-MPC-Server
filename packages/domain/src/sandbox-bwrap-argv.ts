import type { SandboxMountPlan } from './sandbox-mount-plan.js';

/**
 * Bubblewrap argv rendering (#135 phase 3): a validated `SandboxMountPlan`
 * compiled to the exact argv for the trusted system `bwrap` binary — text
 * only, no process launch, no exec. The command to run is appended by the
 * launcher after the trailing `--`.
 *
 * Honest boundaries, never faked:
 * - disabled network renders `--unshare-all`; scoped network refuses,
 *   because per-destination filtering is not expressible in bwrap argv
 *   (it needs the proxy phase) and silently sharing the net would widen
 *   the plan.
 * - env values are never in the plan and never in argv: `--clearenv`
 *   strips the inherited environment, and the launcher injects values
 *   for `envAllowlist` names itself. Secret handles and resource limits
 *   are likewise not argv — handles resolve in the launcher, limits are
 *   enforced by the #13 governor.
 * - hidden paths render as `--tmpfs` masks after the binds, so they stay
 *   masked even under a read-write mount.
 *
 * ponytail: scoped-network proxying, seccomp and the actual launch are
 * later phases behind the #133 worker; add them to the launcher, never
 * widen this rendering to claim them.
 */

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function renderSandboxBwrapArgv(plan: SandboxMountPlan): string[] {
  if (!Array.isArray(plan.mounts)) throw new TypeError('sandbox plan mounts must be an array');
  if (!Array.isArray(plan.hiddenPaths)) throw new TypeError('sandbox plan hiddenPaths must be an array');
  if (!Array.isArray(plan.envAllowlist)) throw new TypeError('sandbox plan envAllowlist must be an array');
  requireAbsolute('cwd', plan.cwd);
  for (const mount of plan.mounts) {
    if (mount.access !== 'read-only' && mount.access !== 'read-write') {
      throw new TypeError(`unknown mount access: ${String(mount.access)}`);
    }
    requireAbsolute('mount source', mount.source);
    requireAbsolute('mount target', mount.target);
  }
  for (const hidden of plan.hiddenPaths) requireAbsolute('hidden path', hidden);
  for (const name of plan.envAllowlist) {
    if (!ENV_NAME_PATTERN.test(name)) throw new TypeError(`invalid env allowlist entry: ${name}`);
  }
  const networkMode: string = plan.network.mode;
  if (networkMode === 'scoped') {
    throw new TypeError('scoped network cannot be expressed in bwrap argv; refusing to widen the plan');
  }
  if (networkMode !== 'disabled') {
    throw new TypeError(`unknown network mode: ${networkMode}`);
  }

  const argv = ['bwrap', '--die-with-parent', '--unshare-all', '--clearenv'];
  for (const mount of plan.mounts) {
    argv.push(mount.access === 'read-only' ? '--ro-bind' : '--bind', mount.source, mount.target);
  }
  for (const hidden of plan.hiddenPaths) argv.push('--tmpfs', hidden);
  argv.push('--proc', '/proc', '--dev', '/dev', '--chdir', plan.cwd, '--');
  return argv;
}

function requireAbsolute(name: string, value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0 || !value.startsWith('/')) {
    throw new TypeError(`${name} must be a non-empty absolute path`);
  }
}
