import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditService, type AuditEvent } from '@unified-mpc/audit';
import { SqliteAuditRepository } from './audit-repository.js';
import { SqliteDatabase } from './database.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('SqliteAuditRepository', () => {
  it('persists sanitized audit metadata through the audit migration', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-audit-db-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.db'));
    const repository = new SqliteAuditRepository(database);
    const event: AuditEvent = {
      id: 'event-1',
      timestamp: new Date(0).toISOString(),
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      action: 'read_file',
      resultCode: 'SUCCESS',
      durationMs: 4,
      metadata: { path: 'src/index.ts' },
    };

    await repository.insert(event);

    await expect(repository.list(10)).resolves.toEqual([event]);
    database.close();
  });

  it('round-trips session scope and applies workspace/session filters before LIMIT', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-audit-scope-db-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.db'));
    const repository = new SqliteAuditRepository(database);

    const targetEvents: AuditEvent[] = [
      scopedEvent('target-1', '2026-08-20T00:00:01.000Z', 'workspace-target', 'session-a'),
      scopedEvent('target-2', '2026-08-20T00:00:02.000Z', 'workspace-target', 'session-a'),
      scopedEvent('target-b', '2026-08-20T00:00:03.000Z', 'workspace-target', 'session-b'),
    ];
    for (const event of targetEvents) await repository.insert(event);
    for (let index = 0; index < 25; index += 1) {
      await repository.insert(scopedEvent(
        `noise-${index}`,
        `2026-08-21T00:00:${String(index).padStart(2, '0')}.000Z`,
        'workspace-noise',
        'session-noise',
      ));
    }

    await expect(repository.listScoped({
      actionPrefix: 'mcp_tool:',
      workspaceId: 'workspace-target',
      sessionId: 'session-a',
    }, 2)).resolves.toEqual([targetEvents[1], targetEvents[0]]);
    await expect(repository.listScoped({ workspaceId: 'workspace-target', sessionId: 'session-b' }, 10))
      .resolves.toEqual([targetEvents[2]]);
    database.close();
  }, 20_000);

  it('preserves legacy null session scope during migration and can query it explicitly', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-audit-legacy-db-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.db'));
    const repository = new SqliteAuditRepository(database);
    const legacy: AuditEvent = {
      id: 'legacy-event', timestamp: '2026-08-20T00:00:00.000Z', actorId: 'legacy', actorName: 'legacy',
      action: 'mcp_tool:read_file', resultCode: 'SUCCESS', durationMs: 1, metadata: {},
    };
    const scoped = scopedEvent('scoped-event', '2026-08-20T00:00:01.000Z', 'workspace-1', 'session-1');
    await repository.insert(legacy);
    await repository.insert(scoped);

    await expect(repository.listScoped({ workspaceId: null, sessionId: null }, 10)).resolves.toEqual([legacy]);
    database.close();
  });

  it('batch-searches retained target detail by call id, event id, and completed reference', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-audit-detail-search-db-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.db'));
    const repository = new SqliteAuditRepository(database);
    const base = {
      actorId: 'client-1', actorName: 'test', action: 'mcp_tool:read_file', resultCode: 'SUCCESS', durationMs: 1,
    } as const;
    await repository.insert({
      ...base,
      id: 'started-a',
      timestamp: '2026-08-20T00:00:00.000Z',
      metadata: {
        callId: 'call-a', phase: 'started', toolName: 'read_file',
        activityTargetDetail: { kind: 'files', items: ['visible.ts', 'hidden-needle.ts'] },
      },
    });
    await repository.insert({
      ...base,
      id: 'completed-a',
      timestamp: '2026-08-20T00:00:01.000Z',
      metadata: {
        callId: 'call-a', phase: 'completed', toolName: 'read_file',
        activityTargetDetail: { kind: 'details', items: ['completed-needle'] },
      },
    });

    await expect(repository.activityTargetDetailsMatching(
      ['call-a', 'started-a', 'call-a:completed', 'missing-ref'],
      'needle',
    )).resolves.toEqual(new Set(['call-a', 'started-a', 'call-a:completed']));
    await expect(repository.activityTargetDetailsMatching(['call-a'], 'absent')).resolves.toEqual(new Set());
    database.close();
  });

  it('persists only bounded legacy extension mutation trace ids (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-audit-legacy-trace-db-'));
    temporaryRoots.push(root);
    const database = new SqliteDatabase(path.join(root, 'state.db'));
    const repository = new SqliteAuditRepository(database);
    const service = new AuditService(repository);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const base = {
      actorId: 'client-1',
      actorName: 'test',
      workspaceId: 'workspace-1',
      extensionKind: 'skill' as const,
      client: 'claude',
      operation: 'remove' as const,
      canonicalOperation: 'extensions.skill.remove',
      outcome: 'blocked' as const,
      resultCode: 'PERMISSION_DENIED',
    };

    await service.recordLegacyExtensionMutation({ ...base, requestedPath: 'valid', traceId });
    await service.recordLegacyExtensionMutation({ ...base, requestedPath: 'malformed', traceId: 'not-a-trace-id' });
    await service.recordLegacyExtensionMutation({ ...base, requestedPath: 'zero', traceId: '0'.repeat(32) });
    await service.recordLegacyExtensionMutation({ ...base, requestedPath: 'absent' });

    const events = await repository.listScoped({ actionPrefix: 'legacy_extension_mutation' }, 10);
    const metadataByPath = new Map(events.map((event) => [event.metadata.requestedPath, event.metadata]));
    expect(metadataByPath.get('valid')?.traceId).toBe(traceId);
    expect('traceId' in metadataByPath.get('malformed')!).toBe(false);
    expect('traceId' in metadataByPath.get('zero')!).toBe(false);
    expect('traceId' in metadataByPath.get('absent')!).toBe(false);
    database.close();
  });

});


function scopedEvent(id: string, timestamp: string, workspaceId: string, sessionId: string): AuditEvent {
  return {
    id, timestamp, actorId: 'client-1', actorName: 'test', workspaceId, sessionId,
    action: 'mcp_tool:read_file', resultCode: 'SUCCESS', durationMs: 1, metadata: { callId: id },
  };
}
