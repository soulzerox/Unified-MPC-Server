import type { PermissionDecision, PermissionProfile } from './types.js';

export type PermissionV2Class =
  | 'filesystem.read' | 'filesystem.write' | 'filesystem.delete'
  | 'shell.safe' | 'shell.destructive'
  | 'git.read' | 'git.write' | 'git.destructive'
  | 'process.read' | 'process.control'
  | 'browser.read' | 'browser.write'
  | 'network.read' | 'network.write'
  | 'system.read' | 'system.admin';

export interface PermissionV2Operation {
  readonly permission: PermissionV2Class;
  readonly action: string;
  readonly workspaceId: string;
  readonly target?: string;
  readonly contextRead?: boolean;
  readonly hardBlocked?: boolean;
}

export interface PermissionV2Result {
  readonly decision: PermissionDecision;
  readonly permission: PermissionV2Class;
  readonly contextAccess: 'unrestricted' | 'not-applicable';
  readonly reason: string;
}

/**
 * Permission v2 protects side effects while keeping permitted workspace reads
 * unrestricted. Ranking, indexing, and response size are never authorization.
 */
export class PermissionV2Engine {
  public decide(profile: PermissionProfile, operation: PermissionV2Operation): PermissionV2Result {
    // A denial grants nothing, so it must not also claim unrestricted context: `contextAccess`
    // describes the grant this decision makes, not the shape of the request.
    if (operation.hardBlocked === true) return { decision: 'DENY', permission: operation.permission, contextAccess: 'not-applicable', reason: 'hard-blocked action' };
    // `contextRead` marks a read for context budgeting, not a licence to widen the action: a caller
    // that set it on a write, execute or destructive operation still gets the profile decision. Only
    // a read-class permission is unrestricted, because reading permitted workspace content is not a
    // side effect (#140 review).
    if (isReadLevel(operation.permission) && (operation.contextRead === true || operation.permission === 'filesystem.read')) {
      return { decision: 'ALLOW', permission: operation.permission, contextAccess: 'unrestricted', reason: 'allowed workspace context read' };
    }
    const level = levelFor(operation.permission);
    return { decision: profile.defaults[level], permission: operation.permission, contextAccess: contextAccess(operation), reason: `${profile.name} profile ${level} default` };
  }
}

/** Reading permitted workspace content is not a side effect; everything else is policy-gated. */
function isReadLevel(permission: PermissionV2Class): boolean {
  return levelFor(permission) === 'READ';
}

function levelFor(permission: PermissionV2Class): 'READ' | 'WRITE' | 'EXECUTE' | 'DANGEROUS' {
  if (permission.endsWith('.read') || permission === 'shell.safe') return 'READ';
  if (permission.endsWith('.write')) return 'WRITE';
  if (permission === 'process.control' || permission === 'browser.write') return 'EXECUTE';
  return 'DANGEROUS';
}

function contextAccess(operation: PermissionV2Operation): 'unrestricted' | 'not-applicable' {
  const readLevel = isReadLevel(operation.permission) && (operation.contextRead === true || operation.permission === 'filesystem.read');
  return readLevel ? 'unrestricted' : 'not-applicable';
}
