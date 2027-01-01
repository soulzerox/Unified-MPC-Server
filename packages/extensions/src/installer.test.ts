import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitRunOptions, GitRunner } from '@unified-mpc/git';
import { CanonicalExtensionRegistry } from './canonical-extension-registry.js';
import { buildCanonicalExtensionMigrationManifest } from './canonical-extension-migration-manifest.js';
import { CanonicalMcpMigrationCutoverStateStore } from './canonical-mcp-migration-cutover-state.js';
import { CanonicalMcpMigrationStager } from './canonical-mcp-migration-stager.js';
import { CanonicalSkillMigrationCutoverStateStore } from './canonical-skill-migration-cutover-state.js';
import { CanonicalSkillMigrationStager, fingerprintCanonicalSkillDirectory } from './canonical-skill-migration-stager.js';
import { LocalExtensionsService } from './extensions-service.js';
import { InstallerService, type InstallerLegacyAuditInput, type InstallerLegacyAuditSink, type InstallSkillInput } from './installer.js';
import { fingerprintExternalMcpValue } from './mcp-session-manager.js';
import { DEFAULT_EXTENSIONS_SETTINGS } from './types.js';

const CLIENT_LOCAL = { extensionScope: 'client-local', userConfirmed: true } as const;

function createInstaller(options: ConstructorParameters<typeof InstallerService>[0] = {}): InstallerService {
  return new InstallerService({
    legacyExtensionAudit: { recordLegacyExtensionMutation: async (): Promise<void> => undefined },
    ...options,
  });
}

const temporaryRoots: string[] = [];
const FIXTURE_REVISION = '0123456789abcdef0123456789abcdef01234567';

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface RecordedGitRun {
  readonly args: readonly string[];
  readonly options?: GitRunOptions;
}

