import type { McpPermissionLevel } from './tools/tool-types.js';
import { isProvablyReadOnlyGitInvocation, riskyAgentCommandReason, type DestructiveApprovalKey } from '@unified-mpc/shared';

export type MutationKind = 'read' | 'execute' | 'bounded_write' | 'replace' | 'delete' | 'opaque_mutation';

export interface MutationPolicyDecision {
  readonly kind: MutationKind;
  readonly reason: string;
  /** Known destructive families can be auto-approved only when their setting and scoped target proof both pass. */
  readonly approvalKey?: DestructiveApprovalKey;
}

/**
 * Optional proof about a `git checkout` target. An extensionless, dot-free
 * target can be a branch/tag or a file path (`main` vs `README` vs `src/file`),
 * so callers that know the repository should resolve it as a Git ref. Unknown
 * or failed resolution stays fail-closed as destructive.
 */
export interface GitCheckoutRefContext {
  readonly resolvesAsGitRef?: (target: string) => boolean;
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'check-mailmap',
  'check-ref-format',
  'column',
  'config',
  'count-objects',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'for-each-ref',
  'fsck',
  'grep',
  'help',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'merge-base',
  'name-rev',
  'remote',
  'reflog',
  'rev-list',
  'rev-parse',
  'show',
  'show-branch',
  'show-ref',
  'status',
  'stash',
  'symbolic-ref',
  'tag',
  'verify-commit',
  'verify-pack',
  'verify-tag',
  'whatchanged',
]);

const REPLACE_GIT_SUBCOMMANDS = new Set([
  'add',
  'am',
  'apply',
  'bisect',
  'checkout',
  'cherry-pick',
  'commit',
  'fetch',
  'gc',
  'init',
  'merge',
  'mv',
  'pull',
  'rebase',
  'reset',
  'restore',
  'revert',
  'switch',
]);

const READ_ONLY_TASK_OPERATIONS = new Set(['list', 'status', 'wait', 'logs', 'result']);

