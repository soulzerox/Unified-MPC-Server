# Slice 21 — versioned index handoff contract (#131)

## Why

Two consumers share one source evidence graph: the structural store in this build owns the
generation, and Thai-RAG publishes a semantic index of the same tree. §7 of #131 says the second
must not become a second structural database, so the sharing has to be an identity, not a copy.

Slice 19 named a file. Slice 20 read the name back off a hit. Neither answers the question that
actually moves bytes: **what exactly did we ask Thai-RAG to index, and did the generation it
returned describe that same tree?** The provider contract already has both halves — `source_identity`
and `expected_paths` on `canonical_index_request`, `generation_id` and `source_identity` on
`code_index_publication_data` — but nothing in this build ties a structural generation to them, so
a caller can send a fence that does not match the generation it read, or accept a publication that
names a different one.

This slice is that bridge and nothing else: no provider call, no storage, no new graph.

## Contract

```text
INDEX_HANDOFF_CONTRACT_VERSION = 1

buildIndexHandoffRequest({ identity, fingerprints, deletedPaths?, generationId? })
  -> Result<IndexHandoffRequest>

verifyIndexHandoffPublication(request, publication)
  -> Result<IndexHandoffReceipt | undefined>

IndexHandoffRequest = {
  version, generationId, manifestId, sourceIdentity,
  expectedPaths: { path -> bare sha256 hex }, deletedPaths
}

IndexHandoffReceipt = {
  version, generationId, providerGenerationId, manifestId, sourceIdentity
}
```

`generationId` is `structuralGenerationId(identity)` — the same `sha256` over the six canonical
identity fields the store already uses, not a second naming scheme. `manifestId` is
`identity.manifest_id`, carried explicitly so a caller joins on it without re-deriving the id.

## Two generation ids, one tie

The two sides name generations differently and the contract does not bridge them:

| name | owner | shape |
|---|---|---|
| `generationId` | this build | `sha256:<hex>` over the six identity fields |
| `providerGenerationId` | Thai-RAG | opaque non-empty string; the corpus fixtures publish `gen-8` |

`canonical_index_request` carries no generation demand, and `code_index_publication_data` only says
the provider echoes `source_identity`. So requiring the returned `generation_id` to equal ours
would be a provider change this slice does not make — and an adapter could only satisfy it by
rewriting the field, which makes the check tautological. The tie is therefore the echoed
**identity**, and the provider's id is recorded in the receipt without being compared.

## The fence spelling

A structural fingerprint is `sha256:<64 hex>`. The provider's `sha256` definition is the **bare**
64-hex form, so `expected_paths` values are stripped:

```text
structural  sha256:9f2c…            (64 hex after the prefix)
provider    9f2c…                   (same 64 hex, no prefix)
```

The builder refuses a fingerprint that is not `sha256:<64 hex>` rather than passing it through: a
provider validating bare hex would reject the request anyway, and a value it happened to accept
would be a different hash.

## Bounds

Both request lists — `deletedPaths` and `fingerprints` — are read with one validated `length` and
copied by index, so a Proxy cannot yield without bound and a species constructor is never
consulted. Above `MAX_REPORTED_PATHS` (10 000) the request is **refused**, not truncated: an
under-fenced request would let the provider publish under this identity without a hash to check.

## Refusals (build)

| input | why |
|---|---|
| more than `MAX_REPORTED_PATHS` declared removals or fingerprints | a truncated fence would let the provider publish without a hash to check |
| identity it cannot snapshot (missing/empty/NUL field) | the id would not be the one the store wrote |
| `generationId` that the identity does not produce | the caller is handing off a name nothing stored |
| fingerprint that is not `sha256:<64 hex>` | unverifiable content claim |
| path that is not the provider's `relative_path` | the vendored pattern also requires a non-whitespace character, so a whitespace-only name is refused here rather than at the provider |
| path both fenced and deleted | the provider refuses the contradiction; catching it here keeps the failure at the caller |
| duplicate path | two hashes for one path is the ambiguity the fence exists to remove |

