import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GatewayService } from '@unified-mpc/cf-gateway';
import { ControlPlaneServer, type ApprovalInboxProbe, type WebApprovalInboxProjection } from './web-server.js';

const inbox: WebApprovalInboxProjection = {
  pending: [{
    requestId: 'ap-1',
    expiresAt: 1_700_000_500_000,
    presentation: 'Request ap-1 is pending.',
  }],
  history: [{
    requestId: 'ap-0',
    state: 'denied',
    category: 'DESTRUCTIVE_GIT',
    effectSummary: 'Force-push main.',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_600_000,
    decidedAt: 1_700_000_100_000,
    consumedAt: null,
  }],
};

async function withServer(
  probe: ApprovalInboxProbe | undefined,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'approval-inbox-web-'));
  const server = new ControlPlaneServer({
    port: 0,
    dataDir: root,
    gateway: new GatewayService({ localPort: 0 }),
    mcpIdentityProbe: async (): Promise<null> => null,
    ...(probe === undefined ? {} : { approvalInboxProbe: probe }),
  });
  try {
    await server.listen();
    await run('http://127.0.0.1:' + server.port);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe('approval inbox projection', () => {
  it('serves the read-only inbox the CLI supplies', async () => {
    let seen: { workspaceId: string; limit?: number; now: number } | undefined;
    await withServer(async (input) => {
      seen = input;
      return inbox;
    }, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/approvals?workspaceId=ws-1&limit=5');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        available: true,
        scope: 'approval-inbox',
        workspaceId: 'ws-1',
        inbox,
      });
      expect(seen?.workspaceId).toBe('ws-1');
      expect(seen?.limit).toBe(5);
      expect(typeof seen?.now).toBe('number');
    });
  });

  it('defaults the limit when it is not supplied', async () => {
    let limit: number | undefined = -1;
    await withServer(async (input) => {
      limit = input.limit;
      return inbox;
    }, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/approvals?workspaceId=ws-1');
      expect(response.status).toBe(200);
      expect(limit).toBeUndefined();
    });
  });

  it('refuses a missing, repeated or oversized workspaceId', async () => {
    await withServer(async () => inbox, async (baseUrl) => {
      for (const query of ['', '?workspaceId=ws-1&workspaceId=ws-2', '?workspaceId=']) {
        const response = await fetch(baseUrl + '/api/approvals' + query);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'workspaceId must be supplied exactly once' });
      }
    });
  });

  it('refuses a malformed or unbounded limit', async () => {
    await withServer(async () => inbox, async (baseUrl) => {
      for (const raw of ['0', '101', 'abc', '5&limit=6', '-1']) {
        const response = await fetch(baseUrl + '/api/approvals?workspaceId=ws-1&limit=' + raw);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'limit must be an integer from 1 to 100' });
      }
    });
  });

  it('reports unavailable when no probe is wired', async () => {
    await withServer(undefined, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/approvals?workspaceId=ws-1');
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        available: false,
        scope: 'approval-inbox',
        error: 'Approval inbox unavailable',
      });
    });
  });

  it('degrades to unavailable instead of leaking the store error', async () => {
    await withServer(async () => {
      throw new Error('approval store is unreadable at /secret/path');
    }, async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/approvals?workspaceId=ws-1');
      expect(response.status).toBe(503);
      const body = await response.json() as { available: boolean; error: string };
      expect(body.available).toBe(false);
      expect(body.error).toBe('Approval inbox unavailable');
    });
  });
});
