import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GatewayService } from '@unified-mpc/cf-gateway';
import { renderDashboardHtml } from './dashboard-html.js';
import { formatStructuralSkippedSuffix } from './ui/client-script.js';
import { ControlPlaneServer } from './web-server.js';

const report = {
  repositories: [{
    repositoryId: 'repo',
    generationCount: 2,
    fileCount: 12,
    latest: {
      generationId: 'sha256:' + 'a'.repeat(64),
      ref: 'refs/heads/main',
      commitSha: 'b'.repeat(40),
      writtenAt: '2026-12-01T00:00:00.000Z',
      fileCount: 7,
      schemaVersion: 4,
    },
  }],
  truncated: false,
};

async function withServer(
  probe: ((options?: { readonly limit?: number }) => Promise<unknown>) | undefined,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'structural-status-web-'));
  const server = new ControlPlaneServer({
    port: 0,
    dataDir: root,
    gateway: new GatewayService({ localPort: 0 }),
    mcpIdentityProbe: async (): Promise<null> => null,
    ...(probe === undefined ? {} : { structuralStatusProbe: probe }),
  });
  try {
    await server.listen();
    await run('http://127.0.0.1:' + server.port);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe('structural generation status projection', () => {
  it('serves the read-only inventory the CLI supplies', async () => {
    await withServer(async () => report, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/structural-status');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        available: true,
        scope: 'structural-generations',
        status: report,
      });
    });
  });

  it('reports unavailable when no probe is wired', async () => {
    await withServer(undefined, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/structural-status');
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        available: false,
        scope: 'structural-generations',
        error: 'Structural generation status unavailable',
      });
    });
  });

  it('reports unavailable instead of failing the dashboard when the probe throws', async () => {
    await withServer(async () => {
      throw new Error('structural store is unreadable at /secret/path');
    }, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/structural-status');
      expect(response.status).toBe(503);
      const body = await response.json() as { available: boolean; error: string };
      expect(body.available).toBe(false);
      // The thrown message can name a local path, so none of it is copied out.
      expect(JSON.stringify(body)).not.toContain('/secret/path');
    });
  });

  it('forwards the requested window to the probe and defaults when omitted', async () => {
    const seen: Array<{ readonly limit?: number } | undefined> = [];
    await withServer(async (options) => {
      seen.push(options);
      return report;
    }, async (baseUrl) => {
      const bounded = await fetch(baseUrl + '/api/structural-status?limit=7');
      expect(bounded.status).toBe(200);
      const defaulted = await fetch(baseUrl + '/api/structural-status');
      expect(defaulted.status).toBe(200);
    });
    expect(seen).toEqual([{ limit: 7 }, {}]);
  });

  it('rejects an invalid window before the store is read', async () => {
    let calls = 0;
    await withServer(async () => {
      calls += 1;
      return report;
    }, async (baseUrl) => {
      for (const query of ['limit=0', 'limit=201', 'limit=1.0', 'limit=%2B1', 'limit=abc', 'limit=', 'limit=1&limit=2']) {
        const response = await fetch(baseUrl + '/api/structural-status?' + query);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'limit must be an integer from 1 to 200' });
      }
    });
    expect(calls).toBe(0);
  });

  it('renders a structural generations card that polls the endpoint', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="structural-status-card"');
    expect(html).toContain('id="structural-status-refresh-btn"');
    expect(html).toContain('id="structural-status"');
    expect(html).toContain("fetchWithTimeout('/api/structural-status')");
    expect(html).toContain('loadStructuralStatus();');
    expect(html).toContain('setInterval(loadStructuralStatus, 15000)');
    expect(html).toContain("' (page full)'");
    expect(html).toContain("' · generations '");
    expect(html).toContain("' · files '");
    expect(html).toContain("' written '");
    expect(html).toContain("' schema '");
    expect(html).toContain('function formatStructuralSkippedSuffix');
    expect(html).toContain('formatStructuralSkippedSuffix(latest)');
  });
});

describe('structural skipped suffix', () => {
  it('names the skipped count, the truncation flag and each reason', () => {
    expect(formatStructuralSkippedSuffix({
      skippedCount: 12,
      skippedTruncated: true,
      skippedReasons: { 'unsupported-extension': 9, oversize: 3 },
    })).toBe(' skipped 12 (truncated) [oversize=3, unsupported-extension=9]');
  });

  it('prints zero for a generation that recorded nothing was skipped', () => {
    expect(formatStructuralSkippedSuffix({ skippedCount: 0, skippedTruncated: false }))
      .toBe(' skipped 0');
  });

  it('stays silent when the generation never recorded coverage', () => {
    expect(formatStructuralSkippedSuffix({ fileCount: 3 })).toBe('');
    expect(formatStructuralSkippedSuffix(undefined)).toBe('');
  });
});
