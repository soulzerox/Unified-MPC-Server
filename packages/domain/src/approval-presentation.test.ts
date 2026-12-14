import { describe, expect, it } from 'vitest';
import { renderApprovalPresentation } from './approval-presentation.js';
import { MAX_APPROVAL_SUMMARY_LENGTH, type ApprovalRequestRecord } from './approval-request.js';

const FINGERPRINT = `sha256:${'b'.repeat(64)}`;
const NOW = 1_780_000_000_000;

function record(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-7f2c',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenActionJson: '{"tool":"delete_file","path":"dist/a.js","secret":"sk-live-should-not-print"}',
    actionFingerprint: FINGERPRINT,
    scopeJson: JSON.stringify({
      principal: { kind: 'agent', id: 'client-1' },
      action: 'delete',
      resource: { kind: 'tool', id: 'delete_file' },
      context: { workspaceId: 'ws-1' },
    }),
    agentRationale: 'The current build is using stale generated files.',
    effectSummary: 'Deletes 3 generated build files from this project.',
    consequenceSummary: 'Only files inside dist are affected; source files are not included.',
    declineEffect: 'The cleanup step will be skipped; the agent can try a safer alternative.',
    uncertainty: ['System-derived effect confidence is limited for scripted actions.'],
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

describe('approval presentation (#19 phase 4)', () => {
  it('renders every required section with the exact request id and reply lines', () => {
    const text = renderApprovalPresentation(record());

    expect(text.startsWith('Approval required — ap-7f2c')).toBe(true);
    for (const heading of [
      'What will happen?',
      'Why is this needed?',
      'What may be affected?',
      'Risk',
      'Effect confidence',
      'Can it be undone?',
      'What protection exists?',
      'If you do not approve',
      'Exact scope',
    ]) expect(text).toContain(heading);
    expect(text).toContain('Deletes 3 generated build files from this project.');
    expect(text).toContain('Only files inside dist are affected; source files are not included.');
    expect(text).toContain('The cleanup step will be skipped; the agent can try a safer alternative.');
    expect(text).toContain('Delete');
    expect(text).toContain('- Tool: delete_file (delete)');
    expect(text).toContain('- Requested by: client-1');
    expect(text).toContain('- Workspace: ws-1');
    expect(text).toContain('- Goal: goal-1');
    expect(text).toContain(`- Action fingerprint: ${FINGERPRINT}`);
    expect(text).toContain(`- Requested at: ${new Date(NOW).toISOString()}`);
    expect(text).toContain(`- Expires at: ${new Date(NOW + 900_000).toISOString()}`);
    expect(text).toContain('Approve: Approve ap-7f2c');
    expect(text).toContain('Deny:    Deny ap-7f2c');
    expect(text).toContain('does not grant broader permission');
  });

  it('separates agent rationale from the system-derived effect and never presents intent as measured consequence', () => {
    const text = renderApprovalPresentation(record());
    const rationaleIndex = text.indexOf('Reason requested by agent (not system-verified):');
    expect(rationaleIndex).toBeGreaterThan(-1);
    // The agent's intent appears only in its own labelled section, before the effect summary paragraph.
    expect(text.indexOf('The current build is using stale generated files.')).toBe(rationaleIndex + 'Reason requested by agent (not system-verified): '.length);
    expect(text.slice(0, text.indexOf('What will happen?'))).not.toContain('stale generated files');
  });

  it('states that no rationale was recorded instead of inventing one', () => {
    const text = renderApprovalPresentation(record({ agentRationale: undefined }));
    expect(text).toContain('The requesting agent did not record a reason for this action.');
    expect(text).not.toContain('Reason requested by agent');
    const blank = renderApprovalPresentation(record({ agentRationale: '   ' }));
    expect(blank).toContain('The requesting agent did not record a reason for this action.');
  });

  it('reports absent reversibility and safeguard analysis honestly instead of implying recovery', () => {
    const text = renderApprovalPresentation(record({ category: 'UNKNOWN_HIGH_RISK', uncertainty: undefined }));
    expect(text).toContain('Unified cannot fully predict what this will change, so it is treated as high risk.');
    expect(text).toContain('Unified has no recorded reversibility analysis for this action.');
    expect(text).toContain('Unified has no recorded safeguard (checkpoint, backup, isolation) for this action.');
    // No confidence section is fabricated when the request records none.
    expect(text).not.toContain('Effect confidence');
    // No claim of recoverability from Git or generated-artifact status.
    expect(text.toLowerCase()).not.toContain('recoverable via git');
    expect(text.toLowerCase()).not.toContain('can be recreated');
  });

  it('renders recorded uncertainty entries and skips blank or missing scope facts', () => {
    const text = renderApprovalPresentation(record({
      uncertainty: ['First limit.', '   ', 'Second limit.'],
      goalId: undefined,
      scopeJson: JSON.stringify({ principal: { id: 7 }, action: '', resource: { id: '  ' }, context: 'junk' }),
    }));
    expect(text).toContain('- First limit.');
    expect(text).toContain('- Second limit.');
    expect(text).not.toContain('-   ');
    expect(text).not.toContain('- Tool:');
    expect(text).not.toContain('- Requested by:');
    expect(text).not.toContain('- Goal:');
    expect(text).toContain('- Workspace: ws-1');
  });

  it('falls back to the record workspace when the stored scope is not parseable', () => {
    const text = renderApprovalPresentation(record({ scopeJson: 'not json at all' }));
    expect(text).toContain('- Workspace: ws-1');
    expect(text).not.toContain('- Tool:');
  });

  it('never prints the frozen action payload, which may carry secrets', () => {
    const text = renderApprovalPresentation(record());
    expect(text).not.toContain('sk-live-should-not-print');
    expect(text).not.toContain('dist/a.js');
    expect(text).not.toContain('frozenActionJson');
  });

  it('refuses to present an invalid record instead of rendering a malformed request', () => {
    expect(() => renderApprovalPresentation(record({ actionFingerprint: 'sha256:short' }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ effectSummary: 'x'.repeat(MAX_APPROVAL_SUMMARY_LENGTH + 1) }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ expiresAt: NOW }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ category: 'NOT_A_CATEGORY' as never }))).toThrow(TypeError);
  });
});
