import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTraceProjection, ok, type Result } from '@unified-mpc/domain';
import { ResourceAdmissionController } from '@unified-mpc/workspace';
import { LspRuntimeService } from './lsp-runtime.js';
import type { McpApplicationServices } from './tools/tool-types.js';

const actor = { clientId: 'test-client', clientName: 'test' };

function servicesWithRoot(root: string): McpApplicationServices {
  return {
    workspaceInfo: { info: async () => ok({ id: 'ws-1', realRootPath: root, rootPath: root }) },
  } as unknown as McpApplicationServices;
}

describe('LspRuntimeService', () => {
  it('reports the missing configuration truthfully before spawning anything', async () => {
    let spawns = 0;
    const runtime = new LspRuntimeService(servicesWithRoot('C:\\ws'), actor, {
      environment: {},
      spawner: (): ReturnType<typeof ok> => { spawns += 1; return ok({ kill: () => undefined } as never); },
    });
    await expect(runtime.diagnostics({ workspaceId: 'ws-1', files: ['src/a.ts'] })).resolves.toMatchObject({
      ok: true, value: { tool: 'lsp_diagnostics', status: 'needs_setup', available: false, ready: false, executed: false },
    });
    expect(spawns).toBe(0);
  });

  it('does not consume LSP admission for an unconfigured language server', async () => {
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { lsp_process: 8 },
    });
    const runtime = new LspRuntimeService(servicesWithRoot('C:\\ws'), actor, {
      environment: {},
      resourceAdmissionController: controller,
      resourceAdmissionSessionId: 'session-a',
      lspProcessAdmissionCost: 8,
    });

    await expect(runtime.diagnostics({ workspaceId: 'ws-1', files: ['src/a.ts'] })).resolves.toMatchObject({
      ok: true, value: { status: 'needs_setup', executed: false },
    });
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0, rejected: 0 });
  });

  it('rejects lexical workspace escapes before spawning a language server', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    const outside = path.join(root, '..', 'outside.ts');
    await writeFile(outside, 'export const outside = true;\n', 'utf8');
    let spawns = 0;
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, 'unused-server.mjs']) },
      spawner: (): ReturnType<typeof ok> => { spawns += 1; return ok({ kill: () => undefined } as never); },
    });
    await expect(runtime.diagnostics({ workspaceId: 'ws-1', files: [path.join('..', 'outside.ts')] })).resolves.toMatchObject({
      ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    });
    expect(spawns).toBe(0);
  });

  it('collects published diagnostics from a configured language server', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');

    const fakeServer = await createFakeServer();
    try {
      const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
        environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
        timeoutMs: 10_000,
      });
      const result = await runtime.diagnostics({ workspaceId: 'ws-1', files: ['a.ts'] });
      expect(result).toMatchObject({ ok: true, value: {
        tool: 'lsp_diagnostics', available: true, language: 'typescript',
        diagnostics: [expect.objectContaining({ count: 1, entries: [expect.objectContaining({ message: 'fake ไทย TS1234' })] })],
      } });
    } finally {
      // The fake server exits on shutdown; nothing to clean up.
    }
  });

  it('holds LSP capacity for the live process and releases it after cancellation', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');
    const fakeServer = await createFakeServer();
    const controller = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
      resourceClassCost: { lsp_process: 8 },
    });
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
      timeoutMs: 10_000,
      resourceAdmissionController: controller,
      resourceAdmissionSessionId: 'session-a',
      lspProcessAdmissionCost: 8,
    });
    const cancellation = new AbortController();

    const pending = runtime.renamePlan(
      { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'stall' },
      cancellation.signal,
    );
    for (let attempt = 0; attempt < 50 && controller.snapshot().activeOperations === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(controller.snapshot()).toMatchObject({
      activeCost: 8,
      activeOperations: 1,
      activeCostByClass: { lsp_process: 8 },
      activeCostByWorkspace: { 'ws-1': 8 },
      activeCostBySession: { 'session-a': 8 },
    });

    cancellation.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT', recoverable: true } });
    for (let attempt = 0; attempt < 50 && controller.snapshot().activeOperations > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(controller.snapshot()).toMatchObject({ activeCost: 0, activeOperations: 0 });
  });

  it('returns an approval-gated rename plan without applying it', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');
    const fakeServer = await createFakeServer();
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
      timeoutMs: 10_000,
    });
    const result = await runtime.renamePlan({ workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' });
    expect(result).toMatchObject({ ok: true, value: {
      applied: false, requiresApproval: true, newName: 'fixed',
      edit: expect.objectContaining({ documentChanges: expect.any(Array) }),
    } });
    if (result.ok) expect((result.value as { applyHint: string }).applyHint).toContain('apply_patch');
  });

  it('passes bounded traceparent to the configured spawner for diagnostics and rename', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');
    const fakeServer = await createFakeServer();
    const captured: Array<string | undefined> = [];
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
      timeoutMs: 10_000,
      spawner: (command, traceparent): Result<ChildProcess> => {
        captured.push(traceparent);
        return ok(spawn(command[0]!, [...command.slice(1)], { stdio: ['pipe', 'pipe', 'pipe'] }));
      },
    });
    const traceId = 'a'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    await runtime.diagnostics({ workspaceId: 'ws-1', files: ['a.ts'] }, undefined, { traceContext: { traceId, traceParent: traceparent } });
    await runtime.renamePlan({ workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' }, undefined, { traceContext: { traceId, traceParent: traceparent } });
    await runtime.renamePlan(
      { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' },
      undefined,
      { traceContext: { traceId: 'not-a-trace-id', traceParent: 'not-a-traceparent' } },
    );
    expect(captured).toEqual([traceparent, traceparent, undefined]);
  });

  it('propagates valid TRACEPARENT into the language server environment and strips ambient or malformed values', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');
    const fakeServer = await createFakeServer();
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
      timeoutMs: 10_000,
    });
    const traceId = 'a'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const previousTraceparent = process.env.TRACEPARENT;
    process.env.TRACEPARENT = `00-${'f'.repeat(32)}-${'e'.repeat(16)}-01`;
    try {
      const traced = await runtime.renamePlan(
        { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'trace-env' },
        undefined,
        { traceContext: { traceId, traceParent: traceparent } },
      );
      expect(editNewText(traced)).toBe(traceparent);
      const malformed = await runtime.renamePlan(
        { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'trace-env' },
        undefined,
        { traceContext: { traceId: 'not-a-trace-id', traceParent: 'not-a-traceparent' } },
      );
      expect(editNewText(malformed)).toBe('missing-env');
      const untraced = await runtime.renamePlan(
        { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'trace-env' },
      );
      expect(editNewText(untraced)).toBe('missing-env');
    } finally {
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
    }
  });

  it('records bounded admission trace for admitted and rejected LSP process decisions', async () => {
    const root = path.normalize(await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-test-')));
    await writeFile(path.join(root, 'a.ts'), 'export const broken = 1;\n', 'utf8');
    const fakeServer = await createFakeServer();
    const traceProjection = createTraceProjection({
      buffer: { capacity: 10 },
      exporter: async () => ({ status: 'empty', spanCount: 0, skippedCount: 0, truncatedCount: 0 }),
    });
    const traceId = 'f'.repeat(32);
    const admittedController = new ResourceAdmissionController({
      globalCost: 16,
      workspaceCost: 16,
      sessionCost: 16,
      maxOperations: 4,
    });
    const admittedAdmission = vi.spyOn(admittedController, 'tryAcquire');
    const runtime = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, fakeServer]) },
      timeoutMs: 10_000,
      resourceAdmissionController: admittedController,
      lspProcessAdmissionCost: 8,
    });
    const executionContext = {
      traceContext: { traceId },
      callId: 'call-lsp',
      traceProjection,
      goalId: 'goal-lsp',
      executionGeneration: 3,
    };
    expect(await runtime.diagnostics({ workspaceId: 'ws-1', files: ['a.ts'] }, undefined, executionContext))
      .toMatchObject({ ok: true });
    expect(admittedAdmission).toHaveBeenCalledWith(expect.objectContaining({ traceId }));

    const rejectedController = new ResourceAdmissionController({
      globalCost: 8,
      workspaceCost: 8,
      sessionCost: 8,
      maxOperations: 1,
    });
    expect(rejectedController.tryAcquire({
      operationId: 'gate',
      workspaceId: 'ws-1',
      resourceClass: 'verification_heavy',
      cost: 8,
    }).admitted).toBe(true);
    const rejectedAdmission = vi.spyOn(rejectedController, 'tryAcquire');
    let spawns = 0;
    const rejected = new LspRuntimeService(servicesWithRoot(root), actor, {
      environment: { UNIFIED_MPC_LSP_TYPESCRIPT_COMMAND: JSON.stringify([process.execPath, 'unused.mjs']) },
      spawner: (): ReturnType<typeof ok> => { spawns += 1; return ok({ kill: () => undefined } as never); },
      resourceAdmissionController: rejectedController,
      lspProcessAdmissionCost: 8,
    });
    expect(await rejected.renamePlan(
      { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' },
      undefined,
      { ...executionContext, callId: 'call-lsp-rejected' },
    )).toMatchObject({ ok: false, error: { code: 'RESOURCE_PRESSURE', recoverable: true } });
    expect(await rejected.renamePlan(
      { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' },
      undefined,
      { traceContext: { traceId: 'not-a-trace-id' } },
    )).toMatchObject({ ok: false, error: { code: 'RESOURCE_PRESSURE', recoverable: true } });
    expect(await rejected.renamePlan(
      { workspaceId: 'ws-1', file: 'a.ts', line: 0, character: 13, newName: 'fixed' },
    )).toMatchObject({ ok: false, error: { code: 'RESOURCE_PRESSURE', recoverable: true } });
    expect(rejectedAdmission.mock.calls.map(([request]) => request.traceId)).toEqual([traceId, undefined, undefined]);
    expect(spawns).toBe(0);

    const entries = traceProjection.byTraceId(traceId);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      context: {
        traceId,
        workspaceId: 'ws-1',
        goalId: 'goal-lsp',
        executionGeneration: 3,
        toolCallId: 'call-lsp',
      },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'lsp_diagnostics',
        'resource.outcome': 'admitted',
        'resource.class': 'lsp_process',
        'resource.cost': 8,
      },
    });
    expect(entries[1]).toMatchObject({
      context: { traceId, workspaceId: 'ws-1', toolCallId: 'call-lsp-rejected' },
      attributes: {
        'resource.observation': 'admission_decision',
        'resource.tool': 'lsp_rename',
        'resource.outcome': 'rejected',
        'resource.code': 'RESOURCE_PRESSURE',
      },
    });
    expect(entries[1]?.attributes).not.toHaveProperty('resource.class');
    expect(JSON.stringify(entries.map((entry) => entry.attributes))).not.toContain(root);
  });
});

