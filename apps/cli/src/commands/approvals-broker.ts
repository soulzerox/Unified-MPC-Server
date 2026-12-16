import { chmod, lstat, mkdir, stat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import {
  appError,
  err,
  isActionFingerprint,
  isApprovalRiskCategory,
  ok,
  type ApprovalRiskCategory,
  type Result,
} from '@unified-mpc/domain';

/**
 * Local approval broker transport for the #19 prerequisite issue.
 *
 * The broker is the process that owns the approval store and the operator
 * dialog; a caller may only ask it to freeze a request, read the record, or
 * decide one exact request. This module is the transport half: a Unix socket
 * with a closed operation set, a bounded line, and a decision bound to the
 * fingerprint the caller claims. It decides nothing about *who* may connect —
 * that is the socket directory's ownership and mode, and it is enforced at
 * startup rather than per request.
 *
 * Deliberately absent: any `spend`/`execute` operation, any caller-supplied
 * display/session variable, and any error text that could echo the frozen
 * action or the credential. The operator dialog runs in the broker process's
 * own environment, resolved at startup, never per request.
 *
 * What this cannot prove on its own: that a same-uid caller is a different
 * principal. Here both ends are the same uid by construction, so the tests
 * below pin the transport shape, the operation allowlist, the line cap and the
 * decision binding. The multi-uid separation is a property of the installed
 * service (socket group + directory ownership), not of this file.
 */

export const APPROVAL_BROKER_PROTOCOL_VERSION = 1;
/** One request line; larger input is refused instead of buffered. */
export const APPROVAL_BROKER_MAX_REQUEST_BYTES = 64 * 1024;
/** Default deadline when the caller does not supply one: 15 minutes, the CLI inbox convention. */
export const APPROVAL_BROKER_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const APPROVAL_BROKER_SOCKET_MODE = 0o600;
export const APPROVAL_BROKER_DIRECTORY_MODE = 0o700;

export type ApprovalBrokerDecision = 'approve' | 'deny';

export type ApprovalBrokerRefusalReason =
  | 'malformed-request'
  | 'unknown-operation'
  | 'not-found'
  | 'fingerprint-mismatch'
  | 'store-failed'
  | 'refused';

export interface ApprovalBrokerCreateRequest {
  readonly op: 'create';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly workspaceId: string;
  readonly category: ApprovalRiskCategory;
  readonly frozenAction: unknown;
  readonly scope: unknown;
  readonly effectSummary: string;
  readonly consequenceSummary: string;
  readonly declineEffect: string;
  readonly ttlMs?: number;
}

export interface ApprovalBrokerDecideRequest {
  readonly op: 'decide';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly approvalId: string;
  /** The fingerprint the dialog showed; a mismatch refuses before any write. */
  readonly actionFingerprint: string;
  readonly decision: ApprovalBrokerDecision;
}

export interface ApprovalBrokerListPendingRequest {
  readonly op: 'listPending';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly workspaceId: string;
}

export interface ApprovalBrokerHistoryRequest {
  readonly op: 'history';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly workspaceId: string;
  readonly limit?: number;
}

export type ApprovalBrokerRequest =
  | ApprovalBrokerCreateRequest
  | ApprovalBrokerDecideRequest
  | ApprovalBrokerListPendingRequest
  | ApprovalBrokerHistoryRequest;

export interface ApprovalBrokerPendingRow {
  readonly requestId: string;
  readonly expiresAt: number;
  readonly summary: string;
}

export interface ApprovalBrokerHistoryRow {
  readonly requestId: string;
  readonly state: string;
  readonly category: string;
  readonly effectSummary: string;
  readonly createdAt: number;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
}

export type ApprovalBrokerResponse =
  | { readonly ok: true; readonly op: 'create'; readonly approvalId: string; readonly expiresAt: number }
  | { readonly ok: true; readonly op: 'decide'; readonly approvalId: string; readonly decision: ApprovalBrokerDecision }
  | { readonly ok: true; readonly op: 'listPending'; readonly pending: readonly ApprovalBrokerPendingRow[] }
  | { readonly ok: true; readonly op: 'history'; readonly history: readonly ApprovalBrokerHistoryRow[] }
  | { readonly ok: false; readonly reason: ApprovalBrokerRefusalReason };

/**
 * The narrow surface the transport needs. The CLI supplies an adapter over
 * `ApprovalRequestService`; tests supply a stub, so the protocol is exercised
 * without a database.
 */
export interface ApprovalBrokerService {
  create(input: {
    readonly workspaceId: string;
    readonly category: ApprovalRiskCategory;
    readonly frozenAction: unknown;
    readonly scope: unknown;
    readonly effectSummary: string;
    readonly consequenceSummary: string;
    readonly declineEffect: string;
    readonly ttlMs?: number;
    readonly now: number;
  }): Promise<{ readonly approvalId: string; readonly expiresAt: number } | null>;
  /** The stored fingerprint for one request, or `null` when it does not exist. */
  fingerprint(approvalId: string): Promise<string | null>;
  decide(input: {
    readonly approvalId: string;
    readonly decision: ApprovalBrokerDecision;
    readonly now: number;
  }): Promise<boolean>;
  listPending(input: { readonly workspaceId: string; readonly now: number }): Promise<readonly ApprovalBrokerPendingRow[]>;
  history(input: {
    readonly workspaceId: string;
    readonly limit?: number;
    readonly now: number;
  }): Promise<readonly ApprovalBrokerHistoryRow[]>;
}

export interface ApprovalBrokerServerOptions {
  readonly socketPath: string;
  readonly service: ApprovalBrokerService;
  /** Clock seam; defaults to `Date.now`. */
  readonly now?: () => number;
  readonly socketMode?: number;
  readonly directoryMode?: number;
}

export interface ApprovalBrokerServerHandle {
  readonly socketPath: string;
  close(): Promise<void>;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

export type ApprovalBrokerParseResult =
  | { readonly ok: true; readonly value: ApprovalBrokerRequest }
  | { readonly ok: false; readonly reason: 'malformed-request' | 'unknown-operation' };

/**
 * Validate one parsed request. Every branch is explicit: an operation this
 * broker does not implement is `unknown-operation`, never a passthrough.
 */
export function parseApprovalBrokerRequest(value: unknown): ApprovalBrokerParseResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'malformed-request' };
  }
  const record = value as Record<string, unknown>;
  if (record.version !== APPROVAL_BROKER_PROTOCOL_VERSION) {
    return { ok: false, reason: 'malformed-request' };
  }
  const op = record.op;
  if (op === 'create') {
    const workspaceId = boundedString(record.workspaceId, 128);
    const category = isApprovalRiskCategory(record.category) ? record.category : undefined;
    const effectSummary = boundedString(record.effectSummary, 4096);
    const consequenceSummary = boundedString(record.consequenceSummary, 4096);
    const declineEffect = boundedString(record.declineEffect, 4096);
    const ttlMs = record.ttlMs;
    if (workspaceId === undefined
      || category === undefined
      || effectSummary === undefined
      || consequenceSummary === undefined
      || declineEffect === undefined
      || (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || (ttlMs as number) <= 0))) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId,
        category,
        frozenAction: record.frozenAction,
        scope: record.scope,
        effectSummary,
        consequenceSummary,
        declineEffect,
        ...(ttlMs === undefined ? {} : { ttlMs: ttlMs as number }),
      },
    };
  }
  if (op === 'decide') {
    const approvalId = boundedString(record.approvalId, 128);
    const decision = record.decision;
    if (approvalId === undefined
      || !isActionFingerprint(record.actionFingerprint)
      || (decision !== 'approve' && decision !== 'deny')) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint: record.actionFingerprint,
        decision,
      },
    };
  }
  if (op === 'listPending' || op === 'history') {
    const workspaceId = boundedString(record.workspaceId, 128);
    if (workspaceId === undefined) return { ok: false, reason: 'malformed-request' };
    if (op === 'listPending') {
      return { ok: true, value: { op: 'listPending', version: APPROVAL_BROKER_PROTOCOL_VERSION, workspaceId } };
    }
    const limit = record.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100)) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'history',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId,
        ...(limit === undefined ? {} : { limit: limit as number }),
      },
    };
  }
  return { ok: false, reason: 'unknown-operation' };
}

