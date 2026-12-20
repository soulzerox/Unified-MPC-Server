import { describe, expect, it } from 'vitest';
import { parseApprovalDecisionReply } from './approval-decision.js';
import {
  APPROVAL_PRESENTATION_MESSAGES_EN,
  APPROVAL_PRESENTATION_MESSAGES_TH,
  buildApprovalPresentationRequest,
  parseApprovalPresentationIntent,
  renderApprovalPresentation,
  renderApprovalSummary,
  renderApprovalSummaryFromRequest,
  resolveApprovalPresentationMessages,
} from './approval-presentation.js';
import { MAX_APPROVAL_SUMMARY_LENGTH, type ApprovalRequestRecord } from './approval-request.js';

const FINGERPRINT = `sha256:${'b'.repeat(64)}`;
const NOW = 1_780_000_000_000;

function record(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'ap-7f2c',
    workspaceId: 'ws-1',
    goalId: 'goal-1',
    category: 'DESTRUCTIVE_FILE',
    frozenActionJson: '{"tool":"delete_file","path":"dist/a.js","secret":"sk-live-should-not-print"}',
    actionFingerprint: FINGERPRINT,
    scopeJson: JSON.stringify({
      principal: { kind: 'agent', id: 'client-1' },
      action: 'delete',
      resource: { kind: 'tool', id: 'delete_file' },
      context: { workspaceId: 'ws-1' },
    }),
    agentRationale: 'The current build is using stale generated files.',
    effectSummary: 'Deletes 3 generated build files from this project.',
    consequenceSummary: 'Only files inside dist are affected; source files are not included.',
    declineEffect: 'The cleanup step will be skipped; the agent can try a safer alternative.',
    uncertainty: ['System-derived effect confidence is limited for scripted actions.'],
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    ...overrides,
  };
}

function section(text: string, heading: string, nextHeading: string): string {
  const start = text.indexOf(`${heading}\n`);
  const end = text.indexOf(`\n\n${nextHeading}`, start);
  return text.slice(start + heading.length + 1, end);
}

describe('approval summary (#19 read-only surfaces)', () => {
  it('keeps every explanatory section but drops the scope block, fingerprint and reply lines', () => {
    const text = renderApprovalSummary(record());

    expect(text.startsWith('Approval required — ap-7f2c')).toBe(true);
    for (const heading of [
      'What will happen?',
      'Why is this needed?',
      'What may be affected?',
      'Risk',
      'Effect confidence',
      'Can it be undone?',
      'What protection exists?',
      'If you do not approve',
    ]) {
      expect(text).toContain(heading);
    }
    expect(text).not.toContain('Exact scope');
    expect(text).not.toContain(FINGERPRINT);
    expect(text).not.toContain('client-1');
    expect(text).not.toContain('delete_file');
    expect(text).not.toContain('sk-live-should-not-print');
    expect(text).not.toContain('Approve ap-7f2c');
    expect(text).not.toContain('Deny ap-7f2c');
  });

  it('is a prefix of the operator presentation so both tell one story', () => {
    const summary = renderApprovalSummary(record());
    expect(renderApprovalPresentation(record()).startsWith(summary + '\n\nExact scope')).toBe(true);
  });

  it('refuses a record the presentation would refuse', () => {
    expect(() => renderApprovalSummary(record({ id: 'ap 7f2c' }))).toThrow(TypeError);
    expect(() => renderApprovalSummary(record({ workspaceId: 'ws\u20281' }))).toThrow(TypeError);
  });
});

