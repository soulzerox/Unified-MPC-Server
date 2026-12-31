import { spawnSync } from 'node:child_process';
import { mkdtemp, chmod, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  computeApprovalActionFingerprint,
  createApprovalOperatorCredential,
  serializeApprovalOperatorCredential,
  type ApprovalPresentationRequest,
} from '@unified-mpc/domain';
import type { ApprovalRequestService } from '@unified-mpc/application';
import {
  APPROVAL_BROKER_DECISION_TIMEOUT_MS,
  APPROVAL_BROKER_DIRECTORY_MODE,
  APPROVAL_BROKER_GROUP_DIRECTORY_MODE,
  APPROVAL_BROKER_GROUP_SOCKET_MODE,
  APPROVAL_BROKER_MAX_REQUEST_BYTES,
  APPROVAL_BROKER_PROTOCOL_VERSION,
  APPROVAL_BROKER_SOCKET_MODE,
  answerApprovalBrokerLine,
  buildBrokerApprovalSummaries,
  callApprovalBroker,
  createApprovalBrokerCreationPort,
  createApprovalBrokerExecutionPort,
  createApprovalBrokerService,
  parseApprovalBrokerRequest,
  parseApprovalBrokerResponse,
  startApprovalBrokerServer,
  type ApprovalBrokerDecisionDialog,
  type ApprovalBrokerOperatorSecretPrompt,
  type ApprovalBrokerService,
} from './approvals-broker.js';
import { isUidInGroup, loadPeerCredentialReader, resetPeerCredentialReaderCacheForTests } from './peercred.js';

beforeAll(() => {
  resetPeerCredentialReaderCacheForTests();
  if (process.platform !== 'linux' || loadPeerCredentialReader() !== null) return;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  spawnSync(process.execPath, [path.join(repoRoot, 'scripts/build-cli-native-addon.mjs')], { stdio: 'ignore' });
  resetPeerCredentialReaderCacheForTests();
});

interface StubLog {
  readonly created: unknown[];
  readonly inspected: unknown[];
  readonly recorded: unknown[];
  readonly consumed: unknown[];
}

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const OPERATOR_SECRET = 'broker-operator-secret-1234';

function decidingDialog(intent: 'approve' | 'deny' | 'unavailable' = 'approve'): ApprovalBrokerDecisionDialog {
  return async (input) => ({ requestId: input.request.requestId, intent });
}

function presentationRequestFor(requestId = 'ap-1'): ApprovalPresentationRequest {
  return {
    requestId,
    category: 'DESTRUCTIVE_FILE',
    effectSummary: 'Deletes dist/a.js.',
    blastRadius: [],
    consequenceSummary: 'Deletes one file inside the workspace.',
    safeguards: [],
    declineEffect: 'The frozen action will not run.',
    uncertainty: [],
    expiresAt: 1_000,
  };
}

function enrolledCredential(): string {
  const credential = createApprovalOperatorCredential(OPERATOR_SECRET);
  if (credential === null) throw new Error('test secret must be long enough');
  return serializeApprovalOperatorCredential(credential);
}

function unusableCredential(): string {
  const credential = createApprovalOperatorCredential(OPERATOR_SECRET);
  if (credential === null) throw new Error('test secret must be long enough');
  return JSON.stringify({ ...credential, cost: { N: 1, r: 8, p: 1 } });
}

function stubService(overrides: Partial<ApprovalBrokerService> = {}): { service: ApprovalBrokerService; log: StubLog } {
  const log: StubLog = { created: [], inspected: [], recorded: [], consumed: [] };
  const service: ApprovalBrokerService = {
    create: async (input) => {
      log.created.push(input);
      return { approvalId: 'ap-1', expiresAt: 1_000 };
    },
    listPending: async () => [{ requestId: 'ap-1', expiresAt: 1_000, summary: 'Deletes dist/a.js.' }],
    history: async () => [{
      requestId: 'ap-0',
      state: 'denied',
      category: 'DESTRUCTIVE_FILE',
      effectSummary: 'Deletes dist/a.js.',
      createdAt: 900,
      decidedAt: 950,
      consumedAt: null,
    }],
    inspectDecision: async (input) => {
      log.inspected.push(input);
      return {
        ok: true,
        preview: {
          approvalId: input.approvalId,
          workspaceId: 'ws-1',
          actionFingerprint: input.actionFingerprint,
          presentationRequest: presentationRequestFor(input.approvalId),
        },
      };
    },
    recordDecision: async (input) => {
      log.recorded.push(input);
      return { ok: true, approvalId: input.approvalId, state: input.decision === 'approve' ? 'approved' : 'denied' };
    },
    consume: async (input) => {
      log.consumed.push(input);
      return { ok: true };
    },
    operatorCredential: () => enrolledCredential(),
    ...overrides,
  };
  return { service, log };
}

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function socketDirectory(): Promise<{ directory: string; socketPath: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-approval-broker-'));
  directories.push(directory);
  // mkdtemp creates 0700, which is what the broker requires.
  return { directory, socketPath: path.join(directory, 'broker.sock') };
}

