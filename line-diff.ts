/**
 * Line diff of two texts as changed-line hunks, no context lines.
 * Ported from pi-utilities `src/edit/diff.ts` at b1a9aac (`lineOps`, `lcsOps`, `diffHunks`,
 * `countChanges`, `formatDiffs`); copied, since this plugin has no runtime dependencies.
 * One departure: `formatDiffs` drops only the blank separator after the last hunk. The source
 * calls `trimEnd()`, which also eats the space of a final `+ ` or `- ` line for a blank line.
 */

export type EditDiff = {
  oldStart: number;
  newStart: number;
  oldLines: string[];
  newLines: string[];
};

/** Render hunks under a `── title ──` header. Hunk headers use new-file line numbers. */
export function formatDiffs(diffs: EditDiff[], title = "diff"): string {
  if (diffs.length === 0) return "";
  const chunks: string[] = [`── ${title} ──`];

  for (const diff of diffs) {
    if (diff.newLines.length <= 1) {
      chunks.push(`:${diff.newStart}`);
    } else {
      chunks.push(`:${diff.newStart}-${diff.newStart + diff.newLines.length - 1}`);
    }
    for (const line of diff.oldLines) chunks.push(`- ${line}`);
    for (const line of diff.newLines) chunks.push(`+ ${line}`);
    chunks.push("");
  }

  chunks.pop(); // the blank separator after the last hunk
  return chunks.join("\n");
}

type LineOp = { type: "same"; line: string } | { type: "del"; line: string } | { type: "add"; line: string };

const MAX_LCS_CELLS = 4_000_000;

/**
 * Split into diff lines; a single trailing "" (newline terminator artifact)
 * is dropped so an empty file is [] and a final newline is not a change.
 */
function splitDiffLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Line-level diff ops for two contents. Common prefix/suffix is trimmed
 * first; the middle goes through an LCS DP when small enough, otherwise it
 * degrades to one full replace block (correct, just not minimal).
 */
function lineOps(oldContent: string, newContent: string): LineOp[] {
  const a = splitDiffLines(oldContent);
  const b = splitDiffLines(newContent);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: LineOp[] = [];
  for (const line of a.slice(0, start)) ops.push({ type: "same", line });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    ops.push(...lcsOps(midA, midB));
  } else {
    for (const line of midA) ops.push({ type: "del", line });
    for (const line of midB) ops.push({ type: "add", line });
  }

  for (const line of a.slice(endA)) ops.push({ type: "same", line });
  return ops;
}

function lcsOps(a: string[], b: string[]): LineOp[] {
  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) return b.map((line) => ({ type: "add" as const, line }));
  if (b.length === 0) return a.map((line) => ({ type: "del" as const, line }));

  // dp[i][j] = LCS length of a[i..] and b[j..]
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = new Int32Array(rows * cols);
  const dpAt = (r: number, c: number): number => dp[r * cols + c] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * cols + j] = a[i] === b[j] ? dpAt(i + 1, j + 1) + 1 : Math.max(dpAt(i + 1, j), dpAt(i, j + 1));
    }
  }

  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lineA = a[i];
    const lineB = b[j];
    if (lineA === undefined || lineB === undefined) break;
    if (lineA === lineB) {
      ops.push({ type: "same", line: lineA });
      i++;
      j++;
    } else if (dpAt(i + 1, j) >= dpAt(i, j + 1)) {
      ops.push({ type: "del", line: lineA });
      i++;
    } else {
      ops.push({ type: "add", line: lineB });
      j++;
    }
  }
  for (const line of a.slice(i)) ops.push({ type: "del", line });
  for (const line of b.slice(j)) ops.push({ type: "add", line });
  return ops;
}

/** Changed-line hunks (1-based starts, no context lines) between two contents. */
export function diffHunks(oldContent: string, newContent: string): EditDiff[] {
  const ops = lineOps(oldContent, newContent);
  const hunks: EditDiff[] = [];
  let hunk: EditDiff | null = null;
  let oldLine = 1;
  let newLine = 1;

  for (const op of ops) {
    if (op.type === "same") {
      hunk = null;
      oldLine++;
      newLine++;
      continue;
    }
    if (hunk === null) {
      hunk = { oldStart: oldLine, newStart: newLine, oldLines: [], newLines: [] };
      hunks.push(hunk);
    }
    if (op.type === "del") {
      hunk.oldLines.push(op.line);
      oldLine++;
    } else {
      hunk.newLines.push(op.line);
      newLine++;
    }
  }
  return hunks;
}

export function countChanges(diffs: EditDiff[]): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;
  for (const diff of diffs) {
    additions += diff.newLines.length;
    removals += diff.oldLines.length;
  }
  return { additions, removals };
}
