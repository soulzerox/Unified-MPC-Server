import type { AppError, Result } from '@unified-mpc/domain';
import { appError, err, isAppErrorCode, ok } from '@unified-mpc/domain';

import type { StructuralGeneration, StructuralRecordStore } from './structural-record-store.js';

/**
 * Slice 15 of the Code Intelligence subsystem (#131 §13): the retention question, without
 * the deletion answer. Slice 25 adds the reference half of the answer.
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

/**
 * Who else is holding a generation.
 *
 * A caller-supplied port on purpose: Projects, Goals and consumers already know what they pin,
 * and this module must not invent a reference graph. Answering `false` for everything is
 * indistinguishable from a genuinely unreferenced repository, so the guard is only as good as
 * the source wired in.
 */
export interface StructuralReferenceSource {
  /** True when a Project, Goal, or consumer still holds this generation. */
  isReferenced(generationId: string): Promise<Result<boolean>>;
}

export interface StructuralRetentionPlan {
  readonly repositoryId: string;
  /** The newest `keep` generations, in store order. */
  readonly keep: readonly StructuralGeneration[];
  /** Past the keep window and referenced by nobody: a future delete may remove these. */
  readonly droppable: readonly StructuralGeneration[];
  /** Past the keep window but still referenced, in store order. They stay. */
  readonly blocked: readonly StructuralGeneration[];
  /**
   * True when the store returned a full page, so more generations *may* exist beyond it.
   *
   * A repository holding exactly `limit` generations also reports `true`: the page cannot
   * tell "the last one" from "one more", and guessing would let a plan claim a complete
   * candidate list it never saw.
   *
   * There is no way to page past it yet. `limit` defaults to `keep` (bounded by
   * `MAX_RETENTION_KEEP`, 1 000) and the store refuses anything above `MAX_READ_LIMIT`
   * (2 000), so a plan inspects at most 2 000 generations and `droppable` plus `blocked`
   * together are `page.slice(keep)` — at most `limit - keep` entries, which is 1 999 when
   * `keep` is 1. A repository with more indexed commits therefore reports `truncated` on
   * every plan without ever naming every candidate: a known ceiling, not a claim of
   * completeness.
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
  /**
   * Required: a plan that cannot ask who else holds a generation is not reference-aware, and
   * answering "nothing is referenced" would be the dangerous default.
   */
  readonly references: StructuralReferenceSource;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

/** An `ok:false` Result must carry a real `AppError`, or a caller cannot read `error.message`. */
function isAppError(value: unknown): value is AppError {
  if (typeof value !== 'object' || value === null) return false;
  const error = value as { code?: unknown; message?: unknown; recoverable?: unknown };
  return isAppErrorCode(error.code)
    && typeof error.message === 'string'
    && typeof error.recoverable === 'boolean';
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

  const references = input.references;
  if (typeof references !== 'object' || references === null || typeof references.isReferenced !== 'function') {
    return invalid('structural retention needs a reference source');
  }

  const page = await input.store.listGenerations({ repositoryId: input.repositoryId, limit });
  if (!page.ok) return page;

  const droppable: StructuralGeneration[] = [];
  const blocked: StructuralGeneration[] = [];
  // Only past the keep window: a generation the plan keeps is never asked about.
  for (const candidate of page.value.slice(keep.value)) {
    let answer: unknown;
    try {
      answer = await references.isReferenced(candidate.generationId);
    } catch {
      // A port that throws is the same class of untyped caller as one that answers junk.
      return err(appError('INTERNAL_ERROR', 'structural retention reference check failed', true));
    }
    // The port is only TypeScript-typed, so an untyped caller can answer a bare boolean,
    // nothing at all, or a broken `ok:false` without an `AppError`. Passing any of those back
    // would break this function's own `Result` contract.
    if (typeof answer !== 'object' || answer === null || typeof (answer as { ok?: unknown }).ok !== 'boolean') {
      return invalid('structural retention reference check must answer a Result');
    }
    const shape = answer as { ok: boolean; value?: unknown; error?: unknown };
    // A failed reference read is not "unreferenced": fail closed with the source's own error.
    if (!shape.ok) {
      if (!isAppError(shape.error)) return invalid('structural retention reference check must answer a Result');
      return { ok: false, error: shape.error };
    }
    if (typeof shape.value !== 'boolean') {
      return invalid('structural retention reference check must answer a boolean');
    }
    (shape.value ? blocked : droppable).push(candidate);
  }

  return ok({
    repositoryId: input.repositoryId,
    keep: page.value.slice(0, keep.value),
    droppable,
    blocked,
    truncated: page.value.length === limit,
  });
}
