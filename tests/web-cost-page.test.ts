import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { WebCost, WebCostDay, WebCostModel, WebCostSplit, WebCostTurn } from "../src/web/protocol.js";
import { addDays, bin, busiestHour, calendarStart, calendarWeeks, costDayHash, dayEyebrow, duration, modelRows, pickDay, quotaWindows, resetsIn, shareText, turnMeta, turnTitle, usd,
  versusTypical, weekday } from "../web/src/cost.js";
import { Columns, Est, Heatmap, Ranked } from "../web/src/cost-charts.js";
import { ModelList, type OpenModels } from "../web/src/cost-models.js";
import { CloudCard } from "../web/src/cost-page.js";
import { focusFromHash, STUDY_PAGES, viewFromHash } from "../web/src/study-data.js";

const split = { you: 0, background: 0, scheduled: 0, tasks: 0 } satisfies WebCostSplit;
const dayOf = (date: string, costUsd: number, extra: Partial<WebCostDay> = {}): WebCostDay =>
  ({ date, costUsd, turns: costUsd ? 3 : 0, byCategory: { ...split, you: costUsd }, recorded: true, overcounted: false, backfilled: false, ...extra });
const turn = (extra: Partial<WebCostTurn> = {}): WebCostTurn => ({ ts: 0, date: "2026-11-15", session: { label: "Shuai (DM)", kind: "dm" }, category: "you", source: "owner", costUsd: 1, ...extra });

describe("By model", () => {
  const model = (id: string, costUsd: number, byCategory: Partial<WebCostSplit> = { you: costUsd }): WebCostModel =>
    ({ model: id, costUsd, turns: 12, byCategory: { ...split, ...byCategory }, tokens: { input: 1_200, output: 34_000, cacheRead: 5_600_000, cacheCreated: 78_000 } });
  const costOf = (models: WebCostModel[], unsplit = 0) => ({ models, unsplitCostUsd: unsplit, unsplitTurns: unsplit ? 4 : 0, unsplitByCategory: { ...split, background: unsplit },
    totals: { costUsd: models.reduce((s, m) => s + m.costUsd, unsplit), turns: 20, byCategory: split, overcountedCostUsd: 0 } }) as unknown as WebCost;
  const items = (html: string) => [...html.matchAll(/<button[^>]*collapsible-trigger[^>]*(>.*?<)\/button>/g)]
    .map((button) => [...button[1].matchAll(/>([^<]+)</g)].map((text) => text[1]).join("").replace(/\s+/g, " ").trim());
  const render = (cost: WebCost, open: Partial<OpenModels> = {}) => renderToStaticMarkup(createElement(ModelList, { cost, open: { all: false, setAll: () => {}, has: () => false, set: () => {}, ...open } }));

  it("rows read as name, share and cost, and what names no model is a row of its own", () => {
    expect(items(render(costOf([model("claude-opus-5-5", 60), model("claude-haiku-5-5", 0.2)], 39.8)))).toEqual(["Opus 5.5 60% $60", "Haiku 5.5 &lt;1% $0.20", "Model not recorded 40% $40"]);
    expect(render(costOf([model("claude-opus-5-5", 60)]))).not.toContain("Model not recorded");
  });

  it("folds the models past five, saying what they cost, but never a single one", () => {
    const many = (n: number) => costOf(Array.from({ length: n }, (_, i) => model(`claude-opus-${i + 1}`, n - i)), 1);
    expect(items(render(many(6)))).toHaveLength(7);
    expect(render(many(6))).not.toContain("Show");
    expect(items(render(many(8)))).toHaveLength(6);
    expect(render(many(8))).toContain("Show 3 more ($6.00)");
    expect(items(render(many(8), { all: true }))).toHaveLength(9);
  });

  it("is never an empty list: turns that cost nothing and name no model show when there is nothing else", () => {
    const free = { ...costOf([]), unsplitTurns: 1 };
    expect(items(render(free))).toEqual(["Model not recorded 0% $0"]);
    expect(items(render({ ...costOf([model("openai/gpt-x", 0)]), unsplitTurns: 1 }))).toEqual(["openai/gpt-x 0% $0"]);
  });

  it("tells two ids with one name apart, and shows any other provider's id", () => {
    expect(modelRows(costOf([model("claude-sonnet-5", 2), model("claude-sonnet-5[1m]", 1), model("claude-opus-5-5", 1), model("openai/gpt-x", 0)])).models.map((m) => m.name))
      .toEqual(["claude-sonnet-5", "claude-sonnet-5[1m]", "Opus 5.5", "openai/gpt-x"]);
  });

  it("says a small share is under 1%, and 0% only of nothing", () => {
    expect([shareText(1, 3), shareText(0.1, 100), shareText(0, 100), shareText(0, 0)]).toEqual(["33%", "<1%", "0%", "0%"]);
  });
});