export function inspectMutationOperation(
  toolName: string,
  input: unknown,
  permission: McpPermissionLevel,
  gitCheckoutRefContext?: GitCheckoutRefContext,
): MutationPolicyDecision {
  const value = asRecord(input) ?? {};

  switch (toolName) {
    case 'read_file':
    case 'read_files':
    case 'read_file_page':
    case 'read_file_page_continue':
    case 'list_recovery_items':
    case 'list_checkpoints':
    case 'workspace_list':
    case 'workspace_active_list':
    case 'skills_list':
    case 'skills_read':
    case 'mcp_list':
    case 'task_bootstrap':
    case 'policy_snapshot':
    case 'mcp_describe':
    case 'working_memory_search':
    case 'rag_recall':
    case 'rag_pre_edit_context':
    case 'rag_code_search':
    case 'rag_code_context':
    case 'rag_code_blast_radius':
    case 'rag_index_status':
    case 'rag_index_job_list':
    case 'rag_get_event':
    case 'canonical_index_status':
    case 'canonical_gc_status':
    case 'canonical_revision_list':
    case 'code_query':
    case 'context_broker_fresh_evidence':
    case 'context_broker_lineage':
      return read('structured read-only operation');
    case 'tool_batch':
      return read('batch dispatcher applies mutation policy independently to every child call');
    case 'workspace_register':
      return boundedWrite('workspace_register adds a validated project registration without changing project files');
    case 'context_broker_put_capsule':
    case 'context_broker_delegate':
    case 'context_broker_complete_delegation':
    case 'context_broker_acquire_lease':
    case 'context_broker_renew_lease':
    case 'context_broker_release_lease':
    case 'context_broker_release_leases_by_owner':
    case 'context_broker_reclaim':
      return boundedWrite(`${toolName} changes only persisted context broker capsule or lease metadata for one workspace without editing project files`);
    case 'workspace_activate':
    case 'workspace_deactivate':
    case 'workspace_set_primary':
      return boundedWrite(`${toolName} changes only the registered Active Project selection state`);
    case 'skills_install':
    case 'mcp_install':
      return boundedWrite(`${toolName} installs validated extension state without executing repository install scripts`);
    case 'skills_remove':
    case 'mcp_remove':
      return deletion(`${toolName} removes canonical Unified extension state`);
    case 'working_memory_record':
    case 'workspace_memory_record':
      return boundedWrite(`${toolName} records bounded selective workspace memory through the parent-owned native Thai-RAG provider`);
    case 'rag_remember':
      return boundedWrite('rag_remember commits one bounded selective long-term memory through the parent-owned native Thai-RAG provider');
    case 'rag_adopt_legacy_index':
      return value.dryRun === false
        ? boundedWrite('rag_adopt_legacy_index activates only provider-validated legacy index data for one registered workspace and never embeds code')
        : read('rag_adopt_legacy_index dry-run validates legacy ownership, snapshot, and profile compatibility without mutating index state');
    case 'code_index':
      return boundedWrite('code_index stores one derived structural generation for a promoted ref and never edits source');
    case 'rag_code_index':
      return boundedWrite('rag_code_index refreshes only the parent-owned native code index for one registered workspace');
    case 'rag_cancel_index':
      return boundedWrite('rag_cancel_index requests cancellation of one parent-owned native background index job');
    case 'rag_resolve_constraint':
      return boundedWrite('rag_resolve_constraint closes one recorded constraint turn without deleting it or editing the workspace');
    case 'rag_memory_reconcile':
      return value.dryRun === false
        ? boundedWrite('rag_memory_reconcile replays the durable vector outbox for one registered workspace without editing the workspace')
        : read('rag_memory_reconcile dry-run reports pending vector operations without mutating them');
    case 'rag_code_reconcile':
      return value.dryRun === false
        ? boundedWrite('rag_code_reconcile repairs safe drift in the active native code generation for one registered workspace')
        : read('rag_code_reconcile dry-run reports code-index drift without mutating it');
    case 'rag_forget':
      return opaque('rag_forget deletes a persistent native Thai-RAG memory and remains explicitly approval-guarded');
    case 'write_file':
      return value.overwriteExisting === true
        ? replace('write_file explicitly replaces existing file content')
        : boundedWrite('write_file is create-only unless overwriteExisting is explicit');
    case 'apply_patch':
      return replace('apply_patch supplies whole-file replacement content');
    case 'edit_file':
      return boundedWrite('edit_file applies exact, conflict-checked text edits');
    case 'move_file':
      return replace('move_file removes the source path while preserving data at a reviewed destination');
    case 'copy_file':
      return boundedWrite('copy_file refuses an existing destination');
    case 'delete_file':
      return deletion('delete_file removes a structured workspace target', 'delete_file');
    case 'restore_deleted_file':
    case 'restore_recovery_item':
    case 'restore_checkpoint':
      return replace('recovery restore changes live workspace state');
    case 'git':
      return inspectGit(value, gitCheckoutRefContext);
    case 'publish_approve':
      return execute('publish_approve records one single-use receipt bound to an exact workspace, remote, branch and commit');
    case 'git_publish':
      return replace('git_publish changes remote repository state and requires a single-use approval receipt for the exact commit');
    case 'shell':
    case 'wsl_exec':
      return inspectTaskExecution(value, toolName, gitCheckoutRefContext);
    case 'process_start':
      return inspectDirectExecution(value, toolName, gitCheckoutRefContext);
    case 'process_stop':
      return execute('process_stop interrupts only an exact process handle owned by the current client/session/workspace');
    case 'agent_swarm_run': {
      const operation = normalized(value.operation);
      return ['status', 'result', 'list'].includes(operation)
        ? read(`agent_swarm_run ${operation} is an owner-scoped read`)
        : opaque(`agent_swarm_run ${operation || 'unknown'} starts or interrupts quota-consuming owned Codex work`);
    }
    case 'codex_run':
    case 'codex_stop':
    case 'cancel_goal':
    case 'cancel_scheduled_continuation':
    case 'sandbox_exec':
      return opaque(`${toolName} can execute or interrupt effects that cannot be proven at the gateway`);
    case 'self_heal_apply':
      return inputUsesDefaultDryRun(value)
        ? read('self_heal_apply defaults to a no-side-effect recovery preview')
        : opaque('self_heal_apply can reindex workspace state or cancel stale durable tasks');
    case 'db_query':
      return read('db_query runtime accepts only bounded read-only SQLite statements');
    case 'mcp_call':
      return inspectMcpCall(value);
    case 'web_fetch':
      return inspectWebFetch(value);
    case 'telemetry_dashboard':
      return inspectTelemetryDashboard(value);
    case 'scheduler':
      return inspectScheduler(value);
    case 'office':
      return inspectOffice(value);
    case 'office_ppt':
      return inspectPowerPoint(value);
    case 'docx_merge':
      return inputUsesDefaultDryRun(value)
        ? read('DOCX merge preview')
        : replace('DOCX merge can replace its target document');
    case 'dom_cdp':
      return inspectDomCdp(value);
    case 'computer_use': {
      const action = normalized(value.action);
      if (['snapshot', 'inspect'].includes(action)) return read('computer_use observation action');
      if (value.dry_run === true) return read('computer_use dry run');
      if (['activate_window', 'mouse_move'].includes(action)) return execute('computer_use desktop state action');
      return opaque('computer_use input can trigger unbounded application side effects');
    }
    case 'accessibility': {
      const action = normalized(value.action);
      if (['status', 'list_windows', 'observe', 'observe_summary', 'observe_changes', 'inspect_elements', 'find_element', 'read_value'].includes(action)) {
        return read('accessibility inspection action');
      }
      if (['launch_app', 'activate_app', 'focus', 'minimize_window', 'maximize_window', 'restore_window', 'set_window_frame'].includes(action)) {
        return execute('accessibility app/window state action');
      }
      return opaque('native UI action can trigger unbounded application side effects');
    }
    case 'input_event':
      return value.dry_run === true
        ? read('input_event dry run')
        : opaque('low-level input can trigger unbounded application side effects');
    case 'ui_target_action': {
      const action = normalized(value.action ?? 'click');
      if (action === 'read_value') return read('marked UI value inspection');
      if (action === 'focus') return execute('marked UI focus action');
      return opaque('marked UI action can trigger unbounded application side effects');
    }
    case 'window': {
      const operation = normalized(value.operation);
      if (['list', 'get_active', 'get_bounds', 'get_display'].includes(operation)) return read('window inspection action');
      if (operation === 'close') return opaque('closing a window can discard unsaved application state');
      if (['activate', 'move', 'resize', 'minimize', 'maximize', 'restore', 'set_window_frame'].includes(operation)) {
        return boundedWrite('window state change does not authorize project-data replacement');
      }
      return opaque('unknown window action is not provably safe');
    }
    case 'clipboard':
      return ['get_text', 'get_image'].includes(normalized(value.action))
        ? read('clipboard read action')
        : opaque('clipboard write can replace user clipboard state');
    case 'audio':
      return inspectAudio(value);
    case 'screen_record':
      return inspectScreenRecord(value);
    case 'plugin_remove':
    case 'hook_remove':
      return deletion(`${toolName} removes persisted state`);
    case 'git_worktree_remove':
      return inputUsesDefaultDryRun(value)
        ? read('git_worktree_remove defaults to a no-side-effect preview')
        : deletion('git_worktree_remove removes a ledger-owned worktree');
    case 'plugin_install':
    case 'hook_register':
      return boundedWrite(`${toolName} creates persisted application state`);
    case 'git_worktree_spawn':
      return inputUsesDefaultDryRun(value)
        ? read('git_worktree_spawn defaults to a no-side-effect preview')
        : boundedWrite('git_worktree_spawn creates a confined, ledger-owned worktree and refuses path escape');
    default:
      return permission === 'READ'
        ? read('tool declares a read-only permission')
        : opaque(`unclassified ${permission} tool is fail-closed`);
  }
}

