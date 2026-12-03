import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, err, isAppErrorCode, ok, type AppError, type Result } from '@unified-mpc/domain';

import { MAX_EVIDENCE_FILES, loadStructuralEvidence, type StructuralEvidence } from './structural-evidence.js';
import { structuralGenerationId, type StructuralRecordStore } from './structural-record-store.js';
import type { StructuralReferenceHolder, StructuralReferenceRegistry } from './structural-retention.js';

/**
 * Slice 29 of the Code Intelligence subsystem (#131 §13): the first production writer of the
 * reference registry.
 *
 * Slice 28 shipped `structural_generation_references` and the `StructuralReferenceRegistry` port,
 * but nothing called `acquire`, so `isReferenced` answered `false` for every live read and the
 * guarded delete had nothing to observe. This wrapper is the recording: it pins one generation for
 * the duration of one query and releases it in `finally`.
 *
 * See `docs/superpowers/specs/2026-12-03-code-intelligence-slice-29-query-pin-design.md`.
 *
 * Three decisions carry the slice:
 *
 * - the pin lives here, around the evidence read and the projection, not inside the capability
 *   lane: a pin is a property of reading a stored generation, and every consumer of
 *   `loadStructuralEvidence` needs it, with or without the capability registry;
 * - the pin is acquired **before** the read. The id is derived from the identity, so no lookup is
 *   needed first, and `acquire` is itself the existence-and-ownership check. Pinning after the read
 *   would leave the read unpinned for its whole duration, which is the window the registry closes;
 * - a failed release is the call's error, even when the query succeeded. A leaked pin blocks
 *   cleanup, and a clean-looking answer would hide it. It is not retried: release is not idempotent
 *   under concurrent pins.
 */

/** The holder kinds the registry accepts; repeated here so the request is refused before any write. */
const HOLDER_KINDS: readonly StructuralReferenceHolder['kind'][] = ['project', 'goal', 'capability'];