function fixtureGitRunner(
  fixtureDir: string,
  revision = FIXTURE_REVISION,
  calls?: RecordedGitRun[],
): GitRunner {
  return {
    async run(args: readonly string[], _cwd: string, options?: GitRunOptions): Promise<{ exitCode: number; stdout: string; stderr: string }> {
      calls?.push({ args: [...args], ...(options === undefined ? {} : { options }) });
      if (args.includes('rev-parse')) return { exitCode: 0, stdout: `${revision}\n`, stderr: '' };
      if (args[0] !== 'clone') return { exitCode: 1, stdout: '', stderr: `unsupported git command: ${args[0] ?? ''}` };
      const destination = args.at(-1);
      if (destination === undefined) return { exitCode: 1, stdout: '', stderr: 'missing clone destination' };
      await cp(fixtureDir, destination, { recursive: true });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
}

describe('InstallerService - Skill Ingestion Pipeline', () => {
  it('installs a skill into the canonical unified-mpc store without touching IDE catalogs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-parent-skill-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'SKILL.md'), '---\nname: parent-skill\ndescription: Parent-owned skill\n---\n# Parent Skill\n', 'utf8');

    const result = await createInstaller({ homeDir: home, dataDir }).installSkill({
      name: 'parent-skill',
      source: sourceDir,
      targets: ['unified-mpc' as never],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.installedPaths).toEqual([path.join(dataDir, 'extensions', 'skills', 'parent-skill', 'SKILL.md')]);
    expect(await readFile(result.value.installedPaths[0]!, 'utf8')).toContain('# Parent Skill');
    await expect(readFile(path.join(home, '.cursor', 'skills', 'parent-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(home, '.cline', 'skills', 'parent-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('promotes an active Skill migration generation before a canonical install so the mutation is runtime-visible', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-post-cutover-skill-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const alphaDir = path.join(root, 'alpha-source');
    const betaDir = path.join(root, 'beta-source');
    await mkdir(alphaDir, { recursive: true });
    await mkdir(betaDir, { recursive: true });
    await writeFile(
      path.join(alphaDir, 'SKILL.md'),
      '---\nname: alpha\ndescription: Migrated alpha\n---\n# Alpha\n',
      'utf8',
    );
    await writeFile(
      path.join(betaDir, 'SKILL.md'),
      '---\nname: beta\ndescription: Newly installed beta\n---\n# Beta\n',
      'utf8',
    );

    const alphaFingerprint = await fingerprintCanonicalSkillDirectory(alphaDir);
    expect(alphaFingerprint.ok).toBe(true);
    if (!alphaFingerprint.ok) return;
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'skill',
      id: 'skill:alpha',
      name: 'alpha',
      fingerprint: alphaFingerprint.value,
      enabled: true,
      sourcePath: alphaDir,
      provenance: {
        originType: 'client-import',
        origin: alphaDir,
        sourceClient: 'cline',
      },
      compatibility: { platforms: [process.platform] },
    }], {
      platform: process.platform,
      architecture: process.arch,
      availableCommands: new Set<string>(),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    const staged = await new CanonicalSkillMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const cutover = new CanonicalSkillMigrationCutoverStateStore({ dataDir });
    const activated = await cutover.activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;

    const installed = await createInstaller({ dataDir }).installSkill({
      name: 'beta',
      source: betaDir,
      targets: ['unified-mpc'],
    });
    expect(installed.ok).toBe(true);
    expect(await cutover.load()).toEqual({ ok: true, value: undefined });

    const service = new LocalExtensionsService({
      settings: DEFAULT_EXTENSIONS_SETTINGS,
      dataDir,
      bundledSkillRoots: [],
    });
    const listed = await service.listSkills({});
    await service.close();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.skills.map((skill) => skill.name).sort()).toEqual(['alpha', 'beta']);
    const promotedAlpha = listed.value.skills.find((skill) => skill.name === 'alpha');
    expect(promotedAlpha).toBeDefined();
    await expect(readFile(promotedAlpha!.skillPath, 'utf8')).resolves.toContain('# Alpha');
    await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'beta', 'SKILL.md'), 'utf8'))
      .resolves.toContain('# Beta');
  });

  it('stages a linked Skill source as owned content instead of storing the link (#871)', async () => {
    const { symlink, lstat: lstatEntry, realpath, rm } = await import('node:fs/promises');
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-canonical-skill-linked-source-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const realSource = path.join(root, 'real-source');
    const linkedSource = path.join(root, 'linked-source');
    await mkdir(realSource, { recursive: true });
    await writeFile(
      path.join(realSource, 'SKILL.md'),
      '---\nname: linked-skill\ndescription: Linked source skill\n---\n# Linked Skill\n',
      'utf8',
    );
    await symlink(realSource, linkedSource);

    const installed = await createInstaller({ homeDir: home, dataDir }).installSkill({
      name: 'linked-skill',
      source: linkedSource,
      targets: ['unified-mpc', 'cline'],
      ...CLIENT_LOCAL,
    });
    expect(installed.ok).toBe(true);

    const canonicalDir = path.join(dataDir, 'extensions', 'skills', 'linked-skill');
    expect((await lstatEntry(canonicalDir)).isSymbolicLink()).toBe(false);
    expect((await lstatEntry(canonicalDir)).isDirectory()).toBe(true);
    expect(await readFile(path.join(canonicalDir, 'SKILL.md'), 'utf8')).toContain('# Linked Skill');
    // The real source is untouched: materializing must not move or rewrite it.
    expect(await realpath(realSource)).toBe(realSource);
    expect(await readFile(path.join(realSource, 'SKILL.md'), 'utf8')).toContain('# Linked Skill');

    // Repair path: a host that already installed from the linked source holds
    // that link in the canonical store. Its content fingerprint matches the
    // staged copy, so re-install used to short-circuit and keep the link.
    await rm(canonicalDir, { recursive: true, force: true });
    await symlink(realSource, canonicalDir);
    const repaired = await createInstaller({ homeDir: home, dataDir }).installSkill({
      name: 'linked-skill',
      source: linkedSource,
      targets: ['unified-mpc', 'cline'],
      ...CLIENT_LOCAL,
    });
    expect(repaired.ok).toBe(true);
    expect((await lstatEntry(canonicalDir)).isSymbolicLink()).toBe(false);
    expect((await lstatEntry(canonicalDir)).isDirectory()).toBe(true);
  });

  it('persists canonical Skill installed-state, preserves MCP entries, and keeps identical installs idempotent', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-canonical-skill-registry-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: persisted-skill\ndescription: Persisted canonical skill\n---\n# Persisted Skill\n',
      'utf8',
    );

    const registry = new CanonicalExtensionRegistry({ dataDir });
    const seeded = await registry.upsertAtomically({
      kind: 'mcp_server',
      id: 'mcp:existing-child',
      name: 'existing-child',
      fingerprint: 'c'.repeat(64),
      enabled: true,
      provenance: {
        originType: 'managed',
        origin: 'unified-mpc:mcp_install',
      },
    }, {
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(),
    }, [], async () => undefined);
    expect(seeded.ok).toBe(true);

    const fingerprint = await fingerprintCanonicalSkillDirectory(sourceDir);
    expect(fingerprint.ok).toBe(true);
    if (!fingerprint.ok) return;

    const installer = createInstaller({ homeDir: home, dataDir });
    const first = await installer.installSkill({
      name: 'persisted-skill',
      source: sourceDir,
      targets: ['unified-mpc'],
    });
    expect(first.ok).toBe(true);

    const afterFirst = await registry.load();
    expect(afterFirst.ok).toBe(true);
    if (!afterFirst.ok) return;
    expect(afterFirst.value.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'mcp_server',
        id: 'mcp:existing-child',
        fingerprint: 'c'.repeat(64),
      }),
      expect.objectContaining({
        kind: 'skill',
        id: 'skill:persisted-skill',
        name: 'persisted-skill',
        fingerprint: fingerprint.value,
        enabled: true,
        provenance: [expect.objectContaining({
          originType: 'local-import',
          origin: sourceDir,
          contentSha256: fingerprint.value,
        })],
      }),
    ]));
    const generation = afterFirst.value.generation;

    const second = await installer.installSkill({
      name: 'persisted-skill',
      source: sourceDir,
      targets: ['unified-mpc'],
    });
    expect(second.ok).toBe(true);

    const afterSecond = await registry.load();
    expect(afterSecond.ok).toBe(true);
    if (!afterSecond.ok) return;
    expect(afterSecond.value.generation).toBe(generation);
    expect(afterSecond.value.entries).toEqual(afterFirst.value.entries);
  });

  it('preserves the working canonical Skill copy and registry when staged validation fails', async () => {
    const { symlink } = await import('node:fs/promises');
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-canonical-skill-rollback-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const originalDir = path.join(root, 'original-skill');
    const replacementDir = path.join(root, 'replacement-skill');
    const outside = path.join(root, 'outside.txt');
    await mkdir(originalDir, { recursive: true });
    await mkdir(replacementDir, { recursive: true });
    await writeFile(
      path.join(originalDir, 'SKILL.md'),
      '---\nname: rollback-skill\ndescription: Original\n---\n# Original Skill\n',
      'utf8',
    );
    await writeFile(
      path.join(replacementDir, 'SKILL.md'),
      '---\nname: rollback-skill\ndescription: Replacement\n---\n# Replacement Skill\n',
      'utf8',
    );
    await writeFile(outside, 'outside\n', 'utf8');
    await symlink(outside, path.join(replacementDir, 'unsafe-link'));

    const installer = createInstaller({ homeDir: home, dataDir });
    const installed = await installer.installSkill({
      name: 'rollback-skill',
      source: originalDir,
      targets: ['unified-mpc'],
    });
    expect(installed.ok).toBe(true);

    const registry = new CanonicalExtensionRegistry({ dataDir });
    const before = await registry.load();
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const replacement = await installer.installSkill({
      name: 'rollback-skill',
      source: replacementDir,
      targets: ['unified-mpc'],
    });
    expect(replacement.ok).toBe(false);
    expect(await readFile(
      path.join(dataDir, 'extensions', 'skills', 'rollback-skill', 'SKILL.md'),
      'utf8',
    )).toContain('# Original Skill');
    expect(await registry.load()).toEqual(before);
  });

  it('preserves the working canonical Skill copy and registry when activation cannot swap directories', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-canonical-skill-activation-failure-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const originalDir = path.join(root, 'original-skill');
    const replacementDir = path.join(root, 'replacement-skill');
    await mkdir(originalDir, { recursive: true });
    await mkdir(replacementDir, { recursive: true });
    await writeFile(
      path.join(originalDir, 'SKILL.md'),
      '---\nname: activation-skill\ndescription: Original\n---\n# Original Skill\n',
      'utf8',
    );
    await writeFile(
      path.join(replacementDir, 'SKILL.md'),
      '---\nname: activation-skill\ndescription: Replacement\n---\n# Replacement Skill\n',
      'utf8',
    );

    const installer = createInstaller({ homeDir: home, dataDir });
    const installed = await installer.installSkill({
      name: 'activation-skill',
      source: originalDir,
      targets: ['unified-mpc'],
    });
    expect(installed.ok).toBe(true);

    const registry = new CanonicalExtensionRegistry({ dataDir });
    const before = await registry.load();
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const backupRoot = path.join(dataDir, 'extensions', 'state', 'skill-install-backups');
    await writeFile(backupRoot, 'block directory creation\n', 'utf8');

    const replacementResult = await installer.installSkill({
      name: 'activation-skill',
      source: replacementDir,
      targets: ['unified-mpc'],
    });
    expect(replacementResult.ok).toBe(false);
    expect(await readFile(
      path.join(dataDir, 'extensions', 'skills', 'activation-skill', 'SKILL.md'),
      'utf8',
    )).toContain('# Original Skill');
    expect(await registry.load()).toEqual(before);
  });

  it('rejects a declared incompatible skill before copying it into the canonical store', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-incompatible-skill-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'SKILL.md'), '---\nname: windows-skill\ndescription: Windows-only skill\n---\n# Windows Skill\n', 'utf8');
    await writeFile(path.join(sourceDir, 'manifest.json'), JSON.stringify({
      compatibility: { platforms: ['win32'] },
    }), 'utf8');

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(),
    }).installSkill({
      name: 'windows-skill',
      source: sourceDir,
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('UNSUPPORTED_PLATFORM');
      expect(result.error.message).toContain('linux');
      expect(result.error.message).toContain('win32');
    }
    await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'windows-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('rejects a skill with missing declared runtime commands before copying it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-missing-command-skill-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'SKILL.md'), '# Command Skill\n', 'utf8');
    await writeFile(path.join(sourceDir, 'manifest.json'), JSON.stringify({
      compatibility: { platforms: ['linux'], requiresCommands: ['missing-tool'] },
    }), 'utf8');

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(),
    }).installSkill({
      name: 'command-skill',
      source: sourceDir,
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('EXECUTABLE_NOT_FOUND');
      expect(result.error.message).toContain('missing-tool');
    }
    await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'command-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('accepts a skill whose declared compatibility matches the current host', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-compatible-skill-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'SKILL.md'), '# Linux Skill\n', 'utf8');
    await writeFile(path.join(sourceDir, 'manifest.json'), JSON.stringify({
      compatibility: {
        platforms: ['linux'],
        architectures: ['x64'],
        requiresCommands: ['node'],
      },
    }), 'utf8');

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['node']),
    }).installSkill({
      name: 'linux-skill',
      source: sourceDir,
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'extensions', 'skills', 'linux-skill', 'SKILL.md'), 'utf8')).toContain('# Linux Skill');
  });

  it('materializes an HTTPS Git repository before installing a skill', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-skill-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'SKILL.md'), '---\nname: remote-skill\ndescription: Remote fixture\n---\n# Remote Skill\n', 'utf8');

    const installer = createInstaller({ homeDir: home, gitRunner: fixtureGitRunner(fixture) });
    const result = await installer.installSkill({
      name: 'remote-skill',
      source: 'https://github.com/example/remote-skill.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(home, '.cursor', 'skills', 'remote-skill', 'SKILL.md'), 'utf8')).toContain('# Remote Skill');
  });

  it('forwards bounded trace IDs to remote skill clone Git commands (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-skill-trace-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'SKILL.md'), '---\nname: remote-skill\ndescription: Remote fixture\n---\n# Remote Skill\n', 'utf8');
    const calls: RecordedGitRun[] = [];
    const traceId = '4'.repeat(32);

    const result = await createInstaller({
      homeDir: home,
      gitRunner: fixtureGitRunner(fixture, FIXTURE_REVISION, calls),
    }).installSkill({
      name: 'remote-skill',
      source: 'https://github.com/example/remote-skill.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
      traceId,
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).toBe('clone');
    expect(calls[0]?.options).toMatchObject({ timeoutMs: 120_000, traceId });
  });

  it('does not copy Git metadata from a remote skill checkout into installed targets', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-skill-git-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    await mkdir(path.join(fixture, '.git'), { recursive: true });
    await writeFile(path.join(fixture, 'SKILL.md'), '---\nname: remote-skill\ndescription: Remote fixture\n---\n# Remote Skill\n', 'utf8');
    await writeFile(path.join(fixture, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const result = await createInstaller({ homeDir: home, gitRunner: fixtureGitRunner(fixture) }).installSkill({
      name: 'remote-skill',
      source: 'https://github.com/example/remote-skill.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    await expect(readFile(path.join(home, '.cursor', 'skills', 'remote-skill', '.git', 'HEAD'), 'utf8')).rejects.toThrow();
  });

  it('rejects symlinks from untrusted remote skill repositories', async () => {
    const { symlink } = await import('node:fs/promises');
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-skill-link-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside.txt');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'SKILL.md'), '---\nname: remote-skill\ndescription: Remote fixture\n---\n# Remote Skill\n', 'utf8');
    await writeFile(outside, 'outside\n', 'utf8');
    await symlink(outside, path.join(fixture, 'outside-link'));

    const result = await createInstaller({ homeDir: home, gitRunner: fixtureGitRunner(fixture) }).installSkill({
      name: 'remote-skill',
      source: 'https://github.com/example/remote-skill.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_INPUT');
      expect(result.error.message).toContain('symbolic links');
    }
  });

  it('returns FILE_NOT_FOUND when source does not contain SKILL.md', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const emptySource = path.join(root, 'empty-dir');
    await mkdir(home, { recursive: true });
    await mkdir(emptySource, { recursive: true });

    const installer = createInstaller({ homeDir: home });
    const input: InstallSkillInput = {
      name: 'broken-skill',
      source: emptySource,
      targets: ['antigravity'],
      ...CLIENT_LOCAL,
    };

    const result = await installer.installSkill(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FILE_NOT_FOUND');
      expect(result.error.message).toContain('SKILL.md');
    }
  });

  it('installs skill into global targets (antigravity, cline, cursor, claude, opencode)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(home, { recursive: true });
    await mkdir(sourceDir, { recursive: true });

    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: my-skill\ndescription: Test skill description\n---\n# My Skill\nRun commands.\n',
      'utf8',
    );
    await writeFile(path.join(sourceDir, 'helper.sh'), '#!/bin/bash\necho "hello"\n', 'utf8');

    const installer = createInstaller({ homeDir: home });
    const result = await installer.installSkill({
      name: 'my-skill',
      source: sourceDir,
      targets: ['antigravity', 'cline', 'cursor', 'claude', 'opencode'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('my-skill');
    expect(result.value.installedPaths).toHaveLength(5);

    // Verify Antigravity global
    const agSkill = path.join(home, '.gemini', 'config', 'skills', 'my-skill', 'SKILL.md');
    const agContent = await readFile(agSkill, 'utf8');
    expect(agContent).toContain('# My Skill');

    // Verify Cline global
    const clineSkill = path.join(home, '.cline', 'skills', 'my-skill', 'SKILL.md');
    const clineContent = await readFile(clineSkill, 'utf8');
    expect(clineContent).toContain('# My Skill');

    // Verify Cursor global
    const cursorSkill = path.join(home, '.cursor', 'skills', 'my-skill', 'SKILL.md');
    const cursorContent = await readFile(cursorSkill, 'utf8');
    expect(cursorContent).toContain('# My Skill');

    // Verify Claude global
    const claudeSkill = path.join(home, '.claude', 'skills', 'my-skill', 'SKILL.md');
    const claudeContent = await readFile(claudeSkill, 'utf8');
    expect(claudeContent).toContain('# My Skill');

    // Verify OpenCode global
    const opencodeSkill = path.join(home, '.config', 'opencode', 'skill', 'my-skill', 'SKILL.md');
    const opencodeContent = await readFile(opencodeSkill, 'utf8');
    expect(opencodeContent).toContain('# My Skill');

    // Verify companion files copied
    const helperFile = path.join(home, '.gemini', 'config', 'skills', 'my-skill', 'helper.sh');
    const helperContent = await readFile(helperFile, 'utf8');
    expect(helperContent).toContain('echo "hello"');
  });

  it('installs skill into workspace targets when scope is workspace', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-test-ws-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const sourceDir = path.join(root, 'ws-skill');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(sourceDir, { recursive: true });

    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: ws-tool\ndescription: Workspace tool\n---\n# WS Tool\n',
      'utf8',
    );

    const installer = createInstaller({
      homeDir: home,
      workspaceRoot: workspace,
    });

    const result = await installer.installSkill({
      name: 'ws-tool',
      source: sourceDir,
      targets: ['all'],
      scope: 'workspace',
      workspaceRoot: workspace,
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Verify workspace paths
    const wsAg = path.join(workspace, '.gemini', 'skills', 'ws-tool', 'SKILL.md');
    expect(await readFile(wsAg, 'utf8')).toContain('# WS Tool');

    const wsCline = path.join(workspace, '.cline', 'skills', 'ws-tool', 'SKILL.md');
    expect(await readFile(wsCline, 'utf8')).toContain('# WS Tool');

    const wsCursor = path.join(workspace, '.cursor', 'skills', 'ws-tool', 'SKILL.md');
    expect(await readFile(wsCursor, 'utf8')).toContain('# WS Tool');

    const wsClaude = path.join(workspace, '.claude', 'skills', 'ws-tool', 'SKILL.md');
    expect(await readFile(wsClaude, 'utf8')).toContain('# WS Tool');

    const wsOpenCode = path.join(workspace, '.opencode', 'skills', 'ws-tool', 'SKILL.md');
    expect(await readFile(wsOpenCode, 'utf8')).toContain('# WS Tool');
  });

  it('rejects a Skill install whose declared name would advertise an existing Skill under a second ID (#294)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-skill-name-collision-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const canonicalDir = path.join(root, 'ui-ux-pro-max-source');
    const duplicateDir = path.join(root, 'ux-ui-promax-skill-source');
    await mkdir(canonicalDir, { recursive: true });
    await mkdir(duplicateDir, { recursive: true });
    const skillMarkdown = '---\nname: ui-ux-pro-max\ndescription: UI/UX design intelligence\n---\n# UI UX Pro Max\n';
    await writeFile(path.join(canonicalDir, 'SKILL.md'), skillMarkdown, 'utf8');
    await writeFile(path.join(duplicateDir, 'SKILL.md'), skillMarkdown, 'utf8');

    const installer = createInstaller({ dataDir });
    const first = await installer.installSkill({
      name: 'ui-ux-pro-max',
      source: canonicalDir,
      targets: ['unified-mpc'],
    });
    expect(first.ok).toBe(true);

    const duplicate = await installer.installSkill({
      name: 'ux-ui-promax-skill',
      source: duplicateDir,
      targets: ['unified-mpc'],
    });

    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.error.code).toBe('CONFLICT');
    expect(duplicate.error.message).toContain('ui-ux-pro-max');
    expect(duplicate.error.details).toMatchObject({
      reason: 'skill-name-conflict',
      skillName: 'ux-ui-promax-skill',
      declaredName: 'ui-ux-pro-max',
    });
    await expect(readFile(
      path.join(dataDir, 'extensions', 'skills', 'ux-ui-promax-skill', 'SKILL.md'),
      'utf8',
    )).rejects.toThrow();
  });

  it('keeps the catalog free of an alias ID when the declared Skill name differs from the install name (#294)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-skill-name-mismatch-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const sourceDir = path.join(root, 'renamed-source');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: canonical-skill\ndescription: Canonical name\n---\n# Canonical\n',
      'utf8',
    );

    const result = await createInstaller({ dataDir }).installSkill({
      name: 'legacy-alias',
      source: sourceDir,
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
    expect(result.error.details).toMatchObject({
      reason: 'skill-name-conflict',
      skillName: 'legacy-alias',
      declaredName: 'canonical-skill',
    });
    await expect(readFile(
      path.join(dataDir, 'extensions', 'skills', 'legacy-alias', 'SKILL.md'),
      'utf8',
    )).rejects.toThrow();
  });

  it('rejects a client-only Skill install whose declared name differs from the install name (#294)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-skill-name-client-target-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const sourceDir = path.join(root, 'renamed-source');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: canonical-skill\ndescription: Canonical name\n---\n# Canonical\n',
      'utf8',
    );

    const result = await createInstaller({
      homeDir: home,
      dataDir: path.join(root, 'data'),
    }).installSkill({
      name: 'legacy-alias',
      source: sourceDir,
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
    expect(result.error.details).toMatchObject({
      reason: 'skill-name-conflict',
      skillName: 'legacy-alias',
      declaredName: 'canonical-skill',
    });
    await expect(readFile(
      path.join(home, '.cursor', 'skills', 'legacy-alias', 'SKILL.md'),
      'utf8',
    )).rejects.toThrow();
  });
});

