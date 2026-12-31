import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { execFile } from 'node:child_process';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  APPROVAL_TARGET_STATE_ALGORITHM,
  canonicalJsonStringify,
  createTraceSpanId,
  formatTraceparent,
  isTraceId,
  type ApprovalTargetState,
} from '@unified-mpc/domain';
import type { MutationKind } from './mutation-policy.js';
import { requestNamedPaths } from './harness-runtime.js';

/**
 * Target-state binding for approvals (#19 §14, slice 40 design).
 *
 * Captures one canonical, bounded document describing the local targets an
 * action will touch — filesystem ancestors/targets/content and Git repository
 * identity/HEAD/index/status — and hashes it with SHA-256. The digest is stored
 * with the approval record and recomputed at spend time; a mismatch is
 * `target-drift`. The helper never returns target content, only a hash.
 */

export const MAX_TARGET_STATE_PATHS = 64;
export const MAX_TARGET_STATE_DEPTH = 128;
export const MAX_TARGET_STATE_DIRECTORY_ENTRIES = 200;
export const MAX_TARGET_STATE_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TARGET_STATE_GIT_OUTPUT_BYTES = 1024 * 1024;

const COMMAND_TOOLS = new Set([
  'shell', 'wsl_exec', 'process_start',
  'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build',
]);

const SCRIPT_RUNNERS = new Set([
  'make', 'cmake', 'ninja', 'python', 'python3', 'py', 'node', 'deno',
  'bash', 'sh', 'zsh', 'fish', 'powershell', 'pwsh', 'cmd',
  'ruby', 'perl', 'php', 'java', 'dotnet', 'msbuild', 'gradle', 'gradlew',
  'mvn', 'just', 'task',
]);

const PACKAGE_MANAGERS = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'pip', 'pip3', 'poetry', 'uv', 'gem',
  'go', 'composer', 'apt', 'apt-get', 'dnf', 'yum', 'brew', 'winget', 'choco',
  'nix', 'nix-env',
]);

const PATH_MUTATOR_ALLOWED_SHORT_FLAGS: Readonly<Record<string, RegExp>> = {
  rm: /^-[fRrvidP]+$/,
  unlink: /^-[fRrvidP]+$/,
  rmdir: /^-[pv]+$/,
  del: /^-[fRrvidP]+$/,
  erase: /^-[fRrvidP]+$/,
  shred: /^-[fRrvidPuz]+$/,
  cp: /^-[finrRauvpT]+$/,
  mv: /^-[finrRauvT]+$/,
  touch: /^-[acmfh]+$/,
  mkdir: /^-[pmv]+$/,
  tee: /^-[aip]+$/,
  truncate: /^-[co]+$/,
  ln: /^-[sfnrvT]+$/,
  install: /^-[dDvs]+$/,
  chmod: /^-[RcvfHLP]+$/,
  chown: /^-[RcvfHLP]+$/,
  chgrp: /^-[RcvfHLP]+$/,
};

const PATH_MUTATOR_ALLOWED_LONG_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  rm: new Set(['--force', '--recursive', '--verbose', '--dir', '--preserve-root', '--one-file-system', '--interactive']),
  unlink: new Set(['--force', '--verbose']),
  rmdir: new Set(['--parents', '--verbose', '--ignore-fail-on-non-empty']),
  del: new Set(['--force', '--recursive', '--verbose']),
  erase: new Set(['--force', '--recursive', '--verbose']),
  shred: new Set(['--force', '--remove', '--zero', '--verbose']),
  cp: new Set(['--force', '--interactive', '--no-clobber', '--recursive', '--archive', '--update', '--verbose', '--preserve']),
  mv: new Set(['--force', '--interactive', '--no-clobber', '--update', '--verbose']),
  touch: new Set(['--no-create', '--no-dereference']),
  mkdir: new Set(['--parents', '--verbose']),
  tee: new Set(['--append', '--ignore-interrupts']),
  truncate: new Set(['--no-create', '--io-blocks']),
  ln: new Set(['--symbolic', '--force', '--no-dereference', '--verbose', '--relative']),
  install: new Set(['--directory', '--verbose', '--strip']),
  chmod: new Set(['--recursive', '--verbose', '--changes', '--silent', '--quiet', '--preserve-root']),
  chown: new Set(['--recursive', '--verbose', '--changes', '--silent', '--quiet', '--preserve-root']),
  chgrp: new Set(['--recursive', '--verbose', '--changes', '--silent', '--quiet', '--preserve-root']),
};

