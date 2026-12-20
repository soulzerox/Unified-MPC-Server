import { z } from 'zod';
import { err, ok, type Result } from '@unified-mpc/domain';
import { toolBatchSchema } from './tools/schemas.js';
import type { McpToolDefinition } from './tools/tool-types.js';

/**
 * One normalized `tool_batch` manifest (#19 §12). The executor and the
 * approval fingerprint both consume exactly this value: raw requests are
 * normalized once, so a frozen action can never describe a different plan
 * than the one that runs.
 */
export interface BatchManifestCall {
  readonly id: string;
  readonly tool: string;
  readonly input: unknown;
  readonly dependencies: readonly string[];
  readonly timeoutMs?: number;
  readonly parallelSafe: boolean;
}

export interface BatchManifestGroup {
  readonly id: string;
  readonly parallel: boolean;
  readonly calls: readonly BatchManifestCall[];
}

export interface BatchManifest {
  readonly parallel: boolean;
  readonly maxConcurrency: number;
  readonly calls: readonly BatchManifestCall[];
  readonly groups?: readonly BatchManifestGroup[];
}

export type BatchManifestToolDescriptor = Pick<McpToolDefinition, 'permission' | 'annotations'>;

type RawBatchCall = {
  readonly id?: string | undefined;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly dependsOn: readonly string[];
  readonly timeoutMs?: number | undefined;
};

/**
 * Normalize one raw `tool_batch` input into a canonical manifest. Applies the
 * same bounds as `toolBatchSchema`, the same default call/group ids as the
 * original executor, and rejects plans that could never be approved or run as
 * one exact action: nested batches, duplicate call/group ids, unknown
 * dependencies, and dependencies that point at a later sequential group.
 */
export function normalizeBatchManifest(
  rawInput: unknown,
  describe: (name: string) => BatchManifestToolDescriptor | undefined,
): Result<BatchManifest> {
  // Every exposed tool schema carries the approval envelopes (`userConfirmed`,
  // `agentRationale`) and the goal lease envelope (`goalLease`). They are not
  // part of the batch plan: the registry still reads `userConfirmed` and the
  // goal lease before the handler runs, so the manifest must ignore them
  // instead of failing the strict schema as an unknown key.
  const planInput = rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? Object.fromEntries(Object.entries(rawInput as Record<string, unknown>)
      .filter(([key]) => key !== 'userConfirmed' && key !== 'agentRationale' && key !== 'goalLease'))
    : rawInput;
  const parsed = toolBatchSchema.safeParse(planInput);
  if (!parsed.success) {
    return err({
      code: 'INVALID_INPUT',
      message: parsed.error.issues[0]?.message ?? 'Batch plan is invalid',
      recoverable: false,
    });
  }
  const value = parsed.data;
  let nextId = 1;
  const callIds = new Set<string>();
  const normalizeCall = (raw: RawBatchCall): Result<BatchManifestCall> => {
    if (raw.tool === 'tool_batch') {
      return err({ code: 'INVALID_INPUT', message: 'Nested tool_batch calls are not allowed', recoverable: false });
    }
    const id = raw.id ?? `call-${nextId}`;
    nextId += 1;
    if (callIds.has(id)) {
      return err({ code: 'INVALID_INPUT', message: `Duplicate batch call id: ${id}`, recoverable: false });
    }
    callIds.add(id);
    const metadata = describe(raw.tool);
    const parallelSafe = metadata?.permission === 'READ'
      && metadata.annotations.readOnlyHint === true
      && metadata.annotations.destructiveHint !== true;
    return ok({
      id,
      tool: raw.tool,
      input: raw.arguments,
      dependencies: raw.dependsOn,
      ...(raw.timeoutMs === undefined ? {} : { timeoutMs: raw.timeoutMs }),
      parallelSafe,
    });
  };

  const calls: BatchManifestCall[] = [];
  for (const raw of value.calls ?? []) {
    const normalized = normalizeCall(raw);
    if (!normalized.ok) return normalized;
    calls.push(normalized.value);
  }
  const groupIds = new Set<string>();
  const groups: BatchManifestGroup[] = [];
  const groupCalls: BatchManifestCall[] = [];
  const rawGroups = value.groups ?? [];
  for (let index = 0; index < rawGroups.length; index += 1) {
    const rawGroup = rawGroups[index]!;
    const groupId = rawGroup.id ?? `group-${index + 1}`;
    if (groupIds.has(groupId)) {
      return err({ code: 'INVALID_INPUT', message: `Duplicate batch group id: ${groupId}`, recoverable: false });
    }
    groupIds.add(groupId);
    const entries: BatchManifestCall[] = [];
    for (const rawCall of rawGroup.calls) {
      const normalized = normalizeCall(rawCall);
      if (!normalized.ok) return normalized;
      entries.push(normalized.value);
      groupCalls.push(normalized.value);
    }
    groups.push({ id: groupId, parallel: rawGroup.parallel, calls: entries });
  }

  for (const call of [...calls, ...groupCalls]) {
    for (const dependency of call.dependencies) {
      if (!callIds.has(dependency)) {
        return err({ code: 'INVALID_INPUT', message: `Unknown batch dependency: ${dependency}`, recoverable: false });
      }
    }
  }
  const callGroupIndex = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const call of group.calls) callGroupIndex.set(call.id, index);
  });
  for (const call of groupCalls) {
    const currentGroup = callGroupIndex.get(call.id);
    if (currentGroup === undefined) continue;
    for (const dependency of call.dependencies) {
      const dependencyGroup = callGroupIndex.get(dependency);
      if (dependencyGroup !== undefined && dependencyGroup > currentGroup) {
        return err({
          code: 'INVALID_INPUT',
          message: `Batch dependency points to a later sequential group: ${dependency}`,
          recoverable: false,
        });
      }
    }
  }

  return ok({
    parallel: value.parallel,
    maxConcurrency: value.maxConcurrency,
    calls,
    ...(groups.length === 0 ? {} : { groups }),
  });
}

