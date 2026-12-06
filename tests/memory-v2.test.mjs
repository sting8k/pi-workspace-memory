import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter, stringifyFrontmatter } from "../.test-dist/frontmatter.js";
import {
  buildMemoryContext,
  buildStructuredMemoryContent,
  createMemoryId,
  deleteMemoryFile,
  ensureProjectMemoryInitialized,
  expireUnusedMemory,
  findMemoryFileById,
  formatMemoryRead,
  getMemoryCatalog,
  getMemoryDir,
  MEMORY_FACTS_END,
  MEMORY_FACTS_START,
  memoryFileFromCatalogEntry,
  normalizeLabel,
  parseMemoryFacts,
  readMemoryFile,
  rebuildMemoryCatalog,
  recordProjectOrigin,
  resolveMemoryPath,
  resolveMemoryWriteTarget,
  splitStoredBody,
  sweepPrunableMemory,
  takeFollowNotice,
  upsertMemoryCatalog,
  validateMemoryContent,
  writeMemoryFile,
} from "../.test-dist/memoryMdCore.js";
import { searchMemoryFiles } from "../.test-dist/search-engine.js";
import {
  registerMemoryDelete,
  registerMemoryRead,
  registerMemorySearch,
  registerMemoryWrite,
} from "../.test-dist/tools.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-v2-"));
  const workspace = path.join(root, "My Project");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  const settings = { localPath: path.join(root, "memory") };
  return { root, workspace, settings };
}

// New states must declare a lifespan. Tests about other behavior get "standing" filled in here;
// pass { rawWrite: true } to exercise memory_write exactly as called.
function fakePi({ rawWrite = false } = {}) {
  const tools = new Map();
  return {
    tools,
    pi: {
      registerTool(tool) {
        if (tool.name !== "memory_write" || rawWrite) {
          tools.set(tool.name, tool);
          return;
        }
        tools.set(tool.name, {
          ...tool,
          execute: (id, params, ...rest) => {
            const isState = params.kind === "state" || /^(state\/|records\/state\.)/.test(params.path ?? "");
            return tool.execute(
              id,
              isState && !params.lifespan ? { lifespan: "standing", ...params } : params,
              ...rest,
            );
          },
        });
      },
    },
  };
}

// Folder stat that does not depend on the host filesystem: overlayfs and some others report no creation time.
const stat = (dir) => {
  try {
    const s = fs.statSync(dir, { bigint: true });
    return { dev: s.dev, ino: s.ino, birthtimeNs: s.birthtimeNs || 1n };
  } catch {
    return null;
  }
};
const noBirthtime = (dir) => {
  const s = stat(dir);
  return s && { ...s, birthtimeNs: 0n };
};

