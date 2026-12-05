# Slice 62 — bind a provider generation only to the identity it echoed (#131)

## Why

Slice 21 built the versioned handoff contract (`packages/code-intelligence/src/index-handoff.ts`) and
stopped there: “calling the provider is the adapter's slice.” The adapter is
`apps/cli/src/runtime/native-thai-rag-provider.ts`, and it recorded the provider-generation ledger
from the **request** alone:

```text
plan.sourceIdentity  ──▶  providerGenerations.record({ manifestId: identity.manifest_id, … })
```

The `code_index` result was read only for `generation_id`. Nothing compared the identity the provider
echoed back with the identity the request fenced, so a provider that published under a different
manifest still got its generation bound to the requested one. That is the hazard the ledger exists to
prevent: a bound generation keeps its manifest reachable for GC and revision prune, so binding the
wrong manifest pins bytes that generation never built while the manifest it *did* build from looks
unreachable. The tie was asserted, never checked.

## Contract

The adapter now rebuilds the fence it actually sent and lets the slice-21 verifier judge the echo:

```text
recordProviderGeneration(workspaceId, plan, result)
  generationId = result.generation_id            (absent → nothing to bind, as before)
  if plan has sourceIdentity
     and result echoes a source_identity
     and !verifyIndexHandoffPublication(buildIndexHandoffRequest(plan), result).ok
        → release the ledger row for the workspace, do not bind
```

`buildIndexHandoffRequest` receives `{ identity: plan.sourceIdentity,
fingerprints: plan.expectedPaths (bare hash → sha256:<hex>), deletedPaths }` — the exact inputs the
child received, so the request the verifier checks is the request that was sent, not a recollection.
The provider's `generation_id` is recorded as its own opaque name and is never compared, exactly as
slice 21 decided: `canonical_index_request` carries no generation demand.

## Release on mismatch, not a hard failure

A mismatched echo releases the ledger row and the pass still returns `ok`. Three reasons:

1. **The bytes are already published.** The provider wrote its generation before the adapter sees the
   echo. Failing the pass cannot undo that; it can only make a successful index look failed and invite
   a retry of work that already completed.
2. **The ledger is the wrong place to fail.** The ledger's job is reachability, not admission. Releasing
   the row makes the manifest unpinned, so ordinary revision GC reclaims it — the correct outcome for a
   manifest no live generation references. Refusing the request instead would leave the previous row
   claiming a generation that is no longer the active one.
3. **The hazard is the binding, not the publication.** The failure mode worth preventing is “row says
   manifest M, bytes came from elsewhere.” An absent row says nothing false; the next admission
   re-evaluates from scratch.

The adapter does **not** invent a repair, a re-publish, or a warning log; those are provider changes.

The release is operator-visible: the merged `code_index` result carries
`canonical_binding: bound` (the request fence was bound) together with
`canonical_binding_reason: provider_handoff_mismatch`, so a silently released row no longer looks
like manifest retention that is still in place. The label names the handoff decision, not only the
identity, because `publicationTiesToPlan` also refuses a fence violation whose identity matches. The
reason rides the existing `bindingReason` field and `canonical_binding_reason` result field, so no new
surface is added.

## When the fence cannot be built

`buildIndexHandoffRequest` refuses a fence above `MAX_REPORTED_PATHS` (10 000) and a path spelling the
provider contract rejects. Such a refusal says nothing about what the provider echoed, so it must not
be read as a mismatch: the adapter falls back to verifying the **identity alone** with an empty fence
and no path comparison. The identity is what the ledger records, and the fence is an extra check on
top of it; releasing a truthful row for a large workspace would drop the manifest retention the
ledger exists for. A test drives a 10 001-path plan through `publicationTiesToPlan` to pin that.

## Null identity stays legal

`source_identity: null` is contract-legal (slice 21: the `lexical-only-index` fixture is a successful
publication with a null identity). A core without identity support publishes under no fence, so
`publicationTiesToPlan` returns `true` for `undefined` and `null` and the existing binding rules
apply unchanged. Absent is “not reported”, never “disagrees”. Only a *reported* identity that the
verifier refuses releases the row.

Likewise a plan with no `sourceIdentity` (absent/dirty/unsupported binding) keeps today's behaviour:
reuse of the same generation id keeps the row, and otherwise it is released.

## What the test proves

`binds only a publication that echoes the identity the request fenced` runs the adapter three times
against one workspace:

- first echo matches the handed-off identity → `gen-1` binds to `manifest.manifestId`;
- second echo names a different `manifest_id` → the call still resolves `ok` with
  `canonical_binding_reason: provider_handoff_mismatch`, but the ledger row is `null`;
- third echo matches the identity but names an unfenced path → the same reason, proving the label
  covers a fence violation and not only an identity disagreement.

An existing test cohort that echoes no `source_identity` keeps passing, which is the lexical-only path.

## Not in this slice

- Provider-side enforcement. The contract and the adapter own the comparison; the vendored provider
  does not.
- Per-path byte verification. Same limit slice 21 documented: the payload carries counts and a fence,
  not per-path hashes.
