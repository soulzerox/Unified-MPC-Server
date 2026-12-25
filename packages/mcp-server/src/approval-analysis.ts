import { lstat, opendir, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH,
  MAX_APPROVAL_SAFEGUARD_ENTRIES,
  MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH,
  MAX_APPROVAL_UNCERTAINTY_ENTRIES,
  MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH,
  type ApprovalReversibility,
  type ApprovalRiskCategory,
} from '@unified-mpc/domain';
import { requestNamedPaths } from './harness-runtime.js';
import { executableBasename, extractApprovalTargetPaths, readCommandSpec } from './approval-target-state.js';
import { isDestructiveGitDiscardArgs, type GitCheckoutRefContext, type MutationKind } from './mutation-policy.js';

export interface ApprovalPathFact {
  readonly target: string;
  readonly resolvedPath?: string;
  readonly insideWorkspace?: boolean;
  readonly exists: boolean;
  readonly kind: 'file' | 'directory' | 'symlink' | 'missing' | 'unreadable' | 'other';
  readonly sizeBytes?: number;
  readonly entryCount?: number;
  readonly entryCountCapped?: boolean;
  readonly gitState?: 'tracked-clean' | 'tracked-modified' | 'untracked' | 'ignored' | 'unknown';
  readonly generated?: boolean;
  readonly symlinkTarget?: string;
}

export interface ApprovalAnalysisFacts {
  readonly paths?: readonly ApprovalPathFact[];
  readonly checkpoint?: { readonly id: string; readonly paths: readonly string[] };
  readonly workspace?: {
    readonly goalWorkspaceKind?: string;
    readonly branchName?: string;
    readonly parentWorkspaceId?: string;
    readonly checkpointId?: string;
  };
  readonly workspaceId?: string;
  readonly goalId?: string;
}

export interface ToolApprovalBlastRadiusInput {
  readonly toolName: string;
  /** Post-preparation input the approval freezes, so the report describes the exact action. */
  readonly input: unknown;
  /** Active workspace root, when the registry knows one. Absolute targets are annotated against it. */
  readonly workspaceRoot?: string;
  /** Facts measured from the workspace; absent means only the request-named targets are reported. */
  readonly pathFacts?: readonly ApprovalPathFact[];
}

export interface ToolApprovalAnalysisInput {
  readonly toolName: string;
  readonly input: unknown;
  readonly mutationKind: MutationKind;
  readonly workspaceRoot?: string;
  readonly facts?: ApprovalAnalysisFacts;
  readonly gitCheckoutRefContext?: GitCheckoutRefContext;
}

export interface ToolApprovalAnalysis {
  readonly category: ApprovalRiskCategory;
  readonly blastRadius?: readonly string[];
  readonly reversibility: ApprovalReversibility;
  readonly safeguards?: readonly string[];
  readonly uncertainty?: readonly string[];
}

/**
 * Single-action explanations keep their original eight-entry cap; only batch
 * manifest records may use the raised domain bound (#19 §12, slice 42).
 */
export const SINGLE_ACTION_BLAST_RADIUS_ENTRIES = 8;
/** One entry of the list is the "N more targets not listed" note, so a long list still fits the record's bound. */
const LISTED_TARGETS = SINGLE_ACTION_BLAST_RADIUS_ENTRIES - 1;
const TRUNCATION_SUFFIX = '...';

/**
 * Concrete targets an approval request would touch, derived from the request's
 * own path fields (#19 §8) — never from a caller-supplied analysis. Only the
 * request-named paths are claimed: a tool that names none (`git`, `shell`, a
 * host task) gets `undefined` rather than an invented scope, because absence of
 * a target in the request is not evidence of absence of an effect.
 */
export function buildToolApprovalBlastRadius(input: ToolApprovalBlastRadiusInput): readonly string[] | undefined {
  const targets = [...new Set(extractApprovalTargetPaths(input.toolName, input.input))];
  if (targets.length === 0) return undefined;
  const factsByTarget = new Map((input.pathFacts ?? []).map((fact) => [fact.target, fact]));
  const listed = targets.length <= SINGLE_ACTION_BLAST_RADIUS_ENTRIES ? targets : targets.slice(0, LISTED_TARGETS);
  const entries = listed.map((target) => boundedEntry(target, input.workspaceRoot, factsByTarget.get(target)));
  if (targets.length > SINGLE_ACTION_BLAST_RADIUS_ENTRIES) {
    entries.push(boundedEntry(`${targets.length - LISTED_TARGETS} more targets not listed`, undefined));
  }
  return entries;
}

/**
 * Collect filesystem facts for the request-named paths. Inspection is
 * best-effort and bounded: a missing file, a permission error, or a large
 * directory never blocks approval creation, it only reduces what the report
 * can state. `gitStateForPath` is supplied by the registry when a Git service
 * is available.
 */
export async function collectApprovalPathFacts(input: {
  readonly toolName: string;
  readonly input: unknown;
  readonly workspaceRoot?: string;
  readonly gitStateForPath?: (path: {
    readonly target: string;
    readonly resolvedPath?: string;
    readonly exists: boolean;
    readonly kind: ApprovalPathFact['kind'];
  }) => Promise<ApprovalPathFact['gitState']>;
}): Promise<readonly ApprovalPathFact[]> {
  const targets = [...new Set(extractApprovalTargetPaths(input.toolName, input.input))];
  const facts: ApprovalPathFact[] = [];
  for (const target of targets) {
    const resolvedPath = resolveInspectionPath(target, input.workspaceRoot);
    const containment = resolvedPath === undefined
      ? {}
      : await resolvePathContainment(resolvedPath, input.workspaceRoot);
    let insideWorkspace = containment.insideWorkspace;
    let fact: ApprovalPathFact = {
      target,
      exists: false,
      kind: 'missing',
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
      ...(insideWorkspace === undefined ? {} : { insideWorkspace }),
    };
    if (resolvedPath !== undefined) {
      try {
        const linkInfo = await lstat(resolvedPath);
        if (linkInfo.isSymbolicLink()) {
          let symlinkTarget: string | undefined;
          try { symlinkTarget = await readlink(resolvedPath); } catch { symlinkTarget = undefined; }
          if (input.workspaceRoot !== undefined) {
            const targetContainment = symlinkTarget === undefined
              ? containment
              : await resolvePathContainment(symlinkDestination(resolvedPath, symlinkTarget), input.workspaceRoot);
            insideWorkspace = targetContainment.insideWorkspace ?? false;
          }
          let sizeBytes: number | undefined;
          let entryCount: number | undefined;
          let entryCountCapped: boolean | undefined;
          // Never follow a symlink whose canonical target leaves the workspace;
          // the link itself is still worth reporting as a warning.
          if (insideWorkspace !== false) {
            try {
              const targetInfo = await stat(resolvedPath);
              if (targetInfo.isFile()) { sizeBytes = targetInfo.size; }
              else if (targetInfo.isDirectory()) {
                const summary = await summarizeDirectory(resolvedPath);
                entryCount = summary.entryCount;
                sizeBytes = summary.sizeBytes;
                if (summary.capped) entryCountCapped = true;
              }
            } catch {
              // Dangling symlink: the link itself is still a warning worth reporting.
            }
          }
          fact = {
            ...fact,
            ...(insideWorkspace === undefined ? {} : { insideWorkspace }),
            exists: true,
            kind: 'symlink',
            ...(symlinkTarget === undefined ? {} : { symlinkTarget }),
            ...(sizeBytes === undefined ? {} : { sizeBytes }),
            ...(entryCount === undefined ? {} : { entryCount }),
            ...(entryCountCapped === undefined ? {} : { entryCountCapped }),
          };
        } else if (linkInfo.isFile()) {
          fact = { ...fact, exists: true, kind: 'file', sizeBytes: linkInfo.size };
        } else if (linkInfo.isDirectory()) {
          const summary = insideWorkspace === false ? undefined : await summarizeDirectory(resolvedPath);
          fact = {
            ...fact,
            exists: true,
            kind: 'directory',
            ...(summary === undefined
              ? {}
              : {
                  entryCount: summary.entryCount,
                  sizeBytes: summary.sizeBytes,
                  ...(summary.capped ? { entryCountCapped: true } : {}),
                }),
          };
        } else {
          fact = { ...fact, exists: true, kind: 'other' };
        }
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
        fact = code === 'ENOENT' || code === 'ENOTDIR'
          ? { ...fact, exists: false, kind: 'missing' }
          : { ...fact, exists: false, kind: 'unreadable' };
      }
    }
    const generatedRelative = containment.workspaceRelativePath
      ?? (input.workspaceRoot === undefined && !isAbsoluteTarget(target) ? target : undefined);
    const generated = generatedRelative !== undefined && isGeneratedOutputPath(generatedRelative) || undefined;
    const gitState = input.gitStateForPath === undefined
      ? undefined
      : await input.gitStateForPath({ target, ...(resolvedPath === undefined ? {} : { resolvedPath }), exists: fact.exists, kind: fact.kind }).catch(() => undefined);
    facts.push({
      ...fact,
      ...(generated === undefined ? {} : { generated }),
      ...(gitState === undefined ? {} : { gitState }),
    });
  }
  return facts;
}

