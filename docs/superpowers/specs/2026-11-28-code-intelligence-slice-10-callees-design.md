# Code intelligence slice 10: callees, the other half of callers

Status: implemented. Refs #131.

## The gap

Slice 9 answered "who calls this name" (`callersOf`). #131 names `callers/callees` as one
primitive, and the walk that produced the data already answers the other direction: what
does *this file* call. Without it a consumer asking "what does this diff touch" has to
filter every record itself.

## `calleesOf`

```ts
calleesOf(records, { path, limit })
  -> { path, items: [{ callee, startLine }], truncated, callsRecorded }
  | undefined
```

Four statements, each distinguishable:

| outcome | meaning |
|---|---|
| `undefined` | the generation does not carry that path |
| `callsRecorded: false` | the path is there, but the generation predates call recording |
| `items: []`, `callsRecorded: true` | looked at, the file calls nothing |
| `items` non-empty | those call sites |
| `parseError` present | the file could not be parsed, so the list may be short |

Items are ordered by line then callee name in code-unit order, `limit` is bounded
1..2000 like every other query, and `truncated` says when it cut. No `heuristic` label
here: the record holds the call site itself, so this is what the extractor saw, not a
match against an unresolved specifier.

`parseError` is carried for the same reason `callersOf` lists unparsed files: the parser
recovers, so a broken file can still yield call sites, and a caller must not read that
list as complete. `callsRecorded: true` plus no `parseError` is the only shape that
claims completeness.

## Capability token

`code_callees` joins the token list beside `code_callers`, and the lane moves to
`version: 3` — a manifest is immutable once registered, so a token list change is a
version bump. The capability test now pins the whole list and the version as literals:
re-deriving them from the source made the immutable contract untested.

## Tests

- six cases for `calleesOf`: ordering, unknown path, a looked-at file that calls nothing,
  unrecorded generation, a carried `parseError`, truncation, plus empty path and
  out-of-range limit refused;
- one case pinning the provides list and the manifest version.
