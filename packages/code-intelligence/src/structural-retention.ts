import type { Result } from '@unified-mpc/domain';
import { appError, err, ok } from '@unified-mpc/domain';

import type { StructuralGeneration, StructuralRecordStore } from './structural-record-store.js';

/**
 * Slice 15 of the Code Intelligence subsystem (#131 §13): the retention question, without
 * the deletion answer.
 *
 * A generation is written once per identity and never deleted, and an identity is one commit,
 * so storage grows by one generation per commit that was ever indexed. Deleting evidence a
 * Project or Goal may still be reading is the dangerous half, so this module only *plans*:
 * it says which generations a recency rule would drop, and it deletes nothing. The port still
 * has no delete method.
 *
 * Recency is `writtenAt`, not commit age: a caller that checks out an old commit today owns
 * the freshest generation for it, and dropping it would delete the evidence it is reading.
 */

/** The most generations one plan may keep. A retention rule above this is a policy bug, not a page. */
export const MAX_RETENTION_KEEP = 1_000;

export interface StructuralRetentionPlan {
  readonly repositoryId: string;
  /** The newest `keep` generations, in store order. */
  readonly keep: readonly StructuralGeneration[];
  /** The generations the rule would drop, in store order. */
  readonly candidates: readonly StructuralGeneration[];
  /**
   * True when the store returned a full page, so more generations *may* exist beyond it.
   *
   * A repository holding exactly `limit` generations also reports `true`: the page cannot
   * tell "the last one" from "one more", and guessing would let a plan claim a complete
   * candidate list it never saw.
   *
   * There is no way to page past it yet. `limit` defaults to `keep` (bounded by
   * `MAX_RETENTION_KEEP`, 1 000) and the store refuses anything above `MAX_READ_LIMIT`
   * (2 000), so a plan inspects at most 2 000 generations and `candidates` is
   * `page.slice(keep)` — at most `limit - keep` of them, which is 1 999 when `keep` is 1. A
   * repository with more indexed commits therefore reports `truncated` on every plan without
   * ever naming every candidate: a known ceiling, not a claim of completeness.
   */
  readonly truncated: boolean;
}

export interface PlanStructuralGenerationRetentionInput {
  readonly store: StructuralRecordStore;
  readonly repositoryId: string;
  /** How many generations to keep. Bounded by `MAX_RETENTION_KEEP`. */
  readonly keep: number;
  /** How many generations to inspect, newest first. Defaults to `keep`; must not be smaller. */
  readonly limit?: number;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function validateKeep(keep: number): Result<number> {
  if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > MAX_RETENTION_KEEP) {
    return invalid(`structural retention needs an integer keep between 1 and ${MAX_RETENTION_KEEP}`);
  }
  return ok(keep);
}

export async function planStructuralGenerationRetention(
  input: PlanStructuralGenerationRetentionInput,
): Promise<Result<StructuralRetentionPlan>> {
  if (typeof input.repositoryId !== 'string' || input.repositoryId.length === 0) {
    return invalid('structural retention needs a repository id');
  }
  const keep = validateKeep(input.keep);
  if (!keep.ok) return keep;

  const limit = input.limit ?? keep.value;
  if (!Number.isInteger(limit) || limit < keep.value) {
    // A page smaller than `keep` could not even name what it keeps, so it is refused rather
    // than answered with a plan that keeps fewer generations than asked for.
    return invalid(`structural retention needs an integer limit of at least keep (${keep.value})`);
  }

  const page = await input.store.listGenerations({ repositoryId: input.repositoryId, limit });
  if (!page.ok) return page;

  return ok({
    repositoryId: input.repositoryId,
    keep: page.value.slice(0, keep.value),
    candidates: page.value.slice(keep.value),
    truncated: page.value.length === limit,
  });
}
