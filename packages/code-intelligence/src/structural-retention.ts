import type { AppError, Result } from '@unified-mpc/domain';
import { appError, err, isAppErrorCode, ok } from '@unified-mpc/domain';

import { secretClassificationPolicyFingerprint } from './secret-classification.js';
import type { StructuralGenerationInventory } from './structural-inventory.js';
import type { StructuralGeneration, StructuralRecordStore } from './structural-record-store.js';

/**
 * Slice 15 of the Code Intelligence subsystem (#131 §13): the retention question.
 * Slice 25 makes the plan reference-aware; slice 26 adds the deletion answer, guarded by a
 * reference check taken at delete time rather than inherited from a plan.
 *
 * A generation is stored once per identity *while it is stored*: the write path refuses a
 * second generation for an identity that has one, and a delete removes the row, after which
 * the same identity can be indexed again. An identity is one commit, so storage still grows by
 * one generation per commit ever indexed, and something has to drop the old ones. Deleting
 * evidence a Project or Goal may still be reading is the dangerous half, which is why the
 * delete is not a method on `StructuralRecordStore`: it lives on a separate port that
 * `deleteStructuralGeneration` takes as an input, so a consumer handed only the store reads
 * evidence without also being handed a way to remove it.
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
 * the source wired in. The wired source is the reference registry
 * (`structural_generation_references`), and it has the same ceiling from the other side: a holder
 * that stores an id without registering it is invisible, and invisible is what the delete treats
 * as safe.
 */
export interface StructuralReferenceSource {
  /** True when a Project, Goal, or consumer still holds this generation. */
  isReferenced(generationId: string): Promise<Result<boolean>>;
}

/** A holder of one generation: the closed set of things that can outlive a single call. */
export interface StructuralReferenceHolder {
  readonly kind: 'project' | 'goal' | 'capability';
  readonly id: string;
}

/**
 * The recording half: pins a generation to a holder, and unpins it.
 *
 * Both writes are repository-scoped like `deleteGeneration`, because a transposed id must not
 * unpin another repository's evidence. `pins` is a count, not a verdict: two concurrent readers
 * of one holder share a row, so a release decrements and only the last one removes it.
 *
 * The first production writer is `runPinnedStructuralQuery` (slice 29): it acquires a `capability`
 * holder for the duration of a read and releases it in `finally`, so the source the delete asks is
 * no longer structurally `false` for a live read. It is still not a Project or Goal pin: nothing
 * that outlives one call records an id yet.
 */
