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
  const action = typeof scope.action === 'string' ? requireSingleLine(scope.action, 'scope action') : undefined;
  return {
    ...(principalId === undefined ? {} : { principal: principalId }),
    ...(action === undefined ? {} : { action }),
    ...(resourceId === undefined ? {} : { resource: resourceId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

/**
 * True for characters that end or control a rendered line: C0 controls, DEL,
 * the C1 control block (NEL ends a line, CSI introduces a terminal escape),
 * and the Unicode line/paragraph separators. Ordinary spaces are not included,
 * since a scope resource is often a path with spaces in it.
 */
function hasLineBreakingCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/**
 * Scope facts are interpolated into a line-based message, so a value carrying a
 * line-breaking character could forge a line (for example a second
 * `- Workspace:`). A present but unsafe value is refused instead of being
 * dropped: dropping it would hide part of the scope from the human deciding.
 * Surrounding whitespace is trimmed; an interior line break is never trimmed.
 */
function requireSingleLine(value: string, field: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (hasLineBreakingCharacter(trimmed)) {
    throw new TypeError(`approval presentation refuses ${field} containing line-breaking characters`);
  }
  return trimmed;
}

function readIdentity(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = (value as Record<string, unknown>)[key];
  if (typeof entry !== 'string') return undefined;
  return requireSingleLine(entry, `scope ${key}`);
}

/**
 * Prose fields are rendered as one paragraph each, so embedded line breaks are
 * flattened. A producer that wrote paragraphs keeps its words; a value carrying
 * a forged `- Workspace:` or `Approve:` line cannot break out of its paragraph.
 */
function toProse(value: string): string {
  let flattened = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    // Control characters are removed, not just whitespace: a terminal escape
    // sequence in agent-authored text could otherwise redraw a line. Real line
    // and paragraph breaks become a space so the words stay separated. The C1
    // block is handled the same way: NEL (U+0085) ends a line for the reply
    // parser, and CSI (U+009B) starts a terminal escape.
    if (code === 0x0a || code === 0x0d || code === 0x09 || code === 0x85 || code === 0x2028 || code === 0x2029) {
      flattened += ' ';
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      continue;
    } else {
      flattened += char;
    }
  }
  return flattened.replace(/\s+/gu, ' ').trim();
}

/**
 * The request id is printed twice as a whole bare reply command
 * (`Approve <id>` / `Deny <id>`). `parseApprovalDecisionReply` refuses any
 * whitespace inside the id and treats U+0085 as a line break, while
 * `isBoundedId` only rejects C0 controls and DEL, and creation takes a
 * caller-supplied id. An id that would print an unusable instruction is
 * therefore refused here instead of being presented as a command a human cannot
 * send back.
 */
const UNPRINTABLE_REPLY_ID = /[\s\u0085]/u;

function requireDisplayableId(value: string, field: string): void {
  if (hasLineBreakingCharacter(value)) {
    throw new TypeError(`approval presentation refuses ${field} containing line-breaking characters`);
  }
  if (UNPRINTABLE_REPLY_ID.test(value)) {
    throw new TypeError(`approval presentation refuses ${field} containing whitespace: its printed reply command would not be a bare command`);
  }
}

function isoTimestamp(value: number, field: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`approval presentation requires a displayable ${field} timestamp`);
  }
  return date.toISOString();
}

/**
 * Render the approval message a client shows before asking a human.
 * Throws `TypeError` for a record that would not pass storage validation, so a
 * malformed record is never presented as if it were a real pending request.
 */
export function renderApprovalPresentation(record: ApprovalRequestRecord): string {
  const summary = renderApprovalSummary(record);
  const scope = readScopeFacts(record.scopeJson);
  const target = scope.resource === undefined
    ? undefined
    : scope.action === undefined ? scope.resource : `${scope.resource} (${scope.action})`;
  const lines: string[] = [summary, '', 'Exact scope'];
  if (target !== undefined) lines.push(`- Tool: ${target}`);
  if (scope.principal !== undefined) lines.push(`- Requested by: ${scope.principal}`);
  lines.push(`- Workspace: ${scope.workspaceId ?? record.workspaceId}`);
  if (record.goalId !== undefined) lines.push(`- Goal: ${record.goalId}`);
  lines.push(
    `- Action fingerprint: ${record.actionFingerprint}`,
    `- Requested at: ${isoTimestamp(record.createdAt, 'requested')}`,
    `- Expires at: ${isoTimestamp(record.expiresAt, 'expiry')}`,
    '',
    // No label prefix. `parseApprovalDecisionReply` accepts only a whole bare
    // command, so the printed line a human copies back must itself be the reply;
    // `Approve: Approve <id>` is refused as `not-a-command`.
    `Approve ${record.id}`,
    `Deny ${record.id}`,
    '',
    'Approving allows exactly this frozen action, once. It does not grant broader permission, and a changed action needs a new request.',
  );
  return lines.join('\n');
}

