import type { PermissionDecision } from './types.js';

/**
 * Unified authorization policy contract (#134).
 *
 * This is the deterministic, default-deny evaluator Unified owns. It models
 * the Cedar-shaped semantics from #134 (normalized principal/action/
 * resource/context, allow/deny/requires-approval) as pure data+matching, so a
 * Cedar-backed evaluator can later sit behind this exact interface without
 * changing Unified public contracts. Rule dimensions are exact-match only;
 * an omitted dimension is a wildcard chosen by the rule author, so a rule
 * scoped to `agent` never silently covers `delegated_agent`.
 *
 * ponytail: no Cedar runtime dependency yet — add one only when a policy
 * author needs Cedar expression syntax, behind PolicyEngine unchanged.
 */

export type PolicyPrincipalKind = 'user' | 'client' | 'agent' | 'delegated_agent' | 'service';

export interface PolicyPrincipal {
  readonly kind: PolicyPrincipalKind;
  readonly id: string;
}

export type PolicyAction =
  | 'read' | 'edit' | 'execute' | 'network' | 'install' | 'uninstall'
  | 'publish' | 'merge' | 'delete' | 'use_secret';

export type PolicyResourceKind =
  | 'project' | 'workspace' | 'file' | 'tool' | 'capability' | 'skill' | 'mcp_provider' | 'secret' | 'network_destination';

export interface PolicyResource {
  readonly kind: PolicyResourceKind;
  /** Reference identity only (path, id, host); never a secret value. */
  readonly id: string;
}

export interface PolicyContext {
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly executionGeneration?: number;
}

export interface PolicyRequest {
  readonly principal: PolicyPrincipal;
  readonly action: PolicyAction;
  readonly resource: PolicyResource;
  readonly context: PolicyContext;
}

export type PolicyEffect = 'allow' | 'deny' | 'requires_approval';

export interface PolicyRule {
  readonly id: string;
  readonly effect: PolicyEffect;
  readonly principalKinds?: readonly PolicyPrincipalKind[];
  readonly actions?: readonly PolicyAction[];
  readonly resourceKinds?: readonly PolicyResourceKind[];
  readonly workspaceIds?: readonly string[];
  readonly goalIds?: readonly string[];
  readonly executionGenerations?: readonly number[];
}

export type PolicyDecisionKind = 'allow' | 'deny' | 'requires_approval' | 'indeterminate';

export interface PolicyDecision {
  readonly decision: PolicyDecisionKind;
  readonly reason: 'matched-rule' | 'explicit-deny' | 'default-deny' | 'malformed-request';
  readonly ruleId?: string;
  /** Normalized request the decision covers; a #19 approval grant must not exceed this scope. */
  readonly request: PolicyRequest;
}

export class PolicyEngine {
  private readonly rules: readonly PolicyRule[];

  public constructor(rules: readonly PolicyRule[]) {
    this.rules = [...rules];
  }

  public evaluate(request: PolicyRequest): PolicyDecision {
    if (!isWellFormed(request)) {
      return { decision: 'indeterminate', reason: 'malformed-request', request };
    }
    const matched = this.rules.filter((rule) => matches(rule, request));
    // Deny wins over every other effect, then approval, then allow;
    // declaration order only picks which rule of the winning tier is named.
    for (const effect of ['deny', 'requires_approval', 'allow'] as const) {
      const rule = matched.find((candidate) => candidate.effect === effect);
      if (rule !== undefined) {
        return {
          decision: effect,
          reason: effect === 'deny' ? 'explicit-deny' : 'matched-rule',
          ruleId: rule.id,
          request,
        };
      }
    }
    return { decision: 'deny', reason: 'default-deny', request };
  }
}

/** `#19` consumes `requires_approval`/`indeterminate` as ASK; neither is ever an allow. */
export function toPermissionDecision(decision: PolicyDecision): PermissionDecision {
  if (decision.decision === 'allow') return 'ALLOW';
  if (decision.decision === 'deny') return 'DENY';
  return 'ASK';
}

function isWellFormed(request: PolicyRequest): boolean {
  if (request.principal.id.trim().length === 0) return false;
  if (request.resource.id.trim().length === 0) return false;
  if (request.context.workspaceId.trim().length === 0) return false;
  if (request.context.goalId !== undefined && request.context.goalId.trim().length === 0) return false;
  const generation = request.context.executionGeneration;
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 0)) return false;
  return true;
}

function matches(rule: PolicyRule, request: PolicyRequest): boolean {
  return (
    (rule.principalKinds === undefined || rule.principalKinds.includes(request.principal.kind))
    && (rule.actions === undefined || rule.actions.includes(request.action))
    && (rule.resourceKinds === undefined || rule.resourceKinds.includes(request.resource.kind))
    && (rule.workspaceIds === undefined || rule.workspaceIds.includes(request.context.workspaceId))
    && (rule.goalIds === undefined
      || (request.context.goalId !== undefined && rule.goalIds.includes(request.context.goalId)))
    && (rule.executionGenerations === undefined
      || (request.context.executionGeneration !== undefined
        && rule.executionGenerations.includes(request.context.executionGeneration)))
  );
}
