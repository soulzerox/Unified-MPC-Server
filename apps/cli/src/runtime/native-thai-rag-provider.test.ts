import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { promisify } from 'node:util';
import {
  canonicalManifestId,
  computeTreeOid,
  type WorkspaceSourceEvidenceIdentity,
} from '@unified-mpc/domain';
import { McpSessionManager, type McpClientFactory, type McpClientSession, type McpServerLaunchConfig } from '@unified-mpc/extensions';
import type { SecretSuppression } from '@unified-mpc/code-intelligence';
import {
  CanonicalManifestStore,
  CanonicalRefStore,
  GoalOverlayStore,
  ProviderGenerationLedger,
  attachGoalBasePin,
  type StoredManifest,
  type WorkspaceLifecycleKind,
} from '@unified-mpc/workspace';
import {
  THAI_RAG_CANCEL_CAPABILITY,
  THAI_RAG_CANCEL_CONTRACT_FINGERPRINT,
  THAI_RAG_CONFORMANCE_FIXTURE,
  THAI_RAG_CONTRACT_FINGERPRINT,
  THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
  THAI_RAG_LEGACY_ADOPTION_CAPABILITY,
  THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT,
  isThaiRagProviderErrorCode,
  mapThaiRagProviderErrorCode,
  type ProviderError,
  type ProviderResult,
} from '@unified-mpc/thai-rag';
import { NativeThaiRagProviderDriver, codeIndexVectorsFromEnv, indexCallTimeoutFromEnv, publicationTiesToPlan, releaseLaneAcrossManagers } from './native-thai-rag-provider.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const workspaceId = '11111111-1111-4111-8111-111111111111';
const recoveredWorkspaceId = '22222222-2222-4222-8222-222222222222';
const productionToolNames = ['remember', 'recall', 'record_event', 'forget', 'pre_edit_context', 'code_search', 'code_context', 'code_blast_radius', 'code_index', 'index_status', 'health', 'version'] as const;

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-thai-rag-driver-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('NativeThaiRagProviderDriver', () => {
  it('probes every production operation with canonical scope and structured errors', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'health' || tool === 'version') return success(tool, defaultHandshake());
          if (tool === 'code_index') return success('indexed');
          if (tool === 'index_status') return success('status');
          if (args.workspace_id !== workspaceId) return structuredFailure('workspace_scope_required');
          if (tool === 'code_search' || tool === 'code_context' || tool === 'code_blast_radius' || tool === 'pre_edit_context') return success(tool);
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    const probes: Array<[typeof productionToolNames[number], Readonly<Record<string, unknown>>]> = [
      ['remember', { workspace_id: workspaceId, content: 'probe' }],
      ['recall', { workspace_id: workspaceId, query: 'probe' }],
      ['record_event', { workspace_id: workspaceId, event_type: 'probe', content: 'probe' }],
      ['forget', { workspace_id: workspaceId, memory_id: 'probe' }],
      ['pre_edit_context', { workspace_id: workspaceId, file_path: 'src/probe.ts' }],
      ['code_search', { workspace_id: workspaceId, query: 'probe' }],
      ['code_context', { workspace_id: workspaceId, file_path: 'src/probe.ts', line_number: 1 }],
      ['code_blast_radius', { workspace_id: workspaceId, symbol_name: 'probe' }],
      ['code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }],
      ['index_status', { workspace_id: workspaceId, job_id: 'probe' }],
      ['health', {}],
      ['version', {}],
    ];
    for (const [tool, args] of probes) await driver.call(tool, args);
    // Explicit user-requested rebuilds must still reach the provider unchanged.
    await expect(driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId, force: true }))
      .resolves.toMatchObject({ ok: true });
    expect(calls.some(({ tool, args }) => tool === 'code_index' && args.force === true)).toBe(true);
    // Code indexing is lexical-only by policy (issue #463): the provider
    // publishes `lexical_only` and the pre-edit gate accepts it, so Unified
    // never opts a code pass into the embedding backend.
    expect(calls.filter(({ tool }) => tool === 'code_index').every(({ args }) => args.vectors === false)).toBe(true);
    await expect(driver.call('record_event', { event: 'missing-scope' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(calls.map(({ tool }) => tool)).toEqual(expect.arrayContaining(['remember', 'recall', 'record_event', 'forget', 'pre_edit_context', 'code_search', 'code_context', 'code_blast_radius', 'code_index']));
    expect(calls.filter(({ tool }) => THAI_RAG_CONFORMANCE_FIXTURE.operations[tool as keyof typeof THAI_RAG_CONFORMANCE_FIXTURE.operations].scope === 'workspace_id').every(({ args }) => args.workspace_id === workspaceId)).toBe(true);
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: 'missing' })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    await driver.stop();
  });

  it('forwards bounded trace metadata to request, index, and worker sessions', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; trace?: { readonly traceparent: string } }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args, trace): Promise<unknown> {
          calls.push({ tool, ...(trace === undefined ? {} : { trace }) });
          if (tool === 'health' || tool === 'version') return success(tool, defaultHandshake());
          if (tool === 'code_index') return success('indexed');
          if (args.workspace_id !== workspaceId) return structuredFailure('workspace_scope_required');
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    const trace = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` };
    // `recall` takes the gate-exempt direct path, `code_search` the worker path,
    // and `code_index` the dedicated index session.
    await driver.call('recall', { workspace_id: workspaceId, query: 'trace' }, undefined, undefined, trace);
    await driver.call('code_search', { workspace_id: workspaceId, query: 'trace' }, undefined, undefined, trace);
    await driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId, force: false }, undefined, undefined, trace);

    for (const tool of ['recall', 'code_search', 'code_index']) {
      expect(
        calls.some((call) => call.tool === tool && call.trace?.traceparent === trace.traceparent),
        tool,
      ).toBe(true);
    }

    calls.length = 0;
    await driver.call('recall', { workspace_id: workspaceId, query: 'trace' }, undefined, undefined, { traceparent: 'invalid' });
    expect(calls.filter((call) => call.tool === 'recall')).toEqual([{ tool: 'recall' }]);
    await driver.stop();
  });

  it('forwards bounded trace metadata through startup and health handshakes', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const traces: Array<{ readonly traceparent: string } | undefined> = [];
    const calls: Array<{ tool: string; trace?: { readonly traceparent: string } }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      healthRefreshMs: 0,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        onConnect: (_config, trace): void => { traces.push(trace); },
        onCallTrace: (tool, trace): void => { calls.push({ tool, ...(trace === undefined ? {} : { trace }) }); },
      }),
    });
    const trace = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` };
    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    }, undefined, trace)).ok).toBe(true);
    expect(traces).toEqual([trace]);
    const handshakeCalls = calls.filter((call) => call.tool === 'version' || call.tool === 'health');
    expect(handshakeCalls.map((call) => call.tool)).toEqual(expect.arrayContaining(['version', 'health']));
    expect(handshakeCalls.every((call) => call.trace?.traceparent === trace.traceparent)).toBe(true);

    calls.length = 0;
    expect((await driver.health(undefined, trace)).ok).toBe(true);
    expect(calls).toContainEqual({ tool: 'health', trace });
    calls.length = 0;
    expect((await driver.health(undefined, { traceparent: 'invalid' })).ok).toBe(true);
    expect(calls).toEqual([{ tool: 'health' }]);
    await driver.stop();

    const rejectedTraces: Array<{ readonly traceparent: string } | undefined> = [];
    const rejectedCalls: Array<{ tool: string; trace?: { readonly traceparent: string } }> = [];
    const rejected = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        onConnect: (_config, observed): void => { rejectedTraces.push(observed); },
        onCallTrace: (tool, observed): void => { rejectedCalls.push({ tool, ...(observed === undefined ? {} : { trace: observed }) }); },
      }),
    });
    expect((await rejected.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    }, undefined, { traceparent: `${trace.traceparent}-${'x'.repeat(300)}` })).ok).toBe(true);
    expect(rejectedTraces).toEqual([undefined]);
    expect(rejectedCalls.every((call) => call.trace === undefined)).toBe(true);
    await rejected.stop();
  });

  it('reports a transport failure on a worker call so a dropped child is diagnosable (#766)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const lines: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      diagnostics: (line): void => { lines.push(line); },
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'health' || tool === 'version') return success(tool, defaultHandshake());
          if (tool === 'code_search') throw new Error('Connection closed');
          // `recall` is gate-exempt, so it takes the steady-state dispatch
          // instead of the queued worker path.
          if (tool === 'recall' && args.query === 'transport-fail') throw new Error('Connection closed');
          if (tool === 'recall' && args.query === 'refused') return structuredFailure('workspace_scope_required');
          if (args.workspace_id !== workspaceId) return structuredFailure('workspace_scope_required');
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    await expect(driver.call('code_search', { workspace_id: workspaceId, query: 'probe' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    // The queued worker path and the steady-state gate-exempt path both report.
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'transport-fail' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    // A structured child refusal is normal control flow and stays out of it.
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'refused' }))
      .resolves.toMatchObject({ ok: false });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('tool=code_search');
    expect(lines[0]).toContain('code=INTERNAL_ERROR');
    expect(lines[0]).toContain('Connection closed');
    expect(lines[1]).toContain('tool=recall');
    await driver.stop();
  });

  it('waits for a slow provider read instead of killing the child at the global MCP deadline (#770)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      // The launcher hands the child these budgets, and a read may wait for the
      // serial data owner. `pre_edit_context` is long-running in the provider,
      // so the response budget is the one that can keep a read waiting.
      launchConfig: {
        command: '/python',
        env: {
          THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT: '0.05',
          // 2 s here, not 0.3 s: the read below has to outlast the budget the
          // connect value alone would produce (50 ms + the 5 s RPC margin), so
          // that dropping the response budget — or reverting the max-of-two rule
          // — fails this test instead of passing it by accident.
          THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT: '2',
        },
      },
      // The global MCP deadline is far shorter than the provider's declared
      // wait. Enforcing it here aborted the child mid-work and turned one slow
      // read into a cold-start loop.
      callTimeoutMs: 100,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          if (tool === 'recall') {
            // Longer than 5,050 ms (the connect-only derivation) and shorter than
            // the 7,000 ms the declared response budget yields.
            await new Promise((resolve) => setTimeout(resolve, 5_200));
          }
          if (tool === 'code_search') {
            // Cheap: the queued worker path shares `requestCallBudgetMs()`, so it
            // does not need its own five-second discriminator.
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    // Both read dispatches: the steady-state gate-exempt path and the queued
    // worker path.
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'busy-owner' }))
      .resolves.toMatchObject({ ok: true });
    await expect(driver.call('code_search', { workspace_id: workspaceId, query: 'busy-owner' }))
      .resolves.toMatchObject({ ok: true });
    await driver.stop();

    expect(calls).toEqual(expect.arrayContaining(['recall', 'code_search']));
  });

  it('reports a transport failure on the admission dispatch and keeps a busy poll out of it (#768)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const lines: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      indexJobPollMs: 10,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      diagnostics: (line): void => { lines.push(line); },
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          // A cold workspace admits through the dedicated admission session.
          if (tool === 'code_index') throw new Error('Connection closed');
          // A busy-worker poll is answered from the same session that is
          // embedding, and its job ledger row already carries the reason, so
          // the poll timeout stays out of the journal.
          if (tool === 'index_status') {
            // Both arms of the matcher: the poll deadline and the catalog
            // refresh the session manager performs per call. Neither is news
            // for a poll, and both are news for any other tool.
            throw new Error(args.job_id === 'idx_catalogpoll'
              ? 'Timed out refreshing tool catalog for thai-rag'
              : 'Timed out calling thai-rag/index_status');
          }
          // The same matcher also accepts a catalog refresh, which can surface
          // on any tool. A steady-state read has no ledger row behind it.
          if (tool === 'recall' && args.query === 'catalog-timeout') {
            throw new Error('Timed out refreshing tool catalog for thai-rag');
          }
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: 'idx_busypoll' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: 'idx_catalogpoll' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'catalog-timeout' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    await driver.stop();

    expect(lines.filter((line) => line.includes('tool=code_index'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('tool=index_status'))).toHaveLength(0);
    expect(lines.filter((line) => line.includes('tool=recall') && line.includes('Timed out refreshing tool catalog'))).toHaveLength(1);
  });

  it('reports a transport failure on the index dispatch too (#768)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let completeAdmission = false;
    let failIndex = false;
    const lines: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      indexJobPollMs: 10,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      diagnostics: (line): void => { lines.push(line); },
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') {
            if (failIndex) throw new Error('Connection closed');
            if (args.max_files !== undefined) return success('ok');
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_admission', workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') {
            return success('index_status', {
              status: 'ok',
              data: completeAdmission
                ? { status: 'done', job_id: 'idx_provider_admission', workspace_id: workspaceId, result: { indexed: 3 } }
                : { status: 'running', job_id: 'idx_provider_admission', workspace_id: workspaceId },
            });
          }
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    // A cold workspace must be admitted before an explicit rebuild reaches the
    // index session, so admit it first and only then break the child.
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' }))
      .resolves.toMatchObject({ ok: false, error: { details: { reason: 'workspace-indexing' } } });
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string }>;
    };
    const admissionJobId = persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'running')!.jobId;
    completeAdmission = true;
    await expect.poll(async () => {
      const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: admissionJobId });
      return status.ok && isRecord(status.value) ? status.value.status : 'unavailable';
    }).toBe('completed');
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });

    failIndex = true;
    await expect(driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    await driver.stop();

    expect(lines.filter((line) => line.includes('tool=code_index'))).toHaveLength(1);
  });

  it('keeps code indexing lexical-only unless the deployment opts into vectors (#445)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      codeIndexVectors: true,
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'health' || tool === 'version') return success(tool, defaultHandshake());
          return success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId })).resolves.toMatchObject({ ok: true });
    expect(calls.filter(({ tool }) => tool === 'code_index').every(({ args }) => args.vectors === true)).toBe(true);
    await driver.stop();

    // The default deployment stays lexical-only, and an unparseable value must
    // never opt a host into a multi-hour embedding baseline by accident.
    expect(codeIndexVectorsFromEnv(undefined)).toBe(false);
    expect(codeIndexVectorsFromEnv('')).toBe(false);
    expect(codeIndexVectorsFromEnv('0')).toBe(false);
    expect(codeIndexVectorsFromEnv('off')).toBe(false);
    expect(codeIndexVectorsFromEnv('banana')).toBe(false);
    expect(codeIndexVectorsFromEnv('1')).toBe(true);
    expect(codeIndexVectorsFromEnv('true')).toBe(true);
    expect(codeIndexVectorsFromEnv(' ON ')).toBe(true);

    // issue #901: the index-call deadline is one hour unless a deployment raises
    // it; a build slower than the bound must not need a code change. An
    // out-of-range value falls back to the default rather than clamping.
    expect(indexCallTimeoutFromEnv(undefined)).toBe(3_600_000);
    expect(indexCallTimeoutFromEnv('')).toBe(3_600_000);
    expect(indexCallTimeoutFromEnv('banana')).toBe(3_600_000);
    expect(indexCallTimeoutFromEnv('0')).toBe(3_600_000);
    expect(indexCallTimeoutFromEnv('999999999999')).toBe(3_600_000);
    expect(indexCallTimeoutFromEnv('28800000')).toBe(28_800_000);
  });

  it('mirrors provider-owned cancellable background jobs into durable Unified job status', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    let statusPolls = 0;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      indexJobPollMs: 10,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') {
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_1', workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') {
            statusPolls += 1;
            return success('index_status', {
              status: 'ok',
              data: statusPolls < 2
                ? { status: 'running', job_id: 'idx_provider_1', workspace_id: workspaceId,
                    indexed_files: 2, skipped_files: 1, total_files: 5,
                    cache_hit_files: 1, cache_hit_chunks: 6,
                    cache_miss_files: 1, cache_miss_chunks: 2,
                    new_embedded_files: 1, new_embedded_chunks: 2,
                    cache_miss_reasons: { artifact_missing: 2 } }
                : { status: 'done', job_id: 'idx_provider_1', workspace_id: workspaceId,
                    indexed_files: 4, skipped_files: 1, total_files: 5,
                    cache_hit_files: 3, cache_hit_chunks: 12,
                    cache_miss_files: 1, cache_miss_chunks: 2,
                    new_embedded_files: 1, new_embedded_chunks: 2,
                    cache_miss_reasons: { artifact_missing: 2 },
                    result: { indexed: 4, embedding_cache: {
                      cache_hit_files: 3, cache_hit_chunks: 12,
                      cache_miss_files: 1, cache_miss_chunks: 2,
                      new_embedded_files: 1, new_embedded_chunks: 2,
                      miss_reasons: { artifact_missing: 2 },
                    } } },
            });
          }
          return success(tool);
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const started = await driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
      force: false,
      background: true,
    });
    expect(started).toMatchObject({ ok: true, value: { status: 'running', workspace_id: workspaceId } });
    if (!started.ok || !isRecord(started.value) || typeof started.value.job_id !== 'string') throw new Error('missing local job id');
    const localJobId = started.value.job_id;

    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: localJobId })).resolves.toMatchObject({
      ok: true,
      value: { status: 'running', providerJobId: 'idx_provider_1' },
    });

    let terminal: Awaited<ReturnType<typeof driver.call>> | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      terminal = await driver.call('index_status', { workspace_id: workspaceId, job_id: localJobId });
      if (terminal.ok && isRecord(terminal.value) && terminal.value.status === 'completed') break;
    }
    expect(terminal).toMatchObject({ ok: true, value: {
      status: 'completed',
      result: { indexed: 4, embedding_cache: expect.any(Object) },
      indexedFiles: 4, skippedFiles: 1, totalFiles: 5,
      cacheHitFiles: 3, cacheHitChunks: 12,
      cacheMissFiles: 1, cacheMissChunks: 2,
      newEmbeddedFiles: 1, newEmbeddedChunks: 2,
      cacheMissReasons: { artifact_missing: 2 },
    } });
    expect(calls.find(({ tool, args }) => tool === 'code_index' && args.background === true)?.args).toMatchObject({
      workspace_id: workspaceId,
      background: true,
    });
    expect(calls.filter(({ tool }) => tool === 'index_status').length).toBeGreaterThan(0);
    await driver.stop();
  });


  it('drops malformed provider cache metrics while preserving valid file progress', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let statusPolls = 0;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      indexJobPollMs: 10,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index') {
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_malformed_cache', workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') {
            statusPolls += 1;
            return success('index_status', {
              status: 'ok',
              data: statusPolls < 2
                ? {
                    status: 'running',
                    job_id: 'idx_provider_malformed_cache',
                    workspace_id: workspaceId,
                    indexed_files: 1,
                    skipped_files: 0,
                    total_files: 2,
                    cache_hit_files: -1,
                    cache_hit_chunks: 5,
                    cache_miss_files: 1,
                    cache_miss_chunks: 2,
                    new_embedded_files: 1,
                    new_embedded_chunks: 2,
                    cache_miss_reasons: { artifact_missing: 2 },
                  }
                : {
                    status: 'done',
                    job_id: 'idx_provider_malformed_cache',
                    workspace_id: workspaceId,
                    indexed_files: 2,
                    skipped_files: 0,
                    total_files: 2,
                    result: { indexed: 2 },
                  },
            });
          }
          return success(tool);
        },
      }),
    });

    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);
    try {
      const started = await driver.call('code_index', {
        workspace_path: workspaceRoot,
        workspace_id: workspaceId,
        force: false,
        background: true,
      });
      expect(started).toMatchObject({ ok: true, value: { status: 'running', workspace_id: workspaceId } });
      if (!started.ok || !isRecord(started.value) || typeof started.value.job_id !== 'string') {
        throw new Error('missing local job id');
      }
      const localJobId = started.value.job_id;

      let terminal: Awaited<ReturnType<typeof driver.call>> | undefined;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        terminal = await driver.call('index_status', { workspace_id: workspaceId, job_id: localJobId });
        if (terminal.ok && isRecord(terminal.value) && terminal.value.status === 'completed') break;
      }
      expect(terminal).toMatchObject({
        ok: true,
        value: {
          status: 'completed',
          indexedFiles: 2,
          skippedFiles: 0,
          totalFiles: 2,
          result: { indexed: 2 },
        },
      });
      if (!terminal?.ok || !isRecord(terminal.value)) throw new Error('terminal job missing');
      expect(terminal.value).not.toHaveProperty('cacheHitFiles');
      expect(terminal.value).not.toHaveProperty('cacheHitChunks');
      expect(terminal.value).not.toHaveProperty('cacheMissReasons');
    } finally {
      await driver.stop();
    }
  });


  it('does not display a failed provider result as completed in the normal background monitor', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let indexCallCount = 0;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      indexJobPollMs: 10,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') {
            if (args.max_files !== undefined) return success('ok');
            const providerJobId = ++indexCallCount === 1 ? 'idx_warmup' : 'idx_failure';
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: providerJobId, workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') return success('index_status', {
            status: 'ok',
            data: args.job_id === 'idx_warmup'
              ? { status: 'done', job_id: 'idx_warmup', workspace_id: workspaceId,
                  result: { status: 'complete', indexed: 0, errors: {} } }
              : { status: 'done', job_id: 'idx_failure', workspace_id: workspaceId,
                  indexed_files: 1, skipped_files: 0, total_files: 2,
                  result: { status: 'failed', errors: { 'broken.ts': 'Chroma compaction failed' } } },
          });
          return success(tool);
        },
      }),
    });
    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner',
      providerVersion: '4.61.0', embeddingIndexGeneration: 1,
    })).ok).toBe(true);
    try {
      // Cold admission and the explicit normal job both use force=false;
      // identify them by job order, not by a forced first pass.
      // Drain native cold-workspace admission with a distinct successful job,
      // then exercise a second provider-owned normal background failure.
      const admitted = await driver.call('pre_edit_context', {
        workspace_id: workspaceId, file_path: 'src/probe.ts',
      });
      expect(admitted).toMatchObject({ ok: true });
      // The cold admission monitor can expose its local job receipt for a
      // short time after the provider reports done. Wait until that exact
      // warmup job is terminal and a distinct normal job has been created.
      let created: Awaited<ReturnType<typeof driver.call>> | undefined;
      let normalJobId: string | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        created = await driver.call('code_index', {
          workspace_path: workspaceRoot, workspace_id: workspaceId, force: false, background: true,
        });
        if (!created.ok || !isRecord(created.value) || typeof created.value.job_id !== 'string') {
          throw new Error('Could not create background index job: ' + JSON.stringify(created));
        }
        const candidate = await driver.call('index_status', {
          workspace_id: workspaceId, job_id: created.value.job_id,
        });
        if (candidate.ok && isRecord(candidate.value) && candidate.value.providerJobId === 'idx_failure') {
          normalJobId = created.value.job_id;
          break;
        }
        expect(candidate).toMatchObject({ ok: true, value: { providerJobId: 'idx_warmup' } });
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(normalJobId).toBeDefined();
      if (normalJobId === undefined) throw new Error('Normal background index never started after admission');
      let final: Awaited<ReturnType<typeof driver.call>> | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        final = await driver.call('index_status', {
          workspace_id: workspaceId, job_id: normalJobId,
        });
        if (final.ok && isRecord(final.value) && final.value.status === 'failed') break;
      }
      expect(final).toMatchObject({ ok: true, value: {
        status: 'failed', providerJobId: 'idx_failure', indexedFiles: 1, skippedFiles: 0, totalFiles: 2,
      } });
    } finally {
      await driver.stop();
    }
  });

  it('forwards durable job cancellation to the provider and waits for terminal cancellation', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    let cancellationRequested = false;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      indexJobPollMs: 10,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') {
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_cancel', workspace_id: workspaceId },
            });
          }
          if (tool === 'cancel_index') {
            cancellationRequested = true;
            return success('cancel_index', {
              status: 'ok',
              data: { status: 'cancelling', job_id: 'idx_provider_cancel', workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') {
            return success('index_status', {
              status: 'ok',
              data: cancellationRequested
                ? { status: 'cancelled', job_id: 'idx_provider_cancel', workspace_id: workspaceId, result: { cancelled: true } }
                : { status: 'running', job_id: 'idx_provider_cancel', workspace_id: workspaceId },
            });
          }
          return success(tool);
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const started = await driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId, background: true });
    if (!started.ok || !isRecord(started.value) || typeof started.value.job_id !== 'string') throw new Error('missing local job id');
    const localJobId = started.value.job_id;

    await expect(driver.call('cancel_index', { workspace_id: workspaceId, job_id: localJobId })).resolves.toMatchObject({
      ok: true,
      value: { status: 'cancelling', providerJobId: 'idx_provider_cancel' },
    });
    expect(calls.find(({ tool }) => tool === 'cancel_index')?.args).toEqual({
      job_id: 'idx_provider_cancel',
      workspace_id: workspaceId,
    });

    let terminal: Awaited<ReturnType<typeof driver.call>> | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      terminal = await driver.call('index_status', { workspace_id: workspaceId, job_id: localJobId });
      if (terminal.ok && isRecord(terminal.value) && terminal.value.status === 'cancelled') break;
    }
    expect(terminal).toMatchObject({ ok: true, value: { status: 'cancelled', result: { cancelled: true } } });
    await driver.stop();
  });

  it('fails startup when a cancellable handshake claims cancel_index but the worker tool is absent', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: cancellableHandshake(), includeCancelIndex: false }),
    });

    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'missing-capability', missing: 'cancel_index' } },
    });
    await driver.stop();
  });

  it('accepts the Thai-RAG legacy-adoption contract and routes dry-run adoption without starting code_index', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        handshake: legacyAdoptionHandshake(),
        includeCancelIndex: true,
        includeAdoptLegacyIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'adopt_legacy_index') {
            return success('adoptable', {
              status: 'ok',
              adoption_status: 'adoptable',
              workspace_id: workspaceId,
            });
          }
          return success(tool === 'code_index' ? 'indexed' : 'ok');
        },
      }),
    });

    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);

    const adopted = await driver.call('adopt_legacy_index', {
      workspace_id: workspaceId,
      dry_run: true,
      legacy_embedding_profile_fingerprint: 'embed-legacy',
      legacy_chunking_fingerprint: 'chunk-legacy',
    });

    expect(adopted).toMatchObject({
      ok: true,
      value: {
        structuredContent: {
          data: {
            adoption_status: 'adoptable',
            workspace_id: workspaceId,
          },
        },
      },
    });
    expect(calls.find(({ tool }) => tool === 'adopt_legacy_index')?.args).toMatchObject({
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      dry_run: true,
      legacy_embedding_profile_fingerprint: 'embed-legacy',
      legacy_chunking_fingerprint: 'chunk-legacy',
    });
    expect(calls.some(({ tool }) => tool === 'code_index')).toBe(false);
    await driver.stop();
  });

  it('gives legacy adoption the provider budget instead of the MCP session default (#770)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      // The provider treats `adopt_legacy_index` as long-running, so a wait for
      // the serial data owner is normal. The session default stays far shorter.
      launchConfig: {
        command: '/python',
        env: {
          THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT: '0.001',
          THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT: '0.001',
        },
      },
      callTimeoutMs: 100,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        handshake: legacyAdoptionHandshake(),
        includeCancelIndex: true,
        includeAdoptLegacyIndex: true,
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          if (tool === 'adopt_legacy_index') {
            // Longer than the 100 ms session default, shorter than the 5,001 ms
            // the declared provider budgets yield.
            await new Promise((resolve) => setTimeout(resolve, 250));
            return success('adoptable', {
              status: 'ok',
              adoption_status: 'adoptable',
              workspace_id: workspaceId,
            });
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);

    await expect(driver.call('adopt_legacy_index', {
      workspace_id: workspaceId,
      dry_run: true,
      legacy_embedding_profile_fingerprint: 'embed-legacy',
      legacy_chunking_fingerprint: 'chunk-legacy',
    })).resolves.toMatchObject({ ok: true });
    expect(calls).toContain('adopt_legacy_index');
    await driver.stop();
  });

  it('refreshes a relinked workspace for legacy adoption without starting code_index', async () => {
    const dataRoot = await tempRoot();
    const firstRoot = await tempRoot();
    const relinkedRoot = await tempRoot();
    let currentRoot = firstRoot;
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{
        id: workspaceId,
        realRootPath: currentRoot,
      }],
      clientFactory: clientFactory({
        handshake: legacyAdoptionHandshake(),
        includeCancelIndex: true,
        includeAdoptLegacyIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'adopt_legacy_index') {
            return success('adoptable', {
              status: 'ok',
              adoption_status: 'adoptable',
              workspace_id: workspaceId,
            });
          }
          return success(tool === 'code_index' ? 'indexed' : 'ok');
        },
      }),
    });

    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);

    currentRoot = relinkedRoot;
    const adopted = await driver.call('adopt_legacy_index', {
      workspace_id: workspaceId,
      dry_run: true,
    });

    expect(adopted.ok).toBe(true);
    expect(calls.find(({ tool }) => tool === 'adopt_legacy_index')?.args).toMatchObject({
      workspace_id: workspaceId,
      workspace_path: relinkedRoot,
      dry_run: true,
    });
    expect(calls.some(({ tool }) => tool === 'code_index')).toBe(false);
    await expect(realpath(path.join(dataRoot, 'thai-rag', 'sources', workspaceId))).resolves.toBe(
      await realpath(relinkedRoot),
    );
    await driver.stop();
  });

  it('fails startup when the legacy-adoption handshake advertises adopt_legacy_index but the worker tool is absent', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        handshake: legacyAdoptionHandshake(),
        includeCancelIndex: true,
        includeAdoptLegacyIndex: false,
      }),
    });

    await expect(driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'missing-capability', missing: 'adopt_legacy_index' } },
    });
    await driver.stop();
  });

  it('rejects fixture fingerprint drift before probing operations', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), contract_fingerprint: 'fixture-drift' } }),
    });
    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({ ok: false, error: { details: { reason: 'fingerprint-mismatch' } } });
    await driver.stop();
  });

  it('matches production-shaped fixture scopes and error declarations', () => {
    expect(THAI_RAG_CONFORMANCE_FIXTURE.workspaceScope).toEqual({ field: 'workspace_id', canonical: true });
    expect(Object.keys(THAI_RAG_CONFORMANCE_FIXTURE.operations)).toEqual([...productionToolNames]);
    for (const operation of productionToolNames) expect(THAI_RAG_CONFORMANCE_FIXTURE.operations[operation].errors.length).toBeGreaterThan(0);
    expect(THAI_RAG_CONFORMANCE_FIXTURE.operations.health.scope).toBe('provider');
    expect(THAI_RAG_CONFORMANCE_FIXTURE.operations.version.scope).toBe('provider');
  });

  it('tests semantic scope and structured error behavior against production-shaped responses', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') return success('indexed');
          if (tool === 'recall' && args.workspace_id === workspaceId) return { structuredContent: { data: { status: 'ok', workspace_id: workspaceId, data: { items: [] } } } };
          return { structuredContent: { data: { status: 'unavailable', workspace_id: args.workspace_id, errors: [{ code: 'workspace_scope_required', message: 'canonical workspace_id is required', details: {} }] } } };
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'scope' })).resolves.toMatchObject({ ok: true, value: { structuredContent: { data: { status: 'ok', workspace_id: workspaceId } } } });
    expect(calls.at(-1)?.args.workspace_id).toBe(workspaceId);
    await expect(driver.call('recall', { workspace_id: 'other-workspace', query: 'scope' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', details: { reason: 'workspace_scope_required' } },
    });
    await driver.stop();
  });

  it('denies registered-shape but unregistered and revoked workspace identities before worker calls', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    let active = true;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => active ? [{ id: workspaceId, realRootPath: workspaceRoot }] : [],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') return success('indexed');
          return success(tool);
        },
      }),
    });
    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);

    // A syntactically canonical UUID cannot confer the authority of a
    // registration. No memory/code operation may reach the private worker.
    const foreign: Array<[string, Readonly<Record<string, unknown>>]> = [
      ['remember', { content: 'do not write' }],
      ['recall', { query: 'do not read' }],
      ['record_event', { event_type: 'decision', content: 'do not write' }],
      ['forget', { memory_id: 'mem-1' }],
      ['code_search', { query: 'do not search' }],
      ['code_context', { file_path: 'src/index.ts', line_number: 1 }],
      ['code_blast_radius', { symbol_name: 'fn' }],
    ];
    for (const [tool, args] of foreign) {
      const before = calls.length;
      const result = await driver.call(tool, { ...args, workspace_id: recoveredWorkspaceId });
      expect(result).toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
      expect(calls.length).toBe(before);
    }

    const valid = await driver.call('remember', { workspace_id: workspaceId, content: 'allowed' });
    expect(valid.ok).toBe(true);
    expect(calls.at(-1)?.args.workspace_id).toBe(workspaceId);

    // Removing Unified's owner-issued workspace revokes future access even
    // when a well-formed UUID was previously seen by the native driver.
    active = false;
    const before = calls.length;
    await expect(driver.call('remember', { workspace_id: workspaceId, content: 'revoked' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
    expect(calls.length).toBe(before);
    await driver.stop();
  });

  it('refuses a registered workspace UUID paired with another registered source root', async () => {
    const dataRoot = await tempRoot();
    const rootA = await tempRoot();
    const rootB = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: workspaceId, realRootPath: rootA },
        { id: recoveredWorkspaceId, realRootPath: rootB },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          return success(tool);
        },
      }),
    });
    expect((await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    })).ok).toBe(true);

    const before = calls.length;
    await expect(driver.call('code_index', {
      workspace_path: rootA,
      workspace_id: recoveredWorkspaceId,
      background: false,
    })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    // Admission may legitimately index B; the forged B/root-A pair must not.
    expect(calls.slice(before).filter((call) =>
      call.tool === 'code_index' && call.args.workspace_id === recoveredWorkspaceId
      && call.args.workspace_path === rootA
    )).toEqual([]);
    await driver.stop();
  });

  it('launches without the obsolete remember_turn dependency', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let connectedConfig: McpServerLaunchConfig | undefined;
    const factory = clientFactory({
      onConnect(config): void { connectedConfig = config; },
    });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python', args: ['/thai_rag_context_mcp.py'] },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: factory,
    });

    const started = await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    });
    expect(started.ok).toBe(true);
    expect(connectedConfig?.cwd).toBe(path.join(dataRoot, 'thai-rag', 'sources'));
    expect(connectedConfig?.env?.THAI_RAG_CACHE_DIR).toBe(path.join(dataRoot, 'thai-rag', 'runtime'));
    expect(connectedConfig?.env?.THAI_RAG_CONTROL_MODE).toBe('unified_native');
    await driver.stop();
  });

  it('does not interrupt another owner job during provider startup', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const filePath = path.join(dataRoot, 'thai-rag', 'index-jobs.json');
    await mkdir(path.dirname(filePath), { recursive: true });
    // Fresh progress: a live foreign owner must be respected. A record that has
    // gone stale past the stuck window is covered by the stuck-job reap tests.
    await writeFile(filePath, JSON.stringify({ schemaVersion: 2, jobs: [{
      jobId: 'idx_umcp_owner_a',
      workspaceId,
      ownerId: 'owner-a',
      status: 'running',
      force: true,
      startedAt: new Date().toISOString(),
    }] }));
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-b', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { jobs: Array<Record<string, unknown>> };
    expect(persisted.jobs).toEqual([expect.objectContaining({
      jobId: 'idx_umcp_owner_a',
      ownerId: 'owner-a',
      status: 'running',
    })]);
    await driver.stop();
  });

  it('reconciles a dead old runtime receipt before serving the replacement runtime', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const filePath = path.join(dataRoot, 'thai-rag', 'index-jobs.json');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ schemaVersion: 2, jobs: [{
      jobId: 'idx_umcp_dead_runtime',
      workspaceId,
      ownerId: 'unified-mpc:2147483647',
      providerJobId: 'idx_provider_dead_runtime',
      status: 'running',
      force: true,
      startedAt: '2026-09-17T01:00:00.000Z',
    }] }));
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          return success(tool);
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: `unified-mpc:${process.pid}`, providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    expect(calls).not.toContain('code_index');
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: 'idx_umcp_dead_runtime' })).resolves.toMatchObject({
      ok: true,
      value: {
        status: 'interrupted',
        ownerId: 'unified-mpc:2147483647',
        providerJobId: 'idx_provider_dead_runtime',
        error: expect.stringContaining('restarted'),
      },
    });
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { jobs: Array<Record<string, unknown>> };
    expect(persisted.jobs).toEqual([expect.objectContaining({
      jobId: 'idx_umcp_dead_runtime',
      status: 'interrupted',
      providerJobId: 'idx_provider_dead_runtime',
    })]);
    await driver.stop();
  });

  it('defers workspace indexing until a scoped operation needs that workspace', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const indexed: unknown[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') indexed.push(args.workspace_id);
          return success('ok');
        },
      }),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(true);
    expect(indexed).toEqual([]);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(indexed).toEqual([workspaceId, workspaceId]);
    await driver.stop();
  });

  it('trial-indexes a workspace before full admission (issue-202)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await driver.stop();
    expect(codeIndexArgs.length).toBeGreaterThan(0);
    expect(codeIndexArgs[0]).toMatchObject({ workspace_id: workspaceId });
    expect(codeIndexArgs[0]).toHaveProperty('max_files');
    // A lexical-only generation is a current semantic channel for the gate
    // (thai-rag-mcp #392), so admission passes stay lexical by policy.
    expect(codeIndexArgs.every((args) => args.vectors === false)).toBe(true);
  });

  it('forwards a scoped pre-edit delta (paths + max_files) to the provider', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') {
            codeIndexArgs.push({ ...args });
            return success('indexed');
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
      paths: ['apps/cli/src/runtime/native-thai-rag-provider.ts', '  packages/mcp-server/src/tool-registry.ts  '],
      max_files: 8,
    })).resolves.toMatchObject({ ok: true });
    await driver.stop();

    expect(codeIndexArgs.at(-1)).toMatchObject({
      workspace_id: workspaceId,
      paths: [
        'apps/cli/src/runtime/native-thai-rag-provider.ts',
        'packages/mcp-server/src/tool-registry.ts',
      ],
      max_files: 8,
      vectors: false,
    });
  });

  it('omits empty scope instead of sending a malformed paths payload', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
      paths: ['   ', 7],
      max_files: 0,
    })).resolves.toMatchObject({ ok: true });
    await driver.stop();

    const args = codeIndexArgs.at(-1);
    expect(args).not.toHaveProperty('paths');
    expect(args).not.toHaveProperty('max_files');
    expect(args).toMatchObject({ vectors: false });
  });

  it('forwards secret suppressions to the child code_index call (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
    })).resolves.toMatchObject({ ok: true });
    await driver.stop();

    expect(codeIndexArgs.at(-1)).toMatchObject({
      secret_suppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
    });
  });

  it('omits secret suppressions when the provider throws (#137 fail-closed)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => { throw new Error('settings unavailable'); },
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
    })).resolves.toMatchObject({ ok: true });
    await driver.stop();

    expect(codeIndexArgs.at(-1)).not.toHaveProperty('secret_suppressions');
  });

  it('omits secret suppressions when the provider returns none (#137 fail-closed)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => [],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
    })).resolves.toMatchObject({ ok: true });
    await driver.stop();

    expect(codeIndexArgs.at(-1)).not.toHaveProperty('secret_suppressions');
  });

  it('serves an already-indexed workspace while another workspace is reindexing', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const blockedRoot = await tempRoot();
    let releaseBlockedIndex: (() => void) | undefined;
    const blockedIndex = new Promise<void>((resolve) => { releaseBlockedIndex = resolve; });
    let markBlockedIndexStarted: (() => void) | undefined;
    const blockedIndexStarted = new Promise<void>((resolve) => { markBlockedIndexStarted = resolve; });
    const calls: string[] = [];
    let connections = 0;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: blockedRoot },
      ],
      clientFactory: clientFactory({
        onConnect(): void { connections += 1; },
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            markBlockedIndexStarted?.();
            await blockedIndex;
          }
          calls.push(`${tool}:${String(args.workspace_id ?? '')}`);
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    const rootIndex = driver.call('code_index', { workspace_path: blockedRoot, workspace_id: workspaceId, background: true });
    await blockedIndexStarted;
    expect(connections).toBe(2);
    const preEdit = driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' });
    let runningJobId: string | undefined;
    const health = driver.health().then((result) => {
      if (result.ok) runningJobId = result.value.activeJobs[0];
      return result;
    });
    try {
      await expect.poll(() => calls.includes(`pre_edit_context:${recoveredWorkspaceId}`), { interval: 10, timeout: 500 }).toBe(true);
      await expect.poll(() => runningJobId !== undefined, { interval: 10, timeout: 500 }).toBe(true);
      await expect(preEdit).resolves.toMatchObject({ ok: true });
    } finally {
      releaseBlockedIndex?.();
      await rootIndex;
      await preEdit;
      await health;
      if (runningJobId !== undefined) {
        await expect.poll(async () => {
          const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: runningJobId });
          return status.ok ? (status.value as { status: string }).status : 'unavailable';
        }).toBe('completed');
      }
      await driver.stop();
    }
  });

  it('serves read-only code queries for a ready workspace while another workspace indexes', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const blockedRoot = await tempRoot();
    let releaseBlockedIndex: (() => void) | undefined;
    const blockedIndex = new Promise<void>((resolve) => { releaseBlockedIndex = resolve; });
    let markBlockedIndexStarted: (() => void) | undefined;
    const blockedIndexStarted = new Promise<void>((resolve) => { markBlockedIndexStarted = resolve; });
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: blockedRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            markBlockedIndexStarted?.();
            await blockedIndex;
          }
          calls.push(`${tool}:${String(args.workspace_id ?? '')}`);
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    // A pre-edit admission proves the ready workspace keeps a valid source
    // alias, which is the condition the read bypass depends on.
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    const rootIndex = driver.call('code_index', { workspace_path: blockedRoot, workspace_id: workspaceId, background: true });
    await blockedIndexStarted;
    try {
      await expect(driver.call('code_search', { workspace_id: recoveredWorkspaceId, query: 'needle' })).resolves.toMatchObject({ ok: true });
      await expect(driver.call('code_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
      await expect(driver.call('code_blast_radius', { workspace_id: recoveredWorkspaceId, symbol: 'needle' })).resolves.toMatchObject({ ok: true });
      expect(calls).toEqual(expect.arrayContaining([
        `code_search:${recoveredWorkspaceId}`,
        `code_context:${recoveredWorkspaceId}`,
        `code_blast_radius:${recoveredWorkspaceId}`,
      ]));
    } finally {
      releaseBlockedIndex?.();
      await rootIndex;
      await driver.stop();
    }
  });

  it('keeps a queued workspace fail-closed for read-only code queries', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const blockedRoot = await tempRoot();
    let releaseBlockedIndex: (() => void) | undefined;
    const blockedIndex = new Promise<void>((resolve) => { releaseBlockedIndex = resolve; });
    let markBlockedIndexStarted: (() => void) | undefined;
    const blockedIndexStarted = new Promise<void>((resolve) => { markBlockedIndexStarted = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: blockedRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            markBlockedIndexStarted?.();
            await blockedIndex;
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    const rootIndex = driver.call('code_index', { workspace_path: blockedRoot, workspace_id: workspaceId, background: true });
    await blockedIndexStarted;
    try {
      // Once this workspace's own reindex is queued its generation is about to
      // change, so a read must not be answered from the stale index.
      await expect(driver.call('code_index', { workspace_path: readyRoot, workspace_id: recoveredWorkspaceId, background: true })).resolves.toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', details: { reason: 'workspace-indexing', workspaceId: recoveredWorkspaceId, queueState: 'queued' } },
      });
      await expect(driver.call('code_search', { workspace_id: recoveredWorkspaceId, query: 'needle' })).resolves.toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', details: { reason: 'workspace-indexing', workspaceId: recoveredWorkspaceId } },
      });
    } finally {
      releaseBlockedIndex?.();
      await rootIndex;
      await driver.stop();
    }
  }, 15_000);

  it('does not report another workspace admission job as a code-index receipt', async () => {
    const dataRoot = await tempRoot();
    const blockedRoot = await tempRoot();
    const otherRoot = await tempRoot();
    let releaseBlockedIndex: (() => void) | undefined;
    const blockedIndex = new Promise<void>((resolve) => { releaseBlockedIndex = resolve; });
    let markBlockedIndexStarted: (() => void) | undefined;
    const blockedIndexStarted = new Promise<void>((resolve) => { markBlockedIndexStarted = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: workspaceId, realRootPath: blockedRoot },
        { id: recoveredWorkspaceId, realRootPath: otherRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            markBlockedIndexStarted?.();
            await blockedIndex;
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const admission = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    expect(admission).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { jobId: expect.any(String), reason: 'workspace-indexing', workspaceId } },
    });
    await blockedIndexStarted;

    const otherIndex = await driver.call('code_index', {
      workspace_path: otherRoot,
      workspace_id: recoveredWorkspaceId,
      background: true,
    });
    expect(otherIndex).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        details: {
          reason: 'workspace-indexing',
          workspaceId: recoveredWorkspaceId,
          blockedByWorkspaceId: workspaceId,
          queueState: 'queued',
        },
      },
    });
    if (!otherIndex.ok) expect(otherIndex.error.details).not.toHaveProperty('jobId');

    releaseBlockedIndex?.();
    await driver.stop();
  });

  it('never answers a forced code-index request with the running admission job (issue #460)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let releaseAdmission: (() => void) | undefined;
    const admissionBlocked = new Promise<void>((resolve) => { releaseAdmission = resolve; });
    let markAdmissionStarted: (() => void) | undefined;
    const admissionStarted = new Promise<void>((resolve) => { markAdmissionStarted = resolve; });
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 500,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        includeReconcileTools: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') {
            markAdmissionStarted?.();
            await admissionBlocked;
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'workspace-indexing' } },
    });
    await admissionStarted;
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string }>;
    };
    const admissionJobId = persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'running')!.jobId;

    // An idempotent refresh is still allowed to point at the running job.
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
      background: true,
    })).resolves.toMatchObject({ ok: true, value: { job_id: admissionJobId, status: 'running' } });

    // A forced rebuild is not what that admission runs, so it must not be
    // reported as a receipt for it.
    await expect(driver.call('code_index', {
      workspace_path: workspaceRoot,
      workspace_id: workspaceId,
      background: true,
      force: true,
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'workspace-indexing', workspaceId, jobId: admissionJobId } },
    });
    expect(calls.filter(({ tool }) => tool === 'code_index')).toHaveLength(1);

    // Memory repair is backed by provider memory state, not the code
    // generation the admission holds, so it must still reach the provider
    // instead of inheriting the CONFLICT (issue #470).
    await expect(driver.call('memory_reconcile', { workspace_id: workspaceId, dry_run: true })).resolves.toMatchObject({ ok: true });
    expect(calls.filter(({ tool }) => tool === 'memory_reconcile')).toHaveLength(1);

    releaseAdmission?.();
    await driver.stop();
  });

  it('keeps pre-edit fail-closed while a cold workspace index runs as a durable job', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 500,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index' && args.max_files === undefined) await new Promise((resolve) => setTimeout(resolve, 900));
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const admission = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    expect(admission).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { jobId: expect.any(String), reason: 'workspace-indexing' } },
    });
    expect(calls).not.toContain('pre_edit_context');
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/other.ts' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'workspace-indexing' } },
    });
    expect(calls.filter((tool) => tool === 'code_index')).toHaveLength(2);
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string }>;
    };
    const indexingJob = persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'running');
    expect(indexingJob).toBeDefined();
    await expect.poll(async () => {
      const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: indexingJob!.jobId });
      return status.ok && isRecord(status.value) ? status.value.status : 'unavailable';
    }).toBe('completed');
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((tool) => tool === 'pre_edit_context')).toHaveLength(1);
    await driver.stop();
  });

  it('heartbeats the admission job while the canonical source plan resolves', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let releasePlan: (() => void) | undefined;
    const planGate = new Promise<void>((resolve) => { releasePlan = resolve; });
    let markPlanStarted: (() => void) | undefined;
    const planStarted = new Promise<void>((resolve) => { markPlanStarted = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 5_000,
      // The durable store persists a heartbeat only once its clock moved a
      // second, so the stuck window and the hold below both outlast that
      // throttle. A shorter window would hide the defect behind the throttle.
      indexJobStuckTimeoutMs: 2_500,
      indexJobHeartbeatMs: 50,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      // A Goal's plan resolution hashes every manifest/view fence path, so it
      // is the one admission step that can outlast the stuck-job window. This
      // gate stands in for a workspace large enough to do that.
      codeIndexSourceProvider: async (): Promise<null> => {
        markPlanStarted?.();
        await planGate;
        return null;
      },
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') {
            return args.max_files !== undefined ? success('ok') : backgroundIndexStart(workspaceId);
          }
          if (tool === 'index_status') return completedIndexStatus(workspaceId);
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { reason: 'workspace-indexing' } },
    });
    await planStarted;
    // Outlast both the one-second heartbeat write throttle and the stuck-job
    // window, then run the admission check that reaps a wedged owner.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    await expect(driver.health()).resolves.toMatchObject({ ok: true });
    releasePlan?.();

    const jobsPath = path.join(dataRoot, 'thai-rag', 'index-jobs.json');
    await expect.poll(async () => {
      const persisted = JSON.parse(await readFile(jobsPath, 'utf8')) as {
        jobs: Array<{ workspaceId: string; status: string; error?: string }>;
      };
      const job = persisted.jobs.find((entry) => entry.workspaceId === workspaceId);
      return job === undefined ? 'missing' : `${job.status}:${job.error ?? ''}`;
    }, { timeout: 10_000 }).toBe('completed:');
    await driver.stop();
  }, 20_000);

  it('surfaces a failed admission instead of re-arming it while the cooldown is warm (issue #762)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ readonly tool: string; readonly args: Readonly<Record<string, unknown>> }> = [];
    let failAdmission = true;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 5_000,
      admissionFailureCooldownMs: 60_000,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index' && failAdmission) {
            return {
              structuredContent: {
                data: {
                  status: 'error',
                  errors: [{
                    code: 'data_owner_unavailable',
                    message: 'data-owner unavailable after bounded retry: timed out',
                    details: { retryable: true },
                  }],
                },
              },
            };
          }
          return success('ok');
        },
      }),
    });
    const admissionCalls = (): number => calls.filter(({ tool, args }) => tool === 'code_index' && args.max_files !== undefined).length;

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const first = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    expect(first).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', message: expect.stringContaining('data-owner unavailable after bounded retry: timed out') },
    });
    expect(admissionCalls()).toBe(1);

    const second = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    expect(second).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        details: {
          reason: 'workspace-indexing-failed',
          workspaceId,
          jobId: expect.any(String),
          failedAt: expect.any(String),
          retryAfter: expect.any(String),
          providerReason: 'data_owner_unavailable',
        },
      },
    });
    if (!second.ok) {
      expect(second.error.message).toContain('data-owner unavailable after bounded retry: timed out');
      expect(second.error.message).toContain('automatic retry at');
    }
    // The failed pass is surfaced, not started again: no second trial ran.
    expect(admissionCalls()).toBe(1);

    // An explicit code_index is caller intent and may retry immediately.
    failAdmission = false;
    await expect(driver.call('code_index', { workspace_path: workspaceRoot, workspace_id: workspaceId })).resolves.toMatchObject({ ok: true });
    await driver.stop();
  });

  it('re-arms a failed admission once the cooldown has elapsed (issue #762)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 5_000,
      admissionFailureCooldownMs: 0,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') calls.push(args.max_files === undefined ? 'background' : 'trial');
          if (tool === 'code_index') {
            return {
              structuredContent: {
                data: {
                  status: 'error',
                  errors: [{ code: 'data_owner_unavailable', message: 'data-owner unavailable after bounded retry: timed out', details: { retryable: true } }],
                },
              },
            };
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: false });
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: false });
    expect(calls.filter((call) => call === 'trial')).toHaveLength(2);
    await driver.stop();
  });

  it('uses the provider-owned background index job for cold workspace admission', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let completeIndex = false;
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      indexJobPollMs: 10,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index') {
            if (args.max_files !== undefined) return success('ok');
            if (args.background !== true) return structuredFailure('background_required');
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_admission', workspace_id: workspaceId },
            });
          }
          if (tool === 'index_status') {
            return success('index_status', {
              status: 'ok',
              data: completeIndex
                ? { status: 'done', job_id: 'idx_provider_admission', workspace_id: workspaceId, result: { indexed: 3 } }
                : { status: 'running', job_id: 'idx_provider_admission', workspace_id: workspaceId },
            });
          }
          return success(tool);
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const admission = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    expect(admission).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { jobId: expect.any(String), reason: 'workspace-indexing' } },
    });
    type PersistedIndexJob = { jobId: string; providerJobId?: string; workspaceId: string; status: string; reindexReason?: string };
    const readIndexingJob = async (): Promise<PersistedIndexJob | undefined> => {
      const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
        jobs: PersistedIndexJob[];
      };
      return persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'running');
    };
    // The admission call returns before the adopted provider job id is
    // persisted, so a single read raced the write and read as undefined on a
    // loaded machine. Wait for the row instead of assuming the ordering.
    await expect.poll(async () => (await readIndexingJob())?.providerJobId, { timeout: 5000, interval: 25 })
      .toBe('idx_provider_admission');
    const indexingJob = await readIndexingJob();
    expect(indexingJob).toMatchObject({
      providerJobId: 'idx_provider_admission',
      reindexReason: 'alias_created_or_repaired',
    });
    expect(calls.find(({ tool, args }) => tool === 'code_index' && args.background === true)?.args).toMatchObject({
      background: true,
      force: false,
    });

    completeIndex = true;
    await expect.poll(async () => {
      const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: indexingJob!.jobId });
      return status.ok && isRecord(status.value) ? status.value.status : 'unavailable';
    }).toBe('completed');
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter(({ tool }) => tool === 'code_index')).toHaveLength(2);
    expect(calls.some(({ tool }) => tool === 'index_status')).toBe(true);
    await driver.stop();
  });

  it('queues a cold workspace behind an unrelated provider-owned admission index without oversubscription', async () => {
    const dataRoot = await tempRoot();
    const rootWorkspace = { id: workspaceId, realRootPath: await tempRoot() };
    const goalWorkspace = { id: recoveredWorkspaceId, realRootPath: await tempRoot() };
    let rootComplete = false;
    let goalComplete = false;
    const activeProviderWorkspaces = new Set<string>();
    let maxActiveProviderWorkspaces = 0;
    const calls: Array<{ tool: string; workspaceId: unknown }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      callTimeoutMs: 250,
      indexJobPollMs: 10,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [rootWorkspace, goalWorkspace],
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          const requestedWorkspaceId = args.workspace_id;
          calls.push({ tool, workspaceId: requestedWorkspaceId });
          if (tool === 'code_index') {
            if (args.max_files !== undefined) return success('ok');
            if (args.background !== true) return structuredFailure('background_required');
            const id = String(requestedWorkspaceId);
            activeProviderWorkspaces.add(id);
            maxActiveProviderWorkspaces = Math.max(maxActiveProviderWorkspaces, activeProviderWorkspaces.size);
            const providerJobId = id === workspaceId ? 'idx_provider_root' : 'idx_provider_goal';
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: providerJobId, workspace_id: id },
            });
          }
          if (tool === 'index_status') {
            const id = String(requestedWorkspaceId);
            const complete = id === workspaceId ? rootComplete : goalComplete;
            const providerJobId = id === workspaceId ? 'idx_provider_root' : 'idx_provider_goal';
            if (complete) activeProviderWorkspaces.delete(id);
            return success('index_status', {
              status: 'ok',
              data: complete
                ? { status: 'done', job_id: providerJobId, workspace_id: id, result: { indexed: 1 } }
                : { status: 'running', job_id: providerJobId, workspace_id: id },
            });
          }
          return success(tool);
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    const rootAdmission = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/root.ts' });
    expect(rootAdmission).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { workspaceId, jobId: expect.any(String), reason: 'workspace-indexing' } },
    });

    const firstGoalAdmission = await driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/goal.ts' });
    const secondGoalAdmission = await driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/goal.ts' });
    for (const admission of [firstGoalAdmission, secondGoalAdmission]) {
      expect(admission).toMatchObject({
        ok: false,
        error: {
          code: 'CONFLICT',
          details: {
            reason: 'workspace-indexing',
            workspaceId: recoveredWorkspaceId,
            blockedByWorkspaceId: workspaceId,
            queueState: 'queued',
          },
        },
      });
      if (!admission.ok) expect(admission.error.details).not.toHaveProperty('jobId');
    }
    expect(calls.filter((call) => call.tool === 'code_index').map((call) => call.workspaceId)).toEqual([workspaceId, workspaceId]);

    rootComplete = true;
    await expect.poll(() => calls.filter((call) => call.tool === 'code_index' && call.workspaceId === recoveredWorkspaceId).length)
      .toBe(2);
    expect(maxActiveProviderWorkspaces).toBe(1);

    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string }>;
    };
    const goalJob = persisted.jobs.find((job) => job.workspaceId === recoveredWorkspaceId && job.status === 'running');
    expect(goalJob).toBeDefined();

    const whileGoalIndexes = await driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/goal.ts' });
    expect(whileGoalIndexes).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', details: { workspaceId: recoveredWorkspaceId, jobId: goalJob!.jobId, reason: 'workspace-indexing' } },
    });
    expect(calls.filter((call) => call.tool === 'code_index' && call.workspaceId === recoveredWorkspaceId)).toHaveLength(2);

    goalComplete = true;
    await expect.poll(async () => {
      const status = await driver.call('index_status', { workspace_id: recoveredWorkspaceId, job_id: goalJob!.jobId });
      return status.ok && isRecord(status.value) ? status.value.status : 'unavailable';
    }).toBe('completed');
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/goal.ts' }))
      .resolves.toMatchObject({ ok: true });
    expect(maxActiveProviderWorkspaces).toBe(1);
    await driver.stop();
  });

  it('admits a cold Goal workspace without waiting for an unrelated startup index', async () => {
    const dataRoot = await tempRoot();
    const rootWorkspace = { id: workspaceId, realRootPath: await tempRoot() };
    const goalWorkspace = { id: recoveredWorkspaceId, realRootPath: await tempRoot() };
    let releaseRootIndex: (() => void) | undefined;
    const rootIndexBlocked = new Promise<void>((resolve) => { releaseRootIndex = resolve; });
    const calls: Array<{ tool: string; workspaceId: unknown }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [rootWorkspace, goalWorkspace],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, workspaceId: args.workspace_id });
          if (tool === 'code_index' && args.workspace_id === workspaceId) await rootIndexBlocked;
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const goalEdit = driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/index.ts' });
    const admitted = await Promise.race([
      goalEdit,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
    ]);

    releaseRootIndex?.();
    await goalEdit;
    expect(admitted).toMatchObject({ ok: true });
    expect(calls.filter((call) => call.tool === 'code_index').map((call) => call.workspaceId)).toEqual([recoveredWorkspaceId, recoveredWorkspaceId]);
    await driver.stop();
  });

  it('keeps an unrelated workspace index failure observable without blocking a cold workspace', async () => {
    const dataRoot = await tempRoot();
    const rootWorkspace = { id: workspaceId, realRootPath: await tempRoot() };
    const goalWorkspace = { id: recoveredWorkspaceId, realRootPath: await tempRoot() };
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [rootWorkspace, goalWorkspace],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            return { content: [{ type: 'text', text: 'Error: root index timed out' }] };
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    expect(await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/root.ts' })).toMatchObject({ ok: false });
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string }>;
    };
    const failedRootJob = persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'failed');
    expect(failedRootJob).toBeDefined();
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: failedRootJob!.jobId }))
      .resolves.toMatchObject({ ok: true, value: { status: 'failed' } });
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/goal.ts' }))
      .resolves.toMatchObject({ ok: true });
    await driver.stop();
  });

  it('does not serve a relinked workspace from a stale index while another workspace reindexes', async () => {
    const dataRoot = await tempRoot();
    const originalRoot = await tempRoot();
    const relinkedRoot = await tempRoot();
    const otherRoot = await tempRoot();
    let currentReadyRoot = originalRoot;
    let blockRelinkIndex = false;
    let releaseBlockedIndex: (() => void) | undefined;
    const blockedIndex = new Promise<void>((resolve) => { releaseBlockedIndex = resolve; });
    let markBlockedIndexStarted: (() => void) | undefined;
    const blockedIndexStarted = new Promise<void>((resolve) => { markBlockedIndexStarted = resolve; });
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: currentReadyRoot },
        { id: workspaceId, realRootPath: otherRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === recoveredWorkspaceId && blockRelinkIndex) {
            markBlockedIndexStarted?.();
            await blockedIndex;
          }
          calls.push(`${tool}:${String(args.workspace_id ?? '')}`);
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    currentReadyRoot = relinkedRoot;
    blockRelinkIndex = true;
    const preEditCount = calls.filter((call) => call === `pre_edit_context:${recoveredWorkspaceId}`).length;
    const preEdit = driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' });
    await blockedIndexStarted;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.filter((call) => call === `pre_edit_context:${recoveredWorkspaceId}`)).toHaveLength(preEditCount);
    releaseBlockedIndex?.();
    await expect(preEdit).resolves.toMatchObject({ ok: true });
    expect(calls.at(-1)).toBe(`pre_edit_context:${recoveredWorkspaceId}`);
    await driver.stop();
  });

  it('does not bypass alias repair when a ready workspace source alias was replaced', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const otherRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: otherRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push(`${tool}:${String(args.workspace_id ?? '')}`);
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    const alias = path.join(dataRoot, 'thai-rag', 'sources', recoveredWorkspaceId);
    await unlink(alias);
    await symlink(otherRoot, alias);
    const priorPreEdits = calls.filter((call) => call === `pre_edit_context:${recoveredWorkspaceId}`).length;
    const preEdit = driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' });
    await expect(preEdit).resolves.toMatchObject({ ok: true });
    expect(calls.filter((call) => call === `pre_edit_context:${recoveredWorkspaceId}`)).toHaveLength(priorPreEdits + 1);
    await expect(realpath(alias)).resolves.toBe(await realpath(readyRoot));
    await driver.stop();
  });

  it('keeps failed index status available while another workspace remains usable', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const failedRoot = await tempRoot();
    let failedIndexCalls = 0;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: failedRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            failedIndexCalls += 1;
            return { content: [{ type: 'text', text: 'Error: index failed' }] };
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/fail.ts' })).resolves.toMatchObject({ ok: false });
    expect(failedIndexCalls).toBe(1);
    const jobsPath = path.join(dataRoot, 'thai-rag', 'index-jobs.json');
    let failedJobId: string | undefined;
    await expect.poll(async () => {
      const persisted = JSON.parse(await readFile(jobsPath, 'utf8')) as { jobs: Array<{ jobId: string; workspaceId: string; status: string }> };
      failedJobId = persisted.jobs.find((job) => job.workspaceId === workspaceId && job.status === 'failed')?.jobId;
      return failedJobId !== undefined;
    }).toBe(true);
    expect(failedJobId).toBeDefined();
    await expect(driver.call('index_status', { workspace_id: workspaceId, job_id: failedJobId })).resolves.toMatchObject({ ok: true, value: { status: 'failed' } });
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/probe.ts' })).resolves.toMatchObject({ ok: true });
    expect(failedIndexCalls).toBe(1);
    await driver.stop();
  });

  it('waits for an admitted index before completing stop', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let markIndexStarted: (() => void) | undefined;
    const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
    let releaseIndex: (() => void) | undefined;
    const indexBlocked = new Promise<void>((resolve) => { releaseIndex = resolve; });
    let indexActive = false;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index') {
            indexActive = true;
            markIndexStarted?.();
            await indexBlocked;
            indexActive = false;
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const admitted = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await indexStarted;
    let stopCompleted = false;
    const stopping = driver.stop().then((result) => {
      stopCompleted = true;
      return result;
    });
    await Promise.resolve();
    expect(stopCompleted).toBe(false);
    expect(indexActive).toBe(true);
    releaseIndex?.();
    expect((await admitted).ok).toBe(true);
    expect((await stopping).ok).toBe(true);
    expect(indexActive).toBe(false);
  });

  it('drains queued calls before closing the worker on stop', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let markIndexStarted: (() => void) | undefined;
    const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
    let releaseIndex: (() => void) | undefined;
    const indexBlocked = new Promise<void>((resolve) => { releaseIndex = resolve; });
    let closed = false;
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        onClose(connection): void { if (connection === 1) closed = true; },
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index') {
            markIndexStarted?.();
            await indexBlocked;
          }
          if (closed) throw new Error('worker called after close');
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const indexing = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await indexStarted;
    const call = driver.call('recall', { workspace_id: workspaceId, query: 'queued during stop' });
    const stopping = driver.stop();
    await Promise.resolve();
    expect(closed).toBe(false);
    releaseIndex?.();
    expect((await indexing).ok).toBe(true);
    expect((await call).ok).toBe(true);
    expect((await stopping).ok).toBe(true);
    expect(calls).toContain('recall');
    expect(closed).toBe(true);
  });

  it('fails closed when restarting same driver after stop', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });
    const options = { providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 };

    expect((await driver.start(options)).ok).toBe(true);
    expect((await driver.stop()).ok).toBe(true);
    const restarted = await driver.start(options);

    expect(restarted.ok).toBe(false);
    if (!restarted.ok) expect(restarted.error.message).toContain('cannot restart after stop');
  });

  it('serializes concurrent start and stop without opening work after shutdown', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let releaseWorkspaces: (() => void) | undefined;
    const workspacesBlocked = new Promise<void>((resolve) => { releaseWorkspaces = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => {
        await workspacesBlocked;
        return [{ id: workspaceId, realRootPath: workspaceRoot }];
      },
      clientFactory: clientFactory(),
    });
    const starting = driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });
    const stopping = driver.stop();

    releaseWorkspaces?.();
    expect((await starting).ok).toBe(false);
    expect((await stopping).ok).toBe(true);
  });

  it('skips stale alias sync when stop claims shutdown during refresh', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let workspaceReads = 0;
    let releaseRefresh: (() => void) | undefined;
    const refreshBlocked = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => {
        workspaceReads += 1;
        if (workspaceReads > 1) await refreshBlocked;
        return [{ id: workspaceId, realRootPath: workspaceRoot }];
      },
      clientFactory: clientFactory(),
    });
    const options = { providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 };

    expect((await driver.start(options)).ok).toBe(true);
    const refreshing = driver.call('recall', { workspace_id: workspaceId, query: 'refresh before stop' });
    await expect.poll(() => workspaceReads).toBe(2);
    const stopping = driver.stop();
    releaseRefresh?.();

    await refreshing;
    expect((await stopping).ok).toBe(true);
    await expect(realpath(path.join(dataRoot, 'thai-rag', 'sources', workspaceId))).resolves.toBe(await realpath(workspaceRoot));
  });

  it('restores previous alias when stop invalidates an in-flight reindex', async () => {
    const dataRoot = await tempRoot();
    const firstRoot = await tempRoot();
    const relinkedRoot = await tempRoot();
    let current = [{ id: workspaceId, realRootPath: firstRoot }];
    let markIndexStarted: (() => void) | undefined;
    const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
    let markRelinkIndexStarted: (() => void) | undefined;
    const relinkIndexStarted = new Promise<void>((resolve) => { markRelinkIndexStarted = resolve; });
    let indexCalls = 0;
    let releaseIndex: (() => void) | undefined;
    let indexBlocked = new Promise<void>((resolve) => { releaseIndex = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => current,
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index') {
            indexCalls += 1;
            if (indexCalls === 1) markIndexStarted?.();
            else markRelinkIndexStarted?.();
            await indexBlocked;
          }
          return success('indexed');
        },
      }),
    });
    const options = { providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 };

    expect((await driver.start(options)).ok).toBe(true);
    const initialIndex = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await indexStarted;
    releaseIndex?.();
    await initialIndex;
    current = [{ id: workspaceId, realRootPath: relinkedRoot }];
    indexBlocked = new Promise<void>((resolve) => { releaseIndex = resolve; });
    const refreshing = driver.call('recall', { workspace_id: workspaceId, query: 'relink before stop' });
    await relinkIndexStarted;
    const stopping = driver.stop();
    releaseIndex?.();

    await refreshing;
    expect((await stopping).ok).toBe(true);
    await expect(realpath(path.join(dataRoot, 'thai-rag', 'sources', workspaceId))).resolves.toBe(await realpath(firstRoot));
  });

  it('reports stop failure when stale alias restoration is unsafe', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let markIndexStarted: (() => void) | undefined;
    const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
    let releaseIndex: (() => void) | undefined;
    const indexBlocked = new Promise<void>((resolve) => { releaseIndex = resolve; });
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index') {
            markIndexStarted?.();
            await indexBlocked;
          }
          return success('indexed');
        },
      }),
    });
    const options = { providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 };

    expect((await driver.start(options)).ok).toBe(true);
    const indexing = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await indexStarted;
    const alias = path.join(dataRoot, 'thai-rag', 'sources', workspaceId);
    await rm(alias, { recursive: true, force: true });
    await mkdir(alias);
    const stopping = driver.stop();
    releaseIndex?.();
    await expect(indexing).resolves.toMatchObject({ ok: false });

    const stopped = await stopping;
    expect(stopped.ok).toBe(true);
    expect((await lstat(alias)).isSymbolicLink()).toBe(false);
  });

  it('indexes through the explicit UUID namespace when the directory basename differs', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          if (tool === 'code_index' || tool === 'recall') {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 20));
            inFlight -= 1;
          }
          return success(tool === 'code_index' ? 'indexed' : 'ok');
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    const scheduled = await driver.call('code_index', { workspace_path: workspaceRoot, force: false, background: true });
    expect(scheduled.ok).toBe(true);
    if (!scheduled.ok || !isRecord(scheduled.value) || typeof scheduled.value.job_id !== 'string') return;
    const foreground = driver.call('recall', { workspace_id: workspaceId, query: 'after index' });
    await foreground;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const status = await driver.call('index_status', { job_id: scheduled.value.job_id, workspace_id: workspaceId });

    expect(status.ok && isRecord(status.value) && status.value.status).toBe('completed');
    // Memory recall is deliberately served while a workspace admission pass
    // holds the indexer slot (#422), so one admission code_index and the
    // recall may overlap. Code-index calls themselves stay single-flight.
    expect(maxInFlight).toBeLessThanOrEqual(2);
    const indexCall = calls.find((call) => call.tool === 'code_index');
    expect(indexCall?.args).toMatchObject({
      workspace_path: workspaceRoot,
       workspace_id: workspaceId,
       background: false,

    });
    await driver.stop();
  });

  it('rejects arbitrary and foreign index status IDs without calling worker', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: workspaceId, realRootPath: workspaceRoot },
        { id: recoveredWorkspaceId, realRootPath: await tempRoot() },
      ],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          return success('unexpected-worker-call');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-a', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('index_status', { job_id: 'arbitrary-id', workspace_id: workspaceId })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    await expect(driver.call('index_status', { job_id: 'idx_umcp_missing', workspace_id: workspaceId })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    await expect(driver.call('index_status', { job_id: 'idx_umcp_missing', workspace_id: recoveredWorkspaceId })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    expect(calls).not.toContain('index_status');
    await driver.stop();
  });

  it('preserves noncanonical legacy index jobs as unavailable', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const filePath = path.join(dataRoot, 'thai-rag', 'index-jobs.json');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ schemaVersion: 1, jobs: [{
      jobId: 'idx_umcp_legacy_noncanonical',
      workspaceId: 'legacy-workspace-name',
      status: 'completed',
      force: false,
      startedAt: '2026-09-17T01:00:00.000Z',
      result: { indexed: 3 },
    }] }));
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-a', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('index_status', { job_id: 'idx_umcp_legacy_noncanonical', workspace_id: workspaceId })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { jobs: Array<Record<string, unknown>> };
    expect(persisted.jobs).toContainEqual(expect.objectContaining({
      jobId: 'idx_umcp_legacy_noncanonical',
      workspaceId: 'legacy-workspace-name',
      status: 'legacy-unavailable',
    }));
    await driver.stop();
  });

  it('rejects missing index status workspace scope', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          return success('indexed');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-a', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.call('index_status', { job_id: 'idx_umcp_any' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(calls).not.toContain('index_status');
    await driver.stop();
  });

  it('rejects a real job queried through a different workspace', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const otherWorkspaceRoot = await tempRoot();
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: workspaceId, realRootPath: workspaceRoot },
        { id: recoveredWorkspaceId, realRootPath: otherWorkspaceRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          calls.push(tool);
          return success('indexed');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-a', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const scheduled = await driver.call('code_index', { workspace_path: workspaceRoot, background: true });
    if (!scheduled.ok || !isRecord(scheduled.value) || typeof scheduled.value.job_id !== 'string') return;
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(driver.call('index_status', { job_id: scheduled.value.job_id, workspace_id: recoveredWorkspaceId })).resolves.toMatchObject({ ok: false, error: { code: 'FILE_NOT_FOUND' } });
    expect(calls).not.toContain('index_status');
    await driver.stop();
  });

  it('exposes a terminal receipt to a replacement provider owner without transferring active ownership', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> { return success(tool === 'code_index' ? 'indexed' : 'ok'); },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-a', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const scheduled = await first.call('code_index', { workspace_path: workspaceRoot, background: true });
    if (!scheduled.ok || !isRecord(scheduled.value) || typeof scheduled.value.job_id !== 'string') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await first.stop();

    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner-b', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('index_status', { job_id: scheduled.value.job_id, workspace_id: workspaceId })).resolves.toMatchObject({
      ok: true,
      value: { status: 'completed', ownerId: 'owner-a' },
    });
    await second.stop();
  });

  it('resolves pre-edit context through the UUID source alias', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const sourceFile = path.join(workspaceRoot, 'src', 'example.py');
    await mkdir(path.dirname(sourceFile), { recursive: true });
    await writeFile(sourceFile, 'def example():\n    return 1\n', 'utf8');
    const sourcesRoot = path.join(dataRoot, 'thai-rag', 'sources');
    const realSourceFile = await realpath(sourceFile);
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'pre_edit_context') {
            const requested = typeof args.file_path === 'string' ? args.file_path : '';
            const resolved = await realpath(path.join(sourcesRoot, requested)).catch(() => null);
            return success(resolved === realSourceFile ? 'context-found' : 'code_context: none');
          }
          return success(tool === 'code_index' ? 'indexed' : 'ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    expect((await driver.call('code_index', { workspace_path: workspaceRoot })).ok).toBe(true);
    const preEdit = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/example.py' });

    expect(preEdit).toMatchObject({ ok: true, value: { structuredContent: { result: 'context-found' } } });
    expect(await realpath(path.join(sourcesRoot, workspaceId))).toBe(await realpath(workspaceRoot));
    await driver.stop();
  });

  it.each([
    ['contract version', { contract_version: '2.0' }],
    ['fingerprint', { contract_fingerprint: 'wrong' }],
    ['generation', {
      embedding_index_generation: 2,
      generation: {
        contract: THAI_RAG_CONTRACT_FINGERPRINT,
        embedding: 'some-other-embedding',
        index: '2',
        storage: 'sqlite',
      },
    }],
  ])('fails closed on handshake %s mismatch', async (_name, change) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), ...change } }),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(false);
    await driver.stop();
  });

  it.each([
    ['missing contract version', { contract_version: undefined }],
    ['malformed compatibility range', { compatibility_range: { min: '1.0' } }],
  ])('fails closed on %s before provider activation', async (_name, change) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), ...change } }),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.details?.reason).toBe('malformed-handshake');
    await driver.stop();
  });

  it('accepts supported tagged model metadata for contract 1.0', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const tagged = {
      ...defaultHandshake(),
      embedding: { ...defaultHandshake().embedding as Record<string, unknown>, profile: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}:latest`, model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}:latest` },
      generation: { ...defaultHandshake().generation as Record<string, unknown>, embedding: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}:latest` },
    };
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: tagged }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await driver.stop();
  });

  it('starts and reports health for a PR25-shaped handshake without preprocessing version', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: pr25Handshake() }),
    });

    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({
      ok: true,
      value: { contractVersion: '1.0', indexJobContractVersion: '1.0' },
    });
    await expect(driver.health()).resolves.toMatchObject({
      ok: true,
      value: { contractVersion: '1.0', indexJobContractVersion: '1.0', embedding: { profile: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE } },
    });
    await driver.stop();
  });

  it('starts and reports health from a stdio JSON-text handshake envelope', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ jsonTextResponses: true }),
    });

    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({
      ok: true,
      value: { contractVersion: '1.0', indexJobContractVersion: '1.0' },
    });
    await expect(driver.health()).resolves.toMatchObject({
      ok: true,
      value: { contractVersion: '1.0', indexJobContractVersion: '1.0', embedding: { profile: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE } },
    });
    await driver.stop();
  });

  it('maps structured provider errors from a stdio JSON-text envelope', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        jsonTextResponses: true,
        async onCall(tool): Promise<unknown> {
          if (tool === 'recall') return jsonTextResponse({
            status: 'error',
            data: {
              workspace_id: workspaceId,
              errors: [{ code: 'workspace_scope_required', message: 'canonical workspace_id is required', details: {} }],
            },
          });
          return success('ok');
        },
      }),
    });

    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({ ok: true });
    await expect(driver.call('recall', { workspace_id: workspaceId, query: 'scope' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', details: { reason: 'workspace_scope_required' } },
    });
    await driver.stop();
  });

  it('rejects unsupported embedding dimension for contract 1.0', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const unsupported = { ...defaultHandshake(), embedding: { ...defaultHandshake().embedding as Record<string, unknown>, dimension: 1024 } };
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: unsupported }),
    });
    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({ ok: false, error: { details: { reason: 'embedding-metadata-invalid' } } });
    await driver.stop();
  });

  it('accepts production-shaped Thai-RAG provider handshake bridge', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const production = {
      ...defaultHandshake(),
      contract_version: '0.9',
      compatibility_range: { min: '0.9', max: '1.x' },
      legacy_adapter: 'thai-rag-provider-1.0-production-bridge',
      state: 'degraded',
      embedding: { profile: 'nomic-embed-text-v2-moe:latest', model: 'nomic-embed-text-v2-moe:latest', dimension: 768 },
      generation: { contract: THAI_RAG_CONTRACT_FINGERPRINT, embedding: 'nomic-embed-text-v2-moe:latest', index: 'unknown', storage: 'sqlite' },
      components: {
        worker_reachable: true,
        sqlite_available: true,
        fts_available: true,
        vector_store_available: false,
        embedder_available: false,
        lexical_retrieval_available: true,
        semantic_retrieval_available: false,
        active_jobs: [],
      },
    };
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: production }),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('exposes handshake diagnostics through health refresh', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), state: 'degraded', degraded_reasons: ['semantic-retrieval-unavailable'] } }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(driver.health()).resolves.toMatchObject({ ok: true, value: {
      contractVersion: '1.0',
      indexJobContractVersion: '1.0',
      compatibilityRange: { min: '1.0', max: '1.x' },
      contractFingerprint: THAI_RAG_CONTRACT_FINGERPRINT,
      generation: { contract: THAI_RAG_CONTRACT_FINGERPRINT, index: '1' },
      degradation: ['semantic-retrieval-unavailable'],
    } });
    await driver.stop();
  });

  it('exposes source-identity capability flags through health', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), revision_manifest: true, expected_hash_fence: false } }),
    });
    await expect(driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).resolves.toMatchObject({
      ok: true,
      value: { revisionManifest: true, expectedHashFence: false },
    });
    await expect(driver.health()).resolves.toMatchObject({
      ok: true,
      value: { revisionManifest: true, expectedHashFence: false },
    });
    await driver.stop();
  });

  it.each([
    ['revision_manifest', 'yes'],
    ['expected_hash_fence', 1],
  ])('fails closed on a malformed %s capability flag', async (flag, value) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ handshake: { ...defaultHandshake(), [flag]: value } }),
    });
    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.details?.reason).toBe('malformed-handshake');
    await driver.stop();
  });

  it('accepts provider schema drift when the versioned handshake is valid', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ schemaDrift: 'recall' }),
    });
    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });
    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('accepts provider scope schema drift when the versioned handshake is valid', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ scopeDrift: 'recall' }),
    });
    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });
    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('uses handshake metadata instead of raw code_index schema compatibility', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('starts when a valid handshake accompanies an old provider-shaped tool schema', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({ oldProviderSchema: true }),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('does not couple startup to legacy forget.category', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(true);
    await driver.stop();
  });

  it('rejects malformed workspace IDs before creating source aliases', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: '../outside', realRootPath: workspaceRoot }],
      clientFactory: clientFactory(),
    });

    const started = await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 });

    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('workspace ID is not canonical');
    await expect(access(path.join(dataRoot, 'thai-rag', 'sources'))).rejects.toThrow();
  });

  it('refreshes registered workspace roots without restarting the worker', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const recoveredRoot = await tempRoot();
    let current = [{ id: workspaceId, realRootPath: workspaceRoot }];
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => current,
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          return success('ok');
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    current = [{ id: recoveredWorkspaceId, realRootPath: recoveredRoot }];
    const result = await driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/index.ts' });

    expect(result.ok).toBe(true);
    expect(calls.some((call) => call.tool === 'code_index' && call.args.workspace_id === recoveredWorkspaceId && call.args.force === false)).toBe(true);
    expect(calls.at(-1)?.args).toMatchObject({ workspace_id: recoveredWorkspaceId, file_path: `${recoveredWorkspaceId}/src/index.ts` });
    await expect(access(path.join(dataRoot, 'thai-rag', 'sources', workspaceId))).rejects.toThrow();
    await expect(realpath(path.join(dataRoot, 'thai-rag', 'sources', recoveredWorkspaceId))).resolves.toBe(await realpath(recoveredRoot));
    await driver.stop();
  });

  it('reindexes a relinked workspace after a provider restart', async () => {
    const dataRoot = await tempRoot();
    const firstRoot = await tempRoot();
    const relinkedRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const createDriver = (root: string): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: root }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          return success('indexed');
        },
      }),
    });

    const first = createDriver(firstRoot);
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await first.stop();

    const second = createDriver(relinkedRoot);
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await expect.poll(() => calls.some((call) => call.tool === 'code_index' && call.args.workspace_id === workspaceId && call.args.force === false)).toBe(true);
    await second.stop();
  });

  it('uses incremental indexing when an unchanged workspace is reopened after a provider restart', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push({ tool, args });
          return success('indexed');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await first.stop();

    calls.length = 0;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.find((call) => call.tool === 'code_index')?.args.force).toBe(false);
    await second.stop();
  });

  it('restores the previous source alias when a relink reindex fails', async () => {
    const dataRoot = await tempRoot();
    const firstRoot = await tempRoot();
    const relinkedRoot = await tempRoot();
    let current = [{ id: workspaceId, realRootPath: firstRoot }];
    let failIndex = false;
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => current,
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index' && failIndex) return { content: [{ type: 'text', text: 'Error: index failed' }] };
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    current = [{ id: workspaceId, realRootPath: relinkedRoot }];
    failIndex = true;

    const result = await driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });

    expect(result.ok).toBe(false);
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as { jobs: Array<{ status: string; workspaceId: string }> };
    expect(persisted.jobs).toContainEqual(expect.objectContaining({ workspaceId, status: 'failed' }));
    await expect(realpath(path.join(dataRoot, 'thai-rag', 'sources', workspaceId))).resolves.toBe(await realpath(firstRoot));
    await driver.stop();
  });

  it('skips admission verification when the persisted source identity is unchanged across restarts', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const sourceIdentity = {
      repositoryIdentity: 'repo-a',
      gitCommonDirIdentity: 'git-a',
      worktreeIdentity: 'worktree-a',
      workspaceHead: 'a'.repeat(40),
      dirtyFingerprint: 'clean',
      stagedFingerprint: 'none',
    };
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      workspaceSourceIdentityProvider: async () => sourceIdentity,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index') {
            return args.max_files !== undefined ? success('ok') : backgroundIndexStart(workspaceId);
          }
          if (tool === 'index_status') return completedIndexStatus(workspaceId);
          if (tool === 'pre_edit_context') {
            return args.file_path === '.unified-mpc-verification-probe' ? snapshotPreEdit(workspaceId) : success('ok');
          }
          return success('ok');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((tool) => tool === 'code_index').length).toBeGreaterThan(0);
    await first.stop();

    calls.length = 0;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((tool) => tool === 'code_index')).toEqual([]);
    await second.stop();
  });

  it('re-verifies an unchanged workspace when its source identity changed', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    let head = 'a'.repeat(40);
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      workspaceSourceIdentityProvider: async () => ({
        repositoryIdentity: 'repo-a',
        gitCommonDirIdentity: 'git-a',
        worktreeIdentity: 'worktree-a',
        workspaceHead: head,
        dirtyFingerprint: 'clean',
        stagedFingerprint: 'none',
      }),
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index') {
            return args.max_files !== undefined ? success('ok') : backgroundIndexStart(workspaceId);
          }
          if (tool === 'index_status') return completedIndexStatus(workspaceId);
          if (tool === 'pre_edit_context') {
            return args.file_path === '.unified-mpc-verification-probe' ? snapshotPreEdit(workspaceId) : success('ok');
          }
          return success('ok');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await first.stop();

    head = 'b'.repeat(40);
    calls.length = 0;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((tool) => tool === 'code_index').length).toBeGreaterThan(0);
    await second.stop();
  });

  it('keeps memory writes usable while another workspace admission is running', async () => {
    const dataRoot = await tempRoot();
    const readyRoot = await tempRoot();
    const busyRoot = await tempRoot();
    let releaseIndex: (() => void) | undefined;
    const indexGate = new Promise<void>((resolve) => { releaseIndex = resolve; });
    let markIndexStarted: (() => void) | undefined;
    const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: recoveredWorkspaceId, realRootPath: readyRoot },
        { id: workspaceId, realRootPath: busyRoot },
      ],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          calls.push(`${tool}:${String(args.workspace_id ?? '')}`);
          if (tool === 'code_index' && args.workspace_id === workspaceId) {
            markIndexStarted?.();
            await indexGate;
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const busy = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await indexStarted;
    await expect(driver.call('remember', { workspace_id: recoveredWorkspaceId, content: 'memory remains usable' }))
      .resolves.toMatchObject({ ok: true });
    expect(calls).toContain(`remember:${recoveredWorkspaceId}`);
    releaseIndex?.();
    await busy;
    await driver.stop();
  });

  it('drains two queued workspaces and then stops creating verification jobs', async () => {
    const dataRoot = await tempRoot();
    const firstRoot = await tempRoot();
    const secondRoot = await tempRoot();
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const calls: string[] = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
        { id: workspaceId, realRootPath: firstRoot },
        { id: recoveredWorkspaceId, realRootPath: secondRoot },
      ],
      workspaceSourceIdentityProvider: async (workspace): Promise<WorkspaceSourceEvidenceIdentity> => ({
        repositoryIdentity: 'repo-a',
        gitCommonDirIdentity: 'git-a',
        worktreeIdentity: workspace.id,
        workspaceHead: workspace.id === workspaceId ? 'a'.repeat(40) : 'b'.repeat(40),
        dirtyFingerprint: 'clean',
        stagedFingerprint: 'none',
      }),
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          const target = String(args.workspace_id ?? '');
          calls.push(`${tool}:${target}`);
          if (tool === 'code_index') {
            if (args.max_files !== undefined) {
              if (target === workspaceId) {
                markFirstStarted?.();
                await firstGate;
              }
              return success('ok');
            }
            return backgroundIndexStart(target);
          }
          if (tool === 'index_status') return completedIndexStatus(target);
          if (tool === 'pre_edit_context') {
            return args.file_path === '.unified-mpc-verification-probe' ? snapshotPreEdit(target) : success('ok');
          }
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    const firstCall = driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' });
    await firstStarted;
    const queued = await driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/index.ts' });
    expect(queued.ok).toBe(false);
    releaseFirst?.();
    await firstCall;

    const verificationFile = (id: string): string => path.join(dataRoot, 'thai-rag', 'workspaces', id, 'verification.json');
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const ready = await access(verificationFile(recoveredWorkspaceId)).then(() => true, () => false);
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await expect(access(verificationFile(workspaceId))).resolves.toBeUndefined();
    await expect(access(verificationFile(recoveredWorkspaceId))).resolves.toBeUndefined();

    calls.length = 0;
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await expect(driver.call('pre_edit_context', { workspace_id: recoveredWorkspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((call) => call.startsWith('code_index:'))).toEqual([]);
    await driver.stop();
  }, 20_000);

  it('does not persist verification from a legacy 1.0 background start', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let codeIndexCalls = 0;
    const sourceIdentity = {
      repositoryIdentity: 'repo-a',
      gitCommonDirIdentity: 'git-a',
      worktreeIdentity: 'worktree-a',
      workspaceHead: 'a'.repeat(40),
      dirtyFingerprint: 'clean',
      stagedFingerprint: 'none',
    };
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      workspaceSourceIdentityProvider: async () => sourceIdentity,
      clientFactory: clientFactory({
        async onCall(tool): Promise<unknown> {
          if (tool === 'code_index') codeIndexCalls += 1;
          return success('ok');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await expect(access(path.join(dataRoot, 'thai-rag', 'workspaces', workspaceId, 'verification.json'))).rejects.toThrow();
    await first.stop();

    codeIndexCalls = 0;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(codeIndexCalls).toBeGreaterThan(0);
    await second.stop();
  }, 10_000);

  it('re-verifies without dropping the request session when the snapshot probe times out', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    const closed = new Set<number>();
    let probeStarted = false;
    let hangProbe = false;
    const sourceIdentity = {
      repositoryIdentity: 'repo-a',
      gitCommonDirIdentity: 'git-a',
      worktreeIdentity: 'worktree-a',
      workspaceHead: 'a'.repeat(40),
      dirtyFingerprint: 'clean',
      stagedFingerprint: 'none',
    };
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      snapshotProbeTimeoutMs: 25,
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      workspaceSourceIdentityProvider: async (): Promise<typeof sourceIdentity> => sourceIdentity,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        onClose(connection): void { closed.add(connection); },
        async onCall(tool, args): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index') {
            return args.max_files !== undefined ? success('ok') : backgroundIndexStart(workspaceId);
          }
          if (tool === 'index_status') return completedIndexStatus(workspaceId);
          if (tool === 'pre_edit_context') {
            if (args.file_path === '.unified-mpc-verification-probe') {
              probeStarted = true;
              if (hangProbe) return new Promise<never>(() => undefined);
              return snapshotPreEdit(workspaceId);
            }
            return success('ok');
          }
          return success('ok');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await first.stop();

    calls.length = 0;
    closed.clear();
    probeStarted = false;
    hangProbe = true;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);

    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });

    expect(probeStarted).toBe(true);
    expect(calls.filter((tool) => tool === 'code_index').length).toBeGreaterThan(0);
    // Connection 1 is the second driver's warm request session; the timed-out
    // probe must drop only its isolated child, never the request session.
    expect(closed.has(1)).toBe(false);
    await second.stop();
  }, 10_000);

  it('re-verifies when the persisted provider snapshot proof is unavailable', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const calls: string[] = [];
    let failNextSnapshotProbe = false;
    const sourceIdentity = {
      repositoryIdentity: 'repo-a',
      gitCommonDirIdentity: 'git-a',
      worktreeIdentity: 'worktree-a',
      workspaceHead: 'a'.repeat(40),
      dirtyFingerprint: 'clean',
      stagedFingerprint: 'none',
    };
    const createDriver = (): NativeThaiRagProviderDriver => new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      workspaceSourceIdentityProvider: async () => sourceIdentity,
      clientFactory: clientFactory({
        handshake: cancellableHandshake(),
        includeCancelIndex: true,
        async onCall(tool, args): Promise<unknown> {
          calls.push(tool);
          if (tool === 'code_index') {
            return args.max_files !== undefined ? success('ok') : backgroundIndexStart(workspaceId);
          }
          if (tool === 'index_status') return completedIndexStatus(workspaceId);
          if (tool === 'pre_edit_context') {
            if (args.file_path !== '.unified-mpc-verification-probe') return success('ok');
            if (failNextSnapshotProbe) {
              failNextSnapshotProbe = false;
              return snapshotPreEdit(workspaceId, 'stale-generation');
            }
            return snapshotPreEdit(workspaceId);
          }
          return success('ok');
        },
      }),
    });

    const first = createDriver();
    expect((await first.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(first.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await first.stop();

    calls.length = 0;
    failNextSnapshotProbe = true;
    const second = createDriver();
    expect((await second.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    await expect(second.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(calls.filter((tool) => tool === 'code_index').length).toBeGreaterThan(0);
    await second.stop();
  }, 10_000);
});

function clientFactory(options: {
  readonly onConnect?: (config: McpServerLaunchConfig, trace?: { readonly traceparent: string }) => void;
  readonly onCallTrace?: (tool: string, trace?: { readonly traceparent: string }) => void;
  readonly onClose?: (connection: number) => void;
  readonly onCall?: (tool: string, args: Readonly<Record<string, unknown>>, trace?: { readonly traceparent: string }) => Promise<unknown>;
  readonly handshake?: Record<string, unknown>;
  readonly scopeDrift?: string;
  readonly schemaDrift?: string;
  readonly oldProviderSchema?: boolean;
  readonly jsonTextResponses?: boolean;
  readonly includeCancelIndex?: boolean;
  readonly includeAdoptLegacyIndex?: boolean;
  readonly includeReconcileTools?: boolean;
} = {}): McpClientFactory {
  let connections = 0;
  return {
    async connect(config, _signal, trace): Promise<McpClientSession> {
      const connection = ++connections;
      options.onConnect?.(config, trace);
      return {
        async listTools(): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
          const advertisedTools = [
            ...productionToolNames,
            ...(options.includeCancelIndex ? ['cancel_index'] : []),
            ...(options.includeAdoptLegacyIndex ? ['adopt_legacy_index'] : []),
            ...(options.includeReconcileTools ? ['memory_reconcile', 'code_reconcile'] : []),
          ];
          return advertisedTools.map((name) => ({
            name,
            description: name,
            inputSchema: options.oldProviderSchema && name === 'code_index'
            ? { type: 'array' }
            : advertisedTools.includes(name) && name !== 'health' && name !== 'version' && name !== options.scopeDrift && name !== options.schemaDrift
            ? name === 'record_event'
              ? { type: 'object', properties: { workspace_id: { type: 'string' }, event_type: { type: 'string' }, content: { type: 'string' } }, required: ['workspace_id', 'event_type', 'content'] }
                : { type: 'object', properties: { workspace_id: { type: 'string' } }, required: ['workspace_id'] }
              : { type: 'object' },
          }));
        },
        async listResources(): Promise<[]> { return []; },
        async callTool(tool, args, _signal, _timeoutMs, trace): Promise<unknown> {
          options.onCallTrace?.(tool, trace);
          if (tool === 'version' || tool === 'health') {
            const data = options.handshake ?? defaultHandshake();
            return options.jsonTextResponses ? jsonTextResponse({ status: 'ok', data }) : success(tool, data);
          }
          return options.onCall === undefined ? success('ok') : options.onCall(tool, args, trace);
        },
        async close(): Promise<void> { options.onClose?.(connection); },
      };
    },
  };
}

function jsonTextResponse(payload: Record<string, unknown>): unknown {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function structuredFailure(code: string, retryable = false): unknown {
  return { structuredContent: { data: { status: 'error', errors: [{ code, message: code, details: retryable ? { retryable: true } : {} }] } } };
}

function success(result: string, data?: Record<string, unknown>): unknown {
  return {
    content: [{ type: 'text', text: result }],
    structuredContent: data === undefined ? { result } : { result, data },
  };
}

function backgroundIndexStart(workspace: string): unknown {
  return success('code_index', {
    status: 'ok',
    data: { status: 'running', job_id: `idx_${workspace}`, workspace_id: workspace },
  });
}

function completedIndexStatus(workspace: string): unknown {
  const generation = `gen-${workspace}`;
  return success('index_status', {
    status: 'ok',
    data: {
      status: 'done',
      job_id: `idx_${workspace}`,
      generation_id: generation,
      result: { status: 'ok', generation_id: generation, indexed: 0, skipped: 0, total_files: 0 },
    },
  });
}

function snapshotPreEdit(workspace: string, generation = `gen-${workspace}`): unknown {
  return success('pre_edit_context', {
    index_generation_id: generation,
    evidence: { storage: 'ready' },
  });
}

function defaultHandshake(): Record<string, unknown> {
  return {
    provider_id: 'thai-rag',
    provider_version: '0.1.0',
    contract_version: '1.0',
    compatibility_range: { min: '1.0', max: '1.x' },
    contract_fingerprint: THAI_RAG_CONTRACT_FINGERPRINT,
    index_job_contract_version: '1.0',
    capabilities: [...productionToolNames],
    workspace_scope_model: 'explicit_workspace_id',
    state: 'ready',
    workspace_ready: true,
    embedding_index_generation: 1,
    components: {
      worker_reachable: true,
      sqlite_available: true,
      fts_available: true,
      vector_store_available: true,
      embedder_available: true,
      lexical_retrieval_available: true,
      semantic_retrieval_available: true,
      active_jobs: [],
    },
    embedding: {
      profile: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
      model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`,
      dimension: 768,
      preprocessing_version: '1',
    },
    generation: {
      contract: THAI_RAG_CONTRACT_FINGERPRINT,
      embedding: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
      index: '1',
      storage: 'sqlite',
    },
  };
}

