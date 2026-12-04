# Code Intelligence slice 38 — callers and dependents reach the query surface

## Goal

Slice 30 exposed two whole-generation reads, `symbols` and `summary`, and left the
path/symbol-scoped queries to "the slice that needs them". `dependentsOf` and
`callersOf` were implemented and tested in `structural-query.ts` but had no
production caller, so an operator or an agent could not ask what imports a file or
where one symbol is called. This slice adds those two questions to the existing
`code query` / `code_query` surface instead of inventing new tools.

## Non-goals

- No new storage API, no new index format, no second extraction pass. Both answers
  come from the same bounded, pinned whole-generation read the other kinds use.
- No resolution of specifiers or callee names. Both answers stay `heuristic`.
- No outline/skeleton kind: `outlineOf` returns every symbol of a file unbounded, so
  exposing it needs its own bounding decision and is left for a later slice.

## Design

Two new request kinds on the closed set in `structural-query-service.ts`:

1. `{ query: 'callers', name, limit }` projects `callersOf` over the stored records.
   The answer carries `calls` (one entry per file and line), `truncated`, the usual
   `unparsedPaths`, and `unrecordedPaths` for files stored before call recording —
   absence there means "not looked at", never "not called".
2. `{ query: 'dependents', targetPath, limit }` projects `dependentsOf`. The target is
   repo-relative; every hit carries the importing path and the specifier as written.

`StructuralQueryKind` widens to four kinds, and `StructuralQueryReport` keeps its
existing flat shape: `symbols` stays empty for these kinds and the caller/dependent
answers add optional `calls` / `unrecordedPaths` / `dependents` fields. A report is
still one shape, so neither the CLI formatter nor an MCP client has to learn a second
result type.

The CLI requires exactly the scope a kind uses: `callers` needs `--name`,
`dependents` needs `--target <repo-relative path>`, and a scope a kind would ignore
(for example `--target` on `symbols`, or `--name` on `dependents`) is refused at
parse time. An absolute, `.`, `..` or empty-segment `--target` is refused because it can
never name a stored path, and an empty scope is refused too, so a bad target cannot
come back as a confident empty answer. A literal backslash or a top-level `C:`-named
file stays legal, because a POSIX filename may contain either and the store keeps such
a path verbatim. Both surfaces delegate the rule to the generation's own
`isRepoRelativePath` instead of restating it.

`codeQuerySchema` gains the same two union members, `callers` requiring `name` and
`dependents` requiring `targetPath` under the same repo-relative rule. `limit` keeps
the 1..500 bound and the default of 50. The tool stays `READ` and never indexes. Two
small honesty fixes ride along: the top-level `code query` help line names all four
kinds, and each projected call and dependent hit carries
`resolution: 'heuristic'`, so `--json` and MCP payloads say the basis in data
instead of only in prose.

## Honest limits

- A callee name is the final identifier of the written callee expression, so `a.b()` and
  `b()` store the same name and one lookup answers both; a hit is a lead, not a
  resolved declaration, and the receiver is not recorded.
- A specifier is matched without resolving extensions or path aliases, exactly as
  `dependentsOf` documents. `src/a.ts -> ./b.js` does not prove `src/b.ts`.
- Both answers are bounded, and `truncated` is printed; `unparsed`/`unrecorded` lists
  are bounded too and marked `(truncated)`.

## Tests

- Package: `runStructuralQuery` answers `callers` (including a generation that never
  recorded calls) and `dependents` from one pinned read.
- Report: both answers project into the shared report, including the unrecorded list.
- CLI: parser accepts each documented form, refuses a missing or foreign scope and an
  absolute target; the formatter prints the call sites, the `-> specifier` pairs and
  the `basis heuristic` line.
- MCP: schema accepts each kind only with its own scope, refuses mismatches, and the
  tool forwards `targetPath` unchanged.
- End to end: one indexed fixture answers `dependents` and `callers` from the stored
  generation.
