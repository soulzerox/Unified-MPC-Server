import { MAX_QUERY_LIMIT, MAX_RETENTION_KEEP } from '@unified-mpc/code-intelligence';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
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
export const DEFAULT_STRUCTURAL_QUERY_LIMIT = 50;

const CODE_INDEX_USAGE = 'Usage: unified-mpc code index [--path <root>] [--ref <ref>] [--json]';
const CODE_QUERY_USAGE = 'Usage: unified-mpc code query symbols|summary [--path <root>] [--ref <ref>]'
  + ' [--name <name>] [--path-prefix <prefix>] [--limit <n>] [--json]';
const CODE_RETENTION_USAGE = 'Usage: unified-mpc code retention plan --keep <n> [--limit <n>]'
  + ' [--path <root>] [--ref <ref>] [--json]'
  + ' | code retention delete <generation-id> [--path <root>] [--ref <ref>] [--json]';

export interface CodeIndexCommand {
  readonly kind: 'code-index';
  readonly path?: string;
  readonly ref?: string;
  readonly json: boolean;
}

export type StructuralQueryKind = 'symbols' | 'summary';

export interface CodeQueryCommand {
  readonly kind: 'code-query';
  readonly query: StructuralQueryKind;
  readonly path?: string;
  readonly ref?: string;
  readonly name?: string;
  readonly pathPrefix?: string;
  readonly limit: number;
  readonly json: boolean;
}

export type CodeCommand = CodeIndexCommand | CodeQueryCommand | CodeRetentionPlanCommand | CodeRetentionDeleteCommand;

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

export interface StructuralSymbolLine {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
}

export interface StructuralQueryReport {
  readonly query: StructuralQueryKind;
  readonly generationId: string;
  /** Symbols only; empty for a summary. */
  readonly symbols: readonly StructuralSymbolLine[];
  readonly truncated: boolean;
  /** Symbols only: files whose parse failed, so the list may be short. */
  readonly unparsedPaths: readonly string[];
  /** The unparsed list was capped, so `unparsedCount` is not the whole set. */
  readonly unparsedTruncated: boolean;
  /** Summary only; zero for a symbols answer. */
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly unparsedCount: number;
  readonly languages: readonly { readonly language: string; readonly fileCount: number }[];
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

export function parseCodeQueryArgs(args: readonly string[]): Result<CodeQueryCommand> {
  const kind = args[0];
  if (kind !== 'symbols' && kind !== 'summary') return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));

  let path: string | undefined;
  let ref: string | undefined;
  let name: string | undefined;
  let pathPrefix: string | undefined;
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
    if (argument === '--path' || argument === '--ref' || argument === '--name' || argument === '--path-prefix' || argument === '--limit') {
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
        name = value;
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
  if (kind === 'summary' && (name !== undefined || pathPrefix !== undefined)) {
    return err(appError('INVALID_INPUT', CODE_QUERY_USAGE));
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
  });
}

const GENERATION_ID = /^sha256:[0-9a-f]{64}$/u;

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

export function parseCodeRetentionArgs(args: readonly string[]): Result<CodeRetentionPlanCommand | CodeRetentionDeleteCommand> {
  if (args[0] === 'plan') return parseRetentionPlan(args.slice(1));
  if (args[0] === 'delete') return parseRetentionDelete(args.slice(1));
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
  const lines = report.symbols.map((symbol) => `${symbol.path}:${symbol.startLine} ${symbol.name} (${symbol.kind})`);
  lines.unshift(`structural symbols for ${report.generationId} (${report.symbols.length})`);
  if (report.truncated) lines.push('truncated: raise --limit for the rest');
  if (report.unparsedPaths.length > 0) {
    lines.push(`unparsed ${report.unparsedPaths.length}${unparsedCap}: ${report.unparsedPaths.slice(0, 10).join(', ')}`);
  }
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

export interface CodeCommandDependencies {
  index?(input: { readonly path: string; readonly ref: string }): Promise<StructuralIndexReport>;
  query?(input: {
    readonly path: string;
    readonly ref: string;
    readonly request: { readonly query: StructuralQueryKind; readonly name?: string; readonly pathPrefix?: string; readonly limit: number };
  }): Promise<StructuralQueryReport>;
  retentionPlan?(input: {
    readonly path: string;
    readonly ref: string;
    readonly keep: number;
    readonly limit?: number;
  }): Promise<StructuralRetentionReport>;
  retentionDelete?(input: {
    readonly path: string;
    readonly ref: string;
    readonly generationId: string;
  }): Promise<StructuralDeletionReport>;
}

export async function runCodeCommand(
  command: CodeCommand,
  dependencies: CodeCommandDependencies,
  write: (line: string) => void,
  writeError: (line: string) => void,
): Promise<number> {
  const path = command.path ?? process.cwd();
  const ref = command.ref ?? DEFAULT_STRUCTURAL_REF;
  if (command.kind === 'code-index') {
    if (dependencies.index === undefined) {
      writeError('Structural index service is not available');
      return 1;
    }
    try {
      const report = await dependencies.index({ path, ref });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralIndex(report));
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
      const report = await dependencies.retentionDelete({ path, ref, generationId: command.generationId });
      write(command.json ? JSON.stringify(report, null, 2) : formatStructuralDeletion(report));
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
      },
    });
    write(command.json ? JSON.stringify(report, null, 2) : formatStructuralQuery(report));
    return 0;
  } catch (error) {
    writeError(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
