import { describe, expect, it, vi } from 'vitest';
import { createTraceProjection, ok, type TraceProjection } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import { HEAVY_ADMISSION_CLASSES } from '@unified-mpc/workspace';
import { SHELL_HEAVY_ADMISSION_CLASSES } from '@unified-mpc/capabilities';
import { permissionProfiles } from '@unified-mpc/permissions';
import { ToolRegistry, type McpApplicationServices, type WorkspaceScope } from '../tool-registry.js';
import { recordShellAdmissionTrace } from '../trace-contribution.js';
import { shellCapabilitySchema } from './schemas.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const TRACE_PARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

function projection(): TraceProjection {
  return createTraceProjection({
    buffer: { capacity: 10 },
    exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
  });
}

describe('shell admission_class schema (#145)', () => {
  it('keeps the wire vocabulary identical to the classes the queue enforces', () => {
    expect([...SHELL_HEAVY_ADMISSION_CLASSES].sort()).toEqual([...HEAVY_ADMISSION_CLASSES].sort());
  });

  it('accepts a declared heavy class', () => {
    expect(shellCapabilitySchema.parse({ executable: 'pnpm', admission_class: 'verification_heavy' }).admission_class)
      .toBe('verification_heavy');
  });

  it('rejects a class outside the heavy vocabulary', () => {
    expect(shellCapabilitySchema.safeParse({ executable: 'pnpm', admission_class: 'goal_process' }).success).toBe(false);
    expect(shellCapabilitySchema.safeParse({ executable: 'pnpm', admission_class: 'banana' }).success).toBe(false);
  });

  it('keeps the declaration optional', () => {
    expect(shellCapabilitySchema.parse({ executable: 'pnpm' }).admission_class).toBeUndefined();
  });
});

describe('shell heavy admission goal correlation trace (#136)', () => {
  it('propagates bounded goal identity and valid generation while dropping malformed fields', () => {
    const traceProjection = projection();
    const result = {
      admission: { class: 'verification_heavy', state: 'queued', cost: 8 },
    };
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID, traceParent: TRACE_PARENT },
      callId: 'shell-goal-correlated',
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 2,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 10,
      result,
    });
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'shell-malformed-generation',
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-2',
      executionGeneration: 1.5,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 5,
      result,
    });
    recordShellAdmissionTrace({
      projection: traceProjection,
      toolName: 'shell',
      traceContext: { traceId: TRACE_ID },
      callId: 'shell-oversized-goal',
      workspaceId: WORKSPACE_ID,
      goalId: `  ${'g'.repeat(300)}  `,
      executionGeneration: 3,
      isError: false,
      resultCode: 'SUCCESS',
      durationMs: 3,
      result,
    });

    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries).toHaveLength(3);
    expect(entries[0]?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 2,
      toolCallId: 'shell-goal-correlated',
    });
    expect(entries[1]?.context).toMatchObject({
      traceId: TRACE_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-2',
      toolCallId: 'shell-malformed-generation',
    });
    expect(entries[1]?.context).not.toHaveProperty('executionGeneration');
    expect(entries[2]?.context).toMatchObject({
      traceId: TRACE_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'g'.repeat(256),
      executionGeneration: 3,
      toolCallId: 'shell-oversized-goal',
    });
  });

  it('forwards fence-admitted goal identity to shell admission traces without caller-forged generations', async () => {
    const traceProjection = projection();
    const actor: FileActor = { clientId: 'shell-goal-trace-test', clientName: 'shell-goal-trace-test' };
    const inspectWorkspaceFence = vi.fn().mockResolvedValue(ok({ goalId: 'goal-1', leaseGeneration: 2 }));
    const begin = vi.fn().mockResolvedValue(ok({ goalId: 'goal-1', leaseGeneration: 2 }));
    const end = vi.fn().mockResolvedValue(undefined);
    const registry = new ToolRegistry({
      capabilities: {
        async execute(): Promise<ReturnType<typeof ok>> {
          return ok({
            state: 'waiting_resource',
            admission: { class: 'verification_heavy', state: 'queued', cost: 8, position: 1, waitedMs: 40 },
          });
        },
      },
      goalMutationFence: {
        inspectWorkspaceFence,
        begin,
        heartbeat: vi.fn().mockResolvedValue(undefined),
        end,
      },
    } as unknown as McpApplicationServices, actor, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: WORKSPACE_ID, rootPath: '/tmp/project' }),
      profileProvider: (): typeof permissionProfiles.full => permissionProfiles.full,
      traceProjection,
    });

    const response = await registry.invoke('shell', {
      workspaceId: WORKSPACE_ID,
      operation: 'run',
      executable: 'node',
      arguments: ['--version'],
      admission_class: 'verification_heavy',
      // Caller claim is not the record: the fence admitted generation 2.
      goalLease: { goalId: 'goal-1', leaseToken: 'current-token', leaseGeneration: 7 },
    }, { traceId: TRACE_ID, traceParent: TRACE_PARENT });

    expect(response.isError).not.toBe(true);
    const entries = traceProjection.byTraceId(TRACE_ID);
    expect(entries.find((entry) => entry.attributes?.['shell.observation'] === 'heavy_admission')?.context).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
      workspaceId: WORKSPACE_ID,
      goalId: 'goal-1',
      executionGeneration: 2,
    });
    expect(JSON.stringify(entries)).not.toContain('"executionGeneration":7');
    expect(JSON.stringify(entries)).not.toContain('current-token');
  });
});
