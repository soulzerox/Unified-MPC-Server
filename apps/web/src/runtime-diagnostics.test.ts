import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { GatewayService } from '@unified-mpc/cf-gateway';
import { ControlPlaneServer } from './web-server.js';

const diagnostics = {
  source: 'activity-tracker',
  processMemory: {
    rssBytes: 536_870_912,
    heapTotalBytes: 268_435_456,
    heapUsedBytes: 134_217_728,
    externalBytes: 16_777_216,
    arrayBuffersBytes: 8_388_608,
  },
  runtimeRetention: {
    tasks: null,
    checkpoints: null,
    hooks: null,
    plugins: 0,
    sessionEntries: null,
    worktrees: 1,
    activityInflight: 1,
    activityCompletedEntries: 42,
    activityCompletedEntryLimit: 2000,
    incrementalVerificationEntries: 4,
    contextLedgerEntries: null,
    toolAvailabilitySubscriptions: 1,
    traceEntries: 3,
    traceDroppedEntries: 1,
    traceExpiredEntries: 0,
  },
  recentTraces: [{
    context: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      workspaceId: 'workspace-1',
    },
    timestampMs: 1_700_000_000_000,
    attributes: { 'tool.name': 'read_file', 'tool.outcome': 'success' },
  }],
};

describe('WebUI runtime diagnostics proxy', () => {
  it('proxies authoritative MCP telemetry without relabeling it as project health', async () => {
    const gateway = new GatewayService({
      localPort: 18765,
      tunnelProvider: async (): Promise<{ readonly url: string; readonly stop: () => Promise<void> }> => ({ url: 'https://fixture.example.trycloudflare.com', stop: async (): Promise<void> => {} }),
      healthProbe: async (): Promise<number> => 200,
    });
    const server = new ControlPlaneServer({
      port: 0,
      gateway,
      mcpRuntimeDiagnosticsProbe: async (): Promise<typeof diagnostics> => diagnostics,
    });
    await server.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/runtime-diagnostics`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        available: true,
        scope: 'control-plane-process',
        diagnostics,
      });
    } finally {
      await server.close();
    }
  });

  it('reports diagnostics unavailable instead of fabricating zero values', async () => {
    const gateway = new GatewayService({
      localPort: 18765,
      tunnelProvider: async (): Promise<{ readonly url: string; readonly stop: () => Promise<void> }> => ({ url: 'https://fixture.example.trycloudflare.com', stop: async (): Promise<void> => {} }),
      healthProbe: async (): Promise<number> => 200,
    });
    const server = new ControlPlaneServer({
      port: 0,
      gateway,
      mcpRuntimeDiagnosticsProbe: async (): Promise<null> => null,
    });
    await server.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/runtime-diagnostics`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        available: false,
        scope: 'control-plane-process',
      });
    } finally {
      await server.close();
    }
  });

  it('forwards a bounded inbound traceparent to local MCP identity and diagnostics probes', async () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    const capturedIdentity: Array<string | undefined> = [];
    const capturedDiagnostics: Array<string | undefined> = [];
    const probeServer = createServer((req, res) => {
      const raw = req.headers.traceparent;
      const value = Array.isArray(raw) ? raw[0] : raw;
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/_unified-mpc/identity') {
        capturedIdentity.push(value);
        res.end(JSON.stringify({ product: 'Unified-MPC-Server', service: 'desktop-mcp', protocol: 1, version: '4.61.0' }));
        return;
      }
      capturedDiagnostics.push(value);
      res.end(JSON.stringify(diagnostics));
    });
    await new Promise<void>((resolve) => { probeServer.listen(0, '127.0.0.1', resolve); });
    const probePort = (probeServer.address() as AddressInfo).port;
    const server = new ControlPlaneServer({ port: 0, gatewayLocalPort: probePort });
    await server.listen();
    try {
      const traceparent = `00-${traceId}-1234567890abcdef-01`;
      const status = await fetch(`http://127.0.0.1:${server.port}/api/status`, { headers: { traceparent } });
      expect(status.status).toBe(200);
      const runtime = await fetch(`http://127.0.0.1:${server.port}/api/runtime-diagnostics`, { headers: { traceparent } });
      expect(runtime.status).toBe(200);
      await fetch(`http://127.0.0.1:${server.port}/api/status`);
      await fetch(`http://127.0.0.1:${server.port}/api/runtime-diagnostics`, { headers: { traceparent: 'malformed' } });
      expect(capturedIdentity).toHaveLength(2);
      expect(capturedDiagnostics).toHaveLength(2);
      const pattern = new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`);
      expect(capturedIdentity[0]).toMatch(pattern);
      expect(capturedDiagnostics[0]).toMatch(pattern);
      expect(capturedIdentity[1]).toBeUndefined();
      expect(capturedDiagnostics[1]).toBeUndefined();
    } finally {
      await server.close();
      await new Promise<void>((resolve) => { probeServer.close(() => { resolve(); }); });
    }
  });
});
