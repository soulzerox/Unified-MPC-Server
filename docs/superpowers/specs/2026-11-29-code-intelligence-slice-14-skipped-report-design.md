# Code Intelligence slice 14 — the generation remembers what it did not read

Status: implemented as `skipped_paths` / `skipped_truncated` on
`structural_record_generations`, surfaced through `StructuralGeneration` and
`StructuralEvidence`.
Issue: #131 (rollout item 4 glue + §16 "unsupported language" honesty).

## The problem

Slice 7's discovery learned to name the files it left out (`skippedPaths`), and slice 8's
evidence read turns a stored generation into records a query can answer from. The two
never met: the skip report existed only in the call that indexed the tree, so a consumer
reading stored evidence could not tell

```text
this tree is fully covered          (nothing was skipped)
this code is in a language we skip  (everything was skipped)
```

apart, even though that distinction is exactly what #131 §16 asks for.

## The decision

Store the report with the generation it describes, in the same row.

```sql
ALTER TABLE structural_record_generations ADD COLUMN skipped_paths TEXT;              -- JSON array
ALTER TABLE structural_record_generations ADD COLUMN skipped_truncated INTEGER NOT NULL DEFAULT 0;
```

`skipped_paths` is **nullable** because a generation written before this migration has no
answer. NULL means "not recorded"; `[]` means "recorded: nothing was skipped". Collapsing
those two would make an old generation look fully covered, which is the failure this slice
exists to remove.

The list is bounded by `MAX_STORED_SKIPPED_PATHS` (2 000). Past it the generation stores the
first 2 000 paths and sets `skipped_truncated`, so the list is never presented as complete
when it is not. Reads enforce the same ceiling and refuse a longer stored list: this writer
cannot produce one, so it is not a row this code wrote.

The stored list is **code-unit sorted by the store**, not by the caller. Sorting there is
what makes the cap well-defined: the kept prefix must not depend on the order discovery
happened to emit, or two callers indexing the same tree could keep different skipped files.
Reads normalize the order as well, so a generation written before the store sorted still
reads back in the documented order — the set is the information, the order is presentation,
and the row itself is never rewritten.

## Contract

```text
WriteStructuralGenerationInput { identity, records, skippedPaths? }
  skippedPaths undefined  -> column NULL, generation has no skippedPaths field
  skippedPaths []         -> column '[]',  generation has skippedPaths: []
  skippedPaths [...n]     -> column JSON,  skippedTruncated: n > 2000

StructuralGeneration { ..., skippedPaths?, skippedTruncated? }
StructuralEvidence   { generationId, records, skippedPaths?, skippedTruncated? }
```

Refusals, all `INVALID_INPUT`:

- a skipped path that is absolute, empty, or has an empty/`.`/`..` segment — same rule as
  a record path;
- the same skipped path twice;
- a path that is both a record and a skipped file in one generation;
- a stored list that is not JSON, not an array of strings, or longer than
  `MAX_STORED_SKIPPED_PATHS` — refused on read, never repaired, because the row is immutable.

`loadStructuralEvidence` carries the stored pair on every answer, including a scoped
`paths` read: a caller asking about one file still learns whether the generation as a
whole was complete.

## Non-goals and known edges

- **No paged read of the skipped list.** The cap makes a single JSON column honest for now;
  a generation that skips more than 2 000 files says so instead of paging.
- **Skipped paths are not queryable.** They are a coverage report, not records: no
  symbols, no fingerprints, nothing to answer about.
- **Old generations stay silent.** Nothing backfills `skipped_paths`; a reader that finds
  no field must say "not recorded", not "nothing skipped".
- **Cleanup is still unimplemented.** This slice makes the report durable; it does not add
  deletion (#131 §13, #80).
