/**
 * Structural retention (#140, structural-retention suite).
 *
 * Deleting structural evidence a Project or Goal still reads is the dangerous half of cleanup, so
 * the two answers that matter are: a referenced generation is never planned away, and the delete
 * re-asks at delete time instead of trusting the plan it was handed. Fail-closed reads matter too —
 * an unreachable reference source must stop the plan, not read as "unreferenced".
 *
 * Both functions are deterministic over their ports, so the policy is pinned as numbers.
 */

import {
  deleteStructuralGeneration,
  planStructuralGenerationRetention,
} from '../../packages/code-intelligence/dist/index.js';

export const name = 'structural-retention';

const REPOSITORY = 'eval-fixture';

const flag = (condition) => (condition ? 1 : 0);

const ok = (value) => ({ ok: true, value });
const err = (code, message) => ({ ok: false, error: { code, message, recoverable: false } });

/** Newest first, as `listGenerations` promises: `writtenAt` decides, id breaks ties. */
const generation = (index) => ({
  identity: {
    repository_id: REPOSITORY,
    manifest_id: 'manifest-1',
    revision_id: `revision-${index}`,
    commit_sha: String(index).padStart(40, '0'),
    tree_oid: String(index).padStart(40, '0'),
    ref: 'refs/heads/main',
  },
  generationId: `gen-${index}`,
  schemaVersion: 1,
  writtenAt: `2026-12-0${(index % 9) + 1}T00:00:00.000Z`,
  fileCount: index + 1,
});

const PAGE = [generation(5), generation(4), generation(3), generation(2), generation(1)];

function store(ids = PAGE) {
  const asked = [];
  return {
    asked,
    listGenerations: async ({ limit }) => {
      asked.push(limit);
      return ok(ids.slice(0, limit));
    },
  };
}

function references(referenced = [], answer) {
  const asked = [];
  return {
    asked,
    isReferenced: async (id) => {
      asked.push(id);
      if (answer !== undefined) return answer;
      return ok(referenced.includes(id));
    },
  };
}

const ids = (generations) => generations.map((entry) => entry.generationId).join(',');

