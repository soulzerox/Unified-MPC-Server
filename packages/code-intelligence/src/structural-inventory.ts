import type { Result } from '@unified-mpc/domain';

/** The newest generation of one repository, as the WebUI card names it. */
export interface StructuralRepositoryLatestGeneration {
  readonly generationId: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly writtenAt: string;
  readonly fileCount: number;
  readonly schemaVersion: number;
}

/** One repository's stored structural evidence, without reading any record. */
export interface StructuralRepositoryGenerationSummary {
  readonly repositoryId: string;
  readonly generationCount: number;
  /** Sum over every stored generation: a re-indexed file counts once per generation. */
  readonly fileCount: number;
  readonly latest: StructuralRepositoryLatestGeneration;
}

export interface ListStructuralRepositoriesInput {
  /** Required and bounded: a long-lived installation gains repositories, so a caller pages. */
  readonly limit: number;
}

/**
 * Read-only repository inventory for the WebUI (#131, slice 54).
 *
 * Deliberately not part of `StructuralRecordStore`: that port is handed to every consumer, and a
 * dashboard-only question must not widen it. No delete or record read is reachable from here.
 */
export interface StructuralGenerationInventory {
  listRepositories(
    input: ListStructuralRepositoriesInput,
  ): Promise<Result<readonly StructuralRepositoryGenerationSummary[]>>;
}