const MAX_DIRECTORY_SCAN_ENTRIES = 200;

async function summarizeDirectory(directory: string): Promise<{ readonly entryCount: number; readonly sizeBytes: number; readonly capped: boolean }> {
  let entryCount = 0;
  let sizeBytes = 0;
  let capped = false;
  const queue: string[] = [directory];
  while (queue.length > 0 && entryCount < MAX_DIRECTORY_SCAN_ENTRIES) {
    const current = queue.shift()!;
    let handle;
    try { handle = await opendir(current); } catch { continue; }
    try {
      while (true) {
        let entry;
        try { entry = await handle.read(); } catch { break; }
        if (entry === null) break;
        if (entryCount >= MAX_DIRECTORY_SCAN_ENTRIES) {
          capped = true;
          break;
        }
        entryCount += 1;
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) queue.push(fullPath);
        else {
          try { sizeBytes += (await lstat(fullPath)).size; } catch { /* unreadable entry: count it, no size */ }
        }
      }
    } finally {
      try { await handle.close(); } catch { /* already closed or gone */ }
    }
  }
  if (queue.length > 0 && entryCount >= MAX_DIRECTORY_SCAN_ENTRIES) capped = true;
  return { entryCount, sizeBytes, capped };
}

function resolveInspectionPath(target: string, workspaceRoot: string | undefined): string | undefined {
  if (isAbsoluteTarget(target)) return target;
  if (workspaceRoot === undefined) return undefined;
  const pathApi = approvalPathApi(workspaceRoot);
  return pathApi.resolve(pathApi.resolve(workspaceRoot), target);
}

function symlinkDestination(linkPath: string, target: string): string {
  const pathApi = approvalPathApi(linkPath);
  return pathApi.isAbsolute(target) ? pathApi.resolve(target) : pathApi.resolve(pathApi.dirname(linkPath), target);
}

interface PathContainment {
  readonly insideWorkspace?: boolean;
  readonly canonicalPath?: string;
  readonly workspaceRelativePath?: string;
}

/**
 * Containment is decided on canonical paths so an in-workspace symlink that
 * points outside is reported as outside the workspace and its target is not
 * inspected as if it were part of the project.
 */
async function resolvePathContainment(target: string, workspaceRoot: string | undefined): Promise<PathContainment> {
  if (workspaceRoot === undefined) return {};
  const pathApi = approvalPathApi(workspaceRoot);
  if (approvalPathApi(target) !== pathApi) return { insideWorkspace: false };
  const canonicalRoot = await realpath(workspaceRoot).catch(() => pathApi.resolve(workspaceRoot));
  const canonicalTarget = await realpath(target).catch(() => resolveMissingCanonicalTarget(target, pathApi));
  if (canonicalTarget === undefined) return { insideWorkspace: false };
  const insideWorkspace = isWithinRoot(canonicalTarget, canonicalRoot);
  const relative = pathApi.relative(canonicalRoot, canonicalTarget);
  const workspaceRelativePath = insideWorkspace
    && relative.length > 0
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
    ? relative
    : undefined;
  return {
    insideWorkspace,
    canonicalPath: canonicalTarget,
    ...(workspaceRelativePath === undefined ? {} : { workspaceRelativePath }),
  };
}

async function resolveMissingCanonicalTarget(target: string, pathApi: typeof path.win32): Promise<string | undefined> {
  let current = pathApi.resolve(target);
  const trailing: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = pathApi.dirname(current);
    if (parent === current) return undefined;
    trailing.unshift(pathApi.basename(current));
    current = parent;
    try {
      return pathApi.resolve(await realpath(current), ...trailing);
    } catch {
      // Keep walking up to the nearest existing ancestor.
    }
  }
  return undefined;
}

function isGeneratedOutputPath(workspaceRelativePath: string): boolean {
  const normalized = workspaceRelativePath.replaceAll('\\', '/').toLowerCase();
  const segments = normalized.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  return segments.some((segment) => [
    'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit',
    'target', 'node_modules', '.cache', 'generated', '__generated__',
  ].includes(segment));
}

/** Legacy mutation-kind-only mapping, kept for callers that classify before input analysis. */
export function buildToolApprovalRiskCategory(mutationKind: MutationKind): ApprovalRiskCategory {
  switch (mutationKind) {
    case 'read': return 'SAFE_READ';
    case 'bounded_write':
    case 'replace': return 'BOUNDED_MUTATION';
    case 'delete': return 'DESTRUCTIVE_FILE';
    case 'execute':
    case 'opaque_mutation': return 'UNKNOWN_HIGH_RISK';
  }
}

export function classifyToolApprovalRiskCategory(
  toolName: string,
  input: unknown,
  mutationKind: MutationKind,
  gitCheckoutRefContext?: GitCheckoutRefContext,
): ApprovalRiskCategory {
  const record = isPlainRecord(input) ? input : {};
  if (isSecretPathTool(toolName, record)) return 'CREDENTIAL_OR_SECRET_ACCESS';
  if (mutationKind === 'read') return 'SAFE_READ';
  if (toolName === 'git') return classifyGitRisk(stringArray(record.args), mutationKind, gitCheckoutRefContext);
  if (toolName === 'git_publish') return 'NETWORK_MUTATION';
  if (toolName === 'publish_approve') return 'NETWORK_MUTATION';
  if (toolName === 'web_fetch') return classifyWebFetchRisk(record);
  if (toolName === 'telemetry_dashboard') return 'NETWORK_MUTATION';
  if (toolName === 'mcp_call') return 'EXTERNAL_SIDE_EFFECT';
  if (['shell', 'wsl_exec', 'process_start', 'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build'].includes(toolName)) {
    return classifyCommandRisk(toolName, record, mutationKind, gitCheckoutRefContext);
  }
  if (['computer_use', 'dom_cdp', 'accessibility', 'input_event', 'ui_target_action', 'window', 'clipboard', 'audio', 'screen_record'].includes(toolName)) {
    return 'EXTERNAL_SIDE_EFFECT';
  }
  if (['codex_run', 'codex_stop', 'agent_swarm_run', 'scheduler', 'sandbox_exec', 'cancel_goal', 'cancel_scheduled_continuation', 'self_heal_apply', 'process_stop'].includes(toolName)) {
    return mutationKind === 'opaque_mutation' ? 'UNKNOWN_HIGH_RISK' : 'EXTERNAL_SIDE_EFFECT';
  }
  if (['plugin_install', 'mcp_install', 'skills_install'].includes(toolName)) return 'PACKAGE_INSTALL';
  if (['plugin_remove', 'hook_remove', 'skills_remove', 'mcp_remove', 'rag_forget'].includes(toolName)) return 'DESTRUCTIVE_FILE';
  if (toolName === 'hook_register') return 'SYSTEM_CONFIGURATION';
  if (mutationKind === 'delete') return 'DESTRUCTIVE_FILE';
  if (mutationKind === 'replace' || mutationKind === 'bounded_write') return 'BOUNDED_MUTATION';
  return 'UNKNOWN_HIGH_RISK';
}

