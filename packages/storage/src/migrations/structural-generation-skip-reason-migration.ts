/**
 * #131 slice 17: why a file was skipped, kept with the skip it explains.
 *
 * Slice 14 stored the skipped paths, so a stored generation could say it was incomplete.
 * It could not say why: "no source extension" and "larger than the ceiling" looked the same
 * to a reader, and a consumer deciding whether to trust coverage had to guess.
 *
 * `skipped_reasons` is a JSON object keyed by the path. NULL means "not recorded", the same
 * convention `skipped_paths` uses: a generation written before this column has no answer,
 * and an empty object is the different claim that the paths were skipped for no reason this
 * build can name.
 */
export const STRUCTURAL_GENERATION_SKIP_REASON_MIGRATION_SQL = `
ALTER TABLE structural_record_generations ADD COLUMN skipped_reasons TEXT;
`;
