import { describe, expect, it, vi } from "vitest";
import { classifyTurnError, isContextOverflowError, isUsageLimitError } from "../src/agent/api-errors.js";
import {
  OWNER_NOTICE_WINDOW_MS,
  OwnerErrorNotifier,
  errorExcerpt,
  localIsoTime,
  type SuppressedErrorReport,
} from "../src/agent/owner-error-notice.js";
import { raw } from "../src/i18n/index.js";

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const SAFEGUARD = "API Error: Example Model's safeguards flagged this message (https://example.invalid). Details follow.\n\nRequest ID: req_1";

describe("isContextOverflowError", () => {
  it("matches the CLI's own refusal (local or relayed) and the API's context-length errors, nothing else", () => {
    for (const t of [
      "Prompt is too long",
      "Prompt is too long · the request is ~1012000 tokens (limit 1000000) and this conversation's own content is most of it.",
      "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 1012345 tokens > 1000000 maximum\"}}",
      "API Error: 400 input length exceeds the context window",
    ]) expect(isContextOverflowError(t), t).toBe(true);
    for (const t of ["API Error: 529 Overloaded", "The prompt is too long to read, said the owner", "Failed to authenticate"]) {
      expect(isContextOverflowError(t), t).toBe(false);
    }
  });
});

describe("classifyTurnError", () => {
  it("recognises the classes it gives recovery hints for", () => {
    expect(classifyTurnError(SAFEGUARD)).toBe("safeguard");
    expect(classifyTurnError("Failed to authenticate. API Error: 401 {\"type\":\"error\"}")).toBe("auth");
    expect(classifyTurnError("API Error: 401 OAuth token has expired")).toBe("auth");
    expect(classifyTurnError("You've hit your limit · resets 5pm")).toBe("usage-limit");
    expect(classifyTurnError("API Error: 529 overloaded")).toBe("transient");
    expect(classifyTurnError("Something went wrong")).toBe("other");
  });

  it("takes a 429 that is not the plan's limit, and a 5xx, for transient trouble", () => {
    for (const t of [
      "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.",
      "API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.",
      "API Error: Request rejected (429) · This request would exceed the rate limit for your organization of 50,000 input tokens per minute.",
      "API Error: Server is temporarily limiting requests (not your usage limit) · Number of concurrent connections has exceeded your rate limit.",
      "API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}",
    ]) {
      expect(isUsageLimitError(t), t).toBe(false);
      expect(classifyTurnError(t), t).toBe("transient");
    }
  });

  it("recognises a usage limit whatever window the CLI names", () => {
    for (const t of [
      "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)",
      "You've hit your weekly limit · resets Dec 28, 6am (America/Los_Angeles)",
      "You've hit your limit · resets 5pm",
      "You've hit your session limit · resets 3:10pm (America/Los_Angeles)",
      "You\u2019ve hit your 7-day limit",
      "You've hit your Opus weekly limit · resets Mon 9am",
      "  You've hit your 5-hour limit\n",
    ]) {
      expect(isUsageLimitError(t), t).toBe(true);
      expect(classifyTurnError(t), t).toBe("usage-limit");
    }
  });

  it("does not take other text for a usage limit", () => {
    for (const t of [
      "You've hit your daily limit on Twitter; it resets at midnight UTC, so try again tomorrow.",
      "You've hit the limit of what the free plan allows.",
      "You've hit your credit card limit for this month.",
      "You’ve hit the rate limit on GitHub's API.",
      "You've hit your weekly limit. Try again on Monday.",
      "You've hit your stride",
      "You've hit your head on the upper limit",
      "You've hit your limitless potential",
      "You've hit a wall · resets 5pm",
      "The model said: You've hit your 5-hour limit",
      "Something went wrong while I was working on that and the turn stopped early.",
      "",
    ]) {
      expect(isUsageLimitError(t), t).toBe(false);
      expect(classifyTurnError(t), t).toBe("other");
    }
  });

  it("takes the typed API error ahead of the text, and the text when there is none", () => {
    // The plan's limit by the CLI's mark, whatever the words; a 429 without it is a short rate limit.
    expect(classifyTurnError("A limit worded some new way", { kind: "rate_limit", planLimit: true })).toBe("usage-limit");
    expect(classifyTurnError("A limit worded some new way", { kind: "rate_limit" })).toBe("transient");
    // With no mark, the plan's own line still names it (a CLI that does not send the mark).
    expect(classifyTurnError("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)", { kind: "rate_limit" })).toBe("usage-limit");
    expect(classifyTurnError("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)", { kind: "unknown" })).toBe("usage-limit");
    expect(classifyTurnError("Worded some new way", { kind: "overloaded" })).toBe("transient");
    expect(classifyTurnError("Worded some new way", { kind: "server_error" })).toBe("transient");
    expect(classifyTurnError("Worded some new way", { kind: "invalid_request" })).toBe("other");
    // A safeguard refusal or a refused login keeps its own class and recovery line.
    expect(classifyTurnError(SAFEGUARD, { kind: "rate_limit", planLimit: true })).toBe("safeguard");
    expect(classifyTurnError("API Error: 401 OAuth token has expired", { kind: "rate_limit", planLimit: true })).toBe("auth");
  });

  it("excerpts the first non-empty line, truncated", () => {
    expect(errorExcerpt("\n  first line  \nsecond")).toBe("first line");
    expect(errorExcerpt("x".repeat(500))).toHaveLength(200);
  });
});

