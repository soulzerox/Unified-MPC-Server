# Slice 51 — pre-edit structural evidence hardening (#131)

Closes the four nonblocking notes from the #1115 review of slice 50. No new surface; the
feature already shipped and this makes its documented behaviour true and its contract pinned.

## 1. File-scoped reads instead of whole-generation reads

`runStructuralQuery` never forwarded `paths`, so each of the three one-file answers loaded the
whole stored generation (up to `MAX_EVIDENCE_FILES` = 2 000 records with payloads). Above that
cap the store refuses the read, which left the field permanently `available: false,
reason: 'error'` on a large repository, and below it every prepare paid for three whole reads
on the pre-edit hot path.

`RunStructuralQueryInput` now carries an optional `paths` and forwards it to
`runPinnedStructuralQuery`, which already supported it. The `fileEvidence` implementation
passes its one normalized path, so the answer is the same and the cost is the file, not the
generation.

## 2. A total repository-relative guard

The old guard rejected an absolute path and a leading `../` only. It now splits on `/` after
normalizing backslashes and refuses an empty path, any empty/`.`/`..` segment (so
`src/../../escape.ts` is refused), an absolute path, and a Windows drive prefix on any
platform. No traversal was reachable before — the path is a lookup key, never a filesystem
operation — but the PR's documented refusal is now exact.

## 3. The test seam is type-honest

`prepareWithPayload`'s `arrange` parameter declared only `setFileContent` / `setFileMissing`,
so the new test's `fixture.setStructuralEvidence(...)` was a TS2339 hidden by the fact that
this package does not typecheck test files. `arrange` now takes the fixture's own return type,
so the seam is honest to readers and editors. It is still not enforced by `pnpm typecheck`,
because `packages/mcp-server/tsconfig.json` excludes `src/**/*.test.ts`; making that file a
checked surface is its own change, not a one-line fix.

## 4. The "evidence never gates" contract is pinned on every path

The suite proved only the `ok: false` (`no-generation`) path. Two branches are now covered:
a port that throws (`available: false, reason: 'error'`) and a runtime with no structural port
(`available: false, reason: 'unavailable'`). Both still return `ready: true`, so a regression
that let a rejected promise escape the helper, or that turned an absent port into a prepare
failure, fails the suite.

## Tests

- `packages/mcp-server/src/harness-enforcement.test.ts`: throwing port and absent port both
  prepare successfully with the matching degradation reason; the fixture seam is typed.
- `apps/cli/src/index.test.ts`: the real runtime refuses `../escape.ts`,
  `src/../../escape.ts` and the empty path as `outside-workspace`, and still reads `a.ts`
  from the stored generation.
- `packages/code-intelligence`: the query-service suite still passes with `paths` forwarded.
