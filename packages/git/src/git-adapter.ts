import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  appError,
  err,
  fingerprintPublishCredentialHosts,
  isPublishCredentialAuthorization,
  normalizePublishCredentialPushHost,
  ok,
  PUBLISH_CREDENTIAL_DESCRIPTOR_FD_ENV,
  PUBLISH_CREDENTIAL_HELPER_NAME,
  PUBLISH_CREDENTIAL_LEASE_ID_ENV,
  serializePublishCredentialDescriptorAnswer,
  type AppError,
  type PublishCredentialAuthorization,
  type PublishCredentialMaterial,
  type Result,
} from '@unified-mpc/domain';
import { DirectGitRunner, type GitRunOptions, type GitRunResult, type GitRunner } from './git-runner.js';
import { parsePorcelainStatus, type GitStatusEntry } from './parsers/status-parser.js';

export interface GitStatusResult {
  readonly entries: readonly GitStatusEntry[];
}

export interface GitWorkspaceSnapshot {
  readonly repositoryIdentity: string;
  readonly gitCommonDirIdentity: string;
  /** Device/inode marker complements path-based identity when a repository is replaced at the same path. */
  readonly gitCommonDirFilesystemIdentity?: string;
  readonly worktreeIdentity: string;
  readonly branch: string | null;
  readonly head: string;
  readonly statusEntries: readonly GitStatusEntry[];
  readonly stagedFingerprint: string;
  readonly dirtyFingerprint: string;
  readonly baseRef?: string;
  readonly resolvedBaseRef?: string;
  readonly baseSha?: string;
  readonly mergeBaseSha?: string;
  readonly remoteGoalRef?: string;
  readonly resolvedRemoteGoalRef?: string;
  readonly remoteGoalSha?: string;
}

export interface GitWorkspaceSnapshotOptions {
  readonly baseRef?: string;
  readonly resolvedBaseRef?: string;
  readonly remoteGoalRef?: string;
  readonly resolvedRemoteGoalRef?: string;
  readonly excludedPathSegments?: readonly string[];
}

export interface GitDiffRequest {
  readonly path?: string;
  readonly staged?: boolean;
  readonly maxBytes?: number;
}

export interface GitDiffResult {
  readonly patch: string;
  readonly truncated: boolean;
}

export interface GitLogRequest {
  readonly maxCommits?: number;
  readonly maxBytes?: number;
}

export interface GitLogEntry {
  readonly hash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

export interface GitLogResult {
  readonly entries: readonly GitLogEntry[];
  readonly truncated: boolean;
}

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitGuardedRebaseRequest {
  readonly expectedBranch: string;
  readonly oldHead: string;
  readonly oldBaseSha: string;
  readonly newBaseSha: string;
  readonly recoveryRef: string;
}

export type GitGuardedRebaseResult =
  | { readonly status: 'completed'; readonly newHead: string }
  | {
      readonly status: 'conflict' | 'failed';
      readonly conflictedPaths: readonly string[];
      readonly abortSucceeded: boolean;
      readonly headAfterAbort?: string;
      readonly cleanAfterAbort?: boolean;
      readonly reason?: string;
    };

/** Runtime half of a publish preflight: why a push would fail even when policy allows it. */
export interface GitPublishRuntimeStatus {
  readonly ready: boolean;
  readonly reason?: string;
  readonly key?: string;
}

export interface GitPublishPreflight {
  readonly remote: string;
  readonly branch: string;
  readonly head: string;
  readonly defaultBranches: readonly string[];
  readonly protectedBranch: boolean;
  /** Sanitized transport targets: scheme and host only, never userinfo or path. */
  readonly targets: readonly string[];
  /** Current remote head of the publish branch, or null when it does not exist yet. Absent when the runtime is blocked and no remote contact was made. */
  readonly remoteBranchSha?: string | null;
  readonly runtime: GitPublishRuntimeStatus;
  readonly approval: 'missing';
}

/**
 * One host-built publish invocation: no argv, tag, delete or `--all` exists
 * here, and the only force form is the receipt-bound lease below.
 */
export interface GitPublishRequest {
  readonly remote: string;
  readonly branch: string;
  readonly expectedSha: string;
  /**
   * Force-with-lease expectation (#297): the exact remote branch head this
   * publish may rewrite from, taken by the caller only from the spent
   * receipt. The adapter re-reads the remote head immediately before
   * spawning and refuses with `publish-target-changed` on any mismatch, then
   * pushes with `--force-with-lease=<ref>:<expectedRemoteSha>`. Absent means
   * the ordinary fast-forward publish; plain force is never expressible.
   */
  readonly expectedRemoteSha?: string;
}

export interface GitPublishResult {
  readonly remote: string;
  readonly branch: string;
  readonly sha: string;
  /** Sanitized transport targets: scheme and host only, never userinfo or path. */
  readonly targets: readonly string[];
}

/**
 * Authentication-shaped failures are reported with a stable reason instead of
 * the raw stderr, which may carry a URL, helper path or token.
 */
const PUBLISH_AUTH_FAILURE = /authentication failed|permission denied|could not read username|terminal prompts disabled|\b401\b|\b403\b/i;

const MAX_GIT_ARGS = 128;
const MAX_GIT_ARG_LENGTH = 32_768;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const MAX_GIT_TIMEOUT_MS = 300_000;
const MAX_WORKSPACE_STATUS_BYTES = 1024 * 1024;
const MAX_WORKSPACE_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 256;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 4 * 1024 * 1024;
const DEFAULT_GENERATED_SEGMENTS = ['.cache', '.next', '.turbo', 'coverage', 'dist', 'node_modules', 'vendor'];

/**
 * Where the running server believes it lives (#297 §2). Only a promoted release
 * may install the helper: in a canonical checkout the deployment root is the
 * agent-writable development tree, so a helper file there could be rewritten and
 * would still pass an ownership and mode check.
 */
export interface GitPublishCredentialDeployment {
  readonly root: string | null;
  readonly promoted: boolean;
}

export interface GitAdapterOptions {
  /**
   * Resolves the running deployment. Omitted means "cannot prove a release", so
   * every credential-scoped invocation fails closed.
   */
  readonly resolvePublishCredentialDeployment?: () => Promise<GitPublishCredentialDeployment>;
  /** Test seam for the lease-expiry clock. */
  readonly now?: () => number;
}

/** A credential-scoped invocation: the material the helper answers from. */
export interface GitPublishCredentialSpawn {
  /** The receipt this spawn consumed; the guard matches it against the nonce. */
  readonly approvalId: string;
  readonly material: PublishCredentialMaterial;
}

/** Options for the push itself; `credential` activates the host helper. */
export interface GitPublishOptions {
  readonly signal?: AbortSignal | undefined;
  readonly credential?: GitPublishCredentialSpawn | undefined;
  readonly traceId?: string | undefined;
}

/** Options for the pre-approval diagnostic read. */
export interface GitPublishPreflightOptions {
  readonly signal?: AbortSignal | undefined;
  /** The live lease the diagnostic `ls-remote` answers from, if one exists. */
  readonly credential?: GitPublishCredentialSpawn | undefined;
  readonly traceId?: string | undefined;
}

/** The exact invocation a caller is about to spawn, plus its host authorization. */
export interface GitPushSafetyOptions {
  readonly signal?: AbortSignal | undefined;
  readonly traceId?: string | undefined;
  /** The complete argv, including the helper assignments when scoped. */
  readonly argv?: readonly string[] | undefined;
  /** Minted by this adapter for the spawn in progress; never a caller value. */
  readonly authorization?: PublishCredentialAuthorization | undefined;
}

interface CredentialScopedInvocation {
  readonly helperPath: string;
  readonly runOptions: Pick<GitRunOptions, 'env' | 'descriptor'>;
  readonly authorization: PublishCredentialAuthorization;
}

interface PublishCredentialAuthorizationEntry {
  readonly approvalId: string;
  readonly leaseId: string;
  readonly kind: 'publish' | 'verify';
  /** A publish nonce spawns exactly once. */
  readonly consumed: boolean;
}

export class GitAdapter {
  /**
   * One-shot authorizations minted by this adapter for the publish spawn that is
   * running now. The nonce is never accepted from a caller, a tool argument or
   * the environment, and it dies with the spawn.
   */
  private readonly publishAuthorizations = new Map<string, PublishCredentialAuthorizationEntry>();

  public constructor(
    private readonly runner: GitRunner = new DirectGitRunner(),
    private readonly options: GitAdapterOptions = {},
  ) {}

