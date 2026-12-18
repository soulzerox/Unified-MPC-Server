# Slice 40 — TOCTOU target-state binding for approval spend (#19)

Parent: #19. Previous slices: create-side explanation wiring (#1339), consume
execution port (#1336), broker-backed consume design (#1335).

Status: design only. No code, protocol constant or wiring changes in this slice.

## The gap

The approval gate already binds the *action* and the *scope*: the stored record
is `approved`, unexpired, single-use, its `actionFingerprint` matches the frozen
`{ tool, input }` presented at spend, `isWithinApprovedScope` matches every scope
dimension, and goal liveness is checked before the spend. What it does **not**
check is the state of the *target* the action will touch.

A concrete window:

1. Agent asks to delete `src/generated.ts` (`rm`), or overwrite it with
   `write_file`. The human sees the explanation and approves.
2. Between the decision and the retry, something else replaces
   `src/generated.ts` with a different file, swaps the path for a symlink to
   `/etc/...`, replaces the containing directory, or (for Git) moves `HEAD` /
   switches branch.
3. The retry presents the same frozen `{ tool, input }`. The fingerprint is
   unchanged, the scope is unchanged, so the gate consumes the grant and the
   tool acts on a materially different target than the one explained.

#19 §14 requires the opposite: material target drift must invalidate the
approval, require a fresh request, and explain the changed scope. The existing
fingerprint catches a *mutated action*, not a *changed world*.

## What is feasible and what is not

Filesystem and repository state cannot be made transactable with the approval
store: POSIX has no "hold these paths unchanged while I spend" primitive, and
the broker runs in a different uid with no workspace mount. So the design cannot
eliminate the window between the last check and the actual syscall. It can make
that window as small as the current execution path allows and refuse every
change observable before the spend:

| invariant | determinable | how |
| --- | --- | --- |
| resolved target paths, containment | yes | existing canonical path resolution in `approval-analysis.ts` |
| symlink chain / symlink target | yes | `lstat` + `realpath` of each path and its parents |
| target type, device/inode identity | yes | `lstat` on each named path |
| file content, size, mode | yes | bounded SHA-256 over target bytes |
| directory manifest (entries, types, sizes, links) | yes | bounded depth-first walk (reuses scan caps) |
| Git repo identity, `HEAD` oid, branch, index state | yes | read-only `git rev-parse` / `git status --porcelain=v2` against the resolved workspace repo |
| external systems (remote servers, registries, APIs) | no | not observable here; already recorded as uncertainty at create time |
| arbitrary OS state a script touches (env, temp files, services) | no | action input is frozen; side effects cannot be enumerated |

"Where determinable" therefore means the file/Git families, which are the ones
whose approval explanation already names concrete targets. For an action whose
targets cannot be enumerated, the request keeps its existing uncertainty text
and no target-state digest is claimed.

## Decision

Add a **target-state digest** that is captured at create time, stored with the
record, and re-presented at spend time. The broker compares it inside the same
single-use consume transaction as the existing checks. The digest is **not**
part of the frozen action or `actionFingerprint`: the action identity stays the
exact `{ tool, input }` the human was asked about, and the target state is a
second, separately named binding.

```ts
interface ApprovalTargetState {
  readonly version: 1;
  readonly algorithm: 'unified-approval-target-state/v1';
  readonly digest: string; // sha256:<64 hex>
  readonly kind: 'filesystem' | 'git' | 'composite';
}
```

A digest is a SHA-256 over one canonical JSON document with a domain prefix.
Sorting and normalization are the same rule as the frozen action
(`canonicalJsonStringify`), never platform `readdir` order or raw `stat`
formatting.

```text
sha256("unified-approval-target-state/v1\n" + canonicalJson(targetDocument))
```

### `filesystem` document

Target set = the same concrete paths `buildToolApprovalAnalysis` already
resolves for the action's path-bearing tools (`write_file`, `edit`, `apply_patch`,
file deletes/moves, shell commands whose target paths the analysis extracts).
For each path, sorted by canonical path string:

```json
{
  "path": "/abs/resolved/path",
  "type": "file | directory | symlink | missing | other",
  "dev": 66306,
  "ino": 1234567,
  "mode": 33188,
  "size": 4096,
  "mtimeNs": "1700000000000000000",
  "ctimeNs": "1700000000000000000",
  "symlinkTarget": "/abs/link/destination-or-absent",
  "contentSha256": "sha256:... | absent",
  "entries": ["relative/path:type:size:contentSha256", "..."]
}
```

- A missing target is encoded explicitly (`type: "missing"`), so "deleted before
  approval" and "still absent" are distinguishable and a target that appears
  after approval is drift.
- `entries` is present only for directories, sorted lexicographically, and
  built by the same capped scan already used for blast-radius facts.
- `contentSha256` is over raw file bytes, computed with `opendir`/streaming; it
  is never logged, returned in a presentation, or written to audit events.
