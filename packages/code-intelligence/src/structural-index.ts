import { execFile, spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import { appError, createTraceSpanId, err, formatTraceparent, isTraceId, ok, type Result } from '@unified-mpc/domain';

import { SecretClassificationCache, secretClassificationPolicyFingerprint, suppressSecretKinds, type SecretSuppression } from './secret-classification.js';
import { extractStructuralRecords } from './structural-extractor.js';
import { STRUCTURAL_SOURCE_EXTENSION } from './structural-source-pattern.js';
import type {
  StructuralGeneration,
  StructuralRecordStore,
  StructuralSkipReason,
} from './structural-record-store.js';

/**
 * #131 slice 6: the one call that turns a checked-out tree into a stored generation.
 *
 * Slices 1 and 2 were tested separately — the extractor as a pure function, the store
 * with synthetic records — so nothing proved they compose, and nothing in the repo
 * could produce the generation every consumer needs. This is only the glue: extract the
 * admitted files, then write them under one canonical identity, which is the durable
 * unit the store already defines.
 *
 * `buildStructuralGeneration` is not a filesystem walker: `files` is the caller's
 * discovery result, so that function stays free of ignore rules and worktree policy. The
 * worktree policy lives in `indexStructuralWorkspace` below, which is the composite that
 * discovers files from Git and refuses a checkout that is not the identity it would be
 * stored under. Neither is incremental — a generation is one full extraction addressed by
 * identity, and a partial update would need a new identity, not a merge into a stored
 * generation (the store refuses that).
 *
 * Paths are not deduplicated here. The extractor admits a path by its repo-relative
 * form, so `./a.ts` and `a.ts` are one file and contribute one record; a raw-string
 * check here would refuse a pair the extractor already understands, and refusing
 * nothing is better than a rule that disagrees with the reader.
 */
/**
 * The largest file this subsystem reads into memory to extract from.
 *
 * A generated or minified source file can be tens of megabytes; reading it whole to find
 * three symbols is an allocation that scales with the tree, not with the answer. Files above
 * the ceiling are skipped and named in the generation's coverage report rather than silently
 * dropped, so "not indexed" and "not present" stay distinguishable.
 */
export const MAX_STRUCTURAL_FILE_BYTES = 1_048_576;

export interface ApplyStructuralSizeGateInput {
  readonly repositoryRoot: string;
  readonly files: readonly string[];
  /** Defaults to `MAX_STRUCTURAL_FILE_BYTES`; a caller may tighten it, never widen it in tests only. */
  readonly maxBytes?: number;
}

export interface StructuralSizeGateResult {
  readonly files: readonly string[];
  /** Files left out because they are larger than the ceiling, code-unit sorted. */
  readonly skippedPaths: readonly string[];
  /** The same paths, each with the reason this gate can give. */
  readonly skippedReasons: Readonly<Record<string, StructuralSkipReason>>;
}

/**
 * The name a skipped file is reported under: the same repo-relative spelling the extractor
 * would have put on its record.
 *
 * A skip report is stored, and the store refuses a path that is not repo-relative, so
 * reporting the caller's raw spelling would turn `./big.ts` into a refused generation. A
 * spelling that normalizes outside the root is not reported either — it is admitted instead,
 * so the extractor refuses it with its own message rather than the gate inventing a skip for
 * a file it never read.
 */
function reportableSkipPath(repositoryRoot: string, file: string): string | undefined {
  if (path.isAbsolute(file)) return undefined;
  const normalized = path.relative(repositoryRoot, path.resolve(repositoryRoot, file)).split(path.sep).join('/');
  if (normalized.length === 0 || normalized === '..' || normalized.startsWith('../') || path.isAbsolute(normalized)) {
    return undefined;
  }
  return normalized;
}

/**
 * Splits the admitted files by size before anything reads them.
 *
 * A path whose size cannot be read is admitted: the extractor refuses it with a real message
 * ("not readable", "not a regular file"), and turning that refusal into a silent skip here
 * would hide a broken tree behind a coverage report. The same is true of a path that cannot be
 * named repo-relatively.
 */
export async function applyStructuralSizeGate(
  input: ApplyStructuralSizeGateInput,
): Promise<StructuralSizeGateResult> {
  const maxBytes = input.maxBytes ?? MAX_STRUCTURAL_FILE_BYTES;
  // Compare resolved targets against the resolved root: `stat` follows symlinks, and a link
  // that leaves the tree must stay the extractor's refusal ("the resolved path is outside the
  // admitted repository root"), not become a skip for a file this subsystem has no right to
  // size. An unreadable root admits everything, which hands every refusal back to extraction.
  const realRoot = await realpath(input.repositoryRoot).catch(() => undefined);
  const admitted: string[] = [];
  const skipped = new Set<string>();
  // Built as entries and turned into an object at the end: assigning `reasons['__proto__']`
  // on a plain object would hit the inherited setter and drop the reason silently.
  const reasonEntries: [string, StructuralSkipReason][] = [];
  for (const file of input.files) {
    const reportAs = reportableSkipPath(input.repositoryRoot, file);
    const resolved = path.resolve(input.repositoryRoot, file);
    const real = realRoot === undefined ? undefined : await realpath(resolved).catch(() => undefined);
    const inside = real !== undefined && realRoot !== undefined && (real === realRoot || real.startsWith(`${realRoot}${path.sep}`));
    const stats = inside ? await stat(real).catch(() => undefined) : undefined;
    if (stats !== undefined && stats.isFile() && stats.size > maxBytes && reportAs !== undefined) {
      skipped.add(reportAs);
      reasonEntries.push([reportAs, 'oversize']);
    } else {
      admitted.push(file);
    }
  }
  return {
    files: admitted,
    skippedPaths: [...skipped].sort(),
    skippedReasons: Object.fromEntries(reasonEntries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
  };
}

export interface ApplyStructuralSecretGateInput {
  readonly repositoryRoot: string;
  readonly files: readonly string[];
  /**
   * Verdict reuse by content hash + policy fingerprint (#137). Absent: a fresh
   * per-call cache, so duplicate contents within one scan still classify once;
   * a long-lived caller (the provider) supplies its own to reuse across scans.
   */
  readonly classificationCache?: SecretClassificationCache;
  /**
   * Path-scoped false-positive suppressions (#137): exact repo-relative path + kinds.
   * Applied after classification (and cache lookup), so reuse and suppression compose:
   * the cache stores the raw verdict, suppression is per-path.
   */
  readonly secretSuppressions?: readonly SecretSuppression[];
}

export interface StructuralSecretGateResult {
  readonly files: readonly string[];
  /** Files left out because they carry secret material, code-unit sorted. */
  readonly skippedPaths: readonly string[];
  /** The same paths, each with the reason this gate can give. */
  readonly skippedReasons: Readonly<Record<string, StructuralSkipReason>>;
}

/**
 * Splits the admitted files by secret classification before extraction or the index handoff
 * sees their contents.
 *
 * Runs after the size gate, so every read here is already bounded by
 * `MAX_STRUCTURAL_FILE_BYTES`. A file that cannot be read, decoded as UTF-8, or named
 * repo-relatively is admitted: the extractor refuses it with a real message, and turning that
 * refusal into a silent skip here would hide a broken tree behind a coverage report — the same
 * rule the size gate follows. A secret-bearing file is not a refusal, though: it is a skip with
 * the `secret-bearing` reason, exactly like an oversize file, so the generation reports it in
 * coverage without ever storing or fingerprinting its contents.
 */
export async function applyStructuralSecretGate(
  input: ApplyStructuralSecretGateInput,
): Promise<StructuralSecretGateResult> {
  const realRoot = await realpath(input.repositoryRoot).catch(() => undefined);
  const admitted: string[] = [];
  const skipped = new Set<string>();
  const reasonEntries: [string, StructuralSkipReason][] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const classifications = input.classificationCache ?? new SecretClassificationCache();
  for (const file of input.files) {
    const reportAs = reportableSkipPath(input.repositoryRoot, file);
    const resolved = path.resolve(input.repositoryRoot, file);
    const real = realRoot === undefined ? undefined : await realpath(resolved).catch(() => undefined);
    const inside = real !== undefined && realRoot !== undefined && (real === realRoot || real.startsWith(`${realRoot}${path.sep}`));
    // Bounded read, claimed or not: only a regular file at or under the size ceiling is opened.
    // Anything else (oversize, non-regular, unstatable) is admitted for extraction to answer,
    // which keeps this gate's reads bounded even when it is called without the size gate first.
    const stats = inside && real !== undefined ? await stat(real).catch(() => undefined) : undefined;
    let contents: string | undefined;
    if (stats !== undefined && stats.isFile() && stats.size <= MAX_STRUCTURAL_FILE_BYTES && real !== undefined) {
      contents = await readFile(real).then((bytes) => decoder.decode(bytes)).catch(() => undefined);
    }
    if (contents !== undefined && reportAs !== undefined
      && suppressSecretKinds(classifications.classify(contents), reportAs, input.secretSuppressions).classification === 'secret-bearing') {
      skipped.add(reportAs);
      reasonEntries.push([reportAs, 'secret-bearing']);
    } else {
      admitted.push(file);
    }
  }
  return {
    files: admitted,
    skippedPaths: [...skipped].sort(),
    skippedReasons: Object.fromEntries(reasonEntries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
  };
}

export interface BuildStructuralGenerationInput {
  readonly store: StructuralRecordStore;
  readonly identity: CanonicalSourceIdentity;
  /** Repository root the repo-relative `files` are read from. */
  readonly repositoryRoot: string;
  /** Repo-relative paths; the caller owns discovery and ordering. */
  readonly files: readonly string[];
  /**
   * The files discovery left out, so the stored generation can report coverage.
   *
   * Omitted means "not discovered here" — the store keeps that distinct from `[]`,
   * which is the recorded answer that nothing was skipped.
   */
  readonly skippedPaths?: readonly string[];
  /** Why each skipped path was skipped; keys must be a subset of the merged skip list. */
  readonly skippedReasons?: Readonly<Record<string, StructuralSkipReason>>;
  /** Path-scoped secret suppressions (#137), applied by the secret gate; absent means none. */
  readonly secretSuppressions?: readonly SecretSuppression[];
  /**
   * Checked between files and again before the store write. A cancelled generation is
   * never written, so a refresh can be abandoned without leaving partial evidence.
   */
  readonly signal?: AbortSignal;
}

/**
 * The reasons that explain a path this generation actually skipped.
 *
 * Merged from the caller's discovery report and this gate's own answer, then filtered against
 * the merged skip list: the store refuses a reason for a file that was indexed, so a stale
 * caller map must not reach it. The filter is a `Set` lookup rather than `Array.includes`
 * because the skip list is tree-sized, not answer-sized.
 *
 * `undefined` means the caller recorded nothing at all; a recorded empty map stays an empty
 * object, because "recorded, no reason this build can name" is a different claim from
 * "not recorded".
 */
function skipReasonsFor(
  callerReasons: Readonly<Record<string, StructuralSkipReason>> | undefined,
  gateReasons: Readonly<Record<string, StructuralSkipReason>>,
  skipped: readonly string[],
): Record<string, StructuralSkipReason> | undefined {
  const allowed = new Set(skipped);
  const entries: [string, StructuralSkipReason][] = [];
  for (const [path, reason] of Object.entries({ ...(callerReasons ?? {}), ...gateReasons })) {
    if (allowed.has(path)) entries.push([path, reason]);
  }
  if (callerReasons === undefined && entries.length === 0) return undefined;
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries);
}

export async function buildStructuralGeneration(
  input: BuildStructuralGenerationInput,
): Promise<Result<StructuralGeneration>> {
  if (!Array.isArray(input.files)) {
    return err(appError('INVALID_INPUT', 'a structural generation needs a list of files'));
  }
  // An empty generation would state "this tree has no code" as evidence, and a stored
  // generation cannot be corrected in place: the store refuses a re-write, so the only fix
  // would be delete-and-reindex, under an id that already answered.
  if (input.files.length === 0) {
    return err(appError('INVALID_INPUT', 'a structural generation needs at least one file'));
  }
  for (const file of input.files) {
    if (typeof file !== 'string' || file.length === 0) {
      return err(appError('INVALID_INPUT', 'every structural generation path must be a non-empty string'));
    }
  }

  // Gate by size before extraction reads anything: a file too large to be worth reading is
  // a skip with a reason, not an allocation that scales with the tree.
  const gated = await applyStructuralSizeGate({ repositoryRoot: input.repositoryRoot, files: input.files });
  if (gated.files.length === 0) {
    // The refusal names both halves of what was left out, exactly like the success path:
    // an error that reported only the oversized files would hide the extension skips.
    const refusedSkips = [...new Set([...(input.skippedPaths ?? []), ...gated.skippedPaths])].sort();
    const refusedReasons = skipReasonsFor(input.skippedReasons, gated.skippedReasons, refusedSkips);
    return err(appError(
      'INVALID_INPUT',
      `structural generation refused: every admitted file is larger than ${MAX_STRUCTURAL_FILE_BYTES} bytes`,
      false,
      {
        files: [],
        skippedPaths: refusedSkips,
        ...(refusedReasons === undefined ? {} : { skippedReasons: refusedReasons }),
      },
    ));
  }

  // Gate by secret classification next, still before extraction: a secret-bearing file is a
  // skip with a reason, never stored evidence. A handoff derived from the stored records
  // therefore excludes it. The production provider fence (secretPathsAmong over the plan's
  // expected/tracked paths) classifies with the same classifier; this gate does not claim
  // that fence's work.
  const secretGated = await applyStructuralSecretGate({
    repositoryRoot: input.repositoryRoot,
    files: gated.files,
    ...(input.secretSuppressions === undefined ? {} : { secretSuppressions: input.secretSuppressions }),
  });
  if (secretGated.files.length === 0) {
    const refusedSkips = [...new Set([...(input.skippedPaths ?? []), ...gated.skippedPaths, ...secretGated.skippedPaths])].sort();
    const refusedReasons = skipReasonsFor(input.skippedReasons, { ...gated.skippedReasons, ...secretGated.skippedReasons }, refusedSkips);
    return err(appError(
      'INVALID_INPUT',
      'structural generation refused: every admitted file is secret-bearing',
      false,
      {
        files: [],
        skippedPaths: refusedSkips,
        ...(refusedReasons === undefined ? {} : { skippedReasons: refusedReasons }),
      },
    ));
  }

  const records = await extractStructuralRecords({
    repositoryRoot: input.repositoryRoot,
    identity: input.identity,
    files: secretGated.files,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!records.ok) return records;

  // Three sources of coverage now: what discovery left out by extension, what the size gate
  // left out, and what the secret gate left out. Omitted stays omitted — a caller that
  // reported nothing still reports nothing — but a gate skip must never be dropped, or the
  // generation would claim coverage it does not have.
  const skipped = [...new Set([...(input.skippedPaths ?? []), ...gated.skippedPaths, ...secretGated.skippedPaths])].sort();
  const reasons = skipReasonsFor(input.skippedReasons, { ...gated.skippedReasons, ...secretGated.skippedReasons }, skipped);
  // A recorded reason map needs a recorded skip list, even an empty one: the store refuses
  // reasons that explain nothing it can point at, so `{}` is paired with `[]` here.
  const coverage = skipped.length === 0 && input.skippedPaths === undefined && reasons === undefined
    ? {}
    : {
      skippedPaths: skipped,
      ...(reasons === undefined ? {} : { skippedReasons: reasons }),
    };

  // A cancel that lands while the last file is being parsed is still observed here:
  // writing after the caller gave up would hold the heavy lease for a generation
  // nobody is waiting for.
  if (input.signal?.aborted === true) {
    return err(appError(
      'PROCESS_TIMEOUT',
      `structural generation cancelled before storing ${records.value.length} records`,
      true,
      // `records.length` is the deduped file count the extractor actually walked, so this
      // refusal and the between-files one agree even when a caller spells one path twice.
      { indexedFiles: records.value.length, totalFiles: records.value.length },
    ));
  }
  return input.store.writeGeneration({
    identity: input.identity,
    records: records.value,
    ...coverage,
    // #137: stamp which classifier policy produced this generation's secret skips.
    secretPolicyFingerprint: secretClassificationPolicyFingerprint(),
  });
}

/** Lists repository files; injected so discovery is testable without a Git binary. */
export type StructuralFileLister = (repositoryRoot: string, traceId?: string) => Promise<Result<readonly string[]>>;

/**
 * What discovery kept and what it left out.
 *
 * A caller can only judge coverage if it sees both halves: "1041 files indexed" says
 * nothing about the 266 that were never candidates, and a tree whose code lives in an
 * extension this subsystem does not read would otherwise look fully covered.
 */
export interface StructuralDiscovery {
  /** Admitted source paths, deduplicated and code-unit sorted; a generation's `files`. */
  readonly files: readonly string[];
  /**
   * Paths the extension gate excluded, deduplicated and code-unit sorted.
   *
   * This list is one of two skip sources: `applyStructuralSizeGate` may add oversized files
   * after discovery. A path that is absolute, escapes the root, is unreadable, is not a
   * regular file or is not valid UTF-8 is still refused by `extractStructuralRecords` with
   * an error, never skipped — discovery only reads a list of names, so it cannot decide
   * those cases, and the size gate admits them for the same reason.
   */
  readonly skippedPaths: readonly string[];
  /** Why each skipped path was skipped: discovery can only answer "no source extension". */
  readonly skippedReasons: Readonly<Record<string, StructuralSkipReason>>;
}

export interface DiscoverStructuralFilesInput {
  readonly repositoryRoot: string;
  /** Defaults to `git ls-files -z --cached`. */
  readonly listFiles?: StructuralFileLister;
  /** Bounded W3C trace id for the spawned Git listing; malformed values propagate no traceparent. */
  readonly traceId?: string;
}

/**
 * The source files a generation should carry.
 *
 * `git ls-files --cached` is the authority: the index is what the canonical identity's
 * commit and tree describe, so re-implementing `.gitignore` for one subsystem is how two
 * answers to "which files exist" start.
 *
 * Uncommitted files are deliberately not evidence. A record written for a file that only
 * exists in one developer's worktree would be attributed to a commit that never carried
 * it, and a stored generation cannot be corrected in place. Commit the file, then index.
 *
 * An empty `files` list is an answer, not an error: a tree with no source files has no
 * structural evidence, and the composite `indexStructuralWorkspace` refuses to store
 * that as a generation. `skippedPaths` names the files the extension gate left out, so
 * "the tree is fully covered" and "the code is in a language this subsystem does not
 * read" do not look alike.
 */
export async function discoverStructuralFiles(
  input: DiscoverStructuralFilesInput,
): Promise<Result<StructuralDiscovery>> {
  const listed = await (input.listFiles ?? gitListedFiles)(input.repositoryRoot, input.traceId);
  if (!listed.ok) return listed;

  // A `Set` collapses one path reached twice, and the default `.sort()` is code-unit
  // order, which is the order every other query documents.
  const sources = new Set<string>();
  const skipped = new Set<string>();
  for (const file of listed.value) {
    if (typeof file !== 'string' || file.length === 0) continue;
    const target = STRUCTURAL_SOURCE_EXTENSION.test(file) ? sources : skipped;
    target.add(file);
  }
  return ok({
    files: [...sources].sort(),
    skippedPaths: [...skipped].sort(),
    skippedReasons: Object.fromEntries([...skipped].sort().map((file): [string, StructuralSkipReason] => [file, 'unsupported-extension'])),
  });
}

/** What the checkout says about itself: the commit it is on, its root, and whether it is clean. */
export interface StructuralWorktreeState {
  readonly head: string;
  readonly toplevel: string;
  readonly dirty: boolean;
}

/** Injected so the identity gate is testable without spawning Git. */
export type StructuralWorktreeReader = (repositoryRoot: string, traceId?: string) => Promise<Result<StructuralWorktreeState>>;

/** `files` is discovery's output here, so it is omitted from the input rather than ignored. */
export interface IndexStructuralWorkspaceInput extends Omit<BuildStructuralGenerationInput, 'files'> {
  readonly listFiles?: StructuralFileLister;
  /** Defaults to `git rev-parse HEAD`, `--show-toplevel`, `git status --porcelain`. */
  readonly readWorktree?: StructuralWorktreeReader;
  /** Bounded W3C trace id for spawned Git probes and discovery; malformed values propagate no traceparent. */
  readonly traceId?: string;
}

/** Discovery plus the generation it produced, so the caller can see what was left out. */
export interface IndexedStructuralWorkspace {
  readonly generation: StructuralGeneration;
  readonly discovery: StructuralDiscovery;
}

/**
 * Discovery plus extraction for a whole checkout: the path a caller usually wants.
 *
 * Three refusals make the stored generation attributable to its identity:
 *
 * - the worktree must be clean, because extraction fingerprints bytes on disk and
 *   uncommitted content would be evidence for a tree that never existed;
 * - `HEAD` must be the identity's commit, because a clean checkout of a different
 *   commit would store those bytes under the wrong id;
 * - the root must be the worktree toplevel, because indexing a subdirectory would
 *   record subdirectory-relative paths as if they were repository-relative.
 *
 * `identity.tree_oid` is not checked here. It is a content-tree hash over the resolver's
 * manifest entries, not Git's tree object, so recomputing it would mean re-hashing every
 * file in the workspace that the canonical resolver already hashed. A clean worktree at
 * the identity commit makes the on-disk bytes that commit's content; the tree claim is
 * the resolver's to keep.
 */
export async function indexStructuralWorkspace(
  input: IndexStructuralWorkspaceInput,
): Promise<Result<IndexedStructuralWorkspace>> {
  const worktree = await (input.readWorktree ?? gitWorktreeState)(input.repositoryRoot, input.traceId);
  if (!worktree.ok) return worktree;
  if (worktree.value.dirty) {
    return err(appError(
      'INVALID_INPUT',
      'structural indexing needs a clean worktree: uncommitted changes cannot be attributed to the identity',
    ));
  }
  if (worktree.value.head !== input.identity.commit_sha) {
    return err(appError(
      'INVALID_INPUT',
      `structural indexing refused: worktree HEAD ${worktree.value.head} is not the identity commit ${input.identity.commit_sha}`,
    ));
  }
  const root = await realpath(input.repositoryRoot).catch(() => undefined);
  if (root === undefined || root !== worktree.value.toplevel) {
    return err(appError(
      'INVALID_INPUT',
      'structural indexing needs the worktree toplevel as repositoryRoot',
    ));
  }

  const discovered = await discoverStructuralFiles({
    repositoryRoot: input.repositoryRoot,
    ...(input.listFiles === undefined ? {} : { listFiles: input.listFiles }),
    ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
  });
  if (!discovered.ok) return discovered;
  if (discovered.value.files.length === 0) {
    // The refusal carries the same shape as a successful discovery in `details`, so the
    // skipped paths survive the path that stores nothing: a tree whose code is only in
    // an extension this subsystem does not read must not read as a tree with no code.
    const skipped = discovered.value.skippedPaths.length;
    const cause = skipped === 0
      ? ''
      : ` (${skipped} ${skipped === 1 ? 'file' : 'files'} skipped for having no source extension)`;
    return err(appError(
      'INVALID_INPUT',
      `structural discovery found no source files under the repository root${cause}`,
      false,
      { files: [], skippedPaths: discovered.value.skippedPaths, skippedReasons: discovered.value.skippedReasons },
    ));
  }
  const built = await buildStructuralGeneration({
    ...input,
    files: discovered.value.files,
    skippedPaths: discovered.value.skippedPaths,
    skippedReasons: discovered.value.skippedReasons,
  });
  if (!built.ok) return built;
  return ok({ generation: built.value, discovery: discovered.value });
}

function gitSpawnEnvironment(traceId: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'TRACEPARENT') delete env[key];
  }
  if (isTraceId(traceId)) {
    env.TRACEPARENT = formatTraceparent(traceId, createTraceSpanId());
  }
  return env;
}

async function gitWorktreeState(repositoryRoot: string, traceId?: string): Promise<Result<StructuralWorktreeState>> {
  const head = await gitText(repositoryRoot, ['rev-parse', 'HEAD'], traceId);
  if (!head.ok) return head;
  const toplevel = await gitText(repositoryRoot, ['rev-parse', '--show-toplevel'], traceId);
  if (!toplevel.ok) return toplevel;
  const status = await gitText(repositoryRoot, ['status', '--porcelain', '--ignore-submodules'], traceId);
  if (!status.ok) return status;
  const resolvedRoot = await realpath(toplevel.value).catch(() => toplevel.value);
  return ok({ head: head.value, toplevel: resolvedRoot, dirty: status.value.trim().length > 0 });
}

function gitText(repositoryRoot: string, args: readonly string[], traceId?: string): Promise<Result<string>> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...args],
      { cwd: repositoryRoot, maxBuffer: 8 * 1024 * 1024, timeout: 30_000, env: gitSpawnEnvironment(traceId) },
      (error, stdout) => {
        if (error !== null) {
          resolve(err(appError('INVALID_INPUT', `structural indexing refused ${repositoryRoot}: ${error.message}`)));
          return;
        }
        resolve(ok(stdout.trim()));
      },
    );
  });
}

