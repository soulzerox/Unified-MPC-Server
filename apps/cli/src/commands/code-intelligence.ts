import {
  DEFAULT_STRUCTURAL_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  MAX_RETENTION_KEEP,
  isRepoRelativePath,
  type ImpactReport,
  type ReviewEvidenceReport,
  type StructuralChangeSet,
  type StructuralQueryKind,
  type StructuralQueryReport,
  type StructuralSymbolLine,
} from '@unified-mpc/code-intelligence';
import { appError, err, isTraceId, ok, type Result } from '@unified-mpc/domain';
import { MAX_READ_LIMIT } from '@unified-mpc/storage';

/**
 * Slice 30 of the Code Intelligence subsystem (#131): the first production reader.
 *
 * Two operator commands, because the pin is only observable from a read that actually runs:
 * `code index` stores one generation for a promoted canonical ref, and `code query` answers a
 * projection from it through `runPinnedStructuralQuery`. Nothing here guesses an identity — a
 * checkout that was never promoted refuses instead of storing evidence nobody addresses.
 */

export const DEFAULT_STRUCTURAL_REF = 'refs/remotes/origin/main';

export type { StructuralQueryKind, StructuralQueryReport, StructuralSymbolLine };
export { DEFAULT_STRUCTURAL_QUERY_LIMIT };

const CODE_INDEX_USAGE = 'Usage: unified-mpc code index [--path <root>] [--ref <ref>] [--json]';
const CODE_QUERY_USAGE = 'Usage: unified-mpc code query symbols|summary|callers|references|heritage|dependents|imports|callees|skeleton [--path <root>] [--ref <ref>]'
  + ' [--name <name>] [--path-prefix <prefix>] [--target <repo-relative path>] [--file <repo-relative path>]'
  + ' [--limit <n>] [--json]';
const CODE_RETENTION_USAGE = 'Usage: unified-mpc code retention plan --keep <n> [--limit <n>]'
  + ' [--path <root>] [--ref <ref>] [--json]'
  + ' | code retention delete <generation-id> [--path <root>] [--ref <ref>] [--json]'
  + ' | code retention sweep --keep <n> (--dry-run | --apply) [--delete-policy-stale] [--json]';
const CODE_IMPACT_USAGE = 'Usage: unified-mpc code impact --base <ref> [--path <root>] [--ref <ref>]'
  + ' [--limit <n>] [--json]';
// `code review` shares the parser with `code impact` but not its ceiling: the MCP tool and
// the CLI reference bound review's limit at 500.
const REVIEW_LIMIT_MAX = 500;
const CODE_REVIEW_USAGE = 'Usage: unified-mpc code review --base <ref> [--path <root>] [--ref <ref>]'
  + ' [--limit <n>] [--json]';
const CODE_STATUS_USAGE = 'Usage: unified-mpc code status [--limit <n>] [--path <root>] [--ref <ref>] [--json]';

export interface CodeIndexCommand {
  readonly kind: 'code-index';
  readonly path?: string;
  readonly ref?: string;
  readonly json: boolean;
}

export interface CodeQueryCommand {
  readonly kind: 'code-query';
  readonly query: StructuralQueryKind;
  readonly path?: string;
  readonly ref?: string;
  readonly name?: string;
  readonly pathPrefix?: string;
  /** Repo-relative path a `dependents` query asks about. */
  readonly targetPath?: string;
  /** Repo-relative path an `imports` query asks about. */
  readonly filePath?: string;
  readonly limit: number;
  readonly json: boolean;
}

export type CodeCommand = CodeIndexCommand | CodeQueryCommand | CodeImpactCommand
  | CodeReviewCommand | CodeRetentionPlanCommand | CodeRetentionDeleteCommand | CodeRetentionSweepCommand
  | CodeStatusCommand;

/**
 * `code status`: which structural generations this repository has stored.
 *
 * Read-only and bounded, and the ref only resolves the repository the generations
 * belong to — it never selects or filters a generation. A generation is stored once per
 * identity and stays until a guarded delete, so this is the operator's view of what a
 * query can still answer.
 */
export interface CodeStatusCommand {
  readonly kind: 'code-status';
  readonly path?: string;
  readonly ref?: string;
  readonly limit: number;
  readonly json: boolean;
}

export interface CodeImpactCommand {
  readonly kind: 'code-impact';
  /** The generation the caller compares against; the head is `ref`. */
  readonly baseRef: string;
  readonly path?: string;
  readonly ref?: string;
  readonly limit: number;
  readonly json: boolean;
}

/** Same two refs as `impact`, asked what a review of the change should look at. */
export interface CodeReviewCommand {
  readonly kind: 'code-review';
  readonly baseRef: string;
  readonly path?: string;
  readonly ref?: string;
  readonly limit: number;
  readonly json: boolean;
}

export interface CodeRetentionPlanCommand {
  readonly kind: 'code-retention-plan';
  readonly keep: number;
  readonly limit?: number;
  readonly path?: string;
  readonly ref?: string;
  readonly json: boolean;
}

export interface CodeRetentionDeleteCommand {
  readonly kind: 'code-retention-delete';
  /** Spelled out in full: no default, no prefix match, no "newest". */
  readonly generationId: string;
  readonly path?: string;
  readonly ref?: string;
  readonly json: boolean;
}

