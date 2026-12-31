import { createHash } from 'node:crypto';
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { captureChildStderr, withChildStderr } from './child-stderr-capture.js';
import { appError, boundedTraceparent, err, MAX_TIMER_DELAY_MS, ok, type Result, type ResultBudget } from '@unified-mpc/domain';
import type { ExternalMcpContractDrift, McpResourceSummary, McpServerLaunchConfig, McpToolSummary, McpTraceMetadata } from './types.js';

export interface McpClientSession {
  listTools(signal?: AbortSignal): Promise<readonly McpToolSummary[]>;
  listResources(signal?: AbortSignal): Promise<readonly McpResourceSummary[]>;
  callTool(name: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, timeoutMs?: number, trace?: McpTraceMetadata): Promise<unknown>;
  callToolBounded?(name: string, args: Readonly<Record<string, unknown>>, budget: ResultBudget, signal?: AbortSignal, timeoutMs?: number, trace?: McpTraceMetadata): Promise<unknown>;
  close(): Promise<void>;
}

export interface McpClientFactory {
  connect(config: McpServerLaunchConfig, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<McpClientSession>;
}

export interface McpSessionManagerOptions {
  readonly clientFactory?: McpClientFactory;
  readonly callTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  /** Native providers validate their versioned handshake instead of tool schemas. */
  readonly validateToolSchemas?: boolean;
  /** Only the dedicated native index session may retain its provider after an idempotent index_status timeout. */
  readonly preserveReadOnlyStatusSessionOnTimeout?: boolean;
  /** Ceiling for any session close so a wedged child cannot stall teardown lanes (#383). */
  readonly closeTimeoutMs?: number;
}

interface ManagedSession {
  readonly session: McpClientSession;
  tools: readonly McpToolSummary[];
  readonly launchFingerprint: string;
  catalogFingerprint: string;
  readonly launchDriftDetected: boolean;
  lastUsedAt: number;
  queue: Promise<unknown>;
}

interface PendingConnection {
  readonly launchFingerprint: string;
  readonly promise: Promise<ManagedSession>;
  readonly abortController: AbortController;
}

const MAX_EXTERNAL_MCP_ARGUMENT_BYTES = 1 * 1024 * 1024;
const MAX_EXTERNAL_MCP_RESULT_BYTES = 8 * 1024 * 1024;

export function boundedTraceMetadata(trace?: McpTraceMetadata): McpTraceMetadata | undefined {
  const traceparent = boundedTraceparent(trace?.traceparent);
  return traceparent === undefined ? undefined : { traceparent };
}

/**
 * Await a child session close under a ceiling. A wedged child can leave transport close
 * pending indefinitely; without the ceiling every teardown caller and the work queued
 * behind it stalls until the child dies (#383). After the ceiling the close keeps running
 * in the background while teardown proceeds.
 */
function closeSessionWithin(session: McpClientSession, closeTimeoutMs: number): Promise<void> {
  return Promise.race([
    session.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      // A ceiling above the timer range would resolve at ~1 ms instead of waiting.
      const timer = setTimeout(() => resolve(), Math.min(closeTimeoutMs, MAX_TIMER_DELAY_MS));
      timer.unref?.();
    }),
  ]);
}