async function handleRequest(
  request: ApprovalBrokerRequest,
  service: ApprovalBrokerService,
  now: number,
): Promise<ApprovalBrokerResponse> {
  try {
    if (request.op === 'create') {
      const created = await service.create({ ...request, now });
      return created === null
        ? { ok: false, reason: 'malformed-request' }
        : { ok: true, op: 'create', approvalId: created.approvalId, expiresAt: created.expiresAt };
    }
    if (request.op === 'decide') {
      // The binding: the dialog showed one request and one fingerprint, so a
      // caller that substitutes either is refused before the store is written.
      const stored = await service.fingerprint(request.approvalId);
      if (stored === null) return { ok: false, reason: 'not-found' };
      if (stored !== request.actionFingerprint) return { ok: false, reason: 'fingerprint-mismatch' };
      const decided = await service.decide({
        approvalId: request.approvalId,
        decision: request.decision,
        now,
      });
      return decided
        ? { ok: true, op: 'decide', approvalId: request.approvalId, decision: request.decision }
        : { ok: false, reason: 'refused' };
    }
    if (request.op === 'listPending') {
      return { ok: true, op: 'listPending', pending: await service.listPending({ workspaceId: request.workspaceId, now }) };
    }
    return {
      ok: true,
      op: 'history',
      history: await service.history({
        workspaceId: request.workspaceId,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        now,
      }),
    };
  } catch {
    return { ok: false, reason: 'store-failed' };
  }
}

