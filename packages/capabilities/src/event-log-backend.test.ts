import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import { EventLogCapabilityBackend } from './event-log-backend.js';

describe('EventLogCapabilityBackend', () => {
  it('reports a missing portable log executable and surfaces helper errors', async () => {
    const backend = new EventLogCapabilityBackend({
      platform: 'linux',
      portableRunner: async (): Promise<Result<string>> => ({ ok: false, error: { code: 'PROCESS_NOT_FOUND', message: 'journalctl not installed', recoverable: true } }),
    });
    await expect(backend.execute({ operation: 'crashes' })).resolves.toMatchObject({ ok: true, value: { available: false, reason: 'portable_log_provider_missing' } });

    const failing = new EventLogCapabilityBackend({
      platform: 'linux',
      portableRunner: async (): Promise<Result<string>> => ({ ok: false as const, error: { code: 'PROCESS_TIMEOUT' as const, message: 'timeout', recoverable: true } }),
    });
    await expect(failing.execute({ operation: 'query', provider: 'my-app' })).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
  });

  it('passes bounded portable filters to the host-native log provider', async () => {
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const backend = new EventLogCapabilityBackend({
      platform: 'linux',
      portableRunner: async (executable, args): Promise<Result<string>> => {
        calls.push({ executable, args });
        return ok('[]');
      },
    });

    await expect(backend.execute({ operation: 'query', log_name: 'Application', provider: 'my-app', max_events: 4 })).resolves.toMatchObject({
      ok: true,
      value: { available: true, ready: true, count: 0, logName: 'Application', provider: 'my-app' },
    });
    expect(calls).toEqual([{ executable: 'journalctl', args: ['--no-pager', '--output=json', '-n', '4', '--user', '-t', 'my-app'] }]);
  });

  it('builds a quoted macOS predicate without exposing request text as a new argument', async () => {
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const backend = new EventLogCapabilityBackend({
      platform: 'darwin',
      portableRunner: async (executable, args): Promise<Result<string>> => {
        calls.push({ executable, args });
        return ok('[]');
      },
    });

    await backend.execute({ operation: 'crashes', provider: 'my.app', max_events: 3, since: '2026-08-21T10:00:00Z' });
    expect(calls[0]).toMatchObject({ executable: 'log' });
    expect(calls[0]?.args).toEqual([
      'show', '--style', 'ndjson', '--no-pager', '--predicate',
      '(eventMessage CONTAINS[c] "crash" OR eventMessage CONTAINS[c] "exception") AND (process == "my.app" OR subsystem == "my.app" OR senderImagePath ENDSWITH[c] "my.app")',
      '--start', '2026-08-21T10:00:00.000Z',
    ]);
  });

  it('parses macOS NDJSON fields and ignores the finished marker', async () => {
    const backend = new EventLogCapabilityBackend({
      platform: 'darwin',
      portableRunner: async (): Promise<Result<string>> => ok([
        JSON.stringify({
          timestamp: '2026-08-21 10:00:00.000000+0000',
          process: 'unified-mpc',
          processID: 42,
          messageType: 'Error',
          eventMessage: 'host failed',
        }),
        JSON.stringify({ finished: true }),
      ].join('\n')),
    });

    await expect(backend.execute({ operation: 'query', provider: 'unified-mpc' })).resolves.toMatchObject({
      ok: true,
      value: {
        count: 1,
        events: [{
          time: '2026-08-21 10:00:00.000000+0000',
          provider: 'unified-mpc',
          id: 42,
          level: 'Error',
          message: 'host failed',
        }],
      },
    });
  });

  it.skipIf(process.platform === 'win32')('strips ambient traceparent variants from the default portable log runner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-event-log-traceparent-'));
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

      const backend = new EventLogCapabilityBackend({ platform: 'linux' });

      await expect(backend.execute({ operation: 'query', provider: 'my-app' })).resolves.toMatchObject({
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

  it.skipIf(process.platform === 'win32')('forwards a bounded invocation trace id to the default portable log runner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-event-log-trace-forward-'));
    const executable = path.join(root, 'journalctl');
    const capture = path.join(root, 'traceparent.log');
    const previousPath = process.env.PATH;
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      await writeFile(executable, `#!/bin/sh\nenv | grep -i '^traceparent=' > ${JSON.stringify(capture)} || true\nprintf '[]\\n'\n`, 'utf8');
      await chmod(executable, 0o755);
      process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
      process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

      const backend = new EventLogCapabilityBackend({ platform: 'linux' });
      const traceId = '4'.repeat(32);
      await expect(backend.execute({
        operation: 'query',
        provider: 'my-app',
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
