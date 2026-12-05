# 0015 A Record Is One Small Note

Date: 2026-12-06

## Status

Accepted. Tightens the record limit introduced in 0003 and the field limits of 0014.

## Context

Measured on the real store (2042 live records) and on the session logs:

- 1994 records are small notes; 46 are over 8 KB. The large ones are work ledgers and long reports whose bulk is detail that lives in the repository or the logs, with a few lasting rules buried inside them.
- The limit in force was 16 KB measured on the body plus the claims, not on the stored file, so the number in the rejection was not the number `ls -l` shows.
- Nothing bounded a single claim or fact value, so one paragraph-long claim could hold most of a record.

The user ruled that a record is one small note (`@state.ruling-records-stay-small`): the oversized records are an architecture problem, not something to patch by hand or to solve by raising the cap. He approved 8 KB and 600 characters.

## Decision

1. **The stored file is at most 8 KB**, measured on the serialized record (frontmatter plus body) just before it is written and before any supersede marking, so the size in the message is the size on disk. No tolerance.
2. **Each claim and each fact value is at most 600 characters as stored**, with the same 10% tolerance as `summary` and `description` (660 accepted). An array fact is measured per element: a list of commands or test names is one fact of short values, and the record limit bounds the total.
3. **One rejection names every item over the limit** with its length and the limit, so a resend does not discover them one failed write at a time. The guidance is: a claim or a fact is one statement, split it or name the place the detail already lives; a record keeps what is current, each lasting rule gets its own record.
4. **A record over the limit is named where it is already printed.** Direct file edits are not blocked: the large records on the store grew through an edit tool or a shell redirect, which never reach these checks. The cross-session change notice and `memory_read` say when a record's stored file is over the limit, with its size, the limit and one sentence (`memory_write` refuses it at this size). The size comes from the stat the catalog already holds; no file is read for it, and the injected list at session start is untouched. The notice is emitted once per prompt, at a turn boundary, never mid-run.
5. **The notice baseline advances per record.** A session absorbs only the records it changed through a `memory_*` tool, which report their ids; every other change, including the session's own direct file edit, is reported once at the next prompt even when a tool write happened in the same turn. Before, the whole catalog signature was re-read at the end of any turn with a tool write, which swallowed such an edit.
6. **Records already on disk are untouched** and never re-checked on read, search or injection. A record over the limit meets it at its next `memory_write`, like any write. There is no separate path for that case: a write replaces the whole record, so only the new size is checked.

## Alternatives Considered

1. **Raise the cap to fit the ledgers**: rejected by the user; it keeps the ledgers and loses the rule that a record is a note.
2. **Rewrite or split the 46 oversized records now**: rejected for this change; it is an architecture question and a separate brief.
3. **Measure the record as body plus claims, as before**: rejected, the number did not match the stored file, and frontmatter is a real part of the record's size.
4. **Measure an array fact as its whole stored line**: rejected, it would reject small records whose one fact is a list of short values.
5. **A separate, gentler message when the record on disk is already oversized**: rejected, it is the same rejection with the same way out.
6. **Block direct file edits of a record, or check the per-item limits on disk**: rejected by the user; the warning is enough, and only the record limit is cheap to check from the catalog's stat.
7. **Warn about oversized records in the injected list at session start**: rejected, the existing oversized records are mostly dead and the list is for what to read, not for maintenance.

## Consequences

Positive:

- The rejection is sized in the same bytes the user and `ls -l` see.
- A long claim or fact is caught as the item it is, naming all of them at once.
- Records stay the size the injected list and a read are built for.

Tradeoffs:

- Replayed against the logged `memory_write` calls of October to December, some calls that succeeded before would now be rejected and have to be resent as several records or with the detail left where it lives; the numbers are in the handback for this change.
- A caller that writes a long report as one record has to decide what the record keeps; the tool does not split it and does not verify the place a claim names.
- The 46 records already over the limit keep their size until someone writes them again; until then each is named in the change notice when it changes and in every read of it.
- A session that writes a record through `memory_write` and then edits the same record's file directly in the same turn sees nothing about that edit, the size warning included: the id was absorbed. Editing a different record is reported.