function classifyGitRisk(args: readonly string[], mutationKind: MutationKind, gitCheckoutRefContext?: GitCheckoutRefContext): ApprovalRiskCategory {
  const subcommand = args[0]?.toLowerCase();
  if (subcommand === undefined || subcommand.startsWith('-')) return mutationKind === 'delete' ? 'DESTRUCTIVE_GIT' : 'UNKNOWN_HIGH_RISK';
  const rest = args.slice(1);
  const lower = rest.map((arg) => arg.toLowerCase());
  const destructive = subcommand === 'rm' || subcommand === 'clean'
    || (subcommand === 'reset' && lower.some((arg) => ['--hard', '--merge', '--keep', '--recurse-submodules'].includes(arg)))
    || (subcommand === 'restore' && (lower.includes('--worktree') || lower.includes('-w') || !lower.some((arg) => arg === '--staged' || arg === '-s')))
    || isDestructiveGitDiscardArgs(subcommand, rest, gitCheckoutRefContext)
    || (subcommand === 'branch' && lower.some((arg) => arg === '-d' || arg === '--delete' || /^-[a-z]*d/i.test(arg)))
    || (subcommand === 'tag' && lower.some((arg) => arg === '-d' || arg === '--delete'))
    || (subcommand === 'stash' && lower.some((arg) => arg === 'drop' || arg === 'clear'))
    || (subcommand === 'reflog' && lower.some((arg) => arg === 'delete' || arg === 'expire'))
    || (subcommand === 'worktree' && lower.some((arg) => arg === 'remove' || arg === 'prune'))
    || (subcommand === 'remote' && lower.some((arg) => arg === 'remove' || arg === 'rm'))
    || (subcommand === 'push' && (lower.includes('--delete') || lower.includes('-d') || rest.some((arg) => arg.startsWith(':'))));
  if (destructive) return 'DESTRUCTIVE_GIT';
  if (subcommand === 'push' || subcommand === 'fetch' || subcommand === 'pull') return 'NETWORK_MUTATION';
  return mutationKind === 'delete' ? 'DESTRUCTIVE_GIT' : 'BOUNDED_MUTATION';
}

function classifyWebFetchRisk(input: Readonly<Record<string, unknown>>): ApprovalRiskCategory {
  const method = typeof input.method === 'string' ? input.method.trim().toUpperCase() : 'GET';
  if (method === 'GET' || method === 'HEAD') return 'SAFE_READ';
  return 'NETWORK_MUTATION';
}

function classifyCommandRisk(toolName: string, input: Readonly<Record<string, unknown>>, mutationKind: MutationKind, gitCheckoutRefContext?: GitCheckoutRefContext): ApprovalRiskCategory {
  const { executable, args } = readCommandSpec(input);
  const basename = executableBasename(executable);
  const lowerArgs = args.map((arg) => arg.toLowerCase());
  if (isPrivilegedExecutable(basename)) return 'PRIVILEGED_SYSTEM';
  if (isPermissionExecutable(basename)) return 'PERMISSION_CHANGE';
  if (isSystemConfigExecutable(basename)) return 'SYSTEM_CONFIGURATION';
  if (isPackageManager(basename)) {
    if (isPackageScriptInvocation(basename, args)) return 'UNKNOWN_HIGH_RISK';
    if (lowerArgs.some((arg) => ['-g', '--global', '--system'].includes(arg))) return 'PRIVILEGED_SYSTEM';
    return 'PACKAGE_INSTALL';
  }
  if (isScriptRunner(basename) || executable.startsWith('./') || executable.startsWith('../')) return 'UNKNOWN_HIGH_RISK';
  if (basename === 'git') return classifyGitRisk(args, mutationKind, gitCheckoutRefContext);
  if (basename === 'curl' || basename === 'wget' || basename === 'http') {
    const method = networkMutationMethod(basename, args);
    if (method !== undefined) return 'NETWORK_MUTATION';
    if (basename === 'wget' || hasOutputTarget(args)) return 'BOUNDED_MUTATION';
    return 'SAFE_READ';
  }
  if (['ssh', 'scp', 'rsync', 'sftp', 'ftp', 'telnet'].includes(basename)) return 'EXTERNAL_SIDE_EFFECT';
  if (['rm', 'unlink', 'rmdir', 'del', 'erase', 'shred'].includes(basename)) return 'DESTRUCTIVE_FILE';
  if (args.some((arg) => looksSecretRelated(arg)) || (executable.length > 0 && looksSecretRelated(executable))) return 'CREDENTIAL_OR_SECRET_ACCESS';
  if (['cp', 'mv', 'touch', 'mkdir', 'tee', 'truncate', 'ln', 'install'].includes(basename)) return 'BOUNDED_MUTATION';
  if (mutationKind === 'delete') return 'DESTRUCTIVE_FILE';
  if (mutationKind === 'replace' || mutationKind === 'bounded_write') return 'BOUNDED_MUTATION';
  return 'UNKNOWN_HIGH_RISK';
}

function isPrivilegedExecutable(basename: string): boolean {
  return ['sudo', 'su', 'doas', 'runas', 'pkexec', 'gsudo'].includes(basename);
}

function isPermissionExecutable(basename: string): boolean {
  return ['chmod', 'chown', 'chgrp', 'setfacl', 'icacls', 'takeown', 'cacls'].includes(basename);
}

function isSystemConfigExecutable(basename: string): boolean {
  return ['systemctl', 'service', 'launchctl', 'sc', 'reg', 'regedit', 'sysctl', 'networksetup', 'ufw', 'firewall-cmd', 'iptables', 'nft', 'msconfig'].includes(basename);
}

function isPackageManager(basename: string): boolean {
  return ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'pip', 'pip3', 'poetry', 'uv', 'gem', 'go', 'composer', 'apt', 'apt-get', 'dnf', 'yum', 'brew', 'winget', 'choco', 'nix', 'nix-env'].includes(basename);
}

function isPackageScriptInvocation(basename: string, args: readonly string[]): boolean {
  const first = args[0]?.toLowerCase();
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(basename)) {
    if (first === 'run' || first === 'run-script' || first === 'exec' || first === 'dlx' || first === 'x') return true;
    // `yarn <script>` and `pnpm <script>` run a package script unless the
    // token is a known package command.
    if (first !== undefined && !['install', 'add', 'remove', 'update', 'upgrade', 'ci', 'ls', 'list', 'outdated', 'audit', 'config', 'init', 'link', 'unlink', 'publish', 'pack', 'why', 'info', 'view'].includes(first)) return true;
  }
  return false;
}

function isScriptRunner(basename: string): boolean {
  return ['make', 'cmake', 'ninja', 'python', 'python3', 'py', 'node', 'deno', 'bash', 'sh', 'zsh', 'fish', 'powershell', 'pwsh', 'cmd', 'ruby', 'perl', 'php', 'java', 'dotnet', 'msbuild', 'gradle', 'gradlew', 'mvn', 'just', 'task'].includes(basename);
}

function looksSecretRelated(value: string): boolean {
  return /(?:^|[\\/._-])(?:\.env(?:\.[^\\/]+)?|id_rsa|id_ed25519|credentials?|secrets?|tokens?|keychain|\.aws|\.ssh|\.gnupg)(?:$|[\\/._-])/i.test(value)
    || /(?:api[_-]?key|password|private[_-]?key|bearer)/i.test(value);
}

function isSecretPathTool(toolName: string, input: Readonly<Record<string, unknown>>): boolean {
  if (!['write_file', 'edit_file', 'apply_patch', 'move_file', 'copy_file', 'delete_file', 'read_file', 'read_files', 'read_file_page'].includes(toolName)) return false;
  const targets = requestNamedPaths(toolName, input);
  return targets.some((target) => looksSecretRelated(target));
}

export function buildToolApprovalAnalysis(input: ToolApprovalAnalysisInput): ToolApprovalAnalysis {
  const category = classifyToolApprovalRiskCategory(input.toolName, input.input, input.mutationKind, input.gitCheckoutRefContext);
  const pathBlastRadius = buildToolApprovalBlastRadius({
    toolName: input.toolName,
    input: input.input,
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    ...(input.facts?.paths === undefined ? {} : { pathFacts: input.facts.paths }),
  });
  const blastRadius = mergeBlastRadius(
    pathBlastRadius,
    buildToolApprovalScopeFacts(input.toolName, input.input, input.facts, input.gitCheckoutRefContext),
  );
  const reversibility = buildToolApprovalReversibility(input.toolName, input.input, category, input.facts);
  const safeguards = buildToolApprovalSafeguards(input.toolName, input.input, input.facts);
  const uncertainty = buildToolApprovalUncertainty(input.toolName, input.input, input.mutationKind, input.facts);
  return {
    category,
    ...(blastRadius === undefined ? {} : { blastRadius }),
    reversibility,
    ...(safeguards === undefined ? {} : { safeguards }),
    ...(uncertainty === undefined ? {} : { uncertainty }),
  };
}

