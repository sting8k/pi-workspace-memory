# pi-workspace-memory

Project-scoped Markdown memory for the Pi coding agent — durable state, reports, and research as an auxiliary channel, independent from task-management systems.

## Overview

```text
 Pi session
 │
 ├─ session_start ──▶ snapshot memory context
 ├─ each turn ──────▶ inject: 5 newest state + 5 newest event records
 │                    (non-sensitive, maxTokens budget)
 │                    modes: message-append | system-prompt | off
 │
 ├─ tools — the whole lifecycle in 4
 │   memory_search ── scan every field; no query = paged list
 │   memory_read ──── @id or path → everything stored (summary = header only)
 │   memory_write ─── create | overwrite (keeps what it omits)
 │   memory_delete ── remove one record + reconcile metadata
 │
 └─ storage — per Git workspace (slug = git-root basename, `-2`, `-3`… when taken), local-only
     ~/.pi/memory-md/projects/<slug>/
     ├── records/         state.*.md  event.*.md   ← source of truth
     ├── .origin.json     the folder this memory belongs to
     └── .catalog.json    slim rebuildable index    (derived)
```

- `state` = what is true now about one topic, overwritten in place; `event` = a milestone, decision or result worth recalling, the conclusion rather than the report. Writes are identity-addressed and the path decides which: `memory_write(path="events/foo.md")` stores `records/event.foo.md` (legacy `state/`/`events/` paths remain readable).
- Cross-session updates: when another session (or any external write) changes project memory, the next turn appends a compact `+ ~ −` notice listing changed ids (message-append mode). Append-only, so the system prompt and cached prefix stay byte-identical.
- No init tool, no git layer: the first `memory_write` creates `records/` and the written record only; reads never create a project directory. A linked git worktree uses its main checkout's slug, so every worktree of a repo shares one memory (submodules keep their own). Renaming or moving a project folder needs no manual step; see below.

### Which folder owns which memory

Each project directory records the workspace root it belongs to: its path, and the folder's fingerprint (inode and creation time). When a session opens, the directory is chosen like this:

1. **Recorded for this folder** (same path, or the same folder reached by a symlink or other letter case): used as is.
2. **Recorded for a folder that is gone, with this folder's fingerprint**: the folder was renamed or moved on the same disk. The memory directory is renamed to the new slug when that name is free, its record is updated, and the session start says so once. Never when more than one directory qualifies, and never on a filesystem that reports no creation time.
3. **Otherwise by name**: the first of `<slug>`, `<slug>-2`, `<slug>-3`… that is missing or whose recorded folder is gone. A bare `<slug>` with no record (written before this existed) is taken and recorded; a numbered one with no record is skipped.

So two live folders with one name no longer share memory, and a folder that is deleted and cloned again picks its memory back up by name. Limits: a copy (`cp -R`, a second clone) is a different folder and starts empty; a session left running in a folder that was renamed away keeps its memory until the renamed folder is opened, and after that sees none and cannot write; after `mv app app-old; mkdir app` the memory stays with the path `app`; a folder on an unmounted disk counts as gone. A memory directory shared by two live folders before this existed goes to whichever opens first; delete its `.origin.json` and open the right folder first to hand it back. To hand memory over by hand, move `projects/<slug>/` to the new slug as before: a directory with no record is taken by name.

## Install

```bash
pi install git:github.com/sting8k/pi-workspace-memory
```

Local development does not need `node_modules` — runtime frontmatter support is built in:

```bash
pi -e /absolute/path/to/pi-workspace-memory/index.ts
```

## Agent workflow

```text
START: memory_search({ query: "task keywords" })
READ:  memory_read({ path: "@event.or-state-id" })
END:   memory_write({ path: "events/<topic>.md", description, summary, claims or facts })
```

Default to `event`; use `state` only for knowledge still true tomorrow. Update state in place instead of dated snapshots. Write durable findings only.

## Write semantics

`memory_write` generates compact Markdown from structured fields. The summary is stored once, in frontmatter, and the body holds only the facts block and the notes — `summary`, `claims`, `facts` (JSON scalars/arrays; nested objects flatten to dotted keys), `relations` (`@id` links to existing records in the same project; unknown or self targets are rejected), `notes` (short prose or Markdown, loaded only in full view; `content` is its old name, and notes holding the facts block markers below are refused). One machine-checkable facts block per record:

```markdown
<!-- memory:facts:v1 -->
runtime.supported_modes = ["git", "npm", "local"]
relation.follow_up -> @event.next-investigation
<!-- /memory:facts -->
```

