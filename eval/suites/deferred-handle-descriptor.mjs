/**
 * Deferred handle and settlement derivation (#140 deferred-handle-descriptor suite).
 *
 * `deferred-handle-descriptor.ts` decides two things the workspace journal's `deferred_handles`
 * ledger depends on: which response hands back a handle some authority in this runtime can answer
 * for, and which response proves its own call already finished. A wrong handle keeps a goal pinned
 * forever with nothing able to ask; a missing one releases a pin over live work. Every rule here is
 * therefore pinned by tool family, including the tools that deliberately record nothing.
 *
 * Each metric is an invariant: a wrong rule turns a `1` into a `0`. Fixtures are single-purpose —
 * a value refused by two different rules would pin neither, so each refusal fixture is otherwise
 * valid for the rule it targets.
 */

import {
  AGENT_SWARM_TOOLS,
  CODEX_TASK_TOOLS,
  DIRECT_PROCESS_TOOLS,
  DURABLE_TASK_TOOLS,
  MERGE_VERIFICATION_TOOLS,
  SETTLEMENT_TOOL_NAMES,
  SWARM_READ_SETTLED_CLOSURE_CODE,
  TASK_CREATE_SETTLED_CLOSURE_CODE,
  VERIFICATION_SETTLED_CLOSURE_CODE,
  WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE,
  WRAPPED_PROCESS_TOOLS,
  isAgentSwarmTool,
  isCodexTaskTool,
  isDirectProcessTool,
  isDurableTaskTool,
  isMergeVerificationTool,
  isWrappedProcessTool,
  recordableDeferredHandle,
  recordableDeferredSettlement,
} from '../../packages/mcp-server/dist/index.js';

export const name = 'deferred-handle-descriptor';

const input = { workspaceId: 'workspace-1' };
const ok = (structuredContent) => ({ structuredContent, isError: false });
const failed = (structuredContent) => ({ structuredContent, isError: true });

const sameSet = (actual, expected) =>
  actual.size === expected.length && expected.every((name) => actual.has(name));