export async function run() {
  const page = store();
  const held = references(['gen-2', 'gen-1']);
  const plan = await planStructuralGenerationRetention({
    store: page,
    repositoryId: REPOSITORY,
    keep: 2,
    limit: 5,
    references: held,
  });
  if (!plan.ok) throw new Error(`plan failed: ${plan.error.code} ${plan.error.message}`);
  const value = plan.value;

  const everythingKept = await planStructuralGenerationRetention({
    store: store(),
    repositoryId: REPOSITORY,
    keep: 5,
    limit: 5,
    references: references(),
  });

  const shortPage = await planStructuralGenerationRetention({
    store: store(PAGE.slice(0, 3)),
    repositoryId: REPOSITORY,
    keep: 2,
    limit: 5,
    references: references(),
  });

  const failedReference = await planStructuralGenerationRetention({
    store: store(),
    repositoryId: REPOSITORY,
    keep: 2,
    limit: 5,
    references: references([], err('RESOURCE_PRESSURE', 'reference store is closed')),
  });

  const malformedReference = await planStructuralGenerationRetention({
    store: store(),
    repositoryId: REPOSITORY,
    keep: 2,
    limit: 5,
    references: references([], true),
  });

  const throwingReference = await planStructuralGenerationRetention({
    store: store(),
    repositoryId: REPOSITORY,
    keep: 2,
    limit: 5,
    references: {
      isReferenced: async () => {
        throw new Error('port exploded');
      },
    },
  });

  const deletes = [];
  const deletion = {
    deleteGeneration: async (input) => {
      deletes.push(input.generationId);
      return ok({ deleted: true });
    },
  };

  const referencedDelete = await deleteStructuralGeneration({
    deletion,
    references: references(['gen-3']),
    repositoryId: REPOSITORY,
    generationId: 'gen-3',
  });

  const freeDelete = await deleteStructuralGeneration({
    deletion,
    references: references([]),
    repositoryId: REPOSITORY,
    generationId: 'gen-4',
  });

  const failingDeletion = await deleteStructuralGeneration({
    deletion: { deleteGeneration: async () => err('CONFLICT', 'row belongs to another repository') },
    references: references([]),
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  const throwingDeletion = await deleteStructuralGeneration({
    deletion: {
      deleteGeneration: async () => {
        throw new Error('connection reset after commit');
      },
    },
    references: references([]),
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  const malformedDeletion = await deleteStructuralGeneration({
    deletion: { deleteGeneration: async () => ({ deleted: true }) },
    references: references([]),
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  // The delete asks the reference source itself, so its own failed, malformed and throwing answers
  // must stop it: an unreachable store is not "nothing references this".
  const deleteOnFailedReference = await deleteStructuralGeneration({
    deletion,
    references: references([], err('RESOURCE_PRESSURE', 'reference store is closed')),
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  const deleteOnMalformedReference = await deleteStructuralGeneration({
    deletion,
    references: references([], true),
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  const deleteOnThrowingReference = await deleteStructuralGeneration({
    deletion,
    references: {
      isReferenced: async () => {
        throw new Error('port exploded');
      },
    },
    repositoryId: REPOSITORY,
    generationId: 'gen-5',
  });

  const refused = async (input) => {
    const answer = await planStructuralGenerationRetention({
      store: store(),
      repositoryId: REPOSITORY,
      references: references(),
      ...input,
    });
    return !answer.ok;
  };

  return {
    metrics: {
      keepWindowNewestFirst: flag(ids(value.keep) === 'gen-5,gen-4'),
      droppableOnlyUnreferenced: flag(ids(value.droppable) === 'gen-3'),
      blockedOnlyReferenced: flag(ids(value.blocked) === 'gen-2,gen-1'),
      tailCoveredByDroppableAndBlocked: flag(value.droppable.length + value.blocked.length === PAGE.length - 2),
      keepNeverInterrogated: flag(!held.asked.includes('gen-5') && !held.asked.includes('gen-4')),
      truncatedWhenPageFull: flag(value.truncated === true),
      notTruncatedWhenPageShort: flag(shortPage.ok && shortPage.value.truncated === false),
      keepEverythingLeavesNothingDroppable: flag(
        everythingKept.ok && everythingKept.value.droppable.length === 0 && everythingKept.value.blocked.length === 0,
      ),
      failedReferenceReadFailsClosed: flag(
        !failedReference.ok && failedReference.error.code === 'RESOURCE_PRESSURE',
      ),
      malformedReferenceAnswerRefused: flag(!malformedReference.ok),
      throwingReferenceAnswered: flag(
        !throwingReference.ok && throwingReference.error.code === 'INTERNAL_ERROR',
      ),
      keepZeroRefused: flag(await refused({ keep: 0, limit: 5 })),
      keepAboveCeilingRefused: flag(await refused({ keep: 1_001, limit: 1_001 })),
      limitBelowKeepRefused: flag(await refused({ keep: 3, limit: 2 })),
      emptyRepositoryRefused: flag(await refused({ keep: 1, limit: 1, repositoryId: '' })),
      deleteFailsClosedOnFailedReference: flag(
        !deleteOnFailedReference.ok && deleteOnFailedReference.error.code === 'RESOURCE_PRESSURE',
      ),
      deleteFailsClosedOnMalformedReference: flag(!deleteOnMalformedReference.ok),
      deleteFailsClosedOnThrowingReference: flag(
        !deleteOnThrowingReference.ok && deleteOnThrowingReference.error.code === 'INTERNAL_ERROR',
      ),
      unreachableDeleteNeverTouchesPort: flag(deletes.join(',') === 'gen-4'),
      referencedDeleteRefused: flag(!referencedDelete.ok && referencedDelete.error.code === 'CONFLICT'),
      referencedDeleteNeverTouchesPort: flag(deletes.join(',') === 'gen-4'),
      unreferencedDeleteCallsPort: flag(freeDelete.ok && freeDelete.value.generationId === 'gen-4'),
      deleteErrorPropagated: flag(!failingDeletion.ok && failingDeletion.error.code === 'CONFLICT'),
      throwingDeleteReportedUnknown: flag(
        !throwingDeletion.ok && throwingDeletion.error.message.includes('outcome is unknown'),
      ),
      malformedDeleteAnswerRefused: flag(!malformedDeletion.ok),
    },
    direction: {
      keepWindowNewestFirst: 'higher',
      droppableOnlyUnreferenced: 'higher',
      blockedOnlyReferenced: 'higher',
      tailCoveredByDroppableAndBlocked: 'higher',
      keepNeverInterrogated: 'higher',
      truncatedWhenPageFull: 'higher',
      notTruncatedWhenPageShort: 'higher',
      keepEverythingLeavesNothingDroppable: 'higher',
      failedReferenceReadFailsClosed: 'higher',
      malformedReferenceAnswerRefused: 'higher',
      throwingReferenceAnswered: 'higher',
      keepZeroRefused: 'higher',
      keepAboveCeilingRefused: 'higher',
      limitBelowKeepRefused: 'higher',
      emptyRepositoryRefused: 'higher',
      deleteFailsClosedOnFailedReference: 'higher',
      deleteFailsClosedOnMalformedReference: 'higher',
      deleteFailsClosedOnThrowingReference: 'higher',
      unreachableDeleteNeverTouchesPort: 'higher',
      referencedDeleteRefused: 'higher',
      referencedDeleteNeverTouchesPort: 'higher',
      unreferencedDeleteCallsPort: 'higher',
      deleteErrorPropagated: 'higher',
      throwingDeleteReportedUnknown: 'higher',
      malformedDeleteAnswerRefused: 'higher',
    },
  };
}
