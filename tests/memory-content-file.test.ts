import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RuntimeToolResult } from "../src/runtime/types.js";

// memory_write's content_file (where it may read from), and a sub-session's
// writes (projects/ only, write and append only, marked with its id).
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-content-file-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { buildMemoryTools } = await import("../src/mcp/memory-tools.js");
const { MemoryStore, SUBSESSION_OP_REFUSAL } = await import("../src/memory/store.js");
const { contentFileRules, CONTENT_FILE_MAX_BYTES } = await import("../src/memory/content-file.js");
const { memoryVersion } = await import("../src/workspace/memory-index.js");

/** The text of a tool result's first block. */
const textOf = (r: RuntimeToolResult): string => {
  const block = r.content[0];
  if (block?.type !== "text") throw new Error("the result has no text block first");
  return block.text;
};
type Access = Parameters<InstanceType<typeof MemoryStore>["writeFile"]>[0];

const OWNER: Access = { privateBarred: false, canWrite: true, canWriteCore: true, contentFiles: true };
const GROUP: Access = { privateBarred: true, canWrite: true, canWriteCore: false, groupDir: "groups/telegram_-100", contentFiles: true };
const TASK: Access = { privateBarred: false, canWrite: true, canWriteCore: false, contentFiles: true, subsession: "s7" };

let ws: string;
let mem: string;
let tmp: string;
let trees: string;
let home: string;
let tomoHome: string;
let hist: string;
const now = new Date(2026, 10, 29, 12, 0, 0).getTime();

beforeEach(() => {
  const dir = join(ROOT, `c-${Math.random().toString(36).slice(2)}`);
  tomoHome = join(dir, "tomo");
  ws = join(tomoHome, "workspace");
  mem = join(ws, "memory");
  tmp = join(ws, "tmp");
  trees = join(dir, "worktrees");
  home = join(dir, "home");
  hist = join(tomoHome, "data", "memory-history");
  for (const d of [mem, tmp, trees, join(home, ".ssh"), join(ws, "secrets"), join(tomoHome, "data")]) mkdirSync(d, { recursive: true });
});

function store() {
  return new MemoryStore({
    memoryDir: mem,
    historyDir: hist,
    now: () => now,
    contentFileRules: () => contentFileRules({ workspaceDir: ws, tomoHome, extraRoots: [trees], userHome: home }),
  });
}

function tools(access: Access, opts: { subsession?: boolean } = {}) {
  const s = store();
  const list = buildMemoryTools({ store: () => s, access: () => access, ...opts });
  const call = async (name: string, args: Record<string, unknown>) => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    const r = await t.handler(args, {});
    return { text: textOf(r), error: r.isError === true };
  };
  return { names: list.map((t) => t.name), call };
}

const topic = (desc: string, body = "- a fact\n") => `---\ndescription: ${desc}\n---\n${body}`;
const get = (rel: string) => readFileSync(join(mem, rel), "utf8");

