/**
 * Optional target-state binding on a stored approval request (#19 §14).
 *
 * `target_state_required` is nullable so pre-v4 rows read back as legacy
 * (`undefined`) and stay unconsumable rather than silently skipping the check;
 * `target_state_json` carries the canonical `ApprovalTargetState` document only
 * when required. No backfill guesses a digest for an existing row.
 */
export const APPROVAL_REQUEST_TARGET_STATE_MIGRATION_SQL = `
ALTER TABLE approval_requests ADD COLUMN target_state_required INTEGER;
ALTER TABLE approval_requests ADD COLUMN target_state_json TEXT;
`;
