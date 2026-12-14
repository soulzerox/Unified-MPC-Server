/**
 * Optional structured analysis on a stored approval request (#19 §8-§10).
 *
 * Blast radius, reversibility and safeguards are producer-measured facts the
 * presentation renders instead of the "not analysed" fallback. They are
 * nullable because older rows and producers predate them; a row without them
 * is still a valid request, it just has no recorded analysis. Bounds are
 * enforced by the domain record validator before any write, so these columns
 * only carry what already passed that validation.
 */
export const APPROVAL_REQUEST_ANALYSIS_MIGRATION_SQL = `
ALTER TABLE approval_requests ADD COLUMN blast_radius_json TEXT;
ALTER TABLE approval_requests ADD COLUMN reversibility_json TEXT;
ALTER TABLE approval_requests ADD COLUMN safeguards_json TEXT;
`;
