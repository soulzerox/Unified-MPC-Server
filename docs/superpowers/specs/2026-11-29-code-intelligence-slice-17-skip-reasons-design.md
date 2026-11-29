# Slice 17 — why a file was skipped

Issue: #131 §16 (second half). Parent: `docs/superpowers/specs/2026-11-29-code-intelligence-issue-131-design.md`.

## The hole this closes

Slice 14 stored the skipped paths, so a stored generation could say *that* it was incomplete.
It could not say *why*: "the code is in a language this subsystem does not read" and "the file
is larger than the ceiling" read the same to a consumer deciding whether to trust coverage.
Slice 16 then added a second skip source, which made the ambiguity worse.

## Contract

```text
STRUCTURAL_SKIP_REASONS = ['unsupported-extension', 'oversize']

StructuralGeneration.skippedReasons?: Record<path, reason>
WriteStructuralGenerationInput.skippedReasons?: Record<path, reason>
```

- **Closed set.** A reason is evidence, so it cannot be free text a caller invents. Two
  reasons exist because two gates exist.
- **Reasons explain paths.** Every key must appear in `skippedPaths`, on write and on read. A
  reason for a file that was indexed is a contradiction the store refuses, not a detail it
  drops.
- **`undefined` ≠ `{}`.** Absent means "not recorded", the same convention `skippedPaths` uses:
  a generation written before the column has no answer. An empty object is the recorded answer
  that the skipped paths carry no reason this build can name. Because reasons annotate a list,
  `{}` is always stored beside a `skippedPaths` — an empty list when nothing was skipped —
  and the store refuses reasons with no list to explain.
- **Truncation follows the path.** The stored list is capped at `MAX_STORED_SKIPPED_PATHS`
  (2 000), so a reason for a path the cap dropped is dropped with it — a reason that outlived
  its path would explain nothing.
- **Not stored: unreadable, not a regular file, not UTF-8, containment escape.** Those are
  still whole-generation refusals, because the extractor cannot produce a record for them.
  A *parse* failure is different: the extractor does produce a record and marks it with
  `parseError`, so it is neither a skip nor a reason yet — naming it is a later slice that
  changes extraction, not storage.

## Where the reasons come from

| source | reason |
|---|---|
| `discoverStructuralFiles` (extension gate) | `unsupported-extension` |
| `applyStructuralSizeGate` | `oversize` |

`buildStructuralGeneration` merges both maps, then keeps only the entries whose path is in the
merged skip list, so a caller's stale map cannot smuggle a reason for an indexed file past the
store's validation. The all-oversized refusal uses the same filter: it answers the same question
as the success path, so a reason for a path it does not name as skipped must not appear there
either. The filter is a `Set` lookup, because the skip list is tree-sized rather than
answer-sized.

## Storage

Migration `054` adds one nullable column, `skipped_reasons TEXT`, holding a JSON object keyed
by path. `STRUCTURAL_RECORD_SCHEMA_VERSION` stays `1`: the field is additive, and a reader that
predates it ignores the column the same way it ignores any column it does not select.

Reads refuse a malformed row instead of repairing it: not JSON, not an object, reasons with no
skipped-path list beside them, a reason for a path the row does not list as skipped, or a reason
this build does not understand. The row is immutable, so a reader that "fixed" it would answer
from evidence nobody wrote. Each of those refusals is pinned by a test that writes the row
directly, since the write path refuses to create them.

The reader has no separate count ceiling for reasons, because it cannot need one: every key must
be in the stored skip list, and that list is already refused above
`MAX_STORED_SKIPPED_PATHS`.
