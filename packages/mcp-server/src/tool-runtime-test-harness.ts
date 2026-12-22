import { ContextBroker, ok, type Result } from '@unified-mpc/domain';
import { ContextBrokerService, type GoalWorktreeClassificationReport, type WorkspaceResumeRequest, type WorkspaceResumeSnapshot } from '@unified-mpc/application';
import { hashHarnessText } from './harness-runtime.js';
import type { McpApplicationServices } from './tools/tool-types.js';

type ServiceResolver = (method: string, args: readonly unknown[]) => unknown;

function serviceProxy(group: string, calls: string[], resolve: ServiceResolver): object {
  return new Proxy<Record<string, unknown>>({}, {
    get(_target, property) {
      return async (...args: unknown[]) => {
        const method = String(property);
        calls.push(`${group}.${method}`);
        return ok(resolve(method, args));
      };
    },
  });
}

/**
 * One content source for the file service and the pre-edit provider fixture: the
 * provider names the target content it analysed, so both stubs must agree or the
 * readiness gate correctly refuses the admission.
 */
function fixtureFileContent(filePath: string, startLine = 1): string {
  const paged = filePath === 'paged.txt';
  return filePath === '.unified-mpc/project-profile.json'
    ? '{"language":"typescript"}\n'
    : filePath === 'package.json'
      ? '{"packageManager":"pnpm@10.15.0","scripts":{"benchmark":"vitest bench"}}\n'
      : filePath.toLowerCase().endsWith('skill.md')
        ? '---\nname: smoke-skill\ndescription: Smoke skill\n---\n\n# Smoke\n'
        : paged && startLine === 1 ? 'one\ntwo' : paged ? 'two' : 'export const smoke = true;\n';
}

/**
 * Fixture classifier for destructive worktree removal: it reports exactly the
 * given paths as clean and leaves every other path unclassified.
 */
export function cleanGoalWorktreeClassifier(
  worktreePaths: readonly string[],
  owner: string,
): NonNullable<McpApplicationServices['goalWorktrees']> {
  return {
    async classify(): Promise<Result<GoalWorktreeClassificationReport>> {
      const entries = worktreePaths.map((worktreePath) => ({
        worktreePath,
        ref: 'main',
        owner,
        disposition: 'safe_to_clean' as const,
        blockers: [],
        blockerDetails: [],
      }));
      return ok({
        integrationBase: 'origin/main',
        entries,
        safeToCleanCount: entries.length,
        keepCount: 0,
      });
    },
  };
}

