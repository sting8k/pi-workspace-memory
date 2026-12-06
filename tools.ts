import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { stringifyFrontmatter } from "./frontmatter.js";
import {
  buildStructuredMemoryContent,
  deleteMemoryFile,
  ensureProjectMemoryInitialized,
  filterSupersededEntries,
  findMemoryBacklinks,
  findMemoryFileById,
  findSimilarStates,
  foldLabels,
  formatMemoryAge,
  formatMemoryRead,
  getCurrentDate,
  getMemoryCatalog,
  getMemoryDir,
  isDatedMemoryId,
  MAX_RECORD_BYTES,
  MEMORY_FACTS_END,
  MEMORY_FACTS_START,
  markRecordSuperseded,
  memoryFileFromCatalogEntry,
  memoryTimestamp,
  missingWorkspaceRoot,
  normalizeLabel,
  noteMemoryRead,
  parseMemoryFacts,
  readMemoryFile,
  rebuildMemoryCatalog,
  recordProjectOrigin,
  resolveMemoryFile,
  resolveMemoryPath,
  resolveMemoryWriteTarget,
  splitStoredBody,
  stripStoredTitleLine,
  supersededByExists,
  upsertMemoryCatalog,
  validateMemoryContent,
  writeMemoryFile,
} from "./memoryMdCore.js";
import { searchMemoryFiles } from "./search-engine.js";
import type {
  MemoryFactValue,
  MemoryFrontmatter,
  MemoryMdSettings,
  MemoryReadView,
  StructuredMemoryFields,
} from "./types.js";

// Re-export types for convenience
export type { ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
export type { MemoryFrontmatter, MemoryMdSettings } from "./types.js";

// ============================================================================
// Render Utilities - Inline for simplicity
// ============================================================================

function renderText(text: string): Text {
  return new Text(text, 0, 0);
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value.includes(" ") ? `"${value}"` : value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.join(", ")}]`;
  if (typeof value === "object" && value !== null) return "{...}";
  return String(value);
}

function buildToolCallText(name: string, args: Record<string, unknown>, theme: Theme): string {
  const text = theme.fg("toolTitle", theme.bold(name));
  const entries = Object.entries(args).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return text;
  const preferred = entries.find(([k]) => k === "path" || k === "action" || k === "from" || k === "to") || entries[0];
  return `${text} ${theme.fg("accent", formatValue(preferred[1]))}`;
}

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content[0]?.text ?? "";
}

// Secret-shaped values, adapted from gitleaks' default rules (config/gitleaks.toml): provider
// token prefixes, private key blocks, credentials in URLs, and a generic `key = <value>` rule
// gated by Shannon entropy. Words alone ("password", "ssh", "API token") are not secrets.
const SECRET_END = String.raw`(?:[\x60'"\s;]|\\[nr]|$)`;
const SECRET_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/gi, 0],
  [/\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\b/g, 3],
  [/\b((?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36}|github_pat_\w{82})/g, 3],
  [/\b(glpat-[\w-]{20})/g, 3],
  [/\b(xox[baprse]-[0-9a-zA-Z-]{20,})/g, 3],
  [/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{43,56}/g, 0],
  [
    new RegExp(
      String.raw`\b(sk-(?:proj|svcacct|admin)-[\w-]{20,}|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})${SECRET_END}`,
      "g",
    ),
    3,
  ],
  [new RegExp(String.raw`\b(sk-ant-(?:api03|admin01|oat01)-[\w-]{80,})${SECRET_END}`, "g"), 0],
  [new RegExp(String.raw`\b(AIza[\w-]{35})${SECRET_END}`, "g"), 4],
  [new RegExp(String.raw`\b((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99})${SECRET_END}`, "g"), 2],
  [new RegExp(String.raw`\b(ey[a-zA-Z0-9]{17,}\.ey[\w/\\-]{17,}\.(?:[\w/\\-]{10,}={0,2})?)${SECRET_END}`, "g"), 3],
  [new RegExp(String.raw`\b(dop_v1_[a-f0-9]{64})${SECRET_END}`, "g"), 3],
  [new RegExp(String.raw`\b(npm_[a-z0-9]{36})${SECRET_END}`, "gi"), 2],
  [new RegExp(String.raw`\b(hf_[a-zA-Z]{34})${SECRET_END}`, "g"), 2],
  [new RegExp(String.raw`\b(SG\.[\w=.-]{66})${SECRET_END}`, "g"), 2],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]{3,})@[\w.-]+/gi, 0],
  // generic-api-key, tightened: the keyword must be a whole word (not "fastapi", "author"),
  // only real assignment operators count, and letter-only values are skipped (gitleaks allowlist).
  [
    new RegExp(
      String.raw`(?<![a-z0-9])(?:access|auth|api|credential|creds|key|passw(?:or)?d|secret|token)s?(?![a-z])[ \t\w.-]{0,20}[\s'"]{0,3}(?:=>?|:{1,3}=?)[\x60'"\s=]{0,5}([\w.=-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})${SECRET_END}`,
      "gi",
    ),
    3.5,
  ],
];

function shannonEntropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}

function hasSecretValue(text: string): boolean {
  return SECRET_RULES.some(([pattern, minEntropy]) => {
    for (const match of text.matchAll(pattern)) {
      const secret = match[1] ?? match[0];
      if (minEntropy === 3.5 && /^[a-zA-Z_.-]+$/.test(secret)) continue;
      if (shannonEntropy(secret) >= minEntropy) return true;
    }
    return false;
  });
}

/** Exported for scripts/recompute-sensitive.mjs, so a one-off pass uses this detection, not a copy. */
export function hasSensitiveMemoryInput(value: unknown): boolean {
  if (typeof value === "string") return hasSecretValue(value);
  if (Array.isArray(value)) return value.some((entry) => hasSensitiveMemoryInput(entry));
  if (typeof value === "object" && value !== null) {
    // Check `key = value` so the generic rule sees fact names like `db_password`.
    return Object.entries(value).some(([key, entry]) =>
      typeof entry === "object" && entry !== null
        ? hasSensitiveMemoryInput(entry)
        : hasSecretValue(`${key} = ${String(entry)}`),
    );
  }
  return false;
}

function formatMemoryWriteWarnings(warnings: string[]): string {
  if (warnings.length === 0) return "";
  return ["Memory write warnings:", ...warnings.map((warning) => `- ${warning}`)].join("\n");
}

/**
 * `storedSummary`, `storedClaims` and `storedFacts` are the record as it stands after this write,
 * kept values included: the two "add a …" warnings are about the record, so a partial overwrite
 * never asks for a field it just carried over. `notes` and `secretFields` are this call's input.
 */
