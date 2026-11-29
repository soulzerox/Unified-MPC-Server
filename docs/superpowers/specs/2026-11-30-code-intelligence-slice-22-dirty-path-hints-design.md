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
assert it did not trust an event.

## Refusals

| input | why |
|---|---|
| `input` not an object, `hints` not an object, `hints.paths` not an array | untyped callers reach this |
| a record path that is not a canonical source path | the store refuses it, so a generation carrying one was not built by the store |
| a record fingerprint that is not `sha256:<64 hex>` | a comparison against a differently spelled hash would reindex everything |
| two records for one path | the store writes one per path; picking one would silently choose what a hint is compared against |
| a current fingerprint that is not `sha256:<64 hex>` | the authoritative side is a producer too, and a bare hex or `md5:` would compare unequal to every record |

## Bounds

- `MAX_DIRTY_HINTS` (2000) — a batch above the ceiling is **truncated**, and `truncated: true` says
  so. Dropping hints is safe here precisely because they are only hints; refusing the batch would
  make a long pause look like a failure.
- `length` is read once and the batch is taken with `Array.prototype.slice.call`, which reads the
  indices once each and ignores a custom `Symbol.iterator`, so a Proxy cannot grow the batch while
  it is being read.
- Every returned list is code-unit sorted, so one batch has one answer.

## What this slice does not do

- It does not watch anything. The caller owns the watcher, its debounce and its buffer.
- It does not re-extract, write, or invalidate a generation. It returns paths; the caller decides.
- It does not read the filesystem. `currentFingerprints` is supplied, so the module stays pure and
  the authoritative scan keeps one owner.

The same rule the issue states for Thai-RAG holds here: hashes and revision reconciliation remain
authoritative, and a notification is a hint that something *may* have changed.