function mergeBlastRadius(
  pathEntries: readonly string[] | undefined,
  scopeFacts: readonly string[],
): readonly string[] | undefined {
  if (pathEntries === undefined && scopeFacts.length === 0) return undefined;
  if (pathEntries !== undefined && pathEntries.length >= SINGLE_ACTION_BLAST_RADIUS_ENTRIES) return pathEntries;
  const combined = [...(pathEntries ?? []), ...scopeFacts];
  if (combined.length <= SINGLE_ACTION_BLAST_RADIUS_ENTRIES) return combined;
  const shown = combined.slice(0, SINGLE_ACTION_BLAST_RADIUS_ENTRIES - 1);
  return [...shown, `${combined.length - shown.length} more scope facts not listed`];
}

function boundedFact(entry: string): string {
  return boundedText(entry, MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH);
}

const RISK_CATEGORY_RANK: Readonly<Record<ApprovalRiskCategory, number>> = {
  SAFE_READ: 0,
  SAFE_BOUNDED_WRITE: 1,
  BOUNDED_MUTATION: 2,
  DESTRUCTIVE_FILE: 3,
  DESTRUCTIVE_GIT: 4,
  PACKAGE_INSTALL: 5,
  NETWORK_MUTATION: 6,
  EXTERNAL_SIDE_EFFECT: 7,
  CREDENTIAL_OR_SECRET_ACCESS: 8,
  SYSTEM_CONFIGURATION: 9,
  PERMISSION_CHANGE: 10,
  PRIVILEGED_SYSTEM: 11,
  UNKNOWN_HIGH_RISK: 12,
};

export interface BatchApprovalChildAnalysis {
  readonly callId: string;
  readonly toolName: string;
  /** Plain-language one-clause description of this exact child action. */
  readonly actionSummary: string;
  readonly analysis: ToolApprovalAnalysis;
}

export type BatchApprovalAnalysisResult =
  | { readonly ok: true; readonly analysis: ToolApprovalAnalysis }
  | { readonly ok: false; readonly message: string };

/**
 * Aggregate per-child analyses into one bounded batch explanation (#19 §12).
 * One blast-radius entry per child in manifest order; reversibility is claimed
 * only when every child is undoable; category is the highest-risk child. Any
 * explanation that cannot be shown within the existing record bounds refuses
 * closed rather than truncating the human-visible text.
 */
export function buildBatchApprovalAnalysis(children: readonly BatchApprovalChildAnalysis[]): BatchApprovalAnalysisResult {
  if (children.length === 0) {
    return { ok: false, message: 'Batch approval requires at least one child action' };
  }
  if (children.length > MAX_APPROVAL_BLAST_RADIUS_ENTRIES) {
    return { ok: false, message: 'Batch approval exceeds the maximum number of blast-radius entries' };
  }
  const blastRadius: string[] = [];
  for (const child of children) {
    const entry = redactApprovalText(`${child.callId}: ${child.toolName} — ${child.actionSummary}`);
    if (entry.length > MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH) {
      return { ok: false, message: `Blast-radius entry for batch call ${child.callId} exceeds the record bound` };
    }
    blastRadius.push(entry);
  }
  const category = children.reduce<ApprovalRiskCategory>(
    (highest, child) => RISK_CATEGORY_RANK[child.analysis.category] > RISK_CATEGORY_RANK[highest] ? child.analysis.category : highest,
    children[0]!.analysis.category,
  );
  const safeguards: string[] = [];
  for (const child of children) {
    for (const safeguard of child.analysis.safeguards ?? []) {
      const bounded = redactApprovalText(safeguard);
      if (bounded.length > MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH) {
        return { ok: false, message: 'Batch safeguard entry exceeds the record bound' };
      }
      if (!safeguards.includes(bounded)) safeguards.push(bounded);
    }
  }
  if (safeguards.length > MAX_APPROVAL_SAFEGUARD_ENTRIES) {
    return { ok: false, message: 'Batch safeguards exceed the record bound' };
  }
  const uncertainty: string[] = [];
  for (const child of children) {
    for (const fact of child.analysis.uncertainty ?? []) {
      const bounded = redactApprovalText(fact);
      if (bounded.length > MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH) {
        return { ok: false, message: 'Batch uncertainty entry exceeds the record bound' };
      }
      if (!uncertainty.includes(bounded)) uncertainty.push(bounded);
    }
  }
  if (uncertainty.length > MAX_APPROVAL_UNCERTAINTY_ENTRIES) {
    return { ok: false, message: 'Batch uncertainty exceeds the record bound' };
  }
  const undoable = children.filter((child) => child.analysis.reversibility.canUndo).length;
  const canUndo = undoable === children.length;
  const summary = redactApprovalText(
    `${children.length} exact action${children.length === 1 ? '' : 's'}: ${undoable} undoable, ${children.length - undoable} not undoable.`,
  );
  if (summary.length > MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH) {
    return { ok: false, message: 'Batch reversibility summary exceeds the record bound' };
  }
  const recoveries = canUndo
    ? [...new Set(children.flatMap((child) => child.analysis.reversibility.recovery === undefined ? [] : [child.analysis.reversibility.recovery]))]
    : [];
  const recovery = recoveries.length === 0 ? undefined : redactApprovalText(recoveries.join('; '));
  if (recovery !== undefined && recovery.length > MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH) {
    return { ok: false, message: 'Batch reversibility recovery exceeds the record bound' };
  }
  const reversibility: ApprovalReversibility = {
    canUndo,
    summary,
    ...(recovery === undefined ? {} : { recovery }),
  };
  return {
    ok: true,
    analysis: {
      category,
      blastRadius,
      reversibility,
      ...(safeguards.length === 0 ? {} : { safeguards }),
      ...(uncertainty.length === 0 ? {} : { uncertainty }),
    },
  };
}

function boundedText(entry: string, maxLength: number): string {
  const redacted = redactApprovalText(entry);
  return redacted.length <= maxLength
    ? redacted
    : `${redacted.slice(0, Math.max(0, maxLength - TRUNCATION_SUFFIX.length))}${TRUNCATION_SUFFIX}`;
}

