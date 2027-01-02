import { randomUUID } from 'node:crypto';
import { codexInstructionSummary, decodeActivityTargetReference, redactActivityTargetDetail, Redactor } from './redactor.js';
import type {
  ApprovalAuditInput,
  AuditEvent,
  AuditEventInput,
  AuditEventRepository,
  CodexRunAuditInput,
  LegacyExtensionMutationAuditInput,
  McpToolAuditInput,
  PublishAuditInput,
} from './audit-types.js';

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const TRACE_PARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function boundedTraceId(value: unknown): string | undefined {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== '0'.repeat(32)
    ? value
    : undefined;
}

function boundedTraceParent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TRACE_PARENT_PATTERN.exec(value);
  if (match === null) return undefined;
  const [, version, traceId, spanId] = match;
  if (version === 'ff' || traceId === '0'.repeat(32) || spanId === '0'.repeat(16)) return undefined;
  return value;
}

export class AuditService {
  public constructor(
    private readonly repository: AuditEventRepository,
    private readonly redactor: Redactor = new Redactor(),
  ) {}

  public async record(input: AuditEventInput): Promise<void> {
    const event: AuditEvent = {
      id: randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      action: input.action,
      ...(input.targetSummary === undefined ? {} : { targetSummary: this.redactor.redactText(input.targetSummary) }),
      ...(input.permissionDecision === undefined ? {} : { permissionDecision: input.permissionDecision }),
      resultCode: input.resultCode,
      durationMs: input.durationMs,
      metadata: this.redactor.redactRecord(input.metadata ?? {}),
    };
    await this.repository.insert(event);
  }

  public recordCodexRun(input: CodexRunAuditInput): Promise<void> {
    const traceId = boundedTraceId(input.traceId);
    return this.record({
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      action: 'codex_run',
      resultCode: input.resultCode,
      durationMs: input.durationMs,
      metadata: {
        ...codexInstructionSummary(input.codexTaskId, input.instruction),
        ...(traceId === undefined ? {} : { traceId }),
      },
    });
  }

