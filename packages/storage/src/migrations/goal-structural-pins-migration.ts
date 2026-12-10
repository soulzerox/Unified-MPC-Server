export const GOAL_STRUCTURAL_PINS_MIGRATION_SQL = [
  'ALTER TABLE goals ADD COLUMN structural_generation_pins_json TEXT',
].join(';\n');
