import { describe, expect, it } from 'vitest';
import { MAX_TRACE_CONTEXT_FIELD_LENGTH, ok } from '@unified-mpc/domain';
import type { ApprovalExecutionResult } from '@unified-mpc/permissions';
import { CAPABILITY_TASK_OWNER_METADATA_KEY } from '@unified-mpc/capabilities';
import { ActivityTracker, type ActivitySinkEvent } from './activity-tracker.js';
import { actorForRequestScope, createHttpRequestScope, createProtocolHttpRequestScope, createStdioRequestScope, redactSensitiveText, withCapabilityOwnerMetadata } from './request-scope.js';
import { ToolRegistry, type ApprovalExecutionPort, type WorkspaceScope } from './tool-registry.js';

describe('MCP request scope', () => {
  it('keeps protocol HTTP sessions stable and distinct', () => {
    const first = createProtocolHttpRequestScope('protocol-a');
    const reconnect = createProtocolHttpRequestScope('protocol-a');
    const other = createProtocolHttpRequestScope('protocol-b');
    expect(reconnect.sessionId).toBe(first.sessionId);
    expect(other.sessionId).not.toBe(first.sessionId);
  });

  it('uses one explicit synthetic STDIO identity for a serving lifetime', () => {
    expect(createStdioRequestScope('stdio-a')).toMatchObject({ sessionId: 'stdio-a', transport: 'stdio' });
  });

  it('uses a stable endpoint fallback only when HTTP has no protocol session', () => {
    const request = new Request('http://127.0.0.1/mcp');
    expect(createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' }).sessionId).toBe('endpoint-a');
  });

  it('captures bounded W3C trace headers and redacts sensitive baggage members', () => {
    const request = new Request('http://127.0.0.1/mcp', { headers: {
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      tracestate: 'vendor=opaque',
      baggage: 'tenant=acme,api_key=super-secret,region=apac',
    } });
    expect(createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' })).toMatchObject({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      traceParent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      traceState: 'vendor=opaque',
      baggage: 'tenant=acme,api_key=[redacted],region=apac',
    });
  });

  it('redacts disguised and expanded sensitive baggage keys for HTTP and activity traces', async () => {
    const sensitiveKeys = [
      'passphrase', 'pass.code', 'Passcode', 'access key', 'Auth.Token', 'cookie', 'bearer', 'jwt', 'api.key',
    ];
    const asciiBaggage = [
      ...sensitiveKeys.map((key) => `${key}=secret-value`),
      'note=api.key=secret-value',
      'note=pass.code=secret-value',
      'note=pass phrase=secret-value',
      'note=pass word=secret-value',
      'note=auth.key=secret-value',
      'note=secret.key=secret-value',
      'auth.header=secret-value',
      'authHeader=secret-value',
      'auth_header=secret-value',
      'tenant=acme',
    ].join(',');
    const unicodeBaggage = 'note=ｐａｓｓｗｏｒｄ=secret-value,note=ｐａｓｓ．ｃｏｄｅ=secret-value';
    const fullwidthBaggage = `ｐａｓｓｗｏｒｄ=secret-value,${asciiBaggage},${unicodeBaggage}`;
    const request = new Request('http://127.0.0.1/mcp', { headers: { baggage: asciiBaggage } });
    const scope = createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' });
    expect(scope.baggage).not.toContain('secret-value');
    expect(scope.baggage).toContain('tenant=acme');

    const unicodeRequest = {
      headers: { get: (name: string): string | null => (name.toLowerCase() === 'baggage' ? unicodeBaggage : null) },
    } as unknown as Request;
    const unicodeScope = createHttpRequestScope({ request: unicodeRequest, fallbackSessionId: 'endpoint-a' });
    expect(unicodeScope.baggage).toBe('note=password=[redacted],note=pass.code=[redacted]');

    const events: ActivitySinkEvent[] = [];
    const tracker = new ActivityTracker({ async record(event): Promise<void> { events.push(event); } });
    const callId = await tracker.begin('tool_batch', { metadata: { baggage: fullwidthBaggage } });
    await tracker.end(callId, 'SUCCESS', 1);
    expect(events[0]?.baggage).toBe(`ｐａｓｓｗｏｒｄ=[redacted],${scope.baggage},${unicodeScope.baggage}`);
    expect(JSON.stringify(events)).not.toContain('secret-value');
  });

  it('redacts prefixed placeholders, cookie lists, and bare bearer forms idempotently', () => {
    expect(redactSensitiveText('password=[redacted]actual-secret')).toBe('password=[redacted]');
    expect(redactSensitiveText('password=[redacted] actual-secret')).toBe('password=[redacted]');
    expect(redactSensitiveText('Cookie: a=secret1; b=secret2')).toBe('Cookie=[redacted]');
    expect(redactSensitiveText('note=Bearer alpha-secret')).not.toContain('alpha-secret');
    expect(redactSensitiveText('--oauth2-bearer beta-secret')).not.toContain('beta-secret');
    expect(redactSensitiveText('Authorization=[redacted]')).toBe('Authorization=[redacted]');
    expect(redactSensitiveText('Bearer [redacted]')).toBe('Bearer [redacted]');
  });

  it('redacts quoted JSON secrets, quoted values, CLI credential flags, and preserves benign author keys', () => {
    const redactedPassword = redactSensitiveText('{"password":"json-secret"}');
    expect(redactedPassword).toBe('{"password":"[redacted]"}');
    expect(redactSensitiveText(redactedPassword)).toBe(redactedPassword);
    const redactedFields = redactSensitiveText('{"client_secret":"json-secret2","name":"keep"}');
    expect(redactedFields).toBe('{"client_secret":"[redacted]","name":"keep"}');
    expect(redactSensitiveText(redactedFields)).toBe(redactedFields);
    expect(redactSensitiveText('PASSWORD="alpha secret"')).toBe('PASSWORD="[redacted]"');
    expect(redactSensitiveText("PASSWORD='alpha secret'")).toBe('PASSWORD=[redacted]');
    for (const command of [
      'curl --password cli-password-secret',
      'curl --password alpha cli-password-secret',
      "curl --password 'alpha cli-password-secret'",
      'curl --token cli-token-secret extra token-tail',
      'curl --cookie session=cli-cookie-secret extra cookie-tail',
      'curl -u admin:cli-user-secret extra user-tail',
      'curl -uadmin:cli-attached-secret extra attached-tail',
    ]) {
      expect(redactSensitiveText(command)).not.toMatch(/cli-(?:password|token|cookie|user|attached)-secret|(?:password|token|cookie|user|attached)-tail/);
    }
    for (const command of [
      'note=password_hash=hash-secret',
      'note=tokenValue=value-secret',
      'note=authorizationHeader: Basic header-secret',
      'auth.header=Basic dot-secret',
      'authHeader=Basic camel-secret',
      'auth_header=Basic under-secret',
    ]) {
      expect(redactSensitiveText(command)).not.toMatch(/(?:hash|value|header|dot|camel|under)-secret/);
    }
    for (const text of [
      "curl --password 'alpha,comma-secret'",
      'curl --token tok1,comma-secret',
      'curl -u admin:pass,comma-secret',
      'password=alpha,comma-secret',
      'password=alpha;comma-secret',
      'Bearer alpha,comma-secret',
    ]) {
      expect(redactSensitiveText(text)).not.toContain('comma-secret');
    }
    expect(redactSensitiveText('author=alice authority=acme')).toBe('author=alice authority=acme');
    const request = new Request('http://127.0.0.1/mcp', { headers: { baggage: 'author=alice,authority=acme' } });
    expect(createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' }).baggage).toBe('author=alice,authority=acme');
  });

  it('keeps raw traceparent but omits traceId for malformed W3C headers', () => {
    const traceParent = `00-${'0'.repeat(32)}-${'0'.repeat(16)}-01`;
    const request = new Request('http://127.0.0.1/mcp', { headers: { traceparent: traceParent } });
    const scope = createHttpRequestScope({ request, fallbackSessionId: 'endpoint-a' });
    expect(scope.traceParent).toBe(traceParent);
    expect(scope.traceId).toBeUndefined();
  });

  it('drops oversized traceparent headers instead of truncating them', () => {
    const traceId = 'a'.repeat(32);
    const prefix = `01-${traceId}-${'b'.repeat(16)}-01-`;
    const atLimit = `${prefix}${'c'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH - prefix.length)}`;
    expect(atLimit.length).toBe(MAX_TRACE_CONTEXT_FIELD_LENGTH);
    const accepted = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { traceparent: atLimit } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(accepted.traceParent).toBe(atLimit);
    expect(accepted.traceId).toBe(traceId);

    const oversized = `${prefix}${'c'.repeat(MAX_TRACE_CONTEXT_FIELD_LENGTH - prefix.length + 1)}`;
    expect(oversized.length).toBeGreaterThan(MAX_TRACE_CONTEXT_FIELD_LENGTH);
    const dropped = createHttpRequestScope({
      request: new Request('http://127.0.0.1/mcp', { headers: { traceparent: oversized } }),
      fallbackSessionId: 'endpoint-a',
    });
    expect(dropped.traceParent).toBeUndefined();
    expect(dropped.traceId).toBeUndefined();
  });

  it('propagates parent trace context into tool_batch child invocations', async () => {
    const events: ActivitySinkEvent[] = [];
    const registry = new ToolRegistry({
      file: { async readFile(input): Promise<ReturnType<typeof ok>> { return ok({ path: input.path, content: 'ok', truncated: false }); } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activity: { async record(event: ActivitySinkEvent): Promise<void> { events.push(event); } },
    });
    const traceContext = {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      traceParent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    };
    const response = await registry.invoke('tool_batch', { calls: [
      { id: 'read-a', tool: 'read_file', arguments: { workspaceId: 'workspace-1', path: 'a.txt' } },
    ] }, traceContext);
    expect(response.isError).not.toBe(true);
    expect(events.filter((event) => event.toolName === 'read_file')).toHaveLength(2);
    for (const event of events.filter((event) => event.toolName === 'read_file')) {
      expect(event).toMatchObject(traceContext);
    }
  });

  it('injects the invocation trace id into shell capability metadata and strips caller copies', async () => {
    const calls: Array<{ readonly tool: string; readonly input: unknown }> = [];
    const registry = new ToolRegistry({
      capabilities: { async execute(tool, input): Promise<ReturnType<typeof ok>> {
        calls.push({ tool, input });
        return ok({ accepted: true });
      } },
    }, { clientId: 'client-1', clientName: 'test' }, {
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-a', rootPath: '/tmp/Project' }),
      approvalExecutionPort: { async executeApproved(): Promise<ApprovalExecutionResult> { return { ok: true }; } } satisfies ApprovalExecutionPort,
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const forged = 'a'.repeat(32);
    const input = {
      workspaceId: 'workspace-a',
      operation: 'run',
      executable: 'node',
      arguments: ['--version'],
      cwd: '/tmp/Project',
      metadata: { 'unified-mpc.traceId.v1': forged },
    };

    await expect(registry.invoke('shell', input, { traceId })).resolves.not.toMatchObject({ isError: true });
    await expect(registry.invoke('shell', input)).resolves.not.toMatchObject({ isError: true });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: 'shell', input: {
      metadata: expect.objectContaining({ 'unified-mpc.traceId.v1': traceId }),
    } });
    expect((calls[0]?.input as { metadata?: Record<string, unknown> }).metadata?.['unified-mpc.traceId.v1']).toBe(traceId);
    // A caller cannot forge trace correlation just by putting the metadata key in its request.
    const generatedTraceId = (calls[1]?.input as { metadata?: Record<string, unknown> }).metadata?.['unified-mpc.traceId.v1'];
    expect(generatedTraceId).toMatch(/^[0-9a-f]{32}$/);
    expect(generatedTraceId).not.toBe('0'.repeat(32));
    expect(generatedTraceId).not.toBe(forged);
  });

  it('overwrites spoofed task ownership metadata with the trusted scoped actor', () => {
    const actor = actorForRequestScope({ clientId: 'client-1', clientName: 'test' }, createStdioRequestScope('session-a'));
    const input = withCapabilityOwnerMetadata({ workspaceId: 'ws-1', metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: { clientId: 'attacker', sessionId: 'spoofed' } } }, actor);
    expect(input).toMatchObject({ metadata: { [CAPABILITY_TASK_OWNER_METADATA_KEY]: { clientId: 'client-1', sessionId: 'session-a', workspaceId: 'ws-1' } } });
  });
});
