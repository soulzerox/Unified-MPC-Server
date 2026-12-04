# Code Intelligence slice 43 — callees hardening

Follow-up to the #1107 review, which landed three nonblocking notes. No behaviour
change in the query surface; this slice only closes the evidence gaps around it.

## 1. One string per state in the reference

`docs/CLI_REFERENCE.md` still said a generation stored before call recording names
itself on an `unrecorded calls in …` line, while the callees formatter prints
`calls were not recorded in this generation …`. That paragraph now names both
strings and which query prints which, because `callers` reports unrecorded files
per path and `callees` reports the whole generation once.

## 2. The formatter's third and fourth states are pinned

The callees formatter test pinned present-with-a-hit, not-recorded, and absent. It
now also pins:

- a present, recorded answer that genuinely calls nothing (`(0)`, no absence line);
- that a present answer never prints either absence line;
- `truncated: true` producing `truncated: raise --limit for the rest`;
- an `unparsed` line, including its cap marker.

The states were unpinned for the same reason slice 42 added the skeleton
present-but-empty test: a formatter that printed absence and a hit together, or
silently dropped the truncation line, would have passed.

## 3. One callees path runs end to end

The test the slice 42 PR called a CLI e2e called
`runtime.services.codeIntelligence.query` directly. A real CLI test now calls
`runCli(['code', 'query', 'callees', '--file', 'b.ts', '--path', <repo>])`
against the default dependency adapter, so argument parsing, the default canonical
ref, the service, and the formatter are exercised as one path. It uses no `--ref`,
which is exactly the default-ref contract that test exists to prove.
