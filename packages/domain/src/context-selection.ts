import {
  ContextBrokerValidationError,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  sameEvidenceRef,
  validateContextCapsule,
  validateEvidenceRef,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';

/**
 * Deterministic context candidate selection (#132, phase 1): the
 * budget/select/dedupe/omission-receipt core on top of the shared #131/#143
 * evidence refs. Candidates are refs with a token cost and a producer-fused
 * relevance score — the selector never copies source content and never
 * ranks by anything model-generated at selection time.
 *
 * ponytail: score fusion weights, learned/adaptive ranking and the native
 * worker boundary are later #132 phases — add them behind this receipt
 * contract once benchmarked, per the issue's experimental-only list.
 */

export interface ContextCandidate {
  readonly ref: EvidenceRef;
  readonly tokenCost: number;
  /** Producer-fused relevance (structural/semantic/goal); higher is better. */
  readonly score: number;
  /** Criticality pin: always selected, even if that exceeds the budget. */
  readonly pinned?: boolean;
}

export type OmissionReason = 'duplicate' | 'over-budget' | 'restricted';

export interface OmittedCandidate {
  readonly refId: string;
  readonly reason: OmissionReason;
}

export interface ContextSelectionReceipt {
  readonly selected: readonly ContextCandidate[];
  readonly omitted: readonly OmittedCandidate[];
  readonly totalTokens: number;
  readonly budget: number;
  readonly overBudget: boolean;
}

export interface ModelContextBudgetProfile {
  /** Model capability context window in tokens. */
  readonly modelContextWindowTokens: number;
  /** Tokens unavailable to context (output, tool schemas, protocol overhead). */
  readonly reservedTokens: number;
  /** Fraction of the remaining window one capsule may use; defaults to 1. */
  readonly maxShare?: number;
}

/**
 * Derives one agent's independent context token budget from its model
 * capability profile. Callers pass each model's window and reserved overhead;
 * no model window is hard-coded globally, and nested capsules still narrow this
 * budget through `deriveChildCapsule`.
 */
export function modelAwareTokenBudget(profile: ModelContextBudgetProfile): number {
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new ContextBrokerValidationError('budget profile must be an object');
  }
  if (!Number.isSafeInteger(profile.modelContextWindowTokens) || profile.modelContextWindowTokens <= 0) {
    throw new ContextBrokerValidationError('modelContextWindowTokens must be a positive safe integer');
  }
  if (!Number.isSafeInteger(profile.reservedTokens) || profile.reservedTokens < 0) {
    throw new ContextBrokerValidationError('reservedTokens must be a non-negative safe integer');
  }
  const maxShare = profile.maxShare ?? 1;
  if (!Number.isFinite(maxShare) || maxShare <= 0 || maxShare > 1) {
    throw new ContextBrokerValidationError('maxShare must be finite and in (0, 1]');
  }
  const available = profile.modelContextWindowTokens - profile.reservedTokens;
  if (available <= 0) {
    throw new ContextBrokerValidationError('reservedTokens leaves no context window for the capsule');
  }
  const budget = Math.floor(available * maxShare);
  if (budget < 1) {
    throw new ContextBrokerValidationError('model context budget must be at least 1 token');
  }
  return budget;
}

export function selectContextCandidates(
  candidates: readonly ContextCandidate[],
  budget: number,
): ContextSelectionReceipt {
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new ContextBrokerValidationError('budget must be a positive safe integer');
  }
  validateContextCandidates(candidates);

  const omitted: OmittedCandidate[] = [];

  // Dedupe by underlying evidence: keep the best-ranked representative.
  const bestByRefId = new Map<string, ContextCandidate>();
  for (const candidate of candidates) {
    const normalizedRefId = candidate.ref.refId.trim();
    const current = bestByRefId.get(normalizedRefId);
    if (current === undefined) {
      bestByRefId.set(normalizedRefId, candidate);
    } else if (isBetterRepresentative(candidate, current)) {
      omitted.push({ refId: current.ref.refId, reason: 'duplicate' });
      bestByRefId.set(normalizedRefId, candidate);
    } else {
      omitted.push({ refId: candidate.ref.refId, reason: 'duplicate' });
    }
  }
  const deduped = [...bestByRefId.values()].filter((candidate) => {
    if (candidate.ref.restricted === true) {
      omitted.push({ refId: candidate.ref.refId, reason: 'restricted' });
      return false;
    }
    return true;
  });

  const byRank = (a: ContextCandidate, b: ContextCandidate): number =>
    (density(b) - density(a)) || (b.score - a.score) || a.ref.refId.localeCompare(b.ref.refId);

  const selected: ContextCandidate[] = deduped.filter((c) => c.pinned === true).sort(byRank);
  let totalTokens = 0;
  for (const candidate of selected) {
    totalTokens = addTokenCost(totalTokens, candidate.tokenCost);
  }

  for (const candidate of deduped.filter((c) => c.pinned !== true).sort(byRank)) {
    if (totalTokens + candidate.tokenCost <= budget) {
      selected.push(candidate);
      totalTokens += candidate.tokenCost;
    } else {
      omitted.push({ refId: candidate.ref.refId, reason: 'over-budget' });
    }
  }

  return { selected, omitted, totalTokens, budget, overBudget: totalTokens > budget };
}

