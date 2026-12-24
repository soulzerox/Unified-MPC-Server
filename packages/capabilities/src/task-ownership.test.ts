import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_GOAL_CORRELATION_METADATA_KEY,
  CAPABILITY_TASK_OWNER_METADATA_KEY,
  CAPABILITY_TRACE_ID_METADATA_KEY,
  capabilityTaskOwnerMatches,
  readCapabilityGoalCorrelation,
  readCapabilityTaskOwner,
  readCapabilityTraceId,
  withCapabilityGoalCorrelation,
  withCapabilityTraceId,
} from './task-ownership.js';

const owner = { clientId: 'client-a', sessionId: 'session-a', workspaceId: 'workspace-a' };

describe('capability goal correlation', () => {
  it('rides beside the owner metadata without displacing it', () => {
    const input = { workspaceId: 'workspace-a', metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner } };
    const correlated = withCapabilityGoalCorrelation(input, { goalId: 'goal-1', executionGeneration: 3 });

    expect(correlated).toEqual({
      workspaceId: 'workspace-a',
      metadata: {
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner,
        [CAPABILITY_GOAL_CORRELATION_METADATA_KEY]: { goalId: 'goal-1', executionGeneration: 3 },
      },
    });
    // The reader on the capability side is what turns the two keys into one
    // owner, so a task's persisted correlation is the same shape as its identity.
    expect(readCapabilityTaskOwner(correlated)).toEqual({ ...owner, goalId: 'goal-1', executionGeneration: 3 });
  });

  it('adds nothing when there is no goal to correlate with', () => {
    const input = { metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner } };

    expect(withCapabilityGoalCorrelation(input, undefined)).toBe(input);
    expect(readCapabilityGoalCorrelation(input)).toBeUndefined();
    expect(readCapabilityTaskOwner(input)).toEqual(owner);
  });

  it('ignores a malformed correlation instead of inventing a generation', () => {
    const malformed = (executionGeneration: unknown): unknown => ({
      metadata: {
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner,
        [CAPABILITY_GOAL_CORRELATION_METADATA_KEY]: { goalId: 'goal-1', executionGeneration },
      },
    });

    for (const value of [-1, 1.5, Number.NaN, '3', undefined]) {
      expect(readCapabilityGoalCorrelation(malformed(value))).toBeUndefined();
      // The owner still resolves; a broken correlation must not hide the task.
      expect(readCapabilityTaskOwner(malformed(value))).toEqual(owner);
    }
    expect(readCapabilityGoalCorrelation({
      metadata: { [CAPABILITY_GOAL_CORRELATION_METADATA_KEY]: { goalId: '', executionGeneration: 1 } },
    })).toBeUndefined();
  });
});

describe('capability trace correlation', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  it('rides beside the owner and goal metadata without displacing them', () => {
    const input = {
      workspaceId: 'workspace-a',
      metadata: {
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner,
        [CAPABILITY_GOAL_CORRELATION_METADATA_KEY]: { goalId: 'goal-1', executionGeneration: 3 },
      },
    };
    const correlated = withCapabilityTraceId(input, traceId);

    expect(correlated).toEqual({
      workspaceId: 'workspace-a',
      metadata: {
        [CAPABILITY_TASK_OWNER_METADATA_KEY]: owner,
        [CAPABILITY_GOAL_CORRELATION_METADATA_KEY]: { goalId: 'goal-1', executionGeneration: 3 },
        [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId,
      },
    });
    expect(readCapabilityTraceId(correlated)).toBe(traceId);
  });

  it('ignores malformed or absent trace ids instead of inventing correlation', () => {
    const input = { metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: 'not-a-trace' } };

    expect(readCapabilityTraceId(input)).toBeUndefined();
    expect(withCapabilityTraceId(input, undefined)).toBe(input);
    expect(withCapabilityTraceId(input, '0'.repeat(32))).toBe(input);
    expect(withCapabilityTraceId(input, traceId)).toEqual({
      metadata: { [CAPABILITY_TRACE_ID_METADATA_KEY]: traceId },
    });
  });
});

describe('capability task ownership', () => {
  it('lets a new session in the same workspace address a task another session started', () => {
    const replacementSession = { clientId: 'chatgpt', sessionId: 'session-b', workspaceId: 'workspace-a' };

    // Workspace identity outranks client/session: the journal row that named the
    // call is telemetry, the workspace is what makes the task recoverable.
    expect(capabilityTaskOwnerMatches(owner, replacementSession)).toBe(true);
    expect(capabilityTaskOwnerMatches(owner, { ...replacementSession, workspaceId: 'workspace-b' })).toBe(false);
    // Same client and session as the owner: only the missing workspace can be what
    // refuses this, so the assertion fails if the workspace branch ever falls through.
    expect(capabilityTaskOwnerMatches(owner, { clientId: 'client-a', sessionId: 'session-a' })).toBe(false);
  });
});
