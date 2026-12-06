/**
 * Review evidence (#140, review-evidence suite).
 *
 * The merge guard only integrates a head that a verification receipt and a separate review receipt
 * both vouch for, on that exact head. The unit tests cover the shape rules; this suite pins the
 * outcome that matters: a tampered or stale piece of evidence never opens the gate, and a valid
 * pair always does. A change that relaxes one of these turns a refusal into `1` on the wrong side.
 */

import { evaluateEligibility, expectedFingerprint } from '../../scripts/guarded-merge.mjs';
import { PROFILE_VERSION } from '../../scripts/local-verify.mjs';
import { reviewFingerprint } from '../../scripts/review-gate.mjs';
import { workflowStamp } from '../../scripts/workflow-definition.mjs';

export const name = 'review-evidence';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const SKILL = {
  skillId: 'unified-code-review',
  skillVersion: 1,
  skillSha256: `sha256:${'c'.repeat(64)}`,
};

const pr = {
  number: 534,
  state: 'OPEN',
  isDraft: false,
  baseRefName: 'main',
  baseRefOid: BASE,
  headRefName: 'feat/x',
  headRefOid: HEAD,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  title: 'feat: something (#144)',
  body: 'Refs #144',
};

const review = {
  reviewId: 'review-1',
  role: 'reviewer',
  workflow: workflowStamp('review'),
  prNumber: 534,
  baseSha: BASE,
  headSha: HEAD,
  skillId: SKILL.skillId,
  skillVersion: SKILL.skillVersion,
  skillSha256: SKILL.skillSha256,
  reviewedFingerprint: reviewFingerprint({ baseSha: BASE, headSha: HEAD, diff: '' }),
  findings: [],
  verdict: 'clean',
  blockingOpenCount: 0,
  createdAt: '2026-10-30T06:20:00.000Z',
};

const receipt = {
  verificationId: 'verification-1',
  workflow: workflowStamp('verify'),
  profile: 'merge',
  profileVersion: PROFILE_VERSION,
  headSha: HEAD,
  dirty: false,
  mergeReady: true,
  ok: true,
  diffFingerprint: expectedFingerprint(HEAD),
  completedAt: '2026-10-30T06:10:00.000Z',
};

const blockingFinding = {
  severity: 'blocking',
  category: 'correctness',
  file: 'packages/example.ts',
  line: 1,
  claim: 'the merge gate accepts a review receipt produced for a different head',
  evidence_refs: ['scripts/workflow-gate-core.mjs:210'],
  required_fix: true,
  status: 'open',
};

function evaluate(overrides = {}) {
  return evaluateEligibility({
    pr: { ...pr, ...(overrides.pr ?? {}) },
    receipt: 'receipt' in overrides ? overrides.receipt : receipt,
    review: 'review' in overrides ? overrides.review : review,
    reviewSkill: SKILL,
    reviewFingerprint: reviewFingerprint({ baseSha: BASE, headSha: HEAD, diff: '' }),
    headReceiptCount: overrides.headReceiptCount ?? 1,
    corruptReviewReceipts: overrides.corruptReviewReceipts ?? 0,
    expectedBase: 'main',
  });
}

/**
 * Refused for the named reason, not merely refused: a flag that only says "not eligible" would pass
 * when a fixture broke something else, which is exactly how a gate test stops guarding anything.
 */
const refusedFor = (overrides, pattern) => {
  const { eligible, blockers } = evaluate(overrides);
  return !eligible && pattern.test(blockers.join('\n')) ? 1 : 0;
};

export async function run() {
  const accepted = evaluate();

  return {
    metrics: {
      validEvidenceAccepted: accepted.eligible ? 1 : 0,
      draftRefused: refusedFor({ pr: { isDraft: true } }, /PR is a draft/),
      dirtyMergeStateRefused: refusedFor({ pr: { mergeStateStatus: 'BLOCKED' } }, /merge state is BLOCKED/),
      baseDriftRefused: refusedFor({ pr: { baseRefName: 'release' } }, /base is 'release'/),
      missingVerificationRefused: refusedFor({ receipt: undefined }, /no local verification receipt/),
      failingVerificationRefused: refusedFor({ receipt: { ...receipt, mergeReady: false } }, /not merge-ready/),
      foreignHeadVerificationRefused: refusedFor({ receipt: { ...receipt, headSha: 'd'.repeat(40) } }, /different head/),
      missingReviewRefused: refusedFor({ review: undefined }, /no exact-head review receipt/),
      foreignHeadReviewRefused: refusedFor({ review: { ...review, headSha: 'd'.repeat(40) } }, /different head/),
      blockingFindingRefused: refusedFor(
        {
          review: {
            ...review,
            findings: [blockingFinding],
            verdict: 'changes-requested',
            blockingOpenCount: 1,
          },
        },
        /open blocking finding/,
      ),
      duplicateReviewReceiptsRefused: refusedFor({ headReceiptCount: 2 }, /review evidence must be unique/),
      retractedClosingKeywordRefused: refusedFor({ pr: { body: 'Closes #144? No, this stays open.' } }, /retracts a closing keyword/),
    },
    direction: {
      validEvidenceAccepted: 'higher',
      draftRefused: 'higher',
      dirtyMergeStateRefused: 'higher',
      baseDriftRefused: 'higher',
      missingVerificationRefused: 'higher',
      failingVerificationRefused: 'higher',
      foreignHeadVerificationRefused: 'higher',
      missingReviewRefused: 'higher',
      foreignHeadReviewRefused: 'higher',
      blockingFindingRefused: 'higher',
      duplicateReviewReceiptsRefused: 'higher',
      retractedClosingKeywordRefused: 'higher',
    },
  };
}