export interface PinnedStructuralQueryInput<T> {
  readonly store: StructuralRecordStore;
  /** The write half of the registry: this wrapper is the holder, not the delete guard. */
  readonly references: StructuralReferenceRegistry;
  readonly identity: CanonicalSourceIdentity;
  /** Who is reading. The capability lane composes `{ kind: 'capability', id }`. */
  readonly holder: StructuralReferenceHolder;
  /** Same bounded path filter as `loadStructuralEvidence`; the whole generation when omitted. */
  readonly paths?: readonly string[];
  /**
   * The query. Async is allowed on purpose: the pin has to stay observable during the read, and a
   * test can only observe `isReferenced` from inside a projection that can await.
   */
  readonly run: (evidence: StructuralEvidence) => Result<T> | Promise<Result<T>>;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An `ok:false` Result must carry a real `AppError`, or the caller cannot read `error.message`. */
function isAppError(value: unknown): value is AppError {
  if (typeof value !== 'object' || value === null) return false;
  const error = value as { code?: unknown; message?: unknown; recoverable?: unknown };
  return isAppErrorCode(error.code)
    && typeof error.message === 'string'
    && typeof error.recoverable === 'boolean';
}

/**
 * The registry is only TypeScript-typed, so an untyped caller can answer a bare value, nothing at
 * all, or a broken `ok:false`. Reading any of those as success would take a pin this code cannot
 * release, so each answer is held to the `Result` shape and a real pin count.
 */
function readPinAnswer(
  answer: unknown,
  what: 'acquire' | 'release',
): Result<{ readonly pins: number }> {
  if (typeof answer !== 'object' || answer === null || typeof (answer as { ok?: unknown }).ok !== 'boolean') {
    return invalid(`structural reference ${what} must answer a Result`);
  }
  const shape = answer as { ok: boolean; value?: unknown; error?: unknown };
  if (!shape.ok) {
    if (!isAppError(shape.error)) return invalid(`structural reference ${what} must answer a Result`);
    return err(shape.error);
  }
  const pins = (shape.value as { readonly pins?: unknown } | undefined)?.pins;
  if (typeof pins !== 'number' || !Number.isInteger(pins) || pins < 0) {
    return invalid(`structural reference ${what} must answer a pin count`);
  }
  return ok({ pins });
}

/** The projection is caller-supplied too: a broken answer must not reach the release check. */
function readQueryAnswer<T>(answer: unknown): Result<T> {
  if (typeof answer !== 'object' || answer === null || typeof (answer as { ok?: unknown }).ok !== 'boolean') {
    return err(appError('INTERNAL_ERROR', 'structural query must answer a Result'));
  }
  const shape = answer as { ok: boolean; value?: unknown; error?: unknown };
  if (!shape.ok) {
    if (!isAppError(shape.error)) return err(appError('INTERNAL_ERROR', 'structural query must answer a Result'));
    return err(shape.error);
  }
  return ok(shape.value as T);
}

/** Everything that must be refused before `acquire` writes a row. */
function pinnedRequest(input: PinnedStructuralQueryInput<unknown>): Result<void> {
  if (typeof input !== 'object' || input === null) {
    return invalid('a pinned structural query needs a request');
  }
  if (typeof input.store?.readEvidence !== 'function') {
    return invalid('a pinned structural query needs a store');
  }
  if (typeof input.references?.acquire !== 'function' || typeof input.references?.release !== 'function') {
    return invalid('a pinned structural query needs a reference registry');
  }
  if (typeof input.run !== 'function') {
    return invalid('a pinned structural query needs a projection');
  }
  if (typeof input.identity !== 'object' || input.identity === null) {
    return invalid('a pinned structural query needs an identity');
  }
  const holder = input.holder;
  if (typeof holder !== 'object' || holder === null) {
    return invalid('a pinned structural query needs a holder');
  }
  if (!HOLDER_KINDS.includes(holder.kind)) {
    return invalid(`structural reference holder kind must be one of ${HOLDER_KINDS.join(', ')}`);
  }
  if (typeof holder.id !== 'string' || holder.id.length === 0) {
    return invalid('a pinned structural query needs a holder id');
  }
  // Refused before the pin: a request the read will refuse must not take one first.
  if (input.paths !== undefined && (!Array.isArray(input.paths) || input.paths.length > MAX_EVIDENCE_FILES)) {
    return invalid(`a structural evidence read accepts at most ${MAX_EVIDENCE_FILES} paths`);
  }
  return ok(undefined);
}

async function acquirePin(
  references: StructuralReferenceRegistry,
  input: { readonly repositoryId: string; readonly generationId: string; readonly holder: StructuralReferenceHolder },
): Promise<Result<{ readonly pins: number }>> {
  try {
    return readPinAnswer(await references.acquire(input), 'acquire');
  } catch (error) {
    // A throwing port must not escape as an exception the caller cannot read as a refusal.
    return err(appError('INTERNAL_ERROR', `structural reference acquire threw: ${describe(error)}`));
  }
}

async function releasePin(
  references: StructuralReferenceRegistry,
  input: { readonly repositoryId: string; readonly generationId: string; readonly holder: StructuralReferenceHolder },
): Promise<Result<{ readonly pins: number }>> {
  try {
    return readPinAnswer(await references.release(input), 'release');
  } catch (error) {
    // A port that throws may still have committed, so the pin is not known to be gone.
    return err(appError('INTERNAL_ERROR', `structural reference release threw: ${describe(error)}`));
  }
}

/**
 * Reads one stored generation and answers a query from it, pinned for the whole call.
 *
 * The projection runs between `acquire` and `release`, so a guarded delete sees a reference for as
 * long as the read lasts. `release` runs in `finally`: a failing or throwing projection must not
 * leave the generation pinned.
 */
export async function runPinnedStructuralQuery<T>(
  input: PinnedStructuralQueryInput<T>,
): Promise<Result<T>> {
  const requested = pinnedRequest(input);
  if (!requested.ok) return requested;

  const { identity, holder, references } = input;
  const repositoryId = identity.repository_id;
  const generationId = structuralGenerationId(identity);

  const acquired = await acquirePin(references, { repositoryId, generationId, holder });
  // Not stored, another repository, or a broken port: no read, and nothing to release.
  if (!acquired.ok) return acquired;

  let produced: Result<T> = err(appError('INTERNAL_ERROR', 'structural query produced no answer'));
  let released: Result<{ readonly pins: number }> = err(appError(
    'INTERNAL_ERROR',
    'structural reference release was not attempted',
  ));
  try {
    const evidence = await loadStructuralEvidence({
      store: input.store,
      identity,
      ...(input.paths === undefined ? {} : { paths: input.paths }),
    });
    produced = evidence.ok ? readQueryAnswer<T>(await input.run(evidence.value)) : evidence;
  } catch (error) {
    produced = err(appError('INTERNAL_ERROR', `structural query threw: ${describe(error)}`));
  } finally {
    released = await releasePin(references, { repositoryId, generationId, holder });
  }

  if (!released.ok) {
    // A successful answer is discarded: a leaked pin blocks cleanup, and the caller must not read
    // a clean result while the generation may stay undeletable. When the query failed too, both
    // messages are carried so neither failure is lost.
    const also = produced.ok ? '' : `; the query also failed: ${produced.error.message}`;
    return err(appError(
      'INTERNAL_ERROR',
      `structural generation ${generationId} may still be pinned by ${holder.kind} ${holder.id}: ${released.error.message}${also}`,
    ));
  }
  return produced;
}
