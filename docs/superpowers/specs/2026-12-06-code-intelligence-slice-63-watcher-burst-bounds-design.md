# Slice 63 — a watcher burst is bounded, and overflow is repaired (#139)

## The problem this closes

`WorkspaceIndexService.startWatch` already owns a recursive `fs.watch` and a debounced
`WorkspaceIndexQueue`, and every event it keeps is resolved by content: the worker re-reads the
path and hashes it, so an event never becomes evidence by itself. Two properties #139 asks for are
still missing:

- **A burst is unbounded.** `WorkspaceIndexQueue` keeps one entry per distinct path with no ceiling,
  and its `status().droppedEvents` is a hardcoded `0`. A tree-wide write (a checkout, a build, a
  `git switch`) can hold thousands of pending paths, and the telemetry promises a drop count that
  can never be non-zero.
- **Overflow cannot be repaired, because nothing overflows.** The queue's doc comment calls it
  "lossless": a distinct path is never dropped. That is only safe while the set is bounded, which it
  is not.

A hint is cheap, lossy and racy; the queue is the wrong place to promise losslessness. The right
promise is the one the rest of #131 makes: **notify says "check this"; content decides truth.**

## The contract

| situation | queue behaviour | repair |
|---|---|---|
| a duplicate path while it is pending | coalesced into the existing entry (`coalescedEvents`) | n/a |
| distinct paths below the ceiling | one pending entry per path, as today | each is rehashed by the worker |
| a distinct path that would exceed the ceiling | the pending set is replaced by one root-rescan entry; the discarded distinct paths are counted in `droppedEvents` | the root entry runs a full authoritative scan |
| further events while the root entry is pending | dropped and counted; the pending root entry already covers them | same full scan |
| the root entry is taken by a worker | `collapsed` clears; the queue accepts distinct paths again, but the rescan runs alone | n/a |
| an event arrives while the rescan runs | it waits in the queue; the rescan holds every worker slot until it finishes | the waiting path is rehashed afterwards |

The overflow repair is the point. A dropped hint is safe **because** the collapse replaces it with
an authoritative rescan of the whole tree, not because hints are allowed to be lost. The queue never
claims a path was indexed when only an event named it.

## Bounds

- `MAX_PENDING_EVENTS` (2000) — the pending set never holds more than this many distinct entries.
  It mirrors `MAX_DIRTY_HINTS` in `@unified-mpc/code-intelligence`; the two packages do not depend
  on each other, so the number is written once per package with the same rationale.
- `maxPendingEvents` is an option so a caller can tighten the ceiling; the queue never widens it in
  tests only.
- While the root entry is pending the set holds exactly one entry, so a storm that keeps writing
  cannot grow it again.

## Why the root entry is a full scan, not a diff

A dropped hint is exactly the case where the queue no longer knows which paths changed. Any answer
built from the surviving set would be a guess about the paths it discarded. The full scan is the
authoritative read that the rest of the subsystem already trusts, and `indexWorkspace(…, { rebuild:
true })` bypasses the "reuse the snapshot while a watcher exists" shortcut that would otherwise
`drain()` the queue from inside its own worker and deadlock.

## The rescan is exclusive

The queue's concurrency exists for cheap per-path rehashes. The root entry is different: it reads the
whole tree and saves the whole snapshot. A path worker saving beside it would produce two
read-modify-write snapshots, and whichever saved last would win — so a path rehashed during the scan
could be overwritten by the scan's older read, and the index would be stale while `status()` said
`watching_clean`. The rescan therefore waits until no worker is in flight, and holds every slot until
it finishes. Blocking only new workers is not enough: a path worker already saving would still
overlap the scan. Events that arrive while it runs are still tracked individually (the collapse ends
when the entry is taken), and they are rehashed after the scan, against the snapshot the scan wrote.

## Freshness stays honest without a new state

`indexFreshness` does not need to read `droppedEvents`. While the root entry is pending,
`pendingEvents > 0`, so the existing `watching_pending` state already reports `stale: true`. While the
rescan runs, `activeWorkers > 0`, and events that arrived during it keep the queue non-empty after
it finishes, so the state stays `watching_pending` until the rehashes land. Only then does it return
to `watching_clean`, backed by content the scans and rehashes actually read. `droppedEvents` stays
cumulative telemetry: it says "a burst was collapsed at some point", not "the index is stale now".

The worker also reports a failed application. `applyWatchEvent` can return `WORKSPACE_NOT_FOUND`,
`PATH_OUTSIDE_WORKSPACE`, `INVALID_INPUT` or `INTERNAL_ERROR`; the queue worker throws on any of
them, so the event counts in `failedEvents` and `freshness` degrades to `watching_degraded` instead
of a repair that did nothing looking healthy.

## What this slice does not do

- It does not add a periodic reconciliation timer for **silently missed** events (a suspended
  process, an inotify queue overflow the kernel never reports to us). That needs a lifecycle and
  cost decision, and it is the next slice.
- It does not change `fs.watch` or add a dependency. The existing watcher and debounce are reused.
- It does not touch `dirty-path-hints.ts`. That module stays the pure reconciler for callers that
  already hold a stored generation and authoritative fingerprints.
