/**
 * Shared evidence dedupe (#140, shared-evidence-dedupe suite).
 *
 * `admitCodeGraph` is where the graph stops being a producer's opinion and becomes shared evidence:
 * a node is only admitted when the stored generation holds that exact path and bytes, and the join
 * key handed to other consumers is derived from the identity, not from the payload. So the metrics
 * that matter are the refusals plus the stability of that key — a graph that dedupes two files into
 * one evidence id, or admits a node the generation never recorded, must move a number.
 */

import { admitCodeGraph, sourceEvidenceId, structuralGenerationId } from '../../packages/code-intelligence/dist/index.js';

export const name = 'shared-evidence-dedupe';

const identity = {
  repository_id: 'eval-fixture',
  manifest_id: 'manifest-1',
  revision_id: 'revision-1',
  commit_sha: '0'.repeat(40),
  tree_oid: '1'.repeat(40),
  ref: 'refs/heads/main',
};

const fingerprint = (seed) => `sha256:${seed.repeat(64)}`;

const records = [
  { path: 'src/a.ts', fingerprint: fingerprint('a') },
  { path: 'src/b.ts', fingerprint: fingerprint('b') },
  { path: 'src/c.ts', fingerprint: fingerprint('c') },
];

const node = (id, path, seed) => ({ id, path, fingerprint: fingerprint(seed) });

const flag = (condition) => (condition ? 1 : 0);

/** Every identity field is joined into the evidence id; a consumer keyed on one field alone drifts. */
const identityFields = ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'];

function admitted(graph, stored = records) {
  return admitCodeGraph({ identity, records: stored, graph });
}

export async function run() {
  const accepted = admitted({
    nodes: [node('n3', 'src/c.ts', 'c'), node('n1', 'src/a.ts', 'a'), node('n2', 'src/b.ts', 'b')],
    edges: [
      { from: 'n3', to: 'n2', kind: 'imports' },
      { from: 'n1', to: 'n2', kind: 'imports' },
    ],
  });
  if (!accepted.ok) throw new Error(`admission failed: ${accepted.error.code} ${accepted.error.message}`);
  const value = accepted.value;

  // Two files with identical bytes still need two identities: the join key is per path, and a
  // consumer that collapses them loses a file. This is the dedupe rule the suite exists to pin.
  const sameBytes = admitted(
    {
      nodes: [node('n1', 'src/a.ts', 'f'), node('n2', 'src/b.ts', 'f')],
      edges: [],
    },
    [
      { path: 'src/a.ts', fingerprint: fingerprint('f') },
      { path: 'src/b.ts', fingerprint: fingerprint('f') },
    ],
  );

  const graph = (nodes, edges) => ({ nodes, edges });

  return {
    metrics: {
      nodesAdmitted: value.nodes.length,
      edgesAdmitted: value.edges.length,
      evidenceIdsDistinct: value.evidenceIds.length,
      nodesSortedByNodeId: flag(value.nodes.map((entry) => entry.nodeId).join(',') === 'n1,n2,n3'),
      edgesSortedBySource: flag(value.edges.map((entry) => entry.from).join(',') === 'n1,n3'),
      emptyEdgeListAdmitted: flag(
        admitted(graph([node('n1', 'src/a.ts', 'a')], [])).ok,
      ),
      duplicateNodeRefused: flag(!admitted(graph([node('n1', 'src/a.ts', 'a'), node('n1', 'src/b.ts', 'b')], [])).ok),
      duplicatePathRefused: flag(!admitted(graph([node('n1', 'src/a.ts', 'a'), node('n2', 'src/a.ts', 'a')], [])).ok),
      unknownPathRefused: flag(!admitted(graph([node('n1', 'src/absent.ts', 'a')], [])).ok),
      fingerprintMismatchRefused: flag(!admitted(graph([node('n1', 'src/a.ts', 'f')], [])).ok),
      danglingEdgeRefused: flag(
        !admitted(graph([node('n1', 'src/a.ts', 'a')], [{ from: 'n1', to: 'n9', kind: 'imports' }])).ok,
      ),
      missingEdgesRefused: flag(!admitted({ nodes: [node('n1', 'src/a.ts', 'a')] }).ok),
      foreignRevisionRefused: flag(
        !admitCodeGraph({
          identity,
          records,
          graph: {
            revision_id: 'revision-2',
            nodes: [node('n1', 'src/a.ts', 'a')],
            edges: [],
          },
        }).ok,
      ),
      sameBytesKeepDistinctEvidence: flag(sameBytes.ok && sameBytes.value.evidenceIds.length === 2),
      generationMatchesIdentity: flag(value.generationId === structuralGenerationId(identity)),
      evidenceIdFieldsBound: identityFields.filter((field) => {
        const base = sourceEvidenceId(identity, 'src/a.ts');
        const changed = sourceEvidenceId({ ...identity, [field]: `${identity[field]}-other` }, 'src/a.ts');
        return base.ok && changed.ok && base.value !== changed.value;
      }).length,
      evidenceIdStableForSameIdentity: flag(
        (() => {
          const first = sourceEvidenceId(identity, 'src/a.ts');
          const second = sourceEvidenceId({ ...identity }, 'src/a.ts');
          return first.ok && second.ok && first.value === second.value;
        })(),
      ),
    },
    direction: {
      nodesAdmitted: 'higher',
      edgesAdmitted: 'higher',
      evidenceIdsDistinct: 'higher',
      nodesSortedByNodeId: 'higher',
      edgesSortedBySource: 'higher',
      emptyEdgeListAdmitted: 'higher',
      duplicateNodeRefused: 'higher',
      duplicatePathRefused: 'higher',
      unknownPathRefused: 'higher',
      fingerprintMismatchRefused: 'higher',
      danglingEdgeRefused: 'higher',
      missingEdgesRefused: 'higher',
      foreignRevisionRefused: 'higher',
      sameBytesKeepDistinctEvidence: 'higher',
      generationMatchesIdentity: 'higher',
      evidenceIdFieldsBound: 'higher',
      evidenceIdStableForSameIdentity: 'higher',
    },
  };
}
