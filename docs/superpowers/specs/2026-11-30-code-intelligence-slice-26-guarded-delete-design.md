# Slice 26 — guarded generation deletion (#131 acceptance criterion)

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

Slice 25 made the *plan* reference-aware. This slice is the deletion half, and it is the first
slice in the subsystem that removes stored evidence.

## What the store already does

The write path refuses a second write for a generation that is **currently stored**, and only that.
`write()` opens `BEGIN IMMEDIATE`, probes
`SELECT generation_id FROM structural_record_generations WHERE generation_id = ?`, and refuses when
that row is present. `generation_id` is the primary key, the id is derived from the identity, and
there is no `UNIQUE` index over the six identity columns.

Two consequences follow, and they are the whole reason this slice is delicate:

```text
delete G          -> row gone
re-index C        -> probe finds nothing -> INSERT succeeds
```

- **A delete needs no rule change.** “One generation per identity” is already enforced only against
  a live row, so it becomes “one generation per identity at a time” the moment a delete exists. What
  is left is prose that reads as if deletion were impossible — two docstrings, two refusal/absence
  messages and two “could never be corrected” notes elsewhere; they are enumerated below.
- **The duplicate-write refusal must survive the slice.** It is the only thing stopping a
  disagreeing re-extraction from overwriting evidence that a Project or Goal is currently reading.
  Relaxing it, or replacing the probe with `INSERT OR REPLACE`, would turn a deletion feature into a
  silent evidence-overwrite feature.

## The guarantee deletion withdraws

`structural-record-store.ts` promises that “a consumer that pins a generation keeps reading the same
bytes”. Consumers pin **by `generationId`**, never by row. Known holders are the code graph
(`code-graph-evidence.ts`), the index handoff (`index-handoff.ts`), `loadStructuralEvidence`
(`StructuralEvidence.generationId`) and `reconcileDirtyPathHints`
(`DirtyPathReconciliation.generationId`) — and that list is examples, not a registry, because any
caller that stores a returned id is a holder the reference source must be able to report.

After a delete and a re-index, the same id serves a *different* extraction (`writtenAt` differs, and
the records differ whenever the extractor changed). A pinned graph, handoff or reconciliation
therefore silently becomes evidence about records it was never checked against.

That is accepted here, but it is the reason a delete must be guarded by a live reference check rather
than offered as a plain store operation: a pin is exactly the state the reference source is supposed
to report.

## The decision

One new port with a single method, and one guarded function.

### Delete port

The delete is **not** added to `StructuralRecordStore`. That port is handed to every consumer, so a
delete method there would be a public way to remove evidence while bypassing the reference check —
exactly what this slice exists to prevent. Instead the delete lives on one narrow port that only the
guarded function receives:

```ts
export interface StructuralGenerationDeletion {
  deleteGeneration(input: {
    repositoryId: string;
    generationId: string;
  }): Promise<Result<{ deleted: true }>>;
}
```

`StructuralRecordStore` keeps its current surface, and its `ponytail:` note is replaced by a sentence
saying why the delete is deliberately not part of it.

This is a type-surface narrowing, not an enforcement boundary, and the design says so rather than
claiming more:

- the guarded function receives the deletion port as an argument, so its caller necessarily holds a
  reference to that port and can call it directly. What the split buys is that the port is not handed
  to every consumer of the store, and that it is not reachable from `StructuralRecordStore`.
- `packages/storage/src/index.ts:49` wildcard-exports `structural-record-repository.ts`, whose
  adapter class is exported at line 171, so anything added to that file is public `@unified-mpc/storage`
  API. The implementation must therefore either keep the delete method off the exported adapter
  (a separate, unexported class wired at the composition root) or accept that the port is public.

The honest statement is “there is no delete on the port every consumer already holds”, not “there is
no public delete”.

- Scoped to `repositoryId`: `WHERE generation_id = ? AND repository_id = ?`. The only producer of
  delete candidates, `planStructuralGenerationRetention`, is repository-scoped, so a transposed or
  stale id from another repository must not be deletable — and the reference source cannot be relied
  on to catch it, since a source that answers `false` for everything is indistinguishable from an
  unreferenced repository.
- Refuses an unknown id rather than reporting success: a caller that deleted nothing has not cleaned
  anything, and silence would hide a wrong id.
- Deletes the generation row and its records in one transaction; `ON DELETE CASCADE` in the
  migration becomes the mechanism instead of an unused clause.
- The `writeGeneration` refusal keeps applying to a stored generation, and the port docstring says so
  alongside the new fact that a deleted identity may be written again.

### Guarded delete

```ts
deleteStructuralGeneration(input: {
  deletion: StructuralGenerationDeletion;
  references: StructuralReferenceSource;
  repositoryId: string;
  generationId: string;
}): Promise<Result<{ generationId: string }>>;
```

- **Re-asks** `isReferenced` at delete time. It never accepts a `StructuralRetentionPlan` as proof: a
  plan is a snapshot, and the reference may have appeared after it was taken.
- Applies the same answer shape rules slice 25 applies to a plan: the answer must be an object whose
  `ok` is a boolean, an `ok:false` answer must carry a real `AppError`, a throw becomes
  `INTERNAL_ERROR`, and an `ok:true` answer must carry a boolean `value`. A bare `true`/`false` is
  refused, not read as a truthy primitive.
- Refuses when the generation is referenced (`CONFLICT`, with the generation id in the message).
- Refuses an empty or non-string id before touching the store.

### Order of checks

Fixed, and stated because the outcomes differ:

```text
1. id shape            -> INVALID_INPUT        (no store call, no reference call)
2. reference source    -> INVALID_INPUT / INTERNAL_ERROR / the source's own error
3. reference answer    -> CONFLICT             (still referenced)
4. store delete        -> INVALID_INPUT        (unknown id in this repository)
```