export function requiresMutationConfirmation(decision: MutationPolicyDecision): boolean {
  return decision.kind === 'replace' || decision.kind === 'delete' || decision.kind === 'opaque_mutation';
}

/**
 * Convert the action-level mutation classification into the permission level
 * that should actually be evaluated for this invocation. Mixed-action tools
 * can therefore expose safe reads without weakening their destructive paths.
 */
export function permissionLevelForMutationDecision(decision: MutationPolicyDecision): McpPermissionLevel {
  switch (decision.kind) {
    case 'read':
      return 'READ';
    case 'execute':
      return 'EXECUTE';
    case 'bounded_write':
    case 'replace':
      return 'WRITE';
    case 'delete':
    case 'opaque_mutation':
      return 'DANGEROUS';
  }
}

/**
 * Destructive `git checkout` forms discard uncommitted working-tree changes
 * just like `git restore`: restoring explicit paths (`--`), explicit pathspecs
 * with or without a leading tree-ish (`git checkout HEAD src/file.ts`,
 * `git checkout src/file.ts`), whole-tree (`.`), and forced checkouts. Plain
 * branch checkout stays a replacement, including extensionless targets like
 * `git checkout README` or `git checkout src/file` when they resolve as a Git
 * ref; without that proof they stay destructive.
 */
