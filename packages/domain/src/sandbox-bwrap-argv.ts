import type { SandboxMountPlan } from './sandbox-mount-plan.js';
import { isPathWithinRoot } from './sandbox-profile.js';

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
 * - plan invariants are re-established at this runtime boundary, not
 *   trusted from the caller: canonical absolute paths only (no control
 *   characters, no empty/`.`/`..` segments), identity binds
 *   (`source === target`), read-write mounts inside `workspaceRoot`,
 *   `cwd === workspaceRoot`, no duplicate targets, and no hidden path
 *   writable through a read-write mount. A hand-built plan that widens
 *   access refuses instead of rendering. Mounts render sorted
 *   parent-before-child by target (the builder's order, re-established
 *   here) so a read-only child bind is never shadowed by a later
 *   read-write parent bind. These checks are lexical: symlink
 *   resolution is a launcher/host concern — the launcher must
 *   realpath-resolve sources and recheck containment before exec.
 *
 * ponytail: scoped-network proxying, seccomp and the actual launch are
 * later phases behind the #133 worker; add them to the launcher, never
 * widen this rendering to claim them.
 */

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Mirrors sandbox-profile's secret-shaped env ban; export one shared
// pattern when a third consumer needs it.
const SECRET_ENV_PATTERN = /secret|token|password|passwd|api[-_]?key|credential|private[-_]?key|auth/i;

export function renderSandboxBwrapArgv(plan: SandboxMountPlan): string[] {
  if (!Array.isArray(plan.mounts)) throw new TypeError('sandbox plan mounts must be an array');
  if (!Array.isArray(plan.hiddenPaths)) throw new TypeError('sandbox plan hiddenPaths must be an array');
  if (!Array.isArray(plan.envAllowlist)) throw new TypeError('sandbox plan envAllowlist must be an array');
  if (!Array.isArray(plan.secretHandleIds)) throw new TypeError('sandbox plan secretHandleIds must be an array');
  requireCanonicalAbsolute('workspaceRoot', plan.workspaceRoot);
  requireCanonicalAbsolute('cwd', plan.cwd);
  if (plan.cwd !== plan.workspaceRoot) throw new TypeError('cwd must equal workspaceRoot');
  const targets = new Set<string>();
  for (const mount of plan.mounts) {
    if (mount.access !== 'read-only' && mount.access !== 'read-write') {
      throw new TypeError(`unknown mount access: ${String(mount.access)}`);
    }
    requireCanonicalAbsolute('mount source', mount.source);
    requireCanonicalAbsolute('mount target', mount.target);
    if (mount.source !== mount.target) throw new TypeError(`mount target must mirror source: ${mount.target}`);
    if (targets.has(mount.target)) throw new TypeError(`duplicate mount target: ${mount.target}`);
    targets.add(mount.target);
    if (mount.access === 'read-write' && !isPathWithinRoot(plan.workspaceRoot, mount.target)) {
      throw new TypeError(`read-write mount escapes the workspace root: ${mount.target}`);
    }
  }
  for (const hidden of plan.hiddenPaths) {
    requireCanonicalAbsolute('hidden path', hidden);
    for (const mount of plan.mounts) {
      if (mount.access === 'read-write' && isPathWithinRoot(mount.target, hidden)) {
        throw new TypeError(`hidden path is writable through mount ${mount.target}: ${hidden}`);
      }
    }
  }
  const envSeen = new Set<string>();
  for (const name of plan.envAllowlist) {
    if (!ENV_NAME_PATTERN.test(name)) throw new TypeError(`invalid env allowlist entry: ${name}`);
    if (SECRET_ENV_PATTERN.test(name)) throw new TypeError(`secret-shaped env entries must use secret handles, not env: ${name}`);
    if (envSeen.has(name)) throw new TypeError(`duplicate env allowlist entry: ${name}`);
    envSeen.add(name);
  }
  const handleSeen = new Set<string>();
  for (const handleId of plan.secretHandleIds) {
    if (typeof handleId !== 'string' || handleId.trim().length === 0) {
      throw new TypeError('secretHandleIds entries must be non-empty');
    }
    if (handleSeen.has(handleId)) throw new TypeError(`duplicate secret handle id: ${handleId}`);
    handleSeen.add(handleId);
  }
  if (typeof plan.limits !== 'object' || plan.limits === null) {
    throw new TypeError('sandbox plan limits must be an object');
  }
  for (const [name, value] of Object.entries(plan.limits)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new RangeError(`${name} limit must be a positive safe integer`);
    }
  }
  const networkMode: string = plan.network.mode;
  if (networkMode === 'scoped') {
    throw new TypeError('scoped network cannot be expressed in bwrap argv; refusing to widen the plan');
  }
  if (networkMode !== 'disabled') {
    throw new TypeError(`unknown network mode: ${networkMode}`);
  }

  const argv = ['bwrap', '--die-with-parent', '--unshare-all', '--clearenv'];
  // Parent-before-child by target (mirrors the builder's sort in
  // sandbox-mount-plan.ts) so overlapping mounts keep declared access.
  const sortedMounts = [...plan.mounts].sort((a, b) => {
    if (a.target !== b.target) return a.target < b.target ? -1 : 1;
    return a.access < b.access ? -1 : a.access > b.access ? 1 : 0;
  });
  for (const mount of sortedMounts) {
    argv.push(mount.access === 'read-only' ? '--ro-bind' : '--bind', mount.source, mount.target);
  }
  for (const hidden of plan.hiddenPaths) argv.push('--tmpfs', hidden);
  argv.push('--proc', '/proc', '--dev', '/dev', '--chdir', plan.cwd, '--');
  return argv;
}

function requireCanonicalAbsolute(name: string, value: string): void {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new TypeError(`${name} must be a non-empty absolute path`);
  }
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f) {
      throw new TypeError(`${name} must not contain control characters`);
    }
  }
  if (value === '/') return;
  for (const segment of value.split('/').slice(1)) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new TypeError(`${name} must be a canonical absolute path: ${value}`);
    }
  }
}
