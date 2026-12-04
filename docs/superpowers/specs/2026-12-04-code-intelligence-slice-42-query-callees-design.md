# Slice 42 — one file's stored calls through the query surface

Parent: #131. Follows slice 41 (`skeleton`), slice 40 (`imports`) and slice 38
(`callers`/`dependents`). Also closes the one nonblocking test finding from the #1106 review.

## The gap

`calleesOf` in `packages/code-intelligence/src/structural-query.ts` answers one file's stored
call sites, bounded, with `callsRecorded` and `parseError`. It is the other half of
`callersOf`, and nothing called it: the query surface could ask who calls a name, but not
what a file calls.

## Shape

One more request kind on the existing pinned read:

```ts
| { readonly query: 'callees'; readonly filePath: string; readonly limit: number }
```

- CLI: `unified-mpc code query callees --file <repo-relative path>`
- MCP: `code_query { query: "callees", filePath }`

`filePath` is held to `isRepoRelativePath`, the generation's own rule.

## Three empty answers

The empty list is ambiguous unless each reason is named, so the answer keeps all three:

- **No record** for the path: `calleesOf` answers `undefined`, the service turns it into
  `{ present: false }`, and the report carries `calleesPresent: false`. The CLI prints
  `no record for this path in the generation: absent, skipped, or indexed before it existed`.
- **Stored before call recording**: `callsRecorded: false`, because the generation never
  looked. The CLI prints `calls were not recorded in this generation: absence is "not
  looked at", not "not called"`.
- **A file that genuinely calls nothing**: `callsRecorded: true` with an empty list and no
  extra line.

Each hit is `{ path, callee, startLine, resolution: 'heuristic' }`: a stored callee name is
a lead, not a resolved declaration. A parse failure on that file is named in `unparsedPaths`,
which cannot be capped because the answer is one file.

## Bounds

`limit` keeps the 1..500 MCP bound (default 50) and the CLI 1..2000 bound. `truncated` says
the list was cut. The report shape stays the flat `StructuralQueryReport`; the new fields are
`callees`, `callsRecorded` and `calleesPresent`.

## Scope rules

`callees` requires `--file`/`filePath` and refuses `--name`, `--path-prefix` and `--target`.
Every other kind refuses `--file`.

## Folded-in test finding from #1106

The skeleton tests pinned absence and a parse failure but never the third state: a record
that parsed cleanly and defines nothing (`skeletonPresent: true`, `symbols: []`,
`unparsedPaths: []`). That state is now asserted at the report and CLI layers, so the flag
that separates "has no symbols" from absence cannot regress silently.
