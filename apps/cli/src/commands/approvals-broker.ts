import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import {
  appError,
  computeApprovalActionFingerprint,
  err,
  evaluateApprovalOperatorSecret,
  isActionFingerprint,
  isApprovalRiskCategory,
  isApprovalTargetState,
  isTraceId,
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
  MAX_APPROVAL_SUMMARY_LENGTH,
  ok,
  parseApprovalOperatorCredential,
  parseApprovalPresentationIntent,
  type ApprovalPresentationChoice,
  type ApprovalPresentationIntent,
  type ApprovalPresentationRequest,
  type ApprovalRiskCategory,
  type ApprovalTargetState,
  type Result,
} from '@unified-mpc/domain';
import { MAX_APPROVAL_TTL_MS, type ApprovalIdentityRefusalReason, type ApprovalRequestService, type CreatedApprovalRequest } from '@unified-mpc/application';
import {
  parseBatchManifest,
  redactApprovalText,
  summarizeBatchChildAction,
  type ApprovalRequestCreationPort,
  type ApprovalExecutionPort,
} from '@unified-mpc/mcp-server';
import type { ApprovalExecutionFailureReason, ApprovalExecutionResult, PolicyRequest } from '@unified-mpc/permissions';
import {
  isUidInGroup,
  loadPeerCredentialReader,
  type ApprovalBrokerPeerCredentialReader,
} from './peercred.js';

/**
 * Local approval broker transport for the #19 prerequisite issue.
 *
 * The broker is the process that owns the approval store and the decision. A
 * caller may ask it to freeze a request, read the pending/history side, or
 * request a broker-dialog-confirmed decision bound to an exact id and
 * fingerprint. This module is the transport half: a Unix socket with a closed
 * operation set and a bounded line. Every accepted socket is attributed to its
 * kernel peer uid/pid through the `peercred.node` N-API shim (`SO_PEERCRED`),
 * read before any request byte is parsed: owner-only mode admits only the broker
 * uid, and `--allow-caller-group` admits the broker uid plus peer uids whose
 * `id -G` account entry lists the broker effective gid. A missing shim or an
 * unreadable peer identity fails closed instead of trusting the caller. The
 * socket directory ownership and mode stay as the outer guard: owner-only by
 * default (`0700` directory, `0600` socket), or shared with the broker
 * process's effective group when the operator opts in (`0750` directory, `0660`
 * socket) so a separate-uid caller in that group can connect.
 *
 * Deciding is a broker-owned operation, not a caller-owned one. A `decide`
 * request names only the exact `approvalId`, `actionFingerprint` and requested
 * decision; the broker resolves the stored record, verifies the operator secret
 * against the credential stored in its own data directory, presents the
 * presentation it renders from that record in a broker-injected decision dialog,
 * and only after that dialog confirms does it write the decision bound to the
 * same exact id and fingerprint. A caller cannot supply the displayed
 * summary/action text, a display or session variable, a credential path, or the
 * operator secret itself: the parser refuses any other field, the secret prompt
 * and dialog ports run in the broker process environment, and the stored
 * credential never leaves this process. No `spend` or `execute` operation
 * exists, and error text never echoes the frozen action or the credential.
 *
 * What this does not yet include: the installed Linux service has no desktop
 * session of its own. The installer can load an allowlisted operator session
 * environment (`UNIFIED_MPC_BROKER_SESSION_ENV_FILE`), and the unit exposes
 * the host X11 socket; without that configured session and display access its
 * secret prompt and decision dialog stay unavailable and `decide` refuses. A
 * broker missing the credential, the secret prompt port, or the dialog port
 * refuses accordingly.
 *
 * What this cannot prove on its own: that a same-uid caller is a different
 * principal. Here both ends are the same uid by construction, so the tests
 * below pin the transport shape, the operation allowlist, the line cap and the
 * injected peer-attribution decisions. The multi-uid separation is a property
 * of the installed service (socket group + directory ownership), not of this
 * file.
 */

/** Version 2 dropped caller-supplied create summaries; version 3 added `consume`; version 4 added target-state binding; version 5 adds optional trace correlation; older/newer requests are refused as `unsupported-version`. */
export const APPROVAL_BROKER_PROTOCOL_VERSION = 5;
/** One request line; larger input is refused instead of buffered. */
export const APPROVAL_BROKER_MAX_REQUEST_BYTES = 64 * 1024;
/** Default deadline when the caller does not supply one: 15 minutes, the CLI inbox convention. */
export const APPROVAL_BROKER_DEFAULT_TTL_MS = 15 * 60 * 1000;
/** The secret prompt and the native decision dialog may each stay open 5 minutes; allow both plus overhead. */
export const APPROVAL_BROKER_DECISION_TIMEOUT_MS = 11 * 60 * 1000;
export const APPROVAL_BROKER_SOCKET_MODE = 0o600;
export const APPROVAL_BROKER_DIRECTORY_MODE = 0o700;
/** Socket mode when the broker shares the socket with its effective group. */
export const APPROVAL_BROKER_GROUP_SOCKET_MODE = 0o660;
/** Directory mode when the broker shares the socket with its effective group. */
export const APPROVAL_BROKER_GROUP_DIRECTORY_MODE = 0o750;

export type ApprovalBrokerRefusalReason =
  | 'malformed-request'
  | 'unsupported-version'
  | 'unknown-operation'
  /**
   * The store would not record the request. `requestApproval` collapses a
   * rejected deadline, a canonicalisation failure of the action or the scope, a
   * `createPending` that returned false and a thrown write into one `null`, so
   * this says only "nothing was stored"; retrying helps only when the cause was
   * the write.
   */
  | 'create-refused'
  | 'store-failed'
  | 'not-found'
  | 'fingerprint-mismatch'
  | 'target-drift'
  | 'not-pending'
  | 'expired'
  | 'not-approved'
  | 'principal-mismatch'
  | 'action-mismatch'
  | 'resource-mismatch'
  | 'workspace-mismatch'
  | 'goal-mismatch'
  | 'generation-mismatch'
  | 'credential-missing'
  | 'credential-mismatch'
  | 'credential-unusable'
  | 'credential-unavailable'
  | 'dialog-declined'
  | 'dialog-unavailable'
  /**
   * The kernel-attested peer uid of this connection is not the broker uid and,
   * with caller group access, is not a member of the broker's effective group.
   * Refused before any request byte is parsed.
   */
  | 'peer-refused';

