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
  a live row, so it becomes “one generation per identity at a time” the moment a delete exists. The
  docstring and refusal message are the only things that read as if deletion were impossible.
- **The duplicate-write refusal must survive the slice.** It is the only thing stopping a
  disagreeing re-extraction from overwriting evidence that a Project or Goal is currently reading.
  Relaxing it, or replacing the probe with `INSERT OR REPLACE`, would turn a deletion feature into a
  silent evidence-overwrite feature.

## The guarantee deletion withdraws

`structural-record-store.ts` promises that “a consumer that pins a generation keeps reading the same
bytes”. Consumers pin **by `generationId`** — the code graph and the index handoff both hold ids, not
rows. After a delete and a re-index, the same id serves a *different* extraction (`writtenAt` differs,
and the records differ whenever the extractor changed). A pinned graph or handoff therefore silently
becomes evidence about records it was never checked against.

That is accepted here, but it is the reason a delete must be guarded by a live reference check rather
than offered as a plain store operation: a pin is exactly the state the reference source is supposed
to report.

## The decision

One port method and one guarded function.

### Store port

```ts
deleteGeneration(input: {
  repositoryId: string;
  generationId: string;
}): Promise<Result<{ deleted: true }>>;
```

- Scoped to `repositoryId`: `WHERE generation_id = ? AND repository_id = ?`. The only producer of
  delete candidates, `planStructuralGenerationRetention`, is repository-scoped, so a transposed or
  stale id from another repository must not be deletable — and the reference source cannot be relied
  on to catch it, since a source that answers `false` for everything is indistinguishable from an
  unreferenced repository.
- Refuses an unknown id rather than reporting success: a caller that deleted nothing has not cleaned
  anything, and silence would hide a wrong id.
- Deletes the generation row and its records in one transaction; `ON DELETE CASCADE` in the
  migration becomes the mechanism instead of an unused clause.
- The `ponytail:` note on the port is replaced by a sentence stating that the duplicate-write refusal
  applies to a stored generation, and that a deleted identity may be written again.

### Guarded delete

```ts
deleteStructuralGeneration(input: {
  store: StructuralRecordStore;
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

The reference ask comes before the delete because the store offers no id-scoped existence read that
could short-circuit it (`readGeneration` takes an identity; `readRecords` on an unknown id returns
`INVALID_INPUT`, not a hit or miss). The cost is recorded below: for an id the source cannot resolve,
the caller sees the source's error rather than the unknown-id refusal.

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
- **Check-then-delete is not atomic.** `isReferenced` and the store delete are two ports with no
  shared transaction, so a Project or Goal that registers a reference between the answer and the row
  removal still loses the generation it just claimed. Re-asking narrows the window against a stale
  plan; it does not close it. Closing it needs a reference source that can pin or lease across the
  store call, which the port does not offer.
- **A reader holding a generation id in memory is not visible** to the source unless it declares
  itself. Deleting under a live reader is detectable only if that reader is a declared holder.
- **A retry after a successful delete reports the unknown-id refusal.** The delete is therefore not
  idempotent, and a caller acting on a snapshot plan (or one whose response was lost) must read that
  refusal as “already deleted” rather than as a failure.
- **Deletion is permanent for the *evidence*, not for the commit.** The generation can be rebuilt by
  re-indexing, but a rebuild costs a full extraction, and anything that pinned the old id now reads a
  different extraction under the same id.
- **No tombstone and no delete receipt.** A per-delete audit trail belongs with the goal/receipt
  substrate, not here.
- **`truncated` plans remain possible**, so a caller that deletes everything a truncated plan lists
  still misses generations past the page. Deletion does not fix that ceiling.

## Docblocks this slice obliges the implementation to update

Four places assert the invariant that deletion changes, not one:

- `packages/code-intelligence/src/structural-record-store.ts:17-19` — “an identity has exactly one
  stored generation — a second write is refused rather than merged”, and the pinning promise above.
- `packages/code-intelligence/src/structural-record-store.ts:124-127` — the `ponytail:` note saying
  the port has no delete method.
- `packages/code-intelligence/src/structural-retention.ts:7-14` — “written once per identity and
  never deleted … the port still has no delete method”.
- `packages/storage/src/structural-record-repository.ts:277-282` — “an identity has exactly one
  generation and there is no delete”.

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

The one test that does not guard a branch, and is included as a statement of the contract rather
than as a mutation target, is the round trip: delete, then write the same identity again and read it
back. It only compiles once the delete port exists, so it cannot fail on the base commit; it proves
the store reaches the state this design claims.
