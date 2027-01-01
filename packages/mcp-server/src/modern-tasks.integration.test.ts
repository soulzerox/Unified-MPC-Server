import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  Client,
  StreamableHTTPClientTransport,
  isJSONRPCResponse,
  type JSONRPCRequest,
  type JSONRPCResponse,
  type Transport,
} from '@modelcontextprotocol/client';
import { CAPABILITY_TRACE_ID_METADATA_KEY } from '@unified-mpc/capabilities';
import { ok } from '@unified-mpc/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMcpHttp, type McpHttpServerHandle } from './http.js';
import { MODERN_TASKS_EXTENSION_ID } from './modern-tasks-protocol.js';

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const MODERN_TASK_ID = 'modern-http-shell-task';
const startedAt = '2026-09-07T05:00:00.000Z';
const deadlineAt = '2026-09-07T05:10:00.000Z';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

type FakeTaskState = 'running' | 'cancelled';

function modernMeta(): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
    [CLIENT_INFO_META_KEY]: { name: 'unified-mpc-modern-tasks-wire-test', version: '0.1.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {
      extensions: { [MODERN_TASKS_EXTENSION_ID]: {} },
    },
  };
}

async function sendRawRequest(transport: Transport, request: JSONRPCRequest): Promise<JSONRPCResponse> {
  const previous = transport.onmessage;
  return new Promise<JSONRPCResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      transport.onmessage = previous;
      reject(new Error(`Timed out waiting for raw MCP response ${String(request.id)}`));
    }, 10_000);
    const finish = (callback: () => void): void => {
      clearTimeout(timer);
      transport.onmessage = previous;
      callback();
    };

    transport.onmessage = (message, extra): void => {
      if (isJSONRPCResponse(message) && message.id === request.id) {
        finish(() => resolve(message));
        return;
      }
      previous?.(message, extra);
    };

    void transport.send(request).catch((error: unknown) => {
      finish(() => reject(error));
    });
  });
}

function resultRecord(response: JSONRPCResponse): Record<string, unknown> {
  if ('error' in response) throw new Error(`Unexpected JSON-RPC error ${response.error.code}: ${response.error.message}`);
  if (typeof response.result !== 'object' || response.result === null || Array.isArray(response.result)) {
    throw new Error('Expected object JSON-RPC result');
  }
  return response.result as Record<string, unknown>;
}

function rawRequest(id: string, method: string, params: Record<string, unknown>, traceparent?: string): JSONRPCRequest {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: { ...modernMeta(), ...(traceparent === undefined ? {} : { traceparent }) },
    },
  };
}

