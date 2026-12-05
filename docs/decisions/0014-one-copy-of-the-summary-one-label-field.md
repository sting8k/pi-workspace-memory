# 0014 One Copy of the Summary, One Label Field, 10% Length Tolerance

Date: 2026-12-06

## Status

Accepted. Changes 0003 (record structure) and 0008 (concept hygiene and the concept dictionary).

## Context

Measured on the real store (87 projects, about 2030 live records) and on three months of session logs:

- 1973 of the 2017 records with a summary opened their body with `# <summary>`, and 6 of the 21 without a summary opened it with `# <description>`: about 10% of all stored bytes was a second copy of a frontmatter field.
- Tags and concepts run about 5 each per record and 5.5% of bytes; about 80% of all label words already occur elsewhere in the record, and 1.1% of search hits were found only through a label. The concept dictionaries hold 8642 entries and one alias.
- Writers kept hitting the length limits: 300 chars for `summary`, 160 for `description`.

## Decision

1. **The summary is stored once.** The body of a structured write holds the facts block and the notes only, and is empty when there are neither. `memory_read` full prints the summary ahead of the body, for new records and for the ones on disk that still carry it. A raw `content` write is stored as given. Records on disk are not rewritten; they lose the duplicate when they are next overwritten.
2. **`tags` is the one label field.** A call that still passes `concepts` has those values normalized and added to its tags; nothing new is stored under `concepts`. The concept dictionary, its aliases, the hygiene rejects and the duplicate-concept hints are removed, and `.concepts.json` files are left on disk unread. Records written earlier keep their stored `concepts`, which are read, shown and searched together with their tags. The catalog is version 7, with one folded `tags` list and no `concepts`; it rebuilds itself from the records.
3. **The published length limits stay 300 and 160, with 10% tolerance.** A write is accepted up to 330 and 176 and rejected beyond, naming the length, the limit and the accepted maximum.

## Alternatives Considered

1. **Rewrite the records on disk to drop the duplicate summary** (about 1960 files for 10% of 5.6 MB): rejected, every record would be touched for little, and expiry removes many of the old events anyway.
2. **Migrate stored `concepts` into `tags` in the files**: same reason; folding them at read time costs nothing and keeps the files untouched.
3. **Carry an old record's stored concepts into its tags when it is overwritten**: rejected. An overwrite stores the labels of that call, like every other field; carrying them over would make a label impossible to remove and would be the only field with merge-on-write.
4. **Raise the published limits to 330 and 176**: rejected by the user; the number an agent reads stays round, the tolerance only absorbs an overshoot.

## Consequences

Positive:

- About 10% fewer stored bytes for every new record, and one place that holds the summary.
- One label concept to explain and one field to fill; no dictionary files, no alias bookkeeping, no write that fails on a label.
- A slightly long summary or description no longer costs a rejected write and a resend.

Tradeoffs:

- Records on disk keep their duplicate summary until they are next written.
- A search hit on a summary word now reports `summary` only, where it also reported `content` before.
- The merge receipt reports labels not carried over as tags, not as concepts.
- Normalized concept spellings fold into tags, so a record can hold both `My Tag` (as given) and `my-tag` (folded from a concept).
- Nothing enforces 2-5 labels or rejects a hash-like one any more; the schema text asks for short keywords.
