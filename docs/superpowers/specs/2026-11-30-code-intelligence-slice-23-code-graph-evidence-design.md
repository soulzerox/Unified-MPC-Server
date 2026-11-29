# Slice 23 — code-graph evidence admission (#131 line 687)

**Issue line:** “Keep CPG/code-graph extraction and semantic retrieval as separate consumers of the
same immutable source evidence; do not create competing file identity or revision graphs.”

## The problem

A code-graph producer (CPG, semantic retrieval, any graph-shaped consumer) wants to describe the
same files this subsystem already extracted. Nothing today stops such a payload from carrying its
own path identity, its own revision, or its own content claim. If those are merged, the workspace
ends up with two answers to “which bytes were at `src/a.ts`”, which is exactly what the issue
forbids.

## The decision

Admission, not merging. `admitCodeGraph({ identity, records, graph })` either binds an untrusted
graph to one stored generation and returns evidence ids, or refuses. It never repairs a payload,
never fills a gap, and never stores anything.

The output is the join key, not a copy of the graph: one `evidenceId` per node, computed by
`sourceEvidenceId` from the same identity and path that `sourceEvidenceRef` produces, so a graph
node and a structural record and a Thai-RAG hit can be compared without path guessing.

## What is checked

| rule | why |
|---|---|
| `identity` is snapshotted and validated once | a field read twice could answer differently, and the id must hash the values that were checked |
| `records` is the whole generation, bounded and non-empty | a partial map cannot tell “new file” from “file the caller left out” |
| a node path is repo-relative (`isRepoRelativePath`) | the store admitted this host's own filenames; the laxer rule is what a generation comparison uses |
| the node's fingerprint equals the generation's for that path | this is the content claim; disagreement is a competing identity graph |
| the node's path exists in the generation | a node for a file the generation does not hold is a competing file identity |
| the evidence id can be computed for the path | `sourceEvidenceId` is stricter than the record rule (no backslash, no `C:` prefix); a path it refuses is refused here too, fail-closed, instead of being silently admitted with no id |
| a declared `source_identity`, a nested `identity`, a `generation_id`, or any of the six identity field names at top level equals the handed identity | a graph that names another revision is not a consumer of this generation |
| every edge endpoint names an admitted node | an edge to an unknown node cannot be attributed to evidence |
| node ids are unique, and no two nodes claim the same path | one path, one evidence item; a second claim would make the join ambiguous |
| `edges` is present, `nodes` is non-empty | absent is “not recorded”, `[]` is “recorded, none”. A graph with no nodes is not a graph; a graph without an edge list has not stated its edges |

Caps: `MAX_GRAPH_NODES` (2 000, the same ceiling as a generation read) and `MAX_GRAPH_EDGES`
(20 000). Above either ceiling the graph is **refused**, not truncated: a truncated graph is a
wrong graph, and the caller can ask for a smaller one.

## Determinism

Nodes are returned sorted by node id, edges by `(from, to, kind)`, evidence ids sorted and
deduplicated. No locale, no map iteration order, no score.

## Honest limits

- This module does not extract a graph. It cannot say an edge is *correct*, only that both ends are
  admitted nodes of the generation.
- It does not prove the graph is complete; a missing node is not detected.
- It carries no storage and no I/O, so nothing here can repair or persist a refused graph.
- `generationId` is this build's `structuralGenerationId(identity)`. Unlike the provider handoff in
  slice 21 — where `generation_id` is the provider's own opaque namespace and is never compared —
  a graph admitted here is our consumer, so an echoed `generation_id` must be the id this identity
  produces, and is refused when it is not.

## Refusals

Untyped `input`, `graph`, `nodes` or `edges`; invalid identity; empty, above-cap, malformed or
duplicate-path `records`; a malformed nested `identity`; a `generation_id` that is not this
identity's; non-object node; non-string or duplicate node id; non-repo-relative node
path; node path absent from the generation; node fingerprint absent, malformed, or different from
the generation's; path whose evidence id cannot be computed; node path claimed twice; edge without
string endpoints or a non-empty kind; edge endpoint that names no admitted node; above-cap edges;
declared identity field that disagrees.

## Tests

Each guard is exercised by a test that fails when the guard is removed: fingerprint disagreement,
unknown path, duplicate path, duplicate node id, unknown edge endpoint, absent edges, empty nodes,
cap, competing `revision_id`, competing `source_identity`, competing nested `identity`, competing
`generation_id`, non-repo-relative path, and a path the evidence-id rule refuses.
