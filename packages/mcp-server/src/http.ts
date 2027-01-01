import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import {
  createMcpHandler,
  DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
  hostHeaderValidationResponse,
  isLegacyRequest,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  WebStandardStreamableHTTPServerTransport,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type McpHttpHandler,
  type McpServer,
} from '@modelcontextprotocol/server';
import { createMcpServer, type McpServerOptions } from './server.js';
import { SetOfMarksObservationStore } from './set-of-marks-service.js';
import { actorForRequestScope, createHttpRequestScope, createProtocolHttpRequestScope } from './request-scope.js';
import { ModernTasksProtocol } from './modern-tasks-protocol.js';
import { maybeHandleModernTasksWireRequest, maybeTransformModernTasksWireResponse } from './modern-tasks-wire.js';
import { IncrementalVerifier } from './incremental-verifier.js';
import { RunBudgetGuard } from './run-budget.js';
import { PonytailActivationLedger } from './ponytail-runtime.js';
import { HarnessActivationLedger } from './harness-runtime.js';
import { createOriginPolicy, type OriginPolicy } from './origin-policy.js';
import { BoundedRetentionMap } from './bounded-retention-map.js';
import { APP_NAME, APP_VERSION, type HostProjectionProof } from '@unified-mpc/shared';
import type { McpRuntimeDiagnosticsProvider } from './runtime-diagnostics.js';
import type { McpApplicationServices, McpSessionRecoverySnapshot } from './tools/tool-types.js';

export const MAX_MCP_HTTP_BODY_BYTES = 1_048_576;
export const UNIFIED_MPC_MCP_IDENTITY_PATH = '/_unified-mpc/identity';
export const UNIFIED_MPC_RUNTIME_DIAGNOSTICS_PATH = '/_unified-mpc/runtime-diagnostics';
export const DEFAULT_LEGACY_SESSION_TTL_MS = 60 * 60_000;
export const LEGACY_SESSION_EVICTION_REASONS = ['idle_ttl', 'lru_capacity', 'client_delete', 'transport_close', 'backend_shutdown', 'protocol_error'] as const;
export type LegacySessionEvictionReason = typeof LEGACY_SESSION_EVICTION_REASONS[number];
export interface LegacySessionEvictionEvent {
  readonly sessionId: string;
  readonly reason: LegacySessionEvictionReason;
}
const DEFAULT_MAX_LEGACY_SESSIONS = 64;
/** How long an evicted session id may still be revived into a fresh transport session (#174 phase 3). */
export const DEFAULT_LEGACY_SESSION_REVIVE_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_REVIVABLE_SESSIONS = 64;

/**
 * Only an eviction the client did not ask for leaves a revivable id behind
 * (#174 phase 3): a corrupt session must never be silently replaced, and a
 * deliberate `DELETE` must stay closed instead of answering a later request.
 */
export function isRevivableEviction(reason: LegacySessionEvictionReason): boolean {
  return reason !== 'protocol_error' && reason !== 'client_delete';
}

export interface UnifiedBuildProvenance {
  readonly version: string;
  readonly buildVersion: string;
  readonly buildCommit: string;
  readonly buildShortCommit: string;
  readonly buildTime: string;
  readonly buildDirty: boolean;
}

export interface UnifiedRuntimeAdmissionIdentity {
  readonly runtimeDeploymentId: string;
  readonly runtimeGeneration: string;
  readonly runtimeBuildVersion: string;
  readonly runtimeBuildCommit: string;
  readonly runtimeBuildDirty: boolean;
  readonly runtimeProtocolGeneration: number;
  readonly runtimeStartedAt: string;
}