function cancellableHandshake(): Record<string, unknown> {
  const base = defaultHandshake();
  return {
    ...base,
    contract_fingerprint: THAI_RAG_CANCEL_CONTRACT_FINGERPRINT,
    index_job_contract_version: '1.1',
    capabilities: [...productionToolNames, THAI_RAG_CANCEL_CAPABILITY],
    generation: {
      ...(base.generation as Record<string, unknown>),
      contract: THAI_RAG_CANCEL_CONTRACT_FINGERPRINT,
    },
  };
}

function legacyAdoptionHandshake(): Record<string, unknown> {
  const base = defaultHandshake();
  return {
    ...base,
    contract_fingerprint: THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT,
    index_job_contract_version: '1.1',
    capabilities: [
      ...productionToolNames,
      THAI_RAG_CANCEL_CAPABILITY,
      THAI_RAG_LEGACY_ADOPTION_CAPABILITY,
    ],
    generation: {
      ...(base.generation as Record<string, unknown>),
      contract: THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT,
    },
  };
}

function pr25Handshake(): Record<string, unknown> {
  const handshake = defaultHandshake();
  const embedding = { ...(handshake.embedding as Record<string, unknown>) };
  delete embedding.preprocessing_version;
  return { ...handshake, embedding };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('startup demand-first reindex (issue-202 T8)', () => {
  it('follows a passing trial with background delta, never sync full force', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const codeIndexArgs: Array<Record<string, unknown>> = [];
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
      clientFactory: clientFactory({
        async onCall(tool, args): Promise<unknown> {
          if (tool === 'code_index') codeIndexArgs.push({ ...args });
          return success('ok');
        },
      }),
    });

    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    // Indexing is deferred until a scoped operation needs the workspace.
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    await driver.stop();
    // Trial first (bounded, sync), then background delta — no sync full-force.
    expect(codeIndexArgs.length).toBeGreaterThanOrEqual(2);
    expect(codeIndexArgs[0]).toMatchObject({ workspace_id: workspaceId, force: false, background: false });
    expect(codeIndexArgs[0]).toHaveProperty('max_files');
    const followups = codeIndexArgs.slice(1);
    expect(followups.length).toBeGreaterThan(0);
    for (const args of followups) {
      expect(args.background).toBe(true);
      expect(args.force).not.toBe(true);
    }
    // #137: every admission call (trial + delta) forwards the suppressions.
    for (const args of codeIndexArgs) {
      expect(args).toMatchObject({
        secret_suppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
      });
    }
  });
});

