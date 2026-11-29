# Slice 18 — the changed set between two generations

Issue: #131 §17 item 9 (diff-aware blast radius), §16 (uncertainty is exposed, not hidden).
Parent: `docs/superpowers/specs/2026-11-29-code-intelligence-issue-131-design.md`.

## The hole this closes

`impactOf` answers "what is around these changed paths" and has since slice 8, but it takes the
paths as given. Nothing in the subsystem could say *which* paths changed between two stored
generations, so a pre-edit or review flow had to diff the working tree itself and hope its idea
of "changed" matched the evidence it was about to query.

## Contract

```text
diffStructuralGenerations(base, head, { limit }) -> StructuralChangeSet
changedPathsOf(changeSet) -> readonly string[]

StructuralChangeSet = {
  changes: { path, change: 'added' | 'removed' | 'modified' }[]   // code-unit sorted by path
  truncated: boolean
}
```

- **Compared by evidence, not by content.** A path present on both sides with the same
  fingerprint was not touched. Different fingerprint is `modified`; only on the head is `added`;
  only on the base is `removed`. Nothing is inferred from file contents, so the answer is exactly
  as trustworthy as the fingerprints it compares.
- **Both sides are required.** An omitted side is indistinguishable from an empty tree, and "no
  evidence" must never read as "everything was deleted".
- **A path appears at most once.** A duplicate path on either side means the list is not the
  generation the caller claims, so it is refused rather than resolved by picking one.
- **Fail closed on the bound.** `limit` must be an integer in `1..MAX_QUERY_LIMIT`; above the
  ceiling is refused, not clamped, because a caller that asked for more than the subsystem
  promises would silently receive a prefix.
- **Deterministic truncation.** The list is sorted before the cut, so a truncated answer is
  still the sorted prefix of the same change set.
- **Fingerprints are held to the stored form** (`sha256:<64 hex>`), so a change set cannot
  compare two things the store would refuse to write.
- **Every entry must be a comparable path.** A non-object entry and an empty path are refused,
  not skipped: a list that carries them is not a generation, and silently dropping an entry would
  understate the change.
- **The query is guarded like the sides.** A missing or non-object `query` is an
  `INVALID_INPUT` result, not a thrown `TypeError`, because the module already accepts untyped
  callers — that is why `base` and `head` are runtime-checked.

## Why this is the missing half, not a second `impactOf`

```text
stored base generation ──┐
                         ├─► diffStructuralGenerations ──► changed paths ──► impactOf
stored head generation ──┘
```

`impactOf` stays one hop, imports-only, and does not learn about generations. The diff does not
learn about impact. A caller composes them, and each answer keeps its own honesty labels
(`basis: 'imports-only'`, `truncated`, `missingPaths`).

An `added` path has no base evidence and a `removed` path has no head evidence, so passing the
full list to `impactOf` is deliberate: the paths it cannot outline come back in `missingPaths`
instead of vanishing.

## Not in this slice

- Transitive blast radius: that needs resolved edges, which the records do not have.
- Symbol-level change sets (which symbol moved inside a modified file): the record fingerprint
  answers "this file changed", and naming the symbol would need a base/head symbol comparison
  that belongs to a later slice.
- Reading either generation from storage: the store already pages records; this function takes
  the two sides a caller has.
