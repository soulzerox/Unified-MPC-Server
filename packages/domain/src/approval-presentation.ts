import {
  isValidApprovalRequestRecord,
  type ApprovalRequestRecord,
  type ApprovalReversibility,
  type ApprovalRiskCategory,
} from './approval-request.js';

/**
 * Plain-language presentation of one approval request (#19 §4, §5, §11, §23).
 *
 * The renderer is deliberately honest rather than persuasive: it only states
 * what the stored request actually records. Fields the request does not carry
 * (reversibility, safeguards, blast radius) are reported as not analysed
 * instead of being guessed, and agent-supplied rationale is shown separately
 * from the system-derived effect summary so a human never mistakes intent for
 * measured consequence.
 *
 * Localization changes only the catalogue of prose around the record. The
 * stored record, its frozen action, the action fingerprint, scope values,
 * timestamps and the canonical `Approve <id>` / `Deny <id>` reply commands are
 * byte-identical across locales, so a translation can never change what is
 * approved and the decision parser keeps seeing the same protocol tokens.
 *
 * This is presentation only. It grants nothing: the exact-action gate still
 * spends the record, and the reply lines it prints are interpreted by the
 * decision surface, never by the model.
 */

export interface ApprovalPresentationMessages {
  readonly title: (id: string) => string;
  readonly whatWillHappen: string;
  readonly whyIsNeeded: string;
  readonly noRationale: string;
  readonly rationale: (rationale: string) => string;
  readonly whatMayBeAffected: string;
  readonly risk: string;
  readonly categoryExplanations: Readonly<Record<ApprovalRiskCategory, string>>;
  readonly effectConfidence: string;
  readonly noConfidenceLimits: string;
  readonly canItBeUndone: string;
  readonly noReversibility: string;
  readonly undoPossible: (summary: string) => string;
  readonly undoImpossible: (summary: string) => string;
  readonly recovery: (recovery: string) => string;
  readonly whatProtectionExists: string;
  readonly noSafeguards: string;
  readonly ifYouDoNotApprove: string;
  readonly exactScope: string;
  readonly tool: (target: string) => string;
  readonly requestedBy: (id: string) => string;
  readonly workspace: (id: string) => string;
  readonly goal: (id: string) => string;
  readonly actionFingerprint: (fingerprint: string) => string;
  readonly requestedAt: (iso: string) => string;
  readonly expiresAt: (iso: string) => string;
  readonly grantingScope: string;
}

export interface ApprovalPresentationOptions {
  /** Language tag such as `en`, `th` or `th-TH`. The base subtag picks the catalogue; unknown locales fall back to English. */
  readonly locale?: string;
}

/**
 * Structured presentation fields one presentation adapter receives (#19 slice
 * 43/2). Built from a validated stored record, it deliberately omits the frozen
 * action, its fingerprint and the policy scope: an adapter can render or
 * localize these fields, but cannot echo or alter the authority behind them.
 */
export interface ApprovalPresentationRequest {
  readonly requestId: string;
  readonly category: ApprovalRiskCategory;
  readonly agentRationale?: string;
  readonly effectSummary: string;
  readonly blastRadius: readonly string[];
  readonly consequenceSummary: string;
  readonly reversibility?: ApprovalReversibility;
  readonly safeguards: readonly string[];
  readonly declineEffect: string;
  readonly uncertainty: readonly string[];
  readonly expiresAt: number;
}

export type ApprovalPresentationChoice = 'approve' | 'deny';
export type ApprovalPresentationIntentValue = 'approve' | 'deny' | 'unavailable';

/**
 * The only thing an intent-capable presentation adapter returns: one explicit
 * decision for the request id it was shown. It carries no fingerprint, scope
 * or grant and is never written directly; the broker revalidates the stored
 * record and owns the state transition.
 */
export interface ApprovalPresentationIntent {
  readonly requestId: string;
  readonly intent: ApprovalPresentationIntentValue;
}

