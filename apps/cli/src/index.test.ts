import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { ok, err, type Result } from '@unified-mpc/domain';
import { canonicalManifestId, canonicalRevisionId, computeTreeOid, fileArtifactId } from '@unified-mpc/domain';
import type { ExtensionsService } from '@unified-mpc/extensions';
import { EXTENSIONS_SETTINGS_KEY } from '@unified-mpc/extensions';
import { GitAdapter } from '@unified-mpc/git';
import {
  advanceRevisionFromGit,
  ArtifactQuarantineStore,
  CanonicalArtifactStore,
  CanonicalManifestStore,
  CanonicalRefStore,
  GcLeaseStore,
  RevisionPinRegistry,
  type StoredManifest,
} from '@unified-mpc/workspace';
import { GitService } from '@unified-mpc/application';
import { SqliteApprovalRequestRepository, SqliteDatabase, SqliteGoalRepository, SqliteHeavyJobQueueRepository, SqliteSettingsRepository, SqliteStructuralRecordStore, SqliteWorkspaceRepository } from '@unified-mpc/storage';
import { createDefaultCliDependencies, parseCliArgs, runCli, type CliDependencies } from './index.js';
import { createCanonicalGitSource } from './runtime/canonical-git-source.js';
import { createStdioMcpRuntime } from './runtime/stdio-mcp-runtime.js';

const execFileAsync = promisify(execFile);

async function installFakeGitTraceCapture(): Promise<{
  setAmbient: (traceparent: string) => void;
  lines: () => Promise<string[]>;
  restore: () => Promise<void>;
}> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'unified-cli-git-bin-'));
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

const sourceRuntimeAdmissionIdentity = {
  runtimeDeploymentId: 'cli-test-deployment',
  runtimeGeneration: 'cli-test-generation',
  runtimeBuildVersion: '4.61.0+0123456789ab',
  runtimeBuildCommit: '0123456789abcdef0123456789abcdef01234567',
  runtimeBuildDirty: false,
  runtimeProtocolGeneration: 1,
  runtimeStartedAt: '2026-09-28T00:00:00.000Z',
} as const;

const GC_FIXTURE_REPOSITORY = 'repo_abc123';
const GC_FIXTURE_REF = 'refs/remotes/origin/main';
const GC_FIXTURE_LIVE_HASH = '1'.repeat(64);
const GC_FIXTURE_DEAD_HASH = 'd'.repeat(64);
const GC_FIXTURE_CREATED_AT = '2026-11-04T00:00:00.000Z';

interface CanonicalGcFixture {
  readonly canonical: string;
  readonly repositoryId: string;
  readonly manifest: StoredManifest;
  readonly liveArtifactKey: string;
  readonly deadArtifactKey: string;
  readonly deadHash: string;
}

/**
 * Minimal honest canonical store for the GC verbs: one ref -> manifest with a
 * live artifact binding (reachability evidence) plus one registered artifact no
 * manifest references (a real candidate). Shared by the apply/expire tests so
 * the fixture cannot drift between the plan and the delete side.
 */
async function seedCanonicalGcFixture(dataPath: string): Promise<CanonicalGcFixture> {
  const canonical = path.join(dataPath, 'canonical');
  const entries = [{ path: 'live.ts', contentHash: GC_FIXTURE_LIVE_HASH }];
  const commitSha = 'c'.repeat(40);
  const treeOid = computeTreeOid(entries);
  const revisionId = canonicalRevisionId({
    repositoryId: GC_FIXTURE_REPOSITORY,
    commitSha,
    treeOid,
    targetRef: GC_FIXTURE_REF,
    parents: [],
  });
  const manifest: StoredManifest = {
    manifestId: canonicalManifestId({ repositoryId: GC_FIXTURE_REPOSITORY, revisionId, entries }),
    repositoryId: GC_FIXTURE_REPOSITORY,
    revisionId,
    commitSha,
    treeOid,
    targetRef: GC_FIXTURE_REF,
    entries,
    createdAt: GC_FIXTURE_CREATED_AT,
  };
  await new CanonicalManifestStore(canonical).put(manifest);
  await new CanonicalRefStore(canonical).promote(GC_FIXTURE_REF, {
    expectedCurrent: null,
    current: null,
    target: { commitSha: manifest.commitSha, treeOid: manifest.treeOid, manifestId: manifest.manifestId },
    targetVerified: true,
  });

  const artifacts = new CanonicalArtifactStore(canonical);
  const liveArtifactKey = fileArtifactId({
    sourceContentSha256: GC_FIXTURE_LIVE_HASH,
    language: 'typescript',
    sourceKind: 'source',
    representationVersion: 'v1',
  });
  await artifacts.put({
    kind: 'file',
    artifactKey: liveArtifactKey,
    repositoryId: GC_FIXTURE_REPOSITORY,
    sourceContentSha256: GC_FIXTURE_LIVE_HASH,
    language: 'typescript',
    sourceKind: 'source',
    representationVersion: 'v1',
    bindings: [{ path: 'live.ts', manifestId: manifest.manifestId }],
    createdAt: GC_FIXTURE_CREATED_AT,
  });
  const deadArtifactKey = fileArtifactId({
    sourceContentSha256: GC_FIXTURE_DEAD_HASH,
    language: 'typescript',
    sourceKind: 'source',
    representationVersion: 'v1',
  });
  await artifacts.put({
    kind: 'file',
    artifactKey: deadArtifactKey,
    repositoryId: GC_FIXTURE_REPOSITORY,
    sourceContentSha256: GC_FIXTURE_DEAD_HASH,
    language: 'typescript',
    sourceKind: 'source',
    representationVersion: 'v1',
    bindings: [],
    createdAt: GC_FIXTURE_CREATED_AT,
  });

  return {
    canonical,
    repositoryId: GC_FIXTURE_REPOSITORY,
    manifest,
    liveArtifactKey,
    deadArtifactKey,
    deadHash: GC_FIXTURE_DEAD_HASH,
  };
}

describe('CLI argument parser', () => {
  it('parses workspace, MCP, doctor, and Codex doctor commands', () => {
    expect(parseCliArgs(['workspace', 'add', '/home/qwerty/project'])).toEqual({
      ok: true,
      value: { kind: 'workspace-add', rootPath: '/home/qwerty/project' },
    });
    expect(parseCliArgs(['mcp', '--http', '--workspace', 'workspace-1'])).toEqual({
      ok: true,
      value: { kind: 'mcp-http', workspaceReference: 'workspace-1' },
    });
    expect(parseCliArgs(['workspace', 'activate', 'workspace-2'])).toEqual({
      ok: true,
      value: { kind: 'workspace-activate', workspaceReference: 'workspace-2' },
    });
    expect(parseCliArgs(['workspace', 'deactivate', 'workspace-2'])).toEqual({
      ok: true,
      value: { kind: 'workspace-deactivate', workspaceReference: 'workspace-2' },
    });
    expect(parseCliArgs(['workspace', 'use', 'workspace-2'])).toEqual({
      ok: true,
      value: { kind: 'workspace-use', workspaceReference: 'workspace-2' },
    });
    expect(parseCliArgs(['workspace', 'active'])).toEqual({
      ok: true,
      value: { kind: 'workspace-active' },
    });
    expect(parseCliArgs(['doctor'])).toEqual({ ok: true, value: { kind: 'doctor' } });
    expect(parseCliArgs(['codex', 'doctor'])).toEqual({ ok: true, value: { kind: 'codex-doctor' } });
    expect(parseCliArgs(['storage', 'recover'])).toEqual({ ok: true, value: { kind: 'storage-recover' } });
    expect(parseCliArgs(['storage', 'recover', 'extra'])).toMatchObject({ ok: false });
    expect(parseCliArgs(['storage', 'metrics'])).toEqual({ ok: true, value: { kind: 'storage-metrics', json: false } });
    expect(parseCliArgs(['storage', 'metrics', '--json'])).toEqual({ ok: true, value: { kind: 'storage-metrics', json: true } });
    expect(parseCliArgs(['storage', 'metrics', '--json', 'extra'])).toMatchObject({ ok: false });
    expect(parseCliArgs(['storage', 'metrics', '--everything'])).toMatchObject({ ok: false });
  });

  it('parses bifurcated install commands', () => {
    expect(parseCliArgs(['install', 'skill', 'my-skill', '/path/to/skill'])).toEqual({
      ok: true,
      value: {
        kind: 'install-skill',
        name: 'my-skill',
        source: '/path/to/skill',
        targets: ['unified-mpc'],
        scope: 'global',
      },
    });

    expect(parseCliArgs(['install', 'server', 'sqlite', '--command', 'uvx', '--args', 'mcp-server-sqlite'])).toEqual({
      ok: true,
      value: {
        kind: 'install-server',
        name: 'sqlite',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-sqlite'],
        targets: ['unified-mpc'],
        scope: 'global',
      },
    });
  });

  it('parses bifurcated prune commands', () => {
    expect(parseCliArgs(['prune', 'skill', 'my-skill'])).toEqual({
      ok: true,
      value: {
        kind: 'prune-skill',
        name: 'my-skill',
        targets: ['unified-mpc'],
      },
    });

    expect(parseCliArgs(['prune', 'server', 'sqlite', '--targets', 'cline'])).toEqual({
      ok: true,
      value: {
        kind: 'prune-server',
        name: 'sqlite',
        targets: ['cline'],
        killProcess: true,
      },
    });
  });

  it('parses sync command', () => {
    expect(parseCliArgs(['sync', '--targets', 'antigravity,cursor'])).toEqual({
      ok: true,
      value: {
        kind: 'sync',
        targets: ['antigravity', 'cursor'],
      },
    });
  });

  it('parses web command', () => {
    expect(parseCliArgs(['web', '--port', '18765'])).toEqual({
      ok: true,
      value: {
        kind: 'web',
        port: 18765,
      },
    });
  });

  it('parses tools list and call commands', () => {
    expect(parseCliArgs(['tools', 'list'])).toEqual({
      ok: true,
      value: { kind: 'tools-list' },
    });

    expect(parseCliArgs(['tools', 'call', 'echo', '{"text":"hello"}'])).toEqual({
      ok: true,
      value: {
        kind: 'tools-call',
        toolName: 'echo',
        args: { text: 'hello' },
      },
    });
  });

  it('rejects ambiguous MCP transport flags', () => {
    const parsed = parseCliArgs(['mcp', '--stdio', '--http']);
    expect(parsed.ok).toBe(false);
  });
});