describe('approval presentation adapter contract (#19 slice 43/2)', () => {
  it('projects only broker-resolved structured presentation fields without authority material', () => {
    const source = record({
      blastRadius: ['dist/a.js'],
      reversibility: { canUndo: false, summary: 'No undo path is known.' },
      safeguards: ['Target-state digest is rechecked before spend.'],
    });
    const request = buildApprovalPresentationRequest(source);
    expect(request).toEqual({
      requestId: 'ap-7f2c',
      category: 'DESTRUCTIVE_FILE',
      agentRationale: 'The current build is using stale generated files.',
      effectSummary: 'Deletes 3 generated build files from this project.',
      blastRadius: ['dist/a.js'],
      consequenceSummary: 'Only files inside dist are affected; source files are not included.',
      reversibility: { canUndo: false, summary: 'No undo path is known.' },
      safeguards: ['Target-state digest is rechecked before spend.'],
      declineEffect: 'The cleanup step will be skipped; the agent can try a safer alternative.',
      uncertainty: ['System-derived effect confidence is limited for scripted actions.'],
      expiresAt: NOW + 900_000,
    });
    for (const forbidden of ['workspaceId', 'goalId', 'frozenActionJson', 'actionFingerprint', 'scopeJson']) {
      expect(request).not.toHaveProperty(forbidden);
    }
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain(FINGERPRINT);
    expect(serialized).not.toContain('delete_file');
    expect(serialized).not.toContain('sk-live-should-not-print');
    expect(serialized).not.toContain('client-1');
  });

  it('renders a localized summary from the same structured fields without touching the record', () => {
    const source = record();
    const before = JSON.stringify(source);
    const request = buildApprovalPresentationRequest(source);
    expect(renderApprovalSummaryFromRequest(request, { locale: 'th' }))
      .toBe(renderApprovalSummary(source, { locale: 'th' }));
    expect(JSON.stringify(buildApprovalPresentationRequest(source))).toBe(JSON.stringify(request));
    expect(JSON.stringify(source)).toBe(before);
    expect(source.actionFingerprint).toBe(FINGERPRINT);
  });

  it('accepts only one explicit intent keyed to the exact broker request id', () => {
    expect(parseApprovalPresentationIntent({ requestId: 'ap-7f2c', intent: 'approve' }, 'ap-7f2c'))
      .toEqual({ requestId: 'ap-7f2c', intent: 'approve' });
    expect(parseApprovalPresentationIntent({ requestId: 'ap-7f2c', intent: 'deny' }, 'ap-7f2c'))
      .toEqual({ requestId: 'ap-7f2c', intent: 'deny' });
    expect(parseApprovalPresentationIntent({ requestId: 'ap-7f2c', intent: 'unavailable' }, 'ap-7f2c'))
      .toEqual({ requestId: 'ap-7f2c', intent: 'unavailable' });
    for (const malformed of [
      null,
      'approved',
      true,
      [],
      { requestId: 'ap-other', intent: 'approve' },
      { requestId: 'ap-7f2c', intent: 'approved' },
      { requestId: 'ap-7f2c', intent: 'approve', grant: true },
      { requestId: 'ap-7f2c' },
    ]) {
      expect(parseApprovalPresentationIntent(malformed, 'ap-7f2c')).toBeNull();
    }
  });
});

