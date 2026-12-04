# Code Intelligence slice 45 — the `heritage` query

Status: implemented. Refs #131.

## The gap

Slice 13 recorded `extends` / `implements` clauses and the repo map counts them, but no
bounded query answered "what extends or implements `Base`". That question was reachable
only by reading the whole map, and the roadmap lists `implements/extends` beside calls
and references.

## What is exposed

`code query heritage --name <type>` and the MCP `code_query` kind `heritage` answer
`heritageOf(records, { name, limit })` through the same pinned read as every other kind.
Nothing new is extracted.

- One hit per clause, ordered by path and line, `extends` and `implements` kept apart.
- Exact on the stored name, so `Base` does not match `Base2`.
- Every hit is `heuristic`: a stored type name is not a resolved declaration.
- Bounded `limit` with `truncated`.
- Three separate short-answer states, as in `callers`:
  - `unrecordedPaths` — the generation predates heritage recording ("not looked at");
  - `unresolvedPaths` — the clause names its supertype through an expression
    (`extends mixin(Base)`), so the list may be missing a clause that exists;
  - `unparsedPaths` — the file did not parse.

The formatter prints `unrecorded heritage in …`, `unresolved heritage in …` and
`unparsed …` on their own lines, and `basis heuristic: a stored type name is not a
resolved declaration`.

## Scope

Name-scoped like `callers` and `references`: exactly `--name`; `--target`, `--file` and
`--path-prefix` are refused instead of dropped, and the MCP schema is `.strict()` so the
same misuse refuses there.

## Capability

The read runs inside `runStructuralQuery`, so the guarded delete still sees it. No schema
version bump: the record already carried `heritage` and `heritageUnresolved`, and absence
still means "written before heritage was recorded".
