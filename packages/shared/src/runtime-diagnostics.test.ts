import { describe, expect, it } from 'vitest';
import { isMcpRuntimeDiagnosticsSnapshot, MAX_RUNTIME_DIAGNOSTICS_TRACE_ENTRIES } from './runtime-diagnostics.js';

const validSnapshot = {
  source: 'activity-tracker',
  processMemory: {
    rssBytes: 1024,
    heapTotalBytes: 1024,
    heapUsedBytes: 1024,
    externalBytes: 0,
    arrayBuffersBytes: 0,
  },
  runtimeRetention: {
    tasks: null,
    checkpoints: null,
    hooks: null,
    plugins: 0,
    sessionEntries: null,
    worktrees: 0,
    activityInflight: 0,
    activityCompletedEntries: 0,
    activityCompletedEntryLimit: 0,
    incrementalVerificationEntries: 0,
    contextLedgerEntries: null,
    toolAvailabilitySubscriptions: 1,
    traceEntries: 2,
    traceDroppedEntries: 1,
    traceExpiredEntries: 0,
  },
};

const validTrace = {
  context: {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    workspaceId: 'workspace-1',
    executionGeneration: 2,
  },
  timestampMs: 1_700_000_000_000,
  attributes: {
    'tool.name': 'read_file',
    'tool.outcome': 'success',
    'tool.durationMs': 12,
    'tool.truncated': false,
  },
};

