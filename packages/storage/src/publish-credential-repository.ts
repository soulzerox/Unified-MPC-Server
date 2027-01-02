import {
  appError,
  err,
  isPublishCredentialLeaseId,
  isPublishRemoteName,
  isValidPublishCredentialLease,
  isPublishCredentialSecret,
  isPublishCredentialTimestamp,
  ok,
  type AppError,
  type PublishCredentialLease,
  type PublishCredentialMaterial,
  type PublishCredentialPort,
  type Result,
} from '@unified-mpc/domain';
import type { SqliteDatabase } from './database.js';
import { secretStoreFailureReason, type SecretStore } from './secret-store.js';

/** SecretStore key prefix; the lease id is charset-safe on its own. */
const SECRET_KEY_PREFIX = 'publish-';

interface CredentialRow {
  lease_id: string;
  workspace_id: string;
  remote: string;
  hosts: string;
  username: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

const SELECT_CREDENTIAL = `
  SELECT lease_id, workspace_id, remote, hosts, username, created_at, expires_at, revoked_at
  FROM publish_credential_leases WHERE lease_id = ?
`;

const SELECT_LIVE_LEASE = `
  SELECT lease_id, workspace_id, remote, hosts, username, created_at, expires_at, revoked_at
  FROM publish_credential_leases
  WHERE workspace_id = ? AND remote = ? AND revoked_at IS NULL AND expires_at > ?
  ORDER BY created_at DESC, lease_id DESC
  LIMIT 1
`;

const SELECT_LIVE_CREDENTIAL = `
  SELECT lease_id, workspace_id, remote, hosts, username, created_at, expires_at, revoked_at
  FROM publish_credential_leases
  WHERE lease_id = ? AND revoked_at IS NULL AND expires_at > ?
`;

export interface PublishCredentialRepositoryOptions {
  readonly database: SqliteDatabase;
  readonly secretStore: SecretStore;
}

/** Metadata-only read used by the status command; never carries the secret. */
export interface PublishCredentialInspection {
  readonly lease: PublishCredentialLease;
  readonly revokedAt: number | null;
}

/**
 * Host-owned credential leases backed by the publish ledger and the existing
 * `SecretStore` (#297). The ledger row and the secret are two stores, so grant
 * writes the row first and deletes it again if the secret write fails: that way
 * no failure can leave a secret without a row that can revoke or sweep it, and a
 * row without a secret is inert (`open` answers null and the sweep prunes it at
 * expiry). Every answer fails closed, and no method returns a secret for an
 * unknown, revoked or expired lease.
 */
export class SqlitePublishCredentialRepository implements PublishCredentialPort {
  public constructor(private readonly options: PublishCredentialRepositoryOptions) {}

