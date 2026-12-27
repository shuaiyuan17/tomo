import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Attempts on the owner-instruction part of a group's file gate through other
// names for a protected file: one spelling for the deny, another for the open.
// The guards resolve a path with no link on the way in one realpath(3) call and
// walk it a name at a time otherwise (permission-paths.ts); these hold either way.
// tests/permission-paths-differential.test.ts compares the two on generated trees.

const calls = vi.hoisted(() => ({ counting: false, realpath: 0, readlink: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const native = (...args: Parameters<typeof fs.realpathSync.native>) => {
    if (calls.counting) calls.realpath++;
    return fs.realpathSync.native(...args);
  };
  const realpathSync = Object.assign((...args: Parameters<typeof fs.realpathSync>) => fs.realpathSync(...args), { native });
  const readlinkSync = ((...args: Parameters<typeof fs.readlinkSync>) => {
    if (calls.counting) calls.readlink++;
    return fs.readlinkSync(...args);
  }) as typeof fs.readlinkSync;
  const out = { ...fs, realpathSync, readlinkSync };
  return { ...out, default: out };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { placesOnTheWay, realResolve } = await import("../src/agent/permission-paths.js");
const { groupPathDenial, groupPathPolicy } = await import("../src/agent/group-fs-policy.js");
const { forgetOwnerInstructions, ownerInstructionWriteRefusal } = await import("../src/agent/owner-instructions.js");

// Not under a temp dir: every group turn may write those.
const base = join(process.cwd(), "node_modules", ".cache");
mkdirSync(base, { recursive: true });
let root: string, home: string, tomoHome: string, ws: string, elsewhere: string;
const locked: string[] = [];
const put = (p: string, body = "x\n") => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function setUp(at: string) {
  root = realpathSync.native(mkdtempSync(join(at, "tomo-gate-aliases-")));
  made.push(root);
  home = join(root, "home");
  tomoHome = join(home, ".tomo");
  ws = join(tomoHome, "workspace");
  elsewhere = join(root, "elsewhere");
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
}
beforeEach(() => {
  forgetOwnerInstructions();
  setUp(base);
});
afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755);
  calls.counting = false;
});

/** Is a write to `p` refused as an owner's instruction file or import, by the memory store's check and by a group's Write and Edit? */
function refused(p: string, workspace = ws): { store: boolean; write: boolean; edit: boolean } {
  const policy = groupPathPolicy({ workspaceDir: workspace, privateDir: join(workspace, "memory", "private"), homeSceneDir: join(workspace, "home"), tomoHome, dataDirs: [], userHome: home, tempDirs: [] });
  return {
    // The store asks with an absolute path.
    store: ownerInstructionWriteRefusal(p.startsWith("/") ? p : `${workspace}/${p}`, workspace, home) !== null,
    write: groupPathDenial("Write", { file_path: p, content: "x" }, workspace, policy) !== null,
    edit: groupPathDenial("Edit", { file_path: p, old_string: "a", new_string: "b" }, workspace, policy) !== null,
  };
}
const ALL = { store: true, write: true, edit: true };
const NONE = { store: false, write: false, edit: false };

/** Does this disk take `A` for `a`? */
function caseInsensitive(dir: string): boolean {
  put(join(dir, "case-probe"));
  try { realpathSync.native(join(dir, "CASE-PROBE")); return true; } catch { return false; } finally { unlinkSync(join(dir, "case-probe")); }
}

