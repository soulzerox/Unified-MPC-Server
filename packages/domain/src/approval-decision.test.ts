import { describe, expect, it } from 'vitest';
import { parseApprovalDecisionReply } from './approval-decision.js';

describe('approval decision reply parsing (#19 §15)', () => {
  it('binds an exact approve or deny command to the pending request', () => {
    expect(parseApprovalDecisionReply('Approve AP-7F2C', ['AP-7F2C'])).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'AP-7F2C',
    });
    expect(parseApprovalDecisionReply('Deny AP-7F2C', ['AP-7F2C'])).toEqual({
      kind: 'decision',
      decision: 'deny',
      requestId: 'AP-7F2C',
    });
  });

  it('returns the canonical pending id regardless of the case and spacing the user typed', () => {
    expect(parseApprovalDecisionReply('  approve   ap-7f2c  ', ['AP-7F2C'])).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'AP-7F2C',
    });
  });

  it('never turns a reply into a decision for a request that is not pending', () => {
    expect(parseApprovalDecisionReply('Approve AP-OTHER', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'unknown-request',
    });
    expect(parseApprovalDecisionReply('Approve AP-7F2C', [])).toEqual({
      kind: 'absent',
      reason: 'missing-id',
    });
  });

  it('binds an id-less command only when exactly one request is pending', () => {
    expect(parseApprovalDecisionReply('Approve', ['AP-7F2C'])).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'AP-7F2C',
    });
    expect(parseApprovalDecisionReply('Deny', ['AP-7F2C', 'AP-91AB'])).toEqual({
      kind: 'absent',
      reason: 'ambiguous-pending',
    });
    expect(parseApprovalDecisionReply('Approve', [])).toEqual({ kind: 'absent', reason: 'missing-id' });
  });

  it('requires the whole message to be the command, so prose and questions are not approvals', () => {
    expect(parseApprovalDecisionReply('I approve AP-7F2C', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'not-a-command',
    });
    expect(parseApprovalDecisionReply('Should I Approve AP-7F2C?', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'not-a-command',
    });
    expect(parseApprovalDecisionReply('Approve AP-7F2C please', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'not-a-command',
    });
    expect(parseApprovalDecisionReply('Approve AP-7F2C\nrm -rf /', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'not-a-command',
    });
    // NEL is a line break for many renderers, so it must not smuggle extra text.
    expect(parseApprovalDecisionReply('Approve AP-7F2C\u0085rm -rf /', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'not-a-command',
    });
  });

  it('treats anything that is not a decision command as no decision at all', () => {
    for (const reply of ['', '   ', 'yes', 'ok go ahead', 'AP-7F2C', 'Denied AP-7F2C']) {
      expect(parseApprovalDecisionReply(reply, ['AP-7F2C'])).toEqual({ kind: 'absent', reason: 'not-a-command' });
    }
  });

  it('keeps requests that differ only by case distinct instead of collapsing them', () => {
    // Both are live rows: ids are stored case-sensitively.
    const pending = ['AP-7F2C', 'ap-7f2c'];
    expect(parseApprovalDecisionReply('Approve ap-7f2c', pending)).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'ap-7f2c',
    });
    // Case-insensitive input that matches both is ambiguous, never the first one.
    expect(parseApprovalDecisionReply('Approve AP-7f2C', pending)).toEqual({
      kind: 'absent',
      reason: 'ambiguous-pending',
    });
    // Unicode case folding has the same collision (K and the Kelvin sign).
    expect(parseApprovalDecisionReply('Approve K-1', ['K-1', '\u212A-1'])).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'K-1',
    });
    expect(parseApprovalDecisionReply('Approve k-1', ['K-1', '\u212A-1'])).toEqual({
      kind: 'absent',
      reason: 'ambiguous-pending',
    });
    // An id-less command with two pending requests is ambiguous, not a choice.
    expect(parseApprovalDecisionReply('Approve', pending)).toEqual({
      kind: 'absent',
      reason: 'ambiguous-pending',
    });
  });

  it('ignores duplicate and blank pending entries instead of skewing the count', () => {
    expect(parseApprovalDecisionReply('Approve', ['AP-7F2C', 'AP-7F2C', '  '])).toEqual({
      kind: 'decision',
      decision: 'approve',
      requestId: 'AP-7F2C',
    });
    // Nothing is pending, so an unknown id is a missing one, not a foreign request.
    expect(parseApprovalDecisionReply('Approve AP-7F2C', ['  ', ''])).toEqual({
      kind: 'absent',
      reason: 'missing-id',
    });
  });

  it('refuses negations, double commands and punctuation around the command', () => {
    for (const reply of [
      "Don't Approve AP-7F2C",
      'Deny then Approve AP-7F2C',
      'Approve AP-7F2C Deny AP-7F2C',
      'Approve AP-7F2C\rrm -rf /',
    ]) {
      expect(parseApprovalDecisionReply(reply, ['AP-7F2C'])).toEqual({ kind: 'absent', reason: 'not-a-command' });
    }
    // Trailing punctuation is not a decision either: the id must match a pending
    // request exactly, so this is reported as an unknown request, never approved.
    expect(parseApprovalDecisionReply('Approve AP-7F2C!', ['AP-7F2C'])).toEqual({
      kind: 'absent',
      reason: 'unknown-request',
    });
  });
});
