import { appError, err, ok, type Result, type ResultBudget } from '@unified-mpc/domain';
import { RipgrepAdapter, type ContextDiscoveryMode, type SearchFilesRequest as AdapterFilesRequest, type SearchFilesResult, type SearchTextRequest as AdapterTextRequest, type SearchTextResult } from '@unified-mpc/search';
import type { WorkspaceRepository } from '@unified-mpc/workspace';
import type { FileActor } from './file-service.js';
import { resolveWorkspaceForPath } from './workspace-locator.js';

export interface SearchTextRequest {
  readonly query: string;
  readonly path?: string;
  readonly glob?: string;
  readonly maxResults?: number;
  readonly discovery?: ContextDiscoveryMode;
  readonly resultBudget?: ResultBudget;
}

export interface SearchFilesRequest {
  readonly path?: string;
  readonly glob?: string;
  readonly maxResults?: number;
  readonly discovery?: ContextDiscoveryMode;
  readonly resultBudget?: ResultBudget;
}

export interface SearchTraceMetadata {
  readonly traceparent: string;
}

export interface SearchAdapter {
  searchText(request: AdapterTextRequest): Promise<Result<SearchTextResult>>;
  searchFiles(request: AdapterFilesRequest): Promise<Result<SearchFilesResult>>;
}

export class SearchService {
  public constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly adapter: SearchAdapter = new RipgrepAdapter(),
  ) {}

  public async searchText(actor: FileActor, workspaceId: string | undefined, request: SearchTextRequest, signal?: AbortSignal, trace?: SearchTraceMetadata): Promise<Result<SearchTextResult>> {
    void actor;
    const validation = this.validateLimit(request.maxResults);
    if (!validation.ok) return validation;
    if (request.query.length === 0) return err(appError('INVALID_INPUT', 'Search query is required'));
    const workspace = await resolveWorkspaceForPath(this.workspaces, workspaceId, request.path ?? '.');
    if (!workspace.ok) return workspace;
    return this.adapter.searchText({
      rootPath: workspace.value.realRootPath,
      query: request.query,
      ...(request.glob === undefined ? {} : { glob: request.glob }),
      ...(request.maxResults === undefined ? {} : { maxResults: request.maxResults }),
      ...(request.discovery === undefined ? {} : { discovery: request.discovery }),
      ...(request.resultBudget === undefined ? {} : { resultBudget: request.resultBudget }),
      ...(signal === undefined ? {} : { signal }),
      ...(trace === undefined ? {} : { traceparent: trace.traceparent }),
    });
  }

  public async searchFiles(actor: FileActor, workspaceId: string | undefined, request: SearchFilesRequest, signal?: AbortSignal, trace?: SearchTraceMetadata): Promise<Result<SearchFilesResult>> {
    void actor;
    const validation = this.validateLimit(request.maxResults);
    if (!validation.ok) return validation;
    const workspace = await resolveWorkspaceForPath(this.workspaces, workspaceId, request.path ?? '.');
    if (!workspace.ok) return workspace;
    return this.adapter.searchFiles({
      rootPath: workspace.value.realRootPath,
      ...(request.glob === undefined ? {} : { glob: request.glob }),
      ...(request.maxResults === undefined ? {} : { maxResults: request.maxResults }),
      ...(request.discovery === undefined ? {} : { discovery: request.discovery }),
      ...(request.resultBudget === undefined ? {} : { resultBudget: request.resultBudget }),
      ...(signal === undefined ? {} : { signal }),
      ...(trace === undefined ? {} : { traceparent: trace.traceparent }),
    });
  }

  private validateLimit(limit: number | undefined): Result<void> {
    return limit === undefined || Number.isInteger(limit) && limit >= 1 && limit <= 500
      ? ok(undefined)
      : err(appError('INVALID_INPUT', 'Search result limit is invalid'));
  }
}
