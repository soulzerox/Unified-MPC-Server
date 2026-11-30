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
one snapshot internally (slice 24/`#1083`); the windows are *between* calls, which no amount of work
inside `readRecords` can close.

## The decision

**One port method answers the whole bounded evidence read, from one snapshot.**

```ts
/** The bounded read the subsystem actually makes: coverage, a page, and whether it was cut. */
readEvidence(input: ReadStructuralEvidenceInput): Promise<Result<StructuralEvidenceSlice>>;

export interface ReadStructuralEvidenceInput {
  readonly identity: CanonicalSourceIdentity;
  /** Exactly these paths, or a keyed page when omitted. */
  readonly paths?: readonly string[];
  /** The page ceiling. Bounded by MAX_EVIDENCE_FILES at the caller. */
  readonly limit: number;
}

export interface StructuralEvidenceSlice {
  readonly generation: StructuralGeneration;
  readonly records: readonly SourceStructuralRecord[];
  /**
   * True when rows exist past what was returned: a full page with at least one more row, or a
   * `paths` request that could not be answered in full. False only when the answer is whole.
   */
  readonly more: boolean;
}
```

The adapter answers all of it inside one `BEGIN DEFERRED`: identity → id, the generation row, the
page, and — only when the page is full — the keyset probe. One snapshot means the metadata, the page
and the probe are the same extraction, so `more` is a statement about the rows that came back.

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

`listGenerations` and the write path are untouched: retention plans page generations, and the write
is already one transaction.

The adapter keeps the work: the paging SQL, the keyset cursor, the paths filter, schema-version
validation and the skipped-path parsing all stay, tested through `readEvidence`. The behaviour of a
page, a cursor and a `paths` filter is unchanged; only the interface that reaches it is.

## Refusals, unchanged in meaning

- unknown identity → `INVALID_INPUT`, "index the workspace before querying it" (as today);
- `paths` longer than `MAX_EVIDENCE_FILES` → `INVALID_INPUT`, before the store is touched;
- `paths: []` → an empty answer with coverage, no store call (as today);
- a page at the ceiling with a row past it → `more: true` (`limit: 0` and any non-positive or
  non-integer limit refuse as `INVALID_INPUT`, as `readRecords` already does);
- an id that is not stored → `INVALID_INPUT`; a deleted generation refuses the whole read instead of
  answering an empty page.

The last two matter because a delete now exists: after a delete and a re-index, the same id serves a
different extraction. One snapshot makes a *single* `readEvidence` call consistent; it makes no
promise across two calls.

## Order of checks

```text
1. `paths` shape and ceiling   -> INVALID_INPUT   (no store call)
2. identity shape              -> INVALID_INPUT   (no store call)
3. generation row for identity -> INVALID_INPUT   (nothing indexed / deleted)
4. records (paths or page)     -> the read's own error
5. page at ceiling             -> probe for `more`, same snapshot
```

## Honest limits

- **Two calls can still disagree.** A delete plus re-index between two `readEvidence` calls serves two
  extractions under one id. Closing that needs a caller-held transaction or a pinned lease, which the
  port does not offer, and a consumer that needs it must re-read and compare ids itself.
- **`more` is about the page, not discovery.** A `paths` request that names 2000 paths gets `more:
  false` even if the generation holds 50 000 files; the ceiling is the caller's.
- **One extra query per read at the ceiling.** The probe still runs only when the page is full.
- **The reader still cannot see a concurrent writer's intent**, only its effect: SQLite's snapshot
  isolation gives a consistent view, not a lock.

## Docblocks this slice obliges the implementation to update

Coordinates are base `f48d2011`; locate by the quoted sentence.

- `packages/code-intelligence/src/structural-evidence.ts:8-10` — "Missing evidence is an error, not
  an empty list" stays true; the function body changes shape entirely.
- `packages/code-intelligence/src/structural-evidence.ts:104-106` — "One keyset probe answers that
  without reading the rest, so the ceiling is 2001 rows" moves into the adapter and must say the
  probe shares the page's snapshot.
- `packages/code-intelligence/src/structural-record-store.ts:161-165` — the `readRecords` and
  `readFingerprints` docblocks go with the methods; the `paths`/`afterPath` cursor prose on
  `ReadStructuralRecordsInput` moves to `ReadStructuralEvidenceInput` in the reduced form the
  evidence read actually offers.
- `packages/storage/src/structural-record-repository.ts:455-476` — the `bound()` fail-closed comment
  and `inReadSnapshot` prose now describe the implementation of `readEvidence`.
- `packages/code-intelligence/src/structural-query.ts` and `structural-diff.ts` — any sentence that
  says a consumer reads "a page and a probe" or that a read is "one snapshot per call".

## Tests

Each fails when the behaviour is removed:

- the page, the probe and the generation metadata come from one snapshot: a fake store that mutates
  between calls cannot make `readEvidence` answer mixed metadata and rows (integration test against
  the SQLite adapter: delete + re-index from another connection between two `readEvidence` calls
  yields two different ids-or-extractions, never a mixed answer within one);
- a full page with one more row → `more: true`; a short page → `more: false`;
- a `paths` request filters, refuses over the ceiling, and `paths: []` answers nothing without a
  store call;
- an unknown identity and a deleted generation both refuse with `INVALID_INPUT`, and neither answers
  an empty page;
- the adapter still refuses a malformed stored row (bad schema version, non-JSON skipped list) rather
  than repairing it.

## Out of scope

- A caller-held transaction or pin/lease so *two* reads agree. That is a lifecycle question for the
  wiring slice, not a read-shape one.
- Wiring cleanup, or giving `deleteStructuralGeneration` a production caller.
- Any change to the write path, retention plans, or the extractor.
