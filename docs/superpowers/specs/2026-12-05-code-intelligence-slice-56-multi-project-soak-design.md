# Code Intelligence slice 56: multi-project, multi-goal structural soak

## Problem

Issue #131 acceptance criterion 17 asks for "multi-project/multi-goal stress tests" that
demonstrate bounded memory and high immutable-data reuse. Today every storage test exercises one
repository at a time and one holder at a time: immutability is checked by a duplicate write, pins by
one capability read, retention by one plan. Nothing proves the properties together at the scale the
criterion names, so a regression that made reads leak pins, made retention drop a goal's base
evidence, or made an inventory page unbounded would still pass.

## Design

One deterministic soak test in `packages/storage/src/structural-soak.test.ts`, against in-memory
SQLite, with no new production code:

- **Fixture:** six repositories, four generations each, thirty-two records per generation.
  Repository 0's base generation is pinned by three `goal` holders, one of which acquires twice;
  repository 1's base is pinned by one goal for the retention proof.
- **Immutability:** writing an identical identity a second time is refused and leaves the
  generation count unchanged. Reuse is the generation row being shared, not copied per goal.
- **Pin semantics:** one holder's second acquire increments its pin count without adding a row;
  the generation stays referenced until the last release.
- **Bounded reads:** generation, repository and inventory pages never return more rows than the
  requested bound, and an evidence read whose generation exceeds its limit is refused (never
  silently truncated to a page that looks whole). A generation small enough to fit the bound is
  still returned in full, as the test's 32-record read at `limit = RECORDS` shows.
- **Reference-aware retention:** with `keep: 2` over four generations, the plan keeps the two newest,
  marks the pinned oldest `blocked` and only the unpinned one `droppable`; deleting the pinned
  generation is refused until its last pin is released, then succeeds.
- **Bounded state, not RSS:** after the soak the generation rows are the 24 written minus the two
  the retention proof deletes (22), the reference row count is zero once every pin is released,
  and all reader pins are gone. Asserting those counts is deterministic; a heap-delta assertion on
  a shared CI host is not, so this test never measures RSS.

The test carries an explicit 30 s budget, like the existing web stress suites, because the merge
profile runs workspace suites in parallel.

## Non-goals

- No process-memory assertion and no timing assertion; both are host-dependent.
- No HTTP, CLI or MCP surface: this pins the storage and retention guarantees those surfaces consume.
- No new production behavior; if a proof fails it is a real regression, not a missing feature.
