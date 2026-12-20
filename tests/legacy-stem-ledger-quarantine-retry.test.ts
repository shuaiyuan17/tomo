import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * A wholly unparseable `_legacy_stems.json` is moved aside on the read path.
 * When that move fails, the file stays where it is (and keeps failing closed),
 * and a later read tries again once the retry time has passed: not on every
 * read, and not never.
 */

// The move onto the ledger's `.corrupt-` name fails by a thrown rename, not a chmod,
// so it fails under root too.
const failRename = vi.hoisted(() => ({ prefix: null as string | null, attempts: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    renameSync: ((...args: Parameters<typeof orig.renameSync>) => {
      const to = String(args[1]);
      if (failRename.prefix !== null && to.startsWith(failRename.prefix)) {
        failRename.attempts++;
        throw Object.assign(new Error(`EACCES: permission denied, rename '${String(args[0])}' -> '${to}'`), { code: "EACCES" });
      }
      return orig.renameSync(...args);
    }) as typeof orig.renameSync,
  };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
const { SessionStore } = await import("../src/sessions/store.js");

const TEST_ROOT = mkdtempSync(join(tmpdir(), "tomo-test-ledger-quarantine-retry-"));
afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));
let testDir: string;
let counter = 0;

function record(content: string): string {
  return JSON.stringify({ role: "user", content, channel: "imessage", timestamp: Date.parse("2026-02-01T00:00:00Z"), seq: 1 }) + "\n";
}

function corruptCopies(): string[] {
  return readdirSync(testDir).filter((n) => n.startsWith("_legacy_stems.json.corrupt-"));
}

beforeEach(() => {
  testDir = join(TEST_ROOT, `case-${counter++}`);
  mkdirSync(testDir, { recursive: true });
  failRename.prefix = null;
  failRename.attempts = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("quarantining an unparseable legacy stem ledger", () => {
  it("retries a failed move after the retry time, not on every read", () => {
    const ledger = join(testDir, "_legacy_stems.json");
    writeFileSync(ledger, "{not json at all");
    // Keys with files of their own, so each first touch reads the ledger.
    for (const stem of ["dm_alice", "dm_bob", "dm_carol"]) writeFileSync(join(testDir, `${stem}.jsonl`), record(stem));
    const store = new SessionStore(testDir, 20, join(testDir, "sdk-sessions"), { lockTimeoutMs: { transcript: 50, ledger: 50 } });

    failRename.prefix = `${ledger}.corrupt-`;
    store.get("dm:alice");
    expect(failRename.attempts).toBe(1);
    expect(existsSync(ledger)).toBe(true);
    expect(store.migrationStatus().deferred).toEqual(["dm:alice"]);

    // Another key's first touch, inside the retry time: no second attempt.
    store.get("dm:bob");
    expect(failRename.attempts).toBe(1);

    // Past it, the next read moves the bytes aside, and the stores keep deferring.
    failRename.prefix = null;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    store.get("dm:carol");
    expect(existsSync(ledger)).toBe(false);
    expect(corruptCopies()).toHaveLength(1);
    expect(store.migrationStatus().deferred).toEqual(["dm:alice", "dm:bob", "dm:carol"]);
  });
});
