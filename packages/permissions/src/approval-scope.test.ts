import { describe, expect, it } from 'vitest';
import type { PolicyRequest } from './policy-engine.js';
import { isWithinApprovedScope } from './approval-scope.js';

function request(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'edit',
    resource: { kind: 'file', id: 'src/a.ts' },
    context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 2 },
    ...overrides,
  };
}

describe('isWithinApprovedScope (#134 approval scope containment)', () => {
  it('accepts an attempt identical to the approved request', () => {
    const approved = request();
    expect(isWithinApprovedScope(approved, request())).toEqual({ ok: true });
    expect(isWithinApprovedScope(approved, approved)).toEqual({ ok: true });
    // Goal/generation absent on both sides is also an exact match.
    const goallessApproved: PolicyRequest = { ...request(), context: { workspaceId: 'ws-1' } };
    const goallessAttempt: PolicyRequest = { ...request(), context: { workspaceId: 'ws-1' } };
    expect(isWithinApprovedScope(goallessApproved, goallessAttempt)).toEqual({ ok: true });
  });

  it('refuses a different principal, including the same id under another kind', () => {
    const approved = request();
    expect(isWithinApprovedScope(approved, request({ principal: { kind: 'agent', id: 'agent-2' } })))
      .toEqual({ ok: false, reason: 'principal-mismatch' });
    expect(isWithinApprovedScope(approved, request({ principal: { kind: 'delegated_agent', id: 'agent-1' } })))
      .toEqual({ ok: false, reason: 'principal-mismatch' });
    expect(isWithinApprovedScope(approved, request({ principal: { kind: 'user', id: 'agent-1' } })))
      .toEqual({ ok: false, reason: 'principal-mismatch' });
  });

  it('refuses a different action or resource (kind or id)', () => {
    const approved = request();
    expect(isWithinApprovedScope(approved, request({ action: 'delete' })))
      .toEqual({ ok: false, reason: 'action-mismatch' });
    expect(isWithinApprovedScope(approved, request({ resource: { kind: 'file', id: 'src/b.ts' } })))
      .toEqual({ ok: false, reason: 'resource-mismatch' });
    expect(isWithinApprovedScope(approved, request({ resource: { kind: 'workspace', id: 'src/a.ts' } })))
      .toEqual({ ok: false, reason: 'resource-mismatch' });
  });

  it('refuses scope drift in workspace, goal and execution generation', () => {
    const approved = request();
    const attempt = (context: PolicyRequest['context']): PolicyRequest => request({ context });
    expect(isWithinApprovedScope(approved, attempt({
      workspaceId: 'ws-2', goalId: 'goal-1', executionGeneration: 2,
    }))).toEqual({ ok: false, reason: 'workspace-mismatch' });
    expect(isWithinApprovedScope(approved, attempt({
      workspaceId: 'ws-1', goalId: 'goal-2', executionGeneration: 2,
    }))).toEqual({ ok: false, reason: 'goal-mismatch' });
    // Dropping the goal is drift too: absent ≠ approved goal.
    expect(isWithinApprovedScope(approved, attempt({
      workspaceId: 'ws-1', executionGeneration: 2,
    }))).toEqual({ ok: false, reason: 'goal-mismatch' });
    // Adding a goal where none was approved is drift in the other direction.
    const goalless: PolicyRequest = { ...request(), context: { workspaceId: 'ws-1' } };
    expect(isWithinApprovedScope(goalless, attempt({
      workspaceId: 'ws-1', goalId: 'goal-1',
    }))).toEqual({ ok: false, reason: 'goal-mismatch' });
    expect(isWithinApprovedScope(approved, attempt({
      workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 3,
    }))).toEqual({ ok: false, reason: 'generation-mismatch' });
    expect(isWithinApprovedScope(approved, attempt({
      workspaceId: 'ws-1', goalId: 'goal-1',
    }))).toEqual({ ok: false, reason: 'generation-mismatch' });
  });

  it('reports reasons in stable precedence order when several fields drift', () => {
    const approved = request();
    const everything: PolicyRequest = {
      principal: { kind: 'user', id: 'intruder' },
      action: 'delete',
      resource: { kind: 'secret', id: 'prod-db' },
      context: { workspaceId: 'ws-99', goalId: 'goal-99', executionGeneration: 99 },
    };
    expect(isWithinApprovedScope(approved, everything))
      .toEqual({ ok: false, reason: 'principal-mismatch' });
    expect(isWithinApprovedScope(approved, { ...everything, principal: approved.principal }))
      .toEqual({ ok: false, reason: 'action-mismatch' });
    expect(isWithinApprovedScope(approved, {
      ...everything, principal: approved.principal, action: approved.action,
    })).toEqual({ ok: false, reason: 'resource-mismatch' });
  });

  it('never throws on malformed approved or attempt requests', () => {
    const approved = request();
    const malformed = (value: unknown): PolicyRequest => value as PolicyRequest;
    expect(isWithinApprovedScope(malformed(null), approved))
      .toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed(null)))
      .toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({ ...request(), principal: null })))
      .toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({ ...request(), context: { workspaceId: ' ' } })))
      .toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({
      ...request(), context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: 1e21 },
    }))).toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({
      ...request(), context: { workspaceId: 'ws-1', goalId: 'goal-1', executionGeneration: -1 },
    }))).toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({ ...request(), action: 'fly' })))
      .toEqual({ ok: false, reason: 'malformed-request' });
    expect(isWithinApprovedScope(approved, malformed({ ...request(), principal: { kind: 'agent', id: 7 } })))
      .toEqual({ ok: false, reason: 'malformed-request' });
  });
});
