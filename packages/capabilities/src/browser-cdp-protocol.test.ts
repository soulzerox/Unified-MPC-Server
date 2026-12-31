import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { NodeBrowserCdpProtocol } from './browser-cdp-protocol.js';

describe('NodeBrowserCdpProtocol readiness', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('distinguishes a missing browser executable from a stopped browser', async (): Promise<void> => {
    const missing = new NodeBrowserCdpProtocol({
      platform: 'linux',
      chromeExecutable: '/opt/chromium',
      executableExists: (): boolean => false,
    });
    await expect(missing.status()).resolves.toMatchObject({
      ready: false,
      browserInstalled: false,
      readinessReason: 'browser_not_installed',
    });

    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => new Response('', { status: 503 })));
    const stopped = new NodeBrowserCdpProtocol({
      platform: 'linux',
      chromeExecutable: '/opt/chromium',
      executableExists: (): boolean => true,
    });
    await expect(stopped.status()).resolves.toMatchObject({
      ready: false,
      browserInstalled: true,
      readinessReason: 'browser_not_running',
    });
  });

  it('fails closed on an unsupported host before launching a configured browser', async (): Promise<void> => {
    const browser = new NodeBrowserCdpProtocol({
      platform: 'freebsd',
      chromeExecutable: '/opt/chromium',
      executableExists: (): boolean => true,
    });
    await expect(browser.launch(undefined)).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNSUPPORTED_PLATFORM' },
    });
  });


  it('exports a bounded W3C TRACEPARENT into managed browser launch spawns', async (): Promise<void> => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => new Response('{}', { status: fetchCount++ % 2 === 0 ? 503 : 200 })));
    const spawnOptions: SpawnOptions[] = [];
    const browser = new NodeBrowserCdpProtocol({
      platform: 'linux',
      chromeExecutable: '/opt/chromium',
      executableExists: (): boolean => true,
      spawnProcess: (_executable, _args, options): ChildProcess => {
        spawnOptions.push(options);
        return {} as ChildProcess;
      },
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await expect(browser.launch(undefined, undefined, traceId)).resolves.toMatchObject({ ok: true, value: { ready: true, launched: true } });
    await expect(browser.launch(undefined, undefined, 'not-a-trace-id')).resolves.toMatchObject({ ok: true, value: { launched: true } });
    await expect(browser.launch(undefined)).resolves.toMatchObject({ ok: true, value: { launched: true } });

    expect(spawnOptions).toHaveLength(3);
    expect(spawnOptions[0]?.env).toMatchObject({ TRACEPARENT: expect.stringMatching(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`)) });
    expect(spawnOptions[1]?.env).toBeUndefined();
    expect(spawnOptions[2]?.env).toBeUndefined();
  });

  it('reports a ready local CDP endpoint separately from installation state', async (): Promise<void> => {
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => new Response('{}', { status: 200 })));
    const browser = new NodeBrowserCdpProtocol({
      platform: 'darwin',
      chromeExecutable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      executableExists: (): boolean => true,
      port: 9223,
    });
    await expect(browser.status()).resolves.toEqual({
      ready: true,
      port: 9223,
      browserInstalled: true,
      readinessReason: 'browser_ready',
    });
  });
});