/** `code retention sweep`: every repository in the store, not one identity. */
export interface CodeRetentionSweepCommand {
  readonly kind: 'code-retention-sweep';
  readonly keep: number;
  /** False is a dry run: the plan is printed and nothing is removed. */
  readonly apply: boolean;
  /** Also delete policy-stale generations inside the keep window; effective only with `--apply`. */
  readonly deletePolicyStale?: boolean;
  /** Always absent: the sweep walks the store, and `--path`/`--ref` are usage errors. */
  readonly path?: undefined;
  readonly ref?: undefined;
  readonly json: boolean;
}

/** The answer shapes the command prints; the service owns the real ones. */
export interface StructuralIndexReport {
  readonly generationId: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly repositoryId: string;
  readonly fileCount: number;
  readonly skippedPaths?: readonly string[];
  /** The stored list was capped, so `skippedPaths.length` is not the whole set. */
  readonly skippedTruncated?: boolean;
}

export interface StructuralRetentionEntry {
  readonly generationId: string;
  readonly ref: string;
  readonly commitSha: string;
}

export interface StructuralRetentionReport {
  readonly repositoryId: string;
  /** How many generations the plan keeps. */
  readonly keep: number;
  readonly droppable: readonly StructuralRetentionEntry[];
  readonly blocked: readonly StructuralRetentionEntry[];
  /** The store returned a full page, so more generations may exist beyond it. */
  readonly truncated: boolean;
}

export interface StructuralDeletionReport {
  readonly generationId: string;
}

/** One repository's share of `code retention sweep`. */
export interface StructuralRetentionSweepEntry {
  readonly repositoryId: string;
  readonly kept: number;
  readonly droppable: number;
  readonly blocked: number;
  readonly deleted: number;
  /** Policy-stale generations deleted under `--delete-policy-stale` (0 unless opted in and applied). */
  readonly deletedPolicyStale: number;
  readonly failures: readonly string[];
  readonly truncated: boolean;
}

export interface StructuralRetentionSweepReport {
  readonly keep: number;
  readonly applied: boolean;
  readonly repositories: readonly StructuralRetentionSweepEntry[];
  readonly repositoryPageTruncated: boolean;
}

/** One stored generation, as `code status` lists it. */
export interface StructuralStatusEntry {
  readonly generationId: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly writtenAt: string;
  readonly schemaVersion: number;
  readonly fileCount: number;
  /** Absent when the generation predates coverage recording, never "nothing was skipped". */
  readonly skippedCount?: number;
  /** The stored skipped list was capped, so `skippedCount` is not the whole set. */
  readonly skippedTruncated?: boolean;
}

export interface StructuralStatusReport {
  readonly repositoryId: string;
  /** Newest `writtenAt` first, at most `limit` entries. */
  readonly generations: readonly StructuralStatusEntry[];
  /** The store returned a full page, so more generations may exist beyond it. */
  readonly truncated: boolean;
}

/**
 * The answer shape for `code impact`, mirroring the package's own report.
 *
 * The change set and the impact are one answer on purpose: a caller that saw only the
 * targets could not tell an added file from a modified one, and one that saw only the
 * changes would still have to ask what they touch.
 */
export interface StructuralImpactReport {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly impact: ImpactReport;
}

/** The review answer: the same change set, plus what the stored evidence says about it. */
export interface StructuralReviewReport {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly evidence: ReviewEvidenceReport;
}

function readValue(args: readonly string[], index: number, usage: string): Result<{ value: string; next: number }> {
  const value = args[index + 1];
  // A flag with no value, or with another flag as its value, must not be guessed.
  if (value === undefined || value.startsWith('--')) return err(appError('INVALID_INPUT', usage));
  return ok({ value, next: index + 2 });
}

interface SharedOptions {
  path?: string;
  ref?: string;
  json: boolean;
  next: number;
}

/** `--path` and `--ref` are shared: both commands resolve one identity for one checkout. */
function parseShared(args: readonly string[], start: number, usage: string): Result<SharedOptions> {
  const shared: SharedOptions = { json: false, next: start };
  let index = start;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (shared.json) return err(appError('INVALID_INPUT', usage));
      shared.json = true;
      index += 1;
      continue;
    }
    if (argument === '--path' || argument === '--ref') {
      const read = readValue(args, index, usage);
      if (!read.ok) return read;
      if (argument === '--path') {
        if (shared.path !== undefined) return err(appError('INVALID_INPUT', usage));
        shared.path = read.value.value;
      } else {
        if (shared.ref !== undefined) return err(appError('INVALID_INPUT', usage));
        shared.ref = read.value.value;
      }
      index = read.value.next;
      continue;
    }
    // Not a shared flag: the caller's own parser continues from here.
    break;
  }
  return ok({ ...shared, next: index });
}

export function parseCodeIndexArgs(args: readonly string[]): Result<CodeIndexCommand> {
  const shared = parseShared(args, 0, CODE_INDEX_USAGE);
  if (!shared.ok) return shared;
  if (shared.value.next !== args.length) return err(appError('INVALID_INPUT', CODE_INDEX_USAGE));
  return ok({
    kind: 'code-index',
    json: shared.value.json,
    ...(shared.value.path === undefined ? {} : { path: shared.value.path }),
    ...(shared.value.ref === undefined ? {} : { ref: shared.value.ref }),
  });
}

