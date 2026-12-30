import { existsSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appError, createTraceProjection, err, ok, type AppError, type ResultBudget, type TraceProjection } from '@unified-mpc/domain';
import {
  ThaiRagProviderCoordinator,
  type ThaiRagProviderDriver,
  type ThaiRagProviderDriverHealth,
} from './provider-coordinator.js';

const roots: string[] = [];
const healthy: ThaiRagProviderDriverHealth = {
  workerReachable: true,
  sqliteAvailable: true,
  ftsAvailable: true,
  vectorStoreAvailable: true,
  embedderAvailable: true,
  lexicalRetrievalAvailable: true,
  semanticRetrievalAvailable: true,
  activeJobs: [],
};

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), 'unified-thai-rag-coordinator-'));
  roots.push(value);
  return value;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function projection(): TraceProjection {
  return createTraceProjection({
    buffer: { capacity: 16 },
    exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
  });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

describe('ThaiRagProviderCoordinator', () => {
  it('lets concurrent runtimes share one parent-owned provider instead of spawning duplicate workers', async () => {
    const dataRoot = await root();
    let ownerStarts = 0;
    let followerStarts = 0;
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ start: async () => { ownerStarts += 1; return ok(healthy); } }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ start: async () => { followerStarts += 1; return ok(healthy); } }),
    });

    const first = await owner.start();
    const second = await follower.start();
    expect(first.ok && first.value.role).toBe('owner');
    expect(second.ok && second.value.role).toBe('follower');
    expect(ownerStarts).toBe(1);
    expect(followerStarts).toBe(0);

    const remoteHealth = await follower.health();
    expect(remoteHealth.ok).toBe(true);
    if (remoteHealth.ok) expect(remoteHealth.value.ownerId).toBe('http-runtime');

    await follower.close();
    await owner.close();
  });

  it('refreshes live active-job health for both owner and follower projections', async () => {
    const dataRoot = await root();
    let activeJobs: readonly string[] = [];
    let healthCalls = 0;
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({
        health: async () => {
          healthCalls += 1;
          return ok({ ...healthy, activeJobs });
        },
      }),
    });

    expect((await owner.start()).ok).toBe(true);
    activeJobs = ['idx-live'];

    const ownerHealth = await owner.health();
    expect(ownerHealth).toMatchObject({ ok: true, value: { components: { activeJobs: ['idx-live'] } } });
    expect(healthCalls).toBe(1);

    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    const followerStart = await follower.start();
    expect(followerStart).toMatchObject({ ok: true, value: { role: 'follower', health: { components: { activeJobs: ['idx-live'] } } } });

    const followerHealth = await follower.health();
    expect(followerHealth).toMatchObject({ ok: true, value: { components: { activeJobs: ['idx-live'] } } });
    expect(healthCalls).toBeGreaterThanOrEqual(3);

    await follower.close();
    await owner.close();
  });

  it('serializes owner and follower calls through one writer queue', async () => {
    const dataRoot = await root();
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: string[] = [];
    const sharedDriver = driver({
      call: async (tool, args) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls.push(`${tool}:${String(args['id'])}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return ok({ tool, args });
      },
    });
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: sharedDriver,
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'cline-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must never be used'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const results = await Promise.all([
      owner.call('remember_turn', { id: 1 }),
      follower.call('pre_edit_context', { id: 2 }),
      follower.call('code_search', { id: 3 }),
      owner.call('code_index', { id: 4 }),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(calls).toHaveLength(4);

    await follower.close();
    await owner.close();
  });

  it('propagates result budgets through follower and owner sockets', async () => {
    const dataRoot = await root();
    let observedBudget: ResultBudget | undefined;
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async (_tool, _args, _signal, budget) => { observedBudget = budget; return ok({ bounded: true }); } }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'follower',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must not run'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const budget: ResultBudget = { maxItems: 2, maxTextBytes: 3, maxStructuredBytes: 4, maxBinaryBytes: 5, maxBase64Bytes: 6 };
    await follower.call('code_search', { query: 'needle' }, undefined, budget);

    expect(observedBudget).toEqual(budget);
    await follower.close();
    await owner.close();
  });

  it('propagates bounded trace metadata through follower and owner calls', async () => {
    const dataRoot = await root();
    const traces: Array<{ readonly traceparent: string } | undefined> = [];
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({
        call: async (_tool, _args, _signal, _budget, trace) => {
          traces.push(trace);
          return ok({ traced: true });
        },
      }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'follower',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must not run'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const trace = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` };
    await follower.call('code_search', { query: 'needle' }, undefined, undefined, trace);
    await owner.call('code_search', { query: 'needle' }, undefined, undefined, trace);
    await follower.call('code_search', { query: 'needle' }, undefined, undefined, { traceparent: 'invalid' });
    await follower.call('code_search', { query: 'needle' }, undefined, undefined, {
      traceparent: `${trace.traceparent}-${'x'.repeat(300)}`,
    });
    // A rogue peer sending malformed trace metadata over the wire must not fail the call.
    const wireResponse = await new Promise<unknown>((resolve, reject) => {
      const socket = createConnection(path.join(dataRoot, 'thai-rag', 'provider.sock'));
      socket.setEncoding('utf8');
      socket.once('data', (chunk: string) => {
        socket.destroy();
        try {
          resolve(JSON.parse(chunk));
        } catch (error) {
          reject(error);
        }
      });
      socket.once('error', reject);
      socket.write(`${JSON.stringify({
        id: 'raw-trace',
        method: 'call',
        tool: 'code_search',
        args: { query: 'needle' },
        trace: { traceparent: '00-invalid' },
      })}\n`);
    });
    expect(wireResponse).toEqual({ id: 'raw-trace', ok: true, value: { traced: true } });
    expect(traces).toEqual([trace, trace, undefined, undefined, undefined]);

    await follower.close();
    await owner.close();
  });

  it('propagates bounded trace metadata through owner startup and health requests', async () => {
    const dataRoot = await root();
    let startTrace: { readonly traceparent: string } | undefined;
    const healthTraces: Array<{ readonly traceparent: string } | undefined> = [];
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({
        start: async (_options, _signal, trace) => {
          startTrace = trace;
          return ok(healthy);
        },
        health: async (_signal, trace) => {
          healthTraces.push(trace);
          return ok(healthy);
        },
      }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'follower',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ start: async () => { throw new Error('follower driver must never be used'); } }),
    });
    const trace = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` };
    expect((await owner.start(undefined, trace)).ok).toBe(true);
    expect(startTrace).toEqual(trace);

    healthTraces.length = 0;
    expect((await follower.start(undefined, trace)).ok).toBe(true);
    expect((await follower.health(undefined, trace)).ok).toBe(true);
    expect((await follower.health(undefined, { traceparent: 'invalid' })).ok).toBe(true);
    expect(healthTraces).toEqual([trace, trace, undefined]);

    await follower.close();
    await owner.close();
  });

  it('records owner provider call observations from follower calls through the configured projection', async () => {
    const dataRoot = await root();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parentSpanId = '00f067aa0ba902b7';
    const traceProjection = projection();
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => ok({ retrieved: true }) }),
      traceProjection,
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'follower',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must not run'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const trace = { traceparent: `00-${traceId}-${parentSpanId}-01` };
    await follower.call(
      'code_search',
      { query: 'RAW_QUERY_SHOULD_NOT_LEAK', workspace_id: 'RAW_WORKSPACE_SHOULD_NOT_LEAK' },
      undefined,
      undefined,
      trace,
    );
    const entries = traceProjection.byTraceId(traceId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      context: { traceId, parentSpanId },
      attributes: {
        'provider.observation': 'thai_rag_call',
        'provider.operation': 'code_search',
        'provider.status': 'success',
      },
    });
    expect(JSON.stringify(entries)).not.toContain('RAW_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(entries)).not.toContain('RAW_WORKSPACE_SHOULD_NOT_LEAK');

    await follower.call('code_search', { query: 'needle' }, undefined, undefined, { traceparent: 'invalid' });
    expect(traceProjection.byTraceId(traceId)).toHaveLength(1);

    await follower.close();
    await owner.close();
  });

  it('forwards the owner error code, recoverability and details to a follower', async () => {
    const dataRoot = await root();
    const terminal = appError('CONFLICT', 'Native Thai-RAG code_index failed: some_future_state', false, {
      reason: 'some_future_state',
      unmappedProviderCode: 1,
    });
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => err(terminal) }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must not run'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const result = await follower.call('code_index', { workspace_id: 'ws' });

    // The client-facing stdio peer is a follower: if this path flattens the
    // classification, an owner-side terminal provider failure is still a retry
    // loop on the surface that ships.
    expect(result).toEqual({ ok: false, error: terminal });
    await follower.close();
    await owner.close();
  });

  it('defaults a legacy owner response with no classification to CONFLICT and retryable', async () => {
    const dataRoot = await root();
    const stub = await stubProviderOwner(dataRoot, ({ id }) => ({ id, ok: false, error: 'legacy owner failure' }));
    const coordinator = followerForStub(dataRoot);
    try {
      expect((await coordinator.start()).ok).toBe(true);
      const result = await coordinator.call('code_index', { workspace_id: 'ws' });
      expect(result).toEqual({ ok: false, error: appError('CONFLICT', 'legacy owner failure', true) });
    } finally {
      await coordinator.close();
      await stub.close();
    }
  });

  it.each([
    {
      name: 'an unknown wire code becomes INTERNAL_ERROR and keeps recoverable and details',
      response: (id: string): Record<string, unknown> => ({
        id,
        ok: false,
        error: 'future owner failure',
        code: 'FUTURE_CODE',
        recoverable: false,
        details: { reason: 'future', nested: { expected: ['a'] } },
      }),
      expected: appError('INTERNAL_ERROR', 'future owner failure', false, {
        reason: 'future',
        nested: { expected: ['a'] },
      }),
    },
    {
      name: 'a non-boolean recoverable defaults to retryable',
      response: (id: string): Record<string, unknown> => ({
        id,
        ok: false,
        error: 'bad recoverable',
        code: 'CONFLICT',
        recoverable: 'yes',
      }),
      expected: appError('CONFLICT', 'bad recoverable', true),
    },
    {
      name: 'non-record details are dropped instead of failing the response',
      response: (id: string): Record<string, unknown> => ({
        id,
        ok: false,
        error: 'bad details',
        code: 'CONFLICT',
        recoverable: false,
        details: ['not', 'a', 'record'],
      }),
      expected: appError('CONFLICT', 'bad details', false),
    },
  ] as Array<{ name: string; response: (id: string) => Record<string, unknown>; expected: AppError }>)(
    'parses a wire failure where $name',
    async ({ response, expected }) => {
      const dataRoot = await root();
      const stub = await stubProviderOwner(dataRoot, ({ id }) => response(id));
      const coordinator = followerForStub(dataRoot);
      try {
        expect((await coordinator.start()).ok).toBe(true);
        const result = await coordinator.call('code_index', { workspace_id: 'ws' });
        expect(result).toEqual({ ok: false, error: expected });
      } finally {
        await coordinator.close();
        await stub.close();
      }
    },
  );

  it('forwards a health failure with nested details instead of dropping them', async () => {
    const dataRoot = await root();
    const healthFailure = appError('CONFLICT', 'Thai-RAG provider handshake rejected: degraded', false, {
      reason: 'health-degraded',
      disallowed: ['vector_store', 'embedder'],
      expected: { contract: '1.0', embedding: 'gemma' },
    });
    let failHealth = false;
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({
        health: async () => failHealth ? err(healthFailure) : ok(healthy),
      }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    failHealth = true;
    const result = await follower.health();

    expect(result).toEqual({ ok: false, error: healthFailure });
    await follower.close();
    await owner.close();
  });

  it('returns a classified INTERNAL_ERROR when the owner call throws', async () => {
    const dataRoot = await root();
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('driver exploded'); } }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const result = await follower.call('code_index', { workspace_id: 'ws' });

    expect(result).toEqual({
      ok: false,
      error: appError(
        'INTERNAL_ERROR',
        'Thai-RAG provider owner request failed: driver exploded',
        true,
        { reason: 'owner-request-threw' },
      ),
    });
    await follower.close();
    await owner.close();
  });

  it('keeps the request id when the owner rejects a malformed request', async () => {
    const dataRoot = await root();
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    try {
      const response = await new Promise<unknown>((resolve, reject) => {
        const socket = createConnection(path.join(dataRoot, 'thai-rag', 'provider.sock'));
        socket.setEncoding('utf8');
        socket.once('data', (chunk: string) => {
          socket.destroy();
          try {
            resolve(JSON.parse(chunk));
          } catch (error) {
            reject(error);
          }
        });
        socket.once('error', reject);
        socket.write(`${JSON.stringify({ id: 'req-1', method: 'bogus' })}\n`);
      });
      expect(response).toEqual({
        id: 'req-1',
        ok: false,
        error: 'Unsupported Thai-RAG provider request',
        code: 'INVALID_INPUT',
        recoverable: false,
      });
    } finally {
      await owner.close();
    }
  });

  it('propagates follower cancellation to the owner producer', async () => {
    const dataRoot = await root();
    let producerAborted = false;
    let releaseProducer!: () => void;
    let startProducer!: () => void;
    const producerStarted = new Promise<void>((resolve) => { startProducer = resolve; });
    const producerStopped = new Promise<void>((resolve) => { releaseProducer = resolve; });
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({
        call: async (_tool, _args, signal) => new Promise((resolve) => {
          startProducer();
          signal?.addEventListener('abort', () => {
            producerAborted = true;
            releaseProducer();
            resolve(ok({ cancelled: true }));
          }, { once: true });
        }),
      }),
    });
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'follower',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ call: async () => { throw new Error('follower driver must not run'); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    expect((await follower.start()).ok).toBe(true);

    const controller = new AbortController();
    const pending = follower.call('code_search', { query: 'needle' }, controller.signal);
    await producerStarted;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    await producerStopped;
    expect(producerAborted).toBe(true);

    await follower.close();
    await owner.close();
  });

  it('allows a follower to become owner after the prior owner shuts down cleanly', async () => {
    const dataRoot = await root();
    const first = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'first',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await first.start()).ok && (await first.health()).ok).toBe(true);
    await first.close();

    let starts = 0;
    const replacement = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'replacement',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver({ start: async () => { starts += 1; return ok(healthy); } }),
    });
    const started = await replacement.start();
    expect(started.ok && started.value.role).toBe('owner');
    expect(starts).toBe(1);
    await replacement.close();
  });

  it('preserves a generic provider CONFLICT instead of treating it as owner contention', async () => {
    const dataRoot = await root();
    const startupError = appError('CONFLICT', 'Native Thai-RAG worker contract is incompatible', true, {
      reason: 'incompatible-contract',
    });
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 20,
      driver: driver({ start: async () => err(startupError) }),
    });

    const started = await coordinator.start();

    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error).toBe(startupError);
  });

  it('does not enter follower mode for an unverified lock beside an unowned socket', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    await mkdir(providerRoot, { recursive: true });
    await writeFile(path.join(providerRoot, 'provider.lock'), '{not-json');
    await writeFile(path.join(providerRoot, 'provider.sock'), 'stale socket placeholder');
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'replacement',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 20,
      driver: driver({ start: async () => { throw new Error('must not start with an unverified owner lock'); } }),
    });

    const started = await coordinator.start();

    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('CONFLICT');
      expect(started.error.details?.reason).toBe('owner-lock-unverified');
      expect(started.error.message).not.toContain('owner is locked but not reachable');
    }
  });

  it('fails forward-only startup with forward-host-unreachable and never writes the owner lock (#407 req 3)', async () => {
    const dataRoot = await root();
    let driverStarts = 0;
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerConnectTimeoutMs: 30,
      driver: driver({ start: async () => { driverStarts += 1; return ok(healthy); } }),
    });

    const started = await coordinator.start();

    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('CONFLICT');
      expect(started.error.details?.reason).toBe('forward-host-unreachable');
      expect(started.error.message).toContain('forward host is unreachable');
    }
    expect(existsSync(path.join(dataRoot, 'thai-rag', 'provider.lock'))).toBe(false);
    expect(driverStarts).toBe(0);
  });

  it('forwards as a peer to a live owner without rewriting its lock (#407 req 3)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    let ownerStarts = 0;
    let forwardedStarts = 0;
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'http-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      ownerLockTtlMs: 3_600_000,
      driver: driver({ start: async () => { ownerStarts += 1; return ok(healthy); } }),
    });
    expect((await owner.start()).ok).toBe(true);
    const lockBefore = await readFile(path.join(providerRoot, 'provider.lock'), 'utf8');

    const forwarder = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      driver: driver({ start: async () => { forwardedStarts += 1; return ok(healthy); } }),
    });
    const started = await forwarder.start();
    expect(started.ok && started.value.role).toBe('follower');

    const forwardedHealth = await forwarder.health();
    expect(forwardedHealth.ok).toBe(true);
    if (forwardedHealth.ok) expect(forwardedHealth.value.ownerId).toBe('http-runtime');

    const lockAfter = await readFile(path.join(providerRoot, 'provider.lock'), 'utf8');
    expect(lockAfter).toBe(lockBefore);
    expect(ownerStarts).toBe(1);
    expect(forwardedStarts).toBe(0);

    await forwarder.close();
    await owner.close();
  });

  it('keeps the lock-contention CONFLICT without the forward-only reason for the default election path (#407 req 3)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    await mkdir(providerRoot, { recursive: true });
    const heartbeat = new Date().toISOString();
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'foreign-runtime',
      pid: process.pid,
      startedAt: heartbeat,
      processIdentity: 'foreign-identity',
      heartbeatAt: heartbeat,
      providerVersion: '4.61.0',
    }));
    await writeFile(path.join(providerRoot, 'provider.sock'), 'stale socket placeholder');
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'peer-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 20,
      ownerBootWaitMs: 20,
      isProcessAlive: (): boolean => true,
      processIdentityProbe: async (): Promise<string | null> => 'foreign-identity',
      driver: driver({ start: async () => { throw new Error('default election with a live owner must not start a driver'); } }),
    });

    const started = await coordinator.start();

    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('CONFLICT');
      expect(started.error.message).toContain('owner is locked but not reachable');
      expect(started.error.details?.reason).toBeUndefined();
    }
  });

  it('attaches to a verified owner that holds the lock before it can listen (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    const socketPath = path.join(providerRoot, 'provider.sock');
    await mkdir(providerRoot, { recursive: true });
    const heartbeat = new Date().toISOString();
    // provider-runtime takes the lock, boots the driver, and only then listens.
    // For that whole window a live owner answers connect with ENOENT, which is
    // exactly the `locked but not reachable: connect ENOENT` in #418.
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'booting-owner',
      pid: process.pid,
      startedAt: heartbeat,
      processIdentity: 'booting-identity',
      heartbeatAt: heartbeat,
      providerVersion: '4.61.0',
    }));
    const health = {
      providerId: 'thai-rag',
      providerVersion: '4.61.0',
      state: 'ready',
      embeddingIndexGeneration: 1,
    };
    const stub = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        let id = 'unknown';
        try {
          const parsed: unknown = JSON.parse(chunk.split('\n')[0] ?? '');
          if (isRecord(parsed) && typeof parsed.id === 'string') id = parsed.id;
        } catch { /* the owner echoes whatever id it can read */ }
        socket.end(`${JSON.stringify({ id, ok: true, value: health })}\n`);
      });
    });
    const bootTimer = setTimeout(() => stub.listen(socketPath), 250);

    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'catalog-child',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 20,
      ownerBootWaitMs: 5_000,
      isProcessAlive: (): boolean => true,
      processIdentityProbe: async (): Promise<string | null> => 'booting-identity',
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });

    try {
      const startedAt = Date.now();
      const started = await coordinator.start();
      expect(started.ok && started.value.role).toBe('follower');
      // The owner only starts listening after 250 ms, far beyond the 20 ms
      // connect budget: attaching proves the boot window is tolerated.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
    } finally {
      clearTimeout(bootTimer);
      await new Promise<void>((resolve) => {
        if (!stub.listening) { resolve(); return; }
        stub.close(() => resolve());
      });
    }
  });

  it('never spends the owner-boot budget on designated-peer startup (#407 req 3)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    await mkdir(providerRoot, { recursive: true });
    const heartbeat = new Date().toISOString();
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'booting-owner',
      pid: process.pid,
      startedAt: heartbeat,
      processIdentity: 'booting-identity',
      heartbeatAt: heartbeat,
      providerVersion: '4.61.0',
    }));
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerConnectTimeoutMs: 20,
      ownerBootWaitMs: 5_000,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });

    const startedAt = Date.now();
    const started = await coordinator.start();

    expect(started.ok).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    if (!started.ok) expect(started.error.details?.reason).toBe('forward-host-unreachable');
  });

  it('spends the owner-boot window once instead of on every attach (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    await mkdir(providerRoot, { recursive: true });
    const heartbeat = new Date().toISOString();
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'wedged-owner',
      pid: process.pid,
      startedAt: heartbeat,
      processIdentity: 'wedged-identity',
      heartbeatAt: heartbeat,
      providerVersion: '4.61.0',
    }));
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'catalog-child',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 20,
      ownerBootWaitMs: 200,
      isProcessAlive: (): boolean => true,
      processIdentityProbe: async (): Promise<string | null> => 'wedged-identity',
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });

    const firstStartedAt = Date.now();
    expect((await coordinator.start()).ok).toBe(false);
    expect(Date.now() - firstStartedAt).toBeGreaterThanOrEqual(180);

    // The same coordinator retries on the next tool call (that is what
    // `ensureThaiRagStarted` does): it must not pay the boot window again.
    const secondStartedAt = Date.now();
    expect((await coordinator.start()).ok).toBe(false);
    expect(Date.now() - secondStartedAt).toBeLessThan(150);

    // A different owner generation legitimately boots again, so the window is
    // re-armed instead of being spent for the coordinator's whole lifetime.
    const nextOwner = new Date(Date.parse(heartbeat) + 60_000).toISOString();
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'next-booting-owner',
      pid: process.pid,
      startedAt: nextOwner,
      processIdentity: 'wedged-identity',
      heartbeatAt: nextOwner,
      providerVersion: '4.61.0',
    }));
    const thirdStartedAt = Date.now();
    expect((await coordinator.start()).ok).toBe(false);
    expect(Date.now() - thirdStartedAt).toBeGreaterThanOrEqual(180);
  });

  it('reconnects a follower when the owner socket is recreated (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    const socketPath = path.join(providerRoot, 'provider.sock');
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-before-restart',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerConnectTimeoutMs: 2_000,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });
    expect((await follower.start()).ok).toBe(true);

    await owner.close();
    expect(existsSync(socketPath)).toBe(false);

    // This call begins while the owner socket is gone: the ENOENT phantom from #418.
    const pending = follower.call('memory.search', { query: 'survives an owner restart' });
    await delay(60);
    const replacement = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-after-restart',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await replacement.start()).ok).toBe(true);

    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toMatchObject({ tool: 'memory.search' });

    await follower.close();
    await replacement.close();
  });

  it('gives up a follower call within the bounded connect window when the owner never returns (#418)', async () => {
    const dataRoot = await root();
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-gone-for-good',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerConnectTimeoutMs: 120,
      followerRequestRetryMs: 120,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });
    expect((await follower.start()).ok).toBe(true);

    await owner.close();
    const startedAt = Date.now();
    const result = await follower.call('memory.search', { query: 'no owner left' });
    const elapsed = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('socket error');
      expect(result.error.details?.reason).toBe('follower-reconnect-exhausted');
      expect(result.error.details?.attempts).toBeGreaterThan(1);
    }
    expect(elapsed).toBeGreaterThanOrEqual(80);
    expect(elapsed).toBeLessThan(1_000);

    await follower.close();
  });

  it('never replays a follower request that already reached the owner socket (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    const socketPath = path.join(providerRoot, 'provider.sock');
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-replaced-by-stub',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerConnectTimeoutMs: 500,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });
    expect((await follower.start()).ok).toBe(true);
    await owner.close();

    let connections = 0;
    const destructive = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      destructive.once('error', reject);
      destructive.listen(socketPath, () => resolve());
    });
    try {
      const result = await follower.call('memory.write', { note: 'must not be replayed' });
      expect(result.ok).toBe(false);
      expect(connections).toBe(1);
    } finally {
      await new Promise<void>((resolve) => destructive.close(() => resolve()));
      await follower.close();
    }
  });

  it('settles instead of hanging when the owner closes after receiving the request (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    const socketPath = path.join(providerRoot, 'provider.sock');
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-closed-cleanly',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerRequestRetryMs: 300,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });
    expect((await follower.start()).ok).toBe(true);
    await owner.close();

    let connections = 0;
    const finServer = createServer((socket) => {
      connections += 1;
      socket.once('data', () => socket.end());
    });
    await new Promise<void>((resolve, reject) => {
      finServer.once('error', reject);
      finServer.listen(socketPath, () => resolve());
    });
    try {
      const startedAt = Date.now();
      const result = await follower.call('memory.search', { query: 'owner dies mid-request' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain('closed the connection before responding');
      expect(connections).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      await new Promise<void>((resolve) => finServer.close(() => resolve()));
      await follower.close();
    }
  });

  it('does not leak abort listeners across follower retries (#418)', async () => {
    const dataRoot = await root();
    const owner = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'owner-listener-leak',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      driver: driver(),
    });
    expect((await owner.start()).ok).toBe(true);
    const follower = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'stdio-forwarder',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      forwardOnly: true,
      followerRequestRetryMs: 120,
      driver: driver({ start: async () => { throw new Error('a follower must never start its own driver'); } }),
    });
    expect((await follower.start()).ok).toBe(true);
    await owner.close();

    const controller = new AbortController();
    const result = await follower.call('memory.search', { query: 'retry loop' }, controller.signal);

    expect(result.ok).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await follower.close();
  });

  it('stops waiting for a booting owner once the owner-boot budget is spent (#418)', async () => {
    const dataRoot = await root();
    const providerRoot = path.join(dataRoot, 'thai-rag');
    await mkdir(providerRoot, { recursive: true });
    const heartbeat = new Date().toISOString();
    await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
      ownerId: 'booting-owner',
      pid: process.pid,
      startedAt: heartbeat,
      processIdentity: 'booting-identity',
      heartbeatAt: heartbeat,
      providerVersion: '4.61.0',
    }));
    const coordinator = new ThaiRagProviderCoordinator({
      dataRoot,
      ownerId: 'peer-runtime',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
      followerConnectTimeoutMs: 50,
      ownerBootWaitMs: 150,
      isProcessAlive: (): boolean => true,
      processIdentityProbe: async (): Promise<string | null> => 'booting-identity',
      driver: driver({ start: async () => { throw new Error('a waiting follower must not start a driver'); } }),
    });

    const startedAt = Date.now();
    const started = await coordinator.start();
    const elapsed = Date.now() - startedAt;

    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.message).toContain('owner is locked but not reachable');
      expect(started.error.details?.reason).toBeUndefined();
    }
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(1_000);
  });
});

async function stubProviderOwner(
  dataRoot: string,
  failure: (request: { readonly id: string }) => Record<string, unknown>,
): Promise<{ close: () => Promise<void> }> {
  const providerRoot = path.join(dataRoot, 'thai-rag');
  const socketPath = path.join(providerRoot, 'provider.sock');
  await mkdir(providerRoot, { recursive: true });
  const heartbeat = new Date().toISOString();
  await writeFile(path.join(providerRoot, 'provider.lock'), JSON.stringify({
    ownerId: 'stub-owner',
    pid: process.pid,
    startedAt: heartbeat,
    processIdentity: 'stub-identity',
    heartbeatAt: heartbeat,
    providerVersion: '4.61.0',
  }));
  const health = { providerId: 'thai-rag', providerVersion: '4.61.0', state: 'ready', embeddingIndexGeneration: 1 };
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      let id = 'unknown';
      let method = '';
      try {
        const parsed: unknown = JSON.parse(chunk.split('\n')[0] ?? '');
        if (isRecord(parsed) && typeof parsed.id === 'string') id = parsed.id;
        if (isRecord(parsed) && typeof parsed.method === 'string') method = parsed.method;
      } catch { /* the stub echoes whatever id it can read */ }
      const body = method === 'health' ? { id, ok: true, value: health } : failure({ id });
      socket.end(`${JSON.stringify(body)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function followerForStub(dataRoot: string): ThaiRagProviderCoordinator {
  return new ThaiRagProviderCoordinator({
    dataRoot,
    ownerId: 'stdio-runtime',
    providerVersion: '4.61.0',
    embeddingIndexGeneration: 1,
    followerConnectTimeoutMs: 200,
    isProcessAlive: (): boolean => true,
    processIdentityProbe: async (): Promise<string | null> => 'stub-identity',
    driver: driver({ call: async () => { throw new Error('a follower must never start its own driver'); } }),
  });
}

function driver(overrides: Partial<ThaiRagProviderDriver> = {}): ThaiRagProviderDriver {
  return {
    start: async () => ok(healthy),
    health: async () => ok(healthy),
    call: async (tool, args) => ok({ tool, args }),
    stop: async () => ok(undefined),
    ...overrides,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