describe('parseApprovalBrokerRequest', () => {
  it('accepts the closed operation set and refuses everything else', () => {
    expect(parseApprovalBrokerRequest({
      op: 'listPending',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
    })).toEqual({ ok: true, value: { op: 'listPending', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1' } });

    expect(parseApprovalBrokerRequest({ op: 'spend', version: APPROVAL_BROKER_PROTOCOL_VERSION }))
      .toEqual({ ok: false, reason: 'unknown-operation' });
    expect(parseApprovalBrokerRequest({ op: 'execute', version: APPROVAL_BROKER_PROTOCOL_VERSION }))
      .toEqual({ ok: false, reason: 'unknown-operation' });
    expect(parseApprovalBrokerRequest({ op: 'listPending', version: APPROVAL_BROKER_PROTOCOL_VERSION + 1, workspaceId: 'ws-1' }))
      .toEqual({ ok: false, reason: 'unsupported-version' });
    expect(parseApprovalBrokerRequest({ op: 'listPending', version: 1, workspaceId: 'ws-1' }))
      .toEqual({ ok: false, reason: 'unsupported-version' });
    expect(parseApprovalBrokerRequest({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    })).toEqual({
      ok: true,
      value: {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      },
    });
  });

  it('accepts a broker-created target-state binding and refuses inconsistent or malformed create shapes', () => {
    const targetState = {
      version: 1,
      algorithm: 'unified-approval-target-state/v1',
      digest: `sha256:${'b'.repeat(64)}`,
      kind: 'filesystem',
    };
    const base = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'delete' },
      scope: { action: 'delete' },
    };
    const required = parseApprovalBrokerRequest({
      ...base,
      targetStateRequired: true,
      targetState,
    });
    expect(required).toEqual({
      ok: true,
      value: {
        ...base,
        targetStateRequired: true,
        targetState,
      },
    });
    const notRequired = parseApprovalBrokerRequest({ ...base, targetStateRequired: false });
    expect(notRequired.ok && notRequired.value).toMatchObject({ targetStateRequired: false });
    if (notRequired.ok) expect('targetState' in notRequired.value).toBe(false);
    for (const bad of [
      { ...base },
      { ...base, targetStateRequired: 'false' },
      { ...base, targetStateRequired: true },
      { ...base, targetStateRequired: false, targetState },
      { ...base, targetStateRequired: true, targetState: null },
      { ...base, targetStateRequired: true, targetState: { ...targetState, digest: 'sha256:short' } },
      { ...base, targetStateRequired: true, targetState: { ...targetState, kind: 'unknown' } },
      { ...base, targetStateRequired: true, targetState: { ...targetState, extra: true } },
      { ...base, targetStateRequired: true, targetState: { ...targetState, algorithm: 'other' } },
      { ...base, targetStateRequired: true, targetState: { ...targetState, version: 2 } },
    ]) {
      expect(parseApprovalBrokerRequest(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'malformed-request' });
    }
    for (const version of [1, 2, 3, 4, 6]) {
      expect(parseApprovalBrokerRequest({ ...base, targetStateRequired: false, version }))
        .toEqual({ ok: false, reason: 'unsupported-version' });
    }
  });

  it('accepts consume with a caller attempt and refuses caller-supplied authority fields', () => {
    const attempt = {
      principal: { kind: 'client', id: 'client-1' },
      action: 'delete',
      resource: { kind: 'file', id: 'dist/a.js' },
      context: { workspaceId: 'ws-1', goalId: 'goal-1' },
    };
    const valid = {
      op: 'consume',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt,
    };
    expect(parseApprovalBrokerRequest(valid)).toEqual({ ok: true, value: valid });
    const targetState = {
      version: 1,
      algorithm: 'unified-approval-target-state/v1',
      digest: `sha256:${'b'.repeat(64)}`,
      kind: 'git',
    };
    expect(parseApprovalBrokerRequest({ ...valid, targetState })).toEqual({
      ok: true,
      value: { ...valid, targetState },
    });
    for (const bad of [
      { ...valid, targetState: null },
      { ...valid, targetState: { ...targetState, digest: 'sha256:short' } },
      { ...valid, targetState: { ...targetState, kind: 'bad' } },
      { ...valid, targetState: { ...targetState, extra: true } },
      { ...valid, targetState: 'sha256:' + 'a'.repeat(64) },
    ]) {
      expect(parseApprovalBrokerRequest(bad)).toEqual({ ok: false, reason: 'malformed-request' });
    }
    // Version is checked before op: a v3 consume request is unsupported, not unknown.
    for (const version of [1, 2, 3, 4, 6]) {
      expect(parseApprovalBrokerRequest({ ...valid, version }))
        .toEqual({ ok: false, reason: 'unsupported-version' });
    }
    for (const field of ['frozenAction', 'scope', 'workspaceId', 'decision', 'credential', 'summary', 'effectSummary']) {
      expect(parseApprovalBrokerRequest({ ...valid, [field]: 'caller-supplied' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
    for (const bad of [
      { ...valid, approvalId: '' },
      { ...valid, approvalId: 'x'.repeat(129) },
      { ...valid, actionFingerprint: 'sha256:short' },
      { ...valid, attempt: null },
      { ...valid, attempt: [] },
      { ...valid, attempt: 'attempt' },
    ]) {
      expect(parseApprovalBrokerRequest(bad)).toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('refuses unexpected fields on the read operations', () => {
    const listPending = {
      op: 'listPending',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
    };
    const history = {
      op: 'history',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      limit: 10,
    };
    expect(parseApprovalBrokerRequest(listPending).ok).toBe(true);
    expect(parseApprovalBrokerRequest(history).ok).toBe(true);
    for (const field of ['DISPLAY', 'operatorSecret', 'presentation', 'workspace', 'limit']) {
      expect(parseApprovalBrokerRequest({ ...listPending, [field]: 'caller-supplied' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
    for (const field of ['DISPLAY', 'operatorSecret', 'presentation', 'workspace']) {
      expect(parseApprovalBrokerRequest({ ...history, [field]: 'caller-supplied' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('refuses malformed decide and any caller-supplied dialog or presentation field', () => {
    const valid = {
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    };
    expect(parseApprovalBrokerRequest({ ...valid, approvalId: '' }).ok).toBe(false);
    expect(parseApprovalBrokerRequest({ ...valid, approvalId: 'x'.repeat(129) }).ok).toBe(false);
    expect(parseApprovalBrokerRequest({ ...valid, actionFingerprint: 'sha256:short' }).ok).toBe(false);
    expect(parseApprovalBrokerRequest({ ...valid, decision: 'allow' }).ok).toBe(false);
    for (const field of [
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'DBUS_SESSION_BUS_ADDRESS',
      'XAUTHORITY',
      'credentialPath',
      'operatorSecret',
      'effectSummary',
      'presentation',
      'frozenAction',
      'workspaceId',
    ]) {
      expect(parseApprovalBrokerRequest({ ...valid, [field]: 'caller-supplied' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('refuses transport bounds the store would refuse later', () => {
    const request = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'delete' },
      scope: { action: 'delete' },
    };
    expect(parseApprovalBrokerRequest({ ...request, ttlMs: 86_400_001 }).ok).toBe(false);
  });

  it('accepts an optional goal id on create and refuses malformed or unexpected fields', () => {
    const request = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'delete' },
      scope: { action: 'delete' },
    };
    const parsed = parseApprovalBrokerRequest({ ...request, goalId: 'goal-1' });
    expect(parsed.ok && parsed.value).toEqual({
      ...request,
      goalId: 'goal-1',
    });
    const withoutGoal = parseApprovalBrokerRequest(request);
    expect(withoutGoal.ok).toBe(true);
    if (withoutGoal.ok) expect('goalId' in withoutGoal.value).toBe(false);
    for (const goalId of ['', 'g'.repeat(129), 42, null]) {
      expect(parseApprovalBrokerRequest({ ...request, goalId }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
    for (const field of ['DISPLAY', 'operatorSecret', 'credentialPath', 'presentation', 'workspace']) {
      expect(parseApprovalBrokerRequest({ ...request, [field]: 'caller-supplied' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('accepts an optional bounded trace id on create and refuses malformed values (#136)', () => {
    const request = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'delete' },
      scope: { action: 'delete' },
    };
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parsed = parseApprovalBrokerRequest({ ...request, traceId });
    expect(parsed.ok && parsed.value).toEqual({ ...request, traceId });
    for (const invalid of ['', 'not-a-trace-id', '0'.repeat(32), 42, null]) {
      expect(parseApprovalBrokerRequest({ ...request, traceId: invalid }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('refuses caller-supplied explainability fields on create because the broker owns presentation', () => {
    const request = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_GIT',
      frozenAction: { tool: 'git', input: { args: ['clean', '-fd'] } },
      scope: { action: 'delete' },
    };
    const callerFields: ReadonlyArray<readonly [string, unknown]> = [
      ['agentRationale', 'Remove stale build output before rerunning tests.'],
      ['blastRadius', ['Git operation: `clean`; uncommitted changes can be lost.']],
      ['reversibility', { canUndo: false, summary: 'Irreversible: git clean removes untracked files.' }],
      ['safeguards', ['Target manifest: the frozen action names the clean operation.']],
      ['uncertainty', ['Unified cannot bound every effect before execution.']],
    ];
    for (const [field, value] of callerFields) {
      expect(parseApprovalBrokerRequest({ ...request, [field]: value }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });

  it('refuses caller-supplied summary fields on create because the broker owns presentation', () => {
    const request = {
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'delete' },
      scope: { action: 'delete' },
    };
    for (const field of ['effectSummary', 'consequenceSummary', 'declineEffect', 'summary', 'presentation']) {
      expect(parseApprovalBrokerRequest({ ...request, [field]: 'Trust me, delete nothing.' }))
        .toEqual({ ok: false, reason: 'malformed-request' });
    }
  });
});

describe('createApprovalBrokerService', () => {
  it('carries a stored request trace id into decision previews (#136)', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const broker = createApprovalBrokerService({
      getApprovalService: () => ({
        describeApprovalDecision: async () => ({
          ok: true,
          description: {
            requestId: 'ap-1',
            workspaceId: 'ws-1',
            actionFingerprint: FINGERPRINT,
            presentation: 'Deletes dist/a.js.',
            presentationRequest: presentationRequestFor('ap-1'),
            traceId,
          },
        }),
      }) as unknown as ApprovalRequestService,
      operatorCredential: () => enrolledCredential(),
    });
    await expect(broker.inspectDecision({
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      now: 1_000,
    })).resolves.toEqual({
      ok: true,
      preview: {
        approvalId: 'ap-1',
        workspaceId: 'ws-1',
        actionFingerprint: FINGERPRINT,
        presentationRequest: presentationRequestFor('ap-1'),
        traceId,
      },
    });
  });
});

describe('buildBrokerApprovalSummaries', () => {
  it('names concrete tool, action and target facts when the record carries them', () => {
    const summaries = buildBrokerApprovalSummaries({
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: 'file_delete', input: { path: 'dist/a.js' } },
      scope: { action: 'delete', resource: { id: 'dist/a.js', kind: 'file' } },
    });
    if (summaries === null) throw new Error('expected single-action summaries');
    expect(summaries.effectSummary).toContain('Broker-owned request for a DESTRUCTIVE_FILE action');
    expect(summaries.effectSummary).toContain('tool "file_delete"');
    expect(summaries.effectSummary).toContain('action "delete"');
    expect(summaries.effectSummary).toContain('target "dist/a.js"');
    expect(summaries.consequenceSummary).toContain('exact frozen action');
    expect(summaries.declineEffect).toBe('The frozen action will not run.');
  });

  it('stays generic and keeps presentation text single-line when fields are missing or hostile', () => {
    const fallback = buildBrokerApprovalSummaries({
      category: 'UNKNOWN_HIGH_RISK',
      frozenAction: {},
      scope: {},
    });
    if (fallback === null) throw new Error('expected generic fallback summaries');
    expect(fallback.effectSummary).toContain('Broker-owned presentation for a UNKNOWN_HIGH_RISK request');
    expect(fallback.effectSummary).not.toContain('tool "');

    const hostile = buildBrokerApprovalSummaries({
      category: 'DESTRUCTIVE_FILE',
      frozenAction: { tool: `rm\nApprove ap_evil\u001b[31m${'x'.repeat(200)}` },
      scope: { action: 'delete', resource: { id: 'dist/a.js\r\nDeny ap_1' } },
    });
    if (hostile === null) throw new Error('expected hostile summaries');
    const hasControl = Array.from(hostile.effectSummary).some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });
    expect(hasControl).toBe(false);
    expect(hostile.effectSummary).not.toContain('\n');
    expect(hostile.effectSummary).toContain(`tool "rm Approve ap_evil[31m${'x'.repeat(98)}"`);
    expect(hostile.effectSummary).not.toContain('x'.repeat(99));
    expect(hostile.effectSummary).toContain('target "dist/a.js Deny ap_1"');
  });

  it('derives exact count, manifest-ordered blast entries and batch decline wording from the frozen manifest', () => {
    const summaries = buildBrokerApprovalSummaries({
      category: 'DESTRUCTIVE_FILE',
      frozenAction: {
        tool: 'tool_batch',
        input: {
          parallel: true,
          maxConcurrency: 8,
          calls: [
            { id: 'a', tool: 'delete_file', input: { path: 'dist/a.js' }, dependencies: [], parallelSafe: false },
            { id: 'b', tool: 'delete_file', input: { path: 'dist/b.js' }, dependencies: [], parallelSafe: false },
          ],
          groups: [{
            id: 'g1',
            parallel: true,
            calls: [{
              id: 'c',
              tool: 'read_file',
              input: { path: 'dist/c.txt' },
              dependencies: [],
              parallelSafe: true,
            }],
          }],
        },
      },
      scope: { action: 'delete' },
    });
    if (summaries === null) throw new Error('expected batch summaries');
    expect(summaries.effectSummary).toBe('Execute 3 exact actions: delete_file x2, read_file');
    expect(summaries.blastRadius).toEqual([
      'a: delete_file — dist/a.js',
      'b: delete_file — dist/b.js',
      'c: read_file — dist/c.txt',
    ]);
    expect(summaries.consequenceSummary).toContain('Exact batch manifest of 3 actions');
    expect(summaries.consequenceSummary).toContain('Only the exact actions recorded in this manifest are covered');
    expect(summaries.declineEffect).toBe(
      'If denied, no action in this exact batch manifest will execute; the agent may request a narrower manifest or stop this step.',
    );
  });

  it('refuses hostile, malformed, nested, duplicate, over-count and oversized manifests closed', () => {
    const call = (id: string, tool: string, input: unknown = {}): {
      id: string; tool: string; input: unknown; dependencies: string[]; parallelSafe: boolean;
    } => ({
      id, tool, input, dependencies: [], parallelSafe: false,
    });
    const manifest = (calls: readonly ReturnType<typeof call>[]): {
      parallel: boolean; maxConcurrency: number; calls: readonly ReturnType<typeof call>[];
    } => ({
      parallel: true, maxConcurrency: 8, calls,
    });
    const refusals: ReadonlyArray<readonly [string, unknown]> = [
      ['malformed', null],
      ['bad call list', { parallel: true, maxConcurrency: 8, calls: 'nope' }],
      ['zero children', manifest([])],
      ['nested batch', manifest([call('nested', 'tool_batch', { calls: [] })])],
      ['duplicate ids', manifest([call('dup', 'git'), call('dup', 'git')])],
      ['over 50 children', manifest(Array.from({ length: 51 }, (_, index) => call(`c${index}`, 'git')))],
      ['oversized blast entry', manifest([call('long', 'delete_file', { path: 'x'.repeat(520) })])],
      ['oversized effect summary', manifest(
        Array.from({ length: 40 }, (_, index) => call(`tool${index}`, `tool${index}${'x'.repeat(60)}`)),
      )],
    ];
    for (const [label, input] of refusals) {
      const summaries = buildBrokerApprovalSummaries({
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'tool_batch', input },
        scope: { action: 'delete' },
      });
      expect(summaries, label).toBeNull();
    }
  });

  it('refuses an unshowable manifest at the create adapter as create-refused without touching the store', async () => {
    let serviceRequests = 0;
    const broker = createApprovalBrokerService({
      getApprovalService: (): ApprovalRequestService => {
        serviceRequests += 1;
        return {
          async requestApproval(): Promise<never> {
            throw new Error('unshowable manifest must not reach the store');
          },
        } as unknown as ApprovalRequestService;
      },
      operatorCredential: () => enrolledCredential(),
    });
    const response = await answerApprovalBrokerLine(JSON.stringify({
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: {
        tool: 'tool_batch',
        input: {
          parallel: true,
          maxConcurrency: 8,
          calls: [{
            id: 'long',
            tool: 'delete_file',
            input: { path: 'x'.repeat(520) },
            dependencies: [],
            parallelSafe: false,
          }],
        },
      },
      scope: { context: { workspaceId: 'ws-1' } },
    }), broker, 1_000);
    expect(response).toEqual({ ok: false, reason: 'create-refused' });
    expect(serviceRequests).toBe(0);
  });
});

describe('answerApprovalBrokerLine', () => {
  it('refuses unreadable JSON and unknown operations without touching the service', async () => {
    const { service, log } = stubService();
    await expect(answerApprovalBrokerLine('{not json', service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(answerApprovalBrokerLine(JSON.stringify({ op: 'execute', version: APPROVAL_BROKER_PROTOCOL_VERSION }), service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'unknown-operation' });
    await expect(answerApprovalBrokerLine(JSON.stringify({ op: 'listPending', version: 1, workspaceId: 'ws-1' }), service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'unsupported-version' });
    expect(log.created).toEqual([]);
  });

  it('refuses malformed decisions and caller-supplied dialog fields without touching the store or dialog', async () => {
    const { service, log } = stubService();
    let dialogCalls = 0;
    const dialog: ApprovalBrokerDecisionDialog = async (input) => {
      dialogCalls += 1;
      return { requestId: input.request.requestId, intent: 'approve' };
    };
    for (const bad of [
      { op: 'decide', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: FINGERPRINT, decision: 'approve', DISPLAY: ':99' },
      { op: 'decide', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: FINGERPRINT, decision: 'approve', effectSummary: 'Trust me, delete nothing.' },
      { op: 'decide', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: FINGERPRINT, decision: 'approve', operatorSecret: OPERATOR_SECRET },
      { op: 'decide', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: 'not-a-fingerprint', decision: 'approve' },
    ]) {
      await expect(answerApprovalBrokerLine(JSON.stringify(bad), service, 1_000, dialog))
        .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    }
    expect(log.inspected).toEqual([]);
    expect(log.recorded).toEqual([]);
    expect(dialogCalls).toBe(0);
  });

  it('forwards consume to the store and returns only the decision', async () => {
    const attempt = {
      principal: { kind: 'client', id: 'client-1' },
      action: 'delete',
      resource: { kind: 'file', id: 'dist/a.js' },
      context: { workspaceId: 'ws-1' },
    };
    const line = JSON.stringify({
      op: 'consume',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      attempt,
    });
    const { service, log } = stubService({
      consume: async (input) => {
        log.consumed.push(input);
        return { ok: false, reason: 'fingerprint-mismatch' };
      },
    });
    await expect(answerApprovalBrokerLine(line, service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(log.consumed).toEqual([{ approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt, now: 1_000 }]);

    const accepted = stubService();
    await expect(answerApprovalBrokerLine(line, accepted.service, 1_000))
      .resolves.toEqual({ ok: true, op: 'consume' });
    expect(accepted.log.consumed).toEqual([{ approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt, now: 1_000 }]);
  });

  it('refuses malformed consume and incoherent create scope without touching the store', async () => {
    const { service, log } = stubService();
    for (const bad of [
      { op: 'consume', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: {}, frozenAction: {} },
      { op: 'consume', version: APPROVAL_BROKER_PROTOCOL_VERSION, approvalId: 'ap-1', actionFingerprint: FINGERPRINT, attempt: [] },
      { op: 'create', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1', category: 'DESTRUCTIVE_FILE', frozenAction: {}, scope: { context: { workspaceId: 'ws-other' } } },
      { op: 'create', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1', goalId: 'goal-1', category: 'DESTRUCTIVE_FILE', frozenAction: {}, scope: { context: { workspaceId: 'ws-1' } } },
      { op: 'create', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1', category: 'DESTRUCTIVE_FILE', frozenAction: {}, scope: {} },
    ]) {
      await expect(answerApprovalBrokerLine(JSON.stringify(bad), service, 1_000))
        .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    }
    expect(log.consumed).toEqual([]);
    expect(log.created).toEqual([]);
  });

  it('refuses mismatch, not-found, not-pending and expired before showing a dialog or writing', async () => {
    for (const reason of ['fingerprint-mismatch', 'not-found', 'not-pending', 'expired'] as const) {
      const { service, log } = stubService({
        inspectDecision: async () => ({ ok: false, reason }),
      });
      let dialogCalls = 0;
      const dialog: ApprovalBrokerDecisionDialog = async (input) => {
        dialogCalls += 1;
        return { requestId: input.request.requestId, intent: 'approve' };
      };
      await expect(answerApprovalBrokerLine(JSON.stringify({
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      }), service, 1_000, dialog)).resolves.toEqual({ ok: false, reason });
      expect(dialogCalls).toBe(0);
      expect(log.recorded).toEqual([]);
    }
  });

  it('shows broker-owned presentation and writes only the exact confirmed id and fingerprint', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const { service, log } = stubService({
      inspectDecision: async (input) => {
        log.inspected.push(input);
        return {
          ok: true,
          preview: {
            approvalId: 'ap-1',
            workspaceId: 'ws-stored',
            actionFingerprint: FINGERPRINT,
            presentationRequest: presentationRequestFor('ap-1'),
            traceId,
          },
        };
      },
    });
    const dialogs: unknown[] = [];
    const dialogOptions: unknown[] = [];
    const dialog: ApprovalBrokerDecisionDialog = async (input, options) => {
      dialogs.push(input);
      dialogOptions.push(options);
      return { requestId: input.request.requestId, intent: 'deny' };
    };
    const prompts: unknown[] = [];
    const promptOptions: unknown[] = [];
    const secretPrompt: ApprovalBrokerOperatorSecretPrompt = async (input, options) => {
      prompts.push(input);
      promptOptions.push(options);
      return OPERATOR_SECRET;
    };
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'deny',
    }), service, 1_000, dialog, secretPrompt)).resolves.toEqual({
      ok: true,
      op: 'decide',
      approvalId: 'ap-1',
      state: 'denied',
    });
    expect(prompts).toEqual([{
      workspaceId: 'ws-stored',
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'deny',
    }]);
    expect(dialogs).toEqual([{
      request: presentationRequestFor('ap-1'),
      choices: ['deny'],
    }]);
    expect(promptOptions).toEqual([{ traceId }]);
    expect(dialogOptions).toEqual([{ traceId }]);
    expect(log.recorded).toEqual([{
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'deny',
      now: 1_000,
    }]);
  });

  it('binds the write to the exact identity shown in the dialog preview', async () => {
    const { service, log } = stubService({
      inspectDecision: async (input) => {
        log.inspected.push(input);
        return {
          ok: true,
          preview: {
            approvalId: 'ap-preview',
            workspaceId: 'ws-stored',
            actionFingerprint: `sha256:${'b'.repeat(64)}`,
            presentationRequest: presentationRequestFor('ap-preview'),
          },
        };
      },
    });
    const decided = await answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    }), service, 1_000, decidingDialog(), async () => OPERATOR_SECRET);
    expect(decided).toEqual({ ok: true, op: 'decide', approvalId: 'ap-preview', state: 'approved' });
    expect(log.recorded).toEqual([{
      approvalId: 'ap-preview',
      actionFingerprint: `sha256:${'b'.repeat(64)}`,
      decision: 'approve',
      now: 1_000,
    }]);
  });

  it('allows the default decide call timeout to outlast the secret prompt and native dialog', () => {
    expect(APPROVAL_BROKER_DECISION_TIMEOUT_MS).toBeGreaterThan(2 * 5 * 60_000);
  });

  it('refuses declined, unavailable, forged or throwing dialogs without writing a decision', async () => {
    for (const outcome of ['deny', 'unavailable', 'wrong-id', 'malformed', 'throw'] as const) {
      const { service, log } = stubService();
      const dialog: ApprovalBrokerDecisionDialog = async (input) => {
        if (outcome === 'throw') throw new Error('desktop failed');
        if (outcome === 'malformed') return 'approved' as never;
        return {
          requestId: outcome === 'wrong-id' ? 'ap-other' : input.request.requestId,
          intent: outcome === 'deny' ? 'deny' : outcome === 'unavailable' ? 'unavailable' : 'approve',
        };
      };
      await expect(answerApprovalBrokerLine(JSON.stringify({
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      }), service, 1_000, dialog, async () => OPERATOR_SECRET)).resolves.toEqual({
        ok: false,
        reason: outcome === 'deny' ? 'dialog-declined' : 'dialog-unavailable',
      });
      expect(log.recorded).toEqual([]);
    }
  });

  it('refuses a default broker without secret prompt or dialog ports instead of writing', async () => {
    const { service, log } = stubService();
    const line = JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    });
    await expect(answerApprovalBrokerLine(line, service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'credential-unavailable' });
    await expect(answerApprovalBrokerLine(line, service, 1_000, decidingDialog()))
      .resolves.toEqual({ ok: false, reason: 'credential-unavailable' });
    await expect(answerApprovalBrokerLine(line, service, 1_000, undefined, async () => OPERATOR_SECRET))
      .resolves.toEqual({ ok: false, reason: 'dialog-unavailable' });
    expect(log.recorded).toEqual([]);
  });

  it('refuses a missing broker credential before prompting or showing a dialog', async () => {
    for (const stored of [null, 'not-json'] as const) {
      const { service, log } = stubService({ operatorCredential: () => stored });
      let prompts = 0;
      let dialogs = 0;
      const dialog: ApprovalBrokerDecisionDialog = async (input) => {
        dialogs += 1;
        return { requestId: input.request.requestId, intent: 'approve' };
      };
      await expect(answerApprovalBrokerLine(JSON.stringify({
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      }), service, 1_000, dialog, async () => {
        prompts += 1;
        return OPERATOR_SECRET;
      })).resolves.toEqual({ ok: false, reason: 'credential-missing' });
      expect(prompts).toBe(0);
      expect(dialogs).toBe(0);
      expect(log.recorded).toEqual([]);
    }
  });

  it('refuses an unusable broker credential after evaluation and before any dialog', async () => {
    const { service, log } = stubService({ operatorCredential: unusableCredential });
    const dialogs = 0;
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    }), service, 1_000, decidingDialog(), async () => OPERATOR_SECRET)).resolves.toEqual({ ok: false, reason: 'credential-unusable' });
    expect(dialogs).toBe(0);
    expect(log.recorded).toEqual([]);
  });

  it('refuses a missing, cancelled, unavailable or mismatched operator secret before showing a dialog', async () => {
    for (const [prompt, expected] of [
      [async (): Promise<string | null> => null, 'credential-unavailable'],
      [async (): Promise<string | null> => { throw new Error('desktop failed'); }, 'credential-unavailable'],
      [async (): Promise<string | null> => 'wrong-operator-secret', 'credential-mismatch'],
    ] as const) {
      const { service, log } = stubService();
      let dialogs = 0;
      const dialog: ApprovalBrokerDecisionDialog = async (input) => {
        dialogs += 1;
        return { requestId: input.request.requestId, intent: 'approve' };
      };
      await expect(answerApprovalBrokerLine(JSON.stringify({
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      }), service, 1_000, dialog, prompt)).resolves.toEqual({
        ok: false,
        reason: expected,
      });
      expect(dialogs).toBe(0);
      expect(log.recorded).toEqual([]);
    }
  });

  it('surfaces a post-dialog revalidation refusal instead of reporting success', async () => {
    const { service, log } = stubService({
      recordDecision: async (input) => {
        log.recorded.push(input);
        return { ok: false, reason: 'not-pending' };
      },
    });
    const dialog = decidingDialog();
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    }), service, 1_000, dialog, async () => OPERATOR_SECRET)).resolves.toEqual({ ok: false, reason: 'not-pending' });
    expect(log.recorded).toEqual([{
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
      now: 1_000,
    }]);
  });

  it('turns a store failure into a refusal rather than an exception', async () => {
    const { service } = stubService({
      listPending: async () => { throw new Error('disk on fire'); },
    });
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'listPending',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
    }), service, 1_000)).resolves.toEqual({ ok: false, reason: 'store-failed' });
  });

  it('reports a store refusal of create as create-refused, not bad input', async () => {
    const { service } = stubService({ create: async () => null });
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: {},
      scope: { context: { workspaceId: 'ws-1' } },
    }), service, 1_000)).resolves.toEqual({ ok: false, reason: 'create-refused' });
  });

  it('forwards an optional goal id to the store so goal-terminal cancellation covers the request', async () => {
    const { service, log } = stubService();
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'create',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      targetStateRequired: false,
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      category: 'DESTRUCTIVE_FILE',
      frozenAction: {},
      scope: { context: { workspaceId: 'ws-1', goalId: 'goal-1' } },
    }), service, 1_000)).resolves.toEqual({ ok: true, op: 'create', approvalId: 'ap-1', expiresAt: 1_000 });
    expect(log.created).toEqual([expect.objectContaining({ workspaceId: 'ws-1', goalId: 'goal-1' })]);
  });

  it('resamples the clock after the dialog so an approval that expires while the dialog is open refuses', async () => {
    let clock = 1_000;
    const { service, log } = stubService({
      recordDecision: async (input) => {
        log.recorded.push(input);
        return input.now >= 1_900
          ? { ok: false, reason: 'expired' }
          : { ok: true, approvalId: input.approvalId, state: input.decision === 'approve' ? 'approved' : 'denied' };
      },
    });
    const decided = await answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
    }), service, () => clock, async (input) => {
      clock = 2_000;
      return { requestId: input.request.requestId, intent: 'approve' };
    }, async () => OPERATOR_SECRET);
    expect(decided).toEqual({ ok: false, reason: 'expired' });
    expect(log.recorded).toEqual([{
      approvalId: 'ap-1',
      actionFingerprint: FINGERPRINT,
      decision: 'approve',
      now: 2_000,
    }]);
  });
});

describe('startApprovalBrokerServer', () => {
  it('serves create and the read side over the socket, and refuses a decision without a broker dialog', async () => {
    const { directory, socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      now: () => 1_000,
      operatorSecretPrompt: async () => OPERATOR_SECRET,
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      // The socket is the caller's only handle on the broker: owner-only, in an
      // owner-only directory.
      expect((await stat(socketPath)).mode & 0o777).toBe(APPROVAL_BROKER_SOCKET_MODE);
      expect((await stat(directory)).mode & 0o777).toBe(APPROVAL_BROKER_DIRECTORY_MODE);

      const created = await callApprovalBroker(socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        targetStateRequired: false,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete' },
        scope: { action: 'delete', context: { workspaceId: 'ws-1' } },
        ttlMs: 900_000,
      });
      expect(created.ok && created.value).toEqual({ ok: true, op: 'create', approvalId: 'ap-1', expiresAt: 1_000 });
      expect(log.created).toHaveLength(1);

      const listed = await callApprovalBroker(socketPath, {
        op: 'listPending',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
      });
      expect(listed.ok && listed.value).toEqual({
        ok: true,
        op: 'listPending',
        pending: [{ requestId: 'ap-1', expiresAt: 1_000, summary: 'Deletes dist/a.js.' }],
      });

      // Credential verified but no dialog port on this server: a caller cannot
      // self-approve; the decision refuses and nothing is recorded.
      const decided = await callApprovalBroker(socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({ ok: false, reason: 'dialog-unavailable' });
      expect(log.recorded).toEqual([]);

      // A caller-supplied display/session field is refused before the dialog.
      const smuggled = await callApprovalBroker(socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
        DISPLAY: ':99',
      } as unknown as Parameters<typeof callApprovalBroker>[1]);
      expect(smuggled.ok && smuggled.value).toEqual({ ok: false, reason: 'malformed-request' });
      expect(log.recorded).toEqual([]);

      const history = await callApprovalBroker(socketPath, {
        op: 'history',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
        limit: 5,
      });
      expect(history.ok && history.value.ok && history.value.op).toBe('history');
    } finally {
      await started.value.close();
    }
    // A closed broker leaves no socket behind for the next start to trip over.
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('serves a decision over the socket only after the broker-owned secret prompt and dialog confirm', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const shown: unknown[] = [];
    const prompted: unknown[] = [];
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      now: () => 1_000,
      operatorSecretPrompt: async (input) => {
        prompted.push(input);
        return OPERATOR_SECRET;
      },
      decisionDialog: async (input) => {
        shown.push(input);
        return { requestId: input.request.requestId, intent: 'approve' };
      },
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const decided = await callApprovalBroker(socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({
        ok: true,
        op: 'decide',
        approvalId: 'ap-1',
        state: 'approved',
      });
      expect(prompted).toEqual([{
        workspaceId: 'ws-1',
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      }]);
      expect(shown).toEqual([{
        request: presentationRequestFor('ap-1'),
        choices: ['approve'],
      }]);
      expect(log.recorded).toEqual([{
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
        now: 1_000,
      }]);
    } finally {
      await started.value.close();
    }
  });

  it('answers pipelined lines in arrival order', async () => {
    const { socketPath } = await socketDirectory();
    let calls = 0;
    const { service } = stubService({
      create: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, calls === 1 ? 30 : 0));
        return { approvalId: `ap-${calls}`, expiresAt: 1_000 };
      },
    });
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const line = JSON.stringify({ op: 'listPending', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1' });
      const first = JSON.stringify({
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        targetStateRequired: false,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete', path: 'a.js' },
        scope: { context: { workspaceId: 'ws-1' } },
      });
      const second = first.replace('a.js', 'b.js');
      const answers = await new Promise<string[]>((resolve) => {
        const socket = createConnection(socketPath);
        const lines: string[] = [];
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(`${first}\n${second}\n${line}\n`));
        socket.on('data', (chunk: string) => {
          data += chunk;
          let newline = data.indexOf('\n');
          while (newline !== -1) {
            lines.push(data.slice(0, newline));
            data = data.slice(newline + 1);
            newline = data.indexOf('\n');
          }
          if (lines.length === 3) {
            socket.destroy();
            resolve(lines);
          }
        });
      });
      const ids = answers.slice(0, 2).map((answer) => (JSON.parse(answer) as { approvalId: string }).approvalId);
      expect(ids).toEqual(['ap-1', 'ap-2']);
    } finally {
      await started.value.close();
    }
  });

  it('closes while a peer is still connected', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    const idle = createConnection(socketPath);
    await new Promise<void>((resolve) => idle.on('connect', () => resolve()));
    await expect(started.value.close()).resolves.toBeUndefined();
    idle.destroy();
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('refuses a relative socket path', async () => {
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath: 'broker.sock', service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('is not absolute');
    const called = await callApprovalBroker('broker.sock', {
      op: 'listPending',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
    });
    expect(called.ok).toBe(false);
  });

  it('refuses to start in a directory other users can reach', async () => {
    const { directory, socketPath } = await socketDirectory();
    await chmod(directory, 0o777);
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('accessible to other users');
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('shares the socket with the broker effective group when caller group access is allowed', async () => {
    const { directory, socketPath } = await socketDirectory();
    await chmod(directory, APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
    const { service } = stubService();
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      callerGroupAccess: true,
      now: () => 1_000,
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const directoryStat = await stat(directory);
      const socketStat = await stat(socketPath);
      expect(directoryStat.mode & 0o7777).toBe(APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
      expect(socketStat.mode & 0o7777).toBe(APPROVAL_BROKER_GROUP_SOCKET_MODE);
      expect(directoryStat.gid).toBe(process.getegid?.());
      expect(socketStat.gid).toBe(process.getegid?.());

      const listed = await callApprovalBroker(socketPath, {
        op: 'listPending',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
      });
      expect(listed.ok && listed.value).toMatchObject({ ok: true, op: 'listPending' });
    } finally {
      await started.value.close();
    }
  });

  it('creates the grouped directory with the exact mode despite the process umask', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-approval-broker-parent-'));
    directories.push(base);
    const directory = path.join(base, 'run');
    const socketPath = path.join(directory, 'broker.sock');
    const priorUmask = process.umask(0o077);
    try {
      const started = await startApprovalBrokerServer({
        socketPath,
        service: stubService().service,
        callerGroupAccess: true,
      });
      if (!started.ok) throw new Error(started.error.message);
      try {
        expect((await stat(directory)).mode & 0o7777).toBe(APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
        expect((await stat(socketPath)).mode & 0o7777).toBe(APPROVAL_BROKER_GROUP_SOCKET_MODE);
      } finally {
        await started.value.close();
      }
    } finally {
      process.umask(priorUmask);
    }
  });

  it('refuses a group-accessible directory unless caller group access was explicitly allowed', async () => {
    const { directory, socketPath } = await socketDirectory();
    await chmod(directory, APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
    const started = await startApprovalBrokerServer({ socketPath, service: stubService().service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('accessible to other users');
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('refuses a grouped start unless the directory is exactly 0750 and owned by the effective group', async () => {
    const { directory, socketPath } = await socketDirectory();
    const { service } = stubService();
    for (const mode of [0o700, 0o770]) {
      await chmod(directory, mode);
      const started = await startApprovalBrokerServer({ socketPath, service, callerGroupAccess: true });
      expect(started.ok).toBe(false);
      if (!started.ok) expect(started.error.message).toContain('must be mode 750');
    }
    await chmod(directory, 0o755);
    const worldReadable = await startApprovalBrokerServer({ socketPath, service, callerGroupAccess: true });
    expect(worldReadable.ok).toBe(false);
    if (!worldReadable.ok) expect(worldReadable.error.message).toContain('accessible to other users');

    await chmod(directory, APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
    const realEgid = process.getegid?.();
    if (realEgid === undefined) return;
    const egidSpy = vi.spyOn(process, 'getegid').mockReturnValue(realEgid + 1);
    try {
      const wrongGroup = await startApprovalBrokerServer({ socketPath, service, callerGroupAccess: true });
      expect(wrongGroup.ok).toBe(false);
      if (!wrongGroup.ok) expect(wrongGroup.error.message).toContain('effective group');
    } finally {
      egidSpy.mockRestore();
    }
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('refuses a symlink as the socket directory instead of following it', async () => {
    const { directory } = await socketDirectory();
    const base = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-approval-broker-link-'));
    directories.push(base);
    const link = path.join(base, 'run');
    await symlink(directory, link);
    const socketPath = path.join(link, 'broker.sock');
    const started = await startApprovalBrokerServer({ socketPath, service: stubService().service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('is not a directory');
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('refuses caller group access on a platform without POSIX uid/gid', async () => {
    const { socketPath } = await socketDirectory();
    const uidSpy = vi.spyOn(process, 'getuid').mockImplementation(() => undefined as unknown as number);
    const egidSpy = vi.spyOn(process, 'getegid').mockImplementation(() => undefined as unknown as number);
    try {
      const started = await startApprovalBrokerServer({
        socketPath,
        service: stubService().service,
        callerGroupAccess: true,
      });
      expect(started.ok).toBe(false);
      if (!started.ok) expect(started.error.message).toContain('unavailable on this platform');
      await expect(stat(socketPath)).rejects.toThrow();
    } finally {
      uidSpy.mockRestore();
      egidSpy.mockRestore();
    }
  });

  it('refuses to overwrite a path that is not a socket', async () => {
    const { socketPath } = await socketDirectory();
    await writeFile(socketPath, 'not a socket', { mode: 0o600 });
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('is not a socket');
  });

  it('refuses an oversized line instead of buffering it', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const response = await new Promise<string>((resolve) => {
        const socket = createConnection(socketPath);
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write('x'.repeat(APPROVAL_BROKER_MAX_REQUEST_BYTES + 1)));
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.on('close', () => resolve(data));
      });
      expect(response.trim()).toBe(JSON.stringify({ ok: false, reason: 'malformed-request' }));
    } finally {
      await started.value.close();
    }
  });

  it('refuses a newline-terminated oversized line and closes the socket', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    try {
      // Without the drain's `break` this complete line would be subtracted from
      // the buffer and answered like any other request, leaving the peer open.
      const response = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket stayed open after an oversized line')), 2_000);
        const socket = createConnection(socketPath);
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(`${'x'.repeat(APPROVAL_BROKER_MAX_REQUEST_BYTES + 1)}\n`));
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.on('close', () => { clearTimeout(timer); resolve(data); });
      });
      expect(response.trim()).toBe(JSON.stringify({ ok: false, reason: 'malformed-request' }));
    } finally {
      await started.value.close();
    }
  });

  it('caps the line in bytes, so multi-byte text cannot triple the bound', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    try {
      // 22 000 CJK characters: 22 000 UTF-16 code units but 66 000 UTF-8 bytes,
      // so a code-unit cap would accept this and wait for a newline that never
      // comes. The byte cap refuses it now.
      const oversized = '漢'.repeat(22_000);
      expect(oversized.length < APPROVAL_BROKER_MAX_REQUEST_BYTES).toBe(true);
      expect(Buffer.byteLength(oversized, 'utf8') > APPROVAL_BROKER_MAX_REQUEST_BYTES).toBe(true);
      const response = await new Promise<string>((resolve) => {
        const socket = createConnection(socketPath);
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(oversized));
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.on('close', () => resolve(data));
      });
      expect(response.trim()).toBe(JSON.stringify({ ok: false, reason: 'malformed-request' }));
    } finally {
      await started.value.close();
    }
  });

  it('forgets the bytes of lines it already consumed, so a long conversation is not refused', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const line = JSON.stringify({ op: 'listPending', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId: 'ws-1' });
      // Each line is far below the cap; together they are well past it. 3 000
      // lines is more than two 64 KiB reads, so the third read arrives with a
      // partial line already buffered: checking the cap before draining the new
      // complete lines refuses this healthy caller mid-stream.
      const lines = 3_000;
      expect(Buffer.byteLength(line, 'utf8') * lines > APPROVAL_BROKER_MAX_REQUEST_BYTES).toBe(true);
      const answers = await new Promise<string[]>((resolve) => {
        const socket = createConnection(socketPath);
        const received: string[] = [];
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(`${line}\n`.repeat(lines)));
        socket.on('data', (chunk: string) => {
          data += chunk;
          let newline = data.indexOf('\n');
          while (newline !== -1) {
            received.push(data.slice(0, newline));
            data = data.slice(newline + 1);
            newline = data.indexOf('\n');
          }
          if (received.length === lines) {
            socket.destroy();
            resolve(received);
          }
        });
        // A refusal ends the socket early; resolve with what arrived so the
        // assertion reports the short count instead of hanging.
        socket.on('close', () => resolve(received));
      });
      expect(answers).toHaveLength(lines);
      for (const answer of answers) {
        expect(JSON.parse(answer)).toMatchObject({ ok: true, op: 'listPending' });
      }
    } finally {
      await started.value.close();
    }
  });

  it('serves a multi-byte line that fits inside the byte cap', async () => {
    const { socketPath } = await socketDirectory();
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const created = await callApprovalBroker(socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        targetStateRequired: false,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete', path: 'ลบไฟล์ dist/a.js' },
        scope: { annotation: 'ไฟล์หายไป', context: { workspaceId: 'ws-1' } },
      });
      expect(created.ok && created.value.ok).toBe(true);
    } finally {
      await started.value.close();
    }
  });
});

describe('parseApprovalBrokerResponse', () => {
  it('accepts the responses each operation can return', () => {
    expect(parseApprovalBrokerResponse({ ok: true, op: 'create', approvalId: 'ap-1', expiresAt: 1_000 }, 'create'))
      .toEqual({ ok: true, value: { ok: true, op: 'create', approvalId: 'ap-1', expiresAt: 1_000 } });
    expect(parseApprovalBrokerResponse({
      ok: true,
      op: 'listPending',
      pending: [{ requestId: 'ap-1', expiresAt: 1_000, summary: 'Deletes dist/a.js.' }],
    }, 'listPending')).toEqual({
      ok: true,
      value: { ok: true, op: 'listPending', pending: [{ requestId: 'ap-1', expiresAt: 1_000, summary: 'Deletes dist/a.js.' }] },
    });
    expect(parseApprovalBrokerResponse({
      ok: true,
      op: 'history',
      history: [{
        requestId: 'ap-0',
        state: 'denied',
        category: 'DESTRUCTIVE_FILE',
        effectSummary: 'Deletes dist/a.js.',
        createdAt: 900,
        decidedAt: 950,
        consumedAt: null,
      }],
    }, 'history')).toEqual({
      ok: true,
      value: {
        ok: true,
        op: 'history',
        history: [{
          requestId: 'ap-0',
          state: 'denied',
          category: 'DESTRUCTIVE_FILE',
          effectSummary: 'Deletes dist/a.js.',
          createdAt: 900,
          decidedAt: 950,
          consumedAt: null,
        }],
      },
    });
    expect(parseApprovalBrokerResponse({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'approved' }, 'decide'))
      .toEqual({ ok: true, value: { ok: true, op: 'decide', approvalId: 'ap-1', state: 'approved' } });
    expect(parseApprovalBrokerResponse(
      { ok: true, op: 'decide', approvalId: 'ap-1', state: 'denied' },
      'decide',
      { approvalId: 'ap-1', state: 'denied' },
    )).toEqual({ ok: true, value: { ok: true, op: 'decide', approvalId: 'ap-1', state: 'denied' } });
    expect(parseApprovalBrokerResponse({ ok: false, reason: 'dialog-declined' }, 'decide'))
      .toEqual({ ok: true, value: { ok: false, reason: 'dialog-declined' } });
    expect(parseApprovalBrokerResponse({ ok: false, reason: 'unsupported-version' }, 'create'))
      .toEqual({ ok: true, value: { ok: false, reason: 'unsupported-version' } });
    expect(parseApprovalBrokerResponse({ ok: false, reason: 'peer-refused' }, 'listPending'))
      .toEqual({ ok: true, value: { ok: false, reason: 'peer-refused' } });
  });

  it('accepts consume success and the gate refusal reasons', () => {
    expect(parseApprovalBrokerResponse({ ok: true, op: 'consume' }, 'consume'))
      .toEqual({ ok: true, value: { ok: true, op: 'consume' } });
    for (const reason of [
      'not-approved', 'principal-mismatch', 'action-mismatch', 'resource-mismatch',
      'workspace-mismatch', 'goal-mismatch', 'generation-mismatch',
    ] as const) {
      expect(parseApprovalBrokerResponse({ ok: false, reason }, 'consume'))
        .toEqual({ ok: true, value: { ok: false, reason } });
    }
    const wrongOp = parseApprovalBrokerResponse({ ok: true, op: 'consume' }, 'create');
    expect(!wrongOp.ok && wrongOp.error.code).toBe('INTERNAL_ERROR');
    const unknown = parseApprovalBrokerResponse({ ok: false, reason: 'made-up' }, 'consume');
    expect(!unknown.ok && unknown.error.code).toBe('INTERNAL_ERROR');
  });

  it('refuses replies whose shape or operation does not match the request', () => {
    const invalid = (value: unknown, op: 'create' | 'listPending' | 'history' | 'decide'): boolean => {
      const parsed = parseApprovalBrokerResponse(value, op);
      return !parsed.ok && parsed.error.code === 'INTERNAL_ERROR';
    };
    expect(invalid(null, 'create')).toBe(true);
    expect(invalid([], 'create')).toBe(true);
    expect(invalid({ ok: 'yes', op: 'create' }, 'create')).toBe(true);
    expect(invalid({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'approved' }, 'create')).toBe(true);
    expect(invalid({ ok: true, op: 'create', approvalId: 'ap-1' }, 'create')).toBe(true);
    expect(invalid({ ok: true, op: 'create', expiresAt: 1_000 }, 'create')).toBe(true);
    expect(invalid({ ok: true, op: 'create', approvalId: 'ap-1', expiresAt: Number.NaN }, 'create')).toBe(true);
    expect(invalid({ ok: true, op: 'listPending' }, 'listPending')).toBe(true);
    expect(invalid({ ok: true, op: 'listPending', pending: [{ requestId: 'ap-1', expiresAt: 1_000 }] }, 'listPending')).toBe(true);
    expect(invalid({ ok: true, op: 'history', history: [{ requestId: 'ap-0' }] }, 'history')).toBe(true);
    expect(invalid({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'maybe' }, 'decide')).toBe(true);
    expect(invalid({ ok: false, reason: 'made-up' }, 'decide')).toBe(true);
    expect(invalid({ ok: false }, 'decide')).toBe(true);
    const mismatched = (value: unknown): boolean => {
      const parsed = parseApprovalBrokerResponse(value, 'decide', { approvalId: 'ap-1', state: 'approved' });
      return !parsed.ok && parsed.error.code === 'INTERNAL_ERROR';
    };
    expect(mismatched({ ok: true, op: 'decide', approvalId: 'ap-2', state: 'approved' })).toBe(true);
    expect(mismatched({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'denied' })).toBe(true);
  });
});

describe('callApprovalBroker response validation', () => {
  async function rawBroker(answer: string): Promise<{ socketPath: string; close: () => Promise<void> }> {
    const { socketPath } = await socketDirectory();
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', () => socket.end(answer));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return {
      socketPath,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('refuses a reply for another operation instead of returning it', async () => {
    const broker = await rawBroker(`${JSON.stringify({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'approved' })}\n`);
    try {
      const result = await callApprovalBroker(broker.socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        targetStateRequired: false,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete' },
        scope: { action: 'delete' },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INTERNAL_ERROR');
        expect(result.error.message).toContain('does not understand');
      }
    } finally {
      await broker.close();
    }
  });

  it('refuses a decide reply for another approval id or decision than requested', async () => {
    for (const answer of [
      { ok: true, op: 'decide', approvalId: 'ap-2', state: 'approved' },
      { ok: true, op: 'decide', approvalId: 'ap-1', state: 'denied' },
    ]) {
      const broker = await rawBroker(`${JSON.stringify(answer)}\n`);
      try {
        const result = await callApprovalBroker(broker.socketPath, {
          op: 'decide',
          version: APPROVAL_BROKER_PROTOCOL_VERSION,
          approvalId: 'ap-1',
          actionFingerprint: FINGERPRINT,
          decision: 'approve',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('INTERNAL_ERROR');
      } finally {
        await broker.close();
      }
    }
  });

  it('refuses an unreadable or malformed reply', async () => {
    for (const answer of ['not-json\n', `${JSON.stringify({ ok: true, op: 'history' })}\n`]) {
      const broker = await rawBroker(answer);
      try {
        const result = await callApprovalBroker(broker.socketPath, {
          op: 'history',
          version: APPROVAL_BROKER_PROTOCOL_VERSION,
          workspaceId: 'ws-1',
        });
        expect(result.ok).toBe(false);
      } finally {
        await broker.close();
      }
    }
  });
});

describe('createApprovalBrokerCreationPort', () => {
  const frozenAction = { tool: 'file_delete', input: { path: 'dist/a.js' } };
  const input = {
    id: 'ap-caller-local',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE' as const,
    frozenAction,
    scope: {
      principal: { kind: 'client' as const, id: 'client-1' },
      action: 'delete' as const,
      resource: { kind: 'file' as const, id: 'dist/a.js' },
      context: { workspaceId: 'ws-1', goalId: 'goal-1' },
    },
    effectSummary: 'Caller-written summary the broker must not receive.',
    consequenceSummary: 'Caller-written consequence.',
    declineEffect: 'Caller-written decline.',
    agentRationale: 'Remove stale build output before rerunning tests.',
    blastRadius: ['Git operation: `clean`; uncommitted changes can be lost.'],
    reversibility: { canUndo: false, summary: 'Irreversible: git clean removes untracked files.' },
    safeguards: ['Target manifest: the frozen action names the clean operation.'],
    uncertainty: ['Unified cannot bound every effect before execution.'],
    now: 1_000,
    ttlMs: 900_000,
  };

  it('creates through the broker with only protocol fields and returns the frozen fingerprint', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const port = createApprovalBrokerCreationPort(socketPath);
      const created = await port.requestApproval(input);
      expect(created).toEqual({
        approvalId: 'ap-1',
        actionFingerprint: computeApprovalActionFingerprint(frozenAction),
      });
      expect(log.created).toHaveLength(1);
      const sent = log.created[0] as Record<string, unknown>;
      expect(sent.workspaceId).toBe('ws-1');
      expect(sent.goalId).toBe('goal-1');
      expect(sent.category).toBe('DESTRUCTIVE_FILE');
      expect(sent.frozenAction).toEqual(frozenAction);
      expect(sent.scope).toEqual(input.scope);
      expect(sent.ttlMs).toBe(900_000);
      expect(sent).not.toHaveProperty('agentRationale');
      expect(sent).not.toHaveProperty('blastRadius');
      expect(sent).not.toHaveProperty('reversibility');
      expect(sent).not.toHaveProperty('safeguards');
      expect(sent).not.toHaveProperty('uncertainty');
      expect(sent).not.toHaveProperty('effectSummary');
      expect(sent).not.toHaveProperty('consequenceSummary');
      expect(sent).not.toHaveProperty('declineEffect');
      expect(sent).not.toHaveProperty('id');
      expect(sent.targetStateRequired).toBe(false);
      expect(sent).not.toHaveProperty('targetState');
    } finally {
      await started.value.close();
    }
  });

  it('forwards a bounded trace id on create and refuses a malformed one (#136)', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    try {
      const port = createApprovalBrokerCreationPort(socketPath);
      await expect(port.requestApproval({ ...input, traceId })).resolves.toMatchObject({ approvalId: 'ap-1' });
      expect(log.created[0]).toMatchObject({ traceId });
      await expect(port.requestApproval({ ...input, id: 'ap-invalid-trace', traceId: 'not-a-trace-id' })).resolves.toBeNull();
      expect(log.created).toHaveLength(1);
    } finally {
      await started.value.close();
    }
  });

  it('forwards a required target-state binding on create', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    const targetState = {
      version: 1 as const,
      algorithm: 'unified-approval-target-state/v1' as const,
      digest: `sha256:${'c'.repeat(64)}`,
      kind: 'composite' as const,
    };
    try {
      const port = createApprovalBrokerCreationPort(socketPath);
      await port.requestApproval({ ...input, targetStateRequired: true, targetState });
      expect(log.created).toHaveLength(1);
      expect(log.created[0]).toMatchObject({ targetStateRequired: true, targetState });
    } finally {
      await started.value.close();
    }
  });

  it('returns null on broker refusal, an unreachable socket, or a non-JSON frozen action', async () => {
    const { socketPath } = await socketDirectory();
    const refusing = stubService({ create: async () => null });
    const started = await startApprovalBrokerServer({ socketPath, service: refusing.service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    try {
      expect(await createApprovalBrokerCreationPort(socketPath).requestApproval(input)).toBeNull();
    } finally {
      await started.value.close();
    }
    expect(await createApprovalBrokerCreationPort(socketPath).requestApproval(input)).toBeNull();

    const circular: Record<string, unknown> = { tool: 'file_delete' };
    circular.self = circular;
    expect(await createApprovalBrokerCreationPort(socketPath).requestApproval({
      ...input,
      frozenAction: circular,
    })).toBeNull();
  });
});

describe('createApprovalBrokerExecutionPort', () => {
  const frozenAction = { tool: 'file_delete', input: { path: 'dist/a.js' } };
  const attempt = {
    principal: { kind: 'client' as const, id: 'client-1' },
    action: 'delete' as const,
    resource: { kind: 'file' as const, id: 'dist/a.js' },
    context: { workspaceId: 'ws-1', goalId: 'goal-1' },
  };

  async function rawBroker(answer: string): Promise<{ socketPath: string; close: () => Promise<void> }> {
    const { socketPath } = await socketDirectory();
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', () => socket.end(answer));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return {
      socketPath,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('sends consume without the frozen action after a live goal check', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    const goalReads: Array<[string, string]> = [];
    try {
      const port = createApprovalBrokerExecutionPort({
        socketPath,
        goalLiveness: {
          isGoalLive: async (workspaceId, goalId) => {
            goalReads.push([workspaceId, goalId]);
            return true;
          },
        },
      });
      await expect(port.executeApproved('ap-1', frozenAction, attempt, 1_000)).resolves.toEqual({ ok: true });
      expect(goalReads).toEqual([['ws-1', 'goal-1']]);
      expect(log.consumed).toEqual([{
        approvalId: 'ap-1',
        actionFingerprint: computeApprovalActionFingerprint(frozenAction),
        attempt,
        now: 1_000,
      }]);
      expect(log.consumed[0]).not.toHaveProperty('frozenAction');
    } finally {
      await started.value.close();
    }
  });

  it('forwards target state on consume and reports target-drift as invalidated', async () => {
    const { socketPath } = await socketDirectory();
    const targetState = {
      version: 1 as const,
      algorithm: 'unified-approval-target-state/v1' as const,
      digest: `sha256:${'c'.repeat(64)}`,
      kind: 'filesystem' as const,
    };
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const port = createApprovalBrokerExecutionPort({ socketPath });
      await expect(port.executeApproved('ap-1', frozenAction, attempt, 1_000, targetState))
        .resolves.toEqual({ ok: true });
      expect(log.consumed).toEqual([{
        approvalId: 'ap-1',
        actionFingerprint: computeApprovalActionFingerprint(frozenAction),
        attempt,
        targetState,
        now: 1_000,
      }]);
    } finally {
      await started.value.close();
    }

    const drifted = stubService({ consume: async () => ({ ok: false, reason: 'target-drift' }) });
    const second = await startApprovalBrokerServer({ socketPath, service: drifted.service, now: () => 1_000 });
    if (!second.ok) throw new Error(second.error.message);
    try {
      await expect(createApprovalBrokerExecutionPort({ socketPath })
        .executeApproved('ap-1', frozenAction, attempt, 1_000, targetState))
        .resolves.toEqual({ ok: false, reason: 'target-drift', invalidated: true });
    } finally {
      await second.value.close();
    }
  });

  it('refuses a dead or unreadable goal before any socket write', async () => {
    // The socket is unreachable, so a write would have mapped to store-failed.
    const { socketPath } = await socketDirectory();
    const cases = [
      [{ isGoalLive: async (): Promise<boolean> => false }, 'not-approved'],
      [{ isGoalLive: async (): Promise<boolean> => { throw new Error('goal db down'); } }, 'store-failed'],
    ] as const;
    for (const [goalLiveness, expected] of cases) {
      const port = createApprovalBrokerExecutionPort({ socketPath, goalLiveness });
      await expect(port.executeApproved('ap-1', frozenAction, attempt, 1_000))
        .resolves.toEqual({ ok: false, reason: expected });
    }
  });

  it('skips the goal read when the attempt has no goal id and still consumes', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 2_000 });
    if (!started.ok) throw new Error(started.error.message);
    let goalReads = 0;
    try {
      const port = createApprovalBrokerExecutionPort({
        socketPath,
        goalLiveness: { isGoalLive: async () => { goalReads += 1; return true; } },
      });
      const noGoalAttempt = { ...attempt, context: { workspaceId: 'ws-1' } };
      await expect(port.executeApproved('ap-1', frozenAction, noGoalAttempt, 2_000)).resolves.toEqual({ ok: true });
      expect(goalReads).toBe(0);
      expect(log.consumed).toHaveLength(1);
    } finally {
      await started.value.close();
    }
  });

  it('maps broker refusals and turns broker-only reasons into store-failed', async () => {
    const cases: Array<[string, string]> = [
      ['malformed-request', 'malformed-request'],
      ['not-found', 'not-found'],
      ['fingerprint-mismatch', 'fingerprint-mismatch'],
      ['not-approved', 'not-approved'],
      ['store-failed', 'store-failed'],
      ['principal-mismatch', 'principal-mismatch'],
      ['action-mismatch', 'action-mismatch'],
      ['resource-mismatch', 'resource-mismatch'],
      ['workspace-mismatch', 'workspace-mismatch'],
      ['goal-mismatch', 'goal-mismatch'],
      ['generation-mismatch', 'generation-mismatch'],
      ['expired', 'store-failed'],
      ['peer-refused', 'store-failed'],
      ['unsupported-version', 'store-failed'],
      ['dialog-declined', 'store-failed'],
    ];
    for (const [brokerReason, portReason] of cases) {
      const broker = await rawBroker(`${JSON.stringify({ ok: false, reason: brokerReason })}\n`);
      try {
        const port = createApprovalBrokerExecutionPort({ socketPath: broker.socketPath });
        await expect(port.executeApproved('ap-1', frozenAction, attempt, 1_000))
          .resolves.toEqual({ ok: false, reason: portReason });
      } finally {
        await broker.close();
      }
    }
  });

  it('fails closed on an unreachable socket and unreadable or wrong-operation replies', async () => {
    const { socketPath } = await socketDirectory();
    await expect(createApprovalBrokerExecutionPort({ socketPath }).executeApproved('ap-1', frozenAction, attempt, 1_000))
      .resolves.toEqual({ ok: false, reason: 'store-failed' });
    for (const answer of [
      'not-json\n',
      `${JSON.stringify({ ok: true, op: 'decide', approvalId: 'ap-1', state: 'approved' })}\n`,
    ]) {
      const broker = await rawBroker(answer);
      try {
        await expect(createApprovalBrokerExecutionPort({ socketPath: broker.socketPath })
          .executeApproved('ap-1', frozenAction, attempt, 1_000))
          .resolves.toEqual({ ok: false, reason: 'store-failed' });
      } finally {
        await broker.close();
      }
    }
  });

  it('refuses a non-canonical frozen action before the goal read or any socket write', async () => {
    const { socketPath } = await socketDirectory();
    let goalReads = 0;
    const port = createApprovalBrokerExecutionPort({
      socketPath,
      goalLiveness: { isGoalLive: async () => { goalReads += 1; return true; } },
    });
    const circular: Record<string, unknown> = { tool: 'file_delete' };
    circular.self = circular;
    await expect(port.executeApproved('ap-1', circular, attempt, 1_000))
      .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    expect(goalReads).toBe(0);
  });
});

