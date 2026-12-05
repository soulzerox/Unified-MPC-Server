# Slice 53 — review-side structural evidence (#131 roadmap item 12)

**Issue line:** "Wire pre-edit/review flows." Slice 50 attached stored structural evidence to
`prepare_code_change`. The review half is still missing: a reviewer reading a change set can
see the paths that moved, but not the symbols that appeared or vanished inside them, the code
that calls those symbols, or the tests most likely to cover them.

## The seam already exists

The change set is not a diff parser's job here. `diffStructuralGenerations` already compares
two stored generations by path and fingerprint and returns `StructuralChangeSet`; `code_impact`
and `unified-mpc code impact` already consume it. This slice takes that change set as its input
and never reads a patch, never re-reads a tree and never re-diffs anything.

## The decision

One new module over the change set:

```ts
reviewEvidence({ base, head, changeSet, limit }): Result<ReviewEvidenceReport>
```

- `base` and `head` are the two whole stored generations the change set came from, so every
  symbol and relation is attributable to the same pair of identities the diff named.
- The report answers one question per changed path:
  - `change`: `added`, `removed` or `modified`, unchanged from the change set;
  - `symbolChanges`: symbol identities that appeared, vanished, moved, or changed their
    `exported` flag;
  - `related`: one bounded list of leads, each labelled `imports`, `calls`,
    `same-name-definition` or `likely-test`.
- `same-name-definition` is the honest version of "sibling implementation": another file in
  the head generation defines a symbol with the same name, which is a lead, not a resolved
  override or implementation.
- `likely-test` is a test-convention path (`*.test.*`, `*.spec.*`, `__tests__/`, `test/`,
  `tests/`) that imports the target, calls one of its changed symbols, or sits beside it under
  the `foo` → `foo.test` naming convention. Every hit says which of the three matched.

## Honesty

- Stored records carry names, kinds, containers, ranges and fingerprints, not bodies. A symbol
  whose identity is unchanged is reported as `moved` only when its stored range moved; this
  slice never claims a body edit it cannot see.
- Callers are exact name matches on stored call sites and stay `heuristic`, exactly as
  `callersOf` labels them.
- A generation written before call sites were recorded contributes
  `callsUnrecordedPaths`, so an empty caller list never reads as "nothing calls this".
- A `removed` path has no head record, so it reports its base symbols as removed, appears in
  `missingPaths`, and still names its still-live importers and call sites, because a file that
  still imports or calls a symbol it no longer defines is exactly what a review wants to see.
- A changed file that failed to parse keeps its `parseError` (from the head record, or the base
  record when the path was removed), so its short symbol list is visible as a short list. A
  `modified` path whose base record failed to parse also reports that base warning: the head
  symbols are complete, but the base side the change set compared against is not.

## Bounds

`limit` is the same integer 1..500 defaulting to 50 that `code_impact` uses. It bounds changed
paths, each target's symbol changes and each target's related list; every list carries its own
`truncated` flag. Relation scans also read only the visible symbol page, because every scanned
name costs two whole-generation lookups; when that page is cut, `relatedTruncated` is true so a
short lead list is never read as complete. The two generations are read whole at the store's read
ceiling, the same way `code_impact` reads them, because a caller/caller/test scan is a
whole-generation question.

## Surface

`code_review_evidence` and `unified-mpc code review --base <ref>` share
`runStructuralReview`, mirroring `runStructuralImpact`: each surface resolves its own canonical
identities, then the diff, the review module and the report cannot drift between them.

`code_impact` keeps its current shape. Impact answers "what changed and what imports it"; review
answers "which symbols changed, what calls them, which tests likely cover them". Folding the
second into the first would make one tool answer two questions with two honesty labels.

## Not in this slice

- Reviewing an uncommitted working tree: `indexStructuralWorkspace` refuses a dirty checkout,
  so a working-tree overlay generation is its own change.
- Transitive closure and ranking: every relation is one hop, like `impactOf`.
- Any new extraction, storage format or index schema.