/** Read-only adapter contract: present fields, return nothing and grant nothing. */
export interface ApprovalReadOnlyPresentationAdapter {
  present(request: ApprovalPresentationRequest): Promise<void> | void;
}

/**
 * Intent adapter contract: present one structured request with the choices the
 * broker allows and return only an intent keyed to the same explicit request
 * id. Adapters never choose the display session, credential or store path, and
 * an ambiguous reply is not an approval intent.
 */
export interface ApprovalIntentPresentationAdapter {
  present(
    request: ApprovalPresentationRequest,
    choices: readonly ApprovalPresentationChoice[],
  ): Promise<ApprovalPresentationIntent>;
}

export type ApprovalPresentationAdapter =
  | ApprovalReadOnlyPresentationAdapter
  | ApprovalIntentPresentationAdapter;

/**
 * Runtime guard for one adapter result. A value that is not exactly
 * `{ requestId, intent }` for the broker-resolved request id is refused rather
 * than coerced into a grant or a denial.
 */
export function parseApprovalPresentationIntent(
  value: unknown,
  requestId: string,
): ApprovalPresentationIntent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('requestId') || !keys.includes('intent')) return null;
  if (record.requestId !== requestId) return null;
  const intent = record.intent;
  if (intent !== 'approve' && intent !== 'deny' && intent !== 'unavailable') return null;
  return { requestId, intent };
}

export const APPROVAL_PRESENTATION_MESSAGES_EN: ApprovalPresentationMessages = {
  title: (id) => `Approval required — ${id}`,
  whatWillHappen: 'What will happen?',
  whyIsNeeded: 'Why is this needed?',
  noRationale: 'The requesting agent did not record a reason for this action. Treat it as unjustified unless the effect above is obviously intended.',
  rationale: (rationale) => `Reason requested by agent (not system-verified): ${rationale}`,
  whatMayBeAffected: 'What may be affected?',
  risk: 'Risk',
  categoryExplanations: {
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
  },
  effectConfidence: 'Effect confidence',
  noConfidenceLimits: '- Unified recorded no effect-confidence limits for this action.',
  canItBeUndone: 'Can it be undone?',
  noReversibility: 'Unified has no recorded reversibility analysis for this action. Assume it cannot be undone unless you can recover the affected state yourself.',
  undoPossible: (summary) => summary.length === 0 ? 'Undo: possible' : `Undo: possible — ${summary}`,
  undoImpossible: (summary) => summary.length === 0 ? 'Undo: not possible' : `Undo: not possible — ${summary}`,
  recovery: (recovery) => `Recovery: ${recovery}`,
  whatProtectionExists: 'What protection exists?',
  noSafeguards: 'Unified has no recorded safeguard (checkpoint, backup, isolation) for this action. Do not treat approving it as recoverable.',
  ifYouDoNotApprove: 'If you do not approve',
  exactScope: 'Exact scope',
  tool: (target) => `- Tool: ${target}`,
  requestedBy: (id) => `- Requested by: ${id}`,
  workspace: (id) => `- Workspace: ${id}`,
  goal: (id) => `- Goal: ${id}`,
  actionFingerprint: (fingerprint) => `- Action fingerprint: ${fingerprint}`,
  requestedAt: (iso) => `- Requested at: ${iso}`,
  expiresAt: (iso) => `- Expires at: ${iso}`,
  grantingScope: 'Approving allows exactly this frozen action, once. It does not grant broader permission, and a changed action needs a new request.',
};

