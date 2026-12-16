import { describe, expect, it } from "vitest";
import { formatWhen } from "../web/src/study-data.js";
import { hourLabel } from "../web/src/cost.js";
import { formatUntil } from "../web/src/scheduled.js";
import { formatElapsed } from "../web/src/tasks.js";
import { formatAge } from "../web/src/i18n/format.js";

/** One hand writes every time in the app: a numeric hour in the locale's own hour cycle, spans in the one short unit form. */
describe("times read alike across the app", () => {
  const now = new Date(2026, 11, 9, 21, 0).getTime();
  it("the Study's times have a numeric hour, like the chat's (8:36 AM, never 08:36 AM)", () => {
    expect(formatWhen(new Date(2026, 11, 9, 8, 36).getTime(), now, "en-US")).toBe("8:36 AM");
    expect(formatWhen(new Date(2026, 11, 2, 9, 5).getTime(), now, "en-US")).toBe("Dec 2, 9:05 AM");
    expect(formatWhen(new Date(2025, 11, 2, 9, 5).getTime(), now, "en-US")).toBe("Dec 2, 2025, 9:05 AM");
  });
  it("the Cost page's busiest hour follows the locale's hour cycle", () => {
    expect(hourLabel(8, "en-US")).toBe("8:00 AM");
    expect(hourLabel(20, "en-US")).toBe("8:00 PM");
    expect(hourLabel(20, "en-GB")).toBe("20:00");
  });
  it("a span until a job is written like a task's clock (2h, 12m: no space before the unit)", () => {
    expect(formatUntil(now + 2 * 3_600_000 + 60_000, now - 3 * 3_600_000, "en-US")).toMatch(/^in \d+h$/);
    expect(formatUntil(now + 12 * 60_000, now, "en-US")).toBe("in 12m");
    expect(formatElapsed(2 * 3_600_000 + 14 * 60_000)).toBe("2h 14m");
  });
  it("how long ago a sub-session was active is one whole unit, up to weeks", () => {
    const hour = 60, day = 24 * hour;
    expect([1, 59, hour, day - 1, day, 7 * day - 1, 7 * day, 20 * day, 400 * day].map(formatAge)).toEqual(["1m", "59m", "1h", "23h", "1d", "6d", "1w", "2w", "57w"]);
  });
});
