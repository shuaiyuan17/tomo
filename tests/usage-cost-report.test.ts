import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerReader, toCostRow } from "../src/usage/ledger-reader.js";
import { buildCostReport, type CostReportOptions } from "../src/usage/cost-report.js";
import { OTHER_SCHEDULED } from "../src/usage/other-scheduled.js";
import { localParts } from "../src/usage/local-time.js";
import { USAGE_SOURCES, type UsageLedgerRow } from "../src/usage/ledger.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-cost-report-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";

function row(ts: number | string, costUsd: number, extra: Partial<UsageLedgerRow> = {}): UsageLedgerRow {
  return { v: 1, ts: typeof ts === "string" ? Date.parse(ts) : ts, sessionKey: "dm:owner", source: "owner", costUsd,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, ...extra };
}
function write(file: string, rows: UsageLedgerRow[]) {
  writeFileSync(join(dir, file), rows.map((r) => JSON.stringify(r) + "\n").join(""));
}
function report(options: Partial<CostReportOptions> & Pick<CostReportOptions, "from" | "to">, reader = new LedgerReader(dir)) {
  return buildCostReport(reader, {
    timeZone: LA, now: Date.parse("2026-11-15T12:00:00-08:00"),
    describeSession: (key) => ({ label: key, kind: key.startsWith("dm:") ? "dm" : "group" }), ...options,
  });
}
const day = (r: ReturnType<typeof report>, date: string) => r.days.find((d) => d.date === date)!;

describe("Cost report: day boundaries", () => {
  it("splits days at the owner's local midnight, not UTC's", () => {
    // 23:59 and 00:01 Los Angeles time; both are Nov 11 in UTC.
    write("2026-11.ndjson", [row("2026-11-10T23:59:00-08:00", 1), row("2026-11-11T00:01:00-08:00", 2)]);
    const r = report({ from: "2026-11-10", to: "2026-11-11" });
    expect(day(r, "2026-11-10").costUsd).toBe(1);
    expect(day(r, "2026-11-11").costUsd).toBe(2);
    expect(r.hours[23].costUsd).toBe(1);
    expect(r.hours[0].costUsd).toBe(2);
  });

  it("moves the same rows to other days in another zone", () => {
    write("2026-11.ndjson", [row("2026-11-10T23:59:00-08:00", 1), row("2026-11-11T00:01:00-08:00", 2)]);
    // 16:59 and 17:01 on Nov 11 in Tokyo.
    const r = report({ from: "2026-11-10", to: "2026-11-11", timeZone: TOKYO });
    expect(day(r, "2026-11-10").costUsd).toBe(0);
    expect(day(r, "2026-11-11").costUsd).toBe(3);
    expect([r.hours[16].costUsd, r.hours[17].costUsd]).toEqual([1, 2]);
    expect(r.timeZone).toBe(TOKYO);
  });

  it("reads a range across month files, and a row filed under the writer's month lands on the owner's date", () => {
    write("2026-10.ndjson", [row("2026-10-31T23:30:00-07:00", 4)]);
    write("2026-11.ndjson", [row("2026-11-01T00:30:00-07:00", 5)]);
    const r = report({ from: "2026-10-31", to: "2026-11-01" });
    expect(r.days.map((d) => d.costUsd)).toEqual([4, 5]);
    expect(r.totals.costUsd).toBe(9);
    // In Tokyo both are Nov 1 — the October file still counts for it, even
    // when nothing else (the glance, the earliest file) asks for October.
    write("2026-08.ndjson", [row("2026-08-01T12:00:00-07:00", 1)]);
    const tokyo = report({ from: "2026-11-01", to: "2026-11-01", timeZone: TOKYO, now: Date.parse("2027-03-01T12:00:00Z") });
    expect(tokyo.days).toEqual([expect.objectContaining({ date: "2026-11-01", costUsd: 9, turns: 2 })]);
  });

  it("counts the hours of a DST day by the local clock", () => {
    // Nov 1 2026: 01:00–01:59 happens twice in Los Angeles.
    write("2026-11.ndjson", [row("2026-11-01T01:30:00-07:00", 1), row("2026-11-01T01:30:00-08:00", 2), row("2026-11-01T03:00:00-08:00", 4)]);
    const r = report({ from: "2026-11-01", to: "2026-11-01" });
    expect(r.hours[1]).toMatchObject({ costUsd: 3, turns: 2 });
    expect(r.hours[3].costUsd).toBe(4);
    expect(localParts(Date.parse("2026-03-08T03:30:00-07:00"), LA)).toEqual({ date: "2026-03-08", hour: 3 });
  });
});

