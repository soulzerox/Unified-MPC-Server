# Slice 28 — a reference registry the delete guard can actually see

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

Slice 25 made the retention *plan* reference-aware. Slice 26 added a guarded *delete* that asks the
reference question again at delete time. Both take a `StructuralReferenceSource` — and nothing in
this repository implements one. This slice is that implementation, and the recording half without
which any implementation is a source that answers `false` for everything.

## The problem

The two guards are correct and inert:

```text
planStructuralGenerationRetention({ references })  -> droppable | blocked
deleteStructuralGeneration({ references, ... })    -> CONFLICT when referenced
```

`StructuralReferenceSource` is caller-supplied on purpose: “Projects, Goals and consumers already
know what they pin, and this module must not invent a reference graph”. But in this tree nothing
persists a generation id at all. `loadStructuralEvidence`, `code-graph-evidence`,
`index-handoff` and `reconcileDirtyPathHints` all return an id to their caller, and every one of
them is a potential holder the moment a caller stores it. Wire a source over an empty table today
and every generation is “unreferenced”, so the guarded delete is guarded by a source that cannot
see a single holder.

Two consequences:

- **A registry is not enough; recording has to be part of the read path.** A holder that stores an
  id it never registered is invisible, and invisible is exactly what the delete treats as safe.
- **The delete stays unwired in this slice.** Until recording exists at the points that persist an
  id, connecting plan → delete would remove evidence that Projects and Goals are still reading.

## What exists, and what it does not

| Piece | State after slice 27 |
|---|---|
| `planStructuralGenerationRetention` | splits `droppable` / `blocked` through the port |
| `deleteStructuralGeneration` | refuses `CONFLICT` when the port says referenced; re-asks at delete time |
| `StructuralReferenceSource` | interface only; no implementation, no caller |
| `StructuralGenerationDeletion` | implemented by the SQLite adapter; no production caller |
| a stored generation id anywhere outside the store | none — grep finds no consumer that persists one |
| a scheduled or on-demand cleanup entry point | none |

## The decision

One durable table, one port with two write methods, and a SQLite source that reads it. No cleanup
entry point: the registry is the missing half of a guard, and it ships before the guard is used.

### Table

```sql
CREATE TABLE structural_generation_references (
  generation_id TEXT NOT NULL
    REFERENCES structural_record_generations(generation_id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL,
  holder_kind   TEXT NOT NULL,
  holder_id     TEXT NOT NULL,
  pin_count     INTEGER NOT NULL CHECK (pin_count >= 1),
  acquired_at   TEXT NOT NULL,
  PRIMARY KEY (generation_id, holder_kind, holder_id)
);
```

- `ON DELETE RESTRICT`, not `CASCADE`. The store's own delete is the thing being guarded, so the
  database must refuse it when a reference exists. The application guard produces the readable
  `CONFLICT`; the foreign key makes a bypass impossible even for a caller holding the deletion port
  directly, which slice 26 recorded as the honest limit of a type-surface narrowing.
- `(generation_id, holder_kind, holder_id)` is the primary key, and `pin_count` is a count rather
  than a row per pin. Two readers of the same holder — two concurrent queries in one capability,
  say — share a kind and an id, so a row per pin would let the first `release` unpin the generation
  while the second is still reading it. The count makes the first release decrement and only the
  last remove the row, so the guard cannot be switched off by one of two overlapping holders.
- `repository_id` is stored rather than joined: it makes a cross-repository pin a refused write
  instead of a silent row, and it answers “what does this Goal pin” without reading generations.
- No secondary index. Every query this slice ships is keyed by `generation_id` — `isReferenced`,
  `acquire`'s existence check and `release` — and the primary key covers all three. A reverse index
  for “what does this holder pin” would be speculative until a caller asks that question.
- `acquired_at` is diagnostic, never a policy input. There is no expiry (see honest limits).

### Ports