function editNewText(result: Awaited<ReturnType<LspRuntimeService['renamePlan']>>): string | undefined {
  if (!result.ok) return undefined;
  const edit = (result.value as { edit?: { documentChanges?: Array<{ edits?: Array<{ newText?: string }> }> } }).edit;
  return edit?.documentChanges?.[0]?.edits?.[0]?.newText;
}

async function createFakeServer(): Promise<string> {
  const { writeFile: write } = await import('node:fs/promises');
  const directory = await mkdtemp(path.join(tmpdir(), 'unified-mpc-lsp-fake-'));
  const file = path.join(directory, 'fake-server.mjs');
  await write(file, FAKE_SERVER_SOURCE, 'utf8');
  return file;
}

const FAKE_SERVER_SOURCE = `
import { createInterface } from 'node:readline';
let buffer = '';
const write = (message) => process.stdout.write('Content-Length: ' + Buffer.byteLength(JSON.stringify(message)) + '\\r\\n\\r\\n' + JSON.stringify(message));
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const headerEnd = buffer.indexOf('\\r\\n\\r\\n');
    if (headerEnd === -1) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buffer.slice(0, headerEnd));
    if (match === null) { buffer = buffer.slice(headerEnd + 4); continue; }
    const length = parseInt(match[1], 10);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.slice(headerEnd + 4, headerEnd + 4 + length);
    buffer = buffer.slice(headerEnd + 4 + length);
    const message = JSON.parse(body);
    if (message.method === 'initialize') {
      write({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1, renameProvider: true } } });
    } else if (message.method === 'textDocument/didOpen') {
      write({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: message.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: 'fake ไทย TS1234' }] } });
    } else if (message.method === 'textDocument/rename') {
      if (message.params.newName === 'stall') continue;
      const newText = message.params.newName === 'trace-env' ? (process.env.TRACEPARENT ?? 'missing-env') : message.params.newName;
      write({ jsonrpc: '2.0', id: message.id, result: { documentChanges: [{ textDocument: { uri: message.params.textDocument.uri, version: 1 }, edits: [{ range: { start: { line: 0, character: 13 }, end: { line: 0, character: 20 } }, newText }] }] } });
    } else if (message.method === 'shutdown') {
      write({ jsonrpc: '2.0', id: message.id, result: null });
    } else if (message.method === 'exit') {
      process.exit(0);
    }
  }
});
`;
