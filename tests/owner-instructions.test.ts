import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forgetOwnerInstructions, importTokens, isOwnerInstructionPath, MAX_ENTRIES, MAX_FOLDERS, MAX_NAMES, MAX_READ_FILES, MEMO_MS, onOwnerInstructionsUntellable, ownerInstructions, ownerInstructionsNow, ownerInstructionsWalked, ownerInstructionWriteRefusal, type OwnerInstructions } from "../src/agent/owner-instructions.js";
import { IMPORT_WRAPPERS, INSIDE_A_WORD } from "./helpers/markdown-imports.js";
import { groupToolsNotice } from "../src/agent/group-tools-notice.js";

// What the CLI reads into an owner's session as instructions: the instruction
// files and what they import with `@`, found on disk (docs/cli-contract.md,
// finding 2). What the real CLI loads is probed in tests/cli-probe-loads.test.ts.

let root: string;
let ws: string;
let home: string;
/** What the walk finds above the test's own folder (a temp dir inside a checkout has a CLAUDE.md up there): not the test's to assert. */
let above: OwnerInstructions;
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

beforeEach(() => {
  forgetOwnerInstructions();
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-owner-instructions-")));
  ws = join(root, "tomo", "workspace");
  home = join(root, "home");
  mkdirSync(ws, { recursive: true });
  above = ownerInstructions(ws, home);
  forgetOwnerInstructions();
});
afterEach(() => {
  chmodSync(root, 0o755);
  execFileSync("/bin/chmod", ["-R", "u+rwx", root]);
  rmSync(root, { recursive: true, force: true });
});

/** What the test put there: a set less what lies above its temp dir. */
const mine = <T extends OwnerInstructions>(set: T): T => ({ ...set,
  files: set.files.filter((p) => !above.files.includes(p)),
  imports: set.imports.filter((p) => !above.imports.includes(p)),
  importedDirs: set.importedDirs.filter((p) => !above.importedDirs.includes(p)) });
const found = () => mine(ownerInstructions(ws, home));
const now = (at?: number) => mine(ownerInstructionsNow(ws, home, at));
const imports = () => found().imports.map((p) => p.startsWith(`${ws}/`) ? p.slice(ws.length + 1) : p).sort();

describe("importTokens", () => {
  it.each(IMPORT_WRAPPERS)("finds x.md in %s", (text) => {
    expect(importTokens(text)).toContain("x.md");
  });

  it.each(INSIDE_A_WORD)("finds nothing in %s", (text) => {
    expect(importTokens(text)).toEqual([]);
  });

  it("keeps an @ after a letter that may follow a link Markdown makes of an address, or a word too long to look through", () => {
    expect(importTokens("a@b.com@x.md")).toEqual(["x.md"]);
    expect(importTokens(`${"a".repeat(300)}@x.md`)).toContain("x.md");
  });

  it("keeps a token whole too, an escaped space in it, and drops what names nothing", () => {
    expect(importTokens("@b/c.txt and @e\\ f.md")).toEqual(expect.arrayContaining(["b/c.txt", "e f.md"]));
    expect(importTokens("@ alone, @~ and @# and @@")).toEqual([]);
  });
});

