/**
 * Slice 28 of the Code Intelligence subsystem (#131 §13): the reference registry.
 *
 * `ON DELETE RESTRICT` is the point of the table. The guarded delete already asks a reference
 * source, but a source is a type-surface convention: anything holding the storage adapter can
 * call `deleteGeneration` directly. The foreign key is the check that survives that bypass.
 *
 * `pin_count` is a count rather than a row per pin because two concurrent readers of one holder
 * share `(generation_id, holder_kind, holder_id)`. With a boolean pin the first release would
 * unpin a generation the second reader is still holding.
 */
export const STRUCTURAL_GENERATION_REFERENCE_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS structural_generation_references (
  generation_id TEXT NOT NULL
    REFERENCES structural_record_generations(generation_id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL,
  holder_kind   TEXT NOT NULL,
  holder_id     TEXT NOT NULL,
  pin_count     INTEGER NOT NULL CHECK (pin_count >= 1),
  acquired_at   TEXT NOT NULL,
  PRIMARY KEY (generation_id, holder_kind, holder_id)
);
`;
