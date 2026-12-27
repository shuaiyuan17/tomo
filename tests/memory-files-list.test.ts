import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  collectMemoryFiles,
  LIST_BUDGET_KB,
  LIST_FOLD_FILES,
  LIST_NOTE_MAX_BYTES,
  NO_TOPIC_FILES,
  renderMemoryFilesList,
  shortPath,
  type MemoryFileEntry,
} from "../src/workspace/memory-index.js";
import { classifyPromptContextChange } from "../src/workspace/prompt-context-diff.js";

// The memory files list the prompt carries (§5.1 of the memory design):
// which files, how folders fold, where it is cut, and that it stays stable.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-files-list-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let mem: string;
beforeEach(() => {
  mem = join(ROOT, `m-${Math.random().toString(36).slice(2)}`);
  mkdirSync(mem, { recursive: true });
});
const put = (rel: string, text: string) => {
  mkdirSync(join(mem, rel, ".."), { recursive: true });
  writeFileSync(join(mem, rel), text);
};
const topic = (d: string) => `---\ndescription: ${d}\n---\nx\n`;
const list = (audience: "full" | "shared", groupLabel?: (dir: string) => string | undefined) =>
  renderMemoryFilesList(collectMemoryFiles({ memoryDir: mem, excludePrivate: audience === "shared", reportUnreadable: true }).entries, { audience, ...(groupLabel ? { groupLabel } : {}) });
const entry = (path: string, description?: string): MemoryFileEntry => ({ path, version: "v", bytes: 1, listed: true, ...(description ? { description } : {}) });
const files = (dir: string, n: number) => Array.from({ length: n }, (_, i) => entry(`${dir}/f${String(i).padStart(2, "0")}.md`, `File ${i}.`));

describe("what the list holds", () => {
  it("lists each topic file with its description, and marks one without", () => {
    put("travel.md", topic("Trips."));
    put("notes/old.md", "no frontmatter\n");
    expect(list("full")).toEqual([
      "- notes/old.md — ⚠ no description yet: add one next time you touch this file",
      "- travel.md — Trips.",
    ]);
  });

  it("leaves out the cores, journal/, archive/, people/ and attachments", () => {
    put("MEMORY.md", "# M\n");
    put("private/MEMORY.md", "# P\n");
    put("journal/2026-11-27.md", "x");
    put("private/journal/2026-11-27.md", "x");
    put("work/archive/old.md", topic("Old."));
    put("people/john.md", "---\nname: John\n---\n");
    put("incoming-files/doc.md", "x");
    put("kept.md", topic("Kept."));
    expect(list("full")).toEqual(["- kept.md — Kept."]);
  });

  it("says so when there is nothing", () => {
    expect(list("full")).toEqual([NO_TOPIC_FILES]);
  });

  it.skipIf(process.getuid?.() === 0)("keeps a file it can't read as a line that says so, rather than dropping it", () => {
    put("locked.md", topic("Locked."));
    chmodSync(join(mem, "locked.md"), 0o000);
    try {
      expect(list("full")).toEqual(["- locked.md — ⚠ could not be read just now"]);
    } finally { chmodSync(join(mem, "locked.md"), 0o644); }
  });

  it("the shared list (a group chat may see it) has no private/ and no groups/; the full one has both", () => {
    put("shared.md", topic("Shared."));
    put("private/health.md", topic("Health."));
    put("groups/telegram_-100/plans.md", topic("Plans."));
    expect(list("shared")).toEqual(["- shared.md — Shared."]);
    expect(list("full")).toEqual([
      "- groups/telegram_-100/ — 1 file a group chat saved (its members' words)",
      "- private/health.md — Health.",
      "- shared.md — Shared.",
    ]);
  });

  it("each group's folder is one line in the full list, with the chat's name when known", () => {
    for (let i = 0; i < 3; i++) put(`groups/telegram_-100/n${i}.md`, topic("N."));
    put("groups/telegram_-200/n.md", topic("N."));
    const lines = list("full", (dir) => (dir === "groups/telegram_-100" ? 'Book "club"\nnight' : undefined));
    expect(lines).toEqual([
      "- groups/telegram_-100/ — \"Book club night\": 3 files a group chat saved (its members' words)",
      "- groups/telegram_-200/ — 1 file a group chat saved (its members' words)",
    ]);
  });
});

