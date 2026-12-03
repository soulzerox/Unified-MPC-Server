# Code Intelligence slice 33 — the structural query reaches MCP clients

Slices 30–32 gave the evidence substrate an operator surface on the CLI. This slice exposes the read
half of that substrate over MCP, so a client can ask a question about the graph that a specific ref
was indexed into.

## Relation to the tools that already answer symbol questions

`symbol_search`, `find_definition`, `find_references`, `find_implementations`, `call_hierarchy`,
`import_graph`, `dependency_graph`, `module_graph`, `type_search`, `trace_symbol` and `symbol_context`
are already advertised as READ tools. They answer from `workspaceIndex`, which is derived from the
working tree of the runtime's own workspace, in memory, with no persisted generation and no ref.

`code_query` answers a different question: what a named ref's indexed evidence says. The differences
are the substrate, not the wording:

| | `workspaceIndex` tools | `code_query` |
|---|---|---|
| Source | live working tree of this workspace | a stored generation for an explicit ref/commit |
| Persistence | rebuilt per runtime | indexed by an operator, survives restarts |
| Scope | this workspace | any repository identity the store knows |
| Pin | none; nothing can delete the index under it | read pin; a guarded delete is refused mid-read |

Selection rule, stated in the tool description: use `symbol_search`/`find_definition` for a quick
lookup in the current working tree; use `code_query` when the answer must come from a specific indexed
ref, when a `summary` of the generation is wanted, or when the read must be guarded against a
concurrent delete. `code_query` does not replace the workspace-index tools and does not read them.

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

### Report ownership

`StructuralQueryReport` is declared in `apps/cli/src/commands/code-intelligence.ts` today, and
`@unified-mpc/mcp-server` depends on neither `apps/cli` nor `@unified-mpc/code-intelligence`, so the port
cannot name it as things stand. This slice moves the shape, and the assembly that builds it from
`SymbolReport | RepoSummary`, into a new `packages/code-intelligence/src/structural-query-report.ts`,
exported from that package's barrel:

```ts
export interface StructuralSymbolLine {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
}
/** Moved too: the report's `query` field is typed by it today. */
export type StructuralQueryKind = 'symbols' | 'summary';
export interface StructuralQueryReport { … }            // unchanged shape
export function composeStructuralQueryReport(input: {
  request: StructuralQueryRequest;
  generationId: string;
  answer: SymbolReport | RepoSummary;
}): StructuralQueryReport;
```

`StructuralQueryKind` moves with the report because the existing `StructuralQueryReport.query` field is
typed by it; it stays re-exported from the CLI command module so its current importers are unchanged.

The CLI re-exports these from its command module, so existing imports, tests and doc replay are untouched,
and the CLI closure loses its private copy of the mapping. `@unified-mpc/mcp-server` gains a dependency on
`@unified-mpc/code-intelligence` for these types only: the tool calls the injected port, so
`runStructuralQuery` is imported by the composition root and never from the MCP process, where pulling the
package barrel would also evaluate `structural-extractor.ts` and its runtime `typescript` import.

### Service port

The port is a discriminated union mirroring `parseCodeQueryArgs`, so a request the CLI refuses is not
accepted by the tool:

```ts
readonly codeIntelligence?: {
  query(input: CodeQueryInput): Promise<CodeQueryOutcome>;
};

type CodeQueryInput = {
  readonly workspaceId: string;
  readonly path?: string;
  readonly ref?: string;
} & (
  | { readonly query: 'symbols'; readonly name?: string; readonly pathPrefix?: string }
  | { readonly query: 'summary' }
) & { readonly limit: number };

type CodeQueryOutcome =
  | { readonly ok: true; readonly report: StructuralQueryReport }
  /** `reason` is what the tool turns into a message; `message` is the store's own words. */
  | { readonly ok: false; readonly reason: 'no-generation' | 'error'; readonly message: string };
```

`no-generation` exists because the pin path cannot express it: `acquire` reports a missing generation and
every other acquire failure as `INVALID_INPUT`, and only the message distinguishes them, which this
design refuses to parse. The port owner — the composition root, which has the store — answers the question
with an existing store port instead: `listGenerations` for that identity is the presence probe. Absent
from the list is `no-generation`; a failure of the probe itself, of identity resolution or of `acquire`
while the generation is listed is `error`, with the store's message. Absence is therefore a fact read from
the store, not a wording match.

