import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer, type StorageDiagnosticsSnapshot, type WebGoalSummary, type WebWorkspaceSelectionSnapshot, type WebWorkspaceSummary } from './web-server.js';
import { GatewayService } from '@unified-mpc/cf-gateway';
import {
  CanonicalExtensionRegistry,
  CanonicalMcpMigrationCutoverStateStore,
  CanonicalMcpMigrationStager,
  CanonicalSkillMigrationCutoverStateStore,
  CanonicalSkillMigrationStager,
  InstallerService,
  McpConfigLoader,
  PrunerService,
  IdeSyncService,
  SkillCatalog,
  DEFAULT_EXTENSIONS_SETTINGS,
  buildCanonicalExtensionMigrationManifest,
  fingerprintCanonicalSkillDirectory,
} from '@unified-mpc/extensions';

function fingerprintMcpFixture(value: unknown): string {
  const stableJson = (entry: unknown): string => {
    if (entry === null || typeof entry !== 'object') return JSON.stringify(entry) ?? 'undefined';
    if (Array.isArray(entry)) return `[${entry.map((item) => stableJson(item)).join(',')}]`;
    return `{${Object.entries(entry as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  };
  return createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

function requestWithHost(port: number, requestPath: string, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: requestPath, headers },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let body: Record<string, unknown> = {};
          try { body = JSON.parse(data) as Record<string, unknown>; } catch { body = {}; }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('ControlPlaneServer - Local Web Control Plane & Telemetry', () => {
  const capabilityToken = 'test-capability-token';
  const gatewayOptions = { localPort: 0, tunnelProvider: async (): Promise<{ url: string; stop(): Promise<void> }> => ({ url: 'https://fixture.example.trycloudflare.com', stop: async (): Promise<void> => {} }), healthProbe: async (): Promise<number> => 200 };
  let server: ControlPlaneServer;
  let gateway: GatewayService;
  let port: number;

  beforeEach(async () => {
    gateway = new GatewayService(gatewayOptions);
    const installer = new InstallerService();
    const pruner = new PrunerService();
    const ideSync = new IdeSyncService();
    const skillCatalog = new SkillCatalog({ settings: DEFAULT_EXTENSIONS_SETTINGS });

    server = new ControlPlaneServer({
      port: 0, // OS assigned random available port
      gateway,
      installer,
      pruner,
      ideSync,
      skillCatalog,
      capabilityToken,
    });

    await server.listen();
    port = server.port;
  });

  afterEach(async () => {
    await server.close();
  });

  it('serves the Obsidian Telemetry dashboard HTML on GET /', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Unified-MPC-Server');
    expect(html).toContain('#090A0C'); // Canvas color from DESIGN.md
    expect(html).toContain('Dashboard');
    expect(html).toContain('Servers');
    expect(html).toContain('Skills');
    expect(html).toContain('Install');
    expect(html).toContain('Policies');
  });

  it('marks every API response as non-cacheable for live dashboard data', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`);

    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects a non-loopback host that is not allowlisted', async () => {
    const response = await requestWithHost(port, '/', { host: 'dashboard.example.com' });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: 'Host not allowed: loopback only' });
  });

  it('accepts an explicitly allowlisted hostname from settings', async () => {
    const persisted = new Map<string, string>([['mcp_allowed_hostnames', 'dashboard.example.com']]);
    const allowServer = new ControlPlaneServer({
      port: 0,
      settingsRepository: { get: (key: string): string | null => persisted.get(key) ?? null },
      mcpIdentityProbe: async (): Promise<null> => null,
    });
    await allowServer.listen();
    try {
      const response = await requestWithHost(allowServer.port, '/api/status', { host: 'dashboard.example.com' });

      expect(response.status).toBe(200);
    } finally {
      await allowServer.close();
    }
  });

  it('still rejects non-http(s) origins even with an allowlist', async () => {
    const persisted = new Map<string, string>([['mcp_allowed_origins', 'https://intranet.example.com']]);
    const allowServer = new ControlPlaneServer({
      port: 0,
      settingsRepository: { get: (key: string): string | null => persisted.get(key) ?? null },
      mcpIdentityProbe: async (): Promise<null> => null,
    });
    await allowServer.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${allowServer.port}/api/status`, { headers: { origin: 'ftp://intranet.example.com' } });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'Origin not allowed: loopback only' });
    } finally {
      await allowServer.close();
    }
  });

  it('accepts an allowlisted origin by hostname allowlist and by exact origin URL', async () => {
    const persisted = new Map<string, string>([
      ['mcp_allowed_hostnames', 'intranet.example.com'],
      ['mcp_allowed_origins', 'https://intranet.example.com:8443'],
    ]);
    const allowServer = new ControlPlaneServer({
      port: 0,
      settingsRepository: { get: (key: string): string | null => persisted.get(key) ?? null },
      mcpIdentityProbe: async (): Promise<null> => null,
    });
    await allowServer.listen();
    try {
      const byHostname = await fetch(`http://127.0.0.1:${allowServer.port}/api/status`, { headers: { origin: 'https://intranet.example.com' } });
      const byExactUrl = await fetch(`http://127.0.0.1:${allowServer.port}/api/status`, { headers: { origin: 'https://intranet.example.com:8443' } });

      expect(byHostname.status).toBe(200);
      expect(byExactUrl.status).toBe(200);
    } finally {
      await allowServer.close();
    }
  });

  it('exposes bounded storage identity diagnostics without secret values', async () => {
    const diagnosticServer = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      storageDiagnosticsProbe: async (): Promise<StorageDiagnosticsSnapshot> => ({
        dataRoot: '/srv/unified-mpc',
        sqlite: {
          path: '/srv/unified-mpc/unified-mpc.sqlite',
          exists: true,
          schemaVersion: '029_goal_runtime_integration_observations',
          settingsRowCount: 5,
          keyPresence: {
            cloudflare_public_url: true,
            cloudflare_tunnel_token_configured: true,
            cloudflare_api_token_configured: false,
          },
        },
        secretService: {
          provider: 'linux-secret-service',
          service: 'unified-mpc',
          available: true,
          secretPresence: {
            cloudflare_tunnel_token: true,
            cloudflare_api_token: false,
          },
        },
      }),
    });
    await diagnosticServer.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${diagnosticServer.port}/api/storage-diagnostics`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        available: true,
        scope: 'control-plane-storage',
        diagnostics: {
          dataRoot: '/srv/unified-mpc',
          sqlite: {
            path: '/srv/unified-mpc/unified-mpc.sqlite',
            exists: true,
            schemaVersion: '029_goal_runtime_integration_observations',
            settingsRowCount: 5,
            keyPresence: {
              cloudflare_public_url: true,
              cloudflare_tunnel_token_configured: true,
              cloudflare_api_token_configured: false,
            },
          },
          secretService: {
            provider: 'linux-secret-service',
            service: 'unified-mpc',
            available: true,
            secretPresence: {
              cloudflare_tunnel_token: true,
              cloudflare_api_token: false,
            },
          },
        },
      });
      expect(JSON.stringify(body)).not.toContain('token-value');
    } finally {
      await diagnosticServer.close();
    }
  });

  it('forwards inbound traceparent to storage diagnostics probes, dropping malformed or absent traces', async () => {
    const traceId = 'abcdef0123456789abcdef0123456789';
    const probeTraceIds: Array<string | undefined> = [];
    const probeServer = new ControlPlaneServer({
      port: 0,
      gateway,
      storageDiagnosticsProbe: async (probeTraceId?: string): Promise<StorageDiagnosticsSnapshot> => {
        probeTraceIds.push(probeTraceId);
        return {
          dataRoot: '/srv/unified-mpc',
          sqlite: {
            path: '/srv/unified-mpc/unified-mpc.sqlite',
            exists: true,
            schemaVersion: '029_goal_runtime_integration_observations',
            settingsRowCount: 0,
            keyPresence: {},
          },
          secretService: {
            provider: 'linux-secret-service',
            service: 'unified-mpc',
            available: true,
            secretPresence: {},
          },
        };
      },
    });
    await probeServer.listen();
    try {
      const valid = await fetch(`http://127.0.0.1:${probeServer.port}/api/storage-diagnostics`, {
        headers: { traceparent: `00-${traceId}-1234567890abcdef-01` },
      });
      expect(valid.status).toBe(200);
      expect(probeTraceIds).toEqual([traceId]);

      probeTraceIds.length = 0;
      const malformed = await fetch(`http://127.0.0.1:${probeServer.port}/api/storage-diagnostics`, {
        headers: { traceparent: 'not-a-valid-traceparent' },
      });
      expect(malformed.status).toBe(200);
      expect(probeTraceIds).toEqual([undefined]);

      probeTraceIds.length = 0;
      const absent = await fetch(`http://127.0.0.1:${probeServer.port}/api/storage-diagnostics`);
      expect(absent.status).toBe(200);
      expect(probeTraceIds).toEqual([undefined]);
    } finally {
      await probeServer.close();
    }
  });

  it('requires startup capability for mutations and does not expose it in status or logs', async () => {
    const denied = await fetch(`http://127.0.0.1:${port}/api/chatgpt-gateway/start`, {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(denied.status).toBe(401);
    const status = await fetch(`http://127.0.0.1:${port}/api/status`);
    const logs = await fetch(`http://127.0.0.1:${port}/api/logs`);
    expect(await status.text()).not.toContain(capabilityToken);
    expect(await logs.text()).not.toContain(capabilityToken);
  });

  it('rejects wrong capability values', async () => {
    const denied = await fetch(`http://127.0.0.1:${port}/api/chatgpt-gateway/stop`, {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': 'wrong' },
    });
    expect(denied.status).toBe(401);
  });

  it('rotates capability on restart and accepts dashboard cookie', async () => {
    const first = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = first.headers.get('set-cookie');
    expect(cookie).toContain('unified_mpc_capability=');
    const allowed = await fetch(`http://127.0.0.1:${port}/api/chatgpt-gateway/stop`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookie!.split(';')[0]! },
    });
    expect(allowed.status).toBe(200);
  });

  it('rejects a capability cookie issued by a previous server process', async () => {
    const first = new ControlPlaneServer({ port: 0, gateway });
    await first.listen();
    const landing = await fetch(`http://127.0.0.1:${first.port}/`);
    const oldCookie = landing.headers.get('set-cookie')!.split(';')[0]!;
    await first.close();

    const second = new ControlPlaneServer({ port: 0, gateway });
    await second.listen();
    try {
      const denied = await fetch(`http://127.0.0.1:${second.port}/api/chatgpt-gateway/stop`, {
        method: 'POST',
        headers: { Origin: `http://127.0.0.1:${second.port}`, Cookie: oldCookie },
      });
      expect(denied.status).toBe(401);
    } finally {
      await second.close();
    }
  });

  it('blocks non-localhost origins with 403 Forbidden (Origin Policy Guard)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Origin: 'https://malicious-attacker.com' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects mutation requests without an Origin header', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/servers/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'server_missing_origin' }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects requests with a foreign Host header even when Origin is loopback', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: '/api/status',
        headers: {
          Host: 'evil.example',
          Origin: `http://127.0.0.1:${port}`,
        },
      }, (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      });
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(403);
  });

  it('rejects raw PID pruning input without a server-issued ownership proof', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/servers/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
      body: JSON.stringify({ name: 'fixture', pid: process.pid }),
    });
    expect(res.status).toBe(403);
  });

  it('allows loopback localhost origins', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('healthy');
  });


  it('exposes local Web readiness without probing downstream MCP health', async () => {
    const readinessServer = new ControlPlaneServer({
      port: 0,
      gateway,
      mcpIdentityProbe: async (): Promise<never> => { throw new Error('downstream MCP unavailable'); },
    });
    await readinessServer.listen();
    try {
      const ready = await fetch(`http://127.0.0.1:${readinessServer.port}/_unified-mpc/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: 'ready', service: 'web', port: readinessServer.port });
    } finally {
      await readinessServer.close();
    }
  });

  it('binds the local Web listener before delayed persisted Gateway restore completes', async () => {
    let markProviderStarted!: () => void;
    let releaseProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
    const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const delayedGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (): Promise<{ url: string; stop(): Promise<void> }> => {
        markProviderStarted();
        await providerRelease;
        return { url: 'https://delayed.example.com', stop: async (): Promise<void> => {} };
      },
      healthProbe: async (): Promise<number> => 200,
    });
    const persisted = new Map<string, string>([
      ['cloudflare_tunnel_name', 'delayed-tunnel'],
      ['cloudflare_public_url', 'https://delayed.example.com'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    const settingsRepository = {
      get: (key: string): string | null => persisted.get(key) ?? null,
      set: (key: string, value: string): void => { persisted.set(key, value); },
      delete: (key: string): void => { persisted.delete(key); },
    };
    const delayedServer = new ControlPlaneServer({
      port: 0,
      gateway: delayedGateway,
      settingsRepository,
      mcpIdentityProbe: async (): Promise<null> => null,
    });

    await delayedServer.listen();
    try {
      const ready = await fetch(`http://127.0.0.1:${delayedServer.port}/_unified-mpc/ready`);
      expect(ready.status).toBe(200);
      await providerStarted;
      expect(delayedGateway.status().state).toBe('INITIALIZING');
      const restoring = await fetch(`http://127.0.0.1:${delayedServer.port}/api/status`);
      expect(restoring.status).toBe(200);
      expect(await restoring.json()).toMatchObject({
        status: 'healthy',
        gatewayRestore: { state: 'restoring', attempt: 1 },
      });
      releaseProvider();
      for (let attempt = 0; attempt < 50 && delayedGateway.status().state !== 'SESSION_CONNECTED'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(delayedGateway.status().state).toBe('SESSION_CONNECTED');
      const restored = await fetch(`http://127.0.0.1:${delayedServer.port}/api/status`);
      expect(await restored.json()).toMatchObject({
        gatewayRestore: { state: 'connected', attempt: 1 },
      });
    } finally {
      releaseProvider();
      await delayedServer.close();
    }
  });


  it('keeps local startup readiness separate from gateway-aware systemd watchdog recovery', async () => {
    const unit = await readFile(new URL('../../../scripts/unified-mpc-web.service', import.meta.url), 'utf8');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('RestartPreventExitStatus=78');
    expect(unit).toContain('StartLimitIntervalSec=20min');
    expect(unit).toContain('StartLimitBurst=5');
    expect(unit).toContain('WatchdogSec=30');
    expect(unit).toContain('NotifyAccess=all');
    expect(unit).toContain('http://127.0.0.1:3000/_unified-mpc/ready');
    expect(unit).toContain('http://127.0.0.1:3000/_unified-mpc/gateway-supervision');
    expect(unit).toContain('&& /usr/bin/systemd-notify WATCHDOG=1');
    expect(unit).not.toContain('/api/status');
    expect(unit.indexOf('http://127.0.0.1:3000/_unified-mpc/ready'))
      .toBeLessThan(unit.indexOf('ExecStartPost=/usr/bin/systemd-notify WATCHDOG=1'));
  });

  it('keeps gateway supervision healthy when no persisted restore lifecycle exists', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/_unified-mpc/gateway-supervision`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'idle',
      supervised: false,
    });
  });

  it('marks a persisted restore as stalled only after the supervision grace window', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    const never = new Promise<string | null>(() => {});
    const stalledGateway = new GatewayService({
      localPort: 18765,
      tunnelProviderFactory: (configuration) => async (): Promise<{ url: string; stop: () => Promise<void> }> => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });
    const stalledServer = new ControlPlaneServer({
      port: 0,
      gateway: stalledGateway,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
      secretStore: {
        get: async (): Promise<string | null> => never,
        set: async (): Promise<void> => {},
        delete: async (): Promise<void> => {},
      },
      // A one-second window keeps the "recovering, then stalled" split real
      // without racing scheduler jitter: with a 25 ms window the first fetch
      // could already land past the deadline on a loaded CI machine.
      gatewayRestoreStallMs: 1_000,
    });

    await stalledServer.listen();
    try {
      const recovering = await fetch(`http://127.0.0.1:${stalledServer.port}/_unified-mpc/gateway-supervision`);
      expect(recovering.status).toBe(200);
      expect(await recovering.json()).toMatchObject({
        status: 'recovering',
        supervised: true,
        gatewayState: 'STOPPED',
      });

      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const stalled = await fetch(`http://127.0.0.1:${stalledServer.port}/_unified-mpc/gateway-supervision`);
      expect(stalled.status).toBe(503);
      expect(await stalled.json()).toMatchObject({
        status: 'stalled',
        supervised: true,
        gatewayState: 'STOPPED',
        stallAfterMs: 1_000,
      });
    } finally {
      await stalledServer.close();
    }
  });

  it('keeps /api/status locally healthy when the downstream MCP identity probe is unavailable', async () => {
    const statusServer = new ControlPlaneServer({
      port: 0,
      gateway,
      mcpIdentityProbe: async (): Promise<never> => { throw new Error('downstream MCP unavailable'); },
    });
    await statusServer.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${statusServer.port}/api/status`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'healthy',
        mcpIdentity: null,
        mcpIdentityError: 'downstream MCP unavailable',
      });
    } finally {
      await statusServer.close();
    }
  });

  it('stops a boot-owned delayed Gateway restore before Web shutdown completes', async () => {
    let markProviderStarted!: () => void;
    let releaseProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
    const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const delayedGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (): Promise<{ url: string; stop(): Promise<void> }> => {
        markProviderStarted();
        await providerRelease;
        return {
          url: 'https://shutdown-delayed.example.com',
          stop: async (): Promise<void> => {},
        };
      },
      healthProbe: async (): Promise<number> => 200,
    });
    const persisted = new Map<string, string>([
      ['cloudflare_tunnel_name', 'shutdown-delayed-tunnel'],
      ['cloudflare_public_url', 'https://shutdown-delayed.example.com'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    const delayedServer = new ControlPlaneServer({
      port: 0,
      gateway: delayedGateway,
      settingsRepository: {
        get: (key: string): string | null => persisted.get(key) ?? null,
        set: (key: string, value: string): void => { persisted.set(key, value); },
        delete: (key: string): void => { persisted.delete(key); },
      },
    });

    await delayedServer.listen();
    await providerStarted;
    try {
      await delayedServer.close();
      expect(delayedGateway.status().state).toBe('STOPPED');
      releaseProvider();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(delayedGateway.status().state).toBe('STOPPED');
    } finally {
      releaseProvider();
      if (delayedGateway.status().state !== 'STOPPED') await delayedGateway.stop();
    }
  });

  it('retries a transient persisted ChatGPT session reconnect failure with bounded delay', async () => {
    const retryGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (): Promise<{ url: string; stop(): Promise<void> }> => ({
        url: 'https://retry-session.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });
    const realConnect = retryGateway.connectSession.bind(retryGateway);
    let connectAttempts = 0;
    retryGateway.connectSession = async (): ReturnType<GatewayService['connectSession']> => {
      connectAttempts += 1;
      if (connectAttempts === 1) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'transient session reconnect failure', recoverable: true },
        } as never;
      }
      return realConnect();
    };
    const persisted = new Map<string, string>([
      ['cloudflare_tunnel_name', 'retry-session-tunnel'],
      ['cloudflare_public_url', 'https://retry-session.example.com'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    const retryServer = new ControlPlaneServer({
      port: 0,
      gateway: retryGateway,
      settingsRepository: {
        get: (key: string): string | null => persisted.get(key) ?? null,
        set: (key: string, value: string): void => { persisted.set(key, value); },
        delete: (key: string): void => { persisted.delete(key); },
      },
      mcpIdentityProbe: async (): Promise<null> => null,
      gatewayRestoreRetryBaseMs: 5,
      gatewayRestoreRetryMaxMs: 10,
    });

    await retryServer.listen();
    try {
      await expect.poll(() => connectAttempts, { timeout: 1_000 }).toBeGreaterThanOrEqual(2);
      const response = await fetch(`http://127.0.0.1:${retryServer.port}/api/status`);
      expect(await response.json()).toMatchObject({
        gatewayRestore: { state: 'connected', attempt: 2 },
      });
    } finally {
      await retryServer.close();
    }
  });


  it('manual gateway stop supersedes an in-flight persisted restore', async () => {
    let markProviderStarted!: () => void;
    let releaseProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
    const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const delayedGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (): Promise<{ url: string; stop(): Promise<void> }> => {
        markProviderStarted();
        await providerRelease;
        return { url: 'https://delayed-stop.example.com', stop: async (): Promise<void> => {} };
      },
      healthProbe: async (): Promise<number> => 200,
    });
    const persisted = new Map<string, string>([
      ['cloudflare_tunnel_name', 'delayed-stop-tunnel'],
      ['cloudflare_public_url', 'https://delayed-stop.example.com'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    const settingsRepository = {
      get: (key: string): string | null => persisted.get(key) ?? null,
      set: (key: string, value: string): void => { persisted.set(key, value); },
      delete: (key: string): void => { persisted.delete(key); },
    };
    const delayedServer = new ControlPlaneServer({
      port: 0,
      gateway: delayedGateway,
      capabilityToken,
      settingsRepository,
    });

    await delayedServer.listen();
    try {
      await providerStarted;
      expect(delayedGateway.status().state).toBe('INITIALIZING');
      const stopRequest = fetch(`http://127.0.0.1:${delayedServer.port}/api/chatgpt-gateway/stop`, {
        method: 'POST',
        headers: {
          Origin: `http://127.0.0.1:${delayedServer.port}`,
          'x-unified-mpc-capability': capabilityToken,
        },
      });
      releaseProvider();
      const stopped = await stopRequest;
      expect(stopped.status).toBe(200);
      await expect.poll(() => delayedGateway.status().state, { timeout: 1_500 }).toBe('STOPPED');
      expect(persisted.get('cloudflare_gateway_desired_state')).toBe('STOPPED');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(delayedGateway.status().state).toBe('STOPPED');
      expect(persisted.get('cloudflare_gateway_desired_state')).toBe('STOPPED');
    } finally {
      releaseProvider();
      await delayedServer.close();
    }
  });

  it('projects the live MCP artifact identity through /api/status for WebUI build inspection', async () => {
    const probedPorts: number[] = [];
    const identity = {
      product: 'Unified-MPC-Server',
      service: 'desktop-mcp',
      protocol: 1,
      version: '4.61.0',
      buildVersion: '4.61.0+0123456789ab',
      buildCommit: '0123456789abcdef0123456789abcdef01234567',
      buildShortCommit: '0123456789ab',
      buildTime: '2026-09-21T09:00:00.000Z',
      buildDirty: false,
    };
    const statusServer = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      mcpIdentityProbe: async (localPort): Promise<typeof identity> => {
        probedPorts.push(localPort);
        return identity;
      },
    });
    await statusServer.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${statusServer.port}/api/status`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ status: 'healthy', mcpIdentity: identity });
      expect(probedPorts).toEqual([0]);
    } finally {
      await statusServer.close();
    }
  });

  it('lists registered projects and updates the shared Active Project selection through guarded workspace APIs', async () => {
    let selection = { primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] as string[] };
    const workspaceControl = {
      list: async (): Promise<readonly WebWorkspaceSummary[]> => [
        { id: 'a', displayName: 'Project A', rootPath: '/projects/a', realRootPath: '/projects/a' },
        { id: 'b', displayName: 'Project B', rootPath: '/projects/b', realRootPath: '/projects/b' },
      ],
      selection: async (): Promise<WebWorkspaceSelectionSnapshot> => selection,
      activate: async (workspaceId: string): Promise<WebWorkspaceSelectionSnapshot> => {
        if (!selection.activeWorkspaceIds.includes(workspaceId)) selection = { ...selection, activeWorkspaceIds: [...selection.activeWorkspaceIds, workspaceId] };
        return selection;
      },
      deactivate: async (workspaceId: string): Promise<WebWorkspaceSelectionSnapshot> => {
        selection = { ...selection, activeWorkspaceIds: selection.activeWorkspaceIds.filter((id) => id !== workspaceId) };
        return selection;
      },
      setPrimary: async (workspaceId: string): Promise<WebWorkspaceSelectionSnapshot> => {
        selection = { primaryWorkspaceId: workspaceId, activeWorkspaceIds: [workspaceId, ...selection.activeWorkspaceIds.filter((id) => id !== workspaceId)] };
        return selection;
      },
      remove: async (workspaceId: string): Promise<WebWorkspaceSelectionSnapshot | null> => {
        if (workspaceId === 'b') selection = { primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] };
        return selection;
      },
    };
    const projectsServer = new ControlPlaneServer({ port: 0, gateway, capabilityToken, workspaceControl });
    await projectsServer.listen();
    try {
      const listed = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces`);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({
        workspaces: [{ id: 'a' }, { id: 'b' }],
        selection: { primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] },
      });

      const headers = { Origin: `http://127.0.0.1:${projectsServer.port}`, 'x-unified-mpc-capability': capabilityToken };
      const activated = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/b/active`, { method: 'PUT', headers });
      expect(activated.status).toBe(200);
      expect((await activated.json()).selection.activeWorkspaceIds).toEqual(['a', 'b']);

      const primary = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/b/primary`, { method: 'PUT', headers });
      expect(primary.status).toBe(200);
      expect((await primary.json()).selection).toEqual({ primaryWorkspaceId: 'b', activeWorkspaceIds: ['b', 'a'] });

      const deactivated = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/a/active`, { method: 'DELETE', headers });
      expect(deactivated.status).toBe(200);
      expect((await deactivated.json()).selection).toEqual({ primaryWorkspaceId: 'b', activeWorkspaceIds: ['b'] });

      const removed = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/b`, { method: 'DELETE', headers });
      expect(removed.status).toBe(200);
      expect((await removed.json()).selection).toEqual({ primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] });
    } finally {
      await projectsServer.close();
    }
  });


  it('exposes bounded read-only Goal Workspace cleanup evaluations with no-store semantics', async () => {
    const evaluation = {
      workspaceId: 'goal-workspace-a',
      goalId: 'goal-a',
      disposition: 'retention_pending' as const,
      blockers: [],
      workspaceAvailable: true,
      writerLeaseActive: false,
      durableReferenceState: 'clear' as const,
      retentionStartedAt: '2026-10-07T00:00:00.000Z',
      retentionEligibleAt: '2026-10-08T00:00:00.000Z',
      retentionRemainingMs: 43_200_000,
    };
    const workspaceControl = {
      list: async (): Promise<readonly WebWorkspaceSummary[]> => [],
      selection: async (): Promise<null> => null,
      activate: async (): Promise<WebWorkspaceSelectionSnapshot> => ({ primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] }),
      deactivate: async (): Promise<WebWorkspaceSelectionSnapshot> => ({ primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] }),
      setPrimary: async (): Promise<WebWorkspaceSelectionSnapshot> => ({ primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] }),
      remove: async (): Promise<null> => null,
      cleanupEvaluations: async (): Promise<readonly (typeof evaluation)[]> => [evaluation],
    };
    const projectsServer = new ControlPlaneServer({ port: 0, gateway, capabilityToken, workspaceControl });
    await projectsServer.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/cleanup-evaluations`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ evaluations: [evaluation] });
    } finally {
      await projectsServer.close();
    }

    const unavailable = await fetch(`http://127.0.0.1:${port}/api/workspaces/cleanup-evaluations`);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: 'Workspace cleanup evaluation service is unavailable' });
  });

  it('summarizes open goals per project without eagerly loading goal details, then lazy-loads and continues one goal', async () => {
    let selection = { primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] as string[] };
    let listOpenCalls = 0;
    let preferredGoalId: string | null = null;
    const goal: WebGoalSummary = {
      goalId: 'goal-a',
      goalKey: 'ship-project-goals',
      objective: 'Expose unfinished durable goals in the Projects view.',
      status: 'active',
      currentPhase: 'frontend',
      progress: { completed: 2, total: 4 },
      blockers: ['Waiting for UI verification'],
      nextAction: 'Finish the project goal drawer.',
      steps: [
        { id: 'inspect', title: 'Inspect current APIs', status: 'completed' },
        { id: 'frontend', title: 'Build project goal drawer', status: 'active' },
      ],
      updatedAt: '2026-09-16T01:00:00.000Z',
    };
    const workspaceControl = {
      list: async (): Promise<readonly WebWorkspaceSummary[]> => [
        { id: 'a', displayName: 'Project A', rootPath: '/projects/a', realRootPath: '/projects/a' },
      ],
      selection: async (): Promise<WebWorkspaceSelectionSnapshot> => selection,
      activate: async (workspaceId: string): Promise<WebWorkspaceSelectionSnapshot> => {
        if (!selection.activeWorkspaceIds.includes(workspaceId)) selection = { ...selection, activeWorkspaceIds: [...selection.activeWorkspaceIds, workspaceId] };
        return selection;
      },
      deactivate: async (): Promise<WebWorkspaceSelectionSnapshot> => selection,
      setPrimary: async (): Promise<WebWorkspaceSelectionSnapshot> => selection,
      remove: async (): Promise<WebWorkspaceSelectionSnapshot> => selection,
    };
    const goalControl = {
      countOpen: async (workspaceId: string): Promise<number> => workspaceId === 'a' ? 1 : 0,
      preferred: async (): Promise<string | null> => preferredGoalId,
      listOpen: async (): Promise<readonly WebGoalSummary[]> => {
        listOpenCalls += 1;
        return [goal];
      },
      continue: async (workspaceId: string, goalId: string): Promise<WebGoalSummary> => {
        if (workspaceId !== 'a' || goalId !== goal.goalId) throw new Error('Goal was not found');
        preferredGoalId = goalId;
        return goal;
      },
    };
    const projectsServer = new ControlPlaneServer({ port: 0, gateway, capabilityToken, workspaceControl, goalControl });
    await projectsServer.listen();
    try {
      const listed = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces`);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({
        workspaces: [{ id: 'a', openGoalCount: 1, preferredGoalId: null }],
      });
      expect(listOpenCalls).toBe(0);

      const goals = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/a/goals`);
      expect(goals.status).toBe(200);
      expect(await goals.json()).toEqual({ goals: [goal], preferredGoalId: null });
      expect(listOpenCalls).toBe(1);

      const headers = { Origin: `http://127.0.0.1:${projectsServer.port}`, 'x-unified-mpc-capability': capabilityToken };
      const continued = await fetch(`http://127.0.0.1:${projectsServer.port}/api/workspaces/a/goals/goal-a/continue`, { method: 'PUT', headers });
      expect(continued.status).toBe(200);
      expect(await continued.json()).toMatchObject({
        goal: { goalId: 'goal-a', goalKey: 'ship-project-goals' },
        preferredGoalId: 'goal-a',
        selection: { primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] },
      });
    } finally {
      await projectsServer.close();
    }
  });

  it('carries the mutate gate posture with the goals, and reports a probe that cannot answer as absent rather than unblocked', async () => {
    const workspaceControl = {
      list: async (): Promise<readonly WebWorkspaceSummary[]> => [
        { id: 'a', displayName: 'Project A', rootPath: '/projects/a', realRootPath: '/projects/a' },
      ],
      selection: async (): Promise<WebWorkspaceSelectionSnapshot> => ({ primaryWorkspaceId: 'a', activeWorkspaceIds: ['a'] }),
    };
    const goalControl = {
      countOpen: async (): Promise<number> => 0,
      preferred: async (): Promise<string | null> => null,
      listOpen: async (): Promise<readonly WebGoalSummary[]> => [],
      continue: async (): Promise<WebGoalSummary> => { throw new Error('not used'); },
    };
    const projection = {
      phase: 'mutate' as const,
      mode: 'require_preparation',
      evaluated: false,
      blocked: true,
      blockers: [{ code: 'harness_inactive', clearedBy: 'Run workspace_bootstrap, then prepare_code_change for each path you will change' }],
      note: 'The runtime could not read this workspace harness state',
    };
    let askWorkspace: string | undefined;
    const answered = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      workspaceControl,
      goalControl,
      workflowGateProbe: async (workspaceId: string): Promise<typeof projection> => {
        askWorkspace = workspaceId;
        return projection;
      },
    });
    await answered.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${answered.port}/api/workspaces/a/goals`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ goals: [], preferredGoalId: null, workflowGate: projection });
      expect(askWorkspace).toBe('a');
    } finally {
      await answered.close();
    }

    const failing = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      workspaceControl,
      goalControl,
      workflowGateProbe: async (): Promise<never> => { throw new Error('profile store unavailable'); },
    });
    await failing.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${failing.port}/api/workspaces/a/goals`);
      expect(res.status).toBe(200);
      // Absent, not `blocked: false`: a projection the server could not produce must
      // never read as permission.
      expect(await res.json()).toEqual({ goals: [], preferredGoalId: null });
    } finally {
      await failing.close();
    }
  });

  it('enforces hard gating: POST /api/chatgpt-web/connect returns 412 Precondition Failed when bridge is STOPPED', async () => {
    expect(gateway.status().state).toBe('STOPPED');

    const res = await fetch(`http://127.0.0.1:${port}/api/chatgpt-web/connect`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
    });
    expect(res.status).toBe(412);
    const body = await res.json();
    expect(body.error).toContain('Bridge must be in BRIDGE_HEALTHY state');
  });

  it('allows POST /api/chatgpt-web/connect with 200 OK when bridge is BRIDGE_HEALTHY', async () => {
    await gateway.start();
    expect(gateway.status().state).toBe('BRIDGE_HEALTHY');

    const res = await fetch(`http://127.0.0.1:${port}/api/chatgpt-web/connect`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.leaseToken).toBeDefined();
    expect(body.tunnelUrl).toBeDefined();
    expect(body.mcpUrl).toBe('https://fixture.example.trycloudflare.com/mcp');
  });

  it('disconnects ChatGPT Web sessions with POST and leaves bridge healthy', async () => {
    await gateway.start();
    const headers = { Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken };
    await fetch(`http://127.0.0.1:${port}/api/chatgpt-web/connect`, { method: 'POST', headers });
    const res = await fetch(`http://127.0.0.1:${port}/api/chatgpt-web/disconnect`, { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect(gateway.status().state).toBe('BRIDGE_HEALTHY');
  });

  it('restores a persisted named tunnel to BRIDGE_HEALTHY when the control plane restarts', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
    ]);
    const secrets = new Map<string, string>([['cloudflare_tunnel_token', 'persisted-runtime-token']]);
    const restartGateway = new GatewayService({
      localPort: 18765,
      tunnelProviderFactory: (configuration) => async (): Promise<{ url: string; stop: () => Promise<void> }> => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });
    const restarted = new ControlPlaneServer({
      port: 0,
      gateway: restartGateway,
      capabilityToken,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
      secretStore: {
        get: async (key: string): Promise<string | null> => secrets.get(key) ?? null,
        set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); },
        delete: async (key: string): Promise<void> => { secrets.delete(key); },
      },
    });

    await restarted.listen();
    try {
      await expect.poll(() => restartGateway.status().state, { timeout: 1_500 }).toBe('SESSION_CONNECTED');
      expect(restartGateway.configuration()).toEqual({
        publicUrl: 'https://mcp.example.com',
        tunnelToken: 'persisted-runtime-token',
      });
      expect(settings.get('cloudflare_gateway_desired_state')).toBe('RUNNING');
      const supervision = await fetch(`http://127.0.0.1:${restarted.port}/_unified-mpc/gateway-supervision`);
      expect(supervision.status).toBe(200);
      expect(await supervision.json()).toMatchObject({
        status: 'connected',
        supervised: true,
        gatewayState: 'SESSION_CONNECTED',
      });
    } finally {
      await restarted.close();
    }
  });

  it('persists an explicit gateway stop and keeps the bridge stopped after restart', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
    ]);
    const secrets = new Map<string, string>([['cloudflare_tunnel_token', 'persisted-runtime-token']]);
    const settingsRepository = {
      get: (key: string): string | null => settings.get(key) ?? null,
      set: (key: string, value: string): void => { settings.set(key, value); },
      delete: (key: string): void => { settings.delete(key); },
    };
    const secretStore = {
      get: async (key: string): Promise<string | null> => secrets.get(key) ?? null,
      set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); },
      delete: async (key: string): Promise<void> => { secrets.delete(key); },
    };
    const createGateway = (): GatewayService => new GatewayService({
      localPort: 18765,
      tunnelProviderFactory: (configuration) => async () => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });

    const firstGateway = createGateway();
    const first = new ControlPlaneServer({ port: 0, gateway: firstGateway, capabilityToken, settingsRepository, secretStore });
    await first.listen();
    try {
      await expect.poll(() => firstGateway.status().state, { timeout: 1_500 }).toBe('SESSION_CONNECTED');
      const stopped = await fetch(`http://127.0.0.1:${first.port}/api/chatgpt-gateway/stop`, {
        method: 'POST',
        headers: { Origin: `http://127.0.0.1:${first.port}`, 'x-unified-mpc-capability': capabilityToken },
      });
      expect(stopped.status).toBe(200);
      expect(settings.get('cloudflare_gateway_desired_state')).toBe('STOPPED');
    } finally {
      await first.close();
    }

    const secondGateway = createGateway();
    const second = new ControlPlaneServer({ port: 0, gateway: secondGateway, capabilityToken, settingsRepository, secretStore });
    await second.listen();
    try {
      await expect.poll(() => secondGateway.configuration(), { timeout: 1_500 }).toEqual({
        publicUrl: 'https://mcp.example.com',
        tunnelToken: 'persisted-runtime-token',
      });
      expect(secondGateway.status().state).toBe('STOPPED');
      const supervision = await fetch(`http://127.0.0.1:${second.port}/_unified-mpc/gateway-supervision`);
      expect(supervision.status).toBe(200);
      expect(await supervision.json()).toMatchObject({
        status: 'stopped',
        supervised: false,
        gatewayState: 'STOPPED',
      });
    } finally {
      await second.close();
    }
  });

  it('persists an explicit gateway start and restores the bridge after restart', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
      ['cloudflare_gateway_desired_state', 'STOPPED'],
    ]);
    const secrets = new Map<string, string>([['cloudflare_tunnel_token', 'persisted-runtime-token']]);
    const settingsRepository = {
      get: (key: string): string | null => settings.get(key) ?? null,
      set: (key: string, value: string): void => { settings.set(key, value); },
      delete: (key: string): void => { settings.delete(key); },
    };
    const secretStore = {
      get: async (key: string): Promise<string | null> => secrets.get(key) ?? null,
      set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); },
      delete: async (key: string): Promise<void> => { secrets.delete(key); },
    };
    const createGateway = (): GatewayService => new GatewayService({
      localPort: 18765,
      tunnelProviderFactory: (configuration) => async () => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });

    const firstGateway = createGateway();
    const first = new ControlPlaneServer({ port: 0, gateway: firstGateway, capabilityToken, settingsRepository, secretStore });
    await first.listen();
    try {
      await expect.poll(() => firstGateway.configuration(), { timeout: 1_500 }).toEqual({
        publicUrl: 'https://mcp.example.com',
        tunnelToken: 'persisted-runtime-token',
      });
      expect(firstGateway.status().state).toBe('STOPPED');
      const started = await fetch(`http://127.0.0.1:${first.port}/api/chatgpt-gateway/start`, {
        method: 'POST',
        headers: { Origin: `http://127.0.0.1:${first.port}`, 'x-unified-mpc-capability': capabilityToken },
      });
      expect(started.status).toBe(200);
      expect(firstGateway.status().state).toBe('BRIDGE_HEALTHY');
      expect(settings.get('cloudflare_gateway_desired_state')).toBe('RUNNING');
    } finally {
      await first.close();
    }

    const secondGateway = createGateway();
    const second = new ControlPlaneServer({ port: 0, gateway: secondGateway, capabilityToken, settingsRepository, secretStore });
    await second.listen();
    try {
      await expect.poll(() => secondGateway.status().state, { timeout: 1_500 }).toBe('SESSION_CONNECTED');
    } finally {
      await second.close();
    }
  });

  it('retries persisted gateway startup when the origin is not ready yet', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
    ]);
    const secrets = new Map<string, string>([['cloudflare_tunnel_token', 'persisted-runtime-token']]);
    let probes = 0;
    const retryGateway = new GatewayService({
      localPort: 18765,
      healthAttempts: 1,
      tunnelProviderFactory: (configuration) => async (): Promise<{ url: string; stop: () => Promise<void> }> => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => { probes += 1; return probes === 1 ? 503 : 200; },
    });
    const restarted = new ControlPlaneServer({
      port: 0,
      gateway: retryGateway,
      capabilityToken,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
      secretStore: {
        get: async (key: string): Promise<string | null> => secrets.get(key) ?? null,
        set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); },
        delete: async (key: string): Promise<void> => { secrets.delete(key); },
      },
    });

    await restarted.listen();
    try {
      await expect.poll(() => retryGateway.status().state, { timeout: 1_500 }).toBe('SESSION_CONNECTED');
      expect(probes).toBeGreaterThanOrEqual(2);
    } finally {
      await restarted.close();
    }
  });

  it('retries an early-boot secret-store read failure in the same Web process', async () => {
    const settings = new Map<string, string>([
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
      ['cloudflare_gateway_desired_state', 'RUNNING'],
    ]);
    let secretReads = 0;
    const retryGateway = new GatewayService({
      localPort: 18765,
      tunnelProviderFactory: (configuration) => async (): Promise<{ url: string; stop: () => Promise<void> }> => ({
        url: configuration.publicUrl ?? 'https://missing.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => 200,
    });
    const restarted = new ControlPlaneServer({
      port: 0,
      gateway: retryGateway,
      capabilityToken,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
      secretStore: {
        get: async (key: string): Promise<string | null> => {
          secretReads += 1;
          if (secretReads === 1) throw new Error('Secret Service unavailable during early boot');
          return key === 'cloudflare_tunnel_token' ? 'persisted-runtime-token' : null;
        },
        set: async (): Promise<void> => {},
        delete: async (): Promise<void> => {},
      },
      gatewayRestoreRetryBaseMs: 5,
      gatewayRestoreRetryMaxMs: 10,
    });

    await restarted.listen();
    try {
      await expect.poll(() => retryGateway.status().state, { timeout: 1_500 }).toBe('SESSION_CONNECTED');
      expect(secretReads).toBeGreaterThanOrEqual(2);
      const status = await fetch(`http://127.0.0.1:${restarted.port}/api/status`);
      expect(await status.json()).toMatchObject({
        gatewayRestore: { state: 'connected' },
      });
    } finally {
      await restarted.close();
    }
  });

  it('persists non-secret settings, masks token, and rejects invalid wildcard allowlists', async () => {
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    const configured = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: { get: async (key: string): Promise<string | null> => secrets.get(key) ?? null, set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); }, delete: async (key: string): Promise<void> => { secrets.delete(key); } },
    });
    await configured.listen();
    try {
      const headers = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const saved = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, { method: 'POST', headers, body: JSON.stringify({ publicUrl: 'https://mcp.example.com', tunnelToken: 'not-returned', allowedHostnames: ['mcp.example.com'], allowedOrigins: ['https://mcp.example.com'] }) });
      expect(saved.status).toBe(200);
      expect(await saved.text()).not.toContain('not-returned');
      expect(secrets.get('cloudflare_tunnel_token')).toBe('not-returned');
      const read = await fetch(`http://127.0.0.1:${configured.port}/api/settings`);
      const readBody = await read.json();
      expect(readBody).toMatchObject({
        settings: { tunnelTokenConfigured: true, allowedHostnames: ['mcp.example.com'] },
        persistence: {
          state: 'partial',
          nonSecretConfigured: false,
          tunnelToken: { configured: true, present: true },
          apiToken: { configured: false, present: false },
        },
      });
      expect(JSON.stringify(readBody)).not.toContain('not-returned');
      const invalid = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, { method: 'POST', headers, body: JSON.stringify({ allowedHostnames: ['*'] }) });
      expect(invalid.status).toBe(400);
    } finally { await configured.close(); }
  });

  it('reconciles Cloudflare from user input, stores both secrets securely, and starts gateway', async () => {
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    let capturedToken = '';
    let capturedSetup: Record<string, string> | undefined;
    const configured = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: { get: async (key: string): Promise<string | null> => secrets.get(key) ?? null, set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); }, delete: async (key: string): Promise<void> => { secrets.delete(key); } },
      cloudflareReconciler: { reconcile: async (apiToken: string, setup: Record<string, string>): Promise<{ tunnelId: string; tunnelToken: string; zoneId: string; hostname: string }> => {
        capturedToken = apiToken;
        capturedSetup = setup;
        return { tunnelId: 'remote-id', tunnelToken: 'runtime-token', zoneId: 'zone-id', hostname: 'mcp.example.com' };
      } } as never,
    });
    await configured.listen();
    try {
      const headers = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const response = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accountId: '0123456789abcdef0123456789abcdef',
          zoneName: 'example.com',
          tunnelName: 'user-tunnel',
          publicUrl: 'https://mcp.example.com',
          originUrl: 'http://127.0.0.1:18765',
          apiToken: 'user-api-token',
          allowedHostnames: ['mcp.example.com'],
          allowedOrigins: ['https://mcp.example.com'],
        }),
      });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).not.toContain('user-api-token');
      expect(body).not.toContain('runtime-token');
      expect(capturedToken).toBe('user-api-token');
      expect(capturedSetup).toMatchObject({ tunnelName: 'user-tunnel', publicUrl: 'https://mcp.example.com', originUrl: 'http://127.0.0.1:18765' });
      expect(secrets).toEqual(new Map([['cloudflare_api_token', 'user-api-token'], ['cloudflare_tunnel_token', 'runtime-token']]));
      expect(settings.get('cloudflare_account_id')).toBe('0123456789abcdef0123456789abcdef');
      expect(settings.get('cloudflare_remote_tunnel_id')).toBe('remote-id');
      expect(settings.get('cloudflare_gateway_desired_state')).toBe('RUNNING');
      expect(gateway.status().state).toBe('BRIDGE_HEALTHY');

      const persisted = await fetch(`http://127.0.0.1:${configured.port}/api/settings`);
      const persistedText = await persisted.text();
      expect(persistedText).not.toContain('user-api-token');
      expect(persistedText).not.toContain('runtime-token');
      expect(JSON.parse(persistedText)).toMatchObject({
        persistence: {
          state: 'loaded',
          nonSecretConfigured: true,
          tunnelToken: { configured: true, present: true },
          apiToken: { configured: true, present: true },
        },
      });
    } finally { await configured.close(); }
  });

  it('forwards inbound traceparent to Cloudflare reconcile, gateway, and secret calls, dropping malformed or absent traces', async () => {
    const traceId = 'abcdef0123456789abcdef0123456789';
    const reconcilerTraceIds: Array<string | undefined> = [];
    const secretTraceIds: Array<string | undefined> = [];
    const providerTraceIds: Array<string | undefined> = [];
    const probeTraceIds: Array<string | undefined> = [];
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    const tracedGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (requestTraceId?: string): Promise<{ url: string; stop(): Promise<void> }> => {
        providerTraceIds.push(requestTraceId);
        return { url: 'https://mcp.example.com', stop: async (): Promise<void> => {} };
      },
      healthProbe: async (_url: string, _timeoutMs: number, requestTraceId?: string): Promise<number> => {
        probeTraceIds.push(requestTraceId);
        return 200;
      },
    });
    const configured = new ControlPlaneServer({
      port: 0,
      gateway: tracedGateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: {
        get: async (key: string, traceId?: string): Promise<string | null> => { secretTraceIds.push(traceId); return secrets.get(key) ?? null; },
        set: async (key: string, value: string, traceId?: string): Promise<void> => { secretTraceIds.push(traceId); secrets.set(key, value); },
        delete: async (key: string, traceId?: string): Promise<void> => { secretTraceIds.push(traceId); secrets.delete(key); },
      },
      cloudflareReconciler: {
        reconcile: async (_apiToken: string, _setup: Record<string, string>, traceId?: string): Promise<{ tunnelId: string; tunnelToken: string; zoneId: string; hostname: string }> => {
          reconcilerTraceIds.push(traceId);
          return { tunnelId: 'remote-id', tunnelToken: 'runtime-token', zoneId: 'zone-id', hostname: 'mcp.example.com' };
        },
      } as never,
    });
    await configured.listen();
    try {
      const body = JSON.stringify({
        accountId: '0123456789abcdef0123456789abcdef',
        zoneName: 'example.com',
        tunnelName: 'user-tunnel',
        publicUrl: 'https://mcp.example.com',
        originUrl: 'http://127.0.0.1:18765',
        apiToken: 'user-api-token',
        allowedHostnames: ['mcp.example.com'],
        allowedOrigins: ['https://mcp.example.com'],
      });
      const baseHeaders = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const valid = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: `00-${traceId}-1234567890abcdef-01` },
        body,
      });
      expect(valid.status).toBe(200);
      expect(reconcilerTraceIds).toEqual([traceId]);
      expect(secretTraceIds.length).toBeGreaterThan(0);
      expect(secretTraceIds.every((id) => id === traceId)).toBe(true);
      expect(providerTraceIds).toEqual([traceId]);
      expect(probeTraceIds).toEqual([traceId]);

      const malformed = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: 'not-a-valid-traceparent' },
        body,
      });
      expect(malformed.status).toBe(200);
      expect(reconcilerTraceIds).toEqual([traceId, undefined]);
      expect(providerTraceIds).toEqual([traceId, undefined]);
      expect(probeTraceIds).toEqual([traceId, undefined]);

      const absent = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers: baseHeaders,
        body,
      });
      expect(absent.status).toBe(200);
      expect(reconcilerTraceIds).toEqual([traceId, undefined, undefined]);
      expect(providerTraceIds).toEqual([traceId, undefined, undefined]);
      expect(probeTraceIds).toEqual([traceId, undefined, undefined]);
    } finally {
      await tracedGateway.stop().catch(() => undefined);
      await configured.close();
    }
  });

  it('forwards inbound traceparent to gateway start and settings updates, dropping malformed or absent traces', async () => {
    const traceId = 'abcdef0123456789abcdef0123456789';
    const providerTraceIds: Array<string | undefined> = [];
    const probeTraceIds: Array<string | undefined> = [];
    const secretTraceIds: Array<string | undefined> = [];
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    const tracedGateway = new GatewayService({
      localPort: 0,
      tunnelProvider: async (requestTraceId?: string): Promise<{ url: string; stop(): Promise<void> }> => {
        providerTraceIds.push(requestTraceId);
        return { url: 'https://fixture.example.trycloudflare.com', stop: async (): Promise<void> => {} };
      },
      healthProbe: async (_url: string, _timeoutMs: number, requestTraceId?: string): Promise<number> => {
        probeTraceIds.push(requestTraceId);
        return 200;
      },
    });
    const configured = new ControlPlaneServer({
      port: 0,
      gateway: tracedGateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: {
        get: async (key: string, traceId?: string): Promise<string | null> => { secretTraceIds.push(traceId); return secrets.get(key) ?? null; },
        set: async (key: string, value: string, traceId?: string): Promise<void> => { secretTraceIds.push(traceId); secrets.set(key, value); },
        delete: async (key: string, traceId?: string): Promise<void> => { secretTraceIds.push(traceId); secrets.delete(key); },
      },
    });
    await configured.listen();
    try {
      const baseHeaders = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const start = await fetch(`http://127.0.0.1:${configured.port}/api/chatgpt-gateway/start`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: `00-${traceId}-1234567890abcdef-01` },
      });
      expect(start.status).toBe(200);
      expect(providerTraceIds).toEqual([traceId]);
      expect(probeTraceIds).toEqual([traceId]);
      await fetch(`http://127.0.0.1:${configured.port}/api/chatgpt-gateway/stop`, { method: 'POST', headers: baseHeaders });

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      const malformedStart = await fetch(`http://127.0.0.1:${configured.port}/api/chatgpt-gateway/start`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: 'not-a-valid-traceparent' },
      });
      expect(malformedStart.status).toBe(200);
      expect(providerTraceIds).toEqual([undefined]);
      expect(probeTraceIds).toEqual([undefined]);
      await fetch(`http://127.0.0.1:${configured.port}/api/chatgpt-gateway/stop`, { method: 'POST', headers: baseHeaders });

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      const absentStart = await fetch(`http://127.0.0.1:${configured.port}/api/chatgpt-gateway/start`, {
        method: 'POST',
        headers: baseHeaders,
      });
      expect(absentStart.status).toBe(200);
      expect(providerTraceIds).toEqual([undefined]);
      expect(probeTraceIds).toEqual([undefined]);

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      secretTraceIds.length = 0;
      const validSettings = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: `00-${traceId}-1234567890abcdef-01` },
        body: JSON.stringify({ publicUrl: 'https://mcp.example.com', tunnelToken: 'new-token-value' }),
      });
      expect(validSettings.status).toBe(200);
      expect(providerTraceIds).toEqual([traceId]);
      expect(probeTraceIds).toEqual([traceId]);
      expect(secretTraceIds).toEqual([traceId]);

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      secretTraceIds.length = 0;
      const configuredTokenSettings = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: `00-${traceId}-1234567890abcdef-01` },
        body: JSON.stringify({ publicUrl: 'https://mcp.example.edu' }),
      });
      expect(configuredTokenSettings.status).toBe(200);
      expect(providerTraceIds).toEqual([traceId]);
      expect(probeTraceIds).toEqual([traceId]);
      expect(secretTraceIds).toEqual([traceId]);

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      secretTraceIds.length = 0;
      const malformedSettings = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        method: 'POST',
        headers: { ...baseHeaders, traceparent: 'not-a-valid-traceparent' },
        body: JSON.stringify({ publicUrl: 'https://mcp.example.org' }),
      });
      expect(malformedSettings.status).toBe(200);
      expect(providerTraceIds).toEqual([undefined]);
      expect(probeTraceIds).toEqual([undefined]);
      expect(secretTraceIds).toEqual([undefined]);

      providerTraceIds.length = 0;
      probeTraceIds.length = 0;
      secretTraceIds.length = 0;
      const absentSettings = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ publicUrl: 'https://mcp.example.net' }),
      });
      expect(absentSettings.status).toBe(200);
      expect(providerTraceIds).toEqual([undefined]);
      expect(probeTraceIds).toEqual([undefined]);
      expect(secretTraceIds).toEqual([undefined]);
    } finally {
      await tracedGateway.stop().catch(() => undefined);
      await configured.close();
    }
  });

  it('forwards inbound traceparent to GET settings secret reads, dropping malformed or absent traces', async () => {
    const traceId = 'abcdef0123456789abcdef0123456789';
    const secretTraceIds: Array<string | undefined> = [];
    const settings = new Map<string, string>();
    const configured = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService({ localPort: 0 }),
      capabilityToken,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
      secretStore: {
        get: async (_key: string, traceId?: string): Promise<string | null> => {
          secretTraceIds.push(traceId);
          return null;
        },
        set: async (): Promise<void> => {},
        delete: async (): Promise<void> => {},
      },
    });
    await configured.listen();
    try {
      const baseHeaders = { Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const valid = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        headers: { ...baseHeaders, traceparent: `00-${traceId}-1234567890abcdef-01` },
      });
      expect(valid.status).toBe(200);
      expect(secretTraceIds).toEqual([traceId, traceId]);

      secretTraceIds.length = 0;
      const malformed = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        headers: { ...baseHeaders, traceparent: 'not-a-valid-traceparent' },
      });
      expect(malformed.status).toBe(200);
      expect(secretTraceIds).toEqual([undefined, undefined]);

      secretTraceIds.length = 0;
      const absent = await fetch(`http://127.0.0.1:${configured.port}/api/settings`, {
        headers: baseHeaders,
      });
      expect(absent.status).toBe(200);
      expect(secretTraceIds).toEqual([undefined, undefined]);
    } finally {
      await configured.close();
    }
  });

  it('reports never-configured and secret-load-failed persistence states without exposing secret values', async () => {
    const empty = new Map<string, string>();
    const neverConfigured = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => empty.get(key) ?? null, set: (key: string, value: string): void => { empty.set(key, value); }, delete: (key: string): void => { empty.delete(key); } },
      secretStore: { get: async (): Promise<string | null> => null, set: async (): Promise<void> => {}, delete: async (): Promise<void> => {} },
    });
    await neverConfigured.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${neverConfigured.port}/api/settings`);
      expect(await response.json()).toMatchObject({
        persistence: {
          state: 'never_configured',
          nonSecretConfigured: false,
          tunnelToken: { configured: false, present: false },
          apiToken: { configured: false, present: false },
        },
      });
    } finally {
      await neverConfigured.close();
    }

    const persistedSettings = new Map<string, string>([
      ['cloudflare_account_id', '0123456789abcdef0123456789abcdef'],
      ['cloudflare_zone_name', 'example.com'],
      ['cloudflare_tunnel_name', 'user-tunnel'],
      ['cloudflare_public_url', 'https://mcp.example.com'],
      ['cloudflare_origin_url', 'http://127.0.0.1:18765'],
      ['mcp_allowed_hostnames', 'mcp.example.com'],
      ['mcp_allowed_origins', 'https://mcp.example.com'],
      ['cloudflare_tunnel_token_configured', 'true'],
      ['cloudflare_api_token_configured', 'true'],
    ]);
    const loadFailed = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => persistedSettings.get(key) ?? null, set: (key: string, value: string): void => { persistedSettings.set(key, value); }, delete: (key: string): void => { persistedSettings.delete(key); } },
      secretStore: {
        get: async (key: string): Promise<string | null> => {
          if (key === 'cloudflare_api_token') throw new Error('fixture secret service unavailable: secret-value');
          return key === 'cloudflare_tunnel_token' ? 'not-returned-secret' : null;
        },
        set: async (): Promise<void> => {},
        delete: async (): Promise<void> => {},
      },
    });
    await loadFailed.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${loadFailed.port}/api/settings`);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('not-returned-secret');
      expect(text).not.toContain('secret-value');
      expect(JSON.parse(text)).toMatchObject({
        settings: {
          accountId: '0123456789abcdef0123456789abcdef',
          cloudflareApiTokenConfigured: true,
          tunnelTokenConfigured: true,
        },
        persistence: {
          state: 'load_failed',
          nonSecretConfigured: true,
          tunnelToken: { configured: true, present: true },
          apiToken: { configured: true, present: null },
        },
      });
    } finally {
      await loadFailed.close();
    }
  });

  it('keeps user-submitted Cloudflare settings when reconcile fails so the form stays prefilled', async () => {
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    const configured = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: { get: async (key: string): Promise<string | null> => secrets.get(key) ?? null, set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); }, delete: async (key: string): Promise<void> => { secrets.delete(key); } },
      cloudflareReconciler: { reconcile: async (): Promise<{ tunnelId: string; tunnelToken: string; zoneId: string; hostname: string }> => { throw new Error('Cloudflare zone was not found or is not active'); } } as never,
    });
    await configured.listen();
    try {
      const headers = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const response = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accountId: '0123456789abcdef0123456789abcdef',
          zoneName: 'example.com',
          tunnelName: 'user-tunnel',
          publicUrl: 'https://mcp.example.com',
          originUrl: 'http://127.0.0.1:18765',
          apiToken: 'user-api-token',
          allowedHostnames: ['mcp.example.com'],
          allowedOrigins: ['https://mcp.example.com'],
        }),
      });
      expect(response.status).toBe(400);
      expect(settings.get('cloudflare_account_id')).toBe('0123456789abcdef0123456789abcdef');
      expect(settings.get('cloudflare_zone_name')).toBe('example.com');
      expect(settings.get('cloudflare_tunnel_name')).toBe('user-tunnel');
      expect(settings.get('cloudflare_public_url')).toBe('https://mcp.example.com');
      expect(settings.get('cloudflare_origin_url')).toBe('http://127.0.0.1:18765');
      expect(settings.get('mcp_allowed_hostnames')).toBe('mcp.example.com');
      expect(settings.get('mcp_allowed_origins')).toBe('https://mcp.example.com');
      expect(settings.get('cloudflare_remote_tunnel_id')).toBeUndefined();
      expect(settings.get('cloudflare_api_token_configured')).toBeUndefined();
      expect(secrets.size).toBe(0);
    } finally { await configured.close(); }
  });

  it('reuses the stored Cloudflare API token when the request omits it', async () => {
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    let capturedToken = '';
    const configured = new ControlPlaneServer({
      port: 0,
      gateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: { get: async (key: string): Promise<string | null> => secrets.get(key) ?? null, set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); }, delete: async (key: string): Promise<void> => { secrets.delete(key); } },
      cloudflareReconciler: { reconcile: async (apiToken: string): Promise<{ tunnelId: string; tunnelToken: string; zoneId: string; hostname: string }> => { capturedToken = apiToken; return { tunnelId: 'remote-id', tunnelToken: 'runtime-token', zoneId: 'zone-id', hostname: 'mcp.example.com' }; } } as never,
    });
    secrets.set('cloudflare_api_token', 'stored-api-token');
    await configured.listen();
    try {
      const headers = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken };
      const response = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accountId: '0123456789abcdef0123456789abcdef',
          zoneName: 'example.com',
          tunnelName: 'user-tunnel',
          publicUrl: 'https://mcp.example.com',
          originUrl: 'http://127.0.0.1:18765',
          allowedHostnames: ['mcp.example.com'],
          allowedOrigins: ['https://mcp.example.com'],
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('stored-api-token');
      expect(capturedToken).toBe('stored-api-token');
      expect(secrets.get('cloudflare_api_token')).toBe('stored-api-token');
      expect(secrets.get('cloudflare_tunnel_token')).toBe('runtime-token');
      expect(settings.get('cloudflare_api_token_configured')).toBe('true');
    } finally { await configured.close(); }
  });

  it('persists Cloudflare allowlists before health probe', async () => {
    const settings = new Map<string, string>();
    const secrets = new Map<string, string>();
    let probeSawConfiguredHostname = false;
    const probeGateway = new GatewayService({
      localPort: 18765,
      tunnelProvider: async (): Promise<{ readonly url: string; stop(): Promise<void> }> => ({
        url: 'https://mcp.example.com',
        stop: async (): Promise<void> => {},
      }),
      healthProbe: async (): Promise<number> => {
        probeSawConfiguredHostname = settings.get('mcp_allowed_hostnames') === 'mcp.example.com';
        return probeSawConfiguredHostname ? 200 : 403;
      },
    });
    const configured = new ControlPlaneServer({
      port: 0,
      gateway: probeGateway,
      capabilityToken,
      settingsRepository: { get: (key: string): string | null => settings.get(key) ?? null, set: (key: string, value: string): void => { settings.set(key, value); }, delete: (key: string): void => { settings.delete(key); } },
      secretStore: { get: async (key: string): Promise<string | null> => secrets.get(key) ?? null, set: async (key: string, value: string): Promise<void> => { secrets.set(key, value); }, delete: async (key: string): Promise<void> => { secrets.delete(key); } },
      cloudflareReconciler: { reconcile: async (): Promise<{ tunnelId: string; tunnelToken: string; zoneId: string; hostname: string }> => ({ tunnelId: 'remote-id', tunnelToken: 'runtime-token', zoneId: 'zone-id', hostname: 'mcp.example.com' }) } as never,
    });
    await configured.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${configured.port}/api/cloudflare/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${configured.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({
          accountId: '0123456789abcdef0123456789abcdef',
          zoneName: 'example.com',
          tunnelName: 'user-tunnel',
          publicUrl: 'https://mcp.example.com',
          originUrl: 'http://127.0.0.1:18765',
          apiToken: 'user-api-token',
          allowedHostnames: ['mcp.example.com'],
          allowedOrigins: ['https://mcp.example.com'],
        }),
      });
      expect(response.status).toBe(200);
      expect(probeSawConfiguredHostname).toBe(true);
    } finally { await configured.close(); }
  });

  it('lists servers with opaque IDs and prunes by ownership proof, never request PID', async () => {
    let captured: Record<string, unknown> | undefined;
    const serverCatalog = {
      discover: async () => [{
        name: 'owned-server',
        source: 'unified-mpc-registry',
        enabled: true,
        excluded: false,
        config: { command: 'node' },
      }],
    } as unknown as McpConfigLoader;
    const pruner = {
      pruneServer: async (input: Record<string, unknown>) => {
        captured = input;
        return {
          ok: true as const,
          value: { name: String(input.name), updatedConfigFiles: [], processTerminated: false, removedPaths: [], recoveryStatus: 'completed', recoveryIds: [], legacyDuplicates: [] },
        };
      },
    } as unknown as PrunerService;
    const ownedServer = new ControlPlaneServer({ port: 0, gateway, serverCatalog, pruner, capabilityToken });
    await ownedServer.listen();
    try {
      const listed = await fetch(`http://127.0.0.1:${ownedServer.port}/api/servers`);
      expect(listed.status).toBe(200);
      const server = (await listed.json()).servers[0];
      expect(server.serverId).toMatch(/^server_/);
      expect(server).not.toHaveProperty('pid');

      const pruned = await fetch(`http://127.0.0.1:${ownedServer.port}/api/servers/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ownedServer.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({ serverId: server.serverId, pid: process.pid }),
      });
      expect(pruned.status).toBe(200);
      expect(captured).toEqual({ name: 'owned-server', targets: ['unified-mpc'] });
    } finally {
      await ownedServer.close();
    }
  });

  it('exposes canonical installed extension diagnostics from the parent-owned registry', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-canonical-extension-diagnostics-'));
    const dataDir = path.join(root, 'data');
    const registry = new CanonicalExtensionRegistry({ dataDir });
    const saved = await registry.save({
      entries: [
        {
          kind: 'skill',
          id: 'skill:diagnostic-skill',
          name: 'diagnostic-skill',
          fingerprint: 'a'.repeat(64),
          enabled: true,
          compatibility: { platforms: ['linux'], requiresCommands: ['git'] },
          compatibilityState: 'compatible',
          conflict: false,
          variantFingerprints: ['a'.repeat(64)],
          provenance: [{
            originType: 'github',
            origin: 'https://github.com/example/diagnostic-skill.git',
            revision: 'abc123',
            contentSha256: 'a'.repeat(64),
          }],
        },
        {
          kind: 'mcp_server',
          id: 'mcp:diagnostic-mcp',
          name: 'diagnostic-mcp',
          fingerprint: 'b'.repeat(64),
          enabled: false,
          compatibility: { platforms: ['linux'], architectures: ['x64'] },
          compatibilityState: 'incompatible_architecture',
          conflict: false,
          variantFingerprints: ['b'.repeat(64)],
          provenance: [{
            originType: 'managed',
            origin: 'unified-mpc:mcp_install',
          }],
        },
      ],
    });
    expect(saved.ok).toBe(true);

    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
    });
    await dynamic.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${dynamic.port}/api/extensions/canonical`);
      expect(response.status).toBe(200);
      const body = await response.json() as {
        registryGeneration: number;
        skills: {
          entries: readonly Record<string, unknown>[];
          activeGeneration: null | { activeGenerationId: string };
        };
        mcpServers: {
          entries: readonly Record<string, unknown>[];
          activeGeneration: null | { activeGenerationId: string };
        };
      };
      expect(body.registryGeneration).toBe(1);
      expect(body.skills.activeGeneration).toBeNull();
      expect(body.mcpServers.activeGeneration).toBeNull();
      expect(body.skills.entries).toEqual([
        expect.objectContaining({
          id: 'skill:diagnostic-skill',
          compatibilityState: 'compatible',
          provenance: [expect.objectContaining({
            originType: 'github',
            revision: 'abc123',
          })],
        }),
      ]);
      expect(body.mcpServers.entries).toEqual([
        expect.objectContaining({
          id: 'mcp:diagnostic-mcp',
          enabled: false,
          compatibilityState: 'incompatible_architecture',
          provenance: [expect.objectContaining({
            originType: 'managed',
            origin: 'unified-mpc:mcp_install',
          })],
        }),
      ]);
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves only the active canonical Skill generation after cutover', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-active-canonical-generation-'));
    const dataDir = path.join(root, 'data');
    const legacySkillRoot = path.join(dataDir, 'extensions', 'skills', 'legacy-web-skill');
    const sourcePath = path.join(root, 'migration-source');
    await mkdir(legacySkillRoot, { recursive: true });
    await mkdir(sourcePath, { recursive: true });
    await writeFile(
      path.join(legacySkillRoot, 'SKILL.md'),
      '---\nname: legacy-web-skill\ndescription: Legacy Web Skill\n---\n# Legacy\n',
      'utf8',
    );
    await writeFile(
      path.join(sourcePath, 'SKILL.md'),
      '---\nname: canonical-web-skill\ndescription: Canonical Web Skill\n---\n# Canonical\n',
      'utf8',
    );
    await writeFile(path.join(sourcePath, 'helper.txt'), 'canonical helper\n', 'utf8');

    const fingerprint = await fingerprintCanonicalSkillDirectory(sourcePath);
    expect(fingerprint.ok).toBe(true);
    if (!fingerprint.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'skill',
      id: 'skill:canonical-web-skill',
      name: 'canonical-web-skill',
      fingerprint: fingerprint.value,
      enabled: true,
      sourcePath,
      provenance: {
        originType: 'client-import',
        origin: sourcePath,
        sourceClient: 'cline',
      },
      compatibility: { platforms: ['linux'] },
    }], {
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['git']),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const staged = await new CanonicalSkillMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const activated = await new CanonicalSkillMigrationCutoverStateStore({ dataDir })
      .activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);

    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
    });
    await dynamic.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect(response.status).toBe(200);
      const body = await response.json() as { skills: readonly { name: string; source: string }[] };
      expect(body.skills).toEqual([
        expect.objectContaining({
          name: 'canonical-web-skill',
          source: 'unified-mpc-skills',
        }),
      ]);
      expect(body.skills.some((skill) => skill.name === 'legacy-web-skill')).toBe(false);

      const diagnosticsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/extensions/canonical`);
      expect(diagnosticsResponse.status).toBe(200);
      const diagnostics = await diagnosticsResponse.json() as {
        registryGeneration: number;
        skills: {
          entries: readonly { id: string; compatibilityState: string; provenance: readonly { sourceClient?: string }[] }[];
          activeGeneration: null | {
            activeGenerationId: string;
            managedRoot: string;
            stagedCount: number;
            skippedCount: number;
          };
        };
        mcpServers: { activeGeneration: null | { activeGenerationId: string } };
      };
      expect(diagnostics.skills.activeGeneration).toMatchObject({
        activeGenerationId: staged.value.generationId,
        managedRoot: path.join(staged.value.generationPath, 'skills'),
        stagedCount: 1,
        skippedCount: 0,
      });
      expect(diagnostics.mcpServers.activeGeneration).toBeNull();
      expect(diagnostics.registryGeneration).toBe(1);
      expect(diagnostics.skills.entries).toEqual([
        expect.objectContaining({
          id: 'skill:canonical-web-skill',
          compatibilityState: 'compatible',
          provenance: [expect.objectContaining({ sourceClient: 'cline' })],
        }),
      ]);
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed in Web Skill discovery when the active canonical generation is corrupt', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-corrupt-canonical-generation-'));
    const dataDir = path.join(root, 'data');
    const legacySkillRoot = path.join(dataDir, 'extensions', 'skills', 'legacy-web-skill');
    const sourcePath = path.join(root, 'migration-source');
    await mkdir(legacySkillRoot, { recursive: true });
    await mkdir(sourcePath, { recursive: true });
    await writeFile(
      path.join(legacySkillRoot, 'SKILL.md'),
      '---\nname: legacy-web-skill\ndescription: Legacy Web Skill\n---\n# Legacy\n',
      'utf8',
    );
    await writeFile(
      path.join(sourcePath, 'SKILL.md'),
      '---\nname: canonical-web-skill\ndescription: Canonical Web Skill\n---\n# Canonical\n',
      'utf8',
    );
    await writeFile(path.join(sourcePath, 'helper.txt'), 'canonical helper\n', 'utf8');

    const fingerprint = await fingerprintCanonicalSkillDirectory(sourcePath);
    expect(fingerprint.ok).toBe(true);
    if (!fingerprint.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'skill',
      id: 'skill:canonical-web-skill',
      name: 'canonical-web-skill',
      fingerprint: fingerprint.value,
      enabled: true,
      sourcePath,
      provenance: {
        originType: 'client-import',
        origin: sourcePath,
        sourceClient: 'cline',
      },
      compatibility: { platforms: ['linux'] },
    }], {
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['git']),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const staged = await new CanonicalSkillMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const store = new CanonicalSkillMigrationCutoverStateStore({ dataDir });
    const activated = await store.activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);
    if (!activated.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    await writeFile(
      path.join(staged.value.generationPath, staged.value.stagedSkills[0]!.relativePath, 'helper.txt'),
      'corrupt after activation\n',
      'utf8',
    );

    const settings = new Map<string, string>([
      ['extensions', JSON.stringify({
        mode: 'enable_all',
        disabledServers: [],
        enabledServers: [],
        disabledSkillRoots: [],
        extraSkillRoots: [],
        extraMcpServers: {},
        mandatoryMcpServers: [],
        policies: [{
          id: 'legacy-skill-policy',
          resourceId: 'legacy-web-skill',
          resourceType: 'skill',
          mandatory: true,
          enforcement: 'EVERY_SESSION',
          directive: 'Legacy Skill must not satisfy policy after canonical cutover.',
        }],
      })],
    ]);
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const skillsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect(skillsResponse.status).toBe(500);
      const skillsBody = await skillsResponse.json() as { ok: boolean; error?: { code?: string; message?: string } };
      expect(skillsBody).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringContaining('fingerprint'),
        },
      });

      const policiesResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/policies`);
      expect(policiesResponse.status).toBe(200);
      const policiesBody = await policiesResponse.json() as {
        ready: boolean;
        policies: readonly {
          id: string;
          available: boolean;
          resolvedResourceId?: string;
        }[];
      };
      expect(policiesBody.ready).toBe(false);
      const legacyPolicy = policiesBody.policies.find((policy) => policy.id === 'legacy-skill-policy');
      expect(legacyPolicy).toEqual(expect.objectContaining({
        id: 'legacy-skill-policy',
        available: false,
      }));
      expect(legacyPolicy).not.toHaveProperty('resolvedResourceId');

      const diagnosticsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/extensions/canonical`);
      expect(diagnosticsResponse.status).toBe(500);
      const diagnosticsBody = await diagnosticsResponse.json() as { ok: boolean; error?: { code?: string; message?: string } };
      expect(diagnosticsBody).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringContaining('fingerprint'),
        },
      });
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves only the active canonical MCP generation after cutover', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-active-canonical-mcp-'));
    const dataDir = path.join(root, 'data');
    const registryDir = path.join(dataDir, 'extensions', 'mcp');
    await mkdir(registryDir, { recursive: true });
    await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
      mcpServers: { 'legacy-web-mcp': { command: 'node', args: ['legacy.js'] } },
    }), 'utf8');

    const canonicalConfig = { command: 'node', args: ['canonical-web.js'] };
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'mcp_server',
      id: 'mcp:canonical-web-mcp',
      name: 'canonical-web-mcp',
      fingerprint: fingerprintMcpFixture(canonicalConfig),
      enabled: true,
      launchConfig: canonicalConfig,
      provenance: {
        originType: 'client-import',
        origin: path.join(root, 'source', 'canonical-web-mcp'),
        sourceClient: 'cline',
      },
      compatibility: { platforms: ['linux'] },
    }], {
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['node']),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const staged = await new CanonicalMcpMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const activated = await new CanonicalMcpMigrationCutoverStateStore({ dataDir })
      .activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);
    if (!activated.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }

    const settings = new Map<string, string>([
      ['extensions', JSON.stringify({
        mode: 'enable_all',
        disabledServers: [],
        enabledServers: [],
        disabledSkillRoots: [],
        extraSkillRoots: [],
        extraMcpServers: {
          'legacy-settings-mcp': { command: 'node', args: ['legacy-settings.js'] },
        },
        mandatoryMcpServers: [],
        policies: [],
      })],
    ]);
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${dynamic.port}/api/servers`);
      expect(response.status).toBe(200);
      const body = await response.json() as { servers: readonly { name: string; source: string; enabled: boolean }[] };
      expect(body.servers).toEqual([
        expect.objectContaining({
          name: 'canonical-web-mcp',
          source: 'unified-mpc-registry',
          enabled: true,
        }),
      ]);
      expect(body.servers.some((server) => server.name.startsWith('legacy-'))).toBe(false);

      const diagnosticsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/extensions/canonical`);
      expect(diagnosticsResponse.status).toBe(200);
      const diagnostics = await diagnosticsResponse.json() as {
        mcpServers: {
          entries: readonly {
            id: string;
            compatibilityState: string;
            provenance: readonly { sourceClient?: string }[];
          }[];
          activeGeneration: null | {
            activeGenerationId: string;
            registryPath: string;
            stagedCount: number;
            skippedCount: number;
          };
        };
      };
      expect(diagnostics.mcpServers.activeGeneration).toMatchObject({
        activeGenerationId: staged.value.generationId,
        registryPath: staged.value.registryPath,
        stagedCount: 1,
        skippedCount: 0,
      });
      expect(diagnostics.mcpServers.entries).toEqual([
        expect.objectContaining({
          id: 'mcp:canonical-web-mcp',
          compatibilityState: 'compatible',
          provenance: [expect.objectContaining({ sourceClient: 'cline' })],
        }),
      ]);
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed in Web MCP discovery when the active canonical generation is corrupt', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-corrupt-canonical-mcp-'));
    const dataDir = path.join(root, 'data');
    const registryDir = path.join(dataDir, 'extensions', 'mcp');
    await mkdir(registryDir, { recursive: true });
    await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
      mcpServers: { 'legacy-web-mcp': { command: 'node', args: ['legacy.js'] } },
    }), 'utf8');

    const canonicalConfig = { command: 'node', args: ['canonical-web.js'] };
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'mcp_server',
      id: 'mcp:canonical-web-mcp',
      name: 'canonical-web-mcp',
      fingerprint: fingerprintMcpFixture(canonicalConfig),
      enabled: true,
      launchConfig: canonicalConfig,
      provenance: {
        originType: 'client-import',
        origin: path.join(root, 'source', 'canonical-web-mcp'),
        sourceClient: 'cline',
      },
      compatibility: { platforms: ['linux'] },
    }], {
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['node']),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const staged = await new CanonicalMcpMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    const store = new CanonicalMcpMigrationCutoverStateStore({ dataDir });
    const activated = await store.activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);
    if (!activated.ok) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    await writeFile(staged.value.registryPath, JSON.stringify({
      mcpServers: { 'legacy-tamper': { command: 'node', args: ['tampered.js'] } },
    }) + '\n', 'utf8');

    const settings = new Map<string, string>([
      ['extensions', JSON.stringify({
        mode: 'enable_all',
        disabledServers: [],
        enabledServers: [],
        disabledSkillRoots: [],
        extraSkillRoots: [],
        extraMcpServers: {
          'legacy-fallback-mcp': { command: 'node', args: ['legacy-fallback.js'] },
        },
        mandatoryMcpServers: [],
        policies: [{
          id: 'legacy-mcp-policy',
          resourceId: 'legacy-fallback-mcp',
          resourceType: 'server',
          mandatory: true,
          enforcement: 'EVERY_SESSION',
          directive: 'Legacy MCP must not satisfy policy after canonical cutover.',
        }],
      })],
    ]);
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const serversResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/servers`);
      expect(serversResponse.status).toBe(500);
      const serversBody = await serversResponse.json() as { ok: boolean; error?: { code?: string; message?: string } };
      expect(serversBody).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringContaining('registry'),
        },
      });

      const policiesResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/policies`);
      expect(policiesResponse.status).toBe(200);
      const policiesBody = await policiesResponse.json() as {
        ready: boolean;
        policies: readonly { id: string; available: boolean; resolvedResourceId?: string }[];
      };
      expect(policiesBody.ready).toBe(true);
      const legacyPolicy = policiesBody.policies.find((policy) => policy.id === 'legacy-mcp-policy');
      expect(legacyPolicy).toEqual(expect.objectContaining({
        id: 'legacy-mcp-policy',
        available: false,
      }));
      expect(legacyPolicy).not.toHaveProperty('resolvedResourceId');

      const diagnosticsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/extensions/canonical`);
      expect(diagnosticsResponse.status).toBe(500);
      const diagnosticsBody = await diagnosticsResponse.json() as { ok: boolean; error?: { code?: string; message?: string } };
      expect(diagnosticsBody).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringContaining('registry'),
        },
      });
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps Web runtime inventory canonical-only before migration cutover', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-direct-canonical-authority-'));
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'web-direct-canonical');
    const externalSkillRoot = path.join(root, 'external-skills');
    const externalSkill = path.join(externalSkillRoot, 'legacy-extra-skill');
    const registryDir = path.join(dataDir, 'extensions', 'mcp');
    await mkdir(canonicalSkill, { recursive: true });
    await mkdir(externalSkill, { recursive: true });
    await mkdir(registryDir, { recursive: true });
    await writeFile(
      path.join(canonicalSkill, 'SKILL.md'),
      '---\nname: web-direct-canonical\ndescription: Canonical Web skill\n---\n# Canonical\n',
      'utf8',
    );
    await writeFile(
      path.join(externalSkill, 'SKILL.md'),
      '---\nname: legacy-extra-skill\ndescription: Legacy extra skill\n---\n# Legacy\n',
      'utf8',
    );
    await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
      mcpServers: { 'web-direct-canonical': { command: 'node', args: ['canonical.js'] } },
    }), 'utf8');

    const settings = new Map<string, string>([[
      'extensions',
      JSON.stringify({
        mode: 'enable_all',
        extraSkillRoots: [externalSkillRoot],
        extraMcpServers: {
          'legacy-extra-server': { command: 'node', args: ['legacy.js'] },
        },
      }),
    ]]);
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const skillsResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect(skillsResponse.status).toBe(200);
      const skills = (await skillsResponse.json()).skills as readonly { name: string; source: string }[];
      expect(skills).toEqual([
        expect.objectContaining({ name: 'web-direct-canonical', source: 'unified-mpc-skills' }),
      ]);

      const serversResponse = await fetch(`http://127.0.0.1:${dynamic.port}/api/servers`);
      expect(serversResponse.status).toBe(200);
      const servers = (await serversResponse.json()).servers as readonly { name: string; source: string }[];
      expect(servers).toEqual([
        expect.objectContaining({ name: 'web-direct-canonical', source: 'unified-mpc-registry' }),
      ]);
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers canonical parent-owned resources from dataDir and applies persisted extension settings live', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-parent-inventory-'));
    const dataDir = path.join(root, 'data');
    const managedSkillRoot = path.join(dataDir, 'extensions', 'skills');
    const skillDir = path.join(managedSkillRoot, 'web-parent-skill');
    const registryDir = path.join(dataDir, 'extensions', 'mcp');
    await mkdir(skillDir, { recursive: true });
    await mkdir(registryDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: web-parent-skill\ndescription: Parent-owned Web skill\n---\n# Parent\n', 'utf8');
    await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
      mcpServers: { 'web-parent-server': { command: 'node', args: ['parent.js'] } },
    }), 'utf8');
    const settings = new Map<string, string>();
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const initialSkills = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect((await initialSkills.json()).skills).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'web-parent-skill', source: 'unified-mpc-skills' }),
      ]));
      const initialServers = await fetch(`http://127.0.0.1:${dynamic.port}/api/servers`);
      expect((await initialServers.json()).servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'web-parent-server', source: 'unified-mpc-registry', enabled: true }),
      ]));

      settings.set('extensions', JSON.stringify({
        mode: 'enable_all',
        disabledServers: ['web-parent-server'],
        disabledSkillRoots: [managedSkillRoot],
      }));

      const updatedSkills = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect((await updatedSkills.json()).skills.some((skill: { name: string }) => skill.name === 'web-parent-skill')).toBe(false);
      const updatedServers = await fetch(`http://127.0.0.1:${dynamic.port}/api/servers`);
      expect((await updatedServers.json()).servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'web-parent-server', enabled: false }),
      ]));
    } finally {
      await dynamic.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('honors persisted disabledSkillRoots in the default Web pruner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-pruner-settings-'));
    const dataDir = path.join(root, 'data');
    const home = path.join(root, 'home');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'web-pruner-skill');
    const disabledRoot = path.join(home, '.agents', 'skills');
    const disabledCopy = path.join(disabledRoot, 'web-pruner-skill');
    const reportedCopy = path.join(home, '.omp', 'skills', 'web-pruner-skill');
    for (const dir of [canonicalSkill, disabledCopy, reportedCopy]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '---\nname: web-pruner-skill\ndescription: Web pruner skill\n---\n# Pruner\n', 'utf8');
    }
    const registry = new CanonicalExtensionRegistry({ dataDir });
    const saved = await registry.save({
      entries: [{
        kind: 'skill',
        id: 'skill:web-pruner-skill',
        name: 'web-pruner-skill',
        fingerprint: 'a'.repeat(64),
        enabled: true,
        compatibility: { platforms: ['linux'] },
        compatibilityState: 'compatible',
        conflict: false,
        variantFingerprints: ['a'.repeat(64)],
        provenance: [{ originType: 'managed', origin: 'unified-mpc:test:web-pruner-skill' }],
      }],
    });
    expect(saved).toMatchObject({ ok: true });
    const settings = new Map<string, string>([[
      'extensions',
      JSON.stringify({
        mode: 'enable_all',
        disabledSkillRoots: [disabledRoot],
      }),
    ]]);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      dataDir,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await dynamic.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${dynamic.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({ name: 'web-pruner-skill' }),
      });
      expect(response.status).toBe(200);
      const payload = await response.json() as {
        ok: boolean;
        value?: { legacyDuplicates?: readonly { path: string }[] };
      };
      expect(payload.ok).toBe(true);
      const paths = payload.value?.legacyDuplicates?.map((duplicate) => duplicate.path) ?? [];
      expect(paths).toContain(reportedCopy);
      expect(paths).not.toContain(disabledCopy);
    } finally {
      await dynamic.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the shared canonical data path when no explicit Web dataDir is supplied', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-canonical-data-path-'));
    const dataDir = path.join(root, 'managed-data');
    const skillDir = path.join(dataDir, 'extensions', 'skills', 'canonical-path-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: canonical-path-skill\ndescription: Canonical data-path skill\n---\n# Canonical\n', 'utf8');
    const previous = process.env.UNIFIED_MPC_DATA_PATH;
    process.env.UNIFIED_MPC_DATA_PATH = dataDir;
    const dynamic = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
    });
    await dynamic.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${dynamic.port}/api/skills`);
      expect(response.status).toBe(200);
      expect((await response.json()).skills).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'canonical-path-skill', source: 'unified-mpc-skills' }),
      ]));
    } finally {
      await dynamic.close();
      if (previous === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 500 for a route dependency rejection and remains available', async () => {
    const failingCatalog = { discover: async () => { throw new Error('synthetic catalog failure'); } } as unknown as McpConfigLoader;
    const failingServer = new ControlPlaneServer({ port: 0, gateway, serverCatalog: failingCatalog, capabilityToken });
    await failingServer.listen();
    try {
      const failed = await fetch(`http://127.0.0.1:${failingServer.port}/api/servers`);
      expect(failed.status).toBe(500);
      const healthy = await fetch(`http://127.0.0.1:${failingServer.port}/api/status`);
      expect(healthy.status).toBe(200);
    } finally {
      await failingServer.close();
    }
  });

  it('does not expose WebUI extension installation routes', async () => {
    for (const pathname of ['/api/skills/install', '/api/servers/install']) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
        body: '{}',
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Endpoint not found' });
    }
  });

  it('rejects unregistered workspace mutations and caller-supplied purge paths', async () => {
    const workspace = '/tmp/unregistered-workspace';
    const skill = await fetch(`http://127.0.0.1:${port}/api/skills/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'x-unified-mpc-capability': capabilityToken },
      body: JSON.stringify({ name: 'fixture', scope: 'workspace', workspaceRoot: workspace, targets: ['cursor'] }),
    });
    expect(skill.status).toBe(403);

    const serverCatalog = {
      discover: async () => [{ name: 'owned-server', source: 'fixture', enabled: true, excluded: false, config: { command: 'node' } }],
    } as unknown as McpConfigLoader;
    const ownedServer = new ControlPlaneServer({ port: 0, gateway, serverCatalog, capabilityToken });
    await ownedServer.listen();
    try {
      const listed = await fetch(`http://127.0.0.1:${ownedServer.port}/api/servers`);
      const server = (await listed.json()).servers[0];
      const prune = await fetch(`http://127.0.0.1:${ownedServer.port}/api/servers/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ownedServer.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({ serverId: server.serverId, purgeDataDirs: ['/tmp'] }),
      });
      expect(prune.status).toBe(403);
    } finally {
      await ownedServer.close();
    }
  });

  it('returns policy table on GET /api/policies', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/policies`);
    expect(res.status, await res.clone().text()).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data.policies)).toBe(true);
    expect(data.policies[0]).toMatchObject({ priority: 'P1', id: 'session-start:ask-matt' });
  });

  it('persists user-edited policies in requested P1-Pn order without changing semantic ids', async () => {
    const settings = new Map<string, string>();
    const emptyServerCatalog = { discover: async () => [] } as unknown as McpConfigLoader;
    const emptySkillCatalog = { list: async () => ({ ok: true, value: { skills: [] } }) } as unknown as SkillCatalog;
    const editable = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      serverCatalog: emptyServerCatalog,
      skillCatalog: emptySkillCatalog,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await editable.listen();
    try {
      const response = await fetch(`http://127.0.0.1:${editable.port}/api/policies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${editable.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({ policies: [
          { id: 'custom:second', resourceId: 'second-skill', resourceType: 'skill', mandatory: false, enforcement: 'ON_DEMAND', directive: 'Run second skill when relevant' },
          { id: 'custom:first', resourceId: 'first-server', resourceType: 'server', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Run first server before the rest', requiredTools: ['ping'], readOnlyTools: ['search', 'inspect'] },
        ] }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const saved = await response.json();
      expect(saved.policies.slice(0, 2)).toMatchObject([
        { priority: 'P1', id: 'custom:second', resourceId: 'second-skill' },
        { priority: 'P2', id: 'custom:first', resourceId: 'first-server' },
      ]);

      const persisted = JSON.parse(settings.get('extensions')!);
      expect(persisted.policies.map((policy: { id: string }) => policy.id)).toEqual(['custom:second', 'custom:first']);
      expect(persisted.policies[1].readOnlyTools).toEqual(['search', 'inspect']);
      expect(persisted.mandatoryMcpServers).toEqual(['first-server']);

      const reread = await fetch(`http://127.0.0.1:${editable.port}/api/policies`);
      expect((await reread.json()).policies.slice(0, 2)).toMatchObject([
        { priority: 'P1', id: 'custom:second' },
        { priority: 'P2', id: 'custom:first', readOnlyTools: ['search', 'inspect'] },
      ]);
    } finally {
      await editable.close();
    }
  });

  it('rejects duplicate semantic policy ids instead of saving an ambiguous order', async () => {
    const settings = new Map<string, string>();
    const editable = new ControlPlaneServer({
      port: 0,
      gateway: new GatewayService(gatewayOptions),
      capabilityToken,
      settingsRepository: {
        get: (key: string): string | null => settings.get(key) ?? null,
        set: (key: string, value: string): void => { settings.set(key, value); },
        delete: (key: string): void => { settings.delete(key); },
      },
    });
    await editable.listen();
    try {
      const policy = { id: 'duplicate:id', resourceId: 'mock', resourceType: 'server', mandatory: false, enforcement: 'ON_DEMAND', directive: 'Mock' };
      const response = await fetch(`http://127.0.0.1:${editable.port}/api/policies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${editable.port}`, 'x-unified-mpc-capability': capabilityToken },
        body: JSON.stringify({ policies: [policy, policy] }),
      });
      expect(response.status).toBe(400);
      expect(settings.get('extensions')).toBeUndefined();
    } finally {
      await editable.close();
    }
  });

  it('returns recorded telemetry events on GET /api/logs', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/logs`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data.logs)).toBe(true);
    expect(data.logs.length).toBeGreaterThan(0);
    expect(data.logs[0]).toHaveProperty('time');
    expect(data.logs[0]).toHaveProperty('level');
    expect(data.logs[0]).toHaveProperty('msg');
  });
});
