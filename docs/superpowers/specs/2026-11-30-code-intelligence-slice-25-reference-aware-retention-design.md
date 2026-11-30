# Slice 25 — reference-aware retention planning (#131 acceptance criterion)

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

## The problem

`planStructuralGenerationRetention` answers “which generations is this rule willing to drop”, but
it cannot tell a generation nothing reads from one a Project or Goal is still pinning. A plan that
reports a live generation as a candidate is the first half of deleting evidence someone is reading.

The store still has no delete method, and this slice does not add one. What it adds is the missing
answer: a candidate is only a *drop candidate* when nothing claims it.

## The decision

The plan takes a reference source and splits the candidates.

```ts
export interface StructuralReferenceSource {
  /** True when a Project, Goal, or consumer still holds this generation. */
  isReferenced(generationId: string): Promise<Result<boolean>>;
}
```

`StructuralRetentionPlan` keeps `keep` and `truncated`, and replaces `candidates` with:

- `droppable` — past the keep window and not referenced: a future delete may remove these;
- `blocked` — past the keep window and referenced: they stay, whatever the recency rule says.

Referenced generations *inside* the keep window are simply kept; the plan does not report them,
because they were never candidates.

## Refusals

| case | verdict | why |
|---|---|---|
| `references` missing, or not an object with a function `isReferenced` | `INVALID_INPUT` | a plan that cannot ask the reference question is not reference-aware; answering “nothing referenced” would be the dangerous default |
| the source returns an error | the error, unchanged | a failed reference read is not “unreferenced”; fail closed |
| the source answers something that is not a boolean | `INVALID_INPUT` | the answer is evidence, so it must be a closed set, not a truthy value |

The reference question is asked **only for generations past the keep window**, one call per
candidate, so a plan over a large repository does not ask about generations it is keeping anyway.

## Honest limits

- The source is a caller-supplied port. A caller that answers `false` for everything gets an empty
  `blocked` list, and nothing in this module can tell that apart from a genuinely unreferenced
  repository. The guard is only as good as the source wired in.
- There is still no delete. `droppable` is a permission to consider deletion, not deletion. The
  port keeps its `ponytail:` note until a slice adds a delete that re-asks the reference question
  at delete time rather than trusting a stale plan.
- The reference question is per generation and sequential: a plan over `n` candidates makes `n`
  round trips. Batching waits until a store-backed reference index exists, because the port would
  otherwise have to guess a batch size.

## Tests

Each guard fails when removed: a referenced candidate lands in `blocked` and an unreferenced one in
`droppable`; a missing source is refused; a source that errors refuses the plan with that error; a
non-boolean answer is refused; the source is asked only about candidates past the keep window, and
exactly once per candidate.