export interface ApprovalBrokerCreateRequest {
  readonly op: 'create';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly traceId?: string;
  readonly category: ApprovalRiskCategory;
  readonly frozenAction: unknown;
  readonly scope: unknown;
  readonly targetStateRequired: boolean;
  readonly targetState?: ApprovalTargetState;
  readonly ttlMs?: number;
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

export interface ApprovalBrokerDecideRequest {
  readonly op: 'decide';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly decision: 'approve' | 'deny';
}

export interface ApprovalBrokerConsumeRequest {
  readonly op: 'consume';
  readonly version: typeof APPROVAL_BROKER_PROTOCOL_VERSION;
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly attempt: PolicyRequest;
  readonly targetState?: ApprovalTargetState;
}

export type ApprovalBrokerRequest =
  | ApprovalBrokerCreateRequest
  | ApprovalBrokerListPendingRequest
  | ApprovalBrokerHistoryRequest
  | ApprovalBrokerDecideRequest
  | ApprovalBrokerConsumeRequest;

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
  | { readonly ok: true; readonly op: 'listPending'; readonly pending: readonly ApprovalBrokerPendingRow[] }
  | { readonly ok: true; readonly op: 'history'; readonly history: readonly ApprovalBrokerHistoryRow[] }
  | { readonly ok: true; readonly op: 'decide'; readonly approvalId: string; readonly state: 'approved' | 'denied' }
  | { readonly ok: true; readonly op: 'consume' }
  | { readonly ok: false; readonly reason: ApprovalBrokerRefusalReason };

export interface ApprovalBrokerDecisionPreview {
  readonly approvalId: string;
  readonly workspaceId: string;
  readonly actionFingerprint: string;
  /** Structured presentation fields rendered by the broker from the stored record; no frozen action, fingerprint or scope. */
  readonly presentationRequest: ApprovalPresentationRequest;
  /** Bounded creation trace id carried to broker-owned operator surfaces (#136). */
  readonly traceId?: string;
}

/**
 * Intent-adapter input (#19 slice 43/2): only the structured presentation
 * fields plus the choices the broker allows. It carries no workspace, frozen
 * action, fingerprint, credential, display or store path, so a presentation
 * adapter cannot select those or alter the recorded authority.
 */
export interface ApprovalBrokerDecisionDialogInput {
  readonly request: ApprovalPresentationRequest;
  readonly choices: readonly ApprovalPresentationChoice[];
}

export type ApprovalBrokerDecisionDialogResult = ApprovalPresentationIntent;
export interface ApprovalBrokerDecisionDialogOptions {
  /** Bounded creation trace id for native dialog correlation (#136). */
  readonly traceId?: string;
}
export type ApprovalBrokerDecisionDialog = (
  input: ApprovalBrokerDecisionDialogInput,
  options?: ApprovalBrokerDecisionDialogOptions,
) => Promise<ApprovalBrokerDecisionDialogResult>;

export interface ApprovalBrokerOperatorSecretPromptInput {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly actionFingerprint: string;
  readonly decision: 'approve' | 'deny';
}

export interface ApprovalBrokerOperatorSecretPromptOptions {
  /** Bounded creation trace id for native prompt correlation (#136). */
  readonly traceId?: string;
}

/** Returns the operator secret typed at the broker-owned prompt, or `null` when unavailable/cancelled. */
export type ApprovalBrokerOperatorSecretPrompt = (
  input: ApprovalBrokerOperatorSecretPromptInput,
  options?: ApprovalBrokerOperatorSecretPromptOptions,
) => Promise<string | null>;

const unavailableDecisionDialog: ApprovalBrokerDecisionDialog = async (input) => ({
  requestId: input.request.requestId,
  intent: 'unavailable',
});
const unavailableOperatorSecretPrompt: ApprovalBrokerOperatorSecretPrompt = async () => null;

const APPROVAL_BROKER_DECIDE_KEYS: ReadonlySet<string> = new Set([
  'op',
  'version',
  'approvalId',
  'actionFingerprint',
  'decision',
]);

const APPROVAL_BROKER_CREATE_KEYS: ReadonlySet<string> = new Set([
  'op',
  'version',
  'workspaceId',
  'goalId',
  'traceId',
  'category',
  'frozenAction',
  'scope',
  'targetStateRequired',
  'targetState',
  'ttlMs',
]);

const APPROVAL_BROKER_CONSUME_KEYS: ReadonlySet<string> = new Set([
  'op',
  'version',
  'approvalId',
  'actionFingerprint',
  'attempt',
  'targetState',
]);

const APPROVAL_BROKER_LIST_PENDING_KEYS: ReadonlySet<string> = new Set([
  'op',
  'version',
  'workspaceId',
]);

const APPROVAL_BROKER_HISTORY_KEYS: ReadonlySet<string> = new Set([
  'op',
  'version',
  'workspaceId',
  'limit',
]);

function summaryField(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x0d || code === 0x09 || code === 0x85 || code === 0x2028 || code === 0x2029) {
      cleaned += ' ';
    } else if (code >= 0x20 && (code < 0x7f || code > 0x9f)) {
      cleaned += char;
    }
  }
  const flat = cleaned.replace(/\s+/gu, ' ').trim();
  if (flat.length === 0) return undefined;
  return Array.from(flat).slice(0, max).join('');
}

function ownSummaryField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && descriptor.enumerable && 'value' in descriptor ? descriptor.value : undefined;
}

function singleLineBrokerText(value: string): string {
  let cleaned = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
      ? ' '
      : char;
  }
  return cleaned.replace(/\s+/gu, ' ').trim();
}

export interface BrokerApprovalSummaries {
  readonly effectSummary: string;
  readonly consequenceSummary: string;
  readonly declineEffect: string;
  readonly blastRadius?: readonly string[];
}

/**
 * Broker-side explanation of one frozen `tool_batch` manifest. Every child is
 * listed in manifest order (top-level calls, then each group flattened in
 * order); the explanation is derived from the frozen manifest alone, never
 * from caller prose, and refuses closed when it cannot fit the record bounds
 * instead of truncating what the human must read.
 */
