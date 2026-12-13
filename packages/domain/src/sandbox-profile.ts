/**
 * Sandbox profile contract (#135, phase 1).
 *
 * A Goal worker runs with explicit capabilities instead of inheriting the
 * host environment: writable mounts only inside its workspace root,
 * explicitly shared read-only mounts/deps, hidden paths that must never be
 * writable, network either disabled or destination-scoped (never ambient),
 * an env allowlist that cannot contain secret-shaped names (secrets arrive
 * as scoped #141 handles, by id only), and positive resource limits the
 * #13 governor enforces. Actual isolation (Wasmtime/WASI components,
 * Bubblewrap processes) launches behind this profile under #133 — sandbox
 * is evidence for #134/#162 eligibility, not a second approval authority.
 *
 * ponytail: bwrap/WASI launch, seccomp policy, cgroup wiring and output
 * capture are later #135 phases — add them behind this profile contract.
 *
 * Paths are POSIX-style absolute paths; Windows drive semantics belong to
 * the launcher phase that materializes mounts on the host.
 */

export type SandboxNetworkPolicy =
  | { readonly mode: 'disabled' }
  | { readonly mode: 'scoped'; readonly destinations: readonly string[] };

export interface SandboxLimits {
  readonly maxProcesses?: number;
  readonly maxCpuSeconds?: number;
  readonly maxRssBytes?: number;
  readonly timeoutMs?: number;
}

export interface SandboxProfile {
  readonly workspaceRoot: string;
  readonly readOnlyMounts: readonly string[];
  readonly readWriteMounts: readonly string[];
  readonly hiddenPaths: readonly string[];
  readonly network: SandboxNetworkPolicy;
  readonly envAllowlist: readonly string[];
  /** #141 secret handle ids only — raw secret values/env inheritance are refused by construction. */
  readonly secretHandleIds: readonly string[];
  readonly limits: SandboxLimits;
}

const SECRET_ENV_PATTERN = /secret|token|password|passwd|api[-_]?key|credential|private[-_]?key|auth/i;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateSandboxProfile(profile: SandboxProfile): SandboxProfile {
  requireAbsolute('workspaceRoot', profile.workspaceRoot);
  for (const mount of profile.readOnlyMounts) requireAbsolute('readOnlyMounts entry', mount);
  for (const mount of profile.readWriteMounts) {
    requireAbsolute('readWriteMounts entry', mount);
    if (!isPathWithinRoot(profile.workspaceRoot, mount)) {
      throw new TypeError(`read-write mount escapes the workspace root: ${mount}`);
    }
  }
  for (const hidden of profile.hiddenPaths) {
    requireAbsolute('hiddenPaths entry', hidden);
    for (const mount of profile.readWriteMounts) {
      if (isPathWithinRoot(mount, hidden)) {
        throw new TypeError(`hidden path is writable through mount ${mount}: ${hidden}`);
      }
    }
  }

  const network = profile.network as { mode: string; destinations?: readonly string[] };
  if (network.mode === 'disabled') {
    if (network.destinations !== undefined && network.destinations.length > 0) {
      throw new TypeError('disabled network must not declare destinations');
    }
  } else if (network.mode === 'scoped') {
    if (network.destinations === undefined || network.destinations.length === 0) {
      throw new TypeError('scoped network requires at least one destination');
    }
    for (const destination of network.destinations) {
      if (destination.trim().length === 0) throw new TypeError('network destination must be non-empty');
    }
  } else {
    throw new TypeError(`unknown network mode: ${network.mode}`);
  }

  const envSeen = new Set<string>();
  for (const name of profile.envAllowlist) {
    if (!ENV_NAME_PATTERN.test(name)) throw new TypeError(`invalid env allowlist entry: ${name}`);
    if (SECRET_ENV_PATTERN.test(name)) {
      throw new TypeError(`secret-shaped env entries must use secret handles, not env: ${name}`);
    }
    if (envSeen.has(name)) throw new TypeError(`duplicate env allowlist entry: ${name}`);
    envSeen.add(name);
  }

  const handleSeen = new Set<string>();
  for (const handleId of profile.secretHandleIds) {
    if (handleId.trim().length === 0) throw new TypeError('secretHandleIds entries must be non-empty');
    if (handleSeen.has(handleId)) throw new TypeError(`duplicate secret handle id: ${handleId}`);
    handleSeen.add(handleId);
  }

  for (const [name, value] of Object.entries(profile.limits)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new RangeError(`${name} limit must be a positive safe integer`);
    }
  }
  return profile;
}

/** True when `path` resolves (`.`/`..` segments folded) to `root` itself or a path beneath it. */
export function isPathWithinRoot(root: string, path: string): boolean {
  const resolvedRoot = resolveAbsolute(root);
  const resolvedPath = resolveAbsolute(path);
  if (resolvedRoot === undefined || resolvedPath === undefined) return false;
  return resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}/`);
}

function resolveAbsolute(path: string): string | undefined {
  if (!path.startsWith('/')) return undefined;
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return `/${segments.join('/')}`;
}

function requireAbsolute(name: string, value: string): void {
  if (value.trim().length === 0 || !value.startsWith('/')) {
    throw new TypeError(`${name} must be a non-empty absolute path`);
  }
}
