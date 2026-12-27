import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importTokens, isOwnerInstructionPath, ownerInstructions, ownerInstructionWriteRefusal } from "../src/agent/owner-instructions.js";

// What the CLI reads into an owner's session as instructions: the instruction
// files and what they import with `@`, found on disk (docs/cli-contract.md,
// finding 2). What the real CLI loads is probed in tests/cli-probe-loads.test.ts.

let root: string;
let ws: string;
let home: string;
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-owner-instructions-")));
  ws = join(root, "tomo", "workspace");
  home = join(root, "home");
  mkdirSync(ws, { recursive: true });
});
afterEach(() => {
  chmodSync(root, 0o755);
  execFileSync("/bin/chmod", ["-R", "u+rwx", root]);
  rmSync(root, { recursive: true, force: true });
});

const found = () => ownerInstructions(ws, home);
const imports = () => found().imports.map((p) => p.startsWith(`${ws}/`) ? p.slice(ws.length + 1) : p).sort();

describe("importTokens", () => {
  it("takes `@` at a line's start or after a space, up to the next space, without a #fragment; with trailing punctuation and without", () => {
    expect(importTokens("@a.md\nsee @b/c.txt and @d.md#part, then @e\\ f.md.\nmail x@y.z")).toEqual(["a.md", "b/c.txt", "d.md", "e f.md.", "e f.md"]);
    // In code too (the CLI skips code): over-matching only refuses more. Not after a backtick, as the CLI.
    expect(importTokens("`@tick.md` and ` @code.md` and\n```\n@fence.md\n```")).toEqual(["code.md`", "code.md", "fence.md"]);
    expect(importTokens("@ alone, @~ and @# and (@paren.md)")).toEqual([]);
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
    expect(imports()).toEqual(["/elsewhere/abs.md", join(home, "in-home.md"), join(root, "tomo", "above.md"), "proj/deep/notes.md", "proj/p.md"]);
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

  it("too many files to read: untellable, and a write refused", () => {
    put(join(ws, "CLAUDE.md"), Array.from({ length: 2001 }, (_, i) => `@m/${i}.md`).join("\n"));
    mkdirSync(join(ws, "m"));
    for (let i = 0; i < 2001; i++) writeFileSync(join(ws, "m", `${i}.md`), "x\n");
    expect(found().unresolvable).toContain("more than 2000");
    expect(ownerInstructionWriteRefusal(join(ws, "unrelated.md"), ws, home)).toContain("cannot be told");
  });

  it("ownerInstructionWriteRefusal: an instruction file or an import, in any case; not another file", () => {
    put(join(ws, "CLAUDE.md"), "@memory/groups/g/notes.md\n");
    expect(ownerInstructionWriteRefusal(join(ws, "memory", "groups", "g", "NOTES.md"), ws, home)).toContain("imports it with @");
    expect(ownerInstructionWriteRefusal(join(ws, "claude.md"), ws, home)).toContain("imports it with @");
    expect(ownerInstructionWriteRefusal(join(ws, "memory", "groups", "g", "other.md"), ws, home)).toBeNull();
  });
});
