export type LegacyExtensionKind = 'skill' | 'mcp';

export interface LegacyExtensionPathMatch {
  readonly kind: LegacyExtensionKind;
  readonly client: string;
  readonly root: string;
}

interface LegacyExtensionPattern {
  readonly kind: LegacyExtensionKind;
  readonly client: string;
  readonly segments?: readonly string[];
  readonly basename?: string;
}

/**
 * Client-owned active registry paths discovered by SkillCatalog/McpConfigLoader.
 * Matching is segment based so sibling directories with shared prefixes are not
 * mistaken for an extension root.
 */
const LEGACY_EXTENSION_PATTERNS: readonly LegacyExtensionPattern[] = [
  { kind: 'skill', client: 'cline', segments: ['.cline', 'skills'] },
  { kind: 'skill', client: 'opencode', segments: ['.opencode', 'skills'] },
  { kind: 'skill', client: 'opencode', segments: ['.opencode', 'skill'] },
  { kind: 'skill', client: 'opencode', segments: ['.config', 'opencode', 'skills'] },
  { kind: 'skill', client: 'opencode', segments: ['.config', 'opencode', 'skill'] },
  { kind: 'skill', client: 'codex', segments: ['.codex', 'skills'] },
  { kind: 'skill', client: 'codex', segments: ['.codex', 'plugins', 'cache'] },
  { kind: 'skill', client: 'cursor', segments: ['.cursor', 'skills'] },
  { kind: 'skill', client: 'cursor', segments: ['.cursor', 'skills-cursor'] },
  { kind: 'skill', client: 'claude', segments: ['.claude', 'skills'] },
  { kind: 'skill', client: 'agents', segments: ['.agents', 'skills'] },
  { kind: 'skill', client: 'antigravity', segments: ['.gemini', 'skills'] },
  { kind: 'skill', client: 'antigravity', segments: ['.gemini', 'config', 'skills'] },
  { kind: 'skill', client: 'antigravity', segments: ['.gemini', 'antigravity', 'builtin', 'skills'] },
  { kind: 'skill', client: 'github', segments: ['.github', 'skills'] },
  { kind: 'skill', client: 'omp', segments: ['.omp', 'skills'] },
  { kind: 'mcp', client: 'antigravity', segments: ['.gemini', 'config', 'mcp_config.json'] },
  { kind: 'mcp', client: 'antigravity', segments: ['.gemini', 'antigravity', 'mcp_config.json'] },
  { kind: 'mcp', client: 'antigravity', segments: ['.gemini', 'mcp.json'] },
  { kind: 'mcp', client: 'cline', segments: ['.cline', 'mcp.json'] },
  { kind: 'mcp', client: 'cline', basename: 'cline_mcp_settings.json' },
  { kind: 'mcp', client: 'opencode', segments: ['.opencode', 'mcp.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['.config', 'opencode', 'opencode.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['.config', 'opencode', 'opencode.jsonc'] },
  { kind: 'mcp', client: 'omp', segments: ['.omp', 'mcp.json'] },
  { kind: 'mcp', client: 'omp', segments: ['.omp', 'config.json'] },
  { kind: 'mcp', client: 'cursor', segments: ['.cursor', 'mcp.json'] },
  { kind: 'mcp', client: 'claude', segments: ['.claude', 'mcp.json'] },
  { kind: 'mcp', client: 'claude', basename: 'claude_desktop_config.json' },
  { kind: 'mcp', client: 'codex', segments: ['.codex', 'mcp.json'] },
];

export function classifyLegacyExtensionPath(inputPath: string): LegacyExtensionPathMatch | undefined {
  const normalized = inputPath.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (normalized.length === 0) return undefined;
  const segments = normalized.toLowerCase().split('/').filter(Boolean);
  if (segments.length === 0) return undefined;
  const basename = segments.at(-1) ?? '';
  for (const pattern of LEGACY_EXTENSION_PATTERNS) {
    if (pattern.basename !== undefined) {
      if (basename === pattern.basename) {
        return { kind: pattern.kind, client: pattern.client, root: pattern.basename };
      }
      continue;
    }
    const expected = pattern.segments ?? [];
    if (expected.length === 0 || expected.length > segments.length) continue;
    for (let start = 0; start <= segments.length - expected.length; start += 1) {
      if (expected.every((segment, offset) => segments[start + offset] === segment)) {
        return { kind: pattern.kind, client: pattern.client, root: expected.join('/') };
      }
    }
  }
  return undefined;
}