Optional, like `canonicalIndexStatus`: a runtime with no structural store still advertises the tool and
refuses the call with a message saying the service is unavailable. Advertising a tool that answers
"nothing found" from an absent database would be the lie this subsystem exists to avoid.

`workspaceId` is required on the port even though the tool schema makes it optional: the handler resolves
it before the call. An explicit `workspaceId` is used as given; otherwise an absolute `path` selects its
workspace, and neither usable is a refusal. `limit` is likewise resolved by the handler — the schema
default is 50, the same `DEFAULT_STRUCTURAL_QUERY_LIMIT` `code query` uses — so the port never sees an
omitted limit.

The composition root builds the port from the same `SqliteStructuralRecordStore` the CLI uses, and resolves
the repository identity from the workspace root and ref exactly as `code query` does. One identity
resolution path, not two: `resolveStructuralIdentity` moves out of `apps/cli/src/index.ts` into an exported
`apps/cli/src/runtime/structural-identity.ts`. It has to move rather than be imported, because the MCP
composition root `apps/cli/src/runtime/stdio-mcp-runtime.ts` is imported by `index.ts`, so importing the
helper from `index.ts` would be a cycle.

### Tool contract

- `permission: 'READ'`, `annotations: { readOnlyHint: true, destructiveHint: false }`. The handler
  writes no evidence and changes no generation. It does take the read pin: `runStructuralQuery` inserts a
  `structural_generation_references` row for the `code-intelligence` capability and deletes it in
  `finally`. `readOnlyHint` is claimed on that narrower basis — no durable evidence or user state changes,
  a transient reference row that is removed again — and a failed release would leave a row behind, which
  the pin port already reports rather than swallowing.
- Bounded: `limit` is an integer 1..500 defaulting to 50, the CLI's `DEFAULT_STRUCTURAL_QUERY_LIMIT`.
  The cap is the MCP response budget, matching the other MCP list tools; `MAX_QUERY_LIMIT` (2000) stays the
  store's internal ceiling. The two bounds are therefore deliberately not the same, and the difference is
  a refusal on the wire, not a different answer: `code_query` rejects 501..2000 that `code query` would
  accept, and never answers one differently. `name` and `pathPrefix` are length-capped strings; the schema
  is `.strict()` so an unknown key is refused rather than ignored.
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
| No promoted ref for the requested identity | `error` from the port, naming the ref — not an empty symbol list |
| No stored generation for the identity (`reason: 'no-generation'`) | error telling the caller to run `code index` |
| Any other store or reference failure (`reason: 'error'`) | the store's error, unchanged |

An empty `symbols` array is reserved for a generation that exists and holds no match.

### Guarantees that must be tested

1. **The read is pinned.** A query in flight holds a `capability` reference; a delete of that generation
   during the read is refused with `CONFLICT`, and succeeds after the read returns.
2. **No generation reads as an error, not as empty.** Both at the service port (`reason: 'no-generation'`)
   and at the tool boundary, and a store failure is `reason: 'error'` with the store's message.
3. **Bounds hold at the schema.** `limit` 0, 501, a float, an unknown `query` value, `summary` with a
   `name`, and an extra key are all refused before any store work.
4. **Defaults match the CLI inside the wire bound.** `ref` defaults to the promoted
   `refs/remotes/origin/main` and `limit` defaults to `DEFAULT_STRUCTURAL_QUERY_LIMIT` (50). The tool and
   `code query` take the same discriminated union and give the same answer for every request the tool
   accepts, including refusing `summary` filters and `summary` with `name`/`pathPrefix`. Requests above the
   500 wire cap are refused by the tool; that refusal is the only intentional divergence and is asserted.
5. **Catalog and safety artifacts move together.** The generated catalog, the runtime fixture, the
   advertised-count assertions, the explicit phase-name list in
   `packages/mcp-server/src/tool-runtime-contract.test.ts` and the row in
   `docs/architecture/MUTATION_SAFETY_MATRIX.md` all change in the same commit, or `verify:local` refuses
   the head.
6. **The CLI keeps its surface.** Moving the report shape into the library re-exports through the CLI
   module, so `code query` tests and `docs-examples` replay are unchanged by the move.

## Honest limits

- The tool answers only for evidence already indexed by an operator. Until an index tool exists, an agent
  that finds no generation must ask a human or run the CLI.
- `summary` is repository-wide by nature; `limit` bounds the symbol pages, not the summary counters.
- Pinning guards against this server's own delete path. A direct SQLite delete outside the guarded port is
  still stopped only by the reference-registry foreign key, which the storage docblock already states.
