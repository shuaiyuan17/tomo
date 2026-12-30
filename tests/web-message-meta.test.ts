import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { channelLabel, dayDividers, dayLabel, messageDateTime, messageTime, metaShown, previousShown } from "../web/src/message-meta.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHistory, RecordedMessage, rowHidden } from "../web/src/conversation-rows.js";
import { reactionState } from "../web/src/reactions.js";
import { formatReactionMarker } from "../src/channels/text-utils.js";
import type { HistoryMessage } from "../src/web/protocol.js";
import { rowStamps, type ChatRow } from "../web/src/chat-rows.js";
import type { ToolBlock } from "../web/src/inline-tools.js";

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
    expect(readFileSync(resolve(web, "conversation.tsx"), "utf8")).toMatch(/metaProps\(shownBefore\[index\], message\)/);
    const rows = readFileSync(resolve(web, "conversation-rows.tsx"), "utf8");
    expect(rows).toMatch(/title=\{messageDateTime\(message\.timestamp\)\}/);
    expect(rows).toMatch(/!showTime && quiet/);
    expect(rows).toMatch(/!showChannel && quiet/);
    expect(rows).toMatch(/const quiet = "fade-0 [^"]*group-hover\/message:fade-100 group-focus-within\/message:fade-100"/);
    // A quiet time after a shown channel: no gap between the name and the channel.
    expect(rows).toMatch(/!showTime && showChannel \? \[channel, time\] : \[time, channel\]/);
  });
});

describe("meta compares with the row above that shows", () => {
  const m = (id: string, role: HistoryMessage["role"], content: string, minute: number, channel: string): HistoryMessage =>
    ({ id, role, content, channel, timestamp: at(2026, 11, 15, 9, minute) });
  /** What each message's meta line shows outright, with the conversation's own hidden rows left out. */
  const shown = (messages: HistoryMessage[]) => {
    const parsed = parseHistory(messages);
    const pilled = reactionState(messages, [], {}, false, true).pilled;
    const before = previousShown(messages, (i) => rowHidden(messages[i].role, parsed[i].parsed, pilled.has(messages[i].id), false));
    return messages.map((message, i) => metaShown(before[i], message));
  };
  it("a tapback said by its pill does not count: the next message on its channel still names it", () => {
    const list = [
      m("1", "assistant", "Booked for Friday.", 0, "telegram"),
      m("2", "user", formatReactionMarker("like", "Booked for Friday."), 1, "imessage"),
      m("3", "user", "and the hotel?", 2, "imessage"),
    ];
    expect(shown(list)[2]).toEqual({ time: false, channel: true });
  });
  it("nor does Tomo's silence after one: a time gap is measured from what shows", () => {
    const list = [
      m("1", "assistant", "Booked for Friday.", 0, "web"),
      m("2", "user", formatReactionMarker("like", "Booked for Friday."), 6, "web"),
      m("3", "assistant", "NO_REPLY", 6, "web"),
      m("4", "user", "and the hotel?", 7, "web"),
    ];
    expect(shown(list)[3]).toEqual({ time: true, channel: false });
  });
  it("a tapback that shows (its message not loaded) still counts", () => {
    const list = [m("1", "user", formatReactionMarker("like", "Something long ago"), 0, "imessage"), m("2", "user", "and the hotel?", 1, "imessage")];
    expect(shown(list)[1]).toEqual({ time: false, channel: false });
  });
});

