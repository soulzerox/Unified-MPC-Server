import type { SandboxLimits } from './sandbox-profile.js';

/**
 * Sandbox resource governor predicate (#135, phase 4).
 *
 * The pure decision half of "resource governor can terminate runaway
 * workers": given a profile's declared limits and one measured usage
 * sample, decide continue/terminate. A measured value strictly above
 * its limit terminates and names every exceeded limit (sorted,
 * deterministic); values exactly at a limit comply. Declared limits
 * with no measurement are not evaluated — unmeasured is not exceeded.
 *
 * Failure discipline mirrors the config/telemetry split:
 * - limits are configuration, validated like `validateSandboxProfile`
 *   (positive safe integers), so malformed limits throw at wiring time;
 * - usage is telemetry, so malformed samples (non-object, negative,
 *   non-finite, non-integer counts, unsafe integers) never throw —
 *   compliance cannot be proven from garbage, so they terminate with
 *   reason `malformed-usage` instead of silently continuing.
 *
 * This decides only; killing the worker, cgroup enforcement and
 * canonical-metadata protection belong to the launcher/governor
 * wiring in later #135 phases. Unknown future telemetry fields are
 * ignored for forward compatibility.
 *
 * ponytail: no signals, timers or enforcement here — add them behind
 * this predicate in the launcher phase.
 */

export type SandboxLimitName = 'maxProcesses' | 'maxCpuSeconds' | 'maxRssBytes' | 'timeoutMs';

export interface SandboxUsageSample {
  readonly processCount?: number;
  readonly cpuSeconds?: number;
  readonly rssBytes?: number;
  readonly elapsedMs?: number;
}

export type SandboxGovernorReason = 'within-limits' | 'limit-exceeded' | 'malformed-usage';

export interface SandboxGovernorDecision {
  readonly action: 'continue' | 'terminate';
  readonly reason: SandboxGovernorReason;
  /** Sorted names of exceeded limits; empty unless reason is `limit-exceeded`. */
  readonly exceededLimits: readonly SandboxLimitName[];
}

const LIMIT_NAMES: readonly SandboxLimitName[] = [
  'maxProcesses', 'maxCpuSeconds', 'maxRssBytes', 'timeoutMs',
];

export function evaluateSandboxLimits(
  limits: SandboxLimits,
  usage: SandboxUsageSample,
): SandboxGovernorDecision {
  requireValidLimits(limits);
  if (!isWellFormedUsage(usage)) {
    return { action: 'terminate', reason: 'malformed-usage', exceededLimits: [] };
  }
  const exceeded: SandboxLimitName[] = [];
  if (limits.maxProcesses !== undefined && usage.processCount !== undefined
    && usage.processCount > limits.maxProcesses) {
    exceeded.push('maxProcesses');
  }
  if (limits.maxCpuSeconds !== undefined && usage.cpuSeconds !== undefined
    && usage.cpuSeconds > limits.maxCpuSeconds) {
    exceeded.push('maxCpuSeconds');
  }
  if (limits.maxRssBytes !== undefined && usage.rssBytes !== undefined
    && usage.rssBytes > limits.maxRssBytes) {
    exceeded.push('maxRssBytes');
  }
  if (limits.timeoutMs !== undefined && usage.elapsedMs !== undefined
    && usage.elapsedMs > limits.timeoutMs) {
    exceeded.push('timeoutMs');
  }
  if (exceeded.length === 0) {
    return { action: 'continue', reason: 'within-limits', exceededLimits: [] };
  }
  exceeded.sort();
  return { action: 'terminate', reason: 'limit-exceeded', exceededLimits: exceeded };
}

function requireValidLimits(limits: SandboxLimits): void {
  if (limits === null || typeof limits !== 'object') {
    throw new RangeError('sandbox limits must be an object');
  }
  for (const name of LIMIT_NAMES) {
    const value: unknown = limits[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) <= 0)) {
      throw new RangeError(`${name} limit must be a positive safe integer`);
    }
  }
}

function isWellFormedUsage(usage: unknown): usage is SandboxUsageSample {
  if (usage === null || typeof usage !== 'object') return false;
  const sample = usage as SandboxUsageSample;
  return isValidCount(sample.processCount)
    && isValidCpu(sample.cpuSeconds)
    && isValidCount(sample.rssBytes)
    && isValidCpu(sample.elapsedMs);
}

function isValidCount(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function isValidCpu(value: unknown): boolean {
  return value === undefined
    || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}