/** Answer one request line; never throws, always one JSON response. */
export async function answerApprovalBrokerLine(
  line: string,
  service: ApprovalBrokerService,
  now: number,
): Promise<ApprovalBrokerResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'malformed-request' };
  }
  const request = parseApprovalBrokerRequest(parsed);
  if (!request.ok) return { ok: false, reason: request.reason };
  return handleRequest(request.value, service, now);
}

/**
 * Start the broker on `socketPath`. Fails closed before listening: a directory
 * that is not ours or is group/other-accessible, and a socket path occupied by
 * something that is not a socket, both refuse instead of being overwritten.
 */
export async function startApprovalBrokerServer(
  options: ApprovalBrokerServerOptions,
): Promise<Result<ApprovalBrokerServerHandle>> {
  const socketPath = path.resolve(options.socketPath);
  const directory = path.dirname(socketPath);
  const socketMode = options.socketMode ?? APPROVAL_BROKER_SOCKET_MODE;
  const directoryMode = options.directoryMode ?? APPROVAL_BROKER_DIRECTORY_MODE;
  const now = options.now ?? Date.now;
  const uid = process.getuid?.();

  try {
    await mkdir(directory, { recursive: true, mode: directoryMode });
    const directoryStat = await stat(directory);
    if (!directoryStat.isDirectory()) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is not a directory. Nothing was started.`));
    }
    if (uid !== undefined && directoryStat.uid !== uid) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is owned by uid ${directoryStat.uid}, not this process. Nothing was started.`));
    }
    if ((directoryStat.mode & 0o077) !== 0) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is accessible to other users (mode ${(directoryStat.mode & 0o777).toString(8)}). Nothing was started.`));
    }
    try {
      const existing = await lstat(socketPath);
      if (!existing.isSocket()) {
        return err(appError('INVALID_INPUT', `Approval broker socket path ${socketPath} exists and is not a socket. Nothing was started.`));
      }
      // A leftover socket from a crashed broker: remove it, but only after the
      // directory checks above proved this process owns the place.
      await unlink(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } catch (error) {
    return err(appError('INTERNAL_ERROR', `Approval broker could not prepare ${directory} (${error instanceof Error ? error.message : String(error)}). Nothing was started.`, true));
  }

  const server: Server = createServer((socket: Socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > APPROVAL_BROKER_MAX_REQUEST_BYTES) {
        socket.end(`${JSON.stringify({ ok: false, reason: 'malformed-request' })}\n`);
        buffer = '';
        return;
      }
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          void answerApprovalBrokerLine(line, options.service, now()).then((response) => {
            if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
          });
        }
        newline = buffer.indexOf('\n');
      }
    });
    // A peer that only half-writes must not keep the broker's buffer alive.
    socket.on('error', () => socket.destroy());
  });

  const listening = await new Promise<Result<undefined>>((resolve) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      resolve(err(appError('INTERNAL_ERROR', `Approval broker could not listen on ${socketPath} (${error.code ?? error.message}). Nothing was started.`, true)));
    });
    server.listen(socketPath, () => resolve(ok(undefined)));
  });
  if (!listening.ok) return listening;

  try {
    await chmod(socketPath, socketMode);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return err(appError('INTERNAL_ERROR', `Approval broker could not restrict ${socketPath} to mode ${socketMode.toString(8)} (${error instanceof Error ? error.message : String(error)}). Nothing was started.`, true));
  }

  return ok({
    socketPath,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(socketPath).catch(() => undefined);
    },
  });
}

/**
 * Send one request and read one response. The client is intentionally dumb: it
 * never retries, so a caller cannot turn a lost reply into a second decision.
 */
export async function callApprovalBroker(
  socketPath: string,
  request: ApprovalBrokerRequest,
  timeoutMs = 15_000,
): Promise<Result<ApprovalBrokerResponse>> {
  return new Promise<Result<ApprovalBrokerResponse>>((resolve) => {
    const socket = createConnection(path.resolve(socketPath));
    let buffer = '';
    let settled = false;
    const finish = (result: Result<ApprovalBrokerResponse>): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish(err(appError('INTERNAL_ERROR', 'The approval broker did not answer in time. Nothing is known about the request.', true)));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      try {
        const parsed = JSON.parse(line) as ApprovalBrokerResponse;
        clearTimeout(timer);
        finish(ok(parsed));
      } catch {
        clearTimeout(timer);
        finish(err(appError('INTERNAL_ERROR', 'The approval broker answered with unreadable output.', true)));
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      finish(err(appError('INTERNAL_ERROR', `The approval broker could not be reached (${error.code ?? error.message}).`, true)));
    });
  });
}