Paths are sorted so the request is stable and diffable; a caller comparing two handoffs of one
generation sees equality, not ordering noise.

The fence is built from entries and `Object.fromEntries`, not from `expected[path] = hash`: a plain
object routes a path literally named `__proto__` through the inherited setter, which creates no own
property, so that root file would vanish from the fence while the request still looked complete.

## Refusals (verify)

| returned | why |
|---|---|
| request `version` is not this build's | an old request must not look current |
| request `generationId` is not `structuralGenerationId(request.sourceIdentity)` | the request is untrusted input; a hand-built one could assert a tie that does not exist |
| request `manifestId` disagrees with its own identity | the same, one field |
| request `expectedPaths` is not an object | there is no fence to check the publication against |
| `generation_id` absent, empty or non-string | the publication named no index generation |
| `generation_id: null` without `cancelled: true` | a run that published nothing must say so |
| `source_identity` absent, `null`, or disagreeing on any field | this build cannot tie the bytes to a tree (a cancelled run may omit it) |
| `unfenced_paths` names a path this request never fenced | that byte is not tied to the identity at all |
| `deleted_paths` containing a fenced path | the provider hid a path it was told to read |

`generation_id: null` with `cancelled: true` is read as `ok(undefined)` — "nothing to tie" — not as
a contract violation, because there is no generation to disagree with; without `cancelled: true`, a
failed or malformed run would read as a cancellation. This is an **inferred** shape, not a pinned
one: the vendored schema only types `generation_id` as `[string, null]` and never ties it to
`cancelled`, and the corpus has no cancelled-publication fixture (its only cancelled fixture is an
`index_status` envelope). If the provider ever publishes a cancelled run with a non-null
`generation_id`, that run takes the ordinary path and is checked normally.

`source_identity: null` is contract-legal — the `lexical-only-index` fixture is a successful
publication with `gen-8` and a null identity, and a core without identity support returns `ok`
without recording one. This build still refuses a publication that **did** publish a generation
without one: there is no tie, so the refusal means "cannot tie" rather than "the provider
disagrees". A cancelled run may omit it, and that is accepted as `ok(undefined)`.

The publication's `deleted_paths` is not compared against the request's own declarations. The
contract does not say the provider echoes them — a scoped run carries unscoped paths forward from
the active generation, and `code_index_publication_data` also carries `tombstones` — so a removal
outside the fence is accepted, and only the fenced/removed contradiction is refused.

Every request and publication field is read once. A getter that answered differently on a second
read could pass a guard with one value and have another validated or stamped into the receipt.

`unfenced_paths` is **not** a failure. The vendored contract defines it as an expected path the
provider's scanner skipped by policy while it still exists on disk — a normal successful
publication, and exactly the skip decision Unified is told not to duplicate. Only a path this
request never fenced is refused.

Absent `deleted_paths`/`unfenced_paths` is the subsystem's honest-emptiness convention: "not
reported", never "nothing happened". A reported empty list is the recorded answer that nothing did,
and neither is a failure.

Both sides are untyped input. The builder refuses a `null` fingerprints list, a non-object entry and
a string `deletedPaths` (which would otherwise iterate into one tombstone per character) instead of
throwing, and a refusal names a refused value by type rather than serializing it, because
`JSON.stringify` throws on a BigInt or a circular object; the verifier refuses a `null` request and a missing fence the same way.

The receipt carries the **validated snapshot** of the returned identity, not the caller's object —
the same rule slice 19 applies, for the same reason: a reference whose identity re-reads as
something other than what was checked would break the equality the contract exists for.

## Not in this slice

- Calling the provider. The request and the receipt are values; wiring them into an adapter is the
  adapter's slice.
- Typing `expected_paths`/`generation_id` upstream. `canonical_index_request` and
  `code_index_publication_data` already define both; `packages/thai-rag/contract/` stays a verbatim
  vendor (`contract/VENDORED.md`).
- Verifying the bytes the provider indexed. The contract returns counts, not per-path hashes; the
  fence plus the generation id is the strongest tie the payload supports, and inventing a
  per-path proof would be a provider change, not a consumer one.
