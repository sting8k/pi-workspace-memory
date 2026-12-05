# 0011 Lifespan Declared at Write, Expiry of Unused Records

Date: 2026-12-05

## Status

Accepted.

## Context

An audit of the real store (87 projects, 2203 records) showed that the only exit for a record was an explicit `supersedes`, and agents used it for 21 of 529 records created since October. 674 of 767 live states were never rewritten after their creation day, and no output showed a record's age.

Three measurements shaped the design:

1. **Age alone cannot retire a state.** Replaying "a state untouched for 5 project write-days loses its injected slot" on real data changed 14 slots; read by hand, 9 were finished work and 5 were valid rules or current facts, including two user rules and a 9-day-old scope rule. No threshold separated the two groups.
2. **"Never read" cannot retire a state either.** Read history rebuilt from session logs (1367 `memory_read` calls matched to records) showed 4 of 5 known-valid rules were never opened after the day they were written: a rule works through its one-line description in the injected list.
3. **Records are read while fresh.** 95% of reads came within 28 days of creation; 34 of 1367 came after a gap of 5 or more project write-days and none after 20 or more.

## Decision

1. **A new state declares `lifespan`: `standing` or `working`.** Only the writer knows which it is. The field is required on create (rejected with a hint when missing), kept on overwrite, and absent on older records, which are treated as standing.
2. **Idleness is counted in project write-days**, the days on which that project wrote memory, not in calendar days. A project that is not being worked on does not age.
3. **A record's last touch** is the latest of its last write, its last read (`memory_read` or appearing in a search result), and the day tracking began for the project. Reads live in a per-project sidecar, `.usage.json`; record files are never rewritten for tracking.
4. **A working state idle for 5 write-days is settled**: it holds no reserved slot in the injected list and only fills leftover room. Nothing is deleted at this step.
5. **Events and working states idle for 8 write-days are deleted** once `pruneAfterDays` more calendar days have passed, unless the record is in the injected list or a live record points at it (a relation target, or the superseder of a tombstone). Standing states never expire.
6. **Expiry runs only for the project being opened.** Superseded tombstones, which were replaced explicitly, are now swept in every project once a day.
7. **Every output shows record age**: injected list, `memory_read`, list mode, search results.
8. **Everything is derived at read time** from the catalog and the sidecar, like the existing superseded-hiding. No marker is written into records, so there is nothing to migrate or repair if a threshold changes.

## Alternatives Considered

1. Retiring states by age or by project activity alone: rejected on measurement 1.
2. Retiring anything never read: rejected for states on measurement 2; kept for events and working states, where being unread and not shown means the record has no effect on any session.
3. Defaulting `lifespan` instead of requiring it: a `working` default is alternative 1 again; a `standing` default leaves the mechanism to voluntary use, which `supersedes` shows agents do not do.
4. An LLM pass that summarizes or merges old records: rejected, it costs model calls and review for a problem deterministic rules can bound.
5. Classifying the 767 existing states in one pass: not done; they stay unclassified and are treated as standing until someone rewrites them with a lifespan.

## Consequences

Positive:

- Records leave without anyone having to remember to remove them, and the agent's only added work is one enum on a state create.
- A project nobody opens loses nothing: expiry runs only when it is opened, and idleness is counted in its own write-days. Records that had already gone 8 write-days unused before it went quiet are removed at the next open.
- The first open of an existing project deletes nothing but explicit tombstones, because the start of tracking counts as a touch.

Tradeoffs:

- Deletion is final. A record nobody opened for 8 write-days may still have been wanted later; the read history covers five months and cannot show rare lookups after longer gaps.
- Existing states are untouched by expiry until they are rewritten with a lifespan.
- Agents may declare every state `standing`, which makes decisions 4 and 5 idle for states. The share of `standing` among new states is the number to watch.
- `memory_write` gained a parameter and state creates without it now fail once.

## Why 8 Write-Days

Replayed on a copy of the real store with read history seeded from session logs, counting the grace period. Columns: events removable today, then historical reads (432 of events, 936 of states) that would have found their record already deleted.

| Threshold | Events removable | Event reads lost | State reads lost |
|---|---|---|---|
| 5 | 599 | 3 | 5 |
| 6 | 484 | 2 | 4 |
| 7 | 398 | 0 | 3 |
| 8 | 323 | 0 | 3 |
| 10 | 221 | 0 | 0 |
| 20 | 19 | 0 | 0 |

At 20 only 3 of 87 projects ever reach the threshold. 7 is the lowest value with no event read lost; 8 adds one step of margin. The reads lost at 5 were real uses (production access, production config during an incident, a policy decision, benchmark baselines), so going lower was rejected. The state reads lost at 8 were of standing-type facts, which never expire when declared `standing`; a production fact declared `working` by mistake is the remaining exposure.
