# Slice 22 — filesystem notifications as dirty-path hints (#131 line 688)

## The problem this closes

A watcher is the only cheap way to learn that a tree moved, and it is also the least trustworthy
source in the system: it coalesces, it drops events while a process is suspended, it fires for
directories and for paths outside the tree, and it reports the same path many times for one write.
If an event could mark evidence stale, a dropped event would silently serve stale answers and a
spurious one would throw away a valid generation.

So the event is not allowed to decide anything. `reconcileDirtyPathHints` takes the raw batch and
the authoritative content fingerprints the caller already computed, and returns what to re-extract.

## What a hint can and cannot do

| input | outcome |
|---|---|
| hinted path, current fingerprint equals the stored one | `unchangedPaths` — the event was noise |
| hinted path, current fingerprint differs | `reindexPaths` |
| hinted path the generation does not have, current fingerprint present | `reindexPaths` (a new file) |
| hinted path with no current fingerprint | `unobservedPaths` — deleted, outside a scoped scan, or above the size ceiling; absence is not a change |
| path that changed but was never hinted | not this module's business: the authoritative scan finds it, and this reconciliation does not hide it |

`reindexPaths` is therefore reachable **only** through a fingerprint comparison. There is no
`invalidate()` entry point, and `authority` is the literal `content-fingerprint` so a consumer can
assert which rule produced the result. It is a label, not provenance: the module cannot tell
whether a caller filled `currentFingerprints` from the authoritative scan or from the hints
themselves, and it does not pretend to.

`reindexPaths` is also **not a complete diff**. A path that changed without a hint is the
authoritative scan's to find; this list is the subset the batch pointed at. A consumer that treats
it as the whole answer would serve stale evidence for every unhinted change.

## Refusals

| input | why |
|---|---|
| `input` not an object, `hints` not an object, `hints.paths` not an array | untyped callers reach this |
| a record path that is not repo-relative | the store admitted it under this host's own filenames, so anything else was not a record this build wrote. The rule is deliberately laxer than the evidence id's: a Linux file may be named `a\b.ts` and a top-level directory may be named `C:`, and refusing those would make a legal generation unreconcilable |
| a record fingerprint that is not `sha256:<64 hex>` | a comparison against a differently spelled hash would reindex everything |
| two records for one path | the store writes one per path; picking one would silently choose what a hint is compared against |
| a current fingerprint that is not `sha256:<64 hex>` | the authoritative side is a producer too, and a bare hex or `md5:` would compare unequal to every record |

## Bounds

- `MAX_DIRTY_HINTS` (2000) — a batch above the ceiling is **truncated**, and `truncated: true` says
  so. Dropping hints is safe here precisely because they are only hints; refusing the batch would
  make a long pause look like a failure. The flag counts raw entries, before duplicates and invalid
  hints are discarded: it says "part of this batch was not read", not "a distinct path was lost".
- this module reads `length` once and validates it as a non-negative safe integer, then copies
  that many indices into an array it owns. The copy is an index loop, not `Array.prototype.slice`:
  `slice` builds its result with `ArraySpeciesCreate`, which reads `constructor[Symbol.species]`
  off the input, so a hostile array could hand back its own object and the caller would then run
  that object's iterator.
- `records` is copied the same way and capped at `MAX_RECONCILED_RECORDS` (2000); an empty list is
  refused, because the store never writes an empty generation and every hint would then look like a
  new file. A generation above the ceiling is refused too: a partial map cannot tell a new file from
  one the caller left out, so above it the authoritative scan is the only answer — the same
  fail-closed choice `MAX_EVIDENCE_FILES` makes for an evidence read.
- Every returned list is code-unit sorted, so one batch has one answer.

## What this slice does not do

- It does not watch anything. The caller owns the watcher, its debounce and its buffer.
- It does not re-extract, write, or invalidate a generation. It returns paths; the caller decides.
- It does not read the filesystem. `currentFingerprints` is supplied, so the module stays pure and
  the authoritative scan keeps one owner.

The same rule the issue states for Thai-RAG holds here: hashes and revision reconciliation remain
authoritative, and a notification is a hint that something *may* have changed.
