# Code Intelligence slice 33 — the structural query reaches MCP clients

Slices 30–32 gave the evidence substrate an operator surface on the CLI. An agent talking to this
server still cannot ask a single question about symbols: it has `search_text`, which greps bytes, and
nothing that answers "where is this function defined" from the recorded graph. This slice exposes the
read half over MCP.

## Goal

One read-only MCP tool:

```text
code_query
  workspaceId?  path?  ref?  query: "symbols" | "summary"
  name?  pathPrefix?  limit?
```

It answers from a stored structural generation through `runStructuralQuery`, so the read is pinned for
its duration and a concurrent guarded delete cannot pull the evidence out from under it.

## Non-goals

- **No indexing tool.** `code index` stays on the CLI: it writes evidence and belongs to an operator
  action, not to an agent's mid-turn loop.
- **No delete tool.** Slices 26–32 built the delete and its guard; exposing a destructive capability over
  MCP needs destructive-policy review of its own. The operator surface first, again.
- **No new query kinds.** `symbols` and `summary` are what the substrate answers today. Blast radius is
  a later slice with its own contract.
- **No auto-indexing on a miss.** A missing generation is an error telling the caller to run
  `unified-mpc code index`, never a silent index that turns a read into a write.

## Design

### Service port

`McpApplicationServices` gains one optional port:

```ts
readonly codeIntelligence?: {
  query(input: {
    workspaceId: string;
    path?: string;
    ref?: string;
    request: { query: 'symbols' | 'summary'; name?: string; pathPrefix?: string; limit: number };
  }): Promise<StructuralQueryReport>;
};
```

Optional, like `canonicalIndexStatus`: a runtime with no structural store still advertises the tool and
refuses the call with a message saying the service is unavailable. Advertising a tool that answers
"nothing found" from an absent database would be the lie this subsystem exists to avoid.

The composition root builds it from the same `SqliteStructuralRecordStore` the CLI uses, and resolves
the repository identity from the workspace root and ref exactly as `code query` does — one identity
resolution path, not two.

### Tool contract

- `permission: 'READ'`, `annotations: { readOnlyHint: true, destructiveHint: false }`. The handler never
  writes: `runStructuralQuery` pins, reads and releases.
- Bounded: `limit` is an integer 1..`MAX_QUERY_LIMIT`; `name` and `pathPrefix` are length-capped strings;
  the schema is `.strict()` so an unknown key is refused rather than ignored.
- `workspaceId` is optional only for the same reason `read_file` allows it: an absolute `path` identifies
  the checkout. When neither is usable the call is refused.
- The response is the report, not a rendering: `generationId`, `query`, `symbols`, `fileCount`,
  `symbolCount`, `truncated`, `unparsedPaths`, `unparsedTruncated`, `unparsedCount`, `languages`.

Truncation is already carried by the report and must surface, not be swallowed: a full page means "more
may exist", and a caller that reads a truncated symbol list as complete makes the mistake the CLI
formatter warns about.

### Errors

| Situation | Answer |
|---|---|
| No structural service in this runtime | tool error naming the missing service |
| No promoted ref for the requested identity | error naming the ref, not an empty symbol list |
| No stored generation for the identity | error telling the caller to run `code index` |
| Reference lookup or store failure | the store's error, unchanged |

An empty `symbols` array is reserved for a generation that exists and holds no match.

### Guarantees that must be tested

1. **The read is pinned.** A query in flight holds a `capability` reference; a delete of that generation
   during the read is refused with `CONFLICT`, and succeeds after the read returns.
2. **No generation reads as an error, not as empty.** Both at the service port and at the tool boundary.
3. **Bounds hold at the schema.** `limit` 0, `MAX_QUERY_LIMIT + 1`, a float, an unknown `query` value and
   an extra key are all refused before any store work.
4. **Defaults match the CLI.** `ref` defaults to the promoted `refs/remotes/origin/main`; the tool and
   `code query` answer the same request the same way.
5. **Catalog consistency.** The generated catalog, the runtime fixture and the advertised-count
   assertions all move together, or `verify:local` refuses the head.

## Honest limits

- The tool answers only for evidence already indexed by an operator. Until an index tool exists, an agent
  that finds no generation must ask a human or run the CLI.
- `summary` is repository-wide by nature; `limit` bounds the symbol pages, not the summary counters.
- Pinning guards against this server's own delete path. A direct SQLite delete outside the guarded port is
  still stopped only by the reference-registry foreign key, which the storage docblock already states.