- `dev`/`ino` catch replace-by-rename and inode reuse; `mtimeNs`/`ctimeNs`
  catch in-place rewrites; `symlinkTarget` catches retargeted links;
  `entries`/size catch added or removed children.
- Relative paths resolve against the same `activeWorkspaceScope.rootPath` used
  by the create-time analysis. Parent-directory symlinks are resolved before
  `lstat`, so `src/../outside` and symlinked prefix directories normalize to
  the same canonical path; any path escaping the workspace is encoded at its
  canonical outside path, not silently treated as contained.

### `git` document

For tools classified `DESTRUCTIVE_GIT` (and any read/write Git action whose
scope names a repository):

```json
{
  "repoRealPath": "/abs/workspace",
  "gitDir": "/abs/workspace/.git",
  "headOid": "fa0e... | unborn",
  "headRef": "refs/heads/main | detached | absent",
  "branch": "main | detached | absent",
  "indexDigest": "sha256:...",
  "porcelainStatusDigest": "sha256:..."
}
```

`gitDir`/`repoRealPath` catch a worktree or repo swapped underneath the
approval; `headOid`/`headRef` catch branch moves and checkouts; the index and
status digests catch staged/unstaged changes to the path set the explanation
displayed. Read-only inspection uses `execFile` with an argument vector, never
a shell string, and bounded stdout.

### `composite` document

When an action has both path targets and Git state (for example a shell command
that both edits tracked files and runs Git), both sub-documents are included
under sorted keys; a mismatch in either invalidates the grant.

### When no digest is available

`computeTargetStateDigest` returns a discriminated result:

- `{ ok: true, state }` — digest computed;
- `{ ok: false, reason: 'no-targets' }` — action has no enumerable target
  (for example a network mutation or an opaque script); the record stores
  `targetState: undefined` and the existing uncertainty text stands;
- `{ ok: false, reason: 'unbounded' | 'unreadable' | 'unsupported-platform' }`
  — caps were exceeded or state cannot be read. For a path-bearing destructive
  action this is fail-closed at **create** time: no approval request is
  created; the tool refuses with `PERMISSION_REQUIRED` and says the target
  cannot be bounded. Narrowing the action (for example a smaller manifest,
  which is the batch-approval work) is the upgrade path.

## Storage and wire protocol

`ApprovalRequestRecord` gains one optional field:

```ts
readonly targetState?: ApprovalTargetState;
```

It survives round-trip validation in `approval-request.ts` under the same
fail-closed bounds (`version === 1`, known algorithm/kind, `sha256:<64 hex>`
digest; invalid values refuse the record). The SQLite approval repository adds a
nullable `target_state_json` column. Old rows read back with `targetState:
undefined`; no backfill guesses a digest.

This is a broker protocol change, so **version 4**:

- `create` gains `targetState?: ApprovalTargetState` (structure allowlisted:
  `version`, `algorithm`, `digest`, `kind`). The broker validates the shape and
  stores it; it does not recompute it — it has no workspace mount and cannot
  see the caller's filesystem.
- `consume` gains `targetState?: ApprovalTargetState` and the existing strict
  key allowlist is extended only for that field.
- Version 4 is checked before op dispatch exactly like v3 today; v3/v4 mixes
  fail as `unsupported-version`, and broker + runtime upgrade in the same
  release with a fail-closed refusal window, as in slice 37.
- `create` for a record that has `targetState` must carry it on the matching
  `consume`; missing on either side for a path-bearing category is
  `target-drift` (not "skip the check"). Old pending rows without a digest
  cannot be consumed; they expire or are denied. A new request is required.
  This is the same fail-closed stance as an unverifiable action.

The broker never returns the digest in `listPending`, `history` or `decide`
presentations. It is an integrity token, not display data; showing canonical
paths and timestamps already has a presentation surface, and a digest would
invite treating a hash as meaningful to a non-technical user.

## Gate ordering

The `target-drift` check runs after the existing record/fingerprint/scope/
liveness checks and before the atomic spend:

1. existing input validation, record read, state/expiry check;
2. stored `actionFingerprint` vs presented action;
3. `isWithinApprovedScope`;
4. **new:** if `record.targetState` is present, presented `targetState` must
   be present, structurally valid and byte-identically equal to
   `record.targetState`; mismatch or absence → refuse `target-drift`,
   consume nothing and do not execute;
5. **new:** a path-bearing destructive record with no stored `targetState`
   refuses `target-drift` (old-row compatibility is fail-closed);
6. existing atomic `store.consume(...)`.

On `target-drift` the broker also invalidates the grant so it cannot later be
replayed if the filesystem happens to revert: inside the same store
transaction path it transitions the approved row to `cancelled` (existing
`cancel` state rule allows approved → cancelled) and emits the existing
`cancelled` lifecycle event with reason `target-drift`. No new state enum is
needed. The reply carries `target-drift`; the runtime surfaces "approval
invalidated: target changed" and requests a fresh approval with the new
analysis.

