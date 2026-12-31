import { err, isTraceId, ok, type Result } from '@unified-mpc/domain';
import { ProcessManager, type LogQuery, type ManagedProcess, type ManagedProcessRecoveryIdentity, type ManagedProcessStart, type ProcessLogResult } from '@unified-mpc/process';
import { CodexDiscovery } from './codex-discovery.js';
import { CodexInvocationBuilder, type CodexDiscoveryResult, type CodexInvocation, type CodexSandboxMode, type CodexStatus } from './codex-capabilities.js';

export interface CodexDiscoveryPort {
  discover(traceparent?: string): Promise<Result<CodexDiscoveryResult>>;
}

export interface CodexProcessManagerPort {
  start(spec: ManagedProcessStart, signal?: AbortSignal, onCreated?: (process: ManagedProcess) => void): Promise<Result<ManagedProcess>>;
  status(processId: string): Result<ManagedProcess>;
  recoveryIdentity?(processId: string): Promise<Result<ManagedProcessRecoveryIdentity>>;
  logs(processId: string, query: LogQuery): Result<ProcessLogResult>;
  stop(processId: string, autoRetry?: boolean): Promise<Result<void>>;
}

export interface CodexInvocationBuilderPort {
  build(executable: string, capabilities: CodexDiscoveryResult['capabilities'], instruction: string, sandboxMode?: CodexSandboxMode): Result<CodexInvocation>;
}

export class CodexAdapter {
  private readonly builder: CodexInvocationBuilderPort;

  public constructor(
    private readonly discovery: CodexDiscoveryPort = new CodexDiscovery(),
    private readonly processManager: CodexProcessManagerPort = new ProcessManager(),
    builder: CodexInvocationBuilderPort = new CodexInvocationBuilder(),
  ) {
    this.builder = builder;
  }

  public async status(traceparent?: string): Promise<Result<CodexStatus>> {
    const discovered = await this.discovery.discover(traceparent);
    return discovered.ok ? ok(discovered.value.status) : discovered;
  }

  public async start(
    cwd: string,
    instruction: string,
    signal?: AbortSignal,
    onCreated?: (process: ManagedProcess) => void,
    sandboxMode: CodexSandboxMode = 'workspace-write',
    traceId?: string,
    traceparent?: string,
  ): Promise<Result<ManagedProcess>> {
    if (isAborted(signal)) return cancelledCodexStart();
    const discovered = await this.discovery.discover(traceparent);
    if (isAborted(signal)) return cancelledCodexStart();
    if (!discovered.ok) return discovered;
    if (!discovered.value.status.installed || discovered.value.status.executablePath === undefined) {
      return err({ code: 'CODEX_NOT_AVAILABLE', message: 'Codex is not installed', recoverable: true });
    }
    const invocation = this.builder.build(discovered.value.status.executablePath, discovered.value.capabilities, instruction, sandboxMode);
    if (!invocation.ok) return invocation;
    if (isAborted(signal)) return cancelledCodexStart();
    const boundedTraceId = traceId !== undefined && isTraceId(traceId) ? traceId : undefined;
    return this.processManager.start({
      executable: invocation.value.executable,
      args: invocation.value.args,
      cwd,
      ...(boundedTraceId === undefined ? {} : { traceId: boundedTraceId }),
    }, signal, onCreated);
  }

  public statusProcess(processId: string): Result<ManagedProcess> {
    return this.processManager.status(processId);
  }

  public recoveryIdentity(processId: string): Promise<Result<ManagedProcessRecoveryIdentity>> {
    if (this.processManager.recoveryIdentity === undefined) {
      return Promise.resolve(err({
        code: 'INTERNAL_ERROR',
        message: 'Codex process recovery identity provider is unavailable',
        recoverable: true,
      }));
    }
    return this.processManager.recoveryIdentity(processId);
  }

  public logs(processId: string, query: LogQuery): Result<ProcessLogResult> {
    return this.processManager.logs(processId, query);
  }

  public stop(processId: string, autoRetry = false): Promise<Result<void>> {
    return this.processManager.stop(processId, autoRetry);
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancelledCodexStart(): Result<never> {
  return err({ code: 'PROCESS_TIMEOUT', message: 'Codex start was cancelled before launch completed', recoverable: true });
}
