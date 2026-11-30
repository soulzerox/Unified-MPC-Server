# Slice 27 — one snapshot for a structural evidence read

**Criterion:** §13's shared-evidence rule, read side. Slice 26 recorded two consumer-level read
windows as honest limits of the delete. This slice closes them.

## What the consumer does today

`loadStructuralEvidence` (`packages/code-intelligence/src/structural-evidence.ts:63`) makes up to
three store calls, each its own snapshot:

```text
readGeneration(identity)                 -> generation id + skipped coverage
readRecords({ generationId, limit: 2000 })          -> page
readRecords({ generationId, afterPath, limit: 1 })  -> probe: is there a row after the cursor?
```

The third call exists only to answer "is the page complete?" without reading the rest. Slice 26's
design records what that costs:

- the page and the probe can come from two different extractions under one id, so the probe can read
  the *replacement* extraction's rows past the old cursor;
- if the replacement has no path after the cursor the probe answers `ok([])`, and the caller gets
  2000 rows as a complete generation with no truncation warning — the short-answer-mistaken-for-
  complete failure this subsystem refuses everywhere else.

A delete is what makes the two snapshots disagree. `readRecords`/`readFingerprints` already share
one snapshot internally (`#1083`); the windows are *between* calls, which no amount of work inside
`readRecords` can close.

## The decision

**One port method answers the whole bounded evidence read, from one snapshot.**

```ts
/** The bounded read the subsystem actually makes: coverage plus at most `limit` records. */
readEvidence(input: ReadStructuralEvidenceInput): Promise<Result<StructuralEvidenceSlice>>;

export interface ReadStructuralEvidenceInput {
  readonly identity: CanonicalSourceIdentity;
  /** Exactly these paths, or a keyed page when omitted. */
  readonly paths?: readonly string[];
  /**
   * The page ceiling. Required when `paths` is omitted and not consulted when it is present:
   * a `paths` request is bounded by `MAX_EVIDENCE_FILES` instead, at the caller.
   */
  readonly limit?: number;
}

export interface StructuralEvidenceSlice {
  readonly generation: StructuralGeneration;
  readonly records: readonly SourceStructuralRecord[];
}
```

There is no `more` flag and no partial answer. The adapter answers all of it inside one
`BEGIN DEFERRED`: identity → id, the generation row, the page, and — only when the page is full —
the keyset probe. If the probe finds a row past the ceiling the call refuses, exactly as the
consumer refuses today, so a short answer still cannot pass as a complete generation. A
`paths` request returns the stored subset and never refuses for size: a named path that is not
stored is simply absent, and the caller already bounds the request.

The alternative — return 2000 rows plus `more: true` — was rejected: it moves the completeness
decision to the caller, which is the shape that produced the failure this slice exists to close, and
the subsystem's rule is to refuse a short answer rather than flag it.

Identity-scoped, not id-scoped, on purpose. The consumer starts from an identity and today resolves
it with a separate `readGeneration` call; keeping that split would preserve a window between the
resolution and the read for no benefit. Inside one transaction the resolution is one indexed
`SELECT`, and "no generation for this identity" becomes a refusal the same read can answer.

## Why not the alternatives

- **Port method that accepts a caller transaction.** The consumer would own `BEGIN`/`COMMIT` or a
  savepoint handle, which leaks SQLite into `@unified-mpc/code-intelligence` and makes every fake
  implement transaction plumbing. The consumer does not want a transaction; it wants one answer.
- **Add `withReadSnapshot(fn)` to the port.** Same leak with a callback wrapper: the adapter has to
  hand out a handle, and correctness becomes the caller's responsibility again.
- **Composite in the consumer, snapshot in the adapter.** That is today, one window narrower.

## What the port becomes

`readRecords` and `readFingerprints` lose their only production consumer. Their two-argument window
is exactly the thing that cannot be made atomic from outside, so they go rather than staying as a way
to reintroduce the bug:

| Method | Today | This slice |
|---|---|---|
| `readGeneration(identity)` | resolves identity, used by `loadStructuralEvidence` | removed — the resolution moves inside `readEvidence` |
| `readRecords({ generationId, … })` | one consumer | removed |
| `readFingerprints({ generationId, … })` | no production caller | removed |
| `readEvidence({ identity, paths?, limit })` | — | the whole read |

The adapter class mirrors the port: its public `readGeneration`, `readRecords` and `readFingerprints`
go too, so there is no second route to the racing read.

Most of what those methods are tested for survives as behaviour and moves with the SQL: the page, the
`paths` filter, schema-version validation, skipped-path parsing, and the ceiling probe. One thing does
not survive, and the tests for it are removed rather than relocated: **a caller-supplied cursor**. A
`readEvidence` caller names no `afterPath`, so the arbitrary-cursor page and the malformed-cursor
`INVALID_INPUT` have no reachable entry point; the only cursor left is the probe's, and that one is
always the last row of the page the adapter just read.

`listGenerations` and the write path are untouched: retention plans page generations, and the write
is already one transaction.

The adapter keeps the work: the paging SQL, the keyset cursor, the paths filter, schema-version
validation and the skipped-path parsing all stay, tested through `readEvidence`. The behaviour of a
page, a cursor and a `paths` filter is unchanged; only the interface that reaches it is.

## Refusals, unchanged in meaning

- unknown identity → `INVALID_INPUT`, "index the workspace before querying it" (as today);
- `paths` longer than `MAX_EVIDENCE_FILES` → `INVALID_INPUT`, before the store is touched;
- `paths: []` → an empty answer with the coverage read from the generation row. It still resolves the
  identity, because coverage comes from that row and an unindexed identity must refuse — today's
  function does the same, its short-circuit comes after `readGeneration`;
