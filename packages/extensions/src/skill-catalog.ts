import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import { isSkillRootEnabled } from './allowlist.js';
import { resolveCodexHome } from './mcp-config-loader.js';
import type { ExtensionTrustTier, ExtensionsSettings, SkillContent, SkillSummary } from './types.js';

export interface SkillCatalogOptions {
  readonly homeDir?: string;
  /** Explicit Codex home. Overrides ambient `CODEX_HOME` resolution when the caller already resolved it. */
  readonly codexHome?: string;
  readonly workspaceRoot?: string;
  readonly settings: ExtensionsSettings;
  readonly bundledRoots?: readonly string[];
  /** Parent-owned canonical skill root managed by unified-mpc itself. */
  readonly managedRoot?: string;
  /** Use only the parent-owned managed root when canonical runtime authority is enabled. */
  readonly managedRootMode?: 'supplemental' | 'exclusive';
  readonly extraRoots?: readonly string[];
}

export class SkillCatalog {
  public constructor(private readonly options: SkillCatalogOptions) {}

  public async list(input: { readonly query?: string; readonly source?: string } = {}): Promise<Result<{ readonly skills: readonly SkillSummary[] }>> {
    const skills = await this.discover();
    const query = input.query === undefined ? undefined : normalizeSearchText(input.query);
    const source = input.source?.trim().toLowerCase();
    const filtered = skills.filter((skill) => source === undefined || source.length === 0 || skill.source.toLowerCase() === source);
    if (query === undefined || query.length === 0) return ok({ skills: filtered });
    return ok({ skills: rankSkillMatches(filtered, query) });
  }

  public async read(input: { readonly skillId: string; readonly relativePath?: string }): Promise<Result<SkillContent>> {
    const skills = await this.discover();
    const requestedSkillId = input.skillId.trim();
    const normalizedSkillId = requestedSkillId.startsWith('$') ? requestedSkillId.slice(1) : requestedSkillId;
    const exact = skills.find((entry) => entry.id === normalizedSkillId);
    const named = exact === undefined ? skills.filter((entry) => entry.name === normalizedSkillId) : [];
    if (named.length > 1) {
      return err(appError(
        'INVALID_INPUT',
        `Skill name is ambiguous: ${input.skillId}. Use one of: ${named.map((entry) => entry.id).join(', ')}`,
      ));
    }
    let skill = exact ?? named[0];
    if (
      skill === undefined
      && this.options.managedRootMode === 'exclusive'
      && normalizedSkillId.startsWith('bundled:agent-skills/')
    ) {
      const bundled = await this.discoverRoots(this.bundledOverlayRoots());
      skill = bundled.find((entry) => entry.id === normalizedSkillId);
    }
    if (skill === undefined) return err(appError('FILE_NOT_FOUND', `Skill not found: ${input.skillId}`));

    const relativePath = input.relativePath?.trim() || 'SKILL.md';
    if (relativePath.includes('\0') || path.isAbsolute(relativePath)) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Skill relative path must stay inside the skill folder'));
    }
    const skillDir = path.dirname(skill.skillPath);
    const resolved = path.resolve(skillDir, relativePath);
    if (!isPathInside(skillDir, resolved)) {
      return err(appError('PATH_OUTSIDE_WORKSPACE', 'Skill relative path must stay inside the skill folder'));
    }