export class McpSessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingConnections = new Map<string, PendingConnection>();
  private readonly lastLaunchFingerprints = new Map<string, string>();
  private readonly lastCatalogFingerprints = new Map<string, string>();
  private readonly pinnedServers = new Set<string>();
  private readonly factory: McpClientFactory;
  private readonly callTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly validateToolSchemas: boolean;
  private readonly preserveReadOnlyStatusSessionOnTimeout: boolean;
  private readonly closeTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | undefined;
  private closed = false;

  public constructor(options: McpSessionManagerOptions = {}) {
    this.factory = options.clientFactory ?? defaultMcpClientFactory;
    this.callTimeoutMs = options.callTimeoutMs ?? 60_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000;
    this.validateToolSchemas = options.validateToolSchemas ?? true;
    this.preserveReadOnlyStatusSessionOnTimeout = options.preserveReadOnlyStatusSessionOnTimeout ?? false;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 5_000;
  }

  public isConnected(server: string): boolean {
    return this.sessions.has(server);
  }

  public pin(server: string): void {
    this.pinnedServers.add(server);
  }

  public unpin(server: string): void {
    this.pinnedServers.delete(server);
  }

  public isPinned(server: string): boolean {
    return this.pinnedServers.has(server);
  }

  public async describe(server: string, config: McpServerLaunchConfig, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<Result<{
    readonly connected: boolean;
    readonly tools: readonly McpToolSummary[];
    readonly launchFingerprint: string;
    readonly catalogFingerprint: string;
    readonly drift: ExternalMcpContractDrift;
  }>> {
    const traceMetadata = boundedTraceMetadata(trace);
    let managed: ManagedSession | undefined;
    try {
      if (isAborted(signal)) return cancelledCall();
      managed = await this.ensure(server, config, signal, traceMetadata);
      if (isAborted(signal)) return cancelledCall();
      const refreshed = await this.refreshCatalog(server, managed, signal);
      return ok({
        connected: true,
        tools: managed.tools,
        launchFingerprint: managed.launchFingerprint,
        catalogFingerprint: managed.catalogFingerprint,
        drift: {
          detected: managed.launchDriftDetected || refreshed.detected,
          reasons: [
            ...(managed.launchDriftDetected ? ['launch_config' as const] : []),
            ...(refreshed.detected ? ['tool_catalog' as const] : []),
          ],
          ...(refreshed.previousCatalogFingerprint === undefined ? {} : { previousCatalogFingerprint: refreshed.previousCatalogFingerprint }),
        },
      });
    } catch (error: unknown) {
      if (managed !== undefined) await this.drop(server, managed);
      if (isAborted(signal)) return cancelledCall();
      return err(appError('INTERNAL_ERROR', sanitizeError(error), true));
    }
  }

  public async listResources(
    server: string,
    config: McpServerLaunchConfig,
    signal?: AbortSignal,
    trace?: McpTraceMetadata,
  ): Promise<Result<{ readonly connected: boolean; readonly resources: readonly McpResourceSummary[] }>> {
    const traceMetadata = boundedTraceMetadata(trace);
    let managed: ManagedSession | undefined;
    try {
      if (isAborted(signal)) return cancelledCall();
      managed = await this.ensure(server, config, signal, traceMetadata);
      const activeManaged = managed;
      if (isAborted(signal)) return cancelledCall();
      const resources = await withTimeout(
        (callSignal) => this.enqueue(activeManaged, () => activeManaged.session.listResources(callSignal), callSignal),
        this.callTimeoutMs,
        `Timed out listing resources for ${server}`,
        signal,
      );
      activeManaged.lastUsedAt = Date.now();
      this.scheduleIdleSweep();
      return ok({ connected: true, resources });
    } catch (error: unknown) {
      if (managed !== undefined) await this.drop(server, managed);
      if (isAborted(signal)) return cancelledCall();
      return err(appError('INTERNAL_ERROR', sanitizeError(error), true));
    }
  }

  public async call(
    server: string,
    config: McpServerLaunchConfig,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    expected: { readonly catalogFingerprint?: string } = {},
    budget?: ResultBudget,
    callTimeoutMs?: number,
    trace?: McpTraceMetadata,
  ): Promise<Result<unknown>> {
    // Bound once, at the source: the same deadline arms this manager's timer and
    // is forwarded to the child as its own request timeout. Passing the raw
    // configured value would let a Node timer clamp it to 1 ms on either side.
    const timeoutMs = Math.min(callTimeoutMs ?? this.callTimeoutMs, MAX_TIMER_DELAY_MS);
    const traceMetadata = boundedTraceMetadata(trace);
    let managed: ManagedSession | undefined;
    try {
      if (isAborted(signal)) return cancelledCall();
      if (jsonByteLength(args) > MAX_EXTERNAL_MCP_ARGUMENT_BYTES) {
        return err(appError('INVALID_INPUT', `Child MCP arguments exceed ${MAX_EXTERNAL_MCP_ARGUMENT_BYTES} bytes`));
      }
      managed = await this.ensure(server, config, signal, traceMetadata);
      const activeManaged = managed;
      if (isAborted(signal)) return cancelledCall();
      await this.refreshCatalog(server, activeManaged, signal, timeoutMs);
      if (expected.catalogFingerprint !== undefined && expected.catalogFingerprint !== activeManaged.catalogFingerprint) {
        return err(appError('CONFLICT', `External MCP contract fingerprint changed for ${server}; describe the server again before calling it`));
      }
      const declaredTool = activeManaged.tools.find((entry) => entry.name === tool);
      if (declaredTool === undefined) {
        return err(appError('INVALID_INPUT', `Child MCP tool is not declared by ${server}: ${tool}`));
      }
      const inputError = validateDeclaredInput(declaredTool, args);
      if (inputError !== undefined) return err(appError('INVALID_INPUT', `Child MCP input schema mismatch for ${server}/${tool}: ${inputError}`));
      const resultLimit = Math.min(MAX_EXTERNAL_MCP_RESULT_BYTES, budget?.maxStructuredBytes ?? MAX_EXTERNAL_MCP_RESULT_BYTES);
      const result = await withTimeout(
        (callSignal) => this.enqueue(activeManaged, () => budget === undefined
          ? activeManaged.session.callTool(tool, args, callSignal, timeoutMs, traceMetadata)
          : activeManaged.session.callToolBounded === undefined
            ? activeManaged.session.callTool(tool, args, callSignal, timeoutMs, traceMetadata)
            : activeManaged.session.callToolBounded(tool, args, { ...budget, maxStructuredBytes: resultLimit }, callSignal, timeoutMs, traceMetadata), callSignal),
        timeoutMs,
        `Timed out calling ${server}/${tool}`,
        signal,
      );
      if (boundedJsonByteLength(result, resultLimit) > resultLimit) {
        return err(appError('INVALID_INPUT', `Child MCP result exceeds ${resultLimit} bytes`));
      }
      const outputError = validateDeclaredOutput(declaredTool, result);
      if (outputError !== undefined) return err(appError('INVALID_INPUT', `Child MCP output schema mismatch for ${server}/${tool}: ${outputError}`));
      activeManaged.lastUsedAt = Date.now();
      this.scheduleIdleSweep();
      return ok(result);
    } catch (error: unknown) {
      const statusTimeout = error instanceof Error
        && (error.message === `Timed out calling ${server}/${tool}`
          || error.message === `Timed out refreshing tool catalog for ${server}`);
      if (managed !== undefined && this.preserveReadOnlyStatusSessionOnTimeout
        && tool === 'index_status' && statusTimeout && !isAborted(signal)) {
        // Provider-owned indexing survives a cancelled status read only while
        // its dedicated stdio session stays alive. An idempotent status request
        // may ignore cancellation; do not strand subsequent polls on its queue.
        managed.queue = Promise.resolve();
        managed.lastUsedAt = Date.now();
      } else if (managed !== undefined) {
        await this.drop(server, managed);
      }
      if (isAborted(signal)) return cancelledCall();
      return err(appError('INTERNAL_ERROR', sanitizeError(error), true));
    }
  }

  /**
   * Ends a lane, connected or still connecting. A connect in flight holds no
   * map entry yet, so dropping only the entry would let it take the lane after
   * this returns; the pending connect is aborted and awaited first, and its own
   * teardown closes the half-open session. Returns whether anything was there.
   */
  public async dropServer(server: string): Promise<boolean> {
    const pending = this.pendingConnections.get(server);
    if (pending !== undefined) {
      pending.abortController.abort();
      await pending.promise.catch(() => undefined);
    }
    const connected = this.sessions.has(server);
    await this.drop(server);
    return pending !== undefined || connected;
  }

  public async reconcile(servers: readonly {
    readonly name: string;
    readonly enabled: boolean;
    readonly excluded: boolean;
    readonly config: McpServerLaunchConfig;
  }[]): Promise<void> {
    const expected = new Map<string, { readonly name: string; readonly launchFingerprint: string }>();
    for (const server of servers) {
      if (!server.enabled || server.excluded) continue;
      expected.set(server.name.toLowerCase(), {
        name: server.name,
        launchFingerprint: fingerprintExternalMcpValue(server.config),
      });
    }

    for (const [name, pending] of [...this.pendingConnections]) {
      const current = expected.get(name.toLowerCase());
      if (current !== undefined && current.name === name && current.launchFingerprint === pending.launchFingerprint) continue;
      this.pinnedServers.delete(name);
      pending.abortController.abort();
      await pending.promise.catch(() => undefined);
    }
    for (const [name, managed] of [...this.sessions]) {
      const current = expected.get(name.toLowerCase());
      if (current !== undefined && current.name === name && current.launchFingerprint === managed.launchFingerprint) continue;
      this.pinnedServers.delete(name);
      await this.drop(name, managed);
    }
    for (const name of [...this.pinnedServers]) {
      if (!expected.has(name.toLowerCase())) this.pinnedServers.delete(name);
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer !== undefined) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    const pending = [...this.pendingConnections.values()];
    for (const connection of pending) connection.abortController.abort();
    await Promise.all(pending.map((connection) => connection.promise.catch(() => undefined)));
    this.pendingConnections.clear();
    const closers = [...this.sessions.entries()].map(async ([name, managed]) => {
      this.sessions.delete(name);
      await closeSessionWithin(managed.session, this.closeTimeoutMs);
    });
    await Promise.all(closers);
  }

  private async ensure(server: string, config: McpServerLaunchConfig, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<ManagedSession> {
    if (this.closed) throw new Error('Child MCP session manager is closed');
    if (isAborted(signal)) throw new Error('Child MCP connection was cancelled');
    const launchFingerprint = fingerprintExternalMcpValue(config);
    const existing = this.sessions.get(server);
    if (existing !== undefined && existing.launchFingerprint === launchFingerprint) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing !== undefined) await this.drop(server, existing);

    const pending = this.pendingConnections.get(server);
    if (pending !== undefined) {
      if (pending.launchFingerprint === launchFingerprint) return pending.promise;
      await pending.promise.catch(() => undefined);
      return this.ensure(server, config, signal, trace);
    }

    const abortController = new AbortController();
    const abortPending = (): void => abortController.abort();
    signal?.addEventListener('abort', abortPending, { once: true });
    if (signal?.aborted === true) abortController.abort();
    const promise = this.connectManaged(server, config, launchFingerprint, abortController.signal, trace);
    this.pendingConnections.set(server, { launchFingerprint, promise, abortController });
    try {
      return await promise;
    } finally {
      signal?.removeEventListener('abort', abortPending);
      if (this.pendingConnections.get(server)?.promise === promise) this.pendingConnections.delete(server);
    }
  }

  private async connectManaged(
    server: string,
    config: McpServerLaunchConfig,
    launchFingerprint: string,
    signal?: AbortSignal,
    trace?: McpTraceMetadata,
  ): Promise<ManagedSession> {
    const session = await withTimeout(
      async (connectSignal) => {
        const connected = await this.factory.connect(config, connectSignal, trace);
        if (connectSignal.aborted) {
          await connected.close().catch(() => undefined);
          throw new Error('Child MCP connection was cancelled');
        }
        return connected;
      },
      this.callTimeoutMs,
      `Timed out connecting to ${server}`,
      signal,
    );
    try {
      if (this.closed) throw new Error('Child MCP session manager is closed');
      if (isAborted(signal)) throw new Error('Child MCP connection was cancelled');
      const listedTools = await withTimeout(
        (listSignal) => session.listTools(listSignal),
        this.callTimeoutMs,
        `Timed out listing initial tools for ${server}`,
        signal,
      );
      if (this.closed) throw new Error('Child MCP session manager is closed');
      if (isAborted(signal)) throw new Error('Child MCP connection was cancelled');
      const tools = normalizeExternalToolCatalog(listedTools, this.validateToolSchemas);
      const catalogFingerprint = fingerprintExternalMcpValue(tools);
      const previousLaunchFingerprint = this.lastLaunchFingerprints.get(server);
      const managed: ManagedSession = {
        session,
        tools,
        launchFingerprint,
        catalogFingerprint,
        launchDriftDetected: previousLaunchFingerprint !== undefined && previousLaunchFingerprint !== launchFingerprint,
        lastUsedAt: Date.now(),
        queue: Promise.resolve(),
      };
      this.lastLaunchFingerprints.set(server, launchFingerprint);
      this.lastCatalogFingerprints.set(server, catalogFingerprint);
      const replaced = this.sessions.get(server);
      if (replaced !== undefined) await closeSessionWithin(replaced.session, this.closeTimeoutMs);
      if (this.closed) throw new Error('Child MCP session manager is closed');
      this.sessions.set(server, managed);
      this.scheduleIdleSweep();
      return managed;
    } catch (error: unknown) {
      await closeSessionWithin(session, this.closeTimeoutMs);
      throw error;
    }
  }

  private async refreshCatalog(
    server: string,
    managed: ManagedSession,
    signal?: AbortSignal,
    callTimeoutMs?: number,
  ): Promise<{ readonly detected: boolean; readonly previousCatalogFingerprint?: string }> {
    // A per-call deadline must bound the whole call, catalog refresh included.
    // Otherwise a worker that stops answering hangs here for the session-wide
    // budget (up to an hour for index sessions) before the tool call starts.
    const listedTools = await withTimeout(
      (callSignal) => this.enqueue(managed, () => managed.session.listTools(callSignal), callSignal),
      callTimeoutMs ?? this.callTimeoutMs,
      `Timed out refreshing tool catalog for ${server}`,
      signal,
    );
    const tools = normalizeExternalToolCatalog(listedTools, this.validateToolSchemas);
    const nextFingerprint = fingerprintExternalMcpValue(tools);
    const previousFingerprint = managed.catalogFingerprint;
    managed.tools = tools;
    managed.catalogFingerprint = nextFingerprint;
    managed.lastUsedAt = Date.now();
    this.lastCatalogFingerprints.set(server, nextFingerprint);
    return nextFingerprint === previousFingerprint
      ? { detected: false }
      : { detected: true, previousCatalogFingerprint: previousFingerprint };
  }

  private enqueue<T>(managed: ManagedSession, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = async (): Promise<T> => {
      if (isAborted(signal)) throw new Error('Child MCP operation was cancelled');
      return operation();
    };
    const next = managed.queue.then(run, run);
    managed.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async drop(server: string, expected?: ManagedSession): Promise<void> {
    const managed = this.sessions.get(server);
    if (managed === undefined || (expected !== undefined && managed !== expected)) return;
    this.sessions.delete(server);
    await closeSessionWithin(managed.session, this.closeTimeoutMs);
  }

  private scheduleIdleSweep(): void {
    if (this.idleTimer !== undefined) return;
    this.idleTimer = setInterval(() => {
      void this.sweepIdle();
    }, Math.min(30_000, this.idleTimeoutMs));
    this.idleTimer.unref?.();
  }

  private async sweepIdle(): Promise<void> {
    const now = Date.now();
    for (const [name, managed] of this.sessions) {
      if (this.pinnedServers.has(name)) continue;
      if (now - managed.lastUsedAt >= this.idleTimeoutMs) await this.drop(name);
    }
  }
}

/**
 * The `McpClientSession` view of a connected `Client`, shared by every factory
 * so one transport cannot drift from another in how it maps results or closes.
 * `close` runs once, after the client is closed, and owns whatever the factory
 * must release besides the connection itself.
 */
export function mcpClientSession(client: Client, close: () => Promise<void>): McpClientSession {
  let closed = false;
  return {
    async listTools(signal?: AbortSignal): Promise<readonly McpToolSummary[]> {
      const listed = await client.listTools(undefined, signal === undefined ? undefined : { signal });
      return listed.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
        ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
      }));
    },
    async listResources(signal?: AbortSignal): Promise<readonly McpResourceSummary[]> {
      const listed = await client.listResources(undefined, signal === undefined ? undefined : { signal });
      return listed.resources.map((resource) => ({
        uri: resource.uri,
        ...(resource.name === undefined ? {} : { name: resource.name }),
        ...(resource.description === undefined ? {} : { description: resource.description }),
        ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
      }));
    },
    async callTool(name: string, args: Readonly<Record<string, unknown>>, callSignal?: AbortSignal, timeoutMs?: number, trace?: McpTraceMetadata): Promise<unknown> {
      const traceMetadata = boundedTraceMetadata(trace);
      return client.callTool(
        {
          name,
          arguments: { ...args },
          ...(traceMetadata === undefined ? {} : { _meta: { traceparent: traceMetadata.traceparent } }),
        },
        callSignal === undefined && timeoutMs === undefined
          ? undefined
          : { ...(callSignal === undefined ? {} : { signal: callSignal }), ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) },
      );
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await close();
    },
  };
}

