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
      expect.stringMatching(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`)),
    );
  });

  it('forwards a bounded traceparent into codex_status and codex_run', async () => {
    const status = vi.fn(async () => ok({ installed: true, capabilities: ['exec'] }));
    const run = vi.fn(async () => ok({ codexTaskId: 'codex-1', processId: 'process-1' }));
    const context = {
      actor: { clientId: 'client-a', clientName: 'ChatGPT' },
      services: { codex: { status, run } },
    } as unknown as McpToolContext;
    const statusTool = codexTools(context).find((candidate) => candidate.name === 'codex_status');
    const runTool = codexTools(context).find((candidate) => candidate.name === 'codex_run');
    if (statusTool === undefined || runTool === undefined) throw new Error('missing Codex tools');
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const executionContext = { traceContext: { traceId, traceParent: traceparent }, callId: 'call-codex' };
    const signal = new AbortController().signal;

    await statusTool.execute({}, signal, undefined, undefined, executionContext);
    await statusTool.execute({}, signal, undefined, undefined, {
      traceContext: { traceId: 'not-a-trace-id', traceParent: 'not-a-traceparent' },
    });
    await runTool.execute({
      workspaceId: 'workspace-a',
      instruction: 'Inspect only.',
      userConfirmed: true,
    }, signal, undefined, undefined, executionContext);

    expect(status).toHaveBeenNthCalledWith(1, expect.anything(), traceparent);
    expect(status).toHaveBeenNthCalledWith(2, expect.anything(), undefined);
    expect(run).toHaveBeenCalledWith(
      expect.anything(),
      'workspace-a',
      'Inspect only.',
      expect.any(AbortSignal),
      true,
      undefined,
      undefined,
      traceId,
      traceparent,
    );
  });

  it('drops malformed and absent trace ids before CodexService.run', async () => {
    const run = vi.fn(async () => ok({ codexTaskId: 'codex-1', processId: 'process-1' }));
    const tool = codexTools({
      actor: { clientId: 'client-a', clientName: 'ChatGPT' },
      services: { codex: { run } },
    } as unknown as McpToolContext).find((candidate) => candidate.name === 'codex_run');
    if (tool === undefined) throw new Error('missing codex_run');
    const input = { workspaceId: 'workspace-a', instruction: 'Inspect only.', userConfirmed: true };
    const signal = new AbortController().signal;

    await tool.execute(input, signal, undefined, undefined, { traceContext: { traceId: 'not-a-trace-id' } });
    await tool.execute(input, signal);

    expect(run).toHaveBeenCalledTimes(2);
    for (const call of run.mock.calls) {
      expect(call[7]).toBeUndefined();
      expect(call[8]).toBeUndefined();
    }
  });
});
