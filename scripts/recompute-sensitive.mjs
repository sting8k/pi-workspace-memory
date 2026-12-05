#!/usr/bin/env node
/**
 * One-off maintenance pass, not part of the extension: clears the `sensitive` flag from records that
 * only carry it because detection before v0.7.1 (2026-10-13) matched words like "password" instead of
 * secret-shaped values. The flag keeps a record out of the injected list, so a stale flag hides it.
 *
 *   node scripts/recompute-sensitive.mjs <store path>            # dry run, prints the list
 *   node scripts/recompute-sensitive.mjs <store path> --apply    # edits the records
 *
 * The store path is required and never defaults, so a run cannot touch ~/.pi/memory-md by accident.
 * A flag is cleared only when all three hold: the record was last written before the cutoff, today's
 * detection (the extension's own check) finds nothing in its stored fields, and no logged memory_write
 * for that id passed sensitive:true. Only the `sensitive` line is removed; `updated` and the file's
 * mtime stay as they were, so injection order does not move and other sessions see no change.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMemoryFile } from "../memoryMdCore.js";
import { hasSensitiveMemoryInput } from "../tools.js";

const CUTOFF = "2026-10-13";

const [storeArg, ...flags] = process.argv.slice(2);
const apply = flags.includes("--apply");
if (!storeArg || flags.some((flag) => flag !== "--apply")) {
  console.error("usage: node scripts/recompute-sensitive.mjs <store path> [--apply]");
  process.exit(2);
}
const store = path.resolve(storeArg);
if (!fs.existsSync(path.join(store, "projects"))) {
  console.error(`not a memory store (no projects/ inside): ${store}`);
  process.exit(2);
}

/** Ids a logged memory_write call explicitly marked sensitive: the caller's own choice stays. */
function explicitlyMarkedIds(sessionsDir) {
  const ids = new Set();
  if (!fs.existsSync(sessionsDir)) return ids;
  const idOf = (p) =>
    String(p ?? "")
      .replace(/\.md$/, "")
      .replace(/^@/, "")
      .replace(/^records\//, "")
      .replace(/^events?\//, "event.")
      .replace(/^states?\//, "state.")
      .replace(/\//g, ".");
  for (const dir of fs.readdirSync(sessionsDir)) {
    const full = path.join(sessionsDir, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const file of fs.readdirSync(full)) {
      if (!file.endsWith(".jsonl")) continue;
      for (const line of fs.readFileSync(path.join(full, file), "utf-8").split("\n")) {
        if (!line.includes("memory_write")) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        for (const block of entry?.message?.content ?? []) {
          if (block?.type !== "toolCall") continue;
          if (block.name === "memory_write" && block.arguments?.sensitive === true) ids.add(idOf(block.arguments.path));
          // A call nested in another tool (codemode) carries the arguments as text.
          else if (/"sensitive"\s*:\s*true/.test(JSON.stringify(block.arguments ?? ""))) {
            for (const match of JSON.stringify(block.arguments).matchAll(/"path"\s*:\s*"([^"]+)"/g)) {
              ids.add(idOf(match[1]));
            }
          }
        }
      }
    }
  }
  return ids;
}

const explicit = explicitlyMarkedIds(path.join(os.homedir(), ".pi", "agent", "sessions"));
const rows = [];
for (const project of fs.readdirSync(path.join(store, "projects")).sort()) {
  const records = path.join(store, "projects", project, "records");
  if (!fs.existsSync(records)) continue;
  for (const file of fs.readdirSync(records).sort()) {
    if (!file.endsWith(".md")) continue;
    const filePath = path.join(records, file);
    const memory = readMemoryFile(filePath);
    if (memory?.frontmatter.sensitive !== true) continue;
    const { description, summary, claims, tags, concepts, updated, created, id } = memory.frontmatter;
    const last = (updated ?? created ?? "").slice(0, 10);
    const keep = [];
    if (hasSensitiveMemoryInput({ content: memory.content, description, summary, claims, tags, concepts })) {
      keep.push("still detected by today's rules");
    }
    if (!last) keep.push("no created/updated date");
    else if (last >= CUTOFF) keep.push(`written ${last}, on or after ${CUTOFF}`);
    if (explicit.has(id)) keep.push("a logged memory_write passed sensitive:true");
    rows.push({ project, id, filePath, last, description, keep });
  }
}

const cleared = rows.filter((row) => row.keep.length === 0);
for (const row of rows) {
  console.log(`${row.keep.length ? "keep " : "clear"} ${row.project}/${row.id} (${row.last})`);
  for (const reason of row.keep) console.log(`        ${reason}`);
}
console.log(`\nflagged ${rows.length}, clear ${cleared.length}, keep ${rows.length - cleared.length}`);
if (!apply) {
  console.log("dry run: nothing was changed. Pass --apply to edit the records.");
  process.exit(0);
}

for (const row of cleared) {
  const before = fs.statSync(row.filePath, { bigint: true });
  const text = fs.readFileSync(row.filePath, "utf-8");
  const frontmatterEnd = text.indexOf("\n---", 4);
  const head = text.slice(0, frontmatterEnd).split("\n");
  const index = head.indexOf("sensitive: true");
  if (index < 0) throw new Error(`no 'sensitive: true' line to remove: ${row.filePath}`);
  head.splice(index, 1);
  fs.writeFileSync(row.filePath, head.join("\n") + text.slice(frontmatterEnd));
  // Node's fs.utimes rounds to a Date, which still changes mtimeMs and would make every open session
  // report "memory updated elsewhere"; os.utime keeps the nanoseconds.
  execFileSync("python3", [
    "-c",
    "import os,sys;os.utime(sys.argv[1],ns=(int(sys.argv[2]),int(sys.argv[3])))",
    row.filePath,
    String(before.atimeNs),
    String(before.mtimeNs),
  ]);
  const after = fs.statSync(row.filePath, { bigint: true });
  if (after.mtimeNs !== before.mtimeNs) throw new Error(`mtime not restored: ${row.filePath}`);
}
console.log(`applied: ${cleared.length} records lost the flag, mtime restored on each.`);
