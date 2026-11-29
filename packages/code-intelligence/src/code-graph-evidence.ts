import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { copyBounded, readArrayLength, readGenerationFingerprints } from './bounded-input.js';
import { isRepoRelativePath, snapshotSourceIdentity, sourceEvidenceId } from './source-evidence.js';
import { isStructuralFingerprint, structuralGenerationId } from './structural-record-store.js';

/**
 * #131 line 687: a code graph is a **consumer** of shared source evidence, never a second identity.
 *
 * A graph producer — CPG, a semantic retriever, anything graph-shaped — describes files this
 * subsystem already extracted. If its nodes carry their own content claims, or its payload names
 * another revision, merging it would leave the workspace with two answers to "which bytes were at
 * `src/a.ts`". So this module admits or refuses; it never repairs a payload, never fills a gap and
 * never stores anything.
 *
 * What it returns is the join key, not a copy of the graph: one `evidenceId` per node, computed by
 * `sourceEvidenceId` from the same identity and path a structural record uses, so a graph node, a
 * stored record and a retrieval hit can be compared without guessing at path strings.
 *
 * Honest limits: it cannot say an edge is *correct*, only that both ends are admitted nodes of the
 * generation; it cannot prove the graph is complete; and it does no I/O.
 */
export const CODE_GRAPH_EVIDENCE_VERSION = 1;

/** The most nodes one admission accepts, matching the generation read ceiling. */
export const MAX_GRAPH_NODES = 2_000;

/** The most edges one admission accepts. Above it the graph is refused, not truncated. */
export const MAX_GRAPH_EDGES = 20_000;

/** The six identity fields a payload may echo; each one must agree with the handed identity. */
const IDENTITY_FIELDS = [
  'repository_id',
  'manifest_id',
  'revision_id',
  'commit_sha',
  'tree_oid',
  'ref',
] as const;

/** One admitted node: the graph's own name for a file, plus the evidence id that names it. */
export interface CodeGraphNodeEvidence {
  /** The graph's node id, unchanged; edges refer to it. */
  readonly nodeId: string;
  /** Repo-relative, `/`-separated. */
  readonly path: string;
  /** `sha256:<64 hex>` of the bytes, as the generation recorded them. */
  readonly fingerprint: string;
  /** `sha256:<64 hex>` over the identity and path; the join key across consumers. */
  readonly evidenceId: string;
}

/** One admitted edge: both ends name admitted nodes. */
export interface CodeGraphEdgeEvidence {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
}

export interface AdmittedCodeGraph {
  readonly version: typeof CODE_GRAPH_EVIDENCE_VERSION;
  /** `structuralGenerationId(identity)`, the generation every node was checked against. */
  readonly generationId: string;
  /** Sorted by `nodeId`, code unit. */
  readonly nodes: readonly CodeGraphNodeEvidence[];
  /** Sorted by `(from, to, kind)`, code unit. */
  readonly edges: readonly CodeGraphEdgeEvidence[];
  /** Sorted, deduplicated evidence ids of the admitted nodes. */
  readonly evidenceIds: readonly string[];
}