  public async observeWorkspace(
    cwd: string,
    options: GitWorkspaceSnapshotOptions = {},
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<GitWorkspaceSnapshot>> {
    const rootResult = await this.runner.run(['rev-parse', '--show-toplevel'], cwd, this.signalOptions(signal, traceId));
    const rootError = this.mapError(rootResult);
    if (rootError !== null) return rootError;
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(rootResult.stdout.trim());
    } catch {
      return err(appError('GIT_NOT_REPOSITORY', 'Git worktree root could not be resolved'));
    }

    const commonResult = await this.runner.run(['rev-parse', '--git-common-dir'], cwd, this.signalOptions(signal, traceId));
    const commonError = this.mapError(commonResult);
    if (commonError !== null) return commonError;
    let commonDirectory: string;
    try {
      commonDirectory = await realpath(path.resolve(workspaceRoot, commonResult.stdout.trim()));
    } catch {
      return err(appError('INTERNAL_ERROR', 'Git common directory could not be resolved', true));
    }

    // Path hashes alone cannot detect a replaced repository mounted at the
    // same canonical directory. Capture the underlying directory's device/inode
    // when issuing source evidence, without making this a stable cross-host ID.
    let gitCommonDirFilesystemIdentity: string;
    try {
      const gitDirectory = await stat(commonDirectory, { bigint: true });
      if (!gitDirectory.isDirectory() || gitDirectory.ino <= 0n) {
        return err(appError('CONFLICT', 'Git common directory has no stable local filesystem identity'));
      }
      gitCommonDirFilesystemIdentity = sha256(`${gitDirectory.dev}:${gitDirectory.ino}`);
    } catch {
      return err(appError('CONFLICT', 'Git common directory filesystem identity is unavailable'));
    }

    const headResult = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const headError = this.mapError(headResult);
    if (headError !== null) return headError;
    const head = headResult.stdout.trim().toLowerCase();
    if (!isCommitSha(head)) return err(appError('INTERNAL_ERROR', 'Git HEAD did not resolve to a commit', true));

    const branchResult = await this.runner.run(['branch', '--show-current'], cwd, this.signalOptions(signal, traceId));
    const branchError = this.mapError(branchResult);
    if (branchError !== null) return branchError;
    const branch = branchResult.stdout.trim() || null;

    const statusResult = await this.runner.run(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, this.signalOptions(signal, traceId),
    );
    const statusError = this.mapError(statusResult);
    if (statusError !== null) return statusError;
    if (Buffer.byteLength(statusResult.stdout, 'utf8') > MAX_WORKSPACE_STATUS_BYTES) {
      return err(appError('INVALID_INPUT', 'Git workspace status exceeds the admission scan limit'));
    }
    const customExcluded = options.excludedPathSegments ?? [];
    if (customExcluded.length > 64 || customExcluded.some((segment) => segment.length > 128
      || segment === '.' || segment === '..' || !/^[A-Za-z0-9._-]+$/.test(segment))) {
      return err(appError('INVALID_INPUT', 'Generated-path exclusions must be plain path segments'));
    }
    const excluded = new Set([...DEFAULT_GENERATED_SEGMENTS, ...customExcluded]);
    const entries = parsePorcelainStatus(statusResult.stdout).filter((entry) => !isExcludedPath(entry.path, excluded));
    if (entries.filter((entry) => entry.kind === 'untracked').length > MAX_UNTRACKED_FILES) {
      return err(appError('INVALID_INPUT', 'Git workspace has too many untracked files for admission'));
    }

    const diffPathspecs = [...excluded].flatMap((segment) => [
      `:(exclude,glob)${segment}/**`,
      `:(exclude,glob)**/${segment}/**`,
    ]);
    const stagedResult = await this.runner.run(
      ['diff', '--cached', '--binary', '--no-ext-diff', '--', '.', ...diffPathspecs], cwd, this.signalOptions(signal, traceId),
    );
    const stagedError = this.mapError(stagedResult);
    if (stagedError !== null) return stagedError;
    const unstagedResult = await this.runner.run(
      ['diff', '--binary', '--no-ext-diff', '--', '.', ...diffPathspecs], cwd, this.signalOptions(signal, traceId),
    );
    const unstagedError = this.mapError(unstagedResult);
    if (unstagedError !== null) return unstagedError;
    if (Buffer.byteLength(stagedResult.stdout, 'utf8') > MAX_WORKSPACE_DIFF_BYTES
      || Buffer.byteLength(unstagedResult.stdout, 'utf8') > MAX_WORKSPACE_DIFF_BYTES) {
      return err(appError('INVALID_INPUT', 'Git workspace diff exceeds the admission scan limit'));
    }

    const stagedFingerprint = sha256(stagedResult.stdout);
    const dirtyHash = createHash('sha256');
    dirtyHash.update(statusEntriesFingerprint(entries));
    dirtyHash.update(stagedResult.stdout);
    dirtyHash.update(unstagedResult.stdout);
    let untrackedBytes = 0;
    for (const entry of entries) {
      if (entry.kind !== 'untracked') continue;
      const filePath = path.resolve(workspaceRoot, entry.path);
      const relativePath = path.relative(workspaceRoot, filePath);
      if (escapesRoot(relativePath)) {
        return err(appError('PERMISSION_DENIED', 'Untracked admission path escapes the Git worktree'));
      }
      try {
        const before = await lstat(filePath);
        if (!before.isFile() || before.size > MAX_UNTRACKED_FILE_BYTES) {
          return err(appError('INVALID_INPUT', 'Untracked admission path is not a bounded regular file'));
        }
        const actualPath = await realpath(filePath);
        const actualRelative = path.relative(workspaceRoot, actualPath);
        if (escapesRoot(actualRelative)) {
          return err(appError('PERMISSION_DENIED', 'Untracked admission path resolves outside the Git worktree'));
        }
        untrackedBytes += before.size;
        if (untrackedBytes > MAX_UNTRACKED_TOTAL_BYTES) {
          return err(appError('INVALID_INPUT', 'Untracked admission content exceeds the scan limit'));
        }
        const contents = await readFile(actualPath);
        const after = await lstat(filePath);
        if (contents.byteLength !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          return err(appError('CONFLICT', 'Untracked workspace state changed during admission scan'));
        }
        dirtyHash.update(relativePath.replaceAll(path.sep, '/'));
        dirtyHash.update('\0');
        dirtyHash.update(contents);
        dirtyHash.update('\0');
      } catch {
        return err(appError('INTERNAL_ERROR', 'Untracked workspace state could not be fingerprinted', true));
      }
    }

    const baseRef = options.resolvedBaseRef ?? options.baseRef;
    const base = baseRef === undefined ? undefined : await this.resolveAdmissionRef(cwd, baseRef, signal, traceId);
    if (base !== undefined && !base.ok) return base;
    const mergeBase = base === undefined ? undefined : await this.runner.run(['merge-base', head, baseRef!], cwd, this.signalOptions(signal, traceId));
    if (mergeBase !== undefined) {
      const mergeError = this.mapError(mergeBase);
      if (mergeError !== null) return mergeError;
    }
    const remoteGoalRef = options.resolvedRemoteGoalRef ?? options.remoteGoalRef;
    const remoteGoal = remoteGoalRef === undefined ? undefined : await this.resolveAdmissionRef(cwd, remoteGoalRef, signal, traceId);
    if (remoteGoal !== undefined && !remoteGoal.ok) return remoteGoal;

    const currentHead = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const currentBranch = await this.runner.run(['branch', '--show-current'], cwd, this.signalOptions(signal, traceId));
    const currentStatus = await this.runner.run(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, this.signalOptions(signal, traceId),
    );
    const currentHeadError = this.mapError(currentHead);
    if (currentHeadError !== null) return currentHeadError;
    const currentBranchError = this.mapError(currentBranch);
    if (currentBranchError !== null) return currentBranchError;
    const currentStatusError = this.mapError(currentStatus);
    if (currentStatusError !== null) return currentStatusError;
    if (Buffer.byteLength(currentStatus.stdout, 'utf8') > MAX_WORKSPACE_STATUS_BYTES) {
      return err(appError('CONFLICT', 'Git workspace changed during admission scan'));
    }
    const currentEntries = parsePorcelainStatus(currentStatus.stdout).filter((entry) => !isExcludedPath(entry.path, excluded));
    const currentBase = baseRef === undefined ? undefined : await this.resolveAdmissionRef(cwd, baseRef, signal, traceId);
    if (currentBase !== undefined && !currentBase.ok) return currentBase;
    const currentRemoteGoal = remoteGoalRef === undefined ? undefined : await this.resolveAdmissionRef(cwd, remoteGoalRef, signal, traceId);
    if (currentRemoteGoal !== undefined && !currentRemoteGoal.ok) return currentRemoteGoal;
    if (currentHead.stdout.trim().toLowerCase() !== head
      || (currentBranch.stdout.trim() || null) !== branch
      || statusEntriesFingerprint(currentEntries) !== statusEntriesFingerprint(entries)
      || (currentBase !== undefined && base?.ok === true && currentBase.value !== base.value)
      || (currentRemoteGoal !== undefined && remoteGoal?.ok === true && currentRemoteGoal.value !== remoteGoal.value)) {
      return err(appError('CONFLICT', 'Git workspace changed during admission scan'));
    }
    const mergeBaseSha = mergeBase?.stdout.trim().toLowerCase();
    if (mergeBaseSha !== undefined && !isCommitSha(mergeBaseSha)) {
      return err(appError('INTERNAL_ERROR', 'Git merge base did not resolve to a commit', true));
    }

    return ok({
      repositoryIdentity: sha256(commonDirectory),
      gitCommonDirIdentity: sha256(commonDirectory),
      gitCommonDirFilesystemIdentity,
      worktreeIdentity: sha256(workspaceRoot),
      branch,
      head,
      statusEntries: entries,
      stagedFingerprint,
      dirtyFingerprint: dirtyHash.digest('hex'),
      ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
      ...(baseRef === undefined ? {} : { resolvedBaseRef: baseRef, baseSha: base!.value }),
      ...(mergeBaseSha === undefined ? {} : { mergeBaseSha }),
      ...(options.remoteGoalRef === undefined ? {} : { remoteGoalRef: options.remoteGoalRef }),
      ...(remoteGoalRef === undefined ? {} : { resolvedRemoteGoalRef: remoteGoalRef, remoteGoalSha: remoteGoal!.value }),
    });
  }

