import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalRequestService, type ApprovalLifecycleEvent } from '@unified-mpc/application';
import {
  createApprovalOperatorCredential,
  ok,
  renderApprovalPresentation,
  serializeApprovalOperatorCredential,
} from '@unified-mpc/domain';
import { permissionProfiles, type PolicyRequest } from '@unified-mpc/permissions';
import { computeTargetStateDigest, ToolRegistry } from '@unified-mpc/mcp-server';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  APPROVAL_BROKER_MAX_REQUEST_BYTES,
  APPROVAL_BROKER_PROTOCOL_VERSION,
  callApprovalBroker,
  createApprovalBrokerCreationPort,
  createApprovalBrokerExecutionPort,
  createApprovalBrokerService,
  startApprovalBrokerServer,
} from './approvals-broker.js';

const workspaceId = 'workspace-broker-consume';
const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
const OPERATOR_SECRET = 'broker-operator-secret-1234';
const operatorCredential = serializeApprovalOperatorCredential(
  createApprovalOperatorCredential(OPERATOR_SECRET) ?? ((): never => { throw new Error('test secret too short'); })(),
);

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Harness {
  readonly socketPath: string;
  readonly root: string;
  readonly approvals: SqliteApprovalRequestRepository;
  readonly events: ApprovalLifecycleEvent[];
  closeBroker(): Promise<void>;
  close(): Promise<void>;
}

async function setup(): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-broker-consume-'));
  temporaryRoots.push(root);
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  const database = new SqliteDatabase(path.join(root, 'state.sqlite'));
  await new SqliteWorkspaceRepository(database).insert({
    id: workspaceId,
    displayName: 'Broker consume workspace',
    rootPath: root,
    realRootPath: root,
    createdAt: '2026-12-17T00:00:00.000Z',
  });
  const approvals = new SqliteApprovalRequestRepository(database);
  const events: ApprovalLifecycleEvent[] = [];
  const service = new ApprovalRequestService(approvals, {
    eventSink: { record(event): void { events.push(event); } },
  });
  const broker = createApprovalBrokerService({
    getApprovalService: () => service,
    operatorCredential: () => operatorCredential,
  });
  const socketPath = path.join(root, 'broker.sock');
  const started = await startApprovalBrokerServer({
    socketPath,
    service: broker,
    now: () => nowMs,
    decisionDialog: async (input) => ({ requestId: input.request.requestId, intent: 'approve' }),
    operatorSecretPrompt: async () => OPERATOR_SECRET,
  });
  if (!started.ok) {
    database.close();
    throw new Error(started.error.message);
  }
  let brokerClosed = false;
  const closeBroker = async (): Promise<void> => {
    if (brokerClosed) return;
    brokerClosed = true;
    await started.value.close();
  };
  return {
    socketPath,
    root,
    approvals,
    events,
    closeBroker,
    async close(): Promise<void> {
      await closeBroker();
      database.close();
    },
  };
}

async function rawBrokerLine(socketPath: string, line: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('broker did not answer oversized line'));
    }, 2_000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(line));
    socket.on('data', (chunk: string) => {
      response += chunk;
      const newline = response.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(JSON.parse(response.slice(0, newline)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function gitScope(): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'client-1' },
    action: 'edit',
    resource: { kind: 'tool', id: 'git' },
    context: { workspaceId },
  };
}

function gitToolRegistry(
  port: ReturnType<typeof createApprovalBrokerExecutionPort>,
  onRun: () => void,
  rootPath?: string,
): ToolRegistry {
  return new ToolRegistry({
    git: {
      async run(): Promise<ReturnType<typeof ok>> {
        onRun();
        return ok({ exitCode: 0, stdout: '', stderr: '' });
      },
    },
  }, { clientId: 'client-1', clientName: 'broker-consume-test' }, {
    profileProvider: () => permissionProfiles.balanced,
    ...(rootPath === undefined ? {} : {
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId, rootPath }),
    }),
    approvalExecutionPort: port,
  });
}

