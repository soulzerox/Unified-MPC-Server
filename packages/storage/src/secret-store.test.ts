import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SecretToolSecretStore } from './secret-store.js';

describe('SecretToolSecretStore', () => {
  it('uses Secret Service command arguments and never persists a file', async () => {
    const calls: Array<{ args: readonly string[]; input?: string }> = [];
    const values = new Map<string, string>();
    const store = new SecretToolSecretStore({
      service: 'test-service',
      run: async (args, input): Promise<string> => {
        calls.push({ args, ...(input === undefined ? {} : { input }) });
        const operation = args[0];
        const key = args.at(-1)!;
        if (operation === 'store') {
          values.set(key, input!);
          return '';
        }
        if (operation === 'lookup') return values.get(key) ?? '';
        values.delete(key);
        return '';
      },
    });

    await store.set('tunnel_token', 'secret-value');
    await expect(store.get('tunnel_token')).resolves.toBe('secret-value');
    await store.delete('tunnel_token');
    await expect(store.get('tunnel_token')).resolves.toBeNull();
    expect(calls[0]).toEqual({
      args: ['store', '--label', 'Unified-MPC-Server secret', 'service', 'test-service', 'key', 'tunnel_token'],
      input: 'secret-value',
    });
    expect(calls.some(({ args }) => args.includes('secret-value'))).toBe(false);
  });

  it('rejects unsafe secret keys and empty values', async () => {
    const store = new SecretToolSecretStore({ run: async (): Promise<string> => '' });
    await expect(store.set('bad key', 'value')).rejects.toThrow(/invalid/i);
    await expect(store.set('valid', ' ')).rejects.toThrow(/empty/i);
  });

  it('treats secret-tool exit code 1 as missing secret, not lookup failure', async () => {
    const notFound = Object.assign(new Error('secret-tool exited with code 1'), { secretToolExitCode: 1 });
    const store = new SecretToolSecretStore({
      run: async (args): Promise<string> => {
        if (args[0] === 'lookup' || args[0] === 'clear') throw notFound;
        return '';
      },
    });
    await expect(store.get('cloudflare_api_token')).resolves.toBeNull();
    await expect(store.delete('cloudflare_api_token')).resolves.toBeUndefined();

    const otherFailure = Object.assign(new Error('secret-tool exited with code 2'), { secretToolExitCode: 2 });
    const failing = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw otherFailure;
      },
    });
    await expect(failing.get('any_key')).rejects.toThrow(/lookup failed/);
  });

  it('separates a locked collection from a missing daemon and a timeout (#297)', async () => {
    const locked = Object.assign(new Error('Cannot create an item in a locked collection'), { secretToolExitCode: 2 });
    const lockedStore = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw locked;
      },
    });
    await expect(lockedStore.set('token', 'value')).rejects.toMatchObject({ reason: 'secret-store-locked' });
    await expect(lockedStore.set('token', 'value')).rejects.toThrow(/locked/);

    const missing = Object.assign(new Error('spawn secret-tool ENOENT'), { code: 'ENOENT' });
    const missingStore = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw missing;
      },
    });
    await expect(missingStore.get('token')).rejects.toMatchObject({ reason: 'secret-store-missing' });

    const timedOut = new Error('secret-tool timed out');
    const timeoutStore = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw timedOut;
      },
    });
    await expect(timeoutStore.set('token', 'value')).rejects.toMatchObject({ reason: 'secret-store-timeout' });
  });

  it('does not read a locked collection as an absent secret on lookup or clear (#297)', async () => {
    // `secret-tool` uses exit code 1 for "no such item" and for a locked
    // collection alike, so exit code alone must not decide.
    const locked = Object.assign(new Error('Cannot create an item in a locked collection'), { secretToolExitCode: 1 });
    const store = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw locked;
      },
    });
    await expect(store.get('token')).rejects.toMatchObject({ reason: 'secret-store-locked' });
    await expect(store.delete('token')).rejects.toMatchObject({ reason: 'secret-store-locked' });

    const absent = Object.assign(new Error('secret-tool exited with code 1'), { secretToolExitCode: 1 });
    const emptyStore = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw absent;
      },
    });
    await expect(emptyStore.get('token')).resolves.toBeNull();
    await expect(emptyStore.delete('token')).resolves.toBeUndefined();
  });

  it('reports an unrecognised exit-1 diagnostic instead of an absent secret (#583)', async () => {
    // A real miss exits 1 with empty stderr, so a failure that does carry a
    // diagnostic we cannot classify is still a failure: `open` must not answer
    // null and `revoke` must not report success without deleting the token.
    const opaque = Object.assign(new Error('The unlock prompt was dismissed'), {
      secretToolExitCode: 1,
      secretToolStderr: 'The unlock prompt was dismissed',
    });
    const store = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw opaque;
      },
    });
    await expect(store.get('token')).rejects.toMatchObject({ reason: 'secret-store-failed' });
    await expect(store.delete('token')).rejects.toMatchObject({ reason: 'secret-store-failed' });

    const miss = Object.assign(new Error('secret-tool exited with code 1'), {
      secretToolExitCode: 1,
      secretToolStderr: '',
    });
    const emptyStore = new SecretToolSecretStore({
      run: async (): Promise<string> => {
        throw miss;
      },
    });
    await expect(emptyStore.get('token')).resolves.toBeNull();
    await expect(emptyStore.delete('token')).resolves.toBeUndefined();
  });

  it('strips ambient traceparent variants from the secret-tool child environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'secret-tool-traceparent-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'secret-tool');
    const saved = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'TRACEPARENT');
    try {
      await writeFile(
        wrapper,
        `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf 'ran\\n' >> '${capture}'\nprintf 'secret-value\\n'\n`,
      );
      await chmod(wrapper, 0o755);
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      process.env.TRACEPARENT = 'ambient-upper';
      process.env.traceparent = 'ambient-lower';
      process.env.TraceParent = 'ambient-mixed';

      const store = new SecretToolSecretStore({ service: 'test-service', command: wrapper });
      await expect(store.get('tunnel_token')).resolves.toBe('secret-value');
      const captured = await readFile(capture, 'utf8');
      expect(captured).toContain('ran');
      expect(captured).not.toMatch(/traceparent=/i);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it('injects a canonical traceparent for valid caller trace ids on get, set and delete (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'secret-tool-traceparent-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'secret-tool');
    const saved = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'TRACEPARENT');
    try {
      await writeFile(
        wrapper,
        `#!/bin/sh\ncat >/dev/null\nenv | grep -i '^traceparent=' >> '${capture}' || true\nprintf 'secret-value\\n'\n`,
      );
      await chmod(wrapper, 0o755);
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      process.env.traceparent = 'ambient-lower';
      process.env.TraceParent = 'ambient-mixed';

      const traceId = '7'.repeat(32);
      const store = new SecretToolSecretStore({ service: 'test-service', command: wrapper });
      await store.set('tunnel_token', 'secret-value', traceId);
      await expect(store.get('tunnel_token', traceId)).resolves.toBe('secret-value');
      await store.delete('tunnel_token', traceId);

      const lines = (await readFile(capture, 'utf8')).split('\n').filter((line) => line.length > 0);
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(line).toMatch(new RegExp(`^traceparent=00-${traceId}-[0-9a-f]{16}-01$`, 'i'));
      }
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves no traceparent when the caller trace id is malformed or absent (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'secret-tool-traceparent-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'secret-tool');
    const saved = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'TRACEPARENT');
    try {
      await writeFile(
        wrapper,
        `#!/bin/sh\ncat >/dev/null\nenv | grep -i '^traceparent=' >> '${capture}' || true\nprintf 'secret-value\\n'\n`,
      );
      await chmod(wrapper, 0o755);
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      process.env.TRACEPARENT = 'ambient-upper';
      process.env.traceparent = 'ambient-lower';

      const store = new SecretToolSecretStore({ service: 'test-service', command: wrapper });
      const malformed = 'not-a-trace-id';
      await store.set('tunnel_token', 'secret-value', malformed);
      await expect(store.get('tunnel_token', malformed)).resolves.toBe('secret-value');
      await store.delete('tunnel_token', malformed);
      await store.set('tunnel_token', 'secret-value');
      await expect(store.get('tunnel_token')).resolves.toBe('secret-value');
      await store.delete('tunnel_token');

      expect(await readFile(capture, 'utf8')).toBe('');
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
