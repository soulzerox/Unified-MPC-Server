# Evaluation harness (#140)

Deterministic, local-only evaluation of Unified behaviour. It is not a resident service: `pnpm eval:local` runs the suites, writes one bounded report, and exits.

Suites score built workspace output (`packages/*/dist`), so build first. `verify:local` already runs
`eval:local` after `build`; a manual run on a fresh checkout needs the same order.

```sh
corepack pnpm@10.15.0 build
corepack pnpm@10.15.0 eval:local             # compare against eval/baseline.json
corepack pnpm@10.15.0 eval:baseline          # record the current numbers as the baseline
corepack pnpm@10.15.0 eval:local --only <suite>
```

## Layout

- `eval/harness.mjs` — discovery, comparison, report. Suites are the `.mjs` files in `eval/suites/`.
- `eval/baseline.json` — the committed metric baseline. Every metric declares a direction, so a
  regression is a metric that moved the wrong way, not a number that changed.
- `eval/reports/latest.json` — the last run, git-ignored.

## Rules for a suite

- deterministic only: pinned fixtures, no model, no network, no clock or PID dependence;
- `run()` returns `{ metrics, direction }`, where each metric is a finite number and each direction is
  `higher` or `lower` (higher is better for recall-like metrics, lower for wrong-call or truncation
  counts);
- a suite that throws fails the run. Model, sandbox and timing suites need their own slice, because
  they are stochastic or environment-dependent;
- a metric must be able to fail. Before committing a suite, break the rule it claims to pin and
  confirm the metric flips. Run it from a throwaway copy of the repository: suites import their target
  through fixed relative `packages/*/dist` paths, so anything edited elsewhere is never loaded, and
  `verify:local` refuses a dirty tree, so the working tree is not the place to experiment. A metric
  that stays at its passing value under a plausible regression reports constants, not behaviour, and
  a fixture that is eligible through two different rules pins neither.

A metric that disappears from a suite is reported as `REMOVED` and fails the run: dropping or renaming
a check must be explicit, not a quiet retirement. A metric that legitimately moves in the better
direction needs `eval:baseline` in the same commit,
with the reason in the commit message. A regression fails `eval:local` with exit code 1 and names the
suite, metric and both values.

## Fixtures

Fixtures must be synthetic. No production code, credentials, customer data or private repository
content may enter `eval/`, and a suite must not read outside this repository except through its own
`mkdtemp` directory.
