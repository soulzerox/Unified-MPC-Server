import type { InvocationAuthorization, Result } from '@unified-mpc/domain';

export const capabilityToolNames = Object.freeze([
  'shell',
  'dom_cdp',
  'accessibility',
  'input_event',
  'vision',
  'window',
  'health',
  'system_info',
  'notification',
  'file_dialog',
  'clipboard',
  'web_fetch',
  'audio',
  'screen_record',
  'office',
  'scheduler',
  'wsl_exec',
  'wsl_fs',
] as const);

export type CapabilityToolName = (typeof capabilityToolNames)[number];

export { prohibitedAgentCommandReason } from './agent-command-policy.js';

export interface CapabilityService {
  execute(tool: CapabilityToolName, input: unknown, signal?: AbortSignal, authorization?: InvocationAuthorization): Promise<Result<unknown>>;
}

export { LocalCapabilityService, type CapabilityBackend, type LocalCapabilityBackends } from './local-capability-service.js';
export {
  ShellCapabilityBackend,
  SHELL_HEAVY_ADMISSION_CLASSES,
  type DurableShellTaskReconciliationProvider,
  type GoalTaskLiveness,
  type ShellCapabilityOptions,
  type ShellHeavyAdmissionClass,
  type ShellHeavyAdmissionEnqueueResult,
  type ShellHeavyAdmissionGrant,
  type ShellHeavyAdmissionLease,
  type ShellHeavyAdmissionPort,
  type ShellHeavyAdmissionReattachResult,
  type ShellHeavyAdmissionRequest,
  type ShellHeavyFairnessSnapshot,
} from './shell-backend.js';
export {
  type DurableShellReserveRequest,
  type DurableShellTaskExternalReconciler,
  type DurableShellTaskExternalReconciliationDescriptor,
  type DurableShellTaskExternalReconciliationResult,
} from './durable-shell-task-store.js';
export {
  CAPABILITY_ACTIVE_WORKSPACE_ROOT_METADATA_KEY,
  CAPABILITY_GOAL_CORRELATION_METADATA_KEY,
  CAPABILITY_TASK_OWNER_METADATA_KEY,
  CAPABILITY_TRACE_ID_METADATA_KEY,
  capabilityTaskOwnerMatches,
  legacyCapabilityTaskOwner,
  readCapabilityActiveWorkspaceRoot,
  readCapabilityGoalCorrelation,
  readCapabilityTaskOwner,
  readCapabilityTraceId,
  withCapabilityGoalCorrelation,
  withCapabilityTraceId,
  type CapabilityGoalCorrelation,
  type CapabilityTaskOwner,
} from './task-ownership.js';
export { BrowserCdpBackend, type BrowserCdpProtocol, type BrowserCdpTab } from './browser-cdp-backend.js';
export { NodeBrowserCdpProtocol } from './browser-cdp-protocol.js';
export { NativeHostProcessBridge, type NativeHostProtocolOptions, type NativeHostSpawner } from './native-host-protocol.js';
export { MacosProcessBridge, type MacosProcessBridgeOptions, type MacOSProcessBridge, unavailableMacosHost } from './macos-process-bridge.js';
export { LinuxProcessBridge, type LinuxProcessBridgeOptions, type LinuxNativeOperationAuthorization, unavailableLinuxHost } from './linux-process-bridge.js';
export { NativeCapabilityBackend, type NativeCapabilityBackendOptions, type PortableNativeCapabilityName } from './native-capability-backend.js';
export { nativeCapabilityActions, isNativeCapabilityAction } from './native-capability-contract.js';
export { MacosNativeCapabilityBackend, type MacosNativeBackendOptions } from './macos-native-backend.js';
export { LinuxNativeCapabilityBackend, type LinuxNativeBackendOptions } from './linux-native-backend.js';
export { HealthCapabilityBackend } from './health-backend.js';
export { UnavailableCapabilityBackend, type UnavailableCapabilityReason } from './unavailable-backend.js';
export { createPlatformCapabilitySet, type PlatformCapabilitySet, type PlatformCapabilitySetOptions } from './platform-capability-set.js';
export { WebFetchCapabilityBackend } from './web-fetch-backend.js';
export { SchedulerCapabilityBackend } from './scheduler-backend.js';
export { MacosSchedulerCapabilityBackend, LinuxSchedulerCapabilityBackend, type PortableSchedulerBackendOptions, type PortableSchedulerRunResult } from './portable-scheduler-backend.js';
export { MacosSchedulerCapabilityBackend as MacosSchedulerBackend } from './macos-scheduler-backend.js';
export { LinuxSchedulerCapabilityBackend as LinuxSchedulerBackend } from './linux-scheduler-backend.js';
export { PlatformDiagnosticsCapabilityBackend, type PlatformDiagnosticsBackendOptions, type PlatformDiagnosticsRunResult } from './platform-diagnostics-backend.js';
export { MacosDiagnosticsCapabilityBackend, type MacosDiagnosticsBackendOptions, type MacOSDiagnosticsBackend } from './macos-diagnostics-backend.js';
export { LinuxDiagnosticsCapabilityBackend, type LinuxDiagnosticsBackendOptions, type LinuxDiagnosticsBackend } from './linux-diagnostics-backend.js';
export { isCredentialEnvironmentKey, sanitizedChildEnvironment } from './sanitized-child-environment.js';
export { MacosOfficeCapabilityBackend, type MacosOfficeBackendOptions, type MacOSOfficeBackend } from './macos-office-backend.js';
export { LinuxOfficeCapabilityBackend, type LinuxOfficeBackendOptions, type LinuxOfficeBackend } from './linux-office-backend.js';
export { SystemInfoCapabilityBackend, type SystemInfoSnapshot } from './system-info-backend.js';
export { EventLogCapabilityBackend, type EventLogBackendOptions, type EventLogPortableRunner } from './event-log-backend.js';
export {
  CapabilityRegistry,
  normalizeCapabilityManifest,
  type CapabilityActivation,
  type CapabilityCostClass,
  type CapabilityHealth,
  type CapabilityLease,
  type CapabilityLifecycleOptions,
  type CapabilityManifest,
  type CapabilityManifestInput,
  type CapabilityRegistryOptions,
  type CapabilityRuntimeKind,
  type CapabilityState,
  type CapabilityTransition,
} from './capability-registry.js';
export {
  CapabilitySupervisor,
  type CapabilityLifecyclePort,
  type CapabilityExit,
  type CapabilityProcessPort,
  type CapabilitySupervisorOptions,
  type CapabilityWorkerHealth,
  type CapabilityWorkerSpec,
  type WorkerPipes,
  type EvictionCandidate,
  type PressureTier,
  type ResolveWorkerCwd,
  type WorkerFailure,
} from './capability-supervisor.js';
export {
  capabilityDescriptors,
  type CapabilityAvailability,
  type CapabilityDescriptor,
  type CapabilityPermission,
} from './capability-descriptors.js';
export * from './code-intelligence-capability.js';
