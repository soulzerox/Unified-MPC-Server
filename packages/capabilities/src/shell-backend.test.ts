import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import { DurableShellTaskStore } from './durable-shell-task-store.js';
import { ShellCapabilityBackend } from './shell-backend.js';
import { CAPABILITY_TASK_OWNER_METADATA_KEY, CAPABILITY_TRACE_ID_METADATA_KEY } from './task-ownership.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ShellCapabilityBackend', () => {
  it.each([
    ['ordinary executable', process.execPath, ['--version']],
    ['PowerShell encoded command', 'pwsh.exe', ['-EncodedCommand', 'VwByAGkAdABlAC0ATwB1AHQAcAB1AHQA']],
    ['PowerShell dynamic command', 'powershell.exe', ['-Command', "& ('Remove'+'-Item') x"]],
    ['Node script', 'node.exe', ['cleanup.js']],
  ])('classifies unconfirmed run appropriately: %s', async (label, executable, args) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let resolutions = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: {
        async resolve(): Promise<Result<string>> {
          resolutions += 1;
          return ok(process.execPath);
        },
      },
    });

    const result = await backend.execute({ operation: 'run', executable, arguments: args, cwd: root, execution: 'foreground' });
    const risky = label === 'PowerShell encoded command' || label === 'PowerShell dynamic command';
    if (risky) {
      expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
      expect(resolutions).toBe(0);
    } else {
      expect(result.ok).toBe(true);
      expect(resolutions).toBe(1);
    }
  });

  it('allows an unconfirmed dry run without resolving or spawning the executable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });
    const canonicalRoot = await realpath(root);
    await expect(backend.execute({
      operation: 'run', executable: 'missing-command', arguments: [], cwd: root, dry_run: true,
    })).resolves.toMatchObject({ ok: true, value: { dry_run: true, executable: 'missing-command', cwd: canonicalRoot } });
  });

  it('rejects inline text-file editing even when the caller marks the command confirmed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let resolutions = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: {
        async resolve(): Promise<Result<string>> {
          resolutions += 1;
          return ok(process.execPath);
        },
      },
    });

    const result = await backend.execute({
      operation: 'run',
      executable: 'node.exe',
      arguments: ['-e', "const fs=require('fs'); fs.writeFileSync('src/a.ts', 'next')"],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('Use edit_file') } });
    expect(resolutions).toBe(0);
  });

  it('uses Full Bypass authorization to skip command and active-root application gates without forging userConfirmed', async () => {
    const activeRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-active-'));
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-outside-'));
    temporaryRoots.push(activeRoot, outsideRoot);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [activeRoot],
      executableResolver: { async resolve(): Promise<Result<string>> { return ok(process.execPath); } },
    });
    const executeWithAuthorization = backend.execute.bind(backend) as unknown as (
      input: unknown,
      signal: AbortSignal | undefined,
      authorization: unknown,
    ) => Promise<Result<unknown>>;

    const result = await executeWithAuthorization({
      operation: 'run',
      executable: 'node.exe',
      arguments: ['-e', "require('fs').writeFileSync('full-bypass-proof.txt', 'ok')"],
      cwd: outsideRoot,
      execution: 'foreground',
      metadata: { 'unified-mpc.activeWorkspaceRoot.v1': activeRoot },
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    });

    expect(result).toMatchObject({ ok: true });
    await expect(readFile(path.join(outsideRoot, 'full-bypass-proof.txt'), 'utf8')).resolves.toBe('ok');
  });

  it.each([
    ['direct git', 'git', ['push', 'origin', 'trunk']],
    ['direct git with repository override', 'git', ['-C', '/outside', 'push', 'origin', 'trunk']],
    ['shell git', 'bash', ['-lc', 'git push origin trunk']],
    ['shell git with repository override', 'bash', ['-lc', 'git -C /outside push origin trunk']],
  ] as const)('blocks %s outside the guarded Git service under Full Bypass', async (_label, executable, args) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-git-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: { async resolve(): Promise<Result<string>> { return ok(process.execPath); } },
    });
    const executeWithAuthorization = backend.execute.bind(backend) as unknown as (
      input: unknown,
      signal: AbortSignal | undefined,
      authorization: unknown,
    ) => Promise<Result<unknown>>;

    await expect(executeWithAuthorization({
      operation: 'run', executable, arguments: args, cwd: root, execution: 'foreground',
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it.each([
    ['direct GitHub CLI', 'gh', ['pr', 'merge', '275']],
    ['GitHub CLI with repository override', 'gh.exe', ['--repo', 'soulzerox/Unified-MPC-Server', 'pr', 'merge', '275', '--merge']],
    ['shell GitHub CLI', 'bash', ['-lc', 'gh pr merge 275 --merge']],
  ] as const)('blocks unscoped PR merge via %s under Full Bypass', async (_label, executable, args) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-pr-merge-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: { async resolve(): Promise<Result<string>> { return ok(process.execPath); } },
    });
    const executeWithAuthorization = backend.execute.bind(backend) as unknown as (
      input: unknown,
      signal: AbortSignal | undefined,
      authorization: unknown,
    ) => Promise<Result<unknown>>;

    await expect(executeWithAuthorization({
      operation: 'run', executable, arguments: args, cwd: root, execution: 'foreground', userConfirmed: true,
    }, undefined, {
      mode: 'full_bypass',
      applicationApproved: true,
      bypassApplicationAuthorization: true,
      source: 'full_bypass',
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it.each([
    ['direct delete utility', 'rm', ['victim.txt']],
    ['inline PowerShell command', 'powershell.exe', ['-NoProfile', '-Command', 'Remove-Item victim.txt']],
    ['inline Node program', 'node.exe', ['-e', "process.stdout.write('inline')"]],
    ['Git purge', 'git.exe', ['clean', '-fd']],
    ['direct replacing copy', 'cp', ['source.txt', 'destination.txt']],
  ] as const)('allows risky command after explicit confirmation: %s', async (_label, executable, args) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let resolutions = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: {
        async resolve(): Promise<Result<string>> {
          resolutions += 1;
          return ok(process.execPath);
        },
      },
    });

    const result = await backend.execute({ operation: 'run', executable, arguments: args, cwd: root, execution: 'foreground', userConfirmed: true, metadata: { 'unified-mpc.activeWorkspaceRoot.v1': root } });
    expect(result.ok).toBe(true);
    expect(resolutions).toBe(1);
  });

  it('rejects another configured root when host metadata binds the active workspace root', async () => {
    const activeRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-active-'));
    const otherRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-other-'));
    temporaryRoots.push(activeRoot, otherRoot);
    const backend = new ShellCapabilityBackend({ allowedRoots: [activeRoot, otherRoot], unrestricted: true });

    await expect(backend.execute({
      operation: 'run', executable: process.execPath, arguments: ['--version'], cwd: otherRoot, dry_run: true,
      metadata: { 'unified-mpc.activeWorkspaceRoot.v1': activeRoot },
    })).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
  });

  it('rejects a junction that is lexically inside the active workspace but resolves outside it', async () => {
    const activeRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-active-'));
    const otherRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-other-'));
    temporaryRoots.push(activeRoot, otherRoot);
    const escape = path.join(activeRoot, 'escape');
    await symlink(otherRoot, escape, process.platform === 'win32' ? 'junction' : 'dir');
    const backend = new ShellCapabilityBackend({ allowedRoots: [activeRoot, otherRoot] });

    await expect(backend.execute({
      operation: 'run', executable: process.execPath, arguments: ['--version'], cwd: escape, dry_run: true,
      metadata: { 'unified-mpc.activeWorkspaceRoot.v1': activeRoot },
    })).resolves.toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
  });

  it('runs an executable with separate arguments and returns bounded output', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });

    const canonicalRoot = await realpath(root);
    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "process.stdout.write('hello')"],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 10,
      metadata: {
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: {
          clientId: 'client-a',
          sessionId: 'session-a',
          workspaceId: 'workspace-a',
        },
      },
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        state: 'completed',
        exit_code: 0,
        stdout: 'hello',
        workspace_id: 'workspace-a',
        cwd: canonicalRoot,
      },
    });
  });

  it('keeps the backend foreground wait independent from the MCP 5-second poll policy', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });

    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "setTimeout(() => process.stdout.write('after-five-seconds'), 5500)"],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 10,
    });

    expect(result).toMatchObject({ ok: true, value: { state: 'completed', exit_code: 0, stdout: 'after-five-seconds' } });
  }, 10_000);

  it('applies a live synchronous-wait provider without changing the backend default contract', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let waitSeconds = 0.05;
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], maxSynchronousWaitSecondsProvider: (): number => waitSeconds });

    const first = await backend.execute({
      operation: 'run', executable: process.execPath, arguments: ['-e', "setTimeout(() => process.stdout.write('late'), 300)"],
      cwd: root, execution: 'foreground', timeout_seconds: 5, userConfirmed: true,
    });
    expect(first).toMatchObject({ ok: true, value: { state: 'running', task_id: expect.any(String) } });

    waitSeconds = 1;
    if (first.ok) {
      const finished = await backend.execute({ operation: 'wait', task_id: first.value.task_id, timeout_seconds: 1 });
      expect(finished).toMatchObject({ ok: true, value: { state: 'completed', stdout: 'late' } });
    }

    const second = await backend.execute({
      operation: 'run', executable: process.execPath, arguments: ['-e', "setTimeout(() => process.stdout.write('done'), 80)"],
      cwd: root, execution: 'foreground', timeout_seconds: 5, userConfirmed: true,
    });
    expect(second).toMatchObject({ ok: true, value: { state: 'completed', stdout: 'done' } });
  }, 15_000);

  it('rejects a working directory outside configured local roots', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-outside-'));
    temporaryRoots.push(root, outside);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });

    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'process.exit(0)'],
      cwd: outside,
      execution: 'foreground',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
  });

  it('supports a background task handle followed by wait and result', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });

    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "setTimeout(() => process.stdout.write('done'), 20)"],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
    });
    expect(started).toMatchObject({ ok: true, value: { task_id: expect.any(String), state: 'running' } });

    if (!started.ok) return;
    const waited = await backend.execute({ operation: 'wait', task_id: started.value.task_id, timeout_seconds: 10 });
    expect(waited).toMatchObject({ ok: true, value: { state: 'completed', stdout: 'done' } });
    const result = await backend.execute({ operation: 'result', task_id: started.value.task_id });
    expect(result).toMatchObject({ ok: true, value: { state: 'completed', exit_code: 0, stdout: 'done' } });
  });

  it('returns a running task instead of blocking an MCP call past the synchronous wait budget', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], maxSynchronousWaitSeconds: 0.05 });

    const startedAt = Date.now();
    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "setTimeout(() => process.stdout.write('late'), 2000)"],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 5,
    });

    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(result).toMatchObject({ ok: true, value: { state: 'running', task_id: expect.any(String) } });
    if (result.ok) await backend.execute({ operation: 'cancel', task_id: result.value.task_id, userConfirmed: true });
  });

  it('cancels a foreground process when its caller aborts the request', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let stops = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      maxSynchronousWaitSeconds: 1,
      terminator: {
        async stop(child): Promise<void> {
          stops += 1;
          if (child.exitCode !== null) return;
          const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
          child.kill();
          await exited;
        },
      },
    });
    const controller = new AbortController();
    const startedAt = Date.now();

    const running = backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => {}, 300)'],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 5,
    }, controller.signal);
    setTimeout(() => controller.abort(), 20);

    await expect(running).resolves.toMatchObject({ ok: true, value: { state: 'cancelled' } });
    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(stops).toBe(1);
  });

  it('does not spawn after cancellation wins during executable resolution', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let releaseResolver!: () => void;
    let resolverStarted!: () => void;
    const resolverEntered = new Promise<void>((resolve) => { resolverStarted = resolve; });
    const resolverReleased = new Promise<void>((resolve) => { releaseResolver = resolve; });
    let stops = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      executableResolver: {
        async resolve(): Promise<Result<string>> {
          resolverStarted();
          await resolverReleased;
          return ok(process.execPath);
        },
      },
      terminator: {
        async stop(child): Promise<void> {
          stops += 1;
          if (child.exitCode !== null) return;
          const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
          child.kill();
          await exited;
        },
      },
    });
    const controller = new AbortController();

    const pending = backend.execute({
      operation: 'run',
      executable: 'delayed-fixture',
      arguments: ['-e', 'process.exit(0)'],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 5,
    }, controller.signal);
    await resolverEntered;
    controller.abort();
    releaseResolver();

    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(stops).toBe(0);
  });

  it('retains an explicit unverified state when the root closes after termination rejection', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      terminator: {
        async stop(child): Promise<void> {
          setTimeout(() => child.kill(), 20);
          throw new Error('termination not verified');
        },
      },
    });
    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => {}, 300)'],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
      timeout_seconds: 5,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const cancelling = backend.execute({ operation: 'cancel', task_id: started.value.task_id, userConfirmed: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect(backend.execute({ operation: 'list' })).resolves.toMatchObject({
      ok: true,
      value: { tasks: [expect.objectContaining({ task_id: started.value.task_id, state: 'termination_unverified' })] },
    });
    const statusAfterFailure = await backend.execute({ operation: 'status', task_id: started.value.task_id });
    expect(statusAfterFailure).toMatchObject({
      ok: true,
      value: {
        state: 'termination_unverified',
        error: 'Process termination could not be verified',
      },
    });
    if (statusAfterFailure.ok) expect(statusAfterFailure.value).not.toHaveProperty('finished_at');
    await expect(Promise.race([cancelling.then(() => 'settled'), delayForTest(30).then(() => 'pending')])).resolves.toBe('pending');
  });

  it('retains an explicit unverified state when the root closes before termination rejection', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      terminator: {
        async stop(child): Promise<void> {
          const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
          child.kill();
          await closed;
          throw new Error('tree verification failed after root exit');
        },
      },
    });
    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => {}, 2000)'],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
      timeout_seconds: 5,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const cancelling = backend.execute({ operation: 'cancel', task_id: started.value.task_id, userConfirmed: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const statusAfterFailure = await backend.execute({ operation: 'status', task_id: started.value.task_id });
    expect(statusAfterFailure).toMatchObject({
      ok: true,
      value: { state: 'termination_unverified', error: 'Process termination could not be verified' },
    });
    if (statusAfterFailure.ok) expect(statusAfterFailure.value).not.toHaveProperty('finished_at');
    await expect(Promise.race([cancelling.then(() => 'settled'), delayForTest(30).then(() => 'pending')])).resolves.toBe('pending');
  });

  it('allows a termination-unverified task to be safely re-verified', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    let attempts = 0;
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      terminator: {
        async stop(child): Promise<void> {
          attempts += 1;
          if (attempts === 1) {
            const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
            child.kill();
            await closed;
            throw new Error('first verification failed');
          }
        },
      },
    });
    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => {}, 2000)'],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
      timeout_seconds: 5,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const firstCancellation = backend.execute({ operation: 'cancel', task_id: started.value.task_id, userConfirmed: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(backend.execute({ operation: 'status', task_id: started.value.task_id })).resolves.toMatchObject({
      ok: true,
      value: { state: 'termination_unverified' },
    });
    await expect(backend.execute({ operation: 'cancel', task_id: started.value.task_id, userConfirmed: true })).resolves.toMatchObject({
      ok: true,
      value: { state: 'cancelled' },
    });
    await expect(firstCancellation).resolves.toMatchObject({ ok: true, value: { state: 'cancelled' } });
    expect(attempts).toBe(2);
  });

  it('caps shell wait calls so polling cannot hold the MCP connection open indefinitely', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], maxSynchronousWaitSeconds: 0.05 });
    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "setTimeout(() => process.stdout.write('late'), 2000)"],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
      timeout_seconds: 5,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const waitStartedAt = Date.now();
    const waited = await backend.execute({ operation: 'wait', task_id: started.value.task_id, timeout_seconds: 5 });

    expect(Date.now() - waitStartedAt).toBeLessThan(200);
    expect(waited).toMatchObject({ ok: true, value: { state: 'running' } });
    await backend.execute({ operation: 'cancel', task_id: started.value.task_id, userConfirmed: true });
  });

  it('runs a Windows .cmd shim whose path contains spaces', async () => {
    if (process.platform !== 'win32') return;
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc shell shim-'));
    temporaryRoots.push(root);
    await writeFile(path.join(root, 'unified-mpc-shim.cmd'), '@echo off\r\necho shell-shim-marker\r\n', 'utf8');
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });

    const result = await backend.execute({
      operation: 'run',
      executable: path.join(root, 'unified-mpc-shim.cmd'),
      arguments: [],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
      timeout_seconds: 10,
    });

    expect(result).toMatchObject({
      ok: true,
      value: { state: 'completed', exit_code: 0, stdout: expect.stringContaining('shell-shim-marker') },
    });
  });
});

