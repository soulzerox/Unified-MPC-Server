# Slice 19 — one name for one piece of source evidence

Issue: #131 §7 (Thai-RAG stays the semantic memory owner and reuses evidence ids) and §17
item 10. Parent: `docs/superpowers/specs/2026-11-29-code-intelligence-issue-131-design.md`.

## The hole this closes

Structural records already carry a canonical identity, a repo-relative path and a content
fingerprint, but there was no *name* for one piece of evidence. A semantic memory that wanted to
point at the same file had to repeat a path string, and two path strings that look alike are not
the same file: `src/a.ts` at `refs/heads/main` and `src/a.ts` at a feature revision are different
evidence, and nothing in the subsystem could say so.

§7 is explicit that Code Intelligence must not become a second semantic database. The sharing
that makes that safe is an identity, not a copy of the graph — so this slice adds the identity
and nothing else.

## Contract

```text
SOURCE_EVIDENCE_ID_VERSION = 1

sourceEvidenceId(identity, path)             -> Result<`sha256:<hex>`>
sourceEvidenceRef(identity, path, fingerprint) -> Result<SourceEvidenceRef>
sourceEvidenceRefOfRecord(record)            -> Result<SourceEvidenceRef>
isSourceEvidenceId(value)                    -> boolean
isCanonicalSourcePath(value)                 -> boolean

SourceEvidenceRef = { evidenceId, identity, path, fingerprint }
```

Reading the id off a semantic hit is `searchHitEvidenceId` in
`2026-11-29-code-intelligence-slice-20-search-hit-evidence-design.md`, not a function of this
module: a hit carries optional fields rather than an identity, so it has its own refusals.

## What the id covers

`(canonical source identity, repo-relative path)` — the **file evidence item**, not the bytes.

The identity already pins the tree, so two different contents cannot share an id. The
fingerprint travels *beside* the id as the proof of which bytes were read: a consumer that only
has a hit from an older read can compare fingerprints without recomputing an id it may not have
the identity for.

## Encoding, fixed so another language can compute the same value

```text
sha256:<hex> of
  "source-evidence\0v1\0" + repository_id \0 manifest_id \0 revision_id \0
  commit_sha \0 tree_oid \0 ref \0 path
```

`\0` is refused in the path *and* in every identity field, so the concatenation is unambiguous.
The field check is not cosmetic: without it `{tree_oid: 'e\0f', ref: 'g'}` and
`{tree_oid: 'e', ref: 'f\0g'}` re-split the same material and collide.

The material is hashed as **UTF-8 bytes, byte-for-byte, with no Unicode normalization**. A
producer that normalizes NFC/NFD, or hashes UTF-16, computes a different id for the same file —
that is the whole compatibility rule for another language, so it is stated rather than implied.

Each identity field is read exactly once and the validated copy is what is hashed: an accessor or
Proxy that answers differently on a second read would otherwise pass the checks and hash the value
they exist to refuse. `sourceEvidenceRef` returns that same copy, never the caller's live object —
a reference whose `identity` re-reads as something other than what `evidenceId` hashed would break
the equality the module exists for.

The test recomputes this material by hand rather than calling the module, so the documented format
is what is verified. It pins the separator-free collision (`manifest_id: 'ab', revision_id: 'c'`
versus `manifest_id: 'a', revision_id: 'bc'`), the re-split collision above, and the version
literal: `v1` is written as a literal so bumping `SOURCE_EVIDENCE_ID_VERSION` without editing the
doc fails instead of silently disagreeing with a non-TypeScript consumer.

## Refusals

| input | why refused |
|---|---|
| an identity field that is absent, empty, or carries a NUL | the id must mean the same thing to every producer; `''` standing in for "unknown" would collide two trees, and a NUL re-splits the material |
| a path that is absolute (POSIX `/`), has a `\`, a NUL, an empty, `.` or `..` segment | the encoding would be ambiguous, or the path would name a file outside the tree the identity describes |
| a first segment starting with one letter and a colon (`C:`, `C:/x`, `C:foo`) | that is a Windows drive prefix — absolute or drive-relative, and it resolves outside the tree where it was produced. A root file legitimately named `a:b` is refused by the same rule: it is indistinguishable from a drive prefix, so the refusal is fail-closed. Only the first segment is checked, so `src/c:a.ts` is a normal path |
| a fingerprint that is not `sha256:<64 hex>` | a reference carrying an unverifiable content claim is worse than one carrying none — a consumer would treat it as proof |

## How a consumer uses it

```text
stored structural record ──► sourceEvidenceRefOfRecord ──► evidenceId
Thai-RAG hit ──► searchHitEvidenceId ──► evidenceId (or undefined: not recorded)
                                        │
                                        └─ equal ⇒ the same file at the same revision
```

No path-string guessing, no second copy of the graph. A semantic record stores the id; a
structural reader derives the same id; the comparison is an equality.

A hit does not go through `sourceEvidenceRef` directly: it may carry `evidence_id` and
`source_identity` as optional fields, and reading those — including refusing a declared id that
disagrees with the id its own identity produces — is `searchHitEvidenceId`, defined in
`2026-11-29-code-intelligence-slice-20-search-hit-evidence-design.md`.

## Not in this slice

- Changing the Thai-RAG provider contract. `code_search_item` allows additive fields
  (`additionalProperties: true`), so a hit may already carry the id without a contract change, and
  reading it is the next slice — see
  `2026-11-29-code-intelligence-slice-20-search-hit-evidence-design.md`. That slice reads the
  optional field rather than editing the contract: `packages/thai-rag/contract/` is a verbatim
  vendor of `soulzerox/thai-rag-mcp` and `contract/VENDORED.md` forbids hand edits. Typing the
  fields belongs upstream in `thai-rag-mcp`, and when it lands this consumer does not move.
- Persisting an id anywhere. This is a derivation, so there is nothing to migrate and nothing
  to keep in sync.
- Symbol-level ids. A symbol is addressed inside a file (`path` + container + name), and naming
  that needs a decision about whether a renamed symbol is the same evidence — a later slice.
