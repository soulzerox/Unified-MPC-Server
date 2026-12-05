# Code Intelligence slice 57: reference-aware structural retention sweep

## Problem

Issue #131 rollout criterion 14 asks for reference-aware cleanup. Slices 25 and 26 already answer
the two halves for one repository: `planStructuralGenerationRetention` names what a reference check
allows to go, and `deleteStructuralGeneration` removes one unreferenced generation after re-asking
the reference source at delete time. Neither function walks an installation, so the only way to
reclaim structural evidence today is an operator calling `code retention plan` and then
`code retention delete` once per generation, remembering every repository by hand. Nothing
prevents an installation from accumulating one generation per indexed commit for ever.

The missing piece is a bounded sweep: enumerate the repositories the store already knows, plan each
one with a keep window, and delete only the droppable candidates.

## Design

One new function in `packages/code-intelligence/src/structural-retention.ts`,
`sweepStructuralGenerationRetention`, plus one CLI command, `code retention sweep`.

- **No keep default.** `keep` is required and validated by the same `validateKeep` the single-repo
  plan uses. This slice does not invent a retention number; an operator or a scheduler supplies it.
- **Dry run is the default shape, apply is explicit.** The function takes `apply: boolean`, and the
  CLI requires exactly one of `--dry-run` or `--apply`, mirroring `index gc`. Without `apply` the
  sweep only plans.
- **The sweep does not delete what a plan already answered.** For every droppable generation it calls
  the existing `deleteStructuralGeneration`, so the reference check is taken again at delete time.
  A pin that appeared after the plan makes that deletion a refusal, not a lost read.
- **Bounded on both axes.** Repositories are read through `StructuralGenerationInventory` with one
  page of `STRUCTURAL_RETENTION_SWEEP_LIMIT` (2 000, the store's own read ceiling); generations are
  read per repository with the same limit through the existing plan. A full repository page sets
  `repositoryPageTruncated`, and a full generation page sets that repository's `truncated`, so the
  report never claims a completeness it did not observe.
- **Per-repository failures do not hide the rest.** A failed plan fails the whole sweep, because the
  caller cannot tell which repositories were inspected and which were not. A failed *delete* is
  recorded against its generation and the sweep continues, because the generation was already
  unreferenced when the plan looked and the remaining candidates are independent.
- **No scheduler change.** The command is the integration surface a janitor or timer calls. Wiring a
  timer is deliberately out of scope, and no default keep value is added anywhere.

## Report

`StructuralRetentionSweepReport` carries `keep`, `applied`, one entry per repository
(`repositoryId`, `kept`, `droppable`, `blocked`, `deleted`, `failures`, `truncated`) and
`repositoryPageTruncated`. `droppable` is the count the plan named, whether or not this pass applied
it; `deleted` is what actually succeeded.

## Non-goals

- No change to `planStructuralGenerationRetention` or `deleteStructuralGeneration` semantics.
- No new reference source: the wired source stays `structural_generation_references`.
- No admission control for indexing runs (#131 rollout item 13).
- No automatic retention value, timer, or config key.
