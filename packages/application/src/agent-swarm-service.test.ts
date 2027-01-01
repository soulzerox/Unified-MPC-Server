import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appError, err, ok, type InvocationAuthorization, type WorkspaceAdmissionProjection } from '@unified-mpc/domain';
import type { ManagedProcess } from '@unified-mpc/process';
import { SqliteAgentSwarmRepository, SqliteDatabase, SqliteManagedResourceBindingRepository } from '@unified-mpc/storage';
import { AgentSwarmService, type AgentSwarmAdmissionTraceEvent, type AgentSwarmCodexPort, type AgentSwarmServiceOptions } from './agent-swarm-service.js';
import type { AgentSwarmStartRequest } from './agent-swarm-types.js';
import type { FileActor } from './file-service.js';
import { ResourceAdmissionController } from '@unified-mpc/workspace';

const temporaryRoots: string[] = [];
const actor: FileActor = { clientId: 'client-a', clientName: 'ChatGPT', sessionId: 'session-a' };
const otherActor: FileActor = { clientId: 'client-a', clientName: 'ChatGPT', sessionId: 'session-b' };
const authorization: InvocationAuthorization = {
  mode: 'standard',
  applicationApproved: true,
  bypassApplicationAuthorization: false,
  source: 'governed_approval',
};

function managed(codexTaskId: string, state: ManagedProcess['state'] = 'running'): ManagedProcess {
  return {
    processId: `process-${codexTaskId}`,
    executable: 'codex',
    args: ['exec'],
    cwd: 'E:\\unified-mpc',
    state,
    startedAt: '2026-08-31T00:00:00.000Z',
    ...(state === 'exited' ? { finishedAt: '2026-08-31T00:00:01.000Z', exitCode: 0 } : {}),
  };
}

async function fixture(
  codex: AgentSwarmCodexPort,
  options: AgentSwarmServiceOptions = {},
  now: () => Date = () => new Date('2026-08-31T00:00:00.000Z'),
): Promise<{ database: SqliteDatabase; repository: SqliteAgentSwarmRepository; service: AgentSwarmService }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-agent-swarm-service-'));
  temporaryRoots.push(root);
  const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
  const repository = new SqliteAgentSwarmRepository(database);
  const service = new AgentSwarmService(repository, codex, now, () => '11111111-1111-4111-8111-111111111111', options);
  return { database, repository, service };
}

function startRequest(tasks = [{ id: 'inspect', prompt: 'Inspect the repository.' }], maxConcurrency?: number): AgentSwarmStartRequest {
  return {
    workspaceId: 'workspace-a',
    idempotencyKey: '22222222-2222-4222-8222-222222222222',
    accessMode: 'read_only' as const,
    tasks,
    ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
  };
}