function buildMemoryWriteWarnings(input: {
  storedSummary?: string;
  storedClaims?: string[];
  storedFacts?: Record<string, unknown>;
  storedNotes?: string;
  notes?: string;
  finalSensitive: boolean;
  detectedSensitive: boolean;
  keptSensitive?: boolean;
  secretFields?: string[];
}): string[] {
  const warnings: string[] = [];
  if (!input.storedSummary?.trim()) {
    warnings.push("Add a one-sentence summary so future searches do not need full prose.");
  }
  if (!input.storedClaims?.length && Object.keys(input.storedFacts ?? {}).length === 0 && !input.storedNotes?.trim()) {
    warnings.push("Add at least one claim or fact for durable retrieval.");
  }
  if (input.notes && input.notes.length > 800) {
    warnings.push("Notes are long; prefer claims and facts plus short notes.");
  }
  if (input.detectedSensitive && input.finalSensitive) {
    warnings.push(
      "A secret-shaped value in the description, tags or id marked this record sensitive: its line stays out of the injected list and the change notice.",
    );
  } else if (input.keptSensitive) {
    warnings.push(
      "This record keeps the sensitive flag it was stored with: its line stays out of the injected list and the change notice. Pass sensitive: false to clear it.",
    );
  } else if (input.finalSensitive) {
    warnings.push("Sensitive: this record's line stays out of the injected list and the change notice.");
  }
  if (input.secretFields?.length) {
    warnings.push(
      `Secret-shaped value in ${input.secretFields.join(", ")}: the record stays listed, since only the description, tags and id are shown without being asked for. Pass sensitive: true to keep its line out of the injected list.`,
    );
  }
  return warnings;
}

type MemoryOverwriteDiffSummary = {
  oldStart: number;
  newStart: number;
  oldLines: string[];
  newLines: string[];
  additions: number;
  removals: number;
  lineRange: string;
  text: string;
};

function splitMarkdownLines(text: string): string[] {
  return text.split("\n");
}

function formatMemoryOverwriteLineRange(
  diff: Pick<MemoryOverwriteDiffSummary, "oldStart" | "newStart" | "oldLines" | "newLines">,
): string {
  const oldEnd = diff.oldStart + Math.max(0, diff.oldLines.length - 1);
  if (diff.oldLines.length <= 1 && diff.newLines.length <= 1) return `:${diff.oldStart}`;
  const newEnd = diff.newStart + Math.max(0, diff.newLines.length - 1);
  return `:${diff.oldStart}-${Math.max(oldEnd, newEnd)}`;
}

function formatMemoryOverwriteDiff(
  diff: Pick<MemoryOverwriteDiffSummary, "lineRange" | "oldLines" | "newLines">,
): string {
  return [
    "── diff ──",
    diff.lineRange,
    ...diff.oldLines.map((line) => `- ${line}`),
    ...diff.newLines.map((line) => `+ ${line}`),
  ].join("\n");
}

function buildMemoryOverwriteDiff(beforeRaw: string, afterRaw: string): MemoryOverwriteDiffSummary | undefined {
  const before = splitMarkdownLines(beforeRaw);
  const after = splitMarkdownLines(afterRaw);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix === before.length && prefix === after.length) return undefined;

  const diff = {
    oldStart: prefix + 1,
    newStart: prefix + 1,
    oldLines: before.slice(prefix, before.length - suffix),
    newLines: after.slice(prefix, after.length - suffix),
  };
  const lineRange = formatMemoryOverwriteLineRange(diff);
  const summary = {
    ...diff,
    additions: diff.newLines.length,
    removals: diff.oldLines.length,
    lineRange,
    text: "",
  };
  summary.text = formatMemoryOverwriteDiff(summary);
  return summary;
}

function renderMemoryDiffLine(theme: Theme, line: string): string {
  if (line === "── diff ──") return theme.fg("muted", "diff");
  if (/^:\d+(?:-\d+)?$/.test(line)) return theme.fg("muted", line);
  if (line.startsWith("+ ")) return theme.fg("success", line);
  if (line.startsWith("- ")) return theme.fg("error", line);
  return theme.fg("toolOutput", line);
}

// The agent's text no longer carries the diff, so the person's expanded view appends it from details.
function renderMemoryOutput(text: string, diff: MemoryOverwriteDiffSummary | undefined, theme: Theme): string {
  const body = theme.fg("toolOutput", text);
  if (!diff?.text) return body;
  const rendered = diff.text
    .split("\n")
    .map((line) => renderMemoryDiffLine(theme, line))
    .join("\n");
  return `${body}\n\n${rendered}`;
}

function buildExpandHint(totalLines: number, theme: Theme): string {
  const remaining = totalLines - 1;
  if (remaining <= 0) return "";
  return (
    "\n" +
    theme.fg("muted", `... (${remaining} more lines,`) +
    " " +
    keyHint("app.tools.expand", "to expand") +
    theme.fg("muted", ")")
  );
}

function renderCollapsed(summary: string, fullText: string, options: { expanded: boolean }, theme: Theme): Text {
  if (options.expanded) return renderText(theme.fg("toolOutput", fullText));
  return renderText(theme.fg("success", summary) + buildExpandHint(fullText.split("\n").length, theme));
}