export const APPROVAL_PRESENTATION_MESSAGES_TH: ApprovalPresentationMessages = {
  title: (id) => `ต้องขออนุมัติ — ${id}`,
  whatWillHappen: 'จะเกิดอะไรขึ้น?',
  whyIsNeeded: 'ทำไมจึงต้องทำ?',
  noRationale: 'เอเจนต์ผู้ขอไม่ได้บันทึกเหตุผลของการกระทำนี้ ให้ถือว่ายังไม่มีเหตุผลรองรับ เว้นแต่ผลกระทบข้างต้นจะชัดเจนว่าตรงตามเจตนา',
  rationale: (rationale) => `เหตุผลที่เอเจนต์ระบุ (ระบบไม่ได้ตรวจสอบ): ${rationale}`,
  whatMayBeAffected: 'อาจได้รับผลกระทบอะไร?',
  risk: 'ความเสี่ยง',
  categoryExplanations: {
    SAFE_READ: 'อ่านข้อมูลเท่านั้น ไม่ควรเปลี่ยนสิ่งใด',
    SAFE_BOUNDED_WRITE: 'เขียนไปยังเป้าหมายที่จำกัดและรู้จักภายในโปรเจกต์นี้',
    BOUNDED_MUTATION: 'เปลี่ยนไฟล์หรือสถานะ โดยจำกัดอยู่ในขอบเขตด้านล่าง',
    DESTRUCTIVE_FILE: 'ลบไฟล์อย่างถาวรหรือแทนที่เนื้อหาเดิม',
    DESTRUCTIVE_GIT: 'เขียนประวัติ Git ใหม่หรือทิ้งสถานะที่ Git ติดตามอยู่',
    PERMISSION_CHANGE: 'เปลี่ยนว่าใครหรือสิ่งใดได้รับอนุญาตให้ทำสิ่งใดหลังจากนี้',
    PACKAGE_INSTALL: 'เพิ่ม อัปเกรด หรือลบแพ็กเกจซอฟต์แวร์ที่ติดตั้ง',
    SYSTEM_CONFIGURATION: 'เปลี่ยนการตั้งค่าระบบนอกเหนือจากไฟล์ในโปรเจกต์นี้',
    NETWORK_MUTATION: 'ส่งการเปลี่ยนแปลงไปยังบริการระยะไกลผ่านเครือข่าย',
    EXTERNAL_SIDE_EFFECT: 'ก่อให้เกิดการเปลี่ยนแปลงนอกโปรเจกต์นี้ที่ Unified ไม่สามารถย้อนกลับได้ที่นี่',
    CREDENTIAL_OR_SECRET_ACCESS: 'แตะข้อมูลรับรองหรือข้อมูลลับที่จัดเก็บไว้',
    PRIVILEGED_SYSTEM: 'รันด้วยสิทธิ์ระดับผู้ดูแลระบบ',
    UNKNOWN_HIGH_RISK: 'Unified ไม่สามารถคาดการณ์ผลกระทบทั้งหมดได้แน่ชัด จึงถือว่ามีความเสี่ยงสูง',
  },
  effectConfidence: 'ความเชื่อมั่นต่อผลกระทบ',
  noConfidenceLimits: '- Unified ไม่ได้บันทึกข้อจำกัดความเชื่อมั่นต่อผลกระทบสำหรับการกระทำนี้',
  canItBeUndone: 'ย้อนกลับได้หรือไม่?',
  noReversibility: 'Unified ไม่มีการวิเคราะห์การย้อนกลับที่บันทึกไว้สำหรับการกระทำนี้ ให้ถือว่าย้อนกลับไม่ได้ เว้นแต่คุณสามารถกู้คืนสถานะที่ได้รับผลกระทบได้เอง',
  undoPossible: (summary) => summary.length === 0 ? 'ย้อนกลับได้' : `ย้อนกลับได้ — ${summary}`,
  undoImpossible: (summary) => summary.length === 0 ? 'ย้อนกลับไม่ได้' : `ย้อนกลับไม่ได้ — ${summary}`,
  recovery: (recovery) => `วิธีกู้คืน: ${recovery}`,
  whatProtectionExists: 'มีการป้องกันอะไรบ้าง?',
  noSafeguards: 'Unified ไม่ได้บันทึกมาตรการป้องกัน (จุดตรวจ สำรองข้อมูล หรือการแยกสภาพแวดล้อม) สำหรับการกระทำนี้ อย่าถือว่าการอนุมัติสามารถย้อนกลับได้',
  ifYouDoNotApprove: 'หากคุณไม่อนุมัติ',
  exactScope: 'ขอบเขตที่แน่นอน',
  tool: (target) => `- เครื่องมือ: ${target}`,
  requestedBy: (id) => `- ผู้ขอ: ${id}`,
  workspace: (id) => `- เวิร์กสเปซ: ${id}`,
  goal: (id) => `- เป้าหมาย: ${id}`,
  actionFingerprint: (fingerprint) => `- ลายนิ้วมือการกระทำ: ${fingerprint}`,
  requestedAt: (iso) => `- ขอเมื่อ: ${iso}`,
  expiresAt: (iso) => `- หมดอายุเมื่อ: ${iso}`,
  grantingScope: 'การอนุมัติดำเนินการเฉพาะการกระทำที่ตรึงไว้ครั้งนี้เท่านั้น ไม่ได้ให้สิทธิ์ที่กว้างขึ้น และหากการกระทำเปลี่ยนไปจะต้องขออนุมัติใหม่',
};

