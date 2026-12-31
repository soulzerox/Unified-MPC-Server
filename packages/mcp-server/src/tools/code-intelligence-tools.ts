import { randomUUID } from 'node:crypto';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import {
  DEFAULT_RAG_INDEX_ADMISSION_COST,
  isAbsoluteHostPath,
  isForeignAbsolutePath,
  isHostPathWithin,
  resolveHostPath,
  tryAdmitRagIndex,
  type ResourceAdmissionLease,
} from '@unified-mpc/workspace';
import { codeImpactSchema, codeIndexSchema, codeQuerySchema, codeReviewSchema } from './schemas.js';
import { recordResourceAdmissionTrace } from '../trace-contribution.js';
import {
  defineTool,
  missingService,
  type CodeImpactInput,
  type CodeImpactOutcome,
  type CodeQueryInput,
  type CodeQueryOutcome,
  type CodeReviewInput,
  type CodeReviewOutcome,
  type McpToolContext,
  type McpToolDefinition,
} from './tool-types.js';

const SELECTION_RULE = 'Use symbol_search or find_definition for a quick lookup in the current working tree; '
  + 'use code_query when the answer must come from a specific indexed ref, when a `summary` of the generation is '
  + 'wanted, or when the read must be guarded against a concurrent delete. code_query does not replace the '
  + 'workspace-index tools and never reads them.';

interface WorkspaceRoot {
  readonly id: string;
  readonly rootPath: string;
  readonly realRootPath: string;
}

function isWorkspaceRoot(value: unknown): value is WorkspaceRoot {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string'
    && typeof record.rootPath === 'string'
    && typeof record.realRootPath === 'string';
}

function workspaceContains(workspace: WorkspaceRoot, absolute: string): boolean {
  return isHostPathWithin(workspace.rootPath, absolute) || isHostPathWithin(workspace.realRootPath, absolute);
}

/**
 * Resolves the workspace the port is addressed by. An explicit `workspaceId`
 * is used as given, but an absolute `path` alongside it must stay inside that
 * workspace; otherwise an absolute `path` alone selects the longest matching
 * registered workspace, matching `resolveWorkspaceForPath`.
 */
async function resolveWorkspaceId(
  context: McpToolContext,
  input: { readonly workspaceId?: string | undefined; readonly path?: string | undefined },
  toolName: string,
): Promise<Result<string>> {
  const named = input.workspaceId?.trim();
  if (named !== undefined && named.length > 0) {
    if (input.path === undefined) return ok(named);
    // A relative path would be resolved against the server's working directory, not the
    // named workspace, so it cannot be contained and is refused instead of guessed at.
    if (!isAbsoluteHostPath(input.path)) {
      return err(appError('INVALID_INPUT', `${toolName} requires path to be an absolute host path when workspaceId is given`));
    }
    const info = context.services.workspaceInfo;
    if (info === undefined) {
      return err(appError('INTERNAL_ERROR', `${toolName} cannot resolve a workspace without the workspace service`, true));
    }
    let answered: Result<unknown>;
    try {
      answered = await info.info(context.actor, named);
    } catch (error) {
      return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
    }
    if (!answered.ok) return err(answered.error);
    if (!isWorkspaceRoot(answered.value)) {
      return err(appError('INTERNAL_ERROR', 'workspace service did not answer a workspace', true));
    }
    const absolute = resolveHostPath(input.path);
    if (absolute === null || !workspaceContains(answered.value, absolute)) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Path is outside the workspace'));
    }
    return ok(named);
  }
  if (input.path === undefined || !isAbsoluteHostPath(input.path)) {
    if (input.path !== undefined && isForeignAbsolutePath(input.path)) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Path uses a foreign host syntax and is outside the workspace'));
    }
    return err(appError('INVALID_INPUT', `${toolName} requires workspaceId unless path is an absolute host path`));
  }
  const info = context.services.workspaceInfo;
  if (info === undefined || info.list === undefined) {
    return err(appError('INTERNAL_ERROR', `${toolName} cannot resolve a workspace without the workspace service`, true));
  }
  let listed: Result<unknown>;
  try {
    listed = await info.list(context.actor);
  } catch (error) {
    return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
  }
  if (!listed.ok) return err(listed.error);
  if (!Array.isArray(listed.value)) {
    return err(appError('INTERNAL_ERROR', 'workspace service did not answer a workspace list', true));
  }
  const absolute = resolveHostPath(input.path);
  if (absolute === null) return err(appError('PATH_OUTSIDE_WORKSPACE', 'Path is not inside a registered workspace'));
  const matches = listed.value
    .filter(isWorkspaceRoot)
    .filter((workspace) => workspaceContains(workspace, absolute))
    .sort((left, right) => {
      const length = (workspace: WorkspaceRoot): number =>
        Math.max(workspace.rootPath.length, workspace.realRootPath.length);
      return length(right) - length(left);
    });
  if (matches.length === 0) {
    return err(appError('PATH_OUTSIDE_WORKSPACE', 'Path is not inside a registered workspace'));
  }
  return ok(matches[0]!.id);
}

