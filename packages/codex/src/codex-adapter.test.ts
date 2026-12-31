import { describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import type { ManagedProcess, ManagedProcessRecoveryIdentity, ManagedProcessStart, ProcessLogResult } from '@unified-mpc/process';
import { CodexAdapter, type CodexDiscoveryPort, type CodexProcessManagerPort } from './codex-adapter.js';
import type { CodexDiscoveryResult } from './codex-capabilities.js';

describe('CodexAdapter', () => {
  it('builds direct sandboxed executable arguments and delegates the task to ProcessManager', async () => {
    const calls: ManagedProcessStart[] = [];
    const manager: CodexProcessManagerPort = {
      async start(spec): Promise<Result<ManagedProcess>> { calls.push(spec); return ok(processHandle()); },
      status(): Result<ManagedProcess> { return ok(processHandle()); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const discovery: CodexDiscoveryPort = { async discover(): Promise<Result<CodexDiscoveryResult>> { return ok(discovered()); } };

    const result = await new CodexAdapter(discovery, manager).start('C:\\workspace', 'review "quoted" input');

    expect(result).toMatchObject({ ok: true, value: { processId: 'process-1' } });
    expect(calls).toEqual([{
      executable: 'C:\\tools\\codex.exe',
      args: ['exec', '--sandbox', 'workspace-write', 'review "quoted" input'],
      cwd: 'C:\\workspace',
    }]);
  });

  it('forwards a bounded trace id into the managed process spec (#136)', async () => {
    const calls: ManagedProcessStart[] = [];
    const manager: CodexProcessManagerPort = {
      async start(spec): Promise<Result<ManagedProcess>> { calls.push(spec); return ok(processHandle()); },
      status(): Result<ManagedProcess> { return ok(processHandle()); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const discovery: CodexDiscoveryPort = { async discover(): Promise<Result<CodexDiscoveryResult>> { return ok(discovered()); } };
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    await new CodexAdapter(discovery, manager).start('C:\\workspace', 'review', undefined, undefined, 'workspace-write', traceId);
    await new CodexAdapter(discovery, manager).start('C:\\workspace', 'review', undefined, undefined, 'workspace-write', 'not-a-trace-id');

    expect(calls[0]).toMatchObject({ traceId });
    expect(calls[1]).not.toHaveProperty('traceId');
  });

  it('forwards traceparent into Codex discovery for status and start', async () => {
    const seen: Array<string | undefined> = [];
    const manager: CodexProcessManagerPort = {
      async start(): Promise<Result<ManagedProcess>> { return ok(processHandle()); },
      status(): Result<ManagedProcess> { return ok(processHandle()); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const discovery: CodexDiscoveryPort = {
      async discover(traceparent): Promise<Result<CodexDiscoveryResult>> {
        seen.push(traceparent);
        return ok(discovered());
      },
    };
    const adapter = new CodexAdapter(discovery, manager);
    const traceparent = `00-${'f'.repeat(32)}-${'b'.repeat(16)}-01`;

    await adapter.status(traceparent);
    await adapter.start('C:\\workspace', 'review', undefined, undefined, 'workspace-write', undefined, traceparent);

    expect(seen).toEqual([traceparent, traceparent]);
  });

  it('proxies the internal restart recovery identity without changing the Codex process handle', async () => {
    const identity: ManagedProcessRecoveryIdentity = {
      processId: 'process-1',
      platform: 'linux',
      pid: 4242,
      processStartedAt: '2026-09-21T00:00:00.000Z',
    };
    const manager: CodexProcessManagerPort = {
      async start(): Promise<Result<ManagedProcess>> { return ok(processHandle()); },
      status(): Result<ManagedProcess> { return ok(processHandle()); },
      async recoveryIdentity(): Promise<Result<ManagedProcessRecoveryIdentity>> { return ok(identity); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const discovery: CodexDiscoveryPort = { async discover(): Promise<Result<CodexDiscoveryResult>> { return ok(discovered()); } };
    const adapter = new CodexAdapter(discovery, manager);

    const started = await adapter.start('C:\\workspace', 'review');
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.value).not.toHaveProperty('pid');
    await expect(adapter.recoveryIdentity(started.value.processId)).resolves.toEqual(ok(identity));
  });

  it('does not start a process after cancellation wins during Codex discovery', async () => {
    let releaseDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
    let starts = 0;
    const manager: CodexProcessManagerPort = {
      async start(): Promise<Result<ManagedProcess>> { starts += 1; return ok(processHandle()); },
      status(): Result<ManagedProcess> { return ok(processHandle()); },
      logs(): Result<ProcessLogResult> { return ok({ entries: [], truncated: false, nextSequence: 0 }); },
      async stop(): Promise<Result<void>> { return ok(undefined); },
    };
    const discovery: CodexDiscoveryPort = {
      async discover(): Promise<Result<CodexDiscoveryResult>> {
        await discoveryGate;
        return ok(discovered());
      },
    };
    const controller = new AbortController();

    const starting = new CodexAdapter(discovery, manager).start('C:\\workspace', 'review', controller.signal);
    controller.abort();
    releaseDiscovery();

    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(starts).toBe(0);
  });
});

function discovered(): CodexDiscoveryResult {
  return {
    status: {
      installed: true,
      executablePath: 'C:\\tools\\codex.exe',
      version: '0.42.1',
      capabilities: ['exec', 'sandbox', 'workspace-write'],
    },
    capabilities: { instructionMode: 'exec-argument', names: ['exec', 'sandbox', 'workspace-write'] },
  };
}

function processHandle(): ManagedProcess {
  return {
    processId: 'process-1',
    executable: 'C:\\tools\\codex.exe',
    args: ['exec', '--sandbox', 'workspace-write', 'review'],
    cwd: 'C:\\workspace',
    state: 'running',
    startedAt: new Date(0).toISOString(),
  };
}
