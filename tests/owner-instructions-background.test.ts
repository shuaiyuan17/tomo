import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The background walk's own failures (src/agent/owner-instructions.ts): one
// that errors midway or runs past its time is untellable, never the files found
// so far taken as all of them. Its listings are steered through node:fs/promises.

const steer = vi.hoisted(() => ({ onList: null as ((dir: string) => void) | null }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    opendir: (async (dir: string, opts: unknown) => {
      steer.onList?.(dir);
      return real.opendir(dir, opts as never);
    }) as typeof real.opendir,
  };
});

const { forgetOwnerInstructions, MAX_BACKGROUND_MS, MAX_FOLDERS, onOwnerInstructionsUntellable, ownerInstructionsNow, ownerInstructionsWalked } = await import("../src/agent/owner-instructions.js");

let root: string;
let ws: string;
const home = "/nowhere";
beforeEach(() => {
  forgetOwnerInstructions();
  steer.onList = null;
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
});
