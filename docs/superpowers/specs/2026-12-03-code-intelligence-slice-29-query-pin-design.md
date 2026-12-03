# Slice 29 — the first production writer of the reference registry

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

Slice 28 shipped the table `structural_generation_references` and the `StructuralReferenceRegistry`
port, but nothing in production calls `acquire`. `isReferenced` therefore answers `false` for every
live read, and the guarded delete — once wired — would be guarded by a source that cannot see a
single reader. Slice 28 named the capability execution slice as the first holder. This is it.

## The problem

The registry is correct and inert:

```text
StructuralReferenceRegistry.acquire(...)   -> pins
StructuralReferenceRegistry.release(...)   -> pins
StructuralReferenceSource.isReferenced(id) -> false for everything
```

A generation id is currently produced by `loadStructuralEvidence` and handed back to a caller that
drops it. Nothing says “this generation is being read right now”, so the delete guard has nothing to
observe. Recording is the point of this slice: it is the first code path that makes
`isReferenced` answer `true` for a live read, which is what makes a guarded delete non-vacuous.

## What exists

| Piece | State after slice 28 |
|---|---|
| `structural_generation_references` | table, `ON DELETE RESTRICT`, `pin_count` |
| `StructuralReferenceRegistry` | port only; no production caller |
| `StructuralReferenceSource` | implemented by the SQLite adapter; answers `false` today |
| `loadStructuralEvidence` | resolves an identity and returns records; no pin |
| `structural-query` | pure projections over records the caller holds |
| `registerCodeIntelligenceCapability` | registers manifests; no execution path |
| a cleanup entry point | still none |

## The decision

One wrapper around the evidence read and the query projection:
`runPinnedStructuralQuery` in `packages/code-intelligence/src/structural-pin.ts`. It derives the
generation id, acquires a pin, loads the evidence, runs the projection, and releases the pin in
`finally`.

### Why the wrapper and not the capability lane

- `@unified-mpc/capabilities` does not depend on `@unified-mpc/code-intelligence`, and the
  code-intelligence lane has no process: it is a manifest and a token list. Putting the pin there
  would make a generic runtime package own a domain store and registry, and add a package
  dependency for a concern that is not about capability lifecycle.
- The pin is a property of **reading a stored generation**, not of the capability token. Any caller
  that runs a projection over `loadStructuralEvidence` needs the pin, with or without the
  capability registry.
- The capability lane still names the holder it composes:
  `{ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID }`. `code-intelligence` must not import
  the capability package to learn its own id (that would invert the dependency), so the holder is an
  input to the wrapper.

### Why the pin is acquired before the generation row is resolved

The generation id is **derived**, not looked up: `structuralGenerationId(identity)` is pure. So the
order can be:

```text
1. shape checks (ports, holder, run, path bound)   -> INVALID_INPUT, no statement
2. generationId = structuralGenerationId(identity)  -> pure
3. acquire(repositoryId, generationId, holder)      -> refuses unknown / other-repository id
4. loadStructuralEvidence(identity)                 -> one snapshot, inside the pin
5. run(evidence)                                    -> the projection
6. release(...)                                     -> in finally
```

Acquiring first means `acquire` is itself the existence-and-ownership check, and the foreign key
holds the generation row for the whole read. A delete cannot slip between resolving the row and
pinning it. Pinning *after* the read would leave the read unpinned for its entire duration, which is
exactly the window the registry exists to close. It would also make a delete during the read
undetectable until `acquire` failed afterwards, after the answer had already been computed from
evidence the store no longer holds.

### What a failed release does

A failed release becomes the call's error: `INTERNAL_ERROR`, naming the generation and holder and
saying the pin may still be held. A successful query answer is discarded, because a leaked pin
blocks cleanup and a clean-looking answer would hide it. The wrapper does **not** retry: `release`
is not idempotent under concurrent pins — a retry after a committed decrement can remove a pin
another reader still holds. When the query also failed, the returned message carries both failures,
so neither is lost.

The failure mode is a generation that is never collected (blocked cleanup), not evidence that
disappears underneath a reader. That is the same trade slice 28 made for crashed holders.

### A generation id from another repository

Through this entry point the id is derived from the identity that also supplies `repository_id`, so a
transposed `(repositoryId, generationId)` pair cannot be constructed. The registry still refuses one
for any id-addressed caller: `acquire`'s ownership lookup answers
`INVALID_INPUT … belongs to another repository` and writes no row. The wrapper returns that refusal
and never reads. The adapter's own refusal is slice 28's test; the wrapper's test uses a fake that
answers it, which is the only way to reach the branch from this API.

## API

