import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Workspace, WorkspaceRepository } from '@unified-mpc/workspace';
import { JsonWorkspaceIndexStore, SNAPSHOT_RECONCILE_AFTER_MS, SNAPSHOT_RECONCILE_RETRY_MS, WorkspaceIndexService } from './workspace-index.js';
import { WORKSPACE_RESCAN_PATH } from './workspace-index-queue.js';

function fixtureRepository(workspace: Workspace): WorkspaceRepository {
  return {
    async list(): Promise<Workspace[]> { return [workspace]; },
    async get(id: string): Promise<Workspace | null> { return id === workspace.id ? workspace : null; },
    async insert(): Promise<void> { return undefined; },
    async delete(): Promise<void> { return undefined; },
  };
}

describe('WorkspaceIndexService', () => {
  // A frozen clock must not outlive the test that installed it: the fake-timer tests restore it on
  // their own path, and this covers an assertion that throws before they reach that line.
  afterEach(() => { vi.useRealTimers(); });

  it('indexes source and metadata paths by default while allowing an explicit ignored subtree', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-'));
    await mkdir(path.join(root, '.git'), { recursive: true });
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'fixture'), { recursive: true });
    await writeFile(path.join(root, '.env'), 'TOKEN=fixture\n');
    await writeFile(path.join(root, '.git', 'config'), '[core]\n');
    await writeFile(path.join(root, 'dist', 'app.js'), 'export const built = true;\n');
    await writeFile(path.join(root, 'node_modules', 'fixture', 'index.js'), 'module.exports = 1;\n');
    await writeFile(path.join(root, 'src.ts'), 'export function answer(): number { return 42; }\n');
    const workspace: Workspace = {
      id: 'workspace-1', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(fixtureRepository(workspace), store);

    const result = await service.indexWorkspace(workspace.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const paths = result.value.entries.map((entry) => entry.relativePath);
    expect(paths).toEqual(expect.arrayContaining(['.env', 'src.ts']));
    expect(paths).not.toEqual(expect.arrayContaining(['.git', '.git/config', 'dist', 'dist/app.js', 'node_modules', 'node_modules/fixture/index.js']));
    expect(result.value.entries.find((entry) => entry.relativePath === 'src.ts')?.functions).toContain('answer');
    expect((await service.snapshot(workspace.id)).ok).toBe(true);
    const initialStatus = await service.status(workspace.id);
    expect(initialStatus.ok).toBe(true);
    if (initialStatus.ok) {
      expect(initialStatus.value).toMatchObject({
        indexed: true,
        freshness: 'unverified',
        stale: null,
        watcher: null,
      });
      expect(initialStatus.value.generation).toMatch(/^[a-f0-9]{64}$/);
    }

    await writeFile(path.join(root, 'src.ts'), 'export function updated(): string { return "ok"; }\n');
    const update = await service.indexPath(workspace.id, 'src.ts');
    expect(update.ok).toBe(true);
    if (!update.ok) return;
    expect(update.value.entries.find((entry) => entry.relativePath === 'src.ts')?.functions).toContain('updated');
    expect(update.value.entries.find((entry) => entry.relativePath === 'src.ts')?.functions).not.toContain('answer');

    const explicit = await service.indexPath(workspace.id, 'node_modules', { discovery: 'explicit' });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.value.entries.map((entry) => entry.relativePath)).toEqual(expect.arrayContaining(['node_modules', 'node_modules/fixture/index.js']));
  });

  it('persists no derived evidence for a secret-bearing file (#137)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-secret-'));
    await writeFile(
      path.join(root, 'seeded.ts'),
      'import { x } from "./dep.js";\nexport function leaked(): string { return "AKIAIOSFODNN7EXAMPLE"; }\n',
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'fixture', scripts: { deploy: 'echo AKIAIOSFODNN7EXAMPLE' } })}\n`,
    );
    await writeFile(path.join(root, 'clean.ts'), 'import { y } from "./dep.js";\nexport function clean(): number { return 1; }\n');
    const workspace: Workspace = {
      id: 'workspace-secret', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const service = new WorkspaceIndexService(fixtureRepository(workspace), new JsonWorkspaceIndexStore(path.join(root, 'index-store')));

    const result = await service.indexWorkspace(workspace.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const seeded = result.value.entries.find((entry) => entry.relativePath === 'seeded.ts');
    expect(seeded).toBeDefined();
    expect(seeded?.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(seeded?.symbols).toEqual([]);
    expect(seeded?.functions).toEqual([]);
    expect(seeded?.imports).toEqual([]);
    expect(seeded?.exports).toEqual([]);
    const pkg = result.value.entries.find((entry) => entry.relativePath === 'package.json');
    expect(pkg).toBeDefined();
    expect(pkg?.packageMetadata).toBeUndefined();
    expect(pkg?.symbols).toEqual([]);
    const clean = result.value.entries.find((entry) => entry.relativePath === 'clean.ts');
    expect(clean?.functions).toContain('clean');
    expect(clean?.imports).toContain('./dep.js');
  });

  it('forgets a workspace snapshot when its registration is relinked or archived', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-forget-'));
    const workspace: Workspace = {
      id: 'workspace-forget', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const service = new WorkspaceIndexService(fixtureRepository(workspace), new JsonWorkspaceIndexStore(path.join(root, 'index-store')));

    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });
    await service.forgetWorkspace(workspace.id);
    await expect(service.snapshot(workspace.id)).resolves.toMatchObject({ ok: true, value: null });
  });

  it('runs the authoritative full scan for a rescan event (#139)', async () => {
    // The queue emits this one entry when a burst is collapsed, so the repair must see paths no
    // hint ever named.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-rescan-'));
    await writeFile(path.join(root, 'src.ts'), 'export const known = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-rescan', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const service = new WorkspaceIndexService(fixtureRepository(workspace), new JsonWorkspaceIndexStore(path.join(root, 'index-store')));
    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });

    await writeFile(path.join(root, 'late.ts'), 'export const late = 1;\n');
    const rescanned = await service.applyWatchEvent(workspace.id, { relativePath: WORKSPACE_RESCAN_PATH, kind: 'change' });
    expect(rescanned.ok).toBe(true);
    if (!rescanned.ok) return;
    expect(rescanned.value.entries.map((entry) => entry.relativePath)).toEqual(expect.arrayContaining(['late.ts', 'src.ts']));
  });

  it('runs a collapsed burst rescan from inside the queue without deadlocking (#139)', async () => {
    // The rescan entry is applied by the queue worker. `indexWorkspace` normally reuses the stored
    // snapshot while a watcher exists, and that path calls `queue.drain()` — which would wait on the
    // worker that is calling it. This pins the `rebuild: true` escape hatch.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-collapse-'));
    await writeFile(path.join(root, 'src.ts'), 'export const known = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-collapse', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    let listener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
    let closed = false;
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      new JsonWorkspaceIndexStore(path.join(root, 'index-store')),
      (_rootPath, emit): { close(): void } => {
        listener = emit;
        return { close: (): void => { closed = true; } };
      },
    );
    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });
    await expect(service.startWatch(workspace.id, { debounceMs: 0, concurrency: 1, maxPendingEvents: 1 }))
      .resolves.toMatchObject({ ok: true });

    listener?.('change', 'first.ts');
    listener?.('change', 'second.ts');
    const status = await service.status(workspace.id);
    expect(status).toMatchObject({ ok: true, value: { watcher: { droppedEvents: 2 } } });

    // Draining runs the rescan worker to completion; without the rebuild path this never resolves.
    await service.stopWatch(workspace.id);
    expect(closed).toBe(true);
  });

  it('reports a watcher event that could not be applied as a failure (#139)', async () => {
    // A repair that did nothing must not leave `freshness` at `watching_clean`.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-failed-event-'));
    await writeFile(path.join(root, 'src.ts'), 'export const known = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-failed-event', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    let listener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      new JsonWorkspaceIndexStore(path.join(root, 'index-store')),
      (_rootPath, emit): { close(): void } => {
        listener = emit;
        return { close: (): void => undefined };
      },
    );
    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });
    await expect(service.startWatch(workspace.id, { debounceMs: 0, concurrency: 1 })).resolves.toMatchObject({ ok: true });

    // `indexPath` rejects a path outside the root with `PATH_OUTSIDE_WORKSPACE`.
    listener?.('change', '../escape.ts');
    await vi.waitFor(async () => {
      await expect(service.status(workspace.id)).resolves.toMatchObject({
        ok: true,
        value: { freshness: 'watching_degraded', stale: true },
      });
    });
    await service.stopWatch(workspace.id);
  });

  it('treats a change event as a hint: unchanged bytes keep the generation (#139)', async () => {    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-hint-'));
    await writeFile(path.join(root, 'src.ts'), 'export const answer = 42;\n');
    const workspace: Workspace = {
      id: 'workspace-hint', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const service = new WorkspaceIndexService(fixtureRepository(workspace), new JsonWorkspaceIndexStore(path.join(root, 'index-store')));
    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });
    const before = await service.status(workspace.id);
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    // The event names the path but the bytes are the same, so content keeps the generation.
    await expect(service.applyWatchEvent(workspace.id, { relativePath: 'src.ts', kind: 'change' })).resolves.toMatchObject({ ok: true });
    const after = await service.status(workspace.id);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.generation).toBe(before.value.generation);
  });

  it('removes a path when a delete event names it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-delete-'));
    await writeFile(path.join(root, 'gone.ts'), 'export const gone = 1;\n');
    await writeFile(path.join(root, 'stay.ts'), 'export const stay = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-delete', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const service = new WorkspaceIndexService(fixtureRepository(workspace), new JsonWorkspaceIndexStore(path.join(root, 'index-store')));
    await expect(service.indexWorkspace(workspace.id)).resolves.toMatchObject({ ok: true });

    await rm(path.join(root, 'gone.ts'));
    const removed = await service.applyWatchEvent(workspace.id, { relativePath: 'gone.ts', kind: 'delete' });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    const paths = removed.value.entries.map((entry) => entry.relativePath);
    expect(paths).not.toContain('gone.ts');
    expect(paths).toContain('stay.ts');
  });

  it('reconciles a snapshot older than the reconcile window (#139)', async () => {
    // A watcher can miss a hint outright (suspend, platform drop). An aged snapshot is the only
    // evidence of that gap, so a reuse read must rebuild instead of serving it.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-reconcile-'));
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-reconcile', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    // A real watcher would react to the index store's own writes and feed the queue forever.
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id);

    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    // Only the full-scan stamp is aged: `indexedAt` stays fresh, so an age check that regressed to
    // `indexedAt` would not reconcile and this test would fail.
    const backdated = new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString();
    await store.save({ ...stored, indexedAt: new Date().toISOString(), lastFullScanAt: backdated });
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');

    // The watcher is running but never saw the edit; only reconciliation can repair the snapshot.
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });
    // A quiet watcher over an aged scan must not advertise the index as clean.
    await expect(service.status(workspace.id)).resolves.toMatchObject({
      ok: true,
      value: { freshness: 'watching_overdue', stale: true },
    });
    const before = await service.status(workspace.id);
    const reconciled = await service.indexWorkspace(workspace.id);
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok || !before.ok) return;
    expect(reconciled.value.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols).toContain('fresh');
    expect(reconciled.value.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols).not.toContain('stale');
    // The rebuild is routed through the queue, not run inline beside path workers.
    expect(before.value.watcher?.enqueuedEvents ?? 0).toBeLessThan((await service.status(workspace.id)).value?.watcher?.enqueuedEvents ?? 0);
    await service.stopWatch(workspace.id);
  });

  it('does not reconcile an aged snapshot through a different discovery mode (#139)', async () => {
    // The queued rescan scans in `automatic` mode, so routing an explicit caller through it would
    // drop the ignored subtrees that caller asked to include. Such a read stays overdue instead.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-reconcile-explicit-'));
    await mkdir(path.join(root, 'node_modules', 'fixture'), { recursive: true });
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    await writeFile(path.join(root, 'node_modules', 'fixture', 'index.js'), 'export const kept = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-reconcile-explicit', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    // An explicit scan is the only way the ignored subtree reaches the snapshot.
    await service.indexWorkspace(workspace.id, { discovery: 'explicit' });
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    expect(stored.entries.map((entry) => entry.relativePath)).toContain('node_modules/fixture/index.js');
    const backdated = new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString();
    await store.save({ ...stored, indexedAt: new Date().toISOString(), lastFullScanAt: backdated });
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });

    const reused = await service.indexWorkspace(workspace.id, { discovery: 'explicit' });
    expect(reused.ok).toBe(true);
    if (!reused.ok) return;
    expect(reused.value.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols).toContain('stale');
    // The motivating data loss: an automatic rescan would have dropped the ignored subtree.
    expect(reused.value.entries.map((entry) => entry.relativePath)).toContain('node_modules/fixture/index.js');
    await expect(service.status(workspace.id)).resolves.toMatchObject({ ok: true, value: { freshness: 'watching_overdue', stale: true } });
    await service.stopWatch(workspace.id);
  });

  it('reconciles an aged snapshot for a snapshot-reading query (#139)', async () => {
    // These queries serve the stored snapshot, so without this route an aged snapshot after a lost
    // watcher hint would answer them for the life of the process.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-read-reconcile-'));
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-read-reconcile', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id);
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    const backdated = new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString();
    await store.save({ ...stored, indexedAt: new Date().toISOString(), lastFullScanAt: backdated });
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });

    const before = await service.status(workspace.id);
    const read = await service.readSnapshot(workspace.id);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value).not.toBeNull();
    if (read.value === null || !before.ok) return;
    expect(read.value.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols).toContain('fresh');
    // Routed through the queue, like the other reuse read: `status()` never repairs, so a diff here
    // can only come from the rescan entry.
    expect(before.value.watcher?.enqueuedEvents ?? 0).toBeLessThan((await service.status(workspace.id)).value?.watcher?.enqueuedEvents ?? 0);
    await service.stopWatch(workspace.id);
  });

  it('bounds the retry of a rescan that did not refresh the snapshot (#139)', async () => {
    // The reconcile runs on the read, so a rescan that keeps failing would enqueue another full scan
    // on every lookup. One attempt per window keeps the repair bounded: the snapshot stays stale and
    // the watcher degraded, and the next window retries.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-reconcile-retry-'));
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-reconcile-retry', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    class FailingStore extends JsonWorkspaceIndexStore {
      public failing = false;
      /** Runs before a failing save, so a test can model a scan that outlasts the retry window. */
      public beforeFailingSave: (() => void) | undefined;
      public override async save(snapshot: Parameters<JsonWorkspaceIndexStore['save']>[0]): Promise<void> {
        if (this.failing) {
          this.beforeFailingSave?.();
          throw new Error('save failed');
        }
        await super.save(snapshot);
      }
    }
    const store = new FailingStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id);
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    const backdated = new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString();
    await store.save({ ...stored, indexedAt: new Date().toISOString(), lastFullScanAt: backdated });
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });

    store.failing = true;
    const first = await service.readSnapshot(workspace.id);
    expect(first.ok).toBe(true);
    // A failed rescan must still serve the stored snapshot; returning null reads as "unindexed".
    expect(first.ok ? first.value?.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols : null).toContain('stale');
    const afterFirst = await service.status(workspace.id);
    // A failed rescan degrades the watcher and leaves the snapshot stale; it never reads clean.
    expect(afterFirst).toMatchObject({ ok: true, value: { freshness: 'watching_degraded', stale: true } });
    const firstWatcher = afterFirst.ok ? afterFirst.value.watcher : null;
    expect(firstWatcher?.failedEvents).toBe(1);

    // Same window: no second rescan, even though the snapshot is still aged.
    const second = await service.readSnapshot(workspace.id);
    expect(second.ok).toBe(true);
    const afterSecond = await service.status(workspace.id);
    const secondWatcher = afterSecond.ok ? afterSecond.value.watcher : null;
    expect(secondWatcher?.enqueuedEvents).toBe(firstWatcher?.enqueuedEvents);
    expect(secondWatcher?.failedEvents).toBe(1);

    // Once the window has elapsed the next read retries. The window is measured from the attempt's
    // completion: this failing scan outlasts the window itself, and the read right after it must
    // still be suppressed. Stamping at the start would leave that read already past the window.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() + SNAPSHOT_RECONCILE_RETRY_MS + 1));
      store.beforeFailingSave = (): void => { vi.setSystemTime(new Date(Date.now() + SNAPSHOT_RECONCILE_RETRY_MS * 2)); };
      const retried = await service.readSnapshot(workspace.id);
      expect(retried.ok).toBe(true);
      expect(retried.ok ? retried.value?.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols : null).toContain('stale');
      const afterRetry = await service.status(workspace.id);
      const retryWatcher = afterRetry.ok ? afterRetry.value.watcher : null;
      expect(retryWatcher?.enqueuedEvents ?? 0).toBeGreaterThan(secondWatcher?.enqueuedEvents ?? 0);
      expect(retryWatcher?.failedEvents).toBe(2);

      const suppressedAfterSlowScan = await service.readSnapshot(workspace.id);
      expect(suppressedAfterSlowScan.ok).toBe(true);
      const afterSlowScan = await service.status(workspace.id);
      expect(afterSlowScan.ok ? afterSlowScan.value.watcher?.enqueuedEvents : null).toBe(retryWatcher?.enqueuedEvents);

      // A rescan that saves now refreshes the data and ends the backoff, so the next read must not
      // scan again. The watcher still reads degraded: the queue counts the earlier failures for the
      // life of the watcher, which a restart is what clears.
      await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
      store.failing = false;
      store.beforeFailingSave = undefined;
      vi.setSystemTime(new Date(Date.now() + SNAPSHOT_RECONCILE_RETRY_MS + 1));
      const reconciled = await service.readSnapshot(workspace.id);
      expect(reconciled.ok).toBe(true);
      expect(reconciled.ok ? reconciled.value?.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols : null).toContain('fresh');
      const afterReconcile = await service.status(workspace.id);
      expect(afterReconcile).toMatchObject({ ok: true, value: { freshness: 'watching_degraded', stale: true } });
      const reconciledWatcher = afterReconcile.ok ? afterReconcile.value.watcher : null;
      expect(reconciledWatcher?.enqueuedEvents ?? 0).toBeGreaterThan(retryWatcher?.enqueuedEvents ?? 0);
      const settled = await service.readSnapshot(workspace.id);
      expect(settled.ok).toBe(true);
      const afterSettled = await service.status(workspace.id);
      expect(afterSettled.ok ? afterSettled.value.watcher?.enqueuedEvents : null).toBe(reconciledWatcher?.enqueuedEvents);
    } finally {
      vi.useRealTimers();
      await service.stopWatch(workspace.id);
    }
  });

  it('gives a restarted watcher a fresh reconcile attempt (#139)', async () => {
    // The retry window is per watcher, not per workspace: stopping and restarting must not inherit
    // the attempt a failed read recorded, or a restart could not recover until the old window ran out.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-reconcile-restart-'));
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-reconcile-restart', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    class FailingStore extends JsonWorkspaceIndexStore {
      public failing = false;
      public override async save(snapshot: Parameters<JsonWorkspaceIndexStore['save']>[0]): Promise<void> {
        if (this.failing) throw new Error('save failed');
        await super.save(snapshot);
      }
    }
    const store = new FailingStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id);
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    await store.save({
      ...stored,
      indexedAt: new Date().toISOString(),
      lastFullScanAt: new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString(),
    });
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });

    // Freeze the clock across the failed attempt and the restart: the window must not expire
    // between them, or a slow runner would pass this test with the clear removed.
    vi.useFakeTimers({ toFake: ['Date'] });
    store.failing = true;
    await expect(service.readSnapshot(workspace.id)).resolves.toMatchObject({ ok: true });
    // Pin the precondition: that read must have run the rescan once and failed it, which is what
    // records the attempt the restart has to escape.
    const attempted = await service.status(workspace.id);
    const attemptedWatcher = attempted.ok ? attempted.value.watcher : null;
    expect(attemptedWatcher?.enqueuedEvents).toBe(1);
    expect(attemptedWatcher?.failedEvents).toBe(1);
    await expect(service.stopWatch(workspace.id)).resolves.toMatchObject({ ok: true, value: { stopped: true } });

    // Restart right away, still inside the window the failed attempt recorded: the new watcher must
    // reconcile on its first aged read instead of inheriting the suppression.
    store.failing = false;
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });
    const read = await service.readSnapshot(workspace.id);
    expect(read.ok ? read.value?.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols : null).toContain('fresh');
    const after = await service.status(workspace.id);
    expect(after.ok ? after.value.watcher?.enqueuedEvents : null).toBe(1);
    vi.useRealTimers();
    await service.stopWatch(workspace.id);
  });

  it('does not reconcile a fresh snapshot for a read (#139)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-read-fresh-'));
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-read-fresh', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id);
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });
    const before = await service.status(workspace.id);

    const read = await service.readSnapshot(workspace.id);
    expect(read.ok).toBe(true);
    if (!read.ok || !before.ok) return;
    // A watcher inside the window is the clean case: no rescan, so the counter cannot move.
    expect(before.value.watcher?.enqueuedEvents ?? 0).toBe((await service.status(workspace.id)).value?.watcher?.enqueuedEvents ?? 0);
    expect(read.value?.entries.map((entry) => entry.relativePath)).toContain('src.ts');
    await service.stopWatch(workspace.id);
  });

  it('does not reconcile an aged snapshot through a different discovery mode on a read (#139)', async () => {
    // Same exemption as `indexWorkspace`: the queued rescan scans in `automatic` mode and would drop
    // the ignored subtree an explicit caller asked to include.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-read-explicit-'));
    await mkdir(path.join(root, 'node_modules', 'fixture'), { recursive: true });
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    await writeFile(path.join(root, 'node_modules', 'fixture', 'index.js'), 'export const kept = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-read-explicit', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(
      fixtureRepository(workspace),
      store,
      (): { close(): void } => ({ close: (): void => undefined }),
    );
    await service.indexWorkspace(workspace.id, { discovery: 'explicit' });
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    const backdated = new Date(Date.now() - SNAPSHOT_RECONCILE_AFTER_MS - 1).toISOString();
    await store.save({ ...stored, indexedAt: new Date().toISOString(), lastFullScanAt: backdated });
    await writeFile(path.join(root, 'src.ts'), 'export const fresh = 1;\n');
    await expect(service.startWatch(workspace.id, { debounceMs: 60_000 })).resolves.toMatchObject({ ok: true });

    const read = await service.readSnapshot(workspace.id, { discovery: 'explicit' });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value).not.toBeNull();
    if (read.value === null) return;
    expect(read.value.entries.map((entry) => entry.relativePath)).toContain('node_modules/fixture/index.js');
    expect(read.value.entries.find((entry) => entry.relativePath === 'src.ts')?.symbols).toContain('stale');
    await service.stopWatch(workspace.id);
  });

  it('serves a stored snapshot without scanning when nothing watches (#139)', async () => {
    // With no watcher no hint was ever promised, and `indexWorkspace` with no watcher scans the whole
    // tree: a query must not turn into a full directory walk per lookup.
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-index-read-nowatch-'));
    await writeFile(path.join(root, 'src.ts'), 'export const stale = 1;\n');
    const workspace: Workspace = {
      id: 'workspace-read-nowatch', displayName: 'fixture', rootPath: root, realRootPath: root, createdAt: new Date().toISOString(),
    };
    const store = new JsonWorkspaceIndexStore(path.join(root, 'index-store'));
    const service = new WorkspaceIndexService(fixtureRepository(workspace), store);
    await expect(service.readSnapshot(workspace.id)).resolves.toMatchObject({ ok: true, value: null });
    await service.indexWorkspace(workspace.id);
    const stored = await store.load(workspace.id);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    await writeFile(path.join(root, 'added.ts'), 'export const added = 1;\n');

    const read = await service.readSnapshot(workspace.id);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value).not.toBeNull();
    if (read.value === null) return;
    expect(read.value.entries.map((entry) => entry.relativePath)).not.toContain('added.ts');
    expect(await store.load(workspace.id)).toEqual(stored);
  });
});
