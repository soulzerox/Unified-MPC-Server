import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LinuxDiagnosticsCapabilityBackend } from './linux-diagnostics-backend.js';

describe('LinuxDiagnosticsCapabilityBackend', () => {
  it('queries the user journal with bounded argv and maps JSON records', async () => {
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const backend = new LinuxDiagnosticsCapabilityBackend({
      runImpl: async (executable: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
        calls.push({ executable, args });
        return { stdout: '{"__REALTIME_TIMESTAMP":"123","MESSAGE":"ok","SYSLOG_IDENTIFIER":"unified-mpc","_PID":42,"PRIORITY":4}\n', stderr: '' };
      },
    });

    await expect(backend.execute({ action: 'logs', service: 'unified-mpc', max_events: 3, since: '2026-08-30T00:00:00Z' })).resolves.toMatchObject({
      ok: true,
      value: { available: true, ready: true, backend: 'linux-journal', count: 1, events: [{ provider: 'unified-mpc', id: 42, message: 'ok' }] },
    });
    expect(calls).toEqual([{
      executable: 'journalctl',
      args: ['--no-pager', '--output=json', '-n', '3', '--user', '-t', 'unified-mpc', '--since', '2026-08-30T00:00:00.000Z'],
    }]);
  });

  it('keeps systemd service names allowlisted and read-only', async () => {
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const backend = new LinuxDiagnosticsCapabilityBackend({
      runImpl: async (executable: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> => { calls.push({ executable, args }); return { stdout: 'active', stderr: '' }; },
    });
    await expect(backend.execute({ action: 'service', service: 'unified-mpc-tunnel.service' })).resolves.toMatchObject({ ok: true, value: { backend: 'systemd-user', service: 'unified-mpc-tunnel.service' } });
    expect(calls).toEqual([{ executable: 'systemctl', args: ['--user', 'status', 'unified-mpc-tunnel.service', '--no-pager', '--plain'] }]);
    await expect(backend.execute({ action: 'service', service: '$(touch /tmp/pwned)' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(calls).toHaveLength(1);
  });

  it('reports a dependency-gated profile when systemd/journalctl is absent', async () => {
    const backend = new LinuxDiagnosticsCapabilityBackend({ executableExists: (): boolean => false });
    await expect(backend.execute({ action: 'status' })).resolves.toMatchObject({ ok: true, value: { available: false, ready: false, reason: 'dependency_missing' } });
  });

  it.skipIf(process.platform === 'win32')('strips ambient traceparent variants from the default diagnostics runner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-diagnostics-traceparent-'));
    const executable = path.join(root, 'journalctl');
    const capture = path.join(root, 'traceparent.log');
    const previousPath = process.env.PATH;
    const previousTraceparent = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    try {
      await writeFile(executable, `#!/bin/sh\nenv | grep -i '^traceparent=' > ${JSON.stringify(capture)} || true\nprintf '[]\\n'\n`, 'utf8');
      await chmod(executable, 0o755);
      process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
      process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
      process.env.traceparent = 'lowercase-ambient';

      const backend = new LinuxDiagnosticsCapabilityBackend();

      await expect(backend.execute({ action: 'logs' })).resolves.toMatchObject({
        ok: true,
        value: { available: true, count: 0 },
      });
      await expect(readFile(capture, 'utf8')).resolves.toBe('');
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('forwards a bounded invocation trace id to the default diagnostics runner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-diagnostics-trace-forward-'));
    const executable = path.join(root, 'journalctl');
    const capture = path.join(root, 'traceparent.log');
    const previousPath = process.env.PATH;
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      await writeFile(executable, `#!/bin/sh\nenv | grep -i '^traceparent=' > ${JSON.stringify(capture)} || true\nprintf '[]\\n'\n`, 'utf8');
      await chmod(executable, 0o755);
      process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
      process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

      const backend = new LinuxDiagnosticsCapabilityBackend();
      const traceId = '4'.repeat(32);
      await expect(backend.execute({
        action: 'logs',
        metadata: { 'unified-mpc.traceId.v1': traceId },
      })).resolves.toMatchObject({ ok: true, value: { available: true, count: 0 } });
      expect(await readFile(capture, 'utf8')).toMatch(new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01\\n?$`));
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      await rm(root, { recursive: true, force: true });
    }
  });
});