function project(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

// What the first memory_write in a folder does to the store, minus the record itself.
function remember(settings, workspace, statDir = stat) {
  const dir = getMemoryDir(settings, workspace, statDir);
  ensureProjectMemoryInitialized(dir);
  recordProjectOrigin(dir, workspace, statDir);
  fs.writeFileSync(path.join(dir, "records", "state.mark.md"), workspace);
  return dir;
}

const readOrigin = (dir) => JSON.parse(fs.readFileSync(path.join(dir, ".origin.json"), "utf-8"));
const owner = (dir) => fs.readFileSync(path.join(dir, "records", "state.mark.md"), "utf-8");
const projectsOf = (settings) => {
  const dir = path.join(settings.localPath, "projects");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

initTheme(undefined, false);

const renderTheme = {
  fg: (role, text) => `[${role}]${text}[/${role}]`,
  bold: (text) => text,
};

function renderToolText(component) {
  return component.render(500).join("\n");
}

test("memory_write create returns success with soft quality warnings", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = new AbortController().signal;

    const result = await tools.get("memory_write").execute(
      "write-create",
      {
        path: "events/create-diff.md",
        kind: "event",
        description: "Create diff test",
        content: "# Created\n",
      },
      signal,
      () => {},
      { cwd: workspace },
    );

    assert.equal(result.details.operation, "create");
    assert.equal(result.details.diff, undefined);
    assert.match(
      result.content[0].text,
      /^Memory file written: records\/event\.create-diff\.md \(@event\.create-diff\)/,
    );
    assert.match(result.content[0].text, /Memory write warnings:/);
    assert.match(result.content[0].text, /Add a one-sentence summary/);
    // the old `content` arrives as notes, and a record with notes is not asked for a claim or fact
    assert.deepEqual(result.details.warnings, [
      "Add a one-sentence summary so future searches do not need full prose.",
    ]);
    assert.doesNotMatch(result.content[0].text, /overwritten|── diff ──/);

    // the path decides the lifecycle: a `kind` an older call still passes is ignored, even when it disagrees
    const mismatched = await tools
      .get("memory_write")
      .execute(
        "write-mismatched-kind",
        { path: "events/wrong-kind.md", kind: "state", description: "Kind disagrees with the path", claims: ["c"] },
        signal,
        () => {},
        { cwd: workspace },
      );
    assert.notEqual(mismatched.details?.error, true);
    assert.equal(mismatched.details.frontmatter.kind, "event");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the sensitive flag follows the fields it hides: description and tags, not the body", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const write = (args) =>
      tools.get("memory_write").execute("w", args, new AbortController().signal, () => {}, { cwd: workspace });
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    // a secret in the body or claims is not hidden by the flag, so it does not set it
    const body = await write({
      path: "events/ops-access.md",
      kind: "event",
      description: "Ops access token path",
      summary: "Ops access details include credential paths",
      claims: [`token ${secret}`],
      facts: { db_password: "r9mXm9Eo0GMbj9Qw" },
    });
    assert.equal(body.details.frontmatter.sensitive, undefined);
    assert.match(body.content[0].text, /Secret-shaped value in claims, facts: the record stays listed/);
    assert.match(buildMemoryContext(settings, workspace), /Ops access token path/);

    // in the description it is shown in the injected list, so it is flagged
    const shown = await write({
      path: "events/shown.md",
      kind: "event",
      description: `Deploy key ${secret}`,
      claims: ["x"],
    });
    assert.equal(shown.details.frontmatter.sensitive, true);
    assert.match(shown.content[0].text, /secret-shaped value in the description, tags or id marked this record/);
    assert.doesNotMatch(buildMemoryContext(settings, workspace), /Deploy key/);

    // an overwrite that does not mention the flag keeps it; an explicit false clears it
    const kept = await write({
      path: "events/shown.md",
      kind: "event",
      description: "Deploy key rotated away",
      claims: ["x"],
    });
    assert.equal(kept.details.frontmatter.sensitive, true);
    assert.match(kept.content[0].text, /keeps the sensitive flag it was stored with/);
    const unflagged = await write({
      path: "events/shown.md",
      kind: "event",
      description: "Deploy key rotated away",
      claims: ["x"],
      sensitive: false,
    });
    assert.equal(unflagged.details.frontmatter.sensitive, undefined);

    // the caller always wins, both ways
    const forced = await write({
      path: "events/forced.md",
      kind: "event",
      description: "No secret",
      claims: ["x"],
      sensitive: true,
    });
    assert.equal(forced.details.frontmatter.sensitive, true);
    const refused = await write({
      path: "events/refused.md",
      kind: "event",
      description: `Deploy key ${secret}`,
      claims: ["x"],
      sensitive: false,
    });
    assert.equal(refused.details.frontmatter.sensitive, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write overwrite diff preserves a terminal-newline change", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const tool = tools.get("memory_write");
    const signal = new AbortController().signal;

    await tool.execute(
      "write-no-terminal-newline",
      {
        path: "events/terminal-newline.md",
        kind: "event",
        description: "Terminal newline test",
        content: "# Terminal newline",
      },
      signal,
      () => {},
      { cwd: workspace },
    );
    const result = await tool.execute(
      "write-with-terminal-newline",
      {
        path: "events/terminal-newline.md",
        kind: "event",
        description: "Terminal newline test",
        content: "# Terminal newline\n",
      },
      signal,
      () => {},
      { cwd: workspace },
    );

    assert.equal(result.details.operation, "overwrite");
    assert.equal(result.details.diff.newLines.at(-1), "");
    assert.match(result.details.diff.text, /\n\+ /);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an overwrite answers with a receipt, and the person still gets the diff", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const tool = tools.get("memory_write");
    const signal = new AbortController().signal;

    await tool.execute(
      "write-before",
      {
        path: "events/overwrite-diff.md",
        kind: "event",
        description: "Overwrite diff test",
        summary: "First summary",
        claims: ["first claim"],
      },
      signal,
      () => {},
      { cwd: workspace },
    );
    const result = await tool.execute(
      "write-after",
      {
        path: "events/overwrite-diff.md",
        kind: "event",
        description: "Overwrite diff test",
        summary: "Second summary",
        claims: ["second claim"],
      },
      signal,
      () => {},
      { cwd: workspace },
    );

    const text = result.content[0].text;
    assert.equal(result.details.operation, "overwrite");
    assert.match(text, /^Memory file overwritten: records\/event\.overwrite-diff\.md \(@event\.overwrite-diff\)/);
    // the agent gets names and counts, no diff and no values
    assert.doesNotMatch(text, /── diff ──/);
    assert.doesNotMatch(text, /First summary|second claim/);
    assert.match(text, /replaced summary, claims/);
    assert.match(text, /claims 1 -> 1/);
    assert.equal(result.details.diff.additions, result.details.diff.newLines.length);
    assert.equal(result.details.diff.removals, result.details.diff.oldLines.length);

    // the person's view keeps the diff, drawn from details, which the model never sees
    const collapsed = renderToolText(tool.renderResult(result, { expanded: false, isPartial: false }, renderTheme));
    assert.match(collapsed, new RegExp(`\\[success\\]\\+${result.details.diff.additions}\\[/success\\]`));
    assert.match(collapsed, new RegExp(`\\[error\\]-${result.details.diff.removals}\\[/error\\]`));
    assert.match(collapsed, /overwrite/);

    const expanded = renderToolText(tool.renderResult(result, { expanded: true, isPartial: false }, renderTheme));
    assert.match(expanded, /\[success\]\+ summary: "Second summary"\[\/success\]/);
    assert.match(expanded, /\[error\]- summary: "First summary"\[\/error\]/);

    // a create has no receipt
    const created = await tool.execute(
      "write-create",
      { path: "events/fresh.md", kind: "event", description: "Fresh", claims: ["c"] },
      signal,
      () => {},
      { cwd: workspace },
    );
    assert.doesNotMatch(created.content[0].text, /replaced|kept |nothing changed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write overwrite diff can use compatible legacy existing markdown", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const legacyPath = path.join(memoryDir, "events", "legacy-overwrite.md");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      stringifyFrontmatter("# Legacy heading\n", {
        id: "event.legacy-overwrite",
        kind: "event",
        description: "Legacy original",
        created: "2026-01-01T00:00:00.000Z",
        updated: "2026-01-01T00:00:00.000Z",
      }),
    );

    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const result = await tools.get("memory_write").execute(
      "write-legacy",
      {
        path: "events/legacy-overwrite.md",
        kind: "event",
        description: "Legacy replacement",
        content: "# Replacement heading\n",
      },
      new AbortController().signal,
      () => {},
      { cwd: workspace },
    );

    assert.equal(result.details.operation, "overwrite");
    assert.match(
      result.content[0].text,
      /^Memory file overwritten: records\/event\.legacy-overwrite\.md \(@event\.legacy-overwrite\)/,
    );
    assert.match(result.details.diff.text, /- # Legacy heading/);
    assert.match(result.details.diff.text, /\+ # Replacement heading/);
    assert.equal(fs.existsSync(path.join(memoryDir, "records", "event.legacy-overwrite.md")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("frontmatter parser reads legacy folded descriptions and block tags", () => {
  const parsed = parseFrontmatter(`---
description: >-
  A folded legacy
  description
updated: '2026-06-30'
tags:
  - comfyui
  - benchmark
---
# Report`);
  assert.equal(parsed.data.description, "A folded legacy description");
  assert.deepEqual(parsed.data.tags, ["comfyui", "benchmark"]);
  assert.equal(parsed.content, "# Report");
});

test("frontmatter v2 round-trips without external dependencies", () => {
  const serialized = stringifyFrontmatter("# Runtime", {
    id: "state.runtime",
    kind: "state",
    description: "Current runtime",
    tags: [],
    created: "2026-07-11",
  });
  const parsed = parseFrontmatter(serialized);
  assert.deepEqual(parsed.data.tags, []);
  assert.equal(parsed.data.id, "state.runtime");
  assert.equal(parsed.content, "# Runtime");
});

test("project memory is scoped to the Git root slug", () => {
  const { root, workspace, settings } = fixture();
  try {
    const nested = path.join(workspace, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(getMemoryDir(settings, nested), path.join(settings.localPath, "projects", "my-project"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a linked git worktree shares the main checkout's memory; a submodule keeps its own", () => {
  const { root, workspace, settings } = fixture();
  try {
    const mainDir = remember(settings, workspace);
    const worktree = path.join(root, "My Project-feature");
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(workspace, ".git", "worktrees", "feature")}\n`);
    assert.equal(getMemoryDir(settings, path.join(worktree, "src")), mainDir);
    assert.equal(readOrigin(mainDir).path, workspace);

    const submodule = path.join(workspace, "vendor", "lib");
    fs.mkdirSync(submodule, { recursive: true });
    fs.writeFileSync(path.join(submodule, ".git"), "gitdir: ../../.git/modules/lib\n");
    assert.equal(getMemoryDir(settings, submodule), path.join(settings.localPath, "projects", "lib"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("new writes use identity-addressed records with inferred metadata", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const target = resolveMemoryWriteTarget(memoryDir, "events/size-report.md");
    assert.equal(target.id, "event.size-report");
    assert.equal(path.relative(memoryDir, target.filePath), path.join("records", "event.size-report.md"));

    writeMemoryFile(target.filePath, "# Size report", {
      description: "Size report",
      tags: ["benchmark"],
      created: "2026-07-11",
      updated: "2026-07-11",
    });
    upsertMemoryCatalog(memoryDir, target.filePath);

    const memory = readMemoryFile(target.filePath);
    assert.equal(memory.frontmatter.id, "event.size-report");
    assert.equal(memory.frontmatter.kind, "event");
    assert.equal(findMemoryFileById(memoryDir, "@event.size-report"), target.filePath);
    assert.equal(getMemoryCatalog(memoryDir).at(0).path, path.join("records", "event.size-report.md"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory paths cannot escape the current project", () => {
  assert.throws(() => resolveMemoryPath("/tmp/project-memory", "../other.md"), /must stay inside/);
});

test("logical IDs are deterministic for new files", () => {
  assert.equal(
    createMemoryId("/memory/projects/demo", "/memory/projects/demo/events/2026-07-11-report.md", "event"),
    "event.2026-07-11-report",
  );
});

test("facts DSL accepts JSON values and stable relations", () => {
  const valid = `${MEMORY_FACTS_START}\nruntime.vram_gib = 24\nrelated.report -> @event.benchmark-1\n${MEMORY_FACTS_END}`;
  assert.deepEqual(validateMemoryContent(valid), { valid: true });

  const invalid = `${MEMORY_FACTS_START}\nruntime.vram = 24 GiB\n${MEMORY_FACTS_END}`;
  assert.match(validateMemoryContent(invalid).error ?? "", /valid JSON/);
});

test("labels live in tags: a call passing concepts has them normalized into tags, and old records stay findable", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemorySearch(pi, settings);
    const signal = new AbortController().signal;

    const writeResult = await tools.get("memory_write").execute(
      "write-1",
      {
        path: "events/label-tool.md",
        kind: "event",
        description: "Label tool test",
        summary: "Concepts passed by a caller are stored as tags",
        tags: ["given-tag"],
        concepts: ["Café Memory", "ID based records", "given-tag"],
        claims: ["One label field"],
      },
      signal,
      () => {},
      { cwd: workspace },
    );
    assert.deepEqual(writeResult.details.frontmatter.tags, ["given-tag", "cafe-memory", "id-based-records"]);
    assert.equal("concepts" in writeResult.details.frontmatter, false);
    assert.equal(normalizeLabel("Café Memory"), "cafe-memory");

    // a record written before tags became the one label field: its concepts are searched and shown as tags
    const legacy = resolveMemoryWriteTarget(memoryDir, "events/legacy-labels.md");
    writeMemoryFile(legacy.filePath, "", {
      description: "Legacy labels",
      tags: ["stored-tag"],
      concepts: ["stored-concept"],
    });
    upsertMemoryCatalog(memoryDir, legacy.filePath);
    assert.deepEqual(getMemoryCatalog(memoryDir).find((e) => e.id === "event.legacy-labels").tags, [
      "stored-tag",
      "stored-concept",
    ]);
    assert.match(formatMemoryRead(readMemoryFile(legacy.filePath)), /Tags: stored-tag, stored-concept/);

    for (const query of ["cafe-memory", "stored-concept"]) {
      const hit = await tools.get("memory_search").execute("s", { query }, signal, () => {}, { cwd: workspace });
      assert.equal(hit.details.count, 1, query);
      assert.ok(hit.details.results[0].matchedIn.includes("tags"), query);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory delete removes records and reconciles derived metadata", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(memoryDir, { recursive: true });

    const keptTarget = resolveMemoryWriteTarget(memoryDir, "events/kept.md");
    writeMemoryFile(keptTarget.filePath, "# Kept", { description: "Kept", tags: ["kept-tag"] });
    upsertMemoryCatalog(memoryDir, keptTarget.filePath);

    const deleteTarget = resolveMemoryWriteTarget(memoryDir, "events/delete-me.md");
    writeMemoryFile(deleteTarget.filePath, "# Delete me", { description: "Delete me", tags: ["gone-tag"] });
    upsertMemoryCatalog(memoryDir, deleteTarget.filePath);

    const deleted = deleteMemoryFile(memoryDir, "@event.delete-me");
    assert.equal(deleted.id, "event.delete-me");
    assert.equal(fs.existsSync(deleteTarget.filePath), false);
    assert.deepEqual(
      getMemoryCatalog(memoryDir).map((entry) => entry.id),
      ["event.kept"],
    );

    const { pi, tools } = fakePi();
    registerMemoryDelete(pi, settings);
    assert.equal(tools.has("memory_delete"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("structured memory facts normalize nested objects and keys", () => {
  const content = buildStructuredMemoryContent({
    description: "Nested benchmark",
    facts: {
      task_times: { T2_seconds: 72, "Review score": "3/9" },
      "Run ID": "olm-glm-5.2",
    },
    relations: { "Evidence Link": "event.memory-v3" },
  });

  assert.deepEqual(validateMemoryContent(content), { valid: true });
  const semantic = parseMemoryFacts(content);
  assert.deepEqual(semantic.facts, {
    "task_times.t2_seconds": 72,
    "task_times.review_score": "3/9",
    run_id: "olm-glm-5.2",
  });
  assert.equal(semantic.relations["relation.evidence_link"], "@event.memory-v3");
});

test("structured memory records read back in full and are searchable", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const target = resolveMemoryWriteTarget(memoryDir, "events/structured-benchmark.md");
    const content = buildStructuredMemoryContent({
      description: "Structured benchmark",
      summary: "V3 optimizes semantic memory reads with compact projections",
      claims: ["Structured records avoid loading prose when facts are enough"],
      facts: { "benchmark.v3.write_ms": 0.269, "benchmark.sizes": [50, 1000, 10000] },
      relations: { implementation: "@event.memory-v3" },
      notes: "Evidence prose stays optional.",
    });

    assert.deepEqual(validateMemoryContent(content), { valid: true });
    writeMemoryFile(target.filePath, content, {
      description: "Structured benchmark",
      summary: "V3 optimizes semantic memory reads with compact projections",
      claims: ["Structured records avoid loading prose when facts are enough"],
      tags: ["memory-v4", "structured", "semantic-projection"],
      created: "2026-07-11",
      updated: "2026-07-11",
    });
    upsertMemoryCatalog(memoryDir, target.filePath);

    const memory = readMemoryFile(target.filePath);
    const semantic = parseMemoryFacts(memory.content);
    assert.equal(semantic.facts["benchmark.v3.write_ms"], 0.269);
    assert.equal(semantic.relations["relation.implementation"], "@event.memory-v3");

    const catalogEntry = getMemoryCatalog(memoryDir).at(0);
    assert.equal(catalogEntry.summary, "V3 optimizes semantic memory reads with compact projections");
    assert.deepEqual(catalogEntry.tags, ["memory-v4", "structured", "semantic-projection"]);
    assert.equal("content" in catalogEntry, false);
    assert.equal("facts" in catalogEntry, false);
    assert.equal("relations" in catalogEntry, false);
    // The body carries facts and notes only: the summary is stored once, in frontmatter.
    assert.doesNotMatch(content, /^#[^#]/m);
    assert.doesNotMatch(content, /V3 optimizes/);
    assert.doesNotMatch(content, /^## Claims$/m);

    // full prints everything stored: summary and claims from frontmatter, then the body.
    const full = formatMemoryRead(memory);
    assert.match(full, /## Summary\nV3 optimizes semantic memory reads with compact projections/);
    assert.match(full, /## Claims\n- Structured records avoid loading prose when facts are enough/);
    assert.match(full, /Tags: memory-v4, structured, semantic-projection/);
    assert.match(full, /benchmark\.v3\.write_ms = 0\.269/);
    assert.match(full, /Evidence prose/);
    assert.equal(full.match(/V3 optimizes/g).length, 1);

    const summary = formatMemoryRead(memory, "summary");
    assert.match(summary, /## Summary/);
    assert.doesNotMatch(summary, /## Claims/);

    const hits = searchMemoryFiles({
      files: new Map([[catalogEntry.path, memoryFileFromCatalogEntry(memoryDir, catalogEntry)]]),
      query: "semantic-projection",
    });
    assert.equal(hits[0].path, path.join("records", "event.structured-benchmark.md"));
    assert.ok(hits[0].matchedIn.includes("tags"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_search returns stable IDs and a read call for each hit", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const target = resolveMemoryWriteTarget(memoryDir, "events/search-next.md");
    writeMemoryFile(target.filePath, "# Search next\n", {
      description: "Search next step",
      summary: "Search results guide agents to compact knowledge reads",
      claims: ["Search output should include the stable ID and next read call"],
    });
    upsertMemoryCatalog(memoryDir, target.filePath);

    const { pi, tools } = fakePi();
    registerMemorySearch(pi, settings);
    const result = await tools
      .get("memory_search")
      .execute("search-next", { query: "compact knowledge" }, new AbortController().signal, () => {}, {
        cwd: workspace,
      });

    assert.equal(result.details.results[0].id, "event.search-next");
    assert.equal(result.details.results[0].next, 'memory_read({ path: "@event.search-next" })');
    assert.match(result.content[0].text, /records\/event\.search-next\.md \(@event\.search-next\)/);
    assert.match(result.content[0].text, /Next: memory_read\(\{ path: "@event\.search-next" \}\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("search treats metric queries literally while preserving explicit regex", () => {
  const files = new Map([
    [
      "records/event.benchmark.md",
      {
        path: "records/event.benchmark.md",
        frontmatter: {
          id: "event.benchmark",
          kind: "event",
          description: "Memory benchmark metrics",
          tags: ["benchmark"],
        },
        content: [
          "benchmark.v2.id_read_ms_10000 = 98.517",
          "benchmark.v2.latest-10 = 149.367",
          "benchmark.v3.catalog_lookup_ms_10000 = 0",
          "failure occurred during build",
        ].join("\n"),
      },
    ],
    [
      "records/event.decoy.md",
      {
        path: "records/event.decoy.md",
        frontmatter: { id: "event.decoy", kind: "event", description: "Decoy", tags: [] },
        content: "98x517 unrelated value",
      },
    ],
  ]);

  const metrics = searchMemoryFiles({
    files,
    query: "98.517 latest-10 catalog_lookup_ms_10000",
    kind: "event",
  });
  assert.equal(metrics[0].path, "records/event.benchmark.md");
  assert.equal(metrics[0].matchCount, 3);
  assert.equal(
    metrics.some((hit) => hit.path === "records/event.decoy.md"),
    false,
  );

  const regex = searchMemoryFiles({ files, query: "fail.*build" });
  assert.deepEqual(
    regex.map((hit) => hit.path),
    ["records/event.benchmark.md"],
  );
});

test("context injects only the ten most recently updated memories", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 12; day++) {
      const filePath = path.join(memoryDir, day % 2 === 0 ? "state" : "events", `memory-${day}.md`);
      const date = `2026-07-${String(day).padStart(2, "0")}`;
      writeMemoryFile(filePath, `# Memory ${day}`, {
        id: `${day % 2 === 0 ? "state" : "event"}.memory-${day}`,
        kind: day % 2 === 0 ? "state" : "event",
        description: `Memory ${day}`,
        created: date,
        updated: date,
      });
    }

    const secretPath = path.join(memoryDir, "events", "secret.md");
    writeMemoryFile(secretPath, "# Secret", {
      id: "event.secret",
      kind: "event",
      description: "Secret token path",
      sensitive: true,
      created: "2026-07-20",
      updated: "2026-07-20",
    });
    const context = buildMemoryContext(settings, workspace);
    assert.equal(context.split("\n").filter((line) => line.startsWith("- ")).length, 10);
    assert.match(context, /Memory 12/);
    assert.doesNotMatch(context, /Secret token path/);
    assert.match(context, /Memory 3/);
    assert.doesNotMatch(context, /Memory 2(?:\D|$)/);
    assert.doesNotMatch(context, /Memory 1(?:\D|$)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context rebuilds old catalogs before filtering sensitive memories", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const publicPath = path.join(memoryDir, "events", "public.md");
    const secretPath = path.join(memoryDir, "events", "secret.md");
    writeMemoryFile(publicPath, "# Public", {
      id: "event.public",
      kind: "event",
      description: "Public context",
      created: "2026-07-10",
      updated: "2026-07-10",
    });
    writeMemoryFile(secretPath, "# Secret", {
      id: "event.secret",
      kind: "event",
      description: "Secret token path",
      sensitive: true,
      created: "2026-07-20",
      updated: "2026-07-20",
    });

    const publicStats = fs.statSync(publicPath);
    const secretStats = fs.statSync(secretPath);
    fs.writeFileSync(
      path.join(memoryDir, ".catalog.json"),
      `${JSON.stringify(
        {
          version: 3,
          entries: [
            {
              path: path.relative(memoryDir, publicPath),
              id: "event.public",
              kind: "event",
              description: "Public context",
              claims: [],
              tags: [],
              created: "2026-07-10",
              updated: "2026-07-10",
              mtimeMs: publicStats.mtimeMs,
              size: publicStats.size,
            },
            {
              path: path.relative(memoryDir, secretPath),
              id: "event.secret",
              kind: "event",
              description: "Secret token path",
              claims: [],
              tags: [],
              created: "2026-07-20",
              updated: "2026-07-20",
              mtimeMs: secretStats.mtimeMs,
              size: secretStats.size,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const context = buildMemoryContext(settings, workspace);
    assert.match(context, /Public context/);
    assert.doesNotMatch(context, /Secret token path/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(memoryDir, ".catalog.json"), "utf-8")).version, 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Kind-aware injection quota (5 state + 5 event, two-way backfill)
// ============================================================================

function injectedRecordIds(context) {
  return [...context.matchAll(/\(@([^)]+)\)/g)].map((match) => match[1]);
}

function writeDatedMemory(memoryDir, kind, id, day, datePrefix) {
  const filePath = path.join(memoryDir, kind === "state" ? "state" : "events", `${id}.md`);
  const date = `${datePrefix}-${String(day).padStart(2, "0")}`;
  writeMemoryFile(filePath, `# ${id}`, {
    id: `${kind}.${id}`,
    kind,
    description: `${kind} ${id}`,
    created: date,
    updated: date,
  });
}

test("context injects newest state and event records within a 5/5 quota", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 10; day++) {
      writeDatedMemory(memoryDir, day % 2 === 0 ? "state" : "event", `memory-${day}`, day, "2026-08");
    }
    const context = buildMemoryContext(settings, workspace);
    const ids = injectedRecordIds(context);
    const states = ids.filter((id) => id.startsWith("state."));
    const events = ids.filter((id) => id.startsWith("event."));
    assert.equal(ids.length, 10);
    assert.equal(states.length, 5);
    assert.equal(events.length, 5);
    assert.deepEqual(states, [
      "state.memory-10",
      "state.memory-8",
      "state.memory-6",
      "state.memory-4",
      "state.memory-2",
    ]);
    assert.deepEqual(events, [
      "event.memory-9",
      "event.memory-7",
      "event.memory-5",
      "event.memory-3",
      "event.memory-1",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context backfills missing state quota with newest events", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 3; day++) writeDatedMemory(memoryDir, "state", `memory-${day}`, day, "2026-09");
    for (let day = 4; day <= 15; day++) writeDatedMemory(memoryDir, "event", `memory-${day}`, day, "2026-09");
    const context = buildMemoryContext(settings, workspace);
    const ids = injectedRecordIds(context);
    const states = ids.filter((id) => id.startsWith("state."));
    const events = ids.filter((id) => id.startsWith("event."));
    assert.equal(ids.length, 10);
    assert.deepEqual(states, ["state.memory-3", "state.memory-2", "state.memory-1"]);
    assert.equal(events.length, 7);
    assert.deepEqual(events, [
      "event.memory-15",
      "event.memory-14",
      "event.memory-13",
      "event.memory-12",
      "event.memory-11",
      "event.memory-10",
      "event.memory-9",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context backfills missing event quota with newest states", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 8; day++) writeDatedMemory(memoryDir, "state", `memory-${day}`, day, "2026-10");
    for (let day = 9; day <= 10; day++) writeDatedMemory(memoryDir, "event", `memory-${day}`, day, "2026-10");
    const context = buildMemoryContext(settings, workspace);
    const ids = injectedRecordIds(context);
    const states = ids.filter((id) => id.startsWith("state."));
    const events = ids.filter((id) => id.startsWith("event."));
    assert.equal(ids.length, 10);
    assert.equal(states.length, 8);
    assert.equal(events.length, 2);
    assert.deepEqual(states, [
      "state.memory-8",
      "state.memory-7",
      "state.memory-6",
      "state.memory-5",
      "state.memory-4",
      "state.memory-3",
      "state.memory-2",
      "state.memory-1",
    ]);
    assert.deepEqual(events, ["event.memory-10", "event.memory-9"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context injects only events when a project has no state records", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 12; day++) writeDatedMemory(memoryDir, "event", `memory-${day}`, day, "2026-11");
    const context = buildMemoryContext(settings, workspace);
    const ids = injectedRecordIds(context);
    assert.equal(ids.length, 10);
    assert.equal(ids.filter((id) => id.startsWith("state.")).length, 0);
    assert.equal(ids.filter((id) => id.startsWith("event.")).length, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context is empty for a project with no memory files", () => {
  const { root, workspace, settings } = fixture();
  try {
    assert.equal(buildMemoryContext(settings, workspace), "");
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(memoryDir, { recursive: true });
    assert.equal(buildMemoryContext(settings, workspace), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
function toolSignal() {
  return new AbortController().signal;
}

// ============================================================================
// Sensitive detection and flag recomputation
// ============================================================================

test("secret detection reads value shapes, not words", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = new AbortController().signal;

    const harmless = await tools.get("memory_write").execute(
      "write-harmless",
      {
        path: "events/token-cost.md",
        kind: "event",
        description: "Token cost review",
        summary: "LLM token usage summary",
        claims: ["Password, SSH, secret and API token mentions alone are not sensitive"],
      },
      signal,
      () => {},
      { cwd: workspace },
    );
    assert.equal(harmless.details.frontmatter.sensitive, undefined);

    const credential = await tools.get("memory_write").execute(
      "write-credential",
      {
        path: "events/api-token.md",
        kind: "event",
        description: "API token rotation ghp_8fK2xQ9vLmN3pR7tY1wZ5cB0dH4jA6sE2uGi",
        summary: "Access token replaced after rotation",
        claims: ["rotated"],
      },
      signal,
      () => {},
      { cwd: workspace },
    );
    assert.equal(credential.details.frontmatter.sensitive, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write rejects over-long summary and description but not stored long values", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const write = (args) => tools.get("memory_write").execute("w", args, signal, () => {}, cwd);
    const memoryDir = getMemoryDir(settings, workspace);

    // The limits are 300 and 160; a write may run 10% over (330, 176) and no further.
    for (const [field, limit, edge] of [
      ["summary", 300, 330],
      ["description", 160, 176],
    ]) {
      const args = (length) => ({
        path: "state/limits.md",
        kind: "state",
        description: field === "description" ? "d".repeat(length) : "Limits",
        summary: field === "summary" ? "s".repeat(length) : undefined,
        claims: ["x"],
      });
      const over = await write(args(edge + 1));
      assert.match(
        over.content[0].text,
        new RegExp(
          `${field} is ${edge + 1} chars \\(limit ${limit}, up to ${edge} accepted\\).*claims, facts, or notes`,
        ),
      );
      assert.ok(!fs.existsSync(path.join(memoryDir, "records", "state.limits.md")));
      assert.notEqual((await write(args(edge))).details?.error, true);
      assert.ok(fs.existsSync(path.join(memoryDir, "records", "state.limits.md")));
      fs.rmSync(path.join(memoryDir, "records", "state.limits.md"));
    }

    // A claim and a fact value are one statement each: 600 chars, accepted to 660.
    for (const args of [{ claims: ["c".repeat(661)] }, { facts: { log: "f".repeat(661) } }]) {
      const over = await write({ path: "state/limits.md", kind: "state", description: "Limits", ...args });
      assert.match(
        over.content[0].text,
        /too long: (claim 1|fact log) \(661 chars\) \(limit 600 chars each, up to 660 accepted\)/,
      );
      assert.ok(!fs.existsSync(path.join(memoryDir, "records", "state.limits.md")));
    }
    const atItemLimit = await write({
      path: "state/limits.md",
      kind: "state",
      description: "Limits",
      claims: ["c".repeat(660)],
      facts: { log: "f".repeat(660) },
    });
    assert.notEqual(atItemLimit.details?.error, true);
    fs.rmSync(path.join(memoryDir, "records", "state.limits.md"));

    // an array fact is a list of short values: measured per element, not as one stored line
    const list = await write({
      path: "state/limits.md",
      kind: "state",
      description: "Limits",
      facts: { commands: Array.from({ length: 20 }, (_, i) => `command ${i} ${"c".repeat(80)}`) },
    });
    assert.notEqual(list.details?.error, true);
    fs.rmSync(path.join(memoryDir, "records", "state.limits.md"));
    const longElement = await write({
      path: "state/limits.md",
      kind: "state",
      description: "Limits",
      facts: { commands: ["short", "c".repeat(661)] },
    });
    assert.match(longElement.content[0].text, /too long: fact commands\[1\] \(661 chars\)/);

    // one write names every item over the limit, so the resend does not have to find them one by one
    const both = await write({
      path: "state/limits.md",
      kind: "state",
      description: "Limits",
      claims: ["ok", "c".repeat(700)],
      facts: { log: "f".repeat(800) },
    });
    assert.match(both.content[0].text, /too long: claim 2 \(700 chars\), fact log \(800 chars\)/);

    // the record limit is 8 KB of the stored file, with no tolerance: exactly 8192 bytes is accepted
    // and one byte more is not, so the edge is pinned (notes pad the body to the byte).
    const recordPath = path.join(memoryDir, "records", "state.limits.md");
    const sized = (bytes) => ({
      path: "state/limits.md",
      kind: "state",
      description: "Limits",
      claims: ["edge"],
      notes: "n".repeat(bytes),
    });
    let padding = 8192 - 200;
    for (let attempt = 0; attempt < 40; attempt++) {
      await write(sized(padding));
      const size = fs.statSync(recordPath).size;
      if (size === 8192) break;
      padding += 8192 - size;
    }
    const atLimit = await write(sized(padding));
    assert.notEqual(atLimit.details?.error, true);
    const stored = fs.statSync(recordPath).size;
    assert.equal(stored, 8192);
    const tooBig = await write(sized(padding + 1));
    assert.match(tooBig.content[0].text, /record is 8193 bytes as stored \(max 8192\).*own record/);
    // the rejected write left the record that was already there untouched
    assert.equal(fs.statSync(path.join(memoryDir, "records", "state.limits.md")).size, stored);
    fs.rmSync(path.join(memoryDir, "records", "state.limits.md"));

    // a record already over the limit on disk is not re-checked, but an overwrite that keeps its body
    // still has to fit: the refusal names the kept field, and emptying it brings the record down
    const oversizePath = path.join(memoryDir, "records", "state.oversize.md");
    writeMemoryFile(oversizePath, "x".repeat(20000), {
      id: "state.oversize",
      kind: "state",
      description: "Oversize",
      lifespan: "standing",
    });
    upsertMemoryCatalog(memoryDir, oversizePath);
    const keptTooBig = await write({
      path: "state/oversize.md",
      kind: "state",
      description: "Oversize trimmed",
      claims: ["now small"],
    });
    assert.match(keptTooBig.content[0].text, /Kept from the stored record: notes \d{5} bytes; pass an empty value/);
    assert.equal(
      fs.statSync(oversizePath).size,
      20000 +
        stringifyFrontmatter("", {
          id: "state.oversize",
          kind: "state",
          description: "Oversize",
          lifespan: "standing",
        }).length,
    );
    const shrunk = await write({
      path: "state/oversize.md",
      kind: "state",
      description: "Oversize trimmed",
      claims: ["now small"],
      notes: "",
    });
    assert.notEqual(shrunk.details?.error, true);
    assert.ok(fs.statSync(oversizePath).size < 8 * 1024);

    // a legacy record with a long stored summary stays readable and can be overwritten without passing summary
    writeMemoryFile(path.join(memoryDir, "records", "state.legacy.md"), "# Legacy\n", {
      id: "state.legacy",
      kind: "state",
      description: "Legacy",
      summary: "L".repeat(500),
    });
    upsertMemoryCatalog(memoryDir, path.join(memoryDir, "records", "state.legacy.md"));
    const overwrite = await write({
      path: "state/legacy.md",
      kind: "state",
      description: "Legacy updated",
      claims: ["fresh"],
    });
    assert.doesNotMatch(overwrite.content[0].text, /limit 300/);
    assert.match(fs.readFileSync(path.join(memoryDir, "records", "state.legacy.md"), "utf-8"), /fresh/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an overwrite keeps every content field the call does not pass, and an empty value removes one", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    const write = (args) => tools.get("memory_write").execute("w", args, toolSignal(), () => {}, { cwd: workspace });
    const read = () => readMemoryFile(path.join(memoryDir, "records", "state.runtime.md"));

    await write({ path: "events/target.md", kind: "event", description: "Relation target", claims: ["t"] });
    await write({
      path: "state/runtime.md",
      kind: "state",
      lifespan: "standing",
      description: "Runtime",
      summary: "How the runtime is wired",
      claims: ["one", "two"],
      facts: { port: 8080, mode: "live" },
      relations: { related: "@event.target" },
      notes: "Evidence stays here.",
    });

    // passing only facts replaces the whole facts field and leaves everything else as stored
    const partial = await write({
      path: "state/runtime.md",
      kind: "state",
      description: "Runtime",
      facts: { port: 9090 },
    });
    assert.notEqual(partial.details?.error, true);
    // the warnings describe the record, not the call: nothing asks for a field that was kept
    assert.doesNotMatch(partial.content[0].text, /Add a one-sentence summary/);
    assert.doesNotMatch(partial.content[0].text, /Add at least one claim or fact/);
    let stored = read();
    assert.equal(stored.frontmatter.summary, "How the runtime is wired");
    assert.deepEqual(stored.frontmatter.claims, ["one", "two"]);
    assert.match(stored.content, /port = 9090/);
    assert.doesNotMatch(stored.content, /mode/);
    assert.match(stored.content, /relation\.related -> @event\.target/);
    assert.match(stored.content, /Evidence stays here\./);

    // a kept relation survives even when its target is gone
    fs.rmSync(path.join(memoryDir, "records", "event.target.md"));
    await write({ path: "state/runtime.md", kind: "state", description: "Runtime", notes: "Still here." });
    stored = read();
    assert.match(stored.content, /relation\.related -> @event\.target/);
    assert.match(stored.content, /Still here\./);

    // an empty value removes its field; the others stay, and the summary warning comes back
    const emptied = await write({
      path: "state/runtime.md",
      kind: "state",
      description: "Runtime",
      summary: "",
      claims: [],
    });
    assert.match(emptied.content[0].text, /Add a one-sentence summary/);

    stored = read();
    assert.equal(stored.frontmatter.summary, undefined);
    assert.equal(stored.frontmatter.claims, undefined);
    assert.match(stored.content, /port = 9090/);
    await write({ path: "state/runtime.md", kind: "state", description: "Runtime", facts: {}, relations: {} });
    stored = read();
    assert.doesNotMatch(stored.content, /port = 9090/);
    assert.doesNotMatch(stored.content, /relation\./);
    assert.match(stored.content, /Still here\./);

    // a kept over-long claim does not refuse a write that passes neither it nor the summary
    const longClaim = "c".repeat(900);
    writeMemoryFile(path.join(memoryDir, "records", "state.legacy-items.md"), "", {
      id: "state.legacy-items",
      kind: "state",
      description: "Legacy items",
      summary: "s".repeat(400),
      claims: [longClaim],
      lifespan: "standing",
    });
    upsertMemoryCatalog(memoryDir, path.join(memoryDir, "records", "state.legacy-items.md"));
    const carried = await write({ path: "state/legacy-items.md", kind: "state", description: "Legacy items, now" });
    assert.notEqual(carried.details?.error, true);
    const legacy = readMemoryFile(path.join(memoryDir, "records", "state.legacy-items.md"));
    assert.deepEqual(legacy.frontmatter.claims, [longClaim]);
    assert.equal(legacy.frontmatter.summary.length, 400);
    // but a passed over-long claim is still refused
    const refused = await write({
      path: "state/legacy-items.md",
      kind: "state",
      description: "Legacy items",
      claims: ["c".repeat(661)],
    });
    assert.match(refused.content[0].text, /too long: claim 1 \(661 chars\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an overwrite drops a legacy body title that repeats the stored summary", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    const write = (args) => tools.get("memory_write").execute("w", args, toolSignal(), () => {}, { cwd: workspace });
    const filePath = path.join(memoryDir, "records", "state.legacy-title.md");
    writeMemoryFile(filePath, "# The old summary\n\nEvidence prose.\n", {
      id: "state.legacy-title",
      kind: "state",
      description: "Legacy title record",
      summary: "The old summary",
      lifespan: "standing",
    });
    upsertMemoryCatalog(memoryDir, filePath);

    // a write that only changes the summary leaves no stale copy of the old one in the body
    await write({
      path: "state/legacy-title.md",
      kind: "state",
      description: "Legacy title record",
      summary: "The new summary",
    });
    let stored = readMemoryFile(filePath);
    assert.equal(stored.frontmatter.summary, "The new summary");
    assert.doesNotMatch(stored.content, /The old summary/);
    assert.match(stored.content, /Evidence prose\./);
    assert.doesNotMatch(formatMemoryRead(stored), /The old summary/);

    // and a later body write cannot carry the old line into the notes
    await write({
      path: "state/legacy-title.md",
      kind: "state",
      description: "Legacy title record",
      notes: "Fresh evidence.",
    });
    stored = readMemoryFile(filePath);
    assert.doesNotMatch(stored.content, /The old summary/);

    // with nothing but tags changed, the title line goes and the rest is byte-identical
    const kept = path.join(memoryDir, "records", "state.legacy-tags.md");
    writeMemoryFile(kept, "# Tagged record\n\nBody that must not move.\n\n## Notes\nKept.\n", {
      id: "state.legacy-tags",
      kind: "state",
      description: "Tagged record",
      lifespan: "standing",
    });
    upsertMemoryCatalog(memoryDir, kept);
    await write({ path: "state/legacy-tags.md", kind: "state", description: "Tagged record", tags: ["t"] });
    assert.equal(readMemoryFile(kept).content, "Body that must not move.\n\n## Notes\nKept.\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a call that still passes content has it stored as notes, nothing duplicated or swallowed", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    const write = (args) => tools.get("memory_write").execute("w", args, toolSignal(), () => {}, { cwd: workspace });
    const notesOf = (id) => splitStoredBody(readMemoryFile(path.join(memoryDir, "records", `${id}.md`))).notes;

    // old-style content: a leading title equal to the summary, a `## Notes` heading of its own, a fence
    const old = "# The summary\n\n## Notes\nFirst.\n\n```\n## not a heading\n```";
    const written = await write({
      path: "events/old-content.md",
      description: "Old content",
      summary: "The summary",
      content: old,
    });
    assert.notEqual(written.details?.error, true);
    assert.equal(notesOf("event.old-content"), old);
    // a later partial overwrite carries it whole and doubles nothing
    await write({ path: "events/old-content.md", description: "Old content", facts: { mode: "live" } });
    assert.equal(notesOf("event.old-content"), old);
    const body = readMemoryFile(path.join(memoryDir, "records", "event.old-content.md")).content;
    assert.equal(body.split("# The summary").length - 1, 1);
    assert.equal(body.split("## Notes").length - 1, 2);

    // passed together with notes it is refused: it is the old name of the same field
    const both = await write({ path: "events/both.md", description: "Both", content: "a", notes: "b" });
    assert.match(both.content[0].text, /content is the old name of notes/);
    assert.ok(!fs.existsSync(path.join(memoryDir, "records", "event.both.md")));
    // and it no longer conflicts with facts or relations
    const mixed = await write({ path: "events/mixed.md", description: "Mixed", content: "prose", facts: { a: 1 } });
    assert.notEqual(mixed.details?.error, true);

    // the plugin's own facts markers inside notes are refused, however they arrive
    const quoted = [MEMORY_FACTS_START, "port = 1", MEMORY_FACTS_END].join("\n");
    for (const field of ["notes", "content"]) {
      const refused = await write({ path: `events/quoted-${field}.md`, description: "Quoted", [field]: quoted });
      assert.match(refused.content[0].text, /put key-values in facts/, field);
      assert.ok(!fs.existsSync(path.join(memoryDir, "records", `event.quoted-${field}.md`)), field);
    }

    // long notes warn, however they arrive
    const long = await write({ path: "events/long.md", description: "Long", content: "x".repeat(801) });
    assert.match(long.content[0].text, /Notes are long/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a partial body update carries every stored body shape over without losing or doubling a line", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    const write = (args) => tools.get("memory_write").execute("w", args, toolSignal(), () => {}, { cwd: workspace });
    const factsBlock = [MEMORY_FACTS_START, "port = 8080", MEMORY_FACTS_END].join("\n");

    // the shapes the real store holds, by what their first line and their remainder are
    const shapes = [
      { name: "new format", body: `${factsBlock}\n\n## Notes\nEvidence line.\n`, head: {} },
      {
        name: "notes with further sections",
        body: `${factsBlock}\n\n## Notes\nFirst.\n\n## Evidence\nSecond.\n`,
        head: {},
      },
      {
        name: "legacy summary line",
        body: `# A stored summary\n\n${factsBlock}\n\nTail prose.\n`,
        head: { summary: "A stored summary" },
      },
      { name: "legacy description line", body: `# Legacy title\n\n${factsBlock}\n`, head: {} },
      { name: "other title kept", body: `# A real document title\n\nBody prose.\n`, head: {} },
      { name: "prose before the facts block", body: `Intro prose.\n\n${factsBlock}\n\nAfter prose.\n`, head: {} },
      { name: "no facts block", body: "Just free Markdown.\n\n- a list item\n", head: {} },
      { name: "empty remainder", body: `${factsBlock}\n`, head: {} },
      {
        // one real record stores a summary ending in a newline; the title line is still a duplicate
        name: "summary stored with trailing whitespace",
        body: `# A stored summary\n\n${factsBlock}\n\nTail prose.\n`,
        head: { summary: "A stored summary\n" },
      },
    ];

    for (const [index, shape] of shapes.entries()) {
      const id = `state.shape-${index}`;
      const filePath = path.join(memoryDir, "records", `${id}.md`);
      writeMemoryFile(filePath, shape.body, {
        id,
        kind: "state",
        description: "Legacy title",
        lifespan: "standing",
        ...shape.head,
      });
      upsertMemoryCatalog(memoryDir, filePath);
      const before = fs.readFileSync(filePath, "utf-8");

      // no body field passed: the body is kept as stored, minus a first line that repeats the stored
      // summary or description (both live in frontmatter now)
      await write({ path: `state/shape-${index}.md`, kind: "state", description: "Legacy title" });
      const titleLine = [shape.head.summary, "Legacy title"].filter(Boolean).map((value) => `# ${value}`.trimEnd());
      const expected = titleLine.includes(shape.body.split("\n")[0])
        ? shape.body.split("\n").slice(2).join("\n")
        : shape.body.replace(/^\n+/, "");
      assert.equal(readMemoryFile(filePath).content, expected, `${shape.name}: body kept`);
      assert.ok(before.length > 0);

      // one body field passed: the remainder survives, the matching first line does not come back
      const result = await write({
        path: `state/shape-${index}.md`,
        kind: "state",
        description: "Legacy title",
        facts: { port: 9090 },
      });
      assert.notEqual(result.details?.error, true, `${shape.name}: partial write`);
      const after = readMemoryFile(filePath).content;
      const dropped = [shape.head.summary, "Legacy title"].filter(Boolean).map((value) => `# ${value}`.trimEnd());
      for (const line of shape.body.split("\n")) {
        const text = line.trim();
        if (!text || text.startsWith("<!-- memory:facts") || text === "port = 8080" || text === "## Notes") continue;
        if (dropped.includes(text)) {
          assert.ok(!after.includes(text), `${shape.name}: ${text} dropped`);
          continue;
        }
        assert.equal(after.split(text).length - 1, 1, `${shape.name}: ${text} once`);
      }
      assert.equal(
        after.split("## Notes").length - 1,
        after.includes("## Notes") ? 1 : 0,
        `${shape.name}: one heading`,
      );
      assert.match(after, /port = 9090/, `${shape.name}: new facts`);

      // a second partial write moves nothing
      await write({
        path: `state/shape-${index}.md`,
        kind: "state",
        description: "Legacy title",
        facts: { port: 9090 },
      });
      assert.equal(readMemoryFile(filePath).content, after, `${shape.name}: stable`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write refuses a new dated state ID; a stored one can be overwritten", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const base = { description: "Deploy run", summary: "Dated write must be blocked", claims: ["run"] };

    const rejected = await tools
      .get("memory_write")
      .execute("w1", { path: "state/deploy-20260725.md", kind: "state", ...base }, signal, () => {}, cwd);
    assert.match(rejected.content[0].text, /dated event ID/);
    assert.match(rejected.content[0].text, /events\//);

    const rejectedDashed = await tools
      .get("memory_write")
      .execute("w2", { path: "state/deploy-2026-07-25.md", kind: "state", ...base }, signal, () => {}, cwd);
    assert.match(rejectedDashed.content[0].text, /dated event ID/);

    // year-only IDs are not dated and pass
    const yearOnly = await tools
      .get("memory_write")
      .execute(
        "w3",
        { path: "state/plan-2026.md", kind: "state", description: "Year plan", claims: ["y"] },
        signal,
        () => {},
        cwd,
      );
    assert.match(yearOnly.content[0].text, /Memory file written/);

    // event IDs may carry dates (append-only lifecycle is event)
    const eventWrite = await tools
      .get("memory_write")
      .execute(
        "w4",
        { path: "events/deploy-20260725.md", kind: "event", description: "Dated event", claims: ["e"] },
        signal,
        () => {},
        cwd,
      );
    assert.match(eventWrite.content[0].text, /Memory file written/);

    // a forceCreate an older call still passes is ignored: the create stays refused
    const forced = await tools
      .get("memory_write")
      .execute(
        "w5",
        { path: "state/deploy-20260725.md", kind: "state", forceCreate: true, ...base },
        signal,
        () => {},
        cwd,
      );
    assert.match(forced.content[0].text, /dated event ID/);

    // a dated state already stored can be overwritten, under records/ and at the legacy path
    const memoryDir = getMemoryDir(settings, workspace);
    writeMemoryFile(path.join(memoryDir, "records", "state.deploy-20260725.md"), "", {
      id: "state.deploy-20260725",
      kind: "state",
      description: "Deploy run",
      lifespan: "working",
    });
    upsertMemoryCatalog(memoryDir, path.join(memoryDir, "records", "state.deploy-20260725.md"));
    const overwritten = await tools
      .get("memory_write")
      .execute("w6", { path: "state/deploy-20260725.md", ...base }, signal, () => {}, cwd);
    assert.match(overwritten.content[0].text, /Memory file overwritten/);
    const legacyPath = path.join(memoryDir, "state", "release-2026-07-26.md");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      stringifyFrontmatter("", {
        id: "state.release-2026-07-26",
        kind: "state",
        description: "Legacy dated state",
        created: "2026-07-26T00:00:00.000Z",
        updated: "2026-07-26T00:00:00.000Z",
      }),
    );
    const legacy = await tools
      .get("memory_write")
      .execute(
        "w7",
        { path: "state/release-2026-07-26.md", description: "Legacy dated state", claims: ["kept"] },
        signal,
        () => {},
        cwd,
      );
    assert.notEqual(legacy.details?.error, true);
    // it is an overwrite, not a create, so it gets no similar-records note (it would name itself)
    assert.doesNotMatch(legacy.content[0].text, /Similar state records/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_search list mode pages newest first with an exact next-page call", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemorySearch(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 5; day++) {
      writeDatedRecord(memoryDir, `event.run-${day}`, "event", "# Run", `2026-03-0${day}T00:00:00.000Z`);
    }
    writeDatedRecord(memoryDir, "state.newest", "state", "# S", "2026-04-01T00:00:00.000Z");
    const run = (args) => tools.get("memory_search").execute("p", args, toolSignal(), () => {}, { cwd: workspace });

    const first = await run({ limit: 2 });
    assert.deepEqual(
      first.details.files.map((file) => file.id),
      ["state.newest", "event.run-5"],
    );
    assert.equal(first.details.total, 6);
    assert.match(first.content[0].text, /showing 1-2 of 6, newest first/);
    assert.match(first.content[0].text, /More: memory_search\(\{ page: 2, limit: 2 \}\)/);

    const filtered = await run({ limit: 2, kind: "event", page: 2 });
    assert.deepEqual(
      filtered.details.files.map((file) => file.id),
      ["event.run-3", "event.run-2"],
    );
    assert.match(filtered.content[0].text, /More: memory_search\(\{ page: 3, limit: 2, kind: "event" \}\)/);

    const last = await run({ limit: 4, page: 2 });
    assert.equal(last.details.files.length, 2);
    assert.doesNotMatch(last.content[0].text, /More:/);

    assert.equal((await run({ limit: 500 })).details.limit, 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write auto-initializes project memory on the first write only", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    assert.equal(fs.existsSync(memoryDir), false);

    const first = await tools
      .get("memory_write")
      .execute(
        "w1",
        { path: "events/first.md", kind: "event", description: "First record", claims: ["first"] },
        signal,
        () => {},
        cwd,
      );
    assert.equal(first.details.initialized, true);
    assert.match(first.content[0].text, /^Memory file written: records\/event\.first\.md \(@event\.first\)/);
    assert.match(first.content[0].text, /Initialized project memory:/);
    assert.equal(fs.existsSync(path.join(memoryDir, "records")), true);
    assert.deepEqual(
      getMemoryCatalog(memoryDir).map((entry) => entry.id),
      ["event.first"],
    );

    const second = await tools
      .get("memory_write")
      .execute(
        "w2",
        { path: "events/second.md", kind: "event", description: "Second record", claims: ["second"] },
        signal,
        () => {},
        cwd,
      );
    assert.equal(second.details.initialized, false);
    assert.doesNotMatch(second.content[0].text, /Initialized project memory:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write merge writes the distill, supersedes targets, and skips already-superseded ids", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    // the ids reported to index.ts: only these are absorbed into the change-notice baseline
    const reported = [];
    registerMemoryWrite(pi, settings, (...ids) => reported.push(...ids));
    registerMemorySearch(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    for (const name of ["e1", "e2", "e3"]) {
      await tools
        .get("memory_write")
        .execute(
          `w-${name}`,
          { path: `events/${name}.md`, kind: "event", description: `Event ${name}`, claims: [`${name} detail`] },
          signal,
          () => {},
          cwd,
        );
    }
    await tools
      .get("memory_write")
      .execute(
        "w-e0",
        { path: "events/e0.md", kind: "event", description: "Event e0", claims: ["e0 detail"] },
        signal,
        () => {},
        cwd,
      );
    await tools.get("memory_write").execute(
      "w-super",
      {
        path: "events/super.md",
        kind: "event",
        description: "Superseding event",
        claims: ["super"],
        supersedes: ["@event.e0"],
      },
      signal,
      () => {},
      cwd,
    );

    const result = await tools.get("memory_write").execute(
      "c1",
      {
        path: "state/incidents.md",
        description: "Incident lifecycle summary",
        summary: "Distilled from four events",
        claims: ["distilled"],
        supersedes: ["@event.e0", "@event.e1", "@event.e2", "@event.e3"],
      },
      signal,
      () => {},
      cwd,
    );
    assert.match(result.content[0].text, /Memory file written: records\/state\.incidents\.md \(@state\.incidents\)/);
    assert.match(result.content[0].text, /Superseded: @event\.e1, @event\.e2, @event\.e3/);
    assert.match(result.content[0].text, /Skipped: @event\.e0 \(already superseded by @event\.super\)/);
    assert.deepEqual(result.details.superseded, ["event.e1", "event.e2", "event.e3"]);
    // the write reports the record it wrote and every record it marked superseded
    assert.deepEqual(reported.slice(-4), ["state.incidents", "event.e1", "event.e2", "event.e3"]);
    assert.deepEqual(result.details.skipped, [{ id: "event.e0", reason: "already superseded by @event.super" }]);

    // distill exists first; marked records carry supersededBy pointing at it
    assert.ok(fs.existsSync(path.join(memoryDir, "records", "state.incidents.md")));
    for (const id of ["event.e1", "event.e2", "event.e3"]) {
      const memory = readMemoryFile(findMemoryFileById(memoryDir, `@${id}`));
      assert.equal(memory.frontmatter.supersededBy, "state.incidents");
    }

    // hidden from list mode and injection
    const listDefault = await tools.get("memory_search").execute("l1", {}, signal, () => {}, cwd);
    assert.ok(!listDefault.content[0].text.includes("@event.e1"));
    const context = buildMemoryContext(settings, workspace);
    assert.ok(context.includes("state.incidents"));
    assert.ok(!context.includes("event.e1"));

    // validation: a missing supersede id aborts before anything is written
    const beforeBad = reported.length;
    const bad = await tools
      .get("memory_write")
      .execute(
        "c2",
        { path: "state/bad.md", description: "Bad merge", claims: ["bad"], supersedes: ["@event.nope"] },
        signal,
        () => {},
        cwd,
      );
    assert.match(bad.content[0].text, /Memory ID not found: @event\.nope/);
    assert.ok(!fs.existsSync(path.join(memoryDir, "records", "state.bad.md")));
    // a rejected write changed nothing, so it reports no id and the next notice stays truthful
    assert.equal(reported.length, beforeBad);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write rollback restores a pre-existing distill target when marking fails", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    // Pre-existing distill target with known content
    await tools
      .get("memory_write")
      .execute(
        "w1",
        { path: "state/benchmark.md", kind: "state", description: "Benchmark conclusions v1", claims: ["v1 content"] },
        signal,
        () => {},
        cwd,
      );
    const distillPath = path.join(memoryDir, "records", "state.benchmark.md");
    const beforeRaw = fs.readFileSync(distillPath, "utf-8");

    // Supersede target that will fail during the mark step (read-only file -> EACCES)
    await tools
      .get("memory_write")
      .execute(
        "w2",
        { path: "events/old.md", kind: "event", description: "Old event", claims: ["old"] },
        signal,
        () => {},
        cwd,
      );
    const oldPath = path.join(memoryDir, "records", "event.old.md");
    fs.chmodSync(oldPath, 0o444);

    const result = await tools.get("memory_write").execute(
      "c1",
      {
        path: "state/benchmark.md",
        description: "Benchmark conclusions v2",
        claims: ["v2 content"],
        supersedes: ["@event.old"],
      },
      signal,
      () => {},
      cwd,
    );
    assert.match(result.content[0].text, /rolled back best-effort/);

    // The pre-existing distill target is restored byte-for-byte, not deleted
    assert.equal(fs.readFileSync(distillPath, "utf-8"), beforeRaw);
    // The failed target was never marked
    assert.equal(readMemoryFile(oldPath).frontmatter.supersededBy, undefined);
    // Catalog is consistent with the restored file
    assert.equal(
      getMemoryCatalog(memoryDir).find((entry) => entry.id === "state.benchmark").description,
      "Benchmark conclusions v1",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Round 3: consolidated tool surface (write absorbs compact + init, search absorbs list)
// ============================================================================

test("rebuildMemoryCatalog reconstructs supersededBy from frontmatter", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const pathA = path.join(memoryDir, "records", "state.a.md");
    const pathB = path.join(memoryDir, "records", "state.b.md");
    writeMemoryFile(pathA, "# A", {
      id: "state.a",
      kind: "state",
      description: "A",
      created: "2026-01-01",
      updated: "2026-01-01",
    });
    writeMemoryFile(pathB, "# B", {
      id: "state.b",
      kind: "state",
      description: "B",
      created: "2026-01-02",
      updated: "2026-01-02",
      supersededBy: "state.a",
    });
    upsertMemoryCatalog(memoryDir, pathA);
    upsertMemoryCatalog(memoryDir, pathB);
    const rebuilt = rebuildMemoryCatalog(memoryDir);
    assert.equal(rebuilt.find((entry) => entry.id === "state.b").supersededBy, "state.a");
    assert.equal(rebuilt.find((entry) => entry.id === "state.a").supersededBy, undefined);
    assert.equal(getMemoryCatalog(memoryDir).find((entry) => entry.id === "state.b").supersededBy, "state.a");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("supersedes hides old records, survives rebuild, and resurrects on delete", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemorySearch(pi, settings);
    registerMemoryRead(pi, settings);
    registerMemoryDelete(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    await tools
      .get("memory_write")
      .execute(
        "w-c",
        { path: "events/c.md", kind: "event", description: "Record C", claims: ["c"] },
        signal,
        () => {},
        cwd,
      );
    const writeB = await tools.get("memory_write").execute(
      "w-b",
      {
        path: "events/b.md",
        kind: "event",
        description: "Record B",
        claims: ["b"],
        supersedes: ["@event.c"],
      },
      signal,
      () => {},
      cwd,
    );
    assert.match(writeB.content[0].text, /Superseded: @event\.c/);
    assert.deepEqual(writeB.details.superseded, ["event.c"]);

    // marker persisted on the old record's frontmatter + catalog
    const cPath = findMemoryFileById(memoryDir, "@event.c");
    assert.equal(readMemoryFile(cPath).frontmatter.supersededBy, "event.b");
    assert.equal(getMemoryCatalog(memoryDir).find((entry) => entry.id === "event.c").supersededBy, "event.b");

    // rebuild keeps the marker (catalog is derived from frontmatter)
    rebuildMemoryCatalog(memoryDir);
    assert.equal(getMemoryCatalog(memoryDir).find((entry) => entry.id === "event.c").supersededBy, "event.b");

    // list mode hides by default, shows with includeSuperseded
    const listDefault = await tools.get("memory_search").execute("l1", {}, signal, () => {}, cwd);
    assert.ok(!listDefault.content[0].text.includes("@event.c"));
    const listAll = await tools.get("memory_search").execute("l2", { includeSuperseded: true }, signal, () => {}, cwd);
    assert.match(listAll.content[0].text, /@event\.c[^\n]*\(superseded by @event\.b\)/);

    // search mode uses the same marker: superseded hit is labelled, live hit is not
    const searchAll = await tools
      .get("memory_search")
      .execute("s1", { query: "Record", includeSuperseded: true }, signal, () => {}, cwd);
    assert.match(searchAll.content[0].text, /@event\.c\), updated today \(superseded by @event\.b\)/);
    assert.match(searchAll.content[0].text, /@event\.b\)\n/);
    assert.ok(!/@event\.b\) \(superseded by/.test(searchAll.content[0].text));

    // read by id still works and notes the superseder
    const readC = await tools.get("memory_read").execute("r1", { path: "@event.c" }, signal, () => {}, cwd);
    assert.match(readC.content[0].text, /Record C/);
    assert.match(readC.content[0].text, /Note: superseded by @event\.b/);

    // injection excludes the hidden record
    assert.ok(!buildMemoryContext(settings, workspace).includes("event.c"));

    // transitive chain: A supersedes B -> both B and C hidden
    await tools.get("memory_write").execute(
      "w-a",
      {
        path: "events/a.md",
        kind: "event",
        description: "Record A",
        claims: ["a"],
        supersedes: ["@event.b"],
      },
      signal,
      () => {},
      cwd,
    );
    const contextAfterA = buildMemoryContext(settings, workspace);
    assert.ok(!contextAfterA.includes("event.b"));
    assert.ok(!contextAfterA.includes("event.c"));

    // delete A -> B resurrected (marker cleared), C stays hidden (its superseder B lives)
    await tools.get("memory_delete").execute("d1", { path: "@event.a" }, signal, () => {}, cwd);
    const contextAfterDelete = buildMemoryContext(settings, workspace);
    assert.ok(contextAfterDelete.includes("event.b"));
    assert.ok(!contextAfterDelete.includes("event.c"));
    const bPath = findMemoryFileById(memoryDir, "@event.b");
    assert.equal(readMemoryFile(bPath).frontmatter.supersededBy, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a similar state ID is created with a note naming the similar records; an unrelated one has none", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const write = (args) => tools.get("memory_write").execute("w", args, signal, () => {}, cwd);
    const memoryDir = getMemoryDir(settings, workspace);

    await write({ path: "state/arena.md", kind: "state", description: "Arena rules", claims: ["a"] });

    const similar = await write({
      path: "state/my-project-arena-meta.md",
      kind: "state",
      description: "Arena meta recon",
      claims: ["b"],
    });
    assert.notEqual(similar.details?.error, true);
    assert.match(similar.content[0].text, /^Memory file written/);
    assert.match(similar.content[0].text, /Similar state records exist/);
    assert.match(similar.content[0].text, /- @state\.arena \('records\/state\.arena\.md'\): Arena rules/);
    assert.ok(fs.existsSync(path.join(memoryDir, "records", "state.my-project-arena-meta.md")));

    const unrelated = await write({
      path: "state/billing-webhooks.md",
      kind: "state",
      description: "Billing webhooks",
      claims: ["c"],
    });
    assert.doesNotMatch(unrelated.content[0].text, /Similar state/);
    assert.ok(fs.existsSync(path.join(memoryDir, "records", "state.billing-webhooks.md")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write with supersedes skips the similar-state reject", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    await tools.get("memory_write").execute(
      "w1",
      {
        path: "state/report.md",
        kind: "state",
        description: "Deploy report",
        tags: ["deployment", "rollback"],
        claims: ["report"],
      },
      signal,
      () => {},
      cwd,
    );

    // report-summary would be rejected as similar to report; supersedes is the explicit dedup decision
    const merged = await tools.get("memory_write").execute(
      "w2",
      {
        path: "state/report-summary.md",
        kind: "state",
        description: "Deploy report summary",
        tags: ["deployment", "rollback", "incident"],
        claims: ["summary"],
        supersedes: ["@state.report"],
      },
      signal,
      () => {},
      cwd,
    );
    assert.match(merged.content[0].text, /Memory file written: records\/state\.report-summary\.md/);
    assert.match(merged.content[0].text, /Superseded: @state\.report/);
    assert.equal(
      readMemoryFile(findMemoryFileById(memoryDir, "@state.report")).frontmatter.supersededBy,
      "state.report-summary",
    );

    // the same holds for a versioned id
    await tools
      .get("memory_write")
      .execute(
        "w3",
        { path: "state/base.md", kind: "state", description: "Base config", tags: ["alpha"], claims: ["base"] },
        signal,
        () => {},
        cwd,
      );
    const versioned = await tools.get("memory_write").execute(
      "w4",
      {
        path: "state/base-v2.md",
        kind: "state",
        description: "Base config v2",
        tags: ["alpha"],
        claims: ["v2"],
        supersedes: ["@state.base"],
      },
      signal,
      () => {},
      cwd,
    );
    assert.match(versioned.content[0].text, /Memory file written: records\/state\.base-v2\.md/);
    assert.equal(versioned.details.frontmatter.id, "state.base-v2");
    assert.equal(
      readMemoryFile(findMemoryFileById(memoryDir, "@state.base")).frontmatter.supersededBy,
      "state.base-v2",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write on a superseded record clears the marker and reports it", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemorySearch(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    await tools
      .get("memory_write")
      .execute(
        "w1",
        { path: "events/old.md", kind: "event", description: "Old", claims: ["old"] },
        signal,
        () => {},
        cwd,
      );
    await tools
      .get("memory_write")
      .execute(
        "w2",
        { path: "events/new.md", kind: "event", description: "New", claims: ["new"], supersedes: ["@event.old"] },
        signal,
        () => {},
        cwd,
      );
    const hidden = await tools.get("memory_search").execute("l1", {}, signal, () => {}, cwd);
    assert.ok(!hidden.content[0].text.includes("@event.old"));

    const rewritten = await tools
      .get("memory_write")
      .execute(
        "w3",
        { path: "events/old.md", kind: "event", description: "Old, revisited", claims: ["still relevant"] },
        signal,
        () => {},
        cwd,
      );
    assert.match(rewritten.content[0].text, /Cleared superseded marker \(was superseded by @event\.new\)/);
    assert.equal(readMemoryFile(findMemoryFileById(memoryDir, "@event.old")).frontmatter.supersededBy, undefined);
    const visible = await tools.get("memory_search").execute("l2", {}, signal, () => {}, cwd);
    assert.ok(visible.content[0].text.includes("@event.old"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_search without a query lists records and filters by kind", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemorySearch(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };

    await tools
      .get("memory_write")
      .execute(
        "w1",
        { path: "events/deploy.md", kind: "event", description: "Deploy run", claims: ["deployed"] },
        signal,
        () => {},
        cwd,
      );
    await tools
      .get("memory_write")
      .execute(
        "w2",
        { path: "state/runtime.md", kind: "state", description: "Runtime config", claims: ["runtime"] },
        signal,
        () => {},
        cwd,
      );

    const all = await tools.get("memory_search").execute("l1", {}, signal, () => {}, cwd);
    assert.equal(all.details.mode, "list");
    assert.equal(all.details.count, 2);
    assert.match(all.content[0].text, /Memory files \(showing 1-2 of 2, newest first\):/);
    assert.match(all.content[0].text, /records\/event\.deploy\.md \(@event\.deploy\)\n {4}event, today: Deploy run/);
    assert.match(
      all.content[0].text,
      /records\/state\.runtime\.md \(@state\.runtime\)\n {4}state, today: Runtime config/,
    );

    const events = await tools.get("memory_search").execute("l2", { kind: "event" }, signal, () => {}, cwd);
    assert.equal(events.details.count, 1);
    assert.deepEqual(
      events.details.files.map((file) => file.id),
      ["event.deploy"],
    );

    // a blank query is still list mode, and search mode is unchanged
    const blank = await tools.get("memory_search").execute("l3", { query: "   " }, signal, () => {}, cwd);
    assert.equal(blank.details.mode, "list");
    const searched = await tools.get("memory_search").execute("s1", { query: "runtime" }, signal, () => {}, cwd);
    assert.equal(searched.details.mode, "search");
    assert.equal(searched.details.count, 1);
    assert.equal(searched.details.results[0].id, "state.runtime");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Round 4 (ported back from dsh-memory-md): maxTokens budget, passive prune,
// merge receipt, search recency tie-break
// ============================================================================

test("context enforces systemPrompt.maxTokens by trimming oldest entries first", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    for (let day = 1; day <= 4; day++) {
      writeDatedMemory(memoryDir, "event", `budget-${day}`, day, "2026-12");
    }
    const full = buildMemoryContext(settings, workspace);
    assert.equal(injectedRecordIds(full).length, 4);

    const tight = buildMemoryContext({ ...settings, systemPrompt: { maxTokens: 1 } }, workspace);
    const tightIds = injectedRecordIds(tight);
    assert.equal(tightIds.length, 1);
    assert.equal(tightIds[0], "event.budget-4");

    const partial = buildMemoryContext({ ...settings, systemPrompt: { maxTokens: 10 } }, workspace);
    const partialIds = injectedRecordIds(partial);
    assert.ok(partialIds.length >= 1 && partialIds.length < 4);
    assert.equal(partialIds[0], "event.budget-4");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const OLD_MARKER = "2026-01-01T00:00:00.000Z";

function writeTombstone(memoryDir, id, kind, supersededBy, supersededAt) {
  const filePath = path.join(memoryDir, "records", `${id}.md`);
  writeMemoryFile(filePath, `# ${id}`, {
    id,
    kind,
    description: `${id} description`,
    created: "2026-01-01",
    updated: "2026-01-01",
    supersededBy,
    ...(supersededAt ? { supersededAt } : {}),
  });
  upsertMemoryCatalog(memoryDir, filePath);
  return filePath;
}

test("sweep prunes aged tombstones, keeps the distill, and never resurrects chain tails", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    const liveA = writeTombstone(memoryDir, "state.a", "state", undefined, undefined);
    const tombB = writeTombstone(memoryDir, "state.b", "state", "state.a", OLD_MARKER);
    const tombC = writeTombstone(memoryDir, "state.c", "state", "state.b", OLD_MARKER);

    const context = buildMemoryContext({ ...settings, pruneAfterDays: 1 }, workspace);
    assert.ok(context.includes("@state.a"));
    assert.ok(!context.includes("state.b"));
    assert.ok(!context.includes("state.c"));

    assert.equal(fs.existsSync(liveA), true);
    assert.equal(fs.existsSync(tombB), false);
    assert.equal(fs.existsSync(tombC), false);
    assert.deepEqual(
      getMemoryCatalog(memoryDir).map((entry) => entry.id),
      ["state.a"],
    );

    const log = fs.readFileSync(path.join(memoryDir, ".pruned.log"), "utf-8");
    assert.match(log, /state\.b\t/);
    assert.match(log, /state\.c\t/);
    assert.match(log, /supersededBy=state\.a/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sweep ages legacy tombstones without supersededAt by file mtime", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeTombstone(memoryDir, "state.live", "state", undefined, undefined);
    const stale = writeTombstone(memoryDir, "state.stale", "state", "state.live", undefined);
    const fresh = writeTombstone(memoryDir, "state.fresh", "state", "state.live", undefined);
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, monthAgo, monthAgo);

    const pruned = sweepPrunableMemory(memoryDir, 14);
    assert.deepEqual(
      pruned.map((info) => info.id),
      ["state.stale"],
    );
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_search on a project without memory leaves the project dir absent", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemorySearch(pi, settings);
    const memoryDir = getMemoryDir(settings, workspace);
    const run = (args) => tools.get("memory_search").execute("r", args, toolSignal(), () => {}, { cwd: workspace });

    assert.equal((await run({})).details.count, 0);
    await run({ query: "anything" });
    assert.equal(fs.existsSync(memoryDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sweep re-points fresh chain tails instead of resurrecting them", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeTombstone(memoryDir, "state.a", "state", undefined, undefined);
    const tombB = writeTombstone(memoryDir, "state.b", "state", "state.a", OLD_MARKER);
    const freshC = writeTombstone(memoryDir, "state.c", "state", "state.b", new Date().toISOString());

    const pruned = sweepPrunableMemory(memoryDir, 1);
    assert.deepEqual(
      pruned.map((p) => p.id),
      ["state.b"],
    );
    assert.equal(fs.existsSync(tombB), false);
    assert.equal(fs.existsSync(freshC), true);

    const cMemory = readMemoryFile(freshC);
    assert.equal(cMemory.frontmatter.supersededBy, "state.a");
    const context = buildMemoryContext(settings, workspace);
    assert.ok(context.includes("@state.a"));
    assert.ok(!context.includes("state.c"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legacy tombstones without supersededAt are never pruned", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeTombstone(memoryDir, "state.a", "state", undefined, undefined);
    const legacyB = writeTombstone(memoryDir, "state.b", "state", "state.a", undefined);

    const pruned = sweepPrunableMemory(memoryDir, 1);
    assert.deepEqual(pruned, []);
    assert.equal(fs.existsSync(legacyB), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneAfterDays 0 disables the sweep entirely", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeTombstone(memoryDir, "state.a", "state", undefined, undefined);
    const tombB = writeTombstone(memoryDir, "state.b", "state", "state.a", OLD_MARKER);

    assert.deepEqual(sweepPrunableMemory(memoryDir, 0), []);
    assert.equal(fs.existsSync(tombB), true);
    assert.equal(fs.existsSync(path.join(memoryDir, ".pruned.log")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write merge receipt lists claims/facts/tags not carried over", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };

    await tools.get("memory_write").execute(
      "w-src",
      {
        path: "events/src.md",
        kind: "event",
        description: "Source record",
        summary: "Carries one keepable claim and one losable claim",
        tags: ["keep-tag", "lose-tag"],
        claims: ["keep this claim", "lose this claim"],
        facts: { "keep.key": 1, "lose.key": 2 },
      },
      signal,
      () => {},
      cwd,
    );
    const merged = await tools.get("memory_write").execute(
      "w-distill",
      {
        path: "state/distill.md",
        description: "Distilled record",
        summary: "Only keeps the keepable material",
        tags: ["keep-tag"],
        claims: ["Keep THIS claim"],
        facts: { "keep.key": 1 },
        supersedes: ["@event.src"],
      },
      signal,
      () => {},
      cwd,
    );

    assert.deepEqual(merged.details.superseded, ["event.src"]);
    assert.equal(merged.details.receipt.length, 1);
    const receipt = merged.details.receipt[0];
    assert.equal(receipt.id, "event.src");
    assert.deepEqual(receipt.missingClaims, ["lose this claim"]);
    assert.deepEqual(receipt.missingFactKeys, ["lose.key"]);
    assert.deepEqual(receipt.missingLabels, ["lose-tag"]);
    assert.match(merged.content[0].text, /Merge receipt - not carried over/);
    assert.match(merged.content[0].text, /"lose this claim"/);
    assert.match(merged.content[0].text, /lose\.key/);
    assert.match(merged.content[0].text, /lose-tag/);
    assert.ok(!merged.content[0].text.includes('"keep this claim"'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rewriting a superseded record resets the prune clock", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const memoryDir = getMemoryDir(settings, workspace);

    await tools
      .get("memory_write")
      .execute(
        "w1",
        { path: "events/old.md", kind: "event", description: "Old", claims: ["old"] },
        signal,
        () => {},
        cwd,
      );
    await tools
      .get("memory_write")
      .execute(
        "w2",
        { path: "events/new.md", kind: "event", description: "New", claims: ["new"], supersedes: ["@event.old"] },
        signal,
        () => {},
        cwd,
      );
    const oldPath = findMemoryFileById(memoryDir, "@event.old");
    const marked = readMemoryFile(oldPath);
    assert.ok(marked.frontmatter.supersededAt, "marker must stamp supersededAt");
    assert.match(marked.frontmatter.supersededAt, /^\d{4}-\d{2}-\d{2}T/);

    await tools
      .get("memory_write")
      .execute(
        "w3",
        { path: "events/old.md", kind: "event", description: "Old, revisited", claims: ["still relevant"] },
        signal,
        () => {},
        cwd,
      );
    const revisited = readMemoryFile(findMemoryFileById(memoryDir, "@event.old"));
    assert.equal(revisited.frontmatter.supersededBy, undefined);
    assert.equal(revisited.frontmatter.supersededAt, undefined);

    assert.deepEqual(sweepPrunableMemory(memoryDir, 1), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeDatedRecord(memoryDir, id, kind, body, updated, tags = []) {
  const filePath = path.join(memoryDir, "records", `${id}.md`);
  writeMemoryFile(filePath, body, {
    id,
    kind,
    description: `${id} description`,
    tags,
    created: "2026-01-01T00:00:00.000Z",
    updated,
  });
  upsertMemoryCatalog(memoryDir, filePath);
  return filePath;
}

test("natural-language search breaks match-count ties by recency, newest first", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeDatedRecord(memoryDir, "event.a-old", "event", "# Old deploy run notes\n", "2026-01-01T00:00:00.000Z");
    writeDatedRecord(memoryDir, "event.z-new", "event", "# Fresh deploy run notes\n", "2026-09-13T00:00:00.000Z");

    const files = new Map(
      getMemoryCatalog(memoryDir).map((entry) => [entry.path, memoryFileFromCatalogEntry(memoryDir, entry)]),
    );
    const hits = searchMemoryFiles({ files, query: "deploy run" });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].path, path.join("records", "event.z-new.md"));
    assert.equal(hits[1].path, path.join("records", "event.a-old.md"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("match count still wins over recency", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeDatedRecord(memoryDir, "event.old-dense", "event", "# deploy rollback run\n", "2026-01-01T00:00:00.000Z");
    writeDatedRecord(memoryDir, "event.new-sparse", "event", "# deploy run\n", "2026-09-13T00:00:00.000Z");

    const files = new Map(
      getMemoryCatalog(memoryDir).map((entry) => [entry.path, memoryFileFromCatalogEntry(memoryDir, entry)]),
    );
    const hits = searchMemoryFiles({ files, query: "deploy rollback" });
    assert.equal(hits[0].path, path.join("records", "event.old-dense.md"));
    assert.equal(hits[0].matchCount, 2);
    assert.equal(hits[1].matchCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("regex mode ranks by recency when every hit ties at match count", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    fs.mkdirSync(path.join(memoryDir, "records"), { recursive: true });
    writeDatedRecord(
      memoryDir,
      "event.alpha-legacy",
      "event",
      "# failure during build (old)\n",
      "2026-01-01T00:00:00.000Z",
    );
    writeDatedRecord(
      memoryDir,
      "event.omega-recent",
      "event",
      "# failure during build (new)\n",
      "2026-09-13T00:00:00.000Z",
    );

    const files = new Map(
      getMemoryCatalog(memoryDir).map((entry) => [entry.path, memoryFileFromCatalogEntry(memoryDir, entry)]),
    );
    const hits = searchMemoryFiles({ files, query: "fail.*build" });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].path, path.join("records", "event.omega-recent.md"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relations must target existing records and show up as backlinks on read", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemoryRead(pi, settings);
    const signal = toolSignal();
    const cwd = { cwd: workspace };
    const write = (id, fields) =>
      tools
        .get("memory_write")
        .execute(id, { path: `events/${id}.md`, kind: "event", description: id, ...fields }, signal, () => {}, cwd);

    await write("base", { claims: ["base"] });

    // A label that is not a record id and a self-reference are both refused, and nothing is written.
    const bad = await write("bad", { relations: { vm: "vuln-017-a", follows: "@event.bad" } });
    assert.equal(bad.details.error, true);
    assert.match(bad.content[0].text, /relation\.vm -> @vuln-017-a \(not found\)/);
    assert.match(bad.content[0].text, /relation\.follows -> @event\.bad \(points at this record\)/);
    assert.equal(findMemoryFileById(getMemoryDir(settings, workspace), "@event.bad"), null);

    await write("b", { claims: ["b"], relations: { follows: "@event.base" } });
    await write("a", { claims: ["a"], relations: { follows: "@event.base", corrects: "event.base" } });

    const read = await tools.get("memory_read").execute("r", { path: "@event.base" }, signal, () => {}, cwd);
    assert.match(read.content[0].text, /Referenced by:\n- corrects: @event\.a\n- follows: @event\.a, @event\.b$/);
    const summary = await tools
      .get("memory_read")
      .execute("r2", { path: "@event.base", view: "summary" }, signal, () => {}, cwd);
    assert.doesNotMatch(summary.content[0].text, /Referenced by/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Lifespan, use tracking and expiry of unused records.

function writeRecord(memoryDir, id, updated, extra = {}, content = `# ${id}`) {
  const filePath = path.join(memoryDir, "records", `${id}.md`);
  writeMemoryFile(filePath, content, {
    id,
    kind: id.startsWith("state.") ? "state" : "event",
    description: `${id} description`,
    created: updated,
    updated,
    ...extra,
  });
  return filePath;
}

function writeUsage(memoryDir, usage) {
  fs.writeFileSync(path.join(memoryDir, ".usage.json"), JSON.stringify({ version: 1, days: [], read: {}, ...usage }));
}

test("a new state must declare its lifespan; an overwrite keeps it; events carry none", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi({ rawWrite: true });
    registerMemoryWrite(pi, settings);
    const write = (params) =>
      tools.get("memory_write").execute("w", { claims: ["c"], ...params }, toolSignal(), () => {}, { cwd: workspace });
    const memoryDir = getMemoryDir(settings, workspace);
    const stored = (id) => readMemoryFile(findMemoryFileById(memoryDir, id)).frontmatter.lifespan;

    const refused = await write({ path: "state/plan.md", description: "Plan" });
    assert.equal(refused.details.error, true);
    assert.match(refused.content[0].text, /A new state needs lifespan/);
    assert.equal(findMemoryFileById(memoryDir, "@state.plan"), null);

    await write({ path: "state/plan.md", description: "Plan", lifespan: "working" });
    assert.equal(stored("@state.plan"), "working");
    const rewritten = await write({ path: "state/plan.md", description: "Plan, step 2" });
    assert.equal(rewritten.details.operation, "overwrite");
    assert.equal(stored("@state.plan"), "working");

    await write({ path: "events/done.md", description: "Done", lifespan: "working" });
    assert.equal(stored("@event.done"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("context shows record age, and a settled working state gives its slot to newer records", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    writeRecord(memoryDir, "state.plan", "2026-08-01", { lifespan: "working" });
    writeRecord(memoryDir, "state.rule", "2026-08-01", { lifespan: "standing" });
    writeRecord(memoryDir, "state.legacy", "2026-08-01");
    for (let day = 2; day <= 11; day++)
      writeRecord(memoryDir, `event.e${day}`, `2026-08-${String(day).padStart(2, "0")}`);

    // Tracking starts today for a project seen for the first time, so nothing has settled yet.
    const before = buildMemoryContext(settings, workspace);
    assert.match(before, /\(@state\.plan\)\n {2}Kind: state, updated \d+d ago/);

    // With tracking on since July, the project wrote on 10 days after the plan was last touched.
    writeUsage(memoryDir, { since: "2026-07-01" });
    const ids = injectedRecordIds(buildMemoryContext(settings, workspace));
    assert.equal(ids.length, 10);
    assert.equal(ids.includes("state.plan"), false);
    assert.deepEqual(ids.filter((id) => id.startsWith("state.")).sort(), ["state.legacy", "state.rule"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("expiry removes only unused events and working states, after the grace period", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const old = "2026-03-01";
    for (const id of ["event.gone", "event.read", "event.target", "event.shown", "event.heir"]) {
      writeRecord(memoryDir, id, old);
    }
    // two unused records that point at each other, and a tombstone whose superseder must stay
    const pointsAt = (id) => `${MEMORY_FACTS_START}\nrelation.related -> @${id}\n${MEMORY_FACTS_END}`;
    writeRecord(memoryDir, "event.pair-a", old, {}, pointsAt("event.pair-b"));
    writeRecord(memoryDir, "event.pair-b", old, {}, pointsAt("event.pair-a"));
    writeRecord(memoryDir, "event.tomb", old, { supersededBy: "event.heir" });
    writeRecord(memoryDir, "state.plan", old, { lifespan: "working" });
    writeRecord(memoryDir, "state.rule", old, { lifespan: "standing" });
    writeRecord(memoryDir, "state.legacy", old);
    // 8 later write-days; the first of them points at event.target, which does not keep it.
    for (let day = 1; day <= 8; day++) {
      const body =
        day === 1 ? `${MEMORY_FACTS_START}\nrelation.follows -> @event.target\n${MEMORY_FACTS_END}` : undefined;
      writeRecord(memoryDir, `event.d${day}`, `2026-04-${String(day).padStart(2, "0")}`, {}, body);
    }
    const injected = new Set(["event.shown"]);
    const exists = (id) => fs.existsSync(path.join(memoryDir, "records", `${id}.md`));

    // First sight of the project: tracking starts today, which counts as a touch of every record.
    assert.deepEqual(expireUnusedMemory(memoryDir, 14, injected, Date.parse("2027-06-01")), []);

    writeUsage(memoryDir, { since: "2026-01-01", read: { "event.read": "2026-04-03" } });
    // The 8th write-day is 2026-04-08; the 14-day grace has not passed on 2026-04-15.
    assert.deepEqual(expireUnusedMemory(memoryDir, 14, injected, Date.parse("2026-04-15")), []);

    const expired = expireUnusedMemory(memoryDir, 14, injected, Date.parse("2026-06-01"));
    // a relation is not a use: the target of a live record and a pair pointing at each other both go
    const gone = ["event.gone", "event.pair-a", "event.pair-b", "event.target", "state.plan"];
    assert.deepEqual(expired.map((info) => info.id).sort(), gone);
    assert.equal(expired[0].unusedSince, "2026-04-08");
    for (const id of gone) assert.equal(exists(id), false);
    for (const id of ["event.read", "event.shown", "event.heir", "state.rule", "state.legacy", "event.d1"]) {
      assert.equal(exists(id), true, id);
    }
    assert.match(fs.readFileSync(path.join(memoryDir, ".pruned.log"), "utf-8"), /\tevent\.gone\t.*\texpired=unused\t/);
    assert.equal(
      getMemoryCatalog(memoryDir).some((entry) => entry.id === "event.gone"),
      false,
    );
    // pruneAfterDays 0 turns expiry off together with the tombstone sweep.
    assert.deepEqual(expireUnusedMemory(memoryDir, 0, new Set(), Date.parse("2027-06-01")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("opening a project expires its unused records, and a disabled prune leaves them", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    const old = writeRecord(memoryDir, "event.old", "2026-03-01");
    // Two events a day over 8 write-days, so the ten newest fill the injected list.
    for (let n = 1; n <= 16; n++)
      writeRecord(memoryDir, `event.d${n}`, `2026-04-${String(Math.ceil(n / 2)).padStart(2, "0")}`);
    writeUsage(memoryDir, { since: "2026-01-01" });

    buildMemoryContext({ ...settings, pruneAfterDays: 0 }, workspace);
    assert.equal(fs.existsSync(old), true);

    const ids = injectedRecordIds(buildMemoryContext(settings, workspace));
    assert.equal(ids.includes("event.old"), false);
    assert.equal(fs.existsSync(old), false);
    // 7 write-days after it: one short of the threshold.
    assert.equal(fs.existsSync(path.join(memoryDir, "records", "event.d1.md")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_read shows claims in full, accepts the old view name, and reads count as use", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    registerMemoryRead(pi, settings);
    registerMemorySearch(pi, settings);
    const cwd = { cwd: workspace };
    const run = (name, params) => tools.get(name).execute(name, params, toolSignal(), () => {}, cwd);
    for (const id of ["opened", "found", "untouched"]) {
      await run("memory_write", { path: `events/${id}.md`, description: `${id} record`, claims: [`${id} claim`] });
    }
    const memoryDir = getMemoryDir(settings, workspace);
    const readIds = () => Object.keys(JSON.parse(fs.readFileSync(path.join(memoryDir, ".usage.json"), "utf-8")).read);

    const read = await run("memory_read", { path: "@event.opened" });
    assert.match(read.content[0].text, /\nUpdated: \d{4}-\d{2}-\d{2} \(today\)\n/);
    assert.match(read.content[0].text, /## Claims\n- opened claim/);
    const oldName = await run("memory_read", { path: "@event.opened", view: "knowledge" });
    assert.equal(oldName.content[0].text, read.content[0].text);
    const brief = await run("memory_read", { path: "@event.opened", view: "summary" });
    assert.doesNotMatch(brief.content[0].text, /## Claims/);
    await run("memory_search", { query: "found" });
    assert.deepEqual(readIds().sort(), ["event.found", "event.opened"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("opening one project sweeps aged tombstones in the others", () => {
  const { root, workspace, settings } = fixture();
  try {
    const memoryDir = getMemoryDir(settings, workspace);
    writeRecord(memoryDir, "event.here", "2026-08-01");
    const other = path.join(path.dirname(memoryDir), "other-project");
    fs.mkdirSync(path.join(other, "records"), { recursive: true });
    writeTombstone(other, "state.a", "state", undefined, undefined);
    const tomb = writeTombstone(other, "state.b", "state", "state.a", OLD_MARKER);

    buildMemoryContext(settings, workspace);
    assert.equal(fs.existsSync(tomb), false);
    assert.equal(fs.existsSync(path.join(other, "records", "state.a.md")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the first memory_write records which folder the project memory belongs to", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    await tools
      .get("memory_write")
      .execute(
        "w",
        { path: "events/first.md", kind: "event", description: "First", content: "# First\n" },
        new AbortController().signal,
        () => {},
        { cwd: workspace },
      );
    assert.equal(readOrigin(getMemoryDir(settings, workspace)).path, workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renaming the folder in place carries its memory to the new name, once announced", () => {
  const { root, workspace, settings } = fixture();
  try {
    const oldDir = remember(settings, workspace);
    const renamed = path.join(root, "Brand New Name");
    fs.renameSync(workspace, renamed);
    const dir = getMemoryDir(settings, renamed, stat);
    assert.equal(dir, path.join(settings.localPath, "projects", "brand-new-name"));
    assert.equal(owner(dir), workspace);
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(readOrigin(dir).path, renamed);
    const notice = takeFollowNotice();
    assert.ok(notice?.includes(workspace) && notice.includes(renamed));
    assert.equal(takeFollowNotice(), null);
    assert.equal(getMemoryDir(settings, renamed, stat), dir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("moving the folder to another parent keeps its memory and updates the record", () => {
  const { root, workspace, settings } = fixture();
  try {
    const oldDir = remember(settings, workspace);
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    const moved = path.join(elsewhere, "My Project");
    fs.renameSync(workspace, moved);
    const dir = getMemoryDir(settings, moved, stat);
    assert.equal(dir, oldDir);
    assert.equal(readOrigin(dir).path, moved);
    takeFollowNotice();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a folder renamed onto a name another project already uses keeps its memory where it is", () => {
  const { root, workspace, settings } = fixture();
  try {
    const first = remember(settings, workspace);
    const other = project(root, "taken");
    const takenDir = remember(settings, other);
    const renamed = path.join(root, "sub", "Taken");
    fs.mkdirSync(path.dirname(renamed));
    fs.renameSync(workspace, renamed);
    assert.equal(getMemoryDir(settings, renamed, stat), first);
    assert.equal(readOrigin(first).path, renamed);
    assert.equal(owner(takenDir), other);
    takeFollowNotice();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a folder re-cloned at the same path is still followed when it is renamed later", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    const keep = project(root, "keep-alive");
    fs.rmSync(workspace, { recursive: true });
    project(root, "My Project");
    assert.equal(getMemoryDir(settings, workspace, stat), dir);
    const renamed = path.join(root, "Renamed");
    fs.renameSync(workspace, renamed);
    assert.equal(getMemoryDir(settings, renamed, stat), path.join(settings.localPath, "projects", "renamed"));
    assert.equal(owner(path.join(settings.localPath, "projects", "renamed")), workspace);
    assert.ok(keep);
    takeFollowNotice();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("two memory directories carrying one fingerprint are not followed", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    fs.cpSync(dir, path.join(settings.localPath, "projects", "hand-copy"), { recursive: true });
    const renamed = path.join(root, "Renamed");
    fs.renameSync(workspace, renamed);
    assert.equal(getMemoryDir(settings, renamed, stat), path.join(settings.localPath, "projects", "renamed"));
    assert.equal(takeFollowNotice(), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a folder that cannot be stat'ed leaves the recorded fingerprint alone", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    const before = fs.readFileSync(path.join(dir, ".origin.json"), "utf-8");
    assert.equal(
      getMemoryDir(settings, workspace, () => null),
      dir,
    );
    assert.equal(fs.readFileSync(path.join(dir, ".origin.json"), "utf-8"), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a folder whose own stat fails keeps the memory recorded for its path", () => {
  const { root, workspace, settings } = fixture();
  try {
    remember(settings, workspace);
    const twin = project(path.join(root, "twin"), "My Project");
    const twinDir = remember(settings, twin);
    const denied = (folder) => {
      if (folder === twin) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return stat(folder);
    };
    assert.equal(getMemoryDir(settings, twin, denied), twinDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a recorded folder that fails to stat with a permission error still counts as there", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    const twin = project(path.join(root, "twin"), "My Project");
    const denied = (folder) => {
      if (folder === workspace) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return stat(folder);
    };
    assert.equal(getMemoryDir(settings, twin, denied), path.join(settings.localPath, "projects", "my-project-2"));
    assert.equal(readOrigin(dir).path, workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_write refuses to start memory for a folder that no longer exists", async () => {
  const { root, workspace, settings } = fixture();
  try {
    const gone = path.join(root, "vanished");
    const { pi, tools } = fakePi();
    registerMemoryWrite(pi, settings);
    const result = await tools
      .get("memory_write")
      .execute(
        "w",
        { path: "events/x.md", kind: "event", description: "X", content: "# X\n" },
        new AbortController().signal,
        () => {},
        { cwd: gone },
      );
    assert.equal(result.details.error, true);
    assert.deepEqual(projectsOf(settings), []);
    assert.ok(workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("two live folders with one name, a copy included, keep separate memory", () => {
  const { root, workspace, settings } = fixture();
  try {
    const original = remember(settings, workspace);
    const copy = path.join(root, "copies", "My Project");
    fs.mkdirSync(path.dirname(copy));
    fs.cpSync(workspace, copy, { recursive: true });
    assert.equal(getMemoryDir(settings, copy, stat), path.join(settings.localPath, "projects", "my-project-2"));
    assert.equal(fs.existsSync(path.join(settings.localPath, "projects", "my-project-2")), false);
    const second = remember(settings, copy);
    assert.equal(owner(original), workspace);
    assert.equal(owner(second), copy);
    assert.equal(getMemoryDir(settings, workspace, stat), original);
    assert.equal(getMemoryDir(settings, copy, stat), second);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a read in a folder without memory creates no project directory", () => {
  const { root, workspace, settings } = fixture();
  try {
    remember(settings, workspace);
    const twin = project(path.join(root, "twin"), "My Project");
    const before = projectsOf(settings);
    assert.equal(buildMemoryContext(settings, twin), "");
    getMemoryDir(settings, twin, stat);
    assert.deepEqual(projectsOf(settings), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a memory directory with no origin record is taken by name and recorded", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = path.join(settings.localPath, "projects", "my-project");
    fs.mkdirSync(path.join(dir, "records"), { recursive: true });
    assert.equal(getMemoryDir(settings, workspace, stat), dir);
    assert.equal(readOrigin(dir).path, workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable origin record falls back to the name and is rewritten", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    fs.writeFileSync(path.join(dir, ".origin.json"), "{ not json");
    assert.equal(getMemoryDir(settings, workspace, stat), dir);
    assert.equal(readOrigin(dir).path, workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory whose recorded folder is gone goes to the folder that now has the name", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    const reclone = project(path.join(root, "reclone"), "My Project");
    fs.rmSync(workspace, { recursive: true });
    assert.equal(getMemoryDir(settings, reclone, stat), dir);
    assert.equal(readOrigin(dir).path, reclone);
    assert.equal(takeFollowNotice(), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a same-name folder takes the memory of a gone same-name folder, skipping a live owner", () => {
  const { root, workspace, settings } = fixture();
  try {
    remember(settings, workspace);
    const second = project(path.join(root, "b"), "My Project");
    const secondDir = remember(settings, second);
    const third = project(path.join(root, "c"), "My Project");
    fs.rmSync(second, { recursive: true });
    assert.equal(getMemoryDir(settings, third, stat), secondDir);
    assert.equal(readOrigin(secondDir).path, third);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a numbered directory with no origin record is skipped, it may belong to a folder really named so", () => {
  const { root, workspace, settings } = fixture();
  try {
    remember(settings, workspace);
    const legacy = path.join(settings.localPath, "projects", "my-project-2");
    fs.mkdirSync(path.join(legacy, "records"), { recursive: true });
    const twin = project(path.join(root, "twin"), "My Project");
    assert.equal(getMemoryDir(settings, twin, stat), path.join(settings.localPath, "projects", "my-project-3"));
    assert.equal(fs.existsSync(path.join(legacy, ".origin.json")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the same folder reached through a symlink uses its memory", () => {
  const { root, workspace, settings } = fixture();
  try {
    const dir = remember(settings, workspace);
    const link = path.join(root, "shortcut");
    fs.symlinkSync(workspace, link);
    assert.equal(getMemoryDir(settings, link, stat), dir);
    assert.equal(readOrigin(dir).path, workspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("without a creation time a renamed folder is not followed", () => {
  const { root, workspace, settings } = fixture();
  try {
    const oldDir = remember(settings, workspace, noBirthtime);
    const renamed = path.join(root, "Renamed");
    fs.renameSync(workspace, renamed);
    assert.equal(getMemoryDir(settings, renamed, noBirthtime), path.join(settings.localPath, "projects", "renamed"));
    assert.equal(owner(oldDir), workspace);
    assert.equal(takeFollowNotice(), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
