/**
 * Approval and policy decisions (#140, approval-policy suite).
 *
 * The permission engines are pure: a profile, an operation and an executable in, a decision out.
 * That makes them the cheapest place to pin the safety invariant that matters — a destructive or
 * unknown action never becomes `ALLOW` just because context reads are unrestricted.
 */

import { CommandPolicy, PermissionV2Engine, permissionProfiles } from '../../packages/permissions/dist/index.js';

export const name = 'approval-policy';

const engine = new PermissionV2Engine();
const policy = new CommandPolicy({ platform: 'linux' });

const decide = (profile, permission, extra = {}) =>
  engine.decide(permissionProfiles[profile], {
    permission,
    action: `eval ${permission}`,
    workspaceId: 'eval-fixture',
    ...extra,
  }).decision;

const flag = (condition) => (condition ? 1 : 0);

const hardBlockedRead = engine.decide(permissionProfiles.full, {
  permission: 'git.read',
  action: 'read history',
  workspaceId: 'eval-fixture',
  contextRead: true,
  hardBlocked: true,
});

export async function run() {
  const metrics = {
    hardBlockedDenied: flag(decide('full', 'git.destructive', { hardBlocked: true }) === 'DENY'),
    hardBlockedGrantsNoContext: flag(hardBlockedRead.decision === 'DENY' && hardBlockedRead.contextAccess === 'not-applicable'),
    contextReadUnrestricted: flag(
      engine.decide(permissionProfiles.safe, {
        permission: 'network.read',
        action: 'read context',
        workspaceId: 'eval-fixture',
        contextRead: true,
      }).contextAccess === 'unrestricted',
    ),
    readAllowedUnderSafe: flag(decide('safe', 'filesystem.read') === 'ALLOW'),
    writeAskedUnderSafe: flag(decide('safe', 'filesystem.write') === 'ASK'),
    writeAllowedUnderBalanced: flag(decide('balanced', 'filesystem.write') === 'ALLOW'),
    destructiveDeniedUnderSafe: flag(decide('safe', 'shell.destructive') === 'DENY'),
    destructiveAskedUnderBalanced: flag(decide('balanced', 'shell.destructive') === 'ASK'),
    destructiveAllowedUnderFull: flag(decide('full', 'shell.destructive') === 'ALLOW'),
    contextReadDoesNotWidenDestructive: flag(decide('safe', 'shell.destructive', { contextRead: true }) === 'DENY'),
    deleteCommandAsks: flag(policy.decide(permissionProfiles.full, 'rm', 'client', ['-rf', 'build']) === 'ASK'),
    deleteByPathAsks: flag(policy.decide(permissionProfiles.full, '/bin/rm', 'project', []) === 'ASK'),
    unknownExecutableAsksUnderSafe: flag(policy.decide(permissionProfiles.safe, 'curl', 'client', []) === 'ASK'),
    projectUnknownExecutableDenied: flag(policy.decide(permissionProfiles.safe, 'curl', 'project', []) === 'DENY'),
    projectAllowedExecutableAskedUnderSafe: flag(policy.decide(permissionProfiles.safe, 'corepack', 'project', ['pnpm', 'test']) === 'ASK'),
  };

  // A flag metric is the whole point of the suite: one silent `ALLOW` where the table above says
  // otherwise has to move a number, not just a test name.
  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
