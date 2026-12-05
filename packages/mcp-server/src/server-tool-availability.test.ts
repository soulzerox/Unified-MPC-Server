import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { appError, err } from '@unified-mpc/domain';
import type { FileActor } from '@unified-mpc/application';
import type { ToolAvailabilitySnapshot } from '@unified-mpc/shared';
import { createMcpServer } from './server.js';
import { ToolRegistry } from './tool-registry.js';
import type { McpApplicationServices } from './tool-registry.js';
import { prepareCodeChangeSchema } from './index.js';

const actor: FileActor = {
  clientId: 'tool-availability-test-client',
  clientName: 'tool-availability-test',
  sessionId: 'tool-availability-test-session',
};

describe('MCP server live tool availability', () => {
  it('exports canonical harness schemas from public MCP package surface', () => {
    expect(prepareCodeChangeSchema).toBeDefined();
    expect(prepareCodeChangeSchema.safeParse({ workspaceId: 'workspace-1', filePath: 'src/file.ts', unexpected: true }).success).toBe(false);
    const registry = new ToolRegistry({}, actor);
    expect(registry.describeInputJsonSchema('workspace_bootstrap')).toMatchObject({ additionalProperties: false, required: ['workspaceId'] });
    expect(registry.describeInputJsonSchema('prepare_code_change')).toMatchObject({ additionalProperties: false, required: ['workspaceId', 'filePath'] });
    expect(Object.keys(registry.describeInputJsonSchema('prepare_code_change')?.properties as object)).toEqual(['workspaceId', 'filePath', 'proposedSymbol', 'runGodkillerSafetyCheck']);
  });

  it('exports only exposed canonical definitions while retaining harness prerequisites', (): void => {
    const registry = new ToolRegistry({}, actor, {
      toolAvailabilitySnapshotProvider: (): ToolAvailabilitySnapshot => ({ version: 1, generation: 1, overrides: { read_file: 'disabled' } }),
    });

    expect(registry.listExposedDefinitions().map((tool) => tool.name)).not.toContain('read_file');
    expect(registry.listExposedDefinitions().map((tool) => tool.name)).toContain('workspace_bootstrap');
    expect(registry.listExposedDefinitions().map((tool) => tool.name)).toContain('prepare_code_change');
    expect(registry.describeExposedDefinition('prepare_code_change')).toBe(registry.listExposedDefinitions().find((tool) => tool.name === 'prepare_code_change'));
  });

  it('registers git_worktree_spawn with the strict catalog schema that refuses the dry_run alias', async (): Promise<void> => {
    // `recordableDeferredSettlement` reads a present `dry_run` as "the schema refused this
    // call before its handler, so it created nothing". That holds only while the tool the
    // registry actually exposes validates with the catalog schema, so this asserts at the
    // registered tool rather than on the builder alone.
    const registry = new ToolRegistry({}, actor);
    const schema = registry.describeInputJsonSchema('git_worktree_spawn');
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    const properties = Object.keys(schema?.properties as object);
    expect(properties).toContain('dryRun');
    expect(properties).not.toContain('dry_run');
    // An unknown tool is refused with the same `INVALID_INPUT`, so name the exposure
    // explicitly: without this the alias refusals below could pass on a stale tool name.
    expect(registry.describeExposedDefinition('git_worktree_spawn')).toBeDefined();

    const spawn = { workspaceId: 'workspace-1', worktreePath: '.worktrees/agent-1', ref: 'main' };
    // Positive control: the alias-free input clears the registry's own parse, so the
    // refusals below are about the alias and not about a fixture field that stopped
    // validating. The handler is not reached either way — it has no git service here.
    const control = await registry.invoke('git_worktree_spawn', { ...spawn, dryRun: false });
    expect(control).not.toMatchObject({ structuredContent: { error: { code: 'INVALID_INPUT' } } });

    // Every aliased shape, including the one where the readings diverge most:
    // `{ dry_run: false }` alone, which the spawn runtime takes as a real spawn while the
    // settlement takes a present `dry_run` as "refused, created nothing".
    for (const aliased of [
      { ...spawn, dry_run: false },
      { ...spawn, dry_run: true },
      { ...spawn, dryRun: false, dry_run: true },
    ]) {
      await expect(registry.invoke('git_worktree_spawn', aliased)).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'INVALID_INPUT' } },
      });
    }
  });

  it('keeps canonical harness schemas strict at registry invocation boundary', async () => {
    const registry = new ToolRegistry({}, actor);
    expect(registry.describeInputJsonSchema('prepare_code_change')).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['workspaceId', 'filePath'],
    });
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/file.ts',
      unexpected: true,
    })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT' } } });
  });

  it('keeps connector discovery contract identical to canonical registered harness definitions', async () => {
    const registry = new ToolRegistry({}, actor);
    const canonical = new Map([
      ['workspace_bootstrap', registry.describeSchema('workspace_bootstrap')],
      ['prepare_code_change', registry.describeSchema('prepare_code_change')],
    ] as const);
    expect(canonical.get('workspace_bootstrap')).toBeDefined();
    expect(canonical.get('prepare_code_change')).toBeDefined();

    const server = createMcpServer({ services: {} as McpApplicationServices, actor });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'connector-contract-test-client', version: '1.0.0' });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);

      const listed = await client.listTools();
      const schemaList = await client.callTool({ name: 'tool_schema_list', arguments: { detail: 'full' } });
      expect(schemaList.isError).not.toBe(true);
      const schemaListValue = schemaList.structuredContent as {
        schemas: Array<Record<string, unknown>>;
        catalogFingerprint: string;
      };
      const canonicalSchemas = schemaListValue.schemas.filter((schema) => schema.source === 'canonical-tool-registry');
      expect(canonicalSchemas.map((schema) => String(schema.id)).sort()).toEqual(listed.tools.map((tool) => tool.name).sort());
      expect(schemaListValue.catalogFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(canonicalSchemas.every((schema) => /^[a-f0-9]{64}$/.test(String(schema.schemaFingerprint)))).toBe(true);

      for (const name of canonical.keys()) {
        const tool = listed.tools.find((candidate) => candidate.name === name);
        expect(tool, name).toBeDefined();
        const described = await client.callTool({ name: 'tool_describe', arguments: { name } });
        expect(described.isError, name).not.toBe(true);
        const describedValue = described.structuredContent as {
          inputSchema: unknown;
          outputSchema: unknown;
          annotations: unknown;
          execution: unknown;
        };

        expect(tool?.inputSchema, name).toEqual(describedValue.inputSchema);
        expect(tool?.outputSchema, name).toEqual(describedValue.outputSchema);
        expect(tool?.annotations, name).toEqual(describedValue.annotations);
        expect(describedValue.inputSchema, name).toMatchObject({
          type: 'object',
          additionalProperties: false,
          required: name === 'workspace_bootstrap' ? ['workspaceId'] : ['workspaceId', 'filePath'],
        });
        expect(canonical.get(name)?.inputSchema, name).toBeInstanceOf(Object);
        expect(canonical.get(name)?.annotations, name).toEqual(describedValue.annotations);
        expect(canonical.get(name)?.execution, name).toEqual(describedValue.execution);
      }

      const invalid = await client.callTool({
        name: 'prepare_code_change',
        arguments: { workspaceId: 'workspace-1', filePath: 'src/file.ts', unexpected: true },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text' })]));
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('updates one connected client live and debounces tools/list_changed notifications', async () => {
    let snapshot: ToolAvailabilitySnapshot = { version: 1, generation: 0, overrides: {} };
    const listeners = new Set<(next: ToolAvailabilitySnapshot) => void>();
    let unsubscribeCount = 0;

    const server = createMcpServer({
      services: {} as McpApplicationServices,
      actor,
      toolAvailabilitySnapshotProvider: () => snapshot,
      toolAvailabilitySubscribe(listener): () => void {
        listeners.add(listener);
        return () => {
          if (listeners.delete(listener)) unsubscribeCount += 1;
        };
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'tool-availability-test-client', version: '1.0.0' });
    let toolListChangedNotifications = 0;
    client.setNotificationHandler('notifications/tools/list_changed', () => {
      toolListChangedNotifications += 1;
    });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const initial = await client.listTools();
      expect(initial.tools.map((tool) => tool.name)).toContain('read_file');
      expect(initial.tools.map((tool) => tool.name)).not.toContain('codex_run');

      snapshot = {
        version: 1,
        generation: 1,
        overrides: { read_file: 'disabled' },
      };
      for (const listener of [...listeners]) listener(snapshot);

      snapshot = {
        version: 1,
        generation: 2,
        overrides: { read_file: 'enabled' },
      };
      for (const listener of [...listeners]) listener(snapshot);

      await vi.waitFor(() => {
        expect(toolListChangedNotifications).toBe(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(toolListChangedNotifications).toBe(1);

      const updated = await client.listTools();
      expect(updated.tools.map((tool) => tool.name)).toContain('read_file');
      expect(updated.tools.map((tool) => tool.name)).not.toContain('codex_run');
      const prepare = updated.tools.find((tool) => tool.name === 'prepare_code_change');
      const bootstrap = updated.tools.find((tool) => tool.name === 'workspace_bootstrap');
      expect(bootstrap).toBeDefined();
      expect(prepare).toBeDefined();
      expect(prepare?.inputSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
        required: ['workspaceId', 'filePath'],
        properties: {
          workspaceId: { type: 'string' },
          filePath: { type: 'string' },
          proposedSymbol: { type: 'string' },
          runGodkillerSafetyCheck: { type: 'boolean' },
        },
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(unsubscribeCount).toBe(1);
    expect(listeners.size).toBe(0);
  });

  it('forwards a client cancellation into the tool signal', async () => {
    // Production dispatch must hand the MCP request signal to the registry; otherwise a
    // client that cancels still runs the whole operation while it holds its lease.
    let received: AbortSignal | undefined;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const server = createMcpServer({
      services: {
        codeIntelligence: {
          async index(_input: unknown, signal?: AbortSignal): Promise<unknown> {
            received = signal;
            enter();
            return await new Promise((resolve) => {
              const cancelled = (): void => resolve(err(appError('PROCESS_TIMEOUT', 'structural indexing cancelled', true)));
              if (signal?.aborted === true) cancelled();
              else signal?.addEventListener('abort', cancelled, { once: true });
            });
          },
        },
      } as unknown as McpApplicationServices,
      actor,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'server-cancel-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const controller = new AbortController();
      const pending = client.callTool(
        { name: 'code_index', arguments: { workspaceId: 'workspace-1' } },
        { signal: controller.signal },
      );
      await entered;
      controller.abort();
      await expect(pending).rejects.toThrow(/abort/i);
      await vi.waitFor(() => { expect(received?.aborted).toBe(true); });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});