/** Hard ceiling for one streamed `git ls-files -z` listing; beyond it discovery refuses. */
export const MAX_GIT_LIST_BYTES = 64 * 1024 * 1024;

/**
 * Streams a NUL-separated `git ls-files` listing instead of buffering it through
 * `execFile`'s `maxBuffer`: an 8 MiB buffer made discovery refuse outright on large
 * trees (100k+ paths), which silently emptied the secret-candidate net that rides
 * this listing. Streaming keeps memory proportional to the listing itself, bounded
 * by `maxBytes`; exceeding the cap or the timeout refuses discovery explicitly.
 */
export function gitListFilesZ(
  repositoryRoot: string,
  args: readonly string[],
  maxBytes: number = MAX_GIT_LIST_BYTES,
  traceId?: string,
): Promise<Result<readonly string[]>> {
  return new Promise((resolve) => {
    const child = spawn('git', [...args], { cwd: repositoryRoot, env: gitSpawnEnvironment(traceId) });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (answer: Result<readonly string[]>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(err(appError('INVALID_INPUT', `git ls-files timed out at ${repositoryRoot}`)));
    }, 30_000);
    // Drain stderr so a chatty git cannot block on a full pipe, but keep a bounded
    // head for the refusal message — the exit code alone hid why git refused.
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= 4096) return;
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        child.kill();
        finish(err(appError('INVALID_INPUT', `git ls-files listing exceeded ${maxBytes} bytes at ${repositoryRoot}`)));
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', (error) => finish(err(appError('INVALID_INPUT', `git ls-files refused ${repositoryRoot}: ${error.message}`))));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 512);
        finish(err(appError('INVALID_INPUT', `git ls-files refused ${repositoryRoot}: exited with code ${code ?? 'unknown'}${detail.length > 0 ? `: ${detail}` : ''}`)));
        return;
      }
      finish(ok(Buffer.concat(chunks).toString('utf8').split('\0').filter((file) => file.length > 0)));
    });
  });
}

function gitListedFiles(repositoryRoot: string, traceId?: string): Promise<Result<readonly string[]>> {
  return gitListFilesZ(repositoryRoot, ['ls-files', '-z', '--cached'], MAX_GIT_LIST_BYTES, traceId);
}
