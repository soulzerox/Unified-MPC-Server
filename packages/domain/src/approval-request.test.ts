import { describe, expect, it } from 'vitest';
import {
  isActionFingerprint,
  isValidApprovalRequestRecord,
  type ApprovalRequestRecord,
} from './approval-request.js';

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const NOW = 1_780_000_000_000;

function record(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-1',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'BOUNDED_MUTATION',
    frozenActionJson: '{"tool":"edit","path":"src/a.ts"}',
    actionFingerprint: FINGERPRINT,
    scopeJson: '{"principal":{"kind":"agent","id":"agent-1"}}',
    agentRationale: 'Fix the failing test.',
    effectSummary: 'Edits src/a.ts in the workspace.',
    consequenceSummary: 'The file content changes.',
    declineEffect: 'The edit is skipped.',
    uncertainty: ['Effect confidence: limited'],
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

describe('approval request record (#19)', () => {
  it('accepts a well-formed record and the canonical fingerprint form', () => {
    expect(isValidApprovalRequestRecord(record())).toBe(true);
    expect(isValidApprovalRequestRecord(record({ goalId: undefined, agentRationale: undefined, uncertainty: undefined }))).toBe(true);
    expect(isActionFingerprint(FINGERPRINT)).toBe(true);
    for (const bad of ['a'.repeat(64), `sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(63)}`, '', 42, null]) {
      expect(isActionFingerprint(bad)).toBe(false);
    }
  });

  it('refuses malformed identity, category, and fingerprint fields', () => {
    for (const bad of [
      record({ id: '' }),
      record({ id: 'has space' }),
      record({ id: 'x'.repeat(129) }),
      record({ workspaceId: '  ' }),
      record({ goalId: '' }),
      record({ category: 'EVERYTHING' as never }),
      record({ actionFingerprint: 'a'.repeat(64) }),
      record({ actionFingerprint: `sha256:${'g'.repeat(64)}` }),
    ]) {
      expect(isValidApprovalRequestRecord(bad)).toBe(false);
    }
    expect(isValidApprovalRequestRecord(null)).toBe(false);
    expect(isValidApprovalRequestRecord('ap-1')).toBe(false);
  });

  it('refuses unbounded payloads and broken clocks', () => {
    for (const bad of [
      record({ frozenActionJson: '' }),
      record({ frozenActionJson: 'x'.repeat(65_537) }),
      record({ scopeJson: '' }),
      record({ scopeJson: 'x'.repeat(8_193) }),
      record({ effectSummary: '' }),
      record({ consequenceSummary: 'x'.repeat(2_049) }),
      record({ declineEffect: '' }),
      record({ agentRationale: 'x'.repeat(2_049) }),
      record({ agentRationale: 7 as never }),
      record({ uncertainty: 'lots' as never }),
      record({ uncertainty: ['x'.repeat(513)] }),
      record({ uncertainty: Array.from({ length: 17 }, () => 'u') }),
      record({ createdAt: -1 }),
      record({ createdAt: 1.5 }),
      record({ expiresAt: NOW }),
      record({ expiresAt: NOW - 1 }),
      record({ expiresAt: 1e21 }),
    ]) {
      expect(isValidApprovalRequestRecord(bad)).toBe(false);
    }
  });
});