- **Size limits** — a record is one small note: the stored file is at most 8 KB (no tolerance, measured on the file as written), and each claim, each fact value and each element of an array fact at most 600 chars. `summary` is 300 chars and `description` 160. The three char limits accept 10% over (660, 330, 176); a write beyond that is rejected and the message names every item over the limit, its length and the limit. Only the input of that write is checked, so records already on disk stay readable and have to meet the limits at their next write. States hold current truth (overwrite in place); events record milestones, decisions, or results, not per-action logs.
- **No labels** — `tags` and `concepts` are retired: not written, shown, searched, or read for the sensitive flag. A call that still passes them is written without them. A record that holds them keeps its bytes until its next overwrite, which drops both lines. Existing `.concepts.json` files are not read.
- **Overwrite keeps what it omits** — on an overwrite, `summary`, `claims`, `facts`, `relations` and `notes` that the call does not pass keep their stored value, like `lifespan` and `sensitive`; a field passed empty (`""`, `[]`, `{}`) is removed, and a field passed with a value replaces the whole field (no merge by fact key, no appending to claims). The body is kept as stored unless the call passes `facts`, `relations` or `notes`; then it is rebuilt, and a body an older version stored as raw content keeps its text but can lose its original order and headings. Every overwrite drops a body title line that repeats the stored summary or description. Only what the call passes is validated; the 8 KB record limit still covers the whole file, and its refusal names the kept fields with their sizes.
- **Overwrite receipt** — an overwrite answers with which fields were replaced, removed or kept, the claim count and the removed fact or relation keys: names and counts, no values. The line diff stays in the terminal's expanded view; fresh creates keep the plain response.
- **Sensitive** — `sensitive: true` keeps a record's line out of the injected list and the cross-session change notice; `memory_read` and `memory_search` still return it. It is set automatically only when a secret-shaped value is in a field shown without being asked for: the description or the id. A secret shape anywhere else warns and leaves the record listed. Detection follows gitleaks-style rules (provider token prefixes such as `ghp_`/`sk-ant-`/`AKIA`, private key blocks, credentials in URLs, and `key = <high-entropy value>` assignments); words like "password" or "ssh" alone do not count. An explicit `true` or `false` always wins; an overwrite that does not mention it keeps a stored flag, so `false` is how a record is unflagged.
- **Merging records** — write the merged record, then `memory_delete` the old ones. `supersedes` is no longer a write parameter; a call that still passes it hides nothing and is told so. Records an earlier version marked `supersededBy` stay hidden only while their superseder exists, deleting the superseder resurrects them, and writing to a hidden record clears the marker.
- **Similar states (state creates only)** — a new state whose ID is similar to a live one (all distinctive ID tokens of one appear in the other, ignoring the project name and tokens most states share, e.g. `arena` vs `arena-meta`) is written, and the reply names up to 3 similar records, so a split can be told from a repeat. Events are never compared.
- **Dated state IDs** — a new state with a date in its ID is refused: dates belong to events, so write under `events/` or name the state without a date. A dated state already stored can be overwritten.
- **Lifespan (states)** — a new state must say `lifespan: "standing"` (true until someone changes it: rules, preferences, architecture, environment) or `"working"` (true while the work is in flight: progress, plan, spec, handoff). An overwrite keeps the stored value. States written before this field existed have none and are treated as standing.
- **Record age** — the injected list, `memory_read`, list mode and search results show when each record was last updated (`updated 113d ago`).

### What gets removed automatically

Nothing is removed for being old. The clock is the project's own *write-days*: days on which that project wrote memory. A project nobody opens does not age, and expiry only runs for the project a session is opened in.

- **Superseded records** are deleted `pruneAfterDays` (default 14) after they were marked, in every project (checked once a day).
- **A working state** not written or read for 5 write-days gives up its reserved slot in the injected list; it stays readable and searchable, and a rewrite makes it current again.
- **Events and working states** are deleted when all of these hold: the project wrote memory on 8 days since the record was last written or read (`memory_read`, or shown in a search result); `pruneAfterDays` more calendar days have passed; the record is not in the injected list; and it is not the superseder of a hidden record. A relation pointing at it does not keep it.
- **Standing states** are never removed automatically.

Reads are kept in `.usage.json` next to the records. Tracking starts the day a project is first seen by this version, and that day counts as a touch of every record, so nothing expires before the project has 8 further write-days. Every removal is logged in `.pruned.log`. `pruneAfterDays: 0` turns all of it off.

`memory_search` hides superseded records by default (`includeSuperseded: true` to list them); list mode (no query) shows records newest first, `limit` (default 50, max 200) per `page` with a ready-to-copy next-page call. A query is matched against every field of a record. `memory_read` returns everything stored (summary and claims, then the body with facts, relations and notes); `view: "summary"` returns only the description and summary. It reads hidden records and appends a supersede note. The full view also lists "Referenced by": live records whose relations point at this one, grouped by relation name (up to 20). The catalog rebuilds entirely from frontmatter; no migration needed.

## Configuration

`~/.pi/agent/settings.json`:

```json
{
  "pi-workspace-memory": {
    "enabled": true,
    "localPath": "~/.pi/memory-md",
    "injection": "message-append"
  }
}
```

`injection` controls how memory reaches the agent:

- `message-append` (default): on the first turn, a hidden message carries the project memory list; later turns append a compact `+ ~ −` notice only when another session changed memory. The system prompt never changes, so provider prompt caching keeps working. The list itself is a session-start snapshot; `/memory-refresh` re-sends it.
- `system-prompt`: the list is rebuilt from disk every turn and appended to the system prompt, so mid-session writes show up immediately, at the cost of prompt-cache misses whenever memory changes. No cross-session notices (the list is already current).
- `off`: nothing is injected; the tools and commands still work, and the agent finds memory only through `memory_search` / `memory_read`.

The legacy `pi-memory-md` key is still honored as a fallback.

## Development

```bash
npm test
npx tsc --noEmit
npx biome check <changed-files>
```

## License

MIT
