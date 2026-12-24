import { describe, expect, it } from 'vitest';
import {
  ContextBrokerValidationError,
  MAX_CONTEXT_BROKER_ID_LENGTH,
  MAX_CONTEXT_BROKER_LIST_ITEMS,
  MAX_CONTEXT_BROKER_TEXT_LENGTH,
  MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH,
  deriveChildCapsule,
  freshEvidenceRefs,
  mergeDelegatedResult,
  validateContextCapsule,
  validateDelegatedLineage,
  validateDelegatedResult,
  validateDeriveChildCapsuleInput,
  validateEvidenceRef,
  MAX_DELEGATION_DEPTH,
  type ContextCapsule,
  type EvidenceRef,
} from './context-capsule.js';

const ref = (refId: string, over: Partial<EvidenceRef> = {}): EvidenceRef => ({
  refId,
  kind: 'structural',
  workspaceId: 'ws-1',
  sourceFingerprint: `sha256:${refId}`,
  ...over,
});

const parent: ContextCapsule = {
  capsuleId: 'cap-parent',
  schemaVersion: 1,
  audience: 'primary',
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionGeneration: 3,
  delegationDepth: 0,
  objective: 'ship the feature',
  constraints: ['no force push'],
  authorityActions: ['read', 'edit', 'execute'],
  evidenceRefs: [ref('e1'), ref('e2'), ref('e-secret', { kind: 'doc', restricted: true })],
  tokenBudget: 32000,
};

const childInput = {
  capsuleId: 'cap-child',
  delegationId: 'del-1',
  objective: 'review the diff',
  authorityActions: ['read'] as const,
  evidenceRefIds: ['e1'],
  tokenBudget: 6000,
};

