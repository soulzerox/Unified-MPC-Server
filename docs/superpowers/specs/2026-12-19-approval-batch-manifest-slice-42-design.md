# Slice 42 — exact batch-manifest approvals for `tool_batch` (#19 §12)

Parent: #19. Previous slices: create-side explanation wiring (#1339),
broker-backed consume design (#1335), target-state binding slices 40–41
(#1340, #1341).

Status: design only. No code, protocol constant or wiring changes in this slice.

## The gap

`tool_batch` is a dispatcher, not a governed action. `inspectMutationOperation`
classifies the dispatcher itself as a read, and `ToolRegistry` invokes each
child with `approvalCreationSuppressed=true`. With the unified approval port
configured:

- A batch containing any child that needs approval fails child-by-child with
  `PERMISSION_REQUIRED`; there is no request a human can approve for the
  batch.
- Without the unified port, legacy host confirmation prompts once per child,
  which is the approval fatigue §12 asks to avoid.
- There is no single frozen manifest, fingerprint or single-use grant covering
  a set of exact actions.

§12 requires the opposite: one approval may cover an exact list of actions
(for example, delete exactly these 17 generated files under `dist/`), but the
fingerprint must cover the complete manifest and execution context. Adding an
18th action requires a new approval, and no broad grant such as "all deletes in
this workspace" or "dangerous commands for this session" may be created.

## Decision

Treat one exact `tool_batch` plan as one frozen action and one approval request.
Reuse the existing approval record, action fingerprint, scope, target-state
binding, broker protocol v4 and single-use execution gate. Do **not** add a
general "batch permission", wildcard manifest, persistent policy or new broker
operation.

The frozen action keeps the existing `{ tool, input }` envelope from
`buildToolApprovalFrozenAction`, but `input` is the canonical **normalized**
manifest, not the raw request. Normalization renames the raw schema keys
(`calls[].arguments` → `input`, `calls[].dependsOn` → `dependencies`), assigns
the default ids, and records the derived `parallelSafe` flag:

```json
{
  "tool": "tool_batch",
  "input": {
    "parallel": true,
    "maxConcurrency": 8,
    "calls": [],
    "groups": [
      {
        "id": "group-1",
        "parallel": false,
        "calls": [
          {
            "id": "delete-1",
            "tool": "delete_file",
            "input": { "workspaceId": "ws-1", "path": "dist/a.js" },
            "dependencies": [],
            "parallelSafe": false
          }
        ]
      }
    ]
  }
}
```

`parallelSafe` is derived from the registered tool metadata
(`BatchToolInvoker.describe`) and is execution-affecting, so a metadata change
between create and spend changes the fingerprint and requires a new approval.
`timeoutMs` appears only when the call set one, and `groups` is absent when the
plan has no groups, matching `normalizePlan`.

The manifest is exact data, not prose. It contains every normalized child
invocation, execution dependency, timeout and concurrency/ordering setting
that affects what runs. There are no wildcard entries, directory patterns or
"any matching file" predicates. The caller must list each action explicitly.

### One normalization seam

`packages/mcp-server/src/tools/batch-tools.ts` and the approval path must not
each interpret the raw `tool_batch` input differently. Extract one small module
in `packages/mcp-server` (`approval-batch.ts`) that owns:

- `normalizeBatchManifest(rawInput, describe)` — validates using the same bounds
  as `toolBatchSchema` (at most 50 calls in total, at most 20 groups, existing
  timeout limits), assigns the same default call/group ids as `normalizePlan`,
  derives `parallelSafe` from the tool metadata resolver, rejects duplicate ids,
  unknown dependencies and nested `tool_batch` calls, and returns a plain
  canonical manifest.
- The executor and the approval fingerprint both operate on this returned
  manifest. The registry passes the normalized manifest into the executor on
  both the plain and the approved path; no handler re-reads the raw input after
  an approval is granted.

Normalization happens once in `ToolRegistry.invokeInternal` for both `invoke`
and `invokeApproved`. Child inputs are prepared with the same per-tool
preparation used by single-action approvals before the manifest is frozen, so
later workspace/cwd/routing changes produce a different fingerprint. The
frozen manifest entries are what execute; a second input preparation that would
change an entry is a mismatch, not a silent rewrite.

The approval fingerprint remains `computeApprovalActionFingerprint` over
`frozenActionJson` (`{ tool: 'tool_batch', input: manifest }`), so any added,
removed, reordered or edited child — including changing a dependency, timeout,
argument or `parallel`/`maxConcurrency` — changes the fingerprint and requires
a new approval.

### When a batch needs approval

For a normalized manifest, `ToolRegistry` evaluates every child with the same
mutation inspection, scope, harness/admission and permission-profile checks as
a standalone call, in manifest order.

- If every child is `ALLOW` under the active profile and policy, the batch
  executes as it does today with no approval request and no grant.
- If any child is profile `DENY`, fails scope/containment/input validation, or
  is unknown/unpreparable, the **whole batch refuses before creating a request
  or running any child**. A batch must never launder a denied action by mixing
  it with allowed ones, and partial create-side evaluation must not leave a
  pending request for a batch that could not run whole.
- If at least one child would require an `ASK`/host confirmation, the batch is
  governed: create **one** pending approval request covering the entire exact
  manifest and run no child until `invokeApproved('tool_batch', manifest,
  approvalId)` spends it. Child invocations must not create individual pending
  requests.

The create-side harness/admission evaluation must be side-effect free.
`validateHarnessMutation` is stateful: in `require_preparation` mode it consumes
prepared paths (`harnessActivation.consumePath`), and in the default mode it
auto-prepares paths and can bootstrap the harness. Running it before a human
decision would spend preparations for an approval that may be denied and would
mutate the workspace before approval. Create-side evaluation therefore uses a
read-only preflight of the same gates (profile, scope, harness-active and
prepared-state checks, opaque-gate decision) without bootstrap, preparation or
claiming. The claiming `validateHarnessMutation` run stays on the approved
execution path, so a denied, expired or cancelled request leaves the client's
preparations untouched.

The batch path owns creation before the generic dispatcher handling, so a
profile that asks for confirmation even on reads never produces a second,
dispatcher-level `tool_batch` request whose frozen action is the raw input. One
batch has exactly one pending record: the manifest one.

This applies when the unified approval creation port is configured. Without
that port, existing host/legacy batch behavior is unchanged; replacing host
confirmation with unified batch prompts is part of the later host-adapter
migration, not this slice.

### Target-state binding for the whole manifest

Batch approval must bind both action and target state (#19 §14). Add a batch
form beside the single-action digest:

- For each child that has a target state, compute its bounded digest through
  the existing shared extraction and target-state module, including dirty and
  untracked Git worktree bytes.
- Combine the child states under one canonical document keyed by call id,
  reusing the existing `APPROVAL_TARGET_STATE_ALGORITHM` domain prefix with an
  explicit batch discriminator:

  ```text
  sha256("unified-approval-target-state/v1\n" + canonicalJson({
    "version": 1,
    "scope": "tool_batch",
    "targets": [{ "callId": "delete-1", "state": { "...existing state..." } }]
  }))
  ```

  The stored `targetState` stays the existing
  `{ version: 1, algorithm, digest, kind }` shape with `kind: "composite"`.
  A separate `unified-approval-batch-target-state/v1` algorithm string would be
  refused by `isApprovalTargetState`, which pins `algorithm` to
  `APPROVAL_TARGET_STATE_ALGORITHM` and `kind` to
  `filesystem | git | composite`; reusing the constant is why this slice needs
  no domain change. Entries are included only for children whose single-action
  state is `targetStateRequired: true`, in manifest order. If no child has a
  target state, the batch records `targetStateRequired: false` / no
  `targetState`.
- If any child target state is `unbounded`, `unreadable` or
  `unsupported-platform`, creating the batch approval refuses closed with
  `PERMISSION_REQUIRED` and no pending record.
- Spend recomputes the batch state from the exact frozen manifest and passes it
  through the existing approve/consume gate. Drift in any child cancels the
  approved row atomically with `target-drift` and executes nothing, using the
  existing `cancelApprovedForTargetDrift` path and audit event. Added or
  changed files are detected either by the changed manifest fingerprint (an
  18th call) or by the target-state digest (bytes under a frozen target
  changed).

The batch state is a hash only and follows the same non-presentation rule as
single-action target states.

### Spending a manifest grant

Only `invokeApproved('tool_batch', input, approvalId)` may spend a manifest
grant. The existing gate consumes it once after checking action fingerprint,
scope, expiry, goal liveness and target state. After the spend, the handler
executes exactly the entries in the consumed normalized manifest:

- Every child still runs its normal policy, profile `DENY`, workspace scope,
  claiming harness/admission (bootstrap, preparation and path consumption happen
  here, never at create), goal lease and input validation. The manifest grant
  substitutes only the `ASK` confirmation for an entry that is present in the
  consumed manifest with an identical tool and prepared input.
- No child is added, removed, reordered or substituted at execution time. A
  missing/mismatched entry refuses the child and does not consume a second
  time.
- The grant is scoped to that one `tool_batch` invocation. A child handler
  cannot start another `tool_batch` and cannot pass the grant to recursive
  invocations (`mcp_call`, delegated tools, nested batches): the grant context
  is cleared before child handlers run and is only supplied to direct manifest
  children by the batch executor.
- Multiple manifest children share the single consumed grant; there is no
  one-grant-per-child unspent supply. Replay of the same batch or reuse of its
  `approvalId` refuses as `not-approved`/`PERMISSION_DENIED` with nothing
  executed.
- Partial failure does not refund the grant. Already-executed children cannot
  be rolled back, and independent later entries may continue according to
  existing `executeBatch` dependency semantics. Retrying requires a fresh
  approval request for the exact remaining/full manifest and a new decision.
- Cancel, expiry, goal death, target drift and malformed/legacy records refuse
  and/or cancel through the same paths as single-action approvals.

### Plain-language explanation and bounds

The human must be able to understand the manifest before deciding. The existing
record fields carry the explanation; no storage migration is required.

- `effectSummary` states the exact count and bounded group summary, for example
  "Execute 17 exact actions: delete 17 files under dist/". It must not say
  "all files matching…" or imply a reusable policy.
- `blastRadius` contains one bounded plain-language entry per child in manifest
  order. The record validator accepts up to 50 entries
  (`MAX_APPROVAL_BLAST_RADIUS_ENTRIES` raised 8 → 50), but the single-action
  producer keeps truncating at eight (`approval-analysis` `LISTED_TARGETS`), so
  existing single-action explanations and their tests do not widen; only
  manifest records may use the larger bound. Concretely, the domain constant
  becomes 50 and `approval-analysis` gains its own
  `SINGLE_ACTION_BLAST_RADIUS_ENTRIES = 8` so its truncation stays as today.
  Each entry includes the child id, tool and concise action.
- The combined summary, all blast-radius entries, uncertainty, reversibility and
  safeguards must fit the existing bounded record lengths. If an entry cannot be
  shown within bounds, creation refuses closed rather than truncating the
  explanation while fingerprinting something larger.
- Reversibility and safeguards are the aggregate of the children: undo is
  claimed only if every action is undoable, and any uncertainty is retained.
  The category is the highest-risk child category. This aggregation applies to
  in-process creation; broker-created requests keep the absent
  reversibility/safeguards/uncertainty fields described under Protocol and
  storage.
- Presentation never prints the target-state digest or turns the manifest into
  a broad grant. The existing `Approve <id>` / `Deny <id>` flow is unchanged.

### Protocol and storage

No broker protocol version bump and no database migration are needed, but the
broker path needs a small broker-side change:

- The in-process `ApprovalRequestCreationPort` already carries the frozen
  action, summary fields, scope, target-state requirement and target-state
  digest.
- Broker v4 `create` deliberately does **not** accept caller-written summaries:
  its strict key allowlist is `workspaceId`, `goalId`, `category`,
  `frozenAction`, `scope`, `targetStateRequired`, `targetState`, `ttlMs`, and
  `buildBrokerApprovalSummaries` synthesizes generic prose in the broker.
  Adding `effectSummary`/`blastRadius` to the wire would re-open caller-written
  presentation text, so this slice keeps `create` unchanged: when
  `frozenAction` is `{ tool: 'tool_batch', input: <manifest> }`, the broker
  itself derives the explanation from the frozen manifest — exact action count
  in `effectSummary` and one bounded blast-radius entry per manifest child, in
  manifest order — and stores them on the created record. Reversibility,
  safeguards and uncertainty stay absent on broker-created requests exactly as
  they do today for single actions; the broker never accepts prose from the
  caller. The same derivation refuses closed (no record) when the manifest
  cannot be bounded into the record limits.
- `APPROVAL_BROKER_MAX_REQUEST_BYTES` (64 KiB) caps the whole `create` line, so
  on the broker path a manifest must fit inside that line along with the scope
  and target state; an oversized create is refused before any record is
  written, never truncated.
- `decide`, `consume` and `invokeApproved` already validate the exact
  fingerprint/target state and consume once.
- `ApprovalRequestRecord` already stores `frozenActionJson`, `scopeJson` and
  target state. The only domain change is the displayed blast-radius bound for
  manifest submissions (and its validation test).
- `MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH` (65,536) already bounds the frozen
  manifest. A canonical manifest above that bound refuses at create with
  `PERMISSION_REQUIRED` and leaves no pending row; it is never truncated.

### Explicit non-goals

- No wildcard, glob, directory-predicate or "all deletes under X" manifest
  forms. Those remain refused as unbounded by target-state extraction or must
  be expanded to explicit calls before requesting approval.
- No persistent batch grant, remembered user consent or session-wide
  permission.
- No atomic transaction or rollback for partially failed batches.
- No automatic retry after a consumed batch fails.
- No change to host-adapter replacement or cross-client conformance in this
  slice.

## Test checklist

**Manifest seam**

- `normalizeBatchManifest` accepts top-level calls and groups, assigns the
  same default ids as execution, preserves order/dependencies/timeouts and
  rejects duplicate ids, unknown dependencies, nested `tool_batch` and
  over-limit plans.
- Same raw plan always yields the same frozen action/fingerprint; adding an
  18th call, removing a call, reordering calls, editing any child argument,
  dependency, timeout or concurrency changes the fingerprint.
- The frozen manifest carries the normalized keys (`input`, `dependencies`),
  the derived `parallelSafe` and `maxConcurrency`; a tool-metadata change that
  flips `parallelSafe` changes the fingerprint and requires a new approval.
- Child preparation is frozen into the manifest; changing workspace root/cwd
  or routing between create and spend produces a mismatch and executes nothing.

**Create and policy**

- Mixed batch with one `ASK` child creates exactly one pending request and runs
  no child; no individual child pending records are created.
- A profile that asks for confirmation on reads still produces only the
  manifest request, never a dispatcher-level `tool_batch` request.
- All-`ALLOW` batch executes with no request and no spend.
- Any `DENY` child refuses the whole batch before creating a pending request
  and executes nothing; profile `DENY` is never overridden by a batch approval.
- Unknown/preparation-failing child, malformed manifest, nested batch and
  over-limit manifest refuse with nothing created or executed.
- Create-side evaluation is side-effect free: a governed batch does not
  bootstrap the harness, prepare paths or consume prepared paths; a denied or
  expired request leaves existing preparations intact, and the later approved
  batch claims/consumes them once at spend.
- Target state is required when any child has targets; any child
  `unbounded`/`unreadable`/`unsupported-platform` refuses create with no
  pending record; target-less batch records `targetStateRequired: false`.
- The batch target state validates as the existing `ApprovalTargetState` shape
  (same algorithm constant, `kind: "composite"`) so it needs no domain change.
- A manifest whose canonical JSON exceeds `MAX_APPROVAL_FROZEN_ACTION_JSON_LENGTH`
  refuses create with no pending record.

**Spend, replay and drift**

- Create → approve → `invokeApproved('tool_batch', manifest, id)` executes
  every exact child once and consumes once; replay refuses with nothing
  executed.
- Added 18th child, removed/reordered child, changed child input, changed
  dependency/timeout or changed concurrency refuses fingerprint mismatch
  without consuming or executing.
- Changing a targeted file or dirty/untracked Git path between approval and
  spend refuses `target-drift`, atomically cancels the approved row and
  executes nothing; a fresh request after the change succeeds when approved.
- Cancel, expiry, goal death and malformed/legacy bindings refuse as for
  single-action approvals.
- A batch child cannot invoke a nested `tool_batch`, cannot create/spend an
  approval, and cannot pass the manifest grant to recursive calls.
- Partial child failure consumes the single grant once and requires a fresh
  approval to retry; independent/dependent semantics match `executeBatch`.

**Broker and presentation**

- Broker create/decide/consume integration with a governed batch over real
  temp paths demonstrates one pending request and exact-manifest execution.
- Broker create for a `tool_batch` manifest still accepts only the v4 key
  allowlist (no caller prose), derives the exact count and one bounded
  blast-radius entry per manifest child broker-side, and refuses a create line
  over the 64 KiB cap with no record written.
- Rendered approval presentation lists every manifest entry within bounds,
  states the exact count, describes decline accurately and never prints the
  target-state digest.
- Oversized/unshowable manifest refuses create rather than truncating the
  human explanation.

## Implementation slices

1. `approval-batch.ts` normalization + fingerprint tests, shared with the
   batch executor.
2. Create-side policy evaluation, one-request creation and batch target-state
   digest with fail-closed tests.
3. Spend-side manifest grant context, replay/recursive-isolation tests and
   partial-failure behavior.
4. Broker-side manifest summary derivation, presentation bounds and
   audit/issue evidence.
