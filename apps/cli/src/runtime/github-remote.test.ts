import { describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  githubRepositoryFromRemote,
  parseGitRemote,
  resolveSshHostname,
  sshHostnameFromConfig,
} from './github-remote.js';

const REPOSITORY = 'soulzerox/Unified-MPC-Server';

describe('parseGitRemote', () => {
  it.each([
    [`https://github.com/${REPOSITORY}`, 'https'],
    [`https://github.com/${REPOSITORY}.git`, 'https'],
    [`https://github.com/${REPOSITORY}/`, 'https'],
    [`https://GitHub.com/${REPOSITORY}.git`, 'https'],
    [`git@github.com:${REPOSITORY}.git`, 'ssh'],
    [`ssh://git@github.com/${REPOSITORY}.git`, 'ssh'],
    [`ssh://git@github.com:22/${REPOSITORY}.git`, 'ssh'],
  ] as const)('parses %s', (remote, protocol) => {
    expect(parseGitRemote(remote)).toEqual({
      protocol,
      host: 'github.com',
      repository: REPOSITORY,
    });
  });

  it('parses another HTTPS host without claiming it is GitHub', () => {
    expect(parseGitRemote(`https://gitlab.com/${REPOSITORY}.git`)).toEqual({
      protocol: 'https',
      host: 'gitlab.com',
      repository: REPOSITORY,
    });
  });

  it.each([
    '',
    'not-a-remote',
    'git@github.com:soulzerox',
    `git@github.com:${REPOSITORY}/extra`,
    `https://github.com/${REPOSITORY}/tree/main`,
    `https://token@github.com/${REPOSITORY}.git`,
    'git@github.com:../repo.git',
  ])('rejects %s', (remote) => {
    expect(parseGitRemote(remote)).toBeUndefined();
  });
});

describe('githubRepositoryFromRemote', () => {
  it('accepts the canonical host without resolving an ssh alias', async () => {
    const resolve = vi.fn(async () => 'github.com');

    await expect(githubRepositoryFromRemote(`git@github.com:${REPOSITORY}.git`, resolve))
      .resolves.toBe(REPOSITORY);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('accepts an ssh host alias that resolves to github.com', async () => {
    const resolve = vi.fn(async () => 'github.com');

    await expect(githubRepositoryFromRemote(`git@github.com-unified:${REPOSITORY}.git`, resolve))
      .resolves.toBe(REPOSITORY);
    expect(resolve).toHaveBeenCalledWith('github.com-unified');
  });

  it('forwards the caller trace id to an ssh hostname resolver (#136)', async () => {
    const resolve = vi.fn(async () => 'github.com');
    const traceId = '4'.repeat(32);

    await expect(githubRepositoryFromRemote(`git@github.com-unified:${REPOSITORY}.git`, resolve, traceId))
      .resolves.toBe(REPOSITORY);
    expect(resolve).toHaveBeenCalledWith('github.com-unified', traceId);
  });

  it.each([
    'github.example.com',
    'github.com.evil.com',
    'evilgithub.com',
    'github.com.internal',
  ])('rejects an ssh alias that resolves to %s', async (hostname) => {
    await expect(githubRepositoryFromRemote(
      `git@github.com-unified:${REPOSITORY}.git`,
      async () => hostname,
    )).resolves.toBeUndefined();
  });

  it('normalizes the trailing dot of an absolute hostname', async () => {
    await expect(githubRepositoryFromRemote(
      `git@github.com-unified:${REPOSITORY}.git`,
      async () => 'GitHub.com.',
    )).resolves.toBe(REPOSITORY);
  });

  it('fails closed when the ssh alias cannot be resolved', async () => {
    await expect(githubRepositoryFromRemote(
      `git@github.com-unified:${REPOSITORY}.git`,
      async () => { throw new Error('ssh unavailable'); },
    )).resolves.toBeUndefined();
  });

  it('rejects a non-GitHub https remote without resolving it', async () => {
    const resolve = vi.fn(async () => 'github.com');

    await expect(githubRepositoryFromRemote(`https://gitlab.com/${REPOSITORY}.git`, resolve))
      .resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('sshHostnameFromConfig', () => {
  it('reads the resolved hostname and ignores the alias line', () => {
    expect(sshHostnameFromConfig('host github.com-unified\nhostname github.com\nuser git\n'))
      .toBe('github.com');
  });

  it('returns undefined when ssh prints no hostname', () => {
    expect(sshHostnameFromConfig('user git\n')).toBeUndefined();
  });
});

describe('resolveSshHostname', () => {
  it.each([
    '-oProxyCommand=boom',
    'github.com/extra',
    'github.com evil',
    'a'.repeat(256),
  ])('rejects an unsafe host without invoking ssh: %s', async (host) => {
    await expect(resolveSshHostname(host)).resolves.toBeUndefined();
  });

  it('strips ambient traceparent variants from the ssh probe child environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'github-remote-ssh-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'ssh');
    await writeFile(
      wrapper,
      `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf 'hostname github.com\\n'\n`,
      'utf8',
    );
    await chmod(wrapper, 0o755);
    const previousPath = process.env.PATH;
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    const previousMixed = process.env.TraceParent;
    process.env.PATH = `${root}${previousPath === undefined ? '' : `${path.delimiter}${previousPath}`}`;
    process.env.TRACEPARENT = 'ambient-upper';
    process.env.traceparent = 'ambient-lower';
    process.env.TraceParent = 'ambient-mixed';
    try {
      await expect(resolveSshHostname('github.com-unified')).resolves.toBe('github.com');
      const captured = await readFile(capture, 'utf8');
      expect(captured).not.toMatch(/traceparent=/i);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('exports only a bounded TRACEPARENT into the ssh probe environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'github-remote-ssh-trace-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'ssh');
    await writeFile(
      wrapper,
      `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf 'hostname github.com\\n'\n`,
      'utf8',
    );
    await chmod(wrapper, 0o755);
    const previousPath = process.env.PATH;
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    const previousMixed = process.env.TraceParent;
    process.env.PATH = `${root}${previousPath === undefined ? '' : `${path.delimiter}${previousPath}`}`;
    process.env.TRACEPARENT = 'ambient-upper';
    process.env.traceparent = 'ambient-lower';
    process.env.TraceParent = 'ambient-mixed';
    try {
      const traceId = '4'.repeat(32);
      await expect(resolveSshHostname('github.com-unified', traceId)).resolves.toBe('github.com');
      const captured = await readFile(capture, 'utf8');
      expect(captured.trim()).toMatch(new RegExp(`^TRACEPARENT=00-${traceId}-[0-9a-f]{16}-01$`));

      await expect(resolveSshHostname('github.com-unified', 'not-a-trace-id')).resolves.toBe('github.com');
      expect(await readFile(capture, 'utf8')).not.toMatch(/traceparent=/i);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      await rm(root, { recursive: true, force: true });
    }
  });
});