describe("reading the tree for the list", () => {
  it("sorts by whole path: work.md before work/a.md", () => {
    put("work/a.md", topic("A."));
    put("work.md", topic("W."));
    expect(list("full")).toEqual(["- work.md — W.", "- work/a.md — A."]);
  });

  it("reads only the top of each file: a huge one still gets its description, at a bounded read", () => {
    put("huge.md", `${topic("Huge.")}${"x".repeat(3 * 1024 * 1024)}`);
    const { entries } = collectMemoryFiles({ memoryDir: mem, excludePrivate: false, headBytes: 16 * 1024 });
    expect(entries).toEqual([expect.objectContaining({ path: "huge.md", description: "Huge.", version: "", bytes: 3 * 1024 * 1024 + topic("Huge.").length })]);
  });

  it("doesn't spend the scan on journal/ or archive/, whose files are never listed", () => {
    for (let i = 0; i < 10; i++) put(`archive/a${i}.md`, topic("Old."));
    for (let i = 0; i < 10; i++) put(`journal/d${i}.md`, "x");
    put("work.md", topic("W."));
    const r = collectMemoryFiles({ memoryDir: mem, excludePrivate: false, maxFiles: 2 });
    expect(r.truncated).toBe(false);
    expect(r.entries.map((e) => e.path)).toEqual(["work.md"]);
  });

  it("a small file is read whole under the head limit", () => {
    put("small.md", topic("Small."));
    const { entries } = collectMemoryFiles({ memoryDir: mem, excludePrivate: false, headBytes: 16 * 1024 });
    expect(entries[0]).toMatchObject({ path: "small.md", description: "Small.", bytes: topic("Small.").length });
  });

  it.skipIf(process.getuid?.() === 0)("reports a folder it can't read, rather than treating it as empty", () => {
    put("work/a.md", topic("A."));
    chmodSync(join(mem, "work"), 0o000);
    try {
      expect(collectMemoryFiles({ memoryDir: mem, excludePrivate: false }).unreadableDirs).toEqual(["work"]);
    } finally { chmodSync(join(mem, "work"), 0o755); }
  });

  it.skipIf(process.getuid?.() === 0)("reports a folder whose names can be listed and whose files cannot be examined", () => {
    put("work/a.md", topic("A."));
    chmodSync(join(mem, "work"), 0o444);
    try {
      expect(collectMemoryFiles({ memoryDir: mem, excludePrivate: false }).unreadableDirs).toEqual(["work"]);
    } finally { chmodSync(join(mem, "work"), 0o755); }
  });
});

describe("folding", () => {
  it(`folds a folder with more than ${LIST_FOLD_FILES} files into one line with its README's description`, () => {
    const entries = [...files("work", LIST_FOLD_FILES + 1), entry("work/README.md", "Work projects.")];
    expect(renderMemoryFilesList(entries, { audience: "full" })).toEqual([`- work/ — ${LIST_FOLD_FILES + 2} files: Work projects.`]);
    expect(renderMemoryFilesList(files("work", LIST_FOLD_FILES + 1), { audience: "full" })).toEqual([`- work/ — ${LIST_FOLD_FILES + 1} files`]);
  });

  it("a folded line still says when some of its files could not be read", () => {
    const entries = [{ ...entry("groups/telegram_-100/x.md"), unreadable: true as const }, ...files("work", 13).map((e, i) => (i === 3 ? { ...e, unreadable: true as const } : e))];
    expect(renderMemoryFilesList(entries, { audience: "full" })).toEqual([
      "- groups/telegram_-100/ — 1 file a group chat saved (its members' words) (⚠ 1 could not be read just now)",
      "- work/ — 13 files (⚠ 1 could not be read just now)",
    ]);
  });

  it(`lists a folder of ${LIST_FOLD_FILES} files file by file`, () => {
    expect(renderMemoryFilesList(files("work", LIST_FOLD_FILES), { audience: "full" })).toHaveLength(LIST_FOLD_FILES);
  });

  it("counts subfolders into their top folder, and folds under private/ the same way", () => {
    const entries = [...files("private/work/a", 7), ...files("private/work/b", 7)];
    expect(renderMemoryFilesList(entries, { audience: "full" })).toEqual(["- private/work/ — 14 files"]);
  });

  it("never folds the memory root or private/ itself", () => {
    const loose = [...Array.from({ length: 20 }, (_, i) => entry(`n${String(i).padStart(2, "0")}.md`, "N.")),
      ...Array.from({ length: 20 }, (_, i) => entry(`private/p${String(i).padStart(2, "0")}.md`, "P."))];
    expect(renderMemoryFilesList(loose, { audience: "full" })).toHaveLength(40);
  });
});

