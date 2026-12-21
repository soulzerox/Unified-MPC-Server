import { appError, err, ok, type Result } from '@unified-mpc/domain';
import {
  CanonicalExtensionRegistry,
  type CanonicalExtensionEntry,
} from './canonical-extension-registry.js';
import { McpConfigLoader } from './mcp-config-loader.js';
import { fingerprintMcpLaunchConfig } from './mcp-session-manager.js';
import type { ExtensionsSettings } from './types.js';

/** Source name the audit assigns to the canonical MCP registry snapshot. */
const CANONICAL_SOURCE = 'unified-mpc-registry';
/** Parent-owned settings source; not a legacy client config. */
const UNIFIED_SETTINGS_SOURCE = 'unified-mpc-settings';

export type McpLegacyDriftClassification = 'unique' | 'identical' | 'divergent' | 'unverified';

export type McpLegacyDriftCanonicalState =
  | 'duplicate'
  | 'unverified'
  | 'absent'
  | 'only-canonical'
  | 'matches'
  | 'diverges';

export interface McpLegacyDriftAuditOptions {
  readonly settings: ExtensionsSettings;
  /** Unified data directory holding the canonical extension registry. */
  readonly dataDir: string;
  readonly homeDir?: string;
  readonly appDataDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface McpLegacyDriftEntry {
  readonly source: string;
  /** Unified-owned (canonical registry or explicit settings), not a legacy copy. */
  readonly isCanonical: boolean;
  readonly enabled: boolean;
  /** Absent only for a canonical registry entry that recorded no fingerprint. */
  readonly fingerprint?: string;
}

export interface McpLegacyDriftName {
  readonly name: string;
  /** Canonical identity convention: one logical MCP server is `mcp:<name>`. */
  readonly canonicalId: string;
  readonly classification: McpLegacyDriftClassification;
  readonly canonicalState: McpLegacyDriftCanonicalState;
  /** Canonical registry owns the name while a legacy client config still declares it. */
  readonly legacyDuplicate: boolean;
  readonly variantFingerprints: readonly string[];
  readonly canonicalFingerprints: readonly string[];
  readonly entries: readonly McpLegacyDriftEntry[];
}

export interface McpLegacyDriftSource {
  readonly source: string;
  readonly servers: number;
}

export interface McpLegacyDriftSummary {
  readonly sources: number;
  readonly declaredNames: number;
  readonly uniqueNames: number;
  readonly identicalNames: number;
  readonly divergentNames: number;
  readonly unverifiedNames: number;
  readonly canonicalPresentNames: number;
  readonly canonicalMatchNames: number;
  readonly canonicalDivergingNames: number;
  readonly canonicalOnlyNames: number;
  readonly canonicalAbsentNames: number;
  readonly duplicateCanonicalNames: number;
  readonly canonicalUnverifiedNames: number;
  /** Names whose canonical registry entry still has a legacy client copy (#75). */
  readonly legacyDuplicateNames: number;
}

export interface McpLegacyDriftReport {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly names: readonly McpLegacyDriftName[];
  readonly sources: readonly McpLegacyDriftSource[];
  readonly summary: McpLegacyDriftSummary;
}

interface CandidateEntry extends McpLegacyDriftEntry {
  readonly name: string;
}

interface CanonicalCopy {
  readonly name: string;
  readonly entry: CanonicalExtensionEntry;
}

/**
 * Read-only drift audit between the canonical MCP registry and every legacy
 * client config this host discovers. `McpConfigLoader` collapses duplicate
 * names during normal discovery; this audit turns that off so a bypass copy is
 * reported instead of hidden behind the winner, and it never imports, deletes
 * or rewrites a config.
 */
export class McpLegacyDriftAuditService {
  public constructor(private readonly options: McpLegacyDriftAuditOptions) {}

