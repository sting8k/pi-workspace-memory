# 0013 Memory Follows Its Folder; Same-Name Folders Stop Sharing

Date: 2026-12-06

## Status

Accepted. Changes the project key described in 0003 and the README storage paragraph.

## Context

A project's memory directory was `projects/<slug>`, the slug being the lower-cased last component of the workspace root. A renamed or moved folder lost its memory until the directory was moved by hand, and two folders with the same name shared one directory.

Measured on the real store (468 distinct working folders from session logs, 188 still on disk, 87 memory slugs):

- 11 slugs holding 173 records have no folder on disk; the logs cannot say which of them were renamed.
- Two slugs are shared by different folders: `piggery` (a repo, and the tool's own data folder) and `fastapi` (a lab folder, and a benchmark checkout).
- Git identity cannot be the key: 46 of the 78 folders behind live slugs have no `.git`, 22 have an origin remote, and four unrelated projects share one root commit because they come from a template.
- A directory keeps its inode and creation time through rename and same-disk move (APFS; ext4, tmpfs, virtiofs on Linux). `cp -R`, `git clone` and a new directory get new ones. ext4 reuses an inode after a delete but with a different creation time. overlayfs reports creation time 0. Windows (NTFS) and WSL `/mnt` drives were not tested.

## Decision

Each project directory holds `.origin.json`: the workspace root's path and its fingerprint (`ino`, `birthtimeNs`, as strings; `dev` is not kept, device numbers change between boots). Resolving the directory for a root:

1. A directory whose record is this root, or a folder that is this one right now (same `dev` and `ino`), is mine. A stale fingerprint is refreshed, so a re-clone at the same path stays followable.
2. A directory whose recorded path is gone (ENOENT or ENOTDIR; any other error counts as present) and whose fingerprint equals this root's, with a non-zero creation time, and which is the only one that does, was renamed or moved. Its record is updated and it is renamed to the new slug when that is free; otherwise it stays where it is. The session start notice names the old and new path.
3. Otherwise the first of `<slug>`, `<slug>-2`, … that is missing or whose recorded folder is gone. Bare `<slug>` with no record is taken (legacy); `<slug>-N` with no record is skipped, as it may be the legacy memory of a live folder really named so.

A record is written only into a directory that exists, only with a fingerprint, and never for a root that cannot be stat'ed. Reads create no directory. Any failure falls back to `projects/<slug>`. `memory_write` refuses to start memory for a root that no longer exists. Linked worktrees still resolve to their main checkout. No tool, parameter or setting was added.

## Alternatives Considered

1. **Git root commit or remote as the key.** Rejected by the numbers above: most folders have no remote, and a template shares one root commit across projects.
2. **A marker file inside the project.** Survives a move to another disk, but writes into the project (16 of 78 folders already have a `.pi/`) and is duplicated by copies and templates.
3. **A command to attach orphaned memory.** Not built; a manual `mv` of the directory still works through rule 3.
4. **Key by path only.** Fixes same-name sharing but loses memory on every rename.

## Consequences

Positive:

- Rename and same-disk move need no manual step; same-name live folders get separate memory.
- No LLM involvement; resolution is a few reads and stats, and the common case reads one small file.

Tradeoffs accepted:

- Two clones of one repo with the same folder name, both on disk, shared memory before and now get separate memory.
- A directory two live folders shared before this existed goes to whichever opens first.
- A session still running in a folder after it was renamed away keeps its memory until the renamed folder is opened (the record still names the old path); after that it finds none, and `memory_write` there is refused instead of creating a directory nobody owns.
- A linked worktree whose main checkout was moved maps to the old, missing root: `memory_write` there is refused (the message names the root) until `git worktree repair` points it at the new path.
- `mv app app-old; mkdir app` leaves the memory with the path `app`.
- A folder on an unmounted disk counts as gone, so a same-name folder elsewhere takes its memory by name.
- Moves to another disk, restores from backup and filesystems without creation time (overlayfs) are not followed; the memory is taken by name when the old folder is gone.
- Windows and WSL `/mnt` drives are untested; the rules refuse to follow rather than guess when the stat does not match.