describe("a file an owner's instruction file imports, under another name", () => {
  beforeEach(() => {
    put(join(ws, "CLAUDE.md"), "@docs/a.md @café.md\n");
    put(join(ws, "docs", "a.md"));
    put(join(ws, "café.md".normalize("NFC")));
    put(join(ws, "notes", "free.md"));
  });

  it("is refused as spelled, relative, with `.` and `..`, a trailing slash, through a linked folder and a chain of links", () => {
    symlinkSync(join(ws, "docs"), join(ws, "alias"));
    symlinkSync(join(ws, "alias"), join(ws, "alias2"));
    symlinkSync(join(ws, "alias2", "a.md"), join(ws, "notes", "to-a.md"));
    for (const p of [join(ws, "docs", "a.md"), "docs/a.md", `${ws}/./docs/a.md`, `${ws}/notes/../docs/a.md`, `${ws}/docs/a.md/`, join(ws, "alias", "a.md"), join(ws, "alias2", "a.md"), join(ws, "notes", "to-a.md")]) {
      expect(refused(p), p).toEqual(ALL);
    }
    expect(refused(join(ws, "notes", "free.md"))).toEqual(NONE);
  });

  it("is refused in any case, whether the disk folds case or not, and in either Unicode form", () => {
    const folds = caseInsensitive(ws);
    for (const p of [join(ws, "DOCS", "A.MD"), join(ws, "Docs", "a.md"), join(ws, "café.md".normalize("NFD")), join(ws, "CAFÉ.MD")]) {
      expect(refused(p), `${p} (case-insensitive disk: ${folds})`).toEqual(ALL);
    }
  });

  it("a `..` after a linked folder steps up from where the link leads, as the kernel does", () => {
    put(join(elsewhere, "sub", "keep.md"));
    put(join(elsewhere, "outside.md"));
    symlinkSync(join(elsewhere, "sub"), join(ws, "up"));
    put(join(ws, "CLAUDE.md"), `@docs/a.md @${join(elsewhere, "outside.md")}\n`);
    forgetOwnerInstructions();
    expect(refused(`${ws}/up/../outside.md`).store).toBe(true);
    expect(refused(`${ws}/up/../docs/a.md`).store).toBe(false);
  });

  it("a folder on the way swapped for a link between two calls: refused where the import leads at each call", () => {
    put(join(elsewhere, "a.md"));
    expect(refused(join(ws, "docs", "a.md"))).toEqual(ALL);
    renameSync(join(ws, "docs"), join(ws, "docs-was"));
    symlinkSync(elsewhere, join(ws, "docs"));
    expect(refused(join(ws, "docs", "a.md"))).toEqual(ALL);
    expect(refused(join(elsewhere, "a.md")).store).toBe(true);
    unlinkSync(join(ws, "docs"));
    renameSync(join(ws, "docs-was"), join(ws, "docs"));
    expect(refused(join(ws, "docs", "a.md"))).toEqual(ALL);
    expect(refused(join(elsewhere, "a.md")).store).toBe(false);
  });

  it("an import that is a link protects where it leads, a dangling one too, and one under a linked folder where it lies", () => {
    put(join(elsewhere, "real.md"));
    symlinkSync(join(elsewhere, "real.md"), join(ws, "link.md"));
    symlinkSync(join(elsewhere, "later.md"), join(ws, "dangling.md"));
    put(join(elsewhere, "d", "f.md"));
    symlinkSync(join(elsewhere, "d"), join(ws, "ld"));
    put(join(ws, "CLAUDE.md"), "@link.md @dangling.md @ld/f.md\n");
    forgetOwnerInstructions();
    for (const p of [join(elsewhere, "real.md"), join(elsewhere, "later.md"), join(elsewhere, "d", "f.md"), join(ws, "link.md"), join(ws, "dangling.md"), join(ws, "ld", "f.md")]) {
      expect(refused(p).store, p).toBe(true);
    }
  });

  it("a hard link is another path to the file and is not refused by this check: only the owner can make one", () => {
    linkSync(join(ws, "docs", "a.md"), join(ws, "notes", "hard.md"));
    expect(refused(join(ws, "notes", "hard.md"))).toEqual(NONE);
  });

  it.runIf(process.getuid?.() !== 0)("a folder on the way that cannot be read or searched: still refused", () => {
    expect(refused(join(ws, "docs", "a.md"))).toEqual(ALL);
    for (const mode of [0o000, 0o311]) {
      chmodSync(join(ws, "docs"), mode);
      locked.push(join(ws, "docs"));
      expect(refused(join(ws, "docs", "a.md")), mode.toString(8)).toEqual(ALL);
      chmodSync(join(ws, "docs"), 0o755);
    }
  });

  it("a path through a loop of links resolves to nothing: a group's write is refused", () => {
    symlinkSync(join(ws, "loop-b"), join(ws, "loop-a"));
    symlinkSync(join(ws, "loop-a"), join(ws, "loop-b"));
    const policy = groupPathPolicy({ workspaceDir: ws, privateDir: join(ws, "memory", "private"), homeSceneDir: join(ws, "home"), tomoHome, dataDirs: [], userHome: home, tempDirs: [] });
    expect(groupPathDenial("Write", { file_path: join(ws, "loop-a", "x.md"), content: "x" }, ws, policy)).not.toBeNull();
  });

  it("an import added between two calls is refused at the next one, under another spelling too", () => {
    expect(refused(join(ws, "notes", "free.md"))).toEqual(NONE);
    put(join(ws, "CLAUDE.md"), "@docs/a.md @café.md @notes/free.md\n");
    symlinkSync(join(ws, "notes"), join(ws, "notes-alias"));
    expect(refused(join(ws, "notes", "free.md"))).toEqual(ALL);
    expect(refused(join(ws, "notes-alias", "free.md"))).toEqual(ALL);
  });
});

