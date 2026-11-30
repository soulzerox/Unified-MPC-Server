# Slice 26 — guarded generation deletion (#131 acceptance criterion)

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

Slice 25 made the *plan* reference-aware. This slice is the deletion half, and it is the first
slice in the subsystem that removes stored evidence.

## The problem

A generation is written once per identity and a re-write of the same identity is refused, because
the store cannot tell a retry from a disagreeing re-extraction. That rule is what makes deletion
dangerous in a way the retention plan does not show:

```text
commit C indexed      -> generation G stored
delete G              -> C has no generation
re-index C            -> writeGeneration(identity of C) is REFUSED
```

Deleting a generation for a commit the caller may check out again leaves that commit permanently
unindexable. A delete API must therefore either (a) allow a re-write after a delete, or (b) refuse
to delete a generation whose identity could be requested again. This slice chooses (a) and states
it: the “one generation per identity, never rewritten” rule becomes “one generation per identity
at a time”.

## The decision

Two changes, one port method and one guarded function.

### Store port

```ts
deleteGeneration(input: { generationId: string }): Promise<Result<{ deleted: true }>>;
```

- Refuses an unknown `generationId` (`FILE_NOT_FOUND`) rather than reporting success: a caller
  that deleted nothing has not cleaned anything, and silence would hide a wrong id.
- Deletes the generation row and its records in one transaction; `ON DELETE CASCADE` in the
  migration becomes the mechanism instead of an unused clause.
- After a delete, `writeGeneration` for that identity succeeds again. The `ponytail:` note on the
  port is replaced by that sentence.

### Guarded delete

```ts
deleteStructuralGeneration(input: {
  store: StructuralRecordStore;
  references: StructuralReferenceSource;
  generationId: string;
}): Promise<Result<{ generationId: string }>>;
```

- **Re-asks** `isReferenced` at delete time. It never accepts a `StructuralRetentionPlan` as
  proof: a plan is a snapshot, and the reference may have appeared after it was taken.
- Refuses when the reference source errors or answers anything but a boolean — the same
  shape rules slice 25 applies to a plan, because a failed read is not “unreferenced”.
- Refuses when the generation is referenced (`CONFLICT`, with the generation id in the message).
- Refuses an empty or non-string id before touching the store.

## Refusals

| case | verdict | why |
|---|---|---|
| `generationId` missing, empty, or not a string | `INVALID_INPUT` | the id is the whole target |
| the reference source is missing or malformed | `INVALID_INPUT`, before any store call | fail closed |
| the source errors, throws, or answers a non-boolean | that error / `INTERNAL_ERROR` / `INVALID_INPUT` | a failed read is not “unreferenced” |
| the generation is referenced | `CONFLICT` | the shared evidence is still in use |
| the generation is unknown | `FILE_NOT_FOUND` | a delete that deleted nothing is not a success |

## Honest limits

- The guard is only as good as the source. A source that answers `false` for everything lets every
  delete through, and nothing here can tell that apart from a genuinely unreferenced repository.
- A reader holding a generation id in memory is not visible to the source unless it declares
  itself. Deleting under a live reader is detectable only if that reader is a declared holder.
- Deletion is permanent for the *evidence*, not for the commit: the generation can be rebuilt by
  re-indexing, which is why the re-write rule has to change in the same slice. Rebuild costs a
  full extraction, so a delete is still expensive to undo.
- No tombstone and no delete receipt: the merge evidence of *this repository* is unrelated, and a
  per-delete audit trail belongs with the goal/receipt substrate, not here.
- `truncated` plans remain possible, so a caller that deletes everything a truncated plan lists
  still misses generations past the page. Deletion does not fix that ceiling.

## Tests

Each guard fails when removed: a referenced generation is refused and survives; an unknown id is
refused; a malformed or throwing source refuses before the store is called; a deleted generation
can be written again for the same identity; records are gone with the generation; a failed
reference read deletes nothing.