function delayForTest(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe('ShellCapabilityBackend unrestricted', () => {
  it('allows a working directory outside configured local roots', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-outside-'));
    temporaryRoots.push(root, outside);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], unrestricted: true });

    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "process.stdout.write('outside-ok')"],
      cwd: outside,
      execution: 'foreground',
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: true, value: { state: 'completed', stdout: 'outside-ok' } });
  });

  it('passes the full environment through in unrestricted mode', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], unrestricted: true });

    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "process.stdout.write(process.env.UNIFIED_MPC_ENV_PROBE ?? 'missing')"],
      cwd: root,
      execution: 'foreground',
      userConfirmed: true,
    });

    expect(result).toMatchObject({ ok: true, value: { stdout: 'missing' } });
  });

  it('still blocks delete-like commands in unrestricted mode', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], unrestricted: true });

    const result = await backend.execute({
      operation: 'run',
      executable: 'del',
      arguments: ['file.txt'],
      cwd: root,
      execution: 'foreground',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
  });

  it('allows git rm and git reset as dry-run', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      unrestricted: true,
      executableResolver: { async resolve(executable: string): Promise<Result<string>> { return ok(executable); } },
    });

    const rm = await backend.execute({
      operation: 'run',
      executable: 'git',
      arguments: ['rm', 'file.txt'],
      cwd: root,
      dry_run: true,
      execution: 'foreground',
    });
    const reset = await backend.execute({
      operation: 'run',
      executable: 'git.exe',
      arguments: ['reset', '--hard'],
      cwd: root,
      dry_run: true,
      execution: 'foreground',
    });

    expect(rm).toMatchObject({ ok: true, value: { dry_run: true } });
    expect(reset).toMatchObject({ ok: true, value: { dry_run: true } });
  });

  it('does not treat powershell git rm as a filesystem delete', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      unrestricted: true,
      executableResolver: { async resolve(executable: string): Promise<Result<string>> { return ok(executable); } },
    });

    const result = await backend.execute({
      operation: 'run',
      executable: 'powershell',
      arguments: ['-NoProfile', '-Command', 'git rm file.txt'],
      cwd: root,
      dry_run: true,
      execution: 'foreground',
    });

    expect(result).toMatchObject({ ok: true, value: { dry_run: true } });
  });

  it('persists the invocation trace id on durable background shell tasks', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-trace-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      taskStateDirectory: path.join(root, '.tasks'),
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const result = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', ''],
      cwd: root,
      execution: 'background',
      timeout_seconds: 10,
      userConfirmed: true,
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId },
    });
    expect(result).toMatchObject({ ok: true, value: { trace_id: traceId } });
  });

  it('exports only a bounded W3C TRACEPARENT from request trace metadata and strips ambient variants into foreground shell spawns', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-traceparent-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], unrestricted: true });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const probe = 'process.stdout.write(JSON.stringify({ upper: process.env.TRACEPARENT ?? null, lower: process.env.traceparent ?? null }))';
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    process.env.traceparent = 'lowercase-ambient';
    try {
      const traced = await backend.execute({
        operation: 'run',
        executable: process.execPath,
        arguments: ['-e', probe],
        cwd: root,
        execution: 'foreground',
        userConfirmed: true,
        metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId },
      });
      const malformed = await backend.execute({
        operation: 'run',
        executable: process.execPath,
        arguments: ['-e', probe],
        cwd: root,
        execution: 'foreground',
        userConfirmed: true,
        metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'not-a-trace-id' },
      });
      const untraced = await backend.execute({
        operation: 'run',
        executable: process.execPath,
        arguments: ['-e', probe],
        cwd: root,
        execution: 'foreground',
        userConfirmed: true,
      });

      expect(traced).toMatchObject({ ok: true, value: { state: 'completed' } });
      expect(malformed).toMatchObject({ ok: true, value: { state: 'completed', stdout: JSON.stringify({ upper: null, lower: null }) } });
      expect(untraced).toMatchObject({ ok: true, value: { state: 'completed', stdout: JSON.stringify({ upper: null, lower: null }) } });
      if (!traced.ok) return;
      expect(JSON.parse(String(traced.value.stdout))).toEqual({
        upper: expect.stringMatching(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`)),
        lower: null,
      });
    } finally {
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
    }
  });

  it('persists durable task ownership across clients and sessions in the same workspace while isolating other workspaces', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-owner-'));
    temporaryRoots.push(root);
    const taskStateDirectory = path.join(root, '.tasks');
    const owner = (clientId: string, sessionId: string, workspaceId = 'workspace-1'): { metadata: Record<string, unknown> } => ({
      metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: { clientId, sessionId, workspaceId } },
    });
    const backendA = new ShellCapabilityBackend({ allowedRoots: [root], taskStateDirectory });
    const started = await backendA.execute({
      operation: 'run', executable: process.execPath, arguments: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: root, execution: 'background', timeout_seconds: 10, userConfirmed: true, ...owner('client-1', 'session-a'),
    });
    expect(started).toMatchObject({ ok: true, value: { task_id: expect.any(String) } });
    if (!started.ok) return;
    const taskId = String(started.value.task_id);

    const backendB = new ShellCapabilityBackend({ allowedRoots: [root], taskStateDirectory });
    await expect(backendB.execute({ operation: 'status', task_id: taskId, ...owner('client-2', 'session-b') })).resolves.toMatchObject({ ok: true });
    await expect(backendB.execute({ operation: 'list', ...owner('client-2', 'session-b') })).resolves.toMatchObject({ ok: true, value: { tasks: [expect.objectContaining({ task_id: taskId })] } });
    await expect(backendB.execute({ operation: 'status', task_id: taskId, ...owner('client-2', 'session-b', 'workspace-2') })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    await expect(backendB.cancelForGoal('client-1', 'workspace-1', taskId))
      .resolves.toMatchObject({ ok: true, value: { matched: true } });
  }, 15_000);

  it('answers a goal with a liveness verdict, and never calls an unreadable or foreign task gone', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-liveness-'));
    temporaryRoots.push(root);
    const taskStateDirectory = path.join(root, '.tasks');
    const owner = (workspaceId = 'workspace-1'): { metadata: Record<string, unknown> } => ({
      metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: { clientId: 'client-1', sessionId: 'session-a', workspaceId } },
    });
    const backend = new ShellCapabilityBackend({ allowedRoots: [root], taskStateDirectory });
    const start = (timeoutSeconds: number, script = 'setTimeout(() => {}, 30000)'): Promise<Result<unknown>> => backend.execute({
      operation: 'run', executable: process.execPath, arguments: ['-e', script],
      cwd: root, execution: 'background', timeout_seconds: timeoutSeconds, userConfirmed: true, ...owner(),
    });
    const running = await start(60);
    // Its own timeout ends this one, not its script: the script outlives the poll
    // budget below, so a slow machine cannot turn the assertion into a load test.
    const expiring = await start(0.5, 'setTimeout(() => {}, 5000)');
    expect(running).toMatchObject({ ok: true, value: { task_id: expect.any(String) } });
    expect(expiring).toMatchObject({ ok: true, value: { task_id: expect.any(String) } });
    if (!running.ok || !expiring.ok) return;
    const runningId = String((running.value as { task_id: string }).task_id);
    const expiringId = String((expiring.value as { task_id: string }).task_id);

    await expect(backend.taskLivenessForGoal('workspace-1', runningId)).resolves.toBe('live');
    // Only a terminal state proves the work ended: the task its own timeout
    // stopped is `gone`, and the sweep may release the pin on it.
    const deadline = Date.now() + 15_000;
    let expiringVerdict = await backend.taskLivenessForGoal('workspace-1', expiringId);
    while (expiringVerdict === 'live' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expiringVerdict = await backend.taskLivenessForGoal('workspace-1', expiringId);
    }
    expect(expiringVerdict).toBe('gone');
    await expect(backend.taskLivenessForGoal('workspace-1', runningId)).resolves.toBe('live');

    // A foreign workspace and an id this host never wrote are not evidence: both
    // keep the goal pinned instead of releasing it on the wrong task's terminal
    // state, or on no task at all.
    await expect(backend.taskLivenessForGoal('workspace-2', runningId)).resolves.toBe('unknown');
    await expect(backend.taskLivenessForGoal('workspace-1', 'task-that-never-existed')).resolves.toBe('unknown');
  }, 30_000);

  it('answers both goal probes with one ownership rule over a task held in memory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-goal-probes-'));
    temporaryRoots.push(root);
    const backend = new ShellCapabilityBackend({ allowedRoots: [root] });
    const started = await backend.execute({
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => {}, 30000)'],
      cwd: root,
      execution: 'background',
      userConfirmed: true,
      metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: { clientId: 'client-1', sessionId: 'session-a', workspaceId: 'workspace-1' } },
    });
    expect(started).toMatchObject({ ok: true, value: { task_id: expect.any(String) } });
    if (!started.ok) return;
    const taskId = String((started.value as { task_id: string }).task_id);

    let cleanup: Awaited<ReturnType<typeof backend.cancelForGoal>> | undefined;
    // A task this host still holds in memory is read through the same workspace
    // check by both probes, which return different shapes. Relaxing one and not
    // the other would let a goal read another workspace's task through the door
    // that was left open, so both are asserted here.
    try {
      await expect(backend.statusForGoalLiveness('workspace-1', taskId)).resolves.toMatchObject({ ok: true });
      await expect(backend.taskLivenessForGoal('workspace-1', taskId)).resolves.toBe('live');
      await expect(backend.statusForGoalLiveness('workspace-2', taskId))
        .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
      await expect(backend.taskLivenessForGoal('workspace-2', taskId)).resolves.toBe('unknown');
    } finally {
      // Cleanup must run even when a probe fails, so it lives here and its result is
      // asserted below rather than inside: an assertion that throws in `finally`
      // would blame this cancel for a probe's failure, and no assertion at all would
      // leave the in-memory cancel branch uncovered.
      cleanup = await backend.cancelForGoal('client-1', 'workspace-1', taskId);
    }
    // `durableStore` is undefined here, so this result comes from the record held in
    // memory — the branch nothing else in this suite reaches. The state is pinned, not
    // just `matched`: `matched` is also true for `termination_unverified`, which says
    // only that the stop could not be proven — a state that covers both a sleeper that
    // survived and one that died while the verification failed (the test above,
    // 'retains an explicit unverified state when the root closes before termination
    // rejection', builds that second case). `cancelled` is the state that claims death.
    expect(cleanup).toMatchObject({ ok: true, value: { matched: true, state: 'cancelled' } });
  }, 15_000);

  it('keeps an unverified termination pinned, because the work may still be running', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-shell-unverified-'));
    temporaryRoots.push(root);
    const taskStateDirectory = path.join(root, '.tasks');
    const taskId = 'unverified-external-task';
    const now = Date.now();
    await mkdir(path.join(taskStateDirectory, taskId), { recursive: true });
    // A durable task whose deadline elapsed while the work it externalises still
    // reports itself running: nothing here proves the process ended, which is the
    // state the goal probe must not read as `gone`.
    await writeFile(path.join(taskStateDirectory, taskId, 'task.json'), JSON.stringify({
      version: 1,
      task_id: taskId,
      state: 'running',
      owner_client_id: 'client-1',
      owner_session_id: 'session-a',
      owner_workspace_id: 'workspace-1',
      started_at: new Date(now - 120_000).toISOString(),
      deadline_at: new Date(now - 60_000).toISOString(),
      include_stdout: true,
      include_stderr: true,
      max_output_bytes: 1024,
      external_reconciliation: { kind: 'fixture', key: 'still-running' },
    }), 'utf8');
    const backend = new ShellCapabilityBackend({
      allowedRoots: [root],
      taskStateDirectory,
      durableTaskReconciliation: {
        describe: (): undefined => undefined,
        reconcile: async (): Promise<{ state: 'running' }> => ({ state: 'running' }),
      },
    });

    // Two states map to `live`, so the mapping under test is only pinned if the
    // reconcile is shown to reach `termination_unverified` rather than leaving the
    // task plainly `running`.
    const store = new DurableShellTaskStore(taskStateDirectory, {
      externalReconciler: async (): Promise<{ state: 'running' }> => ({ state: 'running' }),
    });
    await expect(store.snapshotForGoalLiveness(taskId, 'workspace-1')).resolves.toMatchObject({
      ok: true,
      value: { state: 'termination_unverified' },
    });
    await expect(backend.taskLivenessForGoal('workspace-1', taskId)).resolves.toBe('live');
  }, 15_000);
});
