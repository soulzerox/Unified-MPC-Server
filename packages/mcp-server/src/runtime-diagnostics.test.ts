import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTraceProjection, type TraceProjection } from '@unified-mpc/domain';
import { describe, expect, it } from 'vitest';
import type { IncrementalVerifierCacheStats } from './incremental-verifier.js';
import { IncrementalVerifier } from './incremental-verifier.js';
import { createMcpRuntimeDiagnosticsProvider } from './runtime-diagnostics.js';
import { UpgradeRuntimeStateStore } from './upgrade-runtime-state-store.js';

class FixedIncrementalVerifier extends IncrementalVerifier {
  public override stats(): IncrementalVerifierCacheStats {
    return { entries: 7, hits: 3, misses: 2, hitRate: 0.6, bytesSaved: 1024 };
  }
}

describe('MCP runtime diagnostics provider', () => {
  it('reads the process-owned incremental verifier instead of a fresh cache', async () => {
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: {},
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
      incrementalVerifier: new FixedIncrementalVerifier(),
    });

    const diagnostics = await provider();
    expect(diagnostics.runtimeRetention).toMatchObject({
      tasks: null,
      checkpoints: null,
      hooks: null,
      plugins: null,
      sessionEntries: null,
      worktrees: null,
      activityInflight: null,
      activityCompletedEntries: null,
      activityCompletedEntryLimit: null,
      incrementalVerificationEntries: 7,
      contextLedgerEntries: null,
      toolAvailabilitySubscriptions: null,
      traceEntries: null,
      traceDroppedEntries: null,
      traceExpiredEntries: null,
    });
    expect(diagnostics.recentTraces).toBeNull();
  });

  it('reports trace projection retention when the runtime owns one', async () => {
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: {
        runtimeDiagnostics: () => ({
          toolAvailabilitySubscriptions: 3,
          traceEntries: 12,
          traceDroppedEntries: 2,
          traceExpiredEntries: 4,
        }),
      },
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
    });

    const diagnostics = await provider();
    expect(diagnostics.runtimeRetention).toMatchObject({
      toolAvailabilitySubscriptions: 3,
      traceEntries: 12,
      traceDroppedEntries: 2,
      traceExpiredEntries: 4,
    });
  });

  it('exposes bounded sanitized recent trace projection entries', async () => {
    const projection = createTraceProjection({
      buffer: { capacity: 30 },
      exporter: async () => ({ status: 'delivered', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    for (let index = 1; index <= 25; index += 1) {
      projection.record({
        context: {
          traceId,
          spanId: index.toString(16).padStart(16, '0'),
          workspaceId: 'workspace-1',
        },
        timestampMs: 1_000 + index,
        attributes: {
          'tool.name': 'read_file',
          'tool.count': index,
          secret: 'must-not-leak',
          content: 'raw-content',
        },
      });
    }
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: { traceProjection: projection },
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
    });

    const diagnostics = await provider();
    expect(diagnostics.recentTraces).toHaveLength(20);
    expect(diagnostics.recentTraces?.[0]).toMatchObject({
      context: { traceId, workspaceId: 'workspace-1' },
      timestampMs: 1_006,
      attributes: { 'tool.name': 'read_file', 'tool.count': 6 },
    });
    expect(diagnostics.recentTraces?.[19]?.timestampMs).toBe(1_025);
    expect(diagnostics.recentTraces?.[0]?.attributes).not.toHaveProperty('secret');
    expect(diagnostics.recentTraces?.[0]?.attributes).not.toHaveProperty('content');
  });

  it('omits unsafe execution generations from recent trace projection entries', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const projection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'delivered', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const raw = {
      ...projection,
      snapshot: (): never => [
        { context: { traceId, executionGeneration: Number.MAX_SAFE_INTEGER + 1 }, timestampMs: 1 },
        { context: { traceId, executionGeneration: Number.MAX_SAFE_INTEGER }, timestampMs: 2 },
      ] as never,
    };
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: { traceProjection: raw },
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
    });

    const diagnostics = await provider();
    expect(diagnostics.recentTraces).toHaveLength(2);
    expect(diagnostics.recentTraces?.[0]?.context).not.toHaveProperty('executionGeneration');
    expect(diagnostics.recentTraces?.[1]?.context.executionGeneration).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('drops control-character context refs and attributes from raw projection snapshots', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const projection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'delivered', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const raw = {
      ...projection,
      snapshot: (): never => [
        {
          context: {
            traceId,
            workspaceId: 'ws\n1',
            goalId: 'goal-ok',
          },
          timestampMs: 1,
          attributes: {
            'bad\nkey': 'dropped',
            'tool.name': 'read_file',
            'bad.value': 'line\u0000break',
            'tool.count': 2,
          },
        },
      ] as never,
    };
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: { traceProjection: raw },
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
    });

    const diagnostics = await provider();
    expect(diagnostics.recentTraces).toHaveLength(1);
    expect(diagnostics.recentTraces?.[0]?.context).toEqual({ traceId, goalId: 'goal-ok' });
    expect(diagnostics.recentTraces?.[0]?.attributes).toEqual({ 'tool.name': 'read_file', 'tool.count': 2 });
  });

  it('reports recent traces unavailable when the trace projection snapshot fails', async () => {
    const projection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'delivered', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const broken: TraceProjection = {
      ...projection,
      snapshot(): never {
        throw new Error('projection unavailable');
      },
    };
    const provider = createMcpRuntimeDiagnosticsProvider({
      services: { traceProjection: broken },
      actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
    });

    await expect(provider()).resolves.toMatchObject({ recentTraces: null });
  });

  it('hydrates process-shared plugin and worktree retention without exposing another session as zero', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'runtime-diagnostics-'));
    const runtimeStatePath = path.join(directory, 'upgrade-runtime.json');
    try {
      const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
      await store.updateShared(() => ({
        plugins: [{ name: 'fixture-plugin', enabled: true, source: 'fixture', version: '1.0.0' }],
        worktrees: [{
          workspaceId: 'workspace-1',
          worktreePath: '/tmp/worktree-1',
          ref: 'HEAD',
          owner: 'fixture-owner',
          createdAt: '2026-09-22T00:00:00.000Z',
        }],
      }));

      const provider = createMcpRuntimeDiagnosticsProvider({
        services: { runtimeStatePath },
        actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
      });

      const diagnostics = await provider();
      expect(diagnostics.runtimeRetention).toMatchObject({
        tasks: null,
        checkpoints: null,
        hooks: null,
        plugins: 1,
        sessionEntries: null,
        worktrees: 1,
        contextLedgerEntries: null,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports shared retention unavailable when the persisted shared state cannot be read', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'runtime-diagnostics-unreadable-'));
    const runtimeStatePath = path.join(directory, 'upgrade-runtime.json');
    try {
      const store = new UpgradeRuntimeStateStore(runtimeStatePath, 'seed');
      await store.updateShared(() => ({ plugins: [], worktrees: [] }));
      await writeFile(store.sharedStatePath(), '{ invalid-json');

      const provider = createMcpRuntimeDiagnosticsProvider({
        services: { runtimeStatePath },
        actor: { clientId: 'diagnostics-provider-test', clientName: 'diagnostics-provider-test' },
      });

      const diagnostics = await provider();
      expect(diagnostics.runtimeRetention.plugins).toBeNull();
      expect(diagnostics.runtimeRetention.worktrees).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
