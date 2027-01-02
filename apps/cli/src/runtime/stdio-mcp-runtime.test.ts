import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteDatabase,
  SqliteGoalRepository,
  SqliteGoalRuntimeSnapshotRepository,
  SqliteSettingsRepository,
  SqliteWorkspaceRepository,
} from '@unified-mpc/storage';
import { permissionProfiles } from '@unified-mpc/permissions';
import { CAPABILITY_TASK_OWNER_METADATA_KEY } from '@unified-mpc/capabilities';
import {
  DEFAULT_EXTENSIONS_SETTINGS,
  EXTENSIONS_SETTINGS_KEY,
  EXTENSIONS_SETTINGS_SCHEMA_VERSION,
  IdeSyncService,
  POLICY_BLOCK_END,
  POLICY_BLOCK_START,
  type McpClientFactory,
  type McpClientSession,
} from '@unified-mpc/extensions';
import { USER_SETTING_KEYS, serializeToolAvailabilitySnapshot } from '@unified-mpc/shared';
import { appError, canonicalManifestId, err, ok, type ResultBudget } from '@unified-mpc/domain';
import {
  THAI_RAG_CONTRACT_FINGERPRINT,
  THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
  type ThaiRagProviderDriver,
} from '@unified-mpc/thai-rag';
import { NativeThaiRagProviderDriver } from './native-thai-rag-provider.js';
import {
  createStdioMcpRuntime,
  createWorkspaceSourceIdentityProvider,
  thaiRagProviderLaunchEnv,
} from './stdio-mcp-runtime.js';
import { sharedActivityLeaseDirectoryPath, ToolRegistry } from '@unified-mpc/mcp-server';
import {
  CanonicalManifestStore,
  CanonicalRefStore,
  GoalOverlayStore,
  repositoryIdForRemoteUrl,
  DEFAULT_VERIFICATION_HEAVY_ADMISSION_COST,
  sharedProcessResourceAdmissionController,
  tryAdmitVerificationHeavy,
} from '@unified-mpc/workspace';

const temporaryRoots: string[] = [];
const TEST_CHECKPOINT_KEY = Buffer.alloc(32, 0x46).toString('base64');

const workspace = {
  id: 'workspace-1',
  displayName: 'fixture',
  rootPath: 'E:\fixture',
  realRootPath: 'E:\fixture',
  createdAt: '2026-08-10T00:00:00.000Z',
};

async function waitUntil(predicate: () => boolean, timeoutMs: number = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for cross-process tool availability refresh');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(() => {
  process.env.UNIFIED_MPC_CHECKPOINT_KEY_BASE64 = TEST_CHECKPOINT_KEY;
});

afterEach(async () => {
  delete process.env.TUNNEL_CLIENT_PROFILE_DIR;
  delete process.env.UNIFIED_MPC_CHECKPOINT_KEY_BASE64;
  delete process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET;
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 100,
  })));
});

