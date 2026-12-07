# Changelog

Each release's GitHub notes are this file's section whose heading matches the tag. Add the section before tagging.

## v0.9.0 - 2026-12-07

Reload pi after updating. The update rewrites no record file; each project's catalog is rebuilt the first time it is opened.

### Lifecycle
- A new state must pass `lifespan`: `standing` (a rule, preference or architecture fact; never removed) or `working` (work in flight). States written earlier have none and are treated as standing.
- Events and working states are deleted once the project has written memory on 8 days since the record was last written or read, and `pruneAfterDays` (default 14) more days have passed. A record in the injected list is kept. Removals go to `.pruned.log`; `pruneAfterDays: 0` turns this off.
- A working state not written or read for 5 of the project's write-days gives up its reserved slot in the injected list.
- Reads are tracked per project in `.usage.json`. Tracking starts when this version first opens a project, so nothing expires before that project has 8 more write-days.
- Superseded records are swept in every project once a day, not only in the open one.
- The injected list, `memory_read`, list mode and search results show how long ago each record was updated.

### Projects
- Memory follows its folder when the folder is renamed or moved on the same disk. Two folders with the same name no longer share one memory: the second gets `<slug>-2`. Each project directory records its folder in `.origin.json`.

### `memory_write`
- An overwrite keeps `summary`, `claims`, `facts`, `relations` and `notes` when the call does not pass them. A field passed empty is removed. `description` is still required.
- An overwrite replies with a receipt (fields replaced, removed and kept), then a line diff of the changed lines only: one hunk per changed place, no unchanged lines. A reply's diff is capped at 16 KB.
- A stored record is at most 8 KB (was 16 KB, checked on input only), and each claim or fact value at most 600 chars. `summary` (300) and `description` (160) keep their limits. The three char limits accept 10% over.
- Six parameters are removed: `kind`, `concepts`, `tags`, `forceCreate`, `content`, `supersedes`. A call that still passes one is not refused: `content` is stored as `notes`, `supersedes` hides nothing and the reply points to `memory_delete`, and the other four are ignored.
- Labels are retired. `tags` and `concepts` are not written, shown or searched, and `.concepts.json` is no longer read. A stored record keeps its label lines until its next overwrite. A query that matched a record only through a label no longer finds it.
- A new state whose ID is similar to an existing one is written, and the reply names the similar records. Before, the write was refused.
- A dated state ID is refused on create only. A stored one can be overwritten.
- The summary is stored once, in frontmatter.
- The sensitive flag is set automatically only for a secret-shaped value in the description or id. Anywhere else the write warns and the record stays listed.
- Notes that contain the facts-block markers are refused.
- The cross-session change notice names a record that grew past 8 KB outside the tool.

### Read and search
- `memory_read` shows claims in the default view. `knowledge` is accepted as an old name for `full`.
- `memory_search` no longer takes `searchIn`; a query is matched against every field. List mode no longer prints cluster warnings.

## v0.8.0 - 2026-11-29

- A linked git worktree now uses its main checkout's memory instead of a project named after the worktree folder. Before, records written from a worktree were stranded once the worktree was removed. Submodules keep their own memory. Sessions in a worktree switch to the main project's memory once the extension reloads; records already written under a worktree slug stay there until moved by hand.
- `memory_write` rejects a record over 16 KB (body plus claims), pointing history and logs to event records. Only the input of that write is checked.
- The `concepts` field description now asks for 2-5 reusable keywords and says states without concepts are skipped by duplicate checks and merge hints.

## v0.7.1 - 2026-10-13

- Sensitive auto-detection now looks for secret-shaped values instead of words about secrets. Rules are a loose subset of gitleaks: provider token prefixes (`ghp_`, `sk-ant-`, `AKIA`, `xoxb-`, …), private key blocks, credentials in URLs, and `key = <high-entropy value>` assignments. Mentions like "password", "ssh" or "API token" alone no longer hide a record from injection. Credentials written in prose need an explicit `sensitive: true`. Existing flags are recomputed only when a record is overwritten.
- `memory_write` no longer warns "marked sensitive" when the caller passes `sensitive: false`.
- README explains the `injection` modes (`message-append`, `system-prompt`, `off`).

## v0.7.0 - 2026-10-12

- `memory_write` rejects relations whose target is not an existing record in the same project, or is the record itself, before any file is written. Existing dangling edges are not cleaned up; rewriting a record that keeps one is now refused until the relation is fixed or dropped.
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