function looksLikeExplicitPathCheckoutTarget(target: string): boolean {
  if (target === '.' || target === '..' || target.startsWith('./') || target.startsWith('../')
    || target.startsWith('/') || target.startsWith('\\') || /^[a-z]:[\\/]/i.test(target)) return true;
  if (/[\\*?[\]]/.test(target) || target.includes(':')) return true;
  const lastSegment = target.split('/').pop() ?? target;
  return /\.[a-z][a-z0-9_-]{0,7}$/i.test(lastSegment);
}

function isRevisionSyntaxCheckoutTarget(target: string): boolean {
  return target === '-' || target === '@' || /[~^]/.test(target) || target.includes('@{');
}

interface CheckoutDiscardParse {
  readonly destructive: boolean;
  readonly ambiguousTarget?: string;
}

function parseCheckoutDiscardArgs(subcommand: string, args: readonly string[]): CheckoutDiscardParse {
  if (subcommand.toLowerCase() !== 'checkout') return { destructive: false };
  const positionals: string[] = [];
  let branchMode = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const lower = arg.toLowerCase();
    if (lower === '--') return { destructive: true };
    if (arg.startsWith('-') && arg !== '-') {
      if (lower === '--force' || lower === '--ours' || lower === '--theirs' || lower === '--merge' || lower === '--conflict' || lower.startsWith('--conflict=')) return { destructive: true };
      if (!arg.startsWith('--') && /^-[a-z]*f[a-z]*$/i.test(arg)) return { destructive: true };
      if (lower === '--pathspec-from-file' || lower.startsWith('--pathspec-from-file=')) return { destructive: true };
      if (lower === '-b' || lower === '--branch' || lower === '-B' || lower === '--orphan') {
        branchMode = true;
        if (!arg.includes('=')) index += 1;
        continue;
      }
      if (lower.startsWith('--branch=') || lower.startsWith('--orphan=') || /^-[bB].+/.test(arg)) branchMode = true;
      if (lower === '--detach' || lower === '--track' || lower === '-t') branchMode = true;
      continue;
    }
    positionals.push(arg);
  }
  if (positionals.some((arg) => arg.startsWith(':'))) return { destructive: true };
  if (positionals.length > 1) return { destructive: true };
  if (positionals.length === 0 || branchMode) return { destructive: false };
  const target = positionals[0]!;
  if (isRevisionSyntaxCheckoutTarget(target)) return { destructive: false };
  if (looksLikeExplicitPathCheckoutTarget(target)) return { destructive: true };
  return { destructive: false, ambiguousTarget: target };
}

/** Single checkout target whose branch-vs-path meaning needs Git ref resolution. */
export function ambiguousGitCheckoutTarget(subcommand: string, args: readonly string[]): string | undefined {
  return parseCheckoutDiscardArgs(subcommand, args).ambiguousTarget;
}

export function isDestructiveGitDiscardArgs(
  subcommand: string,
  args: readonly string[],
  gitCheckoutRefContext?: GitCheckoutRefContext,
): boolean {
  const parsed = parseCheckoutDiscardArgs(subcommand, args);
  if (parsed.destructive) return true;
  if (parsed.ambiguousTarget === undefined) return false;
  return gitCheckoutRefContext?.resolvesAsGitRef?.(parsed.ambiguousTarget) !== true;
}

