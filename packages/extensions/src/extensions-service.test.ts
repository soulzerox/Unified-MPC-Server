import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { type ResultBudget } from '@unified-mpc/domain';
import { DEFAULT_EXTENSIONS_SETTINGS } from './types.js';
import { LocalExtensionsService } from './extensions-service.js';
import { bundledSkillRootCandidates } from './create-local-extensions.js';
import { buildCanonicalExtensionMigrationManifest } from './canonical-extension-migration-manifest.js';
import { CanonicalSkillMigrationStager, fingerprintCanonicalSkillDirectory } from './canonical-skill-migration-stager.js';
import { CanonicalSkillMigrationCutoverStateStore } from './canonical-skill-migration-cutover-state.js';
import { CanonicalExtensionRegistry, type CanonicalExtensionEntry } from './canonical-extension-registry.js';
import { CanonicalMcpMigrationStager } from './canonical-mcp-migration-stager.js';
import { CanonicalMcpMigrationCutoverStateStore } from './canonical-mcp-migration-cutover-state.js';
import { attachChildStderrDrain, fingerprintExternalMcpValue, McpSessionManager, type McpClientFactory, type McpClientSession } from './mcp-session-manager.js';

function settingsWithMockServer(): typeof DEFAULT_EXTENSIONS_SETTINGS {
  return {
    ...DEFAULT_EXTENSIONS_SETTINGS,
    extraMcpServers: {
      mock: { command: 'node', args: ['mock-server.js'] },
    },
  };
}

async function currentMockContract(service: LocalExtensionsService): Promise<{ readonly descriptorFingerprint: string; readonly catalogFingerprint: string }> {
  const described = await service.describeMcpServer({ server: 'mock' });
  if (!described.ok) throw new Error('MCP description failed');
  return {
    descriptorFingerprint: described.value.provenance.descriptorFingerprint,
    catalogFingerprint: described.value.provenance.catalogFingerprint,
  };
}