describe('stdio MCP runtime', () => {
  it('wires the broker-backed create and consume ports only for an absolute configured socket path', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-approval-port-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-approval-port-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'approval-port-project', displayName: 'Approval port', rootPath, realRootPath: rootPath, createdAt: '2026-10-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const previous = process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET;
    try {
      delete process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET;
      const unwired = createStdioMcpRuntime(dataPath, project);
      expect(unwired.approvalRequestCreationPort).toBeUndefined();
      expect(unwired.approvalExecutionPort).toBeUndefined();
      await unwired.close();

      process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET = path.join(dataPath, 'approvals.sock');
      const wired = createStdioMcpRuntime(dataPath, project);
      expect(wired.approvalRequestCreationPort).toBeDefined();
      expect(wired.approvalExecutionPort).toBeDefined();
      await wired.close();

      process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET = 'relative/approvals.sock';
      const ignored = createStdioMcpRuntime(dataPath, project);
      expect(ignored.approvalRequestCreationPort).toBeUndefined();
      expect(ignored.approvalExecutionPort).toBeUndefined();
      await ignored.close();
    } finally {
      if (previous === undefined) delete process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET;
      else process.env.UNIFIED_MPC_APPROVAL_BROKER_SOCKET = previous;
      db.close();
    }
  });

  it('wires the durable context broker across runtime restarts', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-context-broker-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-context-broker-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'context-broker-project', displayName: 'Context broker', rootPath, realRootPath: rootPath, createdAt: '2026-10-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    db.close();
    const first = createStdioMcpRuntime(dataPath, project);
    try {
      first.services.contextBroker?.putCapsule(project.id, {
        capsuleId: 'cap-1',
        schemaVersion: 1,
        audience: 'primary',
        projectId: project.id,
        workspaceId: project.id,
        executionGeneration: 1,
        delegationDepth: 0,
        objective: 'persist across runtime restart',
        constraints: [],
        authorityActions: ['read'],
        evidenceRefs: [],
        tokenBudget: 1_000,
      });
    } finally {
      await first.close();
    }
    const second = createStdioMcpRuntime(dataPath, project);
    try {
      expect(second.services.contextBroker?.load(project.id)?.capsules.get('cap-1')).toMatchObject({
        capsuleId: 'cap-1',
        objective: 'persist across runtime restart',
      });
    } finally {
      await second.close();
    }
  });

  it('refuses structural indexing through a symlink that escapes the registered workspace', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-index-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-index-root-'));
    const outsidePath = await mkdtemp(path.join(os.tmpdir(), 'unified-index-outside-'));
    temporaryRoots.push(dataPath, rootPath, outsidePath);
    await symlink(outsidePath, path.join(rootPath, 'escape'), 'dir');
    const project = { id: 'index-project', displayName: 'Index source', rootPath, realRootPath: rootPath, createdAt: '2026-10-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const runtime = createStdioMcpRuntime(dataPath, project);
    try {
      const index = runtime.services.codeIntelligence?.index;
      expect(index).toBeDefined();
      if (index === undefined) return;
      expect(await index({ workspaceId: project.id, path: path.join(rootPath, 'escape') })).toMatchObject({
        ok: false,
        error: { code: 'PATH_OUTSIDE_WORKSPACE' },
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('refuses a cancelled structural index before touching the checkout', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-index-cancel-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-index-cancel-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'index-cancel-project', displayName: 'Index cancel', rootPath, realRootPath: rootPath, createdAt: '2026-10-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const runtime = createStdioMcpRuntime(dataPath, project);
    try {
      const index = runtime.services.codeIntelligence?.index;
      expect(index).toBeDefined();
      if (index === undefined) return;
      // A cancellation observed at the port is refused before git is read, so it is
      // independent of the ref the checkout would resolve to.
      expect(await index({ workspaceId: project.id }, AbortSignal.abort())).toMatchObject({
        ok: false,
        error: { code: 'PROCESS_TIMEOUT', recoverable: true },
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('pins an existing unmerged feature branch HEAD when resolving a new Goal Workspace', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-pr-head-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-pr-head-source-'));
    temporaryRoots.push(dataPath, rootPath);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: rootPath, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Unified Test');
    git('config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(rootPath, 'README.md'), 'base\n');
    git('add', 'README.md');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature/unmerged-pr');
    await writeFile(path.join(rootPath, 'feature-only.txt'), 'must survive\n');
    git('add', 'feature-only.txt');
    git('commit', '-qm', 'feature-only');
    const pinnedHead = git('rev-parse', 'HEAD');
    const project = { id: 'pr-head-project', displayName: 'PR source', rootPath, realRootPath: rootPath, createdAt: '2026-10-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const runtime = createStdioMcpRuntime(dataPath, project);
    try {
      const result = await runtime.services.goalRunWorkspace?.resolveRunWorkspace(runtime.actor, {
        workspaceId: project.id, goalKey: 'feature-head-preservation',
      });
      expect(result?.ok).toBe(true);
      if (result === undefined || !result.ok) return;
      const registered = await new SqliteWorkspaceRepository(db).get(result.value.workspaceId);
      expect(registered?.baseRevision).toBe(pinnedHead);
      expect(await readFile(path.join(registered!.realRootPath, 'feature-only.txt'), 'utf8')).toBe('must survive\n');
      const acquired = await runtime.services.goals?.runGoal(runtime.actor, {
        workspaceId: registered!.id, goalKey: 'feature-head-preservation',
        objective: 'Verify admission recovery refuses a false lease proof.',
        plan: { steps: [] }, leaseSeconds: 600,
      });
      expect(acquired).toMatchObject({ ok: true, value: { acquired: true, leaseGeneration: 1 } });
      if (acquired === undefined || !acquired.ok) return;
      const invalid = await runtime.services.goalRunWorkspace?.recoverRunWorkspace(runtime.actor, {
        workspaceId: registered!.id, goalId: acquired.value.goalId,
        leaseToken: 'not-the-current-lease', leaseGeneration: acquired.value.leaseGeneration,
      });
      expect(invalid).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    } finally {
      await runtime.close();
      db.close();
    }
  });


  async function canonicalGoalFixture(
    projectId: string,
    repositoryIdOverride?: string,
    branch = 'main',
    options: { readonly strictRoots?: boolean } = {},
  ): Promise<{
    readonly dataPath: string;
    readonly rootPath: string;
    readonly canonicalRoot: string;
    readonly baseSha: string;
    readonly manifestId: string;
    readonly projectId: string;
    readonly branch: string;
    readonly db: SqliteDatabase;
    readonly runtime: ReturnType<typeof createStdioMcpRuntime>;
  }> {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-pin-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-pin-source-'));
    const originPath = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-pin-origin-'));
    temporaryRoots.push(dataPath, rootPath, originPath);
    const gitAt = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    gitAt(originPath, 'init', '-q', '--bare', '-b', branch);
    gitAt(rootPath, 'init', '-q', '-b', branch);
    gitAt(rootPath, 'config', 'user.name', 'Unified Test');
    gitAt(rootPath, 'config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(rootPath, 'README.md'), 'base\n');
    gitAt(rootPath, 'add', 'README.md');
    gitAt(rootPath, 'commit', '-qm', 'base');
    gitAt(rootPath, 'remote', 'add', 'origin', originPath);
    gitAt(rootPath, 'push', '-q', '-u', 'origin', branch);
    const baseSha = gitAt(rootPath, 'rev-parse', 'HEAD');
    const remoteRef = `refs/remotes/origin/${branch}`;
    const repositoryId = repositoryIdOverride ?? repositoryIdForRemoteUrl(originPath);
    const entries = [{ path: 'README.md', contentHash: createHash('sha256').update('base\n').digest('hex') }];
    const manifestId = canonicalManifestId({ repositoryId, revisionId: baseSha, entries });
    const project = { id: projectId, displayName: 'Canonical pin', rootPath, realRootPath: rootPath, createdAt: '2026-11-05T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const canonicalRoot = path.join(dataPath, 'canonical');
    await new CanonicalManifestStore(canonicalRoot).put({
      manifestId,
      repositoryId,
      revisionId: baseSha,
      commitSha: baseSha,
      treeOid: gitAt(rootPath, 'rev-parse', 'HEAD^{tree}'),
      targetRef: remoteRef,
      entries,
      createdAt: '2026-11-05T00:00:00.000Z',
    });
    await new CanonicalRefStore(canonicalRoot).promote(remoteRef, {
      expectedCurrent: null,
      current: null,
      target: { commitSha: baseSha, treeOid: gitAt(rootPath, 'rev-parse', 'HEAD^{tree}'), manifestId },
      targetVerified: true,
    });
    const runtime = createStdioMcpRuntime(dataPath, project, false, {
      ...(options.strictRoots === true ? { strictAllowedRoots: [await realpath(rootPath)] } : {}),
      runtimeAdmissionIdentity: {
        runtimeDeploymentId: `deploy-${projectId}`,
        runtimeGeneration: '25700000-0000-4000-8000-000000000001',
        runtimeBuildVersion: '4.61.0+257000000001',
        runtimeBuildCommit: '3'.repeat(40),
        runtimeBuildDirty: false,
        runtimeProtocolGeneration: 1,
        runtimeStartedAt: '2026-11-05T00:00:00.000Z',
      },
    });
    return { dataPath, rootPath, canonicalRoot, baseSha, manifestId, projectId, branch, db, runtime };
  }

  it('pins a Goal admitted from the live canonical commit to its base manifest', async () => {
    const fixture = await canonicalGoalFixture('canonical-pin-project');
    try {
      const result = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'canonical-pin',
      });
      expect(result?.ok).toBe(true);
      if (result === undefined || !result.ok) return;
      const overlay = await new GoalOverlayStore(fixture.canonicalRoot).read(result.value.workspaceId);
      expect(overlay).toMatchObject({
        goalWorkspaceId: result.value.workspaceId,
        baseCommitSha: fixture.baseSha,
        baseManifestId: fixture.manifestId,
      });
    } finally {
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it('forwards a bounded Goal admission trace into base and repository Git resolution (#136)', async () => {
    const fixture = await canonicalGoalFixture('canonical-pin-trace-project');
    const capture = await installFakeGitTraceCapture();
    try {
      const traceId = '9'.repeat(32);
      capture.setAmbient(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
      const result = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'canonical-pin-trace', traceId,
      });
      expect(result?.ok).toBe(true);
      const expected = new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`);
      const lines = await capture.lines();
      expect(lines.filter((line) => expected.test(line)).length).toBeGreaterThanOrEqual(2);
    } finally {
      await capture.restore();
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it('forwards bounded runtime admission and recovery trace ids into Git probes (#136)', async () => {
    const fixture = await canonicalGoalFixture('runtime-admission-trace-project');
    const capture = await installFakeGitTraceCapture();
    try {
      const resolved = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'runtime-admission-trace',
      });
      expect(resolved).toMatchObject({ ok: true });
      if (resolved === undefined || !resolved.ok) return;
      const acquired = await fixture.runtime.services.goals?.runGoal(fixture.runtime.actor, {
        workspaceId: resolved.value.workspaceId, goalKey: 'runtime-admission-trace',
        objective: 'Verify runtime admission traces.', plan: { steps: [] }, leaseSeconds: 600,
      });
      expect(acquired).toMatchObject({ ok: true, value: { acquired: true } });
      if (acquired === undefined || !acquired.ok || acquired.value.leaseExpiresAt === undefined || acquired.value.leaseToken === undefined) return;

      const admitTrace = '7'.repeat(32);
      const admitted = await fixture.runtime.services.goalRunWorkspace?.admitRunWorkspace(fixture.runtime.actor, {
        workspaceId: resolved.value.workspaceId, goalId: acquired.value.goalId,
        leaseGeneration: acquired.value.leaseGeneration, leaseExpiresAt: acquired.value.leaseExpiresAt,
        traceId: admitTrace,
      });
      expect(admitted).toMatchObject({ ok: true });

      const recoverTrace = '8'.repeat(32);
      const recovered = await fixture.runtime.services.goalRunWorkspace?.recoverRunWorkspace(fixture.runtime.actor, {
        workspaceId: resolved.value.workspaceId, goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken, leaseGeneration: acquired.value.leaseGeneration,
        traceId: recoverTrace,
      });
      expect(recovered).toMatchObject({ ok: true });

      const lines = await capture.lines();
      const expectedLine = (traceId: string): RegExp => new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`);
      expect(lines.some((line) => expectedLine(admitTrace).test(line))).toBe(true);
      expect(lines.some((line) => expectedLine(recoverTrace).test(line))).toBe(true);
    } finally {
      await capture.restore();
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it('refuses to pin a live manifest that belongs to another repository', async () => {
    const fixture = await canonicalGoalFixture(
      'canonical-pin-foreign-project',
      repositoryIdForRemoteUrl('git@github.com:someone/else.git'),
    );
    try {
      const result = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'canonical-pin-foreign',
      });
      expect(result?.ok).toBe(true);
      if (result === undefined || !result.ok) return;
      expect(await new GoalOverlayStore(fixture.canonicalRoot).read(result.value.workspaceId)).toBeNull();
    } finally {
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it('admits and pins a Goal on a master checkout without a merge policy', async () => {
    const fixture = await canonicalGoalFixture('canonical-pin-master-project', undefined, 'master');
    try {
      const result = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'canonical-pin-master',
      });
      expect(result?.ok).toBe(true);
      if (result === undefined || !result.ok) return;
      const goalWorkspace = await new SqliteWorkspaceRepository(fixture.db).get(result.value.workspaceId);
      // The fresh base fetch must resolve master, not the old hardcoded main.
      expect(goalWorkspace?.baseRevision).toBe(fixture.baseSha);
      const overlay = await new GoalOverlayStore(fixture.canonicalRoot).read(result.value.workspaceId);
      expect(overlay).toMatchObject({
        goalWorkspaceId: result.value.workspaceId,
        baseCommitSha: fixture.baseSha,
        baseManifestId: fixture.manifestId,
      });
      expect(await new CanonicalRefStore(fixture.canonicalRoot).read(`refs/remotes/origin/${fixture.branch}`))
        .toMatchObject({ commitSha: fixture.baseSha });
      expect(goalWorkspace).not.toBeNull();
      if (goalWorkspace === null) return;
      const acquired = await fixture.runtime.services.goals?.runGoal(fixture.runtime.actor, {
        workspaceId: goalWorkspace.id, goalKey: 'canonical-pin-master',
        objective: 'Verify admission on a master base.', plan: { steps: [] }, leaseSeconds: 600,
      });
      expect(acquired).toMatchObject({ ok: true, value: { acquired: true, leaseGeneration: 1 } });
      if (acquired === undefined || !acquired.ok || acquired.value.leaseExpiresAt === undefined) return;
      // Admission re-reads the moving base; it must refresh origin/master too.
      const admitted = await fixture.runtime.services.goalRunWorkspace?.admitRunWorkspace(fixture.runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseGeneration: acquired.value.leaseGeneration,
        leaseExpiresAt: acquired.value.leaseExpiresAt,
      });
      expect(admitted).toMatchObject({ ok: true, value: { admissionGeneration: 1 } });
    } finally {
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it.each([false, true])('rebases a checkpointed Goal Workspace only with the exact lease and observed admission generation (strictRoots=%s)', async (strictRoots) => {
    const fixture = await canonicalGoalFixture('guarded-rebase-project', undefined, 'main', { strictRoots });
    try {
      const resolved = await fixture.runtime.services.goalRunWorkspace?.resolveRunWorkspace(fixture.runtime.actor, {
        workspaceId: fixture.projectId, goalKey: 'guarded-rebase',
      });
      expect(resolved?.ok).toBe(true);
      if (resolved === undefined || !resolved.ok) return;
      const acquired = await fixture.runtime.services.goals?.runGoal(fixture.runtime.actor, {
        workspaceId: resolved.value.workspaceId,
        goalKey: 'guarded-rebase',
        objective: 'Verify the guarded rebase surface.',
        plan: { steps: [] },
        leaseSeconds: 600,
      });
      expect(acquired).toMatchObject({ ok: true, value: { acquired: true, leaseGeneration: 1 } });
      if (acquired === undefined || !acquired.ok || acquired.value.leaseToken === undefined) return;
      const admitted = await fixture.runtime.services.goalRunWorkspace?.admitRunWorkspace(fixture.runtime.actor, {
        workspaceId: resolved.value.workspaceId,
        goalId: acquired.value.goalId,
        leaseGeneration: acquired.value.leaseGeneration,
        leaseExpiresAt: acquired.value.leaseExpiresAt ?? '',
      });
      expect(admitted).toMatchObject({ ok: true, value: { admissionGeneration: 1 } });
      if (admitted === undefined || !admitted.ok) return;

      const request = {
        workspaceId: resolved.value.workspaceId,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        expectedAdmissionGeneration: admitted.value.admissionGeneration,
      };
      const beforeCheckpoint = await fixture.runtime.services.goalRunWorkspace?.rebaseRunWorkspace(fixture.runtime.actor, request);
      expect(beforeCheckpoint).toMatchObject({
        ok: true, value: { status: 'RECOVERY_REQUIRED', reason: 'durable_checkpoint_missing' },
      });

      const checkpointed = await fixture.runtime.services.goals?.checkpointGoal(fixture.runtime.actor, {
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        expectedRevision: acquired.value.revision,
        currentPhase: 'guarded-rebase',
        summary: 'Checkpoint before the base advances.',
        stepUpdates: [],
        nextAction: 'Rebase when the base advances.',
        blockers: [],
        evidence: [],
        activeTaskIds: [],
      });
      expect(checkpointed).toMatchObject({ ok: true });

      const rejected = await fixture.runtime.services.goalRunWorkspace?.rebaseRunWorkspace(fixture.runtime.actor, {
        ...request,
        leaseToken: 'not-the-current-lease',
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });

      const wrongGeneration = await fixture.runtime.services.goalRunWorkspace?.rebaseRunWorkspace(fixture.runtime.actor, {
        ...request,
        expectedAdmissionGeneration: request.expectedAdmissionGeneration + 1,
      });
      expect(wrongGeneration).toMatchObject({
        ok: true, value: { status: 'RECOVERY_REQUIRED', reason: 'admission_generation_mismatch' },
      });

      const gitAt = (cwd: string, ...args: string[]): string =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      await writeFile(path.join(fixture.rootPath, 'advanced.txt'), 'advance\n');
      gitAt(fixture.rootPath, 'add', 'advanced.txt');
      gitAt(fixture.rootPath, 'commit', '-qm', 'advance main');
      gitAt(fixture.rootPath, 'push', '-q', 'origin', fixture.branch);
      const advancedSha = gitAt(fixture.rootPath, 'rev-parse', 'HEAD');

      const rebased = await fixture.runtime.services.goalRunWorkspace?.rebaseRunWorkspace(fixture.runtime.actor, request);
      expect(rebased).toMatchObject({
        ok: true,
        value: {
          status: 'REBASED',
          oldBaseSha: fixture.baseSha,
          newBaseSha: advancedSha,
          newHead: advancedSha,
          canonicalAdmission: { status: 'skipped', reason: 'commit_not_live' },
        },
      });
      if (rebased === undefined || !rebased.ok || rebased.value.status !== 'REBASED') return;
      expect(rebased.value.newHead).not.toBe(rebased.value.oldHead);

      const workspaces = new SqliteWorkspaceRepository(fixture.db);
      const updated = await workspaces.get(resolved.value.workspaceId);
      expect(updated?.baseRevision).toBe(advancedSha);
      const receipt = await workspaces.getAdmissionReceipt(resolved.value.workspaceId);
      expect(receipt?.invalidatedAt).toBeDefined();

      const replay = await fixture.runtime.services.goalRunWorkspace?.rebaseRunWorkspace(fixture.runtime.actor, request);
      expect(replay).toMatchObject({
        ok: true, value: { status: 'RECOVERY_REQUIRED', reason: 'admission_receipt_invalidated' },
      });
    } finally {
      await fixture.runtime.close();
      fixture.db.close();
    }
  });

  it('admits a Goal whose repository has no origin without pinning the shared ref', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-no-origin-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-no-origin-source-'));
    temporaryRoots.push(dataPath, rootPath);
    const gitAt = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    gitAt(rootPath, 'init', '-q', '-b', 'main');
    gitAt(rootPath, 'config', 'user.name', 'Unified Test');
    gitAt(rootPath, 'config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(rootPath, 'README.md'), 'base\n');
    gitAt(rootPath, 'add', 'README.md');
    gitAt(rootPath, 'commit', '-qm', 'base');
    gitAt(rootPath, 'checkout', '-qb', 'feature/no-origin');
    const featureSha = gitAt(rootPath, 'rev-parse', 'HEAD');
    const project = { id: 'no-origin-project', displayName: 'No origin', rootPath, realRootPath: rootPath, createdAt: '2026-11-05T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const canonicalRoot = path.join(dataPath, 'canonical');
    await new CanonicalRefStore(canonicalRoot).promote('refs/remotes/origin/main', {
      expectedCurrent: null,
      current: null,
      target: { commitSha: featureSha, treeOid: gitAt(rootPath, 'rev-parse', 'HEAD^{tree}'), manifestId: 'man:v1:' + '9'.repeat(64) },
      targetVerified: true,
    });
    const runtime = createStdioMcpRuntime(dataPath, project);
    try {
      const result = await runtime.services.goalRunWorkspace?.resolveRunWorkspace(runtime.actor, {
        workspaceId: project.id, goalKey: 'no-origin',
      });
      expect(result?.ok).toBe(true);
      if (result === undefined || !result.ok) return;
      expect(result.value.canonicalAdmission).toMatchObject({
        status: 'skipped',
        reason: 'repository_unknown',
        detail: expect.stringContaining('no origin remote in '),
      });
      expect(await new GoalOverlayStore(canonicalRoot).read(result.value.workspaceId)).toBeNull();
    } finally {
      await runtime.close();
      db.close();
    }
  });


  it('recovers an exact already-staged owner delta without accepting hash drift', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-staged-recovery-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-staged-recovery-source-'));
    temporaryRoots.push(dataPath, rootPath);
    const gitAt = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    gitAt(rootPath, 'init', '-q', '-b', 'main');
    gitAt(rootPath, 'config', 'user.name', 'Unified Test');
    gitAt(rootPath, 'config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(rootPath, 'README.md'), 'base\n');
    gitAt(rootPath, 'add', 'README.md');
    gitAt(rootPath, 'commit', '-qm', 'base');
    gitAt(rootPath, 'checkout', '-qb', 'feature/staged-recovery');

    const project = { id: 'staged-recovery-project', displayName: 'staged recovery', rootPath, realRootPath: rootPath, createdAt: '2026-10-02T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const workspaces = new SqliteWorkspaceRepository(db);
    await workspaces.insert(project);
    const runtimeAdmissionIdentity = {
      runtimeDeploymentId: 'deploy-staged-recovery',
      runtimeGeneration: '19400000-0000-4000-8000-000000000001',
      runtimeBuildVersion: '4.61.0+194000000001',
      runtimeBuildCommit: '1'.repeat(40),
      runtimeBuildDirty: false,
      runtimeProtocolGeneration: 1,
      runtimeStartedAt: '2026-10-02T00:00:00.000Z',
    };
    const runtime = createStdioMcpRuntime(dataPath, project, false, { runtimeAdmissionIdentity });
    try {
      const resolved = await runtime.services.goalRunWorkspace?.resolveRunWorkspace(runtime.actor, {
        workspaceId: project.id, goalKey: 'staged-recovery-flow',
      });
      expect(resolved?.ok).toBe(true);
      if (resolved === undefined || !resolved.ok) return;
      const goalWorkspace = await workspaces.get(resolved.value.workspaceId);
      expect(goalWorkspace).not.toBeNull();
      if (goalWorkspace === null) return;

      const acquired = await runtime.services.goals?.runGoal(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalKey: 'staged-recovery-flow',
        objective: 'Recover exact staged state.',
        plan: { steps: [] },
        leaseSeconds: 600,
      });
      expect(acquired?.ok).toBe(true);
      if (acquired === undefined || !acquired.ok || acquired.value.leaseExpiresAt === undefined) return;

      const admitted = await runtime.services.goalRunWorkspace?.admitRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseGeneration: acquired.value.leaseGeneration,
        leaseExpiresAt: acquired.value.leaseExpiresAt,
      });
      expect(admitted).toMatchObject({ ok: true, value: { admissionGeneration: 1 } });
      if (admitted === undefined || !admitted.ok) return;

      const beforeStage = await workspaces.getAdmissionReceipt(goalWorkspace.id);
      expect(beforeStage).toMatchObject({ admissionGeneration: 1, dirtyState: 'clean' });
      if (beforeStage === null) return;

      // Reproduce the recovery boundary independently of the source-edit fence:
      // an admitted owner delta is already staged while the prior receipt still
      // describes the pre-stage identity.
      await writeFile(path.join(goalWorkspace.realRootPath, 'README.md'), 'base\nchanged\n');
      gitAt(goalWorkspace.realRootPath, 'add', '--', 'README.md');
      const stagedDiff = await runtime.services.git?.diff(runtime.actor, goalWorkspace.id, { staged: true, maxBytes: 1024 * 1024 });
      expect(stagedDiff?.ok).toBe(true);
      if (stagedDiff === undefined || !stagedDiff.ok) return;
      const stagedHash = createHash('sha256').update(stagedDiff.value.patch).digest('hex');

      const rejected = await runtime.services.goalRunWorkspace?.recoverRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        stagedRecovery: {
          expectedAdmissionGeneration: beforeStage.admissionGeneration,
          expectedWorkspaceHead: beforeStage.expectedWorkspaceHead,
          expectedStagedPaths: ['README.md'],
          expectedStagedDiffSha256: '0'.repeat(64),
        },
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'WORKSPACE_ADMISSION_STALE' } });

      const recovered = await runtime.services.goalRunWorkspace?.recoverRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        stagedRecovery: {
          expectedAdmissionGeneration: beforeStage.admissionGeneration,
          expectedWorkspaceHead: beforeStage.expectedWorkspaceHead,
          expectedStagedPaths: ['README.md'],
          expectedStagedDiffSha256: stagedHash,
        },
      });
      expect(recovered).toMatchObject({ ok: true, value: { admissionGeneration: 2 } });

      const afterRecovery = await workspaces.getAdmissionReceipt(goalWorkspace.id);
      expect(afterRecovery).toMatchObject({
        admissionGeneration: 2,
        expectedWorkspaceHead: beforeStage.expectedWorkspaceHead,
        dirtyState: 'dirty',
      });
      expect(afterRecovery?.stagedFingerprint).not.toBe(beforeStage.stagedFingerprint);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('recovers an exact unstaged owner delta without accepting hash drift', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-unstaged-recovery-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-unstaged-recovery-source-'));
    temporaryRoots.push(dataPath, rootPath);
    const gitAt = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    gitAt(rootPath, 'init', '-q', '-b', 'main');
    gitAt(rootPath, 'config', 'user.name', 'Unified Test');
    gitAt(rootPath, 'config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(rootPath, 'README.md'), 'base\n');
    gitAt(rootPath, 'add', 'README.md');
    gitAt(rootPath, 'commit', '-qm', 'base');
    gitAt(rootPath, 'checkout', '-qb', 'feature/unstaged-recovery');

    const project = { id: 'unstaged-recovery-project', displayName: 'unstaged recovery', rootPath, realRootPath: rootPath, createdAt: '2026-10-03T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const workspaces = new SqliteWorkspaceRepository(db);
    await workspaces.insert(project);
    const runtimeAdmissionIdentity = {
      runtimeDeploymentId: 'deploy-unstaged-recovery',
      runtimeGeneration: '20600000-0000-4000-8000-000000000001',
      runtimeBuildVersion: '4.61.0+206000000001',
      runtimeBuildCommit: '2'.repeat(40),
      runtimeBuildDirty: false,
      runtimeProtocolGeneration: 1,
      runtimeStartedAt: '2026-10-03T00:00:00.000Z',
    };
    const runtime = createStdioMcpRuntime(dataPath, project, false, { runtimeAdmissionIdentity });
    try {
      const resolved = await runtime.services.goalRunWorkspace?.resolveRunWorkspace(runtime.actor, {
        workspaceId: project.id, goalKey: 'unstaged-recovery-flow',
      });
      expect(resolved?.ok).toBe(true);
      if (resolved === undefined || !resolved.ok) return;
      const goalWorkspace = await workspaces.get(resolved.value.workspaceId);
      expect(goalWorkspace).not.toBeNull();
      if (goalWorkspace === null) return;

      const acquired = await runtime.services.goals?.runGoal(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalKey: 'unstaged-recovery-flow',
        objective: 'Recover exact unstaged state.',
        plan: { steps: [] },
        leaseSeconds: 600,
      });
      expect(acquired?.ok).toBe(true);
      if (acquired === undefined || !acquired.ok || acquired.value.leaseExpiresAt === undefined) return;

      const admitted = await runtime.services.goalRunWorkspace?.admitRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseGeneration: acquired.value.leaseGeneration,
        leaseExpiresAt: acquired.value.leaseExpiresAt,
      });
      expect(admitted).toMatchObject({ ok: true, value: { admissionGeneration: 1 } });
      if (admitted === undefined || !admitted.ok) return;

      const beforeEdit = await workspaces.getAdmissionReceipt(goalWorkspace.id);
      expect(beforeEdit).toMatchObject({ admissionGeneration: 1, dirtyState: 'clean' });
      if (beforeEdit === null) return;

      await writeFile(path.join(goalWorkspace.realRootPath, 'README.md'), 'base\nchanged\n');
      const unstagedDiff = await runtime.services.git?.diff(runtime.actor, goalWorkspace.id, { maxBytes: 1024 * 1024 });
      expect(unstagedDiff?.ok).toBe(true);
      if (unstagedDiff === undefined || !unstagedDiff.ok) return;
      const unstagedHash = createHash('sha256').update(unstagedDiff.value.patch).digest('hex');

      const recoveryPort = runtime.services.goalRunWorkspace;
      expect(recoveryPort).toBeDefined();
      if (recoveryPort === undefined) return;

      const rejected = await recoveryPort.recoverRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        unstagedRecovery: {
          expectedAdmissionGeneration: beforeEdit.admissionGeneration,
          expectedWorkspaceHead: beforeEdit.expectedWorkspaceHead,
          expectedUnstagedPaths: ['README.md'],
          expectedUnstagedDiffSha256: '0'.repeat(64),
        },
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'WORKSPACE_ADMISSION_STALE' } });

      gitAt(goalWorkspace.realRootPath, 'add', '--', 'README.md');
      const stagedInstead = await recoveryPort.recoverRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        unstagedRecovery: {
          expectedAdmissionGeneration: beforeEdit.admissionGeneration,
          expectedWorkspaceHead: beforeEdit.expectedWorkspaceHead,
          expectedUnstagedPaths: ['README.md'],
          expectedUnstagedDiffSha256: unstagedHash,
        },
      });
      expect(stagedInstead).toMatchObject({ ok: false, error: { code: 'WORKSPACE_ADMISSION_STALE' } });
      gitAt(goalWorkspace.realRootPath, 'restore', '--staged', '--', 'README.md');

      const recovered = await recoveryPort.recoverRunWorkspace(runtime.actor, {
        workspaceId: goalWorkspace.id,
        goalId: acquired.value.goalId,
        leaseToken: acquired.value.leaseToken,
        leaseGeneration: acquired.value.leaseGeneration,
        unstagedRecovery: {
          expectedAdmissionGeneration: beforeEdit.admissionGeneration,
          expectedWorkspaceHead: beforeEdit.expectedWorkspaceHead,
          expectedUnstagedPaths: ['README.md'],
          expectedUnstagedDiffSha256: unstagedHash,
        },
      });
      expect(recovered).toMatchObject({ ok: true, value: { admissionGeneration: 2 } });

      const afterRecovery = await workspaces.getAdmissionReceipt(goalWorkspace.id);
      expect(afterRecovery).toMatchObject({
        admissionGeneration: 2,
        expectedWorkspaceHead: beforeEdit.expectedWorkspaceHead,
        dirtyState: 'dirty',
        stagedFingerprint: beforeEdit.stagedFingerprint,
      });
      expect(afterRecovery?.dirtyFingerprint).not.toBe(beforeEdit.dirtyFingerprint);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('keeps runtime admission provenance attached to the parent-owned runtime', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-admission-identity-'));
    temporaryRoots.push(dataPath);
    const runtimeAdmissionIdentity = {
      runtimeDeploymentId: 'deploy-test',
      runtimeGeneration: 'f3ff1d58-d2ae-4af3-a52a-7f0b30f0f0a2',
      runtimeBuildVersion: '4.61.0+0123456789ab',
      runtimeBuildCommit: '0123456789abcdef0123456789abcdef01234567',
      runtimeBuildDirty: false,
      runtimeProtocolGeneration: 1,
      runtimeStartedAt: '2026-09-23T00:00:00.000Z',
    };
    const runtime = createStdioMcpRuntime(dataPath, workspace, false, { runtimeAdmissionIdentity });
    try {
      expect(runtime.runtimeAdmissionIdentity).toEqual(runtimeAdmissionIdentity);
    } finally {
      await runtime.close();
    }
  });

  it('propagates result budgets through the stdio Thai-RAG port', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-budget-'));
    temporaryRoots.push(dataPath);
    let observedBudget: ResultBudget | undefined;
    const driver: ThaiRagProviderDriver = {
      start: async () => ok({ workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] }),
      health: async () => ok({ workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] }),
      call: async (_tool, _args, _signal, budget) => { observedBudget = budget; return ok({ bounded: true }); },
      stop: async () => ok(undefined),
    };
    const runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver });
    try {
      await runtime.initializeThaiRag();
      const budget: ResultBudget = { maxItems: 2, maxTextBytes: 3, maxStructuredBytes: 4, maxBinaryBytes: 5, maxBase64Bytes: 6 };
      await runtime.services.thaiRag?.call('code_search', { query: 'needle' }, undefined, budget);
      expect(observedBudget).toEqual(budget);
    } finally {
      await runtime.close();
    }
  });

  it('wires runtime trace projection into Thai-RAG provider call observations', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-trace-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    const driver: ThaiRagProviderDriver = {
      start: async () => ok(healthy),
      health: async () => ok(healthy),
      call: async () => ok({ retrieved: true }),
      stop: async () => ok(undefined),
    };
    const runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver });
    try {
      await runtime.initializeThaiRag();
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const parentSpanId = '00f067aa0ba902b7';
      await runtime.services.thaiRag?.call(
        'code_search',
        { query: 'RAW_QUERY_SHOULD_NOT_LEAK' },
        undefined,
        undefined,
        { traceparent: `00-${traceId}-${parentSpanId}-01` },
      );
      const entries = runtime.traceProjection.byTraceId(traceId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        context: { traceId, parentSpanId },
        attributes: {
          'provider.observation': 'thai_rag_call',
          'provider.operation': 'code_search',
          'provider.status': 'success',
        },
      });
      expect(JSON.stringify(entries)).not.toContain('RAW_QUERY_SHOULD_NOT_LEAK');
    } finally {
      await runtime.close();
    }
  });

  it('forwards only a bounded TRACEPARENT to the Thai-RAG canonical source plan (#136)', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-rag-source-trace-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-rag-source-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const seen: Array<string | undefined> = [];
    const identitySeen: Array<string | undefined> = [];
    const capture = await installFakeGitTraceCapture();
    const toolNames = [
      'remember', 'recall', 'record_event', 'forget', 'pre_edit_context',
      'code_search', 'code_context', 'code_blast_radius', 'code_index',
      'index_status', 'health', 'version',
    ];
    const handshake = {
      provider_id: 'thai-rag',
      provider_version: '0.1.0',
      contract_version: '1.0',
      compatibility_range: { min: '1.0', max: '1.x' },
      contract_fingerprint: THAI_RAG_CONTRACT_FINGERPRINT,
      index_job_contract_version: '1.0',
      capabilities: toolNames,
      workspace_scope_model: 'explicit_workspace_id',
      state: 'ready',
      workspace_ready: true,
      embedding_index_generation: 1,
      components: {
        worker_reachable: true, sqlite_available: true, fts_available: true,
        vector_store_available: true, embedder_available: true,
        lexical_retrieval_available: true, semantic_retrieval_available: true, active_jobs: [],
      },
      embedding: {
        profile: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
        model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`,
        dimension: 768,
        preprocessing_version: '1',
      },
      generation: {
        contract: THAI_RAG_CONTRACT_FINGERPRINT,
        embedding: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
        index: '1',
        storage: 'sqlite',
      },
    };
    const success = (result: string, data?: Record<string, unknown>): Record<string, unknown> => ({
      content: [{ type: 'text', text: result }],
      structuredContent: data === undefined ? { result } : { result, data },
    });
    const clientFactory: McpClientFactory = {
      async connect(): Promise<McpClientSession> {
        return {
          listTools: async (): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> => toolNames.map((name) => ({
            name, description: name, inputSchema: { type: 'object' },
          })),
          listResources: async (): Promise<[]> => [],
          callTool: async (tool: string): Promise<unknown> => {
            if (tool === 'health' || tool === 'version') return success(tool, handshake);
            return success('ok', { status: 'ok', indexed: 0 });
          },
          close: async (): Promise<void> => undefined,
        };
      },
    };
    const driver = new NativeThaiRagProviderDriver({
      dataRoot: dataPath,
      launchConfig: { command: '/python' },
      workspacesProvider: async (): Promise<readonly { id: string; rootPath: string; realRootPath: string }[]> => [
        { id: workspaceId, rootPath, realRootPath: rootPath },
      ],
      codeIndexSourceProvider: async (_workspace, trace): Promise<null> => {
        seen.push(trace?.traceparent);
        return null;
      },
      workspaceSourceIdentityProvider: async (_workspace, trace): Promise<null> => {
        identitySeen.push(trace?.traceparent);
        return null;
      },
      clientFactory,
    });
    try {
      expect((await driver.start({
        providerRoot: path.join(dataPath, 'thai-rag'),
        ownerId: 'owner',
        providerVersion: '4.61.0',
        embeddingIndexGeneration: 1,
      })).ok).toBe(true);
      const traceId = '7'.repeat(32);
      const traceparent = `00-${traceId}-${'c'.repeat(16)}-01`;
      const ambient = `00-${'9'.repeat(32)}-${'d'.repeat(16)}-01`;
      capture.setAmbient(ambient);
      const indexed = await driver.call('code_index', {
        workspace_id: workspaceId, workspace_path: rootPath, force: false, background: false,
      }, undefined, undefined, { traceparent });
      expect(indexed.ok).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((entry) => entry === traceparent)).toBe(true);
      expect(identitySeen.length).toBeGreaterThan(0);
      expect(identitySeen.every((entry) => entry === traceparent)).toBe(true);
      const captured = await capture.lines();
      expect(captured.some((line) => new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`).test(line))).toBe(true);
      expect(captured.some((line) => line.includes('9'.repeat(32)))).toBe(false);
      expect(captured.some((line) => /^traceparent=/i.test(line))).toBe(false);

      seen.length = 0;
      const beforeMalformed = captured.length;
      const malformed = await driver.call('code_index', {
        workspace_id: workspaceId, workspace_path: rootPath, force: false, background: false,
      }, undefined, undefined, { traceparent: 'not-a-traceparent' });
      expect(malformed.ok).toBe(true);
      expect(seen.every((entry) => entry === undefined)).toBe(true);
      const afterMalformed = (await capture.lines()).slice(beforeMalformed);
      expect(afterMalformed.length).toBeGreaterThan(0);
      expect(afterMalformed.every((line) => line === 'UPPER=')).toBe(true);
    } finally {
      await capture.restore();
      await driver.stop();
    }
  });

  it('forwards only a bounded trace id from workspace source identity observation to Git (#136)', async () => {
    const traceIds: Array<string | undefined> = [];
    const provider = createWorkspaceSourceIdentityProvider({
      observeWorkspace: async (_actor, _workspaceId, options, signal, traceId) => {
        expect(options).toEqual({});
        expect(signal).toBeUndefined();
        traceIds.push(traceId);
        return ok({
          repositoryIdentity: 'repo',
          gitCommonDirIdentity: 'common',
          worktreeIdentity: 'worktree',
          branch: 'main',
          head: 'a'.repeat(40),
          statusEntries: [],
          stagedFingerprint: 'empty',
          dirtyFingerprint: 'clean',
        });
      },
    }, { clientId: 'test', clientName: 'Test' });
    const workspace = {
      id: '11111111-1111-4111-8111-111111111111',
      realRootPath: '/tmp/repo',
    };
    const traceId = 'f'.repeat(32);
    const traceparent = `00-${traceId}-${'e'.repeat(16)}-01`;
    await expect(provider(workspace, { traceparent }))
      .resolves.toMatchObject({ repositoryIdentity: 'repo', branchName: 'main', dirtyState: 'clean' });
    await expect(provider(workspace, { traceparent: 'not-a-traceparent' }))
      .resolves.toMatchObject({ repositoryIdentity: 'repo' });
    await expect(provider(workspace))
      .resolves.toMatchObject({ repositoryIdentity: 'repo' });
    expect(traceIds).toEqual([traceId, undefined, undefined]);
  });

  it('retries a transient failed Thai-RAG start after the cooldown instead of keeping it for the process lifetime', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-start-retry-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startAttempts = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => {
        startAttempts += 1;
        if (startAttempts === 1) return err(appError('CONFLICT', 'Thai-RAG provider owner is locked but not reachable: connect ENOENT', true));
        return ok(healthy);
      },
      health: async () => ok(healthy),
      call: async () => ok({ retrieval: 'worked' }),
      stop: async () => ok(undefined),
    };
    const runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver, thaiRagStartRetryMs: 20 });
    try {
      const failed = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(failed).toMatchObject({ ok: false, error: { message: expect.stringContaining('locked but not reachable') } });
      expect(startAttempts).toBe(1);
      // Still inside the retry cooldown: the failed start stays cached, no new attempt runs.
      expect(await runtime.services.thaiRag?.call('code_search', { query: 'needle' })).toMatchObject({ ok: false });
      expect(startAttempts).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const recovered = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(recovered).toMatchObject({ ok: true, value: { retrieval: 'worked' } });
      expect(startAttempts).toBe(2);
      // A settled successful start is kept for the process lifetime, like before.
      expect(await runtime.services.thaiRag?.call('code_search', { query: 'needle' })).toMatchObject({ ok: true });
      expect(startAttempts).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  it('shares one in-flight Thai-RAG start across concurrent callers', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-start-dedupe-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startCalls = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => {
        startCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return ok(healthy);
      },
      health: async () => ok(healthy),
      call: async () => ok({ once: startCalls }),
      stop: async () => ok(undefined),
    };
    const runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver });
    try {
      const [first, second] = await Promise.all([
        runtime.services.thaiRag?.call('code_search', { query: 'first' }),
        runtime.services.thaiRag?.call('code_search', { query: 'second' }),
      ]);
      expect(first).toMatchObject({ ok: true, value: { once: 1 } });
      expect(second).toMatchObject({ ok: true, value: { once: 1 } });
      expect(startCalls).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('wires UNIFIED_THAI_RAG_FORWARD_ONLY into the coordinator so the runtime follows without ever electing (#407)', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-forward-only-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startCalls = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => { startCalls += 1; return ok(healthy); },
      health: async () => ok(healthy),
      call: async () => ok({ election: 'owner' }),
      stop: async () => ok(undefined),
    };
    const previousForwardOnly = process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
    process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = '1';
    let runtime: ReturnType<typeof createStdioMcpRuntime> | undefined;
    try {
      runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver });
      // Forward-only never translates a healthy driver into an elected owner:
      // it connects to the designated owner socket and, with none around, fails
      // with the forward-only reason while the lock and driver stay untouched.
      const failed = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(failed).toMatchObject({
        ok: false,
        error: {
          code: 'CONFLICT',
          details: { reason: 'forward-host-unreachable' },
          message: expect.stringContaining('forward host is unreachable'),
        },
      });
      expect(startCalls).toBe(0);
      expect(existsSync(path.join(dataPath, 'thai-rag', 'provider.lock'))).toBe(false);
    } finally {
      if (previousForwardOnly === undefined) delete process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
      else process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = previousForwardOnly;
      await runtime?.close();
    }
  });

  it('treats UNIFIED_THAI_RAG_FORWARD_ONLY=0 as the default election path (#407)', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-forward-default-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startCalls = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => { startCalls += 1; return ok(healthy); },
      health: async () => ok(healthy),
      call: async () => ok({ election: 'owner' }),
      stop: async () => ok(undefined),
    };
    const previousForwardOnly = process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
    process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = '0';
    let runtime: ReturnType<typeof createStdioMcpRuntime> | undefined;
    try {
      runtime = createStdioMcpRuntime(dataPath, workspace, false, { thaiRagDriver: driver });
      await runtime.initializeThaiRag();
      const result = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(result).toMatchObject({ ok: true, value: { election: 'owner' } });
      expect(startCalls).toBe(1);
    } finally {
      if (previousForwardOnly === undefined) delete process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
      else process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = previousForwardOnly;
      await runtime?.close();
    }
  });

  it('defaults a stdio-role runtime to forward-only so it cannot elect over the host (#407)', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-forward-default-peer-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startCalls = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => { startCalls += 1; return ok(healthy); },
      health: async () => ok(healthy),
      call: async () => ok({ election: 'owner' }),
      stop: async () => ok(undefined),
    };
    const previousForwardOnly = process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
    delete process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
    let runtime: ReturnType<typeof createStdioMcpRuntime> | undefined;
    try {
      runtime = createStdioMcpRuntime(dataPath, workspace, false, {
        thaiRagDriver: driver,
        thaiRagForwardOnlyDefault: true,
      });
      // No host around: the peer fails with the machine-readable reason instead
      // of taking ownership, so a later HTTP host can still become the owner.
      const failed = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(failed).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', details: { reason: 'forward-host-unreachable' } },
      });
      expect(startCalls).toBe(0);
      expect(existsSync(path.join(dataPath, 'thai-rag', 'provider.lock'))).toBe(false);
    } finally {
      if (previousForwardOnly === undefined) delete process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
      else process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = previousForwardOnly;
      await runtime?.close();
    }
  });

  it('lets UNIFIED_THAI_RAG_FORWARD_ONLY=0 opt a stdio peer back into election (#407)', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-rag-forward-opt-out-'));
    temporaryRoots.push(dataPath);
    const healthy = { workerReachable: true, sqliteAvailable: true, ftsAvailable: true, vectorStoreAvailable: true, embedderAvailable: true, lexicalRetrievalAvailable: true, semanticRetrievalAvailable: true, activeJobs: [] };
    let startCalls = 0;
    const driver: ThaiRagProviderDriver = {
      start: async () => { startCalls += 1; return ok(healthy); },
      health: async () => ok(healthy),
      call: async () => ok({ election: 'owner' }),
      stop: async () => ok(undefined),
    };
    const previousForwardOnly = process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
    process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = '0';
    let runtime: ReturnType<typeof createStdioMcpRuntime> | undefined;
    try {
      runtime = createStdioMcpRuntime(dataPath, workspace, false, {
        thaiRagDriver: driver,
        thaiRagForwardOnlyDefault: true,
      });
      await runtime.initializeThaiRag();
      const result = await runtime.services.thaiRag?.call('code_search', { query: 'needle' });
      expect(result).toMatchObject({ ok: true, value: { election: 'owner' } });
      expect(startCalls).toBe(1);
    } finally {
      if (previousForwardOnly === undefined) delete process.env.UNIFIED_THAI_RAG_FORWARD_ONLY;
      else process.env.UNIFIED_THAI_RAG_FORWARD_ONLY = previousForwardOnly;
      await runtime?.close();
    }
  });

  it('forwards the deployment-attested embedding env to the Thai-RAG data-owner launch (#413)', () => {
    const env = thaiRagProviderLaunchEnv({});
    expect(env.THAI_RAG_EMBEDDING_BACKEND).toBe('llamacpp');
    expect(env.THAI_RAG_LLAMACPP_MODEL).toBe(THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE);
    expect(env.THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT).toBe('900');
    // The driver derives its request deadline from the same env it hands the
    // child, so the response budget is attested too: leaving it unset would make
    // the driver rely on the provider's default, and a provider default change
    // would silently reintroduce the undercut (#770).
    expect(env.THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT).toBe('3600');
    // One index batch embeds a whole file at once, so the deployment default
    // has to outlast the provider's 60s per-request default (#439) and the
    // whole-file time of the largest file on a slow CPU host (~1120s measured).
    expect(env.THAI_RAG_LLAMACPP_REQUEST_TIMEOUT).toBe('1800');
    // The Python provider already defaults the llama.cpp base URL; the launcher
    // must not duplicate that default, it only passes an explicit one through.
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_BASE_URL')).toBe(false);
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_MODEL_PATH')).toBe(false);
    // Server arguments stay the provider's default unless the host tuned them.
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_SERVER_ARGS')).toBe(false);
    // The spawn command also stays the provider's default (PATH lookup) unless
    // the host configured an explicit binary.
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_SERVER_CMD')).toBe(false);
  });

  it('sizes the deployment embedding deadline for a whole large file (#439)', () => {
    // A single abandoned file abandons the whole generation, so the default has
    // to cover the largest file in one `embed_documents` call. Measured on a
    // CPU-only host: ~5.9s per ~530-token chunk, i.e. ~660s for a 1874-line file
    // and ~1120s for a 3195-line one.
    const env = thaiRagProviderLaunchEnv({});
    const seconds = Number(env.THAI_RAG_LLAMACPP_REQUEST_TIMEOUT);
    expect(Number.isFinite(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(1_200);
    // A host that sized the deadline for its own hardware stays authoritative.
    const hostSized = thaiRagProviderLaunchEnv({ THAI_RAG_LLAMACPP_REQUEST_TIMEOUT: '42' });
    expect(hostSized.THAI_RAG_LLAMACPP_REQUEST_TIMEOUT).toBe('42');
  });

  it('forwards an explicit data-owner response budget for long-running methods (#764)', () => {
    // A host that sized `THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT` for its own
    // hardware must keep that value across the launch: the deployment's connect
    // deadline (900s) is shorter than one large `code_index` batch, so the
    // forwarded long-running call is budgeted separately by the provider.
    const explicit = thaiRagProviderLaunchEnv({ THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT: '7200' });
    expect(explicit.THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT).toBe('7200');
    // A blank value is unset, exactly like the other forwarded keys, so the
    // attested default is what the child receives — and what the driver derives
    // its deadline from (#770).
    const blank = thaiRagProviderLaunchEnv({ THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT: '   ' });
    expect(blank.THAI_RAG_DATA_OWNER_RESPONSE_TIMEOUT).toBe('3600');
  });

  it('forwards tuned llama.cpp server arguments so long chunks are not rejected (#438)', () => {
    // llama.cpp rejects any single input longer than its physical batch, so a
    // host that tuned `-b`/`-ub` must keep that tuning across the data-owner
    // launch; otherwise a cold start regresses to the 512-token default and the
    // vector channel degrades to zero vectors.
    const env = thaiRagProviderLaunchEnv({ THAI_RAG_LLAMACPP_SERVER_ARGS: '-b 2048 -ub 2048 --parallel 1' });
    expect(env.THAI_RAG_LLAMACPP_SERVER_ARGS).toBe('-b 2048 -ub 2048 --parallel 1');
  });

  it('forwards an explicit llama.cpp spawn command for a binary outside PATH (#328)', () => {
    // Phase A starts the server on demand and the provider falls back to
    // `llama-server` from PATH when no command is configured. A host whose
    // binary lives outside PATH must keep the explicit command across the
    // data-owner launch, otherwise the cold start fails closed.
    const binary = '/data/llama.cpp/build/bin/llama-server';
    const env = thaiRagProviderLaunchEnv({ THAI_RAG_LLAMACPP_SERVER_CMD: binary });
    expect(env.THAI_RAG_LLAMACPP_SERVER_CMD).toBe(binary);
    // A blank value is unset, like the other forwarded keys.
    const blank = thaiRagProviderLaunchEnv({ THAI_RAG_LLAMACPP_SERVER_CMD: '   ' });
    expect(Object.hasOwn(blank, 'THAI_RAG_LLAMACPP_SERVER_CMD')).toBe(false);
  });

  it('forwards tuned llama.cpp lifecycle timings so a slow host can cold start (soulzerox/thai-rag-mcp#328)', () => {
    // The launch env is an allowlist, so a host that raised the provider's 60s
    // startup or 30s health default would otherwise cold start against that
    // default and fail closed on slow CPU-only hardware.
    const env = thaiRagProviderLaunchEnv({
      THAI_RAG_LLAMACPP_STARTUP_TIMEOUT: '180',
      THAI_RAG_LLAMACPP_HEALTH_TIMEOUT: '90',
      THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS: '1800',
      THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT: '30',
    });
    expect(env.THAI_RAG_LLAMACPP_STARTUP_TIMEOUT).toBe('180');
    expect(env.THAI_RAG_LLAMACPP_HEALTH_TIMEOUT).toBe('90');
    expect(env.THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS).toBe('1800');
    expect(env.THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT).toBe('30');
    // A blank value is unset, so the provider's own default still applies.
    const blank = thaiRagProviderLaunchEnv({ THAI_RAG_LLAMACPP_STARTUP_TIMEOUT: '  ' });
    expect(Object.hasOwn(blank, 'THAI_RAG_LLAMACPP_STARTUP_TIMEOUT')).toBe(false);
    // The launcher must not invent a default for any of them: an absent host
    // value has to reach the provider as absent, otherwise a future launcher
    // default would silently override the provider's own timing.
    const empty = thaiRagProviderLaunchEnv({});
    for (const key of [
      'THAI_RAG_LLAMACPP_STARTUP_TIMEOUT',
      'THAI_RAG_LLAMACPP_HEALTH_TIMEOUT',
      'THAI_RAG_LLAMACPP_IDLE_SHUTDOWN_SECONDS',
      'THAI_RAG_LLAMACPP_FORCE_CLEANUP_TIMEOUT',
    ]) {
      expect(Object.hasOwn(empty, key)).toBe(false);
    }
  });

  it('keeps an explicitly configured embedding environment authoritative (#413)', () => {
    const env = thaiRagProviderLaunchEnv({
      THAI_RAG_EMBEDDING_BACKEND: 'ollama',
      THAI_RAG_LLAMACPP_BASE_URL: 'http://127.0.0.1:9999',
      THAI_RAG_LLAMACPP_MODEL_PATH: '/models/custom.gguf',
      THAI_RAG_LLAMACPP_MODEL: 'custom-model',
      THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT: '60',
      THAI_RAG_LLAMACPP_REQUEST_TIMEOUT: '900',
      THAI_RAG_LLAMACPP_SERVER_ARGS: '-b 1024 -ub 1024',
      THAI_RAG_LLAMACPP_SERVER_CMD: '/opt/llama/bin/llama-server',
    });
    expect(env.THAI_RAG_EMBEDDING_BACKEND).toBe('ollama');
    expect(env.THAI_RAG_LLAMACPP_BASE_URL).toBe('http://127.0.0.1:9999');
    expect(env.THAI_RAG_LLAMACPP_MODEL_PATH).toBe('/models/custom.gguf');
    expect(env.THAI_RAG_LLAMACPP_MODEL).toBe('custom-model');
    expect(env.THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT).toBe('60');
    expect(env.THAI_RAG_LLAMACPP_REQUEST_TIMEOUT).toBe('900');
    expect(env.THAI_RAG_LLAMACPP_SERVER_ARGS).toBe('-b 1024 -ub 1024');
    expect(env.THAI_RAG_LLAMACPP_SERVER_CMD).toBe('/opt/llama/bin/llama-server');
  });

  it('treats explicitly empty embedding env as unset (#413)', () => {
    const env = thaiRagProviderLaunchEnv({
      THAI_RAG_EMBEDDING_BACKEND: '',
      THAI_RAG_LLAMACPP_BASE_URL: '  ',
      THAI_RAG_LLAMACPP_MODEL_PATH: '',
      THAI_RAG_LLAMACPP_MODEL: '',
      THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT: '',
      THAI_RAG_LLAMACPP_REQUEST_TIMEOUT: '',
      THAI_RAG_LLAMACPP_SERVER_ARGS: '   ',
    });
    expect(env.THAI_RAG_EMBEDDING_BACKEND).toBe('llamacpp');
    expect(env.THAI_RAG_LLAMACPP_MODEL).toBe(THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE);
    expect(env.THAI_RAG_DATA_OWNER_CONNECT_TIMEOUT).toBe('900');
    expect(env.THAI_RAG_LLAMACPP_REQUEST_TIMEOUT).toBe('1800');
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_BASE_URL')).toBe(false);
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_MODEL_PATH')).toBe(false);
    expect(Object.hasOwn(env, 'THAI_RAG_LLAMACPP_SERVER_ARGS')).toBe(false);
  });

  it('defaults Ponytail to OFF and loads a persisted mode for direct STDIO', async () => {
    const defaultDataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-ponytail-default-'));
    const persistedDataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-ponytail-persisted-'));
    temporaryRoots.push(defaultDataPath, persistedDataPath);

    const defaultRuntime = createStdioMcpRuntime(defaultDataPath, workspace);
    try {
      expect(defaultRuntime.ponytailMode).toBe('off');
    } finally {
      await defaultRuntime.close();
    }

    const database = new SqliteDatabase(path.join(persistedDataPath, 'unified-mpc.sqlite'));
    new SqliteSettingsRepository(database).set(USER_SETTING_KEYS.ponytailMode, 'ultra');
    database.close();

    const persistedRuntime = createStdioMcpRuntime(persistedDataPath, workspace);
    try {
      expect(persistedRuntime.ponytailMode).toBe('ultra');
    } finally {
      await persistedRuntime.close();
    }
  }, 15_000);

  it('reconciles persisted pre-native-capability extensions settings at startup', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-extensions-migration-'));
    temporaryRoots.push(dataPath);
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    new SqliteSettingsRepository(database).set(EXTENSIONS_SETTINGS_KEY, JSON.stringify({
      mode: 'enable_all',
      mandatoryMcpServers: ['memory', 'thai-rag-mcp', 'godkiller'],
      policies: [
        { id: 'child:memory', resourceId: 'memory', resourceType: 'server', mandatory: true, enforcement: 'REALTIME', directive: 'Use working memory proactively.', requiredTools: ['search_nodes'] },
        { id: 'pre-edit:thai-rag', resourceId: 'thai-rag-mcp', resourceType: 'server', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Use local RAG automatically.', requiredTools: ['pre_edit_context'] },
        { id: 'code-safety:godkiller', resourceId: 'godkiller', resourceType: 'server', mandatory: true, enforcement: 'SAFETY_PRE_CHECK', directive: 'Use Godkiller before code mutations.', requiredTools: ['gk_task'] },
      ],
    }));
    database.close();

    const first = createStdioMcpRuntime(dataPath, workspace);
    await first.close();
    const second = createStdioMcpRuntime(dataPath, workspace);
    await second.close();

    const reopened = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    try {
      const persisted = JSON.parse(new SqliteSettingsRepository(reopened).get(EXTENSIONS_SETTINGS_KEY)!) as {
        settingsVersion: number;
        mandatoryMcpServers: string[];
        policies: Array<{ id: string; resourceType: string; mandatory: boolean; enforcement: string }>;
      };
      expect(persisted.settingsVersion).toBe(EXTENSIONS_SETTINGS_SCHEMA_VERSION);
      expect(persisted.mandatoryMcpServers).toEqual([]);
      expect(persisted.policies.map((policy) => policy.id)).toEqual([
        'memory:workspace-selective',
        'code:pre-edit-context',
        'code-safety:godkiller',
      ]);
      expect(persisted.policies[0]).toMatchObject({ resourceType: 'capability', mandatory: false, enforcement: 'ON_DEMAND' });
      expect(persisted.policies[1]).toMatchObject({ resourceType: 'capability', mandatory: true, enforcement: 'SAFETY_PRE_CHECK' });
      expect(persisted.policies[2]).toMatchObject({ resourceType: 'server', mandatory: false, enforcement: 'ON_DEMAND' });
    } finally {
      reopened.close();
    }
  }, 30_000);

  it('repairs a stale generated workspace policy block at startup and never touches global files', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-policy-repair-'));
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-policy-workspace-'));
    // The runtime builds its IdeSyncService without an explicit home, so HOME
    // decides which host-global instruction files it can even see. Pin it to a
    // temp directory: otherwise this test reads the developer's real files, and
    // a scope regression would rewrite them before any assertion could fail.
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-policy-home-'));
    temporaryRoots.push(dataPath, workspaceRoot, fakeHome);
    const previousHome = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeHome;
    delete process.env.CODEX_HOME;
    try {
      const staleGlobalBlock = `${POLICY_BLOCK_START}\n| P1 | child:memory | memory | server | REALTIME | ✅ YES |\n${POLICY_BLOCK_END}\n`;
      const claudeGlobal = path.join(fakeHome, '.claude', 'CLAUDE.md');
      const opencodeGlobal = path.join(fakeHome, '.config', 'opencode', 'AGENTS.md');
      const claudeContent = `# Global notes\n\nKeep me.\n\n${staleGlobalBlock}`;
      const opencodeContent = `# Global OpenCode notes\n\nKeep me too.\n\n${staleGlobalBlock}`;
      await mkdir(path.dirname(claudeGlobal), { recursive: true });
      await mkdir(path.dirname(opencodeGlobal), { recursive: true });
      await writeFile(claudeGlobal, claudeContent, 'utf8');
      await writeFile(opencodeGlobal, opencodeContent, 'utf8');

      const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
      // The settings document an upgraded install still has on disk: before the
      // runtime reads its policy snapshot, startup must migrate it in place.
      new SqliteSettingsRepository(database).set(EXTENSIONS_SETTINGS_KEY, JSON.stringify({
        mode: 'enable_all',
        mandatoryMcpServers: ['memory', 'thai-rag-mcp'],
        policies: [
          { id: 'child:memory', resourceId: 'memory', resourceType: 'server', mandatory: true, enforcement: 'REALTIME', directive: 'Use working memory proactively.', requiredTools: ['search_nodes'] },
          { id: 'pre-edit:thai-rag', resourceId: 'thai-rag-mcp', resourceType: 'server', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Use local RAG automatically.', requiredTools: ['pre_edit_context'] },
        ],
      }));
      database.close();
      const agentsFile = path.join(workspaceRoot, 'AGENTS.md');
      await writeFile(agentsFile, [
        '# Project notes',
        '',
        'Keep this line.',
        '',
        POLICY_BLOCK_START,
        '| P1 | child:memory | memory | server | REALTIME | ✅ YES |',
        POLICY_BLOCK_END,
        '',
        'Tail content stays.',
        '',
      ].join('\n'), 'utf8');
      const project = {
        id: 'policy-repair-workspace',
        displayName: 'policy repair',
        rootPath: workspaceRoot,
        realRootPath: workspaceRoot,
        createdAt: '2026-11-03T00:00:00.000Z',
      };

      const runtime = createStdioMcpRuntime(dataPath, project);
      try {
        const report = await runtime.managedPolicyRepairReady;
        expect(report).toBeDefined();
        expect(report?.updated).toContain(agentsFile);
        // Six workspace artifacts: a per-session host owns nothing host-global.
        expect(report?.scanned).toBe(6);
        expect(report?.failed).toEqual([]);
      } finally {
        await runtime.close();
      }

      const repaired = await readFile(agentsFile, 'utf8');
      expect(repaired).toContain('# Project notes');
      expect(repaired).toContain('Keep this line.');
      expect(repaired).toContain('Tail content stays.');
      expect(repaired).toContain('memory:workspace-selective');
      expect(repaired).not.toContain('child:memory');
      expect(repaired.match(new RegExp(POLICY_BLOCK_START, 'g'))).toHaveLength(1);
      expect(repaired.match(new RegExp(POLICY_BLOCK_END, 'g'))).toHaveLength(1);
      // The host-global files carry a stale block of their own, so any scope
      // regression is visible byte-for-byte instead of only in `scanned`.
      expect(await readFile(claudeGlobal, 'utf8')).toBe(claudeContent);
      expect(await readFile(opencodeGlobal, 'utf8')).toBe(opencodeContent);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  }, 30_000);


  it('writes a whole-run managed policy repair failure to stderr', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-policy-repair-failure-'));
    temporaryRoots.push(dataPath);
    const repairFailure = vi.spyOn(IdeSyncService.prototype, 'repairManagedBlocks').mockResolvedValue(
      err(appError('CONFLICT', 'Failed to lock managed policy files: timed out')),
    );
    const stderr: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);

    const runtime = createStdioMcpRuntime(dataPath, workspace);
    try {
      await expect(runtime.managedPolicyRepairReady).resolves.toBeUndefined();
      expect(stderr.join('')).toContain(
        'Unified-MPC managed policy repair failed: Failed to lock managed policy files: timed out',
      );
    } finally {
      await runtime.close();
      stderrSpy.mockRestore();
      repairFailure.mockRestore();
    }
  }, 30_000);


  it('surfaces a failing durable activity sink with the configured runtime label', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-activity-failure-'));
    temporaryRoots.push(dataPath);
    // A directory at the archive path makes every rotation rename fail, so the
    // durable sink keeps throwing after it appends the event.
    await mkdir(path.join(dataPath, 'mcp-activity.log.1'), { recursive: true });
    const previousCap = process.env.UNIFIED_MPC_ACTIVITY_LOG_MAX_BYTES;
    process.env.UNIFIED_MPC_ACTIVITY_LOG_MAX_BYTES = '1';
    const stderr: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);

    const runtime = createStdioMcpRuntime(dataPath, workspace, false, {
      activityDiagnosticsLabel: 'Unified-MPC test runtime',
    });
    try {
      const callId = await runtime.activityTracker.begin('read_file', {});
      await runtime.activityTracker.end(callId, 'OK', 1);
      expect(stderr.join('')).toContain(
        'Unified-MPC test runtime activity record failed: tool=read_file phase=completed code=OK error=',
      );
    } finally {
      await runtime.close();
      stderrSpy.mockRestore();
      if (previousCap === undefined) delete process.env.UNIFIED_MPC_ACTIVITY_LOG_MAX_BYTES;
      else process.env.UNIFIED_MPC_ACTIVITY_LOG_MAX_BYTES = previousCap;
    }
  }, 30_000);


  it('wires durable goals and scheduled continuation orchestration from the same SQLite repository', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-continuation-'));
    temporaryRoots.push(dataPath);
    const runtime = createStdioMcpRuntime(dataPath, workspace);
    try {
      expect(runtime.services.goals).toBeDefined();
      expect(runtime.services.scheduledContinuations).toBeDefined();
    } finally {
      await runtime.close();
    }
  });

  it('uses the registered host-facing root for active execution scopes when it differs from the canonical root', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-active-root-alias-'));
    temporaryRoots.push(dataPath);
    const aliasedWorkspace = {
      ...workspace,
      rootPath: '/home/qwerty/thai-rag-mcp',
      realRootPath: '/mnt/workspace_data/thai-rag-mcp',
    };
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(database).insert(aliasedWorkspace);
    database.close();
    const runtime = createStdioMcpRuntime(dataPath, aliasedWorkspace);
    try {
      await expect(runtime.activeWorkspaceScopeProvider()).resolves.toEqual({
        workspaceId: aliasedWorkspace.id,
        rootPath: aliasedWorkspace.rootPath,
        realRootPath: aliasedWorkspace.realRootPath,
      });
      await expect(runtime.activeWorkspaceScopesProvider()).resolves.toEqual([
        expect.objectContaining({
          workspaceId: aliasedWorkspace.id,
          rootPath: aliasedWorkspace.rootPath,
          realRootPath: aliasedWorkspace.realRootPath,
        }),
      ]);
    } finally {
      await runtime.close();
    }
  });

  it('fails closed when another client archives the runtime primary workspace', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-archive-scope-'));
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-archive-project-'));
    temporaryRoots.push(dataPath, projectRoot);
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const repository = new SqliteWorkspaceRepository(database);
    const registered = { ...workspace, rootPath: projectRoot, realRootPath: await realpath(projectRoot) };
    await repository.insert(registered);
    database.close();

    const runtime = createStdioMcpRuntime(dataPath, registered);
    const externalDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    try {
      await new SqliteWorkspaceRepository(externalDatabase).archive(registered.id, '2026-08-24T00:00:00.000Z');
      await expect(runtime.activeWorkspaceScopeProvider()).resolves.toBeNull();
      await expect(runtime.activeWorkspaceScopesProvider()).resolves.toEqual([]);
      // #428: the pre-edit gate must be able to say why, not just "no scope".
      await expect(runtime.activeWorkspaceScopeUnavailableProvider()).resolves.toEqual({
        reason: 'workspace-archived',
        workspaceId: registered.id,
      });
    } finally {
      externalDatabase.close();
      await runtime.close();
    }
  });

  it('fails closed when another client deletes the runtime primary workspace', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-delete-scope-'));
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-delete-project-'));
    temporaryRoots.push(dataPath, projectRoot);
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const repository = new SqliteWorkspaceRepository(database);
    const registered = { ...workspace, rootPath: projectRoot, realRootPath: await realpath(projectRoot) };
    await repository.insert(registered);
    database.close();

    const runtime = createStdioMcpRuntime(dataPath, registered);
    const externalDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    try {
      await new SqliteWorkspaceRepository(externalDatabase).delete(registered.id);
      await expect(runtime.activeWorkspaceScopeProvider()).resolves.toBeNull();
      await expect(runtime.activeWorkspaceScopesProvider()).resolves.toEqual([]);
      await expect(runtime.activeWorkspaceScopeUnavailableProvider()).resolves.toEqual({
        reason: 'workspace-row-missing',
        workspaceId: registered.id,
      });
    } finally {
      externalDatabase.close();
      await runtime.close();
    }
  });

  it('bootstraps Goal runtime truth for registered workspaces outside the current Web selection', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-runtime-all-projects-'));
    const primaryRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-runtime-primary-'));
    const secondaryRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-runtime-secondary-'));
    temporaryRoots.push(dataPath, primaryRoot, secondaryRoot);
    const primary = {
      ...workspace,
      rootPath: primaryRoot,
      realRootPath: await realpath(primaryRoot),
    };
    const secondary = {
      id: 'workspace-2',
      displayName: 'background runtime project',
      rootPath: secondaryRoot,
      realRootPath: await realpath(secondaryRoot),
      createdAt: '2026-09-22T00:00:00.000Z',
    };

    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const workspaceRepository = new SqliteWorkspaceRepository(database);
    await workspaceRepository.insert(primary);
    await workspaceRepository.insert(secondary);
    const goalRepository = new SqliteGoalRepository(database);
    const primaryAcquired = await goalRepository.acquire({
      goalId: 'goal-primary-runtime',
      workspaceId: primary.id,
      goalKey: 'primary-runtime',
      ownerClientId: 'primary-client',
      ownerSessionId: 'primary-session',
      objective: 'Keep primary runtime truth independent from background projects.',
      plan: { steps: [] },
      leaseTokenHash: 'b'.repeat(64),
      leaseSeconds: 600,
      now: '2026-09-22T00:01:00.000Z',
    });
    expect(primaryAcquired.acquired).toBe(true);
    const acquired = await goalRepository.acquire({
      goalId: 'goal-background-runtime',
      workspaceId: secondary.id,
      goalKey: 'background-runtime',
      ownerClientId: 'background-client',
      ownerSessionId: 'background-session',
      objective: 'Keep runtime truth independent from UI selection.',
      plan: { steps: [] },
      leaseTokenHash: 'a'.repeat(64),
      leaseSeconds: 600,
      now: '2026-09-22T00:01:00.000Z',
    });
    expect(acquired.acquired).toBe(true);
    database.close();

    const runtime = createStdioMcpRuntime(dataPath, primary, false, { persistWorkspaceSelection: true });
    try {
      await runtime.recoveryReady;
      const verificationDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
      try {
        const snapshots = new SqliteGoalRuntimeSnapshotRepository(verificationDatabase);
        const primarySnapshot = await snapshots.getGoalRuntimeSnapshot('goal-primary-runtime');
        const backgroundSnapshot = await snapshots.getGoalRuntimeSnapshot('goal-background-runtime');
        expect(primarySnapshot?.projection).toMatchObject({
          workspaceId: primary.id,
          lifecycleState: 'open',
          runtimeState: 'queued',
          desiredRuntimeState: 'running',
          workspaceState: 'unknown',
          integrationState: 'unknown',
        });
        expect(backgroundSnapshot?.projection).toMatchObject({
          workspaceId: secondary.id,
          lifecycleState: 'open',
          runtimeState: 'queued',
          desiredRuntimeState: 'running',
          workspaceState: 'unknown',
          integrationState: 'unknown',
        });
      } finally {
        verificationDatabase.close();
      }
    } finally {
      await runtime.close();
    }
  });

  it('fails startup readiness when Recovery Trash contains corrupt workspace metadata', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-recovery-reconcile-'));
    temporaryRoots.push(dataPath);
    const recoveryBase = path.join(dataPath, 'recovery-trash', workspace.id, '11111111-1111-4111-8111-111111111111');
    await mkdir(recoveryBase, { recursive: true });
    await writeFile(path.join(recoveryBase, 'metadata.json'), '{not-json', 'utf8');

    const runtime = createStdioMcpRuntime(dataPath, workspace);
    try {
      await expect(runtime.recoveryReady).rejects.toThrow('Recovery reconciliation found unsafe entries');
    } finally {
      await runtime.close();
    }
  });

  it('does not raise an unhandled rejection when recovery fails before the caller awaits readiness', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-recovery-unhandled-'));
    temporaryRoots.push(dataPath);
    const recoveryBase = path.join(dataPath, 'recovery-trash', workspace.id, '22222222-2222-4222-8222-222222222222');
    await mkdir(recoveryBase, { recursive: true });
    await writeFile(path.join(recoveryBase, 'metadata.json'), '{not-json', 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const runtime = createStdioMcpRuntime(dataPath, workspace);
    try {
      // A stdio host can be torn down before it ever awaits recoveryReady. The
      // rejection must stay observable through recoveryReady, but it must never
      // escape as an unhandled rejection: Node terminates the process on those.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const rejection = await runtime.recoveryReady.catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toContain('Recovery reconciliation found unsafe entries');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await runtime.close();
    }
  });

  it('observes persisted tool availability writes from another SQLite connection without restart or duplicate unrelated notifications', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-tool-availability-'));
    temporaryRoots.push(dataPath);
    const runtime = createStdioMcpRuntime(dataPath, workspace);
    const externalDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const externalSettings = new SqliteSettingsRepository(externalDatabase);
    let notifications = 0;
    const unsubscribe = runtime.toolAvailabilityService.subscribe(() => { notifications += 1; });
    try {
      externalSettings.set(USER_SETTING_KEYS.toolAvailability, serializeToolAvailabilitySnapshot({
        version: 1,
        generation: 1,
        overrides: { scheduler: 'disabled' },
      }));
      await waitUntil(() => runtime.toolAvailabilityService.snapshot().overrides.scheduler === 'disabled');
      expect(notifications).toBe(1);

      externalSettings.set(USER_SETTING_KEYS.updateAutoCheck, 'false');
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(notifications).toBe(1);
    } finally {
      unsubscribe();
      externalDatabase.close();
      await runtime.close();
    }
  });

  it('observes persisted extension settings writes from another SQLite connection without restart', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-extension-settings-'));
    temporaryRoots.push(dataPath);
    const workspaceDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(workspaceDatabase).insert(workspace);
    workspaceDatabase.close();

    const registryDir = path.join(dataPath, 'extensions', 'mcp');
    await mkdir(registryDir, { recursive: true });
    await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
      mcpServers: {
        'cross-process-mock': { command: 'node', args: ['mock-server.js'] },
      },
    }), 'utf8');

    const runtime = createStdioMcpRuntime(dataPath, workspace);
    const externalDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const externalSettings = new SqliteSettingsRepository(externalDatabase);
    try {
      const before = await runtime.services.extensions.listMcpServers();
      expect(before.ok).toBe(true);
      if (!before.ok) throw new Error(before.error.message);
      expect(before.value.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'cross-process-mock', command: 'node', enabled: true }),
      ]));

      externalSettings.set(EXTENSIONS_SETTINGS_KEY, JSON.stringify({
        ...DEFAULT_EXTENSIONS_SETTINGS,
        mandatoryMcpServers: [],
        disabledServers: ['cross-process-mock'],
      }));

      const updated = await runtime.services.extensions.listMcpServers();
      expect(updated.ok).toBe(true);
      if (!updated.ok) throw new Error(updated.error.message);
      expect(updated.value.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'cross-process-mock', command: 'node', enabled: false }),
      ]));

      externalSettings.set(EXTENSIONS_SETTINGS_KEY, JSON.stringify({
        ...DEFAULT_EXTENSIONS_SETTINGS,
        mandatoryMcpServers: [],
      }));
      const restored = await runtime.services.extensions.listMcpServers();
      expect(restored.ok).toBe(true);
      if (!restored.ok) throw new Error(restored.error.message);
      expect(restored.value.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'cross-process-mock', command: 'node', enabled: true }),
      ]));
    } finally {
      externalDatabase.close();
      await runtime.close();
    }
  });

  it('does not overwrite the Desktop permission profile when using full tunnel access', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-profile-'));
    temporaryRoots.push(dataPath);
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    new SqliteSettingsRepository(database).set('permission_profile', 'balanced');
    database.close();

    const runtime = createStdioMcpRuntime(dataPath, workspace);
    await runtime.close();

    const verificationDatabase = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const profile = new SqliteSettingsRepository(verificationDatabase).get('permission_profile');
    verificationDatabase.close();
    expect(profile).toBe('balanced');
  });

  it('owns and cleans the tunnel-profile activity snapshot for the direct STDIO runtime', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-activity-'));
    const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-profile-'));
    temporaryRoots.push(dataPath, profileDirectory);
    process.env.TUNNEL_CLIENT_PROFILE_DIR = profileDirectory;

    const runtime = createStdioMcpRuntime(dataPath, workspace);
    await runtime.activityReady;
    const leaseDirectory = sharedActivityLeaseDirectoryPath(profileDirectory);
    const [leaseFile] = await readdir(leaseDirectory);
    expect(leaseFile).toBeDefined();
    const leasePath = path.join(leaseDirectory, leaseFile!);
    const initialized = JSON.parse(await readFile(leasePath, 'utf8')) as Record<string, unknown>;
    expect(initialized).toMatchObject({ version: 2, activeCount: 0, revision: 0, owner: { pid: process.pid } });

    const callId = await runtime.activityTracker.begin('read_file', { path: 'E:\\fixture.txt' });
    expect(JSON.parse(await readFile(leasePath, 'utf8'))).toMatchObject({ activeCount: 1, revision: 1 });
    await runtime.activityTracker.end(callId, 'SUCCESS', 1);
    expect(JSON.parse(await readFile(leasePath, 'utf8'))).toMatchObject({ activeCount: 0, revision: 2 });

    await runtime.close();
    expect((await readdir(leaseDirectory)).filter((name) => name.endsWith('.json'))).toEqual([]);
  });

  it('exposes a live authorization mode provider for Trusted Full Bypass', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-auth-mode-data-'));
    temporaryRoots.push(dataPath);
    let fullBypass = false;
    const runtime = createStdioMcpRuntime(dataPath, workspace, true, {
      permissionProfile: 'full',
      fullBypassAllProvider: () => fullBypass,
    });
    try {
      expect(runtime.authorizationModeProvider()).toBe('standard');
      fullBypass = true;
      expect(runtime.authorizationModeProvider()).toBe('full_bypass');
      fullBypass = false;
      expect(runtime.authorizationModeProvider()).toBe('standard');
    } finally {
      await runtime.close();
    }
  });

  it('uses the selected stdio profile and hides broad workspaces when strict roots are enabled', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-strict-data-'));
    const allowedRaw = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-strict-allowed-'));
    const outsideRaw = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-strict-outside-'));
    temporaryRoots.push(dataPath, allowedRaw, outsideRaw);
    const allowed = await realpath(allowedRaw);
    const outside = await realpath(outsideRaw);
    await writeFile(path.join(outside, 'outside.txt'), 'outside', 'utf8');
    const allowedWorkspace = { id: 'allowed-workspace', displayName: 'allowed', rootPath: allowed, realRootPath: allowed, createdAt: '2026-08-22T00:00:00.000Z' };
    const outsideWorkspace = { id: 'outside-workspace', displayName: 'outside', rootPath: outside, realRootPath: outside, createdAt: '2026-08-22T00:00:01.000Z' };
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const repo = new SqliteWorkspaceRepository(database);
    await repo.insert(allowedWorkspace);
    await repo.insert(outsideWorkspace);
    database.close();

    const runtime = createStdioMcpRuntime(dataPath, allowedWorkspace, true, { permissionProfile: 'safe', strictAllowedRoots: [allowed] });
    try {
      expect(runtime.profileProvider()).toEqual(permissionProfiles.safe);
      const listed = await runtime.services.workspaceInfo?.list?.(runtime.actor);
      expect(listed).toMatchObject({ ok: true, value: [expect.objectContaining({ id: 'allowed-workspace' })] });
      const readOutside = await runtime.services.file?.readFile(runtime.actor, undefined, { path: path.join(outside, 'outside.txt') });
      expect(readOutside).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
      const shellOutside = await runtime.services.capabilities?.execute('shell', {
        operation: 'run', executable: process.execPath, arguments: ['-e', 'process.exit(0)'], cwd: outside, execution: 'foreground',
      });
      expect(shellOutside).toMatchObject({ ok: false, error: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    } finally {
      await runtime.close();
    }
  });

  it('keeps a shell background task alive across STDIO runtime replacement', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-durable-'));
    temporaryRoots.push(dataPath);
    const firstRuntime = createStdioMcpRuntime(dataPath, workspace, true);
    const capabilities = firstRuntime.services.capabilities;
    expect(capabilities).toBeDefined();
    if (capabilities === undefined) return;

    const started = await capabilities.execute('shell', {
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', "setTimeout(() => process.stdout.write('stdio-durable'), 350)"],
      cwd: dataPath,
      execution: 'background',
      timeout_seconds: 30,
      userConfirmed: true,
    });
    expect(started).toMatchObject({ ok: true, value: { task_id: expect.any(String), durable: true } });
    if (!started.ok) {
      await firstRuntime.close();
      return;
    }
    const taskId = String((started.value as Record<string, unknown>).task_id);
    await firstRuntime.close();

    const replacementRuntime = createStdioMcpRuntime(dataPath, workspace, true);
    const replacementCapabilities = replacementRuntime.services.capabilities;
    expect(replacementCapabilities).toBeDefined();
    if (replacementCapabilities === undefined) {
      await replacementRuntime.close();
      return;
    }
    const finished = await replacementCapabilities.execute('shell', { operation: 'wait', task_id: taskId, timeout_seconds: 5 });
    expect(finished).toMatchObject({
      ok: true,
      value: { task_id: taskId, state: 'completed', exit_code: 0, stdout: 'stdio-durable', durable: true },
    });
    await replacementRuntime.close();
  }, 15_000);

  it('reads durable shell task liveness after STDIO runtime replacement without treating another session as absence', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-goal-liveness-data-'));
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-stdio-goal-liveness-workspace-'));
    temporaryRoots.push(dataPath, workspaceRoot);
    const durableWorkspace = {
      id: 'goal-liveness-workspace',
      displayName: 'goal liveness',
      rootPath: workspaceRoot,
      realRootPath: workspaceRoot,
      createdAt: '2026-08-27T00:00:00.000Z',
    };
    const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(database).insert(durableWorkspace);
    database.close();

    const ownerMetadata = {
      [CAPABILITY_TASK_OWNER_METADATA_KEY]: {
        clientId: 'cli-mcp-stdio',
        sessionId: 'predecessor-session',
        workspaceId: durableWorkspace.id,
      },
    };
    const firstRuntime = createStdioMcpRuntime(dataPath, durableWorkspace, true);
    const started = await firstRuntime.services.capabilities?.execute('shell', {
      operation: 'run',
      executable: process.execPath,
      arguments: ['-e', 'setTimeout(() => process.exit(0), 10000)'],
      cwd: workspaceRoot,
      workspaceId: durableWorkspace.id,
      execution: 'background',
      timeout_seconds: 30,
      userConfirmed: true,
      metadata: ownerMetadata,
    });
    expect(started).toMatchObject({ ok: true, value: { task_id: expect.any(String), state: 'running', durable: true } });
    if (started === undefined || !started.ok) {
      await firstRuntime.close();
      return;
    }
    const taskId = String((started.value as Record<string, unknown>).task_id);
    const runGoal = await firstRuntime.services.goals?.runGoal(firstRuntime.actor, {
      workspaceId: durableWorkspace.id,
      goalKey: 'runtime-task-state-reader',
      objective: 'Verify task liveness survives a transport replacement.',
      plan: { steps: [] },
      leaseSeconds: 600,
    });
    expect(runGoal).toMatchObject({ ok: true, value: { acquired: true, leaseToken: expect.any(String) } });
    if (runGoal === undefined || !runGoal.ok || runGoal.value.leaseToken === undefined) {
      await firstRuntime.close();
      return;
    }
    const checkpointed = await firstRuntime.services.goals?.checkpointGoal(firstRuntime.actor, {
      goalId: runGoal.value.goalId,
      leaseToken: runGoal.value.leaseToken,
      expectedRevision: runGoal.value.revision,
      currentPhase: 'worker-running',
      summary: 'A durable task is still running.',
      stepUpdates: [],
      nextAction: 'Wait for the task.',
      blockers: [],
      evidence: [],
      activeTaskIds: [taskId],
    });
    expect(checkpointed).toMatchObject({ ok: true, value: { activeTaskIds: [taskId] } });
    await firstRuntime.close();

    const replacementRuntime = createStdioMcpRuntime(dataPath, durableWorkspace, true);
    try {
      const liveness = await replacementRuntime.services.goalMutationFence?.observe(runGoal.value.goalId, [taskId]);
      expect(liveness).toMatchObject({
        trustworthy: true,
        activeTaskStates: [{ taskId, state: 'running' }],
      });
    } finally {
      await replacementRuntime.services.capabilities?.execute('shell', {
        operation: 'cancel',
        task_id: taskId,
        workspaceId: durableWorkspace.id,
        userConfirmed: true,
        metadata: ownerMetadata,
      });
      await replacementRuntime.close();
    }
  }, 15_000);

  it('queues merge verification durably when the shared process controller denies admission', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-merge-admission-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-merge-admission-project-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = {
      id: 'merge-admission-project',
      displayName: 'Merge admission',
      rootPath,
      realRootPath: rootPath,
      createdAt: '2026-10-27T00:00:00.000Z',
    };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const head = '1'.repeat(40);
    const base = '2'.repeat(40);
    const repository = 'soulzerox/Webtrans';
    const github = {
      get: async (): Promise<unknown> => ({
        number: 17,
        state: 'open',
        merged: false,
        head: { sha: head },
        base: { ref: 'main', sha: base, repo: { full_name: repository } },
      }),
    };
    const controller = sharedProcessResourceAdmissionController();
    const runtime = createStdioMcpRuntime(dataPath, project, false, { githubApi: github });
    if (controller.snapshot().pressureState === 'critical') {
      // A critically pressured host denies even the occupant, so the wiring
      // cannot be discriminated without turning this into a pressure test.
      await runtime.close();
      return;
    }
    const occupant = tryAdmitVerificationHeavy(controller, {
      operationId: 'merge-admission-occupant',
      workspaceId: 'merge-admission-occupant',
      cost: DEFAULT_VERIFICATION_HEAVY_ADMISSION_COST,
    });
    expect(occupant.admitted).toBe(true);
    if (!occupant.admitted) {
      await runtime.close();
      return;
    }
    try {
      const result = await runtime.services.mergeVerificationRun?.run({
        policy: {
          repository,
          defaultBranch: 'main',
          verificationMode: 'local_exact_head',
          requiredGates: [{
            name: 'noop',
            source: 'local_command',
            command: { executable: '/usr/bin/env', args: ['true'] },
          }],
          reviewPolicy: { required: true, acceptedOutcomes: ['clean_llm_review'] },
        },
        repository,
        pullRequest: 17,
        workspaceId: project.id,
        review: { outcome: 'clean_llm_review' },
      });
      expect(result).toMatchObject({
        ok: true,
        value: {
          status: 'queued',
          repository,
          pullRequest: 17,
          headSha: head,
          retryable: true,
          detail: expect.stringContaining('no gate ran and no receipt exists'),
        },
      });
      // The denied request is durable and queryable, and it never implies a verdict.
      const status = await runtime.services.mergeVerificationStatus?.get({
        repository,
        pullRequest: 17,
        headSha: head,
      });
      expect(status?.attempts).toEqual([expect.objectContaining({
        status: 'queued',
        headSha: head,
        workspaceId: project.id,
      })]);
      expect(status?.receipts).toEqual([]);
      expect(status?.decision).toBeUndefined();
    } finally {
      controller.release(occupant.lease);
      await runtime.close();
    }
  }, 15_000);

  it('reports bounded trace projection retention and prunes expired entries', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-retention-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-retention-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'trace-retention-project', displayName: 'Trace retention', rootPath, realRootPath: rootPath, createdAt: '2026-11-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const runtime = createStdioMcpRuntime(dataPath, project);
    try {
      expect(runtime.services.runtimeDiagnostics?.()).toMatchObject({
        traceEntries: 0,
        traceDroppedEntries: 0,
        traceExpiredEntries: 0,
      });
      const startMs = Date.now();
      runtime.traceProjection.record({ context: { traceId: 'a'.repeat(32) }, timestampMs: startMs });
      runtime.traceProjection.record({ context: { traceId: 'b'.repeat(32) }, timestampMs: startMs + 1 });
      expect(runtime.services.runtimeDiagnostics?.()).toMatchObject({
        traceEntries: 2,
        traceDroppedEntries: 0,
        traceExpiredEntries: 0,
      });
      expect(runtime.services.traceProjection).toBe(runtime.traceProjection);
      const registry = new ToolRegistry(runtime.services, runtime.actor, { traceProjection: runtime.traceProjection });
      const inspected = await registry.invoke('telemetry_dashboard', { traceId: 'a'.repeat(32) });
      expect(inspected.isError).not.toBe(true);
      expect(inspected.structuredContent).toMatchObject({
        tool: 'telemetry_dashboard',
        traceInspection: {
          available: true,
          traceId: 'a'.repeat(32),
          totalMatched: 1,
          returned: 1,
          truncated: false,
          entries: [{ context: { traceId: 'a'.repeat(32) } }],
        },
      });
      // The telemetry_dashboard invocation records policy, local-root, and bounded tool observations (five total).
      expect(runtime.traceProjection.prune(startMs + 2 * 60 * 60_000)).toBe(5);
      expect(runtime.services.runtimeDiagnostics?.()).toMatchObject({
        traceEntries: 0,
        traceDroppedEntries: 0,
        traceExpiredEntries: 5,
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('keeps local tracing available when the configured OTLP endpoint is invalid', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-invalid-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-invalid-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'trace-invalid-project', displayName: 'Trace invalid', rootPath, realRootPath: rootPath, createdAt: '2026-11-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const entry = {
      context: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
      timestampMs: Date.now(),
    };
    const previous = process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT;
    const stderr: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT = 'http://user:secret@collector.invalid/v1/traces';
      const runtime = createStdioMcpRuntime(dataPath, project);
      try {
        runtime.traceProjection.record(entry);
        await expect(runtime.traceProjection.flush()).resolves.toMatchObject({
          status: 'failed',
          spanCount: 1,
        });
        expect(stderr.join('')).toContain('Unified-MPC ignored invalid UNIFIED_MPC_TRACE_OTLP_ENDPOINT');
        expect(stderr.join('')).not.toContain('secret');
      } finally {
        await runtime.close();
      }
    } finally {
      stderrSpy.mockRestore();
      if (previous === undefined) delete process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT;
      else process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT = previous;
      db.close();
    }
  });

  it('wires optional OTLP trace export only when an endpoint is configured', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-export-data-'));
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'unified-trace-export-root-'));
    temporaryRoots.push(dataPath, rootPath);
    const project = { id: 'trace-export-project', displayName: 'Trace export', rootPath, realRootPath: rootPath, createdAt: '2026-11-01T00:00:00.000Z' };
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(db).insert(project);
    const entry = {
      context: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
      timestampMs: Date.now(),
    };
    const previous = process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT;
    try {
      delete process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT;
      const unconfigured = createStdioMcpRuntime(dataPath, project);
      try {
        unconfigured.traceProjection.record(entry);
        await expect(unconfigured.traceProjection.flush()).resolves.toMatchObject({
          status: 'failed',
          spanCount: 1,
        });
      } finally {
        await unconfigured.close();
      }

      process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT = 'http://collector.invalid/v1/traces';
      const requests: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
      vi.stubGlobal('fetch', async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
        requests.push({ url, init });
        return { ok: true, status: 200 };
      });
      const configured = createStdioMcpRuntime(dataPath, project);
      try {
        configured.traceProjection.record(entry);
        await expect(configured.traceProjection.flush()).resolves.toMatchObject({
          status: 'delivered',
          spanCount: 1,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe('http://collector.invalid/v1/traces');
        expect(requests[0]?.init.method).toBe('POST');
        expect(requests[0]?.init.headers).toMatchObject({ 'Content-Type': 'application/json' });
        const body = JSON.parse(requests[0]!.init.body) as {
          resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string }> }> }>;
        };
        expect(body.resourceSpans[0]?.scopeSpans[0]?.spans[0]).toMatchObject({
          traceId: entry.context.traceId,
          spanId: entry.context.spanId,
        });
      } finally {
        await configured.close();
        vi.unstubAllGlobals();
      }
    } finally {
      if (previous === undefined) delete process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT;
      else process.env.UNIFIED_MPC_TRACE_OTLP_ENDPOINT = previous;
      db.close();
    }
  });
});

