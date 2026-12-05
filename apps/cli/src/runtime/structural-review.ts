import { err, ok, type Result } from '@unified-mpc/domain';
import {
  diffStructuralGenerations,
  reviewEvidence,
  type ReviewEvidenceReport,
  type StructuralChangeSet,
  type StructuralRecordStore,
} from '@unified-mpc/code-intelligence';
import { MAX_READ_LIMIT } from '@unified-mpc/storage';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

/**
 * Slice 53 of the Code Intelligence subsystem (#131): one review answer for the CLI
 * command and the MCP `code_review_evidence` port.
 *
 * Both callers resolve their own identities (each against its own data path) and pass
 * the canonical identities in; everything after that is the same three steps, so the
 * two surfaces cannot drift into answering different questions from one change set.
 */
export interface StructuralReviewResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changeSet: StructuralChangeSet;
  readonly evidence: ReviewEvidenceReport;
}

export async function runStructuralReview(input: {
  readonly store: StructuralRecordStore;
  readonly base: CanonicalSourceIdentity;
  readonly head: CanonicalSourceIdentity;
  readonly limit: number;
}): Promise<Result<StructuralReviewResult>> {
  // Both sides are read whole: a caller/test scan is a whole-generation question, and a
  // partial page would name relations against a tree neither generation claims.
  const base = await input.store.readEvidence({ identity: input.base, limit: MAX_READ_LIMIT });
  if (!base.ok) return err(base.error);
  const head = await input.store.readEvidence({ identity: input.head, limit: MAX_READ_LIMIT });
  if (!head.ok) return err(head.error);
  const changeSet = diffStructuralGenerations(base.value.records, head.value.records, { limit: input.limit });
  if (!changeSet.ok) return err(changeSet.error);
  const evidence = reviewEvidence({
    base: base.value.records,
    head: head.value.records,
    changeSet: changeSet.value,
    limit: input.limit,
  });
  if (!evidence.ok) return err(evidence.error);
  return ok({
    baseRef: input.base.ref,
    headRef: input.head.ref,
    changeSet: changeSet.value,
    evidence: evidence.value,
  });
}
