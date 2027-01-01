import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ok } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import { UpgradeRuntimeService } from './upgrade-runtime.js';
import { UPGRADE_TOOL_CATALOG } from './upgrade-catalog.js';
import type { McpApplicationServices } from './tools/tool-types.js';

const actor: FileActor = { clientId: 'readiness-test', clientName: 'readiness-test' };

describe('upgrade runtime readiness facades', () => {
  it('does not turn a missing native log provider into ready event-log context', async () => {
    // This host has no provider, exercising the real backend's unavailable
    // result without relying on utilities installed on the test machine.
    const runtime = new UpgradeRuntimeService({ platform: 'freebsd' }, actor);
    await expect(runtime.execute('event_log_context', {})).resolves.toMatchObject({
      ok: true,
      value: { tool: 'event_log_context', status: 'optional', available: false, ready: false, executed: false,
        eventLog: { reason: 'portable_log_provider_missing' } },
    });
  });

  it('honors an injected portable event-log runner instead of querying the test host', async () => {
    const services = {
      platform: 'linux',
      eventLogRuntimeOptions: {
        portableRunner: async () => ok(JSON.stringify({
          MESSAGE: 'injected-contract-event',
          SYSLOG_IDENTIFIER: 'unified-mpc-test',
        })),
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    await expect(runtime.execute('event_log_context', { max_events: 1 })).resolves.toMatchObject({
      ok: true,
      value: {
        eventLog: {
          backend: 'linux-native-log',
          count: 1,
          events: [{ message: 'injected-contract-event' }],
        },
      },
    });
  });

  it('uses the composition-root platform instead of the runner host for Windows-only diagnostics', async () => {
    const runtime = new UpgradeRuntimeService({ platform: 'linux' }, actor);
    await expect(runtime.execute('windows_environment', {})).resolves.toMatchObject({
      ok: true,
      value: { tool: 'windows_environment', status: 'unsupported', available: false, ready: false },
    });
    await expect(runtime.execute('registry_context', {})).resolves.toMatchObject({
      ok: true,
      value: { tool: 'registry_context', status: 'unsupported', available: false, ready: false },
    });
    await expect(runtime.execute('office_outlook', { action: 'list_messages' })).resolves.toMatchObject({
      ok: true,
      value: { tool: 'office_outlook', status: 'unsupported', available: false, ready: false },
    });
  });

  it('requires every advertised ready upgrade tool to have an explicit runtime implementation case', () => {
    const source = readFileSync(new URL('./upgrade-runtime.ts', import.meta.url), 'utf8');
    const explicitCases = new Set([...source.matchAll(/case '([^']+)'/g)].map((match) => match[1]));
    const missingReadyCases = UPGRADE_TOOL_CATALOG
      .filter((entry) => (entry.availability ?? 'ready') === 'ready')
      .map((entry) => entry.name)
      .filter((name) => !explicitCases.has(name))
      .sort();
    expect(missingReadyCases).toEqual([]);
  });

  it('reconciles the index entries embedded in affected_modules before reporting freshness (#139)', async () => {
    const calls: string[] = [];
    const services = {
      git: {
        async status() { return ok({ entries: [{ path: 'packages/app/src/a.ts', kind: 'modified', indexStatus: ' ', worktreeStatus: 'M' }] }); },
      },
      workspaceIndex: {
        async readSnapshot() { calls.push('readSnapshot'); return ok({ entries: [{ relativePath: 'packages/app/src/a.ts', kind: 'file', language: 'typescript', isTest: false, symbols: ['a'], functions: [], classes: [], interfaces: [], imports: [], exports: [] }] }); },
        async status() { calls.push('status'); return ok({ indexed: true, snapshot: null, watcher: null, generation: 'gen-1', freshness: 'watching_clean', stale: false }); },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    const result = await runtime.execute('affected_modules', { workspaceId: 'ws' });
    expect(result).toMatchObject({ ok: true, value: { modules: ['packages'], index: { freshness: 'watching_clean', stale: false, snapshot: { entries: [{ relativePath: 'packages/app/src/a.ts' }] } } } });
    // Reconcile first, then report the freshness of the repaired snapshot.
    expect(calls).toEqual(['readSnapshot', 'status']);
  });

  it('dispatches Git insight facades to the real Git service', async () => {
    const calls: string[] = [];
    const services = {
      git: {
        async status() { calls.push('status'); return ok({ entries: [{ path: 'packages/app/src/a.ts', kind: 'modified', indexStatus: ' ', worktreeStatus: 'M' }] }); },
        async diff() { calls.push('diff'); return ok({ patch: 'diff --git a/a b/a', truncated: false }); },
        async log() { calls.push('log'); return ok({ commits: [{ hash: 'abc', subject: 'change' }], truncated: false }); },
        async run() { calls.push('run'); return ok({ exitCode: 0, stdout: 'blame-output', stderr: '' }); },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    await expect(runtime.execute('review_changes', { workspaceId: 'ws' })).resolves.toMatchObject({ ok: true, value: { executed: true, status: 'ready' } });
    await expect(runtime.execute('affected_modules', { workspaceId: 'ws' })).resolves.toMatchObject({ ok: true, value: { executed: true, modules: ['packages'] } });
    await expect(runtime.execute('git_history_context', { workspaceId: 'ws' })).resolves.toMatchObject({ ok: true, value: { executed: true } });
    await expect(runtime.execute('git_blame_context', { workspaceId: 'ws', path: 'a.ts' })).resolves.toMatchObject({ ok: true, value: { executed: true, path: 'a.ts' } });
    expect(calls).toEqual(['status', 'diff', 'log', 'status', 'log', 'run']);
  });

  it('forwards bounded invocation trace ids into Git insight facades (#136)', async () => {
    const traceIds: Array<string | undefined> = [];
    const services = {
      git: {
        async status(_actor: unknown, _workspaceId: string, _signal: unknown, traceId?: string) {
          traceIds.push(traceId);
          return ok({ entries: [{ path: 'packages/app/src/a.ts', kind: 'modified', indexStatus: ' ', worktreeStatus: 'M' }] });
        },
        async diff(_actor: unknown, _workspaceId: string, _request: unknown, _signal: unknown, traceId?: string) {
          traceIds.push(traceId);
          return ok({ patch: 'diff --git a/a b/a', truncated: false });
        },
        async log(_actor: unknown, _workspaceId: string, _request: unknown, _signal: unknown, traceId?: string) {
          traceIds.push(traceId);
          return ok({ commits: [{ hash: 'abc', subject: 'change' }], truncated: false });
        },
        async run(_actor: unknown, request: { traceId?: string }) {
          traceIds.push(request.traceId);
          return ok({ exitCode: 0, stdout: 'blame-output', stderr: '' });
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const context = { traceContext: { traceId } };
    const malformed = { traceContext: { traceId: 'not-a-trace-id' } };

    await expect(runtime.execute('review_changes', { workspaceId: 'ws' }, undefined, undefined, context)).resolves.toMatchObject({ ok: true });
    await expect(runtime.execute('git_history_context', { workspaceId: 'ws' }, undefined, undefined, malformed)).resolves.toMatchObject({ ok: true });
    await expect(runtime.execute('git_blame_context', { workspaceId: 'ws', path: 'a.ts' })).resolves.toMatchObject({ ok: true });
    expect(traceIds).toEqual([traceId, traceId, traceId, undefined, undefined]);
  });

  it('discovers tests through the real workspace index and previews/runs the project test command', async () => {
    const calls: string[] = [];
    const traceIds: Array<string | undefined> = [];
    const services = {
      workspaceIndex: {
        async readSnapshot() {
          calls.push('index');
          return ok({ entries: [
            { relativePath: 'src/a.ts', kind: 'file', language: 'typescript', isTest: false, symbols: [], functions: [], classes: [], interfaces: [], imports: [], exports: [] },
            { relativePath: 'src/a.test.ts', kind: 'file', language: 'typescript', isTest: true, symbols: ['works'], functions: [], classes: [], interfaces: [], imports: [], exports: [] },
          ] });
        },
      },
      process: {
        async previewProjectCommand() { calls.push('preview'); return ok({ executable: 'pnpm.cmd', args: ['test'] }); },
        async startProjectCommand(_actor: unknown, _workspaceId: string, _kind: string, _signal: unknown, _userConfirmed: unknown, _approved: unknown, _authorization: unknown, traceId?: string) {
          calls.push('start');
          traceIds.push(traceId);
          return ok({ processId: 'p1', executable: 'pnpm.cmd', args: ['test'], cwd: 'E:\\repo', state: 'running', startedAt: new Date(0).toISOString() });
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    await expect(runtime.execute('discover_tests', { workspaceId: 'ws' })).resolves.toMatchObject({ ok: true, value: { executed: true, tests: [{ path: 'src/a.test.ts' }] } });
    await expect(runtime.execute('run_affected_tests', { workspaceId: 'ws' })).resolves.toMatchObject({ ok: true, value: { executed: true, dryRun: true, started: false } });
    await expect(runtime.execute('run_affected_tests', { workspaceId: 'ws', dryRun: false, userConfirmed: true }, undefined, undefined, { traceContext: { traceId } }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, started: true, process: { processId: 'p1' } } });
    expect(calls).toEqual(['index', 'preview', 'preview', 'start']);
    expect(traceIds).toEqual([traceId]);
  });

  it('forwards the execution trace id into benchmark_run managed process starts (#136)', async () => {
    const traceIds: Array<string | undefined> = [];
    const services = {
      file: {
        async readFile() { return ok({ content: JSON.stringify({ scripts: { benchmark: 'vitest bench' } }) }); },
      },
      process: {
        async start(_actor: unknown, _workspaceId: string, _request: unknown, _signal: unknown, _authorization: unknown, traceId?: string) {
          traceIds.push(traceId);
          return ok({ processId: 'p1', executable: 'npm', args: ['run', 'benchmark'], cwd: '/repo', state: 'running', startedAt: new Date(0).toISOString() });
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    await expect(runtime.execute('benchmark_run', { workspaceId: 'ws', dryRun: false }, undefined, undefined, { traceContext: { traceId } }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, started: true, process: { processId: 'p1' } } });
    await expect(runtime.execute('benchmark_run', { workspaceId: 'ws', dryRun: false }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, started: true } });
    expect(traceIds).toEqual([traceId, undefined]);
  });

  it('dispatches skill discovery and loading to the real extensions service', async () => {
    const calls: string[] = [];
    const services = {
      extensions: {
        async listSkills(input: unknown) { calls.push(`list:${JSON.stringify(input)}`); return ok({ skills: [{ id: 'skill-1', name: 'Smoke Skill', source: 'workspace' }] }); },
        async readSkill(input: unknown) { calls.push(`read:${JSON.stringify(input)}`); return ok({ id: 'skill-1', content: '# Smoke Skill', source: 'workspace' }); },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    await expect(runtime.execute('skill_match', { query: 'smoke', source: 'workspace' })).resolves.toMatchObject({
      ok: true,
      value: { tool: 'skill_match', status: 'ready', executed: true, skills: [{ id: 'skill-1' }] },
    });
    await expect(runtime.execute('skill_load', { skillId: 'skill-1' })).resolves.toMatchObject({
      ok: true,
      value: { tool: 'skill_load', status: 'ready', executed: true, skill: { id: 'skill-1' } },
    });
    expect(calls).toEqual([
      'list:{"query":"smoke","source":"workspace"}',
      'read:{"skillId":"skill-1"}',
    ]);
  });

  it('bounds skill_match to a shortlist and reports the truncation', async () => {
    const catalog = Array.from({ length: 60 }, (_, index) => ({
      id: `skill-${index}`,
      name: `Skill ${index}`,
      description: `Use when the user asks about capability ${index}. `.repeat(10),
      source: 'workspace',
      trustTier: 'trusted',
      rootPath: '/root',
      skillPath: `/root/skill-${index}/SKILL.md`,
    }));
    const services = {
      extensions: { async listSkills() { return ok({ skills: catalog }); } },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    const listed = await runtime.execute('skill_match', { query: 'skill', limit: 3 });
    if (!listed.ok) throw new Error('expected a match listing');
    const limited = listed.value as { total: number; returned: number; truncated: boolean; hint: string; skills: Record<string, unknown>[] };
    expect(limited).toMatchObject({ total: 60, returned: 3, truncated: true });
    expect(limited.hint).toContain('showing 3 of 60 matches');
    expect(limited.skills).toHaveLength(3);
    expect(limited.skills[0]).toMatchObject({ id: 'skill-0', descriptionTruncated: true });
    expect(Object.keys(limited.skills[0] ?? {}).sort()).toEqual(['description', 'descriptionTruncated', 'id', 'name', 'source', 'trustTier']);
    expect(JSON.stringify(limited.skills)).not.toContain('/root/skill-0/SKILL.md');

    // No limit is a shortlist too: the advertised default is 10 rows.
    const byDefault = await runtime.execute('skill_match', { query: 'skill' });
    expect(byDefault).toMatchObject({ ok: true, value: { total: 60, returned: 10, truncated: true } });

    // The cap is 50, so 500 returns a full shortlist that still says it clipped.
    const capped = await runtime.execute('skill_match', { query: 'skill', limit: 500 });
    expect(capped).toMatchObject({ ok: true, value: { total: 60, returned: 50, truncated: true } });

    // A limit that matches the catalog exactly is not truncation.
    const smallCatalog = catalog.slice(0, 10);
    const exact = await new UpgradeRuntimeService({
      extensions: { async listSkills() { return ok({ skills: smallCatalog }); } },
    } as unknown as McpApplicationServices, actor).execute('skill_match', { query: 'skill', limit: 10 });
    expect(exact).toMatchObject({ ok: true, value: { total: 10, returned: 10, truncated: false } });
    expect((exact as { value: { hint: string } }).value.hint).toContain('skills_read');
    expect((exact as { value: { hint: string } }).value.hint).toContain('detail=full');
  });

  it('pins browser and visual facades to the caller-selected DOM/CDP tab', async () => {
    const calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
    const services = {
      capabilities: {
        async execute(tool: string, input: unknown) {
          const record = input as Record<string, unknown>;
          calls.push({ tool, input: record });
          if (record.action === 'status') return ok({ ready: true, port: 9222 });
          if (record.action === 'list_tabs') return ok({ tabs: [{ id: 'tab-1', title: 'App', url: 'http://localhost' }] });
          if (record.action === 'query') return ok({ ok: true, tag: 'BODY', text: 'hello', frame: { x: 0, y: 0, width: 100, height: 100 } });
          if (record.action === 'screenshot') return ok({ format: 'png', data_base64: 'aGVsbG8=' });
          return ok({});
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    await expect(runtime.execute('inspect_web_app', { tab_id: 'tab-1' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, status: 'ready' } });
    await expect(runtime.execute('capture_ui_state', { tab_id: 'tab-1' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true } });
    await expect(runtime.execute('capture_screenshot', { tab_id: 'tab-1' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true } });
    await expect(runtime.execute('dom_snapshot', { tab_id: 'tab-1' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true } });

    const pageCalls = calls.filter((call) => ['query', 'screenshot'].includes(String(call.input.action)));
    expect(pageCalls.length).toBeGreaterThan(0);
    expect(pageCalls.every((call) => call.input.tab_id === 'tab-1')).toBe(true);

    const callCountBeforeMissingTarget = calls.length;
    await expect(runtime.execute('inspect_web_app', {}))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('tab_id') } });
    await expect(runtime.execute('capture_screenshot', {}))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('tab_id') } });
    const missingTargetCalls = calls.slice(callCountBeforeMissingTarget);
    expect(missingTargetCalls.some((call) => ['query', 'screenshot'].includes(String(call.input.action)))).toBe(false);
  });

  it('reports a stopped managed browser as start-required without making doomed page calls', async () => {
    const calls: string[] = [];
    const services = {
      capabilities: {
        async execute(_tool: string, input: unknown) {
          const action = String((input as { action?: unknown }).action ?? '');
          calls.push(action);
          if (action === 'status') return ok({ ready: false, browserRunning: false, debugPort: 9222 });
          throw new Error(`Unexpected browser action while stopped: ${action}`);
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    await expect(runtime.execute('browser_debug_context', { tab_id: 'tab-1' })).resolves.toMatchObject({
      ok: true,
      value: {
        tool: 'browser_debug_context',
        status: 'needs_setup',
        readinessReason: 'runtime_not_ready',
        deliveryState: 'operational',
        available: true,
        ready: false,
        executed: false,
        requirements: [expect.stringContaining('managed browser')],
      },
    });
    expect(calls).toEqual(['status']);
  });

  it('does not fake browser console/network history when the backend has no retained event stream', async () => {
    const services = {
      capabilities: {
        async execute(_tool: string, input: unknown) {
          return ok({ ready: (input as { action?: string }).action === 'status' });
        },
      },
    } as unknown as McpApplicationServices;
    const runtime = new UpgradeRuntimeService(services, actor);

    for (const tool of ['network_context', 'console_context'] as const) {
      await expect(runtime.execute(tool, {})).resolves.toMatchObject({
        ok: true,
        value: { status: 'needs_setup', available: false, ready: false, executed: false, requirements: expect.any(Array) },
      });
    }
  });

  it('performs deterministic decoded screenshot artifact comparison instead of returning metadata-only success', async () => {
    const runtime = new UpgradeRuntimeService({}, actor);
    await expect(runtime.execute('compare_screenshot', { baseline_base64: 'c2FtZQ==', actual_base64: 'c2FtZQ==' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, equal: true, baseline: { sha256: expect.any(String), bytes: 4 } } });
    await expect(runtime.execute('compare_screenshot', { baseline_base64: 'bGVmdA==', actual_base64: 'cmlnaHQ=' }))
      .resolves.toMatchObject({ ok: true, value: { executed: true, equal: false } });
    await expect(runtime.execute('compare_screenshot', { baseline_base64: 'not-base64', actual_base64: 'c2FtZQ==' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('canonical base64') } });
  });
});
