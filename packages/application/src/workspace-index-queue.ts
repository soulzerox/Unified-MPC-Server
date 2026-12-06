export type WorkspaceIndexEventKind = 'change' | 'delete';

export interface WorkspaceIndexEvent {
  readonly relativePath: string;
  readonly kind: WorkspaceIndexEventKind;
}

export interface WorkspaceIndexQueueStatus {
  readonly pendingEvents: number;
  readonly activeWorkers: number;
  readonly concurrency: number;
  readonly debounceMs: number;
  readonly enqueuedEvents: number;
  readonly coalescedEvents: number;
  readonly completedEvents: number;
  readonly failedEvents: number;
  readonly droppedEvents: number;
}

export interface WorkspaceIndexQueueOptions {
  readonly debounceMs?: number;
  readonly concurrency?: number;
  /**
   * The most distinct paths the queue holds before a burst is collapsed.
   *
   * A caller may tighten this; the queue never widens the default in tests only.
   */
  readonly maxPendingEvents?: number;
}

/**
 * The most distinct pending paths one watcher keeps (#139).
 *
 * Mirrors `MAX_DIRTY_HINTS` in `@unified-mpc/code-intelligence`. The two packages do not depend on
 * each other, so the number is written once per package with the same rationale: a watcher that
 * buffered during a pause can name far more paths than it has files.
 */
export const MAX_PENDING_EVENTS = 2_000;

/**
 * The path that means "rescan the whole workspace" (#139).
 *
 * A burst above the ceiling collapses to this one entry because the queue no longer knows which
 * paths it discarded. Any answer built from the surviving set would be a guess about the rest.
 */
export const WORKSPACE_RESCAN_PATH = '';

type EventWorker = (event: WorkspaceIndexEvent) => Promise<void>;
type QueueErrorListener = (event: WorkspaceIndexEvent, error: unknown) => void;

/**
 * A bounded event queue: duplicate notifications for the same path are coalesced, and a burst above
 * `maxPendingEvents` collapses to one authoritative rescan instead of growing without bound (#139).
 *
 * It never applies an ignore pattern: hidden, generated and dependency paths reach the worker if the
 * caller enqueued them. Dropping a hint is only safe because the collapse replaces the discarded
 * paths with a full scan, not because hints are allowed to be lost.
 */
export class WorkspaceIndexQueue {
  private readonly pending = new Map<string, WorkspaceIndexEvent>();
  private readonly debounceMs: number;
  private readonly concurrency: number;
  private readonly maxPendingEvents: number;
  private readonly listeners = new Set<QueueErrorListener>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly wakes = new Set<() => void>();
  private activeWorkers = 0;
  private enqueuedEvents = 0;
  private coalescedEvents = 0;
  private completedEvents = 0;
  private failedEvents = 0;
  private droppedEvents = 0;
  private collapsed = false;
  private rescanActive = false;

  public constructor(private readonly worker: EventWorker, options: WorkspaceIndexQueueOptions = {}) {
    this.debounceMs = Math.max(0, Math.floor(options.debounceMs ?? 50));
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 2));
    this.maxPendingEvents = Math.max(1, Math.floor(options.maxPendingEvents ?? MAX_PENDING_EVENTS));
  }

  public enqueue(event: WorkspaceIndexEvent): void {
    const key = event.relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
    this.enqueuedEvents += 1;
    // A rescan is already pending, so every further path is covered by it. Counting the drop keeps
    // the burst visible in telemetry without re-growing the set.
    if (this.collapsed) {
      this.droppedEvents += 1;
      return;
    }
    if (this.pending.has(key)) {
      this.coalescedEvents += 1;
      this.pending.set(key, { relativePath: key, kind: event.kind });
      this.schedule();
      return;
    }
    if (this.pending.size >= this.maxPendingEvents) {
      // Collapse: the queue can no longer name what it discarded, so it asks for the authoritative
      // scan instead of pretending the surviving set is complete.
      this.droppedEvents += this.pending.size + 1;
      this.pending.clear();
      this.pending.set(WORKSPACE_RESCAN_PATH, { relativePath: WORKSPACE_RESCAN_PATH, kind: 'change' });
      this.collapsed = true;
      this.schedule();
      return;
    }
    this.pending.set(key, { relativePath: key, kind: event.kind });
    this.schedule();
  }

  public onError(listener: QueueErrorListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public status(): WorkspaceIndexQueueStatus {
    return {
      pendingEvents: this.pending.size,
      activeWorkers: this.activeWorkers,
      concurrency: this.concurrency,
      debounceMs: this.debounceMs,
      enqueuedEvents: this.enqueuedEvents,
      coalescedEvents: this.coalescedEvents,
      completedEvents: this.completedEvents,
      failedEvents: this.failedEvents,
      droppedEvents: this.droppedEvents,
    };
  }

  public async drain(): Promise<void> {
    this.clearTimer();
    await this.flush();
    // Every waiting drain keeps its own resolver: a single slot would let a second concurrent
    // `drain()` overwrite the first, and that one would never resolve.
    while (this.pending.size > 0 || this.activeWorkers > 0 || this.timer !== undefined) {
      await new Promise<void>((resolve) => {
        this.wakes.add(resolve);
      });
      await this.flush();
    }
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounceMs);
  }

  private async flush(): Promise<void> {
    const workers: Promise<void>[] = [];
    // The rescan runs alone (#139). It reads the whole tree and saves the whole snapshot, and a path
    // worker saving beside it would let one full-snapshot write overwrite the other's newer read,
    // leaving the index stale while `status()` reports `watching_clean`.
    while (!this.rescanActive && this.activeWorkers < this.concurrency && this.pending.size > 0) {
      const next = this.pending.entries().next().value as [string, WorkspaceIndexEvent] | undefined;
      if (next === undefined) break;
      // Blocking new workers is not enough: a path worker already in flight would still save beside
      // the scan. The rescan waits until the queue is idle, and the flush that started those workers
      // picks it up when they finish.
      if (next[1].relativePath === WORKSPACE_RESCAN_PATH && this.activeWorkers > 0) break;
      this.pending.delete(next[0]);
      // Taking the rescan entry re-opens the queue: the full scan is about to cover every path the
      // collapse discarded, so later events can be tracked individually again.
      if (next[1].relativePath === WORKSPACE_RESCAN_PATH) {
        this.collapsed = false;
        this.rescanActive = true;
      }
      this.activeWorkers += 1;
      workers.push(this.run(next[1]));
    }
    if (workers.length > 0) {
      await Promise.all(workers);
      // Recursing only after progress: when every slot is busy this call must return and let the
      // flush that started those workers continue, or the two would recurse into each other forever.
      if (this.pending.size > 0) await this.flush();
    }
    if (this.pending.size === 0 && this.activeWorkers === 0) {
      // Nothing is left to run, so the debounce timer could only flush an empty queue. An event that
      // arrived mid-flush re-arms it, and a drain waiting on this wake would then idle for the rest
      // of the window. Clearing it here covers that path as well as the pre-flush clear in `drain()`.
      this.clearTimer();
      const wakes = [...this.wakes];
      this.wakes.clear();
      for (const wake of wakes) wake();
    }
  }

  private async run(event: WorkspaceIndexEvent): Promise<void> {
    try {
      await this.worker(event);
      this.completedEvents += 1;
    } catch (error: unknown) {
      this.failedEvents += 1;
      for (const listener of this.listeners) listener(event, error);
    } finally {
      if (event.relativePath === WORKSPACE_RESCAN_PATH) this.rescanActive = false;
      this.activeWorkers -= 1;
    }
  }
}
