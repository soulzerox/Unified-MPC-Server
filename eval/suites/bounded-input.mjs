/**
 * Bounded reads of untrusted input (#131, #140 bounded-input suite).
 *
 * Three modules read the same two untrusted shapes — an array a caller handed in, and the
 * generation's stored records — and `bounded-input.ts` is the one place the rules live: `length` is
 * read once and validated, the copy is an index loop that honours neither `Symbol.species` nor
 * `Symbol.iterator`, and a generation is the whole list or nothing.
 *
 * The unit metrics pin those rules directly. The call sites pin that the consumers actually get
 * them: a watcher batch is truncated at its ceiling, and a graph is refused against an empty or
 * duplicated generation. Every metric is an invariant: a wrong rule turns a `1` into a `0`.
 */

import {
  MAX_GENERATION_RECORDS,
  admitCodeGraph,
  copyBounded,
  readArrayLength,
  readGenerationFingerprints,
  reconcileDirtyPathHints,
} from '../../packages/code-intelligence/dist/index.js';

export const name = 'bounded-input';

const fingerprint = (seed) => `sha256:${seed.repeat(64).slice(0, 64)}`;

const storedRecord = (path, seed = 'ab') => ({ path, fingerprint: fingerprint(seed) });

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

const lengthOf = (value) => readArrayLength(value, 'list');

// An array whose indexed copy is correct but whose iterator yields different values — a bounded
// iterator-based copy is wrong in its values, an unbounded one is also wrong in its length.
class IteratorTrap extends Array {
  [Symbol.iterator]() {
    return ['iterator-first', 'iterator-second', 'iterator-third'][Symbol.iterator]();
  }
}

// `slice` builds its result through `ArraySpeciesCreate`, so on an `Array` subclass it returns
// another instance of the subclass instead of a plain array.
class SpeciesTrap extends Array {}

const iteratorList = () => {
  const list = new IteratorTrap();
  list.push('first', 'second');
  return list;
};

const copiesWithoutSpecies = () => {
  const list = new SpeciesTrap();
  list.push('a', 'b', 'c');
  return copyBounded(list, 2);
};

const copiesWithoutIterator = () => copyBounded(iteratorList(), 2);

const generation = (records) => readGenerationFingerprints(records, 'generation');

const refusalMessage = (result) => (result.ok ? '' : String(result.error?.message ?? result.error));

