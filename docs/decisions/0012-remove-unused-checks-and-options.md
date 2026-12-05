# 0012 Remove Checks That Never Fire and Options Nobody Picks

Date: 2026-12-06

## Status

Accepted. Changes parts of 0008 (alias expansion in concept search), 0009 (ID-family route, concept containment) and 0010 (cluster warnings).

## Context

Three months of session logs (September to December 2026) were mined for how each mechanism was used. Calls nested inside codemode are not in the count.

| Mechanism | Use in the logs |
|---|---|
| ID-family auto-route (`-v2`, `-final`, date suffix) | fired 0 times |
| Concept-containment reject | fired 0 times |
| Cluster warnings in list mode | list mode called 16 times, warning shown once, no merge followed |
| `searchIn` (8 values) | 17 of about 356 searches named a field (`id` 11, `description` 3, `tags` 1, `content` 1); `concepts` 0 |
| `memory_read` views | `full` or default 434, `knowledge` 227, `summary` 119 |
| `systemPrompt.includeProjects`, frontmatter `limit` | declared, read nowhere |

`full` did not print claims or concepts, which live in frontmatter, so the default read of a record returned less than `knowledge` did (median 874 against 1839 characters over the 2033 live records).

## Decision

1. **Pre-write dedup is one check.** A new state whose distinctive ID tokens are contained in a live state's ID is rejected with up to 3 candidates. The ID-family route and the concept-containment reject are removed. `forceCreate` and a non-empty `supersedes` still skip the check.
2. **List mode lists.** Cluster warnings are removed.
3. **A search covers every field.** `searchIn` is removed, together with the concept-only path (query normalization against the dictionary, alias-family expansion).
4. **`memory_read` returns everything stored.** `full` prints concepts and claims ahead of the body. `summary` is unchanged. `knowledge` is accepted as an old name for `full`.
5. **The two unread settings are removed.**

Kept, because they do fire or were ruled on: the similar-ID reject (11 rejects), dated-state refusal, `supersedes`, `memory_delete`, the overwrite diff, the injected list and the cross-session change notice.

## Evidence

Run on a copy of the real store (87 projects, 2033 live records):

- Every distinct query in the logs (1335) against every project, old engine with `searchIn: "all"` against the new one: 116145 runs, 67949 with hits, 0 differences in hit order, match count, matched fields or snippet.
- New `full` contains every claim, concept, summary and body of every record. Median size 1941 characters (old `full` 874, old `knowledge` 1839). `summary` output is byte-for-byte the same size.
- The host accepts a call that still passes `searchIn` or `view: "knowledge"` (checked against pi 1.6.0's argument validator); `searchIn` is ignored.

## Consequences

- A default `memory_read` returns about twice the characters it did, because claims are now in it. That is the content agents were already asking for through `knowledge`.
- A caller that still passes a narrow `searchIn` gets an all-field search. All earlier matches still match, but only the top 10 are returned, so some can be pushed out by matches in other fields. Before July 2026 `searchIn: "content"` was common (378 logged calls); since September it was passed once.
- Concept aliases still resolve when a record is written. Searching by a canonical concept no longer also finds records stored under an alias that was converted later; one alias exists across all 87 projects.
- A state written as `foo-v2` next to `foo` is now rejected as similar instead of silently overwriting `foo`.
- `addConceptAlias` has had no caller outside tests since 0010 and is left as is.
