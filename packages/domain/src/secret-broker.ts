/**
 * Scoped secret broker contract (#141, phase 1).
 *
 * Unified may hold provider/API/Git/signing credentials, but secret values
 * must never become ordinary evidence, memory, context, logs or worker
 * environments. This layer therefore deals only in opaque, scoped handles:
 * a handle names a secret *reference* plus the exact principal/action/
 * resource scope and broker generation it was issued under — it carries no
 * value field (a test pins the key set). Actual value custody/resolution
 * stays behind the injected `exists` provider seam (OS keyring first;
 * optional age/SOPS encrypted-file providers later), and #134 policy must
 * authorize `use_secret` before a handle is issued at the application layer.
 *
 * ponytail: durable keyring/encrypted-file providers, redaction wiring
 * (#137), sandbox injection (#135) and rotation scheduling are later #141
 * phases — add them behind this handle contract; the in-memory generation
 * registry here is metadata only and stores no secret material.
 */

/** Mirrors the #134 principal/action vocabulary; domain stays dependency-free, mapped at the application layer. */
export type SecretPrincipalKind = 'user' | 'client' | 'agent' | 'delegated_agent' | 'service';
export type SecretAction = 'read' | 'use_secret';

export interface SecretScope {
  readonly principalKind: SecretPrincipalKind;
  readonly principalId: string;
  readonly action: SecretAction;
  /** Reference identity of the secret (e.g. `secret:git-token`); never a secret value. */
  readonly resourceRefId: string;
}

export interface SecretHandle {
  readonly handleId: string;
  readonly secretRefId: string;
  readonly scope: SecretScope;
  /** Broker generation at issue time; revocation/rotation increments it, invalidating older handles. */
  readonly brokerGeneration: number;
  readonly expiresAtEpochMs?: number;
}

export interface IssueHandleRequest {
  readonly nowEpochMs: number;
  readonly ttlMs?: number;
}

export interface ScopedSecretBroker {
  issueHandle(scope: SecretScope, request: IssueHandleRequest): SecretHandle;
  /** Invalidates all outstanding handles for the ref (generation bump). */
  revoke(secretRefId: string): void;
  /** Rotation is a generation bump like revocation: old leases die, new issues carry the new generation. */
  rotate(secretRefId: string): void;
  generationOf(secretRefId: string): number;
  /** Exact-scope, unexpired, current-generation check. Malformed handles are simply unusable. */
  isUsable(handle: SecretHandle, requiredScope: SecretScope, nowEpochMs: number): boolean;
}

/**
 * Creates a broker whose only view of secret custody is `secretExists` —
 * whether the backing provider (keyring/encrypted file) holds the ref.
 * The broker itself retains refs + generations only, never values.
 */
export function createScopedSecretBroker(secretExists: (refId: string) => boolean): ScopedSecretBroker {
  const generationByRefId = new Map<string, number>();
  let issuedCount = 0;

  const generationOf = (refId: string): number => generationByRefId.get(refId) ?? 0;
  const bump = (refId: string): void => {
    requireId('secretRefId', refId);
    generationByRefId.set(refId, generationOf(refId) + 1);
  };

  return {
    issueHandle(scope: SecretScope, request: IssueHandleRequest): SecretHandle {
      validateScope(scope);
      if (!Number.isFinite(request.nowEpochMs)) throw new TypeError('nowEpochMs must be finite');
      if (request.ttlMs !== undefined && (!Number.isInteger(request.ttlMs) || request.ttlMs <= 0)) {
        throw new RangeError('ttlMs must be a positive integer');
      }
      if (!secretExists(scope.resourceRefId)) {
        throw new TypeError(`unknown secret ref: ${scope.resourceRefId}`);
      }
      issuedCount += 1;
      return {
        handleId: `secret-handle:${issuedCount}`,
        secretRefId: scope.resourceRefId,
        scope: { ...scope },
        brokerGeneration: generationOf(scope.resourceRefId),
        ...(request.ttlMs !== undefined ? { expiresAtEpochMs: request.nowEpochMs + request.ttlMs } : {}),
      };
    },
    revoke: bump,
    rotate: bump,
    generationOf,
    isUsable(handle: SecretHandle, requiredScope: SecretScope, nowEpochMs: number): boolean {
      if (!Number.isFinite(nowEpochMs)) return false;
      if (handle.secretRefId !== requiredScope.resourceRefId) return false;
      if (handle.scope.principalKind !== requiredScope.principalKind
        || handle.scope.principalId !== requiredScope.principalId
        || handle.scope.action !== requiredScope.action
        || handle.scope.resourceRefId !== requiredScope.resourceRefId) return false;
      if (handle.expiresAtEpochMs !== undefined && nowEpochMs >= handle.expiresAtEpochMs) return false;
      return handle.brokerGeneration === generationOf(handle.secretRefId);
    },
  };
}

function validateScope(scope: SecretScope): void {
  requireId('principalId', scope.principalId);
  requireId('resourceRefId', scope.resourceRefId);
}

function requireId(name: string, value: string): void {
  if (value.trim().length === 0) throw new TypeError(`${name} must be non-empty`);
}