describe("Cost report: breakdowns", () => {
  it("shows a turn that ran on OpenCode under its provider/model id, beside the Claude rows as they were", () => {
    const tokens = (costUsd: number) => ({ input: 100, output: 20, cacheRead: 10, cacheCreated: 0, webSearch: 0, costUsd });
    const claude = [row("2026-11-14T09:00:00-08:00", 2, { models: { "claude-opus-5-5": tokens(2) } })];
    write("2026-11.ndjson", claude);
    const before = report({ from: "2026-11-14", to: "2026-11-14" });
    write("2026-11.ndjson", [
      ...claude,
      // What OpencodeSession writes: the runtime, OpenCode's own session id, the model as provider/model, no cost on a subscription.
      row("2026-11-14T10:00:00-08:00", 0, { runtime: "opencode", sdkSessionId: "ses_abc", models: { "openai/gpt-6.1-sol": tokens(0) }, tokens: { input: 100, output: 20, cacheRead: 10, cacheCreated: 0 } }),
    ]);
    const r = report({ from: "2026-11-14", to: "2026-11-14" });
    expect(r.models.map((m) => [m.model, m.costUsd, m.turns, m.tokens.input])).toEqual([
      ["claude-opus-5-5", 2, 1, 100],
      ["openai/gpt-6.1-sol", 0, 1, 100],
    ]);
    expect(r.models[0]).toEqual(before.models[0]);
    expect(r.totals.costUsd).toBe(before.totals.costUsd);
    expect(r.sessions.map((s) => [s.label, s.costUsd])).toEqual([["dm:owner", 2]]);
  });

  it("merges a natively 1M model's [1m]-tagged id into its untagged row, counting a turn once", () => {
    const opus = (costUsd: number) => ({ input: 1, output: 1, cacheRead: 10, cacheCreated: 0, webSearch: 0, costUsd });
    write("2026-11.ndjson", [
      row("2026-11-14T09:00:00-08:00", 1, { models: { "claude-opus-5-5[1m]": opus(1) } }),
      row("2026-11-14T10:00:00-08:00", 2, { models: { "claude-opus-5-5": opus(2) } }),
      row("2026-11-14T11:00:00-08:00", 3, { models: { "claude-opus-5-5[1m]": opus(1), "claude-opus-5-5": opus(2) } }),
      row("2026-11-14T12:00:00-08:00", 4, { models: { "claude-sonnet-5[1m]": opus(4) } }),
    ]);
    const r = report({ from: "2026-11-14", to: "2026-11-14" });
    expect(r.models.map((m) => [m.model, m.costUsd, m.turns, m.tokens.cacheRead])).toEqual([
      ["claude-opus-5-5", 6, 3, 40],
      // An older model whose tag did change the context keeps its own row.
      ["claude-sonnet-5[1m]", 4, 1, 10],
    ]);
    expect(r.models.map((m) => m.byCategory.you)).toEqual([6, 4]);
  });

  it("splits each model by who started the turn, and models plus the unsplit rest add up to every category", () => {
    const m = (costUsd: number) => ({ input: 1, output: 1, cacheRead: 10, cacheCreated: 2, webSearch: 0, costUsd });
    // One turn of every source, $1, $2, $4, …: any source filed in the wrong category changes the sums.
    const rows = USAGE_SOURCES.map((source, i) => row(`2026-11-14T${String(i + 1).padStart(2, "0")}:00:00-08:00`, 2 ** i, {
      source, ...(source === "task" ? { sessionKey: "task:s1", taskId: "s1" } : {}),
      // A quarter of each turn on the second model.
      models: { "claude-opus-5-5": m(2 ** i * 0.75), "claude-haiku-5-5": m(2 ** i * 0.25) },
    }));
    write("2026-11.ndjson", [
      ...rows,
      // No split at all.
      row("2026-11-14T20:00:00-08:00", 5, { source: "cron", jobId: "j1", jobName: "brief" }),
      row("2026-11-14T21:00:00-08:00", 0, { noBaseline: true }),
      // A split that covers only part of the row.
      row("2026-11-14T22:00:00-08:00", 3, { source: "heartbeat", models: { "claude-opus-5-5": m(2) } }),
      // Thirds: what floats leave over is not a cost.
      row("2026-11-14T23:00:00-08:00", 0.3, { models: { "claude-opus-5-5": m(0.1), "claude-haiku-5-5": m(0.2) } }),
    ]);
    // The day's own report carries the same split.
    const r = report({ from: "2026-11-14", to: "2026-11-14" });
    const by = (source: string) => 2 ** USAGE_SOURCES.indexOf(source as never);
    const whole = { you: by("owner") + by("group"), background: by("heartbeat") + by("restart") + by("background"),
      scheduled: by("cron") + by("system") + by("delegate"), tasks: by("task") + by("task-relay") };
    const [opus, haiku] = r.models;
    expect([opus.model, haiku.model]).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
    expect(opus.byCategory).toEqual({ you: whole.you * 0.75 + 0.1, background: whole.background * 0.75 + 2, scheduled: whole.scheduled * 0.75, tasks: whole.tasks * 0.75 });
    expect(haiku.byCategory).toEqual({ you: whole.you * 0.25 + 0.2, background: whole.background * 0.25, scheduled: whole.scheduled * 0.25, tasks: whole.tasks * 0.25 });
    expect(r.unsplitByCategory).toEqual({ you: 0, background: 1, scheduled: 5, tasks: 0 });
    expect([r.unsplitCostUsd, r.unsplitTurns]).toEqual([6, 2]);
    for (const category of ["you", "background", "scheduled", "tasks"] as const) {
      expect(r.models.reduce((sum, x) => sum + x.byCategory[category], r.unsplitByCategory[category])).toBeCloseTo(r.totals.byCategory[category], 9);
    }
    expect(r.models.reduce((sum, x) => sum + x.costUsd, r.unsplitCostUsd)).toBeCloseTo(r.totals.costUsd, 9);
  });

  it("keeps the sum when a row's models claim more than the row: the unsplit rest goes negative", () => {
    const m = (costUsd: number) => ({ input: 1, output: 1, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd });
    write("2026-11.ndjson", [
      row("2026-11-14T09:00:00-08:00", 1, { models: { "claude-opus-5-5": m(3) } }),
      row("2026-11-14T10:00:00-08:00", 2, { source: "heartbeat" }),
    ]);
    const r = report({ from: "2026-11-14", to: "2026-11-14" });
    expect([r.totals.costUsd, r.models[0].costUsd, r.unsplitCostUsd]).toEqual([3, 3, 0]);
    expect(r.unsplitByCategory).toEqual({ you: -2, background: 2, scheduled: 0, tasks: 0 });
  });

  it("splits by category, session, cron job and model, and ranks the costliest turns", () => {
    write("2026-11.ndjson", [
      row("2026-11-14T09:00:00-08:00", 3, { trigger: "plan my trip", durationMs: 9000, tools: 4, numTurns: 5,
        models: { "claude-opus": { input: 10, output: 5, cacheRead: 100, cacheCreated: 1, webSearch: 0, costUsd: 2.5 }, "claude-haiku": { input: 1, output: 1, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd: 0.5 } } }),
      row("2026-11-14T10:00:00-08:00", 1, { sessionKey: "telegram:-1", source: "group" }),
      row("2026-11-14T06:00:00-08:00", 2, { source: "cron", jobId: "j1", jobName: "daily-brief" }),
      row("2026-11-15T06:00:00-08:00", 0.5, { source: "cron", jobId: "j1", jobName: "daily-brief" }),
      row("2026-11-14T03:00:00-08:00", 0.25, { source: "system" }),
      row("2026-11-14T04:00:00-08:00", 6, { source: "heartbeat" }),
    ]);
    const r = report({ from: "2026-11-14", to: "2026-11-15", top: 3 });
    expect(r.totals.byCategory).toEqual({ you: 4, background: 6, scheduled: 2.75, tasks: 0 });
    expect(r.sessions.map((s) => [s.label, s.costUsd, s.turns])).toEqual([["dm:owner", 11.75, 5], ["telegram:-1", 1, 1]]);
    expect(r.crons).toEqual([
      { jobId: "j1", name: "daily-brief", costUsd: 2.5, runs: 2 },
      { jobId: null, name: OTHER_SCHEDULED, costUsd: 0.25, runs: 1 },
    ]);
    expect(r.models.map((m) => [m.model, m.costUsd, m.tokens.cacheRead])).toEqual([["claude-opus", 2.5, 100], ["claude-haiku", 0.5, 0]]);
    expect(r.unsplitCostUsd).toBe(9.75);
    expect(r.topTurns.map((t) => t.costUsd)).toEqual([6, 3, 2]);
    expect(r.topTurns[1]).toMatchObject({ date: "2026-11-14", category: "you", source: "owner", trigger: "plan my trip", durationMs: 9000, tools: 4, numTurns: 5,
      session: { label: "dm:owner", kind: "dm" } });
    expect(day(r, "2026-11-14").byCategory).toEqual({ you: 4, background: 6, scheduled: 2.25, tasks: 0 });
  });

  it("skips torn and foreign lines, and says which days nothing was recorded", () => {
    writeFileSync(join(dir, "2026-11.ndjson"), [JSON.stringify(row("2026-11-12T10:00:00-08:00", 2)), "{\"ts\":1", "not json", JSON.stringify({ hello: 1 }), ""].join("\n"));
    const r = report({ from: "2026-11-10", to: "2026-11-16" });
    expect(r.totals).toMatchObject({ costUsd: 2, turns: 1 });
    expect(r.days.map((d) => d.recorded)).toEqual([false, false, true, true, true, true, false]);
    expect(r.recordedSince).toBe(Date.parse("2026-11-12T10:00:00-08:00"));
  });
});

