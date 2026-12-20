import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { describeIgnoredTelegramDms, IgnoredDmRecorder, readIgnoredDms, recentIgnoredTelegramDms } from "../src/ignored-dms.js";
import { renderIgnoredTelegramDms } from "../src/cli/status.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-ignored-dms-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// Without this record, a mistyped owner Telegram ID looks like a bot that
// never answers: the reason is only in the log.
describe("ignored Telegram DMs, for tomo status / doctor", () => {
  it("keeps the latest few senders, newest first, one entry each, in an owner-only file", () => {
    const path = join(ROOT, "a", "ignored-dms.json");
    expect(readIgnoredDms(path)).toEqual({ telegram: [] });
    const rec = new IgnoredDmRecorder(path, () => 0, 0);
    rec.record("telegram", "111", 1);
    rec.record("telegram", "222", 2);
    rec.record("telegram", "111", 3);
    rec.record("telegram", "333", 4);
    rec.record("telegram", "444", 5);
    expect(readIgnoredDms(path).telegram).toEqual([
      { id: "444", lastSeenAt: 5 }, { id: "333", lastSeenAt: 4 }, { id: "111", lastSeenAt: 3 },
    ]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // A new recorder (a restart) carries on from the file.
    new IgnoredDmRecorder(path, () => 0, 0).record("telegram", "555", 6);
    expect(readIgnoredDms(path).telegram.map((e) => e.id)).toEqual(["555", "444", "333"]);
  });

  it("writes at most once per interval, however many senders, and catches up after", () => {
    vi.useFakeTimers();
    try {
      const path = join(ROOT, "flood", "ignored-dms.json");
      let now = 1_000_000;
      const rec = new IgnoredDmRecorder(path, () => now, 60_000);
      rec.record("telegram", "1", now);
      for (let i = 2; i < 50; i++) rec.record("telegram", String(i), now);
      expect(readIgnoredDms(path).telegram.map((e) => e.id)).toEqual(["1"]);
      now += 60_000;
      vi.advanceTimersByTime(60_000);
      expect(readIgnoredDms(path).telegram.map((e) => e.id)).toEqual(["49", "48", "47"]);
      // A shutdown inside the interval still writes what is pending.
      rec.record("telegram", "77", now);
      rec.flushPending();
      expect(readIgnoredDms(path).telegram.map((e) => e.id)).toEqual(["77", "49", "48"]);
    } finally { vi.useRealTimers(); }
  });

  it("leaves a file it cannot read alone", () => {
    const path = join(ROOT, "bad", "ignored-dms.json");
    mkdirSync(join(ROOT, "bad"), { recursive: true });
    for (const bad of ["not json", "null", "{}", '{"telegram":"damaged"}', '{"telegram":[{"id":1}]}']) {
      writeFileSync(path, bad);
      new IgnoredDmRecorder(path, () => 0, 0).record("telegram", "111", 1);
      expect(readFileSync(path, "utf8")).toBe(bad);
    }
  });

  it("records only Telegram private chats (a user ID)", () => {
    const path = join(ROOT, "b", "ignored-dms.json");
    const rec = new IgnoredDmRecorder(path, () => 0, 0);
    rec.record("imessage", "any;-;+15555550123", 1);
    rec.record("telegram", "-1001234", 1);
    expect(readIgnoredDms(path).telegram).toEqual([]);
  });

  it("shows the last day's senders and says what to do", () => {
    const now = 48 * 3_600_000;
    const recent = recentIgnoredTelegramDms({ telegram: [{ id: "555", lastSeenAt: now - 60_000 }, { id: "666", lastSeenAt: 1 }] }, now);
    expect(recent.map((e) => e.id)).toEqual(["555"]);
    expect(describeIgnoredTelegramDms(recent)?.fix).toContain("your Telegram user ID is 555");
    expect(describeIgnoredTelegramDms([])).toBeNull();
    const lines = renderIgnoredTelegramDms(recent, now);
    expect(lines[0]).toContain("Telegram user ID 555");
    expect(lines[1]).toContain("`tomo config` → Owner");
  });
});
