/** Bounded caller trace correlation on approval requests (#136). */
export const APPROVAL_REQUEST_TRACE_MIGRATION_SQL = `
ALTER TABLE approval_requests ADD COLUMN trace_id TEXT CHECK (trace_id IS NULL OR length(trace_id) = 32);
`;
