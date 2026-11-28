# Code intelligence slice 13: identifier references

Status: implemented. Refs #131.

## The gap

#131 lists `references` beside calls and `implements/extends`. Calls answered "who calls this
name"; heritage answered "what subtypes this type". Nothing answered the plain question
"does this file mention `X`", which is what a reviewer asks before deciding whether a change
can reach a file at all.

## What a record now carries

```ts
interface StructuralReference {
  readonly name: string;      // identifier text, as written
  readonly startLine: number; // first use in the file
}
```

One entry per **distinct** name, at its first line. The question is "does the file mention
it", not "how many times", and repeating a name for every occurrence would multiply the
record without answering anything else. Call sites keep their own lines in `calls`.

A *use* is a name the file reads: an expression, a type annotation, a JSX tag. Not a use:

| skipped | why |
|---|---|
| the declared name (`const x`, `class X`, a parameter) | it introduces a name, it does not read one |
| `a.b`'s `b`, `import { a as b }`'s specifiers | a member name and a local binding are not free names |
| an object key (`{ key: value }`) | the key is not a read of `key` |
| labels, `x is T`'s parameter name | not names being used |
| `import.meta`'s `meta`, `new.target`'s `target` | keywords that happen to have a name shape |
| both halves of `<ns:Tag>` / `<a ns:attr>` | the namespace is syntax, not a name |
| `export * as ns from './x'`'s `ns` | a re-export binding, like an export specifier |

Shorthand `{ x }` **is** a use — it reads `x`, and so is the expression inside a JSX tag.

**Barrel blind spot.** `export { Base } from './base.js'` forwards a name: the specifier is
skipped, and `export * as ns from './base.js'` is skipped entirely, so a file that only
re-exports records `references: []` even though it mentions `Base`. The module edge is still
visible in `imports`, so `dependentsOf('./base.js')` finds the barrel; only `referencesOf`
cannot see through it. Resolving this needs a re-export edge, which belongs with the
provenance work #131 names, not with a list of identifier uses.

`references` is optional and `STRUCTURAL_RECORD_SCHEMA_VERSION` stays 1, for the reason
slices 9 and 11 established: a bump makes every already-indexed identity both unreadable and
unreplaceable, because the store refuses a version mismatch and a second write of the same
identity. Absence means "written before references were recorded".

## `referencesOf`

```ts
referencesOf(records, { name, limit })
  -> { items: [{ path, startLine, resolution: 'heuristic' }], truncated,
       unparsedPaths, unparsedTruncated, unrecordedPaths, unrecordedTruncated }
```

- one hit per file, ordered by path; exact on the stored name, so `Base` does not match
  `Base2`; `limit` bounded 1..2000 with `truncated`;
- `unparsedPaths` (looked at, file did not parse) and `unrecordedPaths` (no reference data
  at all) are kept apart, as in `callersOf` and `heritageOf`;
- every hit is `heuristic`: shadowing is not resolved, so a local `X` and an imported `X`
  both record `X`, and a hit is a lead rather than proof of which declaration was meant.

The repo map's per-file entry gained `references`, beside `calls` and `heritage`, so a
count for every recorded list is available from the same answer.

## Capability

`code_references` joins the token list and the lane moves to `version: 5`, because a
registered manifest is immutable. The capability test pins the whole list and the version as
literals.

## Tests

- extractor: a file mixing imports, declarations, a heritage clause, member access, an
  object key, shorthand, a type annotation and a parameter use — exactly the nine expected
  names at their first lines; a file with no name use records `[]`; labels, a type-predicate
  parameter and `import.meta` are skipped; a JSX namespace is skipped while its expression
  is kept;
- query: one hit per file in path order and exactness, unrecorded vs empty, carried
  `parseError`, truncation, bad name and out-of-range limit refused;
- capability: pinned token list and version.
