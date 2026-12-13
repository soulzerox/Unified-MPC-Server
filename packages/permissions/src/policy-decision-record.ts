import { createHash } from 'node:crypto';
import type {
  PolicyAction,
  PolicyDecision,
  PolicyDecisionKind,
  PolicyPrincipalKind,
  PolicyResourceKind,
} from './policy-engine.js';

/**
 * Traced policy decision records (#134 acceptance: "policy evaluation is
 * traced/auditable without logging secrets").
 *
 * A record freezes one #134 decision with its normalized scope and the
 * #136 trace refs it happened under. Resource/principal *references* are
 * recorded for audit, but the log summary deliberately excludes both ids
 * (kind/action/scope only), and the fingerprint is a one-way digest over
 * the canonical field tuple — auditable without leaking values into logs.
 *
 * ponytail: durable audit sink, retention and #136 span emission are
 * later wiring — add them behind this record contract.
 */

export interface PolicyTraceRef {
  readonly traceId: string;
  readonly spanId?: string;
}

export interface PolicyDecisionRecord {
  readonly decision: PolicyDecisionKind;
  readonly reason: PolicyDecision['reason'];
  readonly ruleId?: string;
  readonly principalKind: PolicyPrincipalKind;
  readonly principalId: string;
  readonly action: PolicyAction;
  readonly resourceKind: PolicyResourceKind;
  /** Reference identity only (path/id/ref) — by #134 contract never a secret value. */
  readonly resourceRefId: string;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
  readonly traceId: string;
  readonly spanId?: string;
  readonly recordedAtEpochMs: number;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;

export function createPolicyDecisionRecord(
  decision: PolicyDecision,
  trace: PolicyTraceRef,
  recordedAtEpochMs: number,
): PolicyDecisionRecord {
  if (!TRACE_ID_PATTERN.test(trace.traceId) || trace.traceId === '0'.repeat(32)) {
    throw new TypeError('traceId must be 32 lowercase hex chars and non-zero');
  }
  if (trace.spanId !== undefined && (!SPAN_ID_PATTERN.test(trace.spanId) || trace.spanId === '0'.repeat(16))) {
    throw new TypeError('spanId must be 16 lowercase hex chars and non-zero');
  }
  if (!Number.isFinite(recordedAtEpochMs) || recordedAtEpochMs < 0) {
    throw new RangeError('recordedAtEpochMs must be finite and >= 0');
  }
  const { request } = decision;
  return {
    decision: decision.decision,
    reason: decision.reason,
    ...(decision.ruleId !== undefined ? { ruleId: decision.ruleId } : {}),
    principalKind: request.principal.kind,
    principalId: request.principal.id,
    action: request.action,
    resourceKind: request.resource.kind,
    resourceRefId: request.resource.id,
    workspaceId: request.context.workspaceId,
    ...(request.context.goalId !== undefined ? { goalId: request.context.goalId } : {}),
    ...(request.context.executionGeneration !== undefined
      ? { executionGeneration: request.context.executionGeneration }
      : {}),
    traceId: trace.traceId,
    ...(trace.spanId !== undefined ? { spanId: trace.spanId } : {}),
    recordedAtEpochMs,
  };
}

/** Bounded one-line log summary: kinds/actions/scope/trace only — no resource or principal ids. */
export function policyDecisionSummary(record: PolicyDecisionRecord): string {
  const parts = [
    `decision=${record.decision}`,
    `reason=${record.reason}`,
    ...(record.ruleId !== undefined ? [`rule=${record.ruleId}`] : []),
    `principal=${record.principalKind}`,
    `action=${record.action}`,
    `resource=${record.resourceKind}`,
    `workspace=${record.workspaceId}`,
    ...(record.goalId !== undefined ? [`goal=${record.goalId}`] : []),
    ...(record.executionGeneration !== undefined ? [`generation=${record.executionGeneration}`] : []),
    `trace=${record.traceId}`,
    ...(record.spanId !== undefined ? [`span=${record.spanId}`] : []),
  ];
  return parts.join(' ');
}

/** Stable sha256 over the canonical field tuple; identical records fingerprint identically. */
export function policyDecisionFingerprint(record: PolicyDecisionRecord): string {
  return createHash('sha256').update([
    record.decision,
    record.reason,
    record.ruleId ?? '',
    record.principalKind,
    record.principalId,
    record.action,
    record.resourceKind,
    record.resourceRefId,
    record.workspaceId,
    record.goalId ?? '',
    String(record.executionGeneration ?? ''),
    record.traceId,
    record.spanId ?? '',
    String(record.recordedAtEpochMs),
  ].join('\u0000'), 'utf8').digest('hex');
}
