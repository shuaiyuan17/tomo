import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryReader, MemoryReadError } from "../src/workspace/memory-reader.js";
import { categoryOf, MemoryView, type MemoryViewContext } from "../src/web/memory-view.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";

/** The Memory page's sections (src/web/memory-view.ts), over the same reader the old tree uses. */
let root: string;
let view: MemoryView;
let context: MemoryViewContext;
const put = (path: string, text: string, mtime?: number) => {
  const full = join(root, "memory", path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  if (mtime) utimesSync(full, mtime / 1000, mtime / 1000);
};
const topic = (description: string, body = "") => `---\ndescription: ${description}\n---\n${body}`;
const person = (fields: string, notes = "") => `---\n${fields}\n---\n${notes}`;
const json = (value: unknown) => JSON.stringify(value);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-memory-view-")));
  mkdirSync(join(root, "memory"), { recursive: true });
  context = { ownerNames: ["owner", "Alex Chen"], groups: new Map() };
  view = new MemoryView(new MemoryReader(root), () => context);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("categoryOf: first rule that matches", () => {
  it.each([
    ["MEMORY.md", {}, "you"],
    ["people/alex.md", { ownerPath: "people/alex.md", person: true }, "you"],
    ["groups/telegram_-100/notes.md", {}, "group"],
    ["groups/telegram_-100/journal/2026-12-01.md", {}, "group"],
    ["people/mika.md", { person: true }, "person"],
    ["people/broken.md", { person: false }, "other"],
    ["people/sub/x.md", { person: true }, "other"],
    ["groups/stray.md", {}, "other"],
    ["journal/2026-12-01.md", {}, "journal"],
    ["projects/x/journal/2026-12-01.md", {}, "journal"],
    ["archive/old.md", {}, "archive"],
    ["projects/archive/old.md", {}, "archive"],
    ["coffee.md", {}, "topic"],
    ["projects/a.md", {}, "folder"],
    ["technote/deep/b.md", {}, "folder"],
    ["incoming-files/x.md", {}, "other"],
  ] as const)("%s → %s", (path, opts, expected) => {
    expect(categoryOf(path, opts)).toBe(expected);
  });
});

describe("the overview", () => {
  it("sorts public memory into sections, with descriptions, counts and the owner's own card", async () => {
    put("MEMORY.md", "# Index\n\nLives in a rainy city.\n- [Secret](private/secret.md)\nLikes pour-over.\n");
    put("coffee.md", topic("Beans and brew ratios"), 3_000_000);
    put("ideas.md", "no frontmatter", 2_000_000);
    put("people/alex.md", person("name: Alex Chen\naliases: Alex\ntimezone: America/Los_Angeles\nimessage: +15555550100\ntelegram: 4242", "This is me."));
    put("people/mika.md", person("name: Mika Tanaka\ntimezone: Asia/Tokio\ntelegram: 99", "## Notes\n- Hiking buddy; no cilantro."));
    put("people/broken.md", "no frontmatter at all");
    put("projects/README.md", topic("Design notes per project"));
    put("projects/a.md", "a", 5_000_000);
    put("projects/deep/b.md", "b");
    put("projects/archive/old.md", "old");
    put("technote/n.md", "n", 1_000_000);
    put("journal/2026-12-13.md", "d1");
    put("journal/2026-12-14.md", "d2");
    put("archive/gone.md", "x");
    put("groups/telegram_-100/notes.md", "group note");
    put("groups/imessage_gone/notes.md", "x");
    put("groups/stray.md", "x");
    put("private/secret.md", "PRIVATE-SECRET");
    put("private/people/hidden.md", person("name: Hidden Person"));
    mkdirSync(join(root, "memory", "drawings"));
    context.groups.set("telegram_-100", { title: "Book club", channel: "telegram", sessionId: "s-1" });

    const o = await view.overview();
    expect(o.missing).toBe(false);
    expect(o.you.core).toMatchObject({ path: "MEMORY.md", hiddenLines: 1, lines: 5, softLines: 200, softBytes: 16 * 1024, descriptionProblem: "missing",
      preview: ["Lives in a rainy city.", "Likes pour-over."] });
    expect(o.you.person).toMatchObject({ path: "people/alex.md", name: "Alex Chen", channels: ["imessage", "telegram"], excerpt: "This is me." });
    expect(o.people.map((p) => p.name)).toEqual(["Mika Tanaka"]);
    expect(o.people[0]).toMatchObject({ timezone: "Asia/Tokio", timezoneInvalid: true, channels: ["telegram"], excerpt: "Hiking buddy; no cilantro." });
    expect(o.topics.map((t) => [t.path, t.description, t.descriptionProblem])).toEqual([["coffee.md", "Beans and brew ratios", undefined], ["ideas.md", undefined, "missing"]]);
    expect(o.folders.map((f) => [f.path, f.description, f.files])).toEqual([["projects", "Design notes per project", 2], ["technote", undefined, 1]]);
    expect(o.journals).toEqual([{ path: "journal", files: 2, latest: "journal/2026-12-14.md", recent: ["journal/2026-12-14.md", "journal/2026-12-13.md"] }]);
    expect(o.groups.find((g) => g.dir === "telegram_-100")).toMatchObject({ title: "Book club", channel: "telegram", sessionId: "s-1", files: 1 });
    expect(o.groups.find((g) => g.dir === "imessage_gone")).toEqual(expect.not.objectContaining({ title: expect.anything() }));
    expect(o.other).toEqual({ files: 2, folders: ["groups", "people"], archived: 2 });
    // Never a handle, never anything private.
    const text = json(o);
    for (const secret of ["+15555550100", "4242", "PRIVATE-SECRET", "private/", "Hidden Person", "secret.md"]) expect(text).not.toContain(secret);
  });

  it("does not follow a link, even one into private/", async () => {
    put("private/notes/secret.md", "PRIVATE-SECRET");
    put("private/people/p.md", person("name: Linked Person"));
    symlinkSync(join(root, "memory", "private", "notes"), join(root, "memory", "linked"));
    symlinkSync(join(root, "memory", "private", "people", "p.md"), join(root, "memory", "people-link.md"));
    const o = await view.overview();
    expect(json(o)).not.toMatch(/linked|Linked Person|people-link/i);
    await expect(view.folder("linked", null)).rejects.toBeInstanceOf(MemoryReadError);
  });

  it("is empty and missing when there is no memory folder", async () => {
    rmSync(join(root, "memory"), { recursive: true });
    expect(await view.overview()).toMatchObject({ missing: true, topics: [], people: [] });
  });

  it("a people file that cannot be parsed falls through to other, a group with no conversation keeps its folder name", async () => {
    put("people/notes.md", "just notes");
    put("groups/imessage_any___abc/x.md", "x");
    const o = await view.overview();
    expect(o.people).toEqual([]);
    expect(o.other.files).toBe(1);
    expect(o.groups).toEqual([expect.objectContaining({ dir: "imessage_any___abc", files: 1 })]);
  });
});

describe("one folder", () => {
  it("lists its own files described, newest first, and its subfolders with counts", async () => {
    put("projects/README.md", topic("Design notes"));
    put("projects/old.md", topic("Old one"), 1_000_000);
    put("projects/new.md", topic("New one"), 9_000_000);
    put("projects/deep/a.md", "a");
    put("projects/deep/b.md", "b");
    const page = await view.folder("projects", null);
    expect(page).toMatchObject({ path: "projects", description: "Design notes", dated: false, truncated: false });
    expect(page.files.map((f) => [f.path, f.description])).toEqual([["projects/README.md", "Design notes"], ["projects/new.md", "New one"], ["projects/old.md", "Old one"]]);
    expect(page.folders).toEqual([expect.objectContaining({ path: "projects/deep", files: 2 })]);
    expect(page.nextCursor).toBeUndefined();
  });

  it("sorts a dated folder by date, newest first, and pages", async () => {
    for (let day = 1; day <= 28; day++) for (const month of ["01", "02", "03", "04"]) put(`diary/2026-${month}-${String(day).padStart(2, "0")}.md`, "x");
    const first = await view.folder("diary", null);
    expect(first.dated).toBe(true);
    expect(first.files[0].path).toBe("diary/2026-04-28.md");
    expect(first.files).toHaveLength(100);
    expect(first.nextCursor).toBe("100");
    const second = await view.folder("diary", first.nextCursor!);
    expect(second.files).toHaveLength(12);
    expect(second.files.at(-1)!.path).toBe("diary/2026-01-01.md");
    expect(second.nextCursor).toBeUndefined();
  });

  it.each(["private", "Private", "private/people", "PRIVATE/notes"])("reads %s as not found", async (path) => {
    put("private/people/p.md", person("name: P"));
    put("private/notes/n.md", "n");
    await expect(view.folder(path, null)).rejects.toMatchObject({ code: "not_found" });
  });

  it.each([["", null], ["../x", null], ["/etc", null], ["projects", "abc"], ["projects", "-1"]] as const)("refuses %s with cursor %s", async (path, cursor) => {
    put("projects/a.md", "a");
    await expect(view.folder(path, cursor)).rejects.toMatchObject({ code: "invalid_path" });
  });

  it("a folder that is not there is not found", async () => {
    await expect(view.folder("nope", null)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("one file", () => {
  it("says where the page files it, its description, and a people record's card", async () => {
    put("coffee.md", topic("Beans"));
    put("people/alex.md", person("name: Alex Chen\nimessage: +15555550100"));
    put("people/mika.md", person("name: Mika\ntelegram: 99"));
    expect(await view.file("coffee.md")).toMatchObject({ category: "topic", description: "Beans" });
    const owner = await view.file("people/alex.md");
    expect(owner).toMatchObject({ category: "you", person: { name: "Alex Chen", channels: ["imessage"] } });
    expect(await view.file("people/mika.md")).toMatchObject({ category: "person", person: { name: "Mika" } });
    await expect(view.file("private/x.md")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("through WebData", () => {
  it("names a group folder by the title of the conversation that saves there", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
    const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    store.touchSession("telegram:-1001");
    store.setChatTitle("telegram:-1001", "Hiking crew");
    put(`${groupMemoryDir("telegram:-1001")}/notes.md`, "x");
    const data = new WebData({ sessionsDir, sdkSessionsDir, owner: { name: "owner", telegram: ["1"], imessage: [] }, workspaceDir: root });
    const o = await data.memoryView!.overview();
    expect(o.groups).toEqual([expect.objectContaining({ title: "Hiking crew", channel: "telegram", files: 1 })]);
    expect(o.groups[0].sessionId).toMatch(/\S/);
  });
});

describe("bounded reads", () => {
  it("describes a topic past the file size the reader serves whole, from its head", async () => {
    put("big.md", topic("Big one", "x".repeat(300 * 1024)));
    const o = await view.overview();
    expect(o.topics).toEqual([expect.objectContaining({ path: "big.md", description: "Big one", bytes: expect.any(Number) })]);
    expect(o.topics[0].bytes).toBeGreaterThan(300 * 1024);
    await expect(view.file("big.md")).rejects.toMatchObject({ code: "limit" });
  });
});