```ts
/** The write half. Held by whoever pins evidence, never by the delete path. */
export interface StructuralReferenceRegistry {
  /** `pins` is this holder's count after the call; 1 means it was not pinned before. */
  acquire(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>>;
  /** `pins` is the count left for this holder; 0 means the row is gone. */
  release(input: {
    readonly repositoryId: string;
    readonly generationId: string;
    readonly holder: StructuralReferenceHolder;
  }): Promise<Result<{ readonly pins: number }>>;
}

export interface StructuralReferenceHolder {
  /** A closed set: the kinds that can outlive one call. */
  readonly kind: 'project' | 'goal' | 'capability';
  readonly id: string;
}
```

The read half is the existing `StructuralReferenceSource`, implemented by the same SQLite class:
`isReferenced(generationId)` is one indexed lookup on the primary key.

`pins` is a count, not a verdict: acquiring twice answers `pins: 2` because two pins really are
outstanding, and releasing a pin that is gone answers `pins: 0` because the caller asked for a state
it is already in. Neither is an error. `acquire` refuses a malformed request, an unknown generation,
or a generation its repository does not own.

`release` carries `repositoryId` for the same reason `deleteGeneration` does: it is a write against
a row, and a write that names no repository can decrement another repository's pin when an id is
transposed. Both statements are scoped by
`(generation_id, repository_id, holder_kind, holder_id)`, so a wrong repository changes nothing and
answers `pins: 0` — it does not need the step-2 lookup, because the scoping is the check.

### Recording, and why this slice has no production writer yet

Recording belongs to whoever *keeps* the id, not to the reader that hands it out. The honest
position of this tree is that there is nothing to wire:

- `registerCodeIntelligenceCapability` is the capability's whole surface: it registers two
  manifests and nothing executes a query, so there is no call to wrap a pin around. The
  “a query pins a stored generation” comment describes the lane, not code that exists.
- No consumer persists a generation id. `loadStructuralEvidence`, `code-graph-evidence`,
  `index-handoff` and `reconcileDirtyPathHints` return ids to callers that do not store them.

So this slice is substrate, and it is deliberate that it is: the registry must exist before the
first holder can record anything, and the foreign key must exist before any delete entry point can
be written. Shipping a cleanup entry point over an empty registry would be a delete that answers
“unreferenced” for everything, which is precisely the failure this criterion names.

The recording points therefore ship with the slices that create holders:

- **the capability execution slice** acquires a `capability` reference for the duration of a query
  and releases it in `finally` — not a Project or Goal pin, but the statement “this generation is
  being read right now”;
- **a Project or Goal that persists an id** acquires a `project`/`goal` reference and releases it
  when the row that stored the id goes away;
- **the delete entry point** plans, then deletes each `droppable` generation through
  `deleteStructuralGeneration`, which re-asks the source. It does not trust the plan: a pin taken
  between planning and deleting still wins, and the foreign key refuses the row even if it does
  not.

## Refusals

| case | verdict | why |
|---|---|---|
| `generationId` empty or not a string | `INVALID_INPUT`, before any statement | an id-addressed write must not become a table scan or a silent no-op |
| `holder.kind` outside the closed set, or `holder.id` empty | `INVALID_INPUT` | the kind is a closed set in the type, so a free-text kind is an untyped caller |
| the generation is not stored | `INVALID_INPUT` from the foreign key, translated | a pin on evidence nobody wrote would block a delete forever |
| `acquire` of a generation that belongs to another repository | `INVALID_INPUT` | a Project pinning another repository's generation is a transposed id, not a reference |
| `release` for a pin that is absent, or for a generation this repository does not own | `ok({ pins: 0 })` | retrying a release is the state the caller asked for, and the scoped statements already changed nothing; refusing would make a retry loop |
| deleting a generation a pin was taken on after the guarded check | `CONFLICT`, translated from the `FOREIGN KEY constraint failed` message | a pin that appears between `isReferenced` and the `DELETE` is exactly what the FK is for; the adapter must not report it as `INTERNAL_ERROR`, or an operator cannot tell blocked cleanup from a broken store |
| the source answers something that is not a boolean | refused by the consumer (`plan`, `delete`) | unchanged from slice 25/26 |