export interface McpHttpServerOptions extends McpServerOptions {
  readonly port: number;
  readonly buildProvenance?: UnifiedBuildProvenance;
  readonly runtimeAdmissionIdentity?: UnifiedRuntimeAdmissionIdentity;
  readonly runtimeDiagnosticsProvider?: McpRuntimeDiagnosticsProvider;
  readonly maxBodyBytes?: number;
  readonly originPolicy?: OriginPolicy;
  readonly allowedHostnames?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly allowedHostnamesProvider?: () => readonly string[] | undefined;
  readonly allowedOriginsProvider?: () => readonly string[] | undefined;
  readonly legacySessionTtlMs?: number;
  readonly maxLegacySessions?: number;
  /** TTL of the evicted-id revive window, in ms; `0` (or a negative value) disables revival. */
  readonly legacySessionReviveWindowMs?: number;
  readonly legacySessionNow?: () => number;
  readonly legacySessionEvictionObserver?: (event: LegacySessionEvictionEvent) => void;
  /**
   * #174: called after this server successfully served a host POST on `/mcp`, so the process that
   * actually answered the host is the one that records the proof. Absent when the caller has no
   * durable place to put it, which keeps the evidence honest instead of inventing it.
   */
  readonly hostProjectionRecorder?: (proof: HostProjectionProof) => void;
}

export interface McpHttpServerAddress {
  readonly host: '127.0.0.1';
  readonly port: number;
}

export interface McpHttpServerHandle {
  readonly address: McpHttpServerAddress;
  readonly endpoint: URL;
  close(): Promise<void>;
}

interface BodyReadResult {
  readonly tooLarge: boolean;
  readonly body: Buffer;
}

interface LegacySession {
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly scopeSessionId: string;
}

function writeDiagnostic(error: Error): void {
  process.stderr.write(`unified-mpc MCP HTTP error: ${error.message}\n`);
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 0 && port <= 65_535;
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
  const declaredLength = Number(request.headers['content-length']);
  let tooLarge = Number.isFinite(declaredLength) && declaredLength > maxBytes;
  let size = 0;
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (!tooLarge && size <= maxBytes) chunks.push(buffer);
    if (size > maxBytes) tooLarge = true;
  }

  return { tooLarge, body: Buffer.concat(chunks) };
}

function toFetchRequest(request: IncomingMessage, body: Buffer): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) headers.set(name, value.join(', '));
    else if (value !== undefined) headers.set(name, value);
  }

  const requestedPath = new URL(request.url ?? '/', 'http://127.0.0.1');
  const init: RequestInit = { method: request.method ?? 'GET', headers };
  if (init.method !== 'GET' && init.method !== 'HEAD' && body.length > 0) {
    init.body = new Uint8Array(body);
  }
  return new Request(`http://127.0.0.1${requestedPath.pathname}${requestedPath.search}`, init);
}

function sendStatus(response: ServerResponse, status: number, message: string): void {
  response.statusCode = status;
  response.setHeader('content-type', 'text/plain; charset=utf-8');
  response.end(message);
}

function waitForDrainOrClose(response: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolve(true);
    };
    const onClose = (): void => {
      cleanup();
      resolve(false);
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
  });
}

async function writeFetchResponse(response: ServerResponse, result: Response): Promise<void> {
  response.statusCode = result.status;
  result.headers.forEach((value, name) => response.setHeader(name, value));
  if (result.body === null) {
    response.end();
    return;
  }

  const reader = result.body.getReader();
  let clientDisconnected = false;
  const onClose = (): void => {
    if (response.writableEnded) return;
    clientDisconnected = true;
    void reader.cancel(new Error('MCP HTTP client disconnected')).catch(() => undefined);
  };
  response.once('close', onClose);
  response.flushHeaders();

  try {
    while (!clientDisconnected) {
      const next = await reader.read();
      if (next.done) break;
      if (response.destroyed) {
        clientDisconnected = true;
        break;
      }
      if (!response.write(next.value) && !(await waitForDrainOrClose(response))) {
        clientDisconnected = true;
        break;
      }
    }
    if (clientDisconnected) await reader.cancel().catch(() => undefined);
  } finally {
    response.off('close', onClose);
    reader.releaseLock();
  }

  if (!clientDisconnected && !response.destroyed && !response.writableEnded) response.end();
}

/**
 * A dead transport session is not a broken server (#174): the machine-readable
 * `data` block lets a host tell "my session died, re-initialize" apart from a
 * transport or authorization failure.
 */
