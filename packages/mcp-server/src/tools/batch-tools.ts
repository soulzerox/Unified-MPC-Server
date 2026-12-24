import { err, ok, type Result } from '@unified-mpc/domain';
import { normalizeBatchManifest } from '../approval-batch.js';
import { executeBatch, type BatchExecutionPlan } from '../parallel-tool-executor.js';
import { type McpToolResponse } from '../result-mapper.js';
import { defineTool, type BatchManifestGrant, type McpToolDefinition } from './tool-types.js';
import type { TraceContext } from '../activity-tracker.js';
import { toolBatchSchema } from './schemas.js';

export interface BatchToolInvoker {
  invoke(name: string, input: unknown, signal?: AbortSignal, grant?: BatchManifestGrant, callId?: string, traceContext?: TraceContext): Promise<McpToolResponse>;
  describe(name: string): Pick<McpToolDefinition, 'permission' | 'annotations'> | undefined;
}

class BatchChildError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'BatchChildError';
  }
}

export function batchTools(invoker: BatchToolInvoker): readonly McpToolDefinition[] {
  return [defineTool({
    name: 'tool_batch',
    description: 'Execute multiple MCP tools with parallel, dependency-aware, timeout, cancellation, and partial-result handling.',
    permission: 'EXECUTE',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: toolBatchSchema,
    async handler(rawInput, signal, _authorization, _budget, context): Promise<Result<unknown>> {
      // An approved batch executes exactly the consumed frozen manifest; raw
      // input was normalized and prepared before the grant was spent.
      const grant = context?.batchGrant;
      const normalized = grant === undefined
        ? normalizeBatchManifest(rawInput, invoker.describe)
        : ok(grant.manifest);
      if (!normalized.ok) return normalized;
      const manifest = normalized.value;
      const plan: BatchExecutionPlan = {
        parallel: manifest.parallel,
        calls: manifest.calls,
        ...(manifest.groups === undefined ? {} : { groups: manifest.groups }),
      };

      try {
        const result = await executeBatch(plan, async (call, childSignal) => {
          const response = await invoker.invoke(call.tool, call.input, childSignal, grant, call.id, context?.traceContext);
          if (response.isError === true) throw toChildError(response);
          return response;
        }, { signal, maxConcurrency: manifest.maxConcurrency });
        return ok(result);
      } catch (error: unknown) {
        return err({
          code: 'INVALID_INPUT',
          message: error instanceof Error ? error.message : 'Batch plan is invalid',
          recoverable: false,
        });
      }
    },
  })];
}

function toChildError(response: McpToolResponse): BatchChildError {
  const content = response.structuredContent;
  if (typeof content === 'object' && content !== null && 'error' in content) {
    const error = (content as { error?: unknown }).error;
    if (typeof error === 'object' && error !== null) {
      const code = 'code' in error && typeof error.code === 'string' ? error.code : 'CHILD_FAILED';
      const message = 'message' in error && typeof error.message === 'string' ? error.message : 'Child call failed';
      return new BatchChildError(code, message);
    }
  }
  return new BatchChildError('CHILD_FAILED', 'Child call failed');
}