const UNBOUNDED_PERMISSION_COMMANDS = new Set(['setfacl', 'icacls', 'takeown', 'cacls']);
const SKIP_FIRST_OPERAND = new Set(['chmod', 'chown', 'chgrp']);

const GIT_PATH_MUTATING_SUBCOMMANDS = new Set([
  'add', 'am', 'apply', 'checkout', 'cherry-pick', 'clean', 'merge', 'mv',
  'pull', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch',
]);

const GIT_VALUE_GLOBAL_OPTIONS = new Set([
  '-c', '--config-env', '--exec-path', '--super-prefix',
]);

const GIT_REDIRECT_GLOBAL_OPTIONS = new Set([
  '--git-dir', '--work-tree', '--namespace',
]);

export interface ApprovalTargetExtraction {
  readonly paths: readonly string[];
  readonly git: boolean;
  /** `git -C` directories in order; resolved against the workspace root before use. */
  readonly gitDirectories?: readonly string[];
  readonly unbounded: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function readExecutable(input: Readonly<Record<string, unknown>>): string {
  return typeof input.executable === 'string' ? input.executable.trim() : '';
}

/** Shared command spec parser used by both risk classification and target extraction. */
export function readCommandSpec(input: Readonly<Record<string, unknown>>): { readonly executable: string; readonly args: readonly string[] } {
  const prepared = isRecord(input.__unifiedMpcApprovedProjectCommand)
    ? input.__unifiedMpcApprovedProjectCommand
    : undefined;
  if (prepared !== undefined) {
    return {
      executable: readExecutable(prepared),
      args: stringArray(prepared.args ?? prepared.arguments),
    };
  }
  return {
    executable: readExecutable(input),
    args: stringArray(input.arguments ?? input.args),
  };
}

export function executableBasename(executable: string): string {
  const raw = executable.trim().replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() ?? '';
  return raw.replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/i, '');
}

