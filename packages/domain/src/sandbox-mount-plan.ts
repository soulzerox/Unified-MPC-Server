import {
  validateSandboxProfile,
  type SandboxLimits,
  type SandboxNetworkPolicy,
  type SandboxProfile,
} from './sandbox-profile.js';

/**
 * Sandbox mount plan (#135 phase 2): a validated `SandboxProfile` compiled
 * to one deterministic, ordered launcher plan — mounts first (read-only
 * deps, then workspace read-write), hidden paths masked, network
 * disabled-or-scoped, env allowlist and secret handle ids copied sorted,
 * limits carried verbatim for the #13 governor. Pure data: no process
 * launch, no mount syscall, no exec. Actual Bubblewrap/WASI materialization
 * consumes this plan behind the #133 worker activation.
 *
 * ponytail: bwrap argv rendering and WASI preopen wiring are the launcher
 * phase — add them behind this plan contract, never fake a launch here.
 *
 * Paths are POSIX-style absolute paths, canonicalized (`.`/`..`/duplicate
 * slashes folded) so equal inputs always yield equal plans regardless of
 * declaration order.
 */

export type SandboxMountAccess = 'read-only' | 'read-write';

export interface SandboxMountPlanEntry {
  readonly source: string;
  /** Plan targets mirror sources (identity bind); the launcher phase may remap. */
  readonly target: string;
  readonly access: SandboxMountAccess;
}

export interface SandboxMountPlan {
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly mounts: readonly SandboxMountPlanEntry[];
  readonly hiddenPaths: readonly string[];
  readonly network: SandboxNetworkPolicy;
  readonly envAllowlist: readonly string[];
  /** #141 secret handle ids only — never raw values. */
  readonly secretHandleIds: readonly string[];
  readonly limits: SandboxLimits;
}

export function buildSandboxMountPlan(profile: SandboxProfile): SandboxMountPlan {
  const valid = validateSandboxProfile(profile);
  const byTarget = new Map<string, SandboxMountPlanEntry>();
  const addMount = (rawSource: string, access: SandboxMountAccess): void => {
    const source = resolveAbsolute(rawSource);
    if (source === undefined) throw new TypeError(`mount path must be absolute: ${rawSource}`);
    const existing = byTarget.get(source);
    if (existing !== undefined) {
      if (existing.access !== access) {
        throw new TypeError(`conflicting access for mount target: ${source}`);
      }
      return;
    }
    byTarget.set(source, { source, target: source, access });
  };
  for (const mount of valid.readOnlyMounts) addMount(mount, 'read-only');
  for (const mount of valid.readWriteMounts) addMount(mount, 'read-write');

  const workspaceRoot = resolveAbsolute(valid.workspaceRoot);
  if (workspaceRoot === undefined) throw new TypeError(`workspaceRoot must be absolute: ${valid.workspaceRoot}`);

  return {
    workspaceRoot,
    cwd: workspaceRoot,
    mounts: [...byTarget.values()].sort(compareMounts),
    hiddenPaths: [...new Set(valid.hiddenPaths.map(resolveAbsoluteOrThrow))].sort(),
    network: planNetwork(valid.network),
    envAllowlist: [...valid.envAllowlist].sort(),
    secretHandleIds: [...valid.secretHandleIds].sort(),
    limits: { ...valid.limits },
  };
}

function planNetwork(network: SandboxNetworkPolicy): SandboxNetworkPolicy {
  if (network.mode === 'disabled') return { mode: 'disabled' };
  return { mode: 'scoped', destinations: [...new Set(network.destinations.map((d) => d.trim()))].sort() };
}

function compareMounts(a: SandboxMountPlanEntry, b: SandboxMountPlanEntry): number {
  if (a.target !== b.target) return a.target < b.target ? -1 : 1;
  return a.access < b.access ? -1 : a.access > b.access ? 1 : 0;
}

function resolveAbsoluteOrThrow(path: string): string {
  const resolved = resolveAbsolute(path);
  if (resolved === undefined) throw new TypeError(`hidden path must be absolute: ${path}`);
  return resolved;
}

// ponytail: same folding as sandbox-profile's private resolver; export one
// shared resolver when a third consumer needs it.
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
