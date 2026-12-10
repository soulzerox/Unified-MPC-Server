import { appError, ok } from '@unified-mpc/domain';
import type { McpServerOptions } from '@unified-mpc/mcp-server';
import { HOST_PROJECTION_PROOF_SETTINGS_KEY, MCP_RUNTIME_GENERATION_SETTINGS_KEY, parseHostProjectionProof } from '@unified-mpc/shared';
import { describe, expect, it, vi } from 'vitest';
import { configuredLegacySessionTtlMs, createHostProjectionRecorder, createWebMcpHttpServerOptions, desktopFullBypassAllEnabled, runMcpHttpCommand, startMcpHttpBeforeProvider, startMcpHttpBeforeProviderWithGeneration, type McpHttpServerHandle, type McpHttpServerStarter } from './mcp-http.js';

const workspace = {
  id: 'workspace-http-1',
  displayName: 'fixture',
  rootPath: 'E:\\fixture',
  realRootPath: 'E:\\fixture',
  createdAt: '2026-08-10T00:00:00.000Z',
};

describe('mcp http command', () => {
  it('resolves Web Trusted Full Bypass live from persisted settings with an environment override', () => {
    let persisted: string | null = null;
    const settings = { get: (): string | null => persisted };
    expect(desktopFullBypassAllEnabled(settings, {})).toBe(false);
    persisted = 'true';
    expect(desktopFullBypassAllEnabled(settings, {})).toBe(true);
    expect(desktopFullBypassAllEnabled(settings, { UNIFIED_MPC_DESKTOP_FULL_BYPASS_ALL: 'false' })).toBe(false);
    expect(desktopFullBypassAllEnabled(settings, { UNIFIED_MPC_DESKTOP_FULL_BYPASS_ALL: 'true' })).toBe(true);
  });

  it('persists a host projection proof in the shared settings row (#174)', () => {
    const written = new Map<string, string>();
    const recorder = createHostProjectionRecorder({ set: (key: string, value: string) => { written.set(key, value); } });
    recorder({ generation: 'generation-1', seenAt: '2026-12-09T12:00:00.000Z' });

    expect(parseHostProjectionProof(written.get(HOST_PROJECTION_PROOF_SETTINGS_KEY) ?? null))
      .toEqual({ generation: 'generation-1', seenAt: '2026-12-09T12:00:00.000Z' });
  });

  it('persists the boot generation only after the HTTP bind succeeds (#174)', async () => {
    const written = new Map<string, string>();
    const settings = { set: (key: string, value: string): void => { written.set(key, value); } };
    const handle = { address: { host: '127.0.0.1' as const, port: 4000 }, endpoint: new URL('http://127.0.0.1:4000/mcp'), close: async (): Promise<void> => {} };

    // A failed bind (for example EADDRINUSE while an older runtime still owns the port) must not
    // advance the generation row past the process that is actually serving.
    await expect(startMcpHttpBeforeProviderWithGeneration({
      start: async (): Promise<McpHttpServerHandle> => { throw new Error('EADDRINUSE'); },
      initializeProvider: async (): Promise<void> => {},
    }, settings, 'generation-1')).rejects.toThrow('EADDRINUSE');
    expect(written.has(MCP_RUNTIME_GENERATION_SETTINGS_KEY)).toBe(false);

    const startup = await startMcpHttpBeforeProviderWithGeneration({
      start: async (): Promise<McpHttpServerHandle> => handle,
      initializeProvider: async (): Promise<void> => {},
    }, settings, 'generation-1');
    expect(startup.handle).toBe(handle);
    expect(written.get(MCP_RUNTIME_GENERATION_SETTINGS_KEY)).toBe('generation-1');
  });

  it('defaults Web legacy session retention to one hour and accepts an environment override', () => {
    expect(configuredLegacySessionTtlMs({})).toBe(3_600_000);
    expect(configuredLegacySessionTtlMs({ UNIFIED_MPC_LEGACY_SESSION_TTL_MS: '7200000' })).toBe(7_200_000);
  });

  it('rejects invalid Web legacy session retention overrides', () => {
    for (const value of ['0', '-1', '1.5', 'not-a-number']) {
      expect(() => configuredLegacySessionTtlMs({ UNIFIED_MPC_LEGACY_SESSION_TTL_MS: value }))
        .toThrow('UNIFIED_MPC_LEGACY_SESSION_TTL_MS');
    }
  });

  it('binds HTTP before waiting for degradable provider startup', async () => {
    const events: string[] = [];
    let resolveProvider: (() => void) | undefined;
    const providerReady = new Promise<void>((resolve) => { resolveProvider = resolve; });
    const handle = { address: { host: '127.0.0.1' as const, port: 4000 }, endpoint: new URL('http://127.0.0.1:4000/mcp'), close: async (): Promise<void> => {} };

    const startup = await startMcpHttpBeforeProvider({
      start: async (): Promise<McpHttpServerHandle> => {
        events.push('http-started');
        return handle;
      },
      initializeProvider: async (): Promise<void> => {
        events.push('provider-started');
        await providerReady;
      },
    });

    expect(events).toEqual(['http-started', 'provider-started']);
    expect(startup.state()).toEqual({ phase: 'starting' });
    resolveProvider?.();
    await startup.providerReady;
    expect(startup.state()).toEqual({ phase: 'ready' });
  });

  it('keeps provider startup failures observable as degraded state', async () => {
    const handle = { address: { host: '127.0.0.1' as const, port: 4000 }, endpoint: new URL('http://127.0.0.1:4000/mcp'), close: async (): Promise<void> => {} };
    const startup = await startMcpHttpBeforeProvider({
      start: async (): Promise<McpHttpServerHandle> => handle,
      initializeProvider: async (): Promise<void> => { throw new Error('owner socket is unavailable'); },
    });

    await expect(startup.providerReady).rejects.toThrow('owner socket is unavailable');
    expect(startup.state()).toEqual({ phase: 'degraded', error: 'owner socket is unavailable' });
  });

  it('keeps the ChatGPT Web HTTP composition fail-closed even when a trusted host provider is supplied upstream', () => {
    const hostMutationApprovalProvider = async (): Promise<boolean> => true;
    const webOptions = createWebMcpHttpServerOptions({
      port: 0,
      services: {},
      actor: { clientId: 'web-http-security', clientName: 'web-http-security' },
      allowedHostnames: ['mcp.example.com'],
      hostMutationApprovalProvider,
    });

    expect(webOptions).not.toHaveProperty('hostMutationApprovalProvider');
    expect(webOptions.allowedHostnames).toEqual(['mcp.example.com']);
  });

  it('accepts only an explicitly brokered host approval provider for Web HTTP', () => {
    const directProvider = async (): Promise<boolean> => true;
    const brokerProvider = async (): Promise<boolean> => false;
    const webOptions = createWebMcpHttpServerOptions({
      port: 0,
      services: {},
      actor: { clientId: 'web-http-broker', clientName: 'web-http-broker' },
      hostMutationApprovalProvider: directProvider,
    }, brokerProvider);

    expect(webOptions.hostMutationApprovalProvider).toBe(brokerProvider);
    expect(webOptions.hostMutationApprovalProvider).not.toBe(directProvider);
  });

  it('gives an internal exception a stderr sink unless the caller supplied one (#766)', () => {
    const provided = vi.fn();
    const withDefault = createWebMcpHttpServerOptions({
      port: 0,
      services: {},
      actor: { clientId: 'web-http-diagnostic', clientName: 'web-http-diagnostic' },
    });
    const withProvided = createWebMcpHttpServerOptions({
      port: 0,
      services: {},
      actor: { clientId: 'web-http-diagnostic-explicit', clientName: 'web-http-diagnostic-explicit' },
      diagnostic: provided,
    });

    expect(withDefault.diagnostic).toBeTypeOf('function');
    expect(withProvided.diagnostic).toBe(provided);
  });

  it('resolves the configured workspace and strips trusted-host approval before starting HTTP', async () => {
    let startedWith: McpServerOptions | undefined;
    const starter: McpHttpServerStarter = {
      async start(options): Promise<McpHttpServerHandle> {
        startedWith = options;
        return { address: { host: '127.0.0.1', port: 4000 }, endpoint: new URL('http://127.0.0.1:4000/mcp'), close: async (): Promise<void> => {} };
      },
    };

    const result = await runMcpHttpCommand({
      workspaceReference: 'workspace-http-1',
      resolver: { resolve: async () => ok(workspace) },
      createServerOptions: (selectedWorkspace) => ({
        port: 0,
        services: {},
        actor: { clientId: selectedWorkspace.id, clientName: 'unified-mpc-cli' },
        hostMutationApprovalProvider: async (): Promise<boolean> => true,
      }),
      starter,
    });

    expect(result.ok).toBe(true);
    expect(startedWith?.actor.clientId).toBe('workspace-http-1');
    expect(startedWith).not.toHaveProperty('hostMutationApprovalProvider');
  });

  it('does not start when the workspace reference is invalid', async () => {
    let starts = 0;
    const result = await runMcpHttpCommand({
      workspaceReference: ' ',
      resolver: { resolve: async () => ok(workspace) },
      createServerOptions: () => ({ port: 0, services: {}, actor: { clientId: 'unused', clientName: 'unused' } }),
      starter: { start: async (): Promise<McpHttpServerHandle> => { starts += 1; return { address: { host: '127.0.0.1', port: 4000 }, endpoint: new URL('http://127.0.0.1:4000/mcp'), close: async (): Promise<void> => {} }; } },
    });

    expect(result).toEqual({ ok: false, error: appError('INVALID_INPUT', 'A workspace reference is required') });
    expect(starts).toBe(0);
  });
});