function buildBrokerBatchApprovalSummaries(frozenAction: unknown): BrokerApprovalSummaries | null {
  const parsed = parseBatchManifest(ownSummaryField(frozenAction, 'input'));
  if (!parsed.ok) return null;
  const ordered = [
    ...parsed.value.calls,
    ...(parsed.value.groups ?? []).flatMap((group) => group.calls),
  ];
  if (ordered.length === 0 || ordered.length > MAX_APPROVAL_BLAST_RADIUS_ENTRIES) return null;

  const toolCounts = new Map<string, number>();
  for (const call of ordered) {
    const tool = singleLineBrokerText(redactApprovalText(call.tool));
    if (tool.length === 0) return null;
    toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1);
  }
  const toolSummary = [...toolCounts.entries()]
    .map(([tool, count]) => count === 1 ? tool : `${tool} x${count}`)
    .join(', ');
  const actionWord = ordered.length === 1 ? 'action' : 'actions';
  const effectSummary = singleLineBrokerText(redactApprovalText(
    `Execute ${ordered.length} exact ${actionWord}: ${toolSummary}`,
  ));
  const consequenceSummary = singleLineBrokerText(redactApprovalText(
    `Exact batch manifest of ${ordered.length} ${actionWord}. Only the exact actions recorded in this manifest are covered; any other action or target is refused.`,
  ));
  const declineEffect = 'If denied, no action in this exact batch manifest will execute; the agent may request a narrower manifest or stop this step.';
  if (effectSummary.length === 0
    || effectSummary.length > MAX_APPROVAL_SUMMARY_LENGTH
    || consequenceSummary.length > MAX_APPROVAL_SUMMARY_LENGTH
    || declineEffect.length > MAX_APPROVAL_SUMMARY_LENGTH) return null;

  const blastRadius: string[] = [];
  for (const call of ordered) {
    const callId = singleLineBrokerText(redactApprovalText(call.id));
    const toolName = singleLineBrokerText(redactApprovalText(call.tool));
    const action = singleLineBrokerText(redactApprovalText(summarizeBatchChildAction(call.tool, call.input)));
    if (callId.length === 0 || toolName.length === 0) return null;
    const entry = `${callId}: ${toolName} — ${action}`;
    if (entry.length > MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH) return null;
    blastRadius.push(entry);
  }
  return { effectSummary, consequenceSummary, declineEffect, blastRadius };
}

/**
 * Presentation text for a broker-created request. The broker owns these
 * strings; the create protocol carries only structured fields, so a caller
 * cannot write the prose a human reads in the decision dialog. Concrete facts
 * the record itself carries (tool, action, target) are named when present;
 * anything else stays explicitly generic rather than guessed. A frozen
 * `tool_batch` manifest derives its exact documentation from that manifest, or
 * refuses closed (`null`) when it cannot be shown within record bounds.
 */
export function buildBrokerApprovalSummaries(input: {
  readonly category: ApprovalRiskCategory;
  readonly frozenAction: unknown;
  readonly scope: unknown;
}): BrokerApprovalSummaries | null {
  if (ownSummaryField(input.frozenAction, 'tool') === 'tool_batch') {
    return buildBrokerBatchApprovalSummaries(input.frozenAction);
  }
  const tool = summaryField(ownSummaryField(input.frozenAction, 'tool'), 120);
  const action = summaryField(ownSummaryField(input.scope, 'action'), 120);
  const resource = summaryField(ownSummaryField(ownSummaryField(input.scope, 'resource'), 'id'), 120);
  const details: string[] = [];
  if (tool !== undefined) details.push(`tool "${tool}"`);
  if (action !== undefined) details.push(`action "${action}"`);
  if (resource !== undefined) details.push(`target "${resource}"`);
  const effectSummary = details.length > 0
    ? `Broker-owned request for a ${input.category} action (${details.join(', ')}). Review the exact frozen action fingerprint and scope before deciding.`
    : `Broker-owned presentation for a ${input.category} request. The broker does not accept caller-written summary text; review the exact frozen action fingerprint and scope before deciding.`;
  return {
    effectSummary,
    consequenceSummary: 'Only the exact frozen action and approved scope recorded with this request are covered; any other action or target is refused.',
    declineEffect: 'The frozen action will not run.',
  };
}

/**
 * The narrow surface the transport needs. The CLI supplies an adapter over
 * `ApprovalRequestService`; tests supply a stub, so the protocol is exercised
 * without a database.
 */
export interface ApprovalBrokerService {
  create(input: {
    readonly workspaceId: string;
    readonly goalId?: string;
    readonly traceId?: string;
    readonly category: ApprovalRiskCategory;
    readonly frozenAction: unknown;
    readonly scope: unknown;
    readonly targetStateRequired: boolean;
    readonly targetState?: ApprovalTargetState;
    readonly ttlMs?: number;
    readonly now: number;
  }): Promise<{ readonly approvalId: string; readonly expiresAt: number } | null>;
  listPending(input: { readonly workspaceId: string; readonly now: number }): Promise<readonly ApprovalBrokerPendingRow[]>;
  history(input: {
    readonly workspaceId: string;
    readonly limit?: number;
    readonly now: number;
  }): Promise<readonly ApprovalBrokerHistoryRow[]>;
  inspectDecision(input: {
    readonly approvalId: string;
    readonly actionFingerprint: string;
    readonly now: number;
  }): Promise<
    | { readonly ok: true; readonly preview: ApprovalBrokerDecisionPreview }
    | { readonly ok: false; readonly reason: ApprovalIdentityRefusalReason }
  >;
  recordDecision(input: {
    readonly approvalId: string;
    readonly actionFingerprint: string;
    readonly decision: 'approve' | 'deny';
    readonly now: number;
  }): Promise<
    | { readonly ok: true; readonly approvalId: string; readonly state: 'approved' | 'denied' }
    | { readonly ok: false; readonly reason: ApprovalIdentityRefusalReason }
  >;
  /**
   * Consume one approved grant by exact fingerprint + attempt scope, once, over
   * the broker-owned store. Returns only `{ ok: true }` or a refusal reason.
   */
  consume(input: {
    readonly approvalId: string;
    readonly actionFingerprint: string;
    readonly attempt: PolicyRequest;
    readonly targetState?: ApprovalTargetState;
    readonly now: number;
  }): Promise<ApprovalExecutionResult>;
  /**
   * Serialized operator credential from the broker-owned store, or `null` when
   * nothing usable is enrolled. Never sent over the socket.
   */
  operatorCredential(): string | null;
}

export interface ApprovalBrokerServiceAdapterOptions {
  /** Lazily resolves the CLI approval service over the shared workspace store. */
  readonly getApprovalService: () => ApprovalRequestService;
  /** Serialized operator credential from the broker-owned store, or `null`. */
  readonly operatorCredential: () => string | null;
}

