/**
 * #131 slice 15: an index for the retention plan's one query.
 *
 * `listGenerations` reads one repository's generations newest first, and a repository gains
 * one generation per indexed commit, so without this index every plan call scans the whole
 * table and sorts it in a temporary B-tree — cost growing with everything ever indexed, not
 * with the page the caller asked for.
 *
 * The column order is the query: filter, then sort, then break the tie the same way.
 */

/**
 * The index name is exported because a test drops this index to prove the `ORDER BY`
 * tie-break still does its job without it. Sharing the name means a rename cannot silently
 * turn that test back into a no-op.
 */
export const STRUCTURAL_GENERATION_RETENTION_INDEX_NAME = 'idx_structural_generations_repository';

export const STRUCTURAL_GENERATION_RETENTION_INDEX_MIGRATION_SQL = `
CREATE INDEX IF NOT EXISTS ${STRUCTURAL_GENERATION_RETENTION_INDEX_NAME}
  ON structural_record_generations(repository_id, written_at DESC, generation_id DESC);
`;
