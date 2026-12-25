import { describe, expect, it } from 'vitest';

import { createProcessMemoryProbe } from './index.js';

describe('process memory probe', () => {
  it('reads bounded current and peak RSS for a live Linux process', () => {
    if (process.platform !== 'linux') return;
    const probe = createProcessMemoryProbe('linux');
    expect(probe).toBeDefined();
    const sample = probe?.(process.pid);
    expect(sample).toBeDefined();
    expect(sample?.rssBytes).toBeGreaterThan(0);
    expect(sample?.peakRssBytes).toBeGreaterThanOrEqual(sample?.rssBytes ?? 0);
  });

  it('returns undefined when unsupported or the pid cannot be read', () => {
    expect(createProcessMemoryProbe('win32')).toBeUndefined();
    expect(createProcessMemoryProbe('darwin')).toBeUndefined();
    const probe = createProcessMemoryProbe('linux');
    expect(probe?.(0)).toBeUndefined();
    expect(probe?.(-1)).toBeUndefined();
    expect(probe?.(2_147_483_647)).toBeUndefined();
  });
});
