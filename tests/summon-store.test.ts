import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Root-safe read failure: the suite can run as root, where chmod fails no read.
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

import { SummonStore } from "../src/sessions/summon-store.js";
import { OwnerRouter } from "../src/router.js";
import { resolveOwner } from "../src/owner.js";
import { SessionStore } from "../src/sessions/store.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-summon-store-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const FILE = join(TEST_DIR, "summons.json");

describe("SummonStore", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    failRead.path = null;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("persists summons across instances", () => {
    const store = new SummonStore(FILE, 60_000);
    store.set("telegram:-987", "alice", 1000);
    expect(existsSync(FILE)).toBe(true);

    const reloaded = new SummonStore(FILE, 60_000);
    const { entry } = reloaded.get("telegram:-987", 2000);
    expect(entry?.identity).toBe("alice");
    expect(entry?.summonedAt).toBe(1000);
  });

  it("persists deletes", () => {
    const store = new SummonStore(FILE, 60_000);
    store.set("telegram:-987", "alice", 1000);
    expect(store.delete("telegram:-987")).toBe(true);
    expect(store.delete("telegram:-987")).toBe(false);

    const reloaded = new SummonStore(FILE, 60_000);
    expect(reloaded.get("telegram:-987", 2000)).toEqual({});
  });

  it("expires entries after inactivity and reports them once", () => {
    const store = new SummonStore(FILE, 1000);
    store.set("telegram:-987", "alice", 1000);

    expect(store.get("telegram:-987", 1500).entry?.identity).toBe("alice");

    const lapsed = store.get("telegram:-987", 2500);
    expect(lapsed.entry).toBeUndefined();
    expect(lapsed.expired?.identity).toBe("alice");

    // Removed as a side effect — second lookup reports nothing
    expect(store.get("telegram:-987", 2600)).toEqual({});
    // And from disk: a restart does not report it again.
    expect(new SummonStore(FILE, 1000).keys()).toEqual([]);
  });

  it("touch resets the expiry clock", () => {
    const store = new SummonStore(FILE, 1000);
    store.set("telegram:-987", "alice", 1000);

    store.touch("telegram:-987", 1900);
    expect(store.get("telegram:-987", 2500).entry?.identity).toBe("alice");
    expect(store.get("telegram:-987", 3000).expired?.identity).toBe("alice");
  });

  it("never expires when expiryMs <= 0", () => {
    const store = new SummonStore(FILE, 0);
    store.set("telegram:-987", "alice", 1000);
    expect(store.get("telegram:-987", Number.MAX_SAFE_INTEGER).entry?.identity).toBe("alice");
  });

  it("works in-memory with a null file path", () => {
    const store = new SummonStore(null, 60_000);
    store.set("telegram:-987", "alice", 1000);
    expect(store.get("telegram:-987", 2000).entry?.identity).toBe("alice");
    expect(existsSync(FILE)).toBe(false);
  });

  it("summons nothing from a corrupt file, and never overwrites it", () => {
    writeFileSync(FILE, "not json", "utf-8");

    const store = new SummonStore(FILE, 60_000);
    expect(store.isUnreadable()).toBe(true);
    expect(store.get("telegram:-987", 2000)).toEqual({});
    store.set("telegram:-111", "alice", 1000);
    store.touch("telegram:-111", 120_000);
    expect(store.delete("telegram:-111")).toBe(true);
    expect(readFileSync(FILE, "utf-8")).toBe("not json");
  });

  it("summons nothing from a file it could not read, and never overwrites it", () => {
    new SummonStore(FILE, 0).set("telegram:-987", "alice", 1000);
    const before = readFileSync(FILE, "utf-8");

    failRead.path = FILE;
    const store = new SummonStore(FILE, 0);
    failRead.path = null;
    expect(store.isUnreadable()).toBe(true);
    expect(store.keys()).toEqual([]);
    store.set("telegram:-111", "alice", 1000);
    expect(readFileSync(FILE, "utf-8")).toBe(before);

    // The group of the unreadable summon routes to its own session; read, it
    // routes to the owner's.
    const owner = resolveOwner({ owner: undefined, identities: [{ name: "alice", channels: { telegram: "111" } }] }).owner;
    const sessions = new SessionStore(join(TEST_DIR, "sessions"), 20, join(TEST_DIR, "sdk-sessions"));
    const resolveGroup = (summons: SummonStore): string =>
      new OwnerRouter(owner, sessions, {}, summons, undefined, () => true).resolve("telegram", "-987", true).sessionKey;
    expect(resolveGroup(store)).toBe("telegram:-987");
    expect(resolveGroup(new SummonStore(FILE, 0))).toBe("dm:alice");
  });

  it("does not route a row of the wrong shape, and keeps it through a rewrite", () => {
    const partial = { identity: "alice", summonedAt: 1000 };
    writeFileSync(FILE, JSON.stringify({ version: 1, summons: { "telegram:-987": partial } }));
    const store = new SummonStore(FILE, 0);
    expect(store.isUnreadable()).toBe(false);
    expect(store.get("telegram:-987", 2000)).toEqual({});
    store.set("telegram:-111", "alice", 3000);
    expect(JSON.parse(readFileSync(FILE, "utf-8")).summons["telegram:-987"]).toEqual(partial);
  });

  it("reads a missing file as no summons, and writes it", () => {
    const store = new SummonStore(FILE, 0);
    expect(store.isUnreadable()).toBe(false);
    store.set("telegram:-987", "alice", 1000);
    expect(existsSync(FILE)).toBe(true);
  });
});