describe('canonical code_index source identity (#210 §13)', () => {
  const CANONICAL_REF = 'refs/remotes/origin/main';
  const REPOSITORY_ID = 'repo_abc123';
  const COMMIT = 'c'.repeat(40);
  const HELLO = 'hello\n';
  const WORLD = 'world\n';
  const DIRTY = 'dirty\n';
  const HELLO_HASH = sha256(HELLO);
  const WORLD_HASH = sha256(WORLD);
  const DIRTY_HASH = sha256(DIRTY);

  interface CapturedCall {
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
  }

  function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  async function write(root: string, relativePath: string, contents: string): Promise<void> {
    const target = path.join(root, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents, 'utf8');
  }

  async function seedSource(
    dataRoot: string,
    entries: ReadonlyArray<{ readonly path: string; readonly contentHash: string }>,
  ): Promise<StoredManifest> {
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const repositoryId = REPOSITORY_ID;
    const revisionId = `rev:v1:${'e'.repeat(64)}`;
    const treeOid = computeTreeOid(entries);
    const manifest: StoredManifest = {
      manifestId: canonicalManifestId({ repositoryId, revisionId, entries }),
      repositoryId,
      revisionId,
      commitSha: COMMIT,
      treeOid,
      targetRef: CANONICAL_REF,
      entries,
      createdAt: '2026-11-06T00:00:00.000Z',
    };
    await new CanonicalManifestStore(canonicalRoot, { strictReads: true }).put(manifest);
    await new CanonicalRefStore(canonicalRoot).promote(CANONICAL_REF, {
      expectedCurrent: null,
      current: null,
      target: { commitSha: COMMIT, treeOid, manifestId: manifest.manifestId },
      targetVerified: true,
    });
    return manifest;
  }

  function sourceEvidence(overrides: Partial<WorkspaceSourceEvidenceIdentity> = {}): WorkspaceSourceEvidenceIdentity {
    return {
      repositoryIdentity: 'repo-identity',
      gitCommonDirIdentity: 'git-common-identity',
      worktreeIdentity: 'worktree-identity',
      workspaceHead: COMMIT,
      dirtyFingerprint: '',
      stagedFingerprint: '',
      dirtyState: 'clean',
      deletedPaths: [],
      changedPaths: [],
      ...overrides,
    };
  }

  function canonicalHandshake(flags: {
    readonly revisionManifest?: boolean;
    readonly expectedHashFence?: boolean;
  } = {}): Record<string, unknown> {
    return {
      ...defaultHandshake(),
      revision_manifest: flags.revisionManifest ?? true,
      expected_hash_fence: flags.expectedHashFence ?? true,
    };
  }

  function createCanonicalDriver(options: {
    readonly dataRoot: string;
    readonly workspaceRoot: string;
    readonly calls: CapturedCall[];
    readonly lifecycleKind?: WorkspaceLifecycleKind;
    readonly goalId?: string;
    readonly handshake?: Record<string, unknown>;
    readonly evidence?: WorkspaceSourceEvidenceIdentity | null;
    readonly source?: { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null;
    readonly onCodeIndex?: (args: Readonly<Record<string, unknown>>) => unknown;
    readonly onTool?: (tool: string, args: Readonly<Record<string, unknown>>) => unknown;
    readonly includeCancelIndex?: boolean;
    readonly indexJobPollMs?: number;
    readonly secretSuppressionsProvider?: () => Promise<readonly SecretSuppression[]>;
  }): NativeThaiRagProviderDriver {
    return new NativeThaiRagProviderDriver({
      dataRoot: options.dataRoot,
      launchConfig: { command: '/python' },
      canonicalRoot: path.join(options.dataRoot, 'canonical'),
      ...(options.indexJobPollMs === undefined ? {} : { indexJobPollMs: options.indexJobPollMs }),
      ...(options.secretSuppressionsProvider === undefined ? {} : { secretSuppressionsProvider: options.secretSuppressionsProvider }),
      workspacesProvider: async (): Promise<readonly {
        id: string;
        rootPath: string;
        realRootPath: string;
        lifecycleKind?: WorkspaceLifecycleKind;
        goalId?: string;
      }[]> => [{
        id: workspaceId,
        rootPath: options.workspaceRoot,
        realRootPath: options.workspaceRoot,
        ...(options.lifecycleKind === undefined ? {} : { lifecycleKind: options.lifecycleKind }),
        ...(options.goalId === undefined ? {} : { goalId: options.goalId }),
      }],
      codeIndexSourceProvider: async () => options.source === undefined
        ? { canonicalRef: CANONICAL_REF, expectedRepositoryIds: [REPOSITORY_ID] }
        : options.source,
      workspaceSourceIdentityProvider: async () => (
        options.evidence === undefined ? sourceEvidence() : options.evidence
      ),
      clientFactory: clientFactory({
        handshake: options.handshake ?? canonicalHandshake(),
        ...(options.includeCancelIndex === true ? { includeCancelIndex: true } : {}),
        onCall: async (tool, args): Promise<unknown> => {
          options.calls.push({ tool, args });
          if (tool !== 'code_index') {
            return options.onTool === undefined ? success(tool) : options.onTool(tool, args);
          }
          return options.onCodeIndex === undefined
            ? success('code_index', { status: 'ok', indexed: 0 })
            : options.onCodeIndex(args);
        },
      }),
    });
  }

  /** The caller's demand pass, excluding startup admission's trial/delta calls. */
  function demandCalls(calls: readonly CapturedCall[]): Readonly<Record<string, unknown>>[] {
    return calls
      .filter(({ tool, args }) => tool === 'code_index' && args.background === false && args.max_files === undefined)
      .map(({ args }) => args);
  }

  /** The automatic admission pass: the bounded trial and the background delta. */
  function admissionCalls(calls: readonly CapturedCall[]): Readonly<Record<string, unknown>>[] {
    return calls
      .filter(({ tool, args }) => tool === 'code_index'
        && (args.max_files !== undefined || args.background === true))
      .map(({ args }) => args);
  }

  async function readAdmissionJob(dataRoot: string): Promise<{
    readonly jobId: string;
    readonly status: string;
    readonly providerJobId?: string;
    readonly result?: unknown;
  }> {
    const persisted = JSON.parse(await readFile(path.join(dataRoot, 'thai-rag', 'index-jobs.json'), 'utf8')) as {
      jobs: Array<{ jobId: string; workspaceId: string; status: string; providerJobId?: string; result?: unknown }>;
    };
    const job = persisted.jobs.find((entry) => entry.workspaceId === workspaceId);
    if (job === undefined) throw new Error('admission job not found');
    return job;
  }

  async function startCanonicalDriver(
    driver: NativeThaiRagProviderDriver,
    dataRoot: string,
  ): Promise<void> {
    const started = await driver.start({
      providerRoot: path.join(dataRoot, 'thai-rag'),
      ownerId: 'owner',
      providerVersion: '4.61.0',
      embeddingIndexGeneration: 1,
    });
    expect(started.ok).toBe(true);
  }

  it('forwards the exact source identity and live fence for a clean checkout', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    const args = demand[0]!;
    expect(args.source_identity).toEqual({
      repository_id: REPOSITORY_ID,
      manifest_id: manifest.manifestId,
      revision_id: manifest.revisionId,
      commit_sha: COMMIT,
      tree_oid: manifest.treeOid,
      ref: CANONICAL_REF,
    });
    expect(args.expected_paths).toEqual({
      'src/a.ts': HELLO_HASH,
      'src/b.ts': WORLD_HASH,
    });
    expect(args).not.toHaveProperty('deleted_paths');
    // Unified-side state must never be forwarded: the child refuses unknown fields.
    expect(args).not.toHaveProperty('canonical_binding');
    expect(args).not.toHaveProperty('canonical_fence');
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'bound', canonical_fence: 'fenced' },
    });
    // Admission makes the same canonical claim as the demand pass (#210 §13
    // rollout step 5): the bounded trial and the delta both name the source.
    const admission = admissionCalls(calls);
    expect(admission.length).toBeGreaterThan(0);
    for (const callArgs of admission) {
      expect(callArgs.source_identity).toEqual({
        repository_id: REPOSITORY_ID,
        manifest_id: manifest.manifestId,
        revision_id: manifest.revisionId,
        commit_sha: COMMIT,
        tree_oid: manifest.treeOid,
        ref: CANONICAL_REF,
      });
      expect(callArgs.expected_paths).toEqual({
        'src/a.ts': HELLO_HASH,
        'src/b.ts': WORLD_HASH,
      });
      expect(callArgs).not.toHaveProperty('deleted_paths');
      expect(callArgs).not.toHaveProperty('canonical_binding');
      expect(callArgs).not.toHaveProperty('canonical_fence');
    }
    await driver.stop();
  });

  it('binds the recorded provider generation to its manifest and releases it when unbound', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    let evidence = sourceEvidence();
    let generation = 'gen-1';
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls: [],
      onCodeIndex: () => success('code_index', { status: 'ok', indexed: 2, generation_id: generation }),
      get evidence() { return evidence; },
    });
    await startCanonicalDriver(driver, dataRoot);
    const ledger = new ProviderGenerationLedger(path.join(dataRoot, 'canonical'));

    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({ ok: true });
    expect(await ledger.get(workspaceId)).toMatchObject({
      generationId: 'gen-1',
      manifestId: manifest.manifestId,
      repositoryId: REPOSITORY_ID,
    });

    // Reusing the recorded generation proves nothing was replaced: the row
    // must survive even though this request could not claim the manifest.
    evidence = sourceEvidence({
      dirtyState: 'dirty',
      changedPaths: ['src/a.ts'],
      deletedPaths: [],
    });
    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({ ok: true });
    expect(await ledger.get(workspaceId)).toMatchObject({
      generationId: 'gen-1',
      manifestId: manifest.manifestId,
    });

    // A different generation built from bytes the canonical view cannot claim
    // releases the row instead of retaining a manifest it no longer serves.
    generation = 'gen-2';
    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({ ok: true });
    expect(await ledger.get(workspaceId)).toBeNull();
    await driver.stop();
  });

  it('binds only a publication that echoes the identity the request fenced', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const handedOff = {
      repository_id: REPOSITORY_ID,
      manifest_id: manifest.manifestId,
      revision_id: manifest.revisionId,
      commit_sha: COMMIT,
      tree_oid: manifest.treeOid,
      ref: CANONICAL_REF,
    };
    let echoed: Record<string, unknown> = handedOff;
    let generation = 'gen-1';
    let unfencedPaths: string[] | undefined = undefined;
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls: [],
      onCodeIndex: () => success('code_index', {
        status: 'ok',
        indexed: 2,
        generation_id: generation,
        source_identity: echoed,
        ...(unfencedPaths === undefined ? {} : { unfenced_paths: unfencedPaths }),
      }),
    });
    await startCanonicalDriver(driver, dataRoot);
    const ledger = new ProviderGenerationLedger(path.join(dataRoot, 'canonical'));

    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({ ok: true });
    expect(await ledger.get(workspaceId)).toMatchObject({
      generationId: 'gen-1',
      manifestId: manifest.manifestId,
    });

    // The provider published under a different manifest than the one this
    // request fenced. The index is already live, so the pass still succeeds,
    // but the row must not claim a source identity nothing proved.
    generation = 'gen-2';
    echoed = { ...handedOff, manifest_id: `man:v1:${'f'.repeat(64)}` };
    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({
        ok: true,
        value: {
          structuredContent: {
            canonical_binding: 'bound',
            canonical_binding_reason: 'provider_handoff_mismatch',
          },
        },
      });
    expect(await ledger.get(workspaceId)).toBeNull();

    // The identity can match while the fence still disagrees (a publication
    // naming a path the request never fenced). The reason names the handoff
    // decision, not only the identity, so it stays truthful here too.
    generation = 'gen-3';
    echoed = handedOff;
    unfencedPaths = ['src/never-fenced.ts'];
    await expect(driver.call('code_index', { workspace_id: workspaceId, workspace_path: workspaceRoot }))
      .resolves.toMatchObject({
        ok: true,
        value: {
          structuredContent: {
            canonical_binding: 'bound',
            canonical_binding_reason: 'provider_handoff_mismatch',
          },
        },
      });
    expect(await ledger.get(workspaceId)).toBeNull();
    await driver.stop();
  });

  it('anchors a cancellable admission generation and records its binding', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      onCodeIndex: (args) => {
        if (args.max_files !== undefined) return success('code_index', { status: 'ok', indexed: 3 });
        if (args.mode === 'delta') {
          return success('code_index', {
            status: 'ok',
            data: { status: 'running', job_id: 'idx_admission_bound', workspace_id: workspaceId },
          });
        }
        return success('code_index', { status: 'ok', indexed: 2 });
      },
      onTool: (tool, args) => (tool === 'index_status'
        ? success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: { status: 'ok', indexed: 2 },
          },
        })
        : success(tool)),
    });
    await startCanonicalDriver(driver, dataRoot);

    // A workspace-scoped call triggers the automatic admission pass.
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });

    const admission = admissionCalls(calls);
    expect(admission).toHaveLength(2);
    for (const args of admission) {
      expect(args.source_identity).toEqual({
        repository_id: REPOSITORY_ID,
        manifest_id: manifest.manifestId,
        revision_id: manifest.revisionId,
        commit_sha: COMMIT,
        tree_oid: manifest.treeOid,
        ref: CANONICAL_REF,
      });
      expect(args.expected_paths).toEqual({
        'src/a.ts': HELLO_HASH,
        'src/b.ts': WORLD_HASH,
      });
      expect(args).not.toHaveProperty('canonical_binding');
    }
    expect(admission[0]!.max_files).toBe(3);
    expect(admission[1]).toMatchObject({ background: true, mode: 'delta' });

    const job = await readAdmissionJob(dataRoot);
    expect(job.status).toBe('completed');
    const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: job.jobId });
    expect(status).toMatchObject({
      ok: true,
      value: {
        status: 'completed',
        result: { status: 'ok', indexed: 2, canonical_binding: 'bound', canonical_fence: 'fenced' },
      },
    });
    await driver.stop();
  });

  it('reports a released generation when an admission pass echoes a different identity', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls: [],
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      onCodeIndex: (args) => (args.max_files !== undefined
        ? success('code_index', { status: 'ok', indexed: 3 })
        : success('code_index', {
          status: 'ok',
          data: { status: 'running', job_id: 'idx_admission_mismatch', workspace_id: workspaceId },
        })),
      onTool: (tool, args) => (tool === 'index_status'
        ? success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: {
              status: 'ok',
              indexed: 2,
              generation_id: 'gen-mismatch',
              source_identity: {
                repository_id: REPOSITORY_ID,
                manifest_id: `man:v1:${'f'.repeat(64)}`,
                revision_id: manifest.revisionId,
                commit_sha: COMMIT,
                tree_oid: manifest.treeOid,
                ref: CANONICAL_REF,
              },
            },
          },
        })
        : success(tool)),
    });
    await startCanonicalDriver(driver, dataRoot);
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });

    // The monitor path records the generation from the job's terminal result,
    // not from the synchronous call, so the release reason has to survive here
    // too instead of only on the direct `code_index` path.
    const job = await readAdmissionJob(dataRoot);
    const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: job.jobId });
    expect(status).toMatchObject({
      ok: true,
      value: {
        status: 'completed',
        result: {
          canonical_binding: 'bound',
          canonical_binding_reason: 'provider_handoff_mismatch',
        },
      },
    });
    const ledger = new ProviderGenerationLedger(path.join(dataRoot, 'canonical'));
    expect(await ledger.get(workspaceId)).toBeNull();
    await driver.stop();
  });

  it('reports a released generation when an explicit background pass echoes a different identity', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls: [],
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      onCodeIndex: () => success('code_index', {
        status: 'ok',
        data: { status: 'running', job_id: 'idx_explicit_mismatch', workspace_id: workspaceId },
      }),
      onTool: (tool, args) => (tool === 'index_status'
        ? success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: {
              status: 'ok',
              indexed: 2,
              generation_id: 'gen-mismatch',
              source_identity: {
                repository_id: REPOSITORY_ID,
                manifest_id: `man:v1:${'f'.repeat(64)}`,
                revision_id: manifest.revisionId,
                commit_sha: COMMIT,
                tree_oid: manifest.treeOid,
                ref: CANONICAL_REF,
              },
            },
          },
        })
        : success(tool)),
    });
    await startCanonicalDriver(driver, dataRoot);

    // A cancellable explicit background pass records the generation from the
    // monitor's terminal poll, not from the start call, so the release reason
    // has to be merged on that path as well.
    const started = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      background: true,
    });
    expect(started).toMatchObject({ ok: true, value: { status: 'running', canonical_binding: 'bound' } });
    if (!started.ok || !isRecord(started.value) || typeof started.value.job_id !== 'string') {
      throw new Error('missing local job id');
    }
    let terminal: Awaited<ReturnType<typeof driver.call>> | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      terminal = await driver.call('index_status', { workspace_id: workspaceId, job_id: started.value.job_id });
      if (terminal.ok && isRecord(terminal.value) && terminal.value.status === 'completed') break;
    }
    expect(terminal).toMatchObject({
      ok: true,
      value: {
        status: 'completed',
        result: {
          canonical_binding: 'bound',
          canonical_binding_reason: 'provider_handoff_mismatch',
        },
      },
    });
    const ledger = new ProviderGenerationLedger(path.join(dataRoot, 'canonical'));
    expect(await ledger.get(workspaceId)).toBeNull();
    await driver.stop();
  });

  it('fences live bytes and declares deletions on an automatic admission', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    // The worktree holds bytes the manifest does not describe and a tracked
    // deletion; the admission pass must fence the live byte and declare the
    // removal instead of claiming the revision.
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      evidence: sourceEvidence({
        dirtyState: 'dirty',
        deletedPaths: ['src/b.ts'],
        changedPaths: ['src/a.ts', 'src/b.ts'],
      }),
    });
    await startCanonicalDriver(driver, dataRoot);
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });

    const admission = admissionCalls(calls);
    expect(admission.length).toBeGreaterThan(0);
    for (const args of admission) {
      expect(args).not.toHaveProperty('source_identity');
      expect(args.expected_paths).toEqual({ 'src/a.ts': DIRTY_HASH });
      expect(args.deleted_paths).toEqual(['src/b.ts']);
    }

    const job = await readAdmissionJob(dataRoot);
    expect(job.status).toBe('completed');
    const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: job.jobId });
    const completed = status.ok && isRecord(status.value) ? status.value : {};
    const result = isRecord(completed.result) ? completed.result : {};
    expect(completed.status).toBe('completed');
    expect(result.structuredContent).toMatchObject({
      canonical_binding: 'dirty',
      canonical_fence: 'fenced',
    });
    await driver.stop();
  });

  it('binds an admitted Goal on its automatic admission generation', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    await overlays.upsert(workspaceId, { path: 'src/a.ts', kind: 'modified', contentHash: DIRTY_HASH });
    await overlays.upsert(workspaceId, { path: 'src/b.ts', kind: 'deleted', contentHash: null });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      evidence: sourceEvidence({
        dirtyState: 'dirty',
        deletedPaths: ['src/b.ts'],
        changedPaths: ['src/a.ts', 'src/b.ts'],
      }),
      onCodeIndex: (args) => (args.max_files !== undefined
        ? success('code_index', { status: 'ok', indexed: 3 })
        : success('code_index', {
          status: 'ok',
          data: { status: 'running', job_id: 'idx_admission_goal', workspace_id: workspaceId },
        })),
      onTool: (tool, args) => (tool === 'index_status'
        ? success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: { status: 'ok', indexed: 2 },
          },
        })
        : success(tool)),
    });
    await startCanonicalDriver(driver, dataRoot);
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });

    const admission = admissionCalls(calls);
    expect(admission).toHaveLength(2);
    for (const args of admission) {
      expect(args.source_identity).toMatchObject({
        repository_id: REPOSITORY_ID,
        manifest_id: manifest.manifestId,
        commit_sha: COMMIT,
        ref: CANONICAL_REF,
      });
      expect(args.expected_paths).toEqual({ 'src/a.ts': DIRTY_HASH });
      expect(args.deleted_paths).toEqual(['src/b.ts']);
    }

    const job = await readAdmissionJob(dataRoot);
    const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: job.jobId });
    expect(status).toMatchObject({
      ok: true,
      value: {
        status: 'completed',
        result: { status: 'ok', indexed: 2, canonical_binding: 'bound', canonical_fence: 'fenced' },
      },
    });
    await driver.stop();
  });

  it('does not claim the admission anchor after a provider-loss restart', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const deltaStarts: Readonly<Record<string, unknown>>[] = [];
    const restartStarts: Readonly<Record<string, unknown>>[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      onCodeIndex: (args) => {
        if (args.max_files !== undefined) return success('code_index', { status: 'ok', indexed: 3 });
        if (args.mode === 'delta') {
          deltaStarts.push(args);
          return success('code_index', {
            status: 'ok',
            data: { status: 'running', job_id: 'idx_admission_lost_1', workspace_id: workspaceId },
          });
        }
        restartStarts.push(args);
        return success('code_index', {
          status: 'ok',
          data: { status: 'running', job_id: 'idx_admission_lost_2', workspace_id: workspaceId },
        });
      },
      onTool: (tool, args) => {
        if (tool !== 'index_status') return success(tool);
        if (args.job_id === 'idx_admission_lost_1') return structuredFailure('index job is unknown');
        return success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: { status: 'ok', indexed: 1 },
          },
        });
      },
    });
    await startCanonicalDriver(driver, dataRoot);
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });

    expect(deltaStarts).toHaveLength(1);
    expect(deltaStarts[0]!.source_identity).toMatchObject({ commit_sha: COMMIT });
    expect(deltaStarts[0]!.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(restartStarts).toHaveLength(1);
    expect(restartStarts[0]).toMatchObject({ background: true });
    expect(restartStarts[0]).not.toHaveProperty('source_identity');
    expect(restartStarts[0]).not.toHaveProperty('expected_paths');

    const job = await readAdmissionJob(dataRoot);
    expect(job.providerJobId).toBe('idx_admission_lost_2');
    const status = await driver.call('index_status', { workspace_id: workspaceId, job_id: job.jobId });
    expect(status).toMatchObject({
      ok: true,
      value: { status: 'completed', result: { status: 'ok', indexed: 1 } },
    });
    // The replacement sent no identity or fence, so the ledger must not keep
    // the anchor the original admission call resolved.
    const completed = status.ok && isRecord(status.value) && isRecord(status.value.result) ? status.value.result : {};
    expect(completed).not.toHaveProperty('canonical_binding');
    expect(completed).not.toHaveProperty('canonical_fence');
    await driver.stop();
  });

  it.each([
    ['a provider with no source port', null],
    ['a checkout without an origin', { canonicalRef: CANONICAL_REF, expectedRepositoryIds: null }],
  ])('records absent and sends nothing for %s', async (_label, source) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      source: source as { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null,
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    expect(args).not.toHaveProperty('expected_paths');
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'absent', canonical_fence: 'none' },
    });
    await driver.stop();
  });

  it('refuses an automatic admission against a corrupt canonical store', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    await writeFile(
      path.join(dataRoot, 'canonical', 'refs', 'remotes', 'origin', 'main.json'),
      '{not json',
      'utf8',
    );
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    // A corrupt store is not "never promoted": the admission refuses before
    // any trial or delta reaches the child.
    const result = await driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INTERNAL_ERROR');
    expect(result.error.details).toMatchObject({ reason: 'canonical_source_invalid' });
    expect(calls.filter(({ tool }) => tool === 'code_index')).toHaveLength(0);
    const job = await readAdmissionJob(dataRoot);
    expect(job.status).toBe('failed');
    await driver.stop();
  });

  it('refuses a corrupt canonical ref instead of reading it as never promoted', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);
    // Admit once against the healthy store so only the demand pass below meets
    // the corrupt ref; admission has its own refusal test.
    await expect(driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    })).resolves.toMatchObject({ ok: true });
    await writeFile(
      path.join(dataRoot, 'canonical', 'refs', 'remotes', 'origin', 'main.json'),
      '{not json',
      'utf8',
    );

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INTERNAL_ERROR');
    expect(result.error.details).toMatchObject({ reason: 'canonical_source_invalid' });
    expect(demandCalls(calls)).toHaveLength(0);
    await driver.stop();
  });

  it('fences live bytes and declares tracked deletions for a dirty plain checkout', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    // The worktree holds bytes the manifest does not describe: a scoped request
    // must fence them live instead of declaring the committed hash, which the
    // provider would report as `stale_index`.
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      evidence: sourceEvidence({ dirtyState: 'dirty', deletedPaths: ['src/b.ts'] }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      paths: ['src/a.ts', 'src/b.ts'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    expect(args.expected_paths).toEqual({ 'src/a.ts': DIRTY_HASH });
    expect(args.deleted_paths).toEqual(['src/b.ts']);
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_fence: 'fenced' },
    });
    await driver.stop();
  });

  it('does not stale a full request because one tracked file is dirty', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    await write(workspaceRoot, 'src/b.ts', WORLD);
    await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      evidence: sourceEvidence({ dirtyState: 'dirty' }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    // The unchanged leaf keeps its manifest hash; only the drifted one is live.
    expect(args.expected_paths).toEqual({
      'src/a.ts': DIRTY_HASH,
      'src/b.ts': WORLD_HASH,
    });
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_fence: 'fenced' },
    });
    await driver.stop();
  });

  it('refuses a requested path that exists in neither the worktree nor the view', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      evidence: sourceEvidence({ dirtyState: 'dirty', workspaceHead: '9'.repeat(40) }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      paths: ['src/missing.ts'],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_INPUT');
    expect(result.error.details).toMatchObject({
      reason: 'canonical_source_unknown_path',
      path: 'src/missing.ts',
    });
    expect(demandCalls(calls)).toHaveLength(0);
    await driver.stop();
  });

  it('tombstones a manifest path that is secret-bearing on disk (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/seeded.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/seeded.ts', contentHash: HELLO_HASH },
    ]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_binding_reason: 'secret_path_excluded' },
    });
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    // The secret is stripped from the fence and declared deleted; the clean file still fences.
    expect(demand[0]).toMatchObject({
      expected_paths: { 'src/a.ts': HELLO_HASH },
      deleted_paths: ['src/seeded.ts'],
    });
    expect(demand[0]).not.toHaveProperty('source_identity');
    await driver.stop();
  });

  it('tombstones a scoped secret path instead of forwarding it (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/seeded.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      evidence: sourceEvidence({ dirtyState: 'dirty', workspaceHead: '9'.repeat(40) }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      paths: ['src/seeded.ts'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    // The secret is not forwarded in `paths` (filtering to empty omits the field, so the scan
    // is full but tombstone-hidden at publish) and is declared deleted instead.
    expect(demand[0]).not.toHaveProperty('paths');
    expect(demand[0]).toMatchObject({ deleted_paths: ['src/seeded.ts'] });
    await driver.stop();
  });

  it('still indexes a clean tree after the secret gate (#137 control)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(demandCalls(calls)).toHaveLength(1);
    expect(demandCalls(calls)[0]).toMatchObject({
      expected_paths: { 'src/a.ts': HELLO_HASH },
    });
    await driver.stop();
  });

  it('tombstones a tracked secret file on an absent-binding full index (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/seeded.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    await execFileAsync('git', ['init', '-q'], { cwd: workspaceRoot });
    await execFileAsync('git', ['add', '-A'], { cwd: workspaceRoot });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      source: null as { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null,
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'absent', canonical_fence: 'none' },
    });
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({ deleted_paths: ['src/seeded.ts'] });
    expect(demand[0]).not.toHaveProperty('expected_paths');
    await driver.stop();
  });

  it('tombstones a staged secret outside the manifest on a same-HEAD full index (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/seeded.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    await execFileAsync('git', ['init', '-q'], { cwd: workspaceRoot });
    await execFileAsync('git', ['add', '-A'], { cwd: workspaceRoot });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_binding_reason: 'secret_path_excluded' },
    });
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({
      expected_paths: { 'src/a.ts': HELLO_HASH },
      deleted_paths: ['src/seeded.ts'],
    });
    await driver.stop();
  });

  it('restarts a lost index job with the now-secret file tombstoned (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const deltaStarts: Readonly<Record<string, unknown>>[] = [];
    const restartStarts: Readonly<Record<string, unknown>>[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: { ...cancellableHandshake(), revision_manifest: true, expected_hash_fence: true },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      secretSuppressionsProvider: async (): Promise<readonly SecretSuppression[]> => [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
      onCodeIndex: async (args) => {
        if (args.max_files !== undefined) return success('code_index', { status: 'ok', indexed: 3 });
        if (args.mode === 'delta') {
          deltaStarts.push(args);
          // The secret lands after admission planned cleanly, inside the restart window.
          await write(workspaceRoot, 'src/a.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
          return success('code_index', {
            status: 'ok',
            data: { status: 'running', job_id: 'idx_secret_1', workspace_id: workspaceId },
          });
        }
        restartStarts.push(args);
        return success('code_index', {
          status: 'ok',
          data: { status: 'running', job_id: 'idx_secret_2', workspace_id: workspaceId },
        });
      },
      onTool: (tool, args) => {
        if (tool !== 'index_status') return success(tool);
        if (args.job_id === 'idx_secret_1') return structuredFailure('index job is unknown');
        return success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: { status: 'ok', indexed: 1 },
          },
        });
      },
    });
    await startCanonicalDriver(driver, dataRoot);
    await driver.call('pre_edit_context', {
      workspace_id: workspaceId,
      file_path: 'src/a.ts',
    }).catch(() => undefined);
    await expect.poll(() => deltaStarts.length, { timeout: 2000 }).toBe(1);
    // The monitor sees the lost job within a poll or two; the restart replays with the
    // now-secret file declared deleted instead of indexing it raw.
    await expect.poll(() => restartStarts.length, { timeout: 2000 }).toBe(1);
    expect(restartStarts[0]).toMatchObject({ deleted_paths: ['src/a.ts'] });
    // #137: the restart replay forwards the suppressions too.
    expect(restartStarts[0]).toMatchObject({
      secret_suppressions: [{ path: 'docs/example.ts', kinds: ['aws-access-key'] }],
    });
    await driver.stop();
  });

  it('tombstones the only fenced path without sending identity or fence (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const secret = 'export const key = "AKIAIOSFODNN7EXAMPLE";\n';
    await write(workspaceRoot, 'src/seeded.ts', secret);
    // Manifest hash matches the secret bytes: clean same-revision checkout, so the base plan
    // is `bound` carrying identity + fence — the downgrade must strip both.
    await seedSource(dataRoot, [{ path: 'src/seeded.ts', contentHash: sha256(secret) }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({ dataRoot, workspaceRoot, calls });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_binding_reason: 'secret_path_excluded' },
    });
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({ deleted_paths: ['src/seeded.ts'] });
    expect(demand[0]).not.toHaveProperty('expected_paths');
    expect(demand[0]).not.toHaveProperty('source_identity');
    await driver.stop();
  });

  it('tombstones an untracked secret file on an absent-binding full index (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await execFileAsync('git', ['init', '-q'], { cwd: workspaceRoot });
    await execFileAsync('git', ['add', 'src/a.ts'], { cwd: workspaceRoot });
    // Written after the add: present on disk, absent from the git index — the untracked net.
    await write(workspaceRoot, 'src/seeded.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      source: null as { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null,
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({ deleted_paths: ['src/seeded.ts'] });
    await driver.stop();
  });

  it('tombstones a secret inside a submodule gitlink on an absent-binding full index (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    const submoduleRoot = await tempRoot();
    await write(submoduleRoot, 'key.ts', 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');
    await execFileAsync('git', ['init', '-q'], { cwd: submoduleRoot });
    await execFileAsync('git', ['add', '-A'], { cwd: submoduleRoot });
    await execFileAsync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', '-c', 'commit.gpgsign=false', 'commit', '-qnm', 'init'], { cwd: submoduleRoot });

    await write(workspaceRoot, 'src/a.ts', HELLO);
    await execFileAsync('git', ['init', '-q'], { cwd: workspaceRoot });
    await execFileAsync('git', ['add', 'src/a.ts'], { cwd: workspaceRoot });
    // ls-files names the submodule only by its gitlink directory; the child walks inside
    // it, so the secret net must expand the gitlink or the secret indexes raw.
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submoduleRoot, 'vendor/sub'], { cwd: workspaceRoot });

    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      source: null as { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null,
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({ deleted_paths: ['vendor/sub/key.ts'] });
    await driver.stop();
  });

  it('tombstones a secret in the 1-2 MiB band the structural cap skips but the child indexes (#137)', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await execFileAsync('git', ['init', '-q'], { cwd: workspaceRoot });
    await execFileAsync('git', ['add', 'src/a.ts'], { cwd: workspaceRoot });
    // ~1.14 MiB (1,200,051 bytes): past the 1 MiB structural cap, under the child's 2 MiB default
    // max_file_bytes — the band the secret scan must cover to match the child.
    const padding = `// ${'x'.repeat(600_000)}\n`;
    await write(workspaceRoot, 'src/big.ts', `${padding}export const key = "AKIAIOSFODNN7EXAMPLE";\n${padding}`);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      source: null as { readonly canonicalRef: string; readonly expectedRepositoryIds: readonly string[] | null } | null,
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const demand = demandCalls(calls);
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({ deleted_paths: ['src/big.ts'] });
    await driver.stop();
  });

  it('binds an admitted Goal through its overlay even when the worktree is dirty', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [
      { path: 'src/a.ts', contentHash: HELLO_HASH },
      { path: 'src/b.ts', contentHash: WORLD_HASH },
    ]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    await overlays.upsert(workspaceId, { path: 'src/a.ts', kind: 'modified', contentHash: DIRTY_HASH });
    await overlays.upsert(workspaceId, { path: 'src/b.ts', kind: 'deleted', contentHash: null });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      evidence: sourceEvidence({
        dirtyState: 'dirty',
        deletedPaths: ['src/b.ts'],
        changedPaths: ['src/a.ts', 'src/b.ts'],
      }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      paths: ['src/a.ts'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args.source_identity).toMatchObject({
      manifest_id: manifest.manifestId,
      commit_sha: COMMIT,
      repository_id: REPOSITORY_ID,
    });
    expect(args.expected_paths).toEqual({ 'src/a.ts': DIRTY_HASH });
    expect(args.deleted_paths).toEqual(['src/b.ts']);
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'bound', canonical_fence: 'fenced' },
    });
    await driver.stop();
  });

  it('indexes a Goal whose overlay does not describe the worktree unbound instead of stale', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    // No overlay entry records this edit (the overlay writer is a later
    // rollout step). The logical view is the pinned base, which the worktree no
    // longer holds, so claiming it would fence `HELLO_HASH` and the provider
    // would abort the whole index as `stale_index`.
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      evidence: sourceEvidence({ dirtyState: 'dirty', changedPaths: ['src/a.ts'] }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    expect(args.expected_paths).toEqual({ 'src/a.ts': DIRTY_HASH });
    expect(result.value).toMatchObject({
      structuredContent: {
        canonical_binding: 'dirty',
        canonical_binding_reason: 'view_drift',
        canonical_fence: 'fenced',
      },
    });
    await driver.stop();
  });

  it('indexes a Goal with an added file the overlay never recorded unbound', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    // The base file still matches the view, so the fence reports no drift. The
    // added file is not a view key at all; without the status-path coverage the
    // full request would index these bytes while claiming revision M.
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await write(workspaceRoot, 'src/new.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      evidence: sourceEvidence({ dirtyState: 'dirty', changedPaths: ['src/new.ts'] }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    expect(args.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(result.value).toMatchObject({
      structuredContent: {
        canonical_binding: 'dirty',
        canonical_binding_reason: 'view_drift',
        canonical_fence: 'fenced',
      },
    });
    await driver.stop();
  });

  it('downgrades a drifted Goal even when the provider cannot consume the fence', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      handshake: canonicalHandshake({ revisionManifest: true, expectedHashFence: false }),
      evidence: sourceEvidence({ dirtyState: 'dirty', changedPaths: ['src/a.ts'] }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    // The fence fields are withheld, but "not built" is not "no drift": the
    // identity must not be claimed for bytes the view does not hold.
    expect(args).not.toHaveProperty('source_identity');
    expect(args).not.toHaveProperty('expected_paths');
    expect(result.value).toMatchObject({
      structuredContent: {
        canonical_binding: 'dirty',
        canonical_binding_reason: 'view_drift',
        canonical_fence: 'none',
      },
    });
    await driver.stop();
  });

  it('binds a covered Goal even when the provider cannot consume the fence', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', DIRTY);
    const manifest = await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const canonicalRoot = path.join(dataRoot, 'canonical');
    const refs = new CanonicalRefStore(canonicalRoot);
    const overlays = new GoalOverlayStore(canonicalRoot);
    await attachGoalBasePin(refs, overlays, {
      goalWorkspaceId: workspaceId,
      canonicalRef: CANONICAL_REF,
      expectedBase: {
        commitSha: COMMIT,
        treeOid: manifest.treeOid,
        manifestId: manifest.manifestId,
      },
    });
    await overlays.upsert(workspaceId, { path: 'src/a.ts', kind: 'modified', contentHash: DIRTY_HASH });
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-1',
      handshake: canonicalHandshake({ revisionManifest: true, expectedHashFence: false }),
      evidence: sourceEvidence({ dirtyState: 'dirty', changedPaths: ['src/a.ts'] }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args.source_identity).toMatchObject({ commit_sha: COMMIT });
    expect(args).not.toHaveProperty('expected_paths');
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'bound', canonical_fence: 'none' },
    });
    await driver.stop();
  });

  it('indexes an unadmitted Goal unbound with live hashes and no full-request fence', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      lifecycleKind: 'goal',
      goalId: 'goal-2',
    });
    await startCanonicalDriver(driver, dataRoot);

    const scoped = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      paths: ['src/a.ts'],
    });
    expect(scoped.ok).toBe(true);
    if (!scoped.ok) return;
    const scopedArgs = demandCalls(calls)[0]!;
    expect(scopedArgs).not.toHaveProperty('source_identity');
    expect(scopedArgs.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(scoped.value).toMatchObject({
      structuredContent: {
        canonical_binding: 'goal_unadmitted',
        canonical_fence: 'fenced',
      },
    });
    expect(
      (scoped.value as { structuredContent?: Record<string, unknown> }).structuredContent?.canonical_binding_reason,
    ).toMatch(/no overlay/);

    const full = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    const fullArgs = demandCalls(calls)[1]!;
    expect(fullArgs).not.toHaveProperty('source_identity');
    expect(fullArgs).not.toHaveProperty('expected_paths');
    expect(full.value).toMatchObject({
      structuredContent: { canonical_binding: 'goal_unadmitted', canonical_fence: 'none' },
    });
    await driver.stop();
  });

  it('withholds the identity but still fences when the provider cannot record revisions', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: canonicalHandshake({ revisionManifest: false, expectedHashFence: true }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    // The two flags gate independently: this provider still consumes the fence.
    expect(args.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'unsupported', canonical_fence: 'fenced' },
    });
    await driver.stop();
  });

  it.each([
    ['stale_index', 'CONFLICT'],
    ['invalid_input', 'INVALID_INPUT'],
    ['workspace_scope_required', 'INVALID_INPUT'],
    ['scope_denied', 'PERMISSION_DENIED'],
    ['permission_denied', 'PERMISSION_DENIED'],
    ['workspace_not_found', 'FILE_NOT_FOUND'],
    ['file_not_found', 'FILE_NOT_FOUND'],
    ['index_job_not_found', 'FILE_NOT_FOUND'],
    ['memory_not_found', 'FILE_NOT_FOUND'],
    ['storage_unavailable', 'CONFLICT'],
    ['lexical_retrieval_unavailable', 'CONFLICT'],
    ['vector_retrieval_degraded', 'CONFLICT'],
    ['memory_reconciliation_pending', 'CONFLICT'],
    ['embedding_unavailable', 'CONFLICT'],
    ['incompatible_index', 'CONFLICT'],
    ['indexing_conflict', 'CONFLICT'],
    ['cancellation', 'CONFLICT'],
    ['internal_failure', 'CONFLICT'],
  ])('maps a %s refusal onto the documented Unified error', async (providerCode, mappedCode) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      // Only the caller's demand pass is allowed to fail: the startup admission
      // probe/delta must succeed or its own failure would mask this one.
      onCodeIndex: (args) => (args.max_files !== undefined || args.background === true
        ? success('code_index', { status: 'ok', indexed: 0 })
        : structuredFailure(providerCode)),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(mappedCode);
    // Known codes keep the classification they had before the vocabulary became
    // open: every one of them stayed recoverable. Without this the table would
    // still pass if the flag were accidentally inverted for all mapped codes.
    expect(result.error.recoverable).toBe(true);
    expect(result.error.details).toMatchObject({ reason: providerCode, providerStatus: 'error' });
    await driver.stop();
  });

  it.each([
    ['some_future_state', false, false],
    ['some_future_state', true, true],
    // A code that names an Object.prototype member must be as unknown as any
    // other: inheriting `constructor` from a lookup table would hand appError a
    // function instead of an error code.
    ['constructor', false, false],
    ['__proto__', false, false],
    ['toString', false, false],
  ])('treats an unmapped provider code %s (retryable=%s) as recoverable only when the envelope says so', async (providerCode, providerRetryable, expectRecoverable) => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      // Contract v1 keeps ErrorCode open for addition, so a code this build has
      // never seen is a normal event, not a bug. Only details.retryable may call
      // it retryable; guessing CONFLICT+recoverable would turn a terminal
      // provider state into a retry loop.
      onCodeIndex: (args) => (args.max_files !== undefined || args.background === true
        ? success('code_index', { status: 'ok', indexed: 0 })
        : structuredFailure(providerCode, providerRetryable)),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
    expect(result.error.recoverable).toBe(expectRecoverable);
    expect(result.error.details).toMatchObject({ reason: providerCode, unmappedProviderCode: 1 });
    expect(result.error.details?.retryable).toBe(providerRetryable ? 1 : undefined);
    await driver.stop();
  });

  it('keeps an unmapped provider code terminal when the admission trial is what fails', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      // Admission is what starts indexing, and its wrapper rebuilds the failure
      // with a workspace-scoped message. That rebuild must not restore the
      // retryable default the driver just removed.
      onCodeIndex: (args) => (args.max_files !== undefined
        ? structuredFailure('some_future_state')
        : success('code_index', { status: 'ok', indexed: 0 })),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
    expect(result.error.recoverable).toBe(false);
    expect(result.error.details).toMatchObject({ reason: 'some_future_state', unmappedProviderCode: 1 });
    await driver.stop();
  });

  it('withholds the fence when the provider cannot consume expectations', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: canonicalHandshake({ revisionManifest: true, expectedHashFence: false }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    // The identity flag alone decides the anchor; the fence flag is orthogonal.
    expect(args.source_identity).toMatchObject({ commit_sha: COMMIT });
    expect(args).not.toHaveProperty('expected_paths');
    expect(args).not.toHaveProperty('deleted_paths');
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'bound', canonical_fence: 'none' },
    });
    await driver.stop();
  });

  it('binds a dirty checkout ahead of unsupported when the provider cannot record revisions', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: canonicalHandshake({ revisionManifest: false, expectedHashFence: true }),
      // Exactly on the manifest commit but with uncommitted edits: the dirty
      // state is the caller-visible reason, not the provider's missing flag.
      evidence: sourceEvidence({ dirtyState: 'dirty' }),
    });
    await startCanonicalDriver(driver, dataRoot);

    const result = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const args = demandCalls(calls)[0]!;
    expect(args).not.toHaveProperty('source_identity');
    expect(args.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(result.value).toMatchObject({
      structuredContent: { canonical_binding: 'dirty', canonical_fence: 'fenced' },
    });
    await driver.stop();
  });

  it('drops the original anchor when a restart re-issues code_index without identity', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    await write(workspaceRoot, 'src/a.ts', HELLO);
    await seedSource(dataRoot, [{ path: 'src/a.ts', contentHash: HELLO_HASH }]);
    const calls: CapturedCall[] = [];
    const originalStarts: Readonly<Record<string, unknown>>[] = [];
    const restartStarts: Readonly<Record<string, unknown>>[] = [];
    const driver = createCanonicalDriver({
      dataRoot,
      workspaceRoot,
      calls,
      handshake: {
        ...cancellableHandshake(),
        revision_manifest: true,
        expected_hash_fence: true,
      },
      includeCancelIndex: true,
      indexJobPollMs: 10,
      onCodeIndex: (args) => {
        if (args.mode === 'delta') {
          return success('code_index', {
            status: 'ok',
            data: { status: 'running', job_id: 'idx_admission', workspace_id: workspaceId },
          });
        }
        if (args.background === true) {
          if (originalStarts.length === 0) {
            originalStarts.push(args);
            return success('code_index', {
              status: 'ok',
              data: { status: 'running', job_id: 'idx_provider_1', workspace_id: workspaceId },
            });
          }
          restartStarts.push(args);
          return success('code_index', {
            status: 'ok',
            data: { status: 'running', job_id: 'idx_provider_2', workspace_id: workspaceId },
          });
        }
        return success('code_index', { status: 'ok' });
      },
      onTool: (tool, args) => {
        if (tool !== 'index_status') return success(tool);
        // The provider lost its registry entry for the first job (issue #449);
        // the restart runs under a new provider job id and must finish clean.
        if (args.job_id === 'idx_provider_1') return structuredFailure('index job is unknown');
        return success('index_status', {
          status: 'ok',
          data: {
            status: 'done',
            job_id: args.job_id,
            workspace_id: workspaceId,
            result: { status: 'ok', indexed: 1 },
          },
        });
      },
    });
    await startCanonicalDriver(driver, dataRoot);

    const started = await driver.call('code_index', {
      workspace_id: workspaceId,
      workspace_path: workspaceRoot,
      background: true,
    });
    expect(started).toMatchObject({ ok: true, value: { status: 'running', canonical_binding: 'bound' } });
    if (!started.ok || !isRecord(started.value) || typeof started.value.job_id !== 'string') {
      throw new Error('missing local job id');
    }
    const localJobId = started.value.job_id;

    let terminal: Awaited<ReturnType<typeof driver.call>> | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      terminal = await driver.call('index_status', { workspace_id: workspaceId, job_id: localJobId });
      if (terminal.ok && isRecord(terminal.value) && terminal.value.status === 'completed') break;
    }
    expect(terminal).toMatchObject({ ok: true, value: { status: 'completed' } });

    expect(originalStarts).toHaveLength(1);
    expect(originalStarts[0]!.source_identity).toMatchObject({ commit_sha: COMMIT });
    expect(originalStarts[0]!.expected_paths).toEqual({ 'src/a.ts': HELLO_HASH });
    expect(restartStarts).toHaveLength(1);
    expect(restartStarts[0]).not.toHaveProperty('source_identity');
    expect(restartStarts[0]).not.toHaveProperty('expected_paths');
    // The replacement sent no identity or fence, so the ledger must not claim
    // the original binding for the bytes it published.
    const completed = terminal.ok && isRecord(terminal.value) ? terminal.value : {};
    const completedResult = isRecord(completed.result) ? completed.result : {};
    expect(completedResult).toEqual({ status: 'ok', indexed: 1 });
    await driver.stop();
  });

  // ---------------------------------------------------------------------------
  // Contract corpus replay (thai-rag-mcp#1)
  //
  // The corpus is vendored from the provider repository at a pinned commit
  // (`contract/PROVENANCE.json`), so these are the provider's own envelopes.
  // This replay feeds them through the Unified adapter and asserts what
  // crosses the boundary: Unified's error code, provider status/reason,
  // retryability, and that success payload fields are not renamed or dropped.
  // ---------------------------------------------------------------------------
  describe('contract corpus replay through the Unified adapter (#1)', () => {
    const corpusRoot = new URL('../../../../packages/thai-rag/contract/', import.meta.url);

    interface CorpusEntry {
      readonly file: string;
      readonly operation: string;
      readonly expect: { readonly status: string; readonly error_codes: readonly string[] };
    }
    interface CorpusIndex {
      readonly schema: string;
      readonly fixtures: readonly CorpusEntry[];
    }
    // The envelope shape comes from the vendored schema
    // (`packages/thai-rag/src/provider-contract.bindings.ts`); this replay must
    // not grow a second hand-maintained copy of it.
    type CorpusFixture = ProviderResult;

    async function readCorpusJson(relativePath: string): Promise<unknown> {
      return JSON.parse(await readFile(new URL(relativePath, corpusRoot), 'utf8')) as unknown;
    }

    async function loadCorpus(): Promise<{ index: CorpusIndex; fixtures: ReadonlyMap<string, CorpusFixture> }> {
      const index = await readCorpusJson('fixtures/index.json') as CorpusIndex;
      const fixtures = new Map<string, CorpusFixture>();
      for (const entry of index.fixtures) {
        fixtures.set(entry.file, await readCorpusJson(entry.file) as CorpusFixture);
      }
      return { index, fixtures };
    }

    // The adapter dispatches these operations. Health is replayed by the
    // handshake corpus test; Unified does not dispatch attach_workspace_base
    // yet, so both are named here instead of being silently skipped. The list
    // is per fixture, not per operation: a key-presence check on the operation
    // would let a new `health` fixture pass as "named" while no test replays it.
    const ADAPTER_OPERATIONS = new Set([
      'code_index', 'index_status', 'code_search', 'code_context', 'code_blast_radius', 'pre_edit_context',
    ]);
    const OTHER_SURFACES: Readonly<Record<string, string>> = {
      'fixtures/health-ready.json': 'packages/thai-rag/src/provider-contract.corpus.test.ts',
      'fixtures/health-degraded-embedding.json': 'packages/thai-rag/src/provider-contract.corpus.test.ts',
      'fixtures/health-unavailable-storage.json': 'packages/thai-rag/src/provider-contract.corpus.test.ts',
      'fixtures/attach-success.json': 'provider-side replay only; Unified has no attach dispatcher',
      'fixtures/incompatible-index.json': 'provider-side replay only; Unified has no attach dispatcher',
    };
    // Unified's own provider-code mapping is the thing under test, so it is
    // pinned here instead of imported: deriving the expectation from
    // `mapThaiRagProviderErrorCode` would keep this replay green through a
    // change to the very table it exists to catch.
    const EXPECTED_UNIFIED_CODES: Readonly<Record<string, string>> = {
      indexing_conflict: 'CONFLICT',
      stale_index: 'CONFLICT',
      storage_unavailable: 'CONFLICT',
      scope_denied: 'PERMISSION_DENIED',
    };
    const REPLAYED_FILES = [
      'fixtures/indexing-conflict.json',
      'fixtures/zero-change-verification.json',
      'fixtures/lexical-only-index.json',
      'fixtures/stale-source.json',
      'fixtures/typed-failure-sqlite-busy.json',
      'fixtures/job-unknown-after-restart.json',
      'fixtures/job-cancelled.json',
      'fixtures/workspace-scope-denied.json',
      'fixtures/code-search-success.json',
      'fixtures/job-interrupted.json',
      'fixtures/code-search-profile-mismatch.json',
    ] as const;

    it('accounts for every vendored fixture on the adapter or a named surface', async () => {
      const { index, fixtures } = await loadCorpus();
      expect(index.schema).toBe('provider-contract.v1.schema.json');
      const unaccounted = index.fixtures
        .filter((entry) => !ADAPTER_OPERATIONS.has(entry.operation) && OTHER_SURFACES[entry.file] === undefined)
        .map((entry) => `${entry.file}:${entry.operation}`);
      expect(unaccounted).toEqual([]);
      const adapterFiles = index.fixtures
        .filter((entry) => ADAPTER_OPERATIONS.has(entry.operation))
        .map((entry) => entry.file)
        .sort();
      expect([...REPLAYED_FILES].sort()).toEqual(adapterFiles);
      // The named-elsewhere list cannot go stale in either direction: every key
      // must still be a corpus fixture, and every one must say where it is judged.
      expect(index.fixtures.filter((entry) => OTHER_SURFACES[entry.file] !== undefined).map((entry) => entry.file).sort())
        .toEqual(Object.keys(OTHER_SURFACES).sort());
      expect(Object.values(OTHER_SURFACES).every((surface) => surface.length > 0)).toBe(true);
      // Same for the pinned code table: a replayed fixture's code must have a
      // pin, and a pin must still describe a replayed code. `index_job_not_found`
      // is the one deliberate projection (FILE_NOT_FOUND/provider-job-unknown),
      // asserted separately instead of through the table.
      const replayed = new Set<string>(REPLAYED_FILES);
      const corpusCodes = [...new Set(index.fixtures
        .filter((entry) => replayed.has(entry.file))
        .flatMap((entry) => (fixtures.get(entry.file)?.errors ?? []).map((error) => error.code)))];
      expect(Object.keys(EXPECTED_UNIFIED_CODES).sort())
        .toEqual(corpusCodes.filter((code) => code !== 'index_job_not_found').sort());
    });

    it.each(REPLAYED_FILES)('replays %s through the adapter', async (file) => {
      const { index, fixtures } = await loadCorpus();
      const entry = index.fixtures.find((candidate) => candidate.file === file);
      const fixture = fixtures.get(file);
      expect(entry, `${file} is missing from fixtures/index.json`).toBeDefined();
      expect(fixture, `${file} is missing from the vendored corpus`).toBeDefined();
      if (entry === undefined || fixture === undefined) return;

      // The manifest and the fixture must agree before the adapter sees it.
      expect(fixture.status, `${file} fixture status drifted from the manifest`).toBe(entry.expect.status);
      const errors = fixture.errors ?? [];
      expect(errors.map((error) => error.code).sort()).toEqual([...entry.expect.error_codes].sort());

      // Snapshot the expected envelope before the call. On success the driver
      // returns the provider payload by reference, so comparing against
      // `fixture` afterwards would compare the adapter output with itself and
      // an in-place rename or drop would still satisfy "field-for-field".
      const expected = structuredClone(fixture);

      const dataRoot = await tempRoot();
      const workspaceRoot = await tempRoot();
      await write(workspaceRoot, 'src/a.ts', HELLO);
      const calls: CapturedCall[] = [];
      const envelope = { structuredContent: fixture };
      const driver = createCanonicalDriver({
        dataRoot,
        workspaceRoot,
        calls,
        // The corpus describes the provider envelope, not canonical planning:
        // no source provider keeps Unified from adding binding/fence fields the
        // fixture never declared.
        source: null,
        onCodeIndex: (args) => (entry.operation === 'code_index'
          && args.background !== true
          && args.max_files === undefined
          ? envelope
          : success('code_index', { status: 'ok', indexed: 0 })),
        onTool: (tool) => (tool === entry.operation ? envelope : success(tool)),
      });
      try {
        await startCanonicalDriver(driver, dataRoot);

        const result = await driver.call(entry.operation, replayArgs(entry.operation, fixture, workspaceRoot));
        // The boundary carries the snake_case workspace scope unchanged: the
        // demand call for code_index, the single call for every other operation.
        const dispatched = calls.filter(({ tool, args }) => tool === entry.operation
          && (tool !== 'code_index' || (args.background !== true && args.max_files === undefined)));
        expect(dispatched.length, `${file} never reached the provider`).toBeGreaterThan(0);
        expect(dispatched.every(({ args }) => args.workspace_id === workspaceId && !Object.hasOwn(args, 'workspaceId'))).toBe(true);

        if (errors.length > 0) {
          expect(result.ok, `${file} should surface a Unified error`).toBe(false);
          if (!result.ok) assertProviderError(result.error, file, expected, errors[0]!);
        } else if (entry.operation === 'index_status') {
          expect(result.ok, `${file} should surface a Unified job`).toBe(true);
          if (result.ok) assertIndexStatusProjection(result.value, file, expected);
        } else {
          expect(result.ok, `${file} should surface success`).toBe(true);
          if (result.ok) assertSuccessPayload(result.value, file, expected);
        }
      } finally {
        // A failed expectation must not leak the driver, its fake client and
        // both temp roots into the rest of the file.
        await driver.stop();
      }
    });

    it('projects a lexical-only terminal pass as a degraded verification (#1)', async () => {
      // The deliverable calls out degraded terminal semantics: a completed
      // lexical generation is not a clean "changed" verification, because the
      // optional vector channel was unavailable. Reuse the corpus payload so
      // the adapter is judged against the provider's own terminal shape.
      const { fixtures } = await loadCorpus();
      const lexical = fixtures.get('fixtures/lexical-only-index.json');
      expect(lexical, 'lexical-only-index fixture').toBeDefined();
      const data = isRecord(lexical?.data) ? lexical.data : undefined;
      // The corpus payload is the input under test: a fixture that drifts must
      // fail here instead of being quietly replaced by a shape this test made
      // up, which is exactly the drift the replay exists to catch.
      expect(data, 'lexical-only-index data').toMatchObject({
        status: 'complete',
        generation_id: expect.any(String),
        indexed: expect.any(Number),
        skipped: expect.any(Number),
        lexical_only: true,
      });
      if (data === undefined || typeof data.generation_id !== 'string') return;
      const generationId = data.generation_id;
      const jobId = 'idx_provider_lexical';

      const dataRoot = await tempRoot();
      const workspaceRoot = await tempRoot();
      await write(workspaceRoot, 'src/a.ts', HELLO);
      const driver = new NativeThaiRagProviderDriver({
        dataRoot,
        launchConfig: { command: '/python' },
        workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [
          { id: workspaceId, realRootPath: workspaceRoot },
        ],
        workspaceSourceIdentityProvider: async (): Promise<WorkspaceSourceEvidenceIdentity> => ({
          repositoryIdentity: 'repo-a',
          gitCommonDirIdentity: 'git-a',
          worktreeIdentity: 'worktree-a',
          workspaceHead: 'a'.repeat(40),
          dirtyFingerprint: 'clean',
          stagedFingerprint: 'none',
        }),
        clientFactory: clientFactory({
          handshake: cancellableHandshake(),
          includeCancelIndex: true,
          async onCall(tool, args): Promise<unknown> {
            if (tool === 'code_index') {
              return args.max_files !== undefined
                ? success('ok')
                : success('code_index', {
                  status: 'ok',
                  data: { status: 'running', job_id: jobId, workspace_id: workspaceId },
                });
            }
            if (tool === 'index_status') {
              return success('index_status', {
                status: 'ok',
                data: {
                  status: 'done',
                  job_id: jobId,
                  generation_id: generationId,
                  result: data,
                },
              });
            }
            if (tool === 'pre_edit_context') {
              return args.file_path === '.unified-mpc-verification-probe'
                ? snapshotPreEdit(workspaceId, generationId)
                : success('ok');
            }
            return success('ok');
          },
        }),
      });

      try {
        expect((await driver.start({
          providerRoot: path.join(dataRoot, 'thai-rag'),
          ownerId: 'owner',
          providerVersion: '4.61.0',
          embeddingIndexGeneration: 1,
        })).ok).toBe(true);
        await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' }))
          .resolves.toMatchObject({ ok: true });

        const verificationFile = path.join(dataRoot, 'thai-rag', 'workspaces', workspaceId, 'verification.json');
        let record: unknown;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          record = await readFile(verificationFile, 'utf8').then(
            (text) => JSON.parse(text) as unknown,
            () => undefined,
          );
          if (record !== undefined) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(record).toMatchObject({
          outcome: 'degraded',
          providerStatus: data.status,
          indexedFiles: data.indexed,
          skippedFiles: data.skipped,
        });
      } finally {
        await driver.stop();
      }
    });

    it('keeps an unreported skipped counter absent on a running job (#1)', async () => {
      // `index_status_data` requires `indexed_files` but not `skipped_files`.
      // A running job that reports only the indexed count must not be padded
      // with a zero the provider never measured: the CLI and web UI render an
      // absent counter as unknown, not as 0.
      const dataRoot = await tempRoot();
      const workspaceRoot = await tempRoot();
      await write(workspaceRoot, 'src/a.ts', HELLO);
      const driver = createCanonicalDriver({
        dataRoot,
        workspaceRoot,
        calls: [],
        source: null,
        onTool: (tool) => (tool === 'index_status'
          ? {
            structuredContent: {
              status: 'ok',
              data: {
                job_id: 'idx_providerrun1',
                workspace_id: workspaceId,
                status: 'running',
                indexed_files: 4,
              },
            },
          }
          : success(tool)),
      });
      try {
        await startCanonicalDriver(driver, dataRoot);
        const result = await driver.call('index_status', {
          workspace_id: workspaceId,
          job_id: 'idx_providerrun1',
        });
        expect(result).toMatchObject({ ok: true, value: { status: 'running', indexedFiles: 4 } });
        if (result.ok && isRecord(result.value)) {
          expect(result.value).not.toHaveProperty('skippedFiles');
          expect(result.value).not.toHaveProperty('totalFiles');
        }
      } finally {
        await driver.stop();
      }
    });

    it('bounds a partial counter pair by its reported total (#1)', async () => {
      // `index_status_data` does not require `skipped_files`, so a total can
      // arrive without it. The reported total still bounds the pass: publishing
      // `indexed > total` would hand the caller an impossible counter pair. A
      // reported total that does bound the pass is published, and a reported
      // skipped counter with no total keeps both counters while leaving the
      // total unknown.
      const payloads = new Map<string, Readonly<Record<string, unknown>>>([
        ['idx_providerover1', { indexed_files: 5, total_files: 3 }],
        ['idx_providertotal1', { indexed_files: 2, total_files: 4 }],
        ['idx_providerpartial1', { indexed_files: 2, skipped_files: 1 }],
      ]);
      const dataRoot = await tempRoot();
      const workspaceRoot = await tempRoot();
      await write(workspaceRoot, 'src/a.ts', HELLO);
      const driver = createCanonicalDriver({
        dataRoot,
        workspaceRoot,
        calls: [],
        source: null,
        onTool: (tool, args) => {
          if (tool !== 'index_status') return success(tool);
          const jobId = String(args.job_id);
          const payload = payloads.get(jobId);
          // Fail loudly on an unstubbed job id: spreading `undefined` would
          // produce a payload with no counters, which is indistinguishable from
          // the rejection the impossible-pair case is meant to prove.
          if (payload === undefined) throw new Error(`unstubbed index_status job ${jobId}`);
          return {
            structuredContent: {
              status: 'ok',
              data: {
                job_id: jobId,
                workspace_id: workspaceId,
                status: 'running',
                ...payload,
              },
            },
          };
        },
      });
      try {
        await startCanonicalDriver(driver, dataRoot);
        const impossible = await driver.call('index_status', {
          workspace_id: workspaceId,
          job_id: 'idx_providerover1',
        });
        expect(impossible.ok, 'an impossible counter pair should not fail the read').toBe(true);
        if (impossible.ok && isRecord(impossible.value)) {
          expect(impossible.value).not.toHaveProperty('indexedFiles');
          expect(impossible.value).not.toHaveProperty('totalFiles');
        }
        const bounded = await driver.call('index_status', {
          workspace_id: workspaceId,
          job_id: 'idx_providertotal1',
        });
        expect(bounded).toMatchObject({ ok: true, value: { indexedFiles: 2, totalFiles: 4 } });
        if (bounded.ok && isRecord(bounded.value)) {
          expect(bounded.value).not.toHaveProperty('skippedFiles');
        }
        const partial = await driver.call('index_status', {
          workspace_id: workspaceId,
          job_id: 'idx_providerpartial1',
        });
        expect(partial).toMatchObject({ ok: true, value: { indexedFiles: 2, skippedFiles: 1 } });
        if (partial.ok && isRecord(partial.value)) {
          expect(partial.value).not.toHaveProperty('totalFiles');
        }
      } finally {
        await driver.stop();
      }
    });

    function replayArgs(operation: string, fixture: CorpusFixture, workspaceRoot: string): Record<string, unknown> {
      const data = isRecord(fixture.data) ? fixture.data : {};
      const details = fixture.errors?.[0]?.details ?? {};
      if (operation === 'code_index') return { workspace_id: workspaceId, workspace_path: workspaceRoot };
      if (operation === 'index_status') {
        const jobId = typeof data.job_id === 'string' ? data.job_id : details.job_id;
        return { workspace_id: workspaceId, job_id: String(jobId) };
      }
      if (operation === 'code_search') return { workspace_id: workspaceId, query: 'provider contract' };
      if (operation === 'code_context') return { workspace_id: workspaceId, file_path: 'src/a.ts', line_number: 1 };
      if (operation === 'code_blast_radius') return { workspace_id: workspaceId, symbol_name: 'probe' };
      return { workspace_id: workspaceId, file_path: 'src/a.ts' };
    }

    function assertProviderError(
      error: { readonly code: string; readonly recoverable: boolean; readonly details?: Readonly<Record<string, unknown>> },
      file: string,
      fixture: CorpusFixture,
      providerError: ProviderError,
    ): void {
      // A lost provider job is a deliberate projection: Unified reports
      // FILE_NOT_FOUND/provider-job-unknown instead of the raw provider code.
      if (providerError.code === 'index_job_not_found') {
        expect(error.code, file).toBe('FILE_NOT_FOUND');
        expect(error.recoverable, file).toBe(false);
        expect(error.details, file).toMatchObject({ reason: 'provider-job-unknown' });
        return;
      }
      const expectedCode = EXPECTED_UNIFIED_CODES[providerError.code];
      expect(expectedCode, `${file} has no pinned Unified code for ${providerError.code}`).toBeDefined();
      expect(error.code, file).toBe(expectedCode);
      // The pinned table must not drift from the shipped mapper either.
      expect(mapThaiRagProviderErrorCode(providerError.code), file).toBe(expectedCode);
      // `recoverable` is true because the code is part of the contract
      // vocabulary: a known code keeps the classification it had before the
      // vocabulary became open. Assert that premise, so a fixture publishing an
      // unknown code (terminal unless the envelope marks it retryable) cannot
      // ride along on this hardcoded expectation.
      expect(isThaiRagProviderErrorCode(providerError.code), `${file} ${providerError.code}`).toBe(true);
      expect(error.recoverable, file).toBe(true);
      expect(error.details, file).toMatchObject({
        reason: providerError.code,
        providerStatus: fixture.status,
      });
      // The provider's retry classification must survive the mapping.
      expect(error.details?.retryable, file).toBe(providerError.details?.retryable === true ? 1 : undefined);
    }

    function assertIndexStatusProjection(value: unknown, file: string, fixture: CorpusFixture): void {
      const data = isRecord(fixture.data) ? fixture.data : {};
      expect(value, file).toMatchObject({
        status: data.status,
        source: 'provider',
        jobId: data.job_id,
        indexedFiles: data.indexed_files,
      });
      // `index_status_data` pins `indexed_files` but not `skipped_files` or
      // `total_files`. Absent stays absent: the CLI/UI render "not reported"
      // as unknown, so defaulting the missing counters to 0 would fabricate a
      // measurement the provider never made.
      if (isRecord(value)) {
        expect(value, file).not.toHaveProperty('skippedFiles');
        expect(value, file).not.toHaveProperty('totalFiles');
      }
    }

    function assertSuccessPayload(value: unknown, file: string, fixture: CorpusFixture): void {
      expect(isRecord(value), `${file} did not return an MCP envelope`).toBe(true);
      if (!isRecord(value)) return;
      const payload = isRecord(value.structuredContent) ? value.structuredContent : value;
      expect(payload.status, `${file} envelope status`).toBe(fixture.status);
      // Unified may add its own canonical_binding/canonical_fence fields to the
      // envelope; the provider payload itself must survive field-for-field.
      expect(payload.data, `${file} provider data`).toEqual(fixture.data);
    }
  });
});