/** Extract an ambiguous `git checkout` target from a mutation tool call. */
export function ambiguousGitCheckoutTargetForTool(toolName: string, input: unknown): string | undefined {
  const value = asRecord(input);
  if (value === null) return undefined;
  if (toolName === 'git') {
    const args = stringArray(value.args);
    const subcommand = args[0];
    if (subcommand === undefined || subcommand.startsWith('-')) return undefined;
    return ambiguousGitCheckoutTarget(subcommand, args.slice(1));
  }
  if (toolName === 'shell' || toolName === 'wsl_exec') {
    return ambiguousGitCheckoutTargetForCommand(value.executable, value.arguments);
  }
  if (toolName === 'process_start') {
    return ambiguousGitCheckoutTargetForCommand(value.executable, value.args);
  }
  return undefined;
}

function ambiguousGitCheckoutTargetForCommand(executableValue: unknown, argsValue: unknown): string | undefined {
  const executable = typeof executableValue === 'string' ? executableValue.trim() : '';
  if (executable.length === 0 || executableBasename(executable) !== 'git') return undefined;
  const args = stringArray(argsValue);
  const subcommand = args[0];
  if (subcommand === undefined) return undefined;
  return ambiguousGitCheckoutTarget(subcommand, args.slice(1));
}

function inspectGit(value: Readonly<Record<string, unknown>>, gitCheckoutRefContext?: GitCheckoutRefContext): MutationPolicyDecision {
  const args = stringArray(value.args);
  if (args.length === 0) return opaque('Git invocation has no provable subcommand');
  if (args[0]!.startsWith('-')) {
    if (args.length === 1 && ['--help', '--version'].includes(args[0]!.toLowerCase())) return read('Git metadata query');
    return opaque('Git global options, aliases, and scope overrides are not safe to infer');
  }

  const subcommand = args[0]!.toLowerCase();
  const rest = args.slice(1);
  const lowerRest = rest.map((arg) => arg.toLowerCase());

  if (subcommand === 'rm') return deletion('git rm can delete workspace data', 'git_rm');
  if (subcommand === 'clean') return deletion('git clean can delete workspace data', 'git_clean');
  if (subcommand === 'reset' && hasAnyFlag(lowerRest, ['--hard', '--merge', '--keep', '--recurse-submodules'])) return deletion('git reset mode can discard working-tree changes', 'git_reset_restore');
  if (subcommand === 'restore' && ((!hasAnyFlag(lowerRest, ['--staged', '-s'])) || hasAnyFlag(lowerRest, ['--worktree', '-w']))) return deletion('git restore can discard working-tree changes', 'git_reset_restore');
  if (isDestructiveGitDiscardArgs(subcommand, rest, gitCheckoutRefContext)) return deletion('git checkout can discard working-tree changes', 'git_reset_restore');
  if (subcommand === 'branch' && hasAnyFlag(rest, ['-d', '-D', '--delete'])) return deletion('git branch can delete a branch');
  if (subcommand === 'tag' && hasAnyFlag(rest, ['-d', '--delete'])) return deletion('git tag can delete a tag');
  if (subcommand === 'stash' && lowerRest.some((arg) => ['drop', 'clear'].includes(arg))) return deletion('git stash can delete recovery history');
  if (subcommand === 'reflog' && lowerRest.some((arg) => ['delete', 'expire'].includes(arg))) return deletion('git reflog can delete recovery history');
  if (subcommand === 'worktree' && lowerRest.some((arg) => ['remove', 'prune'].includes(arg))) return deletion('git worktree can delete worktree state');
  if (subcommand === 'remote' && lowerRest.some((arg) => ['remove', 'rm'].includes(arg))) return deletion('git remote can delete remote configuration');
  if (subcommand === 'push' && hasRemoteDelete(rest)) return deletion('git push can delete remote refs');

  if (subcommand === 'push') return replace('git push changes remote repository state');
  if (subcommand === 'stash' && lowerRest.some((arg) => ['pop', 'apply', 'push', 'save'].includes(arg))) return replace('git stash changes working or stash state');
  if (subcommand === 'branch' && hasAnyFlag(rest, ['-f', '--force'])) return replace('git branch can force-move a branch');
  if (subcommand === 'tag' && hasAnyFlag(rest, ['-f', '--force'])) return replace('git tag can replace a tag');
  if (REPLACE_GIT_SUBCOMMANDS.has(subcommand)) return replace(`git ${subcommand} changes or replaces repository state`);

  if (isProvablyReadOnlyGitInvocation(args)) return read(`git ${subcommand} is a read-only query`);
  if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return opaque(`git ${subcommand} is not provably read-only for these arguments`);

  return opaque(`git ${subcommand} is not on the read-only contract`);
}