```ts
export interface PinnedStructuralQueryInput<T> {
  readonly store: StructuralRecordStore;
  readonly references: StructuralReferenceRegistry;
  readonly identity: CanonicalSourceIdentity;
  readonly holder: StructuralReferenceHolder;
  /** Same bounded path filter as `loadStructuralEvidence`. */
  readonly paths?: readonly string[];
  /**
   * The projection. Async is allowed on purpose: the pin must stay observable during the
   * read, and a test can only observe `isReferenced` from inside a projection that can await.
   */
  readonly run: (evidence: StructuralEvidence) => Result<T> | Promise<Result<T>>;
}

export async function runPinnedStructuralQuery<T>(
  input: PinnedStructuralQueryInput<T>,
): Promise<Result<T>>;
```

`pins` is not surfaced: the wrapper is one read, and a count is a fact about overlapping reads of
the same holder, not about this one.

## Refusals

| case | verdict | why |
|---|---|---|
| `store`, `references`, or `run` missing / not a function | `INVALID_INPUT`, before any statement | an untyped caller must not turn the pin lifecycle into a `TypeError` |
| `holder.kind` outside the closed set, or `holder.id` empty | `INVALID_INPUT`, before any statement | the kind is a closed set in the type; a free-text kind is an untyped caller |
| `paths` above `MAX_EVIDENCE_FILES` | `INVALID_INPUT`, before any statement | do not take a pin for a request the read will refuse |
| the generation is not stored | `acquire`'s `INVALID_INPUT`, no read | the pin is the existence check |
| the generation belongs to another repository | `acquire`'s `INVALID_INPUT`, no read | a transposed id is not a reference |
| the query answers `ok: false` | returned, after the release | the pin is released even on failure |
| the projection answers something that is not a `Result` | `INTERNAL_ERROR`, after the release | the projection is caller-supplied too; a broken answer must not reach the release check |
| the projection throws | `INTERNAL_ERROR`, after the release | a throw must not leak the pin |
| the release fails | `INTERNAL_ERROR` naming the pin, even when the query succeeded | a leaked pin blocks cleanup; do not hide it behind a good answer |
| `acquire` answers something that is not a `Result` | `INVALID_INPUT` | the port is only TypeScript-typed; reading a broken answer as success would unpin nothing |

## Honest limits

- **One holder per lane, not per query.** `{ kind: 'capability', id: 'code-intelligence' }` means
  two concurrent queries share a row and a `pin_count`; the first release answers `1`, the last
  removes the row. That is the intended protection for overlapping readers, but the row cannot say
  *which* query is reading, only that the lane is.
- **The pin proves a read started, not that the answer was used.** It lives exactly as long as the
  wrapper call.
- **A crash between acquire and release leaks a pin.** References still have no lease or expiry
  (slice 28); the failure mode is blocked cleanup.
- **A long projection holds cleanup.** A generation stays undeletable until the wrapper returns;
  that is the point, but it also means a hung projection blocks retention.
- **Still no cleanup entry point.** This slice wires recording only. The guarded delete remains
  unwired, which is deliberate: the next slice can now plan and delete with a registry that sees
  live reads.
- **The wrapper trusts the store port's `Result`.** It shape-checks the registry answers because
  those are the writes this slice owns; `loadStructuralEvidence` already owns the store contract.

## Docblocks this slice obliges the implementation to update

- `packages/code-intelligence/src/structural-retention.ts` — the registry docblock gains its first
  production writer: `runPinnedStructuralQuery` records a `capability` holder for the duration of a
  read, so `isReferenced` is no longer structurally `false`.
- `packages/code-intelligence/src/structural-record-store.ts` — “Nothing in production calls the
  guarded function at this head — the wiring is a later slice” stays true for the *delete*, but must
  not imply no production writer exists: the query wrapper now acquires and releases pins.
- `packages/capabilities/src/code-intelligence-capability.ts` — “A query pins a stored generation and
  answers from the records it was handed” gains the name of the code that does it, and the holder it
  composes, without importing it.

## Tests

Each guard fails when removed:

- acquire runs before `readEvidence`, the projection runs inside the pin, and release runs after —
  in that order, with the derived id, the identity's repository and the supplied holder;
- `isReferenced` answers `true` during the projection and `false` after it, against the real SQLite
  adapter;
- a guarded delete attempted during the projection answers `CONFLICT` and the generation is still
  readable afterwards — the registry is what makes the guard non-vacuous;
- an `acquire` refusal (unknown generation, another repository) returns that error, never reads, and
  never releases;
- a projection that answers `ok: false` still releases the pin;
- a projection that throws still releases the pin and answers `INTERNAL_ERROR`;
- a failed release answers `INTERNAL_ERROR` naming the pin, and discards a successful answer;
- two overlapping reads of one holder leave `pin_count` at `1` after the first release and remove the
  row only after the second, so neither reader unpins the other;
- a request with too many paths is refused before `acquire`;
- a malformed port or holder is refused before any statement.