  /**
   * Record one publish credential lifecycle event. `metadata` is deliberately
   * built from a closed list of non-secret fields; a caller cannot pass a
   * secret through this method, and the redactor still runs over the result.
   */
  public recordPublish(input: PublishAuditInput): Promise<void> {
    const targetSummary = publishTargetSummary(input);
    const traceId = boundedTraceId(input.traceId);
    return this.record({
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      action: input.action,
      ...(targetSummary === undefined ? {} : { targetSummary }),
      resultCode: input.resultCode,
      durationMs: input.durationMs ?? 0,
      metadata: {
        ...(input.remote === undefined ? {} : { remote: input.remote }),
        ...(input.leaseId === undefined ? {} : { leaseId: input.leaseId }),
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.expectedSha === undefined ? {} : { expectedSha: input.expectedSha }),
        ...(input.hosts === undefined ? {} : { hosts: input.hosts }),
        ...(input.username === undefined ? {} : { username: input.username }),
        ...(input.pushUrlFingerprint === undefined ? {} : { pushUrlFingerprint: input.pushUrlFingerprint }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.reclaimed === undefined ? {} : { reclaimed: input.reclaimed }),
        ...(input.leaseRevokeFailed === undefined ? {} : { leaseRevokeFailed: input.leaseRevokeFailed }),
        ...(traceId === undefined ? {} : { traceId }),
      },
    });
  }

  /**
   * Record one #19 approval lifecycle fact. Metadata is a closed list of
   * identity/classification fields; the frozen action and human summaries never
   * enter this input, so the audit ledger cannot become a second approval store.
   */
  public recordApproval(input: ApprovalAuditInput): Promise<void> {
    const targetSummary = approvalTargetSummary(input);
    const traceId = boundedTraceId(input.traceId);
    return this.record({
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      action: input.action,
      ...(targetSummary === undefined ? {} : { targetSummary }),
      resultCode: input.resultCode,
      durationMs: input.durationMs ?? 0,
      metadata: {
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
        ...(traceId === undefined ? {} : { traceId }),
        ...(input.category === undefined ? {} : { category: input.category }),
        ...(input.actionFingerprint === undefined ? {} : { actionFingerprint: input.actionFingerprint }),
      },
    });
  }

  /**
   * Record one legacy extension path guard decision. Metadata is a closed list
   * of path/origin fields and is still redacted by `record`.
   */
  public recordLegacyExtensionMutation(input: LegacyExtensionMutationAuditInput): Promise<void> {
    const permissionDecision = input.outcome === 'blocked'
      ? 'DENY'
      : input.outcome === 'confirmation_required' ? 'ASK' : 'ALLOW';
    const traceId = boundedTraceId(input.traceId);
    return this.record({
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      action: 'legacy_extension_mutation',
      targetSummary: `${input.operation} ${input.extensionKind} (${input.client}): ${input.requestedPath}`.slice(0, 512),
      permissionDecision,
      resultCode: input.resultCode,
      durationMs: input.durationMs ?? 0,
      metadata: {
        extensionKind: input.extensionKind,
        client: input.client,
        operation: input.operation,
        requestedPath: input.requestedPath,
        canonicalOperation: input.canonicalOperation,
        outcome: input.outcome,
        ...(input.extensionScope === undefined ? {} : { extensionScope: input.extensionScope }),
        ...(input.userConfirmed === undefined ? {} : { userConfirmed: input.userConfirmed }),
        ...(traceId === undefined ? {} : { traceId }),
      },
    });
  }

  public recordMcpTool(input: McpToolAuditInput): Promise<void> {
    const traceId = boundedTraceId(input.traceId);
    const traceParent = boundedTraceParent(input.traceParent);
    return this.record({
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      actorId: input.actorId,
      actorName: input.actorName,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      action: `mcp_tool:${input.toolName}`,
      ...(input.targetSummary === undefined ? {} : { targetSummary: input.targetSummary }),
      resultCode: input.resultCode,
      durationMs: input.durationMs,
      metadata: {
        toolName: input.toolName,
        callId: input.callId,
        phase: input.phase,
        targetDetail: decodeActivityTargetReference(input.targetDetail, input.targetSummary),
        ...(input.activityTargetDetail === undefined
          ? {}
          : { activityTargetDetail: redactActivityTargetDetail(input.activityTargetDetail, this.redactor) }),
        ...(input.resultMessage === undefined ? {} : { errorMessage: input.resultMessage }),
        ...(traceId === undefined ? {} : { traceId }),
        ...(traceParent === undefined ? {} : { traceParent }),
        ...(input.authorizationMode === undefined ? {} : { authorizationMode: input.authorizationMode }),
      },
    });
  }
}

function publishTargetSummary(input: PublishAuditInput): string | undefined {
  const parts = [
    input.workspaceId === undefined ? undefined : `workspace=${input.workspaceId}`,
    input.remote === undefined ? undefined : `remote=${input.remote}`,
    input.leaseId === undefined ? undefined : `lease=${input.leaseId}`,
    input.approvalId === undefined ? undefined : `approval=${input.approvalId}`,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(' ').slice(0, 512);
}

function approvalTargetSummary(input: ApprovalAuditInput): string | undefined {
  const parts = [
    input.workspaceId === undefined ? undefined : `workspace=${input.workspaceId}`,
    input.approvalId === undefined ? undefined : `approval=${input.approvalId}`,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(' ').slice(0, 512);
}

export type {
  ApprovalAuditAction,
  ApprovalAuditInput,
  ApprovalAuditSink,
  AuditEvent,
  AuditEventInput,
  AuditEventQuery,
  AuditEventRepository,
  CodexRunAuditInput,
  LegacyExtensionMutationAuditInput,
  LegacyExtensionMutationAuditOutcome,
  LegacyExtensionMutationAuditSink,
  McpToolAuditInput,
  PublishAuditAction,
  PublishAuditInput,
  PublishAuditSink,
} from './audit-types.js';