export async function run() {
  const valid = lengthOf(['a', 'b', 'c']);
  const negative = lengthOf({ length: -1 });
  const fractional = lengthOf({ length: 1.5 });
  const nonNumeric = lengthOf({ length: '3' });
  const missing = lengthOf({});

  const prefix = copyBounded(['a', 'b', 'c', 'd'], 2);
  const emptyCopy = copyBounded(['a', 'b'], 0);
  const iteratorCopy = copiesWithoutIterator();
  const speciesCopy = copiesWithoutSpecies();

  const okGeneration = generation([storedRecord('src/a.ts')]);
  const emptyGeneration = generation([]);
  const oversizeGeneration = generation(
    Array.from({ length: MAX_GENERATION_RECORDS + 1 }, (_, index) => storedRecord(`src/f${index}.ts`)),
  );
  const ceilingGeneration = generation(
    Array.from({ length: MAX_GENERATION_RECORDS }, (_, index) => storedRecord(`src/f${index}.ts`)),
  );
  const nonObjectRecord = generation([null]);
  const absolutePath = generation([{ path: '/etc/passwd', fingerprint: fingerprint('ab') }]);
  const badFingerprint = generation([{ path: 'src/a.ts', fingerprint: 'sha256:short' }]);
  const duplicatePath = generation([storedRecord('src/a.ts'), storedRecord('src/a.ts', 'cd')]);

  // The watcher surface refuses the same empty generation, and truncates a batch at its ceiling
  // instead of iterating to the end — both rules it only has by importing this module.
  const hintsAgainstNothing = reconcileDirtyPathHints({
    identity,
    records: [],
    hints: { paths: ['src/a.ts'] },
    currentFingerprints: new Map(),
  });
  const manyHints = Array.from({ length: 2_100 }, (_, index) => `src/h${index}.ts`);
  const truncated = reconcileDirtyPathHints({
    identity,
    records: [storedRecord('src/a.ts')],
    hints: { paths: manyHints },
    currentFingerprints: new Map(),
  });
  const truncatedValue = truncated.ok ? truncated.value : undefined;

  // The graph surface refuses the same duplicated generation, so "one record per path" is enforced
  // for a consumer that never calls the store itself.
  const graph = { nodes: [{ id: 'n1', path: 'src/a.ts', fingerprint: fingerprint('ab') }], edges: [] };
  const graphAgainstNothing = admitCodeGraph({ identity, records: [], graph });
  const graphAgainstDuplicates = admitCodeGraph({
    identity,
    records: [storedRecord('src/a.ts'), storedRecord('src/a.ts', 'cd')],
    graph,
  });

  return {
    metrics: {
      readsValidLength: valid.ok && valid.value === 3 ? 1 : 0,
      // A negative length is refused rather than coerced to an empty batch, which would read as
      // "nothing was handed in".
      rejectsNegativeLength: negative.ok ? 0 : 1,
      // A fractional length is not an array's length; coercing it would silently round.
      rejectsFractionalLength: fractional.ok ? 0 : 1,
      // The numeric string `'3'` is the shape a JSON round-trip or a foreign caller produces.
      rejectsNonNumericLength: nonNumeric.ok ? 0 : 1,
      rejectsMissingLength: missing.ok ? 0 : 1,
      copiesBoundedPrefix: prefix.length === 2 && prefix[0] === 'a' && prefix[1] === 'b' ? 1 : 0,
      copiesNothingForZeroLength: emptyCopy.length === 0 ? 1 : 0,
      // The iterator yields different values, so a copy that consults it is wrong even when it
      // respects the bound: the index loop is the only implementation that passes.
      ignoresCustomIterator:
        iteratorCopy.length === 2 && iteratorCopy[0] === 'first' && iteratorCopy[1] === 'second' ? 1 : 0,
      // `slice` on this array returns another `SpeciesTrap`; the index loop returns a plain array.
      ignoresSpeciesConstructor:
        Array.isArray(speciesCopy)
          && !(speciesCopy instanceof SpeciesTrap)
          && speciesCopy.length === 2
          && speciesCopy[1] === 'b'
          ? 1
          : 0,
      buildsGenerationMap:
        okGeneration.ok
          && okGeneration.value.size === 1
          && okGeneration.value.get('src/a.ts') === fingerprint('ab')
          ? 1
          : 0,
      // An empty list is a failed or partial read, not a generation with no files.
      refusesEmptyGeneration: emptyGeneration.ok ? 0 : 1,
      refusesOversizeGeneration: oversizeGeneration.ok ? 0 : 1,
      // The ceiling itself is admitted, so the comparison is `>` and not `>=`.
      acceptsCeilingGeneration: ceilingGeneration.ok && ceilingGeneration.value.size === MAX_GENERATION_RECORDS ? 1 : 0,
      refusesNonObjectRecord: nonObjectRecord.ok ? 0 : 1,
      refusesNonRepoRelativePath: absolutePath.ok ? 0 : 1,
      refusesBadFingerprint: badFingerprint.ok ? 0 : 1,
      // A duplicate path is refused rather than collapsed, because collapsing would pick which
      // fingerprint a comparison uses.
      refusesDuplicatePath: duplicatePath.ok ? 0 : 1,
      // Same rule, reached through the dirty-path consumer, and refused for the same stated reason
      // rather than a downstream symptom.
      dirtyHintsRefuseEmptyGeneration:
        !hintsAgainstNothing.ok && /records are empty/.test(refusalMessage(hintsAgainstNothing)) ? 1 : 0,
      // A batch past the ceiling is truncated and says so; a copy without the bound would report
      // every hint as examined.
      dirtyHintsTruncateBatch:
        truncatedValue !== undefined
          && truncatedValue.truncated === true
          && truncatedValue.unobservedPaths.length === 2_000
          ? 1
          : 0,
      // The graph surface refuses the same empty generation for the shared rule's stated reason,
      // not because a later node lookup happened to fail.
      graphRefusesEmptyStoredGeneration:
        !graphAgainstNothing.ok && /records are empty/.test(refusalMessage(graphAgainstNothing)) ? 1 : 0,
      // And the same duplicate rule: two records for one path are refused as duplicates rather
      // than collapsed into whichever fingerprint came last.
      graphRefusesDuplicateStoredPath:
        !graphAgainstDuplicates.ok && /twice/.test(refusalMessage(graphAgainstDuplicates)) ? 1 : 0,
    },
    direction: Object.fromEntries(
      [
        'readsValidLength',
        'rejectsNegativeLength',
        'rejectsFractionalLength',
        'rejectsNonNumericLength',
        'rejectsMissingLength',
        'copiesBoundedPrefix',
        'copiesNothingForZeroLength',
        'ignoresCustomIterator',
        'ignoresSpeciesConstructor',
        'buildsGenerationMap',
        'refusesEmptyGeneration',
        'refusesOversizeGeneration',
        'acceptsCeilingGeneration',
        'refusesNonObjectRecord',
        'refusesNonRepoRelativePath',
        'refusesBadFingerprint',
        'refusesDuplicatePath',
        'dirtyHintsRefuseEmptyGeneration',
        'dirtyHintsTruncateBatch',
        'graphRefusesEmptyStoredGeneration',
        'graphRefusesDuplicateStoredPath',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