async function createAndApprove(harness: Harness, target: string): Promise<{ approvalId: string; actionFingerprint: string }> {
  const frozenAction = { tool: 'file_delete', input: { path: target } };
  const scope = {
    principal: { kind: 'client', id: 'broker-consume-test-client' },
    action: 'delete',
    resource: { kind: 'file', id: target },
    context: { workspaceId },
  };
  const created = await createApprovalBrokerCreationPort(harness.socketPath).requestApproval({
    id: 'caller-supplied-id-ignored',
    workspaceId,
    category: 'DESTRUCTIVE_FILE',
    frozenAction,
    scope,
    effectSummary: 'caller summary ignored',
    consequenceSummary: 'caller summary ignored',
    declineEffect: 'caller summary ignored',
    now: nowMs,
    ttlMs: 900_000,
  });
  if (created === null) throw new Error('broker create refused');
  const decided = await callApprovalBroker(harness.socketPath, {
    op: 'decide',
    version: APPROVAL_BROKER_PROTOCOL_VERSION,
    approvalId: created.approvalId,
    actionFingerprint: created.actionFingerprint,
    decision: 'approve',
  });
  expect(decided.ok && decided.value).toEqual({
    ok: true,
    op: 'decide',
    approvalId: created.approvalId,
    state: 'approved',
  });
  return created;
}

