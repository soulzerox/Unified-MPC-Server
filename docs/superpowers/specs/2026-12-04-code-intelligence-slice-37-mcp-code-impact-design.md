# Code Intelligence slice 37 — impact reaches MCP

## Goal

Slice 36 gave the impact answer one production caller, `unified-mpc code impact`, but
an agent working through MCP could not ask it. This slice exposes the same answer as
the `code_impact` tool without building a second implementation: the CLI command and
the MCP port both call one helper, `runStructuralImpact`.

## Non-goals

- No new storage API and no new index format. Both sides are the existing bounded
  whole-generation read.
- No transitive closure, no ranking, no depth. The answer stays `imports-only`.
- No default head of "the newest generation". Both refs are named and must be
  promoted and stored.

## Design

`code_impact { workspaceId | path, baseRef, ref?, limit? }` is a `READ` tool that
never indexes and never deletes.

1. `apps/cli/src/runtime/structural-impact.ts` holds `runStructuralImpact`. Each
   surface resolves its own canonical identities (each against its own data path) and
   passes the six-field identities in, so identity rules stay surface-specific while
   the diff and impact steps cannot drift.
2. The helper reads both generations whole at the store ceiling, diffs them, and
   feeds `changedPathsOf` into `impactOf` over the head records.
3. An empty change set is a valid answer (`targets: []`) and is returned without
   asking `impactOf`, which refuses an empty path list.
4. `codeImpactSchema` extends the shared structural location schema with a required
   `baseRef`; `limit` keeps the 1..500 bound and the default of 50.
5. The runtime port is `codeIntelligence.impact`; a missing service, an unpromoted
   ref and an unindexed generation all refuse by name rather than answering an empty
   change set.

## Honest limits

- A generation holding more than 2 000 files cannot be compared; the store's own
  page refusal is surfaced verbatim.
- `missingPaths` names changed paths the head generation does not carry (removed
  files); an unparsed changed file is a target with an `unparsed` line instead.
- `basis` is printed on every answer: this is not a caller graph.

## Tests

- Schema: a base ref is required, the limit is bounded, unknown keys are refused.
- Tool: the missing-service refusal, request forwarding, the report returned as-is,
  and the caller-fixable input error for a store refusal.
- Runtime: the composed port answers an identity with itself as the empty answer and
  refuses an unpromoted base ref.
- Registry: `code_impact` is in the expected advertised tool list, and the generated
  catalog, core readiness matrix and runtime fixtures include it.