  public async grant(lease: PublishCredentialLease, secret: string, traceId?: string): Promise<Result<void>> {
    if (!isValidPublishCredentialLease(lease)) {
      return err(invalidLease('The publish credential lease is invalid'));
    }
    if (!isPublishCredentialSecret(secret)) {
      return err(invalidLease('The publish credential secret is invalid'));
    }
    const conn = this.options.database.connection;
    try {
      const existing = conn.prepare('SELECT lease_id FROM publish_credential_leases WHERE lease_id = ?')
        .get(lease.leaseId);
      if (existing !== undefined) return err(leaseConflict());
    } catch {
      return err(ledgerUnavailable());
    }

    try {
      conn.prepare(`
        INSERT INTO publish_credential_leases (
          lease_id, workspace_id, remote, hosts, username, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        lease.leaseId,
        lease.workspaceId,
        lease.remote,
        JSON.stringify(lease.hosts),
        lease.username,
        lease.createdAt,
        lease.expiresAt,
      );
    } catch {
      return err(ledgerUnavailable());
    }

    try {
      await this.options.secretStore.set(secretKey(lease.leaseId), secret, traceId);
      return ok(undefined);
    } catch (error: unknown) {
      this.deleteRow(lease.leaseId);
      return err(secretServiceFailure(error));
    }
  }

  /** Returns material only for a live lease; expired rows and revoked rows answer null. */
  public async open(leaseId: string, now: number, traceId?: string): Promise<Result<PublishCredentialMaterial | null>> {
    if (!isPublishCredentialLeaseId(leaseId) || !isPublishCredentialTimestamp(now)) {
      return err(invalidLease('The publish credential lease id is invalid'));
    }
    let row: CredentialRow | undefined;
    try {
      row = this.options.database.connection.prepare(SELECT_LIVE_CREDENTIAL).get(leaseId, now) as CredentialRow | undefined;
    } catch {
      return err(ledgerUnavailable());
    }
    if (row === undefined) return ok(null);

    let secret: string | null;
    try {
      secret = await this.options.secretStore.get(secretKey(leaseId), traceId);
    } catch (error: unknown) {
      return err(secretServiceFailure(error));
    }
    if (secret === null || secret.length === 0) return ok(null);

    const lease = rowToLease(row);
    if (!isValidPublishCredentialLease(lease) || lease.expiresAt <= now) return ok(null);
    return ok({ lease, secret });
  }

  /**
   * The newest live lease for one workspace and remote. Metadata only: the
   * secret still has to pass through `open`, which re-checks the expiry, so a
   * diagnostic can ask "is there a lease?" without receiving a credential.
   */
  public async findLive(workspaceId: string, remote: string, now: number): Promise<Result<PublishCredentialLease | null>> {
    if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 128
      || !isPublishRemoteName(remote) || !isPublishCredentialTimestamp(now)) {
      return err(invalidLease('The publish credential lease lookup is invalid'));
    }
    let row: CredentialRow | undefined;
    try {
      row = this.options.database.connection.prepare(SELECT_LIVE_LEASE).get(workspaceId, remote, now) as
        CredentialRow | undefined;
    } catch {
      return err(ledgerUnavailable());
    }
    if (row === undefined) return ok(null);
    const lease = rowToLease(row);
    return ok(isValidPublishCredentialLease(lease) && lease.expiresAt > now ? lease : null);
  }

  /** Deletes the secret first, then tombstones the row. Safe to call twice. */
  public async revoke(leaseId: string, now: number, traceId?: string): Promise<Result<void>> {
    if (!isPublishCredentialLeaseId(leaseId) || !isPublishCredentialTimestamp(now)) {
      return err(invalidLease('The publish credential lease id is invalid'));
    }
    try {
      await this.options.secretStore.delete(secretKey(leaseId), traceId);
    } catch (error: unknown) {
      return err(secretServiceFailure(error));
    }
    try {
      this.options.database.connection.prepare(`
        UPDATE publish_credential_leases SET revoked_at = COALESCE(revoked_at, ?) WHERE lease_id = ?
      `).run(now, leaseId);
    } catch {
      return err(ledgerUnavailable());
    }
    return ok(undefined);
  }

  /**
   * Deletes the secret and prunes the row for every lease whose expiry has
   * passed. A row whose secret cannot be deleted is kept so the next sweep can
   * retry instead of leaving an unreachable secret behind.
   */
  public async sweepExpired(now: number, traceId?: string): Promise<number> {
    if (!isPublishCredentialTimestamp(now)) return 0;
    let rows: Array<Pick<CredentialRow, 'lease_id'>>;
    try {
      rows = this.options.database.connection.prepare(
        'SELECT lease_id FROM publish_credential_leases WHERE expires_at <= ?',
      ).all(now) as Array<Pick<CredentialRow, 'lease_id'>>;
    } catch {
      return 0;
    }
    let swept = 0;
    for (const row of rows) {
      try {
        await this.options.secretStore.delete(secretKey(row.lease_id), traceId);
      } catch {
        continue;
      }
      try {
        this.options.database.connection.prepare(
          'DELETE FROM publish_credential_leases WHERE lease_id = ? AND expires_at <= ?',
        ).run(row.lease_id, now);
        swept += 1;
      } catch {
        continue;
      }
    }
    return swept;
  }

  /** Metadata-only lifecycle read for `status`; never opens or returns the secret. */
  public async inspect(leaseId: string): Promise<Result<PublishCredentialInspection | null>> {
    if (!isPublishCredentialLeaseId(leaseId)) {
      return err(invalidLease('The publish credential lease id is invalid'));
    }
    let row: CredentialRow | undefined;
    try {
      row = this.options.database.connection.prepare(SELECT_CREDENTIAL).get(leaseId) as CredentialRow | undefined;
    } catch {
      return err(ledgerUnavailable());
    }
    if (row === undefined) return ok(null);
    const lease = rowToLease(row);
    return ok(isValidPublishCredentialLease(lease) ? { lease, revokedAt: row.revoked_at } : null);
  }

  private deleteRow(leaseId: string): void {
    try {
      this.options.database.connection.prepare('DELETE FROM publish_credential_leases WHERE lease_id = ?')
        .run(leaseId);
    } catch {
      // The secret write already failed, so the row is inert: `open` answers
      // null without a secret and the expiry sweep prunes it. Never mask the
      // original failure with a second error.
    }
  }
}

function secretKey(leaseId: string): string {
  return `${SECRET_KEY_PREFIX}${leaseId}`;
}

function rowToLease(row: CredentialRow): PublishCredentialLease {
  return {
    leaseId: row.lease_id,
    workspaceId: row.workspace_id,
    remote: row.remote,
    hosts: parseHosts(row.hosts),
    username: row.username,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function parseHosts(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((host): host is string => typeof host === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

function invalidLease(message: string): AppError {
  return appError('INVALID_INPUT', message, false, { reason: 'publish-credential-invalid' });
}

function leaseConflict(): AppError {
  return appError('CONFLICT', 'A publish credential lease with this id already exists', false, {
    reason: 'publish-credential-conflict',
  });
}

/**
 * A locked keyring is not a missing one: the daemon answered and refused, so
 * the operator fix is `unlock`, not `install` (#297 §3).
 */
function secretServiceFailure(error: unknown): AppError {
  return secretStoreFailureReason(error) === 'secret-store-locked'
    ? secretServiceLocked()
    : secretServiceUnavailable();
}

function secretServiceLocked(): AppError {
  return appError(
    'SECRET_ACCESS_DENIED',
    'Linux Secret Service collection is locked; unlock the keyring and retry',
    true,
    { reason: 'publish-credential-locked' },
  );
}

function secretServiceUnavailable(): AppError {
  return appError('SECRET_ACCESS_DENIED', 'Linux Secret Service is unavailable', true, {
    reason: 'publish-credential-unavailable',
  });
}

function ledgerUnavailable(): AppError {
  return appError('INTERNAL_ERROR', 'The publish credential ledger is unavailable', true, {
    reason: 'publish-credential-store-unavailable',
  });
}