The two foreign-key refusals do **not** share an error code, and the adapter must not assume they
do. `ON DELETE RESTRICT` is enforced as an internal trigger, so the parent `DELETE` under a pin
raises `SQLITE_CONSTRAINT_TRIGGER` (1811) with `errstr` `constraint failed`; the child `INSERT` of a
missing parent raises `SQLITE_CONSTRAINT_FOREIGNKEY` (787). Keying the mapping on 787 — the natural
reading of "the foreign-key violation" — would answer `INTERNAL_ERROR` for exactly the
blocked-cleanup case this table exists to distinguish. The shared discriminator is the message
`FOREIGN KEY constraint failed`, so both mappings match on it; 1811 is also the code a genuine
trigger failure carries, which is why the code alone is not enough either. Each mapping stays at its
own call site, so the same message yields `INVALID_INPUT` from the acquire and `CONFLICT` from the
delete.

## Order of checks

```text
1. request shape (ids, holder kind)        -> INVALID_INPUT   (no statement)
2. generation exists and is this repository -> INVALID_INPUT   (one lookup, acquire only)
3. INSERT ... ON CONFLICT DO UPDATE SET pin_count = pin_count + 1 RETURNING pin_count
```

`release` is steps 1 and then, in one `BEGIN IMMEDIATE`, **delete first and decrement second**:

```text
DELETE FROM ... WHERE (scoped tuple) AND pin_count = 1        -- last pin: row goes
UPDATE ... SET pin_count = pin_count - 1
  WHERE (scoped tuple) AND pin_count > 1 RETURNING pin_count  -- earlier pin: count drops
```

The order is the whole point. A decrement-then-delete pair evaluates the delete's `pin_count = 1`
predicate against the **post-update** value, so releasing once from two pins decrements to 1 and then
deletes the row — one of two live holders unpins the generation, which is the failure the count
exists to prevent. Deleting first means the row only goes when its last pin is released, and the
decrement can never see the value its own statement produced.

`pins: 0` means this repository's holder no longer pins the generation, which covers both "already
released" and "not yours".

Release skips step 2 because the check would buy nothing. Under `ON DELETE RESTRICT` a referenced
generation cannot be deleted, so a reference row cannot outlive its generation; and a release for a
pin that is absent is the retry state it is supposed to answer, not an error. A release that first
read the generation row would spend a lookup to reach the same `pins: 0`.

## Honest limits

- **The registry only sees callers that use it, and today none does.** A holder that stores an id
  without acquiring is invisible, and the delete treats invisible as unreferenced. This slice
  therefore ships a table, a port and an adapter with no production writer and no production
  caller for `acquire`, exactly as slice 26 shipped a delete with no caller. The next slice that
  creates a holder adds its recording; a cleanup entry point waits until at least one exists.
- **`pins: 0` cannot say why.** A release that changed nothing may be a retry, a transposed id, or
  a holder that never pinned; the answer is the same because none of those outcomes removed
  evidence, and telling them apart would need a read this call does not do.
- **A crashed holder leaks a pin.** References are not leased: there is no expiry and no
  heartbeat, because expiring a pin that a live reader still holds is exactly how evidence
  disappears underneath it. The failure mode is a generation that is never collected, which is
  blocked cleanup, not lost evidence. `acquired_at` exists so an operator can find those rows;
  nothing deletes them automatically.
- **One row per holder, not per read.** A query that pins for its duration increments a count and
  decrements it again; the row appears on the first pin and disappears under the last, so
  overlapping readers of the same holder cannot unpin each other. A caller that pins in a loop
  should still hold the pin across the loop rather than pay two statements per iteration.
- **`repository_id` is duplicated, not derived.** It is written by the caller and checked against
  the generation row, so a wrong repository is refused rather than stored; a denormalised column
  that is validated is cheaper than a join on every delete.
- **No batch reference answer yet.** The plan still asks one generation at a time (slice 25), and a
  source over this table could answer a batch with one `IN (...)` query. That waits until the plan
  itself stops being per-candidate.
- **No reverse lookup, and no index for one.** “What does this Goal pin” is answered by scanning the
  table today; it is a small table and no caller asks it yet, so it gets an index when it gets a
  caller.

## Docblocks this slice obliges the implementation to update

Locate by the quoted sentence; coordinates move as the file grows.

