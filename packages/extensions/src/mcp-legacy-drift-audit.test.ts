import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalExtensionRegistryPath,
  type CanonicalExtensionEntry,
} from './canonical-extension-registry.js';
import { InstallerService } from './installer.js';
import { McpLegacyDriftAuditService } from './mcp-legacy-drift-audit.js';
import { fingerprintExternalMcpValue } from './mcp-session-manager.js';
import { DEFAULT_EXTENSIONS_SETTINGS } from './types.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function entry(
  name: string,
  fingerprint: string,
  id = `mcp:${name}`,
): CanonicalExtensionEntry {
  return {
    kind: 'mcp_server',
    id,
    name,
    fingerprint,
    enabled: true,
    compatibilityState: 'compatible',
    conflict: false,
    variantFingerprints: [fingerprint],
    provenance: [{ originType: 'managed', origin: 'test:managed' }],
  };
}

async function writeRegistry(dataDir: string, entries: readonly CanonicalExtensionEntry[]): Promise<void> {
  const registryPath = canonicalExtensionRegistryPath(dataDir);
  await mkdir(path.dirname(registryPath), { recursive: true });
  await writeFile(registryPath, JSON.stringify({ schemaVersion: 1, generation: 7, entries }), 'utf8');
}

async function writeCursorConfig(home: string, servers: Record<string, Record<string, unknown>>): Promise<void> {
  await mkdir(path.join(home, '.cursor'), { recursive: true });
  await writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: servers }), 'utf8');
}

async function writeClaudeConfig(home: string, appDataDir: string, servers: Record<string, { command: string }>): Promise<void> {
  await mkdir(path.join(appDataDir, 'Claude'), { recursive: true });
  await writeFile(
    path.join(appDataDir, 'Claude', 'claude_desktop_config.json'),
    JSON.stringify({ mcpServers: servers }),
    'utf8',
  );
}

