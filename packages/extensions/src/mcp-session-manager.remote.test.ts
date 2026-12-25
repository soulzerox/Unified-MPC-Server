import { beforeEach, describe, expect, it, vi } from 'vitest';

const transportState = vi.hoisted(() => ({
  connected: [] as string[],
  httpUrls: [] as string[],
  sseUrls: [] as string[],
  requestOptions: [] as Array<Record<string, unknown>>,
  requestParams: [] as Array<Record<string, unknown>>,
}));

vi.mock('@modelcontextprotocol/client', () => {
  class StreamableHTTPClientTransport {
    constructor(url: URL) {
      transportState.httpUrls.push(url.href);
      transportState.connected.push('http');
    }
  }
  class SSEClientTransport {
    constructor(url: URL) {
      transportState.sseUrls.push(url.href);
      transportState.connected.push('sse');
    }
  }
  class Client {
    async connect(): Promise<void> {}
    async close(): Promise<void> {}
    async listTools(): Promise<{ tools: Array<{ name: string; description: string }> }> { return { tools: [{ name: 'slow', description: 'Slow tool' }] }; }
    async listResources(): Promise<{ resources: never[] }> { return { resources: [] }; }
    async callTool(request: unknown, options?: Record<string, unknown>): Promise<unknown> {
      transportState.requestParams.push(request as Record<string, unknown>);
      transportState.requestOptions.push(options ?? {});
      return { content: [{ type: 'text', text: 'ok' }] };
    }
  }
  return { Client, StreamableHTTPClientTransport, SSEClientTransport };
});

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class StdioClientTransport {
    stderr = undefined;
    constructor() {
      transportState.connected.push('stdio');
    }
  },
}));

import { defaultMcpClientFactory, McpSessionManager } from './mcp-session-manager.js';
import type { McpServerLaunchConfig } from './types.js';

describe('defaultMcpClientFactory remote transports', () => {
  beforeEach(() => {
    transportState.connected.length = 0;
    transportState.httpUrls.length = 0;
    transportState.sseUrls.length = 0;
    transportState.requestOptions.length = 0;
    transportState.requestParams.length = 0;
  });

  it('passes the configured manager timeout to the MCP SDK request', async () => {
    const manager = new McpSessionManager({ clientFactory: defaultMcpClientFactory, callTimeoutMs: 180_000 });

    await expect(manager.call('remote', {
      type: 'http',
      url: 'https://mcp.example.com/rpc',
    } as McpServerLaunchConfig, 'slow', {})).resolves.toMatchObject({ ok: true });
    expect(transportState.requestOptions[0]).toMatchObject({ timeout: 180_000 });
    expect(transportState.requestParams[0]).not.toHaveProperty('_meta');

    await manager.close();
  });

  it('forwards a bounded W3C traceparent in child MCP request _meta', async () => {
    const manager = new McpSessionManager({ clientFactory: defaultMcpClientFactory });
    const traceparent = `00-${'4'.repeat(32)}-${'0'.repeat(15)}1-01`;

    await expect(manager.call('remote', {
      type: 'http',
      url: 'https://mcp.example.com/rpc',
    } as McpServerLaunchConfig, 'slow', {}, undefined, {}, undefined, undefined, { traceparent })).resolves.toMatchObject({ ok: true });
    expect(transportState.requestParams[0]).toMatchObject({ _meta: { traceparent } });

    await expect(manager.call('remote', {
      type: 'http',
      url: 'https://mcp.example.com/rpc',
    } as McpServerLaunchConfig, 'slow', {}, undefined, {}, undefined, undefined, { traceparent: 'not-a-traceparent' })).resolves.toMatchObject({ ok: true });
    expect(transportState.requestParams[1]).not.toHaveProperty('_meta');

    await manager.close();
  });

  it('uses Streamable HTTP for type=http URL configs', async () => {
    const session = await defaultMcpClientFactory.connect({
      type: 'http',
      url: 'https://mcp.example.com/rpc',
    } as McpServerLaunchConfig);

    expect(transportState.connected).toEqual(['http']);
    expect(transportState.httpUrls).toEqual(['https://mcp.example.com/rpc']);
    await session.close();
  });

  it('uses SSE for type=sse URL configs', async () => {
    const session = await defaultMcpClientFactory.connect({
      type: 'sse',
      url: 'https://mcp.example.com/events',
    } as McpServerLaunchConfig);

    expect(transportState.connected).toEqual(['sse']);
    expect(transportState.sseUrls).toEqual(['https://mcp.example.com/events']);
    await session.close();
  });
});