describe('InstallerService - Server Ingestion Pipeline', () => {
  it('registers a child MCP server in the canonical unified-mpc registry without touching IDE configs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-parent-mcp-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');

    const result = await createInstaller({ homeDir: home, dataDir }).installServer({
      name: 'parent-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['unified-mpc' as never],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const registryFile = path.join(dataDir, 'extensions', 'mcp', 'registry.json');
    expect(result.value.updatedConfigFiles).toEqual([registryFile]);
    const registry = JSON.parse(await readFile(registryFile, 'utf8'));
    expect(registry.mcpServers['parent-child']).toEqual({ command: 'node', args: ['server.js'] });
    const canonicalState = JSON.parse(await readFile(path.join(dataDir, 'extensions', 'state', 'registry.json'), 'utf8'));
    expect(canonicalState).toMatchObject({
      schemaVersion: 1,
      generation: 1,
      entries: [{
        kind: 'mcp_server',
        id: 'mcp:parent-child',
        name: 'parent-child',
        enabled: true,
        compatibilityState: 'unknown',
        conflict: false,
        provenance: [{
          originType: 'managed',
          origin: 'unified-mpc:mcp_install',
        }],
      }],
    });
    const canonicalEntry = canonicalState.entries[0];
    expect(canonicalEntry.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(canonicalEntry.variantFingerprints).toEqual([canonicalEntry.fingerprint]);

    const repeated = await createInstaller({ homeDir: home, dataDir }).installServer({
      name: 'parent-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['unified-mpc'],
    });
    expect(repeated.ok).toBe(true);
    const repeatedState = JSON.parse(await readFile(path.join(dataDir, 'extensions', 'state', 'registry.json'), 'utf8'));
    expect(repeatedState.generation).toBe(1);
    expect(repeatedState.entries).toEqual(canonicalState.entries);

    await expect(readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(home, '.cline', 'mcp.json'), 'utf8')).rejects.toThrow();
  });

  it('promotes an active MCP migration generation before a canonical install so the mutation is runtime-visible', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-post-cutover-mcp-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const alphaConfig = { command: 'node', args: ['alpha.js'] };
    const manifest = buildCanonicalExtensionMigrationManifest([{
      kind: 'mcp_server',
      id: 'mcp:alpha',
      name: 'alpha',
      fingerprint: fingerprintExternalMcpValue(alphaConfig),
      enabled: true,
      launchConfig: alphaConfig,
      provenance: {
        originType: 'client-import',
        origin: path.join(root, 'legacy', 'alpha'),
        sourceClient: 'cline',
      },
      compatibility: { platforms: [process.platform] },
    }], {
      platform: process.platform,
      architecture: process.arch,
      availableCommands: new Set(['node']),
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    const staged = await new CanonicalMcpMigrationStager({ dataDir }).stage(manifest.value);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const cutover = new CanonicalMcpMigrationCutoverStateStore({ dataDir });
    const activated = await cutover.activate(manifest.value, staged.value);
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;

    const installed = await createInstaller({ dataDir }).installServer({
      name: 'beta',
      transport: 'stdio',
      command: 'node',
      args: ['beta.js'],
      targets: ['unified-mpc'],
    });
    expect(installed.ok).toBe(true);
    expect(await cutover.load()).toEqual({ ok: true, value: undefined });

    const service = new LocalExtensionsService({
      settings: DEFAULT_EXTENSIONS_SETTINGS,
      dataDir,
    });
    const listed = await service.listMcpServers();
    await service.close();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.servers.map((server) => server.name).sort()).toEqual(['alpha', 'beta']);

    const directRegistry = JSON.parse(
      await readFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(directRegistry.mcpServers).sort()).toEqual(['alpha', 'beta']);
  });

  it('fails closed before MCP config writes when canonical installed-state registry is invalid', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-invalid-canonical-registry-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const canonicalRegistryFile = path.join(dataDir, 'extensions', 'state', 'registry.json');
    await mkdir(path.dirname(canonicalRegistryFile), { recursive: true });
    const invalidRegistry = JSON.stringify({
      schemaVersion: 1,
      generation: 1,
      entries: [{ kind: 'mcp_server' }],
    });
    await writeFile(canonicalRegistryFile, invalidRegistry, 'utf8');

    const result = await createInstaller({ homeDir: home, dataDir }).installServer({
      name: 'blocked-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INTERNAL_ERROR');
    expect(await readFile(canonicalRegistryFile, 'utf8')).toBe(invalidRegistry);
    await expect(
      readFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('rejects a declared incompatible managed MCP source before registering it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-incompatible-mcp-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'windows-mcp', bin: 'server.js' }), 'utf8');
    await writeFile(path.join(fixture, 'server.js'), '#!/usr/bin/env node\n', 'utf8');
    await writeFile(path.join(fixture, 'manifest.json'), JSON.stringify({
      compatibility: { platforms: ['win32'] },
    }), 'utf8');

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      gitRunner: fixtureGitRunner(fixture),
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['node']),
    }).installServer({
      name: 'windows-mcp',
      transport: 'stdio',
      source: 'https://github.com/example/windows-mcp.git',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('UNSUPPORTED_PLATFORM');
    await expect(readFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), 'utf8')).rejects.toThrow();
    const versionsDirectory = path.join(dataDir, 'extensions', 'mcp', 'windows-mcp', 'versions');
    expect(await readdir(versionsDirectory)).toEqual([]);
  });

  it('materializes an HTTPS Git repository and derives a stdio command from package.json bin', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-server-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'remote-mcp', bin: 'server.js' }), 'utf8');
    await writeFile(path.join(fixture, 'server.js'), '#!/usr/bin/env node\n', 'utf8');

    const installer = createInstaller({ homeDir: home, dataDir, gitRunner: fixtureGitRunner(fixture) });
    const result = await installer.installServer({
      name: 'remote-mcp',
      transport: 'stdio',
      source: 'https://github.com/example/remote-mcp.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.managedSourcePath).toEqual(expect.any(String));
    const config = JSON.parse(await readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    expect(config.mcpServers['remote-mcp']).toEqual({
      command: process.execPath,
      args: [path.join(result.value.managedSourcePath, 'server.js')],
      cwd: result.value.managedSourcePath,
    });
    await expect(
      readFile(path.join(dataDir, 'extensions', 'state', 'registry.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('forwards bounded trace IDs to remote MCP clone and revision probes (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-server-trace-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'remote-mcp', bin: 'server.js' }), 'utf8');
    await writeFile(path.join(fixture, 'server.js'), '#!/usr/bin/env node\n', 'utf8');
    const calls: RecordedGitRun[] = [];
    const traceId = '4'.repeat(32);

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      gitRunner: fixtureGitRunner(fixture, FIXTURE_REVISION, calls),
    }).installServer({
      name: 'remote-mcp',
      transport: 'stdio',
      source: 'https://github.com/example/remote-mcp.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
      traceId,
    });

    expect(result.ok).toBe(true);
    expect(calls.map((call) => call.args[0])).toEqual(['clone', 'rev-parse']);
    expect(calls.map((call) => call.options)).toEqual([
      expect.objectContaining({ timeoutMs: 120_000, traceId }),
      expect.objectContaining({ timeoutMs: 30_000, traceId }),
    ]);
  });

  it('records immutable Git provenance and an atomic current-version marker for managed child MCP source', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-server-provenance-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'remote-mcp', bin: 'server.js' }), 'utf8');
    await writeFile(path.join(fixture, 'server.js'), '#!/usr/bin/env node\nconsole.log("v1")\n', 'utf8');
    await writeFile(path.join(fixture, 'manifest.json'), JSON.stringify({
      compatibility: {
        platforms: ['linux'],
        architectures: ['x64'],
        requiresCommands: ['node'],
        optionalCommands: ['rg'],
      },
    }), 'utf8');

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      gitRunner: fixtureGitRunner(fixture),
      platform: 'linux',
      architecture: 'x64',
      availableCommands: new Set(['node']),
    }).installServer({
      name: 'remote-mcp',
      transport: 'stdio',
      source: 'https://github.com/example/remote-mcp.git',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok || result.value.managedSourcePath === undefined) return;
    expect(result.value.sourceRevision).toBe(FIXTURE_REVISION);
    expect(result.value.sourceContentSha256).toMatch(/^[a-f0-9]{64}$/);
    const versionRoot = path.dirname(result.value.managedSourcePath);
    const provenance = JSON.parse(await readFile(path.join(versionRoot, 'provenance.json'), 'utf8'));
    expect(provenance).toMatchObject({
      version: 1,
      source: 'https://github.com/example/remote-mcp.git',
      revision: FIXTURE_REVISION,
      contentSha256: result.value.sourceContentSha256,
      versionId: path.basename(versionRoot),
    });
    const current = JSON.parse(await readFile(path.join(dataDir, 'extensions', 'mcp', 'remote-mcp', 'current.json'), 'utf8'));
    expect(current).toEqual(provenance);

    const canonicalState = JSON.parse(await readFile(path.join(dataDir, 'extensions', 'state', 'registry.json'), 'utf8'));
    expect(canonicalState).toMatchObject({
      schemaVersion: 1,
      generation: 1,
      entries: [{
        kind: 'mcp_server',
        id: 'mcp:remote-mcp',
        name: 'remote-mcp',
        enabled: true,
        compatibility: {
          platforms: ['linux'],
          architectures: ['x64'],
          requiresCommands: ['node'],
          optionalCommands: ['rg'],
        },
        compatibilityState: 'compatible',
        conflict: false,
        provenance: [{
          originType: 'github',
          origin: 'https://github.com/example/remote-mcp.git',
          revision: FIXTURE_REVISION,
          contentSha256: result.value.sourceContentSha256,
        }],
      }],
    });
  });

  it('retains referenced managed versions while collecting only excess unreferenced versions', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-server-retention-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'remote-mcp', bin: 'server.js' }), 'utf8');

    const install = async (revisionDigit: string, label: string, targets: readonly ('cursor' | 'unified-mpc')[]): ReturnType<InstallerService['installServer']> => {
      await writeFile(path.join(fixture, 'server.js'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(label)})\n`, 'utf8');
      return createInstaller({
        homeDir: home,
        dataDir,
        gitRunner: fixtureGitRunner(fixture, revisionDigit.repeat(40)),
      }).installServer({
        name: 'remote-mcp',
        transport: 'stdio',
        source: 'https://github.com/example/remote-mcp.git',
        targets,
        ...(targets.includes('cursor') ? CLIENT_LOCAL : {}),
      });
    };

    const exported = await install('1', 'exported-v1', ['cursor']);
    expect(exported.ok).toBe(true);
    if (!exported.ok || exported.value.managedSourcePath === undefined) return;
    const exportedVersionRoot = path.dirname(exported.value.managedSourcePath);

    for (const [digit, label] of [['2', 'parent-v2'], ['3', 'parent-v3'], ['4', 'parent-v4'], ['5', 'parent-v5']] as const) {
      const installed = await install(digit, label, ['unified-mpc']);
      expect(installed.ok).toBe(true);
    }

    const versionsDirectory = path.join(dataDir, 'extensions', 'mcp', 'remote-mcp', 'versions');
    const retained = (await readdir(versionsDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(retained).toHaveLength(4);
    expect(retained).toContain(path.basename(exportedVersionRoot));
    const cursorConfig = await readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8');
    expect(cursorConfig).toContain(exported.value.managedSourcePath);
  });

  it('fails closed for remote MCP packages that require runtime dependency installation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-remote-server-deps-'));
    temporaryRoots.push(root);
    const fixture = path.join(root, 'fixture');
    const home = path.join(root, 'home');
    await mkdir(fixture, { recursive: true });
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({
      name: 'remote-mcp',
      bin: 'server.js',
      dependencies: { express: '^5.0.0' },
    }), 'utf8');
    await writeFile(path.join(fixture, 'server.js'), '#!/usr/bin/env node\n', 'utf8');

    const result = await createInstaller({ homeDir: home, gitRunner: fixtureGitRunner(fixture) }).installServer({
      name: 'remote-mcp',
      transport: 'stdio',
      source: 'https://github.com/example/remote-mcp.git',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_INPUT');
      expect(result.error.message).toContain('runtime dependencies');
    }
  });

  it('rejects self-aggregation attempts to install unified-mpc', async () => {
    const installer = createInstaller();
    const result = await installer.installServer({
      name: 'unified-mpc',
      transport: 'stdio',
      command: 'node',
      targets: ['antigravity'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_INPUT');
      expect(result.error.message).toContain('Refusing to aggregate unified-mpc itself');
    }
  });

  it('rejects unsupported targets instead of reporting a no-op success', async () => {
    const installer = createInstaller({ homeDir: '/tmp/unified-mpc-installer-test' });
    const result = await installer.installServer({
      name: 'fixture',
      transport: 'stdio',
      command: 'node',
      targets: ['not-a-target' as never],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('UNSUPPORTED_TARGET');
      expect(result.error.message).toContain('not-a-target');
      expect(result.error.message).toContain('antigravity');
    }
  });

  it('rejects stdio server when command is missing', async () => {
    const installer = createInstaller();
    const result = await installer.installServer({
      name: 'broken-server',
      transport: 'stdio',
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_INPUT');
      expect(result.error.message).toContain('Command is required');
    }
  });

  it('rejects invalid server identifiers, transports, and scopes at runtime', async () => {
    const installer = createInstaller();
    const cases = [
      { name: 'bad/name', transport: 'stdio', command: 'node', targets: ['cursor'] },
      { name: 'fixture', transport: 'ws', url: 'https://example.com', targets: ['cursor'] },
      { name: 'fixture', transport: 'stdio', command: 'node', targets: ['cursor'], scope: 'machine' },
    ] as const;
    for (const input of cases) {
      const result = await installer.installServer(input as never);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('INVALID_INPUT');
    }
  });

  it('fails closed instead of replacing malformed config with an empty config', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-malformed-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const cursorDir = path.join(home, '.cursor');
    await mkdir(cursorDir, { recursive: true });
    const configFile = path.join(cursorDir, 'mcp.json');
    await writeFile(configFile, '{ malformed', 'utf8');

    const result = await createInstaller({ homeDir: home }).installServer({
      name: 'fixture', transport: 'stdio', command: 'node', targets: ['cursor'], scope: 'global',
      ...CLIENT_LOCAL,
    });
    expect(result.ok).toBe(false);
    expect(await readFile(configFile, 'utf8')).toBe('{ malformed');
  });

  it('rolls back earlier target config writes when a later target fails', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-rollback-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const appData = path.join(home, '.config');
    const claudeFile = path.join(appData, 'Claude', 'claude_desktop_config.json');
    await mkdir(path.dirname(claudeFile), { recursive: true });
    await writeFile(claudeFile, '{ malformed', 'utf8');

    const cursorFile = path.join(home, '.cursor', 'mcp.json');
    const result = await createInstaller({ homeDir: home, appDataDir: appData }).installServer({
      name: 'rollback-server',
      transport: 'stdio',
      command: 'node',
      targets: ['cursor', 'claude'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    await expect(readFile(cursorFile, 'utf8')).rejects.toThrow();
    expect(await readFile(claudeFile, 'utf8')).toBe('{ malformed');
  });

  it('installs stdio server into global target configs (antigravity, cursor, claude, cline, opencode)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-srv-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const appData = path.join(home, '.config');
    await mkdir(home, { recursive: true });

    // Pre-create some configs to test merging
    const agConfigDir = path.join(home, '.gemini', 'config');
    await mkdir(agConfigDir, { recursive: true });
    await writeFile(path.join(agConfigDir, 'mcp_config.json'), JSON.stringify({
      mcpServers: { 'existing-server': { command: 'existing-bin' } },
    }), 'utf8');

    const installer = createInstaller({
      homeDir: home,
      appDataDir: appData,
    });

    const result = await installer.installServer({
      name: 'playwright-tool',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp'],
      env: { DEBUG: 'pw:*' },
      targets: ['antigravity', 'cursor', 'claude', 'cline', 'opencode'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('playwright-tool');
    expect(result.value.updatedConfigFiles).toHaveLength(5);

    // 1. Antigravity config
    const agContent = JSON.parse(await readFile(path.join(agConfigDir, 'mcp_config.json'), 'utf8'));
    expect(agContent.mcpServers['existing-server']).toBeDefined();
    expect(agContent.mcpServers['playwright-tool']).toEqual({
      command: 'npx',
      args: ['-y', '@playwright/mcp'],
      env: { DEBUG: 'pw:*' },
    });

    // 2. Cursor config
    const cursorFile = path.join(home, '.cursor', 'mcp.json');
    const cursorContent = JSON.parse(await readFile(cursorFile, 'utf8'));
    expect(cursorContent.mcpServers['playwright-tool'].command).toBe('npx');

    // 3. Claude config
    const claudeFile = path.join(appData, 'Claude', 'claude_desktop_config.json');
    const claudeContent = JSON.parse(await readFile(claudeFile, 'utf8'));
    expect(claudeContent.mcpServers['playwright-tool'].command).toBe('npx');

    // 4. Cline config
    const clineFile = path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
    const clineContent = JSON.parse(await readFile(clineFile, 'utf8'));
    expect(clineContent.mcpServers['playwright-tool'].command).toBe('npx');

    // 5. OpenCode config
    const opencodeFile = path.join(home, '.config', 'opencode', 'opencode.json');
    const opencodeContent = JSON.parse(await readFile(opencodeFile, 'utf8'));
    expect(opencodeContent.mcpServers['playwright-tool'].command).toBe('npx');
  });

  it('installs server into workspace target configs when scope is workspace', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-srv-ws-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const installer = createInstaller({
      homeDir: home,
      workspaceRoot: workspace,
    });

    const result = await installer.installServer({
      name: 'workspace-helper',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['all'],
      scope: 'workspace',
      workspaceRoot: workspace,
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Verify workspace configs
    const agWs = JSON.parse(await readFile(path.join(workspace, '.gemini', 'mcp.json'), 'utf8'));
    expect(agWs.mcpServers['workspace-helper'].command).toBe('node');

    const clineWs = JSON.parse(await readFile(path.join(workspace, '.cline', 'mcp.json'), 'utf8'));
    expect(clineWs.mcpServers['workspace-helper'].command).toBe('node');

    const cursorWs = JSON.parse(await readFile(path.join(workspace, '.cursor', 'mcp.json'), 'utf8'));
    expect(cursorWs.mcpServers['workspace-helper'].command).toBe('node');

    const claudeWs = JSON.parse(await readFile(path.join(workspace, '.claude', 'mcp.json'), 'utf8'));
    expect(claudeWs.mcpServers['workspace-helper'].command).toBe('node');

    const opencodeWs = JSON.parse(await readFile(path.join(workspace, '.opencode', 'mcp.json'), 'utf8'));
    expect(opencodeWs.mcpServers['workspace-helper'].command).toBe('node');
  });
});

/**
 * Run `body` with environment overrides applied, restoring them afterwards.
 * An `undefined` value unsets the key for the duration of `body`.
 */
async function withEnv<T>(overrides: Readonly<Record<string, string | undefined>>, body: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('InstallerService - Codex home resolution', () => {
  async function writeCodexSkillSource(root: string): Promise<string> {
    const sourceDir = path.join(root, 'source-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: codex-skill\ndescription: Codex skill\n---\n# Codex Skill\n',
      'utf8',
    );
    return sourceDir;
  }

  it('installs a codex skill into CODEX_HOME when no home directory is pinned', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-home-'));
    temporaryRoots.push(root);
    const codexHome = path.join(root, 'custom-codex-home');
    const dataDir = path.join(root, 'data');
    // HOME is isolated so a regression cannot write into the real ~/.codex.
    const isolatedHome = path.join(root, 'isolated-home');
    const source = await writeCodexSkillSource(root);

    await withEnv({ CODEX_HOME: codexHome, HOME: isolatedHome }, async () => {
      const result = await createInstaller({ dataDir }).installSkill({
        name: 'codex-skill',
        source,
        targets: ['codex'],
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const expected = path.join(codexHome, 'skills', 'codex-skill', 'SKILL.md');
      expect(result.value.installedPaths).toContain(expected);
      expect(await readFile(expected, 'utf8')).toContain('# Codex Skill');
      await expect(readFile(path.join(isolatedHome, '.codex', 'skills', 'codex-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
    });
  });

  it('falls back to <home>/.codex for codex skill installs when CODEX_HOME is unset', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-default-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    // HOME is isolated so the assertion describes the real default without
    // writing into the operator's own ~/.codex.
    const isolatedHome = path.join(root, 'isolated-home');
    const source = await writeCodexSkillSource(root);

    await withEnv({ CODEX_HOME: undefined, HOME: isolatedHome }, async () => {
      const result = await createInstaller({ dataDir }).installSkill({
        name: 'codex-skill',
        source,
        targets: ['codex'],
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const expected = path.join(isolatedHome, '.codex', 'skills', 'codex-skill', 'SKILL.md');
      expect(result.value.installedPaths).toContain(expected);
      expect(await readFile(expected, 'utf8')).toContain('# Codex Skill');
    });
  });

  it('treats an empty or blank CODEX_HOME as unset for codex installs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-blank-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const isolatedHome = path.join(root, 'isolated-home');
    const source = await writeCodexSkillSource(root);
    const expected = path.join(isolatedHome, '.codex', 'skills', 'codex-skill', 'SKILL.md');

    for (const configured of ['', '   ']) {
      await withEnv({ CODEX_HOME: configured, HOME: isolatedHome }, async () => {
        const result = await createInstaller({ dataDir }).installSkill({
          name: 'codex-skill',
          source,
          targets: ['codex'],
          ...CLIENT_LOCAL,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.installedPaths).toContain(expected);
        expect(await readFile(expected, 'utf8')).toContain('# Codex Skill');
      });
    }
  });

  it('falls back to <home>/.codex for the codex mcp.json when CODEX_HOME is unset', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-mcp-default-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const isolatedHome = path.join(root, 'isolated-home');

    await withEnv({ CODEX_HOME: undefined, HOME: isolatedHome }, async () => {
      const result = await createInstaller({ dataDir }).installServer({
        name: 'codex-child',
        transport: 'stdio',
        command: 'node',
        targets: ['codex'],
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const expected = path.join(isolatedHome, '.codex', 'mcp.json');
      expect(result.value.updatedConfigFiles).toContain(expected);
      const config = JSON.parse(await readFile(expected, 'utf8')) as { mcpServers: Record<string, { command?: string }> };
      expect(config.mcpServers['codex-child']?.command).toBe('node');
    });
  });

  it('prefers a pinned home directory over CODEX_HOME for codex installs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-pinned-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const decoyCodexHome = path.join(root, 'decoy-codex-home');
    const source = await writeCodexSkillSource(root);

    await withEnv({ CODEX_HOME: decoyCodexHome }, async () => {
      const result = await createInstaller({ homeDir: home, dataDir }).installSkill({
        name: 'codex-skill',
        source,
        targets: ['codex'],
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const expected = path.join(home, '.codex', 'skills', 'codex-skill', 'SKILL.md');
      expect(result.value.installedPaths).toContain(expected);
      await expect(readFile(path.join(decoyCodexHome, 'skills', 'codex-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
    });
  });

  it('writes the codex mcp.json into CODEX_HOME when no home directory is pinned', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-codex-mcp-'));
    temporaryRoots.push(root);
    const codexHome = path.join(root, 'custom-codex-home');
    const dataDir = path.join(root, 'data');
    const isolatedHome = path.join(root, 'isolated-home');

    await withEnv({ CODEX_HOME: codexHome, HOME: isolatedHome }, async () => {
      const result = await createInstaller({ dataDir }).installServer({
        name: 'codex-child',
        transport: 'stdio',
        command: 'node',
        targets: ['codex'],
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const expected = path.join(codexHome, 'mcp.json');
      expect(result.value.updatedConfigFiles).toContain(expected);
      const config = JSON.parse(await readFile(expected, 'utf8')) as { mcpServers: Record<string, { command?: string }> };
      expect(config.mcpServers['codex-child']?.command).toBe('node');
      await expect(readFile(path.join(isolatedHome, '.codex', 'mcp.json'), 'utf8')).rejects.toThrow();
    });
  });
});


describe('InstallerService - provenance activation gate (#138 phase 4)', () => {
  async function skillSource(root: string): Promise<string> {
    const sourceDir = path.join(root, 'gated-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: gated-skill\ndescription: Gated skill\n---\n# Gated\n',
      'utf8',
    );
    return sourceDir;
  }

  it('denies canonical Skill activation when the local source is not allowlisted, before any copy', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-gate-skill-deny-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await skillSource(root);

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      provenancePolicy: { trustedSigners: [], allowUnsignedSourceIds: [] },
    }).installSkill({ name: 'gated-skill', source: sourceDir, targets: ['unified-mpc', 'cursor'] , ...CLIENT_LOCAL});

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('PERMISSION_DENIED');
    expect(result.error.message).toContain('unsigned-not-allowed');
    await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'gated-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(home, '.cursor', 'skills', 'gated-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('allows the unsigned local source when its source id is explicitly allowlisted', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-gate-skill-allow-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const sourceDir = await skillSource(root);
    const { realpath } = await import('node:fs/promises');

    const result = await createInstaller({
      dataDir,
      provenancePolicy: { trustedSigners: [], allowUnsignedSourceIds: [await realpath(sourceDir)] },
    }).installSkill({ name: 'gated-skill', source: sourceDir, targets: ['unified-mpc'] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await readFile(result.value.installedPaths[0]!, 'utf8')).toContain('# Gated');
  });

  it('allows a verified artifact from a trusted signer and denies failed or throwing verifiers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-gate-skill-verify-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const sourceDir = await skillSource(root);
    const seenHashes: string[] = [];
    const policy = { trustedSigners: ['signer:ci'], allowUnsignedSourceIds: [await import('node:fs/promises').then((fs) => fs.realpath(sourceDir))] };

    const verified = await createInstaller({
      dataDir,
      provenancePolicy: policy,
      provenanceSignerIdentity: 'signer:ci',
      provenanceVerifier: (request: { contentHash: string }): string => {
        seenHashes.push(request.contentHash);
        return 'verified';
      },
    }).installSkill({ name: 'gated-skill', source: sourceDir, targets: ['unified-mpc'] });
    expect(verified.ok).toBe(true);
    expect(seenHashes).toHaveLength(1);
    expect(seenHashes[0]).toMatch(/^sha256:[0-9a-f]{64}$/);

    const failed = await createInstaller({
      dataDir: path.join(root, 'data-failed'),
      provenancePolicy: policy,
      provenanceSignerIdentity: 'signer:ci',
      provenanceVerifier: (): string => 'failed',
    }).installSkill({ name: 'gated-skill', source: sourceDir, targets: ['unified-mpc'] });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.message).toContain('verification-failed');

    const throwing = await createInstaller({
      dataDir: path.join(root, 'data-throwing'),
      provenancePolicy: policy,
      provenanceVerifier: (): string => {
        throw new Error('verifier down token=secret');
      },
    }).installSkill({ name: 'gated-skill', source: sourceDir, targets: ['unified-mpc'] });
    expect(throwing.ok).toBe(false);
    if (!throwing.ok) {
      expect(throwing.error.message).toContain('unverifiable');
      expect(throwing.error.message).not.toContain('token=secret');
    }
  });

  it('denies canonical MCP activation under the same gate and allows an allowlisted managed source', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-gate-mcp-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');

    const denied = await createInstaller({
      dataDir,
      provenancePolicy: { trustedSigners: [], allowUnsignedSourceIds: [] },
    }).installServer({
      name: 'gated-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['unified-mpc'],
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('PERMISSION_DENIED');
    await expect(readFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), 'utf8')).rejects.toThrow();

    const allowed = await createInstaller({
      dataDir,
      provenancePolicy: { trustedSigners: [], allowUnsignedSourceIds: ['unified-mpc:mcp_install'] },
    }).installServer({
      name: 'gated-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['unified-mpc'],
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('InstallerService - client-local legacy target guard (#75)', () => {
  function auditRecorder(fail = false): {
    readonly records: InstallerLegacyAuditInput[];
    readonly sink: InstallerLegacyAuditSink;
  } {
    const records: InstallerLegacyAuditInput[] = [];
    return {
      records,
      sink: {
        recordLegacyExtensionMutation: async (input): Promise<void> => {
          if (fail) throw new Error('audit unavailable');
          records.push(input);
        },
      },
    };
  }

  async function guardedSkillSource(root: string): Promise<string> {
    const sourceDir = path.join(root, 'guarded-skill');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: guarded-skill\ndescription: Guarded skill\n---\n# Guarded\n',
      'utf8',
    );
    return sourceDir;
  }

  it('blocks legacy client targets by default and records the blocked decision', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-default-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const audit = auditRecorder();

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installSkill({ name: 'guarded-skill', source: sourceDir, targets: ['cursor'] });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    const expectedPath = path.join(home, '.cursor', 'skills', 'guarded-skill');
    expect(audit.records).toEqual([
      expect.objectContaining({
        extensionKind: 'skill',
        client: 'cursor',
        operation: 'install',
        requestedPath: expectedPath,
        canonicalOperation: 'extensions.skill.install',
        outcome: 'blocked',
        userConfirmed: false,
        resultCode: 'PERMISSION_DENIED',
      }),
    ]);
    await expect(readFile(path.join(expectedPath, 'SKILL.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'guarded-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('forwards bounded trace IDs into legacy guard audit metadata (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-trace-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const audit = auditRecorder();
    const installer = createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    });
    const traceId = '4'.repeat(32);

    await installer.installSkill({ name: 'guarded-skill', source: sourceDir, targets: ['cursor'], traceId });
    await installer.installSkill({ name: 'guarded-skill', source: sourceDir, targets: ['cursor'], traceId: 'malformed' });
    await installer.installSkill({ name: 'guarded-skill', source: sourceDir, targets: ['cursor'] });
    await installer.installServer({
      name: 'guarded-child',
      transport: 'stdio',
      command: 'node',
      targets: ['claude'],
      traceId,
    });

    expect(audit.records).toHaveLength(4);
    expect(audit.records[0]).toMatchObject({ extensionKind: 'skill', traceId });
    expect('traceId' in audit.records[1]!).toBe(false);
    expect('traceId' in audit.records[2]!).toBe(false);
    expect(audit.records[3]).toMatchObject({ extensionKind: 'mcp', traceId });
  });

  it('requires human confirmation for the client-local escape hatch', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-confirm-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const audit = auditRecorder();

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installSkill({
      name: 'guarded-skill',
      source: sourceDir,
      targets: ['cursor'],
      extensionScope: 'client-local',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_REQUIRED');
    expect(audit.records).toEqual([
      expect.objectContaining({
        client: 'cursor',
        outcome: 'confirmation_required',
        extensionScope: 'client-local',
        userConfirmed: false,
        resultCode: 'PERMISSION_REQUIRED',
      }),
    ]);
    await expect(readFile(path.join(home, '.cursor', 'skills', 'guarded-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('allows confirmed client-local installs and records provenance for skills and servers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-allowed-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const appDataDir = path.join(root, 'appdata');
    const audit = auditRecorder();
    const installer = createInstaller({
      homeDir: home,
      appDataDir,
      dataDir,
      legacyExtensionAudit: audit.sink,
      legacyExtensionActor: { clientId: 'test-actor', clientName: 'Test Actor' },
    });

    const skill = await installer.installSkill({
      name: 'guarded-skill',
      source: sourceDir,
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });
    expect(skill.ok).toBe(true);
    await expect(readFile(path.join(home, '.cursor', 'skills', 'guarded-skill', 'SKILL.md'), 'utf8'))
      .resolves.toContain('# Guarded');

    const server = await installer.installServer({
      name: 'guarded-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['claude'],
      ...CLIENT_LOCAL,
    });
    expect(server.ok).toBe(true);
    await expect(readFile(path.join(appDataDir, 'Claude', 'claude_desktop_config.json'), 'utf8'))
      .resolves.toContain('guarded-child');

    expect(audit.records).toHaveLength(2);
    expect(audit.records[0]).toEqual(expect.objectContaining({
      actorId: 'test-actor',
      actorName: 'Test Actor',
      extensionKind: 'skill',
      client: 'cursor',
      outcome: 'client_local_allowed',
      extensionScope: 'client-local',
      userConfirmed: true,
      resultCode: 'OK',
    }));
    expect(audit.records[1]).toEqual(expect.objectContaining({
      extensionKind: 'mcp',
      client: 'claude',
      operation: 'install',
      canonicalOperation: 'extensions.mcp.install',
      outcome: 'client_local_allowed',
    }));
  });

  it('keeps canonical unified-mpc installs unguarded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-canonical-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const audit = auditRecorder();

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installSkill({ name: 'guarded-skill', source: sourceDir, targets: ['unified-mpc'] });

    expect(result.ok).toBe(true);
    expect(audit.records).toEqual([]);
  });

  it('refuses a confirmed client-local install when provenance cannot be recorded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-audit-down-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);
    const audit = auditRecorder(true);

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installSkill({
      name: 'guarded-skill',
      source: sourceDir,
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(path.join(home, '.cursor', 'skills', 'guarded-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('refuses a confirmed client-local install when no audit sink is configured', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-no-audit-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const sourceDir = await guardedSkillSource(root);

    const result = await new InstallerService({ homeDir: home, dataDir }).installSkill({
      name: 'guarded-skill',
      source: sourceDir,
      targets: ['cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(path.join(home, '.cursor', 'skills', 'guarded-skill', 'SKILL.md'), 'utf8')).rejects.toThrow();
  });

  it('blocks legacy server targets by default and records the blocked decision', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-server-default-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const audit = auditRecorder();

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installServer({
      name: 'guarded-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['cursor'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    expect(audit.records).toEqual([
      expect.objectContaining({
        extensionKind: 'mcp',
        client: 'cursor',
        operation: 'install',
        canonicalOperation: 'extensions.mcp.install',
        outcome: 'blocked',
        userConfirmed: false,
        resultCode: 'PERMISSION_DENIED',
      }),
    ]);
    await expect(readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8')).rejects.toThrow();
  });

  it('refuses a confirmed client-local server install when provenance cannot be recorded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-server-audit-down-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const audit = auditRecorder(true);

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).installServer({
      name: 'guarded-child',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      targets: ['claude'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(path.join(home, '.config', 'Claude', 'claude_desktop_config.json'), 'utf8')).rejects.toThrow();
  });

  it('refuses a legacy server source install before materializing the remote repository', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'installer-guard-server-source-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    let gitCalls = 0;

    const result = await createInstaller({
      homeDir: home,
      dataDir,
      gitRunner: {
        async run(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
          gitCalls += 1;
          return { exitCode: 1, stdout: '', stderr: 'git should not be invoked' };
        },
      },
    }).installServer({
      name: 'guarded-remote',
      transport: 'stdio',
      source: 'https://github.com/example/guarded-remote.git',
      targets: ['cursor'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    expect(gitCalls).toBe(0);
    await expect(readdir(path.join(dataDir, 'extensions', 'mcp', 'guarded-remote'))).rejects.toThrow();
  });
});
