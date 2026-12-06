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
});
