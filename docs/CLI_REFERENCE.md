# Unified-MPC CLI Reference Manual

The `unified-mpc` command-line interface provides comprehensive control over the server, dynamic ingestion, policy synchronization, and tool execution.

```bash
# Usage
unified-mpc <command> [subcommand] [flags]
```

---

## 1. System Commands

### `unified-mpc status`
Prints the number of registered workspaces. For diagnostics, use `doctor`.
```bash
$ unified-mpc status
workspaces: 1
```

### `unified-mpc doctor`
Runs the operational diagnostics the runtime itself depends on: operating system, the SQLite core database, Git, ripgrep, the workspace registry, the HTTP MCP port, and Codex. It prints one `[STATUS] id: message` line per check and exits non-zero when a required check fails.

Required checks are `os`, `database`, `ripgrep`, and `mcp-port`. `git`, `workspaces`, and `codex` are informational: missing Git, a clean profile without a registered project, or no Codex install is reported as `WARN` without failing the command. A port already held by the running server is also a `WARN`, so `doctor` stays usable while Unified-MPC is up.
```bash
$ unified-mpc doctor
[PASS] os: linux x64 (6.8.0-1018-azure)
[PASS] database: Unified MCP core operational
[PASS] git: Git ready (/usr/bin/git)
[PASS] ripgrep: ripgrep ready (/usr/bin/rg)
[PASS] workspaces: 1 workspace configured
[WARN] mcp-port: MCP port 18765 is already in use
[WARN] codex: Codex is not installed
```

### `unified-mpc mcp --stdio|--http [--workspace <id-or-path>]`
Starts one MCP runtime in the foreground: `--stdio` for a host-connected STDIO
session, `--http` for the loopback Streamable HTTP endpoint on
`127.0.0.1:18765/mcp`. Exactly one transport flag is required; `--workspace`
selects the Active Project context for the session instead of the registry
default. The packaged entrypoints `unified-mpc-mcp-stdio` and
`unified-mpc-mcp-http` expose the same two transports.

### `unified-mpc help`
`help`, `--help` and `-h` print the command summary.

### `unified-mpc codex doctor`
Optional Codex CLI discovery probe. It prints `Codex available` or
`Codex not installed (optional)`, exits `0` in both cases, and exits `1` only
when discovery itself fails.

---

## 2. Dynamic Ingestion Commands

### `unified-mpc install skill`
Installs an Agent Skill package from a directory or git repository into target IDE skill directories without spawning background daemons. The default target is the canonical `unified-mpc` store; legacy client targets require the explicit `client-local` escape hatch.
```bash
# Syntax
unified-mpc install skill <name> <source-path> [--targets <target1,target2,...>] [--scope global|workspace] [--workspace <path>] [--extension-scope unified|client-local] [--user-confirmed]

# Example: Install skill into the canonical Unified store
unified-mpc install skill agy-customizations /path/to/skill --targets unified-mpc

# Example: Explicit client-local install into legacy client paths (escape hatch)
unified-mpc install skill agy-customizations /path/to/skill --targets antigravity,cursor --extension-scope client-local --user-confirmed

# Example: Install skill into workspace .gemini/skills/ (legacy antigravity path, escape hatch)
unified-mpc install skill local-helper /path/to/skill --targets antigravity --scope workspace --workspace /home/user/project --extension-scope client-local --user-confirmed
```