export interface AdmitCodeGraphInput {
  readonly identity: CanonicalSourceIdentity;
  /** The whole stored generation: one record per file, as the store wrote it. */
  readonly records: unknown;
  /** The untrusted graph payload. */
  readonly graph: unknown;
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Bind an untrusted code graph to one stored generation, or refuse it.
 *
 * Refusals are listed in the design doc; the shape of them is deliberate. A node whose path the
 * generation does not hold, or whose fingerprint disagrees, is a competing file identity, and a
 * payload that echoes another revision is a competing revision graph — both are refused rather
 * than reconciled, because there is no evidence here to decide which of the two is right.
 */
export function admitCodeGraph(input: AdmitCodeGraphInput): Result<AdmittedCodeGraph> {
  if (typeof input !== 'object' || input === null) {
    return invalid('code graph admission needs an input object');
  }
  const identity = snapshotSourceIdentity(input.identity);
  if (!identity.ok) return identity;
  const generationId = structuralGenerationId(identity.value);

  const graph = input.graph;
  if (typeof graph !== 'object' || graph === null) {
    return invalid('code graph must be an object');
  }

  const disagreement = identityDisagreement(graph, identity.value);
  if (disagreement !== undefined) return invalid(disagreement);

  const nodesValue = (graph as { readonly nodes?: unknown }).nodes;
  if (!Array.isArray(nodesValue)) return invalid('code graph must carry a nodes array');
  const nodeCount = readArrayLength(nodesValue, 'code graph nodes');
  if (!nodeCount.ok) return nodeCount;
  if (nodeCount.value === 0) {
    // A graph with no nodes is not a graph; `[]` here is a broken producer, not "recorded, none".
    return invalid('code graph nodes are empty');
  }
  if (nodeCount.value > MAX_GRAPH_NODES) {
    return invalid(`code graph admits at most ${MAX_GRAPH_NODES} nodes`);
  }

  const edgesValue = (graph as { readonly edges?: unknown }).edges;
  // Absent is "not recorded" and is refused: a graph that never states its edges cannot be
  // attributed. `[]` is "recorded, none" and is admitted.
  if (!Array.isArray(edgesValue)) return invalid('code graph must carry an edges array');
  const edgeCount = readArrayLength(edgesValue, 'code graph edges');
  if (!edgeCount.ok) return edgeCount;
  if (edgeCount.value > MAX_GRAPH_EDGES) {
    return invalid(`code graph admits at most ${MAX_GRAPH_EDGES} edges`);
  }

  const storedResult = readGenerationFingerprints(input.records, 'code graph');
  if (!storedResult.ok) return storedResult;
  const stored = storedResult.value;

  const nodes: CodeGraphNodeEvidence[] = [];
  const nodeIds = new Set<string>();
  const claimedPaths = new Set<string>();
  for (const entry of copyBounded(nodesValue, nodeCount.value)) {
    if (typeof entry !== 'object' || entry === null) {
      return invalid('code graph node must be an object');
    }
    const node = entry as { readonly id?: unknown; readonly path?: unknown; readonly fingerprint?: unknown };
    const nodeId = node.id;
    const path = node.path;
    const fingerprint = node.fingerprint;
    if (typeof nodeId !== 'string' || nodeId.length === 0) {
      return invalid('code graph node needs a non-empty string id');
    }
    if (nodeIds.has(nodeId)) {
      return invalid(`code graph names node ${JSON.stringify(nodeId)} twice`);
    }
    nodeIds.add(nodeId);
    if (!isRepoRelativePath(path)) {
      return invalid(`code graph node ${JSON.stringify(nodeId)} path is not repo-relative`);
    }
    if (claimedPaths.has(path)) {
      return invalid(`code graph nodes claim ${JSON.stringify(path)} twice`);
    }
    claimedPaths.add(path);
    if (!isStructuralFingerprint(fingerprint)) {
      return invalid(`code graph node ${JSON.stringify(nodeId)} has no sha256 fingerprint`);
    }
    const generationFingerprint = stored.get(path);
    if (generationFingerprint === undefined) {
      return invalid(`code graph node ${JSON.stringify(nodeId)} names ${JSON.stringify(path)}, which the generation does not hold`);
    }
    if (generationFingerprint !== fingerprint) {
      return invalid(`code graph node ${JSON.stringify(nodeId)} claims different bytes for ${JSON.stringify(path)}`);
    }
    const evidenceId = sourceEvidenceId(identity.value, path);
    if (!evidenceId.ok) {
      // `sourceEvidenceId` is stricter than the record rule, so a path the store accepted can
      // still be unnameable. Fail closed rather than admit a node with no join key.
      return invalid(`code graph node ${JSON.stringify(nodeId)} path ${JSON.stringify(path)} cannot be named by a source evidence id`);
    }
    nodes.push({ nodeId, path, fingerprint, evidenceId: evidenceId.value });
  }

  const edges: CodeGraphEdgeEvidence[] = [];
  for (const entry of copyBounded(edgesValue, edgeCount.value)) {
    if (typeof entry !== 'object' || entry === null) {
      return invalid('code graph edge must be an object');
    }
    const edge = entry as { readonly from?: unknown; readonly to?: unknown; readonly kind?: unknown };
    const from = edge.from;
    const to = edge.to;
    const kind = edge.kind;
    if (typeof kind !== 'string' || kind.length === 0) {
      return invalid('code graph edge needs a non-empty string kind');
    }
    if (typeof from !== 'string' || !nodeIds.has(from)) {
      return invalid(`code graph edge ${JSON.stringify(kind)} starts at a node the graph does not admit`);
    }
    if (typeof to !== 'string' || !nodeIds.has(to)) {
      return invalid(`code graph edge ${JSON.stringify(kind)} ends at a node the graph does not admit`);
    }
    edges.push({ from, to, kind });
  }

  nodes.sort((left, right) => compare(left.nodeId, right.nodeId));
  edges.sort((left, right) => compare(left.from, right.from) || compare(left.to, right.to) || compare(left.kind, right.kind));
  const evidenceIds = [...new Set(nodes.map((node) => node.evidenceId))].sort(compare);

  return ok({
    version: CODE_GRAPH_EVIDENCE_VERSION,
    generationId,
    nodes,
    edges,
    evidenceIds,
  });
}

/**
 * Why the payload names a different tree, or `undefined` when it names none or the same one.
 *
 * A graph that echoes `source_identity` must match field by field. A graph that instead carries a
 * bare identity field — `revision_id: 'other'` — is caught by the same rule, because a consumer
 * that declares another revision is not a consumer of this generation.
 */
function identityDisagreement(graph: object, identity: CanonicalSourceIdentity): string | undefined {
  const declared = (graph as { readonly source_identity?: unknown }).source_identity;
  if (declared !== undefined) {
    const snapshot = snapshotSourceIdentity(declared as CanonicalSourceIdentity);
    if (!snapshot.ok) return 'code graph source_identity is not a canonical source identity';
    for (const field of IDENTITY_FIELDS) {
      if (snapshot.value[field] !== identity[field]) {
        return `code graph source_identity names another ${field}`;
      }
    }
  }
  const declaredIdentity = (graph as { readonly identity?: unknown }).identity;
  if (declaredIdentity !== undefined) {
    const snapshot = snapshotSourceIdentity(declaredIdentity as CanonicalSourceIdentity);
    if (!snapshot.ok) return 'code graph identity is not a canonical source identity';
    for (const field of IDENTITY_FIELDS) {
      if (snapshot.value[field] !== identity[field]) {
        return `code graph identity names another ${field}`;
      }
    }
  }
  const declaredGeneration = (graph as { readonly generation_id?: unknown }).generation_id;
  if (declaredGeneration !== undefined) {
    // This is our generation id, not a provider's opaque one: a graph admitted here is our
    // consumer, so an id it echoes must be the id this identity produces.
    if (declaredGeneration !== structuralGenerationId(identity)) {
      return 'code graph names another generation_id';
    }
  }
  for (const field of IDENTITY_FIELDS) {
    const value = (graph as Record<string, unknown>)[field];
    if (value !== undefined && value !== identity[field]) {
      return `code graph names another ${field}`;
    }
  }
  return undefined;
}