/**
 * The CLI's adapter over `ApprovalRequestService`: freezes broker-owned
 * presentation on create, reads the pending/history side, and resolves exact
 * `approvalId` + `actionFingerprint` decisions.
 */
export function createApprovalBrokerService(options: ApprovalBrokerServiceAdapterOptions): ApprovalBrokerService {
  const { getApprovalService, operatorCredential } = options;
  const service: ApprovalBrokerService = {
    create: async (request) => {
      const ttlMs = request.ttlMs ?? APPROVAL_BROKER_DEFAULT_TTL_MS;
      const summaries = buildBrokerApprovalSummaries({
        category: request.category,
        frozenAction: request.frozenAction,
        scope: request.scope,
      });
      if (summaries === null) return null;
      const record = await getApprovalService().requestApproval({
        id: randomUUID(),
        workspaceId: request.workspaceId,
        ...(request.goalId === undefined ? {} : { goalId: request.goalId }),
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
        category: request.category,
        frozenAction: request.frozenAction,
        // The policy scope is revalidated at spend time (`isWithinApprovedScope`)
        // and never trusted at creation, so the transport does not narrow it.
        scope: request.scope as PolicyRequest,
        targetStateRequired: request.targetStateRequired,
        ...(request.targetState === undefined ? {} : { targetState: request.targetState }),
        ...summaries,
        now: request.now,
        ttlMs,
      });
      if (record === null || record === undefined) return null;
      return { approvalId: record.approvalId, expiresAt: request.now + ttlMs };
    },
    listPending: async (request) => {
      const listed = await getApprovalService().listPendingRequests({
        workspaceId: request.workspaceId,
        now: request.now,
      });
      if (!listed.ok) throw new Error('approval inbox unavailable');
      return listed.requests.map((row) => ({
        requestId: row.requestId,
        expiresAt: row.expiresAt,
        summary: row.summary,
      }));
    },
    history: async (request) => {
      const listed = await getApprovalService().listApprovalHistory({
        workspaceId: request.workspaceId,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        now: request.now,
      });
      if (!listed.ok) throw new Error('approval history unavailable');
      return listed.rows.map((row) => ({
        requestId: row.requestId,
        state: row.state,
        category: row.category,
        effectSummary: row.effectSummary,
        createdAt: row.createdAt,
        decidedAt: row.decidedAt,
        consumedAt: row.consumedAt,
      }));
    },
    inspectDecision: async (request) => {
      const described = await getApprovalService().describeApprovalDecision({
        approvalId: request.approvalId,
        actionFingerprint: request.actionFingerprint,
        now: request.now,
      });
      if (!described.ok) return { ok: false, reason: described.reason };
      return {
        ok: true,
        preview: {
          approvalId: described.description.requestId,
          workspaceId: described.description.workspaceId,
          actionFingerprint: described.description.actionFingerprint,
          presentationRequest: described.description.presentationRequest,
          ...(described.description.traceId === undefined ? {} : { traceId: described.description.traceId }),
        },
      };
    },
    recordDecision: async (request) => {
      const decided = await getApprovalService().decideApprovalByIdentity({
        approvalId: request.approvalId,
        actionFingerprint: request.actionFingerprint,
        decision: request.decision,
        now: request.now,
      });
      if (!decided.ok) return { ok: false, reason: decided.reason };
      return { ok: true, approvalId: decided.requestId, state: decided.state };
    },
    consume: async (request) => {
      try {
        return await getApprovalService().consumeApprovedByFingerprint({
          approvalId: request.approvalId,
          actionFingerprint: request.actionFingerprint,
          attempt: request.attempt,
          ...(request.targetState === undefined ? {} : { targetState: request.targetState }),
          now: request.now,
        });
      } catch {
        return { ok: false, reason: 'store-failed' };
      }
    },
    operatorCredential,
  };
  return service;
}

