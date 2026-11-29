/**
 * #131 slice 14: keep the discovery report with the generation it describes.
 *
 * Discovery learned to name the files it left out (`skippedPaths`), but that report
 * lived only in the call that indexed the tree: a consumer reading a stored generation
 * could not tell full coverage from "the code is in a language this subsystem does not
 * read". These two columns are that half of the report.
 *
 * `skipped_paths` is nullable on purpose, and both a pre-migration row and a new write that
 * did not discover the tree leave it NULL: that is "not recorded". An empty list is the
 * different claim that discovery ran and skipped nothing, and the store keeps the two apart.
 */
export const STRUCTURAL_GENERATION_SKIPPED_MIGRATION_SQL = `
ALTER TABLE structural_record_generations ADD COLUMN skipped_paths TEXT;
ALTER TABLE structural_record_generations ADD COLUMN skipped_truncated INTEGER NOT NULL DEFAULT 0;
`;
