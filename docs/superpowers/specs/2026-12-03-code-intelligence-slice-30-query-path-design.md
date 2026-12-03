# Slice 30 — the first production reader: index a checkout, query it pinned

**Criterion:** “Cleanup is reference-aware and cannot remove shared evidence still used by another
Project/Goal.”

Slice 29 shipped `runPinnedStructuralQuery`, the first writer of the reference registry — and it has
no production caller. At that head nothing in this repository writes a structural generation either:
`indexStructuralWorkspace` and `loadStructuralEvidence` are only called from tests. So the pin is
correct, tested, and structurally vacuous: `isReferenced` still answers `false` for every read that
actually runs, because no read runs.

This slice closes that loop with one operator path that both halves can use:

```text
unified-mpc code index [--path <root>] [--ref <ref>] [--json]
unified-mpc code query symbols [--path <root>] [--ref <ref>] [--name <n>] [--path-prefix <p>] [--limit <n>] [--json]
unified-mpc code query summary [--path <root>] [--ref <ref>] [--limit <n>] [--json]
```

`code index` resolves the canonical identity for a checkout and stores one generation.
`code query` reads that generation through `runPinnedStructuralQuery`, so a guarded delete observes
the read for as long as it lasts. That is the first production path where the registry answers
`true`.

## The problem

Every piece exists and nothing is connected:

| Piece | State after slice 29 |
|---|---|
| `indexStructuralWorkspace` | discovers from Git, extracts, stores; no production caller |
| `loadStructuralEvidence` | reads one stored generation; no production caller |
| `runPinnedStructuralQuery` | pins, reads, projects, releases; no production caller |
| `structural_generation_references` | table + port + adapter; written only by tests |
| the capability lane | manifest only |
| a cleanup entry point | still none |

A reader is not a demonstration: without one, the delete guard this subsystem exists to justify is
guarded by a source that cannot see a single reader. Recording only becomes a fact when a real
surface reads through the pin.

## The decision

### The surface is the CLI

The code-intelligence product surface agents use is the MCP server, and that is the wrong place to
start:

- an MCP tool needs a schema, a service, permission annotations, runtime fixtures, a tool-catalog
  regeneration and a new service on three runtimes; that is a slice about tool plumbing, not about
  whether a read can be pinned;
- the CLI already owns the database handle, the canonical stores and the operator surface that
  creates the canonical ref a generation is addressed by.

So the first reader is an operator command. When a tool surface arrives, it composes
`runStructuralQuery` the same way this command does; nothing here has to move.

### Identity comes from the promoted canonical ref, named explicitly

`code index` does not guess which tree it is indexing. It resolves
`resolveCanonicalSourceIdentity` for one `--ref` (default `refs/remotes/origin/main`, the same
default `index revision advance` uses), with the repository ids read from the checkout's remote. The
identity is therefore the promoted manifest's, and `indexStructuralWorkspace` already refuses a
checkout whose `HEAD` is not that commit or whose worktree is dirty. A checkout that was never
promoted answers `absent` and the command refuses with the reason instead of storing a generation
nobody addresses.

### The read is the pinned wrapper, not `loadStructuralEvidence`

`code query` calls `runStructuralQuery`, which is `runPinnedStructuralQuery` with a projection that
dispatches to the pure query functions. The holder is
`{ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID }` — composed by the CLI, because
`@unified-mpc/code-intelligence` must not import `@unified-mpc/capabilities`.

That choice is what makes this slice the point: while the projection runs, `isReferenced` answers
`true`, and a delete attempted in that window is refused by the guarded delete and by the foreign
key. After the release the same generation is deletable again.

### Two query kinds, not seven

`symbols` and `summary` are whole-generation reads, so they need no path scope and exercise exactly
the same pin lifecycle as every other projection. `outline`, `references`, `callers`, `heritage` and
`dependents` are already implemented and already pure; adding them here would add argument parsing,
not evidence. They stay behind the same wrapper for the slice that needs them.

## Refusals

| case | verdict | why |
|---|---|---|
| `--ref` not promoted for this checkout | `INVALID_INPUT` naming the reason, nothing stored | a generation nobody addresses is not evidence |
| worktree dirty, or `HEAD` not the identity commit | `indexStructuralWorkspace`’s `INVALID_INPUT` | bytes on disk would not be that tree |
| no stored generation for the identity | the store’s `INVALID_INPUT` from inside the pin | “not indexed” must not read as “no symbols” |
| `--limit` above `MAX_QUERY_LIMIT` | `INVALID_INPUT`, before any read | bounded answers only |
| unknown query kind or flag | `INVALID_INPUT` with the usage line | a typo must not become a default query |

## Honest limits

- **Still no MCP tool.** The reader is an operator command. Nothing an agent calls today goes
  through the pin.
- **Whole-generation reads only.** A generation larger than `MAX_EVIDENCE_FILES` cannot be queried
  by this command: it refuses instead of truncating, and the path-scoped shape exists but is unused.
- **No Goal overlay.** `code index` binds the plain canonical ref; a Goal worktree whose base
  differs must be indexed through its own `--ref`.
- **The pin proves a read started.** A crash between acquire and release still leaks a pin (slice
  28/29), which blocks cleanup rather than losing evidence.
- **Still no cleanup entry point.** Deliberately unwired; this slice only makes the guard
  observable from a real read.

## Tests

Each guard fails when removed:

- the CLI parser accepts the documented forms and refuses an unknown kind, a repeated flag, a
  flag with no value, a non-numeric limit, a zero limit, and a summary carrying a symbol filter;
- `runStructuralQuery` answers `symbols` and `summary` from a stored generation, and the fake
  registry shows acquire before the read and release after it;
- a read that refuses still releases the pin, and a request with no positive limit takes no pin;
- the pin lifecycle itself — `isReferenced` true during the read, a guarded delete answering
  `CONFLICT`, deletable after the release — is the end-to-end test slice 29 added against the real
  SQLite adapter. This slice reuses that exact call path, so it is not duplicated here.
- the command module prints the documented lines, and answers `1` when the service is absent.
