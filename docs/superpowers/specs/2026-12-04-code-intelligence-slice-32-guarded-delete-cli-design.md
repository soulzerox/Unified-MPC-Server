# Code Intelligence slice 32 — the guarded delete gets an operator

Slice 26 built the guarded delete and slice 29–31 made the registry answer `true` for a read that
actually runs. Neither wired an operator entry point: `deleteStructuralGeneration` has no production
caller, so "the delete is guarded" is a property of dead code. This slice gives it one, and keeps the
guard honest while doing it.

## Goal

One operator surface, on the CLI, that answers two questions about stored structural generations and
can remove one:

```text
unified-mpc code retention plan --keep <n> [--limit <n>] [--path <root>] [--ref <ref>] [--json]
unified-mpc code retention delete <generation-id> [--path <root>] [--ref <ref>] [--json]
```

Both resolve the same identity the query path uses (`code index` / `code query`), so a delete can only
ever address evidence that belongs to the repository serving that ref.

## Non-goals

- No automatic or scheduled pruning. A keep-count policy belongs to a later slice that can name who
  owns the policy; this slice removes exactly what an operator names or the plan lists.
- No `--all`, no `--force`, no wildcard. One generation per delete call.
- No MCP tool. The registry's dangerous half stays on an operator surface first, for the same reason
  slice 30's read started on the CLI: a tool needs schema, permission annotations, fixtures and
  catalog regeneration, which is a slice about tool plumbing.
- No new storage behaviour. `deleteStructuralGeneration`, `planStructuralGenerationRetention` and the
  reference registry already exist and are tested.

## Design

### Commands

`code retention plan` takes `--keep` (required, 1..`MAX_RETENTION_KEEP`) and optional `--limit`
(defaults to `keep`, must be ≥ `keep`, capped by the store's `MAX_READ_LIMIT`). It prints what the plan
already computes:

```text
structural retention for <repositoryId>
  keep <n> · droppable <n> · blocked <n> · truncated <yes|no>
  droppable <generationId> <ref> <commit>
  blocked   <generationId> <ref> <commit>
```

`truncated: yes` is printed as a warning line, never silently: a plan that saw only a page must not
read as a complete candidate list.

`code retention delete <generation-id>` prints `deleted <generationId>` on success.

### Identity

Both commands call the same `resolveStructuralIdentity(root, ref)` helper the query path uses, and use
only its `repository_id` and `ref`:

- The forced stateless query path gives a CLI caller an identity from the checkout it names, and never
  from `HEAD`.
- A generation id from another repository cannot be deleted even when named, because the deletion port
  is repository-scoped and the id is re-checked against that repository.

### Safety

1. **The reference check is re-asked inside `deleteStructuralGeneration`, not inherited from a plan.**
   The command never passes a plan result into the delete; an operator who copies an id from an old
   plan is still refused if a reader pinned it since. `CONFLICT` on a referenced generation is the
   success case of the guard and prints the refusal verbatim.
2. **A failed reference lookup is not "unreferenced".** The existing fail-closed behaviour is kept:
   the source's own error is surfaced, exit `1`.
3. **Unknown id is a refusal, not a success.** A caller that removed nothing must not read
   `deleted`. The store's refusal is propagated unchanged.
4. **The window is narrowed, not closed.** Answer and delete are two ports with no shared transaction;
   a pin taken between them still loses evidence. This slice does not pretend otherwise, and the
   command's help line says the check is best-effort against a concurrent pin.
5. **Deletion is deliberate.** The generation id must be spelled out in full: no default, no prefix
   match, no "newest".

### Dependencies

`createDefaultCliDependencies` gains two methods:

- `structuralRetentionPlan(input): Promise<StructuralRetentionReport>`
- `structuralGenerationDelete(input): Promise<{ generationId: string }>`

Both build one `SqliteStructuralRecordStore` and use it as the store *and* the reference registry and
the deletion port, matching how `structuralQuery` already composes it. A failed plan or delete throws,
and the command layer maps that to exit `1` with the message, exactly like `code index` and `code query`.

### Exit codes

`0` success, `1` a refusal or runtime failure (still referenced, unknown id, reference lookup failed),
`2` argument errors — consistent with the existing contract and `docs/CLI_REFERENCE.md` §13.

## Tests

- Parser: `--keep` required and bounded; `--limit` ≥ `keep`, bounded, no repeats; a generation id that
  is not `sha256:<64 hex>` is refused at parse time, before any store work.
- Formatter: a plan with droppable and blocked entries, and one with `truncated`, so the warning is
  asserted rather than assumed.
- Command layer: fake dependencies, success and refused delete paths, exit codes.
- Service-level: a generation pinned by a live `capability` holder is refused with `CONFLICT`, and the
  same generation deletes once released — using the existing in-memory store/registry fakes.
- Default-dependency round trip (the slice-31 pattern): promote a ref, index a generation, plan with
  `--keep 1`, delete it, then confirm the identity can be indexed again.

## Honest limits

- Best-effort against a concurrent pin, as above.
- The plan cannot page past its inspected page, so `truncated: yes` means "more may exist", never a
  count of what remains.
- Project and Goal pins are still not written by anything; the only production pin is the read-scoped
  `capability` holder. A Project that stores a generation id without registering it remains invisible
  to the guard, which the registry's docblock already states.