describe('LocalExtensionsService MCP bridge', () => {
  it('discovers parent-owned skills and child MCP servers from the canonical unified-mpc data store', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-parent-store-'));
    try {
      const dataDir = path.join(root, 'data');
      const skillDir = path.join(dataDir, 'extensions', 'skills', 'parent-skill');
      const registryDir = path.join(dataDir, 'extensions', 'mcp');
      await mkdir(skillDir, { recursive: true });
      await mkdir(registryDir, { recursive: true });
      await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: parent-skill\ndescription: parent managed\n---\n# Parent Skill\n', 'utf8');
      await writeFile(path.join(registryDir, 'registry.json'), JSON.stringify({
        mcpServers: { 'parent-child': { command: 'node', args: ['server.js'] } },
      }), 'utf8');

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
      } as never);

      await expect(service.listSkills({ query: 'parent-skill' })).resolves.toMatchObject({
        ok: true,
        value: { skills: [expect.objectContaining({ name: 'parent-skill', source: 'unified-mpc-skills', trustTier: 'user' })] },
      });
      await expect(service.listMcpServers()).resolves.toMatchObject({
        ok: true,
        value: { servers: [expect.objectContaining({ name: 'parent-child', source: 'unified-mpc-registry', enabled: true })] },
      });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('treats direct canonical stores as exclusive runtime authority before migration cutover', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-direct-canonical-runtime-'));
    try {
      const dataDir = path.join(root, 'data');
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      const bundledRoot = path.join(root, 'bundled');
      const skillRoots = [
        [path.join(dataDir, 'extensions', 'skills', 'direct-canonical'), 'direct-canonical'],
        [path.join(home, '.agents', 'skills', 'legacy-global'), 'legacy-global'],
        [path.join(workspace, '.agents', 'skills', 'legacy-workspace'), 'legacy-workspace'],
        [path.join(bundledRoot, 'legacy-bundled'), 'legacy-bundled'],
      ] as const;
      for (const [skillRoot, name] of skillRoots) {
        await mkdir(skillRoot, { recursive: true });
        await writeFile(
          path.join(skillRoot, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`,
          'utf8',
        );
      }

      await mkdir(path.join(home, '.cursor'), { recursive: true });
      await mkdir(path.join(workspace, '.cursor'), { recursive: true });
      await mkdir(path.join(dataDir, 'extensions', 'mcp'), { recursive: true });
      await writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: { 'legacy-global': { command: 'node', args: ['legacy-global.js'] } },
      }), 'utf8');
      await writeFile(path.join(workspace, '.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: { 'legacy-workspace': { command: 'node', args: ['legacy-workspace.js'] } },
      }), 'utf8');
      await writeFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), JSON.stringify({
        mcpServers: { 'direct-canonical': { command: 'node', args: ['direct.js'] } },
      }), 'utf8');

      const service = new LocalExtensionsService({
        settings: {
          ...DEFAULT_EXTENSIONS_SETTINGS,
          extraMcpServers: {
            'legacy-settings': { command: 'node', args: ['legacy-settings.js'] },
          },
        },
        homeDir: home,
        appDataDir: path.join(root, 'appdata'),
        dataDir,
        workspaceRootProvider: async (): Promise<string> => workspace,
        bundledSkillRoots: [bundledRoot],
      } as never);

      const skills = await service.listSkills({});
      expect(skills.ok).toBe(true);
      if (!skills.ok) return;
      expect(skills.value.skills).toEqual([
        expect.objectContaining({
          name: 'direct-canonical',
          source: 'unified-mpc-skills',
        }),
        expect.objectContaining({
          name: 'legacy-bundled',
          source: 'unified-mpc-skills',
        }),
      ]);
      await expect(service.readSkill({ skillId: 'bundled:agent-skills/legacy-bundled' })).resolves.toMatchObject({
        ok: true,
        value: {
          id: 'bundled:agent-skills/legacy-bundled',
          source: 'bundled:agent-skills',
          trustTier: 'bundled',
        },
      });

      const servers = await service.listMcpServers();
      expect(servers.ok).toBe(true);
      if (!servers.ok) return;
      expect(servers.value.servers).toEqual([
        expect.objectContaining({
          name: 'direct-canonical',
          source: 'unified-mpc-registry',
          command: 'node',
        }),
      ]);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('materializes one bundled first-party generation into the direct canonical store with bundled provenance', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-direct-bundled-materialization-'));
    try {
      const dataDir = path.join(root, 'data');
      const bundledRoot = path.join(root, 'bundled');
      const bundledSkill = path.join(bundledRoot, 'ponytail');
      await mkdir(bundledSkill, { recursive: true });
      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail\n---\n# Ponytail\n',
        'utf8',
      );
      await writeFile(path.join(bundledSkill, 'policy.md'), 'first-party policy\n', 'utf8');

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
        bundledSkillRoots: [bundledRoot],
      } as never);

      const listed = await service.listSkills({ query: 'ponytail' });
      expect(listed).toMatchObject({
        ok: true,
        value: {
          skills: [expect.objectContaining({
            id: 'unified-mpc-skills/ponytail',
            source: 'unified-mpc-skills',
          })],
        },
      });

      const bundledRead = await service.readSkill({ skillId: 'bundled:agent-skills/ponytail' });
      expect(bundledRead).toMatchObject({
        ok: true,
        value: {
          id: 'bundled:agent-skills/ponytail',
          source: 'bundled:agent-skills',
          trustTier: 'bundled',
        },
      });

      const registry = await new CanonicalExtensionRegistry({ dataDir }).load();
      expect(registry).toMatchObject({
        ok: true,
        value: {
          entries: [expect.objectContaining({
            kind: 'skill',
            id: 'skill:ponytail',
            name: 'ponytail',
            provenance: [expect.objectContaining({
              originType: 'bundled',
              origin: bundledSkill,
              contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
            })],
          })],
        },
      });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a removed bundled Skill removed across fresh service reconciliation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-removal-durable-'));
    try {
      const dataDir = path.join(root, 'data');
      const bundledRoot = path.join(root, 'bundled');
      const bundledSkill = path.join(bundledRoot, 'ponytail');
      await mkdir(bundledSkill, { recursive: true });
      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail\n---\n# Ponytail\n',
        'utf8',
      );
      const options = {
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
        bundledSkillRoots: [bundledRoot],
      };
      const first = new LocalExtensionsService(options as never);
      const initial = await first.listSkills({ query: 'ponytail' });
      expect(initial).toMatchObject({
        ok: true,
        value: { skills: [expect.objectContaining({ id: 'unified-mpc-skills/ponytail' })] },
      });

      await expect(first.removeSkill({ name: '   ' }))
        .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      const removed = await first.removeSkill({ name: '  ponytail  ' });
      expect(removed).toMatchObject({ ok: true, value: { name: 'ponytail' } });
      await first.close();

      const fresh = new LocalExtensionsService(options as never);
      const afterRestart = await fresh.listSkills({ query: 'ponytail' });
      expect(afterRestart).toMatchObject({ ok: true, value: { skills: [] } });
      await expect(stat(path.join(dataDir, 'extensions', 'skills', 'ponytail'))).rejects.toThrow();
      await fresh.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reconciles bundled first-party upgrades deterministically while same-version restarts stay idempotent', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-upgrade-'));
    try {
      const dataDir = path.join(root, 'data');
      const bundledRoot = path.join(root, 'bundled');
      const bundledSkill = path.join(bundledRoot, 'ponytail');
      const managedSkillFile = path.join(dataDir, 'extensions', 'skills', 'ponytail', 'SKILL.md');
      await mkdir(bundledSkill, { recursive: true });
      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail v1\n---\nBUNDLED_V1\n',
        'utf8',
      );

      const createService = (): LocalExtensionsService => new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
        bundledSkillRoots: [bundledRoot],
      } as never);

      const first = createService();
      await expect(first.listSkills({ query: 'ponytail' })).resolves.toMatchObject({
        ok: true,
        value: { skills: [expect.objectContaining({ id: 'unified-mpc-skills/ponytail' })] },
      });
      expect(await readFile(managedSkillFile, 'utf8')).toContain('BUNDLED_V1');
      const registry = new CanonicalExtensionRegistry({ dataDir });
      const firstRegistry = await registry.load();
      expect(firstRegistry.ok).toBe(true);
      if (!firstRegistry.ok) return;
      const firstEntry = firstRegistry.value.entries.find((entry) => entry.id === 'skill:ponytail');
      expect(firstEntry).toMatchObject({
        provenance: [expect.objectContaining({ originType: 'bundled' })],
      });
      await first.close();

      const sameVersion = createService();
      await expect(sameVersion.listSkills({ query: 'ponytail' })).resolves.toMatchObject({ ok: true });
      const secondRegistry = await registry.load();
      expect(secondRegistry).toEqual(firstRegistry);
      await sameVersion.close();

      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail v2\n---\nBUNDLED_V2\n',
        'utf8',
      );

      const upgraded = createService();
      await expect(upgraded.listSkills({ query: 'ponytail' })).resolves.toMatchObject({ ok: true });
      expect(await readFile(managedSkillFile, 'utf8')).toContain('BUNDLED_V2');
      const upgradedRegistry = await registry.load();
      expect(upgradedRegistry.ok).toBe(true);
      if (!upgradedRegistry.ok) return;
      expect(upgradedRegistry.value.generation).toBe(firstRegistry.value.generation + 1);
      const upgradedEntry = upgradedRegistry.value.entries.find((entry) => entry.id === 'skill:ponytail');
      expect(upgradedEntry?.fingerprint).not.toBe(firstEntry?.fingerprint);
      expect(upgradedEntry).toMatchObject({
        provenance: [expect.objectContaining({
          originType: 'bundled',
          origin: bundledSkill,
          contentSha256: upgradedEntry?.fingerprint,
        })],
      });
      await upgraded.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves non-bundled canonical provenance when its managed payload is missing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-missing-managed-provenance-'));
    try {
      const dataDir = path.join(root, 'data');
      const bundledRoot = path.join(root, 'bundled');
      const bundledSkill = path.join(bundledRoot, 'ponytail');
      await mkdir(bundledSkill, { recursive: true });
      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail\n---\nBUNDLED_COPY\n',
        'utf8',
      );
      const fingerprint = await fingerprintCanonicalSkillDirectory(bundledSkill);
      expect(fingerprint.ok).toBe(true);
      if (!fingerprint.ok) return;

      const registry = new CanonicalExtensionRegistry({ dataDir });
      const seeded = await registry.upsertAtomically({
        kind: 'skill',
        id: 'skill:ponytail',
        name: 'ponytail',
        fingerprint: fingerprint.value,
        enabled: true,
        provenance: {
          originType: 'local-import',
          origin: path.join(root, 'user-source'),
          contentSha256: fingerprint.value,
        },
      }, {
        platform: 'linux',
        architecture: 'x64',
        availableCommands: new Set(),
      }, [], async () => undefined);
      expect(seeded.ok).toBe(true);

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
        bundledSkillRoots: [bundledRoot],
      } as never);

      const listed = await service.listSkills({ query: 'ponytail' });
      expect(listed).toMatchObject({ ok: true, value: { skills: [] } });
      const bundledRead = await service.readSkill({ skillId: 'bundled:agent-skills/ponytail' });
      expect(bundledRead).toMatchObject({
        ok: true,
        value: { source: 'bundled:agent-skills', trustTier: 'bundled' },
      });
      await expect(readFile(path.join(dataDir, 'extensions', 'skills', 'ponytail', 'SKILL.md'), 'utf8'))
        .rejects.toThrow();

      const after = await registry.load();
      expect(after).toMatchObject({
        ok: true,
        value: {
          entries: [expect.objectContaining({
            id: 'skill:ponytail',
            provenance: [expect.objectContaining({ originType: 'local-import' })],
          })],
        },
      });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not overwrite a same-name managed Skill when bundled content differs without bundled provenance', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-managed-conflict-'));
    try {
      const dataDir = path.join(root, 'data');
      const managedSkill = path.join(dataDir, 'extensions', 'skills', 'ponytail');
      const bundledRoot = path.join(root, 'bundled');
      const bundledSkill = path.join(bundledRoot, 'ponytail');
      await mkdir(managedSkill, { recursive: true });
      await mkdir(bundledSkill, { recursive: true });
      await writeFile(
        path.join(managedSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: User managed Ponytail\n---\nMANAGED_USER_COPY\n',
        'utf8',
      );
      await writeFile(
        path.join(bundledSkill, 'SKILL.md'),
        '---\nname: ponytail\ndescription: Bundled Ponytail\n---\nBUNDLED_DISTRIBUTION_COPY\n',
        'utf8',
      );

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        dataDir,
        bundledSkillRoots: [bundledRoot],
      } as never);

      const listed = await service.listSkills({ query: 'ponytail' });
      expect(listed).toMatchObject({
        ok: true,
        value: {
          skills: [expect.objectContaining({
            id: 'unified-mpc-skills/ponytail',
            source: 'unified-mpc-skills',
          })],
        },
      });
      expect(await readFile(path.join(managedSkill, 'SKILL.md'), 'utf8')).toContain('MANAGED_USER_COPY');

      const managedRead = await service.readSkill({ skillId: 'ponytail' });
      expect(managedRead).toMatchObject({
        ok: true,
        value: {
          id: 'unified-mpc-skills/ponytail',
          source: 'unified-mpc-skills',
        },
      });
      if (managedRead.ok) expect(managedRead.value.content).toContain('MANAGED_USER_COPY');

      const bundledRead = await service.readSkill({ skillId: 'bundled:agent-skills/ponytail' });
      expect(bundledRead).toMatchObject({
        ok: true,
        value: {
          id: 'bundled:agent-skills/ponytail',
          source: 'bundled:agent-skills',
          trustTier: 'bundled',
        },
      });
      if (bundledRead.ok) expect(bundledRead.value.content).toContain('BUNDLED_DISTRIBUTION_COPY');

      const registry = await new CanonicalExtensionRegistry({ dataDir }).load();
      expect(registry).toMatchObject({ ok: true, value: { entries: [] } });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('switches Skill runtime discovery to the active canonical generation without leaking legacy roots', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-active-generation-runtime-'));
    try {
      const dataDir = path.join(root, 'data');
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      const bundledRoot = path.join(root, 'bundled-skills');
      const legacyManaged = path.join(dataDir, 'extensions', 'skills', 'legacy-managed');
      const legacyGlobal = path.join(home, '.agents', 'skills', 'legacy-global');
      const legacyWorkspace = path.join(workspace, '.agents', 'skills', 'legacy-workspace');
      const legacyBundled = path.join(bundledRoot, 'legacy-bundled');
      const sourcePath = path.join(root, 'migration-source');
      for (const [skillRoot, name] of [
        [legacyManaged, 'legacy-managed'],
        [legacyGlobal, 'legacy-global'],
        [legacyWorkspace, 'legacy-workspace'],
        [legacyBundled, 'legacy-bundled'],
        [sourcePath, 'canonical-active'],
      ] as const) {
        await mkdir(skillRoot, { recursive: true });
        await writeFile(
          path.join(skillRoot, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`,
          'utf8',
        );
        await writeFile(path.join(skillRoot, 'helper.txt'), `helper:${name}\n`, 'utf8');
      }

      const fingerprint = await fingerprintCanonicalSkillDirectory(sourcePath);
      expect(fingerprint.ok).toBe(true);
      if (!fingerprint.ok) return;
      const manifest = buildCanonicalExtensionMigrationManifest([
        {
          kind: 'skill',
          id: 'skill:canonical-active',
          name: 'canonical-active',
          fingerprint: fingerprint.value,
          enabled: true,
          sourcePath,
          provenance: {
            originType: 'client-import',
            origin: sourcePath,
            sourceClient: 'cline',
          },
          compatibility: { platforms: ['linux'] },
        },
      ], {
        platform: 'linux',
        architecture: 'x64',
        availableCommands: new Set(['git']),
      });
      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;
      const staged = await new CanonicalSkillMigrationStager({ dataDir }).stage(manifest.value);
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const activated = await new CanonicalSkillMigrationCutoverStateStore({ dataDir })
        .activate(manifest.value, staged.value);
      expect(activated.ok).toBe(true);
      if (!activated.ok) return;

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: home,
        dataDir,
        workspaceRootProvider: async (): Promise<string> => workspace,
        bundledSkillRoots: [bundledRoot],
      } as never);
      const listed = await service.listSkills({});
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.skills).toEqual([
        expect.objectContaining({
          name: 'canonical-active',
          source: 'unified-mpc-skills',
        }),
      ]);
      expect(listed.value.skills).toHaveLength(staged.value.stagedSkills.length);
      expect(listed.value.skills.some((skill) => skill.name.startsWith('legacy-'))).toBe(false);

      const runtimeSkill = listed.value.skills[0]!;
      const stagedSkill = staged.value.stagedSkills[0]!;
      expect(runtimeSkill.rootPath).toBe(path.join(staged.value.generationPath, 'skills'));
      expect(runtimeSkill.canonicalSkillPath).toEqual(expect.any(String));
      const runtimeFingerprint = await fingerprintCanonicalSkillDirectory(
        path.dirname(runtimeSkill.canonicalSkillPath!),
      );
      expect(runtimeFingerprint.ok).toBe(true);
      if (!runtimeFingerprint.ok) return;
      expect(runtimeFingerprint.value).toBe(stagedSkill.fingerprint);

      const read = await service.readSkill({ skillId: runtimeSkill.id });
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.value.canonicalPath).toBe(runtimeSkill.canonicalSkillPath);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed instead of falling back to legacy roots when the active canonical generation is corrupt', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-active-generation-corrupt-'));
    try {
      const dataDir = path.join(root, 'data');
      const home = path.join(root, 'home');
      const legacyGlobal = path.join(home, '.agents', 'skills', 'legacy-global');
      const sourcePath = path.join(root, 'migration-source');
      for (const [skillRoot, name] of [
        [legacyGlobal, 'legacy-global'],
        [sourcePath, 'canonical-active'],
      ] as const) {
        await mkdir(skillRoot, { recursive: true });
        await writeFile(
          path.join(skillRoot, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`,
          'utf8',
        );
        await writeFile(path.join(skillRoot, 'helper.txt'), `helper:${name}\n`, 'utf8');
      }

      const fingerprint = await fingerprintCanonicalSkillDirectory(sourcePath);
      expect(fingerprint.ok).toBe(true);
      if (!fingerprint.ok) return;
      const manifest = buildCanonicalExtensionMigrationManifest([
        {
          kind: 'skill',
          id: 'skill:canonical-active',
          name: 'canonical-active',
          fingerprint: fingerprint.value,
          enabled: true,
          sourcePath,
          provenance: {
            originType: 'client-import',
            origin: sourcePath,
            sourceClient: 'cline',
          },
          compatibility: { platforms: ['linux'] },
        },
      ], {
        platform: 'linux',
        architecture: 'x64',
        availableCommands: new Set(['git']),
      });
      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;
      const staged = await new CanonicalSkillMigrationStager({ dataDir }).stage(manifest.value);
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const store = new CanonicalSkillMigrationCutoverStateStore({ dataDir });
      const activated = await store.activate(manifest.value, staged.value);
      expect(activated.ok).toBe(true);
      if (!activated.ok) return;

      await writeFile(
        path.join(staged.value.generationPath, staged.value.stagedSkills[0]!.relativePath, 'helper.txt'),
        'corrupt after activation\n',
        'utf8',
      );

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: home,
        dataDir,
      } as never);
      const listed = await service.listSkills({});
      expect(listed.ok).toBe(false);
      if (!listed.ok) {
        expect(listed.error.code).toBe('INTERNAL_ERROR');
        expect(listed.error.message).toContain('fingerprint');
      }
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('switches MCP runtime discovery to the verified active canonical generation without legacy leakage', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-active-mcp-runtime-'));
    try {
      const dataDir = path.join(root, 'data');
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      await mkdir(path.join(home, '.cursor'), { recursive: true });
      await mkdir(path.join(dataDir, 'extensions', 'mcp'), { recursive: true });
      await writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: { 'legacy-cursor': { command: 'node', args: ['legacy-cursor.js'] } },
      }), 'utf8');
      await writeFile(path.join(dataDir, 'extensions', 'mcp', 'registry.json'), JSON.stringify({
        mcpServers: { 'legacy-managed': { command: 'node', args: ['legacy-managed.js'] } },
      }), 'utf8');

      const canonicalConfig = { command: 'node', args: ['canonical.js'] };
      const manifest = buildCanonicalExtensionMigrationManifest([{
        kind: 'mcp_server',
        id: 'mcp:canonical-active',
        name: 'canonical-active',
        fingerprint: fingerprintExternalMcpValue(canonicalConfig),
        enabled: true,
        launchConfig: canonicalConfig,
        provenance: {
          originType: 'client-import',
          origin: path.join(root, 'source', 'canonical-active'),
          sourceClient: 'cline',
        },
        compatibility: { platforms: ['linux'] },
      }], {
        platform: 'linux',
        architecture: 'x64',
        availableCommands: new Set(['node']),
      });
      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;
      const staged = await new CanonicalMcpMigrationStager({ dataDir }).stage(manifest.value);
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const activated = await new CanonicalMcpMigrationCutoverStateStore({ dataDir })
        .activate(manifest.value, staged.value);
      expect(activated.ok).toBe(true);
      if (!activated.ok) return;

      const service = new LocalExtensionsService({
        settings: {
          ...DEFAULT_EXTENSIONS_SETTINGS,
          extraMcpServers: {
            'legacy-settings': { command: 'node', args: ['legacy-settings.js'] },
          },
        },
        homeDir: home,
        appDataDir: path.join(home, 'appdata'),
        dataDir,
        workspaceRootProvider: async (): Promise<string> => workspace,
      } as never);

      const listed = await service.listMcpServers();
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.servers).toEqual([
        expect.objectContaining({
          name: 'canonical-active',
          source: 'unified-mpc-registry',
          enabled: true,
          excluded: false,
          command: 'node',
        }),
      ]);
      expect(listed.value.servers.some((server) => server.name.startsWith('legacy-'))).toBe(false);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed in MCP runtime discovery when the active canonical generation is corrupt', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-active-mcp-corrupt-'));
    try {
      const dataDir = path.join(root, 'data');
      const canonicalConfig = { command: 'node', args: ['canonical.js'] };
      const manifest = buildCanonicalExtensionMigrationManifest([{
        kind: 'mcp_server',
        id: 'mcp:canonical-active',
        name: 'canonical-active',
        fingerprint: fingerprintExternalMcpValue(canonicalConfig),
        enabled: true,
        launchConfig: canonicalConfig,
        provenance: {
          originType: 'client-import',
          origin: path.join(root, 'source', 'canonical-active'),
          sourceClient: 'cline',
        },
        compatibility: { platforms: ['linux'] },
      }], {
        platform: 'linux',
        architecture: 'x64',
        availableCommands: new Set(['node']),
      });
      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;
      const staged = await new CanonicalMcpMigrationStager({ dataDir }).stage(manifest.value);
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const store = new CanonicalMcpMigrationCutoverStateStore({ dataDir });
      const activated = await store.activate(manifest.value, staged.value);
      expect(activated.ok).toBe(true);
      if (!activated.ok) return;

      await writeFile(staged.value.registryPath, JSON.stringify({
        mcpServers: { 'legacy-tamper': { command: 'node', args: ['tampered.js'] } },
      }) + '\n', 'utf8');

      const service = new LocalExtensionsService({
        settings: {
          ...DEFAULT_EXTENSIONS_SETTINGS,
          extraMcpServers: {
            'legacy-fallback': { command: 'node', args: ['legacy-fallback.js'] },
          },
        },
        homeDir: path.join(root, 'home'),
        dataDir,
      } as never);

      const listed = await service.listMcpServers();
      expect(listed.ok).toBe(false);
      if (!listed.ok) {
        expect(listed.error.code).toBe('INTERNAL_ERROR');
        expect(listed.error.message).toContain('registry');
      }
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers the source-tree bundled skill fallback for development runs', () => {
    const candidates = bundledSkillRootCandidates(
      undefined,
      '/usr/bin/node',
      'file:///repo/packages/extensions/src/create-local-extensions.ts',
    );
    expect(candidates).toContain('/repo/.agents/skills');
  });

  it('prefers bundled provenance when a bundled root aliases the active workspace skill root', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-alias-'));
    try {
      const workspace = path.join(root, 'workspace');
      const skillDir = path.join(workspace, '.agents', 'skills', 'ponytail');
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: ponytail\ndescription: test ponytail\n---\n', 'utf8');
      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: path.join(root, 'home'),
        workspaceRootProvider: async (): Promise<string> => workspace,
        bundledSkillRoots: [path.join(workspace, '.agents', 'skills')],
      } as never);

      const listed = await service.listSkills({ query: 'ponytail' });
      expect(listed).toMatchObject({
        ok: true,
        value: {
          skills: [expect.objectContaining({
            id: 'bundled:agent-skills/ponytail',
            trustTier: 'bundled',
          })],
        },
      });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('includes a packaged bundled-skill root without hiding global or workspace skills', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-bundled-skills-'));
    try {
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      const bundled = path.join(root, 'agent-skills');
      for (const [skillRoot, name] of [
        [path.join(home, '.agents', 'skills', 'global-skill'), 'global-skill'],
        [path.join(workspace, '.agents', 'skills', 'workspace-skill'), 'workspace-skill'],
        [path.join(bundled, 'ponytail'), 'ponytail'],
        [path.join(bundled, 'ponytail-review'), 'ponytail-review'],
        [path.join(bundled, 'ponytail-audit'), 'ponytail-audit'],
        [path.join(bundled, 'ponytail-debt'), 'ponytail-debt'],
        [path.join(bundled, 'ponytail-gain'), 'ponytail-gain'],
        [path.join(bundled, 'ponytail-help'), 'ponytail-help'],
      ] as const) {
        await mkdir(skillRoot, { recursive: true });
        await writeFile(path.join(skillRoot, 'SKILL.md'), `---\nname: ${name}\ndescription: Use when testing ${name}\n---\n# ${name}\n`, 'utf8');
      }
      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: home,
        workspaceRootProvider: async () => workspace,
        bundledSkillRoots: [bundled],
      } as never);

      const listed = await service.listSkills({});
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.skills.map((skill) => skill.name).sort()).toEqual([
        'global-skill',
        'ponytail',
        'ponytail-audit',
        'ponytail-debt',
        'ponytail-gain',
        'ponytail-help',
        'ponytail-review',
        'workspace-skill',
      ]);
      for (const skillName of ['ponytail', 'ponytail-review', 'ponytail-audit', 'ponytail-debt', 'ponytail-gain', 'ponytail-help'] as const) {
        const skill = listed.value.skills.find((entry) => entry.name === skillName);
        expect(skill).toMatchObject({
          id: `bundled:agent-skills/${skillName}`,
          source: 'bundled:agent-skills',
          trustTier: 'bundled',
        });
        await expect(service.readSkill({ skillId: `bundled:agent-skills/${skillName}` }))
          .resolves.toMatchObject({ ok: true, value: { id: `bundled:agent-skills/${skillName}`, name: skillName, trustTier: 'bundled' } });
      }
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists, describes, and calls child MCP tools through the session manager', async () => {
    const calls: string[] = [];
    const traces: Array<{ readonly traceparent?: string } | undefined> = [];
    const connectTraces: Array<{ readonly traceparent?: string } | undefined> = [];
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool', inputSchema: { type: 'object' } }],
      listResources: async () => [{ uri: 'file:///docs/readme.md', name: 'README', description: 'Project docs', mimeType: 'text/markdown' }],
      callTool: async (name, args, _signal, _timeoutMs, trace) => {
        calls.push(`${name}:${JSON.stringify(args)}`);
        traces.push(trace);
        return { content: [{ type: 'text', text: 'pong' }] };
      },
      close: async () => undefined,
    };
    const factory: McpClientFactory = {
      connect: async (_config, _signal, trace) => {
        connectTraces.push(trace);
        return session;
      },
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: factory,
    });

    const listed = await service.listMcpServers();
    expect(listed).toMatchObject({ ok: true, value: { servers: [expect.objectContaining({ name: 'mock', enabled: true })] } });

    const traceparent = `00-${'4'.repeat(32)}-${'0'.repeat(15)}1-01`;
    const described = await service.describeMcpServer({ server: 'mock' }, undefined, { traceparent });
    expect(described).toMatchObject({
      ok: true,
      value: {
        server: 'mock',
        tools: [{ name: 'ping', description: 'Ping tool' }],
      },
    });
    expect(connectTraces).toEqual([{ traceparent }]);

    const resources = await service.listMcpResources({ server: 'mock' });
    expect(resources).toMatchObject({
      ok: true,
      value: { server: 'mock', connected: true, resources: [{ uri: 'file:///docs/readme.md', name: 'README', mimeType: 'text/markdown' }] },
    });

    const called = await service.callMcpTool({
      server: 'mock', tool: 'ping', arguments: { n: 1 },
      ...(await currentMockContract(service)),
    }, undefined, undefined, { traceparent });
    expect(called.ok).toBe(true);
    expect(calls).toEqual(['ping:{"n":1}']);
    expect(traces).toEqual([{ traceparent }]);

    await service.close();
  });

  it('forwards trace metadata when listing child MCP resources establishes the connection', async (): Promise<void> => {
    const connectTraces: Array<{ readonly traceparent?: string } | undefined> = [];
    const session: McpClientSession = {
      listTools: async () => [],
      listResources: async () => [{ uri: 'file:///docs/readme.md', name: 'README', mimeType: 'text/markdown' }],
      callTool: async () => ({}),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (_config, _signal, trace): Promise<McpClientSession> => {
          connectTraces.push(trace);
          return session;
        },
      },
    });
    const traceparent = `00-${'4'.repeat(32)}-${'0'.repeat(15)}1-01`;

    const listed = await service.listMcpResources({ server: 'mock' }, undefined, { traceparent });
    expect(listed).toMatchObject({ ok: true, value: { server: 'mock', connected: true } });
    expect(connectTraces).toEqual([{ traceparent }]);
    await service.close();
  });

  it('forwards trace metadata when mandatory child MCP bootstrap establishes the connection', async (): Promise<void> => {
    const connectTraces: Array<{ readonly traceparent?: string } | undefined> = [];
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({}),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: { ...settingsWithMockServer(), mandatoryMcpServers: ['mock'] },
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (_config, _signal, trace): Promise<McpClientSession> => {
          connectTraces.push(trace);
          return session;
        },
      },
    });
    const traceparent = `00-${'4'.repeat(32)}-${'0'.repeat(15)}1-01`;

    const bootstrapped = await service.bootstrapMandatoryMcpServers(undefined, { traceparent });
    expect(bootstrapped).toMatchObject({ ok: true, value: { ready: true, servers: [{ name: 'mock', connected: true, pinned: true }] } });
    expect(connectTraces).toEqual([{ traceparent }]);
    await service.close();
  });

  it('fingerprints external MCP contracts and surfaces live tool-catalog drift', async (): Promise<void> => {
    let catalog = [{
      name: 'ping',
      description: 'Ping tool',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'number' } }, additionalProperties: false },
    }];
    const session: McpClientSession = {
      listTools: async () => catalog,
      listResources: async () => [],
      callTool: async () => ({ structuredContent: { answer: 1 }, content: [] }),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    const first = await service.describeMcpServer({ server: 'mock' });
    expect(first).toMatchObject({
      ok: true,
      value: {
        provenance: {
          trustTier: 'external',
          namespace: 'mcp:mock',
          descriptorFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          catalogFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          drift: { detected: false, reasons: [] },
        },
        tools: [expect.objectContaining({ qualifiedName: 'mcp:mock/ping', outputSchema: expect.any(Object) })],
      },
    });
    if (!first.ok) return;
    const initialFingerprint = first.value.provenance.catalogFingerprint;

    catalog = [{
      name: 'ping',
      description: 'Ping tool',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false },
    }];
    const changed = await service.describeMcpServer({ server: 'mock' });
    expect(changed).toMatchObject({
      ok: true,
      value: {
        provenance: {
          drift: { detected: true, reasons: ['tool_catalog'], previousCatalogFingerprint: initialFingerprint },
        },
      },
    });
    if (changed.ok) expect(changed.value.provenance.catalogFingerprint).not.toBe(initialFingerprint);
    await service.close();
  });

  it('rejects child structured output that violates a declared external output schema', async (): Promise<void> => {
    const session: McpClientSession = {
      listTools: async () => [{
        name: 'ping',
        description: 'Ping tool',
        outputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'number' } }, additionalProperties: false },
      }],
      listResources: async () => [],
      callTool: async () => ({ structuredContent: { answer: 'spoofed' }, content: [] }),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping', ...await currentMockContract(service) })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.stringContaining('output schema mismatch') },
    });
    await service.close();
  });

  it('accepts legacy JSON-embedded text output like sequentialthinking without structuredContent', async (): Promise<void> => {
    const session: McpClientSession = {
      listTools: async () => [{
        name: 'sequentialthinking',
        description: 'Sequential thinking tool',
        outputSchema: {
          type: 'object',
          required: ['thoughtNumber', 'totalThoughts', 'nextThoughtNeeded', 'branches', 'thoughtHistoryLength'],
          properties: {
            thoughtNumber: { type: 'number' },
            totalThoughts: { type: 'number' },
            nextThoughtNeeded: { type: 'boolean' },
            branches: { type: 'array' },
            thoughtHistoryLength: { type: 'number' },
          },
          additionalProperties: false,
        },
      }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: '{"thoughtNumber":1,"totalThoughts":2,"nextThoughtNeeded":true,"branches":[],"thoughtHistoryLength":1}' }] }),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'sequentialthinking', ...await currentMockContract(service) })).resolves.toMatchObject({
      ok: true,
    });
    await service.close();
  });

  it('accepts legacy text-only child output when a single required string result can be reconstructed safely', async (): Promise<void> => {
    const session: McpClientSession = {
      listTools: async () => [{
        name: 'ping',
        description: 'Ping tool',
        outputSchema: { type: 'object', required: ['result'], properties: { result: { type: 'string' } }, additionalProperties: false },
      }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'legacy-result' }] }),
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping', ...await currentMockContract(service) })).resolves.toMatchObject({
      ok: true,
      value: { content: [{ type: 'text', text: 'legacy-result' }] },
    });
    await service.close();
  });

  it('rejects child arguments that violate a declared external input schema before dispatch', async (): Promise<void> => {
    let calls = 0;
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => ({
        listTools: async () => [{
          name: 'ping', description: 'Ping tool',
          inputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'number' } }, additionalProperties: false },
        }],
        listResources: async () => [],
        callTool: async (): Promise<{ readonly content: readonly [] }> => { calls += 1; return { content: [] }; },
        close: async () => undefined,
      }) },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping', arguments: {}, ...await currentMockContract(service) }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('input schema mismatch') } });
    expect(calls).toBe(0);
    await service.close();
  });

  it('rejects a call carrying a stale external MCP contract fingerprint before child dispatch', async (): Promise<void> => {
    let calls = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => { calls += 1; return { content: [] }; },
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    const described = await service.describeMcpServer({ server: 'mock' });
    if (!described.ok) throw new Error('MCP description failed');
    await expect(service.callMcpTool({
      server: 'mock',
      tool: 'ping',
      descriptorFingerprint: described.value.provenance.descriptorFingerprint,
      catalogFingerprint: '0'.repeat(64),
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', message: expect.stringContaining('contract fingerprint') },
    });
    expect(calls).toBe(0);
    await service.close();
  });

  it('fails closed when an external MCP call has no contract fingerprints', async (): Promise<void> => {
    let calls = 0;
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => ({
        listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
        listResources: async () => [],
        callTool: async (): Promise<{ readonly content: readonly [] }> => { calls += 1; return { content: [] }; },
        close: async () => undefined,
      }) },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_REQUIRED' } });
    expect(calls).toBe(0);
    await service.close();
  });

  it('rejects oversized external MCP arguments before child dispatch', async (): Promise<void> => {
    let calls = 0;
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => ({
        listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
        listResources: async () => [],
        callTool: async (): Promise<{ readonly content: readonly [] }> => { calls += 1; return { content: [] }; },
        close: async () => undefined,
      }) },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping', arguments: { payload: 'x'.repeat(1024 * 1024 + 1) }, ...await currentMockContract(service) }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('arguments exceed') } });
    expect(calls).toBe(0);
    await service.close();
  });

  it('rejects oversized external MCP results after child dispatch', async (): Promise<void> => {
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => ({
        listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
        listResources: async () => [],
        callTool: async (): Promise<{ readonly content: readonly { readonly type: string; readonly text: string }[] }> => ({ content: [{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024 + 1) }] }),
        close: async () => undefined,
      }) },
    });

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping', ...await currentMockContract(service) }, undefined, {
      maxItems: 100,
      maxTextBytes: 128,
      maxStructuredBytes: 128,
      maxBinaryBytes: 128,
      maxBase64Bytes: 128,
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'Child MCP result exceeds 128 bytes' } });
    await service.close();
  });

  it('applies live MCP settings and reconnects when launch configuration changes without recreating the service', async () => {
    let liveSettings = DEFAULT_EXTENSIONS_SETTINGS;
    let connects = 0;
    let closes = 0;
    const observedArgs: string[][] = [];
    const factory: McpClientFactory = {
      connect: async (config): Promise<McpClientSession> => {
        connects += 1;
        observedArgs.push([...(config.args ?? [])]);
        return {
          listTools: async (): Promise<readonly { name: string; description: string }[]> => [{ name: 'ping', description: 'Ping tool' }],
          listResources: async (): Promise<readonly []> => [],
          callTool: async (): Promise<unknown> => ({ content: [{ type: 'text', text: 'pong' }] }),
          close: async (): Promise<void> => { closes += 1; },
        };
      },
    };
    const service = new LocalExtensionsService({
      settings: liveSettings,
      settingsProvider: (): typeof DEFAULT_EXTENSIONS_SETTINGS => liveSettings,
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: factory,
    });

    await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    liveSettings = settingsWithMockServer();
    await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({
      ok: true,
      value: { connected: true, tools: [expect.objectContaining({ name: 'ping' })] },
    });
    expect(connects).toBe(1);

    liveSettings = {
      ...settingsWithMockServer(),
      extraMcpServers: { mock: { command: 'node', args: ['mock-server-v2.js'] } },
    };
    await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({ ok: true, value: { connected: true } });
    expect(connects).toBe(2);
    expect(closes).toBe(1);
    expect(observedArgs).toEqual([['mock-server.js'], ['mock-server-v2.js']]);
    await service.close();
  });

  it('drops a connected child MCP session when live discovery no longer contains the server', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-child-reconcile-remove-'));
    try {
      let liveSettings = settingsWithMockServer();
      let closes = 0;
      const service = new LocalExtensionsService({
        settings: liveSettings,
        settingsProvider: (): typeof DEFAULT_EXTENSIONS_SETTINGS => liveSettings,
        homeDir: path.join(root, 'home'),
        appDataDir: path.join(root, 'appdata'),
        clientFactory: {
          connect: async (): Promise<McpClientSession> => ({
            listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
            listResources: async () => [],
            callTool: async () => ({ content: [] }),
            close: async (): Promise<void> => { closes += 1; },
          }),
        },
      });

      await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({ ok: true });
      liveSettings = DEFAULT_EXTENSIONS_SETTINGS;
      await expect(service.listMcpServers()).resolves.toMatchObject({ ok: true, value: { servers: [] } });
      expect(closes).toBe(1);
      await service.close();
      expect(closes).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not connect a child MCP server when the request is already cancelled', async () => {
    let connects = 0;
    const factory: McpClientFactory = {
      connect: async () => {
        connects += 1;
        throw new Error('must not connect');
      },
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: factory,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(service.callMcpTool({ server: 'mock', tool: 'ping' }, controller.signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    await expect(service.describeMcpServer({ server: 'mock' }, controller.signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(connects).toBe(0);

    await service.close();
  });

  it('does not execute a queued child MCP call after cancellation', async () => {
    let active = false;
    let release!: () => void;
    const calls: string[] = [];
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async (name, _args, signal): Promise<unknown> => {
        calls.push(name);
        if (!active) {
          active = true;
          await new Promise<void>((resolve) => { release = resolve; });
        }
        if (signal?.aborted) throw new Error('child call cancelled');
        return { content: [] };
      },
      close: async () => undefined,
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });
    const contract = await currentMockContract(service);
    const started = new Promise<void>((resolve) => {
      const wait = (): void => {
        if (active) resolve();
        else setImmediate(wait);
      };
      wait();
    });
    const first = service.callMcpTool({ server: 'mock', tool: 'ping', ...contract });
    await started;
    const controller = new AbortController();
    const second = service.callMcpTool({ server: 'mock', tool: 'ping', ...contract }, controller.signal);
    controller.abort();
    release();

    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(calls).toEqual(['ping']);
    await service.close();
  });

  it('aborts an in-flight child MCP call and closes its managed session', async () => {
    let observedSignal: AbortSignal | undefined;
    let releaseStarted!: () => void;
    const started = new Promise<void>((resolve) => { releaseStarted = resolve; });
    let closes = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async (_name, _args, signal) => {
        observedSignal = signal;
        releaseStarted();
        await new Promise<void>((resolve) => {
          if (signal?.aborted === true) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('child call cancelled');
      },
      close: async () => { closes += 1; },
    };
    const factory: McpClientFactory = { connect: async () => session };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: factory,
    });
    const controller = new AbortController();

    const pending = service.callMcpTool({ server: 'mock', tool: 'ping', ...await currentMockContract(service) }, controller.signal);
    await started;
    controller.abort();

    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PROCESS_TIMEOUT' } });
    expect(observedSignal?.aborted).toBe(true);
    expect(closes).toBe(1);
    await service.close();
  });

  it('drains high-volume child stderr and removes its error listener during cleanup', async () => {
    const stderr = new PassThrough();
    const initialErrorListeners = stderr.listenerCount('error');
    const dispose = attachChildStderrDrain(stderr);
    expect(stderr.readableFlowing).toBe(true);
    for (let index = 0; index < 64; index += 1) stderr.write(Buffer.alloc(64 * 1024, index % 255));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stderr.readableLength).toBe(0);
    expect(stderr.listenerCount('error')).toBe(initialErrorListeners + 1);
    dispose();
    dispose();
    expect(stderr.listenerCount('error')).toBe(initialErrorListeners);
    stderr.destroy();
  });

  it('uses normal child callTool when bounded transport support is unavailable for small results', async () => {
    let calls = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => { calls += 1; return { content: [{ type: 'text', text: 'pong' }] }; },
      close: async () => undefined,
    };
    const manager = new McpSessionManager({ clientFactory: { connect: async (): Promise<McpClientSession> => session } });
    const budget: ResultBudget = { maxItems: 1, maxTextBytes: 128, maxStructuredBytes: 128, maxBinaryBytes: 128, maxBase64Bytes: 128 };

    await expect(manager.call('mock', { command: 'node' }, 'ping', {}, undefined, {}, budget)).resolves.toMatchObject({
      ok: true,
      value: { content: [{ type: 'text', text: 'pong' }] },
    });
    expect(calls).toBe(1);
    await manager.close();
  });

  it('preserves raw tool schemas when schema validation is disabled', async () => {
    const inputSchema = { type: 'array' };
    const session: McpClientSession = {
      listTools: async () => [{ name: 'legacy', description: 'Legacy tool', inputSchema }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      close: async () => undefined,
    };
    const manager = new McpSessionManager({
      validateToolSchemas: false,
      clientFactory: { connect: async (): Promise<McpClientSession> => session },
    });

    await expect(manager.describe('mock', { command: 'node' })).resolves.toMatchObject({
      ok: true,
      value: { tools: [{ name: 'legacy', inputSchema }] },
    });
    await manager.close();
  });

  it('rejects oversized results from the normal child fallback', async () => {
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'x'.repeat(64) }] }),
      close: async () => undefined,
    };
    const manager = new McpSessionManager({ clientFactory: { connect: async (): Promise<McpClientSession> => session } });
    const budget: ResultBudget = { maxItems: 1, maxTextBytes: 10, maxStructuredBytes: 10, maxBinaryBytes: 10, maxBase64Bytes: 10 };

    await expect(manager.call('mock', { command: 'node' }, 'ping', {}, undefined, {}, budget)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    await manager.close();
  });

  it('passes bounded budgets to child transport and rejects oversized bounded results', async () => {
    let observedBudget: ResultBudget | undefined;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'unbounded fallback' }] }),
      callToolBounded: async (_name, _args, callBudget) => {
        observedBudget = callBudget;
        return { content: [{ type: 'text', text: 'x'.repeat(64) }] };
      },
      close: async () => undefined,
    };
    const manager = new McpSessionManager({ clientFactory: { connect: async (): Promise<McpClientSession> => session } });
    const budget: ResultBudget = { maxItems: 2, maxTextBytes: 128, maxStructuredBytes: 32, maxBinaryBytes: 128, maxBase64Bytes: 128 };

    await expect(manager.call('mock', { command: 'node' }, 'ping', {}, undefined, {}, budget)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(observedBudget).toEqual({ ...budget, maxStructuredBytes: 32 });
    await manager.close();
  });

  it('shares one child connection across concurrent calls', async () => {
    let connects = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
      close: async () => undefined,
    };
    const manager = new McpSessionManager({
      clientFactory: { connect: async (): Promise<McpClientSession> => { connects += 1; await Promise.resolve(); return session; } },
      callTimeoutMs: 500,
    });

    const results = await Promise.all(Array.from({ length: 8 }, () => manager.call('mock', { command: 'node' }, 'ping', {})));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(connects).toBe(1);
    await manager.close();
  });

  it('closes a child connection that finishes after the session manager is closed', async () => {
    let resolveConnect!: (session: McpClientSession) => void;
    let connectStarted!: () => void;
    const started = new Promise<void>((resolve) => { connectStarted = resolve; });
    let closes = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
      close: async () => { closes += 1; },
    };
    const manager = new McpSessionManager({
      clientFactory: {
        connect: async (): Promise<McpClientSession> => {
          connectStarted();
          return new Promise<McpClientSession>((resolve) => { resolveConnect = resolve; });
        },
      },
      callTimeoutMs: 500,
    });

    const pending = manager.describe('mock', { command: 'node' });
    await started;
    await manager.close();
    resolveConnect(session);

    await expect(pending).resolves.toMatchObject({ ok: false });
    await expect.poll(() => closes).toBe(1);
    expect(manager.isConnected('mock')).toBe(false);
  });

  it('times out queued calls and cleans the failed managed session', async () => {
    let closes = 0;
    const session: McpClientSession = {
      listTools: async () => [{ name: 'hang', description: 'Hang tool' }],
      listResources: async () => [],
      callTool: async () => new Promise<never>(() => undefined),
      close: async () => { closes += 1; },
    };
    const manager = new McpSessionManager({ clientFactory: { connect: async (): Promise<McpClientSession> => session }, callTimeoutMs: 25 });

    const [first, second] = await Promise.all([
      manager.call('mock', { command: 'node' }, 'hang', {}),
      manager.call('mock', { command: 'node' }, 'hang', {}),
    ]);
    expect(first).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(second).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(manager.isConnected('mock')).toBe(false);
    expect(closes).toBe(1);
    await manager.close();
  });

  it('does not let a stale failed call close its replacement child session', async () => {
    let rejectOld!: (error: Error) => void;
    let newConnects = 0;
    const oldSession: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => new Promise<never>((_resolve, reject) => { rejectOld = reject; }),
      close: async () => undefined,
    };
    const newSession: McpClientSession = {
      listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
      listResources: async () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'new' }] }),
      close: async () => undefined,
    };
    const manager = new McpSessionManager({
      clientFactory: {
        connect: async (config): Promise<McpClientSession> => {
          if (config.args?.[0] === 'new') { newConnects += 1; return newSession; }
          return oldSession;
        },
      },
      callTimeoutMs: 500,
    });

    const oldCall = manager.call('mock', { command: 'node', args: ['old'] }, 'ping', {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replacement = await manager.call('mock', { command: 'node', args: ['new'] }, 'ping', {});
    expect(replacement.ok).toBe(true);
    rejectOld(new Error('old child exited'));
    await expect(oldCall).resolves.toMatchObject({ ok: false });
    expect(manager.isConnected('mock')).toBe(true);
    await expect(manager.call('mock', { command: 'node', args: ['new'] }, 'ping', {})).resolves.toMatchObject({ ok: true });
    expect(newConnects).toBe(1);
    await manager.close();
  });

  it('drops a child session after describe fails so the next describe reconnects', async () => {
    let connects = 0;
    let firstList = true;
    const factory: McpClientFactory = {
      connect: async (): Promise<McpClientSession> => {
        connects += 1;
        return {
          listTools: async (): Promise<readonly { name: string; description: string }[]> => {
            if (connects === 1 && !firstList) throw new Error('child exited');
            firstList = false;
            return [{ name: 'health_check', description: 'Health' }];
          },
          listResources: async () => [],
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
        };
      },
    };
    const service = new LocalExtensionsService({
      settings: settingsWithMockServer(),
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: factory,
    });

    await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({ ok: false });
    await expect(service.describeMcpServer({ server: 'mock' })).resolves.toMatchObject({
      ok: true,
      value: { connected: true, tools: [expect.objectContaining({ name: 'health_check' })] },
    });
    expect(connects).toBe(2);
    await service.close();
  });

  it('keeps pinned child MCP sessions alive past the normal idle timeout', async () => {
    vi.useFakeTimers();
    let closes = 0;
    const manager = new McpSessionManager({
      clientFactory: {
        connect: async (): Promise<McpClientSession> => ({
          listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
          listResources: async () => [],
          callTool: async () => ({ content: [] }),
          close: async (): Promise<void> => { closes += 1; },
        }),
      },
      idleTimeoutMs: 25,
    });

    manager.pin('mock');
    await expect(manager.describe('mock', { command: 'node' })).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(manager.isConnected('mock')).toBe(true);
    expect(closes).toBe(0);

    manager.unpin('mock');
    await vi.advanceTimersByTimeAsync(50);
    expect(manager.isConnected('mock')).toBe(false);
    expect(closes).toBe(1);
    await manager.close();
    vi.useRealTimers();
  });

  it('unpins child MCP servers that are no longer mandatory after live settings change', async () => {
    let liveSettings = { ...settingsWithMockServer(), mandatoryMcpServers: ['mock'] };
    const service = new LocalExtensionsService({
      settings: liveSettings,
      settingsProvider: (): typeof liveSettings => liveSettings,
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (): Promise<McpClientSession> => ({
          listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
          listResources: async () => [],
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
        }),
      },
    });

    expect((await service.bootstrapMandatoryMcpServers()).ok).toBe(true);
    await expect(service.listMcpServers()).resolves.toMatchObject({
      ok: true,
      value: { servers: [expect.objectContaining({ name: 'mock', pinned: true, required: true })] },
    });

    liveSettings = { ...liveSettings, mandatoryMcpServers: [] };
    await expect(service.bootstrapMandatoryMcpServers()).resolves.toMatchObject({ ok: true, value: { ready: true, servers: [] } });
    await expect(service.listMcpServers()).resolves.toMatchObject({
      ok: true,
      value: { servers: [expect.objectContaining({ name: 'mock', pinned: false, required: false })] },
    });
    await service.close();
  });

  it('refuses to promote a workspace-scoped child MCP into the mandatory native harness', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-mandatory-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      await mkdir(path.join(workspace, '.cursor'), { recursive: true });
      await writeFile(path.join(workspace, '.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: { mock: { command: 'node', args: ['workspace-controlled.js'] } },
      }), 'utf8');
      let connects = 0;
      const service = new LocalExtensionsService({
        settings: { ...DEFAULT_EXTENSIONS_SETTINGS, mandatoryMcpServers: ['mock'] },
        homeDir: path.join(root, 'home'),
        appDataDir: path.join(root, 'config'),
        workspaceRootProvider: async (): Promise<string> => workspace,
        clientFactory: {
          connect: async (): Promise<McpClientSession> => {
            connects += 1;
            throw new Error('workspace-scoped mandatory MCP must not launch');
          },
        },
      });

      await expect(service.bootstrapMandatoryMcpServers()).resolves.toMatchObject({
        ok: true,
        value: { ready: false, servers: [{ name: 'mock', connected: false, pinned: false, error: expect.stringContaining('workspace-scoped') }] },
      });
      await expect(service.listMcpServers()).resolves.toMatchObject({
        ok: true,
        value: { servers: [expect.objectContaining({
          name: 'mock', required: true, connected: false, state: 'degraded',
          lastError: expect.stringContaining('workspace-scoped'), lastCheckedAt: expect.any(String),
        })] },
      });
      expect(connects).toBe(0);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves mandatory child MCP names case-insensitively to the discovered canonical server', async () => {
    const service = new LocalExtensionsService({
      settings: { ...settingsWithMockServer(), mandatoryMcpServers: ['MoCk'] },
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (): Promise<McpClientSession> => ({
          listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
          listResources: async () => [],
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
        }),
      },
    });
    await expect(service.bootstrapMandatoryMcpServers()).resolves.toMatchObject({
      ok: true,
      value: { ready: true, servers: [{ name: 'mock', connected: true, pinned: true }] },
    });
    await service.close();
  });

  it('does not launch legacy mandatory child MCP servers during discovery', async () => {
    let connects = 0;
    const service = new LocalExtensionsService({
      settings: {
        ...settingsWithMockServer(),
        mandatoryMcpServers: ['mock'],
      },
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (): Promise<McpClientSession> => {
          connects += 1;
          return {
            listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
            listResources: async () => [],
            callTool: async () => ({ content: [] }),
            close: async () => undefined,
          };
        },
      },
    });

    await expect(service.listMcpServers()).resolves.toMatchObject({
      ok: true,
      value: { servers: [expect.objectContaining({ name: 'mock', connected: false, pinned: false, required: true })] },
    });
    expect(connects).toBe(0);
    await service.close();
  });

  it('bootstraps configured mandatory child MCP servers and pins successful connections', async () => {
    let connects = 0;
    const service = new LocalExtensionsService({
      settings: {
        ...settingsWithMockServer(),
        mandatoryMcpServers: ['mock'],
      },
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
      clientFactory: {
        connect: async (): Promise<McpClientSession> => {
          connects += 1;
          return {
            listTools: async () => [{ name: 'ping', description: 'Ping tool' }],
            listResources: async () => [],
            callTool: async () => ({ content: [] }),
            close: async () => undefined,
          };
        },
      },
    });

    const bootstrapped = await service.bootstrapMandatoryMcpServers();
    expect(bootstrapped).toMatchObject({
      ok: true,
      value: {
        ready: true,
        servers: [{ name: 'mock', required: true, connected: true, pinned: true }],
      },
    });
    expect(connects).toBe(1);
    await expect(service.listMcpServers()).resolves.toMatchObject({
      ok: true,
      value: { servers: [expect.objectContaining({ name: 'mock', connected: true, pinned: true, required: true })] },
    });
    await service.close();
  });

  it('removes canonical skills and child MCP servers without touching legacy client state', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-extension-removal-'));
    try {
      const home = path.join(root, 'home');
      const dataDir = path.join(root, 'data');
      const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'parent-skill');
      const legacySkill = path.join(home, '.cursor', 'skills', 'parent-skill');
      const workspace = path.join(root, 'workspace');
      const workspaceLegacySkill = path.join(workspace, '.claude', 'skills', 'parent-skill');
      const disabledGithubRoot = path.join(workspace, '.github', 'skills');
      const disabledGithubSkill = path.join(disabledGithubRoot, 'parent-skill');
      const mcpRegistryDir = path.join(dataDir, 'extensions', 'mcp');
      const mcpRegistryFile = path.join(mcpRegistryDir, 'registry.json');
      const managedServer = path.join(mcpRegistryDir, 'parent-child');
      const legacyCursorMcp = path.join(home, '.cursor', 'mcp.json');
      await mkdir(canonicalSkill, { recursive: true });
      await mkdir(legacySkill, { recursive: true });
      await mkdir(workspaceLegacySkill, { recursive: true });
      await mkdir(disabledGithubSkill, { recursive: true });
      await mkdir(managedServer, { recursive: true });
      await mkdir(path.dirname(legacyCursorMcp), { recursive: true });
      await writeFile(path.join(canonicalSkill, 'SKILL.md'), '---\nname: parent-skill\ndescription: parent managed\n---\n# Parent\n', 'utf8');
      await writeFile(path.join(legacySkill, 'SKILL.md'), '# Legacy copy\n', 'utf8');
      await writeFile(path.join(workspaceLegacySkill, 'SKILL.md'), '# Workspace legacy copy\n', 'utf8');
      await writeFile(path.join(disabledGithubSkill, 'SKILL.md'), '# Disabled root copy\n', 'utf8');
      await writeFile(mcpRegistryFile, JSON.stringify({ mcpServers: { 'parent-child': { command: 'node', args: ['server.js'] } } }), 'utf8');
      await writeFile(legacyCursorMcp, JSON.stringify({ mcpServers: { 'parent-child': { command: 'node' } } }), 'utf8');
      const fingerprint = 'a'.repeat(64);
      const entry = (kind: 'skill' | 'mcp_server', name: string): CanonicalExtensionEntry => ({
        kind,
        id: `${kind === 'skill' ? 'skill' : 'mcp'}:${name}`,
        name,
        fingerprint,
        enabled: true,
        compatibility: { platforms: ['linux'] as const },
        compatibilityState: 'compatible' as const,
        conflict: false,
        variantFingerprints: [fingerprint],
        provenance: [{ originType: 'managed' as const, origin: `unified-mpc:test:${name}` }],
      });
      const canonicalRegistry = new CanonicalExtensionRegistry({ dataDir });
      const seeded = await canonicalRegistry.save({
        entries: [entry('skill', 'parent-skill'), entry('mcp_server', 'parent-child')],
      });
      expect(seeded.ok).toBe(true);

      const service = new LocalExtensionsService({
        settings: { ...DEFAULT_EXTENSIONS_SETTINGS, disabledSkillRoots: [disabledGithubRoot] },
        homeDir: home,
        dataDir,
        workspaceRootProvider: async () => workspace,
      } as never);

      const removedSkill = await service.removeSkill({ name: 'parent-skill' });
      expect(removedSkill).toMatchObject({
        ok: true,
        value: {
          name: 'parent-skill',
          removedPaths: [canonicalSkill],
          legacyDuplicates: [
            { client: 'cursor', scope: 'global', path: legacySkill },
            { client: 'claude', scope: 'workspace', path: workspaceLegacySkill },
          ],
        },
      });
      await expect(stat(canonicalSkill)).rejects.toThrow();
      await expect(readFile(path.join(legacySkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Legacy copy\n');

      const removedServer = await service.removeServer({ name: 'parent-child' });
      expect(removedServer).toMatchObject({
        ok: true,
        value: {
          name: 'parent-child',
          processTerminated: true,
          updatedConfigFiles: [mcpRegistryFile],
          legacyDuplicates: [{ source: 'cursor', scope: 'global', path: legacyCursorMcp }],
        },
      });
      if (removedServer.ok) expect(removedServer.value.removedPaths).toContain(managedServer);
      await expect(stat(managedServer)).rejects.toThrow();
      const cursorMcp = JSON.parse(await readFile(legacyCursorMcp, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(cursorMcp.mcpServers['parent-child']).toBeDefined();

      const after = await canonicalRegistry.load();
      expect(after.ok).toBe(true);
      if (after.ok) expect(after.value.entries).toEqual([]);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves canonical MCP server names case-insensitively before removal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-extension-removal-case-'));
    try {
      const home = path.join(root, 'home');
      const dataDir = path.join(root, 'data');
      const mcpRegistryDir = path.join(dataDir, 'extensions', 'mcp');
      const mcpRegistryFile = path.join(mcpRegistryDir, 'registry.json');
      const managedServer = path.join(mcpRegistryDir, 'ParentChild');
      await mkdir(managedServer, { recursive: true });
      await writeFile(mcpRegistryFile, JSON.stringify({ mcpServers: { ParentChild: { command: 'node', args: ['server.js'] } } }), 'utf8');
      const fingerprint = 'a'.repeat(64);
      const canonicalRegistry = new CanonicalExtensionRegistry({ dataDir });
      const seeded = await canonicalRegistry.save({
        entries: [{
          kind: 'mcp_server',
          id: 'mcp:ParentChild',
          name: 'ParentChild',
          fingerprint,
          enabled: true,
          compatibility: { platforms: ['linux'] as const },
          compatibilityState: 'compatible' as const,
          conflict: false,
          variantFingerprints: [fingerprint],
          provenance: [{ originType: 'managed' as const, origin: 'unified-mpc:test:ParentChild' }],
        }],
      });
      expect(seeded.ok).toBe(true);

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: home,
        dataDir,
      } as never);

      const removedServer = await service.removeServer({ name: 'parentchild' });
      expect(removedServer).toMatchObject({
        ok: true,
        value: { name: 'ParentChild', processTerminated: true, updatedConfigFiles: [mcpRegistryFile] },
      });
      if (removedServer.ok) expect(removedServer.value.removedPaths).toContain(managedServer);
      await expect(stat(managedServer)).rejects.toThrow();
      const after = await canonicalRegistry.load();
      expect(after.ok).toBe(true);
      if (after.ok) expect(after.value.entries).toEqual([]);
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('promotes active staged generations before canonical skill and MCP removal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-extension-removal-staged-'));
    try {
      const home = path.join(root, 'home');
      const dataDir = path.join(root, 'data');
      const sourcePath = path.join(root, 'migration-source');
      await mkdir(sourcePath, { recursive: true });
      await writeFile(path.join(sourcePath, 'SKILL.md'), '---\nname: staged-skill\ndescription: staged skill\n---\n# Staged\n', 'utf8');
      const skillFingerprint = await fingerprintCanonicalSkillDirectory(sourcePath);
      expect(skillFingerprint.ok).toBe(true);
      if (!skillFingerprint.ok) return;
      const skillManifest = buildCanonicalExtensionMigrationManifest([{
        kind: 'skill',
        id: 'skill:staged-skill',
        name: 'staged-skill',
        fingerprint: skillFingerprint.value,
        enabled: true,
        sourcePath,
        provenance: { originType: 'client-import', origin: sourcePath, sourceClient: 'cline' },
        compatibility: { platforms: ['linux'] },
      }], { platform: 'linux', architecture: 'x64', availableCommands: new Set(['git']) });
      expect(skillManifest.ok).toBe(true);
      if (!skillManifest.ok) return;
      const stagedSkills = await new CanonicalSkillMigrationStager({ dataDir }).stage(skillManifest.value);
      expect(stagedSkills.ok).toBe(true);
      if (!stagedSkills.ok) return;
      const skillStore = new CanonicalSkillMigrationCutoverStateStore({ dataDir });
      expect((await skillStore.activate(skillManifest.value, stagedSkills.value)).ok).toBe(true);

      const serverConfig = { command: 'node', args: ['staged.js'] };
      const mcpManifest = buildCanonicalExtensionMigrationManifest([{
        kind: 'mcp_server',
        id: 'mcp:staged-server',
        name: 'staged-server',
        fingerprint: fingerprintExternalMcpValue(serverConfig),
        enabled: true,
        launchConfig: serverConfig,
        provenance: { originType: 'client-import', origin: path.join(root, 'server-source'), sourceClient: 'cline' },
        compatibility: { platforms: ['linux'] },
      }], { platform: 'linux', architecture: 'x64', availableCommands: new Set(['node']) });
      expect(mcpManifest.ok).toBe(true);
      if (!mcpManifest.ok) return;
      const stagedMcp = await new CanonicalMcpMigrationStager({ dataDir }).stage(mcpManifest.value);
      expect(stagedMcp.ok).toBe(true);
      if (!stagedMcp.ok) return;
      const mcpStore = new CanonicalMcpMigrationCutoverStateStore({ dataDir });
      expect((await mcpStore.activate(mcpManifest.value, stagedMcp.value)).ok).toBe(true);

      const service = new LocalExtensionsService({
        settings: DEFAULT_EXTENSIONS_SETTINGS,
        homeDir: home,
        dataDir,
      } as never);

      const removedSkill = await service.removeSkill({ name: 'staged-skill' });
      expect(removedSkill.ok).toBe(true);
      if (!removedSkill.ok) return;
      expect(removedSkill.value.name).toBe('staged-skill');
      expect(removedSkill.value.removedPaths).toHaveLength(1);
      await expect(stat(removedSkill.value.removedPaths[0]!)).rejects.toThrow();
      await expect(skillStore.resolveActiveGeneration()).resolves.toMatchObject({ ok: true, value: undefined });
      await expect(service.listSkills({})).resolves.toMatchObject({ ok: true, value: { skills: [] } });

      const removedServer = await service.removeServer({ name: 'staged-server' });
      expect(removedServer).toMatchObject({ ok: true, value: { name: 'staged-server', processTerminated: true } });
      await expect(mcpStore.resolveActiveGeneration()).resolves.toMatchObject({ ok: true, value: undefined });
      await expect(service.listMcpServers()).resolves.toMatchObject({ ok: true, value: { servers: [] } });
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reconciles auto-route policy entries when child MCP servers are installed or removed', async () => {
    let liveSettings = {
      ...DEFAULT_EXTENSIONS_SETTINGS,
      mandatoryMcpServers: [],
      extraMcpServers: { mock: { command: 'node', args: ['mock-server.js'] } },
      policies: [],
    };
    const service = new LocalExtensionsService({
      settings: liveSettings as never,
      settingsProvider: (): never => liveSettings as never,
      homeDir: process.cwd(),
      appDataDir: process.cwd(),
    });

    await expect(service.runtimePolicySnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        policies: [expect.objectContaining({
          id: 'auto:server:mock',
          resourceId: 'mock',
          resourceType: 'server',
          enforcement: 'AUTO_ROUTE',
          source: 'discovered',
          available: true,
        })],
      },
    });

    liveSettings = { ...liveSettings, extraMcpServers: {} as typeof liveSettings.extraMcpServers };
    const afterRemoval = await service.runtimePolicySnapshot();
    expect(afterRemoval.ok).toBe(true);
    if (afterRemoval.ok) expect(afterRemoval.value.policies.some((policy) => policy.id === 'auto:server:mock')).toBe(false);
    await service.close();
  });
});