export const defaultMcpClientFactory: McpClientFactory = {
  async connect(config: McpServerLaunchConfig, signal?: AbortSignal, trace?: McpTraceMetadata): Promise<McpClientSession> {
    const traceparent = boundedTraceMetadata(trace)?.traceparent;
    let disposeStderrDrain = (): void => undefined;
    let childStderrCapture: ReturnType<typeof captureChildStderr> | undefined;
    let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
    if (config.type === 'http' || config.type === 'sse') {
      if (config.url === undefined) throw new Error(`${config.type} MCP transport requires a URL`);
      const url = new URL(config.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported MCP URL protocol: ${url.protocol}`);
      transport = config.type === 'http'
        ? new StreamableHTTPClientTransport(url)
        : new SSEClientTransport(url);
    } else {
      const env: Record<string, string> = {
        ...definedEnv(process.env),
        ...(config.env ?? {}),
      };
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'TRACEPARENT') delete env[key];
      }
      if (traceparent !== undefined) env.TRACEPARENT = traceparent;
      const stdio = new StdioClientTransport({
        command: config.command,
        args: [...(config.args ?? [])],
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        env,
        stderr: 'pipe',
      });
      childStderrCapture = captureChildStderr(stdio.stderr);
      disposeStderrDrain = childStderrCapture.drain;
      transport = stdio;
    }
    const client = new Client(
      { name: 'unified-mpc-mcp-bridge', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    try {
      await client.connect(transport, signal === undefined ? undefined : { signal });
    } catch (error: unknown) {
      const childStderr = childStderrCapture?.tail() ?? '';
      await client.close().catch(() => undefined);
      disposeStderrDrain();
      throw withChildStderr(error, childStderr);
    }
    return mcpClientSession(client, async () => {
      try {
        await client.close();
      } finally {
        disposeStderrDrain();
      }
    });
  },
};

export function attachChildStderrDrain(stderr: unknown): () => void {
  return captureChildStderr(stderr).drain;
}


function withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number, message: string, parentSignal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    if (isAborted(parentSignal)) {
      controller.abort(parentSignal?.reason);
      reject(parentSignal?.reason instanceof Error ? parentSignal.reason : new Error('Child MCP call was cancelled'));
      return;
    }

    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onAbort);
    };
    const resolveOnce = (value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const rejectOnce = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      controller.abort(parentSignal?.reason);
      rejectOnce(parentSignal?.reason instanceof Error ? parentSignal.reason : new Error('Child MCP call was cancelled'));
    };

    parentSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new Error(message));
      rejectOnce(new Error(message));
    }, Math.min(timeoutMs, MAX_TIMER_DELAY_MS));

    let pending: Promise<T>;
    try {
      pending = operation(controller.signal);
    } catch (error: unknown) {
      rejectOnce(error);
      return;
    }
    pending.then(resolveOnce, rejectOnce);
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancelledCall(): Result<never> {
  return err(appError('PROCESS_TIMEOUT', 'Child MCP operation was cancelled', true));
}

function normalizeExternalToolCatalog(tools: readonly McpToolSummary[], validateSchemas = true): readonly McpToolSummary[] {
  if (tools.length > 512) throw new Error(`Child MCP tool catalog exceeds 512 tools (${tools.length})`);
  const names = new Set<string>();
  return tools.map((tool) => {
    const name = tool.name.trim();
    if (name.length === 0 || name.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(name)) {
      throw new Error('Child MCP tool name is invalid or exceeds 128 characters');
    }
    if (names.has(name)) throw new Error(`Child MCP tool catalog contains duplicate tool: ${name}`);
    names.add(name);
    const description = tool.description.replace(/\s+/g, ' ').trim().slice(0, 4096);
    const normalized: { name: string; description: string; inputSchema?: unknown; outputSchema?: unknown } = { name, description };
    if (tool.inputSchema !== undefined) {
      if (validateSchemas) validateExternalSchema(tool.inputSchema, name, 'input');
      normalized.inputSchema = tool.inputSchema;
    }
    if (tool.outputSchema !== undefined) {
      if (validateSchemas) validateExternalSchema(tool.outputSchema, name, 'output');
      normalized.outputSchema = tool.outputSchema;
    }
    return normalized;
  });
}

function validateExternalSchema(schema: unknown, toolName: string, direction: 'input' | 'output'): asserts schema is Record<string, unknown> {
  if (!isPlainRecord(schema)) throw new Error(`Child MCP tool ${direction} schema must be an object: ${toolName}`);
  const schemaBytes = Buffer.byteLength(JSON.stringify(schema), 'utf8');
  if (schemaBytes > 256 * 1024) throw new Error(`Child MCP tool ${direction} schema exceeds 256 KiB: ${toolName}`);
  const type = schema.type;
  if (type !== undefined && type !== 'object') throw new Error(`Child MCP tool ${direction} schema root must be object: ${toolName}`);
}

function validateDeclaredOutput(tool: McpToolSummary, result: unknown): string | undefined {
  if (tool.outputSchema === undefined) return undefined;
  const resultRecord = isPlainRecord(result) ? result : undefined;
  if (resultRecord === undefined) return 'declared outputSchema requires structuredContent';
  const structuredContent = resultRecord.structuredContent ?? reconstructLegacyStringResult(tool.outputSchema, resultRecord);
  if (structuredContent === undefined) return 'declared outputSchema requires structuredContent';
  return validateJsonSchemaSubset(tool.outputSchema, structuredContent, '$');
}

function reconstructLegacyStringResult(schema: unknown, result: Record<string, unknown>): unknown | undefined {
  if (!Array.isArray(result.content) || result.content.length !== 1) return undefined;
  const item = result.content[0];
  if (!isPlainRecord(item) || item.type !== 'text' || typeof item.text !== 'string') return undefined;
  const text = item.text.trim();
  if (text.length === 0) return undefined;
  // Generic legacy fallback: a text-only child that embeds the declared object
  // as JSON (e.g. sequentialthinking without structuredContent).
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Fall through to single-string reconstruction below.
    }
  }
  if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) return undefined;
  const required = Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === 'string') : [];
  if (required.length !== 1 || required[0] !== 'result') return undefined;
  const propertyNames = Object.keys(schema.properties);
  if (propertyNames.length !== 1 || propertyNames[0] !== 'result') return undefined;
  const resultSchema = schema.properties.result;
  if (!isPlainRecord(resultSchema) || resultSchema.type !== 'string') return undefined;
  return { result: item.text };
}

function validateDeclaredInput(tool: McpToolSummary, args: Readonly<Record<string, unknown>>): string | undefined {
  return tool.inputSchema === undefined ? undefined : validateJsonSchemaSubset(tool.inputSchema, args, '$');
}

function validateJsonSchemaSubset(schema: unknown, value: unknown, path: string): string | undefined {
  if (!isPlainRecord(schema)) return undefined;
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      const error = validateJsonSchemaSubset(branch, value, path);
      if (error !== undefined) return error;
    }
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => validateJsonSchemaSubset(branch, value, path) === undefined)) {
    return `${path} does not match anyOf`;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateJsonSchemaSubset(branch, value, path) === undefined).length;
    if (matches !== 1) return `${path} must match exactly one oneOf branch`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => deepEqualJson(candidate, value))) return `${path} is not in enum`;
  if (Object.hasOwn(schema, 'const') && !deepEqualJson(schema.const, value)) return `${path} does not match const`;

  const declaredTypes = typeof schema.type === 'string'
    ? [schema.type]
    : Array.isArray(schema.type) ? schema.type.filter((entry): entry is string => typeof entry === 'string') : [];
  if (declaredTypes.length > 0 && !declaredTypes.some((type) => matchesJsonType(type, value))) {
    return `${path} expected ${declaredTypes.join('|')}`;
  }

  if ((declaredTypes.includes('object') || schema.properties !== undefined || schema.required !== undefined) && isPlainRecord(value)) {
    const required = Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === 'string') : [];
    for (const key of required) if (!Object.hasOwn(value, key)) return `${path}.${key} is required`;
    const properties = isPlainRecord(schema.properties) ? schema.properties : {};
    for (const [key, childSchema] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key)) continue;
      const error = validateJsonSchemaSubset(childSchema, value[key], `${path}.${key}`);
      if (error !== undefined) return error;
    }
    for (const [key, childValue] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) continue;
      if (schema.additionalProperties === false) return `${path}.${key} is not allowed`;
      if (isPlainRecord(schema.additionalProperties)) {
        const error = validateJsonSchemaSubset(schema.additionalProperties, childValue, `${path}.${key}`);
        if (error !== undefined) return error;
      }
    }
  }

  if ((declaredTypes.includes('array') || schema.items !== undefined) && Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      const error = validateJsonSchemaSubset(schema.items, value[index], `${path}[${index}]`);
      if (error !== undefined) return error;
    }
  }
  return undefined;
}

function matchesJsonType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isPlainRecord(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

function deepEqualJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

export function fingerprintExternalMcpValue(value: unknown): string {
  return createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

/**
 * Canonical launch fingerprint matching what InstallerService has always
 * persisted: remote servers are `{url, type}`, while stdio servers omit the
 * default transport (`command, args?, env?, cwd?`). Discovery normalizes
 * configs to a different shape, so both sides fingerprint this canonical form.
 */
export function fingerprintMcpLaunchConfig(config: McpServerLaunchConfig): string {
  const type = config.type?.trim().toLowerCase();
  if ((type === 'http' || type === 'sse') && config.url !== undefined) {
    return fingerprintExternalMcpValue({ url: config.url, type });
  }
  return fingerprintExternalMcpValue({
    command: config.command,
    ...(config.args === undefined ? {} : { args: [...config.args] }),
    ...(config.env === undefined ? {} : { env: { ...config.env } }),
    ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
  });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
    .join(',')}}`;
}

function boundedJsonByteLength(value: unknown, limit: number): number {
  return boundedJsonBytes(value, limit, new WeakSet<object>());
}

function boundedJsonBytes(value: unknown, limit: number, seen: WeakSet<object>): number {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') {
      let bytes = 2;
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        bytes += code === 34 || code === 92 ? 2 : code <= 0x1f ? (code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6) : Buffer.byteLength(value[index] ?? '', 'utf8');
        if (bytes > limit) return limit + 1;
      }
      return bytes;
    }
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
  }
  if (seen.has(value)) return limit + 1;
  seen.add(value);
  let bytes = Array.isArray(value) ? 2 : 2;
  if (Array.isArray(value)) {
    for (const entry of value) {
      bytes += boundedJsonBytes(entry, Math.max(0, limit - bytes), seen) + 1;
      if (bytes > limit) {
        seen.delete(value);
        return limit + 1;
      }
    }
    seen.delete(value);
    return bytes;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    bytes += Buffer.byteLength(JSON.stringify(key), 'utf8') + 1;
    bytes += boundedJsonBytes(record[key], Math.max(0, limit - bytes), seen) + 1;
    if (bytes > limit) {
      seen.delete(value);
      return limit + 1;
    }
  }
  seen.delete(value);
  return bytes;
}

function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/\s+/g, ' ').slice(0, 500);
  return 'Child MCP operation failed';
}

function definedEnv(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment)
      .filter(([key, value]) => typeof value === 'string' && isSafeExternalEnvironmentKey(key))
      .map(([key, value]) => [key, value as string]),
  );
}

function isSafeExternalEnvironmentKey(key: string): boolean {
  return /^(?:PATH|Path|HOME|USERPROFILE|TMP|TEMP|SystemRoot|WINDIR|LANG|LC_[A-Z_]+)$/.test(key)
    && !/(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY)/i.test(key);
}