describe("Cost report: over-counted days are never compared", () => {
  const now = Date.parse("2026-09-30T12:00:00-07:00");
  beforeEach(() => {
    // Sep 18–22 over-counted (one huge day), Sep 23–30 normal.
    const rows: UsageLedgerRow[] = [];
    for (let d = 18; d <= 22; d++) rows.push(row(`2026-09-${d}T12:00:00-07:00`, d === 22 ? 1659 : 50, { overcounted: true, backfilled: true }));
    for (let d = 23; d <= 30; d++) rows.push(row(`2026-09-${d}T12:00:00-07:00`, d === 25 ? 40 : 10));
    write("2026-09.ndjson", rows);
  });

  it("keeps them out of the typical day, the busiest day and the week ratio", () => {
    const r = report({ from: "2026-09-18", to: "2026-09-30", now });
    expect(day(r, "2026-09-22")).toMatchObject({ costUsd: 1659, overcounted: true, backfilled: true });
    expect(r.totals.overcountedCostUsd).toBe(1659 + 4 * 50);
    expect(r.glance.typicalDay).toEqual({ costUsd: 10, days: 8 });
    expect(r.glance.busiestDay).toEqual({ date: "2026-09-25", costUsd: 40 });
    expect(r.glance.thisWeek).toMatchObject({ from: "2026-09-24", costUsd: 100, comparable: true });
    expect(r.glance.lastWeek).toMatchObject({ from: "2026-09-17", to: "2026-09-23", comparable: false });
    expect(r.glance.weekRatio).toBeNull();
    expect(r.glance.last30.comparable).toBe(false);
  });

  it("compares again once the window has no over-counted day", () => {
    const r = report({ from: "2026-09-18", to: "2026-09-30", now: Date.parse("2026-10-07T12:00:00-07:00") });
    expect(r.glance.lastWeek).toMatchObject({ from: "2026-09-24", costUsd: 100, comparable: true });
    expect(r.glance.thisWeek.costUsd).toBe(0);
    expect(r.glance.weekRatio).toBe(0);
  });
});