function inspectTaskExecution(value: Readonly<Record<string, unknown>>, toolName: string, gitCheckoutRefContext?: GitCheckoutRefContext): MutationPolicyDecision {
  const operation = normalized(value.operation ?? 'run');
  if (READ_ONLY_TASK_OPERATIONS.has(operation)) return read(`${toolName} ${operation} only observes task state`);
  if (value.dry_run === true) return read(`${toolName} dry run does not start the command`);
  if (operation !== 'run') return opaque(`${toolName} ${operation} changes task state`);
  return inspectCommandRisk(value.executable, value.arguments, toolName, gitCheckoutRefContext);
}

function inspectDirectExecution(value: Readonly<Record<string, unknown>>, toolName: string, gitCheckoutRefContext?: GitCheckoutRefContext): MutationPolicyDecision {
  return inspectCommandRisk(value.executable, value.args, toolName, gitCheckoutRefContext);
}

function inspectCommandRisk(executableValue: unknown, argsValue: unknown, toolName: string, gitCheckoutRefContext?: GitCheckoutRefContext): MutationPolicyDecision {
  const executable = typeof executableValue === 'string' ? executableValue.trim() : '';
  const args = stringArray(argsValue);
  if (executable.length === 0) return opaque(`${toolName} executable is not explicit`);
  const approvalKey = destructiveCommandApprovalKey(toolName, executable, args, gitCheckoutRefContext);
  if (approvalKey !== undefined) return deletion(`${toolName} command can delete or discard workspace data`, approvalKey);
  const reason = riskyAgentCommandReason(executable, args);
  return reason === undefined ? execute(`${toolName} ordinary argv execution`) : opaque(`command-risk: ${reason}`);
}

function destructiveCommandApprovalKey(toolName: string, executable: string, args: readonly string[], gitCheckoutRefContext?: GitCheckoutRefContext): DestructiveApprovalKey | undefined {
  const basename = executableBasename(executable);
  if (basename === 'git') {
    const subcommand = args[0]?.toLowerCase();
    const lower = args.slice(1).map((arg) => arg.toLowerCase());
    if (subcommand === 'rm') return 'git_rm';
    if (subcommand === 'clean') return 'git_clean';
    if (subcommand === 'reset' && hasAnyFlag(lower, ['--hard', '--merge', '--keep', '--recurse-submodules'])) return 'git_reset_restore';
    if (subcommand === 'restore' && ((!hasAnyFlag(lower, ['--staged', '-s'])) || hasAnyFlag(lower, ['--worktree', '-w']))) return 'git_reset_restore';
    if (subcommand !== undefined && isDestructiveGitDiscardArgs(subcommand, args.slice(1), gitCheckoutRefContext)) return 'git_reset_restore';
    return undefined;
  }
  const wsl = toolName === 'wsl_exec';
  if (basename === 'rm' || basename === 'unlink') return wsl ? 'wsl_rm_unlink' : 'shell_rm_unlink';
  if (basename === 'rmdir') return wsl ? 'wsl_rmdir' : 'shell_rmdir';
  if (!wsl && (basename === 'del' || basename === 'erase')) return 'shell_del_erase';
  return undefined;
}

function executableBasename(executable: string): string {
  const raw = executable.trim().replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() ?? '';
  return raw.replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

function inspectMcpCall(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  const childTool = normalized(value.tool);
  if (/(?:^|_)(?:delete|remove|purge|drop|destroy)(?:_|$)/.test(childTool)) return deletion(`child MCP tool ${childTool || 'unknown'} can delete remote or local state`);
  return opaque('mcp_call can trigger child-server side effects that cannot be proven at the gateway');
}

function inspectWebFetch(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.dry_run === true) return read('HTTP dry run');
  const method = normalized(value.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return read(`HTTP ${method} request`);
  if (method === 'DELETE') return deletion('HTTP DELETE can remove remote state');
  if (method === 'PUT' || method === 'PATCH') return replace(`HTTP ${method} can replace remote state`);
  return opaque(`HTTP ${method} can trigger remote side effects`);
}

function inspectTelemetryDashboard(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.exportTrace === true) return opaque('telemetry trace export sends the local trace projection to a configured external OTLP endpoint with HTTP POST and retries');
  return read('local telemetry dashboard read');
}

