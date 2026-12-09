import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describeIgnoredTelegramDms, readIgnoredDms, recentIgnoredTelegramDms, recordIgnoredDm } from "../src/ignored-dms.js";
import { renderIgnoredTelegramDms } from "../src/cli/status.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-ignored-dms-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// A mistyped owner Telegram ID used to look like a bot that never answers:
// the reason was only in the log.
describe("ignored Telegram DMs, for tomo status / doctor", () => {
  it("keeps the latest few senders, newest first, one entry each", () => {
    const path = join(ROOT, "a", "ignored-dms.json");
    expect(readIgnoredDms(path)).toEqual({ telegram: [] });
    recordIgnoredDm(path, "telegram", "111", 1);
    recordIgnoredDm(path, "telegram", "222", 2);
    recordIgnoredDm(path, "telegram", "111", 3);
    recordIgnoredDm(path, "telegram", "333", 4);
    recordIgnoredDm(path, "telegram", "444", 5);
    expect(readIgnoredDms(path).telegram).toEqual([
      { id: "444", lastSeenAt: 5 }, { id: "333", lastSeenAt: 4 }, { id: "111", lastSeenAt: 3 },
    ]);
  });

  it("records only Telegram private chats (a user ID)", () => {
    const path = join(ROOT, "b", "ignored-dms.json");
    recordIgnoredDm(path, "imessage", "any;-;+15555550123", 1);
    recordIgnoredDm(path, "telegram", "-1001234", 1);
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