describe("Cost page helpers", () => {
  it("routes #study/cost/<date> and sits with what is running, between Cron and Machine", () => {
    expect(STUDY_PAGES.slice(STUDY_PAGES.indexOf("cron"), STUDY_PAGES.indexOf("cron") + 3)).toEqual(["cron", "cost", "machine"]);
    expect(viewFromHash(costDayHash("2026-11-14"))).toBe("cost");
    expect(focusFromHash(costDayHash("2026-11-14"))).toBe("2026-11-14");
    expect(costDayHash(null)).toBe("#study/cost");
  });

  it("opens the day the link names, unless it is not a real past day", () => {
    expect(pickDay("2026-11-02", "2026-11-15")).toBe("2026-11-02");
    expect(pickDay("2026-11-16", "2026-11-15")).toBe("2026-11-15");
    expect(pickDay("2026-02-30", "2026-11-15")).toBe("2026-11-15");
    expect(pickDay("cron-job-1", "2026-11-15")).toBe("2026-11-15");
    expect(pickDay(null, "2026-11-15")).toBe("2026-11-15");
  });

  it("lays ten Monday-to-Sunday weeks out to today, leaving later days empty", () => {
    expect(weekday("2026-11-15")).toBe(6);
    expect(calendarStart("2026-11-15")).toBe("2026-09-07");
    const days = Array.from({ length: 80 }, (_, i) => dayOf(addDays("2026-08-29", i), i));
    const weeks = calendarWeeks(days, "2026-11-12");
    expect(weeks).toHaveLength(10);
    expect(weeks[0][0]!.date).toBe("2026-09-07");
    expect(weeks[9].map((d) => d?.date ?? null)).toEqual(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", null, null, null]);
  });

  it("formats the figures", () => {
    expect([usd(0), usd(0.001), usd(3.456), usd(87.4), usd(2476.2), usd(12, true)]).toEqual(["$0", "<$0.01", "$3.46", "$87", "$2,476", "$12.00"]);
    expect([duration(undefined), duration(9_400), duration(552_000), duration(3_900_000)]).toEqual([undefined, "9s", "9m 12s", "1h 5m"]);
    expect([bin(0), bin(10), bin(60), bin(250)]).toEqual([0, 1, 3, 5]);
    expect([versusTypical(87, 52), versusTypical(30, 50), versusTypical(50, 52), versusTypical(5, undefined)])
      .toEqual(["1.7× a typical day", "40% below a typical day", "About a typical day", undefined]);
    expect([dayEyebrow("2026-11-15", "2026-11-15"), dayEyebrow("2026-11-14", "2026-11-15"), dayEyebrow("2026-10-31", "2026-11-15")]).toEqual(["Today so far", "Yesterday", "That day"]);
    expect(busiestHour(Array.from({ length: 24 }, (_, hour) => ({ hour, costUsd: hour === 11 ? 9 : 1, turns: 1, byCategory: split })))).toBe(11);
    expect(busiestHour([])).toBeUndefined();
  });

  it("names a turn by its trigger, else by what started it", () => {
    expect(turnTitle(turn({ trigger: "Should I create the GitHub repo?" }))).toBe("Should I create the GitHub repo?");
    expect(turnTitle(turn({ category: "scheduled", source: "cron", jobName: "Morning brief" }))).toBe("Morning brief");
    expect(turnTitle(turn({ category: "background", source: "background" }))).toBe("Background work finished");
    // The words a task's turn starts from are the model's, and name it by its id: its title stands there instead.
    const relay = turn({ category: "background", source: "task-relay", taskId: "s2", trigger: "Sub-session s2 (Fix the docs) finished" }), tasks = [{ id: "s2", label: "Fix the docs" }];
    expect(turnTitle(relay, tasks)).toBe("For “Fix the docs”");
    expect(turnMeta(relay, tasks)).toContain("For “Fix the docs”");
    expect(turnTitle(relay)).toBe("For sub-sessions");
    expect(turnTitle(turn({ source: "task", taskId: "s2", trigger: "Task s2: Fix the docs" }))).toBe("Sub-session turn");
    expect(turnTitle(turn({ source: "task", taskId: "s2", trigger: "Lead with the install page" }))).toBe("Lead with the install page");
    expect(turnMeta(turn({ durationMs: 20_000, tools: 5 }))).toBe("You · Shuai (DM) · 20s · 5 tools");
    expect(turnMeta(turn({ session: { label: "Book club", kind: "group" }, tools: 1, backfilled: true }))).toBe("You · Book club · 1 tool · from the activity log");
  });

  it("shows only the plan-wide 5-hour and 7-day windows that carry a percentage", () => {
    expect(quotaWindows([
      { window: "seven_day_opus", group: "weekly", scoped: true, percent: 72 },
      { window: "seven_day::", group: "weekly", percent: 61 },
      { window: "five_hour::", group: "session", percent: 34 },
    ]).map((w) => [w.title, w.window.percent])).toEqual([["5-hour", 34], ["7-day", 61]]);
    // A rate_limit_event sample names its window and carries no group.
    expect(quotaWindows([{ window: "five_hour", percent: 91 }]).map((w) => w.title)).toEqual(["5-hour"]);
    expect(quotaWindows([{ window: "seven_day", group: "weekly" }])).toEqual([]);
    const now = Date.parse("2026-11-15T12:00:00Z");
    expect(resetsIn("2026-11-15T14:14:00Z", now)).toBe("resets in 2h 14m");
    expect(resetsIn("2026-11-15T11:00:00Z", now)).toBeUndefined();
    expect(resetsIn(undefined, now)).toBeUndefined();
  });
});

describe("Cost charts", () => {
  it("draws over-counted days dashed, unrecorded days as blanks that cannot be picked, and marks the picked day", () => {
    const days = [dayOf("2026-09-07", 0, { recorded: false }), dayOf("2026-09-08", 400, { overcounted: true }), dayOf("2026-11-14", 30), dayOf("2026-11-15", 87)];
    const html = renderToStaticMarkup(createElement(Heatmap, { days, today: "2026-11-15", selected: "2026-11-14", onSelect: () => {} }));
    expect(html).toMatch(/<span title="Sep 7: nothing recorded" data-day="2026-09-07"/);
    expect(html).not.toMatch(/<button[^>]*data-day="2026-09-07"/);
    expect(html).toMatch(/<button[^>]*data-day="2026-09-08"[^>]*aria-label="Tuesday, September 8: \$400, over-counted"[^>]*border-dashed/);
    expect(html).toMatch(/<button[^>]*data-day="2026-11-14"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/<button[^>]*data-day="2026-11-15"[^>]*aria-pressed="false"/);
    expect(html).toContain("over-counted (before Sep 23)");
    expect(renderToStaticMarkup(createElement(Heatmap, { days: days.slice(2), today: "2026-11-15", selected: "2026-11-15", onSelect: () => {} }))).not.toContain("over-counted (before Sep 23)");
  });

  it("stacks columns per series and labels each one for a screen reader", () => {
    const html = renderToStaticMarkup(createElement(Columns, { columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [4, 1, 0] }, { key: "10", label: "10", title: "10:00–11:00", parts: [0, 0, 0] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    expect(html).toContain('aria-label="9:00–10:00: $5.00"');
    expect(html).toContain('aria-label="10:00–11:00: $0"');
    expect(html.match(/class="bar /g)).toHaveLength(2);
  });

  it("sits the lowest positive segment flush on the axis even when series 0 is zero", () => {
    const html = renderToStaticMarkup(createElement(Columns, { columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [0, 5, 2] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    const bars = [...html.matchAll(/<span class="bar [^"]*" style="([^"]*)"/g)].map(([, s]) => s);
    expect(bars).toHaveLength(2);
    expect(bars[0]).toContain("margin-bottom:0");
    expect(bars[1]).toContain("margin-bottom:2px");
  });

  it("grows each column as one piece from the axis (its parts do not grow each on their own, floating free)", () => {
    const host = renderToStaticMarkup(createElement(Columns, { columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [4, 1, 2] }, { key: "10", label: "10", title: "10:00–11:00", parts: [3, 0, 0] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    expect(host.match(/data-slot="column-stack" class="vgrow /g)).toHaveLength(2);
    expect(host.match(/\bvgrow\b/g)).toHaveLength(2);
    // The parts sit inside the growing stack.
    expect(host).toMatch(/data-slot="column-stack"[^>]*>(<span class="bar [^>]*><\/span>){3}<\/span>/);
  });

  it("ranks rows against the largest", () => {
    const html = renderToStaticMarkup(createElement(Ranked, { rows: [{ name: "Morning brief", value: 40, note: "30 runs" }, { name: "Water", value: 10 }] }));
    expect(html).toMatch(/Morning brief<\/span><span[^>]*>30 runs<\/span>/);
    expect(html).toContain("width:100%");
    expect(html).toContain("width:25%");
    // A row reads name, what is said of it, then its figure, wherever the grid puts them.
    const detailed = renderToStaticMarkup(createElement(Ranked, { rows: [{ name: "s1", value: 3, detail: "2 turns" }] }));
    expect(detailed.split(/<[^>]*>/).filter(Boolean).join("|")).toBe("s1|2 turns|$3.00");
  });

  it("marks an estimate with a chip that is a fill, with no edge", () => {
    const classes = /class="([^"]*)"/.exec(renderToStaticMarkup(createElement(Est)))![1].split(" ");
    expect(classes).toContain("bg-fill");
    expect(classes.filter((name) => /^(?:border|ring|shadow)/.test(name))).toEqual([]);
  });
});

it("the cloud tasks card says the money is billed, not estimated", () => {
  const html = renderToStaticMarkup(createElement(CloudCard, { range: "7", cloud: { costUsd: 12.4, list: [{ id: "s2", label: "Fix the docs", costUsd: 12.4 }] } }));
  expect(html).toContain("$12.40 billed to your API key");
  expect(html).toContain("Fix the docs");
});