`ApprovalExecutionPort.executeApproved` gains the presented target state:
`executeApproved(approvalId, frozenAction, attempt, targetState, now)`.
`createApprovalBrokerExecutionPort` forwards it on the `consume` line. The local
`ApprovalRequestService.executeApproved` path forwards it to
`consumeApprovalForExecution`, which gains an optional expected-vs-presented
comparison in the permissions package. The permissions package remains free of
I/O: it only compares two plain values.

## Producer wiring

`ToolRegistry` is the only place that knows both the routed action and the
active workspace root, so it computes the digest twice from the same helper:

- **create side:** after `buildToolApprovalAnalysis` facts are collected and
  before `approvalRequestCreationPort.requestApproval(...)`, compute target
  state for the tool/input/facts; pass it in the create port input; return the
  digest nowhere in the `PERMISSION_REQUIRED` payload (the explanation stays
  human text).
- **spend side:** in `invokeApproved`, after the existing routed-input and
  policy checks and immediately before `port.executeApproved(...)`, recompute
  from the same tool/input/workspace facts and pass the result. A
  `computeTargetStateDigest` failure at spend time maps to `target-drift`
  (fail closed) rather than `store-failed`, so the message tells the user the
  target could not be verified.
- The digest helper lives next to `approval-analysis.ts` (new
  `approval-target-state.ts`), reading only already-resolved target paths and
  using the existing scan caps. It never re-parses shell input differently
  from the analysis; both callers share one target extraction function so the
  explanation and the integrity check cannot disagree about what "the target"
  is.

## Tests required

Unit (`approval-target-state.test.ts`):

- identical filesystem state produces the same digest across calls; missing
  paths are explicit; entry order is independent of `readdir` order;
- drift table, each case changing exactly one fact and producing a different
  digest: added/removed/modified file, changed size/mtime/mode, directory child
  added/removed, file↔directory swap, symlink retarget, parent-directory
  symlink swap, target appears where absent, target disappears;
- unreadable path returns `unreadable`; cap-exceeded directory returns
  `unbounded`; unsupported platform returns `unsupported-platform`;
- digest output contains a hash only — no raw content or symlink destination
  outside the canonical path document; bounds on input size;
- Git document changes on new commit, branch switch, detached HEAD, staged or
  unstaged worktree change, repo/worktree move.

Store/domain:

- record round-trip accepts/rejects malformed target state; old records without
  `targetState` still read;
- repository persists and reads `target_state_json`; migration from a prior
  schema leaves old rows null.

Gate/broker:

- broker protocol v4 `create`/`consume` strict allowlists accept only the
  `targetState` shape and refuse extra fields; v3/v4 mix refuses
  `unsupported-version`;
- consume with identical digest succeeds exactly once; replay refuses
  `not-approved`;
- consume with changed/missing/malformed digest refuses `target-drift`,
  consumes nothing, executes nothing, transitions the approved row to
  `cancelled`, and emits `cancelled` once;
- destructive path record with `targetState` absent refuses `target-drift`
  (old-row fail closed); non-path record with `targetState` absent keeps
  existing consume behavior;
- create fails closed on `unbounded`/`unreadable` for destructive path actions
  (no pending request created, no execution);
- `listPending`/`history`/`decide` presentation never contains the digest.

Integrated (`tool-registry` / broker integration harness):

- create → approve → mutate target file → `invokeApproved` refuses
  `target-drift`, nothing consumed or executed; new request after the change
  shows the changed scope and succeeds when approved;
- create → approve → unchanged target → `invokeApproved` executes once and
  replay refuses;
- Git destructive tool: branch move between approval and spend refuses
  `target-drift`;
- rendered presentations/PENDING reply lines stay byte-identical in shape; the
  digest is never printed.

## Non-goals and residual risk

- **The last-moment race stays.** State can change after the consume check and
  before the syscall. This closes every drift observable up to the existing
  pre-dispatch point; eliminating the final window needs OS-level locking or
  an execute-in-broker model that #1308 explicitly rejects (the broker must
  never execute model-chosen actions).
- **External targets remain unverified.** Remote API, registry and network
  mutations have no local observable state; their existing explanation marks
  uncertainty. This slice does not invent a digest for them.
- **Opaque scripts.** Shell commands whose targets the analysis cannot
  enumerate already classify conservatively (`UNKNOWN_HIGH_RISK`) and expose
  uncertainty; they keep `no-targets` unless their input carries concrete
  path operands the analysis already extracts. Counting every possible file
  a script could read or write is not attempted.
- **Batch manifests are separate.** A single action over an unbounded target
  set is refused rather than approximated; the #19 §12 manifest-bound batch
  approval is the upgrade path for large bounded sets.
