import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appError,
  createApprovalOperatorCredential,
  err,
  ok,
  parseApprovalOperatorCredential,
  serializeApprovalOperatorCredential,
  verifyApprovalOperatorSecret,
  type Result,
} from '@unified-mpc/domain';
import type { PolicyRequest } from '@unified-mpc/permissions';
import {
  SqliteApprovalRequestRepository,
  SqliteDatabase,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import {
  ApprovalRequestService,
  type ApprovalReplyRefusalReason,
  type CreateApprovalRequestInput,
} from '@unified-mpc/application';
import {
  approvalDecisionRefusalMessage,
  approvalDecisionTerminalRefusal,
  confirmApprovalDecisionWithOperatingSystemDialog,
  formatApprovalBrokerDecisionDialogMessage,
  formatApprovalBrokerOperatorSecretPromptMessage,
  formatApprovalDecisionDialogMessage,
  formatApprovalHistory,
  formatPendingApprovals,
  parseApprovalsArgs,
  processHasInteractiveTerminal,
  readOperatorSecretFromTerminal,
  requestBrokerDecisionWithOperatingSystemDialog,
  requestBrokerOperatorSecretWithOperatingSystemDialog,
  type ApprovalBrokerOperatorSecretCommandRequest,
  type ApprovalBrokerOperatorSecretCommandResult,
} from './approvals.js';
import { runCli, type CliDependencies } from '../index.js';

const WORKSPACE = 'ws-approvals-cli';
const OPERATOR_SECRET = 'operator-secret-1234';

/** Scripted answers are consumed in order; running out is a read failure, not an empty secret. */
function nextAnswer(answers: string[]): Result<string> {
  const next = answers.shift();
  return next === undefined ? err(appError('INVALID_INPUT', 'no more scripted answers')) : ok(next);
}

/** A parseable row whose cost scrypt refuses: it can never verify. */
function unusableCredential(): string {
  const credential = createApprovalOperatorCredential(OPERATOR_SECRET);
  if (credential === null) throw new Error('test secret must be long enough');
  return JSON.stringify({ ...credential, cost: { N: 1, r: 8, p: 1 } });
}

/** The enrolled row every default dependency set reports. */
function enrolledCredential(): string {
  const credential = createApprovalOperatorCredential(OPERATOR_SECRET);
  if (credential === null) throw new Error('test secret must be long enough');
  return serializeApprovalOperatorCredential(credential);
}

function scope(): PolicyRequest {
  return {
    principal: { kind: 'agent', id: 'agent-1' },
    action: 'delete',
    resource: { kind: 'file', id: 'dist/a.js' },
    context: { workspaceId: WORKSPACE },
  };
}

function createInput(now: number, overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
  return {
    id: 'ap-cli-1',
    workspaceId: WORKSPACE,
    category: 'DESTRUCTIVE_FILE',
    frozenAction: { tool: 'delete', paths: ['dist/a.js'], cwd: '/srv/ws' },
    scope: scope(),
    effectSummary: 'Deletes dist/a.js inside the workspace.',
    consequenceSummary: 'The generated file no longer exists.',
    declineEffect: 'The cleanup step is skipped.',
    now,
    ttlMs: 900_000,
    ...overrides,
  };
}

describe('approvals command arguments', () => {
  it('parses list with and without --json', () => {
    expect(parseApprovalsArgs(['list', '--workspace', 'ws-1']))
      .toEqual(ok({ kind: 'approvals-list', workspaceId: 'ws-1', json: false }));
    expect(parseApprovalsArgs(['list', '--workspace', 'ws-1', '--json']))
      .toEqual(ok({ kind: 'approvals-list', workspaceId: 'ws-1', json: true }));
  });

  it('parses decide with the reply as one whole argument', () => {
    expect(parseApprovalsArgs(['decide', '--workspace', 'ws-1', '--reply', 'Approve ap-1']))
      .toEqual(ok({ kind: 'approvals-decide', workspaceId: 'ws-1', reply: 'Approve ap-1' }));
  });

  it('refuses a missing workspace, a missing reply, and unknown options', () => {
    for (const args of [
      ['list'],
      ['decide', '--workspace', 'ws-1'],
      ['decide', '--reply', 'Approve ap-1'],
      ['list', '--workspace', 'ws-1', '--reply', 'Deny ap-1'],
      ['decide', '--workspace', 'ws-1', '--json', '--reply', 'Approve ap-1'],
      ['list', '--workspace', 'ws-1', '--unknown'],
      ['show', '--workspace', 'ws-1'],
    ]) {
      const parsed = parseApprovalsArgs(args);
      expect(parsed.ok, args.join(' ')).toBe(false);
    }
  });
});

describe('approvals history arguments', () => {
  it('parses history with an optional --json and --limit', () => {
    expect(parseApprovalsArgs(['history', '--workspace', 'ws-1']))
      .toEqual(ok({ kind: 'approvals-history', workspaceId: 'ws-1', json: false }));
    expect(parseApprovalsArgs(['history', '--workspace', 'ws-1', '--json', '--limit', '5']))
      .toEqual(ok({ kind: 'approvals-history', workspaceId: 'ws-1', json: true, limit: 5 }));
  });

  it('refuses a limit outside the history verb and a limit that is not a positive integer', () => {
    for (const args of [
      ['history', '--workspace', 'ws-1', '--limit', '0'],
      ['history', '--workspace', 'ws-1', '--limit', 'ten'],
      ['history', '--workspace', 'ws-1', '--limit', '-3'],
      ['list', '--workspace', 'ws-1', '--limit', '5'],
      ['decide', '--workspace', 'ws-1', '--reply', 'Approve ap-1', '--limit', '5'],
      ['history', '--workspace', 'ws-1', '--reply', 'Approve ap-1'],
      ['history'],
    ]) {
      expect(parseApprovalsArgs(args).ok, args.join(' ')).toBe(false);
    }
  });
});

describe('approvals history output', () => {
  it('says an empty history is empty instead of printing nothing', () => {
    expect(formatApprovalHistory('ws-1', [])).toBe('No decided approval requests in workspace ws-1');
  });

  it('prints the state, category, plain-language summary and UTC timestamps', () => {
    const text = formatApprovalHistory('ws-1', [{
      requestId: 'ap-1',
      state: 'consumed',
      category: 'DESTRUCTIVE_FILE',
      effectSummary: 'Deletes dist/a.js inside the workspace.',
      createdAt: 1_000,
      decidedAt: 2_000,
      consumedAt: 3_000,
    }]);
    expect(text).toContain('1 decided approval request in workspace ws-1 (newest first)');
    expect(text).toContain('ap-1  consumed  (DESTRUCTIVE_FILE)');
    expect(text).toContain('Deletes dist/a.js inside the workspace.');
    expect(text).toContain(`requested ${new Date(1_000).toISOString()}`);
    expect(text).toContain(`decided ${new Date(2_000).toISOString()}`);
    expect(text).toContain(`consumed ${new Date(3_000).toISOString()}`);
  });

  it('omits a decision time a row never had', () => {
    const text = formatApprovalHistory('ws-1', [{
      requestId: 'ap-2',
      state: 'expired',
      category: 'DESTRUCTIVE_FILE',
      effectSummary: 'Deletes dist/a.js inside the workspace.',
      createdAt: 1_000,
      decidedAt: null,
      consumedAt: null,
    }]);
    expect(text).not.toMatch(/decided \d{4}-/u);
    expect(text).not.toMatch(/consumed \d{4}-/u);
  });
});

describe('approvals enrollment argument surface', () => {
  it('parses enroll with no flags and refuses any flag on it', () => {
    expect(parseApprovalsArgs(['enroll'])).toEqual(ok({ kind: 'approvals-enroll' }));
    expect(parseApprovalsArgs(['enroll', '--workspace', 'ws-1']).ok).toBe(false);
  });

  it('refuses to read a secret from a stream that is not a terminal', async () => {
    const refused = await readOperatorSecretFromTerminal('Operator secret: ', { isTTY: false } as NodeJS.ReadStream);
    expect(refused.ok).toBe(false);
  });
});

describe('approvals broker argument surface', () => {
  it('parses exactly one absolute --socket path and the optional caller group flag', () => {
    expect(parseApprovalsArgs(['broker', '--socket', '/run/user/1000/unified-mpc/approvals.sock']))
      .toEqual(ok({ kind: 'approvals-broker', socketPath: '/run/user/1000/unified-mpc/approvals.sock', groupAccess: false }));
    expect(parseApprovalsArgs(['broker', '--socket', '/run/user/1000/unified-mpc/approvals.sock', '--allow-caller-group']))
      .toEqual(ok({ kind: 'approvals-broker', socketPath: '/run/user/1000/unified-mpc/approvals.sock', groupAccess: true }));
    expect(parseApprovalsArgs(['broker', '--allow-caller-group', '--socket', '/run/user/1000/unified-mpc/approvals.sock']))
      .toEqual(ok({ kind: 'approvals-broker', socketPath: '/run/user/1000/unified-mpc/approvals.sock', groupAccess: true }));
  });

  it('refuses a relative path, a missing, extra or repeated argument, and any other flag', () => {
    expect(parseApprovalsArgs(['broker', '--socket', 'approvals.sock']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--socket']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--socket', '/tmp/a.sock', '--socket', '/tmp/b.sock']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--workspace', 'ws-1']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--socket', '/tmp/a.sock', '--json']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--socket', '/tmp/a.sock', '--allow-caller-group', '--allow-caller-group']).ok).toBe(false);
    expect(parseApprovalsArgs(['broker', '--allow-caller-group']).ok).toBe(false);
  });

  it('caps the socket path at 1024 characters', () => {
    expect(parseApprovalsArgs(['broker', '--socket', `/${'a'.repeat(1_023)}`]).ok).toBe(true);
    expect(parseApprovalsArgs(['broker', '--socket', `/${'a'.repeat(1_024)}`]).ok).toBe(false);
  });
});

describe('approvals command output', () => {
  it('says an empty inbox is empty instead of printing nothing', () => {
    expect(formatPendingApprovals('ws-1', [], 1_000)).toBe('No pending approval requests in workspace ws-1');
  });

  it('prints the presentation, the copies of the reply line, and the remaining time', () => {
    const text = formatPendingApprovals('ws-1', [{
      requestId: 'ap-1',
      expiresAt: 61_000,
      presentation: 'Approval required — ap-1\nDeletes dist/a.js.\nApprove ap-1\nDeny ap-1',
    }], 1_000);
    expect(text).toContain('1 pending approval request in workspace ws-1');
    expect(text).toContain('Deletes dist/a.js.');
    expect(text).toContain('Approve ap-1');
    expect(text).toContain('expires in 1 minute(s)');
  });

  it('marks an expired row instead of implying it can still be spent', () => {
    const text = formatPendingApprovals('ws-1', [{
      requestId: 'ap-1',
      expiresAt: 1_000,
      presentation: 'Approval required — ap-1',
    }], 121_000);
    expect(text).toContain('expired 2 minute(s) ago; deciding it will refuse');
  });

  it('explains every refusal reason without claiming a decision happened', () => {
    // A covered map, not a list: adding a union member fails this test at compile
    // time until its operator text is written.
    const covered: Record<ApprovalReplyRefusalReason, true> = {
      'malformed-request': true,
      'not-a-command': true,
      'missing-id': true,
      'ambiguous-pending': true,
      'unknown-request': true,
      'not-found': true,
      'not-pending': true,
      'expired': true,
      'workspace-mismatch': true,
      'store-failed': true,
    };
    for (const reason of Object.keys(covered) as ApprovalReplyRefusalReason[]) {
      const message = approvalDecisionRefusalMessage(reason);
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain('undefined');
      expect(message).not.toContain('unrecognised reason');
      // Never echo the raw reason token at the operator; the fallback did `(reason)`.
      expect(message).not.toContain(`(${reason})`);
    }
    expect(approvalDecisionRefusalMessage('store-failed')).toContain('Nothing was decided');
  });
});

describe('approvals command against the real ledger', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function openLedger(): Promise<{ database: SqliteDatabase; service: ApprovalRequestService }> {
    directory = await mkdtemp(path.join(tmpdir(), 'approvals-cli-'));
    const database = new SqliteDatabase(path.join(directory, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(database).insert({
      id: WORKSPACE,
      displayName: 'Approvals CLI',
      rootPath: directory,
      realRootPath: directory,
      createdAt: '2026-12-15T00:00:00.000Z',
    });
    return { database, service: new ApprovalRequestService(new SqliteApprovalRequestRepository(database)) };
  }

  function dependencies(service: ApprovalRequestService): CliDependencies {
    return {
      status: async () => ({ workspaceCount: 1 }),
      workspaceAdd: async (): Promise<never> => { throw new Error('not used'); },
      workspaceList: async () => [],
      // Same mapping the composition root applies, so a refusal reaches the CLI
      // as a non-zero exit instead of a silent success.
      approvalsList: async (input): Promise<Result<readonly { requestId: string; expiresAt: number; presentation: string }[]>> => {
        const listed = await service.listPendingRequests({ workspaceId: input.workspaceId, now: Date.now() });
        return listed.ok ? ok(listed.requests) : err(appError('INTERNAL_ERROR', 'approval store could not be read', true));
      },
      approvalsDecide: async (input): Promise<Result<{ requestId: string; state: 'approved' | 'denied' }>> => {
        const decided = await service.decideClientReply({ ...input, now: Date.now() });
        return decided.ok
          ? ok({ requestId: decided.requestId, state: decided.state })
          : err(appError('INVALID_INPUT', approvalDecisionRefusalMessage(decided.reason)));
      },
      approvalsHistory: async (input): Promise<Result<readonly {
        requestId: string;
        state: string;
        category: string;
        effectSummary: string;
        createdAt: number;
        decidedAt: number | null;
        consumedAt: number | null;
      }[]>> => {
        const listed = await service.listApprovalHistory({ ...input, now: Date.now() });
        return listed.ok
          ? ok(listed.rows)
          : err(appError('INTERNAL_ERROR', 'approval store could not be read', true));
      },
      // A human's terminal is the presence signal under test; every other case
      // in this file exercises what a present human gets.
      isInteractiveTerminal: () => true,
      // Same default enrollment for every case; the enrolment cases below
      // override these two to prove the refusals.
      approvalsOperatorCredential: () => enrolledCredential(),
      readOperatorSecret: async (): Promise<Result<string>> => ok(OPERATOR_SECRET),
      confirmApprovalDecision: async (): Promise<Result<void>> => ok(undefined),
      approvalsEnroll: (): Result<void> => ok(undefined),
    };
  }

  it('dispatches the broker verb to the transport, forwards its output, and exits zero', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const served: { socketPath: string; groupAccess: boolean }[] = [];
      const code = await runCli(
        ['approvals', 'broker', '--socket', '/run/user/1000/unified-mpc/approvals.sock', '--allow-caller-group'],
        {
          ...dependencies(service),
          // The transport itself is pinned by approvals-broker.test.ts; here only
          // the wiring is under test.
          approvalsBroker: async (input, brokerWrite): Promise<Result<void>> => {
            served.push({ socketPath: input.socketPath, groupAccess: input.groupAccess });
            brokerWrite(`listening on ${input.socketPath}`);
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(0);
      expect(served).toEqual([{ socketPath: '/run/user/1000/unified-mpc/approvals.sock', groupAccess: true }]);
      expect(output.join('\n')).toContain('listening on /run/user/1000/unified-mpc/approvals.sock');
    } finally {
      database.close();
    }
  });

  it('exits non-zero when the transport refuses to start or the build has none', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };

      const refused = await runCli(
        ['approvals', 'broker', '--socket', '/run/user/1000/unified-mpc/approvals.sock'],
        {
          ...dependencies(service),
          approvalsBroker: async (): Promise<Result<void>> => err(appError('INVALID_INPUT', 'the socket directory is not yours')),
          write,
          writeError: write,
        },
      );
      expect(refused).toBe(1);
      expect(output.join('\n')).toContain('the socket directory is not yours');

      output.length = 0;
      // No `approvalsBroker` dependency: the verb must not silently succeed.
      const missing = await runCli(
        ['approvals', 'broker', '--socket', '/run/user/1000/unified-mpc/approvals.sock'],
        { ...dependencies(service), write, writeError: write },
      );
      expect(missing).toBe(1);
      expect(output.join('\n')).toContain('does not include the approval broker transport');
    } finally {
      database.close();
    }
  });

  it('lists a pending request and then records the decision typed back through the CLI', async () => {
    const { database, service } = await openLedger();
    try {
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const created = await service.requestApproval(createInput(Date.now(), { traceId }));
      expect(created).not.toBeNull();
      expect(await service.listPendingRequests({ workspaceId: WORKSPACE, now: Date.now() })).toMatchObject({
        ok: true,
        requests: [{ requestId: 'ap-cli-1' }],
      });

      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      expect(await runCli(['approvals', 'list', '--workspace', WORKSPACE], { ...dependencies(service), write, writeError: write })).toBe(0);
      const listed = output.join('\n');
      expect(listed).toContain('1 pending approval request');
      expect(listed).toContain('Deletes dist/a.js inside the workspace.');
      expect(listed).toContain('Approve ap-cli-1');

      output.length = 0;
      const confirmations: Array<Parameters<NonNullable<CliDependencies['confirmApprovalDecision']>>[0]> = [];
      expect(await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          confirmApprovalDecision: async (input): Promise<Result<void>> => {
            confirmations.push(input);
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      )).toBe(0);
      expect(output.join('\n')).toBe('approved ap-cli-1');
      expect(confirmations).toHaveLength(1);
      expect(confirmations[0]).toMatchObject({
        workspaceId: WORKSPACE,
        reply: 'Approve ap-cli-1',
        requestId: 'ap-cli-1',
        decision: 'approve',
        traceId,
      });
      expect(confirmations[0]?.presentation).toContain('Deletes dist/a.js inside the workspace.');

      const stored = await new SqliteApprovalRequestRepository(database).getById('ap-cli-1');
      expect(stored).toMatchObject({ state: 'approved' });
    } finally {
      database.close();
    }
  });

  it('refuses a timed-out reply as expired because the decide read does not sweep', async () => {
    const { database, service } = await openLedger();
    try {
      expect(await service.requestApproval(createInput(Date.now()))).not.toBeNull();
      // Already past its deadline before the decide read; the sweep is what
      // would otherwise remove it from the pending list.
      database.connection.prepare('UPDATE approval_requests SET created_at = 1, expires_at = 2 WHERE id = ?').run('ap-cli-1');

      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          // Same shape as the composition root: sweep by default, not for `decide`.
          approvalsList: async (input): Promise<Result<readonly { requestId: string; expiresAt: number; presentation: string }[]>> => {
            if (input.sweepExpired !== false) {
              await service.expirePendingApprovals(input.workspaceId, Date.now());
            }
            const listed = await service.listPendingRequests({ workspaceId: input.workspaceId, now: Date.now() });
            return listed.ok ? ok(listed.requests) : err(appError('INTERNAL_ERROR', 'approval store could not be read', true));
          },
          write,
          writeError: write,
        },
      );

      expect(code).toBe(1);
      expect(output.join('\n')).toContain('That request has expired');
      // The refusal decides nothing: the row is left for the sweep to close.
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('records a Deny reply only after the dialog confirms the displayed denial', async () => {
    const { database, service } = await openLedger();
    try {
      expect(await service.requestApproval(createInput(Date.now()))).not.toBeNull();
      const output: string[] = [];
      let dialogMessage: string | undefined;
      let confirmationInput: Parameters<NonNullable<CliDependencies['confirmApprovalDecision']>>[0] | undefined;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Deny ap-cli-1'],
        {
          ...dependencies(service),
          confirmApprovalDecision: async (input): Promise<Result<void>> => {
            confirmationInput = input;
            return confirmApprovalDecisionWithOperatingSystemDialog(input, {
              requestDialog: async (message) => {
                dialogMessage = message;
                return 'approved';
              },
            });
          },
          write: (text: string): void => { output.push(text); },
          writeError: (text: string): void => { output.push(text); },
        },
      );
      expect(code).toBe(0);
      expect(confirmationInput?.decision).toBe('deny');
      expect(dialogMessage).toContain('Decision: Deny ap-cli-1');
      expect(dialogMessage).toContain('Typed reply: Deny ap-cli-1');
      expect(output.join('\n')).toBe('denied ap-cli-1');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'denied' });
    } finally {
      database.close();
    }
  });

  it('binds the post-dialog write to the shown request id when the reply omitted it', async () => {
    const { database, service } = await openLedger();
    try {
      expect(await service.requestApproval(createInput(Date.now()))).not.toBeNull();
      const output: string[] = [];
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve'],
        {
          ...dependencies(service),
          confirmApprovalDecision: async (input): Promise<Result<void>> => {
            expect(input.requestId).toBe('ap-cli-1');
            expect(input.reply).toBe('Approve');
            // Race: confirmed request disappears and another becomes the sole pending row.
            expect(await service.cancelApproval(WORKSPACE, 'ap-cli-1', Date.now())).toBe(true);
            expect(await service.requestApproval(createInput(Date.now(), { id: 'ap-cli-2' }))).not.toBeNull();
            return ok(undefined);
          },
          write: (text: string): void => { output.push(text); },
          writeError: (text: string): void => { output.push(text); },
        },
      );
      expect(code).toBe(1);
      expect(output.join('\n')).toContain('not pending in this workspace');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-2'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('shows a decided request in history and keeps a still-pending one out of it', async () => {
    const { database, service } = await openLedger();
    try {
      expect(await service.requestApproval(createInput(Date.now()))).not.toBeNull();
      expect(await service.requestApproval(createInput(Date.now(), { id: 'ap-cli-2' }))).not.toBeNull();
      expect(await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        { ...dependencies(service), write: () => {}, writeError: () => {} },
      )).toBe(0);

      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      expect(await runCli(
        ['approvals', 'history', '--workspace', WORKSPACE],
        { ...dependencies(service), write, writeError: write },
      )).toBe(0);
      const history = output.join('\n');
      expect(history).toContain('1 decided approval request');
      expect(history).toContain('ap-cli-1  approved  (DESTRUCTIVE_FILE)');
      expect(history).toContain('Deletes dist/a.js inside the workspace.');
      // The still-pending request stays on the inbox read, not in history.
      expect(history).not.toContain('ap-cli-2');

      output.length = 0;
      expect(await runCli(
        ['approvals', 'history', '--workspace', WORKSPACE, '--json'],
        { ...dependencies(service), write, writeError: write },
      )).toBe(0);
      const decoded = JSON.parse(output.join('\n')) as Array<Record<string, unknown>>;
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toMatchObject({ requestId: 'ap-cli-1', state: 'approved' });
      // History is the record, not the frozen action: no fingerprint reaches the surface.
      expect(decoded[0]).not.toHaveProperty('actionFingerprint');
      expect(decoded[0]).not.toHaveProperty('frozenActionJson');
    } finally {
      database.close();
    }
  });

  it('refuses an id-less decision among concurrent pending approvals and never prints a frozen action secret', async () => {
    const { database, service } = await openLedger();
    try {
      const secret = 'sk-live-conformance-secret-1234';
      expect(await service.requestApproval(createInput(Date.now(), {
        frozenAction: { tool: 'delete', paths: ['dist/a.js'], cwd: '/srv/ws', credential: secret },
      }))).not.toBeNull();
      expect(await service.requestApproval(createInput(Date.now(), { id: 'ap-cli-2' }))).not.toBeNull();

      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      expect(await runCli(
        ['approvals', 'list', '--workspace', WORKSPACE],
        { ...dependencies(service), write, writeError: write },
      )).toBe(0);
      expect(output.join('\n')).toContain('2 pending approval requests');
      expect(output.join('\n')).not.toContain(secret);

      output.length = 0;
      let confirmations = 0;
      expect(await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve'],
        {
          ...dependencies(service),
          confirmApprovalDecision: async (): Promise<Result<void>> => {
            confirmations += 1;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      )).toBe(1);
      expect(confirmations).toBe(0);
      expect(output.join('\n')).toContain('more than one request is pending');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-2'))
        .toMatchObject({ state: 'pending' });

      output.length = 0;
      expect(await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Deny ap-cli-2'],
        { ...dependencies(service), write, writeError: write },
      )).toBe(0);
      expect(output.join('\n')).toBe('denied ap-cli-2');
      expect(output.join('\n')).not.toContain(secret);
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-2'))
        .toMatchObject({ state: 'denied' });

      output.length = 0;
      expect(await runCli(
        ['approvals', 'history', '--workspace', WORKSPACE],
        { ...dependencies(service), write, writeError: write },
      )).toBe(0);
      expect(output.join('\n')).toContain('ap-cli-2  denied');
      expect(output.join('\n')).not.toContain('ap-cli-1');
      expect(output.join('\n')).not.toContain(secret);
    } finally {
      database.close();
    }
  });

  it('exits non-zero and decides nothing when the reply is not a command', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let confirmations = 0;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'yes go ahead'],
        {
          ...dependencies(service),
          confirmApprovalDecision: async (): Promise<Result<void>> => {
            confirmations += 1;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(confirmations).toBe(0);
      expect(output.join('\n')).toContain('not a decision command');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('exits non-zero and never reaches the store without a terminal', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let decided = 0;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          isInteractiveTerminal: () => false,
          approvalsDecide: async (input): Promise<Result<{ requestId: string; state: 'approved' | 'denied' }>> => {
            decided += 1;
            const result = await service.decideClientReply({ ...input, now: Date.now() });
            return result.ok
              ? ok({ requestId: result.requestId, state: result.state })
              : err(appError('INVALID_INPUT', approvalDecisionRefusalMessage(result.reason)));
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(decided).toBe(0);
      expect(output.join('\n')).toContain('interactive terminal');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('falls back to the real stream when the caller states no presence', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const { isInteractiveTerminal: _omitted, ...withoutPresence } = dependencies(service);
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        { ...withoutPresence, write, writeError: write },
      );
      // The fallback is the real reader, not an allow: the outcome has to be the
      // one this test process's own stdin would produce.
      if (processHasInteractiveTerminal()) {
        expect(code).toBe(0);
        expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
          .toMatchObject({ state: 'approved' });
      } else {
        expect(code).toBe(1);
        expect(output.join('\n')).toContain('interactive terminal');
        expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
          .toMatchObject({ state: 'pending' });
      }
    } finally {
      database.close();
    }
  });

  it('refuses to record a decision when the operating-system dialog is declined or unavailable', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      for (const result of ['denied', 'unavailable'] as const) {
        const output: string[] = [];
        const write = (text: string): void => { output.push(text); };
        let decided = 0;
        const code = await runCli(
          ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
          {
            ...dependencies(service),
            confirmApprovalDecision: async (input): Promise<Result<void>> =>
              confirmApprovalDecisionWithOperatingSystemDialog(input, { requestDialog: async () => result }),
            approvalsDecide: async (): Promise<Result<{ requestId: string; state: 'approved' | 'denied' }>> => {
              decided += 1;
              return ok({ requestId: 'ap-cli-1', state: 'approved' });
            },
            write,
            writeError: write,
          },
        );
        expect(code, result).toBe(1);
        expect(decided, result).toBe(0);
        expect(output.join('\n')).toContain(result === 'denied' ? 'declined' : 'No operating-system approval dialog');
        expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
          .toMatchObject({ state: 'pending' });
      }
    } finally {
      database.close();
    }
  });

  it('leaves listing ungated, because reading the inbox grants nothing', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      expect(await runCli(
        ['approvals', 'list', '--workspace', WORKSPACE],
        { ...dependencies(service), isInteractiveTerminal: () => false, write, writeError: write },
      )).toBe(0);
      expect(output.join('\n')).toContain('Approve ap-cli-1');
    } finally {
      database.close();
    }
  });

  it('refuses to decide when no operator secret is enrolled, and never prompts', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let prompted = 0;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => null,
          readOperatorSecret: async (): Promise<Result<string>> => {
            prompted += 1;
            return ok(OPERATOR_SECRET);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(prompted).toBe(0);
      expect(output.join('\n')).toContain('approvals enroll');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('refuses the wrong operator secret and keeps the request pending', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let decided = 0;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          readOperatorSecret: async (): Promise<Result<string>> => ok('operator-secret-9999'),
          approvalsDecide: async (input): Promise<Result<{ requestId: string; state: 'approved' | 'denied' }>> => {
            decided += 1;
            const result = await service.decideClientReply({ ...input, now: Date.now() });
            return result.ok
              ? ok({ requestId: result.requestId, state: result.state })
              : err(appError('INVALID_INPUT', approvalDecisionRefusalMessage(result.reason)));
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(decided).toBe(0);
      expect(output.join('\n')).toContain('did not match');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('enrolls a matching secret pair and stores only a hash of it', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const answers = ['chosen-operator-secret', 'chosen-operator-secret'];
      let stored: string | null = null;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => null,
          readOperatorSecret: async (): Promise<Result<string>> => nextAnswer(answers),
          approvalsEnroll: (serialized: string): Result<void> => {
            stored = serialized;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(0);
      expect(answers).toHaveLength(0);
      expect(stored).not.toBeNull();
      const parsed = parseApprovalOperatorCredential(stored);
      expect(parsed).not.toBeNull();
      expect(stored).not.toContain('chosen-operator-secret');
      expect(parsed === null ? false : verifyApprovalOperatorSecret('chosen-operator-secret', parsed)).toBe(true);
      expect(output.join('\n')).toContain('Operator secret enrolled');
    } finally {
      database.close();
    }
  });

  it('enrolls nothing when the two entries differ or the secret is too short', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let stored = 0;
      const run = async (answers: string[]): Promise<number> => await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => null,
          readOperatorSecret: async (): Promise<Result<string>> => nextAnswer(answers),
          approvalsEnroll: (): Result<void> => {
            stored += 1;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(await run(['chosen-operator-secret', 'chosen-operator-secrets'])).toBe(1);
      expect(await run(['short', 'short'])).toBe(1);
      expect(stored).toBe(0);
      expect(output.join('\n')).toContain('did not match');
      expect(output.join('\n')).toContain('at least 12 characters');
    } finally {
      database.close();
    }
  });

  it('requires the current secret before rotating an enrolled one', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let stored = 0;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          readOperatorSecret: async (): Promise<Result<string>> => ok('not-the-enrolled-secret'),
          approvalsEnroll: (): Result<void> => {
            stored += 1;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(stored).toBe(0);
      expect(output.join('\n')).toContain('current operator secret did not match');
    } finally {
      database.close();
    }
  });

  it('rotates an enrolled secret with the current one, and decides only with the new one', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const answers = [OPERATOR_SECRET, 'rotated-operator-secret', 'rotated-operator-secret'];
      let stored: string | null = null;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          readOperatorSecret: async (): Promise<Result<string>> => nextAnswer(answers),
          approvalsEnroll: (serialized: string): Result<void> => {
            stored = serialized;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(0);
      expect(answers).toHaveLength(0);
      const rotated = parseApprovalOperatorCredential(stored);
      expect(rotated).not.toBeNull();
      if (rotated === null) return;
      expect(verifyApprovalOperatorSecret('rotated-operator-secret', rotated)).toBe(true);
      expect(verifyApprovalOperatorSecret(OPERATOR_SECRET, rotated)).toBe(false);
      expect(output.join('\n')).toContain('Operator secret enrolled');
    } finally {
      database.close();
    }
  });

  it('refuses to enroll at all without a terminal, and never prompts', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let prompted = 0;
      let stored = 0;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => null,
          isInteractiveTerminal: () => false,
          readOperatorSecret: async (): Promise<Result<string>> => {
            prompted += 1;
            return ok(OPERATOR_SECRET);
          },
          approvalsEnroll: (): Result<void> => {
            stored += 1;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(prompted).toBe(0);
      expect(stored).toBe(0);
      expect(output.join('\n')).toContain('requires an interactive terminal');
    } finally {
      database.close();
    }
  });

  it('reports an unreadable credential row as a refusal instead of a fatal error', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let prompted = 0;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: (): string | null => {
            throw new Error('storage identity unavailable');
          },
          readOperatorSecret: async (): Promise<Result<string>> => {
            prompted += 1;
            return ok(OPERATOR_SECRET);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(prompted).toBe(0);
      expect(output.join('\n')).toContain('operator credential could not be read');
    } finally {
      database.close();
    }
  });

  it('treats an unreadable credential row as a first enrollment, as documented', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const answers = ['chosen-operator-secret', 'chosen-operator-secret'];
      let stored: string | null = null;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => '{"version":99}',
          readOperatorSecret: async (): Promise<Result<string>> => nextAnswer(answers),
          approvalsEnroll: (serialized: string): Result<void> => {
            stored = serialized;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(0);
      // Two answers means no current-secret prompt: an unparseable row is not a row.
      expect(answers).toHaveLength(0);
      expect(stored).not.toBeNull();
    } finally {
      database.close();
    }
  });

  it('reports an unusable credential row as a refusal and points at enroll', async () => {
    const { database, service } = await openLedger();
    try {
      await service.requestApproval(createInput(Date.now()));
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      let decided = 0;
      const code = await runCli(
        ['approvals', 'decide', '--workspace', WORKSPACE, '--reply', 'Approve ap-cli-1'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => unusableCredential(),
          approvalsDecide: async (input): Promise<Result<{ requestId: string; state: 'approved' | 'denied' }>> => {
            decided += 1;
            const result = await service.decideClientReply({ ...input, now: Date.now() });
            return result.ok
              ? ok({ requestId: result.requestId, state: result.state })
              : err(appError('INVALID_INPUT', approvalDecisionRefusalMessage(result.reason)));
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(1);
      expect(decided).toBe(0);
      expect(output.join('\n')).toContain('cannot be verified');
      expect(output.join('\n')).toContain('approvals enroll');
      expect(await new SqliteApprovalRequestRepository(database).getById('ap-cli-1'))
        .toMatchObject({ state: 'pending' });
    } finally {
      database.close();
    }
  });

  it('replaces an unusable credential row instead of being blocked by it', async () => {
    const { database, service } = await openLedger();
    try {
      const output: string[] = [];
      const write = (text: string): void => { output.push(text); };
      const answers = ['whatever-the-operator-types', 'replacement-operator-secret', 'replacement-operator-secret'];
      let stored: string | null = null;
      const code = await runCli(
        ['approvals', 'enroll'],
        {
          ...dependencies(service),
          approvalsOperatorCredential: () => unusableCredential(),
          readOperatorSecret: async (): Promise<Result<string>> => nextAnswer(answers),
          approvalsEnroll: (serialized: string): Result<void> => {
            stored = serialized;
            return ok(undefined);
          },
          write,
          writeError: write,
        },
      );
      expect(code).toBe(0);
      expect(answers).toHaveLength(0);
      const replaced = parseApprovalOperatorCredential(stored);
      expect(replaced === null ? false : verifyApprovalOperatorSecret('replacement-operator-secret', replaced)).toBe(true);
      expect(output.join('\n')).toContain('cannot be used');
    } finally {
      database.close();
    }
  });
});

describe('approvals decide presence gate', () => {
  it('accepts a terminal and refuses any other standard input', () => {
    expect(approvalDecisionTerminalRefusal(true)).toEqual(ok(undefined));
    const refused = approvalDecisionTerminalRefusal(false);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('unreachable');
    expect(refused.error.code).toBe('PERMISSION_DENIED');
    expect(refused.error.message).toContain('interactive terminal');
    expect(refused.error.message).toContain('refused as automated');
    expect(refused.error.message).toContain('nothing was read or written');
  });

  it('reads the real stream strictly, so a missing isTTY is not a terminal', () => {
    expect(processHasInteractiveTerminal({ isTTY: true })).toBe(true);
    expect(processHasInteractiveTerminal({ isTTY: false })).toBe(false);
    expect(processHasInteractiveTerminal({})).toBe(false);
  });
});

describe('approval broker operator secret prompt', () => {
  const input = {
    workspaceId: 'ws-1',
    approvalId: 'ap-1',
    actionFingerprint: `sha256:${'a'.repeat(64)}`,
    decision: 'approve' as const,
  };

  it('formats the secret prompt with the exact workspace, id, fingerprint and decision', () => {
    const message = formatApprovalBrokerOperatorSecretPromptMessage(input);
    expect(message).toContain('Workspace: ws-1');
    expect(message).toContain('Decision: Approve ap-1');
    expect(message).toContain(`Action fingerprint: ${input.actionFingerprint}`);
    expect(message).toContain('enrolled operator secret');
    expect(message).not.toContain(OPERATOR_SECRET);
    expect(formatApprovalBrokerOperatorSecretPromptMessage({ ...input, decision: 'deny' }))
      .toContain('Decision: Deny ap-1');
  });

  it('returns only the typed secret and fails closed on null, non-string or throw', async () => {
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      requestSecret: async () => OPERATOR_SECRET,
    })).resolves.toBe(OPERATOR_SECRET);
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      requestSecret: async () => null,
    })).resolves.toBeNull();
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      requestSecret: async () => { throw new Error('desktop failed'); },
    })).resolves.toBeNull();
  });

  it('fails closed when no Linux desktop session is available to the broker process', async () => {
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      environment: {},
    })).resolves.toBeNull();
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'darwin',
      environment: { DISPLAY: ':0' },
    })).resolves.toBeNull();
  });

  it('tries the fixed prompt helpers with a sanitized environment and the formatted message', async () => {
    const commands: ApprovalBrokerOperatorSecretCommandRequest[] = [];
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      traceId,
      environment: {
        WAYLAND_DISPLAY: 'wayland-0',
        PATH: '/tmp/untrusted',
        LD_PRELOAD: '/tmp/evil.so',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        SECRET_TOKEN: 'not-for-the-helper',
        TRACEPARENT: '00-ambient-bad',
      },
      runCommand: async (command) => {
        commands.push(command);
        return { status: 'value', value: OPERATOR_SECRET };
      },
    })).resolves.toBe(OPERATOR_SECRET);
    expect(commands).toHaveLength(1);
    const first = commands[0]!;
    expect(first.command).toBe('/usr/bin/zenity');
    expect(first.args).toContain('--password');
    expect(first.args).toContain(`--title=Unified MPC approval operator secret`);
    expect(first.args).toContain(`--text=${formatApprovalBrokerOperatorSecretPromptMessage(input)}`);
    expect(first.args).toContain('--width=480');
    expect(first.environment).toMatchObject({
      WAYLAND_DISPLAY: 'wayland-0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    });
    expect(first.environment.TRACEPARENT).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    expect(first.environment.LD_PRELOAD).toBeUndefined();
    expect(first.environment.SECRET_TOKEN).toBeUndefined();
    expect(first.timeoutMs).toBe(5 * 60_000);
  });

  it('falls through unavailable helpers, stops at a cancelled prompt and fails closed on throw', async () => {
    const commands: string[] = [];
    const runUnavailable = async (
      command: ApprovalBrokerOperatorSecretCommandRequest,
    ): Promise<ApprovalBrokerOperatorSecretCommandResult> => {
      commands.push(command.command);
      return { status: 'unavailable' };
    };
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: runUnavailable,
    })).resolves.toBeNull();
    expect(commands).toEqual(['/usr/bin/zenity', '/bin/zenity', '/usr/bin/kdialog', '/bin/kdialog']);

    commands.length = 0;
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async (command) => {
        commands.push(command.command);
        return command.command === '/bin/zenity'
          ? { status: 'cancelled' }
          : { status: 'unavailable' };
      },
    })).resolves.toBeNull();
    expect(commands).toEqual(['/usr/bin/zenity', '/bin/zenity']);

    commands.length = 0;
    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async (command) => {
        commands.push(command.command);
        return command.command.includes('kdialog')
          ? { status: 'value', value: OPERATOR_SECRET }
          : { status: 'unavailable' };
      },
    })).resolves.toBe(OPERATOR_SECRET);
    expect(commands).toEqual(['/usr/bin/zenity', '/bin/zenity', '/usr/bin/kdialog']);

    await expect(requestBrokerOperatorSecretWithOperatingSystemDialog(input, {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      runCommand: async () => { throw new Error('spawn failed'); },
    })).resolves.toBeNull();
  });
});

