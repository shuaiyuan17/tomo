import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// MemoryReader.scan at its limits, and with the tree changing under it: a
// folder gone or swapped while it is listed, a file that cannot be looked at.
const h = vi.hoisted(() => ({
  /** Called with each folder's path just before it is opened for listing. */
  beforeList: undefined as undefined | ((path: string) => void),
  /** lstat of these paths fails with this code. */
  lstatFails: new Map<string, string>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    opendir: async (path: string, options?: Parameters<typeof real.opendir>[1]) => { h.beforeList?.(path); return real.opendir(path, options); },
    lstat: async (path: string) => {
      const code = h.lstatFails.get(path);
      if (code) throw Object.assign(new Error(code), { code });
      return real.lstat(path);
    },
  };
});

const { MemoryReader } = await import("../src/workspace/memory-reader.js");

let root: string;
let mem: string;
let reader: InstanceType<typeof MemoryReader>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-memory-scan-")));
  mem = join(root, "memory");
  mkdirSync(mem);
  reader = new MemoryReader(root);
  h.beforeList = undefined;
  h.lstatFails.clear();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const put = (path: string) => { mkdirSync(join(mem, path, ".."), { recursive: true }); writeFileSync(join(mem, path), "x"); };
/** What a scan shows, without the clock. */
const shown = async (dir = "", limits: { entries?: number; ms?: number; depth?: number } = {}) => {
  const scan = await reader.scan(dir, limits);
  return { files: scan.files.map((f) => `${f.path}:${f.bytes}`), dirs: scan.dirs, truncated: scan.truncated };
};

describe("MemoryReader.scan", () => {
  it("stops at the entry limit: while listing, while judging, and before going into a subfolder", async () => {
    for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) put(name);
    expect(await shown("", { entries: 0 })).toEqual({ files: [], dirs: [], truncated: true });
    // Which three depends on the order the folder lists in.
    const three = await shown("", { entries: 3 });
    expect([three.files.length, new Set(three.files).size, three.files.every((f) => /^[a-e]\.md:1$/.test(f)), three.truncated]).toEqual([3, 3, true, true]);
    rmSync(mem, { recursive: true }); mkdirSync(mem);
    for (const name of ["a.md", "b.md", "s1/x.md", "s2/y.md"]) put(name);
    expect(await shown("", { entries: 4 })).toEqual({ files: ["a.md:1", "b.md:1"], dirs: ["s1", "s2"], truncated: true });
    expect(await shown("", { entries: 6 })).toEqual({ files: ["a.md:1", "b.md:1", "s1/x.md:1", "s2/y.md:1"], dirs: ["s1", "s2"], truncated: false });
  });

  it("names folders past the depth limit without going in; past its own default depth the answer is partial", async () => {
    put("a/b/c.md");
    expect(await shown("", { depth: 1 })).toEqual({ files: [], dirs: ["a", "a/b"], truncated: false });
    put("1/2/3/4/5/6/7/8/9/10/deep.md");
    const deep = await shown();
    expect([deep.truncated, deep.dirs.includes("1/2/3/4/5/6/7/8/9"), deep.dirs.includes("1/2/3/4/5/6/7/8/9/10")]).toEqual([true, true, false]);
  });

  it("a subfolder gone before it is listed is left out and the answer partial; the folder asked for, gone, is not found", async () => {
    put("a.md"); put("gone/x.md");
    h.beforeList = (path) => { if (path === join(mem, "gone")) rmSync(path, { recursive: true }); };
    expect(await shown()).toEqual({ files: ["a.md:1"], dirs: ["gone"], truncated: true });
    put("gone/x.md");
    await expect(reader.scan("gone")).rejects.toMatchObject({ code: "not_found" });
  });

  it("skips a file gone before it is looked at, and fails on one that cannot be looked at", async () => {
    put("a.md"); put("b.md");
    h.lstatFails.set(join(mem, "a.md"), "ENOENT");
    expect(await shown()).toEqual({ files: ["b.md:1"], dirs: [], truncated: false });
    h.lstatFails.set(join(mem, "a.md"), "EACCES");
    await expect(reader.scan()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("fails the scan when a folder is swapped while it is listed", async () => {
    put("a/x.md");
    h.beforeList = (path) => { if (path === join(mem, "a")) { renameSync(path, join(mem, "a-old")); mkdirSync(path); } };
    await expect(reader.scan()).rejects.toMatchObject({ code: "invalid_path" });
  });
});