    try {
      const canonicalSkillDir = await realpath(skillDir);
      const canonicalResolved = await realpath(resolved);
      if (!isPathInside(canonicalSkillDir, canonicalResolved)) {
        return err(appError('PATH_OUTSIDE_WORKSPACE', 'Skill relative path resolves outside the canonical skill folder'));
      }
      const content = await readFile(canonicalResolved, 'utf8');
      if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
        return err(appError('FILE_TOO_LARGE', 'Skill file exceeds 2 MiB'));
      }
      const meta = parseSkillMarkdown(content, path.basename(skillDir));
      return ok({
        id: skill.id,
        name: meta.name,
        description: meta.description,
        source: skill.source,
        trustTier: skill.trustTier,
        path: resolved,
        canonicalPath: canonicalResolved,
        content,
      });
    } catch {
      return err(appError('FILE_NOT_FOUND', `Skill file not found: ${relativePath}`));
    }
  }

  private async discover(): Promise<readonly SkillSummary[]> {
    return this.discoverRoots(this.roots());
  }

  private async discoverRoots(
    roots: readonly { readonly source: string; readonly path: string }[],
  ): Promise<readonly SkillSummary[]> {
    const skills: SkillSummary[] = [];
    for (const root of roots) {
      if (!isSkillRootEnabled(root.path, this.options.settings)) continue;
      const skillFiles = await findSkillFiles(root.path);
      for (const skillPath of skillFiles) {
        try {
          const content = await readFile(skillPath, 'utf8');
          const fallbackName = path.basename(path.dirname(skillPath));
          const meta = parseSkillMarkdown(content, fallbackName);
          const canonicalSkillPath = await safeRealpath(skillPath);
          if (canonicalSkillPath === undefined) continue;
          skills.push({
            id: `${root.source}/${meta.name}`,
            name: meta.name,
            description: meta.description,
            source: root.source,
            trustTier: trustTierForSource(root.source),
            rootPath: root.path,
            skillPath,
            canonicalSkillPath,
          });
        } catch {
          continue;
        }
      }
    }
    return dedupeByPathAndDisambiguateIds(skills);
  }

  private bundledOverlayRoots(): readonly { readonly source: string; readonly path: string }[] {
    return [...new Set((this.options.bundledRoots ?? []).map((root) => path.resolve(root)))]
      .map((root) => ({ source: 'bundled:agent-skills', path: root }));
  }

  private roots(): readonly { readonly source: string; readonly path: string }[] {
    const managedRoot = this.options.managedRoot?.trim();
    if (this.options.managedRootMode === 'exclusive') {
      return managedRoot === undefined || managedRoot.length === 0
        ? []
        : [{ source: 'unified-mpc-skills', path: path.resolve(managedRoot) }];
    }

    const home = this.options.homeDir ?? os.homedir();
    const configuredCodexHome = this.options.codexHome?.trim();
    const codexHome = configuredCodexHome === undefined || configuredCodexHome.length === 0
      ? resolveCodexHome(home, this.options.homeDir)
      : path.resolve(configuredCodexHome);
    const defaults: { readonly source: string; readonly path: string }[] = [
      // Antigravity (global)
      { source: 'antigravity-config-skills', path: path.join(home, '.gemini', 'config', 'skills') },
      { source: 'antigravity-skills', path: path.join(home, '.gemini', 'skills') },
      { source: 'antigravity-builtin-skills', path: path.join(home, '.gemini', 'antigravity', 'builtin', 'skills') },
      // Cline (global)
      { source: 'cline-skills', path: path.join(home, '.cline', 'skills') },
      // OpenCode (global)
      { source: 'opencode-config-skill', path: path.join(home, '.config', 'opencode', 'skill') },
      { source: 'opencode-config-skills', path: path.join(home, '.config', 'opencode', 'skills') },
      // Oh My Pi (global)
      { source: 'omp-skills', path: path.join(home, '.omp', 'skills') },
      // Cursor (global)
      { source: 'cursor-skills-cursor', path: path.join(home, '.cursor', 'skills-cursor') },
      { source: 'cursor-skills', path: path.join(home, '.cursor', 'skills') },
      // Claude (global)
      { source: 'claude-skills', path: path.join(home, '.claude', 'skills') },
      // Agents (global)
      { source: 'agents-skills', path: path.join(home, '.agents', 'skills') },
      // Codex (global)
      { source: 'codex-skills', path: path.join(codexHome, 'skills') },
      { source: 'codex-plugin-skills', path: path.join(codexHome, 'plugins', 'cache') },
    ];
    const workspaceRoot = this.options.workspaceRoot?.trim();
    if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
      defaults.push(
        // Antigravity (workspace)
        { source: 'workspace-antigravity-skills', path: path.join(workspaceRoot, '.gemini', 'skills') },
        // Cline (workspace)
        { source: 'workspace-cline-skills', path: path.join(workspaceRoot, '.cline', 'skills') },
        // OpenCode (workspace)
        { source: 'workspace-opencode-skills', path: path.join(workspaceRoot, '.opencode', 'skills') },
        { source: 'workspace-opencode-skill', path: path.join(workspaceRoot, '.opencode', 'skill') },
        // Oh My Pi (workspace)
        { source: 'workspace-omp-skills', path: path.join(workspaceRoot, '.omp', 'skills') },
        // Freebuff / generic workspace skills
        { source: 'workspace-root-skills', path: path.join(workspaceRoot, 'skills') },
        // Cursor, Claude, Agents, Codex, GitHub (workspace)
        { source: 'workspace-cursor-skills', path: path.join(workspaceRoot, '.cursor', 'skills') },
        { source: 'workspace-cursor-skills-cursor', path: path.join(workspaceRoot, '.cursor', 'skills-cursor') },
        { source: 'workspace-claude-skills', path: path.join(workspaceRoot, '.claude', 'skills') },
        { source: 'workspace-agents-skills', path: path.join(workspaceRoot, '.agents', 'skills') },
        { source: 'workspace-codex-skills', path: path.join(workspaceRoot, '.codex', 'skills') },
        { source: 'workspace-github-skills', path: path.join(workspaceRoot, '.github', 'skills') },
      );
    }
    for (const bundled of this.options.bundledRoots ?? []) {
      defaults.push({ source: 'bundled:agent-skills', path: path.resolve(bundled) });
    }
    if (managedRoot !== undefined && managedRoot.length > 0) {
      defaults.push({ source: 'unified-mpc-skills', path: path.resolve(managedRoot) });
    }
    for (const extra of [...(this.options.settings?.extraSkillRoots ?? []), ...(this.options.extraRoots ?? [])]) {
      defaults.push({ source: `extra:${path.basename(extra)}`, path: path.resolve(extra) });
    }
    return defaults;
  }
}

