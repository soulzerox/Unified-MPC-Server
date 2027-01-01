import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CanonicalExtensionRegistry, type CanonicalExtensionEntry } from './canonical-extension-registry.js';
import { InstallerService, type InstallerLegacyAuditInput, type InstallerLegacyAuditSink } from './installer.js';
import { PrunerService } from './pruner.js';
import { DEFAULT_EXTENSIONS_SETTINGS } from './types.js';
import type { McpSessionManager } from './mcp-session-manager.js';

const temporaryRoots: string[] = [];
const CLIENT_LOCAL = { extensionScope: 'client-local', userConfirmed: true } as const;

function createPruner(options: ConstructorParameters<typeof PrunerService>[0] = {}): PrunerService {
  return new PrunerService({
    legacyExtensionAudit: { recordLegacyExtensionMutation: async (): Promise<void> => undefined },
    ...options,
  });
}

function canonicalEntry(
  kind: CanonicalExtensionEntry['kind'],
  name: string,
  fingerprintCharacter: string,
): CanonicalExtensionEntry {
  const fingerprint = fingerprintCharacter.repeat(64);
  return {
    kind,
    id: `${kind === 'skill' ? 'skill' : 'mcp'}:${name}`,
    name,
    fingerprint,
    enabled: true,
    compatibility: { platforms: ['linux'] },
    compatibilityState: 'compatible',
    conflict: false,
    variantFingerprints: [fingerprint],
    provenance: [{
      originType: 'managed',
      origin: `unified-mpc:test:${name}`,
    }],
  };
}

