import { describe, expect, it } from 'vitest';
import {
  boundedTraceparent,
  boundTraceContextFields,
  createTraceId,
  createTraceSpanId,
  deriveChildTraceContext,
  isAllowedTraceAttributeKey,
  isTraceSpanId,
  sanitizeTraceAttributes,
  truncateTraceString,
  validateTraceContext,
  MAX_TRACE_ATTRIBUTES,
  MAX_TRACE_ATTRIBUTE_KEY_LENGTH,
  MAX_TRACE_ATTRIBUTE_VALUE_LENGTH,
  MAX_TRACE_CONTEXT_FIELD_LENGTH,
  type TraceContext,
} from './trace-context.js';

const root: TraceContext = {
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  goalId: 'goal-1',
  executionId: 'exec-1',
  executionGeneration: 3,
};

describe('TraceContext (#136 phase 1)', () => {
  it('creates unique non-zero OTel-shaped root trace ids', () => {
    const ids = Array.from({ length: 16 }, () => createTraceId());
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toBe('0'.repeat(32));
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('creates unique non-zero OTel-shaped span ids', () => {
    const ids = Array.from({ length: 16 }, () => createTraceSpanId());
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(id).not.toBe('0'.repeat(16));
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('validates non-zero lowercase hex span ids without coercing', () => {
    expect(isTraceSpanId('b'.repeat(16))).toBe(true);
    for (const value of [
      'b'.repeat(15),
      'b'.repeat(17),
      '0'.repeat(16),
      'B'.repeat(16),
      'b'.repeat(15) + 'g',
      1234567890123456,
      ['b'.repeat(16)],
      { toString: (): string => 'b'.repeat(16) },
      undefined,
    ]) {
      expect(isTraceSpanId(value)).toBe(false);
    }
  });

  it('keeps only trimmed bounded W3C traceparent values', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    expect(boundedTraceparent(`  ${traceparent}  `)).toBe(traceparent);
    const futureTraceparent = `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01-${'c'.repeat(16)}`;
    expect(boundedTraceparent(futureTraceparent)).toBe(futureTraceparent);
    const overlongFutureTraceparent = `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01-${'c'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH)}`;
    expect(overlongFutureTraceparent.length).toBeGreaterThan(MAX_TRACE_CONTEXT_FIELD_LENGTH);
    expect(boundedTraceparent(` ${overlongFutureTraceparent} `)).toBeUndefined();
    const controlFutureTraceparent = `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01-bad\u0001`;
    expect(boundedTraceparent(controlFutureTraceparent)).toBeUndefined();
    const surrogateFutureTraceparent = `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01-\ud800`;
    expect(boundedTraceparent(surrogateFutureTraceparent)).toBeUndefined();
    expect(boundedTraceparent(`${traceparent}tail`)).toBeUndefined();
    expect(boundedTraceparent('not-a-traceparent')).toBeUndefined();
    expect(boundedTraceparent(undefined)).toBeUndefined();
  });

  it('validates OTel-shaped ids and rejects malformed contexts', () => {
    expect(validateTraceContext(root)).toBe(root);
    expect(() => validateTraceContext({ ...root, traceId: 'xyz' })).toThrow();
    expect(() => validateTraceContext({ ...root, traceId: '0'.repeat(32) })).toThrow();
    expect(() => validateTraceContext({ ...root, traceId: 'A'.repeat(32) })).toThrow();
    expect(() => validateTraceContext({ ...root, spanId: 'b'.repeat(15) })).toThrow();
    expect(() => validateTraceContext({ ...root, spanId: '0'.repeat(16) })).toThrow();
    for (const bad of [
      1234567890123456,
      0x1234567890123456n,
      ['b'.repeat(16)],
      { toString: (): string => 'b'.repeat(16) },
    ]) {
      expect(() => validateTraceContext({ ...root, spanId: bad as never })).toThrow(TypeError);
      expect(() => validateTraceContext({ ...root, parentSpanId: bad as never })).toThrow(TypeError);
      expect(() => boundTraceContextFields({ ...root, spanId: bad as never })).toThrow(TypeError);
    }
    expect(() => validateTraceContext({ ...root, goalId: ' ' })).toThrow();
    expect(() => validateTraceContext({ ...root, executionGeneration: -1 })).toThrow();
    expect(() => validateTraceContext({ ...root, executionGeneration: 1.5 })).toThrow();
    expect(() => validateTraceContext({ ...root, executionGeneration: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
    expect(validateTraceContext({ ...root, executionGeneration: Number.MAX_SAFE_INTEGER }).executionGeneration)
      .toBe(Number.MAX_SAFE_INTEGER);
  });

  it('bounds context identity refs without relaxing validation', () => {
    const long = boundTraceContextFields({
      ...root,
      workspaceId: 'w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 200),
      taskId: 't'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 1),
    });
    expect(long.workspaceId).toBe('w'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(long.taskId).toBe('t'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(long.goalId).toBe(root.goalId);
    expect(long.traceId).toBe(root.traceId);
    expect(() => boundTraceContextFields({ ...root, goalId: ' ' })).toThrow();
  });

  it('truncates bounded strings without splitting a UTF-16 surrogate pair', () => {
    const prefix = 'a'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH - 1);
    expect(truncateTraceString(`${prefix}😀tail`, MAX_TRACE_CONTEXT_FIELD_LENGTH)).toBe(prefix);
    const goal = boundTraceContextFields({ ...root, goalId: `${prefix}😀tail` });
    expect(goal.goalId).toBe(prefix);
    const clean = sanitizeTraceAttributes({ label: `${prefix}😀tail` });
    expect(clean.label).toBe(prefix);
  });

  it('trims padded refs before bounding so truncation keeps non-empty invariants', () => {
    const bounded = boundTraceContextFields({
      ...root,
      goalId: `${' '.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 10)}goal-2`,
      taskId: `  ${'t'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH + 5)}  `,
    });
    expect(bounded.goalId).toBe('goal-2');
    expect(bounded.taskId).toBe('t'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH));
    expect(() => validateTraceContext(bounded)).not.toThrow();
  });

  it('derives a child span that inherits trace/project/workspace/goal identity unchanged', () => {
    const child = deriveChildTraceContext(root, {
      spanId: 'c'.repeat(16),
      toolCallId: 'call-1',
      capabilityId: 'cap-1',
      workerId: 'worker-1',
    });
    expect(child).toMatchObject({
      traceId: root.traceId,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      executionId: 'exec-1',
      executionGeneration: 3,
      parentSpanId: root.spanId,
      spanId: 'c'.repeat(16),
      toolCallId: 'call-1',
      capabilityId: 'cap-1',
      workerId: 'worker-1',
    });
  });

  it('refuses generation regression and malformed child spans', () => {
    expect(() => deriveChildTraceContext(root, { executionGeneration: 2 })).toThrow();
    expect(deriveChildTraceContext(root, { executionGeneration: 4 }).executionGeneration).toBe(4);
    expect(() => deriveChildTraceContext(root, { spanId: 'nope' })).toThrow();
    expect(() => deriveChildTraceContext(root, { taskId: '' })).toThrow();
  });

  it('sanitizes attributes: drops secret/raw-content keys and unusable values', () => {
    const clean = sanitizeTraceAttributes({
      'goal.id': 'goal-1',
      api_key: 'supersecret',
      authorization: 'Bearer x',
      db_password: 'p',
      prompt: 'hidden chain text',
      content: 'raw file body',
      transcript: 'whole chat',
      count: 3,
      ok: true,
      ratio: Number.NaN,
      nested: { a: 1 },
      list: [1, 2],
    });
    expect(clean).toEqual({ 'goal.id': 'goal-1', count: 3, ok: true });
  });

  it('rejects context refs containing control characters', () => {
    expect(() => validateTraceContext({ ...root, workspaceId: 'ws\n1' })).toThrow();
    expect(() => validateTraceContext({ ...root, goalId: 'goal\u0000' })).toThrow();
    expect(() => validateTraceContext({ ...root, taskId: 'task\u007f' })).toThrow();
    expect(() => validateTraceContext({ ...root, workspaceId: 'ws\u00851' })).toThrow();
    expect(() => validateTraceContext({ ...root, goalId: 'goal\u009b' })).toThrow();
    expect(() => boundTraceContextFields({ ...root, executionId: 'exec\u0007' })).toThrow();
    expect(validateTraceContext({ ...root, workspaceId: 'ws 1' })).toBeDefined();
  });

  it('drops attribute keys and string values containing control characters', () => {
    const clean = sanitizeTraceAttributes({
      'bad\nkey': 'dropped',
      'good.key': 'kept',
      'bad.value': 'line\u0000break',
      'tab.value': 'a\tb',
      'nel.value': 'a\u0085b',
      'csi.value': 'a\u009bb',
      'c1.key\u0085': 'dropped',
      'bool.value': true,
      'number.value': 2,
    });
    expect(clean).toEqual({ 'good.key': 'kept', 'bool.value': true, 'number.value': 2 });
  });

  it('bounds attribute count deterministically and truncates long values', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < MAX_TRACE_ATTRIBUTES + 10; i += 1) {
      many[`k${String(i).padStart(3, '0')}`] = 'v'.repeat(MAX_TRACE_ATTRIBUTE_VALUE_LENGTH + 50);
    }
    const clean = sanitizeTraceAttributes(many);
    expect(Object.keys(clean)).toHaveLength(MAX_TRACE_ATTRIBUTES);
    expect(Object.keys(clean)[0]).toBe('k000');
    expect(clean.k000).toHaveLength(MAX_TRACE_ATTRIBUTE_VALUE_LENGTH);
  });

  it('drops empty and over-long attribute keys without truncation collisions', () => {
    const longKey = 'k'.repeat(MAX_TRACE_ATTRIBUTE_KEY_LENGTH + 1);
    const maxKey = 'm'.repeat(MAX_TRACE_ATTRIBUTE_KEY_LENGTH);
    const clean = sanitizeTraceAttributes({
      '': 'empty',
      [longKey]: 'huge',
      [maxKey]: 'fits',
      ok: true,
    });
    expect(clean).toEqual({ [maxKey]: 'fits', ok: true });
  });

  it('drops auth, cookie, bearer, and jwt keys while preserving benign authz metadata', () => {
    const clean = sanitizeTraceAttributes({
      auth: 'secret-1',
      'auth.header': 'secret-2',
      AuthHeader: 'secret-3',
      cookie: 'session=secret-4',
      'set-cookie': 'session=secret-5',
      bearer: 'secret-6',
      jwt: 'secret-7',
      'oauth.client': 'secret-8',
      authz: 'secret-9',
      'authz.header': 'secret-10',
      'authz.value': 'secret-11',
      'x-authz': 'secret-12',
      'harness.authzMode': 'standard',
      'harness.authorized': true,
      'contextBroker.authorityActions': 2,
      'permission.mode': 'full_bypass',
    });
    expect(clean).toEqual({
      'harness.authzMode': 'standard',
      'harness.authorized': true,
      'contextBroker.authorityActions': 2,
      'permission.mode': 'full_bypass',
    });
  });

  it('drops prototype-polluting attribute keys without polluting object prototypes', () => {
    const clean = sanitizeTraceAttributes({
      ['__proto__']: 'polluted-1',
      constructor: 'polluted-2',
      prototype: 'polluted-3',
      __PROTO__: 'polluted-4',
      'p.r.o.t.o': 'polluted-5',
      '_prototype_': 'polluted-6',
      'C.o.n.s.t.r.u.c.t.o.r': 'polluted-7',
      protocol: 'https',
      prototypeVersion: 'v1',
      constructorCount: 1,
      'permission.mode': 'full_bypass',
    });
    expect(clean).toEqual({
      protocol: 'https',
      prototypeVersion: 'v1',
      constructorCount: 1,
      'permission.mode': 'full_bypass',
    });
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(clean, '__proto__')).toBe(false);
  });

  it('drops passphrase, passcode, and access key attribute keys in separator and case variants', () => {
    const clean = sanitizeTraceAttributes({
      passphrase: 'secret-1',
      'db.passphrase': 'secret-2',
      passcode: 'secret-3',
      'device.passcode': 'secret-4',
      'pass.code': 'secret-5',
      access_key: 'secret-6',
      accessKey: 'secret-7',
      'access.key': 'secret-8',
      'access key': 'secret-9',
      AWS_ACCESS_KEY_ID: 'secret-10',
      'ｐａｓｓｃｏｄｅ': 'secret-11',
      'a.c.c.e.s.s.k.e.y': 'secret-12',
      'passphrase.note': 'secret-13',
      'permission.mode': 'full_bypass',
      'merge.passedGates': 2,
      'session.verifyPassed': true,
    });
    expect(clean).toEqual({
      'permission.mode': 'full_bypass',
      'merge.passedGates': 2,
      'session.verifyPassed': true,
    });
  });

  it('drops secret-shaped and raw-content keys with punctuation separators', () => {
    const clean = sanitizeTraceAttributes({
      'api.key': 'secret-1',
      'api key': 'secret-2',
      'api/key': 'secret-3',
      'private.key': 'secret-4',
      'private key': 'secret-5',
      'private:key': 'secret-6',
      'p.r.o.m.p.t': 'hidden chain text',
      'm.e.s.s.a.g.e': 'raw message',
      'api.version': 'v1',
      'private.note': 'kept',
    });
    expect(clean).toEqual({ 'api.version': 'v1', 'private.note': 'kept' });
  });

  it('drops raw-content keys with affixes, camelCase, or concatenated words without dropping resource keys', () => {
    const clean = sanitizeTraceAttributes({
      prompt_text: 'hidden chain text',
      raw_content: 'raw file body',
      user_message: 'chat message',
      output_text: 'model output',
      responseBody: 'raw response',
      RAWContent: 'raw content',
      rawcontent: 'concatenated raw content',
      source_code: 'function body',
      responsebody: 'raw response',
      usermessage: 'chat message',
      'r.e.s.p.o.n.s.e.b.o.d.y': 'obscured response body',
      'u.s.e.r.m.e.s.s.a.g.e': 'obscured user message',
      sourcecode: 'function body',
      'my.sourcecode': 'prefixed source code',
      foosourcecode: 'affixed source code',
      'store.sourcecode': 'raw source code under store',
      'resourcecode.extra': 'affixed source code token',
      's.o.u.r.c.e.c.o.d.e': 'obscured source code',
      source: 'raw source',
      'my.source': 'prefixed source',
      input_source: 'prefixed source',
      mySource: 'camel source',
      foosource: 'affixed source',
      prompt_history: 'raw prompt history',
      raw_payload: 'raw payload',
      raw_content_note: 'raw content note',
      message_history: 'raw message history',
      source_files: 'raw source files',
      'r.a.w.p.a.y.l.o.a.d': 'obscured raw payload',
      'p.r.o.m.p.t.h.i.s.t.o.r.y': 'obscured prompt history',
      'r.a.w.c.o.n.t.e.n.t.n.o.t.e': 'obscured raw content note',
      sourcecontext: 'raw source context',
      rawcontext: 'raw context',
      resource: 'benign resource label',
      myResource: 'benign resource label',
      'resource.observation': 'admission_decision',
      'resource.code': 'RESOURCE_PRESSURE',
      resource_tool: 'rag_code_index',
      contextUnitsUsed: 15,
      'swarm.outputTruncated': true,
      'swarm.outputTruncatedTasks': 1,
      'extensions.contentPresent': true,
      'extensions.sourceDigestPresent': true,
      'extensions.sourceRevisionPresent': true,
      'discovery.contractSource': 'upgrade-tool-contracts',
      'diagnostics.source': 'activity-tracker',
      'diagnostics.sourceState': 'active',
      'gitTestInsight.testSource': 'workspace-index',
      'browserContext.bodyPresent': true,
      'dispatch.mcpContentCount': 3,
      'diagnostics.rawContextBytes': 4,
      'compound.rawToolsRemainAvailable': true,
      'goal.id': 'goal-1',
      context: 'span context',
      traceContext: 'trace context',
      requestContext: 'request context',
      somebody: 'metadata label',
      draw: 'metadata action',
      pretext: 'metadata prefix',
      '---': 'punctuation-only',
      'ภาษาไทย': 'thai-only',
    });
    expect(clean).toEqual({
      resource: 'benign resource label',
      myResource: 'benign resource label',
      'resource.observation': 'admission_decision',
      'resource.code': 'RESOURCE_PRESSURE',
      resource_tool: 'rag_code_index',
      contextUnitsUsed: 15,
      'swarm.outputTruncated': true,
      'swarm.outputTruncatedTasks': 1,
      'extensions.contentPresent': true,
      'extensions.sourceDigestPresent': true,
      'extensions.sourceRevisionPresent': true,
      'discovery.contractSource': 'upgrade-tool-contracts',
      'diagnostics.source': 'activity-tracker',
      'diagnostics.sourceState': 'active',
      'gitTestInsight.testSource': 'workspace-index',
      'browserContext.bodyPresent': true,
      'dispatch.mcpContentCount': 3,
      'diagnostics.rawContextBytes': 4,
      'compound.rawToolsRemainAvailable': true,
      'goal.id': 'goal-1',
      context: 'span context',
      traceContext: 'trace context',
      requestContext: 'request context',
      somebody: 'metadata label',
      draw: 'metadata action',
      pretext: 'metadata prefix',
      '---': 'punctuation-only',
      'ภาษาไทย': 'thai-only',
    });
  });

  it('drops Unicode compatibility-form disguised secret and raw-content keys', () => {
    const clean = sanitizeTraceAttributes({
      'ｐｒｏｍｐｔ': 'hidden chain text',
      'ｒａｗｃｏｎｔｅｎｔ': 'raw content',
      'ｓｏｕｒｃｅｃｏｄｅ': 'function body',
      'ａｐｉ.ｋｅｙ': 'secret',
      'ｐ．ｒ．ｏ．ｍ．ｐ．ｔ': 'hidden chain text',
      'ｃｏｎｔｅｘｔ': 'span context',
      'ｒｅｓｏｕｒｃｅ.ｃｏｄｅ': 'RESOURCE_PRESSURE',
      'ภาษาไทย': 'thai-only',
    });
    expect(clean).toEqual({
      'ｃｏｎｔｅｘｔ': 'span context',
      'ｒｅｓｏｕｒｃｅ.ｃｏｄｅ': 'RESOURCE_PRESSURE',
      'ภาษาไทย': 'thai-only',
    });
  });

  it('drops reserved unified.* identity attribute keys in encoded and compatibility forms', () => {
    const clean = sanitizeTraceAttributes({
      'unified.workspace_id': 'spoofed',
      'UNIFIED.goal_id': 'spoofed-goal',
      'unified%2Eproject_id': 'spoofed-project',
      '%75nified.execution_id': 'spoofed-exec',
      '%EF%BC%85%EF%BC%97%EF%BC%95nified.workspace_id': 'encoded-fullwidth-percent',
      '%20unified.workspace_id': 'encoded-padded',
      '%09unified.goal_id': 'encoded-tab',
      '%E3%80%80unified.project_id': 'encoded-fullwidth-space',
      'ｕｎｉｆｉｅｄ．task_id': 'fullwidth',
      unifiedness: 'keep',
      'my.unified.note': 'keep',
    });
    expect(clean).toEqual({ unifiedness: 'keep', 'my.unified.note': 'keep' });
  });

  it('exposes one shared trace attribute key policy for validation boundaries', () => {
    expect(isAllowedTraceAttributeKey('goal.id')).toBe(true);
    expect(isAllowedTraceAttributeKey('unifiedness')).toBe(true);
    expect(isAllowedTraceAttributeKey('my.unified.note')).toBe(true);
    for (const key of [
      '',
      ' goal.id ',
      'unified.workspace_id',
      '%75nified.goal_id',
      '%20unified.workspace_id',
      '%09unified.goal_id',
      '%EF%BC%85%EF%BC%97%EF%BC%95nified.workspace_id',
      '__proto__',
      'api%5Fkey',
      '%EF%BC%85%EF%BC%96%EF%BC%91pi_key',
      'source%5Fcode',
      'p.r.o.m.p.t',
      'k'.repeat(MAX_TRACE_ATTRIBUTE_KEY_LENGTH + 1),
      'bad\u0001key',
      'bad\ud800key',
    ]) {
      expect(isAllowedTraceAttributeKey(key)).toBe(false);
    }
  });

  it('drops whitespace-padded and whitespace-only attribute keys', () => {
    const clean = sanitizeTraceAttributes({
      ' prompt ': 'hidden chain text',
      'content ': 'raw file body',
      ' unified.traceId ': 'forged',
      ' goal.id ': 'padded',
      '   ': 'blank',
      '\u00a0prompt\u00a0': 'nbsp padded',
      'goal.id': 'kept',
    });
    expect(clean).toEqual({ 'goal.id': 'kept' });
  });

  it('drops percent-encoded control-bearing, padded and whitespace-only attribute keys', () => {
    const clean = sanitizeTraceAttributes({
      '%00goal': 'nul',
      'goal%00': 'trailing nul',
      '%1Fgoal': 'unit separator',
      'goal%7F': 'delete',
      'goal%C2%85': 'nel',
      '%20goal.id': 'encoded leading space',
      'goal.id%20': 'encoded trailing space',
      'goal%09': 'encoded tab',
      '%E3%80%80goal.id': 'encoded ideographic space',
      '%20': 'encoded space',
      '%09': 'encoded tab only',
      '%E3%80%80': 'encoded ideographic space only',
      '%74enant': 'decoded tenant',
      'goal%2Eid': 'decoded dot',
      'goal%20id': 'encoded interior space',
    });
    expect(clean).toEqual({
      '%74enant': 'decoded tenant',
      'goal%2Eid': 'decoded dot',
      'goal%20id': 'encoded interior space',
    });
    for (const key of [
      '%00goal',
      'goal%00',
      '%1Fgoal',
      'goal%7F',
      'goal%C2%85',
      '%20goal.id',
      'goal.id%20',
      'goal%09',
      '%E3%80%80goal.id',
      '%20',
      '%09',
      '%E3%80%80',
    ]) {
      expect(isAllowedTraceAttributeKey(key)).toBe(false);
    }
    expect(isAllowedTraceAttributeKey('%74enant')).toBe(true);
    expect(isAllowedTraceAttributeKey('goal%2Eid')).toBe(true);
    expect(isAllowedTraceAttributeKey('goal%20id')).toBe(true);
  });
});