describe('MCP runtime diagnostics snapshot', () => {
  it('accepts reported counters and unavailable trace retention as null', () => {
    expect(isMcpRuntimeDiagnosticsSnapshot(validSnapshot)).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      runtimeRetention: {
        ...validSnapshot.runtimeRetention,
        traceEntries: null,
        traceDroppedEntries: null,
        traceExpiredEntries: null,
      },
    })).toBe(true);
  });

  it('accepts bounded sanitized recent trace entries and null trace availability', () => {
    expect(isMcpRuntimeDiagnosticsSnapshot({ ...validSnapshot, recentTraces: [validTrace] })).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot({ ...validSnapshot, recentTraces: null })).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: Array.from({ length: MAX_RUNTIME_DIAGNOSTICS_TRACE_ENTRIES }, () => validTrace),
    })).toBe(true);
  });

  it('rejects missing or invalid trace retention counters', () => {
    for (const key of ['traceEntries', 'traceDroppedEntries', 'traceExpiredEntries'] as const) {
      const { [key]: _omitted, ...withoutKey } = validSnapshot.runtimeRetention;
      expect(isMcpRuntimeDiagnosticsSnapshot({
        ...validSnapshot,
        runtimeRetention: withoutKey,
      })).toBe(false);
      expect(isMcpRuntimeDiagnosticsSnapshot({
        ...validSnapshot,
        runtimeRetention: { ...validSnapshot.runtimeRetention, [key]: -1 },
      })).toBe(false);
    }
  });

  it('rejects oversized or malformed recent trace projections', () => {
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: Array.from({ length: MAX_RUNTIME_DIAGNOSTICS_TRACE_ENTRIES + 1 }, () => validTrace),
    })).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, context: { ...validTrace.context, traceId: 'not-a-trace-id' } }],
    })).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: [{
        ...validTrace,
        context: { ...validTrace.context, traceId: ['4bf92f3577b34da6a3ce929d0e0e4736'] as never },
      }],
    })).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: [{
        ...validTrace,
        context: { ...validTrace.context, spanId: ['00f067aa0ba902b7'] as never },
      }],
    })).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot({
      ...validSnapshot,
      recentTraces: [{
        ...validTrace,
        attributes: { 'tool.name': { nested: 'not-a-scalar' } },
      }],
    })).toBe(false);
  });

  it('rejects trace context refs, attribute keys, and string values with control characters', () => {
    const withTrace = (overrides: {
      context?: Record<string, unknown>;
      attributes?: Record<string, unknown>;
    }): Record<string, unknown> => ({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, ...overrides }],
    });
    for (const field of ['workspaceId', 'goalId', 'executionId'] as const) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
        context: { ...validTrace.context, [field]: 'ref\nvalue' },
      }))).toBe(false);
    }
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      context: { ...validTrace.context, workspaceId: 'ref\u007fvalue' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.\nname': 'read_file' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.name': 'read\nfile' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.name': 'read\tfile' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      context: { ...validTrace.context, workspaceId: 'ref\u007fvalue' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      context: { ...validTrace.context, workspaceId: 'ref\u0085value' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.name': 'read_file' },
    }))).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.\u009bname': 'read_file' },
    }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      attributes: { 'tool.name': 'read\u0085file' },
    }))).toBe(false);
  });

  it('rejects unpaired UTF-16 surrogates in trace context refs, keys, and string values', () => {
    const withTrace = (overrides: {
      context?: Record<string, unknown>;
      attributes?: Record<string, unknown>;
    }): Record<string, unknown> => ({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, ...overrides }],
    });
    for (const value of ['bad\ud800', '\udc00bad']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
        context: { ...validTrace.context, workspaceId: value },
      }))).toBe(false);
      expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
        attributes: { [`tool.${value}name`]: 'read_file' },
      }))).toBe(false);
      expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
        attributes: { 'tool.name': value },
      }))).toBe(false);
    }
    expect(isMcpRuntimeDiagnosticsSnapshot(withTrace({
      context: { ...validTrace.context, workspaceId: 'workspace😀' },
      attributes: { ['tool😀']: '😀' },
    }))).toBe(true);
  });

  it('rejects whitespace-padded trace context refs', () => {
    const withContext = (context: Record<string, unknown>): Record<string, unknown> => ({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, context: { ...validTrace.context, ...context } }],
    });
    for (const field of [
      'projectId', 'workspaceId', 'goalId', 'executionId', 'taskId', 'toolCallId',
      'capabilityId', 'workerId', 'sourceSnapshotId', 'evidenceId',
    ] as const) {
      for (const value of [' ref', 'ref ', ' ref ', '\u00a0ref', '\tref']) {
        expect(isMcpRuntimeDiagnosticsSnapshot(withContext({ [field]: value }))).toBe(false);
      }
    }
    expect(isMcpRuntimeDiagnosticsSnapshot(withContext({
      workspaceId: 'workspace-1',
      goalId: 'goal-1',
    }))).toBe(true);
  });

  it('rejects auth, cookie, bearer, and jwt keys while preserving benign authz metadata', () => {
    const withAttributes = (attributes: Record<string, string | number | boolean>): Record<string, unknown> => ({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, attributes }],
    });
    for (const key of ['auth', 'auth.header', 'AuthHeader', 'authz', 'authz.header', 'authz.value', 'x-authz', 'cookie', 'set-cookie', 'bearer', 'jwt', 'oauth.client']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({
      'harness.authzMode': 'standard',
      'harness.authorized': true,
      'contextBroker.authorityActions': 2,
      'permission.mode': 'full_bypass',
    }))).toBe(true);
  });

  it('accepts max-bounded attribute keys and rejects empty, over-long, secret, or raw-content keys', () => {
    const withAttributes = (attributes: Record<string, string | number | boolean>): Record<string, unknown> => ({
      ...validSnapshot,
      recentTraces: [{ ...validTrace, attributes }],
    });
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ ['k'.repeat(128)]: 'ok' }))).toBe(true);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ ['k'.repeat(129)]: 'ok' }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ '': 'ok' }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ api_key: 'hidden' }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ 'Auth.Token': 'hidden' }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ content: 'raw payload' }))).toBe(false);
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ Output: 'raw payload' }))).toBe(false);
    for (const key of ['api.key', 'api key', 'private.key', 'private key', 'p.r.o.m.p.t', 'm.e.s.s.a.g.e']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of [
      'passphrase',
      'db.passphrase',
      'passcode',
      'device.passcode',
      'pass.code',
      'access_key',
      'accessKey',
      'access.key',
      'access key',
      'AWS_ACCESS_KEY_ID',
      'ｐａｓｓｃｏｄｅ',
      'a.c.c.e.s.s.k.e.y',
      'passphrase.note',
    ]) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of [
      '__proto__',
      'constructor',
      'prototype',
      '__PROTO__',
      'p.r.o.t.o',
      '_prototype_',
      'C.o.n.s.t.r.u.c.t.o.r',
    ]) {
      const attributes = Object.defineProperty({}, key, { value: 'hidden', enumerable: true });
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes(attributes as Record<string, string>))).toBe(false);
    }
    for (const key of ['protocol', 'prototypeVersion', 'constructorCount']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'ok' }))).toBe(true);
    }
    for (const key of [' prompt ', 'content ', ' unified.traceId ', '   ']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of ['ｐｒｏｍｐｔ', 'ｒａｗｃｏｎｔｅｎｔ', 'ｓｏｕｒｃｅｃｏｄｅ', 'ａｐｉ.ｋｅｙ', 'ｐ．ｒ．ｏ．ｍ．ｐ．ｔ']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of [
      'prompt_text',
      'raw_content',
      'user_message',
      'output_text',
      'responseBody',
      'RAWContent',
      'rawcontent',
      'source_code',
      'responsebody',
      'usermessage',
      'r.e.s.p.o.n.s.e.b.o.d.y',
      'u.s.e.r.m.e.s.s.a.g.e',
      'sourcecode',
      'my.sourcecode',
      'foosourcecode',
      'store.sourcecode',
      'resourcecode.extra',
      's.o.u.r.c.e.c.o.d.e',
      'source',
      'my.source',
      'input_source',
      'mySource',
      'foosource',
      'prompt_history',
      'raw_payload',
      'raw_content_note',
      'message_history',
      'source_files',
      'r.a.w.p.a.y.l.o.a.d',
      'p.r.o.m.p.t.h.i.s.t.o.r.y',
      'r.a.w.c.o.n.t.e.n.t.n.o.t.e',
      'sourcecontext',
      'rawcontext',
    ]) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of [
      'api%5Fkey',
      '%61pi_key',
      'raw%255Fcontent',
      '%5F%5Fproto%5F%5F',
      '%EF%BC%85%EF%BC%96%EF%BC%91pi_key',
      '%EF%BC%85%EF%BC%97%EF%BC%90rompt',
      'unified.traceId',
      'unified.workspace_id',
      '%75nified.workspace_id',
      'unified%2Egoal_id',
      '%EF%BD%95%EF%BD%8E%EF%BD%89%EF%BD%86%EF%BD%89%EF%BD%85%EF%BD%84%EF%BC%8Eworkspace_id',
      '%EF%BC%85%EF%BC%97%EF%BC%95nified.workspace_id',
    ]) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'hidden' }))).toBe(false);
    }
    for (const key of ['malformed%ZZ', '%74enant', '%6Eote%5Fvalue', 'unifiedness', 'my.unified.note']) {
      expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({ [key]: 'ok' }))).toBe(true);
    }
    expect(isMcpRuntimeDiagnosticsSnapshot(withAttributes({
      'api.version': 'v1',
      'private.note': 'kept',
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
      context: 'span context',
      traceContext: 'trace context',
      requestContext: 'request context',
      somebody: 'metadata label',
      draw: 'metadata action',
      pretext: 'metadata prefix',
      '---': 'punctuation-only',
      'ภาษาไทย': 'thai-only',
      'ｃｏｎｔｅｘｔ': 'span context',
      'ｒｅｓｏｕｒｃｅ.ｃｏｄｅ': 'RESOURCE_PRESSURE',
    }))).toBe(true);
  });
});
