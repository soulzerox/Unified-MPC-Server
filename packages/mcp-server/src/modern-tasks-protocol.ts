import { randomUUID } from 'node:crypto';
import {
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { isTraceId, type AppError } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import { withCapabilityTraceId } from '@unified-mpc/capabilities';
import {
  DEFAULT_MCP_POLL_WAIT_SECONDS,
  MAX_CONFIGURABLE_WAIT_SECONDS,
  MIN_CONFIGURABLE_WAIT_SECONDS,
} from '@unified-mpc/shared';
import type { McpApplicationServices } from './tool-registry.js';
import type { McpToolResponse } from './result-mapper.js';
import { withCapabilityOwnerMetadata } from './request-scope.js';
import { isDirectProcessTool, isWrappedProcessTool } from './deferred-handle-descriptor.js';

export const MODERN_TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

const TASK_ID_PREFIX = 'unified-mpc-task-v1.';
const TASK_DESCRIPTOR_VERSION = 1;
const MAX_TASK_ID_BYTES = 4096;

type ModernTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';
type TaskProvider = 'shell' | 'process' | 'goal';

interface ModernTaskDescriptor {
  readonly v: 1;
  readonly nonce: string;
  readonly provider: TaskProvider;
  readonly backingId: string;
  readonly toolName: string;
  readonly workspaceId?: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

interface ModernTaskBase {
  readonly taskId: string;
  readonly status: ModernTaskStatus;
  readonly statusMessage?: string;
  readonly createdAt: string;
  readonly lastUpdatedAt: string;
  readonly ttlMs: number | null;
  readonly pollIntervalMs: number;
}

export type ModernTaskCreateResult = Record<string, unknown> & ModernTaskBase & {
  readonly resultType: 'task';
};

export type ModernTaskGetResult = Record<string, unknown> & ModernTaskBase & {
  readonly resultType: 'complete';
  readonly result?: McpToolResponse;
};

export type ModernTaskCompleteResult = Record<string, unknown> & {
  readonly resultType: 'complete';
};

interface ProviderObservation {
  readonly value: Record<string, unknown>;
  readonly status: ModernTaskStatus;
  readonly statusMessage?: string;
  readonly createdAt: string;
  readonly lastUpdatedAt: string;
  readonly ttlMs: number | null;
  readonly resultIsError: boolean;
}

export interface ModernTasksProtocolOptions {
  readonly actor: FileActor;
  readonly traceId?: string;
}

export class ModernTasksProtocol {
  private readonly actor: FileActor;
  private readonly traceId: string | undefined;

  public constructor(
    private readonly services: McpApplicationServices,
    options: ModernTasksProtocolOptions,
  ) {
    this.actor = options.actor;
    this.traceId = isTraceId(options.traceId) ? options.traceId : undefined;
  }

  public async maybeCreateTask(
    toolName: string,
    input: unknown,
    response: McpToolResponse,
    traceId?: string,
  ): Promise<ModernTaskCreateResult | undefined> {
    if (response.isError === true) return undefined;
    const descriptor = this.descriptorFor(toolName, input, response);
    if (descriptor === undefined) return undefined;
    const taskId = encodeTaskId(descriptor);

    // Strong-consistency boundary: never return a CreateTaskResult unless the
    // authoritative backing handle is already resolvable by tasks/get.
    const observation = await this.observe(descriptor, this.resolveTraceId(traceId));
    return {
      resultType: 'task',
      ...toTaskBase(taskId, observation, this.currentPollIntervalMs()),
    };
  }

  public async getTask(params: { readonly taskId: string }, traceId?: string): Promise<ModernTaskGetResult> {
    const descriptor = decodeTaskId(params.taskId);
    const observation = await this.observe(descriptor, this.resolveTraceId(traceId));
    const base = toTaskBase(params.taskId, observation, this.currentPollIntervalMs());
    if (observation.status !== 'completed') return { resultType: 'complete', ...base };
    return {
      resultType: 'complete',
      ...base,
      result: resultForDescriptor(descriptor, observation.value, observation.resultIsError),
    };
  }

  public async updateTask(params: { readonly taskId: string; readonly inputResponses: Record<string, unknown> }, traceId?: string): Promise<ModernTaskCompleteResult> {
    // unified-mpc-managed shell/process tasks never enter input_required today. We
    // still validate task ownership/existence and intentionally ignore unknown
    // response keys, matching the extension's forward-compatible update rule.
    void params.inputResponses;
    await this.getTask({ taskId: params.taskId }, traceId);
    return { resultType: 'complete' };
  }

  public async cancelTask(params: { readonly taskId: string }, traceId?: string): Promise<ModernTaskCompleteResult> {
    const descriptor = decodeTaskId(params.taskId);
    const resolvedTraceId = this.resolveTraceId(traceId);
    const current = await this.observe(descriptor, resolvedTraceId);
    if (current.status === 'completed' || current.status === 'cancelled' || current.status === 'failed') {
      return { resultType: 'complete' };
    }

    if (descriptor.provider === 'goal') {
      const goals = this.services.goals;
      if (goals === undefined || descriptor.executionGeneration === undefined) {
        throw internalError('Durable goal execution service is unavailable');
      }
      const cancelled = await goals.cancelGoalExecution(this.actor, {
        executionId: descriptor.backingId,
        executionGeneration: descriptor.executionGeneration,
        summary: 'Cancelled through the exact MCP Tasks execution handle',
        evidence: [{ kind: 'note', value: 'unified-mpc:mcp-tasks:exact-execution-cancel' }],
      });
      if (!cancelled.ok) throw providerError(cancelled.error);
      return { resultType: 'complete' };
    }

    if (descriptor.provider === 'shell') {
      const capabilities = this.services.capabilities;
      if (capabilities === undefined) throw internalError('Capability service is unavailable');
      const cancelled = await capabilities.execute('shell', withCapabilityTraceId(withCapabilityOwnerMetadata({
        operation: 'cancel',
        task_id: descriptor.backingId,
        include_stdout: true,
        include_stderr: true,
        userConfirmed: true,
        ...(descriptor.workspaceId === undefined ? {} : { workspaceId: descriptor.workspaceId }),
      }, this.actor), resolvedTraceId));
      if (!cancelled.ok) throw providerError(cancelled.error);
      return { resultType: 'complete' };
    }

    const processService = this.services.process;
    if (processService === undefined || descriptor.workspaceId === undefined) {
      throw internalError('Managed process service is unavailable');
    }
    const stopped = await processService.stop(this.actor, descriptor.workspaceId, descriptor.backingId, true);
    if (!stopped.ok) throw providerError(stopped.error);
    return { resultType: 'complete' };
  }

  private descriptorFor(toolName: string, input: unknown, response: McpToolResponse): ModernTaskDescriptor | undefined {
    const structured = asRecord(response.structuredContent);
    if (structured === undefined) return undefined;
    const request = asRecord(input);
    const workspaceId = boundedString(request?.workspaceId, 128);

    const goalExecutionId = boundedString(structured.executionId, 128);
    const goalId = boundedString(structured.goalId, 128);
    const executionGeneration = positiveInteger(structured.executionGeneration);
    if (
      toolName === 'run_goal'
      && goalExecutionId !== undefined
      && goalId !== undefined
      && executionGeneration !== undefined
    ) {
      return goalTaskDescriptor(
        goalExecutionId,
        goalId,
        executionGeneration,
        toolName,
        workspaceId,
      );
    }

    const shellTaskId = boundedString(structured.task_id, 256);
    const shellRequest = toolName === 'shell' && (request?.operation === undefined || request.operation === 'run');
    if (shellTaskId !== undefined && (shellRequest || toolName === 'task_create')) {
      return taskDescriptor('shell', shellTaskId, toolName, workspaceId);
    }

    const directProcessId = boundedString(structured.processId, 256);
    if (directProcessId !== undefined && workspaceId !== undefined && isDirectProcessTool(toolName)) {
      return taskDescriptor('process', directProcessId, toolName, workspaceId);
    }

    const nestedProcess = asRecord(structured.process);
    const nestedProcessId = boundedString(nestedProcess?.processId, 256);
    if (nestedProcessId !== undefined && workspaceId !== undefined && isWrappedProcessTool(toolName)) {
      return taskDescriptor('process', nestedProcessId, toolName, workspaceId);
    }
    return undefined;
  }

  private async observe(descriptor: ModernTaskDescriptor, traceId?: string): Promise<ProviderObservation> {
    if (descriptor.provider === 'goal') return this.observeGoal(descriptor);
    if (descriptor.provider === 'shell') return this.observeShell(descriptor, traceId);
    return this.observeProcess(descriptor);
  }

  private resolveTraceId(traceId?: string): string | undefined {
    return isTraceId(traceId) ? traceId : this.traceId;
  }

  private async observeGoal(descriptor: ModernTaskDescriptor): Promise<ProviderObservation> {
    const goals = this.services.goals;
    if (
      goals === undefined
      || descriptor.goalId === undefined
      || descriptor.executionGeneration === undefined
    ) {
      throw internalError('Durable goal execution service is unavailable');
    }
    const executionResult = await goals.getGoalExecution(this.actor, {
      executionId: descriptor.backingId,
    });
    if (!executionResult.ok) throw providerError(executionResult.error);
    const execution = asRecord(executionResult.value);
    if (
      execution === undefined
      || execution.id !== descriptor.backingId
      || execution.goalId !== descriptor.goalId
      || execution.executionGeneration !== descriptor.executionGeneration
    ) {
      throw invalidParams('Task not found or inaccessible');
    }

    const goalResult = await goals.getGoal(this.actor, { goalId: descriptor.goalId });
    if (!goalResult.ok) throw providerError(goalResult.error);
    const goal = asRecord(goalResult.value);
    if (goal === undefined) throw internalError('Durable goal returned an invalid status payload');

    const receiptState = boundedString(execution.receiptState, 32);
    const goalStatus = boundedString(goal.status, 32);
    let status: ModernTaskStatus;
    let statusMessage: string | undefined;
    if (receiptState === 'active') {
      status = 'working';
    } else if (receiptState === 'terminal') {
      status = goalStatus === 'completed'
        ? 'completed'
        : goalStatus === 'cancelled'
          ? 'cancelled'
          : 'failed';
      if (status === 'failed') statusMessage = `Goal execution ended with status ${goalStatus ?? 'unknown'}`;
    } else if (receiptState === 'superseded') {
      status = 'cancelled';
      statusMessage = 'Execution was superseded by a newer generation';
    } else if (receiptState === 'released') {
      status = 'working';
      statusMessage = 'Execution lease is released while the durable goal awaits continuation';
    } else {
      status = 'failed';
      statusMessage = 'Durable execution receipt state is invalid';
    }

    const createdAt = isoString(execution.createdAt) ?? new Date(0).toISOString();
    const lastUpdatedAt = isoString(execution.updatedAt) ?? createdAt;
    const publicExecution = {
      id: descriptor.backingId,
      goalId: descriptor.goalId,
      workspaceId: boundedString(execution.workspaceId, 128),
      executionGeneration: descriptor.executionGeneration,
      leaseGeneration: positiveInteger(execution.leaseGeneration),
      receiptState,
      createdAt,
      updatedAt: lastUpdatedAt,
    };
    return {
      value: { execution: publicExecution, goal },
      status,
      ...(statusMessage === undefined ? {} : { statusMessage }),
      createdAt,
      lastUpdatedAt,
      ttlMs: null,
      resultIsError: status === 'failed',
    };
  }

  private async observeShell(descriptor: ModernTaskDescriptor, traceId?: string): Promise<ProviderObservation> {
    const capabilities = this.services.capabilities;
    if (capabilities === undefined) throw internalError('Capability service is unavailable');
    const result = await capabilities.execute('shell', withCapabilityTraceId(withCapabilityOwnerMetadata({
      operation: 'status',
      task_id: descriptor.backingId,
      include_stdout: true,
      include_stderr: true,
      ...(descriptor.workspaceId === undefined ? {} : { workspaceId: descriptor.workspaceId }),
    }, this.actor), traceId));
    if (!result.ok) throw providerError(result.error);
    const value = asRecord(result.value);
    if (value === undefined) throw internalError('Shell task returned an invalid status payload');

    const state = boundedString(value.state, 64) ?? 'failed';
    const createdAt = isoString(value.started_at) ?? new Date(0).toISOString();
    const finishedAt = isoString(value.finished_at);
    const status: ModernTaskStatus = state === 'running' || state === 'termination_unverified'
      ? 'working'
      : state === 'cancelled'
        ? 'cancelled'
        : state === 'completed'
          ? 'completed'
          : 'failed';
    const error = boundedString(value.error, 2048);
    return {
      value,
      status,
      ...((state === 'termination_unverified' || status === 'failed') && error !== undefined
        ? { statusMessage: error }
        : {}),
      createdAt,
      lastUpdatedAt: finishedAt ?? createdAt,
      ttlMs: taskTtlMs(createdAt, isoString(value.deadline_at)),
      resultIsError: status === 'failed',
    };
  }

  private async observeProcess(descriptor: ModernTaskDescriptor): Promise<ProviderObservation> {
    const processService = this.services.process;
    if (processService === undefined || descriptor.workspaceId === undefined) {
      throw internalError('Managed process service is unavailable');
    }
    const result = await processService.status(this.actor, descriptor.workspaceId, descriptor.backingId);
    if (!result.ok) throw providerError(result.error);
    const value = asRecord(result.value);
    if (value === undefined) throw internalError('Managed process returned an invalid status payload');

    const state = boundedString(value.state, 64) ?? 'failed';
    const createdAt = isoString(value.startedAt) ?? new Date(0).toISOString();
    const finishedAt = isoString(value.finishedAt);
    const error = boundedString(value.error, 2048);
    const exitCode = typeof value.exitCode === 'number' ? value.exitCode : undefined;
    const status: ModernTaskStatus = state === 'starting' || state === 'running' || state === 'termination_unverified'
      ? 'working'
      : state === 'stopped'
        ? 'cancelled'
        : state === 'exited' && (exitCode === undefined || exitCode === 0)
          ? 'completed'
          : 'failed';
    const resultIsError = status === 'failed';
    return {
      value,
      status,
      ...((state === 'termination_unverified' || resultIsError) && error !== undefined ? { statusMessage: error } : {}),
      createdAt,
      lastUpdatedAt: finishedAt ?? createdAt,
      ttlMs: null,
      resultIsError,
    };
  }

  private currentPollIntervalMs(): number {
    const configured = this.services.runtimeTiming?.().mcpPollWaitSeconds ?? DEFAULT_MCP_POLL_WAIT_SECONDS;
    const seconds = Number.isFinite(configured)
      ? Math.max(MIN_CONFIGURABLE_WAIT_SECONDS, Math.min(MAX_CONFIGURABLE_WAIT_SECONDS, configured))
      : DEFAULT_MCP_POLL_WAIT_SECONDS;
    return Math.round(seconds * 1_000);
  }
}

function taskDescriptor(provider: TaskProvider, backingId: string, toolName: string, workspaceId?: string): ModernTaskDescriptor {
  return {
    v: TASK_DESCRIPTOR_VERSION,
    nonce: randomUUID(),
    provider,
    backingId,
    toolName,
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

function goalTaskDescriptor(
  executionId: string,
  goalId: string,
  executionGeneration: number,
  toolName: string,
  workspaceId?: string,
): ModernTaskDescriptor {
  return {
    v: TASK_DESCRIPTOR_VERSION,
    nonce: randomUUID(),
    provider: 'goal',
    backingId: executionId,
    toolName,
    goalId,
    executionGeneration,
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

function encodeTaskId(descriptor: ModernTaskDescriptor): string {
  return `${TASK_ID_PREFIX}${Buffer.from(JSON.stringify(descriptor), 'utf8').toString('base64url')}`;
}

function decodeTaskId(taskId: string): ModernTaskDescriptor {
  if (Buffer.byteLength(taskId, 'utf8') > MAX_TASK_ID_BYTES || !taskId.startsWith(TASK_ID_PREFIX)) {
    throw invalidParams('Task not found or inaccessible');
  }
  try {
    const decoded = JSON.parse(Buffer.from(taskId.slice(TASK_ID_PREFIX.length), 'base64url').toString('utf8')) as unknown;
    const record = asRecord(decoded);
    const provider = record?.provider;
    const nonce = boundedString(record?.nonce, 128);
    const backingId = boundedString(record?.backingId, 256);
    const toolName = boundedString(record?.toolName, 128);
    const workspaceId = boundedString(record?.workspaceId, 128);
    const goalId = boundedString(record?.goalId, 128);
    const executionGeneration = positiveInteger(record?.executionGeneration);
    const providerValid = provider === 'shell' || provider === 'process' || provider === 'goal';
    const goalDescriptorValid = provider !== 'goal'
      || (goalId !== undefined && executionGeneration !== undefined && toolName === 'run_goal');
    if (
      record?.v !== TASK_DESCRIPTOR_VERSION
      || !providerValid
      || !goalDescriptorValid
      || nonce === undefined
      || backingId === undefined
      || toolName === undefined
    ) {
      throw new Error('invalid descriptor');
    }
    return {
      v: TASK_DESCRIPTOR_VERSION,
      nonce,
      provider,
      backingId,
      toolName,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(goalId === undefined ? {} : { goalId }),
      ...(executionGeneration === undefined ? {} : { executionGeneration }),
    };
  } catch {
    throw invalidParams('Task not found or inaccessible');
  }
}

function toTaskBase(taskId: string, observation: ProviderObservation, pollIntervalMs: number): ModernTaskBase {
  return {
    taskId,
    status: observation.status,
    ...(observation.statusMessage === undefined ? {} : { statusMessage: observation.statusMessage }),
    createdAt: observation.createdAt,
    lastUpdatedAt: observation.lastUpdatedAt,
    ttlMs: observation.ttlMs,
    pollIntervalMs,
  };
}

function resultForDescriptor(descriptor: ModernTaskDescriptor, value: Record<string, unknown>, isError: boolean): McpToolResponse {
  const structuredContent = isWrappedProcessTool(descriptor.toolName)
    ? {
        tool: descriptor.toolName,
        status: 'ready',
        available: true,
        ready: true,
        executed: true,
        started: true,
        process: value,
      }
    : value;
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function taskTtlMs(createdAt: string, deadlineAt: string | undefined): number | null {
  if (deadlineAt === undefined) return null;
  const ttl = Date.parse(deadlineAt) - Date.parse(createdAt);
  return Number.isFinite(ttl) && ttl > 0 ? Math.round(ttl) : null;
}

function providerError(error: AppError): ProtocolError {
  if (
    error.code === 'PROCESS_NOT_FOUND'
    || error.code === 'PERMISSION_DENIED'
    || error.code === 'INVALID_INPUT'
    || error.code === 'CONFLICT'
  ) {
    return invalidParams(error.code === 'CONFLICT' ? error.message : 'Task not found or inaccessible');
  }
  return internalError(error.message);
}

function invalidParams(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

function internalError(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InternalError, message);
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isoString(value: unknown): string | undefined {
  const text = boundedString(value, 64);
  if (text === undefined || !Number.isFinite(Date.parse(text))) return undefined;
  return new Date(Date.parse(text)).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