describe("OwnerErrorNotifier", () => {
  function make(enabled = true) {
    let now = 1_000_000;
    const sent: string[] = [];
    let failSend = false;
    const notifier = new OwnerErrorNotifier({
      send: async (text) => {
        if (failSend) throw new Error("no channel");
        sent.push(text);
      },
      enabled: () => enabled,
      now: () => now,
    });
    return {
      notifier,
      sent,
      advance: (ms: number) => { now += ms; },
      setFailSend: (v: boolean) => { failSend = v; },
    };
  }
  const report = (overrides: Partial<SuppressedErrorReport> = {}): SuppressedErrorReport => ({
    noticeKey: "imessage:group-a",
    label: raw("group imessage:group-a"),
    turnKind: raw("A message turn"),
    detail: SAFEGUARD,
    sdkSessionId: "sid-1",
    ...overrides,
  });

  it("says the error was kept out of the chat, except in a space's own feed, where it is shown", async () => {
    const h = make();
    await h.notifier.report(report({ noticeKey: "dm:alex", deliverTo: "dm:alex", label: raw("this DM") }));
    await h.notifier.report(report({ noticeKey: "space:c1", deliverTo: "space:c1", label: raw("this space") }));
    expect(h.sent.map((text) => text.split("\n")[0])).toEqual([
      "⚠️ A message turn in this DM failed; the error was kept out of that chat.",
      "⚠️ A message turn in this space failed.",
    ]);
  });

  it("sends once per (session, class) per window and counts what it folded in", async () => {
    const h = make();
    expect(await h.notifier.report(report())).toBe(true);
    expect(await h.notifier.report(report())).toBe(false);
    expect(await h.notifier.report(report())).toBe(false);
    // Different group, and different class, each get their own window.
    expect(await h.notifier.report(report({ noticeKey: "imessage:group-b" }))).toBe(true);
    expect(await h.notifier.report(report({ detail: "API Error: 529 overloaded" }))).toBe(true);
    expect(h.sent).toHaveLength(3);

    h.advance(OWNER_NOTICE_WINDOW_MS - 1);
    expect(await h.notifier.report(report())).toBe(false);
    h.advance(1);
    expect(await h.notifier.report(report())).toBe(true);
    expect(h.sent[3]).toContain("happened 3 more times there since the last notice");
    expect(h.sent[3]).toContain("tomo lcm compact --session-id sid-1");

    // The count resets once reported.
    h.advance(OWNER_NOTICE_WINDOW_MS);
    expect(await h.notifier.report(report())).toBe(true);
    expect(h.sent[4]).not.toContain("more time");
  });

  it("names a usage limit and its reset time once, and folds the failures that follow into the next notice", async () => {
    const h = make();
    const limit = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    expect(await h.notifier.report(report({ detail: limit, apiError: { kind: "rate_limit", planLimit: true } }))).toBe(true);
    for (let i = 0; i < 11; i++) expect(await h.notifier.report(report({ detail: limit, apiError: { kind: "rate_limit", planLimit: true } }))).toBe(false);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("Kind: usage limit reached");
    expect(h.sent[0]).toContain(limit);
    expect(h.sent[0]).toContain("wait for the usage window to reset");
    // The same text without the typed error (an error-shaped reply) lands in the same window.
    expect(await h.notifier.report(report({ detail: limit }))).toBe(false);
  });

  it("words a short rate limit or an overload as passing, not as a usage limit", async () => {
    const h = make();
    const busy = "API Error: Server is temporarily limiting requests (not your usage limit) · Number of concurrent connections has exceeded your rate limit.";
    expect(await h.notifier.report(report({ detail: busy, apiError: { kind: "rate_limit" } }))).toBe(true);
    expect(h.sent[0]).toContain("Kind: temporary API trouble (rate limit or overload)");
    // With no wake armed, it says the turn is not run again, and where its message stays.
    expect(h.sent[0]).toContain("Tomo does not run this turn again: a message stays in the conversation for the next turn there");
    expect(h.sent[0]).not.toContain("usage window");
    // A 529 shares that class's window.
    expect(await h.notifier.report(report({ detail: "API Error: 529 Overloaded.", apiError: { kind: "server_error" } }))).toBe(false);
    // With a wake armed for its message, it says when that comes.
    expect(await h.notifier.report(report({ noticeKey: "imessage:group-b", detail: busy, apiError: { kind: "rate_limit" }, wakeArmed: "group" }))).toBe(true);
    expect(h.sent[1]).toContain("Recovery: none needed");
    expect(h.sent[1]).toContain("Tomo tries once more in about 10 minutes");
    // A task wake's retries: it keeps trying, less often, while the report is unread.
    expect(await h.notifier.report(report({ noticeKey: "dm:owner", detail: busy, apiError: { kind: "rate_limit" }, wakeArmed: "task" }))).toBe(true);
    expect(h.sent[2]).toContain("Tomo keeps trying while the task's report is unread");
    expect(h.sent[2]).not.toContain("does not run this turn again");
  });

  it("classes by the typed error when the text names nothing", async () => {
    const h = make();
    expect(await h.notifier.report(report({ detail: "Worded some new way", apiError: { kind: "rate_limit", planLimit: true } }))).toBe(true);
    expect(h.sent[0]).toContain("Kind: usage limit reached");
    expect(await h.notifier.report(report({ noticeKey: "k2", detail: "Worded some new way", apiError: { kind: "overloaded" } }))).toBe(true);
    expect(h.sent[1]).toContain("Kind: temporary API trouble");
    expect(await h.notifier.report(report({ noticeKey: "k3", detail: "Worded some new way" }))).toBe(true);
    expect(h.sent[2]).toContain("Kind: error");
  });

  it("does nothing when disabled", async () => {
    const h = make(false);
    expect(await h.notifier.report(report())).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it("does not burn the window on a failed send, and keeps the failure counted", async () => {
    const h = make();
    h.setFailSend(true);
    expect(await h.notifier.report(report())).toBe(false);
    h.setFailSend(false);
    expect(await h.notifier.report(report())).toBe(true);
    expect(h.sent[0]).toContain("happened 1 more time there since the last notice");
  });

  it("treats 'no owner target' (send resolves false) as a failed send", async () => {
    let reachable = false;
    const sent: string[] = [];
    const notifier = new OwnerErrorNotifier({
      send: async (text) => { if (!reachable) return false; sent.push(text); return true; },
      enabled: () => true,
    });
    expect(await notifier.report(report())).toBe(false);
    reachable = true;
    expect(await notifier.report(report())).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("fills the compact range from the last good turn to the failure, and warns the next turn may be refused", async () => {
    const h = make();
    const lastGood = new Date(2026, 9, 13, 9, 15, 0, 850).getTime();
    await h.notifier.report(report({ lastGoodTurnAt: lastGood }));
    expect(h.sent[0]).toContain(`--from-time ${localIsoTime(lastGood)} --to-time ${localIsoTime(1_000_000)}`);
    expect(localIsoTime(lastGood)).toMatch(/^2026-10-13T09:15:00\.850[+-]\d{2}:\d{2}$/);
    expect(new Date(localIsoTime(lastGood)).getTime()).toBe(lastGood);
    expect(h.sent[0]).toContain("the next turn there may still be refused");
    await h.notifier.report(report({ noticeKey: "other" }));
    expect(h.sent[1]).toContain("--from-time <time of the last turn that worked>");
  });

  it("does not repeat the CLI's 'Please run /login', which is only a message in the web chat", async () => {
    const h = make();
    await h.notifier.report(report({ detail: "Not logged in · Please run /login" }));
    expect(h.sent[0]).not.toContain("Please run /login");
    expect(h.sent[0]).toContain("Tomo isn't signed in to Claude");
    expect(h.sent[0]).toContain("tomo login");
    await h.notifier.report(report({ noticeKey: "k2", detail: "Invalid API key · Please run /login" }));
    expect(h.sent[1]).toContain("Invalid API key");
    expect(h.sent[1]).not.toContain("Please run /login");
  });

  it("gives an auth hint pointing at /login, and /rewind only for a dm-hosted turn", async () => {
    const h = make();
    await h.notifier.report(report({ detail: "Failed to authenticate. API Error: 401 x" }));
    expect(h.sent[0]).toContain("run `tomo login` on the Mac running Tomo, then `tomo restart`");
    await h.notifier.report(report({ noticeKey: "k2", rewindable: true }));
    expect(h.sent[1]).toContain("/rewind");
    await h.notifier.report(report({ noticeKey: "k3" }));
    expect(h.sent[2]).not.toContain("/rewind");
  });
});