describe('McpLegacyDriftAuditService', () => {
  it('exposes legacy copies hidden by dedupe and compares them with the canonical registry', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-drift-audit-'));
    temporaryRoots.push(home);
    const appDataDir = path.join(home, 'appdata');
    const dataDir = path.join(home, 'data');
    const serenaRegistry = fingerprintExternalMcpValue({ command: 'registry-serena' });
    const alphaFingerprint = fingerprintExternalMcpValue({ command: 'shared-alpha' });
    const canonicalOnly = fingerprintExternalMcpValue({ command: 'canonical-only' });

    await writeCursorConfig(home, {
      serena: { command: 'cursor-serena' },
      alpha: { command: 'shared-alpha' },
      'only-legacy': { command: 'legacy-command' },
    });
    await writeClaudeConfig(home, appDataDir, {
      serena: { command: 'claude-serena' },
      alpha: { command: 'shared-alpha' },
    });
    await writeRegistry(dataDir, [
      entry('serena', serenaRegistry),
      entry('alpha', alphaFingerprint),
      entry('canon-only', canonicalOnly),
    ]);

    const audit = await new McpLegacyDriftAuditService({
      dataDir,
      homeDir: home,
      appDataDir,
      settings: DEFAULT_EXTENSIONS_SETTINGS,
    }).audit();

    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    const report = audit.value;
    expect(report.generation).toBe(7);
    expect(report.sources).toEqual([
      { source: 'claude-desktop', servers: 2 },
      { source: 'cursor', servers: 3 },
    ]);
    expect(report.summary).toMatchObject({
      sources: 2,
      declaredNames: 4,
      uniqueNames: 2,
      identicalNames: 1,
      divergentNames: 1,
      canonicalMatchNames: 1,
      canonicalDivergingNames: 1,
      canonicalOnlyNames: 1,
      canonicalAbsentNames: 1,
      duplicateCanonicalNames: 0,
      legacyDuplicateNames: 2,
    });

    const byName = new Map(report.names.map((name) => [name.name, name]));
    expect(byName.get('serena')).toMatchObject({
      canonicalId: 'mcp:serena',
      classification: 'divergent',
      canonicalState: 'diverges',
      legacyDuplicate: true,
    });
    expect(byName.get('serena')?.entries.map((copy) => copy.source).sort()).toEqual([
      'claude-desktop',
      'cursor',
      'unified-mpc-registry',
    ]);
    expect(byName.get('alpha')).toMatchObject({
      classification: 'identical',
      canonicalState: 'matches',
      legacyDuplicate: true,
    });
    expect(byName.get('only-legacy')).toMatchObject({
      canonicalState: 'absent',
      legacyDuplicate: false,
    });
    expect(byName.get('canon-only')).toMatchObject({
      classification: 'unique',
      canonicalState: 'only-canonical',
      legacyDuplicate: false,
    });
  });

  it('treats parent-owned settings as canonical and flags duplicate or unverified registry entries', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-drift-audit-canonical-'));
    temporaryRoots.push(home);
    const dataDir = path.join(home, 'data');
    const sharedFingerprint = fingerprintExternalMcpValue({ command: 'shared-command' });
    const unverified = {
      kind: 'mcp_server',
      id: 'mcp:unverified',
      name: 'unverified',
      enabled: true,
      compatibilityState: 'conflict',
      conflict: true,
      variantFingerprints: ['b'.repeat(64)],
      provenance: [{ originType: 'managed', origin: 'test:managed' }],
    } satisfies CanonicalExtensionEntry;

    await writeRegistry(dataDir, [
      entry('shared', sharedFingerprint),
      entry('duplicated', 'a'.repeat(64), 'mcp:duplicated:one'),
      entry('duplicated', 'c'.repeat(64), 'mcp:duplicated:two'),
      unverified,
    ]);

    const audit = await new McpLegacyDriftAuditService({
      dataDir,
      homeDir: home,
      appDataDir: path.join(home, 'appdata'),
      settings: {
        ...DEFAULT_EXTENSIONS_SETTINGS,
        extraMcpServers: { shared: { command: 'shared-command' } },
      },
    }).audit();

    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    const byName = new Map(audit.value.names.map((name) => [name.name, name]));
    expect(byName.get('shared')).toMatchObject({
      canonicalState: 'only-canonical',
      legacyDuplicate: false,
    });
    expect(byName.get('shared')?.entries).toEqual([
      { source: 'unified-mpc-registry', isCanonical: true, enabled: true, fingerprint: sharedFingerprint },
      { source: 'unified-mpc-settings', isCanonical: true, enabled: true, fingerprint: sharedFingerprint },
    ]);
    expect(byName.get('duplicated')).toMatchObject({
      canonicalState: 'duplicate',
      legacyDuplicate: false,
    });
    expect(byName.get('unverified')).toMatchObject({
      classification: 'unverified',
      canonicalState: 'unverified',
    });
    expect(audit.value.summary).toMatchObject({
      duplicateCanonicalNames: 1,
      canonicalUnverifiedNames: 1,
      legacyDuplicateNames: 0,
    });
  });

  it('matches installer-recorded remote and explicit-type stdio fingerprints', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-drift-audit-installer-'));
    temporaryRoots.push(home);
    const dataDir = path.join(home, 'data');
    const installer = new InstallerService({ homeDir: home, dataDir });
    const remote = await installer.installServer({
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      targets: ['unified-mpc'],
    });
    expect(remote.ok).toBe(true);
    const local = await installer.installServer({
      name: 'typed',
      transport: 'stdio',
      command: 'node',
      args: ['typed.js'],
      targets: ['unified-mpc'],
    });
    expect(local.ok).toBe(true);

    const registry = JSON.parse(await readFile(canonicalExtensionRegistryPath(dataDir), 'utf8')) as {
      entries: readonly CanonicalExtensionEntry[];
    };
    const registryFingerprint = (name: string): string | undefined => registry.entries.find((entry) => entry.name === name)?.fingerprint;
    expect(registryFingerprint('remote')).toBe(fingerprintExternalMcpValue({
      url: 'https://mcp.example.com/rpc',
      type: 'http',
    }));
    expect(registryFingerprint('typed')).toBe(fingerprintExternalMcpValue({
      command: 'node',
      args: ['typed.js'],
    }));

    await writeCursorConfig(home, {
      remote: { type: 'http', url: 'https://mcp.example.com/rpc' },
      typed: { command: 'node', args: ['typed.js'], type: 'stdio' },
    });

    const audit = await new McpLegacyDriftAuditService({
      dataDir,
      homeDir: home,
      appDataDir: path.join(home, 'appdata'),
      settings: DEFAULT_EXTENSIONS_SETTINGS,
    }).audit();

    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    const byName = new Map(audit.value.names.map((name) => [name.name, name]));
    expect(byName.get('remote')).toMatchObject({
      classification: 'identical',
      canonicalState: 'matches',
      legacyDuplicate: true,
    });
    expect(byName.get('typed')).toMatchObject({
      classification: 'identical',
      canonicalState: 'matches',
      legacyDuplicate: true,
    });
  });

  it('includes Codex global and workspace configs in legacy drift detection', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unified-mpc-drift-audit-codex-'));
    temporaryRoots.push(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const sharedFingerprint = fingerprintExternalMcpValue({ command: 'node', args: ['shared.js'] });
    await writeRegistry(dataDir, [entry('shared', sharedFingerprint)]);
    const codexGlobal = path.join(home, '.codex', 'mcp.json');
    const codexWorkspace = path.join(workspace, '.codex', 'mcp.json');
    await mkdir(path.dirname(codexGlobal), { recursive: true });
    await mkdir(path.dirname(codexWorkspace), { recursive: true });
    await writeFile(codexGlobal, JSON.stringify({
      mcpServers: { shared: { command: 'node', args: ['shared.js'] } },
    }), 'utf8');
    await writeFile(codexWorkspace, JSON.stringify({
      mcp: {
        shared: { command: 'node', args: ['drifted.js'] },
        'codex-only': { command: 'node' },
      },
    }), 'utf8');

    const audit = await new McpLegacyDriftAuditService({
      dataDir,
      homeDir: home,
      appDataDir: path.join(home, 'appdata'),
      workspaceRoot: workspace,
      settings: DEFAULT_EXTENSIONS_SETTINGS,
      env: {},
    }).audit();

    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    expect(audit.value.sources).toEqual([
      { source: 'codex', servers: 1 },
      { source: 'workspace-codex', servers: 2 },
    ]);
    const byName = new Map(audit.value.names.map((name) => [name.name, name]));
    expect(byName.get('shared')).toMatchObject({
      classification: 'divergent',
      canonicalState: 'matches',
      legacyDuplicate: true,
    });
    expect(byName.get('shared')?.entries.map((copy) => copy.source)).toEqual([
      'codex',
      'unified-mpc-registry',
      'workspace-codex',
    ]);
    expect(byName.get('codex-only')).toMatchObject({
      canonicalState: 'absent',
      legacyDuplicate: false,
    });
    expect(audit.value.summary).toMatchObject({
      declaredNames: 2,
      legacyDuplicateNames: 1,
    });
  });

  it('rejects an empty data directory', async () => {
    const audit = await new McpLegacyDriftAuditService({
      dataDir: '  ',
      settings: DEFAULT_EXTENSIONS_SETTINGS,
    }).audit();
    expect(audit.ok).toBe(false);
  });
});