/**
 * Render the part of the approval message that is safe to show anywhere a
 * decision is not possible: the plain-language effect, why it was asked, what
 * may be affected, risk, reversibility and protections. It deliberately omits
 * the exact-scope block, the action fingerprint, the timestamps and the
 * `Approve`/`Deny` reply lines, so a read-only surface can present a request
 * without handing a client the frozen action's identity or a reply command it
 * must never issue on the operator's behalf.
 */
export function renderApprovalSummary(record: ApprovalRequestRecord): string {
  if (!isValidApprovalRequestRecord(record)) {
    throw new TypeError('approval presentation requires a valid approval request record');
  }
  requireDisplayableId(record.id, 'request id');
  requireDisplayableId(record.workspaceId, 'workspace id');
  if (record.goalId !== undefined) requireDisplayableId(record.goalId, 'goal id');
  const rationale = record.agentRationale === undefined ? '' : toProse(record.agentRationale);
  const recordedRationale = rationale.length === 0 ? undefined : rationale;
  const uncertainty = (record.uncertainty ?? [])
    .map((entry) => toProse(entry))
    .filter((entry) => entry.length > 0);
  const blastRadius = (record.blastRadius ?? [])
    .map((entry) => toProse(entry))
    .filter((entry) => entry.length > 0);
  const safeguards = (record.safeguards ?? [])
    .map((entry) => toProse(entry))
    .filter((entry) => entry.length > 0);
  const reversibility = record.reversibility === undefined ? undefined : {
    canUndo: record.reversibility.canUndo,
    summary: toProse(record.reversibility.summary),
    recovery: record.reversibility.recovery === undefined ? undefined : toProse(record.reversibility.recovery),
  };
  const lines: string[] = [
    `Approval required — ${record.id}`,
    '',
    'What will happen?',
    toProse(record.effectSummary),
    '',
    'Why is this needed?',
    recordedRationale === undefined
      ? 'The requesting agent did not record a reason for this action. Treat it as unjustified unless the effect above is obviously intended.'
      : `Reason requested by agent (not system-verified): ${recordedRationale}`,
    '',
    'What may be affected?',
    toProse(record.consequenceSummary),
  ];
  for (const entry of blastRadius) lines.push(`- ${entry}`);
  lines.push(
    '',
    'Risk',
    `${CATEGORY_EXPLANATIONS[record.category]} (${record.category})`,
    '',
    'Effect confidence',
    ...(uncertainty.length > 0
      ? uncertainty.map((entry) => `- ${entry}`)
      : ['- Unified recorded no effect-confidence limits for this action.']),
    '',
    'Can it be undone?',
  );
  if (reversibility === undefined) {
    lines.push('Unified has no recorded reversibility analysis for this action. Assume it cannot be undone unless you can recover the affected state yourself.');
  } else {
    const label = reversibility.canUndo ? 'Undo: possible' : 'Undo: not possible';
    lines.push(reversibility.summary.length === 0 ? label : `${label} — ${reversibility.summary}`);
    if (reversibility.recovery !== undefined && reversibility.recovery.length > 0) {
      lines.push(`Recovery: ${reversibility.recovery}`);
    }
  }
  lines.push('', 'What protection exists?');
  if (safeguards.length > 0) {
    for (const entry of safeguards) lines.push(`- ${entry}`);
  } else {
    lines.push('Unified has no recorded safeguard (checkpoint, backup, isolation) for this action. Do not treat approving it as recoverable.');
  }
  lines.push('', 'If you do not approve', toProse(record.declineEffect));
  return lines.join('\n');
}
