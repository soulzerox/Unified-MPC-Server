import { createHash, randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SecretClassificationCache } from '@unified-mpc/code-intelligence';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import { classifyContextPath, type ContextDiscoveryMode } from '@unified-mpc/search';
import { hostPathApi, isHostPathWithin, resolveHostPath, type Workspace, type WorkspaceRepository } from '@unified-mpc/workspace';
import { WorkspaceIndexQueue, WORKSPACE_RESCAN_PATH, type WorkspaceIndexEvent, type WorkspaceIndexQueueOptions, type WorkspaceIndexQueueStatus } from './workspace-index-queue.js';

export interface WorkspaceIndexEntry {
  readonly relativePath: string;
  readonly kind: 'file' | 'directory' | 'symlink';
  readonly size: number;
  readonly mtimeMs: number;
  readonly contentHash: string | null;
  readonly gitBlobSha: string | null;
  readonly language: string | null;
  readonly isTest: boolean;
  readonly packageMetadata?: Readonly<Record<string, unknown>>;
  readonly symbols: readonly string[];
  readonly imports: readonly string[];
  readonly exports: readonly string[];
  readonly functions: readonly string[];
  readonly classes: readonly string[];
  readonly interfaces: readonly string[];
  readonly indexedAt: string;
}

export interface WorkspaceIndexSnapshot {
  readonly version: 1;
  readonly workspaceId: string;
  readonly rootPath: string;
  readonly indexedAt: string;
  /**
   * When the last authoritative full scan finished (#139).
   *
   * `indexedAt` moves on every single-path repair, so it cannot measure how long ago the whole tree
   * was read. Absent on snapshots written before this field existed; the age check falls back to
   * `indexedAt` there.
   */
  readonly lastFullScanAt?: string;
  readonly entries: readonly WorkspaceIndexEntry[];
}

export interface WorkspaceIndexStore {
  load(workspaceId: string): Promise<WorkspaceIndexSnapshot | null>;
  save(snapshot: WorkspaceIndexSnapshot): Promise<void>;
  delete?(workspaceId: string): Promise<void>;
}

export class JsonWorkspaceIndexStore implements WorkspaceIndexStore {
  public constructor(private readonly directory: string = path.join(os.tmpdir(), 'unified-mpc', 'index')) {}

  public async load(workspaceId: string): Promise<WorkspaceIndexSnapshot | null> {
    try {
      const content = await readFile(this.filePath(workspaceId), 'utf8');
      const value: unknown = JSON.parse(content);
      return isSnapshot(value) ? value : null;
    } catch (error: unknown) {
      if (isNodeError(error, 'ENOENT')) return null;
      return null;
    }
  }

  public async save(snapshot: WorkspaceIndexSnapshot): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const temporaryPath = `${this.filePath(snapshot.workspaceId)}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(snapshot)}\n`, 'utf8');
    const { rename } = await import('node:fs/promises');
    await rename(temporaryPath, this.filePath(snapshot.workspaceId));
  }

  public async delete(workspaceId: string): Promise<void> {
    await rm(this.filePath(workspaceId), { force: true });
  }

  private filePath(workspaceId: string): string {
    return path.join(this.directory, `${encodeURIComponent(workspaceId)}.json`);
  }
}

export type WorkspaceIndexWatchOptions = WorkspaceIndexQueueOptions;

/**
 * How long a stored snapshot may back a reuse read before that read reconciles it (#139).
 *
 * Watchers are hints: a hint lost while the host suspended or dropped it is invisible, so a read
 * that only reuses the snapshot could serve a silently stale index for as long as the process
 * lives. Rebuilding at most once per window keeps that repair bounded and needs no per-project
 * timer; only a full rescan refreshes `lastFullScanAt`, so single-path repairs cannot reset it.
 *
 * The repair is skipped when the read asks for a non-`automatic` discovery mode, because the queued
 * rescan always scans in `automatic` mode and would drop the paths such a read asked to include.
 * Those reads keep the aged snapshot and stay `watching_overdue`.
 */
export const SNAPSHOT_RECONCILE_AFTER_MS = 5 * 60_000;