describe("LedgerReader cache", () => {
  it("serves a repeat read from memory and picks up appended, rewritten and replaced files", () => {
    write("2026-11.ndjson", [row("2026-11-14T10:00:00-08:00", 1)]);
    const reader = new LedgerReader(dir);
    const first = reader.rows(["2026-11.ndjson"])[0];
    expect(reader.rows(["2026-11.ndjson"])[0]).toBe(first);

    // Append, with a half-written last line that only counts once complete.
    appendFileSync(join(dir, "2026-11.ndjson"), JSON.stringify(row("2026-11-14T11:00:00-08:00", 2)) + "\n" + JSON.stringify(row("2026-11-14T12:00:00-08:00", 4)).slice(0, 20));
    expect(reader.rows(["2026-11.ndjson"])[0].map((r) => r.costUsd)).toEqual([1, 2]);
    expect(first.map((r) => r.costUsd)).toEqual([1]);
    appendFileSync(join(dir, "2026-11.ndjson"), JSON.stringify(row("2026-11-14T12:00:00-08:00", 4)).slice(20) + "\n");
    expect(reader.rows(["2026-11.ndjson"])[0].map((r) => r.costUsd)).toEqual([1, 2, 4]);

    // Rewritten shorter in place: read again whole.
    write("2026-11.ndjson", [row("2026-11-14T10:00:00-08:00", 5)]);
    expect(reader.rows(["2026-11.ndjson"])[0].map((r) => r.costUsd)).toEqual([5]);

    // Replaced by another file (a restore): read again whole.
    write("next.tmp", [row("2026-11-14T10:00:00-08:00", 7)]);
    renameSync(join(dir, "next.tmp"), join(dir, "2026-11.ndjson"));
    expect(reader.rows(["2026-11.ndjson"])[0].map((r) => r.costUsd)).toEqual([7]);

    // A cache smaller than the files read still answers right.
    write("2026-10.ndjson", [row("2026-10-14T10:00:00-07:00", 3)]);
    const small = new LedgerReader(dir, 1);
    for (let i = 0; i < 2; i++) expect(small.rows(["2026-10.ndjson", "2026-11.ndjson"]).map((rows) => rows.map((r) => r.costUsd))).toEqual([[3], [7]]);
    expect(small.rows(["2026-10.ndjson"])[0].map((r) => r.costUsd)).toEqual([3]);

    // Gone.
    rmSync(join(dir, "2026-11.ndjson"));
    expect(reader.rows(["2026-11.ndjson"])[0]).toEqual([]);
  });
});

