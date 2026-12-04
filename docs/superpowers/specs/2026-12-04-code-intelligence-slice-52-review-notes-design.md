# Slice 52 — fold the slice 51 review notes

Slice 51 (`d073e1c4`, PR #1116) shipped the file-scoped pre-edit read and a total path guard. Its
review was clean with three nonblocking notes; this slice folds all three with no new surface.

## 1. The file-scoped read has a regression test

The central claim of slice 51 — a prepare reads only its one file, so a large generation never
trips the store's 2 000-file cap — had no test. The query-service fixture ignored `paths` and the
CLI test used a two-file generation, so deleting the forwarding line left the suite green.

`fakeStore` now honours `input.paths`, and a new case passes `paths: ['src/b.ts']` over a
two-file generation and asserts both the single-record answer and that the filter reached
`readEvidence`. Removing the forwarding from `runStructuralQuery` now fails. The runtime's own
`paths: [normalized]` is pinned by the CLI test, which now asserts every `readEvidence` call the
prepare makes names the one file.

## 2. The test seam's claim is honest

The slice 51 note said the typed `arrange` parameter meant "the seam cannot drift again". It
still can: `packages/mcp-server/tsconfig.json` excludes `src/**/*.test.ts`, so a future TS2339
in that file is still invisible to `pnpm typecheck`. Enabling test files there is a broad change
(many existing tests fail under `exactOptionalPropertyTypes` and the real port types), so the
note now states the limit instead of overclaiming.

## 3. The guard is one shared rule

The runtime's path guard was a third copy of the repo-relative rule. It now normalizes
backslashes and calls `isCanonicalSourcePath` from `@unified-mpc/code-intelligence`, which
already refuses an empty path, an absolute path, a NUL, a Windows drive prefix, and any
empty/`.`/`..` segment. The three documented refusals (`../escape.ts`, `src/../../escape.ts`,
empty) and the accepted `a.ts` read are unchanged.

## Verification

Targeted: `@unified-mpc/code-intelligence` query-service suite, CLI runtime test, typecheck and
lint on both packages. Then `verify:local` on the head.