describe('NativeThaiRagProviderDriver lane release', () => {
  it('releases the lane on request and reconnects on the next call', async () => {
    const dataRoot = await tempRoot();
    const workspaceRoot = await tempRoot();
    let connects = 0;
    const closed = new Set<number>();
    const driver = new NativeThaiRagProviderDriver({
      dataRoot,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; realRootPath: string }[]> => [{ id: workspaceId, realRootPath: workspaceRoot }],
      clientFactory: clientFactory({
        onConnect(): void { connects += 1; },
        onClose(connection): void { closed.add(connection); },
        async onCall(tool): Promise<unknown> {
          return tool === 'health' ? success('health', defaultHandshake()) : success(tool);
        },
      }),
    });
    expect((await driver.start({ providerRoot: path.join(dataRoot, 'thai-rag'), ownerId: 'owner', providerVersion: '4.61.0', embeddingIndexGeneration: 1 })).ok).toBe(true);
    expect(connects).toBe(1);

    // #133 phase 4: pressure ends the one lane that holds the worker's lease.
    expect(await driver.releaseWorkerLane()).toBe(true);
    expect(closed.has(1)).toBe(true);

    // The provider stays started: the next call connects onto a fresh child.
    // More than one connect is expected here (the provider's own probe lane is a
    // separate manager), so the assertion is that the closed lane is replaced.
    const beforeCall = connects;
    await expect(driver.call('pre_edit_context', { workspace_id: workspaceId, file_path: 'src/index.ts' })).resolves.toMatchObject({ ok: true });
    expect(connects).toBeGreaterThan(beforeCall);

    await driver.stop();
    // A provider that is stopping has no lane to give up; the request is refused
    // rather than closing a session its own stop path is already tearing down.
    expect(await driver.releaseWorkerLane()).toBe(false);
  });

  it('releases the lease from the index lane that holds it after the main lane failed', async () => {
    // One capability factory allows one live session, so the lease sits on the
    // lane that connected last. A main-lane failure drops `sessions`; the next
    // index call takes the lease instead, and the release must find it there.
    let live = 0;
    let connects = 0;
    const closed: number[] = [];
    const factory: McpClientFactory = {
      async connect(): Promise<McpClientSession> {
        if (live > 0) throw new Error('capability thai-rag-provider already has a live session');
        live += 1;
        const connection = ++connects;
        return {
          listTools: async (): Promise<Array<{ name: string; description: string }>> => [{ name: 'ping', description: 'Ping tool' }],
          listResources: async (): Promise<[]> => [],
          callTool: async (): Promise<Record<string, never>> => ({}),
          close: async (): Promise<void> => {
            live -= 1;
            closed.push(connection);
          },
        };
      },
    };
    const managers = [0, 1, 2].map(() => new McpSessionManager({ clientFactory: factory }));
    const server = 'thai-rag-native';

    expect((await managers[0]!.describe(server, { command: '/python' })).ok).toBe(true);
    expect(live).toBe(1);
    // The failure path `call` takes (mcp-session-manager.ts:232-233).
    expect(await managers[0]!.dropServer(server)).toBe(true);
    expect(live).toBe(0);
    expect((await managers[1]!.describe(server, { command: '/python' })).ok).toBe(true);
    expect(live).toBe(1);

    // The blocking bug: dropping only the request lane released nothing and still
    // reported success, so the marked stop never ran.
    expect(await releaseLaneAcrossManagers(managers, server)).toBe(true);
    expect(live).toBe(0);
    expect(closed).toContain(2);

    // No lane left is not a release.
    expect(await releaseLaneAcrossManagers(managers, server)).toBe(false);
  });
});

