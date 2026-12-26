import { describe, expect, it } from "vitest";
import { isAccountWideLimit, usageLimitResetAt, usageLimitResetOf } from "../src/agent/usage-limit-reset.js";

const LA = "America/Los_Angeles";
/** 2026-12-25 19:02:46 PST. */
const NOW = Date.parse("2026-12-26T03:02:46Z");
const at = (iso: string) => Date.parse(iso);

describe("usageLimitResetAt", () => {
  it("reads the time of day in the zone the line names", () => {
    expect(usageLimitResetAt("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)", NOW, "UTC")).toBe(at("2026-12-26T06:30:00Z"));
    expect(usageLimitResetAt("You've hit your session limit · resets 3:10pm (America/Los_Angeles)", at("2026-07-04T20:00:00Z"), "UTC")).toBe(at("2026-07-04T22:10:00Z"));
    expect(usageLimitResetAt("You've hit your limit · resets 12am (Asia/Kolkata)", at("2026-12-26T10:00:00Z"), "UTC")).toBe(at("2026-12-26T18:30:00Z"));
    expect(usageLimitResetAt("You've hit your limit · resets 12:15pm (Europe/Berlin)", at("2026-12-26T08:00:00Z"), "UTC")).toBe(at("2026-12-26T11:15:00Z"));
  });

  it("takes the machine's zone when the line names none", () => {
    expect(usageLimitResetAt("You've hit your limit · resets 5pm", at("2026-12-26T18:00:00Z"), LA)).toBe(at("2026-12-27T01:00:00Z"));
  });

  it("a time already well past today is tomorrow's; one just past is the reset that just happened", () => {
    // 11:50pm, "resets 3:30am": tomorrow's.
    expect(usageLimitResetAt("You've hit your 5-hour limit · resets 3:30am (America/Los_Angeles)", at("2026-12-26T07:50:00Z"), "UTC")).toBe(at("2026-12-26T11:30:00Z"));
    // 3:31am, "resets 3:30am": a minute ago, not in 24 hours.
    expect(usageLimitResetAt("You've hit your 5-hour limit · resets 3:30am (America/Los_Angeles)", at("2026-12-26T11:31:00Z"), "UTC")).toBe(at("2026-12-26T11:30:00Z"));
    // 4:01am: past the grace, so the next one.
    expect(usageLimitResetAt("You've hit your 5-hour limit · resets 3:30am (America/Los_Angeles)", at("2026-12-26T12:01:00Z"), "UTC")).toBe(at("2026-12-27T11:30:00Z"));
  });

  it("reads a date, and puts one months back in next year", () => {
    expect(usageLimitResetAt("You've hit your weekly limit · resets Dec 28, 6am (America/Los_Angeles)", NOW, "UTC")).toBe(at("2026-12-28T14:00:00Z"));
    expect(usageLimitResetAt("You've hit your weekly limit · resets Dec 28 at 6am (America/Los_Angeles)", NOW, "UTC")).toBe(at("2026-12-28T14:00:00Z"));
    expect(usageLimitResetAt("You've hit your weekly limit · resets Jan 2, 9:05am (America/Los_Angeles)", NOW, "UTC")).toBe(at("2027-01-02T17:05:00Z"));
  });

  it("crosses a daylight-saving change with the offset the reset has, not the one now has", () => {
    // 2026-03-07 23:00 PST; the clocks go forward at 2am on the 8th.
    expect(usageLimitResetAt("You've hit your limit · resets 4am (America/Los_Angeles)", at("2026-03-08T07:00:00Z"), "UTC")).toBe(at("2026-03-08T11:00:00Z"));
  });

  it("names no time for text it cannot read", () => {
    for (const t of [
      "You've hit your 5-hour limit",
      "You've hit your limit · resets soon",
      "You've hit your limit · resets 25:00pm",
      "You've hit your limit · resets 13pm",
      "You've hit your limit · resets 5pm (Mars/Olympus_Mons)",
      "API Error: 429 rate_limit_error",
      "",
    ]) expect(usageLimitResetAt(t, NOW, LA), t).toBeUndefined();
  });

  it("the SDK's reset time comes first, the error line's second, and neither is none", () => {
    const line = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    expect(usageLimitResetOf({ detail: line, resetsAt: 1_900_000_000_000 }, NOW)).toBe(1_900_000_000_000);
    expect(usageLimitResetOf({ detail: line }, NOW)).toBe(usageLimitResetAt(line, NOW));
    expect(usageLimitResetOf({ detail: line, resetsAt: Number.NaN }, NOW)).toBe(usageLimitResetAt(line, NOW));
    expect(usageLimitResetOf({ detail: "API Error: 429 rate limited" }, NOW)).toBeUndefined();
  });

  it("only the windows every model shares are account-wide", () => {
    for (const w of ["five_hour", "seven_day"]) expect(isAccountWideLimit(w), w).toBe(true);
    for (const w of ["seven_day_opus", "seven_day_sonnet", "overage", "some_new_window", "", undefined]) expect(isAccountWideLimit(w), String(w)).toBe(false);
  });
});
