# Code Intelligence slice 44 — the `references` query

Status: implemented. Refs #131.

## The gap

`referencesOf` has existed since slice 13 and the repo map counts references per file,
but no query answered "which files mention `X`". The bounded query surface carried
symbols, summary, callers, dependents, imports, callees and skeleton, so a reviewer had
to index and read the whole map to answer a question the store could already answer.

## What is exposed

`code query references --name <identifier>` and the MCP `code_query` kind `references`
answer `referencesOf(records, { name, limit })` through the same pin as every other kind.
Nothing new is extracted: this is a reader over evidence slice 13 already records.

- One hit per file, at the first line that mentions the name, ordered by path.
- Exact on the stored name, so `Base` does not match `Base2`.
- Every hit is `heuristic`: shadowing is not resolved, so the answer is a lead.
- `limit` is bounded 1..2000 with `truncated`.
- `unparsedPaths` (looked at, did not parse) and `unrecordedPaths` (generation predates
  reference recording) are kept apart, as in `callers`. A generation that predates
  reference recording names itself on an `unrecorded references in …` line, which means
  "not looked at", never "not mentioned".

## Why this shape

`references` is name-scoped like `callers`, so it reuses that scope rule rather than
inventing one: exactly `--name`, and `--target`, `--file` or `--path-prefix` are refused
instead of dropped. The report gains one `references` list beside `calls` and
`dependents`, so both surfaces keep one report shape and one projection.

## Capability

The read runs inside `runStructuralQuery`, so the guarded delete still sees it and the
reference registry answers `true`. No schema version bump: the record already carried
`references`, and absence still means "written before references were recorded".
