# Slice 61 — observe cancellation during structural indexing (#131)

## Why

Slice 60 recorded the limit: `code_index` holds the shared heavy admission lease for the whole
pass because `indexStructuralWorkspace` had no abort seam, so a client that cancelled waited for a
repository-sized extraction before the slot came back. A heavy verification could then be queued
behind work nobody wanted.

This slice adds the seam and nothing else: no new tool, no new admission class, no store change.

## Contract

`AbortSignal` is optional on every layer, so existing callers are unchanged:

```text
extractStructuralRecords({ …, signal? })
buildStructuralGeneration({ …, signal? })
indexStructuralWorkspace({ …, signal? })
codeIntelligence.index(input, signal?)
```

An aborted request is refused with `PROCESS_TIMEOUT` (`recoverable: true`), the code this build
already uses for a cancelled request (`bootstrapTaskContext`). Once extraction has started the
refusal carries `details.indexedFiles` and `details.totalFiles`, so "how far did it get" is
answered rather than inferred; the port-entry refusal happens before discovery and therefore has
no progress to report.

## Where it is observed

| point | why |
|---|---|
| port entry, before git | the admission lease is already held; a request cancelled before the first read should not wait for ref resolution |
| between extracted files | the pass is a per-file loop, so this is the only place a repository-sized run makes progress |
| before `store.writeGeneration` | a cancel that lands while the last file is parsed still refuses, so nothing is stored after the caller gave up |

The store write is the last step of the pass, so a cancellation never leaves a generation behind:
there is no partial write to roll back.

## Why not per-file cancellation inside parsing

One file is a single synchronous TypeScript parse. Threading a signal into the parser would only
change when the check happens, not how long the current file takes, and the parser is a vendored
third-party surface this slice does not reshape. The between-files check bounds the wait by one
file instead of the whole tree, once discovery and the size gate have finished; a cancel during
those bounded steps is observed at the next check.

## Not in this slice

- Cancelling the `git ls-files` discovery call itself: it is one bounded subprocess with its own
  timeout, not a tree-sized loop.
- Observing cancellation inside the SQLite store write: the write is one transaction after all
  bytes were read, far shorter than the extraction pass.
- A durable cross-process lease (option A of the rollout note): unchanged, and unrelated to
  cancellation.
