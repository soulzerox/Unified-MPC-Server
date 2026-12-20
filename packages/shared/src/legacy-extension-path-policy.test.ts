import { describe, expect, it } from 'vitest';
import { classifyLegacyExtensionAncestor, classifyLegacyExtensionPath } from './legacy-extension-path-policy.js';

describe('classifyLegacyExtensionPath', () => {
  it('recognizes client-managed skill roots including workspace and absolute paths', () => {
    for (const [inputPath, client] of [
      ['.cline/skills/demo/SKILL.md', 'cline'],
      ['.opencode/skills/demo/SKILL.md', 'opencode'],
      ['/home/u/.config/opencode/skill/demo/SKILL.md', 'opencode'],
      ['.codex/skills/demo/SKILL.md', 'codex'],
      ['/home/u/.cursor/skills/demo/SKILL.md', 'cursor'],
      ['.claude/skills/demo/SKILL.md', 'claude'],
      ['.agents/skills/demo/SKILL.md', 'agents'],
      ['.gemini/config/skills/demo/SKILL.md', 'antigravity'],
      ['.github/skills/demo/SKILL.md', 'github'],
      ['/home/u/.omp/skills/demo/SKILL.md', 'omp'],
      ['C:\\Users\\u\\.claude\\skills\\demo\\SKILL.md', 'claude'],
    ] as const) {
      expect(classifyLegacyExtensionPath(inputPath), inputPath).toMatchObject({ kind: 'skill', client });
    }
  });

  it('recognizes client-local MCP registry files including platform appData locations', () => {
    for (const [inputPath, client] of [
      ['.cursor/mcp.json', 'cursor'],
      ['.gemini/config/mcp_config.json', 'antigravity'],
      ['.gemini/antigravity/mcp_config.json', 'antigravity'],
      ['.cline/mcp.json', 'cline'],
      ['/home/u/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json', 'cline'],
      ['.config/opencode/opencode.jsonc', 'opencode'],
      ['/Users/u/Library/Application Support/opencode/opencode.json', 'opencode'],
      ['C:\\Users\\u\\AppData\\Roaming\\opencode\\opencode.jsonc', 'opencode'],
      ['.omp/config.json', 'omp'],
      ['.claude/mcp.json', 'claude'],
      ['/home/u/.config/Claude/claude_desktop_config.json', 'claude'],
      ['.codex/mcp.json', 'codex'],
    ] as const) {
      expect(classifyLegacyExtensionPath(inputPath), inputPath).toMatchObject({ kind: 'mcp', client });
    }
  });

  it('does not block unrelated files that share a client directory or name prefix', () => {
    for (const safe of [
      '.cline/rules/mcp-policy.md',
      '.claude/settings.json',
      '.cursor/skills-backup/demo/SKILL.md',
      '.cursor/other.json',
      'src/.claude/skills-notes.md',
      'src/my.claude/skills/demo/SKILL.md',
      'src/fixtures/claude_desktop_config.json',
      'src/fixtures/cline_mcp_settings.json',
      'src/app.ts',
    ]) {
      expect(classifyLegacyExtensionPath(safe), safe).toBeUndefined();
    }
  });

  it('recognizes strict ancestors of legacy roots for directory transfers', () => {
    expect(classifyLegacyExtensionAncestor('.claude')).toMatchObject({ kind: 'skill', client: 'claude' });
    expect(classifyLegacyExtensionAncestor('/home/u/.config/opencode')).toMatchObject({ kind: 'skill', client: 'opencode' });
    expect(classifyLegacyExtensionAncestor('.cline/rules')).toBeUndefined();
  });
});