export function parseCodeStatusArgs(args: readonly string[]): Result<CodeStatusCommand> {
  let limit: number | undefined;
  let root: string | undefined;
  let ref: string | undefined;
  let json = false;
  let index = 0;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
      json = true;
      index += 1;
      continue;
    }
    if (argument === '--limit' || argument === '--path' || argument === '--ref') {
      const read = readValue(args, index, CODE_STATUS_USAGE);
      if (!read.ok) return read;
      const value = read.value.value;
      if (argument === '--limit') {
        if (limit !== undefined) return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
        if (!/^\d+$/.test(value)) return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_READ_LIMIT) {
          return err(appError('INVALID_INPUT', `--limit must be an integer between 1 and ${MAX_READ_LIMIT}`));
        }
        limit = parsed;
      } else if (argument === '--path') {
        if (root !== undefined) return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
        root = value;
      } else {
        if (ref !== undefined) return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
        ref = value;
      }
      index = read.value.next;
      continue;
    }
    return err(appError('INVALID_INPUT', CODE_STATUS_USAGE));
  }
  return ok({
    kind: 'code-status',
    limit: limit ?? DEFAULT_STRUCTURAL_QUERY_LIMIT,
    json,
    ...(root === undefined ? {} : { path: root }),
    ...(ref === undefined ? {} : { ref }),
  });
}