describe('publicationTiesToPlan (#131 handoff fence ceiling)', () => {
  const identity = {
    repository_id: 'repo_abc123',
    manifest_id: `man:v1:${'a'.repeat(64)}`,
    revision_id: `rev:v1:${'b'.repeat(64)}`,
    commit_sha: 'c'.repeat(40),
    tree_oid: 'd'.repeat(40),
    ref: 'refs/remotes/origin/main',
  };

  it('falls back to the identity when the tree is too large to fence', () => {
    // A plan above the contract ceiling cannot be fenced at all. The identity
    // is still what the ledger records, so a matching echo stays bindable
    // instead of releasing a truthful row on a large workspace.
    const expectedPaths = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, index) => [`src/f${index}.ts`, 'e'.repeat(64)]),
    );
    const plan = { sourceIdentity: identity, expectedPaths };

    expect(publicationTiesToPlan(plan, { generation_id: 'gen-1', source_identity: identity })).toBe(true);
    expect(publicationTiesToPlan(plan, {
      generation_id: 'gen-2',
      source_identity: { ...identity, manifest_id: `man:v1:${'f'.repeat(64)}` },
    })).toBe(false);
    // A lexical-only publication may omit the identity it published under.
    expect(publicationTiesToPlan(plan, { generation_id: 'gen-3', source_identity: null })).toBe(true);
  });
});
