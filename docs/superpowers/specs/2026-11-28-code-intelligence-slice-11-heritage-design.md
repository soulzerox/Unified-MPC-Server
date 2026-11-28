# Code intelligence slice 11: extends and implements

Status: implemented. Refs #131.

## The gap

#131 lists `implements/extends` as a structural primitive. Slices 1–10 shipped symbols,
imports, dependents, impact, calls and callees; a consumer asking "what subtypes this
interface" still had to read every record itself, and the extractor never recorded the
clause.

## What a record now carries

```ts
interface StructuralHeritage {
  readonly relation: 'extends' | 'implements';
  readonly name: string;      // final identifier of the type, as written
  readonly startLine: number;
}
```

`class A extends pkg.Base {}` records `{ relation: 'extends', name: 'Base' }`;
`interface I extends A, B {}` records two entries; a class with no clauses records `[]`.
Type arguments are not part of the relationship: `Foo<Bar>` names `Foo`, because what a
subtype relation says is that `Foo` is the supertype, and the arguments are a different
question.

`heritage` is **optional** and `STRUCTURAL_RECORD_SCHEMA_VERSION` stays 1, for the reason
slice 9 established: a bump makes every already-indexed identity both unreadable and
unreplaceable, because the store refuses a version mismatch and a second write of the same
identity. Absence means "written before heritage was recorded", and the query says so.

## `heritageOf`

```ts
heritageOf(records, { name, limit })
  -> { items: [{ path, relation, startLine, resolution: 'heuristic' }], truncated,
       unparsedPaths, unparsedTruncated, unrecordedPaths, unrecordedTruncated }
```

- `extends` and `implements` stay distinct per hit: a subclass and an interface
  implementation are different claims about a type, and collapsing them would lose that;
- exact match on the stored name, so `Base` does not match `Base2`;
- ordered by path, then line, then name; `limit` bounded 1..2000 with `truncated`;
- the same two diagnostic lists as `callersOf` — `unparsedPaths` (looked at, may be
  short) and `unrecordedPaths` (not looked at at all) — bounded by the same limit.

Every hit is `heuristic`: the extractor stores the written name, and resolving it to a
declaration needs the provenance levels #131 names but does not have yet.

## Tests

- extractor: implements and extends recorded with lines, member expressions reduced to the
  final identifier, interfaces with several clauses, a class with no clause recording `[]`;
- query: kind separation and ordering, exactness, unrecorded generation, carried
  `parseError`, diagnostic-list bounds, hit truncation, bad name and limit refused;
- capability: the token list and version pinned as literals.
