# Code intelligence slice 9: call sites

Status: implemented. Refs #131.

## The gap

#131 lists `calls` and `callers/callees` as structural primitives. Slices 1–8 shipped
symbols, definitions, imports, dependents, outline, repo map, impact and the bounded read;
nothing stored a call site, so "who calls this?" could only be answered from an import.

## What a record now carries

```ts
interface StructuralCall {
  readonly callee: string;   // final identifier of the callee, never empty
  readonly startLine: number;
}
```

`foo()` records `foo`; `a.b()` records `b`; `handlers[key]()` records nothing. The name is
the final identifier because that is what a caller of `callersOf` is asking about, and it
is recorded *as written*: resolving it to a declaration needs the provenance levels #131
names and does not have yet.

Two shapes are skipped rather than guessed: a computed call (`a[key]()`) and a call on an
expression (`f()()`, `(await f)()`). Both have no written name, and a guess would look
exactly like evidence. The consequence is stated in the query: a missing hit never proves
a function is uncalled.

Identical `(callee, line)` pairs collapse, because two `foo()` on one line is one fact
about that line and records stay comparable byte for byte. Order is source order, so the
record is deterministic for the same bytes.

## Schema version 2

`STRUCTURAL_RECORD_SCHEMA_VERSION` moves to 2. A version-1 generation has no `calls`
field, and reading it as `[]` would claim "this file calls nothing" — a different claim
from "this build did not look". The store already refuses a schema mismatch with a message
naming both versions, so v1 rows become an explicit refusal instead of a silent lie.
Nothing else changes: records are stored as one JSON payload, so there is no migration.

## `callersOf`

```ts
callersOf(records, { name, limit }) -> { items, truncated, unparsedPaths }
```

- exact match on the stored name, so `running` is not a hit for `run`;
- one hit per file and line, ordered by path then line, labelled `resolution: 'heuristic'`
  for the same reason `dependentsOf` is;
- `limit` bounded 1..2000 like every other query, `truncated` when it cuts;
- **`unparsedPaths`** lists files whose parse failed. They contributed no call sites, so an
  empty `items` plus a non-empty list here is "not looked at", not "not called". That
  distinction is why this query returns a report rather than a bare page.

The view is `Pick<SourceStructuralRecord, 'path' | 'calls' | 'parseError'>`, narrower than
the shared `StructuralRecordView`, so a caller holding only call data can ask without
fabricating symbols or imports.

## Capability token

`code_callers` joins `CODE_INTELLIGENCE_PROVIDES`, so a host that asks the lane for what it
answers gets the new token instead of discovering it by trying.

## Tests

- extractor: bare and member calls recorded by final identifier, computed call skipped,
  duplicate `(callee, line)` collapsed, and the same bytes produce the same list twice;
- query: multiple files in path-then-line order, exactness, truncation, `unparsedPaths`
  with a parse failure, empty name and out-of-range limit refused;
- capability: the lane still registers with the token list it declares.
