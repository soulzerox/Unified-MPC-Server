import { describe, expect, it } from 'vitest';
import { PermissionV2Engine } from './permission-v2.js';
import { permissionProfiles } from './profiles.js';

describe('PermissionV2Engine', () => {
  it('allows unrestricted workspace reads and gates destructive operations', () => {
    const engine = new PermissionV2Engine();
    expect(engine.decide(permissionProfiles.full, { permission: 'filesystem.read', action: 'read .env', workspaceId: 'w', contextRead: true })).toMatchObject({ decision: 'ALLOW', contextAccess: 'unrestricted' });
    expect(engine.decide(permissionProfiles.balanced, { permission: 'filesystem.delete', action: 'delete', workspaceId: 'w' })).toMatchObject({ decision: 'ASK' });
  });

  it('does not let a context read flag widen a non-read operation', () => {
    const engine = new PermissionV2Engine();
    expect(
      engine.decide(permissionProfiles.safe, {
        permission: 'shell.destructive',
        action: 'delete build output',
        workspaceId: 'w',
        contextRead: true,
      }),
    ).toMatchObject({ decision: 'DENY', contextAccess: 'not-applicable' });
    expect(
      engine.decide(permissionProfiles.balanced, {
        permission: 'filesystem.write',
        action: 'write file',
        workspaceId: 'w',
        contextRead: true,
      }),
    ).toMatchObject({ decision: 'ALLOW', contextAccess: 'not-applicable' });
    expect(
      engine.decide(permissionProfiles.safe, {
        permission: 'network.read',
        action: 'read page',
        workspaceId: 'w',
        contextRead: true,
      }),
    ).toMatchObject({ decision: 'ALLOW', contextAccess: 'unrestricted' });
  });

  it('keeps hard blocks independent from the selected profile and grants no context', () => {
    const engine = new PermissionV2Engine();
    expect(engine.decide(permissionProfiles.full, { permission: 'system.admin', action: 'shutdown', workspaceId: 'w', hardBlocked: true })).toMatchObject({ decision: 'DENY', contextAccess: 'not-applicable' });
    expect(engine.decide(permissionProfiles.full, { permission: 'git.read', action: 'log', workspaceId: 'w', contextRead: true, hardBlocked: true })).toMatchObject({ decision: 'DENY', contextAccess: 'not-applicable' });
  });

  it('keeps every read class unrestricted when it is marked as a context read', () => {
    const engine = new PermissionV2Engine();
    for (const permission of ['filesystem.read', 'git.read', 'process.read', 'browser.read', 'network.read', 'system.read', 'shell.safe'] as const) {
      expect(engine.decide(permissionProfiles.safe, { permission, action: permission, workspaceId: 'w', contextRead: true })).toMatchObject({ decision: 'ALLOW', contextAccess: 'unrestricted' });
    }
  });
});
