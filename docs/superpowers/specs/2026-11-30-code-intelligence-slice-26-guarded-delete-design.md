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
  is left is prose that reads as if deletion were impossible, spread across `code-intelligence`,
  `storage` and `capabilities`; the section below turns finding it into a command instead of a list.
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

After a delete and a re-index, the same id serves a *different* extraction (`writtenAt` differs, the
records differ whenever the extractor changed, and `schema_version` differs whenever the rebuild ran
on a newer build, which makes “a generation is immutable, so its schema version is too” false). One
read is now consistent with itself — the version check and the row read share one snapshot — but two
reads of the same id can still straddle the delete, which is the consumer-level window recorded under
honest limits below. A consumer pinned to the id on the older build
gets a hard `INVALID_INPUT` instead of the bytes it pinned — fail closed, but new behaviour. A pinned graph, handoff or reconciliation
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
- Refuses an empty or non-string `generationId` **or** `repositoryId` before touching the store or the
  reference source.

### Order of checks

Fixed, and stated because the outcomes differ:

```text
1. id shape            -> INVALID_INPUT        (no store call, no reference call)
   (both `generationId` and `repositoryId`)
2. reference source    -> INVALID_INPUT / INTERNAL_ERROR / the source's own error
3. reference answer    -> CONFLICT             (still referenced)
4. store delete        -> INVALID_INPUT        (unknown id in this repository)
```

The reference ask comes before the delete even though an existence read exists. `readGeneration`
*is* repository-scoped in effect — it looks up `structuralGenerationId(identity)`, and that hash
covers `repository_id`, so it can only find a row in the caller's repository — and `listGenerations`
is repository-scoped too. What does not exist is a read keyed by `(repositoryId, generationId)`
alone, because the identity-to-id mapping is a one-way hash, so short-circuiting would mean taking
the six-field identity instead of the pair.

That is a real alternative, and this design does not take it: the delete stays keyed by
`(repositoryId, generationId)` because those are what the retention plan and its `droppable` rows
carry. The price is the one already stated — for an id the source cannot resolve, the caller sees the
source's error rather than the unknown-id refusal.

## Refusals

