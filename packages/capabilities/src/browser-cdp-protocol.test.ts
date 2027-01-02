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


  it('exports only a bounded W3C TRACEPARENT into managed browser launch spawns and strips ambient variants', async (): Promise<void> => {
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
    const previousUpper = process.env.TRACEPARENT;
    const previousLower = process.env.traceparent;
    process.env.TRACEPARENT = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    process.env.traceparent = 'lowercase-ambient';
    try {
      await expect(browser.launch(undefined, undefined, traceId)).resolves.toMatchObject({ ok: true, value: { ready: true, launched: true } });
      await expect(browser.launch(undefined, undefined, 'not-a-trace-id')).resolves.toMatchObject({ ok: true, value: { launched: true } });
      await expect(browser.launch(undefined)).resolves.toMatchObject({ ok: true, value: { launched: true } });
    } finally {
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
    }

    const traceEntries = (options: SpawnOptions | undefined): Array<[string, string | undefined]> =>
      Object.entries(options?.env ?? {}).filter(([key]) => key.toUpperCase() === 'TRACEPARENT');
    expect(spawnOptions).toHaveLength(3);
    expect(traceEntries(spawnOptions[0])).toHaveLength(1);
    expect(traceEntries(spawnOptions[0])[0]?.[0]).toBe('TRACEPARENT');
    expect(traceEntries(spawnOptions[0])[0]?.[1]).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(traceEntries(spawnOptions[1])).toEqual([]);
    expect(traceEntries(spawnOptions[2])).toEqual([]);
  });

  it('forwards a bounded W3C traceparent on CDP HTTP requests and strips malformed or absent ids', async (): Promise<void> => {
    const calls: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push(init ?? {});
      const url = String(input);
      if (url.includes('/json/new')) {
        return new Response(JSON.stringify({
          id: 'tab-1',
          title: '',
          url: 'about:blank',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/tab-1',
        }), { status: 200 });
      }
      if (url.includes('/json/list')) return new Response('[]', { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    const browser = new NodeBrowserCdpProtocol({
      platform: 'linux',
      chromeExecutable: '/opt/chromium',
      executableExists: (): boolean => true,
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceparentPattern = new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`);

    await browser.status(undefined, traceId);
    await browser.listTabs(undefined, traceId);
    await browser.newTab('about:blank', undefined, traceId);
    await browser.closeTab('tab-1', undefined, traceId);
    await browser.status(undefined, 'not-a-trace-id');
    await browser.status();

    expect(calls).toHaveLength(6);
    for (const call of calls.slice(0, 4)) {
      expect(new Headers(call.headers).get('traceparent')).toMatch(traceparentPattern);
    }
    for (const call of calls.slice(4)) {
      expect(new Headers(call.headers).has('traceparent')).toBe(false);
    }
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