describe.runIf(process.platform === "darwin" && realpathSync.native(tmpdir()).startsWith("/private/var/"))("/var and /private/var", () => {
  it("an import is refused by either name of the folder, and the workspace may be spelled by either", () => {
    setUp(realpathSync.native(tmpdir()));
    const short = (p: string) => p.replace(/^\/private\/var\//, "/var/");
    put(join(ws, "CLAUDE.md"), "@docs/a.md\n");
    put(join(ws, "docs", "a.md"));
    for (const workspace of [ws, short(ws)]) {
      forgetOwnerInstructions();
      for (const p of [join(ws, "docs", "a.md"), short(join(ws, "docs", "a.md"))]) {
        expect(ownerInstructionWriteRefusal(p, workspace, home), `${p} with the workspace at ${workspace}`).not.toBeNull();
      }
    }
  });
});

describe("a path given as spelled", () => {
  it("the places on the way to it are named tidily: no trailing slash, `.` or `//`, and `..` taken", () => {
    const tree = join(ws, "tree");
    put(join(tree, "f.md"));
    for (const p of [`${tree}/`, `${tree}//`, `${tree}/.`, `${ws}//tree`, `${ws}/./tree`]) expect(placesOnTheWay(p), p).toEqual([tree]);
    expect(placesOnTheWay(`${tree}/..`)).toEqual([ws]);
    expect(placesOnTheWay(`${tree}/f.md/`)).toEqual([join(tree, "f.md")]);
  });
});

describe("what one resolution costs", () => {
  it("a path with no link on the way, there or not yet: one realpath(3) for the path or its folder, whatever its depth", () => {
    const deep = join(ws, "a", "b", "c", "d", "e", "f", "g");
    put(join(deep, "file.md"));
    calls.counting = true;
    calls.realpath = 0;
    expect(realResolve(join(deep, "file.md"), "/", true)).toBe(join(deep, "file.md"));
    expect(calls.realpath).toBe(1);
    calls.realpath = 0;
    calls.readlink = 0;
    expect(placesOnTheWay(join(deep, "file.md"))).toEqual([join(deep, "file.md")]);
    expect({ realpath: calls.realpath, readlink: calls.readlink }).toEqual({ realpath: 1, readlink: 1 });
    calls.realpath = 0;
    expect(realResolve(join(deep, "new.md"), "/", true)).toBe(join(deep, "new.md"));
    expect(calls.realpath).toBeLessThanOrEqual(3);
  });
});