describe('modern MCP Tasks extension over localhost HTTP', () => {
  let handle: McpHttpServerHandle;
  let taskState: FakeTaskState;
  let requests: Array<{ operation?: string; task_id?: string; metadata?: Record<string, unknown> }>;

  beforeEach(async () => {
    taskState = 'running';
    requests = [];
    const snapshot = (): Record<string, unknown> => ({
      task_id: MODERN_TASK_ID,
      state: taskState,
      started_at: startedAt,
      deadline_at: deadlineAt,
      durable: true,
      truncated: false,
      ...(taskState === 'cancelled' ? { finished_at: '2026-09-07T05:01:00.000Z' } : {}),
    });

    handle = await startMcpHttp({
      port: 0,
      services: {
        capabilities: {
          async execute(tool: string, request: { operation?: string; task_id?: string; metadata?: Record<string, unknown> }) {
            requests.push(request);
            if (tool !== 'shell') return { ok: false, error: { code: 'INVALID_INPUT', message: 'unsupported tool' } } as const;
            if (request.operation === 'run') {
              taskState = 'running';
              return ok(snapshot());
            }
            if (request.task_id !== MODERN_TASK_ID) {
              return { ok: false, error: { code: 'PROCESS_NOT_FOUND', message: 'Task was not found' } } as const;
            }
            if (request.operation === 'cancel') taskState = 'cancelled';
            return ok(snapshot());
          },
        },
      },
      actor: { clientId: 'modern-tasks-http-test', clientName: 'modern-tasks-http-test' },
    });
  });

  afterEach(async () => {
    await handle.close();
  });

  it('advertises the extension and serves tools/call -> get -> update -> cancel without reviving legacy core tasks', async () => {
    const client = new Client(
      { name: 'unified-mpc-modern-tasks-http-client', version: '0.1.0' },
      {
        versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } },
        capabilities: { extensions: { [MODERN_TASKS_EXTENSION_ID]: {} } },
      },
    );
    const transport = new StreamableHTTPClientTransport(handle.endpoint, {
      requestInit: { headers: { traceparent: TRACEPARENT } },
    });

    try {
      await client.connect(transport);
      expect(client.getServerCapabilities()?.tasks).toBeUndefined();
      expect(client.getServerCapabilities()?.extensions?.[MODERN_TASKS_EXTENSION_ID]).toEqual({});

      const created = resultRecord(await sendRawRequest(transport, rawRequest('modern-create', 'tools/call', {
        name: 'shell',
        arguments: { operation: 'run', executable: 'fake-shell-command', arguments: [] },
      })));
      expect(created).toMatchObject({ resultType: 'task', status: 'working' });
      expect(created.taskId).toEqual(expect.stringMatching(/^unified-mpc-task-v1\./));
      const taskId = String(created.taskId);

      const got = resultRecord(await sendRawRequest(transport, rawRequest('modern-get', 'tasks/get', { taskId })));
      expect(got).toMatchObject({ resultType: 'complete', taskId, status: 'working' });

      const updated = resultRecord(await sendRawRequest(transport, rawRequest('modern-update', 'tasks/update', {
        taskId,
        inputResponses: { futureField: { accepted: true } },
      })));
      expect(updated).toEqual({ resultType: 'complete' });

      const cancelled = resultRecord(await sendRawRequest(transport, rawRequest('modern-cancel', 'tasks/cancel', { taskId })));
      expect(cancelled).toEqual({ resultType: 'complete' });

      const afterCancel = resultRecord(await sendRawRequest(transport, rawRequest('modern-get-cancelled', 'tasks/get', { taskId })));
      expect(afterCancel).toMatchObject({ resultType: 'complete', taskId, status: 'cancelled' });
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.metadata?.[CAPABILITY_TRACE_ID_METADATA_KEY] === TRACE_ID)).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('forwards a per-request _meta traceparent when the modern protocol has no default trace id', async () => {
    const client = new Client(
      { name: 'unified-mpc-modern-tasks-meta-trace-client', version: '0.1.0' },
      {
        versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } },
        capabilities: { extensions: { [MODERN_TASKS_EXTENSION_ID]: {} } },
      },
    );
    const transport = new StreamableHTTPClientTransport(handle.endpoint);

    try {
      await client.connect(transport);
      const created = resultRecord(await sendRawRequest(transport, rawRequest('meta-create', 'tools/call', {
        name: 'shell',
        arguments: { operation: 'run', executable: 'fake-shell-command', arguments: [] },
      }, TRACEPARENT)));
      expect(created.resultType).toBe('task');
      const taskId = String(created.taskId);

      const got = resultRecord(await sendRawRequest(transport, rawRequest('meta-get', 'tasks/get', { taskId }, TRACEPARENT)));
      expect(got).toMatchObject({ resultType: 'complete', taskId, status: 'working' });
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.metadata?.[CAPABILITY_TRACE_ID_METADATA_KEY] === TRACE_ID)).toBe(true);

      const beforeMalformed = requests.length;
      await sendRawRequest(transport, rawRequest('meta-malformed', 'tasks/get', { taskId }, '00-not-a-traceparent'));
      expect(requests.slice(beforeMalformed).every((request) => request.metadata?.[CAPABILITY_TRACE_ID_METADATA_KEY] === undefined)).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);
});
