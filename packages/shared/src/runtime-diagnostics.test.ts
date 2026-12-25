import { describe, expect, it } from 'vitest';
import { isMcpRuntimeDiagnosticsSnapshot } from './runtime-diagnostics.js';

const validSnapshot = {
  source: 'activity-tracker',
  processMemory: {
    rssBytes: 1024,
    heapTotalBytes: 1024,
    heapUsedBytes: 1024,
    externalBytes: 0,
    arrayBuffersBytes: 0,
  },
  runtimeRetention: {
    tasks: null,
    checkpoints: null,
    hooks: null,
    plugins: 0,
    sessionEntries: null,
    worktrees: 0,
    activityInflight: 0,
    activityCompletedEntries: 0,
    activityCompletedEntryLimit: 0,
    incrementalVerificationEntries: 0,
    contextLedgerEntries: null,
    toolAvailabilitySubscriptions: 1,
    traceEntries: 2,
    traceDroppedEntries: 1,
    traceExpiredEntries: 0,
  },
};

describe('MCP runtime diagnostics snapshot', () => {
  it('accepts reported counters and unavailable trace retention as null', () => {
    expect(isMcpRuntimeDiagnosticsSnapshot(validSnapshot)).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      runtimeRetention: {
        ...validSnapshot.runtimeRetention,
        traceEntries: null,
        traceDroppedEntries: null,
        traceExpiredEntries: null,
      },
    })).toBe(true);
  });

  it('rejects missing or invalid trace retention counters', () => {
    for (const key of ['traceEntries', 'traceDroppedEntries', 'traceExpiredEntries'] as const) {
      const { [key]: _omitted, ...withoutKey } = validSnapshot.runtimeRetention;
      expect(isMcpRuntimeDiagnosticsSnapshot({
        ...validSnapshot,
        runtimeRetention: withoutKey,
      })).toBe(false);
      expect(isMcpRuntimeDiagnosticsSnapshot({
        ...validSnapshot,
        runtimeRetention: { ...validSnapshot.runtimeRetention, [key]: -1 },
      })).toBe(false);
    }
  });
});
