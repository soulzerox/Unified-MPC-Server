import { defineTool, missingService, traceIdForContext, traceMetadataForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';
import { ContextBrokerValidationError, err, ok, serializeContextBrokerWorkspaceSnapshot, type Result, type ResultBudget } from '@unified-mpc/domain';
import { ContextEngine } from '../context-engine.js';
import {
  contextBrokerAcquireLeaseSchema,
  contextBrokerCompleteDelegationSchema,
  contextBrokerDelegateSchema,
  contextBrokerFreshEvidenceSchema,
  contextBrokerLineageSchema,
  contextBrokerPutCapsuleSchema,
  contextBrokerReclaimSchema,
  contextBrokerReleaseLeasesByOwnerSchema,
  contextBrokerReleaseLeaseSchema,
  contextBrokerRenewLeaseSchema,
  contextBrokerSelectEvidenceSchema,
  contextBrokerSnapshotSchema,
  readManyFilesSchema,
  searchAllSchema,
  workspaceContextContinueSchema,
  workspaceContextSchema,
  workspaceFullScanContinueSchema,
  workspaceFullScanSchema,
  workspaceSnapshotSchema,
} from './schemas.js';

function contextBrokerResult<T>(operation: () => T): Result<T> {
  try {
    return ok(operation());
  } catch (error: unknown) {
    if (error instanceof ContextBrokerValidationError) {
      return err({ code: 'INVALID_INPUT', message: error.message, recoverable: false });
    }
    return err({ code: 'INTERNAL_ERROR', message: 'Context broker operation failed', recoverable: true });
  }
}

export function contextTools(context: McpToolContext, engine: ContextEngine): McpToolDefinition[] {
  return [
    defineTool({
      name: 'workspace_context',
      description: 'Aggregate ranked workspace context with snippets, symbols, Git/test relevance, economy metadata, and continuation; automatic discovery can be explicitly expanded.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceContextSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined, executionContext) => engine.collect({
        query: input.query,
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.path === undefined ? {} : { path: input.path }),
        intent: input.intent,
        mode: input.mode,
        includeIgnored: input.includeIgnored,
        ...(input.responseTargetBytes === undefined ? {} : { responseTargetBytes: input.responseTargetBytes }),
        ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }),
      }, budget, signal, traceMetadataForContext(executionContext?.traceContext)),
    }),
    defineTool({
      name: 'workspace_context_continue',
      description: 'Continue a workspace_context result without discarding unreturned candidates.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceContextContinueSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined) => engine.continue(input.continuationToken, input.pageSize, budget, signal),
    }),
    defineTool({
      name: 'workspace_full_scan',
      description: 'Enumerate workspace files with full access by default; set includeIgnored false to use the persistent automatic index.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceFullScanSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined, executionContext) => engine.fullScan({
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.glob === undefined ? {} : { glob: input.glob }),
        includeIgnored: input.includeIgnored,
        ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }),
       }, budget, signal, traceMetadataForContext(executionContext?.traceContext)),
     }),
     defineTool({
       name: 'workspace_full_scan_continue',
      description: 'Continue a workspace_full_scan result page.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceFullScanContinueSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined) => engine.continueFullScan(input.continuationToken, input.pageSize, budget, signal),
    }),
    defineTool({
      name: 'workspace_snapshot',
      description: 'Return workspace identity and project snapshot metadata without source contents.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: workspaceSnapshotSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) =>
        engine.snapshot(input.workspaceId, traceIdForContext(executionContext)),
    }),
    defineTool({
      name: 'context_broker_snapshot',
      description: 'Return the persisted context broker snapshot (bounded capsules and stored leases, including expired entries until pruned) for one workspace without mutating it.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: contextBrokerSnapshotSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => {
          const broker = contextBroker.load(input.workspaceId);
          if (broker === null) return { schemaVersion: 1, capsules: [], leases: [] };
          return JSON.parse(serializeContextBrokerWorkspaceSnapshot(broker, input.workspaceId)) as unknown;
        });
      },
    }),
    defineTool({
      name: 'context_broker_select_evidence',
      description: 'Select bounded evidence candidates for one stored context capsule within its token budget, returning the selected, omitted and token receipt without mutating it.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: contextBrokerSelectEvidenceSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.selectEvidence(
          input.workspaceId,
          input.capsuleId,
          input.candidates.map((candidate) => ({
            ref: {
              refId: candidate.ref.refId,
              kind: candidate.ref.kind,
              workspaceId: candidate.ref.workspaceId,
              sourceFingerprint: candidate.ref.sourceFingerprint,
              ...(candidate.ref.restricted === undefined ? {} : { restricted: candidate.ref.restricted }),
            },
            tokenCost: candidate.tokenCost,
            score: candidate.score,
            ...(candidate.pinned === undefined ? {} : { pinned: candidate.pinned }),
          })),
        ));
      },
    }),
    defineTool({
      name: 'context_broker_fresh_evidence',
      description: 'Report which stored context capsule evidence refs still match current source fingerprints and an optional execution generation, rejecting refs not in the capsule, without mutating stored state.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: contextBrokerFreshEvidenceSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.freshEvidence(
          input.workspaceId,
          input.capsuleId,
          new Map(Object.entries(input.fingerprints).map(([refId, fingerprint]) => [refId.trim(), fingerprint])),
          input.currentExecutionGeneration,
        ));
      },
    }),
    defineTool({
      name: 'context_broker_lineage',
      description: 'Return the stored root-first context capsule ancestry for one capsule in one workspace, stopping before an unregistered ancestor without mutating stored state.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: contextBrokerLineageSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.lineage(input.workspaceId, input.capsuleId));
      },
    }),
    defineTool({
      name: 'context_broker_put_capsule',
      description: 'Persist one immutable bounded context capsule for one workspace; conflicting re-put refuses.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerPutCapsuleSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        const { capsule } = input;
        return contextBrokerResult(() => contextBroker.putCapsule(input.workspaceId, {
          capsuleId: capsule.capsuleId,
          schemaVersion: 1,
          audience: 'primary',
          projectId: capsule.projectId,
          workspaceId: input.workspaceId,
          ...(capsule.goalId === undefined ? {} : { goalId: capsule.goalId }),
          executionGeneration: capsule.executionGeneration,
          delegationDepth: 0,
          objective: capsule.objective,
          constraints: capsule.constraints,
          authorityActions: capsule.authorityActions,
          evidenceRefs: capsule.evidenceRefs.map((ref) => ({
            refId: ref.refId,
            kind: ref.kind,
            workspaceId: ref.workspaceId,
            sourceFingerprint: ref.sourceFingerprint,
            ...(ref.restricted === undefined ? {} : { restricted: ref.restricted }),
          })),
          tokenBudget: capsule.tokenBudget,
        }));
      },
    }),
    defineTool({
      name: 'context_broker_delegate',
      description: 'Derive and persist a narrowed child context capsule from a stored parent capsule, refusing any broadening.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerDelegateSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.delegate(input.workspaceId, input.parentCapsuleId, input.child));
      },
    }),
    defineTool({
      name: 'context_broker_complete_delegation',
      description: 'Validate one bounded delegated result against its stored parent and child capsules, return the merged parent evidence refs, and release the execution owner leases.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerCompleteDelegationSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        const { result } = input;
        return contextBrokerResult(() => contextBroker.completeDelegation(
          input.workspaceId,
          input.parentCapsuleId,
          input.childCapsuleId,
          {
            delegationId: result.delegationId,
            status: result.status,
            summary: result.summary,
            evidenceRefs: result.evidenceRefs.map((ref) => ({
              refId: ref.refId,
              kind: ref.kind,
              workspaceId: ref.workspaceId,
              sourceFingerprint: ref.sourceFingerprint,
              ...(ref.restricted === undefined ? {} : { restricted: ref.restricted }),
            })),
            ...(result.changedRevision === undefined ? {} : { changedRevision: result.changedRevision }),
            blockers: result.blockers,
          },
          input.ownerId,
        ));
      },
    }),
    defineTool({
      name: 'context_broker_acquire_lease',
      description: 'Acquire one idempotent context broker lease pinning capsules or evidence refs for an execution in one workspace.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerAcquireLeaseSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        const { expiresAtMs, ...lease } = input.lease;
        return contextBrokerResult(() => contextBroker.acquireLease(input.workspaceId, {
          ...lease,
          ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
          workspaceId: input.workspaceId,
        }));
      },
    }),
    defineTool({
      name: 'context_broker_renew_lease',
      description: 'Renew an active owned context broker lease to a later expiry using the current clock.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerRenewLeaseSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.renewLease(
          input.workspaceId,
          input.leaseId,
          input.ownerId,
          input.expiresAtMs,
          Date.now(),
        ));
      },
    }),
    defineTool({
      name: 'context_broker_release_lease',
      description: 'Release one owned context broker lease; unknown lease ids are a no-op and mismatched owners refuse.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerReleaseLeaseSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => ({ released: contextBroker.releaseLease(input.workspaceId, input.leaseId, input.ownerId) }));
      },
    }),
    defineTool({
      name: 'context_broker_release_leases_by_owner',
      description: 'Release every stored context broker lease owned by one execution in one workspace and report the removed count.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: contextBrokerReleaseLeasesByOwnerSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => ({ removed: contextBroker.releaseLeasesByOwner(input.workspaceId, input.ownerId) }));
      },
    }),
    defineTool({
      name: 'context_broker_reclaim',
      description: 'Reclaim unpinned context broker capsules by candidate id and prune expired leases using the current clock; lease-pinned candidates are reported blocked, not removed.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: contextBrokerReclaimSchema,
      handler: async (input) => {
        const contextBroker = context.services.contextBroker;
        if (contextBroker === undefined) return missingService();
        return contextBrokerResult(() => contextBroker.reclaim(
          input.workspaceId,
          { capsuleIds: input.capsuleIds, evidenceRefIds: input.evidenceRefIds },
          Date.now(),
        ));
      },
    }),
    defineTool({
      name: 'search_all',
      description: 'Search text and filenames across one or all registered workspaces with automatic economy filters or an explicit includeIgnored override.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: searchAllSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined, executionContext) => engine.searchAll({
        query: input.query,
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.glob === undefined ? {} : { glob: input.glob }),
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
        includeIgnored: input.includeIgnored,
       }, budget, signal, traceMetadataForContext(executionContext?.traceContext)),
     }),
     defineTool({
       name: 'read_many_files',
      description: 'Read many workspace files in parallel while preserving one result or error per requested path.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: readManyFilesSchema,
      handler: async (input, signal, _authorization, budget: ResultBudget | undefined) => engine.readMany({
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        files: input.files.map((file) => ({
          path: file.path,
          ...(file.startLine === undefined ? {} : { startLine: file.startLine }),
          ...(file.endLine === undefined ? {} : { endLine: file.endLine }),
        })),
       }, budget, signal),
     }),
   ];
}
