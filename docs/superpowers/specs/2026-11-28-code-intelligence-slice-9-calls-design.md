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

Skipped rather than guessed: a computed call (`a[key]()`), a call on an expression
(`f()()`, `(await f)()`) and anything that is not a `CallExpression` at all (`new Foo()` is
a `NewExpression`, a tagged template is a `TaggedTemplateExpression`). None of them has a
written callee name, and a guess would look exactly like evidence. The consequence is in
the query: a missing hit never proves a function is uncalled.

The parser recovers from syntax errors, so a file with a `parseError` can still yield call
sites. Its list is therefore *partial*, never "empty because unparsed".

Identical `(callee, line)` pairs collapse, because two `foo()` on one line is one fact
about that line and records stay comparable byte for byte. Order is source order, so the
record is deterministic for the same bytes.

## No schema bump

`calls` is **optional** on the record and `STRUCTURAL_RECORD_SCHEMA_VERSION` stays 1.

A bump was the first attempt and it was wrong: the store refuses a version mismatch *and*
refuses a second write of the same identity, so bumping would have made every
already-indexed identity both unreadable and unreplaceable — a dead end created to avoid a
lie. An absent field is not a lie as long as the reader distinguishes it, so:

- the extractor always sets `calls`;
- absence means "this generation was written before calls were recorded";
- `callersOf` reports those paths in `unrecordedPaths`, and `[]` in `items` with a
  non-empty `unrecordedPaths` is "not looked at", not "not called".

Old generations stay readable, new ones are complete, and nothing needs a migration.

## `callersOf`

```ts
callersOf(records, { name, limit }) -> { items, truncated, unparsedPaths }
```

- exact match on the stored name, so `running` is not a hit for `run`;
- one hit per file and line, ordered by path then line, labelled `resolution: 'heuristic'`
  for the same reason `dependentsOf` is;
- `limit` bounded 1..2000 like every other query, `truncated` when it cuts;
- **`unparsedPaths`** lists files whose parse failed: their call list may be partial, so a
  hit there is incomplete rather than safe. **`unrecordedPaths`** lists files from a
  generation written before calls existed: no call data at all. The two are different
  statements and are kept apart;
- both diagnostic lists are bounded by the same `limit`, with `unparsedTruncated` and
  `unrecordedTruncated` saying when they were cut, so a report cannot grow with the
  repository. That is why this returns a report rather than a bare page.

The view is `Pick<SourceStructuralRecord, 'path' | 'calls' | 'parseError'>`, narrower than
the shared `StructuralRecordView`, so a caller holding only call data can ask without
fabricating symbols or imports.

## Capability token

`code_callers` joins `CODE_INTELLIGENCE_PROVIDES`, so a host that asks the lane for what it
answers gets the new token instead of discovering it by trying. A manifest is immutable
once registered, so the lane's `version` moves 1 → 2 with the token.

## Tests

- extractor: bare and member calls recorded by final identifier, computed call skipped,
  `new Foo()` and the outer call of `f()()` absent while the inner `f` is recorded,
  duplicate `(callee, line)` collapsed, and the same bytes produce the same list twice;
- query: multiple files in path-then-line order, exactness, truncation, a parse-failed
  file still reporting the calls it has, `unrecordedPaths` distinct from `unparsedPaths`,
  diagnostic-list bounds, empty name and out-of-range limit refused;
- capability: the lane still registers with the token list it declares.