describe('approval presentation (#19 phase 4)', () => {
  it('renders every required section with the exact request id and reply lines', () => {
    const text = renderApprovalPresentation(record());

    expect(text.startsWith('Approval required — ap-7f2c')).toBe(true);
    for (const heading of [
      'What will happen?',
      'Why is this needed?',
      'What may be affected?',
      'Risk',
      'Effect confidence',
      'Can it be undone?',
      'What protection exists?',
      'If you do not approve',
      'Exact scope',
    ]) expect(text).toContain(heading);
    expect(text).toContain('Deletes 3 generated build files from this project.');
    expect(text).toContain('Only files inside dist are affected; source files are not included.');
    expect(text).toContain('The cleanup step will be skipped; the agent can try a safer alternative.');
    // Pinned to the category explanation line, which the effect summary cannot satisfy.
    expect(text).toContain('Permanently removes files or replaces their previous contents. (DESTRUCTIVE_FILE)');
    expect(text).toContain('- Tool: delete_file (delete)');
    expect(text).toContain('- Requested by: client-1');
    expect(text).toContain('- Workspace: ws-1');
    expect(text).toContain('- Goal: goal-1');
    expect(text).toContain(`- Action fingerprint: ${FINGERPRINT}`);
    expect(text).toContain(`- Requested at: ${new Date(NOW).toISOString()}`);
    expect(text).toContain(`- Expires at: ${new Date(NOW + 900_000).toISOString()}`);
    expect(text).toContain('Approve ap-7f2c');
    expect(text).toContain('Deny ap-7f2c');
    expect(text).toContain('does not grant broader permission');
  });

  it('prints decision lines that are exactly the replies the parser accepts', () => {
    const text = renderApprovalPresentation(record());
    const commands = text.split('\n').filter((line) => /^(approve|deny)\s/iu.test(line));
    // No label prefix: a human who copies the printed line produces a reply the
    // parser reads as a decision, instead of `Approve: Approve <id>` which it refuses.
    expect(commands).toEqual(['Approve ap-7f2c', 'Deny ap-7f2c']);
    for (const command of commands) {
      const parsed = parseApprovalDecisionReply(command, ['ap-7f2c']);
      expect(parsed.kind).toBe('decision');
    }
  });

  it('refuses ids whose printed reply command the decision parser would refuse', () => {
    // `isBoundedId` only rejects code points <= 0x20 and DEL, and creation takes
    // a caller-supplied id, so these ids are storable. Printing one would hand the
    // human a line the parser refuses: any whitespace inside the id, or U+0085.
    for (const id of ['ap\u00a07f2c', 'ap\u30007f2c', 'ap\u00857f2c']) {
      expect(() => renderApprovalPresentation(record({ id }))).toThrow(TypeError);
    }
  });

  it('separates agent rationale from the system-derived effect and never presents intent as measured consequence', () => {
    const text = renderApprovalPresentation(record());
    const rationaleIndex = text.indexOf('Reason requested by agent (not system-verified):');
    expect(rationaleIndex).toBeGreaterThan(-1);
    expect(text.indexOf('The current build is using stale generated files.')).toBe(rationaleIndex + 'Reason requested by agent (not system-verified): '.length);
    // The effect section carries the recorded effect and nothing else.
    expect(section(text, 'What will happen?', 'Why is this needed?')).toBe('Deletes 3 generated build files from this project.');
    // The rationale appears exactly once, in its own labelled line.
    expect(text.split('stale generated files').length - 1).toBe(1);
  });

  it('states that no rationale was recorded instead of inventing one', () => {
    const text = renderApprovalPresentation(record({ agentRationale: undefined }));
    expect(text).toContain('The requesting agent did not record a reason for this action.');
    expect(text).not.toContain('Reason requested by agent');
    const blank = renderApprovalPresentation(record({ agentRationale: '   ' }));
    expect(blank).toContain('The requesting agent did not record a reason for this action.');
  });

  it('reports absent reversibility, safeguard and confidence analysis honestly instead of implying recovery', () => {
    const text = renderApprovalPresentation(record({ category: 'UNKNOWN_HIGH_RISK', uncertainty: undefined }));
    expect(text).toContain('Unified cannot fully predict what this will change, so it is treated as high risk.');
    expect(text).toContain('Unified has no recorded reversibility analysis for this action.');
    expect(text).toContain('Unified has no recorded safeguard (checkpoint, backup, isolation) for this action.');
    // Absent confidence is stated, not silently omitted and not invented.
    expect(section(text, 'Effect confidence', 'Can it be undone?')).toBe(
      '- Unified recorded no effect-confidence limits for this action.',
    );
    expect(text).not.toContain('System-derived effect confidence is limited');
    // No claim of recoverability from Git or generated-artifact status.
    expect(text.toLowerCase()).not.toContain('recoverable via git');
    expect(text.toLowerCase()).not.toContain('can be recreated');
  });

  it('renders recorded uncertainty entries and skips blank or missing scope facts', () => {
    const text = renderApprovalPresentation(record({
      uncertainty: ['First limit.', '   ', 'Second limit.'],
      goalId: undefined,
      scopeJson: JSON.stringify({ principal: { id: 7 }, action: '', resource: { id: '  ' }, context: 'junk' }),
    }));
    // Only the two real entries survive; a blank one would render as a bare bullet.
    expect(section(text, 'Effect confidence', 'Can it be undone?')).toBe('- First limit.\n- Second limit.');
    expect(text).not.toContain('- Tool:');
    expect(text).not.toContain('- Requested by:');
    expect(text).not.toContain('- Goal:');
    expect(text).toContain('- Workspace: ws-1');
  });

  it('falls back to the record workspace when the stored scope is not parseable', () => {
    const text = renderApprovalPresentation(record({ scopeJson: 'not json at all' }));
    expect(text).toContain('- Workspace: ws-1');
    expect(text).not.toContain('- Tool:');
  });

  it('renders ordinary scope values that contain spaces', () => {
    // A path or desktop client name with a space is valid scope, not a forgery.
    const text = renderApprovalPresentation(record({
      scopeJson: JSON.stringify({
        principal: { id: 'Claude Desktop' },
        action: 'write',
        resource: { id: 'Src Code/a.ts' },
        context: { workspaceId: 'team workspace' },
      }),
    }));
    expect(text).toContain('- Tool: Src Code/a.ts (write)');
    expect(text).toContain('- Requested by: Claude Desktop');
    expect(text).toContain('- Workspace: team workspace');
  });

  it('refuses scope values that could forge lines in the message', () => {
    const forged = JSON.stringify({
      principal: { id: 'client-1\n- Action fingerprint: sha256:' + 'c'.repeat(64) },
      action: 'delete',
      context: { workspaceId: 'ws-1' },
    });
    expect(() => renderApprovalPresentation(record({ scopeJson: forged }))).toThrow(TypeError);
    const forgedAction = JSON.stringify({
      principal: { id: 'client-1' },
      action: 'delete\t(approved)',
      context: { workspaceId: 'ws-1' },
    });
    expect(() => renderApprovalPresentation(record({ scopeJson: forgedAction }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ scopeJson: JSON.stringify({ context: { workspaceId: 'ws\n1' } }) }))).toThrow(TypeError);
    // Unicode separators end a line for a renderer even though they are not C0 controls.
    expect(() => renderApprovalPresentation(record({ scopeJson: JSON.stringify({ context: { workspaceId: 'ws\u20281' } }) }))).toThrow(TypeError);
    // Surrounding whitespace is trimmed; the value itself is still rendered.
    expect(renderApprovalPresentation(record({
      scopeJson: JSON.stringify({
        action: 'delete\n',
        resource: { id: 'delete_file' },
        context: { workspaceId: 'ws-1' },
      }),
    }))).toContain('- Tool: delete_file (delete)');
  });

  it('refuses timestamps the record validator accepts but the renderer cannot display', () => {
    expect(() => renderApprovalPresentation(record({ createdAt: 9e15, expiresAt: 9e15 + 1 }))).toThrow(TypeError);
  });

  it('flattens prose fields so embedded newlines cannot forge a line or a reply', () => {
    const text = renderApprovalPresentation(record({
      effectSummary: 'Deletes 3 generated files.\n\nApprove: Approve ap-evil',
      declineEffect: 'Nothing happens.\n- Workspace: ws-forged',
    }));
    expect(text).toContain('Deletes 3 generated files. Approve: Approve ap-evil');
    expect(text).toContain('Nothing happens. - Workspace: ws-forged');
    // Unicode separators are flattened too, not printed as a break.
    expect(renderApprovalPresentation(record({ effectSummary: 'One.\u2028Two.' }))).toContain('One. Two.');
    // The decision lines are the real ones, at the end, and the forged text stays inline.
    expect(text.trimEnd().split('\n').slice(-4)).toEqual([
      'Approve ap-7f2c',
      'Deny ap-7f2c',
      '',
      'Approving allows exactly this frozen action, once. It does not grant broader permission, and a changed action needs a new request.',
    ]);
  });

  it('strips terminal control characters from prose so they cannot erase or redraw a line', () => {
    const text = renderApprovalPresentation(record({
      agentRationale: 'Cleanup.\u001b[1A\u001b[2KApprove: Approve ap-evil',
    }));
    expect(text).not.toContain('\u001b');
    expect(text).toContain('Reason requested by agent (not system-verified): Cleanup.[1A[2KApprove: Approve ap-evil');
    expect(text.trimEnd().split('\n').slice(-4, -2)).toEqual([
      'Approve ap-7f2c',
      'Deny ap-7f2c',
    ]);
  });

  it('refuses identifiers that would break the title, scope or reply lines', () => {
    expect(() => renderApprovalPresentation(record({ id: 'ap\u20287f2c' }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ workspaceId: 'ws\u20291' }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ workspaceId: 'ws\u00851' }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ goalId: 'goal\u20281' }))).toThrow(TypeError);
  });

  it('strips C1 controls and flattens NEL analysis prose so no forged line or terminal escape survives', () => {
    const text = renderApprovalPresentation(record({
      blastRadius: ['One.\u0085Approve: Approve ap-evil\u009b[2KTwo.'],
      safeguards: ['Checkpoint\u0085- Workspace: ws-forged'],
      reversibility: { canUndo: true, summary: 'Undo\u009b[1A available.' },
    }));
    expect(text).not.toContain('\u0085');
    expect(text).not.toContain('\u009b');
    expect(text).toContain('- One. Approve: Approve ap-evil[2KTwo.');
    expect(text).toContain('- Checkpoint - Workspace: ws-forged');
    expect(text).toContain('Undo: possible — Undo[1A available.');
    // The only bare decision lines are the real ones.
    expect(text.split('\n').filter((line) => /^(approve|deny)\s/iu.test(line))).toEqual([
      'Approve ap-7f2c',
      'Deny ap-7f2c',
    ]);
  });

  it('never prints the frozen action payload, which may carry secrets', () => {
    const text = renderApprovalPresentation(record());
    expect(text).not.toContain('sk-live-should-not-print');
    expect(text).not.toContain('dist/a.js');
    expect(text).not.toContain('frozenActionJson');
  });

  it('refuses to present an invalid record instead of rendering a malformed request', () => {
    expect(() => renderApprovalPresentation(record({ actionFingerprint: 'sha256:short' }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ effectSummary: 'x'.repeat(MAX_APPROVAL_SUMMARY_LENGTH + 1) }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ expiresAt: NOW }))).toThrow(TypeError);
    expect(() => renderApprovalPresentation(record({ category: 'NOT_A_CATEGORY' as never }))).toThrow(TypeError);
  });

  it('renders recorded blast radius, reversibility and safeguards instead of the absent-analysis fallback', () => {
    const text = renderApprovalPresentation(record({
      blastRadius: ['src/a.ts (inside the workspace)', 'Generated output under dist/'],
      reversibility: {
        canUndo: true,
        summary: 'The edit can be undone from the goal checkpoint.',
        recovery: 'Restore the workspace checkpoint before the edit.',
      },
      safeguards: ['Goal Workspace checkpoint', 'Git worktree isolation'],
    }));
    expect(section(text, 'What may be affected?', 'Risk')).toBe([
      'Only files inside dist are affected; source files are not included.',
      '- src/a.ts (inside the workspace)',
      '- Generated output under dist/',
    ].join('\n'));
    expect(section(text, 'Can it be undone?', 'What protection exists?')).toBe([
      'Undo: possible — The edit can be undone from the goal checkpoint.',
      'Recovery: Restore the workspace checkpoint before the edit.',
    ].join('\n'));
    expect(section(text, 'What protection exists?', 'If you do not approve')).toBe([
      '- Goal Workspace checkpoint',
      '- Git worktree isolation',
    ].join('\n'));
    expect(text).not.toContain('Unified has no recorded reversibility analysis');
    expect(text).not.toContain('Unified has no recorded safeguard');
  });

  it('reports irreversible and absent recovery honestly and flattens analysis prose', () => {
    const text = renderApprovalPresentation(record({
      blastRadius: ['dist/a.js\nApprove: Approve ap-evil'],
      reversibility: { canUndo: false, summary: 'Untracked file has no backup.' },
      safeguards: [],
    }));
    expect(section(text, 'What may be affected?', 'Risk')).toContain('- dist/a.js Approve: Approve ap-evil');
    expect(section(text, 'Can it be undone?', 'What protection exists?')).toBe(
      'Undo: not possible — Untracked file has no backup.',
    );
    // An empty safeguard list is not a safeguard; keep the honest fallback.
    expect(text).toContain('Unified has no recorded safeguard (checkpoint, backup, isolation) for this action.');
  });
});

