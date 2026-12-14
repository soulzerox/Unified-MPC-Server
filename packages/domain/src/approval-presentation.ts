import {
  isValidApprovalRequestRecord,
  type ApprovalRequestRecord,
  type ApprovalRiskCategory,
} from './approval-request.js';

/**
 * Plain-language presentation of one approval request (#19 §4, §5, §11).
 *
 * The renderer is deliberately honest rather than persuasive: it only states
 * what the stored request actually records. Fields the request does not carry
 * (reversibility, safeguards, blast radius) are reported as not analysed
 * instead of being guessed, and agent-supplied rationale is shown separately
 * from the system-derived effect summary so a human never mistakes intent for
 * measured consequence.
 *
 * This is presentation only. It grants nothing: the exact-action gate still
 * spends the record, and the reply lines it prints are interpreted by the
 * decision surface, never by the model.
 */

const CATEGORY_EXPLANATIONS: Readonly<Record<ApprovalRiskCategory, string>> = {
  SAFE_READ: 'Only reads information. This should not change anything.',
  SAFE_BOUNDED_WRITE: 'Writes to a bounded, known target inside this project.',
  BOUNDED_MUTATION: 'Changes files or state, limited to the scope shown below.',
  DESTRUCTIVE_FILE: 'Permanently removes files or replaces their previous contents.',
  DESTRUCTIVE_GIT: 'Rewrites Git history or discards Git-tracked working state.',
  PERMISSION_CHANGE: 'Changes who or what is allowed to do something afterwards.',
  PACKAGE_INSTALL: 'Adds, upgrades or removes installed software dependencies.',
  SYSTEM_CONFIGURATION: 'Changes system configuration outside this project’s own files.',
  NETWORK_MUTATION: 'Sends a change to a remote service over the network.',
  EXTERNAL_SIDE_EFFECT: 'Causes a change outside this project that Unified cannot undo here.',
  CREDENTIAL_OR_SECRET_ACCESS: 'Touches stored credentials or secret material.',
  PRIVILEGED_SYSTEM: 'Runs with elevated (administrator-level) privileges.',
  UNKNOWN_HIGH_RISK: 'Unified cannot fully predict what this will change, so it is treated as high risk.',
};

interface ScopeFacts {
  readonly principal?: string;
  readonly action?: string;
  readonly resource?: string;
  readonly workspaceId?: string;
}

function readScopeFacts(scopeJson: string): ScopeFacts {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scopeJson);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const scope = parsed as Record<string, unknown>;
  const principalId = readIdentity(scope.principal, 'id');
  const resourceId = readIdentity(scope.resource, 'id');
  const workspaceId = readIdentity(scope.context, 'workspaceId');
  return {
    ...(principalId === undefined ? {} : { principal: principalId }),
    ...(typeof scope.action === 'string' && scope.action.trim().length > 0 ? { action: scope.action } : {}),
    ...(resourceId === undefined ? {} : { resource: resourceId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

function readIdentity(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = (value as Record<string, unknown>)[key];
  if (typeof entry !== 'string') return undefined;
  const trimmed = entry.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function isoTimestamp(value: number): string {
  return new Date(value).toISOString();
}

/**
 * Render the approval message a client shows before asking a human.
 * Throws `TypeError` for a record that would not pass storage validation, so a
 * malformed record is never presented as if it were a real pending request.
 */
export function renderApprovalPresentation(record: ApprovalRequestRecord): string {
  if (!isValidApprovalRequestRecord(record)) {
    throw new TypeError('approval presentation requires a valid approval request record');
  }
  const scope = readScopeFacts(record.scopeJson);
  const rationale = record.agentRationale?.trim();
  const recordedRationale = rationale === undefined || rationale.length === 0 ? undefined : rationale;
  const uncertainty = (record.uncertainty ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const target = scope.resource === undefined
    ? undefined
    : scope.action === undefined ? scope.resource : `${scope.resource} (${scope.action})`;

  const lines: string[] = [
    `Approval required — ${record.id}`,
    '',
    'What will happen?',
    record.effectSummary,
    '',
    'Why is this needed?',
    recordedRationale === undefined
      ? 'The requesting agent did not record a reason for this action. Treat it as unjustified unless the effect above is obviously intended.'
      : `Reason requested by agent (not system-verified): ${recordedRationale}`,
    '',
    'What may be affected?',
    record.consequenceSummary,
    '',
    'Risk',
    `${CATEGORY_EXPLANATIONS[record.category]} (${record.category})`,
  ];

  if (uncertainty.length > 0) {
    lines.push('', 'Effect confidence', ...uncertainty.map((entry) => `- ${entry}`));
  }

  lines.push(
    '',
    'Can it be undone?',
    'Unified has no recorded reversibility analysis for this action. Assume it cannot be undone unless you can recover the affected state yourself.',
    '',
    'What protection exists?',
    'Unified has no recorded safeguard (checkpoint, backup, isolation) for this action. Do not treat approving it as recoverable.',
    '',
    'If you do not approve',
    record.declineEffect,
    '',
    'Exact scope',
  );

  if (target !== undefined) lines.push(`- Tool: ${target}`);
  if (scope.principal !== undefined) lines.push(`- Requested by: ${scope.principal}`);
  lines.push(`- Workspace: ${scope.workspaceId ?? record.workspaceId}`);
  if (record.goalId !== undefined) lines.push(`- Goal: ${record.goalId}`);
  lines.push(
    `- Action fingerprint: ${record.actionFingerprint}`,
    `- Requested at: ${isoTimestamp(record.createdAt)}`,
    `- Expires at: ${isoTimestamp(record.expiresAt)}`,
    '',
    `Approve: Approve ${record.id}`,
    `Deny:    Deny ${record.id}`,
    '',
    'Approving allows exactly this frozen action, once. It does not grant broader permission, and a changed action needs a new request.',
  );

  return lines.join('\n');
}