describe("Tomo's silence shows nothing", () => {
  const noop = () => {};
  const actions = { startReply: noop, react: noop, resend: noop, dismiss: noop, confirmDismiss: noop, showMessage: noop, choose: async () => {} };
  const render = (content: string, role: HistoryMessage["role"] = "assistant") => {
    const message: HistoryMessage = { id: "1", role, content, channel: "imessage", timestamp: 0 };
    return renderToStaticMarkup(createElement(RecordedMessage, { message, parsed: parseHistory([message])[0].parsed, reactions: [], showTime: true, showChannel: true,
      pilled: false, flash: false, confirming: false, receipts: false, agent: "Tomo", group: false, writable: true, live: false, sessionId: "s", actions }));
  };
  it("a plain NO_REPLY (after an ordinary message, nothing done) is no row, not a \"No reply\" line", () => {
    expect(render("NO_REPLY")).toBe("");
    expect(render("  NO_REPLY\n")).toBe("");
    expect(rowHidden("assistant", parseHistory([{ id: "1", role: "assistant", content: "NO_REPLY", channel: "web", timestamp: 0 }])[0].parsed, false, false)).toBe(true);
  });
  it("what a turn said still shows: a reply, an error it recorded, and the owner's own \"NO_REPLY\"", () => {
    expect(render("Sure, done.")).toContain("Sure, done.");
    expect(render("Sorry, something went wrong: overloaded")).toContain("overloaded");
    expect(render("NO_REPLY", "user")).toContain("NO_REPLY");
  });
  it("a silence never counts as a new message for the jump pill", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../web/src/conversation.tsx"), "utf8");
    expect(source).toMatch(/said\.filter\(\(m, i\) => !\(\(m\.role === "assistant" \|\| onItsQuestion\(m\)\) && hiddenRows\[i\]\)\)\.map\(messageKey\)/);
  });
});

describe("an empty row announces no day", () => {
  it("a silence after midnight (nothing on screen) takes the day before it: no divider over nothing, none stacked", () => {
    const now = at(2026, 11, 15, 10);
    const stamps = [{ at: at(2026, 11, 13, 23, 50) }, { at: at(2026, 11, 14, 0, 5), empty: true }, { at: at(2026, 11, 15, 9) }];
    expect(dayDividers(stamps, now, "en-US").after).toEqual([null, "Today", null]);
    // Last in the list: no "Today" for it at all.
    expect(dayDividers(stamps.slice(0, 2), now, "en-US").after).toEqual([null, null]);
    // Without `empty` it would have been announced.
    expect(dayDividers([stamps[0], { at: stamps[1].at }], now, "en-US").after).toEqual(["Yesterday", null]);
  });

  it("first on the page, it takes the day of the first row that shows: one divider above the rows, none stacked after it", () => {
    const now = at(2026, 11, 15, 10);
    const stamps = [{ at: at(2026, 11, 13, 23, 50), empty: true }, { at: at(2026, 11, 15, 9) }, { at: at(2026, 11, 15, 9, 5) }];
    expect(dayDividers(stamps, now, "en-US")).toEqual({ first: "Today", after: [null, null, null] });
    // Two of them, then a late row.
    expect(dayDividers([stamps[0], { ...stamps[0] }, { late: true }], now, "en-US")).toEqual({ first: "Today", after: [null, null, null] });
  });

  it("a page of nothing but empty rows announces no day at all", () => {
    const now = at(2026, 11, 15, 10);
    expect(dayDividers([{ at: at(2026, 11, 13, 9), empty: true }, { at: at(2026, 11, 14, 9), empty: true }], now, "en-US")).toEqual({ first: null, after: [null, null] });
  });

  it("the chat's rows: Tomo's silence with no tool calls is empty, one that carries tool calls or a message that shows is not", () => {
    const row = (id: string, role: HistoryMessage["role"], content: string, timestamp: number, tools = 0, left = 0): ChatRow => ({
      kind: "message", id, key: id, anchor: false, before: Array.from({ length: tools }, () => ({}) as ToolBlock), after: Array.from({ length: left }, () => ({}) as ToolBlock),
      message: { id, role, content, timestamp, channel: "imessage" },
    });
    const now = at(2026, 11, 15, 10);
    const rows = [row("1", "assistant", "NO_REPLY", at(2026, 11, 13, 23, 50)), row("2", "user", "ok", at(2026, 11, 15, 9)),
      row("3", "assistant", "NO_REPLY", at(2026, 11, 15, 9, 1), 1)];
    const hidden = (message: HistoryMessage) => rowHidden(message.role, parseHistory([message])[0].parsed, false, false);
    const stamps = rowStamps(rows, hidden);
    expect(stamps.map((stamp) => !!stamp.empty)).toEqual([true, false, false]);
    expect(dayDividers(stamps, now, "en-US")).toEqual({ first: "Today", after: [null, null, null] });
    // Silent, but it left something behind: that shows.
    expect(rowStamps([row("4", "assistant", "NO_REPLY", now, 0, 1)], hidden)).toEqual([{ at: now, empty: false }]);
    expect(rowStamps([{ kind: "live", id: "live", key: "live", anchor: false }], hidden)).toEqual([{ at: undefined, late: true }]);
  });
});
