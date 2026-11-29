import { describe, expect, it } from 'vitest';

import {
  admitCodeGraph,
  MAX_GRAPH_EDGES,
  MAX_GRAPH_NODES,
  type AdmittedCodeGraph,
} from './code-graph-evidence.js';
import { sourceEvidenceId } from './source-evidence.js';
import { structuralGenerationId } from './structural-record-store.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const hashA = 'c'.repeat(64);
const hashB = 'd'.repeat(64);

function records(
  entries: readonly [string, string][] = [
    ['src/a.ts', hashA],
    ['src/b.ts', hashB],
  ],
): { path: string; fingerprint: string }[] {
  return entries.map(([path, fingerprint]) => ({ path, fingerprint: `sha256:${fingerprint}` }));
}

function graph(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nodes: [
      { id: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
      { id: 'n2', path: 'src/b.ts', fingerprint: `sha256:${hashB}` },
    ],
    edges: [{ from: 'n1', to: 'n2', kind: 'imports' }],
    ...overrides,
  };
}

function admit(
  overrides: Partial<Parameters<typeof admitCodeGraph>[0]> = {},
): ReturnType<typeof admitCodeGraph> {
  return admitCodeGraph({ identity, records: records(), graph: graph(), ...overrides });
}

function value(result: ReturnType<typeof admitCodeGraph>): AdmittedCodeGraph {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function refusal(result: ReturnType<typeof admitCodeGraph>): string {
  if (result.ok) throw new Error('expected a refusal');
  expect(result.error.code).toBe('INVALID_INPUT');
  return result.error.message;
}

describe('code graph evidence admission', () => {
  it('admits a graph of files the generation holds and returns the join key', async () => {
    const admitted = value(admit());
    expect(admitted.version).toBe(1);
    expect(admitted.generationId).toBe(structuralGenerationId(identity));
    // The id is the same one a structural record and a retrieval hit compute, not a new namespace.
    const expectedA = sourceEvidenceId(identity, 'src/a.ts');
    const expectedB = sourceEvidenceId(identity, 'src/b.ts');
    if (!expectedA.ok || !expectedB.ok) throw new Error('fixture identity must produce ids');
    expect(admitted.nodes).toEqual([
      { nodeId: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashA}`, evidenceId: expectedA.value },
      { nodeId: 'n2', path: 'src/b.ts', fingerprint: `sha256:${hashB}`, evidenceId: expectedB.value },
    ]);
    expect(admitted.evidenceIds).toEqual([...admitted.evidenceIds].sort());
    expect(admitted.edges).toEqual([{ from: 'n1', to: 'n2', kind: 'imports' }]);
  });

  it('is deterministic: same payload, same answer', async () => {
    const shuffled = graph({
      nodes: [
        { id: 'n2', path: 'src/b.ts', fingerprint: `sha256:${hashB}` },
        { id: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
      ],
      edges: [],
    });
    const first = value(admit());
    const second = value(admit({ graph: shuffled }));
    expect(second.nodes).toEqual(first.nodes);
    expect(second.evidenceIds).toEqual(first.evidenceIds);
    expect(second.edges).toEqual([]);
  });

  it('refuses a node for a file the generation does not hold', async () => {
    expect(refusal(admit({ graph: graph({ nodes: [{ id: 'n1', path: 'src/gone.ts', fingerprint: `sha256:${hashA}` }] }) })))
      .toMatch(/does not hold/);
  });

  it('refuses a node that claims different bytes', async () => {
    expect(refusal(admit({ graph: graph({ nodes: [{ id: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashB}` }] }) })))
      .toMatch(/different bytes/);
  });

  it('refuses two nodes claiming one path', async () => {
    expect(refusal(admit({
      graph: graph({
        nodes: [
          { id: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
          { id: 'n2', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
        ],
      }),
    }))).toMatch(/claim .* twice/);
  });

  it('refuses a duplicate node id', async () => {
    expect(refusal(admit({
      graph: graph({
        nodes: [
          { id: 'n1', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
          { id: 'n1', path: 'src/b.ts', fingerprint: `sha256:${hashB}` },
        ],
      }),
    }))).toMatch(/names node .* twice/);
  });

  it('refuses an edge whose endpoint the graph does not admit', async () => {
    expect(refusal(admit({ graph: graph({ edges: [{ from: 'n1', to: 'n9', kind: 'imports' }] }) })))
      .toMatch(/ends at a node/);
    expect(refusal(admit({ graph: graph({ edges: [{ from: 'n9', to: 'n1', kind: 'imports' }] }) })))
      .toMatch(/starts at a node/);
  });

  it('refuses an edge without a kind', async () => {
    expect(refusal(admit({ graph: graph({ edges: [{ from: 'n1', to: 'n2', kind: '' }] }) })))
      .toMatch(/non-empty string kind/);
  });

  it('refuses an absent edge list but admits an empty one', async () => {
    expect(refusal(admit({ graph: { nodes: graph().nodes } }))).toMatch(/edges array/);
    expect(value(admit({ graph: graph({ edges: [] }) })).edges).toEqual([]);
  });

  it('refuses an empty node list', async () => {
    expect(refusal(admit({ graph: graph({ nodes: [] }) }))).toMatch(/nodes are empty/);
  });

  it('refuses a graph above either ceiling instead of truncating it', async () => {
    const manyNodes = Array.from({ length: MAX_GRAPH_NODES + 1 }, (_, index) => ({
      id: `n${index}`,
      path: 'src/a.ts',
      fingerprint: `sha256:${hashA}`,
    }));
    expect(refusal(admit({ graph: graph({ nodes: manyNodes }) }))).toMatch(/at most 2000 nodes/);
    const manyEdges = Array.from({ length: MAX_GRAPH_EDGES + 1 }, () => ({ from: 'n1', to: 'n2', kind: 'imports' }));
    expect(refusal(admit({ graph: graph({ edges: manyEdges }) }))).toMatch(/at most 20000 edges/);
  });

  it('refuses a payload that names another revision', async () => {
    expect(refusal(admit({ graph: graph({ revision_id: 'other' }) }))).toMatch(/names another revision_id/);
    expect(value(admit({ graph: graph({ revision_id: 'revision' }) })).nodes).toHaveLength(2);
  });

  it('refuses a payload whose source_identity disagrees', async () => {
    expect(refusal(admit({ graph: graph({ source_identity: { ...identity, tree_oid: 'f'.repeat(40) } }) })))
      .toMatch(/source_identity names another tree_oid/);
    expect(value(admit({ graph: graph({ source_identity: identity }) })).nodes).toHaveLength(2);
  });

  it('refuses a payload that names another generation id', async () => {
    expect(refusal(admit({ graph: graph({ generation_id: 'sha256:' + 'f'.repeat(64) }) })))
      .toMatch(/another generation_id/);
    expect(value(admit({ graph: graph({ generation_id: structuralGenerationId(identity) }) })).nodes)
      .toHaveLength(2);
  });

  it('refuses a nested identity that disagrees or is malformed', async () => {
    expect(refusal(admit({ graph: graph({ identity: { ...identity, commit_sha: 'f'.repeat(40) } }) })))
      .toMatch(/identity names another commit_sha/);
    expect(refusal(admit({ graph: graph({ identity: { repository_id: 'repo' } }) })))
      .toMatch(/identity is not a canonical source identity/);
    expect(value(admit({ graph: graph({ identity }) })).nodes).toHaveLength(2);
  });

  it('sorts evidence ids and edges, not just node ids', async () => {
    // Node ids ascend while their evidence ids do not, so insertion order cannot pass this.
    const result = value(admit({
      graph: graph({
        nodes: [
          { id: 'n1', path: 'src/b.ts', fingerprint: `sha256:${hashB}` },
          { id: 'n2', path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
        ],
        edges: [
          { from: 'n2', to: 'n1', kind: 'imports' },
          { from: 'n1', to: 'n2', kind: 'imports' },
          { from: 'n1', to: 'n2', kind: 'calls' },
        ],
      }),
    }));
    expect(result.nodes.map((node) => node.nodeId)).toEqual(['n1', 'n2']);
    expect(result.evidenceIds).toEqual([...result.evidenceIds].sort());
    expect(result.evidenceIds[0]).toBe(result.nodes[1]?.evidenceId);
    expect(result.edges).toEqual([
      { from: 'n1', to: 'n2', kind: 'calls' },
      { from: 'n1', to: 'n2', kind: 'imports' },
      { from: 'n2', to: 'n1', kind: 'imports' },
    ]);
  });

  it('refuses a missing nodes list instead of throwing on it', async () => {
    expect(refusal(admit({ graph: { edges: [] } }))).toMatch(/nodes array/);
  });

  it('refuses a malformed edge and an invalid list length', async () => {
    expect(refusal(admit({ graph: graph({ edges: [null] }) }))).toMatch(/edge must be an object/);
    for (const length of [-1, 1.5, '2']) {
      const broken = new Proxy(graph().nodes as unknown[], {
        get(target, property, receiver): unknown {
          if (property === 'length') return length;
          return Reflect.get(target, property, receiver);
        },
      });
      expect(refusal(admit({ graph: graph({ nodes: broken }) }))).toMatch(/valid length/);
    }
  });

  it('refuses a node path that is not repo-relative', async () => {
    expect(refusal(admit({ graph: graph({ nodes: [{ id: 'n1', path: '/abs/a.ts', fingerprint: `sha256:${hashA}` }] }) })))
      .toMatch(/not repo-relative/);
  });

  it('fails closed when the evidence id cannot name a path the store accepted', async () => {
    // `a\b.ts` is a legal Linux filename, so the store admitted it and the repo-relative rule
    // admits it too; the evidence id refuses it, and admitting the node without a join key would
    // be worse than refusing the graph.
    const result = admit({
      records: records([['a\\b.ts', hashA]]),
      graph: graph({ nodes: [{ id: 'n1', path: 'a\\b.ts', fingerprint: `sha256:${hashA}` }] }),
    });
    expect(refusal(result)).toMatch(/cannot be named by a source evidence id/);
  });

  it('refuses malformed nodes and records', async () => {
    expect(refusal(admit({ graph: graph({ nodes: [null] }) }))).toMatch(/node must be an object/);
    expect(refusal(admit({ graph: graph({ nodes: [{ id: '', path: 'src/a.ts', fingerprint: `sha256:${hashA}` }] }) })))
      .toMatch(/non-empty string id/);
    expect(refusal(admit({ graph: graph({ nodes: [{ id: 'n1', path: 'src/a.ts' }] }) })))
      .toMatch(/no sha256 fingerprint/);
    expect(refusal(admit({ records: [] }))).toMatch(/records are empty/);
    expect(refusal(admit({ records: 'nope' }))).toMatch(/records must be an array/);
  });

  it('refuses an untyped input or graph', async () => {
    expect(refusal(admitCodeGraph(null as unknown as Parameters<typeof admitCodeGraph>[0])))
      .toMatch(/input object/);
    expect(refusal(admit({ graph: null }))).toMatch(/graph must be an object/);
  });
});
