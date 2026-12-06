# pi-workspace-memory

Project-scoped Markdown memory for the Pi coding agent: small records of state and events that a later session needs and cannot get from the repo. It is independent from task-management systems.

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
     ├── .usage.json      when each record was last read
     └── .catalog.json    slim rebuildable index    (derived)
```

- `state` is what is true now about one topic, overwritten in place. `event` is a milestone, decision or result worth recalling: the conclusion, not the report. The path decides which: `memory_write({ path: "events/foo.md" })` stores `records/event.foo.md`. Files at legacy `state/` and `events/` paths remain readable.
- When another session changes project memory, the next turn appends a compact `+ ~ −` notice listing the changed ids (message-append mode). The notice is appended, so the system prompt and cached prefix stay byte-identical.
- There is no init tool and no git layer. The first `memory_write` creates the project directory; reads never do. Every worktree of a repo shares one memory; submodules keep their own.

## Install

```bash
pi install git:github.com/sting8k/pi-workspace-memory
```

Local development does not need `node_modules`:

```bash
pi -e /absolute/path/to/pi-workspace-memory/index.ts
```

## Agent workflow

```text
START: memory_search({ query: "task keywords" })
READ:  memory_read({ path: "@event.or-state-id" })
END:   memory_write({ path: "events/<topic>.md", description, summary, claims or facts })
```

Default to `event`; use `state` only for knowledge still true tomorrow. Update a state in place instead of writing dated snapshots. Write durable findings only.

## Records

`memory_write` takes a `path`, a `description`, and any of the fields below. The description, summary and claims are stored in frontmatter; facts, relations and notes in the body.

| Field | Holds | Limit |
|---|---|---|
| `description` | the line every session sees in the injected list | 160 chars |
| `summary` | one sentence for compact reads | 300 chars |
| `claims` | one statement each | 600 chars each |
| `facts` | key to scalar or array; nested objects flatten to dotted keys | 600 chars per value or array element |
| `relations` | name to the `@id` of another record in the same project | the target must exist |
| `notes` | short prose or Markdown, returned only by the full view | may not contain the facts block markers |
| `lifespan` | `standing` or `working`, states only | required on a new state |
| `sensitive` | `true` keeps the record's line out of the injected list and the change notice | |

Facts and relations share one machine-checkable block per record:

```markdown
<!-- memory:facts:v1 -->
runtime.supported_modes = ["git", "npm", "local"]
relation.follow_up -> @event.next-investigation
<!-- /memory:facts -->
```

- **Size:** the stored file is at most 8 KB. The char limits accept 10% over (176, 330, 660); a write beyond that is rejected, and the message names each item over its limit. The char limits apply to what a write passes, so records already on disk stay readable; the 8 KB limit covers the whole stored file.
- **Lifespan:** `standing` is true until someone changes it (rules, preferences, architecture, environment). `working` is true while the work is in flight (progress, plan, spec, handoff). An overwrite keeps the stored value. A state stored without one is treated as standing.
- **Overwrite:** a field the call does not pass keeps its stored value. A field passed empty (`""`, `[]`, `{}`) is removed. A field passed with a value replaces the whole field; facts are not merged by key. `description` is always required. The reply is a receipt: the fields replaced, removed and kept, the claim count, and the removed fact or relation keys. The line diff stays in the terminal's expanded view.
- **Sensitive:** `memory_read` and `memory_search` still return a sensitive record. The flag is set automatically only when a secret-shaped value is in the description or the id; a secret shape anywhere else warns and leaves the record listed. Detection follows gitleaks-style rules: provider token prefixes such as `ghp_`, `sk-ant-` and `AKIA`, private key blocks, credentials in URLs, and `key = <high-entropy value>` assignments. Words like "password" alone do not count. An explicit `true` or `false` always wins, and an overwrite that omits the field keeps the stored flag.
- **State IDs:** a new state whose ID is similar to a live one (for example `arena` and `arena-meta`) is written, and the reply names up to 3 similar records. A new state with a date in its ID is refused, because dates belong to events. A dated state already stored can be overwritten.
- **Merging:** write the merged record, then `memory_delete` the old ones.
- **Retired parameters:** `kind`, `concepts`, `tags`, `forceCreate`, `content` and `supersedes`. A call that still passes one is not refused. `content` is stored as `notes`, `supersedes` hides nothing and the reply says so, and the others are ignored. Stored `tags` and `concepts` lines are dropped at the record's next overwrite. A record marked `supersededBy` by an earlier version stays hidden while its superseder exists.

Rationale and edge cases are in `docs/decisions/0014` to `0017`.

## Read and search

- `memory_search` matches a query against every field of a record. Without a query it lists records newest first, `limit` (default 50, max 200) per `page`, with a ready-to-copy call for the next page. Superseded records are hidden unless `includeSuperseded: true`.
- `memory_read` returns everything stored: summary and claims, then the body with facts, relations and notes. `view: "summary"` returns only the description and summary. It also reads hidden records and says what superseded them. The full view lists "Referenced by": up to 20 live records whose relations point at this one.
- The injected list, `memory_read`, list mode and search results show when each record was last updated (`updated 113d ago`).
- The catalog rebuilds entirely from frontmatter, so no migration is needed.

## What gets removed automatically

Nothing is removed for being old. The clock is the project's own *write-days*: days on which that project wrote memory. A project nobody opens does not age, and expiry runs only for the project a session is opened in.

- **Events and working states** are deleted when all of these hold: the project wrote memory on 8 days since the record was last written or read (`memory_read`, or shown in a search result); `pruneAfterDays` more calendar days have passed; the record is not in the injected list; and it is not the superseder of a hidden record. A relation pointing at it does not keep it.
- **A working state** not written or read for 5 write-days gives up its reserved slot in the injected list. It stays readable and searchable, and a rewrite makes it current again.
- **Standing states** are never removed automatically.
- **Superseded records** are deleted `pruneAfterDays` after they were marked, in every project, checked once a day.

Tracking starts the day this version first sees a project, and that day counts as a touch of every record, so nothing expires before the project has 8 further write-days. Every removal is logged in `.pruned.log`. `pruneAfterDays: 0` turns all of it off.

## Which folder owns which memory

Each project directory records the workspace root it belongs to in `.origin.json`: the path, and the folder's fingerprint (inode and creation time). When a session opens, the directory is chosen like this:

1. **Recorded for this folder** (same path, or the same folder reached by a symlink or other letter case): used as is.
2. **Recorded for a folder that is gone, with this folder's fingerprint:** the folder was renamed or moved on the same disk. The memory directory is renamed to the new slug when that name is free, and the session start says so once. Never when more than one directory qualifies, and never on a filesystem that reports no creation time.
3. **Otherwise by name:** the first of `<slug>`, `<slug>-2`, `<slug>-3`… that is missing or whose recorded folder is gone. A bare `<slug>` with no record is taken and recorded; a numbered one with no record is skipped.

Two live folders with the same name get separate memories, and a folder that is deleted and cloned again picks its memory back up by name. A copy (`cp -R`, a second clone) is a different folder and starts empty. To hand memory over by hand, move `projects/<slug>/` to the new slug and delete its `.origin.json`: a directory with no record is taken by name. More edge cases are in `docs/decisions/0013-memory-follows-its-folder.md`.

## Configuration

`~/.pi/agent/settings.json`, with the defaults:

```json
{
  "pi-workspace-memory": {
    "enabled": true,
    "localPath": "~/.pi/memory-md",
    "injection": "message-append",
    "pruneAfterDays": 14,
    "systemPrompt": { "maxTokens": 10000 }
  }
}
```

`injection` controls how memory reaches the agent:

- `message-append` (default): on the first turn, a hidden message carries the project memory list; later turns append a compact `+ ~ −` notice only when another session changed memory. The system prompt never changes, so provider prompt caching keeps working. The list is a session-start snapshot; `/memory-refresh` re-sends it.
- `system-prompt`: the list is rebuilt from disk every turn and appended to the system prompt, so mid-session writes show up immediately, at the cost of prompt-cache misses whenever memory changes. There are no cross-session notices, because the list is already current.
- `off`: nothing is injected. The tools and commands still work, and the agent finds memory only through `memory_search` and `memory_read`.

`systemPrompt.maxTokens` caps the injected list. The legacy `pi-memory-md` key is still honored as a fallback.

## Development

```bash
npm test
npx tsc --noEmit
npx biome check <changed-files>
```

## License

MIT
