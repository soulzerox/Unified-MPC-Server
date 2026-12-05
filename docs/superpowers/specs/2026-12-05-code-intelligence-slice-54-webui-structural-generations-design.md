# Code Intelligence slice 54: the WebUI lists stored structural generations

## Problem

`unified-mpc code status` is the only surface that answers "which structural generations does this
repository still hold?", and it only runs on a machine that can resolve a checkout. The control
plane dashboard already projects the canonical store and its revision history, but a Code
Intelligence generation is invisible there: an operator watching the dashboard cannot tell whether
a project has ever been indexed, how many generations it stored, how fresh the newest one is, or
how many files it covered. Issue #131 item 15 ("Add WebUI observability") asks for that view, and
#14 lists graph generation/freshness and indexed file counts as the first things it should show.

## Design

The WebUI keeps the boundary the canonical cards already use: **the web server never reads the
store; the CLI/control-plane owner supplies a read-only projection.** Slice 54 adds one projection,
one route and one card. No index, pin, retention or delete path is touched, and the MCP surface is
unchanged because agents already receive a generation id with every query report.

### Store inventory

A narrow read-only port, `StructuralGenerationInventory`, lives in a new
`packages/code-intelligence/src/structural-inventory.ts`:

```text
listRepositories({ limit }) -> Result<readonly StructuralRepositoryGenerationSummary[]>
StructuralRepositoryGenerationSummary =
  repositoryId, generationCount, fileCount (sum over every stored generation),
  latest { generationId, ref, commitSha, writtenAt, fileCount, schemaVersion }
```

It is a separate port, not a method on `StructuralRecordStore`: the record store is handed to every
consumer, and adding a method there would widen that surface (and break every fake) for a question
only the dashboard asks. `SqliteStructuralRecordStore` implements it with one bounded query: a
`ROW_NUMBER() … PARTITION BY repository_id ORDER BY written_at DESC, generation_id DESC` CTE picks
each repository's newest row, a `GROUP BY repository_id` CTE totals generations and files, and the
two join. The `limit` reuses the store's existing 1–2 000 read bound; a page that fills up means
"more repositories may exist", exactly like `code status`.

### Probe and route

`createStructuralStatusProbe(database)` in `apps/cli/src/commands/web.ts` builds the inventory on
the control plane's own SQLite connection and returns `{ repositories, truncated }` (truncated =
the page filled up). The probe applies its own default of 50. A store failure is thrown as a plain
error — the probe never turns it into an empty inventory — and the route converts that throw to
503.

`GET /api/structural-status` mirrors `/api/canonical-status` byte for byte in its contract:

- `Cache-Control: no-store`, `Content-Type: application/json`.
- `?limit=` accepts one plain decimal in 1–200 (`STRUCTURAL_STATUS_MAX_LIMIT`); `0`, `+1`, `1.0`,
  `201`, empty and repeated parameters are rejected with 400 before the store is touched.
- A missing or throwing probe answers 503 `{ available: false, scope: 'structural-generations',
  error: 'Structural generation status unavailable' }`. Nothing from the thrown error is copied
  out, because it can name a local path.
- Success answers `{ available: true, scope: 'structural-generations', status }`.

### Card

`Structural Generations` sits after `Canonical Revisions & GC` in the dashboard telemetry column.
It polls `/api/structural-status` every 15 s, has its own refresh button, and renders:

- a summary line: `repositories <shown>` plus `(page full)` when `truncated`, and the sum of the
  shown `generationCount`s;
- one mono line per repository: repository id, generations, files, newest generation id (first 20
  chars), ref, short commit, `writtenAt` and schema version.

The client parses every field defensively and shows `structural generation status not available`
rather than failing the page, matching the other cards. Absent values render as `?`/`unknown`; a
schema version is printed, not hidden, so an outdated generation is visible in the same view as
the CLI's schema boundary.

## Tests

- Inventory unit tests (`packages/storage/src/structural-record-repository.test.ts`): newest row
  per repository with ties broken by generation id, totals over every generation, repository-wide
  ordering, a limit that truncates, an empty store, and the invalid-limit refusal.
- Route tests (`apps/web/src/structural-status-view.test.ts`): the 200 projection, the 503 for a
  missing probe, the 503 for a throwing probe with nothing leaked, forwarding an explicit limit
  and defaulting when omitted, every rejected `limit` shape at 400 without a store read, and the
  card/poller markers in `renderDashboardHtml()`.
- CLI probe test (`apps/cli/src/commands/web.test.ts`): the inventory bound is applied and a store
  failure rejects instead of inventing an empty inventory.
- `docs/CLI_REFERENCE.md` needs no change: no CLI command was added.

## Non-goals

- No skipped-path or skipped-reason breakdown in the card: that needs a payload read per newest
  generation, and #14 leaves "skipped/unsupported files with explicit reasons" to a later view.
- No per-generation history in the WebUI: `code status --limit` remains that surface.
- No freshness judgement, GC action or delete button in the dashboard; the projection is
  read-only and says only what is stored.
