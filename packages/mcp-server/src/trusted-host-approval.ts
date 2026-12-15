import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import type { HostMutationApprovalRequest } from './tool-registry.js';
import { startCrossClientHostApprovalWorker, type CrossClientHostApprovalWorker } from './cross-client-host-approval.js';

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

export interface TrustedHostMutationApprovalOptions {
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runCommand?: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>;
  readonly ttyPrompt?: (message: string, platform: NodeJS.Platform) => Promise<boolean | null>;
  readonly timeoutMs?: number;
  /** When set, this trusted local adapter also services cross-client approval requests from the shared local broker. */
  readonly brokerDirectory?: string;
  /** Injectable worker factory for lifecycle tests and alternate trusted host compositions. */
  readonly startBrokerWorker?: typeof startCrossClientHostApprovalWorker;
}

export type TrustedHostMutationApprovalProvider = ((request: HostMutationApprovalRequest) => Promise<boolean>) & {
  close(): Promise<void>;
};

export type NativeApprovalDialogResult = 'approved' | 'denied' | 'unavailable';

export interface NativeApprovalDialogOptions {
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runCommand?: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>;
  readonly timeoutMs?: number;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
}

/**
 * Ask for one native operating-system dialog gesture and return only the
 * dialog's outcome: no controlling-TTY fallback, so an automated caller that
 * allocates a pseudo-terminal cannot satisfy it. An explicit denial and an
 * unavailable desktop both refuse without falling through.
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
    });
    return result === true ? 'approved' : result === false ? 'denied' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function formatHostMutationApprovalMessage(request: HostMutationApprovalRequest): string {
  const lines = [
    'Unified MPC exact-action approval',
    '',
    `Tool: ${request.toolName}`,
    `Mutation: ${request.mutationKind}`,
    `Reason: ${request.reason}`,
    `Exact action: ${request.summary}`,
  ];

  if (request.workspaceId !== undefined) lines.push(`Workspace ID: ${request.workspaceId}`);
  if (request.workspaceRoot !== undefined) lines.push(`Workspace root: ${request.workspaceRoot}`);
  if (request.externalMcpContract !== undefined) {
    lines.push(`Child descriptor fingerprint: ${request.externalMcpContract.descriptorFingerprint}`);
    if (request.externalMcpContract.catalogFingerprint !== undefined) {
      lines.push(`Child catalog fingerprint: ${request.externalMcpContract.catalogFingerprint}`);
    }
  }
  if (request.approvalScope !== undefined) {
    lines.push(
      '',
      `Automation session: ${request.approvalScope.label}`,
      'One approval covers matching non-destructive automation actions for the remainder of this trusted host session, with no time or action-count limit.',
      'A new approval is required if the session, workspace, automation resource, or child contract changes, or if an action is destructive.',
    );
  }

  lines.push('', request.approvalScope === undefined
    ? 'Approve only if this exact action is expected.'
    : 'Approve only if this automation session scope and its first exact action are expected.');
  return lines.join('\n');
}

export function createTrustedHostMutationApprovalProvider(
  options: TrustedHostMutationApprovalOptions = {},
): TrustedHostMutationApprovalProvider {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const runCommand = options.runCommand ?? defaultRunApprovalCommand;
  const ttyPrompt = options.ttyPrompt ?? defaultTtyPrompt;
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const sessionGrants = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let closed = false;
  let brokerWorker: CrossClientHostApprovalWorker | undefined;

  const provider = (async (request: HostMutationApprovalRequest): Promise<boolean> => {
    if (closed) return false;
    const execute = async (): Promise<boolean> => {
      try {
        if (closed) return false;
        const scope = request.approvalScope;
        if (scope !== undefined && sessionGrants.has(scope.id)) return true;
        const approved = await requestTrustedApproval(request, {
          platform,
          environment,
          runCommand,
          ttyPrompt,
          timeoutMs,
          confirmLabel: 'Approve',
          cancelLabel: 'Deny',
        });
        if (closed) return false;
        if (approved && scope !== undefined) sessionGrants.add(scope.id);
        return approved;
      } catch {
        return false;
      }
    };

    const current = queue.then(execute, execute);
    queue = current.then(() => undefined, () => undefined);
    return current;
  }) as TrustedHostMutationApprovalProvider;

  provider.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    sessionGrants.clear();
    const worker = brokerWorker;
    brokerWorker = undefined;
    await worker?.close();
  };

  if (options.brokerDirectory !== undefined) {
    const startBrokerWorker = options.startBrokerWorker ?? startCrossClientHostApprovalWorker;
    brokerWorker = startBrokerWorker({ directory: options.brokerDirectory, provider });
  }
  return provider;
}

interface ResolvedGuiApprovalOptions {
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly runCommand: (request: HostApprovalCommandRequest) => Promise<HostApprovalCommandResult>;
  readonly timeoutMs: number;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

interface ResolvedApprovalOptions extends ResolvedGuiApprovalOptions {
  readonly ttyPrompt: (message: string, platform: NodeJS.Platform) => Promise<boolean | null>;
}

async function requestTrustedApproval(
  request: HostMutationApprovalRequest,
  options: ResolvedApprovalOptions,
): Promise<boolean> {
  const message = formatHostMutationApprovalMessage(request);
  const guiResult = await requestGuiApproval(message, options);
  if (guiResult !== null) return guiResult;

  const ttyResult = await options.ttyPrompt(message, options.platform);
  return ttyResult === true;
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
        macOsApprovalCommand(message, options.environment, options.timeoutMs, options.confirmLabel, options.cancelLabel),
      ], options.runCommand);
    case 'win32': {
      const environment = dialogChildEnvironment('win32', options.environment);
      const root = trustedWindowsRoot(options.environment);
      return resolveCommandChain([
        windowsApprovalCommand(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, message, environment, options.timeoutMs),
        windowsApprovalCommand(windowsPwshPath(options.environment), message, environment, options.timeoutMs),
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

  const environment = dialogChildEnvironment('linux', options.environment);
  const zenityBase = {
    args: [
      '--question',
      '--title=Unified MPC exact-action approval',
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
      '--yesno', message,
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

function macOsApprovalCommand(
  message: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
  confirmLabel: string,
  cancelLabel: string,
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
    environment: dialogChildEnvironment('darwin', environment),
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

function dialogChildEnvironment(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of DIALOG_ENVIRONMENT_KEYS) {
    const value = environment[key];
    if (value !== undefined) sanitized[key] = value;
  }
  if (platform === 'win32') {
    const root = trustedWindowsRoot(environment);
    sanitized.SystemRoot = root;
    sanitized.WINDIR = root;
    sanitized.PATH = `${root}\\System32;${root}`;
    return sanitized;
  }
  sanitized.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  return sanitized;
}

function trustedWindowsRoot(environment: NodeJS.ProcessEnv): string {
  for (const candidate of [environment.SystemRoot, environment.WINDIR]) {
    if (candidate !== undefined && /^[A-Za-z]:\\Windows$/iu.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return 'C:\\Windows';
}

function windowsPwshPath(environment: NodeJS.ProcessEnv): string {
  const programFiles = environment.ProgramFiles?.trim();
  const base = programFiles !== undefined && /^[A-Za-z]:\\Program Files$/iu.test(programFiles)
    ? programFiles
    : 'C:\\Program Files';
  return `${base}\\PowerShell\\7\\pwsh.exe`;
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

async function defaultTtyPrompt(message: string, platform: NodeJS.Platform): Promise<boolean | null> {
  const inputPath = platform === 'win32' ? 'CONIN$' : '/dev/tty';
  const outputPath = platform === 'win32' ? 'CONOUT$' : '/dev/tty';
  const input = createReadStream(inputPath, { encoding: 'utf8' });
  const output = createWriteStream(outputPath, { encoding: 'utf8' });

  const streamReady = await new Promise<boolean>((resolve) => {
    let resolved = false;
    const finish = (value: boolean): void => {
      if (resolved) return;
      resolved = true;
      resolve(value);
    };
    input.once('open', () => finish(true));
    input.once('error', () => finish(false));
    output.once('error', () => finish(false));
  });
  if (!streamReady) {
    input.destroy();
    output.destroy();
    return null;
  }

  const rl = createInterface({ input, output, terminal: true });
  try {
    const answer = await rl.question(`${message}\n\nType APPROVE to continue, or anything else to deny: `);
    return answer.trim() === 'APPROVE';
  } catch {
    return null;
  } finally {
    rl.close();
    input.destroy();
    output.end();
  }
}

function isMissingExecutable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function normalizeTimeout(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined && value > 0
    ? Math.floor(value)
    : DEFAULT_APPROVAL_TIMEOUT_MS;
}
