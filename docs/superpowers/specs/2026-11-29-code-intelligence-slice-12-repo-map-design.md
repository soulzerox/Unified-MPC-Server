# Code intelligence slice 12: repo map inside the summary

Status: implemented. Refs #131.

## The gap

#131 lists `repo map / orientation` beside symbols, imports and calls. `repoSummary`
already answered "how big is this repo" with per-language counts, but not "where is the
weight" — the question an agent asks first when it lands in an unfamiliar tree.

## What changed

`RepoSummary` gains a bounded file list, and nothing new has to be extracted:

```ts
interface RepoMapEntry {
  readonly path: string;
  readonly language: StructuralLanguage;
  readonly symbols: number;
  readonly imports: number;
  readonly calls?: number;      // absent when the generation predates call recording
  readonly heritage?: number;   // absent when the generation predates heritage recording
  readonly references?: number; // added by slice 13
  readonly heritageUnresolved?: boolean;  // true: `heritage` is a lower bound
  readonly parseError?: string;           // present: counts are what a recovering parser saw
}

RepoSummary.files: readonly RepoMapEntry[]   // most symbols first, then path
RepoSummary.filesTruncated: boolean
```

It is a second bounded section of the same answer, not a second query: one `limit` bounds
both, and each section carries its own truncation flag, so a short file list can never read
as the complete repo. Ordering is symbol count descending then path in code-unit order —
a map should not reorder itself because the process locale changed.

Counts of an optional field stay **absent**, never zero, when the generation predates that
field. `calls: 0` would be a claim that the file calls nothing; the absence says the
question was never asked of that generation. The same rule applies to the two cases where a
count is not the whole story: a parse-failed file carries its `parseError`, so `symbols: 0`
reads as "unknown" rather than "empty", and a file with an unnamed heritage clause carries
`heritageUnresolved: true`, so `heritage` reads as a lower bound.

## No capability change

The lane already provides `code_repo_summary`, and its token list is what the manifest
pins. This slice changes the shape of that answer and adds no token, so the manifest stays
at `version: 4` and the pinned contract test is untouched — which is the point: the version
number tracks the immutable token surface, not every field.

## Tests

- ordering by symbol count then path, with a heavier file ahead of a lighter one;
- `calls` omitted (not `0`) for a generation written before call recording, `heritage: []`
  reported as `0` because that generation does carry the field;
- a `limit` of 1 sets both `truncated` and `filesTruncated` instead of silently shortening
  either list;
- a parse-failed file carries `parseError`, and a file with an unnamed clause carries
  `heritageUnresolved: true`, so neither reads as an empty file.