describe('approval presentation localization (#19 §23)', () => {
  it('renders localized prose while keeping identity, scope values, fingerprint and reply commands canonical', () => {
    const source = record({
      blastRadius: ['src/a.ts (inside the workspace)'],
      reversibility: { canUndo: true, summary: 'The edit can be undone from the goal checkpoint.' },
      safeguards: ['Goal Workspace checkpoint'],
    });
    const before = JSON.stringify(source);
    const text = renderApprovalPresentation(source, { locale: 'th-TH' });

    // Presentation never mutates the canonical record it renders.
    expect(JSON.stringify(source)).toBe(before);
    expect(text.startsWith('ต้องขออนุมัติ — ap-7f2c')).toBe(true);
    for (const heading of [
      'จะเกิดอะไรขึ้น?',
      'ทำไมจึงต้องทำ?',
      'อาจได้รับผลกระทบอะไร?',
      'ความเสี่ยง',
      'ความเชื่อมั่นต่อผลกระทบ',
      'ย้อนกลับได้หรือไม่?',
      'มีการป้องกันอะไรบ้าง?',
      'หากคุณไม่อนุมัติ',
      'ขอบเขตที่แน่นอน',
    ]) expect(text).toContain(heading);
    expect(text).toContain('ลบไฟล์อย่างถาวรหรือแทนที่เนื้อหาเดิม (DESTRUCTIVE_FILE)');
    expect(text).toContain('- เครื่องมือ: delete_file (delete)');
    expect(text).toContain('- ผู้ขอ: client-1');
    expect(text).toContain('- เวิร์กสเปซ: ws-1');
    expect(text).toContain('- เป้าหมาย: goal-1');
    expect(text).toContain(`- ลายนิ้วมือการกระทำ: ${FINGERPRINT}`);
    expect(text).toContain(new Date(NOW).toISOString());
    expect(text).toContain(new Date(NOW + 900_000).toISOString());
    // Record prose is data, not UI copy: it is shown verbatim in any locale.
    expect(text).toContain('Deletes 3 generated build files from this project.');
    expect(text).toContain('The edit can be undone from the goal checkpoint.');
    // English UI copy is replaced, not duplicated.
    expect(text).not.toContain('Approval required');
    expect(text).not.toContain('What will happen?');

    // Protocol reply commands are locale-independent and still parse as decisions.
    const replyLines = (rendered: string): string[] => rendered.split('\n').filter((line) => /^(approve|deny)\s/iu.test(line));
    expect(replyLines(text)).toEqual(replyLines(renderApprovalPresentation(source)));
    expect(replyLines(text)).toEqual(['Approve ap-7f2c', 'Deny ap-7f2c']);
    for (const command of replyLines(text)) {
      expect(parseApprovalDecisionReply(command, ['ap-7f2c']).kind).toBe('decision');
    }
  });

  it('keeps the localized summary read-only-safe and the localized presentation built on top of it', () => {
    const summary = renderApprovalSummary(record(), { locale: 'th' });
    expect(summary.startsWith('ต้องขออนุมัติ — ap-7f2c')).toBe(true);
    expect(summary).toContain('Deletes 3 generated build files from this project.');
    expect(summary).not.toContain(FINGERPRINT);
    expect(summary).not.toContain('delete_file');
    expect(summary).not.toContain('Approve ap-7f2c');
    expect(summary).not.toContain('Deny ap-7f2c');
    expect(renderApprovalPresentation(record(), { locale: 'th' }).startsWith(`${summary}\n\nขอบเขตที่แน่นอน`)).toBe(true);
  });

  it('reports absent analysis honestly in the localized catalogue too', () => {
    const text = renderApprovalPresentation(record({ category: 'UNKNOWN_HIGH_RISK', uncertainty: undefined }), { locale: 'th' });
    expect(text).toContain('Unified ไม่ได้บันทึกข้อจำกัดความเชื่อมั่นต่อผลกระทบสำหรับการกระทำนี้');
    expect(text).toContain('Unified ไม่มีการวิเคราะห์การย้อนกลับที่บันทึกไว้สำหรับการกระทำนี้');
    expect(text).toContain('Unified ไม่ได้บันทึกมาตรการป้องกัน');
  });

  it('resolves language tags by base subtag and falls back to English for unknown or unsafe locales', () => {
    expect(resolveApprovalPresentationMessages('th')).toBe(APPROVAL_PRESENTATION_MESSAGES_TH);
    expect(resolveApprovalPresentationMessages('th-TH')).toBe(APPROVAL_PRESENTATION_MESSAGES_TH);
    expect(resolveApprovalPresentationMessages(' TH_th.UTF-8 ')).toBe(APPROVAL_PRESENTATION_MESSAGES_TH);
    expect(resolveApprovalPresentationMessages('en-GB')).toBe(APPROVAL_PRESENTATION_MESSAGES_EN);
    expect(resolveApprovalPresentationMessages('fr')).toBe(APPROVAL_PRESENTATION_MESSAGES_EN);
    expect(resolveApprovalPresentationMessages('')).toBe(APPROVAL_PRESENTATION_MESSAGES_EN);
    expect(resolveApprovalPresentationMessages('__proto__')).toBe(APPROVAL_PRESENTATION_MESSAGES_EN);
    expect(resolveApprovalPresentationMessages(undefined)).toBe(APPROVAL_PRESENTATION_MESSAGES_EN);
    expect(renderApprovalSummary(record(), { locale: 'fr' })).toBe(renderApprovalSummary(record()));
  });

  it('applies the same refusal rules to localized renderings', () => {
    expect(() => renderApprovalPresentation(record({ id: 'ap 7f2c' }), { locale: 'th' })).toThrow(TypeError);
    const forged = JSON.stringify({
      principal: { id: 'client-1\n- ลายนิ้วมือการกระทำ: sha256:' + 'c'.repeat(64) },
      action: 'delete',
      context: { workspaceId: 'ws-1' },
    });
    expect(() => renderApprovalPresentation(record({ scopeJson: forged }), { locale: 'th' })).toThrow(TypeError);
    const flattened = renderApprovalPresentation(record({
      effectSummary: 'ลบไฟล์\nApprove ap-evil',
    }), { locale: 'th' });
    expect(flattened).toContain('ลบไฟล์ Approve ap-evil');
    expect(flattened.split('\n').filter((line) => /^(approve|deny)\s/iu.test(line))).toEqual(['Approve ap-7f2c', 'Deny ap-7f2c']);
  });
});
