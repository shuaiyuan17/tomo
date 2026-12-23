import { afterAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectMemoryFiles, type CollectOptions } from "../src/workspace/memory-index.js";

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

function collect(opts: Omit<CollectOptions, "memoryDir">) {
  const { entries, truncated, unreadableDirs } = collectMemoryFiles({ memoryDir: mem, ...opts });
  return { entries: entries.map(({ content, ...e }) => ({ ...e, ...(content ? { content: content.length } : {}) })), truncated, unreadableDirs };
}

const CASES: Record<string, Omit<CollectOptions, "memoryDir">> = {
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

describe("collectMemoryFiles, as before", () => {
  for (const [name, opts] of Object.entries(CASES)) {
    it(`walks memory the same way: ${name}`, () => {
      expect(collect(opts)).toMatchSnapshot();
    });
  }
  it("stops at the time budget", () => {
    let t = 0;
    expect(collect({ budgetMs: 2, now: () => t++ })).toMatchSnapshot();
  });
});
