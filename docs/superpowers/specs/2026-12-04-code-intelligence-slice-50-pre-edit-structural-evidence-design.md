# Slice 50 — pre-edit structural evidence (#131 roadmap item 12)

**Issue line:** “Wire pre-edit/review flows.” The pre-edit flow already asks Thai-RAG for
semantic/lexical evidence, but a caller preparing a change still cannot see what the stored
structural generation knows about the exact file it is about to mutate.

## The problem

`prepare_code_change` answers one question: is this path safe to edit now? Its answer is
authorization plus a receipt. Everything the repository already extracted about that file —
its imports, its call sites, its symbols — is reachable only through a second, separate
`code_query` round trip, and only if the caller knows the file is in a stored generation.

The roadmap asks for the pre-edit flow to become a consumer of structural evidence. The
temptation is to make structural coverage a *condition* of preparation. That would be wrong:
a workspace with no stored generation is still safe to edit, and failing the gate on missing
evidence would turn a read-only aid into a new hard dependency.

## The decision

Attach evidence, never gate on it. A prepare that succeeds carries one bounded
`structuralEvidence` object for the exact target file:

- `available: true` with `generationId`, and the three file-scoped answers
  (`imports`, `callees`, `skeleton`), each already bounded and each keeping its own honesty
  flags (`importsPresent`, `calleesPresent`, `callsRecorded`, `skeletonPresent`);
- `available: false` with `reason` (`no-generation`, `outside-workspace`, `unavailable`,
  `error`) and the store's own message.

The prepare result is identical in every other respect: same authorization, same receipt,
same checks. A structural failure never becomes a prepare failure.

## One seam, not three calls

Three `code_query` calls would resolve the identity three times and check generation presence
three times. The port instead gets one method:

```ts
fileEvidence(input: { workspaceId, filePath, ref?, limit }): Promise<
  | { ok: true; report: { generationId, imports, callees, skeleton } }
  | { ok: false; reason: 'no-generation' | 'outside-workspace' | 'error'; message }
>
```

The runtime resolves the workspace root and the default canonical ref **once**, checks
`hasGeneration` **once**, then runs the three bounded reads against that one identity. The
caller learns one thing per unit of interface, and the three answers cannot disagree about
which generation they came from.

Each read is file-scoped: it passes its one path to `loadStructuralEvidence`, so a large
generation is never loaded for three one-file answers and the store's file cap is never
tripped.

## What it refuses

| input | answer |
|---|---|
| absolute path | `outside-workspace`, before any store read |
| empty string | `outside-workspace` |
| any `..` or `.` segment, including an interior one (`src/../../escape.ts`) | `outside-workspace` |
| a Windows drive prefix (`C:/x`) on any platform | `outside-workspace` |
| no stored generation for the ref | `no-generation` |
| unknown workspace or unpromoted ref | `error`, with the identity refusal text |

The path rule is the same repository-relative rule `code_query` uses. A pre-edit target is
already normalized inside the workspace, so this guard protects the port, not the caller.

## Honesty

Nothing is merged into a single “dependencies” list. An absent record stays absent: the report
keeps `importsPresent` / `calleesPresent` / `skeletonPresent` and `callsRecorded`, so an empty
list never reads as “this file imports/calls/defines nothing”. Each answer is `heuristic`,
exactly as `code_query` already labels it.

## Bounds

`PRE_EDIT_STRUCTURAL_EVIDENCE_LIMIT` (25) bounds each of the three lists. The reports carry
`truncated` and the `unparsed*` / `unrecorded*` flags unchanged, so a page that filled up and a
file whose parse failed are both visible.

## Tests

- `harness-enforcement.test.ts`: an authorized prepare with no stored generation still
  succeeds and reports `available: false, reason: 'no-generation'`, and the port is called
  with the workspace-relative path and limit 25.
- `harness-enforcement.test.ts`: an authorized prepare with a stored generation carries the
  three answers with their presence flags intact.
- `index.test.ts`: the real runtime reads the same stored generation for `a.ts` (imports
  `./b.js`, callee `emit`, TypeScript skeleton) and refuses `../escape.ts` as
  `outside-workspace`.

## Not in this slice

Review-flow evidence (diff → changed symbols → affected region) is the second half of
roadmap item 12 and needs its own seam over the change set; it is not bolted onto prepare.