The install name must match the `name:` declared in the skill's `SKILL.md`
frontmatter. A mismatch is rejected with `CONFLICT` (`reason:
skill-name-conflict`) so the canonical catalog cannot advertise one logical
Skill under two IDs (issue #294).

### `unified-mpc install server`
Installs and registers an executable MCP Server into target IDE configurations. The default target is the canonical `unified-mpc` registry; legacy client targets require the explicit `client-local` escape hatch.
```bash
# Syntax (stdio transport)
unified-mpc install server <name> --transport stdio --command <cmd> [--args <arg1,arg2,...>] [--env <KEY=VAL,...>] [--targets <targets>] [--extension-scope unified|client-local] [--user-confirmed]

# Syntax (SSE or HTTP transport)
unified-mpc install server <name> --transport sse --url <http://endpoint:port/sse> [--targets <targets>] [--extension-scope unified|client-local] [--user-confirmed]

# Example: Install SQLite MCP server
unified-mpc install server sqlite --transport stdio --command uvx --args mcp-server-sqlite,--db,app.db --targets cline,opencode --extension-scope client-local --user-confirmed
```

Legacy client targets (`cursor`, `claude`, `codex`, `cline`, `opencode`, `antigravity`, or `all`) write directly into client-owned paths and are refused unless the explicit `--extension-scope client-local --user-confirmed` escape hatch is supplied. `unified-mpc` targets the canonical Unified store and needs no escape hatch.

---

## 3. Zero-Artifact Pruning Commands

### `unified-mpc prune skill`
Removes an installed skill across target IDE directories and clears residual directories. The default target is the canonical `unified-mpc` store; legacy client targets require the explicit `client-local` escape hatch.
```bash
# Syntax
unified-mpc prune skill <name> [--targets <targets>] [--scope global|workspace] [--workspace <path>] [--extension-scope unified|client-local] [--user-confirmed]

# Example
unified-mpc prune skill local-helper --workspace /home/user/project

# Example: Explicit client-local prune from a legacy client path (escape hatch)
unified-mpc prune skill local-helper --targets claude --extension-scope client-local --user-confirmed
```

Successful results include read-only `legacyDuplicates` listing legacy client Skill directories that still contain the pruned Skill name; the command never deletes those directories for a canonical `unified-mpc` prune.

### `unified-mpc prune server`
Purges the server entry from all target IDE config files and removes its skill links and runtime data. The default target is the canonical `unified-mpc` registry; legacy client targets require the explicit `client-local` escape hatch. The CLI does not own the server process, so it does not signal or kill it; an embedded host that injects a session manager also drops that server's live MCP session.
```bash
# Syntax
unified-mpc prune server <name> [--targets <targets>] [--scope global|workspace] [--workspace <path>] [--extension-scope unified|client-local] [--user-confirmed]

# Example: Explicit client-local prune from legacy client configs (escape hatch)
unified-mpc prune server sqlite --targets cline,opencode --extension-scope client-local --user-confirmed
```

Legacy client targets (`cursor`, `claude`, `codex`, `cline`, `opencode`, `antigravity`, or `all`) delete directly under client-owned paths and are refused unless the explicit `--extension-scope client-local --user-confirmed` escape hatch is supplied. `unified-mpc` targets the canonical Unified store and needs no escape hatch. Pruner guard decisions and allowed client-local removals are recorded in the legacy extension audit ledger.

Data purge moves approved paths into Recovery Trash before success. Successful results include `recoveryStatus: "completed"` and `recoveryIds`; later failure reports `recoveryStatus` as `partial` or `rollback_failed`. Successful results also include read-only `legacyDuplicates` listing legacy client MCP config files that still declare the removed server name; the command never edits those files for a canonical `unified-mpc` prune.

---

## 4. Policy Synchronization Command

### `unified-mpc sync`
Compiles the persisted user-editable P1–Pn runtime policy and synchronizes it idempotently into all connected IDE rule files. Semantic policy IDs remain stable when users reorder execution positions.
```bash
# Syntax
unified-mpc sync [--targets <t1,t2,...>] [--workspace <path>]

# Supported targets: antigravity, cursor, claude, opencode, cline, omp, codex, agents, all (default: all)
# Freebuff uses the OpenCode target's paths.

# Example: Synchronize policy across all clients in workspace
unified-mpc sync --workspace /home/user/my-project
```

---

## 5. Web Control Plane Command

### `unified-mpc web`
Launches the local reactive Web Control Plane SPA daemon on loopback HTTP.
```bash
# Syntax
unified-mpc web [--port <number>]

# Default: http://127.0.0.1:3000/
unified-mpc web --port 3000
```

---

## 6. Headless Tool Execution Commands

### `unified-mpc tools list`
Prints one tab-separated `name<TAB>description` line per available downstream tool.
```bash
$ unified-mpc tools list
read_file	Read file contents
tool_categories	List tool categories
```

### `unified-mpc tools call`
Directly invokes any registered tool headlessly from terminal scripts or non-MCP agents.
```bash
# Syntax
unified-mpc tools call <tool-name> '<json-arguments>'

# Example
$ unified-mpc tools call tool_categories '{}'
{
  "categories": [ ... ]
}
```

---

## 7. Publish Credential Commands

The operator surface for the host-owned HTTP(S) publish credential (#297). The
secret is read from stdin only, never from argv or the environment. Grant
requires a promoted release; see
[PUBLISH_CREDENTIAL_RUNBOOK.md](PUBLISH_CREDENTIAL_RUNBOOK.md) for rotation and
emergency revocation.

```bash
# Grant one short-lived lease. The command prompts without echo on a TTY.
unified-mpc publish-credential grant <remote> \
  --workspace <id-or-path> --username <user> --ttl <seconds>

# Revoke a lease (idempotent). Removes the Secret Service entry first, then
# tombstones the row. An id that was never granted is refused with no audit row.
unified-mpc publish-credential revoke <leaseId>

# Show lease metadata and state without the secret.
unified-mpc publish-credential status <leaseId>
```

Every `publish-credential` command first sweeps leases whose TTL has passed, so
a lease that already expired usually has no row left: `revoke` exits 1 with
`publish-credential-not-found`, and `status` prints `publish credential not
found` and exits 0. `status` can still report `state: expired` for a row that
outlived its TTL, for example when the sweep could not delete its secret, and
`revoked` for a lease revoked before its TTL.

`grant` writes a `publish_credential_grant` audit row, `revoke` writes
`publish_credential_revoke` with result code `SUCCESS`, or `UNVERIFIED` when the
secret was deleted but the lease could not be read back or marked revoked (and
also when the Secret Service delete itself failed), and a credential-bound
publish writes
`publish_credential_use`. The audit rows carry lease metadata only; the secret
never enters them.

---

## 8. Storage Commands

Operator surface for the SQLite file that backs the workspace registry, audit log,
settings and goal runtime. Both commands print their report on stdout; a failure
prints on stderr and exits `1`.

### `unified-mpc storage recover`

Replaces the canonical database with one unambiguous historical SQLite file, for
example after an interrupted upgrade left the runtime reading an empty store.

```bash
$ unified-mpc storage recover
storage recovery not needed
```

When a historical database is present, the command names the source it moved
aside, the destination now in use, and the provenance record it wrote:

```text
storage recovered: /home/operator/.local/share/unified-mpc/legacy.sqlite -> /home/operator/.local/share/unified-mpc/unified-mpc.sqlite
provenance: /home/operator/.local/share/unified-mpc/recovery/provenance.json
```

Recovery refuses to act when more than one candidate matches, or when the
canonical database became populated after the replacement decision, so a rerun
cannot merge two unrelated histories. `storage recovery not needed` is a success
with exit `0`, not a skipped failure.

### `unified-mpc storage metrics [--json]`

Reports physical space for the canonical database. Logical GC deletes rows and
never shrinks the file, so these numbers keep "rows gone" and "bytes reclaimed"
apart.

```bash
$ unified-mpc storage metrics
database	/home/operator/.local/share/unified-mpc/unified-mpc.sqlite
bytes	db=4116480 wal=0 shm=32768 live=3317760
pages	size=4096 count=1005 freelist=195 (798720 bytes, 0.1940)
checkpoint	mode=passive busy=false walPages=0 checkpointedPages=0 truncated=false
compaction	recommended=false reason=none
```

`--json` prints the unprojected metrics document instead of the operator lines:

```bash
$ unified-mpc storage metrics --json
{"measuredAt":"2026-11-04T00:00:00.000Z","inMemory":false,"databasePath":"/home/operator/.local/share/unified-mpc/unified-mpc.sqlite","databaseBytes":4116480,"walBytes":0,"shmBytes":32768,"pageSizeBytes":4096,"pageCount":1005,"freelistCount":195,"freelistBytes":798720,"liveBytes":3317760,"freelistRatio":0.19402985074626866,"checkpoint":{"mode":"passive","busy":false,"walPages":0,"checkpointedPages":0,"truncated":false},"compactionRecommended":false,"compactionReason":null}
```

Any other flag is refused with the usage line and exit `2`, so a typo cannot
silently become a report nobody asked for. The command is evidence only: it never
vacuums, truncates or checkpoints destructively. `compaction.recommended` flips
to `true` only when the freelist is both at least 25% of the file and at least
64 MiB, and `reason` then names the measured bytes, ratio and thresholds.
Compaction itself stays a separate bounded maintenance step under the existing
owner fence.

---

## 9. Canonical Revision Index

Operator surface for the content-addressed canonical store (#210): refs,
revision manifests and file artifacts under `<dataPath>/canonical`. The command
never fetches, so run `git fetch` first — recording an advance to a commit the
ref does not actually point at would make the manifest lie.

### `unified-mpc index revision advance [--ref <ref>] [--repository-id <id>] [--json]`

Resolves the exact commit `--ref` points at (default `refs/remotes/origin/main`),
reads that commit's **Git tree** — not the worktree — hashes every blob, and runs
the advancement gate: classify the delta against the active manifest, persist the
manifest, compare-and-swap the ref, then register the manifest's entries as
content-addressed file artifacts.

```bash
$ unified-mpc index revision advance
canonical refs/remotes/origin/main: promoted
commit 4d1c0a1f8b25e0e4c9a7b3d2f6a1c8e09b7d5f21
tree 7a3f9c1e2d4b6a8f0c5e7d9b1a3f5c7e9d0b2a4c
manifest man:v1:3c9f1e7a5d2b8c4f6a0e2d4c8b6a4f2e0d8c6b4a2f0e8d6c4b2a0f8e6d4c2b0a
repository repo:v1:5b2e8c0a4f6d2b8e0c4a6f8d2b4e6c8a0f2d4b6e8c0a2f4d6b8e0c2a4f6d8b0e
reuse reused=1063 new=3 renamed=0 deleted=0
artifacts reused=890 registered=3 unclassified=173
```

- `reuse reused=…` is the §3 evidence that unchanged paths were *reused*, not
  re-embedded; `renamed=…` counts paths whose content moved to a new path and
  therefore demanded no new artifact.
- `artifacts registered=…` counts only artifacts this pass actually created, so
  a rerun reports `registered=0` and the same `reused=…`. `unclassified=…` counts
  manifest paths the source policy does not classify (binary assets, lockfiles);
  they are reported, never claimed as indexed.
- The command refuses, before writing anything, an unresolvable ref, a tree entry
  that is not a blob (a submodule gitlink has no decided semantics yet), a
  content hash that is not an exact SHA-256, or a repository with no remote and no
  `--repository-id`.
- `--repository-id` pins the trust boundary instead of deriving it from the
  remote URL. Reuse is never claimed across boundaries, so changing it starts a
  new, empty artifact namespace.
- A conflict (another writer advanced the same ref during the pass) and a
  refusal both exit `1`; so does a promotion whose artifact registration was
  refused, because that store is durable but incomplete.

`--json` prints the unprojected report instead of the operator lines:

```bash
$ unified-mpc index revision advance --json
{"status":"noop","repositoryId":"repo:v1:5b2e","targetRef":"refs/remotes/origin/main","commitSha":"4d1c0a1f8b25","gitTreeOid":"7a3f9c1e2d4b","unifiedTreeOid":"9f0e…","revisionId":"rev:v1:…","manifestId":"man:v1:…","reuse":{"reusedPaths":["src/a.ts"],"newPaths":[],"renamedPaths":[],"deletedPaths":[]},"artifacts":{"status":"registered","registered":0,"reused":1,"unclassified":[]}}
```

Exit code `0` means the ref is at that revision and every classified entry has an
artifact record; `1` means the store needs attention; `2` means the arguments
were not understood.

### `unified-mpc index revision list [--json]`

Read-only listing of the revision manifests the store holds, newest first, with
every store root that still references each one: canonical refs, pin reasons,
Goal overlay bases, unsettled index jobs and live Thai-RAG provider
generations.

```bash
$ unified-mpc index revision list
revisions 2
  man:v1:3c9f1e7a5d2b commit 4d1c0a1f8b25 tree 7a3f9c1e2d4b entries 695 created 2026-11-04T00:00:00.000Z
    refs refs/remotes/origin/main
  man:v1:9b1c4f2e7a60 commit 261b4942fe79 tree 5e2a7c9d1b30 entries 692 created 2026-10-30T00:00:00.000Z
    pins rollback
    index-jobs op_reindex
    provider-generations 9628fc78-f52f-428e-b358-bbfb66037150
```

- One summary line per revision: manifest id, commit, Git tree OID, entry count
  and creation time.
- Detail lines appear only when a store still holds the revision: `refs` (ref
  names), `pins` (pin reasons), `overlay-bases` (Goal workspace ids),
  `index-jobs` (operation ids) and `provider-generations` (workspace ids whose
  live Thai-RAG generation was built from the manifest). A revision with no
  detail lines is referenced by nothing — the state a later prune slice would
  collect.
- This is a report, not a health verdict: an empty store prints `revisions 0`
  and exits `0`, and the command never mutates the store.
- Exit `0` for any successful read; `1` when the store cannot be read; `2` for
  arguments that are not `list` plus an optional `--json`.

### `unified-mpc index revision pin <manifest-id> [--note <text>] [--json]`

Adds the operator pin (`user-pin`) to one stored revision. A pin is
reachability evidence for revision prune and artifact GC, not a deletion: a
pinned manifest is reported as a blocking reason and left alone.

```bash
$ unified-mpc index revision pin man:v1:3c9f1e7a5d2b8c4f6a0e2d4c8b6a4f2e0d8c6b4a2f0e8d6c4b2a0f8e6d4c2b0a --note "keep for audit"
pinned man:v1:3c9f1e7a5d2b8c4f6a0e2d4c8b6a4f2e0d8c6b4a2f0e8d6c4b2a0f8e6d4c2b0a reason user-pin
pins user-pin
```

- The command only ever writes `user-pin`. Other reasons (`canonical-ref`,
  `goal-base`, `goal-overlay`, `index-job`, `rollback`) are owned by the store
  that depends on the revision and are never touched by the pin/unpin verbs;
  `index repair` may remove them only when the manifest row is missing
  (see below).
- A well-formed id whose manifest is not stored is refused (`unknown revision
  manifest`) instead of leaving an orphan pin the store verify path would report
  as degraded.
- The pin takes the same single-owner GC lease as `index revision prune` and
  `index gc`, so under that fence it cannot land in the window between a
  prune's pin snapshot and its manifest delete. The lease is a single-host
  read-then-write record rather than an atomic compare-and-swap, so two
  simultaneous acquirers can both be granted; that residual window is inherited
  from the lease primitive. A destructive pass that already holds the lease
  refuses the pin with `gc lease held by ...`; retry after it finishes. The
  manifest is re-read under the fence, so a revision pruned before the pin is
  refused rather than pinned as an orphan.
- Re-pinning refreshes the note and timestamp; the reason is not duplicated.

### `unified-mpc index revision unpin <manifest-id> [--json]`

Removes only the operator pin. Every remaining reason is printed, so a revision
that is still held by a canonical ref or a Goal base is visibly not collectible.

```bash
$ unified-mpc index revision unpin man:v1:3c9f1e7a5d2b8c4f6a0e2d4c8b6a4f2e0d8c6b4a2f0e8d6c4b2a0f8e6d4c2b0a
unpinned man:v1:3c9f1e7a5d2b8c4f6a0e2d4c8b6a4f2e0d8c6b4a2f0e8d6c4b2a0f8e6d4c2b0a
pins none
```

- Unpinning is idempotent: when no operator pin exists the command prints
  `not-pinned` and the remaining reasons, and still exits `0`.
- The manifest does not have to exist. Unpinning a revision whose manifest was
  already deleted cleans up an operator orphan pin, so this command remains the
  narrow repair when only the `user-pin` reason is in the way. `index repair`
  removes every reason from an orphan pin while its manifest stays missing
  (see below).
- Exit `0` for any successful pin or unpin; `1` when the manifest is unknown,
  the GC lease is held or unreadable, or the store cannot be written; `2` for
  arguments that are not `pin|unpin` plus one manifest id and an optional
  `--note` (pin only) or `--json`.

### `unified-mpc index revision prune --dry-run|--apply [--json]`

Plans or executes the prune of revision manifests: every stored revision that no
canonical ref, pin, Goal overlay base, unsettled index job or live Thai-RAG
provider generation still holds. Exactly one mode is required rather than
defaulted.

```bash
$ unified-mpc index revision prune --dry-run
planned (dry-run) pruneable 1 retained 2
prune man:v1:9b1c4f2e7a60
retain man:v1:3c9f1e7a5d2b canonical-ref
retain man:v1:ff0371d8c4e2 pin
retain man:v1:6a2b3c4d5e6f provider-generation
```

- `--dry-run` prints `prune` candidates and never writes. `--apply` takes the
  single-owner GC lease and re-reads refs, pins, overlay bases and manifest rows
  inside the fenced pass, deleting only the manifests that are still
  unreachable, so a `pin` or `advance` created after the plan is retained. The
  index-job and provider-generation ledgers are snapshotted immediately before
  the pass takes the lease, the same pre-fence window `index gc --apply` and
  `index gc expire --apply` accept. The lease window is renewed as the pass
  deletes, so a long prune cannot silently outlive its fence.
- Only revision manifest JSON is deleted. Content-addressed artifacts are shared
  and stay with artifact GC, which re-checks reachability after quarantine.
- An apply prints `applied pruneable N removed N retained N`, then one
  `removed <id>` line per deleted manifest and the `retain` lines. A refused
  pass prints `refused <reason>`: another owner holds the lease, the fence
  record is unreadable, the index-job or provider-generation ledger cannot be
  read, or the pass ran without a lease.
- A manifest row that exists but cannot be deleted fails the pass with the
  failing path in the error, so `removed` never claims a row that is still on
  disk.
- `retain` lines name why the planner kept a revision: `canonical-ref`, `pin`,
  `overlay-base`, `index-job` or `provider-generation`.
- A plan with nothing to collect prints `planned (dry-run) pruneable 0 retained N`
  and still exits `0`.
- A pin that lands while `--apply` holds the lease is refused (`gc lease held by
  ...`), because the pin takes the same fence the pass holds; a pin that lands
  before the pass takes the lease is visible to its registry snapshot. Apart
  from the lease's inherited double-grant race, the pin and the pass cannot
  interleave in the snapshot/delete window.
- Exit `0` for a plan or a completed pass; `1` when the pass refuses, the store
  cannot be read, or a manifest cannot be deleted; `2` when neither mode, both
  modes, or another argument is given.

### `unified-mpc index repair --dry-run|--apply [--json]`

Plans or removes the one degraded state the store can safely repair on its own:
a revision pin whose manifest row is missing. While the row stays missing, every
reason on that pin is removed; because the row is re-checked before each
removal, a manifest re-created mid-pin keeps its remaining reasons. Exactly one
mode is required rather than defaulted.

```bash
$ unified-mpc index repair --dry-run
planned (dry-run) orphan-pins 1
repair man:v1:9b1c4f2e7a60 user-pin
dangling-refs 0
missing-overlay-bases 0
```

- `--dry-run` prints `repair` lines for the orphan pins it would remove and
  never writes or takes the GC lease. `--apply` takes the single-owner GC lease
  and removes reasons from those pins under it, renewing the lease as it
  removes.
- A pin is only removed when its manifest is genuinely missing. The manifest
  store is strict-read (a tolerant store is refused), so a corrupt manifest row
  aborts the pass with nothing removed instead of looking like a missing row.
  Classification of every pin finishes before the first unpin, and the row is
  re-checked immediately before each unpin, so a row re-created mid-pin keeps
  the remaining reasons instead of losing them. A lease loss or write failure
  after removals begin can leave those removals in place; re-running is
  idempotent.
- Pin records are read strictly too. An unreadable record, a record with no
  valid pin entries, or a file name that is not the canonical lowercase
  manifest id refuses the pass, because reading the reasons from the lowercased
  path would otherwise look like "no reasons" and report `applied orphan-pins
  0` while the pin still degrades the store. The record is read strictly again
  before each reason is removed.
- Removing an orphan pin is deliberately not reachability-neutral: artifact-key
  GC treats every pin id as retention evidence, and `assembleGcRoots` refuses
  the whole pass while a pinned manifest is missing. The repair releases
  artifacts bound only to the missing manifest to the normal GC grace window
  and unblocks GC. No live ref, overlay or index job can reach those bindings.
- The lease acquire is read-then-write, like revision prune, so the
  single-owner guarantee has the same narrow double-grant window documented
  there.
- `dangling-refs` and `missing-overlay-bases` are reported, never deleted. A
  dangling ref must be re-advanced by its owning revision gate, and a Goal
  overlay with a missing base still holds dirty state; deleting either would
  discard evidence or uncommitted work.
- An apply prints `applied orphan-pins N` and one `removed <id> <reasons>` line
  per pin from which it removed at least one reason, listing only the reasons it
  removed. A pin re-created before its first removal is absent; a pin re-created
  mid-removal still appears with just the reasons already removed. A refused
  pass prints `refused <reason>`: another owner holds the lease, the fence
  record is unreadable, or the pass ran without a lease.
- Exit `0` only when the store is healthy after the plan or pass. It exits `1`
  for a refusal, for an unreadable store, or when dangling refs or missing
  overlay bases remain, so a repair that cannot fully heal the store is visible
  to scripts.
- `2` when neither mode, both modes, or another argument is given.

### `unified-mpc index gc --dry-run|--apply [--grace <duration>] [--json]`

Plans the artifact GC cycle: the content hashes and repository-scoped artifact
keys reachable from every retained revision (canonical refs, pins, Goal overlay
bases, unsettled index jobs, live Thai-RAG provider generations), and the ones
no retained revision references.
`--dry-run` prints that plan; `--apply` writes the unreachable set to the
quarantine ledger under the single-owner cleanup lease. Exactly one mode is
required rather than defaulted, so the verb never becomes a mutation by
omission.

```bash
$ unified-mpc index gc --dry-run
planned (dry-run) reachable 693 unreachable 2 artifact-unreachable 2
unreachable 9b1c4f2e7a60
unreachable ff0371d8c4e2
artifact-unreachable repo:v1:documented file:v1:9b1c4f2e7a60
artifact-unreachable repo:v1:documented file:v1:ff0371d8c4e2
```

- `unreachable` lines are content hashes and `artifact-unreachable` lines carry
  the owning repository, because an artifact key is only resolvable inside one
  trust boundary. The same content can appear in both id spaces.
- Chunk artifacts are excluded. The Thai-RAG index owns semantic chunks and the
  artifact-key planner only reads file bindings, so listing them here would mark
  every chunk collectible.
- A refusal (no reachability roots, a root manifest missing on disk, no
  artifact reachability evidence, an artifact record, index-job ledger or
  provider-generation ledger that cannot be read) prints `refused <reason>` and
  exits `1`: a GC plan that cannot prove reachability must not look like an
  empty plan. A skipped corrupt record would hide both a candidate and the
  bindings that keep live artifacts reachable.
- The plan is advisory: a concurrent `advance`, `pin` or index job can change
  reachability, so re-run it before acting on it.
- Exit `0` for any plan; `1` when the plan is refused or the store cannot be
  read; `2` when neither mode is given, both are given, or another argument is
  unknown.

### `unified-mpc index gc --apply [--grace <duration>] [--json]`

The mutating pass. Takes the GC lease, re-plans against the roots it reads at
that moment, and appends the unreachable content hashes and artifact keys to the
quarantine ledger with one shared grace deadline. Existing rows keep their
original quarantine time, so re-running the pass never extends a deadline.

```bash
$ unified-mpc index gc --apply --grace 7d
applied quarantined 2 artifact-quarantined 2
quarantined 9b1c4f2e7a60
quarantined ff0371d8c4e2
artifact-quarantined repo:v1:documented file:v1:9b1c4f2e7a60
artifact-quarantined repo:v1:documented file:v1:ff0371d8c4e2
```

- `--grace` sets the quarantine window: `<n><s|m|h|d>`, default `7d`, zero
  rejected. Nothing is deleted here; `index gc expire` is the step that
  releases due rows after a reachability re-check. A window that would place
  the deadline outside the range a date can represent is refused instead of
  writing a row that can never expire.
- A dry run does not accept `--grace`: it stamps no deadline.
- A held or unreadable lease prints `refused gc lease ...` and exits `1` before
  anything is written. Concurrent passes therefore cannot quarantine from two
  reachability snapshots at once. The window is renewed while the pass is still
  planning or writing, so a long cycle cannot let the fence expire underneath
  it.
- Exit `0` when the pass wrote its plan; `1` when it is refused; `2` for a usage
  error.

### `unified-mpc index gc expire --dry-run|--apply [--json]`

Plans or performs the deletion step for the quarantine ledger: rows whose grace
deadline has passed and that are still unreachable when reachability is
re-checked now, plus the rows retained because they are still inside grace or
became reachable again. Exactly one mode is required: this is the destructive
step, so it must not become a mutation by omission.

```bash
$ unified-mpc index gc expire --dry-run
planned (dry-run) expired 2 retained 1
expire 4d1c0a1f8b25
expire repo:v1:documented file:v1:9b1c4f2e7a60
retain repo:v1:documented file:v1:ff0371d8c4e2
```

- `expire` rows are release-and-delete candidates, not deletions.
- A bare id is a content hash; a repository plus artifact key is the
  repository-scoped artifact row.
- Reachability is re-checked in this pass, so an artifact that became live again
  after quarantine is `retain`ed even after its deadline. A refused plan (no
  reachability roots, a root manifest missing on disk, an unreadable ref/pin/
  overlay/index-job/provider-generation ledger, or an artifact record that
  cannot be read) prints `refused <reason>` and exits `1`; nothing is released.
- Exit `0` for any plan; `1` when the plan is refused or the ledger cannot be
  read; `2` when neither mode is given, both are given, or another argument is
  unknown.

#### `unified-mpc index gc expire --apply [--json]`

The destructive pass. Takes the GC lease, re-checks reachability, then releases
every due row and calls the delete callbacks before removing it from the ledger.

```bash
$ unified-mpc index gc expire --apply
applied due 2 released 2 retained 1
released 4d1c0a1f8b25
released repo:v1:documented file:v1:9b1c4f2e7a60
retain repo:v1:documented file:v1:ff0371d8c4e2
```

- Artifact-key rows delete the canonical artifact record (the store's physical
  delete). Content-hash rows release the ledger entry only: the canonical store
  holds no content-addressed bytes — Git owns the file content — so there is
  nothing else to delete.
- A row whose grace deadline cannot be placed on the timeline is retained, not
  deleted: `index gc status` reports the same row as `until unreadable`, so a
  destructive pass that expired it would contradict the read-only surface. Such
  a row can never become due, so an operator has to remove it from
  `quarantine/candidates.json`; `index gc --apply` refuses a `--grace` window
  that would stamp one, so a build with that check cannot create the state. A
  store written by an older build that accepted such a window can still carry
  these rows across the upgrade.
- A record delete that fails for any reason other than "already gone" aborts the
  pass: the row stays in the ledger, `failed to delete canonical artifact ...`
  reports the key, the repository and the cause, and the lease is still
  released. An already-missing record is a no-op, so re-running converges.
- A ledger that cannot be read (permission error, corrupt JSON, non-array
  document) exits `1` instead of being reported as an empty ledger: `due 0` must
  never stand in for "the ledger is unreadable".
- Reachability roots and artifact records are read strictly: a ref, pin,
  overlay, index-job or provider-generation ledger file, or an artifact record,
  that cannot be read refuses the pass instead of being dropped. A dropped root
  or binding would make live artifacts look unreachable and get them deleted.
- A due artifact-key row without a wired record delete refuses the pass: the
  row is never released as "deleted" while its record survives.
- A held or unreadable lease prints `refused gc lease ...` and exits `1` before
  anything is released. The lease is released afterwards even when the pass
  refuses partway, and its window is renewed at each delete, so a long pass
  cannot silently outlive its fence. A pass that loses the fence to a newer
  generation stops before the next delete. Artifacts deleted before the abort
  stay deleted, and every due row stays in the ledger because the ledger is
  released only after the whole delete loop, so a retry re-processes the due
  set (an already-deleted record is a no-op).
- Retained rows stay in the ledger, so a later run can delete them once their
  deadline passes or their reachability is settled. That does not hold for a row
  whose deadline is unreadable: it is retained forever, as described above.
- Exit `0` when the pass applied; `1` when it is refused or the ledger cannot be
  read; `2` for a usage error.

### `unified-mpc index gc status [--json]`

Read-only snapshot of the two inputs that decide whether a destructive pass is
safe right now: the GC lease record and the quarantine ledger. It never takes
the lease, never releases a row and never judges reachability, so it is safe to
run at any time, including while a pass is running.

```bash
$ unified-mpc index gc status
gc status: healthy
lease free
quarantine 2 (due 1, in-grace 1)
  due 4d1c0a1f8b25 until 2026-11-03T00:00:00.000Z
  in-grace repo:v1:documented file:v1:9b1c4f2e7a60 until 2026-11-11T00:00:00.000Z
```

- `lease free` — no holder. `lease held by <owner> until <deadline>
  (generation <n>)` adds `expired` once the deadline has passed: an expired
  record is takeable by the next `--apply`, so a status that said "held" would
  claim a fence that would not hold. `lease released by <owner> at <time>`
  describes a retired record, which still keeps the generation monotonic.
- `due` rows have passed their grace deadline and are still in the ledger;
  `in-grace` rows are not candidates yet. A row whose own deadline cannot be
  placed on the timeline — an unparseable `quarantinedAt`, a grace that is not a
  finite number, or a sum outside the range a `Date` can represent — prints
  `until unreadable` and is never counted as due. The expire passes use the same
  rule, so a row this snapshot calls unreadable is retained, not deleted.
- Reachability is not evaluated here. `index gc expire --dry-run` owns that
  verdict, so `due 2` means "two rows would be re-checked", not "two deletions".
- An unreadable ledger throws and exits `1` instead of reporting `due 0`.
- A corrupt lease record prints `lease corrupt` and `gc status: degraded`, and
  exits `1`: the next `--apply` will refuse on it, so this is a real answer
  rather than a transient error.
- Exit `0` for any healthy snapshot, `1` when the lease record is corrupt or a
  store cannot be read, `2` for a usage error.

### `unified-mpc index status [--json]`

Read-only snapshot of the canonical store: the health verdict, every active ref
with its revision, tree and manifest identity, every Goal overlay with its
pinned base and drift state, every unsettled index job with its manifest
liveness, the store counts, and every blocking id. The verdict comes from the
store's own consistency check, so a dangling ref, a Goal overlay whose pinned
base manifest is gone, or a pin whose manifest is missing is reported as
`degraded` rather than guessed at.

```bash
$ unified-mpc index status
canonical store: healthy
refs 1
  refs/remotes/origin/main man:v1:3c9f1e7a5d2b commit 4d1c0a1f8b25 tree 9a2b8c7d6e5f entries 412 pinned rollback
manifests 7
pins 1
overlays 1
  goal goal_01J9ZQ base man:v1:3c9f1e7a5d2b commit 4d1c0a1f8b25 entries modified=2 added=1 deleted=0 base=live updated 2026-11-07T09:30:00.000Z
quarantined 0
active-jobs 1
  op_reindex man:v1:3c9f1e7a5d2b active opened 2026-11-07T09:31:00.000Z manifest=present
dangling-refs 0
missing-overlay-bases 0
orphaned-pins 0
```

- Counts are always printed; the offending ids (`dangling-refs`,
  `missing-overlay-bases`, `orphaned-pins`) are listed under their count only
  when present.
- A ref line keeps revision (`commit`), tree (`tree`) and manifest
  (`manifestId`, `entries`) identity apart, and names the pin reasons retaining
  that manifest. A dangling ref prints `manifest-missing` instead of a guessed
  tree.
- An overlay line identifies the Goal and its pinned base, counts overlay
  entries by kind, and reports `base=live`, `base=drifted` or `base=missing`.
  `drifted` means the base no longer matches the live ref — the same condition
  Goal admission refuses. It is reported, not counted as `degraded`, because
  whether drift must block a long-running Goal is a product decision.
- An index-job line reports whether the manifest the job pins is still stored
  (`manifest=present` or `manifest=missing`).
- Reused versus newly embedded chunks, renamed paths, failures and
  incompatibility/rebuild reasons are provider-owned (§13) and are
  deliberately absent: status never fabricates a semantic counter.
- A quarantine ledger that cannot be read exits `1` with the error instead of
  printing fabricated counts: `quarantined 0` must never stand in for
  "unreadable ledger".
- `quarantined` counts rows waiting for GC, and `active-jobs` counts unsettled
  index jobs — neither is claimed as indexed content.
- Exit `0` only for `healthy`; `1` for `degraded`, after printing the report; `2`
  for arguments that are not `status` plus an optional `--json`.
- `--json` prints the unprojected `CanonicalStatusReport` instead of the
  operator lines.

### `unified-mpc index job list [--json] [--workspace <id>] [--limit <n>]`

Read-only view of Unified's durable Thai-RAG index-job ledger. `index status`
reports canonical store state (refs, overlays, retention); this reports the
builds that actually produced an index: how much was reused from the embedding
cache, how much was newly embedded, which files were skipped and why a job
failed. The record survives provider restarts, so a failure is still readable
after the live provider job is gone.

```bash
$ unified-mpc index job list --limit 2
jobs 42
shown 3
  idx_umcp_14d6e4aacbc64c5d running workspace 9628fc78-f52f-428e-b358-bbfb66037150 owner unified-mpc:3260190 provider idx_d1668d26 reason explicit_request started 2026-11-07T06:29:44.560Z progress 2026-11-07T06:32:43.594Z
    files indexed=120 skipped=4 total=700
    cache hit-files=95 hit-chunks=880 miss-files=25 miss-chunks=190 new-files=25 new-chunks=190
    miss-reasons artifact_missing=25
  idx_umcp_0005cb500f3b41bf failed workspace f4460793-d046-4dcc-b02f-5fadce80283a owner unified-mpc:3260190 reason alias_created_or_repaired started 2026-11-07T03:02:15.640Z finished 2026-11-07T03:02:15.933Z
    error Native Thai-RAG code_index failed: Workspace path /home/alpha/repos/Unified-MPC-Server/.unified-mpc/worktrees/goal-7bfa903721ebe914ef858ee71ad4afcdcb3852d7 is not a directory.
  idx_umcp_7f21ba0d4c9e3311 completed workspace 9628fc78-f52f-428e-b358-bbfb66037150 owner unified-mpc:3260190 reason startup_verification started 2026-11-07T02:40:03.120Z finished 2026-11-07T02:52:47.008Z
    files indexed=0 skipped=700 total=700
```

- `jobs` counts the rows the filter matched. `shown` appears only when the
  bounded listing is shorter than that, so a short history never looks
  truncated. `legacy-unavailable` appears only when rows written before the
  canonical contract exist; they are counted, never attributed to a workspace
  or described with metrics they do not carry.
- Every active row is listed regardless of `--limit`; only terminal history is
  bounded (default `20`, maximum `200`), newest first.
- `--workspace` accepts only the canonical workspace UUID issued by
  registration. A name or path is a usage error rather than a filter that
  silently matches nothing.
- Counters are printed only when the row recorded them: absent is not `0`.
  `running` is the persisted status and `progress` is the last owner-verified
  write, so a stale timestamp is the honest liveness signal. The raw provider
  completion payload is not rendered; `--json` prints the whole
  `ThaiRagIndexJobListing` including `result`.
- The listing never migrates, reaps or rewrites the ledger. A CLI read runs in
  a different process from the runtime owner, so persisting a snapshot there
  could clobber progress the live owner recorded after the read; reaping still
  happens on the runtime's next admission check.
- A failed job is history, not a store failure: exit `0` for any readable
  ledger, `1` when the ledger cannot be read (a corrupt ledger never prints an
  empty history), `2` for usage errors.
- Renamed/deleted path classification and semantic artifact identity remain
  provider-owned (§13). `index revision advance` reports the revision delta;
  this command reports only counters Unified itself recorded.

### `unified-mpc index space [--json]`

Read-only logical counterpart to `storage metrics`: it counts what the canonical
store retains, not how many bytes the SQLite file occupies. Manifests are
classified by the prune planner (retained by a ref, pin, Goal overlay base,
live index job or live provider generation vs prunable) and file artifacts by
the GC reachability planner (reachable vs unreferenced). Nothing is deleted and
no physical fact is claimed.

```bash
$ unified-mpc index space
logical space: measured
manifests total=3 retained=2 prunable=1
artifacts total=4 reachable=3 unreferenced=1
bytes reachable=unmeasured unreferenced=unmeasured
```

- `bytes ... unmeasured` is the honest answer when the store has no measured size
  for every counted artifact; a partial sum would read as a smaller store than it
  is. The numbers never stand in for "the database file shrank" — row deletion
  and revision prune leave the file size to `storage metrics`.
- `refused <reason>` exits `1`: when a reachability root manifest is missing or a
  store cannot be read, a zero-retention count would make every artifact look
  deletable. A corrupt or unreadable artifact or manifest record refuses the
  report as well — skipping it would print a smaller store as if it had been
  measured.
- Artifact counts are content hashes deduped across trust boundaries, which is
  the space the reachability planner consumes; repository-scoped artifact-key
  reachability stays with `index gc`. Chunk (semantic) artifacts are excluded:
  their lifecycle belongs to the Thai-RAG GC boundary, so counting them here
  would report every one of them as unreferenced.
- `--json` prints the unprojected `LogicalSpaceReport` instead of the operator
  lines.
- Exit `0` for `measured`, `1` for `refused` or an unreadable store, `2` for
  arguments that are not `space` plus an optional `--json`.

### `unified-mpc index maintenance (--dry-run | --apply) [--json]`

One bounded, operator-triggered maintenance pass over the canonical store. It
measures the database and the free space on the data filesystem, then runs the
maintenance cycle: headroom pre-flight, the single-owner GC fence, one
resource-admission lease, GC under that same fence, physical SQLite compaction
when the pressure gate admits it, and post-maintenance verification with strict
manifest reads. Nothing schedules itself; this command is the trigger.

```bash
$ unified-mpc index maintenance --dry-run
completed (dry-run) verification healthy manifests 1
compaction planned (pressure-justified)
planned (dry-run) reachable 3 unreachable 1 artifact-unreachable 0
unreachable <sha256>
```

Physical compaction is `VACUUM` followed by `wal_checkpoint(TRUNCATE)`, so the
rebuilt database is copied back out of the WAL and the WAL is reclaimed. The
line reports measured before/after bytes, reclaimed bytes and the freelist
before/after. A reader that blocks the truncate adds
`checkpoint busy (WAL not truncated)`; the pass never claims reclamation it
could not prove, and a later maintenance run retries. A `VACUUM` that reports
the database busy is a successful `compaction skipped (reader-pressure): ...`
verdict, not a failure of the GC pass around it.

- Exactly one of `--dry-run` or `--apply` is required; any other shape exits `2`.
- The pass is pressure-gated. While a reader is active or the checkpoint is
  busy it prints `skipped reader-pressure` (a later run retries); otherwise,
  below the compaction threshold it prints `skipped below-threshold`. Neither
  skip runs GC. `index gc --apply` remains the unconditional GC verb.
- `--dry-run` still takes the fence and the admission decision — the safety
  decision must be the same one an apply takes — but runs GC in plan mode and
  verifies read-only.
- `--apply` quarantines with the default seven-day grace window
  (`DEFAULT_GC_GRACE_MS`); the cycle has no `--grace` flag.
- A refusal prints `refused <reason>: <detail>` and exits `1`. The detail is the
  deciding component's own evidence: required vs free bytes, the fence holder
  and expiry, the admission reason, the GC planner's reason, the compaction
  error (`compaction-failed`), or the degraded dangling-ref/overlay/pin counts.
  If compaction fails and verification is also degraded, the refusal is
  `verify-degraded` and its detail carries both diagnoses. If verification
  itself throws while diagnosing a compaction failure, the refusal stays
  `compaction-failed` and its detail carries the compaction error followed by
  `verification threw: <error>`. The token alone is not the diagnosis.
- `completed` and `skipped` exit `0`.
- `--json` prints the unprojected `MaintenanceCycleReport`, including the
  refusal detail.

---

## 10. Skill Inventory Audit

### `unified-mpc skill audit [--json]`

Read-only inventory of every Skill directory this host can discover, grouped by
the `name` each `SKILL.md` declares. It answers the question the canonical
registry cannot: for one logical Skill name, which directories advertise it,
what full-directory content each one has, and whether the canonical copy holds
the same content as its legacy siblings. Nothing is imported, pruned, deleted
or chosen — a divergent group is reported for human review.

```bash
$ unified-mpc skill audit
skill inventory: 391 directories across 10 roots, 188 declared names
  unique 81 · identical 63 · divergent 43 · unverified 1
canonical 74 matching · 27 diverging · 74 only copy · 12 absent · 0 duplicate · 1 unverified
names needing a decision (56):
  ask-matt  [divergent] canonical diverges  variants 5
    <fingerprint>  claude-skills             /home/user/.claude/skills/ask-matt/SKILL.md
    ...
use --json for the full inventory, including identical and unique names
```

- Copies are grouped by the declared `name`, not by directory name, so two
  folders that advertise one Skill are reported as one logical name. The
  canonical identity convention is `skill:<declared name>`.
- `classification` counts distinct full-directory fingerprints: `unique` (one
  copy), `identical` (several copies, one fingerprint), `divergent` (several
  fingerprints), `unverified` (a copy could not be fingerprinted, so no variant
  count is claimed — the operator line prints no `variants` value for it).
- Full-directory fingerprints record a symbolic link as its relative path plus
  target string without following it, so a client tree containing symlinked
  tool artifacts still gets a content fingerprint. A copy that fails to read, or
  contains an entry that is neither a file, directory nor symbolic link, remains
  `unverified`.
- `canonicalState` relates the canonical copy to its legacy siblings:
  `duplicate` (two canonical directories declare one name), `unverified`,
  `absent`, `only-canonical`, `matches`, `diverges`.
- `unverified` outranks `absent` and `only-canonical`: an unfingerprintable copy
  stops the audit before it would claim where the canonical copy is, so a name
  with no canonical copy at all is counted as `unverified` rather than `absent`,
  and `absent` only counts names the audit could fully fingerprint.
- The `canonical` operator line partitions the declared names by
  `canonicalState` — `matching`, `diverging`, `only copy`, `absent`,
  `duplicate`, `unverified` — so the six counts always sum to
  `declaredNames`. `matching` means a legacy copy holds the canonical content;
  a name served only by the canonical root is counted as `only copy`, never as
  matching. `--json` additionally reports `canonicalPresentNames` (every name
  with a canonical copy) and the same buckets in `summary`.
- `--canonical-root <path>` audits a specific canonical tree instead of the
  runtime's own; `--workspace <path>` adds that workspace's workspace-local
  Skill roots to the audit.
- The operator lines list only the names that need a decision: any `divergent`
  or `unverified` name, a `duplicate` or `diverges` canonical relationship, and
  a name with no canonical copy (`absent`), which the operator has to import or
  declare intentionally client-local. An `identical` name the canonical root
  matches, and a name only the canonical root serves (`only-canonical`), are
  counted only. `--json` prints the complete `SkillInventoryAuditReport`,
  including identical and unique names.
- Exit `0` normally, `1` when two canonical directories advertise the same
  logical name (`duplicateCanonicalNames > 0`), `2` for argument errors.
  Divergence on its own is the expected state of a host that still keeps its
  legacy roots, so it never fails the command.

---

## 10.1 MCP Legacy Drift Audit

### `unified-mpc mcp audit [--json]`

Read-only comparison of every legacy MCP client config this host can discover
against the canonical MCP registry, including Codex global/workspace `mcp.json`
targets. Discovery normally collapses one server name to its winning source;
the audit turns that off so a legacy copy that bypasses Unified is reported
instead of hidden. Nothing is imported, pruned or rewritten.

```bash
$ unified-mpc mcp audit
mcp config drift: 12 declared names across 4 client sources
  unique 7 · identical 2 · divergent 3 · unverified 0
canonical 4 matching · 3 diverging · 2 only copy · 3 absent · 0 duplicate · 0 unverified
legacy duplicates 7
names needing a decision (8):
  serena  [divergent] canonical diverges  legacy duplicate  variants 2
    <fingerprint>  cursor                   enabled
    <fingerprint>  unified-mpc-registry     enabled
use --json for the full inventory, including identical and unique names
```

- `canonicalState` relates the canonical registry entry to the legacy copies
  advertising the same name: `duplicate` (more than one registry entry declares
  the name), `unverified` (registry entry has no fingerprint), `absent` (no
  registry entry), `only-canonical` (no legacy client copy remains), `matches`
  (a legacy copy has the canonical fingerprint), `diverges`.
- `legacyDuplicate` marks the #75 drift: the canonical registry owns a name
  while at least one legacy client config still declares it. Parent-owned
  `unified-mpc-settings` is not counted as a legacy copy.
- `--json` prints the full `McpLegacyDriftReport`; `--workspace <path>` adds
  that workspace's workspace-local MCP configs to the audit.
- Exit `0` normally, `1` when a canonical duplicate or a legacy duplicate
  remains (`duplicateCanonicalNames > 0 || legacyDuplicateNames > 0`), `2` for
  argument errors.

---

## 10.2 Legacy Extension Guard Audit

### `unified-mpc extensions audit [--json] [--limit <n>]`

Read-only view of the `legacy_extension_mutation` audit events recorded by the
#75 legacy-path guard and the installer escape hatch. It shows blocked bypass
attempts, confirmation-required attempts, and allowed client-local mutations
with the originating actor/session, requested path, and canonical operation.

```bash
$ unified-mpc extensions audit
legacy extension guard: 2 events (1 blocked · 0 confirmation required · 1 client-local allowed)
  2026-12-21T00:00:00.000Z  blocked  skill install  cursor  .cursor/skills/foo/SKILL.md session=session-1  actor=cursor (cursor-agent)  -> extensions.skill.install  (PERMISSION_DENIED)
  2026-12-21T00:01:00.000Z  client-local allowed  mcp install  claude  .mcp.json scope=client-local  actor=cli (unified-mpc-cli)  -> extensions.mcp.install  (OK)
```

- Events are returned newest-first by the audit repository and bounded by
  `--limit <n>` (1-500, default 100).
- `--json` prints the structured `LegacyExtensionMutationReport` with summary
  counts (`blocked`, `confirmationRequired`, `clientLocalAllowed`, `ignored`)
  and per-event entries. Malformed guard rows are counted as `ignored` rather
  than failing the command.
- Exit `0` normally (this is a historical diagnostic, not a current-state
  gate), `2` for argument errors.

---

## 11. Workspace Registry Commands

The registry is the source of truth for project roots: path containment, Active
Project scope, and the HTTP/ChatGPT project context all resolve against it.

- `unified-mpc workspace add <path>` — register one project root and print its
  stable workspace id (`workspace added: <id>`). The display name defaults to the
  directory's basename.
- `unified-mpc workspace list` — print one tab-separated `id`, display name and
  root path per registered workspace.
- `unified-mpc workspace active` — print the ordered Active Project set used by
  HTTP/ChatGPT sessions. The first entry is the Primary Project.
- `unified-mpc workspace activate <id-or-path>` — add one registered project to
  that set; `workspace deactivate <id-or-path>` removes it.
- `unified-mpc workspace use <id-or-path>` — activate the project and make it
  Primary in one step.

`<id-or-path>` accepts either the workspace id printed by `workspace add` or the
registered root path.

---

## 12. Code Intelligence Commands

The structural registry answers symbol, summary, caller and dependent queries from
one stored generation. `code index` stores that generation for a promoted canonical
ref; `code query` reads it through the pinned wrapper, so a guarded delete observes
the read for as long as it lasts.

### `unified-mpc code index [--path <root>] [--ref <ref>] [--json]`

- `--ref` names the promoted canonical ref the generation is addressed by, and
  defaults to `refs/remotes/origin/main`. The identity is never guessed from
  `HEAD`: a checkout that was never promoted, or whose `HEAD` is not that commit,
  refuses with the reason instead of storing evidence nobody addresses.
- The worktree must be clean; a dirty tree refuses.
- `--json` prints the full `StructuralIndexReport`.
- Exit `0` on success, `1` when indexing refuses or fails, `2` for argument
  errors.

```bash
$ unified-mpc code index
structural generation sha256:…
  ref refs/remotes/origin/main commit …
  repository <id> files 412
  skipped 2: docs/a.md, docs/b.md
```

A `skipped` line lists at most the first 10 stored paths, with ` …` when more
were stored. The stored list is capped at 2 000 paths; `(truncated)` marks that
cap, meaning more files were skipped than the list holds.

### `unified-mpc code query symbols|summary|callers|references|heritage|dependents|imports|callees|skeleton [options]`

- `symbols` answers symbol hits; `--name <name>` and `--path-prefix <prefix>`
  narrow them. `summary` answers file, symbol, unparsed and language counts, and
  refuses `--name` or `--path-prefix` as a misunderstanding of the query.
- `callers --name <name>` answers the stored call sites of one callee name.
  `references --name <name>` answers the files that mention one identifier, one hit per
  file at the first line it mentions it. `heritage --name <type>` answers the clauses that
  extend or implement one type, one hit per clause with `extends` and `implements` kept
  apart. `dependents --target <repo-relative path>` answers the files whose stored import
  specifier names that path. All are scope-checked: a missing or empty scope, or a scope
  the kind does not use, is refused instead of dropped. An absolute, `.`, `..`
  or empty-segment `--target` is refused, because such a target could only match
  nothing. A literal backslash or a top-level `C:`-named file is allowed: a POSIX
  filename may contain either and the store keeps such a path verbatim. `imports`,
  `callees` and `skeleton` require `--file`, and any other kind refuses it.
- `imports --file <repo-relative path>` answers the imports stored for one file, in
  line order, each marked `basis heuristic` like `dependents`. A path the generation
  holds no record for answers `no record for this path in the generation: absent,
  skipped, or indexed before it existed` and an empty list, which is never "this
  file imports nothing". The `--file` path follows the same repo-relative rule as
  `--target`.
- `skeleton --file <repo-relative path>` answers one file's stored symbol list with
  the `language` the extractor recorded, bounded by `--limit`. The same absent path
  answers the same "no record" line and an empty list, which is never "this file has
  no symbols". A file whose parse failed names itself on an `unparsed` line, so its
  skeleton may be short. This is the bounded form of the stored outline: the outline
  itself is never exposed because it returns every symbol of a file.
- `callees --file <repo-relative path>` answers the call sites stored for one file,
  in line order, each marked `basis heuristic` like `callers`. It distinguishes three
  empty answers: no record for the path (`no record for this path …`), a generation
  stored before call recording (`calls were not recorded …`, meaning "not looked at"),
  and a file that genuinely calls nothing. A file whose parse failed names itself on
  an `unparsed` line, so its list may be short.
- `callers`, `references`, `heritage`, `dependents`, `imports` and `callees` are `heuristic`. A stored
  callee name, identifier, type name or unresolved specifier is a lead, not a resolved edge:
  `callers` prints a `basis heuristic` line, and `references`, `heritage`, `dependents`,
  `imports` and `callees` also do.
  A generation that predates call recording names itself on an `unrecorded calls in …` line
  for `callers`, and on a `calls were not recorded in this generation …` line for `callees`;
  both mean "not looked at", never "not called". A generation that predates reference
  recording names itself on an `unrecorded references in …` line, which means "not looked
  at", never "not mentioned". A generation that predates heritage recording names itself on
  an `unrecorded heritage in …` line, and a file whose heritage clause names its supertype
  through an expression names itself on an `unresolved heritage in …` line, so its clause
  list may be short. `unparsed` lists files whose parse failed, so their answer may be
  short.
- `--limit <n>` bounds a `symbols`, `callers`, `references`, `heritage`, `dependents`,
  `imports`, `callees` or `skeleton` answer (default 50, accepted range 1–2 000). An
  out-of-range or repeated `--limit` is refused at parse time, before the pin is taken and
  the generation is read.
- `--path` and `--ref` behave as they do for `code index`, and the same identity
  rules apply.
- A capped answer is never presented as complete: `truncated` says the symbol,
  call, reference, heritage clause, dependent, import, callee or skeleton list was cut,
  or for a summary that the language breakdown was cut, and `(truncated)` on an
  `unparsed`, `unrecorded` or `unresolved` line says that list was capped too.
- Exit `0` on success, `1` when the query refuses or fails, `2` for argument
  errors.

```bash
$ unified-mpc code query symbols --name parse --limit 20
structural symbols for sha256:… (2)
src/document.ts:88 parse (method)
src/parser.ts:41 parse (function)

$ unified-mpc code query dependents --target src/parser.ts
structural dependents for sha256:… (1)
src/document.ts -> ./parser.js
basis heuristic: a stored specifier is not a resolved import edge
```

### `unified-mpc code impact --base <ref> [options]`

Compares two stored generations and answers what the change touches, one hop over
stored imports.

- `--base <ref>` is required and `--ref` names the head; both must be promoted
  canonical refs with a stored generation. There is no "compare with whatever is
  newer" default: an address the caller did not name would be a diff against a
  tree they cannot see.
- `--limit <n>` bounds the changed paths, each target's symbols and each target's
  dependents (default 50, accepted range 1–2 000).
- Both generations are read whole, so a generation holding more than 2 000 files
  refuses instead of diffing a prefix.
- `basis` is always `imports-only`: stored evidence carries symbols and
  un-resolved import specifiers, not call or reference edges, so this is not a
  transitive blast radius.
- `missing from the head generation` lists changed paths the head generation has no
  record for, which in practice is removed files. A changed file that failed to
  parse still has a head record, so it appears as a target with an `unparsed` line
  rather than as a missing path.
- Exit `0` on success, `1` when either identity refuses or a read fails, `2` for
  argument errors.

```bash
$ unified-mpc code impact --base refs/heads/base --limit 20
structural impact refs/heads/base..refs/remotes/origin/main
  changes 2
  modified src/document.ts
  removed src/parser.ts
  basis imports-only · targets 1
  src/document.ts symbols 3 dependents 4 [parse, format, emit]
  missing from the head generation 1: src/parser.ts
```

### `unified-mpc code review --base <ref> [options]`

Compares the same two stored generations as `code impact` and answers what a review
should inspect: the symbols that appeared, vanished, moved range or changed export,
then one bounded list of leads per changed path.

- `--base <ref>` is required and `--ref` names the head; both must be promoted
  canonical refs with a stored generation, exactly as `code impact`.
- `--limit <n>` bounds changed paths, each target's symbol changes and each
  target's leads (default 50, accepted range 1–500).
- Leads are labelled `imports`, `calls`, `same-name-definition` or `likely-test`.
  Every one is one hop and heuristic: stored records carry names and ranges, not
  bodies, so a symbol with an unchanged identity is never claimed as a body edit.
- A removed file stays a target with its base symbols and its still-live importers.
- `calls unrecorded in` names files whose generation predates call-site recording,
  so an empty caller list is not proof that nothing calls the symbol.
- Exit `0` on success, `1` when either identity refuses or a read fails, `2` for
  argument errors.

```bash
$ unified-mpc code review --base refs/heads/base --limit 20
structural review refs/heads/base..refs/remotes/origin/main
  changes 2
  modified src/document.ts
    moved parse 40-58 to 42-60
    added formatDocument
    likely-test src/document.test.ts imports
    calls src/parser.ts:12 parse
  removed src/parser.ts
  missing from the head generation 1: src/parser.ts
  basis stored symbols, imports and calls; every relation is one hop and heuristic
```

### `unified-mpc code status [options]`

Lists the structural generations this repository has stored, newest write first. Read-only: it is
the operator's answer to "what can a query still read here?", which a query refusal alone cannot give.

- `--limit <n>` bounds the page (1–2 000, default 50). `--path` and `--ref` resolve the checkout and
  the promoted ref, exactly as for `code index`; the ref only selects the repository, it never
  filters a generation.
- Each line names the generation id, ref, commit, write time, file count, skipped count when the
  generation recorded coverage (marked `(truncated)` when the stored list was capped), and schema
  version.
- `truncated` means the store returned a full page, so more generations may exist. An empty store
  says so instead of printing an empty list.
- This command removes nothing and indexes nothing.

```bash
$ unified-mpc code status --limit 5
structural generations for repo:v1:… (2)
  sha256:… refs/remotes/origin/main 4f2a… written 2026-12-04T10:00:00.000Z files 42 skipped 3 schema 1
  sha256:… refs/remotes/origin/feature 1c07… written 2026-12-03T18:20:00.000Z files 40 schema 1
```

### `unified-mpc code retention plan --keep <n> [options]`

Reports which stored generations a reference check would allow to be dropped, and which are held.

- `--keep <n>` is required and bounded to 1–1 000. `--limit <n>` bounds how many generations the plan
  inspects, must be at least `keep`, and is capped at 2 000. It defaults to `keep`, which inspects
  exactly the window being kept and therefore reports nothing droppable, so pass a larger `--limit`
  to see candidates.
- `droppable` lists generations past the keep window that no Project, Goal or consumer still holds.
  `blocked` lists generations past the window that a holder pins. A generation inside the keep window
  is never listed in either.
- `truncated yes` means the store returned a full page, so more generations may exist beyond what the
  plan inspected. It is a ceiling, never a count of what remains.
- A failed reference lookup is surfaced as an error, never read as "nothing is holding it".
- This command removes nothing.

```bash
$ unified-mpc code retention plan --keep 2 --limit 10
structural retention for repo:v1:…
  keep 2 · droppable 2 · blocked 1 · truncated no
  droppable sha256:… refs/remotes/origin/main 4f2a…
  droppable sha256:… refs/remotes/origin/feature 1c07…
  blocked sha256:… refs/remotes/origin/main 9c81…
```

### `unified-mpc code retention delete <generation-id>`

Removes one generation after asking the reference registry again, at delete time:

- The id must be spelled out in full (`sha256:` and 64 hex digits). There is no default, no prefix
  match and no "newest release".
- The reference check is re-asked, never inherited from a plan: a generation that a reader pinned
  after the plan was taken is still refused with `CONFLICT`.
- The delete is repository-scoped against the identity of `--ref`, so an id from another repository
  is refused rather than removed, and an unknown or already-deleted id is a refusal, never `deleted`.
- The answer is best-effort against a concurrent pin: the reference check and the delete are two
  statements with no shared transaction, so a pin taken between them still loses the evidence.
- `--json` prints `{ "generationId": "…" }`.

```bash
$ unified-mpc code retention delete sha256:3f2a7c1d9e4b8a6f0c5d2e1b7a9f3c8d6e0b4a2f1c7d9e3b5a8f0c2d4e6b1a7f
deleted sha256:3f2a7c1d9e4b8a6f0c5d2e1b7a9f3c8d6e0b4a2f1c7d9e3b5a8f0c2d4e6b1a7f
```

### `unified-mpc code retention sweep --keep <n> (--dry-run | --apply)`

Applies the reference-aware plan to every repository the store knows, instead of one repository
named by `--path`/`--ref`:

- `--keep <n>` is required and bounded to 1–1 000. There is no default, so a retention number is
  always an operator decision.
- Exactly one of `--dry-run` or `--apply` is required. The sweep never becomes a mutation by
  omission, and `--path`/`--ref` are usage errors because the command walks the whole store.
- Each repository is planned with the same `code retention plan` rule: the newest `keep`
  generations stay, and only generations past that window that no Project, Goal or consumer pins
  are deleted. The reference check is taken again at delete time, so a pin added after the plan
  makes that delete a `CONFLICT` refusal instead of lost evidence.
- Repositories and generations are each read through one 2 000-row page. `truncated: more
  repositories may exist …` and `truncated: <repository> may hold more generations …` mean the
  sweep did not observe the whole space; they are ceilings, never counts.
- A failed plan stops the sweep with an error naming the repository and how many deletions already
  succeeded. A failed delete is printed under its repository as `failed <generation-id>: <reason>`
  and the sweep continues.
- Exit code is `1` when any deletion was refused, even if the rest of the sweep ran.

```bash
$ unified-mpc code retention sweep --keep 5 --dry-run
structural retention sweep planned (dry-run) keep 5 repositories 2
  repo:v1:… kept 5 droppable 3 blocked 1 deleted 0
  repo:v2:… kept 5 droppable 0 blocked 0 deleted 0
```

---

## 13. Human Approval Commands

The operator surface of the #19 approval protocol. These commands list, decide and
review the stored approval requests of one workspace. They are deliberately on the CLI
and not on an MCP tool: an agent must never gain approval authority by asserting
that a user approved something, and no MCP tool can record a decision. `decide`
additionally requires a terminal, the operator secret enrolled with
`approvals enroll`, and a native operating-system confirmation dialog whose
Confirm/Cancel is chosen in the desktop session the dialog connects to; together
they raise the cost of the ordinary automated path but are not proof of the
operator's identity, desktop, or physical presence. A decision is still
not execution — the exact-action gate spends the record once, against the frozen
fingerprint, before anything runs. Both approval ports are wired only opt-in:
a runtime that sets `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` to the absolute broker
socket path installs the broker-backed create port (it only records pending
requests) and the broker-backed execution port (it runs the caller-side
goal-liveness fence, then sends the broker's single-use `consume` before the
frozen action executes). Without that variable every `invokeApproved` call keeps
refusing because the execution port is unavailable and names
`UNIFIED_MPC_APPROVAL_BROKER_SOCKET`, so recording a decision on an unconfigured
runtime still executes nothing.

### `unified-mpc approvals list`
Prints each pending request with the same plain-language presentation the agent
shows, including the exact `Approve <id>` / `Deny <id>` lines a human copies back.
`--json` prints the rows unrendered. Before reading, `list` sweeps this
workspace's pending requests whose deadline has already passed to `expired`, so a
request that timed out leaves the pending inbox. The sweep is
best-effort: if the store refuses it, the read still reports the stored pending
rows unchanged, and the decision gate still refuses a past-deadline request. Each
request the sweep closes gets one workspace-scoped `approval_expired` audit event.
```bash
# Syntax
unified-mpc approvals list --workspace <workspace-id> [--json]
```

### `unified-mpc approvals history`
Prints the requests that already left the inbox — `approved`, `denied`, `expired`,
`cancelled` and `consumed` — newest first. `--limit` caps the listing (default and
maximum 100 rows). Each row shows its id, state, risk category, the stored
plain-language effect summary and UTC timestamps for request, decision and spend.
The frozen action, its fingerprint and any credential are never printed. History is
a record of decisions already taken, never authority: it cannot re-approve, revive
or spend anything, and a request that is still `pending` stays on the `list` inbox
instead. Like `list`, `history` first sweeps this workspace's past-deadline
pending requests to `expired`, so a request that timed out since the last inbox
read is reported as `expired` rather than silently staying pending. If that
best-effort sweep cannot run, the row may still appear pending until a later read
succeeds. History is ranked by request time and capped at `--limit`, so a
long-lived request that expires now can fall outside the requested window
instead of appearing in it; its `approval_expired` audit event still records the
transition even when the row is beyond the listing.
```bash
# Syntax
unified-mpc approvals history --workspace <workspace-id> [--json] [--limit <n>]

# Example
$ unified-mpc approvals history --workspace ws-1 --limit 1
1 decided approval request in workspace ws-1 (newest first)

ap_7f2c  consumed  (DESTRUCTIVE_FILE)
  Deletes 3 generated build files from dist/ inside the workspace.
  requested 2026-12-15T08:10:02.000Z
  decided 2026-12-15T08:11:40.000Z
  consumed 2026-12-15T08:11:44.000Z
```

### `unified-mpc approvals enroll`
Enrolls or rotates the operator secret that `decide` requires. The secret is read
from a hidden prompt, typed twice, at a terminal; it is never a flag, so it does
not land in shell history or a process argument list, and only a salted scrypt
hash of it is stored (one settings row, `approvals.operator_credential.v1`).
Minimum 12 characters. Nothing is enrolled when the two entries differ, when the
secret is too short, or when no terminal is available. A stored row that cannot
be used at all — unparseable, or carrying parameters that can never verify — is
read as "nothing enrolled", so `enroll` replaces it instead of refusing forever.

Rotating an enrolled secret through `enroll` requires the current one: without that
check the command itself would let an agent replace the operator credential with
its own and keep the decision path. That gate covers this command only. The
credential is one ordinary settings row in the same data database, so a caller
that can already write workspace state can overwrite or delete that row instead —
and a deleted or unparseable row is read as "nothing enrolled", which enrolls
again with no current-secret prompt. The first enrollment has no current secret
to check at all, so it is terminal-gated only; enrollment alone decides nothing,
because `decide` still requires the native OS dialog below. This is a barrier to
the ordinary command path, not a boundary against a caller with write access to
the workspace.

Enrollment writes to the data directory the command runs against. For the
separate-uid broker that directory is `0700` and owned by the broker uid, so the
operator runs `scripts/enroll-approval-broker-operator.sh` as root instead; it
runs this same command as the broker uid with the caller's terminal attached.
See `docs/DEPLOYMENT_LINUX.md`.
```bash
# Syntax
unified-mpc approvals enroll

# Example
$ unified-mpc approvals enroll
Choose an operator secret (at least 12 characters, not shown):
Repeat the operator secret:
Operator secret enrolled. `unified-mpc approvals decide` now requires it.
```

### `unified-mpc approvals decide`
Records one human reply exactly as typed. Only a whole `Approve <id>` or
`Deny <id>` command decides anything; the id is resolved against the workspace's
pending list, so a reply cannot address another workspace's request. A refusal
(not a command, unknown, expired, already decided, other workspace, store
failure) exits `1` and decides nothing. Unlike `list` and `history`, `decide` reads
the pending list without sweeping, so a request that timed out is refused as
`expired` instead of disappearing into an unknown-request refusal.

`decide` checks its caller before the store is read, then confirms the exact
pending request with a desktop gesture before anything is written:

1. its standard input must be a terminal, because a TTY is the signal that this
   process was started by someone at a console;
2. an operator secret must be enrolled, otherwise the decision is refused with an
   instruction to run `approvals enroll` — a decision with no operator identity
   behind it is exactly the self-approval path #19 §2 forbids;
3. the enrolled secret must be typed at that terminal and match the stored hash.
   A stored row that cannot be verified at all — unparseable, or carrying
   parameters scrypt refuses — is treated as no enrollment: the decision is
   refused with an instruction to re-run `enroll`, which then replaces the row
   instead of being blocked by it;
4. after the pending inbox resolves the reply to one request, a native
   operating-system dialog must be confirmed in the desktop session the helper
   connects to. It shows the stored request presentation and the exact reply
   being recorded, with no controlling-TTY fallback: an explicit denial or an
   unavailable desktop refuses and records nothing.

An automated caller — a shell tool whose stdin is a pipe or `/dev/null` — fails
at step 1. That step is only a barrier to the ordinary automated path, not a
presence proof: a caller that allocates a pseudo-terminal satisfies it. Steps 2
and 3 are what an automated caller does not have once an operator has enrolled,
because the secret lives only in the operator's head — but that is a barrier to
commands, not to write access: the credential is one settings row in the same
data database, so a caller that can write workspace state can replace or delete
it, and a deleted row re-opens the unauthenticated first enrollment above. The dialog resolves its helper only from fixed system executable paths —
`/usr/bin/zenity`/`/bin/zenity` or `/usr/bin/kdialog`/`/bin/kdialog` on Linux
(only when the caller-supplied environment has a `DISPLAY`/`WAYLAND_DISPLAY`
desktop session), `/usr/bin/osascript`
on macOS and the fixed `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
or `C:\Program Files\PowerShell\7\pwsh.exe` paths on Windows (a Windows
installation elsewhere fails closed) — with a minimal sanitized environment and
a fixed system search path, never the caller's `PATH`, `SystemRoot`,
`ProgramFiles`, or loader variables (`LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, and
similar). Its
buttons are labelled `Confirm`/`Cancel` (Yes/No on Windows) for the displayed
decision, rather than reusing request-approval labels, so a `Deny` reply is
confirmed by the same gesture as an `Approve` reply. Because the helper is not
searched from the caller environment, a terminal or pseudo-terminal alone cannot
substitute a fake helper for the desktop dialog. The desktop session itself is
also caller-supplied: `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`,
`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and desktop/session variables are
inherited from the process environment. A caller that allocates a
pseudo-terminal, enrolls its own secret and starts or points at its own virtual
display, X authority or session bus can confirm its own dialog; the OS dialog
therefore does not prove the gesture came from the operator's desktop. What the
combination still does not prove: the dialog is a gesture in the
caller-connected desktop session, not proof of the operator's desktop or
physical presence, so a caller that controls that desktop session (GUI
automation, accessibility tools, or its own virtual X/Wayland display), reads
the operator's keystrokes, or shares the secret can decide. `list` is not gated,
because reading the inbox grants nothing.
```bash
# Syntax
unified-mpc approvals decide --workspace <workspace-id> --reply "<Approve|Deny> <id>"

# Example
$ unified-mpc approvals decide --workspace ws-1 --reply "Approve ap_7f2c"
Operator secret:
approved ap_7f2c
```

### `unified-mpc approvals broker`
Serves the local approval broker transport — the #19 prerequisite for running the
approval store and the operator dialog under a separate uid — until the process is
interrupted. It requires one absolute socket path; a relative path is refused,
because the socket's safety is the directory it lands in. The optional
`--allow-caller-group` flag shares the socket with the broker process's effective
group for a separate-uid caller (see the refusal rules below).

This command **never executes anything**. It is transport, the broker-owned
decision surface and single-use grant consumption only: execution stays in the
runtime that owns the tool, and this operation returns only a decision (no
action, scope, summary or credential data). A stdio/HTTP runtime can opt in to
both broker-backed approval ports (create and consume) by setting
`UNIFIED_MPC_APPROVAL_BROKER_SOCKET` to the absolute broker socket path; a
relative or absent value leaves the legacy chat/host flow unchanged and leaves
the execution port unwired. The protocol is versioned and closed
(currently version 3; older requests are refused as `unsupported-version`,
because version 2 moved create summaries from the caller to the broker and
version 3 added `consume`); the
client validates each broker reply against the operation it asked for and refuses
a reply with another operation, a malformed shape, a `decide` reply carrying a
different `approvalId` or decision state than requested, or an unknown refusal
reason as `INTERNAL_ERROR` instead of trusting it:

- `create` freezes one request (workspace, optional goal id `goalId` capped at
  128 characters, risk category, frozen action, policy scope, optional TTL) and
  returns its id and deadline; the default TTL is 15 minutes and no TTL may
  exceed 24 hours. The broker owns the human-readable summaries and presentation
  text for the stored request; it names the recorded tool, scope action and
  resource target when present (and stays explicitly generic otherwise), while
  caller-supplied summary fields are refused as `malformed-request`. A `goalId`
  is stored on the approval row, so goal-terminal
  cancellation and the spend-side goal-liveness fence cover a broker-created
  request the same way as a CLI-created one; any unexpected field on `create` is
  refused as `malformed-request`;
- `listPending` and `history` are the read side, scoped to one workspace, mirroring
  the `list` and `history` commands;
- `decide` names only `approvalId`, `actionFingerprint` and `decision`
  (`approve` or `deny`). The broker resolves that exact stored record, verifies
  the typed operator secret against the credential hash stored under
  `approvals.operator_credential.v1` in the broker's own data directory
  (`UNIFIED_MPC_DATA_PATH`) through a broker-owned native secret prompt, renders
  the presentation itself from the stored request (never caller-supplied summary
  or action text), shows it in a broker-owned decision dialog, and records the
  decision only after that dialog confirms. The write is bound to the exact id and
  fingerprint the dialog displayed and is revalidated against the stored record
  before it lands; the expiry clock is sampled again after the dialog confirms, so
  a request that expires while the operator is reading refuses instead of being
  recorded under a pre-dialog timestamp. The client's default `decide` timeout is
  11 minutes, outlasting the 5-minute secret prompt and 5-minute native dialog
  ceilings so a late confirmation is reported rather than reported as an unknown
  outcome. A caller-supplied `DISPLAY`, session/authority variable, credential
  path, operator secret, summary, precedence/action field or any other extra key is
  refused as `malformed-request` before the store, prompt or dialog is touched. The
  broker process's own environment selects the desktop session, and the stored
  credential never leaves the broker process. A broker with no parseable stored
  credential refuses as `credential-missing`; a missing, cancelled, failed or
  unavailable secret prompt refuses as `credential-unavailable`; a mismatched
  secret refuses as `credential-mismatch`; an unusable stored credential refuses as
  `credential-unusable`; and a broker without an injected decision dialog refuses
  as `dialog-unavailable`. Each credential refusal happens before any dialog or
  write; the stock CLI supplies both broker-owned ports. The packaged systemd unit
  has no desktop session unless the operator supplies one: `install-approval-broker.sh`
  accepts `UNIFIED_MPC_BROKER_SESSION_ENV_FILE=<absolute path>` and copies only an
  allowlisted set of display/session/locale keys (`DISPLAY`, `WAYLAND_DISPLAY`,
  `XAUTHORITY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_SESSION_TYPE`,
  `XDG_CURRENT_DESKTOP`, `LANG`, `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`, `TZ`) into its
  root-owned `0640` environment file, refusing unknown, duplicate or unsafe lines
  before any account or directory is created. The unit keeps `PrivateTmp=true` and
  bind-mounts the host `/tmp/.X11-unix` read-only for X11; `ProtectHome=true`
  stays, so an X authority cookie must be copied to a broker-owned path outside
  the home directory. An operator-run `scripts/verify-approval-broker-separation.sh`
  checks the installed layout and socket admission on the host as root. Without a
  configured session and display access the service still refuses `decide` rather
  than silently succeeding. Its operator credential
  can be enrolled with `scripts/enroll-approval-broker-operator.sh` (run as root):
  that helper validates the broker account and its `0700` broker-owned data
  directory, then runs `approvals enroll` as the broker uid with
  `UNIFIED_MPC_DATA_PATH` set to that directory and the caller's terminal
  attached, so the secret never passes through a process argument list.
  Enrollment does not create the desktop session `decide` needs.
- `consume` names only `approvalId`, `actionFingerprint` and the caller's
  `attempt` policy scope. It consumes one `approved`, unexpired, unconsumed grant
  once and returns only `{ ok: true, op: 'consume' }` or a refusal; any
  `frozenAction`, `scope`, `workspaceId`, decision, credential, summary or other
  extra key is refused as `malformed-request`. The stored record's scope context
  must agree with its `workspaceId`/`goalId` (create refuses disagreement as
  `malformed-request`, and consume back-stops rows written earlier), the
  fingerprint must match, and the attempt is checked on every scope dimension
  (`principal-mismatch`, `action-mismatch`, `resource-mismatch`,
  `workspace-mismatch`, `goal-mismatch`, `generation-mismatch`). A pending,
  denied, expired, cancelled or already-consumed row refuses as `not-approved`;
  a lost race never returns a second success. Goal liveness stays a caller-side
  fence in the runtime that owns the goal database, run before the consume line
  is sent, and a successful consume emits one `consumed` event.

Deciding still grants no execution and there is no `spend` or `execute` operation.
No error text echoes the frozen action or the credential. A request line is capped
at 64 KiB of UTF-8, so a multi-byte script cannot reach three times the bound; lines
pipelined on one connection are answered in arrival order, and each connection is
request/response with no retry, so a lost reply cannot become a second decision.

A refusal is one of `malformed-request` (unparseable, out of bounds, or any request
line carrying an unexpected field), `unsupported-version` (the request line's
`version` is not 3), `unknown-operation` (anything outside the five
operations), `create-refused` (the store did not record the request — a deadline it
rejects, an action or scope that cannot be canonicalised, a `createPending` that
returned false such as an unknown workspace or a duplicate id, or a write that
threw; nothing was stored, and retrying helps only when the cause was the write),
`not-found`, `fingerprint-mismatch`, `not-pending`, `expired` (a `decide` target
that is missing, names a different action fingerprint, is no longer pending, or is
past its deadline — refused before any prompt, dialog or write), `not-approved`
(a `consume` target that is not an approved, unexpired, unconsumed grant or lost
the single-use race), `principal-mismatch`, `action-mismatch`,
`resource-mismatch`, `workspace-mismatch`, `goal-mismatch`,
`generation-mismatch` (the caller's attempt scope drifted on that dimension;
nothing was consumed),
`credential-missing`, `credential-mismatch`, `credential-unusable`,
`credential-unavailable` (the stored broker credential or typed operator secret
did not authorize the decision — refused before any dialog or write),
`dialog-declined` / `dialog-unavailable` (the broker dialog denied or could not be
shown; nothing was written), `peer-refused` (the kernel-attested peer uid is not
the broker uid and, with `--allow-caller-group`, is not a listed member of its
effective group; refused before any request byte is parsed), or `store-failed` (anything thrown out of the request
handler: a read-side failure, or a `create` that threw before it reached the store
— a store write failure is caught by the service and comes back as
`create-refused`).

Where it refuses: the socket path must be absolute; the socket directory must be a
real directory owned by this process's uid with no other-user access, and an
existing directory is checked as found (a directory this start creates is set to
the exact required mode, regardless of umask). Owner-only is the default: directory
`0700`, socket `0600`. With `--allow-caller-group`, the directory must be exactly
`0750` and owned by this process's effective gid, and the socket is `0660` and
verified to be owned by this process's uid and effective gid; the flag is refused
on platforms without POSIX uid/gid. A caller running under another uid can connect
only when it is a member of that effective group — kernel file permissions refuse
every non-member at connect, before any request byte is parsed. Each accepted
socket is attributed to its kernel peer uid/pid through the `peercred.node` N-API
shim (`SO_PEERCRED`, built by `scripts/build-cli-native-addon.mjs`): owner-only
mode admits only the broker uid, and `--allow-caller-group` admits the broker uid
plus peer uids whose `id -G` account entry lists the broker effective gid. A
missing shim or unreadable peer identity refuses to start or answers
`peer-refused` before parsing. A path that already exists and is not a socket also
refuses instead of being overwritten. The tests inject peer identities to pin the
owner/group admission decisions; they do not prove separation between uids, which
is a property of the installed service.

Linux packaging for that installed service is provided by
`scripts/install-approval-broker.sh` and `scripts/uninstall-approval-broker.sh`,
with unit template `scripts/unified-mpc-approval-broker.service`: the unit runs
`approvals broker --socket /run/unified-mpc-approval/approvals.sock --allow-caller-group`
as system user `unified-mpc-broker` and shared caller group `unified-mpc-approval`,
installs a broker-owned data directory `0700` and socket directory `0750`, and
the helpers create/remove the accounts, directories, environment file and unit
(rolling back on a failed install). The caller uid must be added to the shared
group; see `docs/DEPLOYMENT_LINUX.md`. Installation grants no execution authority
on its own: a runtime opts in to both broker-backed create and consume ports only
through `UNIFIED_MPC_APPROVAL_BROKER_SOCKET`, and the broker itself never
executes an action. The broker's operator
credential is enrolled by
`scripts/enroll-approval-broker-operator.sh` (root-run; it runs
`approvals enroll` as the broker uid against the broker data directory), and
installed-service desktop-session wiring remains a #1308 follow-up.

```bash
# Syntax
unified-mpc approvals broker --socket <absolute-socket-path> [--allow-caller-group]
```

### `unified-mpc context-broker snapshot --workspace <id> [--json]`

Read-only view of one workspace's persisted Agent Context Broker state: its
stored capsules and stored leases. It never mutates the broker, takes no
lease, and prunes nothing.

```bash
$ unified-mpc context-broker snapshot --workspace 9628fc78-f52f-428e-b358-bbfb66037150
context broker 9628fc78-f52f-428e-b358-bbfb66037150
capsules 1
  capsule cap_root primary objective "Trace the failing close gate" evidence 1 tokens 8000 constraints 1
leases 1
  lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T01:00:00.000Z pins capsules=1 evidence=2
```

- `--workspace` accepts only the canonical workspace UUID issued by
  registration. A name or path is a usage error rather than a lookup that
  could silently read another workspace's state.
- Capsule lines print the audience, the one-line objective, the evidence ref
  count and the token budget, plus `goal`, `parent` and `constraints` when the
  capsule records them. Lease lines print the owner, the acquisition time, the
  deadline (or `no-expiry`) and how many capsules and evidence refs the lease
  pins.
- Stored leases are printed as stored, including a lease whose deadline has
  passed: expiry pruning is a separate mutation, so calling every stored row
  active would claim a liveness nobody checked.
- `--json` prints the persisted envelope (`schemaVersion: 1`, `capsules`,
  `leases`) instead of the operator lines.
- Exit `0` for any readable snapshot (an empty broker is a real answer), `1`
  when the store cannot be read, `2` for a usage error.

### `unified-mpc context-broker put-capsule --workspace <id> --file <path> [--json]`

Stores one immutable root primary Agent Context Broker capsule from a strict
JSON record. `--workspace` must match the record's `workspaceId`, and a
conflicting re-put of an existing capsule id refuses instead of overwriting it.

```json
{
  "capsuleId": "cap_root",
  "schemaVersion": 1,
  "audience": "primary",
  "projectId": "project_1",
  "workspaceId": "9628fc78-f52f-428e-b358-bbfb66037150",
  "executionGeneration": 1,
  "delegationDepth": 0,
  "objective": "Trace the failing close gate",
  "constraints": ["no force push"],
  "authorityActions": ["read"],
  "evidenceRefs": [],
  "tokenBudget": 8000
}
```

```bash
$ unified-mpc context-broker put-capsule --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --file capsule.json
stored capsule cap_root workspace 9628fc78-f52f-428e-b358-bbfb66037150 tokens 8000
```

- Only root primary capsules are accepted here: delegated capsules carry
  lineage and narrowed authority that must be derived through
  `context_broker_delegate`, so direct ingestion refuses them.
- The file must parse through the strict capsule serializer: unknown keys,
  malformed refs, foreign-workspace evidence or invalid budgets refuse instead
  of being coerced.
- `--json` prints the canonical stored capsule record instead of the operator
  line.
- Exit `0` when the capsule is stored, `1` for file, validation or store
  failures, `2` for a usage error.

### `unified-mpc context-broker select-evidence --workspace <id> --capsule <id> --file <path> [--json]`

Selects bounded evidence candidates for one stored Agent Context Broker capsule
within its token budget, returning the selected refs, omitted refs with their
reasons, and the token receipt without mutating the capsule. Candidates must
name evidence refs present in the capsule; foreign or mutated refs refuse.

```json
[
  {
    "ref": {
      "refId": "ev_1",
      "kind": "structural",
      "workspaceId": "9628fc78-f52f-428e-b358-bbfb66037150",
      "sourceFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    },
    "tokenCost": 100,
    "score": 10
  }
]
```

```bash
$ unified-mpc context-broker select-evidence --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --capsule cap_root --file candidates.json
context broker select evidence capsule cap_root
selected 1 tokens 100 budget 2000 over-budget no
  selected ev_1 structural 100 tokens score 10
omitted 0
```

- `--file` must parse as one strict JSON array of at most 256 candidate
  objects with only `ref`, `tokenCost`, `score` and optional boolean `pinned`;
  `ref` is a strict evidence ref with `refId`, `kind`, `workspaceId`,
  `sourceFingerprint` and optional boolean `restricted`. `tokenCost` is a
  positive safe integer and `score` is a finite number `>= 0`.
- Restricted candidates are omitted with reason `restricted`; duplicate refs
  are omitted with reason `duplicate`; candidates that do not fit the capsule
  budget are omitted with reason `over-budget`. Pinned candidates are selected
  even when that pushes total tokens over budget.
- `--json` prints the full `{ selected, omitted, totalTokens, budget, overBudget }`
  receipt instead of the operator lines.
- Exit `0` when the receipt is produced, `1` for file, validation, missing
  capsule or foreign-candidate failures, `2` for a usage error.

### `unified-mpc context-broker fresh-evidence --workspace <id> --capsule <id> --file <path> [--generation <n>] [--json]`

Reports which evidence refs of one stored Agent Context Broker capsule are
still fresh against the current source fingerprints (and optional execution
generation), without mutating the capsule. Refs whose fingerprint differs or
that are missing from the file are reported stale by id; a generation mismatch
marks every stored ref stale.

```json
{
  "ev_1": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "ev_2": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

```bash
$ unified-mpc context-broker fresh-evidence --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --capsule cap_root --file fingerprints.json --generation 1
context broker fresh evidence capsule cap_root
fresh 1 stale 1
  fresh ev_1 structural aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  stale ev_2
```

- `--file` must parse as one strict JSON object of at most 256 entries mapping
  evidence `refId` to a non-empty `sourceFingerprint` string.
- `--generation` is an optional non-negative integer. When supplied and not
  equal to the stored capsule's `executionGeneration`, every stored ref is
  reported stale.
- `--json` prints the full `{ capsuleId, freshEvidenceRefs, staleEvidenceRefIds }`
  result instead of the operator lines.
- Exit `0` when the verdict is produced, `1` for file, validation, missing
  capsule or foreign-fingerprint failures, `2` for a usage error.

### `unified-mpc context-broker lineage --workspace <id> --capsule <id> [--json]`

Shows the stored root-first ancestry of one Agent Context Broker capsule without
mutating the broker. The chain follows stored `parentCapsuleId` references from
the root capsule down to the requested capsule and stops before an unregistered
ancestor.

```bash
$ unified-mpc context-broker lineage --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --capsule cap_child
context broker lineage capsule cap_child
ancestry 2
  capsule cap_root primary objective "Trace the failing close gate" evidence 1 tokens 8000 constraints 1
  capsule cap_child delegated objective "Review the failing close gate" evidence 1 tokens 2000 parent cap_root
```

- `--workspace` must be the canonical UUID and `--capsule` is the trimmed
  capsule id (1–512 characters).
- `--json` prints the full root-first array of canonical stored capsule records
  instead of the operator lines.
- Exit `0` when the ancestry is produced, `1` for validation, missing capsule
  or store failures, `2` for a usage error.

### `unified-mpc context-broker reclaim --workspace <id> [--capsule <id>]... [--evidence-ref <id>]... [--json]`

Pin-aware reclaim of one workspace's Agent Context Broker: applies the reclaim
plan at the server clock, removes only reclaimable candidate capsules that are
actually stored, and prunes expired leases from the registry. Candidate
capsules and evidence refs pinned by an active lease are reported blocked and
are left untouched.

```bash
$ unified-mpc context-broker reclaim --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --capsule cap_old
context broker reclaim 9628fc78-f52f-428e-b358-bbfb66037150
removed capsules 1
  removed capsule cap_old
removed leases 0
reclaimable capsules 1
  reclaimable capsule cap_old
reclaimable evidence refs 0
blocked 0
```

- `--capsule` and `--evidence-ref` are repeatable and each accepts up to 256
  ids (1–512 characters after trimming); ids within each list must be unique.
  At least one candidate is required; both `--workspace` and the candidate ids
  are required before any mutation runs.
- The workspace must be the canonical UUID; a name or path is a usage error.
- Only candidates passed explicitly are considered. An unknown or non-stored
  capsule id stays in the reclaimable plan but is absent from
  `removed capsules`.
- Blocked lines name the candidate kind, id, `pinned-by-lease` reason and the
  comma-separated lease ids holding the pin. Reclaim uses the server clock, not
  a caller timestamp, to decide which leases are active and which have expired.
- `--json` prints the full result (`plan`, `removedCapsuleIds`,
  `removedLeaseCount`) instead of the operator lines.
- Exit `0` when the reclaim completes (including when nothing was removable),
  `1` for validation or store failures, `2` for a usage error.

### `unified-mpc context-broker acquire-lease --workspace <id> --lease <id> --owner <id> --acquired-at-ms <ms> [--expires-at-ms <ms>] [--capsule <id>]... [--evidence-ref <id>]... [--json]`

Acquires one idempotent context broker lease pinning capsules and/or evidence
refs for an execution in one workspace. Re-acquiring the identical lease is a
no-op; reusing the lease id with different content refuses.

```bash
$ unified-mpc context-broker acquire-lease --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --lease lease_1 --owner unified-mpc:123 --acquired-at-ms 1797897600000 --expires-at-ms 1797901200000 --capsule cap_root
acquired lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T01:00:00.000Z pins capsules=1 evidence=0
```

- `--lease`, `--owner` and repeatable `--capsule`/`--evidence-ref` ids are
  trimmed to 1–512 characters; each pin list is capped at 256 ids, ids within
  each list must be unique, and at least one pin is required.
- `--acquired-at-ms` is a non-negative canonical integer millisecond
  timestamp; `--expires-at-ms` is optional and, when present, must be later
  than the acquisition time. Omitting expiry creates an open-ended lease.
- `--json` prints the stored lease record instead of the operator line.
- Exit `0` when acquired (or idempotently re-acquired), `1` for validation,
  workspace mismatch or store failures, `2` for a usage error.

### `unified-mpc context-broker renew-lease --workspace <id> --lease <id> --owner <id> --expires-at-ms <ms> [--json]`

Extends one active, owned, finite lease to a later expiry using the server
clock to judge liveness. It never shortens an expiry, adds one to an
open-ended lease, revives an expired lease or touches another owner's lease.

```bash
$ unified-mpc context-broker renew-lease --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --lease lease_1 --owner unified-mpc:123 --expires-at-ms 1797904800000
renewed lease lease_1 owner unified-mpc:123 acquired 2026-12-22T00:00:00.000Z expires 2026-12-22T02:00:00.000Z pins capsules=1 evidence=0
```

- `--json` prints the renewed lease record instead of the operator line.
- Exit `0` when renewed, `1` for unknown/inactive/foreign leases or invalid
  expiry, `2` for a usage error.

### `unified-mpc context-broker release-lease --workspace <id> --lease <id> --owner <id> [--json]`

Releases one owned lease. An unknown lease id is a no-op reported as not
stored; a lease owned by another execution refuses instead of releasing it.

```bash
$ unified-mpc context-broker release-lease --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --lease lease_1 --owner unified-mpc:123
released lease lease_1
```

- `--json` prints the `{ released }` result object instead of the operator
  line.
- Exit `0` for a released or unknown lease id, `1` for an owner mismatch or
  store failure, `2` for a usage error.

### `unified-mpc context-broker release-leases-by-owner --workspace <id> --owner <id> [--json]`

Releases every stored lease owned by one execution in one workspace,
including already-expired rows, without enumerating lease ids. Other owners
are untouched.

```bash
$ unified-mpc context-broker release-leases-by-owner --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --owner unified-mpc:123
released 2 leases owned by unified-mpc:123
```

- `--json` prints the `{ removed }` result object instead of the operator
  line.
- Exit `0` when the release completes (including `0` removed), `1` for
  validation or store failures, `2` for a usage error.

### `unified-mpc context-broker delegate --workspace <id> --parent <id> --capsule <id> --delegation <id> --objective <text> --token-budget <n> [--authority <action>]... [--evidence-ref <id>]... [--json]`

Derives and persists a narrowed delegated child Agent Context Broker capsule
from one stored parent capsule. Domain validation remains authoritative:
authority actions, evidence refs and token budget must stay within the parent,
restricted evidence never enters a child capsule, duplicate ids and depth past
`MAX_DELEGATION_DEPTH` refuse, and re-putting a conflicting capsule id refuses.

```bash
$ unified-mpc context-broker delegate --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --parent cap_root --capsule cap_child --delegation del_1 --objective "Review the failing close gate" --authority read --evidence-ref ev_1 --token-budget 2000
delegated capsule cap_child delegated objective "Review the failing close gate" evidence 1 tokens 2000 parent cap_root constraints 1
```

- `--parent`, `--capsule`, `--delegation`, `--authority` and repeatable
  `--evidence-ref` values are trimmed; ids are 1–512 characters and each list
  is capped at 256 entries. `--evidence-ref` values must be unique.
  `--authority` accepts only
  `read|edit|execute|network|install|uninstall|publish|merge|delete|use_secret`.
- `--objective` is trimmed to 1–4096 characters; `--token-budget` is a
  canonical positive safe integer.
- `--json` prints the canonical stored child capsule record instead of the
  operator line.
- Exit `0` when the child capsule is stored, `1` for narrowing, validation or
  store failures, `2` for a usage error.

### `unified-mpc context-broker complete-delegation --workspace <id> --parent <id> --child <id> --owner <id> --file <path> [--json]`

Validates one strict delegated result JSON record against its stored parent and
child capsules, computes the merged evidence refs from the parent and the
child-produced refs, and releases every lease owned by the execution. The
stored parent and child capsules remain immutable; the command reports the
computed merged evidence refs without persisting a replacement capsule. A
rejected result throws before any lease is released.

```json
{
  "delegationId": "del_1",
  "status": "completed",
  "summary": "Close gate reviewed",
  "evidenceRefs": [
    {
      "refId": "ev_check",
      "kind": "test",
      "workspaceId": "9628fc78-f52f-428e-b358-bbfb66037150",
      "sourceFingerprint": "fingerprint_close_gate_v1"
    }
  ],
  "blockers": []
}
```

```bash
$ unified-mpc context-broker complete-delegation --workspace 9628fc78-f52f-428e-b358-bbfb66037150 --parent cap_root --child cap_child --owner unified-mpc:123 --file delegation-result.json
completed delegation parent cap_root child cap_child
merged evidence 1
  evidence ev_check test 9628fc78-f52f-428e-b358-bbfb66037150 fingerprint_close_gate_v1
released leases 1
```

- `--file` must parse as one strict JSON object with only `delegationId`,
  `status`, `summary`, optional `evidenceRefs`, optional `changedRevision` and
  optional `blockers`. Unknown keys refuse.
- `status` is `completed|blocked|failed`; `summary` is trimmed to 1–4096
  characters; `blockers` is at most 256 non-empty strings of at most 4096 characters;
  `evidenceRefs` is at most 256 strict objects with unique `refId`, `kind`,
  `workspaceId`, `sourceFingerprint` and optional boolean `restricted`; `kind`
  is one of `structural|semantic|diff|test|build|doc|decision|checkpoint`;
  `changedRevision` is trimmed to 1–512 characters.
- `--json` prints `{ mergedEvidenceRefs, releasedLeaseCount }` instead of the
  operator lines.
- Exit `0` when the result merges and leases are released, `1` for file,
  validation, mismatch or store failures, `2` for a usage error.

---

## 14. Exit Code Contract

The `unified-mpc` CLI adheres to a deterministic exit code contract:
- `0`: Success / normal termination.
- `1`: Operational or runtime failure (e.g., command execution failed, connection refused).
- `2`: Syntax, argument, or validation error (e.g., unknown flag, missing required argument).

Unknown options are rejected, never ignored: `unified-mpc web --no-open` exits `2` with `Unknown option: --no-open` instead of starting the control plane on a default port.

