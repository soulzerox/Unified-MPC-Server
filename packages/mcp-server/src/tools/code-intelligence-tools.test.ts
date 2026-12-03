import { describe, expect, it } from 'vitest';
import { err, ok, type Result } from '@unified-mpc/domain';
import { codeQuerySchema } from './schemas.js';
import { codeIntelligenceTools } from './code-intelligence-tools.js';
import type { CodeQueryInput, CodeQueryOutcome, McpApplicationServices, McpToolContext } from './tool-types.js';

const workspaceId = 'workspace-1';

function context(services: McpApplicationServices): McpToolContext {
  return {
    actor: { clientId: 'code-query-test', clientName: 'code-query-test' },
    services,
    contextEconomy: {},
  } as unknown as McpToolContext;
}

function parse(input: unknown): Result<unknown> {
  return codeQuerySchema.safeParse(input).success
    ? ok(codeQuerySchema.safeParse(input).data)
    : err({ code: 'INVALID_INPUT', message: 'invalid', recoverable: false });
}

async function execute(input: unknown, outcome: CodeQueryOutcome): Promise<Result<unknown>> {
  let seen: CodeQueryInput | undefined;
  const service = codeIntelligenceTools(context({
    codeIntelligence: {
      async query(request): Promise<CodeQueryOutcome> {
        seen = request;
        return outcome;
      },
    },
  }))[0]!;
  const parsed = service.parse(input);
  if (!parsed.ok) return parsed;
  const result = await service.execute(parsed.value, new AbortController().signal);
  expect(seen?.limit).toBe(50);
  return result;
}

describe('code_query schema', () => {
  it('defaults limit to the shared CLI default and accepts both query kinds', () => {
    expect(parse({ workspaceId, query: 'summary' })).toMatchObject({ ok: true, value: { limit: 50 } });
    expect(parse({ workspaceId, query: 'symbols', name: 'parse' })).toMatchObject({ ok: true, value: { limit: 50 } });
  });

  it('refuses every bound and mismatch before store work', () => {
    expect(parse({ workspaceId, query: 'summary', limit: 0 }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'summary', limit: 501 }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'summary', limit: 1.5 }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'files' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'summary', name: 'parse' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'summary', surprise: true }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'summary', limit: 500 }).ok).toBe(true);
  });
});

describe('code_query tool', () => {
  it('refuses the call when the runtime has no structural service', async () => {
    const tool = codeIntelligenceTools(context({}))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'summary' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('turns no-generation into an instruction and passes a store error through', async () => {
    const missing = await execute({ workspaceId, query: 'summary' }, {
      ok: false,
      reason: 'no-generation',
      message: 'no stored structural generation for refs/heads/main',
    });
    expect(missing).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (missing.ok) throw new Error('unreachable');
    expect(missing.error.message).toContain('code index');

    const failed = await execute({ workspaceId, query: 'summary' }, {
      ok: false,
      reason: 'error',
      message: 'disk gone',
    });
    expect(failed).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'disk gone' } });
  });

  it('returns the stored report as-is', async () => {
    const report = {
      query: 'symbols' as const,
      generationId: `sha256:${'a'.repeat(64)}`,
      symbols: [{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 1 }],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 1,
      unparsedCount: 0,
      languages: [],
    };
    expect(await execute({ workspaceId, query: 'symbols', name: 'parse' }, { ok: true, report })).toEqual(ok(report));
  });

  it.runIf(process.platform !== 'win32')('refuses a path that leaves the named workspace and accepts one inside it', async () => {
    const root = '/srv/repos/alpha';
    const other = '/srv/repos/beta';
    const report = {
      query: 'summary' as const,
      generationId: `sha256:${'b'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
    };
    const services: McpApplicationServices = {
      codeIntelligence: { async query(): Promise<CodeQueryOutcome> { return { ok: true, report }; } },
      workspaceInfo: {
        info: async (_actor, id) => ok({ id, rootPath: id === 'workspace-1' ? root : other, realRootPath: id === 'workspace-1' ? root : other }),
        list: async () => ok([
          { id: 'workspace-1', rootPath: root, realRootPath: root },
          { id: 'workspace-2', rootPath: other, realRootPath: other },
        ]),
      },
    } as unknown as McpApplicationServices;
    const tool = codeIntelligenceTools(context(services))[0]!;

    async function run(input: unknown): Promise<Result<unknown>> {
      const parsed = tool.parse(input);
      if (!parsed.ok) return parsed;
      return tool.execute(parsed.value, new AbortController().signal);
    }

    expect(await run({ workspaceId, query: 'summary', path: `${other}/src/a.ts` })).toMatchObject({
      ok: false,
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    });
    expect(await run({ workspaceId, query: 'summary', path: `${root}/src/a.ts` })).toMatchObject({ ok: true });
    expect(await run({ query: 'summary', path: `${other}/src/a.ts` })).toMatchObject({ ok: true });
    expect(await run({ query: 'summary', path: '/elsewhere/a.ts' })).toMatchObject({
      ok: false,
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    });
    // A foreign host syntax is not a host-absolute path, so it cannot select a workspace.
    expect(await run({ query: 'summary', path: 'C:\\repos\\alpha\\src\\a.ts' })).toMatchObject({
      ok: false,
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    });
    // A relative path would resolve against the server cwd, so it is refused outright.
    const relative = await run({ workspaceId, query: 'summary', path: '../beta/src/a.ts' });
    expect(relative).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (relative.ok) throw new Error('unreachable');
    expect(relative.error.message).toContain('absolute host path');
  });
});
