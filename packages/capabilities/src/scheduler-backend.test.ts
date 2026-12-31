import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SchedulerCapabilityBackend } from './scheduler-backend.js';
import { CAPABILITY_TRACE_ID_METADATA_KEY } from './task-ownership.js';

describe('SchedulerCapabilityBackend', () => {
  it('lists tasks parsed from schtasks LIST output', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({
      stdout: 'TaskName: \\MyTask\nStatus: Ready\n\nTaskName: \\Other Task\nStatus: Running\n',
      stderr: '',
    }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    const result = await backend.execute({ action: 'list' });

    expect(result).toMatchObject({
      ok: true,
      value: { tasks: [{ name: '\\MyTask', status: 'Ready' }, { name: '\\Other Task', status: 'Running' }] },
    });
  });

  it('creates a task with a quoted command line', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'SUCCESS', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    const result = await backend.execute({
      action: 'create',
      task_name: 'UnifiedMpcTest',
      command: 'C:\\Program Files\\app\\tool.exe',
      arguments: ['--flag', 'value with space'],
      schedule: 'DAILY',
      start_time: '09:30',
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: true, value: { created: true, task_name: 'UnifiedMpcTest' } });
    expect(runImpl).toHaveBeenCalledWith('schtasks.exe', [
      '/Create', '/TN', 'UnifiedMpcTest',
      '/TR', '"C:\\Program Files\\app\\tool.exe" --flag "value with space"',
      '/SC', 'DAILY', '/ST', '09:30',
    ]);
  });

  it('requires confirmation before deleting a scheduled task', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'SUCCESS', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    await expect(backend.execute({ action: 'delete', task_name: 'UnifiedMpcTest' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(runImpl).not.toHaveBeenCalled();

    await expect(backend.execute({ action: 'delete', task_name: 'UnifiedMpcTest', userConfirmed: true }))
      .resolves.toMatchObject({ ok: true, value: { deleted: true, task_name: 'UnifiedMpcTest' } });
    expect(runImpl).toHaveBeenCalledWith('schtasks.exe', ['/Delete', '/TN', 'UnifiedMpcTest', '/F']);
  });

  it('accepts trusted Full Bypass authorization without caller confirmation', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'SUCCESS', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });
    const authorization = { mode: 'full_bypass', applicationApproved: true, bypassApplicationAuthorization: true, source: 'full_bypass' } as const;

    await expect(backend.execute({ action: 'delete', task_name: 'UnifiedMpcTest' }, undefined, authorization))
      .resolves.toMatchObject({ ok: true, value: { deleted: true } });
    expect(runImpl).toHaveBeenCalledTimes(1);
  });

  it('previews a deletion without confirmation or schtasks side effects', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'SHOULD NOT RUN', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    await expect(backend.execute({ action: 'delete', task_name: 'UnifiedMpcTest', dry_run: true }))
      .resolves.toMatchObject({ ok: true, value: { dry_run: true, action: 'delete', task_name: 'UnifiedMpcTest' } });
    expect(runImpl).not.toHaveBeenCalled();
  });

  it.each(['create', 'run'] as const)('requires confirmation before %s', async (action) => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'SUCCESS', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });
    const input = action === 'create'
      ? { action, task_name: 'UnifiedMpcTest', command: 'tool.exe' }
      : { action, task_name: 'UnifiedMpcTest' };

    await expect(backend.execute(input))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(runImpl).not.toHaveBeenCalled();
  });

  it('rejects invalid task names', async () => {
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl: async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: '', stderr: '' }) });

    const result = await backend.execute({ action: 'delete', task_name: 'bad/name' });

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('rejects non-win32 platforms', async () => {
    const backend = new SchedulerCapabilityBackend({ platform: 'linux', runImpl: async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: '', stderr: '' }) });

    const result = await backend.execute({ action: 'list' });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('returns recoverable errors with stderr detail', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => {
      throw new Error('schtasks failed: access denied');
    });
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    const result = await backend.execute({ action: 'run', task_name: 'MissingTask', userConfirmed: true });

    expect(result).toMatchObject({ ok: false, error: { recoverable: true } });
  });

  it('warns that a failed mutation may already have completed and never retries schtasks automatically', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => {
      throw new Error('transport interrupted after dispatch');
    });
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });

    const result = await backend.execute({ action: 'delete', task_name: 'UnifiedMpcTest', userConfirmed: true });

    expect(result).toMatchObject({
      ok: false,
      error: {
        recoverable: true,
        message: expect.stringMatching(/outcome may be unknown.*do not retry automatically/i),
      },
    });
    expect(runImpl).toHaveBeenCalledTimes(1);
  });

  it('does not invoke schtasks when the caller is already cancelled', async () => {
    const runImpl = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: '', stderr: '' }));
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });
    const controller = new AbortController();
    controller.abort();

    await expect(backend.execute({ action: 'run', task_name: 'UnifiedMpcTest' }, controller.signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(runImpl).not.toHaveBeenCalled();
  });

  it('forwards bounded trace metadata through every schtasks action', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceIds: Array<string | undefined> = [];
    const runImpl = vi.fn(async (_executable: string, _args: readonly string[], _signal?: AbortSignal, trace?: string): Promise<{ stdout: string; stderr: string }> => {
      traceIds.push(trace);
      return { stdout: '', stderr: '' };
    });
    const backend = new SchedulerCapabilityBackend({ platform: 'win32', runImpl });
    const metadata = { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId };

    await expect(backend.execute({ action: 'list', metadata })).resolves.toMatchObject({ ok: true });
    await expect(backend.execute({ action: 'create', task_name: 'TraceTask', command: 'tool.exe', userConfirmed: true, metadata })).resolves.toMatchObject({ ok: true });
    await expect(backend.execute({ action: 'run', task_name: 'TraceTask', userConfirmed: true, metadata })).resolves.toMatchObject({ ok: true });
    await expect(backend.execute({ action: 'delete', task_name: 'TraceTask', userConfirmed: true, metadata })).resolves.toMatchObject({ ok: true });
    expect(traceIds).toEqual([traceId, traceId, traceId, traceId]);
  });

  it.skipIf(process.platform === 'win32')('strips ambient traceparent variants and forwards bounded trace metadata in the default schtasks runner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-schtasks-traceparent-'));
    const executable = path.join(root, 'fake-schtasks');
    const capture = path.join(root, 'traceparent.log');
    const previousTraceparent = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    try {
      await writeFile(executable, `#!/bin/sh\nenv | grep -i '^traceparent=' > ${JSON.stringify(capture)} || true\nprintf ''\n`, 'utf8');
      await chmod(executable, 0o755);
      process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
      process.env.traceparent = 'lowercase-ambient';

      const backend = new SchedulerCapabilityBackend({ platform: 'win32', executable });

      await expect(backend.execute({ action: 'list' })).resolves.toMatchObject({
        ok: true,
        value: { tasks: [] },
      });
      await expect(readFile(capture, 'utf8')).resolves.toBe('');
      await expect(backend.execute({
        action: 'list',
        metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId },
      })).resolves.toMatchObject({
        ok: true,
        value: { tasks: [] },
      });
      await expect(readFile(capture, 'utf8')).resolves.toMatch(
        new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01$`, 'mu'),
      );
    } finally {
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      await rm(root, { recursive: true, force: true });
    }
  });
});
