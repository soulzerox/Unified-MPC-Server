# Code Intelligence slice 60: structural indexing behind the server surface

Closes the last actionable #131 rollout item (13) by taking option B from
`2026-12-05-code-intelligence-rollout-remaining-design.md`: indexing now exists as a first-party
MCP tool, so the process-owned #13 admission controller actually guards it.

## Problem

`unified-mpc code index` was the only structural writer and it is a standalone CLI process. The
only controller a CLI caller can reach is `sharedProcessResourceAdmissionController`, a
module-level singleton whose leases live in an in-memory `Map`. A second process therefore starts
empty and admits itself while another process runs a heavy verification. Wiring the command to
that controller would have added code that cannot refuse the overlap it exists to prevent.

## Shape

- `code_index` (`WRITE`, non-destructive) takes `workspaceId` and/or an absolute `path`, plus an
  optional `ref`, resolved exactly like the read tools. It stores one generation and returns the
  same fields `code index` prints. The mutation policy classifies it as a bounded write beside
  `rag_code_index`, so it is not forced through the fail-closed opaque/destructive path.
- An absolute `path` is checked lexically by the tool and again after `realpath` by the runtime,
  against the workspace's real root. A symlink inside a workspace that points at another repository
  would otherwise let a writer read a tree the read tools never open.
- The port is `codeIntelligence.index`, optional like `review`: a runtime with no structural store
  leaves the tool advertised but refusing with a recoverable `INTERNAL_ERROR` instead of pretending
  to index.
- `createStdioMcpRuntime` implements it with `indexStructuralWorkspace` against the same
  `SqliteStructuralRecordStore` the CLI uses, after the same `resolveStructuralIdentity` promotion
  check. The clean-worktree and HEAD-equals-identity preconditions are the existing ones, so a
  dirty tree is refused rather than attributed to the wrong commit.
- Admission reuses `rag_indexing` (cost 8, shared heavy budget with `verification_heavy`) instead of
  adding a class. Adding `structural_indexing` would also require mirroring
  `SHELL_HEAVY_ADMISSION_CLASSES` and the shell schema enum, which buys nothing while indexing is
  one batch with the same cost and the same machine constraint.
- Denial returns `RESOURCE_PRESSURE` with the pressure snapshot and writes nothing. The lease is
  released in a `finally`, so a store refusal or a throw cannot keep the only heavy slot for the
  life of the server process.
- The tool stays usable when no controller is installed (tests and embedded runtimes): admission is
  skipped rather than the call being refused.

## Verification

- `code-intelligence-tools.test.ts` drives the schema, the forwarded request (including `path`),
  a denial while a `verification_heavy` lease is held, and release on both success and refusal.
- `core-tool-readiness.test.ts` proves the advertised tool reaches a real backing service; the
  `tool-runtime-contract.test.ts` fixture only asserts name and count coverage.
- `stdio-mcp-runtime.test.ts` exercises the realpath containment refusal for a symlink that escapes
  the registered root.
- `mutation-inventory.test.ts` keeps the new writer inside the reviewed matrix; `docs:tools`
  regenerates the contract inventory.

## Known limit

The MCP abort signal is not threaded into indexing: `indexStructuralWorkspace` has no abort seam,
so a cancelled request finishes its pass and releases the heavy lease only then. The `finally` also
releases it on a store refusal or throw. Slice 61 adds that seam
(`2026-12-06-code-intelligence-slice-61-index-cancellation-design.md`): a cancel is observed before
git, between files and before the store write, so this limit no longer applies.

## Non-goals

- No durable cross-process lease (option A). The CLI command remains outside admission; a second
  server process is still bounded by its own controller, and that limitation is unchanged.
- No retention change, no scheduler, no new admission class.
