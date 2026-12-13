/**
 * Durable human approval requests (#19 phase 1).
 *
 * A row is one frozen exact action with its structured explanation,
 * bound to one workspace and one `sha256:<64 hex>` action
 * fingerprint (71 chars with prefix). Lifecycle is single-use:
 * `pending` → `approved`/`denied` → `consumed` (or `expired`), and
 * the repository's transaction-scoped spend is the replay barrier —
 * a consumed approval can never execute again. The policy scope JSON
 * is stored verbatim and revalidated at the execution gate; storage
 * here grants nothing by itself.
 */
export const APPROVAL_REQUEST_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  goal_id TEXT,
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 64),
  frozen_action_json TEXT NOT NULL CHECK (length(frozen_action_json) BETWEEN 1 AND 65536),
  action_fingerprint TEXT NOT NULL CHECK (length(action_fingerprint) = 71),
  scope_json TEXT NOT NULL CHECK (length(scope_json) BETWEEN 1 AND 8192),
  agent_rationale TEXT,
  effect_summary TEXT NOT NULL CHECK (length(effect_summary) BETWEEN 1 AND 2048),
  consequence_summary TEXT NOT NULL CHECK (length(consequence_summary) BETWEEN 1 AND 2048),
  decline_effect TEXT NOT NULL CHECK (length(decline_effect) BETWEEN 1 AND 2048),
  uncertainty_json TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'approved', 'denied', 'expired', 'consumed', 'cancelled')),
  decided_at INTEGER,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approval_request_workspace_state
  ON approval_requests(workspace_id, state, expires_at);
`;
