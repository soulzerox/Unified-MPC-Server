import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type {
  InstallScope,
  InstallTarget,
  PruneServerInput,
  PruneServerResult,
  PruneSkillInput,
  PruneSkillResult,
} from '@unified-mpc/extensions';
import { missingOptionValue, unexpectedOption } from './options.js';

export interface PruneSkillCommand {
  readonly kind: 'prune-skill';
  readonly name: string;
  readonly targets?: readonly InstallTarget[];
  readonly scope?: InstallScope;
  readonly workspaceRoot?: string;
}

export interface PruneServerCommand {
  readonly kind: 'prune-server';
  readonly name: string;
  readonly targets?: readonly InstallTarget[];
  readonly scope?: InstallScope;
  readonly workspaceRoot?: string;
  readonly killProcess?: boolean;
}

export function parsePruneSkillArgs(args: readonly string[]): Result<PruneSkillCommand> {
  if (args.length < 1) {
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc prune skill <name> [--targets <t1,t2,...>] [--scope global|workspace] [--workspace <path>]'));
  }

  const name = args[0]!.trim();
  if (name.length === 0) {
    return err(appError('INVALID_INPUT', 'Skill name is required'));
  }
  if (name.startsWith('-')) {
    return err(appError('INVALID_INPUT', `Skill name must not start with '-': "${name}"`));
  }

  let targets: InstallTarget[] = ['unified-mpc'];
  let scope: InstallScope | undefined;
  let workspaceRoot: string | undefined;

  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (flag === '--targets') {
      if (value === undefined) return missingOptionValue(flag);
      targets = value.split(',').map((t) => t.trim() as InstallTarget).filter(Boolean);
      i += 1;
    } else if (flag === '--scope') {
      if (value === undefined) return missingOptionValue(flag);
      scope = value.trim() as InstallScope;
      i += 1;
    } else if (flag === '--workspace') {
      if (value === undefined) return missingOptionValue(flag);
      workspaceRoot = value.trim();
      i += 1;
    } else {
      return unexpectedOption(flag);
    }
  }

  return ok({
    kind: 'prune-skill',
    name,
    targets,
    ...(scope ? { scope } : (workspaceRoot ? { scope: 'workspace' } : {})),
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
}

export function parsePruneServerArgs(args: readonly string[]): Result<PruneServerCommand> {
  if (args.length < 1) {
    return err(appError('INVALID_INPUT', 'Usage: unified-mpc prune server <name> [--targets <t1,t2,...>] [--scope global|workspace] [--workspace <path>] [--no-kill]'));
  }

  const name = args[0]!.trim();
  if (name.length === 0) {
    return err(appError('INVALID_INPUT', 'Server name is required'));
  }
  if (name.startsWith('-')) {
    return err(appError('INVALID_INPUT', `Server name must not start with '-': "${name}"`));
  }

  let targets: InstallTarget[] = ['unified-mpc'];
  let scope: InstallScope | undefined;
  let workspaceRoot: string | undefined;
  let killProcess = true;

  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (flag === '--targets') {
      if (value === undefined) return missingOptionValue(flag);
      targets = value.split(',').map((t) => t.trim() as InstallTarget).filter(Boolean);
      i += 1;
    } else if (flag === '--scope') {
      if (value === undefined) return missingOptionValue(flag);
      scope = value.trim() as InstallScope;
      i += 1;
    } else if (flag === '--workspace') {
      if (value === undefined) return missingOptionValue(flag);
      workspaceRoot = value.trim();
      i += 1;
    } else if (flag === '--no-kill') {
      killProcess = false;
    } else {
      return unexpectedOption(flag);
    }
  }

  return ok({
    kind: 'prune-server',
    name,
    targets,
    ...(scope ? { scope } : (workspaceRoot ? { scope: 'workspace' } : {})),
    killProcess,
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
}

export async function runPruneSkill(
  service: { pruneSkill(input: PruneSkillInput): Promise<Result<PruneSkillResult>> },
  input: PruneSkillInput,
): Promise<Result<PruneSkillResult>> {
  return service.pruneSkill(input);
}

export async function runPruneServer(
  service: { pruneServer(input: PruneServerInput): Promise<Result<PruneServerResult>> },
  input: PruneServerInput,
): Promise<Result<PruneServerResult>> {
  return service.pruneServer(input);
}