function sessionNotFoundResponse(): Response {
  return Response.json({
    jsonrpc: '2.0',
    error: {
      code: -32001,
      message: 'Session not found',
      data: { reason: 'session_not_found', reinitialize: true },
    },
    id: null,
  }, { status: 404 });
}

async function readJsonRpcRequest(request: Request): Promise<JSONRPCMessage | undefined> {
  if (request.method !== 'POST') return undefined;
  try {
    const value = await request.clone().json();
    return isJSONRPCRequest(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A revived session is empty on purpose, so the host's own request would be
 * rejected as "Server not initialized". Mint the session with a synthetic
 * `initialize` first, then replay the request on it (#174 phase 3).
 */
function createReviveInitializeRequest(request: Request): Request {
  return new Request(request.url, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `revive-${randomUUID()}`,
      method: 'initialize',
      params: {
        protocolVersion: request.headers.get('mcp-protocol-version') ?? DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'unified-mpc-revive', version: APP_VERSION },
      },
    }),
  });
}

/** A host that re-runs `initialize` on a stale id initializes the revived session itself. */
async function isInitializePost(request: Request): Promise<boolean> {
  if (request.method !== 'POST') return false;
  try {
    const message: unknown = await request.clone().json();
    return isJSONRPCRequest(message) && message.method === 'initialize';
  } catch {
    return false;
  }
}

/** Replays the host's request under the id the revived transport just minted. */
async function withSessionId(request: Request, sessionId: string): Promise<Request> {
  const headers = new Headers(request.headers);
  headers.set('mcp-session-id', sessionId);
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
  return new Request(request.url, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
}

async function transformModernJsonResponse(
  protocol: ModernTasksProtocol,
  requestMessage: JSONRPCMessage,
  response: Response,
): Promise<Response> {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) return response;
  try {
    const value = await response.clone().json();
    if (!isJSONRPCResultResponse(value) && !isJSONRPCErrorResponse(value)) return response;
    const transformed = await maybeTransformModernTasksWireResponse(protocol, requestMessage, value);
    if (transformed === value) return response;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(JSON.stringify(transformed), { status: response.status, statusText: response.statusText, headers });
  } catch {
    return response;
  }
}

