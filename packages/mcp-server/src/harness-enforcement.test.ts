import { describe, expect, it } from 'vitest';
import { appError, err, ok } from '@unified-mpc/domain';
import type { AppErrorCode } from '@unified-mpc/domain';
import type { WorkspaceResumeSnapshot } from '@unified-mpc/application';
import type { Result } from '@unified-mpc/domain';
import type { ActivityTargetDetail } from '@unified-mpc/audit';
import type { PermissionProfile } from '@unified-mpc/permissions';
import type { CodeFileEvidenceInput, CodeFileEvidenceOutcome } from './tools/tool-types.js';
import type { StructuralQueryReport } from '@unified-mpc/code-intelligence/structural-query-report';
import { ResourceAdmissionController } from '@unified-mpc/workspace';
import { ActivityTracker, type ActivitySinkEvent } from './activity-tracker.js';
import { ToolRegistry, ALWAYS_CONFIRM_MUTATION_TOOLS, type ApprovalExecutionPort, type McpApplicationServices, type WorkspaceScope, type WorkspaceScopeUnavailable } from './tool-registry.js';
import { UPGRADE_TOOL_CATALOG } from './upgrade-catalog.js';
import { DELEGATED_EFFECT_TOOLS, HarnessActivationLedger, hashHarnessText } from './harness-runtime.js';

const actor = { clientId: 'client-harness', clientName: 'Harness test', sessionId: 'session-harness' };

interface RecoveryFixture {
  readonly recoveryId: string;
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly deletedAt: string;
  readonly isDirectory: boolean;
  readonly payloadAvailable: boolean;
  readonly kind: 'deleted' | 'replacement_backup';
}

interface CheckpointFixture {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdAt: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly contentSha256: string; readonly size: number }>;
}
const activeWorkspaceScopeProvider = async (): Promise<WorkspaceScope> => ({ workspaceId: 'workspace-1', rootPath: '/tmp/workspace-1' });
const harnessApprovalPort: ApprovalExecutionPort = { async executeApproved() { return { ok: true }; } };

function createHarnessServices(): {
  services: McpApplicationServices;
  writes: string[];
  childCalls: string[];
  childTraces: unknown[];
  nativeRagCalls: string[];
  nativeRagArguments: Array<{ tool: string; args: Readonly<Record<string, unknown>> }>;
  nativeRagTraces: unknown[];
  thaiRagHealthTraces: unknown[];
  bootstrapEvents: string[];
  bootstrapTraces: unknown[];
  setAgentsMd(content: string): void;
  setHead(value: string): void;
  setHeadOnPreEdit(value: string | undefined): void;
  setThaiRagHealthError(message: string | undefined, options?: { code?: AppErrorCode }): void;
  setThaiRagActiveJobs(jobIds: readonly string[]): void;
  setThaiRagPreEditError(
    message: string | undefined,
    options?: { code?: AppErrorCode; details?: Readonly<Record<string, string | number>> },
  ): void;
  setThaiRagPreEditPayload(payload: Record<string, unknown> | undefined): void;
  setFileContent(path: string, content: string): void;
  setFileMissing(path: string): void;
  setStructuralEvidence(outcome: CodeFileEvidenceOutcome): void;
  setStructuralEvidenceThrows(): void;
  setStructuralEvidencePort(present: boolean): void;
  structuralEvidenceCalls: CodeFileEvidenceInput[];
  restores: string[];
  setRecoveryItems(items: readonly RecoveryFixture[]): void;
  setCheckpoints(value: readonly CheckpointFixture[]): void;
  hideCheckpointsFromListing(): void;
} {
  const writes: string[] = [];
  const restores: string[] = [];
  let recoveryItems: readonly RecoveryFixture[] = [];
  const checkpoints: CheckpointFixture[] = [];
  let checkpointsHiddenFromListing = false;
  const childCalls: string[] = [];
  const childTraces: unknown[] = [];
  const nativeRagCalls: string[] = [];
  const nativeRagArguments: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
  const nativeRagTraces: unknown[] = [];
  const thaiRagHealthTraces: unknown[] = [];
  const bootstrapEvents: string[] = [];
  const bootstrapTraces: unknown[] = [];
  let agentsMd = '# Rules\nUse mandatory child MCP preflight.\n';
  let head = 'a'.repeat(40);
  let thaiRagHealthError: string | undefined;
  let thaiRagHealthCode: AppErrorCode = 'CONFLICT';
  let thaiRagActiveJobs: readonly string[] = [];
  let thaiRagPreEditError: string | undefined;
  let thaiRagPreEditCode: AppErrorCode = 'CONFLICT';
  let thaiRagPreEditDetails: Readonly<Record<string, string | number>> | undefined;
  let thaiRagPreEditPayload: Record<string, unknown> | undefined;
  let headOnPreEdit: string | undefined;
  const structuralEvidenceCalls: CodeFileEvidenceInput[] = [];
  let structuralEvidencePortPresent = true;
  let structuralEvidenceThrows = false;
  let structuralEvidenceOutcome: CodeFileEvidenceOutcome = {
    ok: false,
    reason: 'no-generation',
    message: 'no structural generation is stored for refs/remotes/origin/main',
  };
  const fileContents = new Map<string, string>();
  const missingPaths = new Set<string>();
  const fileContent = (path: string): string => fileContents.get(path) ?? `// ${path}\n`;
  const services = {
    file: {
      async readFile(_actor: unknown, _workspaceId: string, request: { path: string }) {
        if (request.path === 'AGENTS.md') return ok({ path: request.path, content: agentsMd, startLine: 1, endLine: 2 });
        if (request.path === '.unified-mpc/project-profile.json') {
          const profile = fileContents.get(request.path);
          if (profile === undefined) return err(appError('FILE_NOT_FOUND', `missing ${request.path}`));
          return ok({ path: request.path, content: profile, startLine: 1, endLine: 1 });
        }
        if (missingPaths.has(request.path)) {
          return err(appError('FILE_NOT_FOUND', `missing ${request.path}`));
        }
        return ok({ path: request.path, content: fileContent(request.path), startLine: 1, endLine: 1 });
      },
      async writeFile(_actor: unknown, _workspaceId: string, request: { path: string }) {
        writes.push(request.path);
        return ok({ path: request.path, replacedExisting: false });
      },
      async listRecoveryItems() {
        return ok({ recoveryTrashRoot: null, items: recoveryItems });
      },
      async restoreDeletedFile(_actor: unknown, _workspaceId: string, request: { recoveryId: string }) {
        restores.push(request.recoveryId);
        const item = recoveryItems.find((entry) => entry.recoveryId === request.recoveryId);
        return item === undefined
          ? err(appError('FILE_NOT_FOUND', 'Recovery item was not found'))
          : ok({ recoveryId: item.recoveryId, path: item.relativePath });
      },
    },
    checkpoint: {
      async list() {
        return ok(checkpointsHiddenFromListing ? [] : checkpoints);
      },
      async get(workspaceId: string, checkpointId: string) {
        // Workspace-scoped like the real service, so a resolver that asked for
        // the wrong workspace would resolve this checkpoint to an opaque subject
        // and the gate would let the restore through.
        return ok(checkpoints.find((entry) => entry.id === checkpointId && entry.workspaceId === workspaceId) ?? null);
      },
    },
    git: {
      async observeWorkspace() {
        return ok({
          repositoryIdentity: 'repo-1', gitCommonDirIdentity: 'common-1', worktreeIdentity: 'worktree-1',
          branch: 'goal/one', head, statusEntries: [], dirtyFingerprint: 'dirty-1', stagedFingerprint: 'staged-1',
        });
      },
      // Enough git for `session_handoff`, which reads the tracker plus status and diff.
      async status() {
        return ok({ entries: [] });
      },
      async diff() {
        return ok({ patch: '', truncated: false });
      },
    },
    get codeIntelligence(): McpApplicationServices['codeIntelligence'] {
      if (!structuralEvidencePortPresent) return undefined;
      return {
        async fileEvidence(input: CodeFileEvidenceInput): Promise<CodeFileEvidenceOutcome> {
          structuralEvidenceCalls.push(input);
          if (structuralEvidenceThrows) throw new Error('structural store unavailable');
          return structuralEvidenceOutcome;
        },
      };
    },
    thaiRag: {
      async health(_signal?: unknown, trace?: unknown) {
        thaiRagHealthTraces.push(trace);
        if (thaiRagHealthError !== undefined) return err(appError(thaiRagHealthCode, thaiRagHealthError, true));
        return ok({
          providerId: 'thai-rag' as const,
          state: 'ready',
          embeddingIndexGeneration: 1,
          components: {
            workerReachable: true,
            sqliteAvailable: true,
            ftsAvailable: true,
            vectorStoreAvailable: true,
            embedderAvailable: true,
            lexicalRetrievalAvailable: true,
            semanticRetrievalAvailable: true,
            activeJobs: [...thaiRagActiveJobs],
          },
        });
      },
      async call(tool: string, args: Readonly<Record<string, unknown>>, _signal?: unknown, _budget?: unknown, trace?: unknown) {
        nativeRagCalls.push(tool);
        nativeRagArguments.push({ tool, args });
        nativeRagTraces.push(trace);
        if (tool === 'pre_edit_context' && headOnPreEdit !== undefined) {
          // The admitted source view can move while the provider is thinking.
          head = headOnPreEdit;
        }
        if (tool === 'pre_edit_context' && thaiRagPreEditError !== undefined) {
          return err(appError(thaiRagPreEditCode, thaiRagPreEditError, true, thaiRagPreEditDetails));
        }
        if (tool === 'pre_edit_context' && thaiRagPreEditPayload !== undefined) {
          return ok({ content: [{ type: 'text', text: JSON.stringify(thaiRagPreEditPayload) }] });
        }
        // The provider names the content it analyzed; the fixture derives that
        // identity from the same content the file service serves, so a ready
        // verdict binds to the target only while the fixture stays consistent.
        const requested = typeof args.file_path === 'string' ? args.file_path : '';
        return ok({ content: [{ type: 'text', text: JSON.stringify({
          status: 'ok',
          can_proceed: true,
          evidence_state: 'evidence_available',
          evidence_fresh: true,
          target_sha256: tool === 'pre_edit_context' ? hashHarnessText(fileContent(requested)) : 'a'.repeat(64),
          evidence: { code_index: 'available', storage: 'available', cpg: 'available' },
        }) }] });
      },
    },
    extensions: {
      async runtimePolicySnapshot() {
        bootstrapEvents.push('policy_snapshot');
        return ok({ ready: true, policies: [{
          priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resolvedResourceId: 'agents-skills/ask-matt',
          resourceType: 'skill', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true,
        }] });
      },
      async readSkill(input: { skillId: string }) {
        bootstrapEvents.push(`skill_load:${input.skillId}`);
        return ok({ id: input.skillId, name: 'ask-matt', description: 'Router', source: 'agents-skills', path: '/skills/ask-matt/SKILL.md', content: '# Ask Matt\nUse diagnosing-bugs for hard bugs.' });
      },
      async bootstrapMandatoryMcpServers(_signal?: AbortSignal, trace?: unknown) {
        bootstrapEvents.push('mandatory_mcp');
        bootstrapTraces.push(trace);
        return ok({ ready: true, servers: [] });
      },
      async describeMcpServer(input: { server: string }) {
        if (input.server !== 'godkiller') return err(appError('NOT_FOUND', `missing ${input.server}`));
        return ok({
          server: 'godkiller',
          enabled: true,
          connected: true,
          provenance: {
            source: 'antigravity-fallback',
            trustTier: 'external',
            namespace: 'mcp:godkiller',
            descriptorFingerprint: 'c'.repeat(64),
            catalogFingerprint: '3'.repeat(64),
            drift: { detected: false, reasons: [] },
          },
          tools: [{ name: 'gk_task', description: 'Safety analysis', inputSchema: { type: 'object' }, qualifiedName: 'mcp:godkiller/gk_task' }],
        });
      },
      async callMcpTool(input: { server: string; tool: string }, _signal?: AbortSignal, _budget?: unknown, trace?: unknown) {
        childCalls.push(`${input.server}/${input.tool}`);
        childTraces.push(trace);
        if (input.server === 'memory' && input.tool === 'search_nodes') return ok({ structuredContent: { entities: [], relations: [] } });
        return ok({ content: [{ type: 'text', text: JSON.stringify({
          status: 'ok',
          can_proceed: true,
          evidence_state: 'evidence_available',
          evidence: { code_index: 'available', storage: 'available', cpg: 'available' },
        }) }] });
      },
    },
  } as unknown as McpApplicationServices;
  return {
    services,
    writes,
    restores,
    setRecoveryItems(items: readonly RecoveryFixture[]): void { recoveryItems = [...items]; },
    setCheckpoints(value: readonly CheckpointFixture[]): void { checkpoints.splice(0, checkpoints.length, ...value); },
    // Models a store whose listing window does not reach a checkpoint it can
    // still read by id: resolution must use the id, not the listing.
    hideCheckpointsFromListing(): void { checkpointsHiddenFromListing = true; },
    childCalls,
    childTraces,
    nativeRagCalls,
    nativeRagArguments,
    nativeRagTraces,
    thaiRagHealthTraces,
    bootstrapEvents,
    bootstrapTraces,
    setAgentsMd(content: string): void { agentsMd = content; },
    setHead(value: string): void { head = value; },
    setHeadOnPreEdit(value: string | undefined): void { headOnPreEdit = value; },
    setThaiRagHealthError(message, options): void {
      thaiRagHealthError = message;
      thaiRagHealthCode = options?.code ?? 'CONFLICT';
    },
    setThaiRagActiveJobs(jobIds: readonly string[]): void { thaiRagActiveJobs = [...jobIds]; },
    setThaiRagPreEditError(message, options): void {
      thaiRagPreEditError = message;
      thaiRagPreEditCode = options?.code ?? 'CONFLICT';
      thaiRagPreEditDetails = options?.details;
    },
    setThaiRagPreEditPayload(payload: Record<string, unknown> | undefined): void { thaiRagPreEditPayload = payload; },
    setFileContent(path: string, content: string): void { fileContents.set(path, content); },
    setFileMissing(path: string): void { missingPaths.add(path); },
    setStructuralEvidence(outcome: CodeFileEvidenceOutcome): void { structuralEvidenceOutcome = outcome; },
    setStructuralEvidenceThrows(): void { structuralEvidenceThrows = true; },
    setStructuralEvidencePort(present: boolean): void { structuralEvidencePortPresent = present; },
    structuralEvidenceCalls,
  };
}

