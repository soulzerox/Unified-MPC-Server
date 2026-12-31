import { describe, expect, it } from 'vitest';
import { LinuxNativeCapabilityBackend } from './linux-native-backend.js';
import type { NativeHostProcessBridge } from './native-host-protocol.js';
import { CAPABILITY_TRACE_ID_METADATA_KEY } from './task-ownership.js';

describe('LinuxNativeCapabilityBackend', () => {
  it('keeps missing DBus/session providers dependency-gated', async () => {
    const backend = new LinuxNativeCapabilityBackend('accessibility');
    await expect(backend.execute({ action: 'status' })).resolves.toMatchObject({ ok: true, value: { available: false, ready: false, reason: 'native_host_missing' } });
  });

  it('does not substitute a Windows provider and forwards only bounded actions', async () => {
    const calls: string[] = [];
    const bridge = { execute: async (operation: string): Promise<{ ok: true; value: { available: boolean; ready: boolean } }> => { calls.push(operation); return { ok: true, value: { available: true, ready: true } }; } } as unknown as NativeHostProcessBridge;
    const backend = new LinuxNativeCapabilityBackend('vision', { bridge });
    await expect(backend.execute({ action: 'capture_display' })).resolves.toMatchObject({ ok: true, value: { backend: 'linux-native-host' } });
    expect(calls).toEqual(['vision']);
  });

  it('forwards only a bounded trace id to the native bridge', async (): Promise<void> => {
    const calls: Array<string | undefined> = [];
    const bridge = {
      execute: async (
        _operation: string,
        _input: unknown,
        _signal?: AbortSignal,
        _authorization?: unknown,
        traceId?: string,
      ): Promise<{ ok: true; value: { available: boolean; ready: boolean } }> => {
        calls.push(traceId);
        return { ok: true, value: { available: true, ready: true } };
      },
    } as unknown as NativeHostProcessBridge;
    const backend = new LinuxNativeCapabilityBackend('window', { bridge });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await expect(backend.execute({ operation: 'list', metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId } })).resolves.toMatchObject({ ok: true });
    await expect(backend.execute({ operation: 'list', metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'not-a-trace-id' } })).resolves.toMatchObject({ ok: true });
    await expect(backend.execute({ operation: 'list' })).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([traceId, undefined, undefined]);
  });

  it('rejects unknown actions before dispatching to the native helper', async (): Promise<void> => {
    const calls: string[] = [];
    const bridge = { execute: async (operation: string): Promise<{ ok: true; value: { available: boolean; ready: boolean } }> => { calls.push(operation); return { ok: true, value: { available: true, ready: true } }; } } as unknown as NativeHostProcessBridge;
    const backend = new LinuxNativeCapabilityBackend('accessibility', { bridge });
    await expect(backend.execute({ action: 'run_arbitrary_code' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(calls).toEqual([]);
  });
});