| case | verdict | why |
|---|---|---|
| `generationId` missing, empty, or not a string | `INVALID_INPUT` | the id is the whole target |
| `repositoryId` missing, empty, or not a string | `INVALID_INPUT`, before any store or reference call | slice 25 refuses an empty `repositoryId` the same way. Without it, a scope bug reaches `WHERE … repository_id = ?`, where it reports as “not stored” (a wrong-id verdict) or surfaces as `INTERNAL_ERROR` from the driver |
| the reference source is missing or malformed | `INVALID_INPUT`, before any store call | fail closed |
| the source throws | `INTERNAL_ERROR` | a throw is not an answer |
| the source answers a non-`Result`, or `ok:false` without a real `AppError` | `INVALID_INPUT` | a caller could not read `error.message` |
| the source answers a non-boolean `value` | `INVALID_INPUT` | a failed read is not “unreferenced” |
| the source returns a well-formed error | that error, unchanged | a failed read is not “unreferenced” |
| the generation is referenced | `CONFLICT` | the shared evidence is still in use |
| the generation is unknown in this repository | `INVALID_INPUT` | matches the existence probe `bound()` already runs in `readRecords`/`readFingerprints` (“is not stored”), so read and delete agree on one code. `validateGenerationId` is *not* the source of this verdict: it only rejects a missing, empty or non-string id, with its own message |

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
  remain inside `loadStructuralEvidence`, which makes up to three store reads — `readGeneration`, the
  2000-file page, and a keyset probe
  (`readRecords({ generationId, afterPath: cursor, limit: 1 })`):
  - between `readGeneration` and the page read, the metadata and the records can come from different
    extractions under one id;
  - between the page read and the probe, the probe can read the *replacement* extraction's rows past
    the old cursor. If the replacement has no path after the cursor the probe answers `ok([])`, and
    the caller receives the old 2000 rows as a complete generation with no truncation warning —
    precisely the short-answer-mistaken-for-complete failure the module refuses elsewhere.

  A third window lived in the adapter: `readRecords`/`readFingerprints` probed existence and schema
  version in `bound()` and read rows in a separate statement. It is **closed** — both statements run
  inside one `BEGIN DEFERRED` (`inReadSnapshot`), so the version that was validated belongs to the
  rows that come back. While it was open, a delete plus reindex of the same identity committing
  between the two could answer `ok([])` for a generation that existed at the probe, or return the
  *replacement* extraction's rows while the schema version was validated against the old row
  (`parseRecord` checks only that `path` and `fingerprint` are strings, so a build read another
  build's payload under the pinned id — a silent misread, not a refusal).

  The adapter-level window is closed and neither consumer-level one is: `loadStructuralEvidence`
  still reads metadata, a page and a probe in three separate snapshots, so the page and the probe can
  come from different extractions. The adapter owns its snapshot and the port offers no way to join a
  caller-owned transaction, so closing these two needs a savepoint-capable read (or a port that
  accepts one) rather than wrapping three reads in one outer `BEGIN`. They are recorded so an empty
  page is not read as proof of absence, and so nobody assumes a version check made in one read
  validates rows read in another.

## Docblocks this slice obliges the implementation to update

The obligation is a procedure, not a count: **every comment that calls a generation immutable,
never rewritten, never deleted, or says a mistake “could never” be corrected is wrong after this
slice and must be re-read and rewritten.** A closed list is the wrong shape for that, because the
words are spread across the packages and a number invites exactly the omission three review rounds
found. The implementation should run, and the review should re-run:

```sh
grep -rnE 'immutable|never rewritten|never deleted|no delete|deletion method|re-write|'\
'could never|cannot correct|one generation|second write|exactly one|empty generation' \
  packages/code-intelligence/src packages/storage/src packages/capabilities/src \
  | grep -v '\.test\.'
```

The line numbers in the list below cite the slice's base commit (`febc432e`), not whatever head the
implementation runs on: the same anchor points move every time this slice's own changes land, so an
entry is located by its quoted sentence. That returns more hits than there are obligations — several
are about manifests and merge
reconciliation and are untouched by this slice. The test is whether the sentence
would become false if a pinned id could be replaced; only those need rewriting. The hits that fail
that test are:

- `packages/code-intelligence/src/structural-record-store.ts:17-19` — “an identity has exactly one
  stored generation — a second write is refused rather than merged”, and the pinning promise above.
- `packages/code-intelligence/src/structural-record-store.ts:124-127` — the `ponytail:` note saying
  the port has no delete method.
- `packages/code-intelligence/src/structural-record-store.ts:129` — “a re-write of the same identity
  is refused”, which is true only for a generation that is still stored.
- `packages/code-intelligence/src/structural-record-store.ts:106` — “the order is immutable here, so
  ‘after this path’ is the whole cursor”. Easy to miss because it is about paging, not deletion: a
  keyset cursor is stable only while the rows under an id are stable, and the second read window
  above is exactly where they are not.
- `packages/code-intelligence/src/structural-retention.ts:7-14` — “written once per identity and
  never deleted … the port still has no delete method”.
- `packages/storage/src/structural-record-repository.ts:277-282` — “an identity has exactly one
  generation and there is no delete, so accepting an empty extraction would forbid the real one
  forever”. The refusal **stays**; its stated reason does not. The replacement reason is that a
  zero-record generation is evidence of nothing, and storing one would also make a live-but-empty
  generation indistinguishable from a deleted one in the read path above.
- `packages/storage/src/structural-record-repository.ts:326` — the refusal message “a generation is
  never rewritten”.
- `packages/code-intelligence/src/structural-index.ts:175-176` — an empty generation “could never” be
  corrected because “the identity is immutable and a rewrite is refused”; a deleted identity is
  writable again.
- `packages/storage/src/structural-record-repository.ts:391-392` — “an empty generation cannot exist …
  a page with no rows means the id is wrong”, which the delete-enabled read race above invalidates.
- `packages/code-intelligence/src/structural-diff.ts:10` — “identity-addressed and immutable, so
  ‘what changed’ is a comparison of two stored answers”; after a delete and reindex the same id can
  be two different answers.
- `packages/code-intelligence/src/structural-index.ts:29` and `:277` — “the store is
  identity-addressed and immutable” and “the store cannot correct an immutable generation”;
  delete plus reindex is exactly that correction.
- ~~`packages/storage/src/structural-record-repository.ts:399-400` — “a generation is immutable, so
  its schema version is too”~~ — **done**: a reindex by a newer build rewrites the version under the
  same id, and the comment now says the version is sampled inside the read snapshot.
- `packages/code-intelligence/src/structural-query.ts:16` — “one immutable extraction”.
- `packages/capabilities/src/code-intelligence-capability.ts:65-67` — “a query pins an immutable
  generation, so there is no worker generation to fence”, which is the whole justification for
  `generationFenced: false` in a `recyclable: true` lane and is the most load-bearing of these.

The last one is why the procedure matters more than the list: that comment justifies a fencing
decision, and it stops holding the moment a pinned id can be replaced.

## Tests

Each guard fails when removed:

- a referenced generation is refused with `CONFLICT` and still readable afterwards;
- an id from another repository is refused, and the generation survives;
- an unknown id is refused with `INVALID_INPUT`, not reported as deleted;
- a missing or malformed source refuses before the store is called;
- a throwing source refuses and deletes nothing;
- a failed reference read deletes nothing **and returns that exact `AppError`** (`toBe`, not
  `toMatchObject`), including when the id is unknown or belongs to another repository — otherwise an
  implementation that swapped in a fresh `INTERNAL_ERROR` would pass every other listed test and the
  “source error beats the unknown-id refusal” order would be unpinned;
- a non-boolean `value` and a bare boolean are refused;
- the duplicate-write refusal still holds for a generation that is stored;
- a malformed or empty `generationId`/`repositoryId` is refused **before either port is called**:
  the reference source must not be asked, so a fake that records its calls stays empty. Without this,
  an implementation that asks `isReferenced` first and validates afterwards passes every other test
  while answering the source's `CONFLICT` or error for an id it should have refused.

A delete committing between a read's existence probe and its row read is closed by the adapter's
snapshot, and the test pins that the snapshot is always closed — a read that returns early must not
strand the shared connection. It cannot pin atomicity itself: nothing in the test writes between the
two statements, so it exercises the close and not the isolation. Pinning the isolation needs a second
process holding the same file open and a hook between the statements, which is a different test than
this one. The remaining two windows are consumer-level and need a savepoint-capable read the ports do
not offer.

The one test that does not guard a branch, and is included as a statement of the contract rather
than as a mutation target, is the round trip: delete, then write the same identity again and read it
back. It only compiles once the delete port exists, so it cannot fail on the base commit; it proves
the store reaches the state this design claims.
