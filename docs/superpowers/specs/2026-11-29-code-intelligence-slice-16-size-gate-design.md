# Slice 16 — a size gate before extraction reads anything

Issue: #131 §16 (first half). Parent: `docs/superpowers/specs/2026-11-29-code-intelligence-issue-131-design.md`.

## The hole this closes

`extractStructuralRecords` reads every admitted file whole (`readFile`) before it parses
anything. Discovery only asks Git for names and filters by extension, so nothing between a
checkout and a parse bounded how much a single file could cost. A minified or generated source
file of tens of megabytes therefore turned one indexed commit into an allocation proportional
to the tree rather than to the answer.

The size gate runs **before** extraction, so the read never happens:

```text
discoverStructuralFiles        names only, extension gate
        |
applyStructuralSizeGate        stat each admitted path, split by MAX_STRUCTURAL_FILE_BYTES
        |
extractStructuralRecords       reads and parses only what the gate admitted
        |
store.writeGeneration          records + merged coverage report
```

## Contract

```text
MAX_STRUCTURAL_FILE_BYTES = 1_048_576        // 1 MiB

applyStructuralSizeGate({ repositoryRoot, files, maxBytes? })
  -> { files, skippedPaths }                 // skippedPaths code-unit sorted
```

- `maxBytes` defaults to the exported constant; the parameter exists so tests can pin the
  boundary with a 64-byte file instead of a 1 MiB one.
- A file **at** the ceiling is admitted. The rule is "larger than", not "as large as".
- A path whose size cannot be read is **admitted**. The extractor already refuses it with a
  real message ("not readable", "not a regular file"), and converting that refusal into a
  silent skip here would hide a broken tree behind a coverage number. The gate decides size,
  not existence.

## Generation composition

`buildStructuralGeneration` gates, extracts, then writes:

- **Every file oversized** — refused with `INVALID_INPUT`, `details: { files: [], skippedPaths }`.
  A generation with no records is not a generation, and the refusal names what was left out so
  the caller is not told "no source files" when the truth is "nothing small enough".
- **Some files oversized** — the rest are extracted, and the gate's skips are merged with
  whatever discovery reported into one sorted `skippedPaths` list. Two sources of coverage, one
  report; a gate skip must never be dropped or the generation would claim coverage it lacks.
- **Nothing skipped, nothing reported** — coverage stays omitted. `undefined` means "not
  recorded", `[]` means "recorded, nothing skipped"; the gate does not collapse the difference.

`MAX_STORED_SKIPPED_PATHS` (2 000) still applies at the store, so a tree that skips more than
that is reported as `skippedTruncated` rather than refused — the existing slice-14 contract.

## Non-goals

- **No per-path skip reason.** Today a skipped path is a path; the second half of §16 would add
  a reason (`oversize`, `unsupported-language`, …). That changes the stored record and is its
  own slice.
- **No streaming or partial parse.** A file above the ceiling is skipped, not read in chunks.
- **No configurable ceiling.** One constant, exported, so the decision is visible in code
  review rather than in a config file nobody reads.
