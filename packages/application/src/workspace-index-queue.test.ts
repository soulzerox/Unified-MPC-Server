import { describe, expect, it, vi } from 'vitest';
import { WorkspaceIndexQueue, WORKSPACE_RESCAN_PATH } from './workspace-index-queue.js';

describe('WorkspaceIndexQueue', () => {
  it('coalesces duplicate paths without dropping distinct paths', async () => {
    const seen: string[] = [];
    const queue = new WorkspaceIndexQueue(async (event) => {
      seen.push(`${event.kind}:${event.relativePath}`);
    }, { debounceMs: 0, concurrency: 2 });

    queue.enqueue({ relativePath: 'src/a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'src/a.ts', kind: 'change' });
    queue.enqueue({ relativePath: '.env', kind: 'change' });
    queue.enqueue({ relativePath: '.git/config', kind: 'change' });
    await queue.drain();

    expect(seen.sort()).toEqual(['change:.env', 'change:.git/config', 'change:src/a.ts']);
    expect(queue.status().coalescedEvents).toBe(1);
    expect(queue.status().droppedEvents).toBe(0);
  });

  it('limits active workers and reports failures without stopping siblings', async () => {
    let active = 0;
    let peak = 0;
    const failures: string[] = [];
    const queue = new WorkspaceIndexQueue(async (event) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (event.relativePath === 'bad.ts') throw new Error('fixture failure');
    }, { debounceMs: 0, concurrency: 2 });
    queue.onError((event) => failures.push(event.relativePath));

    for (const relativePath of ['a.ts', 'b.ts', 'bad.ts', 'c.ts']) {
      queue.enqueue({ relativePath, kind: 'change' });
    }
    await queue.drain();

    expect(peak).toBeLessThanOrEqual(2);
    expect(failures).toEqual(['bad.ts']);
    expect(queue.status().completedEvents).toBe(3);
    expect(queue.status().failedEvents).toBe(1);
  });

  it('waits for the configured debounce window before processing', async () => {
    vi.useFakeTimers();
    try {
      const worker = vi.fn(async () => undefined);
      const queue = new WorkspaceIndexQueue(worker, { debounceMs: 50, concurrency: 1 });
      queue.enqueue({ relativePath: 'src/a.ts', kind: 'change' });
      await vi.advanceTimersByTimeAsync(49);
      expect(worker).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await queue.drain();
      expect(worker).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not serve out the debounce window after an event lands mid-drain', async () => {
    // #139: a drain must return when the work is done, not when the last debounce timer happens to
    // fire. An event that arrives while the first flush is in flight re-arms the timer, and nothing
    // is left for it to do once that flush has consumed the event.
    vi.useFakeTimers();
    try {
      const gates: Array<() => void> = [];
      const queue = new WorkspaceIndexQueue(
        () => new Promise<void>((resolve) => {
          gates.push(resolve);
        }),
        { debounceMs: 1_000, concurrency: 1 },
      );

      queue.enqueue({ relativePath: 'src/a.ts', kind: 'change' });
      const drained = queue.drain();
      await vi.advanceTimersByTimeAsync(0);
      expect(gates).toHaveLength(1);

      queue.enqueue({ relativePath: 'src/b.ts', kind: 'change' });
      gates[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(gates).toHaveLength(2);
      gates[1]!();

      // Advancing 0ms never reaches the 1000ms debounce, so only a drain that no longer waits on the
      // timer can win this race.
      await expect(Promise.race([
        drained.then(() => 'drained'),
        vi.advanceTimersByTimeAsync(0).then(() => 'waiting'),
      ])).resolves.toBe('drained');
      expect(queue.status().completedEvents).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('collapses a burst above the ceiling into one rescan and counts the drops', async () => {
    // #139: a burst cannot grow the queue without bound. The collapse is safe because the one
    // remaining entry is the authoritative full scan, not a guess about the paths it discarded.
    const seen: string[] = [];
    const queue = new WorkspaceIndexQueue(async (event) => {
      seen.push(event.relativePath);
    }, { debounceMs: 0, concurrency: 1, maxPendingEvents: 2 });

    queue.enqueue({ relativePath: 'a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'b.ts', kind: 'change' });
    expect(queue.status().pendingEvents).toBe(2);

    queue.enqueue({ relativePath: 'c.ts', kind: 'change' });
    expect(queue.status().pendingEvents).toBe(1);
    expect(queue.status().droppedEvents).toBe(3);

    // Every further path is already covered by the pending rescan.
    queue.enqueue({ relativePath: 'd.ts', kind: 'change' });
    expect(queue.status().pendingEvents).toBe(1);
    expect(queue.status().droppedEvents).toBe(4);

    await queue.drain();
    expect(seen).toEqual([WORKSPACE_RESCAN_PATH]);
    expect(queue.status().completedEvents).toBe(1);
  });

  it('runs the rescan alone so no path worker saves a snapshot beside it', async () => {
    // #139: a path worker finishing during the full scan would save a whole snapshot next to the
    // scan's, and the last save wins. The rescan must hold the queue while it runs.
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    let release: (() => void) | undefined;
    const queue = new WorkspaceIndexQueue(async (event) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(event.relativePath);
      if (event.relativePath === WORKSPACE_RESCAN_PATH) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      active -= 1;
    }, { debounceMs: 0, concurrency: 2, maxPendingEvents: 1 });

    queue.enqueue({ relativePath: 'a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'b.ts', kind: 'change' });
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });

    // Arrives while the rescan is still running: it waits instead of starting a second worker.
    queue.enqueue({ relativePath: 'late.ts', kind: 'change' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual([WORKSPACE_RESCAN_PATH]);
    expect(queue.status().activeWorkers).toBe(1);

    release?.();
    await queue.drain();
    expect(order).toEqual([WORKSPACE_RESCAN_PATH, 'late.ts']);
    expect(peak).toBe(1);
  });

  it('waits for an in-flight path worker before starting the rescan', async () => {
    // Blocking new workers is not enough: a path worker already saving would still overlap the scan.
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    let release: (() => void) | undefined;
    const queue = new WorkspaceIndexQueue(async (event) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(event.relativePath);
      if (event.relativePath === 'slow.ts') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      active -= 1;
    }, { debounceMs: 0, concurrency: 2, maxPendingEvents: 2 });

    queue.enqueue({ relativePath: 'slow.ts', kind: 'change' });
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });

    // The collapse replaces three pending paths with the rescan entry while `slow.ts` is in flight.
    queue.enqueue({ relativePath: 'a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'b.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'c.ts', kind: 'change' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['slow.ts']);
    expect(queue.status().activeWorkers).toBe(1);

    release?.();
    await queue.drain();
    expect(started).toEqual(['slow.ts', WORKSPACE_RESCAN_PATH]);
    expect(peak).toBe(1);
  });

  it('re-opens the queue after the rescan entry is taken', async () => {
    const seen: string[] = [];
    const queue = new WorkspaceIndexQueue(async (event) => {
      seen.push(event.relativePath);
    }, { debounceMs: 0, concurrency: 1, maxPendingEvents: 1 });

    queue.enqueue({ relativePath: 'a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'b.ts', kind: 'change' });
    await queue.drain();
    expect(seen).toEqual([WORKSPACE_RESCAN_PATH]);
    expect(queue.status().droppedEvents).toBe(2);

    // The collapse ends with the rescan, so a later distinct path is tracked individually again.
    queue.enqueue({ relativePath: 'c.ts', kind: 'change' });
    await queue.drain();
    expect(seen).toEqual([WORKSPACE_RESCAN_PATH, 'c.ts']);
  });

  it('resolves every concurrent drain when the queue empties', async () => {
    // A single wake slot lets the second `drain()` overwrite the first, and that one never resolves.
    let release: (() => void) | undefined;
    const queue = new WorkspaceIndexQueue(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }, { debounceMs: 0, concurrency: 1 });

    queue.enqueue({ relativePath: 'slow.ts', kind: 'change' });
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });
    const first = queue.drain();
    const second = queue.drain();
    release?.();
    await expect(Promise.all([first, second])).resolves.toBeDefined();
  });

  it('runs a second collapse only after the first rescan finishes', async () => {
    let release: (() => void) | undefined;
    const seen: string[] = [];
    const queue = new WorkspaceIndexQueue(async (event) => {
      seen.push(event.relativePath);
      if (seen.length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    }, { debounceMs: 0, concurrency: 1, maxPendingEvents: 1 });

    queue.enqueue({ relativePath: 'a.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'b.ts', kind: 'change' });
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });

    // A burst during the scan collapses again; the second rescan waits its turn.
    queue.enqueue({ relativePath: 'c.ts', kind: 'change' });
    queue.enqueue({ relativePath: 'd.ts', kind: 'change' });
    expect(queue.status().pendingEvents).toBe(1);
    expect(seen).toEqual([WORKSPACE_RESCAN_PATH]);

    release?.();
    await queue.drain();
    expect(seen).toEqual([WORKSPACE_RESCAN_PATH, WORKSPACE_RESCAN_PATH]);
    expect(queue.status().droppedEvents).toBe(4);
  });
});