export async function run() {
  const workspaceOf = (length) => 'w'.repeat(length);
  const longHandle = 'h'.repeat(256);

  return {
    metrics: {
      // ---- direct and wrapped process handles ------------------------------------------------
      // The provider is the tool family, not the shape: a direct tool answers at the top level and
      // a wrapped one nests the same process under `process`.
      recordsDirectProcessHandle:
        JSON.stringify(recordableDeferredHandle('process_start', input, ok({ processId: 'proc-1' })))
          === JSON.stringify({ workspaceId: 'workspace-1', provider: 'process', handleId: 'proc-1' })
          ? 1
          : 0,
      pinsDirectProcessToolSet:
        sameSet(DIRECT_PROCESS_TOOLS, [
          'process_start',
          'project_dev',
          'project_test',
          'project_lint',
          'project_typecheck',
          'project_build',
        ])
          && [...DIRECT_PROCESS_TOOLS].every((tool) => isDirectProcessTool(tool))
          && [...DIRECT_PROCESS_TOOLS].every(
            (tool) => recordableDeferredHandle(tool, input, ok({ processId: 'proc-1' }))?.handleId === 'proc-1',
          )
          ? 1
          : 0,
      recordsWrappedProcessHandle:
        sameSet(WRAPPED_PROCESS_TOOLS, ['benchmark_run', 'run_affected_tests'])
          && [...WRAPPED_PROCESS_TOOLS].every((tool) => isWrappedProcessTool(tool))
          // The provider is asserted per wrapped tool: the closure probe is routed by it, so a
          // silently swapped provider asks the wrong authority and the row never closes.
          && [...WRAPPED_PROCESS_TOOLS].every(
            (tool) =>
              JSON.stringify(recordableDeferredHandle(tool, input, ok({ process: { processId: 'proc-2' } })))
                === JSON.stringify({ workspaceId: 'workspace-1', provider: 'process', handleId: 'proc-2' }),
          )
          ? 1
          : 0,
      // A real success response omits `isError`, so the handle path cannot require
      // `isError === false`: that rewrite would record no handle for any provider.
      recordsHandleWithoutIsErrorFlag:
        recordableDeferredHandle('process_start', input, { structuredContent: { processId: 'proc-6' } })
          ?.handleId === 'proc-6'
          ? 1
          : 0,
      // The two shapes are not interchangeable: each family reads only its own nesting, so a tool
      // moved between the sets records nothing rather than recording the wrong id.
      wrappedToolIgnoresTopLevelProcessId:
        recordableDeferredHandle('benchmark_run', input, ok({ processId: 'proc-3' })) === undefined ? 1 : 0,
      directToolIgnoresNestedProcessId:
        recordableDeferredHandle('process_start', input, ok({ process: { processId: 'proc-3' } })) === undefined ? 1 : 0,
      // A backgrounded shell can outlive its own process, so its id speaks for nothing: the
      // fixture carries a valid id so only the deliberate absence can refuse it.
      refusesUnroutedProcessTools:
        recordableDeferredHandle('shell', input, ok({ processId: 'proc-4' })) === undefined
          && recordableDeferredHandle('wsl_exec', input, ok({ processId: 'proc-4' })) === undefined
          && recordableDeferredHandle('unrouted_tool', input, ok({ processId: 'proc-4' })) === undefined
          ? 1
          : 0,

      // ---- durable task handles --------------------------------------------------------------
      recordsDurableTaskHandle:
        sameSet(DURABLE_TASK_TOOLS, ['task_create'])
          && isDurableTaskTool('task_create')
          && recordableDeferredHandle('task_create', input, ok({ task_id: 'task-1' }))?.provider === 'task'
          && recordableDeferredHandle('task_create', input, ok({ task_id: 'task-1' }))?.handleId === 'task-1'
          ? 1
          : 0,
      // `task_create` answers a `processId` too; the task id is the handle whose closure route can
      // answer, so the process id alone must record nothing.
      durableTaskIgnoresProcessId:
        recordableDeferredHandle('task_create', input, ok({ processId: 'proc-5' })) === undefined ? 1 : 0,

      // ---- verification handles --------------------------------------------------------------
      // Only a queued attempt hands back an id to ask about: a completed run already holds a
      // receipt and closes its own journal row instead.
      recordsOnlyQueuedVerificationAttempt:
        sameSet(MERGE_VERIFICATION_TOOLS, ['merge_verification_run'])
          && isMergeVerificationTool('merge_verification_run')
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'queued', attemptId: 'a-1' }))
            ?.provider === 'verification'
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'completed', attemptId: 'a-1' }))
            === undefined
          // Only `queued` waits for the status port: a failed or still-running attempt and an
          // absent status all have no queue entry to ask about.
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'failed', attemptId: 'a-1' }))
            === undefined
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'running', attemptId: 'a-1' }))
            === undefined
          // `interrupted` is a real stored status and still has no queue entry to ask about.
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'interrupted', attemptId: 'a-1' }))
            === undefined
          && recordableDeferredHandle('merge_verification_run', input, ok({ attemptId: 'a-1' })) === undefined
          ? 1
          : 0,
      verificationUsesAttemptId:
        recordableDeferredHandle('merge_verification_run', input, ok({ status: 'queued', attemptId: 'a-1' }))
          ?.handleId === 'a-1'
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'queued', receiptId: 'r-1' }))
            === undefined
          ? 1
          : 0,

      // ---- codex handles ---------------------------------------------------------------------
      // The codex task lives in the service that launched it, so its id is the only handle any
      // probe can answer for.
      recordsCodexTaskHandle:
        sameSet(CODEX_TASK_TOOLS, ['codex_run'])
          && isCodexTaskTool('codex_run')
          && recordableDeferredHandle('codex_run', input, ok({ codexTaskId: 'c-1' }))?.provider === 'codex'
          && recordableDeferredHandle('codex_run', input, ok({ codexTaskId: 'c-1' }))?.handleId === 'c-1'
          ? 1
          : 0,
      codexIgnoresProcessId:
        recordableDeferredHandle('codex_run', input, ok({ processId: 'proc-6' })) === undefined ? 1 : 0,

      // ---- swarm handles ---------------------------------------------------------------------
      // A start names a swarm this call owns; a read answers a snapshot of a swarm it did not.
      recordsSwarmStartHandle:
        sameSet(AGENT_SWARM_TOOLS, ['agent_swarm_run', 'delegate', 'parallel_delegate'])
          && isAgentSwarmTool('agent_swarm_run')
          && recordableDeferredHandle('agent_swarm_run', { ...input, operation: 'start' }, ok({ swarmId: 's-1' }))
            ?.provider === 'swarm'
          && recordableDeferredHandle('agent_swarm_run', { ...input, operation: 'start' }, ok({ swarmId: 's-1' }))
            ?.handleId === 's-1'
          ? 1
          : 0,
      recordsDelegateHandles:
        recordableDeferredHandle('delegate', input, ok({ delegateId: 'd-1' }))?.handleId === 'd-1'
          && recordableDeferredHandle('parallel_delegate', input, ok({ delegateId: 'd-2' }))?.handleId === 'd-2'
          ? 1
          : 0,
      recordsNestedSwarmHandle:
        recordableDeferredHandle('delegate', input, ok({ swarm: { swarmId: 's-2' } }))?.handleId === 's-2' ? 1 : 0,
      // The response order is the contract: a response carrying both ids belongs to the swarm the
      // call started, not to a delegate id that may name something else. `delegateId` in turn wins
      // over the nested `swarm.swarmId`, so a response carrying both records the delegate.
      swarmPrefersSwarmId:
        recordableDeferredHandle('delegate', input, ok({ delegateId: 'd-3', swarmId: 's-3' }))?.handleId === 's-3'
          && recordableDeferredHandle('delegate', input, ok({ delegateId: 'd-3', swarm: { swarmId: 's-3n' } }))
            ?.handleId === 'd-3'
          && recordableDeferredHandle(
            'delegate',
            input,
            ok({ swarmId: 's-4', delegateId: 'd-4', swarm: { swarmId: 's-4n' } }),
          )?.handleId === 's-4'
          ? 1
          : 0,
      swarmReadsRecordNothing:
        ['status', 'result', 'cancel', 'list'].every(
          (operation) =>
            recordableDeferredHandle('agent_swarm_run', { ...input, operation }, ok({ swarmId: 's-4' })) === undefined,
        )
          ? 1
          : 0,
      swarmUnknownOperationRecordsNothing:
        recordableDeferredHandle('agent_swarm_run', { ...input, operation: 'frobnicate' }, ok({ swarmId: 's-5' }))
          === undefined
          // A missing operation is unknown too, not a `start`: treating it as one would record a
          // snapshot as a handle.
          && recordableDeferredHandle('agent_swarm_run', input, ok({ swarmId: 's-5' })) === undefined
          ? 1
          : 0,

      // ---- the shared refusals ---------------------------------------------------------------
      failedCallRecordsNothing:
        recordableDeferredHandle('process_start', input, failed({ processId: 'proc-7' })) === undefined
          && recordableDeferredHandle('task_create', input, failed({ task_id: 'task-7' })) === undefined
          && recordableDeferredHandle('codex_run', input, failed({ codexTaskId: 'c-7' })) === undefined
          // The guard is shared, so a failure is refused on every branch, not only the direct one:
          // narrowing it per provider would record a dead handle nothing can close.
          && recordableDeferredHandle('agent_swarm_run', { ...input, operation: 'start' }, failed({ swarmId: 's-7' }))
            === undefined
          && recordableDeferredHandle('merge_verification_run', input, failed({ status: 'queued', attemptId: 'a-7' }))
            === undefined
          && recordableDeferredHandle('benchmark_run', input, failed({ process: { processId: 'proc-7' } }))
            === undefined
          ? 1
          : 0,
      // The array fixture carries a property, so the array guard is what refuses it: a bare `[]`
      // would answer `undefined` even without that guard.
      nonObjectStructuredContentRecordsNothing:
        recordableDeferredHandle('process_start', input, ok(null)) === undefined
          && recordableDeferredHandle('process_start', input, ok(Object.assign([], { processId: 'proc-array' })))
            === undefined
          && recordableDeferredHandle('process_start', input, ok('processId')) === undefined
          && recordableDeferredHandle('process_start', input, { isError: false }) === undefined
          ? 1
          : 0,
      requiresWorkspace:
        recordableDeferredHandle('process_start', {}, ok({ processId: 'proc-8' })) === undefined
          && recordableDeferredHandle('process_start', { workspaceId: '' }, ok({ processId: 'proc-8' })) === undefined
          && recordableDeferredHandle('process_start', { workspaceId: 42 }, ok({ processId: 'proc-8' })) === undefined
          ? 1
          : 0,
      boundsWorkspaceId:
        recordableDeferredHandle('process_start', { workspaceId: workspaceOf(128) }, ok({ processId: 'proc-9' }))
          ?.workspaceId === workspaceOf(128)
          && recordableDeferredHandle('process_start', { workspaceId: workspaceOf(129) }, ok({ processId: 'proc-9' }))
            === undefined
          ? 1
          : 0,
      // Every handle branch carries its own 256/257 pair, derived from the same tool sets the
      // source branches on, so a per-branch bound typo cannot hide: it would silently refuse every
      // real id longer than the wrong bound. Each fixture is otherwise a valid id, so only the
      // length rule can refuse it.
      boundsHandleId: (() => {
        const shapes = [
          ...[...DIRECT_PROCESS_TOOLS].map((tool) => [tool, {}, (id) => ({ processId: id })]),
          ...[...WRAPPED_PROCESS_TOOLS].map((tool) => [tool, {}, (id) => ({ process: { processId: id } })]),
          ...[...DURABLE_TASK_TOOLS].map((tool) => [tool, {}, (id) => ({ task_id: id })]),
          ...[...MERGE_VERIFICATION_TOOLS].map((tool) => [tool, {}, (id) => ({ status: 'queued', attemptId: id })]),
          ...[...CODEX_TASK_TOOLS].map((tool) => [tool, {}, (id) => ({ codexTaskId: id })]),
          ...[...AGENT_SWARM_TOOLS].flatMap((tool) => [
            [tool, { operation: 'start' }, (id) => ({ swarmId: id })],
            [tool, { operation: 'start' }, (id) => ({ delegateId: id })],
            [tool, { operation: 'start' }, (id) => ({ swarm: { swarmId: id } })],
          ]),
        ];
        return shapes.every(
          ([tool, patch, shape]) =>
            recordableDeferredHandle(tool, { ...input, ...patch }, ok(shape(longHandle)))?.handleId === longHandle
            && recordableDeferredHandle(tool, { ...input, ...patch }, ok(shape(`${longHandle}h`))) === undefined
            // An id is a string: a length-bearing non-string would otherwise pass the bounds.
            && recordableDeferredHandle(tool, { ...input, ...patch }, ok(shape(['not-a-string']))) === undefined
            // An empty id is refused on every branch too: a branch-local bound that only kept the
            // 256 ceiling would record a handle with no id at all.
            && recordableDeferredHandle(tool, { ...input, ...patch }, ok(shape(''))) === undefined,
        )
          ? 1
          : 0;
      })(),
      refusesEmptyHandleId:
        recordableDeferredHandle('process_start', input, ok({ processId: '' })) === undefined
          && recordableDeferredHandle('task_create', input, ok({ task_id: '' })) === undefined
          ? 1
          : 0,
      pinsProviderPerFamily:
        recordableDeferredHandle('process_start', input, ok({ processId: 'proc-10' }))?.provider === 'process'
          && recordableDeferredHandle('task_create', input, ok({ task_id: 'task-10' }))?.provider === 'task'
          && recordableDeferredHandle('codex_run', input, ok({ codexTaskId: 'c-10' }))?.provider === 'codex'
          && recordableDeferredHandle('delegate', input, ok({ delegateId: 'd-10' }))?.provider === 'swarm'
          && recordableDeferredHandle('merge_verification_run', input, ok({ status: 'queued', attemptId: 'a-10' }))
            ?.provider === 'verification'
          ? 1
          : 0,

      // ---- settlements: swarm reads ----------------------------------------------------------
      // A read starts nothing, so its work ended inside the call — including when the read failed.
      // Driven from the whole read set: dropping `result` or `cancel` from it leaves that call
      // recorded and never settled, which pins the goal with nothing able to ask.
      settlesSwarmRead:
        ['status', 'result', 'cancel', 'list'].every(
          (operation) =>
            recordableDeferredSettlement('agent_swarm_run', { ...input, operation }, ok({}))?.closureCode
            === SWARM_READ_SETTLED_CLOSURE_CODE,
        )
          && recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'list' }, failed({}))
            ?.closureCode === SWARM_READ_SETTLED_CLOSURE_CODE
          // The production refusal envelope carries `isError: true` and no
          // `structuredContent`; a read settles from the input alone, so it must close here too.
          && recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'list' }, { isError: true })
            ?.closureCode === SWARM_READ_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'status' }, ok({}))
            ?.workspaceId === 'workspace-1'
          ? 1
          : 0,
      doesNotSettleSwarmStart:
        recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'start' }, ok({ swarmId: 's-6' }))
          === undefined
          // A start that errored is not a read: the swarm may have been created before the error,
          // so the pin stays. Only reads settle on an error.
          && recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'start' }, failed({ swarmId: 's-6' }))
            === undefined
          && recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'start' }, { isError: true })
            === undefined
          ? 1
          : 0,
      // An operation nobody classified settles nothing: the fail-open direction is to settle a call
      // that may have started work.
      doesNotSettleUnknownSwarmOperation:
        recordableDeferredSettlement('agent_swarm_run', { ...input, operation: 'frobnicate' }, ok({}))
          === undefined
          && recordableDeferredSettlement('agent_swarm_run', input, ok({})) === undefined
          ? 1
          : 0,

      // ---- settlements: worktree previews ----------------------------------------------------
      // The tool defaults to a preview, which creates nothing and would otherwise pin a goal over a
      // worktree that was never made.
      settlesWorktreePreviewByDefault:
        recordableDeferredSettlement('git_worktree_spawn', input, ok({}))?.closureCode
          === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement('git_worktree_spawn', { ...input, dryRun: true }, ok({}))?.closureCode
            === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          // A preview is decided from the input, so the production refusal envelope closes it too.
          && recordableDeferredSettlement('git_worktree_spawn', input, { isError: true })?.closureCode
            === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          ? 1
          : 0,
      // A real spawn keeps its pin: a failure after `git worktree add` is indistinguishable from a
      // refusal, so an error is not evidence that nothing exists.
      doesNotSettleRealSpawn:
        recordableDeferredSettlement('git_worktree_spawn', { ...input, dryRun: false }, ok({})) === undefined
          && recordableDeferredSettlement('git_worktree_spawn', { ...input, dryRun: false }, failed({}))
            === undefined
          ? 1
          : 0,
      // The alias is refused by the tool's strict schema before its handler, so such a call created
      // nothing whatever the alias says; the runtime's own `dryRun !== false` reading differs here,
      // which is why the two are pinned to each other. The mixed fixture is what separates the two
      // readings: `dryRun: false` alone keeps its pin, and only the alias makes that call a preview.
      settlesWorktreeDryRunAlias:
        recordableDeferredSettlement('git_worktree_spawn', { ...input, dry_run: true }, ok({}))?.closureCode
          === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement('git_worktree_spawn', { ...input, dry_run: false }, ok({}))?.closureCode
            === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement('git_worktree_spawn', { ...input, dryRun: false, dry_run: true }, ok({}))
            ?.closureCode === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          // Presence alone decides, not truthiness: `{ dryRun: false, dry_run: false }` carries
          // the alias, so the schema refused it and nothing was created. Reading the alias as a
          // real-spawn flag instead would pin that refused call forever.
          && recordableDeferredSettlement('git_worktree_spawn', { ...input, dryRun: false, dry_run: false }, ok({}))
            ?.closureCode === WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE
          ? 1
          : 0,

      // ---- settlements: verified runs --------------------------------------------------------
      // Only a verdict settles: a queued attempt waits for the status port, and a failed run may
      // have been cancelled mid-flight.
      settlesVerifiedRun:
        recordableDeferredSettlement('merge_verification_run', input, ok({ status: 'completed' }))?.closureCode
          === VERIFICATION_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement('merge_verification_run', input, ok({ status: 'queued' })) === undefined
          && recordableDeferredSettlement('merge_verification_run', input, failed({ status: 'completed' }))
            === undefined
          // A successful response omits `isError` entirely, so "not an error" cannot mean
          // `isError === false`: that rewrite would leave every real completed verification
          // unsettled, with no handle recorded for it either.
          && recordableDeferredSettlement('merge_verification_run', input, {
            structuredContent: { status: 'completed' },
          })?.closureCode === VERIFICATION_SETTLED_CLOSURE_CODE
          // The verdict is matched, not the absence of `queued`: a failed, running or
          // status-less response can still own live work and must keep its pin.
          && recordableDeferredSettlement('merge_verification_run', input, ok({ status: 'failed' })) === undefined
          && recordableDeferredSettlement('merge_verification_run', input, ok({ status: 'running' })) === undefined
          && recordableDeferredSettlement('merge_verification_run', input, ok({ status: 'interrupted' })) === undefined
          && recordableDeferredSettlement('merge_verification_run', input, ok({})) === undefined
          ? 1
          : 0,

      // ---- settlements: unavailable task creates ---------------------------------------------
      // `needs_setup` with no task id started nothing and no probe could ever answer it. The
      // settlement's own id bound decides presence, so an id past 256 reads as absent and settles
      // even here: a widened bound would instead leave a row nothing can answer or close.
      settlesNeedsSetupTaskCreate:
        recordableDeferredSettlement(
          'task_create',
          input,
          ok({ status: 'needs_setup', available: false }),
        )?.closureCode === TASK_CREATE_SETTLED_CLOSURE_CODE
          && recordableDeferredSettlement(
            'task_create',
            input,
            ok({ status: 'needs_setup', available: false, task_id: 'h'.repeat(300) }),
          )?.closureCode === TASK_CREATE_SETTLED_CLOSURE_CODE
          // A real success response omits `isError`; requiring `isError === false` here would
          // leave every real unavailable create pinned with no probe able to answer it.
          && recordableDeferredSettlement('task_create', input, {
            structuredContent: { status: 'needs_setup', available: false },
          })?.closureCode === TASK_CREATE_SETTLED_CLOSURE_CODE
          ? 1
          : 0,
      // The shape is matched, not the absence: a launched task can answer without an id (the result
      // mapper replaces an oversized response with `{ truncated: true }`), and an error can follow a
      // fork. Both keep their pin.
      doesNotSettleLaunchedOrFailedTaskCreate:
        recordableDeferredSettlement(
          'task_create',
          input,
          ok({ status: 'needs_setup', available: false, task_id: 'task-11' }),
        ) === undefined
          // The settlement's own id bound decides whether a task id is present: a 200-character id
          // is inside the 256 bound but outside a narrowed one, and reading it as absent would
          // settle a launched task.
          && recordableDeferredSettlement(
            'task_create',
            input,
            ok({ status: 'needs_setup', available: false, task_id: 'h'.repeat(200) }),
          ) === undefined
          && recordableDeferredSettlement('task_create', input, ok({ truncated: true })) === undefined
          && recordableDeferredSettlement('task_create', input, failed({ status: 'needs_setup', available: false }))
            === undefined
          && recordableDeferredSettlement('task_create', input, ok({ status: 'needs_setup', available: true }))
            === undefined
          // The status is part of the shape, not decoration: `available: false` while a create is
          // in flight names no capability outage, so it must not settle its own row.
          && recordableDeferredSettlement('task_create', input, ok({ status: 'in_flight', available: false }))
            === undefined
          // The shape requires the field to be `false`, not merely falsy or absent: a rewrite as
          // `!available` would settle this answer, which never says the task was unavailable.
          && recordableDeferredSettlement('task_create', input, ok({ status: 'needs_setup' })) === undefined
          ? 1
          : 0,

      // ---- the settlement table --------------------------------------------------------------
      // The table is the only place a settlement is decided, and the exempt-kind set is its key
      // set, so a rule and the exemption it implies cannot be written apart.
      pinsSettlementToolNames:
        sameSet(SETTLEMENT_TOOL_NAMES, [
          'agent_swarm_run',
          'git_worktree_spawn',
          'merge_verification_run',
          'task_create',
        ])
          ? 1
          : 0,
      settlementRequiresWorkspace:
        recordableDeferredSettlement('git_worktree_spawn', {}, ok({})) === undefined
          && recordableDeferredSettlement('git_worktree_spawn', { workspaceId: '' }, ok({})) === undefined
          && recordableDeferredSettlement('git_worktree_spawn', { workspaceId: 42 }, ok({})) === undefined
          && recordableDeferredSettlement('git_worktree_spawn', { workspaceId: workspaceOf(128) }, ok({}))
            ?.workspaceId === workspaceOf(128)
          && recordableDeferredSettlement('git_worktree_spawn', { workspaceId: workspaceOf(129) }, ok({}))
            === undefined
          ? 1
          : 0,
      settlementIgnoresUnlistedTools:
        recordableDeferredSettlement('process_start', input, ok({ processId: 'proc-11' })) === undefined
          && recordableDeferredSettlement('codex_run', input, ok({ codexTaskId: 'c-11' })) === undefined
          ? 1
          : 0,
      // The journal stores these strings, so a rename is a data change rather than a refactor.
      pinsClosureCodes:
        SWARM_READ_SETTLED_CLOSURE_CODE === 'swarm_read_settled'
          && WORKTREE_PREVIEW_SETTLED_CLOSURE_CODE === 'worktree_preview_settled'
          && VERIFICATION_SETTLED_CLOSURE_CODE === 'verification_settled'
          && TASK_CREATE_SETTLED_CLOSURE_CODE === 'task_create_settled'
          ? 1
          : 0,
    },
    direction: Object.fromEntries(
      [
        'recordsDirectProcessHandle',
        'pinsDirectProcessToolSet',
        'recordsWrappedProcessHandle',
        'recordsHandleWithoutIsErrorFlag',
        'wrappedToolIgnoresTopLevelProcessId',
        'directToolIgnoresNestedProcessId',
        'refusesUnroutedProcessTools',
        'recordsDurableTaskHandle',
        'durableTaskIgnoresProcessId',
        'recordsOnlyQueuedVerificationAttempt',
        'verificationUsesAttemptId',
        'recordsCodexTaskHandle',
        'codexIgnoresProcessId',
        'recordsSwarmStartHandle',
        'recordsDelegateHandles',
        'recordsNestedSwarmHandle',
        'swarmPrefersSwarmId',
        'swarmReadsRecordNothing',
        'swarmUnknownOperationRecordsNothing',
        'failedCallRecordsNothing',
        'nonObjectStructuredContentRecordsNothing',
        'requiresWorkspace',
        'boundsWorkspaceId',
        'boundsHandleId',
        'refusesEmptyHandleId',
        'pinsProviderPerFamily',
        'settlesSwarmRead',
        'doesNotSettleSwarmStart',
        'doesNotSettleUnknownSwarmOperation',
        'settlesWorktreePreviewByDefault',
        'doesNotSettleRealSpawn',
        'settlesWorktreeDryRunAlias',
        'settlesVerifiedRun',
        'settlesNeedsSetupTaskCreate',
        'doesNotSettleLaunchedOrFailedTaskCreate',
        'pinsSettlementToolNames',
        'settlementRequiresWorkspace',
        'settlementIgnoresUnlistedTools',
        'pinsClosureCodes',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
