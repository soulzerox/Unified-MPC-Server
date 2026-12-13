import { describe, expect, it } from 'vitest';
import type { SandboxLimits } from './sandbox-profile.js';
import {
  evaluateSandboxLimits,
  type SandboxUsageSample,
} from './sandbox-governor.js';

const limits: SandboxLimits = {
  maxProcesses: 4,
  maxCpuSeconds: 60,
  maxRssBytes: 1_000_000,
  timeoutMs: 30_000,
};

describe('Sandbox governor (#135)', () => {
  it('continues when every measured value is within its limit, boundary values included', () => {
    expect(evaluateSandboxLimits(limits, {
      processCount: 4, cpuSeconds: 60, rssBytes: 1_000_000, elapsedMs: 30_000,
    })).toEqual({ action: 'continue', reason: 'within-limits', exceededLimits: [] });
    expect(evaluateSandboxLimits(limits, {
      processCount: 0, cpuSeconds: 0.5, rssBytes: 0, elapsedMs: 0,
    })).toEqual({ action: 'continue', reason: 'within-limits', exceededLimits: [] });
  });

  it('terminates when a measured value strictly exceeds its limit, naming each exceeded limit sorted', () => {
    expect(evaluateSandboxLimits(limits, { processCount: 5 }))
      .toEqual({ action: 'terminate', reason: 'limit-exceeded', exceededLimits: ['maxProcesses'] });
    expect(evaluateSandboxLimits(limits, { cpuSeconds: 60.01 }))
      .toEqual({ action: 'terminate', reason: 'limit-exceeded', exceededLimits: ['maxCpuSeconds'] });
    expect(evaluateSandboxLimits(limits, { rssBytes: 1_000_001, elapsedMs: 30_001, processCount: 9 }))
      .toEqual({
        action: 'terminate',
        reason: 'limit-exceeded',
        exceededLimits: ['maxProcesses', 'maxRssBytes', 'timeoutMs'],
      });
  });

  it('ignores limits that were not declared and values that were not measured', () => {
    // No limits declared: nothing can exceed.
    expect(evaluateSandboxLimits({}, { processCount: 9999, rssBytes: 10 ** 12 }))
      .toEqual({ action: 'continue', reason: 'within-limits', exceededLimits: [] });
    // Limits declared but telemetry absent for them: unmeasured is not exceeded.
    expect(evaluateSandboxLimits(limits, {}))
      .toEqual({ action: 'continue', reason: 'within-limits', exceededLimits: [] });
    expect(evaluateSandboxLimits(limits, { cpuSeconds: 1 }))
      .toEqual({ action: 'continue', reason: 'within-limits', exceededLimits: [] });
    // Unknown future telemetry fields are ignored, not fatal.
    const future = { cpuSeconds: 1, queueDepth: 50 } as SandboxUsageSample;
    expect(evaluateSandboxLimits(limits, future).action).toBe('continue');
  });

  it('terminates (never throws) on malformed telemetry: compliance cannot be proven from garbage', () => {
    const malformed: SandboxUsageSample[] = [
      { cpuSeconds: Number.NaN },
      { cpuSeconds: -1 },
      { cpuSeconds: Number.POSITIVE_INFINITY },
      { elapsedMs: -0.5 },
      { rssBytes: -1 },
      { rssBytes: 1.5 },
      { rssBytes: 1e21 },
      { processCount: 2.5 },
      { processCount: -1 },
      { processCount: '4' as unknown as number },
    ];
    for (const sample of malformed) {
      expect(evaluateSandboxLimits(limits, sample))
        .toEqual({ action: 'terminate', reason: 'malformed-usage', exceededLimits: [] });
    }
    const asSample = (value: unknown): SandboxUsageSample => value as SandboxUsageSample;
    expect(evaluateSandboxLimits(limits, asSample(null)))
      .toEqual({ action: 'terminate', reason: 'malformed-usage', exceededLimits: [] });
    expect(evaluateSandboxLimits(limits, asSample('runaway')))
      .toEqual({ action: 'terminate', reason: 'malformed-usage', exceededLimits: [] });
  });

  it('refuses malformed limits at wiring time (config errors throw, like profile validation)', () => {
    const usage: SandboxUsageSample = { cpuSeconds: 1 };
    for (const bad of [
      { maxProcesses: 0 },
      { maxCpuSeconds: -1 },
      { maxRssBytes: 1.5 },
      { timeoutMs: 1e21 },
      { timeoutMs: Number.NaN },
    ]) {
      expect(() => evaluateSandboxLimits(bad, usage)).toThrow(RangeError);
    }
    const asLimits = (value: unknown): SandboxLimits => value as SandboxLimits;
    expect(() => evaluateSandboxLimits(asLimits(null), usage)).toThrow(RangeError);
    expect(() => evaluateSandboxLimits(asLimits('strict'), usage)).toThrow(RangeError);
  });
});