async function installFakeGitTraceCapture(): Promise<{
  setAmbient: (traceparent: string) => void;
  lines: () => Promise<string[]>;
  restore: () => Promise<void>;
}> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'unified-runtime-git-bin-'));
  const wrapper = path.join(binDir, 'git');
  const traceLog = path.join(binDir, 'trace.log');
  const quotedRealGit = `'${realGit.replaceAll("'", "'\\''")}'`;
  await writeFile(
    wrapper,
    `#!/bin/sh\n{\n  printf 'UPPER=%s\\n' "\${TRACEPARENT-}"\n  env | grep -i '^traceparent=' | grep -v '^TRACEPARENT=' || true\n} >> "$TRACE_LOG"\nexec ${quotedRealGit} "$@"\n`,
    'utf8',
  );
  await chmod(wrapper, 0o755);
  const previousPath = process.env.PATH;
  const previousUpper = process.env.TRACEPARENT;
  const previousLower = process.env.traceparent;
  const previousMixed = process.env.TraceParent;
  const previousLog = process.env.TRACE_LOG;
  process.env.PATH = `${binDir}${process.env.PATH === undefined ? '' : `${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`}`;
  process.env.TRACE_LOG = traceLog;
  await writeFile(traceLog, '', 'utf8');
  return {
    setAmbient: (traceparent: string): void => {
      process.env.TRACEPARENT = traceparent;
      process.env.traceparent = traceparent;
      process.env.TraceParent = traceparent;
    },
    lines: async (): Promise<string[]> => (await readFile(traceLog, 'utf8')).split('\n').slice(0, -1),
    restore: async (): Promise<void> => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousUpper === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousUpper;
      if (previousLower === undefined) delete process.env.traceparent;
      else process.env.traceparent = previousLower;
      if (previousMixed === undefined) delete process.env.TraceParent;
      else process.env.TraceParent = previousMixed;
      if (previousLog === undefined) delete process.env.TRACE_LOG;
      else process.env.TRACE_LOG = previousLog;
      await rm(binDir, { recursive: true, force: true });
    },
  };
}
