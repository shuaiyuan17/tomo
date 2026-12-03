import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Records which paths were opened, which fds were fsynced and closed, and
// lets a test make fsync fail for a directory (some filesystems refuse it).
const hooks = vi.hoisted(() => ({
  opened: new Map<number, string>(),
  fsynced: [] as string[],
  closed: [] as string[],
  failDirFsync: false,
}));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: string, ...rest: unknown[]) => {
    const fd = (orig.openSync as (...a: unknown[]) => number)(path, ...rest);
    hooks.opened.set(fd, String(path));
    return fd;
  }) as typeof orig.openSync;
  const fsyncSync = ((fd: number) => {
    const path = hooks.opened.get(fd) ?? `fd:${fd}`;
    if (hooks.failDirFsync && orig.statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw Object.assign(new Error("EINVAL: fsync on a directory"), { code: "EINVAL" });
    }
    hooks.fsynced.push(path);
    return orig.fsyncSync(fd);
  }) as typeof orig.fsyncSync;
  const closeSync = ((fd: number) => {
    hooks.closed.push(hooks.opened.get(fd) ?? `fd:${fd}`);
    hooks.opened.delete(fd);
    return orig.closeSync(fd);
  }) as typeof orig.closeSync;
  const patched = { openSync, fsyncSync, closeSync };
  return { ...orig, ...patched, default: { ...orig, ...patched } };
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fsyncDirQuietly, writeFileAtomicSync } from "../src/fs-utils.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-fsync-dir-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

beforeEach(() => {
  hooks.opened.clear();
  hooks.fsynced.length = 0;
  hooks.closed.length = 0;
  hooks.failDirFsync = false;
});

describe("fsyncDirQuietly", () => {
  it("fsyncs the directory and closes it", () => {
    fsyncDirQuietly(ROOT);
    expect(hooks.fsynced).toEqual([ROOT]);
    expect(hooks.closed).toEqual([ROOT]);
    expect(hooks.opened.size).toBe(0);
  });

  it("closes the directory when the fsync is refused, and does not throw", () => {
    hooks.failDirFsync = true;
    expect(() => fsyncDirQuietly(ROOT)).not.toThrow();
    expect(hooks.fsynced).toEqual([]);
    expect(hooks.closed).toEqual([ROOT]);
    expect(hooks.opened.size).toBe(0);
  });

  it("does not throw for a directory that cannot be opened", () => {
    expect(() => fsyncDirQuietly(join(ROOT, "missing"))).not.toThrow();
    expect(hooks.fsynced).toEqual([]);
  });
});

describe("writeFileAtomicSync with fsync", () => {
  it("fsyncs the file and then its directory", () => {
    const path = join(ROOT, "a.txt");
    writeFileAtomicSync(path, "one", { fsync: true });
    expect(readFileSync(path, "utf8")).toBe("one");
    expect(hooks.fsynced).toHaveLength(2);
    expect(hooks.fsynced[0]).toMatch(/a\.txt\..*\.tmp$/);
    expect(hooks.fsynced[1]).toBe(ROOT);
    expect(hooks.opened.size).toBe(0);
  });

  it("still writes when the directory fsync is refused", () => {
    hooks.failDirFsync = true;
    const path = join(ROOT, "b.txt");
    expect(() => writeFileAtomicSync(path, "two", { fsync: true })).not.toThrow();
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(hooks.opened.size).toBe(0);
  });

  it("fsyncs nothing without the option", () => {
    writeFileAtomicSync(join(ROOT, "c.txt"), "three");
    expect(hooks.fsynced).toEqual([]);
  });
});