function createSessionfulMcpHandler(options: McpHttpServerOptions): McpHttpHandler {
  const runBudgetGuard = options.runBudgetGuard ?? new RunBudgetGuard();
  const incrementalVerifier = options.incrementalVerifier ?? new IncrementalVerifier();
  const setOfMarksStore = options.setOfMarksStore ?? new SetOfMarksObservationStore();
  const ponytailActivationLedger = options.ponytailActivationLedger ?? new PonytailActivationLedger();
  const harnessActivationLedger = options.harnessActivationLedger ?? new HarnessActivationLedger();
  const endpointFallbackSessionId = randomUUID();
  const factory = (request?: Request): McpServer => createMcpServer({
    ...options,
    services: sessionRecoveryServices,
    ...(options.buildProvenance === undefined ? {} : { implementationVersion: options.buildProvenance.buildVersion }),
    runBudgetGuard,
    incrementalVerifier,
    setOfMarksStore,
    ponytailActivationLedger,
    harnessActivationLedger,
    legacyTasksProtocol: false,
    requestScope: createHttpRequestScope({ ...(request === undefined ? {} : { request }), fallbackSessionId: endpointFallbackSessionId }),
  });
  const modernHandler = createMcpHandler((context) => factory(context.requestInfo), { legacy: 'reject', onerror: writeDiagnostic });
  const sessionTtlMs = options.legacySessionTtlMs ?? DEFAULT_LEGACY_SESSION_TTL_MS;
  const reviveWindowMs = options.legacySessionReviveWindowMs ?? DEFAULT_LEGACY_SESSION_REVIVE_WINDOW_MS;
  const sessions = new BoundedRetentionMap<string, LegacySession>({
    ttlMs: sessionTtlMs,
    maxEntries: options.maxLegacySessions ?? DEFAULT_MAX_LEGACY_SESSIONS,
    ...(options.legacySessionNow === undefined ? {} : { now: options.legacySessionNow }),
  });
  /**
   * Attribution for a revival: the dead id maps to the request scope it owned, so
   * a revived session inherits that scope instead of inventing a new one.
   */
  const revivableSessions = reviveWindowMs > 0
    ? new BoundedRetentionMap<string, { readonly scopeSessionId: string }>({
      ttlMs: reviveWindowMs,
      maxEntries: DEFAULT_MAX_REVIVABLE_SESSIONS,
      ...(options.legacySessionNow === undefined ? {} : { now: options.legacySessionNow }),
    })
    : undefined;
  const closingSessions = new WeakSet<LegacySession>();
  const pendingSessionCloses = new Set<Promise<void>>();
  const explicitCloseReasons = new Map<string, LegacySessionEvictionReason>();
  let closed = false;

  const lastEviction: { current: McpSessionRecoverySnapshot['lastEviction'] } = { current: null };
  const sessionRecoveryServices: McpApplicationServices = {
    ...options.services,
    sessionRecovery: (): McpSessionRecoverySnapshot => ({
      liveSessions: sessions.size,
      lastEviction: lastEviction.current,
      reviveWindowMs,
    }),
  };

  const disposeLegacySession = async (session: LegacySession): Promise<void> => {
    if (closingSessions.has(session)) return;
    closingSessions.add(session);
    ponytailActivationLedger.invalidateSession(session.scopeSessionId);
    harnessActivationLedger.invalidateSession(session.scopeSessionId);
    await session.server.close().catch(() => undefined);
  };

  const trackSessionClose = (session: LegacySession): Promise<void> => {
    const pending = disposeLegacySession(session);
    pendingSessionCloses.add(pending);
    void pending.finally(() => pendingSessionCloses.delete(pending));
    return pending;
  };

  const trackSessionEviction = (
    sessionId: string,
    session: LegacySession,
    reason: LegacySessionEvictionReason,
  ): Promise<void> => {
    if (closingSessions.has(session)) return Promise.resolve();
    lastEviction.current = { sessionId, reason, at: new Date((options.legacySessionNow ?? Date.now)()).toISOString() };
    // Only an eviction the client did not ask for leaves a revivable id behind:
    // `isRevivableEviction` owns the rule (no `protocol_error`, no `DELETE`), so
    // keep the two sites in step by changing the helper, not this comment.
    if (isRevivableEviction(reason)) revivableSessions?.set(sessionId, { scopeSessionId: session.scopeSessionId });
    try {
      options.legacySessionEvictionObserver?.({ sessionId, reason });
    } catch (error: unknown) {
      writeDiagnostic(error instanceof Error ? error : new Error(String(error)));
    }
    return trackSessionClose(session);
  };

  const pruneLegacySessions = async (): Promise<void> => {
    const expired = sessions.pruneExpired();
    await Promise.allSettled(expired.map(([sessionId, session]) => trackSessionEviction(sessionId, session, 'idle_ttl')));
  };

  const sweepTimer = setInterval(() => { void pruneLegacySessions(); }, Math.min(sessionTtlMs, 60_000));
  sweepTimer.unref();

  const closeLegacySession = async (
    sessionId: string,
    session: LegacySession,
    reason: LegacySessionEvictionReason,
  ): Promise<void> => {
    if (sessions.peek(sessionId) === session) sessions.delete(sessionId);
    await trackSessionEviction(sessionId, session, reason);
  };

  const createLegacySession = async (request: Request, revivedScopeSessionId?: string): Promise<Response> => {
    if (closed) return sessionNotFoundResponse();

    const protocolSessionId = randomUUID();
    const baseScope = createProtocolHttpRequestScope(protocolSessionId);
    // A revival keeps the dead session's scope (and its ledger identity) while the
    // transport state starts empty, which is the whole point of a revive.
    const requestScope = revivedScopeSessionId === undefined ? baseScope : { ...baseScope, sessionId: revivedScopeSessionId };
    const server = createMcpServer({
      ...options,
      services: sessionRecoveryServices,
      ...(options.buildProvenance === undefined ? {} : { implementationVersion: options.buildProvenance.buildVersion }),
      runBudgetGuard,
      incrementalVerifier,
      setOfMarksStore,
      ponytailActivationLedger,
      harnessActivationLedger,
      legacyTasksProtocol: true,
      requestScope,
    });
    let registeredSessionId: string | undefined;
    let registeredSession: LegacySession | undefined;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: (): string => protocolSessionId,
      onsessioninitialized(sessionId): void {
        registeredSessionId = sessionId;
        registeredSession = { server, transport, scopeSessionId: requestScope.sessionId };
        const evicted = sessions.setWithEvictions(sessionId, registeredSession);
        for (const entry of evicted) {
          void trackSessionEviction(entry.key, entry.value, entry.reason === 'ttl' ? 'idle_ttl' : 'lru_capacity');
        }
      },
      onsessionclosed(sessionId): void {
        const session = sessions.peek(sessionId);
        if (session?.transport !== transport) return;
        sessions.delete(sessionId);
        const reason = explicitCloseReasons.get(sessionId) ?? 'transport_close';
        explicitCloseReasons.delete(sessionId);
        void trackSessionEviction(sessionId, session, reason);
      },
    });

    try {
      await server.connect(transport);
      if (revivedScopeSessionId !== undefined && !(await isInitializePost(request))) {
        // The revived transport starts uninitialized, so initialize it before the
        // host's own request is replayed on the new session id.
        const initializeResponse = await transport.handleRequest(createReviveInitializeRequest(request));
        await initializeResponse.text();
        if (!initializeResponse.ok || registeredSessionId === undefined) {
          if (registeredSessionId !== undefined && registeredSession !== undefined && sessions.peek(registeredSessionId) === registeredSession) {
            sessions.delete(registeredSessionId);
          }
          await server.close().catch(() => undefined);
          return sessionNotFoundResponse();
        }
      }
      const servedRequest = registeredSessionId === undefined ? request : await withSessionId(request, registeredSessionId);
      const result = await transport.handleRequest(servedRequest);
      if (registeredSessionId === undefined) await server.close();
      else await Promise.allSettled([...pendingSessionCloses]);
      return result;
    } catch (error: unknown) {
      if (registeredSessionId !== undefined && registeredSession !== undefined && sessions.peek(registeredSessionId) === registeredSession) {
        sessions.delete(registeredSessionId);
      }
      if (registeredSessionId !== undefined && registeredSession !== undefined) {
        await trackSessionEviction(registeredSessionId, registeredSession, 'protocol_error');
      } else {
        await server.close().catch(() => undefined);
      }
      throw error;
    }
  };

  /**
   * One revive per evicted id: `take` consumes the entry, so a second request with
   * the same stale id falls through to the explicit `404` and the re-init hint.
   */
  const reviveLegacySession = async (request: Request, sessionId: string): Promise<Response | undefined> => {
    if (closed || request.method === 'DELETE') return undefined;
    const revivable = revivableSessions?.take(sessionId);
    if (revivable === undefined) return undefined;
    return createLegacySession(request, revivable.scopeSessionId);
  };

  return {
    bus: modernHandler.bus,
    notify: modernHandler.notify,
    async fetch(request, requestOptions): Promise<Response> {
      if (!(await isLegacyRequest(request))) {
        const requestMessage = await readJsonRpcRequest(request);
        if (requestMessage === undefined) return modernHandler.fetch(request, requestOptions);
        const requestScope = createHttpRequestScope({ request, fallbackSessionId: endpointFallbackSessionId });
        const protocol = new ModernTasksProtocol(options.services, {
          actor: actorForRequestScope(options.actor, requestScope),
          ...(requestScope.traceId === undefined ? {} : { traceId: requestScope.traceId }),
        });
        const taskResponse = await maybeHandleModernTasksWireRequest(protocol, requestMessage);
        if (taskResponse !== undefined) return Response.json(taskResponse, { headers: { 'cache-control': 'no-store' } });
        const result = await modernHandler.fetch(request, requestOptions);
        return transformModernJsonResponse(protocol, requestMessage, result);
      }

      await pruneLegacySessions();
      const sessionId = request.headers.get('mcp-session-id')?.trim();
      if (sessionId === undefined || sessionId.length === 0) {
        return createLegacySession(request);
      }

      const lookup = sessions.getWithEviction(sessionId);
      if (lookup.state === 'evicted') {
        await trackSessionEviction(lookup.eviction.key, lookup.eviction.value, 'idle_ttl');
        return (await reviveLegacySession(request, sessionId)) ?? sessionNotFoundResponse();
      }
      if (lookup.state === 'missing') return (await reviveLegacySession(request, sessionId)) ?? sessionNotFoundResponse();
      const session = lookup.value;

      if (request.method === 'DELETE') explicitCloseReasons.set(sessionId, 'client_delete');
      try {
        const result = await session.transport.handleRequest(request, requestOptions);
        if (request.method === 'DELETE') await closeLegacySession(sessionId, session, 'client_delete');
        return result;
      } catch (error: unknown) {
        if (sessions.peek(sessionId) === session) {
          sessions.delete(sessionId);
          await trackSessionEviction(sessionId, session, 'protocol_error');
        }
        throw error;
      } finally {
        explicitCloseReasons.delete(sessionId);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearInterval(sweepTimer);
      await modernHandler.close();
      const activeSessions = sessions.drain();
      await Promise.allSettled(activeSessions.map(([sessionId, session]) => trackSessionEviction(sessionId, session, 'backend_shutdown')));
      await Promise.allSettled([...pendingSessionCloses]);
    },
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  handler: McpHttpHandler,
  originPolicy: OriginPolicy,
  maxBodyBytes: number,
  allowedHostnames: readonly string[],
  buildProvenance?: UnifiedBuildProvenance,
  runtimeAdmissionIdentity?: UnifiedRuntimeAdmissionIdentity,
  runtimeDiagnosticsProvider?: McpRuntimeDiagnosticsProvider,
): Promise<void> {
  const requestedPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (requestedPath !== '/mcp' && requestedPath !== UNIFIED_MPC_MCP_IDENTITY_PATH && requestedPath !== UNIFIED_MPC_RUNTIME_DIAGNOSTICS_PATH) {
    sendStatus(response, 404, 'Not found');
    return;
  }

  const read = await readBody(request, maxBodyBytes);
  if (read.tooLarge) {
    sendStatus(response, 413, 'Request body too large');
    return;
  }

  const fetchRequest = toFetchRequest(request, read.body);
  if (requestedPath === UNIFIED_MPC_RUNTIME_DIAGNOSTICS_PATH) {
    if (fetchRequest.method !== 'GET') {
      sendStatus(response, 405, 'Method not allowed');
      return;
    }
    const loopbackRejected = hostHeaderValidationResponse(fetchRequest, [...localhostAllowedHostnames()])
      ?? createOriginPolicy(localhostAllowedOrigins()).validate(fetchRequest);
    if (loopbackRejected !== undefined) {
      await writeFetchResponse(response, loopbackRejected);
      return;
    }
    if (runtimeDiagnosticsProvider === undefined) {
      sendStatus(response, 503, 'Runtime diagnostics unavailable');
      return;
    }
    try {
      const diagnostics = await runtimeDiagnosticsProvider();
      await writeFetchResponse(response, Response.json(diagnostics, { headers: { 'cache-control': 'no-store' } }));
    } catch {
      sendStatus(response, 503, 'Runtime diagnostics unavailable');
    }
    return;
  }

  const rejected = hostHeaderValidationResponse(fetchRequest, [...allowedHostnames])
    ?? originPolicy.validate(fetchRequest);
  if (rejected !== undefined) {
    await writeFetchResponse(response, rejected);
    return;
  }

  if (requestedPath === UNIFIED_MPC_MCP_IDENTITY_PATH) {
    if (fetchRequest.method !== 'GET') {
      sendStatus(response, 405, 'Method not allowed');
      return;
    }
    const identity = {
      product: APP_NAME,
      service: 'desktop-mcp',
      protocol: 1,
      version: APP_VERSION,
      ...(buildProvenance === undefined ? {} : {
        buildVersion: buildProvenance.buildVersion,
        buildCommit: buildProvenance.buildCommit,
        buildShortCommit: buildProvenance.buildShortCommit,
        buildTime: buildProvenance.buildTime,
        buildDirty: buildProvenance.buildDirty,
      }),
      ...(runtimeAdmissionIdentity ?? {}),
    };
    await writeFetchResponse(response, Response.json(identity, {
      headers: {
        'cache-control': 'no-store',
        'x-unified-mpc-service': 'desktop-mcp',
        ...(buildProvenance === undefined ? {} : { 'x-unified-mpc-build': buildProvenance.buildShortCommit }),
      },
    }));
    return;
  }

  await writeFetchResponse(response, await handler.fetch(fetchRequest));
}

function listen(server: HttpServer, port: number): Promise<McpHttpServerAddress> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string' || address.address !== '127.0.0.1') {
        reject(new Error('MCP HTTP server did not bind to loopback'));
        return;
      }
      resolve({ host: '127.0.0.1', port: address.port });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port });
  });
}