const MESSAGES_BY_LOCALE: ReadonlyMap<string, ApprovalPresentationMessages> = new Map([
  ['en', APPROVAL_PRESENTATION_MESSAGES_EN],
  ['th', APPROVAL_PRESENTATION_MESSAGES_TH],
]);

/** Resolve the presentation catalogue for a language tag; unknown or absent locales use English. */
export function resolveApprovalPresentationMessages(locale?: string): ApprovalPresentationMessages {
  if (typeof locale !== 'string') return APPROVAL_PRESENTATION_MESSAGES_EN;
  const base = locale.trim().toLowerCase().split(/[-_]/u)[0] ?? '';
  return MESSAGES_BY_LOCALE.get(base) ?? APPROVAL_PRESENTATION_MESSAGES_EN;
}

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
 * Project one stored record onto the structured presentation fields an adapter
 * may see (#19 slice 43/2). Revalidates and sanitizes prose exactly as the
 * renderer does, and throws `TypeError` instead of presenting a malformed
 * record. Locale never enters this projection, so the stored record, action
 * fingerprint and scope are untouched by presentation language.
 */
export function buildApprovalPresentationRequest(record: ApprovalRequestRecord): ApprovalPresentationRequest {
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
    ...(record.reversibility.recovery === undefined ? {} : { recovery: toProse(record.reversibility.recovery) }),
  };
  return {
    requestId: record.id,
    category: record.category,
    ...(recordedRationale === undefined ? {} : { agentRationale: recordedRationale }),
    effectSummary: toProse(record.effectSummary),
    blastRadius,
    consequenceSummary: toProse(record.consequenceSummary),
    ...(reversibility === undefined ? {} : { reversibility }),
    safeguards,
    declineEffect: toProse(record.declineEffect),
    uncertainty,
    expiresAt: record.expiresAt,
  };
}

/**
 * Render the approval message a client shows before asking a human.
 * Throws `TypeError` for a record that would not pass storage validation, so a
 * malformed record is never presented as if it were a real pending request.
 */