export interface ApprovalBrokerServerOptions {
  readonly socketPath: string;
  readonly service: ApprovalBrokerService;
  /** Clock seam; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Opt in to sharing the socket with the broker process's effective group
   * (`approvals broker --allow-caller-group`): the directory must be `0750` and
   * the socket `0660`, both owned by the broker uid and effective gid. Off by
   * default, when the directory is `0700` and the socket `0600`.
   */
  readonly callerGroupAccess?: boolean;
  /**
   * Broker-owned confirmation dialog for `decide`. Absent or throwing refuses
   * as `dialog-unavailable`; the caller cannot choose or override this path.
   */
  readonly decisionDialog?: ApprovalBrokerDecisionDialog;
  /**
   * Broker-owned secret prompt for `decide`. Absent, throwing, or returning
   * `null` refuses as `credential-unavailable`; the caller cannot supply the
   * secret through the protocol.
   */
  readonly operatorSecretPrompt?: ApprovalBrokerOperatorSecretPrompt;
  /**
   * Kernel peer credential reader for accepted sockets. Absent loads the
   * `peercred.node` N-API shim; `null` means "no reader available" and start
   * fails closed. Tests inject a reader to simulate another uid.
   */
  readonly peerCredentialReader?: ApprovalBrokerPeerCredentialReader | null;
  /** Test seam for the account-database group check; defaults to `id -G`. */
  readonly peerUidInGroup?: (uid: number, gid: number) => Promise<boolean>;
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
  | { readonly ok: false; readonly reason: 'malformed-request' | 'unsupported-version' | 'unknown-operation' };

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
    return { ok: false, reason: 'unsupported-version' };
  }
  const op = record.op;
  if (op === 'create') {
    if (Object.keys(record).some((key) => !APPROVAL_BROKER_CREATE_KEYS.has(key))) {
      return { ok: false, reason: 'malformed-request' };
    }
    const workspaceId = boundedString(record.workspaceId, 128);
    const goalId = record.goalId === undefined ? undefined : boundedString(record.goalId, 128);
    const traceId = record.traceId === undefined ? undefined : isTraceId(record.traceId) ? record.traceId : undefined;
    const category = isApprovalRiskCategory(record.category) ? record.category : undefined;
    const targetStateRequired = typeof record.targetStateRequired === 'boolean' ? record.targetStateRequired : undefined;
    const targetState = record.targetState;
    const targetStateValid = targetState === undefined
      ? targetStateRequired === false
      : isApprovalTargetState(targetState) && targetStateRequired === true;
    const ttlMs = record.ttlMs;
    if (workspaceId === undefined
      || (record.goalId !== undefined && goalId === undefined)
      || (record.traceId !== undefined && traceId === undefined)
      || category === undefined
      || targetStateRequired === undefined
      || !targetStateValid
      || (ttlMs !== undefined
        && (!Number.isSafeInteger(ttlMs) || (ttlMs as number) <= 0 || (ttlMs as number) > MAX_APPROVAL_TTL_MS))) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId,
        ...(goalId === undefined ? {} : { goalId }),
        ...(traceId === undefined ? {} : { traceId }),
        category,
        frozenAction: record.frozenAction,
        scope: record.scope,
        targetStateRequired,
        ...(targetState === undefined ? {} : { targetState: targetState as ApprovalTargetState }),
        ...(ttlMs === undefined ? {} : { ttlMs: ttlMs as number }),
      },
    };
  }
  if (op === 'decide') {
    // Strict key allowlist: a caller cannot smuggle a display/session/env field,
    // a credential path, or caller-supplied summary/action text into the dialog.
    if (Object.keys(record).some((key) => !APPROVAL_BROKER_DECIDE_KEYS.has(key))) {
      return { ok: false, reason: 'malformed-request' };
    }
    const approvalId = boundedString(record.approvalId, 128);
    const actionFingerprint = isActionFingerprint(record.actionFingerprint) ? record.actionFingerprint : undefined;
    const decision = record.decision === 'approve' || record.decision === 'deny' ? record.decision : undefined;
    if (approvalId === undefined || actionFingerprint === undefined || decision === undefined) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'decide',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint,
        decision,
      },
    };
  }
  if (op === 'consume') {
    // Strict allowlist: the consume path carries no frozen action, scope,
    // summary, credential or decision field — only the exact identity + the
    // caller's attempt scope, which the broker validates, never trusts.
    if (Object.keys(record).some((key) => !APPROVAL_BROKER_CONSUME_KEYS.has(key))) {
      return { ok: false, reason: 'malformed-request' };
    }
    const approvalId = boundedString(record.approvalId, 128);
    const actionFingerprint = isActionFingerprint(record.actionFingerprint) ? record.actionFingerprint : undefined;
    const attempt = record.attempt;
    const targetState = record.targetState;
    if (approvalId === undefined
      || actionFingerprint === undefined
      || attempt === null || typeof attempt !== 'object' || Array.isArray(attempt)
      || (targetState !== undefined && !isApprovalTargetState(targetState))) {
      return { ok: false, reason: 'malformed-request' };
    }
    return {
      ok: true,
      value: {
        op: 'consume',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint,
        attempt: attempt as PolicyRequest,
        ...(targetState === undefined ? {} : { targetState: targetState as ApprovalTargetState }),
      },
    };
  }
  if (op === 'listPending' || op === 'history') {
    const allowedKeys = op === 'listPending' ? APPROVAL_BROKER_LIST_PENDING_KEYS : APPROVAL_BROKER_HISTORY_KEYS;
    if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
      return { ok: false, reason: 'malformed-request' };
    }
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

function isCreateScopeCoherent(scope: unknown, workspaceId: string, goalId: string | undefined): boolean {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return false;
  const context = (scope as { readonly context?: unknown }).context;
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return false;
  const scopeContext = context as { readonly workspaceId?: unknown; readonly goalId?: unknown };
  return scopeContext.workspaceId === workspaceId && scopeContext.goalId === goalId;
}

async function handleRequest(
  request: ApprovalBrokerRequest,
  service: ApprovalBrokerService,
  initialNow: number,
  clock: () => number,
  decisionDialog: ApprovalBrokerDecisionDialog,
  operatorSecretPrompt: ApprovalBrokerOperatorSecretPrompt,
): Promise<ApprovalBrokerResponse> {
  const now = initialNow;
  try {
    if (request.op === 'decide') {
      const inspected = await service.inspectDecision({
        approvalId: request.approvalId,
        actionFingerprint: request.actionFingerprint,
        now,
      });
      if (!inspected.ok) return { ok: false, reason: inspected.reason };
      // Identity is verified first so a wrong or dead request does not prompt
      // the operator or reveal anything through the credential dialog.
      const credential = parseApprovalOperatorCredential(service.operatorCredential());
      if (credential === null) return { ok: false, reason: 'credential-missing' };
      const traceOptions = inspected.preview.traceId === undefined
        ? {}
        : { traceId: inspected.preview.traceId };
      let secret: string | null;
      try {
        secret = await operatorSecretPrompt({
          workspaceId: inspected.preview.workspaceId,
          approvalId: inspected.preview.approvalId,
          actionFingerprint: inspected.preview.actionFingerprint,
          decision: request.decision,
        }, traceOptions);
      } catch {
        secret = null;
      }
      if (secret === null) return { ok: false, reason: 'credential-unavailable' };
      const evaluation = evaluateApprovalOperatorSecret(secret, credential);
      if (evaluation === 'unusable') return { ok: false, reason: 'credential-unusable' };
      if (evaluation !== 'match') return { ok: false, reason: 'credential-mismatch' };
      let outcome: unknown;
      try {
        outcome = await decisionDialog({
          request: inspected.preview.presentationRequest,
          choices: [request.decision],
        }, traceOptions);
      } catch {
        outcome = null;
      }
      const parsedIntent = parseApprovalPresentationIntent(outcome, inspected.preview.approvalId);
      if (parsedIntent === null || parsedIntent.intent === 'unavailable') {
        return { ok: false, reason: 'dialog-unavailable' };
      }
      if (parsedIntent.intent !== request.decision) {
        return { ok: false, reason: 'dialog-declined' };
      }
      // Bound to the exact id + fingerprint the dialog displayed. The clock is
      // sampled again after the dialog so a row that expired while the operator
      // was reading refuses instead of being decided under the pre-dialog time.
      const decided = await service.recordDecision({
        approvalId: inspected.preview.approvalId,
        actionFingerprint: inspected.preview.actionFingerprint,
        decision: request.decision,
        now: clock(),
      });
      if (!decided.ok) return { ok: false, reason: decided.reason };
      return { ok: true, op: 'decide', approvalId: decided.approvalId, state: decided.state };
    }
    if (request.op === 'consume') {
      const consumed = await service.consume({
        approvalId: request.approvalId,
        actionFingerprint: request.actionFingerprint,
        attempt: request.attempt,
        ...(request.targetState === undefined ? {} : { targetState: request.targetState }),
        now,
      });
      return consumed.ok ? { ok: true, op: 'consume' } : { ok: false, reason: consumed.reason };
    }
    if (request.op === 'create') {
      if (!isCreateScopeCoherent(request.scope, request.workspaceId, request.goalId)) {
        return { ok: false, reason: 'malformed-request' };
      }
      const created = await service.create({ ...request, now });
      return created === null
        ? { ok: false, reason: 'create-refused' }
        : { ok: true, op: 'create', approvalId: created.approvalId, expiresAt: created.expiresAt };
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
  now: number | (() => number),
  decisionDialog: ApprovalBrokerDecisionDialog = unavailableDecisionDialog,
  operatorSecretPrompt: ApprovalBrokerOperatorSecretPrompt = unavailableOperatorSecretPrompt,
): Promise<ApprovalBrokerResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'malformed-request' };
  }
  const request = parseApprovalBrokerRequest(parsed);
  if (!request.ok) return { ok: false, reason: request.reason };
  const clock: () => number = typeof now === 'function' ? now : (): number => now;
  return handleRequest(request.value, service, clock(), clock, decisionDialog, operatorSecretPrompt);
}

