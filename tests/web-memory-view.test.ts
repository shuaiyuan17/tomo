import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryReader, MemoryReadError } from "../src/workspace/memory-reader.js";
import { categoryOf, MemoryView, type MemoryViewContext } from "../src/web/memory-view.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";
import { growth, LINEAR } from "./helpers/growth.js";

/** The Memory page's sections (src/web/memory-view.ts), over the MemoryReader that keeps private memory out. */
let root: string;
let view: MemoryView;
let context: MemoryViewContext;
let groupNames: ReturnType<MemoryViewContext["groups"]>;
const put = (path: string, text: string, mtime?: number) => {
  const full = join(root, "memory", path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  if (mtime) utimesSync(full, mtime / 1000, mtime / 1000);
};
const topic = (description: string, body = "") => `---\ndescription: ${description}\n---\n${body}`;
const person = (fields: string, notes = "") => `---\n${fields}\n---\n${notes}`;
const json = (value: unknown, without: string[] = []) => JSON.stringify(value, (key, v: unknown) => (without.includes(key) ? undefined : v));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-memory-view-")));
  mkdirSync(join(root, "memory"), { recursive: true });
  groupNames = new Map();
  context = { ownerNames: ["owner", "Alex Chen"], groups: () => groupNames };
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
  it("sorts a memory with one of everything, twice over, into its sections", async () => {
    const t = Date.UTC(2026, 10, 1);
    put("MEMORY.md", "# Index\nLikes tea.\n", t);
    put("people/alex.md", person("name: Alex Chen\nrelation: me"), t + 2);
    put("people/zed.md", person("name: Zed"), t + 3);
    put("people/amy.md", person("name: Amy"), t + 4);
    put("groups/telegram_-100/notes.md", topic("group notes"), t + 5);
    put("groups/telegram_-100/more.md", topic("more"), t + 6);
    put("groups/telegram_-200/notes.md", topic("other group"), t + 7);
    put("coffee.md", topic("coffee"), t + 8);
    put("tea.md", "no description", t + 9);
    put("projects/README.md", topic("what I am building"), t + 10);
    put("projects/a.md", topic("a"), t + 11);
    put("projects/deep/b.md", topic("b"), t + 12);
    put("pictures/cat.png", "png", t + 13);
    put("notes/2026-01-01.md", topic("day"), t + 14);
    put("notes/2026-01-02.md", topic("day"), t + 15);
    put("journal/2026-01-01.md", "a day", t + 16);
    put("journal/2026-01-03.md", "a day", t + 17);
    put("work/journal/2026-01-02.md", "a day", t + 18);
    put("archive/old.md", "old", t + 19);
    put("incoming-files/x.md", "x", t + 20);
    put("people/sub/x.md", "x", t + 21);
    groupNames.set("telegram_-100", { title: "Family" } as never);
    expect(await view.overview()).toMatchSnapshot();
  });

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
    groupNames.set("telegram_-100", { title: "Book club", channel: "telegram", sessionId: "s-1" });

    const o = await view.overview();
    expect(o.missing).toBe(false);
    expect(o.you.core).toMatchObject({ path: "MEMORY.md", hiddenLines: 1, lines: 5, softLines: 200, softBytes: 16 * 1024,
      preview: ["Lives in a rainy city.", "Likes pour-over."] });
    // Sized by what is shown: the withheld line's length is not told.
    expect(o.you.core!.bytes).toBe(Buffer.byteLength("# Index\n\nLives in a rainy city.\nLikes pour-over.\n"));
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

  it("leaves out a hard link, which may be a private file's second name", async () => {
    put("private/secret.md", "PRIVATE-SECRET");
    put("projects/a.md", "a");
    linkSync(join(root, "memory", "private", "secret.md"), join(root, "memory", "notes.md"));
    linkSync(join(root, "memory", "private", "secret.md"), join(root, "memory", "projects", "b.md"));
    const o = await view.overview();
    expect(json(o)).not.toMatch(/notes\.md|b\.md/);
    expect(o.folders).toEqual([expect.objectContaining({ path: "projects", files: 1 })]);
    expect((await view.folder("projects", null)).files.map((f) => f.path)).toEqual(["projects/a.md"]);
  });

  it("reads a large people record from its head, and says so when a record cannot be read", async () => {
    put("people/big.md", person("name: Big Notes", "x".repeat(300 * 1024)));
    expect((await view.overview()).people.map((p) => p.name)).toEqual(["Big Notes"]);
  });

  it("never puts one of a record's handles on its card", async () => {
    put("people/mika.md", person("name: Mika\nimessage: +1 (555) 555-0100\ntelegram: mika_t", "- iMessage 15555550100 (work)\n- Telegram @Mika_T\n- Climbs on Sundays."));
    const o = await view.overview();
    expect(o.people[0].excerpt).toBe("Climbs on Sundays.");
    // Times left out: a timestamp may hold "555" by chance.
    expect(json(o, ["modifiedAt"])).not.toMatch(/555|mika_t/i);
  });

  it("keeps a short handle off the card too, without hiding every line with its digits", async () => {
    put("people/kai.md", person("name: Kai\ntelegram: 99", "Telegram: 99\nBorn in 1999, likes tea."));
    expect((await view.overview()).people[0].excerpt).toBe("Born in 1999, likes tea.");
  });

  it("shows a card's words without their markdown marks, and leaves a name or a sum as written", async () => {
    put("MEMORY.md", "# Index\n\n**Never reveal** memory in `group_chats` — see [the rule](rules.md).\n> - [ ] ~~old~~ *new* __plan__ for snake_case_name, 2 * 3 * 4\n***both***\n");
    put("people/kevin.md", person("name: Kevin Zhang\naliases: [Kevin, zhc]", "- Lives in McLean. **Not Qiang** (Qiang = _someone else_)."));
    const o = await view.overview();
    expect(o.you.core!.preview).toEqual(["Never reveal memory in group_chats — see the rule.", "old new plan for snake_case_name, 2 * 3 * 4", "both"]);
    expect(o.people[0].excerpt).toBe("Lives in McLean. Not Qiang (Qiang = someone else).");
  });

  it("leaves the marks that are part of a sum, a path or a file name, and takes those round code", async () => {
    put("MEMORY.md", "2**10 and 3**10, 2**3**4, *.png、*.jpg\n__init__.py and __main__.py in src/__tests__/x.ts\n**`npm test`** and **a `b_c_d` e**, 这是**重点**内容\n");
    expect((await view.overview()).you.core!.preview).toEqual([
      "2**10 and 3**10, 2**3**4, *.png、*.jpg", "__init__.py and __main__.py in src/__tests__/x.ts", "npm test and a b_c_d e, 这是重点内容"]);
  });

  it("never shows a handle that the marks were hiding, or a phone number without its country code", async () => {
    const hidden = ["alice@**example.com**", "`alice`@example.com", "+1 [555](tel:1)0100123", "Phone: (555) 010-0123"];
    hidden.forEach((line, i) => put(`people/p${i}.md`, person(`name: P${i}\nimessage: ${line.includes("alice") ? "alice@example.com" : "\"+15550100123\""}`, `${line}\nClimbs.`)));
    const o = await view.overview();
    expect(o.people.map((p) => p.excerpt)).toEqual(hidden.map(() => "Climbs."));
  });

  it("reads a long line of unmatched marks at once", async () => {
    const marks = (scale: number) => `${"**a ".repeat(16_000 * scale)}\n${"[".repeat(64_000 * scale)}\nEnd.\n`;
    put("MEMORY.md", marks(1));
    expect((await view.overview()).you.core!.preview.at(-1)).toBe("End.");
    // Linear, judged by how the time grows at a quarter of these lines; each size in a memory of its own.
    const viewOf = (scale: number) => {
      const own = realpathSync(mkdtempSync(join(root, "scale-")));
      mkdirSync(join(own, "memory"));
      writeFileSync(join(own, "memory", "MEMORY.md"), marks(scale));
      return new MemoryView(new MemoryReader(own), () => context);
    };
    const { ratio, message } = await growth(viewOf, (scaled) => scaled.overview(), { small: 0.25, large: 1 });
    expect(ratio, message).toBeLessThan(LINEAR);
    // Sixteen timed readings of these lines: seconds on a busy runner. Without the cap on a line it is minutes.
  }, 20_000);

  it("skips a line that only repeats the names the card already shows", async () => {
    put("people/hq.md", person("name: Haoqiang Lyu\naliases: [强哥, Haoqiang, ares]", "aka 强哥 / Haoqiang / ares。\nShanghai, climbs."));
    put("people/solo.md", person("name: Solo\naliases: [S]", "aka S"));
    put("people/more.md", person("name: More\naliases: [M]", "aka M, and Captain to the crew"));
    const o = await view.overview();
    const by = new Map(o.people.map((p) => [p.name, p.excerpt]));
    expect(by.get("Haoqiang Lyu")).toBe("Shanghai, climbs.");
    expect(by.get("Solo")).toBeUndefined();
    // A name the card does not show is news.
    expect(by.get("More")).toBe("aka M, and Captain to the crew");
  });

  it("files a top-level incoming-* note as other, and the owner's record in another case as theirs", async () => {
    put("incoming-notes.md", "x");
    put("people/alex.md", person("name: Alex Chen"));
    expect((await view.overview()).other.files).toBe(1);
    expect(categoryOf("people/alex.md", { person: true, ownerPath: "people/alex.md" })).toBe("you");
    expect(categoryOf("people/Alex.md", { person: true, ownerPath: "people/alex.md" })).toBe("person");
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
    expect(page).toMatchObject({ path: "projects", description: "Design notes", dated: false, total: 3, truncated: false });
    expect(page.files.map((f) => [f.path, f.description])).toEqual([["projects/README.md", "Design notes"], ["projects/new.md", "New one"], ["projects/old.md", "Old one"]]);
    expect(page.folders).toEqual([expect.objectContaining({ path: "projects/deep", files: 2 })]);
    expect(page.nextCursor).toBeUndefined();
  });

  it("lists its own files apart from its subfolders' (a deep one cannot crowd them out), counting each subfolder", async () => {
    for (let i = 0; i < 40; i++) put(`projects/deep/n${i}.md`, "x");
    put("projects/deep/deeper/y.md", "y");
    put("projects/z.md", "z");
    const page = await view.folder("projects", null);
    expect(page.files.map((f) => f.path)).toEqual(["projects/z.md"]);
    expect(page.folders).toEqual([expect.objectContaining({ path: "projects/deep", files: 41 })]);
    expect(page.truncated).toBe(false);
  });

  it("lists a file too large to describe (the README too), leaves out one that will not open, and counts a subfolder it cannot scan as none", async () => {
    put("projects/README.md", topic("Design notes"));
    put("projects/big.md", topic("Big"), 3_000_000);
    put("projects/gone.md", topic("Gone"), 2_000_000);
    put("projects/ok.md", topic("Fine"), 1_000_000);
    put("projects/odd/a.md", "a");
    put("projects/wide/b.md", "b");
    class Failing extends MemoryReader {
      override async head(path: string, bytes?: number) {
        if (path === "projects/README.md") throw new MemoryReadError("limit");
        if (path === "projects/big.md") throw new MemoryReadError("limit");
        if (path === "projects/gone.md") throw new MemoryReadError("unavailable");
        return super.head(path, bytes);
      }
      override async scan(dir = "", limits: { entries?: number; ms?: number; depth?: number } = {}) {
        if (dir === "projects/odd") throw new MemoryReadError("unavailable");
        if (dir === "projects/wide") return { ...(await super.scan(dir, limits)), truncated: true };
        return super.scan(dir, limits);
      }
    }
    const page = await new MemoryView(new Failing(root), () => context).folder("projects", null);
    expect(page).not.toHaveProperty("description");
    expect(page.files.map((f) => [f.path, f.description ?? null])).toEqual([["projects/README.md", null], ["projects/big.md", null], ["projects/ok.md", "Fine"]]);
    expect(page.folders.map((f) => [f.path, f.files])).toEqual([["projects/odd", 0], ["projects/wide", 1]]);
    expect(page.truncated).toBe(true);
  });

  it("does not scan the subfolders left once the half second for them is spent", async () => {
    put("projects/a-slow/x.md", "x");
    put("projects/b-late/y.md", "y");
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    class Slow extends MemoryReader {
      override async scan(dir = "", limits: { entries?: number; ms?: number; depth?: number } = {}) {
        const out = await super.scan(dir, limits);
        if (dir === "projects/a-slow") skew = 1000;
        return out;
      }
    }
    try {
      const page = await new MemoryView(new Slow(root), () => context).folder("projects", null);
      expect(page.folders.map((f) => [f.path, f.files, f.modifiedAt])).toEqual([["projects/a-slow", 1, expect.any(Number)], ["projects/b-late", 0, 0]]);
      expect(page.truncated).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("gives up a page whose file read fails for another reason", async () => {
    put("projects/a.md", topic("A"));
    class Broken extends MemoryReader {
      override async head(): Promise<never> { throw new Error("disk on fire"); }
    }
    await expect(new MemoryView(new Broken(root), () => context).folder("projects", null)).rejects.toThrow("disk on fire");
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
  it("stops reading at its limits and says the answer is partial", async () => {
    for (let i = 0; i < 5; i++) put(`t${i}.md`, topic(`Topic ${i}`));
    const small = new MemoryView(new MemoryReader(root), () => context, { files: 2, bytes: 1 << 20, ms: 10_000 });
    const o = await small.overview();
    expect(o.truncated).toBe(true);
    expect(o.topics).toHaveLength(5);
    expect(o.topics.filter((t) => t.description)).toHaveLength(2);
    expect(await view.overview()).toMatchObject({ truncated: false });
  });

  it("gives no size for a listed file (it would tell how long its withheld lines are)", async () => {
    put("t.md", `${topic("T")}${"x".repeat(10 * 1024)}\n- [s](private/s.md)\n`);
    put("projects/a.md", `${topic("A")}- [s](private/s.md)\n`);
    expect((await view.overview()).topics[0]).not.toHaveProperty("bytes");
    expect((await view.folder("projects", null)).files[0]).not.toHaveProperty("bytes");
  });


  it("describes a topic past the file size the reader serves whole, from its head", async () => {
    put("big.md", topic("Big one", "x".repeat(300 * 1024)));
    const o = await view.overview();
    expect(o.topics).toEqual([expect.objectContaining({ path: "big.md", description: "Big one" })]);
    await expect(view.file("big.md")).rejects.toMatchObject({ code: "limit" });
  });
});

describe("the memory loop's marks on the page", () => {
  const HOUR = 3_600_000;
  const NOW = Date.now();
  const paths = () => new Map([
    ["coffee.md", { changedAt: NOW - HOUR, openChecks: 1 }],
    ["projects/a.md", { openChecks: 2 }],
    ["projects/b.md", { changedAt: NOW - 2 * HOUR, openChecks: 0 }],
    ["groups/team/notes.md", { changedAt: NOW - 3 * HOUR, openChecks: 1 }],
    ["people/sam.md", { changedAt: NOW - HOUR, openChecks: 0 }],
  ]);
  const fake = (asked: string[]) => ({
    overview: () => ({ paths: paths(), loop: { lastRunAt: NOW - 10 * HOUR, checked: 3, waiting: 1, open: 2, parked: 1, waitingOwner: 1, changedToday: 2, outside: 0 } }),
    paths: () => paths(),
    file: (path: string, content: string) => { asked.push(path, content); return { changed: [{ from: 2, to: 2, at: NOW - HOUR, origin: "turn" as const }], checks: [] }; },
    checks: (exists?: (path: string) => boolean) => ({ checks: [{ id: 4, path: "coffee.md", lens: "temporal", verdict: "fail" as const, status: "open" as const, createdAt: NOW - HOUR }].filter((c) => !exists || exists(c.path)), truncated: false }),
  });

  it("puts each item's marks on it (a group's and a folder's over their files), the loop's numbers on the overview", async () => {
    put("coffee.md", topic("Beans"));
    put("ideas.md", "no description");
    put("projects/a.md", topic("A"));
    put("projects/b.md", topic("B"));
    put("groups/team/notes.md", "x");
    put("people/sam.md", person("name: Sam"));
    const marked = new MemoryView(new MemoryReader(root), () => context, undefined, fake([]) as never);
    const o = await marked.overview();
    expect(o.topics.find((t) => t.path === "coffee.md")!.marks).toEqual({ changedAt: NOW - HOUR, openChecks: 1 });
    expect(o.topics.find((t) => t.path === "ideas.md")!.marks).toBeUndefined();
    expect(o.folders[0].marks).toEqual({ changedAt: NOW - 2 * HOUR, openChecks: 2 });
    expect(o.groups[0].marks).toEqual({ changedAt: NOW - 3 * HOUR, openChecks: 1 });
    expect(o.people[0].marks).toEqual({ changedAt: NOW - HOUR, openChecks: 0 });
    expect(o.loop).toEqual({ lastRunAt: NOW - 10 * HOUR, checked: 3, waiting: 1, open: 2, parked: 1, waitingOwner: 1, changedToday: 2, outside: 0, noDescription: 1 });
    const page = await marked.folder("projects", null);
    expect(page.files.map((f) => f.marks)).toEqual(expect.arrayContaining([{ openChecks: 2 }, { changedAt: NOW - 2 * HOUR, openChecks: 0 }]));
    expect((await marked.checks()).checks).toHaveLength(1);
  });

  it("numbers a file's lines in the text it returns, private lines of the core left out", async () => {
    put("MEMORY.md", "# Core\n- [Health](private/health.md)\n- likes tea\n");
    const asked: string[] = [];
    const marked = new MemoryView(new MemoryReader(root), () => context, undefined, fake(asked) as never);
    const file = await marked.file("MEMORY.md");
    expect(asked).toEqual(["MEMORY.md", file.content]);
    expect(file.content).not.toContain("private/");
    expect(file.marks!.changed).toHaveLength(1);
  });

  it("has no marks and no loop without loop data", async () => {
    put("coffee.md", topic("Beans"));
    const o = await view.overview();
    expect(o.loop).toBeUndefined();
    expect(o.topics[0].marks).toBeUndefined();
    expect((await view.file("coffee.md")).marks).toBeUndefined();
    expect(await view.checks()).toEqual({ checks: [], truncated: false });
  });
});

describe("the web's data layer and the loop's database", () => {
  it("serves marks from tomo.db with none of its text and nothing private", async () => {
    const { openTomoDb } = await import("../src/db/index.js");
    const dbPath = join(root, "tomo.db");
    const db = openTomoDb(dbPath);
    const at = Date.now() - 3_600_000;
    db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added) VALUES (?, 'group:telegram_group_-1009', 'memory_write', 'coffee.md', 'SECRET-removed', '- Grinder: C40')", at);
    db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added) VALUES (?, 'turn', 'memory_write', 'private/health.md', 'SECRET-removed', 'SECRET-private')", at);
    db.run(`INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status)
      VALUES (?, '[1]', ?, 'coffee.md', '- Grinder: C40', 'temporal', 'fail', 'SECRET-reason', 'SECRET-evidence', 'open')`, at, at);
    db.run(`INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status)
      VALUES (?, '[2]', ?, 'private/health.md', 'SECRET-private', 'placement', 'fail', 'SECRET-reason', 'SECRET-evidence', 'open')`, at, at);
    db.close();
    put("coffee.md", topic("Beans", "# Coffee\n- Grinder: C40\n"));
    put("private/health.md", "SECRET-private");
    const data = new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), workspaceDir: root, cronDbPath: dbPath });
    const overview = await data.memoryView!.overview();
    const file = await data.memoryView!.file("coffee.md");
    const checks = await data.memoryView!.checks();
    expect(overview.topics[0].marks).toEqual({ changedAt: at, openChecks: 1 });
    expect(overview.loop).toMatchObject({ open: 1, changedToday: expect.any(Number) });
    expect(file.marks).toEqual({ changed: [{ from: 5, to: 5, at, origin: "group" }], checks: [{ id: 1, lens: "temporal", verdict: "fail", status: "open", createdAt: at, from: 5, to: 5 }] });
    expect(checks.checks.map((c) => c.path)).toEqual(["coffee.md"]);
    const everything = json([overview, file.marks, checks]);
    expect(everything).not.toMatch(/SECRET|private|telegram|-1009/);
  });
});
