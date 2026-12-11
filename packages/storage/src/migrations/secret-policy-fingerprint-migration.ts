export const SECRET_POLICY_FINGERPRINT_MIGRATION_SQL = [
  'ALTER TABLE structural_record_generations ADD COLUMN secret_policy_fingerprint TEXT',
].join(';\n');
