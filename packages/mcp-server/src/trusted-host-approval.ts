import { spawn } from 'node:child_process';
import { createTraceSpanId, formatTraceparent, isTraceId } from '@unified-mpc/domain';

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_COMMAND_STDOUT_BYTES = 4_096;
const LINUX_ZENITY_COMMANDS = ['/usr/bin/zenity', '/bin/zenity'] as const;
const LINUX_KDIALOG_COMMANDS = ['/usr/bin/kdialog', '/bin/kdialog'] as const;
const MACOS_OSASCRIPT_COMMAND = '/usr/bin/osascript';
const DIALOG_ENVIRONMENT_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
] as const;

export type HostApprovalCommandStatus = 'approved' | 'denied' | 'unavailable';

export interface HostApprovalCommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
  readonly resultMode?: 'exit-zero' | 'stdout-approve';
  readonly timeoutMs?: number;
}

export interface HostApprovalCommandResult {
  readonly status: HostApprovalCommandStatus;
}

export type NativeApprovalDialogResult = 'approved' | 'denied' | 'unavailable';

export interface NativeApprovalDialogOptions {
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runCommand?: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>;
  readonly timeoutMs?: number;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** Bounded invocation trace id exported to the dialog child as TRACEPARENT (#136). */
  readonly traceId?: string;
}

/**
 * Ask for one native operating-system dialog gesture and return only the
 * dialog's outcome: no controlling-TTY fallback, so a caller that can only
 * allocate a pseudo-terminal cannot satisfy it. The desktop session environment
 * is caller-supplied, so a caller controlling its own display/compositor can
 * still satisfy it. An explicit denial and an unavailable desktop both refuse
 * without falling through.
 *
 * #19 slice 43/1: this is a presentation helper only. It returns an intent, not
 * a grant; the broker owns the operator secret, record revalidation and the
 * state transition, and no host provider decides a governed mutation.
 */
export async function requestNativeApprovalDialog(
  message: string,
  options: NativeApprovalDialogOptions = {},
): Promise<NativeApprovalDialogResult> {
  try {
    const result = await requestGuiApproval(message, {
      platform: options.platform ?? process.platform,
      environment: options.environment ?? process.env,
      runCommand: options.runCommand ?? defaultRunApprovalCommand,
      timeoutMs: normalizeTimeout(options.timeoutMs),
      confirmLabel: options.confirmLabel?.trim() || 'Approve',
      cancelLabel: options.cancelLabel?.trim() || 'Deny',
      ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
    });
    return result === true ? 'approved' : result === false ? 'denied' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

interface ResolvedGuiApprovalOptions {
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly runCommand: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>;
  readonly timeoutMs: number;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly traceId?: string;
}

async function requestGuiApproval(
  message: string,
  options: ResolvedGuiApprovalOptions,
): Promise<boolean | null> {
  switch (options.platform) {
    case 'linux':
      return requestLinuxGuiApproval(message, options);
    case 'darwin':
      return resolveCommandChain([
        macOsApprovalCommand(
          message,
          options.environment,
          options.timeoutMs,
          options.confirmLabel,
          options.cancelLabel,
          options.traceId,
        ),
      ], options.runCommand);
    case 'win32': {
      const environment = dialogChildEnvironment('win32', options.environment, options.traceId);
      return resolveCommandChain([
        windowsApprovalCommand('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', message, environment, options.timeoutMs),
        windowsApprovalCommand('C:\\Program Files\\PowerShell\\7\\pwsh.exe', message, environment, options.timeoutMs),
      ], options.runCommand);
    }
    default:
      return null;
  }
}

async function requestLinuxGuiApproval(
  message: string,
  options: ResolvedGuiApprovalOptions,
): Promise<boolean | null> {
  const hasGuiSession = Boolean(options.environment.DISPLAY?.trim() || options.environment.WAYLAND_DISPLAY?.trim());
  if (!hasGuiSession) return null;

  const environment = dialogChildEnvironment('linux', options.environment, options.traceId);
  const zenityBase = {
    args: [
      '--question',
      '--title=Unified MPC exact-action approval',
      '--no-markup',
      `--text=${message}`,
      `--ok-label=${options.confirmLabel}`,
      `--cancel-label=${options.cancelLabel}`,
      '--width=560',
    ],
    environment,
    resultMode: 'exit-zero' as const,
    timeoutMs: options.timeoutMs,
  };
  const kdialogBase = {
    args: [
      '--title', 'Unified MPC exact-action approval',
      '--yesno', kdialogPlainText(message),
      '--yes-label', options.confirmLabel,
      '--no-label', options.cancelLabel,
    ],
    environment,
    resultMode: 'exit-zero' as const,
    timeoutMs: options.timeoutMs,
  };
  return resolveCommandChain([
    ...LINUX_ZENITY_COMMANDS.map((command) => ({ command, ...zenityBase })),
    ...LINUX_KDIALOG_COMMANDS.map((command) => ({ command, ...kdialogBase })),
  ], options.runCommand);
}

/**
 * kdialog has no `--no-markup` option and its Qt label auto-detects rich text
 * from the first line. A leading zero-width character followed by a newline
 * makes that heuristic stop on a plain first line, so the whole message is
 * rendered as plain text and any markup characters stay literal.
 */
function kdialogPlainText(message: string): string {
  return `\u200B\n${message}`;
}

function macOsApprovalCommand(
  message: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
  confirmLabel: string,
  cancelLabel: string,
  traceId?: string,
): HostApprovalCommandRequest {
  const script = [
    'on run argv',
    'set promptText to item 1 of argv',
    'set confirmLabel to item 2 of argv',
    'set cancelLabel to item 3 of argv',
    'try',
    'set answer to display dialog promptText with title "Unified MPC exact-action approval" buttons {cancelLabel, confirmLabel} default button cancelLabel cancel button cancelLabel with icon caution',
    'if button returned of answer is confirmLabel then return "APPROVE"',
    'on error number -128',
    'end try',
    'return "DENY"',
    'end run',
  ].join('\n');
  return {
    command: MACOS_OSASCRIPT_COMMAND,
    args: ['-e', script, '--', message, confirmLabel, cancelLabel],
    environment: dialogChildEnvironment('darwin', environment, traceId),
    resultMode: 'stdout-approve',
    timeoutMs,
  };
}

function windowsApprovalCommand(
  command: string,
  message: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
): HostApprovalCommandRequest {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    "$result = [System.Windows.Forms.MessageBox]::Show($env:UNIFIED_MPC_APPROVAL_MESSAGE, 'Unified MPC exact-action approval', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Warning, [System.Windows.Forms.MessageBoxDefaultButton]::Button2)",
    "if ($result -eq [System.Windows.Forms.DialogResult]::Yes) { Write-Output 'APPROVE' } else { Write-Output 'DENY' }",
  ].join('; ');
  const dialogMessage = `${message}\n\nChoose Yes to confirm, No to cancel.`;
  return {
    command,
    args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    environment: { ...environment, UNIFIED_MPC_APPROVAL_MESSAGE: dialogMessage },
    resultMode: 'stdout-approve',
    timeoutMs,
  };
}

function dialogChildEnvironment(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  traceId?: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of DIALOG_ENVIRONMENT_KEYS) {
    const value = environment[key];
    if (value !== undefined) sanitized[key] = value;
  }
  if (platform === 'win32') {
    sanitized.SystemRoot = 'C:\\Windows';
    sanitized.WINDIR = 'C:\\Windows';
    sanitized.PATH = 'C:\\Windows\\System32;C:\\Windows';
  } else {
    sanitized.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  }
  if (traceId !== undefined && isTraceId(traceId)) {
    sanitized.TRACEPARENT = formatTraceparent(traceId, createTraceSpanId());
  }
  return sanitized;
}

async function resolveCommandChain(
  commands: readonly HostApprovalCommandRequest[],
  runCommand: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>,
): Promise<boolean | null> {
  for (const command of commands) {
    const result = await runCommand(command);
    if (result.status === 'approved') return true;
    if (result.status === 'denied') return false;
  }
  return null;
}

async function defaultRunApprovalCommand(request: HostApprovalCommandRequest): Promise<HostApprovalCommandResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const timerRef: { current?: NodeJS.Timeout } = {};
    const settle = (result: HostApprovalCommandResult): void => {
      if (settled) return;
      settled = true;
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      resolve(result);
    };

