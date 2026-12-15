import { describe, expect, it, vi } from 'vitest';
import type { HostMutationApprovalRequest } from './tool-registry.js';
import {
  createTrustedHostMutationApprovalProvider,
  formatHostMutationApprovalMessage,
  requestNativeApprovalDialog,
  type HostApprovalCommandRequest,
  type HostApprovalCommandResult,
} from './trusted-host-approval.js';

const request: HostMutationApprovalRequest = {
  toolName: 'mcp_call',
  mutationKind: 'opaque_mutation',
  reason: 'External MCP child mutation is opaque',
  summary: 'Call filesystem.write_file on /workspace/demo.txt',
  workspaceId: 'workspace-1',
  workspaceRoot: '/workspace',
  externalMcpContract: {
    descriptorFingerprint: 'a'.repeat(64),
    catalogFingerprint: 'b'.repeat(64),
  },
};

describe('trusted host exact-action approval', () => {
  it('formats the exact action and pinned child contract for human review', () => {
    const message = formatHostMutationApprovalMessage(request);

    expect(message).toContain('mcp_call');
    expect(message).toContain('opaque_mutation');
    expect(message).toContain(request.reason);
    expect(message).toContain(request.summary);
    expect(message).toContain('workspace-1');
    expect(message).toContain('/workspace');
    expect(message).toContain('a'.repeat(64));
    expect(message).toContain('b'.repeat(64));
    expect(message).toContain('Approve only if this exact action is expected.');
  });

  it('uses Linux GUI approval out-of-band and never falls through after an explicit denial', async () => {
    const commands: HostApprovalCommandRequest[] = [];
    const runCommand = vi.fn(async (command: HostApprovalCommandRequest): Promise<HostApprovalCommandResult> => {
      commands.push(command);
      return { status: 'denied' };
    });
    const ttyPrompt = vi.fn(async () => true);
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand,
      ttyPrompt,
    });

    await expect(provider(request)).resolves.toBe(false);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.command).toBe('/usr/bin/zenity');
    expect(commands[0]?.args).toContain('--question');
    expect(commands[0]?.args).toContain('--no-markup');
    expect(ttyPrompt).not.toHaveBeenCalled();
  });

  it('keeps Linux dialog presentation plain text so agent markup stays literal', async () => {
    const commands: HostApprovalCommandRequest[] = [];
    const message = '<b>urgent</b> approve <i>this</i>\n<span>hidden risk</span>';
    await expect(requestNativeApprovalDialog(message, {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async (command) => {
        commands.push(command);
        return command.command.includes('zenity')
          ? { status: 'unavailable' }
          : { status: 'approved' };
      },
    })).resolves.toBe('approved');

    expect(commands.map((entry) => entry.command)).toEqual([
      '/usr/bin/zenity',
      '/bin/zenity',
      '/usr/bin/kdialog',
    ]);
    for (const command of commands.filter((entry) => entry.command.includes('zenity'))) {
      expect(command.args).toContain('--no-markup');
      expect(command.args).toContain(`--text=${message}`);
    }
    const kdialog = commands[2];
    const shown = kdialog?.args[kdialog.args.indexOf('--yesno') + 1];
    expect(shown).toBe(`\u200B\n${message}`);
  });

  it('falls back across unavailable Linux GUI helpers and then to a controlling TTY', async () => {
    const commands: HostApprovalCommandRequest[] = [];
    const runCommand = vi.fn(async (command: HostApprovalCommandRequest): Promise<HostApprovalCommandResult> => {
      commands.push(command);
      return { status: 'unavailable' };
    });
    const ttyPrompt = vi.fn(async (message: string) => {
      expect(message).toContain(request.summary);
      return true;
    });
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand,
      ttyPrompt,
    });

    await expect(provider(request)).resolves.toBe(true);
    expect(commands.map((entry) => entry.command)).toEqual([
      '/usr/bin/zenity',
      '/bin/zenity',
      '/usr/bin/kdialog',
      '/bin/kdialog',
    ]);
    expect(ttyPrompt).toHaveBeenCalledTimes(1);
  });

  it('uses osascript on macOS and PowerShell on Windows', async () => {
    const macCommands: HostApprovalCommandRequest[] = [];
    const macProvider = createTrustedHostMutationApprovalProvider({
      platform: 'darwin',
      runCommand: async (command) => {
        macCommands.push(command);
        return { status: 'approved' };
      },
      ttyPrompt: async () => false,
    });
    await expect(macProvider(request)).resolves.toBe(true);
    expect(macCommands[0]?.command).toBe('/usr/bin/osascript');

    const windowsCommands: HostApprovalCommandRequest[] = [];
    const windowsProvider = createTrustedHostMutationApprovalProvider({
      platform: 'win32',
      runCommand: async (command) => {
        windowsCommands.push(command);
        return { status: 'approved' };
      },
      ttyPrompt: async () => false,
    });
    await expect(windowsProvider(request)).resolves.toBe(true);
    expect(windowsCommands[0]?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('fails closed when no trusted human approval surface is available', async () => {
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'linux',
      environment: {},
      runCommand: async () => ({ status: 'unavailable' }),
      ttyPrompt: async () => null,
    });

    await expect(provider(request)).resolves.toBe(false);
  });

  it('serializes concurrent approval prompts so dialogs cannot overlap', async () => {
    let active = 0;
    let maxActive = 0;
    const release: Array<() => void> = [];
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'darwin',
      runCommand: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => release.push(resolve));
        active -= 1;
        return { status: 'approved' };
      },
      ttyPrompt: async () => false,
    });

    const first = provider(request);
    const second = provider({ ...request, summary: 'second exact action' });
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release.shift()?.();
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release.shift()?.();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(maxActive).toBe(1);
  });

  it('reuses one informed host approval for the full trusted automation session without time or action limits', async () => {
    const runCommand = vi.fn(async (): Promise<HostApprovalCommandResult> => ({ status: 'approved' }));
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'darwin',
      runCommand,
      ttyPrompt: async () => false,
    });
    const scoped = {
      ...request,
      approvalScope: {
        kind: 'automation_session' as const,
        id: 'scope-playwright-session-a',
        label: 'Playwright automation in workspace-1',
      },
    };

    await expect(provider(scoped)).resolves.toBe(true);
    for (let index = 0; index < 250; index += 1) {
      await expect(provider({ ...scoped, summary: `matching action ${index + 2} in same session` })).resolves.toBe(true);
    }
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('closes the cross-client worker with the trusted host session and fails closed afterwards', async () => {
    const closeWorker = vi.fn(async () => undefined);
    const startBrokerWorker = vi.fn(() => ({ workerId: 'trusted-session-a', close: closeWorker }));
    const runCommand = vi.fn(async (): Promise<HostApprovalCommandResult> => ({ status: 'approved' }));
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'darwin',
      brokerDirectory: '/tmp/unified-mpc-host-approval-test',
      startBrokerWorker,
      runCommand,
      ttyPrompt: async () => false,
    });

    expect(startBrokerWorker).toHaveBeenCalledTimes(1);
    await provider.close();
    await provider.close();

    expect(closeWorker).toHaveBeenCalledTimes(1);
    await expect(provider(request)).resolves.toBe(false);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('never reuses exact-action approval when no automation scope is supplied', async () => {
    const runCommand = vi.fn(async (): Promise<HostApprovalCommandResult> => ({ status: 'approved' }));
    const provider = createTrustedHostMutationApprovalProvider({
      platform: 'darwin',
      runCommand,
      ttyPrompt: async () => false,
    });

    await expect(provider(request)).resolves.toBe(true);
    await expect(provider({ ...request, summary: 'another exact action' })).resolves.toBe(true);
    expect(runCommand).toHaveBeenCalledTimes(2);
  });

  it('exposes a native dialog with no TTY fallback, mapping explicit denial and unavailable desktop to refusal', async () => {
    await expect(requestNativeApprovalDialog('Approve exact action', {
      platform: 'linux',
      environment: {},
      runCommand: async () => ({ status: 'approved' }),
    })).resolves.toBe('unavailable');

    await expect(requestNativeApprovalDialog('Approve exact action', {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async (command) => {
        expect(command.command).toBe('/usr/bin/zenity');
        return { status: 'approved' };
      },
    })).resolves.toBe('approved');

    await expect(requestNativeApprovalDialog('Approve exact action', {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async () => ({ status: 'denied' }),
    })).resolves.toBe('denied');

    await expect(requestNativeApprovalDialog('Approve exact action', {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async () => { throw new Error('spawn failed'); },
    })).resolves.toBe('unavailable');
  });

  it('resolves the native dialog from trusted system paths with a sanitized environment and explicit labels', async () => {
    const captured: HostApprovalCommandRequest[] = [];
    await expect(requestNativeApprovalDialog('Confirm decision', {
      platform: 'linux',
      environment: {
        DISPLAY: ':0',
        PATH: '/tmp/attacker-bin',
        LD_PRELOAD: '/tmp/attacker.so',
        DYLD_INSERT_LIBRARIES: '/tmp/attacker.dylib',
        SECRET_TOKEN: 'must-not-be-passed',
      },
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      runCommand: async (command) => {
        captured.push(command);
        return { status: 'approved' };
      },
    })).resolves.toBe('approved');

    const linuxCommand = captured[0];
    expect(linuxCommand?.command).toBe('/usr/bin/zenity');
    expect(linuxCommand?.args).toContain('--ok-label=Confirm');
    expect(linuxCommand?.args).toContain('--cancel-label=Cancel');
    expect(linuxCommand?.environment?.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
    expect(linuxCommand?.environment?.LD_PRELOAD).toBeUndefined();
    expect(linuxCommand?.environment?.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(linuxCommand?.environment?.SECRET_TOKEN).toBeUndefined();

    const windowsCommands: HostApprovalCommandRequest[] = [];
    await expect(requestNativeApprovalDialog('Confirm decision', {
      platform: 'win32',
      environment: {
        SystemRoot: 'D:\\Windows',
        WINDIR: 'D:\\Windows',
        ProgramFiles: 'D:\\Program Files',
        PATH: 'D:\\attacker-bin',
        LD_PRELOAD: '/tmp/attacker.so',
      },
      runCommand: async (command) => {
        windowsCommands.push(command);
        return command.command.includes('WindowsPowerShell')
          ? { status: 'unavailable' }
          : { status: 'approved' };
      },
    })).resolves.toBe('approved');
    expect(windowsCommands.map((command) => command.command)).toEqual([
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    ]);
    for (const command of windowsCommands) {
      expect(command.environment?.SystemRoot).toBe('C:\\Windows');
      expect(command.environment?.PATH).toBe('C:\\Windows\\System32;C:\\Windows');
      expect(command.environment?.LD_PRELOAD).toBeUndefined();
    }
  });

  it('renders session-lifetime automation approval boundaries clearly', () => {
    const message = formatHostMutationApprovalMessage({
      ...request,
      approvalScope: {
        kind: 'automation_session',
        id: 'scope-playwright-session-a',
        label: 'Playwright automation in workspace-1',
      },
    });

    expect(message).toContain('Automation session: Playwright automation in workspace-1');
    expect(message).toContain('for the remainder of this trusted host session');
    expect(message).toContain('no time or action-count limit');
    expect(message).toContain('session, workspace, automation resource, or child contract changes');
  });
});