- a page at the ceiling with a row past it → `INVALID_INPUT`, "holds more than 2000 files: pass the
  paths you need" — the same refusal and the same message the consumer issues today, so the meaning
  is preserved and no partial page escapes as complete;
- `limit` that is absent when `paths` is absent, `0`, negative, non-integer, or above
  `MAX_EVIDENCE_FILES` → `INVALID_INPUT`, before the store is touched. The adapter keeps its own
  1..2000 range as well, so a caller that reaches `readEvidence` without the ceiling check still
  cannot ask for more than the subsystem's maximum;
- a generation that is not stored refuses the whole read instead of answering an empty page. There is
  no separate "this id is unknown" refusal: the input carries no id, and the resolution and the row
  read happen in the same transaction, so a deleted generation and a never-indexed identity are the
  one refusal in step 3.

That last one matters because a delete now exists: after a delete and a re-index, the same id serves a
different extraction. One snapshot makes a *single* `readEvidence` call consistent; it makes no
promise across two calls.

## Order of checks

```text
1. `paths` shape and ceiling   -> INVALID_INPUT   (no store call)
2. identity shape, and `limit` when `paths` is absent -> INVALID_INPUT (no store call)
3. generation row for identity -> INVALID_INPUT   (nothing indexed / deleted)
4. records (paths or page)     -> the read's own error
5. page at ceiling             -> probe in the same snapshot; a row past it -> INVALID_INPUT
```

Step 3 runs for every shape, `paths: []` and `paths` alike: the coverage in the answer comes from
that row, and it is also what refuses an identity nobody indexed.

## Honest limits

- **Two calls can still disagree, and the id cannot tell you.** A delete plus re-index between two
  `readEvidence` calls serves two extractions under *one id*, because the id is derived from the
  identity and comes back the same. Closing that needs a caller-held transaction or a pinned lease,
  which the port does not offer. A consumer that needs to know whether its two answers came from one
  extraction must compare something inside them — `writtenAt`, or the records and fingerprints — and
  even that is a heuristic, not a guarantee.
- **Completeness is a refusal, not a flag.** A repository above the ceiling is unreadable as a whole
  generation and must be read by path, exactly as today. The ceiling is a property of the read, not
  a truncation the caller has to notice.
- **One extra query per read at the ceiling.** The probe still runs only when the page is full.
- **The reader still cannot see a concurrent writer's intent**, only its effect: SQLite's snapshot
  isolation gives a consistent view, not a lock.

## Docblocks this slice obliges the implementation to update

Coordinates are base `f48d2011`; locate by the quoted sentence.

- `packages/code-intelligence/src/structural-evidence.ts:56-62` — "Missing evidence is an error, not
  an empty list" stays true; the function body changes shape entirely.
- `packages/code-intelligence/src/structural-evidence.ts:104-106` — "One keyset probe answers that
  without reading the rest, so the ceiling is 2001 rows" moves into the adapter and must say the
  probe shares the page's snapshot.
- `packages/code-intelligence/src/structural-record-store.ts:161-165` — the `readRecords` and
  `readFingerprints` docblocks go with the methods; the `paths`/`afterPath` cursor prose on
  `ReadStructuralRecordsInput` moves to `ReadStructuralEvidenceInput` in the reduced form the
  evidence read actually offers.
- `packages/storage/src/structural-record-repository.ts:432-440` — the `inReadSnapshot` docblock
  ("Runs one read and the row query it validates against in the same snapshot") now describes the
  implementation of `readEvidence`, where it wraps the whole answer rather than a single read.
- `packages/storage/src/structural-record-repository.ts:455-476` — the `bound()` fail-closed comment
  ("The write path refuses an empty generation…") stays, and the existence probe it belongs to is
  now the first statement of `readEvidence`.
- `packages/code-intelligence/src/structural-query.ts` and `structural-diff.ts` — any sentence that
  says a consumer reads "a page and a probe" or that a read is "one snapshot per call".
- `packages/code-intelligence/src/index-handoff.ts:78` — "The generation's fingerprints, as
  `readFingerprints` returns them" names a method this slice removes; it must say where callers get
  fingerprints instead.

## Tests

Three in-repo `StructuralRecordStore` fakes must gain `readEvidence` and drop the removed methods —
`structural-evidence.test.ts`, `structural-index.test.ts`, `structural-retention.test.ts` — and the
storage adapter suite's paging, cursor, `paths`-filter and schema-validation tests move to
`readEvidence` rather than being deleted with the methods they call.

Each fails when the behaviour is removed:

- the page, the probe and the generation metadata come from one snapshot: a fake store that mutates
  between calls cannot make `readEvidence` answer mixed metadata and rows (integration test against
  the SQLite adapter: delete + re-index from another connection between two `readEvidence` calls
  yields two different ids-or-extractions, never a mixed answer within one);
- a full page with one more row refuses with `INVALID_INPUT` and does not read the rest; a page
  exactly at the ceiling with no row past it answers; a short page answers;
- a `paths` request filters, refuses over the ceiling, and `paths: []` answers nothing while still
  resolving the identity;
- an unknown identity and a deleted generation both refuse with `INVALID_INPUT`, and neither answers
  an empty page;
- the adapter still refuses a malformed stored row (bad schema version, non-JSON skipped list) rather
  than repairing it.

## Out of scope

- A caller-held transaction or pin/lease so *two* reads agree. That is a lifecycle question for the
  wiring slice, not a read-shape one.
- Wiring cleanup, or giving `deleteStructuralGeneration` a production caller.
- Any change to the write path, retention plans, or the extractor.