/**
 * Legacy client that owns a discovered Skill root source, mirroring the
 * default roots above. Returns undefined for managed, bundled, workspace-root
 * and `extra:` roots that are not client-owned legacy locations.
 */
const LEGACY_SKILL_SOURCE_CLIENTS: Readonly<Record<string, string>> = {
  'antigravity-config-skills': 'antigravity',
  'antigravity-skills': 'antigravity',
  'antigravity-builtin-skills': 'antigravity',
  'cline-skills': 'cline',
  'opencode-config-skill': 'opencode',
  'opencode-config-skills': 'opencode',
  'omp-skills': 'omp',
  'cursor-skills-cursor': 'cursor',
  'cursor-skills': 'cursor',
  'claude-skills': 'claude',
  'agents-skills': 'agents',
  'codex-skills': 'codex',
  'codex-plugin-skills': 'codex',
  'workspace-antigravity-skills': 'antigravity',
  'workspace-cline-skills': 'cline',
  'workspace-opencode-skills': 'opencode',
  'workspace-opencode-skill': 'opencode',
  'workspace-omp-skills': 'omp',
  'workspace-cursor-skills': 'cursor',
  'workspace-cursor-skills-cursor': 'cursor',
  'workspace-claude-skills': 'claude',
  'workspace-agents-skills': 'agents',
  'workspace-codex-skills': 'codex',
  'workspace-github-skills': 'github',
};

export function legacySkillClientForSource(source: string): string | undefined {
  return Object.hasOwn(LEGACY_SKILL_SOURCE_CLIENTS, source) ? LEGACY_SKILL_SOURCE_CLIENTS[source] : undefined;
}

export function parseSkillMarkdown(content: string, fallbackName: string): { readonly name: string; readonly description: string } {
  const frontmatter = extractFrontmatter(content);
  const name = frontmatter.name?.trim() || fallbackName;
  const description = frontmatter.description?.trim()
    || firstParagraph(frontmatter.body)
    || `Skill ${name}`;
  return { name, description };
}

function extractFrontmatter(content: string): { readonly name?: string; readonly description?: string; readonly body: string } {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) {
    return { body: content };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (match === null) return { body: content };
  const yaml = match[1] ?? '';
  const body = match[2] ?? '';
  return {
    ...parseSimpleYaml(yaml),
    body,
  };
}

function parseSimpleYaml(yaml: string): { readonly name?: string; readonly description?: string } {
  const lines = yaml.split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  let collectingDescription = false;
  const descriptionLines: string[] = [];

  for (const line of lines) {
    if (collectingDescription) {
      if (/^[A-Za-z0-9_-]+\s*:/.test(line) && !line.startsWith(' ') && !line.startsWith('\t')) {
        collectingDescription = false;
      } else {
        descriptionLines.push(line.replace(/^\s+/, ''));
        continue;
      }
    }
    const nameMatch = /^name\s*:\s*(.+)\s*$/.exec(line);
    if (nameMatch?.[1] !== undefined) {
      name = stripQuotes(nameMatch[1]);
      continue;
    }
    const descriptionMatch = /^description\s*:\s*(.*)$/.exec(line);
    if (descriptionMatch !== null) {
      const value = descriptionMatch[1]?.trim() ?? '';
      if (value === '>-' || value === '|' || value === '>' || value === '|-') {
        collectingDescription = true;
        continue;
      }
      description = stripQuotes(value);
    }
  }
  if (descriptionLines.length > 0) description = descriptionLines.join(' ').trim();
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  };
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function firstParagraph(body: string): string {
  const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const paragraph = lines.find((line) => !line.startsWith('#') && !line.startsWith('---'));
  return paragraph ?? '';
}