describe('broker-backed consume execution port (#19 slice 37)', () => {
  it('persists the caller trace id through broker creation and lifecycle events (#136)', async () => {
    const harness = await setup();
    try {
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const frozenAction = { tool: 'file_delete', input: { path: 'dist/traced.js' } };
      const scope = {
        principal: { kind: 'client', id: 'broker-consume-test-client' },
        action: 'delete',
        resource: { kind: 'file', id: 'dist/traced.js' },
        context: { workspaceId },
      };
      const created = await createApprovalBrokerCreationPort(harness.socketPath).requestApproval({
        id: 'caller-supplied-id-ignored',
        workspaceId,
        traceId,
        category: 'DESTRUCTIVE_FILE',
        frozenAction,
        scope,
        effectSummary: 'caller summary ignored',
        consequenceSummary: 'caller summary ignored',
        declineEffect: 'caller summary ignored',
        now: nowMs,
        ttlMs: 900_000,
      });
      if (created === null) throw new Error('broker create refused');
      expect((await harness.approvals.getById(created.approvalId))?.traceId).toBe(traceId);
      expect(harness.events[0]).toMatchObject({ type: 'requested', approvalId: created.approvalId, traceId });
      const decided = await callApprovalBroker(harness.socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: created.approvalId,
        actionFingerprint: created.actionFingerprint,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toMatchObject({ ok: true, op: 'decide', state: 'approved' });
      expect(harness.events.find((event) => event.type === 'approved')).toMatchObject({
        approvalId: created.approvalId,
        traceId,
      });
    } finally {
      await harness.close();
    }
  });

  it('spends through the broker once: create → decide → consume → invokeApproved, replay refuses', async () => {
    const harness = await setup();
    try {
      const exactInput = { workspaceId, args: ['add', '--', 'src/file.ts'] };
      const targetState = await computeTargetStateDigest({
        toolName: 'git',
        input: exactInput,
        mutationKind: 'bounded_write',
        workspaceRoot: harness.root,
      });
      if (!targetState.ok || !targetState.required) throw new Error('expected bounded target state');
      const created = await createApprovalBrokerCreationPort(harness.socketPath).requestApproval({
        id: 'caller-supplied-id-ignored',
        workspaceId,
        category: 'BOUNDED_MUTATION',
        frozenAction: { tool: 'git', input: exactInput },
        scope: gitScope(),
        targetStateRequired: true,
        targetState: targetState.state,
        effectSummary: 'caller summary ignored',
        consequenceSummary: 'caller summary ignored',
        declineEffect: 'caller summary ignored',
        now: nowMs,
        ttlMs: 900_000,
      });
      if (created === null) throw new Error('broker create refused');
      const decided = await callApprovalBroker(harness.socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: created.approvalId,
        actionFingerprint: created.actionFingerprint,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({
        ok: true,
        op: 'decide',
        approvalId: created.approvalId,
        state: 'approved',
      });

      let executed = 0;
      const port = createApprovalBrokerExecutionPort({ socketPath: harness.socketPath });
      const registry = gitToolRegistry(port, () => { executed += 1; }, harness.root);
      const spent = await registry.invokeApproved('git', exactInput, created.approvalId);
      expect(spent.isError).not.toBe(true);
      expect(executed).toBe(1);
      expect((await harness.approvals.getById(created.approvalId))?.state).toBe('consumed');
      expect(harness.events.filter((event) => event.type === 'consumed')).toHaveLength(1);

      const replay = await registry.invokeApproved('git', exactInput, created.approvalId);
      expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
      expect(executed).toBe(1);
      expect(harness.events.filter((event) => event.type === 'consumed')).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it('refuses file target drift through the broker, keeps nothing consumed, and cancels the approved row', async () => {
    const harness = await setup();
    try {
      await mkdir(path.join(harness.root, 'dist'));
      const target = 'dist/target.js';
      await writeFile(path.join(harness.root, target), 'one');
      let executed = 0;
      const registry = new ToolRegistry({
        file: {
          async deleteFile(): Promise<ReturnType<typeof ok>> {
            executed += 1;
            return ok(undefined);
          },
        },
      }, { clientId: 'client-1', clientName: 'broker-consume-test' }, {
        profileProvider: (): typeof permissionProfiles.balanced => permissionProfiles.balanced,
        activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({
          workspaceId,
          rootPath: harness.root,
        }),
        approvalRequestCreationPort: createApprovalBrokerCreationPort(harness.socketPath),
        approvalExecutionPort: createApprovalBrokerExecutionPort({ socketPath: harness.socketPath }),
      });
      const input = { workspaceId, path: target };
      const pending = await registry.invoke('delete_file', input);
      expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
      const approvalId = (pending.structuredContent as {
        error?: { details?: { approval?: { approvalId?: unknown } } };
      }).error?.details?.approval?.approvalId;
      expect(typeof approvalId).toBe('string');
      if (typeof approvalId !== 'string') return;
      expect(JSON.stringify(pending.structuredContent)).not.toContain('targetState');

      const decided = await callApprovalBroker(harness.socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint: (pending.structuredContent as {
          error?: { details?: { approval?: { actionFingerprint?: unknown } } };
        }).error?.details?.approval?.actionFingerprint as string,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({
        ok: true,
        op: 'decide',
        approvalId,
        state: 'approved',
      });

      await writeFile(path.join(harness.root, target), 'two');
      const refused = await registry.invokeApproved('delete_file', input, approvalId);
      expect(refused).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('target changed') } },
      });
      expect(executed).toBe(0);
      expect((await harness.approvals.getById(approvalId))?.state).toBe('cancelled');
      expect((await harness.approvals.getById(approvalId))?.consumedAt).toBeNull();
      expect(harness.events.filter((event) => event.type === 'cancelled' && event.reason === 'target-drift')).toHaveLength(1);
      expect(harness.events.filter((event) => event.type === 'consumed')).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('refuses a grant whose goal died between decide and consume before any consume line', async () => {
    const harness = await setup();
    try {
      const frozenAction = { tool: 'file_delete', input: { path: 'dist/dead-goal.js' } };
      const attempt = {
        principal: { kind: 'client' as const, id: 'broker-consume-test-client' },
        action: 'delete' as const,
        resource: { kind: 'file' as const, id: 'dist/dead-goal.js' },
        context: { workspaceId, goalId: 'goal-dead' },
      };
      const created = await createApprovalBrokerCreationPort(harness.socketPath).requestApproval({
        id: 'caller-supplied-id-ignored',
        workspaceId,
        goalId: 'goal-dead',
        category: 'DESTRUCTIVE_FILE',
        frozenAction,
        scope: attempt,
        effectSummary: 'caller summary ignored',
        consequenceSummary: 'caller summary ignored',
        declineEffect: 'caller summary ignored',
        now: nowMs,
        ttlMs: 900_000,
      });
      if (created === null) throw new Error('broker create refused');
      const decided = await callApprovalBroker(harness.socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: created.approvalId,
        actionFingerprint: created.actionFingerprint,
        decision: 'approve',
      });
      expect(decided.ok && decided.value.ok).toBe(true);

      const port = createApprovalBrokerExecutionPort({
        socketPath: harness.socketPath,
        goalLiveness: { isGoalLive: async () => false },
      });
      await expect(port.executeApproved(created.approvalId, frozenAction, attempt, nowMs + 10))
        .resolves.toEqual({ ok: false, reason: 'not-approved' });
      const stored = await harness.approvals.getById(created.approvalId);
      expect(stored?.state).toBe('approved');
      expect(stored?.consumedAt ?? null).toBeNull();
      expect(harness.events.filter((event) => event.type === 'consumed')).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('refuses as store-failed with no execution when the broker socket disappears after decide', async () => {
    const harness = await setup();
    try {
      const target = 'dist/socket-gone.js';
      const { approvalId } = await createAndApprove(harness, target);
      await harness.closeBroker();
      let executed = 0;
      const port = createApprovalBrokerExecutionPort({ socketPath: harness.socketPath });
      const registry = gitToolRegistry(port, () => { executed += 1; });
      const attempt = {
        principal: { kind: 'client' as const, id: 'broker-consume-test-client' },
        action: 'delete' as const,
        resource: { kind: 'file' as const, id: target },
        context: { workspaceId },
      };
      await expect(port.executeApproved(approvalId, { tool: 'file_delete', input: { path: target } }, attempt, nowMs + 10))
        .resolves.toEqual({ ok: false, reason: 'store-failed' });
      const refused = await registry.invokeApproved('git', { workspaceId, args: ['add', '--', 'src/file.ts'] }, approvalId);
      expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
      expect(executed).toBe(0);
      expect((await harness.approvals.getById(approvalId))?.state).toBe('approved');
      expect(harness.events.filter((event) => event.type === 'consumed')).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

describe('broker-owned tool_batch manifest presentation (#19 slice 42)', () => {
  it('creates one pending manifest record from the frozen manifest, derives exact ordered presentation, and spends once', async () => {
    const harness = await setup();
    try {
      await mkdir(path.join(harness.root, 'dist'));
      await writeFile(path.join(harness.root, 'dist/a.js'), 'a');
      await writeFile(path.join(harness.root, 'dist/b.js'), 'b');
      let deletes = 0;
      const registry = new ToolRegistry({
        file: {
          async deleteFile(): Promise<ReturnType<typeof ok>> {
            deletes += 1;
            return ok(undefined);
          },
        },
      }, { clientId: 'client-1', clientName: 'broker-consume-test' }, {
        profileProvider: (): typeof permissionProfiles.balanced => permissionProfiles.balanced,
        activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({
          workspaceId,
          rootPath: harness.root,
        }),
        approvalRequestCreationPort: createApprovalBrokerCreationPort(harness.socketPath),
        approvalExecutionPort: createApprovalBrokerExecutionPort({ socketPath: harness.socketPath }),
      });
      const batchInput = {
        parallel: true,
        maxConcurrency: 8,
        calls: [{
          id: 'del-a',
          tool: 'delete_file',
          arguments: { workspaceId, path: 'dist/a.js' },
        }],
        groups: [{
          id: 'g1',
          parallel: true,
          calls: [{
            id: 'del-b',
            tool: 'delete_file',
            arguments: { workspaceId, path: 'dist/b.js' },
          }],
        }],
      };
      const pending = await registry.invoke('tool_batch', batchInput);
      expect(deletes).toBe(0);
      const pendingApproval = (pending.structuredContent as {
        error?: { details?: { approval?: { approvalId?: unknown; actionFingerprint?: unknown } } };
      }).error?.details?.approval;
      expect(typeof pendingApproval?.approvalId).toBe('string');
      expect(typeof pendingApproval?.actionFingerprint).toBe('string');
      const approvalId = pendingApproval!.approvalId as string;
      const actionFingerprint = pendingApproval!.actionFingerprint as string;

      expect(await harness.approvals.listPendingIds(workspaceId)).toEqual([approvalId]);
      const record = await harness.approvals.getById(approvalId);
      if (record === null) throw new Error('expected broker-created pending record');
      expect(record.state).toBe('pending');
      expect(record.effectSummary).toBe('Execute 2 exact actions: delete_file x2');
      expect(record.consequenceSummary).toBe(
        'Exact batch manifest of 2 actions. Only the exact actions recorded in this manifest are covered; any other action or target is refused.',
      );
      expect(record.blastRadius).toEqual([
        'del-a: delete_file — dist/a.js',
        'del-b: delete_file — dist/b.js',
      ]);
      expect(record.reversibility).toBeUndefined();
      expect(record.safeguards).toBeUndefined();
      expect(record.uncertainty).toBeUndefined();
      expect(record.targetStateRequired).toBe(true);
      const digest = record.targetState?.digest;
      expect(typeof digest).toBe('string');
      const pendingJson = JSON.stringify(pending.structuredContent);
      expect(pendingJson).not.toContain('targetState');
      expect(pendingJson).not.toContain(digest!);

      const rendered = renderApprovalPresentation(record);
      expect(rendered).toContain('Execute 2 exact actions: delete_file x2');
      expect(rendered).toContain('del-a: delete_file — dist/a.js');
      expect(rendered).toContain('del-b: delete_file — dist/b.js');
      expect(rendered).toContain('no action in this exact batch manifest will execute');
      expect(rendered).not.toContain(digest!);
      expect(rendered).toContain(`Approve ${approvalId}`);
      expect(rendered).toContain(`Deny ${approvalId}`);

      const decided = await callApprovalBroker(harness.socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({
        ok: true,
        op: 'decide',
        approvalId,
        state: 'approved',
      });

      const spent = await registry.invokeApproved('tool_batch', batchInput, approvalId);
      expect(spent.isError).not.toBe(true);
      expect(deletes).toBe(2);
      expect((await harness.approvals.getById(approvalId))?.state).toBe('consumed');
      const replay = await registry.invokeApproved('tool_batch', batchInput, approvalId);
      expect(replay).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_DENIED' } } });
      expect(deletes).toBe(2);
    } finally {
      await harness.close();
    }
  });

  it('refuses an unshowable manifest and an oversized create line with no record', async () => {
    const harness = await setup();
    try {
      const port = createApprovalBrokerCreationPort(harness.socketPath);
      const refused = await port.requestApproval({
        id: 'caller-supplied-id-ignored',
        workspaceId,
        category: 'DESTRUCTIVE_FILE',
        frozenAction: {
          tool: 'tool_batch',
          input: {
            parallel: true,
            maxConcurrency: 8,
            calls: [{
              id: 'long',
              tool: 'delete_file',
              input: { workspaceId, path: `dist/${'x'.repeat(520)}` },
              dependencies: [],
              parallelSafe: false,
            }],
          },
        },
        scope: { context: { workspaceId } },
        effectSummary: 'caller summary ignored',
        consequenceSummary: 'caller summary ignored',
        declineEffect: 'caller summary ignored',
        now: nowMs,
        ttlMs: 900_000,
      });
      expect(refused).toBeNull();
      expect(await harness.approvals.listPendingIds(workspaceId)).toEqual([]);

      const oversized = JSON.stringify({
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId,
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete_file', input: { path: 'x'.repeat(APPROVAL_BROKER_MAX_REQUEST_BYTES) } },
        scope: { context: { workspaceId } },
        targetStateRequired: false,
      });
      expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(APPROVAL_BROKER_MAX_REQUEST_BYTES);
      await expect(rawBrokerLine(harness.socketPath, `${oversized}\n`)).resolves.toEqual({
        ok: false,
        reason: 'malformed-request',
      });
      expect(await harness.approvals.listPendingIds(workspaceId)).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
