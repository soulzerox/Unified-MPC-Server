# Code Intelligence slice 47: `code status` lists what a query can still read

## Problem

The query surface can now answer nine kinds, and every answer names its `generationId`, but no
operator surface lists the generations a repository actually has stored. A refusal says "no
structural generation is stored for this identity"; it cannot say what *is* stored, when it was
written, or how much it covered. `code retention plan --keep <n>` is the only command that lists
generations, and it frames them as delete candidates behind a required `--keep`, which is the wrong
question when the caller only wants to know what evidence exists.

## Design

`unified-mpc code status [--limit <n>] [--path <root>] [--ref <ref>] [--json]` reads
`StructuralRecordStore.listGenerations` for the repository the checkout resolves to and prints one
line per generation, newest `writtenAt` first.

- The ref resolves the **repository**, not a generation. A status is about everything the
  repository stored, so it never filters by ref and never reads a generation's records.
- The page is bounded by `--limit` (1–2 000, default `DEFAULT_STRUCTURAL_QUERY_LIMIT`). The store
  has no total, so `truncated` means exactly "the page filled up" and nothing more.
- Each line carries the generation id, ref, commit, `writtenAt`, file count, skipped count when the
  generation recorded coverage (marked truncated when the stored list was capped), and schema
  version. Absent coverage stays absent: a generation written before coverage recording must not
  read as "nothing was skipped".
- An empty store prints an explicit line instead of a bare `(0)` list.
- Read-only: no index, no pin, no delete, no migration.

The command lives in the CLI layer, beside `code impact` and `code retention`, and reuses
`resolveStructuralIdentity` so the repository id is resolved exactly the way every other code
command resolves it. The MCP surface is unchanged: agents already get the generation id in every
query report, and a listing is an operator question.

## Tests

- Parser: defaults, shared location flags, duplicate/unknown flag, missing value, and the limit
  bounds.
- Formatter: one generation with its write time, coverage and schema; the empty-store sentence; the
  full-page truncation note.
- Runtime: the default dependency adapter lists the generation the fixture just indexed, with the
  same id, ref and commit, and a real `code status` CLI run prints it.
- Docs replay: the new `docs/CLI_REFERENCE.md` example is dispatched to `structuralStatus`.
