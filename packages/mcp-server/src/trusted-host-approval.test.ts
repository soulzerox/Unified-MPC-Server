import { describe, expect, it } from 'vitest';
import {
  requestNativeApprovalDialog,
  type HostApprovalCommandRequest,
} from './trusted-host-approval.js';

describe('trusted host approval presentation helper', () => {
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
        TRACEPARENT: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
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
    expect(linuxCommand?.environment?.TRACEPARENT).toBeUndefined();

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

  it('forwards a bounded trace id to dialog children as traceparent and ignores malformed ids (#136)', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const commands: HostApprovalCommandRequest[] = [];
    const runCommand = async (command: HostApprovalCommandRequest): Promise<{ status: 'approved' }> => {
      commands.push(command);
      return { status: 'approved' };
    };
    await expect(requestNativeApprovalDialog('Confirm decision', {
      platform: 'linux',
      environment: { DISPLAY: ':0', TRACEPARENT: '00-ambient-bad' },
      traceId,
      runCommand,
    })).resolves.toBe('approved');
    await expect(requestNativeApprovalDialog('Confirm decision', {
      platform: 'win32',
      environment: { TRACEPARENT: '00-ambient-bad' },
      traceId,
      runCommand,
    })).resolves.toBe('approved');
    for (const command of commands) {
      expect(command.environment?.TRACEPARENT).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    }

    commands.length = 0;
    await expect(requestNativeApprovalDialog('Confirm decision', {
      platform: 'linux',
      environment: { DISPLAY: ':0', TRACEPARENT: '00-ambient-bad' },
      traceId: 'not-a-trace-id',
      runCommand,
    })).resolves.toBe('approved');
    expect(commands[0]?.environment?.TRACEPARENT).toBeUndefined();
  });
});
