import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { channelLabel, dayDividers, dayLabel, messageDateTime, messageTime, metaShown } from "../web/src/message-meta.js";

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const now = at(2026, 11, 15, 10);

describe("message meta line", () => {
  it("names channels as their products spell them", () => {
    expect(channelLabel("web")).toBe("Web");
    expect(channelLabel("imessage")).toBe("iMessage");
    expect(channelLabel("telegram")).toBe("Telegram");
    expect(channelLabel("signal")).toBe("Signal");
    expect(channelLabel(undefined)).toBe("");
  });
  it("shows the hour without a leading zero", () => {
    expect(messageTime(at(2026, 11, 15, 6, 5), "en-US")).toBe("6:05 AM");
  });
  it("follows a system time-zone change within a minute (cached formatters)", () => {
    const saved = process.env.TZ;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(at(2026, 11, 15, 9));
      process.env.TZ = "UTC";
      const stamp = Date.UTC(2026, 10, 15, 6, 5);
      expect(messageTime(stamp, "en-US")).toBe("6:05 AM");
      process.env.TZ = "Asia/Tokyo";
      vi.setSystemTime(Date.now() + 61_000);
      expect(messageTime(stamp, "en-US")).toBe("3:05 PM");
      expect(messageTime(stamp, "en-US")).toBe(new Date(stamp).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }));
    } finally {
      vi.useRealTimers();
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
  it("formats exactly as toLocaleTimeString / toLocaleString do (cached formatters)", () => {
    for (const locale of [undefined, "en-US", "en-GB", "de-DE", "ja-JP", "zh-CN"]) {
      for (const stamp of [at(2026, 1, 1, 0, 0), at(2026, 11, 15, 6, 5), at(2025, 7, 4, 23, 59)]) {
        expect(messageTime(stamp, locale)).toBe(new Date(stamp).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }));
        expect(messageDateTime(stamp, locale)).toBe(new Date(stamp).toLocaleString(locale,
          { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }));
      }
    }
  });
});

describe("day dividers", () => {
  it("words a day relative to today", () => {
    expect(dayLabel(at(2026, 11, 15, 0, 1), now, "en-US")).toBe("Today");
    expect(dayLabel(at(2026, 11, 14, 23, 59), now, "en-US")).toBe("Yesterday");
    expect(dayLabel(at(2026, 11, 11), now, "en-US")).toBe("Wednesday");
    expect(dayLabel(at(2026, 11, 1), now, "en-US")).toBe("Sun, Nov 1");
    expect(dayLabel(at(2025, 12, 30), now, "en-US")).toBe("Tue, Dec 30, 2025");
  });
  it("names the first row's day above the rows and puts each change of day at the END of the earlier row", () => {
    const yesterday = at(2026, 11, 14, 22);
    expect(dayDividers([{ at: yesterday }, { at: yesterday + 60_000 }, { at: at(2026, 11, 15, 1) }], now, "en-US"))
      .toEqual({ first: "Yesterday", after: [null, "Today", null] });
    // A row without a time (live content) takes the next timed row's day, else now.
    expect(dayDividers([{ at: yesterday }, {}], now, "en-US")).toEqual({ first: "Yesterday", after: ["Today", null] });
    expect(dayDividers([], now)).toEqual({ first: null, after: [] });
  });
  it("prepending a page never changes an existing row: only the label above the rows changes", () => {
    const shown = [{ at: at(2026, 11, 14, 9) }, { at: at(2026, 11, 15, 9) }];
    const before = dayDividers(shown, now, "en-US");
    // An earlier page that ends on the same day as the first shown row …
    const same = dayDividers([{ at: at(2026, 11, 14, 8) }, ...shown], now, "en-US");
    // … or on an earlier day: the new row carries the divider, at its end.
    const earlier = dayDividers([{ at: at(2026, 11, 13, 8) }, ...shown], now, "en-US");
    expect(same.after.slice(1)).toEqual(before.after);
    expect(earlier.after.slice(1)).toEqual(before.after);
    expect([same.after[0], earlier.after[0], earlier.first]).toEqual([null, "Yesterday", "Friday"]);
  });
  it("a late (pending / live) row never announces a day earlier than the row before it", () => {
    // An interrupted request from Monday, kept after today's history: no "Today … Monday … Today".
    const monday = at(2026, 11, 9, 9);
    expect(dayDividers([{ at: at(2026, 11, 15, 8) }, { at: monday, late: true }, {}], now, "en-US"))
      .toEqual({ first: "Today", after: [null, null, null] });
    // A late row on a later day still gets its divider; a history row is never moved.
    expect(dayDividers([{ at: at(2026, 11, 14, 8) }, { at: at(2026, 11, 15, 8), late: true }], now, "en-US").after).toEqual(["Today", null]);
    expect(dayDividers([{ at: at(2026, 11, 15, 8) }, { at: monday }], now, "en-US").after).toEqual(["Monday", null]);
  });
});

describe("repeated meta stays quiet", () => {
  const msg = (timestamp: number, channel = "web") => ({ timestamp, channel });
  it("a run of messages in the same minutes on the same channel shows its time and channel once", () => {
    const first = msg(at(2026, 11, 15, 9, 54));
    expect(metaShown(undefined, first)).toEqual({ time: true, channel: true });
    expect(metaShown(first, msg(at(2026, 11, 15, 9, 54)))).toEqual({ time: false, channel: false });
    expect(metaShown(first, msg(at(2026, 11, 15, 9, 58)))).toEqual({ time: false, channel: false });
  });
  it("the time shows again after a pause of five minutes or a new day; the channel when it changes", () => {
    const first = msg(at(2026, 11, 15, 9, 54));
    expect(metaShown(first, msg(at(2026, 11, 15, 9, 59)))).toEqual({ time: true, channel: false });
    expect(metaShown(msg(at(2026, 11, 14, 23, 59)), msg(at(2026, 11, 15, 0, 1)))).toEqual({ time: true, channel: false });
    expect(metaShown(first, msg(at(2026, 11, 15, 9, 55), "telegram"))).toEqual({ time: false, channel: true });
    expect(metaShown(msg(at(2026, 11, 15, 9, 55), "imessage"), msg(at(2026, 11, 15, 9, 55), "iMessage"))).toEqual({ time: false, channel: false });
  });
  it("the conversation hands each row what to show, and what it leaves out still shows on hover with the full date in the tooltip", () => {
    const web = resolve(import.meta.dirname, "../web/src");
    expect(readFileSync(resolve(web, "conversation.tsx"), "utf8")).toMatch(/metaProps\(history\.messages\[index - 1\], message\)/);
    const rows = readFileSync(resolve(web, "conversation-rows.tsx"), "utf8");
    expect(rows).toMatch(/title=\{messageDateTime\(message\.timestamp\)\}/);
    expect(rows).toMatch(/!showTime && quiet/);
    expect(rows).toMatch(/!showChannel && quiet/);
    expect(rows).toMatch(/const quiet = "opacity-0 [^"]*group-hover\/message:opacity-100 group-focus-within\/message:opacity-100"/);
    // A quiet time after a shown channel: no gap between the name and the channel.
    expect(rows).toMatch(/!showTime && showChannel \? \[channel, time\] : \[time, channel\]/);
  });
});