    let child;
    try {
      child = spawn(request.command, [...request.args], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: request.environment ?? dialogChildEnvironment(process.platform, {}),
      });
    } catch (error) {
      settle({ status: isMissingExecutable(error) ? 'unavailable' : 'denied' });
      return;
    }

    timerRef.current = setTimeout(() => {
      child.kill();
      settle({ status: 'denied' });
    }, normalizeTimeout(request.timeoutMs));
    timerRef.current.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length >= MAX_COMMAND_STDOUT_BYTES) return;
      stdout += chunk.toString().slice(0, MAX_COMMAND_STDOUT_BYTES - stdout.length);
    });
    child.once('error', (error) => {
      settle({ status: isMissingExecutable(error) ? 'unavailable' : 'denied' });
    });
    child.once('close', (code) => {
      if (request.resultMode === 'stdout-approve') {
        const token = stdout.trim();
        if (code === 0 && token === 'APPROVE') {
          settle({ status: 'approved' });
        } else if (code === 0 && token === 'DENY') {
          settle({ status: 'denied' });
        } else {
          settle({ status: 'unavailable' });
        }
        return;
      }
      settle({ status: code === 0 ? 'approved' : 'denied' });
    });
  });
}

function isMissingExecutable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function normalizeTimeout(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined && value > 0
    ? Math.floor(value)
    : DEFAULT_APPROVAL_TIMEOUT_MS;
}