describe('startApprovalBrokerServer peer authentication', () => {
  it('refuses a peer whose kernel uid is not the broker uid before parsing any request', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const brokerUid = process.getuid?.() ?? 0;
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      peerCredentialReader: () => ({ uid: brokerUid + 1, gid: process.getegid?.() ?? 0, pid: 12345 }),
      // Even a uid the group check would admit is refused in owner-only mode.
      peerUidInGroup: async () => true,
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const created = await callApprovalBroker(socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        targetStateRequired: false,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete' },
        scope: {},
      });
      expect(created.ok && created.value).toEqual({ ok: false, reason: 'peer-refused' });
      expect(log.created).toEqual([]);

      // Refused before parsing: malformed input still gets peer-refused.
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = createConnection(socketPath);
        let data = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write('not json at all\n'));
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.on('end', () => resolve(data.trim()));
        socket.on('error', reject);
      });
      expect(JSON.parse(raw)).toEqual({ ok: false, reason: 'peer-refused' });
    } finally {
      await started.value.close();
    }
  });

  it('refuses a connection when the kernel peer identity cannot be read', async () => {
    const { socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      peerCredentialReader: () => null,
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const listed = await callApprovalBroker(socketPath, {
        op: 'listPending',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
      });
      expect(listed.ok && listed.value).toEqual({ ok: false, reason: 'peer-refused' });
      expect(log.created).toEqual([]);
    } finally {
      await started.value.close();
    }
  });

  it('refuses to start when no peer credential reader is available', async () => {
    const { socketPath } = await socketDirectory();
    const started = await startApprovalBrokerServer({
      socketPath,
      service: stubService().service,
      peerCredentialReader: null,
    });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('peer credentials');
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('in group mode admits the broker uid and listed group members and refuses every other uid', async () => {
    const { directory, socketPath } = await socketDirectory();
    await chmod(directory, APPROVAL_BROKER_GROUP_DIRECTORY_MODE);
    const { service } = stubService();
    const brokerUid = process.getuid?.() ?? 0;
    const egid = process.getegid?.() ?? 0;
    const memberUid = brokerUid + 6000;
    let peerUid = brokerUid + 5000;
    const started = await startApprovalBrokerServer({
      socketPath,
      service,
      callerGroupAccess: true,
      peerCredentialReader: () => ({ uid: peerUid, gid: egid, pid: 4321 }),
      peerUidInGroup: async (uid, gid) => uid === memberUid && gid === egid,
    });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const listed = (): ReturnType<typeof callApprovalBroker> => callApprovalBroker(socketPath, {
        op: 'listPending',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
      });
      const foreign = await listed();
      expect(foreign.ok && foreign.value).toEqual({ ok: false, reason: 'peer-refused' });

      peerUid = memberUid;
      const member = await listed();
      expect(member.ok && member.value).toMatchObject({ ok: true, op: 'listPending' });

      peerUid = brokerUid;
      const broker = await listed();
      expect(broker.ok && broker.value).toMatchObject({ ok: true, op: 'listPending' });
    } finally {
      await started.value.close();
    }
  });

  it('checks group membership through the account database by default', async () => {
    const brokerUid = process.getuid?.() ?? 0;
    const egid = process.getegid?.() ?? 0;
    expect(await isUidInGroup(brokerUid, egid)).toBe(true);
    expect(await isUidInGroup(65534, egid)).toBe(false);
  });

  it('strips ambient traceparent variants from the id child environment (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'peercred-traceparent-'));
    const capture = path.join(root, 'capture');
    const wrapper = path.join(root, 'id');
    const previousPath = process.env.PATH;
    const saved = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'TRACEPARENT');
    try {
      await writeFile(
        wrapper,
        `#!/bin/sh\nenv | grep -i '^traceparent=' > '${capture}' || true\nprintf 'ran\\n' >> '${capture}'\nprintf '1000 2000\\n'\n`,
      );
      await chmod(wrapper, 0o755);
      process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      process.env.TRACEPARENT = 'ambient-upper';
      process.env.traceparent = 'ambient-lower';
      process.env.TraceParent = 'ambient-mixed';

      await expect(isUidInGroup(1000, 2000)).resolves.toBe(true);
      const captured = await readFile(capture, 'utf8');
      expect(captured).toContain('ran');
      expect(captured).not.toMatch(/traceparent=/i);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete process.env[key];
      }
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