describe('approval broker operating-system gesture', () => {
  const input = {
    request: {
      requestId: 'ap-1',
      category: 'DESTRUCTIVE_FILE' as const,
      effectSummary: 'Deletes dist/a.js.',
      blastRadius: [],
      consequenceSummary: 'Deletes one file inside the workspace.',
      safeguards: [],
      declineEffect: 'The frozen action will not run.',
      uncertainty: [],
      expiresAt: 1_000,
    },
    choices: ['approve'] as const,
  };

  it('formats the broker dialog from structured fields with the exact request id and broker choice only', () => {
    const message = formatApprovalBrokerDecisionDialogMessage(input);
    expect(message).toContain('Decision: Approve ap-1');
    expect(message).toContain(`Expires: ${new Date(input.request.expiresAt).toISOString()}`);
    expect(message).toContain('Deletes dist/a.js.');
    expect(message).not.toContain('Action fingerprint');
    expect(message).not.toContain('Workspace:');

    const denial = formatApprovalBrokerDecisionDialogMessage({ ...input, choices: ['deny'] });
    expect(denial).toContain('Decision: Deny ap-1');
    expect(denial).not.toContain('Decision: Approve');
  });

  it('returns only an explicit intent for the broker request id and fails closed on a throw', async () => {
    await expect(requestBrokerDecisionWithOperatingSystemDialog(input, {
      requestDialog: async () => 'approved',
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'approve' });
    await expect(requestBrokerDecisionWithOperatingSystemDialog(input, {
      requestDialog: async () => 'denied',
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'deny' });
    await expect(requestBrokerDecisionWithOperatingSystemDialog({ ...input, choices: ['deny'] }, {
      requestDialog: async () => 'approved',
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'deny' });
    await expect(requestBrokerDecisionWithOperatingSystemDialog({ ...input, choices: ['deny'] }, {
      requestDialog: async () => 'denied',
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'unavailable' });
    await expect(requestBrokerDecisionWithOperatingSystemDialog(input, {
      requestDialog: async () => 'unavailable',
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'unavailable' });
    await expect(requestBrokerDecisionWithOperatingSystemDialog(input, {
      requestDialog: async () => { throw new Error('desktop failed'); },
    })).resolves.toEqual({ requestId: 'ap-1', intent: 'unavailable' });
  });
});

describe('approvals decide operating-system gesture', () => {
  const input = {
    workspaceId: 'ws-1',
    reply: 'Approve ap-1',
    requestId: 'ap-1',
    decision: 'approve' as const,
    presentation: 'Approval required — ap-1\nDeletes dist/a.js.',
  };

  it('formats the dialog message with the exact workspace, reply and request presentation', () => {
    const message = formatApprovalDecisionDialogMessage(input);
    expect(message).toContain('Workspace: ws-1');
    expect(message).toContain('Decision: Approve ap-1');
    expect(message).toContain('Typed reply: Approve ap-1');
    expect(message).toContain('Deletes dist/a.js.');

    const denial = formatApprovalDecisionDialogMessage({
      ...input,
      reply: 'Deny ap-1',
      decision: 'deny',
    });
    expect(denial).toContain('Decision: Deny ap-1');
    expect(denial).toContain('Typed reply: Deny ap-1');
    expect(denial).not.toContain('Decision: Approve');
  });

  it('accepts only an approved native dialog, and fails closed on denial, unavailability or throw', async () => {
    let shown: string | undefined;
    const approved = await confirmApprovalDecisionWithOperatingSystemDialog(input, {
      requestDialog: async (message) => {
        shown = message;
        return 'approved';
      },
    });
    expect(approved).toEqual(ok(undefined));
    expect(shown).toContain(input.presentation);

    for (const result of ['denied', 'unavailable'] as const) {
      const refused = await confirmApprovalDecisionWithOperatingSystemDialog(input, {
        requestDialog: async () => result,
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) throw new Error('unreachable');
      expect(refused.error.code).toBe('PERMISSION_DENIED');
      expect(refused.error.message).toContain('Nothing was decided.');
    }
    const thrown = await confirmApprovalDecisionWithOperatingSystemDialog(input, {
      requestDialog: async () => { throw new Error('desktop failed'); },
    });
    expect(thrown.ok).toBe(false);
    if (thrown.ok) throw new Error('unreachable');
    expect(thrown.error.message).toContain('No operating-system approval dialog');
  });
});