export interface StructuralReferenceRegistry {
  /** Answers this holder's pin count after the call; `1` means it was not pinned before. */
  acquire(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>>;
  /** Answers the count left for this holder; `0` means the row is gone. */
  release(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>>;
}

/** One durable goal pin (#131): a generation a goal holder currently pins. */
export interface StructuralGoalPinHolder {
  readonly repositoryId: string;
  readonly generationId: string;
  readonly goalId: string;
}

/** Enumerates goal holders so a sweep can reconcile pins their goals no longer need. */
export interface StructuralGoalPinInventory {
  listGoalPinHolders(): Promise<Result<readonly StructuralGoalPinHolder[]>>;
}

/**
 * Decides one goal pin's fate for the sweep: `release` only when the goal is
 * terminal or gone — an active goal's pin is kept even when the goal record does
 * not list it, because a checkpoint that acquired before writing may be about
 * to persist it. A lookup failure must answer err, which the sweep records and
 * treats as keep.
 */
export interface GoalPinDispositionSource {
  goalPinDisposition(input: StructuralGoalPinHolder): Promise<Result<'keep' | 'release'>>;
}

/**
 * The delete half of the cleanup, on a port of its own.
 *
 * Deliberately not a method on `StructuralRecordStore`: that port is handed to every consumer,
 * so a delete there would be a way to remove evidence without asking who still reads it. This is
 * a type-surface narrowing, and no longer the only boundary: the registry's foreign key refuses
 * the delete in SQL as well, so a caller that holds this port directly and skips the reference
 * check is still stopped by the database.
 */
export interface StructuralGenerationDeletion {
  /** Removes one generation and its records, if it belongs to this repository. */
  deleteGeneration(input: {
    readonly repositoryId: string;
    readonly generationId: string;
  }): Promise<Result<{ readonly deleted: true }>>;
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
   * Generations in the page whose secret-policy stamp is not the current policy's (#137):
   * stamped under an older policy (SOURCE_POLICY_CHANGED) or not stamped at all — "policy
   * unknown", never "policy clean". Informational only: a stale generation inside the keep
   * window stays kept, and droppable/blocked are unchanged. Naming them here makes legacy
   * and pre-policy-change evidence visible to the sweep instead of silently inheriting
   * yesterday's secret verdicts; reclassification itself stays with re-indexing.
   */
  readonly policyStale: readonly StructuralGeneration[];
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

function isReferenceSource(value: unknown): value is StructuralReferenceSource {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { isReferenced?: unknown }).isReferenced === 'function';
}

/**
 * One `isReferenced` answer, under the shape rules both callers apply.
 *
 * The port is only TypeScript-typed, so an untyped caller can answer a bare boolean, nothing at
 * all, or a broken `ok:false` without an `AppError`. Handing any of those back would break this
 * module's own `Result` contract, and reading a failed lookup as "unreferenced" would delete
 * evidence whose reader could not be asked.
 */
async function readReferenceAnswer(
  references: StructuralReferenceSource,
  generationId: string,
): Promise<Result<boolean>> {
  let answer: unknown;
  try {
    answer = await references.isReferenced(generationId);
  } catch {
    // A port that throws is the same class of untyped caller as one that answers junk.
    return err(appError('INTERNAL_ERROR', 'structural reference check failed', true));
  }
  if (typeof answer !== 'object' || answer === null || typeof (answer as { ok?: unknown }).ok !== 'boolean') {
    return invalid('structural reference check must answer a Result');
  }
  const shape = answer as { ok: boolean; value?: unknown; error?: unknown };
  if (!shape.ok) {
    if (!isAppError(shape.error)) return invalid('structural reference check must answer a Result');
    return err(shape.error);
  }
  if (typeof shape.value !== 'boolean') {
    return invalid('structural reference check must answer a boolean');
  }
  return ok(shape.value);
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
  if (!isReferenceSource(references)) return invalid('structural retention needs a reference source');

  const page = await input.store.listGenerations({ repositoryId: input.repositoryId, limit });
  if (!page.ok) return page;

  const droppable: StructuralGeneration[] = [];
  const blocked: StructuralGeneration[] = [];
  // Only past the keep window: a generation the plan keeps is never asked about.
  for (const candidate of page.value.slice(keep.value)) {
    // A failed reference read is not "unreferenced": fail closed with the source's own error.
    const answer = await readReferenceAnswer(references, candidate.generationId);
    if (!answer.ok) return answer;
    (answer.value ? blocked : droppable).push(candidate);
  }

  const currentPolicy = secretClassificationPolicyFingerprint();
  return ok({
    repositoryId: input.repositoryId,
    keep: page.value.slice(0, keep.value),
    droppable,
    blocked,
    policyStale: page.value.filter((generation) => generation.secretPolicyFingerprint !== currentPolicy),
    truncated: page.value.length === limit,
  });
}

export interface DeleteStructuralGenerationInput {
  /**
   * The delete, on its own port so a consumer handed only `StructuralRecordStore` reads without
   * also being handed a way to remove. The caller of this function necessarily holds it, so the
   * narrowing is on the type surface, not an enforcement boundary.
   */
  readonly deletion: StructuralGenerationDeletion;
  /** Asked again here, never taken from a plan: a plan is a snapshot taken earlier. */
  readonly references: StructuralReferenceSource;
  readonly repositoryId: string;
  readonly generationId: string;
}

/**
 * Removes one generation, if nothing still references it.
 *
 * The reference check is re-asked at delete time. A `StructuralRetentionPlan` named this
 * generation as droppable, but the plan is a snapshot: a Project or Goal that pinned the
 * generation after the plan was taken would lose evidence it had already claimed. Re-asking
 * narrows that window; it does not close it, because the answer and the delete are two ports
 * with no shared transaction.
 *
 * The delete itself is repository-scoped, so a transposed or stale id from another repository
 * is refused rather than removed, and an unknown id is refused rather than reported as deleted:
 * a caller that removed nothing has not cleaned anything, and a caller must not read the
 * refusal as "already deleted". A port that throws is answered as an unknown outcome rather
 * than as a failure, because it may have removed the row before throwing.
 */
export async function deleteStructuralGeneration(
  input: DeleteStructuralGenerationInput,
): Promise<Result<{ generationId: string }>> {
  if (typeof input.generationId !== 'string' || input.generationId.length === 0) {
    return invalid('structural deletion needs a generation id');
  }
  if (typeof input.repositoryId !== 'string' || input.repositoryId.length === 0) {
    return invalid('structural deletion needs a repository id');
  }
  const deletion = input.deletion;
  if (typeof deletion !== 'object' || deletion === null || typeof deletion.deleteGeneration !== 'function') {
    return invalid('structural deletion needs a deletion port');
  }
  const references = input.references;
  if (!isReferenceSource(references)) return invalid('structural deletion needs a reference source');

  const referenced = await readReferenceAnswer(references, input.generationId);
  if (!referenced.ok) return referenced;
  if (referenced.value) {
    return err(appError('CONFLICT', `structural generation ${input.generationId} is still referenced`));
  }

  let deleted: unknown;
  try {
    deleted = await deletion.deleteGeneration({
      repositoryId: input.repositoryId,
      generationId: input.generationId,
    });
  } catch {
    // The port is only TypeScript-typed, and it may have committed before throwing, so this is
    // not "nothing was deleted": the outcome is genuinely unknown and the message says so.
    return err(appError(
      'INTERNAL_ERROR',
      `structural generation ${input.generationId} deletion outcome is unknown: the deletion port threw`,
      true,
    ));
  }
  if (typeof deleted !== 'object' || deleted === null || typeof (deleted as { ok?: unknown }).ok !== 'boolean') {
    return invalid('structural deletion must answer a Result');
  }
  const shape = deleted as { ok: boolean; error?: unknown };
  if (!shape.ok) {
    if (!isAppError(shape.error)) return invalid('structural deletion must answer a Result');
    return err(shape.error);
  }
  return ok({ generationId: input.generationId });
}

/**
 * The ceiling for one sweep, on both axes: repositories inspected and generations inspected per
 * repository. It is the store's own read ceiling, so a sweep can never ask for a page the storage
 * layer refuses, and a full page is reported as `truncated` instead of being read as complete.
 */
export const STRUCTURAL_RETENTION_SWEEP_LIMIT = 2_000;

/** One repository's share of a sweep, whether or not this pass applied the plan. */
export interface StructuralRetentionSweepRepository {
  readonly repositoryId: string;
  /** Generations inside the keep window, as the plan named them. */
  readonly kept: number;
  /** Past the window and referenced by nobody, as the plan named them. */
  readonly droppable: number;
  /** Past the window but still referenced, so the sweep left them alone. */
  readonly blocked: number;
  /** In the inspected page with a secret-policy stamp that is not current (#137); informational, deletions unchanged. */
  readonly policyStale: number;
  /** Policy-stale generations this pass deleted under `deletePolicyStale`. Zero unless opted in and applied. */
  readonly deletedPolicyStale: number;
  /** Deletions this pass actually completed. Zero on a dry run. */
  readonly deleted: number;
  /** `generationId: message` for every deletion the store or the reference source refused. */
  readonly failures: readonly string[];
  /** The plan inspected a full page, so more generations may exist beyond it. */
  readonly truncated: boolean;
}

export interface StructuralRetentionSweepReport {
  readonly keep: number;
  /** False means the plan was reported and nothing was removed. */
  readonly applied: boolean;
  /** Goal pins released before planning (0 on a dry run or without goal-pin reconciliation). */
  readonly goalPinsReleased: number;
  /** Goal pins whose disposition was `release`, whether or not this pass applied them. */
  readonly goalPinsReleasable: number;
  /** `generationId: message` for every goal-pin disposition or release the sweep refused. */
  readonly goalPinFailures: readonly string[];
  readonly repositories: readonly StructuralRetentionSweepRepository[];
  /** The repository page filled up: repositories beyond it were not inspected. */
  readonly repositoryPageTruncated: boolean;
}

export interface SweepStructuralGenerationRetentionInput {
  /** Enumerates repositories. Kept separate from the store so a sweep can be tested without SQL. */
  readonly inventory: StructuralGenerationInventory;
  readonly store: StructuralRecordStore;
  readonly references: StructuralReferenceSource;
  readonly deletion: StructuralGenerationDeletion;
  readonly keep: number;
  /** Nothing is removed unless this is exactly `true`. */
  readonly apply: boolean;
  /**
   * Opt-in (#137): also delete policy-stale generations the plan did not name droppable —
   * including inside the keep window — still reference-guarded at delete time. Only takes
   * effect with `apply: true`. Deleted evidence rebuilds only when its commit is checked
   * out and re-indexed; the sweep itself walks the store, not checkouts, so it cannot
   * re-index. Default false: stale generations are only named, never removed, by policy.
   */
  readonly deletePolicyStale?: boolean;
  /**
   * Optional orphan-goal-pin reconciliation (#131): when present, pins of terminal
   * or missing goals are released before planning, so a leaked pin a terminal
   * transition failed to drop does not block deletion in this same pass.
   */
  readonly goalPins?: {
    readonly inventory: StructuralGoalPinInventory;
    readonly dispositions: GoalPinDispositionSource;
    readonly registry: StructuralReferenceRegistry;
  };
}

function isInventory(value: unknown): value is StructuralGenerationInventory {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { listRepositories?: unknown }).listRepositories === 'function';
}

/**
 * Walks every repository the store can name and applies the reference-aware plan to each.
 *
 * The plan and the delete are the single-repository functions above, unchanged: this sweep adds
 * enumeration and a bounded report, not a second retention rule. A failed plan aborts the sweep
 * because a partial repository list would be reported as if it were the whole answer; a failed
 * delete is recorded and the sweep continues, since the remaining candidates do not depend on it.
 */
export async function sweepStructuralGenerationRetention(
  input: SweepStructuralGenerationRetentionInput,
): Promise<Result<StructuralRetentionSweepReport>> {
  const keep = validateKeep(input.keep);
  if (!keep.ok) return keep;
  if (typeof input.apply !== 'boolean') {
    return invalid('structural retention sweep needs an explicit apply mode');
  }
  if (!isInventory(input.inventory)) {
    return invalid('structural retention sweep needs a repository inventory');
  }
  if (!isReferenceSource(input.references)) {
    return invalid('structural retention sweep needs a reference source');
  }
  const deletion = input.deletion;
  if (typeof deletion !== 'object' || deletion === null || typeof deletion.deleteGeneration !== 'function') {
    return invalid('structural retention sweep needs a deletion port');
  }
  if (input.goalPins !== undefined) {
    const goalPins = input.goalPins;
    if (typeof goalPins.inventory?.listGoalPinHolders !== 'function'
      || typeof goalPins.dispositions?.goalPinDisposition !== 'function'
      || typeof goalPins.registry?.release !== 'function') {
      return invalid('structural retention sweep goal-pin reconciliation needs inventory, disposition and registry ports');
    }
  }

  // Orphaned goal pins first (#131): a pin leaked by a crashed or failed terminal
  // release would otherwise block its generation's deletion in this very pass.
  // Disposition err means keep — the holder row survives for a later sweep.
  let goalPinsReleased = 0;
  let goalPinsReleasable = 0;
  const goalPinFailures: string[] = [];
  if (input.goalPins !== undefined) {
    const holders = await input.goalPins.inventory.listGoalPinHolders();
    if (!holders.ok) {
      return err(appError(
        holders.error.code,
        `structural retention sweep could not list goal pin holders: ${holders.error.message}`,
        holders.error.recoverable,
      ));
    }
    for (const holder of holders.value) {
      // A throwing disposition/release is recorded and treated as keep, never fatal
      // to the sweep: one corrupt goal row must not strand every other pin.
      let disposition: Result<'keep' | 'release'>;
      try {
        disposition = await input.goalPins.dispositions.goalPinDisposition(holder);
      } catch (error) {
        disposition = err(appError('INTERNAL_ERROR', `goal pin disposition threw: ${error instanceof Error ? error.message : String(error)}`));
      }
      if (!disposition.ok) {
        goalPinFailures.push(`${holder.generationId}: ${disposition.error.message}`);
        continue;
      }
      if (disposition.value !== 'release') continue;
      goalPinsReleasable += 1;
      if (!input.apply) continue;
      let released: Result<{ pins: number }>;
      try {
        released = await input.goalPins.registry.release({
          repositoryId: holder.repositoryId,
          generationId: holder.generationId,
          holder: { kind: 'goal', id: holder.goalId },
        });
      } catch (error) {
        released = err(appError('INTERNAL_ERROR', `goal pin release threw: ${error instanceof Error ? error.message : String(error)}`));
      }
      if (released.ok) goalPinsReleased += 1;
      else goalPinFailures.push(`${holder.generationId}: ${released.error.message}`);
    }
  }

  const listed = await input.inventory.listRepositories({ limit: STRUCTURAL_RETENTION_SWEEP_LIMIT });
  if (!listed.ok) {
    // Which stage failed matters: a janitor that only saw the store's message could not tell an
    // inventory failure from a plan failure.
    return err(appError(
      listed.error.code,
      `structural retention sweep could not list repositories: ${listed.error.message}`,
      listed.error.recoverable,
    ));
  }

  const repositories: StructuralRetentionSweepRepository[] = [];
  let deletedSoFar = 0;
  for (const repository of listed.value) {
    // A page equal to `keep` would name no candidate at all, so the sweep asks for the ceiling
    // and reports a filled page as truncated rather than as a complete repository.
    const plan = await planStructuralGenerationRetention({
      store: input.store,
      references: input.references,
      repositoryId: repository.repositoryId,
      keep: keep.value,
      limit: STRUCTURAL_RETENTION_SWEEP_LIMIT,
    });
    if (!plan.ok) {
      // The sweep stops, but the error names where it stopped and what it already removed:
      // those deletions are committed, and a caller cannot learn them from a discarded report.
      return err(appError(
        plan.error.code,
        `structural retention sweep stopped at ${repository.repositoryId}`
          + ` after ${deletedSoFar} deletion${deletedSoFar === 1 ? '' : 's'} and ${goalPinsReleased} goal pin release${goalPinsReleased === 1 ? '' : 's'}: ${plan.error.message}`,
        plan.error.recoverable,
      ));
    }

    const failures: string[] = [];
    let deleted = 0;
    let deletedPolicyStale = 0;
    if (input.apply) {
      const droppableIds = new Set<string>();
      for (const generation of plan.value.droppable) {
        droppableIds.add(generation.generationId);
        const removal = await deleteStructuralGeneration({
          deletion,
          references: input.references,
          repositoryId: repository.repositoryId,
          generationId: generation.generationId,
        });
        if (removal.ok) deleted += 1;
        else failures.push(`${generation.generationId}: ${removal.error.message}`);
      }
      if (input.deletePolicyStale === true) {
        // Past-window stale generations are already above (counted as droppable deletions);
        // this pass only adds the ones the keep window would otherwise have spared.
        for (const generation of plan.value.policyStale) {
          if (droppableIds.has(generation.generationId)) continue;
          const removal = await deleteStructuralGeneration({
            deletion,
            references: input.references,
            repositoryId: repository.repositoryId,
            generationId: generation.generationId,
          });
          if (removal.ok) deletedPolicyStale += 1;
          else failures.push(`${generation.generationId}: ${removal.error.message}`);
        }
      }
    }

    repositories.push({
      repositoryId: repository.repositoryId,
      kept: plan.value.keep.length,
      droppable: plan.value.droppable.length,
      blocked: plan.value.blocked.length,
      policyStale: plan.value.policyStale.length,
      deletedPolicyStale,
      deleted,
      failures,
      truncated: plan.value.truncated,
    });
    deletedSoFar += deleted;
  }

  return ok({
    keep: keep.value,
    applied: input.apply,
    goalPinsReleased,
    goalPinsReleasable,
    goalPinFailures,
    repositories,
    repositoryPageTruncated: listed.value.length === STRUCTURAL_RETENTION_SWEEP_LIMIT,
  });
}