/**
 * How long a read waits after a reconcile attempt that did not refresh the snapshot (#139).
 *
 * The reconcile is lazy: it runs on the read that sees an aged snapshot. If that rescan fails (a
 * permission error, a disappearing root), the snapshot stays aged, so without a bound every
 * following lookup would enqueue another failed full scan. The window keeps the repair bounded and
 * lets a retry after it refresh the data. The watcher itself stays degraded until it is restarted:
 * the queue counts failures cumulatively, so one failed rescan is never forgotten.
 */
export const SNAPSHOT_RECONCILE_RETRY_MS = 60_000;

/** The part of `FSWatcher` this service uses; injected so the collapse path is testable. */
export interface WorkspaceIndexWatcher {
  close(): void;
}

export type WorkspaceIndexWatchFactory = (
  rootPath: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => WorkspaceIndexWatcher;

const defaultWatchFactory: WorkspaceIndexWatchFactory = (rootPath, listener) => watch(rootPath, { recursive: true }, listener);

interface WorkspaceIndexWatcherEntry {
  readonly fileWatcher: WorkspaceIndexWatcher;
  readonly queue: WorkspaceIndexQueue;
}

export interface WorkspaceIndexOptions {
  readonly discovery?: ContextDiscoveryMode;
  readonly rebuild?: boolean;
}

export interface WorkspaceIndexStatus {
  readonly indexed: boolean;
  readonly snapshot: WorkspaceIndexSnapshot | null;
  readonly watcher: WorkspaceIndexQueueStatus | null;
  readonly generation: string | null;
  readonly freshness: 'missing' | 'unverified' | 'watching_clean' | 'watching_pending' | 'watching_degraded' | 'watching_overdue';
  readonly stale: boolean | null;
}

export class WorkspaceIndexService {
  /** #137: content-hash verdict reuse for the derived-evidence gate in `describePath`. */
  private readonly secretClassifications = new SecretClassificationCache();
  private readonly watchers = new Map<string, WorkspaceIndexWatcherEntry>();
  /** When each workspace last had a reconcile attempt, so a failed one is not retried per read. */
  private readonly reconcileAttempts = new Map<string, number>();

  public constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly store: WorkspaceIndexStore = new JsonWorkspaceIndexStore(),
    private readonly watchFactory: WorkspaceIndexWatchFactory = defaultWatchFactory,
  ) {}

  public async indexWorkspace(workspaceId: string, options: WorkspaceIndexOptions = {}): Promise<Result<WorkspaceIndexSnapshot>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    const watcher = this.watchers.get(workspaceId);
    const current = await this.store.load(workspaceId);
    if (options.rebuild !== true && current !== null && watcher !== undefined) {
      const reused = await this.reuseSnapshot(workspaceId, watcher, options);
      if (reused !== null) return ok(reused);
    }
    const entries: WorkspaceIndexEntry[] = [];
    const rootPath = resolveHostPath(workspace.value.realRootPath);
    if (rootPath === null) return err(appError('INVALID_INPUT', 'Workspace root uses a foreign host path syntax'));
    await this.scanDirectory(rootPath, rootPath, entries, options.discovery ?? 'automatic');
    const snapshot = this.snapshotValue(workspace.value, entries, new Date().toISOString());
    await this.store.save(snapshot);
    return ok(snapshot);
  }

  public async indexPath(workspaceId: string, relativePath: string, options: WorkspaceIndexOptions = {}): Promise<Result<WorkspaceIndexSnapshot>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    const normalized = normalizeRelativePath(relativePath);
    if (normalized === '') return this.indexWorkspace(workspaceId, options);
    const rootPath = resolveHostPath(workspace.value.realRootPath);
    const absolutePath = rootPath === null ? null : resolveHostPath(hostPathApi(process.platform).join(rootPath, normalized));
    if (rootPath === null || absolutePath === null) return err(appError('INVALID_INPUT', 'Index path uses a foreign host path syntax'));
    if (!isHostPathWithin(rootPath, absolutePath)) return err(appError('PATH_OUTSIDE_WORKSPACE', 'Index path is outside workspace'));
    const current = await this.store.load(workspaceId) ?? this.snapshotValue(workspace.value, []);
    const discovery = options.discovery ?? 'automatic';
    if (!classifyContextPath(normalized, discovery).discoverable) return ok(current);
    const remaining = current.entries.filter((entry) => entry.relativePath !== normalized && !entry.relativePath.startsWith(`${normalized}/`));
    try {
      const metadata = await stat(absolutePath);
      const additions: WorkspaceIndexEntry[] = [];
      if (metadata.isDirectory()) await this.scanDirectory(rootPath, absolutePath, additions, discovery);
      else additions.push(await this.describePath(rootPath, absolutePath, metadata));
      const snapshot = this.snapshotValue(workspace.value, [...remaining, ...additions], current.lastFullScanAt);
      await this.store.save(snapshot);
      return ok(snapshot);
    } catch (error: unknown) {
      if (!isNodeError(error, 'ENOENT')) return err(appError('INTERNAL_ERROR', 'Workspace index update failed'));
      const snapshot = this.snapshotValue(workspace.value, remaining, current.lastFullScanAt);
      await this.store.save(snapshot);
      return ok(snapshot);
    }
  }

  public async removePath(workspaceId: string, relativePath: string): Promise<Result<WorkspaceIndexSnapshot>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    const normalized = normalizeRelativePath(relativePath);
    const current = await this.store.load(workspaceId) ?? this.snapshotValue(workspace.value, []);
    const entries = current.entries.filter((entry) => entry.relativePath !== normalized && !entry.relativePath.startsWith(`${normalized}/`));
    const snapshot = this.snapshotValue(workspace.value, entries, current.lastFullScanAt);
    await this.store.save(snapshot);
    return ok(snapshot);
  }

  public async snapshot(workspaceId: string): Promise<Result<WorkspaceIndexSnapshot | null>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    return ok(await this.store.load(workspace.value.id));
  }

  /**
   * The read path for callers that serve the stored snapshot instead of rebuilding it: the index
   * queries (`symbol_search`, `find_definition`, and their siblings) and the other tools that read
   * entries out of the index answer from here.
   *
   * `indexWorkspace` cannot be used for that: with no watcher it scans the whole tree, so a cold
   * rebuild on every lookup would be a full directory walk per query. A live watcher is the case
   * that can lose hints silently, so an aged snapshot is reconciled through the queue exactly as a
   * reuse read is (#139). Without a watcher nothing is expected to update the snapshot, and
   * `status()` reports it `unverified`; scanning here would turn every lookup into a directory
   * walk, so the snapshot is served as stored.
   */
  public async readSnapshot(workspaceId: string, options: WorkspaceIndexOptions = {}): Promise<Result<WorkspaceIndexSnapshot | null>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    const watcher = this.watchers.get(workspaceId);
    if (watcher === undefined) return ok(await this.store.load(workspace.value.id));
    return ok(await this.reuseSnapshot(workspace.value.id, watcher, options));
  }

  /**
   * The shared reuse path (#139). A snapshot older than the reconcile window may have missed watcher
   * hints outright, so answering from it would serve state nobody verified. The scan runs through the
   * queue: it owns scan exclusivity, and a scan beside a path worker could save an older read over
   * the worker's newer one, which is the race the queue's rescan entry exists to prevent.
   *
   * The queued rescan always scans in `automatic` mode, which would drop the ignored subtrees an
   * explicit caller asked to include, so such a read keeps the aged snapshot and stays
   * `watching_overdue`. A caller-driven rebuild still honours its own discovery mode.
   */
  private async reuseSnapshot(workspaceId: string, watcher: WorkspaceIndexWatcherEntry, options: WorkspaceIndexOptions): Promise<WorkspaceIndexSnapshot | null> {
    await watcher.queue.drain();
    const refreshed = await this.store.load(workspaceId);
    if (refreshed === null || !snapshotNeedsReconcile(refreshed)) return refreshed;
    if ((options.discovery ?? 'automatic') !== 'automatic') return refreshed;
    const attemptedAt = this.reconcileAttempts.get(workspaceId);
    if (attemptedAt !== undefined && Date.now() - attemptedAt < SNAPSHOT_RECONCILE_RETRY_MS) return refreshed;
    // Stamped before the scan so a concurrent reader skips its own attempt and serves the aged
    // snapshot, then re-stamped when it finishes: the window must start at completion, or a scan
    // longer than the window would leave the next read already past it and the retry would survive.
    this.reconcileAttempts.set(workspaceId, Date.now());
    let reconciled: WorkspaceIndexSnapshot | null = null;
    try {
      watcher.queue.enqueue({ relativePath: WORKSPACE_RESCAN_PATH, kind: 'change' });
      await watcher.queue.drain();
      reconciled = await this.store.load(workspaceId);
    } finally {
      // Only a rescan that refreshed the full-scan stamp ends the backoff; a failed one keeps the
      // aged snapshot, so the workspace needs another attempt once the window elapses.
      if (reconciled !== null && !snapshotNeedsReconcile(reconciled)) this.reconcileAttempts.delete(workspaceId);
      else this.reconcileAttempts.set(workspaceId, Date.now());
    }
    return reconciled;
  }

  public async status(workspaceId: string): Promise<Result<WorkspaceIndexStatus>> {
    const snapshot = await this.snapshot(workspaceId);
    if (!snapshot.ok) return snapshot;
    const watcher = this.watchers.get(workspaceId)?.queue.status() ?? null;
    const freshness = indexFreshness(snapshot.value, watcher);
    return ok({
      indexed: snapshot.value !== null,
      snapshot: snapshot.value,
      watcher,
      generation: snapshot.value === null ? null : snapshotGeneration(snapshot.value),
      freshness: freshness.state,
      stale: freshness.stale,
    });
  }

  public async startWatch(workspaceId: string, options: WorkspaceIndexWatchOptions = {}): Promise<Result<WorkspaceIndexStatus>> {
    const workspace = await this.resolve(workspaceId);
    if (!workspace.ok) return workspace;
    await this.stopWatch(workspaceId);
    const queue = new WorkspaceIndexQueue(async (event) => {
      const applied = await this.applyWatchEvent(workspaceId, event);
      // A repair that did nothing must not look healthy: `failedEvents` is what degrades freshness.
      if (!applied.ok) throw new Error(`${applied.error.code}: ${applied.error.message}`);
    }, options);
    let fileWatcher: WorkspaceIndexWatcher;
    try {
      fileWatcher = this.watchFactory(workspace.value.realRootPath, (_eventType, filename) => {
        if (filename === null) return;
        const relativePath = filename.toString();
        if (!classifyContextPath(relativePath, 'automatic').discoverable) return;
        queue.enqueue({ relativePath, kind: 'change' });
      });
    } catch {
      return err(appError('INTERNAL_ERROR', 'Workspace watcher could not be started'));
    }
    this.watchers.set(workspaceId, { fileWatcher, queue });
    return this.status(workspaceId);
  }

  public async stopWatch(workspaceId: string): Promise<Result<{ readonly stopped: boolean }>> {
    // Cleared before the early return so a workspace that is watched again starts a fresh window
    // instead of inheriting the attempt recorded under the previous watcher. `startWatch` stops the
    // old watcher first, so this is what gives the restart its attempt.
    this.reconcileAttempts.delete(workspaceId);
    const watcher = this.watchers.get(workspaceId);
    if (watcher === undefined) return ok({ stopped: false });
    watcher.fileWatcher.close();
    await watcher.queue.drain();
    this.watchers.delete(workspaceId);
    return ok({ stopped: true });
  }

  /**
   * Apply one already-coalesced watcher event (#139).
   *
   * Exposed so the host watcher and its tests share one rule. A hint never becomes evidence here:
   * `indexPath` re-reads the path and hashes it, and a `delete` only removes what the snapshot
   * already had. The `WORKSPACE_RESCAN_PATH` entry is the queue's overflow repair and runs the
   * authoritative full scan. `rebuild: true` is required because the default reuse path calls
   * `queue.drain()` — which would wait on the worker that is calling it.
   */
  public async applyWatchEvent(workspaceId: string, event: WorkspaceIndexEvent): Promise<Result<WorkspaceIndexSnapshot>> {
    if (event.relativePath === WORKSPACE_RESCAN_PATH) return this.indexWorkspace(workspaceId, { rebuild: true });
    if (event.kind === 'delete') return this.removePath(workspaceId, event.relativePath);
    return this.indexPath(workspaceId, event.relativePath);
  }

  public async forgetWorkspace(workspaceId: string): Promise<void> {
    await this.stopWatch(workspaceId);
    await this.store.delete?.(workspaceId);
  }

  public async close(): Promise<void> {
    for (const workspaceId of [...this.watchers.keys()]) await this.stopWatch(workspaceId);
  }

  private async resolve(workspaceId: string): Promise<Result<Workspace>> {
    const workspace = await this.workspaces.get(workspaceId);
    return workspace === null ? err(appError('WORKSPACE_NOT_FOUND', 'Workspace was not found')) : ok(workspace);
  }

  private async scanDirectory(rootPath: string, directoryPath: string, entries: WorkspaceIndexEntry[], discovery: ContextDiscoveryMode): Promise<void> {
    const api = hostPathApi(process.platform);
    const directoryRelativePath = normalizeRelativePath(api.relative(rootPath, directoryPath));
    if (directoryRelativePath !== '' && !classifyContextPath(directoryRelativePath, discovery).discoverable) return;
    if (directoryRelativePath !== '') entries.push(await this.describePath(rootPath, directoryPath, await stat(directoryPath)));
    const children = await readdir(directoryPath, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const childPath = api.join(directoryPath, child.name);
      const childRelativePath = normalizeRelativePath(api.relative(rootPath, childPath));
      if (!classifyContextPath(childRelativePath, discovery).discoverable) continue;
      if (child.isDirectory()) await this.scanDirectory(rootPath, childPath, entries, discovery);
      else if (child.isSymbolicLink()) entries.push(await this.describePath(rootPath, childPath, await statOrLstat(childPath, true)));
      else entries.push(await this.describePath(rootPath, childPath, await stat(childPath)));
    }
  }

  private async describePath(rootPath: string, absolutePath: string, metadata: Awaited<ReturnType<typeof stat>>): Promise<WorkspaceIndexEntry> {
    const relativePath = normalizeRelativePath(hostPathApi(process.platform).relative(rootPath, absolutePath));
    const indexedAt = new Date().toISOString();
    if (metadata.isDirectory()) return { relativePath, kind: 'directory', size: 0, mtimeMs: Number(metadata.mtimeMs), contentHash: null, gitBlobSha: null, language: null, isTest: false, symbols: [], imports: [], exports: [], functions: [], classes: [], interfaces: [], indexedAt };
    if (metadata.isSymbolicLink()) return { relativePath, kind: 'symlink', size: Number(metadata.size), mtimeMs: Number(metadata.mtimeMs), contentHash: null, gitBlobSha: null, language: languageFor(relativePath), isTest: isTestPath(relativePath), symbols: [], imports: [], exports: [], functions: [], classes: [], interfaces: [], indexedAt };
    const content = await readFile(absolutePath);
    const contentHash = createHash('sha256').update(content).digest('hex');
    const gitBlobSha = createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex');
    const text = content.includes(0) ? null : content.toString('utf8');
    // #137: a secret-bearing file keeps its identity/hashes but persists no derived
    // evidence (symbols, imports, package metadata) — extraction happens only on
    // text already past the gate. No suppressions here: over-exclusion is the safe
    // direction, and this service has no settings source to read them from.
    if (text !== null && this.secretClassifications.classify(text).classification === 'secret-bearing') {
      return {
        relativePath, kind: 'file', size: Number(metadata.size), mtimeMs: Number(metadata.mtimeMs),
        contentHash, gitBlobSha, language: languageFor(relativePath), isTest: isTestPath(relativePath),
        symbols: [], imports: [], exports: [], functions: [], classes: [], interfaces: [], indexedAt,
      };
    }
    const symbols = text === null ? [] : unique([...matchAll(text, /\b(?:function|class|interface|type|const|let|var)\s+([A-Za-z_$][\w$]*)/g)]);
    const functions = text === null ? [] : unique([...matchAll(text, /\bfunction\s+([A-Za-z_$][\w$]*)/g), ...matchAll(text, /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g)]);
    const classes = text === null ? [] : unique([...matchAll(text, /\bclass\s+([A-Za-z_$][\w$]*)/g)]);
    const interfaces = text === null ? [] : unique([...matchAll(text, /\binterface\s+([A-Za-z_$][\w$]*)/g)]);
    const imports = text === null ? [] : unique([...matchAll(text, /\bimport[^'"\n]*from\s*['"]([^'"]+)['"]/g), ...matchAll(text, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)]);
    const exports = text === null ? [] : unique([...matchAll(text, /\bexport\s+(?:default\s+)?(?:function|class|const|let|var|interface|type)?\s*([A-Za-z_$][\w$]*)?/g)].filter((value) => value.length > 0));
    const packageMetadata = path.basename(relativePath).toLowerCase() === 'package.json' && text !== null ? parsePackageMetadata(text) : undefined;
    return {
      relativePath,
      kind: 'file',
      size: Number(metadata.size),
      mtimeMs: Number(metadata.mtimeMs),
      contentHash,
      gitBlobSha,
      language: languageFor(relativePath),
      isTest: isTestPath(relativePath),
      ...(packageMetadata === undefined ? {} : { packageMetadata }),
      symbols,
      imports,
      exports,
      functions,
      classes,
      interfaces,
      indexedAt,
    };
  }

  private snapshotValue(workspace: Workspace, entries: readonly WorkspaceIndexEntry[], lastFullScanAt?: string): WorkspaceIndexSnapshot {
    return {
      version: 1,
      workspaceId: workspace.id,
      rootPath: workspace.realRootPath,
      indexedAt: new Date().toISOString(),
      ...(lastFullScanAt === undefined ? {} : { lastFullScanAt }),
      entries: [...entries].sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    };
  }
}

/**
 * Whether a stored snapshot is old enough that its watcher hints cannot be trusted (#139).
 *
 * An unreadable `indexedAt` fails closed: rebuild rather than reuse a snapshot whose age is unknown.
 */
function snapshotNeedsReconcile(snapshot: WorkspaceIndexSnapshot): boolean {
  const scannedAt = Date.parse(snapshot.lastFullScanAt ?? snapshot.indexedAt);
  return Number.isNaN(scannedAt) || Date.now() - scannedAt > SNAPSHOT_RECONCILE_AFTER_MS;
}

function snapshotGeneration(snapshot: WorkspaceIndexSnapshot): string {
  const identity = snapshot.entries.map((entry) => [entry.relativePath, entry.kind, entry.mtimeMs, entry.size, entry.contentHash]);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function indexFreshness(
  snapshot: WorkspaceIndexSnapshot | null,
  watcher: WorkspaceIndexQueueStatus | null,
): { readonly state: WorkspaceIndexStatus['freshness']; readonly stale: boolean | null } {
  if (snapshot === null) return { state: 'missing', stale: null };
  if (watcher === null) return { state: 'unverified', stale: null };
  if (watcher.failedEvents > 0) return { state: 'watching_degraded', stale: true };
  if (watcher.pendingEvents > 0 || watcher.activeWorkers > 0) return { state: 'watching_pending', stale: true };
  // A quiet watcher over an aged full scan is exactly the silent-gap case: hints may have been
  // lost, so the index cannot be advertised as clean until a read reconciles it (#139).
  if (snapshotNeedsReconcile(snapshot)) return { state: 'watching_overdue', stale: true };
  return { state: 'watching_clean', stale: false };
}

function normalizeRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
}

function languageFor(relativePath: string): string | null {
  const extension = path.extname(relativePath).toLowerCase();
  const languages: Readonly<Record<string, string>> = { '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.mjs': 'javascript', '.cjs': 'javascript', '.py': 'python', '.json': 'json', '.md': 'markdown', '.yml': 'yaml', '.yaml': 'yaml' };
  return languages[extension] ?? null;
}

function isTestPath(relativePath: string): boolean {
  return /(^|[/\\])(__tests__|tests?)([/\\]|$)|\.(test|spec)\.[^.]+$/i.test(relativePath);
}

function matchAll(text: string, expression: RegExp): string[] {
  return [...text.matchAll(expression)].map((match) => match[1]).filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function parsePackageMetadata(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    return {
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
      ...(typeof record.version === 'string' ? { version: record.version } : {}),
      ...(typeof record.scripts === 'object' && record.scripts !== null ? { scripts: record.scripts } : {}),
      ...(typeof record.dependencies === 'object' && record.dependencies !== null ? { dependencies: record.dependencies } : {}),
      ...(typeof record.devDependencies === 'object' && record.devDependencies !== null ? { devDependencies: record.devDependencies } : {}),
    };
  } catch {
    return undefined;
  }
}

async function statOrLstat(filePath: string, lstat: boolean): Promise<Awaited<ReturnType<typeof stat>>> {
  if (!lstat) return stat(filePath);
  const { lstat: readLinkStats } = await import('node:fs/promises');
  return readLinkStats(filePath);
}

function isSnapshot(value: unknown): value is WorkspaceIndexSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.version === 1 && typeof record.workspaceId === 'string' && typeof record.rootPath === 'string' && Array.isArray(record.entries);
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code;
}