function runningCodex(): { codex: AgentSwarmCodexPort; run: AgentSwarmCodexPort['run']; stop: AgentSwarmCodexPort['stop'] } {
  let sequence = 0;
  const run = vi.fn<AgentSwarmCodexPort['run']>(async (_actor, _workspaceId, _instruction, _signal, _userConfirmed, _authorization, sandboxMode) => {
    sequence += 1;
    expect(sandboxMode).toBe('read-only');
    return ok({ codexTaskId: `codex-${sequence}`, processId: `process-${sequence}` });
  });
  const stop = vi.fn<AgentSwarmCodexPort['stop']>(async () => ok(undefined));
  const codex: AgentSwarmCodexPort = {
    run,
    taskStatus: async (_actor, _workspaceId, codexTaskId) => ok(managed(codexTaskId)),
    taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
    stop,
  };
  return { codex, run, stop };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('AgentSwarmService', () => {
  it('requires host approval, rejects write mode, and validates dependency cycles', async () => {
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex);
    try {
      const denied = await service.start(actor, startRequest(), undefined, undefined);
      expect(denied).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });

      const writeMode = await service.start(actor, { ...startRequest(), accessMode: 'workspace_write' as never }, undefined, authorization);
      expect(writeMode).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });

      const cycle = await service.start(actor, startRequest([
        { id: 'a', prompt: 'A', dependsOn: ['b'] },
        { id: 'b', prompt: 'B', dependsOn: ['a'] },
      ]), undefined, authorization);
      expect(cycle).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(fake.run).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it('launches each queued task at most once and scopes status to the owner session', async () => {
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex);
    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(fake.run).toHaveBeenCalledTimes(1);
      expect(await service.status(otherActor, 'workspace-a', started.value.swarmId)).toMatchObject({ ok: false, error: { code: 'PROCESS_NOT_FOUND' } });
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
    } finally {
      database.close();
    }
  });

  it('injects bounded workspace admission truth into delegated child instructions without persisting it', async () => {
    const originalPrompt = 'Inspect the repository.';
    let launchedInstruction = '';
    const codex: AgentSwarmCodexPort = {
      run: async (_actor, _workspaceId, instruction, _signal, _userConfirmed, _authorization, sandboxMode) => {
        launchedInstruction = instruction;
        expect(sandboxMode).toBe('read-only');
        return ok({ codexTaskId: 'codex-admission', processId: 'process-admission' });
      },
      taskStatus: async () => ok(managed('codex-admission')),
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop: async () => ok(undefined),
    };
    const projection: WorkspaceAdmissionProjection & { readonly secret: string; readonly repositoryIdentity: string } = {
      runtime: {
        source: 'current',
        deploymentId: 'deploy-1',
        generation: 'runtime-1',
        buildVersion: '4.61.0+0123456789ab',
        buildCommit: 'a'.repeat(40),
        buildDirty: false,
        protocolGeneration: 1,
        startedAt: '2026-09-26T00:00:00.000Z',
      },
      workspace: {
        id: 'workspace-a',
        kind: 'git',
        branch: 'goal/one',
        expectedHead: 'b'.repeat(40),
        observedHead: 'b'.repeat(40),
        dirtyState: 'clean',
      },
      base: {
        ref: 'origin/main',
        recordedSha: 'c'.repeat(40),
        currentResolvedSha: 'c'.repeat(40),
        freshness: 'current',
      },
      ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
      admission: { status: 'ADMITTED', generation: 2, remediation: 'none' },
      secret: 'do-not-project',
      repositoryIdentity: 'opaque-repository',
    };
    const { database, repository, service } = await fixture(codex, {
      workspaceAdmissionProjection: {
        readWorkspaceAdmissionProjection: async () => projection,
      },
    });
    try {
      const started = await service.start(
        actor,
        startRequest([{ id: 'inspect', prompt: originalPrompt }]),
        undefined,
        authorization,
      );
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);

      expect(launchedInstruction).toContain('Unified workspace admission context');
      expect(launchedInstruction).toContain('"status":"ADMITTED"');
      expect(launchedInstruction).toContain('"generation":"runtime-1"');
      expect(launchedInstruction).toContain('"buildCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"');
      expect(launchedInstruction).toContain(originalPrompt);
      expect(launchedInstruction).not.toContain('do-not-project');
      expect(launchedInstruction).not.toContain('opaque-repository');
      expect(launchedInstruction).not.toContain('dirtyFingerprint');
      expect(launchedInstruction).not.toContain('leaseToken');

      const stored = repository.getOwned(started.value.swarmId, actor.clientId, actor.sessionId!, 'workspace-a');
      expect(stored?.tasks[0]?.promptLength).toBe(Buffer.byteLength(originalPrompt, 'utf8'));
    } finally {
      database.close();
    }
  });

  it('fails closed before delegated child launch when workspace admission requires recovery', async () => {
    const fake = runningCodex();
    const projection: WorkspaceAdmissionProjection = {
      workspace: { id: 'workspace-a', kind: 'git', branch: 'goal/one', dirtyState: 'clean' },
      base: { freshness: 'current' },
      ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
      admission: { status: 'RECOVERY_REQUIRED', blocker: 'base_history_rewritten_or_unrelated', remediation: 'recover_workspace' },
    };
    const { database, service } = await fixture(fake.codex, {
      workspaceAdmissionProjection: {
        readWorkspaceAdmissionProjection: async () => projection,
      },
    });
    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started).toMatchObject({ ok: false, error: { code: 'WORKSPACE_ADMISSION_STALE' } });
      expect(fake.run).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });


  it('lets durable Goal ownership observe and cancel a live swarm without transient session authority', async () => {
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex);
    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      expect(service.statusForGoalLiveness('workspace-a', started.value.swarmId)).toMatchObject({
        ok: true,
        value: { state: 'running' },
      });

      const cancelled = await service.cancelForGoal(actor.clientId, 'workspace-a', started.value.swarmId);
      expect(cancelled).toMatchObject({
        ok: true,
        value: { matched: true, state: 'cancelled' },
      });
      expect(fake.stop).toHaveBeenCalledTimes(1);
      expect(service.statusForGoalLiveness('workspace-a', started.value.swarmId)).toMatchObject({
        ok: true,
        value: { state: 'cancelled' },
      });
      await expect(service.cancelForGoal('different-client', 'workspace-a', started.value.swarmId)).resolves.toMatchObject({
        ok: true,
        value: { matched: false, state: 'not_found' },
      });
    } finally {
      database.close();
    }
  });

  it('redacts terminal Codex output before persistence and result reads', async () => {
    const codex: AgentSwarmCodexPort = {
      run: async () => ok({ codexTaskId: 'codex-secret', processId: 'process-secret' }),
      taskStatus: async () => ok(managed('codex-secret', 'exited')),
      taskLogs: async () => ok({
        entries: [
          { sequence: 0, stream: 'stdout', text: 'token=plain-secret sk-test-secret\n' },
          { sequence: 1, stream: 'stderr', text: 'Authorization: Bearer bearer-secret\n' },
        ],
        truncated: false,
        nextSequence: 2,
      }),
      stop: async () => ok(undefined),
    };
    const { database, service } = await fixture(codex);
    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      await vi.waitFor(async () => {
        const status = await service.status(actor, 'workspace-a', started.value.swarmId);
        expect(status).toMatchObject({ ok: true, value: { state: 'completed' } });
      });

      const result = await service.result(actor, 'workspace-a', started.value.swarmId, 'inspect');
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.value.text).toContain('[REDACTED]');
      expect(result.value.text).not.toContain('plain-secret');
      expect(result.value.text).not.toContain('sk-test-secret');
      expect(result.value.text).not.toContain('bearer-secret');

      const cancelledAfterCompletion = await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
      expect(cancelledAfterCompletion).toMatchObject({ ok: true, value: { state: 'completed' } });
    } finally {
      database.close();
    }
  });

  it('holds shared delegated-worker capacity for the real child lifetime and retries queued siblings after release', async () => {
    let firstTerminal = false;
    let sequence = 0;
    const stop = vi.fn<AgentSwarmCodexPort['stop']>(async () => ok(undefined));
    const run = vi.fn<AgentSwarmCodexPort['run']>(async () => {
      sequence += 1;
      return ok({ codexTaskId: `codex-${sequence}`, processId: `process-${sequence}` });
    });
    const codex: AgentSwarmCodexPort = {
      run,
      taskStatus: async (_actor, _workspaceId, codexTaskId) => {
        if (codexTaskId === 'codex-1' && firstTerminal) return ok(managed(codexTaskId, 'exited'));
        return ok(managed(codexTaskId));
      },
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop,
    };
    const resourceAdmissionController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 4,
      resourceClassCost: { delegated_agent: 16 },
    });
    const { database, service } = await fixture(codex, { resourceAdmissionController });
    try {
      const started = await service.start(actor, startRequest([
        { id: 'first', prompt: 'first task' },
        { id: 'second', prompt: 'second task' },
      ], 2), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(run).toHaveBeenCalledTimes(1);
      expect(started.value.tasks.map((task) => task.state)).toEqual(['running', 'queued']);
      expect(resourceAdmissionController.snapshot()).toMatchObject({
        activeCost: 8,
        activeOperations: 1,
        activeCostByClass: { delegated_agent: 8 },
      });

      firstTerminal = true;
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(resourceAdmissionController.snapshot()).toMatchObject({
        activeCost: 8,
        activeOperations: 1,
        activeCostByClass: { delegated_agent: 8 },
      });

      const cancelled = await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
      expect(cancelled).toMatchObject({ ok: true, value: { state: 'cancelled' } });
      expect(resourceAdmissionController.snapshot()).toMatchObject({
        activeCost: 0,
        activeOperations: 0,
        activeCostByClass: { delegated_agent: 0 },
      });
    } finally {
      database.close();
    }
  });

  it('reports delegated-agent admission decisions with the invoking trace context', async () => {
    const resourceAdmissionController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 4,
      resourceClassCost: { delegated_agent: 16 },
    });
    const events: AgentSwarmAdmissionTraceEvent[] = [];
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex, {
      resourceAdmissionController,
      recordAdmissionTrace: (event) => events.push(event),
    });
    const traceId = 'a'.repeat(32);
    try {
      const started = await service.start(actor, startRequest([
        { id: 'first', prompt: 'first task' },
        { id: 'second', prompt: 'second task' },
      ], 2), undefined, authorization, {
        toolName: 'parallel_delegate',
        traceContext: { traceId },
        callId: 'call-delegate',
        goalId: 'goal-delegate',
        executionGeneration: 4,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
      expect(events.length).toBeGreaterThanOrEqual(2);
      const admitted = events.find((event) => event.decision.admitted);
      const rejected = events.find((event) => !event.decision.admitted);
      expect(admitted).toMatchObject({
        trace: {
          toolName: 'parallel_delegate',
          traceContext: { traceId },
          callId: 'call-delegate',
          goalId: 'goal-delegate',
          executionGeneration: 4,
        },
        workspaceId: 'workspace-a',
        decision: { admitted: true, lease: { resourceClass: 'delegated_agent', cost: 8, traceId } },
      });
      expect(admitted?.durationMs).toBeGreaterThanOrEqual(0);
      expect(admitted?.queuedWaitMs).toBe(0);
      expect(fake.run.mock.calls.some((call) => call[7] === traceId)).toBe(true);
      expect(rejected?.queuedWaitMs).toBe(0);
      expect(rejected).toMatchObject({
        trace: { toolName: 'parallel_delegate', callId: 'call-delegate' },
        workspaceId: 'workspace-a',
        decision: { admitted: false, code: 'RESOURCE_PRESSURE' },
      });
    } finally {
      // Let the abort-aware monitor observe cancellation and exit before closing SQLite.
      await new Promise((resolve) => setTimeout(resolve, 300));
      database.close();
    }
  });

  it('normalizes start trace context before admission and child launch', async () => {
    const traceId = 'a'.repeat(32);
    const otherTraceId = 'c'.repeat(32);
    const validTraceParent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const mismatchedTraceParent = `00-${otherTraceId}-${'b'.repeat(16)}-01`;
    const cases = [
      {
        name: 'valid trace id',
        traceContext: { traceId },
        expectedTraceId: traceId,
        expectedTraceContext: { traceId },
      },
      {
        name: 'valid matching traceparent',
        traceContext: { traceId, traceParent: validTraceParent },
        expectedTraceId: traceId,
        expectedTraceContext: { traceId, traceParent: validTraceParent },
      },
      {
        name: 'valid traceparent without trace id',
        traceContext: { traceParent: validTraceParent },
        expectedTraceId: traceId,
        expectedTraceContext: { traceId, traceParent: validTraceParent },
      },
      {
        name: 'malformed trace id',
        traceContext: { traceId: 'not-a-trace-id' },
        expectedTraceId: undefined,
        expectedTraceContext: undefined,
      },
      {
        name: 'malformed traceparent with valid trace id',
        traceContext: { traceId, traceParent: 'malformed-traceparent' },
        expectedTraceId: traceId,
        expectedTraceContext: { traceId },
      },
      {
        name: 'mismatched traceparent drops the parent',
        traceContext: { traceId, traceParent: mismatchedTraceParent },
        expectedTraceId: traceId,
        expectedTraceContext: { traceId },
      },
      {
        name: 'malformed traceparent without trace id',
        traceContext: { traceParent: 'malformed-traceparent' },
        expectedTraceId: undefined,
        expectedTraceContext: undefined,
      },
      {
        name: 'absent trace context',
        traceContext: undefined,
        expectedTraceId: undefined,
        expectedTraceContext: undefined,
      },
    ] as const;

    for (const testCase of cases) {
      const resourceAdmissionController = new ResourceAdmissionController({
        globalCost: 16,
        workspaceCost: 16,
        sessionCost: 16,
        maxOperations: 4,
        resourceClassCost: { delegated_agent: 8 },
      });
      const events: AgentSwarmAdmissionTraceEvent[] = [];
      const fake = runningCodex();
      const projection: WorkspaceAdmissionProjection = {
        workspace: { id: 'workspace-a', kind: 'git', branch: 'goal/one', dirtyState: 'clean' },
        base: { freshness: 'current' },
        ownership: { goalId: 'goal-1', writeLeaseGeneration: 3 },
        admission: { status: 'ADMITTED', generation: 2, remediation: 'none' },
      };
      const readProjection = vi.fn(async () => projection);
      const { database, service } = await fixture(fake.codex, {
        resourceAdmissionController,
        recordAdmissionTrace: (event) => events.push(event),
        workspaceAdmissionProjection: { readWorkspaceAdmissionProjection: readProjection },
      });
      try {
        const trace = {
          toolName: 'agent_swarm_run',
          callId: 'call-trace',
          ...(testCase.traceContext === undefined ? {} : { traceContext: testCase.traceContext }),
        };
        const started = await service.start(actor, startRequest(), undefined, authorization, trace);
        expect(started, testCase.name).toMatchObject({ ok: true });
        if (!started.ok) continue;
        await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);

        expect(readProjection.mock.calls, testCase.name).toEqual(
          testCase.expectedTraceId === undefined
            ? [['workspace-a']]
            : [['workspace-a', testCase.expectedTraceId]],
        );
        expect(fake.run.mock.calls.at(-1)?.[7], testCase.name).toBe(testCase.expectedTraceId);
        const admitted = events.find((event) => event.decision.admitted);
        expect(admitted, testCase.name).toMatchObject({
          workspaceId: 'workspace-a',
          decision: {
            admitted: true,
            ...(testCase.expectedTraceId === undefined ? {} : { lease: { traceId: testCase.expectedTraceId } }),
          },
          trace: {
            toolName: 'agent_swarm_run',
            callId: 'call-trace',
            ...(testCase.expectedTraceContext === undefined ? {} : { traceContext: testCase.expectedTraceContext }),
          },
        });
        if (testCase.expectedTraceContext === undefined) {
          expect(admitted?.trace, testCase.name).not.toHaveProperty('traceContext');
        }
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 300));
        database.close();
      }
    }
  });

  it('reports queued wait until a delegated task is admitted after wait', async () => {
    const resourceAdmissionController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 4,
      resourceClassCost: { delegated_agent: 16 },
    });
    let nowMs = Date.parse('2026-08-31T00:00:00.000Z');
    let firstTerminal = false;
    let sequence = 0;
    const codex: AgentSwarmCodexPort = {
      run: async () => {
        sequence += 1;
        return ok({ codexTaskId: `codex-${sequence}`, processId: `process-${sequence}` });
      },
      taskStatus: async (_actor, _workspaceId, codexTaskId) => ok(managed(codexTaskId, codexTaskId === 'codex-1' && firstTerminal ? 'exited' : 'running')),
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop: async () => ok(undefined),
    };
    const events: AgentSwarmAdmissionTraceEvent[] = [];
    const { database, service } = await fixture(codex, {
      resourceAdmissionController,
      recordAdmissionTrace: (event) => events.push(event),
    }, () => new Date(nowMs));
    try {
      const started = await service.start(actor, startRequest([
        { id: 'first', prompt: 'first task' },
        { id: 'second', prompt: 'second task' },
      ], 2), undefined, authorization, {
        toolName: 'parallel_delegate',
        traceContext: { traceId: 'd'.repeat(32) },
        callId: 'call-queued-wait',
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(events.filter((event) => event.decision.admitted)).toHaveLength(1);
      expect(events.find((event) => event.decision.admitted)?.queuedWaitMs).toBe(0);

      nowMs += 750;
      firstTerminal = true;
      await vi.waitFor(() => expect(events.filter((event) => event.decision.admitted)).toHaveLength(2));
      expect(events.filter((event) => event.decision.admitted).at(-1)?.queuedWaitMs).toBe(750);
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 300));
      database.close();
    }
  });

  it('coalesces repeated resource-pressure admission rejection observations per queued task', async () => {
    const resourceAdmissionController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 4,
      resourceClassCost: { delegated_agent: 16 },
    });
    const events: AgentSwarmAdmissionTraceEvent[] = [];
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex, {
      resourceAdmissionController,
      recordAdmissionTrace: (event) => events.push(event),
    });
    try {
      const started = await service.start(actor, startRequest([
        { id: 'first', prompt: 'first task' },
        { id: 'second', prompt: 'second task' },
      ], 2), undefined, authorization, {
        toolName: 'parallel_delegate',
        traceContext: { traceId: 'c'.repeat(32) },
        callId: 'call-coalesce',
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      // Let several monitor ticks retry the queued task under sustained pressure.
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(events.filter((event) => !event.decision.admitted && event.decision.code === 'RESOURCE_PRESSURE')).toHaveLength(1);
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 300));
      database.close();
    }
  });

  it('never lets a throwing admission trace recorder block delegated launch', async () => {
    const resourceAdmissionController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 16,
      sessionCost: 16,
      maxOperations: 4,
    });
    const fake = runningCodex();
    const { database, service } = await fixture(fake.codex, {
      resourceAdmissionController,
      recordAdmissionTrace: (): void => { throw new Error('trace backend is down'); },
    });
    try {
      const started = await service.start(actor, startRequest(), undefined, authorization, {
        toolName: 'agent_swarm_run',
        traceContext: { traceId: 'b'.repeat(32) },
        callId: 'call-swarm',
      });
      expect(started).toMatchObject({ ok: true, value: { state: 'running' } });
      if (!started.ok) return;
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
    } finally {
      // Let the abort-aware monitor observe cancellation and exit before closing SQLite.
      await new Promise((resolve) => setTimeout(resolve, 300));
      database.close();
    }
  });

  it('isolates a child launch failure while keeping running and independent siblings alive', async () => {
    let sequence = 0;
    const stop = vi.fn<AgentSwarmCodexPort['stop']>(async () => ok(undefined));
    const codex: AgentSwarmCodexPort = {
      run: vi.fn<AgentSwarmCodexPort['run']>(async (_actor, _workspaceId, instruction) => {
        sequence += 1;
        if (instruction.includes('second')) return err(appError('CODEX_NOT_AVAILABLE', 'second launch failed'));
        return ok({ codexTaskId: `codex-${sequence}`, processId: `process-${sequence}` });
      }),
      taskStatus: async (_actor, _workspaceId, codexTaskId) => ok(managed(codexTaskId)),
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop,
    };
    const { database, service } = await fixture(codex);
    try {
      const started = await service.start(actor, startRequest([
        { id: 'first', prompt: 'first task' },
        { id: 'second', prompt: 'second task' },
        { id: 'third', prompt: 'third task' },
      ], 2), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(stop).not.toHaveBeenCalled();
      expect(codex.run).toHaveBeenCalledTimes(3);
      const states = new Map(started.value.tasks.map((task) => [task.id, task.state]));
      expect(states.get('first')).toBe('running');
      expect(states.get('second')).toBe('failed');
      expect(states.get('third')).toBe('running');
      expect(started.value.state).toBe('running');
      await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization);
    } finally {
      database.close();
    }
  });
  it('persists delegated child resource ownership and durably releases it after verified stop', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-agent-swarm-binding-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
    const repository = new SqliteAgentSwarmRepository(database);
    const bindings = new SqliteManagedResourceBindingRepository(database);
    const controller = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 16,
      sessionCost: 16,
      maxOperations: 4,
    });
    const codex: AgentSwarmCodexPort = {
      run: async () => ok({ codexTaskId: 'codex-durable', processId: 'process-durable' }),
      taskStatus: async () => ok(managed('codex-durable')),
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop: async () => ok(undefined),
      recoveryIdentityForGoal: async () => ok({
        processId: 'process-durable',
        platform: 'linux',
        pid: 5050,
        processStartedAt: '2026-08-31T00:00:00.000Z',
      }),
    };
    const service = new AgentSwarmService(
      repository,
      codex,
      () => new Date('2026-08-31T00:00:00.000Z'),
      () => '11111111-1111-4111-8111-111111111111',
      { resourceAdmissionController: controller, managedResourceBindings: bindings },
    );

    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started).toMatchObject({ ok: true, value: { state: 'running' } });
      expect(bindings.listUnreleased()).toEqual([
        expect.objectContaining({
          operationId: 'agent-swarm:11111111-1111-4111-8111-111111111111:inspect',
          workspaceId: 'workspace-a',
          sessionId: 'session-a',
          resourceClass: 'delegated_agent',
          logicalHandle: 'codex-durable',
          pid: 5050,
          state: 'active',
        }),
      ]);

      if (!started.ok) return;
      expect(await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization))
        .toMatchObject({ ok: true, value: { state: 'cancelled' } });
      expect(bindings.listUnreleased()).toEqual([]);
      expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
    } finally {
      database.close();
    }
  });

  it('retains durable delegated debt when child termination cannot be verified', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-agent-swarm-unverified-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
    const repository = new SqliteAgentSwarmRepository(database);
    const bindings = new SqliteManagedResourceBindingRepository(database);
    const controller = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 16,
      sessionCost: 16,
      maxOperations: 4,
    });
    const codex: AgentSwarmCodexPort = {
      run: async () => ok({ codexTaskId: 'codex-unverified', processId: 'process-unverified' }),
      taskStatus: async () => ok(managed('codex-unverified')),
      taskLogs: async () => ok({ entries: [], truncated: false, nextSequence: 0 }),
      stop: async () => err(appError('PROCESS_TIMEOUT', 'stop could not be verified', true)),
      recoveryIdentityForGoal: async () => ok({
        processId: 'process-unverified',
        platform: 'linux',
        pid: 6060,
        processStartedAt: '2026-08-31T00:00:00.000Z',
      }),
    };
    const service = new AgentSwarmService(
      repository,
      codex,
      () => new Date('2026-08-31T00:00:00.000Z'),
      () => '11111111-1111-4111-8111-111111111111',
      { resourceAdmissionController: controller, managedResourceBindings: bindings },
    );

    try {
      const started = await service.start(actor, startRequest(), undefined, authorization);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(await service.cancel(actor, 'workspace-a', started.value.swarmId, authorization))
        .toMatchObject({ ok: true, value: { state: 'termination_unverified' } });
      expect(bindings.listUnreleased()).toEqual([
        expect.objectContaining({
          resourceClass: 'delegated_agent',
          state: 'termination_unverified',
        }),
      ]);
      expect(controller.snapshot()).toMatchObject({ activeCost: 8, activeOperations: 1 });
    } finally {
      database.close();
    }
  });

});