describe("Cost report: sub-sessions (the Tasks category)", () => {
  const RELAY = "A sub-session finished; its report is in a note above. Tell the owner the result in a few lines";
  const describe_ = (key: string) => ({ label: key.startsWith("task:") ? `${key.slice(5)} · a title` : key, kind: key.startsWith("task:") ? "task" as const : "dm" as const });

  it("reads rows written before tasks had sources of their own into Tasks, without rewriting them", () => {
    const rows = [
      // A task's own turn, written as "background" by an older build.
      row("2026-11-14T09:00:00-08:00", 5, { sessionKey: "task:s9", source: "background" }),
      // The owning session's report turn for it, also "background", known by its trigger.
      row("2026-11-14T09:05:00-08:00", 1, { source: "background", trigger: RELAY }),
      row("2026-11-14T09:06:00-08:00", 0.5, { source: "background", trigger: "A sub-session conversation is shown above. Take it in; nothing you write here is sent." }),
      // A real background turn stays where it was.
      row("2026-11-14T09:10:00-08:00", 2, { source: "background", trigger: "A background task finished" }),
      // Another source with a relay-looking trigger is not reclassified.
      row("2026-11-14T09:20:00-08:00", 3, { source: "owner", trigger: "A sub-session finished; its report is in a note above. what now" }),
    ];
    write("2026-11.ndjson", rows);
    const before = JSON.stringify(rows.map((r) => JSON.stringify(r)));
    const r = report({ from: "2026-11-14", to: "2026-11-14", describeSession: describe_ });
    expect(r.totals.byCategory).toEqual({ you: 3, background: 2, scheduled: 0, tasks: 6.5 });
    expect(r.tasks.list).toEqual([{ id: "s9", label: "s9 · a title", costUsd: 5, selfCostUsd: 5, relayCostUsd: 0, turns: 1 }]);
    // Old relay rows never named their task: counted in the category, under no task.
    expect(r.tasks.unattributedRelayCostUsd).toBe(1.5);
    expect(r.topTurns.find((t) => t.costUsd === 5)).toMatchObject({ source: "task", category: "tasks", taskId: "s9" });
    // The file is untouched.
    expect(JSON.stringify(rows.map((x) => JSON.stringify(x)))).toBe(before);
  });

  it("a task's total is its own turns plus the relay turns that name it, and everything still adds up to the ledger", () => {
    write("2026-11.ndjson", [
      row("2026-11-14T08:00:00-08:00", 4, { sessionKey: "task:s3", source: "task", taskId: "s3" }),
      row("2026-11-14T08:30:00-08:00", 2, { sessionKey: "task:s3", source: "task", taskId: "s3", trigger: "force-compact" }),
      row("2026-11-14T09:00:00-08:00", 0.75, { source: "task-relay", taskId: "s3", trigger: RELAY }),
      row("2026-11-14T09:00:00-08:00", 7, { sessionKey: "task:s4", source: "task", taskId: "s4" }),
      row("2026-11-14T09:30:00-08:00", 0.25, { source: "task-relay" }),
      // A relay row whose task id is not one: under no task.
      row("2026-11-14T09:40:00-08:00", 0.5, { source: "task-relay", taskId: "../etc" }),
      row("2026-11-14T10:00:00-08:00", 10, { source: "owner" }),
    ]);
    const r = report({ from: "2026-11-14", to: "2026-11-14", describeSession: describe_ });
    expect(r.tasks.list).toEqual([
      { id: "s4", label: "s4 · a title", costUsd: 7, selfCostUsd: 7, relayCostUsd: 0, turns: 1 },
      { id: "s3", label: "s3 · a title", costUsd: 6.75, selfCostUsd: 6, relayCostUsd: 0.75, turns: 2 },
    ]);
    expect(r.tasks).toMatchObject({ selfCostUsd: 13, relayCostUsd: 0.75, unattributedRelayCostUsd: 0.75 });
    expect(r.totals.byCategory.tasks).toBe(r.tasks.selfCostUsd + r.tasks.relayCostUsd + r.tasks.unattributedRelayCostUsd);
    expect(r.totals.costUsd).toBe(24.5);
    // The relay turns stay on the owning session's row, in its Tasks part.
    expect(r.sessions.find((s) => s.label === "dm:owner")).toMatchObject({ costUsd: 11.5, byCategory: { you: 10, background: 0, scheduled: 0, tasks: 1.5 } });
  });

  it("a row that says it is a task's own turn but is not on a task key is read as background", () => {
    write("2026-11.ndjson", [row("2026-11-14T08:00:00-08:00", 4, { source: "task", taskId: "s3" })]);
    const r = report({ from: "2026-11-14", to: "2026-11-14", describeSession: describe_ });
    expect(r.totals.byCategory).toMatchObject({ background: 4, tasks: 0 });
    expect(r.tasks.list).toEqual([]);
  });

  it("reads back every source the writer can record as itself, never as background", () => {
    for (const source of USAGE_SOURCES) {
      const sessionKey = source === "task" ? "task:s3" : "dm:owner";
      expect(toCostRow(JSON.stringify(row(1, 1, { sessionKey, source })))?.source).toBe(source);
    }
  });
});

