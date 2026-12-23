import { afterAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectMemoryFiles, renderMemoryFilesList, type CollectOptions, type MemoryFileEntry } from "../src/workspace/memory-index.js";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-collect-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const mem = join(ROOT, "memory");
const topic = (desc: string) => `---\ndescription: ${desc}\n---\n- a fact\n`;
for (const [rel, text] of Object.entries({
  "MEMORY.md": "# core\n", "travel.md": topic("trips"), "notes.txt": "not markdown", ".hidden.md": topic("hidden"),
  ".dir/a.md": topic("in a hidden folder"), "people.md": topic("registry"), "people/alex.md": topic("alex"),
  "incoming-2026/x.md": topic("incoming"), "journal/2026-01-01.md": topic("a day"), "Archive/old.md": topic("archived"),
  "work/a.md": topic("work a"), "work/deep/b.md": topic("work b"), "work/README.md": topic("work folder"),
  "private/MEMORY.md": "# private core\n", "private/health.md": topic("health"), "private/spaces/s1/notes.md": topic("space notes"),
  "groups/telegram_-100/notes.md": topic("group notes"), "groups/telegram_-200/notes.md": topic("other group"),
  "big.md": `${topic("big")}${"x".repeat(2000)}`, "nodesc.md": "just text\n",
})) {
  mkdirSync(join(mem, rel, ".."), { recursive: true });
  writeFileSync(join(mem, rel), text);
}
symlinkSync(join(mem, "travel.md"), join(mem, "link.md"));
// A hard link: read as not a plain file, so left out.
linkSync(join(mem, "work", "a.md"), join(mem, "hard.md"));

/** The options a case sets; private memory is let in unless it says otherwise. */
type CaseOptions = Omit<CollectOptions, "memoryDir" | "excludePrivate"> & { excludePrivate?: boolean };

function collect(opts: CaseOptions) {
  const { entries, truncated, unreadableDirs } = collectMemoryFiles({ memoryDir: mem, excludePrivate: false, ...opts });
  return { entries: entries.map(({ content, ...e }) => ({ ...e, ...(content ? { content: content.length } : {}) })), truncated, unreadableDirs };
}

const CASES: Record<string, CaseOptions> = {
  plain: {},
  cores: { includeCores: true },
  unlisted: { includeUnlisted: true },
  unlistedNoJournal: { includeUnlisted: true, skipJournal: true },
  group: { excludePrivate: true, ownGroupDir: "groups/telegram_-100", includeCores: true },
  skipGroups: { skipGroups: true, includeUnlisted: true },
  spaces: { includeSpaces: true },
  prefixWork: { prefix: "WORK/" },
  prefixSpace: { prefix: "private/spaces" },
  prefixFile: { prefix: "work/a.md" },
  prefixBelowFile: { prefix: "travel.md/x" },
  ownFolder: { ownFolder: true, includeUnlisted: true },
  head: { headBytes: 40, withContent: true, maxFileBytes: 100 },
  fewFiles: { maxFiles: 3 },
};

describe("collectMemoryFiles: what each set of options walks", () => {
  for (const [name, opts] of Object.entries(CASES)) {
    it(`walks memory with options: ${name}`, () => {
      expect(collect(opts)).toMatchSnapshot();
    });
  }
  it("stops at the time budget", () => {
    let t = 0;
    expect(collect({ budgetMs: 2, now: () => t++ })).toMatchSnapshot();
  });
});

describe("renderMemoryFilesList", () => {
  const entry = (path: string, extra: Partial<MemoryFileEntry> = {}): MemoryFileEntry => ({ path, version: "v", bytes: 1, listed: true, description: `about ${path}`, ...extra });
  it("cuts past the budget and names the folder the rest share, or none", () => {
    const long = "d".repeat(300);
    // 23 such lines fit the budget.
    const fill = Array.from({ length: 23 }, (_, i) => entry(`a${String(i).padStart(2, "0")}.md`, { description: long }));
    expect(renderMemoryFilesList([...fill, entry("x/one.md", { description: long }), entry("y/two.md", { description: long })], { audience: "full" }).slice(-2)).toMatchSnapshot("no shared folder");
    expect(renderMemoryFilesList([...fill, entry("x/a/one.md", { description: long }), entry("x/b/two.md", { description: long })], { audience: "full" }).slice(-2)).toMatchSnapshot("shared up to where they part");
    const spread = [...Array.from({ length: 30 }, (_, i) => entry(`a${String(i).padStart(2, "0")}.md`, { description: long })),
      entry("x/one.md"), entry("y/two.md")];
    expect(renderMemoryFilesList(spread, { audience: "full" }).slice(-2)).toMatchSnapshot("root files among the rest");
    expect(renderMemoryFilesList([...fill, entry("zz/deep/one.md", { description: long })], { audience: "full" }).slice(-2)).toMatchSnapshot("one file in a folder");
  });
  it("folds groups and big folders, notes unreadable files, and shows the shared audience less", () => {
    const entries = [
      entry("groups/telegram_-100/a.md"), entry("groups/telegram_-100/b.md", { unreadable: true }), entry("groups/telegram_-200/a.md"),
      ...Array.from({ length: 13 }, (_, i) => entry(`work/f${i}.md`, i === 0 ? { unreadable: true } : {})), entry("work/README.md", { description: "the work folder" }),
      entry("private/health.md"), entry("private/big/x.md"), entry("travel.md", { description: undefined }), entry("unlisted.md", { listed: false }),
      entry("odd.md", { unreadable: true }),
    ];
    const label = (dir: string) => (dir.endsWith("-100") ? "Family \"chat\"\nline" : undefined);
    expect(renderMemoryFilesList(entries, { audience: "full", groupLabel: label })).toMatchSnapshot("full");
    expect(renderMemoryFilesList(entries, { audience: "shared", groupLabel: label })).toMatchSnapshot("shared");
    expect(renderMemoryFilesList([], { audience: "full" })).toMatchSnapshot("none");
  });
});
