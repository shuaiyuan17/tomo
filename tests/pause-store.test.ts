import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Reads fail through a mock, not chmod: the suite can run as root, where chmod cannot make a file unreadable.
const failRead = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    readFileSync: ((...args: Parameters<typeof orig.readFileSync>) => {
      if (failRead.path !== null && args[0] === failRead.path) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${failRead.path}'`), { code: "EACCES" });
      }
      return orig.readFileSync(...args);
    }) as typeof orig.readFileSync,
  };
});

import { PauseStore } from "../src/sessions/pause-store.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-pause-store-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const FILE = join(TEST_DIR, "pauses.json");

describe("PauseStore", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    failRead.path = null;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("persists pauses across instances", () => {
    const store = new PauseStore(FILE);
    store.pause("telegram:-987", "John", 1000);
    expect(existsSync(FILE)).toBe(true);

    const reloaded = new PauseStore(FILE);
    expect(reloaded.isPaused("telegram:-987")).toBe(true);
    expect(reloaded.get("telegram:-987")).toEqual({ pausedAt: 1000, pausedBy: "John" });
  });

  it("persists resumes", () => {
    const store = new PauseStore(FILE);
    store.pause("telegram:-987", "John", 1000);
    expect(store.resume("telegram:-987")).toBe(true);
    expect(store.resume("telegram:-987")).toBe(false);

    const reloaded = new PauseStore(FILE);
    expect(reloaded.isPaused("telegram:-987")).toBe(false);
  });

  it("tracks keys independently", () => {
    const store = new PauseStore(FILE);
    store.pause("telegram:-987");
    expect(store.isPaused("telegram:-987")).toBe(true);
    expect(store.isPaused("telegram:-111")).toBe(false);
  });

  it("works purely in memory with a null filePath", () => {
    const store = new PauseStore(null);
    store.pause("telegram:-987");
    expect(store.isPaused("telegram:-987")).toBe(true);
    expect(existsSync(FILE)).toBe(false);
  });

  it("never overwrites a file it could not parse", () => {
    writeFileSync(FILE, "{ not json\n");
    const store = new PauseStore(FILE);
    // Which groups were paused is unknown: every group counts as paused.
    expect(store.isPaused("telegram:-987")).toBe(true);

    // The pause takes effect in this process, and the file is left for repair.
    store.pause("telegram:-111", "John", 1000);
    expect(store.isPaused("telegram:-111")).toBe(true);
    expect(store.resume("telegram:-111")).toBe(true);
    expect(readFileSync(FILE, "utf-8")).toBe("{ not json\n");
  });

  it("tells a known pause from an unknown one: unknown only for a group, while the file is unreadable, until a /pause or /resume there", () => {
    writeFileSync(FILE, "{ not json\n");
    const store = new PauseStore(FILE);
    expect(store.state("telegram:-987")).toBe("unknown");
    expect(store.state("dm:owner")).toBe("clear");
    store.pause("telegram:-987", "John", 1000);
    expect(store.state("telegram:-987")).toBe("paused");
    expect(store.unsavedReason()).toBe("unreadable");
    store.resume("telegram:-987");
    expect(store.state("telegram:-987")).toBe("clear");
    expect(store.state("telegram:-111")).toBe("unknown");
    store.resume("telegram:-111");
    expect(store.state("telegram:-111")).toBe("clear");

    writeFileSync(FILE, JSON.stringify({ version: 1, pauses: { "telegram:-5": { pausedAt: 1 } } }));
    const readable = new PauseStore(FILE);
    expect(readable.state("telegram:-5")).toBe("paused");
    expect(readable.state("telegram:-6")).toBe("clear");
  });

  it("never overwrites a file it could not read", () => {
    new PauseStore(FILE).pause("telegram:-987", "John", 1000);
    const before = readFileSync(FILE, "utf-8");

    failRead.path = FILE;
    const store = new PauseStore(FILE);
    failRead.path = null;
    expect(store.isPaused("telegram:-987")).toBe(true);
    store.pause("telegram:-111");
    expect(readFileSync(FILE, "utf-8")).toBe(before);
    expect(new PauseStore(FILE).isPaused("telegram:-987")).toBe(true);
  });

  it("treats a file without a pauses object as unreadable, not empty", () => {
    writeFileSync(FILE, JSON.stringify({ version: 1 }));
    new PauseStore(FILE).pause("telegram:-111");
    expect(JSON.parse(readFileSync(FILE, "utf-8"))).toEqual({ version: 1 });
  });

  it("keeps a row of the wrong shape through a rewrite", () => {
    writeFileSync(FILE, JSON.stringify({ version: 1, pauses: { "telegram:-1": { pausedAt: "yesterday" }, "telegram:-2": { pausedAt: 5 } } }));
    const store = new PauseStore(FILE);
    expect(store.isPaused("telegram:-1")).toBe(false);
    expect(store.isPaused("telegram:-2")).toBe(true);
    store.pause("telegram:-3", undefined, 7);
    expect(JSON.parse(readFileSync(FILE, "utf-8")).pauses).toEqual({
      "telegram:-1": { pausedAt: "yesterday" },
      "telegram:-2": { pausedAt: 5 },
      "telegram:-3": { pausedAt: 7 },
    });
  });
});
