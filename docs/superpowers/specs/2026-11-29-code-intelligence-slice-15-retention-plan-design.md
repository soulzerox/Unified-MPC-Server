# Code Intelligence slice 15 — plan retention, do not delete

Status: implemented as `StructuralRecordStore.listGenerations` plus
`planStructuralGenerationRetention`.

> Superseded in part by slice 25
> (`2026-11-30-code-intelligence-slice-25-reference-aware-retention-design.md`): the plan now
> takes a required `StructuralReferenceSource` and reports `droppable`/`blocked` instead of
> `candidates`. The rest of this record still describes why deletion is unimplemented.
Issue: #131 §13 (reference-aware cleanup).

## The problem

A generation is written once per identity, an identity is one commit, and the port has no
delete method — deliberately, because deleting evidence a Project or Goal may still be
reading is the dangerous half. The consequence is that storage grows by one generation per
commit that was ever indexed, forever, with no way to even ask which ones are stale.

## The decision

Answer the *question* before building the *capability*.

```text
planStructuralGenerationRetention({ store, repositoryId, keep, limit? })
  -> { repositoryId, keep: [...], candidates: [...], truncated }
```

Nothing is deleted. There is still no delete method on the port, and this slice does not add
one. What it adds is a bounded, deterministic statement of what a recency rule would drop,
which a human can review before any code can act on it.

**Recency is `writtenAt`, not commit age.** A caller that checks out an old commit today owns
the freshest generation for it; ordering by commit date would put that evidence first in line
for deletion while it is being read.

**A full page is not a complete answer.** When the store returns exactly `limit` rows,
`truncated` is `true` and `candidates` is a prefix, not the whole set. That flag means *may be
more*, not *there are more*: a repository holding exactly `limit` generations reports `true`
too, because the page cannot tell the last one from one more, and guessing would let a plan
claim a completeness it never saw. The default `limit` is `keep`, which means the default plan
names *nothing* to delete and says so — a caller has to ask for a wider page to see candidates.

That page cannot grow without bound: `limit` defaults to `keep` (bounded by
`MAX_RETENTION_KEEP`, 1 000) and the store *refuses* a `limit` above `MAX_READ_LIMIT` (2 000)
rather than clamping it, and generations have no cursor yet. So a plan inspects at most 2 000
generations and `candidates` is `page.slice(keep)` — at most `limit - keep` of them, which is
1 999 when `keep` is 1. A repository with more indexed commits therefore reports `truncated`
on every plan without ever naming every candidate. That is a stated ceiling rather than a
silent one; keyset paging over generations is a later slice.

## Contract

```text
ListStructuralGenerationsInput { repositoryId, limit }        // limit bounded 1..2000
  -> StructuralGeneration[]  ordered written_at DESC, generation_id DESC

PlanStructuralGenerationRetentionInput { store, repositoryId, keep, limit? }
  keep:  integer 1..MAX_RETENTION_KEEP (1000)
  limit: integer >= keep, defaults to keep, refused above MAX_READ_LIMIT (2000)
  -> { keep: page[0..keep), candidates: page[keep..], truncated: page.length === limit }
```

Refusals, all `INVALID_INPUT`:

- empty `repositoryId`;
- `keep` not an integer, `0`, negative, or above `MAX_RETENTION_KEEP` (1 000);
- `limit` not an integer, or smaller than `keep` — a page that cannot even name what it keeps
  is refused rather than answered with a plan that keeps fewer generations than asked for;
- a stored row whose `schema_version` this build cannot read: refused, not skipped. A
  retention plan that silently skipped an unreadable generation would leave it in storage
  forever while reporting that it had counted everything.

## Non-goals and known edges

- **No deletion.** The port still exposes no delete method; `ON DELETE CASCADE` remains
  unused. This slice only produces a list.
- **No reference graph *in this slice*.** Slice 25 (`2026-11-30-code-intelligence-slice-25-reference-aware-retention-design.md`)
  adds a required `StructuralReferenceSource` and splits the candidates into `droppable` and
  `blocked`; the input and output described above are the slice-15 shape and no longer match
  the code. Deletion is still unimplemented, so a caller must not treat `droppable` as "safe to
  delete" either — it is permission to consider it.
- **No scheduling.** Nothing runs this on a timer; it is a function a caller invokes.
- **No cross-repository plan.** One repository per call, so a caller cannot accidentally
  retire another repository's evidence.
- **No generation cursor.** A plan sees at most `MAX_READ_LIMIT` (2 000) generations — a
  larger `limit` is refused, not clamped — and cannot ask for the next page; a repository that
  large keeps `truncated: true`.
- **The index is not a plan.** Migration `053` indexes
  `(repository_id, written_at DESC, generation_id DESC)` so the plan's query is a page rather
  than a full scan plus sort; it changes no semantics.