describe('ContextCapsule (#143 phase 1)', () => {
  it('validates a primary capsule and refs-only evidence', () => {
    expect(validateContextCapsule(parent)).toBe(parent);
    expect(parent.evidenceRefs[0]).not.toHaveProperty('content');
  });

  it('rejects malformed capsules', () => {
    const validChild = deriveChildCapsule(parent, childInput);
    expect(() => validateContextCapsule(null as never)).toThrow(/capsule must be an object/);
    expect(() => validateContextCapsule([] as never)).toThrow(/capsule must be an object/);
    expect(() => validateEvidenceRef(null as never)).toThrow(/evidence ref must be an object/);
    expect(() => validateEvidenceRef([] as never)).toThrow(/evidence ref must be an object/);
    expect(() => validateContextCapsule({ ...parent, objective: 1 as never })).toThrow(/objective/);
    expect(() => validateContextCapsule({ ...parent, workspaceId: ' ' })).toThrow();
    expect(() => validateContextCapsule({ ...parent, executionGeneration: -1 })).toThrow();
    expect(() => validateContextCapsule({ ...parent, executionGeneration: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow(/executionGeneration/);
    expect(() => validateContextCapsule({ ...parent, tokenBudget: 0 })).toThrow();
    expect(() => validateContextCapsule({ ...parent, tokenBudget: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow(/tokenBudget/);
    expect(() => validateContextCapsule({ ...parent, evidenceRefs: [ref('e1'), ref('e1')] })).toThrow();
    expect(() => validateContextCapsule({ ...parent, evidenceRefs: [ref('e1'), ref(' e1 ')] })).toThrow(/duplicate evidence ref/);
    expect(() => validateContextCapsule({ ...parent, evidenceRefs: [ref('e9', { workspaceId: 'ws-2' })] })).toThrow();
    expect(() => validateContextCapsule({ ...parent, audience: 'root' as never })).toThrow(/audience/);
    expect(() => validateContextCapsule({ ...parent, authorityActions: ['read', 'root'] as never }))
      .toThrow(/authority action/);
    expect(() => validateContextCapsule({ ...parent, evidenceRefs: [ref('e1', { kind: 'mystery' as never })] }))
      .toThrow(/evidence kind/);
    expect(() => validateContextCapsule({ ...parent, constraints: [''] })).toThrow(/constraints/);
    expect(() => validateContextCapsule({ ...parent, constraints: [42 as never] })).toThrow(/constraints/);
    expect(() => validateContextCapsule({
      ...parent, objective: 'x'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1),
    })).toThrow(/objective/);
    expect(() => validateContextCapsule({
      ...parent, capsuleId: 'c'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1),
    })).toThrow(/capsuleId/);
    expect(() => validateContextCapsule({
      ...parent, workspaceId: 'w'.repeat(MAX_CONTEXT_BROKER_WORKSPACE_ID_LENGTH + 1),
    })).toThrow(/workspaceId/);
    expect(() => validateContextCapsule({
      ...parent, constraints: ['c'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1)],
    })).toThrow(/constraints/);
    expect(() => validateContextCapsule({
      ...parent,
      constraints: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => 'c'),
    })).toThrow(/at most 256/);
    expect(() => validateContextCapsule({
      ...parent,
      authorityActions: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => 'read' as const),
    })).toThrow(/at most 256/);
    expect(() => validateContextCapsule({
      ...parent,
      evidenceRefs: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, (_, index) => ref(`e-${index}`)),
    })).toThrow(/at most 256/);
    expect(() => validateContextCapsule({
      ...parent, evidenceRefs: [ref('e'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1))],
    })).toThrow(/evidence refId/);
    // A delegated capsule must never carry restricted evidence by default.
    expect(() => validateContextCapsule({
      ...validChild, evidenceRefs: [ref('e-secret', { kind: 'doc', restricted: true })],
    })).toThrow(/restricted/);
  });

  it('enforces primary and delegated capsule structural invariants', () => {
    const child = deriveChildCapsule(parent, childInput);
    expect(() => validateContextCapsule({ ...parent, delegationDepth: 1 })).toThrow(/delegationDepth/);
    expect(() => validateContextCapsule({ ...parent, delegationId: 'del-1' })).toThrow(/delegationId/);
    expect(() => validateContextCapsule({ ...parent, parentCapsuleId: 'cap-parent' })).toThrow(/parentCapsuleId/);
    expect(() => validateContextCapsule({ ...parent, audience: 'delegated' })).toThrow(/delegationDepth/);
    expect(() => validateContextCapsule({ ...child, delegationDepth: 0 })).toThrow(/delegationDepth/);
    expect(() => validateContextCapsule({ ...child, delegationDepth: MAX_DELEGATION_DEPTH + 1 })).toThrow(/depth exceeds/);
    expect(() => validateContextCapsule({ ...child, delegationId: undefined })).toThrow(/delegationId/);
    expect(() => validateContextCapsule({ ...child, delegationId: ' ' })).toThrow(/delegationId/);
    expect(() => validateContextCapsule({ ...child, parentCapsuleId: undefined })).toThrow(/parentCapsuleId/);
    expect(() => validateContextCapsule({ ...child, parentCapsuleId: ' ' })).toThrow(/parentCapsuleId/);
  });

  it('derives a child capsule that only narrows authority, evidence, and budget', () => {
    const child = deriveChildCapsule(parent, childInput);
    expect(child).toMatchObject({
      audience: 'delegated',
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      parentCapsuleId: 'cap-parent',
      delegationId: 'del-1',
      delegationDepth: 1,
      authorityActions: ['read'],
      tokenBudget: 6000,
    });
    expect(child.evidenceRefs.map((r) => r.refId)).toEqual(['e1']);
    const paddedParent: ContextCapsule = {
      ...parent,
      evidenceRefs: [ref(' e1 ', { sourceFingerprint: 'sha256:e1' }), ref('e2')],
    };
    const paddedChild = deriveChildCapsule(paddedParent, { ...childInput, evidenceRefIds: ['e1'] });
    expect(paddedChild.evidenceRefs.map((r) => r.refId)).toEqual([' e1 ']);
    expect(() => validateDelegatedLineage(paddedParent, paddedChild)).not.toThrow();
    expect(() => validateDelegatedLineage(paddedParent, {
      ...paddedChild,
      evidenceRefs: [ref('e1')],
    })).not.toThrow();
  });

  it('refuses to broaden authority, borrow foreign or restricted evidence, or inflate budget', () => {
    expect(() => deriveChildCapsule(parent, { ...childInput, authorityActions: ['read', 'publish'] })).toThrow();
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e2', 'nope'] })).toThrow();
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e-secret'] })).toThrow();
    expect(() => deriveChildCapsule(parent, { ...childInput, tokenBudget: 32001 })).toThrow();
  });

  it('rejects malformed delegation input at the domain boundary', () => {
    expect(() => deriveChildCapsule(parent, null as never)).toThrow(/delegation input/);
    expect(() => deriveChildCapsule(parent, [] as never)).toThrow(/delegation input/);
    expect(() => deriveChildCapsule(parent, { ...childInput, capsuleId: 1 as never })).toThrow(/capsuleId/);
    expect(() => deriveChildCapsule(parent, { ...childInput, delegationId: 1 as never })).toThrow(/delegationId/);
    expect(() => deriveChildCapsule(parent, { ...childInput, objective: 1 as never })).toThrow(/objective/);
    expect(() => deriveChildCapsule(parent, { ...childInput, objective: '  ' })).toThrow(/objective/);
    expect(() => deriveChildCapsule(parent, { ...childInput, authorityActions: 'read' as never }))
      .toThrow(/authorityActions must be an array/);
    expect(() => deriveChildCapsule(parent, { ...childInput, authorityActions: [1 as never] }))
      .toThrow(/unsupported authority action/);
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: 'e1' as never }))
      .toThrow(/evidenceRefIds must be an array/);
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: [' '] }))
      .toThrow(/evidenceRefIds entries/);
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1', 'e1'] }))
      .toThrow(/duplicate evidence ref/);
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1', ' e1 '] }))
      .toThrow(/duplicate evidence ref/);
    expect(() => validateDeriveChildCapsuleInput({ ...childInput, evidenceRefIds: ['e1', 'e1'] }))
      .toThrow(/duplicate evidence ref/);
    expect(() => validateDeriveChildCapsuleInput({ ...childInput, evidenceRefIds: ['e1', ' e1 '] }))
      .toThrow(/duplicate evidence ref/);
    expect(() => deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1', 'e1', 'e2'] }))
      .toThrow(/duplicate evidence ref/);
    expect(() => validateDeriveChildCapsuleInput({
      ...childInput, objective: 'x'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1),
    })).toThrow(/objective/);
    expect(() => validateDeriveChildCapsuleInput({
      ...childInput,
      authorityActions: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => 'read' as const),
    })).toThrow(/at most 256/);
    expect(() => validateDeriveChildCapsuleInput({
      ...childInput,
      evidenceRefIds: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, (_, index) => `e-${index}`),
    })).toThrow(/at most 256/);
    expect(() => validateDeriveChildCapsuleInput({
      ...childInput, evidenceRefIds: ['e'.repeat(MAX_CONTEXT_BROKER_ID_LENGTH + 1)],
    })).toThrow(/at most 512/);
  });

  it('caps nested delegation depth', () => {
    let current = parent;
    for (let depth = 1; depth <= MAX_DELEGATION_DEPTH; depth += 1) {
      current = deriveChildCapsule(current, {
        ...childInput, capsuleId: `cap-${depth}`, evidenceRefIds: ['e1'],
      });
    }
    expect(current.delegationDepth).toBe(MAX_DELEGATION_DEPTH);
    expect(() => deriveChildCapsule(current, { ...childInput, capsuleId: 'cap-too-deep' })).toThrow();
  });

  it('rejects delegated capsules whose lineage broadens or misstates the parent', () => {
    const child = deriveChildCapsule(parent, childInput);
    expect(() => validateDelegatedLineage(parent, child)).not.toThrow();
    expect(() => validateDelegatedLineage(parent, { ...child, parentCapsuleId: ' cap-parent ' }))
      .not.toThrow();
    expect(() => validateDelegatedLineage(parent, parent)).toThrow(/must be delegated/);
    expect(() => validateDelegatedLineage(parent, { ...child, parentCapsuleId: 'cap-other' })).toThrow(/does not derive/);
    expect(() => validateDelegatedLineage(parent, { ...child, delegationDepth: 2 })).toThrow(/delegationDepth/);
    expect(() => validateDelegatedLineage(parent, {
      ...child, workspaceId: 'ws-2', evidenceRefs: [],
    })).toThrow(/project and workspace/);
    expect(() => validateDelegatedLineage(parent, { ...child, goalId: undefined })).toThrow(/goal and executionGeneration/);
    expect(() => validateDelegatedLineage(parent, { ...child, constraints: ['different'] }))
      .toThrow(/constraints/);
    expect(() => validateDelegatedLineage(parent, { ...child, authorityActions: ['read', 'publish'] }))
      .toThrow(/broadens parent/);
    expect(() => validateDelegatedLineage(parent, { ...child, tokenBudget: parent.tokenBudget + 1 }))
      .toThrow(/tokenBudget/);
    expect(() => validateDelegatedLineage(parent, { ...child, evidenceRefs: [ref('foreign')] }))
      .toThrow(/does not match the parent/);
    expect(() => mergeDelegatedResult(parent, { ...child, authorityActions: ['read', 'publish'] }, {
      delegationId: 'del-1', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    })).toThrow(/broadens parent/);
  });

  it('drops evidence whose fingerprint no longer matches the current source', () => {
    const current = new Map([['e1', 'sha256:e1'], ['e2', 'sha256:changed']]);
    expect(freshEvidenceRefs(parent, current).map((r) => r.refId)).toEqual(['e1']);
    const paddedParent: ContextCapsule = { ...parent, evidenceRefs: [ref('e1'), ref('e2')] };
    expect(freshEvidenceRefs(
      paddedParent,
      new Map([[' e1 ', 'sha256:e1'], ['e2', 'sha256:changed']]),
    ).map((r) => r.refId)).toEqual(['e1']);
    expect(() => freshEvidenceRefs(paddedParent, new Map([
      ['e1', 'sha256:e1'],
      [' e1 ', 'sha256:e1'],
    ]))).toThrow(/duplicate current fingerprint refId/);
    expect(() => freshEvidenceRefs(null as never, current)).toThrow(/capsule must be an object/);
    expect(() => freshEvidenceRefs([] as never, current)).toThrow(/capsule must be an object/);
    expect(() => freshEvidenceRefs(parent, null as never)).toThrow(ContextBrokerValidationError);
    expect(() => freshEvidenceRefs(parent, {} as never)).toThrow(/currentFingerprintByRefId must be a map/);
    expect(() => freshEvidenceRefs(parent, [] as never)).toThrow(/currentFingerprintByRefId must be a map/);
    expect(() => freshEvidenceRefs(parent, new Map([[' ', 'sha256:e1']]))).toThrow(/non-empty/);
    expect(() => freshEvidenceRefs(parent, new Map([['e1', ' ']]))).toThrow(/non-empty/);
  });

  it('merges a bounded delegated result back by ref, without importing a transcript', () => {
    const child = deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1', 'e2'] });
    const merged = mergeDelegatedResult(parent, child, {
      delegationId: 'del-1',
      status: 'completed',
      summary: 'diff reviewed, no issues',
      evidenceRefs: [ref('e2')],
      blockers: [],
    });
    expect(merged.map((r) => r.refId)).toEqual(['e1', 'e2', 'e-secret']);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('foreign', { workspaceId: 'ws-2' })], blockers: [],
    })).toThrow(/another workspace/);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-other', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    })).toThrow();
  });

  it('normalizes trimmed delegation ids when matching delegated results', () => {
    const paddedChild = deriveChildCapsule(parent, {
      ...childInput,
      delegationId: ' del-1 ',
      evidenceRefIds: ['e1'],
    });
    expect(mergeDelegatedResult(parent, paddedChild, {
      delegationId: 'del-1', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    }).map((ref) => ref.refId)).toEqual(['e1', 'e2', 'e-secret']);
    const child = deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1'] });
    expect(mergeDelegatedResult(parent, child, {
      delegationId: ' del-1 ', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    }).map((ref) => ref.refId)).toEqual(['e1', 'e2', 'e-secret']);
    expect(() => mergeDelegatedResult(parent, paddedChild, {
      delegationId: 'del-other', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    })).toThrow(/delegationId/);
  });

  it('admits verified child-produced evidence while rejecting conflicts and restricted refs', () => {
    const child = deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1'] });
    const merged = mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e-test', { kind: 'test', sourceFingerprint: 'sha256:test-result' }), ref('e1')],
      blockers: [],
    });
    expect(merged.map((r) => r.refId)).toEqual(['e1', 'e2', 'e-secret', 'e-test']);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e-new', { workspaceId: 'ws-2' })], blockers: [],
    })).toThrow(/another workspace/);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e-new', { restricted: true })], blockers: [],
    })).toThrow(/restricted/);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e2', { sourceFingerprint: 'sha256:tampered' })], blockers: [],
    })).toThrow(/conflicts with existing parent evidence/);
    const paddedParent: ContextCapsule = { ...parent, evidenceRefs: [ref('e1'), ref('e2')] };
    const paddedChild = deriveChildCapsule(paddedParent, { ...childInput, evidenceRefIds: ['e1'] });
    const paddedMerged = mergeDelegatedResult(paddedParent, paddedChild, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [
        ref(' e1 ', { sourceFingerprint: 'sha256:e1' }),
        ref(' e-new '),
      ],
      blockers: [],
    });
    expect(paddedMerged.map((r) => r.refId)).toEqual(['e1', 'e2', ' e-new ']);
  });

  it('rejects malformed delegated results at merge-back', () => {
    const child = deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1'] });
    const base = {
      delegationId: 'del-1',
      status: 'completed' as const,
      summary: 'done',
      evidenceRefs: [ref('e-test', { kind: 'test' })],
      blockers: [],
    };
    expect(validateDelegatedResult(base)).toBe(base);
    expect(() => validateDelegatedResult(null as never)).toThrow(/delegated result/);
    expect(() => validateDelegatedResult([] as never)).toThrow(/delegated result/);
    expect(() => mergeDelegatedResult(null as never, null as never, null as never))
      .toThrow(/delegated result must be an object/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, delegationId: ' ' }))
      .toThrow(/delegationId/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, status: 'done' as never }))
      .toThrow(/status/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, summary: '  ' }))
      .toThrow(/summary/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, changedRevision: ' ' }))
      .toThrow(/changedRevision/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, blockers: 'none' as never }))
      .toThrow(/blockers/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, blockers: [1 as never] }))
      .toThrow(/blockers/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, blockers: [''] }))
      .toThrow(/non-empty strings/);
    expect(() => mergeDelegatedResult(parent, child, { ...base, blockers: ['   '] }))
      .toThrow(/non-empty strings/);
    expect(() => mergeDelegatedResult(parent, child, {
      ...base, evidenceRefs: [ref('e-test', { kind: 'mystery' as never })],
    })).toThrow(/evidence kind/);
    expect(() => mergeDelegatedResult(parent, child, {
      ...base, evidenceRefs: [ref('e-test'), ref('e-test')],
    })).toThrow(/duplicate delegated result evidence/);
    expect(() => mergeDelegatedResult(parent, child, {
      ...base, evidenceRefs: [ref('e-test'), ref(' e-test ')],
    })).toThrow(/duplicate delegated result evidence/);
    expect(() => mergeDelegatedResult(parent, child, {
      ...base, evidenceRefs: [ref('e-test', { restricted: 'yes' as never })],
    })).toThrow(/restricted must be a boolean/);
    expect(() => validateDelegatedResult({
      ...base, summary: 's'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1),
    })).toThrow(/summary/);
    expect(() => validateDelegatedResult({
      ...base, blockers: ['b'.repeat(MAX_CONTEXT_BROKER_TEXT_LENGTH + 1)],
    })).toThrow(/blockers/);
    expect(() => validateDelegatedResult({
      ...base,
      blockers: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, () => 'b'),
    })).toThrow(/at most 256/);
    expect(() => validateDelegatedResult({
      ...base,
      evidenceRefs: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS + 1 }, (_, index) => ref(`e-${index}`)),
    })).toThrow(/at most 256/);
  });

  it('caps merged evidence refs at the capsule list bound', () => {
    const fullParent: ContextCapsule = {
      ...parent,
      evidenceRefs: Array.from({ length: MAX_CONTEXT_BROKER_LIST_ITEMS }, (_, index) => ref(`e-${index}`)),
    };
    const fullChild = deriveChildCapsule(fullParent, { ...childInput, evidenceRefIds: ['e-0'] });
    expect(() => mergeDelegatedResult(fullParent, fullChild, {
      delegationId: 'del-1',
      status: 'completed',
      summary: 'done',
      evidenceRefs: [ref('e-new')],
      blockers: [],
    })).toThrow(/merged evidence refs must contain at most 256/);
  });

  it('refuses merge-back from a child or result carrying mutated evidence refs', () => {
    const child = deriveChildCapsule(parent, { ...childInput, evidenceRefIds: ['e1', 'e2'] });
    const forgedChild: ContextCapsule = { ...child, evidenceRefs: [ref('foreign')] };
    expect(() => mergeDelegatedResult(parent, forgedChild, {
      delegationId: 'del-1', status: 'completed', summary: 'x', evidenceRefs: [ref('foreign')], blockers: [],
    })).toThrow(/does not match the parent/);
    const mutatedChild: ContextCapsule = { ...child, evidenceRefs: [ref('e1', { kind: 'doc' })] };
    expect(() => mergeDelegatedResult(parent, mutatedChild, {
      delegationId: 'del-1', status: 'completed', summary: 'x', evidenceRefs: [], blockers: [],
    })).toThrow(/does not match the parent/);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e2', { sourceFingerprint: 'sha256:tampered' })], blockers: [],
    })).toThrow(/does not match the child/);
    expect(() => mergeDelegatedResult(parent, child, {
      delegationId: 'del-1', status: 'completed', summary: 'x',
      evidenceRefs: [ref('e2', { kind: 'doc' })], blockers: [],
    })).toThrow(/does not match the child/);
  });
});
