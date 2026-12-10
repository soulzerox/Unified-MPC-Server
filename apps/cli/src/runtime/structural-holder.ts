import { CODE_INTELLIGENCE_CAPABILITY_ID } from '@unified-mpc/capabilities';
import type { StructuralReferenceHolder } from '@unified-mpc/code-intelligence';

/**
 * #131: who a structural read pins its generation for.
 *
 * Slice 29 made every read pin in-call so guarded deletion sees the reference, but every
 * production caller used the capability holder — retention could never tell a Goal's read
 * from the server's own. A goal workspace now pins as `{ kind: 'goal', id: goalId }` for the
 * read's duration: the deletion guard observes the goal reference, and the holder identity
 * is the seam a durable checkpoint pin (acquired at checkpoint, released at goal terminal)
 * will reuse. Project workspaces keep the capability holder; a goal row without a goalId
 * (corrupt/unmigrated) also stays capability rather than inventing an id.
 */
export interface StructuralHolderWorkspaceRow {
  readonly lifecycleKind?: string | null;
  readonly goalId?: string | null;
}

export function structuralHolderForWorkspace(
  row: StructuralHolderWorkspaceRow | null | undefined,
): StructuralReferenceHolder {
  if (row?.lifecycleKind === 'goal' && typeof row.goalId === 'string' && row.goalId.length > 0) {
    return { kind: 'goal', id: row.goalId };
  }
  return { kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID };
}