function renderMemoryResult(
  result: { content: Array<{ type: string; text?: string }>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  defaults?: { description?: string; tags?: string[]; notice?: string; diff?: MemoryOverwriteDiffSummary },
): Text {
  if (options.isPartial) return renderText(theme.fg("warning", "Reading..."));
  const details = result.details as
    | { error?: boolean; frontmatter?: { description?: string; tags?: string[] }; diff?: MemoryOverwriteDiffSummary }
    | undefined;
  if (details?.error) return renderText(theme.fg("error", getResultText(result) || "Error"));

  const description = defaults?.description || details?.frontmatter?.description || "Memory file";
  const tags = defaults?.tags || details?.frontmatter?.tags || [];
  const text = getResultText(result);
  const notice = defaults?.notice;
  const diff = defaults?.diff ?? details?.diff;
  const overwriteStats = diff
    ? `${theme.fg("success", `+${diff.additions}`)}${theme.fg("muted", " / ")}${theme.fg("error", `-${diff.removals}`)}${theme.fg("muted", " overwrite")}`
    : "";

  if (!options.expanded) {
    const summary = [
      theme.fg("success", description),
      overwriteStats,
      theme.fg("muted", `Tags: ${tags.join(", ") || "none"}`),
      notice ? theme.fg("warning", notice) : "",
    ]
      .filter(Boolean)
      .join("\n");
    const shownLines = text.split("\n").length + 1 + (diff?.text ? diff.text.split("\n").length + 1 : 0);
    return renderText(summary + buildExpandHint(shownLines, theme));
  }

  return renderText(
    theme.fg("success", description) +
      `\n${theme.fg("muted", `Tags: ${tags.join(", ") || "none"}`)}${notice ? `\n${theme.fg("warning", notice)}` : ""}\n${renderMemoryOutput(text, diff, theme)}`,
  );
}

function renderCountResult(
  result: { content: Array<{ type: string; text?: string }>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  label: string,
): Text {
  if (options.isPartial) return renderText(theme.fg("warning", "Loading..."));
  const details = result.details as { count?: number } | undefined;
  const text = getResultText(result);
  if (!options.expanded)
    return renderText(
      theme.fg("success", `${details?.count ?? 0} ${label}`) + buildExpandHint(text.split("\n").length, theme),
    );
  return renderText(theme.fg("toolOutput", text));
}

const MAX_BACKLINKS_SHOWN = 20;

// Groups inbound relations by name; the list is capped so a heavily referenced record stays readable.
function formatBacklinks(backlinks: Array<{ relation: string; id: string }>): string {
  if (!backlinks.length) return "";
  const groups = new Map<string, string[]>();
  for (const { relation, id } of backlinks.slice(0, MAX_BACKLINKS_SHOWN)) {
    groups.set(relation, [...(groups.get(relation) ?? []), `@${id}`]);
  }
  const lines = [...groups].map(([relation, ids]) => `- ${relation}: ${ids.join(", ")}`);
  const hidden = backlinks.length - MAX_BACKLINKS_SHOWN;
  if (hidden > 0) lines.push(`- +${hidden} more`);
  return `\n\nReferenced by:\n${lines.join("\n")}`;
}

export function registerMemoryRead(pi: ExtensionAPI, settings: MemoryMdSettings): void {
  pi.registerTool({
    name: "memory_read",
    label: "Memory Read",
    description:
      "Read a project memory record by stable @id or relative path. full (default) returns everything stored; summary returns only its description, summary and labels.",
    parameters: Type.Object({
      path: Type.String({
        description:
          "Relative path (e.g. 'records/state.runtime.md' or logical 'state/runtime.md') or stable ID (e.g. '@state.runtime')",
      }),
      view: Type.Optional(
        Type.Union([Type.Literal("full"), Type.Literal("summary"), Type.Literal("knowledge")], {
          description: 'full (default) or summary; "knowledge" is an old name for full',
        }),
      ),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { path: pathOrId, view: requestedView } = params as { path: string; view?: MemoryReadView | "knowledge" };
      const view: MemoryReadView = requestedView === "summary" ? "summary" : "full";
      const memoryDir = getMemoryDir(settings, ctx.cwd);

      try {
        const fullPath = resolveMemoryFile(memoryDir, pathOrId);
        const memory = readMemoryFile(fullPath);
        if (!memory) throw new Error("File could not be parsed");

        const supersededNote =
          memory.frontmatter.supersededBy && findMemoryFileById(memoryDir, memory.frontmatter.supersededBy)
            ? `\n\nNote: superseded by @${memory.frontmatter.supersededBy}`
            : "";

        const backlinksNote =
          view !== "summary" && memory.frontmatter.id
            ? formatBacklinks(findMemoryBacklinks(memoryDir, memory.frontmatter.id))
            : "";

        if (memory.frontmatter.id) noteMemoryRead(memoryDir, [memory.frontmatter.id]);

        return {
          content: [{ type: "text", text: `${formatMemoryRead(memory, view)}${supersededNote}${backlinksNote}` }],
          details: { path: path.relative(memoryDir, fullPath), frontmatter: memory.frontmatter, view },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Failed to read memory file: ${(error as Error).message}` }],
          details: { error: true },
        };
      }
    },

    renderCall: (args, theme) => new Text(buildToolCallText("memory_read", args, theme), 0, 0),
    renderResult: (result, options, theme) => renderMemoryResult(result, options, theme),
  });
}

const MAX_SIMILAR_STATE_HINTS = 3;
const MAX_SUMMARY_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 160;
/**
 * Records this session changed through a memory_* tool, by id: only these are absorbed into the
 * change-notice baseline, so anything else that touches a record (including this session's own direct
 * file edit) is still reported once.
 */
export type OwnMutation = (...ids: string[]) => void;

/** Each claim or fact value inside a record; the record limit itself lives in memoryMdCore. */
const MAX_ITEM_CHARS = 600;

// The published limits stay 300 and 160; a write may run 10% over them. Limits apply to the structured
// input of this write only; stored values on disk are never re-checked.
const LENGTH_TOLERANCE = 1.1;

function assertFieldLengths(description: string, summary?: string): void {
  for (const [field, value, max] of [
    ["description", description, MAX_DESCRIPTION_CHARS],
    ["summary", summary, MAX_SUMMARY_CHARS],
  ] as const) {
    const accepted = Math.floor(max * LENGTH_TOLERANCE);
    if (value && value.length > accepted) {
      throw new Error(
        `${field} is ${value.length} chars (limit ${max}, up to ${accepted} accepted). Keep it to one short sentence and move longer text to claims, facts, or notes.`,
      );
    }
  }
}

/** A stored value's own text: a scalar as written, anything structured as its JSON. */
function storedLength(value: unknown): number {
  return typeof value === "string" ? value.length : JSON.stringify(value).length;
}

// One statement per claim and per fact value, measured as stored, an array fact per element: a list of
// short values is one fact, and the record limit bounds the total. Every item over the limit is named in
// one error, so a resend does not have to find them one failed write at a time.
function assertItemLengths(claims: string[] | undefined, facts: Record<string, MemoryFactValue>): void {
  const accepted = Math.floor(MAX_ITEM_CHARS * LENGTH_TOLERANCE);
  const items: Array<readonly [string, number]> = (claims ?? []).map(
    (claim, index) => [`claim ${index + 1}`, claim.length] as const,
  );
  for (const [key, value] of Object.entries(facts)) {
    if (Array.isArray(value)) {
      items.push(...value.map((element, index) => [`fact ${key}[${index}]`, storedLength(element)] as const));
    } else {
      items.push([`fact ${key}`, storedLength(value)]);
    }
  }
  const over = items.filter(([, length]) => length > accepted);
  if (!over.length) return;
  throw new Error(
    `too long: ${over.map(([item, length]) => `${item} (${length} chars)`).join(", ")} (limit ${MAX_ITEM_CHARS} chars each, up to ${accepted} accepted). ` +
      "A claim or a fact is one statement: split it, or name the place the detail already lives.",
  );
}

// The stored file, the same bytes `ls -l` shows. No tolerance: a record this big is several records.
// A kept field can be the bulk of it, and the call did not pass it, so each one is named with its size.
function assertRecordSize(storedText: string, kept: Array<readonly [string, number]> = []): void {
  const bytes = Buffer.byteLength(storedText, "utf-8");
  if (bytes <= MAX_RECORD_BYTES) return;
  const keptNote = kept.length
    ? ` Kept from the stored record: ${kept.map(([field, size]) => `${field} ${size} bytes`).join(", ")}; pass an empty value to remove one.`
    : "";
  throw new Error(
    `record is ${bytes} bytes as stored (max ${MAX_RECORD_BYTES}). ` +
      "Keep what is current, give each lasting rule its own record, and name the place the rest already lives." +
      keptNote,
  );
}

const MAX_RECEIPT_NAMES = 5;

/** Names and counts only, and never longer for a bigger record: no values and no claim text. */
function formatOverwriteReceipt(fields: {
  replaced: string[];
  removed: string[];
  kept: string[];
  claimsBefore?: number;
  claimsAfter?: number;
  removedKeys: Record<string, string[]>;
}): string {
  const names = (list: string[]) =>
    list.length > MAX_RECEIPT_NAMES
      ? `${list.slice(0, MAX_RECEIPT_NAMES).join(", ")} +${list.length - MAX_RECEIPT_NAMES}`
      : list.join(", ");
  const parts: string[] = [];
  if (fields.replaced.length) parts.push(`replaced ${names(fields.replaced)}`);
  if (fields.removed.length) parts.push(`removed ${names(fields.removed)}`);
  if (fields.kept.length) parts.push(`kept ${names(fields.kept)}`);
  // claims by count, whenever this write touched them: the text itself never goes in the receipt
  if ([...fields.replaced, ...fields.removed].includes("claims")) {
    parts.push(`claims ${fields.claimsBefore ?? 0} -> ${fields.claimsAfter ?? 0}`);
  }
  for (const [field, keys] of Object.entries(fields.removedKeys)) {
    if (keys.length) parts.push(`${field} keys gone: ${names(keys)}`);
  }
  return parts.length ? parts.join("; ") : "nothing changed";
}

export function registerMemoryWrite(pi: ExtensionAPI, settings: MemoryMdSettings, onOwnMutation?: OwnMutation): void {
  pi.registerTool({
    name: "memory_write",
    label: "Memory Write",
    description:
      "Create or replace a project memory record: one small note a later session needs and cannot get from the repo. " +
      `Max ${MAX_RECORD_BYTES / 1024} KB per record as stored, ${MAX_ITEM_CHARS} chars per claim or fact value. Use claims and facts, not prose. ` +
      "state = what is true now about one topic: overwrite the same id, drop what is no longer current. " +
      "On an overwrite pass only what changes: other fields are kept, an empty value removes one. " +
      "A new state needs lifespan: 'standing' = holds until changed (rule, preference, architecture, environment), one item per record; " +
      "'working' = where in-flight work stands and what is next. " +
      "event = a milestone, decision or result worth recalling: the conclusion, not the report or a per-action log. " +
      "Events and working states left unread and unwritten while the project moves on are removed automatically; standing states never. " +
      "Do not copy what the repo holds; name the place. No session-local details (pids, /tmp paths, idle/busy status, unpushed SHAs). " +
      "Change a record with this tool, not by editing its file. " +
      "relations: name -> @id of an existing record (follows, extends, corrects, builds_on, refines, depends_on, related). " +
      'supersedes: ["@a", ...] merges records: this one is written, the listed ones are hidden. ' +
      "The first write creates the project's memory.",
    parameters: Type.Object({
      path: Type.String({
        description: "Relative .md path under logical state/ or events/, or records/<stable-id>.md",
      }),
      description: Type.String({
        description: `The line every later session sees: the point, not the topic (max ${MAX_DESCRIPTION_CHARS} chars)`,
      }),
      summary: Type.Optional(
        Type.String({
          description: `One-sentence semantic summary for compact reads (max ${MAX_SUMMARY_CHARS} chars)`,
        }),
      ),
      concepts: Type.Optional(Type.Array(Type.String({ description: "Old name of tags; values are added to tags" }))),
      claims: Type.Optional(
        Type.Array(Type.String({ description: `One statement each (max ${MAX_ITEM_CHARS} chars)` })),
      ),
      facts: Type.Optional(
        Type.Record(
          Type.String(),
          Type.Any({
            description: `Scalar or array values (max ${MAX_ITEM_CHARS} chars per value or array element)`,
          }),
        ),
      ),
      relations: Type.Optional(
        Type.Record(
          Type.String(),
          Type.String({ description: "Target @id of an existing record in this project (e.g. @state.runtime)" }),
        ),
      ),
      notes: Type.Optional(Type.String({ description: "Short prose or Markdown that fits neither claims nor facts" })),
      tags: Type.Optional(Type.Array(Type.String({ description: "2-5 short keywords" }))),
      sensitive: Type.Optional(
        Type.Boolean({
          description:
            "Keep this record's line out of the injected list and the change notice. Set automatically when a secret-shaped value is in the description, tags or id; a secret elsewhere only warns.",
        }),
      ),
      lifespan: Type.Optional(
        Type.Union([Type.Literal("standing"), Type.Literal("working")], {
          description:
            "States only, required when creating one; an overwrite keeps the stored value unless you pass a new one",
        }),
      ),
      supersedes: Type.Optional(
        Type.Array(
          Type.String({
            description:
              "Stable @id or path of records this write replaces; they are marked superseded. A non-empty list also skips the pre-write dedup checks.",
          }),
        ),
      ),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const {
        path: relPath,
        content: oldContent,
        description,
        summary,
        concepts,
        claims,
        facts,
        relations,
        notes: passedNotes,
        tags,
        sensitive,
        lifespan,
        supersedes,
      } = params as {
        path: string;
        content?: string;
        description: string;
        tags?: string[];
        sensitive?: boolean;
        lifespan?: "standing" | "working";
        supersedes?: string[];
      } & StructuredMemoryFields;
      const memoryDir = getMemoryDir(settings, ctx.cwd);

      try {
        // Auto-init: the first write in a project creates records/.
        const missingRoot = fs.existsSync(memoryDir) ? null : missingWorkspaceRoot(ctx.cwd);
        if (missingRoot) {
          throw new Error(
            `the workspace root ${missingRoot} does not exist, so no new project memory is started for it (in a linked git worktree whose main checkout moved, run \`git worktree repair\`)`,
          );
        }
        const initialized = ensureProjectMemoryInitialized(memoryDir);
        if (initialized) recordProjectOrigin(memoryDir, ctx.cwd);

        // `content` is the old name of `notes`: a call that still passes it has it taken as notes.
        if (oldContent !== undefined && passedNotes !== undefined) {
          throw new Error("content is the old name of notes; pass notes only");
        }
        const notes = passedNotes ?? oldContent;
        // The facts block markers inside notes would be parsed as the record's facts on the next read,
        // and the quoted text would leave the notes. Key-values go in facts.
        if (notes?.includes(MEMORY_FACTS_START) || notes?.includes(MEMORY_FACTS_END)) {
          throw new Error(
            `notes contain the facts block markers (${MEMORY_FACTS_START}); put key-values in facts instead`,
          );
        }
        // One label field: a call that still passes concepts has them normalized and added to the tags.
        const labels = foldLabels(tags, concepts?.map(normalizeLabel).filter(Boolean));

        const legacyPath = resolveMemoryPath(memoryDir, relPath);
        const legacyExists = fs.existsSync(legacyPath);
        const legacyExisting = legacyExists ? readMemoryFile(legacyPath) : null;
        // The path decides the lifecycle; a `kind` an older call still passes is not read.
        const target = resolveMemoryWriteTarget(
          memoryDir,
          relPath,
          legacyExisting?.frontmatter.id,
          legacyExisting?.frontmatter.kind,
        );
        const targetExists = fs.existsSync(target.filePath);
        const existingPath = targetExists ? target.filePath : legacyExists && legacyExisting ? legacyPath : null;

        // A new state with a date in its id reads as an event, so it is refused. Only a create: the states
        // already stored under a dated id (records/ or the legacy path) can still be overwritten.
        if (!existingPath && target.kind === "state" && isDatedMemoryId(target.id)) {
          throw new Error(
            `Memory ID '@${target.id}' looks like a dated event ID. A state holds what is true now: write a dated record under events/, or name the state without a date.`,
          );
        }

        // A new state whose ID tokens are contained in a live state's ID is created, and the reply names
        // the similar records: splitting a state into narrower ones is wanted (0015), a repeat is not, and
        // the agent can tell which from the note. A non-empty supersedes list is the dedup decision already.
        // Only a create: an overwrite at the legacy path is not new, and would list itself as similar.
        const similarNote =
          !supersedes?.length && !existingPath && target.kind === "state"
            ? findSimilarStates(memoryDir, target.id)
                .slice(0, MAX_SIMILAR_STATE_HINTS)
                .map(
                  (entry) =>
                    `- @${entry.id} ('${entry.path}'): ${(entry.description ?? "No description").slice(0, 160)}`,
                )
            : [];

        const beforeRaw = existingPath ? fs.readFileSync(existingPath, "utf-8") : undefined;
        const existing = targetExists ? readMemoryFile(target.filePath) : legacyExisting;

        // An overwrite keeps every content field the call does not pass, so an update can send only what
        // changes. A field passed empty removes it; a field passed with a value replaces the whole field.
        const stored = existing && beforeRaw !== undefined ? splitStoredBody(existing) : null;
        const keptFields: string[] = [];
        const removedFields: string[] = [];
        const replacedFields: string[] = [];
        function effective<T>(
          name: string,
          passed: T | undefined,
          storedValue: T | undefined,
          empty: (v: T) => boolean,
        ) {
          if (passed === undefined) {
            if (storedValue !== undefined) keptFields.push(name);
            return storedValue;
          }
          if (empty(passed)) {
            if (storedValue !== undefined) removedFields.push(name);
            return undefined;
          }
          replacedFields.push(name);
          return passed;
        }
        const effSummary = effective(
          "summary",
          summary,
          stored ? existing?.frontmatter.summary : undefined,
          (v) => !v.trim(),
        );
        const effClaims = effective(
          "claims",
          claims,
          stored ? existing?.frontmatter.claims : undefined,
          (v) => !v.length,
        );
        const effFacts = effective(
          "facts",
          facts,
          stored && Object.keys(stored.facts).length ? stored.facts : undefined,
          (v) => !Object.keys(v).length,
        );
        const effRelations = effective(
          "relations",
          relations,
          stored && Object.keys(stored.relations).length ? stored.relations : undefined,
          (v) => !Object.keys(v).length,
        );
        const effNotes = effective("notes", notes, stored?.notes, (v) => !v.trim());

        const goneKeys = (
          storedValue: Record<string, unknown> | undefined,
          next: Record<string, unknown> | undefined,
        ) => Object.keys(storedValue ?? {}).filter((key) => !(next && key in next));
        const removedKeys = {
          facts: goneKeys(stored?.facts, effFacts),
          relations: goneKeys(stored?.relations, effRelations),
        };
        const claimsBefore = stored ? (existing?.frontmatter.claims?.length ?? 0) : undefined;

        const keptBytesOf = (field: string): string =>
          JSON.stringify(
            { summary: effSummary, claims: effClaims, facts: effFacts, relations: effRelations, notes: effNotes }[
              field
            ] ?? "",
          );

        // The body is only rebuilt when the call passes one of its fields; otherwise it is kept as stored,
        // minus the legacy title line, so nothing is reshaped by a write that does not touch it.
        const bodyPassed = facts !== undefined || relations !== undefined || notes !== undefined;
        const memoryContent =
          stored && !bodyPassed
            ? existing
              ? stripStoredTitleLine(existing)
              : ""
            : buildStructuredMemoryContent({
                description,
                summary: effSummary,
                claims: effClaims,
                facts: effFacts,
                relations: effRelations,
                notes: effNotes,
              });

        // A create still needs something beyond the description; an overwrite may carry everything over.
        if (!stored && !effSummary && !effClaims?.length && !labels.length && !effNotes) {
          const structured = Object.keys(effFacts ?? {}).length || Object.keys(effRelations ?? {}).length;
          if (!structured) throw new Error("Pass at least one of summary, claims, facts, relations or notes");
        }

        // Only this write's input is validated; a kept value is carried as stored, the way a stored value
        // has never been re-checked. The record limit is the exception and runs on the whole file below.
        assertFieldLengths(description, summary);
        const contentValidation = validateMemoryContent(memoryContent);
        if (!contentValidation.valid) throw new Error(contentValidation.error);
        assertItemLengths(claims, parseMemoryFacts(buildStructuredMemoryContent({ description, facts })).facts);

        // Only the writer knows whether a state is a standing truth or the status of work in flight,
        // and the answer decides whether it may ever expire, so a new state has to say.
        if (target.kind === "state" && !existing && !lifespan) {
          throw new Error(
            "A new state needs lifespan. 'standing': true until someone changes it (rules, preferences, architecture, environment); it never expires. " +
              "'working': true while the work is in flight (progress, plan, spec, handoff); it leaves the injected list and is later removed once the project moves on without it being written or read.",
          );
        }

        // Validate supersede targets before any file is touched, so a bad reference never leaves
        // a half-applied write behind. Already-superseded targets are skipped later (reported,
        // not fatal). Structured fields are captured here for the merge receipt.
        const supersedeTargets: Array<{
          filePath: string;
          id: string;
          supersededBy?: string;
          claims?: string[];
          factKeys: string[];
          labels: string[];
        }> = [];
        if (supersedes?.length) {
          for (const ref of supersedes) {
            const filePath = resolveMemoryFile(memoryDir, ref);
            const memory = readMemoryFile(filePath);
            if (!memory?.frontmatter.id) throw new Error(`Supersede target not found: ${ref}`);
            if (memory.frontmatter.id === target.id) throw new Error(`A record cannot supersede itself: ${ref}`);
            supersedeTargets.push({
              filePath,
              id: memory.frontmatter.id,
              supersededBy: memory.frontmatter.supersededBy,
              claims: memory.frontmatter.claims,
              factKeys: Object.keys(parseMemoryFacts(memory.content).facts ?? {}),
              labels: foldLabels(memory.frontmatter.tags, memory.frontmatter.concepts),
            });
          }
        }

        // Relation targets must resolve to a record in this project, checked before any file is touched,
        // so a typo or a non-record label never lands as a dangling edge. Only this write's relations are
        // checked: a kept one is carried as stored, and expiry may have removed what it points at.
        const passedRelations =
          relations !== undefined
            ? parseMemoryFacts(buildStructuredMemoryContent({ description, relations })).relations
            : {};
        const badRelations = Object.entries(passedRelations).flatMap(([key, ref]) => {
          if (ref.slice(1) === target.id) return [`- ${key} -> ${ref} (points at this record)`];
          return findMemoryFileById(memoryDir, ref) ? [] : [`- ${key} -> ${ref} (not found)`];
        });
        if (badRelations.length) {
          throw new Error(
            `Relation targets must be other existing records in this project:\n${badRelations.join("\n")}\nFind the record's @id with memory_search, or drop the relation.`,
          );
        }

        // The flag hides the record's description and tags from the injected list and the change notice,
        // and nothing else: memory_read and memory_search ignore it. So only a secret in a field that is
        // shown without being asked for is a reason to flag; elsewhere the write only warns.
        const detectedSensitive = hasSensitiveMemoryInput({ description, tags: labels, id: target.id });
        const secretFields = Object.entries({ summary, claims, facts, relations, notes })
          .filter(([, value]) => hasSensitiveMemoryInput(value))
          .map(([field]) => field);
        // Omitted on an overwrite keeps a stored flag (same shape as lifespan): the flags that remain are
        // mostly the writer's explicit ones, with nothing for the rules to re-detect, so an update that
        // does not mention it must not unflag the record. An explicit false clears it.
        const keptSensitive = sensitive === undefined && existing?.frontmatter.sensitive === true;
        const finalSensitive = sensitive === undefined ? detectedSensitive || keptSensitive : sensitive;
        const today = getCurrentDate();
        const frontmatter: MemoryFrontmatter = {
          ...existing?.frontmatter,
          description,
          summary: effSummary,
          claims: effClaims,
          created: existing?.frontmatter.created ?? today,
          updated: today,
          ...((tags || concepts) && { tags: labels }),
          ...(lifespan && { lifespan }),
        };
        delete frontmatter.concepts;
        if (target.kind !== "state") delete frontmatter.lifespan;
        if (finalSensitive) frontmatter.sensitive = true;
        else delete frontmatter.sensitive;
        delete frontmatter.id;
        delete frontmatter.kind;
        // An explicit write makes the record current again, so a supersede marker on it is cleared.
        const clearedSuperseder =
          frontmatter.supersededBy && supersededByExists(memoryDir, frontmatter.supersededBy)
            ? frontmatter.supersededBy
            : undefined;
        delete frontmatter.supersededBy;
        delete frontmatter.supersededAt;

        // The size limit is checked on the file text itself, built here and written unchanged below.
        assertRecordSize(
          stringifyFrontmatter(memoryContent, frontmatter),
          keptFields.map((field) => [field, Buffer.byteLength(keptBytesOf(field), "utf-8")] as const),
        );

        // Write-then-mark: the new record is written FIRST, so an interrupted run leaves the new
        // record plus a few not-yet-hidden records (harmless duplication) instead of lost content.
        writeMemoryFile(target.filePath, memoryContent, frontmatter);
        const afterRaw = fs.readFileSync(target.filePath, "utf-8");
        const overwriteDiff = beforeRaw === undefined ? undefined : buildMemoryOverwriteDiff(beforeRaw, afterRaw);
        upsertMemoryCatalog(memoryDir, target.filePath);

        // Mark superseded targets after the new record exists, so supersededBy always points at a
        // live record. Targets a live record already supersedes are skipped and reported.
        const supersededIds: string[] = [];
        const skipped: Array<{ id: string; reason: string }> = [];
        try {
          for (const supersedeTarget of supersedeTargets) {
            if (supersedeTarget.supersededBy && supersededByExists(memoryDir, supersedeTarget.supersededBy)) {
              skipped.push({
                id: supersedeTarget.id,
                reason: `already superseded by @${supersedeTarget.supersededBy}`,
              });
              continue;
            }
            markRecordSuperseded(memoryDir, supersedeTarget.filePath, target.id);
            supersededIds.push(supersedeTarget.id);
          }
        } catch (error) {
          // Best-effort restore (not a guarantee): put back the target record (prior bytes when it
          // pre-existed, otherwise delete the fresh file) and clear the markers already written.
          try {
            if (targetExists && beforeRaw !== undefined) {
              fs.writeFileSync(target.filePath, beforeRaw);
            } else {
              fs.rmSync(target.filePath, { force: true });
            }
          } catch {
            // ignore: the restore write failed or the file was already gone
          }
          for (const id of supersededIds) {
            try {
              const markedPath = findMemoryFileById(memoryDir, id);
              const markedMemory = markedPath ? readMemoryFile(markedPath) : null;
              if (markedPath && markedMemory) {
                const restored = { ...markedMemory.frontmatter };
                delete restored.supersededBy;
                delete restored.supersededAt;
                writeMemoryFile(markedPath, markedMemory.content, restored);
              }
            } catch {
              // ignore per-record restore failures
            }
          }
          rebuildMemoryCatalog(memoryDir);
          throw new Error(`memory_write failed partway and was rolled back best-effort: ${(error as Error).message}`);
        }

        onOwnMutation?.(target.id, ...supersededIds);

        const relTarget = path.relative(memoryDir, target.filePath);
        const warnings = buildMemoryWriteWarnings({
          storedSummary: effSummary,
          storedClaims: effClaims,
          // the facts of the file as just written, so a kept raw body is judged by what it holds
          storedFacts: parseMemoryFacts(memoryContent).facts,
          storedNotes: effNotes,
          notes,
          finalSensitive,
          detectedSensitive,
          keptSensitive,
          secretFields,
        });
        const writeWarnings = formatMemoryWriteWarnings(warnings);
        const operation = beforeRaw === undefined ? "create" : "overwrite";

        // Merge receipt: structured fields of each marked source the distilled
        // record did NOT carry over. Claims match fuzzily (normalized equality
        // or containment in the merged content); fact keys and labels exactly.
        // Makes the merge loss visible at merge time, before passive prune can
        // delete the source record for good.
        const normalizeClaimText = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
        const mergedFactKeys = new Set(Object.keys(parseMemoryFacts(memoryContent).facts ?? {}));
        const mergedLabelSet = new Set(frontmatter.tags ?? []);
        const mergedClaimSet = new Set((frontmatter.claims ?? []).map(normalizeClaimText));
        const mergedContentNorm = normalizeClaimText(memoryContent);
        const receipts: Array<{
          id: string;
          missingClaims: string[];
          missingFactKeys: string[];
          missingLabels: string[];
        }> = [];
        for (const source of supersedeTargets) {
          if (!supersededIds.includes(source.id)) continue;
          const missingClaims = (source.claims ?? []).filter((claim) => {
            const norm = normalizeClaimText(claim);
            return !mergedClaimSet.has(norm) && !mergedContentNorm.includes(norm);
          });
          const missingFactKeys = source.factKeys.filter((key) => !mergedFactKeys.has(key));
          const missingLabels = source.labels.filter((label) => !mergedLabelSet.has(label));
          if (missingClaims.length || missingFactKeys.length || missingLabels.length) {
            receipts.push({ id: source.id, missingClaims, missingFactKeys, missingLabels });
          }
        }

        const status =
          operation === "overwrite"
            ? `Memory file overwritten: ${relTarget} (@${target.id})`
            : `Memory file written: ${relTarget} (@${target.id})`;
        const responseParts = [status];
        if (initialized) responseParts.push(`Initialized project memory: ${memoryDir}`);
        if (similarNote.length) {
          responseParts.push(
            `Similar state records exist; if this repeats one, write to its path instead:\n${similarNote.join("\n")}`,
          );
        }
        if (supersededIds.length) responseParts.push(`Superseded: ${supersededIds.map((id) => `@${id}`).join(", ")}`);
        if (skipped.length) {
          responseParts.push(`Skipped: ${skipped.map((entry) => `@${entry.id} (${entry.reason})`).join(", ")}`);
        }
        if (clearedSuperseder) {
          responseParts.push(
            `Cleared superseded marker (was superseded by @${clearedSuperseder}); record is current again.`,
          );
        }
        // The agent gets a receipt of what the write changed, not the diff: the diff was a median 4.5 KB
        // against 1.9 KB sent, and the person still sees it in the expanded view, drawn from details.
        if (beforeRaw !== undefined) {
          responseParts.push(
            formatOverwriteReceipt({
              replaced: replacedFields,
              removed: removedFields,
              kept: keptFields,
              claimsBefore,
              claimsAfter: effClaims?.length ?? 0,
              removedKeys,
            }),
          );
        }
        if (receipts.length) {
          const receiptLines = receipts.map((r) => {
            const parts: string[] = [];
            if (r.missingClaims.length)
              parts.push(`${r.missingClaims.length} claim(s): ${r.missingClaims.map((c) => `"${c}"`).join(", ")}`);
            if (r.missingFactKeys.length)
              parts.push(`${r.missingFactKeys.length} fact key(s): ${r.missingFactKeys.join(", ")}`);
            if (r.missingLabels.length) parts.push(`${r.missingLabels.length} tag(s): ${r.missingLabels.join(", ")}`);
            return `  @${r.id} - ${parts.join("; ")}`;
          });
          responseParts.push(
            ["Merge receipt - not carried over (fold into this record or accept the loss):", ...receiptLines].join(
              "\n",
            ),
          );
        }
        if (writeWarnings) responseParts.push(writeWarnings);
        return {
          content: [{ type: "text", text: responseParts.join("\n\n") }],
          details: {
            path: target.filePath,
            operation,
            initialized,
            diff: overwriteDiff,
            frontmatter: { ...frontmatter, id: target.id, kind: target.kind },
            receipt: receipts,
            superseded: supersededIds,
            skipped,
            warnings,
          },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Failed to write memory file: ${(error as Error).message}` }],
          details: { error: true },
        };
      }
    },

    renderCall: (args, theme) => new Text(buildToolCallText("memory_write", args, theme), 0, 0),
    renderResult: (result, options, theme) => {
      const details = result.details as {
        frontmatter?: { description?: string; tags?: string[] };
        diff?: MemoryOverwriteDiffSummary;
      };
      return renderMemoryResult(result, options, theme, {
        description: details?.frontmatter?.description,
        tags: details?.frontmatter?.tags,
        diff: details?.diff,
      });
    },
  });
}

export function registerMemoryDelete(pi: ExtensionAPI, settings: MemoryMdSettings, onOwnMutation?: OwnMutation): void {
  pi.registerTool({
    name: "memory_delete",
    label: "Memory Delete",
    description: "Delete a project memory record by stable @id or path, then update the derived catalog",
    parameters: Type.Object({
      path: Type.String({ description: "Stable @id or memory path to delete" }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { path: target } = params as { path: string };
      const memoryDir = getMemoryDir(settings, ctx.cwd);
      try {
        const deleted = deleteMemoryFile(memoryDir, target);
        onOwnMutation?.(deleted.id, ...deleted.unhidden);
        const responseParts = [`Memory deleted: ${deleted.path} (@${deleted.id})`];
        if (deleted.unhidden.length) {
          responseParts.push(
            `Superseded markers cleared (resurrected): ${deleted.unhidden.map((id) => `@${id}`).join(", ")}`,
          );
        }
        return {
          content: [{ type: "text", text: responseParts.join("\n\n") }],
          details: deleted,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Failed to delete memory: ${(error as Error).message}` }],
          details: { error: true },
        };
      }
    },

    renderCall: (args, theme) => new Text(buildToolCallText("memory_delete", args, theme), 0, 0),
    renderResult: (result, options, theme) => renderCollapsed("Memory delete", getResultText(result), options, theme),
  });
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

// One label rule for both output modes: the supersede marker is shown only when the superseding
// record still exists, which is the same condition that hides the record from default results.
function supersededSuffix(memoryDir: string, supersededBy?: string): string {
  return supersededBy && supersededByExists(memoryDir, supersededBy) ? ` (superseded by @${supersededBy})` : "";
}

function buildMemoryListResult(
  memoryDir: string,
  kind?: "state" | "event",
  includeSuperseded?: boolean,
  page = 1,
  limit = DEFAULT_LIST_LIMIT,
) {
  const catalogEntries = getMemoryCatalog(memoryDir);
  const visibleEntries = includeSuperseded ? catalogEntries : filterSupersededEntries(memoryDir, catalogEntries);
  const allFiles = visibleEntries
    .filter((entry) => !kind || entry.kind === kind)
    .sort(
      (a, b) =>
        memoryTimestamp(path.join(memoryDir, b.path), b) - memoryTimestamp(path.join(memoryDir, a.path), a) ||
        a.path.localeCompare(b.path),
    )
    .map((entry) => ({
      path: entry.path,
      id: entry.id,
      kind: entry.kind,
      description: entry.description,
      supersededBy: entry.supersededBy,
      age: formatMemoryAge(entry.updated ?? entry.created),
    }));
  const total = allFiles.length;
  const pageSize = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(limit)));
  const pageNumber = Math.max(1, Math.floor(page));
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const start = (pageNumber - 1) * pageSize;
  const files = allFiles.slice(start, start + pageSize);
  const list = files
    .map(
      (entry) =>
        `  - ${entry.path} (@${entry.id})${supersededSuffix(memoryDir, entry.supersededBy)}\n    ${entry.kind}${entry.age ? `, ${entry.age}` : ""}: ${entry.description ?? "No description"}`,
    )
    .join("\n");
  const nextArgs = [
    `page: ${pageNumber + 1}`,
    ...(pageSize !== DEFAULT_LIST_LIMIT ? [`limit: ${pageSize}`] : []),
    ...(kind ? [`kind: "${kind}"`] : []),
    ...(includeSuperseded ? ["includeSuperseded: true"] : []),
  ];
  const header =
    !files.length && total
      ? `Memory files: page ${pageNumber} is past the last page (${total} records, ${pages} page${pages > 1 ? "s" : ""}, ${pageSize} per page)`
      : `Memory files (showing ${total ? start + 1 : 0}-${start + files.length} of ${total}, newest first)`;
  const next = start + files.length < total ? `\n\nMore: memory_search({ ${nextArgs.join(", ")} })` : "";
  return {
    content: [{ type: "text" as const, text: `${header}:\n\n${list}${next}` }],
    details: { mode: "list", files, count: files.length, total, page: pageNumber, limit: pageSize },
  };
}