describe("memory_write content_file", () => {
  it("writes a file's text, from the workspace's tmp/ and from a configured root", async () => {
    writeFileSync(join(tmp, "a.md"), topic("A.", "- from tmp\n"));
    mkdirSync(join(trees, "repo"), { recursive: true });
    writeFileSync(join(trees, "repo", "b.md"), topic("B.", "- from a worktree\n"));
    const t = tools(OWNER);
    const a = await t.call("memory_write", { path: "a.md", content_file: join(tmp, "a.md"), if_version: "new" });
    expect(a.error, a.text).toBe(false);
    expect(get("a.md")).toBe(topic("A.", "- from tmp\n"));
    expect((await t.call("memory_write", { path: "b.md", content_file: join(trees, "repo", "b.md"), if_version: "new" })).error).toBe(false);
    expect(get("b.md")).toBe(topic("B.", "- from a worktree\n"));
  });

  it("goes through the same checks as content: version, kept old version, description, the core's reminders", async () => {
    writeFileSync(join(mem, "a.md"), topic("A."));
    writeFileSync(join(tmp, "next.md"), topic("A.", "- replaced\n"));
    writeFileSync(join(tmp, "nodesc.md"), "- no frontmatter\n");
    writeFileSync(join(tmp, "core.md"), "## Rules\n- No calls before 9.\n");
    const t = tools(OWNER);
    const stale = await t.call("memory_write", { path: "a.md", content_file: join(tmp, "next.md"), if_version: "000000000000" });
    expect(stale.error).toBe(true);
    expect(stale.text).toContain("changed since you read it");
    const v = memoryVersion(readFileSync(join(mem, "a.md")));
    expect((await t.call("memory_write", { path: "a.md", content_file: join(tmp, "next.md"), if_version: v })).error).toBe(false);
    expect(get("a.md")).toContain("- replaced");
    expect(readdirSync(join(hist, "a.md"))).toHaveLength(1);
    const nodesc = await t.call("memory_write", { path: "n.md", content_file: join(tmp, "nodesc.md"), if_version: "new" });
    expect(nodesc.error).toBe(true);
    expect(nodesc.text).toContain("needs frontmatter");
    const core = await t.call("memory_write", { path: "MEMORY.md", content_file: join(tmp, "core.md"), if_version: "new" });
    expect(core.error).toBe(false);
    expect(core.text).toContain("has no source");
  });

  it("takes exactly one of content and content_file", async () => {
    writeFileSync(join(tmp, "a.md"), topic("A."));
    const t = tools(OWNER);
    for (const args of [{ content: topic("A."), content_file: join(tmp, "a.md") }, {}]) {
      const r = await t.call("memory_write", { path: "a.md", if_version: "new", ...args });
      expect(r.error).toBe(true);
      expect(r.text).toContain("exactly one of content");
    }
  });

  it("refuses a file outside the roots, by its real path", async () => {
    const outside = join(ROOT, `outside-${Math.random().toString(36).slice(2)}.md`);
    writeFileSync(outside, topic("Out."));
    writeFileSync(join(mem, "private-note.md"), topic("P."));
    symlinkSync(outside, join(tmp, "link-out.md"));
    symlinkSync(join(mem, "private-note.md"), join(tmp, "link-mem.md"));
    symlinkSync(ROOT, join(tmp, "dirlink"));
    const t = tools(OWNER);
    for (const file of [outside, join(tmp, "link-out.md"), join(tmp, "link-mem.md"), join(tmp, "dirlink", outside.slice(ROOT.length + 1)), join(tmp, "..", "memory", "private-note.md")]) {
      const r = await t.call("memory_write", { path: "x.md", content_file: file, if_version: "new" });
      expect(r.error, file).toBe(true);
      expect(r.text, file).toContain("content_file can only be read from");
    }
    for (const file of ["tmp/a.md", "~/a.md", ""]) {
      const r = await t.call("memory_write", { path: "x.md", content_file: file, if_version: "new" });
      expect(r.error, file).toBe(true);
      expect(r.text, file).toMatch(/absolute path/);
    }
    expect(existsSync(join(mem, "x.md"))).toBe(false);
  });

  it("refuses credentials, denied places, and what isn't one plain UTF-8 file within the size limit", async () => {
    // A root that reaches into denied places (a misconfigured root over the home folder or Tomo's).
    const s = new MemoryStore({
      memoryDir: mem,
      historyDir: hist,
      contentFileRules: () => contentFileRules({ workspaceDir: ws, tomoHome, extraRoots: [home, tomoHome], userHome: home }),
    });
    const t = buildMemoryTools({ store: () => s, access: () => OWNER });
    const write = async (file: string, path = "x.md") => {
      const r = await t.find((x) => x.name === "memory_write")!.handler({ path, content_file: file, if_version: "new" }, {});
      return { text: textOf(r), error: r.isError === true };
    };
    writeFileSync(join(home, ".ssh", "id_ed25519"), "KEY");
    writeFileSync(join(ws, "secrets", "token.md"), topic("T."));
    writeFileSync(join(tomoHome, "config.json"), "{}");
    writeFileSync(join(tomoHome, "config.json.bak"), "{}");
    mkdirSync(join(tomoHome, "state"), { recursive: true });
    writeFileSync(join(tomoHome, "state", "s.md"), topic("S."));
    writeFileSync(join(tomoHome, "data", "x.md"), topic("D."));
    writeFileSync(join(mem, "m.md"), topic("M."));
    for (const file of [join(home, ".ssh", "id_ed25519"), join(ws, "secrets", "token.md"), join(tomoHome, "config.json"), join(tomoHome, "config.json.bak"), join(tomoHome, "state", "s.md"), join(tomoHome, "data", "x.md"), join(mem, "m.md")]) {
      const r = await write(file);
      expect(r.error, file).toBe(true);
      expect(r.text, file).toMatch(/can't be copied from|credentials or key material/);
    }
    for (const name of [".env", ".env.local", "server.pem", "id_rsa", "credentials.json", "login.keychain-db", "api-key.txt", "private_key.json", "openai_api_key.md", "secrets.yaml", "passwords.md", "token.txt", "key.txt", "signing-key.json"]) {
      writeFileSync(join(tmp, name), "x");
      const r = await write(join(tmp, name));
      expect(r.error, name).toBe(true);
      expect(r.text, name).toContain("credentials or key material");
    }
    mkdirSync(join(tmp, "secrets"));
    writeFileSync(join(tmp, "secrets", "a.md"), topic("A."));
    expect((await write(join(tmp, "secrets", "a.md"))).text).toContain("credentials or key material");
    // A second name: the first may be anywhere.
    writeFileSync(join(tmp, "orig.md"), topic("O."));
    linkSync(join(tmp, "orig.md"), join(tmp, "hard.md"));
    expect((await write(join(tmp, "hard.md"))).text).toContain("more than one name");
    mkdirSync(join(tmp, "folder.md"));
    expect((await write(join(tmp, "folder.md"))).text).toContain("not a plain file");
    writeFileSync(join(tmp, "big.md"), "x".repeat(CONTENT_FILE_MAX_BYTES + 1));
    expect((await write(join(tmp, "big.md"))).text).toContain("over the 256 KB limit");
    writeFileSync(join(tmp, "bin.md"), Buffer.from([0x2d, 0x20, 0xff, 0xfe, 0x0a]));
    expect((await write(join(tmp, "bin.md"))).text).toContain("not UTF-8 text");
    writeFileSync(join(tmp, "nul.md"), "a\0b");
    expect((await write(join(tmp, "nul.md"))).text).toContain("not UTF-8 text");
    expect(existsSync(join(mem, "x.md"))).toBe(false);
    // The workspace inside Tomo's home stays readable through a root over it.
    writeFileSync(join(ws, "tmp", "ok.md"), topic("OK."));
    writeFileSync(join(home, "notes-on-keyboards.md"), topic("K."));
    expect((await write(join(ws, "tmp", "ok.md"))).error).toBe(false);
    expect((await write(join(home, "notes-on-keyboards.md"), "k.md")).error).toBe(false);
  });

  it("refuses Tomo's own files when the workspace is around Tomo's home rather than in it", async () => {
    writeFileSync(join(tomoHome, "config.json.bak"), "{}");
    writeFileSync(join(home, "draft.md"), topic("D."));
    // Workspace = the home folder, Tomo's home inside it, a root over all of it.
    const s = new MemoryStore({
      memoryDir: mem,
      historyDir: hist,
      contentFileRules: () => contentFileRules({ workspaceDir: ROOT, tomoHome, extraRoots: [ROOT], userHome: home }),
    });
    expect(() => s.writeFile(OWNER, "a.md", { file: join(tomoHome, "config.json.bak") }, "new")).toThrow(/can't be copied from/);
    expect(s.writeFile(OWNER, "b.md", { file: join(home, "draft.md") }, "new")).toContain("Saved b.md");
  });

  it("is refused on a turn a group is part of, before the file is opened", async () => {
    writeFileSync(join(tmp, "a.md"), topic("A."));
    const t = tools(GROUP);
    const r = await t.call("memory_write", { path: "groups/telegram_-100/a.md", content_file: join(tmp, "a.md"), if_version: "new" });
    expect(r.error).toBe(true);
    expect(r.text).toContain("content_file is not available on this turn");
    // Even a file that would be refused anyway is refused as content_file, never as the file.
    const r2 = await t.call("memory_write", { path: "groups/telegram_-100/a.md", content_file: join(tmp, "missing.md"), if_version: "new" });
    expect(r2.text).toContain("content_file is not available on this turn");
    // Content passed as text still works there.
    expect((await t.call("memory_write", { path: "groups/telegram_-100/a.md", content: topic("A."), if_version: "new" })).error).toBe(false);
  });

  it("is refused where the turn doesn't say it may (contentFiles unset), and when the store has no rules", async () => {
    writeFileSync(join(tmp, "a.md"), topic("A."));
    const r = await tools({ privateBarred: false, canWrite: true, canWriteCore: true }).call("memory_write", { path: "a.md", content_file: join(tmp, "a.md"), if_version: "new" });
    expect(r.text).toContain("content_file is not available");
    const bare = new MemoryStore({ memoryDir: mem, historyDir: hist });
    expect(() => bare.writeFile(OWNER, "a.md", { file: join(tmp, "a.md") }, "new")).toThrow(/content_file is not available/);
  });
});

describe("a sub-session's writes", () => {
  it("has the reading tools plus write and append, and says where it writes", () => {
    const t = tools(TASK, { subsession: true });
    expect(t.names).toEqual(["memory_list", "memory_read", "memory_search", "memory_write", "memory_append"]);
  });

  it("writes under projects/ only, never MEMORY.md, private/, the top level or another folder", async () => {
    const t = tools(TASK, { subsession: true });
    expect((await t.call("memory_write", { path: "projects/a.md", content: topic("A."), if_version: "new" })).error).toBe(false);
    expect((await t.call("memory_write", { path: "projects/deep/b.md", content: topic("B."), if_version: "new" })).error).toBe(false);
    for (const path of ["MEMORY.md", "private/MEMORY.md", "a.md", "private/projects/a.md", "work/a.md", "Projects/a.md", "groups/telegram_-100/a.md"]) {
      const w = await t.call("memory_write", { path, content: topic("X."), if_version: "new" });
      expect(w.error, path).toBe(true);
      const a = await t.call("memory_append", { path, content: "- x", create: true });
      expect(a.error, path).toBe(true);
    }
    expect(readdirSync(mem).sort()).toEqual(["projects"]);
  });

  it("follows no link out of projects/", async () => {
    mkdirSync(join(mem, "private"), { recursive: true });
    mkdirSync(join(mem, "projects"), { recursive: true });
    symlinkSync(join(mem, "private"), join(mem, "projects", "p"));
    const r = await tools(TASK, { subsession: true }).call("memory_write", { path: "projects/p/a.md", content: topic("A."), if_version: "new" });
    expect(r.error).toBe(true);
    expect(existsSync(join(mem, "private", "a.md"))).toBe(false);
  });

  it("marks what it writes with its id and the date: under the frontmatter, once; above what it appends", async () => {
    const t = tools(TASK, { subsession: true });
    const mark = "<!-- written by sub-session s7, 2026-11-29 -->";
    await t.call("memory_write", { path: "projects/a.md", content: topic("A.", "- one\n"), if_version: "new" });
    expect(get("projects/a.md")).toBe(`---\ndescription: A.\n---\n${mark}\n- one\n`);
    // Rewritten from what it read: the mark is not added twice.
    const v = memoryVersion(readFileSync(join(mem, "projects/a.md")));
    await t.call("memory_write", { path: "projects/a.md", content: `${get("projects/a.md")}- two\n`, if_version: v });
    expect(get("projects/a.md")).toBe(`---\ndescription: A.\n---\n${mark}\n- one\n- two\n`);
    await t.call("memory_append", { path: "projects/a.md", content: "- three" });
    expect(get("projects/a.md")).toBe(`---\ndescription: A.\n---\n${mark}\n- one\n- two\n${mark}\n- three\n`);
    // The listing still reads the description.
    expect((await t.call("memory_list", { prefix: "projects/" })).text).toContain("projects/a.md — A.");
    // The main conversation finds it by the id.
    expect((await tools(OWNER).call("memory_search", { query: "sub-session s7" })).text).toContain("projects/a.md:4:");
  });

  it("puts the mark under frontmatter the description parser accepts: a BOM, spaces, CRLF", async () => {
    const t = tools(TASK, { subsession: true });
    const mark = "<!-- written by sub-session s7, 2026-11-29 -->";
    for (const [name, content] of [["bom", "\uFEFF---\ndescription: B.\n---\n- x\n"], ["spaces", "--- \ndescription: S.\n ---\n- x\n"], ["crlf", "---\r\ndescription: C.\r\n---\r\n- x\r\n"], ["closed-at-end", "---\ndescription: E.\n---"]] as const) {
      const r = await t.call("memory_write", { path: `projects/${name}.md`, content, if_version: "new" });
      expect(r.error, `${name}: ${r.text}`).toBe(false);
      const lines = get(`projects/${name}.md`).split("\n").map((l) => l.replace(/\r$/, ""));
      const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
      expect(lines[close + 1], name).toBe(mark);
    }
    expect((await t.call("memory_list", { prefix: "projects/" })).text).toContain("projects/bom.md — B.");
    // A journal created by memory_append keeps its frontmatter first too.
    expect((await t.call("memory_append", { path: "projects/journal/n.md", content: "---\ndescription: Notes.\n---\n- first", create: true })).error).toBe(false);
    expect(get("projects/journal/n.md")).toBe(`---\ndescription: Notes.\n---\n${mark}\n- first\n`);
    writeFileSync(join(mem, "projects", "journal", "empty.md"), "");
    await t.call("memory_append", { path: "projects/journal/empty.md", content: "---\ndescription: E.\n---\n- first" });
    expect(get("projects/journal/empty.md")).toBe(`---\ndescription: E.\n---\n${mark}\n- first\n`);
  });

  it("can't edit in place, move or delete, even through the store", () => {
    writeFileSync(join(mem, "x.md"), topic("X."));
    mkdirSync(join(mem, "projects"));
    writeFileSync(join(mem, "projects", "y.md"), topic("Y."));
    const s = store();
    expect(() => s.strReplace(TASK, "projects/y.md", "a fact", "b fact")).toThrow(SUBSESSION_OP_REFUSAL);
    expect(() => s.move(TASK, "projects/y.md", "projects/z.md")).toThrow(SUBSESSION_OP_REFUSAL);
    expect(() => s.delete(TASK, "projects/y.md", memoryVersion(readFileSync(join(mem, "projects", "y.md"))))).toThrow(SUBSESSION_OP_REFUSAL);
    expect(get("projects/y.md")).toBe(topic("Y."));
  });

  it("is told a new file is shared, and to say so in its report rather than move it", async () => {
    const r = await tools(TASK, { subsession: true }).call("memory_write", { path: "projects/a.md", content: topic("A."), if_version: "new" });
    expect(r.text).toContain("is shared: group chats can read it");
    expect(r.text).toContain("task_finish report");
  });

  it("reads its content from a file like the owner's turns", async () => {
    writeFileSync(join(tmp, "memo.md"), topic("Memo.", "- long memo\n"));
    const r = await tools(TASK, { subsession: true }).call("memory_write", { path: "projects/memo.md", content_file: join(tmp, "memo.md"), if_version: "new" });
    expect(r.error, r.text).toBe(false);
    expect(get("projects/memo.md")).toContain("- long memo");
  });
});

describe("readContentFile: what each path gets", () => {
  it("answers each path with its text or its refusal", async () => {
    const { readContentFile } = await import("../src/memory/content-file.js");
    const rules = contentFileRules({ workspaceDir: ws, tomoHome, extraRoots: [trees, join(home, "gone")], userHome: home });
    const put = (path: string, data: string | Buffer) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data); return path; };
    put(join(tmp, "ok.md"), "fine\n");
    put(join(mem, "inside.md"), "memory\n");
    put(join(ws, "secrets", "s.md"), "secret\n");
    put(join(tomoHome, "data", "d.md"), "data\n");
    put(join(trees, "repo", ".env"), "A=1\n");
    put(join(trees, "repo", "api-key.txt"), "k\n");
    put(join(trees, "repo", ".git", "notes.md"), "g\n");
    put(join(trees, "big.md"), "x".repeat(CONTENT_FILE_MAX_BYTES + 1));
    put(join(trees, "latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    put(join(trees, "nul.md"), "a\0b");
    put(join(trees, "linked.md"), "two names\n");
    linkSync(join(trees, "linked.md"), join(trees, "second.md"));
    put(join(home, "elsewhere.md"), "outside\n");
    symlinkSync(join(home, "elsewhere.md"), join(tmp, "out-link.md"));
    symlinkSync(join(tmp, "ok.md"), join(trees, "in-link.md"));
    mkdirSync(join(trees, "folder"), { recursive: true });
    put(join(tomoHome, "stray.md"), "stray\n");
    put(join(ws, "notes", "n.md"), "workspace\n");
    // A NUL is written as \0, so the snapshot stays a text file.
    const scrub = (text: string) => text.split(join(tomoHome, "..")).join("<dir>").split(ROOT).join("<root>").replaceAll("\0", "\\0");
    const paths: unknown[] = [
      42, "  ", "draft.md", `${tmp}/a\0.md`, join(tmp, "missing.md"), ` ${join(tmp, "ok.md")} `, join(trees, "in-link.md"),
      join(tmp, "out-link.md"), tmp, join(mem, "inside.md"), join(ws, "secrets", "s.md"), join(tomoHome, "data", "d.md"),
      join(trees, "repo", ".env"), join(trees, "repo", "api-key.txt"), join(trees, "repo", ".git", "notes.md"), join(trees, "folder"),
      join(trees, "linked.md"), join(trees, "big.md"), join(trees, "latin1.md"), join(trees, "nul.md"),
    ];
    const wide = contentFileRules({ workspaceDir: ws, tomoHome, extraRoots: [tomoHome, home], userHome: home });
    paths.push(join(tomoHome, "stray.md"), join(ws, "notes", "n.md"), join(home, ".ssh", "config"));
    put(join(home, ".ssh", "config"), "Host x\n");
    const answers = [rules, wide].flatMap((r) => paths.map((p) => {
      try { return `${scrub(String(p))} → ${JSON.stringify(readContentFile(p, r))}`; } catch (e) { return `${scrub(String(p))} → ${scrub((e as Error).message)}`; }
    }));
    const homeGone = contentFileRules({ workspaceDir: join(ROOT, "no-ws"), tomoHome: join(ROOT, "no-home"), extraRoots: [tmp], userHome: home });
    answers.push(scrub(readContentFile(join(tmp, "ok.md"), homeGone)));
    expect(answers).toMatchSnapshot();
  });

  // Root reads a file whatever its mode.
  it.skipIf(process.getuid?.() === 0)("says why a file it may not open was refused", async () => {
    const { readContentFile } = await import("../src/memory/content-file.js");
    const { chmodSync } = await import("node:fs");
    const locked = join(trees, "locked.md");
    writeFileSync(locked, "locked\n");
    chmodSync(locked, 0o000);
    try {
      expect(() => readContentFile(locked, contentFileRules({ workspaceDir: ws, tomoHome, extraRoots: [trees], userHome: home })))
        .toThrow(`content_file ${locked} can't be opened (EACCES).`);
    } finally { chmodSync(locked, 0o600); }
  });
});
