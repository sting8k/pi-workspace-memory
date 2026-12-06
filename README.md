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
 └─ storage — per workspace root (nearest .git, else the cwd), local-only
     ~/.pi/memory-md/projects/<slug>/     slug = root folder name; `-2`, `-3`… when taken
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

Facts and relations are stored in one block per record:

```markdown
<!-- memory:facts:v1 -->
runtime.supported_modes = ["git", "npm", "local"]
relation.follow_up -> @event.next-investigation
<!-- /memory:facts -->
```

- **Size:** a stored record is at most 8 KB. The char limits accept 10% over; beyond that the write is rejected and the message names each item. Records already on disk stay readable.
- **Lifespan:** `standing` holds until someone changes it (rules, architecture). `working` holds while the work is in flight (progress, plan). A state stored without one counts as standing.
- **Overwrite:** a field not passed is kept, a field passed empty is removed, and a field passed with a value replaces the whole field. `description` is always required. The reply is a receipt of what was replaced, removed and kept.
- **Sensitive:** set automatically only for a secret-shaped value in the description or id (gitleaks-style rules; a word like "password" alone does not count). Elsewhere the write warns. An explicit `true` or `false` wins. `memory_read` and `memory_search` still return the record.
- **State IDs:** a new state with an ID similar to a live one is written, and the reply names the similar records. A new state with a date in its ID is refused; write it under `events/`.
- **Merging:** write the merged record, then `memory_delete` the old ones.
- **Retired parameters:** `kind`, `concepts`, `tags`, `forceCreate`, `content`, `supersedes`. A call that still passes one is not refused; `CHANGELOG.md` (v0.9.0) says what happens to each.

Rationale and edge cases are in `docs/decisions/0014` to `0017`.

## Read and search

- `memory_search` matches a query against every field of a record. Without a query it lists records newest first, `limit` (default 50, max 200) per `page`, with a ready-to-copy call for the next page. Superseded records are hidden unless `includeSuperseded: true`.
- `memory_read` returns everything stored: summary and claims, then the body with facts, relations and notes. `view: "summary"` returns only the description and summary. It also reads hidden records and says what superseded them. The full view lists "Referenced by": up to 20 live records whose relations point at this one.
- The injected list, `memory_read`, list mode and search results show when each record was last updated (`updated 113d ago`).
- The catalog rebuilds entirely from frontmatter, so no migration is needed.

## What gets removed automatically

Age is counted in the project's own *write-days*: days on which that project wrote memory. A project nobody opens does not age.

| Record | What happens |
|---|---|
| Event, working state | deleted after 8 write-days without a write or read, plus `pruneAfterDays` (default 14) calendar days. Kept while it is in the injected list; a relation pointing at it does not keep it. |
| Working state | after 5 idle write-days it gives up its reserved slot in the injected list and stays readable |
| Standing state | never removed |
| Superseded record | deleted `pruneAfterDays` after it was marked |

A read is a `memory_read` or a search hit. Tracking starts when this version first opens a project, so nothing expires before 8 further write-days. Removals are logged in `.pruned.log`, and `pruneAfterDays: 0` turns all of it off. Details are in `docs/decisions/0011` and `0017`.

## Which folder owns which memory

The workspace root is the nearest folder with a `.git`, or the current folder when there is none. Its slug is the folder name in lowercase, with other characters turned into `-`. Each memory directory records its root in `.origin.json`: the path, and the folder's inode and creation time. When a session opens:

1. A directory recorded for this folder is used.
2. A directory whose recorded folder is gone, and which carries this folder's inode and creation time, follows the rename or move (same disk). It is renamed to the new slug when that name is free.
3. Otherwise the first of `<slug>`, `<slug>-2`, `<slug>-3`… that is unused, or whose recorded folder is gone.

So a renamed folder keeps its memory, two folders with the same name get separate memories, and a copy (`cp -R`, a second clone) starts empty. To hand memory over by hand, move `projects/<slug>/` to the new slug and delete its `.origin.json`. Edge cases are in `docs/decisions/0013-memory-follows-its-folder.md`.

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
