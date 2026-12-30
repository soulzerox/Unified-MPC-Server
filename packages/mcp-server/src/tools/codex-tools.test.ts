import { describe, expect, it, vi } from 'vitest';
import { ok } from '@unified-mpc/domain';
import { codexTools } from './codex-tools.js';
import type { McpToolContext } from './tool-types.js';

describe('codex_run tracing', () => {
  it('forwards the bounded invoking trace id into CodexService.run', async () => {
    const run = vi.fn(async () => ok({ codexTaskId: 'codex-1', processId: 'process-1' }));
    const tool = codexTools({
      actor: { clientId: 'client-a', clientName: 'ChatGPT' },
      services: { codex: { run } },
    } as unknown as McpToolContext).find((candidate) => candidate.name === 'codex_run');
    if (tool === undefined) throw new Error('missing codex_run');

    const traceId = '4'.repeat(32);
    const result = await tool.execute({
      workspaceId: 'workspace-a',
      instruction: 'Inspect only.',
      userConfirmed: true,
    }, new AbortController().signal, undefined, undefined, {
      traceContext: { traceId },
      callId: 'call-codex',
    });

    expect(result).toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledWith(
      expect.anything(),
      'workspace-a',
      'Inspect only.',
      expect.any(AbortSignal),
      true,
      undefined,
      undefined,
      traceId,
    );
  });
});