/**
 * Capsule-scoped selection (#143 / #132 wiring): validates the capsule and
 * requires every candidate to name an evidence ref exactly present in it, then
 * selects within the capsule's token budget. Foreign or mutated candidates
 * refuse instead of silently entering another capsule's packet.
 */
export function selectContextCapsuleEvidence(
  capsule: ContextCapsule,
  candidates: readonly ContextCandidate[],
): ContextSelectionReceipt {
  validateContextCapsule(capsule);
  validateContextCandidates(candidates);
  const refsById = new Map(capsule.evidenceRefs.map((ref) => [ref.refId.trim(), ref]));
  for (const candidate of candidates) {
    const capsuleRef = refsById.get(candidate.ref.refId.trim());
    if (capsuleRef === undefined) {
      throw new ContextBrokerValidationError(`candidate ${candidate.ref.refId} is not in capsule ${capsule.capsuleId}`);
    }
    if (!sameEvidenceRef(capsuleRef, candidate.ref)) {
      throw new ContextBrokerValidationError(`candidate ${candidate.ref.refId} does not match capsule evidence`);
    }
  }
  return selectContextCandidates(candidates, capsule.tokenBudget);
}

export function validateContextCandidates(candidates: readonly ContextCandidate[]): void {
  if (!Array.isArray(candidates)) {
    throw new ContextBrokerValidationError('candidates must be an array');
  }
  if (candidates.length > MAX_CONTEXT_BROKER_LIST_ITEMS) {
    throw new ContextBrokerValidationError(`candidates must contain at most ${MAX_CONTEXT_BROKER_LIST_ITEMS} entries`);
  }
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new ContextBrokerValidationError('candidate must be an object');
    }
    if (candidate.ref === null || typeof candidate.ref !== 'object' || Array.isArray(candidate.ref)) {
      throw new ContextBrokerValidationError('candidate ref must be an object');
    }
    validateEvidenceRef(candidate.ref);
    if (!Number.isSafeInteger(candidate.tokenCost) || candidate.tokenCost <= 0) {
      throw new ContextBrokerValidationError(`candidate ${candidate.ref.refId} tokenCost must be a positive safe integer`);
    }
    if (!Number.isFinite(candidate.score) || candidate.score < 0) {
      throw new ContextBrokerValidationError(`candidate ${candidate.ref.refId} score must be finite and >= 0`);
    }
    if (candidate.pinned !== undefined && typeof candidate.pinned !== 'boolean') {
      throw new ContextBrokerValidationError(`candidate ${candidate.ref.refId} pinned must be a boolean`);
    }
  }
}

function addTokenCost(totalTokens: number, tokenCost: number): number {
  const next = totalTokens + tokenCost;
  if (!Number.isSafeInteger(next)) {
    throw new ContextBrokerValidationError('selected token total exceeds the safe integer range');
  }
  return next;
}

function density(candidate: ContextCandidate): number {
  return candidate.score / candidate.tokenCost;
}

function isBetterRepresentative(candidate: ContextCandidate, current: ContextCandidate): boolean {
  const candidateDensity = density(candidate);
  const currentDensity = density(current);
  if (candidateDensity !== currentDensity) return candidateDensity > currentDensity;
  if (candidate.score !== current.score) return candidate.score > current.score;
  if (candidate.tokenCost !== current.tokenCost) return candidate.tokenCost < current.tokenCost;
  // Exact tie: pin wins; otherwise keep the earlier representative deterministically.
  return candidate.pinned === true && current.pinned !== true;
}