describe("Cost report: cloud tasks", () => {
  it("lists their spend apart, in none of the estimates", () => {
    const at = "2026-11-15T10:00:00-08:00";
    const cloud = (id: string, costUsd: number) => row(at, costUsd, { sessionKey: `task:${id}`, source: "task", taskId: id, cloud: true });
    write("2026-11.ndjson", [row(at, 1), cloud("s1", 2), cloud("s2", 5), cloud("s1", 1), row(at, 4, { sessionKey: "task:s3", source: "task", taskId: "s3" })]);
    const r = report({ from: "2026-11-15", to: "2026-11-15" });
    expect(r.cloud).toEqual({ costUsd: 8, list: [{ id: "s2", label: "task:s2", costUsd: 5 }, { id: "s1", label: "task:s1", costUsd: 3 }] });
    expect(r.totals).toMatchObject({ costUsd: 5, turns: 2 });
    expect(r.glance.thisWeek.costUsd).toBe(5);
    expect(r.tasks.list.map((t) => t.id)).toEqual(["s3"]);
    expect(r.topTurns).toHaveLength(2);
  });
});

describe("Cost report: every list at once", () => {
  it("reports rows inside and outside the range, and the glance", () => {
    write("2026-10.ndjson", [
      row("2026-10-20T09:00:00-07:00", 1.5, { sessionKey: "telegram:-1", source: "group" }),
      row("2026-10-20T10:00:00-07:00", 0.75, { source: "cron", jobName: "named-only" }),
    ]);
    write("2026-11.ndjson", [
      row("2026-11-01T09:00:00-07:00", 2, { sessionKey: "telegram:-1", source: "group", overcounted: true }),
      row("2026-11-10T09:00:00-08:00", 1, { source: "cron", jobId: "j2" }),
      row("2026-11-10T09:30:00-08:00", 0.5, { source: "cron", jobId: "j2", jobName: "renamed" }),
      row("2026-11-10T11:00:00-08:00", 0.25, { source: "cron" }),
      row("2026-11-15T08:00:00-08:00", 3, { sessionKey: "telegram:-1", source: "group" }),
      row("2026-11-15T08:30:00-08:00", 4, { sessionKey: "task:t1", source: "task", taskId: "t1" }),
      row("2026-11-15T08:45:00-08:00", 0.5, { source: "task-relay", taskId: "t1" }),
      row("2026-11-15T08:50:00-08:00", 0.2, { source: "task-relay" }),
      row("2026-10-20T08:00:00-07:00", 9, { sessionKey: "task:c1", source: "task", taskId: "c1", cloud: true }),
      row("2026-11-15T09:00:00-08:00", 7, { sessionKey: "task:c2", source: "task", taskId: "c2", cloud: true }),
    ]);
    const groupOf = ({ sessionKey: key }: { sessionKey: string }) => (key === "telegram:-1" ? key : key === "task:t1" ? "telegram:-2" : undefined);
    const options = { describeSession: (key: string) => ({ ...(key.startsWith("telegram") ? { id: `w-${key}` } : {}), label: key, kind: key.startsWith("dm:") ? "dm" as const : "group" as const }),
      groupOf, dailyBudgets: new Map([["telegram:-3", 5], ["telegram:-1", 2]]), top: 4 };
    // A range before the glance: rows in one, the other, or both.
    expect(report({ from: "2026-10-15", to: "2026-11-01", ...options })).toMatchSnapshot("range before the glance");
    expect(report({ from: "2026-11-01", to: "2026-11-15", ...options })).toMatchSnapshot("range inside the glance");
    expect(report({ from: "2026-11-01", to: "2026-11-15", ...options, groupOf: undefined, top: 0 })).toMatchSnapshot("no groups, no top turns");
  });
});