export function renderApprovalPresentation(record: ApprovalRequestRecord, options: ApprovalPresentationOptions = {}): string {
  const messages = resolveApprovalPresentationMessages(options.locale);
  const request = buildApprovalPresentationRequest(record);
  const summary = renderApprovalSummaryFromRequest(request, options);
  const scope = readScopeFacts(record.scopeJson);
  const target = scope.resource === undefined
    ? undefined
    : scope.action === undefined ? scope.resource : `${scope.resource} (${scope.action})`;
  const lines: string[] = [summary, '', messages.exactScope];
  if (target !== undefined) lines.push(messages.tool(target));
  if (scope.principal !== undefined) lines.push(messages.requestedBy(scope.principal));
  lines.push(messages.workspace(scope.workspaceId ?? record.workspaceId));
  if (record.goalId !== undefined) lines.push(messages.goal(record.goalId));
  lines.push(
    messages.actionFingerprint(record.actionFingerprint),
    messages.requestedAt(isoTimestamp(record.createdAt, 'requested')),
    messages.expiresAt(isoTimestamp(record.expiresAt, 'expiry')),
    '',
    // No label prefix and never localized: `parseApprovalDecisionReply` accepts
    // only a whole bare command, so the printed line a human copies back must
    // itself be the canonical reply; `Approve: Approve <id>` is refused as
    // `not-a-command`.
    `Approve ${record.id}`,
    `Deny ${record.id}`,
    '',
    messages.grantingScope,
  );
  return lines.join('\n');
}

/**
 * Render the read-only summary from structured presentation fields. This is
 * the CLI/broker shared renderer an adapter can reuse: it prints only the
 * plain-language effect, why it was asked, what may be affected, risk,
 * reversibility and protections, never the exact-scope block, action
 * fingerprint, timestamps or `Approve`/`Deny` reply lines.
 */
export function renderApprovalSummaryFromRequest(
  request: ApprovalPresentationRequest,
  options: ApprovalPresentationOptions = {},
): string {
  const messages = resolveApprovalPresentationMessages(options.locale);
  requireDisplayableId(request.requestId, 'request id');
  const rationale = request.agentRationale === undefined ? '' : toProse(request.agentRationale);
  const recordedRationale = rationale.length === 0 ? undefined : rationale;
  const uncertainty = request.uncertainty.map((entry) => toProse(entry)).filter((entry) => entry.length > 0);
  const blastRadius = request.blastRadius.map((entry) => toProse(entry)).filter((entry) => entry.length > 0);
  const safeguards = request.safeguards.map((entry) => toProse(entry)).filter((entry) => entry.length > 0);
  const reversibility = request.reversibility === undefined ? undefined : {
    canUndo: request.reversibility.canUndo,
    summary: toProse(request.reversibility.summary),
    recovery: request.reversibility.recovery === undefined ? undefined : toProse(request.reversibility.recovery),
  };
  const lines: string[] = [
    messages.title(request.requestId),
    '',
    messages.whatWillHappen,
    toProse(request.effectSummary),
    '',
    messages.whyIsNeeded,
    recordedRationale === undefined
      ? messages.noRationale
      : messages.rationale(recordedRationale),
    '',
    messages.whatMayBeAffected,
    toProse(request.consequenceSummary),
  ];
  for (const entry of blastRadius) lines.push(`- ${entry}`);
  lines.push(
    '',
    messages.risk,
    `${messages.categoryExplanations[request.category]} (${request.category})`,
    '',
    messages.effectConfidence,
    ...(uncertainty.length > 0
      ? uncertainty.map((entry) => `- ${entry}`)
      : [messages.noConfidenceLimits]),
    '',
    messages.canItBeUndone,
  );
  if (reversibility === undefined) {
    lines.push(messages.noReversibility);
  } else {
    lines.push(reversibility.canUndo
      ? messages.undoPossible(reversibility.summary)
      : messages.undoImpossible(reversibility.summary));
    if (reversibility.recovery !== undefined && reversibility.recovery.length > 0) {
      lines.push(messages.recovery(reversibility.recovery));
    }
  }
  lines.push('', messages.whatProtectionExists);
  if (safeguards.length > 0) {
    for (const entry of safeguards) lines.push(`- ${entry}`);
  } else {
    lines.push(messages.noSafeguards);
  }
  lines.push('', messages.ifYouDoNotApprove, toProse(request.declineEffect));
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
export function renderApprovalSummary(record: ApprovalRequestRecord, options: ApprovalPresentationOptions = {}): string {
  return renderApprovalSummaryFromRequest(buildApprovalPresentationRequest(record), options);
}
