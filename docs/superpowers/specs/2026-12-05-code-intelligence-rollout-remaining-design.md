# Code Intelligence rollout: remaining #131 items 13 and 16

## Scope

Two items of the #131 rollout list have no landed slice:

- 13: integrate the #13 resource admission path with structural indexing.
- 14: reference-aware cleanup (landed as `code retention sweep`, #1125/#1126).
- 16: upstream provenance/update tooling for ported Graft code.

This note records why 13 and 16 are not implementable as written today, and what a later slice must
provide. It changes no behaviour.

## Item 13: admission has no cross-process surface

`code index` is the only structural writer, and it is a CLI process (`apps/cli/src/index.ts`
`structuralIndex` → `indexStructuralWorkspace`). The MCP server exposes read-only structural tools
(`code_query`, `code_impact`, `code_review_evidence`) and no indexing tool.

The #13 controller available to CLI callers is `sharedProcessResourceAdmissionController`
(`packages/workspace/src/resource-admission.ts:547`), a module-level singleton. Its leases live in an
in-memory `Map`, so a `unified-mpc code index` invocation starts with an empty admission state and
admits itself while another process is running a heavy verification. Wiring the CLI to that controller
would add code that cannot refuse the overlap it is meant to prevent.

Two honest options:

- **A — durable cross-process lease.** Use the existing database-backed heavy-job queue
  (`SqliteHeavyJobQueueRepository`, which implements the `HeavyJobQueueStore` port in
  `packages/workspace/src/heavy-job-queue.ts`) to enqueue an indexing job, drain it in the
  invoking process, and release on exit, so a second process observes the held lease. This is the
  only option that gates a standalone CLI run, and it needs queue semantics for a job whose runner
  is the caller.
- **B — move indexing behind the server surface.** Expose structural indexing as a first-party
  capability/tool (the read tools already exist), so the in-process controller that already guards
  `rag_indexing` and `verification_heavy` also guards structural indexing. `code index` stays a thin
  caller of the same service. This reuses the admission path that is already proven, but it makes the
  indexing call long-lived inside a server process.

Recommendation: **B first**, because it reuses an admission and lifecycle path that already exists,
and because the CLI would otherwise need a durable lease before it could gain anything. Option A
remains the requirement if structural indexing must stay a standalone operator command that runs
outside any server process.

Whichever is chosen, acceptance criteria for the follow-up slice:

- a structural indexing request is admitted under a heavy class with a stated cost;
- denial returns a typed refusal naming the reason, and no generation is written;
- the lease is released on success, failure, and cancellation;
- a test drives two concurrent requests and proves the second is refused (or queued) rather than
  admitting both.

## Item 16: no Graft source is vendored

No Graft source, notice file, or Graft-derived file exists in this repository, so there is nothing to
attribute and no upstream commit to pin. Criterion 16 becomes applicable only when the first copied or
substantially derived Graft file lands. At that point the slice must add the MIT notice, the upstream
repository and source commit for each ported file, and a documented upstream-diff process. Writing
provenance tooling now would have no input to read.

The repository does already have one vendoring precedent to copy rather than invent:
`packages/thai-rag/contract/` is a verbatim copy pinned by `PROVENANCE.json`, guarded by a corpus test
that fails when a vendored file is edited without updating the manifest (`VENDORED.md`,
`provider-contract.corpus.test.ts`). A Graft slice can reuse that shape instead of designing a new one.

## Non-goals

- No admission class is added here: a new `structural_indexing` class also has to be mirrored in
  `SHELL_HEAVY_ADMISSION_CLASSES` and the shell schema enum, and that belongs with the slice that
  actually admits the work.
- No scheduler, timer, or retention default.
