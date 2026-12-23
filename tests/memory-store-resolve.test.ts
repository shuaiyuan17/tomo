import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore, type MemoryAccess } from "../src/memory/store.js";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-resolve-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const mem = join(ROOT, "memory");
mkdirSync(join(mem, "groups", "telegram_-100"), { recursive: true });
mkdirSync(join(mem, "topics"), { recursive: true });
writeFileSync(join(mem, "plain-file"), "");
symlinkSync(join(ROOT), join(mem, "linked"));
for (const rel of ["travel.md", "topics/a.md", "groups/telegram_-100/notes.md", "projects/p.md", "private/spaces/s1/notes.md"]) {
  mkdirSync(join(mem, rel, ".."), { recursive: true });
  writeFileSync(join(mem, rel), "x\n");
}
// A folder that leads into private/: a barred turn must not reach it this way either.
symlinkSync(join(mem, "private"), join(mem, "to-private"));
const store = new MemoryStore({ memoryDir: mem, historyDir: join(ROOT, "history") });

const OWNER: MemoryAccess = { privateBarred: false, canWrite: true, canWriteCore: true };
const GROUP: MemoryAccess = { privateBarred: true, canWrite: true, canWriteCore: false, groupDir: "groups/telegram_-100" };
const ACCESS: Record<string, MemoryAccess> = {
  owner: OWNER,
  readOnly: { ...OWNER, canWrite: false },
  subsession: { ...OWNER, canWriteCore: false, subsession: "s1" },
  group: GROUP,
  groupOutside: { ...GROUP, outsideGroupAllowed: true },
  groupView: { ...GROUP, view: { visible: ["topics"], core: false } },
  mixed: { privateBarred: true, canWrite: true, canWriteCore: false },
  mixedReadOnly: { privateBarred: true, canWrite: false, canWriteCore: false },
  space: { ...OWNER, spaceDir: "private/spaces/s1" },
  deepSpace: { ...OWNER, spaceDir: "private/spaces/a/b/c/d/e/f" },
};
const PATHS: unknown[] = [
  undefined, "", "  ", 7, "./travel.md", "/etc/x.md", "~/x.md", "a\\b.md", "a\0.md", "x".repeat(1025), "memory/travel.md", "Memory/x.md",
  "a//b.md", "a/./b.md", "../x.md", "a/b/c/d/e/f/g/h/i/j.md", ".hidden.md", "a/.b/c.md", "notes.txt", "people.md", "people/alex.md",
  "private/x.md", "MEMORY.md", "private/MEMORY.md", "groups/telegram_-100/notes.md", "groups/telegram_-200/notes.md", "topics/a.md",
  "travel.md", "projects/p.md", "projects/MEMORY.md", "private/spaces/s1/notes.md", "plain-file/x.md", "linked/x.md", "new/deeper/x.md", "a/b/c.md",
  "to-private/x.md", "to-private/spaces/s1/notes.md",
];

/** What `resolve` says, through a read and through a write, for one path and access. */
function attempt(access: MemoryAccess, path: unknown): { read: string; write: string } {
  const say = (fn: () => unknown) => {
    // A NUL is written as \0, so the snapshot stays a text file.
    try { fn(); return "ok"; } catch (err) { return (err as Error).message.replaceAll(ROOT, "<root>").replaceAll("\0", "\\0"); }
  };
  // `move` onto itself resolves both ends for writing before any other check;
  // a read of a missing file says so after resolving.
  return { read: say(() => store.read(access, path)), write: say(() => store.move(access, path, path)) };
}

describe("MemoryStore path resolution", () => {
  for (const [name, access] of Object.entries(ACCESS)) {
    it(`which paths it refuses and allows for ${name}`, () => {
      expect(Object.fromEntries(PATHS.map((path) => [JSON.stringify(path)?.slice(0, 40) ?? "undefined", attempt(access, path)]))).toMatchSnapshot();
    });
  }
});
