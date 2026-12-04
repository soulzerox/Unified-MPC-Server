import { err, ok, type Result } from '@unified-mpc/domain';
import {
  changedPathsOf,
  diffStructuralGenerations,
  impactOf,
  type ImpactReport,
  type StructuralChangeSet,
  type StructuralRecordStore,
} from '@unified-mpc/code-intelligence';
import { MAX_READ_LIMIT } from '@unified-mpc/storage';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

/**
 * Slice 37 of the Code Intelligence subsystem (#131): one impact answer for the CLI
 * command and the MCP `code_impact` port.
 *
 * Both callers resolve their own identities (each against its own data path) and pass
 * the canonical identities in; everything after that is the same three steps, so the
 * two surfaces cannot drift into answering different questions from one diff.
 */
export interface StructuralImpactResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly impact: ImpactReport;
}

export async function runStructuralImpact(input: {
  readonly store: StructuralRecordStore;
  readonly base: CanonicalSourceIdentity;
  readonly head: CanonicalSourceIdentity;
  readonly limit: number;
}): Promise<Result<StructuralImpactResult>> {
  // Both sides are read whole: an incomplete page would answer a change set for a tree
  // neither generation claims, so the store's own page refusal is the ceiling here.
  const base = await input.store.readEvidence({ identity: input.base, limit: MAX_READ_LIMIT });
  if (!base.ok) return err(base.error);
  const head = await input.store.readEvidence({ identity: input.head, limit: MAX_READ_LIMIT });
  if (!head.ok) return err(head.error);
  const changeSet = diffStructuralGenerations(base.value.records, head.value.records, { limit: input.limit });
  if (!changeSet.ok) return err(changeSet.error);
  const changedPaths = changedPathsOf(changeSet.value);
  // No changed path is a valid answer, not a query `impactOf` can carry: it needs one.
  if (changedPaths.length === 0) {
    return ok({
      baseRef: input.base.ref,
      headRef: input.head.ref,
      changeSet: changeSet.value,
      impact: {
        basis: 'imports-only',
        targets: [],
        missingPaths: [],
        truncated: false,
        unparsedPaths: [],
        unparsedTruncated: false,
      },
    });
  }
  const impact = impactOf(head.value.records, { changedPaths, limit: input.limit });
  if (!impact.ok) return err(impact.error);
  return ok({
    baseRef: input.base.ref,
    headRef: input.head.ref,
    changeSet: changeSet.value,
    impact: impact.value,
  });
}