  private async resolveAdmissionRef(cwd: string, ref: string, signal?: AbortSignal, traceId?: string): Promise<Result<string>> {
    // Goal Workspaces forked from an existing feature branch pin their exact
    // committed SHA instead of a moving named ref. Accept only a full commit
    // object ID (never a rev expression or abbreviated SHA), then verify that
    // it resolves to a real commit below just as named admission refs do.
    const pinnedCommit = isCommitSha(ref);
    if (!pinnedCommit && (!/^refs\/(?:heads|unified-mpc\/admission)\/[A-Za-z0-9._/-]+$/.test(ref)
      || ref.includes('..') || ref.includes('//') || ref.endsWith('/'))) {
      return err(appError('INVALID_INPUT', 'Git admission ref is invalid'));
    }
    const result = await this.runner.run(['rev-parse', '--verify', `${ref}^{commit}`], cwd, this.signalOptions(signal, traceId));
    const error = this.mapError(result);
    if (error !== null) return error;
    const sha = result.stdout.trim().toLowerCase();
    return isCommitSha(sha) ? ok(sha) : err(appError('INTERNAL_ERROR', 'Git admission ref did not resolve to a commit', true));
  }

  public async refreshRemoteRef(
    cwd: string,
    remote: string,
    sourceRef: string,
    destinationRef: string,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<string>> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(remote)
      || !sourceRef.startsWith('refs/heads/')
      || !destinationRef.startsWith('refs/unified-mpc/admission/')
      || sourceRef.includes('..') || destinationRef.includes('..')
      || sourceRef.includes('//') || destinationRef.includes('//')
      || sourceRef.endsWith('/') || destinationRef.endsWith('/')) {
      return err(appError('INVALID_INPUT', 'Git admission ref is invalid'));
    }
    for (const ref of [sourceRef, destinationRef]) {
      const validRef = await this.runner.run(['check-ref-format', ref], cwd, this.signalOptions(signal, traceId));
      if (validRef.exitCode !== 0) return err(appError('INVALID_INPUT', 'Git admission ref is invalid'));
    }

    const fetch = await this.runner.run(
      ['fetch', '--no-tags', '--no-write-fetch-head', remote, `+${sourceRef}:${destinationRef}`],
      cwd,
      this.signalOptions(signal, traceId),
    );
    const fetchError = this.mapError(fetch);
    if (fetchError !== null) return fetchError;