const normalizedBatchCallSchema = z.object({
  id: z.string().trim().min(1).max(128),
  tool: z.string().trim().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
  dependencies: z.array(z.string().trim().min(1).max(128)).max(50),
  timeoutMs: z.number().int().min(1).max(4 * 60 * 60 * 1000).optional(),
  parallelSafe: z.boolean(),
}).strict();

const normalizedBatchGroupSchema = z.object({
  id: z.string().trim().min(1).max(128),
  parallel: z.boolean(),
  calls: z.array(normalizedBatchCallSchema).min(1).max(50),
}).strict();

const normalizedBatchManifestSchema = z.object({
  parallel: z.boolean(),
  maxConcurrency: z.number().int().min(1).max(16),
  calls: z.array(normalizedBatchCallSchema).max(50),
  groups: z.array(normalizedBatchGroupSchema).max(20).optional(),
}).strict();

/**
 * Validate one already-normalized `BatchManifest` as stored in a frozen
 * `tool_batch` action. The broker receives the frozen manifest instead of the
 * raw request, so this pins the normalized shape and delegates every semantic
 * rule (at least one child, no nested batch, unique ids, known dependencies,
 * later-group dependency refusal, 50-child cap) to `normalizeBatchManifest`.
 */
export function parseBatchManifest(value: unknown): Result<BatchManifest> {
  const parsed = normalizedBatchManifestSchema.safeParse(value);
  if (!parsed.success) {
    return err({
      code: 'INVALID_INPUT',
      message: parsed.error.issues[0]?.message ?? 'Batch manifest is invalid',
      recoverable: false,
    });
  }
  const manifest = parsed.data;
  const toRawCall = (call: z.infer<typeof normalizedBatchCallSchema>): RawBatchCall => ({
    id: call.id,
    tool: call.tool,
    arguments: call.input,
    dependsOn: call.dependencies,
    ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
  });
  const validated = normalizeBatchManifest({
    parallel: manifest.parallel,
    maxConcurrency: manifest.maxConcurrency,
    calls: manifest.calls.map(toRawCall),
    ...(manifest.groups === undefined ? {} : {
      groups: manifest.groups.map((group) => ({
        id: group.id,
        parallel: group.parallel,
        calls: group.calls.map(toRawCall),
      })),
    }),
  }, () => undefined);
  if (!validated.ok) return validated;
  const toManifestCall = (call: z.infer<typeof normalizedBatchCallSchema>): BatchManifestCall => ({
    id: call.id,
    tool: call.tool,
    input: call.input,
    dependencies: call.dependencies,
    ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
    parallelSafe: call.parallelSafe,
  });
  return ok({
    parallel: manifest.parallel,
    maxConcurrency: manifest.maxConcurrency,
    calls: manifest.calls.map(toManifestCall),
    ...(manifest.groups === undefined ? {} : {
      groups: manifest.groups.map((group) => ({
        id: group.id,
        parallel: group.parallel,
        calls: group.calls.map(toManifestCall),
      })),
    }),
  });
}