describe("the size cut", () => {
  it(`past ${LIST_BUDGET_KB} KB it is cut in path order, and the rest is counted with the folder they share`, () => {
    const long = "d".repeat(180);
    const entries = Array.from({ length: 60 }, (_, i) => entry(`private/n${String(i).padStart(2, "0")}.md`, long));
    const lines = renderMemoryFilesList(entries, { audience: "full" });
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(LIST_BUDGET_KB * 1024);
    const shown = lines.length - 1;
    expect(lines[lines.length - 1]).toBe(`(${60 - shown} more files under private/ not listed: memory_list shows them)`);
    expect(lines[shown - 1]).toBe(`- private/n${String(shown - 1).padStart(2, "0")}.md — ${long}`);
  });

  it("leaves room for the cut line and one notice even under a very long folder path", () => {
    const deep = `private/${"very-long-folder-name/".repeat(12)}leaf`;
    const entries = Array.from({ length: 80 }, (_, i) => entry(`${deep}/n${String(i).padStart(2, "0")}.md`, "d".repeat(150)));
    // The folder folds (80 > 12) under private/<first>: so spread them over the root instead.
    const loose = entries.map((e, i) => ({ ...e, path: `private/n${String(i).padStart(2, "0")}-${"x".repeat(60)}.md` }));
    for (const list of [entries, loose]) {
      const lines = renderMemoryFilesList(list, { audience: "full" });
      const notice = `(${shortPath(`${deep}/`)} could not be read just now)`;
      expect(Buffer.byteLength([...lines, notice].join("\n"))).toBeLessThanOrEqual(LIST_BUDGET_KB * 1024);
    }
    expect(shortPath(`${deep}/`).length).toBeLessThanOrEqual(80);
    // Multi-byte names: the widest path the notice may carry still fits the reserve.
    const wide = `${"文件夹".repeat(40)}/`;
    expect(Buffer.byteLength(`(${shortPath(wide)} could not be read just now)`)).toBeLessThanOrEqual(LIST_NOTE_MAX_BYTES);
    const wideEntries = Array.from({ length: 80 }, (_, i) => entry(`private/${"名".repeat(20)}-${String(i).padStart(2, "0")}.md`, "说".repeat(60)));
    const lines = renderMemoryFilesList(wideEntries, { audience: "full" });
    expect(Buffer.byteLength([...lines, `(${shortPath(wide)} could not be read just now)`].join("\n"))).toBeLessThanOrEqual(LIST_BUDGET_KB * 1024);
  });

  it("an install with 600 files stays inside the budget", () => {
    // At 1, an install of 600 files. The time is taken at 64 times that, where linear and quadratic are far
    // apart: 107 ms, and up to 1 s with every core busy and ten processes thrashing memory; a quadratic pass
    // as cheap as one path comparison per pair takes 4 s, a costlier one minutes. A ratio of two sizes does
    // not hold here: under memory load the large list falls out of cache and the small ones do not.
    const install = (scale: number) => [
      ...Array.from({ length: 40 * scale }, (_, i) => entry(`loose-${String(i).padStart(3, "0")}.md`, i % 2 ? undefined : "A loose topic file with a description of ordinary length.")),
      ...["projects", "research", "notes", "health", "work"].flatMap((d) => files(d, 60 * scale)),
      ...files("private/journal-like", 120 * scale),
      ...Array.from({ length: 140 * scale }, (_, i) => entry(`private/p-${String(i).padStart(3, "0")}.md`)),
    ];
    const entries = install(1);
    expect(entries.length).toBe(600);
    const lines = renderMemoryFilesList(entries, { audience: "full" });
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(LIST_BUDGET_KB * 1024);
    expect(lines.at(-1)).toMatch(/^\(\d+ more files under private\/ not listed: memory_list shows them\)$/);
    const large = install(64);
    const started = performance.now();
    renderMemoryFilesList(large, { audience: "full" });
    // wait-ok: 3 s is three times the slowest linear run seen loaded, and under the cheapest quadratic.
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("stability: what a live session is told", () => {
  const snap = (lines: string[]) => ({ memory: [], files: lines, people: [] });
  const render = (entries: MemoryFileEntry[]) => renderMemoryFilesList(entries, { audience: "full" });

  it("a new topic file is a one-line note, and it says which list changed", () => {
    const before = render([entry("a.md", "A."), entry("c.md", "C.")]);
    const after = render([entry("a.md", "A."), entry("b.md", "B."), entry("c.md", "C.")]);
    const change = classifyPromptContextChange(snap(before), snap(after));
    expect(change.kind).toBe("note");
    expect(change.kind === "note" && change.body).toContain("Memory files (+ added, - removed):\n+ - b.md — B.");
  });

  it("a folder folds once (12 → 13: read again), then each further file only changes its count line", () => {
    const at = (n: number) => render([entry("a.md", "A."), ...files("work", n), entry("z.md", "Z.")]);
    expect(classifyPromptContextChange(snap(at(12)), snap(at(13))).kind).toBe("reread");
    const next = classifyPromptContextChange(snap(at(13)), snap(at(14)));
    expect(next.kind).toBe("note");
    expect(next.kind === "note" && next.body).toContain("- - work/ — 13 files");
  });

  it("a private/MEMORY.md change is told under its own name", () => {
    const change = classifyPromptContextChange(
      { memory: [], privateMemory: ["## Private"], people: [] },
      { memory: [], privateMemory: ["## Private", "- a private fact"], people: [] },
    );
    expect(change.kind === "note" && change.body).toContain("private/MEMORY.md (+ added, - removed):\n+ - a private fact   (under \"## Private\")");
  });
});