export function codeIntelligenceTools(context: McpToolContext): McpToolDefinition[] {
  return [
    defineTool({
      name: 'code_query',
      description: `Answer a symbols, summary, callers, references, heritage, dependents, imports, callees or skeleton query from a stored structural generation for `
        + `an explicit ref. ${SELECTION_RULE} `
        + 'The generation is addressed by the six-field canonical identity of the promoted ref, so a checkout does '
        + 'not move the answer and a read is pinned against a concurrent guarded delete. Bounded: `limit` is an '
        + 'integer 1..500 defaulting to 50. `workspaceId` may be omitted only when `path` is an absolute path inside '
        + 'a registered workspace; when `workspaceId` is given, `path` must be absolute and inside that workspace. A missing generation is an error telling the caller to run `unified-mpc code '
        + 'index`; an empty list means the stored generation held no match, never proof that nothing matches — '
        + 'a `callers` generation that predates call recording answers empty and names the files in '
        + '`unrecordedPaths`; `references` answers the files that mention one identifier, one hit per '
        + 'file at its first line, and names a generation that predates reference recording in '
        + '`unrecordedPaths` too. `heritage` answers the clauses that extend or implement one type, '
        + 'keeps `extends` and `implements` apart, and separates a generation stored before heritage '
        + 'recording (`unrecordedPaths`) from a clause that named its supertype through an expression '
        + '(`unresolvedPaths`). `callers`, `references`, `heritage` and `dependents` are '
        + '`heuristic`: a stored callee name or un-resolved import specifier is a lead, not a resolved edge, and '
        + '`unparsedPaths` / `unrecordedPaths` say when the answer may be short or was never recorded. '
        + '`imports` answers one file\'s stored imports, each `heuristic`, and a generation that holds no record '
        + 'for the path answers `importsPresent: false` with an empty list rather than claiming the file imports '
        + 'nothing. `skeleton` answers one file\'s bounded symbol list with the recorded `language`, and a '
        + 'generation that holds no record for the path answers `skeletonPresent: false` rather than claiming the '
        + 'file has no symbols. `callees` answers one file\'s stored call sites, each `heuristic`, and distinguishes '
        + 'no record (`calleesPresent: false`) from a generation stored before call recording (`callsRecorded: false`). '
        + 'Never indexes.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: codeQuerySchema,
      handler: async (input) => {
        const service = context.services.codeIntelligence;
        if (service === undefined) return missingService();
        const workspaceId = await resolveWorkspaceId(context, input, 'code_query');
        if (!workspaceId.ok) return workspaceId;
        const request: CodeQueryInput = input.query === 'symbols'
          ? {
              workspaceId: workspaceId.value,
              query: 'symbols' as const,
              limit: input.limit,
              ...(input.path === undefined ? {} : { path: input.path }),
              ...(input.ref === undefined ? {} : { ref: input.ref }),
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.pathPrefix === undefined ? {} : { pathPrefix: input.pathPrefix }),
            }
          : input.query === 'callers'
            ? {
                workspaceId: workspaceId.value,
                query: 'callers' as const,
                name: input.name,
                limit: input.limit,
                ...(input.path === undefined ? {} : { path: input.path }),
                ...(input.ref === undefined ? {} : { ref: input.ref }),
              }
            : input.query === 'references'
              ? {
                  workspaceId: workspaceId.value,
                  query: 'references' as const,
                  name: input.name,
                  limit: input.limit,
                  ...(input.path === undefined ? {} : { path: input.path }),
                  ...(input.ref === undefined ? {} : { ref: input.ref }),
                }
            : input.query === 'heritage'
              ? {
                  workspaceId: workspaceId.value,
                  query: 'heritage' as const,
                  name: input.name,
                  limit: input.limit,
                  ...(input.path === undefined ? {} : { path: input.path }),
                  ...(input.ref === undefined ? {} : { ref: input.ref }),
                }
              : input.query === 'dependents'
              ? {
                  workspaceId: workspaceId.value,
                  query: 'dependents' as const,
                  targetPath: input.targetPath,
                  limit: input.limit,
                  ...(input.path === undefined ? {} : { path: input.path }),
                  ...(input.ref === undefined ? {} : { ref: input.ref }),
                }
              : input.query === 'imports'
                ? {
                    workspaceId: workspaceId.value,
                    query: 'imports' as const,
                    filePath: input.filePath,
                    limit: input.limit,
                    ...(input.path === undefined ? {} : { path: input.path }),
                    ...(input.ref === undefined ? {} : { ref: input.ref }),
                  }
                : input.query === 'callees'
                  ? {
                      workspaceId: workspaceId.value,
                      query: 'callees' as const,
                      filePath: input.filePath,
                      limit: input.limit,
                      ...(input.path === undefined ? {} : { path: input.path }),
                      ...(input.ref === undefined ? {} : { ref: input.ref }),
                    }
                  : input.query === 'skeleton'
                    ? {
                        workspaceId: workspaceId.value,
                        query: 'skeleton' as const,
                        filePath: input.filePath,
                        limit: input.limit,
                        ...(input.path === undefined ? {} : { path: input.path }),
                        ...(input.ref === undefined ? {} : { ref: input.ref }),
                      }
                    : {
                        workspaceId: workspaceId.value,
                        query: 'summary' as const,
                        limit: input.limit,
                        ...(input.path === undefined ? {} : { path: input.path }),
                        ...(input.ref === undefined ? {} : { ref: input.ref }),
                      };
        let outcome: CodeQueryOutcome;
        try {
          outcome = await service.query(request);
        } catch (error) {
          return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
        }
        if (outcome.ok) return ok(outcome.report);
        // Absence is a fact from the store, never an empty symbol list or a wording match.
        if (outcome.reason === 'no-generation') {
          return err(appError(
            'INVALID_INPUT',
            'no structural generation is stored for this identity: run `unified-mpc code index` for this ref before querying it',
          ));
        }
        return err(appError('INTERNAL_ERROR', outcome.message));
      },
    }),
    defineTool({
      name: 'code_impact',
      description: `Answer what changed between two stored structural generations and what the change touches. `
        + 'Both refs must be promoted canonical refs with a stored generation; there is no newest-generation '
        + 'fallback. The answer is `imports-only`: stored evidence carries symbols and un-resolved import '
        + 'specifiers, not call or reference edges, so this is not a transitive blast radius. Changed paths the '
        + 'head generation does not carry (removed files) are listed as missing, never inferred. Bounded: `limit` '
        + 'is an integer 1..500 defaulting to 50 and bounds changed paths, each target\'s symbols and each '
        + 'target\'s dependents. `workspaceId` may be omitted only when `path` is an absolute path inside a '
        + 'registered workspace. An unpromoted or unindexed ref is an error naming it, never an empty change '
        + 'set. Never indexes and never deletes.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: codeImpactSchema,
      handler: async (input) => {
        const service = context.services.codeIntelligence;
        if (service === undefined) return missingService();
        const workspaceId = await resolveWorkspaceId(context, input, 'code_impact');
        if (!workspaceId.ok) return workspaceId;
        const request: CodeImpactInput = {
          workspaceId: workspaceId.value,
          baseRef: input.baseRef,
          limit: input.limit,
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.ref === undefined ? {} : { ref: input.ref }),
        };
        let outcome: CodeImpactOutcome;
        try {
          outcome = await service.impact(request);
        } catch (error) {
          return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
        }
        if (outcome.ok) return ok(outcome.report);
        // Identity and store refusals are the caller's to fix (promote or index the ref).
        return err(appError('INVALID_INPUT', outcome.message));
      },
    }),
    defineTool({
      name: 'code_index',
      description: `Store one structural generation for a promoted canonical ref of a workspace, so code_query, `
        + 'code_impact and code_review_evidence have something to read. Indexing needs a clean worktree whose '
        + 'HEAD is the ref\'s commit: a dirty tree or a moved HEAD is refused, never indexed from a guess. '
        + '`ref` defaults to `refs/remotes/origin/main` when omitted, so a feature checkout must name its own '
        + 'promoted ref or the call refuses because HEAD is not that commit. `workspaceId` may be omitted only when '
        + '`path` is an absolute path inside a registered workspace, and `path` alongside `workspaceId` must stay '
        + 'inside it. Bounded: the tree is read once; `skippedPaths` lists files with no readable source extension '
        + 'and source files over the size cap, and is capped, and `skippedTruncated` says the list was capped. The call is admitted under the shared '
        + 'heavy indexing class, so a heavy verification or another index batch makes it refuse with '
        + 'RESOURCE_PRESSURE and write nothing. Writes one derived generation only; never edits source and never '
        + 'deletes. A cancelled request is observed between files and stores nothing, releasing the heavy slot '
        + 'instead of finishing the pass.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: codeIndexSchema,
      handler: async (input, signal, _authorization, _budget, executionContext) => {
        const service = context.services.codeIntelligence;
        if (service === undefined || service.index === undefined) return missingService();
        const workspaceId = await resolveWorkspaceId(context, input, 'code_index');
        if (!workspaceId.ok) return workspaceId;
        // #13/#145: indexing is a heavy batch, admitted under the class it already shares with
        // RAG indexing and heavy verification, so it cannot overlap a full local gate.
        const controller = context.resourceAdmissionController;
        const admissionStarted = Date.now();
        let lease: ResourceAdmissionLease | undefined;
        if (controller !== undefined) {
          const decision = tryAdmitRagIndex(controller, {
            operationId: `code-index:${randomUUID()}`,
            workspaceId: workspaceId.value,
            ...(context.resourceAdmissionSessionId === undefined ? {} : { sessionId: context.resourceAdmissionSessionId }),
            ...(executionContext?.traceContext?.traceId === undefined ? {} : { traceId: executionContext.traceContext.traceId }),
            cost: context.ragIndexAdmissionCost ?? DEFAULT_RAG_INDEX_ADMISSION_COST,
          });
          if (executionContext?.traceProjection !== undefined && executionContext.callId !== undefined) {
            recordResourceAdmissionTrace({
              projection: executionContext.traceProjection,
              toolName: 'code_index',
              traceContext: executionContext.traceContext,
              callId: executionContext.callId,
              workspaceId: workspaceId.value,
              ...(executionContext.goalId === undefined ? {} : { goalId: executionContext.goalId }),
              ...(executionContext.executionGeneration === undefined ? {} : { executionGeneration: executionContext.executionGeneration }),
              durationMs: Date.now() - admissionStarted,
              decision,
            });
          }
          if (!decision.admitted) {
            // A refusal is a fact about the machine, not about the request: name the pressure
            // snapshot so the caller can wait instead of retrying blindly.
            return err(appError(
              decision.code,
              `structural indexing rejected by resource admission (${decision.reason})`,
              decision.retryable,
              {
                reason: decision.reason,
                requestedCost: decision.requestedCost,
                activeCost: decision.snapshot.activeCost,
                activeOperations: decision.snapshot.activeOperations,
              },
            ));
          }
          lease = decision.lease;
        }
        try {
          const outcome = await service.index({
            workspaceId: workspaceId.value,
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.ref === undefined ? {} : { ref: input.ref }),
            ...(executionContext?.traceContext?.traceId === undefined ? {} : { traceId: executionContext.traceContext.traceId }),
          }, signal);
          return outcome.ok ? ok(outcome.value) : err(outcome.error);
        } finally {
          // Released on success, store refusal and throw: a leaked lease would keep the
          // heavy slot for the lifetime of the server process.
          if (lease !== undefined) controller?.release(lease);
        }
      },
    }),
    defineTool({
      name: 'code_review_evidence',
      description: `Answer what a review of one stored change set should look at. Both refs must be promoted `
        + 'canonical refs with a stored generation; there is no newest-generation fallback. For every changed path '
        + 'it names the symbols that appeared, vanished, moved range or changed export, plus one bounded list of '
        + 'leads: files that import the path, files that call a touched symbol, files that define a same-named '
        + 'symbol, and test-convention files that likely cover it. Every relation is one hop and heuristic; stored '
        + 'records carry names and ranges, not bodies, so a same-identity symbol is never claimed as a body edit. '
        + 'A removed file stays a target with its base symbols and its still-live importers. Bounded: `limit` is an '
        + 'integer 1..500 defaulting to 50 and bounds changed paths, each target\'s symbol changes and each target\'s '
        + 'leads. `workspaceId` may be omitted only when `path` is an absolute path inside a registered workspace. '
        + 'An unpromoted or unindexed ref is an error naming it, never an empty change set. Never indexes and never '
        + 'deletes.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: codeReviewSchema,
      handler: async (input) => {
        const service = context.services.codeIntelligence;
        if (service === undefined || service.review === undefined) return missingService();
        const workspaceId = await resolveWorkspaceId(context, input, 'code_review_evidence');
        if (!workspaceId.ok) return workspaceId;
        const request: CodeReviewInput = {
          workspaceId: workspaceId.value,
          baseRef: input.baseRef,
          limit: input.limit,
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.ref === undefined ? {} : { ref: input.ref }),
        };
        let outcome: CodeReviewOutcome;
        try {
          outcome = await service.review(request);
        } catch (error) {
          return err(appError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error)));
        }
        if (outcome.ok) return ok(outcome.report);
        return err(appError('INVALID_INPUT', outcome.message));
      },
    }),
  ];
}