  public async audit(): Promise<Result<McpLegacyDriftReport>> {
    const dataDir = this.options.dataDir.trim();
    if (dataDir.length === 0) {
      return err(appError('INVALID_INPUT', 'MCP legacy drift audit requires a data directory'));
    }

    const registry = new CanonicalExtensionRegistry({ dataDir });
    const loaded = await registry.load();
    if (!loaded.ok) return err(loaded.error);

    const discovered = await new McpConfigLoader({
      settings: this.options.settings,
      dedupe: false,
      includeCodex: true,
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      ...(this.options.appDataDir === undefined ? {} : { appDataDir: this.options.appDataDir }),
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
      ...(this.options.workspaceRoot === undefined ? {} : { workspaceRoot: this.options.workspaceRoot }),
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
    }).discover();

    const grouped = new Map<string, { entries: CandidateEntry[]; canonical: CanonicalCopy[] }>();
    const sourceCounts = new Map<string, number>();
    for (const server of discovered) {
      sourceCounts.set(server.source, (sourceCounts.get(server.source) ?? 0) + 1);
      const group = grouped.get(server.name) ?? { entries: [], canonical: [] };
      group.entries.push({
        name: server.name,
        source: server.source,
        isCanonical: server.source === CANONICAL_SOURCE || server.source === UNIFIED_SETTINGS_SOURCE,
        enabled: server.enabled,
        fingerprint: fingerprintMcpLaunchConfig(server.config),
      });
      grouped.set(server.name, group);
    }

    for (const entry of loaded.value.entries) {
      if (entry.kind !== 'mcp_server') continue;
      const group = grouped.get(entry.name) ?? { entries: [], canonical: [] };
      group.canonical.push({ name: entry.name, entry });
      group.entries.push({
        name: entry.name,
        source: CANONICAL_SOURCE,
        isCanonical: true,
        enabled: entry.enabled,
        ...(entry.fingerprint === undefined ? {} : { fingerprint: entry.fingerprint }),
      });
      grouped.set(entry.name, group);
    }

    const names = [...grouped.entries()]
      .map(([name, group]) => buildNameEntry(name, group.entries, group.canonical))
      .sort((left, right) => left.name.localeCompare(right.name));
    const sources = [...sourceCounts.entries()]
      .map(([source, servers]) => ({ source, servers }))
      .sort((left, right) => left.source.localeCompare(right.source));

    return ok({
      schemaVersion: 1,
      generation: loaded.value.generation,
      names,
      sources,
      summary: summarize(names, sources.length),
    });
  }
}

function buildNameEntry(
  name: string,
  entries: readonly CandidateEntry[],
  canonical: readonly CanonicalCopy[],
): McpLegacyDriftName {
  const ordered = [...entries].sort(compareEntries);
  const registryFingerprints = uniqueStrings(canonical.map((copy) => copy.entry.fingerprint));
  const unfingerprinted = ordered.some((entry) => entry.fingerprint === undefined);
  const legacyCopies = ordered.filter((entry) => !entry.isCanonical);
  const canonicalFingerprint = canonical.length === 1 ? canonical[0]!.entry.fingerprint : undefined;
  const matchesLegacyCopy = legacyCopies.some((entry) => (
    entry.fingerprint !== undefined
    && canonicalFingerprint !== undefined
    && entry.fingerprint === canonicalFingerprint
  ));

  return {
    name,
    canonicalId: canonical[0]?.entry.id ?? `mcp:${name}`,
    classification: classifyEntry(unfingerprinted, ordered.length, uniqueStrings(ordered.map((entry) => entry.fingerprint)).length),
    canonicalState: classifyCanonical(
      canonical.length,
      canonicalFingerprint,
      legacyCopies.length,
      matchesLegacyCopy,
    ),
    legacyDuplicate: canonical.length > 0 && legacyCopies.length > 0,
    variantFingerprints: uniqueStrings(ordered.map((entry) => entry.fingerprint)),
    canonicalFingerprints: registryFingerprints,
    entries: ordered.map((entry) => ({
      source: entry.source,
      isCanonical: entry.isCanonical,
      enabled: entry.enabled,
      ...(entry.fingerprint === undefined ? {} : { fingerprint: entry.fingerprint }),
    })),
  };
}

function classifyEntry(
  unfingerprinted: boolean,
  copyCount: number,
  variantCount: number,
): McpLegacyDriftClassification {
  if (unfingerprinted) return 'unverified';
  if (copyCount <= 1) return 'unique';
  return variantCount <= 1 ? 'identical' : 'divergent';
}

function classifyCanonical(
  canonicalCount: number,
  canonicalFingerprint: string | undefined,
  legacyCopyCount: number,
  matchesLegacyCopy: boolean,
): McpLegacyDriftCanonicalState {
  if (canonicalCount > 1) return 'duplicate';
  if (canonicalCount === 0) return 'absent';
  if (canonicalFingerprint === undefined) return 'unverified';
  if (legacyCopyCount === 0) return 'only-canonical';
  return matchesLegacyCopy ? 'matches' : 'diverges';
}

function summarize(
  names: readonly McpLegacyDriftName[],
  sources: number,
): McpLegacyDriftSummary {
  const count = (predicate: (entry: McpLegacyDriftName) => boolean): number => names.filter(predicate).length;
  return {
    sources,
    declaredNames: names.length,
    uniqueNames: count((entry) => entry.classification === 'unique'),
    identicalNames: count((entry) => entry.classification === 'identical'),
    divergentNames: count((entry) => entry.classification === 'divergent'),
    unverifiedNames: count((entry) => entry.classification === 'unverified'),
    canonicalPresentNames: count((entry) => entry.entries.some((copy) => copy.source === CANONICAL_SOURCE)),
    canonicalMatchNames: count((entry) => entry.canonicalState === 'matches'),
    canonicalDivergingNames: count((entry) => entry.canonicalState === 'diverges'),
    canonicalOnlyNames: count((entry) => entry.canonicalState === 'only-canonical'),
    canonicalAbsentNames: count((entry) => entry.canonicalState === 'absent'),
    duplicateCanonicalNames: count((entry) => entry.canonicalState === 'duplicate'),
    canonicalUnverifiedNames: count((entry) => entry.canonicalState === 'unverified'),
    legacyDuplicateNames: count((entry) => entry.legacyDuplicate),
  };
}

function compareEntries(left: McpLegacyDriftEntry, right: McpLegacyDriftEntry): number {
  return [left.source, left.fingerprint ?? '', left.enabled ? '1' : '0']
    .join('\u0000')
    .localeCompare([right.source, right.fingerprint ?? '', right.enabled ? '1' : '0'].join('\u0000'));
}

function uniqueStrings(values: readonly (string | undefined)[]): readonly string[] {
  return [...new Set(values.filter((value): value is string => value !== undefined))]
    .sort((left, right) => left.localeCompare(right));
}
