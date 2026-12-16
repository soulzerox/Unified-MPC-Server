import { mkdtemp, chmod, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APPROVAL_BROKER_DIRECTORY_MODE,
  APPROVAL_BROKER_MAX_REQUEST_BYTES,
  APPROVAL_BROKER_PROTOCOL_VERSION,
  APPROVAL_BROKER_SOCKET_MODE,
  answerApprovalBrokerLine,
  callApprovalBroker,
  parseApprovalBrokerRequest,
  startApprovalBrokerServer,
  type ApprovalBrokerService,
} from './approvals-broker.js';

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const OTHER_FINGERPRINT = `sha256:${'b'.repeat(64)}`;

interface StubLog {
  readonly created: unknown[];
  readonly decided: unknown[];
}

function stubService(overrides: Partial<ApprovalBrokerService> = {}): { service: ApprovalBrokerService; log: StubLog } {
  const log: StubLog = { created: [], decided: [] };
  const service: ApprovalBrokerService = {
    create: async (input) => {
      log.created.push(input);
      return { approvalId: 'ap-1', expiresAt: 1_000 };
    },
    fingerprint: async (approvalId) => (approvalId === 'ap-1' ? FINGERPRINT : null),
    decide: async (input) => {
      log.decided.push(input);
      return true;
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
    })).toEqual({ ok: true, value: { op: 'listPending', version: 1, workspaceId: 'ws-1' } });

    expect(parseApprovalBrokerRequest({ op: 'spend', version: APPROVAL_BROKER_PROTOCOL_VERSION }))
      .toEqual({ ok: false, reason: 'unknown-operation' });
    expect(parseApprovalBrokerRequest({ op: 'listPending', version: 2, workspaceId: 'ws-1' }))
      .toEqual({ ok: false, reason: 'malformed-request' });
    // A decide without a well-formed fingerprint is refused before any lookup.
    expect(parseApprovalBrokerRequest({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: 'sha256:short',
      decision: 'approve',
    })).toEqual({ ok: false, reason: 'malformed-request' });
  });
});

describe('answerApprovalBrokerLine', () => {
  it('refuses unreadable JSON and unknown operations without touching the service', async () => {
    const { service, log } = stubService();
    await expect(answerApprovalBrokerLine('{not json', service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'malformed-request' });
    await expect(answerApprovalBrokerLine(JSON.stringify({ op: 'execute', version: 1 }), service, 1_000))
      .resolves.toEqual({ ok: false, reason: 'unknown-operation' });
    expect(log.decided).toEqual([]);
    expect(log.created).toEqual([]);
  });

  it('refuses a decision whose fingerprint is not the stored one, before deciding', async () => {
    const { service, log } = stubService();
    const response = await answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-1',
      actionFingerprint: OTHER_FINGERPRINT,
      decision: 'approve',
    }), service, 1_000);
    expect(response).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(log.decided).toEqual([]);
  });

  it('refuses an unknown request instead of deciding it', async () => {
    const { service, log } = stubService();
    await expect(answerApprovalBrokerLine(JSON.stringify({
      op: 'decide',
      version: APPROVAL_BROKER_PROTOCOL_VERSION,
      approvalId: 'ap-missing',
      actionFingerprint: FINGERPRINT,
      decision: 'deny',
    }), service, 1_000)).resolves.toEqual({ ok: false, reason: 'not-found' });
    expect(log.decided).toEqual([]);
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
});

describe('startApprovalBrokerServer', () => {
  it('serves the closed operation set over the socket and binds a decision to its fingerprint', async () => {
    const { directory, socketPath } = await socketDirectory();
    const { service, log } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service, now: () => 1_000 });
    if (!started.ok) throw new Error(started.error.message);
    try {
      // The socket is the caller's only handle on the broker: owner-only, in an
      // owner-only directory.
      expect((await stat(socketPath)).mode & 0o777).toBe(APPROVAL_BROKER_SOCKET_MODE);
      expect((await stat(directory)).mode & 0o777).toBe(APPROVAL_BROKER_DIRECTORY_MODE);

      const created = await callApprovalBroker(socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
        category: 'DESTRUCTIVE_FILE',
        frozenAction: { tool: 'delete' },
        scope: { action: 'delete' },
        effectSummary: 'Deletes dist/a.js.',
        consequenceSummary: 'The file is gone.',
        declineEffect: 'Nothing is deleted.',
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

      const decided = await callApprovalBroker(socketPath, {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId: 'ap-1',
        actionFingerprint: FINGERPRINT,
        decision: 'approve',
      });
      expect(decided.ok && decided.value).toEqual({ ok: true, op: 'decide', approvalId: 'ap-1', decision: 'approve' });
      expect(log.decided).toEqual([{ approvalId: 'ap-1', decision: 'approve', now: 1_000 }]);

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

  it('refuses to start in a directory other users can reach', async () => {
    const { directory, socketPath } = await socketDirectory();
    await chmod(directory, 0o777);
    const { service } = stubService();
    const started = await startApprovalBrokerServer({ socketPath, service });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.message).toContain('accessible to other users');
    await expect(stat(socketPath)).rejects.toThrow();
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
});
