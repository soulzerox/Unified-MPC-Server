import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * Peer identity of an accepted Unix socket, as reported by the kernel
 * (`SO_PEERCRED`). `pid` is the connecting process (or 0 for a socket that was
 * passed between processes).
 */
export interface ApprovalBrokerPeerCredentials {
  readonly uid: number;
  readonly gid: number;
  readonly pid: number;
}

/** Reads the peer of an accepted socket fd, or `null` when the kernel cannot say. */
export type ApprovalBrokerPeerCredentialReader = (fd: number) => ApprovalBrokerPeerCredentials | null;

let cached: ApprovalBrokerPeerCredentialReader | null | undefined;

function isPeerCredentials(value: unknown): value is ApprovalBrokerPeerCredentials {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.uid === 'number' && Number.isInteger(record.uid) && record.uid >= 0
    && typeof record.gid === 'number' && Number.isInteger(record.gid) && record.gid >= 0
    && typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid >= 0;
}

/**
 * Load the `peercred.node` N-API shim built from `apps/cli/native/peercred.c`.
 * Returns `null` off Linux or when the addon was not built; callers fail closed
 * instead of treating a missing peer identity as trusted.
 */
export function loadPeerCredentialReader(): ApprovalBrokerPeerCredentialReader | null {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.platform !== 'linux') return cached;
  try {
    const require = createRequire(import.meta.url);
    const loaded = require('../../native/peercred.node') as { peerCredentials?: unknown };
    if (typeof loaded.peerCredentials !== 'function') return cached;
    const fn = loaded.peerCredentials as (fd: number) => unknown;
    cached = (fd: number): ApprovalBrokerPeerCredentials | null => {
      try {
        const creds = fn(fd);
        return isPeerCredentials(creds) ? creds : null;
      } catch {
        return null;
      }
    };
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * Whether `uid` is a member of group `gid` according to the account database.
 * The kernel already enforced group membership on connect (socket mode 0660);
 * this is the attribution check that refuses a uid the group file does not
 * list. A uid granted the group only for one session (for example `sg`) is
 * refused: the broker cannot see the caller's live supplementary set.
 */
export async function isUidInGroup(uid: number, gid: number): Promise<boolean> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'TRACEPARENT') delete env[key];
  }
  return new Promise<boolean>((resolve) => {
    execFile('id', ['-G', String(uid)], { timeout: 2_000, env }, (error, stdout) => {
      if (error !== null && error !== undefined) {
        resolve(false);
        return;
      }
      const groups = String(stdout).trim().split(/\s+/u).map((entry) => Number(entry));
      resolve(groups.includes(gid));
    });
  });
}

/**
 * For tests: forget the cached addon result so a freshly built `peercred.node`
 * is picked up.
 */
export function resetPeerCredentialReaderCacheForTests(): void {
  cached = undefined;
}
