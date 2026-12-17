# Slice 37 — broker-backed consume trust path for the execution port (#19)

Parent: #19. Prerequisite closed: #1308. Previous slices: create-side port (#1330),
runtime wiring (#1331), localized presentation (#1334).

## The problem this closes

`approvalExecutionPort` is the only path from an `approved` grant to execution, and
no production runtime installs it. The reason is not missing plumbing: the spend
gate reads the approval store directly.

```ts
// packages/application/src/approval-request-service.ts
public async executeApproved(approvalId, frozenAction, attempt, now) {
  // goal liveness read, then:
  return consumeApprovalForExecution(this.store, { approvalId, actionFingerprint, attempt, now });
}
```

`consumeApprovalForExecution` revalidates the stored record (`state === 'approved'`,
`consumedAt === null`, `expiresAt > now`), compares `actionFingerprint`, checks
`isWithinApprovedScope(approvedScope, attempt)` on every dimension, and then calls
`store.consume(...)` once. That is the correct gate, and it is unreachable from a
caller once option 1 is enforced: under #1308 the store lives in the broker uid's
`0700` data directory, so the caller that owns the tool runtime cannot open it.

So the trust path splits in two, and only the first half exists:

| half | owner | state |
| --- | --- | --- |
| create a pending request | caller asks broker, broker stores | wired, opt-in (#1330/#1331) |
| decide (`approved` / `denied`) | broker dialog + broker-owned credential | wired (#1331) |
| **consume a grant once, exactly** | **nobody** | **missing** |

Without a consume half, wiring `approvalExecutionPort` would force the caller to
open the broker's store — exactly the same-uid write the broker exists to prevent.

## What the broker must not become

The #1308 issue contract says the broker has no operation that "spends, executes,
or mutates a grant on the caller's behalf", and this slice keeps execution out of
the broker. The broker has no workspace mount, no goal lease, no tool registry, no
Active Project scope and no `ToolRegistry` admission path. Giving it execution
would put a general command executor inside the trusted uid, driven by
model-chosen input — strictly worse than the current state, because the trusted
uid would then run the untrusted action.

This slice **amends** that #1308 wording for one operation: `consume` is allowed
to flip the stored grant from `approved` to `consumed` exactly once. "Spends" now
means "transitions the grant once"; the broker still never executes anything and
never hands out the action, scope, summary or credential. The amendment is the
minimal authority transfer that lets the trusted uid stay authoritative over the
store while the runtime that owns the action keeps executing it.

Execution stays in the runtime that owns the action. What crosses the boundary is
authority, once.

## Decision

The broker gains one operation, `consume`, and nothing else:

```ts
interface ApprovalBrokerConsumeRequest {
  readonly op: 'consume';
  readonly version: 3;
  readonly approvalId: string;          // <= 128 chars
  readonly actionFingerprint: string;   // sha-256 hex, as stored
  readonly attempt: PolicyRequest;      // principal/action/resource/context
}
```

`attempt` is the same `PolicyRequest` the local gate checks today
(`buildToolApprovalAttempt`: principal, action, resource `{kind:'tool', id}`,
context `{workspaceId, goalId?, executionGeneration?}`). It is caller-supplied by
construction — the broker cannot know the tool name or goal generation — so the
broker treats it as a claim to validate, never as scope. Validation is the existing
`isWithinApprovedScope(stored.scopeJson, attempt)`, unchanged and reused.

The response is a decision, never authority data:

```ts
type ApprovalBrokerResponse =
  | { ok: true; op: 'consume' }                       // consumed, exactly once
  | { ok: false; reason: ApprovalBrokerRefusalReason } // nothing consumed
```

No frozen action, no scope, no summary, no credential, no record copy leaves the
broker on this path. The caller already holds the frozen action it is about to
execute; the broker only confirms that this exact fingerprint, in this exact scope,
was approved and is now spent.

### Ordering inside the broker

1. parse with a strict key allowlist (`op`, `version`, `approvalId`,
   `actionFingerprint`, `attempt`); any other key is `malformed-request`;
2. read the record; missing → `not-found`; invalid → `malformed-request`;
3. `state !== 'approved'` or `consumedAt !== null` or `expiresAt <= now` →
   `not-approved` (expiry is a refusal, not a sweep, at the spend clock);
4. `stored.actionFingerprint !== request.actionFingerprint` →
   `fingerprint-mismatch`;
5. malformed stored `scopeJson` → `malformed-request`;
6. record/scope coherence: parsed `scope.context.workspaceId` must equal
   `stored.workspaceId`, and `scope.context.goalId` must equal `stored.goalId`
   (both absent allowed); mismatch → `malformed-request`. Broker `create` also
   refuses a request whose `workspaceId`/`goalId` disagree with
   `scope.context` as `malformed-request`, so new records are coherent by
   construction and this step only back-stops rows written by an older broker;
7. `isWithinApprovedScope` refusal reports its dimension
   (`principal-mismatch`, `action-mismatch`, `resource-mismatch`,
   `workspace-mismatch`, `goal-mismatch`, `generation-mismatch`) and consumes
   nothing;
8. `store.consume(approvalId, actionFingerprint, now)`; `false` means another
   spender won the race → `not-approved`, never a second success;
9. emit `consumed` on the broker's event sink, then answer `{ ok: true }`.

Steps 2, 3, 4, 7 and 8 are exactly the body of `consumeApprovalForExecution`
(`packages/permissions/src/approval-execution-gate.ts`), which stays the single
implementation of the gate; steps 1, 5, 6 and 9 are the broker adapter around it.
The local runtime stops calling the gate directly.

`ApprovalRequestService` gains one public method for that adapter, e.g.
`consumeApprovedByFingerprint({ approvalId, actionFingerprint, attempt, now })`:
it calls `consumeApprovalForExecution`, and only on `ok` re-reads the record
through the existing private `readRecord` and calls the existing private
`emitRecordEvent('consumed', record, now)` (the audit row is written from the
broker-owned store and the broker's event sink, which is already wired in the
broker's service construction). `ApprovalBrokerService` gains the matching
`consume` member and `createApprovalBrokerService` forwards it to that method.
A refusal emits no `consumed` event. The existing `executeApproved` keeps its
signature for the local store path and tests.

### Goal liveness is a caller-side fence, not a broker step

`consumeApprovalForExecution` does **not** check goal liveness. That check lives
one layer up in `ApprovalRequestService.executeApproved`
(`packages/application/src/approval-request-service.ts`), and it cannot move into
the broker: the broker's `ApprovalRequestService` is built over the broker-owned
data directory with no `goalLiveness` port, and goal state lives in the caller's
workspace database, which the broker has no mount or socket for. Wiring caller
goal state into the trusted uid is out of scope.

So the fence stays where it already runs — in the runtime that owns the goal:

- `createApprovalBrokerExecutionPort({ socketPath, goalLiveness })` runs the
  pre-check from `attempt.context` — the only record identity the port has,
  since `executeApproved` receives `(approvalId, frozenAction, attempt, now)`
  and the broker store is caller-unreadable. When
  `attempt.context.goalId` is present and
  `isGoalLive(attempt.context.workspaceId, attempt.context.goalId) !== true` →
  `{ ok: false, reason: 'not-approved' }`; a throwing read → `store-failed`;
  `attempt.context.goalId === undefined` → no read (non-goal request);
- that use of `attempt.context` is equivalent to the stored `record.goalId` /
  `record.workspaceId` read the local `executeApproved` does, because the
  broker's consume step 7 requires `attempt.context.goalId` /
  `workspaceId` to equal the stored `scope.context` values, and consume step 6
  requires `scope.context` to equal `stored.goalId` / `stored.workspaceId`.
  So an attempt that passes the broker gate names the same goal the local read
  named; an attempt naming a different goal is refused `goal-mismatch` by the
  broker. Absent stored goal is `context.goalId === undefined` on both sides;
- after `consume`, `ToolRegistry`'s existing mutation fence
  (`goalMutationFence.begin` + the recorded-generation recheck) still runs
  unchanged, so an execution whose lease dies is refused after the spend (fail
  closed, no replay).

What this placement does **not** prove, stated plainly: the broker cannot attest
goal liveness, so a caller that deliberately skipped the pre-check could consume a
grant for a goal that died between decision and spend. The broker still enforces
fingerprint, scope and single-use; see "Residual risk" for who can reach the
socket. The alternative — trusting a caller-supplied liveness boolean — would add
a protocol field the broker cannot verify, so the doc rejects it.

### Caller side

`createApprovalBrokerExecutionPort({ socketPath, goalLiveness })` implements
`ApprovalExecutionPort.executeApproved(approvalId, frozenAction, attempt, now)`:

- compute `actionFingerprint` locally from the exact frozen action
  (`computeApprovalActionFingerprint`, the same function the create side uses);
  a circular or non-canonical action refuses as `malformed-request` before any
  socket write;
- run the goal-liveness pre-check above (fail closed, before any socket write);
- send one `consume` line, bounded by a short timeout (a consume performs no
  dialog, so it does not need `APPROVAL_BROKER_DECISION_TIMEOUT_MS`);
- map the reply through the explicit table below; unreachable socket, timeout,
  non-JSON, an `op` mismatch or any reason the port does not carry →
  `store-failed`.

Protocol changes this requires in `apps/cli/src/commands/approvals-broker.ts`:

- `ApprovalBrokerRefusalReason` gains the gate reasons it does not carry today:
  `not-approved`, `principal-mismatch`, `action-mismatch`, `resource-mismatch`,
  `workspace-mismatch`, `goal-mismatch`, `generation-mismatch`;
- the client's `APPROVAL_BROKER_REFUSAL_REASONS` allowlist adds the same members
  (otherwise `parseApprovalBrokerResponse` rejects the reply as unreadable);
- `ApprovalBrokerRequest` / `ApprovalBrokerResponse` gain the `consume` variants
  (`{ ok: true; op: 'consume' }` — no extra keys), and `parseApprovalBrokerResponse`
  checks `expectedOp === 'consume'` returns no action/scope/summary fields.

Mapping from broker refusal reason to `ApprovalExecutionFailureReason`:

| broker reason | port reason |
| --- | --- |
| `malformed-request`, `not-found`, `fingerprint-mismatch`, `store-failed` | same |
| `not-approved` | `not-approved` |
| `principal-mismatch`, `action-mismatch`, `resource-mismatch`, `workspace-mismatch`, `goal-mismatch`, `generation-mismatch` | same |
| `peer-refused`, `expired`, `not-pending`, `credential-*`, `dialog-*`, `create-refused`, `unsupported-version`, `unknown-operation` | `store-failed` |

The runtime installs it only when `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` names an
absolute path — the same gate the create-side port already uses. Absent or
relative leaves `approvalExecutionPort` uninstalled and every `invokeApproved`
call keeps refusing with "no approval port is configured".

## Residual risk, stated honestly

After a successful `consume`, the caller executes the frozen action itself. A
caller that asked the broker to spend grant A could, in principle, execute action
B instead. That is not new: the executor is Unified's own `ToolRegistry`, not the
model. The broker's job is to guarantee that the human approved exactly one
action, in one scope, once. The executor's job is to run that action. Consuming
and executing cannot both be broker-owned without moving the whole runtime into
the trusted uid, which this slice refuses.

Who can send a `consume` line: the same kernel peer admission as every other
broker operation — the admitted uid/group from `SO_PEERCRED`, not the presence or
absence of an MCP tool. Any admitted caller-uid process (including the MCP
`shell`/`file` tools in the threat model) can connect and send a `consume` for an
`approvalId` and `attempt` it knows. What such a process cannot do is create an
approval for an action the human did not see, mark one `approved`, widen its
fingerprint or scope, or consume it twice. The worst case for a caller that
already knows a pending/approved id is burning that one grant — a denial of
service against an approval the human was going to decide anyway, never execution
authority and never any record data. The controls that hold are fingerprint,
scope, single-use, expiry and goal liveness (caller-side); the boundary is not
"the model has no tool for it".

What the boundary does buy, and what must stay true:

- the caller cannot mark a request `approved` (needs the broker dialog + credential);
- the caller cannot consume a grant it was not approved for (fingerprint + scope);
- the caller cannot consume twice (single-use transition inside the broker);
- the caller cannot consume an expired grant (broker clock at consume);
- the caller runtime refuses a goal-dead grant before asking the broker; the broker
  itself cannot read goal state, so this fence stays caller-side (above);
- a broken or missing broker refuses rather than falling back to a local store read.

## Protocol version

The parser checks `version` before `op` (`approvals-broker.ts`: the
`record.version !== APPROVAL_BROKER_PROTOCOL_VERSION` check precedes the op
branches), so a v3 `consume` request to a v2 broker is refused as
`unsupported-version`; it never reaches the op switch. The version constant
moves to 3 and every operation carries it: create, decide, listPending, history
and consume. The create-side and decide-side shapes are unchanged; only the
accepted version value moves.

Upgrade ordering matters because the broker is a long-running installed service
that is upgraded and restarted independently of caller runtimes. After a v3
broker is installed, every existing v2 caller is refused `unsupported-version` on
create/decide/listPending/history until its runtime is upgraded too, and a v3
caller against a v2 broker is refused the same way. The documented rollout
therefore upgrades the installed broker unit/package and the runtime package in
the same release, and accepts the fail-closed refusal window between the two
steps: no approval is created, decided or consumed during it, and nothing silently
succeeds. Accepting both v2 and v3 in the broker for a transition period was
considered and rejected — it widens the parser surface for an opt-in feature whose
current state is "no live execution authority" anyway, and a refusal is already
the safe outcome.

## Tests this slice must leave behind

Broker (`apps/cli/src/commands/approvals-broker.test.ts`):

- `consume` on a `pending` / `denied` / `expired` / already-consumed record refuses
  and leaves `consumedAt` unchanged;
- fingerprint drift → `fingerprint-mismatch`, nothing consumed;
- scope drift per dimension (workspace, goal, action, resource, generation) →
  the dimension's reason, nothing consumed;
- a second `consume` after a successful one → `not-approved` (single use);
- caller-supplied `frozenAction`, `scope`, `workspaceId`, `decision`, `credential`
  or summary fields → `malformed-request` before the store is touched;
- `workspaceId` / `goalId` disagreeing with `scope.context` on create, or a
  stored record whose `scope.context` disagrees with `record.goalId` /
  `record.workspaceId` on consume → `malformed-request`;
- the success reply carries no action, scope, summary or credential field;
- the broker `parseApprovalBrokerResponse` accepts `not-approved` and the scope
  dimension reasons and maps them through the caller table;
- a successful `consume` emits exactly one `consumed` event (approvalId,
  workspaceId, actionFingerprint) on the broker's event sink; a refused
  `consume` emits none.

Caller port (`apps/cli/src/commands/approvals-broker.test.ts`):

- `attempt.context.goalId` with a dead goal → `not-approved` before any socket
  write; throwing `goalLiveness` read → `store-failed`, nothing sent; absent
  `attempt.context.goalId` skips the read and still sends `consume`;
- unreachable socket / timeout / non-JSON / op mismatch / broker-only reason →
  `store-failed`;
- success reply → `{ ok: true }` and the frozen action is never sent to the broker.

Runtime (`packages/mcp-server/src/tool-registry.test.ts`, already covering
`invokeApproved`): unchanged, and still green — the port contract does not move.

Integration (`apps/cli/src/commands/approvals-broker-consume.integration.test.ts`):

- create as caller → decide as broker (injected dialog/secret) → consume as caller
  → `invokeApproved` executes once; a replay of the same `approvalId` refuses;
- a grant whose goal died between decide and consume refuses at the caller port's
  liveness pre-check, before any `consume` line is written;
- broker socket removed between decide and consume → `store-failed`, no execution.

## What this slice does not do

- It does not execute anything in the broker, and does not let the broker choose
  what runs.
- It does not move goal liveness into the broker or add a caller-supplied liveness
  field to the protocol.
- It does not weaken the local gate: `consumeApprovalForExecution` stays the only
  implementation of spend, and the local store path stays for tests and for hosts
  that never install the broker (where the execution port stays unwired).
- It does not change the create-side or decide-side wire shapes; create gains one
  coherence refusal (`workspaceId`/`goalId` vs `scope.context`) so stored records
  stay readable by the consume gate's goal-liveness equivalence.
- It does not add blanket/session/workspace-wide grants; consumption is still one
  exact request, one fingerprint, one scope, one use.

## Rollout

1. Land `consume` in the broker with the tests above **and** the matching caller
   adapter in the same release. The v3 bump means a v3 broker does not behave
   "as today" for v2 callers: it refuses them `unsupported-version` on create,
   decide, listPending and history before op dispatch, so no v3 broker is
   deployed to an installed host without the v3 runtime.
2. Land the caller adapter and the runtime gate on
   `UNIFIED_MPC_APPROVAL_BROKER_SOCKET`.
3. Upgrade the installed broker unit/package and the runtime package together in
   one release; the refusal window between the two restarts is fail closed, as
   stated under Protocol version.
4. Prove the multi-uid path on the installed host: caller creates, operator decides
   in the broker session, caller consumes, and a same-uid `unified-mpc approvals`
   cannot consume or re-decide the broker-owned row.
5. Only then update `docs/APPROVAL_TRUST_BOUNDARY_DECISION_19.md`'s "must be true
   before wiring" checklist to checked, and comment the evidence on #19.

Refs #19