The reference ask comes before the delete because the store offers no **repository-scoped** existence
read that could short-circuit it. `readRecords` and `readFingerprints` are id-scoped — an unknown id
returns `INVALID_INPUT` — but neither filters `repository_id`, so an id stored in a different
repository reads as present while the scoped delete would refuse it. The order still costs something
for an id the source cannot resolve: the caller sees the source's error rather than the unknown-id
refusal.

## Refusals

| case | verdict | why |
|---|---|---|
| `generationId` missing, empty, or not a string | `INVALID_INPUT` | the id is the whole target |
| the reference source is missing or malformed | `INVALID_INPUT`, before any store call | fail closed |
| the source throws | `INTERNAL_ERROR` | a throw is not an answer |
| the source answers a non-`Result`, or `ok:false` without a real `AppError` | `INVALID_INPUT` | a caller could not read `error.message` |
| the source answers a non-boolean `value` | `INVALID_INPUT` | a failed read is not “unreferenced” |
| the source returns a well-formed error | that error, unchanged | a failed read is not “unreferenced” |
| the generation is referenced | `CONFLICT` | the shared evidence is still in use |
| the generation is unknown in this repository | `INVALID_INPUT` | matches `readRecords`/`readFingerprints`/`validateGenerationId`; one code for “this id is not stored here” across read and delete |

## Honest limits

- **The guard is only as good as the source.** A source that answers `false` for everything lets
  every delete through, and nothing here can tell that apart from a genuinely unreferenced
  repository.
- **Check-then-delete is not atomic.** `isReferenced` and `deleteGeneration` are two ports with no
  shared transaction, so a Project or Goal that registers a reference between the answer and the row
  removal still loses the generation it just claimed. Re-asking narrows the window against a stale
  plan; it does not close it. Closing it needs a reference source that can pin or lease across the
  store call, which the port does not offer.
- **A reader holding a generation id in memory is not visible** to the source unless it declares
  itself. Deleting under a live reader is detectable only if that reader is a declared holder.
- **The delete is not idempotent, and the refusal does not say why.** A retry after a successful
  delete reports the same unknown-id refusal as a transposed, stale or cross-repository id, so a
  caller must not treat that refusal as “already deleted” on its own: doing so turns the wrong-id
  guard into a success. Retrying safely needs positive evidence the caller already holds — its own
  record that this id was deleted — or an outcome that distinguishes the two, which this port does
  not offer.
- **Deletion is permanent for the *evidence*, not for the commit.** The generation can be rebuilt by
  re-indexing, but a rebuild costs a full extraction, and anything that pinned the old id now reads a
  different extraction under the same id.
- **No tombstone and no delete receipt.** A per-delete audit trail belongs with the goal/receipt
  substrate, not here.
- **`truncated` plans remain possible**, so a caller that deletes everything a truncated plan lists
  still misses generations past the page. Deletion does not fix that ceiling.
- **Reads are not atomic with a delete, and their fail-closed comments stop being true.** Two windows
  exist. `loadStructuralEvidence` calls `readGeneration` and then `readRecords`, so a delete plus
  reindex between the two awaits yields one extraction's metadata with another extraction's records
  under one id. Across connections, `readRecords`/`readFingerprints` probe existence in `bound()` and
  read rows in a separate statement, so a delete committing between them returns `ok([])` for a
  generation that existed at the probe — precisely the empty-list-means-missing case
  `structural-evidence.ts` documents as an error. The slice does not close either window; it records
  them so an empty page is not read as proof.

## Docblocks this slice obliges the implementation to update

Eight places assert the invariant that deletion changes, not one:

- `packages/code-intelligence/src/structural-record-store.ts:17-19` — “an identity has exactly one
  stored generation — a second write is refused rather than merged”, and the pinning promise above.
- `packages/code-intelligence/src/structural-record-store.ts:124-127` — the `ponytail:` note saying
  the port has no delete method.
- `packages/code-intelligence/src/structural-record-store.ts:129` — “a re-write of the same identity
  is refused”, which is true only for a generation that is still stored.
- `packages/code-intelligence/src/structural-retention.ts:7-14` — “written once per identity and
  never deleted … the port still has no delete method”.
- `packages/storage/src/structural-record-repository.ts:277-282` — “an identity has exactly one
  generation and there is no delete”.
- `packages/storage/src/structural-record-repository.ts:326` — the refusal message “a generation is
  never rewritten”.
- `packages/code-intelligence/src/structural-index.ts:175-176` — an empty generation “could never” be
  corrected because “the identity is immutable and a rewrite is refused”; a deleted identity is
  writable again.
- `packages/storage/src/structural-record-repository.ts:391-392` — “an empty generation cannot exist …
  a page with no rows means the id is wrong”, which the delete-enabled read race above invalidates.

## Tests

Each guard fails when removed:

- a referenced generation is refused with `CONFLICT` and still readable afterwards;
- an id from another repository is refused, and the generation survives;
- an unknown id is refused with `INVALID_INPUT`, not reported as deleted;
- a missing or malformed source refuses before the store is called;
- a throwing source refuses and deletes nothing;
- a failed reference read deletes nothing;
- a non-boolean `value` and a bare boolean are refused;
- the duplicate-write refusal still holds for a generation that is stored.

Not covered by a test, because closing it needs a shared transaction the ports do not offer: a delete
committing between a read's existence probe and its row read. The slice records it as a limit instead
of pretending a test can pin it.

The one test that does not guard a branch, and is included as a statement of the contract rather
than as a mutation target, is the round trip: delete, then write the same identity again and read it
back. It only compiles once the delete port exists, so it cannot fail on the base commit; it proves
the store reaches the state this design claims.
