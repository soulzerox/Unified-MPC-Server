# Slice 40 — one file's stored imports through the query surface

Parent: #131. Follows slice 38 (`callers`/`dependents`) and slice 39 (path rule parity).

## The gap

`importsOf` in `packages/code-intelligence/src/structural-query.ts` returns one file's
stored imports, bounded, with `truncated` and `parseError`. Nothing called it: the
package service, the CLI and `code_query` could ask for symbols, a summary, callers and
dependents, but not "what does this file import". `dependents` answered the reverse
direction only.

The file outline primitive (`outlineOf`) stays unexposed for the same reason as before:
it returns every symbol of a file with no bound.

## Shape

One more request kind on the existing pinned read:

```ts
| { readonly query: 'imports'; readonly filePath: string; readonly limit: number }
```

- CLI: `unified-mpc code query imports --file <repo-relative path>`
- MCP: `code_query { query: "imports", filePath }`

`filePath` is held to `isRepoRelativePath`, the generation's own rule, exactly as
`dependents` is after slice 39.

## Missing record versus no imports

`importsOf` answers `undefined` when the generation holds no record for the path. That is
not "this file imports nothing": the file may be absent, skipped (binary or ignored), or
generated before it existed. The service turns it into `{ present: false }`, and the
report carries `importsPresent: false` with an empty list. The CLI prints
`no record for this path in the generation: absent, skipped, or indexed before it existed`
and never a bare empty list.

When the record exists, each import is projected with `resolution: 'heuristic'`, because a
stored specifier is not a resolved import edge — the same basis `dependents` states. A
parse failure on that file is named in `unparsedPaths`, which the report already carries.

## Bounds

`limit` keeps the 1..500 MCP bound (default 50) and the CLI 1..2000 bound. `truncated`
says the list was cut. The report shape stays the flat `StructuralQueryReport`; the new
fields are the optional `imports` list and `importsPresent`.

## Scope rules

`imports` requires `--file`/`filePath` and refuses `--name`, `--path-prefix` and
`--target`. Every other kind refuses `--file`. A missing, whitespace-only, absolute or
`.`, `..`, empty-segment path is refused at parse/schema time rather than answered with
an empty list.
