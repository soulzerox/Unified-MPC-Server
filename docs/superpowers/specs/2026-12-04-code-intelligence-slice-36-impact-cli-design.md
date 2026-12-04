# Code Intelligence slice 36 — impact reaches the CLI

## Goal

Rollout item 9 of #131 is diff-aware blast radius. The package already answers both
halves — `diffStructuralGenerations` names the changed paths of two stored
generations and `impactOf` answers what those paths touch — but nothing outside the
package's own tests had ever called them. This slice gives them one production
caller, `unified-mpc code impact`, so the pre-edit question can be asked of the
evidence instead of by hand.

## Non-goals

- No MCP tool. `code_query` stays the only structural MCP read until an impact tool
  has its own contract, docs and mutation-policy entry.
- No transitive closure, no ranking, no depth. The stored evidence carries symbols
  and un-resolved import specifiers, so the answer stays `imports-only` and says so.
- No new storage API. Both sides come from the existing bounded whole-generation
  read.

## Design

`code impact --base <ref> [--ref <head>] [--limit <n>] [--path <root>] [--json]`.

1. Resolve both refs to canonical identities with the same helper the query path
   uses. Each side must be promoted and stored; there is no "newest" fallback.
2. Read each generation whole via `readEvidence({ identity, limit: 2 000 })`. The
   store already refuses a page that has a row past its cursor, so a generation
   over the ceiling refuses here instead of diffing a prefix.
3. `diffStructuralGenerations(base.records, head.records, { limit })` yields the
   change set; `changedPathsOf` feeds `impactOf(head.records, …)`.
4. An empty change set is a valid answer (`targets: []`) and is returned without
   asking `impactOf`, which refuses an empty path list.

`--limit` bounds the changed-path list, each target's symbols and each target's
dependents, matching `impactOf`'s per-list bound.

## Honest limits

- A generation holding more than 2 000 files cannot be compared; the store's
  `holds more than N files` refusal is surfaced verbatim.
- `missingPaths` names changed paths the head generation does not carry (removed
  files), so a partial target list cannot read as complete.
- `basis` is printed on every answer: this is not a caller graph.

## Tests

- Parse and format units: a base ref is required, the limit is bounded, and the
  formatter prints changes, basis, truncation, missing paths and unparsed files.
- End-to-end: two commits promoted as `refs/heads/base` and `refs/heads/main`, both
  indexed, then `code impact` reports exactly one modified path (`a.ts`), its two
  symbols in source order, and `b.ts` as an `imports-only` dependent.