describe('CLI default dependency lifecycle', () => {
  it('does not create SQLite state while executing help', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-lazy-'));
    const previous = process.env.UNIFIED_MPC_DATA_PATH;
    process.env.UNIFIED_MPC_DATA_PATH = root;
    try {
      const output: string[] = [];
      const code = await runCli(['help'], { ...createDefaultCliDependencies(), write: (text) => output.push(text) });
      expect(code).toBe(0);
      expect(output[0]).toContain('Usage: unified-mpc');
      expect(output[0]).toContain('install skill <name> <source>');
      expect(output[0]).toContain('install server <name>');
      expect(output[0]).toContain('prune skill <name>');
      expect(output[0]).toContain('prune server <name>');
      expect(output[0]).not.toContain('--name');
      await expect(readdir(root)).resolves.toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('indexes and queries a promoted ref through the default dependencies', async () => {
    let root: string | undefined;
    let repo = '';
    // Captured before anything can throw, so a fixture failure cannot delete ambient env vars.
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    try {
      root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-structural-'));
      repo = path.join(root, 'repo');
      await mkdir(repo, { recursive: true });
      const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', args, { cwd: repo })).stdout;
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
      await writeFile(path.join(repo, 'a.ts'), 'import { emit } from \'./b.js\';\nexport function parse(input: string): string { emit(); return input; }\n');
      await writeFile(path.join(repo, 'b.ts'), 'export function emit(): void {}\nexport function flush(): void {}\n');
      await git('add', '.');
      await git('commit', '-m', 'first');

      const promoted = await advanceRevisionFromGit({
        root: path.join(root, 'canonical'),
        source: createCanonicalGitSource(repo),
        targetRef: 'refs/heads/main',
        now: new Date(),
      });
      expect(promoted.status).toBe('promoted');

      process.env.UNIFIED_MPC_DATA_PATH = root;
      process.env.HOME = path.join(root, 'home');
      process.env.XDG_DATA_HOME = path.join(root, 'xdg');

      const dependencies = createDefaultCliDependencies();
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const claim = vi.spyOn(SqliteHeavyJobQueueRepository.prototype, 'claim');
      let indexed: Awaited<ReturnType<NonNullable<typeof dependencies.structuralIndex>>>;
      try {
        indexed = await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/main', traceId });
        expect(claim.mock.calls.some(([entry]) => entry.traceId === traceId)).toBe(true);
      } finally {
        claim.mockRestore();
      }
      expect(indexed.ref).toBe('refs/heads/main');
      expect(indexed.fileCount).toBe(2);

      const symbols = await dependencies.structuralQuery!({
        path: repo,
        ref: 'refs/heads/main',
        request: { query: 'symbols', name: 'parse', limit: 10 },
      });
      // Exact projection: a wrong field, kind or line fails here.
      expect(symbols.symbols).toEqual([{ path: 'a.ts', name: 'parse', kind: 'function', startLine: 2 }]);
      expect(symbols.generationId).toBe(indexed.generationId);
      expect(symbols.unparsedTruncated).toBe(false);

      const dependents = await dependencies.structuralQuery!({
        path: repo,
        ref: 'refs/heads/main',
        request: { query: 'dependents', targetPath: 'b.ts', limit: 10 },
      });
      expect(dependents.dependents).toEqual([{ path: 'a.ts', specifier: './b.js', resolution: 'heuristic' }]);
      expect(dependents.truncated).toBe(false);

      const callers = await dependencies.structuralQuery!({
        path: repo,
        ref: 'refs/heads/main',
        request: { query: 'callers', name: 'emit', limit: 10 },
      });
      expect(callers.calls).toEqual([{ path: 'a.ts', startLine: 2, resolution: 'heuristic' }]);
      expect(callers.unrecordedPaths).toEqual([]);

      const summary = await dependencies.structuralQuery!({
        path: repo,
        ref: 'refs/heads/main',
        request: { query: 'summary', limit: 10 },
      });
      expect(summary.generationId).toBe(indexed.generationId);
      // Two files and three symbols: a swapped or hardcoded count fails here.
      expect(summary.fileCount).toBe(2);
      expect(summary.symbolCount).toBe(3);
      expect(summary.unparsedCount).toBe(0);
      expect(summary.languages).toEqual([{ language: 'typescript', fileCount: 2 }]);
      expect(summary.unparsedTruncated).toBe(false);

      // An unpromoted ref refuses instead of guessing an identity.
      await expect(dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/absent' }))
        .rejects.toThrow(/no canonical ref refs\/heads\/absent/u);

      // One generation, kept: the plan names nothing to drop and nothing is hidden by a page.
      const plan = await dependencies.structuralRetentionPlan!({ path: repo, ref: 'refs/heads/main', keep: 1 });
      expect(plan.repositoryId).toBe(indexed.repositoryId);
      expect(plan.keep).toBe(1);
      expect(plan.droppable).toEqual([]);
      expect(plan.blocked).toEqual([]);
      // One generation with `limit` 1 fills the page, so the plan honestly cannot claim completeness.
      expect(plan.truncated).toBe(true);

      expect(await dependencies.structuralGenerationDelete!({
        path: repo,
        ref: 'refs/heads/main',
        generationId: indexed.generationId,
      })).toEqual({ generationId: indexed.generationId });

      // The row is gone: indexing the same identity writes a new generation instead of refusing.
      // The id is identity-addressed, so it is the same id for the same commit.
      const reindexed = await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/main' });
      expect(reindexed.generationId).toBe(indexed.generationId);

      expect(await dependencies.structuralGenerationDelete!({
        path: repo,
        ref: 'refs/heads/main',
        generationId: indexed.generationId,
      })).toEqual({ generationId: indexed.generationId });

      // Now the row is gone for good: a third delete removes nothing and must not read as success.
      await expect(dependencies.structuralGenerationDelete!({
        path: repo,
        ref: 'refs/heads/main',
        generationId: indexed.generationId,
      })).rejects.toThrow(/structural generation/u);

      // A query in flight through the MCP port pins the generation, so the guarded delete
      // must refuse it with CONFLICT and succeed only after the read returns.
      const pinned = await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/main' });
      const workspaceRow = {
        id: 'structural-workspace',
        displayName: 'Structural workspace',
        rootPath: repo,
        realRootPath: repo,
        createdAt: '2026-12-04T00:00:00.000Z',
      };
      const database = new SqliteDatabase(path.join(root, 'unified-mpc.sqlite'));
      await new SqliteWorkspaceRepository(database).insert(workspaceRow);
      database.close();

      const runtime = createStdioMcpRuntime(root, workspaceRow);
      // Slice 50: the pre-edit evidence port reads the same stored generation for one
      // file, and refuses a path that is not repository-relative.
      const evidenceReads = vi.spyOn(SqliteStructuralRecordStore.prototype, 'readEvidence');
      try {
        expect(await runtime.services.codeIntelligence!.fileEvidence!({
          workspaceId: workspaceRow.id,
          filePath: 'a.ts',
          ref: 'refs/heads/main',
          limit: 10,
        })).toMatchObject({
          ok: true,
          report: {
            generationId: pinned.generationId,
            imports: { query: 'imports', importsPresent: true, imports: [{ specifier: './b.js' }] },
            callees: { query: 'callees', calleesPresent: true, callsRecorded: true, callees: [{ callee: 'emit' }] },
            skeleton: { query: 'skeleton', skeletonPresent: true, language: 'typescript' },
          },
        });
        // File-scoped: all three reads name the one file, never the whole generation.
        expect(evidenceReads.mock.calls.map(([input]) => input.paths)).toEqual([['a.ts'], ['a.ts'], ['a.ts']]);
      } finally {
        evidenceReads.mockRestore();
      }
      expect(await runtime.services.codeIntelligence!.fileEvidence!({
        workspaceId: workspaceRow.id,
        filePath: '../escape.ts',
        limit: 10,
      })).toMatchObject({ ok: false, reason: 'outside-workspace' });
      // Interior traversal and an empty path are not repository-relative either.
      expect(await runtime.services.codeIntelligence!.fileEvidence!({
        workspaceId: workspaceRow.id,
        filePath: 'src/../../escape.ts',
        limit: 10,
      })).toMatchObject({ ok: false, reason: 'outside-workspace' });
      expect(await runtime.services.codeIntelligence!.fileEvidence!({
        workspaceId: workspaceRow.id,
        filePath: '',
        limit: 10,
      })).toMatchObject({ ok: false, reason: 'outside-workspace' });
      const originalReadEvidence = SqliteStructuralRecordStore.prototype.readEvidence;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      const readSpy = vi.spyOn(SqliteStructuralRecordStore.prototype, 'readEvidence')
        .mockImplementationOnce(async function (this: SqliteStructuralRecordStore, input) {
          markStarted();
          await readGate;
          return originalReadEvidence.call(this, input);
        });
      try {
        const query = runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          ref: 'refs/heads/main',
          query: 'summary',
          limit: 10,
        });
        await started;
        await expect(dependencies.structuralGenerationDelete!({
          path: repo,
          ref: 'refs/heads/main',
          generationId: pinned.generationId,
        })).rejects.toThrow(/still referenced/u);
        releaseRead();
        expect(await query).toMatchObject({ ok: true, report: { query: 'summary', fileCount: 2 } });
        await expect(dependencies.structuralGenerationDelete!({
          path: repo,
          ref: 'refs/heads/main',
          generationId: pinned.generationId,
        })).resolves.toEqual({ generationId: pinned.generationId });

        // The runtime reads the data path it was composed with, not the environment's: this
        // store has no canonical ref, so an env-derived identity would wrongly succeed.
        const otherRoot = path.join(root, 'other-data');
        await mkdir(otherRoot, { recursive: true });
        const isolated = createStdioMcpRuntime(otherRoot, workspaceRow);
        try {
          const elsewhere = await isolated.services.codeIntelligence!.query({
            path: repo,
            ref: 'refs/heads/main',
            query: 'summary',
            limit: 10,
          });
          expect(elsewhere).toMatchObject({ ok: false, reason: 'error' });
          if (elsewhere.ok || elsewhere.reason !== 'error') throw new Error('expected an identity refusal');
          expect(elsewhere.message).toMatch(/no canonical ref/u);
        } finally {
          await isolated.close();
        }
      } finally {
        readSpy.mockRestore();
        releaseRead();
        await runtime.close();
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    }
  });

  it('answers a code_query without a ref from the default canonical ref only', async () => {
    let root: string | undefined;
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    try {
      root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-default-ref-'));
      const repo = path.join(root, 'repo');
      await mkdir(repo, { recursive: true });
      const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', args, { cwd: repo })).stdout;
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
      await writeFile(path.join(repo, 'a.ts'), 'export function parse(input: string): string { return input; }\n');
      await writeFile(path.join(repo, 'b.ts'), 'import { parse } from \'./a.js\';\nexport function run(): string { return parse(\'x\'); }\nexport class Base {}\nexport class Derived extends Base {}\n');
      // Discovery skips an unsupported extension, so the generation records coverage.
      await writeFile(path.join(repo, 'notes.txt'), 'not source\n');
      await git('add', '.');
      await git('commit', '-m', 'first');
      await git('update-ref', 'refs/remotes/origin/main', 'HEAD');

      // Only the remote-tracking ref is promoted. A default of anything else, such
      // as `refs/heads/main`, would resolve nothing and answer an identity refusal.
      const promoted = await advanceRevisionFromGit({
        root: path.join(root, 'canonical'),
        source: createCanonicalGitSource(repo),
        targetRef: 'refs/remotes/origin/main',
        now: new Date(),
      });
      expect(promoted.status).toBe('promoted');

      process.env.UNIFIED_MPC_DATA_PATH = root;
      process.env.HOME = path.join(root, 'home');
      process.env.XDG_DATA_HOME = path.join(root, 'xdg');

      const dependencies = createDefaultCliDependencies();
      const indexed = await dependencies.structuralIndex!({ path: repo, ref: 'refs/remotes/origin/main' });
      expect(indexed.fileCount).toBe(2);

      // Status answers what a query can still read: the stored generation, not a new read.
      const status = await dependencies.structuralStatus!({ path: repo, ref: 'refs/remotes/origin/main', limit: 10 });
      expect(status.repositoryId).toBe(indexed.repositoryId);
      expect(status.generations).toHaveLength(1);
      expect(status.generations[0]).toMatchObject({
        generationId: indexed.generationId,
        ref: 'refs/remotes/origin/main',
        commitSha: indexed.commitSha,
        schemaVersion: 1,
        fileCount: 2,
        skippedCount: 1,
        skippedTruncated: false,
      });
      expect(status.truncated).toBe(false);

      const statusOutput: string[] = [];
      expect(await runCli(
        ['code', 'status', '--path', repo],
        { ...dependencies, write: (text) => statusOutput.push(text), writeError: (text) => statusOutput.push(text) },
      )).toBe(0);
      const statusText = statusOutput.join('\n');
      expect(statusText).toContain('structural generations for ');
      expect(statusText).toContain(indexed.generationId);
      expect(statusText).toContain('files 2 skipped 1 schema 1');
      expect(statusText).not.toContain('skipped 1 (truncated)');
      expect(statusText).not.toContain('more generations may exist');

      const workspaceRow = {
        id: 'default-ref-workspace',
        displayName: 'Default ref workspace',
        rootPath: repo,
        realRootPath: repo,
        createdAt: '2026-12-04T00:00:00.000Z',
      };
      const database = new SqliteDatabase(path.join(root, 'unified-mpc.sqlite'));
      await new SqliteWorkspaceRepository(database).insert(workspaceRow);
      database.close();

      const runtime = createStdioMcpRuntime(root, workspaceRow);
      try {
        const byDefault = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'summary',
          limit: 10,
        });
        expect(byDefault).toMatchObject({ ok: true, report: { query: 'summary', fileCount: 2 } });

        // The navigation ports map each request to its own projection: a swapped field
        // would answer the wrong question without failing a type.
        const dependents = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'dependents',
          targetPath: 'a.ts',
          limit: 10,
        });
        expect(dependents).toMatchObject({
          ok: true,
          report: { query: 'dependents', dependents: [{ path: 'b.ts', specifier: './a.js' }] },
        });

        const callers = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'callers',
          name: 'parse',
          limit: 10,
        });
        expect(callers).toMatchObject({
          ok: true,
          report: { query: 'callers', calls: [{ path: 'b.ts', startLine: 2 }] },
        });

        const imports = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'imports',
          filePath: 'b.ts',
          limit: 10,
        });
        expect(imports).toMatchObject({
          ok: true,
          report: {
            query: 'imports',
            importsPresent: true,
            imports: [{ specifier: './a.js' }],
          },
        });

        // A file the generation never stored is not the same answer as a file with no imports.
        const absentImports = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'imports',
          filePath: 'missing.ts',
          limit: 10,
        });
        expect(absentImports).toMatchObject({
          ok: true,
          report: { query: 'imports', importsPresent: false, imports: [] },
        });

        const skeleton = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'skeleton',
          filePath: 'a.ts',
          limit: 10,
        });
        expect(skeleton).toMatchObject({
          ok: true,
          report: {
            query: 'skeleton',
            skeletonPresent: true,
            language: 'typescript',
            symbols: [{ path: 'a.ts', name: 'parse', kind: 'function' }],
          },
        });

        // Same distinction for a skeleton: no record is never "this file has no symbols".
        const absentSkeleton = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'skeleton',
          filePath: 'missing.ts',
          limit: 10,
        });
        expect(absentSkeleton).toMatchObject({
          ok: true,
          report: { query: 'skeleton', skeletonPresent: false, symbols: [] },
        });

        const callees = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'callees',
          filePath: 'b.ts',
          limit: 10,
        });
        expect(callees).toMatchObject({
          ok: true,
          report: {
            query: 'callees',
            calleesPresent: true,
            callsRecorded: true,
            callees: [{ path: 'b.ts', callee: 'parse', startLine: 2 }],
          },
        });

        // And absent is still its own answer, not a file that calls nothing.
        const absentCallees = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'callees',
          filePath: 'missing.ts',
          limit: 10,
        });
        expect(absentCallees).toMatchObject({
          ok: true,
          report: { query: 'callees', calleesPresent: false, callees: [] },
        });

        // One path end to end: argument parse, default dependency adapter, service, formatter.
        const printed: string[] = [];
        const printedErrors: string[] = [];
        expect(await runCli(
          ['code', 'query', 'callees', '--file', 'b.ts', '--path', repo],
          {
            ...dependencies,
            write: (text) => printed.push(text),
            writeError: (text) => printedErrors.push(text),
          },
        )).toBe(0);
        expect(printedErrors).toEqual([]);
        const output = printed.join('\n');
        expect(output).toContain('structural callees for ');
        expect(output).toContain('2 parse');
        expect(output).toContain('basis heuristic');
        expect(output).not.toContain('no record for this path');
        expect(output).not.toContain('calls were not recorded');

        // A declaration is not a use, so only the calling file mentions `parse`.
        const references = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'references',
          name: 'parse',
          limit: 10,
        });
        expect(references).toMatchObject({
          ok: true,
          report: {
            query: 'references',
            references: [{ path: 'b.ts', startLine: 2, resolution: 'heuristic' }],
            unrecordedPaths: [],
          },
        });

        // The runtime mapping is a hand-written branch per kind, so heritage needs the
        // same assertion: a fall-through to summary would still typecheck and pass the
        // other kinds' tests.
        const heritage = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          query: 'heritage',
          name: 'Base',
          limit: 10,
        });
        expect(heritage).toMatchObject({
          ok: true,
          report: {
            query: 'heritage',
            heritage: [{ path: 'b.ts', relation: 'extends', startLine: 4 }],
            unresolvedPaths: [],
          },
        });

        // And one real CLI path answers the kind end to end.
        const heritageOutput: string[] = [];
        expect(await runCli(
          ['code', 'query', 'heritage', '--name', 'Base', '--path', repo],
          {
            ...dependencies,
            write: (text) => heritageOutput.push(text),
            writeError: (text) => heritageOutput.push(text),
          },
        )).toBe(0);
        const heritageText = heritageOutput.join('\n');
        expect(heritageText).toContain('structural heritage for ');
        expect(heritageText).toContain('4 extends');
        expect(heritageText).not.toContain('no record for this path');

        // The local branch ref is not promoted, so an explicit heads/main query refuses.
        const localBranch = await runtime.services.codeIntelligence!.query({
          workspaceId: workspaceRow.id,
          ref: 'refs/heads/main',
          query: 'summary',
          limit: 10,
        });
        expect(localBranch).toMatchObject({ ok: false, reason: 'error' });
        if (localBranch.ok || localBranch.reason !== 'error') throw new Error('expected an identity refusal');
        expect(localBranch.message).toMatch(/no canonical ref refs\/heads\/main/u);

        // The impact port shares the same identity rules; one generation against itself
        // is the empty answer, and an unpromoted base ref refuses instead of guessing.
        const sameGeneration = await runtime.services.codeIntelligence!.impact({
          workspaceId: workspaceRow.id,
          baseRef: 'refs/remotes/origin/main',
          limit: 10,
        });
        expect(sameGeneration).toMatchObject({
          ok: true,
          report: { baseRef: 'refs/remotes/origin/main', changeSet: { changes: [], truncated: false } },
        });
        if (!sameGeneration.ok) throw new Error('expected an empty impact answer');
        expect(sameGeneration.report.impact).toMatchObject({ basis: 'imports-only', targets: [], missingPaths: [] });

        const unknownBase = await runtime.services.codeIntelligence!.impact({
          workspaceId: workspaceRow.id,
          baseRef: 'refs/heads/main',
          limit: 10,
        });
        expect(unknownBase).toMatchObject({ ok: false, reason: 'error' });
        if (unknownBase.ok || unknownBase.reason !== 'error') throw new Error('expected an identity refusal');
        expect(unknownBase.message).toMatch(/no canonical ref refs\/heads\/main/u);
      } finally {
        await runtime.close();
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    }
  });

  it('forwards validated CLI TRACEPARENT into code command Git identity probes (#136)', async () => {
    let root: string | undefined;
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-code-trace-'));
      const repo = path.join(root, 'repo');
      await mkdir(repo, { recursive: true });
      const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', args, { cwd: repo })).stdout;
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
      await writeFile(path.join(repo, 'a.ts'), 'export function parse(input: string): string { return input; }\n');
      await git('add', '.');
      await git('commit', '-m', 'first');
      const promoted = await advanceRevisionFromGit({
        root: path.join(root, 'canonical'),
        source: createCanonicalGitSource(repo),
        targetRef: 'refs/heads/main',
        now: new Date(),
      });
      expect(promoted.status).toBe('promoted');
      process.env.UNIFIED_MPC_DATA_PATH = root;
      process.env.HOME = path.join(root, 'home');
      process.env.XDG_DATA_HOME = path.join(root, 'xdg');

      const dependencies = createDefaultCliDependencies();
      await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/main' });
      const capture = await installFakeGitTraceCapture();
      try {
        const traceId = 'a'.repeat(32);
        capture.setAmbient(`00-${traceId}-${'b'.repeat(16)}-01`);
        const output: string[] = [];
        const run = async (args: readonly string[]): Promise<number> => runCli(args, {
          ...dependencies,
          write: (text) => output.push(text),
          writeError: (text) => output.push(text),
        });
        const queryArgs = ['code', 'query', 'summary', '--path', repo, '--ref', 'refs/heads/main', '--json'];

        expect(await run(queryArgs)).toBe(0);
        const validLines = await capture.lines();
        expect(validLines.length).toBeGreaterThan(0);
        expect(validLines.every((line) => new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`).test(line))).toBe(true);

        const beforeMalformed = validLines.length;
        capture.setAmbient('not-a-traceparent');
        expect(await run(queryArgs)).toBe(0);
        const malformedLines = (await capture.lines()).slice(beforeMalformed);
        expect(malformedLines.length).toBeGreaterThan(0);
        expect(malformedLines.every((line) => line === 'UPPER=')).toBe(true);

        const beforeAbsent = beforeMalformed + malformedLines.length;
        delete process.env.TRACEPARENT;
        delete process.env.traceparent;
        delete process.env.TraceParent;
        expect(await run(['code', 'status', '--path', repo, '--ref', 'refs/heads/main', '--json'])).toBe(0);
        const absentLines = (await capture.lines()).slice(beforeAbsent);
        expect(absentLines.length).toBeGreaterThan(0);
        expect(absentLines.every((line) => line === 'UPPER=')).toBe(true);
      } finally {
        await capture.restore();
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('answers code impact for two promoted generations from stored evidence', async () => {
    let root: string | undefined;
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    try {
      root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-impact-'));
      const repo = path.join(root, 'repo');
      await mkdir(repo, { recursive: true });
      const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', args, { cwd: repo })).stdout;
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
      await writeFile(path.join(repo, 'a.ts'), 'export function parse(input: string): string { return input; }\n');
      await writeFile(path.join(repo, 'b.ts'), "import { parse } from './a.js';\nexport function emit(): void { parse('x'); }\n");
      await git('add', '.');
      await git('commit', '-m', 'base');
      const baseCommit = (await git('rev-parse', 'HEAD')).trim();

      process.env.UNIFIED_MPC_DATA_PATH = root;
      process.env.HOME = path.join(root, 'home');
      process.env.XDG_DATA_HOME = path.join(root, 'xdg');

      const promote = async (targetRef: string, commit: string): Promise<void> => {
        // The source resolves a commit; the canonical store records the ref that names it.
        await git('update-ref', targetRef, commit);
        const promoted = await advanceRevisionFromGit({
          root: path.join(root!, 'canonical'),
          source: createCanonicalGitSource(repo),
          targetRef,
          now: new Date(),
        });
        expect(promoted.status).toBe('promoted');
      };
      await promote('refs/heads/base', baseCommit);

      // Indexing refuses a checkout whose HEAD is not the identity commit, so each
      // generation is indexed while the worktree is at its own commit.
      const dependencies = createDefaultCliDependencies();
      await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/base' });

      await writeFile(path.join(repo, 'a.ts'), 'export function parse(input: string): string { return input; }\nexport function emitAll(): void {}\n');
      // A new file makes the orientation observable: a swapped diff would call it `removed`.
      await writeFile(path.join(repo, 'c.ts'), 'export function later(): void {}\n');
      await git('add', '.');
      await git('commit', '-m', 'head');
      await promote('refs/heads/main', 'HEAD');
      await dependencies.structuralIndex!({ path: repo, ref: 'refs/heads/main' });

      const impact = await dependencies.structuralImpact!({
        path: repo,
        baseRef: 'refs/heads/base',
        headRef: 'refs/heads/main',
        limit: 10,
      });
      // a.ts changed, c.ts is new, and nothing else moved.
      expect(impact.changeSet).toEqual({
        changes: [
          { path: 'a.ts', change: 'modified' },
          { path: 'c.ts', change: 'added' },
        ],
        truncated: false,
      });
      expect(impact.impact.basis).toBe('imports-only');
      expect(impact.impact.targets.map((target) => target.path)).toEqual(['a.ts', 'c.ts']);
      expect(impact.impact.targets[0]).toMatchObject({
        path: 'a.ts',
        dependents: [{ path: 'b.ts', specifier: './a.js', resolution: 'heuristic' }],
        dependentsTruncated: false,
      });
      expect(impact.impact.targets[0]!.symbols.map((symbol) => symbol.name)).toEqual(['parse', 'emitAll']);
      expect(impact.impact.missingPaths).toEqual([]);

      // One generation against itself is an empty answer, not a refusal.
      const unchanged = await dependencies.structuralImpact!({
        path: repo,
        baseRef: 'refs/heads/main',
        headRef: 'refs/heads/main',
        limit: 10,
      });
      expect(unchanged.changeSet).toEqual({ changes: [], truncated: false });
      expect(unchanged.impact.targets).toEqual([]);
      expect(unchanged.impact.missingPaths).toEqual([]);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the resolved canonical data path for fallback install and prune services', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-canonical-data-dir-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    const source = path.join(root, 'source-skill');
    const defaultStore = path.join(home, '.local', 'share', 'unified-mpc');
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'SKILL.md'), '---\nname: path-skill\ndescription: path skill\n---\n# Path\n', 'utf8');

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      const installed = await dependencies.installSkill?.({
        name: 'path-skill',
        source,
        targets: ['unified-mpc'],
        scope: 'global',
      });
      expect(installed).toMatchObject({ ok: true });
      expect(existsSync(path.join(canonical, 'extensions', 'skills', 'path-skill'))).toBe(true);
      expect(existsSync(path.join(defaultStore, 'extensions', 'skills', 'path-skill'))).toBe(false);

      const pruned = await dependencies.pruneSkill?.({
        name: 'path-skill',
        targets: ['unified-mpc'],
        scope: 'global',
      });
      expect(pruned).toMatchObject({ ok: true });
      expect(existsSync(path.join(canonical, 'extensions', 'skills', 'path-skill'))).toBe(false);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses persisted extension settings in runCli fallback prune skill handlers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-fallback-prune-settings-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    const source = path.join(root, 'source-skill');
    const disabledRoot = path.join(home, '.agents', 'skills');
    const disabledCopy = path.join(disabledRoot, 'path-skill');
    const reportedCopy = path.join(home, '.omp', 'skills', 'path-skill');
    await mkdir(source, { recursive: true });
    await mkdir(canonical, { recursive: true });
    await writeFile(path.join(source, 'SKILL.md'), '---\nname: path-skill\ndescription: path skill\n---\n# Path\n', 'utf8');
    for (const dir of [disabledCopy, reportedCopy]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '---\nname: path-skill\ndescription: legacy path skill\n---\n# Legacy\n', 'utf8');
    }
    const database = new SqliteDatabase(path.join(canonical, 'unified-mpc.sqlite'));
    new SqliteSettingsRepository(database).set(EXTENSIONS_SETTINGS_KEY, JSON.stringify({
      mode: 'enable_all',
      disabledSkillRoots: [disabledRoot],
    }));
    database.close();

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      const installed = await dependencies.installSkill({
        name: 'path-skill',
        source,
        targets: ['unified-mpc'],
        scope: 'global',
      });
      expect(installed).toMatchObject({ ok: true });
      const fallbackDependencies = { ...dependencies };
      delete fallbackDependencies.pruneSkill;
      const output: string[] = [];
      const code = await runCli(['prune', 'skill', 'path-skill'], {
        ...fallbackDependencies,
        write: (text) => output.push(text),
      });
      expect(code).toBe(0);
      expect(output[0]).toContain('Pruned skill "path-skill"');
      expect(output.join('\n')).toContain(reportedCopy);
      expect(output.join('\n')).not.toContain(disabledCopy);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records legacy guard audit through the runCli fallback prune server handler', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-fallback-prune-server-audit-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      const fallbackDependencies = { ...dependencies };
      delete fallbackDependencies.pruneServer;
      const errors: string[] = [];
      const code = await runCli(['prune', 'server', 'legacy-server', '--targets', 'cursor'], {
        ...fallbackDependencies,
        writeError: (text) => errors.push(text),
      });
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain('blocked');

      const audit = await dependencies.legacyExtensionAudit?.({ limit: 10 });
      expect(audit).toMatchObject({ ok: true });
      if (audit?.ok) {
        expect(audit.value.events).toEqual([
          expect.objectContaining({
            extensionKind: 'mcp',
            client: 'cursor',
            operation: 'remove',
            outcome: 'blocked',
            resultCode: 'PERMISSION_DENIED',
          }),
        ]);
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails visibly before creating a fresh canonical DB when a historical HOME DB contains gateway settings', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-storage-drift-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    const historicalRoot = path.join(home, '.local', 'share', 'unified-mpc');
    await mkdir(historicalRoot, { recursive: true });
    const historicalPath = path.join(historicalRoot, 'unified-mpc.sqlite');
    const historical = new DatabaseSync(historicalPath);
    try {
      historical.exec('CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);');
      historical.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
        'cloudflare_public_url',
        'https://historical.example.test',
      );
    } finally {
      historical.close();
    }

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      await expect(dependencies.workspaceList()).rejects.toThrow(/STORAGE_IDENTITY_DRIFT:/u);
      expect(existsSync(path.join(canonical, 'unified-mpc.sqlite'))).toBe(false);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails visibly when the canonical SQLite file exists but cannot be inspected', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-storage-corrupt-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    await mkdir(canonical, { recursive: true });
    await writeFile(path.join(canonical, 'unified-mpc.sqlite'), 'not sqlite', 'utf8');

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      await expect(dependencies.workspaceList()).rejects.toThrow(/STORAGE_IDENTITY_UNAVAILABLE:/u);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to sync the policy block when the persisted extensions settings cannot be read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-sync-settings-unreadable-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    await mkdir(canonical, { recursive: true });
    await writeFile(path.join(canonical, 'unified-mpc.sqlite'), 'not sqlite', 'utf8');

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      const result = await dependencies.sync?.(['opencode']);
      expect(result?.ok).toBe(false);
      if (result !== undefined && !result.ok) {
        expect(result.error.message).toMatch(/persisted extensions settings cannot be read/u);
      }
      // The destructive half of #872: never write DEFAULT_POLICIES over a block
      // whose persisted document could not be read.
      expect(existsSync(path.join(home, '.config', 'opencode', 'AGENTS.md'))).toBe(false);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to sync the policy block when the persisted extensions document is malformed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-sync-settings-malformed-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      // Initialise the canonical store, then damage only the extensions row: the
      // DB stays readable, so the parse-time default fallback is what has to be
      // refused here rather than the store read.
      await createDefaultCliDependencies().workspaceList();
      const db = new DatabaseSync(path.join(canonical, 'unified-mpc.sqlite'));
      try {
        const write = db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        );
        for (const damaged of ['{not json', '[]', 'null', '"just a string"']) {
          write.run('extensions', damaged);
          const result = await createDefaultCliDependencies().sync?.(['opencode']);
          expect(result?.ok).toBe(false);
          if (result !== undefined && !result.ok) {
            expect(result.error.message).toMatch(/persisted extensions settings cannot be read/u);
          }
          // The destructive half of #872: never write DEFAULT_POLICIES over a
          // block whose persisted document could not be used.
          expect(existsSync(path.join(home, '.config', 'opencode', 'AGENTS.md'))).toBe(false);
        }
      } finally {
        db.close();
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recovers historical storage through the default CLI dependency without opening the guarded workspace DB first', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-storage-recover-'));
    const canonical = path.join(root, 'canonical');
    const home = path.join(root, 'home');
    const historicalRoot = path.join(home, '.local', 'share', 'unified-mpc');
    await mkdir(historicalRoot, { recursive: true });
    const historicalPath = path.join(historicalRoot, 'unified-mpc.sqlite');
    const historical = new DatabaseSync(historicalPath);
    try {
      historical.exec(`
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY NOT NULL,
          display_name TEXT NOT NULL,
          root_path TEXT NOT NULL UNIQUE,
          real_root_path TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE settings (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY NOT NULL
        );
      `);
      historical.prepare('INSERT INTO schema_migrations (id) VALUES (?)').run('001_initial');
      historical.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
        'cloudflare_public_url',
        'https://historical.example.test',
      );
    } finally {
      historical.close();
    }

    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = canonical;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');

    try {
      const dependencies = createDefaultCliDependencies();
      const result = await dependencies.storageRecover?.();
      expect(result).toMatchObject({
        status: 'recovered',
        sourcePath: historicalPath,
        destinationPath: path.join(canonical, 'unified-mpc.sqlite'),
        provenancePath: expect.any(String),
      });
      await expect(dependencies.workspaceList()).resolves.toEqual([]);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('projects canonical harness contracts through CLI tools list', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mcp-cli-tools-'));
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = dataPath;
    process.env.XDG_DATA_HOME = path.join(dataPath, 'xdg');
    try {
    const dependencies = createDefaultCliDependencies({ runtimeAdmissionIdentity: sourceRuntimeAdmissionIdentity });
    const tools = await dependencies.toolsList?.();
    const bootstrap = tools?.find((tool) => tool.name === 'workspace_bootstrap');
    const prepare = tools?.find((tool) => tool.name === 'prepare_code_change');
    expect(bootstrap).toMatchObject({
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspaceId'] },
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect(prepare).toMatchObject({
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspaceId', 'filePath'] },
      permission: 'READ',
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    } finally {
      await rm(dataPath, { recursive: true, force: true });
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 15_000);

  it('executes CLI harness bootstrap, prepare, and mutation with native Thai-RAG wiring', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-harness-'));
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-data-'));
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = dataPath;
    process.env.XDG_DATA_HOME = path.join(dataPath, 'xdg');
    const components = {
      workerReachable: true,
      sqliteAvailable: true,
      ftsAvailable: true,
      vectorStoreAvailable: true,
      embedderAvailable: true,
      lexicalRetrievalAvailable: true,
      semanticRetrievalAvailable: true,
      activeJobs: [],
    } as const;
    const thaiRagDriver = {
      start: async (): Promise<ReturnType<typeof ok<typeof components>>> => ok(components),
      health: async (): Promise<ReturnType<typeof ok<typeof components>>> => ok(components),
      call: async (tool: string, args: Readonly<Record<string, unknown>>): Promise<Result<unknown>> => {
        if (tool !== 'pre_edit_context') return ok({ ready: true });
        // Emulate the provider contract (#346): the ready verdict names the
        // content it analyzed, so the harness can bind it to the real target.
        const requested = typeof args.file_path === 'string' ? args.file_path : '';
        let content = '';
        try {
          content = await readFile(path.join(root, requested), 'utf8');
        } catch {
          content = '';
        }
        return ok({ content: [{ type: 'text', text: JSON.stringify({
          status: 'ok',
          can_proceed: true,
          evidence_state: 'evidence_available',
          evidence_fresh: true,
          target_sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
          evidence: { code_index: 'available', storage: 'available', cpg: 'available' },
        }) }] });
      },
      stop: async (): Promise<ReturnType<typeof ok<void>>> => ok(undefined),
    };
    const extensions: ExtensionsService = {
      listSkills: async () => ok({ skills: [] }),
      readSkill: async (input) => ok({ id: input.skillId, name: 'ask-matt', description: 'test router', source: 'test', trustTier: 'bundled', path: 'ask-matt/SKILL.md', content: '# Ask Matt' }),
      listMcpServers: async () => ok({ servers: [] }),
      runtimePolicySnapshot: async () => ok({ ready: true, policies: [{ priority: 'P1', id: 'session-start:ask-matt', resourceId: 'ask-matt', resourceType: 'skill', mandatory: true, enforcement: 'EVERY_SESSION', directive: 'Load ask-matt.', source: 'configured', available: true, resolvedResourceId: 'ask-matt' }] }),
      bootstrapMandatoryMcpServers: async () => ok({ ready: true, servers: [] }),
      describeMcpServer: async (input) => err({ code: 'INTERNAL_ERROR', message: `unknown server ${input.server}`, recoverable: true }),
      listMcpResources: async (input) => err({ code: 'INTERNAL_ERROR', message: `unknown server ${input.server}`, recoverable: true }),
      callMcpTool: async () => err({ code: 'INTERNAL_ERROR', message: 'no test MCP server', recoverable: true }),
      close: async () => undefined,
    };
    try {
      await writeFile(path.join(root, 'AGENTS.md'), '# CLI harness rules\\n');
      await mkdir(path.join(root, 'src'), { recursive: true });
      await writeFile(path.join(root, 'src', 'cli.ts'), 'export const cli = false;\n');
      const dependencies = createDefaultCliDependencies({
        runtimeAdmissionIdentity: sourceRuntimeAdmissionIdentity,
        thaiRagDriver,
        extensions,
      });
      const workspace = await dependencies.workspaceAdd(root);
      expect(workspace.ok).toBe(true);
      if (!workspace.ok) return;
      const bootstrap = await dependencies.toolsCall?.('workspace_bootstrap', { workspaceId: workspace.value.id });
      expect(bootstrap).toMatchObject({ ok: true, value: { structuredContent: { ready: true } } });
      const prepared = await dependencies.toolsCall?.('prepare_code_change', { workspaceId: workspace.value.id, filePath: 'src/cli.ts' });
      expect(prepared).toMatchObject({ ok: true, value: { structuredContent: { ready: true, filePath: 'src/cli.ts' } } });
      const mutation = await dependencies.toolsCall?.('write_file', {
        workspaceId: workspace.value.id,
        path: 'src/cli.ts',
        content: 'export const cli = true;\\n',
      });
      expect(mutation).toMatchObject({ ok: true, value: { structuredContent: { path: 'src/cli.ts' } } });
      await expect(readFile(path.join(root, 'src/cli.ts'), 'utf8')).resolves.toBe('export const cli = true;\\n');
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
      await rm(dataPath, { recursive: true, force: true });
    }
  }, 30_000);

  it('forwards a valid TRACEPARENT into close gate preview and completion Git probes (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gate-trace-'));
    const dataPath = path.join(root, 'data');
    const projectRoot = path.join(root, 'project');
    const worktreePath = path.join(projectRoot, '.worktrees', 'trace-wt');
    await mkdir(dataPath, { recursive: true });
    await mkdir(worktreePath, { recursive: true });
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const previousTraceparent = process.env.TRACEPARENT;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = path.join(root, 'home');
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    const statusSpy = vi.spyOn(GitAdapter.prototype, 'status').mockResolvedValue(ok({ entries: [] }));
    const runSpy = vi.spyOn(GitAdapter.prototype, 'run').mockImplementation(async (_cwd, args) => ok({
      exitCode: 0,
      stdout: args.includes('rev-parse') ? `${'a'.repeat(40)}\n` : '',
      stderr: '',
    }));
    try {
      const dependencies = createDefaultCliDependencies({ runtimeAdmissionIdentity: sourceRuntimeAdmissionIdentity });
      const added = await dependencies.workspaceAdd(projectRoot);
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const traceId = '5'.repeat(32);
      process.env.TRACEPARENT = `00-${traceId}-${'b'.repeat(16)}-01`;
      const stateDir = path.join(dataPath, 'upgrade-runtime.state-v2');
      await mkdir(stateDir, { recursive: true });
      await writeFile(path.join(stateDir, 'shared.json'), JSON.stringify({
        version: 2,
        plugins: [],
        worktrees: [{
          workspaceId: added.value.id,
          worktreePath,
          ref: 'refs/heads/task',
          owner: 'cli',
          ownerSessionId: 'cli',
          createdAt: new Date().toISOString(),
        }],
      }), 'utf8');

      const result = await dependencies.gateCheck?.({
        kind: 'gate-check',
        phase: 'close',
        workspaceId: added.value.id,
        worktrees: [worktreePath],
        json: false,
        dryRun: true,
      });

      expect(result).toMatchObject({ ok: true });
      expect(statusSpy.mock.calls.some(([cwd, , passedTraceId]) => cwd === worktreePath && passedTraceId === traceId)).toBe(true);
      expect(runSpy.mock.calls.some(([cwd, , , , passedTraceId]) => cwd === worktreePath && passedTraceId === traceId)).toBe(true);
    } finally {
      statusSpy.mockRestore();
      runSpy.mockRestore();
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('wires the standalone tools facade to extension services so child MCP inspection is available', async () => {
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-mcp-list-'));
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = dataPath;
    process.env.XDG_DATA_HOME = path.join(dataPath, 'xdg');
    try {
      const dependencies = createDefaultCliDependencies({ runtimeAdmissionIdentity: sourceRuntimeAdmissionIdentity });
      const result = await dependencies.toolsCall?.('mcp_list', {});
      expect(result).toMatchObject({ ok: true });
    } finally {
      await rm(dataPath, { recursive: true, force: true });
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 15_000);
});

describe('CLI execution dispatcher', () => {
  const baseDependencies: CliDependencies = {
    status: async () => ({ workspaceCount: 1 }),
    workspaceAdd: async () => err({ code: 'INTERNAL_ERROR', message: 'unused', recoverable: true }),
    workspaceList: async () => [],
    mcpStdio: async () => err({ code: 'INTERNAL_ERROR', message: 'unused', recoverable: true }),
    mcpHttp: async () => err({ code: 'INTERNAL_ERROR', message: 'unused', recoverable: true }),
    doctor: async () => ({ checks: [], exitCode: 0 }),
    codexDoctor: async () => ok({ status: { installed: true, binaryPath: '/usr/local/bin/codex', version: '1.0.0' } }),
  };

  it('executes install skill command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      installSkill: async (input) => ok({
        name: input.name,
        installedPaths: ['/home/user/.gemini/antigravity/skills/my-skill/SKILL.md'],
        targets: input.targets,
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['install', 'skill', 'my-skill', '/path/to/skill'], deps);
    expect(code).toBe(0);
    expect(output[0]).toContain('Installed skill "my-skill"');
  });

  it('executes install server command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      installServer: async (input) => ok({
        name: input.name,
        targets: input.targets,
        updatedConfigFiles: ['/home/user/.cline/cline_mcp_settings.json'],
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['install', 'server', 'sqlite', '--command', 'uvx'], deps);
    expect(code).toBe(0);
    expect(output[0]).toContain('Installed server "sqlite"');
  });

  it('executes prune skill command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      pruneSkill: async (input) => ok({
        name: input.name,
        removedPaths: ['/home/user/.gemini/antigravity/skills/my-skill'],
        legacyDuplicates: [{ client: 'cursor', scope: 'global', path: '/home/user/.cursor/skills/my-skill' }],
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['prune', 'skill', 'my-skill'], deps);
    expect(code).toBe(0);
    expect(output[0]).toContain('Pruned skill "my-skill"');
    expect(output[1]).toContain('/home/user/.cursor/skills/my-skill');
  });

  it('executes prune server command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      pruneServer: async (input) => ok({
        name: input.name,
        updatedConfigFiles: ['/home/user/.cline/cline_mcp_settings.json'],
        processTerminated: true,
        removedPaths: [],
        recoveryStatus: 'completed',
        recoveryIds: [],
        legacyDuplicates: [{ source: 'cursor', scope: 'global', path: '/home/user/.cursor/mcp.json' }],
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['prune', 'server', 'sqlite'], deps);
    expect(code).toBe(0);
    expect(output[0]).toContain('Pruned server "sqlite"');
    expect(output[1]).toContain('/home/user/.cursor/mcp.json');
  });

  it('forwards validated TRACEPARENT to install and prune commands, dropping malformed or absent traces (#136)', async () => {
    const traceId = 'f'.repeat(32);
    const captures = {
      installSkill: [] as Record<string, unknown>[],
      installServer: [] as Record<string, unknown>[],
      pruneSkill: [] as Record<string, unknown>[],
      pruneServer: [] as Record<string, unknown>[],
    };
    const deps: CliDependencies = {
      ...baseDependencies,
      installSkill: async (input) => {
        captures.installSkill.push({ ...input });
        return ok({ name: input.name, installedPaths: [], targets: input.targets });
      },
      installServer: async (input) => {
        captures.installServer.push({ ...input });
        return ok({ name: input.name, targets: input.targets, updatedConfigFiles: [] });
      },
      pruneSkill: async (input) => {
        captures.pruneSkill.push({ ...input });
        return ok({ name: input.name, removedPaths: [], legacyDuplicates: [] });
      },
      pruneServer: async (input) => {
        captures.pruneServer.push({ ...input });
        return ok({
          name: input.name,
          updatedConfigFiles: [],
          processTerminated: false,
          removedPaths: [],
          recoveryStatus: 'completed',
          recoveryIds: [],
          legacyDuplicates: [],
        });
      },
      write: () => {},
    };
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      for (const traceparent of [`00-${traceId}-${'a'.repeat(16)}-01`, 'not-a-valid-traceparent', undefined]) {
        if (traceparent === undefined) delete process.env.TRACEPARENT;
        else process.env.TRACEPARENT = traceparent;
        expect(await runCli(['install', 'skill', 'my-skill', '/path/to/skill'], deps)).toBe(0);
        expect(await runCli(['install', 'server', 'sqlite', '--command', 'uvx'], deps)).toBe(0);
        expect(await runCli(['prune', 'skill', 'my-skill'], deps)).toBe(0);
        expect(await runCli(['prune', 'server', 'sqlite'], deps)).toBe(0);
      }
    } finally {
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
    }
    for (const captured of Object.values(captures)) {
      expect(captured).toHaveLength(3);
      expect(captured[0]).toMatchObject({ traceId });
      expect(captured[1]).not.toHaveProperty('traceId');
      expect(captured[2]).not.toHaveProperty('traceId');
    }
  });

  it('executes sync command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      sync: async () => ok({
        updatedFiles: ['/home/user/.cursor/rules/00-mandatory-policy.mdc'],
        compiledPolicy: '<!-- MCP-POLICY-START -->',
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['sync'], deps);
    expect(code).toBe(0);
    expect(output[0]).toContain('Synchronized policy across 1 file(s)');
  });

  it('executes sync command forwarding workspaceRoot', async () => {
    let capturedTargets: readonly string[] | undefined;
    let capturedWorkspace: string | undefined;
    const deps: CliDependencies = {
      ...baseDependencies,
      sync: async (targets, workspaceRoot) => {
        capturedTargets = targets;
        capturedWorkspace = workspaceRoot;
        return ok({ updatedFiles: ['/tmp/test/AGENTS.md'] });
      },
      write: () => {},
    };

    const code = await runCli(['sync', '--targets', 'cline', '--workspace', '/custom/workspace'], deps);
    expect(code).toBe(0);
    expect(capturedTargets).toEqual(['cline']);
    expect(capturedWorkspace).toBe('/custom/workspace');
  });

  it('executes storage recover command and prints provenance', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      storageRecover: async () => ({
        status: 'recovered',
        sourcePath: '/home/user/.local/share/unified-mpc/unified-mpc.sqlite',
        destinationPath: '/srv/unified-mpc/unified-mpc.sqlite',
        canonicalBackupId: null,
        sourceBackupId: 'backup-source',
        migratedBackupId: 'backup-migrated',
        provenancePath: '/srv/unified-mpc/storage-recovery.json',
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['storage', 'recover'], deps);
    expect(code).toBe(0);
    expect(output).toEqual([
      'storage recovered: /home/user/.local/share/unified-mpc/unified-mpc.sqlite -> /srv/unified-mpc/unified-mpc.sqlite',
      'provenance: /srv/unified-mpc/storage-recovery.json',
    ]);
  });

  it('executes storage metrics with bounded physical-space evidence', async () => {
    const output: string[] = [];
    const metrics = {
      measuredAt: '2026-11-03T21:00:00.000Z',
      inMemory: false,
      databasePath: '/srv/unified-mpc/unified-mpc.sqlite',
      databaseBytes: 12_345_678,
      walBytes: 4_096,
      shmBytes: 32_768,
      pageSizeBytes: 4096,
      pageCount: 3014,
      freelistCount: 12,
      freelistBytes: 49_152,
      liveBytes: 12_296_526,
      freelistRatio: 12 / 3014,
      checkpoint: { mode: 'passive', busy: false, walPages: 1, checkpointedPages: 1, truncated: false },
      compactionRecommended: false,
      compactionReason: null,
    };
    const deps: CliDependencies = {
      ...baseDependencies,
      storageMetrics: async () => metrics,
      write: (text) => output.push(text),
    };

    const code = await runCli(['storage', 'metrics'], deps);
    expect(code).toBe(0);
    expect(output).toEqual([
      'database\t/srv/unified-mpc/unified-mpc.sqlite',
      'bytes\tdb=12345678 wal=4096 shm=32768 live=12296526',
      'pages\tsize=4096 count=3014 freelist=12 (49152 bytes, 0.0040)',
      'checkpoint\tmode=passive busy=false walPages=1 checkpointedPages=1 truncated=false',
      'compaction\trecommended=false reason=none',
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['storage', 'metrics', '--json'], {
      ...baseDependencies,
      storageMetrics: async () => metrics,
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(json).toHaveLength(1);
    expect(JSON.parse(json[0] ?? '{}')).toEqual(metrics);
  });

  it('reports unavailable and failing storage metrics without crashing the CLI dispatcher', async () => {
    const errors: string[] = [];
    const unavailable = await runCli(['storage', 'metrics'], { ...baseDependencies, writeError: (text) => errors.push(text) });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Storage metrics service is not available']);

    const thrown: string[] = [];
    const failed = await runCli(['storage', 'metrics'], {
      ...baseDependencies,
      storageMetrics: async () => { throw new Error('database is locked'); },
      writeError: (text) => thrown.push(text),
    });
    expect(failed).toBe(1);
    expect(thrown).toEqual(['database is locked']);
  });

  it('advances the canonical revision index for an exact Git ref', async () => {
    const output: string[] = [];
    const seen: Array<{ ref: string; repositoryId?: string }> = [];
    const report = {
      status: 'promoted' as const,
      repositoryId: 'repo:v1:abc',
      targetRef: 'refs/remotes/origin/main',
      commitSha: 'c'.repeat(40),
      gitTreeOid: 'd'.repeat(40),
      unifiedTreeOid: 'e'.repeat(64),
      revisionId: 'rev:v1:f',
      manifestId: 'man:v1:1',
      reuse: { reusedPaths: ['a.ts', 'b.ts'], newPaths: ['c.ts'], renamedPaths: [], deletedPaths: [] },
      artifacts: { status: 'registered' as const, registered: 1, reused: 2, unclassified: [] },
    };
    const deps: CliDependencies = {
      ...baseDependencies,
      indexRevisionAdvance: async (input) => {
        seen.push(input);
        return report;
      },
      write: (text) => output.push(text),
    };

    const code = await runCli(['index', 'revision', 'advance'], deps);
    expect(code).toBe(0);
    expect(seen).toEqual([{ ref: 'refs/remotes/origin/main' }]);
    expect(output).toHaveLength(1);
    expect(output[0]?.split('\n')).toEqual([
      'canonical refs/remotes/origin/main: promoted',
      `commit ${'c'.repeat(40)}`,
      `tree ${'d'.repeat(40)}`,
      'manifest man:v1:1',
      'repository repo:v1:abc',
      'reuse reused=2 new=1 renamed=0 deleted=0',
      'artifacts reused=2 registered=1 unclassified=0',
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'revision', 'advance', '--ref', 'refs/heads/main', '--json'], {
      ...baseDependencies,
      indexRevisionAdvance: async (input) => {
        seen.push(input);
        return report;
      },
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(seen.at(-1)).toEqual({ ref: 'refs/heads/main' });
    expect(JSON.parse(json[0] ?? '{}')).toEqual(report);
  });

  it('fails the canonical index command on refusal, conflict and an unavailable service', async () => {
    const errors: string[] = [];
    const unavailable = await runCli(['index', 'revision', 'advance'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'revision', 'advance'], {
      ...baseDependencies,
      indexRevisionAdvance: async () => ({ status: 'refused', targetRef: 'refs/remotes/origin/main', reason: 'no remote' }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['canonical refs/remotes/origin/main: refused\nreason no remote']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'revision', 'advance'], {
      ...baseDependencies,
      indexRevisionAdvance: async () => { throw new Error('git is not installed'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['git is not installed']);
  });

  it('forwards validated CLI TRACEPARENT into canonical index Git probes (#136)', async () => {
    let root: string | undefined;
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const previousTraceparent = process.env.TRACEPARENT;
    const previousCwd = process.cwd();
    try {
      root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-index-trace-'));
      const repo = path.join(root, 'repo');
      await mkdir(repo, { recursive: true });
      const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', args, { cwd: repo })).stdout;
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
      await writeFile(path.join(repo, 'a.ts'), 'export const a = 1;\n');
      await git('add', '.');
      await git('commit', '-m', 'first');
      process.env.UNIFIED_MPC_DATA_PATH = root;
      process.env.HOME = path.join(root, 'home');
      process.env.XDG_DATA_HOME = path.join(root, 'xdg');
      process.chdir(repo);
      const dependencies = createDefaultCliDependencies();
      const capture = await installFakeGitTraceCapture();
      try {
        const run = async (): Promise<number> => runCli(
          ['index', 'revision', 'advance', '--ref', 'refs/heads/main', '--json'],
          { ...dependencies, write: () => {}, writeError: () => {} },
        );
        const traceId = 'c'.repeat(32);
        capture.setAmbient(`00-${traceId}-${'b'.repeat(16)}-01`);
        expect(await run()).toBe(0);
        const validLines = await capture.lines();
        expect(validLines.length).toBeGreaterThan(0);
        expect(validLines.every((line) => new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`).test(line))).toBe(true);

        const beforeMalformed = validLines.length;
        capture.setAmbient('not-a-traceparent');
        expect(await run()).toBe(0);
        const malformedLines = (await capture.lines()).slice(beforeMalformed);
        expect(malformedLines.length).toBeGreaterThan(0);
        expect(malformedLines.every((line) => line === 'UPPER=')).toBe(true);

        const beforeAbsent = beforeMalformed + malformedLines.length;
        delete process.env.TRACEPARENT;
        delete process.env.traceparent;
        delete process.env.TraceParent;
        expect(await run()).toBe(0);
        const absentLines = (await capture.lines()).slice(beforeAbsent);
        expect(absentLines.length).toBeGreaterThan(0);
        expect(absentLines.every((line) => line === 'UPPER=')).toBe(true);
      } finally {
        await capture.restore();
        process.chdir(previousCwd);
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('reports canonical store status and exits non-zero when degraded', async () => {
    const report = {
      status: 'healthy' as const,
      refs: [{
        ref: 'refs/remotes/origin/main',
        manifestId: 'man:v1:abc',
        commitSha: 'c'.repeat(40),
        treeOid: 'd'.repeat(40),
        manifestCreatedAt: '2026-10-17T00:00:00.000Z',
        manifestEntryCount: 1,
        manifestExists: true,
        pinned: false,
        pinReasons: [],
      }],
      overlays: [],
      jobs: [],
      manifestCount: 1,
      pinCount: 0,
      refCount: 1,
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
    const output: string[] = [];
    const seen: string[] = [];
    const code = await runCli(['index', 'status'], {
      ...baseDependencies,
      canonicalStatus: async () => {
        seen.push('canonicalStatus');
        return report;
      },
      write: (text) => output.push(text),
    });
    expect(code).toBe(0);
    expect(seen).toEqual(['canonicalStatus']);
    expect(output[0]?.split('\n')).toEqual([
      'canonical store: healthy',
      'refs 1',
      `  refs/remotes/origin/main man:v1:abc commit ${'c'.repeat(40)} tree ${'d'.repeat(40)} entries 1`,
      'manifests 1',
      'pins 0',
      'overlays 0',
      'quarantined 0',
      'active-jobs 0',
      'dangling-refs 0',
      'missing-overlay-bases 0',
      'orphaned-pins 0',
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'status', '--json'], {
      ...baseDependencies,
      canonicalStatus: async () => report,
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual(report);

    const degraded: string[] = [];
    const degradedCode = await runCli(['index', 'status'], {
      ...baseDependencies,
      canonicalStatus: async () => ({ ...report, status: 'degraded', orphanedPins: ['man:v1:orphan'] }),
      write: (text) => degraded.push(text),
    });
    expect(degradedCode).toBe(1);
    expect(degraded[0]).toContain('canonical store: degraded');
    expect(degraded[0]).toContain('orphaned-pins 1\n  man:v1:orphan');
  });

  it('fails the canonical status command when the service is unavailable or throws', async () => {
    const errors: string[] = [];
    const unavailable = await runCli(['index', 'status'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'status'], {
      ...baseDependencies,
      canonicalStatus: async () => { throw new Error('STORAGE_IDENTITY_DRIFT: recovery required'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['STORAGE_IDENTITY_DRIFT: recovery required']);
  });

  it('lists durable index jobs with the recorded counters and forwards the filter', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const listing = {
      jobs: [{
        jobId: 'idx_umcp_live',
        workspaceId,
        ownerId: 'unified-mpc:42',
        status: 'running' as const,
        force: false,
        reindexReason: 'explicit_request' as const,
        startedAt: '2026-11-07T06:29:44.560Z',
        progressAt: '2026-11-07T06:32:43.594Z',
        indexedFiles: 120,
        skippedFiles: 4,
        totalFiles: 700,
      }],
      totalRowCount: 1,
      matchingRowCount: 1,
      legacyRowCount: 0,
    };
    const seen: Array<{ workspaceId?: string; limit?: number }> = [];
    const output: string[] = [];
    const code = await runCli(['index', 'job', 'list', '--workspace', workspaceId, '--limit', '5'], {
      ...baseDependencies,
      indexJobList: async (input) => {
        seen.push(input);
        return listing;
      },
      write: (text) => output.push(text),
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ workspaceId, limit: 5 }]);
    expect(output[0]?.split('\n')).toEqual([
      'jobs 1',
      `  idx_umcp_live running workspace ${workspaceId} owner unified-mpc:42`
        + ' reason explicit_request started 2026-11-07T06:29:44.560Z progress 2026-11-07T06:32:43.594Z',
      '    files indexed=120 skipped=4 total=700',
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'job', 'list', '--json'], {
      ...baseDependencies,
      indexJobList: async () => listing,
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual(listing);
  });

  it('fails the index job list command when the ledger is unavailable or unreadable', async () => {
    const errors: string[] = [];
    const unavailable = await runCli(['index', 'job', 'list'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Index job ledger is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'job', 'list'], {
      ...baseDependencies,
      indexJobList: async () => { throw new Error('Thai-RAG index job ledger is unreadable'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['Thai-RAG index job ledger is unreadable']);
  });

  it('reports logical canonical-space counts without claiming physical bytes', async () => {
    const report = {
      status: 'measured' as const,
      manifests: {
        total: 2,
        retained: 1,
        prunable: 1,
        retainedManifestIds: ['man:v1:live'],
        prunableManifestIds: ['man:v1:orphan'],
      },
      artifacts: {
        total: 2,
        reachable: 1,
        unreferenced: 1,
        unreferencedHashes: ['a'.repeat(64)],
        bytesMeasurable: false,
        reachableBytes: null,
        unreferencedBytes: null,
      },
    };
    const output: string[] = [];
    const seen: string[] = [];
    const code = await runCli(['index', 'space'], {
      ...baseDependencies,
      canonicalLogicalSpace: async () => {
        seen.push('canonicalLogicalSpace');
        return report;
      },
      write: (text) => output.push(text),
    });
    expect(code).toBe(0);
    expect(seen).toEqual(['canonicalLogicalSpace']);
    expect(output[0]?.split('\n')).toEqual([
      'logical space: measured',
      'manifests total=2 retained=1 prunable=1',
      'artifacts total=2 reachable=1 unreferenced=1',
      'bytes reachable=unmeasured unreferenced=unmeasured',
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'space', '--json'], {
      ...baseDependencies,
      canonicalLogicalSpace: async () => report,
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual(report);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'space'], {
      ...baseDependencies,
      canonicalLogicalSpace: async () => ({ status: 'refused' as const, reason: 'missing root manifest man:v1:gone' }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['refused missing root manifest man:v1:gone']);
  });

  it('fails the logical space command when the service is unavailable or throws', async () => {
    const errors: string[] = [];
    const unavailable = await runCli(['index', 'space'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'space'], {
      ...baseDependencies,
      canonicalLogicalSpace: async () => { throw new Error('CONFLICT: indexing is running'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['CONFLICT: indexing is running']);
  });

  it('lists stored canonical revisions and fails like every other index command', async () => {
    const revision = {
      manifestId: `man:v1:${'a'.repeat(64)}`,
      repositoryId: 'repo_abc123',
      revisionId: `rev:v1:${'b'.repeat(64)}`,
      commitSha: 'c'.repeat(40),
      treeOid: 'd'.repeat(40),
      targetRef: 'refs/remotes/origin/main',
      entryCount: 695,
      createdAt: '2026-10-17T00:00:00.000Z',
      refs: ['refs/remotes/origin/main'],
      pins: [],
      overlayGoalIds: [],
      indexJobOperationIds: [],
    };

    const output: string[] = [];
    const code = await runCli(['index', 'revision', 'list'], {
      ...baseDependencies,
      canonicalRevisionList: async () => ({ revisions: [revision], total: 1 }),
      write: (text) => output.push(text),
    });
    expect(code).toBe(0);
    expect(output[0]?.split('\n')).toEqual([
      'revisions 1',
      `  ${revision.manifestId} commit ${revision.commitSha} tree ${revision.treeOid} entries 695 created 2026-10-17T00:00:00.000Z`,
      '    refs refs/remotes/origin/main',
    ]);

    const empty: string[] = [];
    const emptyCode = await runCli(['index', 'revision', 'list'], {
      ...baseDependencies,
      canonicalRevisionList: async () => ({ revisions: [], total: 0 }),
      write: (text) => empty.push(text),
    });
    expect(emptyCode).toBe(0);
    expect(empty).toEqual(['revisions 0']);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'revision', 'list', '--json'], {
      ...baseDependencies,
      canonicalRevisionList: async () => ({ revisions: [revision], total: 1 }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({ revisions: [revision], total: 1 });

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'revision', 'list'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'revision', 'list'], {
      ...baseDependencies,
      canonicalRevisionList: async () => { throw new Error('STORAGE_IDENTITY_DRIFT: recovery required'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['STORAGE_IDENTITY_DRIFT: recovery required']);
  });

  it('pins and unpins operator revisions and fails like every other index command', async () => {
    const manifestId = `man:v1:${'a'.repeat(64)}`;
    const seen: Array<{ action: string; manifestId: string; note?: string }> = [];
    const output: string[] = [];
    const code = await runCli(['index', 'revision', 'pin', manifestId, '--note', 'keep for audit'], {
      ...baseDependencies,
      canonicalRevisionPin: async (input) => {
        seen.push(input);
        return { manifestId, action: 'pinned', pins: ['user-pin'] };
      },
      write: (text) => output.push(text),
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ action: 'pin', manifestId, note: 'keep for audit' }]);
    expect(output).toEqual([`pinned ${manifestId} reason user-pin\npins user-pin`]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'revision', 'unpin', manifestId, '--json'], {
      ...baseDependencies,
      canonicalRevisionPin: async (input) => ({ manifestId: input.manifestId, action: 'unpinned', pins: [] }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({ manifestId, action: 'unpinned', pins: [] });

    const usage: string[] = [];
    const usageCode = await runCli(['index', 'revision', 'pin'], {
      ...baseDependencies,
      writeError: (text) => usage.push(text),
    });
    expect(usageCode).toBe(2);
    expect(usage[0]).toContain('index revision pin <manifest-id>');

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'revision', 'pin', manifestId], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'revision', 'pin', manifestId], {
      ...baseDependencies,
      canonicalRevisionPin: async () => { throw new Error(`unknown revision manifest: ${manifestId}`); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual([`unknown revision manifest: ${manifestId}`]);
  });

  it('plans a revision prune in dry-run mode and fails like every other index command', async () => {
    const stale = `man:v1:${'a'.repeat(64)}`;
    const live = `man:v1:${'b'.repeat(64)}`;
    const outputs: string[] = [];
    let seenDryRun: boolean | undefined;
    const code = await runCli(['index', 'revision', 'prune', '--dry-run'], {
      ...baseDependencies,
      indexRevisionPrune: async (input) => {
        seenDryRun = input.dryRun;
        return {
          status: 'planned',
          pruneable: [stale],
          removed: [],
          retained: [{ manifestId: live, reason: 'canonical-ref' }],
        };
      },
      write: (text) => outputs.push(text),
    });
    expect(code).toBe(0);
    expect(seenDryRun).toBe(true);
    expect(outputs).toEqual([
      `planned (dry-run) pruneable 1 retained 1\nprune ${stale}\nretain ${live} canonical-ref`,
    ]);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'revision', 'prune', '--dry-run', '--json'], {
      ...baseDependencies,
      indexRevisionPrune: async () => ({ status: 'planned', pruneable: [], removed: [], retained: [] }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({ status: 'planned', pruneable: [], removed: [], retained: [] });

    const usage: string[] = [];
    const usageCode = await runCli(['index', 'revision', 'prune'], {
      ...baseDependencies,
      writeError: (text) => usage.push(text),
    });
    expect(usageCode).toBe(2);
    expect(usage[0]).toContain('index revision prune --dry-run|--apply');

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'revision', 'prune', '--dry-run'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'revision', 'prune', '--dry-run'], {
      ...baseDependencies,
      indexRevisionPrune: async () => { throw new Error('canonical store is unreadable'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['canonical store is unreadable']);

    const applied: string[] = [];
    let seenApplyDryRun: boolean | undefined;
    const appliedCode = await runCli(['index', 'revision', 'prune', '--apply'], {
      ...baseDependencies,
      indexRevisionPrune: async (input) => {
        seenApplyDryRun = input.dryRun;
        return {
          status: 'planned',
          pruneable: [stale],
          removed: [stale],
          retained: [{ manifestId: live, reason: 'canonical-ref' }],
        };
      },
      write: (text) => applied.push(text),
    });
    expect(appliedCode).toBe(0);
    expect(seenApplyDryRun).toBe(false);
    expect(applied).toEqual([
      `applied pruneable 1 removed 1 retained 1\nremoved ${stale}\nretain ${live} canonical-ref`,
    ]);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'revision', 'prune', '--apply'], {
      ...baseDependencies,
      indexRevisionPrune: async () => ({
        status: 'refused',
        reason: 'gc lease held by other_gc until 2026-11-04T00:15:00.000Z',
      }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['refused gc lease held by other_gc until 2026-11-04T00:15:00.000Z']);
  });

  it('plans an index GC cycle in dry-run mode with the safety verdict exit code', async () => {
    const content = 'a'.repeat(64);
    const artifactKey = `file:v1:${'b'.repeat(64)}`;
    const outputs: string[] = [];
    let seenDryRun: boolean | undefined;
    let seenGraceMs: number | undefined;
    const code = await runCli(['index', 'gc', '--dry-run'], {
      ...baseDependencies,
      indexGc: async (input) => {
        seenDryRun = input.dryRun;
        seenGraceMs = input.graceMs;
        return {
          status: 'planned',
          reachable: [content],
          unreachable: [content],
          unreachableArtifacts: [{ repositoryId: 'repo_abc123', artifactKey }],
          quarantined: [],
          quarantinedArtifacts: [],
        };
      },
      write: (text) => outputs.push(text),
    });
    expect(code).toBe(0);
    expect(seenDryRun).toBe(true);
    // A dry run carries the default window so the report shape stays stable,
    // even though it stamps no deadline.
    expect(seenGraceMs).toBe(604_800_000);
    expect(outputs).toEqual([
      `planned (dry-run) reachable 1 unreachable 1 artifact-unreachable 1\nunreachable ${content}`
        + `\nartifact-unreachable repo_abc123 ${artifactKey}`,
    ]);

    const applied: string[] = [];
    let appliedGraceMs: number | undefined;
    const appliedCode = await runCli(['index', 'gc', '--apply', '--grace', '12h'], {
      ...baseDependencies,
      indexGc: async (input) => {
        appliedGraceMs = input.graceMs;
        return {
          status: 'planned',
          reachable: [content],
          unreachable: [content],
          unreachableArtifacts: [{ repositoryId: 'repo_abc123', artifactKey }],
          quarantined: [content],
          quarantinedArtifacts: [{ repositoryId: 'repo_abc123', artifactKey }],
        };
      },
      write: (text) => applied.push(text),
    });
    expect(appliedCode).toBe(0);
    expect(appliedGraceMs).toBe(43_200_000);
    expect(applied).toEqual([
      `applied quarantined 1 artifact-quarantined 1\nquarantined ${content}`
        + `\nartifact-quarantined repo_abc123 ${artifactKey}`,
    ]);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'gc', '--dry-run'], {
      ...baseDependencies,
      indexGc: async () => ({ status: 'refused', reason: 'no reachability roots supplied' }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['refused no reachability roots supplied']);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'gc', '--dry-run', '--json'], {
      ...baseDependencies,
      indexGc: async () => ({ status: 'refused', reason: 'missing manifests on disk' }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(1);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({ status: 'refused', reason: 'missing manifests on disk' });

    const usage: string[] = [];
    const usageCode = await runCli(['index', 'gc'], {
      ...baseDependencies,
      writeError: (text) => usage.push(text),
    });
    expect(usageCode).toBe(2);
    expect(usage[0]).toContain('index gc (--dry-run | --apply');

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'gc', '--dry-run'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'gc', '--dry-run'], {
      ...baseDependencies,
      indexGc: async () => { throw new Error('gc lease fence unreadable'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['gc lease fence unreadable']);
  });

  it('runs one maintenance cycle with the safety verdict exit code', async () => {
    const content = 'c'.repeat(64);

    const completed: string[] = [];
    let seenDryRun: boolean | undefined;
    const completedCode = await runCli(['index', 'maintenance', '--dry-run'], {
      ...baseDependencies,
      indexMaintenance: async (input) => {
        seenDryRun = input.dryRun;
        return {
          status: 'completed',
          gc: {
            status: 'planned',
            reachable: [],
            unreachable: [content],
            unreachableArtifacts: [],
            quarantined: [],
            quarantinedArtifacts: [],
          },
          compaction: { status: 'planned', reason: 'pressure-justified' },
          verification: { status: 'healthy', danglingRefs: [], missingOverlays: [], orphanedPins: [], manifests: [] },
          tookFence: true,
          tookAdmission: true,
        };
      },
      write: (text) => completed.push(text),
    });
    expect(completedCode).toBe(0);
    expect(seenDryRun).toBe(true);
    expect(completed).toEqual([
      'completed (dry-run) verification healthy manifests 0'
        + '\ncompaction planned (pressure-justified)'
        + `\nplanned (dry-run) reachable 0 unreachable 1 artifact-unreachable 0\nunreachable ${content}`,
    ]);

    const applied: string[] = [];
    let appliedDryRun: boolean | undefined;
    const appliedCode = await runCli(['index', 'maintenance', '--apply'], {
      ...baseDependencies,
      indexMaintenance: async (input) => {
        appliedDryRun = input.dryRun;
        return { status: 'skipped', reason: 'below-threshold', tookFence: true, tookAdmission: false };
      },
      write: (text) => applied.push(text),
    });
    expect(appliedCode).toBe(0);
    expect(appliedDryRun).toBe(false);
    expect(applied).toEqual(['skipped below-threshold']);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'maintenance', '--apply'], {
      ...baseDependencies,
      indexMaintenance: async () => ({
        status: 'refused',
        reason: 'headroom-insufficient',
        detail: 'required 276824064 bytes free 10485760',
        tookFence: false,
        tookAdmission: false,
      }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['refused headroom-insufficient: required 276824064 bytes free 10485760']);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'maintenance', '--dry-run', '--json'], {
      ...baseDependencies,
      indexMaintenance: async () => ({ status: 'skipped', reason: 'reader-pressure', tookFence: true, tookAdmission: false }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({
      status: 'skipped',
      reason: 'reader-pressure',
      tookFence: true,
      tookAdmission: false,
    });

    const usage: string[] = [];
    const usageCode = await runCli(['index', 'maintenance'], {
      ...baseDependencies,
      writeError: (text) => usage.push(text),
    });
    expect(usageCode).toBe(2);
    expect(usage[0]).toContain('index maintenance (--dry-run | --apply');

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'maintenance', '--dry-run'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'maintenance', '--dry-run'], {
      ...baseDependencies,
      indexMaintenance: async () => { throw new Error('maintenance fence unreadable'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['maintenance fence unreadable']);
  });

  it('gates a real maintenance cycle on pressure and the shared GC fence', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-maintenance-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      const lease = new GcLeaseStore(canonical);
      const quarantine = new ArtifactQuarantineStore(canonical);

      // A foreign holder must refuse the cycle before GC touches the store,
      // proving the command shares the U28 fence with the GC verbs.
      const acquired = await lease.acquire({ ownerId: 'other_gc', now: new Date(), ttlMs: 60_000 });
      if (acquired.status !== 'granted') throw new Error(`expected a granted lease, got ${acquired.status}`);
      const refused: string[] = [];
      const refusedCode = await runCli(['index', 'maintenance', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => refused.push(text),
        writeError: () => undefined,
      });
      expect(refusedCode).toBe(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatch(/^refused fence-acquire-failed: held by other_gc until \d{4}-\d{2}-\d{2}T/);
      expect(await quarantine.list()).toEqual([]);
      // The refused cycle never owned the fence, so it must not release it.
      expect((await lease.read())?.ownerId).toBe('other_gc');
      await lease.release({ ownerId: 'other_gc', generation: acquired.generation });

      // A fresh database has no freelist pressure, so the gate skips: the
      // command exposes the cycle's decision instead of forcing GC through it.
      for (const mode of ['--dry-run', '--apply'] as const) {
        const output: string[] = [];
        const errors: string[] = [];
        const code = await runCli(['index', 'maintenance', mode], {
          ...createDefaultCliDependencies(),
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        });
        expect(errors, errors.join('\n')).toEqual([]);
        expect(code, output.join('\n')).toBe(0);
        expect(output).toEqual(['skipped below-threshold']);
        expect(await quarantine.list()).toEqual([]);
        // The cycle released its own fence, so the next run is not blocked.
        expect(await lease.read()).toBeNull();
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('compacts a real pressure-justified database under the maintenance fence', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-compact-'));
    const dataPath = path.join(root, 'data');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      const databasePath = path.join(dataPath, 'unified-mpc.sqlite');
      const database = new SqliteDatabase(databasePath);
      let pressuredBytes: number;
      try {
        database.connection.exec('CREATE TABLE maintenance_bulk (id INTEGER PRIMARY KEY, body TEXT);');
        database.connection.exec('BEGIN;');
        const body = 'z'.repeat(1024 * 1024);
        for (let i = 0; i < 90; i++) {
          database.connection.prepare('INSERT INTO maintenance_bulk VALUES (?, ?)').run(i, body);
        }
        database.connection.exec('COMMIT;');
        database.connection.exec('DELETE FROM maintenance_bulk WHERE id >= 5;');
        const measured = database.physicalMetrics({ checkpointMode: 'none' });
        pressuredBytes = measured.databaseBytes;
        // If this predicate is false the test would silently stop exercising
        // compaction; fail loudly instead.
        expect(measured.compactionRecommended, measured.compactionReason ?? 'no pressure').toBe(true);
      } finally {
        database.close();
      }

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'maintenance', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      expect(errors, errors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]).toContain('completed (applied)');
      expect(output[0]).toContain('compaction compacted');

      const reopened = new SqliteDatabase(databasePath);
      try {
        const after = reopened.physicalMetrics({ checkpointMode: 'none' });
        expect(after.databaseBytes).toBeLessThan(pressuredBytes);
        expect(after.freelistBytes).toBe(0);
      } finally {
        reopened.close();
      }
      // The cycle released its own fence after compaction.
      expect(await new GcLeaseStore(path.join(dataPath, 'canonical')).read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies a GC pass through the real canonical stores under the cleanup lease', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-apply-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { repositoryId, deadArtifactKey: artifactKey, deadHash } = await seedCanonicalGcFixture(dataPath);

      // A held lease must refuse the pass before it writes a single row.
      const lease = new GcLeaseStore(canonical);
      const acquired = await lease.acquire({ ownerId: 'other_gc', now: new Date(), ttlMs: 60_000 });
      if (acquired.status !== 'granted') throw new Error(`expected a granted lease, got ${acquired.status}`);
      const refused: string[] = [];
      const refusedCode = await runCli(['index', 'gc', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => refused.push(text),
        writeError: () => undefined,
      });
      expect(refusedCode).toBe(1);
      expect(refused[0]).toContain('refused gc lease held by other_gc');
      expect(await new ArtifactQuarantineStore(canonical).list()).toEqual([]);
      await lease.release({ ownerId: 'other_gc', generation: acquired.generation });

      const output: string[] = [];
      const applyErrors: string[] = [];
      const code = await runCli(['index', 'gc', '--apply', '--grace', '1h'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => applyErrors.push(text),
      });
      expect(applyErrors, applyErrors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]).toContain('applied quarantined 1 artifact-quarantined 1');
      expect(output[0]).toContain(`quarantined ${deadHash}`);
      expect(output[0]).toContain(`artifact-quarantined ${repositoryId} ${artifactKey}`);

      const entries = await new ArtifactQuarantineStore(canonical).list();
      expect(entries).toHaveLength(2);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: 'content-hash',
        hash: deadHash,
        graceMs: 3_600_000,
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: 'artifact-key',
        repositoryId,
        artifactKey,
        graceMs: 3_600_000,
      }));
      // The pass released its lease, so the next run is not blocked by itself.
      expect(await lease.read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a GC pass when an artifact record cannot be read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-corrupt-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      // A skipped record would hide both a candidate and the bindings that keep
      // live artifacts reachable, so the pass must refuse before quarantining.
      await writeFile(path.join(canonical, 'artifacts', 'corrupt.json'), '{not json', 'utf8');

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'gc', '--apply', '--grace', '1h'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      expect(errors, errors.join('\n')).toEqual([]);
      expect(code).toBe(1);
      expect(output.join('\n')).toContain('refused cannot read canonical artifact corrupt.json');
      expect(await new ArtifactQuarantineStore(canonical).list()).toEqual([]);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses every GC verb when the index-job ledger cannot be read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-ledger-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { repositoryId, manifest, deadArtifactKey } = await seedCanonicalGcFixture(dataPath);
      const quarantine = new ArtifactQuarantineStore(canonical);
      // A due row that is not one of the dead artifact's identities: a pass
      // that ran would add the dead rows (`index gc`) or release this one
      // (`index gc expire`), so the ledger state distinguishes refusal from
      // work that happened and was undone. Re-quarantining the dead rows would
      // instead dedupe and leave the same length.
      const expirableHash = '9'.repeat(64);
      await quarantine.quarantine([expirableHash], {
        now: new Date('2026-11-01T00:00:00.000Z'),
        graceMs: 60_000,
      });

      // A prunable row proves the refusal keeps destructive work undone, not
      // merely that it happens to have nothing to do.
      const staleEntries = [{ path: 'stale.ts', contentHash: 'e'.repeat(64) }];
      const staleCommit = 'e'.repeat(40);
      const staleTreeOid = computeTreeOid(staleEntries);
      const staleRevisionId = canonicalRevisionId({
        repositoryId: GC_FIXTURE_REPOSITORY,
        commitSha: staleCommit,
        treeOid: staleTreeOid,
        targetRef: GC_FIXTURE_REF,
        parents: [],
      });
      const stale: StoredManifest = {
        manifestId: canonicalManifestId({
          repositoryId: GC_FIXTURE_REPOSITORY,
          revisionId: staleRevisionId,
          entries: staleEntries,
        }),
        repositoryId: GC_FIXTURE_REPOSITORY,
        revisionId: staleRevisionId,
        commitSha: staleCommit,
        treeOid: staleTreeOid,
        targetRef: GC_FIXTURE_REF,
        entries: staleEntries,
        createdAt: GC_FIXTURE_CREATED_AT,
      };
      const manifests = new CanonicalManifestStore(canonical);
      await manifests.put(stale);

      // The planner reads the ledger strictly, but the CLI reads it first; a
      // throw there would print a bare error where the docs promise refused.
      await mkdir(path.join(canonical, 'index-jobs'), { recursive: true });
      await writeFile(path.join(canonical, 'index-jobs', 'jobs.json'), '{not json', 'utf8');

      const lease = new GcLeaseStore(canonical);
      for (const args of [
        ['index', 'revision', 'prune', '--apply'],
        ['index', 'gc', '--apply', '--grace', '1h'],
        ['index', 'gc', 'expire', '--apply'],
      ]) {
        const output: string[] = [];
        const errors: string[] = [];
        const code = await runCli(args, {
          ...createDefaultCliDependencies(),
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        });
        expect(errors, `${args.join(' ')}\n${errors.join('\n')}`).toEqual([]);
        expect(code, output.join('\n')).toBe(1);
        // The exact reason depends on the failure (unreadable file vs corrupt
        // JSON), but it must be the ledger refusal, not a bare dispatcher error.
        expect(output.join('\n')).toContain('refused');
        expect(output.join('\n')).toContain('index job ledger');
        // A released lease also reads null, so inspect the record: `free`
        // means no pass ever acquired it, while `released` would mean the verb
        // ran its destructive pass and released the fence afterwards.
        expect(await lease.inspect()).toEqual({ status: 'free' });
      }

      // No manifest was pruned, no row was quarantined or released, no artifact
      // was deleted and no lease was taken by any of the refused verbs.
      expect(await manifests.get(stale.manifestId)).not.toBeNull();
      expect(await manifests.get(manifest.manifestId)).not.toBeNull();
      expect(await quarantine.list()).toEqual([
        expect.objectContaining({ kind: 'content-hash', hash: expirableHash }),
      ]);
      await expect(new CanonicalArtifactStore(canonical).has(repositoryId, deadArtifactKey)).resolves.toBe(true);

      // JSON mode reports the refusal instead of emitting nothing at all.
      const json: string[] = [];
      const jsonCode = await runCli(['index', 'gc', 'expire', '--dry-run', '--json'], {
        ...createDefaultCliDependencies(),
        write: (text) => json.push(text),
        writeError: () => undefined,
      });
      expect(jsonCode).toBe(1);
      expect(JSON.parse(json.join('\n'))).toMatchObject({ status: 'refused' });
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses every GC verb when the provider generation ledger cannot be read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-provider-ledger-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { repositoryId, manifest, deadArtifactKey } = await seedCanonicalGcFixture(dataPath);
      const quarantine = new ArtifactQuarantineStore(canonical);
      // A due row would be released by `index gc expire` if the pass ran, so
      // its survival distinguishes refusal from a pass that did work.
      const expirableHash = '9'.repeat(64);
      await quarantine.quarantine([expirableHash], {
        now: new Date('2026-11-01T00:00:00.000Z'),
        graceMs: 60_000,
      });

      // A malformed row can name the one manifest that keeps a live provider
      // generation alive, so every destructive verb must refuse before taking
      // the lease instead of treating the row as "no generation".
      const generations = path.join(canonical, 'provider-generations');
      await mkdir(generations, { recursive: true });
      await writeFile(path.join(generations, '11111111-1111-4111-8111-111111111111.json'), '{not json', 'utf8');

      const lease = new GcLeaseStore(canonical);
      for (const args of [
        ['index', 'revision', 'prune', '--apply'],
        ['index', 'gc', '--apply', '--grace', '1h'],
        ['index', 'gc', 'expire', '--apply'],
      ]) {
        const output: string[] = [];
        const errors: string[] = [];
        const code = await runCli(args, {
          ...createDefaultCliDependencies(),
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        });
        expect(errors, `${args.join(' ')}\n${errors.join('\n')}`).toEqual([]);
        expect(code, output.join('\n')).toBe(1);
        expect(output.join('\n')).toContain('refused');
        expect(output.join('\n')).toContain('provider generation row');
        // A released lease also reads null, so inspect the record: `free` means
        // the verb refused before taking the fence.
        expect(await lease.inspect()).toEqual({ status: 'free' });
      }

      // Nothing was pruned or deleted, and no quarantine row was released.
      const manifests = new CanonicalManifestStore(canonical);
      expect(await manifests.get(manifest.manifestId)).not.toBeNull();
      expect(await quarantine.list()).toEqual([
        expect.objectContaining({ kind: 'content-hash', hash: expirableHash }),
      ]);
      await expect(new CanonicalArtifactStore(canonical).has(repositoryId, deadArtifactKey)).resolves.toBe(true);

      // JSON mode reports the refusal instead of emitting nothing at all.
      const json: string[] = [];
      const jsonCode = await runCli(['index', 'gc', 'expire', '--dry-run', '--json'], {
        ...createDefaultCliDependencies(),
        write: (text) => json.push(text),
        writeError: () => undefined,
      });
      expect(jsonCode).toBe(1);
      expect(JSON.parse(json.join('\n'))).toMatchObject({ status: 'refused' });
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('pins a revision through the real canonical store under the shared cleanup lease', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-revision-pin-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { manifest } = await seedCanonicalGcFixture(dataPath);
      const pins = new RevisionPinRegistry(canonical);

      // The pin must take the same lease record a prune holds. If the default
      // wiring skipped the lease, this held fence would not refuse the pin.
      const lease = new GcLeaseStore(canonical);
      const held = await lease.acquire({ ownerId: 'other_gc', now: new Date(), ttlMs: 60_000 });
      if (held.status !== 'granted') throw new Error(`expected a granted lease, got ${held.status}`);
      const refused: string[] = [];
      const refusedCode = await runCli(['index', 'revision', 'pin', manifest.manifestId], {
        ...createDefaultCliDependencies(),
        write: () => undefined,
        writeError: (text) => refused.push(text),
      });
      expect(refusedCode, refused.join('\n')).toBe(1);
      expect(refused).toEqual([expect.stringContaining('gc lease held by other_gc')]);
      expect(await pins.isPinned(manifest.manifestId)).toBe(false);
      await lease.release({ ownerId: 'other_gc', generation: held.generation });

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'revision', 'pin', manifest.manifestId, '--note', 'keep for audit'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      expect(errors, errors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output).toEqual([`pinned ${manifest.manifestId} reason user-pin\npins user-pin`]);
      expect(await pins.list(manifest.manifestId)).toEqual([
        expect.objectContaining({ reason: 'user-pin', note: 'keep for audit' }),
      ]);
      // The command released its fence, so a later destructive pass is not blocked.
      expect(await lease.read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies a revision prune through the real canonical stores under the cleanup lease', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-prune-apply-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { manifest, liveArtifactKey } = await seedCanonicalGcFixture(dataPath);
      const staleEntries = [{ path: 'stale.ts', contentHash: 'e'.repeat(64) }];
      const staleCommit = 'e'.repeat(40);
      const staleTreeOid = computeTreeOid(staleEntries);
      const staleRevisionId = canonicalRevisionId({
        repositoryId: GC_FIXTURE_REPOSITORY,
        commitSha: staleCommit,
        treeOid: staleTreeOid,
        targetRef: GC_FIXTURE_REF,
        parents: [],
      });
      const stale: StoredManifest = {
        manifestId: canonicalManifestId({
          repositoryId: GC_FIXTURE_REPOSITORY,
          revisionId: staleRevisionId,
          entries: staleEntries,
        }),
        repositoryId: GC_FIXTURE_REPOSITORY,
        revisionId: staleRevisionId,
        commitSha: staleCommit,
        treeOid: staleTreeOid,
        targetRef: GC_FIXTURE_REF,
        entries: staleEntries,
        createdAt: GC_FIXTURE_CREATED_AT,
      };
      const manifests = new CanonicalManifestStore(canonical);
      await manifests.put(stale);

      // A held lease must refuse the pass before it deletes a single row.
      const lease = new GcLeaseStore(canonical);
      const acquired = await lease.acquire({ ownerId: 'other_gc', now: new Date(), ttlMs: 60_000 });
      if (acquired.status !== 'granted') throw new Error(`expected a granted lease, got ${acquired.status}`);
      const refused: string[] = [];
      const refusedCode = await runCli(['index', 'revision', 'prune', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => refused.push(text),
        writeError: () => undefined,
      });
      expect(refusedCode, refused.join('\n')).toBe(1);
      expect(refused[0]).toContain('refused gc lease held by other_gc');
      expect(await manifests.get(stale.manifestId)).not.toBeNull();
      await lease.release({ ownerId: 'other_gc', generation: acquired.generation });

      const output: string[] = [];
      const applyErrors: string[] = [];
      const code = await runCli(['index', 'revision', 'prune', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => applyErrors.push(text),
      });
      expect(applyErrors, applyErrors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]).toContain('applied pruneable 1 removed 1 retained 1');
      expect(output[0]).toContain(`removed ${stale.manifestId}`);
      expect(output[0]).toContain(`retain ${manifest.manifestId} canonical-ref`);

      expect(await manifests.get(stale.manifestId)).toBeNull();
      expect(await manifests.get(manifest.manifestId)).not.toBeNull();
      // Prune deletes manifest JSON only: shared artifacts stay for artifact GC.
      await expect(new CanonicalArtifactStore(canonical).has(GC_FIXTURE_REPOSITORY, liveArtifactKey))
        .resolves.toBe(true);
      // The pass released its lease, so the next destructive pass is not blocked.
      expect(await lease.read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('plans and applies an orphan pin repair through the real canonical stores', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-repair-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      const pins = new RevisionPinRegistry(canonical);
      const orphan = `man:v1:${'a'.repeat(64)}`;
      await pins.pin(orphan, 'rollback', 'last known good');
      await pins.pin(orphan, 'user-pin', 'keep');

      const plan: string[] = [];
      const planErrors: string[] = [];
      const planCode = await runCli(['index', 'repair', '--dry-run'], {
        ...createDefaultCliDependencies(),
        write: (text) => plan.push(text),
        writeError: (text) => planErrors.push(text),
      });
      expect(planErrors, planErrors.join('\n')).toEqual([]);
      expect(planCode, plan.join('\n')).toBe(0);
      expect(plan[0]).toContain('planned (dry-run) orphan-pins 1');
      expect(plan[0]).toContain(`repair ${orphan} rollback,user-pin`);
      expect(await pins.isPinned(orphan)).toBe(true);
      // A dry run never takes the destructive fence.
      expect(await new GcLeaseStore(canonical).inspect()).toEqual({ status: 'free' });

      const jsonOutput: string[] = [];
      const jsonErrors: string[] = [];
      const jsonCode = await runCli(['index', 'repair', '--dry-run', '--json'], {
        ...createDefaultCliDependencies(),
        write: (text) => jsonOutput.push(text),
        writeError: (text) => jsonErrors.push(text),
      });
      expect(jsonErrors, jsonErrors.join('\n')).toEqual([]);
      expect(jsonCode, jsonOutput.join('\n')).toBe(0);
      expect(JSON.parse(jsonOutput.join('\n'))).toMatchObject({
        status: 'planned',
        orphanPins: [{ manifestId: orphan, reasons: ['rollback', 'user-pin'] }],
      });

      const output: string[] = [];
      const applyErrors: string[] = [];
      const code = await runCli(['index', 'repair', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => applyErrors.push(text),
      });
      expect(applyErrors, applyErrors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]).toContain('applied orphan-pins 1');
      expect(output[0]).toContain(`removed ${orphan} rollback,user-pin`);
      expect(await pins.isPinned(orphan)).toBe(false);
      // The pass released its lease, so the next destructive pass is not blocked.
      expect(await new GcLeaseStore(canonical).read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to remove a pin whose manifest row cannot be read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-repair-corrupt-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      const pins = new RevisionPinRegistry(canonical);
      const corrupt = `man:v1:${'f'.repeat(64)}`;
      await pins.pin(corrupt, 'user-pin', 'corrupt row');
      await writeFile(path.join(canonical, 'manifests', `${corrupt}.json`), '{not a manifest', 'utf8');

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'repair', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      // A corrupt row must abort the whole plan instead of reading as missing
      // and dropping evidence the store cannot prove is orphaned.
      expect(code).toBe(1);
      expect(output).toEqual([]);
      expect(errors.join('\n')).toContain(`cannot read canonical manifest ${corrupt}`);
      expect(await pins.isPinned(corrupt)).toBe(true);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('repairs the orphan pin but exits 1 while a dangling ref remains', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-repair-dangling-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await seedCanonicalGcFixture(dataPath);
      const refs = new CanonicalRefStore(canonical);
      const ghost = `man:v1:${'b'.repeat(64)}`;
      const current = await refs.read(GC_FIXTURE_REF);
      await refs.promote(GC_FIXTURE_REF, {
        expectedCurrent: current,
        target: { commitSha: 'd'.repeat(40), treeOid: 'd'.repeat(40), manifestId: ghost },
        targetVerified: true,
      });
      const pins = new RevisionPinRegistry(canonical);
      const orphan = `man:v1:${'a'.repeat(64)}`;
      await pins.pin(orphan, 'user-pin', 'orphan');

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'repair', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      expect(errors, errors.join('\n')).toEqual([]);
      // The repairable half is done, but the store is still degraded and the
      // exit code must say so.
      expect(code, output.join('\n')).toBe(1);
      expect(output[0]).toContain('applied orphan-pins 1');
      expect(output[0]).toContain(`removed ${orphan} user-pin`);
      expect(output[0]).toContain('dangling-refs 1');
      expect(output[0]).toContain(`  ${GC_FIXTURE_REF} ${ghost}`);
      expect(await pins.isPinned(orphan)).toBe(false);
      expect((await refs.read(GC_FIXTURE_REF))!.manifestId).toBe(ghost);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies quarantine expiry through the real canonical stores and deletes artifact records', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-expire-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { repositoryId, liveArtifactKey, deadArtifactKey, deadHash } = await seedCanonicalGcFixture(dataPath);
      const artifacts = new CanonicalArtifactStore(canonical);
      const quarantine = new ArtifactQuarantineStore(canonical);
      await quarantine.quarantine([
        deadHash,
        { kind: 'artifact-key', repositoryId, artifactKey: deadArtifactKey },
      ], { now: new Date('2026-11-01T00:00:00.000Z'), graceMs: 60_000 });

      const output: string[] = [];
      const applyErrors: string[] = [];
      const code = await runCli(['index', 'gc', 'expire', '--apply'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => applyErrors.push(text),
      });
      expect(applyErrors, applyErrors.join('\n')).toEqual([]);
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]).toContain('applied due 2 released 2 retained 0');
      expect(output[0]).toContain(`released ${deadHash}`);
      expect(output[0]).toContain(`released ${repositoryId} ${deadArtifactKey}`);

      // Artifact-key rows delete the record; content-hash rows release only.
      await expect(artifacts.has(repositoryId, deadArtifactKey)).resolves.toBe(false);
      await expect(artifacts.has(repositoryId, liveArtifactKey)).resolves.toBe(true);
      expect(await quarantine.list()).toEqual([]);
      expect(await new GcLeaseStore(canonical).read()).toBeNull();
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a due quarantine row when the artifact delete fails, and still releases the lease', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-expire-fail-'));
    const dataPath = path.join(root, 'data');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { canonical, repositoryId, deadArtifactKey, deadHash } = await seedCanonicalGcFixture(dataPath);
      const quarantine = new ArtifactQuarantineStore(canonical);
      await quarantine.quarantine([
        deadHash,
        { kind: 'artifact-key', repositoryId, artifactKey: deadArtifactKey },
      ], { now: new Date('2026-11-01T00:00:00.000Z'), graceMs: 60_000 });

      const artifactsDir = path.join(canonical, 'artifacts');
      // root ignores the directory mode, so the failure path would never be
      // exercised there.
      if (process.geteuid?.() === 0) return;
      await chmod(artifactsDir, 0o500);
      try {
        const errors: string[] = [];
        const code = await runCli(['index', 'gc', 'expire', '--apply'], {
          ...createDefaultCliDependencies(),
          write: () => undefined,
          writeError: (text) => errors.push(text),
        });
        expect(code).toBe(1);
        expect(errors[0]).toContain('failed to delete canonical artifact');
        // The release runs after the callbacks, so a failed delete keeps the
        // evidence instead of orphaning the record.
        expect(await quarantine.list()).toHaveLength(2);
        expect(await new GcLeaseStore(canonical).read()).toBeNull();
      } finally {
        await chmod(artifactsDir, 0o700);
      }
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports the GC lease and quarantine deadlines without mutating either', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-status-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const home = path.join(root, 'home');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      const { repositoryId, deadArtifactKey, deadHash } = await seedCanonicalGcFixture(dataPath);
      const now = new Date();
      const quarantine = new ArtifactQuarantineStore(canonical);
      await quarantine.quarantine([deadHash, { kind: 'artifact-key', repositoryId, artifactKey: deadArtifactKey }], {
        now: new Date(now.getTime() - 120_000),
        graceMs: 60_000,
      });
      await quarantine.quarantine([`${'7'.repeat(64)}`], { now, graceMs: 3_600_000 });

      const lease = new GcLeaseStore(canonical);
      const acquired = await lease.acquire({ ownerId: 'gc_status_probe', now, ttlMs: 60_000 });
      if (acquired.status !== 'granted') throw new Error(`expected a granted lease, got ${acquired.status}`);

      const output: string[] = [];
      const code = await runCli(['index', 'gc', 'status'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: () => undefined,
      });
      expect(code, output.join('\n')).toBe(0);
      expect(output[0]?.split('\n')[0]).toBe('gc status: healthy');
      expect(output[0]).toContain('lease held by gc_status_probe');
      expect(output[0]).toContain('(generation 1)');
      expect(output[0]).toContain('quarantine 3 (due 2, in-grace 1)');
      expect(output[0]).toContain(`  due ${deadHash} until`);
      expect(output[0]).toContain(`  due ${repositoryId} ${deadArtifactKey} until`);

      const json: string[] = [];
      const jsonCode = await runCli(['index', 'gc', 'status', '--json'], {
        ...createDefaultCliDependencies(),
        write: (text) => json.push(text),
        writeError: () => undefined,
      });
      expect(jsonCode).toBe(0);
      const report = JSON.parse(json.join('\n')) as {
        status: string;
        lease: { status: string; ownerId: string };
        quarantine: { total: number; due: number; inGrace: number };
      };
      expect(report.status).toBe('healthy');
      expect(report.lease).toMatchObject({ status: 'held', ownerId: 'gc_status_probe' });
      expect(report.quarantine).toMatchObject({ total: 3, due: 2, inGrace: 1 });

      // A status read never reaps: the probe's lease and every ledger row survive.
      expect(await lease.read()).toMatchObject({ ownerId: 'gc_status_probe' });
      expect(await quarantine.list()).toHaveLength(3);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('exits 1 on a corrupt lease record and 2 on a usage error', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-status-corrupt-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    // Isolate HOME/XDG too: the default dependencies refuse to run while a real
    // historical database exists next to a temp data path with no gateway settings.
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = path.join(root, 'home');
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await mkdir(path.join(canonical, 'gc'), { recursive: true });
      await writeFile(path.join(canonical, 'gc', 'lease.json'), '{not json', 'utf8');

      const output: string[] = [];
      const code = await runCli(['index', 'gc', 'status'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: () => undefined,
      });
      // A corrupt fence is a real answer: the next --apply will refuse on it.
      expect(code).toBe(1);
      expect(output[0]).toContain('gc status: degraded');
      expect(output[0]).toContain('lease corrupt');

      const usage = await runCli(['index', 'gc', 'status', '--apply'], {
        ...createDefaultCliDependencies(),
        write: () => undefined,
        writeError: () => undefined,
      });
      expect(usage).toBe(2);
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('exits 1 instead of reporting due 0 when the quarantine ledger is unreadable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-gc-status-ledger-'));
    const dataPath = path.join(root, 'data');
    const canonical = path.join(dataPath, 'canonical');
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = path.join(root, 'home');
    process.env.XDG_DATA_HOME = path.join(root, 'xdg');
    try {
      await mkdir(path.join(canonical, 'quarantine'), { recursive: true });
      await writeFile(path.join(canonical, 'quarantine', 'candidates.json'), '{not json', 'utf8');

      const output: string[] = [];
      const errors: string[] = [];
      const code = await runCli(['index', 'gc', 'status'], {
        ...createDefaultCliDependencies(),
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
      });
      // A ledger that cannot be read must fail closed at the CLI boundary: an
      // empty projection would report "due 0" while rows are still on disk.
      expect(code).toBe(1);
      expect(output).toEqual([]);
      expect(errors.join('\n')).toContain('artifact quarantine ledger is not valid JSON');
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('plans quarantine expiry in dry-run mode without deleting anything', async () => {
    const content = 'a'.repeat(64);
    const artifactKey = `file:v1:${'b'.repeat(64)}`;
    const retainedKey = `file:v1:${'c'.repeat(64)}`;
    const outputs: string[] = [];
    let seenDryRun: boolean | undefined;
    const code = await runCli(['index', 'gc', 'expire', '--dry-run'], {
      ...baseDependencies,
      indexGcExpire: async (input) => {
        seenDryRun = input.dryRun;
        return {
          status: 'planned',
          expired: [content, { kind: 'artifact-key', repositoryId: 'repo_abc123', artifactKey }],
          deleted: [],
          retained: [{ kind: 'artifact-key', repositoryId: 'repo_abc123', artifactKey: retainedKey }],
        };
      },
      write: (text) => outputs.push(text),
    });
    expect(code).toBe(0);
    expect(seenDryRun).toBe(true);
    expect(outputs).toEqual([
      `planned (dry-run) expired 2 retained 1\nexpire ${content}\nexpire repo_abc123 ${artifactKey}`
        + `\nretain repo_abc123 ${retainedKey}`,
    ]);

    const applied: string[] = [];
    let appliedDryRun: boolean | undefined;
    const appliedCode = await runCli(['index', 'gc', 'expire', '--apply'], {
      ...baseDependencies,
      indexGcExpire: async (input) => {
        appliedDryRun = input.dryRun;
        return {
          status: 'planned',
          expired: [content, { kind: 'artifact-key', repositoryId: 'repo_abc123', artifactKey }],
          deleted: [content, { kind: 'artifact-key', repositoryId: 'repo_abc123', artifactKey }],
          retained: [{ kind: 'artifact-key', repositoryId: 'repo_abc123', artifactKey: retainedKey }],
        };
      },
      write: (text) => applied.push(text),
    });
    expect(appliedCode).toBe(0);
    expect(appliedDryRun).toBe(false);
    expect(applied).toEqual([
      `applied due 2 released 2 retained 1\nreleased ${content}\nreleased repo_abc123 ${artifactKey}`
        + `\nretain repo_abc123 ${retainedKey}`,
    ]);

    const refused: string[] = [];
    const refusedCode = await runCli(['index', 'gc', 'expire', '--dry-run'], {
      ...baseDependencies,
      indexGcExpire: async () => ({ status: 'refused', reason: 'no reachability roots supplied' }),
      write: (text) => refused.push(text),
    });
    expect(refusedCode).toBe(1);
    expect(refused).toEqual(['refused no reachability roots supplied']);

    const json: string[] = [];
    const jsonCode = await runCli(['index', 'gc', 'expire', '--dry-run', '--json'], {
      ...baseDependencies,
      indexGcExpire: async () => ({ status: 'planned', expired: [], deleted: [], retained: [] }),
      write: (text) => json.push(text),
    });
    expect(jsonCode).toBe(0);
    expect(JSON.parse(json[0] ?? '{}')).toEqual({ status: 'planned', expired: [], deleted: [], retained: [] });

    const usage: string[] = [];
    const usageCode = await runCli(['index', 'gc', 'expire'], {
      ...baseDependencies,
      writeError: (text) => usage.push(text),
    });
    expect(usageCode).toBe(2);
    expect(usage[0]).toContain('index gc expire (--dry-run | --apply');

    const errors: string[] = [];
    const unavailable = await runCli(['index', 'gc', 'expire', '--dry-run'], {
      ...baseDependencies,
      writeError: (text) => errors.push(text),
    });
    expect(unavailable).toBe(1);
    expect(errors).toEqual(['Canonical index service is not available']);

    const thrown: string[] = [];
    const thrownCode = await runCli(['index', 'gc', 'expire', '--dry-run'], {
      ...baseDependencies,
      indexGcExpire: async () => { throw new Error('quarantine ledger unreadable'); },
      writeError: (text) => thrown.push(text),
    });
    expect(thrownCode).toBe(1);
    expect(thrown).toEqual(['quarantine ledger unreadable']);
  });

  it('reports storage recovery failures without crashing the CLI dispatcher', async () => {
    const errors: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      storageRecover: async () => { throw new Error('STORAGE_RECOVERY_AMBIGUOUS: choose a source'); },
      writeError: (text) => errors.push(text),
    };

    const code = await runCli(['storage', 'recover'], deps);
    expect(code).toBe(1);
    expect(errors).toEqual(['STORAGE_RECOVERY_AMBIGUOUS: choose a source']);
  });

  it('executes web command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      web: async (options) => ok({
        handle: { close: async () => {} },
        url: `http://127.0.0.1:${options?.port ?? 3000}`,
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['web', '--port', '18765'], deps);
    expect(code).toBe(0);
    expect(output[0]).toBe('Control Plane running on http://127.0.0.1:18765');
  });

  it('reports startup policy repairs and failures without changing the exit code', async () => {
    const output: string[] = [];
    const errors: string[] = [];
    let received: Parameters<NonNullable<CliDependencies['web']>>[0];
    const deps: CliDependencies = {
      ...baseDependencies,
      web: async (options) => {
        received = options;
        return ok({
          handle: { close: async () => {} },
          url: `http://127.0.0.1:${options?.port ?? 3000}`,
          policyRepair: {
            scanned: 11,
            updated: ['/workspace/AGENTS.md', '/home/user/.claude/CLAUDE.md'],
            unchanged: [],
            skipped: [],
            failed: [{ file: '/home/user/.codex/AGENTS.md', message: 'EACCES' }],
          },
        });
      },
      write: (text) => output.push(text),
      writeError: (text) => errors.push(text),
    };

    const code = await runCli(['web', '--port', '18765'], deps);
    expect(code).toBe(0);
    expect(received).toEqual({ port: 18765, repairManagedPolicies: true });
    expect(output).toEqual([
      'Repaired 2 generated policy artifact(s) at startup',
      'Control Plane running on http://127.0.0.1:18765',
    ]);
    expect(errors).toEqual(['Policy repair failed for /home/user/.codex/AGENTS.md: EACCES']);
  });

  it('reports every failed artifact even when nothing was repaired', async () => {
    const output: string[] = [];
    const errors: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      web: async (options) => ok({
        handle: { close: async () => {} },
        url: `http://127.0.0.1:${options?.port ?? 3000}`,
        policyRepair: {
          scanned: 11,
          updated: [],
          unchanged: [],
          skipped: [],
          failed: [
            { file: '/workspace/AGENTS.md', message: 'EACCES' },
            { file: '/home/user/.claude/CLAUDE.md', message: 'EISDIR' },
          ],
        },
      }),
      write: (text) => output.push(text),
      writeError: (text) => errors.push(text),
    };

    // A run where every stale artifact was unreadable repairs nothing, so the
    // per-file diagnostics must not hide behind the repaired-count guard.
    const code = await runCli(['web', '--port', '18765'], deps);
    expect(code).toBe(0);
    expect(output).toEqual(['Control Plane running on http://127.0.0.1:18765']);
    expect(errors).toEqual([
      'Policy repair failed for /workspace/AGENTS.md: EACCES',
      'Policy repair failed for /home/user/.claude/CLAUDE.md: EISDIR',
    ]);
  });

  it('reports a whole-run policy repair failure without changing the exit code', async () => {
    const output: string[] = [];
    const errors: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      web: async (options) => ok({
        handle: { close: async () => {} },
        url: `http://127.0.0.1:${options?.port ?? 3000}`,
        policyRepairError: 'Failed to lock managed policy files: timed out',
      }),
      write: (text) => output.push(text),
      writeError: (text) => errors.push(text),
    };

    const code = await runCli(['web', '--port', '18765'], deps);
    expect(code).toBe(0);
    expect(output).toEqual(['Control Plane running on http://127.0.0.1:18765']);
    expect(errors).toEqual(['Policy repair failed: Failed to lock managed policy files: timed out']);
  });

  it('stays quiet when startup policy repair changed nothing', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      web: async (options) => ok({
        handle: { close: async () => {} },
        url: `http://127.0.0.1:${options?.port ?? 3000}`,
        policyRepair: { scanned: 11, updated: [], unchanged: [], skipped: [], failed: [] },
      }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['web', '--port', '18765'], deps);
    expect(code).toBe(0);
    expect(output).toEqual(['Control Plane running on http://127.0.0.1:18765']);
  });

  it('executes tools list command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      toolsList: async () => [
        { name: 'read_file', description: 'Read a file' },
        { name: 'write_file', description: 'Write a file' },
      ],
      write: (text) => output.push(text),
    };

    const code = await runCli(['tools', 'list'], deps);
    expect(code).toBe(0);
    expect(output).toEqual(['read_file\tRead a file', 'write_file\tWrite a file']);
  });

  it('executes tools call command', async () => {
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      toolsCall: async (name, args) => ok({ executed: name, args }),
      write: (text) => output.push(text),
    };

    const code = await runCli(['tools', 'call', 'echo', '{"hello":"world"}'], deps);
    expect(code).toBe(0);
    expect(JSON.parse(output[0]!)).toEqual({ executed: 'echo', args: { hello: 'world' } });
  });

  it('forwards validated ambient TRACEPARENT to tools call, dropping malformed or absent traces (#136)', async () => {
    const traceId = 'e'.repeat(32);
    const captured: Array<string | undefined> = [];
    const output: string[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      toolsCall: async (name, args, forwardedTraceId) => {
        captured.push(forwardedTraceId);
        return ok({ executed: name, args });
      },
      write: (text) => output.push(text),
    };
    const previousTraceparent = process.env.TRACEPARENT;
    try {
      for (const traceparent of [`00-${traceId}-${'a'.repeat(16)}-01`, 'not-a-valid-traceparent', undefined]) {
        if (traceparent === undefined) delete process.env.TRACEPARENT;
        else process.env.TRACEPARENT = traceparent;
        expect(await runCli(['tools', 'call', 'echo', '{"hello":"world"}'], deps)).toBe(0);
      }
    } finally {
      if (previousTraceparent === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = previousTraceparent;
    }
    expect(captured).toEqual([traceId, undefined, undefined]);
  });

  it('routes gate check into the gate dependency and returns its exit code', async () => {
    const output: string[] = [];
    const seen: unknown[] = [];
    const deps: CliDependencies = {
      ...baseDependencies,
      gateCheck: async (command) => {
        seen.push(command);
        return ok({ lines: ['close gate for goal goal-1: allowed', 'fingerprint sha256:aa'], exitCode: 0 });
      },
      write: (text) => output.push(text),
    };

    const code = await runCli(
      ['gate', 'check', '--phase', 'close', '--workspace', 'workspace-1', '--goal', 'goal-1', '--worktree', '/tmp/wt'],
      deps,
    );

    expect(code).toBe(0);
    expect(seen).toEqual([{
      kind: 'gate-check',
      phase: 'close',
      workspaceId: 'workspace-1',
      goalId: 'goal-1',
      worktrees: ['/tmp/wt'],
      json: false,
      dryRun: false,
    }]);
    expect(output).toEqual(['close gate for goal goal-1: allowed', 'fingerprint sha256:aa']);
  });

  it('returns the gate refusal exit code and reports a gate failure on stderr', async () => {
    const refusals: string[] = [];
    const refused = await runCli(['gate', 'check', '--phase', 'close', '--workspace', 'workspace-1'], {
      ...baseDependencies,
      gateCheck: async () => ok({ lines: ['close gate for workspace workspace-1: refused (1 blocker)'], exitCode: 1 }),
      write: () => undefined,
    });
    expect(refused).toBe(1);

    const failed = await runCli(['gate', 'check', '--phase', 'close', '--workspace', 'workspace-1'], {
      ...baseDependencies,
      gateCheck: async () => err({ code: 'CONFLICT', message: 'worktree is not in the ownership ledger', recoverable: false }),
      writeError: (text) => refusals.push(text),
    });
    expect(failed).toBe(1);
    expect(refusals).toEqual(['worktree is not in the ownership ledger']);

    const unavailable = await runCli(['gate', 'check', '--phase', 'close', '--workspace', 'workspace-1'], {
      ...baseDependencies,
      writeError: (text) => refusals.push(text),
    });
    expect(unavailable).toBe(1);
    expect(refusals).toContain('Workflow gate not available');
  });

  it('runs the injected doctor probes instead of the retired hardcoded pass', async () => {
    const output: string[] = [];
    const dependencies = createDefaultCliDependencies({
      doctorProbes: {
        os: async () => ({ status: 'pass', message: 'linux x64' }),
        database: async () => ({ status: 'fail', message: 'database unavailable: disk I/O error' }),
        git: async () => ({ status: 'pass', message: 'Git ready' }),
        ripgrep: async () => ({ status: 'pass', message: 'ripgrep ready' }),
        workspaces: async () => ({ status: 'pass', message: '1 workspace configured' }),
        mcpPort: async () => ({ status: 'pass', message: 'MCP port 18765 is available' }),
        codex: async () => ({ status: 'warn', message: 'Codex is not installed' }),
      },
    });

    const exitCode = await runCli(['doctor'], { ...dependencies, write: (text) => output.push(text) });

    expect(exitCode).toBe(1);
    expect(output.join('\n')).toContain('[FAIL] database: database unavailable: disk I/O error');
  });

  it('runs the real host probes when no override is supplied', async () => {
    const binDirectory = await mkdtemp(path.join(os.tmpdir(), 'doctor-bin-'));
    const dataHome = await mkdtemp(path.join(os.tmpdir(), 'doctor-data-'));
    const previousPath = process.env.PATH;
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    try {
      for (const name of ['rg', 'git', 'codex']) {
        const binary = path.join(binDirectory, name);
        await writeFile(binary, '#!/bin/sh\nexit 0\n');
        await chmod(binary, 0o755);
      }
      process.env.PATH = binDirectory;
      process.env.UNIFIED_MPC_DATA_PATH = dataHome;
      // Keep the historical-storage drift check inside the sandbox too.
      process.env.HOME = dataHome;
      process.env.XDG_DATA_HOME = path.join(dataHome, 'xdg');

      const output: string[] = [];
      const exitCode = await runCli(['doctor'], { ...createDefaultCliDependencies(), write: (text) => output.push(text) });

      expect(exitCode, output.join('\n')).toBe(0);
      const lines = output.join('\n').split('\n');
      expect(lines).toHaveLength(7);
      expect(lines).toContain('[PASS] database: Unified MCP core operational');
      expect(lines).toContain(`[PASS] ripgrep: ripgrep ready (${path.join(binDirectory, 'rg')})`);
    } finally {
      process.env.PATH = previousPath;
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(binDirectory, { recursive: true, force: true });
      await rm(dataHome, { recursive: true, force: true });
    }
  });

  it('prints sanitized Codex discovery diagnostics from codex doctor', async () => {
    const output: string[] = [];
    const dependencies: CliDependencies = {
      ...baseDependencies,
      codexDoctor: async () => err({
        code: 'CODEX_NOT_AVAILABLE',
        message: 'Codex --version check failed',
        recoverable: true,
        details: {
          stage: '--version',
          executablePath: '/usr/local/bin/codex',
          spawnErrorCode: 'EACCES',
          exitCode: -1,
        },
      }),
      writeError: (text) => output.push(text),
    };

    const exitCode = await runCli(['codex', 'doctor'], dependencies);

    expect(exitCode).toBe(1);
    expect(output).toEqual(['Codex --version check failed (stage=--version, executable=/usr/local/bin/codex, spawnErrorCode=EACCES, exitCode=-1)']);
  });

  it('sweeps past-deadline approvals to expired when the default CLI inbox and history read', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-approval-sweep-'));
    const dataPath = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-cli-approval-data-'));
    const previousDataPath = process.env.UNIFIED_MPC_DATA_PATH;
    const previousHome = process.env.HOME;
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.UNIFIED_MPC_DATA_PATH = dataPath;
    process.env.HOME = dataPath;
    process.env.XDG_DATA_HOME = path.join(dataPath, 'xdg');
    try {
      const dependencies = createDefaultCliDependencies();
      const workspace = await dependencies.workspaceAdd(root);
      expect(workspace.ok).toBe(true);
      if (!workspace.ok) return;

      const database = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
      const approvals = new SqliteApprovalRequestRepository(database);
      const now = Date.now();
      const record = {
        workspaceId: workspace.value.id,
        category: 'DESTRUCTIVE_FILE' as const,
        frozenActionJson: '{"tool":"delete","paths":["dist/a.js"]}',
        actionFingerprint: `sha256:${'a'.repeat(64)}`,
        scopeJson: '{"principal":{"kind":"agent","id":"agent-1"},"action":"delete"}',
        effectSummary: 'Deletes dist/a.js inside the workspace.',
        consequenceSummary: 'The generated file no longer exists.',
        declineEffect: 'The cleanup step is skipped.',
      };
      await expect(approvals.createPending({
        ...record, id: 'ap-stale', createdAt: now - 60_000, expiresAt: now - 1_000,
      })).resolves.toBe(true);
      await expect(approvals.createPending({
        ...record, id: 'ap-live', createdAt: now, expiresAt: now + 900_000,
      })).resolves.toBe(true);

      // The operator inbox read is the production sweep point: the stale row
      // leaves the pending list and is recorded as a terminal expiry.
      const listed = await dependencies.approvalsList!({ workspaceId: workspace.value.id });
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.map((row) => row.requestId)).toEqual(['ap-live']);

      const history = await dependencies.approvalsHistory!({ workspaceId: workspace.value.id });
      expect(history.ok).toBe(true);
      if (!history.ok) return;
      expect(history.value).toContainEqual(expect.objectContaining({ requestId: 'ap-stale', state: 'expired' }));

      const auditRows = database.connection.prepare(
        "SELECT workspace_id, target_summary, result_code, metadata_json FROM audit_events WHERE action = 'approval_expired'",
      ).all() as Array<{
        workspace_id: string;
        target_summary: string | null;
        result_code: string;
        metadata_json: string;
      }>;
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        workspace_id: workspace.value.id,
        target_summary: `workspace=${workspace.value.id} approval=ap-stale`,
        result_code: 'EXPIRED',
      });
      expect(JSON.parse(auditRows[0]!.metadata_json)).toMatchObject({
        approvalId: 'ap-stale',
        category: 'DESTRUCTIVE_FILE',
        actionFingerprint: `sha256:${'a'.repeat(64)}`,
      });

      // The decision path reads with `sweepExpired: false`, so a timed-out row
      // stays visible and `approvals decide` can refuse it as `expired` instead
      // of pretending the request never existed.
      await expect(approvals.createPending({
        ...record, id: 'ap-stale-2', createdAt: now - 30_000, expiresAt: now - 500,
      })).resolves.toBe(true);
      const unswept = await dependencies.approvalsList!({
        workspaceId: workspace.value.id,
        sweepExpired: false,
      });
      expect(unswept.ok).toBe(true);
      if (!unswept.ok) return;
      expect(unswept.value.map((row) => row.requestId)).toContain('ap-stale-2');
    } finally {
      if (previousDataPath === undefined) delete process.env.UNIFIED_MPC_DATA_PATH;
      else process.env.UNIFIED_MPC_DATA_PATH = previousDataPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
      await rm(root, { recursive: true, force: true });
      await rm(dataPath, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('stdio MCP runtime goal trace flow', () => {
  it('forwards bounded trace ids through retention sealing, custody and relocation Git probes (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-goal-trace-flow-'));
    const source = path.join(root, 'repository');
    const oldPath = path.join(root, 'original-goal');
    const nextPath = path.join(root, 'clean-destination');
    const dataPath = path.join(root, 'data');
    await mkdir(source);
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(source, 'init', '-q', '-b', 'main');
    git(source, 'config', 'user.name', 'Trace Test');
    git(source, 'config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(source, 'tracked.txt'), 'committed\n');
    git(source, 'add', 'tracked.txt');
    git(source, 'commit', '-qm', 'base');
    git(source, 'worktree', 'add', '-qb', 'goal/trace-retention', oldPath, 'HEAD');
    git(source, 'worktree', 'add', '-qb', 'goal/trace-replacement', nextPath, 'HEAD');
    await writeFile(path.join(oldPath, 'tracked.txt'), 'foreign tracked bytes\n');
    await writeFile(path.join(oldPath, 'foreign-untracked.txt'), 'foreign untracked bytes\n');
    const actor = { clientId: 'trace-host', sessionId: 'trace-session' };
    const goalId = 'goal-trace-flow';
    const sourceId = 'goal-trace-source';
    const newId = 'goal-trace-replacement';
    const operationId = 'trace-operation';
    const ownerLeaseToken = 'trace-owner-lease';
    const now = new Date().toISOString();
    const project = {
      id: 'trace-project', displayName: 'Trace Project', rootPath: source,
      realRootPath: source, createdAt: now, lifecycleKind: 'project' as const,
    };
    const initial = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    await new SqliteWorkspaceRepository(initial).insert(project);
    initial.close();
    const runtimeAdmissionIdentity = {
      runtimeDeploymentId: 'trace-deploy', runtimeGeneration: 'trace-generation',
      runtimeBuildVersion: 'test', runtimeBuildCommit: '0'.repeat(40),
      runtimeBuildDirty: false, runtimeProtocolGeneration: 1, runtimeStartedAt: now,
    };
    const runtime = createStdioMcpRuntime(dataPath, project, true, {
      fullBypassAll: true,
      checkpointEncryptionKey: Buffer.alloc(32, 0x46),
      runtimeAdmissionIdentity,
      trustedGoalRelocationActorProvider: () => actor,
      goalRelocationExactActionApproval: async () => true,
    });
    const db = new SqliteDatabase(path.join(dataPath, 'unified-mpc.sqlite'));
    const capture = await installFakeGitTraceCapture();
    try {
      await runtime.recoveryReady;
      const workspaces = new SqliteWorkspaceRepository(db);
      await workspaces.insert({
        id: sourceId, displayName: 'Original Goal', rootPath: oldPath,
        realRootPath: oldPath, createdAt: now, lifecycleKind: 'goal',
        goalId, parentWorkspaceId: project.id, goalWorkspaceKind: 'git_worktree',
        branchName: 'goal/trace-retention',
      });
      const baseCommit = git(source, 'rev-parse', 'HEAD');
      await workspaces.insert({
        id: newId, displayName: 'Clean destination', rootPath: nextPath,
        realRootPath: nextPath, createdAt: now, lifecycleKind: 'temporary',
        parentWorkspaceId: project.id, ownerSessionId: actor.sessionId,
        baseRevision: baseCommit,
      });
      const goals = new SqliteGoalRepository(db);
      const acquired = await goals.acquire({
        goalId, goalKey: 'runtime-trace-flow', workspaceId: sourceId,
        ownerClientId: actor.clientId, ownerSessionId: actor.sessionId,
        objective: 'Trace retention and relocation.', plan: { steps: [] },
        leaseTokenHash: createHash('sha256').update(ownerLeaseToken).digest('hex'),
        now, leaseSeconds: 600,
      });
      expect(acquired.acquired).toBe(true);
      const liveGoal = await goals.getById(goalId);
      await workspaces.synchronizeGoalWriterLease(
        sourceId, goalId, 'trace-lease', `${actor.clientId}:${actor.sessionId}`,
        1, liveGoal!.leaseExpiresAt!, now,
      );
      const observed = await new GitService(workspaces).observeWorkspace({
        clientId: actor.clientId, clientName: 'Trace Host',
      }, sourceId);
      if (!observed.ok) throw new Error(observed.error.message);
      const snapshot = observed.value;
      db.connection.prepare(`
        INSERT INTO workspace_admission_receipts (
          workspace_id, admission_generation, write_lease_generation, receipt_json, updated_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(sourceId, 1, 1, JSON.stringify({
        admissionId: 'trace-admission', workspaceKind: 'git', createdAt: now,
        runtimeDeploymentId: runtimeAdmissionIdentity.runtimeDeploymentId,
        runtimeGeneration: runtimeAdmissionIdentity.runtimeGeneration,
        runtimeBuildVersion: runtimeAdmissionIdentity.runtimeBuildVersion,
        runtimeBuildCommit: runtimeAdmissionIdentity.runtimeBuildCommit,
        runtimeBuildDirty: runtimeAdmissionIdentity.runtimeBuildDirty,
        runtimeProtocolGeneration: runtimeAdmissionIdentity.runtimeProtocolGeneration,
        runtimeStartedAt: runtimeAdmissionIdentity.runtimeStartedAt, workflowVersion: 1,
        workspaceId: sourceId, goalId, projectId: project.id,
        branchName: snapshot.branch, expectedWorkspaceHead: snapshot.head,
        observedWorkspaceHead: snapshot.head,
        repositoryIdentity: snapshot.repositoryIdentity,
        gitCommonDirIdentity: snapshot.gitCommonDirIdentity,
        worktreeIdentity: snapshot.worktreeIdentity,
        dirtyFingerprint: snapshot.dirtyFingerprint,
        stagedFingerprint: snapshot.stagedFingerprint,
        writeLeaseGeneration: 1, admissionGeneration: 1, dirtyState: 'dirty',
      }), now);
      capture.setAmbient(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
      const request = {
        operationId, goalId, oldWorkspaceId: sourceId,
        newWorkspaceId: newId, actor, leaseToken: ownerLeaseToken,
      };
      const sealTrace = '6'.repeat(32);
      const sealResult = await runtime.goalRetentionEvidenceSealing?.sealAndRecord({ ...request, traceId: sealTrace });
      if (sealResult === undefined || !sealResult.ok) throw new Error(sealResult?.error.message ?? 'seal missing');
      const custodyTrace = '7'.repeat(32);
      expect(await runtime.goalCustodyAttestation?.verifyAndPin({ ...request, traceId: custodyTrace }))
        .toMatchObject({ ok: true, value: { status: 'verified_and_pinned' } });
      const relocationTrace = '8'.repeat(32);
      expect(await runtime.goalWorkspaceRelocation?.transfer({ ...request, traceId: relocationTrace }))
        .toMatchObject({ ok: true, value: { status: 'admitted' } });

      const lines = await capture.lines();
      const traced = (traceId: string): RegExp => new RegExp(`^UPPER=00-${traceId}-[0-9a-f]{16}-01$`);
      for (const traceId of [sealTrace, custodyTrace, relocationTrace]) {
        expect(lines.some((line) => traced(traceId).test(line)), traceId).toBe(true);
      }
      expect(lines.some((line) => line.startsWith(`UPPER=00-${'a'.repeat(32)}-`))).toBe(false);
    } finally {
      await capture.restore();
      await runtime.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
