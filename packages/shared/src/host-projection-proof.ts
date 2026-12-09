/**
 * Host projection proof (#174).
 *
 * `diagnoseContinuation` can only report `ready` when someone can honestly say the host is
 * presenting the Unified tool surface. The gateway cannot observe that: the `/mcp` endpoint is
 * served by the MCP process, so the only process that can witness a host request is the one that
 * answered it. This module is the shared record and the freshness rule that both sides agree on.
 *
 * What a proof is: the MCP HTTP server wrote down that it served a successful request over the
 * public `/mcp` endpoint, with the runtime generation it was serving under and when. What it is
 * not: proof that ChatGPT specifically, and not any other client holding the connector URL, made
 * that request. That is the honest ceiling of the evidence available to us.
 */

export const HOST_PROJECTION_PROOF_SETTINGS_KEY = 'hostProjectionProof';

/**
 * Generation of the MCP process that booted last, written once at startup by that process. A proof
 * naming any other generation was written by a process that is no longer the one serving.
 */
export const MCP_RUNTIME_GENERATION_SETTINGS_KEY = 'mcpRuntimeGeneration';

/** A served host request counts as current evidence for this long. */
export const HOST_PROJECTION_PROOF_TTL_MS = 10 * 60_000;

export interface HostProjectionProof {
  /** Runtime generation of the MCP process that served the host request. */
  readonly generation: string;
  /** ISO timestamp of the served request. */
  readonly seenAt: string;
}

export function serializeHostProjectionProof(proof: HostProjectionProof): string {
  return JSON.stringify({ generation: proof.generation, seenAt: proof.seenAt });
}

export function parseHostProjectionProof(raw: string | null): HostProjectionProof | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { generation, seenAt } = parsed as Record<string, unknown>;
  if (typeof generation !== 'string' || generation.length === 0) return null;
  if (typeof seenAt !== 'string' || Number.isNaN(Date.parse(seenAt))) return null;
  return { generation, seenAt };
}

export interface HostProjectionProofEvaluation {
  /** `confirmed` only when the proof names the generation that is serving now and is still fresh. */
  readonly hostProjection: 'confirmed' | 'unconfirmed';
  /** Why the proof was not accepted; absent when it was. */
  readonly reason?: 'missing' | 'foreign_generation' | 'stale';
  readonly ageMs?: number;
}

export interface HostProjectionProofEvidence {
  readonly proof: HostProjectionProof | null;
  /** Generation of the MCP process serving right now, when the caller can read it. */
  readonly generation: string | undefined;
  readonly now: number;
  readonly ttlMs?: number;
}

export function evaluateHostProjectionProof(evidence: HostProjectionProofEvidence): HostProjectionProofEvaluation {
  const ttlMs = evidence.ttlMs ?? HOST_PROJECTION_PROOF_TTL_MS;
  const proof = evidence.proof;
  if (proof === null) return { hostProjection: 'unconfirmed', reason: 'missing' };
  // A proof written by a superseded MCP process says nothing about the one serving now.
  if (evidence.generation === undefined || proof.generation !== evidence.generation) {
    return { hostProjection: 'unconfirmed', reason: 'foreign_generation' };
  }
  const seenAt = Date.parse(proof.seenAt);
  const ageMs = evidence.now - seenAt;
  // A clock that went backwards is not evidence of freshness.
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > ttlMs) {
    return Number.isFinite(ageMs)
      ? { hostProjection: 'unconfirmed', reason: 'stale', ageMs }
      : { hostProjection: 'unconfirmed', reason: 'stale' };
  }
  return { hostProjection: 'confirmed', ageMs };
}