async function findSkillFiles(root: string): Promise<readonly string[]> {
  const results: string[] = [];
  await walkForSkills(root, results, new Set<string>());
  return results;
}

async function walkForSkills(current: string, results: string[], visited: Set<string>): Promise<void> {
  const canonical = await safeRealpath(current);
  if (canonical === undefined) return;
  const visitKey = canonical;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);

  const skillPath = path.join(current, 'SKILL.md');
  if (await isFile(skillPath)) {
    results.push(skillPath);
    return;
  }
  for (const entry of await safeReaddir(current)) {
    await walkForSkills(path.join(current, entry), results, visited);
  }
}

async function safeRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

async function safeReaddir(root: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  const [firstSegment] = relative.split(path.sep);
  return firstSegment !== '..';
}

function dedupeByPathAndDisambiguateIds(skills: readonly SkillSummary[]): readonly SkillSummary[] {
  const preferredByPath = new Map<string, SkillSummary>();
  for (const skill of skills) {
    const pathKey = normalizePathKey(skill.skillPath);
    const current = preferredByPath.get(pathKey);
    if (current === undefined || (skill.trustTier === 'bundled' && current.trustTier !== 'bundled')) {
      preferredByPath.set(pathKey, skill);
    }
  }

  const seenPaths = new Set<string>();
  const usedIds = new Set<string>();
  const result: SkillSummary[] = [];
  for (const skill of skills) {
    const pathKey = normalizePathKey(skill.skillPath);
    if (preferredByPath.get(pathKey) !== skill || seenPaths.has(pathKey)) continue;
    seenPaths.add(pathKey);

    let id = skill.id;
    if (usedIds.has(id)) {
      const relativeFolder = path.relative(skill.rootPath, path.dirname(skill.skillPath))
        .split(path.sep)
        .filter((segment) => segment.length > 0 && segment !== '..')
        .join('/');
      const pathQualifiedId = `${skill.source}/${relativeFolder || skill.name}`;
      id = pathQualifiedId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${pathQualifiedId}#${suffix}`;
        suffix += 1;
      }
    }
    usedIds.add(id);
    result.push(id === skill.id ? skill : { ...skill, id });
  }
  return result;
}

function normalizePathKey(value: string): string {
  const resolved = path.resolve(value).replaceAll('\\', '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function trustTierForSource(source: string): ExtensionTrustTier {
  if (source.startsWith('bundled:')) return 'bundled';
  if (source.startsWith('workspace-')) return 'workspace';
  if (source.startsWith('extra:')) return 'external';
  return 'user';
}

function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ');
}

/**
 * `skill_match` receives short keyword phrases and occasionally a full prompt.
 * Matching the whole query as one substring made "facebook page plan" miss a
 * skill described as "Facebook Page content plan", and discovery order meant
 * `marketing-plan` never reached the ten-row shortlist. Split the query into
 * significant words, match each word at a word boundary (with prefix matching
 * for plurals and compounds), then rank by coverage before field weight.
 */
const QUERY_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'i', 'in', 'is',
  'it', 'me', 'my', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'use', 'when', 'with',
  'you', 'your',
]);
const LATIN_WORD = /^[a-z0-9]+$/;
/**
 * A single Latin letter or digit ("c", "2") is noise, but a single character is
 * a whole word in scripts that do not separate words with spaces, so only Latin
 * tokens are dropped for being short.
 */
const MIN_LATIN_TOKEN_LENGTH = 2;

interface SkillSearchFields {
  readonly name: string;
  readonly nameWords: readonly string[];
  readonly nameCompounds: ReadonlySet<string>;
  readonly id: string;
  readonly idWords: readonly string[];
  readonly idCompounds: ReadonlySet<string>;
  readonly description: string;
  readonly descriptionWords: readonly string[];
  readonly descriptionCompounds: ReadonlySet<string>;
}

interface SkillMatchScore {
  /** Share of the query's significant words this skill covers, 0-100. */
  readonly coverage: number;
  /** Where those words matched, plus bonuses for an exact or prefix query. */
  readonly relevance: number;
}

