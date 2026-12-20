import { describe, expect, it } from "vitest";
import { draftOf, localDateTime, scheduleOfDraft } from "../web/src/cron-form.js";

/** The Cron page's schedule fields (web/src/cron-form.ts): a job's schedule as fields, and back. */
const NOW = new Date(2026, 5, 10, 14, 25);

describe("draftOf", () => {
  it("starts a new job daily at 9, with a one-shot time on the next hour", () => {
    expect(draftOf(undefined, NOW)).toMatchObject({ mode: "days", time: "09:00", days: [0, 1, 2, 3, 4, 5, 6], at: "2026-06-10T15:00", every: "1", unit: "hours" });
  });

  it("reads the common cron shapes as days and a time, keeping the zone", () => {
    expect(draftOf({ kind: "cron", expr: "30 8 * * 1-5", tz: "Asia/Tokyo" })).toMatchObject({ mode: "days", time: "08:30", days: [1, 2, 3, 4, 5], tz: "Asia/Tokyo" });
    expect(draftOf({ kind: "cron", expr: "0 21 * * 0,6" })).toMatchObject({ mode: "days", time: "21:00", days: [0, 6] });
    expect(draftOf({ kind: "cron", expr: "5 7 * * 7" })).toMatchObject({ mode: "days", days: [0] });
  });

  it("leaves any other expression as typed", () => {
    for (const expr of ["*/15 * * * *", "0 9 1 * *", "0 9 * * MON", "0 0 9 * * *"]) expect(draftOf({ kind: "cron", expr })).toMatchObject({ mode: "custom", expr });
  });

  it("reads an interval in its largest whole unit", () => {
    expect(draftOf({ kind: "every", everyMs: 2 * 86_400_000 })).toMatchObject({ mode: "every", every: "2", unit: "days" });
    expect(draftOf({ kind: "every", everyMs: 90 * 60_000 })).toMatchObject({ mode: "every", every: "90", unit: "minutes" });
  });

  it("shows an instant in the reader's zone, and a time without an offset as written", () => {
    const instant = new Date(2026, 6, 1, 18, 45);
    expect(draftOf({ kind: "at", at: instant.toISOString() })).toMatchObject({ mode: "once", at: localDateTime(instant) });
    expect(draftOf({ kind: "at", at: "2026-07-01T09:00" })).toMatchObject({ mode: "once", at: "2026-07-01T09:00" });
  });
});

describe("scheduleOfDraft", () => {
  const base = draftOf(undefined, NOW);
  it("writes days and a time as a cron expression: every day, weekdays, some", () => {
    expect(scheduleOfDraft({ ...base, time: "07:05" })).toEqual({ schedule: { kind: "cron", expr: "5 7 * * *" } });
    expect(scheduleOfDraft({ ...base, days: [5, 1, 3, 2, 4] })).toEqual({ schedule: { kind: "cron", expr: "0 9 * * 1-5" } });
    expect(scheduleOfDraft({ ...base, days: [6, 0] })).toEqual({ schedule: { kind: "cron", expr: "0 9 * * 0,6" } });
    expect(scheduleOfDraft({ ...base, tz: "Asia/Tokyo" })).toEqual({ schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Tokyo" } });
  });

  it("sends a one-shot with the reader's offset, so it is the instant they picked", () => {
    const result = scheduleOfDraft({ ...base, mode: "once", at: "2026-06-11T08:30" }, NOW.getTime());
    expect(result).toMatchObject({ schedule: { kind: "at" } });
    const at = (result as { schedule: { at: string } }).schedule.at;
    expect(at).toMatch(/^2026-06-11T08:30:00[+-]\d{2}:\d{2}$/);
    expect(Date.parse(at)).toBe(new Date(2026, 5, 11, 8, 30).getTime());
  });

  it("writes an interval in milliseconds", () => {
    expect(scheduleOfDraft({ ...base, mode: "every", every: "3", unit: "hours" })).toEqual({ schedule: { kind: "every", everyMs: 3 * 3_600_000 } });
    expect(scheduleOfDraft({ ...base, mode: "every", every: "366", unit: "days" })).toEqual({ schedule: { kind: "every", everyMs: 366 * 86_400_000 } });
  });

  it.each([
    ["a time that has passed", { mode: "once", at: "2026-06-10T14:00" }, "past"],
    ["no date", { mode: "once", at: "" }, "at"],
    ["no day", { days: [] }, "days"],
    ["no time", { time: "" }, "time"],
    ["a zero interval", { mode: "every", every: "0" }, "every"],
    ["a fraction", { mode: "every", every: "1.5" }, "every"],
    ["more than 366 days", { mode: "every", every: "367", unit: "days" }, "every"],
    ["three fields", { mode: "custom", expr: "0 9 *" }, "expr"],
    ["text", { mode: "custom", expr: "every morning" }, "expr"],
  ] as const)("refuses %s", (_name, change, problem) => {
    expect(scheduleOfDraft({ ...base, ...change } as typeof base, NOW.getTime())).toEqual({ problem });
  });

  it("gives back what it read, for every shape it can show", () => {
    for (const schedule of [{ kind: "cron", expr: "30 8 * * 1-5" }, { kind: "cron", expr: "0 21 * * 0,6", tz: "Europe/Paris" }, { kind: "cron", expr: "*/15 * * * *" }, { kind: "every", everyMs: 5_400_000 }] as const) {
      expect(scheduleOfDraft(draftOf(schedule))).toEqual({ schedule });
    }
  });
});
