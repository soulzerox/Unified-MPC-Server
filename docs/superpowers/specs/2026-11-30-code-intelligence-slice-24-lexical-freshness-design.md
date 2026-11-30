# Slice 24 — lexical freshness never depends on an embedding backend (#131 line 690)

**Issue line:** “Code indexing and evidence freshness remain FTS5/source-manifest capable without an
embedding backend; optional vectors must not own source freshness.”

## The problem

Two different questions were answered by one predicate. `isGenerationCompatible` folded
`embeddingModel` and `embeddingDimension` into the same verdict as `providerSchemaVersion`,
`chunkingVersion`, `indexGeneration` and `migrationGeneration`, and `restore` turned that verdict
into `reindexRequired`. So changing the embedding model marked the whole generation for reindex,
even though the lexical index (FTS5) and the source manifest were untouched — the optional vector
channel owned the freshness verdict.

The same shape made a lexical-only provider unrepresentable: `embeddingModel` and
`embeddingDimension` were required, so a provider with no embedding backend could not describe
itself at all, and “no vectors” had no encoding.

## The decision

Two channels, one owner each.

- **Lexical** — `providerSchemaVersion`, `chunkingVersion`, `indexGeneration`,
  `migrationGeneration`. This channel owns `reindexRequired`.
- **Vector** — `embeddingModel`, `embeddingDimension`. This channel owns `vectorsNeedRebuild`
  only. It is absent when the provider has no embedding backend.

Source freshness stays where it already lives: `ThaiRagWorkspaceVerificationStore.isFresh`
compares the recorded `WorkspaceSourceEvidenceIdentity` with the current one. Nothing in this slice
adds an embedding input to it.

`classifyGenerationDrift(stored, incoming)` returns both verdicts, and `restore` applies each to its
own field. `isGenerationCompatible` is kept for callers that need “identical in every channel”, and
is now the conjunction of the two.

## What is checked

| rule | why |
|---|---|
| embedding fields are both present or both absent | a model without a dimension (or the reverse) cannot describe a vector channel; refusing is safer than guessing |
| a present `embeddingModel` is non-blank and `embeddingDimension` is a positive integer | an empty or whitespace-only name, or a zero dimension, is not a vector identity |
| vector compatibility compares the model name trimmed | surrounding whitespace is not a different embedding, and must not claim a rebuild |
| a change in the vector channel sets `vectorsNeedRebuild`, never `reindexRequired` | the issue line: optional vectors must not own freshness |
| a change in the lexical channel sets `reindexRequired` | the lexical index cannot serve a generation it was not built for |
| a pending `reindexRequired` survives a restore that only changes the vector channel | a vector change cannot prove the FTS5 index was rebuilt, so clearing it would serve a stale index |
| only `restore(…, { reindexCompleted: true })` clears a pending `reindexRequired` | the caller must assert the reindex finished; nothing else can prove it |
| a pending `vectorsNeedRebuild` survives any restore; only `vectorsRebuilt: true` clears it | symmetric with the lexical flag: a compatible generation does not prove the vectors were rebuilt |
| a stored manifest without `vectorsNeedRebuild` reads as `false` | pre-slice-24 manifests were written when vectors could not be rebuilt independently; absence is “not recorded”, not “rebuild” |
| `vectorsNeedRebuild` is cleared only when the caller asserts `vectorsRebuilt: true` | an identical or lexical-only restore cannot prove the vectors were rebuilt |

## Honest limits

- This slice does not rebuild vectors. It records that a rebuild is due; the provider still owns
  the work.
- It does not verify that an FTS5 index exists for the recorded lexical generation. The manifest
  says what the generation *is*, not that every channel was materialized.
- A vector-only change cannot be detected from the source identity, and is not meant to be: source
  freshness is deliberately blind to embeddings.
- Both pending flags are only cleared by an explicit caller assertion. A provider that never calls
  `restore` with that assertion keeps the flag, which is the fail-closed direction.
- A provider that never has vectors can drop the fields permanently; there is no separate
  “vectors disabled” flag, because absence is already that statement.
- The stored manifest carries no schema version, so a vector-less manifest is not readable by a
  pre-slice-24 reader: rollback would see `CONFLICT` on every `get`, and `ensure` reads before it
  writes, so recovery needs the manifest removed by hand. This is a persisted-format change with
  no discriminator; it is safe in-repo because no caller persisted a vector-less generation before
  this slice, but a mixed-version deployment must not roll back.

## Refusals

A generation with only one of `embeddingModel`/`embeddingDimension`; a non-string or blank
`embeddingModel`; a non-integer, zero or negative `embeddingDimension`; a non-integer lexical
field. A manifest carrying
any of these is refused as `CONFLICT` rather than repaired, because repairing it would invent an
identity the provider never reported.

The write path names the cause, in three messages rather than one: a non-record (including an
array, which is an object in JS but not a record) is told it must be a **plain object** and is
not told about field rules, a non-integer lexical field is not told about the embedding pair, and a
malformed pair says the model must be a **string**. The read path stays deliberately generic: `parseStoredManifest` returns `null` both for a
manifest that belongs to another workspace and for one that fails validation, and `get` maps
that single `null` to one `CONFLICT` message, so the two causes are indistinguishable there by
construction.

The same validation runs on the **write** path. Embedding fields are optional as a pair, so a
half-specified generation type-checks; `ensure`/`restore` refuse it with `INVALID_INPUT` before any
bytes are written. `restore` validates before it computes drift, so an untyped `null` generation is
a refusal rather than a `TypeError` out of a `Result`-returning method. Without that check the write would succeed and every later `get` would return
`CONFLICT` — and `ensure` reads before it writes, so it could not repair the namespace.

A non-boolean `vectorsNeedRebuild` on disk is refused as `CONFLICT` like every other malformed
field; it is not coerced by the `?? false` default.

## Tests

Each guard fails when removed: vector-only change leaves `reindexRequired` false and sets
`vectorsNeedRebuild`; a lexical-only generation round-trips through `ensure`/`get`/`restore` with
no rebuild; dropping the vector channel sets `vectorsNeedRebuild` without reindex; a lexical change
still reindexes; a half-specified vector channel is refused **on read and on write**; a blank
embedding model is refused; a manifest without `vectorsNeedRebuild` reads as `false`; a non-boolean
`vectorsNeedRebuild` is refused; `classifyGenerationDrift` splits the two channels; each pending flag survives a restore that cannot
prove its work was done and clears only when the caller asserts completion (`reindexCompleted`,
`vectorsRebuilt`); a numeric model, a negative and a fractional dimension, and a fractional lexical
field are all refused; each of the three write-path messages is pinned by its own cause, and the
padded-model test reads the stored manifest back through `get` so a serialisation-time normalise
fails instead of silently unpinning the stored-side trim.