/**
 * Whether `list()` will rank `query` by relevance instead of returning a
 * filtered catalog in discovery order. A caller that describes its own listing
 * order needs this: a non-empty string is not enough, because a query made of
 * stop words, punctuation or a single Latin character still falls back to
 * whole-string filtering.
 */
export function skillQueryIsRanked(query: string | undefined): boolean {
  if (query === undefined) return false;
  const normalized = normalizeSearchText(query);
  return normalized.length > 0 && queryTokens(normalized).length > 0;
}

function rankSkillMatches(skills: readonly SkillSummary[], query: string): readonly SkillSummary[] {
  const tokens = queryTokens(query);
  // Nothing significant to rank ("the", "!!!", "c") is not the same as no
  // match: keep the pre-ranking behaviour and filter on the whole query, so a
  // weak query returns fewer rows instead of none.
  if (tokens.length === 0) return skills.filter((skill) => wholeQueryMatches(skill, query));
  return skills
    .flatMap((skill) => {
      const score = scoreSkillMatch(skill, query, tokens);
      return score === undefined ? [] : [{ skill, score }];
    })
    .sort((left, right) => right.score.coverage - left.score.coverage
      || right.score.relevance - left.score.relevance
      || compareText(left.skill.name, right.skill.name)
      || compareText(left.skill.id, right.skill.id))
    .map((entry) => entry.skill);
}

function queryTokens(query: string): readonly string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const token of query.split(' ')) {
    if (QUERY_STOP_WORDS.has(token) || (LATIN_WORD.test(token) && token.length < MIN_LATIN_TOKEN_LENGTH)) continue;
    if (token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function scoreSkillMatch(
  skill: SkillSummary,
  query: string,
  tokens: readonly string[],
): SkillMatchScore | undefined {
  const fields = searchFields(skill);
  let matched = 0;
  let relevance = 0;
  for (const token of tokens) {
    const inName = fieldMatchesToken(fields.name, fields.nameWords, fields.nameCompounds, token);
    const inId = fieldMatchesToken(fields.id, fields.idWords, fields.idCompounds, token);
    const inDescription = fieldMatchesToken(fields.description, fields.descriptionWords, fields.descriptionCompounds, token);
    if (inName || inId || inDescription) matched += 1;
    if (inName) relevance += 30;
    if (inId) relevance += 12;
    if (inDescription) relevance += 6;
  }
  if (matched === 0) return undefined;

  if (fields.name === query) relevance += 140;
  else if (fields.name.startsWith(query)) relevance += 70;
  else if (fields.name.includes(query)) relevance += 50;
  if (fields.id.includes(query)) relevance += 20;
  if (fields.description.includes(query)) relevance += 35;
  return { coverage: Math.round((matched / tokens.length) * 100), relevance };
}

/** The pre-ranking match: the whole normalized query as one substring. */
function wholeQueryMatches(skill: SkillSummary, query: string): boolean {
  return normalizeSearchText(skill.name).includes(query)
    || normalizeSearchText(skill.id).includes(query)
    || normalizeSearchText(skill.description).includes(query);
}

function searchFields(skill: SkillSummary): SkillSearchFields {
  const name = normalizeSearchText(skill.name);
  const id = normalizeSearchText(skill.id);
  const description = normalizeSearchText(skill.description);
  return {
    name,
    nameWords: name.split(' '),
    nameCompounds: adjacentCompounds(name.split(' ')),
    id,
    idWords: id.split(' '),
    idCompounds: adjacentCompounds(id.split(' ')),
    description,
    descriptionWords: description.split(' '),
    descriptionCompounds: adjacentCompounds(description.split(' ')),
  };
}

/**
 * Joins adjacent words so "copy writing" matches the query token
 * "copywriting" and "page pilot" matches "pagepilot" without turning the whole
 * description into one string, where a partial token like "otional" would
 * match inside "promotional".
 */
function adjacentCompounds(words: readonly string[]): ReadonlySet<string> {
  const compounds = new Set<string>();
  for (let index = 0; index < words.length - 1; index += 1) {
    compounds.add(`${words[index]}${words[index + 1]}`);
  }
  return compounds;
}

function fieldMatchesToken(
  field: string,
  words: readonly string[],
  compounds: ReadonlySet<string>,
  token: string,
): boolean {
  if (!LATIN_WORD.test(token)) return field.includes(token);
  if (words.some((word) => word === token || word.startsWith(token))) return true;
  return compounds.has(token);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
