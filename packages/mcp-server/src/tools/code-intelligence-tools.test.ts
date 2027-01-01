import { describe, expect, it, vi } from 'vitest';
import { createTraceProjection, err, ok, type Result } from '@unified-mpc/domain';
import {
  DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS,
  ResourceAdmissionController,
  tryAdmitVerificationHeavy,
} from '@unified-mpc/workspace';
import { codeImpactSchema, codeIndexSchema, codeQuerySchema, codeReviewSchema } from './schemas.js';
import { codeIntelligenceTools } from './code-intelligence-tools.js';
import type { CodeImpactInput, CodeImpactOutcome, CodeQueryInput, CodeQueryOutcome, CodeReviewInput, CodeReviewOutcome, McpApplicationServices, McpToolContext } from './tool-types.js';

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
      async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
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

  it('accepts the two navigation kinds only with their own scope', () => {
    expect(parse({ workspaceId, query: 'callers', name: 'run' })).toMatchObject({
      ok: true,
      value: { query: 'callers', name: 'run', limit: 50 },
    });
    expect(parse({ workspaceId, query: 'references', name: 'Base' })).toMatchObject({
      ok: true,
      value: { query: 'references', name: 'Base', limit: 50 },
    });
    expect(parse({ workspaceId, query: 'references' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'references', name: 'Base', filePath: 'src/a.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'heritage', name: 'Base' })).toMatchObject({
      ok: true,
      value: { query: 'heritage', name: 'Base', limit: 50 },
    });
    expect(parse({ workspaceId, query: 'heritage' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'heritage', name: 'Base', targetPath: 'src/a.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'src/b.ts' })).toMatchObject({
      ok: true,
      value: { query: 'dependents', targetPath: 'src/b.ts', limit: 50 },
    });
    expect(parse({ workspaceId, query: 'callers' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'callers', name: 'run', targetPath: 'src/b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'src/b.ts', pathPrefix: 'src/' }).ok).toBe(false);
    // The rule is the store's own `isRepoRelativePath`: an absolute path or a `.`, `..` or
    // empty segment names nothing a generation holds, so it refuses instead of answering
    // empty. A literal backslash and a top-level `C:`-named file are legal on POSIX and the
    // store keeps them verbatim, so refusing those would make a stored file unqueryable.
    expect(parse({ workspaceId, query: 'dependents', targetPath: '/abs/b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'a/../../b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'a\\b.ts' })).toMatchObject({ ok: true });
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'C:\\\\repo\\\\b.ts' })).toMatchObject({ ok: true });
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'C:/src/b.ts' })).toMatchObject({ ok: true });
    expect(parse({ workspaceId, query: 'dependents', targetPath: './src/b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'src/./b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'src//b.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: 'src/b.ts/' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'dependents', targetPath: '   ' }).ok).toBe(false);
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

  it('forwards the navigation scope unchanged to the service', async () => {
    const requests: CodeQueryInput[] = [];
    const report = {
      query: 'dependents' as const,
      generationId: `sha256:${'c'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      dependents: [{ path: 'src/a.ts', specifier: './b.js', resolution: 'heuristic' }],
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'dependents', targetPath: 'src/b.ts', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'dependents', targetPath: 'src/b.ts', limit: 7 },
    ]);
  });

  it('forwards a references request for one identifier', async () => {
    const requests: CodeQueryInput[] = [];
    const report: StructuralQueryReport = {
      query: 'references',
      generationId: `sha256:${'d'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      references: [{ path: 'src/a.ts', startLine: 3, resolution: 'heuristic' }],
      unrecordedPaths: [],
      unrecordedTruncated: false,
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'references', name: 'Base', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'references', name: 'Base', limit: 7 },
    ]);
  });

  it('forwards a heritage request for one type', async () => {
    const requests: CodeQueryInput[] = [];
    const report: StructuralQueryReport = {
      query: 'heritage',
      generationId: `sha256:${'e'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      heritage: [{ path: 'src/a.ts', relation: 'extends', startLine: 2, resolution: 'heuristic' }],
      unrecordedPaths: [],
      unrecordedTruncated: false,
      unresolvedPaths: [],
      unresolvedTruncated: false,
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'heritage', name: 'Base', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'heritage', name: 'Base', limit: 7 },
    ]);
  });

  it('forwards an imports request for one repo-relative file', async () => {
    const requests: CodeQueryInput[] = [];
    const report: StructuralQueryReport = {
      query: 'imports',
      generationId: `sha256:${'a'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      imports: [{ specifier: './b.js', kind: 'static', startLine: 1, resolution: 'heuristic' }],
      importsPresent: true,
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'imports', filePath: 'src/a.ts', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'imports', filePath: 'src/a.ts', limit: 7 },
    ]);
    // The same scope rules as dependents: one own scope, repo-relative, nothing ignored.
    expect(parse({ workspaceId, query: 'imports' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'imports', filePath: '/abs/a.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'imports', filePath: 'src/a.ts', name: 'run' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'symbols', filePath: 'src/a.ts' }).ok).toBe(false);
  });

  it('forwards a skeleton request for one repo-relative file', async () => {
    const requests: CodeQueryInput[] = [];
    const report: StructuralQueryReport = {
      query: 'skeleton',
      generationId: `sha256:${'a'.repeat(64)}`,
      symbols: [{ path: 'src/a.ts', name: 'parse', kind: 'function', startLine: 4 }],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 1,
      unparsedCount: 0,
      languages: [],
      language: 'typescript',
      skeletonPresent: true,
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'skeleton', filePath: 'src/a.ts', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'skeleton', filePath: 'src/a.ts', limit: 7 },
    ]);
    // Same one-own-scope rule as imports: repo-relative file, nothing else.
    expect(parse({ workspaceId, query: 'skeleton' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'skeleton', filePath: '/abs/a.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'skeleton', filePath: 'src/a.ts', name: 'run' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'symbols', filePath: 'src/a.ts' }).ok).toBe(false);
  });

  it('forwards a callees request for one repo-relative file', async () => {
    const requests: CodeQueryInput[] = [];
    const report: StructuralQueryReport = {
      query: 'callees',
      generationId: `sha256:${'a'.repeat(64)}`,
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
      callees: [{ path: 'src/a.ts', callee: 'run', startLine: 4, resolution: 'heuristic' }],
      callsRecorded: true,
      calleesPresent: true,
    };
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(request): Promise<CodeQueryOutcome> {
          requests.push(request);
          return { ok: true, report };
        },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_query test never asks for impact'); },
      },
    }))[0]!;
    const parsed = tool.parse({ workspaceId, query: 'callees', filePath: 'src/a.ts', limit: 7 });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(report));
    expect(requests).toEqual([
      { workspaceId, query: 'callees', filePath: 'src/a.ts', limit: 7 },
    ]);
    // Same one-own-scope rule as imports and skeleton.
    expect(parse({ workspaceId, query: 'callees' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'callees', filePath: '/abs/a.ts' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'callees', filePath: 'src/a.ts', name: 'run' }).ok).toBe(false);
    expect(parse({ workspaceId, query: 'symbols', filePath: 'src/a.ts' }).ok).toBe(false);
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
      codeIntelligence: {
        async query(): Promise<CodeQueryOutcome> { return { ok: true, report }; },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('path test never asks for impact'); },
      },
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

const emptyImpact: CodeImpactOutcome = {
  ok: true,
  report: {
    baseRef: 'refs/heads/main',
    headRef: 'refs/heads/main',
    changeSet: { changes: [], truncated: false },
    impact: {
      basis: 'imports-only',
      targets: [],
      missingPaths: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
    },
  },
};

function impactTool(outcome: CodeImpactOutcome): { tool: ReturnType<typeof codeIntelligenceTools>[number]; seen: () => CodeImpactInput | undefined } {
  let captured: CodeImpactInput | undefined;
  const tool = codeIntelligenceTools(context({
    codeIntelligence: {
      async query(): Promise<CodeQueryOutcome> { throw new Error('code_query is not this test'); },
      async impact(request): Promise<CodeImpactOutcome> {
        captured = request;
        return outcome;
      },
    },
  })).find((candidate) => candidate.name === 'code_impact')!;
  return { tool, seen: () => captured };
}

describe('code_impact schema', () => {
  it('requires a base ref and defaults the shared limit', () => {
    const input = { workspaceId, baseRef: 'refs/heads/main' };
    expect(codeImpactSchema.safeParse(input)).toMatchObject({ success: true, data: { limit: 50 } });
    expect(codeImpactSchema.safeParse({ ...input, ref: 'refs/heads/feature', limit: 10 }).success).toBe(true);
  });

  it('refuses a missing base ref and every bound before store work', () => {
    expect(codeImpactSchema.safeParse({ workspaceId }).success).toBe(false);
    expect(codeImpactSchema.safeParse({ workspaceId, baseRef: '  ' }).success).toBe(false);
    expect(codeImpactSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', limit: 0 }).success).toBe(false);
    expect(codeImpactSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', limit: 501 }).success).toBe(false);
    expect(codeImpactSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', surprise: true }).success).toBe(false);
  });
});

describe('code_impact tool', () => {
  it('refuses the call when the runtime has no structural service', async () => {
    const tool = codeIntelligenceTools(context({}))[1]!;
    expect(tool.name).toBe('code_impact');
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/main' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('forwards the resolved request and returns the report as-is', async () => {
    const { tool, seen } = impactTool(emptyImpact);
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/base', ref: 'refs/heads/main' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(emptyImpact.report));
    expect(seen()).toEqual({
      workspaceId,
      baseRef: 'refs/heads/base',
      ref: 'refs/heads/main',
      limit: 50,
    });
  });

  it('turns a store refusal into the caller-fixable input error', async () => {
    const message = 'no stored structural generation for this identity: index the workspace before querying it';
    const { tool } = impactTool({ ok: false, reason: 'error', message });
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/base' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message },
    });
  });
});

const emptyReview: CodeReviewOutcome = {
  ok: true,
  report: {
    baseRef: 'refs/heads/main',
    headRef: 'refs/heads/main',
    changeSet: { changes: [], truncated: false },
    evidence: {
      targets: [],
      truncated: false,
      missingPaths: [],
      missingTruncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      callsUnrecordedPaths: [],
      callsUnrecordedTruncated: false,
    },
  },
};

function reviewTool(outcome: CodeReviewOutcome): { tool: ReturnType<typeof codeIntelligenceTools>[number]; seen: () => CodeReviewInput | undefined } {
  let captured: CodeReviewInput | undefined;
  const tool = codeIntelligenceTools(context({
    codeIntelligence: {
      async query(): Promise<CodeQueryOutcome> { throw new Error('code_query is not this test'); },
      async impact(): Promise<CodeImpactOutcome> { throw new Error('code_impact is not this test'); },
      async review(request): Promise<CodeReviewOutcome> {
        captured = request;
        return outcome;
      },
    },
  })).find((candidate) => candidate.name === 'code_review_evidence')!;
  return { tool, seen: () => captured };
}

describe('code_review_evidence schema', () => {
  it('requires a base ref and defaults the shared limit', () => {
    const input = { workspaceId, baseRef: 'refs/heads/main' };
    expect(codeReviewSchema.safeParse(input)).toMatchObject({ success: true, data: { limit: 50 } });
    expect(codeReviewSchema.safeParse({ ...input, ref: 'refs/heads/feature', limit: 10 }).success).toBe(true);
  });

  it('refuses a missing base ref and every bound before store work', () => {
    expect(codeReviewSchema.safeParse({ workspaceId }).success).toBe(false);
    expect(codeReviewSchema.safeParse({ workspaceId, baseRef: '  ' }).success).toBe(false);
    expect(codeReviewSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', limit: 0 }).success).toBe(false);
    expect(codeReviewSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', limit: 501 }).success).toBe(false);
    expect(codeReviewSchema.safeParse({ workspaceId, baseRef: 'refs/heads/main', surprise: true }).success).toBe(false);
  });
});

describe('code_review_evidence tool', () => {
  it('refuses the call when the runtime has no review port', async () => {
    const tool = codeIntelligenceTools(context({ codeIntelligence: { async query(): Promise<CodeQueryOutcome> { throw new Error('unused'); }, async impact(): Promise<CodeImpactOutcome> { throw new Error('unused'); } } }))
      .find((candidate) => candidate.name === 'code_review_evidence')!;
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/main' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('forwards the resolved request and returns the report as-is', async () => {
    const { tool, seen } = reviewTool(emptyReview);
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/base', ref: 'refs/heads/main' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toEqual(ok(emptyReview.report));
    expect(seen()).toEqual({
      workspaceId,
      baseRef: 'refs/heads/base',
      ref: 'refs/heads/main',
      limit: 50,
    });
  });

  it('forwards the checkout path when one was resolved', async () => {
    const root = '/repo';
    let captured: CodeReviewInput | undefined;
    const tool = codeIntelligenceTools(context({
      codeIntelligence: {
        async query(): Promise<CodeQueryOutcome> { throw new Error('unused'); },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('unused'); },
        async review(request): Promise<CodeReviewOutcome> { captured = request; return emptyReview; },
      },
      workspaceInfo: {
        info: async (_actor, id) => ok({ id, rootPath: root, realRootPath: root }),
      },
    } as unknown as McpApplicationServices)).find((candidate) => candidate.name === 'code_review_evidence')!;
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/base', path: root });
    if (!parsed.ok) throw new Error(parsed.error.message);
    await tool.execute(parsed.value, new AbortController().signal);
    expect(captured).toMatchObject({ workspaceId, path: root });
  });

  it('turns a store refusal into the caller-fixable input error', async () => {
    const message = 'no stored structural generation for this identity: index the workspace before querying it';
    const { tool } = reviewTool({ ok: false, reason: 'error', message });
    const parsed = tool.parse({ workspaceId, baseRef: 'refs/heads/base' });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message },
    });
  });
});

const indexReport = {
  generationId: `sha256:${'0'.repeat(64)}`,
  ref: 'refs/heads/main',
  commitSha: '0'.repeat(40),
  repositoryId: `repo:v1:${'0'.repeat(16)}`,
  fileCount: 12,
} as const;

function indexTool(options: {
  readonly index?: (input: unknown, signal?: AbortSignal) => Promise<Result<typeof indexReport>>;
  readonly controller?: ResourceAdmissionController;
  readonly root?: string;
}): {
  readonly tool: ReturnType<typeof codeIntelligenceTools>[number];
  readonly indexed: unknown[];
  readonly signals: Array<AbortSignal | undefined>;
} {
  const indexed: unknown[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const tool = codeIntelligenceTools({
    actor: { clientId: 'code-index-test', clientName: 'code-index-test' },
    services: {
      codeIntelligence: {
        async query(): Promise<CodeQueryOutcome> { throw new Error('code_index never queries'); },
        async impact(): Promise<CodeImpactOutcome> { throw new Error('code_index never compares'); },
        ...(options.index === undefined ? {} : {
          async index(input: unknown, signal?: AbortSignal): Promise<Result<typeof indexReport>> {
            indexed.push(input);
            signals.push(signal);
            return options.index!(input, signal);
          },
        }),
      },
      ...(options.root === undefined ? {} : {
        workspaceInfo: {
          info: async (_actor: unknown, id: string): Promise<Result<{ readonly id: string; readonly rootPath: string; readonly realRootPath: string }>> => ok({ id, rootPath: options.root as string, realRootPath: options.root as string }),
        },
      }),
    } as unknown as McpApplicationServices,
    contextEconomy: {},
    ...(options.controller === undefined ? {} : { resourceAdmissionController: options.controller }),
  } as unknown as McpToolContext).find((candidate) => candidate.name === 'code_index')!;
  return { tool, indexed, signals };
}

async function runIndex(
  tool: ReturnType<typeof codeIntelligenceTools>[number],
  input: unknown,
): Promise<Result<unknown>> {
  const parsed = tool.parse(input);
  if (!parsed.ok) return parsed;
  return tool.execute(parsed.value, new AbortController().signal);
}

describe('code_index schema', () => {
  it('takes a workspace and an optional ref, and refuses a limit', () => {
    expect(codeIndexSchema.safeParse({ workspaceId }).success).toBe(true);
    expect(codeIndexSchema.safeParse({ workspaceId, ref: 'refs/heads/main' }).success).toBe(true);
    expect(codeIndexSchema.safeParse({ workspaceId, ref: '  ' }).success).toBe(false);
    // Indexing stores one generation, so a bound has nothing to bound.
    expect(codeIndexSchema.safeParse({ workspaceId, limit: 5 }).success).toBe(false);
  });
});

describe('code_index tool', () => {
  it('refuses the call when the runtime has no indexing port', async () => {
    const { tool } = indexTool({});
    expect(await runIndex(tool, { workspaceId })).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('forwards the resolved request and returns the stored report', async () => {
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport) });
    expect(await runIndex(tool, { workspaceId, ref: 'refs/heads/main' })).toMatchObject({
      ok: true,
      value: indexReport,
    });
    expect(indexed).toEqual([{ workspaceId, ref: 'refs/heads/main' }]);
  });

  it('forwards the caller cancellation signal so a cancel reaches the writer', async () => {
    const { tool, signals } = indexTool({ index: async () => ok(indexReport) });
    const controller = new AbortController();
    const parsed = tool.parse({ workspaceId });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, controller.signal)).toMatchObject({ ok: true });
    expect(signals).toEqual([controller.signal]);
  });

  it('forwards the checkout path when it stays inside the named workspace', async () => {
    const root = '/repo';
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport), root });
    expect(await runIndex(tool, { workspaceId, path: `${root}/checkout` })).toMatchObject({ ok: true });
    expect(indexed).toEqual([{ workspaceId, path: `${root}/checkout` }]);
  });

  it('refuses a path outside the named workspace before indexing', async () => {
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport), root: '/repo' });
    expect(await runIndex(tool, { workspaceId, path: '/elsewhere/checkout' })).toMatchObject({
      ok: false,
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    });
    expect(indexed).toHaveLength(0);
  });

  it('refuses with RESOURCE_PRESSURE and writes nothing while a heavy slot is held', async () => {
    const controller = new ResourceAdmissionController(DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS);
    const gate = tryAdmitVerificationHeavy(controller, { operationId: 'gate', workspaceId, cost: 8 });
    expect(gate.admitted).toBe(true);
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport), controller });
    expect(await runIndex(tool, { workspaceId })).toMatchObject({
      ok: false,
      error: { code: 'RESOURCE_PRESSURE', recoverable: true },
    });
    expect(indexed).toHaveLength(0);
  });

  it('releases the lease on success and on a store refusal', async () => {
    const controller = new ResourceAdmissionController(DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS);
    const winner = indexTool({ index: async () => ok(indexReport), controller });
    expect((await runIndex(winner.tool, { workspaceId })).ok).toBe(true);
    expect(controller.snapshot().activeOperations).toBe(0);

    const failure = { code: 'INVALID_INPUT' as const, message: 'worktree is dirty', recoverable: false };
    const refused = indexTool({ index: async () => err(failure), controller });
    expect(await runIndex(refused.tool, { workspaceId })).toMatchObject({ ok: false, error: failure });
    // A leaked lease would keep the only heavy slot for the process lifetime.
    expect(controller.snapshot().activeOperations).toBe(0);
  });

  it('carries the invocation trace id into its resource admission request and indexing port', async () => {
    const controller = new ResourceAdmissionController(DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS);
    const acquire = vi.spyOn(controller, 'tryAcquire');
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport), controller });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parsed = tool.parse({ workspaceId });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(await tool.execute(parsed.value, new AbortController().signal, undefined, undefined, {
      traceContext: { traceId },
    })).toMatchObject({ ok: true });
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({
      resourceClass: 'rag_indexing',
      traceId,
    }));
    expect(indexed).toEqual([{ workspaceId, traceId }]);
  });

  it('drops malformed and absent trace ids from code_index admission and indexing', async () => {
    const controller = new ResourceAdmissionController(DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS);
    const acquire = vi.spyOn(controller, 'tryAcquire');
    const { tool, indexed } = indexTool({ index: async () => ok(indexReport), controller });
    const parsed = tool.parse({ workspaceId });
    if (!parsed.ok) throw new Error(parsed.error.message);
    const signal = new AbortController().signal;

    expect(await tool.execute(parsed.value, signal, undefined, undefined, {
      traceContext: { traceId: 'not-a-trace-id' },
    })).toMatchObject({ ok: true });
    expect(await tool.execute(parsed.value, signal)).toMatchObject({ ok: true });

    expect(acquire.mock.calls.map(([request]) => request.traceId)).toEqual([undefined, undefined]);
    expect(indexed).toEqual([{ workspaceId }, { workspaceId }]);
  });

  it('records bounded admission trace for admitted and rejected code_index decisions', async () => {
    const controller = new ResourceAdmissionController(DEFAULT_PROCESS_RESOURCE_ADMISSION_LIMITS);
    const traceProjection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const traceId = 'e'.repeat(32);
    const { tool } = indexTool({ index: async () => ok(indexReport), controller });
    const parsed = tool.parse({ workspaceId });
    if (!parsed.ok) throw new Error(parsed.error.message);
    const executionContext = {
      traceContext: { traceId },
      callId: 'call-code-index',
      traceProjection,
      goalId: 'goal-code-index',
      executionGeneration: 2,
    };
    expect(await tool.execute(parsed.value, new AbortController().signal, undefined, undefined, executionContext)).toMatchObject({ ok: true });

    const gate = tryAdmitVerificationHeavy(controller, { operationId: 'gate', workspaceId, cost: 8 });
    expect(gate.admitted).toBe(true);
    expect(await tool.execute(parsed.value, new AbortController().signal, undefined, undefined, {
      ...executionContext,
      callId: 'call-code-index-rejected',
    })).toMatchObject({ ok: false, error: { code: 'RESOURCE_PRESSURE', recoverable: true } });

    const entries = traceProjection.byTraceId(traceId);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      context: {
        traceId,
        workspaceId,
        goalId: 'goal-code-index',
        executionGeneration: 2,
        toolCallId: 'call-code-index',
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'code_index',
        'resource.outcome': 'admitted',
        'resource.class': 'rag_indexing',
        'resource.cost': 8,
      },
    });
    expect(entries[1]).toMatchObject({
      context: { traceId, workspaceId, toolCallId: 'call-code-index-rejected' },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'code_index',
        'resource.outcome': 'rejected',
        'resource.code': 'RESOURCE_PRESSURE',
      },
    });
    expect(entries[1]?.attributes).not.toHaveProperty('resource.class');
  });
});
