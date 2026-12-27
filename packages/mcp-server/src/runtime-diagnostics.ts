import type { FileActor } from '@unified-mpc/application';
import { isMcpRuntimeDiagnosticsSnapshot, type McpRuntimeDiagnosticsSnapshot, type McpRuntimeTraceEntry } from '@unified-mpc/shared';
import type { ActivityTracker } from './activity-tracker.js';
import type { IncrementalVerifier } from './incremental-verifier.js';
import type { McpApplicationServices } from './tools/tool-types.js';
import { inspectTraceProjectionEntry, UpgradeRuntimeService } from './upgrade-runtime.js';

export type McpRuntimeDiagnosticsProvider = () => Promise<McpRuntimeDiagnosticsSnapshot>;

const MAX_DIAGNOSTICS_RECENT_TRACE_ENTRIES = 20;

function recentTraceEntries(services: McpApplicationServices): readonly McpRuntimeTraceEntry[] | null {
  const projection = services.traceProjection;
  if (projection === undefined) return null;
  try {
    const rawEntries: unknown = projection.snapshot();
    if (!Array.isArray(rawEntries)) return null;
    return rawEntries
      .slice(-MAX_DIAGNOSTICS_RECENT_TRACE_ENTRIES)
      .map(inspectTraceProjectionEntry)
      .filter((entry): entry is McpRuntimeTraceEntry => entry !== undefined);
  } catch {
    // Diagnostics must stay readable when the projection sink is unhealthy,
    // but a broken sink is unavailable rather than an empty buffer.
    return null;
  }
}

export function createMcpRuntimeDiagnosticsProvider(options: {
  readonly services: McpApplicationServices;
  readonly actor: FileActor;
  readonly activityTracker?: ActivityTracker;
  readonly incrementalVerifier?: IncrementalVerifier;
}): McpRuntimeDiagnosticsProvider {
  return async (): Promise<McpRuntimeDiagnosticsSnapshot> => {
    const runtime = new UpgradeRuntimeService(
      options.services,
      options.actor,
      undefined,
      () => true,
      options.incrementalVerifier,
      options.activityTracker,
    );
    const result = await runtime.execute('telemetry_dashboard', {});
    if (!result.ok) throw new Error(`Runtime telemetry unavailable: ${result.error.message}`);
    if (!isMcpRuntimeDiagnosticsSnapshot(result.value)) {
      throw new Error('Runtime telemetry returned an invalid diagnostics snapshot');
    }

    const sharedRetention = await runtime.authoritativeSharedRetentionSnapshot();
    const retention = result.value.runtimeRetention;
    return {
      source: result.value.source,
      processMemory: result.value.processMemory,
      runtimeRetention: {
        // UpgradeRuntime session state is owned by request/session-scoped actors.
        // A diagnostics-only runtime must not report its fresh local state as zero.
        tasks: null,
        checkpoints: null,
        hooks: null,
        sessionEntries: null,
        contextLedgerEntries: null,
        // Shared runtime state is authoritative only when the store was read successfully.
        plugins: sharedRetention?.plugins ?? null,
        worktrees: sharedRetention?.worktrees ?? null,
        // These owners are explicitly process-scoped and injected by composition.
        activityInflight: options.activityTracker === undefined ? null : retention.activityInflight,
        activityCompletedEntries: options.activityTracker === undefined ? null : retention.activityCompletedEntries,
        activityCompletedEntryLimit: options.activityTracker === undefined ? null : retention.activityCompletedEntryLimit,
        incrementalVerificationEntries: options.incrementalVerifier === undefined ? null : retention.incrementalVerificationEntries,
        toolAvailabilitySubscriptions: options.services.runtimeDiagnostics === undefined ? null : retention.toolAvailabilitySubscriptions,
        traceEntries: options.services.runtimeDiagnostics === undefined ? null : retention.traceEntries,
        traceDroppedEntries: options.services.runtimeDiagnostics === undefined ? null : retention.traceDroppedEntries,
        traceExpiredEntries: options.services.runtimeDiagnostics === undefined ? null : retention.traceExpiredEntries,
      },
      recentTraces: recentTraceEntries(options.services),
    };
  };
}
