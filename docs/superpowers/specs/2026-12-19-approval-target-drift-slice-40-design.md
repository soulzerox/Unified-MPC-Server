# Slice 40 — TOCTOU target-state binding for approval spend (#19)

Parent: #19. Previous slices: create-side explanation wiring (#1339), consume
execution port (#1336), broker-backed consume design (#1335).

Status: implemented in slice 41 (#1341) — code, protocol v4 and wiring included.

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
| resolved target paths, containment | yes | shared `extractApprovalTargetPaths` + canonical path resolution in `approval-analysis.ts` |
| symlink chain / symlink target | yes | `lstat` + `realpath` of each path and its parents |
| target type, device/inode identity, workspace/ancestor identity | yes | `lstat` on each named path, workspace root and existing ancestors |
| file content, size, mode | yes | bounded SHA-256 over target bytes |
| directory manifest (entries, types, sizes, links) | yes | bounded depth-first walk (reuses scan caps) |
| Git worktree/common-repo identity, `HEAD` oid, branch, index state | yes | read-only `git rev-parse` (`--absolute-git-dir`, `--git-common-dir`, `--git-path index`) / `git status --porcelain=v2` against the resolved workspace repo |
| external systems (remote servers, registries, APIs) | no | not observable here; already recorded as uncertainty at create time |
| arbitrary OS state a script touches (env, temp files, services) | no | action input is frozen; side effects cannot be enumerated |

"Where determinable" therefore means the file/Git families, which are the ones
whose approval explanation already names concrete targets. For an action whose
targets cannot be enumerated, the request keeps its existing uncertainty text
and no target-state digest is claimed.

## Decision

Add a **target-state digest** that is captured at create time, stored with the
record, and re-presented at spend time. The broker compares it under the same
single-use consume gate as the existing checks. The digest is **not** part of
the frozen action or `actionFingerprint`: the action identity stays the exact
`{ tool, input }` the human was asked about, and the target state is a second,
separately named binding.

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

### Shared target extraction

Targets come from one approval-owned extraction function
(`extractApprovalTargetPaths` in `approval-target-state.ts`), shared by
`buildToolApprovalBlastRadius`, `collectApprovalPathFacts` and
`computeTargetStateDigest`. It is **not** the presentation-only text built by
`buildToolApprovalScopeFacts`, and it is not `PATH_EXTRACTORS` alone.

- Direct path tools keep the existing table (`write_file`, `edit_file`,
  `delete_file`, `move_file`, `copy_file`, `apply_patch`, `lsp_rename`, through
  `requestNamedPaths`).
- Command tools (`shell`, `wsl_exec`, `process_start`, prepared project
  commands) use the same `readCommandSpec` executable/argv parser as
  `classifyCommandRisk`. A single-command mutator whose executable is in the
  existing path-operation table (`rm`/`unlink`/`rmdir`/`del`/`erase`/`shred`,
  `cp`/`mv`/`touch`/`mkdir`/`tee`/`truncate`/`ln`/`install`, and the
  permission-changing commands whose operands are paths) contributes its
  non-option operand paths, so `rm src/generated.ts` is a real target. Unknown
  option syntax, wildcards/globs, shell metacharacters, command substitution,
  script runners or package managers return `unbounded`/`unsupported` for a
  path mutator and create refuses; an opaque script already classified
  `UNKNOWN_HIGH_RISK` returns `no-targets` and keeps its uncertainty text. Git
  commands use the Git document.
- The extracted paths are what the create-time path facts, blast radius and
  target-state digest all consume, so the explanation and the integrity check
  cannot disagree about the target set. Shell operands still also produce their
  existing textual scope facts.

### `filesystem` document

For each extracted path, sorted by canonical path string:

```json
{
  "workspaceRoot": {
    "path": "/abs/canonical/workspace",
    "dev": 66306,
    "ino": 12345,
    "mode": 16877
  },
  "targets": [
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
      "entries": ["relative/path:type:size:contentSha256", "..."],
      "ancestors": [
        { "path": "/", "type": "directory", "dev": 66306, "ino": 2, "mode": 16877 },
        { "path": "/abs", "type": "directory", "dev": 66306, "ino": 123, "mode": 16877 },
        { "path": "/abs/canonical/workspace", "type": "directory", "dev": 66306, "ino": 12345, "mode": 16877 }
      ]
    }
  ]
}
```

- `workspaceRoot` is the canonical `realpath` of `activeWorkspaceScope.rootPath`
  plus its `lstat` identity; a swapped workspace root or worktree is drift even
  when the target itself is `missing`.
- `ancestors` lists every existing directory component on the canonical path
  from the filesystem root down to the immediate parent (bounded depth 128;
  deeper is `unreadable`). It records `path`/`type`/`dev`/`ino`/`mode` for each
  ancestor and includes the nearest existing ancestor when intermediate
  components are missing. Swapping a containing directory while a target is
  absent therefore changes the digest.
- A missing target is encoded explicitly (`type: "missing"`), so "deleted before
  approval" and "still absent" are distinguishable and a target that appears
  after approval is drift.
- `entries` is present only for directories, sorted lexicographically, and
  built by the same capped scan already used for blast-radius facts.
- `contentSha256` is over raw file bytes, computed with `opendir`/streaming; it
  is never logged, returned in a presentation, or written to audit events.
- `dev`/`ino` catch replace-by-rename and inode reuse; `mtimeNs`/`ctimeNs`
  catch in-place rewrites; `symlinkTarget` catches retargeted links;
  `entries`/size catch added or removed children; `ancestors`/`workspaceRoot`
  catch parent/root swaps.
- Relative paths resolve against the same `activeWorkspaceScope.rootPath` used
  by the create-time analysis. Parent-directory symlinks are resolved before
  `lstat`, so `src/../outside` and symlinked prefix directories normalize to
  the same canonical path; any path escaping the workspace is encoded at its
  canonical outside path, not silently treated as contained.

### `git` document

For mutation actions (`mutationKind !== 'read'`) whose extracted target is a
Git repository, including tools classified `DESTRUCTIVE_GIT` and command tools
that invoke Git. Read-only actions do not capture target state: they store
`targetStateRequired: false` and no digest.

```json
{
  "repoRealPath": "/abs/canonical/worktree-root",
  "gitDir": "/abs/.../worktrees/goal-123",
  "commonDir": "/abs/.../.git",
  "gitDirIdentity": { "dev": 66306, "ino": 1234567, "mode": 16832 },
  "commonDirIdentity": { "dev": 66306, "ino": 7654321, "mode": 16832 },
  "indexPath": "/abs/.../worktrees/goal-123/index",
  "headOid": "fa0e... | unborn",
  "headRef": "refs/heads/main | detached | absent",
  "branch": "main | detached | absent",
  "indexDigest": "sha256:...",
  "worktreeChangesDigest": "sha256:...",
  "porcelainStatusDigest": "sha256:..."
}
```

Resolve the repository locations with read-only `git -C <workspaceRoot>
rev-parse` (`--show-toplevel`, `--absolute-git-dir`, `--git-common-dir`,
`--git-path index`) rather than assuming `/abs/workspace/.git`. The worktree
status is read as NUL-delimited porcelain v2 (`-z`, `--untracked-files=all`) and
every reported path is hashed into `worktreeChangesDigest`, so changing the bytes
of an already-dirty or untracked file between approval and spend invalidates the
grant even when the status text itself is unchanged. When the Git action names
explicit path operands, only status paths under those target paths are hashed;
pathless forms such as `git add .` or `git commit -am` bind every reported path. A linked
worktree created by `git worktree add` (Goal Workspace) has a `.git` **file**
pointing to a per-worktree git dir under the common repository. Canonicalizing
`gitDir`, `commonDir` and `indexPath` and recording `dev`/`ino` identity catches
worktree/common-repo swaps as well as branch moves; `headOid`/`headRef` and the
index/status digests catch checkout and working-tree changes. Read-only
inspection uses `execFile` with an argument vector, never a shell string, and
bounded stdout.

### `composite` document

When an action has both path targets and Git state (for example a shell command
that both edits tracked files and runs Git), both sub-documents are included
under sorted keys; a mismatch in either invalidates the grant.

### When no digest is available

`computeTargetStateDigest` returns a discriminated result together with the
create-time eligibility (`targetStateRequired`):

- `{ ok: true, state, required: true }` — digest computed for a path-bearing or
  Git mutation;
- `{ ok: true, state: undefined, required: false }` — action has no enumerable
  local target (for example a network mutation or an opaque script); the record
  stores `targetStateRequired: false` and no `targetState`, and the existing
  uncertainty text stands;
- `{ ok: false, reason: 'unbounded' | 'unreadable' | 'unsupported-platform' }`
  — caps were exceeded, a path mutator had ambiguous operands, or state cannot
  be read. For a path-bearing or Git mutation this is fail-closed at **create**
  time: no approval request is created; the tool refuses with
  `PERMISSION_REQUIRED` and says the target cannot be bounded. Narrowing the
  action (for example a smaller manifest, which is the batch-approval work) is
  the upgrade path.

## Storage and wire protocol

`ApprovalRequestRecord` gains two optional fields (optional only so pre-v4 rows
remain readable):

```ts
readonly targetStateRequired?: boolean;
readonly targetState?: ApprovalTargetState;
```

New records always set `targetStateRequired`; `true` requires a valid
`targetState`, `false` forbids one. A record with both absent is a legacy row.
It survives round-trip validation in `approval-request.ts` under these
fail-closed bounds (`version === 1`, known algorithm/kind, `sha256:<64 hex>`
digest; invalid combinations refuse the record). The SQLite approval repository
adds nullable `target_state_required INTEGER` and `target_state_json` columns
and includes both in the create-replay equality (`sameFrozenRecord`), so a
retried create with the same id and a changed target state is refused instead
of replaying the old stored digest.
Old rows read back with both fields `undefined`; no backfill guesses a digest.

This is a broker protocol change, so **version 4**:

- `create` gains required `targetStateRequired: boolean` and optional
  `targetState?: ApprovalTargetState` (structure allowlisted: `version`,
  `algorithm`, `digest`, `kind`). The broker validates the shape and the
  `true↔present` / `false↔absent` consistency, then stores both; it does not
  recompute the digest — it has no workspace mount and cannot see the caller's
  filesystem.
- `consume` gains `targetState?: ApprovalTargetState` and the existing strict
  key allowlist is extended only for that field.
- Version 4 is checked before op dispatch exactly like v3 today; v3/v4 mixes
  fail as `unsupported-version`, and broker + runtime upgrade in the same
  release with a fail-closed refusal window, as in slice 37.
- For a record whose stored `targetStateRequired` is `true`, `consume` must
  carry a matching valid digest; missing or different is `target-drift` (not
  "skip the check"). For `false`, `consume` must carry no digest; a presented
  digest is `target-drift`. A legacy row with `targetStateRequired` absent
  cannot be consumed at all; it expires or must be re-requested, and a new
  request is created in the v4 shape. This is the same fail-closed stance as an
  unverifiable action.

The broker never returns the digest in `listPending`, `history` or `decide`
presentations. It is an integrity token, not display data; showing canonical
paths and timestamps already has a presentation surface, and a digest would
invite treating a hash as meaningful to a non-technical user.

## Gate ordering

The `target-drift` check runs after the existing record/fingerprint/scope/
liveness checks and before the atomic spend. The permissions gate reads only
plain values and the persisted flags; it never imports the mcp-server path
extractor:

1. existing input validation, record read, state/expiry check;
2. stored `actionFingerprint` vs presented action;
3. `isWithinApprovedScope`;
4. **new:** a legacy record with `targetStateRequired === undefined` refuses
   `target-drift` (pre-v4 compatibility is fail-closed; re-request required);
5. **new:** for `targetStateRequired === false`, a presented `targetState`
   refuses `target-drift`; absence proceeds to step 7;
6. **new:** for `targetStateRequired === true`, a stored digest must be present
   and structurally valid, the presented `targetState` must be present,
   valid, and byte-identically equal; mismatch or absence → refuse
   `target-drift`, consume nothing and do not execute;
7. existing atomic `store.consume(...)`.

On `target-drift` the broker invalidates the grant so it cannot later be
replayed if the filesystem happens to revert.
`ApprovalExecutionFailureReason` gains `'target-drift'`. The domain port adds
one atomically-guarded operation:

```ts
cancelApprovedForTargetDrift(id: string, actionFingerprint: string, now: number): Promise<boolean>;
```

Its SQLite implementation is one `BEGIN IMMEDIATE` transaction whose update
requires `id = ? AND action_fingerprint = ? AND state = 'approved' AND
consumed_at IS NULL`, setting `state = 'cancelled'` and
`decided_at = COALESCE(decided_at, now)`; it returns `true` only when one row
transitioned. Unlike the separate `cancel` and `consume` methods, a racing
spender either consumed before the invalidation (this returns `false`; the gate
reports `not-approved`) or loses to it (gate reports `target-drift`). A store
throw or missing method returns `store-failed`, never executes. No new state
enum is needed.

The permissions gate carries the transition outcome back in its failure result:
`{ ok: false, reason: 'target-drift', invalidated: boolean }` (`invalidated`
true only when `cancelApprovedForTargetDrift` returned `true`). When
`invalidated` is true, the application service reads the record and emits the
existing `cancelled` lifecycle event with a new optional
`ApprovalLifecycleEvent.reason: 'target-drift'` (a bounded enum field, absent
on existing cancellation events). Audit mapping records that reason. A failing
event sink keeps the existing swallowed-event rule: the cancellation and
refusal stand; the event is dropped. If `invalidated` is false, no duplicate
`cancelled` event is emitted.

The broker protocol adds `'target-drift'` to `ApprovalBrokerRefusalReason`,
the response parser allowlist (`APPROVAL_BROKER_REFUSAL_REASONS`) and
`BROKER_CONSUME_REASONS`; without all three the response parser would reject
the broker reply and the runtime port would collapse it to `store-failed`.
The broker only returns `target-drift` after atomic invalidation, so the
runtime execution port maps it back to the discriminated gate result
`{ ok: false, reason: 'target-drift', invalidated: true }`. The runtime reply
carries `target-drift`; it surfaces "approval invalidated: target changed" and
requests a fresh approval with the new analysis.

`ApprovalExecutionPort.executeApproved` appends the presented target state as
an optional fifth argument:
`executeApproved(approvalId, frozenAction, attempt, now, targetState?)`. This
preserves the existing four-argument contract and is expressible in TypeScript
(an optional argument followed by a required `now` would not be).
`createApprovalBrokerExecutionPort` forwards it on the `consume` line. The local
`ApprovalRequestService.executeApproved` path forwards it to
`consumeApprovalForExecution`, which compares the stored requirement/digest with
the presented plain values and invokes the atomic invalidation on drift. The
permissions package remains free of I/O and path extraction.

## Producer wiring

`ToolRegistry` is the only place that knows both the routed action and the
active workspace root, so it computes the requirement and digest twice from the
same helper:

- **create side:** after `buildToolApprovalAnalysis` facts are collected and
  before `approvalRequestCreationPort.requestApproval(...)`, call
  `computeTargetStateDigest` for the tool/input/facts. For a mutation action
  (`mutationKind !== 'read'`) with extracted paths or Git state it returns
  `required: true` plus the digest, or fails closed with
  `unbounded`/`unreadable`/`unsupported-platform`, in which case no approval
  request is created and the tool refuses `PERMISSION_REQUIRED`. Non-path
  mutations and reads produce `required: false` and no digest. Pass
  `targetStateRequired` and, when present, `targetState` in the create port
  input; return the digest nowhere in the `PERMISSION_REQUIRED` payload (the
  explanation stays human text).
- **spend side:** in `invokeApproved`, after the existing routed-input and
  policy checks and immediately before `port.executeApproved(...)`, recompute
  from the same tool/input/workspace facts and pass the result. A
  `computeTargetStateDigest` failure at spend time must still invalidate the
  grant atomically: the registry presents a structurally valid, unpredictable
  (random 256-bit) non-matching sentinel digest through the port so the gate
  refuses `target-drift` and runs `cancelApprovedForTargetDrift`, rather than
  mapping before the port and skipping invalidation. Randomness prevents a
  caller-chosen stored digest from colliding with the sentinel.
- The shared helper lives next to `approval-analysis.ts` (new
  `approval-target-state.ts`), calls `extractApprovalTargetPaths` for targets
  and reads only those already-validated paths with the existing scan caps. It
  never re-parses shell input differently from the analysis: the same
  executable/argv table that classifies risk and the same extraction function
  that renders scope facts feed both create and spend.

## Tests required

Unit (`approval-target-state.test.ts`):

- identical filesystem state produces the same digest across calls; missing
  paths are explicit; entry order is independent of `readdir` order;
- shell extraction: single-command `rm src/generated.ts` / `mv` / `cp`
  contributes concrete paths and a digest; wildcard/globbing/unknown-flag/
  script-runner commands return `unbounded` or `no-targets` per the shared
  rules; opaque scripts stay `no-targets` with uncertainty;
- drift table, each case changing exactly one fact and producing a different
  digest: added/removed/modified file, changed size/mtime/mode, directory child
  added/removed, file↔directory swap, symlink retarget, parent-directory
  symlink swap, workspace-root swap, containing-directory replacement while the
  target is missing, target appears where absent, target disappears;
- unreadable path returns `unreadable`; cap-exceeded directory returns
  `unbounded`; ambiguous path-mutator args return `unbounded`; unsupported
  platform returns `unsupported-platform`;
- digest output contains a hash only — no raw content or symlink destination
  outside the canonical path document; bounds on input size;
- Git document changes on new commit, branch switch, detached HEAD, staged or
  unstaged worktree change, repo/worktree move, and linked-worktree
  (`git worktree add`) gitDir/commonDir/index changes.

Store/domain:

- record round-trip accepts/rejects malformed target state and
  `true↔present` / `false↔absent` consistency; legacy records read both
  fields `undefined`; repository persists `target_state_required` and
  `target_state_json`; migration from a prior schema leaves both null.

Gate/broker:

- broker protocol v4 `create`/`consume` strict allowlists accept only the
  `targetStateRequired` boolean and `targetState` shape and refuse extra
  fields; missing `targetStateRequired` on create or `true` without digest is
  refused; v3/v4 mix refuses `unsupported-version`;
- consume with identical digest succeeds exactly once; replay refuses
  `not-approved`;
- consume with changed/missing/malformed digest refuses `target-drift`,
  consumes nothing, executes nothing, atomically transitions the approved row
  to `cancelled` once (and not when a racing consume won), and emits
  `cancelled` with reason `target-drift` once; event-sink failure keeps the
  refusal;
- legacy approved record (`targetStateRequired` absent) refuses
  `target-drift`; record with `targetStateRequired: false` and no presented
  digest keeps existing consume behavior, while a presented digest refuses
  `target-drift`;
- create fails closed on `unbounded`/`unreadable` for path-bearing or Git
  mutations (no pending request created, no execution);
- `listPending`/`history`/`decide` presentation never contains the digest.

Integrated (`tool-registry` / broker integration harness):

- create → approve → mutate target file → `invokeApproved` refuses
  `target-drift`, nothing consumed or executed, approved row cancelled; new
  request after the change shows the changed scope and succeeds when approved;
- create → approve → unchanged target → `invokeApproved` executes once and
  replay refuses;
- shell `rm src/generated.ts` create/approve/spend binds the concrete target;
  changing that file between approval and spend refuses `target-drift`;
- Git destructive tool: branch move or linked-worktree/common-repo swap
  between approval and spend refuses `target-drift`;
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
- **Opaque scripts.** Simple single-command path mutators are covered by the
  shared extractor; shell commands whose executable is a script runner/package
  manager or whose operands are dynamic/ambiguous remain `UNKNOWN_HIGH_RISK`
  with existing uncertainty. They store `targetStateRequired: false` and
  `no-targets`; counting every possible file a script could read or write is
  not attempted.
- **Batch manifests are separate.** A single action over an unbounded target
  set is refused rather than approximated; the #19 §12 manifest-bound batch
  approval is the upgrade path for large bounded sets.
