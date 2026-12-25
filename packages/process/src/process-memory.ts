import { readFileSync } from 'node:fs';

import type { ProcessMemorySample } from './process-types.js';

/**
 * Best-effort sample of one live child process's current and peak RSS (#136).
 * Linux reads the kernel-maintained VmRSS/VmHWM counters directly, so a single
 * sample before termination captures the lifetime peak. Unsupported platforms,
 * missing processes and malformed values return undefined; observability must
 * never block or fail the managed process lifecycle.
 */
export type ProcessMemoryProbe = (pid: number) => ProcessMemorySample | undefined;

const MAX_PID = 2_147_483_647;

export function createProcessMemoryProbe(platform: NodeJS.Platform): ProcessMemoryProbe | undefined {
  if (platform !== 'linux') return undefined;
  return (pid: number): ProcessMemorySample | undefined => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return undefined;
    try {
      return parseLinuxStatusMemory(readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return undefined;
    }
  };
}

function parseLinuxStatusMemory(status: string): ProcessMemorySample | undefined {
  const rssKb = readStatusKb(status, /^VmRSS:\s+(\d+)\s+kB$/m);
  const peakKb = readStatusKb(status, /^VmHWM:\s+(\d+)\s+kB$/m);
  if (rssKb === undefined || peakKb === undefined) return undefined;
  const rssBytes = rssKb * 1024;
  const peakRssBytes = peakKb * 1024;
  if (!Number.isSafeInteger(rssBytes) || !Number.isSafeInteger(peakRssBytes)) return undefined;
  return { rssBytes, peakRssBytes: Math.max(rssBytes, peakRssBytes) };
}

function readStatusKb(status: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(status);
  if (match?.[1] === undefined) return undefined;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}
