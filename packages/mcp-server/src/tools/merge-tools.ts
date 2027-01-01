import { appError, err, ok, type MergeEvidenceBlocker } from '@unified-mpc/domain';
import { defineTool, missingService, traceIdForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';
import { guardedPrMergeSchema, mergePolicyGetSchema, mergeReconcileSchema, mergeVerificationRunSchema, mergeVerificationStatusSchema } from './schemas.js';

export function mergeTools(context: McpToolContext): McpToolDefinition[] {
  return [
    defineTool({
      name: 'merge_policy_get',
      description: 'Inspect the host-owned repository merge policy used by guarded_pr_merge. The caller cannot override this policy through the merge request.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: mergePolicyGetSchema,
      handler: async (input) => {
        if (context.services.mergePolicy === undefined) return missingService();
        try {
          const policy = await context.services.mergePolicy.getByRepository(input.repository);
          return ok(policy === undefined
            ? { configured: false }
            : { configured: true, policy });
        } catch {
          return err(appError('PERMISSION_DENIED', 'Authoritative merge policy could not be inspected'));
        }
      },
    }),
    defineTool({
      name: 'merge_verification_run',
      description: 'Produce and persist a host-owned exact-head merge verification receipt for one open pull request. The repository policy is authoritative: local command argv and GitHub check requirements come from host configuration, never caller-supplied gate outcomes. Local gates require a clean registered workspace whose origin and HEAD exactly match the PR head. Review evidence is bound to the exact head before a receipt is persisted. An identical repeat request (same head, base, verification mode and review evidence) that a persisted receipt still satisfies returns that stored verdict with its original receiptRef instead of re-running the gates; any difference re-runs them. If the client request ends after the durable attempt begins, local verification continues; do not blindly retry a duplicate (it returns CONFLICT) and use merge_verification_status to read the running/completed state and receipt. When heavy admission is denied, no gate runs and no receipt exists: the request is durably queued for the exact head and the result has status="queued" with its attemptId; call this tool again with the same head to claim and run it. A queued result never authorizes a merge.',
      permission: 'EXECUTE',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: mergeVerificationRunSchema,
      handler: async (input, signal, _authorization, _budget, executionContext) => {
        if (context.services.mergePolicy === undefined || context.services.mergeVerificationRun === undefined) {
          return missingService();
        }

        let policy;
        try {
          policy = await context.services.mergePolicy.getByRepository(input.repository);
        } catch {
          return err(appError('PERMISSION_DENIED', 'Authoritative merge policy could not be inspected'));
        }
        if (policy === undefined) {
          return err(appError(
            'PERMISSION_DENIED',
            `No authoritative merge policy is configured for ${input.repository}`,
          ));
        }

        const traceId = traceIdForContext(executionContext);
        return context.services.mergeVerificationRun.run({
          policy,
          repository: input.repository,
          pullRequest: input.pullRequest,
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(traceId === undefined ? {} : { traceId }),
          review: {
            outcome: input.review.outcome,
            ...(input.review.reviewId === undefined ? {} : { reviewId: input.review.reviewId }),
            ...(input.review.evidence === undefined ? {} : { evidence: input.review.evidence }),
          },
        }, signal);
      },
    }),
    defineTool({
      name: 'merge_verification_status',
      description: 'Read durable exact-head merge verification state without running any gate: recorded attempts (queued, running, completed, failed, interrupted) plus persisted receipts for a pull request. A running attempt whose heartbeat expired is reported as interrupted, never as still working, unless a receipt for the exact head was recorded after the attempt started: then its verdict survived the dead runner and the attempt is reported as completed with that receiptRef. No verdict is implied unless a receipt exists. A queued attempt means heavy admission was denied: nothing ran, and a later merge_verification_run for the same head claims it.',
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: mergeVerificationStatusSchema,
      handler: async (input) => {
        if (context.services.mergeVerificationStatus === undefined) return missingService();
        try {
          return ok(await context.services.mergeVerificationStatus.get({
            repository: input.repository,
            pullRequest: input.pullRequest,
            ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          }));
        } catch {
          return err(appError('INTERNAL_ERROR', 'Merge verification status could not be read', true));
        }
      },
    }),
    defineTool({
      name: 'guarded_pr_merge',
      description: 'Merge one pull request only through the host-owned repository policy and a durable exact-head verification receipt. Caller-supplied policy overrides are not accepted. The pull request is read from GitHub first: a caller subject whose head, base branch or base commit no longer matches is refused instead of merged. The provider merge is bound to the requested exact head and is never dispatched when evidence is missing, stale, rejected, or unavailable.',
      permission: 'DANGEROUS',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: guardedPrMergeSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        if (context.services.mergePolicy === undefined || context.services.guardedMerge === undefined) {
          return missingService();
        }

        let policy;
        try {
          policy = await context.services.mergePolicy.getByRepository(input.repository);
        } catch {
          return err(appError('PERMISSION_DENIED', 'Authoritative merge policy could not be inspected'));
        }
        if (policy === undefined) {
          return err(appError(
            'PERMISSION_DENIED',
            `No authoritative merge policy is configured for ${input.repository}`,
          ));
        }

        const traceId = traceIdForContext(executionContext);
        const result = await context.services.guardedMerge.dispatch({
          policy,
          subject: {
            repository: input.repository,
            pullRequest: input.pullRequest,
            headSha: input.headSha,
            baseBranch: input.baseBranch,
            ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
          },
          receiptRef: input.receiptRef,
          ...(traceId === undefined ? {} : { traceId }),
        });
        if (result.status === 'blocked') {
          return err(appError(
            'PERMISSION_DENIED',
            `Guarded merge was blocked by verification or review policy${blockerDetail(result.decision.blockers)}`,
          ));
        }
        if (result.status === 'inspect_required') {
          const detail = result.detail === undefined ? '' : ` (${result.detail})`;
          return err(appError('CONFLICT', `Guarded merge requires inspection: ${result.reason}${detail}`, true));
        }
        return ok(result);
      },
    }),
    defineTool({
      name: 'merge_reconcile',
      description: 'Observe one pull request from the host GitHub provider, reconcile its actual post-merge state against the authoritative repository policy and optional exact-head receipt, and persist immutable reconciliation evidence. A merged PR without a valid receipt is surfaced as a policy breach rather than terminal success. The expected merge method always comes from the repository policy; a declared method that disagrees with it is refused instead of applied.',
      permission: 'WRITE',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: mergeReconcileSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        if (context.services.mergePolicy === undefined || context.services.mergeReconciliation === undefined) {
          return missingService();
        }

        let policy;
        try {
          policy = await context.services.mergePolicy.getByRepository(input.repository);
        } catch {
          return err(appError('PERMISSION_DENIED', 'Authoritative merge policy could not be inspected'));
        }
        if (policy === undefined) {
          return err(appError(
            'PERMISSION_DENIED',
            `No authoritative merge policy is configured for ${input.repository}`,
          ));
        }

        // The policy owns the merge method. A caller may restate it, but a
        // declaration that disagrees is refused: accepting it would let a
        // request record a verdict the authoritative policy would not produce.
        const expectedMergeMethod = policy.mergeMethod ?? 'merge';
        if (input.expectedMergeMethod !== undefined && input.expectedMergeMethod !== expectedMergeMethod) {
          return err(appError(
            'PERMISSION_DENIED',
            `The repository merge policy declares mergeMethod=${expectedMergeMethod}; a request for ${input.expectedMergeMethod} is refused`,
          ));
        }

        const traceId = traceIdForContext(executionContext);
        const result = await context.services.mergeReconciliation.reconcile({
          policy,
          repository: input.repository,
          pullRequest: input.pullRequest,
          expectedMergeMethod,
          ...(input.receiptRef === undefined ? {} : { receiptRef: input.receiptRef }),
          ...(traceId === undefined ? {} : { traceId }),
        });
        return ok(result);
      },
    }),
  ];
}

const MAX_BLOCKER_DETAIL_CHARS = 400;

/**
 * A blocked merge returns one MCP error, so a blanket refusal cannot tell a
 * moved head apart from a missing review. The blocker codes are the only
 * explanation the caller gets; gate-scoped blockers also name the gate, which
 * the caller can already read from `merge_policy_get`. Keep it bounded: a
 * pathological receipt must not produce an unbounded error message.
 */
function blockerDetail(blockers: readonly MergeEvidenceBlocker[]): string {
  if (blockers.length === 0) return '';
  const codes = blockers.map((blocker) => (
    blocker.gate === undefined ? blocker.code : `${blocker.code}:${blocker.gate}`
  ));
  const detail = `: ${codes.join(', ')}`;
  return detail.length <= MAX_BLOCKER_DETAIL_CHARS
    ? detail
    : `${detail.slice(0, MAX_BLOCKER_DETAIL_CHARS - 1)}…`;
}
