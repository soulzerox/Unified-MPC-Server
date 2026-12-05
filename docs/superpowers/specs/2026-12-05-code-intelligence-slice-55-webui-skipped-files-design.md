# Code Intelligence slice 55: the WebUI names what the newest generation skipped

## Problem

Slice 54 gave the dashboard a per-repository generation inventory, but it shows only freshness and
counts. Issue #131 §14 also lists "skipped/unsupported files with explicit reasons" as a view the
WebUI should offer, and slice 54 deliberately deferred it. The data already exists: a generation
stores `skippedPaths`, `skippedTruncated` and `skippedReasons` (slices 14 and 17), and
`unified-mpc code status` prints the count. An operator looking at the dashboard still cannot tell
whether a repository's newest generation covered every file, which files were left out, or why.

## Design

Extend the existing read-only projection rather than add a surface. `StructuralRepositoryLatestGeneration`
gains three optional fields:

```text
skippedCount?      number      // length of the stored skipped list
skippedTruncated?  boolean     // that list was capped, so the count is a floor
skippedReasons?    Partial<Record<StructuralSkipReason, number>>  // count per reason, from the stored list
```

Absent stays absent: a generation written before coverage recording has no skipped answer, which is
different from the recorded answer that nothing was skipped (`skippedCount: 0`). A reason map is
present only when the row recorded reasons, and it is derived from the same capped path list, so
`skippedTruncated` qualifies both the count and the breakdown. The map is sparse on purpose: the
write contract allows a reason for only some skipped paths, so a path without a reason adds to the
count but no kind, and a missing key means "none", never zero.

The inventory query joins the newest generation's `skipped_paths`, `skipped_truncated` and
`skipped_reasons` columns, rejoining only each repository's newest row, so the 15 s poll does not
read skip JSON for every generation in the ranking. Parsing reuses the store's existing `parseStoredSkipped` /
`parseStoredReasons`, narrowed to the columns they actually read, so a malformed row fails the
inventory exactly as `listGenerations` fails: it is a store failure, never a silently clean card.
Reason values are already restricted to `STRUCTURAL_SKIP_REASONS` on write, so the summary cannot
invent a reason this build does not know.

### Card

The newest-generation line of the **Structural Generations** card appends one suffix:

- `skipped 12 (truncated) [oversize=3, unsupported-extension=9]` when coverage was recorded;
- `skipped 0` when the generation recorded that nothing was skipped;
- nothing at all when the generation never recorded coverage.

Reason counts are planned from the stored list, not from a full-store aggregate, because a skip is
a property of one generation and summing across generations would double-count files re-indexed
later. The suffix is short by design: the card names kinds, not paths. The `code index` report
remains the place to see the paths.

No new endpoint, no new probe, no CLI change, no MCP change: `/api/structural-status` already
carries the snapshot.

## Tests

- Storage inventory test: a newest generation with paths, reasons and a truncation flag returns the
  count, the flag and per-reason counts; a generation with recorded empty coverage returns
  `skippedCount: 0`; a row with no skipped columns omits all three; a generation older than the
  newest does not contribute its skips.
- Malformed skipped columns fail the inventory instead of yielding a clean repository.
- Web view test: the card prints the suffix, the zero case and no suffix when absent.
- CLI probe test: the probe forwards the skipped summary unchanged (it is a projection, not a
  transform).

## Non-goals

- No skipped path list in the card; the card is a glance, and paths belong to the CLI report.
- No aggregate across generations or repositories.
- No new skip reason taxonomy; the store's closed set remains the authority.