export function registerMemorySearch(pi: ExtensionAPI, settings: MemoryMdSettings): void {
  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search every field of the project's memory records, or omit query to list records with their @id." +
      " Supports regex (e.g. 'typescript|javascript', 'fail.*build')." +
      " Multi-word queries use OR logic ranked by relevance -- use keywords, not full sentences." +
      " Without a query it lists records newest first, `limit` (default 50) per `page`.",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description:
            "Search terms or regex pattern (e.g. 'hook|inject', 'fail.*build'). Multi-word = OR ranked by relevance. Omit to list records (see limit/page).",
        }),
      ),
      kind: Type.Optional(
        Type.Union([Type.Literal("state"), Type.Literal("event")], {
          description: "Limit results to current state or time-bound events",
        }),
      ),
      includeSuperseded: Type.Optional(
        Type.Boolean({ description: "Include records hidden because a newer record supersedes them" }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: `List mode only: records per page (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})`,
        }),
      ),
      page: Type.Optional(Type.Integer({ minimum: 1, description: "List mode only: 1-based page number (default 1)" })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { query, kind, includeSuperseded, limit, page } = params as {
        query?: string;
        kind?: "state" | "event";
        includeSuperseded?: boolean;
        limit?: number;
        page?: number;
      };
      const memoryDir = getMemoryDir(settings, ctx.cwd);

      try {
        if (!query?.trim()) return buildMemoryListResult(memoryDir, kind, includeSuperseded, page, limit);

        const catalogEntries = getMemoryCatalog(memoryDir);
        const visibleEntries = includeSuperseded ? catalogEntries : filterSupersededEntries(memoryDir, catalogEntries);
        const fileMap = new Map<string, import("./types.js").MemoryFile>();
        for (const entry of visibleEntries) fileMap.set(entry.path, memoryFileFromCatalogEntry(memoryDir, entry));
        const hits = searchMemoryFiles({ files: fileMap, query, kind });

        const catalogByPath = new Map(catalogEntries.map((entry) => [entry.path, entry]));
        const results = hits.map((h) => {
          const entry = catalogByPath.get(h.path);
          const id = entry?.id ?? h.path;
          return {
            path: h.path,
            id,
            kind: entry?.kind,
            supersededBy: entry?.supersededBy,
            age: formatMemoryAge(entry?.updated ?? entry?.created),
            match: h.snippet,
            matchCount: h.matchCount,
            matchedIn: h.matchedIn,
            next: `memory_read({ path: "@${id}" })`,
          };
        });

        // A record whose snippet was shown has been used, same as one opened with memory_read.
        noteMemoryRead(
          memoryDir,
          results.map((r) => r.id),
        );

        return {
          content: [
            {
              type: "text",
              text:
                results.length === 0
                  ? "No results found."
                  : `Found ${results.length} result(s):\n\n${results
                      .map(
                        (r) =>
                          `  ${r.path} (@${r.id})${r.age ? `, updated ${r.age}` : ""}${supersededSuffix(memoryDir, r.supersededBy)}\n  ${r.match}\n  Next: ${r.next}`,
                      )
                      .join("\n\n")}`,
            },
          ],
          details: { mode: "search", results, count: results.length, query },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Failed to search memory: ${(error as Error).message}` }],
          details: { error: true },
        };
      }
    },

    renderCall: (args, theme) => new Text(buildToolCallText("memory_search", args, theme), 0, 0),
    renderResult: (result, options, theme) => {
      const details = result.details as { mode?: string };
      return renderCountResult(result, options, theme, details?.mode === "list" ? "memory files" : "result(s)");
    },
  });
}

export function registerAllMemoryTools(
  pi: ExtensionAPI,
  settings: MemoryMdSettings,
  onOwnMutation?: OwnMutation,
): void {
  registerMemoryRead(pi, settings);
  registerMemoryWrite(pi, settings, onOwnMutation);
  registerMemorySearch(pi, settings);
  registerMemoryDelete(pi, settings, onOwnMutation);
}
