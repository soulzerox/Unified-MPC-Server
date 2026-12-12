/**
 * Force-with-lease binding for a publish receipt (issue #297).
 *
 * A receipt minted with force intent records the exact remote branch head the
 * human approved rewriting from (`expected_remote_sha`, read at approval
 * time). The publish path refuses with `publish-target-changed` when the
 * remote head has moved past it, so the only force a caller can ever reach
 * is the host-built `--force-with-lease=<ref>:<expected_remote_sha>`.
 *
 * The column is nullable: every receipt minted before this migration, and
 * every ordinary fast-forward receipt, keeps S1 behaviour unchanged.
 */
export const PUBLISH_APPROVAL_FORCE_LEASE_MIGRATION_SQL = `
ALTER TABLE publish_approvals ADD COLUMN expected_remote_sha TEXT;
`;
