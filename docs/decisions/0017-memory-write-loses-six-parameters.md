# 0017 memory_write Loses Six Parameters, and the Guards That Trapped or Pinned Are Loosened

Date: 2026-12-07

## Status

Accepted. Changes the write schema of 0003 and 0010, the compaction of 0009, the label rule of 0014 and the expiry rule of 0011.

## Context

Measured on 2903 logged `memory_write` calls since 2026-09-01 and on the real store:

- `kind` equalled what the path says in 1080 of 1082 calls; the other two were a wrong folder and a misspelt value. `concepts` was the old name of `tags`.
- `tags`: of 158 records opened right after a search that returned them, 1 matched only through a label. The Tags lines were about 410 of 2869 chars of the injected list.
- `content`: 93 calls, 32 refused for being mixed with `facts`, `relations` or `notes`. It was report prose with headings, which `notes` can hold.
- `forceCreate`: 76 calls, 3 since November. The similar-ID refusal it bypassed refused `state.auth-jwt` while `state.auth` existed, blocking the splitting 0015 asks for.
- `supersedes`: 233 calls, 11 since November, and 81 refusals "cannot supersede itself". A write plus `memory_delete` does the same job.
- Relations pinned expiry: 61 expirable records were pointed at by a state that never expires, 361 by other expirable records, and two that pointed at each other never went.

## Decision

1. **`kind`, `concepts`, `tags`, `forceCreate`, `content` and `supersedes` leave the schema and the tool text.** Pi 1.8.0 passes an argument outside the schema through to `execute` (the schema does not forbid extra keys), so an older prompt still works: `kind`, `concepts`, `tags` and `forceCreate` are ignored without a message; `content` is taken as `notes`, and refused only when passed with `notes`; `supersedes` is not applied, and the reply says so and names `memory_delete`.
2. **The path decides the lifecycle.**
3. **A similar new state is written, with a note** naming up to three similar records. The dated-ID refusal applies only when nothing is stored at the target, legacy path included, so stored dated states can be overwritten; its message points at `events/` or a name without a date. Both checks now use the same test of "nothing stored at the target", so an overwrite at a legacy `state/` path is no longer compared with its own catalog entry and refused as similar to itself.
4. **A relation does not keep a record from expiring.** Still kept: a record in the injected list and the superseder of a tombstone.
5. **Notes take short Markdown.** Notes holding the plugin's own facts block markers are refused, however they arrive, because the markers would be parsed as the record's facts. The claim-or-fact warning is quiet when the record has notes; the long-text warning reads the notes this call passed.
6. **Labels are retired**: not written, shown, searched, or read for the automatic sensitive flag, which now reads the description and the id. The catalog loses the field, and its version goes to 8.
7. **No existing record file is rewritten by the new version.** An old record keeps its bytes, retired fields included, until an agent overwrites it through the tool; that overwrite drops the `tags` and `concepts` lines.

## Alternatives Considered

1. **Keep `forceCreate` and the similar-ID refusal**: rejected; the refusal blocks splitting, and with `forceCreate` gone it would leave no way through.
2. **Refuse a retired parameter with a message**: rejected for the four that change nothing when ignored; kept as a one-line note for `supersedes`, since without it the agent believes the old record is hidden.
3. **Keep `tags` as search terms only**: rejected; 1 of 158 searched-then-opened records depended on a label, against 14% of the injected list.
4. **Remove the tombstone reading and sweep now**: deferred to a second stage, once the three stored tombstones are gone.
5. **Neutralise the facts markers inside notes instead of refusing them**: rejected; it changes the agent's text silently.

## Consequences

Positive:

- The tool definition is shorter, and the parameters left are the ones calls use.
- Splitting a state works without a bypass flag; stored dated states can be updated.
- Unused records expire even when something points at them.

Tradeoffs:

- A relation can point at a record that expiry removed; it stays in the body as text, as the 94 relations whose target was already gone do.
- A record found only through a label is no longer found (1 of 158 in the sample).
- Old and new sessions rebuild each other's catalog (version 7 against 8) each time the other one wrote it last: on the real store about 10 ms for the largest project (291 records, warm file cache), 0.3 ms at the median. The rebuild rewrites no record and raises no change notice.
