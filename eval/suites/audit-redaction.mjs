/**
 * Audit redaction and activity-detail retention (#140, audit-redaction suite).
 *
 * Everything a user sees about a past activity crosses `packages/audit`: the row summary, the lazily
 * resolved detail and its compact preview. A redaction miss leaks a credential into durable audit
 * records, and a retention miss silently drops diagnostics or keeps an unbounded blob, so both are
 * pure decisions worth pinning. Fixtures are synthetic strings, never real credentials.
 */

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import {
  MAX_ACTIVITY_TARGET_ITEMS,
  MAX_ACTIVITY_TARGET_ITEM_CHARS,
  MAX_ACTIVITY_TARGET_PREVIEW_CHARS,
  MAX_ACTIVITY_TARGET_PREVIEW_ITEMS,
  Redactor,
  activityTargetReference,
  codexInstructionSummary,
  decodeActivityTargetReference,
  redactActivityTargetDetail,
} from '../../packages/audit/dist/index.js';

export const name = 'audit-redaction';

const flag = (condition) => (condition ? 1 : 0);

const redactor = new Redactor();

export async function run() {
  const byKey = redactor.redact({
    password: 'synthetic-value',
    Authorization: 'Bearer synthetic-token',
    nested: { apiKey: 'synthetic-key', safe: 'keep-me' },
    // The object value has no sensitive inner key, so only replacing the subtree (instead of
    // recursing into it) removes it.
    credential: { note: 'keep-me' },
    list: ['Bearer synthetic-token', 'keep-me'],
    count: 7,
    nothing: null,
  });

  const repadded = {
    kind: 'files',
    items: ['a'.repeat(MAX_ACTIVITY_TARGET_ITEM_CHARS + 1)],
  };
  const oversize = { kind: 'files', items: Array.from({ length: MAX_ACTIVITY_TARGET_ITEMS + 1 }, (_, index) => `file-${index}`) };
  // Two items with different secret shapes, so redacting only the first one is not enough to pass.
  const secretDetail = { kind: 'tools', items: ['Authorization: Bearer synthetic-token', 'GITHUB_TOKEN=synthetic-value'] };

  const previewedDetail = { kind: 'files', items: ['one', 'f'.repeat(MAX_ACTIVITY_TARGET_PREVIEW_CHARS + 44), 'three', 'four'] };
  const shortDetail = { kind: 'files', items: ['one', 'two'] };
  // A single item longer than the preview budget is truncated while the flag stays false: the flag
  // reports extra items, so the truncation case needs its own metric.
  const singleOversizePreview = { kind: 'files', items: ['x'.repeat(MAX_ACTIVITY_TARGET_PREVIEW_CHARS + 44)] };

  const diagnostics = { kind: 'details', items: ['workspaceId=w-1', 'goalLease.holder=h', 'note=unique-detail'] };

  const decoded = decodeActivityTargetReference({
    detailRef: 'ref-1',
    itemCount: MAX_ACTIVITY_TARGET_ITEMS + 500,
    preview: [
      'Bearer synthetic-token',
      7,
      'p'.repeat(MAX_ACTIVITY_TARGET_PREVIEW_CHARS + 1),
      'ghp_synthetic1',
      'five',
    ],
    hasAdditionalDetail: true,
    legacyIncomplete: 'yes',
  });

  const legacyItems = decodeActivityTargetReference(undefined, 'alpha, beta (+3)');
  const legacyPlus = decodeActivityTargetReference(undefined, 'alpha + beta + gamma');
  const legacyMany = decodeActivityTargetReference(undefined, 'alpha, beta, gamma, delta, epsilon');

  const instruction = '漢字 instruction body';
  const summary = codexInstructionSummary('task-1', instruction);

  const metrics = {
    // Authorization headers keep their scheme so the record still explains what was stripped. The
    // dedicated header rule and the bearer rule overlap here on purpose; this metric pins the
    // observable result, which either rule alone produces.
    authorizationHeaderKeepsScheme: flag(
      redactor.redactText('Authorization: Bearer synthetic-token')
        === 'Authorization: Bearer [REDACTED]',
    ),
    bareBearerValueRedacted: flag(
      redactor.redactText('curl -H Bearer synthetic-token --silent')
        === 'curl -H Bearer [REDACTED] --silent',
    ),
    // A secret-looking assignment is replaced whole, key kept: `TOKEN=` without a value says nothing.
    secretAssignmentRedacted: flag(
      redactor.redactText('GITHUB_TOKEN=synthetic-value') === 'GITHUB_TOKEN=[REDACTED]'
        && redactor.redactText('MY_API_KEY=synthetic-value') === 'MY_API_KEY=[REDACTED]',
    ),
    // Each well-known issued-token prefix is its own way to leak a credential.
    apiKeyPrefixesRedacted: flag(
      ['sk-synthetic1', 'ghp_synthetic1', 'xoxb-synthetic-1', 'AIzaSynthetic-1'].every(
        (secret) => redactor.redactText(`value ${secret}`) === 'value [REDACTED]',
      ),
    ),
    plainTextUntouched: flag(
      redactor.redactText('nothing sensitive here') === 'nothing sensitive here',
    ),
    // A sensitive key is redacted whatever its value holds, including a nested object.
    sensitiveKeyValueReplaced: flag(byKey.password === '[REDACTED]' && byKey.Authorization === '[REDACTED]'),
    sensitiveKeySubtreeReplaced: flag(
      byKey.nested.apiKey === '[REDACTED]' && byKey.credential === '[REDACTED]',
    ),
    safeKeysPreservedAndRecursedInto: flag(
      byKey.nested.safe === 'keep-me' && byKey.list[1] === 'keep-me' && byKey.list[0] === 'Bearer [REDACTED]',
    ),
    scalarsPreserved: flag(byKey.count === 7 && byKey.nothing === null),
    redactRecordAlwaysReturnsRecord: flag(
      Object.keys(redactor.redactRecord('plain')).length === 0
        && redactor.redactRecord({ token: 'x' }).token === '[REDACTED]',
    ),
    // The detail is bounded per item and in total, so one huge field cannot enter the record whole.
    detailItemCapEnforced: flag(
      redactActivityTargetDetail(oversize).items.length === MAX_ACTIVITY_TARGET_ITEMS,
    ),
    detailItemTruncatedWithEllipsis: flag(
      redactActivityTargetDetail(repadded).items[0]?.length === MAX_ACTIVITY_TARGET_ITEM_CHARS
        && redactActivityTargetDetail(repadded).items[0]?.endsWith('…') === true,
    ),
    detailItemsRedacted: flag(
      redactActivityTargetDetail(secretDetail).items[0] === 'Authorization: Bearer [REDACTED]'
        && redactActivityTargetDetail(secretDetail).items[1] === 'GITHUB_TOKEN=[REDACTED]',
    ),
    detailKindPreserved: flag(
      redactActivityTargetDetail(secretDetail).kind === 'tools'
        && redactActivityTargetDetail(repadded).kind === 'files',
    ),
    // The compact row can only show a few short items; the rest stays resolvable through the ref.
    referencePreviewCapped: flag(
      activityTargetReference('ref-1', previewedDetail, 'summary').preview.length
        === MAX_ACTIVITY_TARGET_PREVIEW_ITEMS
        && activityTargetReference('ref-1', previewedDetail, 'summary').preview.every(
          (item) => item.length <= MAX_ACTIVITY_TARGET_PREVIEW_CHARS,
        ),
    ),
    referenceCountsAllItems: flag(
      activityTargetReference('ref-1', previewedDetail, 'summary').itemCount === 4,
    ),
    referenceDetailsKindHasNoPreview: flag(
      activityTargetReference('ref-1', diagnostics, 'summary').preview.length === 0,
    ),
    referenceFlagsAdditionalDetail: flag(
      activityTargetReference('ref-1', previewedDetail, 'summary').hasAdditionalDetail === true
        && activityTargetReference('ref-1', shortDetail, 'summary').hasAdditionalDetail === false,
    ),
    // Diagnostics are the one kind where the flag means "adds information beyond the summary", not
    // "there is more text than the preview shows".
    referenceDiagnosticsIgnoreNoise: flag(
      activityTargetReference('ref-1', diagnostics, 'leaked').hasAdditionalDetail === true
        && activityTargetReference('ref-1', { kind: 'details', items: ['workspaceId=w-1'] }, 'summary').hasAdditionalDetail === false
        && activityTargetReference('ref-1', { kind: 'details', items: ['note=already-on-the-row'] }, 'note=already-on-the-row').hasAdditionalDetail === false,
    ),
    referenceFallsBackToSummary: flag(
      activityTargetReference('ref-1', undefined, 'summary only').preview.join(',') === 'summary only'
        && activityTargetReference('ref-1', undefined, undefined).detailRef === null,
    ),
    decodeClampsItemCount: flag(decoded.itemCount === MAX_ACTIVITY_TARGET_ITEMS),
    // A stored preview is untrusted input: non-strings are dropped and the survivors are bounded and
    // redacted again, so a record written before a redaction fix cannot replay the secret.
    decodeSanitisesPreview: flag(
      decoded.preview.length === MAX_ACTIVITY_TARGET_PREVIEW_ITEMS
        && decoded.preview[0] === 'Bearer [REDACTED]'
        && (decoded.preview[1]?.length ?? 0) === MAX_ACTIVITY_TARGET_PREVIEW_CHARS
        && decoded.preview[2] === '[REDACTED]',
    ),
    decodeCapsLegacyPreview: flag(
      legacyMany.preview.length === MAX_ACTIVITY_TARGET_PREVIEW_ITEMS
        && legacyMany.itemCount === 5,
    ),
    // Truncation of one oversize item is separate from "more items than the preview shows".
    referenceTruncatesSingleOversizeItem: flag(
      activityTargetReference('ref-1', singleOversizePreview, 'summary').preview.length === 1
        && activityTargetReference('ref-1', singleOversizePreview, 'summary').preview[0]?.length
          === MAX_ACTIVITY_TARGET_PREVIEW_CHARS
        && activityTargetReference('ref-1', singleOversizePreview, 'summary').hasAdditionalDetail === false,
    ),
    decodeOnlyHonoursLiteralTrue: flag(decoded.legacyIncomplete === false),
    decodeKeepsKnownFields: flag(decoded.detailRef === 'ref-1' && decoded.hasAdditionalDetail === true),
    // A record with only a summary is marked incomplete instead of pretending the detail survived.
    decodeLegacyFallbackMarkedIncomplete: flag(
      legacyItems.legacyIncomplete === true
        && legacyItems.detailRef === null
        && legacyItems.preview.join(',') === 'alpha,beta',
    ),
    decodeLegacyCountsOmittedItems: flag(legacyItems.itemCount === 5 && legacyPlus.itemCount === 3),
    decodeLegacySeparatorChoice: flag(legacyPlus.preview.join(',') === 'alpha,beta,gamma'),
    // Instruction text is summarised, never stored: only id, byte length and digest survive.
    codexSummaryUsesByteLength: flag(
      summary.instructionLength === Buffer.byteLength(instruction, 'utf8')
        && summary.instructionLength > instruction.length,
    ),
    codexSummaryDigestMatches: flag(
      summary.instructionSha256 === createHash('sha256').update(instruction, 'utf8').digest('hex'),
    ),
    codexSummaryCarriesNoInstruction: flag(
      Object.keys(summary).join(',') === 'codexTaskId,instructionLength,instructionSha256'
        && summary.codexTaskId === 'task-1',
    ),
  };

  // Every metric is a boolean turned into 1/0: a leaked secret or a dropped diagnostic has to move a
  // number, not just a test name.
  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
