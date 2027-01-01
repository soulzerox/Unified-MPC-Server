import { z } from 'zod';
import { appError, err, isTraceId, ok, type Result } from '@unified-mpc/domain';
import {
  WORKSPACE_RESUME_DEFAULT_LIMIT,
  WORKSPACE_RESUME_MAX_LIMIT,
  redactDiagnosticText,
  sanitizeException,
  type WorkspaceResumeSnapshot,
  type WorkspaceResumeSnapshotReader,
} from '@unified-mpc/application';
import { withCapabilityTraceId } from '@unified-mpc/capabilities';
import { IncrementalVerifier } from '../incremental-verifier.js';
import { defineTool, missingService, traceIdForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';

const DEFAULT_TRACKER_PATH = 'docs/PHASE_PROGRESS.md';
const DEFAULT_MAX_DIFF_BYTES = 16_000;
const MAX_TRACKER_EXCERPT_CHARS = 4_000;
const MAX_BACKGROUND_TASKS = 20;

const sessionHandoffSchema = z.object({
  workspaceId: z.string().trim().min(1).max(128),
  trackerPath: z.string().trim().min(1).max(4096).optional(),
  maxDiffBytes: z.number().int().min(1_000).max(100_000).optional(),
}).strict();

const verifyIncrementalSchema = z.object({
  workspaceId: z.string().trim().min(1).max(128),
  userConfirmed: z.boolean().optional(),
}).strict();

const workspaceResumeSchema = z.object({
  workspaceId: z.string().trim().min(1).max(128),
  afterSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  window: z.enum(['oldest', 'newest']).optional(),
  beforeSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(WORKSPACE_RESUME_MAX_LIMIT).optional(),
}).strict();

export function sessionTools(context: McpToolContext, verifier: IncrementalVerifier): McpToolDefinition[] {
  return [
    defineTool({
      name: 'session_handoff',
      description: 'Create a concise same-chat recovery message from the real phase tracker, current git status/diff, durable background task IDs, and the workspace journal window (the same projection `workspace_resume` serves, so durable task state comes from the journal rather than the chat). The window is the newest rows, capped at the reader default: `truncated: true` means older rows exist and `olderCursor` is the `beforeSequence` that reads them, while a `null` `olderCursor` means the window reached the start of the journal. The field is absent when the runtime has no journal and `null` when the journal could not be read. Use only when the user requests a handoff or an unavoidable client/platform interruption requires recovery; never trigger it merely because elapsed time passed. If a tool schema looks stale, Refresh connector first; open a new chat only if refresh does not fix it.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: sessionHandoffSchema,
      handler: async (input, signal, _authorization, _budget, executionContext) => createSessionHandoff(context, input, signal, traceIdForContext(executionContext)),
    }),
    defineTool({
      name: 'verify_incremental',
      description: 'Run the detected project typecheck only when the current git status/diff fingerprint changed. Starting a new verification process requires explicit user confirmation in standard mode; trusted Full Bypass skips that unified-mpc gate. Returns cache=hit when unchanged and cache=miss after a new verification, plus `reuse`, the reason in the domain freshness vocabulary: `fresh` when the cached result was reused, `stale` when the same checkout drifted, `not_reusable` when the cached result belongs to another repository or worktree, and `unknown` when nothing was cached. Prefer this during iterative edits; use project_test/project_lint/project_build only when that specific verification is needed. For full suites or packaging expected to exceed ~5 minutes, launch a durable shell background task and record its task_id in the tracker.',
      permission: 'EXECUTE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: verifyIncrementalSchema,
      handler: async (input, signal, authorization, _budget, executionContext) => verifier.verify(context, input.workspaceId, signal, input.userConfirmed === true, authorization, traceIdForContext(executionContext)),
    }),
    defineTool({
      name: 'workspace_resume',
      description: 'Read a bounded, resumable view of this workspace\'s durable journal: what calls ran here, in order. `window: newest` (what a recovering session wants) starts at the current end of the journal and reports `olderCursor` for paging further back via `beforeSequence`; `window: oldest`, the default, replays forward from `afterSequence`. Use it when you were not present for earlier work (a new session, a reconnect, a handoff) and need to know what finished or may still be running before acting. `open` is a verdict on the call, not on the row: a `completed` row of a call that handed back a process or task stays open until something closes it, and a window can begin after that call\'s `started` row. `openReferences` covers only the calls whose rows are in this window, so ask again while `truncated` is true instead of reading a count of zero as nothing running. Read-only; page with `cursor` as `afterSequence` when going forward, or with `olderCursor` as `beforeSequence` when reading back.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceResumeSchema,
      handler: async (input) => readWorkspaceResume(context, input),
    }),
  ];
}

async function readWorkspaceResume(
  context: McpToolContext,
  input: z.infer<typeof workspaceResumeSchema>,
): Promise<Result<Record<string, unknown>>> {
  const resume = context.services.workspaceResume;
  if (resume === undefined) return missingService();
  const snapshot = await resume.read({
    workspaceId: input.workspaceId,
    ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
    ...(input.window === undefined ? {} : { window: input.window }),
    ...(input.beforeSequence === undefined ? {} : { beforeSequence: input.beforeSequence }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
  if (!snapshot.ok) return err(snapshot.error);
  return ok(projectResumeSnapshot(snapshot.value));
}

/** One wire shape for the resume window, whether a caller asked directly or read it off a handoff. */
function projectResumeSnapshot(snapshot: WorkspaceResumeSnapshot): Record<string, unknown> {
  return {
    workspaceId: snapshot.workspaceId,
    generatedAt: snapshot.generatedAt,
    cursor: snapshot.cursor,
    truncated: snapshot.truncated,
    olderCursor: snapshot.olderCursor,
    events: [...snapshot.events],
    openReferences: {
      count: snapshot.openReferences.count,
      latestSequence: snapshot.openReferences.latestSequence,
    },
  };
}

async function createSessionHandoff(
  context: McpToolContext,
  input: z.infer<typeof sessionHandoffSchema>,
  signal: AbortSignal,
  traceId?: string,
): Promise<Result<Record<string, unknown>>> {
  if (context.services.file === undefined || context.services.git === undefined) return missingService();
  const trackerPath = input.trackerPath ?? DEFAULT_TRACKER_PATH;
  const maxDiffBytes = input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const boundedTraceId = isTraceId(traceId) ? traceId : undefined;

  const tracker = await context.services.file.readFile(context.actor, input.workspaceId, { path: trackerPath });
  if (!tracker.ok) return err(tracker.error);
  if (signal.aborted) return cancelledHandoff();

  const status = await context.services.git.status(context.actor, input.workspaceId, signal, boundedTraceId);
  if (!status.ok) return err(status.error);
  if (signal.aborted) return cancelledHandoff();
  const unstaged = await context.services.git.diff(context.actor, input.workspaceId, { maxBytes: maxDiffBytes }, signal, boundedTraceId);
  if (!unstaged.ok) return err(unstaged.error);
  if (signal.aborted) return cancelledHandoff();
  const staged = await context.services.git.diff(context.actor, input.workspaceId, { staged: true, maxBytes: maxDiffBytes }, signal, boundedTraceId);
  if (!staged.ok) return err(staged.error);

  const backgroundTasks = await readBackgroundTasks(context, signal, boundedTraceId);
  // The journal, not the chat, is where durable task state lives: a session that never
  // saw the earlier calls still reads what they were and which are still open here.
  const journal = await readHandoffJournal(context, input.workspaceId);
  if (!journal.ok) return err(journal.error);
  const trackerExcerpt = compactTracker(tracker.value.content);
  const changedFiles = [...new Set(status.value.entries.map((entry) => entry.path))].sort();
  const diffSummary = compactDiff(unstaged.value.patch, staged.value.patch, maxDiffBytes);
  const prompt = buildHandoffPrompt({
    trackerPath,
    trackerExcerpt,
    changedFiles,
    diffSummary,
    backgroundTasks,
    journal: journal.value,
  });

  return ok({
    prompt,
    tracker_path: trackerPath,
    tracker_excerpt: trackerExcerpt,
    changed_files: changedFiles,
    git_status: status.value.entries,
    git_diff: {
      unstaged: unstaged.value.patch,
      staged: staged.value.patch,
      truncated: unstaged.value.truncated || staged.value.truncated,
    },
    background_tasks: backgroundTasks,
    // Same three states as `workspace_bootstrap`: the snapshot when the journal is
    // wired, absent when the runtime has none, `null` when it could not be read.
    ...(journal.value === undefined
      ? {}
      : { workspace_journal: journal.value === null ? null : projectResumeSnapshot(journal.value) }),
  });
}

/**
 * Read the resume window for a handoff.
 *
 * `undefined` means this runtime has no journal, `null` means it has one that would not
 * answer. Neither is an empty event list: that would read as "nothing happened here",
 * which is the wrong thing to hand a session that is trying to recover work.
 */
async function readHandoffJournal(
  context: McpToolContext,
  workspaceId: string,
): Promise<Result<WorkspaceResumeSnapshot | null | undefined>> {
  const reader: WorkspaceResumeSnapshotReader | undefined = context.services.workspaceResume;
  if (reader === undefined) return ok(undefined);
  let read: Awaited<ReturnType<WorkspaceResumeSnapshotReader['read']>>;
  try {
    // The newest window, not the oldest: a recovering session needs the rows that
    // describe current work, and the projection says how far back the rest sits.
    read = await reader.read({ workspaceId, window: 'newest', limit: WORKSPACE_RESUME_DEFAULT_LIMIT });
  } catch (error: unknown) {
    // The store throws rather than refusing; a handoff must still be produced, but the
    // reason has to reach the operator instead of dying in a `null`.
    sanitizeException(error, context.diagnostic);
    return ok(null);
  }
  if (!read.ok) {
    // Same redaction guarantee `workspace_bootstrap` gives its refusal branch, and the
    // same resilience: a diagnostic sink must never change the safe result, which is why
    // `sanitizeException` guards its own call. This branch calls the sink directly, so it
    // guards its own too — a throwing logger would otherwise escalate a journal refusal
    // into a failed handoff.
    try {
      context.diagnostic?.({ name: 'WorkspaceHandoffJournalUnavailable', message: redactDiagnosticText(read.error.message) });
    } catch {
      // Reporting is best effort; the handoff below is not.
    }
    return ok(null);
  }
  // The reader is workspace-scoped, so a snapshot naming another workspace cannot be
  // one it produced: refuse it rather than hand one workspace's work to another session.
  if (read.value.workspaceId !== workspaceId.trim()) {
    return err(appError('CONFLICT', 'session_handoff refused a journal snapshot from another workspace', true));
  }
  return ok(read.value);
}

async function readBackgroundTasks(
  context: McpToolContext,
  signal: AbortSignal,
  traceId?: string,
): Promise<readonly Record<string, unknown>[]> {
  if (context.services.capabilities === undefined || signal.aborted) return [];
  const listed = await context.services.capabilities.execute('shell', withCapabilityTraceId({ operation: 'list' }, traceId), signal);
  if (!listed.ok || typeof listed.value !== 'object' || listed.value === null || Array.isArray(listed.value)) return [];
  const tasks = (listed.value as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((task): task is Record<string, unknown> => typeof task === 'object' && task !== null && !Array.isArray(task))
    .filter((task) => task.durable === true && typeof task.task_id === 'string')
    .slice(0, MAX_BACKGROUND_TASKS)
    .map((task) => ({
      task_id: task.task_id,
      state: task.state,
      ...(task.started_at === undefined ? {} : { started_at: task.started_at }),
      ...(task.finished_at === undefined ? {} : { finished_at: task.finished_at }),
      ...(task.exit_code === undefined ? {} : { exit_code: task.exit_code }),
    }));
}

function buildHandoffPrompt(input: {
  readonly trackerPath: string;
  readonly trackerExcerpt: string;
  readonly changedFiles: readonly string[];
  readonly diffSummary: string;
  readonly backgroundTasks: readonly Record<string, unknown>[];
  readonly journal: WorkspaceResumeSnapshot | null | undefined;
}): string {
  const tasks = input.backgroundTasks.length === 0
    ? '- none recorded by the durable shell task store'
    : input.backgroundTasks.map((task) => `- ${String(task.task_id)} (${String(task.state ?? 'unknown')})`).join('\n');
  const changed = input.changedFiles.length === 0 ? '(clean)' : input.changedFiles.join(', ');
  return [
    `Continue this run in the same chat from ${input.trackerPath}.`,
    '',
    'Tracker excerpt:',
    input.trackerExcerpt || '(tracker is empty)',
    '',
    `Current Git changes: ${changed}`,
    input.diffSummary.length === 0 ? 'Git diff summary: (no diff)' : `Git diff summary:\n${input.diffSummary}`,
    '',
    'Durable background tasks:',
    tasks,
    '',
    'Workspace journal (durable task state, projected the same way `workspace_resume` reads it):',
    describeJournalWindow(input.journal),
    '',
    'Start by:',
    '1. Run the "Next chat startup probe" from the tracker.',
    '2. Recover durable jobs by task_id with shell status/logs/result; do not tight-poll.',
    '3. Read the workspace journal section first: a call still marked OPEN may be running, so settle it before starting the same work again.',
    '4. Inspect git status/diff only as needed for the current phase.',
    '5. Work one phase only and use search_text/read_file_page instead of re-reading large files.',
    '6. Use verify_incremental for repeated typecheck; use targeted project_* verification as needed.',
    '7. Continue until the requested acceptance is complete. Update the tracker at meaningful milestones; use durable shell background tasks when a command is naturally asynchronous and keep checking them until terminal.',
    '',
    'Do not redo completed phases unless verification proves a regression. If tool schema looks stale, Refresh connector first; open a new chat only if Refresh connector does not fix it.',
  ].join('\n');
}

/** State the journal verdict, never an empty list that would read as "nothing happened". */
function describeJournalWindow(journal: WorkspaceResumeSnapshot | null | undefined): string {
  if (journal === undefined) return '- journal is not wired in this runtime; durable task state is unknown here';
  if (journal === null) return '- journal could not be read; durable task state is unknown here';
  if (journal.events.length === 0) return '- no journal rows in this window (an empty journal, not an unreadable one)';
  const lines = journal.events.map((event) => {
    const tool = event.toolName === undefined ? '' : ` ${event.toolName}`;
    const result = event.resultCode === undefined ? '' : ` ${event.resultCode}`;
    const summary = event.summary === undefined ? '' : ` - ${event.summary}`;
    // A newest window is still bounded, so the row's own `recordedAt` is how a reader
    // tells a just-finished call from one written before it.
    return `- #${event.sequence} ${event.operationKind}${tool} (${event.phase}/${event.status}) ${event.recordedAt}${event.open ? ' OPEN' : ''}${event.superseded ? ' SUPERSEDED' : ''}${result}${summary}`;
  });
  if (journal.events.some((event) => event.superseded)) {
    lines.push(
      '- a SUPERSEDED row was admitted under an older generation of this workspace\'s goal: its execution ended, so it is not open and must not be waited on or recovered as current work',
    );
  }
  if (journal.openReferences.count > 0) {
    lines.push(
      `- ${journal.openReferences.count} open call(s) in this window; latest row #${journal.openReferences.latestSequence ?? 'unknown'}`,
    );
  }
  if (journal.truncated && journal.olderCursor !== null) {
    lines.push(`- this is the newest window only: older rows exist, pass window newest with beforeSequence ${journal.olderCursor} to workspace_resume to read further back`);
  }
  return lines.join('\n');
}

function compactTracker(content: string): string {
  const normalized = content.trim();
  if (normalized.length <= MAX_TRACKER_EXCERPT_CHARS) return normalized;
  const half = Math.floor((MAX_TRACKER_EXCERPT_CHARS - 64) / 2);
  return `${normalized.slice(0, half)}\n... tracker excerpt truncated ...\n${normalized.slice(-half)}`;
}

function compactDiff(unstaged: string, staged: string, maxBytes: number): string {
  const combined = [
    unstaged.trim().length === 0 ? '' : `UNSTAGED\n${unstaged.trim()}`,
    staged.trim().length === 0 ? '' : `STAGED\n${staged.trim()}`,
  ].filter((value) => value.length > 0).join('\n\n');
  const maxChars = Math.min(maxBytes, 4_000);
  return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars)}\n... diff truncated for handoff ...`;
}

function cancelledHandoff(): Result<never> {
  return err(appError('PROCESS_TIMEOUT', 'Session handoff was cancelled', true));
}
