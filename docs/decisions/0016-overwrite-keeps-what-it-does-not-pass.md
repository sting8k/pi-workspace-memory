# 0016 An Overwrite Keeps What It Does Not Pass, and Answers With a Receipt

Date: 2026-12-06

## Status

Accepted. Changes the write semantics of 0003 and the overwrite reply of 0009.

## Context

Measured on 876 logged `memory_write` overwrites (October to December 2026):

- 53 overwrites (6.1%) lost a stored field because the call did not pass it: claims 20, notes 19, relations 16, facts 9. About half of those claims and relations were written back later, so the loss was not intended.
- A fact key disappeared in 44% of overwrites, so facts cannot be merged by key; `description` changed in 75%, so it stays required.
- An overwrite returned a median 4.5 KB of diff against 1.9 KB of input, read by the agent that had just written the record.
- `tags`, `lifespan` and `sensitive` were already kept when not passed, so the tool had two rules.

On a real store of 2046 records: 268 stored summaries are longer than today's 330-char limit and 48 small records hold an item over 660, almost all written before the limits existed; 1974 bodies open with `# <summary>`; 97 stored relations point at no current record.

## Decision

1. **A content field the call does not pass is kept.** On an overwrite, `summary`, `claims`, `facts`, `relations` and `notes` keep their stored value. A field passed empty (`""`, `[]`, `{}`) is removed; a field passed with a value replaces the whole field: no merge by fact key, no appending to claims. `description` stays required, and a create is unchanged.
2. **Only this write's input is validated.** The item limit, the summary length, relation targets and facts validation look at what the call passed; a kept value is carried as stored, the way a stored value has never been re-checked. The record limit is the exception, since it is about the file: it covers kept fields too, and its refusal names each kept field with its size and says that an empty value removes one, because a kept field the call never saw can be the bulk of the record.
3. **The body is kept as stored unless a body field is passed.** When the call passes `facts`, `relations` or `notes`, the body is rebuilt from the passed fields and the stored values of the others. The stored body is split into the facts block, the title line of point 4, the `## Notes` heading (this plugin's own marker, dropped wherever it stands first so the rebuild does not double it), and the rest as notes. Text is carried, its place and heading may change: prose that stood before the facts block comes back after it under `## Notes`, so a body written as raw `content` keeps its text but not its order. Kept facts are carried in meaning, not byte for byte.
4. **Every overwrite drops a body title line equal to `# <stored summary>` or `# <stored description>`**, whether or not a body field is passed. Both values live in frontmatter, so the line is a duplicate; left in place it goes stale as soon as the summary changes, and a later body write would carry the old text into the notes for good. Any other first-line title is text and stays.
5. **A kept relation is carried whether or not its target still exists.** It is not this write's input. A passed relation is validated as before.
6. **The overwrite reply is a receipt.** The agent-facing text names the fields replaced, removed or kept, the claim count before and after, and the removed fact and relation keys: names and counts, never values or claim text, with a long list of names capped by a count of the rest. The line diff stays in `details` and is drawn in the terminal's expanded view, which the model never receives. A create has no receipt.

## Alternatives Considered

1. **Merge facts by key, or append to claims**: rejected; 44% of overwrites remove a fact key, so a merge would resurrect what the writer dropped.
2. **Validate kept values too** (the first draft of this decision): rejected after counting the store; it would refuse writes that never touched the over-long value (268 summaries, 48 records).
3. **Drop a kept relation whose target is gone**: rejected; carrying it keeps the rule "nothing stored is lost unless its field was passed".
4. **Keep the raw body's exact order and headings when rebuilding**: rejected; it buys exact bytes for a shape the write is already changing, at the cost of more code.
5. **Shorten the diff instead of replacing it**: rejected; the agent does not need its own text back, and the receipt answers the question it had ("what did this write change").

## Consequences

Positive:

- An update sends only what changes, and no field is lost by omission.
- One rule for every field of a record, instead of "tags are kept, claims are not".
- The reply does not grow with the record: names and counts only.
- Legacy records stop carrying a second copy of their summary at their next overwrite.

Tradeoffs:

- Removing a field now takes an explicit empty value; an agent that used to drop a field by omission learns this from the record-limit refusal, which names the kept fields.
- An old over-long claim or summary survives partial updates (48 records, mostly write-once reports) until something passes that field.
- A record whose kept body is already over 8 KB cannot be written again without passing an empty or smaller body field.