    const resolved = await this.runner.run(['rev-parse', '--verify', `${destinationRef}^{commit}`], cwd, this.signalOptions(signal, traceId));
    const resolveError = this.mapError(resolved);
    if (resolveError !== null) return resolveError;
    const sha = resolved.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) {
      return err(appError('INTERNAL_ERROR', 'Git admission ref did not resolve to a commit', true));
    }
    return ok(sha.toLowerCase());
  }

  public async remoteBranchSha(
    cwd: string,
    remote: string,
    branchName: string,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<string | null>> {
    return this.readRemoteBranchSha(cwd, remote, branchName, {
      signal,
      ...(traceId === undefined ? {} : { traceId }),
    });
  }

  /**
   * The post-push read (#297 §2). With a credential it installs the same helper
   * scope as the push and is allowed only by the `verify` authorization tied to
   * the nonce of the publish spawn that just exited.
   */
  private async readRemoteBranchSha(
    cwd: string,
    remote: string,
    branchName: string,
    options: { readonly signal?: AbortSignal | undefined; readonly credential?: GitPublishCredentialSpawn | undefined; readonly spendNonce?: string | undefined; readonly traceId?: string | undefined },
  ): Promise<Result<string | null>> {
    const signal = options.signal;
    const traceId = options.traceId;
    if (!isValidRemoteName(remote)
      || branchName.length === 0 || branchName.length > 1024
      || branchName.includes('..') || branchName.includes('//') || branchName.endsWith('/')) {
      return err(appError('INVALID_INPUT', 'Git remote branch is invalid'));
    }
    const ref = `refs/heads/${branchName}`;
    const validRef = await this.runner.run(['check-ref-format', ref], cwd, this.signalOptions(signal, traceId));
    if (validRef.exitCode !== 0) return err(appError('INVALID_INPUT', 'Git remote branch is invalid'));

    let scoped: CredentialScopedInvocation | undefined;
    if (options.credential !== undefined) {
      const helper = await this.resolveCredentialHelperPath();
      if (!helper.ok) return helper;
      const spendNonce = options.spendNonce;
      if (spendNonce === undefined) return err(credentialUnavailable());
      scoped = {
        helperPath: helper.value,
        runOptions: credentialRunOptions(options.credential.material),
        authorization: {
          kind: 'verify',
          lease: options.credential.material.lease,
          approvalId: options.credential.approvalId,
          spendNonce,
        },
      };
    }

    const safety = await this.validatePushSafety(cwd, remote, {
      signal,
      ...(traceId === undefined ? {} : { traceId }),
      ...(scoped === undefined ? {} : {
        argv: [...credentialHelperArgv(scoped.helperPath), 'ls-remote', '--heads', remote, ref],
        authorization: scoped.authorization,
      }),
    });
    if (!safety.ok) return safety;

    return this.lsRemoteBranchSha(cwd, remote, branchName, scoped, signal, traceId);
  }

  /**
   * Current remote head of one branch across every resolved push target, or
   * null when the branch does not exist remotely. Push-safety validation is
   * the caller's job: the post-push verify validates before calling, and the
   * publish/preflight flows validate their guard before any scoped read.
   */
  private async lsRemoteBranchSha(
    cwd: string,
    remote: string,
    branchName: string,
    scoped: CredentialScopedInvocation | undefined,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<string | null>> {
    const ref = `refs/heads/${branchName}`;
    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', remote], cwd, this.signalOptions(signal, traceId));
    const pushUrlError = this.mapError(pushUrls);
    if (pushUrlError !== null) return pushUrlError;
    const targets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (targets.length === 0) return err(appError('CONFLICT', 'Git publication remote could not be resolved', true));

    let observed: string | null = null;
    for (const target of targets) {
      if (!isSupportedRemoteTarget(target)) {
        return err(appError('PERMISSION_DENIED', 'Git publication remote uses an unsupported transport'));
      }
      const argv = scoped === undefined
        ? ['ls-remote', '--heads', target, ref]
        : [...credentialHelperArgv(scoped.helperPath), 'ls-remote', '--heads', target, ref];
      const remoteBranch = await this.runner.run(argv, cwd, scoped === undefined
        ? this.signalOptions(signal, traceId)
        : { ...this.signalOptions(signal, traceId), ...scoped.runOptions });
      const remoteError = this.mapError(remoteBranch);
      if (remoteError !== null) return remoteError;
      const lines = remoteBranch.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
      if (lines.length === 0) continue;
      if (lines.length !== 1) return err(appError('CONFLICT', 'Git publication remote returned ambiguous branch state', true));
      const match = /^([a-f0-9]{40}|[a-f0-9]{64})\s+refs\/heads\/(.+)$/i.exec(lines[0] ?? '');
      if (match?.[1] === undefined || match[2] !== branchName) {
        return err(appError('CONFLICT', 'Git publication remote returned unexpected branch state', true));
      }
      const sha = match[1].toLowerCase();
      if (observed !== null && observed !== sha) {
        return err(appError('CONFLICT', 'Git publication remotes disagree on the goal branch head', true));
      }
      observed = sha;
    }
    return ok(observed);
  }

  public async isAncestor(
    cwd: string,
    ancestorSha: string,
    descendantSha: string,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<boolean>> {
    if (!isCommitSha(ancestorSha) || !isCommitSha(descendantSha)) {
      return err(appError('INVALID_INPUT', 'Git ancestry requires exact commit SHAs'));
    }
    const result = await this.runner.run(
      ['merge-base', '--is-ancestor', ancestorSha.toLowerCase(), descendantSha.toLowerCase()],
      cwd,
      this.signalOptions(signal, traceId),
    );
    if (result.exitCode === 0) return ok(true);
    if (result.exitCode === 1) return ok(false);
    const error = this.mapError(result);
    return error ?? err(appError('INTERNAL_ERROR', 'Git ancestry check failed', true));
  }

  public async createRecoveryRef(
    cwd: string,
    recoveryRef: string,
    expectedHead: string,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<void>> {
    if (!/^refs\/unified-mpc\/recovery\/rebase\/[A-Za-z0-9._-]{1,128}$/.test(recoveryRef)
      || !isCommitSha(expectedHead)) {
      return err(appError('INVALID_INPUT', 'Git rebase recovery reference is invalid'));
    }
    const validRef = await this.runner.run(['check-ref-format', recoveryRef], cwd, this.signalOptions(signal, traceId));
    if (validRef.exitCode !== 0) return err(appError('INVALID_INPUT', 'Git rebase recovery reference is invalid'));
    const head = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const headError = this.mapError(head);
    if (headError !== null) return headError;
    if (head.stdout.trim().toLowerCase() !== expectedHead.toLowerCase()) {
      return err(appError('CONFLICT', 'Git HEAD changed before the recovery checkpoint could be created', true));
    }
    const update = await this.runner.run(
      ['update-ref', recoveryRef, expectedHead.toLowerCase(), '0'.repeat(expectedHead.length)],
      cwd,
      this.signalOptions(signal, traceId),
    );
    const updateError = this.mapError(update);
    return updateError ?? ok(undefined);
  }

  public async guardedRebase(
    cwd: string,
    request: GitGuardedRebaseRequest,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<GitGuardedRebaseResult>> {
    if (request.expectedBranch.length === 0 || request.expectedBranch.length > 1024
      || !isCommitSha(request.oldHead) || !isCommitSha(request.oldBaseSha) || !isCommitSha(request.newBaseSha)
      || !/^refs\/unified-mpc\/recovery\/rebase\/[A-Za-z0-9._-]{1,128}$/.test(request.recoveryRef)) {
      return err(appError('INVALID_INPUT', 'Guarded rebase request is invalid'));
    }
    const executableConfig = await this.runner.run(
      ['config', '--get-regexp', '^(merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process)|core\\.(attributesFile|fsmonitor)|sequence\\.editor|core\\.editor|gpg\\..*\\.program|commit\\.gpgSign)$'],
      cwd,
      this.signalOptions(signal, traceId),
    );
    if (executableConfig.exitCode === 0) {
      return err(appError('PERMISSION_DENIED', 'Guarded rebase cannot run with executable Git transformation configuration'));
    }
    if (executableConfig.exitCode !== 1) {
      const configError = this.mapError(executableConfig);
      if (configError !== null) return configError;
    }

    const branch = await this.runner.run(['branch', '--show-current'], cwd, this.signalOptions(signal, traceId));
    const branchError = this.mapError(branch);
    if (branchError !== null) return branchError;
    const head = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const headError = this.mapError(head);
    if (headError !== null) return headError;
    const status = await this.runner.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, this.signalOptions(signal, traceId));
    const statusError = this.mapError(status);
    if (statusError !== null) return statusError;
    const recovery = await this.runner.run(['rev-parse', '--verify', `${request.recoveryRef}^{commit}`], cwd, this.signalOptions(signal, traceId));
    const recoveryError = this.mapError(recovery);
    if (recoveryError !== null) return recoveryError;
    if (branch.stdout.trim() !== request.expectedBranch
      || head.stdout.trim().toLowerCase() !== request.oldHead.toLowerCase()
      || status.stdout.length !== 0
      || recovery.stdout.trim().toLowerCase() !== request.oldHead.toLowerCase()) {
      return err(appError('CONFLICT', 'Workspace changed after guarded rebase admission', true));
    }

    const safeConfig = [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgSign=false',
      '-c', 'submodule.recurse=false',
    ];
    const rebase = await this.runner.run(
      [...safeConfig, 'rebase', '--no-autostash', '--onto', request.newBaseSha.toLowerCase(), request.oldBaseSha.toLowerCase()],
      cwd,
      this.signalOptions(signal, traceId),
    );
    if (rebase.exitCode === 0) {
      const newHead = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
      const newHeadError = this.mapError(newHead);
      if (newHeadError !== null) return newHeadError;
      const clean = await this.runner.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, this.signalOptions(signal, traceId));
      const cleanError = this.mapError(clean);
      if (cleanError !== null) return cleanError;
      const resolvedHead = newHead.stdout.trim().toLowerCase();
      if (!isCommitSha(resolvedHead) || clean.stdout.length !== 0) {
        return err(appError('CONFLICT', 'Guarded rebase completed without a clean exact HEAD', true));
      }
      return ok({ status: 'completed', newHead: resolvedHead });
    }

    const unmerged = await this.runner.run(
      ['diff', '--name-only', '--diff-filter=U', '-z', '--'],
      cwd,
      this.signalOptions(signal, traceId),
    );
    const conflictedPaths = unmerged.exitCode === 0
      ? unmerged.stdout.split('\0').filter((value) => value.length > 0).slice(0, 100)
      : [];
    const abort = await this.runner.run([...safeConfig, 'rebase', '--abort'], cwd, this.signalOptions(signal, traceId));
    const abortSucceeded = abort.exitCode === 0;
    let headAfterAbort: string | undefined;
    let cleanAfterAbort: boolean | undefined;
    if (abortSucceeded) {
      const restoredHead = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
      const restoredStatus = await this.runner.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, this.signalOptions(signal, traceId));
      if (restoredHead.exitCode === 0 && isCommitSha(restoredHead.stdout.trim())) {
        headAfterAbort = restoredHead.stdout.trim().toLowerCase();
      }
      if (restoredStatus.exitCode === 0) cleanAfterAbort = restoredStatus.stdout.length === 0;
    }
    return ok({
      status: conflictedPaths.length > 0 ? 'conflict' : 'failed',
      conflictedPaths,
      abortSucceeded,
      ...(headAfterAbort === undefined ? {} : { headAfterAbort }),
      ...(cleanAfterAbort === undefined ? {} : { cleanAfterAbort }),
      reason: conflictedPaths.length > 0 ? 'rebase_conflict' : 'rebase_failed',
    });
  }

  public async status(cwd: string, signal?: AbortSignal, traceId?: string): Promise<Result<GitStatusResult>> {
    const result = await this.runner.run(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      cwd,
      this.signalOptions(signal, traceId),
    );
    const error = this.mapError(result);
    if (error !== null) return error;
    return ok({ entries: parsePorcelainStatus(result.stdout) });
  }

  public async branch(cwd: string): Promise<Result<string | null>> {
    const result = await this.runner.run(['branch', '--show-current'], cwd);
    if (result.exitCode === 0 && result.stdout.trim().length > 0) {
      return ok(result.stdout.trim());
    }
    const revResult = await this.runner.run(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
    if (revResult.exitCode === 0) {
      const name = revResult.stdout.trim();
      return ok(name === 'HEAD' || name.length === 0 ? null : name);
    }
    const error = this.mapError(result);
    if (error !== null) return error;
    return ok(null);
  }

  public async defaultBranch(cwd: string, remote = 'origin', traceId?: string): Promise<Result<string | null>> {
    const branches = await this.defaultBranches(cwd, remote, traceId);
    return branches.ok ? ok(branches.value[0] ?? null) : branches;
  }

  public async defaultBranches(cwd: string, remote = 'origin', traceId?: string): Promise<Result<readonly string[]>> {
    return this.defaultBranchesScoped(cwd, remote, undefined, traceId);
  }

  /**
   * The pre-approval diagnostic read (#297 §5). With a lease it installs the
   * same helper scope as the push, because a private HTTP(S) remote answers
   * neither `ls-remote` nor the default-branch lookup without a credential.
   */
  private async defaultBranchesScoped(
    cwd: string,
    remote: string,
    scoped?: CredentialScopedInvocation,
    traceId?: string,
  ): Promise<Result<readonly string[]>> {
    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', remote], cwd, this.signalOptions(undefined, traceId));
    if (pushUrls.exitCode !== 0) return ok([]);
    const targets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (targets.length === 0) return ok([]);
    const branches: string[] = [];
    for (const target of targets) {
      if (!isSupportedRemoteTarget(target)) return ok([]);
      const argv = scoped === undefined
        ? ['ls-remote', '--symref', target, 'HEAD']
        : [...credentialHelperArgv(scoped.helperPath), 'ls-remote', '--symref', target, 'HEAD'];
      const remoteHead = await this.runner.run(argv, cwd, scoped === undefined
        ? this.signalOptions(undefined, traceId)
        : { ...this.signalOptions(undefined, traceId), ...scoped.runOptions });
      if (remoteHead.exitCode !== 0) return ok([]);
      const match = /^ref:\s+refs\/heads\/([^\s]+)\s+HEAD\s*$/im.exec(remoteHead.stdout);
      if (match?.[1] === undefined) return ok([]);
      branches.push(match[1]);
    }
    return ok(branches);
  }

  public async validatePushSafety(
    cwd: string,
    remote: string,
    options: GitPushSafetyOptions = {},
  ): Promise<Result<void>> {
    const signal = options.signal;
    const traceId = options.traceId;
    const executableEnvironmentKeys = [
      'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_PROXY_COMMAND', 'GIT_EXEC_PATH',
    ];
    const offendingEnvironmentKeys = executableEnvironmentKeys.filter((key) => (process.env[key] ?? '').trim().length > 0);
    if (offendingEnvironmentKeys.length > 0) {
      // Issue #297: the denial reason travels with the error so callers can
      // tell a policy allow from a runtime transport configuration block.
      return err(appError(
        'PERMISSION_DENIED',
        'Git push cannot use executable transport or credential environment overrides',
        false,
        { reason: 'push-environment-override', keys: offendingEnvironmentKeys.join(',') },
      ));
    }
    const executableConfigKeys = [
      { key: `remote.${remote}.receivepack`, fallback: 'remote.<name>.receivepack' },
      { key: `remote.${remote}.uploadpack`, fallback: 'remote.<name>.uploadpack' },
      { key: `remote.${remote}.proxy`, fallback: 'remote.<name>.proxy' },
      { key: `remote.${remote}.vcs`, fallback: 'remote.<name>.vcs' },
      { key: 'core.sshCommand', fallback: 'core.sshCommand' },
      { key: 'core.askPass', fallback: 'core.askPass' },
      { key: 'core.gitProxy', fallback: 'core.gitProxy' },
      { key: 'push.gpgSign', fallback: 'push.gpgSign' },
      { key: 'push.recurseSubmodules', fallback: 'push.recurseSubmodules' },
      { key: 'submodule.recurse', fallback: 'submodule.recurse' },
    ];
    for (const { key, fallback } of executableConfigKeys) {
      const configured = await this.runner.run(['config', '--get-all', key], cwd, this.signalOptions(signal, traceId));
      if (configured.exitCode === 0) {
        return err(appError(
          'PERMISSION_DENIED',
          'Git push cannot use configured executable transport or credential helpers',
          false,
          { reason: 'push-config-override', key: diagnosticConfigKey(key, fallback) },
        ));
      }
      if (configured.exitCode !== 1) {
        const error = this.mapError(configured);
        if (error !== null) return error;
      }
    }
    const protocolAllow = await this.runner.run(['config', '--get-regexp', '^protocol(\\..+)?\\.allow$'], cwd, this.signalOptions(signal, traceId));
    if (protocolAllow.exitCode === 0) {
      return err(appError(
        'PERMISSION_DENIED',
        'Git push cannot enable external transport protocols',
        false,
        { reason: 'push-protocol-override', key: firstConfigKey(protocolAllow.stdout, 'protocol.<name>.allow') },
      ));
    }
    if (protocolAllow.exitCode !== 1) {
      const error = this.mapError(protocolAllow);
      if (error !== null) return error;
    }
    // Issue #297: a helper only runs for HTTP(S) push targets. A global helper
    // configured for unrelated HTTPS remotes must not deny an SSH push.
    if (await this.pushTargetsMayUseCredentialHelper(cwd, remote, signal, traceId)) {
      if (options.authorization !== undefined) {
        // A host-authorized invocation installs exactly one helper and clears
        // every configured one for this spawn. The guard verifies the argv it is
        // about to spawn, not a promise from the caller (#297 §4).
        const authorized = await this.verifyPublishCredentialAuthorization(
          cwd,
          remote,
          options.authorization,
          options.argv,
          signal,
          traceId,
        );
        if (!authorized.ok) return authorized;
      } else if (options.argv?.some((argument) => argument.startsWith('credential.helper=')) === true) {
        // Installing a helper without an authorization is never allowed, even
        // when no helper is configured: the invocation itself is the risk.
        return err(appError(
          'PERMISSION_DENIED',
          'Git push cannot use a credential helper without a host authorization',
          false,
          { reason: 'push-credential-helper', key: 'credential.helper' },
        ));
      } else {
        const credentialHelpers = await this.runner.run(['config', '--get-regexp', '^credential(\\..+)?\\.helper$'], cwd, this.signalOptions(signal, traceId));
        if (credentialHelpers.exitCode === 0) {
          return err(appError(
            'PERMISSION_DENIED',
            'Git push cannot use configured credential helpers',
            false,
            { reason: 'push-credential-helper', key: firstCredentialConfigKey(credentialHelpers.stdout) },
          ));
        }
        if (credentialHelpers.exitCode !== 1) {
          const error = this.mapError(credentialHelpers);
          if (error !== null) return error;
        }
      }
    }
    const signingPrograms = await this.runner.run(['config', '--get-regexp', '^gpg(\\..+)?\\.program$'], cwd, this.signalOptions(signal, traceId));
    if (signingPrograms.exitCode === 0) {
      return err(appError(
        'PERMISSION_DENIED',
        'Git push cannot use configured signing programs',
        false,
        { reason: 'push-signing-program', key: firstConfigKey(signingPrograms.stdout, 'gpg.program') },
      ));
    }
    if (signingPrograms.exitCode !== 1) {
      const error = this.mapError(signingPrograms);
      if (error !== null) return error;
    }

    const hooks = await this.runner.run(['rev-parse', '--git-path', 'hooks'], cwd, this.signalOptions(signal, traceId));
    const hooksError = this.mapError(hooks);
    if (hooksError !== null) return hooksError;
    const hooksPath = hooks.stdout.trim();
    if (hooksPath.length === 0) {
      return err(appError(
        'PERMISSION_DENIED',
        'Git push hook location could not be resolved safely',
        false,
        { reason: 'push-hook-location-unresolved' },
      ));
    }
    try {
      const hook = await stat(path.join(path.resolve(cwd, hooksPath), 'pre-push'));
      if (hook.isFile()) {
        return err(appError(
          'PERMISSION_DENIED',
          'Git push cannot run a configured pre-push hook',
          false,
          { reason: 'push-pre-push-hook' },
        ));
      }
    } catch (error: unknown) {
      // Only a policy denial carries a reason code. A hook path that exists but
      // cannot be inspected is an environment failure: keep it retryable and
      // reasonless so callers do not mistake it for a stable policy decision.
      if (!isMissingFile(error)) return err(appError('INTERNAL_ERROR', 'Git push hook safety could not be verified', true));
    }
    return ok(undefined);
  }

  /**
   * The S2c allowlist (#297 §4). A credential-scoped invocation is allowed only
   * when every one of these holds, and any failure is the same fail-closed
   * denial: a promoted deployment, a helper at the fixed path that is a regular
   * file owned by this uid with no group/world write bit, an argv that clears
   * the helper list and installs exactly that path, a live lease whose host set
   * equals the resolved push-URL set, and — for `publish`/`verify` — the nonce
   * this adapter minted for the spawn that is running now.
   */
  private async verifyPublishCredentialAuthorization(
    cwd: string,
    remote: string,
    authorization: PublishCredentialAuthorization,
    argv: readonly string[] | undefined,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<void>> {
    if (!isPublishCredentialAuthorization(authorization)) return err(credentialUnavailable());
    const helper = await this.resolveCredentialHelperPath();
    if (!helper.ok) return helper;
    if (argv === undefined || !verifyCredentialHelperArgv(argv, helper.value)) {
      return err(credentialUnavailable());
    }
    const hosts = await this.resolvedCredentialHosts(cwd, remote, signal, traceId);
    if (!hosts.ok) return hosts;
    const leaseHosts = [...authorization.lease.hosts].sort();
    if (hosts.value.length !== leaseHosts.length
      || hosts.value.some((host, index) => host !== leaseHosts[index])) {
      return err(appError(
        'PERMISSION_DENIED',
        'Git push target changed after the credential lease was granted',
        false,
        { reason: 'publish-target-changed' },
      ));
    }
    const now = this.options.now?.() ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0 || authorization.lease.expiresAt <= now) {
      return err(credentialUnavailable());
    }
    if (authorization.kind === 'diagnostic') return ok(undefined);

    const entry = this.publishAuthorizations.get(authorization.spendNonce);
    if (entry === undefined
      || entry.approvalId !== authorization.approvalId
      || entry.leaseId !== authorization.lease.leaseId
      || entry.kind !== authorization.kind) {
      return err(credentialUnavailable());
    }
    if (authorization.kind === 'publish') {
      if (entry.consumed) return err(credentialUnavailable());
      this.publishAuthorizations.set(authorization.spendNonce, { ...entry, consumed: true });
    }
    return ok(undefined);
  }

  /**
   * Resolve `<deployment>/publish-credential-helper` and prove it is the file
   * the running release shipped. A canonical checkout, an unset deployment, a
   * symlink, a foreign owner, a writable mode or a path that resolves outside
   * the deployment all answer the same unavailable error.
   */
  private async resolveCredentialHelperPath(): Promise<Result<string>> {
    const resolver = this.options.resolvePublishCredentialDeployment;
    if (resolver === undefined) return err(credentialUnavailable());
    let deployment: GitPublishCredentialDeployment;
    try {
      deployment = await resolver();
    } catch {
      return err(credentialUnavailable());
    }
    if (!deployment.promoted || deployment.root === null) return err(credentialUnavailable());
    const helper = path.join(deployment.root, PUBLISH_CREDENTIAL_HELPER_NAME);
    let entry;
    try {
      entry = await lstat(helper);
    } catch {
      return err(credentialUnavailable());
    }
    if (entry.isSymbolicLink() || !entry.isFile()) return err(credentialUnavailable());
    if (typeof process.getuid === 'function' && entry.uid !== process.getuid()) return err(credentialUnavailable());
    if ((entry.mode & 0o022) !== 0) return err(credentialUnavailable());
    let realHelper: string;
    let realRoot: string;
    try {
      realHelper = await realpath(helper);
      realRoot = await realpath(deployment.root);
    } catch {
      return err(credentialUnavailable());
    }
    if (realHelper !== path.join(realRoot, PUBLISH_CREDENTIAL_HELPER_NAME)) return err(credentialUnavailable());
    return ok(realHelper);
  }

  /**
   * Normalize every resolved push URL to the lease host shape. A credential
   * lease can only cover HTTPS targets, so a non-HTTPS or unresolvable URL
   * refuses the whole invocation instead of silently narrowing the set.
   */
  private async resolvedCredentialHosts(cwd: string, remote: string, signal?: AbortSignal, traceId?: string): Promise<Result<readonly string[]>> {
    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', remote], cwd, this.signalOptions(signal, traceId));
    if (pushUrls.exitCode !== 0) return err(credentialUnavailable());
    const targets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (targets.length === 0) return err(credentialUnavailable());
    const hosts: string[] = [];
    for (const target of targets) {
      const host = normalizePublishCredentialPushHost(target);
      if (host === null) return err(credentialUnavailable());
      hosts.push(host);
    }
    return ok([...new Set(hosts)].sort());
  }

  /**
   * Issue #297: report whether any resolved push target can consult a
   * credential helper. An unresolvable or unsupported target answers `true`
   * (`isSupportedRemoteTarget` owns the unsupported verdict), so an unknown
   * transport keeps the existing denial; only transports that never run a
   * helper skip the credential check.
   */
  private async pushTargetsMayUseCredentialHelper(cwd: string, remote: string, signal?: AbortSignal, traceId?: string): Promise<boolean> {
    // Resolve first, for every argument: Git accepts remote names outside the
    // conservative grammar the rest of the adapter uses (`foo+bar`, `foo@bar`),
    // and such a name can carry an HTTPS push URL that runs the helper.
    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', remote], cwd, this.signalOptions(signal, traceId));
    if (pushUrls.exitCode === 0) {
      const targets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
      if (targets.length === 0) return true;
      return targets.some((target) => !isSupportedRemoteTarget(target) || usesCredentialHelper(target));
    }
    // Not a configured remote. An argument with no scheme and no path
    // separator is treated as a name: a bare name, a slashless local path such
    // as `sibling.git`, and a slashless scp-like target all stay reported
    // instead of being guessed from the literal. Only a real target is judged
    // by its own transport (#548 review). `file://` and a local path never
    // consult a helper, HTTP(S) does, and an unsupported transport such as
    // `ext::` stays fail-closed.
    if (!isInlinePushTarget(remote)) return true;
    // A `url.<base>.insteadOf` rewrite applies to a command-line target too, so
    // a matching rewrite can turn a helper-free target into an HTTP(S) push that
    // runs the helper. The rewritten transport is not knowable here, so it
    // fails closed.
    if (await this.pushTargetIsRewritten(cwd, remote, signal, traceId)) return true;
    return !isSupportedRemoteTarget(remote) || usesCredentialHelper(remote);
  }

  /**
   * `url.<base>.insteadOf` / `pushInsteadOf` rewrite a target before the
   * transport is chosen. Any configured prefix that matches makes the final
   * transport unknowable from the literal, which is the fail-closed answer. An
   * empty value is legal and prefixes every target, so it matches too.
   */
  private async pushTargetIsRewritten(cwd: string, target: string, signal?: AbortSignal, traceId?: string): Promise<boolean> {
    const rewrites = await this.runner.run(
      ['config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$'],
      cwd,
      this.signalOptions(signal, traceId),
    );
    if (rewrites.exitCode === 1) return false;
    if (rewrites.exitCode !== 0) return true;
    return rewrites.stdout.split(/\r?\n/).some((line) => {
      const separator = line.indexOf(' ');
      if (separator === -1) return false;
      return target.startsWith(line.slice(separator + 1));
    });
  }

  /**
   * The host binding a credential receipt records (#297 §6). A credential
   * target resolves to exactly one push URL: a lease names one host, and a
   * remote that fans out to several hosts could half-succeed after the receipt
   * was spent. The answer is a digest of the normalized host, so a URL carrying
   * userinfo can never be stored on the receipt.
   */
  public async publishTargetFingerprint(cwd: string, remote: string, signal?: AbortSignal, traceId?: string): Promise<Result<string>> {
    if (!isValidRemoteName(remote)) return err(appError('INVALID_INPUT', 'Git publish remote is invalid'));
    const pushUrls = await this.runner.run(
      ['remote', 'get-url', '--push', '--all', remote],
      cwd,
      this.signalOptions(signal, traceId),
    );
    const error = this.mapError(pushUrls);
    if (error !== null) return error;
    const targets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (targets.length === 0) return err(appError('CONFLICT', 'Git publish remote could not be resolved', true));
    if (targets.length > 1) {
      return err(appError(
        'PERMISSION_DENIED',
        'A credential publish target must resolve to exactly one push URL',
        false,
        { reason: 'push-target-ambiguous' },
      ));
    }
    const host = normalizePublishCredentialPushHost(targets[0]);
    if (host === null) {
      return err(appError(
        'UNSUPPORTED_TARGET',
        'A credential publish target must be an https push URL',
        false,
        { reason: 'publish-credential-unsupported' },
      ));
    }
    const fingerprint = fingerprintPublishCredentialHosts([host]);
    if (fingerprint === null) {
      return err(appError('INTERNAL_ERROR', 'Git publish target fingerprint could not be computed', true));
    }
    return ok(fingerprint);
  }

  /**
   * Issue #297: report whether a publish would be blocked by runtime transport
   * or credential configuration, without attempting one. Policy is decided
   * before this runs, so a reached preflight means the caller is allowed to ask.
   */
  public async publishPreflight(
    cwd: string,
    remote: string,
    branch: string,
    options: GitPublishPreflightOptions = {},
  ): Promise<Result<GitPublishPreflight>> {
    const signal = options.signal;
    const traceId = options.traceId;
    if (!isValidRemoteName(remote)) return err(appError('INVALID_INPUT', 'Git publish remote is invalid'));
    const ref = `refs/heads/${branch}`;
    if (branch.length === 0 || branch.length > 1024 || branch.includes('..') || branch.includes('//') || branch.endsWith('/')) {
      return err(appError('INVALID_INPUT', 'Git publish branch is invalid'));
    }
    const validRef = await this.runner.run(['check-ref-format', ref], cwd, this.signalOptions(signal, traceId));
    if (validRef.exitCode !== 0) return err(appError('INVALID_INPUT', 'Git publish branch is invalid'));

    const headResult = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const headError = this.mapError(headResult);
    if (headError !== null) return headError;
    const head = headResult.stdout.trim().toLowerCase();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
      return err(appError('INTERNAL_ERROR', 'Git publish head did not resolve to a commit', true));
    }

    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', remote], cwd, this.signalOptions(signal, traceId));
    const pushUrlError = this.mapError(pushUrls);
    if (pushUrlError !== null) return pushUrlError;
    const rawTargets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (rawTargets.length === 0) return err(appError('CONFLICT', 'Git publish remote could not be resolved', true));
    const targets: string[] = [];
    for (const target of rawTargets) {
      if (!isSupportedRemoteTarget(target)) {
        return err(appError('PERMISSION_DENIED', 'Git publish remote uses an unsupported transport', false, {
          reason: 'publish-remote-unsupported',
        }));
      }
      targets.push(describeRemoteTarget(target));
    }

    let scoped: CredentialScopedInvocation | undefined;
    if (options.credential !== undefined) {
      const helper = await this.resolveCredentialHelperPath();
      if (!helper.ok) return helper;
      scoped = {
        helperPath: helper.value,
        runOptions: credentialRunOptions(options.credential.material),
        authorization: { kind: 'diagnostic', lease: options.credential.material.lease },
      };
    }
    const safety = await this.validatePushSafety(cwd, remote, {
      signal,
      ...(traceId === undefined ? {} : { traceId }),
      ...(scoped === undefined ? {} : {
        argv: [...credentialHelperArgv(scoped.helperPath), 'ls-remote', '--symref', remote, 'HEAD'],
        authorization: scoped.authorization,
      }),
    });
    const reason = safety.ok ? undefined : safety.error.details?.reason;
    const blockingKey = safety.ok ? undefined : safety.error.details?.key;
    const runtime: GitPublishRuntimeStatus = safety.ok
      ? { ready: true }
      : {
        ready: false,
        ...(typeof reason === 'string' ? { reason } : {}),
        ...(typeof blockingKey === 'string' ? { key: blockingKey } : {}),
      };

    // Issue #549: the guard runs before anything contacts the remote. `defaultBranches`
    // shells out to `ls-remote`, and an HTTP(S) target would consult a configured
    // credential helper during what is meant to be a read-only diagnostic. A blocked
    // runtime can never publish, so the target is not contacted and no branch list is
    // reported, matching what `defaultBranches` already answers when it cannot resolve.
    if (!safety.ok) {
      return ok({
        remote,
        branch,
        head,
        defaultBranches: [],
        protectedBranch: false,
        targets,
        runtime,
        approval: 'missing',
      });
    }

    const defaults = await this.defaultBranchesScoped(cwd, remote, scoped, traceId);
    if (!defaults.ok) return defaults;
    const remoteBranchSha = await this.lsRemoteBranchSha(cwd, remote, branch, scoped, signal, traceId);

    return ok({
      remote,
      branch,
      head,
      defaultBranches: defaults.value,
      protectedBranch: defaults.value.includes(branch),
      targets,
      // A failed diagnostic read leaves the lease unread (field absent), like
      // the default-branch lookup above: preflight stays a diagnostic, and the
      // service/adapter refuse a bound lease they could not re-read.
      ...(remoteBranchSha.ok ? { remoteBranchSha: remoteBranchSha.value } : {}),
      runtime,
      approval: 'missing',
    });
  }

  /**
   * Publish exactly one approved commit to one branch, then read the remote ref
   * back. The host builds the entire invocation: the only refspec is
   * `<sha>:refs/heads/<branch>`, so tags, deletes, `--all` and `--mirror` are
   * not expressible, and the only force form is the receipt-bound
   * `--force-with-lease` above. The runtime guard runs immediately before the
   * spawn, and no stderr is returned or logged.
   */
  public async publish(
    cwd: string,
    request: GitPublishRequest,
    options: GitPublishOptions = {},
  ): Promise<Result<GitPublishResult>> {
    const signal = options.signal;
    const traceId = options.traceId;
    if (!isValidRemoteName(request.remote)) {
      return err(appError('INVALID_INPUT', 'Git publish remote is invalid'));
    }
    if (request.branch.length === 0 || request.branch.length > 1024
      || request.branch.includes('..') || request.branch.includes('//') || request.branch.endsWith('/')) {
      return err(appError('INVALID_INPUT', 'Git publish branch is invalid'));
    }
    const expectedSha = request.expectedSha.toLowerCase();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedSha)) {
      return err(appError('INVALID_INPUT', 'Git publish requires a full lowercase commit id'));
    }
    const expectedRemoteSha = request.expectedRemoteSha?.toLowerCase();
    if (expectedRemoteSha !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedRemoteSha)) {
      return err(appError('INVALID_INPUT', 'Git publish remote lease requires a full lowercase commit id'));
    }
    const ref = `refs/heads/${request.branch}`;
    const validRef = await this.runner.run(['check-ref-format', ref], cwd, this.signalOptions(signal, traceId));
    if (validRef.exitCode !== 0) return err(appError('INVALID_INPUT', 'Git publish branch is invalid'));

    const headResult = await this.runner.run(['rev-parse', '--verify', 'HEAD^{commit}'], cwd, this.signalOptions(signal, traceId));
    const headError = this.mapError(headResult);
    if (headError !== null) return headError;
    if (headResult.stdout.trim().toLowerCase() !== expectedSha) {
      return err(appError('CONFLICT', 'Git publish head moved after the approval was minted', true, {
        reason: 'publish-head-moved',
      }));
    }

    const pushUrls = await this.runner.run(['remote', 'get-url', '--push', '--all', request.remote], cwd, this.signalOptions(signal, traceId));
    const pushUrlError = this.mapError(pushUrls);
    if (pushUrlError !== null) return pushUrlError;
    const rawTargets = pushUrls.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => value.length > 0);
    if (rawTargets.length === 0) return err(appError('CONFLICT', 'Git publish remote could not be resolved', true));
    const targets: string[] = [];
    for (const target of rawTargets) {
      if (!isSupportedRemoteTarget(target)) {
        return err(appError('PERMISSION_DENIED', 'Git publish remote uses an unsupported transport', false, {
          reason: 'publish-remote-unsupported',
        }));
      }
      targets.push(describeRemoteTarget(target));
    }

    let scoped: CredentialScopedInvocation | undefined;
    let spendNonce: string | undefined;
    let spawnArgv: readonly string[] = [
      'push', '--no-verify', '--no-follow-tags', '--porcelain',
      ...(expectedRemoteSha === undefined ? [] : [`--force-with-lease=${ref}:${expectedRemoteSha}`]),
      request.remote, `${expectedSha}:${ref}`,
    ];
    if (options.credential !== undefined) {
      const helper = await this.resolveCredentialHelperPath();
      if (!helper.ok) return helper;
      spendNonce = randomUUID();
      this.publishAuthorizations.set(spendNonce, {
        approvalId: options.credential.approvalId,
        leaseId: options.credential.material.lease.leaseId,
        kind: 'publish',
        consumed: false,
      });
      scoped = {
        helperPath: helper.value,
        runOptions: credentialRunOptions(options.credential.material),
        authorization: {
          kind: 'publish',
          lease: options.credential.material.lease,
          approvalId: options.credential.approvalId,
          spendNonce,
        },
      };
      spawnArgv = [...credentialHelperArgv(helper.value), ...spawnArgv];
    }

    try {
      const safety = await this.validatePushSafety(cwd, request.remote, {
        signal,
        ...(traceId === undefined ? {} : { traceId }),
        argv: spawnArgv,
        ...(scoped === undefined ? {} : { authorization: scoped.authorization }),
      });
      if (!safety.ok) return safety;

      // Force-with-lease (#297): re-read the remote head after the guard and
      // immediately before the spawn. A remote that moved past the approved
      // expectation refuses here even if every earlier check passed.
      if (expectedRemoteSha !== undefined) {
        const currentRemoteSha = await this.lsRemoteBranchSha(cwd, request.remote, request.branch, scoped, signal, traceId);
        if (!currentRemoteSha.ok) return currentRemoteSha;
        if (currentRemoteSha.value !== expectedRemoteSha) {
          return err(appError(
            'PERMISSION_DENIED',
            'Git publish remote branch changed after the approval was minted',
            false,
            { reason: 'publish-target-changed' },
          ));
        }
      }

      // `--no-follow-tags` keeps the push bound to the single approved refspec even
      // when the user's config sets `push.followTags`, which would otherwise push
      // every annotated tag reachable from the approved commit.
      const pushed = await this.runner.run(spawnArgv, cwd, scoped === undefined
        ? this.signalOptions(signal, traceId)
        : { ...this.signalOptions(signal, traceId), ...scoped.runOptions });
      if (pushed.exitCode !== 0) {
        if (PUBLISH_AUTH_FAILURE.test(pushed.stderr)) {
          return err(appError('PERMISSION_DENIED', 'Git publish authentication failed', false, {
            reason: 'publish-authentication-failed',
          }));
        }
        return err(appError('CONFLICT', 'Git publish was not accepted by the remote', true, {
          reason: 'publish-push-failed',
        }));
      }

      // The verification read is allowed only after the push exited, and only
      // through the same nonce, so it can never run before the credential it
      // proves has been spent (#297 §4, test 18).
      let observed: Result<string | null>;
      if (scoped !== undefined && spendNonce !== undefined && options.credential !== undefined) {
        this.publishAuthorizations.set(spendNonce, {
          approvalId: options.credential.approvalId,
          leaseId: options.credential.material.lease.leaseId,
          kind: 'verify',
          consumed: true,
        });
        observed = await this.readRemoteBranchSha(cwd, request.remote, request.branch, {
          signal,
          credential: options.credential,
          spendNonce,
          ...(traceId === undefined ? {} : { traceId }),
        });
      } else {
        observed = await this.remoteBranchSha(cwd, request.remote, request.branch, signal, traceId);
      }
      if (!observed.ok) return observed;
      if (observed.value !== expectedSha) {
        return err(appError('CONFLICT', 'Git publish could not be verified on the remote', true, {
          reason: 'publish-verification-failed',
        }));
      }
      return ok({ remote: request.remote, branch: request.branch, sha: expectedSha, targets });
    } finally {
      if (spendNonce !== undefined) this.publishAuthorizations.delete(spendNonce);
    }
  }

  public async diff(cwd: string, request: GitDiffRequest = {}, signal?: AbortSignal, traceId?: string): Promise<Result<GitDiffResult>> {
    const maxBytes = request.maxBytes ?? 1024 * 1024;
    if (!this.isLimit(maxBytes, 4 * 1024 * 1024)) return err(appError('INVALID_INPUT', 'Git diff byte limit is invalid'));
    const args = ['diff', '--no-ext-diff', '--no-color'];
    if (request.staged === true) args.push('--cached');
    args.push('--');
    if (request.path !== undefined) args.push(request.path);
    const result = await this.runner.run(args, cwd, this.signalOptions(signal, traceId));
    const error = this.mapError(result);
    if (error !== null) return error;
    const bounded = this.bound(result.stdout, maxBytes);
    return ok({ patch: bounded.text, truncated: bounded.truncated });
  }

  public async log(cwd: string, request: GitLogRequest = {}, signal?: AbortSignal, traceId?: string): Promise<Result<GitLogResult>> {
    const maxCommits = request.maxCommits ?? 20;
    const maxBytes = request.maxBytes ?? 1024 * 1024;
    if (!this.isLimit(maxCommits, 100) || !this.isLimit(maxBytes, 4 * 1024 * 1024)) {
      return err(appError('INVALID_INPUT', 'Git log limit is invalid'));
    }
    const args = ['log', '--no-color', '--format=%H%x1f%an%x1f%aI%x1f%s%x1e', '-n', String(maxCommits), '--'];
    const result = await this.runner.run(args, cwd, this.signalOptions(signal, traceId));
    const error = this.mapError(result);
    if (error !== null) return error;
    const bounded = this.bound(result.stdout, maxBytes);
    const entries = bounded.text.split('\u001e').flatMap((record) => {
      const fields = record.split('\u001f');
      return fields.length === 4 && fields.every((field) => field.length > 0)
        ? [{ hash: fields[0] ?? '', author: fields[1] ?? '', date: fields[2] ?? '', subject: fields[3] ?? '' }]
        : [];
    });
    return ok({ entries, truncated: bounded.truncated });
  }

  public async run(
    cwd: string,
    args: readonly string[],
    timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<Result<GitCommandResult>> {
    const validation = this.validateArgs(args, timeoutMs);
    if (!validation.ok) return validation;
    const result = await this.runner.run(args, cwd, {
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
      ...(traceId === undefined ? {} : { traceId }),
    });
    if (result.exitCode === -1 && /ENOENT/i.test(result.stderr)) {
      return err(appError('EXECUTABLE_NOT_FOUND', 'Git executable was not found'));
    }
    return ok({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
  }

  private validateArgs(args: readonly string[], timeoutMs: number): Result<void> {
    if (!Array.isArray(args) || args.length === 0 || args.length > MAX_GIT_ARGS) {
      return err(appError('INVALID_INPUT', 'Git args must be a non-empty array'));
    }
    if (!args.every((arg) => typeof arg === 'string' && arg.length > 0 && arg.length <= MAX_GIT_ARG_LENGTH)) {
      return err(appError('INVALID_INPUT', 'Git args must be non-empty strings'));
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_GIT_TIMEOUT_MS) {
      return err(appError('INVALID_INPUT', 'Git timeout is invalid'));
    }
    return ok(undefined);
  }

  private signalOptions(signal: AbortSignal | undefined, traceId?: string): GitRunOptions | undefined {
    if (signal === undefined && traceId === undefined) return undefined;
    return {
      ...(signal === undefined ? {} : { signal }),
      ...(traceId === undefined ? {} : { traceId }),
    };
  }

  private mapError(result: GitRunResult): Result<never> | null {
    if (result.exitCode === 0) return null;
    if (result.exitCode === 128 && /not a git repository/i.test(result.stderr)) {
      return err(appError('GIT_NOT_REPOSITORY', 'Workspace is not a Git repository'));
    }
    if (result.exitCode === -1 && /ENOENT/i.test(result.stderr)) {
      return err(appError('EXECUTABLE_NOT_FOUND', 'Git executable was not found'));
    }
    return err(appError('INTERNAL_ERROR', 'Git command failed', true));
  }

  private isLimit(value: number, maximum: number): boolean {
    return Number.isInteger(value) && value >= 1 && value <= maximum;
  }

  private bound(value: string, maxBytes: number): { text: string; truncated: boolean } {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.byteLength <= maxBytes) return { text: value, truncated: false };
    return { text: bytes.subarray(0, maxBytes).toString('utf8'), truncated: true };
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

const SAFE_DIAGNOSTIC_CONFIG_KEY = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

/**
 * Keep only config keys whose dotted segments are plain names. A subsection is
 * free-form, so a credential helper scoped to a URL could otherwise echo a
 * username, password, or token from the key itself.
 */
function diagnosticConfigKey(key: string, fallback: string): string {
  return SAFE_DIAGNOSTIC_CONFIG_KEY.test(key) ? key : fallback;
}

/**
 * `git config --get-regexp` prints `<key> <value>` per match. Only the key is
 * diagnostic and safe to echo; values may contain credentials.
 */
function firstConfigKey(output: string, fallback: string): string {
  const line = output.split(/\r?\n/).find((entry) => entry.trim().length > 0);
  if (line === undefined) return fallback;
  const key = line.trim().split(/\s+/)[0] ?? '';
  return diagnosticConfigKey(key, fallback);
}

function isValidRemoteName(remote: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(remote);
}

/**
 * `git push` takes a remote name or a target. A target carries a scheme or a
 * path separator; anything else is treated as a name, and an unresolved name is
 * reported rather than read as a local path (#548 review).
 */
function isInlinePushTarget(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*::/i.test(target)
    || target.includes('://')
    || target.includes('/')
    || target.includes('\\');
}

/**
 * Publish diagnostics may name the transport but never the path, query, or
 * userinfo of a push URL; any of those can carry a token.
 */
function describeRemoteTarget(target: string): string {
  if (/^[a-z][a-z0-9+.-]*::/i.test(target)) return 'ext';
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]?.toLowerCase() ?? 'unknown';
    const rest = target.slice(schemeMatch[0].length);
    const authority = rest.split(/[/?#]/, 1)[0] ?? '';
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    return host.length === 0 ? scheme : `${scheme}://${host}`;
  }
  // scp-like `user@host:path`
  const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):/i.exec(target);
  const scpHost = scpMatch?.[1];
  return scpHost === undefined ? 'file' : `ssh://${scpHost}`;
}

/**
 * A credential helper is either global (`credential.helper`) or scoped through a
 * free-form subsection (`credential.<url>.helper`). Only the exact global key is
 * safe to echo: a scope can be a host name, a URL, or URL userinfo.
 */
function firstCredentialConfigKey(output: string): string {
  const line = output.split(/\r?\n/).find((entry) => entry.trim().length > 0);
  if (line === undefined) return 'credential.<url>.helper';
  const key = line.trim().split(/\s+/)[0] ?? '';
  return key === 'credential.helper' ? key : 'credential.<url>.helper';
}

/**
 * Git consults `credential.helper` only for HTTP(S) remotes. A target without a
 * `scheme://` prefix is a local path or scp-like SSH, and neither runs a helper;
 * every other scheme is classified here and an unsupported one is still guarded
 * by `isSupportedRemoteTarget` in the caller (#297).
 */
function usesCredentialHelper(target: string): boolean {
  if (/^[a-z][a-z0-9+.-]*::/i.test(target)) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target)?.[1]?.toLowerCase();
  if (scheme === undefined) return false;
  return scheme === 'http' || scheme === 'https';
}

/**
 * The only credential-helper shape a push-capable child may spawn (#297 §2):
 * the empty first assignment clears every helper Git collected from system,
 * global, repository and URL-scoped config for this one invocation, and the
 * second installs the host helper. Both assignments are host-built.
 */
function credentialHelperArgv(helperPath: string): readonly string[] {
  return ['-c', 'credential.helper=', '-c', `credential.helper=!${helperPath}`];
}

/**
 * Verify the invocation the guard is about to spawn: exactly two
 * `credential.helper` assignments in command scope, the reset first and the host
 * helper second, and no other `-c`, `--config-env`, `--exec-path`,
 * `--upload-pack` or `--receive-pack` form that could run something else.
 */
function verifyCredentialHelperArgv(argv: readonly string[], helperPath: string): boolean {
  const reset = 'credential.helper=';
  const install = `credential.helper=!${helperPath}`;
  if (argv.length < 4 || argv[0] !== '-c' || argv[1] !== reset || argv[2] !== '-c' || argv[3] !== install) {
    return false;
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (argument === '-c') {
      if (index !== 0 && index !== 2) return false;
      continue;
    }
    if (argument.startsWith('-c') && argument.length > 2) return false;
    if (argument === '--config-env' || argument.startsWith('--config-env=')
      || argument === '--exec-path' || argument.startsWith('--exec-path=')
      || argument === '--upload-pack' || argument.startsWith('--upload-pack=')
      || argument === '--receive-pack' || argument.startsWith('--receive-pack=')) {
      return false;
    }
  }
  return true;
}

function credentialUnavailable(): AppError {
  return appError(
    'PERMISSION_DENIED',
    'Git push cannot use a host credential for this invocation',
    false,
    { reason: 'publish-credential-unavailable' },
  );
}

/**
 * The one channel the secret travels on (#297 §3): a single JSON line on the
 * inherited fd the helper reads. The lease id and the fd number are the only
 * values added to the child environment; the secret never is.
 */
function credentialRunOptions(material: PublishCredentialMaterial): Pick<GitRunOptions, 'env' | 'descriptor'> {
  return {
    env: {
      [PUBLISH_CREDENTIAL_LEASE_ID_ENV]: material.lease.leaseId,
      [PUBLISH_CREDENTIAL_DESCRIPTOR_FD_ENV]: '3',
    },
    descriptor: serializePublishCredentialDescriptorAnswer({
      version: 1,
      leaseId: material.lease.leaseId,
      username: material.lease.username,
      secret: material.secret,
      hosts: material.lease.hosts,
      expiresAt: material.lease.expiresAt,
    }),
  };
}

function isSupportedRemoteTarget(target: string): boolean {
  if (/^[a-z][a-z0-9+.-]*::/i.test(target)) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target)?.[1]?.toLowerCase();
  return scheme === undefined || ['file', 'git', 'git+ssh', 'http', 'https', 'ssh'].includes(scheme);
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isCommitSha(value: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function statusEntriesFingerprint(entries: readonly GitStatusEntry[]): string {
  return JSON.stringify(entries.map((entry) => [entry.path, entry.oldPath ?? '', entry.kind, entry.indexStatus, entry.worktreeStatus]));
}

function isExcludedPath(filePath: string, excludedSegments: ReadonlySet<string>): boolean {
  return filePath.split(/[\\/]/).some((segment) => excludedSegments.has(segment));
}

function escapesRoot(relativePath: string): boolean {
  return path.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${path.sep}`);
}