function inspectScheduler(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.dry_run === true) return read('scheduled task dry run');
  const action = normalized(value.action ?? 'list');
  if (action === 'list') return read('scheduled task listing');
  if (action === 'delete') return deletion('scheduled task deletion');
  return opaque(`scheduled task ${action} changes or executes persisted state`);
}

function inspectOffice(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.dry_run === true) return read('Office dry run');
  const action = normalized(value.action ?? 'read');
  if (['read', 'read_text', 'sheets', 'inspect', 'list', 'list_folders', 'list_messages'].includes(action)) return read(`Office ${action} action`);
  if (['write', 'replace', 'save_as', 'merge'].includes(action)) return replace(`Office ${action} can replace document data`);
  return opaque(`Office ${action} is not provably read-only`);
}

function inspectPowerPoint(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  const action = normalized(value.action ?? 'read');
  if (action === 'read') return read('PowerPoint read action');
  return inputUsesDefaultDryRun(value)
    ? read('PowerPoint save-as preview')
    : replace('PowerPoint save-as can replace document data');
}

function inspectAudio(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.dry_run === true) return read('audio dry run');
  const action = normalized(value.action);
  if (action === 'record') return opaque('microphone capture is privacy-sensitive and creates or replaces a workspace media target');
  if (action === 'play' || action === 'stop') return execute(`audio ${action} changes local playback state`);
  return opaque('unknown audio action is not provably safe');
}

function inspectScreenRecord(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  if (value.dry_run === true) return read('screen recording dry run');
  const action = normalized(value.action);
  if (action === 'status') return read('screen recording status');
  if (action === 'start') return opaque('screen capture is privacy-sensitive and creates or replaces a workspace media target');
  if (action === 'stop') return execute('screen recording stop finalizes local capture state');
  return opaque('unknown screen recording action is not provably safe');
}

function inputUsesDefaultDryRun(value: Readonly<Record<string, unknown>>): boolean {
  return value.dryRun !== false && value.dry_run !== false;
}

function inspectDomCdp(value: Readonly<Record<string, unknown>>): MutationPolicyDecision {
  const classify = (actionValue: unknown): MutationPolicyDecision => {
    const action = normalized(actionValue);
    if (['status', 'list_tabs', 'query', 'wait', 'screenshot'].includes(action)) return read('browser inspection action');
    if (['launch', 'new_tab'].includes(action)) return execute(`browser ${action} action`);
    return opaque('browser action can trigger local or remote side effects');
  };
  const decisions: MutationPolicyDecision[] = [];
  if (value.action !== undefined) decisions.push(classify(value.action));
  for (const step of Array.isArray(value.steps) ? value.steps : []) {
    const record = asRecord(step);
    decisions.push(record === null ? opaque('invalid browser step is not provably safe') : classify(record.action));
  }
  if (decisions.length === 0) return read('browser inspection action');
  if (decisions.some((decision) => decision.kind === 'opaque_mutation')) return opaque('browser action can trigger local or remote side effects');
  if (decisions.some((decision) => decision.kind === 'execute')) return execute('browser lifecycle action');
  return read('browser inspection action');
}

function hasRemoteDelete(args: readonly string[]): boolean {
  return hasAnyFlag(args, ['--delete'])
    || args.some((arg) => arg.startsWith(':') && arg.length > 1)
    || args.some((arg) => arg === '-d');
}

function hasAnyFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((arg) => flags.includes(arg));
}

function execute(reason: string): MutationPolicyDecision { return { kind: 'execute', reason }; }

function read(reason: string): MutationPolicyDecision {
  return { kind: 'read', reason };
}

function boundedWrite(reason: string): MutationPolicyDecision {
  return { kind: 'bounded_write', reason };
}

function replace(reason: string): MutationPolicyDecision {
  return { kind: 'replace', reason };
}

function deletion(reason: string, approvalKey?: DestructiveApprovalKey): MutationPolicyDecision {
  return { kind: 'delete', reason, ...(approvalKey === undefined ? {} : { approvalKey }) };
}

function opaque(reason: string): MutationPolicyDecision {
  return { kind: 'opaque_mutation', reason };
}

function normalized(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
