import os from 'node:os';
import path from 'node:path';

export type LegacyExtensionKind = 'skill' | 'mcp';

export interface LegacyExtensionPathOptions {
  /** Home directory used for the default `<home>/.codex` when no explicit CODEX_HOME applies. */
  readonly homeDir?: string;
  /** Environment used to resolve CODEX_HOME. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface LegacyExtensionPathMatch {
  readonly kind: LegacyExtensionKind;
  readonly client: string;
  readonly root: string;
}

interface LegacyExtensionPattern {
  readonly kind: LegacyExtensionKind;
  readonly client: string;
  readonly segments: readonly string[];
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
  { kind: 'mcp', client: 'cline', segments: ['saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['.opencode', 'mcp.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['.config', 'opencode', 'opencode.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['.config', 'opencode', 'opencode.jsonc'] },
  // Platform appData directories are configurable, so any opencode/opencode.json(c) pair counts.
  { kind: 'mcp', client: 'opencode', segments: ['opencode', 'opencode.json'] },
  { kind: 'mcp', client: 'opencode', segments: ['opencode', 'opencode.jsonc'] },
  { kind: 'mcp', client: 'omp', segments: ['.omp', 'mcp.json'] },
  { kind: 'mcp', client: 'omp', segments: ['.omp', 'config.json'] },
  { kind: 'mcp', client: 'cursor', segments: ['.cursor', 'mcp.json'] },
  { kind: 'mcp', client: 'claude', segments: ['.claude', 'mcp.json'] },
  { kind: 'mcp', client: 'claude', segments: ['claude', 'claude_desktop_config.json'] },
  { kind: 'mcp', client: 'codex', segments: ['.codex', 'mcp.json'] },
];

function normalizeSegments(inputPath: string): readonly string[] {
  const normalized = inputPath.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (normalized.length === 0) return [];
  return normalized.toLowerCase().split('/').filter(Boolean);
}

export function classifyLegacyExtensionPath(
  inputPath: string,
  options?: LegacyExtensionPathOptions,
): LegacyExtensionPathMatch | undefined {
  const segments = normalizeSegments(inputPath);
  if (segments.length === 0) return undefined;
  const staticMatch = matchSegments(segments, LEGACY_EXTENSION_PATTERNS);
  if (staticMatch !== undefined) return staticMatch;
  const codexHome = normalizeSegments(resolvedCodexHomeForPolicy(options));
  if (codexHome.length === 0 || !startsWithSegments(segments, codexHome)) return undefined;
  const tail = segments.slice(codexHome.length);
  if (tail[0] === 'skills') return { kind: 'skill', client: 'codex', root: [...codexHome, 'skills'].join('/') };
  if (tail[0] === 'plugins' && tail[1] === 'cache') {
    return { kind: 'skill', client: 'codex', root: [...codexHome, 'plugins', 'cache'].join('/') };
  }
  if (tail.length === 1 && tail[0] === 'mcp.json') {
    return { kind: 'mcp', client: 'codex', root: [...codexHome, 'mcp.json'].join('/') };
  }
  return undefined;
}

function matchSegments(
  segments: readonly string[],
  patterns: readonly LegacyExtensionPattern[],
): LegacyExtensionPathMatch | undefined {
  for (const pattern of patterns) {
    const expected = pattern.segments;
    if (expected.length === 0 || expected.length > segments.length) continue;
    for (let start = 0; start <= segments.length - expected.length; start += 1) {
      if (expected.every((segment, offset) => segments[start + offset] === segment)) {
        return { kind: pattern.kind, client: pattern.client, root: expected.join('/') };
      }
    }
  }
  return undefined;
}

/**
 * Matches a path that is a strict ancestor of a legacy extension path, so
 * directory moves/deletes cannot carry legacy roots across the guard.
 */
export function classifyLegacyExtensionAncestor(
  inputPath: string,
  options?: LegacyExtensionPathOptions,
): LegacyExtensionPathMatch | undefined {
  const segments = normalizeSegments(inputPath);
  if (segments.length === 0) return undefined;
  const staticMatch = matchSegmentsAncestor(segments, LEGACY_EXTENSION_PATTERNS);
  if (staticMatch !== undefined) return staticMatch;
  const codexHome = normalizeSegments(resolvedCodexHomeForPolicy(options));
  if (codexHome.length === 0 || segments.length < codexHome.length || !startsWithSegments(segments, codexHome)) {
    return undefined;
  }
  const tail = segments.slice(codexHome.length);
  if (tail.length === 0) return { kind: 'skill', client: 'codex', root: codexHome.join('/') };
  if (tail.length === 1 && tail[0] === 'plugins') {
    return { kind: 'skill', client: 'codex', root: [...codexHome, 'plugins'].join('/') };
  }
  return undefined;
}

function matchSegmentsAncestor(
  segments: readonly string[],
  patterns: readonly LegacyExtensionPattern[],
): LegacyExtensionPathMatch | undefined {
  for (const pattern of patterns) {
    const expected = pattern.segments;
    const maxPrefix = Math.min(segments.length, expected.length - 1);
    for (let prefixLength = maxPrefix; prefixLength >= 1; prefixLength -= 1) {
      const prefix = expected.slice(0, prefixLength);
      const trailing = segments.slice(-prefixLength);
      if (prefix.every((segment, offset) => trailing[offset] === segment)) {
        return { kind: pattern.kind, client: pattern.client, root: prefix.join('/') };
      }
    }
  }
  return undefined;
}

function resolvedCodexHomeForPolicy(options?: LegacyExtensionPathOptions): string {
  const env = options?.env ?? process.env;
  const configured = options?.homeDir === undefined ? env.CODEX_HOME?.trim() : undefined;
  if (configured !== undefined && configured.length > 0) return path.resolve(configured);
  return path.join(options?.homeDir ?? os.homedir(), '.codex');
}

function startsWithSegments(segments: readonly string[], prefix: readonly string[]): boolean {
  return segments.length >= prefix.length && prefix.every((segment, index) => segments[index] === segment);
}
