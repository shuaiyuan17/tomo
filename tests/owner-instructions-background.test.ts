import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The background walk's own failures (src/agent/owner-instructions.ts): one
// that errors midway or runs past its time is untellable, never the files found
// so far taken as all of them. And what holds while a walk is in flight: the
// imports of the files already found are read at each call. Its listings are
// steered through node:fs/promises, a file's opening and its stat through node:fs.

const steer = vi.hoisted(() => ({
  onList: null as ((dir: string) => void | Promise<void>) | null,
  onOpen: null as ((path: string) => void) | null,
  onStat: null as ((path: string) => void) | null,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    opendir: (async (dir: string, opts: unknown) => {
      await steer.onList?.(dir);
      return real.opendir(dir, opts as never);
    }) as typeof real.opendir,
  };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    openSync: ((path: string, ...rest: unknown[]) => {
      steer.onOpen?.(String(path));
      return (real.openSync as (...a: unknown[]) => number)(path, ...rest);
    }) as typeof real.openSync,
    statSync: ((path: string, ...rest: unknown[]) => {
      steer.onStat?.(String(path));
      return (real.statSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.statSync,
  };
});

const { forgetOwnerInstructions, MAX_BACKGROUND_MS, MAX_FOLDERS, MEMO_MS, onOwnerInstructionsUntellable, ownerInstructionsNow, ownerInstructionsWalked, ownerInstructionWriteRefusal, OWNER_INSTRUCTION_WRITE_REFUSAL } = await import("../src/agent/owner-instructions.js");

let root: string;
let ws: string;
const home = "/nowhere";
beforeEach(() => {
  forgetOwnerInstructions();
  steer.onList = null;
  steer.onOpen = null;
  steer.onStat = null;
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-owner-bg-")));
  ws = join(root, "workspace");
  mkdirSync(join(ws, "notes"), { recursive: true });
  writeFileSync(join(ws, "CLAUDE.md"), "@notes/a.md\n");
  // Past one synchronous walk: the look goes to the background. The deepest folders are listed last.
  for (let i = 0; i <= MAX_FOLDERS; i++) mkdirSync(join(ws, "junk", String(i)), { recursive: true });
  writeFileSync(join(ws, "notes", "CLAUDE.md"), "@b.md\n");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("a background walk", () => {
  it("that errors midway is untellable, not the files found so far, and the owner is told", async () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause) => { heard.push(cause); return true; });
    steer.onList = (dir) => {
      if (dir === join(ws, "junk", "17")) throw Object.assign(new Error("I/O error"), { code: "EIO" });
    };
    expect(ownerInstructionsNow(ws, home).cause).toEqual({ kind: "walking" });
    await ownerInstructionsWalked();
    const found = ownerInstructionsNow(ws, home);
    expect(found.cause).toEqual({ kind: "unreadable", code: "EIO" });
    expect(found.unresolvable).toContain("EIO");
    expect(heard).toEqual([{ kind: "unreadable", code: "EIO" }]);
  }, 60_000);

  it("that runs past its time is untellable, names where it listed most, and the owner is told", async () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause) => { heard.push(cause); return true; });
    vi.useFakeTimers({ toFake: ["Date"] });
    // Time runs out once the walk is inside junk/.
    steer.onList = (dir) => {
      if (dir === join(ws, "junk", "1000")) vi.setSystemTime(Date.now() + MAX_BACKGROUND_MS + 1);
    };
    ownerInstructionsNow(ws, home);
    await ownerInstructionsWalked();
    const found = ownerInstructionsNow(ws, home);
    expect(found.cause).toMatchObject({ kind: "slow", seconds: MAX_BACKGROUND_MS / 1000 });
    expect(found.unresolvable).toContain("took longer than");
    const cause = found.cause as { largest: Array<{ path: string; count: number }> };
    expect(cause.largest[0]!.path).toBe(join(ws, "junk"));
    expect(cause.largest[0]!.count).toBeGreaterThan(1000);
    expect(heard).toHaveLength(1);
  }, 60_000);

  it("that ends is the whole set, the folders past the bound included", async () => {
    ownerInstructionsNow(ws, home);
    await ownerInstructionsWalked();
    const found = ownerInstructionsNow(ws, home);
    expect(found.cause).toBeUndefined();
    expect(found.imports.sort()).toEqual([join(ws, "notes", "a.md"), join(ws, "notes", "b.md")]);
  }, 60_000);

  it("in flight, leaves the set last found standing, with an import the owner adds to a file in it refused at once", async () => {
    ownerInstructionsNow(ws, home);
    await ownerInstructionsWalked();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let listedInFlight = 0;
    steer.onList = (dir) => {
      if (dir !== join(ws, "junk", "10")) return;
      listedInFlight++;
      return held;
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + MEMO_MS + 1);
    const refusal = (path: string) => ownerInstructionWriteRefusal(join(ws, path), ws, home);
    // Starts the next walk, which stops at junk/10 until released.
    expect(refusal("notes/new.md")).toBeNull();
    await vi.waitFor(() => expect(listedInFlight).toBe(1));
    writeFileSync(join(ws, "CLAUDE.md"), "@notes/a.md\n@notes/new.md\n");
    writeFileSync(join(ws, "notes", "new.md"), "@newer.md\n");
    expect(refusal("notes/new.md")).toBe(OWNER_INSTRUCTION_WRITE_REFUSAL);
    expect(refusal("notes/newer.md")).toBe(OWNER_INSTRUCTION_WRITE_REFUSAL);
    expect(refusal("notes/b.md")).toBe(OWNER_INSTRUCTION_WRITE_REFUSAL);
    expect(refusal("notes/other.md")).toBeNull();
    // Still in flight: nothing above came from a walk.
    expect(listedInFlight).toBe(1);
    release();
    await ownerInstructionsWalked();
    expect(refusal("notes/new.md")).toBe(OWNER_INSTRUCTION_WRITE_REFUSAL);
  }, 60_000);

  it("between walks, a file already found that cannot be read for a reason the CLI could read past makes the set untellable, and the owner is told", async () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause) => { heard.push(cause); return true; });
    ownerInstructionsNow(ws, home);
    await ownerInstructionsWalked();
    steer.onOpen = (path) => {
      if (path === join(ws, "notes", "CLAUDE.md")) throw Object.assign(new Error("I/O error"), { code: "EIO" });
    };
    // A change, so that the file is read again.
    writeFileSync(join(ws, "notes", "CLAUDE.md"), "@b.md\n@c.md\n");
    const found = ownerInstructionsNow(ws, home);
    expect(found.cause).toEqual({ kind: "unreadable", code: "EIO" });
    expect(ownerInstructionWriteRefusal(join(ws, "notes", "other.md"), ws, home)).toContain("cannot be told");
    expect(heard).toEqual([{ kind: "unreadable", code: "EIO" }]);
    // Readable again: the set kept stands, the import read again added.
    steer.onOpen = null;
    expect(ownerInstructionsNow(ws, home).imports.sort()).toEqual([join(ws, "notes", "a.md"), join(ws, "notes", "b.md"), join(ws, "notes", "c.md")]);
  }, 60_000);

  it("between walks, a file already found whose stat fails for a reason other than its absence makes the set untellable, and the owner is told", async () => {
    const heard: unknown[] = [];
    onOwnerInstructionsUntellable(async (cause) => { heard.push(cause); return true; });
    ownerInstructionsNow(ws, home);
    await ownerInstructionsWalked();
    // Unreadable is not empty: the look that decides whether to read the file again fails, though the file itself opens.
    steer.onStat = (path) => {
      if (path === join(ws, "notes", "CLAUDE.md")) throw Object.assign(new Error("I/O error"), { code: "EIO" });
    };
    const found = ownerInstructionsNow(ws, home);
    expect(found.cause).toEqual({ kind: "unreadable", code: "EIO" });
    expect(ownerInstructionWriteRefusal(join(ws, "notes", "other.md"), ws, home)).toContain("cannot be told");
    expect(heard).toEqual([{ kind: "unreadable", code: "EIO" }]);
    steer.onStat = null;
    expect(ownerInstructionsNow(ws, home).cause).toBeUndefined();
  }, 60_000);
});