describe('workspace engineering harness enforcement', () => {
  it('refuses an unprepared mutation when the workspace opts into the mutate phase', async () => {
    const { services, writes, nativeRagCalls, bootstrapEvents, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('workspace_bootstrap'),
          details: { phase: 'mutate', reason: 'harness_inactive' },
        },
      },
    });
    expect(writes).toEqual([]);
    expect(bootstrapEvents).toEqual([]);
    expect(nativeRagCalls).toEqual([]);

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('prepare_code_change for src/app.ts'),
          details: { phase: 'mutate', reason: 'preparation_missing', paths: ['src/app.ts'] },
        },
      },
    });
    expect(writes).toEqual([]);
    expect(nativeRagCalls).toEqual([]);
  });

  it('forwards execution trace metadata into mandatory child MCP bootstrap', async () => {
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'0'.repeat(15)}1-01`;
    const traceContext = { traceId, traceParent: traceparent };

    const explicit = createHarnessServices();
    const explicitRegistry = new ToolRegistry(explicit.services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider,
    });
    expect((await explicitRegistry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' }, traceContext)).isError).not.toBe(true);
    expect(explicit.bootstrapTraces).toEqual([{ traceparent }]);
    expect(explicit.thaiRagHealthTraces).toEqual([{ traceparent }]);

    const implicit = createHarnessServices();
    const implicitRegistry = new ToolRegistry(implicit.services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider,
    });
    expect((await implicitRegistry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    }, traceContext)).isError).not.toBe(true);
    expect(implicit.bootstrapTraces).toEqual([{ traceparent }]);
    expect(implicit.thaiRagHealthTraces.length).toBeGreaterThan(0);
    expect(implicit.thaiRagHealthTraces.every((trace) => (trace as { traceparent?: string } | undefined)?.traceparent === traceparent)).toBe(true);
  });

  it('allows the opt-in mutation once its path is prepared, and requires a fresh preparation after it is spent', async () => {
    const { services, writes, nativeRagCalls, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/app.ts', proposedSymbol: 'app',
    })).isError).not.toBe(true);

    expect((await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).isError).not.toBe(true);
    expect(writes).toEqual(['src/app.ts']);

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 2;\n',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('prepare_code_change for src/app.ts') } },
    });
    expect(writes).toEqual(['src/app.ts']);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
  });

  it('explains the mutate phase from the same decision it enforces, and reports a harness it cannot see as unreadable rather than active', async () => {
    const { services, writes, setFileContent, setAgentsMd, setHead } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    // Default posture: the phase prepares on demand, so there is nothing to explain
    // as a barrier and the projection says so instead of inventing one.
    await expect(registry.workflowGateProjection('workspace-1')).resolves.toMatchObject({
      phase: 'mutate', mode: 'auto_prepare', blocked: false, blockers: [],
    });

    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    // Nothing has bootstrapped this session, so the harness the projection would need
    // is not readable from here: the gate refuses in that state, and the projection
    // reports the same refusal with `evaluated: false` rather than claiming `active`.
    // Only that refusal: the seam returns here, before it reads a preparation.
    await expect(registry.workflowGateProjection('workspace-1', ['src/app.ts'])).resolves.toMatchObject({
      mode: 'require_preparation',
      evaluated: false,
      blocked: true,
      blockers: [{ code: 'harness_inactive' }],
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.workflowGateProjection('workspace-1', ['src/app.ts'])).resolves.toMatchObject({
      evaluated: true,
      blocked: true,
      blockers: [{ code: 'preparation_missing', detail: 'src/app.ts' }],
    });

    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/app.ts', proposedSymbol: 'app',
    })).isError).not.toBe(true);
    await expect(registry.workflowGateProjection('workspace-1', ['src/app.ts'])).resolves.toMatchObject({
      evaluated: true, blocked: false, blockers: [],
    });

    // The seam voids every preparation when the admitted source view moves. A
    // projection that read only the ledger would keep reporting the path as
    // prepared while the next mutation demands it again — the disagreement this
    // module exists to prevent.
    setHead('b'.repeat(40));
    const moved = await registry.workflowGateProjection('workspace-1', ['src/app.ts']);
    expect(moved.blocked).toBe(true);
    expect(moved.blockers.map((blocker) => blocker.code)).toEqual(['preparation_missing']);
    expect(moved.note).toContain('source moved');
    setHead('a'.repeat(40));

    // A harness that moved under the preparation is what the seam refuses next, and
    // the projection reads the same hash to say so instead of reporting `active`.
    setAgentsMd('# Harness\nchanged\n');
    const stale = await registry.workflowGateProjection('workspace-1', ['src/app.ts']);
    expect(stale.blocked).toBe(true);
    // Staleness alone: the seam returns before the preparation check, so demanding
    // the path here would name a step the gate has not reached.
    expect(stale.blockers.map((blocker) => blocker.code)).toEqual(['harness_stale']);
    expect(writes).toEqual([]);
  });

  it('refuses the opt-in mutation when the harness changed after the path was prepared', async () => {
    const { services, writes, setAgentsMd, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/app.ts',
    })).isError).not.toBe(true);

    setAgentsMd('# Rules\nChanged after preparation.\n');
    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('workspace_bootstrap'),
          details: { phase: 'mutate', reason: 'harness_stale' },
        },
      },
    });
    expect(writes).toEqual([]);
  });

  it('claims a preparation at authorization so two concurrent writes cannot share it', async () => {
    const { services, writes, nativeRagCalls, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/app.ts',
    })).isError).not.toBe(true);

    const responses = await Promise.all([
      registry.invoke('write_file', { workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n' }),
      registry.invoke('write_file', { workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 2;\n' }),
    ]);

    // The preparation is claimed by whichever call authorizes first, so the
    // other one sees an empty ledger and is refused. Consuming it only after a
    // successful write would let both validate and land.
    expect(responses.filter((response) => response.isError !== true)).toHaveLength(1);
    expect(responses.filter((response) => response.isError === true)).toMatchObject([
      { structuredContent: { error: { code: 'CONFLICT', details: { phase: 'mutate', reason: 'preparation_missing', paths: ['src/app.ts'] } } } },
    ]);
    expect(writes).toEqual(['src/app.ts']);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
  });

  it('treats a restore over existing content as a path subject once the workspace opts into the mutate phase', async () => {
    const { services, restores, setFileContent, setRecoveryItems } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    // A replacement backup restores *over* a file that is there: that target has
    // content, so `prepare_code_change` can bind a receipt to it.
    setFileContent('src/app.ts', 'export const replaced = 1;\n');
    setRecoveryItems([{
      recoveryId: '123e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/app.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'replacement_backup',
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    // The request names a recoveryId, not a path. The store names the path, so
    // the gate has a subject to ask about instead of skipping the mutation.
    await expect(registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '123e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('prepare_code_change for src/app.ts'),
          details: { phase: 'mutate', reason: 'preparation_missing', paths: ['src/app.ts'] },
        },
      },
    });
    expect(restores).toEqual([]);

    expect((await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/app.ts' })).isError).not.toBe(true);
    expect((await registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '123e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).isError).not.toBe(true);
    expect(restores).toEqual(['123e4567-e89b-42d3-a456-426614174000']);

    // The restore spent the preparation, so the same restore cannot land twice
    // on evidence that was read once.
    await expect(registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '123e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({ isError: true, structuredContent: { error: { code: 'CONFLICT' } } });
    expect(restores).toEqual(['123e4567-e89b-42d3-a456-426614174000']);
  });

  it('does not gate a restore whose target is absent by construction', async () => {
    const { services, restores, nativeRagCalls, setFileContent, setFileMissing, setRecoveryItems } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    // A `deleted` recovery is restorable only where the target is gone, and a
    // path with no content cannot carry a preparation: prepare_code_change binds
    // its receipt to the current bytes and refuses an absent target with
    // `pre-edit-target-unreadable`. Demanding one would refuse this restore
    // forever, so the gate must not pretend it has evidence to ask for.
    setFileMissing('src/app.ts');
    setRecoveryItems([{
      recoveryId: '623e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/app.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'deleted',
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    expect((await registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '623e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).isError).not.toBe(true);
    expect(restores).toEqual(['623e4567-e89b-42d3-a456-426614174000']);
    expect(nativeRagCalls).toEqual([]);
  });

  it('refuses a store-named restore in an opt-in workspace with no active harness', async () => {
    const { services, setFileContent, setCheckpoints } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    setCheckpoints([{
      id: '223e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', createdAt: '2026-01-01T00:00:00.000Z',
      files: [{ path: 'src/app.ts', contentSha256: 'a'.repeat(64), size: 1 }],
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    // No `workspace_bootstrap`. The subject is what makes this restore reach the
    // phase's harness checks at all, and that refusal is the one behaviour it
    // added: before it had a subject the restore ran ungated. The preparation
    // reduction does not rescue it either — the artifact is named and readable,
    // so the gate would demand a preparation next. `CONFLICT` is also proof that
    // no restore ran: this fixture has no `checkpoint.restore`, so a gate that
    // let the call through would surface `INTERNAL_ERROR` instead.
    await expect(registry.invoke('restore_checkpoint', {
      workspaceId: 'workspace-1', checkpointId: '223e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('workspace_bootstrap'),
          details: { phase: 'mutate', reason: 'harness_inactive' },
        },
      },
    });
  });

  it('asks for the harness before it reduces the store-named subject to preparable paths', async () => {
    const { services, setFileContent, setCheckpoints, setFileMissing } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    setCheckpoints([{
      id: '323e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', createdAt: '2026-01-01T00:00:00.000Z',
      files: [{ path: 'src/gone.ts', contentSha256: 'c'.repeat(64), size: 1 }],
    }]);
    // The target is absent, which is the ordinary delete-recovery shape: the
    // preparation reduction drops it, so a gate that reduced first would see an
    // empty path list and allow the restore. The harness refusal is documented
    // unconditionally for a store that names an artifact, so it has to come
    // first — this test is the only thing that pins that ordering.
    setFileMissing('src/gone.ts');
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('restore_checkpoint', {
      workspaceId: 'workspace-1', checkpointId: '323e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { phase: 'mutate', reason: 'harness_inactive' } } },
    });
  });

  it('treats a checkpoint restore as the paths it will write', async () => {
    const { services, setFileContent, setCheckpoints, hideCheckpointsFromListing } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    setCheckpoints([{
      id: '223e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', createdAt: '2026-01-01T00:00:00.000Z',
      files: [
        { path: 'src/app.ts', contentSha256: 'a'.repeat(64), size: 1 },
        // A non-artifact in the checkpoint is not something to prepare for.
        { path: 'docs/readme.md', contentSha256: 'b'.repeat(64), size: 1 },
      ],
    }]);
    // The id is the subject, so a checkpoint the listing window does not reach is
    // still named by the gate. Resolving from a window made an old checkpoint
    // look like an unknown one, which the gate allows.
    hideCheckpointsFromListing();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    await expect(registry.invoke('restore_checkpoint', {
      workspaceId: 'workspace-1', checkpointId: '223e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { details: { phase: 'mutate', reason: 'preparation_missing', paths: ['src/app.ts'] } } },
    });
  });

  it('leaves path-bearing mutations on the ordinary refusal when the opaque policy refuses', async () => {
    // `mutateOpaque` is about subjects the phase cannot see. A path the phase
    // can see keeps the 5a behaviour exactly, so the two decisions cannot be
    // swapped for one another.
    const { services, writes, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({
      workflowGate: { mutate: 'require_preparation', mutateOpaque: 'refuse' },
    }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { phase: 'mutate', reason: 'preparation_missing', paths: ['src/app.ts'] } } },
    });
    expect(writes).toEqual([]);

    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/app.ts', proposedSymbol: 'app',
    })).isError).not.toBe(true);
    expect((await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).isError).not.toBe(true);
    expect(writes).toEqual(['src/app.ts']);
  });

  it('leaves a restore ungated when its subject cannot be resolved and the phase allows it', async () => {
    const { services, restores, setFileContent, setRecoveryItems } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    // The store holds a different item, so this id resolves to no path at all.
    setRecoveryItems([{
      recoveryId: '323e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/other.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'deleted',
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    // An unresolvable subject is allowed only because the default opaque policy
    // is `allow`: the restore keeps today's behaviour instead of refusing on a
    // lookup that could not answer.
    expect((await registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '423e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    }))).toMatchObject({ isError: true, structuredContent: { error: { code: 'FILE_NOT_FOUND' } } });
    expect(restores).toEqual(['423e4567-e89b-42d3-a456-426614174000']);
  });

  it('refuses an unresolvable restore when the workspace refuses what it cannot gate', async () => {
    const { services, restores, setFileContent, setRecoveryItems } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({
      workflowGate: { mutate: 'require_preparation', mutateOpaque: 'refuse' },
    }));
    setRecoveryItems([{
      recoveryId: '623e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/other.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'deleted',
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    await expect(registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '723e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('cannot resolve'),
          details: { phase: 'mutate', reason: 'opaque_mutation', opaqueReason: 'unresolved' },
        },
      },
    });
    // The refusal happens before the store is asked to restore anything.
    expect(restores).toEqual([]);
  });

  it('refuses a command mutation when the workspace refuses what it cannot gate', async () => {
    const { services, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({
      workflowGate: { mutate: 'require_preparation', mutateOpaque: 'refuse' },
    }));
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
      approvalExecutionPort: harnessApprovalPort,
    });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    // Every name the docs say the phase reaches is exercised here, not just the
    // predicate: reaching the seam also needs the mutation policy to classify
    // the tool non-`read`, so a tool that fell out of either half would still
    // pass a predicate-only test. Approval is granted up front so each call
    // arrives at the phase rather than stopping at a confirmation prompt.
    for (const [tool, input] of [
      ['shell', { executable: 'touch', arguments: ['src/new.ts'] }],
      ['wsl_exec', { executable: 'touch', arguments: ['src/new.ts'] }],
      ['git', { args: ['commit', '-m', 'opaque'] }],
      ['process_start', { executable: 'touch', args: ['src/new.ts'] }],
    ] as const) {
      await expect(registry.invokeApproved(tool, { workspaceId: 'workspace-1', userConfirmed: true, ...input }, 'ap-harness'), tool).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: 'CONFLICT',
            message: expect.stringContaining('workflowGate.mutateOpaque is refuse'),
            details: { phase: 'mutate', reason: 'opaque_mutation', opaqueReason: 'shape' },
          },
        },
      });
    }
    // A read-only task operation never reaches the phase, so the strict posture
    // does not refuse observing a command that is already running.
    expect((await registry.invoke('shell', {
      workspaceId: 'workspace-1', operation: 'status', task_id: 'task-1',
    })).structuredContent).not.toMatchObject({ error: { details: { reason: 'opaque_mutation' } } });
    // The documented asymmetry: a project command runs the command the workspace
    // configured, so it is not the caller-chosen argv `shell` is and `refuse`
    // does not reach it.
    expect((await registry.invoke('project_test', { workspaceId: 'workspace-1' })).structuredContent)
      .not.toMatchObject({ error: { details: { reason: 'opaque_mutation' } } });
  });

  it('refuses the local and host mutations 5b-2 left out when the workspace refuses what it cannot gate', async () => {
    // Step 5b-3 makes the phase decide every non-`read` mutation that is not in
    // `DELEGATED_EFFECT_TOOLS`, so these families arrive at the same decision as
    // a command: they mutate state and name no path a preparation could bind to.
    const { services, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({
      workflowGate: { mutate: 'require_preparation', mutateOpaque: 'refuse' },
    }));
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
      approvalExecutionPort: harnessApprovalPort,
    });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    for (const [tool, input] of [
      ['git_publish', { remote: 'origin', branch: 'feat/opaque', expectedSha: 'a'.repeat(40), approvalId: 'approval-1' }],
      ['office', { app: 'word', action: 'write', file_path: 'report.docx' }],
      ['audio', { action: 'record', output_path: 'capture.wav' }],
      ['screen_record', { action: 'start', output_path: 'capture.mp4' }],
      // A background task runs the same argv `shell` runs, so a reach that
      // held only `shell` would be a filter over names.
      ['task_create', { executable: 'rm', arguments: ['-rf', 'build'] }],
    ] as const) {
      await expect(registry.invokeApproved(tool, { workspaceId: 'workspace-1', userConfirmed: true, ...input }, 'ap-harness'), tool).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: 'CONFLICT',
            message: expect.stringContaining('workflowGate.mutateOpaque is refuse'),
            details: { phase: 'mutate', reason: 'opaque_mutation' },
          },
        },
      });
    }

    // `scheduler` is a host mutation: its request carries no `workspaceId`, so
    // the phase falls back to the active workspace scope. It reaches the same
    // decision as a command, which is why it is in the reach.
    await expect(registry.invokeApproved('scheduler', {
      action: 'create', task_name: 'nightly', command: 'echo', schedule: 'DAILY', userConfirmed: true,
    }, 'ap-harness')).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('workflowGate.mutateOpaque is refuse'),
          details: { phase: 'mutate', reason: 'opaque_mutation', opaqueReason: 'shape' },
        },
      },
    });

    // A call the mutation policy classifies `read` never reaches the phase, so a
    // strict workspace can still look: a task listing, a document read, a
    // recording status and a dry run are observations, not mutations. The policy
    // decides this per action, which is why the same tool appears on both sides.
    for (const [tool, input] of [
      ['scheduler', { action: 'list' }],
      ['office', { app: 'word', action: 'read', file_path: 'report.docx' }],
      ['screen_record', { action: 'status' }],
      ['audio', { action: 'record', output_path: 'capture.wav', dry_run: true }],
    ] as const) {
      expect((await registry.invoke(tool, { workspaceId: 'workspace-1', userConfirmed: true, ...input })).structuredContent, tool)
        .not.toMatchObject({ error: { details: { reason: 'opaque_mutation' } } });
    }

    // A gateway call is not a workspace mutation: refusing it in the phase would
    // also refuse a child read the gateway cannot prove read-only — this one is
    // not in the runtime policy's `readOnlyTools` — so the mutation policy keeps
    // that decision.
    expect((await registry.invoke('mcp_call', {
      workspaceId: 'workspace-1', server: 'filesystem', tool: 'read_file', arguments: { path: 'src/app.ts' },
    })).structuredContent).not.toMatchObject({ error: { details: { reason: 'opaque_mutation' } } });
  });

  it('hands the durable control plane and the provider memory to the policy when the workspace refuses what it cannot gate', async () => {
    // `refuse` decides workspace mutations, and the phase's subject is a path. A
    // goal that already exists, its checkpoints and the memory the harness
    // mandates are durable state the phase does not own: they name no path,
    // `finish_goal` is required before any completion report, and the code index
    // is the evidence the phase reads back. Refusing them would be a posture no
    // strict workspace could work under, so they are delegated like the two
    // cancels — the mutation policy still classifies them and asks for whatever
    // its own profile requires. `run_goal` is the exception: starting a goal
    // creates its Goal Workspace, so the phase decides it.
    const { services, setFileContent, nativeRagCalls } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({
      workflowGate: { mutate: 'require_preparation', mutateOpaque: 'refuse' },
    }));
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    // The memory record runs end to end: the gate admits it and the provider
    // records it, so the delegation is a hand-off rather than a hole in the call.
    const recorded = await registry.invoke('working_memory_record', {
      workspaceId: 'workspace-1', name: 'goal:smoke', observations: ['progress'],
    });
    expect(recorded.isError, JSON.stringify(recorded.structuredContent)).not.toBe(true);
    expect(nativeRagCalls).toContain('record_event');

    for (const [tool, input] of [
      ['rag_remember', { workspaceId: 'workspace-1', content: 'durable decision', category: 'decision' }],
      ['checkpoint_goal', {
        goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, currentPhase: 'smoke', summary: 'smoke',
        stepUpdates: [], nextAction: '', blockers: [], evidence: [], activeTaskIds: [],
      }],
      ['finish_goal', { goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, status: 'completed', summary: 'smoke', evidence: [] }],
      ['prepare_scheduled_continuation', {
        goalId: 'goal-1', leaseToken: 'lease-token', expectedRevision: 0, currentPhase: 'smoke', summary: 'smoke',
        stepUpdates: [], nextAction: 'continue smoke', blockers: [], evidence: [], activeTaskIds: [],
        successorDelayMinutes: 25, executionPreference: 'cloud',
      }],
      ['claim_scheduled_continuation', { continuationId: 'continuation-1' }],
    ] as const) {
      expect((await registry.invoke(tool, input)).structuredContent, tool)
        .not.toMatchObject({ error: { details: { reason: 'opaque_mutation' } } });
    }

    // Starting a goal creates its Goal Workspace worktree and branch, so the
    // phase decides it: `refuse` must not create a workspace by another name.
    await expect(registry.invoke('run_goal', {
      workspaceId: 'workspace-1', goalKey: 'smoke-goal', objective: 'Smoke durable goal contract',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { phase: 'mutate', reason: 'opaque_mutation', opaqueReason: 'shape' } } },
    });

    // And the posture still refuses the workspace mutation it exists for, so the
    // delegation did not widen into "anything without a path".
    await expect(registry.invoke('shell', {
      workspaceId: 'workspace-1', executable: 'touch', arguments: ['src/new.ts'], userConfirmed: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { details: { phase: 'mutate', reason: 'opaque_mutation', opaqueReason: 'shape' } } },
    });
  });

  it('names only tools the registry routes, in each of the three policy sets', async () => {
    // The oracles in `mutate-gate.test.ts` compare names, so a name no tool answers
    // to would survive all of them and a policy list that lost a tool would read as
    // coverage. This is the one check that every name those oracles mention is a
    // tool the registry actually routes: the delegation list, the calls the
    // registry always confirms, and every mutation its catalog declares.
    const { services } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    const registered = new Set(registry.listAll().map((tool) => tool.name));
    const policyNames = [
      ...DELEGATED_EFFECT_TOOLS,
      ...ALWAYS_CONFIRM_MUTATION_TOOLS,
      ...UPGRADE_TOOL_CATALOG.filter((entry) => entry.permission !== 'READ').map((entry) => entry.name),
    ];
    for (const tool of policyNames) expect(registered.has(tool), tool).toBe(true);
  });

  it('admits a command mutation and records that it had no prepared evidence', async () => {
    const { services, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    const audited: Array<{ event: ActivitySinkEvent; detail?: ActivityTargetDetail }> = [];
    const activityTracker = new ActivityTracker(undefined, undefined, {
      async record(event, detail): Promise<void> {
        audited.push({ event, ...(detail === undefined ? {} : { detail }) });
      },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider, activityTracker,
    });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    // The fixture wires no process service, so the command itself cannot run.
    // What this pins is the gate's answer: admitted, not refused, with a note.
    const response = await registry.invoke('shell', { workspaceId: 'workspace-1', executable: 'ls', arguments: ['src'] });
    expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: 'INTERNAL_ERROR' } } });

    const completed = audited.find((entry) => entry.event.toolName === 'shell' && entry.event.phase === 'completed');
    expect(completed?.detail?.items).toContain(
      'mutate: admitted shell with an opaque shape subject and no prepared path (workflowGate.mutateOpaque is allow)',
    );
  });

  it('records an unresolvable restore as a subject the phase admitted without evidence', async () => {
    const { services, setFileContent, setRecoveryItems } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutate: 'require_preparation' } }));
    setRecoveryItems([{
      recoveryId: '823e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/other.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'deleted',
    }]);
    const audited: Array<{ event: ActivitySinkEvent; detail?: ActivityTargetDetail }> = [];
    const activityTracker = new ActivityTracker(undefined, undefined, {
      async record(event, detail): Promise<void> {
        audited.push({ event, ...(detail === undefined ? {} : { detail }) });
      },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider, activityTracker,
    });
    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    await registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '923e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    });
    // The note names the reason as `unresolved`, not `command`: the store could
    // not answer, and that is a different gap from a command that names nothing.
    const completed = audited.find((entry) => entry.event.toolName === 'restore_deleted_file' && entry.event.phase === 'completed');
    expect(completed?.detail?.items).toContain(
      'mutate: admitted restore_deleted_file with an opaque unresolved subject and no prepared path (workflowGate.mutateOpaque is allow)',
    );
  });

  it('leaves the opaque policy inert while the workspace has not opted into the phase', async () => {
    const { services, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', JSON.stringify({ workflowGate: { mutateOpaque: 'refuse' } }));
    const audited: Array<{ event: ActivitySinkEvent; detail?: ActivityTargetDetail }> = [];
    const activityTracker = new ActivityTracker(undefined, undefined, {
      async record(event, detail): Promise<void> {
        audited.push({ event, ...(detail === undefined ? {} : { detail }) });
      },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider, activityTracker,
    });

    // `mutateOpaque` is a setting of the phase, and the phase is off here, so
    // the command is not refused and nothing claims to have been decided.
    expect(await registry.invoke('shell', {
      workspaceId: 'workspace-1', executable: 'touch', arguments: ['src/new.ts'],
    })).toMatchObject({ isError: true, structuredContent: { error: { code: 'INTERNAL_ERROR' } } });
    const completed = audited.find((entry) => entry.event.toolName === 'shell' && entry.event.phase === 'completed');
    expect((completed?.detail?.items ?? []).some((item) => item.includes('workflowGate.mutateOpaque'))).toBe(false);
  });

  it('leaves a recovery restore ungated while the workspace keeps automatic preparation', async () => {
    const { services, restores, nativeRagCalls, setRecoveryItems } = createHarnessServices();
    setRecoveryItems([{
      recoveryId: '523e4567-e89b-42d3-a456-426614174000', workspaceId: 'workspace-1', relativePath: 'src/app.ts',
      deletedAt: '2026-01-01T00:00:00.000Z', isDirectory: false, payloadAvailable: true, kind: 'deleted',
    }]);
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('restore_deleted_file', {
      workspaceId: 'workspace-1', recoveryId: '523e4567-e89b-42d3-a456-426614174000', userConfirmed: true,
    })).isError).not.toBe(true);
    expect(restores).toEqual(['523e4567-e89b-42d3-a456-426614174000']);
    expect(nativeRagCalls).toEqual([]);
  });

  it('keeps automatic preparation when the profile cannot be read as an opt-in', async () => {
    const { services, writes, setFileContent } = createHarnessServices();
    setFileContent('.unified-mpc/project-profile.json', '{ this is not json');
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    })).isError).not.toBe(true);
    expect(writes).toEqual(['src/app.ts']);
  });

  it('self-bootstraps and runs mandatory pre-edit checks when the host cannot call lifecycle tools explicitly', async () => {
    const { services, writes, childCalls, nativeRagCalls, nativeRagArguments, bootstrapEvents } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    const first = await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 1;\n',
    });
    expect(first.isError).not.toBe(true);
    expect(bootstrapEvents).toEqual(['policy_snapshot', 'skill_load:agents-skills/ask-matt', 'mandatory_mcp']);
    expect(childCalls).toEqual([]);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
    expect(nativeRagArguments[0]).toEqual({
      tool: 'pre_edit_context',
      args: { file_path: 'src/app.ts', workspace_id: 'workspace-1' },
    });
    expect(writes).toEqual(['src/app.ts']);

    const second = await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const x = 2;\n',
    });
    expect(second.isError).not.toBe(true);
    expect(childCalls).toEqual([]);
    expect(nativeRagCalls).toEqual(['pre_edit_context', 'pre_edit_context']);
    expect(writes).toEqual(['src/app.ts', 'src/app.ts']);
  });

  it('forwards the caller trace to automatic mutation preflight', async () => {
    const { services, writes, nativeRagCalls, nativeRagTraces } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    const traceId = 'a'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;
    const response = await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/traced.ts', content: 'export const traced = 1;\n',
    }, { traceId, traceParent: traceparent });

    expect(response.isError).not.toBe(true);
    expect(writes).toEqual(['src/traced.ts']);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
    expect(nativeRagTraces).toEqual([{ traceparent }]);
  });

  it('preserves bootstrap and single-use prepared-path state across request-scoped registry recreation', async () => {
    const { services, writes, nativeRagCalls, nativeRagArguments } = createHarnessServices();
    const ledger = new HarnessActivationLedger();
    const options = { harnessActivationLedger: ledger, sessionId: 'shared-transport-session', activeWorkspaceScopeProvider };

    const bootstrapRegistry = new ToolRegistry(services, actor, options);
    expect((await bootstrapRegistry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);

    const prepareRegistry = new ToolRegistry(services, actor, options);
    expect((await prepareRegistry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/shared.ts', proposedSymbol: 'shared',
    })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
    expect(nativeRagArguments).toEqual([{
      tool: 'pre_edit_context',
      args: { file_path: 'src/shared.ts', proposed_symbol: 'shared', workspace_id: 'workspace-1' },
    }]);

    const mutationRegistry = new ToolRegistry(services, actor, options);
    expect((await mutationRegistry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/shared.ts', content: 'export const shared = 1;\n',
    })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
    expect(writes).toEqual(['src/shared.ts']);

    const secondMutationRegistry = new ToolRegistry(services, actor, options);
    expect((await secondMutationRegistry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/shared.ts', content: 'export const shared = 2;\n',
    })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context', 'pre_edit_context']);
    expect(writes).toEqual(['src/shared.ts', 'src/shared.ts']);
  });

  it('requires current single-use prepared-path evidence before unstaged admission recovery', async () => {
    const { services, nativeRagCalls } = createHarnessServices();
    let recoveries = 0;
    (services as { goalRunWorkspace?: McpApplicationServices['goalRunWorkspace'] }).goalRunWorkspace = {
      async recoverRunWorkspace() {
        recoveries += 1;
        return ok({ admissionGeneration: 2 });
      },
    } as McpApplicationServices['goalRunWorkspace'];
    const ledger = new HarnessActivationLedger();
    const options = { harnessActivationLedger: ledger, sessionId: 'unstaged-recovery-session', activeWorkspaceScopeProvider };
    const registry = new ToolRegistry(services, actor, options);
    const recovery = {
      expectedAdmissionGeneration: 1,
      expectedWorkspaceHead: 'a'.repeat(40),
      expectedUnstagedPaths: ['docs/generated.md'],
      expectedUnstagedDiffSha256: 'b'.repeat(64),
    };

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    const batchRegistry = new ToolRegistry(services, actor, {
      ...options,
      approvalRequestCreationPort: { async requestApproval(): Promise<null> { return null; } },
    });
    const batchRecovery = await batchRegistry.invoke('tool_batch', { calls: [
      { id: 'recover', tool: 'retry_goal_workspace_admission', arguments: {
        workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-1', leaseGeneration: 1,
        unstagedRecovery: recovery,
      } },
    ] });
    expect(batchRecovery).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('prepare_code_change') } },
    });
    expect(recoveries).toBe(0);
    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-1', leaseGeneration: 1,
      unstagedRecovery: recovery,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('prepare_code_change') } },
    });
    expect(recoveries).toBe(0);

    expect((await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'docs/generated.md',
    })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);

    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-1', leaseGeneration: 1,
      unstagedRecovery: recovery,
    })).resolves.toMatchObject({
      structuredContent: { outcome: 'admitted', admissionGeneration: 2 },
    });
    expect(recoveries).toBe(1);

    await expect(registry.invoke('retry_goal_workspace_admission', {
      workspaceId: 'workspace-1', goalId: 'goal-1', leaseToken: 'lease-1', leaseGeneration: 1,
      unstagedRecovery: recovery,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('prepare_code_change') } },
    });
    expect(recoveries).toBe(1);
  });

  it('keeps standard mode fail-closed when native pre-edit is queued behind another workspace', async () => {
    const { services, nativeRagCalls, setThaiRagPreEditError } = createHarnessServices();
    setThaiRagPreEditError('workspace-a is queued behind active indexing for workspace-b', {
      details: { reason: 'workspace-indexing-busy', blockingWorkspaceId: 'workspace-b' },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'standard-pre-edit-session',
      activeWorkspaceScopeProvider,
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/standard.ts',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          message: expect.stringContaining('queued behind active indexing'),
          details: { reason: 'workspace-indexing-busy', blockingWorkspaceId: 'workspace-b' },
        },
      },
    });
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
  });

  it('forwards a typed pre-edit provider failure instead of rewriting it into a CONFLICT', async () => {
    const { services, setThaiRagPreEditError } = createHarnessServices();
    setThaiRagPreEditError('native provider read timed out before the pre-edit verdict', {
      code: 'PROCESS_TIMEOUT',
      details: { reason: 'pre-edit-provider-timeout', attempt: 2 },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'typed-provider-failure-session',
      activeWorkspaceScopeProvider,
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/typed-failure.ts',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'PROCESS_TIMEOUT',
          message: expect.stringContaining('Thai-RAG pre-edit check failed: native provider read timed out'),
          details: { reason: 'pre-edit-provider-timeout', attempt: 2 },
        },
      },
    });
  });

  it('forwards a typed provider health failure instead of rewriting it into a CONFLICT', async () => {
    const { services, setThaiRagHealthError } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'typed-health-failure-session',
      activeWorkspaceScopeProvider,
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    setThaiRagHealthError('provider worker is under resource pressure', { code: 'RESOURCE_PRESSURE' });
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/typed-health.ts',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'RESOURCE_PRESSURE',
          message: expect.stringContaining('Native Thai-RAG provider is not ready for pre-edit diagnostics'),
        },
      },
    });
  });

  it('lets Trusted Full Bypass skip a queued native pre-edit without touching the unrelated index', async () => {
    const { services, nativeRagCalls, setThaiRagActiveJobs, setThaiRagPreEditError } = createHarnessServices();
    setThaiRagActiveJobs(['idx_other_workspace']);
    setThaiRagPreEditError('workspace-a is queued behind active indexing for workspace-b');
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'full-bypass-pre-edit-session',
      profileProvider: (): PermissionProfile => ({ name: 'full', defaults: { READ: 'ALLOW', WRITE: 'ALLOW', EXECUTE: 'ALLOW', DANGEROUS: 'ALLOW' }, allowedProjectExecutables: [] }),
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider,
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/bypass.ts',
    })).resolves.toMatchObject({
      structuredContent: {
        ready: true,
        authorized: true,
        bypassed: true,
        bypassReason: 'trusted-full-bypass',
        thaiRagState: 'running',
        workspaceId: 'workspace-1',
        filePath: 'src/bypass.ts',
      },
    });
    expect(nativeRagCalls).toEqual([]);
  });

  it('uses the same Trusted Full Bypass semantics for automatic mutation preflight and audits it', async () => {
    const { services, writes, nativeRagCalls, setThaiRagActiveJobs } = createHarnessServices();
    setThaiRagActiveJobs(['idx_other_workspace']);
    const events: Array<Record<string, unknown>> = [];
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'full-bypass-auto-pre-edit-session',
      profileProvider: (): PermissionProfile => ({ name: 'full', defaults: { READ: 'ALLOW', WRITE: 'ALLOW', EXECUTE: 'ALLOW', DANGEROUS: 'ALLOW' }, allowedProjectExecutables: [] }),
      authorizationModeProvider: (): 'full_bypass' => 'full_bypass',
      activeWorkspaceScopeProvider,
      activity: {
        async record(event): Promise<void> {
          events.push(event as unknown as Record<string, unknown>);
        },
      },
    });

    await expect(registry.invoke('write_file', {
      workspaceId: 'workspace-1',
      path: 'src/automatic-bypass.ts',
      content: 'export const automaticBypass = true;\n',
    })).resolves.not.toMatchObject({ isError: true });

    expect(nativeRagCalls).toEqual([]);
    expect(writes).toEqual(['src/automatic-bypass.ts']);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        phase: 'completed',
        toolName: 'prepare_code_change',
        authorizationMode: 'full_bypass',
        resultCode: 'SUCCESS',
      }),
    ]));
  });

  it('allows Trusted Full Bypass when Thai-RAG is unavailable and restores fail-closed behavior immediately', async () => {
    const {
      services,
      nativeRagCalls,
      setThaiRagHealthError,
      setThaiRagPreEditError,
    } = createHarnessServices();
    let authorizationMode: 'standard' | 'full_bypass' = 'full_bypass';
    setThaiRagHealthError('provider unavailable');
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'full-bypass-unavailable-session',
      profileProvider: (): PermissionProfile => ({ name: 'full', defaults: { READ: 'ALLOW', WRITE: 'ALLOW', EXECUTE: 'ALLOW', DANGEROUS: 'ALLOW' }, allowedProjectExecutables: [] }),
      authorizationModeProvider: (): 'standard' | 'full_bypass' => authorizationMode,
      activeWorkspaceScopeProvider,
    });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      structuredContent: {
        ready: true,
        thaiRagBypassed: true,
        bypassReason: 'trusted-full-bypass',
        thaiRagState: 'unavailable',
      },
    });
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/unavailable-bypass.ts',
    })).resolves.toMatchObject({
      structuredContent: {
        bypassed: true,
        thaiRagState: 'unavailable',
      },
    });
    expect(nativeRagCalls).toEqual([]);

    authorizationMode = 'standard';
    setThaiRagHealthError(undefined);
    setThaiRagPreEditError('standard mode restored');
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/standard-restored.ts',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('standard mode restored') } },
    });
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
  });

  it('reruns mandatory pre-edit diagnostics when HEAD changes after a path was prepared', async () => {
    const { services, writes, nativeRagCalls, setHead } = createHarnessServices();
    const ledger = new HarnessActivationLedger();
    const options = { harnessActivationLedger: ledger, sessionId: 'head-drift-session', activeWorkspaceScopeProvider };
    const registry = new ToolRegistry(services, actor, options);

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    expect((await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/drift.ts' })).isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);

    setHead('b'.repeat(40));
    expect((await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/drift.ts', content: 'export const drift = true;\n',
    })).isError).not.toBe(true);

    expect(nativeRagCalls).toEqual(['pre_edit_context', 'pre_edit_context']);
    expect(writes).toEqual(['src/drift.ts']);
  });

  it('returns the preferred workspace goal as a non-leasing continuation hint during bootstrap', async () => {
    const { services } = createHarnessServices();
    (services as { preferredGoal?: McpApplicationServices['preferredGoal'] }).preferredGoal = {
      get: async (workspaceId: string): Promise<{ goalId: string; goalKey: string; objective: string; currentPhase: string; updatedAt: string } | null> => workspaceId === 'workspace-1' ? {
        goalId: 'goal-a',
        goalKey: 'project-goals',
        objective: 'Expose open goals in the Projects view.',
        currentPhase: 'frontend',
        updatedAt: '2026-09-16T01:00:00.000Z',
      } : null,
    };
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      structuredContent: {
        ready: true,
        preferredGoal: {
          goalId: 'goal-a',
          goalKey: 'project-goals',
          currentPhase: 'frontend',
        },
      },
    });
  });

  it('runs the optional Godkiller safety check only when explicitly requested', async () => {
    const { services, childCalls, childTraces } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    const traceParent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    const prepared = await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/risky.ts', proposedSymbol: 'migrateState', runGodkillerSafetyCheck: true,
    }, { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', traceParent });

    expect(prepared).toMatchObject({
      structuredContent: {
        ready: true,
        filePath: 'src/risky.ts',
        checks: ['thai-rag/pre_edit_context', 'godkiller/gk_task'],
      },
    });
    expect(childCalls).toEqual(['godkiller/gk_task']);
    expect(childTraces).toEqual([{ traceparent: traceParent }]);
  });

  it('refuses a workspace-scoped Godkiller shadow when optional safety analysis is requested', async () => {
    const { services, childCalls, nativeRagCalls } = createHarnessServices();
    const originalDescribe = services.extensions!.describeMcpServer.bind(services.extensions);
    services.extensions = {
      ...services.extensions,
      async describeMcpServer(input: { server: string }, signal?: AbortSignal) {
        const result = await originalDescribe(input, signal);
        if (!result.ok || input.server !== 'godkiller') return result;
        return ok({ ...result.value, provenance: { ...result.value.provenance, source: 'workspace-cursor' } });
      },
    } as typeof services.extensions;
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1', filePath: 'src/risky.ts', runGodkillerSafetyCheck: true,
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'PERMISSION_DENIED', message: expect.stringContaining('workspace-scoped Godkiller') } },
    });
    expect(childCalls).toEqual([]);
    expect(nativeRagCalls).toEqual(['pre_edit_context']);
  });

  it('fails closed when the workspace AGENTS.md harness cannot be loaded', async () => {
    const { services } = createHarnessServices();
    services.file = {
      ...services.file,
      async readFile(_actor: unknown, _workspaceId: string, request: { path: string }) {
        return err(appError('FILE_NOT_FOUND', `missing ${request.path}`));
      },
    } as typeof services.file;
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('AGENTS.md') } },
    });
  });

  it('does not gate workspace bootstrap on optional child readiness', async () => {
    const { services } = createHarnessServices();
    services.extensions = {
      ...services.extensions,
      async runtimePolicySnapshot() {
        return ok({
          ready: true,
          policies: [
            {
              priority: 'P1',
              id: 'session-start:ask-matt',
              resourceId: 'ask-matt',
              resolvedResourceId: 'agents-skills/ask-matt',
              resourceType: 'skill',
              mandatory: true,
              enforcement: 'EVERY_SESSION',
              directive: 'Load ask-matt.',
              source: 'configured',
              available: true,
            },
            {
              priority: 'P2',
              id: 'optional:sequentialthinking',
              resourceId: 'sequentialthinking',
              resourceType: 'server',
              mandatory: false,
              enforcement: 'ON_DEMAND',
              directive: 'Optional child.',
              source: 'configured',
              available: false,
            },
          ],
        });
      },
      async bootstrapMandatoryMcpServers() {
        return ok({ ready: true, servers: [] });
      },
    } as typeof services.extensions;
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      structuredContent: { ready: true },
    });
  });

  it('fails workspace bootstrap when required external MCP servers are unavailable', async () => {
    const { services } = createHarnessServices();
    services.extensions = {
      ...services.extensions,
      async bootstrapMandatoryMcpServers() {
        return ok({ ready: false, servers: [{ name: 'external-required', required: true, connected: false, pinned: false, tools: [], requiredTools: [], error: 'offline' }] });
      },
    } as typeof services.extensions;
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('external-required') } },
    });
  });

  it('fails workspace bootstrap when required native capabilities are unavailable', async () => {
    const { services } = createHarnessServices();
    services.extensions = {
      ...services.extensions,
      async runtimePolicySnapshot() {
        return ok({ ready: false, policies: [
          { priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resolvedResourceId: 'agents-skills/ask-matt', resourceType: 'skill', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true },
          { priority: 'P2', id: 'code:pre-edit-context', resourceId: 'native-thai-rag', resourceType: 'capability', mandatory: true, enforcement: 'SAFETY_PRE_CHECK', directive: 'Use native Thai-RAG.', source: 'configured', available: false },
        ] });
      },
    } as typeof services.extensions;
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    await expect(registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('Required native capability') } },
    });
  });

  it('scopes native index status through active workspace', async () => {
    const { services, nativeRagCalls, nativeRagArguments } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
    });

    const result = await registry.invoke('rag_index_status', { workspaceId: 'workspace-1', jobId: 'idx_umcp_test' });
    expect(result.isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['index_status']);
    expect(nativeRagArguments[0]).toEqual({ tool: 'index_status', args: { job_id: 'idx_umcp_test', workspace_id: 'workspace-1' } });
  });

  it('maps working-memory categories to canonical Thai-RAG event types', async () => {
    const { services, nativeRagCalls, nativeRagArguments } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    for (const entityType of ['decision', 'requirement', 'constraint', 'preference', 'milestone', 'handoff', 'root_cause_fix', 'explicit_remember']) {
      expect((await registry.invoke('working_memory_record', { workspaceId: 'workspace-1', name: entityType, entityType, observations: ['value'] })).isError).not.toBe(true);
    }
    expect((await registry.invoke('working_memory_record', { workspaceId: 'workspace-1', name: 'default', observations: ['value'] })).isError).not.toBe(true);
    const rejected = await registry.invoke('working_memory_record', { workspaceId: 'workspace-1', name: 'invalid', entityType: 'hypothesis', observations: ['value'] });

    expect(rejected).toMatchObject({ isError: true, structuredContent: { error: { code: 'INVALID_INPUT', details: { reason: 'unsupported-event-type', entityType: 'hypothesis' } } } });
    expect(nativeRagCalls).toHaveLength(9);
    expect(nativeRagArguments.map(({ args }) => args.event_type)).toEqual([
      'decision', 'requirement', 'constraint', 'preference', 'milestone', 'handoff', 'root_cause_fix', 'explicit_remember', 'explicit_remember',
    ]);
    expect(nativeRagArguments[0]?.args).toMatchObject({
      workspace_id: 'workspace-1',
      event_type: 'decision',
      content: '[decision] decision\n- value',
    });
  });

  it('exposes curated native working-memory tools after bootstrap', async () => {
    const { services, nativeRagCalls } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'workspace-1', rootPath: '/tmp/workspace-1' }),
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    const searched = await registry.invoke('working_memory_search', { workspaceId: 'workspace-1', query: 'current task' });
    expect(searched.isError).not.toBe(true);
    const recorded = await registry.invoke('working_memory_record', {
      workspaceId: 'workspace-1',
      name: 'goal:workspace-1',
      observations: ['Implemented harness bootstrap'],
    });
    expect(recorded.isError).not.toBe(true);
    expect(nativeRagCalls).toEqual(['recall', 'record_event']);
  });

  it('re-bootstraps and re-runs pre-edit checks when AGENTS.md changes', async () => {
    const { services, setAgentsMd, writes, childCalls, nativeRagCalls, bootstrapEvents } = createHarnessServices();
    const registry = new ToolRegistry(services, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    expect((await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const before = true;\n',
    })).isError).not.toBe(true);
    setAgentsMd('# Rules\nChanged policy.\n');

    const changed = await registry.invoke('write_file', {
      workspaceId: 'workspace-1', path: 'src/app.ts', content: 'export const changed = true;\n',
    });
    expect(changed.isError).not.toBe(true);
    expect(writes).toEqual(['src/app.ts', 'src/app.ts']);
    expect(childCalls).toEqual([]);
    expect(nativeRagCalls).toEqual(['pre_edit_context', 'pre_edit_context']);
    expect(bootstrapEvents.filter((entry) => entry === 'mandatory_mcp')).toHaveLength(2);
  });
});

describe('pre-edit readiness gate (#346 U10)', () => {
  it('refuses to authorize when the provider reports degraded evidence', async () => {
    const { services, setThaiRagPreEditPayload } = createHarnessServices();
    setThaiRagPreEditPayload({
      status: 'degraded',
      can_proceed: false,
      evidence_state: 'code_index_unknown',
      evidence: { code_index: 'unknown', storage: 'available', cpg: 'available' },
    });
    const registry = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'readiness-gate-session',
      activeWorkspaceScopeProvider,
    });

    expect((await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' })).isError).not.toBe(true);
    await expect(registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/gated.ts',
    })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('evidence') } },
    });
  });

  async function prepareWithPayload(
    payload: Record<string, unknown> | undefined,
    filePath: string,
    arrange?: (fixture: ReturnType<typeof createHarnessServices>) => void,
  ): Promise<{
    result: Awaited<ReturnType<ToolRegistry['invoke']>>;
    nativeRagArguments: Array<{ tool: string; args: Readonly<Record<string, unknown>> }>;
    structuralEvidenceCalls: CodeFileEvidenceInput[];
  }> {
    const fixture = createHarnessServices();
    fixture.setThaiRagPreEditPayload(payload);
    arrange?.(fixture);
    const registry = new ToolRegistry(fixture.services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'readiness-gate-session',
      activeWorkspaceScopeProvider,
    });
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });
    const result = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath });
    return { result, nativeRagArguments: fixture.nativeRagArguments, structuralEvidenceCalls: fixture.structuralEvidenceCalls };
  }

  it('refuses a transport-ready verdict that does not prove target freshness', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      target_sha256: 'b'.repeat(64),
    }, 'src/stale.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('evidence_fresh') } },
    });
  });

  it('refuses a ready verdict that does not name the analyzed target', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
    }, 'src/unnamed.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('target') } },
    });
  });

  it('refuses a ready verdict with a malformed target identity', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: 'not-a-digest',
    }, 'src/malformed.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', message: expect.stringContaining('target') } },
    });
  });

  it('authorizes a ready verdict that proves freshness for a named target', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('bound content'),
    }, 'src/bound.ts', (fixture) => fixture.setFileContent('src/bound.ts', 'bound content'));

    expect(result.isError).not.toBe(true);
  });

  it('refuses a ready verdict whose identity no longer matches the target content', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('the content the provider analyzed'),
    }, 'src/stale-target.ts', (fixture) => fixture.setFileContent('src/stale-target.ts', 'what the target holds now'));

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('stale'),
        details: { reason: 'pre-edit-target-stale' },
      } },
    });
  });

  it('refuses a ready verdict when the admitted target cannot be read', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('unreadable content'),
    }, 'src/gone.ts', (fixture) => fixture.setFileMissing('src/gone.ts'));

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('cannot be read'),
        details: { reason: 'pre-edit-target-unreadable' },
      } },
    });
  });

  it('refuses an absolute target outside the active workspace root', async () => {
    const { result, nativeRagArguments } = await prepareWithPayload(undefined, '/tmp/other/outside.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('outside the active workspace'),
        details: { reason: 'target-outside-workspace' },
      } },
    });
    expect(nativeRagArguments).toEqual([]);
  });

  it('refuses a relative target that escapes the active workspace root', async () => {
    const { result, nativeRagArguments } = await prepareWithPayload(undefined, '../../etc/passwd');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('outside the active workspace'),
        details: { reason: 'target-outside-workspace' },
      } },
    });
    expect(nativeRagArguments).toEqual([]);
  });

  it('normalizes an absolute target inside the active workspace before asking the provider', async () => {
    const { result, nativeRagArguments } = await prepareWithPayload(undefined, '/tmp/workspace-1/src/inside.ts');

    expect(result.isError).not.toBe(true);
    expect(nativeRagArguments).toEqual([
      { tool: 'pre_edit_context', args: { file_path: 'src/inside.ts', workspace_id: 'workspace-1' } },
    ]);
  });

  it('accepts an absolute target spelled with the canonical real root', async () => {
    const fixture = createHarnessServices();
    fixture.setThaiRagPreEditPayload(undefined);
    const registry = new ToolRegistry(fixture.services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'readiness-gate-session',
      activeWorkspaceScopeProvider: async (): Promise<WorkspaceScope> => ({
        workspaceId: 'workspace-1',
        rootPath: '/tmp/workspace-1',
        realRootPath: '/mnt/workspace-1',
      }),
    });
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });
    const result = await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: '/mnt/workspace-1/src/inside.ts',
    });

    expect(result.isError).not.toBe(true);
    expect(fixture.nativeRagArguments).toEqual([
      { tool: 'pre_edit_context', args: { file_path: 'src/inside.ts', workspace_id: 'workspace-1' } },
    ]);
  });

  it('refuses a ready verdict when the admitted source view moved while evidence was prepared', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/moved.ts\n'),
    }, 'src/moved.ts', (fixture) => fixture.setHeadOnPreEdit('b'.repeat(40)));

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('source view'),
        details: { reason: 'pre-edit-source-view-changed' },
      } },
    });
  });

  it('authorizes a ready verdict while the admitted source view stays put', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/steady.ts\n'),
    }, 'src/steady.ts');

    expect(result.isError).not.toBe(true);
  });

  it('returns a bounded exact-input preparation receipt for an authorized path', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/receipt.ts\n'),
    }, 'src/receipt.ts');

    expect(result).toMatchObject({
      structuredContent: {
        ready: true,
        filePath: 'src/receipt.ts',
        preparationReceipt: {
          path: 'src/receipt.ts',
          workspaceId: 'workspace-1',
          targetContentHash: hashHarnessText('// src/receipt.ts\n'),
          sourceIdentity: { workspaceHead: 'a'.repeat(40), dirtyFingerprint: 'dirty-1' },
          evidenceProviderId: 'thai-rag',
          evidenceIndexGeneration: 1,
          evidenceState: 'evidence_available',
          checks: ['thai-rag/pre_edit_context'],
          preparedAt: expect.any(String),
        },
      },
    });
  });

  it('surfaces degraded per-channel evidence when refusing an unready verdict', async () => {
    const { result } = await prepareWithPayload({
      status: 'degraded',
      can_proceed: false,
      evidence_state: 'semantic_missing',
      evidence: {
        semantic: 'missing',
        channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'missing' },
      },
    }, 'src/channel-degraded.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('can_proceed'),
        details: {
          reason: 'pre-edit-evidence-not-ready',
          evidenceState: 'semantic_missing',
          evidenceSemantic: 'missing',
          evidenceChannelStates: 'lexical=ok,parent=ok,structural=ok,vector=missing',
        },
      } },
    });
  });

  it('refuses a verdict whose semantic channel is not current even when the envelope claims ready', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/degraded-channel.ts\n'),
      evidence: {
        semantic: 'degraded',
        channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'degraded' },
      },
    }, 'src/degraded-channel.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: {
        code: 'CONFLICT',
        message: expect.stringContaining('semantic'),
        details: {
          reason: 'pre-edit-evidence-not-ready',
          evidenceSemantic: 'degraded',
          evidenceChannelStates: 'lexical=ok,parent=ok,structural=ok,vector=degraded',
        },
      } },
    });
  });

  it('records per-channel evidence on the preparation receipt when the envelope carries it', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'semantic_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/channel-receipt.ts\n'),
      evidence: {
        semantic: 'available',
        channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'ok' },
      },
    }, 'src/channel-receipt.ts');

    expect(result).toMatchObject({
      structuredContent: {
        ready: true,
        filePath: 'src/channel-receipt.ts',
        preparationReceipt: {
          evidenceState: 'semantic_available',
          evidenceSemantic: 'available',
          evidenceChannels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'ok' },
        },
      },
    });
  });

  it('accepts a lexical-only code view as current evidence (issue #463)', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/lexical-only.ts\n'),
      evidence: {
        semantic: 'lexical_only',
        channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'lexical_only' },
      },
    }, 'src/lexical-only.ts');

    // Code indexing is FTS5-first: a view that never requested vectors is
    // current for the channel it claims. Only `missing`/`degraded` refuse.
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      ready: true,
      preparationReceipt: {
        evidenceState: 'evidence_available',
        evidenceSemantic: 'lexical_only',
        evidenceChannels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'lexical_only' },
      },
    });
  });

  it('keeps the receipt free of per-channel fields when the envelope does not carry them', async () => {
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/legacy-envelope.ts\n'),
    }, 'src/legacy-envelope.ts');

    expect(result.isError).not.toBe(true);
    const receipt = (result.structuredContent as Record<string, unknown>).preparationReceipt as Record<string, unknown>;
    expect('evidenceSemantic' in receipt).toBe(false);
    expect('evidenceChannels' in receipt).toBe(false);
  });

  it('degrades pre-edit structural evidence to a reason when no generation is stored', async () => {
    const { result, structuralEvidenceCalls } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/no-generation.ts\n'),
    }, 'src/no-generation.ts');

    // A workspace without a stored generation is still safe to edit: the prepare
    // succeeds and the absence is reported as a fact, not an error.
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      ready: true,
      structuralEvidence: {
        available: false,
        reason: 'no-generation',
        message: expect.stringContaining('no structural generation'),
      },
    });
    expect(structuralEvidenceCalls).toEqual([
      { workspaceId: 'workspace-1', filePath: 'src/no-generation.ts', limit: 25 },
    ]);
  });

  it('keeps preparing when the structural port throws or is absent', async () => {
    const throwing = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/throwing-port.ts\n'),
    }, 'src/throwing-port.ts', (fixture) => fixture.setStructuralEvidenceThrows());

    // A broken port is reported, never promoted into a failed prepare.
    expect(throwing.result.isError).not.toBe(true);
    expect(throwing.result.structuredContent).toMatchObject({
      ready: true,
      structuralEvidence: { available: false, reason: 'error', message: 'structural store unavailable' },
    });

    const absent = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/absent-port.ts\n'),
    }, 'src/absent-port.ts', (fixture) => fixture.setStructuralEvidencePort(false));

    expect(absent.result.isError).not.toBe(true);
    expect(absent.result.structuredContent).toMatchObject({
      ready: true,
      structuralEvidence: { available: false, reason: 'unavailable' },
    });
  });

  it('attaches the target file\'s bounded structural evidence to an authorized prepare', async () => {
    const structuralReport = (query: 'imports' | 'callees' | 'skeleton'): StructuralQueryReport => ({
      query,
      generationId: 'gen-1',
      symbols: [],
      truncated: false,
      unparsedPaths: [],
      unparsedTruncated: false,
      fileCount: 0,
      symbolCount: 0,
      unparsedCount: 0,
      languages: [],
    });
    const { result } = await prepareWithPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText('// src/with-evidence.ts\n'),
    }, 'src/with-evidence.ts', (fixture) => {
      fixture.setStructuralEvidence({
        ok: true,
        report: {
          generationId: 'gen-1',
          imports: { ...structuralReport('imports'), importsPresent: true, imports: [{ specifier: './a.js', kind: 'static', startLine: 1, resolution: 'heuristic' }] },
          callees: { ...structuralReport('callees'), calleesPresent: true, callsRecorded: true },
          skeleton: { ...structuralReport('skeleton'), skeletonPresent: true, language: 'typescript' },
        },
      });
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      ready: true,
      structuralEvidence: {
        available: true,
        generationId: 'gen-1',
        imports: { query: 'imports', importsPresent: true, imports: [{ specifier: './a.js' }] },
        callees: { query: 'callees', calleesPresent: true, callsRecorded: true },
        skeleton: { query: 'skeleton', skeletonPresent: true, language: 'typescript' },
      },
    });
  });
});

/**
 * Demand-first pre-edit submission (#346 behaviour 5, Slice A).
 *
 * When the provider refuses with a refreshable missing/stale/degraded
 * channel, the registry submits one bounded P0 scoped-delta job through the
 * #145 waiter queue (promoted to the head) and still fails closed: the path
 * is not prepared, and the CONFLICT envelope gains flat `submission*`
 * details describing what was submitted. Undemandable verdicts (malformed
 * envelopes, permanently unavailable channels) submit nothing.
 */
interface DemandContext {
  readonly deltaArgs: ReadonlyArray<Record<string, unknown>>;
  readonly deltaTraces: readonly unknown[];
  readonly settleDeltas: () => void;
  readonly setPayload: (payload: Record<string, unknown> | undefined) => void;
  readonly preEditStates: string[];
}

function createDemandFixture(
  initialPayload: Record<string, unknown> | undefined,
  options: { queueLimit?: number; cost?: number; waitTimeoutMs?: number } = { cost: 16, waitTimeoutMs: 60 },
): {
  fixture: ReturnType<typeof createHarnessServices>;
  registry: ToolRegistry;
  context: DemandContext;
} {
  const fixture = createHarnessServices();
  const deltaArgs: Array<Record<string, unknown>> = [];
  const deltaTraces: unknown[] = [];
  const preEditStates: string[] = [];
  let currentPayload = initialPayload;
  const waiters = new Array<(value: unknown) => void>();
  const thaiRag = fixture.services.thaiRag as unknown as {
    call(tool: string, args: Record<string, unknown>, signal?: unknown, budget?: unknown, trace?: unknown): Promise<unknown>;
  };
  const baseCall = thaiRag.call.bind(fixture.services.thaiRag);
  thaiRag.call = async (tool: string, args: Record<string, unknown>, _signal?: unknown, _budget?: unknown, trace?: unknown): Promise<unknown> => {
    if (tool === 'code_index') {
      deltaArgs.push(args);
      deltaTraces.push(trace);
      return new Promise((resolve) => { waiters.push(resolve); });
    }
    if (tool === 'pre_edit_context') {
      preEditStates.push(String((currentPayload as { evidence_state?: unknown } | undefined)?.evidence_state ?? 'missing'));
      if (currentPayload !== undefined) {
        return ok({ content: [{ type: 'text', text: JSON.stringify(currentPayload) }] });
      }
    }
    return await baseCall(tool, args);
  };
  const controller = new ResourceAdmissionController({
    globalCost: options.cost,
    workspaceCost: options.cost,
    sessionCost: options.cost,
    maxOperations: 4,
    resourceClassCost: { rag_indexing: options.cost },
  });
  const registry = new ToolRegistry(fixture.services, actor, {
    harnessActivationLedger: new HarnessActivationLedger(),
    sessionId: 'demand-first-session',
    activeWorkspaceScopeProvider,
    resourceAdmissionController: controller,
    ragIndexAdmissionCost: options.cost ?? 16,
    ...(options.queueLimit === undefined ? {} : { preEditDemandQueueLimit: options.queueLimit }),
    ...(options.waitTimeoutMs === undefined ? {} : { preEditDemandWaitTimeoutMs: options.waitTimeoutMs }),
  });
  const context: DemandContext = {
    deltaArgs,
    deltaTraces,
    settleDeltas: () => {
      for (const resolve of waiters.splice(0)) resolve(ok({ indexed: true }));
    },
    setPayload: (payload) => {
      currentPayload = payload;
    },
    preEditStates,
  };
  return { fixture, registry, context };
}

function errorDetails(result: { isError?: boolean; structuredContent?: unknown }): Record<string, unknown> {
  const content = result.structuredContent as { error?: { details?: Record<string, unknown> } };
  return (content.error?.details ?? {}) as Record<string, unknown>;
}

describe('demand-first pre-edit submission (Slice A)', () => {
  const demandablePayload = (): Record<string, unknown> => ({
    status: 'degraded',
    can_proceed: false,
    evidence_state: 'semantic_missing',
    evidence: {
      semantic: 'missing',
      channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'missing' },
    },
  });

  it('submits a bounded blocked delta for a refreshable channel and stays fail-closed', async () => {
    const { registry, context } = createDemandFixture(demandablePayload());
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const result = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/demand-delta.ts' });
    const details = errorDetails(result as { isError?: boolean; structuredContent?: unknown });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(details).toMatchObject({
      reason: 'pre-edit-evidence-not-ready',
      evidenceState: 'semantic_missing',
      submissionPaths: 'src/demand-delta.ts',
      submissionMaxFiles: expect.any(Number),
      submissionQueueState: expect.stringMatching(/^(admitted|queued)$/),
    });
    expect(String(details.submissionOperationId)).toMatch(/^pre-edit:workspace-1:/);

    // The demand work actually runs (bounded: target path only, capped).
    expect(context.deltaArgs.length).toBe(1);
    expect(context.deltaArgs[0]).toMatchObject({
      workspace_id: 'workspace-1',
      paths: ['src/demand-delta.ts'],
      max_files: expect.any(Number),
    });
    context.settleDeltas();
  });

  it('forwards caller trace metadata to the demand-first code_index delta', async () => {
    const { registry, context } = createDemandFixture(demandablePayload());
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });
    const traceId = 'a'.repeat(32);
    const traceparent = `00-${traceId}-${'b'.repeat(16)}-01`;

    const result = await registry.invoke('prepare_code_change', {
      workspaceId: 'workspace-1',
      filePath: 'src/traced-demand-delta.ts',
    }, { traceId, traceParent: traceparent });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(context.deltaArgs.length).toBe(1);
    expect(context.deltaTraces).toEqual([{ traceparent }]);
    context.settleDeltas();
  });

  it('submits nothing for an undemandable refusal', async () => {
    const payload = {
      status: 'degraded',
      can_proceed: false,
      evidence_state: 'semantic_missing',
      evidence: {
        semantic: 'missing',
        channels: { parent: 'unavailable', lexical: 'ok', structural: 'ok', vector: 'unavailable' },
      },
    };
    const { registry, context } = createDemandFixture(payload);
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const result = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/nondemand.ts' });
    const details = errorDetails(result as { isError?: boolean; structuredContent?: unknown });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(details).toMatchObject({ reason: 'pre-edit-evidence-not-ready', evidenceState: 'semantic_missing' });
    expect('submissionOperationId' in details).toBe(false);
    expect(context.deltaArgs.length).toBe(0);
  });

  it('coalesces a repeat request while the same delta is in flight', async () => {
    const { registry, context } = createDemandFixture(demandablePayload());
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const first = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/coalesce.ts' });
    const firstDetails = errorDetails(first as { isError?: boolean; structuredContent?: unknown });
    expect(firstDetails.submissionQueueState).toBe('admitted');
    expect(context.deltaArgs.length).toBe(1);

    const second = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/coalesce.ts' });
    const secondDetails = errorDetails(second as { isError?: boolean; structuredContent?: unknown });

    expect(secondDetails.submissionOperationId).toEqual(firstDetails.submissionOperationId);
    expect(secondDetails.submissionQueueState).toBe('coalesced');
    expect(context.deltaArgs.length).toBe(1); // one bounded delta, not one per attempt
    context.settleDeltas();
  });

  it('refuses a submission once the demand queue is full and stays fail-closed', async () => {
    const { registry, context } = createDemandFixture(demandablePayload(), { queueLimit: 1, cost: 1 });
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const first = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/full-a.ts' });
    const firstDetails = errorDetails(first as { isError?: boolean; structuredContent?: unknown });
    expect(firstDetails.submissionQueueState).toBe('admitted');
    expect(context.deltaArgs.length).toBe(1);

    const second = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/full-b.ts' });
    const secondDetails = errorDetails(second as { isError?: boolean; structuredContent?: unknown });
    expect(secondDetails.submissionQueueState).toBe('queued');

    const third = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/full-c.ts' });
    const thirdDetails = errorDetails(third as { isError?: boolean; structuredContent?: unknown });
    expect(thirdDetails.submissionQueueState).toBe('rejected');
    expect(thirdDetails.reason).toBe('pre-edit-evidence-not-ready');

    expect(context.deltaArgs.length).toBe(1);
    context.settleDeltas();
  });
});

describe('demand-first wait + re-check (Slice B)', () => {
  const notReadyPayload = (): Record<string, unknown> => ({
    status: 'degraded',
    can_proceed: false,
    evidence_state: 'semantic_missing',
    evidence: {
      semantic: 'missing',
      channels: { parent: 'ok', lexical: 'ok', structural: 'ok', vector: 'missing' },
    },
  });

  const READY_TARGET = 'bound content';

  it('waits for the target delta, re-checks, and authorizes when evidence becomes ready', async () => {
    const { fixture, registry, context } = createDemandFixture(notReadyPayload(), { cost: 16, waitTimeoutMs: 400 });
    fixture.setFileContent('src/demand-wait.ts', READY_TARGET);
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const first = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/demand-wait.ts' });
    expect((first as { isError?: boolean }).isError).toBe(true);
    expect(context.deltaArgs.length).toBe(1);

    // A later prepare for the SAME target waits bounded for only that target's
    // own delta, then re-reads evidence once and re-checks (D2).
    const pending = registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/demand-wait.ts' });
    await new Promise((resolve) => setImmediate(resolve)); // its probe must see the degraded verdict first
    context.setPayload({
      status: 'ok',
      can_proceed: true,
      evidence_state: 'evidence_available',
      evidence_fresh: true,
      target_sha256: hashHarnessText(READY_TARGET),
    });
    context.settleDeltas();
    const second = await pending;

    expect((second as { isError?: boolean }).isError).not.toBe(true);
    const body = (second as { structuredContent?: { ready?: boolean; preparationReceipt?: { evidenceState?: string } } }).structuredContent ?? {};
    expect(body.ready).toBe(true);
    expect(body.preparationReceipt?.evidenceState).toBe('evidence_available');
    // Proof of the wait→re-check chain: probe, degraded probe, ready re-check.
    expect(context.preEditStates).toEqual(['semantic_missing', 'semantic_missing', 'evidence_available']);
    expect(context.deltaArgs.length).toBe(1); // the success path submits nothing extra
  });

  it('fails closed with the bounded-wait outcome recorded when the delta does not settle', async () => {
    const { registry, context } = createDemandFixture(notReadyPayload(), { cost: 16, waitTimeoutMs: 50 });
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    const first = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/wait-timeout.ts' });
    const firstDetails = errorDetails(first as { isError?: boolean; structuredContent?: unknown });
    expect(firstDetails.submissionQueueState).toBe('admitted');
    expect(context.deltaArgs.length).toBe(1);

    const second = await registry.invoke('prepare_code_change', { workspaceId: 'workspace-1', filePath: 'src/wait-timeout.ts' });
    const details = errorDetails(second as { isError?: boolean; structuredContent?: unknown });

    expect((second as { isError?: boolean }).isError).toBe(true);
    expect(details).toMatchObject({
      reason: 'pre-edit-evidence-not-ready',
      submissionOperationId: firstDetails.submissionOperationId,
      submissionQueueState: 'coalesced',
      submissionWaitOutcome: 'timeout',
    });
    expect(context.deltaArgs.length).toBe(1); // no duplicate delta piled on timeout
    context.settleDeltas();
  });
});



describe('prepare_code_change active scope resolution (#428)', () => {
  const primaryScope: WorkspaceScope = { workspaceId: 'workspace-1', rootPath: '/tmp/workspace-1' };

  async function prepareWithScopeWiring(
    wiring: {
      activeWorkspaceScopesProvider?: () => readonly WorkspaceScope[] | Promise<readonly WorkspaceScope[]>;
      activeWorkspaceScopeUnavailableProvider?: () => WorkspaceScopeUnavailable | null | Promise<WorkspaceScopeUnavailable | null>;
      workspaceId?: string;
    },
    filePath: string,
    arrange?: (fixture: ReturnType<typeof createHarnessServices>) => void,
  ): Promise<{
    result: Awaited<ReturnType<ToolRegistry['invoke']>>;
    nativeRagArguments: Array<{ tool: string; args: Readonly<Record<string, unknown>> }>;
  }> {
    const { workspaceId = 'workspace-1', ...providers } = wiring;
    const fixture = createHarnessServices();
    arrange?.(fixture);
    const registry = new ToolRegistry(fixture.services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      sessionId: 'scope-wiring-session',
      ...providers,
    });
    await registry.invoke('workspace_bootstrap', { workspaceId });
    const result = await registry.invoke('prepare_code_change', { workspaceId, filePath });
    return { result, nativeRagArguments: fixture.nativeRagArguments };
  }

  it('normalizes an absolute target inside the primary scope when only the plural provider is wired', async () => {
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope] },
      '/tmp/workspace-1/src/absolute.ts',
    );

    expect(result.isError).not.toBe(true);
    expect(nativeRagArguments[0]).toMatchObject({ tool: 'pre_edit_context', args: { file_path: 'src/absolute.ts' } });
  });

  it('keeps the relative form working against the same scope', async () => {
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope] },
      'src/absolute.ts',
    );

    expect(result.isError).not.toBe(true);
    expect(nativeRagArguments[0]).toMatchObject({ args: { file_path: 'src/absolute.ts' } });
  });

  it('normalizes an absolute target against a secondary active project (#430)', async () => {
    const secondaryScope: WorkspaceScope = { workspaceId: 'workspace-2', rootPath: '/tmp/workspace-2' };
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope, secondaryScope], workspaceId: 'workspace-2' },
      '/tmp/workspace-2/src/secondary.ts',
    );

    expect(result.isError).not.toBe(true);
    expect(nativeRagArguments[0]).toMatchObject({ tool: 'pre_edit_context', args: { file_path: 'src/secondary.ts' } });
  });

  it('keeps the relative form of a secondary active project target unchanged (#430)', async () => {
    const secondaryScope: WorkspaceScope = { workspaceId: 'workspace-2', rootPath: '/tmp/workspace-2' };
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope, secondaryScope], workspaceId: 'workspace-2' },
      'src/secondary.ts',
    );

    expect(result.isError).not.toBe(true);
    expect(nativeRagArguments[0]).toMatchObject({ args: { file_path: 'src/secondary.ts' } });
  });

  it('still refuses an absolute target outside the secondary active project root (#430)', async () => {
    const secondaryScope: WorkspaceScope = { workspaceId: 'workspace-2', rootPath: '/tmp/workspace-2' };
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope, secondaryScope], workspaceId: 'workspace-2' },
      '/tmp/elsewhere/src/primary.ts',
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { reason: 'target-outside-workspace' } } },
    });
    expect(nativeRagArguments).toEqual([]);
  });

  it('fails closed instead of falling back to the primary root for a workspace outside the active set (#430)', async () => {
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      {
        activeWorkspaceScopesProvider: async () => [primaryScope],
        workspaceId: 'goal-worktree-1',
      },
      '/tmp/goal-worktree-1/src/worktree.ts',
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          details: { reason: 'target-path-unresolvable', scopeReason: 'workspace-not-active' },
          message: expect.stringContaining('the requested workspace (goal-worktree-1) is not an active project'),
        },
      },
    });
    expect(nativeRagArguments).toEqual([]);
  });

  it('refuses an absolute target that escapes the primary scope', async () => {
    const { result, nativeRagArguments } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope] },
      '/tmp/elsewhere/src/absolute.ts',
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { reason: 'target-outside-workspace' } } },
    });
    expect(nativeRagArguments).toEqual([]);
  });

  it('refuses a relative target that escapes the primary scope', async () => {
    const { result } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope] },
      '../outside.ts',
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'CONFLICT', details: { reason: 'target-outside-workspace' } } },
    });
  });

  it.each([
    [{ reason: 'no-active-selection' } as WorkspaceScopeUnavailable, 'no active project workspace is selected', 'workspace-1'],
    [{ reason: 'workspace-row-missing', workspaceId: 'workspace-9' } as WorkspaceScopeUnavailable, 'the selected workspace (workspace-9) no longer exists', 'workspace-9'],
    [{ reason: 'workspace-archived', workspaceId: 'workspace-9' } as WorkspaceScopeUnavailable, 'the selected workspace (workspace-9) is archived', 'workspace-9'],
  ])('names the real cause when no scope exists: %o', async (unavailable, detail, workspaceId) => {
    const { result } = await prepareWithScopeWiring({
      activeWorkspaceScopesProvider: async () => [],
      activeWorkspaceScopeUnavailableProvider: async () => unavailable,
      workspaceId,
    }, '/tmp/anywhere/src/absolute.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          details: { reason: 'target-path-unresolvable', scopeReason: unavailable.reason },
          message: expect.stringContaining(detail),
        },
      },
    });
  });

  it('does not reuse a host reason that describes a different workspace (#430)', async () => {
    const { result } = await prepareWithScopeWiring({
      activeWorkspaceScopesProvider: async () => [],
      activeWorkspaceScopeUnavailableProvider: async () => ({ reason: 'workspace-archived', workspaceId: 'workspace-1' }),
      workspaceId: 'workspace-9',
    }, '/tmp/workspace-9/src/absolute.ts');

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'CONFLICT',
          details: { reason: 'target-path-unresolvable', scopeReason: 'workspace-not-active' },
          message: expect.stringContaining('the requested workspace (workspace-9) is not an active project'),
        },
      },
    });
  });

  it('names a documentation target when the code index cannot cover it', async () => {
    const { result } = await prepareWithScopeWiring(
      { activeWorkspaceScopesProvider: async () => [primaryScope] },
      'README.md',
      (fixture) => fixture.setThaiRagPreEditPayload({
        status: 'degraded',
        can_proceed: false,
        evidence_state: 'code_index_missing',
        evidence: { storage: 'available', code_index: 'missing', cpg: 'available' },
      }),
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          details: { targetKind: 'documentation', evidenceState: 'code_index_missing' },
          message: expect.stringContaining('documentation target'),
        },
      },
    });
  });

  it('keeps the generic message when the host cannot name a cause', async () => {
    const { result } = await prepareWithScopeWiring(
      {},
      '/tmp/workspace-1/src/absolute.ts',
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          details: { reason: 'target-path-unresolvable' },
          message: expect.stringContaining('Absolute target does not resolve against an active workspace'),
        },
      },
    });
    expect(result.structuredContent).not.toMatchObject({
      error: { details: { scopeReason: expect.anything() } },
    });
  });
});

describe('workspace_bootstrap journal resume (#170)', () => {
  it('carries the bounded resume snapshot, and omits it when the runtime has no journal', async () => {
    const { services } = createHarnessServices();
    const requests: Array<{ readonly workspaceId: string; readonly window?: 'oldest' | 'newest'; readonly afterSequence?: number; readonly limit?: number }> = [];
    const snapshot: WorkspaceResumeSnapshot = {
      workspaceId: 'workspace-1',
      generatedAt: '2026-11-18T00:00:00.000Z',
      cursor: 7,
      truncated: true,
      olderCursor: 7,
      events: [{
        sequence: 7,
        operationKind: 'shell',
        toolName: 'shell',
        phase: 'completed',
        status: 'completed',
        resultCode: 'ok',
        summary: 'typecheck passed',
        recordedAt: '2026-11-18T00:00:00.000Z',
        open: true,
      }],
      openReferences: { count: 1, latestSequence: 7 },
    };
    const registry = new ToolRegistry({
      ...services,
      workspaceResume: {
        read(request): Result<WorkspaceResumeSnapshot> {
          requests.push(request);
          return ok(snapshot);
        },
      },
    }, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });

    const bootstrapped = await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    expect(bootstrapped.isError).not.toBe(true);
    // The projection is the reader's own default, so bootstrap stays bounded no matter
    // how much journal a workspace accumulates.
    expect(requests).toEqual([{ workspaceId: 'workspace-1', window: 'newest', limit: 20 }]);
    expect(bootstrapped.structuredContent).toMatchObject({
      resume: { cursor: 7, truncated: true, openReferences: { count: 1, latestSequence: 7 } },
    });

    const withoutJournal = new ToolRegistry(services, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
    });
    const bare = await withoutJournal.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    expect(bare.isError).not.toBe(true);
    // No journal means no claim: an absent field is not "nothing happened here".
    expect(bare.structuredContent).not.toHaveProperty('resume');

    const emptySnapshot: WorkspaceResumeSnapshot = {
      workspaceId: 'workspace-1',
      generatedAt: '2026-11-18T00:00:00.000Z',
      cursor: 0,
      truncated: false,
      events: [],
      openReferences: { count: 0, latestSequence: null },
    };
    const withEmptyJournal = new ToolRegistry({
      ...services,
      workspaceResume: { read: async (): Promise<Result<WorkspaceResumeSnapshot>> => ok(emptySnapshot) },
    }, actor, { harnessActivationLedger: new HarnessActivationLedger(), activeWorkspaceScopeProvider });
    const quiet = await withEmptyJournal.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

    // An empty journal is an answer; `null` is the failure. Collapsing the two would
    // make "nothing has happened here yet" indistinguishable from "could not read".
    expect(quiet.structuredContent).toMatchObject({
      resume: { cursor: 0, truncated: false, events: [], openReferences: { count: 0, latestSequence: null } },
    });
  });

  it('reports an unreadable journal as null instead of failing the bootstrap', async () => {
    const { services } = createHarnessServices();
    const registries = [
      // The reader refuses; the message is redacted at the sink, like the throwing branch.
      { ...services, workspaceResume: { read: async (): Promise<Result<WorkspaceResumeSnapshot>> => err(appError('INTERNAL_ERROR', 'journal unavailable for sk-live-refusal-secret')) } },
      // The store throws rather than returning a `Result`, which is what really happens.
      { ...services, workspaceResume: { read: async (): Promise<Result<WorkspaceResumeSnapshot>> => { throw new Error('journal unavailable'); } } },
    ];

    const diagnostics: Array<{ readonly name: string; readonly message: string }> = [];
    for (const withJournal of registries) {
      const registry = new ToolRegistry(withJournal, actor, {
        harnessActivationLedger: new HarnessActivationLedger(),
        activeWorkspaceScopeProvider,
        diagnostic: (event): void => {
          diagnostics.push(event);
        },
      });
      const bootstrapped = await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });

      // The harness was already marked bootstrapped by this point, so reporting a
      // failure here would tell the client the opposite of the recorded state.
      expect(bootstrapped.isError).not.toBe(true);
      expect(bootstrapped.structuredContent).toMatchObject({ ready: true, resume: null });
    }
    // Degrading silently would leave a broken journal invisible to whoever operates it.
    expect(diagnostics.map((event) => event.name)).toEqual(['WorkspaceResumeUnavailable', 'Error']);
    expect(diagnostics.every((event) => event.message.includes('journal unavailable'))).toBe(true);
    // Both failure branches meet the sink's redaction guarantee, not only the throwing one.
    expect(diagnostics.every((event) => !event.message.includes('sk-live-refusal-secret'))).toBe(true);
  });

  it('carries the registry diagnostic sink into session_handoff and reports a refused journal there', async () => {
    const { services } = createHarnessServices();
    const diagnostics: Array<{ readonly name: string; readonly message: string }> = [];
    // Reaches the tool the way a client does: through the registry, which owns the sink.
    // A hand-built `McpToolContext` in a unit test injects its own, so only this path
    // proves the carrier line in the context literal actually passes the sink through.
    const registry = new ToolRegistry({
      ...services,
      workspaceResume: { read: async (): Promise<Result<WorkspaceResumeSnapshot>> => err(appError('INTERNAL_ERROR', 'journal unavailable for sk-handoff-registry-secret')) },
    }, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
      diagnostic: (event): void => {
        diagnostics.push(event);
      },
    });

    // The harness gate is real: mark the workspace bootstrapped the way a client would.
    await registry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });
    diagnostics.length = 0;
    const handoff = await registry.invoke('session_handoff', { workspaceId: 'workspace-1' });

    // The refusal degrades the journal field, it does not fail the handoff.
    expect(handoff.isError).not.toBe(true);
    expect(handoff.structuredContent).toMatchObject({ workspace_journal: null });
    expect(diagnostics.map((event) => event.name)).toEqual(['WorkspaceHandoffJournalUnavailable']);
    expect(diagnostics[0]?.message).toContain('journal unavailable');
    expect(diagnostics[0]?.message).not.toContain('sk-handoff-registry-secret');

    // A logger that throws must not turn the degraded read into a failed handoff.
    const throwingRegistry = new ToolRegistry({
      ...services,
      workspaceResume: { read: async (): Promise<Result<WorkspaceResumeSnapshot>> => err(appError('INTERNAL_ERROR', 'journal unavailable')) },
    }, actor, {
      harnessActivationLedger: new HarnessActivationLedger(),
      activeWorkspaceScopeProvider,
      diagnostic: (): void => {
        throw new Error('sink is down');
      },
    });
    await throwingRegistry.invoke('workspace_bootstrap', { workspaceId: 'workspace-1' });
    const survived = await throwingRegistry.invoke('session_handoff', { workspaceId: 'workspace-1' });

    expect(survived.isError).not.toBe(true);
    expect(survived.structuredContent).toMatchObject({ workspace_journal: null });
  });
});