export async function startMcpHttp(options: McpHttpServerOptions): Promise<McpHttpServerHandle> {
  if (!isValidPort(options.port)) throw new Error('MCP HTTP port must be an integer from 0 to 65535');
  const maxBodyBytes = options.maxBodyBytes ?? MAX_MCP_HTTP_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new Error('MCP HTTP body limit must be positive');

  const handler = createSessionfulMcpHandler(options);
  const configuredHostnames = options.allowedHostnamesProvider ?? ((): readonly string[] | undefined => options.allowedHostnames);
  const configuredOrigins = options.allowedOriginsProvider ?? ((): readonly string[] | undefined => options.allowedOrigins);
  const server = createServer((request, response) => {
    const allowedHostnames = [...new Set([...localhostAllowedHostnames(), ...(configuredHostnames() ?? [])])];
    const allowedOrigins = [...new Set([...localhostAllowedOrigins(), ...(configuredOrigins() ?? [])])];
    const requestOriginPolicy = options.originPolicy ?? createOriginPolicy(allowedOrigins);
    const requestedPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const recordHostProjection = (): void => {
      const recorder = options.hostProjectionRecorder;
      const generation = options.runtimeAdmissionIdentity?.runtimeGeneration;
      // Only a served `POST /mcp` with a body response proves the surface answered a host call.
      // `202` is a notification acknowledgement and `GET` is a stream, so neither is evidence.
      if (recorder === undefined || generation === undefined) return;
      if (request.method !== 'POST' || requestedPath !== '/mcp' || response.statusCode !== 200) return;
      try {
        recorder({ generation, seenAt: new Date().toISOString() });
      } catch (error: unknown) {
        // A proof that cannot be written must not fail a request the host already got a response for.
        writeDiagnostic(error instanceof Error ? error : new Error('Host projection proof write failed'));
      }
    };
    void handleRequest(request, response, handler, requestOriginPolicy, maxBodyBytes, allowedHostnames, options.buildProvenance, options.runtimeAdmissionIdentity, options.runtimeDiagnosticsProvider)
      .then(recordHostProjection)
      .catch((error: unknown) => {
      writeDiagnostic(error instanceof Error ? error : new Error('Unhandled MCP HTTP request error'));
      if (!response.headersSent) sendStatus(response, 500, 'Internal server error');
      else response.destroy();
    });
  });
  const address = await listen(server, options.port);
  const endpoint = new URL(`http://${address.host}:${address.port}/mcp`);

  return {
    address,
    endpoint,
    async close(): Promise<void> {
      await handler.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error?: Error) => error === undefined ? resolve() : reject(error));
      });
    },
  };
}