describe("ownerInstructions", () => {
  it("the workspace's CLAUDE.md, its .claude folder and rules, and what each imports, relative to the importing file", () => {
    put(join(ws, "CLAUDE.md"), "@a.md\n");
    put(join(ws, ".claude", "CLAUDE.md"), "@../b.md\n");
    put(join(ws, ".claude", "rules", "deep", "r.md"), "@../../../c.md\n");
    put(join(ws, "CLAUDE.local.md"), "@d.md\n");
    expect(found().files.map((p) => p.slice(ws.length + 1)).sort()).toEqual([".claude/CLAUDE.md", ".claude/rules/deep/r.md", "CLAUDE.local.md", "CLAUDE.md"]);
    expect(imports()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
  });

  it("transitively, deeper than the CLI goes, there yet or not", () => {
    put(join(ws, "CLAUDE.md"), "@n/1.md\n@later/missing.md\n");
    for (let i = 1; i <= 7; i++) put(join(ws, "n", `${i}.md`), `@${i + 1}.md\n`);
    expect(imports()).toEqual(["later/missing.md", ...Array.from({ length: 8 }, (_, i) => `n/${i + 1}.md`)]);
  });

  it("an instruction file in any folder below, the folders above, and ~ as the owner's home; a token outside the workspace too", () => {
    put(join(ws, "proj", "deep", "CLAUDE.md"), "@notes.md\n");
    put(join(ws, "proj", ".claude", "CLAUDE.md"), "@../p.md\n");
    put(join(root, "tomo", "CLAUDE.md"), "@above.md\n@/elsewhere/abs.md\n@~/in-home.md\n");
    expect(imports()).toEqual(["/elsewhere/abs.md", join(home, "in-home.md"), join(root, "tomo", "above.md"), "proj/deep/notes.md", "proj/p.md"].sort());
  });

  it("not node_modules, .git, or a folder reached through a link", () => {
    put(join(ws, "node_modules", "pkg", "CLAUDE.md"), "@x.md\n");
    put(join(ws, ".git", "CLAUDE.md"), "@y.md\n");
    put(join(root, "out", "CLAUDE.md"), "@z.md\n");
    symlinkSync(join(root, "out"), join(ws, "linked"));
    expect(found()).toEqual({ files: [], imports: [], importedDirs: [] });
  });

  it("a folder imported is kept apart; the workspace or a folder above it is never a target", () => {
    mkdirSync(join(ws, "docs"));
    put(join(ws, "CLAUDE.md"), "@docs\n@.\n@./\n@..\n@/\n@~/../..\n");
    expect(found()).toMatchObject({ imports: [], importedDirs: [join(ws, "docs")] });
  });

  it("an import through a link is matched where it leads, and an instruction file that is a link counts", () => {
    put(join(root, "out", "t.md"), "x\n");
    symlinkSync(join(root, "out", "t.md"), join(ws, "link.md"));
    put(join(root, "out", "real-claude.md"), "@link.md\n");
    symlinkSync(join(root, "out", "real-claude.md"), join(ws, "CLAUDE.md"));
    const f = found();
    expect(f.files).toEqual([join(ws, "CLAUDE.md")]);
    expect(isOwnerInstructionPath(join(root, "out", "t.md"), f)).toBe(true);
    expect(isOwnerInstructionPath(join(ws, "LINK.md"), f)).toBe(true);
    expect(isOwnerInstructionPath(join(ws, "other.md"), f)).toBe(false);
  });

  it("what cannot be read here, the CLI cannot read either: nothing, not a failure", () => {
    put(join(ws, "CLAUDE.md"), "@shut/a.md\n");
    put(join(ws, "shut", "a.md"), "@b.md\n");
    chmodSync(join(ws, "shut", "a.md"), 0o000);
    put(join(ws, "closed", "CLAUDE.md"), "@c.md\n");
    chmodSync(join(ws, "closed"), 0o000);
    expect(found()).toEqual({ files: [join(ws, "CLAUDE.md")], imports: [join(ws, "shut", "a.md")], importedDirs: [] });
  });

  it("a folder that cannot be listed but can be searched is still looked in", () => {
    put(join(ws, "searchable", "CLAUDE.md"), "@s.md\n");
    chmodSync(join(ws, "searchable"), 0o100);
    expect(imports()).toEqual(["searchable/s.md"]);
  });

  it("a FIFO where an import is does not hang it", () => {
    put(join(ws, "CLAUDE.md"), "@pipe\n");
    execFileSync("/usr/bin/mkfifo", [join(ws, "pipe")]);
    expect(imports()).toEqual(["pipe"]);
  });

  it("too many files to read: untellable, and a write refused; names of files not there are not read, and do not count", () => {
    const names = Array.from({ length: MAX_READ_FILES }, (_, i) => `@m/${i}.md`);
    put(join(ws, "CLAUDE.md"), names.join("\n"));
    expect(found().unresolvable).toBeUndefined();
    expect(found().imports).toHaveLength(MAX_READ_FILES);
    mkdirSync(join(ws, "m"));
    // With the CLAUDE.md itself, one more than may be read.
    for (let i = 0; i < MAX_READ_FILES; i++) writeFileSync(join(ws, "m", `${i}.md`), "x\n");
    expect(found().unresolvable).toContain(`more than ${MAX_READ_FILES} files to read`);
    expect(found().cause).toMatchObject({ kind: "readFiles", limit: MAX_READ_FILES });
    expect(ownerInstructionWriteRefusal(join(ws, "unrelated.md"), ws, home)).toContain("cannot be told");
  }, 60_000);

  it("ownerInstructionWriteRefusal: an instruction file or an import, in any case; not another file", () => {
    put(join(ws, "CLAUDE.md"), "@memory/groups/g/notes.md\n");
    expect(ownerInstructionWriteRefusal(join(ws, "memory", "groups", "g", "NOTES.md"), ws, home)).toContain("imports it with @");
    expect(ownerInstructionWriteRefusal(join(ws, "claude.md"), ws, home)).toContain("imports it with @");
    expect(ownerInstructionWriteRefusal(join(ws, "memory", "groups", "g", "other.md"), ws, home)).toBeNull();
  });
  it("a linked instruction or imported file imports from where it really lies, and from the link's folder too", () => {
    put(join(ws, "shared", "real.md"), "@rel.md\n@n/next.md\n");
    symlinkSync(join(ws, "shared", "real.md"), join(ws, "CLAUDE.md"));
    put(join(ws, "other", "next-real.md"), "@deeper.md\n");
    mkdirSync(join(ws, "shared", "n"));
    symlinkSync(join(ws, "other", "next-real.md"), join(ws, "shared", "n", "next.md"));
    expect(imports()).toEqual(["n/next.md", "other/deeper.md", "rel.md", "shared/n/deeper.md", "shared/n/next.md", "shared/rel.md"]);
  });

  it("a token no path can be is dropped: the CLI cannot open it, and the shell's deny could not name it", () => {
    put(join(ws, "CLAUDE.md"), `@${"a".repeat(300)}.md\n@${"b/".repeat(600)}x.md\n@ok.md\n`);
    expect(imports()).toEqual(["ok.md"]);
  });

  it("not the folders tools fill in bulk", () => {
    for (const dir of [".venv", "venv", "__pycache__", ".tox", ".mypy_cache", "lib/site-packages"]) put(join(ws, dir, "pkg", "CLAUDE.md"), "@x.md\n");
    put(join(ws, "proj", "CLAUDE.md"), "@kept.md\n");
    expect(imports()).toEqual(["proj/kept.md"]);
  });

  it("more folders than one walk may read: walked in the background, untellable only until the first such walk ends, and the owner is not told", async () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause) => { heard.push(cause); return true; });
    put(join(ws, "CLAUDE.md"), "@a.md\n");
    for (let i = 0; i < MAX_FOLDERS - 50; i++) mkdirSync(join(ws, "flood", String(i)), { recursive: true });
    expect(found().unresolvable).toBeUndefined();
    for (let i = MAX_FOLDERS - 50; i < MAX_FOLDERS + 10; i++) mkdirSync(join(ws, "flood", String(i)));
    expect(found().cause).toEqual({ kind: "walking" });
    expect(now().unresolvable).toContain(`more than ${MAX_FOLDERS} folders`);
    await ownerInstructionsWalked();
    expect(now()).toMatchObject({ imports: [join(ws, "a.md")] });
    expect(now().unresolvable).toBeUndefined();
    expect(heard).toEqual([]);
  }, 60_000);

  it("a folder of more files than one walk may read: the synchronous walk stops there, and the background one finishes", async () => {
    put(join(ws, "CLAUDE.md"), "@a.md\n");
    mkdirSync(join(ws, "dump"));
    try {
      for (let i = 0; i < MAX_ENTRIES - 100; i++) writeFileSync(join(ws, "dump", String(i)), "");
      expect(found().cause).toBeUndefined();
      for (let i = MAX_ENTRIES - 100; i <= MAX_ENTRIES; i++) writeFileSync(join(ws, "dump", String(i)), "");
      expect(found().cause).toEqual({ kind: "walking" });
      ownerInstructionsNow(ws, home);
      await ownerInstructionsWalked();
      expect(now()).toMatchObject({ imports: [join(ws, "a.md")] });
    } finally {
      // Removed inside this test's own limit: left to afterEach, removing 50,000 files outlasted the 10 s a hook has on a loaded machine.
      rmSync(join(ws, "dump"), { recursive: true, force: true });
    }
  }, 120_000);

  it("a notice that could not be sent is tried again at the next walk that finds the same cause", async () => {
    const sent: boolean[] = [];
    onOwnerInstructionsUntellable(async () => { sent.push(sent.length > 0); return sent.length > 1; });
    put(join(ws, "CLAUDE.md"), Array.from({ length: MAX_NAMES + 1 }, (_, i) => `@m/${i}.md`).join("\n"));
    ownerInstructionsNow(ws, home, 1_000);
    await new Promise((r) => setTimeout(r, 0));
    ownerInstructionsNow(ws, home, 1_000 + MEMO_MS);
    await new Promise((r) => setTimeout(r, 0));
    ownerInstructionsNow(ws, home, 1_000 + 2 * MEMO_MS);
    expect(sent).toHaveLength(2);
  });

  it("an untellable set is told once per cause, in words naming the limit and the way back", () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause, at) => { heard.push([cause, at]); return true; });
    // Two folders of clones, one with most of the names, and one file apart.
    const names = (from: number, count: number) => Array.from({ length: count }, (_, i) => `@m/${from + i}`).join("\n");
    for (let i = 0; i < 100; i++) put(join(ws, "tmp", "clones", `r${i}`, "CLAUDE.md"), names(0, 170));
    for (let i = 0; i < 10; i++) put(join(ws, "old", `r${i}`, "CLAUDE.md"), names(0, 300));
    put(join(ws, "CLAUDE.md"), "@one.md\n");
    const cause = { kind: "names", limit: MAX_NAMES, files: 111, names: 20_001, largest: [{ path: join(ws, "tmp", "clones"), count: 17_000 }, { path: join(ws, "old"), count: 3000 }] } as const;
    for (let i = 0; i < 3; i++) expect(now(1_000 + i * MEMO_MS)).toMatchObject({ cause: { kind: "names", limit: MAX_NAMES, largest: cause.largest } });
    expect(heard).toEqual([[expect.objectContaining({ kind: "names" }), ws]]);
    expect(now(1_000).unresolvable).toContain(`most of them in ${join(ws, "tmp", "clones")}`);
    const notice = groupToolsNotice({ ...cause, largest: [...cause.largest] }, ws);
    for (const part of ["more than 20,000", "20,001 in 111 instruction files", `${join(ws, "tmp", "clones")} (17,000)`, `${join(ws, "old")} (3,000)`, "no shell and no file tools"]) expect(notice).toContain(part);
    expect(groupToolsNotice({ ...cause, kind: "readFiles", limit: MAX_READ_FILES, largest: [{ path: join(ws, "old"), count: 1800 }] }, ws)).toContain(`${join(ws, "old")} (1,800)`);
    expect(groupToolsNotice({ kind: "folders", limit: 1_000_000, largest: [{ path: join(ws, "junk"), count: 812_000 }] }, ws)).toContain(`${join(ws, "junk")} (812,000)`);
    expect(groupToolsNotice({ kind: "slow", seconds: 120, largest: [] }, ws)).toContain("120 seconds");
    expect(groupToolsNotice({ kind: "unreadable", code: "EIO" }, ws)).toContain("EIO");
  });

  it("a file under two spellings of a linked workspace is read once toward the bound", () => {
    rmSync(ws, { recursive: true });
    const real = join(root, "disk", "ws");
    mkdirSync(join(real, "m"), { recursive: true });
    symlinkSync(real, ws);
    put(join(real, "CLAUDE.md"), Array.from({ length: 1500 }, (_, i) => `@m/${i}.md`).join("\n"));
    for (let i = 0; i < 1500; i++) writeFileSync(join(real, "m", `${i}.md`), "x\n");
    expect(found().unresolvable).toBeUndefined();
  }, 60_000);

  it("a file imported under the data volume's long name and under its own is read once toward the bound", () => {
    // On macOS `/System/Volumes/Data/<path>` is `<path>`, and only the kernel's
    // name for a file tells the two spellings apart. Elsewhere the long name
    // opens nothing, and is still taken for the short one.
    const long = `/System/Volumes/Data${ws}`;
    mkdirSync(join(ws, "m"));
    put(join(ws, "CLAUDE.md"), Array.from({ length: 1001 }, (_, i) => `@m/${i}.md\n@${long}/m/${i}.md`).join("\n"));
    for (let i = 0; i < 1001; i++) writeFileSync(join(ws, "m", `${i}.md`), "x\n");
    expect(found().unresolvable).toBeUndefined();
  }, 60_000);

  it("ownerInstructionsNow keeps a walk's files for MEMO_MS per workspace, reading what they import at each call, then walks again", () => {
    put(join(ws, "CLAUDE.md"), "@a.md\n");
    const first = now(1_000);
    put(join(ws, "CLAUDE.md"), "@b.md\n");
    put(join(ws, "proj", "CLAUDE.md"), "@c.md\n");
    const kept = now(1_000 + MEMO_MS - 1);
    // A new instruction file waits for the walk; a new import does not; a removed one stays until the walk.
    expect(kept.files).toEqual(first.files);
    expect(kept.imports.sort()).toEqual([join(ws, "a.md"), join(ws, "b.md")]);
    expect(now(Date.now() + MEMO_MS).imports.sort()).toEqual([join(ws, "b.md"), join(ws, "proj", "c.md")]);
  });

  it("between walks, an import added to an instruction file is seen transitively, even when the rewrite keeps the size and the modification time", () => {
    put(join(ws, "CLAUDE.md"), "@a.md\n");
    put(join(ws, "n", "x.md"), "own\n");
    const second = new Date("2001-01-01T00:00:00Z");
    utimesSync(join(ws, "CLAUDE.md"), second, second);
    ownerInstructionsNow(ws, home, 1_000);
    // A pass between walks reads it once and keeps what it gave.
    ownerInstructionsNow(ws, home, 1_001);
    const was = statSync(join(ws, "CLAUDE.md"));
    writeFileSync(join(ws, "CLAUDE.md"), "@x.md\n");
    utimesSync(join(ws, "CLAUDE.md"), second, second);
    expect(statSync(join(ws, "CLAUDE.md"))).toMatchObject({ size: was.size, mtimeMs: was.mtimeMs, ino: was.ino });
    expect(now(1_002).imports.sort()).toEqual([join(ws, "a.md"), join(ws, "x.md")]);
    // What the new import imports in turn, a file the walk never read.
    put(join(ws, "x.md"), "@n/x.md\n@n/later.md\n");
    expect(now(1_003).imports.sort()).toEqual([join(ws, "a.md"), join(ws, "n", "later.md"), join(ws, "n", "x.md"), join(ws, "x.md")]);
  });
});
