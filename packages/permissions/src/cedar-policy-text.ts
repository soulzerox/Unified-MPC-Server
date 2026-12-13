import type { PolicyRule } from './policy-engine.js';

/**
 * Cedar policy-text rendering spike (#134, phase 2).
 *
 * Compiles the deterministic `PolicyRule[]` contract to Cedar policy text
 * behind `PolicyEngine` unchanged, so a Cedar-backed evaluator can later
 * consume the same rules. This is a rendering spike only: no Cedar
 * runtime dependency is added and nothing here evaluates policies — the
 * engine remains the sole evaluator until a real Cedar runtime is wired
 * and proven against it.
 *
 * Mapping (Unified semantics preserved): omitted dimension = wildcard (no
 * conjunct); `allow` → `permit`, `deny` → `forbid` (Cedar forbid wins,
 * matching engine deny precedence), `requires_approval` → annotated
 * `permit` (Cedar has no native ASK; the annotation is the spike's marker
 * for the #19 path). Dimensions render as `in [...]` sets over
 * `principal.type`, `Action::"<action>"`, `resource.type` and context
 * attributes `workspaceId`/`goalId`/`executionGeneration`. Values are
 * sorted/deduped for determinism; rule order is preserved.
 *
 * ponytail: add the real Cedar evaluator (in-process or #133 worker)
 * behind `PolicyEngine` only when its decisions are proven equivalent to
 * the deterministic engine on the shared test corpus.
 */

const HEADER = [
  '// Unified #134 policy set rendered for a Cedar evaluator (spike).',
  '// Default-deny: no matching permit means deny; forbid wins over permit.',
  '// @requires_approval permits are ASK markers for #19: an annotation-aware',
  '// consumer must intercept them; vanilla Cedar would read them as ALLOW.',
].join('\n');

const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(['user', 'client', 'agent', 'delegated_agent', 'service']);
const ACTIONS: ReadonlySet<string> = new Set([
  'read', 'edit', 'execute', 'network', 'install', 'uninstall', 'publish', 'merge', 'delete', 'use_secret',
]);
const RESOURCE_KINDS: ReadonlySet<string> = new Set([
  'project', 'workspace', 'file', 'tool', 'capability', 'skill', 'mcp_provider', 'secret', 'network_destination',
]);
const EFFECTS: ReadonlySet<string> = new Set(['allow', 'deny', 'requires_approval']);

export function renderCedarPolicySet(rules: readonly PolicyRule[]): string {
  if (!Array.isArray(rules)) throw new TypeError('policy rules must be an array');
  const seenIds = new Set<string>();
  const blocks = rules.map((rule) => {
    validateRule(rule, seenIds);
    return renderRule(rule);
  });
  if (blocks.length === 0) return `${HEADER}\n\n// (no rules — default deny)\n`;
  return `${HEADER}\n\n${blocks.join('\n\n')}\n`;
}

function renderRule(rule: PolicyRule): string {
  const conditions = [
    stringDimension('principal.type', rule.principalKinds),
    rule.actions === undefined
      ? undefined
      : `action in [${sortedStrings(rule.actions).map((a) => `Action::${quote(a)}`).join(', ')}]`,
    stringDimension('resource.type', rule.resourceKinds),
    stringDimension('context.workspaceId', rule.workspaceIds),
    stringDimension('context.goalId', rule.goalIds),
    rule.executionGenerations === undefined
      ? undefined
      : `context.executionGeneration in [${sortedGenerations(rule.executionGenerations).join(', ')}]`,
  ].filter((condition): condition is string => condition !== undefined);

  const keyword = rule.effect === 'deny' ? 'forbid' : 'permit';
  const annotation = rule.effect === 'requires_approval' ? '\n@requires_approval' : '';
  const body = conditions.length === 0 ? '  true' : conditions.map((c) => `  ${c}`).join(' &&\n');
  return [
    `@id(${quote(rule.id)})${annotation}`,
    `${keyword} (`,
    '  principal,',
    '  action,',
    '  resource',
    `) when {`,
    body,
    '};',
  ].join('\n');
}

function stringDimension(attribute: string, values: readonly string[] | undefined): string | undefined {
  if (values === undefined) return undefined;
  return `${attribute} in [${sortedStrings(values).map(quote).join(', ')}]`;
}

function validateRule(rule: PolicyRule, seenIds: Set<string>): void {
  requireRenderableString('rule id', rule.id);
  if (seenIds.has(rule.id)) throw new TypeError(`duplicate policy rule id: ${rule.id}`);
  seenIds.add(rule.id);
  if (!EFFECTS.has(rule.effect)) throw new TypeError(`unknown policy effect for rule ${rule.id}: ${String(rule.effect)}`);
  validateEnumDimension(rule.id, 'principalKinds', rule.principalKinds, PRINCIPAL_KINDS);
  validateEnumDimension(rule.id, 'actions', rule.actions, ACTIONS);
  validateEnumDimension(rule.id, 'resourceKinds', rule.resourceKinds, RESOURCE_KINDS);
  validateStringDimension(rule.id, 'workspaceIds', rule.workspaceIds);
  validateStringDimension(rule.id, 'goalIds', rule.goalIds);
  if (rule.executionGenerations !== undefined) {
    if (!Array.isArray(rule.executionGenerations)) {
      throw new TypeError(`rule ${rule.id} executionGenerations must be an array`);
    }
    if (rule.executionGenerations.length === 0) {
      throw new TypeError(`rule ${rule.id} executionGenerations must be non-empty when present`);
    }
    for (const generation of rule.executionGenerations) {
      if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new RangeError(`rule ${rule.id} executionGenerations must be non-negative safe integers`);
      }
    }
  }
}

function validateEnumDimension(
  ruleId: string,
  name: string,
  values: readonly string[] | undefined,
  allowed: ReadonlySet<string>,
): void {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw new TypeError(`rule ${ruleId} ${name} must be an array`);
  if (values.length === 0) throw new TypeError(`rule ${ruleId} ${name} must be non-empty when present`);
  for (const value of values) {
    requireRenderableString(`${name} value`, value);
    if (!allowed.has(value)) throw new TypeError(`rule ${ruleId} ${name} has unknown value: ${value}`);
  }
}

function validateStringDimension(
  ruleId: string,
  name: string,
  values: readonly string[] | undefined,
): void {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw new TypeError(`rule ${ruleId} ${name} must be an array`);
  if (values.length === 0) throw new TypeError(`rule ${ruleId} ${name} must be non-empty when present`);
  for (const value of values) requireRenderableString(`${name} value`, value);
}

function requireRenderableString(name: string, value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f) {
      throw new TypeError(`${name} must not contain control characters`);
    }
  }
}

function sortedStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function sortedGenerations(values: readonly number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