export function redactApprovalText(value: string): string {
  return value
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/((?:^|[\s"',;[\]])(?:-H)?(?:(?:proxy-)?authorization)\s*[:=]\s*)(?:(?:basic|bearer|digest|token)\s+)?(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1[redacted]')
    .replace(/((?:^|[\s"',;[\]])(?:-H)?(?:(?:set-)?cookie)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\r\n"',]+)/gi, '$1[redacted]')
    .replace(/("(?:[^"\\]|\\.)*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|authorization|cookie|credential|oauth2?[-_]?bearer|bearer|proxy[-_]?(?:user|pass(?:word)?))(?:[^"\\]|\\.)*"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/(^|[\s"',;[\]])(-{1,2}[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|authorization|cookie|auth|credential|oauth2?[-_]?bearer|bearer|proxy[-_]?(?:user|pass(?:word)?))[A-Za-z0-9_-]*)((?:"?[ \t]*[,:=][ \t]*"?)|(?:[ \t]+))("[^"]*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])((?:-u|-U|--user|--proxy-user))((?:"?[ \t]*[,:=][ \t]*"?)|(?:[ \t]+))("[^"]*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1$2$3[redacted]')
    .replace(/(^|[\s"',;[\]])(-u|-U)(?:"[^"]*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1$2[redacted]')
    .replace(/(^|[\s"',;[\]])(-[A-Za-z0-9][^\s"',;[\]]*)/g, (whole, lead: string, token: string) => {
      const option = curlCredentialShortOption(token);
      return option?.attached === true ? `${lead}${option.prefix}[redacted]` : whole;
    })
    .replace(/(^|[\s"',;[\]])(-[A-Za-z0-9]*[uU])((?:"?\s*[,:=]\s*"?)|(?:\s+))("[^"]*"|'[^']*'|[^\s"',;[\]]+)/g, (whole, lead: string, token: string, separator: string) => {
      const option = curlCredentialShortOption(token);
      return option !== undefined && !option.attached ? `${lead}${option.prefix}${separator}[redacted]` : whole;
    })
    .replace(/(^|[\s"',;[\]])(-a)((?:"?\s*[,:=]\s*"?)|(?:\s+))("[^"]*:[^"]*"|'[^']*:[^']*'|[^\s"',;[\]]*:[^\s"',;[\]]+)/gi, '$1$2$3[redacted]')
    .replace(/\b(curl\b[^\r\n]*?\s-b)(\s+)("[^"]*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1$2[redacted]')
    .replace(/\b((?:sshpass|mysql|mariadb|mysqldump|(?:docker|podman)\b[^\r\n]*?\blogin)\b[^\r\n]*?\s-p)(\s+)("[^"]*"|'[^']*'|[^\s"',;[\]]+)/gi, '$1$2[redacted]')
    .replace(/\b((?:sshpass|mysql|mariadb|mysqldump|(?:docker|podman)\b[^\r\n]*?\blogin)\b[^\r\n]*?\s-p)([^\s"',;[\]]+)/gi, '$1[redacted]')
    .replace(/\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|authorization|cookie|credential|oauth2?[-_]?bearer|bearer|proxy[-_]?(?:user|pass(?:word)?))[A-Za-z0-9_]*)\s*[:=]\s*[^\s"',;]+/gi, '$1=[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|xox[baprs]-[A-Za-z0-9-]+|AIza[A-Za-z0-9_-]+)\b/g, '[redacted]')
    .replace(/(^|[\s"',;[\]])([A-Za-z0-9_.-]{1,64}):(?!\d+(?=$|[\s"',;[\]]|\/))([A-Za-z0-9._~!@#$%^&*+-]{2,256})(?=$|[\s"',;[\]]|\/)/g, '$1[redacted]');
}

/**
 * Non-path scope facts for Git, package, system, network and delegated actions
 * (#19 §8). Only facts derivable from the frozen tool/input and workspace
 * identity are stated; absent facts are omitted rather than guessed.
 */
export function buildToolApprovalScopeFacts(
  toolName: string,
  input: unknown,
  facts: ApprovalAnalysisFacts = {},
  gitCheckoutRefContext?: GitCheckoutRefContext,
): readonly string[] {
  const record = isPlainRecord(input) ? input : {};
  const scope: string[] = [];
  const workspace = facts.workspaceId ?? stringField(record, 'workspaceId');
  const pushFact = (value: string): void => {
    const bounded = boundedFact(value);
    if (!scope.includes(bounded)) scope.push(bounded);
  };
  if (toolName === 'git') {
    const args = stringArray(record.args ?? record.arguments);
    const subcommand = args[0]?.toLowerCase();
    if (subcommand !== undefined) {
      const rest = args.slice(1);
      const repo = stringField(record, 'cwd') ?? stringField(record, 'path') ?? workspace;
      pushFact(`Git operation: \`${subcommand}\`${repo === undefined ? '' : ` in repository/worktree ${repo}`}.`);
      const refs = rest.filter((arg) => arg !== '--' && !arg.startsWith('-'));
      if (subcommand === 'push') {
        const remote = refs[0] ?? 'configured remote';
        const pushedRefs = refs.slice(1);
        pushFact(`Remote state affected: pushes ${pushedRefs.length === 0 ? 'the current branch' : pushedRefs.join(', ')} to ${remote}.`);
        pushFact('Local working tree is not changed by push; remote branch history may be updated or rejected.');
      } else if (subcommand === 'fetch' || subcommand === 'pull') {
        pushFact(`Remote state not changed; local refs${subcommand === 'pull' ? ' and working tree' : ''} may be updated from ${refs[0] ?? 'the configured remote'}.`);
      } else if (subcommand === 'reset' || subcommand === 'clean' || subcommand === 'restore' || subcommand === 'checkout') {
        const ref = rest.find((arg) => !arg.startsWith('-') && arg !== '--');
        const checkoutDiscards = subcommand === 'checkout'
          && isDestructiveGitDiscardArgs(subcommand, rest, gitCheckoutRefContext);
        if (subcommand === 'checkout' && !checkoutDiscards) {
          pushFact(`Working tree/index may change${ref === undefined ? '' : ` (target: ${ref})`}; conflicting uncommitted changes block the checkout rather than being overwritten; remote state not affected.`);
        } else {
          pushFact(`Working tree/index affected${ref === undefined ? '' : ` (ref/target: ${ref})`}; uncommitted changes can be lost; remote state not affected.`);
        }
      } else if (subcommand === 'commit' || subcommand === 'add' || subcommand === 'stash' || subcommand === 'merge' || subcommand === 'rebase' || subcommand === 'cherry-pick') {
        const target = refs.length === 0 ? '' : ` (${refs.slice(0, 4).join(', ')})`;
        pushFact(`Local repository state affected${target}; remote state not affected.`);
      } else if (subcommand === 'branch' || subcommand === 'tag' || subcommand === 'remote' || subcommand === 'worktree') {
        const target = refs.length === 0 ? '' : ` (${refs.slice(0, 4).join(', ')})`;
        pushFact(`Local repository metadata affected${target}; remote state not affected.`);
      } else if (subcommand === 'rm') {
        pushFact(`Tracked path(s) removed from the working tree and index${refs.length === 0 ? '' : `: ${refs.slice(0, 4).join(', ')}`}; remote state not affected.`);
      }
    }
  }
  if (['shell', 'wsl_exec', 'process_start', 'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build'].includes(toolName)) {
    const { executable, args } = readCommandSpec(record);
    const basename = executableBasename(executable);
    const commandLabel = [basename || executable, ...args.slice(0, 6)].filter((part) => part.length > 0).join(' ');
    if (isPackageManager(basename)) {
      const global = args.some((arg) => ['-g', '--global', '--system'].includes(arg.toLowerCase()));
      const packages = args.slice(1).filter((arg) => !arg.startsWith('-') && arg !== '--');
      pushFact(`Package manager: \`${commandLabel || basename}\` (${global ? 'global/system-wide scope' : 'project-local scope'}).`);
      pushFact(`Affected packages/components: ${packages.length === 0 ? 'dependencies declared by the project manifest/lockfile' : packages.slice(0, 5).join(', ')}.`);
      if (global) pushFact('May modify system-wide package directories outside the workspace; elevated privilege may be required.');
      else pushFact('May modify the project package manifest/lockfile and installed dependency directory; network access may be required.');
    } else if (isSystemConfigExecutable(basename)) {
      const operands = args.filter((arg) => !arg.startsWith('-'));
      const knownActions = ['start', 'stop', 'restart', 'reload', 'try-restart', 'reload-or-restart', 'enable', 'disable', 'mask', 'unmask', 'daemon-reload', 'status', 'set', 'delete', 'apply'];
      const first = operands[0]?.toLowerCase();
      const target = first !== undefined && knownActions.includes(first) ? operands[1] : operands[0];
      pushFact(`System configuration: \`${commandLabel || basename}\`; affects system services/configuration outside the active workspace.`);
      if (target !== undefined) pushFact(`Service/config target: ${target}.`);
    } else if (isPermissionExecutable(basename)) {
      pushFact(`Permission change: \`${commandLabel || basename}\`; affects filesystem permissions/ownership for the named targets.`);
    } else if (isPrivilegedExecutable(basename)) {
      pushFact(`Elevated privilege: \`${commandLabel || basename}\`; runs with administrator-level rights outside the workspace policy boundary.`);
    } else if (basename === 'git') {
      const gitScope = buildToolApprovalScopeFacts('git', { args, ...(workspace === undefined ? {} : { workspaceId: workspace }) }, facts, gitCheckoutRefContext);
      for (const entry of gitScope) pushFact(entry);
    } else if (['curl', 'wget', 'http'].includes(basename)) {
      const destination = networkDestination(args, record);
      const mutation = networkMutationMethod(basename, args);
      if (destination !== undefined) pushFact(`Network destination: ${destination}.`);
      pushFact(mutation === undefined
        ? `Read-only network request${basename === 'wget' || hasOutputTarget(args) ? '; downloaded content may be written to disk' : ''}.`
        : `Network mutation: ${mutation}; sends data to and changes state at the remote destination.`);
    } else if (['ssh', 'scp', 'rsync', 'sftp', 'ftp', 'telnet'].includes(basename)) {
      const destination = args.find((arg) => !arg.startsWith('-') && !arg.includes('='));
      pushFact(`External side effect: \`${commandLabel || basename}\`${destination === undefined ? '' : ` targeting ${destination}`}; changes remote or external state.`);
    } else if (['rm', 'unlink', 'rmdir', 'del', 'erase', 'shred'].includes(basename)) {
      const targets = args.filter((arg) => !arg.startsWith('-'));
      pushFact(`Filesystem deletion: \`${basename}\`${targets.length === 0 ? '' : ` targeting ${targets.slice(0, 6).join(', ')}`}.`);
    } else if (['cp', 'mv', 'touch', 'mkdir', 'tee', 'truncate', 'ln', 'install'].includes(basename)) {
      const targets = args.filter((arg) => !arg.startsWith('-'));
      pushFact(`Filesystem mutation: \`${basename}\`${targets.length === 0 ? '' : ` targeting ${targets.slice(0, 6).join(', ')}`}.`);
    }
  }
  if (toolName === 'git_publish' || toolName === 'publish_approve') {
    const remote = stringField(record, 'remote');
    const branch = stringField(record, 'branch') ?? stringField(record, 'ref');
    pushFact(`Network publication via \`${toolName}\`${remote === undefined ? '' : ` to remote ${remote}`}${branch === undefined ? '' : ` branch/ref ${branch}`}.`);
    pushFact('Remote repository state will be affected and is externally visible.');
  }
  if (toolName === 'web_fetch') {
    const url = stringField(record, 'url');
    const method = (stringField(record, 'method') ?? 'GET').toUpperCase();
    const destination = url === undefined ? undefined : safeUrlLabel(url);
    if (destination !== undefined) pushFact(`Network destination: ${destination}.`);
    pushFact(method === 'GET' || method === 'HEAD'
      ? `Read-only network request (${method}).`
      : `Network mutation (${method}); sends data to and changes state at the remote destination.`);
  }
  if (toolName === 'telemetry_dashboard' && record.exportTrace === true) {
    pushFact('External OTLP trace export: sends the local trace projection to the configured OTLP endpoint over HTTP POST with retries.');
    pushFact('Exported trace data leaves the local runtime and remote collector state may be affected.');
  }
  if (toolName === 'mcp_call') {
    const server = stringField(record, 'server') ?? stringField(record, 'serverName');
    const tool = stringField(record, 'tool') ?? stringField(record, 'toolName');
    pushFact(`External side effect via child MCP server${server === undefined ? '' : ` \`${server}\``}${tool === undefined ? '' : ` tool \`${tool}\``}.`);
    pushFact('The child MCP server controls filesystem, network and external effects outside Unified policy.');
  }
  if (['codex_run', 'codex_stop', 'agent_swarm_run', 'scheduler', 'sandbox_exec', 'cancel_goal', 'cancel_scheduled_continuation', 'self_heal_apply', 'process_stop'].includes(toolName)) {
    pushFact(`Delegated/external execution via \`${toolName}\`${workspace === undefined ? '' : ` in workspace ${workspace}`}${facts.goalId === undefined ? '' : ` for goal ${facts.goalId}`}.`);
    if (workspace !== undefined || facts.goalId !== undefined) {
      pushFact(`Delegated scope: parent workspace ${workspace ?? 'unknown'}; delegated job ${facts.goalId ?? 'not goal-bound'}; requesting executor ${stringField(record, 'executorId') ?? stringField(record, 'agentId') ?? 'current client session'}.`);
    }
  }
  if (['computer_use', 'dom_cdp', 'accessibility', 'input_event', 'ui_target_action', 'window', 'clipboard', 'audio', 'screen_record'].includes(toolName)) {
    pushFact(`External UI/browser side effect via \`${toolName}\`; affects the live desktop/browser surface outside workspace files.`);
  }
  if (['plugin_install', 'mcp_install', 'skills_install', 'skills_remove', 'mcp_remove', 'plugin_remove', 'hook_remove', 'hook_register', 'rag_forget'].includes(toolName)) {
    const target = stringField(record, 'name') ?? stringField(record, 'id') ?? stringField(record, 'plugin') ?? stringField(record, 'server');
    pushFact(`Configuration/extension change via \`${toolName}\`${target === undefined ? '' : ` for ${target}`}.`);
  }
  if (toolName === 'rag_forget' || toolName === 'rag_remember' || toolName === 'rag_index') {
    const workspaceLabel = workspace === undefined ? 'the active workspace' : `workspace ${workspace}`;
    pushFact(`Workspace memory/index scope: ${workspaceLabel}${facts.goalId === undefined ? '' : `, goal ${facts.goalId}`}.`);
  }
  return scope;
}

function stringField(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function safeUrlLabel(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return undefined;
  }
}

function networkDestination(args: readonly string[], record: Readonly<Record<string, unknown>>): string | undefined {
  const fromInput = stringField(record, 'url');
  if (fromInput !== undefined) return safeUrlLabel(fromInput);
  for (const arg of args) {
    if (/^https?:\/\//i.test(arg)) return safeUrlLabel(arg);
  }
  return undefined;
}

const CURL_SHORT_VALUE_OPTIONS = new Set(['A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'Y', 'y', 'z']);

export interface CurlCredentialShortOption {
  readonly prefix: string;
  readonly attached: boolean;
}

/**
 * Detects a curl `-u`/`-U` credential option, including inside short-option
 * clusters like `-suuser:pass`, where the first value-taking option decides
 * whether the remaining cluster characters are the credential value.
 */
export function curlCredentialShortOption(argument: string): CurlCredentialShortOption | undefined {
  if (!/^-([A-Za-z0-9]+)(?:[^\sA-Za-z0-9]|$)/.test(argument)) return undefined;
  for (let cursor = 1; cursor < argument.length; cursor += 1) {
    const option = argument[cursor]!;
    if (!/[A-Za-z0-9]/.test(option)) break;
    if (!CURL_SHORT_VALUE_OPTIONS.has(option)) continue;
    if (option !== 'u' && option !== 'U') return undefined;
    return { prefix: argument.slice(0, cursor + 1), attached: cursor + 1 < argument.length };
  }
  return undefined;
}

function hasOutputTarget(args: readonly string[]): boolean {
  return args.some((arg) => {
    const lower = arg.toLowerCase();
    if (['--output', '--output-document', '--remote-name', '--remote-name-all', '--download'].includes(lower)
      || lower.startsWith('--output=')
      || lower.startsWith('--output-document=')
      || lower.startsWith('--remote-name=')) return true;
    if (!arg.startsWith('-') || arg.startsWith('--') || arg.length <= 1) return false;
    for (let index = 1; index < arg.length; index += 1) {
      const option = arg[index]!;
      if (option === 'o' || option === 'O') return true;
      if (CURL_SHORT_VALUE_OPTIONS.has(option)) break;
    }
    return false;
  });
}

function isHttpieDataItem(arg: string): boolean {
  if (arg.startsWith('-')) return false;
  return /^(?:@|[A-Za-z_][A-Za-z0-9_.-]*(?::=|@|=(?!=)))/.test(arg);
}

function networkMutationMethod(basename: string, args: readonly string[]): string | undefined {
  if (basename === 'http') {
    const explicitMethod = args.find((arg) => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'].includes(arg.toUpperCase()))?.toUpperCase();
    if (explicitMethod !== undefined) {
      return ['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(explicitMethod) ? undefined : explicitMethod;
    }
    return args.some(isHttpieDataItem) ? 'POST' : undefined;
  }
  const curl = basename === 'curl';
  let explicitMethod: string | undefined;
  const setMethod = (value: string | undefined): void => {
    const method = value?.trim().toUpperCase();
    if (method !== undefined && method.length > 0) explicitMethod = method;
  };
  let hasDataFlag = false;
  let forceGet = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    const lower = arg.toLowerCase();
    if (arg === '-X' || lower === '--request') {
      setMethod(args[index + 1]);
      index += 1;
      continue;
    }
    if (lower.startsWith('--request=')) {
      setMethod(arg.slice('--request='.length));
      continue;
    }
    if (arg.startsWith('-X') && arg.length > 2) {
      setMethod(arg.slice(2));
      continue;
    }
    if (lower === '--method') {
      setMethod(args[index + 1]);
      index += 1;
      continue;
    }
    if (lower.startsWith('--method=')) {
      setMethod(arg.slice('--method='.length));
      continue;
    }
    if (curl && (arg === '-G' || lower === '--get')) {
      forceGet = true;
      continue;
    }
    if (curl && (
      arg === '-d' || arg.startsWith('-d')
      || arg === '-F' || arg.startsWith('-F')
      || arg === '-T' || arg.startsWith('-T')
      || lower === '--data' || lower.startsWith('--data')
      || lower === '--form' || lower.startsWith('--form')
      || lower === '--upload-file' || lower.startsWith('--upload-file=')
      || lower === '--json' || lower.startsWith('--json=')
    )) {
      hasDataFlag = true;
      continue;
    }
    if (!curl && (
      lower === '--post-data' || lower.startsWith('--post-data=')
      || lower === '--post-file' || lower.startsWith('--post-file=')
      || lower === '--body-data' || lower.startsWith('--body-data=')
      || lower === '--body-file' || lower.startsWith('--body-file=')
    )) {
      hasDataFlag = true;
    }
  }
  if (explicitMethod !== undefined) {
    return ['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(explicitMethod) ? undefined : explicitMethod;
  }
  if (forceGet) return undefined;
  return hasDataFlag ? 'POST' : undefined;
}

export function buildToolApprovalReversibility(
  toolName: string,
  input: unknown,
  category: ApprovalRiskCategory,
  facts: ApprovalAnalysisFacts = {},
): ApprovalReversibility {
  return boundedReversibility(deriveToolApprovalReversibility(toolName, input, category, facts));
}

function boundedReversibility(reversibility: ApprovalReversibility): ApprovalReversibility {
  return {
    canUndo: reversibility.canUndo,
    summary: boundedText(reversibility.summary, MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH),
    ...(reversibility.recovery === undefined
      ? {}
      : { recovery: boundedText(reversibility.recovery, MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH) }),
  };
}

function deriveToolApprovalReversibility(
  toolName: string,
  input: unknown,
  category: ApprovalRiskCategory,
  facts: ApprovalAnalysisFacts = {},
): ApprovalReversibility {
  if (category === 'SAFE_READ') {
    return { canUndo: true, summary: 'Read-only action; it does not change files or external state.' };
  }
  const paths = facts.paths ?? [];
  const checkpoint = facts.checkpoint;
  const checkpointCoversTarget = (target: string): boolean => checkpoint?.paths.includes(target) === true;
  const allTargetsCoveredByCheckpoint = paths.length > 0 && paths.every((fact) => checkpointCoversTarget(fact.target));
  const allTargetsGenerated = paths.length > 0 && paths.every((fact) => fact.generated === true);
  const allTargetsCleanTracked = paths.length > 0 && paths.every((fact) => fact.gitState === 'tracked-clean');
  const anyUntracked = paths.some((fact) => fact.gitState === 'untracked' || fact.gitState === 'ignored');
  const anyModified = paths.some((fact) => fact.gitState === 'tracked-modified');

  if (category === 'DESTRUCTIVE_GIT') {
    const args = isPlainRecord(input) ? stringArray(input.args ?? input.arguments) : [];
    const subcommand = args[0]?.toLowerCase();
    if (subcommand === 'clean') {
      return { canUndo: false, summary: 'Irreversible: git clean permanently removes untracked or ignored files; Git history does not contain them.' };
    }
    if (subcommand === 'reset' || subcommand === 'restore' || subcommand === 'checkout' || subcommand === 'stash') {
      return { canUndo: false, summary: 'Partially reversible: Git may recover commits/refs through reflog, but discarded uncommitted working-tree changes are not recoverable from Git.' };
    }
    return { canUndo: false, summary: 'Partially reversible: Git history or refs may be recoverable through reflog, but removed or rewritten state may not be restored automatically.' };
  }
  if (category === 'DESTRUCTIVE_FILE') {
    if (allTargetsCoveredByCheckpoint && checkpoint !== undefined) {
      return { canUndo: true, summary: `Reversible only with checkpoint: workspace checkpoint ${checkpoint.id} contains every named target.`, recovery: `Restore checkpoint ${checkpoint.id}.` };
    }
    if (allTargetsCleanTracked) {
      return { canUndo: true, summary: 'Reversible via Git: every named target is tracked and has no uncommitted changes.', recovery: 'Restore the tracked paths from the current Git commit.' };
    }
    if (allTargetsGenerated) {
      return { canUndo: false, summary: 'Recreatable: likely — the targets are generated output paths; they are not recoverable from Git but can normally be rebuilt by the documented build command.', recovery: 'Re-run the documented build command to regenerate the output.' };
    }
    if (anyUntracked) {
      return { canUndo: false, summary: 'Irreversible: at least one target is untracked or ignored and no checkpoint covers it; Git does not protect untracked files.' };
    }
    if (anyModified) {
      return { canUndo: false, summary: 'Partially reversible: a tracked target has uncommitted changes; Git restores only the last committed content, not the local edits.' };
    }
    return { canUndo: false, summary: 'Unknown: Unified could not confirm a checkpoint or clean Git copy for the named targets; assume the deletion is irreversible.' };
  }
  if (category === 'NETWORK_MUTATION' || category === 'EXTERNAL_SIDE_EFFECT') {
    return { canUndo: false, summary: 'Externally visible side effect: remote or external state may not be reversible from this workspace, and any rollback requires action on the external system.' };
  }
  if (category === 'PRIVILEGED_SYSTEM' || category === 'SYSTEM_CONFIGURATION') {
    return { canUndo: false, summary: 'Unknown: system-level changes may require privileged manual rollback and are not covered by workspace Git or checkpoints.' };
  }
  if (category === 'PERMISSION_CHANGE') {
    return { canUndo: true, summary: 'Partially reversible: permissions can be changed back only if the previous permission state is known and re-applied.', recovery: 'Re-apply the previous owner/mode recorded before the change.' };
  }
  if (category === 'PACKAGE_INSTALL') {
    return { canUndo: true, summary: 'Reversible: project-local package changes can be reverted from the package manifest/lockfile if tracked; global installs need an explicit uninstall.', recovery: 'Revert manifest/lockfile changes or run the package manager uninstall command.' };
  }
  if (category === 'CREDENTIAL_OR_SECRET_ACCESS') {
    return { canUndo: false, summary: 'Unknown: credential or secret material is not recoverable from ordinary checkpoints, and exposure cannot be undone by reverting files.' };
  }
  if (category === 'UNKNOWN_HIGH_RISK') {
    return { canUndo: false, summary: 'Unknown: Unified cannot bound every effect of this action, so assume it is irreversible unless you can recover the affected state yourself.' };
  }
  // Bounded/replace file mutations.
  if (toolName === 'write_file' && isPlainRecord(input) && input.overwriteExisting !== true && paths.every((fact) => fact.kind === 'missing')) {
    return { canUndo: true, summary: 'Reversible: creating new files can be undone by deleting the created files.', recovery: 'Delete the newly created files.' };
  }
  if (allTargetsCoveredByCheckpoint && checkpoint !== undefined) {
    return { canUndo: true, summary: `Reversible only with checkpoint: workspace checkpoint ${checkpoint.id} contains every named target.`, recovery: `Restore checkpoint ${checkpoint.id}.` };
  }
  if (allTargetsCleanTracked) {
    return { canUndo: true, summary: 'Reversible via Git: every named target is tracked and has no uncommitted changes.', recovery: 'Restore the tracked paths from the current Git commit.' };
  }
  if (paths.length > 0 && paths.every((fact) => fact.gitState === 'untracked')) {
    return { canUndo: false, summary: 'Partially reversible: overwriting an untracked file cannot be undone from Git; no checkpoint covers it.' };
  }
  return { canUndo: false, summary: 'Unknown: no checkpoint or clean Git copy is confirmed for every affected target; assume overwritten content cannot be recovered automatically.' };
}

export function buildToolApprovalSafeguards(
  toolName: string,
  input: unknown,
  facts: ApprovalAnalysisFacts = {},
): readonly string[] | undefined {
  const safeguards: string[] = [];
  const paths = facts.paths ?? [];
  if (facts.workspace?.goalWorkspaceKind === 'git_worktree') {
    const branch = facts.workspace.branchName === undefined ? '' : ` on branch ${facts.workspace.branchName}`;
    const parent = facts.workspace.parentWorkspaceId === undefined ? '' : ` under parent workspace ${facts.workspace.parentWorkspaceId}`;
    safeguards.push(`Goal Workspace isolation: this workspace is a Git worktree${branch}${parent}; changes stay isolated from the parent project.`);
  } else if (facts.workspace?.goalWorkspaceKind === 'snapshot') {
    const parent = facts.workspace.parentWorkspaceId === undefined ? '' : ` under parent workspace ${facts.workspace.parentWorkspaceId}`;
    safeguards.push(`Goal Workspace isolation: this workspace uses snapshot isolation${parent}; changes stay isolated from the parent project.`);
  }
  if (facts.workspace?.checkpointId !== undefined && facts.checkpoint?.id !== facts.workspace.checkpointId) {
    safeguards.push(`Workspace checkpoint ${facts.workspace.checkpointId} is recorded on this workspace.`);
  }
  if (facts.checkpoint !== undefined && paths.some((fact) => facts.checkpoint!.paths.includes(fact.target))) {
    const covered = paths.filter((fact) => facts.checkpoint!.paths.includes(fact.target)).length;
    safeguards.push(`Workspace checkpoint ${facts.checkpoint.id} covers ${covered} of ${paths.length} named target(s).`);
  }
  const cleanTracked = paths.filter((fact) => fact.gitState === 'tracked-clean').map((fact) => fact.target);
  if (cleanTracked.length > 0) {
    safeguards.push(`Git tracks ${cleanTracked.length} named target(s) with no uncommitted changes; committed content can be restored.`);
  }
  if (paths.length > 0 && paths.every((fact) => fact.insideWorkspace === true)) {
    safeguards.push(`Policy path boundary: every named target is inside the active workspace${facts.workspaceId === undefined ? '' : ` ${facts.workspaceId}`}.`);
  }
  if (paths.length > 0) {
    safeguards.push(`Target manifest: the frozen action names ${paths.length} concrete path(s).`);
  }
  if (facts.goalId !== undefined) {
    safeguards.push(`Goal scope: this approval is bound to goal ${facts.goalId}${facts.workspaceId === undefined ? '' : ` in workspace ${facts.workspaceId}`} and cannot authorize another workspace or goal.`);
  }
  if (isPlainRecord(input) && (input.dry_run === true || input.dryRun === true)) {
    safeguards.push('Dry-run preview was requested and reports no intended mutation.');
  }
  return safeguards.length === 0 ? undefined : safeguards.map((entry) => boundedText(entry, MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH));
}

export function buildToolApprovalUncertainty(
  toolName: string,
  input: unknown,
  mutationKind: MutationKind,
  facts: ApprovalAnalysisFacts = {},
): readonly string[] | undefined {
  const uncertainty: string[] = [];
  const paths = facts.paths ?? [];
  if (mutationKind === 'execute' || mutationKind === 'opaque_mutation') {
    uncertainty.push('System-derived effect confidence is limited for this action; Unified cannot bound every effect before execution.');
  }
  if (toolName === 'mcp_call') {
    uncertainty.push('The child MCP server controls its own filesystem, network and external side effects; Unified cannot statically bound them.');
  }
  if (toolName === 'codex_run' || toolName === 'agent_swarm_run') {
    uncertainty.push('Delegated child execution may touch files or services beyond the paths named in this request.');
  }
  if (['shell', 'wsl_exec', 'process_start', 'project_dev', 'project_test', 'project_lint', 'project_typecheck', 'project_build'].includes(toolName)) {
    const { executable } = readCommandSpec(isPlainRecord(input) ? input : {});
    const basename = executableBasename(executable);
    if (isScriptRunner(basename) || isPackageManager(basename) || executable.startsWith('./') || executable.startsWith('../')) {
      uncertainty.push(`Script or package command "${executable || 'unknown'}" may execute an opaque body; Unified cannot determine every file, network or service effect before execution.`);
    }
  }
  if (paths.length === 0 && extractApprovalTargetPaths(toolName, input).length === 0 && mutationKind !== 'read' && toolName !== 'git' && toolName !== 'web_fetch') {
    // Only state this when the tool could affect paths but named none.
    if (['write_file', 'edit_file', 'apply_patch', 'move_file', 'copy_file', 'delete_file'].includes(toolName)) {
      uncertainty.push('The request did not name a resolvable target path, so Unified cannot state a bounded blast radius.');
    }
  }
  if (paths.length > 0 && paths.some((fact) => fact.kind === 'missing')) {
    uncertainty.push('At least one named target does not currently exist on disk; its state at execution time may differ.');
  }
  if (paths.some((fact) => fact.kind === 'unreadable')) {
    uncertainty.push('At least one named target could not be inspected because of filesystem permissions or another error; its current state is unknown.');
  }
  if (paths.some((fact) => fact.kind === 'symlink')) {
    uncertainty.push('At least one named target is a symbolic link; the link target and its contents may change outside this approval.');
  }
  return uncertainty.length === 0 ? undefined : uncertainty.map((entry) => boundedText(entry, MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH));
}

/**
 * Relative targets are already workspace-relative by construction. An absolute
 * one is annotated because the difference between "inside this workspace" and
 * "somewhere else on the machine" is the fact a human needs before approving,
 * so the check resolves the target first: `..` segments and the two spellings
 * of a Windows root are decided the way the registry's own containment does,
 * not by a string prefix that a lexical escape can defeat.
 */
function boundedEntry(target: string, workspaceRoot: string | undefined, fact?: ApprovalPathFact): string {
  const suffix = redactApprovalText(entrySuffix(target, workspaceRoot, fact));
  const safeTarget = redactApprovalText(target);
  if (safeTarget.length + suffix.length <= MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH) return `${safeTarget}${suffix}`;
  const suffixCanFit = suffix.length <= MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH - 4;
  if (suffixCanFit) {
    const available = MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH - suffix.length;
    const shown = safeTarget.length <= available
      ? safeTarget
      : `${safeTarget.slice(0, available - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
    return `${shown}${suffix}`;
  }
  const targetBudget = Math.min(safeTarget.length, Math.max(4, Math.floor(MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH / 2)));
  const shownTarget = safeTarget.length <= targetBudget
    ? safeTarget
    : `${safeTarget.slice(0, targetBudget - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  const suffixBudget = MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH - shownTarget.length;
  const shownSuffix = suffix.length <= suffixBudget
    ? suffix
    : `${suffix.slice(0, Math.max(0, suffixBudget - TRUNCATION_SUFFIX.length))}${TRUNCATION_SUFFIX}`;
  return `${shownTarget}${shownSuffix}`;
}

function entrySuffix(target: string, workspaceRoot: string | undefined, fact: ApprovalPathFact | undefined): string {
  const parts: string[] = [];
  if (fact?.insideWorkspace === true) parts.push('inside workspace');
  else if (fact?.insideWorkspace === false) parts.push('outside workspace');
  else {
    const location = annotationSuffix(target, workspaceRoot);
    if (location.length > 0) parts.push(location);
  }
  if (fact !== undefined) {
    if (fact.resolvedPath !== undefined && fact.resolvedPath !== target) parts.push(`resolved path ${fact.resolvedPath}`);
    if (fact.kind === 'symlink') {
      parts.push(fact.symlinkTarget === undefined ? 'symbolic link' : `symbolic link -> ${fact.symlinkTarget}`);
    } else if (fact.kind === 'directory') {
      const entries = fact.entryCount === undefined
        ? 'directory'
        : fact.entryCountCapped === true
          ? `directory, ${fact.entryCount}+ entries, scan capped`
          : `directory, ${fact.entryCount} entries`;
      const size = fact.sizeBytes === undefined
        ? undefined
        : `${fact.sizeBytes}${fact.entryCountCapped === true ? '+' : ''} bytes`;
      parts.push(size === undefined ? entries : `${entries}, ${size}`);
    } else if (fact.kind === 'file' && fact.sizeBytes !== undefined) {
      parts.push(`file, ${fact.sizeBytes} bytes`);
    } else if (fact.kind === 'unreadable') {
      parts.push('state unknown, could not inspect');
    }
    if (fact.generated === true) parts.push('generated output path');
    if (fact.gitState === 'tracked-clean') parts.push('Git-tracked, clean');
    else if (fact.gitState === 'tracked-modified') parts.push('Git-tracked, uncommitted changes');
    else if (fact.gitState === 'untracked') parts.push('Git-untracked');
    else if (fact.gitState === 'ignored') parts.push('Git-ignored');
  }
  if (parts.length === 0) return '';
  const suffix = ` (${parts.join('; ')})`;
  return suffix.length > MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH
    ? suffix.slice(0, MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH)
    : suffix;
}

function annotationSuffix(target: string, workspaceRoot: string | undefined): string {
  if (workspaceRoot === undefined || !isAbsoluteTarget(target)) return '';
  return isWithinRoot(target, workspaceRoot) ? 'inside workspace' : 'outside workspace';
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function isAbsoluteTarget(value: string): boolean {
  // win32.isAbsolute also accepts /tmp, so the dialect comes from the spelling first.
  return approvalPathApi(value).isAbsolute(value);
}

// Same dialect rule as the registry (workspacePathApi): never ask win32.isAbsolute,
// which accepts every POSIX absolute path and would make the POSIX branch dead.
function approvalPathApi(value: string): typeof path.win32 {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//') ? path.win32 : path.posix;
}

function isWithinRoot(target: string, root: string): boolean {
  const pathApi = approvalPathApi(root);
  if (approvalPathApi(target) !== pathApi) return false;
  const fold = pathApi === path.win32 ? (value: string): string => value.toLowerCase() : (value: string): string => value;
  const normalizedRoot = fold(pathApi.resolve(root));
  const relative = pathApi.relative(normalizedRoot, fold(pathApi.resolve(normalizedRoot, target)));
  return relative === '' || (!pathApi.isAbsolute(relative) && relative.split(pathApi.sep)[0] !== '..');
}