function looksUnboundedOperand(value: string): boolean {
  return /[*?[\]{};|&<>()`$~'"!\n\r]/.test(value);
}

function isAllowedPathMutatorOption(basename: string, arg: string): boolean {
  if (arg === '--') return true;
  if (arg.startsWith('--')) {
    const flags = PATH_MUTATOR_ALLOWED_LONG_FLAGS[basename];
    return flags !== undefined && flags.has(arg);
  }
  if (arg.startsWith('-')) {
    const pattern = PATH_MUTATOR_ALLOWED_SHORT_FLAGS[basename];
    return pattern !== undefined && pattern.test(arg);
  }
  return true;
}

interface ParsedGitArguments {
  readonly unbounded: boolean;
  readonly directories: readonly string[];
  readonly subcommand?: string;
  readonly rest: readonly string[];
}

/** Read Git global options before the subcommand so `git -C dir` binds the repository it actually targets. */
function parseGitArguments(args: readonly string[]): ParsedGitArguments {
  const directories: string[] = [];
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '-C') {
      const directory = args[index + 1];
      if (directory === undefined || directory.length === 0 || looksUnboundedOperand(directory)) {
        return { unbounded: true, directories, rest: [] };
      }
      directories.push(directory);
      index += 2;
      continue;
    }
    if (arg.startsWith('-C') && arg.length > 2) {
      const directory = arg.slice(2);
      if (looksUnboundedOperand(directory)) return { unbounded: true, directories, rest: [] };
      directories.push(directory);
      index += 1;
      continue;
    }
    if (GIT_REDIRECT_GLOBAL_OPTIONS.has(arg) || arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) {
      return { unbounded: true, directories, rest: [] };
    }
    if (GIT_VALUE_GLOBAL_OPTIONS.has(arg)) {
      if (args[index + 1] === undefined) return { unbounded: true, directories, rest: [] };
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      index += 1;
      continue;
    }
    return {
      unbounded: false,
      directories,
      subcommand: arg,
      rest: args.slice(index + 1),
    };
  }
  return { unbounded: false, directories, rest: [] };
}

function extractGitTargets(args: readonly string[]): ApprovalTargetExtraction {
  const parsed = parseGitArguments(args);
  if (parsed.unbounded) return { paths: [], git: true, unbounded: true };
  const separator = parsed.rest.indexOf('--');
  if (parsed.subcommand === undefined
    || separator === -1
    || !GIT_PATH_MUTATING_SUBCOMMANDS.has(parsed.subcommand)) {
    return {
      paths: [],
      git: true,
      ...(parsed.directories.length === 0 ? {} : { gitDirectories: parsed.directories }),
      unbounded: false,
    };
  }
  const paths = parsed.rest.slice(separator + 1);
  if (paths.length === 0 || paths.some(looksUnboundedOperand)) {
    return { paths: [], git: true, unbounded: true };
  }
  return {
    paths,
    git: true,
    ...(parsed.directories.length === 0 ? {} : { gitDirectories: parsed.directories }),
    unbounded: false,
  };
}

function commandArgs(input: Readonly<Record<string, unknown>>): readonly string[] {
  return stringArray(input.arguments ?? input.args);
}

function extractCommandTargets(input: Readonly<Record<string, unknown>>): ApprovalTargetExtraction {
  const { executable, args } = readCommandSpec(input);
  const basename = executableBasename(executable);
  if (basename === 'git') return extractGitTargets(args);
  if (UNBOUNDED_PERMISSION_COMMANDS.has(basename)) return { paths: [], git: false, unbounded: true };
  const knownMutator = Object.hasOwn(PATH_MUTATOR_ALLOWED_SHORT_FLAGS, basename);
  if (!knownMutator) {
    // Script runners and package managers are opaque executables: no local
    // target set is claimed and the existing uncertainty text stands.
    if (SCRIPT_RUNNERS.has(basename) || PACKAGE_MANAGERS.has(basename)) {
      return { paths: [], git: false, unbounded: false };
    }
    return { paths: [], git: false, unbounded: false };
  }
  if (looksUnboundedOperand(executable) || args.some(looksUnboundedOperand)) {
    return { paths: [], git: false, unbounded: true };
  }
  const operands: string[] = [];
  let optionTerminated = false;
  for (const arg of args) {
    if (!optionTerminated && arg === '--') {
      optionTerminated = true;
      continue;
    }
    if (!optionTerminated && arg.startsWith('-') && arg !== '-') {
      if (!isAllowedPathMutatorOption(basename, arg)) return { paths: [], git: false, unbounded: true };
      continue;
    }
    operands.push(arg);
  }
  const paths = SKIP_FIRST_OPERAND.has(basename) ? operands.slice(1) : operands;
  if (paths.length === 0) return { paths: [], git: false, unbounded: true };
  return { paths, git: false, unbounded: false };
}

/**
 * Extract the concrete local target set the approval binds. This is the one
 * extraction shared by blast radius, path facts and target-state digests.
 */
export function extractApprovalTargetStateTargets(toolName: string, input: unknown): ApprovalTargetExtraction {
  if (toolName === 'git') {
    const record = isRecord(input) ? input : {};
    return extractGitTargets(commandArgs(record));
  }
  if (COMMAND_TOOLS.has(toolName)) {
    return extractCommandTargets(isRecord(input) ? input : {});
  }
  return { paths: requestNamedPaths(toolName, input), git: false, unbounded: false };
}

export function extractApprovalTargetPaths(toolName: string, input: unknown): readonly string[] {
  return extractApprovalTargetStateTargets(toolName, input).paths;
}

export type TargetStateDigestFailureReason = 'unbounded' | 'unreadable' | 'unsupported-platform';

export type ComputeTargetStateDigestResult =
  | { readonly ok: true; readonly required: true; readonly state: ApprovalTargetState }
  | { readonly ok: true; readonly required: false; readonly state: undefined }
  | { readonly ok: false; readonly reason: TargetStateDigestFailureReason };

export interface ComputeTargetStateDigestInput {
  readonly toolName: string;
  readonly input: unknown;
  readonly mutationKind: MutationKind;
  readonly workspaceRoot?: string;
  /** Test seam; defaults to the running platform. */
  readonly platform?: NodeJS.Platform;
  /** Bounded invocation trace id exported as TRACEPARENT to target-state Git probes. */
  readonly traceId?: string;
}

class TargetStateFailure extends Error {
  public constructor(public readonly reason: TargetStateDigestFailureReason) {
    super(reason);
  }
}

function fail(reason: TargetStateDigestFailureReason): never {
  throw new TargetStateFailure(reason);
}

function sha256Hex(data: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

function identity(stats: BigIntStats): {
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
} {
  return {
    dev: Number(stats.dev),
    ino: Number(stats.ino),
    mode: Number(stats.mode),
  };
}

function lstatOrMissing(target: string): Promise<BigIntStats | null> {
  return lstat(target, { bigint: true }).catch((error: unknown) => {
    const code = isRecord(error) ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return fail('unreadable');
  });
}

async function canonicalizePath(lexical: string): Promise<string> {
  let current = path.resolve(lexical);
  const trailing: string[] = [];
  for (let depth = 0; depth < MAX_TARGET_STATE_DEPTH; depth += 1) {
    try {
      const real = await realpath(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing);
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') fail('unreadable');
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return trailing.length === 0 ? current : path.join(current, ...trailing);
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
  return fail('unreadable');
}

function typeOfStats(stats: BigIntStats): 'file' | 'directory' | 'symlink' | 'other' {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

function statHeader(stats: BigIntStats): Record<string, unknown> {
  return {
    ...identity(stats),
    size: Number(stats.size),
    mtimeNs: stats.mtimeNs.toString(),
    ctimeNs: stats.ctimeNs.toString(),
  };
}

async function hashFileWithinCap(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return fail('unreadable');
  }
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_TARGET_STATE_FILE_BYTES) return fail('unbounded');
      hash.update(buffer.subarray(0, bytesRead));
    }
    return `sha256:${hash.digest('hex')}`;
  } catch (error) {
    if (error instanceof TargetStateFailure) throw error;
    return fail('unreadable');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function collectDirectoryEntries(root: string): Promise<readonly string[]> {
  const entries: string[] = [];
  const visit = async (absoluteDir: string, relativeDir: string, depth: number): Promise<void> => {
    let names: string[];
    let handle;
    try {
      handle = await opendir(absoluteDir);
    } catch {
      return fail('unreadable');
    }
    try {
      names = [];
      for await (const entry of handle) names.push(entry.name);
    } catch {
      return fail('unreadable');
    } finally {
      await handle.close().catch(() => undefined);
    }
    names.sort();
    for (const name of names) {
      if (entries.length >= MAX_TARGET_STATE_DIRECTORY_ENTRIES) return fail('unbounded');
      const absolute = path.join(absoluteDir, name);
      const relative = relativeDir.length === 0 ? name : `${relativeDir}/${name}`;
      const info = await lstatOrMissing(absolute);
      if (info === null) {
        entries.push(`${relative}:missing:0:-`);
        continue;
      }
      const type = typeOfStats(info);
      const size = Number(info.size);
      if (type === 'file') {
        entries.push(`${relative}:file:${size}:${await hashFileWithinCap(absolute)}`);
      } else if (type === 'directory') {
        if (depth + 1 > MAX_TARGET_STATE_DEPTH) return fail('unreadable');
        entries.push(`${relative}:directory:${size}:`);
        await visit(absolute, relative, depth + 1);
      } else if (type === 'symlink') {
        let target: string;
        try {
          const raw = await readlink(absolute);
          target = await realpath(absolute).catch(() =>
            path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(path.dirname(absolute), raw));
        } catch {
          return fail('unreadable');
        }
        entries.push(`${relative}:symlink:${size}:${target}`);
      } else {
        entries.push(`${relative}:other:${size}:`);
      }
    }
  };
  await visit(root, '', 0);
  entries.sort();
  return entries;
}

async function collectAncestors(canonicalTarget: string): Promise<readonly Record<string, unknown>[]> {
  const parent = path.dirname(canonicalTarget);
  const parsed = path.parse(parent);
  const relative = parent.slice(parsed.root.length);
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  const chain = [parsed.root];
  let accumulated = parsed.root;
  for (const segment of segments) {
    accumulated = path.join(accumulated, segment);
    chain.push(accumulated);
  }
  if (chain.length > MAX_TARGET_STATE_DEPTH) return fail('unreadable');
  const ancestors: Array<Record<string, unknown>> = [];
  for (const component of chain) {
    const info = await lstatOrMissing(component);
    if (info === null) break;
    ancestors.push({ path: component, type: typeOfStats(info), ...identity(info) });
    if (!info.isDirectory()) break;
  }
  return ancestors;
}

async function collectFilesystemDocument(
  targets: readonly string[],
  workspaceRoot: string,
  pathsBase: string = workspaceRoot,
): Promise<{ document: Record<string, unknown>; canonicalPaths: readonly string[] }> {
  const canonicalRoot = await canonicalizePath(workspaceRoot);
  const rootInfo = await lstatOrMissing(canonicalRoot);
  if (rootInfo === null) return fail('unreadable');
  const workspaceRootDocument = { path: canonicalRoot, ...identity(rootInfo) };

  const uniquePaths = new Map<string, string>();
  for (const target of targets) {
    const lexical = path.resolve(pathsBase, target);
    // Resolve the parent chain (including symlinked parents) but keep the final
    // component so a symlink itself is encoded as a symlink, not followed away.
    const canonicalParent = await canonicalizePath(path.dirname(lexical));
    const canonical = path.join(canonicalParent, path.basename(lexical));
    uniquePaths.set(canonical, canonical);
    if (uniquePaths.size > MAX_TARGET_STATE_PATHS) return fail('unbounded');
  }

  const canonicalPaths = [...uniquePaths.keys()].sort();
  const targetsDocument: Array<Record<string, unknown>> = [];
  for (const canonical of canonicalPaths) {
    const ancestors = await collectAncestors(canonical);
    const info = await lstatOrMissing(canonical);
    if (info === null) {
      targetsDocument.push({ path: canonical, type: 'missing', ancestors });
      continue;
    }
    const type = typeOfStats(info);
    const entry: Record<string, unknown> = {
      path: canonical,
      type,
      ...statHeader(info),
      ancestors,
    };
    if (type === 'file') {
      entry.contentSha256 = await hashFileWithinCap(canonical);
    } else if (type === 'directory') {
      entry.entries = await collectDirectoryEntries(canonical);
    } else if (type === 'symlink') {
      let raw: string;
      try {
        raw = await readlink(canonical);
      } catch {
        return fail('unreadable');
      }
      const lexicalDestination = path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(path.dirname(canonical), raw);
      const resolved = await realpath(canonical).catch(() => lexicalDestination);
      entry.symlinkTarget = resolved;
      const resolvedInfo = await lstatOrMissing(resolved);
      if (resolvedInfo !== null && resolvedInfo.isFile()) {
        entry.contentSha256 = await hashFileWithinCap(resolved);
      }
    }
    targetsDocument.push(entry);
  }
  return {
    document: { workspaceRoot: workspaceRootDocument, targets: targetsDocument },
    canonicalPaths,
  };
}

interface GitRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly overflow?: boolean;
}

function pathAfterFields(record: string, fieldCount: number): string | undefined {
  let index = 0;
  for (let field = 0; field < fieldCount; field += 1) {
    const space = record.indexOf(' ', index);
    if (space === -1) return undefined;
    index = space + 1;
  }
  return record.slice(index);
}

/**
 * Extract worktree paths from NUL-delimited `git status --porcelain=v2 -z`
 * output so already-dirty and untracked bytes are bound, not only the status
 * text. Rename records carry a second NUL-separated original path.
 */
function parsePorcelainV2Paths(output: string): string[] {
  const paths: string[] = [];
  let skipRenameSource = false;
  for (const record of output.split('\0')) {
    if (record.length === 0) continue;
    if (skipRenameSource) {
      skipRenameSource = false;
      continue;
    }
    const kind = record[0];
    if (kind === '1' || kind === '2' || kind === 'u') {
      const fieldCount = kind === '1' ? 8 : kind === '2' ? 9 : 10;
      const target = pathAfterFields(record, fieldCount);
      if (target !== undefined) paths.push(target);
      if (kind === '2') skipRenameSource = true;
    } else if (kind === '?') {
      const target = pathAfterFields(record, 1);
      if (target !== undefined) paths.push(target);
    }
  }
  return paths;
}

function runGit(workspaceRoot: string, args: readonly string[], traceId?: string): Promise<GitRunResult> {
  const traceparent = isTraceId(traceId) ? formatTraceparent(traceId, createTraceSpanId()) : undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
    // Read-only inspection must never refresh/write the index or prompt.
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'TRACEPARENT') delete env[key];
  }
  if (traceparent !== undefined) env.TRACEPARENT = traceparent;
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', workspaceRoot, ...args],
      {
        encoding: 'utf8',
        maxBuffer: MAX_TARGET_STATE_GIT_OUTPUT_BYTES,
        timeout: 15_000,
        windowsHide: true,
        env,
      },
      (error, stdout) => {
        if (error === null) {
          resolve({ ok: true, stdout });
          return;
        }
        const code = isRecord(error) ? error.code : undefined;
        resolve({
          ok: false,
          stdout: typeof stdout === 'string' ? stdout : '',
          ...(code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { overflow: true } : {}),
        });
      },
    );
  });
}

async function requiredGitOutput(workspaceRoot: string, args: readonly string[], traceId?: string): Promise<string> {
  const result = await runGit(workspaceRoot, args, traceId);
  if (result.ok) return result.stdout.trim();
  return fail(result.overflow === true ? 'unbounded' : 'unreadable');
}

async function collectGitDocument(
  gitBase: string,
  worktreePathFilter?: { readonly paths: readonly string[]; readonly pathsBase: string },
  traceId?: string,
): Promise<Record<string, unknown>> {
  const topLevel = await canonicalizePath(await requiredGitOutput(gitBase, ['rev-parse', '--show-toplevel'], traceId));
  const gitDir = await canonicalizePath(await requiredGitOutput(gitBase, ['rev-parse', '--absolute-git-dir'], traceId));
  const commonDirRaw = await requiredGitOutput(gitBase, ['rev-parse', '--git-common-dir'], traceId);
  const commonDir = await canonicalizePath(path.resolve(gitBase, commonDirRaw));
  const indexPathRaw = await requiredGitOutput(gitBase, ['rev-parse', '--git-path', 'index'], traceId);
  const indexPath = await canonicalizePath(path.resolve(gitBase, indexPathRaw));

  const gitDirInfo = await lstatOrMissing(gitDir);
  const commonDirInfo = await lstatOrMissing(commonDir);
  if (gitDirInfo === null || commonDirInfo === null) return fail('unreadable');

  const head = await runGit(gitBase, ['rev-parse', '--verify', '--quiet', 'HEAD'], traceId);
  const headOid = head.ok && head.stdout.trim().length > 0
    ? head.stdout.trim()
    : head.overflow === true ? fail('unbounded') : 'unborn';
  const symbolic = await runGit(gitBase, ['symbolic-ref', '-q', 'HEAD'], traceId);
  const headRef = symbolic.ok && symbolic.stdout.trim().length > 0
    ? symbolic.stdout.trim()
    : headOid === 'unborn' ? 'absent' : 'detached';
  const branch = headRef.startsWith('refs/heads/')
    ? headRef.slice('refs/heads/'.length)
    : headRef === 'detached' ? 'detached' : 'absent';

  const indexInfo = await lstatOrMissing(indexPath);
  let indexDigest = 'absent';
  if (indexInfo !== null) {
    if (Number(indexInfo.size) > MAX_TARGET_STATE_FILE_BYTES) return fail('unbounded');
    indexDigest = await hashFileWithinCap(indexPath);
  }

  const status = await runGit(topLevel, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], traceId);
  if (!status.ok) return fail(status.overflow === true ? 'unbounded' : 'unreadable');
  const statusPaths = parsePorcelainV2Paths(status.stdout);
  const filterTargets = worktreePathFilter === undefined
    ? undefined
    : worktreePathFilter.paths.map((target) => path.resolve(worktreePathFilter.pathsBase, target));
  const worktreePaths = filterTargets === undefined || filterTargets.length === 0
    ? statusPaths
    : statusPaths.filter((statusPath) => {
      const absolute = path.resolve(topLevel, statusPath);
      return filterTargets.some((target) => absolute === target || absolute.startsWith(`${target}${path.sep}`));
    });
  const worktreeChanges = worktreePaths.length === 0
    ? { targets: [] }
    : (await collectFilesystemDocument(worktreePaths, topLevel, topLevel)).document;
  const worktreeChangesDigest = sha256Hex(canonicalJsonStringify(worktreeChanges));

  return {
    repoRealPath: topLevel,
    gitDir,
    commonDir,
    gitDirIdentity: identity(gitDirInfo),
    commonDirIdentity: identity(commonDirInfo),
    indexPath,
    headOid,
    headRef,
    branch,
    indexDigest,
    worktreeChangesDigest,
    porcelainStatusDigest: sha256Hex(status.stdout),
  };
}

/**
 * Combine per-child target states into one batch digest (#19 §12). Reuses the
 * shared algorithm prefix with an explicit `tool_batch` discriminator; entries
 * carry only children whose single-action state was required, in manifest order.
 */
export function combineBatchTargetState(
  entries: readonly { readonly callId: string; readonly state: ApprovalTargetState }[],
): ApprovalTargetState | undefined {
  if (entries.length === 0) return undefined;
  const canonical = canonicalJsonStringify({
    version: 1,
    scope: 'tool_batch',
    targets: entries.map((entry) => ({ callId: entry.callId, state: entry.state })),
  });
  return {
    version: 1,
    algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
    digest: sha256Hex(`${APPROVAL_TARGET_STATE_ALGORITHM}\n${canonical}`),
    kind: 'composite',
  };
}

/**
 * Compute the create-time requirement and digest for one action. Reads and
 * actions with no enumerable local target return `required: false`; a bounded
 * filesystem/Git target returns `required: true` with the digest; caps,
 * ambiguity, unreadable state or an unsupported platform fail closed.
 */
export async function computeTargetStateDigest(
  input: ComputeTargetStateDigestInput,
): Promise<ComputeTargetStateDigestResult> {
  if (input.mutationKind === 'read') {
    return { ok: true, required: false, state: undefined };
  }
  const extraction = extractApprovalTargetStateTargets(input.toolName, input.input);
  if (extraction.unbounded) return { ok: false, reason: 'unbounded' };
  if (extraction.paths.length === 0 && !extraction.git) {
    return { ok: true, required: false, state: undefined };
  }
  const platform = input.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') {
    return { ok: false, reason: 'unsupported-platform' };
  }
  if (input.workspaceRoot === undefined || input.workspaceRoot.length === 0) {
    return { ok: false, reason: 'unreadable' };
  }
  if (extraction.paths.length > MAX_TARGET_STATE_PATHS) return { ok: false, reason: 'unbounded' };
  try {
    const canonicalRoot = await canonicalizePath(input.workspaceRoot);
    let gitBase = canonicalRoot;
    for (const directory of extraction.gitDirectories ?? []) {
      gitBase = await canonicalizePath(path.resolve(gitBase, directory));
    }
    const filesystem = extraction.paths.length > 0
      ? await collectFilesystemDocument(extraction.paths, canonicalRoot, gitBase)
      : undefined;
    const git = extraction.git
      ? await collectGitDocument(gitBase, { paths: extraction.paths, pathsBase: gitBase }, input.traceId)
      : undefined;
    const document = filesystem !== undefined && git !== undefined
      ? { filesystem: filesystem.document, git }
      : filesystem !== undefined
        ? filesystem.document
        : git!;
    const canonical = canonicalJsonStringify(document);
    const digest = sha256Hex(`${APPROVAL_TARGET_STATE_ALGORITHM}\n${canonical}`);
    const kind: ApprovalTargetState['kind'] = filesystem !== undefined && git !== undefined
      ? 'composite'
      : git !== undefined ? 'git' : 'filesystem';
    return {
      ok: true,
      required: true,
      state: {
        version: 1,
        algorithm: APPROVAL_TARGET_STATE_ALGORITHM,
        digest,
        kind,
      },
    };
  } catch (error) {
    if (error instanceof TargetStateFailure) return { ok: false, reason: error.reason };
    return { ok: false, reason: 'unreadable' };
  }
}
