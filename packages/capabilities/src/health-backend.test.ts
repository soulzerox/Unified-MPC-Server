import { describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import { HealthCapabilityBackend } from './health-backend.js';
import { CAPABILITY_TRACE_ID_METADATA_KEY } from './task-ownership.js';

describe('HealthCapabilityBackend', () => {
  it('reports all seven local capabilities without executing input actions', async () => {
    const backend = new HealthCapabilityBackend({
      platform: 'win32',
      domCdp: { execute: async (): Promise<Result<unknown>> => ok({ ready: true, port: 9222 }) },
      accessibility: { execute: async (): Promise<Result<unknown>> => ok({ available: true }) },
    });

    const result = await backend.execute({ operation: 'check_all' });

    expect(result).toMatchObject({ ok: true, value: { capabilities: {
      shell: { available: true },
      dom_cdp: { available: true, ready: true },
      accessibility: { available: true },
      input_event: { available: true },
      vision: { available: true },
      window: { available: true },
      health: { available: true },
    } } });
  });

  it('checks one named capability when requested', async () => {
    const backend = new HealthCapabilityBackend({ platform: 'linux' });

    await expect(backend.execute({ operation: 'check_tool', tool: 'input_event' })).resolves.toMatchObject({ ok: true, value: { tool: 'input_event', available: false } });
  });

  it('forwards a bounded trace id into delegated status checks and drops malformed metadata', async () => {
    const calls: unknown[] = [];
    const recordingBackend = async (input: unknown): Promise<Result<unknown>> => {
      calls.push(input);
      return ok({ available: true, ready: true });
    };
    const backend = new HealthCapabilityBackend({
      platform: 'win32',
      domCdp: { execute: recordingBackend },
      accessibility: { execute: recordingBackend },
      wslExec: { execute: recordingBackend },
      wslFs: { execute: recordingBackend },
      scheduler: { execute: recordingBackend },
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    await expect(backend.execute({
      operation: 'check_all',
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId },
    })).resolves.toMatchObject({ ok: true });
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const call of calls) {
      expect(call).toMatchObject({ metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId } });
    }

    calls.length = 0;
    await expect(backend.execute({
      operation: 'check_all',
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'malformed' },
    })).resolves.toMatchObject({ ok: true });
    for (const call of calls) {
      expect(call).not.toHaveProperty('metadata');
    }
  });

  it('delegates WSL readiness independently from accessibility', async () => {
    const backend = new HealthCapabilityBackend({
      platform: 'win32',
      wslExec: { execute: async (): Promise<Result<unknown>> => ok({ available: true, ready: true, distro: 'Ubuntu' }) },
      wslFs: { execute: async (): Promise<Result<unknown>> => ok({ available: true, ready: true }) },
    });

    await expect(backend.execute({ operation: 'check_all' })).resolves.toMatchObject({ ok: true, value: { capabilities: {
      wsl_exec: { available: true, ready: true, distro: 'Ubuntu' },
      wsl_fs: { available: true, ready: true },
    } } });

    const single = await backend.execute({ operation: 'check_tool', tool: 'wsl_exec' });
    expect(single).toMatchObject({ ok: true, value: {
      permission: 'EXECUTE',
      supportsCancel: true,
      supportsDryRun: true,
      auditTarget: 'workspace',
    } });
  });
});