/**
 * Start the broker on `socketPath`. Fails closed before listening: a directory
 * that is not ours or has the wrong permissions, and a socket path occupied by
 * something that is not a socket, both refuse instead of being overwritten.
 */
export async function startApprovalBrokerServer(
  options: ApprovalBrokerServerOptions,
): Promise<Result<ApprovalBrokerServerHandle>> {
  if (!path.isAbsolute(options.socketPath)) {
    // A relative socket would land wherever the broker happened to be started,
    // so the directory checks below would describe the wrong place.
    return err(appError('INVALID_INPUT', `Approval broker socket path ${options.socketPath} is not absolute. Nothing was started.`));
  }
  const socketPath = options.socketPath;
  const directory = path.dirname(socketPath);
  const groupAccess = options.callerGroupAccess === true;
  const socketMode = groupAccess ? APPROVAL_BROKER_GROUP_SOCKET_MODE : APPROVAL_BROKER_SOCKET_MODE;
  const directoryMode = groupAccess ? APPROVAL_BROKER_GROUP_DIRECTORY_MODE : APPROVAL_BROKER_DIRECTORY_MODE;
  const now = options.now ?? Date.now;
  const decisionDialog = options.decisionDialog ?? unavailableDecisionDialog;
  const operatorSecretPrompt = options.operatorSecretPrompt ?? unavailableOperatorSecretPrompt;
  const uid = process.getuid?.();
  const egid = process.getegid?.();
  if (groupAccess && (uid === undefined || egid === undefined)) {
    return err(appError('INVALID_INPUT', 'Approval broker group access is unavailable on this platform. Nothing was started.'));
  }
  const peerReader: ApprovalBrokerPeerCredentialReader | null = options.peerCredentialReader === undefined
    ? loadPeerCredentialReader()
    : options.peerCredentialReader;
  if (peerReader === null || uid === undefined) {
    return err(appError('INVALID_INPUT', 'Approval broker cannot read kernel peer credentials (the peercred native shim is missing; rebuild the CLI with scripts/build-cli-native-addon.mjs). Nothing was started.'));
  }
  const peerUidInGroup = options.peerUidInGroup ?? isUidInGroup;

  try {
    let createdDirectory = false;
    try {
      await lstat(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      createdDirectory = true;
    }
    await mkdir(directory, { recursive: true, mode: directoryMode });
    // `mkdir` mode is filtered by the process umask. Only the directory this
    // start created is corrected; an existing directory is checked as found so
    // an insecure one is refused rather than silently tightened.
    if (createdDirectory) await chmod(directory, directoryMode);
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory()) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is not a directory. Nothing was started.`));
    }
    if (uid !== undefined && directoryStat.uid !== uid) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is owned by uid ${directoryStat.uid}, not this process. Nothing was started.`));
    }
    if ((directoryStat.mode & 0o007) !== 0) {
      return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is accessible to other users (mode ${(directoryStat.mode & 0o777).toString(8)}). Nothing was started.`));
    }
    if (groupAccess) {
      if (directoryStat.gid !== egid) {
        return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} is owned by group ${directoryStat.gid}, not this process's effective group ${egid}. Nothing was started.`));
      }
      if ((directoryStat.mode & 0o7777) !== directoryMode) {
        return err(appError('INVALID_INPUT', `Approval broker socket directory ${directory} must be mode ${directoryMode.toString(8)} when caller group access is allowed (found ${(directoryStat.mode & 0o7777).toString(8)}). Nothing was started.`));
      }
    } else if ((directoryStat.mode & 0o077) !== 0) {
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

  const peers = new Set<Socket>();
  const serveConnection = (socket: Socket): void => {
    let buffer = '';
    // Bytes, not UTF-16 code units: `setEncoding('utf8')` hands over decoded
    // strings, so `buffer.length` would let 3-byte text through at three times
    // the documented cap. The decoder only emits whole sequences, so summing
    // each chunk's byte length counts the same bytes the peer sent.
    let bufferedBytes = 0;
    // One line at a time, in arrival order: a pipelined caller must not see the
    // second answer before the first.
    let queue: Promise<unknown> = Promise.resolve();
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      bufferedBytes += Buffer.byteLength(chunk, 'utf8');
      // The cap is per line, so the complete lines in this read are taken out
      // before it is checked: a caller pipelining many small lines past 64 KiB
      // of burst traffic is answered, not refused. Only the unfinished tail
      // still counts as buffered once the drain ends.
      const lines: string[] = [];
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        const lineBytes = Buffer.byteLength(line, 'utf8');
        // Stop before an oversized line so the check below still sees it: it
        // keeps `bufferedBytes` over the cap and is refused there.
        if (lineBytes > APPROVAL_BROKER_MAX_REQUEST_BYTES) break;
        bufferedBytes -= lineBytes + 1;
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) lines.push(line);
        newline = buffer.indexOf('\n');
      }
      if (bufferedBytes > APPROVAL_BROKER_MAX_REQUEST_BYTES) {
        socket.end(`${JSON.stringify({ ok: false, reason: 'malformed-request' })}\n`);
        buffer = '';
        bufferedBytes = 0;
        return;
      }
      for (const line of lines) {
        queue = queue.then(() => answerApprovalBrokerLine(line, options.service, now, decisionDialog, operatorSecretPrompt)).then((response) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
        });
      }
    });
    // A peer that only half-writes must not keep the broker's buffer alive.
    socket.on('error', () => socket.destroy());
  };
  const peerAllowed = async (peerUid: number): Promise<boolean> => {
    if (peerUid === uid) return true;
    if (!groupAccess || egid === undefined) return false;
    try {
      return await peerUidInGroup(peerUid, egid);
    } catch {
      return false;
    }
  };
  const server: Server = createServer((socket: Socket) => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
    socket.on('error', () => socket.destroy());
    // Kernel-attested peer identity, read on the accepted fd before any request
    // bytes are parsed. A caller-supplied name or environment value is never
    // consulted. Group membership was already enforced by the kernel at connect
    // (socket 0660); this check refuses a uid the group database does not list
    // and gives the broker the peer uid/pid to attribute the connection.
    const fd = (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
    const peer = typeof fd === 'number' ? peerReader(fd) : null;
    void (async (): Promise<void> => {
      if (peer === null || !(await peerAllowed(peer.uid))) {
        if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, reason: 'peer-refused' })}\n`);
        return;
      }
      if (socket.destroyed) return;
      serveConnection(socket);
    })();
  });

  const listening = await new Promise<Result<undefined>>((resolve) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      resolve(err(appError('INTERNAL_ERROR', `Approval broker could not listen on ${socketPath} (${error.code ?? error.message}). Nothing was started.`, true)));
    });
    server.listen(socketPath, () => resolve(ok(undefined)));
  });
  if (!listening.ok) return listening;

  const closeServer = async (): Promise<void> => {
    // `close()` waits for open connections: an idle peer would hang Ctrl-C.
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(socketPath).catch(() => undefined);
  };

  try {
    await chmod(socketPath, socketMode);
    if (groupAccess) {
      const socketStat = await lstat(socketPath);
      if (!socketStat.isSocket() || socketStat.uid !== uid || socketStat.gid !== egid) {
        await closeServer();
        return err(appError('INVALID_INPUT', `Approval broker socket ${socketPath} was not created for uid ${uid} and effective group ${egid}. Nothing was started.`));
      }
    }
  } catch (error) {
    await closeServer();
    return err(appError('INTERNAL_ERROR', `Approval broker could not restrict ${socketPath} to mode ${socketMode.toString(8)} (${error instanceof Error ? error.message : String(error)}). Nothing was started.`, true));
  }

  return ok({
    socketPath,
    close: closeServer,
  });
}

const APPROVAL_BROKER_REFUSAL_REASONS: ReadonlySet<string> = new Set<ApprovalBrokerRefusalReason>([
  'malformed-request',
  'unsupported-version',
  'unknown-operation',
  'create-refused',
  'store-failed',
  'not-found',
  'fingerprint-mismatch',
  'target-drift',
  'not-pending',
  'expired',
  'not-approved',
  'principal-mismatch',
  'action-mismatch',
  'resource-mismatch',
  'workspace-mismatch',
  'goal-mismatch',
  'generation-mismatch',
  'credential-missing',
  'credential-mismatch',
  'credential-unusable',
  'credential-unavailable',
  'dialog-declined',
  'dialog-unavailable',
  'peer-refused',
]);

function isBrokerRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidBrokerResponse(): Result<ApprovalBrokerResponse> {
  return err(appError('INTERNAL_ERROR', 'The approval broker answered with a response this client does not understand.', true));
}

function isBrokerId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Broker-backed create-side port. The ToolRegistry creation seam receives a
 * frozen action, scope and TTL; the broker owns the id and the presentation
 * summaries, so only protocol fields are sent. The returned fingerprint is
 * derived locally from the same frozen action the caller retries at spend time.
 */
export function createApprovalBrokerCreationPort(socketPath: string): ApprovalRequestCreationPort {
  return {
    requestApproval: async (input): Promise<CreatedApprovalRequest | null> => {
      let actionFingerprint: string;
      try {
        actionFingerprint = computeApprovalActionFingerprint(input.frozenAction);
      } catch {
        return null;
      }
      if (input.traceId !== undefined && !isTraceId(input.traceId)) return null;
      const response = await callApprovalBroker(socketPath, {
        op: 'create',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        workspaceId: input.workspaceId,
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
        category: input.category,
        frozenAction: input.frozenAction,
        scope: input.scope,
        targetStateRequired: input.targetStateRequired ?? false,
        ...(input.targetState === undefined ? {} : { targetState: input.targetState }),
        ttlMs: input.ttlMs,
      });
      if (!response.ok || !response.value.ok || response.value.op !== 'create') return null;
      return { approvalId: response.value.approvalId, actionFingerprint };
    },
  };
}

const BROKER_CONSUME_REASONS: Readonly<Record<string, ApprovalExecutionFailureReason>> = {
  'malformed-request': 'malformed-request',
  'not-found': 'not-found',
  'fingerprint-mismatch': 'fingerprint-mismatch',
  'target-drift': 'target-drift',
  'not-approved': 'not-approved',
  'store-failed': 'store-failed',
  'principal-mismatch': 'principal-mismatch',
  'action-mismatch': 'action-mismatch',
  'resource-mismatch': 'resource-mismatch',
  'workspace-mismatch': 'workspace-mismatch',
  'goal-mismatch': 'goal-mismatch',
  'generation-mismatch': 'generation-mismatch',
};

export interface ApprovalBrokerExecutionPortOptions {
  readonly socketPath: string;
  /**
   * Caller-owned goal liveness port (#19 §13). The broker has no goal state, so
   * the runtime that owns the goal runs this fence before asking the broker to
   * consume. A throwing read refuses as `store-failed`.
   */
  readonly goalLiveness?: {
    isGoalLive(workspaceId: string, goalId: string): Promise<boolean>;
  };
}

/**
 * Broker-backed execution port (#19 slice 37). Computes the exact fingerprint
 * locally, runs the goal-liveness fence before any socket write, asks the
 * broker to consume the grant once and maps the reply to the port's failure
 * union. The frozen action never crosses the socket; the trusted runtime keeps
 * executing it after `{ ok: true }`.
 */
export function createApprovalBrokerExecutionPort(
  options: ApprovalBrokerExecutionPortOptions,
): ApprovalExecutionPort {
  const { socketPath, goalLiveness } = options;
  return {
    executeApproved: async (approvalId, frozenAction, attempt, _now, targetState): Promise<ApprovalExecutionResult> => {
      let actionFingerprint: string;
      try {
        actionFingerprint = computeApprovalActionFingerprint(frozenAction);
      } catch {
        return { ok: false, reason: 'malformed-request' };
      }
      const context = attempt !== null && typeof attempt === 'object' && !Array.isArray(attempt)
        ? (attempt as { readonly context?: unknown }).context
        : undefined;
      const goalContext = context !== null && typeof context === 'object' && !Array.isArray(context)
        ? context as { readonly workspaceId?: unknown; readonly goalId?: unknown }
        : undefined;
      if (goalLiveness !== undefined
        && typeof goalContext?.goalId === 'string' && goalContext.goalId.length > 0
        && typeof goalContext.workspaceId === 'string' && goalContext.workspaceId.length > 0) {
        let live: boolean;
        try {
          live = (await goalLiveness.isGoalLive(goalContext.workspaceId, goalContext.goalId)) === true;
        } catch {
          return { ok: false, reason: 'store-failed' };
        }
        if (!live) return { ok: false, reason: 'not-approved' };
      }
      const response = await callApprovalBroker(socketPath, {
        op: 'consume',
        version: APPROVAL_BROKER_PROTOCOL_VERSION,
        approvalId,
        actionFingerprint,
        attempt,
        ...(targetState === undefined ? {} : { targetState }),
      });
      if (!response.ok) return { ok: false, reason: 'store-failed' };
      if (!response.value.ok) {
        const reason = BROKER_CONSUME_REASONS[response.value.reason];
        if (reason === undefined) return { ok: false, reason: 'store-failed' };
        // The broker only reports `target-drift` after atomically invalidating
        // the approved row; a racing spender returns `not-approved` instead.
        return reason === 'target-drift'
          ? { ok: false, reason: 'target-drift', invalidated: true }
          : { ok: false, reason };
      }
      if (response.value.op !== 'consume') return { ok: false, reason: 'store-failed' };
      return { ok: true };
    },
  };
}

/**
 * Validate one parsed response against the operation the caller asked for. The
 * broker runs under a different uid, so its reply is untrusted input on this
 * side of the socket: a reply for another operation, a missing field or an
 * unknown refusal reason is refused instead of handed to the caller as
 * authoritative. Responses carry no version field; unknown extra keys are
 * ignored, and a breaking response shape change bumps
 * `APPROVAL_BROKER_PROTOCOL_VERSION` on the request side too.
 */
export function parseApprovalBrokerResponse(
  value: unknown,
  expectedOp: ApprovalBrokerRequest['op'],
  expectedDecision?: { readonly approvalId: string; readonly state: 'approved' | 'denied' },
): Result<ApprovalBrokerResponse> {
  if (!isBrokerRecord(value) || typeof value.ok !== 'boolean') return invalidBrokerResponse();
  if (!value.ok) {
    if (typeof value.reason !== 'string' || !APPROVAL_BROKER_REFUSAL_REASONS.has(value.reason)) return invalidBrokerResponse();
    return ok({ ok: false, reason: value.reason as ApprovalBrokerRefusalReason });
  }
  if (value.op !== expectedOp) return invalidBrokerResponse();
  switch (expectedOp) {
    case 'create':
      if (!isBrokerId(value.approvalId) || !isFiniteNumber(value.expiresAt)) return invalidBrokerResponse();
      return ok({ ok: true, op: 'create', approvalId: value.approvalId, expiresAt: value.expiresAt });
    case 'decide':
      if (!isBrokerId(value.approvalId) || (value.state !== 'approved' && value.state !== 'denied')) return invalidBrokerResponse();
      if (expectedDecision !== undefined
        && (value.approvalId !== expectedDecision.approvalId || value.state !== expectedDecision.state)) {
        return invalidBrokerResponse();
      }
      return ok({ ok: true, op: 'decide', approvalId: value.approvalId, state: value.state });
    case 'consume':
      // The success reply carries no action, scope, summary or credential field.
      return ok({ ok: true, op: 'consume' });
    case 'listPending': {
      if (!Array.isArray(value.pending)) return invalidBrokerResponse();
      const pending: ApprovalBrokerPendingRow[] = [];
      for (const row of value.pending) {
        if (
          !isBrokerRecord(row)
          || !isBrokerId(row.requestId)
          || !isFiniteNumber(row.expiresAt)
          || typeof row.summary !== 'string'
        ) return invalidBrokerResponse();
        pending.push({ requestId: row.requestId, expiresAt: row.expiresAt, summary: row.summary });
      }
      return ok({ ok: true, op: 'listPending', pending });
    }
    case 'history': {
      if (!Array.isArray(value.history)) return invalidBrokerResponse();
      const history: ApprovalBrokerHistoryRow[] = [];
      for (const row of value.history) {
        if (
          !isBrokerRecord(row)
          || !isBrokerId(row.requestId)
          || typeof row.state !== 'string'
          || typeof row.category !== 'string'
          || typeof row.effectSummary !== 'string'
          || !isFiniteNumber(row.createdAt)
          || !(row.decidedAt === null || isFiniteNumber(row.decidedAt))
          || !(row.consumedAt === null || isFiniteNumber(row.consumedAt))
        ) return invalidBrokerResponse();
        history.push({
          requestId: row.requestId,
          state: row.state,
          category: row.category,
          effectSummary: row.effectSummary,
          createdAt: row.createdAt,
          decidedAt: row.decidedAt,
          consumedAt: row.consumedAt,
        });
      }
      return ok({ ok: true, op: 'history', history });
    }
  }
}

/**
 * Send one request and read one response. The client is intentionally dumb: it
 * never retries, so a caller cannot turn a lost reply into a second decision.
 */
export async function callApprovalBroker(
  socketPath: string,
  request: ApprovalBrokerRequest,
  timeoutMs = request.op === 'decide' ? APPROVAL_BROKER_DECISION_TIMEOUT_MS : 15_000,
): Promise<Result<ApprovalBrokerResponse>> {
  if (!path.isAbsolute(socketPath)) {
    return err(appError('INVALID_INPUT', `Approval broker socket path ${socketPath} is not absolute. Nothing was sent.`));
  }
  return new Promise<Result<ApprovalBrokerResponse>>((resolve) => {
    const socket = createConnection(socketPath);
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
        const parsed = JSON.parse(line) as unknown;
        clearTimeout(timer);
        finish(parseApprovalBrokerResponse(
          parsed,
          request.op,
          request.op === 'decide'
            ? { approvalId: request.approvalId, state: request.decision === 'approve' ? 'approved' : 'denied' }
            : undefined,
        ));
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