export function parseCodeQueryArgs(args: readonly string[]): Result<CodeQueryCommand> {
  const kind = args[0];
  if (kind !== 'symbols' && kind !== 'summary' && kind !== 'callers' && kind !== 'references'
    && kind !== 'heritage' && kind !== 'dependents'
    && kind !== 'imports' && kind !== 'callees' && kind !== 'skeleton') {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }

  let path: string | undefined;
  let ref: string | undefined;
  let name: string | undefined;
  let pathPrefix: string | undefined;
  let targetPath: string | undefined;
  let filePath: string | undefined;
  let limit: number | undefined;
  let json = false;
  let index = 1;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
      json = true;
      index += 1;
      continue;
    }
    if (argument === '--path' || argument === '--ref' || argument === '--name' || argument === '--path-prefix'
      || argument === '--target' || argument === '--file' || argument === '--limit') {
      const read = readValue(args, index, CODE_QUERY_USAGE);
      if (!read.ok) return read;
      const value = read.value.value;
      if (argument === '--limit') {
        // Bound at parse time: an over-limit query must refuse before the pin is taken and the
        // generation is read, not after.
        if (limit !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        if (!/^\d+$/.test(value)) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_QUERY_LIMIT) {
          return err(appError('INVALID_INPUT', `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}`));
        }
        limit = parsed;
      } else if (argument === '--path') {
        if (path !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        path = value;
      } else if (argument === '--ref') {
        if (ref !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        ref = value;
      } else if (argument === '--name') {
        if (name !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        // The MCP schema trims a name before use, so the CLI trims too: the same
        // logical request must not answer differently on the two surfaces.
        name = value.trim();
      } else if (argument === '--target') {
        if (targetPath !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        targetPath = value;
      } else if (argument === '--file') {
        if (filePath !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        filePath = value;
      } else {
        if (pathPrefix !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
        pathPrefix = value;
      }
      index = read.value.next;
      continue;
    }
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }
  // A name or a prefix on a summary is a misunderstanding of the query, not a default to drop.
  if (kind === 'summary' && (name !== undefined || pathPrefix !== undefined || targetPath !== undefined)) {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }
  // Each navigation kind needs exactly its own scope, so a scope the package would
  // otherwise ignore is refused instead of silently widening the answer.
  const fileKinds = kind === 'imports' || kind === 'callees' || kind === 'skeleton';
  if (!fileKinds && filePath !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  if (kind === 'symbols' && targetPath !== undefined) return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  if ((kind === 'callers' || kind === 'references' || kind === 'heritage')
    && (name === undefined || pathPrefix !== undefined || targetPath !== undefined)) {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }
  if (kind === 'dependents' && (targetPath === undefined || name !== undefined || pathPrefix !== undefined)) {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }
  if (fileKinds
    && (filePath === undefined || name !== undefined || pathPrefix !== undefined || targetPath !== undefined)) {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
  }
  if (name !== undefined && name.trim().length === 0) return err(appError('INVALID_INPUT', '--name must be non-empty'));
  // The store's own rule, borrowed rather than re-derived: `isRepoRelativePath` refuses an
  // absolute path and a `.`, `..` or empty segment, and admits a literal backslash or a
  // top-level `C:`-named file, because a generation is produced from one host's own names.
  if (targetPath !== undefined
    && (targetPath.trim().length === 0 || !isRepoRelativePath(targetPath))) {
    return err(appError('INVALID_INPUT', '--target must be a repo-relative path'));
  }
  if (filePath !== undefined && (filePath.trim().length === 0 || !isRepoRelativePath(filePath))) {
    return err(appError('INVALID_INPUT', '--file must be a repo-relative path'));
  }
  return ok({
    kind: 'code-query',
    query: kind,
    limit: limit ?? DEFAULT_STRUCTURAL_QUERY_LIMIT,
    json,
    ...(path === undefined ? {} : { path }),
    ...(ref === undefined ? {} : { ref }),
    ...(name === undefined ? {} : { name }),
    ...(pathPrefix === undefined ? {} : { pathPrefix }),
    ...(targetPath === undefined ? {} : { targetPath }),
    ...(filePath === undefined ? {} : { filePath }),
  });
}

const GENERATION_ID = /^sha256:[0-9a-f]{64}$/u;

/** The parser `code impact` and `code review` share: same refs, same bounds, one shape. */
function parseChangeArgs(args: readonly string[], usage: string): Result<{
  readonly baseRef: string;
  readonly path?: string;
  readonly ref?: string;
  readonly limit: number;
  readonly json: boolean;
}> {
  let baseRef: string | undefined;
  let root: string | undefined;
  let ref: string | undefined;
  let limit: number | undefined;
  let json = false;
  let index = 0;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', usage));
      json = true;
      index += 1;
      continue;
    }
    if (argument === '--base' || argument === '--path' || argument === '--ref' || argument === '--limit') {
      const read = readValue(args, index, usage);
      if (!read.ok) return read;
      const value = read.value.value;
      if (argument === '--limit') {
        if (limit !== undefined) return err(appError('INVALID_INPUT', usage));
        if (!/^\d+$/.test(value)) return err(appError('INVALID_INPUT', usage));
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_QUERY_LIMIT) {
          return err(appError('INVALID_INPUT', `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}`));
        }
        limit = parsed;
      } else if (argument === '--base') {
        if (baseRef !== undefined) return err(appError('INVALID_INPUT', usage));
        baseRef = value;
      } else if (argument === '--path') {
        if (root !== undefined) return err(appError('INVALID_INPUT', usage));
        root = value;
      } else {
        if (ref !== undefined) return err(appError('INVALID_INPUT', usage));
        ref = value;
      }
      index = read.value.next;
      continue;
    }
    return err(appError('INVALID_INPUT', usage));
  }
  // A diff against nothing is not a default: the base generation must be named.
  if (baseRef === undefined) return err(appError('INVALID_INPUT', usage));
  return ok({
    baseRef,
    limit: limit ?? DEFAULT_STRUCTURAL_QUERY_LIMIT,
    json,
    ...(root === undefined ? {} : { path: root }),
    ...(ref === undefined ? {} : { ref }),
  });
}

/** `code impact --base <ref>`: diff two stored generations, then ask what changed. */
export function parseCodeImpactArgs(args: readonly string[]): Result<CodeImpactCommand> {
  const parsed = parseChangeArgs(args, CODE_IMPACT_USAGE);
  return parsed.ok ? ok({ kind: 'code-impact', ...parsed.value }) : parsed;
}

/** `code review --base <ref>`: the same change set, asked what a review should look at. */
export function parseCodeReviewArgs(args: readonly string[]): Result<CodeReviewCommand> {
  const parsed = parseChangeArgs(args, CODE_REVIEW_USAGE);
  if (!parsed.ok) return parsed;
  if (parsed.value.limit > REVIEW_LIMIT_MAX) {
    return err(appError('INVALID_INPUT', `--limit must be an integer between 1 and ${REVIEW_LIMIT_MAX}`));
  }
  return ok({ kind: 'code-review', ...parsed.value });
}

/** `code retention plan --keep <n>`: the reference-aware plan, not a deletion. */
function parseRetentionPlan(args: readonly string[]): Result<CodeRetentionPlanCommand> {
  let keep: number | undefined;
  let limit: number | undefined;
  let root: string | undefined;
  let ref: string | undefined;
  let json = false;
  let index = 0;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      json = true;
      index += 1;
      continue;
    }
    if (argument === '--keep' || argument === '--limit' || argument === '--path' || argument === '--ref') {
      const read = readValue(args, index, CODE_RETENTION_USAGE);
      if (!read.ok) return read;
      const value = read.value.value;
      if (argument === '--keep' || argument === '--limit') {
        const bound = argument === '--keep' ? MAX_RETENTION_KEEP : MAX_READ_LIMIT;
        const target = argument === '--keep' ? keep : limit;
        if (target !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
        if (!/^\d+$/.test(value)) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > bound) {
          return err(appError('INVALID_INPUT', `${argument} must be an integer between 1 and ${bound}`));
        }
        if (argument === '--keep') keep = parsed;
        else limit = parsed;
      } else if (argument === '--path') {
        if (root !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
        root = value;
      } else {
        if (ref !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
        ref = value;
      }
      index = read.value.next;
      continue;
    }
    return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  }
  if (keep === undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  // A page smaller than `keep` could not name what it keeps, so it is refused here as well.
  if (limit !== undefined && limit < keep) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  return ok({
    kind: 'code-retention-plan',
    keep,
    json,
    ...(limit === undefined ? {} : { limit }),
    ...(root === undefined ? {} : { path: root }),
    ...(ref === undefined ? {} : { ref }),
  });
}

/** `code retention delete <generation-id>`: one generation, addressed in full. */
function parseRetentionDelete(args: readonly string[]): Result<CodeRetentionDeleteCommand> {
  const generationId = args[0];
  if (generationId === undefined || generationId.startsWith('--')) {
    return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  }
  if (!GENERATION_ID.test(generationId)) {
    return err(appError('INVALID_INPUT', `a structural generation id is sha256:<64 hex>, not ${generationId}`));
  }
  const shared = parseShared(args, 1, CODE_RETENTION_USAGE);
  if (!shared.ok) return shared;
  if (shared.value.next !== args.length) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  return ok({
    kind: 'code-retention-delete',
    generationId,
    json: shared.value.json,
    ...(shared.value.path === undefined ? {} : { path: shared.value.path }),
    ...(shared.value.ref === undefined ? {} : { ref: shared.value.ref }),
  });
}

/** `code retention sweep --keep <n> --dry-run|--apply`: every repository, one bounded pass. */
function parseRetentionSweep(args: readonly string[]): Result<CodeRetentionSweepCommand> {
  let keep: number | undefined;
  let apply: boolean | undefined;
  let deletePolicyStale: boolean | undefined;
  let json = false;
  let index = 0;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '--json') {
      if (json) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      json = true;
      index += 1;
      continue;
    }
    if (argument === '--delete-policy-stale') {
      if (deletePolicyStale !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      deletePolicyStale = true;
      index += 1;
      continue;
    }
    // Exactly one mode, never defaulted: the verb must not become a mutation by omission.
    if (argument === '--dry-run' || argument === '--apply') {
      if (apply !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      apply = argument === '--apply';
      index += 1;
      continue;
    }
    if (argument === '--keep') {
      if (keep !== undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      const read = readValue(args, index, CODE_RETENTION_USAGE);
      if (!read.ok) return read;
      if (!/^\d+$/.test(read.value.value)) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
      const parsed = Number(read.value.value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_RETENTION_KEEP) {
        return err(appError('INVALID_INPUT', `--keep must be an integer between 1 and ${MAX_RETENTION_KEEP}`));
      }
      keep = parsed;
      index = read.value.next;
      continue;
    }
    return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  }
  if (keep === undefined || apply === undefined) return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
  return ok({ kind: 'code-retention-sweep', keep, apply, ...(deletePolicyStale === undefined ? {} : { deletePolicyStale }), json });
}

export function parseCodeRetentionArgs(
  args: readonly string[],
): Result<CodeRetentionPlanCommand | CodeRetentionDeleteCommand | CodeRetentionSweepCommand> {
  if (args[0] === 'plan') return parseRetentionPlan(args.slice(1));
  if (args[0] === 'delete') return parseRetentionDelete(args.slice(1));
  if (args[0] === 'sweep') return parseRetentionSweep(args.slice(1));
  return err(appError('INVALID_INPUT', CODE_RETENTION_USAGE));
}

export function formatStructuralIndex(report: StructuralIndexReport): string {
  const lines = [
    `structural generation ${report.generationId}`,
    `  ref ${report.ref} commit ${report.commitSha}`,
    `  repository ${report.repositoryId} files ${report.fileCount}`,
  ];
  const skipped = report.skippedPaths ?? [];
  if (skipped.length > 0) {
    const cap = report.skippedTruncated === true ? ' (truncated)' : '';
    lines.push(`  skipped ${skipped.length}${cap}: ${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? ' …' : ''}`);
  }
  return lines.join('\n');
}

export function formatStructuralQuery(report: StructuralQueryReport): string {
  const unparsedCap = report.unparsedTruncated ? ' (truncated)' : '';
  if (report.query === 'summary') {
    const lines = [
      `structural summary for ${report.generationId}`,
      `  files ${report.fileCount} symbols ${report.symbolCount} unparsed ${report.unparsedCount}${unparsedCap}`,
    ];
    for (const language of report.languages) lines.push(`  ${language.language} ${language.fileCount}`);
    // The counts above are totals; only the language breakdown is bounded by --limit.
    if (report.truncated) lines.push('truncated: raise --limit for more languages');
    return lines.join('\n');
  }
  if (report.query === 'callers') {
    const calls = report.calls ?? [];
    const lines = calls.map((hit) => `${hit.path}:${hit.startLine}`);
    lines.unshift(`structural callers for ${report.generationId} (${calls.length})`);
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    const unrecorded = report.unrecordedPaths ?? [];
    if (unrecorded.length > 0) {
      const cap = report.unrecordedTruncated === true ? ' (truncated)' : '';
      // Not looked at is a different statement from not called.
      lines.push(`unrecorded calls in ${unrecorded.length}${cap}: ${unrecorded.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored callee name is not a resolved declaration');
    return lines.join('\n');
  }
  if (report.query === 'references') {
    const references = report.references ?? [];
    const lines = references.map((hit) => `${hit.path}:${hit.startLine}`);
    lines.unshift(`structural references for ${report.generationId} (${references.length})`);
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    const unrecorded = report.unrecordedPaths ?? [];
    if (unrecorded.length > 0) {
      const cap = report.unrecordedTruncated === true ? ' (truncated)' : '';
      // Not looked at is a different statement from not mentioned.
      lines.push(`unrecorded references in ${unrecorded.length}${cap}: ${unrecorded.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored name is not a resolved declaration');
    return lines.join('\n');
  }
  if (report.query === 'heritage') {
    const heritage = report.heritage ?? [];
    const lines = heritage.map((hit) => `${hit.path}:${hit.startLine} ${hit.relation}`);
    lines.unshift(`structural heritage for ${report.generationId} (${heritage.length})`);
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    const unrecorded = report.unrecordedPaths ?? [];
    if (unrecorded.length > 0) {
      const cap = report.unrecordedTruncated === true ? ' (truncated)' : '';
      // Not looked at is a different statement from not extended.
      lines.push(`unrecorded heritage in ${unrecorded.length}${cap}: ${unrecorded.slice(0, 10).join(', ')}`);
    }
    const unresolved = report.unresolvedPaths ?? [];
    if (unresolved.length > 0) {
      const cap = report.unresolvedTruncated === true ? ' (truncated)' : '';
      // A clause that named its supertype through an expression is not a missing clause.
      lines.push(`unresolved heritage in ${unresolved.length}${cap}: ${unresolved.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored type name is not a resolved declaration');
    return lines.join('\n');
  }
  if (report.query === 'dependents') {
    const dependents = report.dependents ?? [];
    const lines = dependents.map((hit) => `${hit.path} -> ${hit.specifier}`);
    lines.unshift(`structural dependents for ${report.generationId} (${dependents.length})`);
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored specifier is not a resolved import edge');
    return lines.join('\n');
  }
  if (report.query === 'imports') {
    const imports = report.imports ?? [];
    const lines = imports.map((hit) => `${hit.startLine} ${hit.kind} ${hit.specifier}`);
    lines.unshift(`structural imports for ${report.generationId} (${imports.length})`);
    if (report.importsPresent === false) {
      // An empty list here is "nothing stored for this path", never "this file imports nothing".
      lines.push('no record for this path in the generation: absent, skipped, or indexed before it existed');
    }
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored specifier is not a resolved import edge');
    return lines.join('\n');
  }
  if (report.query === 'callees') {
    const callees = report.callees ?? [];
    const lines = callees.map((hit) => `${hit.startLine} ${hit.callee}`);
    lines.unshift(`structural callees for ${report.generationId} (${callees.length})`);
    if (report.calleesPresent === false) {
      // An empty list here is "nothing stored for this path", never "this file calls nothing".
      lines.push('no record for this path in the generation: absent, skipped, or indexed before it existed');
    } else if (report.callsRecorded === false) {
      // Not looked at is a different statement from not called.
      lines.push('calls were not recorded in this generation: absence is "not looked at", not "not called"');
    }
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    lines.push('basis heuristic: a stored callee name is not a resolved declaration');
    return lines.join('\n');
  }
  if (report.query === 'skeleton') {
    const lines = report.symbols.map((symbol) => `${symbol.startLine} ${symbol.name} (${symbol.kind})`);
    lines.unshift(`structural skeleton for ${report.generationId}`
      + `${report.language === undefined ? '' : ` (${report.language})`} (${report.symbols.length})`);
    if (report.skeletonPresent === false) {
      lines.push('no record for this path in the generation: absent, skipped, or indexed before it existed');
    }
    if (report.truncated) lines.push('truncated: raise --limit for the rest');
    if (report.unparsedPaths.length > 0) {
      lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
    }
    return lines.join('\n');
  }
  const lines = report.symbols.map((symbol) => `${symbol.path}:${symbol.startLine} ${symbol.name} (${symbol.kind})`);
  lines.unshift(`structural symbols for ${report.generationId} (${report.symbols.length})`);
  if (report.truncated) lines.push('truncated: raise --limit for the rest');
  if (report.unparsedPaths.length > 0) {
    lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
  }
  return lines.join('\n');
}

export function formatStructuralStatus(report: StructuralStatusReport): string {
  const lines = [`structural generations for ${report.repositoryId} (${report.generations.length})`];
  if (report.generations.length === 0) {
    lines.push('no structural generation is stored for this repository: run `unified-mpc code index` for a promoted ref');
  }
  for (const entry of report.generations) {
    const skippedCap = entry.skippedTruncated === true ? ' (truncated)' : '';
    const skipped = entry.skippedCount === undefined ? '' : ` skipped ${entry.skippedCount}${skippedCap}`;
    lines.push(`  ${entry.generationId} ${entry.ref} ${entry.commitSha} written ${entry.writtenAt}`
      + ` files ${entry.fileCount}${skipped} schema ${entry.schemaVersion}`);
  }
  // A page that filled up cannot name everything, so the list must not read as complete.
  if (report.truncated) lines.push('truncated: more generations may exist beyond the page this listing inspected');
  return lines.join('\n');
}

export function formatStructuralRetention(report: StructuralRetentionReport): string {
  const lines = [
    `structural retention for ${report.repositoryId}`,
    `  keep ${report.keep} · droppable ${report.droppable.length} · blocked ${report.blocked.length}`
      + ` · truncated ${report.truncated ? 'yes' : 'no'}`,
  ];
  for (const entry of report.droppable) lines.push(`  droppable ${entry.generationId} ${entry.ref} ${entry.commitSha}`);
  for (const entry of report.blocked) lines.push(`  blocked ${entry.generationId} ${entry.ref} ${entry.commitSha}`);
  // A page that filled up cannot name everything, so the plan must not read as complete.
  if (report.truncated) lines.push('truncated: more generations may exist beyond the page this plan inspected');
  return lines.join('\n');
}

export function formatStructuralDeletion(report: StructuralDeletionReport): string {
  return `deleted ${report.generationId}`;
}

export function formatStructuralRetentionSweep(report: StructuralRetentionSweepReport): string {
  const mode = report.applied ? 'applied' : 'planned (dry-run)';
  const lines = [
    `structural retention sweep ${mode} keep ${report.keep} repositories ${report.repositories.length}`,
  ];
  for (const entry of report.repositories) {
    lines.push(`  ${entry.repositoryId} kept ${entry.kept} droppable ${entry.droppable}`
      + ` blocked ${entry.blocked} deleted ${entry.deleted}`
      + `${entry.deletedPolicyStale > 0 ? ` deleted-policy-stale ${entry.deletedPolicyStale}` : ''}`
      + `${entry.failures.length === 0 ? '' : ` failures ${entry.failures.length}`}`);
    for (const failure of entry.failures) lines.push(`    failed ${failure}`);
  }
  // A filled page cannot name everything, so the report must not read as a complete sweep.
  if (report.repositoryPageTruncated) {
    lines.push('truncated: more repositories may exist beyond the page this sweep inspected');
  }
  for (const entry of report.repositories) {
    if (entry.truncated) lines.push(`truncated: ${entry.repositoryId} may hold more generations beyond its page`);
  }
  return lines.join('\n');
}

/** `code impact`: the changed files, then what the stored evidence says they touch. */
export function formatStructuralImpact(report: StructuralImpactReport): string {
  const { changeSet, impact } = report;
  const lines = [`structural impact ${report.baseRef}..${report.headRef}`];
  lines.push(`  changes ${changeSet.changes.length}${changeSet.truncated ? ' (truncated)' : ''}`);
  for (const change of changeSet.changes) lines.push(`  ${change.change} ${change.path}`);
  // The targets are one hop over stored imports: naming the basis keeps the answer honest.
  lines.push(`  basis ${impact.basis} · targets ${impact.targets.length}${impact.truncated ? ' (truncated)' : ''}`);
  for (const target of impact.targets) {
    const symbols = target.symbols.map((symbol) => symbol.name).join(', ');
    lines.push(`  ${target.path} symbols ${target.symbols.length}${target.symbolsTruncated ? '+' : ''}`
      + ` dependents ${target.dependents.length}${target.dependentsTruncated ? '+' : ''}`
      + `${symbols.length === 0 ? '' : ` [${symbols}]`}`);
    if (target.parseError !== undefined) lines.push(`    unparsed: ${target.parseError}`);
  }
  if (impact.missingPaths.length > 0) {
    lines.push(`  missing from the head generation ${impact.missingPaths.length}: ${impact.missingPaths.join(', ')}`);
  }
  if (impact.unparsedPaths.length > 0) {
    lines.push(`  unparsed while scanning dependents ${impact.unparsedPaths.length}${impact.unparsedTruncated ? '+' : ''}`
      + `: ${impact.unparsedPaths.slice(0, 10).join(', ')}`);
  }
  if (impact.truncated) lines.push('truncated: raise --limit for the rest');
  return lines.join('\n');
}

/** `code review`: the change set, then the symbols and leads a reviewer should inspect. */
export function formatStructuralReview(report: StructuralReviewReport): string {
  const { changeSet, evidence } = report;
  const lines = [`structural review ${report.baseRef}..${report.headRef}`];
  lines.push(`  changes ${changeSet.changes.length}${changeSet.truncated ? ' (truncated)' : ''}`);
  for (const target of evidence.targets) {
    lines.push(`  ${target.change} ${target.path}`);
    for (const change of target.symbolChanges) {
      if (change.change === 'moved') {
        lines.push(`    moved ${change.name} ${change.from!.startLine}-${change.from!.endLine} to ${change.to!.startLine}-${change.to!.endLine}`);
      } else if (change.change === 'export-changed') {
        lines.push(`    export-changed ${change.name} exported=${change.exported}`);
      } else {
        lines.push(`    ${change.change} ${change.name}`);
      }
    }
    if (target.symbolChangesTruncated) lines.push('    symbol changes truncated');
    for (const hit of target.related) {
      lines.push(`    ${hit.relation} ${hit.path}${hit.line === undefined ? '' : `:${hit.line}`} ${hit.detail}`);
    }
    if (target.relatedTruncated) lines.push('    leads truncated');
    if (target.parseError !== undefined) lines.push(`    unparsed: ${target.parseError}`);
  }
  if (evidence.missingPaths.length > 0) {
    lines.push(`  missing from the head generation ${evidence.missingPaths.length}${evidence.missingTruncated ? '+' : ''}`
      + `: ${evidence.missingPaths.slice(0, 10).join(', ')}`);
  }
  if (evidence.unparsedPaths.length > 0) {
    lines.push(`  unparsed while scanning leads ${evidence.unparsedPaths.length}${evidence.unparsedTruncated ? '+' : ''}`
      + `: ${evidence.unparsedPaths.slice(0, 10).join(', ')}`);
  }
  if (evidence.callsUnrecordedPaths.length > 0) {
    lines.push(`  calls unrecorded in ${evidence.callsUnrecordedPaths.length}${evidence.callsUnrecordedTruncated ? '+' : ''}`
      + `: ${evidence.callsUnrecordedPaths.slice(0, 10).join(', ')}`);
  }
  lines.push('  basis stored symbols, imports and calls; every relation is one hop and heuristic');
  if (evidence.truncated) lines.push('truncated: raise --limit for the rest');
  return lines.join('\n');
}

export interface CodeCommandDependencies {
  /** Validated bounded W3C trace id for this command invocation (#136). */
  readonly traceId?: string;
  index?(input: { readonly path: string; readonly ref: string; readonly traceId?: string }): Promise<StructuralIndexReport>;
  status?(input: {
    readonly path: string;
    readonly ref: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralStatusReport>;
  query?(input: {
    readonly path: string;
    readonly ref: string;
    readonly request: {
      readonly query: StructuralQueryKind;
      readonly name?: string;
      readonly pathPrefix?: string;
      readonly targetPath?: string;
      readonly filePath?: string;
      readonly limit: number;
    };
    readonly traceId?: string;
  }): Promise<StructuralQueryReport>;
  retentionPlan?(input: {
    readonly path: string;
    readonly ref: string;
    readonly keep: number;
    readonly limit?: number;
    readonly traceId?: string;
  }): Promise<StructuralRetentionReport>;
  retentionDelete?(input: {
    readonly path: string;
    readonly ref: string;
    readonly generationId: string;
    readonly traceId?: string;
  }): Promise<StructuralDeletionReport>;
  retentionSweep?(input: {
    readonly keep: number;
    readonly apply: boolean;
    readonly deletePolicyStale?: boolean;
  }): Promise<StructuralRetentionSweepReport>;
  impact?(input: {
    readonly path: string;
    readonly baseRef: string;
    readonly headRef: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralImpactReport>;
  review?(input: {
    readonly path: string;
    readonly baseRef: string;
    readonly headRef: string;
    readonly limit: number;
    readonly traceId?: string;
  }): Promise<StructuralReviewReport>;
}

export async function runCodeCommand(
  command: CodeCommand,
  dependencies: CodeCommandDependencies,
  write: (line: string) => void,
  writeError: (line: string) => void,
): Promise<number> {
  const path = command.path ?? process.cwd();
  const ref = command.ref ?? DEFAULT_STRUCTURAL_REF;
  const traceId = dependencies.traceId !== undefined && isTraceId(dependencies.traceId)
    ? dependencies.traceId
    : undefined;
  const trace = traceId === undefined ? {} : { traceId };
  if (command.kind === 'code-index') {
    if (dependencies.index === undefined) {
      writeError('Structural index service is not available');
      return 1;
    }
    try {
      const report = await dependencies.index({ path, ref, ...trace });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralIndex(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-status') {
    if (dependencies.status === undefined) {
      writeError('Structural status service is not available');
      return 1;
    }
    try {
      const report = await dependencies.status({ path, ref, limit: command.limit, ...trace });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralStatus(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-retention-plan') {
    if (dependencies.retentionPlan === undefined) {
      writeError('Structural retention service is not available');
      return 1;
    }
    try {
      const report = await dependencies.retentionPlan({
        path,
        ref,
        keep: command.keep,
        ...(command.limit === undefined ? {} : { limit: command.limit }),
        ...trace,
      });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralRetention(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-retention-delete') {
    if (dependencies.retentionDelete === undefined) {
      writeError('Structural retention service is not available');
      return 1;
    }
    try {
      const report = await dependencies.retentionDelete({ path, ref, generationId: command.generationId, ...trace });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralDeletion(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-retention-sweep') {
    if (dependencies.retentionSweep === undefined) {
      writeError('Structural retention service is not available');
      return 1;
    }
    try {
      const report = await dependencies.retentionSweep({
        keep: command.keep,
        apply: command.apply,
        ...(command.deletePolicyStale === undefined ? {} : { deletePolicyStale: command.deletePolicyStale }),
      });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralRetentionSweep(report));
      return report.repositories.every((entry) => entry.failures.length === 0) ? 0 : 1;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-impact') {
    if (dependencies.impact === undefined) {
      writeError('Structural impact service is not available');
      return 1;
    }
    try {
      const report = await dependencies.impact({
        path,
        baseRef: command.baseRef,
        headRef: ref,
        limit: command.limit,
        ...trace,
      });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralImpact(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command.kind === 'code-review') {
    if (dependencies.review === undefined) {
      writeError('Structural review service is not available');
      return 1;
    }
    try {
      const report = await dependencies.review({
        path,
        baseRef: command.baseRef,
        headRef: ref,
        limit: command.limit,
        ...trace,
      });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralReview(report));
      return 0;
    } catch (error) {
      writeError(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (dependencies.query === undefined) {
    writeError('Structural query service is not available');
    return 1;
  }
  try {
    const report = await dependencies.query({
      path,
      ref,
      request: {
        query: command.query,
        limit: command.limit,
        ...(command.name === undefined ? {} : { name: command.name }),
        ...(command.pathPrefix === undefined ? {} : { pathPrefix: command.pathPrefix }),
        ...(command.targetPath === undefined ? {} : { targetPath: command.targetPath }),
        ...(command.filePath === undefined ? {} : { filePath: command.filePath }),
      },
      ...trace,
    });
    write(command.json ? JSON.stringify(report, null, 2) : formatStructuralQuery(report));
    return 0;
  } catch (error) {
    writeError(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
