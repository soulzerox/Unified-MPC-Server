# Slice 41 — one file's bounded skeleton through the query surface

Parent: #131. Follows slice 40 (`imports`), slice 38 (`callers`/`dependents`) and slice 39
(path rule parity). Also closes the three nonblocking wording findings from the #1105 review.

## The gap

`outlineOf` in `packages/code-intelligence/src/structural-query.ts` answers one file's
language, parse failure and every symbol it stored. It has never been exposed: unlike every
other answer it is unbounded, so one large file would return an arbitrarily long list through
a surface whose whole contract is a bounded, pinned read.

`imports` (slice 40) made the file-shaped question possible for imports only. "What does this
file define" still had no bounded answer.

## Shape

One more request kind on the existing pinned read:

```ts
| { readonly query: 'skeleton'; readonly filePath: string; readonly limit: number }
```

- CLI: `unified-mpc code query skeleton --file <repo-relative path>`
- MCP: `code_query { query: "skeleton", filePath }`

`skeletonOf` is a thin bounded wrapper over `outlineOf`: it keeps the path, the language and
the parse failure, and pages the symbol list through the same `paginate` helper every other
answer uses. `outlineOf` stays unexposed because its unbounded form is the thing this kind
replaces, not a second way to ask.

## Missing record versus no symbols

`skeletonOf` answers `undefined` when the generation holds no record for the path. That is
not "this file has no symbols": the file may be absent, skipped (binary or ignored), or
generated before it existed. The service turns it into `{ present: false }`, and the report
carries `skeletonPresent: false` with an empty list. The CLI prints
`no record for this path in the generation: absent, skipped, or indexed before it existed`
and never a bare empty list.

When the record exists but its parse failed, the file names itself in `unparsedPaths` (one
file, so that list can never be capped) and its skeleton may be short. `language` is the
language the extractor recorded for that file, not a guess from the extension.

## Bounds

`limit` keeps the 1..500 MCP bound (default 50) and the CLI 1..2000 bound. `truncated` says
the symbol list was cut. The report shape stays the flat `StructuralQueryReport`; the new
fields are the optional `language` and `skeletonPresent`.

## Scope rules

`skeleton` requires `--file`/`filePath` and refuses `--name`, `--path-prefix` and `--target`.
Every other kind refuses `--file`. A missing, whitespace-only, absolute or `.`, `..`,
empty-segment path is refused at parse/schema time rather than answered with an empty list.
`filePath` is held to `isRepoRelativePath`, the generation's own rule.

## Folded-in wording fixes from #1105

- `structural-query-report.ts`: the `symbols`, `unparsedPaths` and `fileCount` comments now
  describe every kind that fills them, including `imports`.
- `structural-query-service.ts`: the header names all navigation reads, not two.
- `docs/CLI_REFERENCE.md`: the truncation bullet names the import list too.