- `packages/code-intelligence/src/structural-retention.ts` — “A caller-supplied port on purpose:
  Projects, Goals and consumers already know what they pin, and this module must not invent a
  reference graph.” gains where the wired source comes from: the reference registry, and that a
  holder that never registers is invisible.
- `packages/code-intelligence/src/structural-retention.ts` — “This is a type-surface narrowing, not
  an enforcement boundary” now has a second line of defence: the foreign key refuses the delete in
  SQL as well, so the narrowing is no longer the only thing between a caller and shared evidence.
- `packages/code-intelligence/src/structural-record-store.ts` — “the store itself cannot tell a safe
  delete from an unsafe one … the storage adapter's `deleteGeneration` is public and asks nothing”
  is the sentence this slice falsifies: the adapter's delete now asks the database, which refuses a
  pinned generation. It must say what remains true — nothing in production calls the guarded
  function yet — without claiming the bypass.
- `packages/code-intelligence/src/structural-record-store.ts` — “That is a type-surface narrowing,
  not an enforcement boundary: the storage adapter class is exported and its delete is public, so
  anything holding the adapter can still delete without the reference check” stops holding once the
  foreign key is in place: holding the adapter still bypasses the *application* check, and no longer
  bypasses the *database* one.
- `packages/storage/src/structural-record-repository.ts` — the class docblock (if it lists the ports
  the adapter implements) gains the reference registry; the deletion method's docblock says the
  foreign key also refuses a referenced generation, and its catch translates the constraint failure
  into `CONFLICT` rather than the generic `INTERNAL_ERROR`.
- `packages/capabilities/src/code-intelligence-capability.ts` — “A query pins a stored generation and
  answers from the records it was handed” is left alone here: the execution path it describes does
  not exist yet, and the slice that adds it is the one that records the pin. Naming it in this list
  would be an obligation this slice cannot keep.

## Tests

Each guard fails when removed:

- a pin blocks the plan (`blocked`) and the guarded delete (`CONFLICT`), and the generation is still
  readable afterwards;
- a release makes the same generation `droppable` and deletable;
- a release scoped to another repository decrements nothing, answers `pins: 0`, and the pin still
  blocks the plan and the delete — a transposed id must not silently unpin evidence;
- acquiring twice answers `pins: 2` and leaves one row; releasing once answers `pins: 1` and leaves
  the row in place, so the generation is still blocked for the plan and the delete; the second
  release answers `pins: 0` and only then is it droppable — two overlapping readers must not unpin
  each other, and the delete-before-decrement order is what this pins;
- releasing twice more answers `pins: 0` and changes nothing;
- a pin on an unknown generation is refused and writes no row;
- an acquire whose generation is deleted between the ownership lookup and the upsert is refused with
  `INVALID_INPUT`, not `INTERNAL_ERROR` — the acquire-side constraint mapping is pinned by a test,
  not only by the lookup that normally short-circuits it;
- a pin whose `repositoryId` does not own the generation is refused and writes no row;
- a malformed id or holder is refused **before any statement**: a database spy stays untouched;
- a raw `DELETE FROM structural_record_generations` for a pinned generation fails at the foreign
  key, proving the database refuses a bypass the application guard never sees;
- deleting the referenced generation through the adapter (not the guarded function) also fails, and
  answers `CONFLICT` — not `INTERNAL_ERROR` — because the foreign key is the enforcement and the
  adapter translates its violation;
- `isReferenced` and both `release` statements are answered from the primary key (`EXPLAIN QUERY PLAN`
  names `sqlite_autoindex_structural_generation_references_1`, not a scan), so the table has no query
  the registry cannot serve without a secondary index;
- `acquire` is covered by the upsert test rather than a plan: SQLite emits no `EXPLAIN QUERY PLAN` rows
  for a single-row `INSERT ... VALUES`, upsert included, so a plan assertion there can only fail or be
  quietly dropped. Its key usage is the primary-key conflict target, which the `pins: 2` case already
  proves.

The last two are the ones that make this slice more than bookkeeping: they pin that the database,
not only the application, stands between a pinned generation and its deletion.
