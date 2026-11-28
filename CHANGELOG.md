# Changelog

Each release's GitHub notes are this file's section whose heading matches the tag. Add the section before tagging.

## v0.8.0 - 2026-11-29

- A linked git worktree now uses its main checkout's memory instead of a project named after the worktree folder. On real data, 6 `soundor-*` slugs from removed peer worktrees held 18 records no session could reach any more. Submodules keep their own memory. Sessions in a worktree switch to the main project's memory once the extension reloads; records already written under a worktree slug stay there until moved by hand.
- `memory_write` rejects a record over 16 KB (body plus claims), pointing history and logs to event records. On real data, 2 of 390 recent records were larger (53 KB and 20 KB). Only the input of that write is checked.
- The `concepts` field description now asks for 2-5 reusable keywords and says states without concepts are skipped by duplicate checks and merge hints; 55% of recent records had none.

## v0.7.1 - 2026-10-13

- Sensitive auto-detection now looks for secret-shaped values instead of words about secrets. Rules are a loose subset of gitleaks: provider token prefixes (`ghp_`, `sk-ant-`, `AKIA`, `xoxb-`, …), private key blocks, credentials in URLs, and `key = <high-entropy value>` assignments. Mentions like "password", "ssh" or "API token" alone no longer hide a record from injection; on real data this flags 12 of 1735 records instead of 199. Credentials written in prose need an explicit `sensitive: true`. Existing flags are recomputed only when a record is overwritten.
- `memory_write` no longer warns "marked sensitive" when the caller passes `sensitive: false`.
- README explains the `injection` modes (`message-append`, `system-prompt`, `off`).

## v0.7.0 - 2026-10-12

- `memory_write` rejects relations whose target is not an existing record in the same project, or is the record itself, before any file is written. Real data had 40 dangling relation edges (labels like `vuln-017-a`, typos, pruned targets). Existing dangling edges are not cleaned up; rewriting a record that keeps one is now refused until the relation is fixed or dropped.
- `memory_read` (full and knowledge views) lists "Referenced by": live records whose relations point at this one, grouped by relation name, up to 20. The summary view is unchanged.
- The `memory_write` description suggests common relation names (follows, extends, corrects, builds_on, refines, depends_on, related). Names are not enforced.

## v0.6.1 - 2026-10-01

- Fix the pi "Extension issues" warning on install: `@sinclair/typebox` is now a `"*"` peer dependency (provided by pi) instead of a dependency, so no second copy is installed. The pi peers use `"*"` too.
- `@biomejs/biome` moved to devDependencies; installing the extension no longer downloads it.

## v0.6.0 - 2026-09-30

Fixes found by auditing two months of real memory data (63 projects, ~1.8k records).

### Search
- `memory_search` list mode (no query) is paged: newest first, `limit` (default 50, max 200) and `page`, with a ready-to-copy call for the next page. A 370-record project dropped from ~36k to ~4.6k tokens per call.
- Cluster warnings consider state records only, show the 5 largest plus "+N more", and appear on page 1 only. They no longer suggest merging append-only events.

### Write
- `memory_write` rejects `summary` over 300 chars and `description` over 160 chars, saying where longer text belongs. Stored records are not re-checked.
- The tool description now says: state = current truth, overwrite it in place; event = a milestone, not a per-action log; no session-local details (pids, /tmp paths, idle status).
- Creating a state whose distinctive ID tokens are contained in an existing live state is rejected, naming up to 3 records to overwrite or supersede instead (`forceCreate: true` still bypasses). The old concept check missed most duplicates because concepts are rarely shared.

### Lifecycle
- Superseded records without `supersededAt` are now aged by file mtime, so the passive prune finally removes them after `pruneAfterDays`.
- The first write no longer creates default `state.identity` / `state.preferences` records.
- Read-only calls on a project with no memory no longer create its directory, catalog or concept file.

## v0.5.0 - 2026-09-15

- Cross-session update notices: at each turn boundary, changes made to project memory by another session or an external write are appended as a compact `+ ~ −` notice (message-append mode). Own writes are absorbed, pruned deletions are labeled, sensitive entries show only their id. The system prompt and cached prefix stay byte-identical.

Earlier versions: see the git history.