export function runtimeRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function createRuntimeSuccessServices(calls: string[]): McpApplicationServices {
  const processSnapshot = {
    processId: 'process-1', executable: 'pnpm.cmd', args: ['typecheck'], cwd: 'E:\\project', state: 'exited',
    startedAt: new Date(0).toISOString(), finishedAt: new Date(1).toISOString(), exitCode: 0,
  };
  const png = { format: 'png', mime_type: 'image/png', data_base64: 'cG5n', width: 640, height: 480, origin_x: 0, origin_y: 0 };

  return {
    sandboxRuntimeOptions: {
      platform: process.platform,
      sandboxExecutable: '__unified-mpc_runtime_contract_missing_windows_sandbox__.exe',
    },
    eventLogRuntimeOptions: {
      runner: async () => ok(JSON.stringify([{
        time: '2026-09-11T00:00:00.000Z',
        provider: 'unified-mpc-test',
        id: 1,
        level: 'Information',
        message: 'fixture event',
      }])),
    },
    workspaceInfo: serviceProxy('workspaceInfo', calls, (method) => method === 'list'
      ? [{ id: 'workspace-1', rootPath: process.cwd(), realRootPath: process.cwd() }]
      : { id: 'workspace-1', rootPath: process.cwd(), realRootPath: process.cwd() }),
    workspaceSelection: serviceProxy('workspaceSelection', calls, () => ({
      primaryWorkspaceId: 'workspace-1',
      activeWorkspaceIds: ['workspace-1'],
    })),
    goalRunWorkspace: {
      async resolveRunWorkspace() { calls.push('goalRunWorkspace.resolveRunWorkspace'); return ok({ workspaceId: 'workspace-1' }); },
      async admitRunWorkspace() { calls.push('goalRunWorkspace.admitRunWorkspace'); return ok({ admissionGeneration: 1 }); },
      async recoverRunWorkspace() { calls.push('goalRunWorkspace.recoverRunWorkspace'); return ok({ admissionGeneration: 1 }); },
      async rebaseRunWorkspace() {
        calls.push('goalRunWorkspace.rebaseRunWorkspace');
        return ok({
          status: 'REBASED' as const,
          operationId: 'rebase-1',
          oldHead: 'a'.repeat(40),
          newHead: 'b'.repeat(40),
          oldBaseSha: 'c'.repeat(40),
          newBaseSha: 'd'.repeat(40),
          checkpointId: 'checkpoint-1',
          recoveryRef: 'refs/unified-mpc/recovery/rebase/rebase-1',
        });
      },
    },
    goalWorktrees: serviceProxy('goalWorktrees', calls, () => ({
      integrationBase: 'origin/main',
      entries: [{
        worktreePath: '.worktrees/runtime-contract',
        ref: 'HEAD',
        owner: 'runtime-contract-test',
        disposition: 'safe_to_clean' as const,
        blockers: [],
        blockerDetails: [],
      }],
      safeToCleanCount: 1,
      keepCount: 0,
    })),
    thaiRag: {
      async health() {
        calls.push('thaiRag.health');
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
            activeJobs: [],
          },
        });
      },
      async call(tool: string, args?: Readonly<Record<string, unknown>>) {
        calls.push(`thaiRag.call:${tool}`);
        if (tool !== 'pre_edit_context') return ok({ called: true, tool });
        const target = typeof args?.file_path === 'string' ? args.file_path : 'README.md';
        return ok({
          status: 'ok',
          can_proceed: true,
          evidence_state: 'evidence_available',
          evidence_fresh: true,
          target_sha256: hashHarnessText(fixtureFileContent(target)),
          evidence: { code_index: 'available', storage: 'available', cpg: 'available' },
        });
      },
    },
    workspaceQuery: serviceProxy('workspaceQuery', calls, () => ({ entries: [] })),
    workspaceResume: {
      // Typed against the reader contract, not a copy of it: a hand-written shape here
      // would keep compiling while the real request/response moved, which is exactly
      // what the surrounding `as unknown as McpApplicationServices` cannot catch.
      read(request: WorkspaceResumeRequest): Result<WorkspaceResumeSnapshot> {
        calls.push('workspaceResume.read');
        return ok({
          workspaceId: request.workspaceId,
          generatedAt: new Date(0).toISOString(),
          cursor: request.afterSequence ?? 0,
          truncated: false,
          // A snapshot that fits in one window has no older rows to point at.
          olderCursor: null,
          events: [],
          openReferences: { count: 0, latestSequence: null },
        });
      },
    },
    projectSnapshot: serviceProxy('projectSnapshot', calls, () => ({ workspaceId: 'workspace-1', files: 1 })),
    contextBroker: ((): ContextBrokerService => {
      const snapshots = new Map<string, ContextBroker>();
      return new ContextBrokerService({
        load(workspaceId: string): ContextBroker | null {
          calls.push('contextBroker.load');
          return snapshots.get(workspaceId) ?? null;
        },
        mutate<T>(workspaceId: string, mutation: (broker: ContextBroker) => T): T {
          calls.push('contextBroker.mutate');
          const broker = snapshots.get(workspaceId) ?? new ContextBroker();
          const result = mutation(broker);
          snapshots.set(workspaceId, broker);
          return result;
        },
      });
    })(),
    project: serviceProxy('project', calls, () => ({ kind: 'node', packageManager: 'pnpm' })),
    file: serviceProxy('file', calls, (method, args) => {
      if (method === 'readFile') {
        const request = runtimeRecord(args[2]);
        const filePath = typeof request.path === 'string' ? request.path : 'README.md';
        const startLine = typeof request.startLine === 'number' ? request.startLine : 1;
        const paged = filePath === 'paged.txt';
        const content = fixtureFileContent(filePath, startLine);
        const endLine = paged ? 2 : startLine + Math.max(0, content.split(/\r?\n/).filter(Boolean).length - 1);
        return { path: filePath, content, startLine, endLine, encoding: 'utf8', mimeType: 'text/plain', byteLength: Buffer.byteLength(content) };
      }
      if (method === 'readFiles') return { files: [] };
      if (method === 'listRecoveryItems') return [];
      if (method === 'prepareExternalFileMutation') {
        const request = runtimeRecord(args[2]);
        return { sourcePaths: Array.isArray(request.sourcePaths) ? request.sourcePaths : [], targetPath: typeof request.targetPath === 'string' ? request.targetPath : 'output.tmp' };
      }
      return { executed: true };
    }),
    checkpoint: serviceProxy('checkpoint', calls, (method) => method === 'list' ? [] : { restored: true }),
    search: serviceProxy('search', calls, (method) => method === 'searchText'
      ? { matches: [{ path: 'src/smoke.ts', line: 1, text: 'smoke' }, { path: 'src/second.test.ts', line: 1, text: 'smoke' }], truncated: false }
      : { paths: ['src/smoke.ts', 'src/second.test.ts'], truncated: false }),
    workspaceIndex: serviceProxy('workspaceIndex', calls, (method) => {
      const snapshot = {
        version: 1, workspaceId: 'workspace-1', rootPath: '/repos/smoke', indexedAt: '2026-10-09T08:00:00.000Z', entries: [
          { relativePath: 'src/smoke.ts', kind: 'file', language: 'typescript', isTest: false, symbols: ['smoke'], functions: [], classes: [], interfaces: [], imports: [], exports: [] },
          { relativePath: 'src/second.test.ts', kind: 'file', language: 'typescript', isTest: true, symbols: ['second'], functions: [], classes: [], interfaces: [], imports: [], exports: [] },
        ],
      };
      // `readSnapshot` resolves the snapshot itself; `status`/`startWatch` resolve the status that
      // wraps it. A `{executed:true}` stub modelled a service result that does not exist, and it let
      // every converted reader pass with zero entries.
      if (method === 'readSnapshot') return snapshot;
      if (method === 'status' || method === 'startWatch') return { indexed: true, generation: 'gen-1', freshness: 'watching_clean', stale: false, watcher: null, snapshot };
      return { executed: true };
    }),
    git: serviceProxy('git', calls, (method) => {
      if (method === 'status') return { entries: [] };
      if (method === 'diff') return { patch: '', truncated: false };
      if (method === 'log') return { commits: [], truncated: false };
      if (method === 'observeWorkspace') return {
        repositoryIdentity: 'repo-identity',
        gitCommonDirIdentity: 'git-common-dir-identity',
        worktreeIdentity: 'worktree-identity',
        branch: 'main',
        head: 'a'.repeat(40),
        statusEntries: [],
        stagedFingerprint: 'staged-fingerprint',
        dirtyFingerprint: 'dirty-fingerprint',
      };
      return { exitCode: 0, stdout: '', stderr: '' };
    }),
    process: serviceProxy('process', calls, (method) => {
      if (method === 'list') return [];
      if (method === 'logs') return { entries: [], truncated: false };
      if (method === 'previewProjectCommand') return { executable: 'pnpm.cmd', args: ['test'], cwd: 'E:\\project' };
      if (method === 'stop') return { stopped: true };
      return processSnapshot;
    }),
    codex: serviceProxy('codex', calls, (method) => method === 'list' ? [] : { ...processSnapshot, codexTaskId: 'codex-1' }),
    agentSwarm: serviceProxy('agentSwarm', calls, (method) => {
      if (method === 'list') return { items: [] };
      if (method === 'result') return { swarmId: '00000000-0000-4000-8000-000000000001', taskId: 'inspect', state: 'completed', text: '', eof: true, outputTruncated: false };
      return { swarmId: '00000000-0000-4000-8000-000000000001', state: method === 'cancel' ? 'cancelled' : 'running', tasks: [] };
    }),
    goals: serviceProxy('goals', calls, (method) => method === 'listGoals' ? { goals: [] } : { goalId: 'goal-1', status: 'active', acquired: true, leaseToken: 'lease-token' }),
    scheduledContinuations: serviceProxy('scheduledContinuations', calls, (method) => method === 'authorizeWorkspaceMutation'
      ? { allowed: true }
      : { continuationId: 'continuation-1', status: 'scheduled', version: 1 }),
    heavyJobQueue: {
      listLive() {
        calls.push('heavyJobQueue.listLive');
        return [];
      },
      depth() {
        calls.push('heavyJobQueue.depth');
        return 0;
      },
    },
    canonicalIndexStatus: async () => {
      calls.push('canonicalIndexStatus');
      return {
        status: 'healthy',
        refs: [],
        overlays: [],
        jobs: [],
        manifestCount: 0,
        pinCount: 0,
        refCount: 0,
        overlayCount: 0,
        quarantinedCount: 0,
        activeJobCount: 0,
        danglingRefs: [],
        missingOverlayBases: [],
        orphanedPins: [],
        danglingRefCount: 0,
        missingOverlayBaseCount: 0,
        orphanedPinCount: 0,
      };
    },
    canonicalRevisionList: async () => {
      calls.push('canonicalRevisionList');
      return { revisions: [], total: 0 };
    },
    canonicalGcStatus: async () => {
      calls.push('canonicalGcStatus');
      return {
        status: 'healthy' as const,
        lease: { status: 'free' as const },
        quarantine: { total: 0, due: 0, inGrace: 0, rows: [] },
      };
    },
    ragIndexJobList: async () => {
      calls.push('ragIndexJobList');
      return { jobs: [], totalRowCount: 0, matchingRowCount: 0, legacyRowCount: 0 };
    },
    codeIntelligence: {
      async query() {
        calls.push('codeIntelligence.query');
        return {
          ok: true as const,
          report: {
            query: 'summary' as const,
            generationId: `sha256:${'0'.repeat(64)}`,
            symbols: [],
            truncated: false,
            unparsedPaths: [],
            unparsedTruncated: false,
            fileCount: 0,
            symbolCount: 0,
            unparsedCount: 0,
            languages: [],
          },
        };
      },
      async index() {
        calls.push('codeIntelligence.index');
        return {
          ok: true as const,
          value: {
            generationId: `sha256:${'0'.repeat(64)}`,
            ref: 'refs/heads/main',
            commitSha: '0'.repeat(40),
            repositoryId: 'repo:v1:0000000000000000',
            fileCount: 0,
          },
        };
      },
      async impact() {
        calls.push('codeIntelligence.impact');
        return {
          ok: true as const,
          report: {
            baseRef: 'refs/heads/main',
            headRef: 'refs/heads/main',
            changeSet: { changes: [], truncated: false },
            impact: {
              basis: 'imports-only' as const,
              targets: [],
              missingPaths: [],
              truncated: false,
              unparsedPaths: [],
              unparsedTruncated: false,
            },
          },
        };
      },
      async review() {
        calls.push('codeIntelligence.review');
        return {
          ok: true as const,
          report: {
            baseRef: 'refs/heads/main',
            headRef: 'refs/heads/main',
            changeSet: { changes: [], truncated: false },
            evidence: {
              targets: [],
              truncated: false,
              missingPaths: [],
              missingTruncated: false,
              unparsedPaths: [],
              unparsedTruncated: false,
              callsUnrecordedPaths: [],
              callsUnrecordedTruncated: false,
            },
          },
        };
      },
    },
    mergePolicy: {
      async getByRepository() {
        calls.push('mergePolicy.getByRepository');
        return {
          repository: 'soulzerox/Unified-MPC-Server',
          defaultBranch: 'main',
          verificationMode: 'local_exact_head' as const,
          requiredGates: [{ name: 'test', source: 'local_command' as const }],
          reviewPolicy: { required: true, acceptedOutcomes: ['clean_llm_review' as const] },
        };
      },
    },
    mergeVerificationRun: {
      async run(request: Parameters<NonNullable<McpApplicationServices['mergeVerificationRun']>['run']>[0]) {
        calls.push('mergeVerificationRun.run');
        return ok({
          status: 'completed' as const,
          receiptRef: `runtime-contract:${request.pullRequest}`,
          receipt: {
            repository: request.repository,
            pullRequest: request.pullRequest,
            headSha: '1'.repeat(40),
            verificationMode: request.policy.verificationMode,
            gates: [],
            review: { outcome: 'missing' as const, headSha: '1'.repeat(40) },
            createdAt: new Date(0).toISOString(),
          },
          decision: { status: 'MERGE_BLOCKED' as const, blockers: [{ code: 'receipt_missing' as const }] },
          sequence: 1,
        });
      },
    },
    mergeVerificationStatus: {
      async get(request: Parameters<NonNullable<McpApplicationServices['mergeVerificationStatus']>['get']>[0]) {
        calls.push('mergeVerificationStatus.get');
        return {
          repository: request.repository,
          pullRequest: request.pullRequest,
          ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
          attempts: [],
          receipts: [],
        };
      },
    },
    guardedMerge: {
      async dispatch(request: Parameters<NonNullable<McpApplicationServices['guardedMerge']>['dispatch']>[0]) {
        calls.push('guardedMerge.dispatch');
        return { status: 'dispatched' as const, receiptRef: request.receiptRef, subject: request.subject };
      },
    },
    mergeReconciliation: {
      async reconcile(request: Parameters<NonNullable<McpApplicationServices['mergeReconciliation']>['reconcile']>[0]) {
        calls.push('mergeReconciliation.reconcile');
        return {
          status: 'policy_breach' as const,
          record: {
            decision: { status: 'POLICY_BREACH' as const, reason: 'verification_receipt_missing' as const },
            observation: {
              repository: request.repository,
              pullRequest: request.pullRequest,
              headSha: '1'.repeat(40),
              baseBranch: request.policy.defaultBranch,
              merged: true,
              observedAt: new Date(0).toISOString(),
            },
          } as never,
        };
      },
    },
    extensions: serviceProxy('extensions', calls, (method, args) => {
      if (method === 'listSkills') return { skills: [] };
      if (method === 'runtimePolicySnapshot') return { ready: true, policies: [{
        priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resolvedResourceId: 'agents-skills/ask-matt', resourceType: 'skill',
        mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true,
      }] };
      if (method === 'readSkill') {
        const request = runtimeRecord(args[0]);
        const skillId = typeof request.skillId === 'string' ? request.skillId : 'skill-1';
        return { id: skillId, name: skillId.includes('ask-matt') ? 'ask-matt' : 'Smoke', description: 'Smoke', source: 'workspace', path: 'SKILL.md', content: skillId.includes('ask-matt') ? '# Ask Matt' : '# Smoke' };
      }
      if (method === 'listMcpServers') return { servers: [{ name: 'server-1' }] };
      if (method === 'describeMcpServer') {
        const request = runtimeRecord(args[0]);
        const server = typeof request.server === 'string' ? request.server : 'server-1';
        return {
          server,
          enabled: true,
          connected: true,
          provenance: {
            source: 'test-config',
            trustTier: 'external',
            namespace: `mcp:${server}`,
            descriptorFingerprint: 'd'.repeat(64),
            catalogFingerprint: 'e'.repeat(64),
            drift: { detected: false, reasons: [] },
          },
          tools: server === 'thai-rag-mcp'
            ? [
                { name: 'recall', qualifiedName: 'mcp:thai-rag-mcp/recall', description: 'Recall memory' },
                { name: 'remember', qualifiedName: 'mcp:thai-rag-mcp/remember', description: 'Remember memory' },
                { name: 'remember_turn', qualifiedName: 'mcp:thai-rag-mcp/remember_turn', description: 'Remember turn', inputSchema: { type: 'object', properties: { turn_id: { type: 'string' } } } },
              ]
            : [],
        };
      }
      if (method === 'listMcpResources') return { server: 'server-1', enabled: true, connected: true, resources: [{ uri: 'file:///resource.txt', name: 'resource' }] };
      if (method === 'bootstrapMandatoryMcpServers') return { ready: true, servers: [] };
      if (method === 'callMcpTool') {
        const request = runtimeRecord(args[0]);
        if (request.server === 'memory' && request.tool === 'search_nodes') return { structuredContent: { entities: [], relations: [] } };
        return { called: true };
      }
      return { called: true };
    }),
    localProviders: () => ({ pdfProvider: '__unified-mpc_missing_pdf_provider__.exe' }),
    installer: serviceProxy('installer', calls, () => ({ installed: true })),
    capabilities: {
      async execute(tool: string, input: unknown) {
        calls.push(`capabilities.${tool}`);
        const request = runtimeRecord(input);
        if (tool === 'accessibility') {
          if (request.action === 'observe') return ok({ elements: [{ element: { name: 'Save', automation_id: 'save', enabled: true, offscreen: false, bounds: { x: 20, y: 30, width: 100, height: 40 } } }] });
          if (request.action === 'find_element') return ok({ element: { name: 'Save', automation_id: 'save', bounds: { x: 20, y: 30, width: 100, height: 40 } } });
          return ok({ executed: true });
        }
        if (tool === 'vision') return ok(png);
        if (tool === 'shell' && request.operation === 'list') return ok({ tasks: [] });
        if (tool === 'office' && request.app === 'excel' && request.action === 'sheets') return ok({ sheets: ['Sheet1'] });
        if (tool === 'office' && request.app === 'excel' && request.action === 'read') return ok({ values: [['smoke']] });
        return ok({ executed: true });
      },
    } as NonNullable<McpApplicationServices['capabilities']>,
  } as unknown as McpApplicationServices;
}
