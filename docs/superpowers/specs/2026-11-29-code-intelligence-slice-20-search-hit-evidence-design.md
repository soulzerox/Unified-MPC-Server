# Slice 20 — the join between a semantic hit and the evidence id

Issue: #131 §7 (Thai-RAG stays the semantic memory owner and reuses evidence ids). Parent:
`docs/superpowers/specs/2026-11-29-code-intelligence-slice-19-source-evidence-id-design.md`.

## The hole this closes

Slice 19 gave one file one name, but nothing read that name off a semantic hit. A `code_search`
item carried `file_path` and the consumer compared path strings, which is exactly the guessing the
id exists to remove — `src/a.ts` on `main` and `src/a.ts` on a feature revision are different
evidence with the same path.

## Why this needs no contract change

The vendored contract says `code_search_item` is open in 1.x — *"A ranked code match. Extra fields
may be added within contract 1.x."* — so a hit may already carry `evidence_id` and
`source_identity`. This slice is the reader for those optional fields. Typing them in the upstream
`thai-rag-mcp` schema is a separate change there, and when it lands the reader does not move.

The contract directory is vendored verbatim from `soulzerox/thai-rag-mcp` and must not be edited by
hand (`contract/VENDORED.md`), so this is the only honest way to consume the field today.

## Contract

```text
searchHitEvidenceId(hit) -> Result<string | undefined>

hit = { file_path, evidence_id?, source_identity? }
```

| hit | result |
|---|---|
| no `evidence_id`, no `source_identity` | `ok(undefined)` — the provider recorded no evidence |
| `source_identity` (with or without `evidence_id`) | the id derived from identity + path |
| `evidence_id` only | that id, after shape validation |

Each field is read exactly once: a getter or Proxy that answered differently on a second read
could pass the path check with one canonical path and have a different one hashed, which is an
unsound join. The captured path is the path that is hashed.

`undefined` is not a failure. An older provider has nothing to report, and a consumer must be able
to tell "no evidence recorded" apart from "the evidence is broken" — the second is an error.

## Refusals

| input | why refused |
|---|---|
| `file_path` that is not canonical | the id cannot name an ambiguous or out-of-tree path |
| `evidence_id` that is not `sha256:<64 hex>` | an unverifiable claim reads as proof |
| `source_identity` that is not an object, or missing a field | the id must mean the same thing to every producer |
| a declared `evidence_id` that disagrees with the id its own `source_identity` and path produce | two answers for one file is the ambiguity the id exists to remove, and picking one would make the join unsound |

`null` on either field reads as "not recorded", because that is the contract's own spelling for an
absent optional field.

## How a consumer uses it

```text
code_search hit ──► searchHitEvidenceId ──► id (or undefined)
structural record ──► sourceEvidenceRefOfRecord ──► evidenceId
                                │
                                └─ equal ⇒ the same file at the same revision
```

## Not in this slice

- Typing `evidence_id` and `source_identity` in the upstream `thai-rag-mcp` schema. The fields are
  already permitted here; adding them upstream changes what a provider is documented to send, not
  what this consumer accepts.
- Refreshing the vendored corpus. It is pinned at `18ef98cb` and a refresh is its own change with
  its own review.
- Symbol-level ids. A symbol is addressed inside a file, and naming that needs a decision about
  whether a renamed symbol is the same evidence.
