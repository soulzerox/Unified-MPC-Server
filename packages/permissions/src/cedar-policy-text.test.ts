import { describe, expect, it } from 'vitest';
import type { PolicyRule } from './policy-engine.js';
import { renderCedarPolicySet } from './cedar-policy-text.js';

const HEADER = [
  '// Unified #134 policy set rendered for a Cedar evaluator (spike).',
  '// Default-deny: no matching permit means deny; forbid wins over permit.',
  '// @requires_approval permits are ASK markers for #19: an annotation-aware',
  '// consumer must intercept them; vanilla Cedar would read them as ALLOW.',
].join('\n');

describe('renderCedarPolicySet (#134 Cedar spike)', () => {
  it('renders an allow rule with exact-match dimensions', () => {
    const rules: PolicyRule[] = [
      { id: 'allow-edit', effect: 'allow', actions: ['edit'], workspaceIds: ['ws-1'] },
    ];
    expect(renderCedarPolicySet(rules)).toBe([
      HEADER,
      '',
      '@id("allow-edit")',
      'permit (',
      '  principal,',
      '  action,',
      '  resource',
      ') when {',
      '  action in [Action::"edit"] &&',
      '  context.workspaceId in ["ws-1"]',
      '};',
      '',
    ].join('\n'));
  });

  it('renders deny as forbid and requires_approval as permit with annotation', () => {
    const rules: PolicyRule[] = [
      { id: 'deny-secret', effect: 'deny', resourceKinds: ['secret'] },
      { id: 'ask-publish', effect: 'requires_approval', actions: ['publish'], goalIds: ['goal-1'] },
    ];
    const text = renderCedarPolicySet(rules);
    expect(text).toContain('@id("deny-secret")\nforbid (');
    expect(text).toContain('@id("ask-publish")\n@requires_approval\npermit (');
    expect(text).toContain('resource.type in ["secret"]');
    expect(text).toContain('context.goalId in ["goal-1"]');
  });

  it('renders wildcards as no conjunct and a dimension-free rule as when true', () => {
    const text = renderCedarPolicySet([{ id: 'allow-all', effect: 'allow' }]);
    expect(text).toContain(') when {\n  true\n};');
    expect(text).not.toContain('principal.type');
  });

  it('sorts and dedupes dimension values deterministically, keeps rule order', () => {
    const rules: PolicyRule[] = [
      { id: 'b-rule', effect: 'allow', principalKinds: ['user', 'agent', 'user'], executionGenerations: [4, 3, 3] },
      { id: 'a-rule', effect: 'deny', actions: ['read', 'edit'] },
    ];
    const text = renderCedarPolicySet(rules);
    expect(text).toContain('principal.type in ["agent", "user"]');
    expect(text).toContain('context.executionGeneration in [3, 4]');
    expect(text).toContain('action in [Action::"edit", Action::"read"]');
    expect(text.indexOf('@id("b-rule")')).toBeLessThan(text.indexOf('@id("a-rule")'));
  });

  it('renders an empty ruleset as header-only default-deny', () => {
    expect(renderCedarPolicySet([])).toBe(`${HEADER}\n\n// (no rules — default deny)\n`);
  });

  it('escapes quotes and backslashes in ids and values', () => {
    const text = renderCedarPolicySet([
      { id: 'a"b\\c', effect: 'allow', workspaceIds: ['ws-"1'] },
    ]);
    expect(text).toContain('@id("a\\"b\\\\c")');
    expect(text).toContain('context.workspaceId in ["ws-\\"1"]');
  });

  it('refuses malformed rule sets', () => {
    const base: PolicyRule = { id: 'ok', effect: 'allow' };
    expect(() => renderCedarPolicySet([{ ...base, id: ' ' }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, id: 'bad\nid' }])).toThrow();
    expect(() => renderCedarPolicySet([base, { ...base }])).toThrow(/duplicate/);
    expect(() => renderCedarPolicySet([{ ...base, effect: 'maybe' as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, actions: [] }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, actions: ['fly'] as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, principalKinds: ['root'] as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, resourceKinds: ['galaxy'] as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, workspaceIds: [' '] }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, workspaceIds: 'prod' as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, actions: 'edit' as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, goalIds: 'goal-1' as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, executionGenerations: '3' as never }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, executionGenerations: [-1] }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, executionGenerations: [1.5] }])).toThrow();
    expect(() => renderCedarPolicySet([{ ...base, executionGenerations: [1e21] }])).toThrow();
    expect(() => renderCedarPolicySet(undefined as never)).toThrow();
  });
});