async function seedCanonicalRegistry(
  dataDir: string,
  entries: readonly CanonicalExtensionEntry[],
): Promise<CanonicalExtensionRegistry> {
  const registry = new CanonicalExtensionRegistry({ dataDir });
  const saved = await registry.save({ entries });
  if (!saved.ok) throw new Error(saved.error.message);
  return registry;
}

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('PrunerService - Skill Pruning Pipeline', () => {
  it('removes skill directory across global targets (antigravity, cline, cursor, claude, opencode)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    await mkdir(home, { recursive: true });

    // Pre-create skill directories across all targets
    const agSkillDir = path.join(home, '.gemini', 'config', 'skills', 'old-skill');
    const clineSkillDir = path.join(home, '.cline', 'skills', 'old-skill');
    const cursorSkillDir = path.join(home, '.cursor', 'skills', 'old-skill');
    const claudeSkillDir = path.join(home, '.claude', 'skills', 'old-skill');
    const opencodeSkillDir = path.join(home, '.config', 'opencode', 'skill', 'old-skill');

    for (const dir of [agSkillDir, clineSkillDir, cursorSkillDir, claudeSkillDir, opencodeSkillDir]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Old Skill\n', 'utf8');
      await writeFile(path.join(dir, 'extra.txt'), 'extra\n', 'utf8');
    }

    const pruner = createPruner({ homeDir: home });
    const result = await pruner.pruneSkill({
      name: 'old-skill',
      targets: ['antigravity', 'cline', 'cursor', 'claude', 'opencode'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('old-skill');
    expect(result.value.removedPaths).toHaveLength(5);

    // Verify all directories are completely removed (zero lingering artifacts)
    for (const dir of [agSkillDir, clineSkillDir, cursorSkillDir, claudeSkillDir, opencodeSkillDir]) {
      await expect(stat(dir)).rejects.toThrow();
    }
  });

  it('removes skill directory across workspace targets when scope is workspace', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-ws-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    // Pre-create workspace skill directories
    const wsAgSkill = path.join(workspace, '.gemini', 'skills', 'ws-skill');
    const wsClineSkill = path.join(workspace, '.cline', 'skills', 'ws-skill');
    const wsCursorSkill = path.join(workspace, '.cursor', 'skills', 'ws-skill');
    const wsClaudeSkill = path.join(workspace, '.claude', 'skills', 'ws-skill');
    const wsOpenCodeSkill = path.join(workspace, '.opencode', 'skills', 'ws-skill');

    for (const dir of [wsAgSkill, wsClineSkill, wsCursorSkill, wsClaudeSkill, wsOpenCodeSkill]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# WS Skill\n', 'utf8');
    }

    const pruner = createPruner({ homeDir: home, workspaceRoot: workspace });
    const result = await pruner.pruneSkill({
      name: 'ws-skill',
      targets: ['all'],
      scope: 'workspace',
      workspaceRoot: workspace,
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    for (const dir of [wsAgSkill, wsClineSkill, wsCursorSkill, wsClaudeSkill, wsOpenCodeSkill]) {
      await expect(stat(dir)).rejects.toThrow();
    }
  });

  it('is idempotent when target skill directory does not exist', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-idempotent-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    await mkdir(home, { recursive: true });

    const pruner = createPruner({ homeDir: home });
    const result = await pruner.pruneSkill({
      name: 'non-existent-skill',
      targets: ['antigravity', 'cursor'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.removedPaths).toEqual([]);
  });

  it('rejects invalid skill names and path traversal attempts with INVALID_INPUT', async () => {
    const pruner = createPruner({ homeDir: '/tmp' });
    const cases = ['', '   ', '../../etc', 'invalid/name', 'skill name', 'name$*'];
    for (const name of cases) {
      const result = await pruner.pruneSkill({ name, targets: ['antigravity'] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID_INPUT');
      }
    }
  });

  it('rejects unsupported skill targets instead of reporting success', async () => {
    const result = await createPruner({ homeDir: '/tmp' }).pruneSkill({
      name: 'fixture',
      targets: ['unknown' as never],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('UNSUPPORTED_TARGET');
  });

  it('prunes a canonical unified-mpc skill without touching IDE skill catalogs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-parent-skill-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const parentSkill = path.join(dataDir, 'extensions', 'skills', 'parent-skill');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'parent-skill');
    await mkdir(parentSkill, { recursive: true });
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(parentSkill, 'SKILL.md'), '# Parent Skill\n', 'utf8');
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Exported Copy\n', 'utf8');
    const registry = await seedCanonicalRegistry(dataDir, [
      canonicalEntry('skill', 'parent-skill', 'a'),
      canonicalEntry('skill', 'keep-skill', 'b'),
      canonicalEntry('mcp_server', 'keep-server', 'c'),
    ]);
    const before = await registry.load();
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const pruner = createPruner({ homeDir: home, dataDir });
    const result = await pruner.pruneSkill({
      name: 'parent-skill',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.removedPaths).toEqual([parentSkill]);
    await expect(stat(parentSkill)).rejects.toThrow();
    await expect(stat(cursorSkill)).resolves.toBeDefined();

    const after = await registry.load();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.generation).toBe(before.value.generation + 1);
    expect(after.value.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'skill', id: 'skill:keep-skill' }),
      expect.objectContaining({ kind: 'mcp_server', id: 'mcp:keep-server' }),
    ]));
    expect(after.value.entries.some((entry) => entry.id === 'skill:parent-skill')).toBe(false);

    const repeated = await pruner.pruneSkill({
      name: 'parent-skill',
      targets: ['unified-mpc'],
    });
    expect(repeated.ok).toBe(true);
    const afterRepeated = await registry.load();
    expect(afterRepeated.ok).toBe(true);
    if (!afterRepeated.ok) return;
    expect(afterRepeated.value.generation).toBe(after.value.generation);
  });

  it('reports remaining legacy client copies after a canonical Skill removal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-legacy-duplicates-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'dup-skill');
    const globalCursor = path.join(home, '.cursor', 'skills', 'dup-skill');
    const workspaceClaude = path.join(workspace, '.claude', 'skills', 'dup-skill');
    for (const dir of [canonicalSkill, globalCursor, workspaceClaude]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Dup Skill\n', 'utf8');
    }
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'dup-skill', 'd')]);

    const result = await createPruner({ homeDir: home, dataDir, workspaceRoot: workspace }).pruneSkill({
      name: 'dup-skill',
      targets: ['unified-mpc'],
      scope: 'global',
      workspaceRoot: workspace,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.removedPaths).toEqual([canonicalSkill]);
    expect(result.value.legacyDuplicates).toEqual([
      { client: 'cursor', scope: 'global', path: globalCursor },
      { client: 'claude', scope: 'workspace', path: workspaceClaude },
    ]);
    await expect(stat(globalCursor)).resolves.toBeDefined();
    await expect(stat(workspaceClaude)).resolves.toBeDefined();
  });

  it('reports legacy Skill copies from every catalog root, not only installer write targets', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-legacy-skill-roots-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'dup-skill');
    const copies = [
      [path.join(home, '.gemini', 'skills', 'dup-skill'), 'antigravity', 'global'],
      [path.join(home, '.config', 'opencode', 'skills', 'dup-skill'), 'opencode', 'global'],
      [path.join(home, '.omp', 'skills', 'dup-skill'), 'omp', 'global'],
      [path.join(home, '.agents', 'skills', 'dup-skill'), 'agents', 'global'],
      [path.join(workspace, '.opencode', 'skill', 'dup-skill'), 'opencode', 'workspace'],
      [path.join(workspace, '.cursor', 'skills-cursor', 'dup-skill'), 'cursor', 'workspace'],
      [path.join(workspace, '.github', 'skills', 'dup-skill'), 'github', 'workspace'],
    ] as const;
    for (const dir of [canonicalSkill, ...copies.map(([dir]) => dir)]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Dup Skill\n', 'utf8');
    }
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'dup-skill', 'f')]);

    const result = await createPruner({ homeDir: home, dataDir, workspaceRoot: workspace }).pruneSkill({
      name: 'dup-skill',
      targets: ['unified-mpc'],
      scope: 'global',
      workspaceRoot: workspace,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.removedPaths).toEqual([canonicalSkill]);
    expect(result.value.legacyDuplicates).toEqual(copies.map(([dir, client, scope]) => ({ client, scope, path: dir })));
    for (const [dir] of copies) {
      await expect(stat(dir)).resolves.toBeDefined();
    }
  });

  it('reports legacy Skill duplicates under a custom CODEX_HOME', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-custom-codex-home-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const codexHome = path.join(root, 'custom-codex');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'codex-skill');
    const codexCopy = path.join(codexHome, 'skills', 'codex-skill');
    for (const dir of [canonicalSkill, codexCopy]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Codex Skill\n', 'utf8');
    }
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'codex-skill', 'c')]);

    const previousHome = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.HOME = home;
    process.env.CODEX_HOME = codexHome;
    let result: Awaited<ReturnType<PrunerService['pruneSkill']>>;
    try {
      result = await createPruner({ dataDir, workspaceRoot: workspace }).pruneSkill({
        name: 'codex-skill',
        targets: ['unified-mpc'],
        scope: 'global',
        workspaceRoot: workspace,
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.legacyDuplicates).toEqual([
      { client: 'codex', scope: 'global', path: codexCopy },
    ]);
  });

  it('honors disabledSkillRoots when reporting legacy Skill duplicates', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-disabled-skill-root-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'hidden-skill');
    const disabledRoot = path.join(home, '.agents', 'skills');
    const disabledCopy = path.join(disabledRoot, 'hidden-skill');
    const reportedCopy = path.join(home, '.omp', 'skills', 'hidden-skill');
    for (const dir of [canonicalSkill, disabledCopy, reportedCopy]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Hidden Skill\n', 'utf8');
    }
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'hidden-skill', 'b')]);

    const result = await createPruner({
      homeDir: home,
      dataDir,
      workspaceRoot: workspace,
      settings: { ...DEFAULT_EXTENSIONS_SETTINGS, disabledSkillRoots: [disabledRoot] },
    }).pruneSkill({
      name: 'hidden-skill',
      targets: ['unified-mpc'],
      scope: 'global',
      workspaceRoot: workspace,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.legacyDuplicates).toEqual([
      { client: 'omp', scope: 'global', path: reportedCopy },
    ]);
  });

  it('ignores a blank workspaceRoot when reporting legacy Skill duplicates', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-blank-workspace-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'blank-skill');
    const globalClaude = path.join(home, '.claude', 'skills', 'blank-skill');
    // A cwd-relative decoy makes the un-normalized `''` root visible: without
    // normalization the scan resolves `.claude/skills/blank-skill` against cwd.
    const decoyRoot = path.join(root, 'decoy');
    const decoyClaude = path.join(decoyRoot, '.claude', 'skills', 'blank-skill');
    for (const dir of [canonicalSkill, globalClaude, decoyClaude]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Blank Skill\n', 'utf8');
    }
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'blank-skill', 'e')]);

    const originalCwd = process.cwd();
    process.chdir(decoyRoot);
    let result: Awaited<ReturnType<PrunerService['pruneSkill']>>;
    try {
      result = await createPruner({ homeDir: home, dataDir }).pruneSkill({
        name: 'blank-skill',
        targets: ['unified-mpc'],
        scope: 'global',
        workspaceRoot: '   ',
      });
    } finally {
      process.chdir(originalCwd);
    }

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.legacyDuplicates).toEqual([
      { client: 'claude', scope: 'global', path: globalClaude },
    ]);
  });

  it('rejects a canonical Skill directory reached through a symlink', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-canonical-skill-symlink-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const outside = path.join(root, 'outside');
    const skillsRoot = path.join(dataDir, 'extensions', 'skills');
    await mkdir(outside, { recursive: true });
    await mkdir(skillsRoot, { recursive: true });
    await writeFile(path.join(outside, 'SKILL.md'), '# Outside\n', 'utf8');
    const linked = path.join(skillsRoot, 'linked-skill');
    await symlink(outside, linked, 'dir');

    const result = await createPruner({ dataDir }).pruneSkill({
      name: 'linked-skill',
      targets: ['unified-mpc'],
      canonicalDirectory: linked,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    await expect(stat(outside)).resolves.toBeDefined();
  });

  it('rejects a canonical Skill path when the unified-mpc skills root is a symlink', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-canonical-skills-root-symlink-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const outside = path.join(root, 'outside');
    const skillsRoot = path.join(dataDir, 'extensions', 'skills');
    const outsideSkill = path.join(outside, 'root-linked-skill');
    await mkdir(outsideSkill, { recursive: true });
    await mkdir(path.dirname(skillsRoot), { recursive: true });
    await writeFile(path.join(outsideSkill, 'SKILL.md'), '# Outside\n', 'utf8');
    await symlink(outside, skillsRoot, 'dir');

    const result = await createPruner({ dataDir }).pruneSkill({
      name: 'root-linked-skill',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    await expect(stat(outsideSkill)).resolves.toBeDefined();
  });

  it('fails closed and preserves the canonical Skill when installed-state is malformed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-parent-skill-malformed-registry-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const parentSkill = path.join(dataDir, 'extensions', 'skills', 'parent-skill');
    const registryFile = path.join(dataDir, 'extensions', 'state', 'registry.json');
    await mkdir(parentSkill, { recursive: true });
    await mkdir(path.dirname(registryFile), { recursive: true });
    await writeFile(path.join(parentSkill, 'SKILL.md'), '# Parent Skill\n', 'utf8');
    await writeFile(registryFile, '{"schemaVersion":1,"generation":"bad","entries":[]}\n', 'utf8');

    const result = await createPruner({ dataDir }).pruneSkill({
      name: 'parent-skill',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    // A corrupt local registry is server state, not caller input: the endpoint
    // behind this must answer 5xx, not 400.
    if (result.ok) throw new Error('expected the malformed registry to fail the prune');
    expect(result.error.code).toBe('INTERNAL_ERROR');
    await expect(stat(parentSkill)).resolves.toBeDefined();
    expect(await readFile(registryFile, 'utf8')).toContain('"generation":"bad"');
  });
});

describe('PrunerService - Server Pruning Pipeline', () => {
  it('purges server entry from global configs while preserving other servers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-srv-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const appData = path.join(home, '.config');
    await mkdir(home, { recursive: true });

    // 1. Antigravity config with target server and keeper server
    const agDir = path.join(home, '.gemini', 'config');
    await mkdir(agDir, { recursive: true });
    await writeFile(path.join(agDir, 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        'doomed-server': { command: 'node', args: ['doomed.js'] },
        'keep-server': { command: 'node', args: ['keep.js'] },
      },
    }), 'utf8');

    // 2. Cursor config
    const cursorDir = path.join(home, '.cursor');
    await mkdir(cursorDir, { recursive: true });
    await writeFile(path.join(cursorDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'doomed-server': { command: 'node' },
      },
    }), 'utf8');

    // 3. Claude config
    const claudeDir = path.join(appData, 'Claude');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(path.join(claudeDir, 'claude_desktop_config.json'), JSON.stringify({
      mcpServers: {
        'doomed-server': { command: 'node' },
        'claude-keeper': { command: 'keeper' },
      },
    }), 'utf8');

    // 4. Cline config
    const clineDir = path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings');
    await mkdir(clineDir, { recursive: true });
    await writeFile(path.join(clineDir, 'cline_mcp_settings.json'), JSON.stringify({
      mcpServers: {
        'doomed-server': { command: 'node' },
      },
    }), 'utf8');

    // 5. OpenCode config
    const opencodeDir = path.join(home, '.config', 'opencode');
    await mkdir(opencodeDir, { recursive: true });
    await writeFile(path.join(opencodeDir, 'opencode.json'), JSON.stringify({
      mcpServers: {
        'doomed-server': { command: 'node' },
      },
    }), 'utf8');

    const pruner = createPruner({ homeDir: home, appDataDir: appData });
    const result = await pruner.pruneServer({
      name: 'doomed-server',
      targets: ['antigravity', 'cursor', 'claude', 'cline', 'opencode'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('doomed-server');
    expect(result.value.updatedConfigFiles).toHaveLength(5);

    // Verify 'doomed-server' is purged while keeper servers remain untouched
    const agConfig = JSON.parse(await readFile(path.join(agDir, 'mcp_config.json'), 'utf8'));
    expect(agConfig.mcpServers['doomed-server']).toBeUndefined();
    expect(agConfig.mcpServers['keep-server']).toBeDefined();

    const cursorConfig = JSON.parse(await readFile(path.join(cursorDir, 'mcp.json'), 'utf8'));
    expect(cursorConfig.mcpServers['doomed-server']).toBeUndefined();

    const claudeConfig = JSON.parse(await readFile(path.join(claudeDir, 'claude_desktop_config.json'), 'utf8'));
    expect(claudeConfig.mcpServers['doomed-server']).toBeUndefined();
    expect(claudeConfig.mcpServers['claude-keeper']).toBeDefined();

    const clineConfig = JSON.parse(await readFile(path.join(clineDir, 'cline_mcp_settings.json'), 'utf8'));
    expect(clineConfig.mcpServers['doomed-server']).toBeUndefined();

    const opencodeConfig = JSON.parse(await readFile(path.join(opencodeDir, 'opencode.json'), 'utf8'));
    expect(opencodeConfig.mcpServers['doomed-server']).toBeUndefined();
  });

  it('prunes a canonical unified-mpc child server without touching IDE configs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-parent-server-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const registryDir = path.join(dataDir, 'extensions', 'mcp');
    const registryFile = path.join(registryDir, 'registry.json');
    const managedServerRoot = path.join(registryDir, 'parent-child');
    const managedVersion = path.join(managedServerRoot, 'versions', 'version-old', 'repo');
    const cursorConfig = path.join(home, '.cursor', 'mcp.json');
    const workspace = path.join(root, 'workspace');
    const workspaceClaudeConfig = path.join(workspace, '.claude', 'mcp.json');
    await mkdir(registryDir, { recursive: true });
    await mkdir(managedVersion, { recursive: true });
    await mkdir(path.dirname(workspaceClaudeConfig), { recursive: true });
    await writeFile(path.join(managedVersion, 'server.js'), '#!/usr/bin/env node\n', 'utf8');
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    await writeFile(registryFile, JSON.stringify({ mcpServers: {
      'parent-child': { command: 'node', args: ['parent.js'] },
      keeper: { command: 'node', args: ['keep.js'] },
    } }), 'utf8');
    await writeFile(cursorConfig, JSON.stringify({ mcpServers: {
      'parent-child': { command: 'node', args: ['exported.js'] },
      keeper: { command: 'node', args: ['keep.js'] },
    } }), 'utf8');
    await writeFile(workspaceClaudeConfig, JSON.stringify({ mcpServers: {
      'parent-child': { command: 'node', args: ['workspace-exported.js'] },
    } }), 'utf8');
    const canonicalRegistry = await seedCanonicalRegistry(dataDir, [
      canonicalEntry('mcp_server', 'parent-child', 'a'),
      canonicalEntry('mcp_server', 'keep-server', 'b'),
      canonicalEntry('skill', 'keep-skill', 'c'),
    ]);
    const canonicalBefore = await canonicalRegistry.load();
    expect(canonicalBefore.ok).toBe(true);
    if (!canonicalBefore.ok) return;

    const pruner = createPruner({ homeDir: home, dataDir });
    const result = await pruner.pruneServer({
      name: 'parent-child',
      targets: ['unified-mpc'],
      workspaceRoot: workspace,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.updatedConfigFiles).toEqual([registryFile]);
    expect(result.value.processTerminated).toBe(false);
    expect(result.value.legacyDuplicates).toEqual([
      { source: 'cursor', scope: 'global', path: cursorConfig },
      { source: 'workspace-claude', scope: 'workspace', path: workspaceClaudeConfig },
    ]);
    const configRegistry = JSON.parse(await readFile(registryFile, 'utf8'));
    expect(configRegistry.mcpServers['parent-child']).toBeUndefined();
    expect(configRegistry.mcpServers.keeper).toEqual({ command: 'node', args: ['keep.js'] });
    expect(result.value.removedPaths).toContain(managedServerRoot);
    await expect(stat(managedServerRoot)).rejects.toThrow();
    const cursor = JSON.parse(await readFile(cursorConfig, 'utf8'));
    expect(cursor.mcpServers['parent-child']).toBeDefined();
    const workspaceClaude = JSON.parse(await readFile(workspaceClaudeConfig, 'utf8'));
    expect(workspaceClaude.mcpServers['parent-child']).toBeDefined();

    const canonicalAfter = await canonicalRegistry.load();
    expect(canonicalAfter.ok).toBe(true);
    if (!canonicalAfter.ok) return;
    expect(canonicalAfter.value.generation).toBe(canonicalBefore.value.generation + 1);
    expect(canonicalAfter.value.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'mcp_server', id: 'mcp:keep-server' }),
      expect.objectContaining({ kind: 'skill', id: 'skill:keep-skill' }),
    ]));
    expect(canonicalAfter.value.entries.some((entry) => entry.id === 'mcp:parent-child')).toBe(false);

    const repeated = await pruner.pruneServer({
      name: 'parent-child',
      targets: ['unified-mpc'],
    });
    expect(repeated.ok).toBe(true);
    const canonicalAfterRepeated = await canonicalRegistry.load();
    expect(canonicalAfterRepeated.ok).toBe(true);
    if (!canonicalAfterRepeated.ok) return;
    expect(canonicalAfterRepeated.value.generation).toBe(canonicalAfter.value.generation);
  });

  it('reports leftover Codex MCP configs after canonical server removal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-legacy-codex-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const registryFile = path.join(dataDir, 'extensions', 'mcp', 'registry.json');
    const globalCodexConfig = path.join(home, '.codex', 'mcp.json');
    const workspaceCodexConfig = path.join(workspace, '.codex', 'mcp.json');
    await mkdir(path.dirname(registryFile), { recursive: true });
    await mkdir(path.dirname(globalCodexConfig), { recursive: true });
    await mkdir(path.dirname(workspaceCodexConfig), { recursive: true });
    await writeFile(registryFile, JSON.stringify({
      mcpServers: { 'codex-child': { command: 'node' } },
    }), 'utf8');
    await writeFile(globalCodexConfig, JSON.stringify({
      mcpServers: { 'codex-child': { command: 'node' } },
    }), 'utf8');
    await writeFile(workspaceCodexConfig, JSON.stringify({
      mcp: { 'codex-child': { command: 'node' } },
    }), 'utf8');
    await seedCanonicalRegistry(dataDir, [canonicalEntry('mcp_server', 'codex-child', 'f')]);

    const result = await createPruner({ homeDir: home, dataDir }).pruneServer({
      name: 'codex-child',
      targets: ['unified-mpc'],
      workspaceRoot: workspace,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.updatedConfigFiles).toEqual([registryFile]);
    expect(result.value.removedPaths).toEqual([]);
    expect(result.value.legacyDuplicates).toEqual([
      { source: 'codex', scope: 'global', path: globalCodexConfig },
      { source: 'workspace-codex', scope: 'workspace', path: workspaceCodexConfig },
    ]);
    expect(JSON.parse(await readFile(globalCodexConfig, 'utf8')).mcpServers['codex-child']).toBeDefined();
    expect(JSON.parse(await readFile(workspaceCodexConfig, 'utf8')).mcp['codex-child']).toBeDefined();
  });

  it('does not treat inherited Object.prototype names as Codex MCP declarations', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-own-property-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const globalCodexConfig = path.join(home, '.codex', 'mcp.json');
    await mkdir(path.dirname(globalCodexConfig), { recursive: true });
    await writeFile(globalCodexConfig, JSON.stringify({
      mcpServers: { keep: { command: 'node' } },
    }), 'utf8');
    await seedCanonicalRegistry(dataDir, [canonicalEntry('mcp_server', 'toString', 'f')]);

    const result = await createPruner({ homeDir: home, dataDir }).pruneServer({
      name: 'toString',
      targets: ['unified-mpc'],
    });

    expect(result.ok, result.ok ? '' : `${result.error.code}: ${result.error.message}`).toBe(true);
    if (!result.ok) return;
    expect(result.value.legacyDuplicates).toEqual([]);
  });

  it('does not rewrite a config file when pruning an inherited Object.prototype name', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-purge-own-property-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const cursorConfig = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    const original = JSON.stringify({ mcpServers: { keep: { command: 'node' } } });
    await writeFile(cursorConfig, original, 'utf8');

    const result = await createPruner({ homeDir: home }).pruneServer({
      name: 'toString',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok, result.ok ? '' : `${result.error.code}: ${result.error.message}`).toBe(true);
    if (!result.ok) return;
    expect(result.value.updatedConfigFiles).toEqual([]);
    expect(await readFile(cursorConfig, 'utf8')).toBe(original);
  });

  it('fails closed and preserves canonical MCP config when installed-state is malformed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-parent-server-malformed-registry-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    const configFile = path.join(dataDir, 'extensions', 'mcp', 'registry.json');
    const managedServerRoot = path.join(dataDir, 'extensions', 'mcp', 'parent-child');
    const registryFile = path.join(dataDir, 'extensions', 'state', 'registry.json');
    await mkdir(managedServerRoot, { recursive: true });
    await mkdir(path.dirname(configFile), { recursive: true });
    await mkdir(path.dirname(registryFile), { recursive: true });
    const originalConfig = JSON.stringify({
      mcpServers: { 'parent-child': { command: 'node', args: ['parent.js'] } },
    });
    await writeFile(configFile, originalConfig, 'utf8');
    await writeFile(path.join(managedServerRoot, 'artifact.txt'), 'keep me\n', 'utf8');
    await writeFile(registryFile, '{"schemaVersion":1,"generation":"bad","entries":[]}\n', 'utf8');

    const result = await createPruner({ dataDir }).pruneServer({
      name: 'parent-child',
      targets: ['unified-mpc'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected the malformed registry to fail the server prune');
    expect(result.error.code).toBe('INTERNAL_ERROR');
    expect(await readFile(configFile, 'utf8')).toBe(originalConfig);
    await expect(stat(managedServerRoot)).resolves.toBeDefined();
    expect(await readFile(registryFile, 'utf8')).toContain('"generation":"bad"');
  });

  it('purges server entry and associated data dirs and broken symlinks', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-cleanup-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, 'runtime-data');
    await mkdir(home, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'cache.bin'), 'data', 'utf8');

    const pruner = createPruner({ homeDir: home, workspaceId: 'workspace-1' });
    const result = await pruner.pruneServer({
      name: 'cached-server',
      targets: ['antigravity'],
      scope: 'workspace',
      workspaceRoot: home,
      purgeDataDirs: [dataDir],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.removedPaths).toContain(dataDir);
    await expect(stat(dataDir)).rejects.toThrow();
  });

  it('rejects purge paths that traverse a symlink outside an allowed root', async () => {
    const { symlink } = await import('node:fs/promises');
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-symlink-boundary-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    const victim = path.join(outside, 'victim');
    await mkdir(home, { recursive: true });
    await mkdir(victim, { recursive: true });
    await symlink(outside, path.join(home, 'link'));

    const result = await createPruner({ homeDir: home, workspaceId: 'workspace-1' }).pruneServer({
      name: 'fixture',
      targets: ['antigravity'],
      scope: 'workspace',
      workspaceRoot: home,
      purgeDataDirs: [path.join(home, 'link', 'victim')],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    await expect(stat(victim)).resolves.toBeDefined();
  });

  it('scans and purges broken dangling symlinks', async () => {
    const { symlink } = await import('node:fs/promises');
    const { cleanOrphanedArtifacts } = await import('./pruner.js');
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-symlink-test-'));
    temporaryRoots.push(root);

    const scanDir = path.join(root, 'scan-me');
    await mkdir(scanDir, { recursive: true });

    // Valid file and valid symlink
    const validTarget = path.join(root, 'valid-target.txt');
    await writeFile(validTarget, 'hello', 'utf8');
    const validLink = path.join(scanDir, 'valid-link');
    await symlink(validTarget, validLink);

    // Broken symlink pointing to non-existent target
    const brokenLink = path.join(scanDir, 'broken-link');
    await symlink(path.join(root, 'non-existent-target.txt'), brokenLink);

    const removed = await cleanOrphanedArtifacts([scanDir]);
    expect(removed).toContain(brokenLink);
    expect(removed).not.toContain(validLink);

    // Broken link is gone
    const { lstat } = await import('node:fs/promises');
    await expect(lstat(brokenLink)).rejects.toThrow();

    // Valid link remains
    const validStat = await lstat(validLink);
    expect(validStat.isSymbolicLink()).toBe(true);
  });

  it('rejects invalid server names and path traversal attempts with INVALID_INPUT', async () => {
    const pruner = createPruner({ homeDir: '/tmp' });
    const cases = ['', '   ', '../../etc', 'invalid/name', 'server name', 'name$*'];
    for (const name of cases) {
      const result = await pruner.pruneServer({ name, targets: ['antigravity'] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID_INPUT');
      }
    }
  });

  it('rejects unsafe purgeDataDirs outside allowed root boundaries (path traversal guard)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const safeDataDir = path.join(home, '.config', 'my-server-data');
    await mkdir(safeDataDir, { recursive: true });

    const pruner = createPruner({ homeDir: home, workspaceId: 'workspace-1' });

    // Attempting to purge unsafe paths (system root, /etc, parent traversal, home itself)
    const unsafePaths = ['/etc', '/usr', '/', home, path.join(home, '..')];
    for (const unsafePath of unsafePaths) {
      const result = await pruner.pruneServer({
        name: 'test-server',
        targets: ['antigravity'],
        scope: 'workspace',
        workspaceRoot: home,
        purgeDataDirs: [unsafePath],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('PERMISSION_DENIED');
      }
    }
  });

  it('rejects recoverable server pruning without a workspace identity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-recovery-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, '.config', 'server-data');
    const recoveryRoot = path.join(root, 'recovery-trash');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'state.json'), '{"safe":true}\n', 'utf8');

    const result = await createPruner({ homeDir: home, recoveryTrashRoot: recoveryRoot }).pruneServer({
      name: 'fixture',
      targets: ['antigravity'],
      purgeDataDirs: [dataDir],
      ...CLIENT_LOCAL,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
    await expect(stat(dataDir)).resolves.toBeDefined();
  });

  it('rejects recoverable server pruning without workspace scope and root', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-recovery-scope-'));
    temporaryRoots.push(root);
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { recursive: true });
    const result = await createPruner({ homeDir: root, workspaceId: 'workspace-1' }).pruneServer({
      name: 'fixture', targets: ['antigravity'], purgeDataDirs: [dataDir],
      ...CLIENT_LOCAL,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
    await expect(stat(dataDir)).resolves.toBeDefined();
  });

  it('writes workspace-scoped recovery metadata when workspace identity is provided', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-recovery-workspace-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, '.config', 'server-data');
    const recoveryRoot = path.join(root, 'recovery-trash');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'state.json'), '{"safe":true}\n', 'utf8');

    const result = await createPruner({
      homeDir: home,
      recoveryTrashRoot: recoveryRoot,
      workspaceId: 'workspace-1',
    }).pruneServer({
      name: 'fixture',
      targets: ['antigravity'],
      workspaceRoot: home,
      scope: 'workspace',
      purgeDataDirs: [dataDir],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const recoveryBase = path.join(recoveryRoot, 'workspace-1', result.value.recoveryIds[0]!);
    await expect(readFile(path.join(recoveryBase, 'metadata.json'), 'utf8')).resolves.toMatchObject(
      /"version": 2[\s\S]*"workspaceId": "workspace-1"[\s\S]*"state": "moved"[\s\S]*"relativePath":/,
    );
    await expect(stat(path.join(recoveryBase, 'payload', 'state.json'))).resolves.toBeDefined();
  });

  it('rejects workspace data recovery without an explicit workspace identity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-recovery-missing-workspace-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, '.config', 'server-data');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'state.json'), '{"safe":true}\n', 'utf8');

    const result = await createPruner({ homeDir: home }).pruneServer({
      name: 'fixture',
      targets: ['antigravity'],
      workspaceRoot: home,
      scope: 'workspace',
      purgeDataDirs: [dataDir],
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'WORKSPACE_NOT_FOUND' } });
    await expect(stat(dataDir)).resolves.toBeDefined();
  });

  it('restores moved data when session termination fails', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-recovery-rollback-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, '.config', 'server-data');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'state.json'), 'preserve me', 'utf8');
    const result = await createPruner({
      homeDir: home,
      recoveryTrashRoot: path.join(root, 'recovery-trash'),
      workspaceId: 'workspace-1',
      sessionManager: { dropServer: async (): Promise<void> => { throw new Error('stop failed'); } } as unknown as McpSessionManager,
    }).pruneServer({ name: 'fixture', targets: ['antigravity'], scope: 'workspace', workspaceRoot: home, purgeDataDirs: [dataDir], ...CLIENT_LOCAL });

    expect(result).toMatchObject({ ok: false, error: { details: { recoveryStatus: 'partial' } } });
    expect(await readFile(path.join(dataDir, 'state.json'), 'utf8')).toBe('preserve me');
  });

  it('purges server entry from workspace configs when scope is workspace', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-ws-srv-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    // Create workspace config files for antigravity and cursor
    const agDir = path.join(workspace, '.gemini');
    await mkdir(agDir, { recursive: true });
    await writeFile(path.join(agDir, 'mcp.json'), JSON.stringify({
      mcpServers: { 'ws-server': { command: 'node' } },
    }), 'utf8');

    const cursorDir = path.join(workspace, '.cursor');
    await mkdir(cursorDir, { recursive: true });
    await writeFile(path.join(cursorDir, 'mcp.json'), JSON.stringify({
      mcpServers: { 'ws-server': { command: 'node' } },
    }), 'utf8');

    const pruner = createPruner({ homeDir: home, workspaceRoot: workspace });
    const result = await pruner.pruneServer({
      name: 'ws-server',
      targets: ['antigravity', 'cursor'],
      scope: 'workspace',
      workspaceRoot: workspace,
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.updatedConfigFiles).toHaveLength(2);
    const agConfig = JSON.parse(await readFile(path.join(agDir, 'mcp.json'), 'utf8'));
    expect(agConfig.mcpServers['ws-server']).toBeUndefined();
  });

  it('fails closed and preserves malformed server config', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-malformed-config-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const configFile = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, '{ malformed', 'utf8');

    const result = await createPruner({ homeDir: home }).pruneServer({
      name: 'fixture',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    expect(await readFile(configFile, 'utf8')).toBe('{ malformed');
  });

  it('drops server session from McpSessionManager during pruning', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-session-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    await mkdir(home, { recursive: true });

    let droppedServerName: string | undefined;
    const fakeSessionManager = {
      dropServer: async (name: string): Promise<void> => {
        droppedServerName = name;
      },
    };

    const pruner = createPruner({
      homeDir: home,
      sessionManager: fakeSessionManager as unknown as McpSessionManager,
    });

    const result = await pruner.pruneServer({
      name: 'active-session-server',
      targets: ['antigravity'],
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(droppedServerName).toBe('active-session-server');
    expect(result.value.processTerminated).toBe(true);
  });

  it('fails closed when session termination fails', async () => {
    const sessionManager = { dropServer: async (): Promise<void> => { throw new Error('termination failed'); } };
    const result = await createPruner({ sessionManager: sessionManager as unknown as McpSessionManager }).pruneServer({
      name: 'active-session-server',
      targets: ['antigravity'],
      ...CLIENT_LOCAL,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INTERNAL_ERROR');
  });

  it('fails closed and restores config when session termination fails after config purge', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-session-rollback-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const configFile = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(configFile), { recursive: true });
    const original = JSON.stringify({ mcpServers: { 'active-session-server': { command: 'node' } } });
    await writeFile(configFile, original, 'utf8');
    const sessionManager = { dropServer: async (): Promise<void> => { throw new Error('termination failed'); } };

    const result = await createPruner({
      homeDir: home,
      sessionManager: sessionManager as unknown as McpSessionManager,
    }).pruneServer({ name: 'active-session-server', targets: ['cursor'], scope: 'global', ...CLIENT_LOCAL });

    expect(result.ok).toBe(false);
    expect(await readFile(configFile, 'utf8')).toBe(original);
  });

  it('serializes concurrent install and prune mutations without losing updates', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mutation-lock-test-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const cursorDir = path.join(home, '.cursor');
    const configFile = path.join(cursorDir, 'mcp.json');
    await mkdir(cursorDir, { recursive: true });

    const existingServers = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [`old-${index}`, { command: 'old' }]),
    );
    await writeFile(configFile, JSON.stringify({ mcpServers: existingServers }), 'utf8');

    const installer = new InstallerService({
      homeDir: home,
      legacyExtensionAudit: { recordLegacyExtensionMutation: async (): Promise<void> => undefined },
    });
    const pruner = createPruner({ homeDir: home });
    const operations = [
      ...Array.from({ length: 10 }, (_, index) => installer.installServer({
        name: `new-${index}`,
        transport: 'stdio' as const,
        command: 'node',
        targets: ['cursor' as const],
        extensionScope: 'client-local' as const,
        userConfirmed: true,
      })),
      ...Array.from({ length: 10 }, (_, index) => pruner.pruneServer({
        name: `old-${index}`,
        targets: ['cursor' as const],
        scope: 'global' as const,
        ...CLIENT_LOCAL,
      })),
    ];

    const results = await Promise.all(operations);
    expect(results.every((result) => result.ok)).toBe(true);
    const content = JSON.parse(await readFile(configFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(content.mcpServers)).toHaveLength(10);
    for (let index = 0; index < 10; index += 1) {
      expect(content.mcpServers[`new-${index}`]).toBeDefined();
      expect(content.mcpServers[`old-${index}`]).toBeUndefined();
    }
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

describe('PrunerService - Codex home resolution', () => {
  async function seedCodexSkill(codexHome: string): Promise<string> {
    const skillDir = path.join(codexHome, 'skills', 'codex-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '# Codex Skill\n', 'utf8');
    return skillDir;
  }

  it('prunes a codex skill from CODEX_HOME when no home directory is pinned', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-home-'));
    temporaryRoots.push(root);
    const codexHome = path.join(root, 'custom-codex-home');
    // HOME is isolated so a regression cannot delete anything from the real ~/.codex.
    const isolatedHome = path.join(root, 'isolated-home');
    const skillDir = await seedCodexSkill(codexHome);

    await withEnv({ CODEX_HOME: codexHome, HOME: isolatedHome }, async () => {
      const result = await createPruner({}).pruneSkill({
        name: 'codex-skill',
        targets: ['codex'],
        scope: 'global',
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.removedPaths).toContain(skillDir);
      await expect(stat(skillDir)).rejects.toThrow();
    });
  });

  it('falls back to <home>/.codex for codex skill prunes when CODEX_HOME is unset', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-default-'));
    temporaryRoots.push(root);
    // HOME is isolated so the default path is asserted without deleting
    // anything from the operator's own ~/.codex.
    const isolatedHome = path.join(root, 'isolated-home');
    const skillDir = await seedCodexSkill(path.join(isolatedHome, '.codex'));

    await withEnv({ CODEX_HOME: undefined, HOME: isolatedHome }, async () => {
      const result = await createPruner({}).pruneSkill({
        name: 'codex-skill',
        targets: ['codex'],
        scope: 'global',
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.removedPaths).toContain(skillDir);
      await expect(stat(skillDir)).rejects.toThrow();
    });
  });

  it('treats an empty or blank CODEX_HOME as unset for codex prunes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-blank-'));
    temporaryRoots.push(root);
    const isolatedHome = path.join(root, 'isolated-home');

    for (const configured of ['', '   ']) {
      const skillDir = await seedCodexSkill(path.join(isolatedHome, '.codex'));
      await withEnv({ CODEX_HOME: configured, HOME: isolatedHome }, async () => {
        const result = await createPruner({}).pruneSkill({
          name: 'codex-skill',
          targets: ['codex'],
          scope: 'global',
          ...CLIENT_LOCAL,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.removedPaths).toContain(skillDir);
        await expect(stat(skillDir)).rejects.toThrow();
      });
    }
  });

  it('falls back to <home>/.codex for the codex mcp.json entry when CODEX_HOME is unset', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-mcp-default-'));
    temporaryRoots.push(root);
    const isolatedHome = path.join(root, 'isolated-home');
    const configFile = path.join(isolatedHome, '.codex', 'mcp.json');
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(
      configFile,
      JSON.stringify({ mcpServers: { 'codex-child': { command: 'node' }, keep: { command: 'node' } } }, null, 2),
      'utf8',
    );

    await withEnv({ CODEX_HOME: undefined, HOME: isolatedHome }, async () => {
      const result = await createPruner({}).pruneServer({
        name: 'codex-child',
        targets: ['codex'],
        scope: 'global',
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const config = JSON.parse(await readFile(configFile, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(config.mcpServers['codex-child']).toBeUndefined();
      expect(config.mcpServers.keep).toBeDefined();
    });
  });

  it('prefers a pinned home directory over CODEX_HOME for codex prunes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-pinned-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const decoyCodexHome = path.join(root, 'decoy-codex-home');
    const skillDir = await seedCodexSkill(path.join(home, '.codex'));

    await withEnv({ CODEX_HOME: decoyCodexHome }, async () => {
      const result = await createPruner({ homeDir: home }).pruneSkill({
        name: 'codex-skill',
        targets: ['codex'],
        scope: 'global',
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.removedPaths).toContain(skillDir);
      await expect(stat(skillDir)).rejects.toThrow();
      // The ambient CODEX_HOME must not be touched.
      await expect(stat(path.join(decoyCodexHome, 'skills', 'codex-skill'))).rejects.toThrow();
    });
  });

  it('prunes the codex server entry from the CODEX_HOME mcp.json', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-codex-mcp-'));
    temporaryRoots.push(root);
    const codexHome = path.join(root, 'custom-codex-home');
    const isolatedHome = path.join(root, 'isolated-home');
    await mkdir(codexHome, { recursive: true });
    const configFile = path.join(codexHome, 'mcp.json');
    await writeFile(
      configFile,
      JSON.stringify({ mcpServers: { 'codex-child': { command: 'node' }, keep: { command: 'node' } } }, null, 2),
      'utf8',
    );

    await withEnv({ CODEX_HOME: codexHome, HOME: isolatedHome }, async () => {
      const result = await createPruner({}).pruneServer({
        name: 'codex-child',
        targets: ['codex'],
        scope: 'global',
        ...CLIENT_LOCAL,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const config = JSON.parse(await readFile(configFile, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(config.mcpServers['codex-child']).toBeUndefined();
      expect(config.mcpServers.keep).toBeDefined();
      await expect(stat(path.join(isolatedHome, '.codex', 'mcp.json'))).rejects.toThrow();
    });
  });
});

describe('PrunerService - client-local legacy target guard (#75)', () => {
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

  it('blocks legacy client targets by default and records the blocked decision', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-default-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const audit = auditRecorder();

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneSkill({
      name: 'guarded-skill',
      targets: ['cursor'],
      scope: 'global',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    expect(audit.records).toEqual([
      expect.objectContaining({
        extensionKind: 'skill',
        client: 'cursor',
        operation: 'remove',
        requestedPath: cursorSkill,
        canonicalOperation: 'extensions.skill.remove',
        outcome: 'blocked',
        userConfirmed: false,
        resultCode: 'PERMISSION_DENIED',
      }),
    ]);
    await expect(readFile(path.join(cursorSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Guarded\n');
  });

  it('forwards bounded trace IDs into legacy removal audit metadata (#136)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-trace-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const cursorConfig = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    await writeFile(cursorConfig, JSON.stringify({ mcpServers: { 'guarded-child': { command: 'node' } } }, null, 2), 'utf8');
    const audit = auditRecorder();
    const pruner = createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    });
    const traceId = '4'.repeat(32);

    await pruner.pruneSkill({ name: 'guarded-skill', targets: ['cursor'], scope: 'global', traceId });
    await pruner.pruneSkill({ name: 'guarded-skill', targets: ['cursor'], scope: 'global', traceId: 'malformed' });
    await pruner.pruneSkill({ name: 'guarded-skill', targets: ['cursor'], scope: 'global' });
    await pruner.pruneServer({ name: 'guarded-child', targets: ['cursor'], scope: 'global', traceId });

    expect(audit.records).toHaveLength(4);
    expect(audit.records[0]).toMatchObject({ extensionKind: 'skill', operation: 'remove', traceId });
    expect('traceId' in audit.records[1]!).toBe(false);
    expect('traceId' in audit.records[2]!).toBe(false);
    expect(audit.records[3]).toMatchObject({ extensionKind: 'mcp', operation: 'remove', traceId });
  });

  it('requires human confirmation for the client-local skill escape hatch', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-confirm-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const audit = auditRecorder();

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneSkill({
      name: 'guarded-skill',
      targets: ['cursor'],
      scope: 'global',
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
    await expect(readFile(path.join(cursorSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Guarded\n');
  });

  it('blocks and audits every expanded legacy target for "all"', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-all-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const audit = auditRecorder();

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneSkill({
      name: 'guarded-skill',
      targets: ['all'],
      scope: 'global',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERMISSION_DENIED');
    expect(audit.records.map((record) => record.client).sort()).toEqual([
      'antigravity',
      'claude',
      'cline',
      'codex',
      'cursor',
      'opencode',
    ]);
    expect(audit.records.every((record) => record.outcome === 'blocked')).toBe(true);
    await expect(readFile(path.join(cursorSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Guarded\n');
  });

  it('allows confirmed client-local removals and records provenance for skills and servers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-allowed-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const cursorConfig = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    await writeFile(
      cursorConfig,
      JSON.stringify({ mcpServers: { 'guarded-child': { command: 'node' }, keep: { command: 'node' } } }, null, 2),
      'utf8',
    );
    const audit = auditRecorder();
    const pruner = createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
      legacyExtensionActor: { clientId: 'test-actor', clientName: 'Test Actor' },
    });

    const skill = await pruner.pruneSkill({
      name: 'guarded-skill',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });
    expect(skill.ok).toBe(true);
    if (skill.ok) expect(skill.value.removedPaths).toEqual([cursorSkill]);

    const server = await pruner.pruneServer({
      name: 'guarded-child',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });
    expect(server.ok).toBe(true);
    if (server.ok) expect(server.value.updatedConfigFiles).toEqual([cursorConfig]);

    expect(audit.records).toHaveLength(2);
    expect(audit.records[0]).toEqual(expect.objectContaining({
      actorId: 'test-actor',
      actorName: 'Test Actor',
      extensionKind: 'skill',
      client: 'cursor',
      operation: 'remove',
      canonicalOperation: 'extensions.skill.remove',
      outcome: 'client_local_allowed',
      extensionScope: 'client-local',
      userConfirmed: true,
      resultCode: 'OK',
    }));
    expect(audit.records[1]).toEqual(expect.objectContaining({
      extensionKind: 'mcp',
      client: 'cursor',
      operation: 'remove',
      canonicalOperation: 'extensions.mcp.remove',
      outcome: 'client_local_allowed',
      resultCode: 'OK',
    }));
  });

  it('keeps canonical unified-mpc prunes unguarded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-canonical-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const canonicalSkill = path.join(dataDir, 'extensions', 'skills', 'guarded-skill');
    await mkdir(canonicalSkill, { recursive: true });
    await writeFile(path.join(canonicalSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    await seedCanonicalRegistry(dataDir, [canonicalEntry('skill', 'guarded-skill', 'a')]);
    const audit = auditRecorder();

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneSkill({
      name: 'guarded-skill',
      targets: ['unified-mpc'],
      scope: 'global',
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.removedPaths).toEqual([canonicalSkill]);
    expect(audit.records).toEqual([]);
  });

  it('refuses a confirmed client-local skill prune when no audit sink is configured', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-no-audit-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');

    const result = await new PrunerService({ homeDir: home, dataDir }).pruneSkill({
      name: 'guarded-skill',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(path.join(cursorSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Guarded\n');
  });

  it('refuses a confirmed client-local skill prune when provenance cannot be recorded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-skill-audit-down-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorSkill = path.join(home, '.cursor', 'skills', 'guarded-skill');
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(cursorSkill, 'SKILL.md'), '# Guarded\n', 'utf8');
    const audit = auditRecorder(true);

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneSkill({
      name: 'guarded-skill',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(path.join(cursorSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# Guarded\n');
  });

  it('refuses a confirmed client-local server prune when provenance cannot be recorded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pruner-guard-server-audit-down-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const cursorConfig = path.join(home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    const original = JSON.stringify({ mcpServers: { 'guarded-child': { command: 'node' } } });
    await writeFile(cursorConfig, original, 'utf8');
    const audit = auditRecorder(true);

    const result = await createPruner({
      homeDir: home,
      dataDir,
      legacyExtensionAudit: audit.sink,
    }).pruneServer({
      name: 'guarded-child',
      targets: ['cursor'],
      scope: 'global',
      ...CLIENT_LOCAL,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('provenance could not be recorded');
    }
    await expect(readFile(cursorConfig, 'utf8')).resolves.toBe(original);
  });
});
